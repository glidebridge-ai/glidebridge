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

First open **Preferences → Device check**. Verify the screen probe reports a small sample without moving your mouse or sending a model request. Select **English**, press **Check mic**, then say “The library is open today.” Repeat in **Persian** with “امروز کتابخانه باز است”. The input meter should rise while speaking. One final transcript should remain for review with the mic off. Close and reopen: text should be gone. Confirm the chat, usage and request trace have not changed. Try denying microphone access and stopping during warm-up. Do not apply a simulated result to a physical device.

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

## Compare builds fairly

For a comparison, use the same PC, microphone distance, input, language setting, account, model, task, permissions, screen scale and initial window placement. Separate cold launches from warm turns. Alternate order and use at least ten repetitions per scenario for a useful first look. Record the build and test conditions. A missing feature or incompatible Windows version is **not comparable**, not a zero or a win.

| Build / scenario | Runs | Correct outcomes | Wrong-target or duplicate | False sends | Median / slowest time | Notes |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Current | | | | | | |
| Comparison | | | | | | |

Measure last spoken word → final text → first visible action → verified outcome with a stopwatch. Count failed runs separately from completed latency measurements. **Activity → Latest run timing** and `voice-turn.elapsedMs` in **Preferences → Show log file** start at submission; the latter groups milestones by local ordinal. For hands-free, the “Speech end →” rows and `voice-turn.afterSpeechMs` start at the last spoken word (approximate: the fixed 800 ms end-of-speech wait plus decoding), and the `turn-end` row closes the turn with its `outcome`. Only the newest instruction responsible for a turn is measured. Device check time to final text and `voice.afterQuietMs` start **after** endpoint detection. A desktop receipt measures dispatch, not the outcome. Never publish a speed claim without reporting correctness and interruption failures.

## Before using live content

- Try sign-in cancellation, refusal, successful sharing, model selection, a streamed answer and sign-out. Check hosted search opt-in and citations on an eligible account. Compare reported cache fields with [trace instructions](WORKFLOWS.md); missing does not mean zero.
- Check mixed-DPI displays, a crop and a moved window. The assistant and widget should be masked and non-actionable. Verify no broader frame is uploaded during recovery. Test a disposable local board without replaying moves.
- Test new, renamed, switched, migrated and cleared chats. Verify attachments, worker results and encrypted image retention stay in the intended chat. Clearing a chat must not erase originals. Check log rotation and trace expiry/clearing before sharing any redacted excerpts.
- Verify shortcut conflict reporting, application restart, disconnect, uninstall and reinstall. AppData remains after uninstall. Back it up first.
