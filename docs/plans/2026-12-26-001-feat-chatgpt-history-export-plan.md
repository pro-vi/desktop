---
title: Export saved ChatGPT history offline
objective: Preserve every eligible local conversation record and show which parts of the history remain unverified in one low-token request.
type: feat
status: completed
builder: cold
date: 2026-12-26
origin: conversation
---

# Export saved ChatGPT history offline

## Objective & Closed Decisions

One invocation should leave a readable, portable archive on disk. A chat with only a saved answer should be recoverable and visibly incomplete. A chat absent from every available source cannot be enumerated.

| Requirement | Observable outcome | Owner |
|---|---|---|
| R1 | A shell-capable agent can export a profile in one call. Only a compact result enters context. Measure the saving against current retrieval. | U5 |
| R2 | Export causes zero site activity, including on cold start, refusal, interruption and retry. No warning suppression. | U1, U5 |
| R3 | Preserve full eligible snapshots, requests, verified answers, original imported conversation records and registered local files. Prove their bytes independently. | U1, U2, U3, U4 |
| R4 | Reconcile known identities, expose missing evidence, distinguish local copies from account coverage, and incorporate a later provider export. | U1, U2, U3, U4, U5 |
| R5 | Preserve scope, forgetting, original files and prior archives across concurrent use, failures and restart. | U1, U2, U3, U4, U5 |

**Constraint on full history.** [OpenAI’s individual terms](https://openai.com/policies/terms-of-use/) effective January 1, 2026 prohibit automated extraction and bypassing protective measures. That rules out automated collection through ChatGPT. The [provider’s export instructions](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) checked December 26, 2026 describe a ZIP that includes other account data. Preserve the original separately. Its arrival and contents remain unknown.

**Source baseline at `a58ba8b`.** ChatGPT listing is disabled in `providers/descriptors.mjs:20` and the listing route serves Gemini in `http/routes/conversations.mjs:340–389`. Saved search chooses among available projections (`saved-transcript-search.mjs:32–64`). It cannot inventory all historical versions. The existing, separately invoked ZIP picker requires an explicit scope and a one-use grant (`README.md:775–791`). Export reads records that import has already committed.

**Impact.** High for source selection and file reads because one incorrect join can disclose private data. High for publication because two processes can write simultaneously and an archive can outlive the app. Medium for the CLI result because scripts consume it. Low for help text because the existing launcher owns it.

## Architecture Decision

Add `agentify-desktop export-history [--profile-scope-id ID]` to the existing Node launcher. The checkout invocation is `node bin/agentify-desktop.mjs export-history`. Use one foreground process with read-only store access, a private output directory and one JSON result. No daemon, new dependencies, site session, MCP tool, worker, polling or feature flag.

| Alternative | Deciding constraint | Cost of the decision |
|---|---|---|
| Repeat existing MCP reads | `mcp-lib.mjs:191–254` can launch Desktop. Startup creates a provider tab in `main.mjs:344–411`. Paging also sends text to the model. | The exporter needs read-only entry points in storage owners. |
| New local-only MCP handler | A shared handler needs separate caller-root resolution, shutdown propagation and large-job isolation. A new advertised schema also costs context in unrelated sessions. | Clients with only MCP access cannot run this command. |
| Copy the state folder | It mixes accounts, app state, forgotten data and unrelated files. | Source-specific verification takes additional local I/O. |

**Executed design probes.** At `a58ba8b` on Node 24.14.0, with a synthetic home, writes and child processes denied and network calls trapped, importing ten storage and decoding modules resolved a relative state override correctly. The existing launcher rejected `export-history` with exit 2 and no trapped calls. This establishes an unused command and import viability. A separate in-memory MCP SDK 1.32.3 probe using a substitute handler reached all three relevant profiles without connecting. The handler lacked a state directory and its signal stayed live on shared-server stop (`mcp-tool-server.mjs:60–93`). Neither probe exercised a finished exporter. U5 repeats the isolation test through the real command.

**Approval criteria.** Accept shell access as the entry point, the source limits in C2 and the separate account-coverage limitation in C4. Require the offline, integrity and cost evidence in C5 before claiming success.

## Concept & Naming Ledger

| Meaning | Existing term → chosen term | Owner and authority | Consumers and sibling disposition |
|---|---|---|---|
| Exact chat | Reuse `ConversationIdentity`, `profileScopeId` | `conversation-identity.mjs:33–99` parses and formats keys | Every join and manifest grouping. URLs only supply identity evidence. |
| Saved original | Reuse `snapshotHash`, `contentHash`, `rawRecord`, `completionReceipt`, `fileKey` | Respective blob, run and artifact contracts | Export cites those references. It leaves their meaning and native stores intact. |
| Portable copy | New `export-history` and `history-export.mjs` | One CLI operation owns selection and publication | Shell users and coding agents. Existing import and per-chat reads stay independent. |
| Evidence for a copy | New `history-export-contract.mjs` owns the manifest, member and outcome schemas | Strict Zod parsers and derived counts, C2–C4 | Writer, reopened copy verifier and CLI. Reuse `verifiedAnswers` for the count of verified runs. |

## Surface Direction

Operate from a shell, then read the directory offline. Preserve the familiar transcript roles and source order. Keep all untrusted text inert.

- **D1** — One line gives disposition, coverage and the absolute manifest path when available. A failure gives a fixed reason. No messages, titles, chat IDs, filenames from content or individual problems appear in the terminal.
- **D2** — Opening the manifest lets a reader locate each original, its plain-text rendering and any recorded gap using relative paths after moving the directory. A saved request or answer is visibly a fragment.
- **D3** — A partial copy and unknown account coverage remain visible even with a readable transcript. Repeating a successful command over unchanged inputs returns the same path.

## High-Level Technical Design

Directional flow. Bracketed work is proposed and unverified.

```text
existing launcher → [export-history mode] → [inventory for one local profile]
existing live state, runs, catalog and local downloads → [read-only source views] ↗
[inventory] → [verified originals and readable derivatives] → [private staging]
[recheck selection] → [publish and reopen manifest] → [one stdout result]
```

Extend `resolveMode(invokedName, argv)` and its dispatch in `bin/agentify-desktop.mjs:31–40,101–119`. Only this branch dynamically imports `history-export.mjs` and awaits its operation with the resolved root, parsed scope and cancellation signal. The launcher owns exit status. The existing GUI and MCP aliases keep their dispatch order. No module starts work on import.

**Placement.** Existing list and search projections collapse records. Node’s `fs`, `crypto` and platform directory rename supply file primitives. Direct dependency Zod supplies validation. The lockfile’s transitive build utilities supply no runtime authority. Keep cross-store selection out of `wait-run.mjs:41`, which starts Desktop, and out of individual stores. The contract module separates pure parsing used on both writes and reads from disk effects. Existing per-store tests cannot exercise a whole copy. Add a cross-store test and the CLI benchmark specified below. Use the existing fixture ZIP builder and Node test runner. The CLI benchmark needs its own script because `scripts/e2e-mcp-local-state.mjs` exercises a Desktop lifecycle. Keep CLI-only modules out of the Electron bundle as with the launcher (`tests/installer-files.test.mjs:20–22`).

## Program Obligations

- **O1** — Storage owners expose narrow, read-only records through the existing parsers. No second state decoder, startup recovery, cached projection, URL navigation or directory scan for orphan blobs. U1–U4.
- **O2** — The archive contract owns the closed vocabulary, validation, counting and serialization. Every variant has an exhaustive writer, verifier and counting test. Unknown variants fail before publication or reuse. U1–U4.
- **O3** — One CLI branch performs the entire operation. Existing tool lists, grants, provider routes, startup and package entry points retain their behavior. U5.

## Contracts

### C1. Invocation and privacy

Resolve `path.resolve(defaultStateDir(process.env))` once in the calling process (`state.mjs:24–26`). Default to ChatGPT `profile-main` as in saved search. Accept one optional scope via `parseProfileScopeId` with the ChatGPT provider. Reject duplicates, unknown options, empty values, URLs, input paths and destination overrides before opening files. Help performs no work. The default bin accepts this command as its first argument only. A profile names a local partition. The software cannot prove who is signed in.

Read only the C2 data sources. Never access a token file, settings, session, replay, raw log or browser profile. No sockets, HTTP, child launch, ZIP import, sync or download. The command never loads the GUI or MCP entry points. The separate picker can start Desktop and sits outside this offline guarantee.

Treat stored paths and content as untrusted. Validate the root and every descendant, reject symlinks, non-regular files, escapes and changed file identities. Bind reads and hashes to the same open handle. Check containment, identity and stat before and after reading. Preserve native private-library checks. Run and artifact parents have different creation modes (`artifact-store.mjs:35–52`). Never change source permissions. Refuse publication where private, same-filesystem output cannot be established.

Only allowlisted references, evidence, file metadata, coverage and counts enter the manifest. Validate text, JSON keys and decoded values throughout each object, including nested raw records beyond the default depth in `privacy-projection.mjs:115–145`. Apply the existing forbidden-secret rule to the original text and throughout the decoded tree. Reject ambiguous encodings. Withhold the entire affected member on refusal, decode failure or incomplete inspection. Binary attachments stay opaque, private and inert. No automatic opening, remote rendering, upload or text preview. The archive contains sensitive plaintext. Restrict directories to the owner and files to owner read/write (`0700` and `0600` on POSIX).

### C2. Inventory and composition

Resolve authority before reading payloads. Partition by provider, scope and exact conversation ID. Never join by key, title, date or similarity. The exporter reads a fresh persisted view. Unrelated providers, other scopes, archived runs, Dot messages and orphan blobs are outside the selection. A malformed record with unknown ownership contributes only an anonymous issue. An absent optional store with no persisted state contributes zero. If generation or reference evidence requires missing deletion or assignment data, stop. An unreadable selection index or inconsistent deletion state fails the operation.

| State and action | Selection by source owner | Private archive | CLI accounting |
|---|---|---|---|
| Enabled tracked source | Read latest and every retained successful attempt for this lifetime. An unfinished attempt cannot advance it. | Keep each distinct validated snapshot, preserving all references. Record unfinished work or missing latest. | Count the identity once. |
| Disabled or forgotten | Suppress associated content across joins. If tracked again, require a positive link to the new source lifetime. | Never follow recovery locations or reuse an old run or import on identity alone. | Anonymous excluded total only. |
| Successful query or research | Require matching owned locations from run and receipt. A missing request scope uses the existing `profile-main` convention, recorded as inferred. An invalid or conflicting scope never defaults. | Keep the safe authored prompt and digest-verified answer independently. Preserve completion warnings. A ready pin may add a snapshot after the source, hash, content and answer-turn checks. | Count verified answers by run. A run alone cannot establish a transcript. |
| Failed, pending, legacy-unverified or mismatched run | Withhold unverified output. Only an independently established scoped chat can receive a gap. | Never substitute a preview, replay prompt or changed response. | Count gaps separately from valid answers. |
| Confirmed import | Read each committed record by `(importId, recordIndex)` in its current assignment, including duplicates and catalog-only records. | Keep verified raw bytes and each matching imported snapshot independently. Retain branch evidence. A missing ID stays unassigned and withheld because exclusions cannot be checked. | Count raw records by occurrence, missing IDs separately. |
| Open, interrupted, read-only or reassigned import | Check actual committed rows, status, cursor and suspension together. Reassignment clears snapshots and resets the cursor while retaining raw rows (`conversation-catalog-store.mjs:1356–1378`). | Keep eligible committed data in its confirmed scope. Record unresolved import problems and incomplete progress. Never resume import here. | Surface incomplete coverage even when the committed prefix is readable. |
| File descriptors | Match scoped identity, turn provenance and `fileKey` to the local index. Require expected size and SHA-256 from the registration and consistency with known descriptor size. | Copy verified bytes once. Link all occurrences. Preserve stored enumeration evidence. A missing registration, digest or file stays a gap. | Count distinct scoped keys copied or missing. Absent enumeration stays unknown. |
| Old rendered Markdown or standalone media without a scoped reference | Reject as authority. The general index is capped and the capture can be partial (`artifact-store.mjs:109–143`, `http/routes/conversations.mjs:436–509`). | No inferred attachment or reconstructed transcript. State this source limitation in every manifest. | No credit toward coverage. |

**File evidence.** Keep the source label for each turn. Both `transcript-sync.mjs:187–199` and `library-blob-store.mjs:439–455` can derive `verified_empty` from empty arrays. Treat that label alone, a missing observation or an older snapshot as insufficient evidence to claim there were no files. Preserve `observed` as evidence for the listed descriptors only. Explicit `partial_unavailable` or `enumeration_unverified` contributes an incomplete-enumeration issue. The CLI reports `attachmentCoverage` as `unknown` even when every listed file was copied.

**Member authority.** A manifest contains the scope, ordered source references, per-identity groups, checked members, issues, counts and source limitations. Keep only copied data and references readable offline. No member can authorize a later source read. Each reference has one discriminator and a typed locator. `tracked` uses the source and optional attempt ID, `run` the run ID and revision, `import` the import ID and index, `asset` the snapshot, turn and file key. Preserve relationships even when bytes deduplicate. Each requested part has either a file reference with type, digest, relative path and byte count, or one reason from `missing`, `invalid`, `changed`, `withheld`, `unassigned`, `incomplete`, `unsupported`. Record policy exclusions only in aggregate. Do not retain paths to the source machine.

**Originals and derivatives.** Check each snapshot’s parsed identity, origin, schema, logical hashes and canonical bytes (`library-blob-store.mjs:683–709`). Derive blob locations through the store even for run pins. The logical snapshot hash excludes its own field. Compute a separate digest over actual file bytes. Store original JSON and uncapped UTF-8 text from `renderTranscript` (`transcript-contract.mjs:473–494`), preserving speaker order and line breaks. Raw import bytes must resolve to the assigned conversation through the reader’s decoder. Preserve alternate branches in the raw member. Never stitch versions together. Record the source of each version and any incompleteness in its observation. A prior saved window, a chosen branch and an entire account are three different claims.

### C3. Publication, interruption and recovery

Build a stable inventory in source-key order using UTF-8 byte comparison, numeric record indices and original turn order. Retain metadata and digests in memory. Process one payload at a time and stream large files. Encode the strict manifest deterministically using sorted object keys as in `library-blob-store.mjs:128–134`. Include source observations, never the clock at export time. Store each payload as `members/<sha256>.<json|txt|bin>`. Identical payloads of the same type share storage within a copy. Never link output to mutable source files.

Use `<stateDir>/history-exports/<scopeDigest>/<manifestDigest>/manifest.json`. Both directory keys are SHA-256 over deterministic bytes, respectively the provider/scope tuple and the manifest excluding any self-reference. Write under an exclusive random sibling staging directory. Verify every staged member from disk, write and sync the manifest last, and verify exact directory membership. Recheck the selected source revisions, assignments, tombstones, run list, file evidence and payload hashes before publication. This final successful comparison defines the observation cutoff. It does not create a transaction with Desktop.

| State × action | Publisher | Reader and retry | Command |
|---|---|---|---|
| Stable new inventory | Atomically rename the verified nonempty tree on the same filesystem and sync the parent. | Reopen and verify the final tree, including manifest digest, member paths, bytes and counts. | Return its path only after verification. |
| Same digest exists or a concurrent writer wins | On collision, leave the existing tree untouched. | Require full equivalence before reuse. An existing damaged tree is never repaired in place. | Same path on match, `archive_invalid` on mismatch. |
| Inputs change before cutoff | Abandon this attempt, including on forget, reassignment or a changed answer. | A fresh invocation inventories again. Earlier archives remain independent copies. | `source_changed`, no automatic retry. |
| Cancel, full disk or private-write error | Abort before rename when observed. Clean only this attempt’s verified staging files. | After a crash ignore abandoned staging. A repeat rebuilds from sources. | Return a fixed failure if the process can still answer. |
| Loss during rename or before acknowledgement | A complete copy may already exist. Never roll it back by deletion. | Recompute and validate the destination on repeat. | No inferred success from process exit or a path alone. |

**Rollback for U1–U5.** Reverting code disables creation. Published directories and any private crash residue survive. Preserve them for owner-directed handling. Never erase, repair, migrate, rotate or prune prior copies as a side effect of retry or forgetting.

### C4. Result and coverage

The same parser validates the reopened manifest and derives the public projection. Emit one UTF-8 JSON object with `status`, `accountCoverage` and `attachmentCoverage`. Include counters for every outcome except `failed`. The summary has fixed fields and no per-chat arrays. `accountCoverage` always reads `unknown`. `knownChats = withSnapshot + fragmentsOnly + noText`. Count each eligible exact identity once, first by a verified snapshot, then by a safe run fragment, otherwise by absence of a usable transcript or fragment. `noText` can still have raw evidence. A snapshot proves the saved version only. Include `verifiedAnswers`, `rawRecords`, `missingIds`, `filesCopied`, `missingFiles`, `excluded` and `gaps`. The latter counts unique unresolved issues by source locator, part and reason, including one missing-transcript issue per eligible chat without a snapshot. Count repeated references to one missing file once. Aggregate anonymous occurrences separately within the total.

| Outcome | Condition and durable effect | Shell consumer |
|---|---|---|
| `saved` | A verified nonempty local selection with zero gaps. Account coverage remains unknown. | Exit 0 with counts and `manifestPath`. |
| `partial` | Any gap, including a wholly unreadable set of selected members, with a valid manifest of the evidence. | Exit 3 with counts and `manifestPath`. The verified partial directory remains usable. |
| `empty` | Valid root, zero eligible identities, members and gaps. No publication. | Exit 4 with counts only. |
| `failed` | Invalid invocation, unavailable root or authority, unsafe storage, source change, damaged destination, cancellation or I/O failure. | Exit 2 for `invalid_input`, otherwise 1. Emit only status, both coverage fields and one reason from `invalid_input`, `unavailable`, `unsafe_storage`, `source_changed`, `archive_invalid`, `cancelled` or `io` as applicable. |

Return `manifestPath` if and only if publication or reuse verified. Return `reason` if and only if `status` is `failed`. Failures override all counts. Never echo exception messages, raw arguments or partial paths to stderr. An externally killed process can leave no line. Test that an ordinary shell success chain runs only for a nonempty `saved` result.

### C5. Operational proof

Use wholly synthetic states, a fresh home and the real launcher. Have the parent harness start the CLI with child launches, provider traffic and reads outside the fixture and program roots denied before application code runs. Exercise each denial with a harmless canary against a local trap. Include an absent Desktop and a running local stand-in. Assert zero attempted connections, zero Electron launches, unchanged source bytes and permissions, and no private sentinel in stdout or stderr. A trap that misses its canary invalidates the run.

Compare against the current `agentify_list_transcripts` plus pinned `agentify_get_transcript` with `limit: 1, includePaths: true` per selected snapshot, resolving the returned files locally. Use real MCP dispatch and production transcript reads against the same controlled data, with only an isolated local transport. Include any required pagination and the work to produce an equivalent verified set of originals. A path sufficient for a whole snapshot incurs just one read call. Restrict the comparison to the common supported set. Report additional recovered fragments, imports and files separately.

Run a single short chat, multiple long chats crossing page limits, a many-chat fixture with short first turns, and a mixed import at the existing 20,000-record and 10,000-problem boundaries. Record calls, argument and result bytes, text-only and structured-response token counts separately, schema overhead, elapsed time, peak memory and disk bytes on cold and repeated use. Include the shell command and stdout for the new path. Use the same tokenizer for both sides (`o200k_base`, tiktoken 0.14.0 as in the recorded baseline), following `docs/token-cost-paths.md:145–156`. These are context estimates. Require lower total interaction tokens on the multi-chat comparison, one command and response growth limited to counter digits and path length. Report the single-chat result even if it loses. Reject a saving from omitted content, a failed baseline, unverified bytes, hidden extra calls or provider activity.

### Shared Scenarios

All use `tests/history-export.test.mjs` and independent fixture expectations created before the exporter runs. Repeat through the real CLI in U5. Compare source and exported buffers, an independently constructed ordered list of role, ID and text tuples, and the exact expected file tree. Include first and last turns, repeated text, Unicode, embedded newlines and content longer than an ordinary read page.

| Scenario | Input and action | Observable result | Owners |
|---|---|---|---|
| S1 | Export a single saved chat, then add a run, older imported branch and a downloaded attachment for that chat. | Each step keeps the original. One identity, all applicable locators, independent bytes, no time-based winner. | U1–U5 |
| S2 | Remove a snapshot, change an answer, damage a raw blob or swap a registered file, separately and together. | The correct part fails each time. Surviving independent members still verify. With only a valid answer the chat is fragment-only. | U1–U5 |
| S3 | Same ID across scopes, a disabled source, a forgotten source with old pins, and an unrelated valid chat. Re-track, archive a run or reassign an import between passes. | No revoked bytes or identifiers in the new copy. Mid-read changes prevent publication. A fresh run reflects the new selection. | U1–U5 |
| S4 | Race two identical writers, interrupt one before and after rename, then alter a destination member. | One verified destination before tampering. Retry refuses the changed tree. Another process’s staging survives. | U1, U5 |

## Implementation Units

### U1. Export tracked snapshots into a verifiable private directory

- **Goal** — Exercise a complete local copy from a stored live reference to a reopened manifest through a callable Node operation.
- **Requirements** — R2, R3, R4, R5. **Direction** — D1, D2, D3. **Dependencies** — None.
- **Files** — Create `history-export.mjs`, `history-export-contract.mjs` and `tests/history-export.test.mjs`. Modify `transcript-store.mjs`, `library-blob-store.mjs` and `private-filesystem.mjs`. Test `tests/history-export.test.mjs`, `tests/transcript-store.test.mjs` and `tests/library-blob-store.test.mjs`.
- **Approach & patterns** — Implement C1–C4 for tracked snapshots. Share parsing below `transcript-store.mjs:803–853`, avoiding its directory creation. Extend the canonical read at `library-blob-store.mjs:683–709`. Use `private-filesystem.mjs:90–132` for private staged files and check actual bytes even on an existing file.
- **Test scenarios** — S1–S4 for tracked data. Add a prior successful attempt beside a running sync, no latest, empty root, malformed authority, symlink, secret at depth 17, short write and simulated disk exhaustion.
- **Verification & proven through** — D1–D3 via the operation return value and a cold reopen by an independent filesystem reader. Compare a moved tree, stable repeated digest and unchanged private inputs. Plant a missing final turn in a fixture copy and require a content failure.
- **Verify at contact** — Check retained references against the actual persisted source lifetime. Withhold an unbound reference with a gap. If exclusive staging and atomic publication cannot be verified, fail before copying.
- **Runtime evidence** — Unverified. **Rollback** — C3. **Checkpoint** — auto — `node --test tests/history-export.test.mjs tests/transcript-store.test.mjs tests/library-blob-store.test.mjs` catches truncation and invalid reuse.

### U2. Recover saved requests and verified answers

- **Goal** — Recover useful text for a known chat with no surviving library snapshot.
- **Requirements** — R3, R4, R5. **Direction** — D1, D2, D3. **Dependencies** — U1.
- **Files** — Modify `run-store.mjs`, `http/saved-runs.mjs`, `history-export.mjs` and `history-export-contract.mjs`. Test `tests/history-export.test.mjs`, `tests/run-store.test.mjs` and `tests/http-api.test.mjs`.
- **Approach & patterns** — Share normalization, request safety and the receipt verifier at `run-store.mjs:248–278,341–369` and `http/saved-runs.mjs:91–111,165–187`. Return the exact verified buffer to the exporter. Preserve existing HTTP behavior. Account for malformed files instead of losing them in `run-store.mjs:469–492`.
- **Test scenarios** — S1–S3 for runs. Include a valid research report, implicit scope, a bad URL match, wrong receipt kind, invalid UTF-8, BOM, an unsafe authored prompt, an archived and an unverified run, and a pin with a forged path.
- **Verification & proven through** — D1–D3 via production run records and answered reads. Independent answer hashes, request bytes and distinct-ID counts agree. No preview or unrelated path enters the copy.
- **Verify at contact** — Compare pins with `http/run-transcripts.mjs:74–103` and `run-lifecycle.mjs:36–41`. Without a trustworthy current source and turn retain the independently verified answer and record the missing pin.
- **Runtime evidence** — Unverified. **Rollback** — C3. **Checkpoint** — auto — `node --test tests/history-export.test.mjs tests/run-store.test.mjs tests/http-api.test.mjs` catches substitutions and changed answer reads.

### U3. Reconcile committed provider records

- **Goal** — Add previously unknown identities and preserve original conversation records when an authorized import is available.
- **Requirements** — R3, R4, R5. **Direction** — D1, D2, D3. **Dependencies** — U1, U2 for overlap accounting.
- **Files** — Modify `conversation-catalog-store.mjs`, `chatgpt-export-reader.mjs`, `history-export.mjs` and `history-export-contract.mjs`. Test `tests/history-export.test.mjs`, `tests/chatgpt-export-reader.test.mjs`, `tests/conversation-catalog-store.test.mjs` and `tests/conversation-catalog-sync.test.mjs` using `tests/fixtures/zip-archive.mjs`.
- **Approach & patterns** — Share the stored-record parser in `conversation-catalog-store.mjs:187–222,246–312` and identity decoding in `chatgpt-export-reader.mjs:852–885`. Follow the pairing committed by `conversation-catalog-sync.mjs:306–355`. The latest projection at `conversation-catalog-store.mjs:598–645` can omit records.
- **Test scenarios** — S1–S3 with a real synthetic ZIP, both supported layouts, two imports for one ID, an ambiguous branch, missing ID, reassignment, partial import and secret-bearing nested metadata. Repeat after the existing import resumes.
- **Verification & proven through** — D1–D3 via the real ZIP reader, catalog service and private blob store. Compare every raw member with its original JSON slice, including whitespace, and each grouped identity with the fixture inventory. A new chat can precede every previous local date.
- **Verify at contact** — Check effective assignments and committed prefixes after restart. If authority cannot be established, stop on that index. Keep the original ZIP separate even after success.
- **Runtime evidence** — Unverified. **Rollback** — C3. **Checkpoint** — auto — `node --test tests/history-export.test.mjs tests/chatgpt-export-reader.test.mjs tests/conversation-catalog*.test.mjs` catches mixed imports and lost branches.

### U4. Include verifiable local attachments

- **Goal** — Preserve downloaded file bytes and expose the limits of attachment coverage.
- **Requirements** — R3, R4, R5. **Direction** — D1, D2, D3. **Dependencies** — U1–U3.
- **Files** — Modify `local-artifact-index.mjs`, `private-filesystem.mjs`, `history-export.mjs` and `history-export-contract.mjs`. Test `tests/history-export.test.mjs`, `tests/artifact-store.test.mjs` and `tests/conversation-artifact-contract.test.mjs`.
- **Approach & patterns** — Validate the full descriptor at `conversation-artifact-contract.mjs:214–278`. Match registrations from `http/routes/conversations.mjs:86–105` using the index parser at `local-artifact-index.mjs:26–72,145–166`. Check file evidence while streaming before sealing.
- **Test scenarios** — S1–S3 for files. Exercise repeated names, repeated references, conflicting identity, missing hash, large binary, changed bytes, partial enumeration, an empty older snapshot and a symlink outside the artifact root.
- **Verification & proven through** — D1–D3 via real registrations, streamed byte equality and unchanged input snapshot hashes. Check C2 file evidence with an empty array produced by the real sync normalizer and with explicit partial enumeration.
- **Verify at contact** — Check both registration size and digest availability on a real fixture write. If absent, record a gap. Never fetch replacements.
- **Runtime evidence** — Unverified. **Rollback** — C3. **Checkpoint** — auto — `node --test tests/history-export.test.mjs tests/artifact-store.test.mjs tests/conversation-artifact-contract.test.mjs` catches misattributed downloads.

### U5. Ship one offline command and measure it

- **Goal** — Expose the complete operation and establish what it saves on a like-for-like archive.
- **Requirements** — R1–R5. **Direction** — D1, D2, D3. **Dependencies** — U1–U4.
- **Files** — Create `scripts/e2e-history-export.mjs`. Modify `bin/agentify-desktop.mjs`, `README.md` and `docs/token-cost-paths.md`. Test `tests/history-export.test.mjs`, `tests/package-manifest.test.mjs`, `tests/installer-files.test.mjs` and `tests/mcp-tool-server.test.mjs`.
- **Approach & patterns** — Add strict mode dispatch and help per the integration sketch. Reuse the ZIP fixture approach in `scripts/e2e-mcp-catalog-import.mjs:107–144`. A separate measured journey avoids the Desktop startup in the ordinary MCP path. Use `mcp-tools.mjs:2007–2054` and `transcript-read.mjs:205–245,267–286` for the comparator.
- **Test scenarios** — S1–S4 through spawned CLI processes. Exercise absolute and relative roots, no home data, missing root, denied write, unknown flag, help, closed Desktop, running stand-in, termination and restart. Verify prior aliases through isolated stubs. Plant a forbidden launch in a scratch copy and prove the trap catches it.
- **Verification & proven through** — D1–D3 and C5 through both launcher spellings. Persist reproducible synthetic measurements, versions, failure counts and denominators in the cost document. Recheck existing tool-list fixtures without regenerating them.
- **Verify at contact** — Resolve the package bin in an isolated fixture. If missing from PATH, exercise the checkout launcher and the package’s declared symlink locally. No package download. Failure of the declared entry point blocks release.
- **Runtime evidence** — Unverified. **Rollback** — C3. **Checkpoint** — auto — `node scripts/e2e-history-export.mjs` followed on success by `npm test` catches provider contact, startup regressions, lost content and false savings.

## Scope Boundaries & Deferred Work

Exclude automated site discovery, warning evasion, file fetching, new import grants, search changes, background capture, scheduled backups, automatic cleanup and provider claims inferred from local counts. No new database, migration, HTTP route or UI. If a personal ZIP arrives, retain it intact, use the existing selected-file import under the intended scope and repeat the command. Compare against the original independently. An unsupported ZIP, unimported media or a missing record remains an explicit limit.

### Deferred to Follow-Up Work

**Scheduled defect — stop live capture on restrictions.** This section is the durable follow-up for the ChatGPT capture and readiness owners. A refusal must remain visible and stop further live work. At `a58ba8b` under Node 24.14.0 a synthetic 403 or 429 with visible turns reached the DOM fallback as complete and lost the HTTP status. A blocked prompt marked visible could clear the blocked state. See `providers/chatgpt/backend-parser.mjs:780–792`, `providers/chatgpt/capture.mjs:344–405`, `providers/chatgpt/entry.mjs:199–232` and `transcript-sync.mjs:262–286`. The isolated exercise establishes a failure path. Its frequency in live use is unknown.

**Harm — high.** The resulting snapshot can outlast the refusal. The readiness check runs on the ordinary path, although the combination of refusal and visible content was simulated. Changing readiness or capture affects other callers. Keep export isolated from both. Schedule the correction separately before extending live reads.

**Signal and priority.** Network capture reports `http_error` with a status (`network-json-capture.mjs:211–226`). There is no durable signal for the complete sequence because the snapshot drops the fallback reason. Escalate on the first production trace linking a refusal to a successful capture or cleared block. This plan already schedules the repair without requiring a production reproduction.

**Acceptance.** Preserve explicit refusal through capture, readiness, synchronization and the caller. Exercise 401, 403, 429, login, challenge and simultaneous visible content. Require no fallback success, further request or snapshot promotion. Include ordinary ready content and a benign unavailable backend as controls. Any export reaching that code blocks this release immediately.

| Open investigation | Evidence that settles it |
|---|---|
| o1 — Reply pagination | Before combining question and reply retrieval, compare page-spanning and clipped replies to the complete ordered fixture, including missing replies. |
| o2 — Semantic retrieval | Compare meaning-only queries against literal saved search on a fixed labelled corpus, reporting missed answers and incorrect matches at equal context cost. |
| o3 — Account coverage | When an authorized export arrives, compare every supplied identity, branch and file to the local manifest independently. Report source-only and local-only sets. The provider’s own omissions remain unknown. |
| o4 — Oldest history | Compare the earliest identifiable delivered chats and their first turns with the archive. Record any earlier known missing chats. Leave discovery unresolved if the delivered data cannot establish the boundary. |

## Risks, Disconfirming Evidence & System-Wide Impact

| Risk or conflict | Consequence and falsifier |
|---|---|
| **Blocking conflict for a complete account copy** — absent provider records | No local command can establish the account total. Any unqualified completeness label fails R4. A verified local release can proceed independently. |
| A profile name may have been reused across accounts | Show inferred scope in the private manifest. Conflicting identity evidence withholds the record. No login check can resolve historic reuse offline. |
| A historical snapshot may omit turns, branches or files | Preserve source evidence and expose discrepancies with independent originals. One missing first or last turn relative to a selected source fails R3. |
| Separate processes can change files | C3 defines a checked observation, with no lock on Desktop. A post-cutoff change belongs to the next export. A visible pre-cutoff change that still publishes fails R5. |
| Large copies and retained archives consume disk | A crash can leave private staging data. Recovery uses another local pass. A write that damages an earlier archive, alters source permissions or reports a partial write as saved blocks release. |
| Existing applications read these stores | Startup recovery, HTTP answer verification, MCP lists, imports, search and forgetting keep their existing tests. A changed fixture outside the new feature requires investigation. |

## Decisions the Spec Did Not Cover

Defaulted, no human present. These choices describe the proposed feature.

| Choice | Reason | Rejected alternative |
|---|---|---|
| One foreground CLI operation | Fits the existing launcher with no ongoing tool-list cost | Permanent shared-server command |
| Plain directory and a manifest per distinct inventory | Direct reading, independent validation and safe repeat | One overwritten ZIP |
| Preserve all eligible versions | A newer branch may omit earlier content | Pick a single latest result |
| Report policy exclusions separately | Prevent implicit restoration or scope mixing | Sweep everything that still exists on disk |

## Build Execution Contract

**Closed decisions** — Architecture Decision, C1, C2, C3, C4, C5, O1, O2, O3, D1, D2, D3.

**Builder autonomy** — Continue with internal function placement, bounded stream buffers and additional adversarial fixtures. Record deviations. Keep the selection rules, one-call interface, plaintext disclosure, public result and test criteria fixed.

**Verify at contact** — Recheck cited parser behavior and launcher dispatch on the build revision. Repeat the design probe through the actual command before exposing the command. If store loading writes anything, split the pure parse below startup before using it. If a shape is unsupported, retain independently valid evidence and report the gap. Missing scope authority, unstable isolation or inability to verify publication stops the affected operation. No probe becomes a recurring user prerequisite.

**Authority and stop conditions** — Establish temporary roots, synthetic records, offline traps and permitted test destinations before any fixture runs. Never use real credentials, personal text, live provider calls, active Desktop state or a real ZIP in automated verification. Never change a running session. A containment failure stops that test before effects. A failing C5 comparison blocks the efficiency claim and release. Keep all prior gates green. For authorized publication apply `CLAUDE.md:88–106` to the exact tested revision. Pending or missing CI leaves it unverified.

| Unit | Expected green | Permitted temporary failure | Clears when |
|---|---|---|---|
| U1 | Tracked export and private publication | None | S1–S4 pass for tracked sources |
| U2 | Run recovery and unchanged HTTP reads | None | S1–S3 pass for runs |
| U3 | ZIP reconciliation and existing import checks | None | S1–S3 pass for imports |
| U4 | Verified attachment copy and unchanged descriptors | None | S1–S3 pass for files |
| U5 | CLI isolation, cost comparison and repository suite | None | C5 and all integrated scenarios pass |

**Human inventory** — No human input is required for the build or synthetic proof. Only the owner can supply a personal export and select its intended profile via the existing picker. Until that material exists, real-account reconciliation remains unverified. No permission to contact a provider, submit a data request or transfer private material is implied.
