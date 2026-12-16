# What was tested

**0.2.5 · Electron 42.11.4 · Windows x64 private preview**

## Automated verification on Linux

- **131 Node tests passed, none skipped** with the optional speech fixtures present. A separate reviewer repeated the suite. This includes deterministic tests that simulate the model, microphone, display and timing, plus four optional tests exercising a real local CPU decoder.
- **Fresh and migrated profiles** ran through the actual headless Electron Offline Demo. This covers separate widget IPC and Stop/Restore, stop-key settings, chat search and naming, voice queue and expiry UI, first spoken screenshot, typed messages without automatic capture, citations, trace comparisons and media continuity. Model, account, OS input and hardware are simulated. The Windows ZIP also contains these demonstration screenshots under `docs`; no user session or personal audio is included.
- Additional isolated renderer checks exercised compact, light/dark, English and right-to-left content, keyboard navigation, receipts and widget state. The visuals are not Windows screenshots.
- Intercepted outgoing requests verified authorized image bytes and positions across tool follow-ups, text, restart and compaction. Separate tests cover cache counters, request prefix comparisons, omitted trace ranges, media tampering, no other chat’s media, tool cancellation and no fallback to other providers.
- Mono compiled the Windows helpers and practice form. Local fixtures exercise geometry, protected masks, crop origins, editable-control matching with a **simulated** provider and comparison of matching screenshot regions. Windows UI Automation, Windows audio, PowerShell and actual input routing were **not** exercised.

## Real speech fixture, not a microphone test

Linux x64 CPU, whisper.cpp 1.8.3, multilingual base model and Silero VAD. The resident C# decoder ran under Mono. A synthetic 2.01-second English sentence (“The library is open today”) was recognized. In a single run with five paired repeats:

| Path | Decode times in milliseconds | Median |
| --- | --- | ---: |
| Already loaded | 1633, 1518, 1450, 1436, 1336 | 1450 |
| Fresh CLI per phrase | 2028, 1837, 1779, 1679, 1717 | 1779 |

The difference was 329 ms in this run. Resident startup cost another 507 ms and first decode took 1695 ms. This excludes microphone startup, the speech endpoint, UI, network and model response. It is not an end-to-end latency claim, a Windows benchmark or a comparison against another product.

Hum and silence produced no transcript. Two synthetic English phrases passed through the real queue and one resident decoder in order. The synthetic Persian sentence “سلام، حال شما چطور است؟” was **not** transcribed accurately (“علم آل شما چه تو رست”). That test checks UTF-8 transport, not accuracy. Review Persian drafts before sending. Synthetic energy-level tests cover a fan, resumed speech, a soft trailing correction, rejection, cancellation, overflow and expiry. They do not establish field accuracy.

## Repeat the checks

Follow [build steps](BOOTSTRAP.md). Without test fixtures, `npm test` skips four optional real speech tests. On Linux, use FFmpeg with Flite and set absolute paths for `GLIDE_TEST_WHISPER` (pinned Linux CLI), `GLIDE_TEST_MODEL` and `GLIDE_TEST_VAD` (verified model files). Compile `native/Decoder.cs` and `tests/decoder-native.cs` together with Mono `mcs` for the resident tests. Make the matching Linux shared library available to that test executable as `whisper.dll`, with its dependencies on the test loader path. Set `GLIDE_TEST_MONO`, `GLIDE_TEST_DECODER` and `GLIDE_TEST_ESPEAK` to the Mono runtime, test executable and espeak-ng. Set `GLIDE_SPEECH_BENCH=1` for five paired timings, then run `node --test tests/speech-real.test.mjs`. Do not replace the Windows release DLLs with Linux libraries.

## Package verification

The unsigned installer uses a 32-bit NSIS bootstrapper for a 64-bit application. The packaging checks compare the app archive to source, the pinned offline payload to its SHA-256 manifest and the installer’s decompressed blocks to unpacked files. They also check NSIS CRC, both ZIPs and their embedded source bytes. They verify integrity, not publisher identity or Windows behavior. Compare the installer with the delivery checksum from the extracted folder:

```powershell
Get-FileHash .\Glidebridge-0.2.5-Setup-x64.exe -Algorithm SHA256
```

## Still pending

[Windows acceptance and comparison](BENCHMARK.md): actual install/uninstall, account sign-in and entitlement, hosted search and cache receipts, audio quality on your PC, stop shortcut, Windows UI Automation, multi-monitor input and real task outcomes. No Windows or competitor performance result is implied.
