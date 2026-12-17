---
title: Unified Multi-Provider Core, Discoverable Pickers, and Queryable Transcript v2
objective: ChatGPT, Gemini, and Kimi share one ProviderCore (orchestration and monotonic gating) with explicit provider-specific evidence adapters, discoverable multi-axis picker/surface controls, generation-guarded non-full-scroll capture, and queryable per-turn-file chat logs while absorbing monolith decoupling as a byproduct.
type: feat
status: active
builder: cold
date: 2026-12-17
origin: conversation (mission 2026-12-17-agentify-models-and-queryable-chat; revised after Codex gpt-6.3-astra review 01a2830a-2d4b-7af3-a21b-cef49d9dc091)
---

# Unified Multi-Provider Core, Discoverable Pickers, and Queryable Transcript v2

## Objective and Background

Agentify Desktop currently splits browser automation across a 9,283-line `ChatGPTController` (`chatgpt-controller.mjs`) and a 1,329-line `OneShotController` (`oneshot-engine.mjs`) for Gemini and Kimi, while `http-api.mjs` (6,117 lines), `conversation-identity.mjs`, `transcript-*.mjs`, `library-blob-store.mjs`, `conversation-artifact-contract.mjs`, `state.mjs`, `run-store.mjs`, `mcp-server.mjs`, and `ui/control-center.js` hardcode `'chatgpt'` and `chatgpt-location.mjs` across 15 files. Furthermore, `transcript-sync.mjs` `resolveSource` currently deduplicates tracked sources by `(provider, providerConversationId)` without `profileScopeId`, permitting cross-account collisions once multi-account providers enter the library.

Live read-only probes completed on 2026-12-16/17 established three immediate pressures:

1. **ChatGPT (`chatgpt.com`)** exposes a two-view merged picker (6-level Power slider with two distinct `Medium` steps + `Fast` checkbox on Astra levels in View 1; `Default`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`, and 10 `Older models`—three already sunsetting Dec 23—in View 2 behind an `opacity: 0` ancestor when inactive), Chat vs Work surface state (`isWorkConversation`), and natively tail-first paginated `/backend-api/conversations/<id>?num_turns=10&include_has_versions=true` carrying user `metadata.attachments[]`, tool `image_asset_pointer` outputs linked by `turn_exchange_id` and `parent_id`, and internal `thoughts`/`code`/`execution_output` entries that must never leak into visible turns. Backward page-2 fetch semantics have not yet been observed live.
2. **Gemini (`gemini.google.com`, `boq_gemini-web-uiserver_20261216.11_p0`)** migrated from Angular Material to React + Base UI (`[data-base-ui-portal]`, `section[data-test-id="user-query"]`, `section[data-test-id="model-response"][data-turn-status="settled"]`, `"Open input menu to select tools and upload types"`, plural `"Create images"`), added an Ultra `Thinking level` submenu (`Low`, `Medium`, `High`), uses opaque persisted `GEMINI_WEB_GRAPHQL` hashes, and exposes stable 16-hex server exchange IDs (`div[id="<16-hex>"]`) around every turn pair.
3. **Kimi (`www.kimi.ai` / `www.kimi.com`)** has a dual-origin architecture (separate accounts per host) and a 2-axis nested picker (`model` + `More models` + `Thinking effort`), with effort currently coupled to presets and unchecked after answers, and no verified server message IDs.

The maintainer directed a ground-up multi-provider rebuild across ChatGPT, Gemini, and Kimi that absorbs `docs/plans/2026-12-15-002-refactor-split-controller-by-step-plan.md` (Plan 002) as a natural byproduct and approved building all three providers (live-verifying ChatGPT and Gemini; Kimi on deterministic contract/stub suites unless a signed-in Kimi profile is provided). Independent cross-provider review (`codex-cli 0.177.1`, `gpt-6.3-astra`, `xhigh`, session `01a2830a-2d4b-7af3-a21b-cef49d9dc091`) endorsed all three ADR directions and all 11 requirements while identifying contract contradictions and migration hazards; every P0, P1, and P2 finding is folded into ADRs 0020–0022 and this revised plan.

### Requirements

- **R1 (`multi-provider-architecture`):** ChatGPT, Gemini, and Kimi run on one `ProviderCore` (orchestration and monotonic submission gating) + capability-scoped `ProviderAdapter` architecture (explicit provider-specific identity, completion, and capture evidence) with canonical account-scoped `ProviderLocation`, `ConversationIdentity`, and `Transcript v2` (ADR 0020).
- **R2 (`refactor-absorbed-cleanly`):** Monolithic controller and HTTP duplication are replaced by per-step adapter modules, domain HTTP route files (`http/router.mjs`, `http/routes/*.mjs`, `http/active-queries.mjs`, `http/query-run.mjs`), and vendor-neutral `run-store.mjs` and browser backends (zero `chatgpt-*` imports outside `providers/chatgpt/` and legacy compatibility shims).
- **R3 (`work-chat-selectable`):** Callers can explicitly select provider workspace `surface` (`chat` vs `work` on ChatGPT; `chat` on Gemini/Kimi)—kept distinct from tool workflows (`imageGeneration`, `research`, `canvas`)—and fail closed before Send when incompatible with the requested model, effort, or tool workflow (ADR 0021).
- **R4 (`models-and-slider-flexible`):** Callers can discover live conditionally compatible options (`agentify_provider_options`) and select across models, efforts/slider levels (including numeric `0`), and ChatGPT `Fast` (including explicit `false`) with fail-closed pre-send re-read confirmation and per-axis post-answer verification provenance on ChatGPT, Gemini, and Kimi while preserving legacy `modeIntent`/`modelIntent` aliases (ADR 0021).
- **R5 (`capture-non-full-read`):** Conversation capture supports fast bounded `tail` mode (ChatGPT single-page backend payload; Gemini/Kimi bottom DOM window) alongside complete `full` capture (ChatGPT backend active-branch projection + independently capable virtualized DOM fallback; Gemini/Kimi full DOM walk) so reading the latest turns never requires scrolling from turn `0` (ADR 0022).
- **R6 (`paginated-tail-and-reverse`):** Transcript querying supports forward and reverse/tail pagination (`direction: 'forward' | 'backward'`, `tail: N`, `order`, dual `snapshot` / `live-window` cursors, aggregate response byte budget) across all providers without paging from turn `0` (ADR 0022).
- **R7 (`query-by-role`):** Callers can filter turns by `roles` (e.g. `['user']`) with optional compact `previewChars` outlines (ADR 0022).
- **R8 (`query-turn-and-reply`):** Callers can fetch a specific turn (`turnId` / `providerMessageId` / `ordinal`) together with its paired model reply (`includeReply: true`) (ADR 0022).
- **R9 (`message-object-with-files`):** Returned turn objects carry `filesState` plus unified `TurnFileDescriptor` handles for both user-uploaded `attachments[]` and assistant-generated `artifacts[]` (`file` and `image`) carrying account- and asset-bound `ca2_` `fileKey` handles downloadable via browser-owned `agentify_download_conversation_artifacts` without exposing signed URLs (ADR 0022).
- **R10 (`query-before-after-window`):** Callers can slice turns `before`, `after`, or `around` any `anchorTurnId` (ADR 0022).
- **R11 (`live-verified-and-skill-synced`):** All existing ChatGPT proofs (ADR 0002, 0004, 0007, 0009, 0010, 0014, 0015, 0016, 0018 + Pro warning dialog + replaced-reply reload + stop-during-dispatch) and Gemini proofs (ADR 0019) pass behavioral migration tests at every cutover and stay green through `npm test` and Tart CI; authorized live read-only, file-download, and send verification run on the CI-green candidate SHA on ChatGPT and Gemini *before* retiring legacy files and accepting ADRs 0020–0022; `pro-vi/bootstrap/.inbox/` receives the updated skill handoff.

---

## Naming Ledger

| Role / meaning | Existing repo term | Chosen name | Owner / placement | Status | Second consumer / reason | GR6 sibling disposition |
|---|---|---|---|---|---|---|
| Static provider metadata, supported IDs, URL patterns, and scope rules | hardcoded `'chatgpt'` checks, `oneshot-sites/index.mjs` | `ProviderDescriptors` (`SUPPORTED_PROVIDER_IDS`, `getProviderDescriptor`, `detectProviderFromUrl`) | `providers/descriptors.mjs` | new | `provider-location.mjs`, `conversation-identity.mjs`, `state.mjs`, `mcp-server.mjs`, `ui/control-center.js` | Separates pure metadata/location from browser runtime adapters (P1.6) |
| Runtime adapter lookup for browser automation | `oneShotAdapterFor` | `ProviderRegistry` (`getProviderAdapter`) | `providers/registry.mjs` | new | `main.mjs`, `ProviderCore`, `tests/provider-conformance.test.mjs` | Replaces `oneshot-sites/index.mjs` after U9b |
| Shared browser-tab orchestration and monotonic submission engine | `ChatGPTController` + `OneShotController` | `ProviderCore` | `provider-core.mjs` | new | `chatgpt`, `gemini`, `kimi` adapters via `main.mjs` `createController` | Replaces both monolith engines; `chatgpt-controller.mjs` becomes a thin wrapper in `U4a` |
| Per-site DOM, picker, evidence, capture, and optional capabilities contract | `OneShotSiteAdapter` + inline `ChatGPTController` methods | `ProviderAdapter` (`providers/<vendor>/adapter.mjs`) | `providers/chatgpt/`, `providers/gemini/`, `providers/kimi/` | rename | `chatgpt`, `gemini`, `kimi` (3 adapters) | Retires `oneshot-sites/` in `U9b` after live verification |
| Shared in-page script serializer and DOM helper pack | `pageScript`, `pageHelpers` in `oneshot-page-scripts.mjs` | `pageScript`, `pageHelpers` | `page-script.mjs` | rename | `ProviderCore` and all 3 provider adapters | `chatgpt-dot-ui.mjs` keeps its own builder (deferred to follow-up) |
| Provider-aware tagged URL and location parser | `chatgpt-location.mjs` | `ProviderLocation` (`parseEntryTarget`, `locationFromConversationUrl`, `conversationUrlForLocation`, `resolveProviderLocation`) | `provider-location.mjs` | new | `conversation-identity.mjs`, `transcript-*.mjs`, `library-blob-store.mjs`, `state.mjs`, `http/routes/*` | `chatgpt-location.mjs` re-exports `providers/chatgpt/location.mjs` |
| Unified wire picker parser, conditionally aware discovery snapshot, and per-axis verification | `modeIntent`, `modelIntent`, `GEMINI_MODE_INTENTS`, `KIMI_MODE_INTENTS` | `parsePickerRequest`, `PickerIntent`, `ProviderOptionsSnapshot`, `PickerVerification` | `picker-contract.mjs` | new | `ProviderCore`, all 3 adapters, `http/routes/query.mjs`, `run-store.mjs`, `mcp-server.mjs` | `chatgpt-mode-intent.mjs` delegates legacy aliases into `PickerIntent` |
| Positive browser-to-application privacy & content filter | ad-hoc string redaction | `PrivacyProjection` (`projectVisibleTurn`, `sanitizeErrorPayload`, `assertNoForbiddenSecrets`) | `privacy-projection.mjs` | new | `transcript-contract.mjs`, `tail-capture-cache.mjs`, `providers/*/capture.mjs`, `http/router.mjs`, `mcp-server.mjs` | Enforces O4/O5 across all outputs, caches, logs, and errors (P0.5) |
| Unified per-turn input/output file descriptor + scoped key | `artifactInventory` (assistant-only `ca1_`) | `TurnFileDescriptor` (`fileKey`: `ca2_…`, `ownership`, `assetFingerprint`, `downloadStatus`) + `filesState` | `conversation-artifact-contract.mjs`, `transcript-contract.mjs` | new | `providers/*/capture.mjs`, `providers/*/artifacts.mjs`, `transcript-query.mjs`, `http/routes/conversations.mjs` | Preserves `ca1_` read/download compatibility |
| Mutable local download registration index (outside immutable `contentHash`) | inline `localArtifactId` | `LocalArtifactIndex` (`recordDownload`, `lookupByFileKey`) | `local-artifact-index.mjs` | new | `http/routes/conversations.mjs`, `transcript-read.mjs`, `transcript-query.mjs` | Prevents downloads from mutating snapshot hashes or cursors (P1.5) |
| Per-conversation generation, source lifetime, and pending-mutation state | `lastMutationAt` timestamp | `ConversationGenerationState` (`mutationGeneration`, `sourceLifetimeId`, `mutationState`) | `transcript-store.mjs`, `tail-capture-cache.mjs` | new | `http/query-run.mjs`, `transcript-sync.mjs`, `http/routes/transcripts.mjs` | Prevents late-capture overwrite & post-forget resurrection (P0.2) |
| Pure query engine over `Transcript v1/v2` snapshots and live tail windows | forward-only `transcriptPage` in `transcript-read.mjs` | `queryTranscript`, `parseTranscriptQuery`, `TranscriptQueryCursor` (`snapshot` \| `live-window`) | `transcript-query.mjs` | new | `transcript-read.mjs`, `http/routes/transcripts.mjs`, `mcp-server.mjs` | `transcript-read.mjs` delegates paging/slicing to `transcript-query.mjs` |
| Ephemeral generation-guarded in-memory cache for non-complete `tail` captures | none | `TailCaptureCache` | `tail-capture-cache.mjs` | new | `http/routes/transcripts.mjs`, `http/query-run.mjs` | Never commits partial windows to `transcript-store.mjs` |
| Generic browser-backend network JSON interceptor | `page.readResponseMode()` | `page.captureNetworkJson({ matchUrl, trigger, timeoutMs, maxBodyBytes })` | `electron-browser-backend.mjs`, `chrome-cdp-backend.mjs` | additive → replace | `providers/chatgpt/response-metadata.mjs`, `providers/chatgpt/capture.mjs` | Added alongside `readResponseMode()` in `U3`; `readResponseMode()` removed in `U8b` after `U4a` migrates |
| Send-to-wait attempt binding & receipt | `sendDebug.preSendStopToken` | `SubmissionAttempt` (`stage`, `sendReceipt`, `scopedIdentity`, `documentUrl`, `preSendBaseline`, `confirmedPicker`) | `provider-core.mjs`, `run-failure.mjs` | new | `ProviderCore.query`, `providers/chatgpt/research.mjs`, `providers/gemini/images.mjs`, `http/query-run.mjs` | Enforces 5-stage monotonic submission lifecycle (P0.6) |
| Shared cross-provider contract test suite | separate per-site tests | `Provider Conformance Suite` | `tests/provider-conformance.test.mjs` | new | runs identically over `chatgpt`, `gemini`, and `kimi` adapters | Replaces unsubstantiated zero-cross-cutting-change claim (P2.4) |
| Domain HTTP router and shared query lifecycle | inline callback inside `http-api.mjs` | `createHttpRouter` (`http/router.mjs`), `http/routes/<domain>.mjs`, `http/active-queries.mjs`, `http/query-run.mjs` | `http/` | new | all 7 domain route modules | Extracted mechanically in `U8a` before behavior changes |

---

## Representation Ledger

| Concept | Authority | Derived consumers | Necessary mirrors / projections | Boundary parser | Drift / equivalence guard |
|---|---|---|---|---|---|
| `ProviderId` | `providers/descriptors.mjs` (`SUPPORTED_PROVIDER_IDS`) | `providers/registry.mjs`, `provider-location.mjs`, `conversation-identity.mjs`, `state.mjs`, `http/routes/*`, `ui/control-center.js` | `mcp-server.mjs` Zod schema (imports `SUPPORTED_PROVIDER_IDS`); `vendors.json` (static UI metadata) | `parseProviderId` (`providers/descriptors.mjs`) | Conformance test asserts `vendors.json` supported IDs ⊇ `SUPPORTED_PROVIDER_IDS`, registry has adapter for every descriptor, and MCP schema accepts every registered ID |
| `ProviderLocation` | `provider-location.mjs` (delegating to `providers/*/location.mjs` via descriptors) | `conversation-identity.mjs`, `transcript-store.mjs`, `transcript-sync.mjs`, `library-blob-store.mjs`, `state.mjs`, `http/routes/*` | Persisted `projects.json` and `transcript-library/live/state.json` | `parseOwnedLocation`, `decodePersistedKeyMeta` | Round-trip tests for ChatGPT (`/c/`, `/g/g-p-/c/`, `/share/`), Gemini (`/app/`, `/u/1/app/`), Kimi (`www.kimi.ai/chat/`, `www.kimi.com/chat/`) |
| `ConversationIdentity` | `conversation-identity.mjs` (`{ provider, profileScopeId, providerConversationId }`, single canonical scope format) | `transcript-store.mjs`, `transcript-sync.mjs` (`resolveSource`), `transcript-read.mjs`, `TailCaptureCache`, `local-artifact-index.mjs`, `library-blob-store.mjs`, `http/query-run.mjs`, `ui/control-center.js` | `mcp-server.mjs` `transcriptIdentitySchema` (derived from `SUPPORTED_PROVIDER_IDS` + `parseConversationIdentity`) | `parseConversationIdentity`, `canonicalIdentityKey`, `identitiesEqual` | Cross-account isolation test (`U1`) tracking equal `providerConversationId` across two scopes simultaneously through track, sync, read, retry, download, and forget |
| `PickerIntent` & `PickerVerification` | `picker-contract.mjs` | `ProviderCore`, `providers/*/picker.mjs`, `http/query-run.mjs`, `run-store.mjs`, `mcp-server.mjs` | Legacy `modeIntent`/`modelIntent` inputs and `modeUsed`/`modelUsed`/`effortUsed`/`surfaceUsed`/`fastUsed` projections | `parsePickerRequest`, `resolveLegacyPickerAliases` | Composition matrix tests: numeric `0`, explicit `fast: false`, ambiguous bare `effort: 'medium'`, conflict refusal, conditional compatibility, per-axis provenance |
| `TranscriptSnapshot` (`v1` & `v2`) | `transcript-contract.mjs` + `library-blob-store.mjs` | `transcript-sync.mjs`, `transcript-read.mjs`, `transcript-query.mjs`, `http/routes/transcripts.mjs` | Immutable `.json` blobs under `transcript-library/blobs/snapshot/sha256/` (content only; local downloads live in `local-artifact-index.mjs`) | `parseTranscriptSnapshot` (verifies v1 raw bytes/hash BEFORE query projection; validates v2 content + observation split) | Golden v1 fixture hash/read test + v2 content-hash invariance after file download + mixed v1/v2 restart & rollback test (`U2`) |
| `TurnFileDescriptor` & `fileKey` (`ca1_` & `ca2_`) | `conversation-artifact-contract.mjs` + `local-artifact-index.mjs` | `providers/*/capture.mjs`, `providers/*/artifacts.mjs`, `transcript-contract.mjs`, `transcript-query.mjs`, `http/routes/conversations.mjs`, `mcp-server.mjs` | Persisted inside `Transcript v2` `turns[].attachments[]` & `turns[].artifacts[]`; local download status joined from `local-artifact-index.mjs` | `parseArtifactKey`, `createConversationFileKeyV2` | Cross-account collision test + replacement `assetFingerprint` drift (`conversation_changed`) test + `ca1_` legacy compatibility test |
| `TranscriptQueryCursor` | `transcript-query.mjs` (`kind: 'snapshot'` \| `kind: 'live-window'`) | `transcript-read.mjs`, `http/routes/transcripts.mjs`, `mcp-server.mjs` | Opaque JSON cursor over HTTP/MCP (v1 `{ schemaVersion: 1, snapshotHash, afterTurnId }` accepted on `agentify_get_transcript`) | `parseTranscriptQueryCursor` | Snapshot mismatch, live-window exhaustion (`transcript_window_exhausted_full_required`), generation mismatch, and reordered-roles equivalence tests |
| `ConversationGenerationState` | `transcript-store.mjs` + `tail-capture-cache.mjs` | `transcript-sync.mjs`, `http/query-run.mjs`, `http/routes/transcripts.mjs` | Persisted `sourceLifetimeId` + `mutationState` in `transcript-library/live/state.json` | conditional `commitComplete` & `TailCaptureCache.set` guards | Out-of-order late capture, post-forget resurrection, mid-capture navigation, and restart-with-uncertain-mutation tests (`U2`, `U8b`) |

---

## Architecture Decision

**Approach:** Adopt revised ADRs 0020, 0021, and 0022 in full:

1. **Share orchestration and monotonic gating in `ProviderCore`; keep provider-specific identity, completion, and capture evidence explicit on `ProviderAdapter`s** (`chatgpt`, `gemini`, `kimi`), separating static `providers/descriptors.mjs` from runtime `providers/registry.mjs` and absorbing Plan 002 (`providers/chatgpt/*`, `http/*`, vendor-neutral `run-store.mjs` and browser backends) through a behavior-preserving incremental cutover (`U0 → U1 → U2 → U8a → U3 → U4a → U4b → U5 → U6 ∥ U7 → U8b → U9a → U9b`).
2. **Conditionally aware live-discoverable multi-axis pickers (`modelIntent`, `effort`, `surface`, `fast`) + `agentify_provider_options`**, keeping workspace `surface` (`chat | work`) distinct from tool flags (`research`, `imageGeneration`, `canvas`), enforcing re-read-all confirmation before Send, and reporting honest per-axis `pickerVerification` provenance (`observed | composer_confirmed | unverified | mismatch`).
3. **`Transcript v2` separating immutable content from mutable `local-artifact-index.mjs` downloads, unified `TurnFileDescriptor` + `filesState` for both `attachments[]` and `artifacts[]`, positive browser-to-app `privacy-projection.mjs`, generation-guarded two-tier (`tail`/`full`) capture with derived completeness, and dual-cursor `transcript-query.mjs` with aggregate `maxResponseBytes` budget.**

**Rejected alternatives:**
- *Patching `ChatGPTController` and `OneShotController` separately* — duplicates orchestration, submission monotonicity, picker confirmation, and transcript plumbing across two engines and leaves 15 hardcoded `'chatgpt'` chokepoints.
- *Finishing Plan 002's ChatGPT-only split first* — forces ChatGPT-only abstractions (`ChatGPTPage`, ChatGPT-only `query-run.mjs`) only to replace them immediately for multi-provider support.
- *Treating provider completion evidence as uniform selector swaps* — unsafe across ChatGPT (server UUID + backend metadata), Gemini (16-hex exchange wrapper + composer state + frame ownership), and Kimi (ordered user+assistant pair overlap + composer state).
- *Big-bang cutover deleting legacy engines before live candidate verification* — risks passing stub tests while leaving the real runtime controller or live pagination/pickers unproven; rejected after Codex review in favor of the 12-step `U0 → … → U9b` sequence.

**Trade-offs:**
- Carrying a thin `ChatGPTController` wrapper (from `U4a` onward) and additive `captureNetworkJson` (from `U3` to `U8b`) adds temporary glue during migration, in exchange for proving the full 12,869-line legacy controller suite and `U0` behavioral proofs on the real replacement core before changing picker or capture behavior.
- Live verification covers ChatGPT (`~/.agentify-desktop`) and Gemini (`~/.agentify-gemini`); Kimi is verified via deterministic contract/stub/conformance suites unless a signed-in Kimi profile is provided.

**Approval criteria (`decide-designs`):** Reviewer approves (1) revised ADRs 0020–0022 (orchestration vs provider-specific evidence, canonical scoped identity, 5-stage monotonic submission, conditionally aware pickers, `Transcript v2` + `TurnFileDescriptor` + `privacy-projection.mjs` + generation-guarded capture + dual cursors), (2) Cross-cutting Contract C8, (3) the 12-step safer build & direct-to-main verification sequence (`U0 → … → U9b`), and (4) the reversible query defaults (`around`: `2/2`, `maxResponseBytes`: `200_000`, `previewChars`: opt-in).

**Probed (Phase 1.8):**
- *ChatGPT picker & backend API (2026-12-16/17, `pro-vi/desktop@2e6fead`, zero prompts sent):* Confirmed View 1/2 `opacity: 0` ancestor occlusion requiring hit-test + `data-model-picker-view-toggle`, 6-level slider with two `Medium` steps, 10 live `Older models` (3 sunsetting Dec 23), React fiber `isWorkConversation` per model, and `/backend-api/conversations/<id>?num_turns=10&include_has_versions=true` returning `page_info.has_previous_page`, user `metadata.attachments[]`, tool `image_asset_pointer` linked by `turn_exchange_id` and `parent_id`, and internal `thoughts`/`code` messages. Page-2 backward fetch was not triggered once scrolled, so multi-page backend capture stays explicitly `unverified` with independently capable DOM fallback preserved.
- *Gemini Ultra live DOM (2026-12-16, `boq_gemini-web-uiserver_20261216.11_p0`, zero prompts sent):* Confirmed migration to React + Base UI (`[data-base-ui-portal]`, `section[data-test-id="user-query"]`, `section[data-test-id="model-response"][data-turn-status="settled"]`, `"Open input menu to select tools and upload types"`, `"Create images"`), Ultra `Thinking level` submenu (`Low`/`Medium`/`High`), opaque `GEMINI_WEB_GRAPHQL` RPCs, and 16-hex server exchange wrapper IDs (`div[id="<16-hex>"]`).
- *Repository verification after Codex review (2026-12-17):* Confirmed `transcript-sync.mjs:321-324` (`resolveSource`) deduplicates by `(provider, providerConversationId)` without `profileScopeId`; confirmed `.github/workflows/ci.yml` triggers exclusively on `push: branches: [main]` and `workflow_dispatch`; confirmed `scripts/e2e-native-submit.mjs` and `scripts/e2e-mcp-dot-messaging.mjs` import `ChatGPTController` from `chatgpt-controller.mjs` (`e2e-native-submit.mjs:89` also hashes `chatgpt-controller.mjs`), whereas `oneshot-engine.mjs` / `oneshot-sites/` have zero non-test importers outside `main.mjs` and `http-api.mjs`.

---

## High-Level Technical Design

*Directional guidance for review, not implementation specification.*

```text
MCP Clients (core / library / full)       Control Center UI
   │ agentify_query / _send                  │
   │ agentify_provider_options               │
   │ agentify_query_transcript               │
   │ agentify_read_conversation              │
   │ agentify_download_conversation_artifacts│
   ▼                                         ▼
┌──────────────────────────────────────────────────────────┐
│ HTTP Layer (http/router.mjs + http/routes/*.mjs)         │
│  ├─ http/active-queries.mjs  (shared in-flight tracking) │
│  ├─ http/query-run.mjs       (query + retry lifecycle)   │
│  ├─ privacy-projection.mjs   (positive output boundary)  │
│  └─ run-store.mjs            (vendor-neutral run state)  │
└───────────────┬──────────────────────────┬───────────────┘
                │                          │
                ▼                          ▼
┌──────────────────────────────┐  ┌────────────────────────────────┐
│ ProviderCore                 │  │ Transcript Library & Query     │
│  ├─ Mutex + quarantine       │  │  ├─ providers/descriptors.mjs  │
│  ├─ 5-stage monotonic send   │  │  ├─ conversation-identity.mjs  │
│  ├─ readiness / challenge    │  │  ├─ privacy-projection.mjs     │
│  ├─ attachments + staging    │  │  ├─ transcript-contract.mjs v2 │
│  ├─ attempt binding + wait   │  │  ├─ library-blob-store (v1+v2) │
│  ├─ DOM->Markdown + imgSize  │  │  ├─ local-artifact-index.mjs   │
│  └─ page-script.mjs          │  │  ├─ transcript-store (guarded) │
└──────────────┬───────────────┘  │  ├─ tail-capture-cache (guard) │
               │ ProviderAdapter  │  └─ transcript-query (dual cur)│
    ┌──────────┼──────────────────┘────────────────────────────────┘
    ▼          ▼                  ▼
 ChatGPT    Gemini              Kimi
 (providers/ (providers/        (providers/
  chatgpt/)   gemini/)           kimi/)
  • View1/2   • BaseUI+legacy    • .ai/.com scopes
  • Chat/Work • 2-axis+Thinking  • 2-axis+MoreModels
  • 6-stage   • 16-hex turn IDs  • ordered-pair wait
    backend   • imageGen (0019)  • DOM tail/full
    + DOM     • DOM tail/full    • refusal notices
  • research  • passive history
  • dot
  • compat
               │
               ▼
┌──────────────────────────────────────────────────────────┐
│ BrowserBackend (electron / chrome-cdp)                   │
│  • evaluate, click, type, beginDownloadCapture           │
│  • captureNetworkJson({ matchUrl, trigger, timeoutMs })  │
└──────────────────────────────────────────────────────────┘
```

---

## Program Obligations

- **O1 (Canonical Multi-Provider Identity & Zero Cross-Cutting Hardcoding):** Every cross-cutting module derives static provider rules from `providers/descriptors.mjs` / `provider-location.mjs`, contains zero `chatgpt-*` imports outside `providers/chatgpt/` and compatibility shims, and matches conversations across `resolveSource`, store, cache, leases, continuation, retry, downloads, and UI exclusively by canonical scoped identity `(provider, profileScopeId, providerConversationId)` (C1, C2, C7).
- **O2 (Backward Compatibility & Tested Rollback):** Existing `Transcript v1` snapshot blobs verify against their original bytes and hashes unchanged before query projection; `ca1_` keys, legacy `projects.json` entries, and `modeIntent`/`modelIntent` callers keep working; mixed v1/v2 restart and rollback are tested before enabling v2 publication (C2, C3, C4, U2).
- **O3 (Derived Completeness & Generation-Guarded Publication):** `window.complete` is derived strictly from explicit coverage evidence; neither `transcript-store.mjs` `commitComplete` nor `TailCaptureCache.set` accepts a stale-generation, post-forget, wrong-document, or (for durable commits) non-complete capture (C5, C8).
- **O4 (Positive Privacy Boundary Everywhere):** `privacy-projection.mjs` enforces a positive typed boundary rejecting temporary signed download URLs, cookies, Bearer tokens, and unknown internal content types before caching, hashing, logging, error recording, persistence, and MCP responses (C4, C8).
- **O5 (Active-Branch ChatGPT Projection):** ChatGPT backend parsing verifies conversation identity and active parent chain, establishes cross-page continuity before synthesis, admits only recognized user-visible content, and attributes tool outputs strictly within the active branch (never bare `turn_exchange_id` across abandoned regenerations) (C4).
- **O6 (Conditionally Aware Fail-Closed Picker & Honest Provenance):** Every requested axis (`modelIntent`, `effort` incl. numeric `0`, workspace `surface`, `fast` incl. `false`) resolves conditional compatibility, re-reads all requested axes after mutations, fails closed before Send on conflict/ambiguity/incompatibility/unavailability with `availableOptions`, and reports per-axis `pickerVerification` provenance (`observed | composer_confirmed | unverified | mismatch`; ChatGPT `fast` never falsely marked `observed`) (C3).
- **O7 (Behavioral Migration Proofs at Every Cutover):** Existing ChatGPT proofs (ADR 0002, 0004, 0007, 0009, 0010, 0014, 0015, 0016, 0018 + Pro warning dialog + replaced-reply reload + stop-during-dispatch) and Gemini proofs (ADR 0019) are locked by planted-defect migration tests (`U0`) and exercised on the real replacement `ProviderCore` early (`U4a`, `U6`) before retiring any legacy implementation (`U9b`) (C1, C8, U0).
- **O8 (Passive Historical Capture):** Historical turns during multi-turn Gemini/Kimi transcript capture never click `40 × N` citation chips or expand old tool-flow panels (`sources.state: 'partial'`, `toolUse.state: 'unread'`, `reason: 'historical_turn_not_expanded'`) (C4).
- **O9 (Unified MCP Surface & Clear Tool Selection):** `agentify_query_transcript` (`core` + `library`) and `agentify_provider_options` (`core`) are registered with unambiguous tool-selection rules and real stdio schema parity across ChatGPT, Gemini, and Kimi (C6, C7).
- **O10 (Bounded Response Budget & Cross-Cutting Provenance):** Every `transcript-query.mjs` response enforces aggregate serialized `maxResponseBytes` (default `200_000`, preserving ADR 0008), and every async operation proves operation, account, conversation, version, and coverage binding before another component acts on its result (C6, C8).

---

## Contracts

### C1. `ProviderCore`, `ProviderDescriptors`, `ProviderAdapter`, and Monotonic Submission Lifecycle

- **Owner:** `provider-core.mjs`, `providers/descriptors.mjs`, `providers/registry.mjs`, `run-failure.mjs`.
- **Static descriptors vs runtime registry (P1.6):**
  - `providers/descriptors.mjs` exports pure metadata (`SUPPORTED_PROVIDER_IDS`, `getProviderDescriptor`, `detectProviderFromUrl`, location module references) with zero browser-automation dependencies so `provider-location.mjs`, `conversation-identity.mjs`, `state.mjs`, `mcp-server.mjs`, and `ui/control-center.js` never pull in browser code.
  - `providers/registry.mjs` constructs runtime `ProviderAdapter` instances (`getProviderAdapter(vendorId)`).
- **Explicit provider-specific evidence model (ADR 0020 §1):**
  | Evidence | ChatGPT | Gemini | Kimi |
  |---|---|---|---|
  | **Scoped identity** | `<profileNs>` + UUID | `<profileNs>:acct-<digit>` + 16-hex (slot-checked) | `<profileNs>:kimi-ai\|kimi-com` + id |
  | **New assistant turn** | Server message UUID | 16-hex server exchange wrapper (`div[id]`) | Pre-send tail overlap + delivered new user turn + subsequent new assistant turn in order |
  | **Post-answer picker** | Backend `/backend-api/conversations/<id>` (`observed`, ADR 0018); `fast` = `composer_confirmed` | Reopened Base UI menu + trigger `aria-label` (`composer_confirmed`) | Visible `span.name` + `span.current-effort` (`composer_confirmed`) |
  | **Complete history** | 6-stage backend projection (page-2 unverified) OR virtualized DOM stitch (independently complete) | Full DOM traversal (`section[data-test-id]`) | Full DOM traversal (`div.segment`) |
  | **Generated asset ownership** | Active parent-chain tool message (`image_asset_pointer`/file) | Browser frame ownership (ADR 0019) | Unverified live (contract-tested on fake DOM) |
- **Monotonic 5-stage submission lifecycle owned by `ProviderCore` (P0.6):**
  ```text
  not_submitted → dispatch_possible → submission_observed → answer_identified → answer_qualified
  ```
  1. Synchronously *before* calling `adapter.composer.clickSend`, `ProviderCore` creates a `SubmissionAttempt` binding `{ attemptId, scopedIdentity, documentUrl, preSendBaseline, confirmedPicker, preSendStopToken }`, transitions `stage` to `dispatch_possible`, and notifies the run store / generation guard.
  2. Any error, abort/stop, navigation, renderer crash, or timeout after `dispatch_possible` preserves `dispatch_possible` (or higher) on the run record and never resets it to `not_submitted`.
  3. Retry inspects the recorded submission stage and verifies whether the prompt landed on the scoped conversation before issuing a second send; if submission remains uncertain, retry refuses automatic duplicate sending.
  4. Late DOM/network events from a timed-out or quarantined attempt carry their `attemptId` and cannot advance or qualify any subsequent run.
  5. Optional capabilities (`research`, `imageGen`, `picker`) execute inside the same `ProviderCore` lifecycle and may never silently override an already-confirmed caller selection.
- **Core adapter surface (required on every adapter):** `id`, `name`, `defaultUrl`, `location`, `entry` (`detectPageState`, `blockedUrls`, `ensureSurface`), `picker` (`listOptions`, `resolveLegacyAliases`, `applySelection`, `readConfirmationLabel`, `readAfterAnswer`), `composer` (`revealFileInput`, `clearDraftAttachments`, `readAttachmentChips`, `stagePrompt`, `clickSend`, `readLastUserText`, `readRefusalNotices`), `wait` (`readBaseline`, `pollTurnState`, `isNewAssistantTurn`, `qualifyCompletion`), `capture` (`captureConversation({ mode: 'full' | 'tail', tailTurns, maxCaptureBytes, expandHistoricalInteractive })`, `readPageText`).
- **Optional capability extensions (absent when unsupported—never stubbed):** `capabilities.compatibility`, `capabilities.responseMetadata`, `capabilities.research`, `capabilities.dot`, `capabilities.imageGen`, `capabilities.backendTranscript`, `capabilities.conversationArtifacts`.
- **Additive browser backend primitive (`captureNetworkJson`):**
  - `U3` adds `page.captureNetworkJson({ matchUrl, trigger, timeoutMs, maxBodyBytes })` to `electron-browser-backend.mjs` and `chrome-cdp-backend.mjs` while keeping existing `page.readResponseMode()` functional so `ChatGPTController` stays unbroken until `U4a` migrates consumers. `U8b` retires `page.readResponseMode()` and removes `chatgpt-response-mode.mjs` imports from both browser backends.
- **Integration proof requirement (P1.6):** `U3` and `U8b` test the **real runtime factory (`main.mjs`) + real `TabManager` + real `ProviderCore` + real adapters** with only `BrowserPage` doubled.

### C2. Canonical Account-Scoped `ProviderLocation`, `ConversationIdentity`, and `resolveSource`

- **Owner:** `providers/descriptors.mjs`, `provider-location.mjs`, `conversation-identity.mjs`, `state.mjs`, `transcript-sync.mjs`.
- **One canonical `profileScopeId` encoding (P0.1 — no ambiguous dual representations):**
  - `chatgpt`: `<profileNamespace>` (default `profile-main`). URLs: `/c/<id>`, `/g/g-p-<pid>/c/<id>`, `/g/g-p-<pid>/project`, `/share/<id>`.
  - `kimi`: `<profileNamespace>:kimi-ai` (`https://www.kimi.ai/chat/<id>`) or `<profileNamespace>:kimi-com` (`https://www.kimi.com/chat/<id>`). Bare apex normalizes to `www.`; exact host `.ai` vs `.com` is preserved in both `profileScopeId` and `location.origin`.
  - `gemini`: `<profileNamespace>:acct-0` (`/app/<id>` or `/u/0/app/<id>`) or `<profileNamespace>:acct-<digit>` (`/u/<digit>/app/<id>`). Account slot `<digit>` is preserved in `location.accountIndex` and canonical `conversationUrl`. Because `/u/<digit>/` is a navigation coordinate rather than a permanent Google account ID, durable reuse checks slot consistency against the active tab/profile and fails closed (`conversation_scope_mismatch`) if observed slot/profile metadata disagrees.
- **Canonical identity equality everywhere:** `canonicalIdentityKey(identity)` = `${provider}/${profileScopeId}/${providerConversationId}`. `transcript-sync.mjs` `resolveSource` (currently deduplicating by `(provider, providerConversationId)` at lines 321–324), auto-tracking, `transcript-store.mjs`, `TailCaptureCache`, `local-artifact-index.mjs`, operation leases, continuation, retry, downloads, and `ui/control-center.js` ALL key and compare on full canonical scoped identity. Any disagreement between `identity`, `chatUrl`, `liveSourceId`, saved key metadata, and actual tab URL throws `conversation_scope_mismatch`.
- **`projects.json` persistence (`state.mjs`):** Stores `{ vendorId, location, projectUrl, conversationUrl, modeIntent, pickerIntent }`. Legacy entries without `vendorId` decode as `'chatgpt'`; Gemini and Kimi entries survive restarts intact.

### C3. Conditionally Aware Multi-Axis Picker & Surface Contract

- **Owner:** `picker-contract.mjs`, `providers/*/picker.mjs`.
- **Unified wire parser (`parsePickerRequest`, P1.1):** Used by HTTP, MCP, stored keys, and retries.
  - Top-level `model` stays the existing vendor/tab selector hint (`"chatgpt" | "gemini" | "kimi"`).
  - Picker selection accepts top-level `modelIntent`, `effort`, `surface`, `fast` (and/or legacy `modeIntent`, or nested `pickerIntent`), rejecting conflicting combinations with HTTP 400 `picker_intent_conflict`.
  - Normalized `PickerIntent`: `{ model: string | null, effort: string | number | null, surface: 'chat' | 'work' | null, fast: boolean | null, optOut: boolean }`. Numeric `0` (`effort: 0`) and explicit `fast: false` are preserved (never falsy-coerced to `null`).
  - **Workspace `surface` vs tool workflows:** `surface` holds only workspace surface (`'chat' | 'work'` on ChatGPT; `'chat'` on Gemini/Kimi). Tool workflows (`research`, `imageGeneration`, `canvas`) stay separate explicit flags. On ChatGPT, requesting `research` alongside an explicit Work-only `modelIntent` or `surface: 'work'` pin fails closed with `surface_incompatible_with_model` instead of silently overriding the caller's pin to `Instant`.
- **Conditionally aware discovery (`ProviderOptionsSnapshot`, P1.1 & P2.3):**
  - `POST /provider-options` / `agentify_provider_options` executes under `ProviderCore`'s exclusive tab lock (`runExclusive`), restores ONLY overlays opened by that discovery call without altering the active model selection, and never sends a prompt.
  - Schema:
    ```text
    { vendorId, tabId, url, discoveredAt,
      current: { model, effort, sliderIndex, surface, fast, rawLabel, slug },
      models: [{ optionId, label, sublabel, group: 'primary'|'older'|'more',
                 selected, disabled, impliedSurface: 'chat'|'work'|'unknown',
                 supportsFast: true|false|'unknown',
                 compatibleEfforts: EffortOption[] | 'unknown' }],
      efforts: [{ optionId, label, sliderIndex, modelLabel,
                  impliedSurface: 'chat'|'work'|'unknown',
                  supportsFast: true|false|'unknown', selected, disabled }],
      surfaces: [{ id: 'chat'|'work', label, active, supported }],
      tools: [{ id, label, supported, active }] }
    ```
- **ChatGPT View 1/2 visibility & deterministic ambiguity rules:**
  - Active menu items must pass hit-test (`document.elementFromPoint(cx, cy)` inside element AND no ancestor with computed `opacity === '0'`, `visibility === 'hidden'`, `pointerEvents === 'none'`, or `inert`). Switching to View 2 clicks `div[role="menuitem"][data-model-picker-view-toggle="true"]`; opening `Older models` activates its `aria-haspopup="menu"` item. Label normalization strips transient sunset badges (`/\s+leaving on [a-z]+\s+\d+$/i`).
  - Legacy `modeIntent: 'thinking'` without `modelIntent` deterministically selects slider step `1` (`6.2 Sol Medium`, preserving prior behavior).
  - Explicit `effort: 'medium'` on ChatGPT `Default` without `modelIntent` or `sliderIndex` (where both step `1` `6.2 Sol Medium` and step `4` `6.3 Astra Medium` exist) fails closed with `picker_intent_ambiguous` listing both steps!
- **Re-read-all confirmation & per-axis `PickerVerification` provenance:**
  - After every picker click/slider/toggle that can affect another axis, `picker.mjs` **re-reads ALL requested axes** and confirms again immediately before Send. Any conflict, ambiguity, incompatibility, unavailability, or drift fails closed before Send (`picker_intent_conflict`, `picker_intent_ambiguous`, `model_intent_unsupported`, `effort_intent_unsupported`, `surface_incompatible_with_model`, `fast_toggle_unsupported`, `picker_confirmation_failed`) carrying `availableOptions`.
  - Run records store `pickerVerification: { model, effort, surface, fast }`, each axis carrying `{ requested, confirmedBeforeSend, afterAnswer, status: 'observed' | 'composer_confirmed' | 'unverified' | 'mismatch', source }`:
    - **ChatGPT:** `model`, `effort`, `surface` verify from `/backend-api/conversations/<id>` (`observed`, `source: 'response_metadata'`, up to `MODE_READ_LIMIT` repeats per ADR 0018); unprobed `-wm` effort strings stay `unverified` until live-observed; **`fast`** stays `composer_confirmed` (never falsely reported as backend `observed`).
    - **Gemini:** `model` and `effort` (`Thinking level`) verify from reopened Base UI menu + trigger `aria-label` (`composer_confirmed`, ignoring quota strings in sublabels).
    - **Kimi:** Both `model` (`span.name`) and `effort` (`span.current-effort`) verify visibly after answer (`composer_confirmed`), recording `degradedFrom` on drift in either axis.

### C4. `Transcript v2`, Unified `TurnFileDescriptor`, Mutable Local Index, Positive Privacy Boundary & 6-Stage ChatGPT Projection

- **Owner:** `transcript-contract.mjs`, `library-blob-store.mjs`, `conversation-artifact-contract.mjs`, `local-artifact-index.mjs`, `privacy-projection.mjs`, `providers/chatgpt/backend-parser.mjs`.
- **Immutable conversation content vs mutable local & observation state (P1.5):**
  - **v1 compatibility:** `schemaVersion: 1` / `normalizationVersion: 1` blobs verify against their original bytes and hashes unchanged; v1 turns project into the query model only *after* original verification passes.
  - **v2 immutable content (`contentHash`):** Hashes canonical JSON of `{ normalizationVersion: 2, turns }` where each turn holds `{ turnId, ordinal (0..N-1 on complete snapshots; null on partial tail windows, paired with windowOrdinal), identity, exchangeId, parentTurnId, role, rawRole, createdAt, text, modelMeta, attachments, artifacts }`.
  - **Mutable local download index (`local-artifact-index.mjs`):** Maps `fileKey → { localArtifactId, path, savedAt, bytes, sha256 }` outside snapshot blobs and joined at read/query time—so downloading a file NEVER mutates `contentHash`/`snapshotHash` or invalidates cursors.
  - **Capture-observation metadata:** `captureSource`, `sources`, `toolUse`, `filesState`, and completeness evidence live in snapshot observation metadata outside `contentHash` (so improving observation metadata without changing visible conversation text does not forge a new conversation content hash).
- **Unified `TurnFileDescriptor` & explicit `filesState` (P0.1, P0.3, P2.5):**
  - Every turn exposes `filesState: 'verified_empty' | 'observed' | 'partial_unavailable' | 'enumeration_unverified'` so an empty array never conflates verified absence with unprobed DOM markup.
  - Both `attachments[]` (`ownership: 'user-attachment'`) and `artifacts[]` (`ownership: 'assistant-artifact'`) share one schema:
    ```text
    { fileKey, ownership: 'user-attachment'|'assistant-artifact', kind: 'file'|'image',
      name, mime, bytes, width, height, providerAssetId, occurrenceWithinMessage,
      assetFingerprint, provenance: 'backend'|'dom'|'run-upload',
      downloadStatus: 'downloadable'|'unavailable_on_provider'|'unverified' }
    ```
  - `fileKey` = `ca2_<sha256(JSON.stringify([2, provider, profileScopeId, providerConversationId, turnId, ownership, kind, occurrenceWithinMessage, assetFingerprint]))>`. Includes full scoped identity AND `assetFingerprint` (derived from `providerAssetId`, `name`, `mime`, `bytes`, `width`, `height`), preventing cross-account collisions and catching same-position file replacements (`conversation_changed`)! Legacy `ca1_` keys remain accepted.
  - `'guess'` stays strictly selector provenance in `profile.json`, NEVER a file observation provenance value (P2.5).
  - Download resolution (`agentify_download_conversation_artifacts`) revalidates scoped conversation identity, owning turn, and `assetFingerprint` against current live conversation state before triggering browser download; any mismatch fails closed with `conversation_changed`.
- **Positive browser-to-application privacy boundary (`privacy-projection.mjs`, P0.5):**
  - Every browser-derived payload passes through `privacy-projection.mjs` before caching, hashing, logging, error recording, persistence, or MCP serialization.
  - Admits only positively recognized display text, bounded safe metadata, safe identifiers, and separately validated public citations; strips/rejects signed temporary download URLs (`oaiusercontent.com`, `googleusercontent.com` signed downloads, `sig=`, `X-Amz-Signature`, `X-Goog-Signature`, `token=`, `Bearer `, cookies) across text, Markdown links, tool results, error payloads, and DOM fallback. Unknown internal content types are dropped rather than serialized via generic fallback. Visible prose mentioning `"thoughts"` or containing user-visible code blocks is preserved intact.
- **6-stage deterministic ChatGPT active-branch backend projection (P0.4):**
  1. Verify `conversation_id`, scoped account/project, and active branch (`current_node` chain for `mapping`; verified linear `parent_id` chain ending at active head for `messages[]`; fail closed to DOM fallback if ambiguous multi-branch payload lacks active head proof).
  2. Assemble and validate ordered message continuity across all captured pages BEFORE resolving exchanges or synthesizing turns (eliminating cross-page duplicate synthesis).
  3. Select only positively recognized user-visible roles/content types (`user` text/multimodal; `assistant` visible text/multimodal excluding `thoughts`, `reasoning_recap`, `user_editable_context`, `model_editable_context`, `is_thinking_preamble_message`, `is_visually_hidden_from_conversation`, raw `code`/`execution_output`, and any unknown content type across all roles).
  4. Resolve regenerated assistant versions, tool-output ownership (`image_asset_pointer`, sandbox files), and duplicate upload entries (`metadata.attachments[]` vs `multimodal_text` part) strictly within the **active parent chain**, never by bare `turn_exchange_id` across abandoned regenerations.
  5. Synthesize an asset-only assistant turn ONLY after complete exchange assembly when the active branch owns output assets and has zero visible assistant text.
  6. Reconcile DOM file cards against verified `providerMessageId`; fall back to full DOM capture whenever ownership remains ambiguous.
- **Historical non-expansion rule (`O8`):** `captureConversation({ expandHistoricalInteractive = false })` defaults to `false`; Gemini/Kimi historical turns never expand citation chips or tool accordions (`sources.state: 'partial'`, `toolUse.state: 'unread'`, `reason: 'historical_turn_not_expanded'`).

### C5. Derived Completeness, Generation-Guarded Two-Tier Capture & Expanded State × Action Matrix

- **Owner:** `tail-capture-cache.mjs`, `transcript-sync.mjs`, `transcript-store.mjs`, `http/routes/transcripts.mjs`.
- **Derived `window.complete` (P1.3):**
  `window.complete === true` **iff** ALL of `{ topBoundaryVerified, bottomBoundaryVerified, branchVerified, continuityVerified, byteBudgetExceeded: false, paginationMetadataValid }` hold. Missing pagination metadata, repeated pages with different cursors, shifting heads, broken overlap, or byte-budget truncation force `window.complete = false` and discard incomplete backend assembly before DOM fallback unless reconciled by message identity. Multi-page ChatGPT backend capture stays explicitly unverified until a live page-2 response is observed and replayed; full DOM capture independently satisfies R5.
- **Generation, lifetime, and freshness invariants (P0.2):**
  1. Each canonical scoped identity owns `{ mutationGeneration (monotonic int), mutationState: 'idle' | 'pending_send' | 'submission_uncertain', sourceLifetimeId (UUID regenerated on track, destroyed permanently on forget) }`.
  2. Before any `query`/`send`, `mutationGeneration += 1`, `mutationState = 'pending_send'`, and `TailCaptureCache.evict(identityKey)` run synchronously BEFORE browser dispatch.
  3. Every capture records `{ startGeneration, sourceLifetimeId, expectedIdentityKey, expectedDocumentUrl }` at capture **start**. Both `transcript-store.mjs` `commitComplete` and `TailCaptureCache.set` conditionally reject any payload whose `startGeneration < currentGeneration`, whose `sourceLifetimeId` was invalidated by `forget`, whose document navigated away mid-capture, or (for durable commits) whose `window.complete !== true`.
  4. Read coalescing merges ONLY coverage-compatible concurrent requests (a `tail` capture never satisfies a concurrent `full` request). Detached post-query full sync yields tab exclusivity priority to interactive user queries and tail reads.
  5. **Explicit freshness semantics:** `refresh: 'auto'` guarantees **locally observed freshness** (fresh relative to Agentify-initiated mutations; it does not promise detection of out-of-band manual edits in another browser session). Callers wanting guaranteed live browser re-read pass `refresh: 'tail'` (bypasses cache, forces bounded tail capture, prohibits implicit full traversal) or `refresh: 'full'`. `refresh: 'never'` reads offline committed snapshots only (`transcript_no_complete_snapshot` if absent).

#### Expanded State × Action Matrix (`POST /transcripts/query` — Complete Coverage including P0.2 Missing States)

| State | `query(tail/backward, refresh='auto')` | `query(roles/before/around, refresh='auto')` | `query(any, refresh='tail')` | `query(any, refresh='full')` | `send` / `forget` / `navigate` |
|---|---|---|---|---|---|
| **1. No snapshot, no tail cache (`idle`)** | Runs `tail` capture bound to `startGeneration`; commits to `store` iff derived `window.complete === true`, else inserts conditionally into `tailCache` (`coverage: 'tail-only'`). | Runs `full` capture; commits complete v2 snapshot conditionally; returns `coverage: 'complete'`. | Runs `tail` capture bypassing cache; rejects `roles`/anchor requiring complete history with `transcript_full_capture_required`. | Runs `full` capture and commits conditionally. | `send`: `gen++`, `pending_send`, evict `tailCache`. `forget`: destroy `sourceLifetimeId`. |
| **2. No snapshot, fresh partial `tailCache` (`gen` matches)** | Serves from `tailCache` if requested slice fits cached window; if caller asks beyond window, emits `live-window` cursor or `transcript_window_exhausted_full_required`. | Escalates to `full` capture, commits conditionally, clears partial `tailCache`. | Bypasses `tailCache` and runs fresh bounded `tail` capture (never triggers full traversal). | Runs `full` capture, commits conditionally, clears `tailCache`. | `send`: `gen++`, `pending_send`, evict `tailCache`. |
| **3. Committed complete snapshot, fresh (`snapshotGen === currentGen`, `idle`)** | Serves directly from immutable blob (`coverage: 'complete'`, zero browser work). | Serves directly from immutable blob (`coverage: 'complete'`, zero browser work). | Bypasses store/cache, runs fresh bounded `tail` capture (live check without full scroll). | Runs fresh `full` capture; if `contentHash` unchanged, advances freshness generation without rewriting immutable blob! | `send`: `gen++`, `pending_send` (pinned `snapshot` reads still succeed offline). |
| **4. Stale complete snapshot + NO fresh tail (`snapshotGen < currentGen`, `idle`)** | Runs fast bounded `tail` capture (`coverage: 'tail-only'`), or joins compatible in-flight sync. | Runs `full` capture (or joins compatible in-flight `full` sync) and commits conditionally. | Bypasses cache, runs fresh bounded `tail` capture. | Runs `full` capture and commits conditionally. | `send`: `gen++`, `pending_send`, evict `tailCache`. |
| **5. Stale complete snapshot + FRESH partial `tailCache` (`tailGen === currentGen`)** | Serves eligible tail reads immediately from `tailCache` (`coverage: 'tail-only'`, zero browser work). | Escalates to `full` capture (partial tail cannot satisfy full-history role/anchor scan). | Bypasses `tailCache`, runs fresh bounded `tail` capture. | Runs `full` capture, commits conditionally, clears partial `tailCache`. | `send`: `gen++`, `pending_send`, evict `tailCache`. |
| **6. Pending Send (`mutationState: 'pending_send'`)** | Awaits bounded settlement window (`pendingWaitMs`) or returns `coverage: 'pending_mutation'` without caching pre-send DOM as post-send fresh! | Awaits bounded settlement window or returns `transcript_mutation_pending` (never caches stale pre-send snapshot as post-send). | Awaits settlement or returns `transcript_mutation_pending` (prohibits caching pre-send tail under post-send generation). | Awaits settlement then runs `full` capture. | Settlement updates `mutationState` (`idle` or `submission_uncertain`). |
| **7. Restart with uncertain mutation history (`submission_uncertain` / unverified after restart)** | Treats freshness as unverified: runs live `tail` capture (never serves pre-restart snapshot as auto-fresh until reconciled). | Runs live `full` capture to reconcile state and clear uncertainty once complete. | Runs live `tail` capture. | Runs live `full` capture and reconciles generation. | Explicit `refresh: 'never'` still reads pinned immutable snapshot safely. |
| **8. `forget` or tab navigation during in-flight capture** | Conditional `commitComplete` and `TailCaptureCache.set` detect invalidated `sourceLifetimeId` or changed document URL and discard the late payload cleanly (never resurrects forgotten source or leaks another tab's DOM!). | Same conditional discard (`transcript_source_forgotten` / `conversation_navigation_changed`). | Same conditional discard. | Same conditional discard. | Permanently invalidates prior `sourceLifetimeId` / document binding. |
| **9. Refresh succeeds with unchanged `contentHash`** | Advances `freshnessGeneration` / observation timestamp on existing source pointer without writing a duplicate blob or invalidating existing `snapshot` cursors! | Same (zero blob churn; cursors stay valid). | Updates `tailCache` generation timestamp. | Advances `freshnessGeneration` in place without rewriting blob. | Preserves cursor stability across no-op refreshes. |

### C6. Pure `TranscriptQuery` Engine, Dual Cursors, Aggregate Byte Budget & Non-Firing Guards

- **Owner:** `transcript-query.mjs`.
- **Query modes (`parseTranscriptQuery`):**
  1. **Direct turn lookup:** `{ turnId, includeReply?: boolean, includeFiles?: boolean (default true), previewChars?: number, maxResponseBytes?: number }`. Matches exact `turnId`, `providerMessageId`, or integer `ordinal` (on complete snapshots only; partial windows reject absolute-ordinal lookup with `transcript_ordinal_requires_complete`). `includeReply: true` returns `[userTurn, ...pairedAssistantTurns]` matched by `exchangeId` when non-null, else consecutive `assistant` turns immediately following `userTurn` before the next `user` turn.
  2. **Anchor slice:** `{ anchorTurnId, relation: 'before' | 'after' | 'around', limit?: number, beforeCount?: number, afterCount?: number, includeAnchor?: boolean, roles?: Role[], order?: 'chronological' | 'reverse', previewChars?: number, includeFiles?: boolean, maxResponseBytes?: number }`.
     - `around` defaults to `beforeCount: 2, afterCount: 2` and is mutually exclusive with `limit` (`transcript_query_conflict`).
     - If `roles` excludes `anchorTurnId`: `before`/`after` (with `includeAnchor: false`, default) still slice matching turns strictly before/after the anchor's position; `includeAnchor: true` or `around` throws `transcript_anchor_filtered_out`.
  3. **Paginated listing / tail:** `{ direction?: 'forward' | 'backward', tail?: number, order?: 'chronological' | 'reverse' (default 'chronological'), roles?: Role[], cursor?: CursorV2, limit?: number (default 20, max 100), previewChars?: number, includeFiles?: boolean, maxResponseBytes?: number }`.
     - `tail` + `roles` requires complete history (escalates to `full` under `refresh: 'auto'`; throws `transcript_full_capture_required` under `refresh: 'tail'`).
     - Pinned `snapshot` hash implies `refresh: 'never'` (`snapshot` + `refresh: 'tail' | 'full'` throws `transcript_query_conflict`).
     - `turnId` + `anchorTurnId`, `tail` + `cursor`, or `tail` + `direction: 'forward'` throw `transcript_query_conflict`.
- **Dual continuation cursors (P1.2):**
  - **`kind: 'snapshot'`:** `{ schemaVersion: 2, kind: 'snapshot', identityKey, snapshotHash, anchorTurnId, direction, order, filterHash }`. Valid for immutable complete snapshots.
  - **`kind: 'live-window'`:** `{ schemaVersion: 2, kind: 'live-window', identityKey, captureGeneration, windowId, anchorTurnId, direction, order, filterHash }`. Valid only within the originating bounded tail capture generation; capture-local turn IDs are explicitly tagged as valid only within their originating capture.
  - Every response reports `{ coverage: 'complete' | 'tail-only' | 'pending_mutation', hasEarlier, hasLater, truncatedByBytes, nextCursor, prevCursor }`. Paging backward past the earliest cached turn of a partial `tail-only` window returns `hasEarlier: true` with typed error `transcript_window_exhausted_full_required` on continuation (never returning an empty page that falsely claims turn `0` was reached!).
- **Aggregate serialized byte budget (`maxResponseBytes`, P2.2):**
  - Default `200_000` bytes (preserving ADR 0008 bounded inline MCP responses). Counts the full serialized response payload including turns, metadata, paired replies, and file descriptors. Stops adding turns once the next turn would exceed the budget (always admitting at least 1 turn, truncating oversized single-turn text cleanly with `textTruncated: true` and full byte count when needed), setting `truncatedByBytes: true` and emitting a continuation cursor.
- **Non-firing guard table:**
  | Guard | Firing case | Adjacent non-firing case (must pass) | Test |
  |---|---|---|---|
  | `transcript_cursor_mismatch` | Cursor `filterHash` differs from query's `roles`/`direction`/`order`, or `identityKey`/`snapshotHash` differs | Same `identityKey`, `snapshotHash`, `direction`, `order`, and reordered identical `roles` array | `cursor_accepts_reordered_identical_roles` |
  | `surface_incompatible_with_model` | ChatGPT `surface: 'chat'` + Work-only `GPT-6.3 Astra`, OR `research` + explicit `surface: 'work'` | ChatGPT `surface: null` + `GPT-6.3 Astra`; `surface: 'chat'` + `effort: 0`; `research` + `surface: null` (default auto-switch allowed) | `chatgpt_surface_guard_non_firing_cases` |
  | `privacy_projection_forbidden` | Signed `oaiusercontent`/`googleusercontent` URL or `Bearer` token anywhere in turn text, Markdown link, file descriptor, or error payload | Plain filename `"report_sig_v2.pdf"` or benign text containing `"token"` or `"thoughts"` | `privacy_projection_allows_benign_prose_and_filenames` |
  | `thoughts_excluded_from_transcript` | ChatGPT backend message with `content_type: 'thoughts'`, `is_thinking_preamble_message: true`, or unknown internal content type | Assistant `content_type: 'text'` message whose prose contains `"thoughts"` and a Markdown code block | `chatgpt_backend_keeps_visible_text_and_code_blocks` |
  | `tail_window_not_committed` | Tail capture where `has_previous_page: true` OR missing pagination metadata OR truncated byte budget | Tail capture on a 2-turn chat where ALL derived completeness fields (`topBoundaryVerified`, `bottomBoundaryVerified`, `branchVerified`, `continuityVerified`, `paginationMetadataValid`) hold | `complete_tail_capture_commits_when_all_bounds_verified` |

### C7. Decoupled HTTP Router (`http/`), Vendor-Neutral `run-store.mjs` & Clear MCP Tool Surface

- **Owner:** `http/router.mjs`, `http/routes/*.mjs`, `http/active-queries.mjs`, `http/query-run.mjs`, `run-store.mjs`, `mcp-server.mjs`, `mcp-tool-profile.mjs`.
- **Domain HTTP routes:** `query.mjs` (`/query`, `/send`, `/research`, `/query/stop`, `/provider-options`), `conversations.mjs` (`/read-page`, `/read-conversation`, `/conversation-artifacts/download`, `/navigate`, `/ensure-ready`), `transcripts.mjs` (`/transcripts/track`, `/transcripts/sync`, `/transcripts/list`, `/transcripts/get`, `/transcripts/query`, `/transcripts/forget`, `/catalog/*`), `runs.mjs` (`/runs/*`), `tabs.mjs` (`/tabs*`, `/show`, `/hide`, `/dot/*`), `media.mjs` (`/download-images`, `/artifacts/*`, `/watch-folders/*`, `/bundles/*`), `admin.mjs` (`/status`, `/health`, `/settings`, `/shutdown`, `/rotate-token`).
- **Clear MCP tool-selection matrix (`core` grows from 14 → 16, P2.1):**
  | MCP Tool | Profile | Role / when callers choose it |
  |---|---|---|
  | `agentify_query_transcript` *(new)* | `core`, `library` | **Primary general chat-log reader:** tail/backward/forward pagination, role filtering + `previewChars` outline, direct `turnId` + `includeReply`, `before`/`after`/`around` slicing, and per-turn `attachments[]`/`artifacts[]` across ChatGPT, Gemini, and Kimi. |
  | `agentify_provider_options` *(new)* | `core` | **Read-only live picker discovery:** inspect available models, efforts/slider levels, workspace surfaces, tools, and conditional compatibility before sending. |
  | `agentify_get_transcript` *(extended)* | `library` | **Existing Library-compatible snapshot pager:** backward-compatible snapshot paging extended to multi-provider identities (delegates internally to `transcript-query.mjs`). |
  | `agentify_read_conversation` *(extended)* | `core` | **Deliberate live capture + rendered file export:** force a live conversation read and write rendered local Markdown/JSON export across ChatGPT, Gemini, and Kimi. |
  | `agentify_download_conversation_artifacts` *(extended)* | `core` | **Explicit browser-owned file download mutation:** download `ca1_`/`ca2_` user attachments or assistant files/images through the authenticated browser session after revalidating identity and `assetFingerprint`. |
  | `agentify_query` *(extended)* | `core` | **Prompt send & wait:** keeps `model` as vendor hint (`chatgpt|gemini|kimi`); adds `modelIntent`, `effort` (`string|number`), `surface` (`chat|work`), `fast` (`boolean`) alongside legacy `modeIntent`. |

### C8. Cross-Cutting Operation-Provenance & Capability-Ownership Contract (Codex First Principle)

- **First principle:** **Every observation must prove which operation, account, conversation, version, and coverage it belongs to before another component can act on it.**
- **Operation-provenance binding table:**
  | Operation | Required proof before downstream acceptance | Failure mode when proof is missing |
  |---|---|---|
  | **Send** | Current scoped tab + matching `canonicalIdentityKey` + confirmed `PickerIntent` (all requested axes re-read) + staged prompt verified + monotonic `SubmissionAttempt` recorded at `dispatch_possible` before click | Fail closed before click (`picker_confirmation_failed`, `conversation_scope_mismatch`); never reset `dispatch_possible` after click |
  | **Completion** | Same `attemptId` + provider-specific verified new turn (ChatGPT UUID; Gemini 16-hex exchange ID; Kimi ordered pre-send overlap + new user + subsequent assistant turn) + provider-specific qualification evidence | Withhold `answer_qualified`; late events from quarantined/timed-out attempts rejected |
  | **Transcript publication** | Same `sourceLifetimeId` + `startGeneration === currentGeneration` + matching `expectedDocumentUrl` + derived `window.complete === true` + passed `privacy-projection.mjs` | Conditional `commitComplete` refuses silently/typed; never overwrites newer snapshot or resurrects forgotten source |
  | **Tail cache insertion** | Same `sourceLifetimeId` + `startGeneration === currentGeneration` + matching `expectedDocumentUrl` + `mutationState === 'idle'` + passed `privacy-projection.mjs` | Conditional `TailCaptureCache.set` discards stale or pending-mutation window |
  | **Cursor continuation** | Matching `identityKey` + `filterHash` + (`snapshotHash` for `snapshot` cursor OR matching `captureGeneration` + `windowId` within bounds for `live-window` cursor) | `transcript_cursor_mismatch` or `transcript_window_exhausted_full_required` |
  | **Artifact download** | Matching `canonicalIdentityKey` + owning `turnId` + unchanged `assetFingerprint` revalidated against live conversation state before triggering browser download | Fail closed with `conversation_changed` or `not_found` (zero wrong-file download) |
  | **Retry** | Previous `SubmissionAttempt.stage` + verified continuation target (`canonicalIdentityKey` + `ProviderLocation`) | Refuse blind duplicate resend if prior stage is `dispatch_possible` without verifying whether prompt landed |
- **Capability ownership rule:** Optional capabilities (`research`, `imageGen`, `picker`) execute strictly inside `ProviderCore`'s `runExclusive` and `SubmissionAttempt` lifecycle and may never silently override an already-confirmed caller selection or bypass privacy projection.

---

### Shared Scenarios

- **S1 — Legacy single-provider happy path preserved (`U0, U1, U3, U4a, U4b, U8b, U9a`):** Existing `agentify_query` with `modeIntent: "extended-pro"` routes to ChatGPT, pins slider step `5`, passes ADR 0009 turn-identity + ADR 0014 prompt-delivery + ADR 0018 response-mode metadata verification (`gpt-6.3-astra-wm` + `ultra`), publishes a `Transcript v2` snapshot conditionally, and returns receipt-backed success.
- **S2 — Conditionally aware multi-provider picker composition matrix (`U3, U4b, U6, U7, U8b`):**
  | Mixed case | Expected visible contract | Typed decision / source | Owning units |
  |---|---|---|---|
  | Legacy `modeIntent` only (`extended-pro` / `thinking` / `deeper` / `k3.1-pro`) | Deterministic alias mapping (`thinking` → ChatGPT step 1 `6.2 Sol Medium`); selects & verifies identically to prior behavior | `pickerIntent` derived from alias | U3, U4b, U6, U7 |
  | Explicit `effort: 0` or `fast: false` or `modelIntent` + `effort` + `surface` compatible | Numeric `0` and explicit `false` preserved; all axes re-read after selection; per-axis `pickerVerification` (`observed` for ChatGPT model/effort/surface; `composer_confirmed` for ChatGPT `fast`, Gemini, Kimi) | per-axis `pickerVerification` | U3, U4b, U6, U7, U8b |
  | Bare ChatGPT `effort: 'medium'` on `Default` without `modelIntent` or `sliderIndex` | Fails closed BEFORE Send naming both step `1` (`6.2 Sol Medium`) and step `4` (`6.3 Astra Medium`) | `picker_intent_ambiguous` | U3, U4b |
  | Axis conflict / incompatibility (`surface: 'chat'` + `GPT-6.3 Astra`; `research` + `surface: 'work'`; `fast: true` on Gemini; disabled option) | Fails closed BEFORE typing/sending; error names failing axis and live `availableOptions`; zero prompt sent | `surface_incompatible_with_model` / `fast_toggle_unsupported` / `model_intent_unsupported` | U3, U4b, U6, U7 |
  | Post-answer drift (Kimi effort drops `High` → `Standard`; ChatGPT `-wm` drops `ultra` → `standard`) | Run marks failing axis `status: 'mismatch'` and sets `degradedFrom` | `pickerVerification.*.status === 'mismatch'` | U4b, U6, U7, U8b |
- **S3 — End-to-end queryable chat log + per-turn files + cross-account isolation (`U1, U2, U5, U6, U7, U8b, U9a`):**
  1. Two simultaneously tracked conversations with identical `providerConversationId` in distinct scopes (`kimi-ai` vs `kimi-com`, or Gemini `acct-0` vs `acct-1`) never collide across track, sync, query, download, retry, or forget.
  2. `agentify_query_transcript({ chatUrl, tail: 1 })` returns latest turn (`ordinal: null`, `windowOrdinal`, `coverage: 'tail-only'`) without scrolling from turn `0`, and paging backward past the cached window returns `transcript_window_exhausted_full_required` instead of faking turn `0`.
  3. `agentify_query_transcript({ chatUrl, roles: ['user'], previewChars: 120 })` escalates to `full` capture, commits immutable `Transcript v2`, and returns compact user-prompt outlines within `maxResponseBytes`.
  4. `agentify_query_transcript({ chatUrl, turnId, includeReply: true })` returns the user turn (`attachments[]`) + paired model reply (`artifacts[]`) with `filesState` and `ca2_` `fileKey`s (zero signed URLs).
  5. `agentify_download_conversation_artifacts({ chatUrl, artifactKeys: [<ca2_key>] })` revalidates identity + `assetFingerprint`, downloads through the browser session, records local file metadata in `local-artifact-index.mjs` **without changing `contentHash`/`snapshotHash`**, and fails with `conversation_changed` if the underlying asset changed.

---

## Implementation Units (12-Step Incremental Migration Order)

> **Why this order (Codex P1.6, P1.7 & Section 6):** Mechanical extraction (`U8a`, `U4a`) is strictly separated from behavior change (`U4b`, `U5`, `U8b`). The `ChatGPTController` compatibility wrapper lands early in `U4a` so the 12,869-line controller suite and `U0` behavioral proofs exercise the real replacement `ProviderCore` immediately. Candidate Tart CI + authorized live verification (`U9a`) finish BEFORE retiring legacy engines and accepting ADRs (`U9b`).

### Mission DAG Track Mapping

| `tongchou` DAG node | Planned U-IDs |
|---|---|
| `build-core-and-transcript-v2` | `U0`, `U1`, `U2`, `U8a`, `U3` |
| `build-chatgpt-adapter` *(parallel with Gemini/Kimi)* | `U4a`, `U4b`, `U5` |
| `build-gemini-kimi-adapters` *(parallel with ChatGPT)* | `U6`, `U7` (incl. `tests/provider-conformance.test.mjs`) |
| `build-http-mcp-integration` | `U8b`, `U9a` (local `npm test`, `e2e-mcp-local-state.mjs`, candidate push + Tart CI green) |
| `verify-live-readonly` + `verify-live-sends` | Live read-only checks + explicit live file-download check + consented live sends on candidate SHA |
| `go-live` + `handoff-bootstrap-skill` | `U9b` (fold probe fixes, verify importers, retire `oneshot-*`, accept ADRs 0020–0022, final Tart CI green) → idle Electron restart + Plan 002 retirement → bootstrap inbox handoff |

---

### U0. Baseline Proof Audit & Deterministic Behavioral Migration Harness

- **Goal:** Record which runtime implementation every existing test suite exercises today and lock all existing ChatGPT/Gemini behavioral proofs in a deterministic, non-substring-coupled migration suite with planted-defect verification before modifying any engine code.
- **Requirements:** R11, O7
- **Dependencies:** None
- **Files:**
  - Create: `tests/migration-proofs.test.mjs`
  - Read / audit: `tests/chatgpt-controller.test.mjs`, `tests/chatgpt-response-mode.test.mjs`, `tests/chatgpt-dot*.test.mjs`, `tests/chatgpt-compatibility*.test.mjs`, `tests/oneshot-*.test.mjs`, `tests/transcript-*.test.mjs`, `tests/http-api.test.mjs`
- **Approach:** Run the existing full test suite at baseline (`2e6fead`) and log which implementation each suite calls. Write `tests/migration-proofs.test.mjs` using deterministic fake browser events (not brittle script-substring routing) covering all 9 ADR proofs + 3 critical failure modes:
  1. ADR 0002 / 0007 (receipt & completion — planted defect: qualify answer without submission evidence).
  2. ADR 0004 (compatibility — planted defect: drop legacy anchor branch/observation).
  3. ADR 0009 (turn identity — planted defect: reuse previous assistant response after reload).
  4. ADR 0010 (cold-start capture — planted defect: allow premature capture before readiness).
  5. ADR 0014 (prompt delivery — planted defect: deliver different prompt than staged).
  6. ADR 0015 (ordered stitching — planted defect: remove one overlapping message between windows).
  7. ADR 0016 (Dot isolation — planted defect: allow ordinary conversation op to use Dot binding).
  8. ADR 0018 (response metadata — planted defect: accept first stale read without required repeats).
  9. ADR 0019 (Gemini image isolation — planted defect: accept download from unrelated frame).
  10. Pro usage warning dialog handling.
  11. Replaced-reply reload handling.
  12. Stop-during-dispatch monotonic submission preservation.
  Verify every planted defect in a copy/harness toggle fails its intended behavioral assertion (never a routing/mock error).
- **Test scenarios:** All 12 scenarios green on baseline AND every planted defect verified to fail its target assertion.
- **Verification:** O7 baseline locked; suite becomes mandatory on every cutover (`U4a`, `U4b`, `U5`, `U6`, `U8b`, `U9a`, `U9b`).
- **Rollback:** Test-only additive commit.
- **Checkpoint:** `auto — npm test && node --test tests/migration-proofs.test.mjs`

### U1. Static `ProviderDescriptors`, `ProviderLocation`, Canonical Scoped `ConversationIdentity`, `state.mjs`, and `resolveSource` Isolation

- **Goal:** Establish `providers/descriptors.mjs` and `provider-location.mjs` (zero browser-runtime imports), enforce one canonical account-scoped `ConversationIdentity` everywhere, and fix `transcript-sync.mjs` `resolveSource` cross-account collision.
- **Requirements:** R1, R2, O1
- **Dependencies:** U0
- **Files:**
  - Create: `providers/descriptors.mjs`, `provider-location.mjs`, `providers/chatgpt/location.mjs`, `providers/gemini/location.mjs`, `providers/kimi/location.mjs`
  - Modify: `conversation-identity.mjs`, `chatgpt-location.mjs`, `state.mjs`, `transcript-sync.mjs` (`resolveSource` + scoped lookup), `vendors.json`
  - Test: `tests/provider-location.test.mjs`, `tests/conversation-identity.test.mjs`, `tests/state.test.mjs`, `tests/cross-account-isolation.test.mjs`
- **Approach:** Implement canonical `profileScopeId` rules (C2: ChatGPT `<profileNs>`, Kimi `<profileNs>:kimi-ai | <profileNs>:kimi-com`, Gemini `<profileNs>:acct-<digit>` with slot consistency checks), canonical `canonicalIdentityKey`/`identitiesEqual`, and replace `resolveSource`'s `(provider, providerConversationId)` lookup with full scoped identity matching. No engine replacement yet.
- **Test scenarios:**
  - *Happy path:* ChatGPT, Gemini (`/app/`, `/u/1/app/`), and Kimi (`www.kimi.ai`, `www.kimi.com`) round-trip through location, identity, and `state.mjs` persistence.
  - *Cross-account isolation (P0.1 acceptance):* Track two conversations with identical `providerConversationId` in different scopes (`kimi-ai` vs `kimi-com`; Gemini `acct-0` vs `acct-1`) with different contents; exercise track, sync, read, retry, download key generation, and forget through both identities and prove zero aliasing or cross-deletion.
  - *Error path:* Disagreement between `identity`, `chatUrl`, `liveSourceId`, saved key, and tab URL throws `conversation_scope_mismatch`.
- **Verification:** C2 and O1 identity isolation pass; existing `tests/conversation-identity.test.mjs` + `tests/chatgpt-location.test.mjs` + `tests/transcript-sync.test.mjs` stay green.
- **Rollback:** Reversible in git; legacy `projects.json` stays backward-readable.
- **Checkpoint:** `auto — node --test tests/provider-location.test.mjs tests/conversation-identity.test.mjs tests/state.test.mjs tests/cross-account-isolation.test.mjs tests/chatgpt-location.test.mjs tests/transcript-sync.test.mjs`

### U2. `Transcript v2`, Scoped `TurnFileDescriptor`, `local-artifact-index.mjs`, `privacy-projection.mjs`, Generation-Guarded Store/Cache & Dual-Cursor `transcript-query.mjs`

- **Goal:** Ship backward-compatible `Transcript v2` (separating immutable `contentHash` from mutable local downloads and observation metadata), unified `TurnFileDescriptor` + `filesState` + scoped `ca2_` keys, positive `privacy-projection.mjs`, generation/lifetime-guarded `transcript-store.mjs` + `TailCaptureCache`, and dual-cursor `transcript-query.mjs` with `maxResponseBytes` budget.
- **Requirements:** R1, R6, R7, R8, R9, R10, O2, O3, O4, O10
- **Dependencies:** U1
- **Files:**
  - Create: `privacy-projection.mjs`, `local-artifact-index.mjs`, `transcript-query.mjs`, `tail-capture-cache.mjs`
  - Modify: `transcript-contract.mjs`, `library-blob-store.mjs`, `conversation-artifact-contract.mjs`, `transcript-store.mjs`
  - Test: `tests/transcript-v2.test.mjs`, `tests/transcript-query.test.mjs`, `tests/tail-capture-cache.test.mjs`, `tests/privacy-projection.test.mjs`, `tests/conversation-artifact-contract.test.mjs`, `tests/transcript-rollback.test.mjs`
- **Approach:** Implement C4, C5 (generation/lifetime/conditional publication invariants), and C6 (dual cursors + `maxResponseBytes` + settled edge combinations). Keep v1 bytes/hash verification strictly ahead of query projection.
- **Test scenarios:**
  - *Happy path:* v2 snapshots for ChatGPT/Gemini/Kimi store/read/hash identically; recording a local download in `local-artifact-index.mjs` changes returned `localArtifactId` without mutating `contentHash`/`snapshotHash` or breaking active cursors; forward/backward/tail, `roles` + `previewChars`, `turnId` + `includeReply`, `before`/`after`/`around`, and `maxResponseBytes` truncation + continuation all work.
  - *Dual cursor & partial window:* Partial tail window sets `ordinal: null` + `windowOrdinal`; paging past cached tail returns `transcript_window_exhausted_full_required`; no-op refresh with unchanged `contentHash` advances freshness without rewriting blob.
  - *Concurrency & lifetime races (P0.2):* Out-of-order late capture after send, post-forget late capture, mid-capture navigation, and pending-send cache insertion are all rejected by conditional guards.
  - *Privacy boundary (P0.5):* Synthetic signed URLs, Bearer tokens, and cookies injected into turn text, Markdown links, file descriptors, tool outputs, and error payloads are blocked/stripped; benign filenames (`report_sig_v2.pdf`) and prose mentioning `"thoughts"` pass.
  - *Mixed v1/v2 restart & rollback (P1.5):* Populate a temp state dir with v1 blobs, v2 blobs, updated source pointers, legacy projects, and vendor-aware projects; test restart and rollback procedure verifying prior readers do not corrupt or discard records.
- **Verification:** C4, C5 invariants, C6, O2–O4, O10 pass; existing `tests/transcript-contract.test.mjs`, `tests/library-blob-store.test.mjs`, `tests/transcript-store.test.mjs` stay green.
- **Rollback:** Verified explicitly by `tests/transcript-rollback.test.mjs`.
- **Checkpoint:** `auto — node --test tests/transcript-v2.test.mjs tests/transcript-query.test.mjs tests/tail-capture-cache.test.mjs tests/privacy-projection.test.mjs tests/conversation-artifact-contract.test.mjs tests/transcript-rollback.test.mjs tests/transcript-contract.test.mjs tests/library-blob-store.test.mjs tests/transcript-store.test.mjs`

### U8a. Mechanical, Behavior-Preserving HTTP Extraction

- **Goal:** Split the 6,117-line `http-api.mjs` monolith into `http/router.mjs`, `http/active-queries.mjs`, `http/query-run.mjs`, and `http/routes/*.mjs` while keeping existing `ChatGPTController` and `OneShotController` untouched and preserving 100% of existing HTTP behavior.
- **Requirements:** R2
- **Dependencies:** U2
- **Files:**
  - Create: `http/router.mjs`, `http/active-queries.mjs`, `http/query-run.mjs`, `http/routes/query.mjs`, `http/routes/conversations.mjs`, `http/routes/transcripts.mjs`, `http/routes/runs.mjs`, `http/routes/tabs.mjs`, `http/routes/media.mjs`, `http/routes/admin.mjs`
  - Modify: `http-api.mjs` (thin entrypoint delegating to `http/router.mjs`)
  - Test: existing `tests/http-api.test.mjs` (10,666 lines), `tests/oneshot-http.test.mjs`
- **Approach:** Pure mechanical extraction (no route contract changes, no controller replacement, no behavior edits). Centralize auth, governor, request-body bounds, and error envelope inside `http/router.mjs`.
- **Test scenarios:** Every existing test in `tests/http-api.test.mjs` and `tests/oneshot-http.test.mjs` passes with zero test edits!
- **Verification:** Complete HTTP test suite green on the split router before any engine replacement begins (eliminating the U8→U9 big-bang risk identified in Codex Section 6).
- **Rollback:** Trivial single-unit revert in git.
- **Checkpoint:** `auto — node --test tests/http-api.test.mjs tests/oneshot-http.test.mjs`

### U3. Additive `ProviderCore`, `page-script.mjs`, `picker-contract.mjs`, `providers/registry.mjs`, and Additive `captureNetworkJson`

- **Goal:** Build `ProviderCore` (with 5-stage monotonic submission lifecycle, C8 attempt binding, and tab-exclusive `listProviderOptions`), `page-script.mjs`, `picker-contract.mjs` (`parsePickerRequest`), `providers/registry.mjs`, and add `page.captureNetworkJson` to both browser backends *without breaking `page.readResponseMode()` or existing controllers*.
- **Requirements:** R1, R2, R3, R4, O6, O10
- **Dependencies:** U2, U8a
- **Files:**
  - Create: `provider-core.mjs`, `page-script.mjs`, `picker-contract.mjs`, `providers/registry.mjs`
  - Modify: `electron-browser-backend.mjs` (additive `captureNetworkJson`), `chrome-cdp-backend.mjs` (additive `captureNetworkJson`), `run-failure.mjs` (5-stage monotonic helpers)
  - Test: `tests/provider-core.test.mjs`, `tests/picker-contract.test.mjs`, `tests/browser-backend-network-json.test.mjs`, `tests/provider-core-tab-manager.test.mjs`
- **Approach:** Implement C1, C3 wire parser (`effort: string|number` preserving `0`, explicit `fast: false`, `picker_intent_conflict`), and C8 submission attempt lifecycle. Keep both `ChatGPTController` and `OneShotController` compiling and passing.
- **Test scenarios:**
  - *Monotonic submission (P0.6):* Exercise stop, throw, navigation, and timeout at EVERY transition (`not_submitted`, `dispatch_possible`, `submission_observed`, `answer_identified`); verify a late post-quarantine completion cannot qualify a subsequent run and retry refuses blind resend after `dispatch_possible`.
  - *Real `TabManager` integration (P1.6):* Construct `ProviderCore` through the real factory + real `TabManager` with fake `BrowserPage`, verifying exclusive locking, `listProviderOptions` exclusivity, quarantine, and capability-absence refusal (`*_unsupported`).
  - *Network capture:* `captureNetworkJson` timeout, non-JSON, 4xx/5xx, `maxBodyBytes`, cleanup; `readResponseMode()` remains green.
- **Verification:** C1, C3 core parser, C8 submission contract pass; existing controllers and `tests/migration-proofs.test.mjs` remain 100% green.
- **Rollback:** Purely additive modules + additive backend method.
- **Checkpoint:** `auto — node --test tests/provider-core.test.mjs tests/picker-contract.test.mjs tests/browser-backend-network-json.test.mjs tests/provider-core-tab-manager.test.mjs tests/migration-proofs.test.mjs`

### U4a. Behavior-Preserving `ChatGPTAdapter` + Immediate `ChatGPTController` Compatibility Wrapper

- **Goal:** Decompose existing ChatGPT behavior (entry, current picker, send, wait, `response-metadata` via `captureNetworkJson`, existing DOM capture, Deep Research, Dot, compatibility) into `providers/chatgpt/*` on `ProviderCore`, and IMMEDIATELY wrap `chatgpt-controller.mjs` over `ProviderCore` + `ChatGPTAdapter` so the full 12,869-line controller suite and `U0` proofs exercise the real replacement core before picker or capture semantics change!
- **Requirements:** R1, R2, R11, O7
- **Dependencies:** U3
- **Files:**
  - Create: `providers/chatgpt/adapter.mjs`, `providers/chatgpt/entry.mjs`, `providers/chatgpt/picker.mjs`, `providers/chatgpt/send.mjs`, `providers/chatgpt/wait.mjs`, `providers/chatgpt/response-metadata.mjs`, `providers/chatgpt/capture.mjs` (initial DOM capture parity), `providers/chatgpt/research.mjs`, `providers/chatgpt/dot.mjs`, `providers/chatgpt/message-identity.mjs`, `providers/chatgpt/composer-scripts.mjs`
  - Modify: `chatgpt-controller.mjs` (thin compatibility wrapper over `ProviderCore` + `ChatGPTAdapter`)
  - Test: full existing `tests/chatgpt-controller.test.mjs`, `tests/chatgpt-response-mode.test.mjs`, `tests/chatgpt-dot*.test.mjs`, `tests/chatgpt-compatibility*.test.mjs`, `tests/migration-proofs.test.mjs`
- **Approach:** Preserve exact ChatGPT semantics during extraction (zero new picker or backend-capture behavior yet!). Consolidate the 14 prompt-box finders into `composer-scripts.mjs` and message identity into `message-identity.mjs` while keeping compatibility with `tests/chatgpt-controller.test.mjs` and verifying `U0` behavioral proofs pass on `ProviderCore`.
- **Test scenarios:** Every existing ChatGPT controller, response-mode, Dot, compatibility, and `U0` migration proof test passes running through `ProviderCore` + `ChatGPTAdapter`!
- **Verification:** Proves controller replacement preserves all existing ChatGPT behavior BEFORE changing picker or capture semantics (closing Codex Section 6's highest risk!).
- **Rollback:** Revert `U4a` commit cleanly restores prior `chatgpt-controller.mjs`.
- **Checkpoint:** `auto — node --test tests/chatgpt-controller.test.mjs tests/chatgpt-response-mode.test.mjs tests/chatgpt-dot*.test.mjs tests/chatgpt-compatibility*.test.mjs tests/migration-proofs.test.mjs`

### U4b. New ChatGPT Discoverable Two-View Picker (`Older models`, 6-Level Slider, `Fast`, Chat vs Work)

- **Goal:** Upgrade `providers/chatgpt/picker.mjs` and `chatgpt-mode-intent.mjs` to conditionally aware live View 1/View 2 discovery, `Older models`, 6-level Power slider (incl. numeric `0..5`), `Fast` checkbox, explicit `surface: 'chat' | 'work'` separated from tool flags, re-read-all confirmation, and per-axis `pickerVerification`.
- **Requirements:** R3, R4, R11, O6
- **Dependencies:** U4a
- **Files:**
  - Modify: `providers/chatgpt/picker.mjs`, `providers/chatgpt/research.mjs` (respect explicit Work pin conflict!), `chatgpt-mode-intent.mjs`, `chatgpt-response-mode.mjs`, `chatgpt-ui-primitives.mjs`, `chatgpt-compatibility.json`
  - Test: `tests/chatgpt-adapter-picker.test.mjs`
- **Approach:** Implement C3 rules: hit-test + non-zero ancestor opacity filtering, `data-model-picker-view-toggle="true"`, `Older models` submenu + sunset badge stripping, conditional `ProviderOptionsSnapshot` (with `impliedSurface`, `supportsFast`, `compatibleEfforts`), deterministic `modeIntent: 'thinking'` → step 1 vs bare `effort: 'medium'` → `picker_intent_ambiguous`, research + explicit `surface: 'work'` pin refusal, re-read-all after every selection, and per-axis `pickerVerification` (`fast` = `composer_confirmed`, unprobed `High`/`Light` = `unverified`).
- **Test scenarios:**
  - *Happy path:* View 1/2 + `Older models` discovery restores only its own overlays; `GPT-6.2 Astra` + `medium`, `effort: 0` + `surface: 'chat'`, `extended-pro`, `thinking`, `fast: true`, and `fast: false` all confirm before Send and record accurate per-axis provenance.
  - *Edge & error paths:* Occluded View 2 items (`opacity: 0` ancestor) never clicked before toggling View 2; bare `effort: 'medium'` throws `picker_intent_ambiguous`; `surface: 'chat'` + `GPT-6.3 Astra` or `research` + explicit `surface: 'work'` throws `surface_incompatible_with_model`; `fast: true` on non-Astra throws `fast_toggle_unsupported`; Codex refused; Pro warning dialog, replaced-reply reload, and stop-during-dispatch stay green.
  - *Shared:* S1, S2 (`chatgpt_surface_guard_non_firing_cases`).
- **Verification:** C3 holds for ChatGPT; all `U4a` suites and `U0` migration proofs stay green.
- **Checkpoint:** `auto — node --test tests/chatgpt-adapter-picker.test.mjs tests/chatgpt-controller.test.mjs tests/chatgpt-response-mode.test.mjs tests/migration-proofs.test.mjs`

### U5. ChatGPT 6-Stage Active-Branch Backend Capture, DOM Cross-Check, DOM Fallback & `ca2_` Downloads

- **Goal:** Add ChatGPT's 6-stage active-branch `/backend-api/conversations/<id>` projection (`tail` zero-scroll + unverified multi-page walker behind derived completeness checks + independently capable DOM fallback) and `ca2_` file/image downloads with live revalidation.
- **Requirements:** R5, R9, R11, O3, O4, O5
- **Dependencies:** U4b
- **Files:**
  - Create: `providers/chatgpt/backend-parser.mjs`, `providers/chatgpt/artifacts.mjs`
  - Modify: `providers/chatgpt/capture.mjs`
  - Test: `tests/chatgpt-backend-capture.test.mjs`, `tests/chatgpt-artifacts.test.mjs`
- **Approach:** Implement the 6-stage projection (C4) feeding every output through `privacy-projection.mjs`, derived `window.complete` (C5), and automatic discard + DOM fallback whenever backend fetch fails, pagination metadata is invalid/cyclic, or branch/file ownership is ambiguous. Implement `ca1_`/`ca2_` downloads in `artifacts.mjs` revalidating canonical identity, owning turn, and `assetFingerprint` before `beginDownloadCapture`.
- **Test scenarios:**
  - *7 mandatory Codex edge fixtures (P0.4):* (1) regenerated reply where abandoned version produced an image and active version produced text (must NOT attach old image to active answer!), (2) edited user prompt with sibling branch, (3) multiple assistant messages per exchange, (4) missing `turn_exchange_id`, (5) tool output and assistant text split across page boundary (no duplicate synthesis!), (6) file-only/image-only active exchange, (7) duplicate upload representation (`metadata.attachments[]` + `multimodal_text` part).
  - *Cross-check & fallback:* Compare backend projection against independently constructed DOM expectations on the 4 live-probed conversation shapes (`doc_upload_md`, `image_upload_work`, `long_182_turns`, `work_pro_2turns`); verify 403/500/cyclic-cursor/missing-metadata/ambiguous-branch triggers clean discard + DOM fallback; verify `complete_tail_capture_commits_when_all_bounds_verified` and `chatgpt_backend_keeps_visible_text_and_code_blocks`.
  - *Artifact downloads (P0.3):* User `.md`/`.webp` `attachments[]` and tool `artifacts[]` both download via `ca2_` `fileKey`; replacing an asset at the same position changes `assetFingerprint` and triggers `conversation_changed` before browser download.
- **Verification:** C4, C5, O3–O5 hold for ChatGPT; zero signed URLs in snapshots, cache, or errors.
- **Checkpoint:** `auto — node --test tests/chatgpt-backend-capture.test.mjs tests/chatgpt-artifacts.test.mjs tests/migration-proofs.test.mjs`

### U6. `GeminiAdapter` — Base UI + Legacy Fallback, 2-Axis Picker, 16-Hex Turn IDs, Multi-Turn Capture & ADR 0019 Parity *(parallel with U7)*

- **Goal:** Rebuild Gemini on `ProviderCore` supporting 2026-12-16 Base UI (with Angular Material fallback), conditionally aware 2-axis picker (purpose/model + Ultra `Thinking level` `Low`/`Medium`/`High`), stable 16-hex exchange turn IDs, multi-turn `tail`/`full` DOM capture with passive historical turns (`O8`), and full ADR 0019 image generation parity.
- **Requirements:** R1, R3, R4, R5, R9, R11, O6, O7, O8
- **Dependencies:** U3
- **Files:**
  - Create: `providers/gemini/adapter.mjs`, `providers/gemini/profile.json`, `providers/gemini/picker.mjs`, `providers/gemini/capture.mjs`, `providers/gemini/images.mjs`
  - Test: `tests/gemini-adapter.test.mjs`, `tests/gemini-adapter-images.test.mjs`, `tests/gemini-adapter-capture.test.mjs`
- **Approach:** Encode observed Base UI anchors (`[data-test-id="bard-mode-menu-button"]`, `[data-base-ui-portal] [role="menu"]`, `bard-mode-option-*`, `Thinking level` submenu, `Open input menu to select tools and upload types`, `Create images`, `section[data-test-id="user-query"]`, `section[data-test-id="model-response"][data-turn-status="settled"]`, `div[id="<16-hex>"]`) as primary branches in `profile.json` with legacy Angular selectors as fallbacks (using `'guess'` ONLY for unprobed DOM selector provenance, never for file observation provenance!). Record `filesState: 'enumeration_unverified'` when sent-turn attachment DOM markup is unconfirmed, and separate `run-upload` provenance from live-DOM observation. Keep ADR 0019 `imageGen` + out-of-process iframe owner isolation inside `ProviderCore` lifecycle. Run existing Gemini behavior assertions against `GeminiAdapter`.
- **Test scenarios:**
  - *Happy path:* Base UI fake DOM discovers 4 models + `Thinking level` (`Low`/`Medium`/`High`) + tools (`Create images`, `Canvas`); applies `modelIntent: '4 Neon'` + `effort: 'medium'` and legacy `modeIntent: 'deeper'`; continues `/u/1/app/<16-hex>` with slot-checked canonical identity and 16-hex turn-identity gate; captures `tail` and `full` `Transcript v2` with generated image `artifacts[]` + `ca2_` download; passes ADR 0019 image generation on both Base UI (`Create images`) and Angular (`Create image`) fixtures.
  - *Edge & error paths:* Quota text in sublabel does not cause false downgrade; hidden tab surfaces `pageVisibility: 'hidden'`; historical turns do not click `source-inline-chip` (`O8`); Free-tier fixture without `Thinking level` rejects `effort: 'high'` (`effort_intent_unsupported`); `google.com/sorry/` triggers `captcha`; Deep Research fails closed; unrelated iframe download rejected (ADR 0019).
- **Verification:** C1–C5, O6–O8, and ADR 0019 parity pass on Base UI and legacy fixtures.
- **Checkpoint:** `auto — node --test tests/gemini-adapter.test.mjs tests/gemini-adapter-images.test.mjs tests/gemini-adapter-capture.test.mjs tests/migration-proofs.test.mjs`

### U7. `KimiAdapter` & Cross-Provider `Provider Conformance Suite` *(parallel with U6)*

- **Goal:** Rebuild Kimi on `ProviderCore` with dual-origin scoped identity (`kimi-ai` / `kimi-com`), decoupled 2-axis picker verifying BOTH `model` and `effort`, ordered pre-send overlap + user/assistant pair completion proof (P1.4), multi-turn DOM capture, AND build the shared `tests/provider-conformance.test.mjs` suite running over all three adapters (P2.4).
- **Requirements:** R1, R4, R5, R9, O6, O8
- **Dependencies:** U3 (and joins `U4a` + `U6` when running full conformance matrix across all 3 adapters)
- **Files:**
  - Create: `providers/kimi/adapter.mjs`, `providers/kimi/profile.json`, `providers/kimi/picker.mjs`, `providers/kimi/capture.mjs`, `tests/provider-conformance.test.mjs`
  - Test: `tests/kimi-adapter.test.mjs`, `tests/kimi-adapter-capture.test.mjs`, `tests/provider-conformance.test.mjs`
- **Approach:** Preserve verified Kimi quirks (`KIMI_HOSTS`, visible-only `span.name`/`span.current-effort`, `div.chat-editor-attachment-area` scoped cleanup, `sendEnableMs: 60_000`, trailing duplicate trim, `.modal-container` refusals, passive historical turns `O8`). **Fix wait/auto-track proof (P1.4):** record pre-send tail overlap (ordered user+assistant hashes + count) before Send; qualify completion ONLY when BOTH the newly delivered user turn AND an immediately following new assistant turn appear in document order; withhold answer-anchored transcript `ready` (`unverified`) whenever uniqueness cannot be proved. Mark Kimi live remote download affordances `downloadStatus: 'unverified'` on non-live captures (fake-DOM tested; live behavior remains explicitly unverified without a signed-in Kimi profile). Build `tests/provider-conformance.test.mjs` verifying registry/descriptor parity, scoped identity isolation, persistence, picker contract, privacy projection, query parity, and unsupported capability refusal identically across `chatgpt`, `gemini`, and `kimi`.
- **Test scenarios:**
  - *Kimi wait-proof edge cases (P1.4):* Identical consecutive user prompts, identical `"OK"` answers, virtualized node remounting/reordering, refusal after submission, and in-place replacement of an existing assistant response — verify no stale answer is ever accepted and ambiguous cases withhold `ready`.
  - *Picker & capture:* `K3` + `Standard`, legacy `k3.1-pro` (`High`), effort drift `High → Standard` caught in `pickerVerification.effort` + `degradedFrom`, dual-origin `.com` continuation, `div.file-card-container` separated from user text into `attachments[]`, passive historical turns (`O8`), `imageGeneration: true` → `image_generation_unsupported`.
  - *Conformance suite:* Passes identically for ChatGPT, Gemini, and Kimi adapters.
- **Verification:** C1–C5, P1.4, and P2.4 conformance checks pass; previous Kimi tests pass against `KimiAdapter`.
- **Checkpoint:** `auto — node --test tests/kimi-adapter.test.mjs tests/kimi-adapter-capture.test.mjs tests/provider-conformance.test.mjs`

### U8b. Multi-Provider HTTP Behavior, C5/C8 Conditional Synchronization & Real End-to-End Integration

- **Goal:** Wire `main.mjs` and the split `http/` router to `ProviderCore` + all three adapters, implement `/provider-options` and `/transcripts/query` (full expanded C5 matrix + C8 conditional guards + coverage-compatible coalescing + detached sync priority yielding), remove `chatgpt-*` imports from `run-store.mjs` and browser backends (retiring `page.readResponseMode()`), and test the **real full runtime stack** (`HTTP → main.mjs factory → TabManager → ProviderCore → real adapters → fake BrowserPage`).
- **Requirements:** R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, O1, O3, O4, O10
- **Dependencies:** U5, U6, U7, U8a
- **Files:**
  - Modify: `main.mjs`, `tab-manager.mjs`, `http/router.mjs`, `http/query-run.mjs`, `http/routes/query.mjs`, `http/routes/conversations.mjs`, `http/routes/transcripts.mjs`, `http/routes/runs.mjs`, `http/routes/tabs.mjs`, `transcript-sync.mjs`, `transcript-read.mjs`, `run-store.mjs`, `electron-browser-backend.mjs` (remove `readResponseMode()` + `chatgpt-response-mode.mjs` import), `chrome-cdp-backend.mjs` (remove `readResponseMode()` + `chatgpt-response-mode.mjs` import)
  - Test: `tests/http-multi-provider.test.mjs`, `tests/http-transcript-query.test.mjs`, `tests/http-real-stack-integration.test.mjs`, `tests/run-store.test.mjs`, `tests/transcript-sync.test.mjs`, `tests/transcript-read.test.mjs`
- **Approach:** Wire `createController` in `main.mjs` to `ProviderCore` + `getProviderAdapter(vendorId)` for `chatgpt`, `gemini`, and `kimi`. Remove `oneshot_location_unsupported` and `oneshot_send_unsupported` gates (updating only those explicitly superseded assertions in `tests/oneshot-http.test.mjs` as its own clearly labeled test commit citing ADR 0020!). Enforce `privacy-projection.mjs` at HTTP response/error boundaries. Implement all 9 rows of the expanded C5 State × Action Matrix, coverage-compatible read coalescing, and detached sync tab-priority yielding.
- **Test scenarios:**
  - *Real stack integration (Codex Section 6):* Loopback HTTP → real `main.mjs` controller factory → real `TabManager` → real `ProviderCore` → real ChatGPT/Gemini/Kimi adapters → fake `BrowserPage`, covering `/provider-options`, `/query` (new + continuation + `effort: 0` + `fast: false`), `/send`, `/read-conversation`, `/transcripts/query` (all 9 C5 states + dual cursors + `maxResponseBytes`), `/conversation-artifacts/download` (`ca2_` revalidation + `conversation_changed`), `/runs/retry`, and `/runs/recheck-mode`.
  - *Concurrency & recovery:* Concurrent `tail` + `full` reads do NOT coalesce onto `tail`; send during capture rejects late publish; `forget` during capture rejects late publish; restart with `submission_uncertain` requires reconciliation; detached post-query sync yields to interactive tail query.
  - *Zero `chatgpt-*` imports:* Static import check asserts zero `chatgpt-*` imports in `run-store.mjs`, `electron-browser-backend.mjs`, `chrome-cdp-backend.mjs`, and `transcript-*.mjs`.
- **Verification:** C5, C7, C8, O1–O10 pass on the real runtime stack; `tests/http-api.test.mjs`, `tests/oneshot-http.test.mjs`, `tests/provider-conformance.test.mjs`, and `tests/migration-proofs.test.mjs` are all green.
- **Checkpoint:** `auto — node --test tests/http-multi-provider.test.mjs tests/http-transcript-query.test.mjs tests/http-real-stack-integration.test.mjs tests/http-api.test.mjs tests/oneshot-http.test.mjs tests/provider-conformance.test.mjs tests/migration-proofs.test.mjs`

### U9a. Unified MCP Surface (`core` + `library`), Control Center UI, Candidate Tart CI & Authorized Live Verification

- **Goal:** Ship `agentify_query_transcript` (`core` + `library`), `agentify_provider_options` (`core`), extended multi-provider MCP schemas, and multi-provider `ui/control-center.js`; push the verified candidate commit to `main` to obtain Tart CI on the exact candidate SHA (resolving `.github/workflows/ci.yml`'s push-to-main trigger); then execute live read-only checks, explicit live file-download verification, and consented live send probes on ChatGPT and Gemini *before* retiring legacy files or accepting ADRs.
- **Requirements:** R1–R11, O9, O10
- **Dependencies:** U8b
- **Files:**
  - Modify: `mcp-server.mjs`, `mcp-tool-profile.mjs`, `ui/control-center.js`
  - Test: `tests/mcp-multi-provider-stdio.test.mjs`, `tests/mcp-tool-profile.test.mjs`, `tests/control-center-multi-provider.test.mjs`
- **Approach:**
  1. Derive `transcriptIdentitySchema` in `mcp-server.mjs` from `SUPPORTED_PROVIDER_IDS` (`providers/descriptors.mjs`); register `agentify_query_transcript` (`core` + `library`) and `agentify_provider_options` (`core`) with explicit tool-selection descriptions (C7) and `maxResponseBytes` propagation; update `ui/control-center.js` to format ChatGPT, Gemini, and Kimi scoped identities cleanly.
  2. Run full `npm test` + `node scripts/e2e-mcp-local-state.mjs` locally.
  3. **Candidate Tart CI gate (P1.7 resolution):** Because `.github/workflows/ci.yml` triggers only on `push: branches: [main]` and `workflow_dispatch`, push the candidate commit to `main` (while ADRs 0020–0022 remain `Proposed` and `oneshot-*` legacy files remain intact until live checks pass) and wait for the exact candidate SHA's Tart CI run to turn green.
  4. **Live verification on CI-green candidate SHA (with 3-tick idle preflight before restart):**
     - *Phase 1 — Strictly read-only (`verify-live-readonly`, zero sends, zero file downloads):* Restart idle `~/.agentify-desktop` onto the candidate SHA; run `e2e-mcp-live-browser`, live `agentify_provider_options` on ChatGPT & Gemini, and live read-only `agentify_query_transcript` (`tail`, `roles`, `turnId+includeReply`, `before`/`after`/`around`, and check whether ChatGPT page-2 backward fetch works live).
     - *Phase 2 — Explicit live file-download mutation check (separated from read-only per ADR 0022):* Call `agentify_download_conversation_artifacts` on a verified `ca2_` user attachment and assistant artifact, confirming local download without snapshot hash mutation and zero leaked signed URLs.
     - *Phase 3 — Consented live send probes (`verify-live-sends`, bounded owned temporary tabs closed afterwards):* Exercise ChatGPT (Chat vs Work, Astra vs older model, `High`/`Light` effort strings to close unmapped unknowns, `Fast` checkbox) and Gemini (Base UI model + `Thinking level`, multi-turn continuation, sent-turn attachment markup check).
- **Test scenarios:** Real stdio MCP `--tool-profile core` (16 tools) and `--tool-profile library` across ChatGPT, Gemini, and Kimi; `privacy-projection.mjs` verified on MCP errors; full `npm test` + `e2e-mcp-local-state.mjs` + Tart CI green + live receipts recorded in `docs/probes/`.
- **Verification:** Candidate SHA passes full automated suite, Tart CI, live read-only, live download mutation, and consented live sends. Any code fix discovered during live probes creates a new candidate requiring re-verification before `U9b`.
- **Checkpoint:** `auto — npm test && node scripts/e2e-mcp-local-state.mjs` + Tart CI green on candidate SHA + live probe receipts recorded.

### U9b. Legacy Retirement, ADR Acceptance, Final Tart CI, Go-Live & Bootstrap Handoff

- **Goal:** After live verification succeeds on the candidate SHA, audit every remaining importer (`rg` across code, `tests/`, and `scripts/`), retire dead `oneshot-*` files cleanly, update docs, flip ADRs 0020–0022 to `Accepted` (marking ADR 0005 superseded and ADR 0006/0011/0017 amended/superseded), verify final Tart CI green, complete `go-live` (idle Electron restart on final SHA + clean Plan 002 worktree retirement), and deliver the `pro-vi/bootstrap/.inbox/` handoff note.
- **Requirements:** R2, R11
- **Dependencies:** U9a (live verification passed)
- **Files:**
  - Delete (only after `rg` confirms zero remaining code/test/script importers): `oneshot-engine.mjs`, `oneshot-page-scripts.mjs`, `oneshot-sites/index.mjs`, `oneshot-sites/gemini.mjs`, `oneshot-sites/gemini.json`, `oneshot-sites/kimi.mjs`, `oneshot-sites/kimi.json`
  - Preserve: `chatgpt-controller.mjs` thin compatibility wrapper (required by `scripts/e2e-native-submit.mjs` and `scripts/e2e-mcp-dot-messaging.mjs`)
  - Modify: `README.md`, `docs/probes/*`, `docs/mcp-method-happy-paths.md`, `docs/adr/0005-*.md`, `docs/adr/0006-*.md`, `docs/adr/0011-*.md`, `docs/adr/0017-*.md`, `docs/adr/0020-*.md`, `docs/adr/0021-*.md`, `docs/adr/0022-*.md`
  - Handoff: `/Users/provi/Development/_setup/bootstrap/.inbox/<date>-agentify-multi-provider-pickers-and-queryable-chat.md`
- **Test scenarios:** `rg` confirms zero stale `oneshot-*` imports and zero `chatgpt-*` imports in `run-store.mjs`/browser backends; full `npm test` + `scripts/e2e-mcp-local-state.mjs` + `adr_status.py` (0 Proposed, 0 warnings) + final Tart CI green on exact HEAD SHA; `~/.agentify-desktop/state.json` `startedAt` after final commit with `compatibility` observed-healthy; Plan 002 worktree `git status --short` verified clean before retirement.
- **Verification:** All 11 scope outcomes carry passing evidence in `ledger.jsonl` and `notes.md`.
- **Checkpoint:** `auto — npm test && node scripts/e2e-mcp-local-state.mjs && python3 /Users/provi/.gemini/config/skills/adr/scripts/adr_status.py .` + final Tart CI green.

---

## Scope Boundaries

### In Scope
- Unified `ProviderCore` (orchestration & 5-stage monotonic submission) + explicit-evidence `ProviderAdapter`s for ChatGPT, Gemini, and Kimi.
- Canonical account-scoped `ProviderLocation` & `ConversationIdentity` fixing `resolveSource` cross-account collision.
- Conditionally aware discoverable multi-axis pickers (`modelIntent`, `effort`, `surface`, `fast`, `agentify_provider_options`) with legacy `modeIntent` compatibility and per-axis `pickerVerification` provenance.
- `Transcript v2` separating immutable content from mutable `local-artifact-index.mjs` downloads, unified `TurnFileDescriptor` + `filesState` (`attachments[]` and `artifacts[]`, scoped `ca2_` keys), positive `privacy-projection.mjs`, generation-guarded `tail`/`full` capture with derived completeness, dual-cursor `transcript-query.mjs` with `maxResponseBytes` budget, and `agentify_query_transcript` on `core` + `library`.
- Structural decoupling absorbed from Plan 002 (`providers/chatgpt/*`, `http/*`, vendor-neutral `run-store.mjs` and browser backends) via mechanical-first migration (`U0 → … → U9b`).
- Live read-only checks, explicit live file-download mutation check, and consented bounded send probes on ChatGPT (`~/.agentify-desktop`) and Gemini (`~/.agentify-gemini`); deterministic contract/stub/conformance suites for Kimi (live only if a signed-in Kimi profile is provided).
- Bootstrap inbox handoff for `skills/shared/agentify/SKILL.md` after go-live.

### Explicit Non-Goals
- Adding Claude, Perplexity, Grok, or Google AI Studio adapters in this mission.
- Deep Research completion automation on Gemini or Kimi (refused fail-closed per ADR 0017 until final-report completion checks exist).
- Snapshot blob garbage collection / retention pruning (remains an ADR 0011/0022 revisit trigger).
- Exporting or caching temporary signed provider download URLs, tokens, or browser cookies outside the browser session (strictly prohibited by ADR 0006 & O4).

### Deferred to Follow-Up Work
- **`agentify_tab_close` busy-tab guard** (surfaced during 2026-12-16 Deep Research probe `d5efda11`): add a `BACKLOG.md` item to refuse closing a tab with an active run unless `force: true`.
- **`chatgpt-dot-ui.mjs` migration to `page-script.mjs`**: carried from Plan 002; record in `BACKLOG.md`.
- **Kimi live browser verification, remote download affordance proof & native message-ID probe**: record in `BACKLOG.md` gated on a signed-in Kimi profile.
- **Plan 002 split branch retirement (`refactor/split-controller-by-step`):** clean retirement recorded at `go-live` once the unified rebuild lands green on `main`.

---

## System-Wide Impact

- **Interaction graph:** `main.mjs` → `TabManager` → `ProviderCore` → `ProviderAdapter` → `BrowserBackend` (`electron` / `chrome-cdp`). `http/router.mjs` → `privacy-projection.mjs` → domain routes → `http/active-queries.mjs` / `http/query-run.mjs` / `TranscriptSyncService` / `TranscriptReadService` / `TailCaptureCache` / `LocalArtifactIndex`. `mcp-server.mjs` → HTTP loopback API.
- **Error propagation:** Adapter errors carry typed `.code` and `.data` (`availableOptions`, `failureStage`, `pageVisibility`) scrubbed by `privacy-projection.mjs`; `ProviderCore` stamps monotonic 5-stage `SubmissionAttempt` state (`run-failure.mjs`) before rethrowing; HTTP routes map codes deterministically to HTTP 400/404/409/501/502; MCP preserves structured error payloads.
- **State lifecycle risks:**
  - *Split persistent stores (`library-blob-store.mjs` + `transcript-store.mjs` + `local-artifact-index.mjs` + `TailCaptureCache` + `projects.json`):* Write order on `full` capture stays immutable blob write FIRST → conditional generation/lifetime-checked `transcript-store.mjs` `commitComplete` SECOND. Local downloads write ONLY to `local-artifact-index.mjs` (never mutating snapshot blobs). On mutation (`query`/`send`), `mutationGeneration += 1`, `mutationState = 'pending_send'`, and `TailCaptureCache` eviction happen synchronously BEFORE browser dispatch.
  - *Existing `~/.agentify-desktop/` and `~/.agentify-gemini/` state compatibility:* Existing v1 blobs verify unchanged before query projection; `projects.json`, `runs/*.json`, and `compatibility/chatgpt/state.json` survive restart cleanly; mixed v1/v2 restart & rollback are verified explicitly in `U2`.
- **API surface parity:** Both HTTP and stdio MCP expose identical multi-provider capabilities, unified `parsePickerRequest` parsing, dual cursors, `maxResponseBytes` budget, and `privacy-projection.mjs` enforcement.
- **Integration coverage:** Unit/conformance tests verify the real runtime stack (`HTTP → factory → TabManager → ProviderCore → adapters → fake BrowserPage`); real browser rendering, Electron/Chrome `Network.getResponseBody`, Gemini Base UI portals, page-2 backend pagination, and real browser downloads are verified live in `U9a` *before* `U9b` retires legacy files or accepts ADRs.
- **Unchanged invariants:** ADR 0002, 0004, 0007, 0008, 0009, 0010, 0012, 0013, 0014, 0015, 0016, 0018, 0019.

---

## Build Execution Contract

- **Closed decisions:** Revised ADRs `0020`, `0021`, `0022`; Program Obligations `O1`–`O10`; Contracts `C1`–`C8`; 12-step incremental migration order (`U0 → … → U9b`). Builders must not reopen provider scope (ChatGPT + Gemini + Kimi), orchestration vs provider-specific evidence separation, canonical scoped identity, `model` (vendor) vs `modelIntent` (provider model) separation, workspace `surface` vs tool separation, immutable content vs mutable local download index separation, or positive privacy projection.
- **Builder autonomy:** Internal helper decomposition inside `providers/<vendor>/` and `http/routes/`, exact test fixture layout, and private method names inside modules are builder-owned and recorded in commit messages.
- **Verify at contact:**
  1. *ChatGPT `/backend-api/conversations/<id>` backward pagination query parameter (page 2):* `probe-chatgpt-live.md` observed page 1 (`num_turns=10&include_has_versions=true`, `page_info.start_cursor`, `has_previous_page: true`), not page 2. Multi-page backend capture stays explicitly **unverified** until observed live in `U9a`; **safe fallback:** single-page backend `tail` capture still runs scroll-free while full virtualized DOM capture independently satisfies `full` reads whenever backward pagination is unconfirmed or rejected.
  2. *Gemini sent-turn user-attachment DOM selector on Base UI:* Live Gemini runs on disk had 0 attachments, so Base UI sent-turn attachment chip markup is unprobed. Verify during `U9a` live probes; **safe fallback:** keep `'guess'` strictly as selector provenance in `profile.json`, record turn-level `filesState: 'enumeration_unverified'` when DOM markup is unconfirmed, and tag Agentify-sent upload records honestly with `provenance: 'run-upload'` and `downloadStatus: 'unverified'` without claiming provider-side downloadability.
  3. *ChatGPT `thinking_effort` backend strings for 6.2 Sol `High` (level 2) and 6.3 Astra `Light` (level 3):* Keep `pickerVerification.effort.status = 'unverified'` until `U9a` live send probes observe their exact server strings, then add only observed mappings with probe evidence.
  4. *Superseded test assertions in `tests/oneshot-http.test.mjs`:* Confirm which tests explicitly assert `oneshot_location_unsupported` / `oneshot_send_unsupported` (superseded by ADR 0020). Land those test updates in their own clearly labeled commit citing ADR 0020—never mixed silently with unrelated code.
- **Stop conditions:**
  1. Any `U0` migration proof (`tests/migration-proofs.test.mjs`) or preserved ChatGPT/Gemini proof suite fails without an explicit ADR-cited behavior change.
  2. Any signed provider download URL, `token.txt`, Bearer header, or cookie passes `privacy-projection.mjs` into a snapshot blob, tail cache, run record, HTTP response, error payload, or test log.
  3. Tart CI fails on a pushed `main` commit and cannot be reproduced or resolved cleanly within the owning unit.
  4. Live Electron (`~/.agentify-desktop` or `~/.agentify-gemini`) reports non-zero `activeQueries`, `inflightQueries`, or `running` runs when a restart is attempted (wait for 3/3 idle ticks; never force-kill active user runs).
- **Authority boundaries & Direct-to-Main CI Sequencing (P1.7 resolution):**
  - `.github/workflows/ci.yml` triggers exclusively on `push: branches: [main]` and `workflow_dispatch` (no PR workflow exists in this solo direct-to-main repo). Therefore, verification follows a two-push release gate:
    1. **Candidate push (`U9a`):** After `U0`–`U9a` pass full local `npm test` + `e2e-mcp-local-state.mjs`, push the candidate to `main` (with ADRs 0020–0022 still `Proposed` and `oneshot-*` still on disk) and wait for Tart CI green on that exact candidate SHA. Run live read-only checks, explicit live file-download mutation check, and consented live send probes against that CI-green candidate.
    2. **Acceptance & retirement push (`U9b`):** After live verification passes (and any probe-driven code changes are re-verified), retire dead `oneshot-*` files, flip ADRs 0020–0022 to `Accepted`, push the final commit to `main`, confirm final Tart CI green on HEAD SHA, restart idle Electron (`go-live`), retire Plan 002's clean worktree, and deliver the bootstrap inbox handoff.
  - *Live provider sends, pushing to `main`, idle Electron restart, bootstrap inbox delivery* → pre-approved by owner (`decide-autonomy`, `"go go all approve"`) **strictly gated on `decide-designs` approval first**. Zero live sends occur during `U0`–`U8b`.
  - *Running Gemini daemon (`~/.agentify-gemini`) and Plan 002 worktree (`refactor/split-controller-by-step`)* → never disturb the running Gemini daemon during builds; retire the Plan 002 worktree only at `go-live` after confirming `git status --short` is clean.
- **Expected gate map:**
  - `U0`: Baseline `npm test` + `tests/migration-proofs.test.mjs` (all 12 planted-defect checks verified).
  - `U1`: `provider-location`, `conversation-identity`, `state`, `cross-account-isolation`, `chatgpt-location`, `transcript-sync` green.
  - `U2`: `transcript-v2`, `transcript-query`, `tail-capture-cache`, `privacy-projection`, `conversation-artifact-contract`, `transcript-rollback`, plus existing `transcript-contract`/`library-blob-store`/`transcript-store` green.
  - `U8a`: Full existing `tests/http-api.test.mjs` + `tests/oneshot-http.test.mjs` green with zero test edits.
  - `U3`: `provider-core`, `picker-contract`, `browser-backend-network-json`, `provider-core-tab-manager`, `migration-proofs` green.
  - `U4a`: Full `tests/chatgpt-controller.test.mjs` + `chatgpt-response-mode` + `chatgpt-dot*` + `chatgpt-compatibility*` + `migration-proofs` green running through `ProviderCore`.
  - `U4b`: `chatgpt-adapter-picker` + all `U4a` suites green.
  - `U5`: `chatgpt-backend-capture` (all 7 Codex edge fixtures + DOM cross-check + fallback) + `chatgpt-artifacts` + `migration-proofs` green.
  - `U6` & `U7`: Gemini adapter suites + Kimi adapter suites (incl. P1.4 wait-proof edge cases) + `tests/provider-conformance.test.mjs` + `migration-proofs` green.
  - `U8b`: `http-multi-provider`, `http-transcript-query`, `http-real-stack-integration`, `http-api`, `oneshot-http`, `provider-conformance`, `migration-proofs` green; zero `chatgpt-*` imports in `run-store.mjs` and browser backends.
  - `U9a`: Full `npm test`, `scripts/e2e-mcp-local-state.mjs`, candidate Tart CI green on exact SHA, live read-only + explicit file-download mutation + consented live sends verified.
  - `U9b`: Importer audit clean, dead `oneshot-*` deleted, ADRs 0020–0022 `Accepted`, `adr_status.py` (0 Proposed, 0 warnings), final `npm test` + Tart CI green on HEAD SHA, `go-live` + bootstrap handoff complete.
- **Human inventory (swept over all literal quantities and external gates):**
  - *Design approval (`decide-designs`)* — **Role:** consent + judgment — **Resolves:** go-ahead to begin `U0`–`U9b` and subsequently exercise pre-approved `decide-autonomy` grants — **Upfront resolution:** presented right after `review-architecture` (Codex review); **dependent actions held without it:** all code edits, commits, pushes, live probes, and go-live.
  - *Signed-in Kimi profile (`~/.agentify-kimi`)* — **Role:** content + assistance — **Resolves:** live browser verification of `KimiAdapter` beyond 2026-11-18 probe — **Upfront resolution:** already resolved by `decide-scope-and-plan002` (`"go go all approve"`): stand-in is `tests/kimi-adapter*.test.mjs` + `tests/provider-conformance.test.mjs`, leaving live Kimi DOM and remote download affordances `unverified — needs signed-in Kimi session`; **dependent actions held without it:** live Kimi probe only (does not block release).
  - *Literal quantities audit (calibration sweep):*
    - `TRANSCRIPT_PAGE_DEFAULT_LIMIT = 20`, `TRANSCRIPT_PAGE_MAX_LIMIT = 100`, `DEFAULT_LIBRARY_MAX_SNAPSHOT_BYTES = 32 MiB`, `MODE_READ_LIMIT = 3`, `MAX_CITATION_CHIPS = 40`, `sendEnableMs = 60_000`, `imageDownloadTimeoutMs = 120_000`: **derived from existing shipped contracts/probes**.
    - `defaultTailTurns = 10`: **provisional default** matching ChatGPT's observed first-page `?num_turns=10` size (2026-12-17); multi-page backend pagination remains unverified until live page-2 observation.
    - `around` default window (`beforeCount = 2, afterCount = 2`), `maxResponseBytes = 200_000` (default aggregate serialized response budget preserving ADR 0008), and `previewChars` opt-in (default full text when omitted; callers pass e.g. `200` for outlines): **reversible defaults** surfaced concisely at `decide-designs` (property protected: preventing oversized inline MCP responses when scanning long threads while returning full text on direct turn reads; changing these values alters only default constants in `transcript-query.mjs`, not architecture).

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| ChatGPT backward pagination (page 2) on `/backend-api/conversations/<id>` differs from cursor convention or fails in live browser | Multi-page backend capture is explicitly marked unverified until observed in `U9a`; single-page backend `tail` capture still runs scroll-free while full virtualized DOM capture (`ADR 0015`) independently satisfies `full` capture whenever backend assembly fails or lacks completeness proof. |
| `tests/chatgpt-controller.test.mjs` (12,869 lines, 512 `.includes(` mocks) breaks during extraction | `U0` locks non-substring behavioral migration proofs first; `U4a` installs the `ChatGPTController` compatibility wrapper BEFORE changing picker or capture behavior, proving parity immediately on `ProviderCore`. |
| `http-api.mjs` (6,117 lines) extraction introduces route or governor regressions | `U8a` extracts `http/router.mjs` and domain routes mechanically with zero behavior change and runs the full 10,666-line `tests/http-api.test.mjs` + `tests/oneshot-http.test.mjs` green before any controller swap. |
| Gemini Base UI (`20261216.11_p0`) shifts or serves A/B Angular UI on another account | `providers/gemini/profile.json` keeps Base UI selectors primary and Angular Material selectors as fallback branches, tested on both fixture sets in `U6`. |
| Cross-account collision or stale-capture race corrupts Transcript Library | `U1` enforces canonical scoped identity across `resolveSource` and all stores/keys; `U2`/`U8b` enforce monotonic `mutationGeneration`, `sourceLifetimeId`, and conditional publication guards. |
| Live Electron instance (`~/.agentify-desktop` or `~/.agentify-gemini`) has concurrent user/agent jobs during `U9a`/`go-live` | Always run 3-tick idle preflight (`/status?detail=1` + `/runs/list`) before any restart and run live checks on isolated owned tab keys closed afterwards. |
