---
title: One MCP server for every agent session
objective: Agent sessions use one Agentify MCP server, so memory stops growing with sessions and a fixed tool reaches sessions that are already open.
type: feat
status: active
builder: cold
date: 2026-12-23
origin: docs/adr/0023-share-one-mcp-server-between-agent-sessions.md
---

# One MCP server for every agent session

## Objective & Closed Decisions

Today each agent session starts one `mcp-server.mjs` per app. The decision, its evidence and the rejected forms are in [ADR 0023](../adr/0023-share-one-mcp-server-between-agent-sessions.md). This plan builds it.

- **R1.** One process serves every session and every app, at a fixed loopback address with its own token.
- **R2.** The app is still started by the first call that needs it.
- **R3.** Two callers in different folders each get their own relative paths.
- **R4.** Each client keeps its own tool profile and `--show-tabs` choice.
- **R5.** An app restart or a shared-server restart needs no action in any client.
- **R6.** A cancelled call stops its own wait and no other; one caller's failure stays its own.
- **R7.** A tool call reads no provider page to check the connection.
- **R8.** Clients that still start `mcp-server.mjs` keep working, with the same tools and replies.

Baseline at `cac6799`:

- `mcp-server.mjs` (3,115 lines) builds one `McpServer` at module level and registers tools into it through `registerTool` (line 357). Process-wide values it reads: `stateDir`, `showTabs`, the profile (66–69), and the working folder in `resolveLocalPaths` (97), `resolveSelections` (116) and `agentify_add_watch_folder` (2807).
- 40 handlers call `getConn()`; 37 pass no cancel signal.
- `ensureDesktopRunning` (`mcp-lib.mjs:105`) checks the connection on every call with `/health`, then `/status`. `/status` runs a script in the default tab (`main.mjs`, `getStatus`), so a hung page delays every tool.
- `readToken` (`state.mjs`) prefers `AGENTIFY_DESKTOP_TOKEN` over the state folder's file.

Blast radius: high for the address, the headers and the token, because client configurations outside this repo depend on them; ordinary for the rest. Nothing stored by the app changes, and no HTTP route of the app changes.

## Architecture Decision

- **Approach:** `mcp-http-server.mjs`, a separate process that keeps no record of clients, beside the existing stdio entry. Both serve one set of tool definitions built once.
- **Alternatives and why they lost:** ADR 0023, "Alternatives".
- **Approval criteria:** a reviewer agrees that (1) someone must be able to start the app while it is down, which rules out serving from inside it; (2) a request must be answerable without stored client state, because Claude Code's first call after a restart was refused when state was stored; (3) refusing a relative path beats resolving it in the wrong folder.

## Concept & Naming Ledger

| Meaning | Existing term | Name | Owner | Status |
|---|---|---|---|---|
| The tool definitions, built once | `registerTool` calls in `mcp-server.mjs` | `mcp-tools.mjs` | itself | new file; used by both entries |
| A protocol object that lists and runs those tools for one request or one stdio client | `McpServer` instance | `createToolServer()` in `mcp-tool-server.mjs` | itself | new; used by both entries |
| The process every session shares | none | shared MCP server, `mcp-http-server.mjs` | itself | new |
| The stdio entry | `mcp-server.mjs` | unchanged | itself | reuse; installed configurations name this path |
| What a handler knows about who called | process-wide variables | `caller`: `{ folder, signal, connect() }` | the entry that received the call | new |
| The command that prints a client's headers | none | `mcp-client-headers.mjs` | itself | new |
| Tool selection | `--tool-profile` | `tool-profile` in the address | `mcp-tool-profile.mjs` | reuse the word and the parser |

## High-Level Technical Design

```
Claude Code ─┐  POST /mcp/<app>?tool-profile=…      ┌─ app 1 (state folder 1)
Codex ───────┼─► mcp-http-server.mjs ──HTTP API──►──┤
agy ─────────┘        │                             └─ app 2 (state folder 2)
                      ├─ createToolServer(profile, caller)   new object per request
older session ─► mcp-server.mjs (stdio) ─┘                   │
                                                     mcp-tools.mjs, built once
```

The SDK refuses to connect one protocol object to two transports, so each request gets its own. The trial measured 20 ms and 634 MB when each request also rebuilt the tool definitions, and 0.7 ms when it used the SDK's low-level `Server` with two handlers over shared definitions. That is the shape to build.

## Program Obligations

- **O1:** No module under the shared server reads `process.cwd()`, `process.argv` or a state folder for a caller. Handlers get these only from `caller`. → U1
- **O2:** Tool definitions and the converted `tools/list` reply are built at most once per process and profile. → U1
- **O3:** Nothing the shared server keeps between requests is needed to answer the next one. In-flight cancels and app starts are the only things held in memory. → U3

## Contracts

### C1. Address and admission
`http://127.0.0.1:47840/mcp/<app>?tool-profile=<names>&show-tabs=true`. Checks run in this order, before any tool code:

| Check | Refusal |
|---|---|
| Remote address is loopback | 403 |
| `Host` is `127.0.0.1:<port>` or `localhost:<port>` | 403 |
| No `Origin` header (a web page sends one; none of the three clients does) | 403 |
| `GET /health` | 200 `{ ok: true, startedAt }`, no token needed |
| `Authorization: Bearer <shared token>` | 401 |
| `<app>` is a configured name | 404, listing the configured names |
| `tool-profile` parses (`resolveMcpToolProfile`; omitted means `full`, as ADR 0003 has it) | 400, with the parser's message |
| Method is `POST` | 405 |

The process listens on 127.0.0.1 only. If the port is taken it prints the port and exits 1; it never tries another. Port 47840 lies outside 47811–47830, which the bench app can occupy.

Start options: `--app <name>=<state folder>` (repeatable; default `desktop=` the default state folder), `--port`, `--state-dir` (holds the shared token; default `~/.agentify-mcp`). At start the process removes `AGENTIFY_DESKTOP_TOKEN` and `AGENTIFY_DESKTOP_STATE_DIR` from its own environment, because one value cannot be right for two apps.

The shared token is made once by `ensureToken` with that folder. `agentify_rotate_token` rotates the app's token and never this one.

### C2. The caller
- `folder`: from stdio, `process.cwd()`. Over HTTP, `X-Agentify-Folder`, percent-encoded because a header cannot carry every character a path can. A value that does not decode to an absolute path is a 400.
- A relative path in `attachments`, `contextPaths`, `contextSelections` or `folderPath` resolves in `caller.folder`. With no folder the tool answers with an error and sends nothing: `relative_path_needs_folder field=<name>[<index>]. This client did not say which folder it runs in. Send an absolute path.`
- `signal`: aborted by C4.
- `connect()`: C3, already carrying `signal`, the app's state folder and `show-tabs`.

### C3. Finding or starting the app
- The check is `state.json`, `token.txt`, then `GET /health` with a matching `serverId`. It touches no page. Port and token are read on every call.
- A 401 from the app means the token was rotated after it was read. The caller reads it again and repeats the request once. That is safe: the app checks the token before it runs a route.
- Callers that need the app while it is down share one start per state folder. A caller that cancels leaves the start running for the others. `show-tabs` of the caller that began the start applies, as it does today.
- The app is started with this process's own Node and Electron's `cli.js`, on every platform. `node_modules/.bin/electron` begins with `#!/usr/bin/env node`, and a login service's `PATH` has no `node` (executed 2026-12-23: exit 127).

### C4. How a call ends

| Event | The call in progress | Other callers | The next call |
|---|---|---|---|
| Client cancels: `notifications/cancelled` with its session ID and request ID | its signal aborts, its HTTP wait on the app closes; a run it started goes on | unaffected | normal |
| Client disappears (its connection closes) | as a cancel | unaffected | — |
| App stops during a wait | error: `Agentify Desktop stopped during this call. runId=<id>. Call agentify_wait_run with this runId.` | the same, for calls to that app | starts the app; the run then reads `interrupted` |
| App hung, `/health` silent | error after the existing 30 s start limit | calls to the other app unaffected | the same |
| Shared server told to stop (SIGTERM) | answered before exit, within 2 s: `The Agentify MCP server restarted during this call. A run it started goes on: find it with agentify_list_runs. Repeat a wait.` | the same | works once the server is back |
| Shared server killed | the client reports a lost connection; Claude Code and Codex did not send the call again | the same | works once the server is back |
| A handler throws | that call's error | unaffected | normal |

The session ID is a random UUID set on the `initialize` reply and stored nowhere. In-flight calls are held under session ID, request ID and the ID's type (`1` and `"1"` differ). A request with no session ID can be cancelled only by closing its connection.

The server keeps an idle connection open for an hour (`keepAliveTimeout`). With Node's default of 5 seconds, clients reused connections the server was closing and calls failed with `ECONNRESET` (ADR 0023, "Idle connections").

An unhandled rejection is logged and the process goes on. An uncaught exception is logged and the process exits 1. Logs hold tool names, app names, durations and error codes: no arguments, paths, tokens or replies.

**Long calls.** Claude Code drops an HTTP call after 300 s with no reply and no progress message; over stdio it does not. So the HTTP entry sends `notifications/progress` on the call's own response every 20 s, from the first 20 s until the call ends, whenever the request carried `_meta.progressToken`. Comment bytes do not count as progress. This applies to every tool, because a blocking query is as silent as a wait. agy drops a call after 180 s over either entry unless its configuration sets `timeoutSeconds`; Codex uses `tool_timeout_sec`.

### C5. Two entries side by side
- `mcp-server.mjs` keeps its path, flags and environment variables. Its `tools/list` reply and error texts stay equal to those of the commit U1 starts from.
- The app's HTTP routes, `/status` included, do not change here. Servers started before the switch still call them.
- Compatibility review: the stdio entry is **required** (README, `scripts/quickstart.sh` and the package's bin publish it, and open sessions reconnect through that path). The older HTTP+SSE transport is **unnecessary** (all three clients use Streamable HTTP). No name carries a version.

### Shared Scenarios
- **S1 Two folders:** two HTTP clients with different folder headers send `agentify_query` with the same relative `contextPaths` at the same time; the stub app receives two different absolute paths, each in its own client's folder. (U1 resolves, U3 proves over HTTP)
- **S2 Same tools:** `tools/list` from the stdio entry deep-equals a fixture captured from the commit U1 starts from, for `core`, `full` and each single profile; over HTTP it equals the stdio reply. (U1, U3)

## Implementation Units

### U1. Build the tools once, and tell each handler who called
- **Goal:** the same tools answer over stdio with no process-wide caller state.
- **Requirements:** R3, R8
- **Dependencies:** None. Land it as its own commit after any open branch that edits `mcp-server.mjs`: it moves about 3,000 lines, and git does not follow a move out of a file that still exists.
- **Files:** Create `mcp-tools.mjs`, `mcp-tool-server.mjs`, `tests/mcp-tool-server.test.mjs`, `tests/fixtures/mcp-tools-list.json`. Modify `mcp-server.mjs`, `tests/mcp-server-names.test.mjs` (it reads the source file by path).
- **Approach & Patterns:** Capture the fixture from the unchanged server first. Move the body; `registerTool` (357–372) collects definitions and keeps its secret-masking wrapper; handlers take `(args, caller)` and call `caller.connect()`. `createToolServer` uses the SDK's `Server`; `McpServer`'s argument checks and error replies (`server/mcp.js` 120–180) are the behavior to match.
- **Test scenarios:** S2 over stdio. A tool outside the profile and an argument of the wrong type each return the text they returned before the move. Relative and absolute paths in all four fields. No folder: `relative_path_needs_folder`, and the stub app receives no request. A message holding a secret is still masked.
- **Verification & Proven through:** the stdio tests that exist pass unchanged apart from the source path above; stub HTTP app as in `tests/mcp-tool-profile-integration.test.mjs`.
- **Verify at contact:** low-level `Server` validation text equals `McpServer`'s → compare both on the same bad input → fallback: keep `McpServer` with shared definitions (3.2 ms per request in the trial).
- **Checkpoint:** `auto — tests/mcp-tool-server.test.mjs and the existing stdio test files`

### U2. Check the connection without touching a page
- **Goal:** a tool answers while the default tab hangs, and callers that arrive together start one app.
- **Requirements:** R2, R7
- **Dependencies:** None
- **Files:** Modify `mcp-lib.mjs`, `tests/mcp-lib.test.mjs`, `tests/mcp-multi-provider-stdio.test.mjs` where a test makes `/status` hang to reach the connection check.
- **Approach & Patterns:** C3. `bin/agentify-desktop.mjs` already starts Electron through `process.execPath` and `cli.js`; do the same and drop the platform branch in `electronLaunch`.
- **Test scenarios:** `/status` never answers and `agentify_get_run` still returns. Ten callers with the app down spawn once. The first of two waiting callers cancels and the second connects. A rotated token gives one repeat; a second 401 is an error. A `serverId` mismatch still starts the app.
- **Verification & Proven through:** the spawn count and request log of the fake `fetchImpl` and `spawnImpl` that `tests/mcp-lib.test.mjs` uses. Tests that expect a `/status` request or the `.bin/electron` path change because C3 changes them; put those edits in their own commit that says so.
- **Checkpoint:** `auto — tests/mcp-lib.test.mjs`

### U3. Serve the tools over HTTP to many clients
- **Goal:** any number of clients use one process, each with its own folder, app and profile.
- **Requirements:** R1, R3, R4, R5, R6
- **Dependencies:** U1, U2, and the in-range update of `@modelcontextprotocol/sdk`: this unit loads the SDK's web-server packages, which `npm audit` flags at the installed 1.26.0.
- **Files:** Create `mcp-http-server.mjs`, `mcp-client-headers.mjs`, `tests/mcp-http-server.test.mjs`, `tests/mcp-client-headers.test.mjs`. Modify `http/router.mjs` (export its loopback and token checks; `parseBody` is exported already), `bin/agentify-desktop.mjs` (`mcp-http`), `package.json` (`mcp:http`), `tests/package-manifest.test.mjs`.
- **Approach & Patterns:** C1, C2, C4. `node:http` with the SDK's `StreamableHTTPServerTransport`, one transport per request with no session generator. Set the session header on the `initialize` reply before handing the response over, and take `notifications/cancelled` before the SDK sees it. `mcp-client-headers.mjs` prints JSON with the token and `encodeURIComponent(process.cwd())`.
- **Test scenarios:** S1, S2. Each refusal in C1, with the stub app receiving nothing. Two clients that use request ID 2 at once: cancelling one leaves the other to finish. A closed connection ends the wait on the stub app. The server is stopped and started between calls on one client object, and the next call succeeds. SIGTERM during a wait returns the C4 text. Two apps: one hangs, the other answers. A folder named `资料 "a"` arrives intact. The port is taken: exit 1. A client that reuses a connection idle for 6 s succeeds. A call that carries a progress token gets progress messages with rising counts, and they stop when it ends or is cancelled (short interval passed in by the test); a call with no token gets none. A handler that rejects late does not end the process.
- **Verification & Proven through:** the SDK's own client for the protocol, raw `http` requests for refusals, stub apps on their own state folders.
- **Verify at contact:** a request with a session ID this process never issued is answered on the installed SDK (true on 1.26.0 and 1.32.3) → first test of the unit → stop if it is refused.
- **Runtime evidence:** executed in the trial on 2026-12-23 against Claude Code 2.1.358, Codex 0.179.0 and agy 1.6.4 (ADR 0023). Two real Claude Code sessions in two folders at the same moment each got their own folder.
- **Checkpoint:** `auto — tests/mcp-http-server.test.mjs`

### U4. Document how to run it and connect to it
- **Goal:** a person can install the shared server and point each client at it from the README.
- **Requirements:** R1, R5, R8
- **Dependencies:** U3
- **Files:** Modify `README.md`, `CLAUDE.md` (the reload table gains a row for the shared server), `docs/mcp-method-happy-paths.md` (which entry a journey ran through), `docs/adr/0003-profile-mcp-tools-at-server-startup.md` and `docs/adr/0023-share-one-mcp-server-between-agent-sessions.md` (status lines).
- **Approach & Patterns:** one README section: start command, a macOS login-service file, and one configuration block per client from the table below. The login-service file runs `node` by absolute path with `--max-old-space-size=512 --max-semi-space-size=2`, `RunAtLoad` and `KeepAlive`.
- **Test scenarios:** `Test expectation: none — documents only`; the client checks before the switch use these exact blocks.
- **Verification & Proven through:** the README's commands start the server from a clean clone, and `/health` answers.
- **Checkpoint:** `auto — run the README's start command and request /health`

| Client | Configuration |
|---|---|
| Claude Code 2.1.358 | `"type": "http"`, `"url"`, `"headersHelper": "<path>/mcp-client-headers.mjs"`; no time setting is needed |
| Codex 0.179.0 | `url`, `http_headers_helper = "<path>/mcp-client-headers.mjs"`, and the existing `tool_timeout_sec` |
| agy 1.6.4 | `"url"`, a fixed `Authorization` header and `"timeoutSeconds": 7200`; it has no header command, so relative paths are refused |

## Running old and new side by side

1. Merge the SDK update, then U1 to U4. Until a client's configuration changes, nothing uses the new server.
2. Install the login service with one `--app` per app. `/health` answers.
3. Change one client profile. In a new session: a status call, a relative path, a cancelled wait, a wait longer than 5 minutes, and no new `mcp-server.mjs` process.
4. Change the other clients. Open sessions keep their own servers until they end; both kinds use the same app and the same runs.
5. The switch is finished when no `mcp-server.mjs` process is left. The stdio entry stays.

**Going back:** restore the client's earlier configuration block and start a new session. Nothing stored needs undoing.

After the switch, new tool code is loaded by restarting the login service. That ends waits in progress with the C4 text; runs go on.

## Scope Boundaries & Deferred Work

- No change to the app's HTTP routes, run records or tool behavior.
- The check of search results in the MCP tools stays here. The app can still run older code than the shared server, so a reply that ignored the caller's filters must still be refused. Reducing the match arithmetic (190 lines) to that one test is separate work, after U1.
- The repo ships no installer for the login service.
- Relative paths for agy: `BACKLOG.md`, `agy-relative-paths`.

## Risks, Disconfirming Evidence & System-Wide Impact

| Risk | Effect | Mitigation or test that would show it |
|---|---|---|
| macOS may charge the app's file access to a different parent when the login service starts it, and ask again for folder permission | a permission prompt at the first upload from a protected folder | unverified; attach a file from such a folder once after the switch |
| Stopping the login service also stops an app it started | active runs end | a detached child outlived its job on 2026-12-23 (macOS 26.7.1, a stand-in process, not the app); repeat with the app before the switch |
| Large replies from many callers exceed the 512 MB heap limit | every caller loses its call until restart | 20 replies of 2 MB at once reached 179 MB; repeat with the built server |
| One client floods the server | others slow down | accepted: every caller is the same person's agent, and the app limits its own provider work |
| A configuration still names the old port or token | that client shows a refused connection | the port and token never change on their own |

## Decisions the Spec Did Not Cover

| Decision | Why | Rejected |
|---|---|---|
| Refuse a relative path when the folder is unknown | the wrong file could be uploaded | resolve in the server's folder |
| Give out a session ID and store nothing | Claude Code cancels by message, not by closing the request | no ID (cancel lost); stored sessions (first call after a restart refused) |
| Progress messages from the server | works with no client setting, so no configuration can forget it | a time setting in every Claude Code profile |
| A fixed token in a file, printed by the header command | no token in Claude Code's or Codex's configuration, or in any shell's environment | an environment variable per shell |
| Refuse any `Origin` header | keeps web pages out even with a guessed token | a list of allowed origins |

## Build Execution Contract

- **Closed decisions:** Architecture Decision; C1–C5; O1–O3.
- **Builder autonomy:** internal function names, log wording, test layout, how the `tools/list` reply is converted, provided S2 holds.
- **Verify at contact:** the entries in U1 and U3; line numbers above, against the branch's own base.
- **Stop conditions:** S2 cannot hold for some profile; the updated SDK refuses a request whose session ID it did not issue; a client named in U4's table no longer accepts its configuration block.
- **Authority boundaries:** no real client configuration, login service or running app is changed by the build. Tests use temporary state folders and free ports, never 47840, and a fake `spawnImpl`, so no test starts the app.
- **Expected gate map:**

| Unit | Green | Allowed to fail for now |
|---|---|---|
| U1 | its new test file; all `tests/mcp-*.test.mjs` | nothing |
| U2 | `tests/mcp-lib.test.mjs`, `tests/mcp-multi-provider-stdio.test.mjs` | nothing |
| U3 | its new test files; `tests/package-manifest.test.mjs`; the full suite | nothing |
| U4 | full suite | nothing |

- **Human inventory:** none for the build.
