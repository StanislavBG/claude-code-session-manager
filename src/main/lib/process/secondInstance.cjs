'use strict';

/**
 * secondInstance.cjs — what the running app does when a second launch hands over its argv.
 * The two flags come from OS custom shortcuts, so neither may steal focus: they return before
 * the window is read. Stop is tested first so it wins when both flags are present.
 */

/**
 * @param {string[]} argv the second launch's argv
 * @param {{
 *   desktopStop: { wantsDesktopStop: (argv: string[]) => boolean, stopFromCommand: () => Promise<void> },
 *   voice: { wantsVoiceToggle: (argv: string[]) => boolean, toggleFromCommand: () => any },
 *   getMainWindow: () => (import('electron').BrowserWindow | null | undefined),
 * }} deps getMainWindow is called per launch: the window can be replaced while the app runs
 * @returns {void}
 */
function handleSecondInstance(argv, { desktopStop, voice, getMainWindow }) {
  // `--desktop-stop`: stop the desktop task + Ambient turn. stopFromCommand never rejects.
  if (desktopStop.wantsDesktopStop(argv)) {
    void desktopStop.stopFromCommand();
    return;
  }
  // `--voice-toggle`: toggle push-to-talk.
  if (voice.wantsVoiceToggle(argv)) {
    voice.toggleFromCommand();
    return;
  }
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

module.exports = { handleSecondInstance };
