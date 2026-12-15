# Six-Level Power Slider

- **Date:** 2026-12-14, from 17:45 PST
- **Status:** Fixed and checked on the live page by running the controller's mode selection with typing refused. No prompt was sent, so the query journey has not run end to end on the fix
- **Surface:** ChatGPT web UI in Agentify Desktop's authenticated Electron session, read over a local DevTools port (`--remote-debugging-port=9339`, 127.0.0.1 only) on a hand-started Electron, as in the [search-unit probe](2026-09-26-search-unit-markup-probe.md). No run was in flight when the app was stopped for it (`activeQueries` empty, `inflightQueries` 0, no `running` entry in `/runs/list`). That hand-started process exited on its own between 17:58 and 18:07 PST, with no run recorded after 17:29; why is not known. It was started again the same way for the last live check
- **Consent:** no prompt was sent. The account's slider was moved for the checks below and left where it was found, on 6.2 Sol Medium

## Question

The first `extended-pro` query after the [Chat fix](2026-12-14-chat-surface-header-mode.md) (run `7dd12f19`, 17:27 PST, a new chat in the default project) failed before the prompt was typed with "ChatGPT mode unavailable", reason `clicked_mode_trigger`. Its 33 recorded clicks were the header's "Switch mode, current mode: ChatGPT" button twice, then the model button, alternating between "6.2 Sol Medium" (closed) and "Select model" (open), until the 20 s limit.

## The page

The model button `Select ChatGPT model` reads "6.2 Sol Medium" closed and "Select model" open. Its menu (`data-model-picker-view="simple"`, `data-merged-picker="true"`) holds the same Power row as on 2026-12-13, `[role="menuitem"][aria-label="Power"][data-reasoning-slider]`, but its thumb now reads `aria-valuemin` 0, `aria-valuemax` 5: six levels, and the slider moves across two models. Stepped with trusted arrow keys, reading the status line the row names in `aria-describedby`:

| `aria-valuenow` | Status line | Model label (`data-model-selection-label`) |
|---|---|---|
| 0 | Instant, 1 of 6. | `gpt-6-2` |
| 1 | Medium, 2 of 6. | `gpt-6-2-thinking-wm` |
| 2 | High, 3 of 6. | `gpt-6-2-thinking-wm` |
| 3 | Light, 4 of 6. | `gpt-6.3-astra-wm` |
| 4 | Medium, 5 of 6. | `gpt-6.3-astra-wm` |
| 5 | Pro, 6 of 6. Consumes usage faster | `gpt-6.3-astra-wm` |

At Pro the level label carries `data-maximum="true"`, and the closed button reads "6.3 Astra Pro". A trusted click at the row's last mark (918, 470) moved the slider from Instant to Pro. A hidden second view of the same menu lists models: Default (checked), GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna, Older models.

The controller accepted only a five-level scale (`modePowerScaleLooksSupported` required `aria-valuemax` 4) and mapped positions to names with a fixed table. On six levels it skipped the slider, found no Pro menu option, and clicked the model button again, which closed the menu; the next pass opened it, and so on. The header button scored above the model button because its label contains "mode" and the model button's "Medium" names another intent.

## Changes

| Change | Checked by |
|---|---|
| A level is confirmed by its own name, wherever it sits: the status line the Power row (or the thumb) points to with `aria-describedby`, counted only when its place and count agree with the thumb, so a status that lags a move names no level. Either level named Medium is `thinking`, as the closed model button's label ("… Medium") already confirmed it. The fixed name and intent tables are gone | Live run below. Stub tests: six-level slider at Pro confirms; at 6.3 Astra Medium (index 4) `thinking` confirms without a move; at Medium `extended-pro` proposes the Pro mark; at the top level with a status naming "Extra High", or a stale "Medium, 2 of 6.", it reads again without clicking and never confirms (`mode_power_level_unconfirmed`); driven through the controller loop, a name that agrees with the thumb with no click in the last 2.5 s ends the selection at once (`settled`), in an error naming the level, with no click and one read |
| When the name does not match, the slider is moved to where both observed sliders put the intent: Instant lowest, Medium second, Pro highest. Only a slider whose status line agrees with its number of levels is moved. The track click divides by the scale's own length instead of 4 | Live run below. Stub tests: the click lands within a pixel of the live Pro mark (919); a slider with no status line, or one whose status counts five levels against six, is not moved |
| The header's "Switch mode, current mode: …" button, which chooses between ChatGPT and Codex, is never a mode or model control (`isBlockedUiLabel`) | Live run below. Stub tests: with the header and a "6.2 Sol Medium" model button, the model button is proposed; the header scores -1 |
| The top level is called "Pro", as the page calls it, in the Control Center's mode menus, the README and the intent table; the `modeIntent` tool descriptions name the three levels | Full suite |

The live check ran the repository's `ChatGPTController.query` against the live default-project page through a DevTools page adapter that refused `insertText`, `Enter` and file input, and failed every page call made after the `mode_intent_confirmed` progress event:

| Start | Intent | Clicks | Result |
|---|---|---|---|
| 6.2 Sol Medium | `extended-pro` | model button (870, 158), Pro mark (914, 244) | `mode_power_active`, label "Pro", `powerIndex` 5, `powerMax` 5 |
| 6.3 Astra Pro | `thinking` | model button (879, 158), Medium mark (731, 244) | `mode_power_active`, label "Medium", `powerIndex` 1 |

The prompt stayed empty in both runs.

Not checked: a send at Pro on this slider, and the model slug a 6.3 Astra Pro answer carries. Pro answers read `gpt-6-pro` through 2026-12-14 05:56 PST. If the new slug is a generation alone (`gpt-6-3`), the [2026-12-04 rule](2026-12-04-instant-answer-model-slug.md) reads it as Instant and the run ends as a mode mismatch after the answer arrives; a slug with another suffix (`gpt-6-3-astra`) names no mode and the run is saved unverified.
