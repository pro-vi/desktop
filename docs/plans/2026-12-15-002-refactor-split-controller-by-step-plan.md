---
title: Split the ChatGPT controller by query step and the HTTP layer by domain, without changing behavior
objective: A ChatGPT page change is fixed in one step module and its tests, and the HTTP layer holds routing and run bookkeeping but no ChatGPT page rules.
type: refactor
status: active
builder: same-session
date: 2026-12-15
origin: conversation
---

# Split the ChatGPT controller by query step and the HTTP layer by domain, without changing behavior

## Objective and background

Most changes to this repo are repairs after ChatGPT changes its page, and each
repair touches several large files at once. What the history shows, read
2026-12-15 at `fe20924`:

- Since 2026-09-01, `chatgpt-controller.mjs` changed in 50 commits and
  `http-api.mjs` in 46. 27 commits changed both; `http-api.mjs` and
  `mcp-server.mjs` changed together in 19, and the controller and
  `run-store.mjs` in 14. Commit types since then: 73 `fix`, 25 `feat`.
- `chatgpt-controller.mjs` is 9191 lines: one class, `ChatGPTController`, with
  128 methods. Of the 663 lines changed since 2026-10-15, about 210 are in the
  send step (`#focusPromptImpl`, `#attachFilesImpl`, `#clickSendImpl`,
  `#waitForSendSignal`, about 1290 lines), about 174 in waiting for and
  capturing the answer (`#waitForAssistantStableImpl` 594 lines,
  `#captureConversationBundle` 2006 lines, `#rereadReplacedReply`,
  `#reloadConversationPage`), and about 77 in mode selection
  (`#applyModeIntentImpl` 643 lines, `#applyModelIntentImpl` 608 lines).
- Of the 47 archived inbox notes, judged by filename only, 13 concern reading
  the answer or judging completion, 12 mode selection and 10 sending: the same
  three steps.
- The code that finds ChatGPT's prompt box and scores candidate elements is
  written out 14 times (`grep -c "const score = " chatgpt-controller.mjs`), so
  a repair to one copy leaves the others as they were.
- `http-api.mjs` is 6117 lines. Everything from line 1200 to the end is one
  function, `startHttpApi()`. Its 51 routes are an `if (url.pathname === ...)`
  chain inside one 2051-line request callback, and the query lifecycle
  (`outcomeFromError` 339 lines, `finalizeQueryOutputs`, `retryRunAction` 342
  lines, `recheckRunModeAction`) is inside the same closure.
- Modules that should not know ChatGPT import its rules: `run-store.mjs`
  imports `chatgpt-recipient.mjs` and `chatgpt-response-mode.mjs`; both
  browser backends (`electron-browser-backend.mjs`, `chrome-cdp-backend.mjs`)
  import `chatgpt-response-mode.mjs` and `deep-research-target.mjs`;
  `oneshot-engine.mjs` imports `chatgpt-completion-evidence.mjs`.
- Tests mirror the files: `tests/chatgpt-controller.test.mjs` is 12869 lines,
  `tests/http-api.test.mjs` 10666. The controller tests build 203 controllers,
  each over a fake `page.evaluate` that decides what to return by looking for
  substrings of the script it receives (512 `.includes(` calls in that file).

How the controller is built today (mapped 2026-12-15, line numbers at
`fe20924`):

- The class keeps all state in public instance properties; four are written
  by more than one step: `currentRun` (written by `query` 8073/8153,
  `research` 8678/8748, `send` 8762/8807, `talkDot` 1238/1269), `mouse`
  (`#moveMouseTo` 5922, `#clickAt` 5936), `exclusiveQuarantine`
  (`quarantineExclusiveUntil` 911/913) and `compatibilityTerminalAttempts`
  (`runCompatibilityCapability` 875/885, `finalizeCompatibilityTerminal` 769).
- Every step uses the same private helpers: `#eval` (986), `#emitProgress`
  (1145), `#throwIfStopRequested` (1840), `runCompatibilityCapability` (773),
  `#clickAt`/`#moveMouseTo`/`#sendKey`, `#runResponseObservationWithDeadline`
  (1044), `#transcriptDependencySelector` (1273).
- In-page JavaScript is mostly inline template strings passed to `#eval`;
  some is functions serialized with `.toString()` (`chatgptMessageRole`,
  `chatgptMessageId`, `chatgptComposerSurface`); a few are exported builders
  (`recordPreSendStopControlsScript` 402, `freshStopCountScript` 416). By a
  line count of template literals, in-page script is about 83% of the capture
  code, 72% of mode selection, 60% of sending and 19% of the wait loop.
- `query()` (8053–8155) calls, in order: `#ensureChat`, `#applyModeIntent`,
  `#applyModelIntent`, `#attachFiles`, `#readLastAssistantState` (the
  pre-send baseline), `#typePrompt`, `#clickSend`, `#waitForAssistantStable`,
  `#readPromptDelivery`, `readAnswerMode`. Send hands the wait two things:
  `sendDebug.preSendStopToken` (created at 6352/6566, read at 8105–8106) and
  a page global, `window.__agentifyPreSendStopControls` (394, 407, 6442),
  which the wait polls read back (7543, 7574).
- The one-shot engine already keeps its page scripts in their own module:
  `oneshot-page-scripts.mjs` exports plain functions that use only their
  arguments, a helpers object and page globals; `pageScript(fn, args)` turns
  one into a script string; `tests/fixtures/oneshot-fake-dom.mjs` runs such a
  script under `vm` against a small fake DOM. `chatgpt-dot-ui.mjs` already
  follows the same pattern for the controller's dot script.

Codex reviewed this plan (codex-cli 0.177.1, `gpt-6.3-astra`, session
`01a27944-62e8-7af1-8403-08e56e20a6e3`, 2026-12-15). Two of its findings
changed it: a sorted multiset of script digests cannot show that a move kept
behavior, because two swapped evaluations keep the same multiset; and several
ChatGPT page rules are used by more than one step, so a strict split by step
would still spread one rule over several files.

Whether repairs would stay in one module was checked against history: the 20
`fix` and `feat` commits that changed `chatgpt-controller.mjs` since
2026-10-15, each changed hunk mapped to the step module that would own it
(script and output kept in the mission folder). 11 touched one step module, 1
touched only `query()` orchestration, and 8 touched two to four. Three of the
eight touched both the answer wait and the answer-mode read
(`readAnswerMode`: 9e1ea59, 1a7710b, 2590fa7), and one touched sending and
waiting through the stop-control handoff (272e113). With the answer-mode read
beside the answer wait and one owner for stop controls, those four would each
touch one step module plus orchestration; that is a projection, not a test.

**Requirements**

- R1. Each query step that ChatGPT page changes break — entry, mode
  selection, sending, waiting for the answer (with the answer-mode read),
  capturing the conversation — lives in its own module, which owns that
  step's page scripts. Each page rule that more than one step uses (the
  prompt-box finder, message identity, stop controls) has one owner module.
  `ChatGPTController` keeps the order of the steps and the state shared
  between them.
- R2. Each distinct rule among the 14 prompt-box finder copies exists once,
  and every step that needs the prompt box calls the one it used before.
- R3. No behavior changes. Every existing test passes at every unit with its
  expected values unchanged; a unit that must change a test's mechanics (not
  its expectations) does so in its own commit before the code change, per
  this machine's rule on editing checks.
- R4. The HTTP layer's routes live in per-domain files, and the query run
  lifecycle lives in one module outside the HTTP request callback.
- R5. `run-store.mjs`, the browser backends and `oneshot-engine.mjs` import no
  `chatgpt-*` module.

## Naming Ledger

| Role / meaning | Existing repo term | Chosen name | Owner / placement | Status | Second consumer / reason | GR6 sibling disposition |
|---|---|---|---|---|---|---|
| The browser page one ChatGPT controller drives: run a script, click, type, wait under a deadline, run a compatibility capability | `this.page`, `#eval`, `#clickAt`, `#sendKey`, `#runResponseObservationWithDeadline`, `runCompatibilityCapability` | `ChatGPTPage` | `chatgpt-page.mjs` | new | every step module below | `OneShotController` keeps its own `this.page` use; not merged (C1) |
| The run the controller is executing now: progress patches and stop checks | `currentRun`, `#emitProgress`, `#throwIfStopRequested` | `currentRun` (an object with `progress()`, `throwIfStopRequested()`, the `step` it is in, and its `submission` evidence, which only moves up through `recordSendGesture` and `recordSendAcknowledged`; when the caller keeps a run record, also `recordSubmission` and `recordedSubmission` from `freshRunAttempt`) | owned by `ChatGPTController`, passed to steps | reuse | every step module | none |
| Opening the chat, readiness, challenge detection, blocked state | `#ensureChat`, `ensureReady`, `detectChallenge`, `prepareChatEntry`, `#navigateToNewDocument` | entry step | `chatgpt-entry.mjs` | new | `query`, `research`, `send`, dot, `conversation-catalog-sync.mjs` | none |
| Operating the page's mode and model picker until it shows the requested intent | `#applyModeIntentImpl`, `#applyModelIntentImpl`, `buildModeIntentProvenance` | mode picker step | `chatgpt-mode-picker.mjs` | new | `query`, `research`, image generation | distinct from `chatgpt-mode-intent.mjs` (the intent vocabulary) and `chatgpt-response-mode.mjs` (reading which model wrote an answer) |
| Putting the prompt and files in the composer and getting the send acknowledged | `#focusPromptImpl`, `#typePrompt*`, `#attachFilesImpl`, `#openComposerAction`, `#clickSendImpl`, `#waitForSendSignal`, `#readPromptDelivery` | send step | `chatgpt-send.mjs` | new | `query`, `research` (`#openComposerAction`), `send` | none |
| What the send step hands the wait step | `sendDebug.preSendStopToken` plus the page global | `sendReceipt` | returned by the send step, read by the answer wait | rename (promotes the field out of `sendDebug`) | `query`, `research` | none |
| Waiting for the answer to finish, including the pre-send baseline, reloads and the answer-mode read | `#readLastAssistantState`, `#waitForAssistantStableImpl`, `#reloadConversationPage`, `#rereadReplacedReply`, `readAnswerMode` | answer wait step | `chatgpt-answer-wait.mjs` | new | `query`, `research`, `/runs/recheck-mode` | none |
| Which message is which: role, message id, provider message id | `chatgptMessageRole`, `chatgptMessageId`, the provider-id pattern written at 1685, 7370, 7379, 7586 and 7595 | message identity | `chatgpt-message-identity.mjs` | new | pre-send baseline, answer wait, conversation capture, file-card inventory | none |
| Reading a whole conversation, its route and its file cards | `#captureConversationBundle`, `captureConversation`, `inspectConversationRoute`, `readPageText`, artifact inventory | conversation capture | `chatgpt-conversation-capture.mjs` | new | answer wait, `transcript-sync.mjs`, `/read-conversation` | none |
| Turning a page function into a script string, and the DOM helpers it may use | `pageScript`, `pageHelpers` in `oneshot-page-scripts.mjs` | `pageScript`, `pageHelpers` | `page-script.mjs` | rename (moves out of the one-shot file) | `oneshot-engine.mjs` and the ChatGPT step modules | `chatgpt-dot-ui.mjs` keeps its own builder until it is next touched; recorded in Deferred |
| Composer page functions: prompt-box finder, composer surface, stop-control scripts | 14 inline copies, `chatgptComposerSurface`, `recordPreSendStopControlsScript`, `freshStopCountScript` | `chatgpt-composer-scripts.mjs` | new | send step, mode picker step, answer wait (the single owner of stop controls) | follows `oneshot-page-scripts.mjs` |
| Method and path → handler, with auth, usage counting and the request governor applied once | the `if (url.pathname === ...)` chain in the request callback | route table | `http/router.mjs` | new | every route file | none |
| One domain's HTTP handlers | inline branches | route file, `register(router, state)` | `http/routes/<domain>.mjs` | new | seven route files | follows `oneshot-sites/` as a subfolder precedent |
| An in-flight query's progress: memory, key location, run record, UI push, stop decision | `activeQueries`, `lastOutcomes`, `preProviderStops`, `setActiveQuery`, `patchActiveQuery`, `assertProviderSendAllowed` | active queries | `http/active-queries.mjs` | new | `/query`, retry, research, dot, `/status`, `/query/stop`, idle-tab closing | none |
| The run body shared by a query and its retry | two copies (4971–5079, 3889–3981) | query run | `http/query-run.mjs` | new | `/query`, retry | `executeResearchFlow` stays separate (research has no transcript publishing) |

## Architecture Decision

**Approach:** Split by reason to change, inside the existing process and
without a new framework. `ChatGPTController` stays the object `main.mjs`
constructs and `http-api.mjs` calls; its public methods keep their names and
results. Behind them, each step moves into its own module as a set of
functions that take a `ChatGPTPage` and the `currentRun`. Each step module
owns its page scripts; a page rule used by several steps has one owner
module. Moves keep every page interaction the same, which ordered
per-controller traces of scripts and input gestures check (U1); only U6
changes script text on purpose. The
HTTP layer is split the same way afterwards (U7): route files by domain, and
the query lifecycle in one module that the routes call.

**Rejected alternative: one provider interface shared by the ChatGPT
controller and the one-shot engine.** It loses on consistency and simplicity.
ADR 0017 made the one-shot engine a separate engine with a smaller capability
set (no dot messaging, transcripts or deep research); a shared interface
designed now would be shaped by ChatGPT and make the engine stub most of it.
`main.mjs:281-283` already lets `http-api.mjs` treat both controllers by the
methods it calls, and that is kept.

**Trade-offs:** The test file keeps its substring-routed fakes through U2–U5;
they are replaced only where U6 changes script text. Research, image and
download code stays in the controller for now (Deferred). Two latent problems
found while mapping are recorded, not fixed here, because R3 forbids behavior
change (Deferred).

**Approval criteria:** that splitting by step, with one owner per shared page
rule, is the right cut; that identical ordered traces plus the existing tests
are the proof of no behavior change for the moves; that the mode picker goes
first as the pilot.

**Probed:** whether past repairs would stay in one module → the replay above,
at `fe20924`: 11 of 20 in one step module as first drawn; it changed the cut
(answer-mode read beside the wait, owners for shared rules). It does not show
how future ChatGPT changes will fall.

## Contracts

### C1. What a step module may depend on

A step module exports functions. Each takes a `ChatGPTPage`, the
`currentRun`, and the values it needs from earlier steps as arguments. It
does not import another step module, except that the answer wait may call
conversation capture and the send step's composer-menu function is callable
by research. It does not import `http-api.mjs`, `run-store.mjs` or the
controller. Evidence: the call graph above (source); unverified that no
hidden dependency exists until U3–U5 move the code and the tests run.

### C2. The send receipt

The send step returns `sendReceipt`, which holds at least the pre-send stop
token now carried in `sendDebug.preSendStopToken`. The answer wait reads the
token only from `sendReceipt`. `sendDebug` keeps its current fields so run
records do not change. The page global `window.__agentifyPreSendStopControls`
stays as it is (changing it is a behavior change).

## Implementation Units

### U1. Ordered traces that show a move kept every page interaction

- **Goal:** Make "no behavior change" checkable for code moves.
- **Requirements:** R3
- **Dependencies:** None (after plan `2026-12-15-001` U1, whose changes to
  `query()` and the send step must be in the baseline)
- **Files:** Modify `chatgpt-controller.mjs` (constructor); Create
  `scripts/page-trace.mjs`, `tests/fixtures/page-trace-baseline.txt`;
  Modify `package.json` (a script entry).
- **Approach:** When `AGENTIFY_PAGE_TRACE` names a file, the controller
  constructor wraps the page's `evaluate` and its input methods (clicks, key
  presses, typing) so that each controller instance, numbered in construction
  order, appends its calls in order: the SHA-256 of each script, and each
  gesture with its arguments. `scripts/page-trace.mjs` runs the controller
  tests with the variable set and writes one ordered trace per instance; the
  baseline is committed. When an urgent repair lands during the split, the
  baseline is re-taken on the repaired revision before the next move is
  applied, never on a tree that already holds both. Verify at contact: the
  203 test controllers pass their fake `page` through the constructor (7
  direct `this.page.evaluate` calls plus 37 through
  `#eval`/`#evalCapture`/`#evalDeepResearch`), which page methods carry
  gestures, and that construction order is stable across runs.
- **Test scenarios:** *Happy path:* two runs on the same commit → identical
  traces. *Error path:* two evaluations swapped in one method → the trace
  differs although the multiset of digests is the same. *Error path:* one
  extra Enter key press → the trace differs. *Error path:* one character
  changed inside one inline script → the trace differs.
- **Verification:** The trace baseline exists, is stable, and fails on each
  planted defect.
- **Checkpoint:** auto — the three planted defects each make the comparison
  fail; reverted afterwards.

### U2. `ChatGPTPage` and the `currentRun` object

- **Goal:** Give step modules one object for page access and one for run
  progress, so later moves need no new parameters.
- **Requirements:** R1, R3
- **Dependencies:** U1
- **Files:** Create `chatgpt-page.mjs`; Modify `chatgpt-controller.mjs`; Test
  `tests/chatgpt-controller.test.mjs` (unchanged; must pass).
- **Approach:** Move `#eval`, `#evalCapture`, the mouse and key actions, the
  two deadline wrappers and `runCompatibilityCapability` calls behind
  `ChatGPTPage`; the controller holds one instance and its private methods
  delegate. `mouse` state moves into `ChatGPTPage`. `currentRun` stays on the
  controller; steps receive an object with `progress()`,
  `throwIfStopRequested()`, `step` and `submission`, and, when the caller
  keeps a run record, the `recordSubmission` callback and
  `recordedSubmission` that `freshRunAttempt` adds. A step that issues a
  gesture that can send awaits `recordSendGesture` first, which saves
  `unknown` in the run record and throws if it cannot, then checks for a
  stop before the gesture; it calls `recordSendAcknowledged` on the
  acknowledgement (both in `run-failure.mjs`); an error leaving the run is
  stamped with both (`stampRunFailure`).
- **Test scenarios:** *Integration:* full `npm test` green; traces identical
  to U1's baseline.
- **Verification:** No step code calls `this.page.evaluate` directly.
- **Checkpoint:** auto — `npm test`, then the trace comparison.

### U3. The send step module

- **Goal:** Move focus, typing, attachments, the composer "+" menu, submit,
  send acknowledgement and the prompt-delivery read into `chatgpt-send.mjs`.
- **Requirements:** R1, R3
- **Dependencies:** U4 (the pilot proves the trace check on a real move first)
- **Files:** Create `chatgpt-send.mjs`; Modify `chatgpt-controller.mjs`.
- **Approach:** Move code as is; the controller's `#focusPrompt`,
  `#typePrompt`, `#attachFiles`, `#clickSend` become one-line calls. Return
  `sendReceipt` (C2) beside the existing `sendDebug`.
- **Test scenarios:** *Integration:* `npm test` green; traces identical.
  *Edge:* research's inline selection path (`#typePromptAfterInlineResearchSelection`)
  still passes its tests.
- **Verification:** `chatgpt-controller.mjs` no longer contains the send
  scripts.
- **Checkpoint:** auto — `npm test` and the trace comparison.

### U4. The mode picker step module (the pilot)

- **Goal:** Move mode and model intent selection into
  `chatgpt-mode-picker.mjs`, first of the moves, because it shares the least
  state with other steps (it only calls `#focusPrompt`).
- **Requirements:** R1, R3
- **Dependencies:** U2
- **Files:** Create `chatgpt-mode-picker.mjs`; Modify
  `chatgpt-controller.mjs`.
- **Approach:** Move as is. Readiness (`detectChallenge`) embeds the
  mode-picker primitives from `chatgpt-ui-primitives.mjs`; it keeps importing
  them from there, not from the new module.
- **Test scenarios:** *Integration:* `npm test` green; traces identical.
- **Verification:** The 1250 lines of mode selection are out of the
  controller.
- **Checkpoint:** auto — `npm test` and the trace comparison.

### U5. The answer wait and conversation capture modules

- **Goal:** Move the pre-send baseline, the wait loop, reloads, re-reads and
  `readAnswerMode` into `chatgpt-answer-wait.mjs`; the conversation capture,
  route inspection, page text read and file-card inventory into
  `chatgpt-conversation-capture.mjs`; message role and id rules into
  `chatgpt-message-identity.mjs`.
- **Requirements:** R1, R3
- **Dependencies:** U3 (the wait reads `sendReceipt`)
- **Files:** Create `chatgpt-answer-wait.mjs`,
  `chatgpt-conversation-capture.mjs`, `chatgpt-message-identity.mjs`; Modify `chatgpt-controller.mjs`,
  `transcript-sync.mjs` and `conversation-catalog-sync.mjs` only if they
  import moved names.
- **Approach:** Move as is. The baseline script, the wait poll and the
  capture take message ids from `chatgpt-message-identity.mjs`
  (`captureExtendsAssistantBaseline`, 346–357, compares them); the five
  written-out copies of the provider-id pattern stay byte-identical in this
  unit and are listed for U6.
- **Test scenarios:** *Integration:* `npm test` green; traces identical.
- **Verification:** The answer wait, the answer-mode read and the capture
  scripts are out of the controller.
- **Checkpoint:** auto — `npm test` and the trace comparison.

### U11. The entry step module

- **Goal:** Move opening the chat, readiness, challenge detection and the
  blocked state into `chatgpt-entry.mjs`.
- **Requirements:** R1, R3
- **Dependencies:** U5 (same file, one move at a time)
- **Files:** Create `chatgpt-entry.mjs`; Modify `chatgpt-controller.mjs`,
  `conversation-catalog-sync.mjs` and `main.mjs` only if they import moved
  names (`detectChallenge` is called from `main.mjs` 872–873).
- **Approach:** Move as is. `detectChallenge` keeps embedding the mode-picker
  primitives from `chatgpt-ui-primitives.mjs`.
- **Test scenarios:** *Integration:* `npm test` green; traces identical.
- **Verification:** The controller's remaining code is orchestration,
  research, images and downloads.
- **Checkpoint:** auto — `npm test` and the trace comparison.

### U6. One prompt-box finder per distinct rule

- **Goal:** Replace the copies of the prompt-box finder that implement the
  same rule with one page function in `chatgpt-composer-scripts.mjs`, built
  with `pageScript` from `page-script.mjs`; the same for the five copies of
  the provider-id pattern, in `chatgpt-message-identity.mjs`.
- **Requirements:** R2, R3
- **Dependencies:** U3, U4, U5, U11 (every pure move finishes against the
  original trace baseline before any script text changes)
- **Files:** Create `page-script.mjs` (moved from `oneshot-page-scripts.mjs`),
  `chatgpt-composer-scripts.mjs`; Modify `oneshot-page-scripts.mjs`,
  `oneshot-engine.mjs`, the step modules; Test
  `tests/chatgpt-composer-scripts.test.mjs` (fake DOM from
  `tests/fixtures/oneshot-fake-dom.mjs`), `tests/chatgpt-controller.test.mjs`.
- **Approach:** First commit: run every original copy and the planned
  replacement against the same fake-DOM fixtures (the one-shot engine's
  finder too, since `page-script.mjs` moves) and list every difference in
  result; a difference is behavior and is kept as an argument or as a
  separate function, never merged away inside this unit. Second commit (tests only): fakes that
  route on the finder's text route on a marker the new function keeps. Third
  commit: the code change, with a new trace baseline whose differences are
  exactly the finder's call sites.
- **Test scenarios:** *Happy path:* a fake DOM with a textarea labelled
  "Message" → the finder returns it. *Edge:* two candidates, one hidden → the
  visible one. *Edge:* contenteditable composer only → returned. *Error
  path:* no candidate → `missing_prompt_textarea`, as today.
- **Verification:** `grep -c "const score = " chatgpt-*.mjs` equals the
  number of distinct rules the first commit found.
- **Checkpoint:** auto — the new test file plus `npm test`; the trace diff
  is limited to the finder's call sites.

### U7. Routes in per-domain files behind one route table

- **Goal:** Replace the `if (url.pathname === ...)` chain with a route table
  and one file per domain, moving handlers as they are.
- **Requirements:** R4, R3
- **Dependencies:** None (independent of U1–U6)
- **Files:** Create `http/router.mjs`, `http/routes/admin.mjs`,
  `http/routes/tabs.mjs`, `http/routes/query.mjs`, `http/routes/dot.mjs`,
  `http/routes/runs.mjs`, `http/routes/library.mjs`, `http/routes/files.mjs`;
  Modify `http-api.mjs`; Test `tests/http-api.test.mjs` (unchanged; must
  pass).
- **Approach:** `http/router.mjs` holds method + path (or prefix, for
  `/dot/*`) → handler, and the dispatcher does auth, usage counting and the
  request governor once, as the callback does now (4054–4068). Each route file
  exports `register(router, state)`, where `state` is the object
  `startHttpApi()` already builds from its closure. `/health` stays before
  auth. The groups (mapped 2026-12-15): admin (health, usage, status, show,
  hide, shutdown, rotate-token); tabs and page (tabs, tabs/create,
  tabs/close, navigate, ensure-ready, read-page, read-conversation,
  conversation-artifacts/download); query (query, send, research,
  query/stop); dot (`/dot/*`); runs (list, get, wait, archive, open,
  recheck-mode, retry); library (catalog/*, transcripts/*); files
  (artifacts/*, download-images, research/export, bundles/*,
  watch-folders/*).
- **Test scenarios:** *Integration:* `npm test` green with no test edited.
  *Edge:* an unknown path still returns the same 404 body; `/health` still
  answers without a token.
- **Verification:** The request callback is under 100 lines; every route is
  one line in a register function.
- **Checkpoint:** auto — `npm test`.

### U9. One owner for an active query's progress, and one query run flow

- **Goal:** Move the active-query bookkeeping and the query run body out of
  the closure, so `/query` and retry run the same code.
- **Requirements:** R4
- **Dependencies:** U7; plan `2026-12-15-001` U5
- **Files:** Create `http/active-queries.mjs`, `http/query-run.mjs`; Modify
  `http-api.mjs`, `http/routes/query.mjs`, `http/routes/runs.mjs`.
- **Approach:** `http/active-queries.mjs` owns `activeQueries`,
  `lastOutcomes`, `preProviderStops` and the fan-out of one progress patch
  (memory, key location, run record, UI push) now in `setActiveQuery` /
  `patchActiveQuery` (2933–2946, 3055–3096) and the stop decision in
  `assertProviderSendAllowed` (3137–3148); nothing else writes them.
  `http/query-run.mjs` holds the run body that `/query` (4971–5079) and
  `retryRunAction` (3889–3981) now each write out. Before plan
  `2026-12-15-001` U5 the two differed in one behavior, retry's detached
  path not waking failure waiters; U5 made both call
  `markRunStatusUnconfirmed`, so this unit merges two bodies that already
  behave the same, and moves that helper with `unconfirmedRunTerminals` and
  `terminalFailureWaiters` into `http/active-queries.mjs`.
- **Test scenarios:** *Integration:* `npm test` green, including plan
  001 U5's retry-waiter test.
- **Verification:** No other module writes the active-query maps; the run
  body exists once.
- **Checkpoint:** auto — `npm test` including the new retry-waiter test.

### U10. ChatGPT rules leave the HTTP layer

- **Goal:** Move provider logic found in `http-api.mjs` to the modules that
  already own each rule.
- **Requirements:** R4
- **Dependencies:** U9
- **Files:** Modify `http-api.mjs`, `chatgpt-location.mjs`,
  `chatgpt-response-mode.mjs`, `chatgpt-mode-intent.mjs`, `vendors.json`, and
  the route files.
- **Approach:** ChatGPT URL shapes (569, 580, 2478, 3472, 5576) →
  `chatgpt-location.mjs`; model slug → mode verification (2197–2291) →
  `chatgpt-response-mode.mjs`; mode and model normalization (433–443, 537,
  2159–2160, 2902) and the hard-coded supported-model message (518) →
  `chatgpt-mode-intent.mjs`; per-vendor context budgets (732–791) →
  `vendors.json`. Error texts that describe ChatGPT page state (1822,
  1959–2082): the failure registry of plan `2026-12-15-001`, C1, owns only
  each code's step and label, so these detail texts stay in `http-api.mjs`
  until their own move.
- **Test scenarios:** *Integration:* `npm test` green.
- **Verification:** `http-api.mjs` and `http/` contain no `chatgpt.com`
  literal and no model slug.
- **Checkpoint:** auto — `rg -n "chatgpt\.com|gpt-[0-9]" http-api.mjs http/`
  prints nothing, and `npm test`.

### U8. Generic modules stop importing ChatGPT rules

- **Goal:** `run-store.mjs`, the browser backends and `oneshot-engine.mjs`
  import no `chatgpt-*` module.
- **Requirements:** R5, R3
- **Dependencies:** U9 for `run-store.mjs` (its ChatGPT uses move with the
  run body); none for the backends and `oneshot-engine.mjs`
- **Files:** Modify `run-store.mjs`, `electron-browser-backend.mjs`,
  `chrome-cdp-backend.mjs`, `oneshot-engine.mjs`; the rules they use move to
  their callers or are passed in.
- **Approach:** For each import, find what the generic module uses it for
  and move that decision to the caller that knows the vendor. Verify at
  contact: what `run-store.mjs` uses from `chatgpt-recipient.mjs` and
  `chatgpt-response-mode.mjs` (likely normalization of dot and mode fields).
- **Test scenarios:** *Integration:* `npm test` green.
- **Verification:** `grep -l "from './chatgpt-" run-store.mjs *-backend.mjs oneshot-engine.mjs` prints nothing.
- **Checkpoint:** auto — that grep and `npm test`.

## Scope Boundaries

- No behavior change; no change to run records, MCP tools or HTTP routes.
- The one-shot engine is not merged with the ChatGPT controller.
- No TypeScript, bundler or framework.

### Deferred to Follow-Up Work

Each item gets a `BACKLOG.md` entry in the same commit as the unit that found
it:

- Research, image and download code still in the controller.
- `chatgpt-dot-ui.mjs` keeps its own script builder.
- After the answer wait reloads the page, the page global that records
  pre-send stop controls is gone, so `freshStopCountScript` counts every
  visible stop control as new (394–422, 7411, 7424). Behavior bug, not
  touched here.
- `research()` calls `mutex.run` directly (8676) and skips the quarantine
  check in `runExclusive` (893). Behavior bug, not touched here.
- `reconcilePendingTranscripts` (`http-api.mjs` 1578) destructures `{ runs }`
  from `runStore.list()`, which returns a plain array (`run-store.mjs` 490),
  so startup recovery of stranded `pending` transcripts loops over nothing.
  Read from source, not run.
- `server.retryRun` drops `modeIntent` (6020–6021), so a retry from the
  Control Center cannot change the mode.
- `/query` calls `setActiveQuery` (4901) before `createRunRecord` (4902); the
  first durable patch fails with `run_not_found` and the error is swallowed
  (2333).

## System-Wide Impact

- **Interaction graph:** `main.mjs` constructs the controller as today;
  `http-api.mjs`, `transcript-sync.mjs` and `conversation-catalog-sync.mjs`
  call the same public methods.
- **Unchanged invariants:** every public method of `ChatGPTController` keeps
  its name, arguments and result; every script string keeps its text through
  U5.

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| A move changes behavior in a way the substring-routed fakes do not notice | U1's ordered traces of scripts and gestures; any trace change before U6 stops the unit |
| An urgent repair lands mid-split and the baseline is re-taken on a tree holding both the repair and a move, hiding a regression | Re-take the baseline on the repaired revision alone, then re-apply the move (U1) |
| The 14 finder copies differ on purpose | U6's first commit lists every difference before merging |
| Another session edits the controller during the split (it changed on 7 of the last 14 days) | One unit per commit, rebased before each; each unit is a move with its own trace check |
| Repairs for new ChatGPT page changes arrive during the split | They land in whichever file holds the step at that moment; the trace baseline is re-taken on the repaired revision alone (U1) |
