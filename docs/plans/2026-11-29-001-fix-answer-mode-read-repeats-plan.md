---
title: A finished ChatGPT query reads its answer's mode again before it reports "unverified"
objective: A caller that requires a verified mode gets it from the finished run, with no second tool call, whenever a repeat read can obtain it.
type: fix
status: completed
builder: cold
date: 2026-11-29
origin: conversation
---

# A finished ChatGPT query reads its answer's mode again before it reports "unverified"

## Objective and background

After a ChatGPT answer completes, the controller reads which model wrote it. It reloads the conversation page and reads the page's own `/backend-api/conversations/<id>` response through the debugger (`readChatGptResponseMode` in `chatgpt-response-mode.mjs`, called through `readAnswerMode` in `chatgpt-controller.mjs`). At `965e479` the query completion path calls that read once. When the read fails, the run still finishes as `success`, with `modeVerification: "unverified"` and no `modeUsed`.

A caller that requires a mode checks `modeUsed` (README, "if that metadata cannot be read"), so such a run fails that caller whatever its label says. At that commit the only second read is `agentify_recheck_run_mode`, a tool the caller must know to call, listed only in the `operations` tool profile. A caller started with the `core` profile cannot reach it.

What the local run history shows, read 2026-11-29:

- Of 126 successful Pro queries finished since 2026-11-03, 122 recorded `observed` and 4 recorded `unverified`. One of the four carries a reason, `conversation_body_unreadable` (run `1705d3dd`, 2026-11-30 UTC): the page's response was seen and the debugger's body read threw.
- `BACKLOG.md`, "Some Pro answers' mode metadata read fails, cause unknown", records 4 of 166 for 2026-10-11 to 2026-11-02, and that a recheck on 2026-11-03 read `gpt-6-pro` for all four. It says no automatic retry was added "because nothing showed the failures were transient", and names its reopen trigger: one run with a recorded reason. Run `1705d3dd` is that run.
- The thrown error's text is discarded at three places, so no record says why a body read failed.

Not known: whether a read repeated seconds after a failure succeeds. The four rechecks happened days later. This plan builds the repeat and the record that answers the question.

**Requirements**

- R1. A finished ChatGPT query reports its answer's mode with no caller step whenever a repeat read obtains it.
- R2. When the mode cannot be read, the run says so once, as its final state, and records every failed read with its reason and the browser's error text.
- R3. Every existing reader of the mode fields keeps its behavior: a caller that requires a mode checks `modeUsed`; an observed mode that differs from the requested one still makes the run an `error` (`assertNoModeDowngrade`).
- R4. README, the method map and `BACKLOG.md` describe the new behavior, and the backlog entry carries a signal that shows whether repeating helps.

## Naming Ledger

| Role / meaning | Existing repo term | Chosen name | Owner / placement | Status | Second consumer / reason | GR6 sibling disposition |
|---|---|---|---|---|---|---|
| Every failed read of one answer's mode during a run, in order | none (`modeRecheck.completionReason` holds one reason) | `modeReadFailures` | returned by `readAnswerMode`; stamped by the mode-field builder in `http-api.mjs`; lives in `outputManifest` and `metadata.json` | new | `recheckRunModeAction` keeps it; the backlog signal reads it | `modeRecheck.completionReason` keeps its meaning: the last completion-time failure |
| Failure reasons after which another read is worth making | none | `RETRYABLE_MODE_READ_REASONS`, `isRetryableModeReadFailure` | `chatgpt-response-mode.mjs` | new | the loop in `readAnswerMode`; its table test | follows `DOT_PAGE_FAILURE_REASONS` in `chatgpt-dot-ui.mjs` |
| The one object of persisted mode fields derived from a usage result | local `modeFields` in `recheckRunModeAction` | `modeFieldsFromUsage` | `http-api.mjs`, beside `queryUsageForResult` | new (promotes the local term) | five call sites, listed in C3 | none |

`modeIntentProvenance.attempts` already exists and counts mode-picker clicks; the new field is named for failures so the two are not confused.

## Architecture Decision

**Approach:** `readAnswerMode` repeats the read, a fixed number of times, after the kinds of failure a repeat can cure, and returns every failure it met. Both of its callers, the query completion path and `recheckRunModeAction`, get the repeat from that one place.

**Rationale:** The read belongs to finishing a run, and one owner already serves both callers. The alternative, **the recheck tool in the `core` profile**, leaves the repeat with each caller: every caller must notice the flag, know the tool and call it, and since 2026-11-03 that step existed and no `core` caller could reach it. Decided by consistency with the existing owner (`readAnswerMode`) and by simplicity for consumers.

**Rejected for now:** **reading the mode from the answer's own response stream**, which would need no page reload. Reading the code cannot show whether a Pro answer's stream carries the model name; it needs a consented live probe. Recorded in `BACKLOG.md` by U4, with the signal that promotes it.

**Trade-offs:**

- A run whose mode cannot be read spends up to about 94 s on its mode reads (three reads of at most 30 s, two waits of 2 s), where it spent at most 30 s on one: about 64 s more, and a few seconds beyond that when the last read runs into its deadline.
- A run that today ends `success` with "mode unverified" can end as `error` when a repeat read shows a mode other than the requested one. That is the existing rule for an observed mismatch; more runs now reach it.
- The repeat is a bet until live runs record failures: nothing yet shows that a read seconds later succeeds.

**Approval criteria:** the reviewer agrees that the repeat lives in `readAnswerMode` and not in a caller; that three reads with a 2 s wait is the bound; that the reasons in C1 are the ones that repeat; and that bounded browser error text is stored in the run record.

**Probed:** none. The fork that reading cannot settle needs the live provider, which a planning probe may not touch.

**Evidence class:** every claim about the code below comes from reading it at commit `965e479`; nothing was executed. Unverified: that a read repeated seconds after a failure succeeds. The `modeReadFailures` recorded by live runs settle it.

## Contracts

### C1. The read loop (owner: `readAnswerMode`)

- It reads at most `MODE_READ_LIMIT` times (3) and waits 2 s before each repeat. The limit is a named constant; the wait is the constructor option `modeReadRetryDelayMs` (default 2000), so a test sets it to 0. The loop counts reads; it does not compare clock times, because the controller's table test fakes `Date.now`.
- It repeats only after a failure for which `isRetryableModeReadFailure(reason)` is true. Any other reason, known or unknown, ends the loop at once.
- `RETRYABLE_MODE_READ_REASONS`: `conversation_response_not_seen`, `conversation_body_timeout`, `conversation_body_unreadable`, `conversation_body_not_json`, `network_enable_failed`, `page_reload_failed`, `response_metadata_read_failed`, `debugger_unavailable`, `answer_message_not_found`, `answer_model_slug_missing`. The predicate also accepts `conversation_response_status_<n>` for `n` of 429 or 500 and above.
- It never repeats after `response_metadata_deadline`: that outcome quarantines the tab until the first read's browser commands settle, and a second read would collide with them.
- It does not repeat once a stop was requested for the running query.
- `answer_message_not_found` and `answer_model_slug_missing` repeat because the saved conversation can lag the answer; the backlog's rechecks found the metadata present later. `answer_metadata_invalid`, `answer_message_ambiguous`, `answer_message_not_assistant`, `conversation_url_unowned`, `answer_message_id_missing`, `response_metadata_unsupported` and `model_slug_unrecognized` do not repeat: another read returns the same thing.
- It returns what it returns today, plus `modeReadFailures`. It never rejects.

### C2. `modeReadFailures` (the persisted shape)

- An array, in read order, of `{ reason, detail }`, at most `MODE_READ_LIMIT` long. `reason` matches the pattern `parseResponseRecovery` already uses for reasons; the pattern is shared, not copied. `detail` is the thrown error's message cut to 200 printable ASCII characters, or `null`.
- The key is left out when no read failed, so records of clean runs keep today's shape.
- It is a diagnostic. Nothing may treat it as evidence of a mode, and `modeVerification` and `modeUsed` are derived exactly as today.
- `parseModeReadFailures` in `run-store.mjs`, beside `parseResponseRecovery`, is the one parser. It drops a malformed entry and cuts an over-long array. `queryUsageForResult` runs it on the controller's value, the one place the list enters a record. A recheck leaves the saved list as it is.
- Invariants: `modeUsed` set implies `modeVerification === "observed"` (holds today; the loop must not break it). When every read failed, `modeVerificationReason` equals the last entry's `reason`.

### C3. One list of persisted mode fields (owner: `modeFieldsFromUsage`)

`http-api.mjs` writes the mode fields out by hand in five places: the `metadata.json` object and the `outputManifest` object in `finalizeQueryOutputs`, the two `resultWithMeta` sites, and `modeFields` in `recheckRunModeAction`. `modeFieldsFromUsage` becomes the only place that lists them, and the five derive from it. A successful recheck keeps the completion's `modeReadFailures` and still clears `modeVerificationReason`.

### C4. The browser's error text

`detail` comes from the thrown error's `message` at the three places that drop it today: the `getResponseBody` catch and the bare catch around `Network.enable` and `Page.reload` in `readChatGptResponseMode`, and the catch in `readAnswerMode`. No other property of the error is stored. Where a backend's rejection carries no message, `detail` is `null`.

### What each read outcome does

| Read outcome | Query completion | `recheckRunModeAction` | A caller that requires a mode |
|---|---|---|---|
| Evidence maps to the requested mode | run `success`, `observed`, `modeUsed` set; earlier failures kept in `modeReadFailures`; test "transient then observed" | record moves `unverified` to `observed`, `modeRecheck` written, completion's failures kept; existing recheck tests | accepts the run |
| Evidence maps to another mode | run `error`, `mode_intent_activation_failed`, answer retained as today; existing downgrade test | `degradedFrom` recorded as today | rejects the run |
| Retryable failure, reads left | waits, reads again, emits `verifying_response_mode` again; nothing is written yet | same loop | sees a running run |
| Retryable failure, and a stop was requested for the query | no further read; run `success`, `unverified`, reason is the last failure; test "then a stop request" | does not arise: a finished run has no running query to stop | rejects the run |
| Retryable failure, no reads left | run `success`, `unverified`, reason is the last failure, three entries recorded, label "mode unverified"; test "limit honoured" | returns `changed: false` with the reason and writes nothing | rejects the run |
| `response_metadata_deadline` | one read, no repeat, `unverified` with that reason; the tab stays quarantined and a second exclusive call gets `tab_busy`; existing deadline test still passes | same, nothing written | rejects the run |
| A reason that does not repeat | one read, `unverified` with that reason; test "final reason stops at once" | `changed: false` | rejects the run |

Two states left out on purpose: the app shutting down during the loop ends the run as `interrupted` exactly as a shutdown during today's single read does; a second query on the same tab during the loop is refused by the controller mutex the completion path already holds.

## Implementation Units

### U1. The reader keeps the error text, and the repeat list exists

- **Goal:** a failed read says why in the browser's words, and one predicate says whether a reason repeats.
- **Requirements:** R2
- **Dependencies:** None
- **Files:**
  - Modify: `chatgpt-response-mode.mjs`, `chatgpt-controller.mjs` (the catch in `readAnswerMode` only)
  - Test: `tests/chatgpt-response-mode.test.mjs`
- **Approach:** the reader's refusals become `{ unavailable, detail }` at the catches named in C4; export `RETRYABLE_MODE_READ_REASONS` and `isRetryableModeReadFailure` per C1.
- **Patterns to follow:** `DOT_PAGE_FAILURE_REASONS` in `chatgpt-dot-ui.mjs` for the frozen list; the reader's existing comment "Each refusal returns { unavailable: <reason> }".
- **Test scenarios:**
  - *Error path:* `getResponseBody` rejects with a message → `conversation_body_unreadable` with that message as `detail`, cut at 200 characters.
  - *Error path:* `Page.reload` rejects → `page_reload_failed` with its `detail`.
  - *Edge case:* a rejection with no message → `detail: null`.
  - *Table:* every reason in C1's repeat list is retryable; every reason in C1's stop list, an unknown string, and `conversation_response_status_403` are not; `conversation_response_status_503` and `_429` are.
- **Verification:** the reader returns C4's `detail`, and the predicate matches C1 for every listed reason.
- **Proven through:** the fake `sendCommand` and `subscribe` the reader tests already inject.
- **Checkpoint:** auto — `node --test tests/chatgpt-response-mode.test.mjs`

### U2. `readAnswerMode` repeats the read

- **Goal:** a query whose first read fails for a retryable reason and whose second read succeeds finishes `observed`.
- **Requirements:** R1, R2, R3
- **Dependencies:** U1
- **Files:**
  - Modify: `chatgpt-controller.mjs` (`readAnswerMode`, the constructor's timeout options, the completion path's use of the result)
  - Test: `tests/chatgpt-controller.test.mjs`
- **Approach:** the loop of C1 inside `readAnswerMode`; the completion path puts `modeReadFailures` on `result.meta` and emits `verifying_response_mode` before each read.
- **Patterns to follow:** the counted loop with a wait in `setFileInputFiles` (`chrome-cdp-backend.mjs`); the `{ attempts }` return of the two-try loop in `oneshot-engine.mjs`.
- **Test scenarios:** extend the mode-read table test, whose fake `page.readResponseMode` gains a call counter.
  - *Happy path:* first read succeeds → one call, no `modeReadFailures` key.
  - *Happy path:* `conversation_body_unreadable`, then evidence → `observed`, `modeUsed` set, one recorded failure.
  - *Error path:* three retryable failures → `unverified`, reason of the third, three entries, exactly three calls.
  - *Edge case:* `model_slug_unrecognized` or `answer_metadata_invalid` first → one call.
  - *Edge case:* the stalled-command row → one call, `response_metadata_deadline`, and the existing `tab_busy` and `terminationCalls === 0` assertions hold.
  - *Edge case:* the reader throws → `response_metadata_read_failed` with `detail`, then repeats.
- **Verification:** the outcomes in the table under Contracts for the query-completion column.
- **Proven through:** the fake `page.readResponseMode` in the table test.
- **Runtime evidence:** `unverified — a live Pro query after an app reload; held, see Human inventory`
- **Checkpoint:** auto — `node --test tests/chatgpt-controller.test.mjs`

### U3. The failures reach the record, the metadata file and the caller

- **Goal:** `modeReadFailures` is in `outputManifest`, `metadata.json`, the `/query` result and `/runs/get`, and survives a recheck.
- **Requirements:** R2, R3
- **Dependencies:** U2
- **Files:**
  - Modify: `http-api.mjs` (`queryUsageForResult`, `finalizeQueryOutputs`, both `resultWithMeta` sites, `recheckRunModeAction`, new `modeFieldsFromUsage`), `run-store.mjs` (`parseModeReadFailures`)
  - Test: `tests/http-api.test.mjs`, `tests/run-store.test.mjs`
- **Approach:** C3 first, with no change in output; then add the one field to the builder and the parser of C2.
- **Patterns to follow:** `parseResponseRecovery` in `run-store.mjs`; the mode block of `finalizeQueryOutputs`.
- **Test scenarios:**
  - *Happy path:* a controller result carrying one failure and valid evidence → `observed` in the manifest and in `metadata.json`, with the one failure in both and in `result.meta`.
  - *Error path:* three failures, no evidence → `unverified`, `modeVerificationReason` equal to the third reason, label matching "mode unverified".
  - *Edge case:* no failures → neither file has the key; the existing exact comparisons pass unchanged.
  - *Edge case:* `parseModeReadFailures` given a non-array, an entry with a bad reason, and four entries → `null`, the entry dropped, three kept.
  - *Integration:* a recheck that reads a mode on a run whose record holds two failures → `observed`, `modeRecheck.completionReason` equal to the second reason, both failures still present.
- **Verification:** C2 and C3 hold at every site C3 lists.
- **Proven through:** the fake `controller.query` and the injected `controller.readAnswerMode` the HTTP tests already use.
- **Checkpoint:** auto — `node --test tests/http-api.test.mjs tests/run-store.test.mjs`

### U4. The records say what the code now does

- **Goal:** a reader of README, the method map or the backlog learns that a query repeats the read, what "unverified" now means, and what would reopen the design.
- **Requirements:** R4
- **Dependencies:** U3
- **Files:**
  - Modify: `README.md` (the two passages on unread metadata and on the recheck), `docs/mcp-method-happy-paths.md` (the query and recheck rows), `mcp-server.mjs` (the `agentify_recheck_run_mode` description: a finished run has already been read up to three times), `BACKLOG.md`
- **Approach:** in `BACKLOG.md`, rewrite the entry "Some Pro answers' mode metadata read fails, cause unknown" and add the two entries under Deferred below.
- **Test expectation:** none for the documents. If a test pins the recheck description's text, update that text in the same commit.
- **Verification:** the backlog entry states this signal and trigger. Signal: a run whose `outputManifest.modeReadFailures` is present. Reopen when ten such runs exist and fewer than five of them ended `observed`; the fix then is the stream read. Both are false today: no run has the field.
- **Proven through:** `none — documents; the method map's "last verified" evidence for the query row is held with the live check`
- **Checkpoint:** auto — `git grep -l modeReadFailures -- README.md BACKLOG.md docs/mcp-method-happy-paths.md` names all three files, then `npm test`

## Scope Boundaries

- The `core` tool profile is not changed. `agentify_recheck_run_mode` stays in `operations` for runs finished before this change and for runs that end `unverified` after three reads.
- The one-shot engine's own `unverified` (Gemini, Kimi) is a different check and is not touched.
- What a caller's own instructions say about rechecking is that caller's to change after this ships.

### Deferred to Follow-Up Work

U4 writes each of these into `BACKLOG.md`.

- **Read the answer's mode from its response stream, so no reload is needed.** Needs a consented live probe of a Pro answer. Promoted by the trigger in U4's Verification.
- **Mode-field cleanups found while planning:** `modeUsed` and `degradedFrom` are derived three times (the completion path, `queryUsageForResult`, `assertNoModeDowngrade`); `'unverified_after_recovery'` is written and then always overwritten; `recheckRunModeAction` does not refuse a one-shot run; a recheck neither returns nor records its own failed reads; `Network.enable` runs with default buffer sizes, which may be why a body read fails (a guess, not tested).
- **This fork is 23 commits behind its parent's `main`** (`d20e2e3`). A trial merge on 2026-11-29 conflicts in 13 files, among them `chatgpt-controller.mjs` and `mcp-server.mjs`. The parent has no answer-mode check, so this plan does not depend on the merge.

## System-Wide Impact

- **Interaction graph:** `readChatGptResponseMode` → page adapters (`ElectronPageAdapter.readResponseMode`, `ChromeCdpPageAdapter.readResponseMode`) → `readAnswerMode` → query completion and `recheckRunModeAction` → `queryUsageForResult` → `finalizeQueryOutputs` → run record, `metadata.json`, `/query`, `/runs/get`, `/runs/wait` → MCP tools. The control center shows only `label` and `phase`.
- **Error propagation:** a read failure never fails a run; it lengthens it. A blocking `/query` already ends in "fetch failed" with the run id when no headers arrive for 300 s; up to about 64 s more can push a long Pro answer over that line, and the caller then waits on the run id as today.

## Build Execution Contract

- **Closed decisions:** the Architecture Decision; C1 (the limit, the wait, the two lists, no repeat after a deadline); C2 (shape, key left out when empty, diagnostic only); C3; C4.
- **Builder autonomy:** where the two constants live and how the wait is injected; the wording of the documents; splitting U3 into two commits (builder first, field second).
- **Verify at contact:**
  - After an ordinary failed read the reader has unsubscribed, awaited its body reads and sent `Network.disable`, in both adapters → read `readChatGptResponseMode`'s `finally` and each adapter's `readResponseMode` → if one adapter leaves the debugger attached or a listener live, repeat only on the other and record the gap in `BACKLOG.md`.
  - The Electron debugger's rejection carries a `message` → read the adapter and its test → if not, `detail` is `null` there.
  - Whether the completion path can see a stop request between reads → read `query()` around the mode read → if it can, check it before each repeat and end the loop with the last reason; if it cannot, add nothing.
  - No test pins the `agentify_recheck_run_mode` description → search `tests/` for its text → if one does, update it with U4.
- **Stop conditions:** a second read after a retryable failure is refused with `tab_busy` in the controller table test; or carrying the field cannot be done without changing how `modeVerification` or `modeUsed` is derived.
- **Authority boundaries:** no prompt is sent to a live provider; `agentify_shutdown` is not called (it ends every client's in-flight runs); nothing is pushed. The local path for all three is the stub suite, `npm test`.
- **Expected gate map:** U1 → `tests/chatgpt-response-mode.test.mjs` green. U2 → also `tests/chatgpt-controller.test.mjs`. U3 → also `tests/http-api.test.mjs` and `tests/run-store.test.mjs`. U4 → `npm test` green. No temporary failure is permitted after any unit.
- **Human inventory:**
  - Live check, one Pro query after an app reload → consent → not granted by this plan → hold: the query row's "last verified" evidence in the method map stays as it is, with a note; U2's Runtime evidence stays `unverified`. Every unit builds without it.
  - Push to `main`, whose CI run is the check of record → consent → hold: the change is unverified by the repository's own contract until that run is green for its SHA.
  - The read limit of 3 and the wait of 2 s → calibration → picked; they protect "an unreadable mode costs a run at most about 94 s of reads"; 2 to 4 reads would not change the design.
  - The 200-character bound on `detail` → calibration → picked; it protects the record from holding a long or binary error body.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| A read seconds later fails the same way, so the repeat only adds delay | The recorded failures show it; the backlog trigger in U4 reopens the design for the stream read |
| Stored browser error text holds something private | Only the error's `message`, 200 printable characters, in files that already hold the conversation URL and the answer |
| More runs end as `error` on an observed mismatch | The existing rule, stated in Trade-offs; the answer is retained as today |
| The running app keeps old code after the change lands | The app reloads only on a restart; the live check and its restart are held for the owner |
