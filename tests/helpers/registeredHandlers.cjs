'use strict';

/**
 * registeredHandlers — run `register` with Electron's `ipcMain` stubbed through the
 * require cache, and return a Map from each channel name it registers to its handler.
 *
 * The stub lives only while `register` runs. The prior cache entry (or its absence)
 * is put back afterwards, also when `register` throws.
 *
 * Use it for a register function that requires Electron itself when it runs. One that
 * takes `ipcMain` as an argument needs no stub: pass it a fake.
 *
 * @param {() => void} register
 * @returns {Map<string, Function>}
 */
function registeredHandlers(register) {
  const electronPath = require.resolve('electron');
  const prior = require.cache[electronPath];
  const handlers = new Map();
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } },
  };
  try {
    register();
  } finally {
    if (prior) require.cache[electronPath] = prior;
    else delete require.cache[electronPath];
  }
  return handlers;
}

module.exports = { registeredHandlers };
