# Agentify Desktop — Local Patches

## Dev loop: reloading code changes

The app and the MCP server are long-lived processes, and neither hot-reloads. Know which one owns the file you changed.

| What changed | How to reload |
|---|---|
| Electron-side (`provider-core.mjs`, `providers/**`, `http/**`, `transcript-*.mjs`, `picker-contract.mjs`, `page-script.mjs`, `chatgpt-controller.mjs`, `http-api.mjs`, `main.mjs`, `tab-manager.mjs`, `selectors.json`, etc.) | `agentify_shutdown` — next MCP tool call auto-respawns Electron |
| MCP server (`mcp-*.mjs`; the tools are in `mcp-tools.mjs`) and its waiters (`run-waiter.mjs`, `dot-message-waiter.mjs`) | Shared server: `npm run mcp:stop` — the next call in any session starts the new code. A client that runs `mcp-server.mjs`: `/mcp` in Claude Code → restart the agentify-desktop server |
| Start script (`bin/agentify-mcp-start`) | Nothing: it is read afresh for every connection |
| Connector (`bin/agentify-mcp`) | Only new sessions load it. A fault in it cannot be repaired in open ones, so it must know as little as it does now (ADR 0023) |
| Installed packages (`package-lock.json`) | Never in place: see "Packages of a checkout in use" |

**After every update of a checkout that sessions use, run `npm run mcp:stop` in it.** It ends every call in progress with an error that says what to do next; runs go on. It also ends a server that hangs.

### Packages of a checkout in use

When an update changes `package-lock.json`, `npm install` in place is not safe. A session can start the app or a server in the middle of it. An app whose Electron files were replaced can open no new window (39.6.0 with 45.8.2 put in its place). Two installs at once can leave an Electron that never starts and that the installer takes for complete; then delete `dist` and `path.txt` in `node_modules/electron` and run `npm run prepare`. Instead, with no run active:

1. Make a complete `node_modules` with `npm ci`, in another checkout of the new commit on the same disk.
2. Move `node_modules/.bin/electron` away. Every MCP server starts the app through this link, so no session can start one now.
3. End the app of each state folder that uses this checkout, and wait until its process is gone. If Electron's major version changes, copy `electron-user-data` now (see "Ops gotchas").
4. Update the checkout, then rename the old `node_modules` away and the new one in.
5. `npm run mcp:stop`, and `/mcp` for a client that runs `mcp-server.mjs`. The next call starts the app.

### Why

```
Claude Code session
  └─ bin/agentify-mcp           ← connector (Perl): lives with the session, carries bytes, reads no message
       ├─ bin/agentify-mcp-start    ← for a moment at each connection: finds or starts the server
       └─ (socket) mcp-shared-server.mjs  ← one for all sessions of this checkout
            └─ spawns electron main.mjs   ← detached process, survives MCP restarts

Claude Code session
  └─ node mcp-server.mjs        ← the same tools without sharing: a stdio child process, lives with the session
```

- **MCP server**: thin HTTP proxy, shared or not. Loads code once at spawn. Changing the file on disk doesn't affect the running process.
- **One shared server per checkout**: a worktree's sessions never use the main checkout's server. Its folder, with `server.log`, is under `~/.agentify-mcp`. Trials and tests set `AGENTIFY_MCP_DIR` to a folder of their own, with a short path: a socket's address holds 104 bytes on macOS.
- **Electron app**: loads all controller/API/backend code via ES `import` at startup. Spawned on-demand by `ensureDesktopRunning()`, detached from MCP server.
- No bundling — all pure `.mjs` loaded directly from disk.
- ~95% of changes are Electron-side, so `agentify_shutdown` covers most cases.

Changes to an MCP tool schema (for example, adding `chatUrl` to `agentify_query` or `agentify_read_conversation`) require both reloads: restart the MCP server (`npm run mcp:stop` for the shared one) so the client sees the new tool schema (an open Codex 0.179.0 session does not), then run `agentify_shutdown` so Electron reloads the HTTP routing/controller implementation. So does a change to a file both processes load, such as `providers/descriptors.mjs`, `run-failure.mjs` or `transcript-query.mjs`.

One Electron app serves every MCP client, and `agentify_shutdown` ends all of their in-flight runs as `interrupted`. Before a reload, check `runtime.activeQueries` in `/status` and all active runs via `agentify_list_runs({ status: "active", includeArchived: true })`. Check `activeCount` even if the page is short. `npm run check-modes` is never in the run list, and between two of its tabs it is not in `activeQueries` either, so `runtime.inflightQueries` must be 0 too: a reload then would leave the account on another model or level. On an older app, check `/runs/list` for queued, running or blocked runs. Treat an entry in either place as ongoing work and wait for it before reloading.

The app never reloads on its own, so it can run for days on code older than the checkout. `agentify_status` and the reply about a failed run, though not the run list, say so within about 10 seconds of HEAD moving to a commit that changes a file the app loads. An uncommitted edit or a changed dependency raises no notice: reload for those yourself. `appRevision.commit` in `agentify_status({ detail: true })` is the commit the running app loaded. No `appRevision` means the app started before this check existed, so it needs a reload. A null `commit` means the app cannot tell.

### Cold-start capture after `agentify_shutdown`

Readiness checks the composer only (send paths do not block on transcript hydration). On canonical conversations, capture waits boundedly (~10s) for a non-empty role-bearing message, and the wait loop completes only on a role-qualified assistant node (`meta.nodeBasis`) — never on a hydrating broad container or while a stop control is visible.

Residual advice: a cold capture can still take longer (the bounded wait) and unqualified pages run to their existing timeout/recovery instead of completing on a container — if a first result looks wrong, check `meta.nodeBasis` and the run's `responseDebug` before suspecting your change, and prefer a warm run for evidence you intend to report.

## Transcript by default (2026-09-17)

Every successful keyed text query on a canonical conversation, except a degraded one (an answer whose mode, model, effort, surface or Fast setting differed from the request), auto-tracks a Transcript Library source (idempotent by conversation identity) and publishes a whole-conversation `Transcript v2` snapshot after finalize, detached from the response (ADR 0011, amended by ADR 0022). Callers on `core` or `library` can query one conversation (ChatGPT, Gemini, Kimi) by literal `search`, tail, role filter, `turnId + includeReply`, or `anchorTurnId` (`before`/`after`/`around`) with per-turn `attachments[]`/`artifacts[]` via `agentify_query_transcript`, and inspect live available models/efforts/surfaces/tools via `agentify_provider_options` (ADR 0021). The run record's `outputManifest.transcript` carries the lifecycle — `pending` at finalize, `ready` only when the committed snapshot verifiably contains the run's answer turn (`meta.providerMessageId`), `failed` with an explicit reason, or `not_applicable` (with no reason when it is set at finalize, as for an image or degraded run, which is never published) otherwise; stranded pendings reconcile at startup. The snapshot is a local JSON file (`~/.agentify-desktop/transcript-library/blobs/snapshot/…`) — agents read/grep it directly; Wait and get results carry `transcript=` for a ready snapshot. They include `turn=` only for an ID saved with the answer. A page poll can identify a draft. Its shape is `.turns[]`, each `{ role: "user"|"assistant", text, identity: { providerMessageId }, turnId, ordinal, attachments, artifacts }`, with per-turn file state at `.observation.filesStateByTurn[turnId]` in the snapshot JSON (and projected onto `turns[]` by `agentify_query_transcript`); the answer turn is `jq -r --arg id "$TURN" '.turns[] | select(.identity.providerMessageId == $id) | .text' "$TRANSCRIPT"`, and a phrase check on a user turn is `jq -r '.turns[] | select(.role == "user") | .text' "$TRANSCRIPT" | grep -F '<phrase>'` (user turns keep their line breaks, so grep returns the matching line). Blocking paths grace-wait ≤2s; a `pending` after that settles in the record shortly.

For a phrase without a URL, use `agentify_query_transcript({ scope: "saved", search })` to search the default ChatGPT account's local history. For another account pass the exact `provider` and `profileScopeId`. Check `coverage.missing` and `coverage.unavailable`. Continue from a hit with `{ identity: hit.conversation, snapshot: hit.snapshot, turnId: hit.turnId, textStart: hit.textStart, previewChars: 1200 }`.

To find a specific run, use `agentify_list_runs({ search })` for a prompt or `agentify_list_runs({ answerSearch })` for words from a reply. Add a known key to narrow either search. Check coverage before inferring absence. For the exact saved Markdown from a successful query or research run, use `agentify_get_run({ runId, answerOnly: true })`. It checks the file against the receipt and returns up to 384 UTF-16 units by default.

If a caller has a URL and needs one detail, use `agentify_query_transcript({ chatUrl, search, roles })`. Search uses complete history. A turn may have several passages. Use its `turnId`, `textStart` and `previewChars` to read a range, pinning `snapshot` when available. Use `refresh: "never"` for saved snapshots only. For a full export use `agentify_read_conversation` with a small `maxChars`.

When the run ID is known, search one verified answer with `agentify_get_run({ runId, answerOnly: { search } })`. The same option on `agentify_wait_run` searches after success. Inside `answerOnly`, add `occurrence: "last"` for a correction or `flexibleWhitespace: true` for copied prose. A verified `answerMatch: null` is a miss. A missing field or a file error leaves the answer unknown. Use `answerOnly: true` for a range.

To quote a saved prompt, use `agentify_list_runs({ search, requestMatch: true })`. Check the row’s `requestMatch.origin` for an older preview. For a correction, repeat the search with `requestMatch: { runId, occurrence: "last" }` or a one-based occurrence number. Use `matchStart: hit.nextMatchStart` in place of `occurrence` to follow the next hit. Omit the list cursor for one run. Avoid reading replay data just to see the request.

When copying prose between a chat and a saved answer, set `flexibleWhitespace: true` on `agentify_query_transcript` or `agentify_list_runs` to tolerate changed spacing and line breaks. Keep literal spacing for code and tables. Reuse the same option with a cursor. A flexible hit gives original UTF-16 offsets from `matchStart` up to `matchEnd` exclusive. If `matchTruncated` is true, read more from `matchStart` before quoting the phrase.

For a new message in a confirmed run’s chat, use `agentify_query({ prompt: { text, replyToRunId: runId } })` with no other destination. Keep the selectors inside the MCP prompt object so older servers reject the request. Use `prompt.contextSelections` for line ranges, Markdown sections or tracked file diffs. Whole files for upload go in `attachments`. A retry repeats a saved request. Use the new run ID to await a follow-up.

## Tool usage counter

Every authenticated HTTP response is counted per route (calls, errors, cumulative response bytes) and persisted to `<stateDir>/tool-usage.json`. `/health`, OPTIONS, 401/403, and `/usage` itself are excluded. Read it without transcripts:

```bash
TOKEN=$(cat ~/.agentify-desktop/token.txt)
PORT=$(python3 -c "import json;print(json.load(open('$HOME/.agentify-desktop/state.json'))['port'])")
curl -s "http://127.0.0.1:$PORT/usage" -H "authorization: Bearer $TOKEN" | python3 -m json.tool
```

Counts start from the instance's first run on a build that has the counter (2026-09-15); they do not backfill history. Query/research output sizes additionally live in each run record under `~/.agentify-desktop/runs/`. `/usage` also returns `waitRequestKinds`, counts of `/runs/wait` requests by kind (`docs/token-cost-paths.md`, "Who polls `/runs/wait`"); it starts at its own `since` and does not sum to the route's count. It also returns `runFailures {explained, unregistered, notRecorded}`: failed runs (error, stopped, interrupted) by their failure record, computed from every run record when asked, so it is not stored and has no `since`. A non-zero `unregistered` means a failure code needs registering in `run-failure.mjs`. Pipe to `jq .counts` instead of `python3 -m json.tool` for the per-route table alone.

## Canonical gate (2026-09-18)

`npm test` is the fast local command — the full stub-based suite, minutes. It launches Electron only for the Transcript Library's visual proof, on a machine with a display. The check of record is the Tart CI run: every push to `main` fires `.github/workflows/ci.yml` on the household Linux VM (`[self-hosted, Linux, ARM64, tart]`, Node 24, `npm ci --ignore-scripts && npm test`, 30-min timeout). Jobs queue up to 24h while the laptop sleeps — a queued run is not a missing one.

`npm run test:mcp-defects` is not part of `npm test`. It plants more than 130 defects in copies of the connector, its start script and the shared server, one at a time, and expects the matching check to fail for the reason named beside it. Run it after a change to any of those files or to `tests/fixtures/mcp-connector/`. It takes 10 to 20 minutes.

**Verification contract:** a revision is verified only by a successful CI run for its exact SHA; missing, queued, canceled, or overdue evidence does not verify it. After pushing to `main`, work that depends on the push is not done until the run for that SHA is green (`gh run list -R pro-vi/desktop --branch main`, or the SHA-scoped `actions/runs?head_sha=` API) or the push is explicitly recorded as unresolved. `workflow_dispatch` is also armed — `gh workflow run ci.yml -R pro-vi/desktop --ref main` — and doubles as the diagnostic path when a push does not seem to fire (dispatch works even when push delivery does not, separating trigger delivery from runner pickup).

Optional local pre-push convenience (documented, never auto-installed): `npm test && git push`. The workflow has no `pull_request` trigger because this repo takes no PRs. What keeps a fork's code off the shared household runner is the repo's Actions setting that requires approval for all external contributors (ADR 0012). Keep it on, and never approve a fork's run: approval is what starts it. `gh api repos/pro-vi/desktop/actions/permissions/fork-pr-contributor-approval --jq .approval_policy` must print `all_external_contributors`. The workflow also has no concurrency group on purpose (nothing to supersede without PRs; every SHA keeps its own run).

## Feature checklist

E2E map: docs/mcp-method-happy-paths.md

`docs/mcp-method-happy-paths.md` is the maintained list of every MCP method, its journey and pass condition, and its last verified status with evidence. Every row stays ✅: a change to a method's code path, or a ChatGPT page change that breaks one, re-runs that row's journey and updates its status column; a failing row is recorded as ❌ with the run, never dropped. The local rows run through `scripts/e2e-*.mjs` (no provider sends); the live rows need consent under "Live provider probes" below.

## Live provider probes

Probes against the real ChatGPT surface need explicit scoped consent from the user for that probe before anything is sent. Follow the exemplar skeleton under `docs/probes/` (respawn via `agentify_shutdown` → exercise one bounded behavior → verify against the run record → record under `docs/probes/YYYY-MM-DD-<name>.md` → close the tab). A reusable consent-gated probe runner is deferred in `BACKLOG.md` with a reopen trigger, not silently dropped.

`npm run check-modes` selects the ChatGPT modes, levels and models through the query's own code and sends nothing (`README.md`, "Check that every ChatGPT mode can be selected"). It changes the account's model and level while it runs and puts them back, so it needs the user's consent too, and exit code 3 means the setting may not be back. Run it when queries fail with a picker code, or after a change to `providers/chatgpt/picker.mjs` once the app has been reloaded on that change: it tests the code the app loaded.

## Ops gotchas

- Raw HTTP `/runs/wait` waits until the run's revision passes the body's `afterRevision`, the run ends, or `waitTimeoutMs` runs out (not `timeoutMs`; default 25 s, at most 30 s). Pass back the `run.revision` from the last response as `afterRevision`: without it, or with an older one, the call returns at once and a loop around it spins. Loop until the run is terminal, as `run-waiter.mjs` does.
- For long queries, use `fireAndForget` and call `agentify_wait_run({ runId, answerOnly: true })` once for a verified excerpt. Omit `answerOnly` for paths and the full status. If the client times out, resume the same ID or use `npm run wait-run -- <runId>`. A caller timeout leaves the run alone. If you need the rest of a long answer, request it with `agentify_get_run({ runId, answerOnly: true, textStart: end, maxOutputChars: 1_000_000 })`. Each read checks the entire file.
- An unused non-default tab closes after 15 minutes (`closeIdleTabs()` in `http/active-queries.mjs`), because a hidden tab keeps drawing at the display's refresh rate and costs GPU time until it is closed (ADR 0013). The key's conversation URL is persisted and the next `agentify_query` on that key reopens it (for Gemini or Kimi pass `model` too). `agentify_read_conversation` does not, so give it `chatUrl`; a stale `tabId` returns `tab_not_found`.
- Electron 39 deletes a site's IndexedDB in a profile that 45 has used; cookies and local storage survive (39.8.10, 45.8.2). Never start the app of a checkout that still has 39 installed on a state folder that 45 has used. Going back to 39 needs a copy of `electron-user-data` made before the move.
- `gh` in this fork resolves to the upstream `agentify-sh/desktop` by default; a bare `gh run watch <id>` 404s against it. Use `-R pro-vi/desktop` on every command, or `gh repo set-default pro-vi/desktop` once per clone (done on this machine; fresh clones are not).

## Chat location

- A `/share/...` URL is a source snapshot. Only the resulting validated `/c/...` URL becomes durable conversation affinity after the first successful reply.
