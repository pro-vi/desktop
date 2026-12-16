# ChatGPT Unified Work/Chat Surface, `-wm` Mode Verification, Deep Research, and Anchors

- **Date:** 2026-12-16, from 08:40 PST
- **Status:** Implemented, full suite checked, and read-only live checks run on the restarted app (details below). No live prompt was sent.
- **Surface:** ChatGPT web UI in Agentify Desktop's authenticated Electron session, read over a local DevTools port (`--remote-debugging-port=9339`, 127.0.0.1 only) on a hand-started Electron after verifying the running app had no in-flight queries or running runs (`activeQueries` empty, `inflightQueries` 0, no `running` run).
- **Consent:** No prompt was sent. Menus were opened and closed with Escape; the six-level Power slider was stepped across indices 0–5 on the default project page and restored to its starting level (index 5, `6.3 Astra Pro`).

## Questions

1. Follow-up queries in conversations created on the 6-level Power slider (runs `9324679e`, `1f777c8a`) failed before Send with `chat_surface_activation_failed`: `(chat_surface_required; mode=chatgpt; composer=Work with ChatGPT)`.
2. Every `gpt-6.3-astra-wm` Pro run since 2026-12-15 (`7da46f50`, `9a340c10`, `1d4256ed`, `61bc802c`, `7468198b`, `96eb5ecd`) finished `modeVerification: "unverified"`, `modeVerificationReason: "model_slug_unrecognized"`.
3. `~/.agentify-desktop/compatibility/chatgpt/state.json` reported `verdict: "drift"`: `mode-model` failed 16 times (`anchor-postcondition-failed`), and `submit` degraded 4 times (`legacy-branch`).
4. What else shifted across the latest ChatGPT UI (collapsed sidebar, model picker, `+` menu, Deep Research, attachments)?

## Live observations

### 1. Chat vs Work surface

ChatGPT has removed `[aria-label="Composer mode"]` across every inspected surface (`home`, default project, existing Pro `-wm` thread, existing Thinking `-wm` image thread, existing Instant thread, and standalone `/c/` thread). The sidebar mode menu button `button[aria-label="Switch mode, current mode: ChatGPT"]` selects between **ChatGPT** and **Codex**, and remains attached in the DOM with a `0×0` rect when the sidebar is collapsed (`Hide sidebar`).

Within ChatGPT mode, Chat vs Work is determined by the 6-level Power slider (`data-merged-picker="true"`):

| Slider `aria-valuenow` | Status line (`aria-describedby`) | Closed trigger `data-selected-reasoning-effort` | Model slug | React `isWorkConversation` | Open menu has `Fast` (`menuitemcheckbox`) | Existing thread composer `aria-label` | `+` menu includes Deep research |
|---|---|---|---|---|---|---|---|
| 0 | `Instant, 1 of 6.` | `none` | `gpt-6-2` | `false` | no | `Ask ChatGPT` | **yes** |
| 1 | `Medium, 2 of 6.` | `medium` | `gpt-6-2-thinking-wm` | `true` | no | `Work with ChatGPT` | **no** |
| 2 | `High, 3 of 6.` | `high` | `gpt-6-2-thinking-wm` | `true` | no | `Work with ChatGPT` | — |
| 3 | `Light, 4 of 6.` | `low` | `gpt-6.3-astra-wm` | `true` | yes | `Work with ChatGPT` | — |
| 4 | `Medium, 5 of 6.` | `medium` | `gpt-6.3-astra-wm` | `true` | yes | `Work with ChatGPT` | — |
| 5 | `Pro, 6 of 6. Consumes usage faster` | `ultra` | `gpt-6.3-astra-wm` | `true` | yes | `Work with ChatGPT` | **no** |

- New chats on `https://chatgpt.com/` read `aria-label="Ask ChatGPT"` even when `6.3 Astra Pro` (`isWorkConversation: true`) is selected; new chats on `/g/<project>/project` read `New chat in <Project>`.
- Every existing thread on levels 1–5 (`gpt-6-2-thinking-wm` and `gpt-6.3-astra-wm`) renders the `Summary` / `Outputs` / `Sources` panel and labels its composer `Work with ChatGPT`.
- On levels 3–5 (`6.3 Astra`), the open model menu adds `<div role="menuitemcheckbox" aria-label="Fast">Increased usage</div>`, which previously matched `modeIntentForLabel`'s `\bfast\b` as `'instant'`.

### 2. Saved `/backend-api/conversations/<id>` metadata

Read through `Network.responseReceived` + `Page.reload` (same path as `readChatGptResponseMode`):

| Conversation | Requested mode | Assistant `model_slug` | `resolved_model_slug` | `thinking_effort` |
|---|---|---|---|---|
| `6b229684` (run `7468198b`) | `extended-pro` | `gpt-6.3-astra-wm` | `null` | `ultra` |
| `6b210482` (run `9a340c10`) | `none` (Pro active) | `gpt-6.3-astra-wm` | `null` | `ultra` |
| `6b21d247` (run `d93d0944`, image) | `thinking` | `gpt-6-2-thinking-wm` | `null` | `standard` |
| `6b21f96e` (runs `50dfae85`, `fe896ed7`) | `instant` | `gpt-6-2` | `gpt-6-2` | absent |

One `-wm` slug covers multiple levels (`gpt-6.3-astra-wm` covers Light, Medium, Pro; `gpt-6-2-thinking-wm` covers Medium, High), so a `-wm` slug verifies only when paired with `thinking_effort` (`ultra` -> `extended-pro`, `standard`/`medium` -> `thinking`; Light/High/absent stay `null` / unverified).

### 3. Compatibility anchors & `+` menu

| Anchor | Previous canonical (0 matches live) | Current live DOM |
|---|---|---|
| `chat-mode-button` | `button[data-codex-intelligence-trigger]` (fell back to `button[aria-label*="pro" i]`, matching sidebar `"Project sidebar options"` buttons and failing postcondition 16×) | `button[data-composer-navigation-target="reasoning"]` (`aria-label="Select ChatGPT model"`, `data-selected-reasoning-effort`) |
| `send-button` | `form[data-chatgpt-composer] button[type="submit"]` (attribute gone; fell back to legacy) | `form[data-composer-placement] button[type="submit"]` (`data-composer-placement="home"` or `"thread"`) |
| `composer-menu-button` | `button[data-testid="composer-plus-btn"]` (fell back to legacy) | `button[data-composer-navigation-target="add-context"]` (`aria-label="Add files and more"`) |
| `research-mode-option` | `button[aria-label*="deep research" i]` / `[data-composer-plugin-impression-id=...]` | `button[data-plugin-impression-id="connector_openai_deep_research"]` inside `[data-composer-overlay-floating-ui]` (present only at level 0 / `Instant`) |

## Changes

- **Unified Chat/Work surface check (`chatgptComposerSurface` in `chatgpt-controller.mjs`):** Read `button[aria-label^="Switch mode, current mode:"]` preferring visible and falling back to attached DOM nodes so a collapsed sidebar keeps `mode === 'chatgpt'`. Under `mode === 'chatgpt'` with no `[aria-label="Composer mode"]` group at all, accept `Ask/Message ChatGPT`, `New chat in <Project>`, and `Work with ChatGPT` (`surface: 'work'`). Keep refusing Codex (`mode !== 'chatgpt'`), legacy Work-only pages without a ChatGPT header, unknown labels, and pages with a visible or hidden `[aria-label="Composer mode"]` switcher.
- **`-wm` response mode verification (`chatgpt-response-mode.mjs`, `chatgpt-controller.mjs`, `http-api.mjs`):** Extract optional `thinkingEffort` from `message.metadata.thinking_effort` into `responseModeEvidence` and map numbered `-wm` slugs via `thinkingEffort` (`ultra` -> `extended-pro`, `standard` / `medium` -> `thinking`; Light/High/absent stay unverified).
- **Mode picker fixes (`chatgpt-ui-primitives.mjs`, `chatgpt-controller.mjs`):** Recognize `Select ChatGPT model 6.3 Astra Pro` and `6.3 Astra Pro` as `extended-pro` without opening the menu; recognize `data-composer-navigation-target="reasoning"` and `Select ChatGPT model` as high-confidence triggers; block `Fast` (`Increased usage` / `role="menuitemcheckbox"`) from matching `instant`; exclude editable prompt nodes and their wrappers from mode/model `triggerPool` (fixes `mode-picker-draft-click`).
- **Deep Research on Work-model tabs (`#openComposerAction`, `#activateResearchModeImpl`):** Stop toggling `+` open/closed when the overlay renders items without Deep Research (`research_option_absent_in_menu`), switch the slider to `instant` (Chat model), close any open model menu, and reopen `+` once to select `button[data-plugin-impression-id="connector_openai_deep_research"]`.
- **Compatibility map & selectors (`chatgpt-compatibility.json`, `selectors.json`, `mcp-server.mjs`):** Promote the observed canonical branches for `chat-mode-button`, `send-button`, `composer-menu-button`, and `research-mode-option`, keeping previous canonical selectors as legacy fallbacks.

## Live read-only checks on restarted app

Restarted the normal production Electron app (`PID 3687`, port `52808`, `startedAt: 2026-12-16T17:22:56.788Z`, no `--remote-debugging-port`) on the modified tree (`base 0dfd996`, dirty) with nothing sent to ChatGPT:

1. **Readiness across Chat and Work surfaces (`/ensure-ready` on an owned temporary tab, closed afterwards):**
   - `https://chatgpt.com/` → `promptVisible: true`, `chatSurface: { active: true, reason: "chat_surface_confirmed", surface: "chat", mode: null, composerLabel: "Ask ChatGPT" }`.
   - Default project (`/g/g-p-69c9d0b3…/project`) → `promptVisible: true`, `chatSurface: { active: true, reason: "chat_surface_confirmed", surface: "chat", mode: "chatgpt", composerLabel: "New chat in Agentify" }`.
   - Existing Pro Work thread (`6b229684`, `gpt-6.3-astra-wm`) → `promptVisible: true`, `chatSurface: { active: true, reason: "chat_surface_confirmed", surface: "work", mode: "chatgpt", composerLabel: "Work with ChatGPT" }`.
   - Existing Thinking Work image thread (`6b21d247`, `gpt-6-2-thinking-wm`) → `promptVisible: true`, `chatSurface: { active: true, reason: "chat_surface_confirmed", surface: "work", mode: "chatgpt", composerLabel: "Work with ChatGPT" }`.
   - Existing Instant Chat thread (`6b21f96e`, `gpt-6-2`) → `promptVisible: true`, `chatSurface: { active: true, reason: "chat_surface_confirmed", surface: "chat", mode: "chatgpt", composerLabel: "Ask ChatGPT" }`.
2. **Conversation reads (Work and Chat):**
   - Public stdio MCP `agentify_read_conversation` (two warm captures on Work thread `6b229684`, owned tab closed afterwards): both returned `complete: true`, `messageCount: 2`, `captureReason: null`, `structuredCaptureReason: null`, and identical saved transcript SHA-256 (`78412e15…`).
   - HTTP `/read-conversation` on Instant thread `6b21f96e`: `complete: true`, `messageCount: 6`, `captureReason: null`.
3. **Mode verification recheck on existing `gpt-6.3-astra-wm` Pro runs:**
   - Public stdio MCP `agentify_recheck_run_mode` on unverified run `7468198b-822f-4455-9799-1e6efb64fed0`: first call returned `changed: true`, `modeUsed: "extended-pro"`, `modeVerification: "observed"`, `modeVerificationReason: null`, `responseModeEvidence: { modelSlug: "gpt-6.3-astra-wm", thinkingEffort: "ultra" }`, updating both run JSON and `metadata.json` with matching `modeRecheck`; second call returned `changed: false` and left both files byte-identical.
   - HTTP `/runs/recheck-mode` on unverified run `96eb5ecd-595e-4831-b26c-35049b5978d0`: returned `changed: true`, `modeUsed: "extended-pro"`, `modeVerification: "observed"`, `thinkingEffort: "ultra"`.
4. **Official local browser E2E (`node scripts/e2e-mcp-live-browser.mjs`):**
   - Exited `0` with `result: "verified"`, `cleanup: "owned-tab-closed"`, exercising all 9 `LOCAL-BROWSER` MCP methods (`coldReady: true`, `warmReady: true`, `statusReadyCount: 2`, `pageReadCount: 2`, `showAndHide: true`).
5. **Compatibility verdict (`agentify_status` `detail: true` after checks):**
   - `verdict: "observed-healthy"`, `contractHash: "f1f6bb1ada9ccf804f1a650cb3beb5537276faabc6802c2ab4078a004e45234a"`, `readiness: ok / postcondition-satisfied`, zero `fail` or `degraded` capabilities (send-only capabilities `composer`, `submit`, `mode-model`, `response`, `research` stay `skip / not-observed` until a live send runs).
6. **Full deterministic test suite (`npm test`):**
   - 1444 / 1444 passed, 0 failed, 0 skipped.

### Not live-tested yet (requires scoped live-send consent)

- Live follow-up send in an existing Work (`-wm`) conversation (`Work with ChatGPT` composer).
- Live fresh `extended-pro` send (exercising the promoted `chat-mode-button` and `send-button` anchors and inline `-wm` + `thinking_effort` response verification on the first write).
- Live Deep Research activation and run starting from a Work-model tab (exercising the Work → `instant` switch + `+` menu retry).
- `thinking_effort` values for 6.2 Sol `High` (level 2) and 6.3 Astra `Light` (level 3) answers (stay unverified / `null` until observed).
