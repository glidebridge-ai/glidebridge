# Model types in Glidebridge

Glidebridge uses different kinds of models for different jobs. This page tells you which kind does what, where you set it, and what to do when something does not work. In short: you add servers and models under **Preferences → Models & servers** (the library), and you choose which model does which job under **Preferences → Use models for** (the jobs). Step-by-step recipes for each server are in the [README](../README.md#add-models). More details are in the [Guide](GUIDE.md).

## Overview

| Job | Model type | Where you choose it | Runs where |
| --- | --- | --- | --- |
| Chat, screen tasks, Hands-free answers | Chat model | Model button (the model picker), or **Preferences → Use models for → Chat** | ChatGPT, or a server you added |
| Workers (helper agents) | Chat model | The main model picks one | Same as chat |
| Chat summaries (long chats) | The chat model you use | Nothing to choose | Same as chat |
| Dictation and Hands-free speech to text | Speech-to-text | **Preferences → Use models for → Speech-to-text** | On this PC (Whisper base, or the optional Whisper large-v3-turbo download), or a speech-to-text model on a server you added |
| Spoken Hands-free replies | Windows voice | **Preferences → Use models for** | On this PC |
| Live voice | Live model | **Preferences → Use models for → Live voice model** | OpenAI, Azure or Google Gemini |

```mermaid
flowchart LR
  You((You)) -->|type| Chat[Chat model]
  You -->|speak: dictation or Hands-free| STT[Speech-to-text] -->|text| Chat
  Chat -->|reply text| Out[Chat window or widget]
  Out -->|Hands-free, optional| TTS[Windows voice]
  You -->|speak: Live| Live[Live model]
  Live -->|tasks, gpt-live only| Chat
  Chat -->|worker_create| Worker[Worker model]
```

## 1. Chat models

A chat model reads your messages and screenshots and writes the answer. It can also call tools (PowerShell, screenshots, desktop steps, questions, workers).

**ChatGPT sign-in** is the default. You need nothing else. The models come from your ChatGPT plan.

You can also add a **server**. A server is an **address plus a key**. Each model on a server has an **API format**. The format says how Glidebridge talks to the model:

| API format | Used for |
| --- | --- |
| **Chat Completions** | Most servers: Ollama, LM Studio, llama.cpp, vLLM, OpenRouter, Groq, Azure chat deployments, gateways |
| **Responses** | OpenAI API key, Azure, some local servers |
| **Anthropic Messages** | Anthropic API key, Claude on Azure, some gateways |
| **OpenAI Realtime (Live)** | Live voice only (see part 4) |
| **gpt-live (Live)** | Live voice only (see part 4) |

### Server types (presets)

Choose **Preferences → Models & servers → ＋ Add → New server…** and pick a tile. The tile fills in the address, the key header and the format.

| Tile | Address | Formats |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` (fixed) | Responses, Chat Completions, OpenAI Realtime, gpt-live |
| Anthropic | `https://api.anthropic.com/v1` (fixed) | Anthropic Messages |
| Google Gemini (Live) | `https://generativelanguage.googleapis.com/v1beta` (fixed) | Live only, no chat models |
| Azure (Microsoft Foundry) | Your resource name | Chat Completions, Responses, Anthropic Messages, OpenAI Realtime, gpt-live |
| OpenRouter, Groq | Fixed | Chat Completions |
| Ollama, LM Studio, llama.cpp, vLLM | On this PC (`127.0.0.1`), you can change it | Chat Completions, and Responses or Anthropic Messages on some |
| LiteLLM / company gateway, Other | You type it | Chat Completions, Responses, Anthropic Messages, OpenAI Realtime |

### Add a server and its models

1. **＋ Add → New server…**, pick a tile, choose **Next**.
2. Type the address (or the Azure resource name) and the key. Choose **Test and continue**. This asks the server for its model list. It sends no chat.
3. Tick the models you want and choose **Save choice**. For a name that is not in the list (an Azure **deployment name**), type it, pick its **API format** and choose **Add**.
4. Press **Check models** in the server's **⋯** menu. Each model gets one very small request. Live models open a session for about one second and send no audio.

The key is saved encrypted and is **write-only**: Glidebridge never shows it again. A server on another computer must use `https`.

### Model types (badges)

Every model row in **Models & servers** and in the **Choose models** list has a type badge:

| Badge | Type | Where it can be used |
| --- | --- | --- |
| **Chat** | `chat` | The model picker, **Use models for → Chat**, workers, summaries, the **Thinking level** list |
| **Live voice** | `live` | Only **Use models for → Live voice model** |
| **Speech-to-text** | `stt` | Only **Use models for → Speech-to-text** |

Text-to-speech models (`tts`) are not supported: they are not shown, **Get models** leaves them out, and adding one by name or URL says "Text-to-speech models are not supported". Spoken replies use the Windows voices under **On this PC**.

How Glidebridge finds the type (`modelKind` in `app/providers/formats.mjs`):

1. If you chose a **Type** in **Model settings** and it fits the API format, that type is used.
2. A model with a Live format (OpenAI Realtime, gpt-live) is **Live voice**. A model with a speech-to-text format (Audio transcriptions, Deepgram) is always **Speech-to-text**.
3. Else the name is checked: `tts`, `text-to-speech` or `mai-voice` → text-to-speech (not supported, see above); `transcri…`, `whisper`, `speech-to-text`, `stt`, `asr` or `nova-<number>` → **Speech-to-text**.
4. Everything else is **Chat**. ChatGPT models and models that are only listed (not saved) are always **Chat**.

The name check is only a guess. If it is wrong, open **⚙** on the row and change **Type**. **Check models** sends half a second of silence to a Speech-to-text model (no microphone is needed).

**Use this model** is the switch at the start of each row (Chat, Live voice and Speech-to-text). A model that is **off** is used nowhere: not in the model button, not for workers, and not in any list under **Use models for**. If the chat model is switched off, the chat moves to the first chat model that is on (A to Z) and says so; if no chat model is on, you see an error until you switch one on. Off models are never shown in **Use models for**. If you chose a speech-to-text, Live voice or transcription model and then switch it off, its list shows an empty choice (for example **Choose a speech-to-text model**) and a warning says which model is off. Glidebridge does not change it to another model for you: the microphone or Live does not start until you switch it on or choose another one. The Live **Transcription model** is different: a chosen one that is off (or removed) is not used, and **Whisper on this PC** writes your words instead; the list shows it selected, a line under it says which model to switch on (or to add one), and Live says so when it starts. gpt-live runs its tasks with the chat model of the main page: if that model is off, a task gets a short spoken answer that says so. Google Gemini Live has no model rows, so it is always on. The off list is saved as `picker.models` in `preferences.json`. If a chat used a model that is no longer a chat model, the chat goes back to a usable chat model.

### Model settings (one model)

Choose **⚙** on a model row. You see:

- **API format**: how Glidebridge talks to this model (see the table above).
- **Type**: **Auto** (from the format and the name, see **Model types**), **Chat**, **Live voice** or **Speech-to-text**. Live voice fits only a Live format; a speech-to-text format fits only Speech-to-text; Chat and Speech-to-text fit the chat formats. It is saved as `kind`.
- **Language code** (Speech-to-text only, optional): for example `en`. Empty means the language of **Preferences → Voice**.
- **images**: on if the model can see pictures. Screen tasks and Hands-free need it.
- **tools**: on if the model can call tools. If **Check** says **Works without tools only**, turn it off. This switch is only for chat.
- **context size**: how much text the model can read at once. Long chats are summarized before this limit.
- **reply limit**: the most text the model may write in one answer, and the parameter name the server wants.
- **thinking levels**: the levels you can pick in the **Thinking level** list next to the model button.

A model you did not set up is treated as **text only**, with a 32K context, and tools on. ChatGPT models have no **⚙**: their abilities come from the ChatGPT model list, and when the list does not say, from the file `app/capabilities.json` that ships with Glidebridge.

## 2. Workers and summaries

**Use models for** shows both as info lines; there is nothing to choose.

- **Workers** are helper agents that the main model starts for longer jobs. The main model asks for the model list (the `models` tool, chat models only) and picks a model ID for each worker. Workers can only use PowerShell. They use the **Low** thinking level when the model offers it.
- **Summaries**: when a chat gets long, Glidebridge asks the chat model you use to write a short summary of the older part. It also uses **Low** thinking when it can.

## 3. Speech-to-text (dictation and Hands-free)

Speech-to-text turns your voice into text. Then the text goes to the chat model like a typed message.

| Engine | Where | What is sent |
| --- | --- | --- |
| **Whisper base · on this PC** (the default; the multilingual `ggml-base` model, in the installer) | On this PC | Nothing |
| **Whisper large-v3-turbo · on this PC** (optional download, see **On this PC models** below) | On this PC | Nothing |
| A **Speech-to-text** model with the **Audio transcriptions** format (`POST {address}/audio/transcriptions`) | OpenAI, Azure, Groq, vLLM, LiteLLM or Other (for example a local Speaches or faster-whisper server) | Each finished phrase (16 kHz WAV) |
| A model on a **Deepgram** server (`POST /v1/listen`) | `api.deepgram.com` | Each finished phrase (16 kHz WAV) |

Speech-to-text models live in **Models & servers**, like every other model. There is one place to add servers and keys.

**Add a speech-to-text model:**

1. **Preferences → Models & servers** (the link **Add a speech-to-text model under Models & servers** on **Use models for** opens it).
2. On a server you have (OpenAI, Azure, Groq, …) open **⋯ → Choose models**. Type the model name (for example `whisper-1` or `gpt-4o-transcribe`), pick the API format **Audio transcriptions (speech-to-text)** and choose **Add**, then **Save choice**. A name such as `gpt-4o-transcribe` or `whisper-1` is found as Speech-to-text by itself, so the format of the server is also fine.
3. Or choose **＋ Add → Add server → Deepgram** and paste your key. It starts with the model `nova-3`. Deepgram has no model list: use **⋯ → Add model names** for another model.
4. Or **＋ Add → One model by URL** with an address that ends in `/audio/transcriptions` (or a Deepgram `/v1/listen?model=…` address).
5. **Check model** (in **⚙** or **⋯ → Check models**) sends half a second of silence, so it needs no microphone.
6. Choose the model under **Preferences → Use models for → Speech-to-text**. The list shows **Whisper base · on this PC**, **Whisper large-v3-turbo · on this PC** (only after it is downloaded and checked; else a hint tells you where to download it) and every Speech-to-text model on a server that is on and has its key ("model · server"). A `MAI-Transcribe` model is shown with **(not supported yet)** and cannot be chosen: on Azure it uses the Azure Speech API, which Glidebridge does not support yet.

You can change the choice only while the microphone is off.

**Azure example:** add an **Azure** server with your resource name and key. Add the **deployment name** of your transcription model (for example the name you gave a `gpt-4o-transcribe` deployment), not the model family name. Glidebridge sends it to `https://<your-resource>.openai.azure.com/openai/v1/audio/transcriptions` with the `api-key` header.

**Deepgram:** a server type with a fixed address (`https://api.deepgram.com/v1`), the `Token` key header and only the Deepgram format. Its models are always Speech-to-text.

If a speech-to-text model fails, you see an error that starts with **Speech-to-text failed:** and says why. If the server does not have the model, the error names the model and the server (HTTP 404). In dictation the error ends with **Nothing was added.** The same error shows again if it happens again. Glidebridge does **not** switch to Whisper by itself. If its server is turned off or its key is removed, the choice shows **Unavailable model** and the microphone does not start. If you remove the server, the choice goes back to Whisper. **Device check** always uses Whisper base.

### On this PC models

The card **On this PC** is at the top of **Preferences → Models & servers**. It shows the models that run on this computer:

| Model | Size | What you can do |
| --- | --- | --- |
| **Whisper base** | 148 MB, built in (in the installer) | Nothing to do. It is always there. |
| **Whisper large-v3-turbo** (`ggml-large-v3-turbo-q5_0.bin`) | 574 MB (574,041,195 bytes) | **Download** (a progress bar with **Cancel**), then **Installed · Delete** |
| **Windows voices** | Part of Windows | Used to read Hands-free replies aloud |

**The download** happens only when you choose **Download**. Glidebridge never downloads a model by itself.

- It comes from `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin` over https. Hugging Face sends it from its file servers (for example `us.aws.cdn.hf.co`). Only Hugging Face addresses in a fixed list are allowed; any other address stops the download.
- The file is saved in your profile: `%APPDATA%\Glidebridge\models\whisper\` (first as a `.part` file).
- When it is complete, Glidebridge checks the size and the SHA-256. The expected values are fixed in the app code (`app/whisper-models.mjs`): SHA-256 `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2`. If they do not match, the file is deleted and you see an error. A file that was not checked is never used.
- Nothing about you is sent. Hugging Face sees a normal file download from your PC (your IP address).
- **Delete** removes the file. It works only while the microphone is off. If large-v3-turbo was your Speech-to-text choice, the choice goes back to Whisper base.

**Speed.** large-v3-turbo makes fewer mistakes, but it is much slower than base on a CPU. Measured on the development PC (36 logical CPUs, 8 decoder threads, beam search, a 4 s English phrase): base about **1.6 s**, large-v3-turbo about **16 s**. Use it for dictation, where you can wait. For Hands-free, base is the better choice on most PCs.

**If the file goes missing or is damaged:** when the microphone starts, Glidebridge checks the file again (or a stamp of the last check, if size and time did not change). If it is missing or damaged, Glidebridge uses Whisper base on this PC for this time and shows a note. This fallback stays on your PC; it never goes to a server.

**Older versions (speech servers):** before this change, speech servers were added on the **Voice** page and saved in `stt-providers.json` (keys in `account/stt-keys.json`). On the first start of this version Glidebridge moves them once into **Models & servers**: Deepgram becomes a **Deepgram** server; an OpenAI-compatible server becomes **OpenAI**, **Azure** or **Groq** when its address is exactly the address of that service, else **Other** with the same address. Its model becomes a Speech-to-text model and its key moves to the model server key store (still encrypted by Windows, never shown). If a saved server has the same address and the same key, the model joins that server. Your Speech-to-text choice follows the move. The old files are not changed, and a marker file (`stt-migration.json`) makes the move run only once. If the move fails, nothing is changed and the old speech servers keep working as before.

## 4. Spoken replies

**Read hands-free replies aloud** (**Preferences → Use models for**, off by default) speaks the final Hands-free reply with a **Windows voice** on this PC. Nothing is sent online for this. Live does not use it: in Live the Live model speaks.

## 5. Live voice

Live is a spoken conversation with a cloud voice model. Your microphone audio, and the screenshots the model takes, go to the Live provider while Live is on.

| Live type | Server | How it works | Tools |
| --- | --- | --- | --- |
| **OpenAI Realtime** | OpenAI key, Azure realtime deployment, gateway | Turn-based: you speak, the model answers | Yes, the model calls them itself |
| **gpt-live** (`gpt-live-1`) | Azure, OpenAI (not yet tested with a real OpenAI key) | Full-duplex: it listens while it talks | Through the chat model of the main page |
| **Google Gemini Live** | Gemini key | Turn-based, you can interrupt | Yes, the model calls them itself |

In **Preferences → Use models for → Voice – Live conversation**:

- **Live voice model**: one list with the Live voice models you added, shown as model and server. Only added models with the **Live voice** type that are on are in this list. There is no **Other…**: to use another model, add it to the server under **Models & servers** first. A server with a key but no Live model is not in the list. Google Gemini Live has no model rows, so `gemini-live-1` is always in the list when the key is saved. If you typed a model under **Other…** in an earlier version and it is not added, it is not shown: the list shows an empty choice, a warning says "is not added", and Live does not start until you add it or choose another one.
- Live does not use the **Speech-to-text** setting; it sends your audio to the Live voice model.
- **Voice**. The list has **Other…** for a name that is not listed.
- **Transcription model**: only for OpenAI Realtime. It writes what you say as text in the chat. The list starts with Whisper on this PC, named as in **Speech-to-text** (**Whisper base · on this PC**, or **Whisper large-v3-turbo · on this PC** when that is your Speech-to-text choice and it is downloaded). Then come the **Speech-to-text** models of the same server that are on, as "model · server". A `MAI-Transcribe` model is shown with **(not supported yet)** and cannot be chosen. With a server model, the server writes your words (on Azure, add your transcription **deployment name** as a model first). With Whisper on this PC, your words are written on this computer and nothing extra is sent. If you did not choose one, the first server model that can be used is used; if there is none, Whisper on this PC. If the server has speech-to-text models that are off, a line says "Switch on … under Models & servers to use the server."; if it has none that can be used: "Add a speech-to-text model (for example gpt-4o-transcribe) under Models & servers to use the server." If a saved model is gone or not supported, a line says so and Whisper on this PC is used.
- **Tasks with gpt-live**: gpt-live has no tools of its own. It hands each task to Glidebridge, and the chat model selected on the main page does it, with the same tools and checks as a typed message. The result is said aloud. There is no setting for this.
- **Microphone during replies** (was **Echo guard**): **Muted while it speaks (speakers)** (the microphone is ignored while the voice speaks) or **Always open (headset)** (you can interrupt by voice). **gpt-live always uses Always open**: it listens while it talks and sends audio all the time, so Muted would keep the microphone muted. Use headphones with gpt-live.
- **Time limit**: 5, 10 or 15 minutes.

## 6. When something does not work

- **The Live button is gray.** The reason is shown as a short line under the message box (for example "Live: Turn off the microphone first"). Live cannot start while dictation or Hands-free is on, while a task runs, or when no Live voice model with a key is chosen under **Use models for**.
- **The first click on Live shows a notice.** This is on purpose. Read it and choose to start. It tells you that audio and screenshots go online.
- **Check model works, but Live does nothing.** **Check** opens a session and sends **no audio**. So it cannot show sound problems. Try **Always open (headset)** in **Microphone during replies** (gpt-live always uses it). Then look at the `live` rows in the diagnostics log (**Preferences → Privacy & diagnostics → Show log file**). The end row counts the audio frames sent, the highest microphone level, the time the microphone was muted during replies and the names of the server events. It never holds audio or text.
- **Live ended with an error.** The `live` end row has `errorName`: the server's own name for the error that ended the session (for example `invalid_api_key` or `INVALID_ARGUMENT`), and `errorNames`: a count of every server error name in the session (at most 10 names, also from failed turns). Only names are kept, never the error message.
- **Live ended: the conversation got too long.** The Live model can only keep a limited amount of talk. When the server says the talk is too long, Live ends and says: "The Live conversation got too long for the model. Start Live again to continue; your chat is kept." Start Live again: the new session gets a short piece of the recent chat.
- **Live did not start, with no message.** The diagnostics log has a `live` row with `phase: refused` and a short code (for example `busy` or `no-provider`).
- **"Not found" on Azure.** The name is not a deployment. Add the exact **deployment name** and press **Check**.
- **A screen task says the model cannot see.** Turn on **images** in **Model settings**, or pick a model that can see.
