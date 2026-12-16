---
title: Agents learn why a run or a read failed, from a smaller status
objective: A failed run or read tells the agent the step, the reason and whether the prompt reached ChatGPT, and status stops being the largest thing agents read back.
type: feat
status: active
builder: same-session
date: 2026-12-15
origin: conversation
---

# Agents learn why a run or a read failed, from a smaller status

## Objective and background

Agents are this app's users: every run since 2026-10-01 (1364) came through
MCP. What their calls look like, read 2026-12-15 from 284 Claude Code
transcripts in four profiles (`~/.claude`, `~/.claude2`, `~/.claude3`,
`~/.claude-pro`): 3430 agentify tool calls in 271 sessions between
2026-05-18 and 2026-12-15. Only tool names, parameter names, a few enumerated
parameter values, result sizes, error flags and snake_case codes were
extracted. Codex (7 sessions) and Pi (15 files) were not analyzed.

This plan was reviewed by Codex (codex-cli 0.177.1, `gpt-6.3-astra`, session
`01a27944-62e8-7af1-8403-08e56e20a6e3`) on 2026-12-15, which rejected the
first version's wider scope. This version keeps what the evidence supports
and defers the rest with the evidence each deferred change still needs
(Deferred pending evidence).

- **Calls per work call.** 1397 calls did work (`query`, `image_gen`,
  `research`, `dot_talk`); 2033 did not (`wait_run` 520, `status` 270,
  `read_conversation` 215, `tab_close` 210, `get_run` 188, `read_page` 140,
  `dot_read` 139, `tabs` 88). That is 1.46 other calls per work call; it is
  not calls per original request, because a resend counts as new work and
  waits are necessary.
- **Where returned text goes.** Of 10.2 million characters of tool results,
  `agentify_status` returned 26%, `read_page` 16%, `wait_run` 14%, `get_run`
  9%, `list_runs` 7%. `status` results: median 2,354 characters, 90th
  percentile 31,698, largest 48,810. Over HTTP, `/status` averaged 118 KB per
  call (5132 calls since 2026-09-15). The main cause is `runtime.lastOutcomes`
  in `http-api.mjs`: keyed by tab id, written only in `setLastOutcome`,
  never pruned, so it keeps one full outcome (manifest, files, debug
  blocks) for every tab that finished a run since the app started. The
  Control Center reads only the newest outcome per tab (`control-center.js`
  891).
- **Failures without a reason.** Of 116 `wait_run` results the agent saw as
  errors, 69 carried no snake_case reason code: 29 said only "Prompt not
  sent", 25 only `status=error`. `outcomeFromError` writes the label "Prompt
  not sent" for four different codes (`prompt_focus_failed`,
  `prompt_staging_failed`, `send_not_triggered`, `composer_submit_disabled`).
  In December 24 run records carry only "Run failed".
- **A label that can cause a duplicate send.** The controller throws
  `send_not_triggered` after it has issued `requestSubmit`, a click or a key
  press (`chatgpt-controller.mjs` 6642–6652, 6679, 6878–6898), so whether
  ChatGPT received the prompt is unknown, yet the run is labelled "Prompt not
  sent" (`outcomeFromError`'s `send_not_triggered` branch). In the one-shot
  engine the same code means nothing was clicked (`oneshot-engine.mjs` 997,
  1002).
- **What agents do after a failure.** 183 of 238 failed `query`, `wait_run`
  or `image_gen` calls that the sequence analysis could order (250 failed in
  all) were followed by a new `query` or `image_gen` within three calls; that
  is a likely resend, not a proven one. Of those 183, 97 outcomes are
  unknown. Where known: after `prompt_staging_failed` 15 of 15 failed again
  at once, after `mode_intent_activation_failed` 15 of 17, after `tab_busy`
  10 of 11 succeeded, after `send_not_triggered` 10 of 14 succeeded. No
  automatic retry is planned: a retry after `send_not_triggered` can send the
  prompt twice.
- **Reads that fail.** `agentify_read_conversation` failed 96 of 215 times,
  15 of 20 in December. `LEGACY_REASON_BY_CAPTURE_REASON` in
  `transcript-contract.mjs` (57–69) folds `conversation_generation_active`,
  `conversation_message_text_unavailable`, `ambiguous_message_overlap` and
  `compatibility_drift` into `conversation_capture_invalid`. Correction found
  while building U2: since commit d44404d (2026-11-18) the result also carries
  the specific reason as `structuredCaptureReason`; the failures that showed
  only the folded code date from before it, and all 15 December failures
  carried both (counted from transcripts while building U2), with the folded
  one first. U2 therefore puts the specific reason first; it does not
  recover a lost one.
- **A wait endpoint called in a loop.** `/runs/wait` was called 3,639,412
  times in 91 days (11.2 GB returned). A call with no `afterRevision`, or a
  stale one, returns at once (`waitForRunTransition`'s early return), so a
  polling loop around it never pauses. The repo's own client,
  `run-waiter.mjs`, forwards `afterRevision` (95); with one waiter per run it
  would make roughly one call per revision or per quiet 25 seconds, and the
  1,519 query and research runs started from 2026-09-15 01:21 on (send runs
  cannot be waited on) hold 67,826 revisions. That estimate does not account
  for several waiters on one run, repeated first calls or reconnects, so it
  does not prove where the other calls came from. Before U4, this repo's
  `CLAUDE.md` told raw HTTP callers to "poll in a loop until the run is
  terminal", named `timeoutMs` (the route reads `waitTimeoutMs`) and did not
  mention `afterRevision`; U4 corrected it. The caller is not identified, and
  the route counter cannot identify it.
- **A retry that never wakes its waiters.** Before U5, `/query`'s detached
  path woke `/runs/wait` callers when its final write failed, and
  `retryRunAction`'s detached path, a copy of the same body, did not; nor did
  the detached `/research` path. U5 moved the wake into
  `markRunStatusUnconfirmed`, which all three call.

**Requirements**

- R1. Every run that ends without success carries a failure record — the step
  that failed, a registered reason code, and whether the prompt reached the
  provider, from evidence recorded per attempt — and every non-success
  `wait_run`, `get_run` and `query` result shows it on one line.
- R2. A failed conversation read states its specific reason in the error the
  agent sees.
- R3. `agentify_status` returns a short summary unless detail is asked for,
  and `/status` keeps outcomes only for open tabs.
- R4. Raw HTTP callers are told how to wait correctly, and the app counts
  `/runs/wait` requests by kind, so the polling caller can be found before the
  endpoint's behavior is changed.
- R5. A retried run wakes `/runs/wait` callers on the same terms as a first
  run.
- R6. The agentify skill describes the shipped behavior, checked against the
  deployed app and MCP versions.

## Naming Ledger

| Role / meaning | Existing repo term | Chosen name | Owner / placement | Status | Second consumer / reason | GR6 sibling disposition |
|---|---|---|---|---|---|---|
| Why a run ended without success: step, reason, what the provider received | `failureStage` (free string from `error.data.stage`), `label`, `detail` | `failure` with `step`, `code`, `submission` | written by the run's finalize from the attempt's evidence; parsed by `run-store.mjs`; rendered by `mcp-server.mjs` | new; `failureStage` stays beside it as the finer one-shot and mode-pin stage | MCP text, Control Center, `run-waiter.mjs` | none |
| The closed list of steps a run passes through | live `phase` values, `before/at/after_send` stages | `RUN_STEPS`: `admission`, `navigate`, `mode`, `send`, `wait`, `capture`, `finalize` | `run-failure.mjs` | new | controller, one-shot engine, `http-api.mjs` | `phase` keeps its live meaning |
| Reason code → step and label | `outcomeFromError` if-chain, `mapErrorToHttp`, `ONESHOT_ERRORS`, `DOT_HTTP_ERROR_STATUS` | `RUN_FAILURE_CODES`, `parseRunFailure()` | `run-failure.mjs` | new | `outcomeFromError`, `mapErrorToHttp`, `ONESHOT_ERRORS` derive from it | `DOT_HTTP_ERROR_STATUS` joins it |
| Whether the provider received the prompt in one attempt | `DOT_SUBMISSION_STATES` `not-submitted` / `unknown` / `submitted` (`chatgpt-recipient.mjs` 5) | `submission` | recorded per attempt at the send gesture, durably, before the gesture | reuse | controller send, one-shot engine send | `promptDelivery.complete` stays separate: it judges a delivered prompt's completeness (ADR 0014) |
| Counts of `/runs/wait` requests by what they asked and how they ended | none | `waitRequestKinds` | `tool-usage.json`, written by the usage counter | new | the polling investigation; the decision on the endpoint | none |

## Architecture Decision

**Approach:** Make each answer self-explaining and stop the largest measured
waste, without changing what agents can call. One module, `run-failure.mjs`,
owns the step list and the code registry; the registry gives a code its step
and label only. Whether the prompt reached the provider is evidence about one
attempt, recorded durably at the send gesture, never looked up from a code.
Reads return the reason the capture found. Status returns a summary by
default and stops keeping outcomes for closed tabs. `/runs/wait` keeps its
behavior; the docs are corrected and the app counts request kinds, and a
change to the endpoint waits for those counts.

**Rejected alternative: retry inside the server when a send fails.** For the
two largest failure classes, resends mostly failed again (15 of 15, 15 of
17), and a retry after an unacknowledged send gesture can send the prompt
twice. Reporting the submission state lets the agent decide.

**Trade-offs:** Agents keep passing `maxOutputChars` and keep their tab
housekeeping until the deferred changes have their evidence.

**Approval criteria:** that the submission state is recorded per attempt and
durably before the gesture, and recovered as `unknown` when evidence is
missing; that the endpoint change waits for counts; that the four deferred
changes stay deferred.

**Probed:** none. The numbers above are readings of transcripts, run records
and the route counter.

## Contracts

### C1. The run failure record

Owner: `run-failure.mjs`, imported by both processes (the app and the MCP
server), as `run-waiter.mjs` imports `run-lifecycle.mjs` today.

- `failure = { step, code, submission }`. `step` is one of `RUN_STEPS`.
  `code` is a key of `RUN_FAILURE_CODES`, or `unregistered_failure` with the
  original code kept in `detail`. `submission` is `not-submitted`, `unknown`
  or `submitted`.
- **Registry.** A code maps to a step and a label. It does not decide
  `submission`: `send_not_triggered` means "nothing clicked" in the engine
  and "gesture issued, not acknowledged" in the controller, and only the
  attempt's evidence can tell them apart. A label may say "Prompt not sent"
  only when `submission` is `not-submitted`.
- **Submission evidence, per attempt.** Before the code that sends issues any
  gesture, the attempt's record is written durably with `submission:
  unknown`; if that write fails, no gesture is issued. After the provider's
  acknowledgement (the signals the send step already waits for), the record
  becomes `submitted`; that write is not awaited, and if it fails it is
  ignored, so a restart before finalize then recovers `unknown`. A failure
  before the durable write leaves `not-submitted`. Stronger evidence is never
  overwritten by weaker evidence through stop, exception or finalize. A run
  recovered after a restart takes the attempt's recorded value, and `unknown`
  from a record written before the field existed. Checked at contact (2026-12-15): `/query` and `/send` call
  `setActiveQuery` before `createRunRecord`, so that first durable patch fails
  with `run_not_found` and `durableRunPatchFromActive` swallows it. It loses
  nothing: `createRunRecord` writes every field the patch carried, and no send
  step starts before it resolves. The pre-gesture write must therefore be an
  awaited patch in the send step, never one issued through `setActiveQuery`.
- **Step.** Stamped by the code that runs the step (the controller's and the
  engine's step calls); `http-api.mjs` stamps only the finalize codes it
  throws itself (completion evidence, receipts, a mode downgrade found after
  the answer). A run interrupted by a restart takes the step from its last
  live `phase` before that phase is overwritten.
- **Which results carry it.** A terminal run with status `error`, `stopped`
  or `interrupted`. Not a wait timeout, not a running run, and not a request
  refused before a run existed (those keep their HTTP error body).
- **Mixed versions.** New writers must write `failure` on those runs (the run
  store's `finalize` refuses a failed status without it, and a `failure` on
  any other status). Readers accept its absence
  (records written before this change; an MCP server newer than the running
  app) and say the reason is not recorded, rather than inventing one.
  Existing error-code text stays in results, because outside scripts match on
  it (an image-batch script matches `image_tool_not_confirmed`,
  `image_tool_not_found` and `image_not_generated`).
- **Rendering.** `runStatusText` prints `failure=<step>/<code>
  submission=<state>` above `label=`, the way the prompt-delivery notice is
  placed. Exit codes in `RUN_EXIT_CODE_BY_STATUS` do not change.
- **Measurement.** `unregistered_failure` is counted separately; it is not an
  explained failure.

What the record tells the agent:

| `submission` | Recorded when | Can a resend duplicate the prompt? | Named test |
|---|---|---|---|
| `not-submitted` | the attempt failed before its durable pre-gesture write, or a restart found that write not yet made | no | "a failure before any send gesture records not-submitted"; "a run cut off before any send gesture recovers not-submitted" |
| `unknown` | a gesture may have been issued and no acknowledgement was seen, or a restart found the pre-gesture write and no saved acknowledgement, or a record written before the field existed | yes | "controller send_not_triggered after a gesture records unknown"; "a restart after the pre-gesture write recovers unknown" |
| `submitted` | the acknowledgement was seen | yes | "a mode downgrade found at finalize records submitted" |

Invariant for new writes: `failure` is present iff `status` is `error`,
`stopped` or `interrupted`.

### C2. The status summary

`agentify_status` returns, by default: whether the app is ready or blocked,
the tab count and limit, the target tab's URL and state when `key` or `tabId`
is given, and the ids of running runs. `detail: true` returns today's full
payload. On the HTTP side `runtime.lastOutcomes` holds entries only for open
tabs, the newest per tab; an outcome that finalizes after its tab closed is
not inserted.

### C3. Counting wait requests

The usage counter adds `waitRequestKinds` to `tool-usage.json`: one count per
key `<asked>/<ended>/<runState>`, where asked is how `afterRevision` compared
with the run's revision (missing, zero, below, current), ended is how the
request ended (the run was already terminal, at once, on a change, at the
timeout, closed by the client, or `error` when the run's final status could
not be saved), and runState is `fresh` or `quiet` (the run last changed under
or over 10 minutes before the request) or `ended` for a terminal run; plus the
largest number of waiters seen on one run, and `since`. Keys come from closed
lists, so no run id, key or request content is stored. The endpoint's
behavior does not change.

## Implementation Units

### U1. The failure record

- **Goal:** C1.
- **Requirements:** R1
- **Dependencies:** None
- **Files:** Create `run-failure.mjs`, `tests/run-failure.test.mjs`; Modify
  `chatgpt-controller.mjs` (step wrappers in `query()`, `research()`,
  `send()`; the durable pre-gesture record and acknowledgement in the send
  step), `oneshot-engine.mjs` (`ONESHOT_ERRORS` derives from the registry;
  the same submission evidence at its send), `http-api.mjs` (record-creation
  order, `outcomeFromError`, `mapErrorToHttp`, finalize, restart
  finalization), `run-store.mjs`, `run-lifecycle.mjs`, `mcp-server.mjs`
  (`runStatusText`), `chatgpt-recipient.mjs`; Test `tests/http-api.test.mjs`,
  `tests/chatgpt-controller.test.mjs`, `tests/oneshot-engine.test.mjs`,
  `tests/run-store.test.mjs`.
- **Approach:** The record-creation order needs no change (see C1). First
  commit: a run whose prompt timed out while blocked finishes as `error`
  with its blocked kind; before, `outcomeFromError` gave it `status:
  'blocked'`, which `finalize` refuses, so the run stayed live until a
  restart marked it `interrupted` and a blocking caller got
  `finalize_requires_terminal_status` in place of the 408 (done 2026-12-15).
  When the registry replaces `outcomeFromError`'s branches, the tab outcome
  for this code stays `blocked`; the finalize step maps any non-final status
  to `error`. Then the registry, built from the codes the two producers
  throw (36 distinct literal codes in the controller, 34 in the engine, plus
  the finalize and admission codes `http-api.mjs` throws), and
  `outcomeFromError` as a lookup.
- **Test scenarios:** the named tests in C1, plus: *Error path:* a stop
  request arriving between the gesture and the acknowledgement keeps
  `unknown`. *Error path:* the pre-gesture write fails → no gesture is
  issued. *Edge:* every registered code maps to exactly one step. *Error
  path:* an unknown page error code → `unregistered_failure`, original in
  `detail`. *Edge:* a record loaded with an unknown step reads as
  `unregistered_failure`, no throw. *Integration:* an old record with no
  `failure` renders "reason not recorded". *Error path (done 2026-12-15):* a blocked prompt timeout finishes an `error` run that keeps `blockedKind`, and a blocking caller gets the 408. *Edge:* the controller's and the engine's
  delivery comparisons agree on letter case (`letterCore` lowercases in the
  engine, 173–175, not in the controller, 95–97).
- **Verification:** A run written after this change never ends `error`
  without a `failure`; "Prompt not sent" appears only with
  `submission=not-submitted`.
- **Checkpoint:** auto — `npm test`; the registry test fails when a literal
  code thrown by either producer is missing from the registry (it reads both
  files).
- **Built (2026-12-15).** The run record holds the attempt's evidence as
  `submission` (the `DOT_SUBMISSION_STATES` names), created at
  `not-submitted`; the store never lowers it, and a record without it was
  written before it existed. `query()`, `research()` and `send()` in the
  controller and the engine's `query()` take a `recordSubmission` callback
  beside `onProgress`; before each gesture that can send they await
  `recordSendGesture`, which saves `unknown` once per attempt through it and,
  if the write fails, throws `submission_not_recorded` (step `send`,
  submission `not-submitted`) with no gesture made, and a stop requested
  during the write is honored before the gesture. On the acknowledgement
  they call `recordSendAcknowledged`, which issues the `submitted` write
  without awaiting it and ignores its failure: the in-memory `submitted`
  reaches finalize. `http-api.mjs` passes a `runStore.patch` that refuses a
  finished run at all four call sites. `runFailureForError` is the one place
  that takes the stronger of the in-memory and recorded evidence
  (`savedRunSubmission`, which reads a Dot run's checkpoint too); a restart
  takes the recorded value, and `unknown` from a record without it. Dot
  keeps `dotSubmission`, saved by `recordDotSubmission` before its submit,
  and has no `submission` field. The registry supplies a code's step and
  label only; `DOT_HTTP_ERROR_STATUS` is unchanged, and `mapErrorToHttp`
  gains only `submission_not_recorded` (500). `failureStage` is kept beside
  `failure`. A blocking `/query`, retry or `/send` error body carries `runId`
  and `failure` once its run exists, and `agentify_query` prints them under
  the error code.

### U2. Conversation reads say why they failed

- **Goal:** R2.
- **Requirements:** R2
- **Dependencies:** None
- **Files:** Modify `mcp-server.mjs` (`conversationReadText`, the
  `agentify_read_conversation` handler and description). The read route in
  `http-api.mjs` already passes `structuredCaptureReason` (since d44404d), so
  it is not modified. Test the read tests in
  `tests/mcp-tool-profile-integration.test.mjs` and the exhaustive projection
  test in `tests/transcript-contract.test.mjs`.
- **Approach:** The error text leads with `structuredCaptureReason`. One map
  from that reason to advice feeds both the line after it and a `next` field
  in `structuredContent` (Codex shows the model only `structuredContent`):
  `conversation_generation_active` says to wait for the reply to finish and
  read again, `conversation_leading_turn_missing` says a second read returns
  the same capture and to recover the conversation from the export. That
  advice moves out of the tool description, which also drops the paragraph
  that explains the fold. Stored transcripts keep their folded
  `captureReason`, so they read as before.
- **Test scenarios:** *Error path:* `conversation_generation_active` → the
  first line is that code, the second its advice, and `next` holds it.
  *Error path:* `conversation_leading_turn_missing` → the same, with the
  export advice. *Error path:* `ambiguous_message_overlap` → the first line
  is that code, with no advice line and no `next`. *Unchanged:* a stored
  transcript's `captureReason` reads as before.
- **Verification:** A failed read never shows only
  `conversation_capture_invalid`.
- **Checkpoint:** auto — the new read tests.

### U3. A short status, and outcomes only for open tabs

- **Goal:** C2.
- **Requirements:** R3
- **Dependencies:** None
- **Files:** Modify `mcp-server.mjs` (`agentify_status`), `http-api.mjs`
  (`setLastOutcome`, the runtime snapshot, `/status` with `detail`); Test
  `tests/http-api.test.mjs`, the MCP status test.
- **Approach:** Prune on tab close, refuse insertion for a closed tab, build
  the summary in the MCP tool.
- **Test scenarios:** *Happy path:* status with no arguments and 12 open
  tabs → under 2,000 characters. *Edge:* `detail: true` → today's fields.
  *Edge:* a tab closes → its outcome leaves `lastOutcomes`. *Race:* a query
  finalizes after its tab closed → no outcome is inserted.
- **Verification:** `/status` no longer grows with tabs closed since start.
- **Checkpoint:** auto — those tests.

### U4. Correct wait instructions, and count wait requests

- **Goal:** C3 and correct `CLAUDE.md`.
- **Requirements:** R4
- **Dependencies:** None
- **Files:** Modify `http-api.mjs` (the usage counter, the `/runs/wait`
  route), `CLAUDE.md` ("Ops gotchas": `waitTimeoutMs`, forwarding
  `afterRevision`), `docs/token-cost-paths.md` (a section for the polling
  investigation); Test `tests/http-api.test.mjs`.
- **Approach:** Classify each request at entry and at its end; increment
  counters only.
- **Test scenarios:** *Happy path:* a request with no `afterRevision` on a
  running run → counted as missing, ended at once. *Edge:* a request with the
  current revision → current, ended on a change or at the timeout. *Edge:*
  the client closes the request → counted as closed. *Edge:* a live run
  unchanged for over 10 minutes → quiet. *Error path:* the run's final write
  fails while a request waits → error. *Privacy:* every stored key is one the
  closed lists define. *Edge:* two counted requests within 10 seconds of a
  write → no second write until the gap ends or a flush.
- **Verification:** After a day of normal use, the counters show which kind
  of request makes up most calls.
- **Checkpoint:** auto — those tests.

### U5. A retried run wakes its waiters

- **Goal:** R5.
- **Requirements:** R5
- **Dependencies:** None
- **Files:** Modify `http-api.mjs` (a new `markRunStatusUnconfirmed`, called
  after the last failed terminal write by the detached paths of `/query`,
  `retryRunAction` and `/research`); Test `tests/http-api.test.mjs`.
- **Approach:** Move `/query`'s wake into one helper and call it from each
  detached owner, not from the finalize step: only the owner knows its last
  attempt failed, and the Dot path must still rethrow with its run id. This
  is the behavior change plan `2026-12-15-002` U9 must not make inside a
  move. Request-level finalize failures stay as they are (BACKLOG
  `request-finalize-unconfirmed`).
- **Test scenarios:** *Error path:* a retried run whose final write fails
  while a `/runs/wait` caller waits → the waiter returns
  `run_status_unconfirmed`, as for a first run.
- **Verification:** The two detached paths behave the same.
- **Checkpoint:** auto — the new test.

### U6. The agentify skill

- **Goal:** R6.
- **Requirements:** R6
- **Dependencies:** U1–U5 live
- **Files:** `bootstrap/skills/shared/agentify/SKILL.md`, through an inbox
  note to bootstrap (another repository, with its own release-note rule).
- **Approach:** The note asks for: the `failure=` line and what each
  `submission` value means for a resend; the specific read reasons; the short
  status and `detail: true`; correct HTTP waiting. It also notes that the
  skill names `tabs`, `tab_close`, `show`, `navigate` and
  `import_chatgpt_export`, none of which is in `core`, which the main Claude
  account, Codex and Pi load.
- **Test scenarios:** Test expectation: none — instruction text.
- **Verification:** The bootstrap commit has landed, and every tool,
  parameter and result field it names exists in the deployed app and MCP
  server.
- **Checkpoint:** auto — a grep of the skill's `agentify_*` names and
  parameters against the deployed MCP server's tool list.

## Deferred pending evidence

Each gets a `BACKLOG.md` entry in U1's commit, with the evidence that would
reopen it:

- **The answer in the wait result by default (60,000 characters instead of
  2,000).** Only 30 of 520 calls omitted a size, so the change directly
  affects 5.8% of calls, and could add up to about 1.74 million characters
  for callers who wanted a preview. Reopen with: saved answer lengths,
  truncation rates at the current default, and same-run reads after a wait.
- **Closing an idle tab at the tab limit.** `max_tabs_reached` appeared once
  in the transcripts; the 210 `tab_close` calls follow the skill's
  instruction, not failures, and why one session closed 93 is unknown. An
  eviction also needs one reservation shared by tab admission, operations and
  closing, or a read can race the close. Until then, U6's note asks the skill
  to stop pre-closing tabs, and the `max_tabs_reached` error should name the
  idle tabs.
- **`core` as the default tool list.** Claude Code lists MCP tools as
  deferred names until an agent loads one (seen in this session), so the
  full list there costs names, not schemas; Codex and Pi already load `core`.
  A tool with no recorded call can still have a consumer (`harden` names
  `recheck_run_mode`, called zero times). Reopen with: the measured cost of
  the full list per client, and a trial on one account.
- **Retiring bundles.** No MCP call, no HTTP call since 2026-09-15, no
  Control Center entry, and no `bundles.json` in `~/.agentify-desktop`. It is
  a separate owner decision from the tool list.
- **Changing `/runs/wait` when `afterRevision` is missing.** A client that
  omits it to get an immediate snapshot would start to block, and a client
  sending a stale value would be unaffected. Reopen with U4's counts.

## Scope Boundaries

- No automatic retry of failed sends.
- No change to what agents can call, to `/runs/wait` behavior, to run exit
  codes, or to stored transcripts' `captureReason`.
- The code split is plan `2026-12-15-002`; this plan changes behavior and
  that one does not.

### Deferred to Follow-Up Work

- Gemini's December failures (49 of 88 runs on the second instance) are not
  broken down.
- Codex and Pi transcripts were not analyzed.

## System-Wide Impact

- **Interaction graph:** MCP server text builders, `run-waiter.mjs`, the
  Control Center's run list and outcome view, `wait-run.mjs`.
- **Error propagation:** a provider error → step stamped where it ran,
  submission from the attempt's durable record → registry lookup for the
  label → persisted `failure` → MCP line.
- **API surface parity:** the HTTP sync `/query` error body carries the same
  `failure` as the run record.
- **Unchanged invariants:** run statuses and exit codes; `/runs/wait`
  behavior, except that retried and research runs whose final write fails
  now follow a first run's `run_status_unconfirmed` path (U5); transcript
  files; the tool list.

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| A thrown code is missing from the registry and shows as `unregistered_failure` | The registry test reads both producers' literal codes; `unregistered_failure` is counted separately |
| The durable pre-gesture write adds latency to every send | One awaited patch per attempt (`unknown`); the `submitted` patch is not awaited. Measured by a script, not by U1's tests: median 3.7 ms, 90th percentile 60 ms, max 301 ms over 80 run-record patches, at load average about 279 from other work on the machine (2026-12-15) |
| The step wrappers change error objects that tests match on | Wrappers add fields and keep `.message`; `npm test` is the check |
| An outside script matches error text | Codes stay in the text (C1, Mixed versions) |
| Another session repairs ChatGPT page code in the same files meanwhile | Units are small and land one per commit |
