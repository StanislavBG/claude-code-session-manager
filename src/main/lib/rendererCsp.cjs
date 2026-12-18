// @ts-check
'use strict';

// Content-Security-Policy injected into every renderer response by index.cjs.
// Top-level lib module: it is app-shell policy and fits no domain subfolder
// (smfileHeaders.cjs, its sibling, holds the smfile:// response headers).
//
// frame-src / frame-ancestors locked to 'none' — the app is a top-level
// Electron BrowserWindow; iframes/embedding have no legitimate use.
const RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  // Google Fonts: stylesheet served from fonts.googleapis.com, font files
  // from fonts.gstatic.com. Required for the Almanac UI (Newsreader serif,
  // Geist sans, IBM Plex Mono). The alternative — bundling via @fontsource
  // — adds ~3 packages and ~2MB to the renderer build; the network fetch
  // happens once per cold launch and is cached by Electron's HTTP cache.
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: smfile:",
  "font-src 'self' data: https://fonts.gstatic.com",
  // schemastore.org is used by Monaco for JSON schema validation
  // (settings.json — see App.tsx::installMonacoSchemas).
  // The json.schemastore.org URL redirects to www.schemastore.org, so both
  // hosts must be in the allowlist or CSP blocks the redirect.
  "connect-src 'self' https://api.anthropic.com https://registry.npmjs.org https://json.schemastore.org https://www.schemastore.org",
  // smfile: lets <video src="smfile://…"> play (Editor MediaPane, chat recordings).
  "media-src 'self' blob: smfile:",
  "worker-src 'self' blob:",
  // smfile: powers the Editor's sandboxed HTML preview iframe. The iframe is
  // sandboxed WITHOUT allow-same-origin, so its document has an opaque origin
  // and cannot reach the host even though it may run its own scripts.
  "frame-src smfile:",
  "frame-ancestors 'none'",
].join('; ') + ';';

module.exports = { RENDERER_CSP };
