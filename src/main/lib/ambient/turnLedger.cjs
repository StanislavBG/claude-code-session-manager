'use strict';
/**
 * Ambient Agent turn ledger — the human evidence for set ops.
 *
 * A turn is one human utterance: a voice final or typed widget text. A set op
 * may run only by claiming a recorded turn, once per op name. The op claims the
 * turn that made the request; a confirm/deny turn is recorded but never claimed.
 *
 * Only the Ambient IPC handlers call recordTurn. Ops, HTTP routes and MCP must
 * never record a turn — that would let an agent mint its own human evidence.
 *
 * Audit: one JSON line per event in schedulerPaths.ambientAuditPath()
 * (dir 0700, file 0600). The file keeps spoken text (no audio), each text field
 * truncated to 500 chars; it rolls to ambient-audit.1.jsonl past 1 MB, so about
 * 2 MB across the two files.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SOURCES = new Set(['voice', 'typed']);
const TURN_TEXT_MAX = 2000;
const AUDIT_TEXT_MAX = 500;
const ROLL_BYTES = 1024 * 1024;

function defaultAuditPath() {
  return require('../scheduler/schedulerPaths.cjs').ambientAuditPath();
}

function createTurnLedger({ now = () => Date.now(), auditPath = defaultAuditPath(), maxTurns = 200, ttlMs = 600000 } = {}) {
  /** turnId -> { turnId, source, text, at, claims:Set } ; Map keeps insertion order. */
  const turns = new Map();
  let warned = false;

  function audit(entry) {
    try {
      const line = { at: new Date(now()).toISOString(), ...(entry || {}) };
      for (const k of Object.keys(line)) {
        if (k === 'text' || k === 'say' || /text$/i.test(k)) {
          if (typeof line[k] === 'string' && line[k].length > AUDIT_TEXT_MAX) line[k] = line[k].slice(0, AUDIT_TEXT_MAX);
        }
      }
      const dir = path.dirname(auditPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        if (fs.statSync(auditPath).size > ROLL_BYTES) {
          fs.renameSync(auditPath, path.join(dir, 'ambient-audit.1.jsonl'));
        }
      } catch { /* missing file: nothing to roll */ }
      fs.appendFileSync(auditPath, JSON.stringify(line) + '\n', { mode: 0o600 });
    } catch (err) {
      if (!warned) {
        warned = true;
        console.warn('[ambient] audit append failed:', err && err.message);
      }
    }
  }

  function recordTurn(input) {
    if (!input || typeof input !== 'object') return null;
    const { source, text } = input;
    if (!SOURCES.has(source) || typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > TURN_TEXT_MAX) return null;
    const turnId = crypto.randomUUID();
    turns.set(turnId, { turnId, source, text: trimmed, at: now(), claims: new Set() });
    while (turns.size > maxTurns) turns.delete(turns.keys().next().value);
    audit({ kind: 'turn', turnId, source, text: trimmed });
    return turnId;
  }

  function live(turnId) {
    if (typeof turnId !== 'string') return null;
    const t = turns.get(turnId);
    if (!t || now() - t.at > ttlMs) return null;
    return t;
  }

  function getTurn(turnId) {
    try {
      const t = typeof turnId === 'string' ? turns.get(turnId) : null;
      if (!t || now() - t.at > ttlMs) return null;
      return { turnId: t.turnId, source: t.source, text: t.text, at: t.at, claimedBy: [...t.claims] };
    } catch { return null; }
  }

  function claimTurn(turnId, opName) {
    try {
      if (typeof opName !== 'string' || !opName) return false;
      const t = live(turnId);
      if (!t || t.claims.has(opName)) return false;
      t.claims.add(opName);
      return true;
    } catch { return false; }
  }

  function releaseTurn(turnId, opName) {
    try {
      if (typeof turnId !== 'string' || typeof opName !== 'string') return false;
      const t = turns.get(turnId);
      if (!t) return false;
      return t.claims.delete(opName);
    } catch { return false; }
  }

  function recentTurns(limit = maxTurns) {
    return [...turns.values()].slice(-limit).map((t) => getTurn(t.turnId)).filter(Boolean);
  }

  return { recordTurn, getTurn, claimTurn, releaseTurn, recentTurns, audit };
}

module.exports = { createTurnLedger, TURN_TEXT_MAX };
