# Token-Cost Paths — Agent-Driven Usage

Tracks where calling agents' tokens go when they drive Agentify, with measured
baselines and one section per improvement path. Update the measurements after
material changes; the counter (`/usage`, live since `cc9331d`, 2026-09-15) plus
the run store provide the data without transcripts.

## How to re-measure

```bash
# Per-route call counts, errors, cumulative response bytes (live counter), plus
# waitRequestKinds, which starts at its own `since`, and runFailures, failed
# runs by failure record, computed from every run record when asked
TOKEN=$(cat ~/.agentify-desktop/token.txt)
PORT=$(python3 -c "import json;print(json.load(open('$HOME/.agentify-desktop/state.json'))['port'])")
curl -s "http://127.0.0.1:$PORT/usage" -H "authorization: Bearer $TOKEN" | python3 -m json.tool

# Prompt/output size distribution from durable run records
python3 -c "
import json, glob, os, statistics
runs = [json.load(open(p)) for p in glob.glob(os.path.expanduser('~/.agentify-desktop/runs/*.json'))]
pl = sorted(len((r.get('materializedReplay') or {}).get('prompt') or '') for r in runs if (r.get('materializedReplay') or {}).get('prompt'))
ol = sorted(os.path.getsize(r['outputManifest']['responsePath']) for r in runs if (r.get('outputManifest') or {}).get('responsePath') and os.path.exists(r['outputManifest']['responsePath']))
print('prompts n/median/p90/max:', len(pl), pl[len(pl)//2], pl[int(len(pl)*.9)], pl[-1])
print('outputs n/median/p90/max:', len(ol), ol[len(ol)//2], ol[int(len(ol)*.9)], ol[-1])"
```

## Baseline (2026-09-15, n=1,832 runs)

- 96% of runs arrive via MCP (`source: 'mcp'`) — agents are the user base.
- Prompts: median 2,660 chars, p90 58,616, max 279,183. ChatGPT packing budget caps at 110,000 chars (`contextBudgetForVendor`).
- Outputs: median 6,049 bytes, p90 23,195, max 73,726 (n=657 with artifacts still on disk).
- Retries: 6 of 1,832 — orchestration is not the cost; payload defaults are.

## Cost paths

Each row describes the code of 2026-09-15 (P-STATUS: 2026-12-15). Shipped
improvement paths have since changed P-INLINE-OUTPUT, P-SYNC-DUP, P-READ-PAGE,
P-WAIT-NOISE and P-STATUS. On 2026-12-24 there are 54 tools, 17 of them in the
core profile.

| Path | Mechanism | Est. cost |
|---|---|---|
| P-SESSION | 47 MCP tool schemas + descriptions load into every session before any call (~29k description chars alone) | ~7–15k tokens/session |
| P-PROMPT | Caller-packed context sent through `agentify_query` | ~0.7k median, ~15k p90 per query |
| P-INLINE-OUTPUT | `agentify_wait_run` returns saved response text by default (`includeOutputText` true, `maxOutputChars` 200,000) | ~1.5k median, ~6k p90, up to ~50k per call |
| P-SYNC-DUP | Sync `agentify_query` ships full text in `content[0].text` and `structuredContent.text`, plus `codeBlocks` repeating code already in the text | 0–1 extra copy per sync query (client-dependent; unverified for Claude Code) |
| P-READ-PAGE | `agentify_read_page` default `maxChars` 200,000 — full page text inline | up to ~50k per call |
| P-WAIT-NOISE | `runStatusText` embeds `responseDebug` and `recovery` JSON on every wait result | ~0.1k per call |
| P-STATUS | `agentify_status` returned the full `/status` payload (every open tab, the last outcome kept for every tab that finished a run since the app started, the compatibility capabilities), once as text and once as `structuredContent` | 26% of tool-result characters across 3430 agent calls (Claude Code transcripts, 2026-05-18 to 2026-12-15); per call median 2,354, p90 31,698, max 48,810 characters |

## Improvement paths

Each path below is one unit of work. Status moves proposed → agreed → shipped
(landed commit named here) or dropped (reason named). `docs/token-cost-paths.md`
is the tracker; implementation commits reference their L-id.

### L1 — Cap inline output by default (wait_run)

- Change: `agentify_wait_run` defaults `maxOutputChars` to 2,000 — a preview
  with the existing truncation marker plus artifact path and hash; full text via
  explicit `maxOutputChars` (opt-up through the existing parameter).
  `includeOutputText` keeps its default-true semantics. `agentify_get_run`
  already defaults to no inline text; unchanged. Decided in
  `docs/plans/2026-09-15-001-feat-token-cost-lever-defaults-plan.md` (preview
  default chosen over flipping `includeOutputText` to false — callers keep the
  wait-returns-the-answer contract).
- Addresses: P-INLINE-OUTPUT. Saves ~1.5k typical, ~50k worst-case per call.
- Risk: callers that parsed the unbounded inline text must opt up or read the
  artifact path every result already carries; provenance is intact.
- Status: shipped (L1 → `docs/plans/2026-09-15-001` U1, 2026-09-15).

### L2 — Stop double-shipping the sync query result

- Change: full text in exactly one of `content`/`structuredContent`; drop
  `codeBlocks` from the structured copy when the text already contains them.
- Addresses: P-SYNC-DUP. Saves 0–1 response copy per sync query.
- Risk: depends on which field the client ingests — verify against the real
  client before claiming the saving; changing both fields at once is the safe
  form (text in `content`, metadata-only `structuredContent`).
- Status: shipped (L2 → `docs/plans/2026-09-15-001` U2, 2026-09-15). Client-side
  saving stays conditional on client ingestion (residual noted above).

### L3 — Run sessions on the core tool profile

- Change: attach agent sessions with `--tool-profile core` (11 tools) instead of
  the full set (47 then).
- Addresses: P-SESSION. Saves ~5–10k tokens per session.
- Risk: sessions needing library/context/operations tools must switch profiles
  explicitly. Owner: bootstrap MCP wiring, not this repo.
- Status: proposed (presented 2026-09-15; lives in bootstrap config).

### L4 — Lower the read_page default ceiling

- Change: `agentify_read_page` default `maxChars` 200,000 → 20,000, explicit
  opt-up unchanged.
- Addresses: P-READ-PAGE. Saves up to ~30k per unbounded read.
- Risk: callers wanting full pages must pass `maxChars`; the HTTP default stays
  200k for non-MCP consumers unless changed with it. The cut is no longer
  silent: `readPageText` returns the pre-slice length and `/read-page` plus
  `agentify_read_page` structuredContent carry `truncated` (exact on normal
  pages; `null`/unknown on the nested deep-research fallback) and `totalChars`
  (2026-09-17).
- Status: shipped (L4 → `docs/plans/2026-09-15-001` U3, 2026-09-15;
  truncation flag 2026-09-17).

### L5 — Trim wait-result debug noise

- Change: `runStatusText` includes `responseDebug`/`recovery` only on
  timeout/error results, not successful waits.
- Addresses: P-WAIT-NOISE. Saves ~0.1k per wait.
- Risk: post-mortem readers must pull diagnostics from the run record (already
  persisted) instead of the wait text.
- Status: shipped (L5 → `docs/plans/2026-09-15-001` U4, 2026-09-15).

### L6 — Summarize status by default

- Change: `agentify_status` returns a summary: the checked tab's state
  (`ready`, `blocked`, `not_ready`) with its id, key, URL and running run, the
  open tab count and limit, the compatibility verdict, and the ids of running
  runs. `detail: true` returns the full payload. `/status` keeps
  `runtime.lastOutcomes` only for open tabs: a tab's outcome is removed when
  the tab closes, and an outcome that finishes after its tab closed is not
  kept.
- Addresses: P-STATUS. In the MCP test, with 12 open tabs each running a
  run, the whole result is 1,625 characters (text 719, `structuredContent`
  844) where the full payload is over 30,000; not yet measured live.
- Risk: callers that read other fields (`tabs`, `runtime`, `activeQuery`, the
  compatibility capabilities) must pass `detail: true`.
- Status: shipped (L6 → `docs/plans/2026-12-15-001` U3, 2026-12-15).

### Find a specific passage

A caller with a conversation URL and a remembered phrase can pass `search`
to `agentify_query_transcript`. It selects excerpts from complete history
before serializing the response. A caller with a saved snapshot path can
already filter the file locally.

An offline comparison used the core MCP client over stdio, the HTTP service
and synthetic snapshots of 2, 46 and 120 turns. The 15 tasks covered literal
phrases, corrections, user versus assistant text, wrong-role decoys, long
turns and absent phrases. A hit needed the expected words in the right
message in both result views. An absence needed complete coverage.

| Read strategy | Correct | Calls | Request + text tokens | Request + result bytes |
|---|---:|---:|---:|---:|
| 20-turn pages with clipped-turn recovery | 15/15 | 45 | 470,572 | 5,111,726 |
| Up to 100 turns and 2 MiB per page | 15/15 | 17 | 360,029 | 3,920,535 |
| 120-character outlines alone | 1/15 | 36 | 33,337 | 442,803 |
| Outlines followed by large pages as needed | 15/15 | 53 | 393,366 | 4,363,338 |
| Literal search | 15/15 | 16 | 5,709 | 70,360 |

The first four rows used `7b1cc42`, the last used `cf9baab`. Both readers
received the same role constraints and omitted file descriptors.
The token count covers serialized arguments plus MCP text using
`o200k_base` (tiktoken 0.14.0). Bytes include the arguments and both MCP
result views as JSON. Client-side filtering, schema discovery, browser
capture time and model reasoning are outside these measurements. The task
mix deliberately favors long messages. These figures do not estimate a
typical session or a bill.

A second comparison measured what a client would pass to a model after
filtering the same results locally. The client kept each matching passage
with its turn ID, role and offset. Both methods passed all 15 tasks. The
large-page strategy used
5,885 tokens including arguments and the search used 5,567. The returned
text alone used 4,731 and 4,719 tokens respectively. This excludes the cost
of writing the filter. Client code can already avoid most of the context
cost. Server-side search also avoids transferring unrelated messages.

When every user message matched, the default 20 passages took two calls
and 3,195 tokens. The large page took one call and 3,145 tokens. Using
`limit: 100` for that exhaustive search took one call and 2,861 tokens.
Keep a smaller page for a targeted lookup with many possible matches.

The first excerpt alone missed a later correction in the same message.
Keeping separate passages let the caller recover it. A 256-unit preview
missed context before and after other matches, while 384 retained both on
this set. Use `textStart` with the returned `turnId` for more context.
Across ten follow-up reads of up to 768 units, it returned the requested
text in 33,088 bytes, compared with 89,372 bytes for a wider
search and 920,731 for whole answers.

### Find a run from its original request

`agentify_list_runs` applies the filters before the limit and returns
compact rows by default. A caller who remembers words from a request can
find a `runId` and use `agentify_get_run({ runId, answerOnly: true })` to
read the saved response, even if the current chat has changed.

An offline comparison used the core MCP profile over stdio, the HTTP server
and 735 synthetic runs. The reference was `95506e5` and the new reader was
`c375865`. Counts use `o200k_base` (tiktoken 0.14.0) on JSON arguments and
MCP text. Bytes cover arguments and the complete MCP result as JSON,
including structured data. They exclude protocol framing. Each row totals
12 successful tasks.

| Task | Strategy | Calls | Tokens | Bytes |
|---|---|---:|---:|---:|
| Locate runs | Original summaries, known minimum limit | 12 | 375,134 | 2,081,518 |
| Locate runs | Filter before paging | 12 | 4,074 | 21,455 |
| Find requests and read replies | Original summaries, known minimum limit, existing output read | 24 | 223,022 | 1,284,401 |
| Find requests and read replies | Filter first, existing output read | 24 | 4,160 | 73,465 |
| Find requests and read replies | Filter first, verified answer excerpts | 24 | 1,862 | 13,642 |

The location tasks checked IDs, order, status, conversation URL, archive
visibility, retries, submission evidence and incomplete delivery notices.
The reference knew the exact number of recent rows needed for every
lookup. On a fixed page of 20 rows the old summaries used 33,900 tokens,
compact rows used 2,112 and compact rows with the same prompt previews used
2,715. Use `detail: true` for diagnostics.

The reply tasks were a separate set. Each used a prompt fragment followed
by a read capped at 128 characters. The short saved answer had to match
in both result views despite different current chat text. Six additional
requests beyond the original 500-row limit were reachable through search
and are excluded from the comparison. Temporary path names can change
token counts in the original results.

A client that already selects the matching ID and answer in code used
894 tokens including arguments on the reference and 966 with verified
reads. The new filters cost input tokens. They still reduce data transfer.
The core tool definitions grew from 6,061 to 6,254 tokens, counted once
as serialized tool definitions. These experiments measure tool data.
They exclude model reasoning, actual provider traffic and billing.

The run store reuses one ordered match set between pages. A different
filter set or a write invalidates it. Each verified answer call reads
and checks the complete saved file before returning a range, so request
a larger `maxOutputChars` when reading a whole answer.

### Search saved replies and continue a conversation

Use `agentify_list_runs({answerSearch})` when only the answer is familiar.
Use `agentify_query({prompt: {text, replyToRunId}})` when the run is known. Choose
`prompt.contextSelections` to inline only the lines, Markdown sections or Git patches
the receiving model needs. A run ID refers to a conversation. A new prompt
goes at its end.

These comparisons used revisions `8aa6898` and `0e57925`, Node 24.14.0,
the core MCP tools over stdio, local HTTP and generated data. Counts use
`o200k_base` from tiktoken 0.14.0 on JSON arguments and response text.
Bytes include both result views. File paths and generated IDs can change
token counts slightly. The measurements exclude model reasoning, uploaded
file contents and billing.

| Task | Calls before → after | Caller tokens before → after | Bytes before → after |
| --- | ---: | ---: | ---: |
| 11 answer lookups without a URL | 642 → 11 | 1,152,030 → 2,376 | 9,749,651 → 16,951 |
| 10 replies starting with a run ID | 20 → 10 | 2,584 → 1,062 | 73,040 → 27,415 |
| 9 file questions with a separate upload | 9 → 9 | 1,071 → 1,182 | 25,853 → 25,688 |

The first comparison searched 137 successful results, including a miss.
The reference used one compact listing per lookup, then opened complete
verified answers newest first until it found the phrase. Both strategies
identified the right result and nearby fact in all five trials. Locally
selecting just the run ID and fact before presenting them to a model gave
279 tokens of facts in either case. With a known chat URL, use transcript
search directly. The large reduction applies to callers reading tool text
during discovery.

For replies, the reference fetched the URL from the run’s structured
metadata first. A caller that already knew the URL used 1,110 tokens.
A caller using a known key used 800. A run ID also checks the saved bytes
and destination. It can cost more time than a known URL.

**Provider prompt size** fell from 17,707 tokens to 1,105 on the nine file
questions. Three used line ranges, three headings and three unstaged diffs.
Both versions delivered the requested facts. One additional range beyond
the old prefix reached the provider fixture only with selection. These
timings include a local fixture for the recipient. Selection added local
work, with a median of 810 ms for the nine calls (494–1,308 ms) versus 335 ms before (291–922 ms).

The 16 core tool definitions took 6,229 tokens, down from 6,254. On the
first page of an answer search, verification reads each candidate file.
Narrow by key, vendor or request when possible. Two interleaved searches
can reuse their match lists. Returning to a page rechecks the files on
that page. A fresh search always starts over.

### Wait once for verified output

Keep the `runId` from a detached query or a research request.
`agentify_wait_run({ runId, answerOnly: true })` follows progress until a
terminal status and reads the verified answer on success. Its default
excerpt covers up to 384 UTF-16 units. Choose a larger `maxOutputChars`
when you need the full text. Each excerpt checks the entire file.

The tests below compare `ff31970` and `0b8229a` on Node 24.14.0. Both used
MCP over stdio, the Desktop HTTP service and simulated replies. Each pair
alternated order over six trials. Tokens count compact JSON arguments
and returned text using tiktoken 0.14.0 with `o200k_base`. Bytes include
arguments and both result channels. Counts exclude setup, dispatch,
independent verification, protocol framing and model reasoning.

| Task | MCP calls | Text tokens | Serialized bytes |
| --- | ---: | ---: | ---: |
| Read the same verified excerpts from 6 short and 6 long replies | 24 → 12 | 4,366 → 1,924 | 66,254 → 10,956 |
| Wait for 6 short answers through Codex CLI 0.179.0 | 36 → 6 | 3,246 → 286 | 90,990 → 2,454 |

The first comparison used a continuous wait with `includeOutputText: false`
followed by a verified get on the reference build. The compact call still
makes a local read after checking the receipt. Its intermediate responses
omit the prompt, detailed diagnostics and transcript. Both sides returned
the same answer ranges. An ordinary wait remains one MCP call for agents
that need paths, diagnostics or images.

The second comparison includes two effects. Instead of repeatedly waiting
330 ms for a 1,920 ms fixture, the caller waited once without a short deadline
and requested a compact result. The complete short answers matched.
Median wait times were 1,998 ms and 1,974 ms. These measurements show
fewer calls and less text for the caller. They establish no provider speedup.

The client can also end a tool call independently of the server. See
[Codex setup](../README.md#codex). Resume a timed-out wait on the same
run ID to avoid sending another prompt.

### Search an account without a chat URL

Use `agentify_query_transcript({ scope: "saved", search })` for a phrase
from an unknown chat. For a known URL, use the single-chat reader.
Both use the same literal matching and preserve original text offsets.

Six searches across 60 saved chats returned seven identical passages in
six alternating pairs of trials. The fixture included a miss, a repeated
phrase, both speaker roles, Unicode and literal punctuation. Other accounts
and providers held decoys. The selected account also had one chat without a
snapshot, reported as missing.

| Strategy | MCP calls | Text tokens | Bytes | Median time |
| --- | ---: | ---: | ---: | ---: |
| List once, then search each saved chat (`c38b54b`) | 361 | 26,828 | 506,528 | 21.38 s |
| Search the account directly (`000b11f`) | 6 | 1,073 | 10,207 | 1.01 s |

The comparison used Node 24.14.0, the MCP SDK 1.26.0 over stdio and local
HTTP. Tokens cover JSON arguments and tool text using tiktoken 0.14.0 with
`o200k_base`. Bytes include both result channels. Filtering in client code
first gave 1,182 tokens of identical selected data on either side. These
counts exclude setup, model reasoning and billing. Wall times ranged from
17.89 to 28.93 seconds and 0.68 to 2.19 seconds on the test machine.
The 16 core tool definitions took 6,191 tokens, down from 6,203.

The timing includes removing directory setup from snapshot reads. In six
paired trials, 12 cached reads returned identical bytes without the prior
96 permission changes and 96 directory syncs. Each read still checks the
private path and file state.

A continuation can reuse match counts for unchanged files outside its page.
For 223 hits in 905 synthetic chats, the first implementation at `65c2c54`
read 10,860 files across 12 pages. The revised reader at `000b11f` read
1,108. Both performed 10,860 file-state checks. For large result sets,
`limit: 100` also reduces the number of passes.

### Find copied phrases across line breaks

Use `flexibleWhitespace: true` when line breaks changed between the original
and a copied phrase. Use literal spacing when indentation, paragraphs or
table columns matter. The flexible search can cross these boundaries
within one message.

Twenty synthetic lookups covered one chat, saved chats, original requests
and verified answers. Each group had two literal matches, two phrases
with changed whitespace and one absent phrase. The fixture held 48 chats
and 48 runs. Other records shared the first word of each present phrase.

| Search strategy | Intended hits | Other rows | MCP calls | Text tokens |
| --- | ---: | ---: | ---: | ---: |
| Literal on both revisions | 8 | 0 | 20 | 1,716 |
| Literal, retry each miss with its first word (`d37dbd3`) | 16 | 12 | 32 | 4,427 |
| Flexible whitespace (`16db229`) | 16 | 0 | 20 | 2,912 |

These counts held across six alternating trials on Node 24.14.0 with
MCP SDK 1.26.0 over stdio and local HTTP. Tokens cover JSON arguments
and result text using tiktoken 0.14.0 with `o200k_base`. The comparison
excludes setup, reasoning and billing. The core tool catalog grew from
6,191 to 6,205 tokens. The savings depend on how often a phrase misses
and what the shorter retry returns.

For a separate stress test, a 48,000-character message repeated the same
two words. The first flexible implementation (`eb2d0b5`) called the
full-text matcher 156,013 times while paging through 249 passages.
Skipping occurrences already covered by the preview reduced that to
3,250 across the same 13 pages. The reader still recounts the message
on each page that includes it.

### Read the matching part of a request

When the request itself contains the detail, add `requestMatch: true`
to `agentify_list_runs({ search })`. The response includes the run ID
and an excerpt from the prompt or sent text. Check for `origin: "preview"`
when only a preview was available.

A synthetic test used 18 requests of 320, 2,403 and 8,165 UTF-16 units,
with one fact near the start, middle or end. Half the runs had additional
packed context. All four strategies found the intended facts. Every chat
had a complete snapshot in this comparison.

| Path | Calls | Text tokens | Bytes |
| --- | ---: | ---: | ---: |
| Opening preview, then full record on a miss | 30 | 32,076 | 311,748 |
| Opening preview, then linked chat on a miss | 30 | 3,902 | 43,694 |
| Saved chat search for user turns | 18 | 3,088 | 30,644 |
| Request excerpt with run ID | 18 | 3,022 | 26,552 |

Saved chat search returns a turn without a run ID. A linked chat read
needs a snapshot containing the request. A full record includes replay
data, which returned packed text in six cases here. The six facts
near the opening were cheaper with ordinary previews, at 678 tokens
compared with 1,030 for excerpts.

For a known position use `requestMatch: { runId, occurrence: 145 }`.
The number starts at one and includes overlaps. Use `"last"` for the final
match. In a separate 160-match stress case, reading occurrence 145 took
two calls and 369 tokens including discovery. Following each offset took
145 calls and 27,960 tokens. Expanding the first excerpt to the whole
request took two calls and 13,740 tokens. A caller who does not know
the position may need several passages.

Opening a match between pages keeps the run list cached. For 500
synthetic runs across 25 pages with 24 individual reads, the initial
implementation (`9cc0eeb`) performed 12,500 prompt searches for list
selection. The revised reader performed 500. Writing a record invalidates
the selection.

The 18 requests used `3e2b80f` and `e082993`. The repeated-hit tests
compared `9cc0eeb` with `e082993`. All used Node 24.14.0,
MCP SDK 1.26.0, stdio and local HTTP. Tokens include JSON arguments
and tool text with tiktoken 0.14.0 and `o200k_base`. Temporary file paths
can change the full-record count. Bytes include both result channels.
These figures exclude setup, reasoning and billing. The core tool
catalog grew from 6,205 to 6,370 tokens.

### Search a verified answer by run ID

Use `answerOnly: { search }` on `agentify_get_run` for a completed run.
Use the same argument on `agentify_wait_run` while waiting for one. To
read a correction, set `occurrence: "last"` inside `answerOnly`. Both
tools verify one saved Markdown file. Search still reads the whole file
to check its receipt, including on a miss.

A synthetic test located 24 facts in replies of 700, 2,403, 6,688 and
25,628 UTF-16 units. Eight were near the start, eight near the middle
and eight were corrections to an earlier value. Half the runs shared
one key. Every chat had a complete matching snapshot. Each strategy
found every fact.

| Strategy | Calls | Text tokens | Bytes |
| --- | ---: | ---: | ---: |
| Read the whole answer | 24 | 35,574 | 436,556 |
| Read the opening, then expand if needed | 40 | 24,906 | 304,812 |
| Search by key, then expand for corrections | 32 | 32,241 | 334,440 |
| Read run metadata, then search its chat | 48 | 5,875 | 100,944 |
| Search a known chat URL | 24 | 5,347 | 64,248 |
| Wait for the opening, then search if needed | 40 | 3,814 | 44,160 |
| Search by ID with get or wait | 24 | 2,536 | 27,948 |

The opening preview was cheaper for the eight early facts, at 710 tokens
compared with 822 for direct search. Search by key can return other
runs and shows only the first match per run. Chat search requires an
available snapshot and does not verify the saved answer file. We tested
waits on completed runs to measure the cost of reading results. When the
opening omitted the fact, the next call searched the verified answer.

The comparison used `22eb078` and `3352029` over stdio and local HTTP
with Node 24.14.0 and MCP SDK 1.26.0. Tokens count JSON arguments
and tool text using tiktoken 0.14.0 with `o200k_base`. Bytes include
arguments and both response channels as JSON. These figures exclude
protocol framing, reasoning and setup. The core tool list grew from
6,370 to 6,652 tokens.

### Copy saved ChatGPT history offline

For 40 short chats, `export-history` used 197 estimated tokens in one
command. Listing transcripts and retrieving the same 40 originals used
5,555 tokens across 41 calls with text replies. For one short chat,
text-only MCP was cheaper at 139 tokens versus 202 for the command.
The command writes a private plaintext directory. Account and attachment
coverage remain unknown even for a `saved` result.

Each cell shows the first run / repeat, or one value when identical.
Arguments and results are UTF-8 bytes. Peak memory is the child process
high-water mark in KiB. Disk bytes sum the output files, including the
manifest and readable text for the CLI. Time is wall time in milliseconds.

| Fixture | Path | Calls | Arguments | Result | Text tokens | Structured tokens | Time | Peak KiB | Disk bytes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| One short chat | MCP | 2 | 361 | 2,535 | 139 | 1,045 | 2,183 / 1,243 | 104,928 / 104,096 | 1,564 |
| One short chat | CLI | 1 | 44 / 31 | 498 | 202 / 197 | 202 / 197 | 515 / 551 | 73,040 / 73,456 | 3,057 |
| Four long chats | MCP | 5 | 1,446 | 22,550 | 1,579 | 6,266 | 1,976 / 1,283 | 107,600 / 107,488 | 722,416 |
| Four long chats | CLI | 1 | 44 / 31 | 498 | 194 / 189 | 194 / 189 | 1,672 / 1,011 | 93,600 / 93,616 | 1,275,030 |
| Forty short chats | MCP | 41 | 14,392 | 98,132 | 5,555 | 42,005 | 4,470 / 4,200 | 111,536 / 110,800 | 62,680 |
| Forty short chats | CLI | 1 | 44 / 31 | 500 | 197 / 192 | 197 / 192 | 7,691 / 6,137 | 80,528 / 81,120 | 100,730 |
| Mixed import | MCP | 5 | 1,438 | 9,870 | 566 | 4,252 | 6,264 / 931 | 105,488 / 105,008 | 6,649 |
| Mixed import | CLI | 1 | 44 / 31 | 522 | 205 / 200 | 205 / 200 | 1,804,011 / 1,666,836 | 442,096 / 458,768 | 41,309,456 |

All eight comparisons passed. Both paths recovered every common original
with matching SHA-256 digests (98 per path across both passes). The four long
chats had 132 turns each. The short chats and the four tracked chats in
the mixed fixture had two turns each. The CLI also matched all ordered
roles, message IDs, full turn text and readable renderings.

The mixed fixture used a synthetic ZIP with 20,000 records and 10,000
import problems. On each pass the CLI preserved 15,000 raw records,
including 5,000 with ambiguous branches. It also recovered 10,000 imported
snapshots, one request with a verified answer and one registered file.
The 5,000 records without an ID stayed unassigned. The result was `partial`
with 15,002 gaps. Each ambiguous branch lacked a snapshot and left its
chat without a transcript. Each unassigned row counted once. The partial
import and the chat with only a run each added one gap. Only the four
tracked originals count toward the comparison in this fixture.

The MCP client used the library tools over an in-memory SDK transport and
the production transcript routes on a loopback stand-in. It called
`agentify_list_transcripts` once, then `agentify_get_transcript` with a
pinned snapshot, `limit: 1` and `includePaths: true` once per chat. The
path sufficed for the entire file. The client copied and verified the
originals locally. The two relevant tool definitions cost 520 tokens
(2,129 bytes) together, counted separately. The CLI adds no MCP tools.

The first CLI run counts `node bin/agentify-desktop.mjs export-history`
and stdout. The repeat counts `agentify-desktop export-history` through
the declared package link, with exactly the same stdout. MCP tokens
count serialized arguments plus either the text reply or the structured
result. MCP result bytes include both views. These are context estimates
excluding protocol framing, reasoning, schema discovery and fixture setup.
Timings include child startup and checks. The stand-in runs separately.
The OS cache was left alone. Timings depend on load and disk speed.

Run `node scripts/e2e-history-export.mjs` after installing project
dependencies. The offline tokenizer needs uv with tiktoken 0.14.0 and
`o200k_base` already cached. Measured 2026-12-26 on macOS 26.7.1 arm64
with Node 24.14.0, MCP SDK 1.32.3 and uv 0.13.3. The large ZIP uses
the production importer with disposable blob writes during setup. Both
measured paths read real files. The network, session-file and child-process
checks detected zero attempts during export. Source bytes and modes stayed
unchanged. The test uses no personal archive or provider session.

#### Search an offline history copy

Run `node scripts/e2e-history-search.mjs` with the same cached tokenizer as
the export measurement and the [optional local model](../README.md#optional-local-search-by-meaning).
The frozen [fixture](../tests/fixtures/history-search.json) has 40 synthetic
passages, including 20 pairs of easily confused topics. Each language has
four quoted phrases, ten paraphrases and two questions with no answer.
The searches use only the phrase inside the quotes for literal questions
and the complete question otherwise. Each method gets up to three results of up
to 160 UTF-16 units each, within 512 output tokens. The expected passage
must appear in full. An ID alone earns no credit.

| Search | Quoted phrase first | Paraphrase first | Paraphrase in first three | Absent questions with results | Total response tokens |
|---|---:|---:|---:|---:|---:|
| Saved library | 8/8 | 0/20 | 0/20 | 0/4 | 3,168 |
| Archive phrase | 8/8 | 0/20 | 0/20 | 0/4 | 1,332 |
| Archive with meaning | 8/8 | 14/20 | 17/20 | 4/4 | 7,663 |

Meaning search found 7 of 10 English and 10 of 10 Chinese paraphrases in
the first three. All four unanswerable questions returned candidates. This
small set measures same-language searches over short passages. It cannot
establish recall on a personal archive. Prefer literal search for known
wording. Check every proposed candidate against the source.

The totals count one JSON result per question with `o200k_base`. They exclude
query arguments, tool schemas, setup, further reads and model computation.
Saved search uses `createTranscriptQueryService` with `scope: 'saved'` on
the same synthetic library as the exported copy. The other methods run the
launcher. Repeating the embedding command encoded zero new texts. No provider
was contacted. Measured on macOS 26.7.1 arm64 with Node 24.14.0, uv 0.13.3,
MLX 0.33.0, tokenizers 0.22.2 and tiktoken 0.14.0.

## Who polls `/runs/wait`

- Measured: `tool-usage.json` held 3,639,412 `/runs/wait` calls, 1 of them an
  error, and 11,245,032,138 response bytes (11.2 GB) from this route's first
  call (2026-09-15 01:21) to its last write read on 2026-12-15 (02:23), 91
  days. `run-waiter.mjs` passes back `afterRevision`, so one waiter per run
  makes about one call per revision or per quiet 25 seconds; the 1,519 query
  and research runs started from 2026-09-15 01:21 on hold 67,826 revisions
  (send runs cannot be waited on), about one revision per 54 calls. Which
  caller makes the rest is not known; the route counter cannot name callers.
- Mechanism: a request without `afterRevision`, or with an older revision,
  returns at once, so a loop that does not pass back `run.revision` never
  pauses.
- Recorded from the first app start on a build with the counter (`since`
  gives the time): `waitRequestKinds` in `tool-usage.json`, also returned by
  `/usage`. Each request adds one to the key `<asked>/<ended>/<runState>`,
  whose parts and values the comment above `WAIT_ASKED` in `http/tool-usage.mjs`
  defines; `maxWaitersOnOneRun` keeps the most requests seen waiting on one
  run at once. A request the client closes is counted here but not in the
  route's `count`, which counts responses; a request refused before it waits
  (an unknown run, a send run) is only in the route's `errors`.
- Reading it: `run-waiter.mjs` sends `afterRevision: 0` on its first call, so
  each of its waits adds one `zero` request, then mostly `current` requests
  that end on a change or at the timeout.
  - `missing/immediate` or `below/immediate` in bulk: a caller that does not
    pass back `afterRevision`.
  - Many `*/terminal/ended`: a loop that does not stop at a terminal status.
  - `zero` far above the number of waits: callers that restart waits or
    hard-code 0.
  - Many `current/timeout/quiet`: waits kept alive on runs that stopped
    changing. Until 2026-12-15 the MCP `agentify_wait_run` handler passed no
    abort signal, so a wait whose call was cancelled kept polling about every
    25 seconds until the run ended; it now passes the call's signal and
    stops. An MCP server started before that change still polls after a
    cancel until it exits, so these counts fall only as old servers exit, and
    a fall shows this was one source, not that it was the main one.
  - `*/closed/*`: a caller closed the request mid-wait; each cancelled MCP
    wait adds one.
- Decision waiting on these counts: whether `/runs/wait` should block when
  `afterRevision` is missing
  ([plan, Deferred pending evidence](plans/2026-12-15-001-feat-agent-results-accurate-and-lean-plan.md#deferred-pending-evidence)).
  It is unchanged until then.

## Open questions

- Prompt-side policy (P-PROMPT, the largest per-query cost at p90): agents
  self-pack large contexts; the packing budget in `contextBudgetForVendor` is
  the knob, but lowering it changes workflow behavior, not just defaults.
  Caller-side decision, not taken yet.

## Measurement loop

The usage counter starts from the first instance running `cc9331d` or later;
it does not backfill. `/usage` also returns `waitRequestKinds`, which starts at
its own `since`, the first start on a build that has it, and
`runFailures {explained, unregistered, notRecorded}`, which counts every failed
run record each time it is asked: it is not stored and has no `since`. A
non-zero `unregistered` means a failure code needs registering in
`run-failure.mjs`. After each shipped
L-id, compare `/usage` per-route `responseBytes` trends and the run-store
output distribution against this baseline before/after the change date.

L6 shrinks only the MCP result: `/status` over HTTP still returns the full
payload, so `/usage`'s `/status` bytes fall from pruning closed tabs'
outcomes. They fall for a second reason too: MCP servers started before
2026-12-23's change requested `/status` before every tool call to check their
connection, and later ones use `/health`, which is not counted. Neither fall
measures L6. Measure L6's effect on agents from transcripts, by the size of
`agentify_status` results before and after the change date.
