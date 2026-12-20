---
applyTo: "app/{windows,desktop-host,batch,step-stream,device-desktop}.mjs"
---

# Desktop Actions and Guards

## TL;DR
Guarded desktop capture and input: adapter, shared helper, batch checks, takeover and cursor restore.
- `app/windows.mjs` (`Windows`) is the only desktop adapter. `app/desktop-host.mjs` (`DesktopHost`) is the shared helper process.
- Static step rules live only in `app/batch.mjs` (`batchChecker`), shared by `validateBatch` and `stepFeed`; run-time rules are in `runSteps` and `Windows.act`.
- Possibly-sent input is never retried. The agent cursor is always restored.
- **Open the full file when:** you change batch rules, takeover, helper crash/fallback, cursor restore or streamed steps.

## Overview
This area turns checked model steps into Windows input. It captures frames, validates batches, runs steps, watches for user takeover and repairs the pointer. Native C# and the frame protocol belong to [native-helpers](native-helpers.instructions.md). Tool schemas and prompt rules belong to [agent-loop](agent-loop.instructions.md).

## Where to Look
| Question / task | Start here |
|---|---|
| Add or change a step rule | `app/batch.mjs` (`batchChecker`, `stepSchemas`, `batchSchema`) |
| Run a batch, results and status | `app/batch.mjs` (`runBatch`, `runSteps`) |
| Shared lock across chats | `app/desktop-lock.mjs` (`DesktopLock`), `app/windows.mjs` (`exclusive`) |
| Takeover text for the model | `app/batch.mjs` (`takeoverText`) |
| Streamed argument parsing | `app/step-stream.mjs` (`StepStream`), `app/batch.mjs` (`stepFeed`) |
| Streamed batch wiring and reconcile | `app/engine.mjs` (`streamedBatch`, `onToolDelta`, `settle`, `abandon`) |
| Capture, frames, control list | `app/windows.mjs` (`Windows.capture`, `parseFrame`, `elementList`) |
| Send input | `app/windows.mjs` (`Windows.act`, `normalize`) |
| Takeover watch | `app/windows.mjs` (`watchUser`, `userActive`, `userIdle`, `unwatchUser`) |
| Cursor swap and restore | `app/windows.mjs` (`restoreCursor`, `restoreCursorSync`) |
| Helper start, queue, crash, fallback | `app/desktop-host.mjs` (`DesktopHost`, `unverified`) |
| Never-retry rule (helper timeout or crash during input) | `app/desktop-host.mjs` (`#timeout`, `#crash`, `unverified`), `app/windows.mjs` (`nativeError`), `app/batch.mjs` (`canReobserveAbsentEffect`) |
| Desktop device check | `app/device-desktop.mjs` (`checkDesktop`) |

**Search scope:** these five files, the `runBatch`/`restoreCursor` call sites in `app/engine.mjs`, `app/main.mjs`, `app/live.mjs`, and the tests named below.

## Architecture
- **Adapter.** `Windows` takes an optional `host`. With a usable `DesktopHost` every `#desktop` call goes through it. Without one (tests, fallback) it runs one PowerShell process per request. On other platforms every desktop call throws. Only `app/main.mjs` creates the shared `DesktopHost`, and the demo has none.
- **Single operation.** `Windows` allows one desktop operation at a time (`#busy`). `DesktopHost` queues requests FIFO.
- **One mouse across chats.** Every `Windows` adapter in main (window chat, MCP background chats, the MCP `screenshot` adapter) gets the same `DesktopLock` (`app/desktop-lock.mjs`, constructor option `lock`). `Windows.exclusive(fn)` runs `fn` while this adapter owns the lock; `capture` runs inside it, and `runBatch` holds it for the whole batch (captures inside the batch re-enter). Waiters run in FIFO order; an aborted waiter leaves the queue. PowerShell does not take it. Without a lock (tests, demo) `exclusive` just runs `fn`. Details: [mcp-server](mcp-server.instructions.md).
- **Frames.** `capture` stores only metadata in `#latest`, with a nonce. `#frame` accepts an action only if the nonce matches and the frame is fresh. Otherwise it throws `frame-stale` with effect `none`. `capture` with `probe:true` never creates or replaces an action frame.
- **Batch rules.** `batchChecker` has `frame`, `header`, `step` and `end`. `validateBatch` uses `deferWait:true`, so the wait total is judged at `end()`. `stepFeed` leaves it false, so it refuses a step as soon as the total is too long.
- **Step feed.** `StepStream` reads the call arguments in pieces and emits only complete steps. `stepFeed` checks each step and queues it. On the first problem it drops the unchecked steps and `next()`/`rest()` reject.
- **Run.** `runSteps` takes an array or a `{next, rest, total}` source. It has an execution budget that does not count time spent waiting for the model. It also has two abort signals: `signal` stops at the next safe point, `hardSignal` also ends a native dispatch in progress.
- **After the steps.** A batch that sent input and has no screenshot step gets one automatic final view (`autoView`). A `failed` batch that sent input gets one passive view (400 ms, never compared) with `afterStop` ("Steps marked sent did happen…"); the engine keeps that frame usable. An `interrupted` batch (Stop, new message) gets no view. If the anchor is lost (`lostAnchor`), only `wait` steps and a final screenshot may follow. `waitForChangeMs` with a new crop or a lost anchor becomes a plain pause plus a note.
- **Stale refusal.** When a batch, or its first step, is refused with `frame-stale`/`cursor-stale`/`focus-stale` before any input, the engine (chat loop, at most 3 per turn, and `runLiveCall`) takes one capture of the same display (`staleView`). Its pixels are shared only when `sameView` holds: same display, region and front window (the window part of `foreground`).

## Patterns & Conventions
- **One rule source for checks before a step runs.** Static step rules live only in `batchChecker`, and both paths use it. Run-time rules live in `runSteps` (keyboard anchor, execution budget, lost anchor) and `Windows.act` (`pointedTarget` for keyboard steps). Both paths share them because both run through `runSteps`.
- **Keyboard input** (`type`, `key`) runs only right after a click, or a drag that starts and ends in one window, in the same batch: only other `type`/`key` steps or non-input steps (`wait`, `check`, `wait_until`) may come between (`keyboardAnchored` in `runSteps`; `Windows.act` also needs `pointedTarget`; native `ActCore` sets `anchor`). Focus may move to another control inside the anchored window (native `Check`); within one `type` step it must not move. `editableFocused` needs a plain click before it, checked by `batchChecker`.
- **Guards.** `editableFocused` is a hint: `check`/`wait_until` never stop the batch and return `value: true|false|null` with a message. The field binding (`#edit`, `VerifyEditable`) applies only after a positive check. The other guards stop the batch with "Check failed: <name> is <actual>, expected <expected>." or "Guard unknown". Native safety checks stay: the front window part of the stamp (`WindowState.Window`: id, rect, DPI, menu owner, mouse capture) must not change; the cursor may be up to `CursorSlack` (16 physical px per axis) from the anchor (`Near`); after a step `After` lets the window settle up to `SettleMs` (300 ms, same stamp on two polls). Capture-time and observation checks stay exact. There is no pixel guard.
- **Effect labels.** A step that reached Windows is reported `dispatch:'sent'` with effect `unverified`. Failed steps get `effect:'none'` for the codes in `canReobserveAbsentEffect` (`cursor-stale`, `focus-stale`, `frame-stale`, `user-active`), for non-input steps, and for steps refused before `windows.act` was called. `nativeError` copies `code` and `effect` only for these codes and for `dispatch-unverified`.
- **Never retry possibly-sent input.** In `DesktopHost`, a crash, timeout, protocol fault or close during an `act` request gives `dispatch-unverified`, effect `unverified`. Only a request never sent, or a read-only request that lost the helper, gets `fallback:true`, and then `Windows.#desktop` runs it in a one-shot process. A read-only request that times out fails without fallback. An aborted `act` kills the helper at once. A late reply to an aborted read-only request is dropped.
- **Helper fallback.** After repeated crashes inside a time window (`crashLimit`, `crashWindowMs`), or when the helper refuses to run (exit code 126, an administrator), `DesktopHost` switches to one-shot mode (`mode` is `'spawn'`).
- **Takeover (user input).** `watchUser` arms hooks for one batch and needs the helper. Without it the batch runs unwatched. A real user event makes `userActive()` true. `runSteps` then stops before the next step with status `paused-by-user` and code `user-active`, and `act` also refuses. After a pause the code waits for `USER_QUIET_MS` of idle (`userIdle`) and takes one fresh view, never compared with the old frame. Sent steps are never replayed. If the user is still busy, the next watch starts paused (`#unsettled`).
- **Agent cursor.** The first batch input sets the agent pointer. `#mark` writes the marker file before the pointer changes, so a crash is repaired at the next start. `restoreCursor` is idempotent, never waits for `#busy`, and does nothing without a set pointer or marker. `restoreCursorSync` is for quit (at most 3 seconds). `act` waits for a restore still running before it sets the pointer again. The marker is one file per profile, shared by every chat: a marker-only restore (this instance did not set the pointer) is skipped while another `Windows` instance holds the desktop lock (`DesktopLock.owner`), so one chat's Stop never resets another chat's batch.
- **Screen-glow overlays.** `app/overlay.mjs` (`ScreenGlow`, `glowMode`) draws the blue border; `Assistant.setActing(true)` runs before every batch (chat loop, `runLiveCall`, streamed `claim`) and `restoreCursor` clears it. `Windows` takes `overlays` (a function) and adds `overlayHandles()` to every desktop request; native `IsOverlay` skips only named, top-level, layered + mouse-transparent windows of `ownPid` in `OwnClips`, and `Hit`/`ValidateFieldPoint` use `PointWindow`. Never call `WindowFromPoint` directly, and never let a mode change move or resize an overlay.
- **Restore points.** `runBatch` restores the pointer inside the desktop lock when the adapter has `exclusive`. `Assistant.restoreCursor` in `app/engine.mjs` runs in a `finally` after each batch (chat loop and `runLiveCall`). It also runs in `Assistant.stop` and after a streamed batch (`settle`, if a step was taken). `app/main.mjs` runs `restoreCursor` in `boot` and `restoreCursorSync` at quit. Keep all of these when you add a new batch path.
- **Streamed steps** (`streamSteps` preference, off by default). The engine enables it only for the main chat (not a worker), with an image-capable model, when `desktop_batch` is offered (`canStream` in `app/engine.mjs`). Only the first tool call of a response may stream. Every step passes `batchChecker` before it runs. `claim()` records the call ID before step 1. After the response, the finished call must be the only call, have the same ID, pass `validateBatch` and hold exactly the streamed steps. If not, the batch stops and the model is told which steps were sent. Steps already taken are never run again. If no step was taken, `cancel` lets the normal path handle the finished call.
- **Device check.** `checkDesktop` runs only for the user's device check. It captures one tiny probe sample of at most `DESKTOP_PROBE_EDGE` pixels. It never returns native errors, window names or paths, and keeps no frame. Demo mode returns a simulated pass.

## Integration Points
- `app/engine.mjs` (`runBatch`, `stepFeed` users): chat loop, `streamedBatch`, `runLiveCall` (Live runs a batch only after the model's response is done; see [live-mode](live-mode.instructions.md)).
- `app/main.mjs`: creates `DesktopHost`, the `Windows` instances and the `cursorMarker` path (agent-cursor.json in the profile folder), routes `checkDesktop`, calls restore at boot and quit.
- `app/demo.mjs`: fake `windows` adapter with no-op restore. Do not add desktop code that bypasses the adapter. See [testing-demo](testing-demo.instructions.md).
- Diagnostics for `desktop-helper` and `desktop-stream` carry codes and counts only: see [telemetry-privacy](telemetry-privacy.instructions.md).
- Native sources and the `GBDESK01` frame protocol: [native-helpers](native-helpers.instructions.md).

## Build & Test
Run `node --test tests/windows.test.mjs tests/desktop-host.test.mjs tests/takeover.test.mjs tests/step-stream.test.mjs tests/stream-steps.test.mjs tests/device-desktop.test.mjs tests/screen-glow.test.mjs tests/desktop-lock.test.mjs`, or `npm test` for all (Node version: root map).
- `tests/desktop-host.test.mjs` also has skip-gated real-helper tests: see [testing-demo](testing-demo.instructions.md).
- Real input, real takeover and the real agent cursor have no automated test; see the root map and `docs/TESTING.md`.

## Important Notes
- A `paused-by-user` or failed batch is not a reason to resend. Tell the model what was sent.
- Do not add a fallback that resends `act` after a helper fault.
- Do not widen a crop in `runSteps`; a changed view is `not-comparable`.
- `Windows.#desktop` and `#hooks` throw when another operation is active. Do not run two desktop calls at once.

## See Also
- [Root map](../copilot-instructions.md), [native-helpers](native-helpers.instructions.md), [agent-loop](agent-loop.instructions.md), [live-mode](live-mode.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md), [testing-demo](testing-demo.instructions.md).
- `docs/ENGINEERING.md` (design notes).

## Version Notes
Checked at commit `8c5840f`; the desktop lock (`exclusive`, `runBatch` wrapper) at the working tree on top of `4c7c07f`. Re-check when these change: wait limit and execution budget (`batchChecker`, `runSteps`); `USER_QUIET_MS` (`app/windows.mjs`); crash limits (`DesktopHost` constructor); restore call sites (`app/engine.mjs`, `app/main.mjs`).
