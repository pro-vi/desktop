# ADR 0021: Discoverable Multi-Provider Picker and Surface Control

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** Agentify Desktop maintainer (`2026-12-17-agentify-models-and-queryable-chat` mission; revised after Codex `gpt-6.3-astra` review `01a2830a-2d4b-7af3-a21b-cef49d9dc091`)
- **Amended:** 2026-12-23: ChatGPT levels are selected by the name the page gives, not by position (see "Amendment")
- **Supersedes:** ADR 0005 (Pin Only the ChatGPT Intelligence Axis)

## Context

ADR 0005 declined programmatic generation/model selection on ChatGPT and pinned only `modeIntent`, freezing `CHATGPT_MODEL_INTENTS` to two obsolete tokens (`gpt-5.5-pro`, `gpt-5.4-pro`). Gemini (`GEMINI_MODE_INTENTS`) and Kimi (`KIMI_MODE_INTENTS`) similarly hardcoded static tables and rejected `modelIntent` at the HTTP layer.

Live probes on 2026-12-16/17 showed that all three providers expose **conditionally dependent**, account-tier-varying multi-axis pickers that rotate faster than hardcoded enums:

- **ChatGPT (`chatgpt.com`):** A merged two-view Radix menu (`button[data-composer-navigation-target="reasoning"]`). View 1 holds a 6-level Power slider with **two distinct `Medium` steps** (`0: Instant` on Chat `gpt-6-2`; `1: 6.2 Sol Medium` and `2: 6.2 Sol High` on Work `gpt-6-2-thinking-wm`; `3: 6.3 Astra Light`, `4: 6.3 Astra Medium`, and `5: 6.3 Astra Pro` on Work `gpt-6.3-astra-wm`) plus a `Fast` checkbox (`role="menuitemcheckbox"`) present only on Astra levels. Clicking `data-model-picker-view-toggle="true"` flips to View 2 (`Default`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`) and an `Older models` submenu of 10 models (3 already labeled `"Leaving on December 23"`). The inactive view stays mounted with non-zero bounding rects inside an `opacity: 0` ancestor, so hit-test and ancestor-opacity checks are required. Chat vs Work surface is observable via React fiber `isWorkConversation`, `-wm` slugs, and composer labels (`Ask ChatGPT` vs `Work with ChatGPT`).
- **Gemini (`gemini.google.com`, Base UI `20261216.11_p0`):** `[data-test-id="bard-mode-menu-button"]` (`aria-label="Selected model: Neon High"`) opens a `[data-base-ui-portal]` menu with `role="menuitemradio"` purpose/model options (`Auto`, `Everyday help / 4 Hydrogen`, `Deeper analysis / 4 Neon`, `Code & complex work / 4 Carbon`) and a `Thinking level` submenu (`Low`, `Medium`, `High`). Tools (`Upload files`, `Create images`, `Canvas`, `Search Google`, etc.) live under `button[aria-label="Open input menu to select tools and upload types"]`. Sublabels can be replaced by quota text after an answer.
- **Kimi (`www.kimi.ai` / `www.kimi.com`):** `[data-testid="model-select-trigger"]` exposes main models (`data-moon-key`), a `More models` submenu (`K3`), and an independent `Thinking effort` submenu (`Standard`, `High`), where post-answer verification previously checked `model` only.

## Decision

Replace static model whitelists with a **live-discoverable, conditionally aware multi-axis picker contract** enforced fail-closed with per-axis verification provenance across ChatGPT, Gemini, and Kimi.

### 1. Unified wire parser and orthogonal axes

One shared parser (`parsePickerRequest` in `picker-contract.mjs`) serves HTTP, MCP, stored keys, and retries. On the wire (`POST /query`, `agentify_query`), top-level `model` stays the existing vendor/tab selector hint (`"chatgpt" | "gemini" | "kimi"`) for backward compatibility. Callers express picker selection via top-level `modelIntent`, `effort`, `surface`, `fast` (and/or legacy `modeIntent`, or an equivalent nested `pickerIntent` object, rejecting contradictory combinations with HTTP 400 `picker_intent_conflict`):

- **`model` (wire: `modelIntent`):** target model label, purpose label, slug, or menu key matched live after normalizing whitespace/case and stripping transient badges (such as `"Leaving on …"` or icon ligature text).
- **`effort`:** `string | number` — normalized reasoning/power effort (`ChatGPT`: `"instant" | "light" | "medium" | "high" | "pro"` or explicit slider step `0..5`, preserving numeric `0` without falsy coercion; `Gemini Ultra`: `"low" | "medium" | "high"`; `Kimi`: `"standard" | "high"`).
- **`surface`:** workspace surface (`ChatGPT`: `"chat" | "work"`; `Gemini` / `Kimi`: `"chat"`). Tool workflows (`imageGeneration`, `research` / Deep Research, `canvas`) remain explicit workflow/tool flags rather than overloaded into Chat vs Work surface state:
  - On ChatGPT, omitting `surface` allows either Chat or Work (refusing Codex). Explicit `surface: "chat"` requires `isWorkConversation === false`; explicit `surface: "work"` requires `isWorkConversation === true`. Any incompatible combination (e.g. `surface: "chat"` with Work-only `GPT-6.3 Astra`, or `research` combined with an explicit Work-only `modelIntent` or `surface: "work"` pin where Work-to-Instant switching would violate the caller's pin) **fails closed before Send** with `surface_incompatible_with_model`.
  - On Gemini, Deep Research stays refused until a final-report completion contract exists (ADR 0017).
- **`fast`:** optional boolean (`true` or explicit `false`, never coerced away) for ChatGPT's `Fast` checkbox. Passing `fast: true` where no `Fast` control exists fails closed with `fast_toggle_unsupported`; passing `fast: false` where no `Fast` control exists is allowed as a no-op and recorded with `status: 'unverified', source: 'no_fast_control'`.

### 2. Conditionally aware live discovery (`listOptions`)

Add a read-only discovery endpoint (`POST /provider-options`) and `core`-profile MCP tool (`agentify_provider_options`).

- Executes under `ProviderCore`'s same exclusive tab lock (`runExclusive`), restores only UI overlays opened by discovery (never changing the active model selection), and never sends a prompt.
- Returns `ProviderOptionsSnapshot` carrying **conditional compatibility** rather than flat independent lists:
  - `current`: `{ model, effort, sliderIndex, surface, fast, rawLabel, slug }`
  - `models[]`: each item carries `{ optionId, label, sublabel, group: 'primary'|'older'|'more', selected, disabled, impliedSurface: 'chat'|'work'|'unknown', supportsFast: true|false|'unknown', compatibleEfforts: EffortOption[] | 'unknown' }`
  - `efforts[]` (currently applicable effort/slider steps, each carrying `{ optionId, label, sliderIndex?, modelLabel?, impliedSurface, supportsFast, selected, disabled }`)
  - `surfaces[]` and `tools[]` (e.g. ChatGPT Chat/Work + Deep Research; Gemini Chat + Create images + Canvas)
- On ChatGPT, menu enumeration filters strictly by hit-test (`document.elementFromPoint`) and non-zero ancestor opacity, explicitly toggling `data-model-picker-view-toggle="true"` for View 2 and opening `Older models` for the submenu.

### 3. Deterministic legacy alias resolution and ambiguity refusal

- **ChatGPT:** `modeIntent: "extended-pro"` → slider step `5` (`effort: "pro"`, `surface: "work"`); `"thinking"` → deterministic tie-break to slider step `1` (`6.2 Sol Medium`, preserving prior behavior) when `modelIntent` is unset, or `{ effort: "medium" }` when a model is pinned; `"instant"` → slider step `0` (`effort: "instant"`, `surface: "chat"`); `"none"`/`"off"`/`"skip"` → opt out of picker mutation. Passing explicit `effort: "medium"` on `Default` without `modelIntent` or `sliderIndex` (where both `6.2 Sol Medium` step 1 and `6.3 Astra Medium` step 4 exist) fails closed with `picker_intent_ambiguous` listing both steps unless disambiguated by `modelIntent` or slider step!
- **Gemini:** `modeIntent: "fast" | "thinking" | "pro" | "deeper" | "code"` maps to the corresponding purpose option label.
- **Kimi:** `modeIntent: "instant" | "k2.8-preview" | "k3" | "k3.1-pro"` maps to `{ model, effort }`.

### 4. Re-read-all confirmation and per-axis verification provenance

- **Pre-send:** Resolve a compatible plan across all requested axes, apply changes, and **reread ALL requested axes** after every action capable of altering another axis (e.g., switching model can reset effort, surface, or `Fast`), then confirm again immediately before Send. Any missing, disabled, ambiguous, or drifted axis fails closed (`picker_intent_conflict`, `picker_intent_ambiguous`, `model_intent_unsupported`, `effort_intent_unsupported`, `surface_incompatible_with_model`, `fast_toggle_unsupported`, `picker_confirmation_failed`) carrying `availableOptions`, and nothing is sent.
- **Post-answer (per-axis provenance—never conflating UI confirmation with backend metadata):**
  Run records store a structured per-axis `pickerVerification` object (`{ model, effort, surface, fast }`), where each axis independently records `{ requested, confirmedBeforeSend, afterAnswer, status: 'observed' | 'composer_confirmed' | 'unverified' | 'mismatch', source }`:
  - **ChatGPT:** `model`, `effort`, and `surface` (`-wm` vs non-`-wm`) verify from `/backend-api/conversations/<id>` (`status: 'observed'`, `source: 'response_metadata'`, repeated up to `MODE_READ_LIMIT` per ADR 0018), mapping live-observed `-wm` `thinking_effort` values (`ultra` → `Pro`, `extended` → `High`, `standard`/`medium` → `Medium`, `min` → `Light`) while leaving unprobed/unknown effort strings `'unverified'`. **`fast`** is reported as `composer_confirmed` (never inferred as backend-observed unless response metadata exposes a verified fast field).
  - **Gemini:** `model` and `effort` (`Thinking level`) verify from reopened Base UI menu + trigger `aria-label` (`status: 'composer_confirmed'`, `source: 'mode-picker-menu-after-answer'` / `'mode-picker-trigger-after-answer'`), ignoring quota notices in sublabels.
  - **Kimi:** Both `model` (`span.name`) and `effort` (`span.current-effort`) verify visibly after answer (`status: 'composer_confirmed'`, `source: 'composer_after_answer'`), reporting `degradedFrom` if either drifted.
  - Legacy top-level run fields (`modeUsed`, `modelUsed`, `modeVerification`, `degradedFrom`) are derived deterministically from `pickerVerification`.

## Amendment: 2026-12-23

ChatGPT now also serves a menu that is not merged with Work (`data-merged-picker="false"`): its slider's length depends on the model, Pro is the fifth of five levels, and every level answers on Chat. The positions in section 3 describe the merged six-level menu only.

- A legacy mode or a named `effort` is confirmed only when the page's status line names that level for the thumb's own position. Where discovery cannot name the levels (it moves nothing, so it reads only the current one, and marks the rest `named: false`), selection moves the thumb until the name matches, and fails before Send when none does.
- `extended-pro` and `thinking` no longer imply a surface; it comes from the confirmed level. A caller's `surface` pin is checked against the live menu.
- `Latest` is this menu's entry that pins no model, as `Default` is on the merged one.

[Evidence](../probes/2026-12-23-chat-only-model-menu.md).

On 2026-12-24 UTC an account inferred to be limited got a menu with an "Add credits" row, two models disabled, and a slider that never named Pro or Medium ([evidence](../probes/2026-12-23-chat-only-model-menu.md#the-menu-of-a-limited-account)).

- A row that sells credits is never returned as a model, so it cannot be asked for. A click in the model list is made only when a second read, with the pointer on the row, shows it in the same place. A credits row that appears after that read, before the button is released, would still take the click.
- A press on a level the menu does not offer can open a dialog over it; whether ChatGPT's does was not seen. Selection then ends before its next press, because a button of that dialog would take it, and the refusal gives `dialog_opened`. A dialog that was open before does not count. One that opens elsewhere at that moment does if something else covers the slider or the menu closes, and the selection is then refused though it might have gone on. A dialog that appears more than 400 ms after a press can still take the next one.
- No text stating a limit was read from the menu. Discovery infers one (`accountLimited: true`) only when the menu both offers credits and has a model disabled; either alone has another reading. A model that menu turned off, or a level it does not offer, is then refused before Send as `account_limited`, with what was found open in `supported`.
- On 2026-12-25 `npm run check-modes` found the words "usage" and "until" together in that menu, and "usage", "limit" and "reached". The sentences were not read. `accountLimitedUntil` holds what follows "until" where it is a date or a time.
- A page that has just loaded can show the full menu until it learns of the limit (seen the same day). When such a menu refuses a request, the menu is read once more, and if it is then a limited one, the request is asked of that. After `dialog_opened` it is not read again, so that refusal does not name the limit. Every other refusal by a menu that shows no limit takes one to two seconds longer. A request that the first menu confirms is not checked again before Send (`BACKLOG.md`, "menu-before-limit").
- A level the page names Instant is on Chat, whatever the menu, unless its model is Work-only.
- `gpt-instant-fallback` answered while that menu read Instant (the query selected no level). It verifies as `instant`, so a Pro or Thinking request it answers is a mode mismatch, and it is a `mismatch` on the model axis, so a caller who asked for Instant sees the run marked `mode downgraded`. Being degraded, that run publishes no transcript (ADR 0011).

## Rationale

- **Rejected — static whitelists or flat independent option arrays:** Static lists rot within days (ChatGPT sunsetting 3 models on Dec 23; Gemini Base UI migration), while flat arrays cannot represent ChatGPT's two `Medium` positions or model-dependent `Fast` / surface rules.
- **Chosen — conditionally aware live discovery + fail-closed re-read + per-axis verification:** Keeps ADR 0005's strict safety invariant while enabling arbitrary model, effort, `Fast`, and surface control across all three providers.

## Consequences

Positive:

- Flexible, fail-closed selection across Chat vs Work, Astra vs older models, all 6 ChatGPT Power slider levels, ChatGPT `Fast`, Gemini Ultra models + `Thinking level` (`Low`/`Medium`/`High`), and Kimi models + `Thinking effort` (`Standard`/`High`).
- Callers see exact per-axis verification honesty (`observed` vs `composer_confirmed` vs `unverified` vs `mismatch`) and live `availableOptions` on refusal.

Negative:

- Explicit multi-axis pinning and live discovery add menu open/re-read interactions (~0.5–1.5 s) and require strict tab exclusivity.
- Ambiguous `effort: "medium"` on ChatGPT without `modelIntent`/step now requires disambiguation rather than guessing between 6.2 Sol Medium and 6.3 Astra Medium.

## Revisit Triggers

- ChatGPT removes `data-model-picker-view-toggle` or exposes a direct Fast/model field in `/backend-api/conversations/<id>`.
- Gemini or Kimi exposes authoritative per-message server model/effort metadata, allowing upgrade from `composer_confirmed` to `observed`.

## References

- `picker-contract.mjs`, `providers/chatgpt/picker.mjs`, `providers/gemini/picker.mjs`, `providers/kimi/picker.mjs`
- `chatgpt-mode-intent.mjs`, `chatgpt-response-mode.mjs`, `mcp-tools.mjs`, `mcp-tool-profile.mjs`
- Superseded ADR: `docs/adr/0005-pin-only-the-chatgpt-intelligence-axis.md`
- Related ADRs: ADR 0004, ADR 0018, ADR 0020
- Live evidence: `docs/probes/2026-12-16-chatgpt-work-chat-and-anchors.md`, `docs/probes/2026-12-17-multi-provider-live-verification.md`
