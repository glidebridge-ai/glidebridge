---
applyTo: "app/{diag,trace,usage,turn-timing,managed-root}.mjs"
---

# Diagnostics, Trace and Local Data

## TL;DR
Local-only records: diagnostics, the opt-in request trace, the usage ledger, turn timing and profile folders.
- Diagnostics and usage rows keep only allowlisted counts, times and codes: never text, audio, keys, addresses or paths. The opt-in request trace (one On/Off switch) also keeps redacted chat text and tool arguments.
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
| Opt-in request trace | `app/trace.mjs` (`RequestTrace`, `kinds`, `sensitive`, `chatId`) |
| Trace switch, clear, show from the UI | `app/main.mjs` (`traceSet`, `traceClear`, `traceOpen`); preference `requestTrace` in `app/engine.mjs` (`setRequestTrace`) |
| Token ledger | `app/usage.mjs` (`UsageLedger`, `usageFieldStatus`) |
| Per-turn timing | `app/turn-timing.mjs` (`TurnTiming`) |
| Profile folder and safe roots | `app/main.mjs` (`base`, `smoke`, `demo`), `app/managed-root.mjs` (`managedRoot`) |

**Search scope:** these five files, `app/main.mjs`, and `record(` / `diagnostics` / `trace` call sites in `app/engine.mjs`, `app/live.mjs`, `app/provider.mjs`, `app/providers/`.

## Architecture
**Diagnostics.** When the main window is created, `app/main.mjs` creates `new Diagnostics({dir:base})` and records `app-start`. Callers use `diagnostics.record({stage,...})`. One JSON line per call is appended to diagnostics.jsonl. When the next line would pass `maxBytes` (default 128 KB, allowed range 180 B to 1 MB), the file is renamed to diagnostics.previous.jsonl. Only two files exist. Every line has `at` and `stage`. An unknown stage is written as `unknown`. Only allowlisted `code`, `retryable`, `status` (100–599) and per-stage fields are kept. Values are range-checked integers or fixed word sets. `record` ignores every error.

**Request trace.** `RequestTrace` is one On/Off switch, off by default. The preference `requestTrace` (exactly `true`, stored only when on) is read by the engine; main applies it at start (`trace.set(assistant.state.requestTrace)` after `protectWindows()`) and on the `traceSet` request. On records every chat with no timer and no event cap, also after a restart; a renderer crash does not change it. Every `request` row has `chat` (the session UUID from `begin(...,{sessionId})`, as copied by **Copy chat ID**) and a monotonic `call`; `completed`/`failed` rows pair by `call` and are not written while Off. The file is request-trace.jsonl in the request-trace folder under the profile (no move from the old temporary-trace folder). At `LIMIT` (512 KB) it is renamed to request-trace.previous.jsonl (the old previous file is deleted), like diagnostics. Nothing deletes the files except `clear()` (Clear trace, confirmed), which deletes both; Off, chat changes, start and quit keep them. `write()` checks the folder and file with `safeDir`/`safeFile`, creates a new file with `ax` (mode `0o600`), and refuses an existing file whose `fstat` dev/ino differs from `lstat`; it never throws (`writeFailed` in the status). Text is hashed with one random HMAC key per app run (memory only); each row has a short random `period` (never the key) and a `trace-start` row is written when recording starts, so digests compare only within one period. `prefix` keeps one baseline per chat (`previous` Map). Text is redacted (`text`, `redactArgs`, `sensitive`), and anything that starts with `UNTRUSTED_DATA` is dropped. The trace never records Live.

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
3. Slugs (`model`, tool `name`) must match the `slug` pattern, or they are dropped. Update `tests/trace.test.mjs` (redaction, rolling, redirected-file tests).
4. Live routes are not traced.

## Integration Points
- Provider and Live stages: `provider-check` (counts `count`, `works`, `failed`, recorded in `app/main.mjs`), `live` (`provider` may be `openai`, `gemini` or `gpt-live`; start and end rows from `app/live.mjs`; `refused` rows with a code only from `startWidget` in `app/main.mjs` and `startLive` in `app/engine.mjs`; `liveStat` keeps the end-row debug counts `framesSent`, `bytesSent`, `levelMax`, `levelFrames`, `mutedMs` with upper bounds, `events` (at most 30 names matching `wireType`), `softErrors` (at most 10 names in `codes`) and `errorNames` (at most 10 server error names matching `wireType`) through `counts`, plus `errorName` (one name matching `wireType`, the error that ended the session); names only, never the server message), and `provider-usage` for Live (`requestKind:'live'`, recorded in `app/engine.mjs`).
- `model-download` (the opt-in Whisper large-v3-turbo download, `app/whisper-models.mjs` and the engine fallback): `phase` `start`/`done`/`failed`/`cancelled`/`deleted`/`fallback` (`downloadStat`) plus a `code` (`host`, `http`, `too-big`, `size`, `hash`, `disk`, `damaged`, ...); never a URL, path, size or hash. `voice` rows may carry `model` (`base` or `large-v3-turbo`).
- `mcp` (the MCP server, `app/mcp-server.mjs` `log` and `app/mcp-tools.mjs` `record`, wired in `restartMcp` in `app/main.mjs`): `mcpStat` keeps only fixed words from `mcpWords`: `phase` (`start`, `stop`, `failed`, `denied`, `call`, `cancel`), `reason` (`path`, `origin`, `auth`, `method`, `size`, `json`, `error`), `tool` (the `MCP_TOOLS` names) and `result` (`ok`, `done`, `question`, `stopped`, `error`, `running`, `idle`). Never a key, address, session id, text or path.
- MCP local data: settings in `<profile>/mcp.json` (no secret), the key sealed with `safeStorage` in `<profile>/account/mcp-key.json` (the demo uses a temporary folder under `managedRoot(tmpdir())`, deleted on quit), and an optional per-chat model in `sessions/<id>/mcp.json`. See [mcp-server](mcp-server.instructions.md).
- Route ids for Live (`openai-realtime-v1`, `azure-gpt-live-v1`, `gemini-live-v1`) exist in `routes` for usage rows only.
- `app/provider.mjs` and `app/providers/router.mjs` pass `trace` into the adapters. The engine records `provider-usage`, `stt`, `voice`, `voice-turn`, `desktop-capture`, `desktop-stream` and `speech-out`. `DesktopHost` logs `desktop-helper`.
- The `provider-usage` stage keeps `model` only for names in the `chatgpt-plan` catalog of `app/capabilities.json` (a date suffix is ignored). For other models the row is written without `model`.

## Build & Test
`npm test` runs every `tests/*.test.mjs` (`package.json` `scripts`). Focused: `node --test tests/diag.test.mjs tests/trace.test.mjs tests/usage.test.mjs tests/turn-timing.test.mjs tests/managed-root.test.mjs tests/live-capture.test.mjs`.

## Important Notes
- `docs/ENGINEERING.md` lists three trace routes. The code also allows `siwc-http-v1` and `offline`. Trust the code.
- The `trace` UI actions in `app/main.mjs` need confirmation to clear (`traceClear` with `confirmed:true`). They are not on the widget or device-check allowlists.
- A failure must never retry on another engine or change app behavior because of a log write.

## See Also
[Root map](../copilot-instructions.md), [model-providers](model-providers.instructions.md), [voice-speech](voice-speech.instructions.md), [live-mode](live-mode.instructions.md), [agent-loop](agent-loop.instructions.md), [renderer-ipc](renderer-ipc.instructions.md), [testing-demo](testing-demo.instructions.md), [desktop-actions](desktop-actions.instructions.md), [native-helpers](native-helpers.instructions.md), [release-packaging](release-packaging.instructions.md).

## Version Notes
Verified at commit `8c5840f`; the `mcp` stage and MCP files at the working tree on top of `4c7c07f`. Re-check: stage, code and route sets (`app/diag.mjs`), the trace route list (`RequestTrace.begin`), limits (`LIMIT` in `app/trace.mjs`; `LIMIT` in `app/usage.mjs`), and profile names (`app/main.mjs`, `base`).
