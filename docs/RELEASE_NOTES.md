# Release notes

What changed in each Glidebridge version, newest first. Each version has one section: `## <version> — <YYYY-MM-DD or Unreleased>`. The release build reads the section of the version in `package.json` (`tools/release-notes.py`) and puts it in the draft GitHub Release, together with the notes of the previous release.

## 0.5.0 — 2026-12-20

**MCP server**
- New: other AI apps can give jobs to Glidebridge. Glidebridge is now also an MCP server. MCP (Model Context Protocol) is a standard way for AI apps to use tools. Claude Code, VS Code (GitHub Copilot) or any other MCP client can ask Glidebridge to do a task on this PC. Glidebridge's own agent does the work with your chat model, PowerShell and the desktop tools, with the usual checks, and sends the result back.
- Turn it on in the new **Preferences → MCP server** page. It is off by default. Every setting applies at once: **On/Off**, **Address** (**This PC only**, `127.0.0.1`, or **Network**, `0.0.0.0`), **Port** (1024–65535, default 7777, saved when you press Enter or leave the box), **Max jobs at the same time** (1–4, default 2) and **Default model** (a chat model that is on, or **Same as the chat model**). The status line says `Running at http://…/mcp · N jobs running`, **Off**, or why the server could not start (for example a port that is in use).
- **Key:** an app needs the MCP key. **New key** makes one (Glidebridge also makes one when you turn the server on without a key). A new key replaces the old one at once, so apps with the old key stop working; Glidebridge asks before it does this. **Copy key** copies it. The key is encrypted by Windows and is never shown in the app.
- **Copy app setup** copies a ready setup for **Claude Code** (a `claude mcp add` command), **VS Code** (`.vscode/mcp.json`) or plain **JSON**. It contains the key, so paste it only into your own app.
- Every MCP job is a normal chat named `mcp: …` in the same chat list. While a job runs, its chat shows a small dot ("MCP job running"). Open the chat to see all steps, like any other chat.
- The MCP tools: `list_models` (the chat models that are on), `create_session` (a new chat), `ask` (give a job in plain words; it can also add a screenshot of the result, or run in the background with `async` and `get_status`), `answer` (answer a question from Glidebridge), `get_status`, `stop`, `list_sessions`, `get_history`, `delete_session` (not the open chat or a busy one) and `screenshot` (one picture of a display, no model). The reply text of `ask`, `answer` and `get_status` ends with the `session_id`, so apps that show only text can send the next message to the same chat.
- While a job works, the app sees progress: the current step or the end of the reply, a few times per second at most. With no news, a short progress message still comes about every 15 seconds, so apps that wait for progress keep waiting. For long jobs, apps should use `ask` with `async` and then `get_status`.
- When Glidebridge needs a choice (for example before a risky step), the job returns the question to the app, and the app answers with `answer`. In a chat that is not open, the question waits 10 minutes; with no answer, the job stops and frees its place. An app cannot see or answer a question that Glidebridge asked you in the window.
- The **Stop** button and the global Stop shortcut also stop every MCP job. An app can stop its own job with `stop`. When the app cancels its call, or the call's time limit ends, the job stops too. **Disconnect** stops every MCP job.
- While MCP jobs run, **On/Off**, **Address**, **Port** and **New key** cannot change, with a clear message. Stop the jobs first.
- An MCP job never takes the files you attached in the window. If you open a chat while its MCP job works, the job keeps its model; when it ends, the chat goes back to your chat model. Deleting a session is safe if it stops half way: the next start finishes it or keeps the chat.
- One mouse and one keyboard: desktop steps and screenshots of different jobs never run at the same time. They wait for each other in order. PowerShell is not limited.
- A job never changes your Preferences, and an MCP job uses only models that are on. A model that is not available or is off gives a clear error, never a silent switch to another model.
- **Network** mode uses plain HTTP: the key and your jobs are **not encrypted** on the network. Use it only on a network you trust. Pages in a web browser from other sites cannot use the server.

**Voice**
- gpt-live now also works on the **OpenAI** server type (`wss://api.openai.com/v1/live/sessions`, your key in the `Authorization: Bearer` header). Add `gpt-live-1` with the **gpt-live (Live)** format, by URL, or with **Get models**. It is not yet tested with a real OpenAI key. The format is now named **gpt-live (Live)**.
- When a Live conversation gets too long for the model, Live ends with a clear message: "The Live conversation got too long for the model. Start Live again to continue; your chat is kept." Before, it said only that the provider reported a problem.

**Diagnostics and docs**
- The diagnostics log has a new `mcp` row: server start and stop, refused requests with a short reason, a cancel from the app, and each tool call with its tool name and result type. It never has the key, an address, a session ID or job text.
- The README, the guides and the project instructions describe the MCP server. The README has a new section **Control Glidebridge from other AI apps (MCP)**.

**License**
- The Glidebridge code is now under the MIT License (new `LICENSE` file, also in the installed app and the source ZIP). OpenAI's Sign in with ChatGPT DevKit in `vendor/siwc` keeps its own noncommercial license. The installer still includes it, so the installed app is still for noncommercial use only. The README explains this in a new **License** section.

**Build**
- New dependencies: `@modelcontextprotocol/sdk` (the official MCP SDK) and `zod`.
- New tests for the MCP server, its sessions and the shared desktop lock. The UI smoke test opens the MCP server page, makes a key, turns the server on, and makes a real MCP call (`list_models` and one `ask`) to the Offline Demo.

## 0.4.0 — 2026-12-20

**Models and servers**
- Every Preferences setting applies as soon as you change it. The **Save preferences** button is gone: **Compact context at** is saved when you press Enter or leave the box, and **Screen capture rate** when you choose a value.
- Turning a model on or off with **Use this model** keeps the page where it is. Before, the page jumped on every click.
- **Use this model**: switch a chat, Live voice or speech-to-text model off, and it is used nowhere (model button, workers, Use models for). If your chat model is off, the chat moves to the first model that is on and tells you. A speech-to-text or Live voice model that is off is never shown: its list is empty and a warning tells you to switch it on or choose another one. A Live transcription model that is off is not used: Whisper on this PC writes your words, and a line tells you what to switch on. Text-to-speech models are not supported and cannot be added.
- **Model settings** saves every field as soon as you change it and says **Saved.** The **Save**, **Save and close** and **Cancel** buttons are gone: close it with **✕** or Esc. A value that is not valid is not saved and the popup says why. **Check model** is now at the end.
- **Get models** also lists Live and speech-to-text models, each with its type. A Live name (for example `gpt-realtime` or `gpt-live-1`) is saved with its Live API format, so you do not need to add it by URL. Text-to-speech models are still left out.
- When you add a model by name or by URL, you see its guessed type (Chat, Live voice or Speech-to-text) and can change it before you save.
- The **Type** help in Model settings says that the type decides where the model is listed under **Use models for**.
- The **Chat** list on **Use models for** can be used again after you change the model or the list is refreshed.

**Voice**
- The **Live voice model** list shows only Live models that you added under Models & servers and that are on (Google Gemini Live needs no model row). It has no **Other…** any more. A model typed there earlier that is not added is not shown: the list is empty, a warning says it is not added, and Live does not start until you add it or choose another one.
- The speech-to-text help says that Live does not use it: Live sends your audio to the Live voice model.
- Live **Transcription model** (OpenAI Realtime): the list has the speech-to-text models of the same server that are on, and **Whisper on this PC**. No fixed names and no **Other…** any more. With Whisper on this PC your words are written on this computer and nothing extra is sent; the reply waits a moment so your words come first in the chat.
- The Live **Transcription model** list now looks like the **Speech-to-text** list: Whisper comes first with the model Live really uses (for example **Whisper base · on this PC**), then the server models as "model · server". MAI-Transcribe models are shown in both lists as "(not supported yet)" and cannot be chosen; Live never uses one.
- When a speech-to-text model on a server fails, you now see why: "Speech-to-text failed: …" with the model name (for example a model that is not deployed on Azure, HTTP 404), in the main window and in the hands-free widget. The same error again is shown again, also after you close the notice. Silence still says that nothing was heard. MAI-Transcribe models on Azure use the Azure Speech API, which Glidebridge does not support yet.
- gpt-live tasks run with the chat model selected on the main page: gpt-live hands the task to Glidebridge, the chat model does it with the usual tools and checks, and gpt-live says the result. One task runs at a time; a correction stops the older task. The **Tool model** setting is gone.
- Dictation in the main window records first: the microphone shows a record bar with a waveform and a timer, **Add** turns the whole recording into text with your Speech-to-text model and adds it to the message box, and **✕** or **Esc** throws it away. Record again to add more. A recording can be up to 5 minutes. The red Stop button and the voice status pill no longer appear while you dictate. Hands-free and Live work as before.

**Desktop**
- A failed desktop check now says what it expected, for example "Check failed: windowStable is true, expected false."
- When an app it opened is not in the screenshot, the model looks on your other displays before it tries again, and it never starts the same app a second time. A view that is mostly black is Glidebridge's own window: the model asks you to move it to another display or to switch to compact mode.

**Diagnostics and docs**
- The request trace folder is now `request-trace` in the Glidebridge profile folder. An old `temporary-trace` folder is not used any more: you can delete it by hand.
- The README, the guides and the project instructions describe these changes.
- The README has a new **Why Glidebridge** section. It compares Glidebridge with the ChatGPT desktop app and freefall.

**Build**
- The UI smoke test is steadier: no flaky hands-free level check, and one more try when a page capture fails with `UnknownVizError`.

## 0.3.0 — 2026-12-18

**Models and servers**
- New Preferences page with sections: General, Use models for, Models & servers, Voice, Desktop, Privacy & diagnostics.
- Add other model servers besides ChatGPT: Chat Completions servers (Ollama, LM Studio, llama.cpp, vLLM, OpenRouter, Groq, gateways), an OpenAI API key, an Anthropic API key, Azure (Microsoft Foundry) and LiteLLM. Keys are encrypted by Windows and are never shown again.
- Choose the models of each server, add one model by its URL, and test models with **Check**.
- The model picker has search, server groups, a Recent list and keyboard support. You can hide a model from the picker with its switch.
- Every model has a type: Chat, Live voice or Speech-to-text. The new **Use models for** page says which model does which job.
- Thinking level per model and per chat (Low is used for Hands-free, workers and summaries).
- Model settings has **Save** and **Save and close**.

**Desktop**
- A blue border glows around every screen while Live or hands-free listens, pulses faster while Glidebridge works, and gets strong while it uses the mouse or keyboard. Screenshots, screen recordings and screen sharing do not show it. Turn it off in **Preferences → Desktop**. Needs Windows 10 version 2004 or newer.
- New agent pointer: a blue gradient arrow with a white edge, a soft glow and a small dot (larger on high-DPI screens).

**Voice**
- Speech-to-text models on a server: OpenAI-compatible audio transcriptions (OpenAI, Azure, Groq, local servers) and a Deepgram server type. They are in **Models & servers** like every other model. Old speech servers move there once by themselves.
- New **On this PC** card in Models & servers. You can download Whisper large-v3-turbo (574 MB) from Hugging Face. It makes fewer mistakes but is much slower than the built-in Whisper base. Glidebridge checks its SHA-256 before it uses it.
- Live voice: talk with a realtime model (OpenAI Realtime, Azure realtime, Azure gpt-live-1, Google Gemini Live). It can run the same guarded desktop tools.
- gpt-live: your words stay on one line until you are quiet, replies end when the transcript is quiet, and the headset echo mode is always used.
- Optional spoken Hands-free replies with a Windows voice.
- A microphone activation can last up to 20 minutes. Hands-free minimizes the main window.

**Desktop**
- Faster desktop actions with one resident helper. Glidebridge pauses when you take over the mouse or keyboard.
- Screenshots are JPEG by default, a view is taken after desktop steps, and the model can ask you short multiple-choice questions.
- Optional: start desktop steps while the model is still writing them.
- An editable combo box now counts as a text field.
- Fewer stopped desktop batches: a small mouse bump, a focus change inside the same window after a click, or a text field that Windows cannot report no longer stops the steps. The safety checks stay (no input into Glidebridge, Stop, the front window, your mouse or keyboard).
- When a batch stops after sending input, or is refused before any input, Glidebridge takes one fresh look so the model continues from the screen.

**Chat and display**
- Diagrams (Mermaid) are drawn in replies. Tables and links in replies look better.
- **Allow screenshots of Glidebridge** setting (off by default).
- **Copy chat ID** in the Chats drawer copies the ID of the open chat, so you can name the chat when you report a problem.

**Diagnostics and docs**
- Live writes debug counts and server error names (names only, no content) to the local diagnostics.
- The request trace is now one **Record request trace** On/Off switch. On records every chat (redacted text included) with no time limit, also after a restart. Each request row has the chat ID. The file rolls at 512 KB to one previous file, and the files stay until **Clear trace**.
- New guide `docs/MODELS.md` (model types), "Add models" recipes in the README, and these release notes.

**Build**
- The source ZIP now accepts the vendored Mermaid file, pinned by its size and SHA-256. This fixes the release build.

## 0.2.6 — 2026-12-16

- Diagnostics, streaming fixes and Windows checks.
- Release builds from a `v*` tag or a manual run make a draft GitHub Release with an SBOM and build provenance, and a one-line installer.
- Node.js 24 is required to build and test.
