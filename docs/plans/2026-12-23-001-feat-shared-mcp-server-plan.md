---
title: One MCP server for every agent session
objective: Agent sessions use one Agentify MCP server, so memory stops growing by 34 MB with each session and a fixed tool reaches sessions that are already open.
type: feat
status: active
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
- **R5.** A restart of the app or of the shared server needs no action in any client, and new tools reach open sessions.
- **R6.** A cancelled call stops its own wait and no other; one caller's failed call stays its own.
- **R7.** A tool call reads no provider page to check the connection.
- **R8.** Clients that still start `mcp-server.mjs` keep working, with the same tools and replies.
- **R9.** No tool call is ever sent twice.

Baseline at `cac6799`:

- `mcp-server.mjs` (3,115 lines) builds one `McpServer` at module level and registers tools through `registerTool` (line 357). Process-wide values it reads: `stateDir`, `showTabs`, the profile (66–69), and the working folder in `resolveLocalPaths` (97), `resolveSelections` (116) and `agentify_add_watch_folder` (2807). The description of `agentify_list_runs` depends on the profile (2313–2315).
- 40 handlers call `getConn()`; 37 pass no cancel signal.
- `ensureDesktopRunning` (`mcp-lib.mjs:105`) checks the connection on every call with `/health`, then `/status`. `/status` runs a script in the default tab, so a hung page delays every tool. `/health` alone proves little today: a reply without a `serverId` is accepted (line 69).
- `requestJson` uses Node's `fetch`, which gives up when a reply has not begun after 300 s.

Blast radius: high for the greeting between connector and server, because a connector runs unchanged for as long as its session; ordinary for the rest. The app's HTTP routes and stored data do not change.

## Architecture Decision

- **Approach:** a Perl connector per session, a Unix socket, and one Node process that serves the tools. `mcp-server.mjs` stays, over the same definitions.
- **Alternatives and why they lost:** ADR 0023, "Alternatives".
- **Approval criteria:** a reviewer agrees that (1) a session must get its tools when nothing is running, without a login service; (2) about 60 lines of Perl cost less than a build step or an HTTP address with a token; (3) losing every call in progress to one fault is acceptable when the next call recovers.

## Concept & Naming Ledger

| Meaning | Existing term | Name | Owner | Status |
|---|---|---|---|---|
| The tool definitions, built once | `registerTool` calls in `mcp-server.mjs` | `mcp-tools.mjs` | itself | new file, used by both entries |
| A protocol object that lists and runs those tools for one client | `McpServer` instance | `createToolServer()` in `mcp-tool-server.mjs` | itself | new, used by both entries |
| The process every session shares | none | shared MCP server, `mcp-shared-server.mjs` | itself | new |
| The small process each session starts | none | connector, `mcp-connect.pl` | itself | new |
| The connector's first message | none | greeting | C1 | new |
| What a handler knows about who called | process-wide variables | `caller` | the entry that received the call | new |
| The stdio entry | `mcp-server.mjs` | unchanged | itself | reuse; published install steps name this path |

## High-Level Technical Design

```
Claude Code ─ mcp-connect.pl ─┐
Codex ─────── mcp-connect.pl ─┼─ mcp.sock ─ mcp-shared-server.mjs ─ HTTP API ─┬─ app 1
agy ───────── mcp-connect.pl ─┘             one createToolServer(caller)     └─ app 2
                                            per connection
older session, Windows ─ mcp-server.mjs ─ createToolServer(caller)
                                                    │
                                              mcp-tools.mjs
```

The SDK's `StdioServerTransport` accepts any pair of streams, so the server runs one per socket. Cancelling, request IDs and ordering are then the SDK's, as they are over stdio today.

## Program Obligations

- **O1:** Code behind `createToolServer` never reads `process.cwd()`, `process.argv`, `process.env.AGENTIFY_*` or a default state folder. It gets them from `caller`. → U1
- **O2:** Tool definitions are built once per process, and the `tools/list` reply once per set of profiles (the set, not its spelling). → U1
- **O3:** The connector knows no tool, no option and no app. Adding any of these changes no line of it. → U3

## Contracts

### C1. Between connector and server
- The folder is `AGENTIFY_MCP_DIR`, or `~/.agentify-mcp`. It holds `mcp.sock`, `lock`, `pid` and `server.log`. The connector creates it for the owner only and refuses one that others can enter. The socket path must be under 100 bytes; a longer one is an error that says so.
- **Greeting:** a decimal byte count and a newline, then that many bytes: `first`, `again` or `stop`, the working folder, the number of options, each option, then each `AGENTIFY_*` variable as `NAME=value`, separated by NUL bytes. After it, both directions carry MCP's stdio lines unchanged.
- Every reply the server writes begins `{"jsonrpc":"2.0","id":<id>,`. The connector reads the ID there.
- Connectors from old sessions meet newer servers for days. So the greeting's fields never change meaning or order. A greeting the server cannot read gets its connection closed and one line in the log.

### C2. The caller
- `folder`, `argv` and `env` come from the greeting, or from the process itself in `mcp-server.mjs`. From them: the profile (`resolveMcpToolProfile({ argv, env })`), `--show-tabs`, the state folder and the app's token. `defaultStateDir` and `readToken` take the environment as an argument.
- `signal` aborts when the client cancels or its connection closes. Two tools are the exception, marked `finishAfterCancel` in their definition: `agentify_image_gen`, whose images have cost quota by the time its second request saves them, and `agentify_import_selected_chatgpt_export`, where a client's own limit can end while a person is in the file picker. Once the first request of such a call has gone out, its signal never aborts; only a stop of the server ends it.
- `connect()` finds or starts the app (C3) and returns an object whose `request()` sends to that app. Every request carries `signal`, joined with any limit of its own. The waiters (`run-waiter.mjs`, `dot-message-waiter.mjs`) receive this `request`.
- An app started for a caller gets that caller's `AGENTIFY_*` variables, as today.

### C3. Finding the app
- The check is `state.json`, the token, then `GET /health`. It passes only when the reply is 200, `ok` is `true`, and its `serverId` equals a non-empty `serverId` in `state.json`. Nothing carrying the token is sent before that. It touches no page.
- Starting the app does not change: each caller that finds it down starts it, and Electron's single-instance lock keeps one.
- A request waits for the app's reply as long as its own limit allows. It has no 300-second limit: use `node:http` instead of `fetch`.

### C4. How a call ends

| Event | The call in progress | Other callers | The next call |
|---|---|---|---|
| Client cancels | its request to the app closes; a run it started goes on. The two tools marked `finishAfterCancel` (C2) carry on to their end once their first request has gone out | unaffected | normal |
| Client exits | the connector exits, then as a cancel | unaffected | — |
| App stops during a wait | error: `Agentify Desktop stopped during this call. runId=<id>. Call agentify_wait_run with this runId.` | the same, for calls to that app | starts the app; the run then reads `interrupted` |
| App hung, `/health` silent | error after the existing 30 s start limit | calls to the other app unaffected | the same |
| Shared server told to stop (SIGTERM) | answered before exit: `The shared Agentify MCP server restarted during this call. A run it started goes on: find it with agentify_list_runs. Repeat a wait.` A caller whose tools lack `agentify_list_runs` reads `Repeat the call.` after the first sentence | the same | starts the server |
| Shared server killed | the connector answers with that text, `stopped` for `restarted` | the same | starts the server |
| Shared server does not start | after 20 s: `The shared Agentify MCP server did not start. Its log is <folder>/server.log.` | the same | tries again |
| A handler throws | that call's error, as `mcp-server.mjs` words it today | unaffected | normal |

The stop text is chosen in `createToolServer` by racing the handler against the stop, not by aborting it, so no handler's error wrapper can replace it.

The connector holds a request until its reply arrives. When the connection drops it answers held `tools/call` requests with the error above and sends the others (`initialize`, `tools/list`) again. It connects again at the client's next message, not before, so a stopped server stays stopped until someone calls.

An unhandled rejection is logged and the server goes on. An uncaught exception is logged and it exits 1. The log holds tool names, durations and error codes: no options, paths, tokens or replies.

### C5. One server at a time
- A connector that cannot connect opens `lock` and tries to lock it without waiting. If it gets the lock it starts the server and lets it inherit the open file; if not, a server is running or starting, and it keeps trying to connect. The lock ends with the server.
- The server runs in its own session, in the folder of C1, with no `AGENTIFY_*` variable except `AGENTIFY_MCP_DIR`, with `--max-old-space-size=512 --max-semi-space-size=2`.
- The server removes an old `mcp.sock` before it listens. Started by hand, with a server already answering there, it exits 1.
- `npm run mcp:stop` sends the greeting `stop`, which the server treats as SIGTERM. On the first message after that, a connection greeted `again` gets `notifications/tools/list_changed`.

### C6. Two entries side by side
- `mcp-server.mjs` keeps its path, options and environment variables. Its tool list and error texts stay equal to those of the commit U1 starts from.
- The app's HTTP routes, `/status` included, do not change. Servers started before the switch still call them.
- Compatibility review: the stdio entry is **required** (README, `scripts/quickstart.sh` and the package's bin publish it, open sessions reconnect through it, and Windows has no connector). The greeting carries no version: one form exists.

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
- **Requirements:** R1, R2, R3, R5, R6, R9
- **Dependencies:** U1, U2
- **Files:** Create `mcp-connect.pl`, `mcp-shared-server.mjs`, `tests/mcp-shared-server.test.mjs`. Modify `package.json` (`mcp:shared`, `mcp:stop`), `tests/package-manifest.test.mjs`.
- **Approach & Patterns:** C1, C4, C5. `/usr/bin/perl` with core modules only (`Socket`, `Fcntl`, `Cwd`; `POSIX` only in the child that becomes the server). Read strings in a loop, not with one repeated group: Perl limits such a group's repeats, and a long prompt exceeds it. The server serializes each reply with `jsonrpc` and `id` first.
- **Test scenarios:** S1 and S2 through the connector. No server: ten connectors start at once, one server starts, ten answers. Stopped between calls; stopped during a call; killed during a call, and the stub app saw that call once; killed before `tools/list` is answered, and the answer still comes. Two connectors use request ID 2 at once; cancelling one leaves the other. The connector's input closes: it exits and the server's request to the app closes. The server is killed while an app it started still runs: a new server starts. A message whose arguments hold `"id"`, `"method"` and 50,000 escaped line breaks. A folder named `资料 "a"`. A 2 MB reply. After a stop, the client gets `list_changed` once. A folder others can enter, and a socket path of 120 bytes, are refused. A late rejection does not end the server. Skipped on Windows.
- **Verification & Proven through:** the SDK's stdio client with `perl mcp-connect.pl` as its command, stub apps on their own state folders, a short `AGENTIFY_MCP_DIR` per test.
- **Verify at contact:** the CI machine has `/usr/bin/perl` → run `perl -v` there → add it to that machine. No test may skip because Perl is missing.
- **Runtime evidence:** executed in the trial on 2026-12-23 (ADR 0023): start, stop, kill, cancel, a new tool, 270 connectors, and the lock not passing to a program the server starts; the last on Debian 12 too. Not executed: the real app started by the shared server.
- **Checkpoint:** `auto — tests/mcp-shared-server.test.mjs`

### U4. Document how to use it
- **Goal:** a person can switch a client from the README by changing its command.
- **Requirements:** R5, R8
- **Dependencies:** U3
- **Files:** Modify `README.md`, `CLAUDE.md` (the reload table: tool code is loaded by `npm run mcp:stop`), `docs/mcp-method-happy-paths.md`, `docs/adr/0003-profile-mcp-tools-at-server-startup.md` and `docs/adr/0023-share-one-mcp-server-between-agent-sessions.md` (status lines).
- **Approach & Patterns:** one README section with the table below. The bench app's script sets its own `AGENTIFY_MCP_DIR`, and so does any checkout under development: the first connector to start a server decides which checkout's tools everyone gets.
- **Test scenarios:** `Test expectation: none — documents only`
- **Verification & Proven through:** the README's block works in one real client from a clean clone.
- **Checkpoint:** `auto — start the README's command by hand and list the tools`

| Client | Change |
|---|---|
| Claude Code, Codex, agy | command `perl` for `node`, and `mcp-connect.pl` for `mcp-server.mjs`. Options and environment stay as they are. |
| agy | also `"timeoutSeconds": 7200`: agy 1.6.4 ends any call at 180 s without it, today too |
| Codex | keep `tool_timeout_sec` |

## Running old and new side by side

1. Merge U2, then U1. New sessions load them at once through `mcp-server.mjs`, so watch those two as a normal release.
2. Merge U3 and U4. Until a client's command changes, nothing uses them.
3. Change one client profile. In new sessions: a status call, a relative path, a cancelled wait, a wait longer than 5 minutes, `npm run mcp:stop` followed by a call, and no new `mcp-server.mjs` process.
4. Start the real app through the shared server once, stop the shared server, and see that the app and a run on it go on.
5. Change the other clients. Open sessions keep their own servers until they end; both kinds use the same app and the same runs.
6. The switch is finished when no `mcp-server.mjs` process is left. The entry stays.

**Going back:** restore the client's command and start a new session. That undoes U3 only. A fault in U1 or U2 is also in `mcp-server.mjs` and needs those commits reverted.

**After each update of the checkout:** `npm run mcp:stop`. It ends waits in progress with C4's text; runs go on.

## Scope Boundaries & Deferred Work

- No change to the app's HTTP routes, run records or tool behavior beyond C3 and C4.
- The check of search results in the MCP tools stays here. The app can run older code than the shared server, so a reply that ignored the caller's filters must still be refused. Reducing the match arithmetic (190 lines) to that one test is separate work, after U1.
- `scripts/quickstart.sh` keeps installing `mcp-server.mjs`, which works everywhere.
- The shared server does not restart itself when its code changes.

## Risks, Disconfirming Evidence & System-Wide Impact

| Risk | Effect | Mitigation or test that would show it |
|---|---|---|
| A connector bug leaves a request without an answer | that call hangs: stdio clients have no limit of their own | U3's kill tests; the connector is about 60 lines and knows no tool |
| `mcp.sock` is deleted while the server runs | new sessions get "did not start" until the server is stopped | accepted; the error names the folder, whose `pid` file names the process |
| The session that starts the server runs in a sandbox | the shared server is limited the same way, for everyone | accepted; `npm run mcp:stop`, then a call from another session |
| Many large replies exceed the 512 MB heap | every call in progress ends; the next call starts a new server | accepted; 20 replies of 2 MB at once reached 179 MB in the first trial |
| A call arrives as the server is stopping | it is answered with an error although it never ran | accepted; the text says to check, and R9 forbids sending it again |
| macOS drops Perl | the connector does not start | `mcp-server.mjs` still works; ADR 0023, "Revisit Triggers" |

## Decisions the Spec Did Not Cover

| Decision | Why | Rejected |
|---|---|---|
| Forward options and `AGENTIFY_*` variables unread | the connector then never needs to change with the tools | parsing options in Perl |
| Pass the lock file to the server | the system frees it however the server ends; Node need not know | a process ID file with a staleness rule |
| Error for a lost tool call, resend for the rest | a repeated `agentify_query` would send a prompt twice | resend everything; fail everything |
| No shared app start among callers | keeps callers independent; today's lock already leaves one app | one start per app, shared and cancellable |
| No repeat after a rotated token | each call reads the token afresh; a wait across a rotation fails today too | a repeat in every request |

## Build Execution Contract

- **Closed decisions:** Architecture Decision; C1–C6; O1–O3.
- **Builder autonomy:** internal function names, log wording, test layout, how the `tools/list` reply is converted, provided S2 holds.
- **Verify at contact:** the entries in U1 and U3; line numbers above, against the branch's own base.
- **Stop conditions:** S2 cannot hold for some profile; the SDK's `StdioServerTransport` no longer accepts streams.
- **Authority boundaries:** the build changes no real client configuration and no running app. Tests use temporary folders, never `~/.agentify-mcp`, and stub apps that answer `/health`, so no test starts the app.
- **Expected gate map:**

| Unit | Green | Allowed to fail for now |
|---|---|---|
| U2 | `tests/mcp-lib.test.mjs`, `tests/mcp-multi-provider-stdio.test.mjs` | nothing |
| U1 | its new test file; all `tests/mcp-*.test.mjs` | nothing |
| U3 | its new test file; `tests/package-manifest.test.mjs`; the full suite | nothing |
| U4 | the full suite | nothing |

- **Human inventory:** none for the build.
