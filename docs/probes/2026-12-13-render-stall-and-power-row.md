# Unrendered Reply and Power-Row Slider Probe

- **Date:** 2026-12-13, from 22:19 PST
- **Status:** The power slider is mapped, fixed and checked on the live page. The unrendered reply is mitigated by a reload; its cause is not known. Neither fix has run end to end live
- **Surface:** ChatGPT web UI in Agentify Desktop's authenticated Electron session, read over a local DevTools port (`--remote-debugging-port=9339`, 127.0.0.1 only) on a hand-started Electron, as in the [search-unit probe](2026-09-26-search-unit-markup-probe.md). No run was in flight when the app was stopped for it
- **Consent:** no prompt was sent. The composer's thinking-effort level was changed for the key and click tests and restored to Extra High

## Question

On 2026-12-13 a caller reported, on a standalone conversation with three exchanges:

- `agentify_read_conversation` failed with `conversation_capture_invalid` / `compatibility_drift`, `pageTextChars` 117, while 6 message nodes and 3 assistant nodes matched.
- A follow-up query (run `3bb52286`, `modeIntent: none`) never completed. ChatGPT finished in 1m 16s; the run sat in `waiting_for_response` and `reconciling_response` for 671 s until stopped, with `count` 2 and `providerMessageId` equal to the pre-send reply's id.
- `agentify_read_page` returned the earlier turns, the new prompt and "Worked for 1m 16s", but not the new answer.
- Every `extended-pro` query that day failed before Send with `clicked_mode_trigger`, after three `pointer_power` attempts on "Medium".

## The unrendered reply

A fresh tab on the same conversation, after the app restart, reads it whole: `agentify_read_conversation` returned `complete`, 8 messages (4 user, 4 assistant, the fourth answer included), 13 passes; `agentify_read_page` included the fourth answer. The markup is the search-unit markup the reader already handles; the unit keys now read `<turn key>:<index>:<role>` (`589f4ff0-…:2:assistant`) instead of `fallback-turn-K:I:<role>`, and the timeline scrolls in the normal direction (at the bottom, `scrollTop` 14,880 of 15,648 with a 768 px viewport).

The stuck run's page text adds up to the earlier turns without the new answer. On the fresh load, the three mounted exchanges measure 3,103, 1,068 and 5,942 characters; the fourth exchange's user message is 1,083 and its answer 4,830. The stuck snapshot's 5,375 characters are the second and third exchanges (4,171), the new prompt (1,083) and about 120 characters of composer chrome. The answer body was not on the page in that tab, ten minutes after ChatGPT finished; a fresh load shows it.

The chrome lines in the read-page tail are not a fold: "Latest response" is a screen-reader-only `h4` in the composer footer, "Show more" expands the collapsed long user prompt, and "Worked for 1m 16s" is the turn's disclosure button (`data-turn-disclosure-button`). The same lines end the read of the fresh tab, after the answer.

Why the tab did not render the answer is not known. The run history holds one earlier case with the same signature: run `b7d8db54` (2026-12-08, a fourth exchange in a project conversation) ended at the hard deadline with "page text changed after send from 2874 to 2348 chars but no complete assistant turn was recognised (assistant nodes: 2)". The failed read (the first bullet above) ran 3 minutes before run `3bb52286`, in the same tab: its messages were mounted with no text. The caller's error carried only the selector counts, so which capture check reported drift is not known.

## The power slider

With the model menu open, the composer button `Select ChatGPT model` reads "Thinking effort" (closed, it reads the level, "Extra High"). The slider is a menu row:

| Element | Markup |
|---|---|
| Power row | `[role="menuitem"][aria-label="Power"][data-reasoning-slider]`, `aria-keyshortcuts="ArrowLeft ArrowRight"`, 230 × 24 px; the menu focuses it on open |
| Marks | five spans at `left: 0% + 13px`, `25% + 6.5px`, `50%`, `75% - 6.5px`, `100% - 13px` of the row |
| Thumb | `[role="slider"]`, `aria-hidden="true"`, `aria-valuemin` 0, `aria-valuemax` 4, `data-orientation="horizontal"`, 28 × 28 px |
| Status | "Extra High, 4 of 5." in the row's `aria-describedby` |

The controller located the track with `thumb.closest('[data-orientation="horizontal"]')`, which returns the thumb itself, since the thumb carries that attribute. So its track click and its drag both landed on the thumb, and its keyboard step pressed `End`. Measured with trusted input (DevTools `Input.dispatchKeyEvent` and `Input.dispatchMouseEvent`) on the Power row:

| Input | Before | After |
|---|---|---|
| `End` | Extra High (3) | Extra High (3) |
| `ArrowRight` | Extra High (3) | Pro (4), "Pro, 5 of 5." |
| `ArrowLeft` | Pro (4) | Extra High (3) |
| click on the row at the Pro mark (919, 668) | Extra High (3) | Pro (4) |

Pro was selectable on this account. The text "Locked, opens access options" and "Usage limit reached" sits in a hidden part of the menu at every level, so its presence in the failed runs' details says nothing about Pro being locked.

The run history dates the change: the last `extended-pro` success was run `301d75f1` (2026-12-11 04:35, `mode_power_active`, label "Pro"); from 2026-12-13 08:50 runs `43a972e2`, `c5e48a5f`, `a03e998d`, `3993d1ce` and `23a019b5` failed before Send.

## Changes

| Change | Checked by |
|---|---|
| The power track is the Power row around the thumb (`modePowerTrack` in `chatgpt-ui-primitives.mjs`), else the nearest horizontal ancestor above the thumb | On the live menu, the helper returned the Power row, and the controller's click points for the five levels (716, 766, 817, 867, 918) fell within 1 px of the marks (715, 766, 817, 868, 919). A stub test fails on the old lookup |
| The keyboard step presses one arrow per level, never `End` or `Home` | Live key test above; the stub test fails when `End` is pressed for Pro |
| When the power path gave up and the menu fallback ended on a trigger or option click, the error names `mode_power_click_ineffective` instead of that click | Stub test |
| The response wait reloads the conversation page when generation has ended and nothing completing has appeared for 30 s, on a ChatGPT conversation URL, at most twice per wait (`renderReloads`, and `renderReloadFailure` when a reload fails, in `responseDebug`). It navigates and waits for the new document only, with no readiness check, so a page without a prompt cannot mark the run blocked; it reloads only with time left for a full navigation; and it never reloads a reply showing only a progress label such as "Pro thinking". Image and Deep Research runs are left out | Stub tests: the reply is read after one reload, on a plain and on a durable wait; a reply that never renders stops after two reloads; a failed reload is recorded and the run is never marked blocked; a progress label is not reloaded. The first two fail with the reload removed, the last with its guard removed |
| The conversation read's first-message wait also holds while every mounted message node is empty, read with the capture's own text reader (bounded, 10 s by default) | Stub test; fails when the wait counts nodes only |

Checked live after the change, on the app restarted from it: two reads of the same conversation through MCP, `complete`, 8 messages, the same hash (`95d6b2b6`).

Not checked live: an `extended-pro` query end to end, and the reload on a real unrendered reply. Both need a send. Whether ChatGPT keeps generating across a page reload is also not known, which is why a progress label is not reloaded.
