#!/usr/bin/env node
'use strict';
/**
 * make-patches.cjs — regenerate patches/<tag>/*.patch from rename-rules.cjs.
 * Usage: node scripts/desktop-kernel/make-patches.cjs [<src>] <tag>
 * Fails (exit 1) when an edit's `from` literal no longer exists at <tag>.
 */

const fs = require('node:fs');
const path = require('node:path');
const K = require('./kernel-src.cjs');
const { PATCHES } = require('./rename-rules.cjs');

function main(argv) {
  const pos = argv.length === 1 ? [K.defaultSrc(), argv[0]] : argv;
  if (pos.length !== 2) throw new Error('usage: make-patches.cjs [<src>] <tag>');
  const [src, tag] = pos;
  const problem = K.atTagProblem(src, tag);
  if (problem) throw new Error(problem);
  const copy = K.exportTag(src, tag, 'sm-desktop-kernel-gen-');
  const g = (args) => K.git(copy, ['-c', 'user.name=sm', '-c', 'user.email=sm@localhost', ...args]);
  const outDir = path.join(K.PATCHES_ROOT, tag);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) if (f.endsWith('.patch')) fs.rmSync(path.join(outDir, f));
  try {
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'base']);
    for (const [name, spec] of Object.entries(PATCHES)) {
      for (const [rel, body] of Object.entries(spec.newFiles || {})) {
        fs.writeFileSync(path.join(copy, rel), body);
      }
      for (const e of spec.edits) {
        const file = path.join(copy, e.file);
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes(e.from)) throw new Error(`${name}: literal not found in ${e.file}: ${JSON.stringify(e.from)}`);
        fs.writeFileSync(file, text.split(e.from).join(e.to));
      }
      g(['add', '-A']);
      const diff = g(['diff', '--cached', '--no-color', '--no-ext-diff']);
      const head = spec.header ? spec.header.map((l) => `# ${l}`).join('\n') + '\n\n' : '';
      fs.writeFileSync(path.join(outDir, name), head + diff);
      g(['commit', '-q', '-m', name]);
      console.log(`wrote ${path.relative(process.cwd(), path.join(outDir, name))}`);
    }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`make-patches: ${e.message}`);
    process.exit(1);
  }
}
