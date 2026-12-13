'use strict';

/**
 * videoStylesIpc.cjs — renderer IPC over the saved video styles store (videoStyles.cjs):
 * 'project-videos:styles-list' {cwd}, 'project-videos:styles-save' {cwd,name,base,referenceEntryId},
 * 'project-videos:styles-delete' {cwd,id}. Each payload is parsed by its .strict() schema in
 * ipcSchemas.cjs and cwd goes through deps.validatePath. Renderer IPC only.
 */

function defaultStore() {
  return require('./videoStyles.cjs');
}

function registerVideoStylesIpc(ipcMain, deps = {}) {
  const store = () => deps.videoStyles || defaultStore();
  ipcMain.handle('project-videos:styles-list', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosStylesList.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return store().listStyles(cwd);
  });
  ipcMain.handle('project-videos:styles-save', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosStylesSave.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return store().saveStyle(cwd, {
      name: payload.name, base: payload.base, referenceEntryId: payload.referenceEntryId,
    });
  });
  ipcMain.handle('project-videos:styles-delete', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosStylesDelete.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return store().deleteStyle(cwd, payload.id);
  });
}

module.exports = { registerVideoStylesIpc };
