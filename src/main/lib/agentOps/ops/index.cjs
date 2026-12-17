'use strict';
// Auto-discovers agent op domain modules: every sorted *.cjs here except index.cjs,
// each exporting an ARRAY of defineOp results. A new domain only ADDS a file.
const fs = require('fs');
const path = require('path');

/** @param {string} [dir] @returns {any[]} */
function loadOps(dir = __dirname) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.cjs') && f !== 'index.cjs').sort();
  /** @type {any[]} */
  const out = [];
  for (const f of files) {
    const mod = require(path.join(dir, f));
    if (!Array.isArray(mod)) throw new Error(`agentOps: ${f} must export an array of ops`);
    out.push(...mod);
  }
  return out;
}

module.exports = { loadOps };
