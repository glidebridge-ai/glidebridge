---
name: add-renderer-request
description: >
  Use when: the UI needs a new main-process action or setting - new IPC call, new request case, new setting toggle, new Preferences control.
  Produces: a guarded request() case in app/main.mjs, the bridge call in ui/ui.js, a persisted preference, demo support, a smoke check and tests - with no new IPC channel, an unchanged widget allowlist and textContent-only DOM.
---

# Add a Renderer Request

## Goal
Add one renderer-to-main action (or one setting) the safe way. The route is always the one channel `gb:request`.

## Inputs
- The action name, its payload, and whether it changes a saved setting.
- Read first:
  - [renderer-ipc](../../instructions/renderer-ipc.instructions.md) (call path, gates, widget allowlist, DOM rule)
  - [testing-demo](../../instructions/testing-demo.instructions.md) (demo adapters, smoke)
  - [agent-loop](../../instructions/agent-loop.instructions.md) if the action calls the `Assistant`
  - [telemetry-privacy](../../instructions/telemetry-privacy.instructions.md) if the action records diagnostics
  - Root map: [copilot-instructions](../../copilot-instructions.md)
- Model example: the `setSpokenReplies` toggle. See `request` in `app/main.mjs`, `setSpokenReplies` in `app/engine.mjs`, and the `spokenReplies` control in `ui/ui.js` and `ui/index.html`. It has no smoke step; its test is `tests/speech-out.test.mjs`.

## Workflow
1. Find a similar case. Search `case '` in `app/main.mjs` (`request`). Do not read the whole file.
2. Add a `case` in `request()` in `app/main.mjs`.
   - Check the type, length and state of the payload in the case. The renderer is not trusted.
   - Throw `Error` with our own text. Never pass a server message to the page.
   - If the action changes provider or server data, follow the busy guards (`providerBusy`, the "Stop the current task" check). If it changes a speech server, follow the microphone and Device-check refusal.
   - Do not add a name to `deviceAllowedWhileChecking` unless the user decided so.
3. Put the logic and the saved value in the owner object (usually a method on `Assistant` in `app/engine.mjs`). A saved setting needs two places in `app/engine.mjs`: read it in the constructor (as `this.state.spokenReplies=pref.spokenReplies===true`), and add it to the fixed field list of the `atomic(this.settingsPath,{...})` call in `persist()`. A field missing from that list is dropped at the next save. Store it only when it differs from the default, as `spokenReplies` does. Add the value to the state snapshot, so the page can show it.
4. In `ui/ui.js`, call it with the `call(name, payload, onSuccess)` helper. It wraps `app.call` (`window.bridge`), tracks `pending` and shows errors. Do not use `ipcRenderer`, and do not add a function to `app/preload.cjs`.
5. For a Preferences control, add the element in `ui/index.html` (`settingsPanel`, the right `sec-*` tab). Wire it in `ui/ui.js`. On failure, reset the control to the saved state. Disable it while its name is in `pending`. Add every new input to the matching redraw signature.
6. Build the DOM with `textContent`, `node(...)` and `replaceChildren`. Never use `innerHTML`, `outerHTML` or `insertAdjacentHTML`. Keep the page CSP unchanged.
7. Do not touch `fromWidget` in `app/main.mjs`. The widget allowlist (see renderer-ipc) stays unchanged; widening it needs an owner decision.
8. Demo: make sure `--demo` works with the new action. Use the existing demo adapters in `app/demo.mjs` (`demoAdapter`). Add a scripted reply or fake only if the action reaches a provider, windows, voice or speaker. Keep the demo text honest ("simulated").
9. Smoke: add a smoke step in `tools/smoke.mjs` (`verify`) when the control is part of a flow the smoke already drives (click, wait with `until`, assert state, read the saved preferences.json; keep it offline). Otherwise a unit test is enough (the `setSpokenReplies` example has only `tests/speech-out.test.mjs`).
10. Tests: add or extend a `tests/*.test.mjs` file with fakes. Test bad payloads (wrong type, too long) and the saved value. See `tests/speech-out.test.mjs` for a toggle test.
11. Validate with the `validate-change` skill (focused test, `npm test`, `npm run test:ui`, `npm run test:ui -- --migrated`).

## Outputs
- Edited: `app/main.mjs`, `ui/ui.js`, usually `ui/index.html` and `app/engine.mjs`, `app/demo.mjs` and `tools/smoke.mjs` when needed, and a test file.
- A short summary with the validation table.

## Quality Criteria
- [ ] No new `ipcMain` channel and no new preload function.
- [ ] Payload validated in main; errors use our own text.
- [ ] Busy and sender guards are respected; the widget allowlist is unchanged.
- [ ] No `innerHTML` in `ui/`; no key or secret is returned or logged.
- [ ] The setting survives a restart and the demo and smoke runs pass.

## Notes
- `app/main.mjs` and `ui/ui.js` are very large. Search by symbol and read ranges.
- A new diagnostics stage needs an allowlist change in `app/diag.mjs`; steps in [telemetry-privacy](../../instructions/telemetry-privacy.instructions.md) ("How to add a diag stage").
