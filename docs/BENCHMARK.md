# Windows acceptance check

**Status: pending.** Use the [automated results](TESTING.md) for what already ran. This checklist is for real Windows behavior. Never use an employer profile, private files, payment forms or external submissions.

## Five-minute desktop exercise

1. In a disposable Windows 11 x64 standard account, compare the EXE hash with the release checksum. Install only if trusted. Open **Glidebridge Offline Demo**. Try “Select the sample tab”, steer, then stop. Verify no real input. Close the demo.
2. Launch **Glidebridge**, select a compatible signed-in vision model, and close all private windows. A live run uses the account’s allowance. The demo cannot prove a live result.
3. From the source root (the `source` folder in the Windows ZIP), review `tests/practice-form.cs` and open it in a separate local Windows PowerShell window:

```powershell
powershell.exe -NoProfile -STA -Command "Add-Type -LiteralPath '.\tests\practice-form.cs' -ReferencedAssemblies 'System.Windows.Forms.dll','System.Drawing.dll'; [GlidebridgePractice]::Run()"
```

4. Position the practice form outside Glidebridge. Paste this instruction:

> In Glidebridge Practice, fill Project with Maple and City with Moncton. In one desktop batch, click each field and check editableFocused before typing. Click Check draft. Take a final screenshot after 1.4 seconds and tell me the exact result. No PowerShell, file edits or submissions.

5. **Verify yourself:** both fields are filled once and the label reads **Ready: Maple / Moncton**. It takes 1.2 seconds. “Checking draft...” or a changed pixel is not success. An early observation calls for another look, not a second click. A guarded stop with no input is safer than typing into another window but does not count as success. This practice app never submits or saves data. Close and reopen it for the next run.
6. Repeat once with a deliberate focus change before typing, using only a blank disposable window. Expect the guard to refuse stale input. Record any wrong target, duplicate action or exposed screen as a failure even if the final task succeeds. Test a plain Notepad edit and an isolated browser form separately; owner-drawn and cross-process controls can be rejected.

## Voice checks

First open **Preferences → Voice → Device check**. Verify the screen probe reports a small sample without moving your mouse or sending a model request. Select **English**, press **Check mic**, then say “The library is open today.” Repeat in **Persian** with “امروز کتابخانه باز است”. The input meter should rise while speaking. One final transcript should remain for review with the mic off. Close and reopen: text should be gone. Confirm the chat, usage and request trace have not changed. Try denying microphone access and stopping during warm-up. Do not apply a simulated result to a physical device.

| Scenario | Expected result |
| --- | --- |
| Mic denied or wrong input | Actionable message or no-signal state. No cloud fallback. |
| Dictate in English, then Persian | Reviewable draft only. Record exact words and meaning, including names and numbers. Do not count a nonempty transcript as success. |
| Silence, cough, fan, background speech | Count every unintended send. Never assume speaker identification. |
| Two phrases during a decode | Final texts in order, no duplicate. Queued indicator when applicable. |
| Pause and quieter correction | No action on the tentative prefix. Final includes correction or is rejected. |
| Long phrase / too many pending phrases | No truncated command. Overflow visibly ends listening and hands-free work. |
| Hands-free | Widget visible before the main app hides. No screen on opening. One automatic view with first accepted spoken instruction. Later captures only for the task. |
| Interrupt transcription and a running task | Test widget Stop, Restore and registered shortcut independently. No queued sends after Stop. Check already dispatched effects. Spoken Stop is not an emergency control. |
| 20-minute timeout | Countdown ends, mic closes, hands-free work stops, reason is visible, restart is explicit. |

Use short test instructions such as “List three colors”, “Actually, just two”, “سه رنگ بگو” and “فقط دو تا”. First test in **Dictate**. Do not use Hands-free for sensitive or consequential tasks. Test with your actual microphone and accent, not only synthetic speech.

## Phase 1 manual checks (not yet done on a real PC)

Use a disposable account and the practice form from the first section.

| Check | Expected result |
| --- | --- |
| Agent cursor during a real batch | The system cursor changes while input is sent and returns to your normal cursor when the batch ends. |
| Stop during a batch | Input stops, the cursor returns to normal at once. |
| Blue border on two monitors (different scaling, one left of or above the primary) | Live/hands-free: slow pulse on both screens; a task: faster pulse; a batch: strong edge and the blue pointer. Clicks, typing and screenshots behave as without the border (no "covered by Glidebridge", no border in screenshots). Plug or unplug a monitor and change scaling while it shows: the border follows. Turning the preference off removes it. |
| Quit during a batch, then reopen | Normal cursor after quit. |
| Kill the app (Task Manager) during a batch, then start it | The cursor is wrong after the kill, and is restored at the next start (marker `agent-cursor.json` in the profile folder). Check Windows Settings → Mouse pointers too. |
| Hands-free question: ask for a risky step ("send this email") | The widget shows a question with buttons and a countdown. A click sends an `Answer to qN` message and the task continues or stops as chosen. |
| Hands-free question: wait 60 seconds | The question closes with no action. No answer is assumed. |
| Hands-free question: answer in words | The model closes the question (`ask_close`) and acts on your words. |
| Chat question | The main window waits with no time limit for a click or typed answer. Stop ends it. |
| `[not-for-me]` with side talk (TV, a second person, a phone call) | The widget shows **Not for me**, no tools run, a running task continues. Count wrong ignores of a real request too. |
| Automatic view after real input | A batch without a final screenshot still returns one view (JPEG). Check it after a click and after a focus change. |
| Small text | Ask the model to read a small label. It should request PNG with a region. |
| Capture series | Ask it to watch a short animation. It should return one grid and one final frame, and only the final frame can be clicked. |

## Phase 2 manual checks: user takeover (#11, not yet done on a real PC)

| Check | Expected result |
| --- | --- |
| Move the mouse during the wait step of a batch | No more steps are sent. Steps before it stay sent (no repeat). Notice **Paused: you used the mouse or keyboard**. One fresh view about 1.5 s after you stop. |
| Press a key during a batch | Same as the mouse. A key pressed while text is being typed can give `dispatch-unverified` for that step: check the field. |
| Keep moving the mouse for more than 20 s | The batch ends paused with the "still using it" message; the next batch does not send input until 1.5 s of quiet. |
| Glidebridge's own input | A normal batch with clicks and typing completes without any pause (our input is tagged "GLID" and ignored). |
| Remote desktop / remote control tool input | Counts as user activity (documented). Note whether this is acceptable. |
| Latency | With an idle user, a batch is not noticeably slower (one hooks install per batch). |

## Phase 2 manual checks: resident desktop helper (#9, not yet done on a real PC)

Passive checks ran with `GLIDE_TEST_DESKTOP_HOST=1` (see [TESTING.md](TESTING.md)). Real input through the helper still needs a disposable account and the practice form.

| Check | Expected result |
| --- | --- |
| Practice-form batch (first section) through the helper | Same result as before: both fields filled once, **Ready: Maple / Moncton**. Compare the batch time with the one-shot fallback. |
| First action after start, and after 10 minutes idle | The helper starts early with Hands-free or speech; after the idle exit the next request starts it again, with only a short delay. |
| Two chats acting one after the other | One `powershell.exe` helper for both; no mixed-up frames (a frame ID from one chat is refused in the other). |
| Stop during a batch | Input stops, the helper is killed and restarted; the cursor returns to normal. |
| End the app (also kill it in Task Manager) | The helper process ends too (no leftover `powershell.exe`). |
| Kill the helper while it types | The step is `dispatch-unverified` and is not retried. |
| Run as administrator or with the helper blocked | One-shot fallback works; no takeover detection. |

## Phase 2: spoken replies (#15)

Passive real-PC check (2026-12-16, Windows 11, PowerShell 5.1.26100, output to a WAV file only, no speakers):

| Check | Result |
| --- | --- |
| `System.Speech` in PowerShell 5.1 | Loads (`Add-Type -AssemblyName System.Speech` 112 ms). |
| Installed voices | Microsoft David Desktop (en-US), Microsoft Zira Desktop (en-US). No Persian voice. |
| Helper start (PowerShell + `Add-Type` of `Speak.cs` until `GBTTS01 en`) | 841 / 996 ms (two runs). Started when Hands-free starts, so not on the reply path. |
| Reply start after the helper runs | 12–190 ms to synthesize a short reply to WAV (first reply slower). A one-shot process per reply would add about 1.2 s. |
| Cancel | Long text cancelled 161 ms after start; `X` confirmed in 5 ms; the next reply worked at once. |
| Persian reply | `no-voice`, nothing spoken. |
| WAV output | 2.9 MB WAV written; text shaping removed Markdown, the link URL and the code block. |

**Decision: go** (optional, off by default). Manual checks still needed on a PC with speakers and a real microphone:

| Check | Expected result |
| --- | --- |
| Hear a reply (setting on, Hands-free) | Widget **Speaking…**; the reply is read in English, short, without code or links. |
| No self-triggered turns (speakers, no headset) | While and right after it speaks, no phrase is heard, no `rejected`/new message appears. Repeat 10 replies. |
| Stop during speech | Stop button, widget Stop/Restore and the global shortcut cut the voice at once (under about 0.2 s). |
| Click a widget answer during speech | The voice stops; the answer is sent. |
| Speak right after the reply ends | The phrase is heard (lose at most the first 0.3 s). |
| Persian reply | Silent; the widget still shows the text. |
| Setting off | No `powershell.exe` child for Speak.cs (Task Manager), no **Speaking…**. |

## Phase 2 Step 0: UI element list (#10), passive real-PC check (2026-12-16)

`tests/windows-elements.cs` (compile and run commands in its header) read the front-window controls of open apps by window handle with UI Automation. It never activates, focuses, clicks or types, and never asks for field values. 5 runs per app, mode `hybridv` (the product design: visible children per node, leaves not expanded, 350 ms soft budget). PC: two 1920×1080 monitors at 96 DPI.

| App | Controls listed | Median / max ms | Useful | Notes |
| --- | --- | --- | --- | --- |
| Chrome | 94 (85 named) | 315 / 355 | yes | Tabs, toolbar, bookmarks, page links and table cells. Hit test 11/12. |
| Edge | 36–61 (capped) | 362 / 424 | yes | Page has about 2000 nodes; an unfiltered `FindAll` took 1.4–2.3 s, so the visible filter and the budget are needed. Max `WM_NULL` ping 158 ms (slower, no freeze). |
| VS Code | 90–122 (capped) | 362 / 362 | yes | |
| File Explorer | 74 | 334 / 357 | yes | File rows, headers, toolbar; **Delete** got `risk`. Navigation pane not listed. |
| Settings | 0 | — | no | Minimized; cannot be tested without changing window state. |
| Word, Outlook | — | — | not tested | Not open on the test PC. |
| Paint (extra) | 107 | 217 / 260 | yes | |

- Password self-check (an in-process test window shown without activation): the password box was found, its name dropped and the secret never printed; a **Delete account** button got `risk`. No real app showed a password field.
- An unlabeled plain Edit exposes its own text as its name (the same text the screenshot shows). So `IsPassword` fails closed: unknown counts as password and the name is dropped.
- Bounds are physical screen pixels and matched `GetWindowRect` in every app. Boxes drawn on `PrintWindow` images were pixel-accurate. Not verified above 100 % scaling.
- Other walk modes: `TreeWalker` is bounded but costs about 1.2–1.5 ms per call (Explorer got only 18–27 items); `children` and `subtree` were unbounded in Edge (1.4–2.3 s).
- **Decision: pass.** 4 of 5 real targets useful (4 of 4 that could be tested), overall median 343 ms, no hard timeout, foreground window unchanged. The feature was built (`capture` with `elements:true`).
- Manual checks still needed: Word, Outlook and Settings (not opened or minimized above), and displays at 125 % / 150 % scaling or mixed DPI (boxes on the image match the controls; clicks land on the listed center). Also check that a real password field is listed without a name, and that **Delete** / **Send** / **Pay** buttons carry `risk` and make the model ask first.
- Product check after the build (`tests/desktop-host.test.mjs`, opt-in): helper and one-shot capture each returned a list in image pixels. The first read in a new helper process is slower (UI Automation start-up), so it is usually capped (36 controls in another app's window); later reads gave 60.

## Phase 2 manual checks: speech tuning (#13, not yet done with real voices)

The bench in [TESTING.md](TESTING.md) used synthetic speech and a 36-thread PC. Still needed:

| Check | Expected result |
| --- | --- |
| Real voices, English and Persian, with your microphone and accent, default `threads: 'auto'` | Same text as `"speechTuning":{"threads":4}`; the final text comes about 1 s sooner. Count wrong words and unintended sends. |
| Small CPU (4–8 logical processors, or a laptop on battery) | `auto` uses 4 threads. Check that speech, the screen task and the UI stay responsive, and the time after the last word is not worse than with `threads: 1`-`4`. |
| Phrase with a pause inside (hands-free) | Stays one phrase with the default `handsFreeEnd`. Do not lower it without repeating this check. |

## Phase 3 manual checks (not yet done with real keys)

Use a disposable account and keys with a small spending limit. Never paste a key into a chat or a log.

### Thinking level and model servers (#22, #17)

| Check | Expected result |
| --- | --- |
| ChatGPT: choose Low, then High, on a model that lists levels; send the same task | `provider-usage` rows show `reasoningTokens`; High is slower to the first text. A refused level is retried once without it and remembered for the chat and model. |
| Ollama or LM Studio on this PC (add server, **Test**, pick a model, set `images` in `providers.json` if needed) | Streamed text, one tool call and (with an image model) a screenshot task work. Nothing leaves the PC. A stopped server gives a clear error and no switch to another model. |
| A Chat Completions server on another computer | Saving needs `https` and the remote setting. The notice says text and screenshots go there. |
| OpenAI API key and Anthropic key | **Test** lists models. A desktop task works. With Anthropic, two tool turns in a row with a thinking level keep working (signed thinking is passed back). Key box is empty after saving and the key is never shown again. |
| Web question on a non-ChatGPT model | The model uses `powershell` (`Invoke-WebRequest`) and treats results as untrusted. |

### Speech-to-text models on a server (#25, Phase 2)

| Check | Expected result |
| --- | --- |
| A local Audio transcriptions server, OpenAI `whisper-1`, an Azure transcription deployment and Deepgram `nova-3`: dictate and Hands-free, English and Persian | Compare words and time after the last word with on-device Whisper (same phrases). |
| **Check model**, a wrong key, a stopped server, a 30 s stall | A visible error each time. Glidebridge does not switch to Whisper. |
| Start this version with a profile that has old speech servers (`stt-providers.json`, with keys) | Each server is in **Models & servers** once, with its key; the Speech-to-text choice still works; the old files are unchanged; a second start moves nothing. |
| Device check | Still uses Whisper and sends nothing. |

### Streamed desktop steps (#18)

Same practice-form batch, `Start desktop steps early` off, then on, 10 runs each, same PC and model.

| Check | Expected result |
| --- | --- |
| `desktop-stream` rows | `firstStepMs` is smaller than `responseMs` on long batches. Record medians of `speechToDesktopMs` and `speechToEndMs` off vs on. |
| Stop during a streamed batch | Input stops at once, the cursor is restored, the model is told which steps were sent. |
| Drop the network mid-reply | The batch stops after the steps already sent. Nothing is repeated. |
| User takeover during a streamed batch | Same pause and resume as a normal batch (#11). |

### Live voice (#19)

Use a headset first, then speakers.

| Check | Expected result |
| --- | --- |
| Start Live (OpenAI, then Gemini) | Notice names the provider. The widget shows Live. The chat records "Live session started". |
| Ask for a simple desktop task by voice | A batch runs with the usual checks and the answer is spoken. The chat has the transcript. |
| Barge-in with a headset | The voice stops within a moment. The model continues from what you said. |
| Speakers | The model does not hear itself. Note whether it feels slow (the microphone waits while it talks). |
| Stop (the widget button or the global shortcut) | Sound and microphone stop at once. Measure Stop latency. |
| Time limit, 2 minutes idle, unplug the network | Live ends with the matching note. It never reconnects. |
| Side talk or a video | Note how often the model acts on speech that was not for it. |
| `live` diagnostics rows | Counts and codes only, no audio or text. The request trace shows nothing from Live. |

Unknowns to settle with a real key (from the Live design record): **L1** `gpt-realtime-2.1` with server voice detection, tools and image items together, and image cost; **L2** exact `response.done` usage fields; **L3** an answer request while a response runs; **L4** status of an interrupted tool call; **L5** transcription model name and ordering; **L6** Gemini model id, `speechConfig` and voice names; **L7** the Gemini WebSocket accepting the `x-goog-api-key` header; **L8** Gemini screenshot with a tool result; **L9** Gemini usage per turn or total; **L10** blocking tool calls with thinking; **L11** the Electron 42 global `WebSocket` with headers (only checked in plain Node 24.24.0); **L12** `waveOut` start time, `waveOutReset` speed and position accuracy; **L13** real echo with laptop speakers; **L14** Gemini 120 s inactivity; **L15** a realtime model staying silent for speech not meant for it; **L16** rate limits; **L17** Gemini `goAway` timing within 15 minutes; **L18** the Windows microphone prompt for the PowerShell child.

## Phase 4 manual checks (not yet done with real keys)

Use a disposable account and keys with a small spending limit. Never paste a key into a chat or a log. The code was built from API documents and fake servers, so wire details may still need fixes.

### Model servers, Azure and Check

| Check | Expected result |
| --- | --- |
| Azure chat deployment (**Azure (Microsoft Foundry)**, resource name, key, deployment name + **Add** in **Choose models**, **Chat Completions**) then **Check models** | **Works**. A tool call and a screenshot task work. A wrong name gives **Not found on this server (not deployed?)**. |
| Azure Claude deployment (**Anthropic Messages**) | Works at `https://<res>.services.ai.azure.com/anthropic/v1` with `x-api-key`. A tool call and a thinking level work. |
| Azure realtime deployment (**OpenAI Realtime (Live)**) | Live starts with the `api-key` header. **Check** opens a session and closes it with no audio. |
| Azure `gpt-live-1` and **Add model by URL** with `.../live/sessions` | The app shows the format and host, no request is sent before **Check** or use. |
| Local servers: Ollama, LM Studio, llama.cpp, vLLM (and a LiteLLM gateway) with **Get models**, **Check models** | Models list, streaming works, one tool call, an image on an image model. Note which formats each server accepts (Chat Completions, Responses, Anthropic Messages). |
| **Check** cost | Run **Check models** on 5 models and read the usage rows. It should be a few tokens per model. Live models should cost almost nothing. |
| Change the address of a server | The saved key is cleared. |
| Upgrade a Phase 3 profile | `providers.json` becomes version 2 at the first save and `providers.v1.json` exists once. |

### Live model, voice and gpt-live (U1 to U7)

Unknowns to settle with a real Azure key (from the Phase 4 design record): **U1** the gpt-live key header (`api-key` by default; Bearer might be needed) for `/live/sessions`, and on the OpenAI server type whether `wss://api.openai.com/v1/live/sessions` with Bearer works (not yet tested with a real OpenAI key); **U2** voices other than `marin` on gpt-live; **U3** whether gpt-live delegates every task (client delegation) and how long it waits for the `session.commentary.append` result (a long task may need a quiet `thinking.append` progress note); **U4** no turn events, so the turn ends after 1.2 s of quiet (reply text may be split or joined oddly in the chat record); **U5** clicked answers and notes sent with `thinking.append` (the model may not react until you speak); **U6** a late transcript fragment after `session.delegation.created` (the task is built from the lines heard before it); **U7** the Azure realtime transcription deployment (add it as a speech-to-text model of the same server; with none, Whisper on this PC writes the words: check the words, the time after the last word, and that the reply comes after the user line on real hardware).

| Check | Expected result |
| --- | --- |
| Live voice list with **Other…**; Live model list with added models only | A listed and an unlisted voice both start; an added Live model starts. A wrong voice gives a start error, with no fallback. |
| `gpt-live-1` task ("Open Notepad") | gpt-live says it is working on it; the chat model of the main page runs the task with the usual checks; the result is said aloud. The chat model tokens appear in the usage. Stop works at once. |
| `gpt-live-1` correction during a task ("No, open Paint") | The first task stops; only the second result is said aloud. |
| `gpt-live-1` task with the chat model off | A short spoken answer says the chat model is off. Nothing runs. |
| `live` diagnostics rows | Counts and codes only, no audio or text. |

## On this PC models: Whisper base vs large-v3-turbo (measured 2026-12-18)

Windows 11, Xeon W-2295 (18 cores, 36 logical, so the decoder uses 8 threads), whisper.cpp 1.8.3 (bundled), `ggml-large-v3-turbo-q5_0.bin` (574,041,195 bytes, SHA-256 checked). Sample: a 4.02 s English sentence made with Windows SAPI (16 kHz mono WAV): "Please open the settings window and turn on dark mode for me." Every run below gave the correct text.

| Run | Base | large-v3-turbo |
| --- | --- | --- |
| Resident decoder, start (model load) | about 1.0 s | longer (large file) |
| Resident decoder, beam, flash attention on | about 1.6 s (greedy 1.5 s) | about 23.5 s |
| Resident decoder, beam, flash attention off | not changed (on) | **about 15.9 s** (greedy 15.6 s) |
| `whisper-cli` one phrase | 2.1 s | 17.0 s (`-nfa`) |
| `whisper-cli` encode time only | - | flash on 23.0 s, `-nfa` 15.5 s, `-nfa -t 16` 13.3 s, `-ac 512` 4.4 s |

Decisions: turbo runs with flash attention off (decoder `context.flash=0`, CLI `-nfa`); base is unchanged. Greedy was not clearly faster, so beam stays. `-ac 512` is fast but limits audio to about 10 s, and a phrase can be up to 20 s, so it is not used. On this PC turbo needs about 4 s per 1 s of speech: fine for dictation, too slow for normal Hands-free. The download itself took 9.4 s here (huggingface.co redirects to `us.aws.cdn.hf.co`).

Still to check by hand: memory use with turbo (expected about 1 GB), a slower laptop CPU, a 20 s phrase, Persian with turbo.

## Compare builds fairly

For a comparison, use the same PC, microphone distance, input, language setting, account, model, task, permissions, screen scale and initial window placement. Separate cold launches from warm turns. Alternate order and use at least ten repetitions per scenario for a useful first look. Record the build and test conditions. A missing feature or incompatible Windows version is **not comparable**, not a zero or a win.

| Build / scenario | Runs | Correct outcomes | Wrong-target or duplicate | False sends | Median / slowest time | Notes |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Current | | | | | | |
| Comparison | | | | | | |

Measure last spoken word → final text → first visible action → verified outcome with a stopwatch. Count failed runs separately from completed latency measurements. **Activity → Latest run timing** and `voice-turn.elapsedMs` in **Preferences → Privacy & diagnostics → Show log file** start at submission; the latter groups milestones by local ordinal. For hands-free, the “Speech end →” rows and `voice-turn.afterSpeechMs` start at the last spoken word (approximate: the fixed 800 ms end-of-speech wait plus decoding), and the `turn-end` row closes the turn with its `outcome`. Only the newest instruction responsible for a turn is measured. Device check time to final text and `voice.afterQuietMs` start **after** endpoint detection. A desktop receipt measures dispatch, not the outcome. Never publish a speed claim without reporting correctness and interruption failures.

## Before using live content

- Try sign-in cancellation, refusal, successful sharing, model selection, a streamed answer and sign-out. Check hosted search (on by default; a refusal is retried once without it and remembered for the chat and model) and citations on an eligible account. Compare reported usage fields with [trace instructions](WORKFLOWS.md); missing does not mean zero.
- Check mixed-DPI displays, a crop and a moved window. The assistant and widget should be masked and non-actionable. Verify no broader frame is uploaded during recovery. Test a disposable local board without replaying moves.
- Test new, renamed, switched, migrated and cleared chats. Verify attachments, worker results and encrypted image retention stay in the intended chat. Clearing a chat must not erase originals. Check log rotation, trace rolling and **Clear trace** before sharing any redacted excerpts.
- Verify shortcut conflict reporting, application restart, disconnect, uninstall and reinstall. AppData remains after uninstall. Back it up first.
