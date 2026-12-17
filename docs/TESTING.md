# What was tested

**0.2.6 development preview · Electron 42.11.4 · Windows x64**

## Automated verification on Linux

- **154 Node tests passed, none skipped** with the optional speech fixtures present. The independent review passed the default suite with four optional tests skipped. Most tests simulate the model, microphone and desktop; four optional tests exercise a real local CPU decoder.
- **Fresh and migrated profiles** ran through the actual headless Electron Offline Demo. It checked isolated display and mic rehearsal, Stop without chat or provider writes, first reply text rendered during the open request, and separately labeled run timings. The demo also covered retained images, trace comparisons, the simulated tool loop and the hands-free widget. Its model, account and hardware are simulated.
- Separate renderer tests exercised visible levels and transcripts, Stop/close, compact, light/dark, right-to-left content, keyboard navigation and receipts. The demonstration PNGs in the test ZIP are rendered on Linux, not Windows.
- Intercepted requests verified that authorized image bytes and positions stay stable before compaction. Tests also cover cache counters, omitted trace ranges, media isolation, tool cancellation and no switch to another provider.
- The previously Mono-compiled Windows helpers exercise geometry and editable-control matching with a simulated provider. The new adapter fixture checks a metadata-only sample and confirms the prior action anchor is not changed. Native Windows UI Automation, audio, PowerShell and input were not exercised.
- Eight Python bootstrap guard tests and pinned `actionlint` passed. Publisher ZIPs passed digest and layout checks. The [Windows CI recipe](CI.md) is ready to run, but no GitHub or real Windows run is part of this local report.

## Phase 1 and 2 checks (Windows PC, Node 24)

- `npm test` after Phase 1: 204 tests, 200 passed, 4 optional real-speech tests skipped, 0 failed (current Phase 2 count below). `tests/ask.test.mjs` is new (8 tests: schema and main-assistant-only, chat-mode waiting, click and typed answers, Stop, hands-free click answer, `ask_close`, replacement, 60 s expiry). Other test files were extended for JPEG/PNG capture, capture series, automatic view, `[not-for-me]` and the widget reply length.
- `npm run test:ui` and `npm run test:ui -- --migrated` (headless Electron Offline Demo) both pass, including the question card, the hands-free widget and the Preferences sections (one section visible at a time, arrow-key tab movement, Save keeping the panel open, the remembered section after close and reopen; the thinking-level picker for the demo model, hidden for `demo-text`, kept after switching models; screenshots `prefs-general`, `prefs-models`, `prefs-voice`, `prefs-desktop`, `prefs-privacy` in the capture folder).
- C# 5 check on Windows without Mono: `& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /r:System.Drawing.dll /out:$env:TEMP\gb-wn.exe native\Desktop.cs tests\windows-native.cs`, then run the EXE (exit 0). `/target:library` on `native/Desktop.cs` also compiles; with the resident helper, compile `native\Desktop.cs native\Editable.cs native\Host.cs native\Hooks.cs native\Elements.cs` together with `/r:System.Drawing.dll /r:System.Web.Extensions.dll` and the WPF `UIAutomationClient.dll`, `UIAutomationTypes.dll`, `WindowsBase.dll`. Passive real-helper check (hello, list, capture, idle exit, exit with the parent; takeover hooks install, report state and uninstall; no input): `$env:GLIDE_TEST_DESKTOP_HOST='1'; node --test tests/desktop-host.test.mjs`. User takeover (#11) logic is covered without hooks by `tests/takeover.test.mjs` and the fake-helper tests in `tests/desktop-host.test.mjs`; real takeover needs the manual checks in `docs/BENCHMARK.md`.
- Real Windows PC, passive or one-off scripts (not part of `npm test`): a real JPEG capture (quality 70) was about 3 times smaller than the same PNG; a real capture series returned one grid plus one final frame; the agent cursor was set, **stayed after the process exited**, and was restored by the restore path. That is why the marker, quit and start restore paths exist.
- UI element list (#10): `tests/elements.test.mjs` (7 tests: image-pixel mapping with scale, crop and a negative-origin display; excluded areas, invalid items, duplicates, cap and reading order; masked password fields; `risk` only on clickable roles; notes; one-shot and helper requests; snapshot text vs. tool result). Step 0 on a real PC: `tests/windows-elements.cs` (compile and run commands in its header; results in [BENCHMARK.md](BENCHMARK.md)). The opt-in real-helper run above also does one capture with elements through the helper and one through the one-shot process (passive; prints counts and roles, never names).
- Spoken replies (#15): `tests/speech-out.test.mjs` (9 tests: text shaping and language choice; `GBTTS01` boot, speak, no-voice, cancel, close and a child that ignores cancel; nothing launched before use; the Voice microphone gate drops frames while muted and in the 300 ms tail; engine off by default starts nothing; on: helper opens with hands-free, speaks only the hands-free final reply, gate on/off, Stop/new message/setting off cut it; demo stand-in). Other Phase 2 tests: `tests/speech-tuning.test.mjs` (6, #13 switches and decoder arguments), `tests/warm-search.test.mjs` (3, #14 provider `warm()` and the web-search refusal memory), `tests/reasoning.test.mjs` (8, #22 thinking level: listing parse and filter, `describe()` source order, payload and error mapping, one retry and refusal memory, no retry after streamed text, persistence and allowlist, `low` for hands-free/workers/summaries; the smoke test also checks the picker), `tests/takeover.test.mjs` (9, #11), `tests/desktop-host.test.mjs` (20, #9; 3 of them real-helper tests). With them, `npm test` (Node 24): 264 tests, 257 passed, 7 skipped (4 optional real-speech tests and the 3 real-helper tests that need `GLIDE_TEST_DESKTOP_HOST=1`), 0 failed; `npm run test:ui` and `-- --migrated` pass. C# 5 check: `& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /target:library /r:C:\Windows\Microsoft.NET\assembly\GAC_MSIL\System.Speech\v4.0_4.0.0.0__31bf3856ad364e35\System.Speech.dll /out:$env:TEMP\gb-speak.dll native\Speak.cs` (exit 0). Passive real check (2026-12-16, Windows 11, PowerShell 5.1.26100): `new SpeechOut({nativeDir, wavFile})` writes to a WAV file instead of the speakers (`GLIDE_SPEAK_WAV`; the app never sets it). Results in [BENCHMARK.md](BENCHMARK.md).
- Not yet run on a real PC (Phase 1 and 2): agent cursor during a real batch, Stop, quit and kill-then-restart paths, the widget question, `[not-for-me]` with side talk, automatic view after real input; Phase 2: real input through the resident helper, user takeover, element list in Word/Outlook/Settings and above 100 % scaling, spoken replies with speakers and a microphone, speech threads with real voices and on a small CPU. See [BENCHMARK.md](BENCHMARK.md).

## Phase 3 checks (Windows PC, Node 24)

Providers, speech servers, streamed steps and Live are tested **offline**. A fake `fetch`, fake WebSocket, fake speaker and the demo adapters stand in for the real servers, so none of these tests needs a key or the network.

- `npm test` (Node 24.24.0): 387 tests, 380 passed, 7 skipped (4 optional real-speech tests and 3 real-helper tests that need `GLIDE_TEST_DESKTOP_HOST=1`), 0 failed. `npm run test:ui` and `npm run test:ui -- --migrated` (headless Electron Offline Demo) both pass; they now also cover the Models section (server cards, write-only key box, Test, Remove confirm), the Speech engine list, the Start desktop steps early box and Live (disclosure, widget, transcript, Stop).
- New test files: `tests/reasoning.test.mjs` (8, #22; was already in Phase 2.1 counts), `tests/providers.test.mjs` (17, #17: settings validation, address and remote rules, write-only keys, model router, Chat Completions mapping and streaming, `reasoning_effort`, shell web rule), `tests/providers-cloud.test.mjs` (9: OpenAI Responses and Anthropic mapping, thinking budgets, signed thinking `carry` across tool turns, prefix model catalog), `tests/stt.test.mjs` (16, #25: both server kinds, no redirects and retries, 30 s timeout, error codes, no silent fallback, Test, diagnostics without text), `tests/step-stream.test.mjs` (20, #18: partial-JSON reader and `batchChecker`/`runSteps`), `tests/stream-steps.test.mjs` (13, #18: engine controller, claim before step 1, reconcile, no replay, no retry after a sent step, opt-in off by default), `tests/live-audio.test.mjs` (5), `tests/speaker.test.mjs` (5, `GBPLAY01` child), `tests/live-openai.test.mjs` (8), `tests/live-session.test.mjs` (18: limits, idle end, barge-in, echo guard, tool rules, Stop, no reconnect), `tests/live-capture.test.mjs` (3) and `tests/live-gemini.test.mjs` (9).
- C# 5 compile check of the Live player: `& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /target:library /out:$env:TEMP\play.dll native\Play.cs` (see the header of `tests/windows-play.cs`; Mono: `mcs -langversion:5 -target:library`). It compiles only. Nothing runs and no audio device opens.
- Packaging: `tools/source-release.py` includes `app/providers/*.mjs`, the new `app/*.mjs` files and `native/*.cs` (so `Play.cs`) by pattern.

## Phase 4 checks (Windows PC, Node 24)

Phase 4 (servers by API format, choosing models, Check, the picker, the Live model and voice, Azure gpt-live) is also tested **offline** with a fake `fetch`, fake WebSocket and the demo adapters.

- `npm test`: 454 tests, 447 passed, 7 skipped (4 optional real-speech tests and 3 real-helper tests that need `GLIDE_TEST_DESKTOP_HOST=1`), 0 failed. `npm run test:ui` and `npm run test:ui -- --migrated` cover the bigger Preferences panel, the two-pane Models page, the per-model form, the checklist, Add model by URL, Check, the picker (search, groups, hide, Recent, keys) and the Live model and voice lists. The demo catalog has 1,000 models for the list and picker checks.
- New test files (counted by `test(` calls): `tests/providers-v2.test.mjs` (13: servers by format, presets, v1 migration without loss, the `providers.v1.json` backup, header styles, Azure addresses, Anthropic-compatible free address, limits), `tests/providers-v3.test.mjs` (9: Get models, chat-only filter, All/Chosen mode, Add by name, `parseModelURL`), `tests/providers-check.test.mjs` (8: Check per format, Live check without audio, result labels, runtime warnings in memory only), `tests/picker-prefs.test.mjs` (4: hidden servers and Recent saved and limited), `tests/live-choice.test.mjs` (8: Live model and voice choice, validation, backend choice) and `tests/live-gpt-live.test.mjs` (20: Azure gpt-live wire mapping, `api-key` header, Responses delegation, talk-only without a backend, no reconnect). Extended: `tests/providers.test.mjs` (now 20), `providers-cloud`, `live-openai`, `live-gemini` and `live-session`.
- Checked offline: the key is never in an address or an IPC reply; a changed address or header style clears the key; Check sends nothing until pressed; Add model by URL sends nothing; Azure realtime and gpt-live use `api-key`; OpenAI Live uses Bearer.

### Not yet run: needs a real key or a real PC

| Area | What to check |
| --- | --- |
| Live ChatGPT `reasoning` (#22) | Choose a level, send a message, look for `reasoningTokens` in `provider-usage` rows. Confirm the server accepts `reasoning:{effort}` and that a refusal retries once. |
| Chat Completions servers (#17) | Ollama and LM Studio on `127.0.0.1`: model listing, streaming, a tool call, an image, usage in the stream, a mid-chat developer message, `reasoning_effort`. A remote `https` server with a key. |
| OpenAI API key (Responses) | A key, a model list, a chat with a desktop tool, a thinking level. Whether the Platform API accepts the namespace tool shape. |
| Anthropic key | A chat with a tool and a thinking level across two tool turns (signed thinking must be accepted); current thinking budget rules per model. |
| Speech servers (#25) | OpenAI-compatible (a local Speaches or faster-whisper server, and a cloud one) and Deepgram: phrase accuracy, `Test`, a wrong key, a stopped server (a visible error, no Whisper). |
| Streamed steps (#18) | On a real PC with `streamSteps` on: the time to the first input (`desktop-stream` rows: `firstStepMs`, `responseMs`) against off, a batch cut off by a stop or a dropped connection, a model that changes the batch at the end. |
| Live (#19) | `waveOut` start time and Stop latency on real hardware, real echo with speakers, a real OpenAI and a real Gemini session, the unknowns L1 to L18 (listed in the Live section of [BENCHMARK.md](BENCHMARK.md)). The Live code was built from API documents and fake sockets, so wire details may still need fixes. |

## Real speech fixture, not a microphone test

Linux x64 CPU, whisper.cpp 1.8.3, multilingual base model and Silero VAD. The resident C# decoder ran under Mono. A synthetic 2.01-second English sentence (“The library is open today”) was recognized again on 0.2.6. These timings are the earlier 0.2.5 baseline with five paired repeats, not a new speed comparison:

| Path | Decode times in milliseconds | Median |
| --- | --- | ---: |
| Already loaded | 1633, 1518, 1450, 1436, 1336 | 1450 |
| Fresh CLI per phrase | 2028, 1837, 1779, 1679, 1717 | 1779 |

The difference was 329 ms in this run. Resident startup cost another 507 ms and first decode took 1695 ms. This excludes microphone startup, the speech endpoint, UI, network and model response. It is not an end-to-end latency claim, a Windows benchmark or a comparison against another product.

Hum and silence produced no transcript. Two synthetic English phrases passed through the real queue and one resident decoder in order. The synthetic Persian sentence “سلام، حال شما چطور است؟” was **not** transcribed accurately (“علم آل شما چه تو رست”). That test checks UTF-8 transport, not accuracy. Review Persian drafts before sending. Synthetic energy-level tests cover a fan, resumed speech, a soft trailing correction, rejection, cancellation, overflow and expiry. They do not establish field accuracy.

## Speech latency experiments (#13)

Windows 11, Xeon W-2295 (18 cores, 36 logical), whisper.cpp 1.8.3 base model, the real `Voice` entry point with the resident `Decoder.cs` helper. Only the microphone was replaced: synthetic phrases (espeak-ng, plus Flite for "The library is open today") were fed in real time as 100 ms frames, Hands-free, fixed language. 9 English and 8 Persian phrases; a second set of 4+4 phrases had a hesitation of about 650-750 ms inside the command. Each switch was tested alone against today's value:

| Switch (`preferences.json` `speechTuning`) | Median `afterSpeechMs` en / fa | Text en / fa (word, char accuracy) | Phrases cut by a hesitation (en+fa, of 8) | Result |
| --- | ---: | --- | ---: | --- |
| Before: `handsFreeEnd` 8, `strategy` beam, `threads` 4 | 3079 / 3208 | 0.932, 0.967 / 0.095, 0.437 | 1 | — |
| (a) `handsFreeEnd: 6` | 2893 / 3034 | same / 0.120, 0.459 | 8 | Off: every hesitation became a second phrase (steers the first turn) |
| (b) `strategy: 'greedy'` | 2931 / 2920 | 0.884, 0.967 / 0.025, 0.426 | — | Off: lower text match in both languages |
| (c) `threads: 'auto'` (8 here) | 1975 / 2055 | identical text on every phrase | — | **Default**: about 1.1 s faster |

`'auto'` is half the logical processors (an estimate of the physical cores), at most 8, never below 4. It uses about 20% more CPU time per phrase, spread over more cores. A one-thread hashing probe in the same process did not slow down, also with the bench limited to 16 logical CPUs (−1018 ms there). No rejected, soft-tail or no-match results in any run. Decode-only checks agree (beam/4 vs 8 threads: 2673 vs 1576 ms, same text). Persian synthetic speech is weak for this model, so Persian numbers only show "not worse". (d) A quantized model was not tested: none is pinned or available offline. To restore the earlier thread count, set `"speechTuning":{"threads":4}` in the profile `preferences.json`.

## Repeat the checks

Follow [build steps](BOOTSTRAP.md). Without test fixtures, `npm test` skips four optional real speech tests. On Linux, use FFmpeg with Flite and set absolute paths for `GLIDE_TEST_WHISPER` (pinned Linux CLI), `GLIDE_TEST_MODEL` and `GLIDE_TEST_VAD` (verified model files). Compile `native/Decoder.cs` and `tests/decoder-native.cs` together with Mono `mcs` for the resident tests. Make the matching Linux shared library available to that test executable as `whisper.dll`, with its dependencies on the test loader path. Set `GLIDE_TEST_MONO`, `GLIDE_TEST_DECODER` and `GLIDE_TEST_ESPEAK` to the Mono runtime, test executable and espeak-ng. Set `GLIDE_SPEECH_BENCH=1` for five paired timings, then run `node --test tests/speech-real.test.mjs`. `GLIDE_SPEECH_STRATEGY` (`beam` or `greedy`) and `GLIDE_SPEECH_THREADS` (1-8) select one #13 setting for the run (default beam, 4). Do not replace the Windows release DLLs with Linux libraries.

## Package verification

The unsigned installer uses a 32-bit NSIS bootstrapper for a 64-bit application. The packaging checks compare the app archive to source, the pinned offline payload to its SHA-256 manifest and the installer’s decompressed blocks to unpacked files. They also check NSIS CRC, both ZIPs and their embedded source bytes. They verify integrity, not publisher identity or Windows behavior. Compare the installer with the delivery checksum from the extracted folder:

```powershell
Get-FileHash .\Glidebridge-0.2.6-Setup-x64.exe -Algorithm SHA256
```

## Still pending

[Windows acceptance and comparison](BENCHMARK.md): actual install/uninstall, account sign-in and entitlement, hosted search and usage receipts, audio quality on your PC, stop shortcut, Windows UI Automation, multi-monitor input and real task outcomes, and every Phase 3 item that needs a real key (model servers, API keys, speech servers, Live, streamed steps). No Windows or competitor performance result is implied.
