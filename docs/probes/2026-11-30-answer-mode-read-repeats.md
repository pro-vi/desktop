# Answer-mode read repeats: live check

A query now reads its answer's mode up to three times before it reports
`unverified` (ADR 0018). This record holds what was checked against the real
app and the real ChatGPT surface at `46f9974`, and what was not.

No read failed during these checks. They show that a normal query and a normal
recheck still work on the changed code. They do not show the repeat itself.

## Executed sources

The desktop app was restarted while idle: `/status` listed no active query and
no saved run record was unfinished. The new process started
2026-11-30T09:01:31Z from a clean checkout of `46f9974`, about 14 seconds after
the old one exited, under a new server id. The unpackaged application used
Electron 39.6.0; public stdio MCP used SDK 1.26.0. The ChatGPT web build was
not recorded.

The old process had started on `2d4b634`, so this restart was also the first
live load of `272e113`, which changed how the response wait counts the reply's
stop control.

## Checks

| Check | Result |
|---|---|
| `scripts/e2e-mcp-local-state.mjs`: isolated state, no provider | `verified`, 12 of 12 assertions, 51 methods listed, one Electron restart, owned state removed |
| `agentify_shutdown`, then `agentify_status`, on the idle app | the old process exited; the status call started a new server id |
| `agentify_recheck_run_mode` on one `unverified` run | `changed: true`, `gpt-6-pro`, `extended-pro`, both paths, after 4.2 s |
| The same recheck a second time | `changed: false`; both files byte-identical |
| One `agentify_query` with `modeIntent: "extended-pro"` | `success` after 363.8 s, `extended-pro` observed, receipt matches the saved bytes |

### Local script

The script had asserted 47 listed methods since 2026-08-30. The `full` profile
lists 51, so the script failed on its first assertion and exercised nothing. It
now compares the list with `ALL_MCP_TOOL_NAMES.length`.

### Recheck

Run `1705d3dd` finished at 2026-11-30T04:54:41Z with
`modeVerification: "unverified"` and
`modeVerificationReason: "conversation_body_unreadable"`. The recheck went
through a stdio MCP server with the `full` profile; it sends nothing.

- The run record and `metadata.json` then both held `modeUsed: "extended-pro"`,
  `modeVerification: "observed"`, a null `modeVerificationReason`, evidence with
  `modelSlug: "gpt-6-pro"`, and the same `modeRecheck`, whose `completionReason`
  is `conversation_body_unreadable`.
- `metadata.json` kept every field outside the mode fields, including its saved
  `modelUsed`. `modeRecheck` was added at the end. No `modeReadFailures` key
  appeared, because the run had recorded none.
- Outside the mode fields of `outputManifest`, the run record changed only in
  `label`, its top-level `modeUsed`, `revision` and `updatedAt`, and
  `responseDebug` gained a null `freshStopCount`, a field `272e113` added to
  the saved shape.

### Query

Run `8a7e66fe` was accepted asynchronously. One snapshot showed it `running` in
`navigating_to_project`; a four-minute wait returned `waitTimedOut` in
`waiting_for_response`; the next wait returned `success`. The prompt was a
general question about the DevTools Protocol, with no attachment.

- The mode selection was confirmed before Send, and the evidence names
  `gpt-6-pro` for the run's own answer message.
- `outputManifest` and `metadata.json` agree on every mode field. Neither has a
  `modeReadFailures` key, so no read failed.
- Both have the same key set as a Pro run that finished on the previous build
  at 07:45:28Z. `modelUsed` now comes before `modeUsed` in both, a change of
  key order only.
- The receipt's `responseSha256` equals the SHA-256 of the saved
  `assistant_response.md` (3,074 bytes). Prompt delivery was complete and the
  transcript reached `ready`.
- 5.2 s passed between the answer's capture and the end of the run, the span
  that holds the mode read.

## What this does not show

- The repeat, a saved `modeReadFailures` list, and whether a read made seconds
  after a failure succeeds. No failure could be staged: the reader accepts only
  the page's own `chatgpt.com` conversation response, and the repo has no
  fixture provider that serves one. Stub tests cover the repeat
  (`tests/chatgpt-controller.test.mjs`, "response mode comes from its message
  metadata rather than the next prompt setting") and the saved list
  (`tests/http-api.test.mjs`, "response verification controls downgrade errors
  and saved-answer notices"). The first real failure on this build records its
  reads, and `BACKLOG.md` says what count of them reopens the design.
- The LIVE-QUERY journey. It asks for three Pro runs; this was one.

## Another caller's run on this build

A second Pro query, from another MCP caller, started on this build at
09:09:32Z. Run `3158852f` ended `error` at 10:09:52Z, at the hard deadline,
labelled "Response reconciliation timed out". Its record shows a visible stop
control and no assistant node at that moment, and recovery reports
`compatibility_drift`. A read-only capture of the run's conversation about 16
minutes later held a complete assistant turn. When ChatGPT finished that answer
is not known.

The phase that failed, the wait for the response, comes before the mode read,
and the repeat does not touch it. The same label, with the same recovery reason
and no assistant node, ended run `cf3ec629` on 2026-11-03 and run `41393b43` on
2026-09-17, both on earlier builds. Whether `272e113` or the restart played a
part was not established. `BACKLOG.md` holds the entry, "A Pro run ends at the
hard deadline while its conversation holds the answer".

## Cleanup

The two tabs these checks opened, and the one the read-only capture opened,
were closed. No other tab was touched.
