'use strict';
/**
 * rename-rules.cjs — the source of truth for patches/<tag>/*.patch.
 *
 * Each patch is a list of exact-literal edits (file, from, to) or new files.
 * `make-patches.cjs <src> <tag>` applies them to a clean export of <tag> and
 * writes one unified diff per patch. A `from` that matches nothing fails the
 * generator, so a bump notices a moved literal instead of silently skipping it.
 *
 * SM layout (desktop-control-embedded.md, Rename list): everything lives under
 * one desktop root, $SM_DESKTOP_HOME (set by SM's runtime), falling back to
 * ~/.config/session-manager/desktop. config = <root>/config.toml,
 * data = <root>/data, consent = <root>/data/consent.json, logs = <root>/logs.
 *
 * Cherry-picked fixes (upstream fixes SM carries before upstream ships them;
 * each entry has `cherryPick` + `header`). Drop one at the tag named here: once
 * upstream ships it, the next bump's apply-patches run shows a STALE hunk for
 * it, which means delete the entry, not refresh it.
 *   - 0006-pipewire-framerate-cosmic.patch — issue walidboulanouar/freefall#1977,
 *     PR #1999 (igorgomes3, oliverhees). Dropped at: the first tag that merges
 *     PR #1999 (not in v0.3.0).
 */

const APP_ID = 'run.bilko.session-manager.desktop';

const PY_HELPER = `"""Session Manager desktop paths (SM rename patch, not upstream).

SM's runtime sets SM_DESKTOP_HOME; without it the kernel still keeps out of
upstream's own dot-folders.
"""

import os
from pathlib import Path


def root() -> Path:
    env = os.environ.get("SM_DESKTOP_HOME")
    if env:
        return Path(env).expanduser()
    return Path.home() / ".config" / "session-manager" / "desktop"


def config_file() -> Path:
    return root() / "config.toml"


def data_dir() -> Path:
    return root() / "data"


def logs_dir() -> Path:
    return root() / "logs"
`;

const SWIFT_HELPER = `import Foundation

/// Session Manager desktop paths (SM rename patch, not upstream).
/// SM's runtime sets SM_DESKTOP_HOME; the fallback keeps out of ~/.freefall.
public enum SMPaths {
    public static var root: URL {
        if let env = ProcessInfo.processInfo.environment["SM_DESKTOP_HOME"], !env.isEmpty {
            return URL(fileURLWithPath: (env as NSString).expandingTildeInPath)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/session-manager/desktop")
    }
    public static var configFile: URL { root.appendingPathComponent("config.toml") }
    public static var dataDir: URL { root.appendingPathComponent("data") }
    public static var logsDir: URL { root.appendingPathComponent("logs") }
}
`;

const PY = '__import__("freefall.sm_paths").sm_paths';

/** @type {Record<string, {rows: string[], newFiles?: Record<string,string>, edits: {file:string, from:string, to:string}[]}>} */
const PATCHES = {
  '0001-process-names.patch': {
    rows: ['processes freefall-brain/-linux/-windows/-client -> sm-desktop-*'],
    edits: [
      { file: 'clients/linux/Cargo.toml', from: '[[bin]]\nname = "freefall-linux"', to: '[[bin]]\nname = "sm-desktop-linux"' },
      { file: 'clients/windows/Cargo.toml', from: '[[bin]]\nname = "freefall-windows"', to: '[[bin]]\nname = "sm-desktop-windows"' },
      { file: 'clients/linux/src/lib.rs', from: '    "freefall-linux/",', to: '    "sm-desktop-linux/",' },
      { file: 'clients/linux/src/lib.rs', from: 'strip_prefix("freefall-linux/")', to: 'strip_prefix("sm-desktop-linux/")' },
      { file: 'clients/windows/src/lib.rs', from: '    "freefall-windows/",', to: '    "sm-desktop-windows/",' },
      { file: 'clients/windows/src/lib.rs', from: 'strip_prefix("freefall-windows/")', to: 'strip_prefix("sm-desktop-windows/")' },
      { file: 'clients/linux/src/windows.rs', from: 'ClientConfig::new("freefall-linux")', to: 'ClientConfig::new("sm-desktop-linux")' },
      {
        file: 'clients/protocol/src/lib.rs',
        from: '        "freefall-windows" => Some("windows"),\n        "freefall-linux" => Some("linux"),',
        to: '        "sm-desktop-windows" => Some("windows"),\n        "sm-desktop-linux" => Some("linux"),',
      },
      { file: 'clients/protocol/src/lib.rs', from: 'platform_of("freefall-windows/0.1"), Some', to: 'platform_of("sm-desktop-windows/0.1"), Some' },
      { file: 'clients/protocol/src/lib.rs', from: 'platform_of("freefall-linux/0.1"), Some', to: 'platform_of("sm-desktop-linux/0.1"), Some' },
      { file: 'clients/linux/packaging/AppRun', from: 'CLIENT="$HERE/usr/bin/freefall-linux"', to: 'CLIENT="$HERE/usr/bin/sm-desktop-linux"' },
      { file: 'clients/linux/packaging/AppRun', from: 'sys.argv[0] = "freefall-brain"', to: 'sys.argv[0] = "sm-desktop-brain"' },
      { file: 'app/Package.swift', from: '.executable(name: "freefall-client", targets: ["freefall-client"])', to: '.executable(name: "sm-desktop-mac", targets: ["freefall-client"])' },
      { file: 'clients/windows/src/brain.rs', from: 'run freefall-brain.cmd in another terminal', to: 'run sm-desktop-brain.cmd in another terminal' },
      { file: 'clients/windows/src/brain.rs', from: '     (freefall-brain.cmd --port N).";', to: '     (sm-desktop-brain.cmd --port N).";' },
      { file: 'app/Sources/freefall-client/Probe.swift', from: '("freefall-client: " + msg', to: '("sm-desktop-mac: " + msg' },
    ],
  },
  '0002-app-id.patch': {
    rows: ['ai.freefall.app -> run.bilko.session-manager.desktop'],
    edits: [
      { file: 'clients/linux/src/monitor.rs', from: 'pub const DEFAULT_APP_ID: &str = "ai.freefall.app";', to: `pub const DEFAULT_APP_ID: &str = "${APP_ID}";` },
      { file: 'clients/linux/src/monitor.rs', from: 'bind_error(bind, "ai.freefall.app", ', to: `bind_error(bind, "${APP_ID}", ` },
      { file: 'clients/linux/src/monitor.rs', from: 'e.contains("ai.freefall.app.desktop")', to: `e.contains("${APP_ID}.desktop")` },
      { file: 'src/freefall/cli.py', from: 'APP_ID = "ai.freefall.app"', to: `APP_ID = "${APP_ID}"` },
      { file: 'app/Sources/FreefallClient/KeychainWrite.swift', from: '?? "ai.freefall.app"', to: `?? "${APP_ID}"` },
      { file: 'app/Resources/Freefall-Info.plist', from: '<string>ai.freefall.app</string>', to: `<string>${APP_ID}</string>` },
    ],
  },
  '0003-config-dir.patch': {
    rows: ['~/.config/freefall -> desktop/'],
    newFiles: { 'src/freefall/sm_paths.py': PY_HELPER, 'app/Sources/FreefallCore/SMPaths.swift': SWIFT_HELPER },
    edits: [
      { file: 'src/freefall/config.py', from: 'Path.home() / ".config" / "freefall" / "config.toml",', to: `${PY}.config_file(),` },
      {
        file: 'app/Sources/FreefallApp/AppState.swift',
        from: 'let config = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config/freefall/config.toml")',
        to: 'let config = SMPaths.configFile',
      },
      { file: 'src/freefall/providers/_http.py', from: 'in ~/.config/freefall/config.toml,"', to: 'in the Session Manager desktop config.toml,"' },
      { file: 'app/Sources/FreefallCore/CompanionNotice.swift', from: 'set stt in ~/.config/freefall/config.toml. "', to: 'set stt in the Session Manager desktop config.toml. "' },
    ],
  },
  '0004-data-dir.patch': {
    rows: ['~/.freefall (memory, control-* sockets, models) -> desktop/data/'],
    edits: [
      { file: 'src/freefall/config.py', from: 'data_dir: str = str(Path.home() / ".freefall")', to: `data_dir: str = str(${PY}.data_dir())` },
      { file: 'src/freefall/server/__init__.py', from: '    directory = Path.home() / ".freefall"\n', to: `    directory = ${PY}.data_dir()\n` },
      { file: 'src/freefall/server/__init__.py', from: '"~/.freefall must be private (0700)"', to: '"the SM desktop data dir must be private (0700)"' },
      { file: 'src/freefall/safety/acting.py', from: 'return Path.home() / ".freefall" / FILE_NAME', to: `return ${PY}.data_dir() / FILE_NAME` },
      { file: 'src/freefall/providers/chatgpt.py', from: 'or Path.home() / ".freefall").expanduser()', to: `or ${PY}.data_dir()).expanduser()` },
      { file: 'src/freefall/audio/local_speech.py', from: 'return Path.home() / "Library/Application Support/Freefall/models"\n    return Path.home() / ".freefall/models"', to: `return ${PY}.data_dir() / "models"\n    return ${PY}.data_dir() / "models"` },
      { file: 'app/Sources/FreefallCore/Memory.swift', from: 'FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".freefall")', to: 'SMPaths.dataDir' },
    ],
  },
  '0005-consent-file.patch': {
    rows: ['consent ~/.freefall/client-consent(.json) -> desktop/data/consent.json'],
    edits: [
      { file: 'clients/core/src/consent.rs', from: 'pub const FILE: &str = "client-consent.json";', to: 'pub const FILE: &str = "consent.json";' },
      {
        file: 'clients/core/src/consent.rs',
        from: 'pub fn default_path() -> Option<PathBuf> {\n',
        to: 'pub fn default_path() -> Option<PathBuf> {\n    // SM rename patch: consent lives in SM\'s desktop data dir.\n    if let Some(root) = std::env::var_os("SM_DESKTOP_HOME").filter(|h| !h.is_empty()) {\n        return Some(Path::new(&root).join("data").join(FILE));\n    }\n',
      },
      { file: 'clients/core/src/consent.rs', from: '    Some(Path::new(&home).join(".freefall").join(FILE))', to: '    Some(Path::new(&home).join(".config").join("session-manager").join("desktop").join("data").join(FILE))' },
    ],
  },
  '0006-log-dirs.patch': {
    rows: ['~/Library/Application Support/Freefall (readiness.json, brain.json) -> desktop/logs/'],
    edits: [
      { file: 'src/freefall/app_status.py', from: '    return (home or Path.home()) / STATUS_FILE', to: `    if home is None:\n        return ${PY}.logs_dir() / "readiness.json"\n    return home / STATUS_FILE` },
      {
        file: 'app/Sources/FreefallCore/InputReadiness.swift',
        from: 'home.appendingPathComponent("Library/Application Support/Freefall/readiness.json")',
        to: 'home == FileManager.default.homeDirectoryForCurrentUser\n            ? SMPaths.logsDir.appendingPathComponent("readiness.json")\n            : home.appendingPathComponent("Library/Application Support/Freefall/readiness.json")',
      },
      {
        file: 'app/Sources/FreefallClient/BrainProcess.swift',
        from: 'FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]\n            .appendingPathComponent("Freefall/brain.json")',
        to: 'SMPaths.logsDir.appendingPathComponent("brain.json")',
      },
    ],
  },
  '0006-pipewire-framerate-cosmic.patch': {
    rows: ['cherry-pick: pw.rs VideoFramerate range max 30/1 -> 360/1 (COSMIC portal offers fixed 60/1)'],
    cherryPick: { issue: 'walidboulanouar/freefall#1977', pr: 'walidboulanouar/freefall#1999', dropAt: 'first tag that merges PR #1999' },
    header: [
      'SM cherry-pick (not a rename): widen the PipeWire VideoFramerate range max',
      'from 30/1 to 360/1 in format_pod so capture negotiates on Pop!_OS COSMIC,',
      'whose portal offers a fixed 60/1 ("no more output formats" otherwise).',
      'Upstream: issue walidboulanouar/freefall#1977 (reporter-confirmed fix),',
      'PR walidboulanouar/freefall#1999 by igorgomes3 and oliverhees (open at v0.3.0).',
      'Only the framerate range is taken; the PR\'s portal.rs and frame-layout',
      'validation changes are not. Drop this patch at the first tag that ships it.',
    ],
    edits: [
      {
        file: 'clients/linux/src/pw.rs',
        from: '            spa::utils::Fraction { num: 0, denom: 1 },\n            spa::utils::Fraction { num: 30, denom: 1 }\n',
        to: '            spa::utils::Fraction { num: 0, denom: 1 },\n            spa::utils::Fraction { num: 360, denom: 1 }\n',
      },
    ],
  },
};

/**
 * Renames done by env var at runtime rather than by patch (SM's runtime sets
 * these when it launches the kernel; SM never reads a user's own FREEFALL_*).
 */
const ENV_RENAMES = {
  SM_DESKTOP_HOME: 'SM desktop root (added by patch 0003); config/data/logs derive from it',
  FREEFALL_APP_ID: APP_ID,
  FREEFALL_CONFIG: '<root>/config.toml',
  FREEFALL_DATA_DIR: '<root>/data',
  FREEFALL_MODELS_DIR: '<root>/data/models',
  FREEFALL_KEYCHAIN_SERVICE: APP_ID,
  FREEFALL_INSTALL_DIR: 'SM kernel install dir',
  FREEFALL_MCP_TOKEN: 'per-run token minted by SM',
  FREEFALL_PYTHON: 'SM-bundled python',
  FREEFALL_CLIENT: 'path to sm-desktop-<os> binary',
};

/** Upstream names the coverage test greps for after the patches apply. */
const UPSTREAM_NAMES = [
  'ai.freefall.app',
  '.config/freefall',
  '"freefall" / "config.toml"',
  '/ ".freefall"',
  '".freefall"',
  '.freefall/',
  'client-consent',
  'Application Support/Freefall',
  '"freefall-brain"',
  '"freefall-linux',
  '"freefall-windows',
  '"freefall-client"',
];

/** Paths the coverage grep scans: the kernel SM builds (no UI app, docs, CI). */
const COVERAGE_PATHS = [
  'src/freefall',
  'clients/core/src',
  'clients/linux/src',
  'clients/linux/Cargo.toml',
  'clients/linux/packaging/AppRun',
  'clients/windows/src',
  'clients/windows/Cargo.toml',
  'clients/protocol/src',
  'app/Package.swift',
  'app/Sources/FreefallCore',
  'app/Sources/FreefallClient',
  'app/Sources/freefall-client',
];

module.exports = { APP_ID, PATCHES, ENV_RENAMES, UPSTREAM_NAMES, COVERAGE_PATHS };
