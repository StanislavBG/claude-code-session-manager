// @ts-check
'use strict';
// E2E-only boot-output tee. When SM_E2E=1 and SM_E2E_BOOT_LOG names an absolute path,
// every process.stdout/stderr write is also appended to that file from the very top of
// index.cjs — so specs can read lines logged during boot (before Playwright attaches).
// Replaces a NODE_OPTIONS --require preload that Electron never loaded on CI.
const fs = require('node:fs');
const path = require('node:path');

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ stdout: { write: Function }, stderr: { write: Function } }} [streams]
 */
function installBootLogTee(env, streams = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const log = env.SM_E2E_BOOT_LOG;
    if (env.SM_E2E !== '1' || typeof log !== 'string' || log === '' || !path.isAbsolute(log)) return;
    for (const stream of [streams.stdout, streams.stderr]) {
      const orig = stream.write.bind(stream);
      /** @param {unknown} chunk @param {...unknown} rest */
      stream.write = function (chunk, ...rest) {
        try {
          fs.appendFileSync(log, typeof chunk === 'string' ? chunk : Buffer.from(/** @type {Uint8Array} */ (chunk)));
        } catch { /* the tee must never stop boot */ }
        return orig(chunk, ...rest);
      };
    }
  } catch { /* the tee must never stop boot */ }
}

module.exports = { installBootLogTee };
