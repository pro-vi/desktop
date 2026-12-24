# ADR 0023: Share One MCP Server Between Agent Sessions

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** pending review; drafted by a Claude Opus 5.6 design session
- **Amends on acceptance:** ADR 0003 (the tool profile is chosen by the address a client connects to, not only at process start)
- **Plan:** [2026-12-23-001](../plans/2026-12-23-001-feat-shared-mcp-server-plan.md)

## Context

Every agent session starts its own `mcp-server.mjs`, one per Agentify app it uses. On one development machine on 2026-12-23 there were 256 such processes for 147 client processes, with a footprint of 33 to 35 MB each (six sampled), about 8.5 GB together. Each keeps the code it loaded until its session ends, so a fixed tool reaches no open session.

The process does four things a shared server must still do: it starts the app when the app is down, resolves relative file paths in the session's own folder, offers the tool list that session was configured with, and stops a wait when the caller cancels.

## Decision

Run **one small process beside the app**, `mcp-http-server.mjs`, that serves MCP over Streamable HTTP at a fixed loopback address and talks to every Agentify app over the HTTP API the app already has. `mcp-server.mjs` stays as the stdio entry. Both serve the same tool definitions, which are built once.

1. **Starting the app.** The shared server starts it on the first call that needs it, as each session's server does now. Callers that arrive together share one start. The operating system's login service keeps the shared server itself running.
2. **The caller's folder** arrives in a request header, `X-Agentify-Folder`, printed by a small command the client runs at connect time. A relative path from a client that sent no folder is refused with an error that asks for an absolute path. It is never resolved in the server's own folder.
3. **Address and token.** `http://127.0.0.1:47840/mcp/<app>`. The port never moves; if it is taken, the server exits with an error. The shared server has its own token. It reads the app's port and token from the app's state folder on each call, so neither an app restart nor `agentify_rotate_token` reaches a client.
4. **Tool list and `--show-tabs`** are part of the address: `?tool-profile=core&show-tabs=true`.
5. **One server for every app.** The app is the last part of the path. Which state folder a name means is set by the server's start options.
6. **App restart.** The client stays connected. A call in progress ends with an error that names what to do next; the next call finds or starts the app.
7. **No stored sessions.** The server hands each client a session ID and keeps no record of it. A request is answered from its own address, headers and body, so a server restart needs no reconnect. The ID has one use: a cancel message names the ID and the request, and the server stops that request only.
8. **Beside the app, not inside it.** See the table.
9. **Long waits.** While a call runs, the server sends an MCP progress message every 20 seconds to a client that asked for progress.

## Evidence

A trial server (SDK 1.26.0, Node 24.14.0) answered `agentify_status` from a running app on 2026-12-23. Claude Code 2.1.358 and agy 1.6.4 each made a real call from a model turn. Codex 0.179.0 listed the tools and made a call through `codex app-server` with no model turn.

| What was tried | Claude Code 2.1.358 | Codex 0.179.0 | agy 1.6.4 |
|---|---|---|---|
| Server restarted between calls | next call works | next call works | next call works |
| Call while the server is down | error at once | error at once | error at once |
| First call after it is back, no stored sessions | works | works | works |
| First call after it is back, stored sessions | refused: "not connected" | works after a new handshake | not reached |
| Server killed during a call | error; call sent once | error; call sent once | not tried |
| Client started while the server is down | no tools; they appeared within 8 s of the server starting | not tried | not tried |
| Folder in a header from a command | correct | correct | no such option found |
| Two sessions in two folders at once | each got its own folder | not tried | not tried |
| Cancel | sends a cancel message and leaves the request open | cancel message, from source `26ad281fd1` | on its own time limit: closes the request and sends a cancel message |

**Long silent calls.** `agentify_wait_run` can be silent for an hour. One call of 330 s (210 s on agy):

| | Claude Code 2.1.358 | Codex 0.179.0 | agy 1.6.4 |
|---|---|---|---|
| stdio, as today | answered | not tried | gave up at 180 s |
| HTTP, nothing sent | gave up at 300 s | answered, with `tool_timeout_sec = 7200` | gave up at 180 s |
| HTTP, comment bytes every 20 s | gave up at 300 s | answered, same setting | not tried |
| HTTP, progress message every 20 s | answered | not tried | gave up at 180 s |
| HTTP, the client's own time setting | answered, `"timeout"` | see above | answered, `"timeoutSeconds"` |

The restart and cancel results repeated on SDK 1.32.3 for Claude Code, and the restart result for Codex.

Claude Code's cancel stopped nothing on a server that gave out no ID. With the unrecorded ID the wait stopped 2.1 s after it began, when the cancel arrived.

**Folders matter.** In 30 days of Claude Code transcripts (a time-limited scan, so a lower bound), 126 of 225 `contextPaths` entries were relative. All 257 live stdio servers ran in their client's own folder, so those paths work today.

**Memory**, by `footprint`, 20 clients connected:

| Server | 1 client | 20 clients | after steady calls |
|---|---|---|---|
| `agentify_status` only | 47 MB | 95 MB | 144 MB |
| All 53 tools, rebuilt for each request (20 ms each) | 94 MB | 302 MB | 634 MB |
| All 53 tools, one server object per stored session | 84 MB | 180 MB | 283 MB |
| All 53 tools, built once and shared | 86 MB | 107 MB | 299 MB and still rising slowly at 40 s |
| The same with a 512 MB heap limit and 2 MB young generation | not measured | 44 MB idle | 66 to 93 MB over 1,465 calls in 40 s, none failed |

Under that limit, 20 clients that each fetched a 2 MB reply at once took it to at most 179 MB.

**Idle connections.** Node closes an idle HTTP connection after 5 seconds by default. Four of five large-reply runs lost calls that way, 3 to 16 of 20 in a round, with `ECONNRESET` wherever the reason was recorded (three runs). With a one-hour limit, none of three runs lost a call.

## Alternatives

| | The app serves MCP | **One process beside the app** | A lighter process per session |
|---|---|---|---|
| Starts the app when it is down | nobody can: with the app down a new session has no tools to call | the shared server | the pipe, or a shared server behind it |
| Caller's folder | header | header | its own working folder, for every client |
| Address and token | one port and token per app; rotating the token breaks clients | one of each | none in the client |
| Tool list, `--show-tabs` | address | address | start options, as now |
| Both apps | two servers | one | one process per app and session |
| App restart | every client loses its server; a reload of the app is routine here | clients stay connected | clients stay connected |
| Cancel and isolation | same work as beside; a fault takes the browser windows down too | one fault reaches every caller until the service restarts it | strongest: separate processes |
| New code reaches open sessions | when the app reloads, which ends active runs | when the shared server restarts; runs go on | only if the tools live in a shared server |
| Memory for 256 | inside the app | about 0.1 GB | about 5 GB: a Node pipe is 20 MB (54 MB when it uses `fetch`) |
| Existing code it removes | the connection check and app start in `mcp-lib.mjs`, and the second check of results in `mcp-server.mjs` (190 lines of match arithmetic, 288 of reply shapes), but only once no stdio client is left | the page-touching half of the connection check | nothing |

The app-hosted form removes the most code and was rejected on the first row. Reloading the app is how most changes are loaded, and an agent whose session began while the app was down could neither see a tool nor start the app.

The lighter process was rejected because it saves about 40% of the memory and needs the shared server anyway to stop sessions running old code.

Stored sessions, the SDK's usual pattern, were rejected on the measured refusal after a restart and on memory per session.

## Consequences

Positive:

- Memory no longer grows with the number of sessions.
- One restart gives every open session the new tools' code. A client may still show the old tool list until it reconnects.
- A tool call no longer runs a script in the default tab's page to check the connection.

Negative:

- One process now stands between every session and every app. If it stops, all sessions lose Agentify until the login service restarts it.
- It must be installed as a login service. Until then clients see a refused connection.
- agy cannot say which folder it is in, so its relative paths are refused. It must send absolute paths.
- Claude Code limits a silent HTTP call to 300 s, which it does not do over stdio. Long waits depend on the progress messages.
- The app and the shared server can still run different versions of the code, so a reply must still show that the app applied the caller's filters.

## Revisit Triggers

- The app becomes always-on under a login service of its own: the app-hosted form loses its main objection.
- The three clients agree on a way to send the folder without a command, such as MCP roots. Codex 0.179.0 does not offer roots.
- The MCP protocol without a handshake (`server/discover`, which Claude Code and agy already try first) reaches the SDK's stable release: the unrecorded ID may no longer be needed.
