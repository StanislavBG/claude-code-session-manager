#!/usr/bin/env node
/**
 * filter-lock.cjs <in> <out> <os> — copy a pip --require-hashes lock, dropping
 * every pyobjc* requirement block (name line + its --hash continuation lines)
 * unless <os> is darwin. Upstream brain-lock.txt lists the Mac-only pyobjc
 * packages with no platform marker, so pip on Linux/Windows refuses them.
 */
'use strict';
const fs = require('node:fs');

function filterLock(text, os) {
  if (os === 'darwin') return text;
  const lines = text.split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const isContinuation = /^\s/.test(line) && line.trim() !== '';
    if (skipping && isContinuation) continue;
    skipping = false;
    if (/^pyobjc/i.test(line)) { skipping = true; continue; }
    out.push(line);
  }
  const joined = out.join('\n');
  return joined === '' || joined.endsWith('\n') ? joined : joined + '\n';
}

function main(argv) {
  const [inPath, outPath, os] = argv;
  if (!inPath || !outPath || !os) {
    process.stderr.write('usage: filter-lock.cjs <in> <out> <os>\n');
    return 1;
  }
  let text;
  try { text = fs.readFileSync(inPath, 'utf8'); } catch (e) {
    process.stderr.write(`filter-lock: cannot read ${inPath}: ${e.message}\n`);
    return 1;
  }
  fs.writeFileSync(outPath, filterLock(text, os));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { filterLock, main };
