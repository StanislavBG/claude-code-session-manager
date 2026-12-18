'use strict';

// vitest globals (describe/it/expect)

const { RENDERER_CSP } = require('../rendererCsp.cjs');

/** @param {string} name */
function directive(name) {
  const parts = RENDERER_CSP.replace(/;$/, '').split('; ');
  const hit = parts.find((p) => p === name || p.startsWith(name + ' '));
  return hit === undefined ? undefined : hit.slice(name.length).trim();
}

describe('RENDERER_CSP', () => {
  it('lets <video src=smfile://…> load via media-src', () => {
    expect(directive('media-src')).toBe("'self' blob: smfile:");
  });

  it('keeps smfile: in img-src', () => {
    expect(directive('img-src')).toContain('smfile:');
  });

  it('leaves script-src and frame-ancestors unchanged', () => {
    expect(directive('script-src')).toBe("'self' 'wasm-unsafe-eval'");
    expect(directive('frame-ancestors')).toBe("'none'");
  });

  it('matches the previous policy except media-src', () => {
    expect(RENDERER_CSP).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "img-src 'self' data: blob: smfile:; font-src 'self' data: https://fonts.gstatic.com; " +
      "connect-src 'self' https://api.anthropic.com https://registry.npmjs.org https://json.schemastore.org https://www.schemastore.org; " +
      "media-src 'self' blob: smfile:; worker-src 'self' blob:; frame-src smfile:; frame-ancestors 'none';",
    );
  });
});
