# ADR 0023: Share One MCP Server Between Agent Sessions

- **Status:** Accepted 2026-12-24
- **Date:** 2026-12-23
- **Deciders:** the agent session that coordinates this work; drafted by a Claude Opus 5.6 design session. Revised the same day after two independent reviews: the first moved it from HTTP to a connector, the second moved the connector's knowledge into the server
- **Amends:** ADR 0003 (a tool list no longer needs a client restart to change, except in Codex)
- **Plan:** [2026-12-23-001](../plans/2026-12-23-001-feat-shared-mcp-server-plan.md)

## Context

Every agent session starts its own `mcp-server.mjs`, one per Agentify app it uses. On one development machine on 2026-12-23 there were 256 to 267 such processes for 147 client processes, with a footprint of 33 to 35 MB each (six sampled), about 9 GB together. Each keeps the code it loaded until its session ends, so a fixed tool reaches no open session.

That process does more than answer calls. It runs in its session's folder, so relative paths work: in 30 days of Claude Code transcripts (a time-limited scan, so a lower bound) 126 of 225 `contextPaths` entries were relative, and all 257 live servers checked ran in their client's own folder. It takes its tool list, its app and `--show-tabs` from its start options and environment. It starts the app when the app is down. It stops a wait when the caller cancels.

## Decision

Each session starts a **small connector**, `bin/agentify-mcp`, in place of `mcp-server.mjs`, with the same options and environment. The connector carries the session's bytes to **one shared server**, `mcp-shared-server.mjs`, over a Unix socket. That server holds the tools once and talks to every Agentify app over the HTTP API the app already has.

**The connector is kept ignorant on purpose.** It runs unchanged for as long as its session, often days, so a fault in it cannot be repaired where it is running. A fault in the server or in the start script can: the repair reaches every session at its next call, with two exceptions. A session that calls while the start script itself is broken loses its connector after about 4 seconds, and so does one that a server sends something its connector cannot read. So everything that could need a repair lives in those two:

1. **The connector reads no message.** It holds no JSON parser and looks for nothing in a message. It keeps the client's bytes until the server says it has **taken** them, and sends what was not taken to the next server.
2. **A tool call reaches at most one server.** The server takes a call before it acts on it, and acts only once that message has left its process. A call that was not taken was not acted on, and goes to the next server. A call that was taken is never sent again.
3. **The server writes its own last words.** For each open call it gives the connector a finished reply to print if the connection ends. It replaces the reply when it learns the run ID, and withdraws it when the call is answered or cancelled.
4. **The server leaves a note.** It holds what the client said when it opened. The connector gives it to the next server unread, so a new server knows the client, and announces its tools only if they changed.
5. **A start script finds or starts the server.** `bin/agentify-mcp-start` is read from disk for every connection. It alone knows folders, locks and how to find `node`. When there is no server to be had it stands in for it: it accepts the client and offers one tool, `agentify_status`, whose description gives the reason. Calling that tool tries again.
6. **One server for each checkout.** The start script holds a lock and hands it to the server, and the system frees it when the server ends, however it ends. The server's folder is named after the checkout's path, so a session that uses a development worktree has its own server and can never become everyone's.
7. **One path in client settings.** Clients run `<checkout>/bin/agentify-mcp`. It is a Perl script today. Its language can change without a change in any client.
8. **`mcp-server.mjs` stays** as the entry that needs neither Perl nor a Unix socket, and as the one Windows uses. Both entries serve the same tool definitions.

What must never change is small: how the connector runs the start script, the line it opens with, and the form of the messages it reads. The plan's contract C1 gives them, and names what may change only with care because a server outlives an update.

## Evidence

Trials on 2026-12-23 and 24 with Claude Code 2.1.358, Codex 0.179.0 (through `codex app-server`, with no model turn except where marked ²) and agy 1.6.4, on macOS 26.7.1, Node 24.14.0 and Perl 5.34.1, at a load average between 90 and 215. The connector column is the form decided here, except for the rows marked ¹, which were measured on the connector it replaces and do not depend on the difference. The HTTP column is from the first draft.

| What was tried | Connector and socket | HTTP, no stored sessions |
|---|---|---|
| Session opens while the server is down | all three clients: the server starts and the call works | Claude Code: no tools until the server was up, then within 8 s. Codex: that session never got its tools |
| Session opens while the server cannot start | all three: the call returns the reason (`SyntaxError: …`). After the repair the same session has all its tools in Claude Code and agy; in Codex it keeps the one tool ² | not tried |
| Server stopped between calls | next call works, all three | next call works, all three |
| Server killed during a call | an error naming the next step, all three; the call reached one server | Claude Code and Codex: a lost-connection error; call sent once. agy not tried |
| Open session calls a tool only the new server has | works in Claude Code and agy; Codex's model is not offered it ² | not offered: the server has no way to announce it |
| Two sessions in two folders at once | right folder, Codex; one session at a time, Claude Code | right folder, Claude Code and Codex |
| Relative paths in agy | the folder agy starts the connector in, as today (the session's own for all 16 live servers; the plugin's own when a plugin starts it) | refused: agy cannot send a folder |
| Cancel, then the server is killed | the call stopped at once and nothing more was said about it, Claude Code | needed an ID handed to each client and a table of open calls |
| One silent call of 330 s in Claude Code ¹ | answered | dropped at 300 s unless the server sends progress messages |
| One silent call of 210 s in agy ¹ | answered, with `timeoutSeconds` set; agy ends a call at 180 s without it, over today's stdio too | the same setting is needed |
| One silent call of 2,000 s | open in Codex and agy with their settings; Claude Code ends it at 1,801 s unless its server entry has `timeout` | not tried |
| 270 sessions open at once with no server | one server started; all 270 answered within 6 to 11 s; after a stop, all again within 7 to 10 s (two runs) | not tried |
| 270 sessions call while the server cannot start | two attempts; all 270 had the reason within 1.3 to 2.1 s (two runs) | not tried |
| A session opens while the server runs | 53 to 103 ms; today's own server took 1.6 to 3.3 s at the same load | not tried |

² Codex 0.179.0 ignores the notice that the list changed. Its feature `mcp_tool_list_changed` makes it follow, but is off and marked as under development. The first trial missed this, because it called the tool by Codex's direct request, which does not look at the list; full model turns against a stand-in model showed it on 2026-12-24.

The rule in point 2 rests on one property of the system: bytes that a process has written to a Unix socket still arrive after it is killed. Checked on macOS 26.7.1 and Linux 7.2: nothing lost in 120 kills on each, also when the dying process had unread input.

**Memory**, by `footprint`, with all 53 tools:

| | At the start | After ordinary replies (up to 40 KB) | After a 10 MB reply | 270 sessions |
|---|---|---|---|---|
| Today | 33 to 35 MB | | | about 9 GB |
| Connector in Perl | 2.1 MB | 3.2 MB | 3.2 MB | 0.6 to 0.9 GB, plus 90 MB for the server |
| The same connector in C | 1.1 MB | 1.6 MB | 1.6 MB | 0.3 to 0.4 GB, plus the server |
| Node, reading its input and nothing else | 12 MB | | | about 3.2 GB, plus the server |

Perl gives none of a large string's memory back: a string of 10 MB left 13 MB behind, held whole or in pieces. So a large reply does not pass through the connector's memory. The server writes a reply over 64 KB to a file in its own folder, and the connector copies the file out and removes it. Loading no Perl module but `strict` halved the rest. Large replies are rare: in 30 days of Claude Code transcripts on this machine, 780 replies were at most 41 KB, and 22 more had been moved to files, the largest 1.1 MB. A client's own large message does pass through: a call with 2 MB of text left the Perl connector at 7.0 MB and the C one at 3.5 MB. The largest call in those 30 days was 33 KB.

Each row of the table in the plan's unit U3 has a check that was seen to fail with a defect planted for it. An agent that had not seen the design tried three times to break it. The first round made six findings about the connector and twelve about the rest, the second four and five, the third, on the connector alone, six. The faults were repaired, and most have a row of their own; the others were in the documents. The checks pass on macOS 26.7.1, on Debian 12 (Perl 5.36, Node 24.24.0), and with the connector in C. The ones that touch the MCP SDK gave the same results on SDK 1.26.0 and 1.32.3.

The checks are tests of this repository now (`tests/mcp-connector.test.mjs`, `tests/mcp-connector-start.test.mjs`). Each names the defects that must make it fail, and `npm run test:mcp-defects` plants them. With the shipped tools in place of the trial's, `tests/mcp-shared-server.test.mjs` holds the shared server to what `mcp-server.mjs` lists and answers.

## Alternatives

**A connector that reads the messages** was this record's second draft. It scanned each message for its method and ID, matched replies by their first characters, and decided itself what to repeat. Three faults were reproduced in it: a tool call whose method was spelled `"tools\/call"` was sent to two servers, a cancelled call got an error when the server later stopped, and with no `node` the first answer took 23 seconds. Each could have been fixed. What decided against it is where the next such fault would sit: in a process nobody can repair for days. The form chosen has more code in all, but the part that cannot be repaired knows less.

**HTTP at a fixed local address** was the first draft. It needs no process per session and no second language. It lost on what a session can count on:

- With the server down, a new Codex session is without tools for good. Something outside the project, a login service, would have to keep the server up.
- agy would lose relative paths.
- It adds a port, a token in client settings, checks against web pages, an ID per client with a table of open calls for cancels, progress messages every 20 seconds, and a longer idle-connection limit (with Node's default, 4 of 5 large-reply runs lost calls). The connector needs none of these: the client side stays plain stdio.

**The connector in C** would save about 0.3 GB more at 270 sessions. It was built and passes the same checks. It would give this repository its first build step, and a clone without a compiler, or with a binary for another processor, would have no connector. If Perl disappears from macOS, this is the replacement, at the same path.

**The connector in Node** keeps one language but saves the least. It also cannot start for a client whose `PATH` lacks `node`, which is one of the cases the start script exists to solve.

**The app serves MCP itself** removes the most code. It was rejected because a session that opens while the app is down would have no tools, and so no way to start the app; reloading the app is routine here.

## Consequences

Positive:

- About 8 GB less memory at 270 sessions.
- A session needs nothing to be running first, and one that opens during a broken update recovers by itself, except in Codex.
- Client settings change in one place, the command. No token or address is stored in them.
- Fixes to the server and the start script reach open sessions, and so do new tools, except in Codex.

Negative:

- One fault in the shared server ends every caller's call in progress. The next call starts a new server.
- The repository gains about 140 lines of Perl that cannot be repaired in open sessions, and about 500 that can (180 in the trial, written there with several statements on a line).
- When the server cannot start, a client shows the connection as working with one tool, not as failed. The reason is in that tool's description and in its reply.
- An open session learns of a new tool at its first Agentify call after the restart, not before. A Codex 0.179.0 session does not by default: it needs a new session, also when it opened while the server could not start.
- A reply over 64 KB is on disk for a moment, in a folder only the owner can enter.
- The shared server inherits the surroundings (path, variables, limits, file mode, any sandbox) of the session that happened to start it, except its folder, its open files, and `AGENTIFY_*`, `NODE_*`, `ELECTRON_*` and Perl variables.
- The app and the shared server can still run different versions of the code, so a reply must still show that the app applied the caller's filters.

**Who can reach the server.** Any process of the same user that can open the socket can call any tool and name any folder. That is what such a process can do today by reading the app's token file and calling its HTTP API. A sandbox that must keep a program away from Agentify has to deny it both the app's state folder and `~/.agentify-mcp`.

**What in the connector could still be wrong.** Its count of taken bytes; its loop over five streams, any of which may be slow, interrupted, full or closed; and printing the last words exactly once. The faults found late were all of the second kind: a failed `fork`, a missing file, an unread stderr, a passing lack of buffer space, and a full pipe that `select` calls writable while macOS is short of pipe memory. If it meets a message it cannot read, it ends and says so, because every client reports a server that ends and none reports one that waits.

## Revisit Triggers

- Codex follows a changed tool list by default: its exceptions here, in ADR 0003, the README and CLAUDE.md go.
- A macOS release ships without `/usr/bin/perl`. Apple said in the macOS 10.15 release notes that future versions would not include scripting languages by default; 26.7.1 still has Perl.
- Memory for connectors becomes a problem again: use the C form.
- A server is seen to hang without ending. Calls to it then wait until someone runs `npm run mcp:stop`; nothing notices by itself.
- Clients run on machines other than the app's: HTTP becomes necessary.
