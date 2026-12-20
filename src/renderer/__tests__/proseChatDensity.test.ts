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

// Through the end of the last .prose-chat--plan rule, so the --plan ul/ol/li rules are real.
const planEnd = css.indexOf('}', css.lastIndexOf('.prose-chat--plan')) + 1;
const fullBlock = css.slice(start, planEnd);

// jsdom's getComputedStyle cascades by source order only — it ignores specificity.
// Emulate the browser cascade: split every rule per selector and stable-sort by
// specificity, so a later source position only wins among equal specificities.
function specificity(sel: string): number {
  const s = sel.replace(/::[\w-]+/g, () => ' E ');
  const ids = (s.match(/#[\w-]+/g) ?? []).length;
  const cls = (s.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
  const types = (s.replace(/\.[\w-]+|#[\w-]+|\[[^\]]*\]|:[\w-]+/g, ' ').match(/[a-zA-Z][\w-]*/g) ?? []).length;
  return ids * 10000 + cls * 100 + types;
}
function cascadeOrdered(block: string): string {
  const rules: { sel: string; body: string; spec: number; i: number }[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  const clean = block.replace(/\/\*[\s\S]*?\*\//g, '');
  while ((m = re.exec(clean))) {
    for (const sel of m[1].split(',').map((x) => x.trim()).filter(Boolean)) {
      rules.push({ sel, body: m[2], spec: specificity(sel), i: rules.length });
    }
  }
  rules.sort((a, b) => a.spec - b.spec || a.i - b.i);
  return rules.map((r) => `${r.sel} {${r.body}}`).join('\n');
}

describe('prose-chat--plan with its own rules loaded', () => {
  it('first-child ul / last-child ol still reset to 0 under --plan rules', () => {
    expect(fullBlock).toContain('.prose-chat--plan ul, .prose-chat--plan ol');
    expect(fullBlock).toContain('.prose-chat--plan li {');
    expect(specificity('.prose-chat > :first-child')).toBeGreaterThan(specificity('.prose-chat--plan ul'));
    const style = document.createElement('style');
    style.textContent = cascadeOrdered(fullBlock);
    document.head.appendChild(style);
    const host = document.createElement('div');
    host.className = 'prose-chat prose-chat--plan';
    host.id = 'planfull';
    host.innerHTML = '<ul class="fu"><li>a</li></ul><ul class="mu"><li>b</li></ul><ol class="lo"><li>c</li></ol>';
    document.body.appendChild(host);
    try {
      expect(q('planfull', '.fu').marginTop).toBe('0px');
      expect(q('planfull', '.lo').marginBottom).toBe('0px');
      expect(q('planfull', '.mu').marginTop).toBe('0.4rem');
    } finally {
      style.remove();
      host.remove();
    }
  });
});
