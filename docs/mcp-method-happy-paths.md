# MCP method happy paths

This is the maintained feature checklist for the public Agentify Desktop MCP surface.
`ALL_MCP_TOOL_NAMES` in `mcp-tool-profile.mjs` is the method authority; the matrix has
one row per method, 51 in the current catalog.

A row passes only after the named public MCP method returns its expected observable
result through the real Electron service. Unit tests, a lower HTTP call, listing a
method in `tools/list`, or another method exercising the same lower layer do not pass
the row.

Keeping it green: a change to a method's code path, or a ChatGPT page change that
breaks one, re-runs that row's journey, and the status column records the date and
the evidence. A row that fails stays in the table as ❌ with the failing run, never
removed. Live journeys send to ChatGPT and need the maintainer's consent per probe
(`CLAUDE.md`, "Live provider probes").

## Journeys

- **LIVE-QUERY** — three new ChatGPT Pro conversations derived from clean wiki notes;
  each run is accepted asynchronously, observed once while live, awaited to a
  receipt-backed response, reopened, and checked through its saved output.
- **LIVE-DOT** — one scoped text-only personal Dot connection plus a continuation;
  observe native delivery, several incoming posts, and cursor reuse. This journey
  remains pending; local fixtures do not establish provider support.
- **LIVE-RESEARCH** — one ChatGPT Deep Research request derived from a wiki gap;
  await its durable report and inspect the exported result.
- **LIVE-CONVERSATION** — capture one LIVE-QUERY conversation, inventory a generated
  file card, download it by `artifactKey`, and compare the saved bytes.
- **LIVE-TRANSCRIPT** — track one owned LIVE-QUERY conversation, sync it, retrieve two
  citation-bearing pages, continue the same live source, sync again, and forget only
  the test source.
- **LIVE-MEDIA** — generate one small image in the configured image lane, download the
  latest image, save it through the generic artifact method, and inspect the paths.
- **LOCAL-BROWSER** — create one owned tab, navigate it, wait for readiness, show and
  hide it, read the page, inspect status, then close only that tab.
- **LOCAL-CONTEXT** — add one run-owned watch folder beside a decoy, scan a sentinel
  before and after mutation, open and remove only the target, and prove one owned
  bundle persists across restart before deleting it without changing a decoy bundle.
- **LOCAL-OPERATIONS** — act only on runs created by LIVE-QUERY: list, inspect, reopen,
  retry, recheck an unverified answer mode (needs a LIVE-QUERY run recorded `unverified`;
  with none, that row stays not run), archive, and confirm archive visibility.
- **LOCAL-ADMIN** — rotate the token and prove a fresh authenticated MCP call, then
  shut down and prove the next MCP call starts a new Electron server.
- **CONTROLLED-LIBRARY** — run the isolated Electron/real-ZIP library E2E plus the
  stdio MCP catalog-import composition. The catalog journey keeps the production
  grant, reader, blob, catalog, HTTP, and MCP layers active while replacing the
  native dialog and remote route verifier at their explicit contracts.
- **CONTROLLED-ATTACHMENT-FAILURE** — launch the full Electron app in an isolated
  profile with provider HTTPS intercepted locally; submit an attachment through
  public MCP, inject a native renderer failure, and verify its stage, input
  identity and stack frames in the failed run. Observe zero fixture Send clicks,
  restart the app, and retrieve identical diagnostics through MCP. This checks
  failure evidence only. [Probe](probes/2026-10-22-attachment-failure-evidence.md).

- **LIVE-ONESHOT** — one fresh-chat `agentify_query` per site on the one-shot engine
  (ADR 0017), sent and awaited through public MCP (`agentify_query`, then
  `agentify_wait_run`), with the strongest mode the page will serve, eight attached
  synthetic case files and a multi-line prompt. Pass: `success` with an `assistant-node`
  receipt; every attachment matched; prompt delivery complete; Markdown answer,
  `sources.json` and `tool_use.json` saved; the page's model and mode recorded. A mode
  the site does not offer is refused before any page work.
  [Probe](probes/2026-11-18-oneshot-gemini-kimi-live.md).
- **LIVE-ONESHOT-IMAGE** — `agentify_image_gen` with `model: "gemini"` through public
  MCP on a signed-in Gemini account: three illustration prompts plus one reference-image
  request with the image attached. Pass: `success` with an `image-output` receipt; the
  "Create image" tool confirmed on before typing and before Send; at least one full-size
  image saved in the run's artifacts and listed in `outputManifest.images` with the
  pixel size read from the file; prompt delivery complete; the reference matched as an
  attachment. [Probe](probes/2026-12-09-gemini-image-generation.md).

## Method matrix

| Method | Journey | Repetitions | Observable pass condition | 2026-09-26 | Evidence |
|---|---|---:|---|:---:|---|
| `agentify_query` | LIVE-QUERY | 3 | Three distinct Pro runs finish `success`, each with confirmed `extended-pro`, a completion receipt, and saved response bytes. | ❌ | 2026-12-13: every `extended-pro` query failed before Send with `clicked_mode_trigger` (runs `43a972e2`, `c5e48a5f`, `a03e998d`, `3993d1ce`, `23a019b5`; the last success was `301d75f1` on 2026-12-11). ChatGPT's thinking-effort slider is now a Power menu row that moves on the arrow keys and ignores `End`, and the track lookup returned the thumb, so every click landed on it. The fix (the Power row as the track, one arrow per level) was checked on the live menu with nothing sent, and by stub tests; the journey was not re-run. A follow-up whose finished answer never rendered in its tab (run `3bb52286`) now reloads the conversation page after 30 s, at most twice; stub tests only. [Evidence](probes/2026-12-13-render-stall-and-power-row.md). 2026-12-10: while an attached file is still uploading, ChatGPT keeps Send disabled; the send now waits up to 180 s for it to enable and otherwise fails `composer_submit_disabled` (HTTP 409, "Prompt not sent") instead of pressing Enter on the disabled composer. Checked with stub tests only; the journey was not re-run. The uncommitted change on `2aa5964` also sent 20 Pro runs with 9 to 14 attached files each through HTTP `/query`, a lower layer that does not pass this row; one first try still ended `send_not_triggered` after 31 s, cause not found. 2026-12-04 at `44eae1d`: an answer whose model slug is a generation alone (`gpt-6-2`) is saved as `instant` with `modeVerification: "observed"`, and a Pro or Thinking request answered by that model ends as a mode mismatch; checked with stub tests only, the journey was not re-run. [Evidence](probes/2026-12-04-instant-answer-model-slug.md). 2026-11-30 on the app code of `46f9974`, after an idle-gated restart: three Pro runs through one app process (`8a7e66fe`, `c3a9bcf2`, `7f5878b7`), each in a new conversation, accepted asynchronously, seen `running` once and awaited to `success`, with `extended-pro` observed (`gpt-6-pro`), a receipt whose hash matches the saved response bytes, complete prompt delivery and a ready transcript. The prompts were general technical questions, not wiki notes. A failed read of the answer's mode that another read may cure is made again, up to three reads in all, and each failed read is recorded in `modeReadFailures` in `outputManifest` and `metadata.json`; no read failed in these runs, so the repeat has stub-test evidence only. [Evidence](probes/2026-11-30-answer-mode-read-repeats.md). 2026-11-18: the response wait counts a visible stop control as the reply's own unless the send found that same element, with the same label, on the page before Send; before this, a pre-send count of one on new project chats hid the reply's stop control and Pro answers were saved mid-stream. A blocking call whose connection ends before the response (as of Node 24.14, fetch gives up after 300 s without response headers, 301 s measured) now fails with an error naming the run id to wait on. Checked with stub tests only; the journey was not re-run. 2026-11-03: unverified answers record `modeVerificationReason` in `outputManifest` and `metadata.json`; checked with stub tests only, the journey was not re-run. 2026-10-28: filename-triggered native submitter failure reproduced, repaired and verified by an original-filename full Instant query after idle reload, with complete prompt delivery, matching saved-response receipt, ready transcript and owned-tab cleanup. Native Send contract fixtures also pass; the three-run Pro journey remains unverified. [Attachment query evidence](probes/2026-10-28-text-attachment-query.md). 2026-10-22: literal native composer replacement passed seven live staging cases with Send blocked; the full journey was not rerun. [Staging evidence](probes/2026-10-22-literal-prompt-staging.md). 2026-10-18: a staging refusal records `promptStaging` (prompt and composer lengths, and the first difference's prompt line and offset, the offset counted after whitespace folding on a rich-text composer) in the run record and returns it through MCP; checked with stub tests only, the journey was not re-run. 2026-10-14: prompts over 500 characters stage exactly after `0a4751c`, checked live with Send blocked; the journey was not re-run on that commit. [Evidence](probes/2026-10-14-long-prompt-line-order.md). 2026-10-14: one of three Pro runs completed through the default project after the refused-project fix, with confirmed `extended-pro`, a receipt and matching saved bytes; two runs remain. [Evidence](probes/2026-10-14-refused-project-routing.md). 2026-10-12: composer focus and prompt replacement pass native inherited-draft and overlapping-window checks with model requests blocked. [Composer evidence](probes/2026-10-11-response-mode-metadata.md#composer-replacement--2026-10-12). |
| `agentify_dot_talk` | LIVE-DOT | 2 | Personal Dot accepts outgoing text; durable delivery and a pre-send cursor return through MCP. | ❌ | 2026-10-28: shared adapter and refusal diagnostics passed local fixtures; live talk was not repeated. [Profile evidence](probes/2026-10-28-dot-primary-profile.md). 2026-10-20: native delivery-handle recognition repaired in fixtures; live talk was not rerun; [scope and evidence](probes/2026-10-20-dot-message-results.md) |
| `agentify_dot_read` | LIVE-DOT | 2 | Resumed reads preserve the caller position; limited batches and independent readers pass local fixtures. | ✅ | 2026-10-28: primary-profile discovery restored one production MCP read after the old sidebar marker disappeared; opaque cursor returned. Focused native/controller/HTTP/MCP tests passed. [Profile evidence](probes/2026-10-28-dot-primary-profile.md). 2026-10-20: complete text verified in both live MCP result representations; saved-key and older-conversation cursors also passed; [text probe](probes/2026-10-20-dot-message-results.md), [continuity probe](probes/2026-10-20-dot-binding-diagnostics.md) |
| `agentify_dot_wait` | LIVE-DOT | 3 | Available incoming posts return independently of task completion; caller cursors continue across batches. | ✅ | 2026-10-28: shared adapter and refusal diagnostics passed local fixtures; live wait was not repeated. [Profile evidence](probes/2026-10-28-dot-primary-profile.md). 2026-10-20: existing message text matched live read in both MCP result representations; successive batches and an unchanged tail cursor also passed; no new send; [text probe](probes/2026-10-20-dot-message-results.md), [continuity probe](probes/2026-10-20-dot-binding-diagnostics.md) |
| `agentify_research` | LIVE-RESEARCH | 2 | Two Deep Research runs finish with distinct conversations, canonical Markdown artifacts, matching `research-report` receipts, and byte-verified hashes. | ❌ | 2026-12-10: while an attached file is still uploading, ChatGPT keeps Send disabled; the send now waits up to 180 s for it to enable and otherwise fails `composer_submit_disabled` (HTTP 409, "Prompt not sent") instead of pressing Enter on the disabled composer. Checked with stub tests only; the journey was not re-run. 2026-11-18: the same response-wait change as `agentify_query`; stub tests only, the journey was not re-run. 2026-10-22: literal native composer replacement passed seven live staging cases with Send blocked; the full journey was not rerun. [Staging evidence](probes/2026-10-22-literal-prompt-staging.md). run `1e8e194b`: `research-report` receipt over the exported `deep-research-report.md` (hash matches). 1 of 2 repetitions |
| `agentify_read_page` | LOCAL-BROWSER | 2 | The owned tab returns non-empty ready-page text before and after navigation. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_read_conversation` | LIVE-CONVERSATION | 2 | Two warm captures return verified transcript paths; the second capture has the same normalized content when no turn changed. | ✅ | 2026-12-14: an incomplete read (`complete=false`) stays an MCP error but carries no inline preview, only its header and a line saying the capture saved at `transcriptPath` is incomplete; a caller's client had cut 10,158 characters out of the middle of such a preview. Checked with a stub test through MCP. A longer conversation read the same day returned `complete=false` with only its last 10 messages (BACKLOG `read-drops-leading-turns`); the journey was not re-run. 2026-12-13, on the app code of this change (started 22:47 PST, after the last edit): two MCP reads of a four-exchange standalone conversation by `chatUrl` returned `complete`, 8 messages and the same hash (`95d6b2b6`). The first-message wait now also holds while every mounted message is empty, after a read of that conversation found 6 message nodes on a page holding 117 characters and failed as drift; that state was not reproduced. [Evidence](probes/2026-12-13-render-stall-and-power-row.md). 2026-10-10: collapsed long user turn recovered through MCP twice with identical saved transcript hashes; [probe](probes/2026-10-10-collapsed-user-message-read.md). Earlier captures: `6ab4fab5` (14 turns), `690126b6` (400 turns), and file-card reads with hash `52780af7`. 2026-11-18: the result gained `servedUrl` and `structuredCaptureReason`, and a `chatUrl` read whose tab served another conversation now fails `read_location_mismatch` without saving; checked by deterministic tests, live journey not re-run since. |
| `agentify_download_conversation_artifacts` | LIVE-CONVERSATION | 1 | A selected inventoried file card is saved locally and its bytes match the generated sentinel content. | ✅ | `agentify-e2e-sentinel.txt` saved; bytes equal the sentinel line |
| `agentify_status` | LOCAL-BROWSER | 2 | Status identifies the same owned ready tab before and after navigation. | ✅ | `e2e-mcp-live-browser` receipt; 2026-10-12: fresh public status succeeded immediately after both shutdowns. [Restart evidence](probes/2026-10-11-response-mode-metadata.md#native-editing-and-immediate-restart--2026-10-12). |
| `agentify_stop_query` | LIVE-QUERY | 1 | A deliberately long owned run reaches `stopped`, records `stopRequested`, and releases its provider slot. | ✅ | run `dca4b9b9`: `stopped`, `stopRequested`, slot released |
| `agentify_list_runs` | LOCAL-OPERATIONS | 2 | Default listing includes active test runs and later excludes the archived test run; archived listing still includes it. | ✅ | archived `dca4b9b9` absent by default, present with `includeArchived` |
| `agentify_get_run` | LIVE-QUERY | 3 | One compact live snapshot and two terminal snapshots agree with the corresponding durable run revisions and omit replay payloads. | ✅ | 2026-10-11: compact live snapshots plus terminal saved-text checks for each fresh Pro run; actual modes and receipt hashes agree with durable records. [Evidence](probes/2026-10-11-response-mode-metadata.md#live-wiki-queries). |
| `agentify_wait_run` | LIVE-QUERY | 3 | Each wait returns only after a validated output manifest and includes the saved response markdown. | ❌ | 2026-12-13: the LIVE-QUERY journey cannot pass while Pro queries fail before Send (see `agentify_query`); and a wait on run `3bb52286` never returned because ChatGPT never rendered the finished answer in its tab; the reload added for that is under `agentify_query`. [Evidence](probes/2026-12-13-render-stall-and-power-row.md). 2026-10-11: fresh public stdio MCP waits returned each completed Pro answer; output bytes match its saved file and receipt hash. One connector wait lacked metadata; the new connection recovered without resending. [Evidence](probes/2026-10-11-response-mode-metadata.md#live-wiki-queries). |
| `agentify_image_gen` | LIVE-MEDIA | 1 | Thinking mode produces at least one locally saved image path. | ❌ | 2026-12-09: `model: "gemini"` now runs on the one-shot engine and has its own row under "One-shot sites" (✅ at `6133240`); this row covers ChatGPT, whose image path did not change, and its journey was not re-run. 2026-10-22: literal native composer replacement passed seven live staging cases with Send blocked; the full journey was not rerun. [Staging evidence](probes/2026-10-22-literal-prompt-staging.md). 2026-10-18: a staging refusal now returns `detail` and `promptStaging` lines instead of the bare `prompt_staging_failed`; refusal path only, checked with a stub test through `agentify_query`, the journey was not re-run. 2026-10-07, `59bc7ea`: Thinking image in confirmed Chat, decoded 1254×1254 PNG; [probe](probes/2026-10-07-chat-only-send-probe.md) |
| `agentify_import_selected_chatgpt_export` | CONTROLLED-LIBRARY | 2 | A deterministic dialog at the production picker contract selects a real ZIP; the exact MCP method grants and completes the import without returning the path or grant. | ✅ | `e2e-mcp-catalog-import` receipt |
| `agentify_import_chatgpt_export` | CONTROLLED-LIBRARY | 2 | A valid controlled one-use grant is consumed once per run and produces the expected complete import. | ✅ | `e2e-mcp-catalog-import` receipt |
| `agentify_list_chatgpt_imports` | CONTROLLED-LIBRARY | 2 | The disposable import appears after import and reflects its later reassignment state without archive paths or record text. | ✅ | `e2e-transcript-library` receipt |
| `agentify_reassign_chatgpt_import` | CONTROLLED-LIBRARY | 1 | The disposable import changes to the new profile scope, clears prior snapshots, and reports `changed: true`. | ✅ | `e2e-transcript-library` receipt |
| `agentify_verify_catalog_conversation` | CONTROLLED-LIBRARY | 2 | The exact MCP method receives a verified route outcome from the production route-verifier contract and persists the canonical route. | ✅ | `e2e-mcp-catalog-import` receipt |
| `agentify_list_chatgpt_catalog` | CONTROLLED-LIBRARY | 2 | The imported item is listed and its route is observed as verified after promotion. | ✅ | `e2e-mcp-catalog-import` receipt |
| `agentify_track_transcript` | LIVE-TRANSCRIPT | 1 | The exact owned conversation becomes one local source with the requested label, tags, key, and profile scope. | ✅ | image conversation `6ab77edc` tracked as a new source |
| `agentify_sync_transcript` | LIVE-TRANSCRIPT | 2 | Initial and post-continuation syncs finish complete; the second advances to a new snapshot. | ✅ | 2026-10-10: complete sync before and after long-prompt continuation; source advanced from two to four turns with changed content hash; [probe](probes/2026-10-10-collapsed-user-message-read.md). |
| `agentify_list_transcripts` | LIVE-TRANSCRIPT | 2 | The owned source is listed while tracked and absent after local forget. | ✅ | the forgotten source is absent, the file-card source present |
| `agentify_get_transcript` | LIVE-TRANSCRIPT | 2 | Two cursor-bound pages return whole structured turns with exact immutable citations and a stable snapshot. | ✅ | two cursor pages of whole turns with citations on one snapshot |
| `agentify_forget_transcript` | LIVE-TRANSCRIPT | 1 | Forget removes only the owned source and reports a recoverable local tombstone. | ✅ | test source forgotten with a recoverable tombstone |
| `agentify_navigate` | LOCAL-BROWSER | 1 | The owned tab reaches the requested allowed ChatGPT URL and reports the resulting URL. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_ensure_ready` | LOCAL-BROWSER | 2 | Cold and warm readiness calls both return ready for the owned tab. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_show` | LOCAL-BROWSER | 1 | The owned tab window is shown and the method returns success. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_hide` | LOCAL-BROWSER | 1 | The same window is minimized and the method returns success. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_tabs` | LOCAL-BROWSER | 3 | The owned tab is absent, then present exactly once, then absent after close. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_tab_create` | LOCAL-BROWSER | 1 | Creation returns a new owned tab with the requested key and mode intent. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_tab_close` | LOCAL-BROWSER | 1 | Closing the owned tab succeeds and later listing no longer contains its id. | ✅ | `e2e-mcp-live-browser` receipt |
| `agentify_list_watch_folders` | LOCAL-CONTEXT | 3 | Listing excludes the target before add, includes target and decoy exactly once, then excludes only the removed target. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_add_watch_folder` | LOCAL-CONTEXT | 1 | A run-owned private temporary directory is registered under the owned name. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_remove_watch_folder` | LOCAL-CONTEXT | 1 | The owned watch entry is removed while the caller-owned directory remains on disk. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_open_watch_folder` | LOCAL-CONTEXT | 1 | The owned watch directory is opened through the platform shell and the method returns success. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_scan_watch_folder` | LOCAL-CONTEXT | 3 | First scan indexes exact target and decoy bytes, second scan reports no duplicate, and a post-mutation scan reindexes only the target. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_save_bundle` | LOCAL-CONTEXT | 1 | An owned bundle persists its exact prefix and safe context path. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_list_bundles` | LOCAL-CONTEXT | 3 | Target and decoy appear after save; after restart and target deletion, only the decoy remains. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_get_bundle` | LOCAL-CONTEXT | 3 | Retrieval returns the exact target before restart and exact target plus decoy after restart. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_delete_bundle` | LOCAL-CONTEXT | 2 | Target deletion preserves the decoy; decoy deletion occurs only during owned cleanup. | ✅ | `e2e-mcp-local-state` receipt |
| `agentify_save_artifacts` | LIVE-MEDIA | 1 | Generic save records at least one latest assistant image or file for the owned media tab. | ✅ | 2026-12-09: with `mode` "images" or "all" (the default) it refuses Gemini and Kimi with `image_download_unsupported` before any tab is opened (stub tests, `tests/oneshot-http.test.mjs`). The ChatGPT journey was not re-run. image saved from the image conversation |
| `agentify_list_artifacts` | LIVE-MEDIA | 2 | Listing exposes the newly saved owned artifact and remains stable on the second read. | ✅ | lists the saved images and transcript. 1 of 2 reads |
| `agentify_open_artifacts_folder` | LIVE-MEDIA | 1 | The owned tab artifact directory opens through the platform shell and the method returns success. | ✅ | image tab folder opened |
| `agentify_open_run` | LOCAL-OPERATIONS | 1 | Reopening a completed owned run restores its saved conversation URL and reports the matching tab. | ✅ | 2026-10-11: each fresh Pro run reopened on its saved conversation URL; subsequent get returned identical saved answer bytes. [Evidence](probes/2026-10-11-response-mode-metadata.md#live-wiki-queries). |
| `agentify_retry_run` | LOCAL-OPERATIONS | 1 | Replay creates a new run with `retryOf` pointing to the owned original and finishes with its own receipt. | ❌ | 2026-12-14: a retry takes `modeIntent` to replay the run at another mode (ChatGPT `none` skips selection; a value naming no ChatGPT mode is refused `mode_intent_unsupported` before anything is reserved), so a run that failed before Send with "ChatGPT mode unavailable" is sent again without the caller resending its prompt. Checked with a stub test through HTTP; the journey was not re-run. 2026-12-10: while an attached file is still uploading, ChatGPT keeps Send disabled; the send now waits up to 180 s for it to enable and otherwise fails `composer_submit_disabled` (HTTP 409, "Prompt not sent") instead of pressing Enter on the disabled composer. Checked with stub tests only; the journey was not re-run. 2026-10-22: literal native composer replacement passed seven live staging cases with Send blocked; the full journey was not rerun. [Staging evidence](probes/2026-10-22-literal-prompt-staging.md). 2026-10-18: a staging refusal now returns `detail` and `promptStaging` lines instead of the bare `prompt_staging_failed`; refusal path only, checked with a stub test through `agentify_query`, the journey was not re-run. 2026-10-11: shared query finalization now retains confirmed downgraded answers. Fresh public retry check pending. [Native evidence](probes/2026-10-11-response-mode-metadata.md). |
| `agentify_recheck_run_mode` | LOCAL-OPERATIONS | 1 | Rechecking a finished run whose `modeVerification` is `unverified` sets `modeUsed` and `modeVerification: "observed"` with `modeRecheck` in both the run record and `metadata.json`, and returns both paths in `updatedPaths`. | ✅ | 2026-12-04 on the app code of `44eae1d`: a model slug that is a generation alone maps to Instant. Journey re-run through a stdio MCP server against the restarted Electron app: two `instant` runs recorded `unverified` (`model_slug_unrecognized`) each returned `changed: true`, `modelSlug: "gpt-6-2"`, `modeUsed: "instant"` and both paths; both files then held the same `modeRecheck`, and a second recheck of each returned `changed: false` and left both files byte-identical. [Evidence](probes/2026-12-04-instant-answer-model-slug.md). 2026-11-30 at `46f9974`: the recheck's read repeats as a query's does, and a successful recheck keeps the run's `modeReadFailures`. Journey re-run through a stdio MCP server against the reloaded Electron app: one `extended-pro` run recorded `unverified` (`conversation_body_unreadable`) returned `changed: true`, `modelSlug: "gpt-6-pro"`, `modeUsed: "extended-pro"` and both paths; both files then held the same `modeRecheck` and the saved `modelUsed`, and a second recheck returned `changed: false` and left both files byte-identical. The first read succeeded, so the repeat did not run live. [Evidence](probes/2026-11-30-answer-mode-read-repeats.md). 2026-11-03 at `2590fa7`: through a stdio MCP server against the reloaded Electron app, four `extended-pro` runs recorded `unverified` between 2026-10-18 and 2026-10-29 (other callers' runs, not LIVE-QUERY runs, none of which was unverified) each returned `changed: true`, `modelSlug: "gpt-6-pro"`, `modeUsed: "extended-pro"` and both paths; both files then held the same `modeRecheck`, the label lost "mode unverified", the two receipt hashes known from before (`bf8abd9e…`, `816aec3b…`) were unchanged, and a repeat call returned `changed: false`. |
| `agentify_archive_run` | LOCAL-OPERATIONS | 1 | Archiving the owned run sets `archivedAt` and changes default versus archived listing visibility. | ✅ | `dca4b9b9` archived |
| `agentify_download_images` | LIVE-MEDIA | 1 | The latest assistant image is downloaded to a local path and is a decodable non-empty image file. | ✅ | 2026-12-09: on a Gemini tab it returns `image_download_unsupported` through MCP (checked live, nothing sent to Gemini); a Gemini image run saves its own images. Since `5e80478` the refusal comes before any tab is opened (stub test). The ChatGPT journey was not re-run. 1254×1254 PNG from the image reply |
| `agentify_shutdown` | LOCAL-ADMIN | 1 | The desktop exits cleanly; a later authenticated MCP method starts a different server id. | ✅ | 2026-11-30 at `46f9974`: `e2e-mcp-local-state` receipt verified again, 12 of 12 assertions, once the script compared the listed methods with the catalog and not with a stale count of 47; a public shutdown of the idle app was followed by a status call under a new server id. [Evidence](probes/2026-11-30-answer-mode-read-repeats.md). `e2e-mcp-local-state` receipt; 2026-10-12: immediate public status relaunched twice while the old process was still exiting. New server identities verified. [Restart evidence](probes/2026-10-11-response-mode-metadata.md#native-editing-and-immediate-restart--2026-10-12). |
| `agentify_rotate_token` | LOCAL-ADMIN | 1 | Rotation succeeds; the old token receives 401 and a fresh MCP connection succeeds with the new token. | ✅ | `e2e-mcp-local-state` receipt |

## One-shot sites

`agentify_query` on the one-shot engine has one row per site. It is still a single
method in the matrix above, whose row covers ChatGPT.

| Site | Journey | Observable pass condition | 2026-11-18 | Evidence |
|---|---|---|---|---|
| Gemini | LIVE-ONESHOT | As LIVE-ONESHOT, `modeIntent: pro` on a free account, `code` on Google AI Pro (its `deeper` answered every attached-file question with an error on 2026-12-08). | ✅ at `4266f50`; re-run due on the current code | run `de740698` at `4266f50`, through public MCP: success, 8 of 8 attachments matched, delivery complete, receipt-backed answer (6,694 chars), tool use `none` (the account ran no web search). Its label read "mode downgraded" because the Pro option's model line became a quota notice; fixed in `e3e8902`. Its file citations predate `e3e8902`, so its `sources.json` is empty. Later commits changed the Gemini path, so the row is due a re-run with the eight-file case. At `8933fc6` the 2-file probe passed through public MCP on `thinking` (run `e92da7f2`, 40.2 s): mode confirmed ("Solves complex problems", 4 Hydrogen Thinking), both files matched, delivery complete, receipt-backed answer, the two cited files saved in `sources.json` as file sources, tool use `none` (no web page cited, empty sources list, no thinking panel). Refusal `ba420409`. [Probe](probes/2026-11-18-oneshot-gemini-kimi-live.md) |
| Gemini images | LIVE-ONESHOT-IMAGE | As LIVE-ONESHOT-IMAGE, on Google AI Ultra, with the page's mode and with `fast`. | ✅ at `6133240` (2026-12-09) | Five runs through public MCP, each `success` with an `image-output` receipt and one saved 2720×1530 JPEG whose size and SHA-256 matched the file: `ad55e58e` at `14c54e6`, `5703d6c8`, `2b02eb44`, `f18c9242` (reference image attached, matched by its tooltip name) and `c97ced69` (`fast`) at `00fbfd8`; 35–65 s per run, downloads 1.4–1.9 s, image model "Nano Banana 3" in each. Two runs stopped before typing with nothing sent: `36dd18ed` on a hidden tab (then misnamed `image_tool_not_found`; now reported as a menu that did not open, with `pageVisibility`) and `f4385403` (a dropped click, retried since `00fbfd8`). After download captures began taking turns (`00c628d`), `b33decd9` at `3005272` saved a 2720×1530 JPEG in 46.7 s (download 1.74 s). `6a54cdd6`, on an earlier form of `16c1252` that dropped only other tabs' main-frame downloads, saved one in 42.1 s; on its open tab Gemini's full-size download was found to start in an out-of-process iframe, which `16c1252` covers. On the final code, `0033eee7` at `6133240` saved a 2720×1530 JPEG in 38.1 s (download 1.57 s); its download came from an iframe of the Gemini page created at the click, and the owner lookup named the Gemini tab. `image_not_generated`, `image_download_failed` (including `capture_busy`) and the rate-check page were not seen live; stub-page tests only. [Probe](probes/2026-12-09-gemini-image-generation.md) |
| Kimi | LIVE-ONESHOT | As LIVE-ONESHOT, with the strongest model the account is served. | ❌ | No Weiss answer: the free test account was refused every model under load (`8d4052de`, `2d2b4546` and `a7b2047e`, the last at `0ca879d`, are `send_refused` with Kimi's notice), and the one model that took the case ran past the then-hard 30-minute deadline (`47f16869`, fixed in `7ef19c6`). Re-run on an account Kimi serves. The only Kimi answer is the 2-file probe `25836d92` at `4797c63` (HTTP, Instant), before most of the current engine: success with a receipt-backed answer; both files were recorded as matched by name, though the chips showed "probe-brief PDF 622 Bytes" (the matcher of that commit labeled a stem match "name"); `sources.json` holds one inline-link source. The page also showed one web search and a Reference panel citing Britannica; neither was saved, because the run predates `tool_use.json` and the Reference-panel reader. At `8933fc6` the 2-file probe on Instant was refused three times after Kimi took the prompt (`704dda68`, `32fced69`, `60346b4d`: `send_refused`, `failureStage: after_send`, capacity notice), so no tool use was saved; each run's two files were found inside the composer's attachment area before Send. Refusal `4b47ce0e`. [Probe](probes/2026-11-18-oneshot-gemini-kimi-live.md) |

## Evidence rule

Every run receipt records the exact command, git SHA and dirty state, exercised entry
and digest, fixture identity, returned status, referenced artifact paths or hashes,
cleanup, and one of `verified`, `product-fail`, `oracle-defect`, `fixture-gap`,
`env-gap`, `driver-gap`, or `flake`. Desktop receipts additionally record the Electron
binary, build, driver, window, launch sessions, and persistence observation.

## Current evidence — 2026-09-26

All 47 methods passed on 2026-09-26, on the code of the commit that updates this table
(base `e86710e`), in the maintainer's authenticated ChatGPT session. Two rows ran
fewer repetitions than the matrix asks: Deep Research once (the matrix asks twice)
and `agentify_list_artifacts` one read (the matrix asks for a second, stable read).

- Local receipts, all `verified` at `e86710e` with a clean tree:
  `node scripts/e2e-mcp-local-state.mjs`, `node scripts/e2e-mcp-catalog-import.mjs`,
  `node scripts/e2e-transcript-library.mjs`, `node scripts/e2e-mcp-live-browser.mjs`.
- Live runs, all on new keys and closed afterwards: file-card query `dc1de8ed`, its
  continuation `8136f506` and retry `ec98be2e`; stopped run `dca4b9b9`; Deep Research
  `1e8e194b`; image generation `670b80bc`.
- `npm test`: 923 tests passed.

What had broken on ChatGPT's page since the last full pass (2026-08-30), and is fixed:
answers and whole-conversation reads (the search-unit message markup, ADR 0015); file
cards (named "Open preview of <file>" with the bare name in a title; no turn
position); image replies (a bare id container after the role heading); the mode
trigger label ("Select ChatGPT model thinking effort" + level) that read as Thinking;
moving the effort slider down; the composer "+" menu (a floating overlay of
`[data-list-navigation-item]` buttons); Deep Research selection (an app-mention token in
the prompt), its report (an MCP app frame on a generic `mcp-app-<hash>` sandbox host,
nested `#root` document), and its "started working" reply, which is not the report.
Evidence for the markup: `docs/probes/2026-09-26-search-unit-markup-probe.md`.

### Remaining acceptance limitations

- The catalog methods pass through contract fixtures: the native macOS picker and live
  ChatGPT route navigation remain unautomated.
- An image reply's `text` is the gallery's button label ("Edit"), and a Deep Research
  run's short `detail` preview carries the report frame's counter digits. The saved
  image and report files are correct.
- The compatibility health (`agentify_status` `compatibility`) reports `degraded` for
  an image-only conversation: its assistant anchor resolves through the image-reply
  branch, and the contract allows one canonical branch per anchor.
