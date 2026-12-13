'use strict';

/**
 * markProjectDir — make `dir` pass production isProjectRoot (projectRootBound.cjs
 * hasProjectMarker) by creating the ops-root marker dir inside it. Returns `dir`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { OPS_ROOT_DIR } = require('../../src/main/lib/opsOwnership.cjs');

function markProjectDir(dir) {
  fs.mkdirSync(path.join(dir, OPS_ROOT_DIR), { recursive: true });
  return dir;
}

module.exports = { markProjectDir };
