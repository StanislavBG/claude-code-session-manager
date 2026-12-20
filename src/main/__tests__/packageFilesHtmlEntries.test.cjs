/**
 * packageFilesHtmlEntries.test.cjs — every HTML entry Vite builds
 * (vite.config.ts build.rollupOptions.input) must ship in the npm package,
 * i.e. `dist/<basename>` is listed in package.json "files". Uses the file's
 * basename, not the input key ('main' builds dist/index.html).
 */
const fs = require('node:fs');
const path = require('node:path');
import { describe, it, expect } from 'vitest';

const root = path.resolve(__dirname, '../../..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const viteSrc = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');

function htmlEntries(src) {
  const inputBlock = /rollupOptions\s*:\s*\{[\s\S]*?input\s*:\s*\{([\s\S]*?)\}/.exec(src);
  if (!inputBlock) return [];
  const re = /path\.resolve\(\s*__dirname\s*,\s*['"]src\/renderer\/([^'"]+\.html)['"]\s*\)/g;
  const out = [];
  let m;
  while ((m = re.exec(inputBlock[1]))) out.push(path.posix.basename(m[1]));
  return out;
}

describe('package.json files ships every Vite HTML entry', () => {
  const entries = htmlEntries(viteSrc);

  it('parses a non-empty entry set containing index.html and ambient.html', () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(entries).toContain('index.html');
    expect(entries).toContain('ambient.html');
  });

  it('lists dist/<basename> in package.json files for each entry', () => {
    const missing = entries.filter((f) => !pkg.files.includes(`dist/${f}`));
    expect(missing).toEqual([]);
  });
});
