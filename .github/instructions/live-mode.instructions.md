---
applyTo: "app/{live,live-audio,speaker}.mjs,app/providers/{openai-realtime,gemini-live,azure-gpt-live}.mjs"
---

# Live Voice Mode

## TL;DR
A spoken session with a cloud voice model, owned by one `LiveSession` in `app/live.mjs`.
- Formats and the factory: `LIVE_FORMATS`, `createLive`; one wire adapter per format in `app/providers/`.
- Tool calls run only after `turn-done`, pass `decode`, and claim their IDs first.
- Stop closes input, speaker, socket, then the cursor; no reconnect, replay or fallback.
- **Open the full file when:** you change a Live adapter, limits, barge-in, tool handling, Stop order or where Live choices are stored.

## Overview
A Live session links the microphone (`Voice.capture`), a WebSocket to the voice model, and the playback child (`Speaker`). It uses the chat's tools except `history`. All side effects go through injected adapters (`voice`, `speaker`, `adapter.connect`, `host`), so tests and the demo use fakes.

## Where to Look
| Question / task | Start here |
|---|---|
| Session start, events, end, limits | `app/live.mjs` (`LiveSession`, `start`, `onEvent`, `onTurn`, `end`, `teardown`) |
| Which formats exist, default model and voice, voice lists | `app/live.mjs` (`LIVE_FORMATS`, `OPENAI_VOICES`, `GEMINI_VOICES`) |
| List, choose, save and check a Live server | `app/live.mjs` (`createLive`: `list`, `adapter`, `setOptions`, `check`, `test`) |
| Live system prompt | `app/live.mjs` (`liveInstructions`); the rules themselves are `instructions` in `app/tools.mjs` |
| OpenAI and Azure realtime wire | `app/providers/openai-realtime.mjs` (`createOpenAiRealtime`, `failure`, `realtimeUsage`) |
| Gemini Live wire | `app/providers/gemini-live.mjs` (`createGeminiLive`, `toDeclarations`, `geminiUsage`) |
| Azure gpt-live wire, client delegation | `app/providers/azure-gpt-live.mjs` (`createGptLive`, `conn.answer`) |
| gpt-live task run by the chat model | `app/live.mjs` (`onDelegate`, `taskText`, `finishTask`), `app/engine.mjs` (`delegateLive`, `runLiveTask`, `stopLiveTask`, `liveTaskNote`, `spokenResult`) |
| 16 to 24 kHz audio, base64 chunks | `app/live-audio.mjs` (`upsample16to24`, `upsampleState`, `toBase64Chunks`) |
| Playback child, protocol `GBPLAY01` | `app/speaker.mjs` (`Speaker`), `native/Play.cs` (`GlidePlay`) |
| Engine side: start, tool runner, Stop | `app/engine.mjs` (`startLive`, `runLiveCall`, `micOff`, `setLive`, `refreshLive`, `liveReady`) |
| IPC and factory setup | `app/main.mjs` (`startWidget`, `case 'setLive'`, `createLive`) |

**Search scope:** the files above plus `tests/live-*.test.mjs` and `tests/speaker.test.mjs`. Skip `vendor/` and `node_modules/`.

## Architecture
- **Start** (`LiveSession.start`): `speaker.open()` and `adapter.connect()` run in parallel. Then the session waits for the microphone's `onReady`. If any of these fails, it closes everything, writes one `live` diagnostics row and throws. No `ended` event is sent and nothing is retried. After a good start it records a system note, arms the time-limit timer and the idle timer, and the status becomes `listening`.
- **Path into Live:** request `microphone` with `mode:'live'` and `acknowledged:true` → `startWidget` in `app/main.mjs` → `Assistant.microphone('live')` → `startLive`. The hands-free widget is the Stop surface. A refusal before the session exists (the `refuse` helpers in `startWidget` and `startLive`) writes a `{stage:'live',phase:'refused',code}` diagnostics row: `closing`, `not-confirmed`, `widget-active`, `no-provider`, `busy`, `setup-stopped` or `not-visible`. A new refusal needs a code in `codes` in `app/diag.mjs`.
- **Wire counts:** every adapter's `connect` takes an optional `onWire(type)` and calls it (inside `try`) once per parsed server message with the type name only: `realtime` the `type`, `gpt-live` the `type`, Gemini (no type field) up to 8 top-level keys and 8 `serverContent.<key>` names. `LiveSession.countWire` keeps at most 30 names (`WIRE_TYPES`; the rest count as `other`, a bad name as `invalid`).
- **Common event set** (what every adapter emits through `onEvent`): `ready`, `speech-start`, `speech-stop`, `user-text` (with `final`), `audio` (`pcm`, optional `itemId`), `reply-text`, `tool-call`, `turn-done` (`status`, optional `usage`), `error` (`fatal`), `closed`. `speech-start` and `speech-stop` come only from `realtime`. Gemini adds `interrupted`, `tool-cancel` and `closing`. gpt-live adds `closing` and `delegate` (`id`), and never emits `tool-call`.

| Format (`LIVE_FORMATS` key) | Adapter facts |
|---|---|
| `realtime` | `session.update` with `server_vad`. Microphone audio is upsampled to 24 kHz. Audio carries `item_id`. A tool call counts only when `response.output_item.done` has status `completed`. `response.done` → `turn-done`. Errors that match `harmless` are not fatal. Keeps at most `KEEP_IMAGES` screenshots in the conversation. |
| `gemini-live` | `setup` with `START_OF_ACTIVITY_INTERRUPTS`. Audio is sent at 16 kHz with no change. `thought` parts are skipped. `toolCall` sends the whole list at once, then `turn-done`. `interrupted`, `toolCallCancellation` and `goAway` map to `interrupted`, `tool-cancel` and `closing`. Binary frames are parsed too. |
| `gpt-live` | `session.start` with `delegation:{type:'client'}` only (the config is strict: send no other fields). `session.delegation.created` with target `client` and a new id: flush the heard words, then emit `delegate`. `conn.answer(id,text,{speak})` sends `session.commentary.append` (spoken) or `session.thinking.append` (quiet) with `delegation_id`, at most 1500 chars, only for a delegated id. `sendText` is quiet context with `delegation_id:null`. `response.event` is ignored. There is no end-of-reply event, so a synthetic `turn-done` follows `quietMs` of silence. `close` sends `session.close` first. |

## Patterns & Conventions
- **Tool calls** (`onTurn`): calls collect in `pending` and run only at `turn-done`. Calls are refused (with "Not run: …", and the model is not asked to answer) in these cases: the response was not `completed`; it holds too many calls; a desktop or question call is mixed with other calls (`visualTools`, `questionTools`); a call fails `host.decode`; a call ID repeats or is not valid. IDs are added to `host.seen` and `host.claim` before anything runs, also for refused calls. The calls then run one after another through `host.run` → `runLiveCall` (desktop batches use `runBatch`, see [desktop-actions](desktop-actions.instructions.md)). Results go back as `{untrusted_result}` through `sendToolResults`. For `decode` and the toolset see [agent-loop](agent-loop.instructions.md).
- **Limits** (one home for these numbers; constants at the top of `app/live.mjs`):

| Limit | Value | Symbol |
|---|---|---|
| Time limit | 5, 10 (default) or 15 min | `LIVE_LIMITS`, `limitMs` |
| Idle end | 120 s with no speech, reply or tool work | `idleMs` |
| Calls per response | 6 | `MAX_CALLS` |
| Steps per spoken request (reset by each final user transcript, from the server or from Whisper on this PC) | 24 | `MAX_STEPS` |
| Reply wait for a phrase Whisper on this PC is still writing | 3 s | `WORDS_WAIT` |
| Tool output / reply text kept / earlier chat in prompt | 32,000 / 8,000 / 4,000 chars | `MAX_OUTPUT`, `MAX_REPLY`, `CONTEXT_CHARS` |
| Speaker queue | 60 s of audio, else `queue-full` ends the session | `Speaker` `maxBufferMs` |
| Socket setup | 15 s | `setupTimeout` in each adapter |

- **Step limit:** the first time a request goes over `MAX_STEPS`, the calls are refused and `overLimit` is set. If more calls come before the next final user transcript, the session ends with reason `limit` and code `step-limit`, and the engine shows its own note.
- **Barge-in** (`bargeIn`) runs on `speech-start` or `interrupted`, and only while sound plays, a reply streams or a tool runs. It aborts the running call through the soft signal, remembers the cut `itemId` in `cut` (later audio for that item is dropped), calls `speaker.clear()`, then `conn.truncate` with the heard position. Results of a soft-aborted call are sent with `respond:false`.
- **Barge-in limitation** (from code): `truncate()` is empty on Gemini and gpt-live (no item IDs or playback position). On Gemini a barge-in (`interrupted`) stops local sound and the running call, but Gemini goes on by itself after a `toolResponse`. gpt-live emits no `speech-start` or `interrupted`, so `bargeIn` never runs there; a correction is a new delegation instead.
- **Echo mode** (UI label "Microphone during replies": `speakers` = "Muted while it speaks (speakers)", `headset` = "Always open (headset)"): with `speakers`, every audio chunk mutes the microphone, and `onSpeakerIdle` unmutes. With `headset`, nothing is muted. All mute calls go through `muteMic(on)`, which also adds the muted time to `wire.mutedMs` for the end row; call `voice.mute` only through it.
- **Errors:** adapters map server errors to their own `ProviderError` text (`failure`). A server message is never passed on. A key goes only in the upgrade header (`keyHeaders` in `app/providers/common.mjs`): Bearer for OpenAI, `api-key` for Azure realtime and gpt-live, `x-goog-api-key` for Gemini.

## Integration Points
- **Where choices are stored:** the provider ID, `echo` and `limitMin` are in preferences as `livePrefs`, written by `Assistant.setLive`. Model, voice and `transcribe` are in the server's `options.live`, written by `createLive().setOptions` → `settings.save` (`Assistant.setLive` passes all three; any other key, such as an old `backend`, is ignored, and `validateLive` drops it on save and load). `setOptions` refuses a model that is not an added Live model of that server (`liveModels`: added, non-hidden entries with a Live format of the preset; Gemini's preset `live` default counts as added because Gemini has no model rows). `usable` needs a key and at least one such model, so a server with only a key is not a Live choice. The UI sets provider and model together from one "Live voice model" select under Preferences → Use models for. It accepts `transcribe` only for the `realtime` format, and only `LIVE_WHISPER` (`'whisper:local'`, "Whisper on this PC") or a speech-to-text model of the same server (`sttOf`: non-hidden, `modelKind` `stt`). `view` spreads `transcription(c,isOff)` for realtime only: `transcribe` is the saved value if it is `LIVE_WHISPER` or an on, supported `sttOf` model; with none saved, the first on, supported one, else `LIVE_WHISPER`; a saved model that is off, removed, not `stt` or not supported gives `LIVE_WHISPER` (never another server model). Not supported = the name matches `STT_UNSUPPORTED` (`/^MAI-Transcribe/i`, `app/providers/formats.mjs`): it is listed but never used, not even as the first one, and `setOptions` refuses it. It also returns `transcribeChosen` (the saved value), `transcribeModels` (the on ones; the UI lists Whisper first, then these) and `transcribeOffModels` (for the hint); `Assistant.refreshLive` passes all four. There are no fixed names and no Other…. A server model is sent as `audio.input.transcription.model` in `session.update`. With `LIVE_WHISPER`, `startLive` passes no `transcribe` (nothing is sent for it) and passes `words` `{culture: voiceLanguage, model}` (turbo path promise when Speech-to-text is turbo and it is installed, else `null` = base); `LiveSession.start` hands it to `Voice.capture`, which feeds the same frames after the mute gate to `Voice.liveWords` (see [voice-speech](voice-speech.instructions.md)). gpt-live and Gemini write the words on the server and have no transcription choice. A format change drops the saved voice and `transcribe` unless the same request sets them. The model is chosen by `resolve`: the chosen name if it is in `liveModels`, else the first of `liveModels`. A chosen name that is not there (typed under the old Other…, or removed) is `missing`: `view` sets `modelMissing` (passed through `Assistant.refreshLive`), the UI selects an empty choice with a warning, and `startLive` and `connect` refuse it (no switch to another model). OpenAI has no preset default Live model any more.
- **Guards:** `Assistant.setLive` needs the microphone off and no running Live session. The `setLive` case in `app/main.mjs` is refused while a list or Check runs (`providerBusy`), but only when the request changes `model`, `voice` or `transcribe`. Provider-changing requests are refused while `assistant.live` is set.
- **Check:** `createLive().check` → the adapter's `check` → `liveCheck` in `app/providers/common.mjs`. It opens a session with no tools and no audio, closes it at once, and gives the code `works`, `auth`, `rate-limit` or `error`. The router calls it for formats that have no chat adapter. A Live-only server's `test` is a model list call. For Check rules see [model-providers](model-providers.instructions.md).
- **gpt-live tasks (client delegation):** `startLive` uses `liveInstructions({delegate:true})` (`instructions(false,{live:'delegate'})`: no tools, delegate every task, never claim a result early). On `delegate`, `LiveSession.onDelegate` builds the task (`taskText`: the user lines since the last delegation, else the last user line), sets `working` and status `acting` (the widget has no other "working" label; `onTurn` does not set `listening` while `working`) and calls `host.delegate` → `Assistant.delegateLive`. The engine runs one `loop` with the selected chat model (`liveTask:true` adds `liveTaskNote`; no new user line; `this.main` is that job) and resolves the spoken result (`spokenResult`); `finishTask` sends it with `conn.answer`. A newer delegation hard-aborts the running task (`replaced`) and the old result goes back only as quiet context. `stopLiveTask` runs from `micOff` (Stop, microphone off) and the `ended` hook. No chat model, or an off one, answers at once with a short reason.
- **Demo:** `app/main.mjs` builds a separate factory with `DemoRealtimeSocket`, the `demoLive` server in its own settings files (one added Live model row, `gpt-realtime-2.1`, because only added Live models are used, plus the speech-to-text rows `gpt-4o-mini-transcribe` and `gpt-4o-transcribe` as transcription choices), and `offline:true` (no host shown). `DemoRealtimeSocket` sends the heard phrase only when `session.update` asks for a transcription; with Whisper on this PC the demo `capture` writes it 500 ms after the first frame. See [testing-demo](testing-demo.instructions.md).
- **Records:** user and assistant text is saved with `origin:'live'`; a user line from Whisper on this PC also has `via:'whisper'` (`onWords`; `app/context.mjs` labels it as written on this PC). Order: Whisper writes a phrase after the user stops, so while `wordsBusy` a completed reply (and its tool calls) waits in `onTurn` (`wordsWritten`, at most `WORDS_WAIT`); an interrupted reply does not wait; `end` writes a held reply before the end note. A Whisper failure (`onWordsFailure`) calls `host.wordsFailed` once; the engine shows "Whisper could not write your words: <reason> Live goes on, but your words are not written in the chat." and Live goes on. Usage goes to the usage ledger (`usageLedger.record`) and to a `provider-usage` diagnostics row with `requestKind:'live'`. `diagEnd` writes counts and codes only, plus `wireStats()`: `framesSent`, `bytesSent`, `levelMax`, `levelFrames`, `mutedMs`, `events` (type name → count), `softErrors` (non-fatal `error` codes through `CODES`, at most 10), `errorNames` (server error code/type names, fatal or not, plus the `errorName` of a failed `turn-done`; counted by `countName`, at most 10 names) and `errorName` (the name of the fatal error that ended the session, first one only). Adapters set the name only through `errorName()` in `app/providers/common.mjs` (`error` event field `name`, `turn-done` field `errorName`); never put the server message there. See [telemetry-privacy](telemetry-privacy.instructions.md).

## Build & Test
- Offline unit tests (fake socket and speaker) run inside `npm test`: `tests/live-*.test.mjs` and `tests/speaker.test.mjs`.
- `npm run test:ui` covers the Live disclosure, widget, transcript and Stop in the offline demo.
- `native/Play.cs` gets a compile-only check (header of `tests/windows-play.cs`). See [native-helpers](native-helpers.instructions.md).
- Nothing that needs a real key or real audio is tested. The open points are L1–L18 and U1–U7 in `docs/BENCHMARK.md` (for example model IDs and voices, the gpt-live header and quiet time, Electron `WebSocket` headers, and `waveOut` timing).

## Important Notes
- **Stop order:** `end` → `teardown` aborts the hard and soft signals and the microphone, unmutes, closes the speaker, closes the socket with code 1000, then restores the cursor, then writes diagnostics and the end note. `end` is idempotent. `Assistant.micOff` calls `end('stopped')`.
- **No reconnect, replay or fallback:** a lost socket is reported once as `closed` and the session ends `dropped`. A failed start shows an error and no other engine is tried.
- **Do not let the model's own speech create a turn:** only `user-text` with `final:true` (or a phrase from Whisper on this PC, which never hears muted frames) is recorded, and it resets `steps`.
- `Speaker.clear()` kills the child if it does not answer within `cancelTimeout`. `write` throws `queue-full` or `helper`, and the session ends with that code.

## See Also
[Root map](../copilot-instructions.md) · [voice-speech](voice-speech.instructions.md) · [native-helpers](native-helpers.instructions.md) · [agent-loop](agent-loop.instructions.md) · [desktop-actions](desktop-actions.instructions.md) · [model-providers](model-providers.instructions.md) · [renderer-ipc](renderer-ipc.instructions.md) · [telemetry-privacy](telemetry-privacy.instructions.md) · [testing-demo](testing-demo.instructions.md) · [release-packaging](release-packaging.instructions.md)

## Version Notes
Verified at `8c5840f`. Re-check: the limit constants and `LIVE_LIMITS` (`app/live.mjs`), `LIVE_FORMATS` defaults, `quietMs`, `heardMs` and `closeWait` (`createGptLive`), `KEEP_IMAGES` (`app/providers/openai-realtime.mjs`), `maxBufferMs` and `cancelTimeout` (`Speaker`), the `setLive` guard (`app/main.mjs`).
