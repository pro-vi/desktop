# Multi-Provider Live Verification: Pickers, Surfaces, Transcript v2, and `ca2_` Downloads

- **Date:** 2026-12-17
- **Commits:** candidate `a09fc96` (Tart CI green: run `50122473489`), live-contact fixes `0a0d1c8`, `1f12603`, `d64250f`, `8859457`, `32120ee`, `9c7a4cc`, `584e617`, `f6c5eef`, `c066461`
- **Surface:** Production Electron (`~/.agentify-desktop`, ChatGPT) and Chrome-CDP (`~/.agentify-gemini`, Gemini, port `9223`) via real public stdio MCP (`mcp-server.mjs --tool-profile full`). Zero secrets, cookies, signed URLs, or private chat text recorded.
- **Consent:** Phase 1 (read-only) sent zero prompts and downloaded zero files; Phase 2 downloaded explicit verified `ca2_` handles; Phase 3 bounded live sends ran on owned temporary tabs (closed afterwards) under owner approval.

---

## Phase 1 — Read-Only Live Verification (`verify-live-readonly`)

1. **Idle preflight & official browser E2E:**
   - Verified 3 consecutive idle ticks (`activeQueries: 0`, `inflightQueries: 0`, `running: 0`) on both `~/.agentify-desktop` and `~/.agentify-gemini` before every restart.
   - `node scripts/e2e-mcp-live-browser.mjs` passed (`result: "verified"`, `cleanup: "owned-tab-closed"`, `coldReady: true`, `warmReady: true`, `statusReadyCount: 2`, `pageReadCount: 2`).
2. **ChatGPT live read-only (`~/.agentify-desktop`, hidden tab `show: false`, closed afterwards):**
   - `agentify_provider_options`: discovered active state (`model: "Default"`, `effort: "Medium"`, `sliderIndex: 1`, `surface: "work"`, `rawLabel: "6.2 Sol Medium"`), all **6** Power slider steps (`0: Instant [chat]`, `1: Medium [6.2 Sol, work]`, `2: High [6.2 Sol, work]`, `3: Light [6.3 Astra, work, fast]`, `4: Medium [6.3 Astra, work, fast]`, `5: Pro [6.3 Astra, work, fast]`), all **5** View 2 primary models (`Default`, `GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`), all **10** `Older models` submenu items (`GPT-6.2 Astra`, `GPT-6.2 Sol Work`, `GPT-6.1 Sol`, `GPT-6 Astra`, `GPT-6 Sol`, `GPT-6`, `GPT-5.6 Sol`, `GPT-5.6`, `GPT-5.6 Terra`, `GPT-5.6 Luna`, sunset suffixes stripped), surfaces (`chat`, `work`), and `Deep research` tool.
   - `agentify_query_transcript`:
     - Long 182-turn thread (`6a94d8c0`): `tail: 4, refresh: "tail"` returned 4 newest turns from 10-turn live backend tail window (`sourceKind: "live-window"`, `hasEarlier: true`, `hasLater: false`, `nextCursorKind: "live-window"`); `roles: ["user"], limit: 5, previewChars: 60, refresh: "never"` returned ordinals `[0, 2, 4, 6, 8]` with `nextCursorKind: "snapshot"`; page 2 cursor returned ordinals `[10, 12, 14, 16, 18]` with `prevCursorKind: "snapshot"`; `before` ordinal 10 returned `[7, 8, 9]`; `around` ordinal 10 (`beforeCount: 2, afterCount: 2`) returned `[8, 9, 10, 11, 12]`.
     - 2-turn Work Pro + Thinking thread (`6b2364d8`): `refresh: "full"` returned all 4/4 turns (`sourceKind: "snapshot"`, `coverage: "complete"`); `turnId + includeReply: true` returned the 2-turn prompt/reply pair; `anchorTurnId + relation: "after"` returned the 3 subsequent turns.
     - Project-scoped image + upload thread (`6b238e8e`): `refresh: "full", includeFiles: true` returned 2/2 turns with user attachment `C05-before.webp` (`ca2_ec6d986c...`, `filesState: "observed"`) and assistant generated image `generated-image.png` (`ca2_4ca40e94...`, `filesState: "observed"`), zero signed URLs leaked.
3. **Gemini live read-only (`~/.agentify-gemini`, Chrome-CDP `show: true`, closed afterwards):**
   - `agentify_provider_options`: discovered all **4** Base UI models (`Auto`, `Everyday help / 4 Hydrogen`, `Deeper analysis / 4 Neon` [selected], `Code & complex work / 4 Carbon`), all **3** `Thinking level` options (`Low`, `Medium`, `High` [selected]), `Chat` surface, and tools (`Create images` supported, `Canvas` unsupported).
   - `agentify_query_transcript` on live image thread (`c7985600d4e301a2`): `tail`, `full`, `roles: ["user"]`, and `turnId + includeReply: true` all passed and exposed downloadable `ca2_` image handle `ca2_630a2a92...` (`gemini-image-1`).
4. **Live-contact bugs found & fixed with regression tests during Phase 1:**
   - `ProviderCore.detectChallenge` honored `promptVisible` alongside `composerVisible` (`0a0d1c8`).
   - `captureChatGptConversationV2` routed through `page.raw.captureNetworkJson` and mapped `dom.rawTurns` with `sanitizeBrowserText` on DOM fallback (`1f12603`, `d64250f`).
   - `backend-parser.mjs` preserved pre-linearized active-branch `/backend-api/conversations/<id>` pages (`parent_id: null` with `page_info.start_cursor`/`end_cursor` + `current_node`) instead of truncating to 1 node (`d64250f`).
   - `picker-v2.mjs` tolerated Radix's inner `<span aria-hidden="true">` thumb wrapper inside active `[role="menuitem"][aria-label="Power"]` while still rejecting View 2 `opacity: 0` / `inert` containers, and opened `Older models` cleanly on unfocused/hidden Electron windows via focus + `PointerEvent` + `ArrowRight` (`d64250f`, `8859457`).
   - `transcript-store.mjs` & `transcript-query-service.mjs` preserved `sourceLifetimeId` across first-time `null -> sourceId` auto-tracking, wrapped `beginAttempt` commits with `finishIncomplete` cleanup, mapped empty captures to `409 transcript_capture_incomplete`, and compared document URLs via canonical conversation identity (`sameConversationDocumentUrl`) across project/standalone ChatGPT redirects (`d64250f`).

---

## Phase 2 — Live `ca2_` Artifact Downloads (`verify-live-downloads`)

1. **Gemini (`~/.agentify-gemini`, conversation `c7985600d4e301a2`):**
   - Pre-download snapshot hashes: `snapshotHash: 645170de...`, `contentHash: f4612fe9...`.
   - `agentify_download_conversation_artifacts` for `ca2_630a2a927903525f9a5c489f885b70202e6ea8f950f95ee8e6993f386d5a372b` returned `savedCount: 1`, saving `Gemini_Generated_Image.jpeg` (`2,144,660` bytes, valid JPEG header `ffd8ffe000104a46`, SHA-256 `c99ae512...`).
   - Post-download offline `agentify_query_transcript` (`refresh: "never"`) returned identical `snapshotHash` and `contentHash` (`hashUnchanged: true`) with `localDownload` joined onto turn 1's `artifacts[0]`.
2. **ChatGPT (`~/.agentify-desktop`, conversation `6b238e8e-c85c-83e8-9624-208ba49e74e4`, commit `8859457`):**
   - Pre-download snapshot hashes: `snapshotHash: b3d744d7...`, `contentHash: 79dfea9b...`.
   - `agentify_download_conversation_artifacts` downloaded **both** user attachment (`ca2_ec6d986c...` -> `C05-before.webp`, `48,238` bytes, valid RIFF/WEBP header `5249464666bc000057454250`) and assistant generated image (`ca2_4ca40e94...` -> `Volumetric beams over the dancefloor.png`, `1,661,517` bytes, valid PNG header `89504e470d0a1a0a`) strictly inside the authenticated browser context with zero signed URLs or tokens returned outside the renderer.
   - Post-download offline `agentify_query_transcript` (`refresh: "never"`) returned identical `snapshotHash` and `contentHash` (`hashUnchanged: true`) with `localDownload` joined onto both `turns[0].attachments[0]` and `turns[1].artifacts[0]`.

---

## Phase 3 — Bounded Live Send Probes (`verify-live-sends`)

All sends ran through real public stdio MCP (`mcp-server.mjs --tool-profile full`) on isolated owned temporary tabs closed afterwards.

1. **ChatGPT (`~/.agentify-desktop`, hidden tabs `show: false`):**
   - **View 2 named model + file attachment (`5240c397-b50a-4ee3-aa5d-10a4cbe88a65`, conv `6b243353`):** `modelIntent: "GPT-6.1 Terra"` + `agentify-live-probe-note.txt` -> `status: "success"`, `answer: "alpha-7291"`, `responseModeEvidence: { modelSlug: "gpt-6.1-terra-wm", thinkingEffort: "min" }`, `pickerVerification.model.status: "observed"`; `agentify_query_transcript` returned turn 0 user attachment `ca2_dfcdece4...`. (Also observed `gpt-6.1-terra-wm` High on run `717eda78`, conv `6b2434b0`: `thinkingEffort: "extended"`.)
   - **Chat surface + numeric `effort: 0` (`be19cd26-9d9d-4fe9-ba5b-221204e9f2e4`, conv `6b243561`):** Auto-switched back from sticky `GPT-6.1 Terra` to `Default` + step 0 (`Instant`) -> `status: "success"`, `answer: "INSTANT_OK"`, `modeUsed: "instant"`, `modeVerification: "observed"`, `modelSlug: "gpt-6-2"`, all 3 `pickerVerification` axes `observed` (`model: gpt-6-2`, `effort: Instant`, `surface: chat`).
   - **Work surface + `6.2 Sol High` step 2 (`a5f320c7-98c9-411a-b24b-9e7f8f5cdf5b`, conv `6b24356e`):** `effort: 2` -> `status: "success"`, `answer: "SOL_HIGH_OK"`, `responseModeEvidence: { modelSlug: "gpt-6-2-thinking-wm", thinkingEffort: "extended" }` (directly observing High = `"extended"`).
   - **Work thread follow-up + `6.3 Astra Light` step 3 + explicit `fast: false` (`1d534c0e-d601-4eff-9419-ac31695638d7`, conv `6b24356e`):** `effort: 3, fast: false` -> `status: "success"`, `answer: "ASTRA_LIGHT_OK"`, `responseModeEvidence: { modelSlug: "gpt-6.3-astra-wm", thinkingEffort: "min" }` (directly observing Light = `"min"`), `pickerVerification: { model: observed, surface: observed, fast: composer_confirmed (false) }`; subsequent `agentify_query_transcript` (`refresh: "full"`) returned all 4/4 turns (`coverage: "complete"`, `SOL_HIGH_OK` + `ASTRA_LIGHT_OK`); `compatibility.capabilities["mode-model"]` returned `ok / postcondition-satisfied`.
2. **Gemini (`~/.agentify-gemini`, Chrome-CDP `show: true`):**
   - **Base UI model + Thinking level (`7dd3c22a-7774-4ea0-a66d-a54ac2f59342`, conv `50e1c47933b6acfb`):** `modelIntent: "Everyday help"`, `effort: "Low"` -> `status: "success"`, `answer: "GEMINI_TURN1_OK"`, `pickerVerification: { model: composer_confirmed ("Everyday help"), effort: composer_confirmed ("Low"), source: "mode-picker-menu-after-answer" }`.
   - **Follow-up with file attachment (`c73f881c-5c6b-470f-9577-d2341d3f480e`, conv `50e1c47933b6acfb`):** `attachments: [agentify-live-probe-note.txt]` -> `status: "success"`, `answer: "alpha-7291"`.
   - **4-turn `agentify_query_transcript` (`refresh: "full", includeFiles: true`):** `totalTurns: 4`, `coverage: "complete"`, turn 0 `filesState: "verified_empty"`, turn 2 `filesState: "observed"` with user attachment `agentify-live-probe-note.txt` (`ca2_ae3902c0...`, `assetFingerprint: "ed39f0fe..."`, `provenance: "dom"`).
3. **Live-contact bugs found & fixed with regression tests during Phase 3:**
   - `http/routes/query.mjs` opted out of legacy `'extended-pro'` default when explicit picker axes (`effort`, `surface`, `fast`, or non-legacy `modelIntent`) are passed (`32120ee`).
   - `picker-v2.mjs` detected sticky non-Default View 2 models (e.g. `GPT-6.1 Terra` 3-step Work slider), auto-returned to `Default` when targeting Chat/6-step Power/Fast, reopened popover after `Fast` checkbox toggle, added bounded trigger hydration wait on cold thread entry, and verified live-observed `-wm` `thinkingEffort` values `"extended"` (High) and `"min"` (Light) (`9c7a4cc`, `584e617`, `f6c5eef`).
   - `page-script.mjs` checked CSS-inherited `pointerEvents`/`visibility` on `node` itself in `isOccluded` (fixing floating thread composers nested in `pointer-events: none` wrappers) and read un-truncated filenames from `button[aria-label^="Remove "]` in `readAttachments` (`f6c5eef`).
   - `providers/gemini/profile.json` and `providers/gemini/capture.mjs` promoted live-observed `button[data-test-id="stop-button"]`, `input[type="file"][multiple]:not(.hidden-file-input)`, `[data-test-id="attachment-tile"]`, and `button[aria-label^="View file "]` to `"live-page"` (`c066461`).
