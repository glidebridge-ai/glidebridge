---
applyTo: "app/{engine,tools,context,history,media,sessions,attachments,skills}.mjs"
---

# Agent Loop, Tools and Context

## TL;DR
How a chat turns messages into requests and checked tool calls, and stores chat data.
- `app/engine.mjs` (`Assistant`) owns the queue, turn loop, workers, questions and Stop; `app/main.mjs` (`newAssistant`) builds one per chat.
- Only finished calls that pass `decode` (`app/tools.mjs`) run; their IDs are saved before dispatch.
- Retry only before output streamed; never retry or replay possibly-sent input.
- History is append-only; keep the request prefix stable.
- **Open the full file when:** you change the turn loop, tools, prompt, retries, workers, `ask`, compaction or chat storage.

## Overview
The agent core in the Electron main process: turn control, tools and prompt rules, request context and per-chat storage. Desktop batches, providers, Live, voice and IPC belong to other files (See Also).

## Where to Look
| Question / task | Start here |
|---|---|
| Message queue, steering, starting a turn | `app/engine.mjs` (`send`, `start`) |
| One turn: request, retries, call checks, dispatch | `app/engine.mjs` (`loop`) |
| Tool schemas, tools per role, call check | `app/tools.mjs` (`toolset`, `visualTools`, `questionTools`, `decode`) |
| System prompt rules | `app/tools.mjs` (`instructions`, `modeNote`, `notForMe`, `widgetReplyChars`) |
| Workers | `app/engine.mjs` (`dispatch`, `pool`, `activeWorkers`) |
| Questions to the user | `app/engine.mjs` (`ask`, `answerAsk`, `closeAsk`, `expireAsk`) |
| Stop / cancel | `app/engine.mjs` (`stop`, `micOff`) |
| Thinking level and refusal retry | `app/engine.mjs` (`thinking`, `setReasoning`, `reasoningRefused`), `app/reasoning.mjs` (`levelFor`, `EFFORTS`) |
| Hosted web search fallback | `app/engine.mjs` (`searchRefused`, `webSearch`), `app/tools.mjs` (`shellWeb`) |
| History to request input | `app/context.mjs` (`toInput`, `untrusted`) |
| Compaction | `app/context.mjs` (`compactIfNeeded`, `tokenEstimate`, `estimateWithImages`) |
| Segments, redaction, atomic writes | `app/history.mjs` (`History`, `safeText`, `atomic`, `event`) |
| Encrypted retained images | `app/media.mjs` (`MediaStore`, `MEDIA_LIMITS`) |
| Chat index, new/switch/clear | `app/sessions.mjs` (`SessionStore`, `briefTitle`) |
| Attachments | `app/attachments.mjs` (`Attachments`) |
| Local SKILL.md | `app/skills.mjs` (`discoverSkills`, `loadSkills`); selection in `app/main.mjs` (`scanSkills`, `selectSkill`) |
| MCP jobs (send and wait from another app) | `app/engine.mjs` (`runRemote`, `answerRemote`, `waitRemote`, `endWait`, `adoptFrom`); hub in [mcp-server](mcp-server.instructions.md) |

**Search scope:** the eight files above plus `app/main.mjs` and `app/reasoning.mjs`. `app/engine.mjs` is large: search for a method name, then read only that range.

## Architecture
- **Construction:** `newAssistant` in `app/main.mjs` creates one `Assistant` for the active chat folder (`SessionStore.activeRoot`). It injects `provider`, `windows`, `voice`, `speechOut`, `speaker` (demo ones with `--demo`), `stt`, `live`, a per-chat `MediaStore`, `Attachments`, `UsageLedger`, `diagnostics`, `trace` and `emit`. Preferences come from the shared preferences.json; `persist` writes them back unless `persistPrefs` is false.
- **Several Assistants:** besides the window's Assistant, the MCP `SessionHub` can hold one background Assistant per MCP chat that is not open (`newAssistant(id,{background:true})`: `persistPrefs:false`, no window state). When the window opens such a chat, `transition` adopts the same Assistant (`adoptFrom` copies the window's saved choices and turns `persistPrefs` on; a busy chat keeps its job model and `persist` saves `windowModel` until `backToWindowModel` at turn end); one `History` never has two Assistants. Details: [mcp-server](mcp-server.instructions.md).
- **Remote turns:** `runRemote(text)` calls `send(text,{attach:false})` (a busy chat is steered; the user's draft attachments are never taken) and waits until the turn ends (`endWait` from the turn's `finally`: `done`, `stopped` or `error`) or a chat question opens (`question`). `answerRemote` answers the open question (option indexes or text). An aborted signal is `stop` for that chat. `listeners` (a `Set`) gets every `emit` event; a throwing listener never breaks the chat.
- **Queue and steering:** `send` checks the message and writes the user event, the selected skill events and the image events to history *before* it queues them. If a turn is already running, the old job is marked `steered` and its soft `control` signal is aborted. `start` then takes all queued messages, in order, into one new `loop`. Stop aborts both the `hard` and the `control` signals.
- **Turn loop (`loop`):** each turn keeps images in budget (`dropMedia`), runs `compactIfNeeded`, stores new images in the `MediaStore`, builds the input (`instructions`, a working-directory developer message, `toInput`), calls `provider.run`, then records the text and checks and dispatches the calls. It ends on text with no calls, or stops at `maxTurns` with an error.
- **Call checks:** a response may hold only a few calls. A visual tool (`visualTools`) or a question tool (`questionTools`) must be the only call in its response. Every call goes through `decode`: namespace `glidebridge`, a known tool, and arguments valid for the schema (`validSchema` from `app/batch.mjs`). A call ID that was already seen is rejected. `history.noteToolIds` saves the accepted IDs before any dispatch.
- **Tools per role (`toolset`):** workers get only `powershell`; Live gets no `history`; the main chat gets `history`, `powershell`, `models`, `worker_*`, `ask`/`ask_close`, and the desktop tools only when `model.images` is true.
- **Workers:** `dispatch` handles `models` and `worker_*`. Workers use only models that are on (Use this model, `modelOn`): `models` lists only those, `worker_create` refuses an off model ("Worker model … is switched off by the user") and `worker_send` refuses a worker whose model was switched off. Each worker has its own `History` in the chat's workers folder and runs the same `loop` with `worker` set. That means PowerShell only, thinking level `low`, no hosted search, the `delegate` prompt, and no `ask`. Running workers are capped (`maxParallel`). The result is a `worker` event in the main chat (and goes to Live as `UNTRUSTED_DATA` when Live is on). After a restart, a worker that was running shows `interrupted`.
- **Questions:** one open question per chat (`asking`). In chat mode `ask` waits for a click, a typed answer or Stop; a typed `send` becomes the answer and is not queued, and speech never answers. In hands-free mode `ask` returns `shown` at once and the widget shows it until `askOpenMs` ends. `answerAsk` checks the ID and option indexes; a widget click becomes a new hands-free message (or Live text).
- **Hands-free:** `microphone('handsfree')` needs an image-capable model and passes each phrase to `send(text,{voice:true})`; a lone stop word calls Stop. `[not-for-me]` (`notForMe`) is recorded with `ignored:true` and hidden. Only the final text can be spoken (`speakReply`).

## Patterns & Conventions
- **Prose never acts.** Only finished calls that pass `decode` run. Exception: the opt-in streamed `desktop_batch` (`streamedBatch`), owned by [desktop-actions](desktop-actions.instructions.md); the engine only reconciles it with the finished call and never reruns a handed-over step.
- **Retry rules:**
  - Thinking level: the wrapped `this.provider.run` retries once without `reasoning` after `reasoning_unsupported`, only if no text or tool delta streamed; the model joins `reasoningRefused` (memory only).
  - Web search: one retry with `webSearch:false` after `web_search_unavailable`; the model joins `searchRefused` (memory only).
  - Forbidden: no retry after a streamed batch has handed over a step (`abandon`); no replay of calls from history; no automatic resume after a restart (`A previous turn was interrupted`). A PowerShell call that is interrupted is recorded as possibly partial.
- **Thinking level per request:** `thinking(model,kind)`; the per-kind rules are in [model-providers](model-providers.instructions.md) (`levelFor`).
- **Model rules live in `instructions`.** The sections are joined, and the set changes with role and route: `modes` only in the main chat, `shellWeb` when the request has no hosted search, `liveRules` for Live, `delegate` for workers. Developer messages hold fixed text only. Nothing from the chat goes into them (`modeNote` comment).
- **Stable request prefix:** `toInput` replays closed call/output pairs in place. It never rebuilds missing calls. It adds a mode note after each hands-free message and after the first typed message that follows one, and the note depends only on the stored `origin`. Image limits drop old images in place (`History.dropMedia`) instead of summarizing. Keep new context append-only.
- **Everything that comes back is untrusted.** Tool output is wrapped as `{untrusted_result}`. Summaries, skills, attachments and screenshots are sent as `UNTRUSTED_DATA` (`untrusted`). Stored text and errors pass through `safeText`.
- **State changes go through `record`** (history append; the UI `messages` list only for the main history), `note` for notices and `push` for state. Throw `Error` with user-readable text (`requireThat`).

## Integration Points
- **Per-model settings:** `connect` fills `state.models` from `provider.models()` (`describe`, see [model-providers](model-providers.instructions.md)); the engine reads `images`, `context`, `reasoning` and `webSearchPotential`.
- **Renderer calls** reach the Assistant through `request()` in `app/main.mjs` (`send`, `answerAsk`, `settings`, `stop`, `reasoning`, skills); chat changes go through `transition` and `canChangeChat`. Details: [renderer-ipc](renderer-ipc.instructions.md).
- **Desktop calls** go through `runBatch` and `stepFeed` (`app/batch.mjs`) and through `windows.capture` and `windows.shell`. The cursor is restored after every batch and on Stop (`restoreCursor`).
- **Live** reuses `decode`, `toolset({live:true})`, `instructions(...,{live:true})` and `createObserver` (`runLiveCall`, `startLive`).

## Build & Test
- Run all tests: `npm test`. Run one file: `node --test tests/engine.test.mjs`.
- Focused: the engine, ask, prompt, reasoning, warm-search, stream-steps, takeover, history/media, sessions and skills tests, plus `tests/v02*.test.mjs`.
- Engine tests build `new Assistant({root,provider,windows,emit})` in a temporary folder with fake adapters (`demoAdapter` from `app/demo.mjs`).

## Important Notes
- **Save call IDs before you dispatch.** `noteToolIds` runs before the first effect, so a crash cannot let the same ID run again. `toolReplay` remembers the recent IDs across compaction and restarts.
- **Stop** clears the queue and records how many steering messages were dropped. It aborts the turn and all workers, turns the microphone off and closes Live and the open hands-free question. If a tool fails after an abort, a fixed "Interrupted…" result is saved for that call.
- **Compaction:** `compactIfNeeded` summarizes old events with `requestKind:'summary'`. A summary that contains tool calls or is empty is rejected. If the segment changed while the summary was being made (for example, a worker finished), it throws and history stays as it was. `History.seal` and `roll` keep the last events and up to the `keepMedia` images.
- **`History` refuses broken data.** It throws on a missing segment, a broken chain or a bad segment shape, and it never overwrites. All writes use `atomic`.
- **`MediaStore` needs real OS protection.** It refuses `safeStorage` when the backend is `basic_text`. Each chat has its own wrapped AES-GCM key. A missing key while images exist is treated as data loss, and no new key is created. Only the smoke profile uses a plaintext fake (`newAssistant`).
- **Attachments:** images stay in memory as PNG (`memoryImages`), other files are copied into the chat's attachments folder; files under the account folder are refused; `prepare(model)` commits only after the history write succeeds.
- **Skills:** sources are the workspace and home .agents/skills folders, home .config/agents/skills and the configured folders; the frontmatter `name` must equal the folder name; a selected skill is loaded once and stored once as a hidden `skill` event.
- **`SessionStore`** writes sessions/index.json atomically and records the planned move or reset (`pending`) in the index first, so it can finish the work after a crash. Chat titles come from `briefTitle`, never from a model. MCP chats: `create(label,{activate:false,titleOrigin})` with `titleOrigin` `mcp` or `mcp-auto` (named once by `nameMcp` as `mcp: …`), and `remove(id)` deletes a chat that is not open: one rename to `sessions/.removed-<id>`, then the index without the entry, then the folder (best effort); `#sweep` at start repairs a crash (an old `pending:'remove'` index is still finished).

## See Also
[Root map](../copilot-instructions.md), [desktop-actions](desktop-actions.instructions.md), [model-providers](model-providers.instructions.md), [live-mode](live-mode.instructions.md), [voice-speech](voice-speech.instructions.md), [renderer-ipc](renderer-ipc.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md) (diagnostics stages, usage), [testing-demo](testing-demo.instructions.md), [native-helpers](native-helpers.instructions.md), [release-packaging](release-packaging.instructions.md).

## Version Notes
Verified at `8c5840f`; the MCP parts (`persistPrefs`, `listeners`, `runRemote`, `adoptFrom`, `SessionStore` MCP titles and `remove`) at the working tree on top of `4c7c07f`. Re-check: `maxTurns`, `maxParallel`, `maxRequestImages`, `askOpenMs`, the queue limits in `send`, the threshold range in `settings` and the call-count cap in `loop` (`app/engine.mjs`); `MEDIA_LIMITS` (`app/media.mjs`); `replayLimit` (`app/history.mjs`); skill limits (`app/skills.mjs`).
