# Glidebridge — Project Instructions

## TL;DR
Electron desktop assistant for Windows: chat, on-device voice, guarded desktop actions, ChatGPT sign-in.
- Main process: `app/main.mjs`; renderer: `ui/`; C# helpers in `native/` compiled at runtime by `Add-Type`.
- Renderer talks to main only via `app/preload.cjs` (`gb:request`); the hands-free widget may call only Stop, Restore, `state` and `answerAsk`.
- `--demo` is offline; `--demo --smoke` is the smoke test; CI is `.github/workflows/windows.yml`.
- `vendor/siwc` is noncommercial vendored code.
- **Open the full file when:** adding IPC, tools, native helpers or tests, or touching packaging/release.

## Project Overview
Glidebridge (version and toolchain in `package.json`) is a private-preview Windows desktop assistant. The user signs in with ChatGPT through the vendored DevKit in `vendor/siwc`. The model can run PowerShell in the chat workspace, capture displays (JPEG by default, PNG on request), run ordered desktop input batches with local guards, ask the user short multiple-choice questions, and start asynchronous worker agents (PowerShell only). Speech is transcribed on the device with whisper.cpp (dictation or the hands-free widget); there is no cloud speech fallback and no runtime model download. Chats, media, usage, diagnostics and an opt-in request trace are stored per user under AppData.

Design notes: `docs/ENGINEERING.md`. User flows: `docs/WORKFLOWS.md`. Windows acceptance status: `docs/TESTING.md`, `docs/BENCHMARK.md`.

## Architecture and Entry Points
`app/main.mjs` is the Electron main entry (`package.json` `main`). It parses `--demo`/`--smoke`/`--migrated`, chooses the profile directory, creates the main window and the hands-free widget (sandboxed, `contextIsolation`, permissions denied, navigation blocked), registers the global Stop shortcut, builds an `Assistant` per chat with injected adapters, and routes every renderer call through one `request(name, payload)` switch behind `ipcMain.handle('gb:request')`, which checks the sender frame URL.

| Area | Files (`Symbol`) | Role |
| --- | --- | --- |
| IPC bridge | `app/preload.cjs` (`bridge`) | `ipcRenderer.invoke('gb:request')` → `{ok, value \| message}`; events on `gb:event` |
| Renderer | `ui/index.html`, `ui/ui.js`; widget `ui/widget.html`, `ui/widget.js` | Main chat UI; the widget (sender-checked in `app/main.mjs`) may call only `state`, `restoreMain`, `stopHandsfree` and `answerAsk` (answer to an open hands-free question); it shows the end of the reply (`widgetReplyChars`) and "Not for me" |
| Agent loop | `app/engine.mjs` (`Assistant`) | Streaming, validated tool calls, bounded turn loop, workers, steering, stop/cancel, voice modes, questions (`ask`: chat mode waits, hands-free shows it in the widget up to 60 s), `[not-for-me]` handling, provider/desktop pre-warm (`warm`), hosted web search on by default for the main chat with an in-memory refusal memory (`searchRefused`, one retry without search), thinking level (`setReasoning`, `reasoning` request; `reasoningRefused`, one retry without the level; `low` for hands-free/workers/summaries), spoken replies (`setSpokenReplies`, `openSpeech`) |
| Tools | `app/tools.mjs` (`toolset`, `decode`, `instructions`), `app/batch.mjs` (`validateBatch`, `runBatch`) | `glidebridge` tools (powershell, history, models, worker_*, `ask`/`ask_close` for the main assistant only, desktop capture with `format` and `frames`/`intervalMs`, desktop batch with an automatic final view `autoView`; capture `elements:true`) and the system prompt rules (`notForMe`, control list, `paused-by-user`) |
| Provider | `app/provider.mjs` (`createProvider`), `app/capabilities.json` | Wraps `vendor/siwc` `createChatGPT`; secrets via `safeStorage`; model capabilities; `warm()` (connection pre-warm only: one model listing per 60 s, no tokens); `describe()` adds `reasoning:{levels,default}|null` (listing → `capabilities.json` → Auto; allowlist in `app/reasoning.mjs`); no prompt cache key or retention is sent |
| Desktop | `app/windows.mjs` (`Windows`), `app/desktop-host.mjs` (`DesktopHost`), `native/Desktop.cs`, `native/Editable.cs`, `native/Elements.cs` (`GlideElements`), `native/Host.cs` (`GlideHost`), `native/Hooks.cs` (`GlideHooks`) | One resident PowerShell helper shared by all chats (`DesktopHost`, created in `app/main.mjs`, injected as `host`; frames `GBDESK01` + length-prefixed JSON; crash/timeout during input → `dispatch-unverified`, never retried); user takeover (helper only: low-level hooks armed per batch via op `hooks`, our input tagged `InputTag` "GLID", status `paused-by-user`, code `user-active`; `Windows.watchUser`/`userIdle`, `runBatch`); without it (tests, demo, fallback) one process per request and no takeover detection; `Add-Type` on the C# source; JPEG (quality 70) or PNG capture, pixel hash (`PixelHash`), capture series (`CaptureSeries`, op `series`), input, UI Automation editable check, front-window control list on `capture` `elements:true` (#10: `GlideElements` walk with a 350 ms budget, `elementList` maps to image pixels, cap 60, `risk` hint, list only in the `UNTRUSTED_DATA` snapshot text; no click-by-element), agent cursor (`AgentCursor`, `restoreCursor`, `restoreCursorSync`; marker `agent-cursor.json` in the profile folder) |
| Voice | `app/voice.mjs` (`Voice`), `app/voice-worker.mjs` (`openDecoder`), `app/speech-queue.mjs` (`SpeechQueue`), `native/Mic.cs`, `native/Decoder.cs`; spoken replies `app/speech-out.mjs` (`SpeechOut`, `spokenText`), `native/Speak.cs` (`GlideSpeak`) | Mic capture, voice detection, resident whisper decoder with CLI fallback; pinned SHA-256 checks; `speechTuning` in `preferences.json` (`handsFreeEnd`, `strategy`, `threads`, default `'auto'`: `SPEECH_TUNING`, `speechThreads`; `Decoder.cs` `Run` takes language, strategy, threads). Optional spoken hands-free replies (off by default, pref `spokenReplies`): resident SAPI child, protocol `GBTTS01`, mic gate `Voice.mute` + 300 ms tail |
| Context/history | `app/context.mjs` (`compactIfNeeded`), `app/history.mjs` (`History`, `safeText`), `app/media.mjs` (`MediaStore`) | Segments, compaction, encrypted retained images (PNG or JPEG) |
| Device check | `app/device-check.mjs` (`DeviceCheck`), `app/device-desktop.mjs` (`checkDesktop`), `ui/device.js` | Opt-in mic/screen rehearsal without sign-in, chat or provider; while active, `request()` only allows `deviceAllowedWhileChecking` calls |
| Chats & files | `app/sessions.mjs` (`SessionStore`), `app/attachments.mjs` (`Attachments`), `app/skills.mjs` (`discoverSkills`) | Chat index, attachment copies, local SKILL.md selection |
| Local telemetry | `app/diag.mjs` (`Diagnostics`), `app/trace.mjs` (`RequestTrace`), `app/usage.mjs` (`UsageLedger`), `app/turn-timing.mjs` (`TurnTiming`) | Rotated diagnostics JSONL (stages incl. `desktop-helper`, `speech-out`), opt-in request trace, usage counters, device-local turn timings (never sent to the model) |
| Demo/smoke | `app/demo.mjs` (`demoAdapter`), `tools/smoke.mjs` (`verify`) | Offline adapters; renderer smoke check driven from `app/main.mjs` |

- Profiles: AppData `Glidebridge`, `Glidebridge Demo` for `--demo`, or a temporary `gb-smoke-*` folder for smoke runs. On Windows the parent folder is checked by `app/managed-root.mjs` (`managedRoot`): local drive path, no links.
- Native sources load from the packaged resources `native` folder, or from the repo `native/` when unpacked.
- `native/Voice.cs` (`GlideVoice`) is not referenced from `app/` (appears unused).

## Build, Test, Run
Prerequisite: Node.js 24+ (`package.json` `engines`; `.nvmrc` and CI pin the exact version, CI via `tools/windows-inputs.py` (`NODE_VERSION`)). On Node 22 about 20 file/media/trace tests fail with misleading errors — check `node --version` first. Scripts are in `package.json` (`scripts`):
- `npm ci`, then `npm test` (`node --test tests/*.test.mjs`). Runs on any OS; real-speech tests in `tests/speech-real.test.mjs` skip unless `GLIDE_TEST_*` fixtures are set (see `docs/TESTING.md`).
- `npm run test:ui` — headless Electron offline smoke (`--demo --smoke`, unpacked only); add `-- --migrated` for a pre-seeded old profile.
- `npm run demo` — offline demo. `npm start` — live mode (Windows + `safeStorage`). Close the demo before opening a live profile.
- Packaging: `npm run pack:win` → `npm run setup:win` (`tools/installer.cjs`, needs makensis 3.11+ or `MAKENSIS`) → optional `python tools/release.py` (runs `tools/verify-package.cjs`, builds delivery and source ZIPs). Source ZIP only: `python tools/source-release.py`. `npm run dist:win` is the stock electron-builder NSIS alternative. No code signing.
- Whisper payload (binaries/models) is not in Git. Restore with `py -3 tools/restore-whisper.py [payload-dir]` from an installed release, or download the pinned files with `python tools/windows-inputs.py runtime <new-dir>` (writes them into `native/whisper`, git-ignored). Both verify against `native/whisper/payload-sha256.json`. Never substitute unverified assets.
- C# checks are not run by npm: compile by hand with Mono `mcs` using the command lines in the headers of `tests/windows-native.cs`, `tests/windows-editable.cs`, `tests/decoder-native.cs`, and the Step 0 element-list check `tests/windows-elements.cs` (Windows `csc`, real PC, passive). `tests/practice-form.cs` is a manual practice form (`docs/BENCHMARK.md`). `tests/ui-smoke.mjs` and `tests/ui-device-smoke.mjs` are optional Playwright/Chromium renderer checks. Python guard tests: `python -B -m unittest discover -s tests -p windows_inputs_test.py`.
- CI (`.github/workflows/windows.yml`, documented in `docs/CI.md`): PRs to `main`/`dev` run `npm test` and the Python guard tests on `windows-2022`; a push to `dev` also runs the Offline Demo smoke (fresh and `--migrated`), builds the unsigned installer and both ZIPs via `tools/release.py`, and uploads them as Actions artifacts kept 7 days (private repo, or repo variable `GLIDEBRIDGE_PUBLIC_TEST_ARTIFACTS`). A manual run (`workflow_dispatch`) or a pushed `v*` tag (must equal `package.json` `version`) does the same build, then the `release` job (only job with write access) prepares a **draft** release with the unsigned installer, both ZIPs, an SBOM, `SHA256SUMS.txt` and, on public repos, a build provenance attestation; a maintainer publishes it. Users install with `tools/install.ps1` (checks `SHA256SUMS.txt`). Build inputs (Node, Electron, NSIS, whisper) are pinned and hash-checked by `tools/windows-inputs.py`. Nothing is code-signed.
- Not covered by automated tests: real UI Automation, input routing, microphone, sign-in, install/uninstall, the real agent cursor, widget questions and side-talk handling, real user takeover, real input through the resident helper, spoken replies with speakers, speech tuning with real voices (plan in `docs/BENCHMARK.md`). `tests/desktop-host.test.mjs` has 3 real-helper tests that skip unless `GLIDE_TEST_DESKTOP_HOST=1` on Windows.

## Conventions
- Plain JavaScript, no TypeScript, no bundler. Main code is ESM `.mjs` (`"type": "module"`); `.cjs` only where CommonJS is required (`app/preload.cjs`, `tools/installer.cjs`, `tools/verify-package.cjs`). Release tooling is Python. Follow the dense style of the file you edit.
- A new renderer call needs a `case` in `request()` in `app/main.mjs` plus `bridge.call('name', payload)` in `ui/ui.js`. Errors are thrown as `Error` and returned as text (via `safeText`). Do not add IPC channels. The widget allowlist (`state`, `restoreMain`, `stopHandsfree`, `answerAsk`) was widened once by owner decision to let it answer a hands-free question; do not widen it further without an explicit owner decision.
- Safety: only completed, schema-validated tool calls run (`decode`); prose never triggers actions; Stop cancels input/microphone first; possibly dispatched input is never retried; screenshots and files are untrusted data; `ask` is for risky effects the user did not clearly request; the system cursor swapped for the agent cursor must be restored after each batch, on Stop, on quit and at start (the OS keeps it after the process exits). Model rules live in `instructions` in `app/tools.mjs` — change them deliberately.
- Side effects go through injected adapters (`provider`, `windows`, `voice`, …) so `app/demo.mjs` and tests can replace them. Keep new OS or network access behind an adapter.
- Native C# is compiled in-process by Windows PowerShell `Add-Type`; tests use `mcs -langversion:5`, so keep it C# 5 compatible (inferred). On Windows the same check works with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /langversion:5 /r:System.Drawing.dll ...` (see `docs/TESTING.md`).
- Local data stays local: diagnostics rotate, the trace is off by default, secrets use `safeStorage`.
- `vendor/siwc` is OpenAI's DevKit under a noncommercial license; modified files carry a `MODIFIED BY GLIDEBRIDGE` header. Its `.ts`/`.map` files are excluded from packaging (`package.json` `build`).

## Instruction Index
| Instruction | Covers (applyTo) | Summary | Path |
|---|---|---|---|

No scoped instructions exist yet. Add rows here when files are created under .github/instructions/.

## Related Areas
- `docs/ENGINEERING.md` — design rationale and module table; `docs/BOOTSTRAP.md` — build and payload restore; `docs/CI.md` — CI, pinned inputs, local repeat of the CI build; `docs/GUIDE.md` — user guide and upgrades.
- `native/whisper/SOURCES.md` — pinned upstream sources and checksums for the whisper payload.
- `vendor/siwc/LICENSE`, `vendor/siwc/THIRD_PARTY_NOTICES.md` — licensing that limits commercial use.
- No Git submodules.

## PR Review — Instruction Maintenance
GitHub Copilot PR reviewers: use the Instruction Index to read scoped guidance
relevant to the changed paths, respecting each repository/submodule's ownership.
When substantive changes to architecture, interfaces, workflows, build or
configuration behavior, or safety constraints make relevant instructions stale
or incomplete, report the maintenance need as a review finding/recommendation.
Identify the affected instruction and the claim or gap, with change evidence;
judge significance semantically, not by a changed-line threshold. This note does
not authorize reviewers to edit instructions and does not guarantee Copilot loads
all instruction files; follow relevant links on demand.
