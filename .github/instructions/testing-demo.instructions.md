---
applyTo: "tests/**,app/demo.mjs,tools/smoke.mjs"
---

# Tests, Demo Adapters and Smoke

## TL;DR
How Glidebridge is tested without real network, input or microphone: Node tests, demo adapters and the headless smoke run.
- `npm test` runs `tests/*.test.mjs` with fake `fetch`, WebSocket, speaker and windows adapters.
- `app/demo.mjs` (`demoAdapter`) is the offline stand-in. `tools/smoke.mjs` (`verify`) drives the UI in `--demo --smoke`.
- Tests must be passive: never real network, input or microphone on a real PC.
- Real-tool tests skip unless a `GLIDE_TEST_*` variable is set.
- **Open the full file when:** adding or changing a test, a demo adapter, a smoke step or `--migrated` seeding.

## Overview
Three parts cover the app offline:
1. Node tests (`node:test`) in `tests/`.
2. The demo adapters, which replace provider, windows, voice, speech output and speaker.
3. The headless Electron smoke run, which checks the real renderer against the demo.

Rules for real keys, real input and real UI Automation are not tested here; the root map lists what automation does not cover.

## Where to Look
| Question / task | Start here |
|---|---|
| Test scripts, Node version | `package.json` (`scripts`, `engines`), `.nvmrc` |
| Offline provider, windows, voice, speaker | `app/demo.mjs` (`demoAdapter`) |
| Fake model server (`/models`, `/chat/completions`, `/audio/transcriptions`) | `app/demo.mjs` (`demoFetch`) |
| Demo model catalog for the Models page | `app/demo.mjs` (`demoCatalog`, `catalogList`) |
| Fake key store, speech-to-text server, Live provider and socket | `app/demo.mjs` (`demoSafeStorage`, `demoStt`, `demoLive`, `DemoRealtimeSocket`) |
| Fake Whisper large-v3-turbo download (8 MB file, own pin, fake `fetch` with one CDN redirect) | `app/demo.mjs` (`demoModel({delayMs})`), used by `app/main.mjs` for `ModelStore` in `--demo`; smoke runs download → choose → delete |
| Old-profile seed for `--migrated` | `app/demo.mjs` (`demoProviderV1`), `app/main.mjs` (`migratedSmoke`) |
| Smoke flow and UI assertions | `tools/smoke.mjs` (`verify`) |
| Smoke flags and temp profile | `app/main.mjs` (`smoke`, `migratedSmoke`, `base`) |
| Real-speech tests (skip-gated) | `tests/speech-real.test.mjs`, `tests/voice.test.mjs` |
| Real-helper passive tests | `tests/desktop-host.test.mjs` |
| Optional browser checks | `tests/ui-smoke.mjs`, `tests/ui-device-smoke.mjs`, `tests/ui-widget-smoke.mjs` |
| Python guard tests | `tests/windows_inputs_test.py`, `tests/release_notes_test.py` (`*_test.py`) |
| Test status and manual plan | `docs/TESTING.md`, `docs/BENCHMARK.md` |

**Search scope:** search `tests/` by the module name under test. Test files are named by area, so find the area first. Do not search `node_modules/` or `vendor/`.

## Architecture
**Test layout.** `npm test` is `node --test tests/*.test.mjs`. Only files named `*.test.mjs` run. Other files in `tests/` are not run by it: `tests/ui-*.mjs`, the C# files and the Python `tests/*_test.py` files. Test files are grouped by name prefix or area (a description, not a full list):
- `providers*.test.mjs` (also `stt`, `reasoning`, `web-provider`): providers and routing.
- `live-*.test.mjs`: Live mode (OpenAI, Gemini, session, audio, capture).
- `speech-*.test.mjs`, `voice`, `speaker`: speech and voice.
- `engine*`, `stream-steps`, `step-stream`, `ask`, `takeover`: agent loop and desktop steps.
- `windows`, `desktop-host`, `elements`, `device-*`: desktop helper and device check.
- `history-media`, `media`, `sessions`, `usage`, `trace`, `diag`: storage and diagnostics.
- `mcp-server`, `desktop-lock`: the MCP server (a real `node:http` server on loopback with the SDK client and fake Assistants) and the shared desktop lock.
- `v02*.test.mjs` are older release-grouped files.

**Fakes live in each test file**, not in a shared helper. Examples:
- `FakeSocket` classes in `tests/live-openai.test.mjs`, `tests/live-gemini.test.mjs`, `tests/live-gpt-live.test.mjs`, `tests/live-choice.test.mjs` and `tests/providers-check.test.mjs`.
- `fakeStore` for `safeStorage` in the `providers*` tests.
- `fakes` in `tests/desktop-host.test.mjs` for the helper process.
- `fakeWindow` in `tests/diagram.test.mjs`.

Several tests reuse `demoAdapter`, `demoFetch` and the other demo exports as the fake provider (for example `tests/engine.test.mjs`, `tests/providers.test.mjs`). Prefer these exports over new fakes.

**Demo adapters.** `demoAdapter()` returns `{provider, windows, voice, speechOut, speaker}`. In demo mode `app/main.mjs` passes them to `Assistant` instead of the real ones. The provider offers models `demo-vision` and `demo-text` and scripts replies from the prompt (tool calls like `desktop_batch`, `ask`, `powershell`, `worker_create`). Voice, speech output and speaker are silent stand-ins (demo `voice.record` sends sine levels and returns silent audio; `voice.transcribeRecording` returns "Select the sample tab by voice." after 300 ms; the smoke run checks the record bar, Add, Esc and Cancel, and a fake speech-to-text 404 that must show "Speech-to-text failed: … Nothing was added." twice). The smoke also checks that Preferences and Model settings apply on change (no Save buttons, "Saved.") and that `MAI-Transcribe` options are disabled. The demo also runs the real `ProviderSettings` and router on top of `demoFetch`, a fake key store and a temp folder.

**Demo model catalog.** `demoCatalog` is a second demo server entry (127.0.0.1:11436). `demoFetch` answers its `/models` with `catalogList`: about 1,000 ids mixing chat, embedding, deprecated and whisper-like models. It feeds the Models page checklist, filter and picker checks. In Check requests, `demo-model-0001` and `demo-model-0002` return errors on purpose.

**Smoke flow.** `app/main.mjs` sets `smoke` only when `--demo` and `--smoke` are given and the app is not packaged. Then it:
1. Uses a fresh temp profile folder (`gb-smoke-*` under the managed temp root), draws offscreen, and skips the global Stop shortcut and real dialogs.
2. Writes a sample note and a `demo-style` skill fixture in `boot`.
3. Dynamically imports `tools/smoke.mjs` and awaits `verify(win, agent, dir, ...)`, then calls `app.quit()`.
4. On any error, prints it and calls `app.exit(1)`, so the exit code fails CI.

`verify` clicks and reads the real UI with `executeJavaScript`. It uses `until` (polling, timeout 160 × 65 ms) and saves PNG screens to the profile folder. It also asserts that diagnostics contain no `provider-request`, `desktop-capture` or sample text.

**MCP smoke step.** After the Desktop tab, `verify` opens the MCP server tab (the tab list has seven tabs), refuses port 80, saves a free port found with `node:net` (`setMcp` accepts only 1024–65535), makes a key and checks the confirm before a second one, turns the server on, checks that the renderer state has no key, copies the key and the VS Code setup (the old clipboard text is put back), then calls `list_models` and `ask` with the MCP SDK client over HTTP against the demo, checks the busy dot, deletes the session, checks the `mcp` diagnostics row and turns the server off. The demo key lives in a temporary folder that main deletes on quit.

**`--migrated`.** With `migratedSmoke`, `app/main.mjs` first writes an old preferences.json and a version-1 providers.json from `demoProviderV1`. The real migration then runs on start. Run it as `npm run test:ui -- --migrated`.

## Patterns & Conventions
- **Passive only.** A test must never use the real network, real mouse or keyboard input, or the microphone on a real PC. Inject fakes (`fetch`, `WebSocket`, `windows`, `voice`, `speaker`). New app code that touches OS or network must take an injected adapter so tests can replace it (see the root conventions).
- **Skip-gated real tests.** Real checks use `test(..., {skip: ...})` and skip unless their variable is set:
  - `GLIDE_TEST_DESKTOP_HOST=1` (Windows only): the passive real-helper tests in `tests/desktop-host.test.mjs`. They send no input.
  - `tests/speech-real.test.mjs` runs only when `GLIDE_TEST_MONO`, `GLIDE_TEST_DECODER`, `GLIDE_TEST_WHISPER`, `GLIDE_TEST_MODEL` and `GLIDE_TEST_VAD` are all set (resident C# decoder under Mono, plus the Whisper CLI); the Persian test also needs `GLIDE_TEST_ESPEAK`.
  - `tests/voice.test.mjs` has one real Whisper test gated on `GLIDE_TEST_WHISPER` (it also reads `GLIDE_TEST_MODEL` and `GLIDE_TEST_VAD`).
  - Full setup is in `docs/TESTING.md`.
- **Smoke is a source-checkout check.** It does not run in a packaged app.
- **Keep demo text honest.** Demo replies say "simulated" or "No network request was made". Keep that when adding scripted replies.
- New smoke steps go in `verify`; keep them offline and do not read real user data.
- Playwright is not in `package.json`; the `tests/ui-*.mjs` files need a separate Playwright install and a Chromium binary (`CHROMIUM` variable).

## Integration Points
- Demo adapters replace the same adapters the agent loop uses: see [agent-loop](agent-loop.instructions.md).
- Provider and Models-page fakes follow the provider router: see [model-providers](model-providers.instructions.md).
- Speech fakes: [voice-speech](voice-speech.instructions.md). Live fakes: [live-mode](live-mode.instructions.md).
- The widget and renderer calls checked by smoke: [renderer-ipc](renderer-ipc.instructions.md).
- Desktop guards the tests exercise: [desktop-actions](desktop-actions.instructions.md). Privacy checks on diagnostics: [telemetry-privacy](telemetry-privacy.instructions.md).
- C# test compile commands (Mono `mcs`, Windows `csc`): [native-helpers](native-helpers.instructions.md).
- CI jobs that run `npm test`, the Python guard tests and the smoke: [release-packaging](release-packaging.instructions.md).

## Build & Test
- Prerequisite: the Node version in the root map (`package.json` `engines`, `.nvmrc`).
- `npm ci`, then `npm test`. Runs on any OS.
- One file: `node --test tests/engine.test.mjs`.
- Real helper, passive (Windows): `$env:GLIDE_TEST_DESKTOP_HOST='1'; node --test tests/desktop-host.test.mjs`.
- Smoke: `npm run test:ui`, and `npm run test:ui -- --migrated`.
- Optional browser checks: `CHROMIUM=/path/to/chromium node tests/ui-smoke.mjs` (same for `tests/ui-device-smoke.mjs`).
- Python guard tests (`tests/*_test.py`): command in [release-packaging](release-packaging.instructions.md).
- Current test, pass and skip counts: `docs/TESTING.md`.

## Important Notes
- The smoke checks mermaid rendering through the `renderDiagram` call in `verify`.
- The smoke profile is temporary, so it never touches the real Glidebridge or Glidebridge Demo profile. Plain `npm run demo` uses the Glidebridge Demo profile instead.
- Many tests use `Date`/timers; keep new ones deterministic by injecting clocks and delays where the module allows it.
- Do not add real keys, real hosts or real screenshots to fixtures.

## See Also
- [Root map](../copilot-instructions.md)
- [native-helpers](native-helpers.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md), [desktop-actions](desktop-actions.instructions.md), [model-providers](model-providers.instructions.md)
- [voice-speech](voice-speech.instructions.md), [agent-loop](agent-loop.instructions.md), [live-mode](live-mode.instructions.md), [renderer-ipc](renderer-ipc.instructions.md), [release-packaging](release-packaging.instructions.md)
- `docs/TESTING.md`, `docs/BENCHMARK.md`
