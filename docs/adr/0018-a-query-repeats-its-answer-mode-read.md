# ADR 0018: A Query Repeats Its Answer-Mode Read; Callers Do Not

- **Status:** Accepted
- **Date:** 2026-11-30
- **Deciders:** the 2026-11-30 build session, on the plan the maintainer chose to build
- **References:** `readAnswerMode` in `providers/chatgpt/wait.mjs`; `isRetryableModeReadFailure` in `chatgpt-response-mode.mjs` and `MODE_READ_LIMIT` in `run-recipient-contract.mjs`; `modeFieldsFromUsage` in `http/answer-mode.mjs`; `parseModeReadFailures` in `run-store.mjs`; plan `docs/plans/2026-11-29-001-fix-answer-mode-read-repeats-plan.md`; `BACKLOG.md`, "Some Pro answers' mode metadata read fails; the read now repeats, and whether that cures it is not yet known"

## Context

After a ChatGPT answer completes, Agentify reads which model wrote it by reloading the conversation and reading the page's own conversation response through the debugger. A query made that read once. When it failed, the run still finished as `success`, with `modeVerification: "unverified"` and no `modeUsed`: 4 of 166 Pro runs from 2026-10-11 to 2026-11-02, and 4 of 126 from 2026-11-03 to 2026-11-30.

A caller that requires a mode checks `modeUsed`, so it rejects such a run. The only second read was `agentify_recheck_run_mode`. A caller had to notice the flag, know the tool, and have it in its tool profile; the tool is in `operations`, and a caller started with `core` cannot call it.

## Decision

Reading the answer's mode is part of finishing a query. `readAnswerMode` repeats the read itself: up to `MODE_READ_LIMIT` reads, with a short wait before each repeat, after a failure another read may cure. It does not repeat after a read whose browser commands have not stopped by the deadline, after a stop request, or after a reason another read cannot change. Every failed read is saved in order in `modeReadFailures`, with the browser's error text.

`agentify_recheck_run_mode` stays in the `operations` profile. It serves runs that finished before this decision and runs that stay unverified after their reads. No caller is asked to recheck as a routine step.

## Rationale

The alternative was to move the recheck tool into the `core` profile. That leaves the repeat with each caller, and every caller that requires a mode would carry the same step. `readAnswerMode` already serves both the query and the recheck, so one loop there gives both the repeat.

## Consequences

- An answer whose mode cannot be read is reported about a minute later than before.
- A run that used to end "success, mode unverified" ends as an error when a repeat read names a mode other than the requested one, as an observed mismatch always has.
- Not yet shown: that a read made seconds after a failure succeeds. The rechecks that did succeed were made days later.

## Revisit Triggers

- Ten runs carry `outputManifest.modeReadFailures` and fewer than five of them ended `modeVerification: "observed"`. The repeat is then not curing the failure; read the mode from the answer's response stream instead (`BACKLOG.md`, "Read an answer's mode from its response stream, so no page reload is needed").
- ChatGPT stops loading a saved message's metadata through its conversation request when a conversation reloads.
