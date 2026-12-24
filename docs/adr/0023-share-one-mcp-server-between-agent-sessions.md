# ADR 0023: Share One MCP Server Between Agent Sessions

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** pending; drafted by a Claude Opus 5.6 design session, revised after an independent review the same day
- **Amends on acceptance:** ADR 0003 (a tool list no longer needs a client restart to change)
- **Plan:** [2026-12-23-001](../plans/2026-12-23-001-feat-shared-mcp-server-plan.md)

## Context

Every agent session starts its own `mcp-server.mjs`, one per Agentify app it uses. On one development machine on 2026-12-23 there were 256 to 267 such processes for 147 client processes, with a footprint of 33 to 35 MB each (six sampled), about 9 GB together. Each keeps the code it loaded until its session ends, so a fixed tool reaches no open session.

That process does more than answer calls. It runs in its session's folder, so relative paths work: in 30 days of Claude Code transcripts (a time-limited scan, so a lower bound) 126 of 225 `contextPaths` entries were relative, and all 257 live servers checked ran in their client's own folder. It takes its tool list, its app and `--show-tabs` from its start options and environment. It starts the app when the app is down. It stops a wait when the caller cancels.

## Decision

Each session starts a **small connector**, `mcp-connect.pl`, in place of `mcp-server.mjs`, with the same options and environment. The connector passes the session's messages over a Unix socket to **one shared server**, `mcp-shared-server.mjs`, which holds the tools once and talks to every Agentify app over the HTTP API the app already has.

1. **Starting things.** The connector starts the shared server when none runs. The shared server starts the app when a call needs it, as each session's server does now. No login service is involved.
2. **One server, not two.** The connector that starts the server holds a lock file and hands it over open. The system releases the lock when the server ends, however it ends.
3. **Who is calling.** The connector's first message gives its working folder, its options and its `AGENTIFY_*` variables. The server treats them as `mcp-server.mjs` treats its own, so one server serves every app and every tool profile.
4. **A lost server.** The connector remembers only requests that have no answer yet. If the server goes, it answers each unfinished tool call with an error that says what to do, sends any other request again, and starts or finds a server at the next message. It never sends a tool call twice.
5. **New code.** Stopping the shared server is enough: the next call in any open session starts the new one, which tells the client to read the tool list again.
6. **Written in Perl.** macOS and most Linux systems have it, so nothing is compiled.
7. **`mcp-server.mjs` stays** as the entry that needs neither Perl nor a Unix socket, and as the one Windows uses. Both entries serve the same tool definitions.

## Evidence

Trials on 2026-12-23 with Claude Code 2.1.358, Codex 0.179.0 (through `codex app-server`, no model turn) and agy 1.6.4, on macOS 26.7.1, Node 24.14.0 and Perl 5.34.1, at a load average between 90 and 180. Both forms were tried with the real clients.

| What was tried | Connector and socket | HTTP, no stored sessions |
|---|---|---|
| Session opens while the server is down | all three clients: the server starts and the call works | Claude Code: no tools until the server was up, then within 8 s. Codex: that session never got its tools |
| Server stopped between calls | next call works, all three | next call works, all three |
| Server killed during a call | error naming the next step, all three; call sent once | Claude Code and Codex: a lost-connection error; call sent once. agy not tried |
| Open session calls a tool only the new server has | works in Claude Code and Codex | not offered: the server has no way to announce it |
| Two sessions in two folders at once | right folder, Codex; one session at a time, Claude Code | right folder, Claude Code and Codex |
| Relative paths in agy | the folder agy starts the connector in, as today (the session's own for all 16 live servers; the plugin's own when a plugin starts it) | refused: agy cannot send a folder |
| Cancel | reaches the call, Claude Code | needed an ID handed to each client and a table of open calls |
| One silent call of 330 s in Claude Code | answered | dropped at 300 s unless the server sends progress messages |
| One silent call of 210 s in agy | answered, with `timeoutSeconds` set; agy ends a call at 180 s without it, over today's stdio too | the same setting is needed |
| 270 connectors start at once with no server | one server started; all 270 answered in 3.1 s; after a stop, all 270 again in 6.4 s | not tried |

**Memory**, by `footprint`:

| | Each session | 270 sessions |
|---|---|---|
| Today | 33 to 35 MB | about 9 GB |
| Connector in Perl | 4.7 MB; 13 MB after passing a 2 MB reply | about 1.3 GB, plus 95 MB for the server |
| The same connector in C | 1.2 MB; 6 MB after the same reply | about 0.3 GB, plus the server |
| A Node connector that only copies bytes | 12 MB | about 3.2 GB, plus the server |
| HTTP | nothing | the server alone |

The server's 95 MB is with all 53 tools and 270 connections, under a 512 MB heap limit. Its definitions must be built once: rebuilding them for each request cost 20 ms and took a server to 634 MB.

The connector checks (start, stop, kill, cancel, a 2 MB reply) gave the same results on SDK 1.26.0 and 1.32.3. Start, stop, kill, cancel and the lock also passed in a Debian 12 container (Perl 5.36, Node 24.24.0), with the same script.

## Alternatives

**HTTP at a fixed local address** was this record's first draft. It needs no process per session and no second language. It lost on what a session can count on:

- With the server down, a new Codex session is without tools for good. Something outside the project, a login service, would have to keep the server up.
- agy would lose relative paths.
- It adds a port, a token in client settings, checks against web pages, an ID per client with a table of open calls for cancels, progress messages every 20 seconds, and a longer idle-connection limit (with Node's default, 4 of 5 large-reply runs lost calls). The connector needs none of these: the client side stays plain stdio.

**The connector in C** saves another 1 GB at 270 sessions. It was built and passes the same checks. It would give this repository its first build step, and a clone without a compiler, or with a binary for another processor, would have no connector. If Perl disappears from macOS, this is the replacement.

**The connector in Node** keeps one language but saves the least, and Node has no way to take the lock described above.

**The app serves MCP itself** removes the most code. It was rejected because a session that opens while the app is down would have no tools, and so no way to start the app; reloading the app is routine here.

## Consequences

Positive:

- About 7.6 GB less memory at 270 sessions.
- A session needs nothing to be running first.
- Client settings change in one place, the command. No token or address is stored in them.
- New tools reach open sessions.

Negative:

- One fault in the shared server ends every caller's call in progress. The next call starts a new server.
- The repository gains about 60 lines of Perl that must be right about lost connections.
- A connector runs the code it started with until its session ends, so the greeting between connector and server must stay readable by old connectors.
- The shared server inherits the surroundings (path, limits, any sandbox) of the session that happened to start it.
- The app and the shared server can still run different versions of the code, so a reply must still show that the app applied the caller's filters.

## Revisit Triggers

- A macOS release ships without `/usr/bin/perl`. Apple said in the macOS 10.15 release notes that future versions would not include scripting languages by default; 26.7.1 still has Perl.
- Memory for connectors becomes a problem again: use the C form.
- Clients run on machines other than the app's: HTTP becomes necessary.
