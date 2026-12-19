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
 *   - 0007-pipewire-framerate-cosmic.patch — issue walidboulanouar/freefall#1977,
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

/** 0008: the confirm relay to SM (wire protocol shared with SM's runtime). */
const SM_CONFIRM_RS = String.raw`//! Supervised drive (SM patch, not upstream): the confirm relay to Session
//! Manager. On confirm.request the client prints one line on stdout,
//!
//!     SM-CONFIRM {"confirm_id":"c1","summary":"...","countdown_s":60}
//!
//! and waits for SM's answer, one JSON line on stdin:
//!
//!     {"confirm_id":"c1","approved":true}
//!
//! Lines for another confirm_id are ignored. The deadline passing, EOF or a
//! malformed line is a deny, and so is Esc twice while waiting.

use std::io::{BufRead, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;

pub const PREFIX: &str = "SM-CONFIRM ";
/// The longest wait between two polls of the user monitor.
pub const SLICE: Duration = Duration::from_millis(100);
pub const DEFAULT_COUNTDOWN_S: u64 = 60;
pub const MAX_COUNTDOWN_S: u64 = 120;

/// The brain's countdown, in whole seconds within 1..=120. A non-finite or
/// non-positive value uses the default.
pub fn clamp_countdown(s: f64) -> u64 {
    if !s.is_finite() || s <= 0.0 {
        return DEFAULT_COUNTDOWN_S;
    }
    (s.round() as u64).clamp(1, MAX_COUNTDOWN_S)
}

#[derive(Serialize)]
struct Ask<'a> {
    confirm_id: &'a str,
    summary: &'a str,
    countdown_s: u64,
}

/// The one stdout line for a confirmation (serde escapes newlines and quotes).
pub fn line(confirm_id: &str, summary: &str, countdown_s: u64) -> String {
    let ask = Ask {
        confirm_id,
        summary,
        countdown_s,
    };
    format!("{PREFIX}{}", serde_json::to_string(&ask).expect("strings serialise"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reply {
    Answer(bool),
    /// An answer for another confirm_id.
    Other,
    Malformed,
}

pub fn parse(line: &str, confirm_id: &str) -> Reply {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
        return Reply::Malformed;
    };
    match v.get("confirm_id").and_then(|id| id.as_str()) {
        None => Reply::Malformed,
        Some(id) if id != confirm_id => Reply::Other,
        Some(_) => match v.get("approved").and_then(|a| a.as_bool()) {
            Some(approved) => Reply::Answer(approved),
            None => Reply::Malformed,
        },
    }
}

/// The lines of stdin, from one reader thread started on first use. The
/// channel disconnects at EOF.
pub fn stdin_lines() -> &'static Mutex<Receiver<String>> {
    static LINES: OnceLock<Mutex<Receiver<String>>> = OnceLock::new();
    LINES.get_or_init(|| {
        let (tx, rx) = channel();
        std::thread::Builder::new()
            .name("sm-confirm-stdin".into())
            .spawn(move || {
                for line in std::io::stdin().lock().lines() {
                    let Ok(line) = line else { break };
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            })
            .expect("start the stdin reader");
        Mutex::new(rx)
    })
}

/// Drop lines that arrived while no confirmation was waiting (a late answer
/// to one that timed out).
pub fn drain(rx: &Receiver<String>) {
    while rx.try_recv().is_ok() {}
}

/// Wait up to countdown for the answer to confirm_id, in slices of at most
/// [SLICE]. stopped() polls the user monitor between slices.
pub fn wait(
    rx: &Receiver<String>,
    confirm_id: &str,
    countdown: Duration,
    mut elapsed: impl FnMut() -> Duration,
    mut stopped: impl FnMut() -> bool,
) -> bool {
    loop {
        if stopped() {
            return false;
        }
        let left = countdown.saturating_sub(elapsed());
        if left.is_zero() {
            return false;
        }
        match rx.recv_timeout(left.min(SLICE)) {
            Ok(l) => match parse(&l, confirm_id) {
                Reply::Answer(approved) => return approved && !stopped(),
                Reply::Other => {}
                Reply::Malformed => return false,
            },
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return false,
        }
    }
}

/// Print the SM-CONFIRM line and wait on rx for the answer.
pub fn ask_on(
    rx: &Receiver<String>,
    out: &mut impl FnMut(String),
    confirm_id: &str,
    summary: &str,
    countdown_s: f64,
    elapsed: impl FnMut() -> Duration,
    stopped: impl FnMut() -> bool,
) -> bool {
    drain(rx);
    let secs = clamp_countdown(countdown_s);
    out(line(confirm_id, summary, secs));
    wait(rx, confirm_id, Duration::from_secs(secs), elapsed, stopped)
}

/// [ask_on] with the real stdin reader and stdout.
pub fn ask(
    confirm_id: &str,
    summary: &str,
    countdown_s: f64,
    elapsed: impl FnMut() -> Duration,
    stopped: impl FnMut() -> bool,
) -> bool {
    let rx = stdin_lines().lock().unwrap_or_else(|e| e.into_inner());
    let mut print = |l: String| {
        let stdout = std::io::stdout();
        let mut lock = stdout.lock();
        println!("{l}");
        let _ = lock.flush();
    };
    ask_on(&rx, &mut print, confirm_id, summary, countdown_s, elapsed, stopped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Sender;

    const FIXTURE: &str = r#"SM-CONFIRM {"confirm_id":"c1","summary":"press #2 (button \"Delete\")","countdown_s":60}"#;

    /// A clock that advances step per read.
    fn clock(step: Duration) -> impl FnMut() -> Duration {
        let mut t = Duration::ZERO;
        move || {
            let now = t;
            t += step;
            now
        }
    }

    fn pair() -> (Sender<String>, Receiver<String>) {
        channel()
    }

    fn ask_c1(rx: &Receiver<String>, stopped: impl FnMut() -> bool) -> (bool, Vec<String>) {
        let mut out = Vec::new();
        let approved = ask_on(
            rx,
            &mut |l| out.push(l),
            "c1",
            "press #2 (button \"Delete\")",
            60.0,
            clock(Duration::from_secs(20)),
            stopped,
        );
        (approved, out)
    }

    #[test]
    fn the_fixture_line_is_what_is_printed() {
        assert_eq!(line("c1", "press #2 (button \"Delete\")", 60), FIXTURE);
    }

    /// Send line after the ask began (the ask drains what came before).
    fn answer_later(tx: Sender<String>, line: &str) -> std::thread::JoinHandle<Sender<String>> {
        let line = line.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            tx.send(line).unwrap();
            tx
        })
    }

    #[test]
    fn approve_and_deny() {
        for (answer, want) in [(true, true), (false, false)] {
            let (tx, rx) = pair();
            let late = answer_later(tx, &format!(r#"{{"confirm_id":"c1","approved":{answer}}}"#));
            let mut out = Vec::new();
            let approved = ask_on(&rx, &mut |l| out.push(l), "c1", "press #2 (button \"Delete\")", 60.0, || Duration::ZERO, || false);
            late.join().unwrap();
            assert_eq!(approved, want);
            assert_eq!(out, [FIXTURE]);
        }
    }

    #[test]
    fn timeout_denies() {
        let (_tx, rx) = pair();
        let (approved, out) = ask_c1(&rx, || false);
        assert!(!approved);
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn eof_and_malformed_deny() {
        let (tx, rx) = pair();
        drop(tx);
        assert!(!ask_c1(&rx, || false).0, "EOF");
        let (tx, rx) = pair();
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            tx.send("yes please".into()).unwrap();
            std::thread::sleep(Duration::from_millis(500));
            let _ = tx.send(r#"{"confirm_id":"c1","approved":true}"#.into());
        });
        let mut out = Vec::new();
        assert!(!ask_on(&rx, &mut |l| out.push(l), "c1", "x", 60.0, || Duration::ZERO, || false), "malformed");
        feeder.join().unwrap();
        assert_eq!(parse(r#"{"confirm_id":"c1"}"#, "c1"), Reply::Malformed);
        assert_eq!(parse(r#"{"confirm_id":"c1","approved":"true"}"#, "c1"), Reply::Malformed);
    }

    #[test]
    fn mismatched_ids_are_ignored_until_the_answer_or_the_deadline() {
        let (tx, rx) = pair();
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            tx.send(r#"{"confirm_id":"c0","approved":true}"#.into()).unwrap();
            tx.send(r#"{"confirm_id":"c1","approved":true}"#.into()).unwrap();
            tx
        });
        let mut out = Vec::new();
        assert!(ask_on(&rx, &mut |l| out.push(l), "c1", "x", 60.0, || Duration::ZERO, || false));
        let tx = feeder.join().unwrap();
        // Only another id's answer: the deadline passes, deny.
        tx.send(r#"{"confirm_id":"c9","approved":true}"#.into()).unwrap();
        assert!(!wait(&rx, "c1", Duration::from_secs(1), clock(Duration::from_millis(400)), || false));
    }

    #[test]
    fn a_stale_line_from_a_timed_out_confirm_does_not_answer_the_next() {
        let (tx, rx) = pair();
        assert!(!ask_c1(&rx, || false).0, "c1 timed out");
        // The owner's late answers arrive while nothing waits: one for c1, one malformed.
        tx.send(r#"{"confirm_id":"c1","approved":true}"#.into()).unwrap();
        tx.send("garbage".into()).unwrap();
        let mut out = Vec::new();
        let approved = ask_on(&rx, &mut |l| out.push(l), "c2", "y", 1.0, clock(Duration::from_millis(300)), || false);
        assert!(!approved, "the stale lines were drained, c2 timed out");
        assert!(rx.try_recv().is_err());
        let feeder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            tx.send(r#"{"confirm_id":"c3","approved":true}"#.into()).unwrap();
            tx
        });
        let mut out = Vec::new();
        assert!(ask_on(&rx, &mut |l| out.push(l), "c3", "z", 60.0, || Duration::ZERO, || false));
        drop(feeder.join().unwrap());
    }

    #[test]
    fn esc_twice_while_waiting_denies() {
        let (_tx, rx) = pair();
        let mut polls = 0;
        let (approved, _) = ask_c1(&rx, || {
            polls += 1;
            polls >= 3
        });
        assert!(!approved);
        assert_eq!(polls, 3);
        // An answer that arrives with the stop is still a deny.
        let (tx, rx) = pair();
        tx.send(r#"{"confirm_id":"c1","approved":true}"#.into()).unwrap();
        let mut polls = 0;
        assert!(!wait(&rx, "c1", Duration::from_secs(60), || Duration::ZERO, || {
            polls += 1;
            polls >= 2
        }));
    }

    #[test]
    fn waits_in_slices_of_at_most_100_ms() {
        let (_tx, rx) = pair();
        let mut polls = 0u32;
        let start = std::time::Instant::now();
        assert!(!wait(&rx, "c1", Duration::from_millis(450), || start.elapsed(), || {
            polls += 1;
            false
        }));
        assert!(polls >= 5, "polled {polls} times in 450 ms");
    }

    #[test]
    fn countdown_is_clamped() {
        assert_eq!(clamp_countdown(60.0), 60);
        assert_eq!(clamp_countdown(0.2), 1);
        assert_eq!(clamp_countdown(500.0), 120);
        for bad in [0.0, -5.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(clamp_countdown(bad), 60, "{bad}");
        }
    }

    #[test]
    fn a_summary_with_a_newline_and_a_quote_is_one_line_that_round_trips() {
        let summary = "type \"hi\"\nthen press Enter";
        let l = line("c7", summary, clamp_countdown(f64::NAN));
        assert_eq!(l.lines().count(), 1);
        let json = l.strip_prefix(PREFIX).unwrap();
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(v["confirm_id"], "c7");
        assert_eq!(v["summary"], summary);
        assert_eq!(v["countdown_s"], 60);
    }
}
`;

/** 0008: runner tests appended to the upstream test module. */
const RUNNER_TESTS = String.raw`
    // SM patch 0008: supervised drive.
    #[test]
    fn drive_needs_supervised_and_supervised_never_implies_yes() {
        let err = parse_args(&s(&["--mode", "drive"])).unwrap_err();
        assert_eq!(err, "drive mode needs the app's consent flow, which this headless client does not have");
        let a = parse_args(&s(&["--mode", "drive", "--supervised"])).unwrap();
        assert_eq!((a.mode, a.supervised, a.yes), (Mode::Drive, true, false));
        let mut cfg = ClientConfig::new("test");
        cfg.mode = a.mode;
        apply_supervision(&mut cfg, &a);
        assert!(cfg.drive_consent);
        assert_eq!(cfg.confirm, ConfirmPolicy::Stdio);
        assert!(USAGE.contains("drive") && USAGE.contains("--supervised"));
    }

    #[test]
    fn supervised_leaves_other_modes_as_they_were() {
        for mode in ["dry-run", "guide"] {
            let a = parse_args(&s(&["--mode", mode, "--supervised"])).unwrap();
            assert_eq!(a.mode, Mode::parse(mode).unwrap());
            let mut cfg = ClientConfig::new("test");
            cfg.mode = a.mode;
            apply_supervision(&mut cfg, &a);
            assert!(!cfg.drive_consent, "{mode}");
            assert_eq!(cfg.confirm, ConfirmPolicy::Stdio);
        }
        assert!(parse_args(&s(&["--mode", "background", "--supervised"])).is_err(), "still needs --private");
        let a = parse_args(&s(&["--mode", "dry-run"])).unwrap();
        assert!(!a.supervised);
        let mut cfg = ClientConfig::new("test");
        apply_supervision(&mut cfg, &a);
        assert_eq!((cfg.drive_consent, cfg.confirm), (false, ConfirmPolicy::Deny));
    }
`;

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
  '0007-pipewire-framerate-cosmic.patch': {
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
  '0008-supervised-drive.patch': {
    rows: ['SM feature: --mode drive --supervised runs (drive_consent) and relays confirm.request to SM over stdout/stdin'],
    header: [
      'SM feature (not a rename): supervised drive for the headless client.',
      '--mode drive stays refused unless --supervised is given; with it the client',
      'sends drive_consent=true and answers each confirm.request by printing one',
      'SM-CONFIRM {json} line on stdout and reading the owner\'s answer line from',
      'stdin (clients/core/src/sm_confirm.rs). No answer, EOF or a bad line denies.',
    ],
    newFiles: { 'clients/core/src/sm_confirm.rs': SM_CONFIRM_RS },
    edits: [
      { file: 'clients/core/src/lib.rs', from: 'pub mod session;\n', to: 'pub mod session;\npub mod sm_confirm;\n' },
      {
        file: 'clients/core/src/safety.rs',
        from: 'pub enum ConfirmPolicy {\n    #[default]\n    Deny,\n    Approve,\n}',
        to: 'pub enum ConfirmPolicy {\n    #[default]\n    Deny,\n    Approve,\n    /// SM patch: ask Session Manager over stdout/stdin (sm_confirm.rs).\n    Stdio,\n}',
      },
      {
        file: 'clients/core/src/session.rs',
        from: '                let approved = self.cfg.confirm == ConfirmPolicy::Approve && !self.stopped;\n',
        to: [
          '                let approved = match self.cfg.confirm {',
          '                    ConfirmPolicy::Deny => false,',
          '                    ConfirmPolicy::Approve => !self.stopped,',
          '                    // SM patch: the owner answers through Session Manager. Already',
          '                    // stopped: deny without asking.',
          '                    ConfirmPolicy::Stdio => {',
          '                        !self.stopped && {',
          '                            let asked = Instant::now();',
          '                            crate::sm_confirm::ask(&r.confirm_id, &r.summary, r.countdown_s, || asked.elapsed(), || {',
          '                                // Esc twice (KillAll) sets self.stopped; a failed poll ends the wait too.',
          '                                self.poll_user().is_err() || self.stopped',
          '                            })',
          '                        }',
          '                    }',
          '                };',
          '',
        ].join('\n'),
      },
      {
        file: 'clients/core/src/runner.rs',
        from: '    pub yes: bool,\n}',
        to: '    pub yes: bool,\n    /// SM patch: Session Manager supervises the run. Allows `--mode drive`\n    /// and relays each confirmation to SM (sm_confirm.rs). Never implies --yes.\n    pub supervised: bool,\n}',
      },
      { file: 'clients/core/src/runner.rs', from: '        yes: false,\n    };', to: '        yes: false,\n        supervised: false,\n    };' },
      { file: 'clients/core/src/runner.rs', from: '            "--yes" => a.yes = true,\n', to: '            "--yes" => a.yes = true,\n            "--supervised" => a.supervised = true,\n' },
      {
        file: 'clients/core/src/runner.rs',
        from: '    if a.mode == Mode::Drive {\n',
        to: '    // SM patch: a supervised run has SM\'s consent flow, so drive may run.\n    if a.mode == Mode::Drive && !a.supervised {\n',
      },
      {
        file: 'clients/core/src/runner.rs',
        from: '[--mode dry-run|background|guide] [--private NAME] [--seconds N] [--yes]";',
        to: '[--mode dry-run|background|guide|drive] [--private NAME] [--seconds N] [--yes] [--supervised]";\n\n/// SM patch: what `--supervised` changes in the session config. Drive gets\n/// its consent, and confirmations go to SM instead of being denied.\npub fn apply_supervision(cfg: &mut ClientConfig, a: &Args) {\n    cfg.drive_consent = a.supervised && a.mode == Mode::Drive;\n    if a.supervised {\n        cfg.confirm = ConfirmPolicy::Stdio;\n    }\n}',
      },
      { file: 'clients/core/src/runner.rs', from: '    cfg.mode = a.mode;\n', to: '    cfg.mode = a.mode;\n    apply_supervision(&mut cfg, a);\n' },
      {
        file: 'clients/core/src/runner.rs',
        from: 'use crate::protocol::{BrainEvent, DEFAULT_BRAIN_URL, Mode};\n',
        to: 'use crate::protocol::{BrainEvent, DEFAULT_BRAIN_URL, Mode};\nuse crate::safety::ConfirmPolicy;\n',
      },
      {
        file: 'clients/core/src/runner.rs',
        from: '            Some("FixtureApp")\n        );\n    }\n}\n',
        to: '            Some("FixtureApp")\n        );\n    }\n' + RUNNER_TESTS + '}\n',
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
