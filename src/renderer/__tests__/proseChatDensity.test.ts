// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.resolve(here, '../styles.css'), 'utf8');

// Only the markdown block: @tailwind/@import directives elsewhere confuse jsdom.
const start = css.indexOf('.markdown-body, .prose-chat {');
const end = css.indexOf('.prose-chat--plan {');
const block = css.slice(start, end);

const sample = `<p>first</p><p class="mid">mid</p><pre class="pre">x</pre><table><tbody><tr><td class="cell">c</td></tr></tbody></table><p>last</p>`;

beforeAll(() => {
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const style = document.createElement('style');
  style.textContent = block;
  document.head.appendChild(style);
  document.body.innerHTML = `<div class="prose-chat" id="chat">${sample}</div><div class="markdown-body" id="md">${sample}</div>`;
});

const q = (host: string, sel: string) => getComputedStyle(document.querySelector(`#${host} ${sel}`)!);

describe('prose-chat density', () => {
  it('chat reply gets the tighter values', () => {
    expect(q('chat', '.mid').marginTop).toBe('0.3rem');
    expect(q('chat', '.pre').marginTop).toBe('0.45rem');
    expect(q('chat', '.cell').paddingTop).toBe('0.25rem');
    expect(q('chat', '.cell').paddingLeft).toBe('0.5rem');
  });

  it('editor preview keeps the roomy values', () => {
    expect(q('md', '.mid').marginTop).toBe('0.6rem');
    expect(q('md', '.pre').marginTop).toBe('0.7rem');
    expect(q('md', '.cell').paddingTop).toBe('0.35rem');
    expect(q('md', '.cell').paddingLeft).toBe('0.6rem');
  });
});
