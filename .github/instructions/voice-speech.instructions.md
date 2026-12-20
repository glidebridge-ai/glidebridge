---
applyTo: "app/{voice,voice-worker,speech-queue,speech-out,stt,device-check,whisper-models}.mjs,native/whisper/**"
---

# Voice, Speech Servers and Spoken Replies

## TL;DR
Microphone capture, speech detection, on-device Whisper, optional speech-to-text models on model servers, spoken replies and the device check.
- `Voice` in `app/voice.mjs` owns the mic, the phrase splitter, the decoder choice and the mic gate.
- Engines never switch by themselves: a failed server speech-to-text model or a missing Whisper file stops the mic with an error.
- Speech-to-text models are `stt` models of normal model servers (Phase 2); `sttProvider` is `whisper` (base), `whisper:large-v3-turbo` (Phase 3, opt-in download) or `serverId/model`. Old speech servers are moved once (`migrateSttServers`).
- The only runtime download is Whisper large-v3-turbo, started by the user, pinned (URL, size, SHA-256, hosts) in `app/whisper-models.mjs` and verified before use (`ModelStore`).
- Audio buffers are zeroed after use. Audio leaves the PC only for a server the user chose.
- Main-app dictation records first (`Voice.record`, up to `DICTATION_LIMIT_MS`) and converts on Add (`Voice.transcribeRecording`, pieces of at most 20 s from `splitRecording`). Hands-free and the device check still use `Voice.start`; Live uses `Voice.capture`.
- **Open the full file when:** you change phrase detection, the decoder, speech tuning, speech servers, spoken replies, whisper payload checks or the device check.

## Overview
- Default speech engine: on-device whisper.cpp with a Silero voice detector (id `WHISPER_ID` in `app/stt.mjs`, same as `BASE_ID` in `app/whisper-models.mjs`).
- Optional on-device model: Whisper large-v3-turbo (`TURBO`, id `TURBO_ID`), downloaded on request into `<profile>/models/whisper/`; shown in the On this PC card (Preferences → Models & servers).
- Optional: a speech-to-text model (API format `transcriptions` or `deepgram`, or an `stt`-kind model on a chat format) on a model server, added in Preferences → Models & servers and picked in Preferences → Use models for → Speech-to-text (`#sttSelect`, choices from `sttModels` in the `providers` reply).
- Optional: spoken replies in hands-free mode (Windows SAPI).
- Out of scope: C# loading ([native-helpers](native-helpers.instructions.md)), Live voice ([live-mode](live-mode.instructions.md)), hands-free logic in `Assistant` ([agent-loop](agent-loop.instructions.md)), fixtures and tests ([testing-demo](testing-demo.instructions.md)), payload restore tools ([release-packaging](release-packaging.instructions.md)).

## Where to Look
| Question / task | Start here |
|---|---|
| Mic child, 100 ms frames, mute gate, 20 min limit | `app/voice.mjs` (`Voice.openMic`, `VOICE_LIMIT_MS`, `OUTPUT_TAIL_MS`) |
| Live words written on this PC (Whisper on this PC) | `app/voice.mjs` (`Voice.capture` `words`, `Voice.liveWords`, `segmenter` `consume.flush`) |
| Start/end of a phrase, noise floor, correction handling | `app/voice.mjs` (`segmenter`) |
| Dictation: record, then convert on Add | `app/voice.mjs` (`Voice.record`, `Voice.transcribeRecording`, `splitRecording`, `DICTATION_LIMIT_MS`), `app/engine.mjs` (`startDictation`, `dictationAdd`, `dictationCancel`, `sttChoice`) |
| Speech tuning (end of speech, beam/greedy, threads) | `app/voice.mjs` (`SPEECH_TUNING`, `speechTuning`, `speechThreads`) |
| Resident decoder protocol | `app/voice-worker.mjs` (`openDecoder`, `readTranscript`) |
| One-shot CLI fallback | `app/voice.mjs` (`transcribe`) |
| Pinned file hashes | `app/voice.mjs` (`runtimeHashes`, `verifyRuntime`), `native/whisper/payload-sha256.json`, `native/whisper/SOURCES.md` |
| Phrase queue, draft decode, overflow | `app/speech-queue.mjs` (`SpeechQueue`) |
| Server speech-to-text, errors, Check/Test, one-time move | `app/stt.mjs` (`createStt`, `sttFormatOf`, `migrateSttServers`, `MIGRATION_MARKER`, `SttError`; old store: `validateStt`, `STT_KINDS`) |
| Speech formats, Deepgram preset | `app/providers/formats.mjs` (`FORMATS.transcriptions`, `FORMATS.deepgram`, `STT_FORMATS`, `PRESETS.deepgram`) |
| Spoken replies | `app/speech-out.mjs` (`SpeechOut`, `spokenText`, `speechLanguage`) |
| Turbo pin, download, verify, delete, verified stamp | `app/whisper-models.mjs` (`TURBO`, `MODEL_HOSTS`, `ModelStore`: `download`, `cancel`, `remove`, `refresh`, `resolve`, `sha256File`) |
| Model choice in the decoder | `app/voice.mjs` (`Voice.start({model})`, `transcribe`: `-nfa` for turbo), `app/voice-worker.mjs` (`openDecoder` `model` → `GLIDE_MODEL`), `native/Decoder.cs` (`Run` allowlist, flash attention off for turbo) |
| Device check (mic and screen rehearsal) | `app/device-check.mjs` (`DeviceCheck`), `ui/device.js` |
| Engine wiring | `app/engine.mjs` (`microphone`, `sttChoice`, `startDictation`, `dictationAdd`, `dictationCancel`, `setSttProvider`, `measuredStt`, `speakReply`, `stopSpeaking`, `openSpeech`) |

**Search scope:** the seven `app/` files above (with `app/whisper-models.mjs`), `tests/whisper-models.test.mjs`, `tests/voice.test.mjs`, `tests/speech-*.test.mjs`, `tests/stt.test.mjs`, `tests/stt-migration.test.mjs`, `tests/device-check.test.mjs`, and the voice parts of `app/engine.mjs` and `app/main.mjs`. `native/whisper/` holds the payload (git-ignored) plus small text files; do not search the binaries.

## Architecture
**Data flow (one activation).**
1. `Voice.start` runs. With no speech server, it first calls `verifyRuntime` and checks that the three files exist.
2. It tries `openDecoder`, which starts a resident PowerShell child for `native/Decoder.cs` (hello `GBSTT01`). If that fails, it falls back to the `whisper-cli` one-shot `transcribe`. The fallback happens only before capture. Error codes `cpu` and `runtime` do not fall back.
3. `openMic` starts the mic child (hello `GBMIC01`). It cuts 100 ms frames, drops them while the gate is on, and ends the run at the time limit with reason `expired`.
4. `segmenter` finds phrases and feeds `SpeechQueue`. Its `decode` calls, in this order: the speech server (`stt`), the resident worker, or the CLI.
5. `onText` goes to `Assistant`. Hands-free sends it as a message (the device check shows it). Main-app dictation does not use `Voice.start`; see below.

**Dictation (record, then convert).**
- `Assistant.microphone('dictate')` calls `startDictation`: `Voice.record` opens the same mic child (same lock, gate and errors), keeps the 100 ms frames in memory and reports only levels (`audio` status) for the waveform. No speech engine runs while it records. At `DICTATION_LIMIT_MS` (5 min) it stops and keeps the audio (status `recorded`).
- `dictationAdd` stops the mic and calls `Voice.transcribeRecording` with the same engine choice as hands-free (`sttChoice`; turbo `resolve` + `TURBO_FALLBACK`; no switch between engines). `splitRecording` cuts the audio into pieces of at most 200 frames (20 s), at the quietest frame among the last 80 frames, and skips quiet pieces. This keeps every path inside its tested limits: the resident decoder and `native/Decoder.cs` take at most 640,000 bytes per request with a 60 s timeout, the CLI has a 60 s timeout, `readTranscript` drops text over 2,048 characters, and a server request has a 30 s deadline and 2,000 characters. Pieces are decoded one after another (`onProgress` done/total) and joined with spaces. The text goes to the composer as one `dictation` event.
- `dictationCancel`, Stop and mic off (`micOff` clears `this.dictation`) discard the recording or a running conversion. Errors and an empty result end with a note (a failure note ends with " Nothing was added."); the audio is zeroed.

**Backends.** The status field `backend` is `cloud`, `resident` or `cli`.

**`segmenter`.**
- A phrase needs about 400 ms of sound before and after. It ends after quiet for `END` frames (800 ms by default). Hands-free may use a shorter end.
- With the resident decoder only, a draft decode starts 400 ms before the end (`onCandidate`; 4 frames before `END`). The CLI and speech-server paths have no draft. Renewed or quiet speech discards it, so the app never acts on a half phrase.
- In hands-free, an uncertain tail is rejected (`soft-tail`).

**`SpeechQueue`.**
- At most three final phrases are outstanding. A fourth stops the mic with `queue-full` (see `onOverflow` in `Voice.start`).
- A draft decode never takes a slot ahead of a final phrase.
- Status values: `speech`, `queued`, `transcribing`, `recognized`, `rejected`, `waiting`. Reject codes: `no-match` (set here), `too-long` and `soft-tail` (passed in by `Voice.start`).

**Server speech-to-text (`app/stt.mjs`).**
- One request per phrase: no redirects, no retries, 30 s timeout.
- Only finished phrase audio is sent (as WAV from `wav` in `app/voice.mjs`).
- Errors carry our own text, never the server's message (`statusError`). A 404 names the model and the server; a name that matches `STT_UNSUPPORTED` (MAI-Transcribe) adds `MAI_NOTE` (the Azure Speech API is not supported yet). The error has `stt:true`, so the engine's `voiceErrorText` starts the note with "Speech-to-text failed: ". In hands-free the same text goes to `voiceDetail.message`, which the widget shows (`widgetState` in `app/main.mjs`). `note()` raises `noticeSeq`, so the same failure shows again, also after Dismiss.
- Servers and keys are the model server store (`providers.json`, provider key store); `createStt` feeds `createOpenAiStt`/`createDeepgram` through `viewFor` and `keyHeaders` (Azure `api-key`, Deepgram `Token`). `check` (router Check) and `test` (Test of a Deepgram server) send half a second of silence.
- `migrateSttServers` moves the old store (`stt-providers.json`, `account/stt-keys.json`, demo: `<profile>/stt-keys.json`) once; marker `stt-migration.json` holds the `oldId → serverId/model` map that `renamed` applies to an old `sttProvider`. On failure main passes the old store as `legacy`, so old servers still work. Diagnostics: one content-free `stt-migration` row.
- `validateStt` (old store only) reuses `validateAddress` from `app/providers/settings.mjs`; the address rules are in [model-providers](model-providers.instructions.md).
- The id `whisper` is reserved.

**Spoken replies (`app/speech-out.mjs`).**
- One resident Windows PowerShell child runs `native/Speak.cs` (hello `GBTTS01`). `speak` resolves `done`, `cancelled`, `no-voice` or `failed` only after the child reports the end.
- `Assistant.speakReply` calls `Voice.mute(true)` first and `mute(false)` after. The mic then stays gated for `OUTPUT_TAIL_MS`, so the app does not hear itself.
- Not spoken while a new phrase is being heard or decoded.
- Off by default (`spokenReplies` in preferences). The child closes when hands-free ends or the setting is turned off.

**Device check.**
- `DeviceCheck` starts `Voice.start` without `stt` or `model`, so it always uses on-device Whisper base.
- It has no provider, history or action tools.
- In `app/main.mjs`, while a check is active, `request()` allows only the names in `deviceAllowedWhileChecking`.

## Patterns & Conventions
- **No silent fallback between engines.** If a server is selected but missing, `Assistant.microphone` refuses to start. If it fails, `Voice.start` throws and the error note says so. Keep it that way. The one local exception: a missing or damaged turbo file makes `Assistant.microphone` use Whisper base with a visible note (`TURBO_FALLBACK`) and a content-free `model-download` `fallback` diag row; never a server. Live transcription is chosen in Use models for (not `sttProvider`): a saved transcription model that is off, removed, not `stt` or not supported (`STT_UNSUPPORTED`) uses Whisper on this PC, shown as selected with a hint and a start note (see [live-mode](live-mode.instructions.md)).
- **Turbo model rules.** Start a download only from the user request (`downloadModel`). https only, hosts only from `MODEL_HOSTS` (also on every redirect), at most `TURBO.size` bytes, into `<file>.part`; then check size + SHA-256 and rename. On mismatch delete. `resolve` re-checks (hash, or the `.verified.json` stamp keyed on size + mtime) before every mic start. `native/Decoder.cs` accepts only an empty model (base) or a rooted path named `ggml-large-v3-turbo-q5_0.bin`. Turbo runs with flash attention off (decoder `context.flash=0`, CLI `-nfa`): it was about 1.5x faster on CPU.
- **Never replay audio** after a decoder failure. The resident decoder takes one request at a time and kills the child on any protocol error.
- Zero PCM buffers with `fill(0)` when done. Do not log or store audio or transcript text. `measuredStt` records only kind, time and result class.
- `speechTuning` accepts only known keys and ranges. Anything else is dropped. Preferences keep only values that were set.
- Side effects go through injected adapters (`launch`, `recognize`, `resident`, `verify`, `check`, `fetch`). Tests and the demo replace them.
- Error text lives in the `errors` table in `app/voice.mjs`. The device check has its own table (`micErrors` in `app/device-check.mjs`).

## Integration Points
- `app/main.mjs` runs the one-time move (`speechToText`), builds `Voice`, `SpeechOut`, `createStt` (also given to the model router as `stt`) and `DeviceCheck`, and injects them into `Assistant`. The demo seeds `demoStt` (and, for `--migrated`, `demoSttDeepgram` with a key) from `app/demo.mjs` as an old speech server file, so the real move runs.
- `app/engine.mjs` owns the engine choice (`setSttProvider`, refused while the mic is on; turbo needs `whisperModels.installed`) and the spoken-reply start/stop.
- `app/main.mjs` builds one `ModelStore` (`whisperModels`, demo: `demoModel()`), injects it into `Assistant`, sends its state as the `local-models` event and handles `localModels`, `downloadModel`, `cancelModelDownload`, `deleteModel` (not allowed from the widget).
- The hands-free widget shows speaking and listening state. Its request allowlist is in [renderer-ipc](renderer-ipc.instructions.md).
- `Voice.capture` (raw frames for Live) shares the mic child, mute gate and single-mic lock. Live is covered in [live-mode](live-mode.instructions.md).
- Live (realtime) with "Whisper on this PC": `Voice.capture({words})` builds `Voice.liveWords` in the same capture (never a second `start()`: one mic child, one lock). Each frame that passed the mute gate goes to the server `onFrame` and then, as a copy, to a local `segmenter` (`END`) + `SpeechQueue` + resident decoder (else the CLI), like `Voice.start`; muted frames never reach it. The gate (the app starts to speak) calls `consume.flush()`, so the phrase being heard is written, not dropped. `words`: `culture` (Voice tab recognition language), `model` (verified turbo path or a promise of it; `null` = base), `onText`, `onBusy(heard or being written)`, `onFailure`. A failure (codes `model`, `cpu`, `runtime`, `language`, `queue-full`, `helper`) is reported once and stops only Whisper, never the mic or Live. No speech server is used there.

## Build & Test
- All voice tests run with `npm test` on any OS: `tests/voice.test.mjs`, `tests/whisper-models.test.mjs` (pin, hosts, redirects, size/hash mismatch, cancel, stamp, resolve), `tests/speech-flow.test.mjs` (the `SpeechQueue` overflow case runs through `Voice` there), `tests/speech-tuning.test.mjs`, `tests/speech-out.test.mjs`, `tests/stt.test.mjs`, `tests/stt-migration.test.mjs` (every move branch), `tests/device-check.test.mjs`, `tests/live-whisper.test.mjs` (Live words: mute gate, flush, failure once), `tests/dictation.test.mjs` (record, split, convert, Add/Cancel/Stop, limit, errors). They use fake children and a fake `fetch`.
- `tests/speech-real.test.mjs` skips unless `GLIDE_TEST_*` variables are set. See [testing-demo](testing-demo.instructions.md) and `docs/TESTING.md`.
- C# for the decoder is checked by hand (`tests/decoder-native.cs`). See [native-helpers](native-helpers.instructions.md).
- Not covered by automated tests: real microphone, real voices and speakers, real speech-to-text servers.

## Important Notes
- **Hashes live in two places.** `runtimeHashes` in `app/voice.mjs` holds the same seven names and values as `native/whisper/payload-sha256.json`. Change both together. No test compares them.
- The payload is not in Git. Missing or changed files make `Voice.start` fail with code `model`. Never replace a payload file with a download, and never load an unverified model. Restore steps: `tools/restore-whisper.py`, `tools/windows-inputs.py`, `docs/BOOTSTRAP.md`; details are in [release-packaging](release-packaging.instructions.md).
- The bundled engine needs x64 AVX2/FMA/F16C and the Visual C++ runtime. Exit codes map to errors `cpu` and `runtime` in both `transcribe` and `openDecoder`.
- Only one mic activation at a time (`this.active`). Starting another throws.
- The mic child must stay in sync with `native/Mic.cs` (comment above `VOICE_LIMIT_MS`).
- The CLI fallback and `native/Decoder.cs` must use the same strategy and thread rules (comment above `transcribe`).
- Spoken text is cut to `SPOKEN_CHARS` and stripped of code, links and Markdown. `speak` refuses empty text or text over 2000 characters.
- Do not add another runtime model download. The only one is the user-started, SHA-256-pinned turbo download in `app/whisper-models.mjs`; a new model needs an owner decision and its own pin.
- The CLI fallback fails with a non-ASCII profile path for turbo (the resident decoder uses `whisper_init_from_utf8` and works).

## See Also
- [Root map](../copilot-instructions.md)
- [native-helpers](native-helpers.instructions.md) · [live-mode](live-mode.instructions.md) · [agent-loop](agent-loop.instructions.md) · [model-providers](model-providers.instructions.md)
- [telemetry-privacy](telemetry-privacy.instructions.md) · [testing-demo](testing-demo.instructions.md) · [renderer-ipc](renderer-ipc.instructions.md) · [release-packaging](release-packaging.instructions.md) · [desktop-actions](desktop-actions.instructions.md)

## Version Notes
Verified against commit `8c5840f`. Re-check when changed: the seven hash entries (`runtimeHashes` and `native/whisper/payload-sha256.json`), `END`/`SPEECH_TUNING` defaults, the queue limit in `SpeechQueue.finalize`, and `OUTPUT_TAIL_MS`.
