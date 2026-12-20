# Glidebridge

![Glidebridge in action: it opens a lake photo, plans a route to Alpine Lake in Maps and schedules the trip. Talk to your Windows PC. It does the work.](media/glidebridge-alpine.webp)

An independent Windows alternative to OpenAI Skydive. Talk or type to work with files, fill a form, or ask about your screen. Sign in with ChatGPT on an eligible plan. No API key is needed. You can also add your own model server, an API key, a speech-to-text model or Live voice (all optional).

**0.5.0 development preview · Windows 11 x64 · MIT code, noncommercial ChatGPT DevKit inside**

Not an OpenAI product or a port of Skydive. Windows hardware and account testing is still required.

## Why Glidebridge

Glidebridge is made for real work on a Windows PC, with the models you choose. Here is how it compares with the ChatGPT desktop app and with freefall, another voice and screen agent.

| | Glidebridge | ChatGPT desktop app | freefall |
| --- | --- | --- | --- |
| Models you can use | ChatGPT sign-in, OpenAI, Anthropic (Claude), Azure, OpenRouter, Groq, company gateways, and local models (Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, or any Chat Completions, Responses or Anthropic Messages server). Gemini for Live voice only. | ChatGPT models only | OpenAI, Anthropic, Gemini, OpenRouter and local models; a ChatGPT plan through your Codex CLI, with no tools |
| Usage limits | Glidebridge adds no message quota. Limits come only from your provider or plan. Local models have no per-message cost. | The message limits of your plan | Set by the provider you choose |
| Separate chats and tasks | Every chat has its own history, working folder, files, workers and usage, so tasks do not mix | Separate chats, but they share one account-wide memory and have no working folder, files or tools of their own on your PC | No separate chats or per-chat history |
| Working folder and PowerShell | PowerShell runs in the chat's folder (not a sandbox) | No local working folder or shell | No shell tool |
| Desktop control on Windows | Mouse and keyboard, with local checks before each step | Not on your Windows desktop | Preview: dry run by default, mouse and keyboard (drive) mode refused, not yet run on a real Windows desktop |
| Speech-to-text on your PC | Whisper is built in; a server model only if you choose one | Voice goes to OpenAI | Optional local Whisper server that you install |
| Live voice | Yes (OpenAI, Azure, Gemini), plus Hands-free | Yes (Voice mode) | Yes |
| Worker agents | Up to 4 background PowerShell workers | No | No |
| Jobs from other AI apps (MCP server) | Yes. Claude Code, VS Code or any MCP app gives a job in plain words. Glidebridge's own agent does it on the PC (model, PowerShell, desktop with checks) and sends back progress, questions and the result. One app can control several PCs. | No | Has an MCP server (not compared in detail) |
| Skills | Local `SKILL.md` folders | No local skill folders | No |
| Offline demo | Yes (**Glidebridge Offline Demo**) | No | Yes (Demo model) |
| Privacy and local data | Chats, files and logs stay on your PC. The request trace is off by default. Keys and images are encrypted by Windows. | Chats are kept in your OpenAI account | Keys in the macOS Keychain |
| Platform | Windows 11 x64 | Windows, macOS, web, mobile | macOS 14+ on Apple silicon; Windows and Linux in preview |
| License | MIT. The bundled ChatGPT sign-in DevKit (`vendor/siwc`) is noncommercial only | Proprietary | MIT |

Comparison as of December 2026; freefall 0.2.0. freefall is stronger on macOS and has an MIT license, an MCP server and Guide and Background modes.

**Why it matters**

- **Your choice of model.** Use a free local model for private work and Claude or GPT for hard tasks. Change the model at any time.
- **No extra quota.** Glidebridge does not count your messages. Only your provider or plan sets usage limits.
- **One chat per task.** A report, a code fix and a trip plan each keep their own folder, files and history.
- **Made for Windows.** It works on your desktop with checks before each step, and your speech stays on your PC by default.
- **A helper for your other AI apps.** Your coding assistant can hand a Windows job to Glidebridge, on this PC or on other PCs. See [Control Glidebridge from other AI apps (MCP)](#control-glidebridge-from-other-ai-apps-mcp).

## What you need

- **Windows 11 x64.** No Node.js and no administrator access are needed to install a release.
- **A ChatGPT account that can share plan usage, or another model.** By default you sign in with ChatGPT and the work uses your plan allowance. Glidebridge never switches to paid API billing by itself. Which plans and regions can connect is decided by OpenAI, so check [OpenAI's page on the preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). Instead, or as well, you can add a model server under **Preferences → Models & servers**: one on your PC (for example Ollama or LM Studio), another Chat Completions server, or an OpenAI or Anthropic API key.
- **Speech needs nothing extra.** The speech model (Whisper base) is in the installer and runs on your PC. A larger, more accurate but slower model (Whisper large-v3-turbo, 574 MB) is an optional download under **Preferences → Models & servers → On this PC**; it is downloaded only when you choose it and checked with a SHA-256 fixed in the app. It needs an x64 CPU with AVX2/FMA/F16C ([details](docs/GUIDE.md)). Speech goes online only if you choose a speech-to-text model on a server or turn on Live voice.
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

- By default your voice is turned into text on your PC. Only the text goes to the model. (A speech-to-text model on a server or Live voice is different: see below.)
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

## Control Glidebridge from other AI apps (MCP)

Glidebridge is also an **MCP server**. MCP (Model Context Protocol) is a standard way for AI apps to use tools. With it, another AI app (for example Claude Code or GitHub Copilot in VS Code) can give Glidebridge a job in plain words. Glidebridge's own agent does the job on the PC: it uses your chat model, PowerShell and the desktop tools, with the same local checks as always. The app gets progress while it works, and the result at the end.

Run Glidebridge on several PCs, and one app can control all of them.

```mermaid
flowchart LR
  C["MCP app<br/>(Claude Code, VS Code, other AI app)"]
  subgraph PC1["PC 1: Glidebridge"]
    S1["MCP server<br/>(key needed)"] --> A1["Glidebridge agent<br/>chat model, PowerShell,<br/>desktop with checks"]
  end
  subgraph PC2["PC 2: Glidebridge"]
    S2["MCP server"] --> A2["Glidebridge agent"]
  end
  C -- "ask: a job in plain words" --> S1
  C -- "ask" --> S2
  A1 -. "progress, questions, result" .-> C
  A2 -. "result" .-> C
```

**Set it up**

1. Open **Preferences → MCP server** and turn it **On**. It is off by default.
2. Keep **Address: This PC only** if the app runs on the same PC. Choose **Network** only to control this PC from another PC (see the warning below).
3. Choose the app under **Copy app setup** and click the button. Glidebridge makes a key if there is none. Paste the setup into your app.

Claude Code (one command; `<key>` is your key):

```powershell
claude mcp add --transport http glidebridge http://127.0.0.1:7777/mcp --header "Authorization: Bearer <key>"
```

VS Code (`.vscode/mcp.json`):

```json
{
  "servers": {
    "glidebridge": {
      "type": "http",
      "url": "http://127.0.0.1:7777/mcp",
      "headers": { "Authorization": "Bearer <key>" }
    }
  }
}
```

Then ask your app, for example: "Ask Glidebridge to open Notepad and write a short shopping list."

**What to know**

- Every job is a normal chat named `mcp: …` in your chat list. A small dot shows while it runs. Open it to see every step.
- Tools for the app: `list_models`, `create_session`, `ask`, `answer`, `get_status`, `stop`, `list_sessions`, `get_history`, `delete_session` and `screenshot`.
- If Glidebridge needs a choice (for example before a risky step), the app gets the question and answers it. A question in a chat that is not open waits 10 minutes; with no answer, the job stops.
- For long jobs, the app should use `ask` with `async` and then `get_status`. If the app cancels a call, or its time limit ends, the job stops. While a job works, Glidebridge sends progress about every 15 seconds, so apps that wait for progress keep waiting.
- Up to 4 jobs can run at the same time (default 2). There is one mouse: desktop steps of different jobs wait for each other.
- **Stop** (button or shortcut) also stops MCP jobs. A job never changes your Preferences.
- **New key** replaces the key. Apps with the old key stop working. While MCP jobs run, you cannot turn the server off or change **Address**, **Port** or the key: stop the jobs first.
- **Network** mode uses plain HTTP. The key and your jobs are **not encrypted** on the network. Use it only on a network you trust.

## What leaves your PC

- **Sent to OpenAI (ChatGPT sign-in):** your messages, earlier chat items, tool output, and the screenshots the model takes. This is subject to OpenAI's terms.
- **Sent to a model server you added:** the same text and screenshots go to that server only when you choose one of its models. A server on this PC stays on this PC. A server on another address must use https and needs the remote setting. The OpenAI and Anthropic API keys send them to those companies.
- **Sent to the server of a speech-to-text model you added and chose:** the audio of each finished phrase. Nothing else.
- **Sent to the Live provider while Live is on:** your microphone audio, and the screenshots the model takes. Nothing is sent when Live is off.
- **Stays on your PC:** microphone audio (with the default Whisper engine), speech recognition, your chats, files and workspace (under `%APPDATA%\Glidebridge`), usage counts, and logs. Glidebridge does not upload logs.
- **MCP server (off by default):** when it is on, apps with the key can send jobs and get back replies and screenshots. With **This PC only** nothing leaves your PC. With **Network** this goes over your network as plain HTTP.
- **Keys:** API keys are encrypted with Windows (`safeStorage`) and are write-only. You can replace or remove a key, but Glidebridge never shows it again.
- Screenshots are kept encrypted on disk in the same chat and can be sent again in later requests of that chat. See [What is sent and stored](docs/GUIDE.md).

## Safety

- Before a risky step that you did not clearly ask for (send, publish, order, pay, submit, delete) the model asks with short choices.
- A special **agent cursor** shows while Glidebridge is acting. It goes back to your normal cursor when the batch ends, on Stop, and on exit. If the app was killed, it is restored at the next start.
- **Stop** (button or global shortcut) cancels input and the microphone first. It also stops jobs from other apps (MCP). It cannot undo input that was already sent.
- Glidebridge's own windows are hidden from its screenshots and cannot be clicked by the model.
- **This is not a sandbox.** PowerShell and desktop tools run with your normal Windows access. Use a disposable Windows profile for tests.

## FAQ

- **Do I need an API key?** No. Sign in with ChatGPT. A key is only needed for the optional OpenAI or Anthropic models, a cloud speech-to-text model, or Live voice.
- **Does it hear me all the time?** Only when you turn on the microphone, Hands-free or Live. With the default engine, audio is decoded on your PC and is not saved. With a speech-to-text model on a server or Live, audio goes online while it is on.
- **Does it watch my screen?** No. It takes a screenshot only for a desktop task you asked for, and once for your first Hands-free request. There is no video or continuous capture.
- **Why is Glidebridge black in my screenshots or screen sharing?** Windows hides it from screen capture by default. To allow it, turn on **Preferences → General → Allow screenshots of Glidebridge**. Then the screenshots Glidebridge sends to the model can also show its own window.
- **Can it undo a mistake?** No. There is no rollback.
- **Can I use it at work or for a product?** The Glidebridge code is MIT, so you can use it for any purpose. The installer also includes OpenAI's Sign in with ChatGPT DevKit (`vendor/siwc`), which is for noncommercial use only. So the installed app, as built today, is for personal, noncommercial use. See [License](#license).

## Add models

Glidebridge works with ChatGPT sign-in alone. You can also add models from other places. All of it is in **Preferences → Models & servers**: one list, **Your models**, grouped by server (ChatGPT first). Every form opens in a popup above Preferences. **Esc** closes only the popup. Which model does which job (chat, speech-to-text, Live) is chosen under **Preferences → Use models for**.

Three ideas are enough:

- A **server** is an **address plus a key**. You add it once with **＋ Add → New server…**.
- Each **model** has an **API format**: Chat Completions, Responses, Anthropic Messages, OpenAI Realtime (Live) or gpt-live (Live). The format says how Glidebridge talks to that model. Most servers use Chat Completions. Presets pick the format for you.
- **Only the models you choose show** in the model picker. You can show all of a server's models, or only a few. The switch at the start of a model row hides or shows that one model in the picker only.
- Each model has a **type badge**: **Chat**, **Live voice**, **Speech-to-text** or **Not supported yet**. Only Chat models go to the model picker; only Live voice models go to Live. If the guess is wrong, change **Type** in **Model settings**. See [Model types](docs/MODELS.md).

Your messages and screenshots go to a server only when you pick one of its models. Use a model that accepts images for screen tasks.

### 1. Ollama, LM Studio, llama.cpp or vLLM on this PC

1. Start the server.
2. **＋ Add → New server…**. Choose the **Ollama**, **LM Studio**, **llama.cpp** or **vLLM** tile, then **Next**.
3. The **Server address** is filled in: `http://127.0.0.1:11434/v1` (Ollama), `http://127.0.0.1:1234/v1` (LM Studio), `http://127.0.0.1:8080/v1` (llama.cpp), `http://127.0.0.1:8000/v1` (vLLM). Leave **Key** as it is (**No key**) unless your server needs one.
4. Choose **Test and continue**. It saves the server and lists the models. It sends no chat. Choose **Skip for now** to keep all models, or tick some and choose **Save choice**.
5. Open the model picker and choose a model. Nothing leaves this PC.

A model you did not set up is treated as text only. Choose **⚙** on its row and turn on **images** if it can see (see "Settings for one model").

### 2. OpenAI API key

1. **＋ Add → New server…**, tile **OpenAI**, **Next**. The address is fixed: `https://api.openai.com/v1`.
2. Paste your key in **Key text** and choose **Test and continue**. Tick the models you want and choose **Save choice**.
3. Pick a model in the picker. This is paid API use, billed by OpenAI, not by your ChatGPT plan.

### 3. Anthropic API key

1. **＋ Add → New server…**, tile **Anthropic**, **Next**. The address is fixed: `https://api.anthropic.com/v1`.
2. Paste your key in **Key text** and choose **Test and continue**. Tick the models you want and choose **Save choice**.
3. Pick a model in the picker. Billed by Anthropic.

### 4. Azure (Microsoft Foundry)

Azure keeps your models as **deployments**. Glidebridge can only use a deployment that you created in Azure.

1. **＋ Add → New server…**, tile **Azure (Microsoft Foundry)**, **Next**.
2. In **Azure resource name** type the first part of your address. For `contoso-ai.openai.azure.com` it is `contoso-ai`. (If you paste the whole address, Glidebridge accepts it.)
3. Paste your key in **Key text**. Azure uses an API key only. Entra ID sign-in is not supported.
4. Choose **Test and continue**. The **Choose models** popup opens. (Later: **Add deployment names** in the empty group, or **⋯ → Choose models…**.)
5. Type the **Deployment name** exactly as it is in Azure, pick its **API format** (see the table) and choose **Add**. Do this for each deployment, then choose **Save choice**.

The **API format** for each deployment:

| The deployment is | API format |
| --- | --- |
| A normal chat model (for example a GPT model) | **Chat Completions** (or **Responses** if you want that API) |
| A Claude model | **Anthropic Messages** |
| A realtime voice model, for Live | **OpenAI Realtime (Live)** |
| `gpt-live-1`, for Live | **gpt-live (Live)** |

For chat models and realtime, Glidebridge uses `https://<resource>.openai.azure.com/openai/v1`. For Claude it uses `https://<resource>.services.ai.azure.com/anthropic/v1`. Azure uses the `api-key` header (the app does this for you).

You can also add one deployment from its URL (recipe 7). The older form `.../openai/deployments/<name>/chat/completions?api-version=...` is turned into the new `v1` address, and no `api-version` is needed.

`gpt-live-1` talks and listens, but it cannot run our tools by itself. When you ask for a task, it hands the task to Glidebridge, and the **chat model selected on the main page** does it (with the usual tools and checks). Then `gpt-live-1` says the result. There is nothing extra to set up.

### 5. OpenRouter or Groq

1. **＋ Add → New server…**, tile **OpenRouter** (`https://openrouter.ai/api/v1`) or **Groq** (`https://api.groq.com/openai/v1`), **Next**. The address is fixed.
2. Paste your key in **Key text** and choose **Test and continue**.
3. The list of models opens. These servers list many models, so pick only the ones you want (recipe 8), then choose **Save choice**.

### 6. LiteLLM or a company gateway

1. **＋ Add → New server…**, tile **LiteLLM / company gateway** (or **Other** if your gateway is not LiteLLM), **Next**. The suggested **Server address** for LiteLLM is `http://127.0.0.1:4000/v1`. Type your own address instead if it is different.
2. Use the address up to `/v1`. Do not add `/chat/completions`. (Glidebridge removes it if you do.)
3. If the gateway is on another computer, the address must start with `https://`. Tick **This server is on another computer. Text and screenshots will be sent to it. It must use https.**
4. For an Anthropic-style gateway, open **Advanced** and set **Default API format** to **Anthropic Messages**. The key header changes to `x-api-key`. If your gateway wants a different header, set **Key header** (also in **Advanced**).
5. Set **Key** to **Key**, paste the key in **Key text** and choose **Test and continue**. Then choose models. If the gateway does not answer with a list, choose **Add names instead** and type the model names.

### 7. One model by URL

Use **One model by URL…** when someone gave you a full model address.

1. Choose **＋ Add → One model by URL…**. It opens in a popup.
2. Paste the full address, for example `https://my-resource.openai.azure.com/openai/v1/chat/completions`.
3. Choose **Check address**. The app shows the **API format** and the **Host** it found, and says whether the model joins one of your servers or makes a new one. **No request is sent.**
4. Type the model or deployment name (and the key if it is a new server), then choose **Add model**.

The format comes from the end of the address: `/chat/completions`, `/responses`, `/v1/messages`, `/realtime` (the model name is in `?model=`) or `/live/sessions` (gpt-live, on Azure or OpenAI). Nothing is sent to the host until you use the model or press **Check**.

### 8. Choose models, Check and settings

- **Your models:** one group per server. ChatGPT is first ("from your ChatGPT plan"; it has no menu and no **Model settings**). Type in **Search your models**, or use the chips **All**, **Works**, **Not checked**, **Needs attention** and **Sees images**. A model row has a switch (show or hide the model in the chat model picker only; the active model always stays in the picker), a status dot, the name and abilities, the Check result and **⚙** (**Model settings**).
- **⋯** on a server group: **Choose models…**, **Check models** (**Stop check** while it runs) and **Server settings…**. An empty group shows **No models yet.** with **Choose models** (Azure: **Add deployment names**).
- **Model list** on a server (**Server settings… → Advanced**): **All from server** (the default on this PC) or **Only the models I choose** (the default for a remote server, or when a server lists more than 50 models).
- **Choose models…** opens a popup. Nothing is sent until you choose **Get models**. The list has **Search the list** and **Chat, Live and speech-to-text models only**, and shows the type of each model. Tick the models you want, then **Save choice** (this switches the server to **Only the models I choose**). To add a name the list does not show (Azure deployments), type it in **Model name** (**Deployment name** for Azure) and choose **Add**.
- **Server settings…**: name, type (fixed), address or Azure resource name, key (**Set key** or **Replace key**, **Clear key**), **Show this server's models in the chat model picker**, **Advanced** (Model list, Default API format, Key header, the "another computer" tick, **Use this server**), **Test connection**, **Save**, and **Remove server** (then **Confirm remove**).
- **Check models** sends **one very small request to each chosen model**. It can cost a few tokens. Live models open a session for about one second and send no audio. It tells you **Works**, **Not found on this server (not deployed?)** or **Works without tools only. Turn off tools for this model.** Results are kept in memory only, and only the first 50 models are checked. If a real request fails later, the model shows a warning, for example "The last request failed: not found. Press Check."
- **The model picker:** type in **Search models, servers, images, tools, thinking, live**. Models are grouped by server, with a **Manage** link. Use the tick on a server to hide or show it in the picker only (the same setting as **Show this server's models in the chat model picker** in **Server settings…**; **Use this server** stays as it is). **Recent** shows your last 5 models. **Show more** opens a long group. You can use the keyboard.
- **Settings for one model** (**⚙** → **Model settings**): label, API format, **Type** (Auto, Chat, Speech-to-text or Live voice), images, tools, context size, reply limit (with the parameter name: **Server default**, `max_tokens` or `max_completion_tokens`) and thinking levels. Every field is saved as soon as you change it; close the popup with **✕** or Esc. A value that is not valid is not saved and the popup says why. **Check model** (at the end) checks only this model, with the saved settings. **Remove from list** (then **Confirm remove**) takes it off the server's list. To hide a model from the picker, use the switch on its row.

### 9. Live model and voice

1. Add an OpenAI, Google Gemini or Azure key (recipes 2 and 4). Gemini is **Google Gemini (Live)** with `https://generativelanguage.googleapis.com/v1beta`.
2. **Preferences → Use models for → Voice – Live conversation**: choose the **Live voice model** (model and server in one list) and the **Voice**. The Live voice model list shows only Live models that you added and that are on (Gemini's `gemini-live-1` needs no row). To use another one, add it under **Models & servers** first, for example by URL `https://api.openai.com/v1/realtime?model=gpt-realtime-2.1`. The **Voice** list has **Other…** if yours is not there. Set **Microphone during replies** (**Muted while it speaks (speakers)** or **Always open (headset)**) and the **Time limit**.
3. Voices for OpenAI and Azure: marin, cedar, alloy, ash, ballad, coral, echo, sage, shimmer, verse. Voices for Gemini: Puck, Charon, Kore, Fenrir, Aoede, Leda, Orus, Zephyr. Gemini uses `gemini-live-1`. For OpenAI, add a Live model such as `gpt-realtime-2.1`; a key alone is not enough.
4. For `gpt-live-1`, tasks run with the chat model selected on the main page. Its tokens are charged as usual. gpt-live works on Azure and on OpenAI. On OpenAI, add `gpt-live-1` with the **gpt-live (Live)** format (or by URL `wss://api.openai.com/v1/live/sessions`); your OpenAI key goes in the `Authorization: Bearer` header. gpt-live on OpenAI is not yet tested with a real key.
5. For OpenAI Realtime (OpenAI, and Azure realtime deployments), choose the **Transcription model**. It writes what you say as text in the chat. The list starts with Whisper on this PC, named as in **Speech-to-text** (**Whisper base · on this PC**, or **Whisper large-v3-turbo · on this PC** when that is your Speech-to-text choice and it is downloaded). Then come the speech-to-text models of the same server that are on, as "model · server" (for example `gpt-4o-transcribe`, or your Azure transcription deployment). A `MAI-Transcribe` model is shown with **(not supported yet)** and cannot be chosen. With a server model, the server writes your words. With Whisper on this PC, your words are written on this computer and nothing extra is sent. If you choose nothing, the first server model is used; with none, Whisper on this PC. To use a new server model, add it under **Models & servers** first.
6. The line under the lists shows the model, the voice, the transcription model (OpenAI Realtime) and where the audio goes. There is no voice preview, because it would cost money.
7. If the **Live** button is gray, a short line under the message box says why (for example the microphone is on). See [Model types](docs/MODELS.md) for more help.
8. If the talk gets too long for the Live model, Live ends and says so. Start Live again to continue; your chat is kept.

### What is sent where

| You do this | What is sent | To where |
| --- | --- | --- |
| Pick a model from a server | Your messages, tool output and screenshots | That server only |
| **Get models**, **Test and continue**, **Test connection** | A request for the model list, and your key | That server |
| **Check** | One tiny request per chosen model (Live: a session, no audio) | That server |
| **Check address** (URL form) | Nothing | Nowhere |
| Use Live | Microphone audio and screenshots | The Live provider |
| A task in gpt-live Live | The task turn (your Live words, tool output, screenshots) | The server of the chat model selected on the main page |
| Any of the above | Your key | Only in a request header to that server, never in the address |

A server on this PC (`127.0.0.1`, `localhost`) stays on this PC. Another computer needs `https` and the "another computer" tick. Glidebridge never follows a redirect and never switches to another model by itself. When you change a server's address or key header, the saved key is **cleared** for safety, and you type it again.

### Common problems

- **"Not found" or "model not deployed":** the name is not a deployment on that server. In Azure, create the deployment first, then add the exact deployment name in **⋯ → Choose models…**. Press **Check**.
- **"Not a chat model":** the model is an embedding, image or speech model. Turn on **Chat, Live and speech-to-text models only** in **Get models**, and check the **Type** in the model settings.
- **Address with `/chat/completions` or `?api-version=`:** for a server, type only the base address (up to `/v1`). Use **＋ Add → One model by URL…** if you have a full URL.
- **The key is gone after I changed the address:** this is on purpose. Paste the key again in **Server settings…** and choose **Set key**.
- **Entra ID (Microsoft sign-in) with Azure:** not supported. Use an API key.
- **Azure lists models I did not deploy:** the list shows what the resource could offer, not what you deployed. In **Choose models**, add only your deployment names (**Add**, then **Save choice**), then **Check models**.
- **A screen task says the model cannot see:** turn on **images** in **Model settings** for that model, or pick an image model.

More details are in the [Guide](docs/GUIDE.md). Which model does what (chat, speech, spoken replies, Live): [Model types](docs/MODELS.md).

## Optional: more models, speech-to-text models and Live voice

- **Models:** see [Add models](#add-models). Messages and screenshots go to the server you add.
- **Thinking level:** a list next to the model button, for models that offer it ([Guide](docs/GUIDE.md)).
- **Speech-to-text models:** add them under **Preferences → Models & servers** (an Audio transcriptions model on OpenAI, Azure, Groq or a local server, or a **Deepgram** server), then choose one under **Preferences → Use models for → Speech-to-text** ([how](docs/MODELS.md#3-speech-to-text-dictation-and-hands-free)). Speech servers from older versions are moved there once, by themselves. On-device Whisper stays the default and Glidebridge never falls back to it by itself. If the model fails, the note starts with **Speech-to-text failed:** and says why (for example that the model was not found on the server).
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

## License

The Glidebridge code is under the [MIT License](LICENSE). These folders keep their own licenses:

- `vendor/siwc` (OpenAI's Sign in with ChatGPT DevKit, with our marked changes): [noncommercial use only](vendor/siwc/LICENSE). The installer and release ZIPs include it, so a build may be used only for a noncommercial purpose.
- `vendor/mermaid`: [its license](vendor/mermaid/LICENSE).
- `native/whisper`: the `LICENSE-*.txt` files in that folder.

[Guide and upgrades](docs/GUIDE.md) · [Model types](docs/MODELS.md) · [Examples](docs/WORKFLOWS.md) · [Build](docs/BOOTSTRAP.md) · [Windows checks](docs/BENCHMARK.md) · [Tests and CI](docs/TESTING.md) · [Release notes](docs/RELEASE_NOTES.md)
