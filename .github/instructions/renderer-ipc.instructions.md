---
applyTo: "ui/**,app/preload.cjs,app/main.mjs,app/diagram.mjs"
---

# Renderer, Widget and IPC

## TL;DR
The one IPC route between Electron main and the renderer pages (chat, hands-free widget, hidden diagram window).
- Pages reach main only via `bridge.call`/`bridge.listen` (`gb:request`, `gb:event`).
- Main-window calls land in `request()` in `app/main.mjs`; widget calls stay in the handler's widget branch. Add no IPC channels.
- Windows are hardened. The widget has a short fixed allowlist (`fromWidget`). The DOM uses `textContent`, never `innerHTML`. Keys are write-only.
- **Open the full file when:** you add a renderer call, change a window, the widget, Preferences or the diagram window.

## Overview
- `app/main.mjs` creates the main window and, on demand, the widget and diagram windows. It owns the `ipcMain.handle('gb:request')` handler.
- `app/preload.cjs` exposes `bridge` to the pages (`contextBridge`).
- `ui/` holds the pages: chat (`ui/index.html`, `ui/ui.js`, `ui/style.css`), Device check (`ui/device.js`, `ui/device.css`), widget (`ui/widget.html`, `ui/widget.js`, `ui/widget.css`), diagram (`ui/diagram.html`, `ui/diagram.js`) and the screen-glow overlay (`ui/overlay.html`, `ui/overlay.js`, `ui/overlay.css`, preload `app/overlay-preload.cjs`).
- Out of scope, see the siblings: agent loop, providers, voice and Live.

## Where to Look
| Question / task | Start here |
|---|---|
| Add a renderer call | `app/main.mjs` (`request`) and `ui/ui.js` (`app.call`) |
| Who may call, sender check | `app/main.mjs` (`ipcMain.handle`, `fromWidget`) |
| Bridge shape | `app/preload.cjs` (`bridge`) |
| Window hardening | `app/main.mjs` (`secureWindow`) |
| Widget window and state | `app/main.mjs` (`startWidget`, `publishWidget`, `widgetState`); `ui/widget.js` |
| Busy guards | `app/main.mjs` (`providerBusy`, `checkControl`, `deviceAllowedWhileChecking`) |
| Global Stop shortcut | `app/main.mjs` (`registerStop`, `hotkeyChoices`, `defaultHotkey`) |
| Preferences, Use models for and Models & servers pages | `ui/index.html` (`settingsPanel`, `sec-roles`, `sec-models`, `modelsDialog`); `ui/ui.js` (`renderRoles`, `renderLive`, `kindPill`, `kindOf`, `renderModels`, `renderProviders`, `renderGroupRows`, `groupMenu`, `openModelsDialog`, `renderServerWizard`, `renderServerSettings`, `renderChecklist`, `renderUrlForm`, `renderModelForm`, `checkModels`, `openChecklist`) |
| MCP server page and chat-list dot | `ui/index.html` (`sec-mcp`, `tab-mcp`); `ui/ui.js` (`renderMcp`, `saveMcp`, `saveMcpPort`, `renderSessions`); `app/main.mjs` (`mcpState`, cases `mcp`, `setMcp`, `newMcpKey`, `copyMcp`) |
| Diagram drawing | `app/diagram.mjs` (`DiagramRenderer`); `ui/diagram.js` (`renderDiagram`) |
| Device check page | `ui/device.js` (`mountDeviceCheck`) |

**Search scope:** `app/main.mjs` and `ui/ui.js` are very large. Search by `case '` name or symbol, and read ranges. Do not read them whole.

## Architecture
**Call path.**
- `app/preload.cjs` (`bridge.call`) runs `ipcRenderer.invoke('gb:request',name,payload)`. A reply `{ok:false,message}` is thrown as `Error`.
- `ipcMain.handle('gb:request')` first checks whether the sender is the widget. If not, it requires the main window's `webContents`, its main frame and the exact `ui/index.html` file URL. Otherwise it returns `Unexpected caller.`
- Then it calls `request(name,payload)`. Errors become `{ok:false,message}` through `safeText`, capped at 400 characters.

**Push.** The main process calls `webContents.send('gb:event',…)`. The chat page listens with `app.listen(onEvent)`; the widget uses `window.bridge.listen`.
- Chat: the Assistant's `emit` events (`state`, `voice`, `dictation`, `delta`) plus a `device-check` event (only while the Device check page is open) and a `local-models` event (the `ModelStore` state: model ids, sizes, `state`, `received`, our own error text; never paths).
- Widget: `publishWidget` sends `{type:'state',state}` and resizes the window to fit a phrase, reply or question.

**Gates at the top of `request()`.**
- After a fatal chat-index error, or during a chat change, only `state` and `stop` are allowed.
- While a Device check is active, only `deviceAllowedWhileChecking` names are allowed (`state`, `readDeviceCheck`, `stopDeviceCheck`, `stop`). A new name needs a deliberate decision here.

**Widget allowlist.** `fromWidget` accepts `state` (returns `widgetState`), `restoreMain`, `stopHandsfree` and `answerAsk`. Anything else returns "The widget only controls Stop, Restore and its question."
- The list was widened once by owner decision (D1) for `answerAsk`. Never widen it again without an owner decision.
- The widget has no other path to main. `ui/widget.js` calls only these four names. Live mode reuses the widget unchanged (see [live-mode](live-mode.instructions.md)).

**Window hardening.**
- All three windows use `sandbox:true`, `contextIsolation:true`, `nodeIntegration:false`, `webviewTag:false`, `webSecurity:true`.
- `secureWindow` also sets content protection (Windows), removes the menu, and denies window open, navigation, `<webview>` and all permission requests and checks. Content protection follows the `allowCapture` preference (General, `setAllowCapture`, off by default): `protectWindows` applies it to the main window and the widget at start and on each change (`onAllowCapture`). The hidden diagram window is always protected (`secureWindow(w,true)`). The screen-glow overlays (`app/overlay.mjs`) are always protected too, click-through and never focused; their preload `app/overlay-preload.cjs` exposes only `glow.onMode` (main sends `gb:glow` with `off`/`listen`/`work`/`act`), they make no requests, and they are not in the widget or Device check allowlists. The **Show a blue border while Glidebridge works** box (Desktop, `#screenGlow`) calls `setScreenGlow`.
- Because permissions are denied, do not rely on `navigator.clipboard` for app data. Main writes the clipboard in two places only: `copyChatId` (Chats → **Copy chat ID**; only `store.activeId`, a different `p.id` is refused) and `copyMcp` (the MCP key or an app setup that contains it). Neither is on the widget or device-check allowlists.
- Each page has a CSP `<meta>` with `default-src 'none'`, `connect-src 'none'` and `script-src 'self'`. `ui/diagram.html` allows inline styles and `data:` images (Mermaid); the chat page does not allow inline styles.
- Keep every new page and script local. Do not loosen the CSP to fix a style or script problem.

**Diagram window.**
- `renderDiagram` (a `request` case) creates one `DiagramRenderer` on first use.
- It draws in a hidden window with no preload and `ui/diagram.html`, which loads the vendored Mermaid (`securityLevel:'strict'`).
- It returns the SVG only as a `data:image/svg+xml` URL. The chat shows it as `<img>`, so no diagram script runs there.
- Limits are in `diagramLimits`: source size, SVG size, cache size and a timeout. One drawing runs at a time. A timeout closes the window; the next drawing opens a new one. `before-quit` closes it.

**Global Stop shortcut.**
- `registerStop` registers the accelerator (only values in `hotkeyChoices`, default `defaultHotkey`; saved choice in shortcut.json).
- If registering fails, the user gets a note and the Stop button remains. The shortcut is unregistered in `will-quit`.
- The `setStopHotkey` request case changes it. Stopping behaviour is in [agent-loop](agent-loop.instructions.md).

## Patterns & Conventions
- **New renderer call:** add a `case` in `request()` and call `bridge.call('name',payload)` in `ui/ui.js` (the file uses `app.call`). Throw `Error` with our own text; do not return a thrown server message. Do not add `ipcMain` channels or expose new preload functions.
- **Validate in main.** The renderer is not trusted. Check types, lengths and state in the `case`, as `send` and `renameSession` do.
- **Busy guards.** Provider changes are refused while a task, worker, sign-in or Live runs. Server edits (`saveProvider`, `removeProvider`, `setProviderKey`, `clearProviderKey`) are refused while a list, add or Check runs (`providerBusy`). Only one list, add or Check runs at a time.
- **Check.** `stopCheck` aborts the `checkControl` of a running Check. It is not under the provider busy guards (only the gates at the top of `request()` apply). Closing Preferences calls it. Check rules and the settings data model: [model-providers](model-providers.instructions.md).
- **Dictation record bar.** The composer mic calls `microphone` with `dictate`; `dictationAdd` (returns `{added}`; the text arrives as the `dictation` event) and `dictationCancel` (only dictation, never hands-free or Live) end it. They are not in the widget allowlist. `ui/ui.js`: `dictationActive`, `renderRecordBar` (`#recordBar` in `ui/index.html`: `#recordCancel`, `canvas#recordWave` drawn by `drawWave` from `waveLevels`, `#recordStatus`, `#recordTime`, `#recordAdd`), `cancelRecording`; Esc cancels a recording first. While dictating, `#stop` and `#voicePill` stay hidden and Microphone/Hands-free/Live are disabled ("Finish the recording first (Add or Cancel)").
- **Speech-to-text.** `setSttProvider` (`whisper`, `whisper:large-v3-turbo` when downloaded and verified, or `serverId/model`) is refused while the microphone or a Device check is on.
- **On this PC models (Phase 3).** `localModels` (state), `downloadModel`, `cancelModelDownload`, `deleteModel` (refused while the microphone is on; a turbo choice goes back to `whisper`). They are not in the widget allowlist. Main owns the download and checks; the page only shows the state (`acceptLocalModels`, `loadLocalModels`, `localAction`, `renderLocalModels` in `ui/ui.js`; card `#localModels` with `#localModelList` and `#localModelStatus` at the top of Models & servers; `#sttLocalHint` on Use models for when turbo is not installed). Provider changes are refused while the microphone is on with a server speech-to-text model selected. There are no separate speech server requests any more (`sttProviders`, `saveSttProvider`, `removeSttProvider`, `setSttKey`, `clearSttKey`, `testStt` were removed in Phase 2); the choices come as `sttModels` in the `providers` reply.
- **DOM rule.** Build the DOM with `textContent`, `node(...)` helpers and `replaceChildren`. No `innerHTML`, `outerHTML` or `insertAdjacentHTML` appear in `ui/`. Tests in `tests/providers.test.mjs` check this for the Models section. Provider, model, chat and diagram data are untrusted text.
- **Write-only keys.** No request returns a key; state carries only `hasKey`. Key inputs are never prefilled. `setProviderKey` takes a key from the page. It and `clearProviderKey` return only a public view (`publicView`).
- **Preferences.** `settingsPanel` has seven tabs: General, Use models for (`sec-roles`), Models & servers (`sec-models`), Voice, Desktop, MCP server (`sec-mcp`), Privacy & diagnostics (`sec-*` sections). "Use models for" chooses the job of a model; "Models & servers" is the library. Every setting applies on change; there is no Save preferences button. Screen capture rate and Compact context at go through `saveSettings` (the `settings` request) and show "Saved."; a threshold outside 4,000–500,000 is not saved and the status says why. `keepScroll` keeps the scroll of `#settingsPages`/`#panelBody` when a list is redrawn.
- **MCP server page** (`renderMcp`, called from `controls()` and `renderPanel`): `#mcpOn`, `#mcpHost` (with `#mcpNetworkWarning` for `0.0.0.0`), `#mcpPort` (saved on change/Enter; 1024–65535, a bad value is not saved and the status says why), `#mcpMaxJobs`, `#mcpModel` (chat models that are on; first option "Same as the chat model" = `null`), `#mcpNewKey` (the in-page confirm `#mcpKeyConfirm` when a key exists), `#mcpCopyKey`, `#mcpClient` + `#mcpCopyConfig` ("Copy app setup"), status lines `#mcpStatus`, `#mcpSaveStatus`, `#mcpKeyStatus`. Requests: `mcp` (state), `setMcp` (only the given fields, checked by `changeMcpSettings`; `enabled`/`host`/`port` restart the server), `newMcpKey` (returns `{hasKey:true}`), `copyMcp` (`{what:'key'|'config', client:'claude'|'vscode'|'json'}`; main writes the clipboard). `state.mcp` is `{enabled, host, port (saved), maxJobs, defaultModel, running, url (only while running, real port), hasKey, error, jobs, busy}`: never the key. The chat list draws a `span.mcpBusy` dot (aria-label "MCP job running") for ids in `state.mcp.busy`; `busy` is in the list signature. Server side: [mcp-server](mcp-server.instructions.md).
- **Use models for page** (`renderRoles`, called from `renderPanel` and `loadProviders`; `showSection('roles')` calls `loadProviders` for `providerData.sttModels`): status chips (`#roleChips`; a warn chip for a saved speech-to-text or Live model that is off), `#roleChat` (chat models of `state.models` that are on; it calls the existing `model` request, so it also changes the current chat), Workers/Summaries info lines, `#rolesDictation` (`#sttSelect` "Speech-to-text" drawn by `renderSttSelect`: Whisper base · on this PC, Whisper large-v3-turbo · on this PC (only when installed), `providerData.sttModels` that are on (options built by `sttOption`: a name that matches `sttUnsupported`, the mirror of `STT_UNSUPPORTED`, is disabled with "(not supported yet)"; off models are never shown: a saved one that is off selects the empty choice "Choose a speech-to-text model" and `#sttStatus` says "<label> is off…" via `sttOffText`), and "Unavailable model" for a saved choice that is not offered; `#sttNote`, `#sttStatus`, `#sttServersLink` → Models & servers, `#spokenReplySettings`) and `#liveSettings` (`#liveModelSelect` "Live voice model": one select over all Live servers, option value `serverId + '\n' + model`, no Other…; only added Live models that are on; with `modelOff` or `modelMissing` (saved name that is not added) the saved model is not listed: the empty choice is selected, `#liveChoices` is hidden, `#liveModel` says it is off or not added, and a chip warns; with no items the placeholder says to add or switch on a Live model under Models & servers; `#liveTranscribe` (realtime only) lists Whisper on this PC first (`LIVE_WHISPER`, `'whisper:local'`, named by `liveWhisper()` + " · on this PC": base, or large-v3-turbo when that is the Speech-to-text choice and installed), then `transcribeModels` (the server's speech-to-text models that are on) as "model · server label" through `sttOption` (an unsupported one disabled), selects `transcribe` (main decides it), and `onchange` calls `saveLive({transcribe})`; when Whisper is used without being chosen, `#liveTranscribeHint` shows `transcribeHint` (switch on the off ones, add one, or the saved one is not available or not supported); `onchange` calls `saveLive({provider,model})`; `#liveDelegateHelp` (gpt-live only: "Tasks run with the chat model selected on the main page."; there is no Tool model choice); `#liveEcho` "Microphone during replies"; time limit). The Voice page keeps the microphone, Device check and language with a link back (`#voiceRolesLink`); the old speech server list (`#sttProvider`, `#addStt`, `#sttList`, `#sttForm`) is gone. There is no `#liveProvider`, `#modelSettings` or `#chooseModel` any more.
- **Model types in the UI:** kinds come only as `providerData.kinds` (`{serverId:{remoteId:kind}}`) in the existing `providers` replies; no new request. `kindOf` defaults to `chat` (ChatGPT and listed-only models). `kindPill` draws the badge (Chat, Live voice, Speech-to-text) in model rows and the Choose models checklist. `tts` rows are not drawn, and `checklistRows` leaves out `tts` names (`ttsName` mirrors `TTS_NAME`). Every row has the Use this model switch (`modelOn`). `checkModels` checks every saved row; `checkText.unsupported` is "No check for this type yet" and `no-format` is "This server type has no speech-to-text API". Model settings has a Type select (`#modelKind`, saved as `kind`; empty = Auto; a speech format offers only Speech-to-text) and, for speech-to-text, `#modelLanguage` (saved as `language`). The chat-only fields (images, tools, context, reply limit, thinking levels) sit in `#modelChatFields` and are hidden when the chosen or Auto type (`kindNow`) is `stt`. `sttOnly(preset)` (Deepgram): the ⋯ menu says "Add model names…", the checklist has no Get models, and the wizard saves the preset's `sttModel` before its Test. `sttFormatOf` mirrors `app/stt.mjs` for the row text. The picker skips a server whose status has `nonChat`. The settings panel is sized by the `#panel[data-view=settings]` rule in `ui/style.css`.
- **Models page.**
  - "Models first" (C+): one column. Under the Active model row, `#providerList` (`renderProviders`) has one `section.serverGroup` (`data-group`) per server, ChatGPT first. `#serverSearch` and the filter chips (`data-filter`, `modelFilters`) narrow the rows. There is no `#serverPane` and no inline form in the page.
  - Group head (`groupHead`): status dot, name, kind · key state, and a ⋯ menu (`groupMenu`: Choose models…, Check models, Stop check while it runs, Server settings…). ChatGPT has no menu and shows "from your ChatGPT plan". An empty group shows "No models yet." with Choose models (Azure: Add deployment names).
  - Model rows (`renderGroupRows`): Use this model switch, status dot, name, type badge (`kindPill`) and abilities, Check pill, ⚙ Model settings (not for ChatGPT). The switch (chat, Live voice and speech-to-text) calls `setPicker({models})` (`picker.models` = the off ids, preferences.json). It never sets `providers.json` `hidden`, so no refresh runs; main refreshes the Live choices and moves the chat off an off model.
  - The ＋ Add menu (`#addModels`, `#addModelsMenu`) has New server… (`#addProvider`) and One model by URL… (`#addByURL`). Menus use `wireMenu`: arrow keys, Home/End; Escape closes only the menu.
  - Every form is a popup in one native `<dialog id="modelsDialog">` (`openModelsDialog(kind, opener)`; kinds in `dialogKinds`: `wizard`, `settings`, `url`, `choose`, `model`). `#modelsDialogBody` holds `#providerForm`, `#urlForm`, `#modelChecklist` and `#modelForm`; only one is shown. Status text goes to `#modelsDialogStatus` while it is open (`providerMessage`). The popup is drawn only when it opens or after its own actions, never from a state push. Escape closes only the popup; focus goes back to the opener.
  - New server wizard (`renderServerWizard`): type tiles → address/key (Azure: resource name only) → "Test and continue" (save, set key, `listServerModels`) → Choose models or "Skip for now". Server settings (`renderServerSettings`): name, fixed type, address or resource, write-only key, picker tick (`setPicker({hidden})`), Advanced `<details>` (model list mode, default format, key header, remote, Use this server), Test connection, Save, two-step Remove.
  - Choose models (`renderChecklist`) sends no request until "Get models" is pressed. A tick updates only its row and the counts, and Show more appends rows and focuses the first new box: rebuilding the list removes the focused box and Chromium scrolls `.checkList` to the top. Server edits in the popup are disabled while a Check or listing runs (`syncDialogBusy`, `data-busy-lock`).
  - Model settings (`renderModelForm`): no Save/Cancel buttons. Every field applies on change (`form` `change` listener, saves chained in `saving`; `modelFormFlush` saves a typed value when the popup closes). `store` checks the numbers and the language on the page; a bad value goes back to the saved value and its message is shown. A `saveProvider` error redraws the form from `providerData`. After a save it runs `applyProviders('Saved.')`. Check model (`#modelCheck`) is the last control.
  - The picker (`renderModels`) has search, groups, a show/hide tick per group (`picker.hidden`) and a Manage link (`pendingGroup`, `focusGroup`). It leaves out models in `picker.models` (switched off), also the active one.
  - The Live voice model select lists the added Live models of every Live server (no Other…; there is no `liveModelOther`). The voice select lists the known names and ends with "Other…" and a text box (`ui/index.html` `liveVoiceOther`; `LIVE_IDS` has only the voice). The transcription row (`#liveTranscribeRow`) shows only for the `realtime` format; it has no Other… and no text box (no `liveTranscribeOther`): only Whisper on this PC (first) and the on speech-to-text models of the same server. `renderLive` runs only while Preferences is open.
  - When `#liveEntry` is disabled (and no task runs), `controls()` writes the same reason as its tooltip into `#liveHint` (in `.info`, `role="status"`, `textContent` only), so it is visible without hovering.
- **State-driven redraw.** `ui/ui.js` rebuilds a part only when its signature (a `JSON.stringify` of its inputs) changes. Add every new input to the signature. The notice key includes `state.noticeSeq`, so the same notice text shows again after Dismiss.

## Integration Points
- `app/tools.mjs`, `app/engine.mjs`: the `Assistant` behind `state`, `send`, `answerAsk`. See [agent-loop](agent-loop.instructions.md).
- Device check: `ui/device.js` calls `bridge.call` for `startMicCheck`, `checkDesktop`, `stopDeviceCheck`. See [voice-speech](voice-speech.instructions.md).
- Providers and settings: see [model-providers](model-providers.instructions.md).
- Native helpers and desktop input: [native-helpers](native-helpers.instructions.md), [desktop-actions](desktop-actions.instructions.md).
- Privacy of what leaves the PC: [telemetry-privacy](telemetry-privacy.instructions.md).

## Build & Test
- `npm test` includes `tests/diagram.test.mjs` and source-text checks in `tests/providers*.test.mjs` (no `innerHTML`). `npm run test:ui` runs the offline `--demo --smoke` renderer check driven by `tools/smoke.mjs`.
- Optional Playwright checks: `tests/ui-smoke.mjs`, `tests/ui-device-smoke.mjs`, `tests/ui-widget-smoke.mjs`. Details in [testing-demo](testing-demo.instructions.md).

## Important Notes
- `ev.senderFrame.url` must equal the local page URL. A change to page paths or loading (`loadFile`) must keep the check working.
- In the widget branch, return before the window is destroyed (`setImmediate(()=>stop())`).
- `secureWindow` is also passed to the diagram window. Do not skip it for a new window.
- `devTools` is off in the widget and diagram windows; in the main window it is on only when the app is not packaged.
- Do not show or log a key, or a server's raw error text.

## See Also
- [Root map](../copilot-instructions.md)
- [native-helpers](native-helpers.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md), [testing-demo](testing-demo.instructions.md), [desktop-actions](desktop-actions.instructions.md), [model-providers](model-providers.instructions.md), [voice-speech](voice-speech.instructions.md), [agent-loop](agent-loop.instructions.md), [live-mode](live-mode.instructions.md), [release-packaging](release-packaging.instructions.md)

## Version Notes
Verified against HEAD `8c5840f`; the MCP page, request cases and clipboard rule at the working tree on top of `4c7c07f`. Re-check: widget allowlist (`fromWidget` in `app/main.mjs`), `deviceAllowedWhileChecking`, `diagramLimits`, `hotkeyChoices`, Preferences tab list (`ui/index.html`).
