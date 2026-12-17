# What was tested

**0.2.6 development preview · Electron 42.11.4 · Windows x64**

## Automated verification on Linux

- **154 Node tests passed, none skipped** with the optional speech fixtures present. The independent review passed the default suite with four optional tests skipped. Most tests simulate the model, microphone and desktop; four optional tests exercise a real local CPU decoder.
- **Fresh and migrated profiles** ran through the actual headless Electron Offline Demo. It checked isolated display and mic rehearsal, Stop without chat or provider writes, first reply text rendered during the open request, and separately labeled run timings. The demo also covered retained images, trace comparisons, the simulated tool loop and the hands-free widget. Its model, account and hardware are simulated.
- Separate renderer tests exercised visible levels and transcripts, Stop/close, compact, light/dark, right-to-left content, keyboard navigation and receipts. The demonstration PNGs in the test ZIP are rendered on Linux, not Windows.
- Intercepted requests verified that authorized image bytes and positions stay stable before compaction. Tests also cover cache counters, omitted trace ranges, media isolation, tool cancellation and no switch to another provider.
- The previously Mono-compiled Windows helpers exercise geometry and editable-control matching with a simulated provider. The new adapter fixture checks a metadata-only sample and confirms the prior action anchor is not changed. Native Windows UI Automation, audio, PowerShell and input were not exercised.
- Eight Python bootstrap guard tests and pinned `actionlint` passed. Publisher ZIPs passed digest and layout checks. The [Windows CI recipe](CI.md) is ready to run, but no GitHub or real Windows run is part of this local report.

## Phase 1 checks (Windows PC, Node 24)

- `npm test`: 204 tests, 200 passed, 4 optional real-speech tests skipped, 0 failed. `tests/ask.test.mjs` is new (8 tests: schema and main-assistant-only, chat-mode waiting, click and typed answers, Stop, hands-free click answer, `ask_close`, replacement, 60 s expiry). Other test files were extended for JPEG/PNG capture, capture series, automatic view, `[not-for-me]` and the widget reply length.
- `npm run test:ui` and `npm run test:ui -- --migrated` (headless Electron Offline Demo) both pass, including the question card and the hands-free widget.
- C# 5 check on Windows without Mono: `& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /r:System.Drawing.dll /out:$env:TEMP\gb-wn.exe native\Desktop.cs tests\windows-native.cs`, then run the EXE (exit 0). `/target:library` on `native/Desktop.cs` also compiles.
- Real Windows PC, passive or one-off scripts (not part of `npm test`): a real JPEG capture (quality 70) was about 3 times smaller than the same PNG; a real capture series returned one grid plus one final frame; the agent cursor was set, **stayed after the process exited**, and was restored by the restore path. That is why the marker, quit and start restore paths exist.
- Not yet run on a real PC: agent cursor during a real batch, Stop, quit and kill-then-restart paths, the widget question, `[not-for-me]` with side talk, automatic view after real input. See [BENCHMARK.md](BENCHMARK.md).

## Real speech fixture, not a microphone test

Linux x64 CPU, whisper.cpp 1.8.3, multilingual base model and Silero VAD. The resident C# decoder ran under Mono. A synthetic 2.01-second English sentence (“The library is open today”) was recognized again on 0.2.6. These timings are the earlier 0.2.5 baseline with five paired repeats, not a new speed comparison:

| Path | Decode times in milliseconds | Median |
| --- | --- | ---: |
| Already loaded | 1633, 1518, 1450, 1436, 1336 | 1450 |
| Fresh CLI per phrase | 2028, 1837, 1779, 1679, 1717 | 1779 |

The difference was 329 ms in this run. Resident startup cost another 507 ms and first decode took 1695 ms. This excludes microphone startup, the speech endpoint, UI, network and model response. It is not an end-to-end latency claim, a Windows benchmark or a comparison against another product.

Hum and silence produced no transcript. Two synthetic English phrases passed through the real queue and one resident decoder in order. The synthetic Persian sentence “سلام، حال شما چطور است؟” was **not** transcribed accurately (“علم آل شما چه تو رست”). That test checks UTF-8 transport, not accuracy. Review Persian drafts before sending. Synthetic energy-level tests cover a fan, resumed speech, a soft trailing correction, rejection, cancellation, overflow and expiry. They do not establish field accuracy.

## Repeat the checks

Follow [build steps](BOOTSTRAP.md). Without test fixtures, `npm test` skips four optional real speech tests. On Linux, use FFmpeg with Flite and set absolute paths for `GLIDE_TEST_WHISPER` (pinned Linux CLI), `GLIDE_TEST_MODEL` and `GLIDE_TEST_VAD` (verified model files). Compile `native/Decoder.cs` and `tests/decoder-native.cs` together with Mono `mcs` for the resident tests. Make the matching Linux shared library available to that test executable as `whisper.dll`, with its dependencies on the test loader path. Set `GLIDE_TEST_MONO`, `GLIDE_TEST_DECODER` and `GLIDE_TEST_ESPEAK` to the Mono runtime, test executable and espeak-ng. Set `GLIDE_SPEECH_BENCH=1` for five paired timings, then run `node --test tests/speech-real.test.mjs`. Do not replace the Windows release DLLs with Linux libraries.

## Prompt cache probe

Close Glidebridge first, then run `npx electron tools/cache-probe.mjs [model] [rounds]` on Windows with a signed-in live profile. It sends real requests (they count against usage) with and without `prompt_cache_key`, and with `prompt_cache_retention: "24h"`, and prints one JSON line per request with input and cached tokens. A random nonce starts each prompt, so shared prefixes from other chats are not counted. Result on 2026-12-16 (Terra and Sol, 4 rounds, no web search): append-only input, `prompt_cache_key` accepted but 0 cached tokens with or without it; `24h` retention rejected with HTTP 400. The app sends the key and never sends retention.

## Package verification

The unsigned installer uses a 32-bit NSIS bootstrapper for a 64-bit application. The packaging checks compare the app archive to source, the pinned offline payload to its SHA-256 manifest and the installer’s decompressed blocks to unpacked files. They also check NSIS CRC, both ZIPs and their embedded source bytes. They verify integrity, not publisher identity or Windows behavior. Compare the installer with the delivery checksum from the extracted folder:

```powershell
Get-FileHash .\Glidebridge-0.2.6-Setup-x64.exe -Algorithm SHA256
```

## Still pending

[Windows acceptance and comparison](BENCHMARK.md): actual install/uninstall, account sign-in and entitlement, hosted search and cache receipts, audio quality on your PC, stop shortcut, Windows UI Automation, multi-monitor input and real task outcomes. No Windows or competitor performance result is implied.
