---
title: One MCP server for every agent session
objective: Agent sessions use one Agentify MCP server, so memory stops growing by 34 MB with each session and a fixed tool reaches sessions that are already open.
type: feat
status: completed
builder: cold
date: 2026-12-23
origin: docs/adr/0023-share-one-mcp-server-between-agent-sessions.md
---

# One MCP server for every agent session

## Objective & Closed Decisions

Today each agent session starts one `mcp-server.mjs` per app. The decision, its evidence and the rejected forms are in [ADR 0023](../adr/0023-share-one-mcp-server-between-agent-sessions.md). This plan builds it.

- **R1.** One process holds the tools for every session and every app.
- **R2.** A session needs nothing to be running first: its first call starts the shared server, and the app if that is down.
- **R3.** Two callers in different folders each get their own relative paths.
- **R4.** Each client keeps its own tool profile, app and `--show-tabs` choice.
- **R5.** A restart of the app or of the shared server needs no action in any client, and new tools reach open sessions. (Codex 0.179.0 ignores a changed tool list by default, so there they need a new session.)
- **R6.** A cancelled call stops its own wait and no other; one caller's failed call stays its own.
- **R7.** A tool call reads no provider page to check the connection.
- **R8.** Clients that still start `mcp-server.mjs` keep working, with the same tools and replies.
- **R9.** No tool call is ever sent twice.
- **R10.** When the server cannot start, every caller learns the reason, however many ask: within a few seconds when the start fails, after 20 s when it hangs. A session that opened meanwhile recovers without a restart, except in Codex 0.179.0.
- **R11.** A session uses the server of the checkout its client names. No other checkout can serve it.

Baseline at `cac6799`:

- `mcp-server.mjs` (3,115 lines) builds one `McpServer` at module level and registers tools through `registerTool` (line 357). Process-wide values it reads: `stateDir`, `showTabs`, the profile (66–69), and the working folder in `resolveLocalPaths` (97), `resolveSelections` (116) and `agentify_add_watch_folder` (2807). The description of `agentify_list_runs` depends on the profile (2313–2315).
- 40 handlers call `getConn()`; 37 pass no cancel signal.
- `ensureDesktopRunning` (`mcp-lib.mjs:105`) checks the connection on every call with `/health`, then `/status`. `/status` runs a script in the default tab, so a hung page delays every tool. `/health` alone proves little today: a reply without a `serverId` is accepted (line 69).
- `requestJson` uses Node's `fetch`, which gives up when a reply has not begun after 300 s.

Blast radius: high for what the connector does and reads (C1), because a connector runs unchanged for as long as its session; ordinary for the rest. The app's HTTP routes and stored data do not change.

## Architecture Decision

- **Approach:** a connector per session that carries bytes and reads no message, a start script that is read afresh for every connection, a Unix socket, and one Node process that serves the tools and tells the connector what to remember. `mcp-server.mjs` stays, over the same definitions.
- **Alternatives and why they lost:** ADR 0023, "Alternatives".
- **Approval criteria:** a reviewer agrees that (1) a session must get its tools when nothing is running, without a login service; (2) about 640 lines of Perl, 140 of them beyond repair in open sessions, cost less than a build step or an HTTP address with a token; (3) losing every call in progress to one fault is acceptable when the next call recovers.

## Concept & Naming Ledger

| Meaning | Existing term | Name | Owner | Status |
|---|---|---|---|---|
| The tool definitions, built once | `registerTool` calls in `mcp-server.mjs` | `mcp-tools.mjs` | itself | new file, used by both entries |
| A protocol object that lists and runs those tools for one client | `McpServer` instance | `createToolServer()` in `mcp-tool-server.mjs` | itself | new, used by both entries |
| The process every session shares | none | shared MCP server, `mcp-shared-server.mjs` | itself | new |
| The small process each session starts | none | connector, `bin/agentify-mcp` | itself | new; the one path clients name |
| What finds or starts the server | none | start script, `bin/agentify-mcp-start` | itself | new |
| The server's side of C1 | none | `mcp-connector-link.mjs` | itself | new |
| "This part of the client's input is dealt with" | none | taken | C1 | new |
| The replies the connector prints if the connection ends | none | last words (`will` in a frame) | C1 | new |
| What the next server must know of a client | none | note | C1 | new |
| What a handler knows about who called | process-wide variables | `caller` | the entry that received the call | new |
| The stdio entry | `mcp-server.mjs` | unchanged | itself | reuse; published install steps name this path |

## High-Level Technical Design

```
Claude Code ─ bin/agentify-mcp ─┐
Codex ─────── bin/agentify-mcp ─┼─ socket ─ mcp-shared-server.mjs ─ HTTP API ─┬─ app 1
agy ───────── bin/agentify-mcp ─┘           one createToolServer(caller)     └─ app 2
                  │                         per connection
                  └─ bin/agentify-mcp-start, for a moment at each connection
older session, Windows ─ mcp-server.mjs ─ createToolServer(caller)
                                                    │
                                              mcp-tools.mjs
```

The server gives the SDK a transport of its own for each connection, in `mcp-connector-link.mjs`. Cancelling, request IDs and ordering are then the SDK's, as they are over stdio today.

## Program Obligations

- **O1:** Code behind `createToolServer` never reads `process.cwd()`, `process.argv`, `process.env.AGENTIFY_*` or a default state folder. It gets them from `caller`. → U1
- **O2:** Tool definitions are built once per process, and the `tools/list` reply once per set of profiles (the set, not its spelling). → U1
- **O3:** The connector knows no tool, no option, no app, no folder and no message. A change to any of these changes no line of it. → U3
- **O4:** What may need a repair lives in the server or the start script. A rule goes into the connector only when neither can hold it. → U3

## Contracts

### C1. Between connector and server

**Getting a connection.** The connector needs one when it holds client bytes that nobody has taken, and only then, so a stopped server stays stopped until someone calls. It runs `<its own path>-start connect <the client's options>` in the client's folder and environment (if its file is a link, the path of what the link names), with one end of a socket pair as the script's stdin and stdout. It sends the line `closed=N refused=N note=N`, the note's bytes, then the untaken bytes. `closed` and `refused` count the connections to a server, made and refused, since the last take. The script ignores a pair it does not know. The script either names a server (`next`, `hello`) and ends, or stands in for one (C4). The connector then connects to `next` and sends `hello`, then the untaken bytes from the first one on.

**Frames, from the server or the start script to the connector.** One line of `name=number` pairs, each after the first preceded by one space, then for each name except `take` that many bytes, in the same order. A name is any text without white space or `=`, and the line is under 1,000 bytes. A frame has at most one `file`, and no `out` beside it.

| Name | The connector |
|---|---|
| `take` | forgets that many of the client's bytes |
| `out` | prints them |
| `file` | prints what the file of this name holds, and removes the file |
| `else` | prints them if the `file` before it in this frame is gone, or could not be opened for 5 s |
| `will` | keeps them as the last words, in place of the earlier ones |
| `note` | keeps them for the next start script, in place of the earlier ones |
| `next` | connects to this packed socket address when this connection ends |
| `hello` | sends them first on that connection |

- A frame counts only when all of it has arrived. An unfinished one is thrown away when the connection ends.
- Frames are handled one at a time, and one is printed in full before the next is looked at. Meanwhile the connector goes on reading its client.
- A connection ends when reading it ends. A failed write does not end it, because frames sent earlier may still be waiting to be read. An interruption, "not ready", and a passing lack of memory or buffer space (`ENOMEM`, `ENOBUFS`) end nothing: the read or write is tried again.
- It gives up on a start script that sends no frame for 60 s, and ends it. It looks for a waiting frame first, because its own process may have been paused while the script answered and ended. That repeats nothing, because the script never runs a tool. It never gives up on a server.
- When a connection ends, the connector prints the last words once and forgets them.
- It skips the bytes of a name it does not know. A line it cannot read, or a `take` of more than it sent, ends it with a message on stderr and a non-zero code. So do a reply file that breaks off, and eight attempts in a row to run the start script that gave neither `take` nor `next`, about 4 s. The one exception: when stderr is full although `select` calls it writable, as happens while macOS is short of pipe memory, it ends by SIGALRM after a second, without the message. A failed `fork` or socket pair is such an attempt.
- It exits when its client closes its input: a client that does that has left, and its open calls end. So `printf … | bin/agentify-mcp` prints nothing.
- It writes to stderr only as it ends, and only if stderr takes it at once. It has no warnings on, because an unread, full stderr would block it.

**What the server promises.**
- *Tool call:* it sends `take` and the new last words in one frame, and passes the call on only when the write of that frame has completed.
- *Answer to a tool call:* the reply and the last words without that call go in one frame.
- *Any other request* (`initialize`, `tools/list`, `ping`): `take` goes in the same frame as the answer, so a server that dies first leaves the request for the next. Messages are handled in order, so such a request must wait for nothing outside the process.
- *Notification, client reply, unreadable line:* passed on or dropped, then taken. `notifications/cancelled` takes that call out of the last words.
- *A line over 64 KB* goes through a file in the server's folder, readable by the owner only. Its name holds a random part. The frame carries an `else` that tells the client that the reply was lost and the call was finished. If the file cannot be written, the line goes in the frame.

**Hello.** A decimal byte count and a newline, then that many bytes: `name=value` fields separated by NUL. `folder`; `arg`, once for each option; `env`, once for each `AGENTIFY_*` variable, as `NAME=value`; `opening`, the connector's opening line as it came; `note`. The server ignores a name it does not know. It closes a connection whose hello is not a count of at most 4,000,000, or is not complete after 10 s, and logs one line.

**Note.** JSON, written and read only by the server and the start script: the client's folder, the protocol version agreed on, its capabilities (none if they are over 64 KB), its name and version, whether `initialized` came, and an ID of the tool list the client last received. A server that gets one repeats `initialize` and `initialized` to its SDK object, keeps that answer to itself, and sends `notifications/tools/list_changed` if its own list has another ID. A note it cannot read, or whose `initialize` does not pass the SDK's schema, is ignored: the SDK drops a malformed request without an answer, and waiting for one would hold up the session for ever.

**What never changes.** How the connector runs the start script, its opening line, and the frames. With the first go the things a script finds when it starts: `SIGCHLD` and `SIGPIPE` ignored, the client's stderr and its whole environment; and the limits above (eight attempts, 60 s). With the last: `next` is the address of a Unix stream socket, and `take` counts only bytes sent on this connection. A connector can be days older than the server and the start script, so both must accept that opening line and send only the names above. A new name may be sent only to a connector that announced it with a pair of its own in the opening line.

**What changes only with care.** A server can be older than the start script, and goes on running after an update. If the script then looks for it in another place, one checkout has two servers and `mcp:stop` finds one of them. So the name of the server's folder, the texts in `lock`, the meaning of its time, the socket's name and the use of file 3 change only together with a look in the old place. The same holds for the fields of the hello and of the note, which servers and start scripts of different ages share: they can gain a field, and cannot lose or rename one, or grow past what an older server accepts. It holds for the names of reply files, which an older start script removes after a day.

### C2. The caller
- `folder`, `argv` and `env` come from the hello, or, for the folder of a session whose folder was deleted since, from the note, or from the process itself in `mcp-server.mjs`. When neither the hello nor the note has a folder, reading `folder` fails as `process.cwd()` does today: a relative path must never resolve in the server's own folder. From them: the profile (`resolveMcpToolProfile({ argv, env })`), `--show-tabs`, the state folder and the app's token. `defaultStateDir` and `readToken` take the environment as an argument.
- `signal` aborts when the client cancels or its connection closes. Two tools are the exception, marked `finishAfterCancel` in their definition: `agentify_image_gen`, whose images have cost quota by the time its second request saves them, and `agentify_import_selected_chatgpt_export`, where a client's own limit can end while a person is in the file picker. Once the first request of such a call has gone out, its signal never aborts; only a stop of the server ends it. The SDK aborts it on a close only if the transport reports the close, and its stdio transport ignores the end of its input, so the link reports it.
- `connect()` finds or starts the app (C3) and returns an object whose `request()` sends to that app. Every request carries `signal`, joined with any limit of its own. The waiters (`run-waiter.mjs`, `dot-message-waiter.mjs`) receive this `request`.
- `run(runId)` tells the server which run a call started or waits for, so that its last words can name it.
- An app started for a caller gets that caller's `AGENTIFY_*` variables, as today.

### C3. Finding the app
- The check is `state.json`, the token, then `GET /health`. It passes only when the reply is 200, `ok` is `true`, and its `serverId` equals a non-empty `serverId` in `state.json`. Nothing carrying the token is sent before that. It touches no page.
- A caller that finds the app down starts it. Calls of one server that wait for the same app share one start. When several servers start it at once, the first app claims the state folder (`claimFolder` in `state.mjs`), and the others end. Electron's own lock is not enough for that: before 2026-12-24, when the app relied on it alone, two apps could stay on one folder.
- A request waits for the app's reply as long as its own limit allows. It has no 300-second limit: use `node:http` instead of `fetch`.

### C4. How a call ends

| Event | The call in progress | Other callers | The next call |
|---|---|---|---|
| Client cancels | its request to the app closes; a run it started goes on. The two tools marked `finishAfterCancel` (C2) carry on to their end once their first request has gone out | unaffected | normal |
| Client exits | the connector exits, then as a cancel | unaffected | — |
| App stops during a wait | error: `Agentify Desktop stopped during this call. runId=<id>. Call agentify_wait_run with this runId.` | the same, for calls to that app | starts the app; the run then reads `interrupted` |
| App hung, `/health` silent | error after the existing 30 s start limit | calls to the other app unaffected | the same |
| Shared server told to stop (SIGTERM) | replies already written still arrive, for up to 5 s; any other call gets its last words | the same | starts the server |
| Shared server killed | its last words | the same | starts the server |
| Shared server cannot start | `The shared Agentify MCP server did not start: <reason>` | the same, from the same attempt | tries again |
| A start option that no server accepts | none: the session has one tool, `agentify_status`, whose description and reply give the reason. `mcp-server.mjs` exits with it | unaffected | the same, until a new session starts with other options |
| A handler throws | that call's error, as `mcp-server.mjs` words it today | unaffected | normal |

**Last words** are a tool result with `isError`: `The shared Agentify MCP server stopped during this call.` and then the first of these that applies. They name only tools the client has.

1. The run is known and the client has `agentify_wait_run`: `Its run goes on: runId=<id>. Call agentify_wait_run with this runId.`
2. The client has `agentify_list_runs`: `A run it started goes on: find it with agentify_list_runs. Repeat a wait.`
3. `It may have taken effect: check before you repeat it.`

The connector prints them, however the server ended, so there is one text and one path. A server told to stop first stops sending frames, then aborts `stop`, so that no handler sends the app anything for a call whose client is about to hear that it ended. The race in `createToolServer` that U1 built for this is then not needed.

**Standing in.** When there is no server to be had, the start script accepts the client itself, because a client whose `initialize` is refused has no tools for the rest of its session (Claude Code 2.1.358, Codex 0.179.0), and Codex does not show the reason. It answers `initialize`, lists one tool, `agentify_status`, whose description is the reason and "Call this to try again", and answers every tool call with the reason. It answers a call of over 200 KB from its ID alone, without decoding it: 12 MB took a minute, and the connector then gives up. It agrees to a protocol version only if every server of this project knows it, and otherwise names one that does. It writes the note, with a tool-list ID no server has, and leaves after one second of silence, or after three when nothing is waiting. The next message after that gets a new attempt, and the server that starts then announces its tools. The reason goes to stderr last, and only if stderr takes it at once.

An unhandled rejection is logged and the server goes on. An uncaught exception is logged and it exits 1. The log holds tool names, durations and error codes: no options, paths, tokens or replies. An exception is logged whole only before the server listens. After that its message can quote what a client sent, and a later reason can show a line of the log to another client, so only its kind and its stack lines go in. A log that cannot be written never ends the server.

### C5. One server for each checkout
- **Folder:** `<base>/<checkout's name>-<hash of its real path>`, with the path as the disk spells it (on macOS `/a/CO` and `/a/co` can be one folder) and a hash of 64 bits. The base is `AGENTIFY_MCP_DIR` or `~/.agentify-mcp`. The start script makes both for the owner only. It refuses one that is a link, belongs to someone else, or that others can enter, and a path too long for a socket. Files in it: `lock`, `starting`, `failed`, `node`, `server.log`, `<process ID>.sock`, and reply files.
- **`lock`** is held by the server for as long as it runs. The start script takes it, and the server inherits the open file as file 3. It says `starting <process ID>`, then the bare ID once the server listens, then `stopping <process ID>`. The ID names the socket, so an old server that ends removes only its own. The server sets the file's time at each connection it accepts.
- **`starting`** is held by the one script that deals with a missing server, and holds its process ID. The others sleep on it. That script leaves the client's process group, so that Ctrl-Z in one terminal does not hold up everyone. A failed start writes its reason to `failed` before it lets go, and everyone who was asleep uses that reason. A script that failed lets go of `starting` before it tells its client.
- **How a start fails:** the process ended (its exit code and the first error line it logged since that start), a folder or log that cannot be used, or no answer after 20 s, which is below the 30 s Codex gives a server to open (its source of 2026-10-28). `closed` at 3 means that the server ends or closes before it takes this message, and `refused` at 10 that it lives and accepts nothing, but only when the time of `lock` is more than ten seconds away from now, on either side, since a clock can be set back. Both are reasons too. The count alone is not enough: macOS lets only 128 connections wait, so a healthy server refuses some of 270 sessions more than ten times. After a refused connection the script waits a random part of a growing time.
- **`node`** is the first of these that says version 20 or later within 5 s, asked in the server's own folder and environment, 10 s for the whole search: `AGENTIFY_MCP_NODE` alone if it is set; else `node` on the client's `PATH`; the one that worked last, kept in the file `node` with its size and date, and not asked again while they are the same; Homebrew's, `/usr/local/bin`, `/usr/bin`; the newest under `~/.nvm`. The search depends on the client's own settings, so it comes before any lock, and its failure is told to that client only, after one more look for a server.
- **The server** runs in its own session, in its folder, with the client's file mode, without `AGENTIFY_*`, `NODE_*` or `ELECTRON_*` variables and with no file open but its log and the lock, with `--max-old-space-size=512 --max-semi-space-size=2`. It exits 1 if file 3 is not the lock of its folder, so it cannot be started by hand.
- **It stops as on SIGTERM** when the lock file at its path is no longer the one it holds, looked at every 5 s, and when it has had no connection and no running call for 10 minutes.
- **`npm run mcp:stop`** runs `bin/agentify-mcp-start stop`. It ends the process that `starting` names, then the one that `lock` names, each only while the file is held and still names that process: SIGTERM, then SIGKILL after 8 s. A server that starts meanwhile is left alone. It needs no socket.
- **The client's Perl settings** (`PERL5LIB`, `PERL5OPT`, `PERLLIB`, `PERL_UNICODE`) are for its own Perl. The start script drops them and starts itself again before it loads a module. It ignores `SIGTTOU`, because in a process group of its own a write to some terminals would stop it.
- **Reply files** that no connector fetched are removed by the server when their client leaves, and by the start script after a day. A connector that was suspended can still want a recent one.
- **`server.log`** is renamed to `server.log.old` at a start that finds it over 1 MB.

### C6. Two entries side by side
- `mcp-server.mjs` keeps its path, options and environment variables. Its tool list and error texts stay equal to those of the commit U1 starts from.
- The app's HTTP routes, `/status` included, do not change. Servers started before the switch still call them.
- Compatibility review: the stdio entry is **required** (README, `scripts/quickstart.sh` and the package's bin publish it, open sessions reconnect through it, and Windows has no connector). C1 carries no version: one form exists, and C1 says how it may grow.

### Shared Scenarios
- **S1 Two folders:** two callers in different folders, neither of them the server's own, send the same relative `contextPaths` at the same time; the stub app receives two absolute paths, each in its own caller's folder. (U1, U3)
- **S2 Same tools:** `tools/list` deep-equals a fixture captured from the commit U1 starts from, for each single profile, `full`, and the mixes `core,library` and `operations,library`. The same calls return the same reply for: an unknown tool, a wrong argument type, an extra argument, a failed `.refine()`, and a handler that throws. (U1 for `mcp-server.mjs`, U3 through the connector)

## Implementation Units

U2 comes first, then U1, U3, U4. **U2 and U1 are needed whichever way sessions reach the shared server.** Both change what every new session loads as soon as the checkout is updated.

### U2. Check the connection without touching a page, and let a request last
- **Goal:** a tool answers while the default tab hangs, the token goes only to the app, and a blocking query can outlast five minutes.
- **Requirements:** R2, R7
- **Dependencies:** None. The in-range update of `@modelcontextprotocol/sdk` lands before or after it.
- **Files:** Modify `mcp-lib.mjs`, `mcp-server.mjs` (one comment on the 300 s limit), `BACKLOG.md` (`blocking-query-header-timeout`, `mcp-test-launches-app`), `tests/mcp-lib.test.mjs`, `tests/mcp-multi-provider-stdio.test.mjs` where a test makes `/status` hang to reach the check.
- **Approach & Patterns:** C3. `validateConn` (63–78) keeps its first half, made strict. `requestJson` keeps its `fetchImpl` parameter; the default becomes a small function over `http.request`.
- **Test scenarios:** `/status` never answers and `agentify_get_run` still returns. Not accepted, with no token sent: 200 with HTML, 200 with `{}`, `ok: false`, a wrong `serverId`, no `serverId` on either side. An aborted signal closes the request. A reply that starts late is received: the test shortens the old limit, and the real 310 s case is recorded once.
- **Verification & Proven through:** a stub server's request log. Tests that expect a `/status` request change because C3 changes them; put those edits in their own commit that says so.
- **Runtime evidence:** executed 2026-12-23 on Node 24.14.0 against a server whose reply began after 310 s: `fetch` failed at 301 s with `UND_ERR_HEADERS_TIMEOUT`; `http.request` got the reply.
- **Checkpoint:** `auto — tests/mcp-lib.test.mjs`

### U1. Build the tools once, and tell each handler who called
- **Goal:** the same tools answer over stdio with no process-wide caller state.
- **Requirements:** R3, R4, R6, R8
- **Dependencies:** U2. Land it as its own commit after any open branch that edits `mcp-server.mjs`: it moves about 3,000 lines, and git does not follow a move out of a file that still exists.
- **Files:** Create `mcp-tools.mjs`, `mcp-tool-server.mjs`, `tests/mcp-tool-server.test.mjs`, `tests/fixtures/mcp-tools-list.json`. Modify `mcp-server.mjs`, `state.mjs`, `mcp-lib.mjs`, `run-waiter.mjs`, `dot-message-waiter.mjs`, `tests/mcp-server-names.test.mjs` (it reads the source file by path), `tests/state.test.mjs`.
- **Approach & Patterns:** Capture the fixture first. Move the body; `registerTool` (357–372) collects definitions and keeps its secret-masking wrapper; a description may be a function of the enabled tools. Handlers take `(args, caller)`, and `const conn = await getConn()` becomes `const app = await caller.connect()`. `createToolServer` uses the SDK's low-level `Server`; `McpServer`'s argument checks and error replies (`server/mcp.js` 120–180) are the behavior to match.
- **Test scenarios:** S1 and S2 on `createToolServer`. All five tools that take paths (`agentify_query`, `agentify_research`, `agentify_image_gen`, `agentify_save_bundle`, `agentify_add_watch_folder`) with a caller folder that is not the test's own. Two callers with different `AGENTIFY_DESKTOP_TOKEN` and state folder in one process reach two stub apps. A cancel closes the app request for a handler that passed no signal before (`agentify_query`) and for a waiter. The app stops during `agentify_wait_run`, with and without `answerOnly`: C4's text. A stop during `agentify_query`, `agentify_list_runs`, `agentify_query_transcript` and an `answerOnly` wait: C4's text.
- **Verification & Proven through:** existing stdio tests pass unchanged apart from the source path above; stub HTTP app as in `tests/mcp-tool-profile-integration.test.mjs`.
- **Verify at contact:** the low-level `Server` gives the replies S2 lists → compare on the same inputs → fallback: `McpServer` over shared definitions (3.2 ms per client in the trial).
- **Checkpoint:** `auto — tests/mcp-tool-server.test.mjs and the existing stdio test files`

### U3. Share the server through a connector
- **Goal:** any number of sessions use one process and never notice it stopping.
- **Requirements:** R1, R2, R3, R5, R6, R9, R10, R11
- **Dependencies:** U1, U2
- **Files:** Create `bin/agentify-mcp` and `bin/agentify-mcp-start` (both executable), `mcp-shared-server.mjs`, `mcp-connector-link.mjs`, `tests/mcp-shared-server.test.mjs`, `tests/mcp-connector.test.mjs`. Modify `mcp-tool-server.mjs` (remove the race with `stop`, keep `stop` in `request`; add `run`; count running calls), `mcp-tools.mjs` (call `run` in `agentify_query`, `agentify_research`, `agentify_image_gen` and `agentify_wait_run`), `tests/mcp-tool-server.test.mjs` (the stop text, by C4), `package.json` (`mcp:stop`), `tests/package-manifest.test.mjs`.
- **Approach & Patterns:** C1, C4, C5. The trial's connector, start script and link are the starting point; its tools and its places to die are not. The connector is `/usr/bin/perl` without warnings (C1) and loads only `strict`; its tests run `perl -wc` on it. `Socket`, `Fcntl` and `Errno` would more than double its memory, so the start script packs the address and the connector uses the numbers. The start script may load core modules, `JSON::PP` only when it stands in.
- **Test scenarios:** S1 and S2 through the connector, and one test for each row below. Each must first be seen to fail with the defect beside it planted in a copy. Skipped on Windows.

| What holds | Defect that must make its test fail |
|---|---|
| A call killed midway is reported once and reaches one server, also as `"tools\/call"` | the server takes a call only with its answer |
| A call that no server took goes to the next one; so does one whose `take` was cut off | the connector drops its queue; it acts on part of a frame |
| A call run but not answered is reported, not repeated | the server passes a call on before it takes it |
| Nothing runs before its `take` has left the server, when the socket is full | the server does not wait for the write |
| An answered call hears nothing more | the answer and the shorter last words go in two frames |
| Half an answer is never printed | the connector prints a reply as it arrives |
| Frames that arrived before a failed write still count | a failed write ends the connection |
| A cancelled call hears nothing when the server ends; another call in progress does | the cancel leaves the last words as they were |
| Last words name the run once it is known, and only tools the client has | they are not replaced; one text for every profile |
| Request IDs `"a"`, `1e2` and a string with a quote come back once | the ID is copied as the client spelled it |
| A client that leaves ends its own calls only | the link does not report the close |
| `initialize` and `tools/list` survive a dying server | they are taken before they are answered |
| A new server knows the client, and announces its tools only if they changed | the connector drops the note; the server always announces |
| A note that is not JSON, or has another shape, costs only the note | the server insists on it; it believes any JSON |
| A client whose `initialize` holds 5 MB comes back after a restart | the note holds all of it |
| A connector that says more in its opening line is served | the start script insists on the line it knows |
| A session whose folder was deleted and made again keeps it, whatever `PWD` says | the note does not hold the folder |
| 12 MB in and 3 MB out cross at once, over a pipe | the connector's output blocks |
| A client that reads nothing holds up nobody, and its replies do not stay in the server | replies stay in frames, and the server does not wait for `take` |
| A stop lets replies on their way finish, also for a slow client, and takes 5 s at most | the server exits at once; there is no limit |
| A stopping server says so in `lock` and runs nothing more | it does not say so; it runs the call it just took |
| An exception ends the server, and the log does not quote it | the server goes on; the message is logged |
| Interrupted reads and writes, and a passing lack of buffer space, lose nothing | the connector takes either for the end |
| The connector is within 1.5 MB of its first size after a reply of 10 MB (macOS) | large replies go in frames |
| A frame name it does not know is skipped, also in a line of 400 bytes; a line it cannot read ends it | it does not skip; it goes on |
| A failed `fork`, socket or socket pair is tried again without a word from the client | the connector waits for its client; it ends |
| A start script that hangs is given up on; one that answered while the connector was paused is not signalled | the connector waits for it for ever; it looks only at the clock |
| A reply in a file arrives although the server died and another started | a start removes every reply file |
| A reply whose file is gone is said to be lost, and other calls go on; one that breaks off ends the connector | the connector says nothing; it takes a read error for the end |
| A reply whose reading fails once goes on by itself, whole | it waits until someone else speaks |
| A reply file that cannot be opened just then is not lost | any failure means that it is gone |
| A client that leaves leaves no reply file | the server does not remove them |
| The client's Perl settings change nothing, also with non-ASCII text | the connector's sockets are text streams; the start script keeps the settings |
| A client that never reads its stderr gets the reason, and an end | the reason is printed first; the connector prints before it ends, or has warnings on |
| Forty sessions at once start one server | the script takes no lock |
| A server started by hand refuses | it does not look at file 3 |
| A server whose folder was deleted ends within its next look | it does not look |
| A program the server started does not keep the lock | the lock is passed on |
| The server keeps none of its first client's files or variables | they are left open; they are passed on |
| Two checkouts of one name have two servers; one checkout spelled in two ways has one | the folder does not depend on the checkout; the path is taken as spelled |
| An unused server ends; one with a client, or finishing work for a client that left, does not | it never ends; it counts only clients, or only calls |
| A hello that is too long, not a count or never finished is turned away | there is no limit; there is no time limit |
| Thirty sessions learn why a server cannot start from at most three attempts, and the first gets all its tools after the repair | the failure is not shared; a script keeps the lock while it talks |
| No `node`; a `PATH` without `node`; a folder others can enter; a link; a log that cannot be opened | each look is left out |
| A server that closes before it takes, lost its socket file, or never gets ready is reported | `closed` or `refused` is not looked at; a start has no limit |
| Four entries of a `PATH` with a `node` that never answers hold up nobody else, and their own client for 10 s | one is given for ever; the search holds the lock |
| A client without a usable `node` does not make others fail | its reason is shared |
| A client that keeps calling reaches the repaired server | the stand-in stays as long as its client talks |
| The stand-in answers half an emoji, invalid UTF-8, a value nested 600 deep, wrong parameters, an unknown protocol version and a call of 12 MB | the half is left in; the depth has the library's limit; every line is decoded whole |
| A log over 1 MB is set aside at the next start | it only grows |
| Without its start script the connector ends within a few seconds and says so | it tries for ever |
| `mcp:stop` ends a server without a socket file, one that hangs, one that never got ready, and a start that hangs | there is no SIGKILL; the lock names no process while starting; it looks only for a server |
| `mcp:stop` signals nobody when no server holds the lock, and leaves a server alone that starts while it waits | it asks for the lock as a server would; it reads the process ID again before SIGKILL |
| A paused terminal does not pause a start | the script stays in the client's process group |

- **Verification & Proven through:** a bare client that keeps every line it gets, for the table; the SDK's stdio client with `bin/agentify-mcp` as its command, for S1 and S2; stub apps on their own state folders; a short `AGENTIFY_MCP_DIR` per test. Fill a socket until it is full rather than by a fixed amount: it holds 1 MB on the machine of the trial and about 0.2 MB on Linux. Where replies must pile up, let every call be taken before the first reply is ready.
- **In the build, not in the trial:** `folder` fails when it is unknown (C2); the run ID comes from the four handlers; the log keeps to C4 (the trial writes folders and options to a file of its own), and a server whose log cannot be written goes on.
- **Verify at contact:** the CI machine has `/usr/bin/perl` with `JSON::PP` → run `perl -MJSON::PP -e 1` there → install the full `perl` package. No test may skip because Perl is missing. Every tool in every profile answers `tools/list` and `initialize` without waiting for the app → read their handlers → a request that waits holds up the messages behind it.
- **Runtime evidence:** executed in the trial on 2026-12-23 and 24: every row of the table, both ways, on macOS 26.7.1; the left column on Debian 12 too; all three clients; 270 sessions (ADR 0023). The shared server also started the real app on 2026-12-24, on stand-in pages and not signed in. Not executed: a connector that runs for days.
- **Checkpoint:** `auto — tests/mcp-shared-server.test.mjs and tests/mcp-connector.test.mjs`

### U4. Document how to use it
- **Goal:** a person can switch a client from the README by changing its command.
- **Requirements:** R5, R8, R11
- **Dependencies:** U3
- **Files:** Modify `README.md`, `CLAUDE.md` (the reload table: tool code, the shared server and the link are loaded by `npm run mcp:stop`; the start script at the next connection; the connector only in new sessions), `docs/mcp-method-happy-paths.md`, `docs/adr/0003-profile-mcp-tools-at-server-startup.md` and `docs/adr/0023-share-one-mcp-server-between-agent-sessions.md` (status lines).
- **Approach & Patterns:** one README section with the table below; what a client shows when the server cannot start (one tool, whose text is the reason); where the log is; and that full Perl is needed on Linux, because the base images of Debian and Ubuntu lack `JSON::PP`. Without it everything works except the stand-in: the reason is then on stderr only, and the connector ends.
- **Test scenarios:** `Test expectation: none — documents only`
- **Verification & Proven through:** the README's block works in one real client from a clean clone, with a `PATH` that lacks `node`.
- **Checkpoint:** `auto — list the tools through the README's command with the SDK's client` (a pipe closes the input, and the connector then ends)

| Client | Change |
|---|---|
| Claude Code, Codex, agy | the command is `<checkout>/bin/agentify-mcp`, in place of `node`, and `mcp-server.mjs` leaves the arguments. Options and environment stay as they are. |
| agy | also `"timeoutSeconds": 7200`: agy 1.6.4 ends any call at 180 s without it, today too |
| Codex | keep `tool_timeout_sec` |
| Claude Code | also `"timeout": 7200000`: Claude Code 2.1.358 ends a silent call at 30 minutes without it |

## Running old and new side by side

1. Merge U2, then U1. New sessions load them at once through `mcp-server.mjs`, so watch those two as a normal release.
2. Merge U3 and U4. Until a client's command changes, nothing uses them.
3. Before any client changes: let the shared server start the real app once, on a spare state folder. Stop the server, and see that the app goes on and that a new server starts, so the app did not keep the lock.
4. Change one client profile. In new sessions: a status call, a relative path, a cancelled wait, a wait longer than 5 minutes, `npm run mcp:stop` followed by a call, and no new `mcp-server.mjs` process.
5. Change the other clients. Open sessions keep their own servers until they end; both kinds use the same app and the same runs.
6. The switch is finished when no `mcp-server.mjs` process is left. The entry stays.

**Going back:** restore the client's command and start a new session. Open sessions go on with their connectors, which need the files of U3, so revert U3 only when no `bin/agentify-mcp` process is left, and run `npm run mcp:stop` first. A connector whose files are gone ends at its next call and says so. A fault in U1 or U2 is also in `mcp-server.mjs` and needs those commits reverted.

**After each update of the checkout:** `npm run mcp:stop`. It ends waits in progress with C4's text; runs go on. Open sessions learn of new tools at their next call, except in Codex 0.179.0, which needs a new session.

## Scope Boundaries & Deferred Work

- No change to the app's HTTP routes, run records or tool behavior beyond C3 and C4.
- The check of search results in the MCP tools stays here. The app can run older code than the shared server, so a reply that ignored the caller's filters must still be refused. Reducing the match arithmetic (190 lines) to that one test is separate work, after U1.
- `scripts/quickstart.sh` keeps installing `mcp-server.mjs`, which works everywhere.
- The shared server does not restart itself when its code changes.

## Risks, Disconfirming Evidence & System-Wide Impact

| Risk | Effect | Mitigation or test that would show it |
|---|---|---|
| A connector bug leaves a request without an answer | that call hangs: stdio clients have no limit of their own | U3's table; the connector is about 140 lines and reads no message |
| The shared server hangs without ending | every call waits, in every session, until someone runs `npm run mcp:stop` | accepted, with a revisit trigger in ADR 0023. The connector must not give up on a live connection: the server may have taken a message the connector still holds, and would then run it twice |
| The socket file is deleted while the server runs | new sessions get the reason and the command to run, after 6 s, or up to 18 s on a very busy machine | U3's table |
| The session that starts the server runs in a sandbox | the shared server is limited the same way, for everyone | accepted; `npm run mcp:stop`, then a call from another session |
| Many large replies exceed the 512 MB heap | every call in progress ends; the next call starts a new server | accepted; replies over 64 KB leave the heap for a file at once, so a client that does not read cannot fill it |
| A call arrives as the server is stopping | it can get its last words although it never ran, if its `take` was already on its way | accepted; the text says to check, and R9 forbids sending it again |
| macOS drops Perl | the connector does not start | `mcp-server.mjs` still works; ADR 0023, "Revisit Triggers" |

## Decisions the Spec Did Not Cover

| Decision | Why | Rejected |
|---|---|---|
| The connector reads no message, and the server tells it what to remember | a fault in the connector cannot be repaired in open sessions; three were found in the version that read messages | a JSON parser in the connector |
| One text of last words, replaced whole, not one entry per call | the connector then has no table to get wrong; a client has few calls open at once | a table of calls in the connector |
| Everything about starting in a script that is read afresh | a wrong lock or path rule can then be repaired for open sessions; it costs about 0.04 s of processor time for each connection | the same rules in the connector |
| Accept a client when the server cannot start | a refused client has no tools until its session ends | an error for `initialize` |
| Large replies through a file | Perl keeps the memory of a long string | reading them into the connector; the connector in C |
| Pass the lock file to the server | the system frees it however the server ends; Node need not know how to lock | a process ID file with a staleness rule |
| The folder is named after the checkout | a session in a development worktree must not serve everyone | one folder, with a rule to override it by hand |
| No limit on how long a server may leave a message untaken | see "The shared server hangs" under Risks | a time limit in the connector |
| The callers of one app share its start (2026-12-24; at first each made its own) | eight sessions made 8 to 16 starts at each restart, and all but one could only end again | a start for each caller; a start that a cancelled call ends |
| No repeat after a rotated token | each call reads the token afresh; a wait across a rotation fails today too | a repeat in every request |

## Build Execution Contract

- **Closed decisions:** Architecture Decision; C1–C6; O1–O4.
- **Builder autonomy:** internal function names, log wording, test layout, how the `tools/list` reply is converted, provided S2 holds.
- **Verify at contact:** the entries in U1 and U3; line numbers above, against the branch's own base.
- **Stop conditions:** S2 cannot hold for some profile; a guarantee of C1 cannot be kept without the connector reading a message.
- **Authority boundaries:** the build changes no real client configuration and no running app. Tests use temporary folders, never `~/.agentify-mcp`, and stub apps that answer `/health`, so no test starts the app.
- **Expected gate map:**

| Unit | Green | Allowed to fail for now |
|---|---|---|
| U2 | `tests/mcp-lib.test.mjs`, `tests/mcp-multi-provider-stdio.test.mjs` | nothing |
| U1 | its new test file; all `tests/mcp-*.test.mjs` | nothing |
| U3 | its two new test files; `tests/mcp-tool-server.test.mjs`; `tests/package-manifest.test.mjs`; the full suite | nothing |
| U4 | the full suite | nothing |

- **Human inventory:** none for the build.
