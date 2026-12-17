'use strict';

/**
 * voiceEngineIpc.cjs — handlers for voice:transcribe / engine-status /
 * install-engine / set-engine. Pure factory (deps injected) so tests call it
 * directly; voiceHotkey.cjs wires it to ipcMain. Every failure is returned as
 * { ok:false, reason }, never thrown across IPC (except set-engine schema).
 */

const os = require('node:os');
const { schemas } = require('../../ipcSchemas.cjs');
const { sendIfAlive } = require('../sendToRenderer.cjs');

const MAX_SAMPLES = 480000; // 30 s at 16 kHz

/** Wrap a bare webContents as the minimal window shape sendIfAlive expects. */
function defaultWindowOf(sender) {
  if (!sender) return null;
  return { isDestroyed: () => sender.isDestroyed(), webContents: sender };
}

/** Normalize a { bytes, total } progress report (parakeetModel / ortRuntime shape). */
function progressOf(stage, p) {
  const bytes = p && Number.isFinite(p.bytes) ? p.bytes : 0;
  const total = p && Number.isFinite(p.total) && p.total > 0 ? p.total : null;
  return { stage, bytes, total };
}

function createVoiceEngineHandlers({ settings, model, ortRuntime, createEngine, home = os.homedir(), windowOf = defaultWindowOf }) {
  let engine = null;
  let downloading = false;

  const installed = () => {
    try { return !!ortRuntime.isInstalled(home) && !!model.isInstalled(home); } catch { return false; }
  };

  function getEngine() {
    if (!engine) engine = createEngine({ dir: model.modelDir(home), home });
    return engine;
  }

  async function disposeEngine() {
    const e = engine; engine = null;
    if (e && typeof e.dispose === 'function') { try { await e.dispose(); } catch { /* ignore */ } }
  }

  async function transcribe(_event, payload) {
    const parsed = schemas.voiceTranscribe.safeParse(payload);
    if (!parsed.success) return { ok: false, reason: 'engine-error', detail: 'samples must be a Float32Array' };
    const samples = parsed.data;
    if (samples.length > MAX_SAMPLES) return { ok: false, reason: 'too-long' };
    if (samples.length === 0) return { ok: true, text: '', ms: 0 };
    if (!installed()) return { ok: false, reason: 'not-installed' };
    try {
      const r = await getEngine().transcribe(samples);
      return { ok: true, text: String((r && r.text) || ''), ms: Number((r && r.ms) || 0) };
    } catch (e) {
      return { ok: false, reason: 'engine-error', detail: String((e && e.message) || e) };
    }
  }

  async function engineStatus() {
    let current = 'moonshine';
    try { current = await settings.loadEngine(); } catch { /* default */ }
    return { engine: current, installed: installed(), downloading };
  }

  async function installEngine(event) {
    if (downloading) return { ok: false, reason: 'already-downloading' };
    downloading = true;
    const sender = event && event.sender;
    let win = null;
    try { win = sender ? windowOf(sender) : null; } catch { win = null; }
    const send = (p) => sendIfAlive(win, 'voice:engine-progress', p);
    let result;
    try {
      send({ stage: 'runtime', bytes: 0, total: null });
      const rt = await ortRuntime.install({ home, onProgress: (p) => send(progressOf('runtime', p)) });
      if (!rt || !rt.ok) {
        result = { ok: false, stage: 'runtime', ...(rt || {}), reason: (rt && rt.reason) || 'install-failed' };
      } else {
        const md = await model.install({ home, onProgress: (p) => send(progressOf('model', p)) });
        result = md && md.ok ? { ok: true } : { ok: false, stage: 'model', ...(md || {}), reason: (md && md.reason) || 'install-failed' };
      }
    } catch (e) {
      result = { ok: false, reason: 'install-failed', detail: String((e && e.message) || e) };
    } finally {
      downloading = false;
    }
    send(result.ok ? { done: true, ok: true } : { done: true, ok: false, reason: result.reason });
    return result;
  }

  async function setEngine(_event, payload) {
    const { engine: next } = schemas.voiceSetEngine.parse(payload);
    await settings.saveEngine(next);
    if (next === 'moonshine') await disposeEngine();
    return { ok: true, engine: next };
  }

  return { transcribe, engineStatus, installEngine, setEngine, MAX_SAMPLES };
}

module.exports = { createVoiceEngineHandlers, MAX_SAMPLES };
