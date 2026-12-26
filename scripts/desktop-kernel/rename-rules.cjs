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
const UINPUT_RS = String.raw`//! Drive-mode input through /dev/uinput (SM patch, not upstream).
//!
//! Used only on Wayland when the portal has no RemoteDesktop interface (Pop!_OS
//! COSMIC offers ScreenCast only). Capture still comes from a ScreenCast-only
//! portal session; pointer and keyboard go to a virtual device the kernel
//! creates: an absolute pointer plus a US-layout keyboard. Needs write access
//! to /dev/uinput (an rw ACL or the input group).
//!
//! Single monitor is the supported case: ABS_X/ABS_Y span 0 to the bottom-right
//! of the captured stream (position + size), and the compositor maps that range
//! onto its output, so a stream that does not start at the origin warns once.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::fd::AsRawFd;

use freefall_client_core::backend::Input;
use freefall_client_core::lines::Button;
use freefall_client_core::plan::PlannedEvent;
use freefall_client_core::privacy::TargetBinding;
use freefall_client_core::protocol::Mode;

use crate::input::{self, Op};
use crate::portal::Stream;

pub const UINPUT_PATH: &str = "/dev/uinput";

/// The error line when neither input path is usable; open_err is open()'s
/// "/dev/uinput: <io error>" so the real cause (absent module, no write access) shows.
pub fn no_input(open_err: &str) -> String {
    format!("drive mode has no input: no RemoteDesktop portal; {open_err}")
}

const EV_SYN: u16 = 0x00;
const EV_KEY: u16 = 0x01;
const EV_REL: u16 = 0x02;
const EV_ABS: u16 = 0x03;
const SYN_REPORT: u16 = 0;
const REL_HWHEEL: u16 = 0x06;
const REL_WHEEL: u16 = 0x08;
const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;
const BTN_LEFT: u16 = 0x110;
const BTN_RIGHT: u16 = 0x111;
const BTN_MIDDLE: u16 = 0x112;
const KEY_LEFTSHIFT: u16 = 42;
const KEYSYM_SHIFT_L: u32 = 0xffe1;
const KEYSYM_SHIFT_R: u32 = 0xffe2;

// struct input_event starts with a struct timeval of two C longs.
#[cfg(target_pointer_width = "64")]
const TIMEVAL_BYTES: usize = 16;
#[cfg(target_pointer_width = "32")]
const TIMEVAL_BYTES: usize = 8;
pub const INPUT_EVENT_BYTES: usize = TIMEVAL_BYTES + 8;

/// One struct input_event (zero timestamp; the kernel stamps it).
pub fn encode_event(kind: u16, code: u16, value: i32) -> [u8; INPUT_EVENT_BYTES] {
    let mut b = [0u8; INPUT_EVENT_BYTES];
    let t = TIMEVAL_BYTES;
    b[t..t + 2].copy_from_slice(&kind.to_ne_bytes());
    b[t + 2..t + 4].copy_from_slice(&code.to_ne_bytes());
    b[t + 4..t + 8].copy_from_slice(&value.to_ne_bytes());
    b
}

/// Keyboard state: whether the plan holds Shift itself (Op::Key Shift_L/R),
/// and, per pressed keycode, whether its press needed an implicit Shift.
#[derive(Default)]
pub struct KeyState {
    shift_l: bool,
    shift_r: bool,
    /// keycode -> its press wanted an implicit KEY_LEFTSHIFT (recorded at press time).
    down: std::collections::HashMap<u16, bool>,
}

impl KeyState {
    /// KEY_LEFTSHIFT is down while explicit Shift_L or any implicit-Shift key is down.
    fn left_shift(&self) -> bool {
        self.shift_l || self.down.values().any(|&i| i)
    }

    /// The (type, code, value) events for one key op, SYN_REPORT after each.
    /// A shifted character adds an implicit Shift only when the plan is not
    /// already holding Shift; KEY_LEFTSHIFT is emitted only on transitions, so
    /// explicit and implicit Shift never release each other.
    pub fn key(&mut self, keysym: u32, press: bool) -> Result<Vec<(u16, u16, i32)>, String> {
        let (code, shifted) = evdev_key(keysym)?;
        let before = self.left_shift();
        match keysym {
            KEYSYM_SHIFT_L => self.shift_l = press,
            KEYSYM_SHIFT_R => self.shift_r = press,
            _ if press => {
                let implicit = shifted && !(self.shift_l || self.shift_r);
                self.down.insert(code, implicit);
            }
            _ => {
                self.down.remove(&code);
            }
        }
        let after = self.left_shift();
        let mut out = Vec::new();
        let mut key = |c: u16, v: i32| {
            out.push((EV_KEY, c, v));
            out.push((EV_SYN, SYN_REPORT, 0));
        };
        let shift_edge = |key: &mut dyn FnMut(u16, i32)| {
            if before != after {
                key(KEY_LEFTSHIFT, after as i32);
            }
        };
        if code == KEY_LEFTSHIFT {
            shift_edge(&mut key);
        } else if press {
            shift_edge(&mut key);
            key(code, 1);
        } else {
            key(code, 0);
            shift_edge(&mut key);
        }
        Ok(out)
    }
}

// _IO('U', 1), _IO('U', 2), _IOW('U', 100..103, int)
const UI_DEV_CREATE: std::ffi::c_ulong = 0x5501;
const UI_DEV_DESTROY: std::ffi::c_ulong = 0x5502;
const UI_SET_EVBIT: std::ffi::c_ulong = 0x4004_5564;
const UI_SET_KEYBIT: std::ffi::c_ulong = 0x4004_5565;
const UI_SET_RELBIT: std::ffi::c_ulong = 0x4004_5566;
const UI_SET_ABSBIT: std::ffi::c_ulong = 0x4004_5567;

unsafe extern "C" {
    fn ioctl(fd: i32, request: std::ffi::c_ulong, ...) -> i32;
}

/// True when a failed RemoteDesktop start means the portal lacks the
/// interface (an e()-wrapped "portal: ..." D-Bus UnknownMethod error).
pub fn remote_desktop_missing(err: &str) -> bool {
    err.starts_with("portal: ")
        && (err.contains("UnknownMethod") || err.contains("No such interface"))
        && err.contains("org.freedesktop.portal.RemoteDesktop")
}

/// US layout: an X keysym to (evdev keycode, Shift held).
pub fn evdev_key(keysym: u32) -> Result<(u16, bool), String> {
    let plain = |c: u16| Ok((c, false));
    let shifted = |c: u16| Ok((c, true));
    match keysym {
        0x61..=0x7a => plain(letter(keysym - 0x61)),
        0x41..=0x5a => shifted(letter(keysym - 0x41)),
        0x31..=0x39 => plain(2 + (keysym - 0x31) as u16),
        0x30 => plain(11),
        0x20 => plain(57),
        0x2d => plain(12),
        0x3d => plain(13),
        0x5b => plain(26),
        0x5d => plain(27),
        0x3b => plain(39),
        0x27 => plain(40),
        0x60 => plain(41),
        0x5c => plain(43),
        0x2c => plain(51),
        0x2e => plain(52),
        0x2f => plain(53),
        0x21 => shifted(2),
        0x40 => shifted(3),
        0x23 => shifted(4),
        0x24 => shifted(5),
        0x25 => shifted(6),
        0x5e => shifted(7),
        0x26 => shifted(8),
        0x2a => shifted(9),
        0x28 => shifted(10),
        0x29 => shifted(11),
        0x5f => shifted(12),
        0x2b => shifted(13),
        0x7b => shifted(26),
        0x7d => shifted(27),
        0x3a => shifted(39),
        0x22 => shifted(40),
        0x7e => shifted(41),
        0x7c => shifted(43),
        0x3c => shifted(51),
        0x3e => shifted(52),
        0x3f => shifted(53),
        0xff08 => plain(14),  // BackSpace
        0xff09 => plain(15),  // Tab
        0xff0d => plain(28),  // Return
        0xff1b => plain(1),   // Escape
        0xff50 => plain(102), // Home
        0xff51 => plain(105), // Left
        0xff52 => plain(103), // Up
        0xff53 => plain(106), // Right
        0xff54 => plain(108), // Down
        0xff55 => plain(104), // Page_Up
        0xff56 => plain(109), // Page_Down
        0xff57 => plain(107), // End
        0xff63 => plain(110), // Insert
        0xffff => plain(111), // Delete
        0xffbe..=0xffc7 => plain(59 + (keysym - 0xffbe) as u16), // F1-F10
        0xffc8 => plain(87),  // F11
        0xffc9 => plain(88),  // F12
        0xffe1 => plain(42),  // Shift_L
        0xffe2 => plain(54),  // Shift_R
        0xffe3 => plain(29),  // Control_L
        0xffe4 => plain(97),  // Control_R
        0xffe5 => plain(58),  // Caps_Lock
        0xffe9 => plain(56),  // Alt_L
        0xffea => plain(100), // Alt_R
        0xffeb => plain(125), // Super_L
        0xffec => plain(126), // Super_R
        _ => Err(format!("bad_command: keysym 0x{keysym:x} has no key on the uinput US layout")),
    }
}

fn letter(i: u32) -> u16 {
    const ROW: [u16; 26] = [
        30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44,
    ];
    ROW[i as usize]
}

/// Every keycode the device declares.
pub fn declared_keys() -> Vec<u16> {
    let mut keys: Vec<u16> = (0u32..=0x7e)
        .chain(0xff00..=0xffff)
        .filter_map(|k| evdev_key(k).ok().map(|(c, _)| c))
        .collect();
    keys.extend([KEY_LEFTSHIFT, BTN_LEFT, BTN_RIGHT, BTN_MIDDLE]);
    keys.sort_unstable();
    keys.dedup();
    keys
}

/// X scroll button 4-7 to (REL code, value): 4 up, 5 down, 6 left, 7 right.
pub fn scroll_rel(x_button: u8, count: u32) -> (u16, i32) {
    let n = count as i32;
    match x_button {
        4 => (REL_WHEEL, n),
        5 => (REL_WHEEL, -n),
        6 => (REL_HWHEEL, -n),
        _ => (REL_HWHEEL, n),
    }
}

/// ABS_X/ABS_Y max: the bottom-right of the stream, and whether the stream
/// starts away from the origin (the single-monitor mapping then drifts).
pub fn abs_max(stream: &Stream) -> Result<([i32; 2], bool), String> {
    let pos = stream.position.unwrap_or([0, 0]);
    let size = stream
        .size
        .filter(|s| s[0] > 0 && s[1] > 0)
        .ok_or("the portal gave no stream size for the uinput pointer")?;
    Ok(([pos[0] + size[0], pos[1] + size[1]], pos != [0, 0]))
}

fn button_code(b: Button) -> u16 {
    match b {
        Button::Left => BTN_LEFT,
        Button::Right => BTN_RIGHT,
        Button::Middle => BTN_MIDDLE,
    }
}

/// Open /dev/uinput for writing (fails when the user has no access).
pub fn open() -> Result<File, String> {
    OpenOptions::new()
        .write(true)
        .open(UINPUT_PATH)
        .map_err(|err| format!("{UINPUT_PATH}: {err}"))
}

#[repr(C)]
struct UinputUserDev {
    name: [u8; 80],
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
    ff_effects_max: u32,
    absmax: [i32; 64],
    absmin: [i32; 64],
    absfuzz: [i32; 64],
    absflat: [i32; 64],
}

/// A virtual absolute pointer + keyboard; destroyed on drop.
pub struct UinputInput {
    dev: File,
    max: [i32; 2],
    keys: KeyState,
}

impl UinputInput {
    pub fn new(dev: File, stream: &Stream) -> Result<Self, String> {
        let (max, off_origin) = abs_max(stream)?;
        if off_origin {
            eprintln!(
                "uinput: the stream starts at {:?}, but the pointer mapping assumes the stream covers the origin (single monitor)",
                stream.position.unwrap_or([0, 0])
            );
        }
        let fd = dev.as_raw_fd();
        let set = |req: std::ffi::c_ulong, v: u16| -> Result<(), String> {
            // SAFETY: a uinput ioctl taking an int on an open fd.
            if unsafe { ioctl(fd, req, v as std::ffi::c_int) } < 0 {
                return Err(format!("uinput ioctl 0x{req:x}: {}", std::io::Error::last_os_error()));
            }
            Ok(())
        };
        for ev in [EV_SYN, EV_KEY, EV_REL, EV_ABS] {
            set(UI_SET_EVBIT, ev)?;
        }
        for k in declared_keys() {
            set(UI_SET_KEYBIT, k)?;
        }
        for r in [REL_WHEEL, REL_HWHEEL] {
            set(UI_SET_RELBIT, r)?;
        }
        for a in [ABS_X, ABS_Y] {
            set(UI_SET_ABSBIT, a)?;
        }
        let mut u = UinputUserDev {
            name: [0; 80],
            bustype: 0x06, // BUS_VIRTUAL
            vendor: 0x5345,
            product: 0x0001,
            version: 1,
            ff_effects_max: 0,
            absmax: [0; 64],
            absmin: [0; 64],
            absfuzz: [0; 64],
            absflat: [0; 64],
        };
        let name = b"sm-desktop virtual input";
        u.name[..name.len()].copy_from_slice(name);
        u.absmax[ABS_X as usize] = max[0];
        u.absmax[ABS_Y as usize] = max[1];
        // SAFETY: UinputUserDev is repr(C) plain data; the slice covers it exactly.
        let bytes = unsafe {
            std::slice::from_raw_parts(&u as *const UinputUserDev as *const u8, std::mem::size_of::<UinputUserDev>())
        };
        let mut dev = dev;
        dev.write_all(bytes).map_err(|err| format!("uinput setup: {err}"))?;
        // SAFETY: UI_DEV_CREATE takes no argument.
        if unsafe { ioctl(fd, UI_DEV_CREATE) } < 0 {
            return Err(format!("uinput create: {}", std::io::Error::last_os_error()));
        }
        // Give the compositor a moment to pick the new device up.
        std::thread::sleep(std::time::Duration::from_millis(300));
        Ok(UinputInput { dev, max, keys: KeyState::default() })
    }

    fn emit(&mut self, kind: u16, code: u16, value: i32) -> Result<(), String> {
        self.dev
            .write_all(&encode_event(kind, code, value)).map_err(|err| format!("uinput write: {err}"))
    }

    fn syn(&mut self) -> Result<(), String> {
        self.emit(EV_SYN, SYN_REPORT, 0)
    }
}

impl Drop for UinputInput {
    fn drop(&mut self) {
        // SAFETY: UI_DEV_DESTROY takes no argument; the fd is still open.
        unsafe {
            ioctl(self.dev.as_raw_fd(), UI_DEV_DESTROY);
        }
    }
}

impl Input for UinputInput {
    fn name(&self) -> &'static str {
        "uinput"
    }

    fn post(
        &mut self,
        events: &[PlannedEvent],
        mode: Mode,
        target: Option<TargetBinding>,
    ) -> Result<&'static str, String> {
        if mode != Mode::Drive {
            return input::ElementsOnly.post(events, mode, target);
        }
        let ops = input::ops(events)?;
        // Map every key first so an unmapped keysym posts nothing.
        for op in &ops {
            if let Op::Key { keysym, .. } = op {
                evdev_key(*keysym)?;
            }
        }
        for op in ops {
            match op {
                Op::Motion { x, y } => {
                    let x = (x.round() as i32).clamp(0, self.max[0]);
                    let y = (y.round() as i32).clamp(0, self.max[1]);
                    self.emit(EV_ABS, ABS_X, x)?;
                    self.emit(EV_ABS, ABS_Y, y)?;
                    self.syn()?;
                }
                Op::Button { button, press } => {
                    self.emit(EV_KEY, button_code(button), press as i32)?;
                    self.syn()?;
                }
                Op::Scroll { x_button, count } => {
                    let (code, value) = scroll_rel(x_button, count);
                    self.emit(EV_REL, code, value)?;
                    self.syn()?;
                }
                Op::Key { keysym, press } => {
                    for (kind, code, value) in self.keys.key(keysym, press)? {
                        self.emit(kind, code, value)?;
                    }
                }
                Op::Sleep { ms } => std::thread::sleep(std::time::Duration::from_millis(ms)),
            }
        }
        Ok("hid-events")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keysyms;

    fn typed(s: &str) -> Vec<(u16, bool)> {
        s.chars().map(|c| evdev_key(keysyms::char_keysym(c).unwrap()).unwrap()).collect()
    }

    #[test]
    fn uinput_types_a_url_and_a_capital() {
        assert_eq!(typed("x.com"), vec![(45, false), (52, false), (46, false), (24, false), (50, false)]);
        assert_eq!(typed("Hello"), vec![(35, true), (18, false), (38, false), (38, false), (24, false)]);
        assert_eq!(typed("a1!?"), vec![(30, false), (2, false), (2, true), (53, true)]);
        assert_eq!(typed("\n\t "), vec![(28, false), (15, false), (57, false)]);
    }

    #[test]
    fn uinput_maps_named_keys() {
        let k = |name: &str| evdev_key(keysyms::keysym(name).unwrap()).unwrap();
        assert_eq!(k("return"), (28, false));
        assert_eq!(k("escape"), (1, false));
        assert_eq!(k("backspace"), (14, false));
        assert_eq!(k("forwarddelete"), (111, false));
        assert_eq!(k("left"), (105, false));
        assert_eq!(k("pagedown"), (109, false));
        assert_eq!(k("home"), (102, false));
        assert_eq!(k("end"), (107, false));
        assert_eq!(k("f1"), (59, false));
        assert_eq!(k("f10"), (68, false));
        assert_eq!(k("f12"), (88, false));
        assert_eq!(k("ctrl"), (29, false));
        assert_eq!(k("shift"), (42, false));
        assert_eq!(k("alt"), (56, false));
        assert_eq!(k("cmd"), (125, false));
    }

    #[test]
    fn uinput_unmapped_keysym_names_it() {
        let err = evdev_key(0x0100_20ac).unwrap_err();
        assert!(err.contains("0x10020ac"), "{err}");
        assert!(evdev_key(0x1008ff12).is_err());
    }

    #[test]
    fn uinput_scroll_and_abs_range() {
        assert_eq!(scroll_rel(4, 3), (REL_WHEEL, 3));
        assert_eq!(scroll_rel(5, 2), (REL_WHEEL, -2));
        assert_eq!(scroll_rel(6, 1), (REL_HWHEEL, -1));
        assert_eq!(scroll_rel(7, 1), (REL_HWHEEL, 1));
        let s = Stream { position: Some([0, 0]), size: Some([1920, 1080]), ..Default::default() };
        assert_eq!(abs_max(&s), Ok(([1920, 1080], false)));
        let s = Stream { position: Some([1920, 0]), size: Some([1280, 1024]), ..Default::default() };
        assert_eq!(abs_max(&s), Ok(([3200, 1024], true)));
        assert!(abs_max(&Stream::default()).is_err());
        let keys = declared_keys();
        for k in [BTN_LEFT, BTN_RIGHT, BTN_MIDDLE, KEY_LEFTSHIFT, 28, 88, 125] {
            assert!(keys.contains(&k), "{k}");
        }
    }

    #[test]
    fn uinput_fallback_only_on_missing_remote_desktop() {
        assert!(remote_desktop_missing(
            "portal: org.freedesktop.DBus.Error.UnknownMethod: No such interface \u{201c}org.freedesktop.portal.RemoteDesktop\u{201d} on object at path /org/freedesktop/portal/desktop"
        ));
        assert!(!remote_desktop_missing("portal: org.freedesktop.DBus.Error.UnknownMethod: No such interface \u{201c}org.freedesktop.portal.ScreenCast\u{201d}"));
        assert!(!remote_desktop_missing("the portal request was cancelled"));
        let msg = no_input("/dev/uinput: No such file or directory (os error 2)");
        assert!(msg.contains("no RemoteDesktop portal; /dev/uinput: No such file or directory"), "{msg}");
    }

    #[test]
    fn uinput_input_event_size_follows_target() {
        let want = if cfg!(target_pointer_width = "64") { 24 } else { 16 };
        assert_eq!(encode_event(EV_KEY, 30, 1).len(), want);
        assert_eq!(INPUT_EVENT_BYTES, want);
        let b = encode_event(EV_KEY, 30, 1);
        assert_eq!(&b[want - 8..want - 6], &EV_KEY.to_ne_bytes());
        assert_eq!(&b[want - 4..], &1i32.to_ne_bytes());
    }

    #[test]
    fn uinput_explicit_shift_held_across_a_capital() {
        let keys = |evs: Vec<(u16, u16, i32)>| -> Vec<(u16, i32)> {
            evs.into_iter().filter(|e| e.0 == EV_KEY).map(|e| (e.1, e.2)).collect()
        };
        let mut s = KeyState::default();
        assert_eq!(keys(s.key(KEYSYM_SHIFT_L, true).unwrap()), vec![(42, 1)]);
        assert_eq!(keys(s.key(0x41, true).unwrap()), vec![(30, 1)]);
        assert_eq!(keys(s.key(0x41, false).unwrap()), vec![(30, 0)]);
        assert_eq!(keys(s.key(KEYSYM_SHIFT_L, false).unwrap()), vec![(42, 0)]);
        // Without an explicit Shift the capital adds and releases its own.
        assert_eq!(keys(s.key(0x41, true).unwrap()), vec![(42, 1), (30, 1)]);
        assert_eq!(keys(s.key(0x41, false).unwrap()), vec![(30, 0), (42, 0)]);
        // Shift_R held also suppresses the implicit Shift_L.
        s.key(KEYSYM_SHIFT_R, true).unwrap();
        assert_eq!(keys(s.key(0x21, true).unwrap()), vec![(2, 1)]);
        assert_eq!(keys(s.key(0x21, false).unwrap()), vec![(2, 0)]);
    }

    fn uinput_keys(evs: Vec<(u16, u16, i32)>) -> Vec<(u16, i32)> {
        evs.into_iter().filter(|e| e.0 == EV_KEY).map(|e| (e.1, e.2)).collect()
    }

    #[test]
    fn uinput_explicit_shift_released_while_capital_down() {
        let mut s = KeyState::default();
        assert_eq!(uinput_keys(s.key(0x41, true).unwrap()), vec![(42, 1), (30, 1)]);
        assert_eq!(uinput_keys(s.key(KEYSYM_SHIFT_L, true).unwrap()), vec![]);
        assert_eq!(uinput_keys(s.key(KEYSYM_SHIFT_L, false).unwrap()), vec![]);
        assert_eq!(uinput_keys(s.key(0x41, false).unwrap()), vec![(30, 0), (42, 0)]);
    }

    #[test]
    fn uinput_shift_pressed_mid_capital_stays_down() {
        let mut s = KeyState::default();
        assert_eq!(uinput_keys(s.key(0x41, true).unwrap()), vec![(42, 1), (30, 1)]);
        assert_eq!(uinput_keys(s.key(KEYSYM_SHIFT_L, true).unwrap()), vec![]);
        assert_eq!(uinput_keys(s.key(0x41, false).unwrap()), vec![(30, 0)]);
        assert_eq!(uinput_keys(s.key(KEYSYM_SHIFT_L, false).unwrap()), vec![(42, 0)]);
    }

    #[test]
    fn uinput_overlapping_capitals_share_one_shift() {
        let mut s = KeyState::default();
        assert_eq!(uinput_keys(s.key(0x41, true).unwrap()), vec![(42, 1), (30, 1)]);
        assert_eq!(uinput_keys(s.key(0x42, true).unwrap()), vec![(48, 1)]);
        assert_eq!(uinput_keys(s.key(0x41, false).unwrap()), vec![(30, 0)]);
        assert_eq!(uinput_keys(s.key(0x42, false).unwrap()), vec![(48, 0), (42, 0)]);
    }
}
`;

const RESTORE_TOKEN_RS = String.raw`//! ScreenCast restore token (SM patch, not upstream).
//!
//! A ScreenCast-only portal session asks the portal to persist the owner's
//! pick (persist_mode 2) and sends back the restore_token the last Start
//! returned, so a portal that honours tokens shows the picker once. Whenever
//! a picker may appear the client prints one SM-PORTAL-WAIT line on stdout.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use zbus::zvariant::Value;

/// The token file's name inside the base dir.
pub const FILE: &str = "screencast-restore-token";
/// The stdout line SM's runtime watches for (freefallRuntime.cjs PORTAL_WAIT_LINE).
pub const WAIT_LINE: &str = "SM-PORTAL-WAIT";
/// persist_mode 2: persist until the owner revokes it.
pub const PERSIST_MODE: u32 = 2;
/// ScreenCast gained persist_mode / restore_token in interface version 4.
pub const MIN_SC_VERSION: u32 = 4;
/// A token-backed Start that has not answered by then may be showing a picker.
pub const WAIT_AFTER: Duration = Duration::from_secs(2);
const MAX_TOKEN_BYTES: usize = 256;

/// The SelectSources persistence options for a ScreenCast-only session:
/// nothing below ScreenCast version 4.
pub fn persist_options(sc_version: u32, token: Option<&str>) -> HashMap<&'static str, Value<'static>> {
    let mut o = HashMap::new();
    if sc_version < MIN_SC_VERSION {
        return o;
    }
    o.insert("persist_mode", Value::from(PERSIST_MODE));
    if let Some(t) = token {
        o.insert("restore_token", Value::from(t.to_string()));
    }
    o
}

/// Where the token lives: $SM_DESKTOP_HOME/data when set (as consent.rs),
/// else $XDG_STATE_HOME/sm-desktop, else ~/.local/state/sm-desktop.
pub fn base_dir() -> Option<PathBuf> {
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty());
    if let Some(root) = var("SM_DESKTOP_HOME") {
        return Some(Path::new(&root).join("data"));
    }
    if let Some(state) = var("XDG_STATE_HOME") {
        return Some(Path::new(&state).join("sm-desktop"));
    }
    var("HOME").map(|h| Path::new(&h).join(".local").join("state").join("sm-desktop"))
}

fn valid(token: &str) -> bool {
    !token.trim().is_empty() && token.len() <= MAX_TOKEN_BYTES
}

/// The stored token; an empty, whitespace-only, oversized or non-UTF-8 file
/// counts as absent and is deleted. A trailing newline is trimmed.
pub fn load(dir: &Path) -> Option<String> {
    let bytes = std::fs::read(dir.join(FILE)).ok()?;
    let token = if bytes.len() > MAX_TOKEN_BYTES + 2 {
        None
    } else {
        String::from_utf8(bytes).ok().map(|s| {
            let s = s.strip_suffix('\n').unwrap_or(&s);
            s.strip_suffix('\r').unwrap_or(s).to_string()
        })
    };
    match token {
        Some(t) if valid(&t) => Some(t),
        _ => {
            delete(dir);
            None
        }
    }
}

/// Store a token atomically (tmp + rename), mode 0600.
pub fn save(dir: &Path, token: &str) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if !valid(token) {
        return Err("the portal returned an unusable restore token".into());
    }
    let err = |e: std::io::Error| format!("cannot keep the screen-share pick in {}: {e}", dir.display());
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(err)?;
    let tmp = dir.join(format!(".{FILE}.{}.tmp", std::process::id()));
    let written = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(token.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, dir.join(FILE))
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written.map_err(err)
}

/// Forget the stored token (missing is fine).
pub fn delete(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(FILE));
}

static WAIT_PRINTED: AtomicBool = AtomicBool::new(false);

/// Print SM-PORTAL-WAIT on its own flushed stdout line, at most once per run.
pub fn wait_line() {
    if WAIT_PRINTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{WAIT_LINE}");
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn tempdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sm-restore-token-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn persist_options_by_version_and_token() {
        let o = persist_options(5, None);
        assert_eq!(o.len(), 1);
        assert_eq!(o.get("persist_mode"), Some(&Value::U32(2)));
        let o = persist_options(4, Some("tok"));
        assert_eq!(o.len(), 2);
        assert_eq!(o.get("persist_mode"), Some(&Value::U32(2)));
        assert_eq!(o.get("restore_token"), Some(&Value::from("tok")));
        assert!(persist_options(3, Some("tok")).is_empty());
        assert!(persist_options(0, None).is_empty());
    }

    #[test]
    fn save_then_load_is_private_and_atomic() {
        let d = tempdir("save");
        assert_eq!(load(&d), None);
        save(&d, "abc-123").unwrap();
        let mode = std::fs::metadata(d.join(FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let left: Vec<_> = std::fs::read_dir(&d).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from(FILE)]);
        assert_eq!(load(&d).as_deref(), Some("abc-123"));
        save(&d, "def").unwrap();
        assert_eq!(load(&d).as_deref(), Some("def"));
        delete(&d);
        assert!(!d.join(FILE).exists());
        delete(&d);
        assert!(save(&d, "  ").is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn bad_files_count_as_absent_and_are_deleted() {
        let d = tempdir("bad");
        std::fs::create_dir_all(&d).unwrap();
        let long = vec![b'x'; 257];
        let bad: [&[u8]; 4] = [b"", b"  \n\t\n", &long, &[0xff, 0xfe, b'a']];
        for body in bad {
            std::fs::write(d.join(FILE), body).unwrap();
            assert_eq!(load(&d), None, "{body:?}");
            assert!(!d.join(FILE).exists());
        }
        std::fs::write(d.join(FILE), "tok\n").unwrap();
        assert_eq!(load(&d).as_deref(), Some("tok"));
        std::fs::write(d.join(FILE), "x".repeat(256)).unwrap();
        assert_eq!(load(&d).map(|t| t.len()), Some(256));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
`;

const PORTAL_START_FROM = String.raw`    pub fn start(mut self, private: bool, remote: bool) -> Result<PortalSession, String> {
        const SC: &str = "org.freedesktop.portal.ScreenCast";
        const RD: &str = "org.freedesktop.portal.RemoteDesktop";
        let session = self.create_session(if remote { RD } else { SC })?;
        let handle = ObjectPath::from(&session);
        if remote {
            let token = self.token();
            let mut o = Options::new();
            o.insert("handle_token", Value::from(token.as_str()));
            o.insert("types", Value::from(portal::DEVICE_KEYBOARD | portal::DEVICE_POINTER));
            self.request(RD, "SelectDevices", &token, &(&handle, o))?;
        }
        let token = self.token();
        let mut o = Options::new();
        o.insert("handle_token", Value::from(token.as_str()));
        o.insert("types", Value::from(portal::source_type(private)));
        o.insert("multiple", Value::from(false));
        o.insert("cursor_mode", Value::from(portal::CURSOR_EMBEDDED));
        if self.request(SC, "SelectSources", &token, &(&handle, o)).is_err() {
            // Some backends do not offer an embedded cursor: ask without it.
            let token = self.token();
            let mut o = Options::new();
            o.insert("handle_token", Value::from(token.as_str()));
            o.insert("types", Value::from(portal::source_type(private)));
            o.insert("multiple", Value::from(false));
            self.request(SC, "SelectSources", &token, &(&handle, o))?;
        }
        let token = self.token();
        let mut o = Options::new();
        o.insert("handle_token", Value::from(token.as_str()));
        let results = self.request(if remote { RD } else { SC }, "Start", &token, &(&handle, "", o))?;
        let streams = results.get("streams").map(|v| parse_streams(v)).unwrap_or_default();
        let stream = streams.into_iter().next().ok_or("the portal started no stream")?;
        if private && stream.source_type.is_some_and(|t| t != portal::SOURCE_WINDOW) {
            return Err("Private mode needs a window, and a whole screen was picked".into());
        }
        let fd: OwnedFd = self
            .conn
            .call_method(
                Some(DESTINATION),
                OBJECT,
                Some(SC),
                "OpenPipeWireRemote",
                &(&handle, Options::new()),
            )
            .map_err(e)?
            .body()
            .deserialize()
            .map_err(e)?;
        Ok(PortalSession {
            conn: self.conn,
            handle: session,
            stream,
            fd: Some(fd),
        })
    }
`;

const PORTAL_START_TO = String.raw`    ///
    /// SM patch: a ScreenCast-only session (remote=false) asks the portal to
    /// persist the pick (persist_mode 2) and reuses the stored restore_token
    /// (restore_token.rs). A start that fails while a token was sent deletes
    /// the token, closes that session and retries once without a token.
    pub fn start(mut self, private: bool, remote: bool) -> Result<PortalSession, String> {
        use crate::restore_token as rt;
        let (sc_version, dir) = if remote {
            (0, None)
        } else {
            (self.screencast_version(), rt::base_dir())
        };
        let token = if sc_version >= rt::MIN_SC_VERSION {
            dir.as_deref().and_then(rt::load)
        } else {
            None
        };
        let sent = token.is_some();
        let (session, stream, fd) = match self.start_inner(private, remote, sc_version, dir.as_deref(), token) {
            Ok(started) => started,
            Err((old, err)) if sent => {
                eprintln!("sm-desktop: the portal did not restore the stored screen-share pick ({err}); asking again");
                if let Some(d) = &dir {
                    rt::delete(d);
                }
                if let Some(old) = old {
                    self.close_session(&old);
                }
                self.start_inner(private, remote, sc_version, dir.as_deref(), None)
                    .map_err(|(_, err)| err)?
            }
            Err((_, err)) => return Err(err),
        };
        Ok(PortalSession {
            conn: self.conn,
            handle: session,
            stream,
            fd: Some(fd),
        })
    }

    /// SM patch: the ScreenCast interface version (0 when it can not be read).
    fn screencast_version(&self) -> u32 {
        self.conn
            .call_method(
                Some(DESTINATION),
                OBJECT,
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.freedesktop.portal.ScreenCast", "version"),
            )
            .ok()
            .and_then(|m| m.body().deserialize::<OwnedValue>().ok())
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0)
    }

    /// SM patch: close a portal session that failed to start.
    fn close_session(&self, session: &OwnedObjectPath) {
        let _ = self.conn.call_method(
            Some(DESTINATION),
            session,
            Some("org.freedesktop.portal.Session"),
            "Close",
            &(),
        );
    }

    /// One start attempt. On error, also hands back the session it created.
    #[allow(clippy::type_complexity)]
    fn start_inner(
        &mut self,
        private: bool,
        remote: bool,
        sc_version: u32,
        dir: Option<&std::path::Path>,
        token: Option<String>,
    ) -> Result<(OwnedObjectPath, Stream, OwnedFd), (Option<OwnedObjectPath>, String)> {
        use crate::restore_token as rt;
        const SC: &str = "org.freedesktop.portal.ScreenCast";
        const RD: &str = "org.freedesktop.portal.RemoteDesktop";
        let token_sent = token.is_some();
        if !token_sent {
            // A picker will be shown: tell SM before asking.
            rt::wait_line();
        }
        let session = self.create_session(if remote { RD } else { SC }).map_err(|err| (None, err))?;
        let fail = |err: String| (Some(session.clone()), err);
        let handle = ObjectPath::from(&session);
        if remote {
            let t = self.token();
            let mut o = Options::new();
            o.insert("handle_token", Value::from(t.as_str()));
            o.insert("types", Value::from(portal::DEVICE_KEYBOARD | portal::DEVICE_POINTER));
            self.request(RD, "SelectDevices", &t, &(&handle, o)).map_err(&fail)?;
        }
        // RemoteDesktop sessions send and store no token.
        let persist = || {
            if remote {
                HashMap::new()
            } else {
                rt::persist_options(sc_version, token.as_deref())
            }
        };
        let t = self.token();
        let mut o = Options::new();
        o.insert("handle_token", Value::from(t.as_str()));
        o.insert("types", Value::from(portal::source_type(private)));
        o.insert("multiple", Value::from(false));
        o.insert("cursor_mode", Value::from(portal::CURSOR_EMBEDDED));
        for (k, v) in persist() {
            o.insert(k, v);
        }
        if self.request(SC, "SelectSources", &t, &(&handle, o)).is_err() {
            // Some backends do not offer an embedded cursor: ask without it.
            let t = self.token();
            let mut o = Options::new();
            o.insert("handle_token", Value::from(t.as_str()));
            o.insert("types", Value::from(portal::source_type(private)));
            o.insert("multiple", Value::from(false));
            for (k, v) in persist() {
                o.insert(k, v);
            }
            self.request(SC, "SelectSources", &t, &(&handle, o)).map_err(&fail)?;
        }
        let t = self.token();
        let mut o = Options::new();
        o.insert("handle_token", Value::from(t.as_str()));
        // With a token the portal should not ask; if Start is still pending
        // after a moment a picker may be up after all.
        let watchdog = token_sent.then(|| {
            let (tx, rx) = std::sync::mpsc::channel::<()>();
            let _ = std::thread::Builder::new()
                .name("sm-portal-wait".into())
                .spawn(move || {
                    if rx.recv_timeout(rt::WAIT_AFTER) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                        rt::wait_line();
                    }
                });
            tx
        });
        let started = self.request(if remote { RD } else { SC }, "Start", &t, &(&handle, "", o));
        drop(watchdog);
        let results = started.map_err(&fail)?;
        if !remote
            && sc_version >= rt::MIN_SC_VERSION
            && let Some(d) = dir
            && let Some(Value::Str(fresh)) = results.get("restore_token").map(|v| &**v)
            && let Err(err) = rt::save(d, fresh.as_str())
        {
            eprintln!("sm-desktop: {err}");
        }
        let streams = results.get("streams").map(|v| parse_streams(v)).unwrap_or_default();
        let stream = streams
            .into_iter()
            .next()
            .ok_or_else(|| fail("the portal started no stream".into()))?;
        if private && stream.source_type.is_some_and(|t| t != portal::SOURCE_WINDOW) {
            return Err(fail("Private mode needs a window, and a whole screen was picked".into()));
        }
        let fd: OwnedFd = self
            .conn
            .call_method(
                Some(DESTINATION),
                OBJECT,
                Some(SC),
                "OpenPipeWireRemote",
                &(&handle, Options::new()),
            )
            .map_err(e)
            .and_then(|m| m.body().deserialize().map_err(e))
            .map_err(&fail)?;
        Ok((session, stream, fd))
    }
`;

/** 0011: the pure half of the Mac supervised run (same wire protocol as SM_CONFIRM_RS). */
const SM_SUPERVISED_SWIFT = String.raw`import Foundation

// Supervised run (SM patch, not upstream): the same contract with Session
// Manager as clients/core/src/sm_confirm.rs. On confirm.request the client
// prints one stdout line,
//
//     SM-CONFIRM {"confirm_id":"c1","summary":"...","countdown_s":60}
//
// and SM answers with one JSON line on stdin:
//
//     {"confirm_id":"c1","approved":true}
//
// Pure logic only: Connect.swift owns stdout, stdin and the timers.

public enum SMSupervised {
    public static let prefix = "SM-CONFIRM "
    public static let defaultCountdown = 60
    public static let maxCountdown = 120

    /// The brain's countdown in whole seconds within 1...120. A missing,
    /// non-finite or non-positive value uses the default.
    public static func clampCountdown(_ s: Double?) -> Int {
        guard let s, s.isFinite, s > 0 else { return defaultCountdown }
        return Int(min(max(s.rounded(), 1), Double(maxCountdown)))
    }

    /// The one stdout line for a confirmation (JSON escapes CR, LF and quotes).
    /// nil when a value cannot be encoded.
    public static func requestLine(id: String, summary: String, countdown: Int) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let idData = try? encoder.encode(id), let summaryData = try? encoder.encode(summary) else { return nil }
        let idJSON = String(decoding: idData, as: UTF8.self)
        let summaryJSON = String(decoding: summaryData, as: UTF8.self)
        return "\(prefix){\"confirm_id\":\(idJSON),\"summary\":\(summaryJSON),\"countdown_s\":\(countdown)}"
    }

    /// Any other message as one line: CR and LF are escaped, so its text can
    /// never start a line of its own. Works on scalars, because Swift treats
    /// CR LF as one Character.
    public static func oneLine(_ message: String) -> String {
        var out = String.UnicodeScalarView()
        for u in message.unicodeScalars {
            switch u {
            case "\n": out.append(contentsOf: "\\n".unicodeScalars)
            case "\r": out.append(contentsOf: "\\r".unicodeScalars)
            default: out.append(u)
            }
        }
        return String(out)
    }

    public enum Answer: Equatable, Sendable {
        case reply(id: String, approved: Bool)
        /// No confirm_id can be read from the line.
        case malformed
    }

    private struct AnswerID: Decodable { var confirm_id: String }
    private struct AnswerValue: Decodable { var approved: Bool }

    /// One stdin line. Only a JSON true approves; 1 and "true" do not.
    public static func parseAnswer(_ line: String) -> Answer {
        let data = Data(line.utf8)
        guard let id = try? JSONDecoder().decode(AnswerID.self, from: data) else { return .malformed }
        let value = try? JSONDecoder().decode(AnswerValue.self, from: data)
        return .reply(id: id.confirm_id, approved: value?.approved == true)
    }
}

/// Splits stdin bytes into lines. An unterminated rest is never a line.
public struct SMLineSplitter {
    private var rest: [UInt8] = []
    public init() {}

    public mutating func add(_ bytes: some Sequence<UInt8>) -> [String] {
        var lines: [String] = []
        for b in bytes {
            if b == 0x0A {
                lines.append(String(decoding: rest, as: UTF8.self))
                rest.removeAll()
            } else {
                rest.append(b)
            }
        }
        return lines
    }
}

/// The confirmations waiting for Session Manager. Each id is answered once.
/// Not thread safe: Connect.swift uses it on the main queue only.
public final class SMConfirmRelay {
    private let emit: (String) -> Void
    private let after: (Int, @escaping () -> Void) -> Void
    private var pending: [String: (Bool) -> Void] = [:]
    private var seen: Set<String> = []
    private var ended = false

    /// emit prints one line; after runs a block once that many seconds passed.
    public init(emit: @escaping (String) -> Void, after: @escaping (Int, @escaping () -> Void) -> Void) {
        self.emit = emit
        self.after = after
    }

    /// Print the request and wait. A repeated id is ignored. After stdin
    /// ended nobody can answer, so the request is denied at once.
    public func ask(id: String, summary: String, countdown: Double?, reply: @escaping (Bool) -> Void) {
        guard seen.insert(id).inserted else { return }
        let seconds = SMSupervised.clampCountdown(countdown)
        guard let line = SMSupervised.requestLine(id: id, summary: summary, countdown: seconds) else {
            reply(false)
            return
        }
        pending[id] = reply
        emit(line)
        if ended {
            answer(id, false)
        } else {
            after(seconds) { [weak self] in self?.answer(id, false) }
        }
    }

    /// One stdin line. An unknown or already answered id is ignored; a line
    /// without a readable id denies everything that waits.
    public func receive(_ line: String) {
        switch SMSupervised.parseAnswer(line) {
        case .reply(let id, let approved): answer(id, approved)
        case .malformed: denyAll()
        }
    }

    /// Stdin ended: deny what waits and every later request.
    public func inputEnded() {
        ended = true
        denyAll()
    }

    /// Esc twice, a bad line or EOF: no to everything that waits.
    public func denyAll() {
        for id in pending.keys.sorted() { answer(id, false) }
    }

    private func answer(_ id: String, _ approved: Bool) {
        pending.removeValue(forKey: id)?(approved)
    }
}

/// How a run with --exit-on-task-end ends.
public struct SMRunEnd: Equatable, Sendable {
    public var code: Int32
    /// The last stderr line; nil on success.
    public var reason: String?

    public static let ok = SMRunEnd(code: 0, reason: nil)
    public static func failed(_ reason: String) -> SMRunEnd { SMRunEnd(code: 1, reason: reason) }
}

/// Follows the task this run started, with the rules of wait_for_task in
/// clients/core/src/runner.rs. The first end wins; later events return nil.
public final class SMTaskWatch {
    /// Error codes that mean the brain refused the request: no task will follow.
    public static let refusedRequest: Set<String> = ["missing_key", "dry_run_only"]
    public private(set) var ended = false
    private var sent = false
    private var taskID: String?

    public init() {}

    /// The run's request goes out: the next task the brain names is ours.
    public func textSent() { sent = true }

    public func task(id: String, state: String) -> SMRunEnd? {
        guard sent else { return nil }
        if taskID == nil { taskID = id }
        guard taskID == id else { return nil }
        switch state {
        case "done": return end(.ok)
        case "stopped": return end(.failed("task stopped by the brain"))
        default: return nil
        }
    }

    public func error(code: String, message: String) -> SMRunEnd? {
        guard taskID == nil, Self.refusedRequest.contains(code) else { return nil }
        return end(.failed("request refused (\(code)): \(message)"))
    }

    public func userStopped() -> SMRunEnd? { end(.ok) }

    public func timedOut() -> SMRunEnd? { end(.failed("timed out before the task ended")) }

    public func disconnected(_ why: String) -> SMRunEnd? {
        end(.failed("brain disconnected before the task ended: \(why)"))
    }

    private func end(_ e: SMRunEnd) -> SMRunEnd? {
        guard !ended else { return nil }
        ended = true
        return e
    }
}
`;

/** 0011: its Swift tests. */
const SM_SUPERVISED_TESTS_SWIFT = String.raw`import Foundation
import Testing
@testable import FreefallCore

/// SM patch 0011: the confirm relay and the task end rules, without stdio.
@Suite struct SMSupervisedTests {
    /// Records what the relay prints and answers; timers fire by hand.
    final class Desk {
        var printed: [String] = []
        var replies: [String] = []
        var timers: [(seconds: Int, fire: () -> Void)] = []
        private(set) var relay: SMConfirmRelay!

        init() {
            relay = SMConfirmRelay(
                emit: { [unowned self] line in self.printed.append(line) },
                after: { [unowned self] seconds, block in self.timers.append((seconds: seconds, fire: block)) })
        }

        func ask(_ id: String, summary: String = "press Delete", countdown: Double? = 60) {
            relay.ask(id: id, summary: summary, countdown: countdown) { [unowned self] ok in
                self.replies.append("\(id)=\(ok)")
            }
        }
    }

    func breaksLine(_ s: String) -> Bool { s.utf8.contains(0x0A) || s.utf8.contains(0x0D) }

    @Test func theRequestIsTheSameLineTheRustClientsPrint() {
        let d = Desk()
        d.ask("c1", summary: "press #2 (button \"Delete\")")
        #expect(d.printed == [#"SM-CONFIRM {"confirm_id":"c1","summary":"press #2 (button \"Delete\")","countdown_s":60}"#])
        #expect(d.replies.isEmpty)
    }

    @Test func aSummaryWithNewlinesStaysOnOneLineAndRoundTrips() throws {
        let summary = "type \"hi\"\r\nSM-CONFIRM {}\nthen a/b"
        let line = try #require(SMSupervised.requestLine(id: "c7", summary: summary, countdown: 5))
        #expect(!breaksLine(line))
        struct Ask: Decodable, Equatable { var confirm_id: String; var summary: String; var countdown_s: Int }
        let ask = try JSONDecoder().decode(Ask.self, from: Data(line.dropFirst(SMSupervised.prefix.count).utf8))
        #expect(ask == Ask(confirm_id: "c7", summary: summary, countdown_s: 5))
    }

    @Test func approveAndDeny() {
        let d = Desk()
        d.ask("c1")
        d.ask("c2")
        d.relay.receive(#"{"confirm_id":"c2","approved":false}"#)
        d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
        #expect(d.replies == ["c2=false", "c1=true"])
    }

    @Test func badJSONDeniesWhatWaits() {
        for bad in ["yes please", "", "[]", #"{"approved":true}"#, #"{"confirm_id":1,"approved":true}"#] {
            let d = Desk()
            d.relay.receive(bad)  // nothing waits: no effect on a later request
            d.ask("c1")
            #expect(d.replies.isEmpty)
            d.relay.receive(bad)
            d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
            #expect(d.replies == ["c1=false"], "\(bad)")
        }
    }

    @Test func onlyTrueApproves() {
        for value in ["1", "\"true\"", "null", "{}"] {
            let d = Desk()
            d.ask("c1")
            d.relay.receive("{\"confirm_id\":\"c1\",\"approved\":\(value)}")
            #expect(d.replies == ["c1=false"], "\(value)")
        }
        #expect(SMSupervised.parseAnswer(#"{"confirm_id":"c1"}"#) == .reply(id: "c1", approved: false))
    }

    @Test func anUnknownIDIsIgnored() {
        let d = Desk()
        d.ask("c1")
        d.relay.receive(#"{"confirm_id":"c0","approved":true}"#)
        d.relay.receive(#"{"confirm_id":"c0"}"#)
        #expect(d.replies.isEmpty)
        d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
        #expect(d.replies == ["c1=true"])
    }

    @Test func aDuplicateAnswerCountsOnce() {
        let d = Desk()
        d.ask("c1")
        d.relay.receive(#"{"confirm_id":"c1","approved":false}"#)
        d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
        d.timers[0].fire()
        d.relay.inputEnded()
        d.ask("c1")  // the same request again is not asked again
        #expect(d.replies == ["c1=false"])
        #expect(d.printed.count == 1)
    }

    @Test func theTimeoutDeniesOnce() {
        let d = Desk()
        d.ask("c1", countdown: 500)
        #expect(d.timers.map { $0.seconds } == [120])
        #expect(d.printed[0].hasSuffix("\"countdown_s\":120}"))
        d.timers[0].fire()
        d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
        #expect(d.replies == ["c1=false"])
    }

    @Test func endOfInputDeniesWhatWaitsAndWhatFollows() {
        let d = Desk()
        d.ask("c1")
        d.relay.inputEnded()
        d.ask("c2")
        #expect(d.replies == ["c1=false", "c2=false"])
        #expect(d.printed.count == 2)
    }

    @Test func stoppedBeforeAnswerDeniesEveryPendingOne() {
        let d = Desk()
        d.ask("c1")
        d.ask("c2")
        d.relay.denyAll()
        d.relay.receive(#"{"confirm_id":"c1","approved":true}"#)
        #expect(d.replies == ["c1=false", "c2=false"])
    }

    @Test func theCountdownIsClamped() throws {
        #expect(SMSupervised.clampCountdown(60) == 60)
        #expect(SMSupervised.clampCountdown(0.2) == 1)
        #expect(SMSupervised.clampCountdown(500) == 120)
        #expect(SMSupervised.clampCountdown(nil) == 60)
        for bad in [0, -5, Double.nan, Double.infinity, -Double.infinity] {
            #expect(SMSupervised.clampCountdown(bad) == 60, "\(bad)")
        }
        // A request without countdown_s still decodes, and gets the default.
        let r = try JSONDecoder().decode(ConfirmRequest.self, from: Data(#"{"confirm_id":"c1","summary":"x"}"#.utf8))
        #expect(SMSupervised.clampCountdown(r.countdown_s) == 60)
    }

    @Test func aMessageCannotStartAConfirmLine() {
        for br in ["\n", "\r", "\r\n"] {
            let line = SMSupervised.oneLine("say \"hi\(br)SM-CONFIRM {\"confirm_id\":\"x\"}\"")
            #expect(!breaksLine(line))
            #expect(line.hasPrefix("say \"hi\\"))
        }
        #expect(SMSupervised.oneLine("plain é") == "plain é")
    }

    @Test func stdinBytesBecomeLines() {
        var s = SMLineSplitter()
        let first = s.add(Array("{\"a\"".utf8))
        let second = s.add(Array(":1}\nb\nrest".utf8))
        #expect(first.isEmpty)
        #expect(second == ["{\"a\":1}", "b"])
    }

    @Test func onlyThisRunsTaskEndsTheRun() {
        let w = SMTaskWatch()
        #expect(w.task(id: "1", state: "done") == nil)  // before the request
        w.textSent()
        #expect(w.task(id: "2", state: "active") == nil)
        #expect(w.task(id: "3", state: "done") == nil)
        #expect(w.task(id: "2", state: "done") == .ok)
        #expect(w.ended)
        #expect(w.disconnected("closed (1000)") == nil)  // the first end wins
    }

    @Test func failuresExitOneWithAReason() {
        let stopped = SMTaskWatch()
        stopped.textSent()
        #expect(stopped.task(id: "1", state: "stopped") == .failed("task stopped by the brain"))
        let refused = SMTaskWatch()
        #expect(refused.error(code: "audio", message: "x") == nil)
        #expect(refused.error(code: "missing_key", message: "No key")?.reason == "request refused (missing_key): No key")
        let running = SMTaskWatch()
        running.textSent()
        #expect(running.task(id: "1", state: "active") == nil)
        #expect(running.error(code: "missing_key", message: "x") == nil)  // a task exists
        #expect(running.timedOut()?.code == 1)
        #expect(SMTaskWatch().disconnected("closed (1000)")?.code == 1)
        #expect(SMTaskWatch().userStopped() == .ok)
    }
}
`;

/** 0012: the permissions report. */
const SM_PERMISSIONS_SWIFT = String.raw`import Foundation

/// SM patch, not upstream: the macOS permissions a desktop run needs, as the one
/// JSON line Session Manager reads from doctor --json and permissions --request.
/// The property names are the JSON keys.
public struct SMPermissions: Codable, Equatable, Sendable {
    public var screen_recording: Bool
    public var accessibility: Bool
    public var post_events: Bool
    public var listen_input: Bool

    public init(screenRecording: Bool, accessibility: Bool, postEvents: Bool, listenInput: Bool) {
        self.screen_recording = screenRecording
        self.accessibility = accessibility
        self.post_events = postEvents
        self.listen_input = listenInput
    }

    /// One line, without the newline.
    public func jsonLine() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return String(decoding: try encoder.encode(self), as: UTF8.self)
    }
}
`;

/** 0012: its Swift tests. */
const SM_PERMISSIONS_TESTS_SWIFT = String.raw`import Foundation
import Testing

@testable import FreefallCore

@Suite struct SMPermissionsTests {
    @Test func theReportIsOneLineWithTheExactKeys() throws {
        let p = SMPermissions(screenRecording: true, accessibility: false, postEvents: false, listenInput: true)
        let line = try p.jsonLine()
        #expect(line == #"{"accessibility":false,"listen_input":true,"post_events":false,"screen_recording":true}"#)
        #expect(!line.utf8.contains(0x0A) && !line.utf8.contains(0x0D))
    }

    @Test func eachValueLandsUnderItsOwnKey() throws {
        for key in ["screen_recording", "accessibility", "post_events", "listen_input"] {
            let p = SMPermissions(
                screenRecording: key == "screen_recording", accessibility: key == "accessibility",
                postEvents: key == "post_events", listenInput: key == "listen_input")
            let got = try JSONDecoder().decode([String: Bool].self, from: Data(try p.jsonLine().utf8))
            #expect(got.count == 4, "\(key)")
            #expect(got.filter { $0.value }.map { $0.key } == [key], "\(key)")
        }
    }
}
`;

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
  '0009-uinput-drive-input.patch': {
    rows: ['SM feature: Wayland drive falls back to a ScreenCast-only portal session + /dev/uinput input when the portal has no RemoteDesktop'],
    header: [
      'SM feature (not a rename): uinput drive input for portals without RemoteDesktop.',
      'In Wayland drive mode the client tries the RemoteDesktop portal first; only when',
      'that fails with UnknownMethod / No such interface for',
      'org.freedesktop.portal.RemoteDesktop (Pop!_OS COSMIC) does it start a',
      'ScreenCast-only session for capture and post input through a /dev/uinput',
      'virtual device (absolute pointer + US-layout keyboard, clients/linux/src/uinput.rs).',
      'Single monitor is the supported case: ABS_X/ABS_Y span 0..position+size of the',
      'captured stream; a stream away from the origin warns once on stderr.',
      'Also fixes the crate tests for the 0001 binary rename and the 0008 Args field.',
    ],
    newFiles: { 'clients/linux/src/uinput.rs': UINPUT_RS },
    edits: [
      { file: 'clients/linux/src/lib.rs', from: '#[cfg(target_os = "linux")]\npub mod x11;\n', to: '#[cfg(target_os = "linux")]\npub mod uinput;\n#[cfg(target_os = "linux")]\npub mod x11;\n' },
      {
        file: 'clients/linux/src/lib.rs',
        from: '                let mut session = portal_dbus::Portal::connect()?.start(target.is_some(), mode == Mode::Drive)?;\n',
        to: [
          '                // SM patch: no RemoteDesktop portal (COSMIC) -> ScreenCast-only + /dev/uinput.',
          '                let mut uinput_dev = None;',
          '                let mut session = match portal_dbus::Portal::connect()?.start(target.is_some(), mode == Mode::Drive) {',
          '                    Ok(s) => s,',
          '                    Err(err) if mode == Mode::Drive && crate::uinput::remote_desktop_missing(&err) => {',
          '                        uinput_dev = Some(crate::uinput::open().map_err(|e| crate::uinput::no_input(&e))?);',
          '                        portal_dbus::Portal::connect()?.start(target.is_some(), false)?',
          '                    }',
          '                    Err(err) => return Err(err),',
          '                };',
          '',
        ].join('\n'),
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: '                let input: Box<dyn Input> = if mode == Mode::Drive {\n                    Box::new(portal_dbus::RemoteInput::new(session))\n',
        to: '                let input: Box<dyn Input> = if let Some(dev) = uinput_dev {\n                    Box::new(crate::uinput::UinputInput::new(dev, &session.stream)?)\n                } else if mode == Mode::Drive {\n                    Box::new(portal_dbus::RemoteInput::new(session))\n',
      },
      // The crate tests must build on the patched tree too: the binary is renamed
      // (0001) and Args gained supervised (0008).
      { file: 'clients/linux/tests/bare_launch.rs', from: 'env!("CARGO_BIN_EXE_freefall-linux")', to: 'env!("CARGO_BIN_EXE_sm-desktop-linux")' },
      { file: 'clients/linux/tests/xvfb_e2e.rs', from: '            seconds: 20,\n            yes: false,\n        };', to: '            seconds: 20,\n            yes: false,\n            supervised: false,\n        };' },
    ],
  },
  '0010-screencast-restore-and-wait-line.patch': {
    rows: ['SM feature: ScreenCast-only sessions persist the pick (persist_mode 2 + restore_token), print SM-PORTAL-WAIT when a picker may show; uinput implicit-Shift fix'],
    header: [
      'SM feature (not a rename): ScreenCast restore token + picker wait line.',
      'A ScreenCast-only session (version 4+) sends persist_mode=2 and the stored',
      'restore_token in SelectSources and keeps the token Start returns in',
      '$SM_DESKTOP_HOME/data/screencast-restore-token (else $XDG_STATE_HOME/sm-desktop/,',
      'else ~/.local/state/sm-desktop/), written tmp+rename, mode 0600. A start that',
      'fails with a token deletes it, closes the session and retries once without one.',
      'Before a SelectSources without a token, or when a token-backed Start has not',
      'answered in 2 s, the client prints one SM-PORTAL-WAIT stdout line (once per run).',
      'uinput.rs: an unshifted key pressed while only an implicit Shift is down',
      'releases that Shift first (hold A, press b types b).',
    ],
    newFiles: { 'clients/linux/src/restore_token.rs': RESTORE_TOKEN_RS },
    edits: [
      { file: 'clients/linux/src/lib.rs', from: '#[cfg(target_os = "linux")]\npub mod uinput;\n', to: '#[cfg(target_os = "linux")]\npub mod restore_token;\n#[cfg(target_os = "linux")]\npub mod uinput;\n' },
      { file: 'clients/linux/src/portal_dbus.rs', from: PORTAL_START_FROM, to: PORTAL_START_TO },
      {
        file: 'clients/linux/src/uinput.rs',
        from: '            _ if press => {\n                let implicit = shifted && !(self.shift_l || self.shift_r);\n',
        to: [
          '            _ if press => {',
          '                let explicit = self.shift_l || self.shift_r;',
          '                // SM 0010: an unshifted key while only an implicit Shift is down',
          '                // releases that Shift first, so hold A then press b types b.',
          '                if !shifted && !explicit {',
          '                    for implicit in self.down.values_mut() {',
          '                        *implicit = false;',
          '                    }',
          '                }',
          '                let implicit = shifted && !explicit;',
          '',
        ].join('\n'),
      },
      {
        file: 'clients/linux/src/uinput.rs',
        from: '        assert_eq!(uinput_keys(s.key(0x42, false).unwrap()), vec![(48, 0), (42, 0)]);\n    }\n}\n',
        to: [
          '        assert_eq!(uinput_keys(s.key(0x42, false).unwrap()), vec![(48, 0), (42, 0)]);',
          '    }',
          '',
          '    #[test]',
          '    fn uinput_unshifted_key_releases_implicit_shift() {',
          '        let mut s = KeyState::default();',
          '        assert_eq!(uinput_keys(s.key(0x41, true).unwrap()), vec![(42, 1), (30, 1)]);',
          '        assert_eq!(uinput_keys(s.key(0x62, true).unwrap()), vec![(42, 0), (48, 1)]);',
          '        assert_eq!(uinput_keys(s.key(0x62, false).unwrap()), vec![(48, 0)]);',
          '        assert_eq!(uinput_keys(s.key(0x41, false).unwrap()), vec![(30, 0)]);',
          '        // An explicit Shift is never released by an unshifted key.',
          '        s.key(KEYSYM_SHIFT_L, true).unwrap();',
          '        assert_eq!(uinput_keys(s.key(0x62, true).unwrap()), vec![(48, 1)]);',
          '    }',
          '}',
          '',
        ].join('\n'),
      },
    ],
  },
  '0011-mac-supervised-run.patch': {
    rows: ['SM feature: sm-desktop-mac connect --supervised relays confirm.request to SM over stdout/stdin, reads FREEFALL_OWNER_TOKEN, and --exit-on-task-end exits with its task'],
    header: [
      'SM feature (not a rename): the supervised contract of 0008 for the Mac client.',
      'connect --supervised allows --mode drive, prints each confirm.request as one',
      'SM-CONFIRM {json} stdout line and reads the answer line from stdin. No answer,',
      'EOF, a bad line or Esc twice denies. Every other stdout message has CR and LF',
      'escaped. FREEFALL_OWNER_TOKEN, when set, is proved to the brain (never sent).',
      '--exit-on-task-end exits 0 when the task is done or the user stops it, else 1',
      'with the reason as the last stderr line.',
    ],
    newFiles: {
      'app/Sources/FreefallCore/SMSupervised.swift': SM_SUPERVISED_SWIFT,
      'app/Tests/FreefallCoreTests/SMSupervisedTests.swift': SM_SUPERVISED_TESTS_SWIFT,
    },
    edits: [
      {
        file: 'app/Sources/FreefallCore/Protocol.swift',
        from: String.raw`        self.cmd_id = cmdID
        self.summary = summary
        self.countdown_s = countdown
    }
`,
        to: String.raw`        self.cmd_id = cmdID
        self.summary = summary
        self.countdown_s = countdown
    }

    /// SM patch: a request without a usable countdown_s still gets an answer.
    /// 0 means missing; whoever waits picks the default.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        confirm_id = try c.decode(String.self, forKey: .confirm_id)
        cmd_id = try c.decodeIfPresent(String.self, forKey: .cmd_id)
        summary = try c.decode(String.self, forKey: .summary)
        countdown_s = (try? c.decode(Double.self, forKey: .countdown_s)) ?? 0
    }
`,
      },
      {
        file: 'app/Sources/FreefallClient/ClientSession.swift',
        from: String.raw`    public var autoConfirm: Bool? = nil
`,
        to: String.raw`    public var autoConfirm: Bool? = nil
    /// SM patch: ask Session Manager instead. Set only by connect --supervised;
    /// it goes before the overlay's pill and autoConfirm. Call the reply once.
    public var confirmRelay: ((ConfirmRequest, @escaping (Bool) -> Void) -> Void)? = nil
`,
      },
      {
        file: 'app/Sources/FreefallClient/ClientSession.swift',
        from: String.raw`    public var disconnected: (String) -> Void = { _ in }
`,
        to: String.raw`    public var disconnected: (String) -> Void = { _ in }
    /// SM patch: the user stopped the session (Esc twice, or the overlay's Stop).
    public var userStopped: () -> Void = {}
`,
      },
      {
        file: 'app/Sources/FreefallClient/ClientSession.swift',
        from: String.raw`    func confirm(_ r: ConfirmRequest) {
        if let o = overlay {
`,
        to: String.raw`    func confirm(_ r: ConfirmRequest) {
        if let relay = config.confirmRelay {
            // SM patch: a stopped session is a no, also when the answer
            // arrives after the stop.
            let answer: (Bool) -> Void = { [weak self] approved in
                guard let self else { return }
                self.send(EventType.confirmReply, ConfirmReply(confirmID: r.confirm_id, approved: approved && !self.stopped))
            }
            guard !stopped else {
                answer(false)
                return
            }
            relay(r) { approved in
                if Thread.isMainThread { answer(approved) } else { DispatchQueue.main.async { answer(approved) } }
            }
        } else if let o = overlay {
`,
      },
      {
        file: 'app/Sources/FreefallClient/ClientSession.swift',
        from: String.raw`            overlay?.model.set(state: .paused, text: "Stopped")
        }
`,
        to: String.raw`            overlay?.model.set(state: .paused, text: "Stopped")
            events.userStopped()
        }
`,
      },
      {
        file: 'app/Sources/FreefallClient/ClientSession.swift',
        from: String.raw`        stopped = true
        halt(nack: .escape)
    }
`,
        to: String.raw`        stopped = true
        halt(nack: .escape)
        events.userStopped()
    }
`,
      },
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`"live", "speak", "rect"]`,
        to: String.raw`"live", "speak", "rect", "supervised", "exit-on-task-end"]`,
      },
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`//               [--tts system|openai|off]
`,
        to: String.raw`//               [--tts system|openai|off]
//               [--supervised] (Session Manager answers confirmations: SM-CONFIRM lines on stdout, JSON lines on stdin)
//               [--exit-on-task-end] (needs --text or --once: exit 0 when its task is done or Esc twice stopped it, else 1)
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        cfg.driveConsent = args.flags.contains("drive-consent")
        if cfg.mode == .drive && !cfg.driveConsent { fail("drive mode needs --drive-consent (it moves your real pointer)") }
`,
        to: String.raw`        // SM patch: Session Manager supervises the run. It has the owner's
        // consent for drive and answers each confirmation; it never sets autoConfirm.
        let supervised = args.flags.contains("supervised")
        cfg.driveConsent = args.flags.contains("drive-consent") || (supervised && cfg.mode == .drive)
        if cfg.mode == .drive && !cfg.driveConsent { fail("drive mode needs --drive-consent or --supervised (it moves your real pointer)") }
        // SM patch: the brain honors consent only from a client that proves it holds this.
        if let token = ProcessInfo.processInfo.environment["FREEFALL_OWNER_TOKEN"], !token.isEmpty { cfg.ownerToken = token }
        let watch = args.flags.contains("exit-on-task-end") ? SMTaskWatch() : nil
        if watch != nil {
            // Without --text there is no task to wait for: --once must bound the run, which then exits 1.
            if let text = args.options["text"] {
                if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { fail("--exit-on-task-end needs a --text that is not blank") }
            } else if args.options["once"].flatMap(Double.init) == nil {
                fail("--exit-on-task-end needs --text or --once")
            }
        }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        let s = ClientSession(config: cfg, overlay: overlay)
`,
        to: String.raw`        var relay: SMConfirmRelay?
        if supervised {
            let r = SMConfirmRelay(
                emit: { line in
                    print(line)
                    fflush(stdout)
                },
                after: { seconds, block in
                    DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds)) { block() }
                })
            cfg.confirmRelay = { ask, reply in r.ask(id: ask.confirm_id, summary: ask.summary, countdown: ask.countdown_s, reply: reply) }
            relay = r
        }
        let s = ClientSession(config: cfg, overlay: overlay)
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        func log(_ m: String) { print(String(format: "[%6.2f] ", Date().timeIntervalSince(t0)) + m); fflush(stdout) }
`,
        to: String.raw`        func log(_ m: String) {
            let stamp = String(format: "[%6.2f] ", Date().timeIntervalSince(t0))
            // SM patch: supervised, only the confirm relay may start a line with SM-CONFIRM.
            print(stamp + (supervised ? SMSupervised.oneLine(m) : m))
            fflush(stdout)
        }
        /// SM patch: --exit-on-task-end. The reason is the last stderr line.
        func finish(_ end: SMRunEnd?) {
            guard let end else { return }
            s.close()
            fflush(stdout)
            if let reason = end.reason {
                FileHandle.standardError.write(Data(("sm-desktop-mac: " + SMSupervised.oneLine(reason) + "\n").utf8))
            }
            exit(end.code)
        }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`asyncAfter(deadline: .now() + 1.5) { log("input.text.append \"\(text)\""); s.sendText(text) }
`,
        to: String.raw`asyncAfter(deadline: .now() + 1.5) {
                    if let w = watch {
                        if w.ended { return }  // stopped already: start nothing
                        w.textSent()
                    }
                    log("input.text.append \"\(text)\"")
                    s.sendText(text)
                }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        s.events.disconnected = { why in log("disconnected: \(why)"); exit(why.contains("1000") ? 0 : 3) }
`,
        to: String.raw`        s.events.disconnected = { why in
            log("disconnected: \(why)")
            if let w = watch {
                finish(w.disconnected(why))
                return
            }
            exit(why.contains("1000") ? 0 : 3)
        }
        s.events.userStopped = {
            relay?.denyAll()
            guard let w = watch, let end = w.userStopped() else { return }
            log("stopped by the user")
            // Give the stop and the denied confirmations time to reach the brain.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { finish(end) }
        }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        s.events.task = { t in log("task \(t.task_id) \(t.state) \"\(t.title)\"") }
        s.events.error = { e in log("error \(e.code): \(e.message)") }
`,
        to: String.raw`        s.events.task = { t in
            log("task \(t.task_id) \(t.state) \"\(t.title)\"")
            finish(watch?.task(id: t.task_id, state: t.state))
        }
        s.events.error = { e in
            log("error \(e.code): \(e.message)")
            finish(watch?.error(code: e.code, message: e.message))
        }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`        session = s
        s.start()
`,
        to: String.raw`        session = s
        if let r = relay { readAnswers(r) }
        s.start()
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`asyncAfter(deadline: .now() + once) {
`,
        to: String.raw`asyncAfter(deadline: .now() + once) {
                if let w = watch {
                    finish(w.timedOut())
                    return
                }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`    static func fmt(_ v: Double?) -> String {`,
        to: String.raw`    /// SM patch: SM's answers, one JSON line each, handed to the main queue.
    /// read(2) and not readLine: a thread blocked in stdio holds the stdin
    /// lock, and exit() can then hang on it.
    static func readAnswers(_ relay: SMConfirmRelay) {
        Thread.detachNewThread {
            var splitter = SMLineSplitter()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let n = read(STDIN_FILENO, &buffer, 4096)
                if n < 0 && errno == EINTR { continue }
                if n <= 0 { break }
                for line in splitter.add(buffer[0..<n]) {
                    DispatchQueue.main.async { relay.receive(line) }
                }
            }
            DispatchQueue.main.async { relay.inputEnded() }
        }
    }

    static func fmt(_ v: Double?) -> String {`,
      },
    ],
  },
  '0012-mac-permissions.patch': {
    rows: ['SM feature: sm-desktop-mac doctor --json reports the macOS permissions as one JSON line; permissions --request makes macOS ask for the missing ones'],
    header: [
      'SM feature (not a rename): doctor --json prints one JSON line with',
      'screen_recording, accessibility, post_events and listen_input, and prompts',
      'for nothing. permissions --request triggers the system prompt of each one',
      'that is missing (never the microphone), then prints the same line.',
    ],
    newFiles: {
      'app/Sources/FreefallCore/SMPermissions.swift': SM_PERMISSIONS_SWIFT,
      'app/Tests/FreefallCoreTests/SMPermissionsTests.swift': SM_PERMISSIONS_TESTS_SWIFT,
    },
    edits: [
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`"supervised", "exit-on-task-end"]`,
        to: String.raw`"supervised", "exit-on-task-end", "request"]`,
      },
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`//   freefall-client doctor                                            permissions and displays
`,
        to: String.raw`//   freefall-client doctor [--json]                                   permissions and displays (--json: permissions only, one line)
//   freefall-client permissions [--request]                           the --json line; --request first asks macOS for what is missing
`,
      },
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`  doctor       check permissions and displays
`,
        to: String.raw`  doctor       check permissions and displays (--json: permissions as one JSON line)
  permissions  print permissions as one JSON line (--request: ask macOS for the missing ones first)
`,
      },
      {
        file: 'app/Sources/freefall-client/main.swift',
        from: String.raw`    Doctor.run()
`,
        to: String.raw`    Doctor.run(json: args.flags.contains("json"))
case "permissions":
    Permissions.run(request: args.flags.contains("request"))
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`enum Doctor {
    static func run() {
`,
        to: String.raw`enum Doctor {
    static func run(json: Bool = false) {
        if json {
            Permissions.printReport()
            return
        }
`,
      },
      {
        file: 'app/Sources/freefall-client/Connect.swift',
        from: String.raw`KeyboardLayout.shared.keyCode(for: "a").map(String.init) ?? "?")")
    }
}
`,
        to: String.raw`KeyboardLayout.shared.keyCode(for: "a").map(String.init) ?? "?")")
    }
}

/// SM patch: sm-desktop-mac permissions. With --request macOS asks for each missing
/// permission. The microphone is never asked for: Session Manager does not use it.
enum Permissions {
    static func run(request: Bool) {
        if request {
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            if !AXPermission.trusted { _ = AXPermission.check(prompt: true) }
            if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }
            if !CGPreflightListenEventAccess() { _ = CGRequestListenEventAccess() }
        }
        printReport()
    }

    /// The state right now, as one JSON line. Prompts for nothing.
    static func printReport() {
        let now = SMPermissions(
            screenRecording: CGPreflightScreenCaptureAccess(), accessibility: AXPermission.trusted,
            postEvents: CGPreflightPostEventAccess(), listenInput: CGPreflightListenEventAccess())
        do {
            print(try now.jsonLine())
        } catch {
            fail("permissions: \(error)")
        }
    }
}
`,
      },
    ],
  },
  '0013-supervised-stop.patch': {
    rows: ['SM feature: a supervised Linux run needs no OS stop monitor; Session Manager stops it, and the run ends when stdin (SM) is gone'],
    header: [
      'SM feature (not a rename): Session Manager is the stop of a supervised run.',
      'Pop!_OS COSMIC has no GlobalShortcuts portal, so no OS stop monitor starts and',
      'every drive was refused. With --supervised the Linux client now accepts that:',
      'SM stops the run with SIGTERM, and the stdin reader (sm_confirm.rs, started when',
      'the run is set up) reports a stop when stdin ends, which means SM is gone.',
      'The OS monitor is still tried first and still works. A supervised run whose',
      'stdin is already closed stops at once, in every mode; this is intended.',
      'A supervised run never asks for consent on stdin (pass --yes).',
      'Without --supervised nothing changes: same refusal, and no stdin reader.',
    ],
    edits: [
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`use std::io::{BufRead, Write};
use std::sync::mpsc`,
        to: String.raw`use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc`,
      },
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`/// The lines of stdin, from one reader thread started on first use. The
/// channel disconnects at EOF.
`,
        to: String.raw`/// Set once stdin ended: SM holds the other end of the pipe for the whole run,
/// so its end means SM is gone.
static STDIN_ENDED: AtomicBool = AtomicBool::new(false);

/// Did stdin end (EOF or a read error)? Always false until [stdin_lines]
/// started the reader. Never blocks.
pub fn supervisor_gone() -> bool {
    STDIN_ENDED.load(Ordering::SeqCst)
}

/// Send each line of input to tx until it ends, then set ended. The flag is
/// set before tx drops, so whoever sees the disconnect also sees the flag.
fn read_lines(input: impl BufRead, tx: Sender<String>, ended: &AtomicBool) {
    for line in input.lines() {
        let Ok(line) = line else { break };
        if tx.send(line).is_err() {
            break;
        }
    }
    ended.store(true, Ordering::SeqCst);
}

/// The lines of stdin, from one reader thread started on first use (the setup
/// of a supervised Linux run). The channel disconnects at EOF.
`,
      },
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};`,
        to: String.raw`use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};`,
      },
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`            .spawn(move || {
                for line in std::io::stdin().lock().lines() {
                    let Ok(line) = line else { break };
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            })
`,
        to: String.raw`            .spawn(move || read_lines(std::io::stdin().lock(), tx, &STDIN_ENDED))
`,
      },
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`    use super::*;
    use std::sync::mpsc::Sender;
`,
        to: String.raw`    use super::*;
`,
      },
      {
        file: 'clients/core/src/sm_confirm.rs',
        from: String.raw`    #[test]
    fn countdown_is_clamped() {
`,
        to: String.raw`    #[test]
    fn the_end_of_stdin_is_recorded_after_its_lines() {
        let ended = AtomicBool::new(false);
        let (tx, rx) = pair();
        read_lines(&b"one\ntwo\n"[..], tx, &ended);
        assert_eq!(rx.iter().collect::<Vec<_>>(), ["one", "two"]);
        assert!(ended.load(Ordering::SeqCst), "EOF");
        // A read error (here: not UTF-8) ends it too.
        let ended = AtomicBool::new(false);
        let (tx, rx) = pair();
        read_lines(&b"one\n\xff\ntwo\n"[..], tx, &ended);
        assert_eq!(rx.iter().collect::<Vec<_>>(), ["one"]);
        assert!(ended.load(Ordering::SeqCst), "read error");
    }

    #[test]
    fn an_open_stdin_is_not_ended_and_its_end_denies() {
        static ENDED: AtomicBool = AtomicBool::new(false);
        /// A pipe: blocks until the writer sends or is dropped (EOF).
        struct Pipe(Receiver<&'static [u8]>);
        impl std::io::Read for Pipe {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Ok(bytes) = self.0.recv() else { return Ok(0) };
                buf[..bytes.len()].copy_from_slice(bytes);
                Ok(bytes.len())
            }
        }
        let (writer, reader) = channel();
        let (tx, rx) = pair();
        let thread = std::thread::spawn(move || read_lines(std::io::BufReader::new(Pipe(reader)), tx, &ENDED));
        writer.send(&b"one\n"[..]).unwrap();
        assert_eq!(rx.recv().unwrap(), "one");
        assert!(!ENDED.load(Ordering::SeqCst));
        drop(writer);
        assert!(!wait(&rx, "c1", Duration::from_secs(60), || Duration::ZERO, || false));
        assert!(ENDED.load(Ordering::SeqCst), "set before the channel disconnects");
        thread.join().unwrap();
    }

    #[test]
    fn countdown_is_clamped() {
`,
      },
      {
        file: 'clients/linux/src/monitor.rs',
        from: String.raw`    _keep: Option<Sender<Signal>>,
}
`,
        to: String.raw`    _keep: Option<Sender<Signal>>,
    /// SM patch: true once Session Manager, which stops a supervised run, is
    /// gone. None: not supervised, or already reported.
    supervisor_gone: Option<fn() -> bool>,
}
`,
      },
      {
        file: 'clients/linux/src/monitor.rs',
        from: String.raw`                _keep: None,
`,
        to: String.raw`                _keep: None,
                supervisor_gone: None,
`,
      },
      {
        file: 'clients/linux/src/monitor.rs',
        from: String.raw`            _keep: Some(tx),
        }
    }
`,
        to: String.raw`            _keep: Some(tx),
            supervisor_gone: None,
        }
    }

    /// SM patch: also report a stop, once, when gone() turns true.
    pub fn supervised_by(mut self, gone: fn() -> bool) -> ChannelMonitor {
        self.supervisor_gone = Some(gone);
        self
    }
`,
      },
      {
        file: 'clients/linux/src/monitor.rs',
        from: String.raw`                    break;
                }
            }
        }
        out
`,
        to: String.raw`                    break;
                }
            }
        }
        if self.supervisor_gone.is_some_and(|gone| gone()) {
            self.supervisor_gone = None;
            out.extend(stop_events(self.start.elapsed().as_secs_f64()));
        }
        out
`,
      },
      {
        file: 'clients/linux/src/monitor.rs',
        from: String.raw`    #[test]
    fn the_stop_shortcut_needs_keys_the_compositor_bound() {
`,
        to: String.raw`    #[test]
    fn a_gone_supervisor_is_one_stop() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static GONE: AtomicBool = AtomicBool::new(false);
        let (os, _tx) = ChannelMonitor::new();
        for m in [ChannelMonitor::idle(), os] {
            GONE.store(false, Ordering::SeqCst);
            let mut m = m.supervised_by(|| GONE.load(Ordering::SeqCst));
            for _ in 0..3 {
                assert!(m.drain().is_empty(), "a live supervisor reports nothing");
            }
            GONE.store(true, Ordering::SeqCst);
            assert!(kills(&m.drain(), &mut InputArbiter::new()), "stops everything");
            for _ in 0..3 {
                assert!(m.drain().is_empty(), "reported once");
            }
        }
    }

    #[test]
    fn the_stop_shortcut_still_works_in_a_supervised_run() {
        let (m, tx) = ChannelMonitor::new();
        let mut m = m.supervised_by(|| false);
        tx.send(Signal::Stop).unwrap();
        assert!(kills(&m.drain(), &mut InputArbiter::new()));
        assert!(m.drain().is_empty());
        drop(tx);
        assert!(kills(&m.drain(), &mut InputArbiter::new()), "a dead OS monitor too");
    }

    #[test]
    fn the_stop_shortcut_needs_keys_the_compositor_bound() {
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`use freefall_client_core::consent::Gate;
`,
        to: String.raw`use freefall_client_core::consent::{self, Gate};
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`use freefall_client_core::session::UserMonitor;
`,
        to: String.raw`use freefall_client_core::session::UserMonitor;
use freefall_client_core::sm_confirm;
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`/// Shown before the first frame: what is shared, with whom, and how to stop.
pub fn disclosure(a: &Args) -> String {
`,
        to: String.raw`/// Shown before the first frame: what is shared, with whom, and how to stop.
/// os_monitor: did an OS stop monitor (Esc twice, the stop shortcut) start?
pub fn disclosure(a: &Args, os_monitor: bool) -> String {
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`    format!(
        "Freefall is sharing {what} with the brain at {} until this run ends. \
         Press Esc twice to stop everything (on Wayland: the stop shortcut you confirm).",
        a.brain
    )
`,
        to: String.raw`    // SM patch: a supervised run without an OS monitor has only SM's stop.
    let stop = if a.supervised && !os_monitor {
        "Stop in Session Manager ends the run."
    } else {
        "Press Esc twice to stop everything (on Wayland: the stop shortcut you confirm)."
    };
    format!(
        "Freefall is sharing {what} with the brain at {} until this run ends. {stop}",
        a.brain
    )
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`/// Acting modes need a way for the user to stop the agent.
pub fn require_monitor(mode: Mode, monitor: Option<ChannelMonitor>) -> Result<ChannelMonitor, String> {
    match monitor {
        Some(m) => Ok(m),
        None if mode.posts_nothing() => Ok(ChannelMonitor::idle()),
        None => Err(format!(
            "{} mode needs a way to stop the agent (Esc twice on X11, a bound stop shortcut on Wayland), and none is available",
            mode.as_str()
        )),
    }
}
`,
        to: String.raw`/// Acting modes need a way for the user to stop the agent. SM patch: in a
/// supervised run that is Session Manager (SIGTERM), so no OS monitor is
/// needed; supervisor tells when SM is gone, and the monitor then stops the
/// run. None: not supervised.
pub fn require_monitor(
    mode: Mode,
    monitor: Option<ChannelMonitor>,
    supervisor: Option<fn() -> bool>,
) -> Result<ChannelMonitor, String> {
    let monitor = match monitor {
        Some(m) => m,
        None if supervisor.is_some() || mode.posts_nothing() => ChannelMonitor::idle(),
        None => {
            return Err(format!(
                "{} mode needs a way to stop the agent (Esc twice on X11, a bound stop shortcut on Wayland), and none is available",
                mode.as_str()
            ));
        }
    };
    Ok(match supervisor {
        Some(gone) => monitor.supervised_by(gone),
        None => monitor,
    })
}
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`    let real = real_backends(a.mode, a.private.as_deref())?;
    let monitor = require_monitor(a.mode, real.monitor).map_err(|why| with_cause(why, real.monitor_error))?;
`,
        to: String.raw`    // SM patch: watch stdin from the start, so the run ends when SM is gone.
    let supervisor: Option<fn() -> bool> = if a.supervised {
        sm_confirm::stdin_lines();
        Some(sm_confirm::supervisor_gone)
    } else {
        None
    };
    // The reader owns stdin now: a supervised run never asks for consent there.
    let gate = if a.supervised {
        Gate::new(consent::default_path(), a.yes, Box::new(|_| None))
    } else {
        Gate::terminal(a.yes)
    };
    let real = real_backends(a.mode, a.private.as_deref())?;
    let sharing = disclosure(a, real.monitor.is_some());
    let monitor =
        require_monitor(a.mode, real.monitor, supervisor).map_err(|why| with_cause(why, real.monitor_error))?;
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`        consent: Some(Gate::terminal(a.yes).sharing(disclosure(a))),
`,
        to: String.raw`        consent: Some(gate.sharing(sharing)),
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`        assert!(disclosure(&full).contains("full screen") && disclosure(&full).contains("Esc twice"));
`,
        to: String.raw`        assert!(disclosure(&full, true).contains("full screen") && disclosure(&full, true).contains("Esc twice"));
`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`assert!(disclosure(&private).contains(`,
        to: String.raw`assert!(disclosure(&private, true).contains(`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`assert!(require_monitor(Mode::DryRun, None).is_ok());`,
        to: String.raw`assert!(require_monitor(Mode::DryRun, None, None).is_ok());`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`assert!(require_monitor(Mode::Guide, None).is_ok());`,
        to: String.raw`assert!(require_monitor(Mode::Guide, None, None).is_ok());`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`require_monitor(Mode::Background, None)`,
        to: String.raw`require_monitor(Mode::Background, None, None)`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`require_monitor(Mode::Background, Some(ChannelMonitor::new().0))`,
        to: String.raw`require_monitor(Mode::Background, Some(ChannelMonitor::new().0), None)`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`require_monitor(mode, None).unwrap()`,
        to: String.raw`require_monitor(mode, None, None).unwrap()`,
      },
      {
        file: 'clients/linux/src/lib.rs',
        from: String.raw`    #[test]
    fn a_dry_run_without_a_stop_monitor_keeps_running() {
`,
        to: String.raw`    // SM patch 0013: Session Manager is the stop of a supervised run.
    #[test]
    fn a_supervised_run_needs_no_os_monitor_and_stops_when_the_supervisor_is_gone() {
        for mode in [Mode::DryRun, Mode::Guide, Mode::Background, Mode::Drive] {
            let mut live = require_monitor(mode, None, Some(|| false)).unwrap();
            assert!(live.drain().is_empty() && live.drain().is_empty());
            let mut gone = require_monitor(mode, None, Some(|| true)).unwrap();
            assert_eq!(gone.drain().len(), 2, "{}: Esc twice on the first drain", mode.as_str());
            assert!(gone.drain().is_empty(), "reported once");
        }
        // With an OS monitor: its own stop still works, and the probe is attached.
        let (os, tx) = ChannelMonitor::new();
        let mut m = require_monitor(Mode::Drive, Some(os), Some(|| false)).unwrap();
        tx.send(monitor::Signal::Stop).unwrap();
        assert_eq!(m.drain().len(), 2);
        let (os, _tx) = ChannelMonitor::new();
        let mut m = require_monitor(Mode::Drive, Some(os), Some(|| true)).unwrap();
        assert_eq!(m.drain().len(), 2);
    }

    #[test]
    fn an_unsupervised_run_without_an_os_monitor_is_refused_with_the_cause() {
        for mode in [Mode::Background, Mode::Drive] {
            let why = require_monitor(mode, None, None).unwrap_err();
            assert_eq!(
                with_cause(why, Some("No such interface".into())),
                format!(
                    "{} mode needs a way to stop the agent (Esc twice on X11, a bound stop shortcut on Wayland), \
                     and none is available: No such interface",
                    mode.as_str()
                )
            );
        }
    }

    #[test]
    fn the_disclosure_names_the_stop_that_works() {
        const KEYS: &str = "Press Esc twice to stop everything (on Wayland: the stop shortcut you confirm).";
        let plain = runner::parse_args(&s(&["--fake"])).unwrap();
        for os_monitor in [true, false] {
            assert_eq!(
                disclosure(&plain, os_monitor),
                format!(
                    "Freefall is sharing your full screen (display 1) with the brain at {} until this run ends. {KEYS}",
                    plain.brain
                )
            );
        }
        let supervised = runner::parse_args(&s(&["--mode", "drive", "--supervised"])).unwrap();
        assert!(disclosure(&supervised, true).ends_with(KEYS));
        let line = disclosure(&supervised, false);
        assert!(line.ends_with("Stop in Session Manager ends the run."), "{line}");
        assert!(!line.contains("Wayland") && !line.contains("shortcut") && !line.contains("Esc"), "{line}");
    }

    #[test]
    fn a_dry_run_without_a_stop_monitor_keeps_running() {
`,
      },
      {
        file: 'clients/linux/tests/xvfb_e2e.rs',
        from: String.raw`require_monitor(Mode::DryRun, real.monitor)`,
        to: String.raw`require_monitor(Mode::DryRun, real.monitor, None)`,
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
