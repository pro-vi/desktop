# ADR 0022: Transcript v2, Per-Turn Files, Non-Full-Scroll Capture, and Queryable Chat-Log API

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** Agentify Desktop maintainer (`2026-12-17-agentify-models-and-queryable-chat` mission; revised after Codex `gpt-6.3-astra` review `01a2830a-2d4b-7af3-a21b-cef49d9dc091`)
- **Amends:** ADR 0006 (unifies per-turn input/output file descriptors inside `Transcript v2` while keeping browser-owned downloads, zero signed URLs, and separate local download state), ADR 0011 (extends pointer-first auto-tracked transcripts to multi-provider `Transcript v2` and structured querying)

## Context

Under ADR 0006 and ADR 0011, Agentify's transcript stack was ChatGPT-only, text-only (`schemaVersion: 1`), required full top-to-bottom DOM scrolling on every capture, and exposed only forward pagination from turn `0` (`agentify_get_transcript`, excluded from the default `core` MCP profile).

Live probes (2026-12-16/17) established that:

- ChatGPT's `/backend-api/conversations/<id>?num_turns=10&include_has_versions=true` is tail-first paginated (`page_info.has_previous_page`, `start_cursor`, `end_cursor`), exposes user `metadata.attachments[]` and tool `image_asset_pointer` outputs linked by `turn_exchange_id` and `parent_id`, and includes internal `thoughts`/`code`/`execution_output`/`reasoning_recap` entries that must never leak into visible turns. Backward page-2 fetch semantics were not yet observed live.
- Gemini Base UI (`20261216.11_p0`) uses opaque persisted GraphQL hashes (`GEMINI_WEB_GRAPHQL`) and exposes stable 16-hex exchange wrapper IDs (`div[id="<16-hex>"]`) around `section[data-test-id="user-query"]` and `section[data-test-id="model-response"][data-turn-status="settled"]`, making DOM capture primary.
- Kimi stays DOM-first (`div.segment.segment-user`, `div.segment.segment-assistant`, `div.file-card-container`) with capture-local turn IDs until native message IDs are observed.

## Decision

Introduce **`Transcript v2`** (separating immutable conversation content from mutable local download registrations and observation metadata), a **generation-guarded two-tier (`tail` / `full`) capture contract**, a **positive browser-to-app privacy boundary**, and a **pure multi-provider query engine** with dual cursor semantics (`snapshot` vs `live-window`) and aggregate response byte budgets.

### 1. `Transcript v2` schema, unified `TurnFileDescriptor`, and v1 coexistence

- **Backward-readable with v1:** Existing `schemaVersion: 1` / `normalizationVersion: 1` blobs verify against their original bytes and hashes unchanged, and project into the query model only *after* v1 verification succeeds.
- **Immutable conversation content vs mutable local state:**
  - `schemaVersion: 2` (`normalizationVersion: 2`) turns carry immutable provider-observed content: `turnId`, `ordinal` (`0..N-1` on complete snapshots; `null` with `windowOrdinal` on partial tail windows so partial indices never masquerade as conversation-wide ordinals), `identity` (`provider` or `capture-local`), `exchangeId`, `parentTurnId`, `role`, `rawRole`, `createdAt`, `text`, `modelMeta`, `filesState` (`'verified_empty' | 'observed' | 'partial_unavailable' | 'enumeration_unverified'`), `attachments[]`, and `artifacts[]`.
  - **Shared `TurnFileDescriptor` for both `attachments[]` and `artifacts[]`:**
    `{ fileKey, ownership: 'user-attachment' | 'assistant-artifact', kind: 'file' | 'image', name, mime, bytes, width, height, providerAssetId, occurrenceWithinMessage, assetFingerprint, provenance: 'backend' | 'dom' | 'run-upload', downloadStatus: 'downloadable' | 'unavailable_on_provider' | 'unverified' }`.
    - `fileKey` (`ca2_<sha256(JSON.stringify([2, provider, profileScopeId, providerConversationId, turnId, ownership, kind, occurrenceWithinMessage, assetFingerprint]))>`) includes the **full scoped identity** and immutable `assetFingerprint`, preventing cross-account/cross-origin collisions and enabling exact `conversation_changed` detection before download! Legacy `ca1_` keys remain accepted for ChatGPT v1 compatibility.
  - **Mutable local downloads & capture observations kept OUTSIDE `contentHash`:** Local downloaded file registrations (`fileKey → { localArtifactId, path, savedAt }`) live in a separate local artifact index joined at read/query time—never inside immutable snapshot turns—so downloading a file never changes `contentHash` or `snapshotHash` or invalidates cursors. Capture-observation metadata (`captureSource`, `sources`, `toolUse`, `filesState`) lives in snapshot observation metadata outside `contentHash`.
- **Positive privacy boundary (`privacy-projection.mjs`):**
  - Instead of checking a field-specific denylist, a single positive typed projection strips/rejects temporary signed URLs (`oaiusercontent`, `googleusercontent` download URLs, `sig=`, `X-Amz-Signature`, `Bearer `, cookies) and unknown internal content types at the browser-to-application boundary—enforced uniformly before caching, hashing, logging, error recording, persistence, and MCP responses. Legitimate visible text mentioning `"thoughts"` or containing Markdown code blocks stays intact.
- **ChatGPT 6-stage active-branch backend projection:**
  1. Verify `conversation_id`, scoped account/project, and active branch (`current_node` chain for `mapping`, or verified `parent_id` linear chain for `messages[]`; fail closed to DOM fallback if ambiguous branching exists).
  2. Establish ordered continuity across all captured pages before resolving exchanges or synthesizing turns (preventing cross-page duplicate synthesis).
  3. Select only positively recognized user-visible roles/content types (`user` text/multimodal; `assistant` visible text/multimodal excluding `thoughts`, `reasoning_recap`, `is_thinking_preamble_message`, `is_visually_hidden_from_conversation`, raw `code`/`execution_output`, and any unknown internal content type).
  4. Resolve regenerated replies, tool-output ownership (`image_asset_pointer`, sandbox files), and duplicate upload entries (`metadata.attachments[]` vs `multimodal_text` part) strictly within the **active parent chain**, never by bare `turn_exchange_id` across abandoned regenerations.
  5. Synthesize an asset-only assistant turn only after complete exchange assembly when the active branch owns output assets and has zero visible assistant text.
  6. Reconcile DOM file cards against verified `providerMessageId`; fall back cleanly to full DOM capture whenever ownership is ambiguous.
- **Historical-turn non-expansion (Gemini & Kimi):** Multi-turn sync reads historical turns passively without clicking `40 × N` citation chips or expanding old tool panels (`sources.state: 'partial'`, `toolUse.state: 'unread'`, `reason: 'historical_turn_not_expanded'`).

### 2. Generation-guarded two-tier capture (`tail` vs `full`)

- **Derived completeness (never inferred from one flag):** `window.complete` is derived strictly from `{ topBoundaryVerified, bottomBoundaryVerified, branchVerified, continuityVerified, byteBudgetExceeded: false, paginationMetadataValid }`. Single-page ChatGPT backend `tail` capture (`?num_turns=10&include_has_versions=true`) eliminates scrolling for tail reads; multi-page backend walking stays explicitly unverified until a live page-2 response is observed and replayed, with full virtualized DOM capture independently satisfying full reads.
- **Mutation generation & source lifetime guards (eliminating stale-publish and post-forget races):**
  - Each scoped conversation maintains a monotonic `mutationGeneration`, a `mutationState` (`idle | pending_send | submission_uncertain`), and each tracked source carries a `sourceLifetimeId` destroyed on `forget`.
  - Before any `send`/`query`, `mutationGeneration` increments synchronously, `mutationState` becomes `pending_send`, and `TailCaptureCache` evicts synchronously.
  - Every capture records `{ startGeneration, sourceLifetimeId, expectedIdentity, expectedDocumentUrl }` at capture **start**. Both `transcript-store.mjs` `commitComplete` and `TailCaptureCache.set` conditionally refuse any result whose `startGeneration`, `sourceLifetimeId`, or document no longer matches, or whose `window.complete === false` (for durable store commits).
  - Read coalescing merges only coverage-compatible concurrent requests (a `tail` capture never satisfies a concurrent `full` request). Detached post-query full sync yields tab priority to interactive queries/tail reads.
  - `refresh: 'auto'` explicitly guarantees **locally observed freshness** (fresh relative to mutations initiated by this Agentify instance); callers wanting guaranteed live re-read after out-of-band browser edits pass `refresh: 'tail'` (bypasses cache, never triggers full scroll) or `refresh: 'full'`.

### 3. Pure query engine (`transcript-query.mjs`), dual cursors, and MCP surface

- **Supported query modes:**
  1. Forward & reverse/tail pagination (`direction: 'forward' | 'backward'`, `tail: N`, `order: 'chronological' | 'reverse'` defaulting to `'chronological'`).
  2. Role filtering (`roles[]`) + optional compact `previewChars` outline (note: `tail` + `roles` requires complete history and escalates to `full` under `refresh: 'auto'`).
  3. Direct turn & reply lookup (`turnId` + `includeReply: true`, pairing by `exchangeId` when present or ordered subsequent assistant turns).
  4. Anchor window slicing (`anchorTurnId` + `relation: 'before' | 'after' | 'around'`; `around` defaults to `beforeCount: 2, afterCount: 2`, mutually exclusive with `limit`).
  5. Per-turn `attachments[]` + `artifacts[]` included by default (`includeFiles: true`), joined with local download status.
- **Dual continuation cursors & aggregate byte budget (preserving ADR 0008):**
  - **`kind: 'snapshot'` cursor** for immutable committed snapshots (`identityKey`, `snapshotHash`, `anchorTurnId`, `direction`, `filterHash`).
  - **`kind: 'live-window'` cursor** for ephemeral partial tail windows (`identityKey`, `captureGeneration`, `windowId`, `anchorTurnId`, `direction`, `filterHash`), exposing `hasEarlier`, `hasLater`, `coverage: 'complete' | 'tail-only' | 'pending_mutation'`, and returning `transcript_window_exhausted_full_required` when paging past the cached window instead of pretending the chat ended!
  - Every query response enforces an aggregate serialized byte budget (`maxResponseBytes`, default `200_000`), returning explicit truncation/continuation cursors even when `limit` is high.
- **MCP surface & clear tool-selection rule (`core` grows from 14 → 16):**
  - `agentify_query_transcript` (`core` + `library`, `POST /transcripts/query`): general multi-provider log reader & query tool (tail, roles, turn+reply, before/after/around, per-turn files).
  - `agentify_get_transcript` (`library`): existing Library-compatible snapshot pager, extended to multi-provider identities.
  - `agentify_read_conversation` (`core`): deliberate live capture + local rendered file export across ChatGPT, Gemini, Kimi.
  - `agentify_provider_options` (`core`, `POST /provider-options`): read-only live picker discovery.
  - `agentify_download_conversation_artifacts` (`core`, `POST /conversation-artifacts/download`): explicit browser-owned download mutation revalidating scoped identity and `assetFingerprint` before download (`conversation_changed` on mismatch).

## Rationale

- Separating immutable content from local download registrations prevents downloads from mutating snapshot hashes.
- Generation-guarded conditional publication eliminates late-capture overwrite and post-forget resurrection races.
- Positive browser-to-app projection enforces the zero-signed-URL and no-CoT-leak invariants across every surface (snapshots, cache, logs, errors, MCP), not just attachment fields.
- Dual cursors (`snapshot` vs `live-window`) and explicit `filesState` ensure partial observations are never mistaken for complete history or verified absence of files.

## Consequences

Positive:

- Callers on `core` or `library` profiles query ChatGPT, Gemini, and Kimi conversations by tail, role, turn+reply, or anchor with per-turn file descriptors and bounded response bytes.
- Existing v1 snapshots, `ca1_` keys, and `agentify_get_transcript` callers continue working cleanly.
- Fast single-page backend tail reads eliminate full-scroll waits on long ChatGPT threads without compromising Library snapshot completeness.

Negative:

- Adds `mutationGeneration` / `sourceLifetimeId` state tracking and a separate local artifact index alongside `transcript-store.mjs`.
- Multi-page ChatGPT backend pagination stays explicitly unverified until a live page-2 backward response is observed (full virtualized DOM capture independently satisfies complete reads); Gemini's sent-turn attachment selector (`button[aria-label^="View file "]`) was live-observed and promoted on 2026-12-17.

## Revisit Triggers

- Live observation of ChatGPT page-2 backward pagination settles (or refutes) multi-page backend walking.
- Gemini or Kimi exposes a stable conversation JSON endpoint removing DOM-first full-scroll overhead.
- Multi-provider snapshot growth warrants a blob retention/GC policy (carrying forward ADR 0011's trigger).

## References

- `transcript-contract.mjs`, `transcript-query.mjs`, `transcript-query-service.mjs`, `tail-capture-cache.mjs`, `privacy-projection.mjs`, `local-artifact-index.mjs`
- `transcript-read.mjs`, `transcript-store.mjs`, `transcript-sync.mjs`, `library-blob-store.mjs`, `conversation-artifact-contract.mjs`, `mcp-server.mjs`, `mcp-tool-profile.mjs`
- Amended ADRs: `docs/adr/0006-separate-conversation-artifacts-from-transcripts.md`, `docs/adr/0011-transcript-by-default-pointer-first.md`
- Related ADRs: ADR 0003, ADR 0008, ADR 0015, ADR 0020, ADR 0021
- Live evidence: `docs/probes/2026-12-17-multi-provider-live-verification.md`
