# Glidebridge

An independent Windows alternative to OpenAI Skydive. Talk or type to work with files, fill a form, or ask about your screen. Sign in with ChatGPT on an eligible plan. No API key.

**0.2.6 development preview · Windows 11 x64 · Noncommercial only**

Not an OpenAI product or a port of Skydive. Windows hardware and account testing is still required.

## Get started

1. If you received a trusted test ZIP, extract it and compare the installer's hash with `SHA256SUMS.txt`. Read the [bundled DevKit license](vendor/siwc/LICENSE). The installer is unsigned. No administrator access is needed. [Build from source](docs/BOOTSTRAP.md) if you prefer. Or install the newest published release in one line (it checks `SHA256SUMS.txt` first): `irm https://raw.githubusercontent.com/glidebridge-ai/glidebridge/main/tools/install.ps1 | iex`
2. Open **Glidebridge Offline Demo**. Try “Select the sample tab.” Nothing is sent or performed on your desktop.
3. In **Glidebridge**, choose **Try it safely** or **Preferences → Device check**. Test your mic and screen without signing in.
4. To use a live model, **Sign in** and approve ChatGPT plan usage.

## Talk or type

- **Microphone** writes an editable draft. Review names, numbers and Persian text before sending.
- **Hands-free** sends final transcripts. Its first instruction includes a screenshot. Microphone audio stays on your PC.
- **Stop** or the configured shortcut interrupts work. It cannot undo input already sent.

Use a disposable Windows profile for tests. Desktop and PowerShell tools have your ordinary Windows access, without per-step prompts. **This is not a sandbox.**

## Run from source

Needs Windows and Node.js 24 LTS (`nvm use` reads `.nvmrc`). On older Node, about 20 tests fail.

```powershell
npm ci          # install packages
npm test        # unit tests
npm run demo    # offline demo, no sign-in
npm start       # live mode; close the demo first
```

Voice needs the Whisper payload, which is not in Git: run `py -3 tools/restore-whisper.py` after installing a release, or fetch the pinned files with `tools/windows-inputs.py` (see [Windows CI](docs/CI.md)). Details in [Build](docs/BOOTSTRAP.md).

[Guide and upgrades](docs/GUIDE.md) · [Examples](docs/WORKFLOWS.md) · [Build](docs/BOOTSTRAP.md) · [Windows checks](docs/BENCHMARK.md) · [Tests and CI](docs/TESTING.md)
