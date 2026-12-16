# Glidebridge

Glidebridge is an independent Windows alternative to OpenAI Skydive. Talk or type to ask it to inspect a file, fill a form, or explain what is on your screen.

**Sign in with ChatGPT. No API key required.** Availability depends on your ChatGPT plan and model.

**0.2.5 · Windows 11 x64 · Noncommercial preview**

Independent, noncommercial project. Not an OpenAI product. The installer is unsigned. Live Windows and ChatGPT account tests are still pending.

## Quick start

1. Extract the Windows ZIP. Upgrading? Close both modes, back up `%APPDATA%\Glidebridge` and `%APPDATA%\Glidebridge Demo`, then uninstall the previous version.
2. Check `SHA256SUMS.txt`, read the [bundled DevKit license](vendor/siwc/LICENSE), and run **Glidebridge-0.2.5-Setup-x64.exe** if trusted. No administrator access required.
3. Open **Glidebridge Offline Demo** from Start. Try “Select the sample tab.” It simulates the whole task.
4. For real work, open **Glidebridge**, choose **Sign in**, allow ChatGPT plan usage and select a model. No API key or separate paid fallback.

## Your first task

Use a test profile with no sensitive files or windows. PowerShell and desktop actions run with your Windows permissions, without per-command approval. **This is not a sandbox.**

- **Microphone** writes an editable draft. Choose your language in Preferences. Review names and Persian text carefully.
- **Hands-free** sends finalized text automatically. The first instruction includes a screenshot. Audio stays local; text and shared images go to OpenAI.
- **Stop** or **Ctrl+Alt+Backspace** interrupts work. Check the active shortcut in Preferences. Stop cannot undo completed actions.

No speech? Check the default input and microphone permissions, then try **English** or **Persian** instead of Automatic.

## Run from source

Needs Windows and Node.js 24 LTS.

```powershell
npm ci          # install packages
npm test        # unit tests
npm run demo    # offline demo, no sign-in
npm start       # live mode; close the demo first
```

Voice needs the Whisper payload, which is not in Git: install a release, then run `py -3 tools/restore-whisper.py`. Details in [Build](docs/BOOTSTRAP.md).

[User guide](docs/GUIDE.md) · [Examples](docs/WORKFLOWS.md) · [Build](docs/BOOTSTRAP.md) · [Windows checks](docs/BENCHMARK.md) · [Test results](docs/TESTING.md)
