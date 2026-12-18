---
applyTo: "app/{diag,trace,usage,turn-timing,managed-root}.mjs"
---

# Diagnostics, Trace and Local Data

## TL;DR
Local-only records: diagnostics, the opt-in request trace, the usage ledger, turn timing and profile folders.
- Diagnostics and usage rows keep only allowlisted counts, times and codes: never text, audio, keys, addresses or paths. The opt-in trace adds redacted text only in `detailed` mode.
- Diagnostics and trace must never break chat: errors are swallowed.
- A new stage or route needs a code change in the allowlist, plus a test that sends junk and checks it is dropped.
- **Open the full file when:** adding a diag stage, field or trace route, or touching profile paths or `managedRoot`.

## Overview
Five small modules: three keep local records (`Diagnostics`, `RequestTrace`, `UsageLedger`), `TurnTiming` holds times in memory only, and `managedRoot` checks the profile parent folder. Nothing here is sent to a model or server. Provider settings and keys: [model-providers](model-providers.instructions.md). Voice and speech: [voice-speech](voice-speech.instructions.md). Live: [live-mode](live-mode.instructions.md). The IPC switch: [renderer-ipc](renderer-ipc.instructions.md).

## Where to Look
| Question / task | Start here |
|---|---|
| Which stages, codes and fields are allowed? | `app/diag.mjs` (`stages`, `codes`, `routes`, `requestKinds`) |
| How is a stage's extra data filtered? | `app/diag.mjs` (`voiceStat` (with `model` `base`/`large-v3-turbo`), `downloadStat` (stage `model-download`: `phase` and `code` only), `sttStat`, `captureStat`, `streamStat`, `liveStat`, `checkStat`, `voiceTurn`, `providerUsage`) |
| Rotation and unsafe-path rules | `app/diag.mjs` (`Diagnostics`, `dirSafe`, `file`) |
| Opt-in request trace | `app/trace.mjs` (`RequestTrace`, `endings`, `kinds`, `sensitive`) |
| Trace start, stop, clear from the UI | `app/main.mjs` (`traceStart`, `traceStop`, `traceClear`, `traceOpen`) |
| Token ledger | `app/usage.mjs` (`UsageLedger`, `usageFieldStatus`) |
| Per-turn timing | `app/turn-timing.mjs` (`TurnTiming`) |
| Profile folder and safe roots | `app/main.mjs` (`base`, `smoke`, `demo`), `app/managed-root.mjs` (`managedRoot`) |

**Search scope:** these five files, `app/main.mjs`, and `record(` / `diagnostics` / `trace` call sites in `app/engine.mjs`, `app/live.mjs`, `app/provider.mjs`, `app/providers/`.

## Architecture
**Diagnostics.** When the main window is created, `app/main.mjs` creates `new Diagnostics({dir:base})` and records `app-start`. Callers use `diagnostics.record({stage,...})`. One JSON line per call is appended to diagnostics.jsonl. When the next line would pass `maxBytes` (default 128 KB, allowed range 180 B to 1 MB), the file is renamed to diagnostics.previous.jsonl. Only two files exist. Every line has `at` and `stage`. An unknown stage is written as `unknown`. Only allowlisted `code`, `retryable`, `status` (100–599) and per-stage fields are kept. Values are range-checked integers or fixed word sets. `record` ignores every error.

**Request trace.** `RequestTrace` is off by default. Modes: `metadata` or `detailed`. It is tied to one chat (`sessionId`), lasts 10 minutes, and has caps on records (200) and size (512 KB). The file is request-trace.jsonl in the temporary-trace folder under the profile. It is deleted at construction, on clear, on a chat switch (`trace.clear('session-switch')`) and at quit (`app-quit`). `start` opens the file with `ax`, so it never overwrites. Text is hashed with a per-capture random key (HMAC). `metadata` stores only length and digest. `detailed` adds redacted text, and drops anything that starts with `UNTRUSTED_DATA`. The `sensitive` pattern hides keys by name. `begin()` returns a finish callback that writes `completed` or `failed` with usage numbers. The trace never records Live.

**Usage ledger.** `UsageLedger` writes usage.json in the active chat folder (`store.activeRoot`). It stores only numbers, times and SHA-256 digests of session, request and message IDs. A missing value means unknown, never zero. It keeps a rolling hour of at most 4096 events, plus replay protection by digest. Writes are atomic (`atomic` from `app/history.mjs`).

**Turn timing.** `TurnTiming` holds device-local times for one main turn. It is never saved and never put in a model request. The engine creates it per turn and exposes `snapshot()` in its state. "First desktop input" is a dispatch receipt, not success.

**Profile folders.** In `app/main.mjs`: normal runs use `<appData>/Glidebridge`; `--demo` uses `Glidebridge Demo`; `--smoke` (demo, not packaged) uses a temp folder `gb-smoke-*`. The result is `userData`. Before building the profile path, `app/main.mjs` passes the OS parent through `managedRoot`: `managedRoot(appData)` on Windows for normal and demo runs, and `managedRoot(tmpdir())` for the smoke folder (every platform) and the demo key folder. `managedRoot` checks each path part with `lstat`. It rejects reparse points, UNC and device paths, `..`, odd characters, and aliases that do not resolve to the same directory. Call it only on an OS-given parent, before building our own paths. Never use it on attachment or image paths. Details: [testing-demo](testing-demo.instructions.md).

## Patterns & Conventions
- Keep the code style: terse ESM, no logging libraries. Wrap diagnostic and trace calls in `try/catch` (callers use `?.`).
- Validate every value with `Number.isSafeInteger` and a range, or a fixed list. Do not copy raw input.
- `Diagnostics` (`dirSafe`, `file`) and `RequestTrace` (`safeDir`, `safeFile`) check every folder and file with `lstat` (real directories, a regular file with `nlink` 1) before they write. `UsageLedger` writes through `atomic` (`app/history.mjs`, mode `0o600`); the usage.json checks are in `app/sessions.mjs` (`inspect`). Keep these checks when you add a writer.
- Files are mode `0o700` (folders) and `0o600` (files).

## How to add a diag stage
1. Add the name to `stages` in `app/diag.mjs`. New `code` words go in `codes`; new routes in `routes`.
2. If the stage has extra fields, write a small filter function like `checkStat` and add its spread line in `Diagnostics.record`.
3. Call `diagnostics.record({stage,...})` from the owner. Live gets its record through `host.diag` (wired in `app/engine.mjs`, used in `app/live.mjs`).
4. Add a test in `tests/diag.test.mjs`: send secrets and bad values, and check that the file holds only the allowed fields. See `tests/live-capture.test.mjs` for the `live` stage pattern.
5. If a user-visible doc lists stages, update `docs/ENGINEERING.md`.

## How to add a field to an existing diag stage
1. Extend the stage's filter function in `app/diag.mjs` (for example `checkStat` for `provider-check`; today it keeps `count`, `works` and `failed`, each 0 to 50).
2. Pass the value at the call site (`provider-check`: `case 'checkModels'` in `app/main.mjs`).
3. Add a junk-value test in `tests/diag.test.mjs`.

Diagnostics are written to diagnostics.jsonl in the profile folder (`new Diagnostics({dir:base})` in `app/main.mjs`).

## How to add a trace route
1. Add the route string to the inline list in `RequestTrace.begin` (`app/trace.mjs`). Add it to `routes` in `app/diag.mjs` too if usage rows need it.
2. The adapter must call `onTraceRequest` with a Responses-shaped payload (`model`, `input`, `tools`, `instructions`, `stream`, `reasoning`) and call the returned finish function. Examples: `app/providers/chat-completions.mjs`, `app/providers/openai-responses.mjs`, `app/providers/anthropic.mjs`. `app/providers/router.mjs` passes `route` and `traceSessionId`.
3. Slugs (`model`, tool `name`) must match the `slug` pattern, or they are dropped. Update `tests/trace.test.mjs` (privacy, caps, redirected-file tests).
4. Live routes are not traced.

## Integration Points
- Provider and Live stages: `provider-check` (counts `count`, `works`, `failed`, recorded in `app/main.mjs`), `live` (`provider` may be `openai`, `gemini` or `gpt-live`; start and end rows from `app/live.mjs`; `refused` rows with a code only from `startWidget` in `app/main.mjs` and `startLive` in `app/engine.mjs`; `liveStat` keeps the end-row debug counts `framesSent`, `bytesSent`, `levelMax`, `levelFrames`, `mutedMs` with upper bounds, `events` (at most 30 names matching `wireType`), `softErrors` (at most 10 names in `codes`) and `errorNames` (at most 10 server error names matching `wireType`) through `counts`, plus `errorName` (one name matching `wireType`, the error that ended the session); names only, never the server message), and `provider-usage` for Live (`requestKind:'live'`, recorded in `app/engine.mjs`).
- `model-download` (the opt-in Whisper large-v3-turbo download, `app/whisper-models.mjs` and the engine fallback): `phase` `start`/`done`/`failed`/`cancelled`/`deleted`/`fallback` (`downloadStat`) plus a `code` (`host`, `http`, `too-big`, `size`, `hash`, `disk`, `damaged`, ...); never a URL, path, size or hash. `voice` rows may carry `model` (`base` or `large-v3-turbo`).
- Route ids for Live (`openai-realtime-v1`, `azure-gpt-live-v1`, `gemini-live-v1`) exist in `routes` for usage rows only.
- `app/provider.mjs` and `app/providers/router.mjs` pass `trace` into the adapters. The engine records `provider-usage`, `stt`, `voice`, `voice-turn`, `desktop-capture`, `desktop-stream` and `speech-out`. `DesktopHost` logs `desktop-helper`.
- The `provider-usage` stage keeps `model` only for names in the `chatgpt-plan` catalog of `app/capabilities.json` (a date suffix is ignored). For other models the row is written without `model`.

## Build & Test
`npm test` runs every `tests/*.test.mjs` (`package.json` `scripts`). Focused: `node --test tests/diag.test.mjs tests/trace.test.mjs tests/usage.test.mjs tests/turn-timing.test.mjs tests/managed-root.test.mjs tests/live-capture.test.mjs`.

## Important Notes
- `docs/ENGINEERING.md` lists three trace routes. The code also allows `siwc-http-v1` and `offline`. Trust the code.
- The `trace` UI actions in `app/main.mjs` need confirmation to clear and refuse to start while an old file exists.
- A failure must never retry on another engine or change app behavior because of a log write.

## See Also
[Root map](../copilot-instructions.md), [model-providers](model-providers.instructions.md), [voice-speech](voice-speech.instructions.md), [live-mode](live-mode.instructions.md), [agent-loop](agent-loop.instructions.md), [renderer-ipc](renderer-ipc.instructions.md), [testing-demo](testing-demo.instructions.md), [desktop-actions](desktop-actions.instructions.md), [native-helpers](native-helpers.instructions.md), [release-packaging](release-packaging.instructions.md).

## Version Notes
Verified at commit `8c5840f`. Re-check: stage, code and route sets (`app/diag.mjs`), the trace route list (`RequestTrace.begin`), limits (`LIMIT`, `RECORDS`, `MINUTES` in `app/trace.mjs`; `LIMIT` in `app/usage.mjs`), and profile names (`app/main.mjs`, `base`).
