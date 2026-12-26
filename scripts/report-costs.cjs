#!/usr/bin/env node
'use strict';
/**
 * report-costs.cjs — how often a report-handler job hands its report back to the
 * chat, and what that costs, per report kind. Read-only.
 *
 * Reads chat-reports.json (settled entries are kept 14 days) and the transcripts.
 * - job cost: every model call of the job, sub-agents included.
 * - chat cost: the chat's calls from the handed-back prompt to its next prompt.
 * - no job ran: the report waited too long or its job never started; it went to
 *   the chat, but no job was paid for, so it is not in the hand-back rate.
 * Reports that skipped the job (chat still cached, or only the chat can act) are
 * not in the store and not counted here.
 *
 * Usage: node scripts/report-costs.cjs [--days N] [--json] [--home DIR]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { costOfUsage } = require('../src/main/lib/claude/modelPricing.cjs');

const KINDS = ['settled', 'reviewed', 'reply'];
const DAY_MS = 24 * 60 * 60 * 1000;

function readRows(file) {
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; }
  });
}

/** Cost of the rows' model calls. One call has a row per content block; the fullest one counts. */
function costOfRows(rows) {
  const calls = new Map();
  for (const { type, message: m } of rows) {
    if (type !== 'assistant' || !m?.usage || m.model === '<synthetic>') continue;
    const prev = calls.get(m.id);
    if (!prev || (m.usage.output_tokens || 0) >= (prev.usage.output_tokens || 0)) calls.set(m.id, m);
  }
  let usd = 0;
  for (const { model, usage: u } of calls.values()) {
    usd += costOfUsage(model, {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens,
      cacheCreationTokens: u.cache_creation_input_tokens,
      cacheCreation1hTokens: u.cache_creation?.ephemeral_1h_input_tokens,
    }).costUsd;
  }
  return { calls: calls.size, usd };
}

/** Text of a prompt row, or null for any other row (a tool result, a meta row). */
function promptText(row) {
  if (row.type !== 'user' || row.isMeta || row.isSidechain) return null;
  const c = row.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || c.some((b) => b?.type === 'tool_result')) return null;
  return c.map((b) => b?.text || '').join('\n');
}

/** Rows of the turn that the handed-back report started. */
function handedBackTurn(rows, slug) {
  const isStart = (text) => text.includes(`Job ${slug} did not handle this automatic report`)
    || text.includes(`Job ${slug} handled this automatic report only in part`);
  const turn = [];
  let inTurn = false;
  for (const row of rows) {
    const text = promptText(row);
    if (text !== null) inTurn = isStart(text);
    else if (inTurn) turn.push(row);
  }
  return turn;
}

function jsonlUnder(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String)
    .filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
}

function measure({ home, days, now = Date.now() }) {
  const file = path.join(home, '.claude', 'session-manager', 'chat-reports.json');
  const { entries } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const projects = path.join(home, '.claude', 'projects');
  const dirs = fs.readdirSync(projects);
  const kinds = Object.fromEntries(KINDS.map((k) => [k, {
    handled: 0, handedBack: 0, noJobRan: 0, open: 0, jobUsd: 0, wastedJobUsd: 0, chatUsd: 0,
  }]));
  for (const e of entries) {
    const k = kinds[e.kind];
    if (!k || now - Date.parse(e.at) > days * DAY_MS) continue;
    if (e.state !== 'sent' && e.state !== 'noted') { k.open += 1; continue; }
    const job = costOfRows(dirs.filter((d) => d.endsWith(`-${e.handlerSlug}`))
      .flatMap((d) => jsonlUnder(path.join(projects, d))).flatMap(readRows));
    k.jobUsd += job.usd;
    if (e.state === 'noted') { k.handled += 1; continue; }
    if (job.calls === 0) { k.noJobRan += 1; continue; }
    k.handedBack += 1;
    k.wastedJobUsd += job.usd;
    const chat = dirs.map((d) => path.join(projects, d, `${e.sessionId}.jsonl`)).filter((f) => fs.existsSync(f));
    k.chatUsd += costOfRows(chat.flatMap((f) => handedBackTurn(readRows(f), e.handlerSlug))).usd;
  }
  return kinds;
}

function main(argv) {
  const arg = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
  const days = Number(arg('--days', 7));
  if (!(days > 0 && days <= 14)) throw new Error('--days must be above 0 and at most 14 (older reports are dropped)');
  const kinds = measure({ home: arg('--home', os.homedir()), days });
  if (argv.includes('--json')) { console.log(JSON.stringify({ days, kinds }, null, 2)); return; }
  const usd = (n) => `$${n.toFixed(2)}`;
  console.log(`Report-handler jobs, last ${days} days (API list prices)`);
  for (const [kind, k] of Object.entries(kinds)) {
    const ran = k.handled + k.handedBack;
    const rate = ran ? `${Math.round((100 * k.handedBack) / ran)}%` : 'n/a';
    console.log(`${kind}: ${k.handedBack} of ${ran} handed back (${rate}); all jobs ${usd(k.jobUsd)}, `
      + `of which handed back ${usd(k.wastedJobUsd)}, then chat turns ${usd(k.chatUsd)}; `
      + `no job ran: ${k.noJobRan}; still open: ${k.open}`);
  }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 1; }
}

module.exports = { measure };
