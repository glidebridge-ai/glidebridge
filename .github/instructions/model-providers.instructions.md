---
applyTo: "app/provider.mjs,app/providers/**,app/capabilities.json,app/reasoning.mjs,vendor/siwc/**"
---

# Model Providers and Routing

## TL;DR
How Glidebridge reaches models: the ChatGPT sign-in provider, the user's servers, and the router that joins them.
- `app/providers/router.mjs` (`createRouter`) is the one provider the engine sees; ChatGPT ids are bare, others are providerId/remoteId.
- A server is an address, a key and a header style; each model has its own API format (`app/providers/formats.mjs` (`PRESETS`)).
- Keys are write-only; errors use our own text; no redirects, no retries.
- **Open the full file when:** you change a preset, format, adapter, settings field, listing, Check or the capabilities catalog.

## Overview
Covers the ChatGPT route (vendored DevKit), the user's model servers, the chat adapters, capabilities and thinking levels. The Live voice adapters in this folder belong to [live-mode](live-mode.instructions.md). Speech-to-text models are `stt` models of these servers (formats `transcriptions` and `deepgram`); their HTTP code, Check/Test and the one-time move of old speech servers are in `app/stt.mjs`: [voice-speech](voice-speech.instructions.md).

## Where to Look
| Question / task | Start here |
|---|---|
| ChatGPT sign-in, listing, warm-up | `app/provider.mjs` (`createProvider`, `warm`) → `vendor/siwc/index.js` (`createChatGPT`) |
| Capabilities of a listed model | `app/provider.mjs` (`describe`, `entryFor`), `app/capabilities.json` |
| Which model id goes where | `app/providers/router.mjs` (`createRouter`, `run`, `models`) |
| Saved servers, keys, migration, limits | `app/providers/settings.mjs` (`ProviderSettings`, `validateServer`, `migrateV1`, `LIMITS`) |
| Presets, formats, Azure, address clean-up | `app/providers/formats.mjs` (`PRESETS`, `FORMATS`, `viewFor`, `azureResource`, `tidyAddress`, `sectionFor`) |
| Model types (chat, live, stt; tts is refused) | `app/providers/formats.mjs` (`KINDS`, `KIND_CHOICES`, `kindFits`, `modelKind`, `kindsOf`), `app/main.mjs` (`withKinds` adds `kinds` to `providers` replies) |
| Add model by URL | `app/providers/formats.mjs` (`parseModelURL`), `app/providers/settings.mjs` (`addByURL`) |
| Server checklist (list models) | `app/providers/router.mjs` (`list`) |
| Check (probe each model) | `app/providers/router.mjs` (`check`), `app/providers/common.mjs` (`probe`, `checkCode`, `liveCheck`), `app/main.mjs` (`CHECK_DEADLINE_MS`, `checkControl`) |
| Error text and codes | `app/providers/common.mjs` (`ProviderError`, `statusError`, `interrupted`) |
| Key headers, address check per request | `app/providers/formats.mjs` (`headerFor`: the server's `headerStyle`, else the preset's `header[format]`, else `header.default`; `FREE_HEADER`), `app/providers/common.mjs` (`keyHeaders`, `endpoint`, `loopbackHost`); `app/providers/anthropic.mjs` adds `anthropic-version` |
| Thinking levels | `app/reasoning.mjs` (`EFFORTS`, `effortList`, `levelFor`) |
| Picker settings | `app/engine.mjs` (`setPicker({hidden,models})`, `state.picker`: `hidden` server ids ≤32, `models` model ids ≤500, `recent` ≤5; saved in preferences.json `picker` only when not empty) |

**Search scope:** `app/providers/`, `app/provider.mjs`, `app/reasoning.mjs`, and the provider cases of `request()` in `app/main.mjs`.

## Architecture
- **ChatGPT route:** `createProvider` wraps `createChatGPT` with DPAPI encryption through `safeStorage` (`glidebridge-dpapi-v1`). It opens the browser only for `https://auth.openai.com`. Its route is `siwc-http-v1`. `warm` lists models at most once per 60 s, with no tokens.
- **Router:** `createRouter({chatgpt,settings,fetch,trace,live,stt})`. A server status has `nonChat:true` when it cannot give a chat model (no chat format, or only chosen non-chat entries); the picker leaves such a server out. `models()` lists ChatGPT and every enabled chat-format server in parallel, then rebuilds the id table. Routing is a table lookup; it never splits the id string. An id that the last listing did not contain is refused if it has a `/`. A bare id goes to ChatGPT. Other servers' models are added only while the list has fewer than 2,000 entries; ChatGPT models are not capped.
- **Adapter cache:** there is one adapter for each `serverId|format` slot, keyed by the JSON of `viewFor(server,format)`. `prune()` drops slots of removed or changed servers. It runs at the start of `models()` and `check()`. The checklist (`list`) does not prune.
- **Model modes:** `all` lists the server through the default format's adapter, then applies the saved entries (entries with `added` show too). `chosen` uses only saved entries and sends no request. Only `all` servers are warmed.
- **Formats:** `FORMATS` maps `chat`, `responses` and `anthropic` to `create`/`route`/`path`. `realtime`, `gpt-live` and `gemini-live` have `live:true` and no chat adapter here. `transcriptions` (`/audio/transcriptions`) and `deepgram` (`/listen`) have `stt:true` (`STT_FORMATS`, `hasStt`); `app/stt.mjs` uses them. `CHAT_FORMATS` is the set of chat formats. A model's format is `entry.format ?? server.defaultFormat`.
- **Presets:** `openai`, `anthropic`, `gemini`, `openrouter` and `groq` have a fixed address and always need a key. `azure` builds its address from a resource name. `ollama`, `lmstudio`, `llamacpp`, `vllm`, `litellm` and `other` are `editable` and have a free address. `gemini` is Live only, so it is never in the model list. Editable presets that offer `anthropic`: `ollama`, `llamacpp`, `litellm` and `other`. `litellm` and `other` also offer `realtime` (Live). `openai`, `azure`, `groq`, `vllm`, `litellm` and `other` offer `transcriptions`. `deepgram` has the fixed address `https://api.deepgram.com/v1`, header style `token`, only the `deepgram` format and `sttModel:'nova-3'`; it has no model list (`list` throws "Type the model name") and its Test sends half a second of silence (`router.test` → `stt.test`, `{count,sttOnly:true}`).
- **Azure:** `azureResource` takes a resource name or a pasted host; `azureBase` builds the .../openai/v1 address, or .../anthropic/v1 for `anthropic`. The header is `api-key` (`x-api-key` for Anthropic).
- **Capabilities:** `sectionFor(preset,format)` picks the `app/capabilities.json` section (`openai-api` for OpenAI/Azure chat and responses, `anthropic`, else `openai-chat`). ChatGPT uses `chatgpt-plan`. A section has `route` flags, a `fallback` and optional `models`. A model key matches exactly, else by the longest `*` prefix; `describe` removes a `-YYYY-MM-DD` suffix. Priority: per-model override, catalog entry, fallback. Thinking levels: listing, catalog, else null (Auto: nothing sent, picker hidden).

## Patterns & Conventions
- **Adapter contract** (`createChatCompletions`, `createResponses`, `createAnthropic`): `create({config,getKey,fetch,now?})` returns `{run,models,warm,check}`.
  - `run({model,input,instructions,tools,signal,onDelta,onToolDelta,reasoning,onTraceRequest})` returns `{text,usage,calls,route}`. Responses may add `citations`. Anthropic may add `carry`.
  - Usage is always the Responses shape (`normalizeUsage`). Each adapter exports its `ROUTE`.
- **Network rules** (`send`, `probe` in `app/providers/common.mjs`): `redirect:'error'`, no retry, a 180 s deadline for `send` and 20 s for `probe`. Model listings use a 15 s timeout. `endpoint` checks the address again on every request. `sseEvents` (`app/providers/sse.mjs`) stops a stream at 16 MiB. New network code takes the injected `fetch`. Keys go only in headers, through `keyHeaders` (`bearer`, `api-key`, `x-api-key`, internal `goog`).
- **Errors:** always our own text. `statusError` maps the HTTP status to a code (`auth`, `model_not_found`, `rate_limit` (retryable), `server_error`, `reasoning_unsupported` for a refused level, else `invalid_request`). The server body is only matched by regex, never shown. The router's `failure` cuts the message to 200 characters (`safeText`).
- **Thinking:** `EFFORTS` is the only allowlist. `levelFor` picks the user's choice for a chat (Auto sends nothing), `low` for hands-free and workers, and low/minimal for summaries. Chat Completions sends `reasoning_effort` only if the entry lists that level; Responses sends `reasoning.effort` (`max` → `xhigh`) with `store:false`; Anthropic uses `BUDGET` (higher levels clamped) and raises `max_tokens` above it.
- **Anthropic carry:** signed thinking blocks go back only for the same server, model and turn (`validCarry`). The router removes `_carry` for every other route (`plainInput`).
- **`hasOthers`** (router) is true only when an enabled server has at least one chat model (`chatServer`); a server with only speech-to-text or Live models does not count.
- **Settings v2** (providers.json, `version:2`): one record per server; fields are checked by `validateServer`, per-model fields by `validateModel` (`maxOutput` 256–1,000,000, `context` 4096–2,000,000). Ids are 1–32 chars `[a-z0-9-]`; `chatgpt` and `demo` are reserved. A model entry with `hidden:true` is removed from the model list and from routing (Save choice, Remove from list). **Use this model** (the row switch) is `picker.models` in preferences.json: the ids that are switched **off** (`setPicker`, ids `/^[\x21-\x7e]{1,233}$/`, error `Choose up to 500 models to switch off.`), not a providers.json field; the Model settings form has no hidden field. An off model (chat, Live or speech-to-text; `Assistant.modelOn`) is left out of the picker, workers (`models` tool, `worker_create` refuses it), every list on Use models for and Live (`createLive` `list(off)`/`adapter(id,off)`: off models leave `models`; `modelOff` marks a chosen Live model that is off and `startLive` refuses it; a gpt-live task uses the chat model of the main page, so an off chat model gets a short spoken reason; realtime transcription lists only on speech-to-text models of the same server plus Whisper on this PC (`transcription` in `createLive`): a saved one that is off, removed, not speech-to-text or not supported is never sent, Whisper on this PC writes the words instead and `startLive` says so). The renderer never shows an off model: a saved choice that is off selects an empty choice with a warning. `ensureOnModel` moves a chat whose model is off to the first chat model that is on (A to Z by shown name) with a note, or shows an error note when none is on (`send` refuses); it runs on `setPicker({models})`, `connect` and a chat switch (`main.mjs`). Gemini Live has no model rows and is always on.
- **Model types:** a model entry may have `kind` (`chat`, `live` or `stt`; `KIND_CHOICES`, checked by `validateModel` with `kindFits`: `live` only on a Live format, only `stt` on a speech format, `chat`/`stt` on the others). An entry may also have `language` (`LANGUAGE`, for speech-to-text). No field means Auto. `modelKind(name,format,kind)` is the only rule: a fitting saved `kind`, else a Live format → `live`, a speech format → `stt`, else the name (`TTS_NAME` → `tts`, `STT_NAME` → `stt`), else `chat`. Use it; do not add name checks elsewhere. `tts` models are not supported: `validateModel` refuses one ("Text-to-speech models are not supported: …", also for `addByURL` and Save choice) and `withoutTts` drops saved ones when the model store reads providers.json. The router's `take` keeps only `chat` (so the picker, workers, thinking and first-usable model see only chat); `check` answers `{code:'unsupported'}` for an unsaved `tts` name without a request (not counted as failed) and sends an `stt` model to `stt.check` (half a second of silence; `no-format` when the server has no speech API, not counted as failed); `list` items carry `kind`. This is not the old server-level v1 `kind` (that one is dropped by `migrateV1` and `addByURL`). `STT_UNSUPPORTED` (`/^MAI-Transcribe/i`) marks speech-to-text names that Glidebridge cannot use yet (Azure Speech API): Live never uses one and `setOptions` refuses it, `app/stt.mjs` adds a note to its 404 error, and `ui/ui.js` mirrors it as `sttUnsupported` (disabled options; `tests/model-kinds.test.mjs` checks that both are the same).
- **Limits** (`LIMITS`): 16 servers, 300 model entries per server, 500 entries in total. The checklist (`router.list`) reads up to 1,000 names. Check handles the first 50 names per press.
- **Write-only keys:** `publicView()` returns only `hasKey`. `getKey` is for adapters only. `save()` clears the key when `preset`, `resource`, `baseURL`, `auth`, `remote` or `headerStyle` changes, so a key never goes to a new place. `setKey` accepts 8–512 printable characters with no spaces.
- **Address rules** (`validateAddress`, shared with `app/stt.mjs`): http or https only, up to 200 characters, no credentials, query or fragment. A loopback host needs `remote` off (on is refused). Any other host needs https and `remote:true`. Fixed presets ignore the address that was typed. `tidyAddress` fixes common paste mistakes (scheme, trailing slash, endpoint suffix).
- **Migration:** a version 1 file (old `kind` field) is changed by `migrateV1` in memory. Before the first version 2 write, it is copied once to providers.v1.json. An unreadable file gives an empty list and an error.

## Integration Points
- `app/main.mjs` builds `ProviderSettings` (providers.json, account/provider-keys.json), runs the one-time speech server move, and builds `createRouter(... live:liveFactory, stt:sttRouter)`. The `providers` reply also has `sttModels` (`createStt().options()`). The demo uses the same classes with a fake `fetch` and a temporary key folder.
- Busy guards for the provider cases of `request()`: see [renderer-ipc](renderer-ipc.instructions.md).
- **Check:** `checkModels` → `router.check`, stopped by Stop check, Stop, quit or closing Preferences (`checkControl`) and a 120 s deadline (`CHECK_DEADLINE_MS`). Requests go one at a time with no retry or format switch; the server is read again before each, and a change stops the Check. The result's `stopped` is `changed`, `deadline` or `cancelled`. Result codes come from `checkCode`. Results and runtime warnings stay in memory only. `parseModelURL` and `addByURL` send no request.
- **Live storage:** Live servers and their `options.live` live in the same providers.json (`validateLive`); choice rules are in [live-mode](live-mode.instructions.md).
- The trace route allowlist and the diagnostics fields are in [telemetry-privacy](telemetry-privacy.instructions.md). Hosted web search is ChatGPT only: `router.run` passes `webSearch:false` to every other route. See [agent-loop](agent-loop.instructions.md).

## Build & Test
- Focused tests: `tests/providers.test.mjs`, `tests/providers-v2.test.mjs` (also checks that preset ids match `ui/ui.js`), `tests/providers-v3.test.mjs`, `tests/providers-check.test.mjs` (Check, `cachedAdapters`), `tests/providers-cloud.test.mjs` (Responses and Anthropic adapters), `tests/picker-prefs.test.mjs`, `tests/reasoning.test.mjs`.
- `tests/live-openai.test.mjs` and `tests/live-gpt-live.test.mjs` also import `viewFor`: run them after any change to `app/providers/formats.mjs`, then `npm test`. Run both smoke runs if `ui/ui.js` changed.
- All network use is a fake `fetch`. No test uses a real key.

## Important Notes
- **Vendor:** `vendor/siwc` is under a noncommercial license (`vendor/siwc/LICENSE`). Every file we change starts with a `// MODIFIED BY GLIDEBRIDGE.` header. Today these are `vendor/siwc/models.js`, `vendor/siwc/responses.js`, `vendor/siwc/responses.d.ts` and `vendor/siwc/types.d.ts`. What is packaged: [release-packaging](release-packaging.instructions.md).
- An adapter never returns, logs or puts a key in a URL, and never shows a server body.
- **To add a new API format or preset** (a preset also needs `ui/ui.js`): follow `.github/skills/add-provider-kind/SKILL.md`.

## See Also
[Root map](../copilot-instructions.md), [renderer-ipc](renderer-ipc.instructions.md) (Models page, request cases), [live-mode](live-mode.instructions.md), [voice-speech](voice-speech.instructions.md) (speech-to-text models), [agent-loop](agent-loop.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md), [testing-demo](testing-demo.instructions.md), [release-packaging](release-packaging.instructions.md).

## Version Notes
Verified at `8c5840f`. Re-check: `LIMITS` (`app/providers/settings.mjs`); `MAX_LIST`/`MAX_CHECK` and the 2,000 cap (`app/providers/router.mjs`); `CHECK_DEADLINE_MS` (`app/main.mjs`); `BUDGET` (`app/providers/anthropic.mjs`); `EFFORTS` (`app/reasoning.mjs`); the `PRESETS` list; the key-clearing field list in `save()`; the modified vendor files.
