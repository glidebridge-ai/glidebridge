# Glidebridge

An independent Windows alternative to OpenAI Skydive. Talk or type to work with files, fill a form, or ask about your screen. Sign in with ChatGPT on an eligible plan. No API key is needed. You can also add your own model server, an API key, a speech server or Live voice (all optional).

**0.2.6 development preview · Windows 11 x64 · Noncommercial only**

Not an OpenAI product or a port of Skydive. Windows hardware and account testing is still required.

## What you need

- **Windows 11 x64.** No Node.js and no administrator access are needed to install a release.
- **A ChatGPT account that can share plan usage, or another model.** By default you sign in with ChatGPT and the work uses your plan allowance. Glidebridge never switches to paid API billing by itself. Which plans and regions can connect is decided by OpenAI, so check [OpenAI's page on the preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). Instead, or as well, you can add a model server under **Preferences → Models**: one on your PC (for example Ollama or LM Studio), another Chat Completions server, or an OpenAI or Anthropic API key.
- **Speech needs nothing extra.** The speech model is in the installer and runs on your PC. There is no download later. It needs an x64 CPU with AVX2/FMA/F16C ([details](docs/GUIDE.md)). Speech goes online only if you add a speech server or turn on Live voice.
- **Live voice (optional)** needs an OpenAI or Google Gemini API key.
- **A model with image support** for screen tasks and Hands-free.

## How it works

```mermaid
flowchart LR
  A["You speak or type"] --> B["Local Whisper<br/>(on your PC)"]
  B --> C["ChatGPT model"]
  C --> D["Tools: PowerShell, screenshots,<br/>mouse and keyboard with local checks"]
  D --> E["Result in chat or widget"]
```

- By default your voice is turned into text on your PC. Only the text goes to the model. (A speech server or Live voice is different: see below.)
- The model can only act through its declared tools. Text in a reply never starts an action.
- Before input is sent, Glidebridge checks locally that the screen, window and cursor still match what the model saw.
- After a batch of mouse and keyboard steps you get one view of the result, so the model can check what happened.

## Hands-free in 30 seconds

1. Sign in, pick a model with image support, and close private windows.
2. Click **Hands-free**, read the notice and start. A small widget replaces the main window.
3. Wait for **listening**, then say one clear request. Your first request includes one screenshot.
4. The widget shows the end of the reply. If the model needs a choice, it shows a short question with buttons for up to 60 seconds. Click one, or answer in your own words.
5. The microphone hears the whole room. If you were not talking to Glidebridge, the widget says **Not for me**. Say "Glide" or "Glidebridge" to be sure it is for you.
6. **Stop** or the shortcut (default Ctrl+Alt+Backspace) ends everything.

## What leaves your PC

- **Sent to OpenAI (ChatGPT sign-in):** your messages, earlier chat items, tool output, and the screenshots the model takes. This is subject to OpenAI's terms.
- **Sent to a model server you added:** the same text and screenshots go to that server only when you choose one of its models. A server on this PC stays on this PC. A server on another address must use https and needs the remote setting. The OpenAI and Anthropic API keys send them to those companies.
- **Sent to a speech server you added and chose:** the audio of each finished phrase. Nothing else.
- **Sent to the Live provider while Live is on:** your microphone audio, and the screenshots the model takes. Nothing is sent when Live is off.
- **Stays on your PC:** microphone audio (with the default Whisper engine), speech recognition, your chats, files and workspace (under `%APPDATA%\Glidebridge`), usage counts, and logs. Glidebridge does not upload logs.
- **Keys:** API keys are encrypted with Windows (`safeStorage`) and are write-only. You can replace or remove a key, but Glidebridge never shows it again.
- Screenshots are kept encrypted on disk in the same chat and can be sent again in later requests of that chat. See [What is sent and stored](docs/GUIDE.md).

## Safety

- Before a risky step that you did not clearly ask for (send, publish, order, pay, submit, delete) the model asks with short choices.
- A special **agent cursor** shows while Glidebridge is acting. It goes back to your normal cursor when the batch ends, on Stop, and on exit. If the app was killed, it is restored at the next start.
- **Stop** (button or global shortcut) cancels input and the microphone first. It cannot undo input that was already sent.
- Glidebridge's own windows are hidden from its screenshots and cannot be clicked by the model.
- **This is not a sandbox.** PowerShell and desktop tools run with your normal Windows access. Use a disposable Windows profile for tests.

## FAQ

- **Do I need an API key?** No. Sign in with ChatGPT. A key is only needed for the optional OpenAI or Anthropic models, a cloud speech server, or Live voice.
- **Does it hear me all the time?** Only when you turn on the microphone, Hands-free or Live. With the default engine, audio is decoded on your PC and is not saved. With a speech server or Live, audio goes online while it is on.
- **Does it watch my screen?** No. It takes a screenshot only for a desktop task you asked for, and once for your first Hands-free request. There is no video or continuous capture.
- **Can it undo a mistake?** No. There is no rollback.
- **Can I use it at work or for a product?** No. The bundled DevKit is for noncommercial use only.

## Optional: more models, speech servers and Live voice

- **Models:** **Preferences → Models → Add server**. Messages and screenshots go to the server you add. Use a model that accepts images for screen tasks.
- **Thinking level:** a list next to the model button, for models that offer it ([Guide](docs/GUIDE.md)).
- **Speech servers:** **Preferences → Voice → Speech engine**. On-device Whisper stays the default and Glidebridge never falls back to it by itself.
- **Start desktop steps early:** off by default. **Preferences → Desktop**. The model's first desktop batch starts while it is still being written; each step is checked first. See the [Guide](docs/GUIDE.md) for the risk.
- **Live voice:** click **Live**, read the notice and talk. Needs an OpenAI or Google Gemini key. It ends at the time limit, after 2 minutes of no activity, or on Stop. It does not reconnect.
- Still future: more on-device speech models and an overlay companion.

## Get started

1. If you received a trusted test ZIP, extract it and compare the installer's hash with `SHA256SUMS.txt`. Read the [bundled DevKit license](vendor/siwc/LICENSE). The installer is unsigned. No administrator access is needed. [Build from source](docs/BOOTSTRAP.md) if you prefer. Or install the newest published release in one line (it checks `SHA256SUMS.txt` first): `irm https://raw.githubusercontent.com/glidebridge-ai/glidebridge/main/tools/install.ps1 | iex`
2. Open **Glidebridge Offline Demo**. Try “Select the sample tab.” Nothing is sent or performed on your desktop.
3. In **Glidebridge**, choose **Try it safely** or **Preferences → Device check**. Test your mic and screen without signing in.
4. To use a live model, **Sign in** and approve ChatGPT plan usage.

## Talk or type

- **Microphone** writes an editable draft. Review names, numbers and Persian text before sending.
- **Hands-free** sends final transcripts. Its first instruction includes a screenshot. With the default speech engine, microphone audio stays on your PC.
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
