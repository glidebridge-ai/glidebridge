# Worked examples

Try **Glidebridge Offline Demo** first. For live checks, use a standard Windows test profile, disposable data and no sensitive windows. Never use a form that can submit or publish real data.

## See what your microphone actually hears

Open **Preferences → Voice → Device check**, choose English or Persian and press **Check mic**. Speak one short phrase after the meter appears or the panel says Listening. Pause and compare the transcript with what you said. The mic stops on the first result. Close the panel to discard it. This uses no model request and does not draft a chat message.

Press **Check screen** separately to test a tiny sample of your main display. It will not move the pointer, save an image, or authorize an agent. A pass tells you Windows capture could read that sample, not that input will reach another app.

## Fill two fields in a single batch

1. Open the [local practice form](BENCHMARK.md) or a disposable two-field form without a submit action. Choose an image-capable model. No extra Settings switch is needed. Tell Glidebridge which physical display has the form; it discovers displays itself. Request one explicit capture as part of this desktop task. Normal typed sends do not attach a screen. Test initial capture only in the hands-free example below.
2. Send: “In Glidebridge Practice, put Maple in Project and Moncton in City. Use one ordered batch. Click each field, check editableFocused, then type. Click Check draft and take one final screenshot after 1.4 seconds. Read me the result. Don’t submit or save anything.”
3. Confirm the ordered edits. If focus changes after the input, the optional terminal screenshot remains passive: it does not authorize more input. The result should be “Ready: Maple / Moncton”. A receipt marked sent, or a pixel change, is not that result. If it still says “Checking draft...”, look again without clicking. Only one screenshot is allowed, at the end of the batch. If you leave it out, Glidebridge takes one automatic view after a batch that sent input and completed.
4. Repeat with a display or focus guard that fails. A normal failed check should be reported to the model, which must obtain a fresh frame before more input. If the effect of an input is unknown, Glidebridge should only report the issue, not retry or take more actions. Inspect the form yourself. There is no rollback.

## Listen while the assistant works

Click **Microphone**. The record bar shows a waveform and a timer. Say “The library is open today.” and click **Add**: the whole recording is turned into text and added to the message box as an editable draft. Review it before sending. Click **Microphone** again and click **✕** (or press **Esc**): the second recording is thrown away and the draft does not change. In a separate safe setup, close sensitive windows, click **Hands-free**, review the first-use notice and start. The main window minimizes to the taskbar (open it from there to watch the chat while listening); the small widget always has **Stop** and **Restore**. Check the visible state and speak one ordinary reversible instruction. Only the first finalized phrase includes an initial screenshot. Extra screenshots happen only if the task specifically requires the model’s capture tool, or as the one view after a batch that sent input. Say something unrelated near the microphone: the widget should show **Not for me** and do nothing. For a risky request (for example “send this email”), the widget shows a short question with buttons for up to 60 seconds; click one and the answer is sent as a new message. While a batch acts you see the agent cursor, and your normal cursor returns after it. Use Stop/Restore or your configured global shortcut to end listening and running work. Do not use hands-free on a sensitive screen.

Try “Give me five tips for organizing a test folder”, then after a pause “Make it two tips instead.” Watch the queue while the first phrase decodes. Neither a partial transcript nor a moving meter is a submitted instruction. Use the widget Stop or registered hotkey for an immediate stop; spoken Stop must be recognized first. If local recognition is not working, choose **English** or **Persian** in Preferences → Voice and check the Windows recording device. **Win+H** is the separate Microsoft online fallback, not an app-integrated service.

## Compare an authorized retained image across messages

In a test chat attach a harmless picture, send it with an image-capable model, and ask a text follow-up about the same image. This sends the previously authorized PNG again without another capture. Any other chat starts without it. Select **Clear current chat** to remove its protected image copies, leaving originals intact. You can also condense context by reaching the configured threshold; any older preview may then be unavailable.

## Search for a public source

Select a model offering **Web search** (listed with its tools). Hosted search is on by default for the main assistant; there is no composer button. Try a public question and open one of the cited sources deliberately. If the provider or account refuses the search tool, Glidebridge repeats the request once without it, remembers the refusal for that chat and model, and does not switch providers.

## Switch between named chats

Start **New Chat**, send the first message to give it a local title, and pick a harmless image and Markdown file. Preview both locally. Links, raw HTML and Mermaid cannot open webpages, load external resources or run code. Checklists are formatted for reading. Clicking a suggestion changes the draft but doesn’t send it.

Open another chat: no prior messages, active jobs, files or usage should follow. Reopen the first chat from the picker. Compare its latest submitted message, chat total and rolling-hour usage; missing provider counters remain unknown and none of the counters is a bill. Try **Clear current chat** on disposable content. Cancel first, then confirm and verify it preserves that chat’s workspace, original files, the other chat and sign-in.

## Apply a local skill to one message

Add a trusted `SKILL.md` under `.agents/skills/example/` in the active chat’s workspace or the folder configured in Skills. Open **Skills** with the slash control before the attachment button, select it and confirm a chip appears. Send a message that uses the guidance. Send a follow-up without selecting the skill again. Selection applies to one turn. It does not install the skill, execute scripts, load related files, fetch resources or archive the skill body.

Before opening a new chat or switching chats, send or remove any staged file attachments. The original files are never removed.

## Recover a stale cursor in a local 2048 test

Ask Glidebridge to make one move at a time in a disposable 2048 board, then move the mouse before the next input. Verify a stale action did not dispatch and doesn't look like a disconnect. It can make one read-only capture of the same physical display and exact crop or overview. If the foreground window or display layout differs from the last verified state, it discards the pixels instead of uploading them. Reframe or refocus before continuing. It should continue from the visible board, not replay moves that may have completed. No handling should bypass user preemption.

## Take over the mouse during a batch

Ask for a slow batch in the practice form, for example “Click Project, type Maple, wait 2 seconds, click City, type Moncton.” While it waits, move your mouse or press a key. Glidebridge stops before the next step and shows **Paused: you used the mouse or keyboard**. Steps already sent stay done and are not repeated; the rest are not sent. When you leave the mouse and keyboard alone for 1.5 seconds, it takes one fresh look and the model continues from what it sees (or asks you). If you keep working, it does not send more input. This needs the resident desktop helper; in one-shot fallback mode only the normal cursor and focus checks stop it.

## Find small controls with the control list

In a dense window, such as File Explorer with many rows or a browser toolbar, the model can ask for a screenshot with the control list (`capture` with `elements:true`). Next to the image it gets up to 60 controls of the front window, each with a role, a name and its center in image pixels, so it can aim at small buttons more exactly. It still checks the image: when the list and the image disagree, the image wins, and controls drawn without accessibility information are not in the list. A control such as **Delete**, **Send** or **Pay** is marked `risk`, and the model asks you before it clicks one, unless you clearly asked for exactly that. Password fields are listed without a name. The list is not available for Glidebridge's own window or with a capture series.

## Hear the reply in Hands-free

In Preferences → Use models for, turn on **Read hands-free replies aloud** (off by default). Start Hands-free and say a short question, for example “What is open on my screen?” When the turn ends, the widget shows **Speaking…** and a Windows voice reads the start of the reply (up to about 250 characters, no code or links). The microphone ignores sound until the voice ends, plus 0.3 seconds, so speak after it. Press Stop or your global shortcut to cut it at once; this also ends Hands-free. A Persian reply is not read unless Windows has a Persian voice. Turn the box off to go back to silent replies.

## Add a local model server

Install Ollama or LM Studio and start it. In **Preferences → Models & servers** choose **＋ Add → New server…**, pick the **Ollama** (`http://127.0.0.1:11434/v1`) or **LM Studio** (`http://127.0.0.1:1234/v1`) tile and choose **Next**. Choose **Test and continue**: it saves the server, lists the models and sends no chat. Choose **Skip for now** to keep all models, or tick some and choose **Save choice**. Open the model picker, search for a model and choose it. Ask a plain text question. Nothing leaves this PC. A model you did not set up is text only: for a screen task, choose **⚙** on the model row, turn on **images** (it is saved at once) and close the popup. Choose the ChatGPT model again to go back.

## Use an OpenAI or Anthropic key

In **Preferences → Models & servers** choose **＋ Add → New server…**, pick the **OpenAI** or **Anthropic** tile and choose **Next**. Paste the key in **Key text** and choose **Test and continue**. The box empties, the server group shows "Key saved" and **Server settings…** says "A key is saved." The key is never shown again; **Clear key** in **Server settings…** removes it. Tick the models you want and choose **Save choice**. These models are billed by the provider. Pick one in the model picker and set a **Thinking level** if the list shows one.

## Add an Azure deployment and check it

Add a server with the **Azure (Microsoft Foundry)** tile, type the **Azure resource name**, paste the key and choose **Test and continue**. In **Choose models** type the **Deployment name**, pick **Chat Completions** (a Claude deployment: **Anthropic Messages**), choose **Add**, then **Save choice**. In the server's **⋯** menu choose **Check models**. **Works** means the deployment answers. **Not found on this server (not deployed?)** means the name is wrong or not deployed in Azure. It costs a few tokens. Or use **＋ Add → One model by URL…**, paste the full address and read the **API format** and **Host** before you choose **Add model**.

## Find a model fast

Open the model picker and type part of a name, a server or a word such as `images` or `live`. Use the tick on a server group to hide a server you do not use there, or the **Use this model** switch on a model row in **Preferences → Models & servers** to switch one model off everywhere (if it is the chat model, the chat moves to the first model that is on and says so). Only models with the **Chat** badge are in the picker; a Live voice or Speech-to-text model is not. If a badge is wrong, change **Type** in **Model settings**. **Recent** lists your last five models. Use arrow keys and Enter.

## Use a speech-to-text model on a server

In **Preferences → Models & servers** add the model: on a server you have, **⋯ → Choose models**, type the name (for example `whisper-1`), pick **Audio transcriptions (speech-to-text)**, **Add**, **Save choice**; or **＋ Add → Add server → Deepgram** with your key (it starts with `nova-3`). Choose **Check model** in **⚙** (it sends half a second of silence). Select the model ("model · server") in **Preferences → Use models for → Speech-to-text** and dictate one sentence. For dictation the recording goes to that server when you click **Add** (in pieces of up to 20 seconds); in Hands-free the audio of each finished phrase goes there. If it fails you see an error that starts with **Speech-to-text failed:**, and nothing is sent elsewhere. Choose **Whisper base · on this PC** again to stop sending audio. Speech servers from an older version are already moved into **Models & servers** at the first start.

## Try Live voice

Add an OpenAI, Google Gemini or Azure key (above). In **Preferences → Use models for → Voice – Live conversation** choose a **Live voice model** (model and server in one list), a **Voice**, **Always open (headset)** under **Microphone during replies** and 5 minutes. With Azure `gpt-live-1`, tasks run with the chat model selected on the main page. Click **Live**, read the notice and start. Say “What is open on my screen?” The model takes a screenshot, and you hear the answer. Say “Open Notepad” to try a desktop task. Speak while it talks to interrupt (headset only). Press **Stop** in the widget to end it. The chat now has the talk as text. Live ends by itself at the time limit or after 2 minutes of silence, and it does not reconnect.

## Start desktop steps early

Turn on **Preferences → Desktop → Start desktop steps early**. In the practice form ask for a long batch, for example five fields. Open **Show log file** and find the `desktop-stream` row: `firstStepMs` is when the first step started and `responseMs` is when the model finished writing. Press Stop while it runs to see that the remaining steps are not sent. Turn the setting off to return to the normal rule: wait for the whole batch.

## Give Glidebridge a job from another AI app (MCP)

1. In **Preferences → MCP server** turn on **On** and keep **This PC only**. Choose **Claude Code** under **Copy app setup** and click the button. Paste the copied `claude mcp add …` command into a terminal. (For VS Code choose **VS Code** and paste the text into `.vscode/mcp.json`.) The text contains the key: do not share it.
2. In Claude Code, ask: "Use Glidebridge to list the models, then ask it to open Notepad and type Hello from MCP. Do not save." Claude Code calls `list_models`, then `ask`.
3. In Glidebridge a new chat `mcp: …` appears with a small dot (**MCP job running**). Open it to watch the steps. Claude Code shows progress and then the reply. The chat you had open does not change.
4. Ask for something risky, for example "close Notepad without saving". Glidebridge asks first; Claude Code gets the question and answers it with `answer`.
5. Start a long job and press **Stop** (or the global Stop shortcut) in Glidebridge: the job ends with status `stopped`.
6. Ask Claude Code to delete the session (`delete_session`), or keep the chat. Turn the server **Off** when you are done. To see what happened, open **Show log file** and find the `mcp` rows: they have only the tool name and the result type.

## Check the speech meter and diagnostics

With local speech enabled, speak briefly while watching the input meter. A signal indicates input, not successful recognition. Select English or Persian instead of Automatic if detection struggles, and confirm the correct Windows default recording device. Win+H can work even if the local Whisper path fails. Rejected speech is never sent. There is no automatic fallback to Microsoft’s online service. In Settings, open **Show log file**. Inspect the rotated diagnostic JSONL locally. Share only an excerpt you reviewed and redacted; Glidebridge does not upload it. To name the chat, open the Chats drawer, choose **Copy chat ID** (“Chat ID copied”) and paste the ID with the excerpt.

## Compare consecutive requests

1. Open **Preferences → Privacy & diagnostics → Request trace** and turn on **Record request trace**. It is off by default and does not change what goes to the model.
2. Start in a disposable chat and keep the same model. Ask two text-only follow-ups, then ask only to list the names in a disposable, empty workspace, with no desktop capture. Try a separate intentionally image-based step only if the screen has no sensitive material.
3. Choose **Show trace file** and open `request-trace.jsonl` (older rows can be in `request-trace.previous.jsonl`). Use **Copy chat ID** in the Chats drawer and keep only the rows whose `chat` is that ID. Find paired `request` and `completed` rows with the same `call`. Check `prefix.change`, `prefix.sharedItems` and `prefix.firstDifferentIndex` on follow-ups. Compare ordered input-item fingerprints and tool namespace fingerprints across consecutive requests with the same `period`. Prefer request rows within the same kind and model; summaries and workers have separate contexts. A retained screenshot now keeps its exact input position and data until compaction. A changing model, offered tools, selected skill, or compaction can shorten the shared prefix.
4. Turn the switch off when you are done. The files stay until you select **Clear trace…** and confirm. The trace has your chat text (redacted best effort), so read it and remove private text before you share an excerpt.
