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

const sample = `<p class="first">first</p><p class="mid">mid</p><h2 class="h2">h</h2><ul><li class="li">i</li></ul><pre class="pre">x</pre><table><tbody><tr><td class="cell">c</td></tr></tbody></table><p class="last">last</p>`;

beforeAll(() => {
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const style = document.createElement('style');
  style.textContent = block;
  document.head.appendChild(style);
  document.body.innerHTML = `<div class="prose-chat" id="chat">${sample}</div><div class="markdown-body" id="md">${sample}</div><div class="prose-chat prose-chat--plan" id="plan">${sample}</div>`;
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

  it('chat li and headings are tighter; editor keeps its own', () => {
    expect(q('chat', '.li').marginTop).toBe('0.1rem');
    expect(q('chat', '.li').marginBottom).toBe('0.1rem');
    expect(q('md', '.li').marginTop).toBe('0.2rem');
    expect(q('md', '.li').marginBottom).toBe('0.2rem');
    expect(q('chat', '.h2').marginTop).toBe('0.6rem');
    expect(q('chat', '.h2').marginBottom).toBe('0.25rem');
    expect(q('md', '.h2').marginTop).toBe('1.2rem');
    expect(q('md', '.h2').marginBottom).toBe('0.6rem');
  });

  it.each(['chat', 'plan'])('first/last child margin reset in #%s', (host) => {
    expect(q(host, '.first').marginTop).toBe('0px');
    expect(q(host, '.last').marginBottom).toBe('0px');
    expect(q(host, '.mid').marginTop).toBe('0.3rem');
    expect(q(host, '.mid').marginBottom).toBe('0.3rem');
  });
});
