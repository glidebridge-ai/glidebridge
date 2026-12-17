# How Glidebridge works

## From an instruction to a result

1. The renderer sends a message or a final local transcript to the main process. The main process owns sign-in, app permissions, archives, capture and active work. Opening Hands-free does not capture a frame. Only its first accepted instruction requests an automatic one.
2. A request carries the model, tools, prior items and selected attachments. The renderer receives an empty draft with an ID before server-sent events start. It can show the first text without waiting for the response to finish. For actions, the client waits for a **completed** tool call and validates the entire batch. It never acts on partial JSON or prose. A tool result starts another request rather than being injected into that stream.
3. A fresh view anchors ordered Windows input. One batch can include local checks and multiple actions before an optional final screenshot. A rate cap on captures is not continuous recording. See [examples](WORKFLOWS.md).
4. Steering interrupts the current request at a safe boundary. All queued instructions enter the next request in order. Stop clears queued speech and steering and cancels current work. Dispatched effects cannot be reversed. No work is replayed on restart.

The in-memory timing card tracks first model request, visible text, desktop input receipt and post-action view separately. It is not an outcome verdict, history item, provider parameter or cache key.

## What Device check does

Device check is separate from chat, accounts, media stores and desktop action anchors. It has no model or input dispatch. A click can run a bounded read-only Windows probe of the current primary display. The native helper tests a tiny region and returns only validated dimensions. That result is checked against the enumerated display in the main process. The local dialog gets only dimensions, count and check time; no image is saved or sent.

A separate user click opens the same on-device recognizer for one test sentence. Rehearsal and active work cannot run together. Stop aborts asset hashing and active native helpers; a generation fence ignores late results. Rehearsal has its own shorter timer and its transcript never becomes a chat message. Opening the panel alone touches neither device.

## Why speech can overlap safely

The x64 helper verifies the bundled payload before use and keeps the multilingual base model warm for one microphone activation. No localhost service, audio files, automatic model download or cloud speech fallback. If the resident worker cannot start, the app can use the bundled per-phrase CLI instead. A failure during a running decode stops the voice path; it does not replay the same audio through another backend.

Audio arrives in 100 ms, 16 kHz mono PCM16 frames. The detector keeps 400 ms of pre-roll and requires at least 400 ms of speech plus the local Silero check. A steady low fan can be treated as background. After 400 ms of relative quiet, an idle worker may start decoding locally. It cannot publish until 800 ms of quiet. Renewed speech invalidates that draft. If a low-energy correction remains ambiguous, Hands-free rejects it and dictation can re-decode the whole phrase for review. No detector guarantees that every word or intention is understood.

The active decoder and two additional finalized phrases can coexist. A fourth pending final ends capture with a visible notice, rather than silently losing a command or acting on a stale queue. A rejected candidate does not take precedence over another final. Stop or expiry invalidates late callbacks. This is distinct from the chat's steering queue.

## What is verified

The optional `editableFocused` check applies to a plain click. A local, read-only Windows UI Automation query checks for a visible, enabled, focused, non-password, writable Edit control under the clicked point. It does not read the field value. Its identity stays local and is rechecked before guarded keyboard input. Unknown or changed targets end the batch. Custom controls, rich editors and browser boundaries may fail this conservative check. Only batches requesting it obtain this stronger guard.

A terminal screenshot can set `delayMs` (0–2500) or sample locally with `waitForChangeMs` (100–2500). Comparisons require the original physical region and compatible masks. A single final view, not intermediate samples, goes into the next request. A changed image may reflect only the caret. A successful input dispatch is not a verified task outcome. Look for the specific result in the final view. Never retry a possibly completed input blindly.

## Questions, agent cursor and side talk

The main assistant (never a worker) has `ask` (a question, 2–6 options, optional `multi`) and `ask_close`. In chat mode `ask` waits with no timeout for a click or typed answer; Stop interrupts it. In Hands-free it returns at once with an ID, the widget shows the question for up to 60 seconds, and a click is sent as a new hands-free message (`Answer to qN …`). The model may call `ask_close`; expiry records a hidden system event. The widget may call only `state`, `restoreMain`, `stopHandsfree` and `answerAsk` (owner decision D1); the engine checks the question ID and option indexes.

While a batch acts, `GlideDesktop.AgentCursor()` replaces the system arrow, I-beam and hand cursors. The system keeps them after the process exits, so the cursor is restored after each batch, on Stop, on quit (`restoreCursorSync`) and at the next start, using the marker `agent-cursor.json` in the profile folder.

There is no local filter for side talk. The hands-free prompt tells the model the microphone hears everything; a message not meant for it gets exactly `[not-for-me]`. The event is kept with `ignored:true`, the widget shows **Not for me** and the timing outcome is `ignored`. The widget shows the end of a reply (`widgetReplyChars`, 300).

## Design and scope

| Module | Role |
| --- | --- |
| app/main.mjs, preload.cjs | Main-window and hands-free widget coordinator, compact mode, explicit IPC allowlist (the widget may call only Stop, Restore, state and its question answer) and stop shortcut. |
| app/provider.mjs, capabilities.json | Local Sign in with ChatGPT client and granted model catalog. Route limits intersect model metadata and known model defaults. Unknown models default to text and a conservative 32K estimate unless metadata says otherwise. |
| app/engine.mjs, tools.mjs | Completed namespaced tool calls only, validated arguments, bounded 24-step loop, worker lifecycle, questions (`ask`, `ask_close`), streaming and cancellation. Prose cannot trigger actions. |
| app/context.mjs, history.mjs, media.mjs | AppData segments, continuity summaries, encrypted request images, recent-turn retention and bounded lookup. |
| app/windows.mjs, native/Desktop.cs, native/Editable.cs | Windows PowerShell, in-memory C# helper, selected-monitor JPEG (PNG on request) and native crops, bounded same-scope change observation, local editable identity, focus and geometry checks, one-use 45-second frame IDs, cursor movement, clicks, drag, scroll, literal text and key chords, short capture series (one grid plus one final frame), agent cursor. |
| app/voice.mjs, app/voice-worker.mjs, app/speech-queue.mjs, native/Mic.cs, native/Decoder.cs, native/whisper | On-device Windows microphone capture, voice detection and persistent CPU Whisper over anonymous pipes with a local CLI startup fallback. |
| app/trace.mjs | Opt-in session-local request fingerprints and usage diagnostics; off by default. |
| app/demo.mjs, tests, tools/smoke.mjs | Isolated offline adapter, deterministic tests and an Electron renderer smoke test. |

The main model and workers get only tools registered for their mode. The app prompts the main model to plan in the active chat’s workspace and keep worker tasks self-contained. Each agent remembers its last 4,096 accepted action IDs across restarts/compaction to avoid replaying the same protocol IDs; existing chats can seed this record from the last eight segments. Context compaction starts near the configured estimate (4,000–500,000 tokens, default 500,000), earlier for smaller windows with an output reserve. Summaries reference previous segments. Estimates can differ from server accounting. Huge individual prompts or unusual tokenization may still need shorter input. With the same model and tools, the first developer message, retained images and closed tool pairs are stable in append-only request order within an uncondensed chat. A short developer mode note follows each hands-free message, and the first typed message after one; it is fixed text chosen from the stored message origin, so it also stays in place. Context compaction (including the local image budget), a different model or enabled tools, or selected one-turn skill instructions can shorten the shared prefix. Each image is limited to 9 MiB, up to 24 images and 48 MiB locally, and a narrower 30 MiB of image data is admitted per request. If limits are reached, the app summarizes older context where possible or explains why the input cannot be sent. Glidebridge does not prewarm the cache or set an unsupported retention override on Sign in with ChatGPT; **cache hits, free input and billing amounts are not guaranteed**.

This connection supports text, eligible model images and client-side namespaced tools. The initial frame is captured only on the first finalized instruction per explicitly enabled hands-free activation. Explicit capture or a terminal batch screenshot requires an authorized desktop task. There is no continuous capture. A batch that completes after sending input, without its own terminal screenshot, gets one automatic final view (JPEG, same crop): after an 800 ms wait for change when the anchor is intact, or a passive view after 400 ms when focus moved. It is reported as `autoView` and is not a step, so completed and unstarted counts do not change. A failed or stopped batch gets no automatic view. Captures are JPEG at a fixed quality of 70 by default; the model can ask for PNG (`format`) on `capture` or the final batch screenshot to read small text in a region. An unchanged marker means the hash of the current region's pixels matches, whatever the image format; it does not suppress the image. Full-display images can be scaled. This is not continuous video. [The Sign in with ChatGPT plan preview](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) does not support audio/video inputs or the transcription endpoint. Glidebridge adds on-device transcription rather than switching to paid API audio or hosted computer use. The model catalog and route configuration are separate from the UI, history and native tools. Only the OpenAI plan connection is offered.

### Looking for OpenAI Skydive for Windows?

Glidebridge offers an independent chat-to-desktop workflow for Windows. It is not an official port, does not access private product interfaces, and does not promise parity with a realtime voice or video system.

## Verification and license

See [worked examples](WORKFLOWS.md), [test results](TESTING.md) and [Windows benchmarks](BENCHMARK.md) for the exact checks and outstanding Windows test plan. The bundled Sign in with ChatGPT DevKit is for **noncommercial personal experimentation only**. Its license excludes business use and development with an intended or reasonably anticipated commercial application, even if free. Obtain appropriate written rights and service approval before such use or do not use this preview. No public release, commercial authorization or affiliation is implied.

The local package in `vendor/siwc` is derived from [OpenAI's Sign in with ChatGPT DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit) revision `0a36fefeb913055c8c7a1a29b63d82b96b2e841a`. Local changes are marked and covered by its [noncommercial license](../vendor/siwc/LICENSE). They add PNG and JPEG input validation, declared local function calls and results, measured usage and catalog metadata. The [third-party notices](../vendor/siwc/THIRD_PARTY_NOTICES.md) are included. Electron and Chromium notices ship with the installed runtime. The offline speech assets are pinned in the included `resources/native/whisper/SOURCES.md` and related license notices; asset hashes are also checked once before first transcription. See [whisper.cpp](https://github.com/ggml-org/whisper.cpp), [OpenAI Whisper](https://github.com/openai/whisper), and [Silero VAD](https://github.com/snakers4/silero-vad).

Technical references: [OpenAI integration example](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) · [Plan-sharing preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) · [Model catalog](https://developers.openai.com/api/docs/models).
