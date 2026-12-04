# Instant answers' model slug: live check

An answer's mode is read from the model slug on its message. A slug mapped to a
mode only when it ended `-pro`, `-thinking` or `-instant`, so an Instant
answer, whose slug is the generation alone, read
`modeVerification: "unverified"` with `model_slug_unrecognized`.

## Executed sources

The desktop app ran from a clean checkout of `39c4040`, started
2026-12-04T01:42:12Z. The three queries went to chatgpt.com through public
stdio MCP (`agentify_query`), each asking for a one-word reply. The ChatGPT web
build was not recorded. Dates here are UTC.

## Observations

| Requested mode | Answers | Model slug on the answer | Resolved slug |
|---|---|---|---|
| `instant` | 2, on 2026-12-04 (runs `89639832`, `c5572c60`) | `gpt-6-2` | `gpt-6-2` |
| `thinking` | 1, on 2026-12-04 (run `c3947779`) | `gpt-6-2-thinking` | `gpt-6-2-thinking` |
| `extended-pro` | 215 in the local run history, 2026-10-14 to 2026-12-03 | `gpt-6-pro` | `gpt-6-pro` on the 11 that recorded one |

For the first Instant run the picker step recorded `Instant` as the active,
confirmed level before the prompt was sent.

The local run history read on 2026-11-03 showed the same shape one generation
earlier: of the 25 runs that requested Instant and recorded answer metadata
(2026-10-13 to 2026-10-28), 24 carried `gpt-6` and one carried
`gpt-6-thinking`.

## Effect

A run that requested Pro or Thinking and whose answer carries a generation
alone is now a mode mismatch; it read `unverified` before.

## Recheck after the change

The desktop app ran from a clean checkout of `44eae1d`, started
2026-12-04T06:09:43Z. `agentify_recheck_run_mode`, through public stdio MCP,
re-read the two Instant runs above, each saved as `unverified` with
`model_slug_unrecognized`. A recheck sends no prompt.

Each call returned `changed: true`, `modelSlug: "gpt-6-2"`,
`modeUsed: "instant"`, `modeVerification: "observed"`, no `degradedFrom`, and
the paths of the run record and `metadata.json`. Both files then held those
values and the same `modeRecheck`, whose `completionReason` keeps
`model_slug_unrecognized`. A second recheck of each run returned
`changed: false` and left both files byte-identical.

## Not checked

- A new query on the changed code. That an Instant answer is saved as
  `observed` when its query completes has stub-test evidence only.

- The High and Extra High levels. No mode intent selects them, so no answer at
  either level was read. If such an answer carries the generation alone, it
  reads as Instant.
- A fallback model's slug: none appeared in these runs.
- A generation picked by hand in the picker's submenu. No answer on one was
  read.
