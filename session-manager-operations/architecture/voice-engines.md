# Voice engines

Kind: REFERENCE. How local dictation turns audio into text: the two engines, how the
optional one is installed, and the rules applied before and after transcription.

## Two engines

| | Fast (default) | Accurate (opt-in) |
| --- | --- | --- |
| Model | Moonshine base (`onnx-community/moonshine-base-ONNX`) | NVIDIA Parakeet TDT 0.6B v3, int8 ONNX (`istupakov/parakeet-tdt-0.6b-v3-onnx`) |
| Languages | English only | 25 European languages |
| Size | small, fetched by the renderer worker on first use | ~666 MB model + ~220 MB runtime (≈886 MB) |
| Runs | renderer Web Worker (`src/renderer/lib/whisperWorker.ts`) | main process, native multi-threaded CPU via `onnxruntime-node` (`src/main/lib/voice/parakeetStt.cjs`) |
| Code | `src/renderer/lib/speechRecognition.ts` | `src/main/lib/voice/` (`parakeetModel.cjs`, `ortRuntime.cjs`, `parakeetStt.cjs`, `voiceEngineIpc.cjs`) |

The engine is chosen in the Voice modal (Engine: Fast / Accurate). Nothing downloads until the
user picks Accurate and presses install. If Parakeet fails at transcription time, the renderer
falls back to Moonshine once with a warning toast. All audio stays on the machine.

IPC: `voice:transcribe`, `voice:engine-status`, `voice:install-engine`, `voice:set-engine`
(`voiceEngineIpc.cjs`); every failure is returned as `{ ok:false, reason }`, never thrown.
Input is capped at 30 s of 16 kHz audio.

## ONNX runtime is downloaded on demand

`ortRuntime.cjs` fetches `onnxruntime-node` + `onnxruntime-common` (pinned `VERSION`, currently
1.24.3) from the npm registry into `~/.claude/session-manager/models/onnxruntime-<version>/`,
checks each tarball's sha512 SRI, extracts with system `tar` (no shell, no postinstall scripts),
and writes a `.verified` marker last. `load()` requires it only from that folder.

Why it is not a package dependency: the native runtime is ~220 MB across platforms and only
Accurate users need it. Shipping it would bloat every `npx` install; it stays a transitive
devDependency for tests only. Never `require('onnxruntime-node')` bare in shipped code.

## Pinned model revision and checksums

`parakeetModel.cjs` `MODEL` pins the Hugging Face repo, an exact commit `revision`, and each
file's byte size + sha256. Files download to `~/.claude/session-manager/models/<model id>/`
as `.part`, are size- and sha256-checked, then renamed. Current pin: revision
`12905fe4f1766394867ef901b8ef4673a1f4fe2b`, taken from the Hugging Face tree API on 2026-12-17
because the earlier `36f28a2de19134f6ff12d6fe9da639041b92ae7f` (still pinned by FreeFall v0.3.0's
`local_speech.py`) was removed upstream. To move to a newer export, update revision, sizes and hashes together.

## Before and after transcription

- **Silence gate** — `heardSpeech()` (`transcriptSanitize.ts`): a recording with no 20 ms
  window at or above −45 dBFS is never transcribed, so silent recordings are ignored instead of
  producing hallucinated text.
- **Early transcription** — `earlyTranscription.ts`: after 350 ms of quiet the speech so far is
  transcribed. If only quiet follows, that result is used at once (faster end of speech); if the
  speaker resumes (judged with a stricter threshold, `+RESUME_MARGIN`), it is discarded and the
  full segment is transcribed.
- **Noise tags** — `cleanTranscript()` removes non-speech tags such as `[BLANK_AUDIO]`,
  `(coughing)`, `[music]` and `♪`, after `collapseRepetition()` folds decoder repetition loops.
- **Stop words** — `isStopUtterance()`: when the whole utterance is "stop", "cancel",
  "never mind" or "nevermind", it runs the cancel voice command (`voiceCommands.ts`) instead of
  being typed. "stop the timer" is ordinary text.

## Mac setup

On macOS, a talk key that works while another app has focus needs four things:

1. Open **Settings > Voice**.
2. Turn **global** on.
3. Set the mode to **toggle**. A global key has no key-up, so hold mode cannot be global. Saving global with hold is refused with "Global key works in toggle mode - switch the mode to toggle".
4. Do not use **Ctrl+Space** or **Ctrl+Option+Space**, in any spelling. macOS uses them to switch the input source, so saving them is refused (`voiceSettings.validateConfig`). `CmdOrCtrl+Space` or the default `Cmd+Option+V` is fine.

Grant the microphone in **System Settings > Privacy & Security > Microphone**. Before every recording, the renderer calls `voice:ensure-mic`. Main asks macOS when access has not been granted yet. When access is denied or restricted, the app shows a toast that names that settings path and does not record.

## Credit

The silence gate, early-transcription rules, noise-tag list, stop words and the Parakeet
revision/sha256 pins are adapted from FreeFall (open source on GitHub, MIT licence) —
`utterance.py`, `audio/early.py` and `local_speech.py`. We cherry-pick from it periodically
rather than depending on it.
