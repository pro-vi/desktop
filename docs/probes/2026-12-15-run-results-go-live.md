# Run Results Go-Live

- **Date:** 2026-12-15, 18:36 to 18:45 PST
- **Status:** Passed. Every changed MCP method returned what its stub tests promise, through a fresh copy of the checkout's MCP server against the restarted app.
- **Build:** `1b52849`, clean checkout, CI run 49689765318 green. Both app instances were restarted onto it while idle (`/status` `runtime.activeQueries` empty and no `running` run in `/runs/list`): the ChatGPT instance (`~/.agentify-desktop`) started 02:36:19Z, the Gemini instance (`~/.agentify-gemini`) 02:37:18Z. The Gemini instance only answered a status call; nothing was sent to Gemini.
- **Surface:** ChatGPT web UI in the authenticated Electron session, owned key `probe-2026-12-15`, Instant mode. The tab was closed afterwards.
- **Consent:** the owner approved one small live ChatGPT query per changed MCP method after each change lands (2026-12-15).

## Question

Do the changes made on 2026-12-15 behave on the live page as their stub tests say: the short status, the cancelled wait, the send evidence saved in the run record, the retry, the read, and the failure line on a run that did not succeed?

## Results

| Method | Call | Result |
|---|---|---|
| `agentify_status` | no arguments | 142 characters: `state=ready tabs=1 maxTabs=50 compatibility=drift`, the tab's id, key and URL, `running=none` |
| `agentify_status` | `detail: true` | the full payload, 3,086 characters |
| `agentify_query` | "Reply with exactly one word: ok", `fireAndForget` | run `50dfae85`; the record read `submission: submitted` while the run was still `running` |
| `agentify_wait_run` | cancelled by the caller after 1.5 s | the call threw `AbortError`, and `/usage` counted one `/runs/wait` request as `current/closed/fresh` |
| `agentify_wait_run` | run `50dfae85` | `status=success`, answer `ok`, saved response file, `completionReceipt` in the record |
| `agentify_get_run` | run `50dfae85` | the same status with `transcript=` and `turn=` lines |
| `agentify_read_conversation` | key `probe-2026-12-15` | `complete=true`, 50 characters, the prompt and `ok`, a transcript path |
| `agentify_retry_run` | run `50dfae85`, `fireAndForget`, Instant | run `fe896ed7` with `retryOf: 50dfae85`; it finished `success` with `submission: submitted` and its own `completionReceipt` |
| `agentify_stop_query` | run `b0ed999b` (the numbers 1 to 400), 3 s after its record read `submitted` | `stopRequested: true`, `clicked: true` |
| `agentify_wait_run` | run `b0ed999b` | `status=stopped`, then `failure=wait/query_aborted submission=submitted` above `label=Stopped` |

After the probes `/usage` returned `runFailures {explained: 1, unregistered: 0, notRecorded: 893}`: the stopped run is the one failed run with a failure record, and the 893 older failed runs have none. `waitRequestKinds` held 7 requests from this session's waits.

`scripts/e2e-mcp-live-browser.mjs` also passed on this build (no prompt sent): two ready status checks before and after navigation, two page reads, tab create and close.

## What this does not show

- Only Instant mode ran. No Pro query ran on this build, so the `agentify_query` and `agentify_wait_run` rows, whose journeys need three Pro runs, stay as they were. The compatibility verdict read `drift` because the `mode-model` capability last recorded `fail` (`anchor-postcondition-failed`) at 23:50Z on the previous build; no run of this probe chose a mode by the Power slider's top level.
- The `unknown` submission state was not seen: the record was read every 2 s and went from `not-submitted` to `submitted` between two reads.
- A read that fails (`structuredCaptureReason=`) and a blocking call that fails were not produced live; stub tests cover them.
- `agentify_stop_query` returned 12,313 characters, most of it the whole `runtime` object. Not changed today; noted as waste for the measurement review.
