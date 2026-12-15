# Pro Send Not Acknowledged

- **Date:** 2026-12-14, from 18:20 PST
- **Status:** Cause not found. Recording added so the next unacknowledged send names what the page showed. No prompt was sent
- **Surface:** ChatGPT web UI in Agentify Desktop's authenticated Electron session. The failed runs' tabs were read through `/read-page` and the app's `/status` before a restart; afterwards the page was read over a local DevTools port (`--remote-debugging-port=9339`, 127.0.0.1 only) on a hand-started Electron, as in the [six-level slider probe](2026-12-14-six-level-power-slider.md). No run was in flight when the app was stopped (`activeQueries` empty, `inflightQueries` 0, no `running` entry in `/runs/list`)
- **Consent:** none for a send, so Send was never pressed

## Question

The first two `extended-pro` queries after the [six-level slider fix](2026-12-14-six-level-power-slider.md) (runs `22a0f3ec` and `4882eb6f`, new chats in the default project, a prompt of 10,814 characters with one packed file) confirmed Pro before Send (`mode_power_active`, "Pro", `powerIndex` 5) and then failed about 17 s after starting with "Prompt not sent", detail "The provider UI never acknowledged the send action." No conversation was created. No ChatGPT query had sent since 07:38 PST that day, so these were the first sends to reach Send on the page that changed during the day, at any mode.

## What the runs did

The run records held no send detail: the controller's `sendDebug` reached the outcome but neither the finalize step nor the run store kept it. The app's in-memory `/status` (`runtime.lastOutcomes`) still had it, the same for both runs:

| Field | Value |
|---|---|
| Control chosen | a visible, enabled `button[type="submit"]` labelled "Send", inside the composer's form (162 candidates) |
| Composer | 10,814 characters at choose time |
| Routes tried, none acknowledged | `form.requestSubmit(Send)`, a click at the button's centre ((1010, 274) and (1010, 363)), the form submit again, then Enter, Cmd+Enter and Alt+Enter with the prompt focused |
| Stop control before Send | none |

Two minutes later the first run's tab still showed the full prompt in the composer, the model button read "6.3 Astra Pro", and the page text held no dialog or notice.

## The page, read without sending

After the restart a new tab on the same project restored the failed run's draft (10,814 characters) with "6.3 Astra Pro" selected: ChatGPT keeps the draft and the model choice per project. Read over DevTools:

- The prompt is labelled "New chat in <project>" under a header reading "Switch mode, current mode: ChatGPT": the Chat surface.
- Send is `button[type="submit"][aria-label="Send"]` at (992, 345, 36 × 36), centre (1010, 363), where the second run clicked. No dialog, menu or alert is open; `body` has no `pointer-events` override.
- The React props on the Send button's components say the page will submit: `canSubmit: true`, `sendDisabled: false`, `blockedReason: null`, action `{ kind: "send", disabled: false }`, selected model `{ slug: "gpt-6.3-astra-wm", thinkingEffort: "ultra" }`. Send's click handler calls the composer's submit function with the composer's text unless it is a stop action, a startup send is pending, or one of `sendDisabled` and `renderOwnSurface` is set (none is, on this page); the form's submit handler calls the same send path.

So the controller found the right control and the page's own flags allowed the send; the refusal came later in ChatGPT's send path or from its server, and nothing in the records says which.

Two guesses are not supported: a confirmation or usage dialog was not on the page after the failure, and the composer was not replaced (the same draft was there, at the same length).

## Blocking requests instead of sending

A Send click with ChatGPT's API requests blocked would show whether the page starts a request at all. Request interception on the DevTools browser target (`Fetch.enable` with `*`) did not see a `GET /backend-api/me` made from the page's shared worker (`app-data-worker`), which reached the server and returned 200. A blocked send cannot be guaranteed this way, so Send was not pressed.

## Changes

| Change | Checked by |
|---|---|
| Every read of the send wait also collects the visible alert, alert-dialog, dialog, status and toast texts (160 characters each; one-pixel screen-reader text, a node inside one already kept, and any node holding a text field are skipped, so typed text is not quoted) and keeps what the last read showed: path, composer length, the Send control's label and disabled state, the stop-control count. `send_not_triggered` carries the page state as `sendDebug.page` and the latest five distinct notices as `sendDebug.notices` | Stub test: with a status line that changes on every read, a toast shown after the first Enter and cleared by the next key is still among the five notices when every route has failed, the last notice is the last read's, an alert holding a draft in a text field is not quoted, and `page` names the composer length and Send. Fails on copies that keep only the last read's notices, keep the first five, quote a node holding a text field, or carry no page state |
| The run record keeps `sendDebug`; the MCP run summary prints it on a run that did not succeed | HTTP stub test: the run from `/runs/list` and the saved run file both hold it. Fails on a copy whose finalize step drops it |

Not checked: a send at Pro, or at any level, on the page as it was on 2026-12-14 evening; the model slug of a 6.3 Astra Pro answer.
