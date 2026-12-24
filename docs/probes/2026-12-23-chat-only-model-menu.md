# Chat-Only Model Menu and Temporary Chat URLs

- **Date:** 2026-12-23, UTC
- **Status:** Fixed and checked live, except the changes for a limited account, which are checked by stub tests only. The `extended-pro` message was sent before the second fix below, so no Pro run has finished `success` on the final code
- **Surface:** ChatGPT web UI in Agentify Desktop's Electron session. The menu was read over a local DevTools port (127.0.0.1 only) on a hand-started Electron, as in the [search-unit probe](2026-09-26-search-unit-markup-probe.md), with no run active. The app was then restarted without the port for the sends
- **Consent:** one `extended-pro` and one `thinking` message, approved by the owner. The one message to the limited account, with mode `none`, was approved by the owner separately. The account's level and model were changed for the checks and put back on Latest, Medium

## Question

Every `extended-pro` query failed before Send with `picker_confirmation_failed` (`slider_missing:menu=true:trigger=true:viewToggle=false:models=4`), while option discovery on the home page found a slider.

## The menu

The home page and a project page serve the same menu; the page was not the cause. Its root reads `data-merged-picker="false"` (the 2026-12-14 menu read `"true"`).

| Model | Levels, as the status line names them |
|---|---|
| Latest | Instant, Medium, High, Extra High, Pro |
| GPT-6.2 | Instant, Medium, High, Extra High |
| GPT-6 | Instant, Medium, High, Extra High, Pro |

GPT-5.6 was listed and not opened. At Latest's fifth level the status line reads "Pro, 5 of 5." and the menu labels the model `gpt-6-pro`. The closed button's `data-selected-reasoning-effort` reads `medium` at that level, so it is no evidence of Medium.

The model list has no control that leads back to the slider: `data-model-picker-view-toggle` sits in the slider view, which is inert while the list shows. Choosing the model already checked leads back and changes nothing.

The page keeps the last view for a while after the menu closes. Closed from the model list and reopened after 0 to 300 ms, the menu showed the list; after 400 ms it showed the slider. Selection closed the menu from the list after reading the models and reopened it about 150 ms later, so it found four models, no slider and no toggle. Running the selection on both pages gave the runs' exact error.

## The temporary URL

The `extended-pro` message (run `d8ec2f98`) confirmed Pro, was sent, and then failed with `invalid_provider_conversation_id`. The tab's URL was `/g/<project>/c/local-chatgpt%3A<uuid>`; the same tab later read `/g/<project>/c/<uuid>`. The app took the first for a conversation.

## Changes

| Change | Checked by |
|---|---|
| Discovery returns to the slider before it closes the menu, and selection returns to it when a menu opens on the list | Live on both pages; stub tests |
| A level is selected by the name the status line gives for the thumb's own position. Where levels are unnamed, the thumb is moved until the page names the requested one. No name, or no such level, fails before Send, and a level that is not there leaves the slider where it started | Live: Pro, Medium, Instant, Extra High; `light` on Latest and Pro on GPT-6.2 refused. Stub tests, including a slider whose top level is not Pro |
| `Latest` is treated as the entry that pins no model, as `Default` is; an exact model label wins over a partial one (`GPT-6` matched `GPT-6.2` first); a model click that does not land fails | Live: from GPT-6.2 to Latest, and GPT-6 by name. Stub tests |
| On a menu not merged with Work, levels are on Chat; `extended-pro` no longer requires Work | Live answers below; stub tests |
| A `local-chatgpt` URL names no conversation. A finished answer waits up to 15 s for the real one | Live `thinking` run; a controller test that gives the run's exact error without the change |

## Answers

| Mode | Level confirmed before Send | `model_slug` on the answer | Run |
|---|---|---|---|
| `extended-pro` | Pro, 5 of 5 | `gpt-6-pro` | `d8ec2f98`, `error` after Send; slug read from the conversation's record afterwards |
| `thinking` | Medium, 2 of 5 | `gpt-6-2-thinking` | `25f594c0`, `success`, `modeVerification: "observed"` |

## The menu of a limited account

On 2026-12-24 UTC (04:57 to 05:02), at `cac6799`, the same account got another menu. It was read once with `agentify_provider_options`, and four queries were tried. That ChatGPT was limiting the account is inferred from this menu and the answer's slug; no text saying so was read.

What the page gave: an enabled row "Add credits" listed with the models, GPT-6.2 Sol selected, GPT-6.3 Astra and GPT-6.1 Terra disabled, no `Default` or `Latest`, and a slider of four positions whose status line named the current one Instant. `data-merged-picker` was not `"false"`; whether it was `"true"` or absent was not recorded. The levels that reading listed under each model came from Agentify's own table, not from the page.

| Requested mode | Result at `cac6799` |
|---|---|
| `extended-pro`, `thinking` | Refused before Send, `level_not_on_slider`: the page never named Pro or Medium. That the slider stayed up while every position was tried is inferred from the time: 7 s or more longer than the `instant` refusal, which moves nothing |
| `instant` | Refused before Send, `surface_incompatible_with_model`: Agentify assumed an unknown menu's levels are on Work, although Instant was selected |
| `none` | Sent and answered; `model_slug`, `resolved_model_slug` and `requested_model_slug` all read `gpt-instant-fallback`, with no `thinking_effort` |

The changes that followed are in [ADR 0021](../adr/0021-discoverable-multi-provider-picker-and-surface-control.md#amendment-2026-12-23) and are checked by stub tests only.

## Not checked

- On the limited account's menu: the markup of the "Add credits" row and of the disabled rows, whether the page states the limit anywhere, what the closed slider positions do when clicked, and any query on the changed code.
- The answer slug of High, Extra High and Instant on this menu.
- How long a temporary URL can last. An answer that outlives the 15 s wait is saved with its mode unverified.
- The merged six-level menu on the changed code, beyond its stub tests: the account no longer serves it.
