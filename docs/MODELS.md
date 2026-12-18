# Model types in Glidebridge

Glidebridge uses different kinds of models for different jobs. This page tells you which kind does what, where you set it, and what to do when something does not work. Step-by-step recipes for each server are in the [README](../README.md#add-models). More details are in the [Guide](GUIDE.md).

## Overview

| Job | Model type | Where you choose it | Runs where |
| --- | --- | --- | --- |
| Chat, screen tasks, Hands-free answers | Chat model | Model button (the model picker) | ChatGPT, or a server you added |
| Workers (helper agents) | Chat model | The main model picks one | Same as chat |
| Chat summaries (long chats) | The chat model you use | Nothing to choose | Same as chat |
| Dictation and Hands-free speech to text | Speech engine | **Preferences → Voice → Speech engine** | On this PC (Whisper), or a speech server you added |
| Spoken Hands-free replies | Windows voice | **Preferences → Voice** | On this PC |
| Live voice | Live model | **Preferences → Voice → Live voice** | OpenAI, Azure or Google Gemini |

```mermaid
flowchart LR
  You((You)) -->|type| Chat[Chat model]
  You -->|speak: dictation or Hands-free| STT[Speech engine] -->|text| Chat
  Chat -->|reply text| Out[Chat window or widget]
  Out -->|Hands-free, optional| TTS[Windows voice]
  You -->|speak: Live| Live[Live model]
  Live -->|tools, gpt-live only| Backend[Backend for tools]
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
| **Azure gpt-live (Live)** | Live voice only (see part 4) |

### Server types (presets)

Choose **Preferences → Models → ＋ Add → New server…** and pick a tile. The tile fills in the address, the key header and the format.

| Tile | Address | Formats |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` (fixed) | Responses, Chat Completions, OpenAI Realtime |
| Anthropic | `https://api.anthropic.com/v1` (fixed) | Anthropic Messages |
| Google Gemini (Live) | `https://generativelanguage.googleapis.com/v1beta` (fixed) | Live only, no chat models |
| Azure (Microsoft Foundry) | Your resource name | Chat Completions, Responses, Anthropic Messages, OpenAI Realtime, Azure gpt-live |
| OpenRouter, Groq | Fixed | Chat Completions |
| Ollama, LM Studio, llama.cpp, vLLM | On this PC (`127.0.0.1`), you can change it | Chat Completions, and Responses or Anthropic Messages on some |
| LiteLLM / company gateway, Other | You type it | Chat Completions, Responses, Anthropic Messages, OpenAI Realtime |

### Add a server and its models

1. **＋ Add → New server…**, pick a tile, choose **Next**.
2. Type the address (or the Azure resource name) and the key. Choose **Test and continue**. This asks the server for its model list. It sends no chat.
3. Tick the models you want and choose **Save choice**. For a name that is not in the list (an Azure **deployment name**), type it, pick its **API format** and choose **Add**.
4. Press **Check models** in the server's **⋯** menu. Each model gets one very small request. Live models open a session for about one second and send no audio.

The key is saved encrypted and is **write-only**: Glidebridge never shows it again. A server on another computer must use `https`.

### Model settings (one model)

Choose **⚙** on a model row. You see:

- **API format**: how Glidebridge talks to this model (see the table above).
- **images**: on if the model can see pictures. Screen tasks and Hands-free need it.
- **tools**: on if the model can call tools. If **Check** says **Works without tools only**, turn it off. This switch is only for chat. It is **not** the Live **Backend for tools**.
- **context size**: how much text the model can read at once. Long chats are summarized before this limit.
- **reply limit**: the most text the model may write in one answer, and the parameter name the server wants.
- **thinking levels**: the levels you can pick in the **Thinking level** list next to the model button.

A model you did not set up is treated as **text only**, with a 32K context, and tools on. ChatGPT models have no **⚙**: their abilities come from the ChatGPT model list, and when the list does not say, from the file `app/capabilities.json` that ships with Glidebridge.

## 2. Workers and summaries

- **Workers** are helper agents that the main model starts for longer jobs. The main model asks for the model list (the `models` tool) and picks a model ID for each worker. Workers can only use PowerShell. They use the **Low** thinking level when the model offers it.
- **Summaries**: when a chat gets long, Glidebridge asks the chat model you use to write a short summary of the older part. It also uses **Low** thinking when it can.

## 3. Speech engine (dictation and Hands-free)

The speech engine turns your voice into text. Then the text goes to the chat model like a typed message.

| Engine | Where | What is sent |
| --- | --- | --- |
| **On-device Whisper** (the default; the multilingual `ggml-base` model) | On this PC | Nothing |
| **OpenAI-compatible server** (`POST /audio/transcriptions`) | OpenAI, Groq, Azure, a local Speaches or faster-whisper server | Each finished phrase (16 kHz WAV) |
| **Deepgram** | `api.deepgram.com` | Each finished phrase (16 kHz WAV) |

**Add a speech server:** **Preferences → Voice → Speech engine**, then **Speech servers → Add server**. Type the address, the key and the model name. **Test** sends half a second of silence, so it needs no microphone. Then choose the server in the list.

**Azure example:** address `https://<your-resource>.openai.azure.com/openai/v1`, your Azure key, and as **model** the **deployment name** of your transcription model (for example the name you gave a `gpt-4o-transcribe` deployment), not the model family name.

If a speech server fails, you see an error. Glidebridge does **not** switch to Whisper by itself. **Device check** always uses Whisper.

## 4. Spoken replies

**Read hands-free replies aloud** (**Preferences → Voice**, off by default) speaks the final Hands-free reply with a **Windows voice** on this PC. Nothing is sent online for this. Live does not use it: in Live the Live model speaks.

## 5. Live voice

Live is a spoken conversation with a cloud voice model. Your microphone audio, and the screenshots the model takes, go to the Live provider while Live is on.

| Live type | Server | How it works | Tools |
| --- | --- | --- | --- |
| **OpenAI Realtime** | OpenAI key, Azure realtime deployment, gateway | Turn-based: you speak, the model answers | Yes, the model calls them itself |
| **Azure gpt-live** (`gpt-live-1`) | Azure | Full-duplex: it listens while it talks | Only through a **Backend for tools** |
| **Google Gemini Live** | Gemini key | Turn-based, you can interrupt | Yes, the model calls them itself |

In **Preferences → Voice → Live voice**:

- **Provider**, **Model** and **Voice**. Each list has **Other…** for a name that is not listed.
- **Transcription model**: only for OpenAI Realtime. It writes what you say as text in the chat. If you did not choose one, Glidebridge uses a model on the same server whose name contains `transcribe` (for Azure, your transcription deployment). If there is none, it uses `gpt-4o-mini-transcribe`. The list marks this one with **(default)**. **On Azure it must be a deployment name**: if your deployment has another name, choose **Other…** and type it.
- **Backend for tools**: only for Azure gpt-live. Choose a **Responses** model on the same Azure server. The tools then run through that model. With **None - talk only (no tools)**, Live only talks. The **tools** switch in **Model settings** does not change this.
- **Echo guard**: **Speakers** (the microphone is ignored while the voice speaks) or **Headset** (you can interrupt by voice). **Azure gpt-live always uses Headset**: it listens while it talks and sends audio all the time, so Speakers would keep the microphone muted. Use headphones with gpt-live.
- **Time limit**: 5, 10 or 15 minutes.

## 6. When something does not work

- **The Live button is gray.** The reason is shown as a short line under the message box (for example "Live: Turn off the microphone first"). Live cannot start while dictation or Hands-free is on, while a task runs, or when no Live provider with a key is chosen.
- **The first click on Live shows a notice.** This is on purpose. Read it and choose to start. It tells you that audio and screenshots go online.
- **Check model works, but Live does nothing.** **Check** opens a session and sends **no audio**. So it cannot show sound problems. Try **Headset** in **Echo guard** (gpt-live always uses it). Then look at the `live` rows in the diagnostics log (**Preferences → Privacy & diagnostics → Show log file**). The end row counts the audio frames sent, the highest microphone level, the time the echo guard muted the microphone and the names of the server events. It never holds audio or text.
- **Live did not start, with no message.** The diagnostics log has a `live` row with `phase: refused` and a short code (for example `busy` or `no-provider`).
- **"Not found" on Azure.** The name is not a deployment. Add the exact **deployment name** and press **Check**.
- **A screen task says the model cannot see.** Turn on **images** in **Model settings**, or pick a model that can see.
