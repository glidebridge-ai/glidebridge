# Glidebridge — Project Instructions

## TL;DR
Electron desktop assistant for Windows: chat, on-device voice, Live voice mode, guarded desktop actions, ChatGPT sign-in and other model servers, plus an optional MCP server for other AI apps.
- Main process: `app/main.mjs`; renderer: `ui/`; C# helpers in `native/` compiled at run time by `Add-Type`.
- Renderer talks to main only via `app/preload.cjs` (`gb:request`).
- `--demo` is offline; `--demo --smoke` is the smoke test; CI is `.github/workflows/windows.yml`.
- `vendor/siwc` is noncommercial vendored code.
- **Open the full file when:** you need the area map, the build commands or the Instruction Index.

## Project Overview
Glidebridge (version and toolchain in `package.json`) is a private-preview Windows desktop assistant. The user signs in with ChatGPT through the vendored DevKit in `vendor/siwc`, or adds other model servers (OpenAI, Anthropic, Azure, Chat Completions and compatible gateways) in Preferences → Models & servers (the library; every model has a type `chat`/`live`/`stt` from `modelKind` in `app/providers/formats.mjs` (`tts` models cannot be saved), only chat models reach the picker and workers, and a model switched off with its row switch — **Use this model**, `picker.models` — is used nowhere), and chooses which model does which job in Preferences → Use models for. The model can run PowerShell in the chat workspace, capture displays, run ordered desktop input batches with local guards, and start asynchronous worker agents (PowerShell only). Speech is transcribed on the device with whisper.cpp (bundled base model, or the optional Whisper large-v3-turbo that the user downloads in Models & servers → On this PC; the only runtime model download, SHA-256 pinned in `app/whisper-models.mjs`) unless the user picks a speech-to-text (`stt`) model on a model server; Live mode talks to a realtime model. An optional MCP server (off by default, Preferences → MCP server) lets other AI apps give jobs to Glidebridge; each job runs as a normal chat named `mcp: …`. Chats, media, usage, diagnostics and an opt-in request trace are stored per user under AppData.

Design notes: `docs/ENGINEERING.md`. User flows: `docs/WORKFLOWS.md`. User guide: `docs/GUIDE.md`. Windows acceptance status: `docs/TESTING.md`, `docs/BENCHMARK.md`.

## Architecture and Entry Points
`app/main.mjs` is the Electron main entry (`package.json` `main`). It parses `--demo`/`--smoke`/`--migrated`, chooses the profile folder, creates the windows, builds an `Assistant` per chat with injected adapters, and routes every renderer call through one `request(name, payload)` switch behind `ipcMain.handle('gb:request')`.

| Area | Start here (`Symbol`) | Scoped guide |
| --- | --- | --- |
| Renderer, widget, IPC, settings pages | `app/main.mjs` (`request`), `app/preload.cjs` (`bridge`), `ui/ui.js` | [renderer-ipc](instructions/renderer-ipc.instructions.md) |
| Agent loop, tools, context, chats | `app/engine.mjs` (`Assistant`), `app/tools.mjs` (`decode`, `instructions`) | [agent-loop](instructions/agent-loop.instructions.md) |
| Model servers, routing, settings | `app/provider.mjs` (`createProvider`), `app/providers/` | [model-providers](instructions/model-providers.instructions.md) |
| Desktop capture and input | `app/windows.mjs` (`Windows`), `app/batch.mjs` (`runBatch`) | [desktop-actions](instructions/desktop-actions.instructions.md) |
| Voice, speech-to-text models, On this PC models, spoken replies | `app/voice.mjs` (`Voice`), `app/stt.mjs`, `app/whisper-models.mjs` (`ModelStore`), `app/speech-out.mjs` | [voice-speech](instructions/voice-speech.instructions.md) |
| Live voice mode | `app/live.mjs` (`LiveSession`) | [live-mode](instructions/live-mode.instructions.md) |
| MCP server, MCP sessions, shared desktop lock | `app/mcp-server.mjs` (`McpHttp`), `app/mcp-sessions.mjs` (`SessionHub`), `app/mcp-tools.mjs` (`mcpTools`), `app/desktop-lock.mjs` (`DesktopLock`) | [mcp-server](instructions/mcp-server.instructions.md) |
| Native C# helpers | `native/*.cs` | [native-helpers](instructions/native-helpers.instructions.md) |
| Diagnostics, trace, usage, profiles | `app/diag.mjs` (`Diagnostics`), `app/trace.mjs` (`RequestTrace`) | [telemetry-privacy](instructions/telemetry-privacy.instructions.md) |
| Tests, demo, smoke | `tests/`, `app/demo.mjs` (`demoAdapter`), `tools/smoke.mjs` (`verify`) | [testing-demo](instructions/testing-demo.instructions.md) |
| Build, release, CI | `package.json`, `tools/`, `.github/workflows/windows.yml` | [release-packaging](instructions/release-packaging.instructions.md) |

## Build, Test, Run
Prerequisite: Node.js 24+ (`package.json` `engines`; `.nvmrc` pins the exact version). On Node 22 many file/media/trace tests fail with misleading errors — check `node --version` first.
- `npm ci`, then `npm test` (`node --test tests/*.test.mjs`). Runs on any OS; real-device and real-key tests skip unless their `GLIDE_TEST_*` variables are set.
- `npm run test:ui` — headless Electron offline smoke; add `-- --migrated` for a pre-seeded old profile.
- `npm run demo` — offline demo. `npm start` — live mode (Windows + `safeStorage`). Close the demo before opening a live profile.
- Python guard tests: `python -B -m unittest discover -s tests -p "*_test.py"`. Release notes: `docs/RELEASE_NOTES.md` (one section per version; `python tools/release-notes.py --strict` checks it, CI puts it with the previous release in the draft release).
- C# compile checks, packaging, release and CI are not run by `npm test`: see [native-helpers](instructions/native-helpers.instructions.md), [release-packaging](instructions/release-packaging.instructions.md) and [testing-demo](instructions/testing-demo.instructions.md).
- Not covered by automated tests: real UI Automation, input, microphone, speakers, sign-in, install/uninstall and everything that needs a real key (plan in `docs/BENCHMARK.md`, status in `docs/TESTING.md`).

## Conventions
- Plain JavaScript, no TypeScript, no bundler. Main code is ESM `.mjs` (`"type": "module"`); `.cjs` only where CommonJS is required (`app/preload.cjs`, `tools/installer.cjs`, `tools/verify-package.cjs`). Release tooling is Python. Follow the dense style of the file you edit.
- Side effects go through injected adapters (`provider`, `windows`, `voice`, …) so `app/demo.mjs` and tests can replace them. New OS or network access goes behind an adapter; new network code takes an injected `fetch` or `WebSocket`.
- Safety: only completed, schema-validated tool calls run (`decode`); prose never triggers actions. Input that may have been sent is never retried. Screenshots and files are untrusted data. There is no silent fallback to another model, server or speech engine (the one local exception: a missing or damaged turbo file uses Whisper base with a visible note). Never run an unverified model file; never add another runtime download without an owner decision. Details: [agent-loop](instructions/agent-loop.instructions.md), [desktop-actions](instructions/desktop-actions.instructions.md).
- Renderer calls: one `case` in `request()` plus `bridge.call` in `ui/ui.js`; do not add IPC channels; do not widen the widget allowlist without an owner decision; the DOM uses `textContent`, never HTML strings. Details: [renderer-ipc](instructions/renderer-ipc.instructions.md).
- Local data stays local: keys are write-only (no request returns one), go only in headers, and are stored with `safeStorage`. Errors use our own text, never server text. Diagnostics keep allowlisted counts only; the opt-in request trace also keeps redacted text. Details: [telemetry-privacy](instructions/telemetry-privacy.instructions.md), [model-providers](instructions/model-providers.instructions.md).
- Native C# must stay C# 5 compatible (Windows PowerShell `Add-Type`).
- `vendor/siwc` is OpenAI's DevKit under a noncommercial license; modified files carry a `MODIFIED BY GLIDEBRIDGE` header.

## Instruction Index
Open a scoped guide when your task touches its paths. Links are navigation only; nothing is loaded automatically.

| Instruction | Covers (applyTo) | Summary | Path |
|---|---|---|---|
| Native C# Helpers | `native/**,tests/*.cs` | Add-Type loading, C# 5, resident child protocols, compile checks | [native-helpers](instructions/native-helpers.instructions.md) |
| Diagnostics, Trace and Local Data | `app/{diag,trace,usage,turn-timing,managed-root}.mjs` | Allowlisted diag stages, opt-in trace, usage ledger, profile folders; how to add a stage or route | [telemetry-privacy](instructions/telemetry-privacy.instructions.md) |
| Tests, Demo Adapters and Smoke | `tests/**,app/demo.mjs,tools/smoke.mjs` | Test layout, fakes, demo adapters, smoke and `--migrated`, skip-gated real tests | [testing-demo](instructions/testing-demo.instructions.md) |
| Desktop Actions and Guards | `app/{windows,desktop-host,batch,step-stream,device-desktop}.mjs` | Capture, batches and per-step checks, takeover, cursor restore, never-retry | [desktop-actions](instructions/desktop-actions.instructions.md) |
| Model Providers and Routing | `app/provider.mjs,app/providers/**,app/capabilities.json,app/reasoning.mjs,vendor/siwc/**` | Servers by API format, presets, settings v2, keys, listing, Check, picker, adapters | [model-providers](instructions/model-providers.instructions.md) |
| Voice, Speech-to-Text and Spoken Replies | `app/{voice,voice-worker,speech-queue,speech-out,stt,device-check,whisper-models}.mjs,native/whisper/**` | Mic, whisper decoder and payload, the opt-in turbo download, stt models on model servers (one-time move of old speech servers), spoken replies, device check | [voice-speech](instructions/voice-speech.instructions.md) |
| Agent Loop, Tools and Context | `app/{engine,tools,context,history,media,sessions,attachments,skills}.mjs` | Turn loop, tools and `decode`, retries, workers, steering/Stop, history and compaction | [agent-loop](instructions/agent-loop.instructions.md) |
| Live Voice Mode | `app/{live,live-audio,speaker}.mjs,app/providers/{openai-realtime,gemini-live,azure-gpt-live}.mjs` | LiveSession, realtime/Gemini/gpt-live event mapping, barge-in, Stop order, unverified points | [live-mode](instructions/live-mode.instructions.md) |
| MCP Server and Desktop Lock | `app/{mcp-server,mcp-sessions,mcp-tools,desktop-lock}.mjs,tests/{mcp-server,desktop-lock}.test.mjs` | Key, stateless HTTP checks, tools, MCP sessions as chats, background Assistants, one mouse across chats | [mcp-server](instructions/mcp-server.instructions.md) |
| Renderer, Widget and IPC | `ui/**,app/preload.cjs,app/main.mjs,app/diagram.mjs` | `request()` switch, busy guards, widget allowlist, settings pages, window hardening | [renderer-ipc](instructions/renderer-ipc.instructions.md) |
| Build, Release and CI | `tools/**,.github/workflows/**,package.json` | Packaging, installer, release ZIPs, pinned inputs, whisper payload, CI and draft releases | [release-packaging](instructions/release-packaging.instructions.md) |

Repository skills (in `.github/skills/`): [validate-change](skills/validate-change/SKILL.md) (what to run before a commit), [add-renderer-request](skills/add-renderer-request/SKILL.md) (new renderer call or saved setting), [add-provider-kind](skills/add-provider-kind/SKILL.md) (new model, speech or Live provider, or a new preset), [new-release](skills/new-release/SKILL.md) (new version: bump, release notes, checks, commit).

## Related Areas
- `docs/ENGINEERING.md` — design rationale and module table; `docs/BOOTSTRAP.md` — build and payload restore; `docs/CI.md` — CI and pinned inputs; `docs/GUIDE.md` — user guide; `README.md` — user setup, including the "Add models" recipes.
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
