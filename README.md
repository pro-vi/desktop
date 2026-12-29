# Agentify Desktop

Agentify Desktop is a local-first control center for AI work: connect your real, logged-in AI subscriptions to your MCP-compatible CLI tools, all on your own machine.

### Why teams keep it open
- `🌐` **Real browser sessions, real accounts**: automate the web UIs you already use, without API-key migration.
- `🔌` **MCP-native integration**: works with Codex, Claude Code, OpenCode, and other MCP-capable clients.
- `🧵` **Parallel tabs for parallel work**: run multiple isolated workflows at once using stable tab keys.
- `📎` **Practical I/O support**: upload files, save generated images/files locally, and reattach them in later prompts.

## Supported sites
**Queried and read:** Agentify sends your prompts and files, and reads the answers.
- ChatGPT: `chatgpt.com`
- Gemini: `gemini.google.com`
- Kimi: `www.kimi.ai` (international accounts) and `www.kimi.com` (mainland China accounts), one app on two sites with separate sign-in. No Kimi run on the [current engine](#unified-multi-provider-engine-chatgpt-gemini-and-kimi) has answered yet.

**Manual only:** open these in Agentify, sign in and use them by hand. Your MCP client can read the page with `agentify_read_page`; a prompt for one of them is refused with `site_not_queryable`.
- Perplexity: `perplexity.ai`
- Claude: `claude.ai`
- Google AI Studio: `aistudio.google.com`
- Grok: `grok.com`

## CAPTCHA policy (human-in-the-loop)
Agentify Desktop does **not** attempt to bypass CAPTCHAs or use third-party solvers. If a human verification appears, the app pauses automation, brings the relevant window to the front, and waits for you to complete the check manually.

## Requirements
- Node.js 22.12 or later
- On a Mac, macOS 13 or later
- MCP-capable CLI (optional, for MCP): Codex, Claude Code, or OpenCode

## Quickstart (macOS/Linux)
Quickstart installs dependencies, auto-registers the MCP server for installed clients (Codex/Claude Code/OpenCode), and starts Agentify Desktop:

```bash
git clone git@github.com:agentify-sh/desktop.git
cd desktop
./scripts/quickstart.sh
```

Debug-friendly: show newly-created tab windows by default:
```bash
./scripts/quickstart.sh --show-tabs
```

Foreground mode (logs to your terminal, Ctrl+C to stop):
```bash
./scripts/quickstart.sh --foreground
```

Choose MCP registration target explicitly:
```bash
./scripts/quickstart.sh --client auto     # default
./scripts/quickstart.sh --client codex
./scripts/quickstart.sh --client claude
./scripts/quickstart.sh --client opencode
./scripts/quickstart.sh --client all
./scripts/quickstart.sh --client none
```

## Manual install & run
```bash
npm i
npm run start
```

The Agentify Control Center opens. Use it to:
- Show/hide tabs (each tab is a separate window)
- Create tabs for any of the [supported sites](#supported-sites)
- Tune automation safety limits (governor)

Sign in to your target vendor in the tab window.

If your account uses SSO (Google/Microsoft/Apple), keep **Settings → Allow auth popups** enabled in the Control Center. ChatGPT login often opens provider auth in a popup, and blocking popups can prevent login from completing.

## Browser backend choice
Agentify Desktop now supports two browser backends:

- `electron` (default): embedded windows managed directly by Agentify.
- `chrome-cdp`: launches/attaches a real Chrome-family browser via the Chrome DevTools Protocol.

If Google/Microsoft/Apple SSO is fighting Electron, switch to **Settings → Browser backend → Chrome CDP**, save, then restart Agentify Desktop.

`chrome-cdp` notes:
- Uses a managed browser profile at `~/.agentify-desktop/chrome-user-data/`
- Default remote debugging port is `9222`
- Prefers your local Chrome install, but also works with Chromium / Brave / Edge
- Uses real browser login flows, which is the main reason to choose it
- With the isolated profile, Chrome starts with background throttling off, so a run's window keeps taking clicks and drawing pages while other windows cover it; `Existing Chrome profile` leaves your own Chrome as it is

Profile options in the Control Center:
- `Agentify isolated profile` (default): safest and most predictable
- `Existing Chrome profile`: reuses your normal Chrome session/profile

If you choose `Existing Chrome profile`, fully quit regular Chrome first, then start Agentify Desktop. If Chrome is already using that profile, Agentify will fail fast with a hint instead of attaching to the wrong browser state.

## First Useful Workflow
This is the simplest real workflow to prove the product is doing something useful.

1. Start Agentify Desktop:
```bash
npm i
npm run start
```

2. In the Control Center:
- set `Browser backend` to `Chrome CDP`
- keep `Chrome profile mode` as `Agentify isolated profile`
- optionally set `Default ChatGPT project URL` for normal chats
- keep `Default ChatGPT mode intent` on `Pro` for normal deep-reasoning chats
- set `Default image project URL` if image requests should always land on a separate Instant/Thinking project
- keep `Default image key` on its own tab namespace so image-mode UI state never bleeds into normal chat tabs
- click `Save`
- restart Agentify Desktop if you changed the backend

3. Click `Show default`, then sign in to ChatGPT in the browser window.

4. Register the MCP server in your CLI. For long waits, [set the Codex tool timeout](#codex) after registration.

Codex:
```bash
codex mcp add agentify-desktop -- node /ABS/PATH/TO/desktop/mcp-server.mjs
```

Claude Code:
```bash
claude mcp add --transport stdio agentify-desktop -- node /ABS/PATH/TO/desktop/mcp-server.mjs
```

5. In your MCP client, run this exact workflow:

Prompt:
```text
Create or reuse an Agentify tab with key repo-triage.
Use ChatGPT to answer this:
"Summarize the architecture of this repo in 8 bullets, then list the top 3 risky areas to change first."
Return the answer and keep the tab key stable for follow-ups.
```

6. Follow up in the same tab:

Prompt:
```text
Use the existing Agentify tab key repo-triage.
Ask for a test plan for changing one of those risky areas.
Return the plan as a short checklist.
```

That proves the core loop:
- keep a persistent logged-in web session
- call it from Codex / Claude Code over MCP
- reuse the same tab/session across multiple requests

### Continue a supplied ChatGPT conversation

Use `chatUrl` when a coding agent should continue an existing ChatGPT conversation without routing the reply into Agentify's default ChatGPT project:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "chatUrl": "https://chatgpt.com/share/CONVERSATION_ID",
    "prompt": "Continue from this context and produce the implementation plan."
  }
}
```

`chatUrl` accepts an owned `https://chatgpt.com/c/...` conversation or a `https://chatgpt.com/share/...` snapshot. It is mutually exclusive with `projectUrl` and takes precedence over saved/default project routing. When replying to a shared snapshot, ChatGPT creates a private copy in the signed-in account; Agentify captures that new `/c/...` URL and binds follow-ups to it. If no key is supplied, Agentify derives an isolated stable key from the URL instead of reusing the default project tab.

#### Reply by run ID with selected files

For a new message in a confirmed chat, put the text and run ID together inside `prompt`. This appends at the end of the chat, including any turns added since that run. Only the new prompt, context and uploads go out. A retry sends an earlier prompt again, to the chat it was for, or to a new chat if it was to start one. That can duplicate it.

```js
agentify_query({
  prompt: {
    text: "Does the revised retry logic fit the stated limits?",
    replyToRunId: runId,
    contextSelections: [
      { path: "src/client.ts", diff: "head" },
      { path: "docs/limits.md", section: "Retry policy" },
      { path: "tests/retry.ts", startLine: 40, endLine: 58 }
    ]
  },
  attachments: ["timings.csv"],
  fireAndForget: true
})
```

Pass the **new** ID to `agentify_wait_run({ runId: newRunId })`. Omit `key`, `tabId`, `model`, `chatUrl`, `projectUrl` and `liveSourceId` when using `replyToRunId`. Picker controls such as `modelIntent` remain available. The parent must be a successful, unarchived query or research run with a verified answer and an owned chat URL matching its receipt. A stale binding, different account slot, or redirect to another chat stops the operation. Check `failure.submission` before retrying a failed send.

Use plain `prompt: "…"` for ordinary requests. To send excerpts to a new chat or start research with them, pass `prompt: { text, contextSelections }`. To follow up without excerpts, pass `prompt: { text, replyToRunId }`. Repeat a path for multiple excerpts. Each entry names one required selection.

| Field | Included text |
| --- | --- |
| `startLine`, optional `endLine` | One line or an inclusive range, numbered from 1. |
| `section` | Exact, case-sensitive Markdown heading text. Includes the heading and nested sections up to the next heading at the same or a higher level. The document must fit in 2,000,000 bytes. |
| `diff` | A single tracked file’s patch. `unstaged` compares the working tree with the index, `staged` compares the index with HEAD, and `head` combines both. Requires Git. Files with Git filter attributes are refused. |

Missing, ambiguous, empty or over-budget selections stop the request before a tab opens. Excerpts are inline text. Use `attachments` for full uploads, and avoid also including an excerpted file through `contextPaths`, a bundle or an upload. A reply by run ID or a request with selections records upload hashes. A retry reuses saved excerpts and refuses changed uploads. When the browser cannot inject verified bytes, it cannot fall back to reopening the upload by pathname.

For MCP, relative paths resolve from the folder your client starts the MCP server in. After updating, reconnect clients that run `mcp-server.mjs`; for those that [share one server](#one-server-for-every-session-macos-and-linux), run `npm run mcp:stop`. Keep `replyToRunId` and `contextSelections` inside `prompt` so an older MCP server rejects the request. The MCP server at `8aa6898` silently dropped unfamiliar top-level fields and could send the string prompt to a different chat.

For direct HTTP calls, use `POST /query/compose` or `POST /research/compose` with **absolute paths**, a **string** `prompt` and the selectors as separate top-level fields. Run-ID replies use the query route only. Older Desktop versions reject these dedicated routes.

### First artifact workflow
This is the fastest way to prove the image/file pipeline is useful.

1. Generate something in a stable tab:

Prompt:
```text
Use tab key sprite-lab.
Generate a simple 2D pixel-art robot sprite on a transparent background.
Give me 3 variations.
```

2. Save the latest generated outputs to disk:

```json
{
  "tool": "agentify_save_artifacts",
  "arguments": {
    "key": "sprite-lab",
    "mode": "images",
    "maxImages": 3
  }
}
```

The response includes local file paths. You can immediately reuse one of them in the next step.

3. Reattach one of the returned paths to generate and save a variation in one call:

```json
{
  "tool": "agentify_image_gen",
  "arguments": {
    "key": "sprite-lab",
    "prompt": "Take the attached sprite and create a damaged version with one broken eye and darker metal.",
    "attachments": [
      "/ABS/PATH/FROM/PREVIOUS/STEP/sprite.png"
    ],
    "maxImages": 3
  }
}
```

agentify_image_gen uploads every attachment before sending the image prompt, then saves the generated images automatically and returns their local paths. Relative attachment paths are resolved from the folder your client starts the MCP server in.

4. If you want the folder in Finder/Explorer:

```json
{
  "tool": "agentify_open_artifacts_folder",
  "arguments": {
    "key": "sprite-lab"
  }
}
```

That proves the artifact loop:
- generate in a real web session
- save locally without manual browser downloads
- reuse the saved file path in the next MCP prompt

If your normal ChatGPT workflow uses a Pro-only project, keep image generation on a separate key or project. `agentify_query`, `agentify_image_gen`, and `agentify_tab_create` accept a ChatGPT `modeIntent` (`extended-pro`, `thinking`, or `instant`) as a first-class routing hint, and `agentify_retry_run` takes one to replay a run at another mode. These stable API names map to levels on the model menu's Power slider: `extended-pro` selects **Pro**, `thinking` selects **Medium**, and `instant` selects **Instant**. How many levels there are, and which model each uses, depends on the menu and the model selected. The menu shared with Work has two levels named Medium, and `thinking` takes the lower one (6.2 Sol). Normal ChatGPT keys use their explicit/saved/default Agentify project URL for text requests. Image-generation calls honor the dedicated image key/project path without overwriting normal keyed chat routing. `agentify_query` also accepts explicit per-query `modelIntent` (any live model label discovered via `agentify_provider_options`, including View 2 primary and `Older models` entries), `effort`, `surface`, and `fast`; the unified two-view picker confirms every requested axis before sending and fails closed (`model_intent_unsupported`, `effort_intent_unsupported`, `picker_intent_ambiguous`, `surface_incompatible_with_model`, `fast_toggle_unsupported`, `account_limited`, or `picker_confirmation_failed`) with live `availableOptions` rather than silently dropping a pin. If the completed answer's own message metadata names a different mode, the run fails with `mode_intent_activation_failed` and keeps the saved answer; if that metadata cannot be read, after up to three reads, the run succeeds with `modeVerification: "unverified"`, a `modeVerificationReason`, and each failed read in `modeReadFailures`. `modelIntent` is intentionally not accepted by `agentify_tab_create` or image-generation requests so per-query model pins never become sticky project/key defaults.

### Wait for a verified answer

Keep the `runId` from `agentify_query` with `fireAndForget: true` or from
`agentify_research`, which already runs in the background. Call once and
omit `timeoutMs` for a continuous wait.

```js
agentify_wait_run({ runId, answerOnly: true })
```

The default excerpt covers up to 384 UTF-16 units. Look for `answerVerified: true`
or the text line `verified=start..end/total`. Read the warnings, including
any incomplete prompt delivery. If the marker is missing, check that your MCP
server supports `answerOnly` and reconnect. An older server can ignore this option.

If you know the run ID and want a specific detail, put the search inside
`answerOnly`. Use `agentify_get_run` for a finished run. A single
`agentify_wait_run` can wait for completion and search the saved answer.

```js
agentify_get_run({ runId, answerOnly: { search: "retry interval" } })
agentify_wait_run({ runId, answerOnly: { search: "retry interval", occurrence: "last" } })
```

Read `answerVerified: true` and `answerMatch` in the structured result.
A verified `null` means the requested phrase, occurrence or exact
position was absent. A missing field leaves the search unconfirmed.
A changed or unavailable file returns an error. Search works on archived
runs and needs no chat URL or transcript.

Search is a case-insensitive literal of up to 384 UTF-16 units. Add
`flexibleWhitespace: true` inside `answerOnly` for changed spacing or line
breaks. Matches count from one, including overlaps. The first match is the
default. Pass a number or `"last"` as `occurrence`, or pass an exact
`matchStart`. Keep the phrase and spacing mode when following a hit.

```js
const hit = result.structuredContent.answerMatch
if (hit?.nextMatchStart !== undefined) {
  agentify_get_run({
    runId, answerOnly: { search: "retry interval", matchStart: hit.nextMatchStart }
  })
}
```

`hit.text` starts at `hit.textStart`. The match spans
`[hit.matchStart, hit.matchEnd)` in the original answer. If
`hit.matchTruncated` is true, repeat the same search and spacing mode with
`matchStart: hit.matchStart` and a larger top-level `maxOutputChars`.
The width must fit the phrase after any whitespace folding. Use an exact
run ID without surrounding spaces. Reserve `textStart` for range reads
with `answerOnly: true`.

For raw `POST /runs/get`, use `view: "answer-match"` and `compact: true`.
Put `runId`, `search` and any optional selectors or size limit at the
top level. Omit `answerOnly`. Check that `answerMatch` is present
before interpreting the result on an older Desktop.

Set `maxOutputChars` between 2 and 1,000,000 to choose the size. Each read
checks the whole file, so request enough for your task. For range reads,
continue while `outputTruncated` is true. The JavaScript end offset is
`textStart + outputText.length`, which counts a whole surrogate pair when a
character needs two units.

```js
agentify_get_run({ runId, answerOnly: true, textStart: end, maxOutputChars: 1_000_000 })
```

Use `agentify_wait_run({ runId })` for file paths, images, transcript status
or diagnostics. It includes up to 2,000 units by default. Set `includeOutputText: false`
to omit the answer body. Ordinary waits can also carry output with an **error**
when the answering mode differed from the requested mode. A compact wait
returns the failure and submission state for that case. Its reason can quote
the page, so read it with `agentify_get_run`.

On the updated Desktop, successful reads check the entire saved file against
its receipt before returning text. A changed, unavailable or withheld answer
returns an error. Check that the original capture looks complete too.
After upgrading, finish active runs before restarting Desktop, then reconnect
the MCP client. Restarting MCP alone leaves the running Desktop unchanged.

Cancelling a wait or reaching a caller deadline leaves the provider run alone.
Resume with the same ID. On failure, check `submission` before resending.
Only `not-submitted` rules out a duplicate. Use `agentify_get_run` for a single
status check.

For a client with a shorter tool deadline, [configure Codex](#codex) or run the standalone waiter from the checkout.

```bash
npm run wait-run -- <runId>
```

The waiter exits `0` only for receipt-backed success, after the response artifact has been written, read back, hashed, and registered. It exits `2` for provider/error failure, `3` for an explicit stop, and `4` when an app restart interrupted observation. `--timeout-ms N` applies only to that waiter and never cancels or changes the provider run.

The response observation timeout is soft for service-owned queries: the run remains `running` in `reconciling_response` while Agentify continues listening in the original provider tab. Completed query responses are persisted under the run's `outputManifest` and proven by `completionReceipt`. Electron restart does not yet reattach that browser observer; live survivors are marked `interrupted` rather than falsely failed or successful.

### First codebase review workflow
Use this when you want the model to read particular files without copy/pasting them.

1. Name the files to pack into the next query:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "key": "repo-review",
    "prompt": "Summarize these modules in 8 bullets and list the top 3 risky changes.",
    "contextPaths": [
      "/ABS/PATH/TO/repo/package.json",
      "/ABS/PATH/TO/repo/src/render.ts",
      "/ABS/PATH/TO/repo/src/state.ts"
    ]
  }
}
```

`contextPaths` takes files only. A folder, or a symbolic link to one, is refused with `context_path_is_folder` before a tab opens, so a folder cannot bring files you did not name (a project's `.env`, say) into the prompt. A symbolic link to a file is not followed and packs nothing. To send part of a file, use `prompt.contextSelections`; to upload a file whole, use `attachments`.

2. Inspect the returned `packedContextSummary` in the tool result.

It tells you, at a glance:
- which paths were named
- how many files were scanned, left-out ones included
- which text files were inlined, and which of them were cut to fit (`truncatedFiles`)
- which requested limits were held to their caps (`clampedLimits`)
- which files were auto-attached
- which files were left out and why (links, and files past `maxContextFiles`, are not listed)

3. If the first pass is too large or too small, set the budget explicitly:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "key": "repo-review",
    "prompt": "Focus only on the rendering pipeline and state management.",
    "contextPaths": [
      "/ABS/PATH/TO/repo/src/render.ts",
      "/ABS/PATH/TO/repo/src/state.ts"
    ],
    "maxContextChars": 60000,
    "maxContextFiles": 40,
    "maxContextChunkChars": 4000,
    "maxContextChunksPerFile": 2,
    "maxContextInlineFiles": 12,
    "maxContextAttachments": 6
  }
}
```

4. Reuse the same tab key for follow-ups:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "key": "repo-review",
    "prompt": "Now give me a safe refactor plan for the top risky file."
  }
}
```

A tab nobody has used for 15 minutes is closed, because a hidden window keeps rendering until it is. The key keeps its conversation: the next `agentify_query` with it opens a new tab on the same thread. For a Gemini or Kimi key pass `model` too, or the prompt goes to ChatGPT. `agentify_research` and `agentify_read_page` also reopen the thread, for ChatGPT keys only. `agentify_read_conversation` does not: give it the thread's `chatUrl`. A `tabId` from an earlier result stops resolving once its tab closes, so address follow-ups by `key`.

That proves the codebase loop:
- name the files
- let Agentify inline the text files and auto-attach binaries/images
- inspect what it included vs left out
- keep the same live session for follow-up questions

### Watch-folder ingestion workflow
Use this when you want a dead-simple local drop zone.

1. Open the default inbox folder:

```json
{
  "tool": "agentify_open_watch_folder",
  "arguments": {}
}
```

2. Drop files into that folder from Finder/Explorer or another local tool.

3. Agentify will index them automatically. If you want to force it immediately:

```json
{
  "tool": "agentify_scan_watch_folder",
  "arguments": {}
}
```

4. List the ingested files and reuse their paths:

```json
{
  "tool": "agentify_list_artifacts",
  "arguments": {
    "limit": 20
  }
}
```

Then pass one of the returned `path` values into the next `attachments` array.

You can also add your own watched folders:

```json
{
  "tool": "agentify_add_watch_folder",
  "arguments": {
    "name": "sprites",
    "folderPath": "/ABS/PATH/TO/sprites"
  }
}
```

List them:

```json
{
  "tool": "agentify_list_watch_folders",
  "arguments": {}
}
```

Remove one later:

```json
{
  "tool": "agentify_remove_watch_folder",
  "arguments": {
    "name": "sprites"
  }
}
```

### Reusable context bundle workflow
Use this when you keep sending the same files, screenshots, and instruction prefix.

1. Save a bundle once:

```json
{
  "tool": "agentify_save_bundle",
  "arguments": {
    "name": "repo-review",
    "promptPrefix": "You are reviewing this repository for safe incremental changes. Be concrete and concise.",
    "contextPaths": [
      "/ABS/PATH/TO/repo/src/auth.ts",
      "/ABS/PATH/TO/repo/package.json"
    ],
    "attachments": [
      "/ABS/PATH/TO/repo/docs/architecture.png"
    ]
  }
}
```

2. Reuse it later in a normal query:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "key": "repo-review-chatgpt",
    "bundleName": "repo-review",
    "prompt": "Find the riskiest auth-related change points and propose the smallest safe refactor plan."
  }
}
```

3. If needed, add extra one-off context on top of the bundle:

```json
{
  "tool": "agentify_query",
  "arguments": {
    "key": "repo-review-chatgpt",
    "bundleName": "repo-review",
    "promptPrefix": "Prioritize fixes we can ship today.",
    "contextPaths": [
      "/ABS/PATH/TO/repo/src/new-module.ts"
    ],
    "prompt": "Update the plan with the new module included."
  }
}
```

Good next workflow:
- create separate keys like `cmp-chatgpt`, `cmp-gemini`, `cmp-kimi`
- send the same architecture prompt to each
- compare answers before making changes

Optional overrides:
```bash
AGENTIFY_DESKTOP_BROWSER_BACKEND=chrome-cdp npm run start
AGENTIFY_DESKTOP_CHROME_DEBUG_PORT=9333 npm run start
AGENTIFY_DESKTOP_CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run start
```

Equivalent CLI flags:
```bash
npm run start -- --browser-backend chrome-cdp
npm run start -- --chrome-debug-port 9333
npm run start -- --chrome-binary "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

### A second instance for benchmark runs

```bash
npm run bench        # Electron app on state dir ~/.agentify-bench, port 47811
npm run mcp:bench    # MCP server bound to that state dir
```

The bench instance has its own state dir, so its own token, sign-ins, settings, run records and provider slots. The limit of one app applies to each state dir separately, so the bench runs beside the default instance. If port 47811 is taken it takes the next free one; `~/.agentify-bench/state.json` holds the port in use and `~/.agentify-bench/token.txt` the token. An MCP server started with `npm run mcp:bench` starts the bench app itself when it is not running, on a random port. The Chrome backend flags above work here too, and keep their profile in `~/.agentify-bench/chrome-user-data/`.

### Unified multi-provider engine (ChatGPT, Gemini, and Kimi)

ChatGPT, Gemini, and Kimi use `ProviderCore` for tab ownership, sending, and answer verification. Each adapter in `providers/<vendor>/` checks the page for evidence specific to that provider. `ChatGPTController` extends the core for ChatGPT compatibility checks, Deep Research, Dot messages, and downloads (ADR 0020).

- **List of chats (`agentify_list_conversations`, `POST /conversations/list`), Gemini only:** the chats in Gemini's sidebar, in its order, each with its title, `chatUrl`, position and `pinned` (`null` when the page marks no chat). The latest is the first that is not pinned; pass its `chatUrl` to `agentify_read_conversation`. `search` looks for text in the titles that are loaded, and `limit` is 20 unless you set it (at most 100). The sidebar loads in parts, so `mayBeIncomplete` says when older chats can be missing. A chat whose link the page does not name, or that the page hides in the list, is left out, its place is in `unreadablePositions`, and `latestMayBeLeftOut` says when the latest can be missing. The tool reads a tab of its own, which is closed like any other after 15 minutes without use. It loads that page again when it is older than a minute, but not while it shows a sign-in, a check, a question that was asked there or another page, or while words stand in the prompt box of the window in front. A draft in that tab is lost when another window is in front. `pageAgeSeconds` says how old the page is: a chat started elsewhere since then is missing. `keptBecause` says why an old page was not loaded again. To list another account, pass the `key` or `tabId` of a Gemini tab that is open on it; that tab is read as it is. The tool sends nothing and opens no chat. When no chat can be read, it says why: `conversations_signed_out`, `conversations_page_blocked`, `conversations_not_loaded`, `conversations_none_shown` or `conversations_page_changed`. A page that is not as expected comes with a `structure` report: counts, and names from fixed lists, without titles, ids or addresses. Over HTTP, `report: true` adds it to a list that could be read. The tool never says that an account has no chats. `conversations_none_shown` means that the list was open with nothing in it, and a list that failed to load looks the same.
- **Live picker discovery (`agentify_provider_options`, `POST /provider-options`):** read-only discovery of available models (including ChatGPT's View 2 models and `Older models` submenu, Gemini's Base UI models + `Thinking level`, and Kimi's models + `Thinking effort`), conditionally compatible effort/slider steps, workspace surfaces (`chat` / `work`), and tools (ADR 0021). If a picker fails with `pageVisibility: hidden`, show that tab and retry discovery. The `browser` and `full` profiles expose `agentify_show` for this.
- **Fail-closed multi-axis selection on `agentify_query` (`POST /query`):** pass `modelIntent`, `effort` (`string | number`, including a zero-based ChatGPT slider step), `surface` (`"chat" | "work"`), `fast` (`true` fails closed where no Fast control exists; `false` is allowed as a no-op with `unverified` / `no_fast_control` provenance), and/or legacy `modeIntent`. Requested axes are confirmed before Send and reported per axis in `outputManifest.pickerVerification` (`observed`, `composer_confirmed`, `unverified`, or `mismatch`).
- **Multi-turn continuation and queryable `Transcript v2` (`agentify_query_transcript`, `POST /transcripts/query`):** pass `chatUrl` to continue a thread on ChatGPT, Gemini (preserving `/u/<n>/` account slot), or Kimi (preserving `kimi.ai` vs `kimi.com` origin). [Find a passage](#find-a-passage-in-one-conversation) with `search` or query by `tail`, `roles`, `turnId + includeReply`, or `anchorTurnId` (`before` / `after` / `around`) with per-turn `attachments[]` and `artifacts[]` carrying scoped `ca2_` file keys (ADR 0022). Explicit browser-owned file downloads (`agentify_download_conversation_artifacts`, with optional `profileScopeId`) join local paths without changing snapshot hashes. A run reports `transcript.state: "ready"` only when the snapshot includes its assistant message ID. If a complete snapshot lacks a reliable answer ID, the transcript record reports `answer_turn_unverified`. A partial capture keeps its own failure reason. The saved answer remains available in both cases.

Legacy `modeIntent` aliases remain supported across all three providers:

| Site | `modeIntent` values |
|---|---|
| ChatGPT | `instant`, `thinking` (the level named Medium), `extended-pro` (the level named Pro), `none` |
| Gemini | `fast`, `thinking`, `pro` on a free account; `fast`, `deeper`, `code` on Google AI Pro/Ultra (or explicit `modelIntent` + `effort`: `Low` / `Medium` / `High`) |
| Kimi | `instant`, `k2.8-preview`, `k3`, `k3.1-pro` (or explicit `modelIntent` + `effort`: `Standard` / `High`) |

An unsupported, disabled, ambiguous, or incompatible picker combination fails closed before anything is typed (`model_intent_unsupported`, `effort_intent_unsupported`, `picker_intent_ambiguous`, `surface_incompatible_with_model`, `fast_toggle_unsupported`, `picker_confirmation_failed`) with live `availableOptions`. When ChatGPT's model menu both offers credits and has models turned off, a model it turned off, or a level it does not offer, fails as `account_limited` instead: the run's `detail` says ChatGPT is limiting the account and names what was found open, also in `supported`, and `agentify_provider_options` returns `accountLimited: true`. That reading is inferred. `accountLimitedUntil` holds the dates that the menu names after "until", as the page writes them, and is absent when it names none. Deep research stays ChatGPT-only (refused when paired with explicit `surface: "work"` or a Work-only model). Image requests run on ChatGPT and Gemini (Kimi refuses with `image_generation_unsupported`); see "Gemini images" below. Beside `assistant_response.md` (Markdown with inline links and a Sources list), Gemini and Kimi runs write `assistant_response.txt`, `sources.json`, and `tool_use.json` with `toolUseCounts` and `pickerVerification`.

#### Find a saved answer without the chat URL

Search the words you sent or words from a saved reply. These calls only read local data.

```js
agentify_list_runs({ search: "retry interval", status: "success", limit: 3 })
agentify_list_runs({ answerSearch: "back off for 30 seconds", limit: 3 })
agentify_get_run({ runId, answerOnly: true, maxOutputChars: 600 })
```

Pick the matching `runId` from either list. The last call checks the saved Markdown against the completion receipt, then reads up to 600 UTF-16 units. The default is 384. Each call verifies the whole file. Use a larger `maxOutputChars` to read longer replies in one call. To continue, pass `textStart` equal to the returned end offset while it is below `outputChars`. A missing receipt, missing or changed file, invalid UTF-8 or privacy refusal gives an error. A chat can change after the run. For conversation context use `conversationUrl` as `chatUrl` with any `profileScopeId`.

- `search` matches a case-insensitive literal of up to 384 UTF-16 units in original prompts and sent text. It excludes Dot messages, files packed into context and replies. `searchCoverage` counts requests searched in full, previews only, and requests without text. An `unreadableCount` flags files skipped on load. A miss with incomplete coverage cannot establish that nothing was sent.
- Add `requestMatch: true` to `search` for the first matching passage in each run. The ordinary list omits request text. Use `includePreview` for the opening words instead. The match view excludes unreadable or unsafe text and counts it in `searchCoverage.unavailable`.
- `answerSearch` matches a case-insensitive literal of up to 384 UTF-16 units in saved query and research answers. Combine it with `search` to require both. The first match per run includes a short excerpt in `answerMatch.text`, its `textStart`, the `matchStart` and the full `outputChars`. Use `agentify_get_run` with that `textStart` and a larger limit for more.
- For a copied phrase whose line breaks changed, add `flexibleWhitespace: true`. It applies to both searches. A run of one or more spaces, tabs, line breaks or other whitespace matches any other run. Punctuation stays literal. Leave it off when indentation or paragraph breaks matter.
- With this option, `answerMatch.matchEnd` is the exclusive end in the original UTF-16 text. If `matchTruncated` is true, read from `matchStart` with `answerOnly: true` and a larger `maxOutputChars`.
- `answerCoverage` counts verified files and unavailable answers after the other filters. Missing receipts, changed or missing files and privacy refusals leave gaps. A miss with gaps cannot rule out a reply. A fresh search checks the files again. Each subsequent page rechecks the answers it returns.
- Use `key`, `vendorId`, `kind` and `status` as exact filters. `status: "active"` groups queued, running and blocked runs. `"failed"` groups stopped, interrupted and error runs. Check `failure.submission` before a retry. Unknown, submitted or missing evidence means sending again can duplicate the request; `agentify_retry_run` refuses the unknown and missing cases. It also refuses, with `retry_destination_unknown`, a run whose record does not say where its prompt was to go. A record from an app older than 2026-12-24 says it only if the request named the chat.
- The default returns 20 compact rows, newest update first. `total` and `activeCount` cover all matches. Add `includeArchived: true` for archived runs. Pass `nextCursor` as `cursor` with the same filters for more rows. If the set or order changes, restart without a cursor.
- Add `includePreview: true` to browse prompt previews. Clients that parsed the former JSON array in the first text block can request `detail: true` for full summaries and the former 100-row default. Both formats expose `structuredContent.runs`. The maximum page size is 500. The raw `/runs/list` endpoint retains its ordinary summary response. Use `view: "brief"`, `"preview"`, `"summary"` or `"match"` for a paginated response.

For example, to find a correction in a long request, pick the run from the first call and use its `id` as `runId`. The next two calls show alternative ways to select a passage.

```js
agentify_list_runs({ search: "retry interval", requestMatch: true })
agentify_list_runs({ search: "retry interval", requestMatch: { runId, occurrence: "last" } })
agentify_list_runs({ search: "retry interval", requestMatch: { runId, matchStart: hit.nextMatchStart, previewChars: 800 } })
```

Here `hit` is the selected row’s `requestMatch`. Its `origin` is `original` for a stored request or `preview` when only an older preview was searchable. The excerpt, `textStart`, `[matchStart, matchEnd)` and `fullTextChars` refer to that source in UTF-16 units. Check `origin` before quoting. A preview cannot establish what the omitted text said. A failed run can still have a saved request. Check delivery separately.

Use a one-based `occurrence` or `"last"` to jump directly. Overlapping occurrences count. To follow them in order, pass `nextMatchStart` as `matchStart` while present. A lookup for a missing occurrence or unmatched offset returns zero rows. Keep the same filters, including `flexibleWhitespace` and `includeArchived`. Omit the list cursor for a single run. The list cursor remains usable for the next page of runs.

The default width is 384. A single-run lookup accepts `previewChars` from 16 to 1,000,000. The width must fit the search after any whitespace folding. If a long separator sets `matchTruncated`, repeat with that hit’s `matchStart` and a larger width. Omit `detail` and `includePreview` in match mode. For raw GET or POST `/runs/list`, use `view: "match"` and put `runId`, `occurrence` or `matchStart`, and any `previewChars` at the top level.

#### Find a passage across saved chats

When you remember words but have no URL, search the latest saved conversations in one account.

```js
agentify_query_transcript({ scope: "saved", search: "retry interval", roles: ["assistant"] })
agentify_query_transcript({ scope: "saved", search: "retry interval", flexibleWhitespace: true })
```

The first call looks for literal spacing in assistant turns. The second searches all roles and also finds “retry” and “interval” on consecutive lines in the same message. It preserves the original text. Both modes ignore case.

The default is ChatGPT in `profile-main`. Use the exact provider and profile scope from a known conversation to search another account. For example, Gemini account 1 uses `provider: "gemini", profileScopeId: "profile-main:acct-1"`. For Kimi use the host suffix `:kimi-ai` or `:kimi-com`. Omit chat, tab, capture, file and ordering options. The search never opens a browser tab.

This reads local snapshots only. It includes tracked chats and imported ChatGPT conversations, skips disabled sources and checks one latest complete snapshot per conversation. The first page reports how many chats it checked. `coverage.missing` counts chats without a snapshot and `coverage.unavailable` counts ones that could not be read safely. A miss cannot rule out unrecorded messages or gaps in coverage. To read the original answer from a run, find it with `agentify_list_runs({ answerSearch })`, then use `agentify_get_run({ runId, answerOnly: true })`.

`total` counts matching passages. The reader groups nearby hits, visits conversations in identity order and returns up to 20 passages by default. Pass `cursor: nextCursor` with the same provider, profile, search, spacing mode, roles and preview size to continue. Restart without the cursor if the library changes. Use `limit: 100` when collecting all hits. Set `previewChars` or `maxResponseBytes` to adjust page size. Each page checks file state before reusing counts for chats outside the page.

To continue reading a result from `turns`, use its original snapshot. Omit `scope` on this call.

```js
agentify_query_transcript({
  identity: hit.conversation, snapshot: hit.snapshot, turnId: hit.turnId,
  textStart: hit.textStart, previewChars: 1200
})
```

These same requests work over `POST /transcripts/query`. After an upgrade, let active runs finish before restarting Desktop and reconnecting MCP.

#### Find a passage in one conversation

With a ChatGPT, Gemini or Kimi URL, use `agentify_query_transcript` (`POST /transcripts/query`). Each example is a separate read.

```js
agentify_query_transcript({ chatUrl, search: "retry interval", roles: ["assistant"] })
agentify_query_transcript({ chatUrl, search: "retry interval", tail: 1 })
agentify_query_transcript({ chatUrl, roles: ["user"], previewChars: 120 })
agentify_query_transcript({ chatUrl, turnId, includeReply: true })
```

- Search looks for a case-insensitive literal in message text. It returns passages of up to 384 UTF-16 units by default. Set `previewChars` to change the length. Nearby matches can share a passage. Distant matches can repeat a `turnId`. Set `includeFiles: true` to get file descriptors with a search.
- For copied prose, `flexibleWhitespace: true` treats each whitespace run in the search and the message as one space. It never joins turns or inserts missing spaces. Keep literal spacing for code and tables. The search is limited to 384 UTF-16 units and must fit `previewChars` after applying the spacing rule.
- A flexible match spans `[matchStart, matchEnd)` in the original text. If `matchTruncated` is true, only the start fits. Read from `matchStart` using the same `turnId` and `snapshot` with a larger preview. The same offsets work across saved chats.
- Search needs complete history. The default `refresh: "auto"` can capture it. Use `"never"` for saved snapshots only, `"full"` for out-of-band browser edits. A partial capture cannot establish absence.
- A minimized Gemini tab can stop drawing frames before it verifies the start of a scrollable chat. If a live read returns `transcript_capture_incomplete`, retry with `refresh: "full", show: true` when bringing the verified conversation to the front is appropriate. Showing a tab is opt-in. A saved read never shows it.
- Use `tail` for the last matching passages. To read every match, request up to `limit: 100` passages at a time. For another page replace `tail` with `cursor: nextCursor` and keep the same search, spacing mode, roles and preview size. Pass the returned `snapshot` when present to pin subsequent reads. A URL-only read of an untracked thread can expire from memory. Restart the search if its cursor expires.
- Each passage has `textStart` and `matchStart` offsets in the original message. To read more, query its `turnId` with `textStart` and `previewChars`, omitting `search` and `includeReply`. Continue at `(textStart ?? 0) + text.length` only while that offset is below `fullTextChars`.
- `maxResponseBytes` limits the serialized structured result, including metadata and cursors. Increase it on `transcript_query_budget_too_small`. Search keeps a whole passage or reports that error.

#### Gemini images

`agentify_image_gen` with `model: "gemini"` (or `POST /query` with `vendorId: "gemini"` and `imageGeneration: true`) opens a fresh chat, turns on the composer's "Create image" tool and checks that the page shows it on (before typing and again before Send), uploads any `attachments` as reference images, sends, and waits until every generated image has loaded with its "Download full size image" control and the answer has finished. It then saves each full-size image through that control into the run's artifacts folder, up to `maxImages`, and lists them in `outputManifest.images` and `metadata.json` with their pixel width and height read from the saved file (ADR 0019). `answerSettings.imageModel` records the image model when the page names it while drawing ("Nano Banana 3" on 2026-12-09). Image-specific errors include `image_tool_not_found`, `image_tool_not_confirmed`, `image_not_generated`, and `image_download_failed`. If Gemini replies with text only, `image_not_generated` keeps up to 4,000 UTF-16 code units in `imageDebug.answerText` and records `conversationUrl` when the reply has a canonical chat address in the same account slot. Agentify sends no automatic follow-up. A retry replays the original prompt in a fresh chat. For Gemini image requests, Agentify saves the account slot at submission even if the page never assigns a chat address. A retry uses the saved slot or the slot in a recorded chat URL and stops before sending if the page shows a different one. With Chrome, Agentify waits up to 120 seconds to reserve the download folder. Once capture is ready, the file has 120 seconds to arrive. With the Chrome backend the Gemini tab must be shown: a minimized Chrome window takes no clicks, and the run then fails before Send with `pageVisibility: "hidden"` in its error. `agentify_download_images`, and `agentify_save_artifacts` with `mode` "images" or "all", refuse Gemini and Kimi (`image_download_unsupported`) before opening a tab for them.

### Personal Dot messages

The three Dot tools are available in the core MCP profile. Live talk/read/wait
passed on `05a9f8b` through the production Electron 39.6.0 backend on 2026-10-09.
See [the provider verification](docs/probes/2026-10-09-dot-live-messaging.md).
ChatGPT's native messaging getters are private and can change.

1. Call `agentify_dot_talk` with `{ "text": "your exact message" }`.
2. Use its returned `dotCursor` as `after` in `agentify_dot_read`.
3. Use the latest returned `cursor` as `after` in `agentify_dot_wait`.

Omitting `dotUrl` selects the signed-in account's personal sidebar Dot. `key`
selects local affinity; it does not create a separate remote Dot room. An optional
`dotUrl` must resolve to that personal Dot. Existing Chat tools remain Chat-only.

Talk returns `runId`, the accepted outgoing message ID, and the cursor from
before sending. Delivery confirms the message was saved; read/wait return
incoming messages independently. A prompt can produce several posts, and posts
can be proactive or belong to another agent. Each reader keeps its own cursor.

Read without `after` returns recent posts. `limit` bounds the message count
(default and maximum 32); `maxChars` bounds complete message bodies (default
20000, maximum 1000000). `hasMore` means another batch remains. If a message
cannot fit, `dot_message_too_large` returns its ID and required character count;
increase `maxChars` and reuse the same cursor. Non-text posts remain explicit.
Missing history anchors return `dot_cursor_unavailable`, never a silent reset.

Wait returns available messages immediately. `timeoutMs` ends only that caller's
observation; omit it or use 0 to wait indefinitely. Empty timed-out results keep
the input cursor. Cancellation does not stop Dot's background work. Generic
`agentify_wait_run` remains for query/research completion, not Dot messaging.

If delivery is uncertain, retain the returned run ID and checkpoint. Agentify
never resends automatically. Retrying a recorded accepted message returns its
original acknowledgement. Model controls, reasoning settings, file/context
uploads, and task-management controls are outside these tools.

Run `node scripts/e2e-mcp-dot-messaging.mjs` for the isolated native-page,
HTTP/storage/stdio, restart, and Electron DOM fixtures. It sends no provider
message. See [the verification report](docs/probes/2026-10-08-dot-messaging-fixtures.md)
for the fixture coverage and provider evidence limits.

## Transcript Library V0

Transcript Library keeps exact ChatGPT conversations as private local evidence. The normal workflow is to ask an MCP-connected coding agent to track, sync, list, retrieve, cite, continue, verify, forget, or import an exact conversation. The Control Center remains an optional fallback for the same ZIP picker, content-free status, and recovery actions. Both live capture and import produce immutable snapshots: saved captures that are never edited in place. ZIP import is optional and is not required for live tracking, retrieval, continuation, or local forgetting.

### Setup and identity

1. Start Agentify Desktop and sign in to ChatGPT in the browser profile you intend to use.
2. Give that signed-in account a stable **profile scope** such as `chatgpt-personal`. This is a local name you choose, not an account ID discovered from ChatGPT. Reuse it for the same account and do not reuse it for a different account.
3. If you restrict MCP tools, enable both the normal query tools and the library tools:

```bash
node mcp-server.mjs --tool-profile core,library
```

A conversation's identity is the profile scope plus its exact ChatGPT conversation ID. Titles, dates, sidebar position, and similar text never identify or merge conversations.

### Primary workflow: talk to a coding agent

Open the conversation in an existing keyed ChatGPT tab. Then ask your coding agent, for example: “Track the ChatGPT conversation open on key `thread-key` under profile scope `chatgpt-personal`, sync it once, and retrieve the first 20 turns with citations.” The underlying tool sequence is:

```text
agentify_track_transcript({ label: "Local label", tags: [], key: "thread-key", profileScopeId: "chatgpt-personal" })
agentify_sync_transcript({ sourceId: "SOURCE_ID_FROM_TRACK" })
agentify_get_transcript({ identity: IDENTITY_FROM_TRACK, limit: 20 })
```

Tracking records the exact live route; it does not capture in the background. Syncing performs one requested capture. Only a complete capture can become the latest snapshot, so a partial or failed attempt leaves the last complete snapshot unchanged. `agentify_list_transcripts` shows source and attempt status without returning transcript text, local labels, or routes.

Retrieval returns whole structured turns, rendered text, and a citation for each turn. A citation contains the exact conversation identity, snapshot hash, and turn ID. For the next page, pass both the returned `snapshot` and `cursor` (the next-page token) back to `agentify_get_transcript`; a token from another snapshot is rejected. Local paths stay hidden unless the authenticated caller explicitly sets `includePaths: true`.

A page from a tracked live source also returns `liveSourceId`, `sourceKey`, and `conversationUrl`. You can ask the agent to continue that exact live-bound conversation. The underlying call is:

```text
agentify_query({ liveSourceId: LIVE_SOURCE_ID, key: SOURCE_KEY, chatUrl: CONVERSATION_URL, prompt: "Continue from here." })
```

When `liveSourceId` is present, use only that exact `liveSourceId` + `key` + canonical `chatUrl` binding. Do not also send `tabId`, `model`, `vendorId`, `projectUrl`, `imageGeneration`, or a `?tabId=` selector. After Agentify observes and records a completed reply, it waits for the same transcript sync before returning. A reply recorded as degraded (a mode, model or other picker setting differed from the request) is not synced. Imported-only conversations do not return live continuation fields.

### Find ChatGPT chats offline

```sh
node bin/agentify-desktop.mjs discover-history
```

Open the HTML file at `readerPath` in the one-line result. Use `--profile-scope-id ID` for a different local profile.
The command checks eligible tracked chats, committed imports, saved runs and saved tab destinations without starting Desktop.
**Local transcript** means at least one snapshot was readable. **Local record only** can mean a tracked chat,
an import without a snapshot or a completed run whose receipt agrees with its conversation URL.
**Unverified links** are recorded addresses without completion proof for that chat. These include failed attempts,
older runs and a starting address when a run finished elsewhere. An intended destination alone cannot establish
that a chat exists or a message was sent. Such links count toward `knownChats` and separately toward `unverified`.
They add no text to an archive. Discovery excludes disabled and forgotten chats from the local scan.
Runs without a recorded scope count toward `profile-main`. The reader excludes unverified links inferred
from such runs when another local profile has a claim to the ID. Saved tab shortcuts in `projects.json` have no
profile. The default reader shows a shortcut as an unverified link only for an otherwise unknown chat.
It checks for other profile assignments, disabled chats and forgotten chats first. Archiving a run can leave
an independent tab shortcut intact. Shortcuts never supply titles, text or export entries.
Each local profile can include more than one account.

Choose **Created**, **Updated** or **First record** when more than one date is available.
Filter by month or search for a UTC day such as `2025-04-01`.
Created and Updated use timestamps from conversation JSON or saved lists, oldest first across groups.
For a repeated chat ID the reader keeps the earliest reported creation and the latest update.
First record uses the earliest available run start, tracking registration or supplied browser visit
within each group. The chat can be older. Undated rows come last.

- Paste or drag groups of links from the same account. With **First record**, the last group appears first.
  If a copy contains only titles, try dragging the selected links.
- Choose UTF-8 HTML bookmarks, text or Markdown URL lists, or `conversations.json` and numbered parts like
  `conversations-001.json` from an unpacked export. The page accepts files up to 64 MiB each. A record with
  a clear ID can identify a chat even when it has no messages. Use the separate
  [ZIP import](#import-and-direct-route-verification) for transcripts.
- To find older links, choose a JSON file with one top-level `Browser History` array. Each visit
  needs an absolute HTTPS `url`. An optional numeric `time_usec` gives microseconds since the Unix epoch.
  The reader keeps only conversation IDs, Project IDs and visit days. It accepts `chatgpt.com` links
  and older `chat.openai.com/c/…` addresses. Browser history can span accounts. A visit alone cannot
  establish ownership or access. Use **No local match** to see IDs missing from the selected profile.
- Add an archive's `manifest.json` to compare all known IDs with its entries. The latest manifest sets
  the comparison. **Archive gaps** includes entries without a transcript and chats absent from the manifest.
  The page does not open archive members.
- **Save list** downloads every row as JSON, including rows hidden by filters. Adding a saved list later restores
  chat IDs, Project links, dates and eligible titles. Recheck local transcripts and add the manifest again to compare.

For a blank list, open [the reader](ui/history-reader.html) from a checkout with dependencies installed.
The page never visits the links. Only links and records you supply can extend the local list.
It matches by chat ID within one profile. Old and new links can name different Projects. The reader shows
both and never assigns chats by title or proximity to a Project heading. Sidebar selections can omit older or
archived chats. Account coverage stays unknown.

The generated page under `history-readers` in the state directory and any downloaded lists are private plaintext.
They can contain dates, identifiers, file names, titles and local labels. Keep them private. Forgetting a chat leaves earlier copies intact.

#### Read Projects offline

```sh
node bin/agentify-desktop.mjs list-projects
node bin/agentify-desktop.mjs read-project g-p-example
node bin/agentify-desktop.mjs list-projects --save
```

Use an ID from `list-projects` or a Project home URL in place of `g-p-example`. Append
`--profile-scope-id ID` to select another profile. Each command checks the saved records again.
`list-projects` prints IDs and counts. `read-project` returns the private JSON file at `projectPath`,
or exits 4 when there is no local match. Use `list-projects --save` for all Projects in one scan.
It writes the same lists as the individual reads. A later failure can leave individual lists intact.
The commands print no chat titles or file names. Check `profileGaps` when present.

To add chats from a saved page, open the HTML reader from `discover-history` and choose the Project HTML file.
The reader recognizes a Project home address in a saved URL comment, canonical link or `og:url`.
For a page without this address, paste the Project home link into the reader, select that Project
and choose **Add Project page**. Use only pages from the selected account.
The reader checks one main section, excludes navigation and keeps chat links and explicit file names.
It recognizes download names, `data-file-name` and `data-filename`. It never follows a download link.
A saved page can omit chats and files that were still loading.

Select a Project to see its totals. **On Project pages** shows chats found on supplied pages.
A page listing alone never changes a chat’s URL. A Project in a chat URL or a
top-level `gizmo_id` or `project_id` of the form `g-p-` followed by 32 lowercase hex digits
provides separate evidence. The presence of those fields in a provider export is unknown.
A chat linked to different Projects appears in each, so Project totals can overlap.
**Unconfirmed Project links** includes IDs from an archive manifest's run and import
records. The reader cannot verify a manifest's underlying files on its own. It also
marks links from saved destinations or lists without supporting evidence as
unconfirmed. A matching Project chat URL can confirm the association.
The CLI counts uncertain associations under `tentative`. A separate transcript can exist for that chat.
`unverified` counts chats without an independent local record.
**Save Project** saves every chat for the selected Project, including rows hidden by filters.
Lists larger than 64 MiB can still be saved as JSON but exceed the reader’s input limit.

**Chat files** shows upload and generated file references from checked snapshots or a supplied manifest.
Search by file name and expand a chat to inspect the references. **File gaps** compares the latest
manifest by chat ID and file key. A file listed in the manifest has not been opened by the reader.
**Possibly incomplete file lists** flags a missing or uncertain file observation in a local turn
or an explicit warning in a supplied manifest. An empty list cannot prove there were no files.
Names on Project pages are listed separately. A matching name cannot prove a file was copied.
Reopening a list restores page names and links. The current profile and manifest supply the file checks.

### Export saved ChatGPT history offline

Run this from a checkout with dependencies installed. Desktop can be closed.
The command reads the local state directory without starting the app, contacting ChatGPT or downloading files.

```sh
node bin/agentify-desktop.mjs export-history
```

The package command is `agentify-desktop export-history`. Both default to `profile-main`.
Runs without a recorded profile appear in `profile-main` with `scopeInferred: true`.
A local profile cannot establish which account used it.
Use `--profile-scope-id chatgpt-personal` to select a different local profile.
`AGENTIFY_DESKTOP_STATE_DIR` selects the state directory as usual.

Standard output is one JSON line. Only a verified copy gets an absolute `manifestPath`.

| Exit | Status | What to do |
|---:|---|---|
| 0 | `saved` | Open the manifest for the selected local records. |
| 3 | `partial` | Keep the copy. Check import progress, anonymous gaps and each chat’s missing transcript or source errors. |
| 4 | `empty` | Check the profile and state directory. There was nothing eligible to copy. |
| 2 | `failed` | Correct the arguments. |
| 1 | `failed` | Check `reason`. After `source_changed`, retry when local writes have finished. |

`knownChats` counts distinct identities. `withSnapshot`, `fragmentsOnly` and `noText` split that count.
An answer can survive without the rest of its conversation. `accountCoverage` and `attachmentCoverage`
stay `unknown` even when everything available locally was copied. A missing chat may never have been saved.

In the manifest, `unreadable` counts saved runs that could not be read or reliably matched to a chat.
`unassigned` lists imported records without a conversation ID.
Check `imports` for incomplete progress. When every committed row is excluded, `unfinishedImports`
counts unfinished imports without identifying them.

**The archive is private plaintext.** Keep the whole directory containing `manifest.json` together.
Inside `chats`, follow relative paths in `sources` to the original snapshots, readable text, saved requests,
verified answers, imported records and verified local files. A query’s explicit `promptPrefix` is separate
from its `request`. Different versions stay separate. Treat attachments as untrusted.
The archive requires owner-only permissions and directory sync on a POSIX filesystem.
The command leaves source permissions unchanged.

Copies live under `history-exports` in the state directory. Unchanged inputs reuse a verified copy.
Disabled and forgotten chats are excluded from new copies. Forgetting a chat leaves earlier copies intact.
After you track a forgotten chat again, the download index cannot distinguish new files from old ones.
The exporter marks even a new registration incomplete. A saved run that requires missing deletion
history stops the export with `unavailable`.

A copy can survive interruption. Repeat the command to verify it. The command leaves damaged copies
and abandoned staging directories alone.

If you receive a provider ZIP, keep the original, [import it separately](#import-and-direct-route-verification)
under the intended profile and run the command again. Only committed conversation records are eligible.
The copy can omit unassigned records, media and content withheld by the privacy checks.

#### Search an offline history copy

Pass the absolute `manifestPath` returned by `export-history`. Keep the resulting
`indexPath` with the archive. A hit number belongs to that one index.
`withheldMembers` counts distinct snapshots or text members that pass the old
archive's integrity checks but fail the current privacy rules. The index omits
those members and keeps eligible material. A damaged archive fails verification.

```sh
node bin/agentify-desktop.mjs index-history "$manifestPath"
printf '%s' 'map drawer' | node bin/agentify-desktop.mjs search-history "$indexPath" --role user --limit 3
node bin/agentify-desktop.mjs read-history "$indexPath" 0 --reply --chars 300
node bin/agentify-desktop.mjs search-history "$indexPath" --list --role file
```

Replace `0` with a returned `hit`. Search accepts a case-insensitive literal phrase on
stdin (up to 4,096 UTF-8 bytes). One trailing newline is removed. The default response
contains up to five locations and no excerpts. Use `--preview 160` for text around a
match. Repeat with `--offset` set to `next` to get the next page. Filter first with
`--chat ID`, `--role user|assistant|prefix|system|tool|unknown|file` or `--project g-p-…`.
Only a Project recorded with that source qualifies. Re-export to add Project IDs
and receipt dates missing from older run records or Project IDs missing from
older imported records. A run can have
`scopeInferred: true` when its original local profile was missing.
A run preview includes any recorded `warnings` about prompt delivery, mode or
source completeness for the selected run. Other versions can carry different warnings.

For a correction later in the same reply, use `--occurrence last --preview 160`.
A number selects the one-based match in each entry. Overlaps count. Entries
without that match drop out. The default is the first match. Add
`--flexible-whitespace` to match a space in the query against a line break or
another run of whitespace. Both options apply only to literal search.

Either option returns `matchNumber`, `start` and exclusive `end` in the original
text. `nextMatchStart` gives the next match in that entry when present.
`matchTruncated` means the requested preview cannot fit the entire match.
`occurrences` counts grouped entries, even if the phrase repeats within one.

For text, search groups identical results by chat, role and Project. The latest
tracked version at export takes priority, followed by newer dated captures.
`--versions` shows the selected match in each entry. Duplicate file names stay
separate. `--list` needs no phrase and lists every entry, including files without
names. File searches match names. Reading a copied
file returns its private path after rechecking its bytes. Treat it as untrusted.

Read a match at its `start` with `--start N`. Continue at the returned `next`.
Positions and `--chars` count UTF-16 code units and keep surrogate pairs intact.
A read defaults to 1,000 units and accepts 2 to 50,000. `--reply` opens the first
paired assistant turn in the same version. The question gives the total in
`replyCount` and the first ID in `replies`. Each reply with a successor gives
that next ID in `moreReplies`. Follow one at a time. `missingReply` means that
version has no available pairing.

For older Markdown saved by conversation reads, use
`node bin/agentify-desktop.mjs index-history --reads`. This separate index
requires deletion history, unique registrations, matching addresses and verified
private files. Disabled or forgotten ChatGPT IDs in any profile are excluded.
`skipped` counts ineligible registrations. Rendered text has no reliable role
boundaries, profile or completeness. It never becomes a library snapshot.

**Indexes contain private plaintext.** Keep them under `history-indexes` in the
original state directory. Each copy survives subsequent forgetting and disabling,
just like the archive. Indexing an old manifest uses that historical copy.
For current exclusions, make a new export and index. Rebuild the separate read
index with `index-history --reads`. Search cannot establish account coverage,
recover unsaved material or search inactive import branches.

The current implementation reads one JSON index into memory per call. Prefer
filters and short queries. For a bulk analysis read the private index once.
An index exceeding the runtime string limit fails with `index_too_large`.
On Node 24.14.0 that limit is 536,870,888 UTF-16 units including JSON
metadata. The original archive remains usable.

##### Optional local search by meaning

On Apple Silicon, prepare the [multilingual E5 small checkpoint](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3)
and Python dependencies once. This setup downloads public files only. Use a
fresh cache directory and keep existing verified files if already installed.

```sh
(
  set -eu
  umask 077
  cache="$HOME/.cache/agentify-desktop/multilingual-e5-small"
  mkdir -p "$(dirname "$cache")"
  mkdir "$cache"
  cd "$cache"
  base=https://huggingface.co/intfloat/multilingual-e5-small/resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3
  for file in tokenizer.json model.safetensors; do
    curl --fail --location --output "$file" "$base/$file"
  done
  uv run --no-config --no-project --with mlx==0.33.0 --with tokenizers==0.22.2 -- python -I -c 'import mlx.core, tokenizers'
)
```

```sh
node bin/agentify-desktop.mjs embed-history "$indexPath"
printf '%s' 'where did we put the charts?' | node bin/agentify-desktop.mjs search-history "$indexPath" --meaning --limit 3 --preview 160
```

The helper checks both model digests and runs offline with network access
denied. Shorten a meaning query on `invalid_input`. It must fit 512 model
tokens including the prefix and special tokens. The helper saves a private
`.e5` file beside the index. Use `--reuse "$oldIndexPath"`
with `embed-history` to reuse identical texts from a previous index in the same
scope. `model_unavailable` means the local helper could not run. An index without
vectors reports `embeddings_missing`. Literal search works independently.

Literal hits come first. A result marked `candidate` is an approximate passage.
Even a question with no answer can return candidates. Check the text before
using it. See the [measured search results](docs/token-cost-paths.md#search-an-offline-history-copy).

### Import and direct route verification

Download your ChatGPT export yourself; Agentify does not request it, follow export emails, or download it for you. ZIP history import is optional. Ask your coding agent to import the export under the profile scope you choose. The agent uses this sequence:

1. `agentify_import_selected_chatgpt_export` opens Agentify Desktop's native picker. You select one ZIP.
2. Agentify creates and immediately consumes a one-use grant inside the local MCP/HTTP call chain. The agent receives neither the path nor the grant.
3. The agent reports complete, partial, rejected, or cancelled status and can inspect recovery state with `agentify_list_chatgpt_imports`.

The Control Center's **Transcript Library** card remains an optional fallback for the same picker, import status, and recovery actions.

`agentify_list_chatgpt_imports` returns at most the 100 most recently updated content-free summaries and marks the result when less recently updated imports were omitted. It excludes archive paths, archive hashes, account hints, raw records, transcript text, and per-record identities.

The picker creates a short-lived, one-use file grant. The import API accepts that grant ID, never an arbitrary archive path. Raw archive records are staged before catalog entries become visible. Archives above 20,000 conversation records or above 10,000 catalog-only problems are rejected as unsafe. These are separate limits: a worst-shape 20,000-record import fits an otherwise empty V0 catalog, and the store atomically reserves its conservative final metadata size against the catalog already on disk before making the import visible. That reservation survives interruption and restart until the import reaches a terminal result. The problem ceiling separately bounds the returned partial outcome. If an export contains an ambiguous branch or unsupported message content, that record remains catalog-only instead of becoming a made-up transcript.

Exports may carry an optional account hint. V0 currently has no stable browser-side hint to compare, so scope assignment remains an explicit human confirmation; Agentify never invents an account ID. Imported snapshot ordering uses the durable local import time, not an untrusted provider timestamp from the archive.

Re-importing the same archive under the same scope resumes from its saved position and does not duplicate identities or snapshots. If you assigned the archive to the wrong scope, ask the agent to call `agentify_reassign_chatgpt_import` with explicit confirmation, then re-select the same ZIP so snapshots can be rebuilt under the new scope. The fallback Control Center provides the same confirmed action.

Personal-export acceptance is currently deferred until a user has an export ready. Automated MCP contract tests prove that the selected-import tool requests the authenticated Electron grant endpoint and immediately consumes the returned one-use grant without exposing it. The controlled real ZIP fixture uses a deterministic dialog adapter, a real subprocess crash point, and the production private filesystem, reader, blob store, catalog store, and import service; hostile real ZIP bytes exercise production reader/service rejection. Real Electron, HTTP, and MCP entry points then list and retrieve the recovered catalog. The native OS panel itself remains part of the deferred user-selected export rehearsal because a background test process cannot perform the required foreground file choice. The optional Control Center fallback is tested separately for content-free import and recovery states, while exact route outcomes are covered at the controller/service seams. This evidence does not claim that a personal ChatGPT export, native file choice, or imported route has been exercised live.

Imported routes start unverified and cannot be used for navigation. Ask the agent to call `agentify_verify_catalog_conversation` with a verification tab key; the Control Center button is an optional fallback. Agentify navigates directly to the claimed conversation and promotes the route only when the served ChatGPT conversation ID matches exactly. Not-found, forbidden, foreign-profile, login, challenge, and transport results are observations or failures; none means the provider conversation was deleted.

Use `agentify_list_chatgpt_catalog` for the normal paginated catalog workflow. The optional Control Center fallback shows only the first 100 rows for a scope. A partial import can be resumed but not discarded in V0. Verification tabs are ordinary Agentify tabs: they appear in the main tab list and can be shown or hidden there.

### Private storage, forgetting, and recovery

Library data lives under `~/.agentify-desktop/transcript-library/`, or under `$AGENTIFY_DESKTOP_STATE_DIR/transcript-library/` when that override is set. On POSIX systems, Agentify creates private `0700` directories (only the owner can enter them) and `0600` files (only the owner can read or write them). V0 storage is local plaintext, not encrypted storage. Raw export records and normalized snapshots are not written to normal logs or error responses.

`agentify_forget_transcript({ sourceId, confirm: true })` removes one tracked source from the active list and keeps a local deletion tombstone. The returned recovery location is a logical identifier only; V0 has no restore UI/API and no physical `local-trash` directory. It never deletes or edits the ChatGPT conversation. V0 does not garbage-collect shared immutable blobs, so forgetting a source is not a promise that every referenced local byte was erased.

On Electron startup, an unfinished live capture becomes `interrupted` without advancing its prior latest snapshot. An unfinished import becomes a visible partial import with a resume position. Recovery is best-effort per store: if one library store cannot recover, Agentify still starts and unrelated tabs and queries remain usable while that library section reports unavailable. Catalogs created before the V2 capacity reservation load in place; re-select the same archive so the full preflight can reserve space before a suspended legacy import resumes. A legacy import above the current 20,000-record safety ceiling keeps its committed identities and snapshots as read-only history: an existing complete import stays complete, while any other state becomes partial. Startup can recognize an oversized import only when more than 20,000 records were already committed; a shorter prefix becomes read-only after re-selecting the exact same archive proves its full size. `agentify_list_chatgpt_imports` reports read-only and suspended import state without archive paths or record contents. The optional Control Center fallback labels read-only history and offers neither Resume nor Reassign. Selecting a completed archive again is also safe.

The normal coding-agent workflow inspects source state with `agentify_list_transcripts` and import state with `agentify_list_chatgpt_imports`. The optional Control Center fallback disables source-row actions while a source is syncing or disabled. Restart Electron to recover a stale syncing attempt. The confirmed HTTP/MCP forget operation remains valid for a disabled source.

Electron and the MCP server are separate long-lived processes and neither hot-reloads. A client runs either `mcp-server.mjs`, a server of its own, or `bin/agentify-mcp`, which connects it to [one shared server](#one-server-for-every-session-macos-and-linux):

| What changed | Reload owner |
|---|---|
| Electron/library implementation, HTTP routes, controller, preload, or Control Center | Run `agentify_shutdown` so the next MCP call respawns Electron, or quit and restart Agentify Desktop. |
| `mcp-*.mjs` (the MCP server, its tools and their schemas, and tool-profile membership), `run-waiter.mjs`, or `dot-message-waiter.mjs` | For the shared server, `npm run mcp:stop`; open sessions get the new code at their next call (Codex: [not new tools](#one-server-for-every-session-macos-and-linux)). For `mcp-server.mjs`, restart the Agentify MCP connection in the client. |
| A tool schema and its Electron implementation, or a file both processes load, such as `providers/descriptors.mjs`, `run-failure.mjs` or `context-packer.mjs` | Do both reloads. |

When the app runs from a git checkout, `agentify_status` and the reply about a failed run say when HEAD has since moved to a commit that changes a file the app loads. An uncommitted edit raises no notice.

### V0 boundary and account risk

V0 is manual and agent-led: exact live tracking and sync, immutable paginated retrieval with citations, continuation into an existing live-bound thread, human-selected export import and recovery, direct route verification, and confirmed local source forgetting happen through coding-agent tools. The native picker still requires the human to choose the ZIP. The Control Center remains a supported optional fallback.

The offline reader compares links you supply. It never scans the ChatGPT sidebar, opens chats or infers deletion. `agentify_list_conversations` lists loaded Gemini chats without adding them to the library. Periodic provider synchronization is not present: there are no timed or background transcript captures. When it is open, the optional Control Center fallback receives content-free local change notifications after durable library mutations so import progress and changes made through HTTP or MCP become visible; those notifications never navigate to ChatGPT or start a sync. Export-request automation, embeddings, psychological classification, and audio-file archiving are also outside V0.

Transcript capture and route verification use the logged-in provider UI only when you request the operation. Agentify does not bypass login, challenges, rate limits, or other protective measures, and it cannot guarantee account safety. Review the account-risk boundary under [ChatGPT compatibility status](#chatgpt-compatibility-status) before using browser automation.

Filesystem confinement rejects path escapes and pre-existing symlinks. V0 trusts the owning OS user; it does not defend against another process running as that same user racing files inside the owner-only state directory.

## Connect from MCP clients
Quickstart can register MCP automatically, but manual commands are below if you prefer explicit setup. They give each session an MCP server of its own, which works on every system. With many sessions open, [let them share one](#one-server-for-every-session-macos-and-linux).

### Codex
From the repo root:
```bash
codex mcp add agentify-desktop -- node mcp-server.mjs [--show-tabs]
```

From anywhere (absolute path):
```bash
codex mcp add agentify-desktop -- node /ABS/PATH/TO/desktop/mcp-server.mjs [--show-tabs]
```

Confirm registration:
```bash
codex mcp list
```

For long requests, set `tool_timeout_sec = 7200` inside the existing `[mcp_servers.agentify-desktop]` section of `~/.codex/config.toml` (or the active Codex home). This gives each Agentify tool call two hours. Reconnect the MCP client and check the setting with `codex mcp get agentify-desktop`. Codex CLI 0.179.0 ended a default tool call at 300 seconds and cleared the custom timeout on re-registration. Recheck it after running Quickstart again.

### Claude Code
From the repo root:
```bash
claude mcp add --transport stdio agentify-desktop -- node mcp-server.mjs [--show-tabs]
```

From anywhere (absolute path):
```bash
claude mcp add --transport stdio agentify-desktop -- node /ABS/PATH/TO/desktop/mcp-server.mjs [--show-tabs]
```

Confirm registration:
```bash
claude mcp list
```

### OpenCode
OpenCode can be configured in `~/.config/opencode/opencode.json`:
```json
{
  "mcp": {
    "agentify-desktop": {
      "type": "local",
      "command": ["node", "/ABS/PATH/TO/desktop/mcp-server.mjs"],
      "enabled": true
    }
  }
}
```

`./scripts/quickstart.sh --client opencode` (or `--client all`) writes/updates this entry automatically.

Confirm registration:
```bash
opencode mcp list
```

If you already had your client open, restart it (or start a new session) so it reloads MCP server config.

### One server for every session (macOS and Linux)

`mcp-server.mjs` takes about 34 MB for each session and keeps the code it started with. `bin/agentify-mcp` takes about 3 MB, and connects its session to one server that all sessions of this checkout share. The first session that opens starts that server, and the first call starts the app if it is down.

In the client's settings, the command is `/ABS/PATH/TO/desktop/bin/agentify-mcp` in place of `node`, and `mcp-server.mjs` is removed from the arguments. Options such as `--tool-profile` and the environment stay as they are. For example:

```bash
claude mcp add --transport stdio agentify-desktop -- /ABS/PATH/TO/desktop/bin/agentify-mcp --tool-profile core
codex mcp add agentify-desktop -- /ABS/PATH/TO/desktop/bin/agentify-mcp --tool-profile core
```

Each client ends a call that takes too long, such as a wait. The run goes on. To allow two hours, add this to the server's entry in the client's settings file:

| Client | Setting | Limit without it |
|---|---|---|
| Claude Code 2.1.358 | `"timeout": 7200000` | 30 minutes |
| Codex 0.179.0 | [`tool_timeout_sec = 7200`](#codex) | 5 minutes |
| agy 1.6.4 | `"timeoutSeconds": 7200` | 3 minutes |

- **After every update of the checkout, run `npm run mcp:stop`.** The next call starts the new code, also in sessions that are already open. A call in progress ends with an error that says what to do next, with the run ID where it is known. The run itself goes on. If the update changes `package-lock.json`, the packages have to be swapped while no app of the checkout runs: "Packages of a checkout in use" in `CLAUDE.md` has the steps. Until then a start by an MCP server is refused with `wrong_electron_version` when Electron's major version differs, and during the swap with `packages_being_replaced`. `npm start` checks neither.
- **When the server cannot start,** the client shows the connection as working, with one tool, `agentify_status`. Its description and its reply give the reason. Once the cause is repaired, calling it brings all the tools back in the same session; Codex needs a new one. A wrong start option shows in the same way, and needs a new session.
- **Codex keeps the tool list a session opened with,** as of 0.179.0. A new or changed tool needs a new session. `mcp_tool_list_changed = true` under `[features]` in its settings makes it follow the list, but Codex marks that feature as under development.
- **When calls hang,** run `npm run mcp:stop`. It also ends a server that no longer answers.
- **Files:** each checkout has a folder of its own in `~/.agentify-mcp`, or in `AGENTIFY_MCP_DIR`, which must be a full path. `npm run mcp:stop` needs the same value. `server.log` in it holds tool names, durations and error codes, and no prompt, path or reply of a client. The server's own errors are there with paths of the checkout, in full if it could not start.
- **Node.js** need not be on the client's `PATH`. The start script also looks in Homebrew's folder, `/usr/local/bin`, `/usr/bin` and `~/.nvm`. Set `AGENTIFY_MCP_NODE` to a full path to choose one. The file must be called `node`, or the app cannot be started with it.
- **Linux** needs the full `perl` package, because the base images of Debian 12 and Ubuntu 24.04 lack `JSON::PP`. Without it everything works except the message of a server that cannot start: that reason is then only on stderr, and the client shows a failed connection.
- **To go back,** restore the old command and start a new session.

### MCP tool profiles

Agentify exposes the complete tool surface by default for compatibility. Transcript Library conversations need the core and library profiles:

```bash
node mcp-server.mjs --tool-profile core,library
```

Profiles compose with commas:

```bash
node mcp-server.mjs --tool-profile core,library,browser
AGENTIFY_MCP_TOOL_PROFILE=core,library,context node mcp-server.mjs
```

Available profiles:

- `core` (17 tools): `agentify_query`, `agentify_provider_options`, `agentify_query_transcript`, `agentify_dot_talk`, `agentify_dot_read`, `agentify_dot_wait`, `agentify_research`, `agentify_read_page`, `agentify_list_conversations`, `agentify_read_conversation`, `agentify_download_conversation_artifacts`, `agentify_status`, `agentify_stop_query`, `agentify_list_runs`, `agentify_get_run`, `agentify_wait_run`, and `agentify_image_gen`.
- `library`: native-picker ChatGPT export import, bounded import/recovery status, confirmed scope reassignment, catalog listing and route verification, plus transcript track, sync, retrieval, and local forgetting.
- `browser`: navigation, readiness, window visibility, and tab controls.
- `context`: watch folders, bundles, and artifact management.
- `operations`: listing, opening, retrying, and archiving durable runs.
- `media`: image generation/download and artifact access.
- `admin`: shutdown and bearer-token rotation.
- `full`: every tool; the compatibility default.

A session's profile is fixed when its client starts the MCP server. Restart the MCP connection after changing it so the client refreshes `tools/list`.

## Developer workflows (natural language)
Use plain requests in your MCP client. You usually do not need to call tool IDs directly.

1. **Plan in ChatGPT Pro or Gemini Deep Think, then execute in phases.**
Prompt:
"Open a Gemini tab with key `plan-auth-v2`, ask Deep Think for a migration plan from session cookies to JWT in this repo, and return a 10-step checklist with risk and rollback per step."
Follow-up:
"Now use key `plan-auth-v2` and generate step 1 implementation only, including tests."

2. **Prompt several vendors and compare output quality before coding.**
Prompt:
"Create ChatGPT, Gemini and Kimi tabs with keys `cmp-chatgpt`, `cmp-gemini` and `cmp-kimi`. Send the same architecture prompt to each. Then compare responses in a table by correctness, operational risk, implementation complexity, and testability."

3. **Run incident triage with attached evidence.**
Prompt:
"Open key `incident-prod-api`, send `./incident/error.log` and `./incident/dashboard.png`, and produce: likely root cause, 30-minute hotfix plan, rollback, and validation checklist."

Use explicit tool calls (`agentify_query`, `agentify_read_page`, `agentify_read_conversation`, etc.) when you need deterministic/reproducible runs or when debugging tool selection.

## How to use (practical)

ChatGPT query, image, research, and direct-send requests require a **ChatGPT surface** — either **Chat** (`Ask ChatGPT` / `Message ChatGPT` or `New chat in <project>`) or unified **Work** (`Work with ChatGPT`) under a `ChatGPT` mode header. When the composer shows a legacy Chat/Work switch, a new conversation switches to Chat before setup, and legacy Composer-mode Work-only pages or Codex threads are rejected without replacing them. Deep Research stays Chat-only (refusing explicit `surface: "work"` or Work-only models). `modeIntent: "none"` skips picker selection while retaining this ChatGPT-surface requirement.
- **Require Pro:** use `modeIntent: "extended-pro"`. After a text answer completes, Agentify reloads the conversation and reads the model metadata attached to that answer's message ID. A confirmed mode mismatch returns `mode_intent_activation_failed` while preserving the completed answer in `outputManifest`. The run remains `error`; `agentify_get_run` or `agentify_wait_run` can return its saved text. Unavailable or unknown model metadata produces `modeVerification: "unverified"`, a visible mode-unverified label, and `modeVerificationReason` in `outputManifest` and `metadata.json` naming why: where the last read stopped (for example `conversation_response_not_seen` or `debugger_unavailable`), or `model_slug_unrecognized` when it finished on a model Agentify does not map to a mode. A model slug that ends `-pro` maps to Pro, one that ends `-thinking` to Thinking, and one that ends `-instant` or is a generation with no suffix (`gpt-6-2`) to Instant. `gpt-instant-fallback`, seen on 2026-12-24 UTC answering for an account inferred to be limited, also counts as Instant, so a Pro or Thinking request it answers is a mismatch; a run that asked for Instant succeeds with a `mode downgraded` label notice, `modelUsed: "gpt-instant-fallback"` and the model in `degradedFrom.model`, and, being degraded, publishes no transcript. Numbered `-wm` Work slugs (`gpt-6.3-astra-wm`, `gpt-6-2-thinking-wm`, `gpt-6.1-terra-wm`) verify through `message.metadata.thinking_effort`: `outputManifest.pickerVerification.effort` observes all four effort tokens (`ultra` → `Pro`, `extended` → `High`, `standard`/`medium` → `Medium`, `min` → `Light`), while legacy `modeVerification` / `modeUsed` maps only `ultra` → `extended-pro` and `standard`/`medium` → `thinking` (leaving `extended`, `min`, and unknown or absent effort strings unmapped for `modeUsed` and `unverified` in `modeVerification`). A read that fails for a reason another read may cure (a browser step that failed, a conversation response not seen or not read, answer metadata not yet saved, a 429 or 5xx status) is made again after 2 seconds, up to three reads in all; a read whose browser commands did not stop by its deadline (`response_metadata_deadline`) is not repeated, and no read is repeated after a stop request. At the default 30-second read limit, an answer whose mode cannot be read is reported `unverified` about 94 seconds after it completes (three reads and two waits), or a few seconds later when the last read runs into its deadline, where the single read took up to 30. Every failed read is listed in order in `modeReadFailures` in `outputManifest` and `metadata.json`, as its `reason` and `detail` (the browser's error message, at most 200 characters, or `null`), also on a run whose later read named the mode; the key is absent when no read failed, and it is never evidence of a mode. `modeIntentProvenance` records the composer before sending and never sets `modeUsed`: a run confirmed on Instant was answered by `gpt-6-thinking` (ChatGPT web, 2026-10-17). A run whose mode, model, effort, surface, or Fast selection cannot be confirmed fails closed before typing with `failure.step: "mode"`, `submission: "not-submitted"`, one of the unified two-view picker error codes (`model_intent_unsupported`, `effort_intent_unsupported`, `picker_intent_ambiguous`, `surface_incompatible_with_model`, `fast_toggle_unsupported`, `account_limited`, `picker_confirmation_failed`), and live `availableOptions`; `agentify_retry_run` with `modeIntent` replays it at another mode. `agentify_recheck_run_mode` (`POST /runs/recheck-mode`) reads an unverified run's answer metadata again later, with the same repeats, from the conversation URL and provider message ID the run saved, and sends nothing; it keeps the run's `modeReadFailures`. When the read names a mode, it sets `modeUsed`, `modeVerification: "observed"`, `degradedFrom` and a `mode downgraded` label notice when it differs from `modeIntent` or a fallback model answered the requested mode (`modelUsed` keeps the value saved at completion; the run stays `success`, so a caller that requires Pro checks `modeUsed`), and `modeRecheck` (`checkedAt`, and `completionReason`, the last read's failure at completion; earlier failed reads stay in `modeReadFailures`) in the run record and `metadata.json`, and returns both files in `updatedPaths`; a copy of `metadata.json` taken earlier is stale. If every read fails, it returns the last read's `reason` and changes nothing.
- **Use any [supported site](#supported-sites) by hand:** write a plan/spec in the UI, then in your MCP client call `agentify_read_page` to pull the visible page text into your workflow. For a complete long ChatGPT thread, call `agentify_read_conversation`; it scrolls through virtualized turns, saves the complete rendered capture as a private local artifact, and returns `transcriptPath`, `servedUrl` (the page the tab served), `totalChars`, SHA-256, capture status, and, when the capture is complete, a bounded inline preview. An incomplete read (`complete=false`) is an MCP error with no preview, only a line naming the saved capture, which can lack turns. Its text opens with `structuredCaptureReason=<reason>`, the reason the capture found; for `conversation_generation_active` and `conversation_leading_turn_missing` the next line says what to do, and `structuredContent.next` carries the same advice. Read the file at `transcriptPath` when the preview is shortened or absent. Pass `chatUrl` to read a specific conversation — Agentify navigates there and captures without sending anything, so reading a thread never adds a turn to it. When `chatUrl` names a conversation, the read fails with `read_location_mismatch` and saves nothing unless the tab ended on that conversation.
- **Download files attached anywhere in a ChatGPT conversation:** call `agentify_query_transcript` (or `agentify_read_conversation`), select `ca2_` file keys from per-turn `attachments[]`/`artifacts[]` (or legacy `ca1_` `artifactKey` values from `artifactInventory`), then pass those keys, the same `chatUrl`, and an optional `profileScopeId` (when targeting a non-default profile scope) to `agentify_download_conversation_artifacts`. For ChatGPT file cards, Agentify removes one leading `Open preview of ` from the button label. The filename supplied by the browser must still match. Agentify saves the verified files through the browser without opening a native Save dialog, applies per-file time and size limits, registers validated local files, and returns one terminal outcome per key. Transcript completeness and artifact-inventory completeness remain separate; do not treat a complete transcript as proof that the file inventory is complete.
  Canvas editor documents are not file cards and are not supported by this workflow. Keep them unsupported until a live Canvas surface can be probed and given its own explicit contract.
- **Drive ChatGPT, Gemini or Kimi from your MCP client:** call `agentify_ensure_ready`, then `agentify_query` with a `prompt`. Use a stable `key` per project to keep parallel jobs isolated.
- **Parallel jobs:** create/ensure a tab per project with `agentify_tab_create(key: ...)`, then use that `key` for `agentify_query`, `agentify_read_page`, and `agentify_download_images`.
- **Upload files:** pass local paths via `attachments` to `agentify_query` or `agentify_image_gen` (best-effort; depends on the site UI).
- **Generate/save/reuse artifacts:** use `agentify_image_gen` with optional reference attachments to generate and save images in one call. For general prompts, call `agentify_query`, then `agentify_save_artifacts` or `agentify_download_images`; reuse returned paths in the next `attachments` array.
- **Open the artifact folder quickly:** call `agentify_open_artifacts_folder` or click `Artifacts` in the Control Center.
- **Use local inbox/watch folders:** call `agentify_open_watch_folder`, `agentify_add_watch_folder`, or manage them in the Control Center. Each watched folder has a one-click open button in the UI.
- **Pack files into a prompt:** pass files (not folders) as `contextPaths` to `agentify_query`. Agentify will inline chunked text files into the prompt and auto-attach small binary/image files when useful.
- **Tune large-context packing when needed:** `agentify_query` also accepts `maxContextChars`, `maxContextFiles`, `maxContextFileChars`, `maxContextChunkChars`, `maxContextChunksPerFile`, `maxContextInlineFiles`, and `maxContextAttachments`.
- **Context budgets by site:** the packing defaults depend on the site. ChatGPT and Kimi share one set, and Gemini's is smaller.
- **Long and stuck runs:** a caller's `agentify_wait_run.timeoutMs`, or cancelling the call, only stops that wait. It does not stop the run. Agentify may continue through `reconciling_response`, but the service now has its own hard deadline; terminal reconciliation errors include content-free `responseDebug` and release the provider slot. A caller wait timeout returns the latest run snapshot with `waitTimedOut: true`. For manual break-glass control, `agentify_status` lists the ids of running runs (with `detail: true`, the full `activeQuery` / `runtime.activeQueries`), `agentify_stop_query` requests a stop (with `runId`, of that run only: a run that has ended is left alone), and the Control Center shows a `Stop` button on tabs with a running job.
- **Legacy run proof:** query and research records written before receipt-backed completion load as `unverified`, not `success`, when their receipt is missing, invalid, or belongs to the wrong run kind. List, get, wait, archive, the CLI, MCP, and the Control Center preserve the row while refusing to treat it as verified output. `npm run wait-run` exits 5 for this state.
- **Reuse project context without rebuilding it every time:** save a named bundle with `agentify_save_bundle`, then pass `bundleName` to `agentify_query`.

## Real-world prompt example
Example `agentify_query` input:
```json
{
  "key": "incident-triage-prod-api",
  "promptPrefix": "Prefer precise shell commands and call out risky assumptions.",
  "prompt": "You are my senior incident engineer. I attached a production error log and a screenshot from our monitoring dashboard.\\n\\nGoal: produce a high-confidence triage summary and a safe hotfix plan I can execute in 30 minutes.\\n\\nRequirements:\\n1) Identify the most likely root cause with evidence from the log lines.\\n2) List top 3 hypotheses and how to falsify each quickly.\\n3) Give a step-by-step hotfix plan with exact commands.\\n4) Include rollback steps and post-fix validation checks.\\n5) Keep response concise and actionable.\\n\\nReturn format:\\n- Root cause\\n- Evidence\\n- 30-minute hotfix plan\\n- Rollback\\n- Validation checklist",
  "attachments": [
    "./incident/error.log",
    "./incident/dashboard.png"
  ],
  "contextPaths": [
    "./src/server.ts",
    "./package.json"
  ],
  "timeoutMs": 600000
}
```

## What's new
- Perplexity, Claude, Google AI Studio and Grok no longer take prompts. They can still be opened and read ([supported sites](#supported-sites)).
- Control Center reliability and UX were hardened (state/refresh wiring, tab actions, compact controls, clearer field guidance).
- Local API hardening includes strict invalid JSON handling, key/vendor mismatch protection, and safer tab-key recovery.
- Desktop runtime hardening includes Control Center sandboxing plus dependency security updates.

## Governor (anti-spam)
Agentify Desktop includes a built-in governor to reduce accidental high-rate automation:
- Limits concurrent in-flight queries
- Limits queries per minute (token bucket)
- Enforces minimum gaps between queries (per tab + globally)

You can adjust these limits in the Control Center after acknowledging the disclaimer.

## ChatGPT compatibility status

Agentify observes its declared ChatGPT UI contract only while carrying out an operation you requested. The Control Center, authenticated `/status`, and `agentify_status` with `detail: true` report the **observed cohort** for this installation: map hash, exercised coverage, staleness, apparatus health, and capability results. Unobserved, stale, and incomplete are not healthy. This is not a claim that the map represents the globally latest ChatGPT UI.

The observer is passive: it adds no prompt, navigation, export, retry, background scan, or account action. An **Active canary** that runs by itself and automated selector repair are intentionally deferred; `npm run check-modes` below selects modes only when you start it. Receipt-backed query/research completion and saved artifacts remain authoritative; a DOM match alone cannot certify completion.

### Check that every ChatGPT mode can be selected

ChatGPT changes its model menu without notice, and a query is then refused before Send. To find out first, run this from the checkout against the running app:

```bash
npm run check-modes
npm run check-modes -- --project https://chatgpt.com/g/g-p-.../project
```

It selects `extended-pro`, `thinking` and `instant`, then the other levels of the slider they share, each surface, and each model that `agentify_provider_options` lists, with the code a query uses. It does so on the home page and on the project page you name, types nothing and sends nothing. The levels of the other models are not tried, nor is Deep research, and Fast only when the current setting shows its control. The app selects with the code it loaded at its start, so restart it first if you changed that code.

- **It changes the account's model and level while it works,** and puts them back at the end. It confirms that from a newly loaded page and says `THE SETTING IS NOT BACK` when it could not. The setting is first noted in `mode-check.json` in the state folder. If the app is stopped in between, the note stays, and the next check first puts back what it names. When it cannot select that setting in the menu as it is now, it says so and ends without checking a mode. If it could select the one it found again, it removes the note and the check after it works as usual; otherwise the note stays.
- **It does not leave a setting it might not get back.** It stops before the first mode when the picker refuses the current setting where it already is, or when the account is limited and its level is not the lowest. A limit that the menu shows only later ends the check at the first mode refused for it. By then the setting can already be one that the limited menu does not give back, and the report says so.
- **It refuses to start while a run is active,** and names the run. Until it ends no other run gets a provider slot, so a new one waits, or is refused with a message that says why.
- **Each mode is `works`, `LIMITED`, or `BROKEN` with the picker's own code.** A mode works when a reading of the menu after the selection shows it; when the picker confirmed it and that reading does not, the code is `selection_not_shown`. `LIMITED` is `account_limited`: ChatGPT refused the mode to this account, so nothing is known about whether it can be selected otherwise, and a level that ChatGPT renamed looks the same there. A model that is turned off without a sign of a limit is `turned off`.
- **It also prints how the menu is marked up,** for repairing the picker. The report holds menu labels, codes and the date at which the menu says a limit ends, and no address, page title or prompt.

It exits `0` when every mode the account offers works and the setting is back, `1` when a mode is broken, `2` when the check could not run, or ended early with the setting back, `3` when the setting that this check or an earlier one noted is not back or may not be, `4` when nothing is broken but no selection changed what the menu shows, so selecting was not tested, and `75` when a run is active.

### Updating the ChatGPT UI contract

1. Edit `chatgpt-compatibility.json`. Keep canonical branches first, legacy branches explicit, and every capability dependency anchored or exempted. Do not edit `selectors.json` as a second ChatGPT authority.
2. Update the relevant checked-in fixture under `tests/fixtures/chatgpt-compatibility/`, then run the map, resolver, policy, terminal, and status compatibility tests. A fixture proves resolver semantics; it does not prove current production coverage.
3. Restart both Agentify Desktop and the MCP server (`npm run mcp:stop` for the shared one). They are separate long-lived processes and do not hot-reload the contract or status schema.
4. Exercise only the ordinary operation you already intended to perform. Inspect compatibility status afterward in the Control Center, or with `agentify_status` and `detail: true`. A new map starts unobserved; a legacy/operator-override branch is degraded until the checked-in canonical contract is deliberately updated and reviewed.
5. Keep repair manual. Never promote an observed selector automatically, and never use a compatibility check to bypass a login, challenge, rate limit, access restriction, or protective measure.

Account-risk boundary: this project does not guarantee account safety or immunity from suspension. OpenAI's current Terms of Use prohibit automatically or programmatically extracting data or output and prohibit circumventing restrictions or protective measures; they also permit suspension or termination for policy breaches or risky use. Review the current [Terms of Use](https://openai.com/policies/terms-of-use/) and [account deactivation guidance](https://help.openai.com/en/articles/10562188) before operating browser automation. Passive compatibility observation reduces extra traffic; it does not make automation compliant or ban-safe.

## Limitations / robustness notes
- **ChatGPT UI changes:** follow the structured contract workflow above. `~/.agentify-desktop/selectors.override.json` remains a visible degraded legacy branch, not a silent repair or second authority.
- **Gemini and Kimi page elements:** these providers run on `ProviderCore` with declarative profiles in `providers/<vendor>/profile.json` validated by `providers/profile-schema.mjs`; `selectors.override.json` does not apply to them.
- **Completion detection:** waiting for “stop generating” to disappear + text stability works well, but can mis-detect on very long outputs or intermittent streaming pauses.
- **Image-only transcript turns:** transcript capture never invents text from image pixels or changing image metadata. An otherwise structurally valid mapped message with no text makes sync partial (`conversation_message_text_unavailable`), so it cannot create or advance a complete tracked snapshot. Malformed, duplicate, or reordered provider structure still reports compatibility drift, and so does a fully served conversation of four or more messages in which none produced any text — that pattern means text extraction stopped matching ChatGPT's markup, not that the thread is entirely images.
- **Missing opening turn:** when the transcript scroll quiets at the top of the served thread and that first turn is an assistant turn, the capture is partial with reason `conversation_leading_turn_missing`. `agentify_read_conversation` reports `structuredCaptureReason=conversation_leading_turn_missing` first, with advice to recover the conversation from the export, while its `captureReason` and `reason` carry the older folded name `leading_turn_missing`. The top boundary is still reported as proven, because it was — retrying the scroll will not produce turn 1. Recover such a conversation through the ChatGPT export import instead. This condition does not distinguish a thread that genuinely opens with an assistant turn from one whose opening prompt the provider withheld.
- **Image downloads:** prefers `<img>` elements in the latest assistant message; some UI modes may render images via nonstandard elements.
- **Parallelism model:** “tabs” are separate windows; they can run in parallel without stealing focus unless a human check is required.
- **Security knobs:** default is loopback-only + bearer token; token rotation and shutdown are supported via MCP tools.

## Login troubleshooting (Google SSO)
- Symptom: login shows “This browser or app may not be secure” or the flow never completes.
- Check 1: In Control Center, enable `Allow auth popups (needed for Google/Microsoft/Apple SSO)`.
- Check 2: Retry login from a fresh ChatGPT tab (`Create tab` → `ChatGPT` → `Show`).
- Check 3: If your provider asks for WebAuthn/security key prompts, complete/cancel once and continue; some providers require that step before password/passkey fallback.
- Check 4: Switch to the `chrome-cdp` backend and restart. This uses a real Chrome-family browser and avoids the embedded Electron auth path entirely.

## Build installers (unsigned)
```bash
npm run dist
```
Artifacts land in `dist/`. Source `npm run start` and `npm run dist` require development dependencies; the packaged application embeds Electron.

## Security and data
- Control API binds to `127.0.0.1` on an ephemeral port by default.
- Auth uses a local bearer token stored under `~/.agentify-desktop/`.
- Electron session data (cookies/local storage) is stored under `~/.agentify-desktop/electron-user-data/`.

See `SECURITY.md`.

## Trademarks
Forks/derivatives may not use Agentify branding. See `TRADEMARKS.md`.
