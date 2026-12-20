---
applyTo: "app/{mcp-server,mcp-sessions,mcp-tools,desktop-lock}.mjs,tests/{mcp-server,desktop-lock}.test.mjs"
---

# MCP Server and Shared Desktop Lock

## TL;DR
The optional MCP server: other AI apps (MCP clients) give Glidebridge jobs, and Glidebridge's own agent does them in normal chats.
- `app/mcp-server.mjs` (`McpHttp`, `McpKey`, `mcpSettings`): settings, encrypted key, stateless Streamable HTTP with a Bearer key.
- `app/mcp-tools.mjs` (`mcpTools`, `MCP_TOOLS`) registers the tools; `app/mcp-sessions.mjs` (`SessionHub`) maps MCP sessions to chats and Assistants.
- Off by default. The key never reaches the renderer; errors use our own text; no silent model switch.
- `app/desktop-lock.mjs` (`DesktopLock`): one mouse for all chats; batches and captures of different chats never overlap.
- **Open the full file when:** you change an MCP tool, the HTTP checks, the key, MCP sessions, background Assistants, or the desktop lock.

## Overview
An MCP job is a normal message in a normal chat (title `mcp: …`), done by the same `Assistant` loop with the same tools and checks. MCP adds no new way to act. The Preferences page (`sec-mcp`) and the request cases are in [renderer-ipc](renderer-ipc.instructions.md); the engine methods used here are in [agent-loop](agent-loop.instructions.md).

## Where to Look
| Question / task | Start here |
|---|---|
| Settings, defaults, validation of a change | `app/mcp-server.mjs` (`mcpSettings`, `readMcpSettings`, `changeMcpSettings`, `MCP_HOSTS`) |
| The key (create, read, hash) | `app/mcp-server.mjs` (`McpKey`, `keyHash`) |
| HTTP checks, start/stop, port errors, client cancel | `app/mcp-server.mjs` (`McpHttp` `#running`, `localOrigin`, `readBody`) |
| Tool list, schemas, results, progress, own error text | `app/mcp-tools.mjs` (`MCP_TOOLS`, `mcpTools`, `jobText`, `shape`, `progress`, `ownError`) |
| Session ↔ chat, background Assistants, job limit, model order, question time limit | `app/mcp-sessions.mjs` (`SessionHub`: `adopt`, `release`, `ask`, `answer`, `status`, `stop`, `stopAll`, `models`, `sync`, `questionMs`) |
| Wiring, start/restart, Stop, quit, client setup text | `app/main.mjs` (`hub`, `restartMcp`, `mcpState`, `mcpURL`, `mcpConfig`, `stopAll`, `newAssistant`, `transition`) |
| Remote send and wait in the engine | `app/engine.mjs` (`runRemote`, `answerRemote`, `waitRemote`, `endWait`, `remoteResult`, `adoptFrom`, `windowModel`, `backToWindowModel`, `listeners`, `persistPrefs`) |
| MCP chats in the chat index | `app/sessions.mjs` (`SessionStore.create` with `activate`/`titleOrigin`, `nameMcp`, `remove`, `#sweep`, `rootOf`) |
| One mouse across chats | `app/desktop-lock.mjs` (`DesktopLock`), `app/windows.mjs` (`exclusive`, `capture`), `app/batch.mjs` (`runBatch`) |
| Diagnostics words | `app/diag.mjs` (`mcpWords`, `mcpStat`) |

**Search scope:** the four files above, plus the named symbols in `app/main.mjs`, `app/engine.mjs` and `app/sessions.mjs`. Do not search `node_modules/@modelcontextprotocol` unless an SDK behavior is in question.

## Architecture
- **Settings** in `<profile>/mcp.json` (`enabled`, `host`, `port`, `maxJobs`, `defaultModel`); unknown values fall back to the defaults. `setMcp` changes only the given fields; a change of `enabled`, `host` or `port` restarts the server (`restartMcp`, one start/stop at a time through `mcpChain`). A start failure leaves the server off with our own text in `state.mcp.error`.
- **Key:** `gb_` + 32 random bytes, sealed with `safeStorage` in `<profile>/account/mcp-key.json` (demo: a temporary folder, deleted on quit). Turning the server on without a key makes one. `copyMcp` is the only way out: main writes the key, or a Claude Code / VS Code / JSON setup that contains it, to the clipboard. `state.mcp` has `hasKey`, never the key.
- **HTTP (`McpHttp`):** `createServer` is injected (`node:http` in main and tests). Stateless: each request gets a new `McpServer` and a `StreamableHTTPServerTransport` with no session id. Order of checks: path `/mcp`, `Origin` (if present, only `localhost`, `127.0.0.1`, `[::1]`), Bearer key (scheme in any case; SHA-256 + `timingSafeEqual`), `POST`, body size (413 + connection closed), JSON. Plain HTTP, no TLS. `readBody` settles once (`end`/`aborted`/`close`/`error`).
- **Cancel:** a client's `notifications/cancelled` arrives in a new POST (stateless). `#running` maps key hash + JSON-RPC id of each running `tools/call` to its `AbortController`; the cancel POST aborts it and gets 202 (phase `cancel`). A client that closes the connection before the answer aborts too. `tools({signal})` gets the signal; `mcpTools` joins it with `extra.signal`.
- **Tools:** `zod` input schemas; results carry `structuredContent` and a short text; errors are `isError` with `ownError` (only a plain `Error` we threw; system/library errors get a fixed text; at most 400 characters). Progress notifications only with a client `progressToken`, throttled, plus a `Working…` heartbeat after `beatMs` (15 s) without news (for `resetTimeoutOnProgress` clients). `screenshot` and `include_screenshot` use the main `mcpWindows` adapter (shared lock), no model.
- **Sessions (`SessionHub`):** the only way MCP gets an Assistant. Open chat → the window's Assistant; other chats → one background Assistant each (`newAssistant(id,{background:true})`, `persistPrefs:false`), dropped when idle (`#settle`). `transition` in main calls `adopt` (the window takes over a live background Assistant, then `adoptFrom`) and `release` (the chat the window leaves stays in the hub while it has an MCP job). One `History` never has two writers. `busyIds` feeds `state.mcp.busy` (the chat-list dot). `sync(a)` (main) copies the window's `connected`, `models`, `displays` and `picker` to a background Assistant before each call. An `ask` without `session_id` checks the limit and model first and removes the new chat if the job cannot start. A background question without an answer for `questionMs` (10 min) stops its job.
- **Remote turns:** `runRemote` calls `send(text,{attach:false})` (a busy chat is steered; the user's draft attachments stay), then waits for `endWait` (`done`/`stopped`/`error`) or a chat question (`question`). A client cancel (aborted signal) calls `stop` on that chat. When the window adopts a busy chat, `adoptFrom` sets `windowModel` (saved instead of the job's model); `backToWindowModel` runs at turn end.
- **Desktop lock:** FIFO, owner = a `Windows` instance (`DesktopLock.owner`), re-entrant for its owner, an aborted waiter leaves the queue. `runBatch` holds it for the whole batch plus the pointer restore (`Windows.exclusive`), `capture` for each capture. A marker-only restore (`restoreCursor`/`restoreCursorSync` of an instance that did not set the pointer) is skipped while another instance holds the lock. PowerShell and workers do not take it.

## Patterns & Conventions
- **No silent switch.** Model order: tool `model` → session model (`<chat>/mcp.json`) → `defaultModel` → the window's chat model. Missing or off (`modelOn`) is an error with our text. The open chat always uses the model chosen in the window.
- **Never change the user's Preferences** from MCP: background Assistants have `persistPrefs:false`; `setModel(…,false)` does not save.
- **Guards:** `guard` refuses calls while chats change, after a fatal chat-index error, or on quit. The open chat cannot be deleted; a busy chat cannot be deleted; the window's busy chat cannot take an MCP job. The user's own question in the open chat (not the last MCP result) is refused by `answer` and hidden from `get_status`/`stop`. Main refuses `setMcp` `enabled`/`host`/`port` changes and `newMcpKey` while `hub.jobs()>0`.
- **Stop:** the Stop button, the global shortcut (`stopAll` in main), the request `stop`, `disconnect`, quit and the `stop` tool without `session_id` all call `hub.stopAll()`; main passes `{skip:assistant}` because its own Stop already stopped the window chat.
- **Delete:** `SessionStore.remove` renames the folder to `sessions/.removed-<id>`, saves the index, then deletes best effort; `#sweep` at start repairs a crash.
- **Diagnostics:** only `{stage:'mcp', phase, reason, tool, result}` with fixed words; never a key, address, session id, text or path ([telemetry-privacy](telemetry-privacy.instructions.md)).
- New tools: add the name to `MCP_TOOLS` and to `mcpWords.tool` in `app/diag.mjs`, use our own error text, and add a test in `tests/mcp-server.test.mjs`.

## Integration Points
- Renderer: request cases `mcp`, `setMcp`, `newMcpKey`, `copyMcp` and `state.mcp` (see [renderer-ipc](renderer-ipc.instructions.md)). Not on the widget or Device check allowlists.
- Engine and chat index: [agent-loop](agent-loop.instructions.md). Desktop guards and the lock in `Windows`: [desktop-actions](desktop-actions.instructions.md).
- Dependencies `@modelcontextprotocol/sdk` and `zod` in `package.json` `dependencies`.

## Build & Test
- Focused: `node --test tests/mcp-server.test.mjs tests/desktop-lock.test.mjs tests/engine.test.mjs tests/sessions.test.mjs tests/diag.test.mjs`. `tests/mcp-server.test.mjs` uses a real `node:http` server on `127.0.0.1` with the SDK client and fake Assistants/stores; it needs no key or network beyond loopback.
- `npm run test:ui` (`tools/smoke.mjs` `verify`) opens the MCP tab, turns the server on at a free port, and calls `list_models` and `ask` with the SDK client against the Offline Demo.
- Real clients (Claude Code, VS Code, another PC) are not tested automatically; status in `docs/TESTING.md`.

## Important Notes
- **Network** mode (`0.0.0.0`) sends the key and job text in plain HTTP; the client address uses `hostname()`.
- A new key replaces the old one and restarts a running server, so old clients fail at once.
- Stateless HTTP means no server-to-client requests: a question comes back as the `ask` result (`status:'question'`) and the client replies with `answer`. A cancel needs the `#running` map (a new `McpServer` per POST cannot see the earlier request).
- The screen glow follows a background chat while it acts (`updateGlow` in main).

## See Also
[Root map](../copilot-instructions.md), [agent-loop](agent-loop.instructions.md), [desktop-actions](desktop-actions.instructions.md), [renderer-ipc](renderer-ipc.instructions.md), [telemetry-privacy](telemetry-privacy.instructions.md), [testing-demo](testing-demo.instructions.md). User docs: `docs/GUIDE.md`, design: `docs/ENGINEERING.md`.

## Version Notes
Verified at the working tree on top of `4c7c07f` (MCP server not yet committed). Re-check: defaults and ranges (`mcpSettings`), the tool list (`MCP_TOOLS` and `mcpWords` in `app/diag.mjs`), the body limit (`McpHttp` `maxBody`), the progress throttle and heartbeat (`progress`, `beatMs`), the question limit (`questionMs`), and the SDK version (`package.json`).
