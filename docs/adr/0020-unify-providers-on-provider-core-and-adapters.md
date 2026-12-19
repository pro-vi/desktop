# ADR 0020: Unify ChatGPT, Gemini, and Kimi on ProviderCore and Capability-Scoped Adapters

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** Agentify Desktop maintainer (`2026-12-17-agentify-models-and-queryable-chat` mission; revised after Codex `gpt-6.3-astra` review `01a2830a-2d4b-7af3-a21b-cef49d9dc091`)
- **Supersedes:** ADR 0017 (two-engine split between `OneShotController` and `ChatGPTController`)
- **Amends:** ADR 0001 (extends tagged locations beyond ChatGPT), ADR 0019 (moves Gemini image generation onto `ProviderCore` + `GeminiAdapter.capabilities.imageGen`)

## Context

Agentify Desktop currently runs two parallel automation engines:

- `ChatGPTController` (`chatgpt-controller.mjs`), a monolithic controller that owns ChatGPT's query steps, virtualized conversation capture, compatibility observations, Deep Research, and Dot messaging.
- `OneShotController` (`oneshot-engine.mjs`), created by ADR 0017 to run Gemini and Kimi as fresh-chat one-shot queries without continuation, transcripts, or general model selection.

Both engines duplicate the same browser lifecycle machinery (tab exclusivity, bounded navigation, readiness/challenge/needs-attention handling, stop/abort signaling, pointer/keyboard gestures, base64 `DataTransfer` uploads + 4-tier chip matching, prompt staging comparison, ADR 0014 prompt delivery, submission monotonicity, soft/hard deadline waiting, and DOM-to-Markdown capture), while `'chatgpt'` and `chatgpt-location.mjs` are hardcoded across fifteen cross-cutting modules.

Live inspection on 2026-12-16/17 confirmed that ADR 0017's and ADR 0019's revisit triggers have fired: ChatGPT reshaped its merged picker and paginated `/backend-api/conversations/<id>`, Gemini migrated (`boq_gemini-web-uiserver_20261216.11_p0`) from Angular Material to React + Base UI with 16-hex server exchange IDs (`div[id="<16-hex>"]`), and the maintainer directed a ground-up unified multi-provider rebuild across ChatGPT, Gemini, and Kimi that absorbs `docs/plans/2026-12-15-002-refactor-split-controller-by-step-plan.md` (Plan 002) as a byproduct.

## Decision

Replace the two-engine split with one shared **`ProviderCore`** (`provider-core.mjs`) that owns **orchestration, operation binding, and monotonic submission gating**, paired with capability-scoped **`ProviderAdapter`** modules (`providers/<vendor>/adapter.mjs`) that produce **explicit, provider-specific completion and identity evidence**.

### 1. Shared orchestration vs provider-specific evidence

`ProviderCore` enforces *when* an operation may proceed, *which* evidence is required before advancing, and *what* happens when evidence is missing—without pretending that ChatGPT, Gemini, and Kimi prove success the same way:

- **Shared in `ProviderCore`:**
  - A FIFO lock per tab (`TabMutex`) and bounded navigation. Only the active operation can reenter the lock. A timeout prevents new work until the underlying operation settles.
  - Readiness, challenge, and needs-attention state machine (delegating site-specific challenge probes and `blockedUrls` to the adapter).
  - **Monotonic 5-stage submission lifecycle (`run-failure.mjs`):**
    `not_submitted → dispatch_possible → submission_observed → answer_identified → answer_qualified`.
    The core records `dispatch_possible` before the first input that can submit the prompt. It waits for the run record to save `unknown` before allowing that input. A single-click adapter enters this stage before `clickSend`. The ChatGPT adapter uses the same check for form submission, pointer input and keyboard fallbacks, including Shift+Return while typing. The attempt keeps the document URL, scoped identity, pre-send baseline, confirmed selection and any stop-control token. A new chat acquires its identity when the provider assigns a conversation URL. Any error, stop, navigation, or timeout after `dispatch_possible` preserves that state; retry must verify whether the prompt landed before resending, and late events from a timed-out/quarantined operation can never qualify a subsequent run.
  - Optional capabilities (`research`, `imageGen`, `picker`) execute inside the same `ProviderCore` run/submission lifecycle and may never silently override an already-confirmed caller selection.
  - Pointer/keyboard primitives, base64 `DataTransfer` upload + 4-tier chip matching, `compareStagedPrompt`, ADR 0014 prompt delivery, shared DOM-to-Markdown serializer, `imagePixelSize`, and shared `pageScript` / `pageHelpers` (`page-script.mjs`).
- **Explicit on each `ProviderAdapter`:**
  - Core contract: `id`, `name`, `location`, `entry`, `picker`, `composer`, `wait` (producing provider-specific turn-identity & completion evidence), and `capture`.
  - Optional capability extensions (omitted—never stubbed—when unsupported): `capabilities.compatibility` (ADR 0004), `capabilities.responseMetadata` (ADR 0018), `capabilities.research`, `capabilities.dot` (ADR 0016), `capabilities.imageGen` (ADR 0019), `capabilities.backendTranscript` (ADR 0022), `capabilities.conversationArtifacts` (ADR 0006, ADR 0022).
  - Separate static provider descriptors (`providers/descriptors.mjs`) from runtime adapter construction (`providers/registry.mjs`) so location and identity layers never depend on browser-automation modules.

### 2. Canonical account-scoped `ProviderLocation` and `ConversationIdentity`

Generalize `chatgpt-location.mjs` and `conversation-identity.mjs` behind `provider-location.mjs` with **one canonical identity encoding** (`{ provider, profileScopeId, providerConversationId }`, formatted `${provider}/${profileScopeId}/${providerConversationId}`):

- **`profileScopeId` encodes both browser-profile namespace and provider account/origin scope (never ambiguous):**
  - **ChatGPT:** `<profileNamespace>` (default `profile-main`); locations cover `home`, `project-home`, `standalone-conversation`, `project-conversation`, `shared-snapshot`.
  - **Kimi:** `<profileNamespace>:kimi-ai` (`https://www.kimi.ai/chat/<id>`) vs `<profileNamespace>:kimi-com` (`https://www.kimi.com/chat/<id>`). Exact host origin is always carried in both `profileScopeId` and `location.origin` because the two origins hold separate account systems.
  - **Gemini:** `<profileNamespace>:acct-0` (`/app/<id>` or `/u/0/app/<id>`) vs `<profileNamespace>:acct-<digit>` (`/u/<digit>/app/<id>`). Account slot is preserved as a routing coordinate in `location.accountIndex` and `location.conversationUrl`; when account-slot binding across restarts cannot be verified against an observed account identifier, durable reuse checks slot consistency and fails closed on mismatch.
- **One canonical identity comparison everywhere:** `transcript-sync.mjs` `resolveSource`, `transcript-store.mjs`, `TailCaptureCache`, operation leases, continuation, retry, downloads, and Control Center UI all match on full scoped identity `(provider, profileScopeId, providerConversationId)`—eliminating the existing `(provider, providerConversationId)` cross-account collision in `resolveSource`. Any disagreement between `identity`, `chatUrl`, `liveSourceId`, saved key metadata, and live tab location is rejected fail-closed.
- **`projects.json` persistence (`state.mjs`):** Persists `{ vendorId, location, projectUrl, conversationUrl, modeIntent, pickerIntent }`, decoding legacy entries without `vendorId` as `'chatgpt'` while preserving Gemini and Kimi keys across restarts.

### 3. Provider-specific multi-turn turn-identity proofs (preserving ADR 0009)

- **ChatGPT:** Pre-send baseline and completion gate match on server message UUID (`[data-chatgpt-search-unit-key]` / `[data-message-id]`).
- **Gemini:** Matches on the live 16-hex server exchange wrapper ID (`div[id="<16-hex>"]`, emitting `<exchangeId>:user` and `<exchangeId>:assistant`) with `section[data-test-id="model-response"][data-turn-status="settled"]` (legacy Angular selectors kept as fallback branches).
- **Kimi:** Because Kimi currently exposes no verified server message IDs, count growth or a trailing answer hash alone is insufficient (vulnerable to virtualized remounting or repeated `"OK"` replies). Before Send, Kimi records a pre-send tail overlap (ordered user+assistant text hashes and count); after Send, completion requires **both** the newly submitted user turn (passing prompt delivery) **and** a newly mounted assistant turn immediately following that user turn in document order. The Kimi adapter has no stable provider message ID. A complete sync still makes history searchable. Its run reports `transcript.state: "failed"` with `answer_turn_unverified` and keeps the saved answer. A partial sync reports its capture failure.

### 4. Decoupled HTTP, Run-Store, and Browser Backends

Absorb Plan 002 (`docs/plans/2026-12-15-002-refactor-split-controller-by-step-plan.md`):

- Extract `http/router.mjs`, domain route modules (`http/routes/*.mjs`), `http/active-queries.mjs`, and `http/query-run.mjs` mechanically *before* changing controller behavior, preserving all existing HTTP tests at cutover.
- Add generic `page.captureNetworkJson({ matchUrl, trigger, timeoutMs, maxBodyBytes })` to `electron-browser-backend.mjs` and `chrome-cdp-backend.mjs` additively, retiring `page.readResponseMode()` only after ChatGPT migrates so zero `chatgpt-*` imports remain in browser backends or `run-store.mjs`.
- Keep `chatgpt-controller.mjs` as a thin compatibility wrapper over `ProviderCore` + `ChatGPTAdapter` so existing scripts (`scripts/e2e-native-submit.mjs`, `scripts/e2e-mcp-dot-messaging.mjs`) and legacy test suites exercise the real replacement controller.

## Rationale

Three alternatives were evaluated:

1. **Keep two engines (`ChatGPTController` + `OneShotController`) and patch continuation/transcripts onto `OneShotController`.** Rejected: duplicates orchestration, submission monotonicity, picker confirmation, and transcript plumbing while leaving fifteen hardcoded `'chatgpt'` chokepoints.
2. **Complete Plan 002's ChatGPT-only split before designing multi-provider abstractions.** Rejected: locks ChatGPT-only step signatures (`ChatGPTPage`, ChatGPT-only `query-run.mjs`) only to replace them immediately.
3. **One `ProviderCore` for orchestration and monotonic gating + explicit provider-specific evidence on capability-scoped `ProviderAdapter`s (chosen).** Captures shared lifecycle invariants once while respecting real provider differences in identity, completion evidence, and optional features.

## Consequences

Positive:

- One controller lifecycle, one canonical scoped identity contract, one transcript/query pipeline, and one decoupled HTTP/MCP surface serve ChatGPT, Gemini, and Kimi uniformly.
- Existing ChatGPT proofs (ADR 0002, 0004, 0007, 0009, 0010, 0014, 0015, 0016, 0018) and Gemini proofs (ADR 0019) stay isolated in explicit capability modules and are verified through behavioral migration tests before any legacy implementation is retired.
- Adding a future web provider is verified against a shared **Provider Conformance Suite** (`tests/provider-conformance.test.mjs`) covering registry descriptors, scoped identity, evidence, persistence, query parity, and capability refusal.

Negative:

- Incremental migration requires carrying a temporary `ChatGPTController` wrapper and additive browser-backend primitives until all consumers move over.
- Kimi live DOM behavior remains verified by deterministic fake-DOM and conformance suites until a signed-in Kimi profile is available on this machine.

## Revisit Triggers

- A provider introduces a non-browser native API transport that bypasses `BrowserBackend` page automation.
- A live Kimi session exposes native server message IDs or a frontend rewrite requiring Kimi anchor updates.
- Gemini exposes a stable, readable signed-in account identifier in DOM/page state that allows binding `/u/<digit>/` slots directly to account identity rather than slot coordinates.

## References

- `provider-core.mjs`, `provider-location.mjs`, `provider-errors.mjs`, `providers/profile-schema.mjs`, `providers/descriptors.mjs`, `providers/registry.mjs`, `providers/chatgpt/`, `providers/gemini/`, `providers/kimi/`
- `conversation-identity.mjs`, `transcript-sync.mjs`, `state.mjs`, `run-store.mjs`, `run-failure.mjs`, `electron-browser-backend.mjs`, `chrome-cdp-backend.mjs`, `main.mjs`, `ui/control-center.js`, `vendors.json`
- Superseded plan: `docs/plans/2026-12-15-002-refactor-split-controller-by-step-plan.md`
- ADR 0001, ADR 0002, ADR 0004, ADR 0007, ADR 0009, ADR 0010, ADR 0014, ADR 0015, ADR 0016, ADR 0017, ADR 0018, ADR 0019
- Live evidence: `docs/probes/2026-12-17-multi-provider-live-verification.md`
