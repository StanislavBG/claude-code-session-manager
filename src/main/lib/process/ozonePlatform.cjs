'use strict';
// Pick Electron's --ozone-platform. A stalled Wayland client is dropped by the compositor
// ("Fatal Wayland communication error: Broken pipe", exit 0, no dump); X11/XWayland isn't.
// SM_OZONE_PLATFORM=x11|wayland wins; auto/unset -> x11 on a Wayland session with DISPLAY.
// null = leave Electron's default alone.
function chooseOzonePlatform(env = {}) {
  const override = String(env.SM_OZONE_PLATFORM || '').trim().toLowerCase();
  if (override === 'x11' || override === 'wayland') return override;
  const session = String(env.XDG_SESSION_TYPE || '').trim().toLowerCase();
  const display = String(env.DISPLAY || '').trim();
  if (session === 'wayland' && display) return 'x11';
  return null;
}

// How to register Electron's globalShortcut. On a Wayland session only a native Wayland client
// (ozone 'wayland' + GlobalShortcutsPortal) gets real global keys via xdg-desktop-portal; under
// XWayland (default x11 ozone) X11 grabs only fire while an X11 client is focused.
function globalShortcutPlan({ platform, sessionType, ozone } = {}) {
  if (platform !== 'linux') return 'register';
  if (String(sessionType || '').trim().toLowerCase() !== 'wayland') return 'register';
  if (String(ozone || '').trim().toLowerCase() === 'wayland') return 'register';
  return 'skip-xwayland';
}

// Merge one feature into a comma-separated --enable-features value, keeping existing entries.
function mergeEnableFeatures(existing, feature) {
  const parts = String(existing || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (feature && !parts.includes(feature)) parts.push(feature);
  return parts.join(',');
}

module.exports = { chooseOzonePlatform, globalShortcutPlan, mergeEnableFeatures };
