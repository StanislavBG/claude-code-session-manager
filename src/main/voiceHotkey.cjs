/**
 * voiceHotkey — F1 push-to-talk hotkey wiring (main process).
 *
 * Two layers per F1 v2 PRD:
 *   1. Window-local: mainWindow.webContents.on('before-input-event', …) —
 *      always on, fires before xterm, blocks the terminal via preventDefault.
 *   2. Global: globalShortcut.register(...) — opt-in via voice.json.global,
 *      always toggle-only (globalShortcut has no keyup signal).
 *
 * Precedence: when window is focused, globalShortcut is unregistered so the
 * window-local layer owns the chord. On blur we re-register if global=true.
 *
 * Wayland: a native Wayland client (ozone 'wayland') registers through
 * xdg-desktop-portal's GlobalShortcuts (Chromium feature GlobalShortcutsPortal,
 * enabled by bin/cli.cjs / index.cjs). Under XWayland (default x11 ozone) X11
 * grabs only fire while an X11 client is focused, so global is skipped with a
 * one-time warn — see globalShortcutPlan in lib/process/ozonePlatform.cjs.
 */

const { app, BrowserWindow, globalShortcut, ipcMain, systemPreferences } = require('electron');
const voiceSettings = require('./voiceSettings.cjs');
const voiceWizard = require('./voiceWizard.cjs');
const { voiceHotkeyLog } = require('./lib/voice-hotkey-log.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
const { schemas, validated } = require('./ipcSchemas.cjs');
const { createVoiceEngineHandlers } = require('./lib/voice/voiceEngineIpc.cjs');
const parakeetModel = require('./lib/voice/parakeetModel.cjs');
const ortRuntime = require('./lib/voice/ortRuntime.cjs');
const { createParakeet } = require('./lib/voice/parakeetStt.cjs');
const { globalShortcutPlan } = require('./lib/process/ozonePlatform.cjs');

let mainWindow = null;
let currentConfig = null;
let beforeInputHandler = null;
// Per-press state for hold mode: we only care that *some* chord-member is
// held, then any chord-member keyup ends the press (PRD F1 v2 §Edge Cases #13).
let holdActive = false;
let globalRegisteredAccel = null;
// Suppress the first global callback within 500ms of registration to dodge
// the "key held during cold start" edge case (PRD §Edge Cases #4).
let globalRegisteredAt = 0;
// One-time Wayland warns (per process).
let warnedXwayland = false;
let warnedPortal = false;

/**
 * Map an Electron Accelerator string to a token set we can compare against
 * before-input-event Input. Handles CommandOrControl/Cmd/Ctrl/Alt/Option/
 * Shift/Super and a key (letter, F-key, or named key like Space).
 *
 * Complexity: O(p) per call where p = number of '+' segments (≤ 5 in practice).
 */
function parseAccelerator(accel) {
  if (typeof accel !== 'string' || !accel) return null;
  const parts = accel.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null; // PRD requires ≥1 modifier + 1 key
  const mods = { ctrl: false, meta: false, alt: false, shift: false };
  let key = null;
  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (p === 'commandorcontrol') {
      if (process.platform === 'darwin') mods.meta = true;
      else mods.ctrl = true;
    } else if (p === 'cmd' || p === 'command' || p === 'super') {
      mods.meta = true;
    } else if (p === 'ctrl' || p === 'control') {
      mods.ctrl = true;
    } else if (p === 'alt' || p === 'option') {
      mods.alt = true;
    } else if (p === 'shift') {
      mods.shift = true;
    } else {
      // Normalize the key part so a hand-edited voice.json with `cmd+option+v`
      // still parses despite the schema regex requiring `[A-Z]`. Uppercase
      // single letters; leave F-keys / Space / digits as the user wrote them.
      key = raw.length === 1 ? raw.toUpperCase() : raw;
    }
  }
  if (!key) return null;
  return { mods, key };
}

/** True if the modifier flags on `input` exactly match `mods`. */
function modsMatch(input, mods) {
  return (
    !!input.control === mods.ctrl &&
    !!input.meta === mods.meta &&
    !!input.alt === mods.alt &&
    !!input.shift === mods.shift
  );
}

/** True if the input.key matches an accelerator key token. */
function keyMatches(input, key) {
  const ik = String(input.key || '').toLowerCase();
  const ic = String(input.code || '').toLowerCase();
  const kk = String(key).toLowerCase();
  if (ik === kk) return true;
  // Space: input.key may be ' ' (literal space) or 'space'.
  if (kk === 'space' && (ik === ' ' || ik === 'space' || ic === 'space')) return true;
  // Letters: input.code is 'KeyV' for V key. This is robust to dead-key
  // modifier substitutions on macOS (e.g. Option+V → '√' in input.key).
  if (kk.length === 1 && /[a-z0-9]/.test(kk) && ic === `key${kk}`) return true;
  // Digit row: input.code is 'Digit1' for '1'.
  if (/^[0-9]$/.test(kk) && ic === `digit${kk}`) return true;
  // F-keys: input.code matches 'F1'..'F24', case differs.
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(kk) && ic === kk) return true;
  return false;
}

/**
 * Accelerator → the keyDown/keyUp Input pair this module's own keyMatches and
 * modsMatch accept. Single source of key shape for tests/e2e (no drift).
 * Throws when parseAccelerator rejects the string.
 */
function inputsForAccelerator(accel) {
  const parsed = parseAccelerator(accel);
  if (!parsed) throw new Error(`voiceHotkey.parseAccelerator rejected ${JSON.stringify(accel)}`);
  const k = parsed.key;
  const kl = k.toLowerCase();
  let key = k;
  let code = k;
  if (kl === 'space') { key = ' '; code = 'Space'; }
  else if (/^[a-z]$/.test(kl)) { key = kl; code = `Key${kl.toUpperCase()}`; }
  else if (/^[0-9]$/.test(kl)) { key = kl; code = `Digit${kl}`; }
  else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(kl)) { key = kl.toUpperCase(); code = kl.toUpperCase(); }
  const base = {
    key, code,
    control: parsed.mods.ctrl, shift: parsed.mods.shift, alt: parsed.mods.alt, meta: parsed.mods.meta,
    isAutoRepeat: false,
  };
  return { down: { type: 'keyDown', ...base }, up: { type: 'keyUp', ...base } };
}

/** True if `input.key` is one of the chord's modifier keys (for hold-end). */
function isChordMemberRelease(input, parsed) {
  const k = String(input.key || '').toLowerCase();
  if (parsed.mods.ctrl && (k === 'control')) return true;
  if (parsed.mods.meta && (k === 'meta' || k === 'cmd' || k === 'command' || k === 'os' || k === 'super')) return true;
  if (parsed.mods.alt && (k === 'alt' || k === 'option')) return true;
  if (parsed.mods.shift && (k === 'shift')) return true;
  return false;
}

function detachBeforeInput() {
  if (mainWindow && !mainWindow.isDestroyed() && beforeInputHandler) {
    try { mainWindow.webContents.removeListener('before-input-event', beforeInputHandler); } catch { /* */ }
  }
  beforeInputHandler = null;
  holdActive = false;
}

function attachBeforeInput() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  detachBeforeInput();
  const cfg = currentConfig;
  if (!cfg) return;
  const parsed = parseAccelerator(cfg.accelerator);
  if (!parsed) {
    voiceHotkeyLog('error', 'register-failed', {
      accelerator: cfg.accelerator,
      platform: process.platform,
      sessionType: process.env.XDG_SESSION_TYPE || null,
      reason: 'parse',
    });
    return;
  }

  const handler = (event, input) => {
    if (input.type !== 'keyDown' && input.type !== 'keyUp') return;
    // PRD F1 v2 §Auto-repeat: discard isAutoRepeat in main.
    if (input.isAutoRepeat) return;

    if (input.type === 'keyDown') {
      // For keyDown, both modifiers and the key must match exactly.
      if (!modsMatch(input, parsed.mods)) return;
      if (!keyMatches(input, parsed.key)) return;
      event.preventDefault();
      if (cfg.mode === 'hold') {
        if (holdActive) return; // ignore re-press while held
        holdActive = true;
        emitHotkey('down', 'window');
      } else {
        // Toggle: every fresh keyDown emits 'down'. Renderer state machine
        // decides whether that means start or stop.
        emitHotkey('down', 'window');
      }
      return;
    }

    // keyUp: in hold mode, any chord-member release ends the press
    // (PRD §Edge Cases #13 — modifier release timing).
    if (cfg.mode === 'hold' && holdActive) {
      const releaseEndsHold = keyMatches(input, parsed.key) || isChordMemberRelease(input, parsed);
      if (releaseEndsHold) {
        event.preventDefault();
        holdActive = false;
        emitHotkey('up', 'window');
      }
    }
  };

  mainWindow.webContents.on('before-input-event', handler);
  beforeInputHandler = handler;
}

/**
 * Run an Electron Input-like object through the live window key handler — the
 * same matcher before-input-event uses. Playwright's synthetic keys never fire
 * before-input-event, so the release e2e presses the hotkey through this.
 * Returns true when the handler consumed the input (preventDefault).
 */
function fireWindowInputForTest(input) {
  if (!beforeInputHandler) return false;
  let consumed = false;
  beforeInputHandler({ preventDefault: () => { consumed = true; } }, input);
  return consumed;
}

// E2E-only: exposed on the main-process global so Playwright's app.evaluate can reach it.
if (process.env.SM_E2E === '1') {
  globalThis.__smVoiceHotkeyE2E = { fireInput: fireWindowInputForTest };
}

function emitHotkey(phase, source) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  sendIfAlive(mainWindow, 'voice:hotkey', { phase, source });
  voiceHotkeyLog('info', phase === 'down' ? 'down' : 'up', { source });
}

// `--voice-toggle` on a second launch (an OS custom shortcut running the launcher) toggles
// push-to-talk like the global hotkey — the one path that works under XWayland on Wayland.
const VOICE_TOGGLE_FLAG = '--voice-toggle';
const COMMAND_TOGGLE_DEBOUNCE_MS = 300;
let lastCommandToggleAt = -Infinity;

function wantsVoiceToggle(argv) {
  return Array.isArray(argv) && argv.includes(VOICE_TOGGLE_FLAG);
}

// Returns true when the toggle was emitted, false when debounced (key bounce).
function toggleFromCommand() {
  const now = Date.now();
  if (now - lastCommandToggleAt < COMMAND_TOGGLE_DEBOUNCE_MS) return false;
  lastCommandToggleAt = now;
  voiceHotkeyLog('info', 'command-toggle');
  emitHotkey('down', 'global');
  return true;
}

function unregisterGlobal() {
  if (globalRegisteredAccel) {
    try { globalShortcut.unregister(globalRegisteredAccel); } catch { /* */ }
    globalRegisteredAccel = null;
  }
}

function registerGlobalIfWanted() {
  unregisterGlobal();
  const cfg = currentConfig;
  if (!cfg || !cfg.global) return;

  const sessionType = String(process.env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  let ozone = '';
  try { ozone = app.commandLine.getSwitchValue('ozone-platform') || ''; } catch { /* */ }
  const plan = globalShortcutPlan({ platform: process.platform, sessionType, ozone, display: process.env.DISPLAY });
  if (plan === 'skip-xwayland') {
    if (!warnedXwayland) {
      warnedXwayland = true;
      voiceHotkeyLog('warn', 'global-disabled-wayland', {
        accelerator: cfg.accelerator,
        sessionType: 'wayland',
        hint: 'set SM_OZONE_PLATFORM=wayland or bind an OS shortcut to the voice toggle command',
      });
    }
    return;
  }
  const viaPortal = process.platform === 'linux' && sessionType === 'wayland';

  let ok = false;
  try {
    ok = globalShortcut.register(cfg.accelerator, () => {
      // Suppress callbacks within 500ms of registration (PRD §Edge Cases #4).
      if (Date.now() - globalRegisteredAt < 500) return;
      // Global is toggle-only (no keyup). Renderer state machine handles
      // arm/disarm regardless of configured mode.
      emitHotkey('down', 'global');
    });
  } catch (err) {
    voiceHotkeyLog('error', 'register-failed', {
      accelerator: cfg.accelerator,
      platform: process.platform,
      sessionType: process.env.XDG_SESSION_TYPE || null,
      reason: err && err.message ? err.message : 'unknown',
    });
    return;
  }

  if (ok) {
    globalRegisteredAccel = cfg.accelerator;
    globalRegisteredAt = Date.now();
    voiceHotkeyLog('info', 'register', {
      accelerator: cfg.accelerator,
      global: true,
      mode: cfg.mode,
      ok: true,
      sessionType: process.env.XDG_SESSION_TYPE || null,
    });
  } else if (viaPortal) {
    if (!warnedPortal) {
      warnedPortal = true;
      voiceHotkeyLog('warn', 'global-portal-unavailable', {
        accelerator: cfg.accelerator,
        sessionType: 'wayland',
      });
    }
  } else {
    voiceHotkeyLog('warn', 'collision', {
      accelerator: cfg.accelerator,
      platform: process.platform,
    });
  }
}

function applyConfig(cfg) {
  currentConfig = cfg;
  attachBeforeInput();
  // If a focused window owns the chord, keep global unregistered until blur.
  const focused = mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused();
  if (focused) {
    unregisterGlobal();
  } else {
    registerGlobalIfWanted();
  }
  // Always log the window-local registration so the e2e test can see it
  // even if global is off / suppressed.
  voiceHotkeyLog('info', 'register', {
    accelerator: cfg.accelerator,
    global: !!cfg.global,
    mode: cfg.mode,
    ok: true,
    sessionType: process.env.XDG_SESSION_TYPE || null,
    layer: 'window',
  });
}

function attachWindow(win) {
  mainWindow = win;
  if (!mainWindow) return;
  attachBeforeInput();

  // Precedence: window focus → unregister global; blur → re-register.
  // Debounce focus 50ms so second-instance show()→focus() doesn't race
  // with a held chord. (PRD §requestSingleInstanceLock).
  // BrowserWindow emits `focus`/`blur` (not `browser-window-focus`/`-blur`,
  // which are app-level events). The legacy listener was a no-op.
  let focusDebounce = null;
  const onFocus = () => {
    if (focusDebounce) clearTimeout(focusDebounce);
    focusDebounce = setTimeout(() => unregisterGlobal(), 50);
  };
  const onBlur = () => {
    if (focusDebounce) { clearTimeout(focusDebounce); focusDebounce = null; }
    registerGlobalIfWanted();
  };
  mainWindow.on('focus', onFocus);
  mainWindow.on('blur', onBlur);
  mainWindow.on('closed', () => {
    if (focusDebounce) { clearTimeout(focusDebounce); focusDebounce = null; }
    try { mainWindow.removeListener('focus', onFocus); } catch { /* */ }
    try { mainWindow.removeListener('blur', onBlur); } catch { /* */ }
    detachBeforeInput();
    mainWindow = null;
  });
}

async function init(win) {
  attachWindow(win);
  currentConfig = await voiceSettings.load();
  applyConfig(currentConfig);
}

/**
 * Make sure the OS lets us record. Non-darwin: always 'granted' (Chromium's
 * permission handler gates there). darwin: ask when not yet granted;
 * 'restricted', a false answer or a rejected ask all read as 'denied'.
 * @returns {Promise<{status: 'granted'|'denied'}>}
 */
async function ensureMic({ platform = process.platform, prefs = systemPreferences } = {}) {
  if (platform !== 'darwin') return { status: 'granted' };
  try {
    const cur = prefs && typeof prefs.getMediaAccessStatus === 'function' ? prefs.getMediaAccessStatus('microphone') : null;
    if (cur === 'granted') return { status: 'granted' };
    if (cur === 'restricted') return { status: 'denied' };
    if (!prefs || typeof prefs.askForMediaAccess !== 'function') return { status: 'denied' };
    const ok = await prefs.askForMediaAccess('microphone');
    return { status: ok === true ? 'granted' : 'denied' };
  } catch {
    return { status: 'denied' };
  }
}

/** The speech-engine handlers registerHotkeyHandlers built (the voice.* agent ops call the same ones). @type {any} */
let voiceEngine = null;
function getVoiceEngine() {
  if (!voiceEngine) throw new Error('voice engine not registered');
  return voiceEngine;
}

function registerHotkeyHandlers() {
  ipcMain.handle('voice:ensure-mic', () => ensureMic());

  ipcMain.handle('voice:get-hotkey-config', async () => {
    if (!currentConfig) currentConfig = await voiceSettings.load();
    return currentConfig;
  });

  ipcMain.handle('voice:set-hotkey', validated(schemas.voiceSetHotkey, async (cfg) => {
    // voiceSettings.validateConfig adds cross-field checks zod can't express
    // tersely (global+hold, macOS Ctrl+Space input-source clash).
    const verdict = voiceSettings.validateConfig(cfg, { platform: process.platform });
    if (!verdict.ok) throw new Error(verdict.reason);
    await voiceSettings.save(cfg);
    currentConfig = await voiceSettings.load();
    applyConfig(currentConfig);
    if (mainWindow && !mainWindow.isDestroyed()) {
      sendIfAlive(mainWindow, 'voice:hotkey-changed', currentConfig);
    }
    return { ok: true, config: currentConfig };
  }));

  // F5 — device picker preference (additive subtree on voice.json).
  ipcMain.handle('voice:get-device-pref', async () => {
    return await voiceSettings.loadDevice();
  });

  ipcMain.handle('voice:set-device-pref', validated(schemas.voiceSetDevicePref, async (pref) => {
    await voiceSettings.saveDevice(pref);
    return { ok: true };
  }));

  // F7 wizard + F8 turn-detector (logic in voiceWizard.cjs; registered here
  // so every voice:* handler lives in this one module).
  ipcMain.handle('voice:wizard-state', () => voiceWizard.wizardState());
  ipcMain.handle('voice:wizard-complete', () => voiceWizard.wizardComplete());
  ipcMain.handle('voice:get-turn-detector', () => voiceWizard.getTurnDetector());
  ipcMain.handle('voice:get-submit', () => voiceSettings.loadSubmit());
  ipcMain.handle('voice:set-submit', validated(schemas.voiceSetSubmit, (state) => voiceSettings.saveSubmit(state)));
  ipcMain.handle('voice:set-turn-detector', validated(schemas.voiceSetTurnDetector, (state) => voiceWizard.setTurnDetector(state)));

  // TTS toggle persistence (top-level `ttsEnabled` on voice.json).
  ipcMain.handle('voice:get-tts-enabled', async () => await voiceSettings.loadTtsEnabled());
  ipcMain.handle('voice:set-tts-enabled', async (_e, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('ttsEnabled must be a boolean');
    await voiceSettings.saveTtsEnabled(enabled);
    return { ok: true, ttsEnabled: enabled };
  });

  // Speech engine (moonshine in renderer | parakeet in main). Logic in voiceEngineIpc.cjs.
  const engine = voiceEngine = createVoiceEngineHandlers({ settings: voiceSettings, model: parakeetModel, ortRuntime, createEngine: createParakeet, windowOf: (wc) => BrowserWindow.fromWebContents(wc) });
  ipcMain.handle('voice:transcribe', (e, samples) => engine.transcribe(e, samples));
  ipcMain.handle('voice:engine-status', (e) => engine.engineStatus(e));
  ipcMain.handle('voice:install-engine', (e) => engine.installEngine(e));
  ipcMain.handle('voice:set-engine', (e, payload) => engine.setEngine(e, payload));

  // Renderer pings this when isRecording flips so we can prefix the window
  // title with `● REC — ` (PRD F1 v2 §Security: privacy invariant). This is
  // `ipcMain.on` (not handle), so we can't use the validated() helper —
  // safeParse inline and silently drop malformed payloads.
  ipcMain.on('voice:set-recording', (_e, recording) => {
    const parsed = schemas.voiceSetRecording.safeParse(recording);
    if (!parsed.success) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const baseTitle = 'Claude Session Manager';
    const next = parsed.data ? `● REC — ${baseTitle}` : baseTitle;
    try { mainWindow.setTitle(next); } catch { /* */ }
  });
}

function disposeOnQuit() {
  unregisterGlobal();
  detachBeforeInput();
}

module.exports = {
  init,
  registerHotkeyHandlers,
  ensureMic,
  getVoiceEngine,
  disposeOnQuit,
  // exported for tests
  parseAccelerator,
  keyMatches,
  modsMatch,
  inputsForAccelerator,
  registerGlobalIfWanted,
  wantsVoiceToggle,
  toggleFromCommand,
  __setWindowForTest: (win) => { mainWindow = win; },
  __setConfigForTest: (cfg) => { currentConfig = cfg; },
  __attachBeforeInputForTest: () => attachBeforeInput(),
  fireWindowInputForTest,
};
