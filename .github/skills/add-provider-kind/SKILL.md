---
name: add-provider-kind
description: >
  Use when: adding a model, speech or Live provider kind - new model server kind, new API provider, new speech server kind, new Live provider.
  Produces: settings and validation entries, an adapter on the shared contract with injected fetch/WebSocket, router wiring, a capabilities.json section, diag/trace allowlists, a Models/Voice UI option, a demo fake, tests and the README "Add models" update.
---

# Add a Provider Kind

## Goal
Add one new kind of provider without breaking the rules: injected network, write-only keys, our own error text, no retry, no redirects.

## Inputs
- The kind: chat model API, speech server, or Live voice. Its address rules, auth style and API shape.
- Read first:
  - [model-providers](../../instructions/model-providers.instructions.md) (adapter contract, presets, formats, capabilities)
  - [voice-speech](../../instructions/voice-speech.instructions.md) (speech), [live-mode](../../instructions/live-mode.instructions.md) (Live)
  - [telemetry-privacy](../../instructions/telemetry-privacy.instructions.md) (allowlists)
  - [testing-demo](../../instructions/testing-demo.instructions.md) and [renderer-ipc](../../instructions/renderer-ipc.instructions.md)
  - Root map: [copilot-instructions](../../copilot-instructions.md)

## Workflow
1. Pick the track. Read the existing adapter that is closest to your kind and copy its shape.
2. **New preset on an existing API format** (for example a company gateway that speaks Anthropic)
   - First check `PRESETS` in `app/providers/formats.mjs`: the editable `litellm` and `other` presets already offer `anthropic` with a free address; the user may only need to pick one.
   - If a new preset is really needed: add one `PRESETS` entry (`label`, `base`, `editable`, `formats`, `header`, `help`), add the same id and name to `providerPresets` in `ui/ui.js`, run `tests/providers-v2.test.mjs`, and update the README recipe (step 9). No adapter, `FORMATS`, `app/diag.mjs` or `app/trace.mjs` change is needed.
3. **Chat model kind**
   - Add an adapter file in `app/providers/` that exports `ROUTE` and a `create*` function. It returns `{run,models,warm,check}`. Take `fetch` as an injected argument. Use `keyHeaders`, `endpoint` and `send` from `app/providers/common.mjs`. Examples: `app/providers/chat-completions.mjs`, `app/providers/anthropic.mjs`.
   - Register it in `FORMATS` and `CHAT_FORMATS` in `app/providers/formats.mjs`.
   - Add or edit a `PRESETS` entry (address, `formats`, `header`, `help`). Check `validateServer` in `app/providers/settings.mjs` accepts it. `createRouter` builds adapters from `FORMATS[format].create`, so no router change is usually needed. Check `sectionFor` in `app/providers/formats.mjs`.
   - If no existing section fits, add one in `app/capabilities.json` with the same shape as the other top-level sections, and map it in `sectionFor`.
   - Add the route string to `routes` in `app/diag.mjs` and to the inline route list in `RequestTrace.begin` (`app/trace.mjs`). The adapter must call `onTraceRequest`.
   - Add the preset in `providerPresets` in `ui/ui.js`. A test checks that the ids and names match `PRESETS`.
4. **Speech server kind**
   - Add the kind to `STT_KINDS` in `app/stt.mjs`. Add its transcribe adapter and extend the kind switch in `createStt` (`make`). `validateStt` must accept it.
   - Add the option in `sttKindNames` in `ui/ui.js` (Voice tab). Add a privacy note if audio leaves the PC.
   - The `stt` diag stage already exists. Map the new kind in `measuredStt` (`app/engine.mjs`) and add its name to the `sttKind` list in `sttStat` (`app/diag.mjs`).
5. **Live provider**
   - Add an adapter in `app/providers/` with `ROUTE`, using an injected `WebSocket`. Add the format to `FORMATS` with `live:true` (`app/providers/formats.mjs`) and an entry in `LIVE_FORMATS` (`app/live.mjs`) with its `create`, default model, voice and voice list. List the format in the right `PRESETS` `formats`: `createLive` offers only formats the preset lists.
   - Add the route to `routes` and the format's `short` name to the `provider` list in `liveStat` (`app/diag.mjs`). Live routes are not traced.
   - Add the preset or format choice in `ui/ui.js` (Live model and voice selects, for example `liveModelSelect` and `liveVoice`).
6. Keys: they go only in headers. Never in a URL, a log, a reply or a test fixture. Never show the server's error text.
7. Demo fake: extend `app/demo.mjs` (`demoFetch`, `demoStt`, `demoLive` or `DemoRealtimeSocket`) so `--demo` can exercise the kind with no network.
8. Tests: add a `tests/providers*.test.mjs`-style test (or `tests/stt.test.mjs`, `tests/live-*.test.mjs`). Use a fake `fetch`/`WebSocket` and key store. Test validation, a streamed reply or transcript, each error code, key clearing, and allowlist drops.
9. Update `README.md`: under `## Add models`, add or extend a numbered `###` recipe (Live kinds: the Live model and voice recipe) and the `### What is sent where` list. For a speech server kind, update `## Optional: more models, speech servers and Live voice`. Update `docs/` only if a doc lists the kinds.
10. If the kind changes where data goes, update the "What leaves your PC" text in `README.md`.
11. Validate with the `validate-change` skill, and run the smoke twice.

## Outputs
- New or edited adapter, settings entries, capabilities section, allowlists, UI option, demo fake, tests, README recipe.

## Quality Criteria
- [ ] The adapter uses only the injected `fetch` or `WebSocket`; redirects are refused; no retry.
- [ ] Keys are write-only and never appear in output, logs or diagnostics.
- [ ] `app/diag.mjs` and `app/trace.mjs` allow the new route or kind name and nothing else new.
- [ ] Preset ids in `PRESETS` and `ui/ui.js` match.
- [ ] `npm test` and both smoke runs pass.

## Notes
- No silent fallback between engines. A failure is shown, not retried elsewhere.
- Hosted web search is ChatGPT only. A new route must not get it.
- Fixed-address presets always need a key.
