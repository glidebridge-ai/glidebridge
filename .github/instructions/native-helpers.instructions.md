---
applyTo: "native/**,tests/*.cs"
---

# Native C# Helpers

## TL;DR
The C# helpers in `native/` are plain source files. Windows PowerShell compiles them at run time with `Add-Type`. There is no build step.
- Each helper runs inside a PowerShell child. The JS module that spawns it owns the script and the protocol.
- Write C# 5 only (the PowerShell 5.1 compiler). Do not use newer syntax.
- Resident helpers start with a magic hello string, then a fixed protocol. Change the `.cs` file and its JS side together.
- **Open the full file when:** you edit `native/*.cs` or `tests/*.cs`, add a helper or a protocol, or check the C# 5 compile.

## Overview
`native/` holds the Windows-only code: desktop capture and input, microphone, whisper decoder, SAPI speech and waveOut playback. JS starts it through `powershell.exe` and `Add-Type -LiteralPath <file>.cs`. The JS side is in `app/`. The `.cs` files are never compiled ahead of time or shipped as an exe.

## Where to Look
| Question / task | Start here |
|---|---|
| Where is `nativeDir` chosen? | `app/main.mjs` (`nativeDir`) |
| Which files are compiled for the resident desktop helper? | `app/desktop-host.mjs` (`DesktopHost`, `Add-Type` in its boot script) |
| Desktop frame loop, ops, idle exit | `native/Host.cs` (`GlideHost`) |
| Takeover hooks | `native/Hooks.cs` (`GlideHooks`) |
| Capture, input, layout | `native/Desktop.cs` (`GlideDesktop`) |
| UI Automation editable check | `native/Editable.cs` (`GlideEditable`) |
| Front-window control list | `native/Elements.cs` (`GlideElements`) |
| One-shot desktop fallback | `app/windows.mjs` (`Windows`) |
| Microphone capture | `native/Mic.cs` (`GlideMic`), `app/voice.mjs` (`Voice`, `MIC_SCRIPT`) |
| Whisper decoder child | `native/Decoder.cs` (`GlideDecoder`), `app/voice-worker.mjs` (`openDecoder`) |
| Spoken replies (SAPI) | `native/Speak.cs` (`GlideSpeak`), `app/speech-out.mjs` (`SpeechOut`) |
| Live audio playback | `native/Play.cs` (`GlidePlay`), `app/speaker.mjs` (`Speaker`) |

**Search scope:** `native/*.cs`, `tests/*.cs`, and the spawn scripts in the JS modules above. Skip `native/whisper` (binary payload).

## Architecture
`app/main.mjs` sets `nativeDir` to `process.resourcesPath` + `native` when `app.isPackaged` (resources\native in the packaged app). Otherwise it uses the repo `native/`. How the folder is packaged: [release-packaging](release-packaging.instructions.md). `Windows`, `DesktopHost`, `Voice`, `SpeechOut` and `Speaker` take `nativeDir` in their constructor. `DesktopHost` hands the folder to its script (`GLIDE_DESKTOP_DIR`); the others join the `.cs` name in JS. `openDecoder` gets the `native/Decoder.cs` path from `Voice`.

| `.cs` file (class) | Loaded by | How |
|---|---|---|
| `native/Desktop.cs` (`GlideDesktop`), `native/Host.cs` (`GlideHost`), `native/Hooks.cs` (`GlideHooks`) | `app/desktop-host.mjs` | One `Add-Type` with the three paths |
| `native/Editable.cs` (`GlideEditable`), `native/Elements.cs` (`GlideElements`) | `app/desktop-host.mjs` | Separate `Add-Type` calls, each in its own try. A failure leaves that part null; the helper still runs |
| `native/Desktop.cs`, `native/Editable.cs`, `native/Elements.cs` | `app/windows.mjs` | One-shot script per request (fallback when there is no resident helper) |
| `native/Mic.cs` (`GlideMic`) | `app/voice.mjs` | `GLIDE_MIC_SOURCE` |
| `native/Decoder.cs` (`GlideDecoder`) | `app/voice-worker.mjs` | `GLIDE_DECODER_SOURCE`, with `GLIDE_SPEECH_ASSETS` as the whisper folder |
| `native/Speak.cs` (`GlideSpeak`) | `app/speech-out.mjs` | `GLIDE_SPEAK_SOURCE`, references `System.Speech` |
| `native/Play.cs` (`GlidePlay`) | `app/speaker.mjs` | `GLIDE_PLAY_SOURCE` |

Resident children and their protocols. The hello string comes first; the JS side checks it.

| Hello | Child | JS side | Framing |
|---|---|---|---|
| `GBDESK01` | desktop helper (`GlideHost`) | `app/desktop-host.mjs` (`HELLO`) | 4-byte little-endian length + UTF-8 JSON, both ways. Request `{id, op, ...}`, reply `{id, ok, value \| error, code?, effect?}`; a frame without `id` is an event (`app/desktop-host.mjs` header). How the JS side uses it: [desktop-actions](desktop-actions.instructions.md) |
| `GBMIC01` | microphone (`GlideMic`) | `app/voice.mjs` (`MAGIC`) | Hello line, then PCM frames |
| `GBSTT01` | whisper decoder (`GlideDecoder`) | `app/voice-worker.mjs` (`HELLO`) | Hello line, then the decoder protocol. Details: [voice-speech](voice-speech.instructions.md) |
| `GBTTS01` | speech (`GlideSpeak`) | `app/speech-out.mjs` (`HELLO`) | Line protocol: `GBTTS01 <langs>`, then commands `S`/`C` and replies `B`/`E`/`X`/`N`/`F` |
| `GBPLAY01` | playback (`GlidePlay`) | `app/speaker.mjs` (`HELLO`) | Stdin frames `A` audio, `M` mark, `C` clear, `Q` quit; stdout `P <ms>` position. Details: [live-mode](live-mode.instructions.md) |

The exact frame layouts are in the header comments of `native/Host.cs`, `native/Speak.cs` and `native/Play.cs`. `docs/ENGINEERING.md` also describes them.

## Patterns & Conventions
- **C# 5 only.** No `$""`, `?.`, `nameof`, expression-bodied members or `out var`. The shipped compiler is the one in Windows PowerShell 5.1. The header of `native/Play.cs` says "Keep C# 5 compatible", and every compile check in `docs/TESTING.md` and the `tests/*.cs` headers uses `langversion:5`.
- Classes are `public static class Glide<Name>`, with no namespace. JS calls them like `[GlideHost]::Run(...)` or `[GlideMic]::Capture()`.
- The mic, decoder, speech and playback scripts get the `.cs` path in an environment variable (`GLIDE_MIC_SOURCE`, `GLIDE_DECODER_SOURCE`, `GLIDE_SPEAK_SOURCE`, `GLIDE_PLAY_SOURCE`). The resident desktop helper gets the folder in `GLIDE_DESKTOP_DIR` and joins fixed file names. The one-shot desktop script gets the paths in its JSON request on stdin (`source`, `editableSource`, `elementsSource`). Paths never go on the command line. Scripts run with `-NoProfile` and `ErrorActionPreference='Stop'`; any failure exits with a code.
- The desktop, decoder, speech and playback children exit when their stdin closes (the desktop helper also after its idle limit, `GLIDE_DESKTOP_IDLE_MS`). The microphone child does not read stdin: `Voice` kills it, and `GlideMic.Capture` stops by itself after 20 minutes (`VOICE_LIMIT_MS` in `app/voice.mjs`).
- The desktop helper script exits with 126 when it runs as Administrator and with 3 if the main compile fails. What the JS side does then (fallback): [desktop-actions](desktop-actions.instructions.md).
- **Adding a helper.** Nothing loads a new `.cs` file by itself. Add a JS owner module in `app/` that takes `nativeDir` in its constructor, joins the file name, and starts a spawn script that runs `Add-Type -LiteralPath $env:GLIDE_<NAME>_SOURCE` (see `app/speaker.mjs`). Keep the class `public static class Glide<Name>` and C# 5. Compile check: the `native/Play.cs` command under Build & Test, with your file.
- Keep the JS hello constant and the `.cs` hello string equal. Change both in one commit, and update the matching fake-child tests.
- `native/whisper` holds the git-ignored binary payload; tracking, restore and checks: [release-packaging](release-packaging.instructions.md), [voice-speech](voice-speech.instructions.md).

## Build & Test
No build. Check by compiling with `csc` and `/langversion:5` (commands are copied from `docs/TESTING.md` and the test headers; run from the repo root):
- Desktop (`docs/TESTING.md`): `& 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /langversion:5 /r:System.Drawing.dll /out:$env:TEMP\gb-wn.exe native\Desktop.cs tests\windows-native.cs`, then run the exe (exit 0).
- Resident helper: compile `native/Desktop.cs`, `native/Editable.cs`, `native/Host.cs`, `native/Hooks.cs` and `native/Elements.cs` together. Add `/r:System.Drawing.dll`, `/r:System.Web.Extensions.dll` and the three WPF DLLs.
- Speak: `/target:library` with `/r:` the GAC `System.Speech.dll` (full line in `docs/TESTING.md`).
- Play: `csc.exe /nologo /langversion:5 /target:library /out:%TEMP%\play.dll native\Play.cs`. It only compiles.
- Mono (Linux): `mcs -langversion:5 ...` in the headers of `tests/windows-native.cs`, `tests/windows-editable.cs` (`-define:TEST_UIA`) and `tests/windows-play.cs`.
- Real helper, passive tests: see [testing-demo](testing-demo.instructions.md).
- `tests/*.cs` are test or benchmark sources, never shipped:
  - `tests/decoder-native.cs`: compile together with `native/Decoder.cs`.
  - `tests/practice-form.cs`: local benchmark form.
  - `tests/windows-elements.cs`: real Windows, passive.
  - `tests/windows-play.cs`: compile-only check of `native/Play.cs`.
  - `tests/windows-overlay.cs`: real Windows; opens two small windows of its own for about a second and checks that `OwnClips` and `PointWindow` look through a named click-through overlay (compile command in its header, with `/r:System.Windows.Forms.dll`).
- More on JS tests: [testing-demo](testing-demo.instructions.md).

## Important Notes
- `native/Voice.cs` (`GlideVoice`, uses `System.Speech.Recognition`) has no loader: no file in `app/`, `tools/`, `tests/` or `docs/` names it. It still ships, because the whole `native` folder is packaged and `tools/verify-package.cjs` accepts any `native/<name>.cs`. Do not copy its pattern; ask before deleting it.
- A crash or timeout of the desktop helper during input gives `dispatch-unverified` and is never retried. This is the JS side; see [desktop-actions](desktop-actions.instructions.md).
- Keep helper environments minimal. The playback script sets only `SystemRoot`, `WINDIR`, `PATH`, `TEMP`, `TMP` and its `GLIDE_*` variable. Do the same for new children.
- Raw audio and screenshots must not be written to disk by helpers, except the test-only `GLIDE_SPEAK_WAV` option in `native/Speak.cs`.

## See Also
- Root map: [../copilot-instructions.md](../copilot-instructions.md)
- [desktop-actions](desktop-actions.instructions.md), [voice-speech](voice-speech.instructions.md), [live-mode](live-mode.instructions.md)
- [testing-demo](testing-demo.instructions.md), [release-packaging](release-packaging.instructions.md)
