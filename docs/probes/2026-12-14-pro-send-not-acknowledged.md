# Pro Send Not Acknowledged

- **Date:** 2026-12-14, from 18:20 PST
- **Status:** Cause found the same evening from the next run's record: ChatGPT's "Pro consumes usage faster" dialog held the send ([Cause](#cause-from-the-next-runs-record-and-chatgpts-script-1855-pst)); the send now answers it with "Got it". No prompt was sent by this probe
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

So the controller found the right control and the page's own flags allowed the send; the refusal came later in ChatGPT's send path or from its server, and nothing in the records says which. Superseded by [Cause](#cause-from-the-next-runs-record-and-chatgpts-script-1855-pst): the send path held it behind a dialog.

Two guesses are not supported: a confirmation or usage dialog was not on the page after the failure, and the composer was not replaced (the same draft was there, at the same length). The first is superseded by [Cause](#cause-from-the-next-runs-record-and-chatgpts-script-1855-pst): the dialog was on the page during the next run's send and gone by the time a page was read.

## Blocking requests instead of sending

A Send click with ChatGPT's API requests blocked would show whether the page starts a request at all. Request interception on the DevTools browser target (`Fetch.enable` with `*`) did not see a `GET /backend-api/me` made from the page's shared worker (`app-data-worker`), which reached the server and returned 200. A blocked send cannot be guaranteed this way, so Send was not pressed.

## Changes

| Change | Checked by |
|---|---|
| Every read of the send wait also collects the visible alert, alert-dialog, dialog, status and toast texts (160 characters each; one-pixel screen-reader text, a node inside one already kept, and any node holding a text field are skipped, so typed text is not quoted) and keeps what the last read showed: path, composer length, the Send control's label and disabled state, the stop-control count. `send_not_triggered` carries the page state as `sendDebug.page` and the latest five distinct notices as `sendDebug.notices` | Stub test: with a status line that changes on every read, a toast shown after the first Enter and cleared by the next key is still among the five notices when every route has failed, the last notice is the last read's, an alert holding a draft in a text field is not quoted, and `page` names the composer length and Send. Fails on copies that keep only the last read's notices, keep the first five, quote a node holding a text field, or carry no page state |
| The run record keeps `sendDebug`; the MCP run summary prints it on a run that did not succeed | HTTP stub test: the run from `/runs/list` and the saved run file both hold it. Fails on a copy whose finalize step drops it |

Not checked: a send at Pro, or at any level, on the page as it was on 2026-12-14 evening; the model slug of a 6.3 Astra Pro answer.

## Cause, from the next run's record and ChatGPT's script (18:55 PST)

The resend (run `f054c823`, the same 10,814-character prompt, Pro confirmed, "Prompt not sent") was the first on the new recording. Its `sendDebug.notices` held one dialog: "Pro consumes usage faster … Pro thinks more to help with challenging tasks, so you may reach your usage limit sooner. Adjust effort Got [it]", with Send enabled and the prompt still in the composer (`sendDebug.page.promptLen` 10,814). The first two runs' records hold no notices, so that the dialog held them too is likely, not seen.

ChatGPT's script for that dialog was in the app's HTTP cache (`ProUsageWarningDialog` in chunk `752642.257b846db3`, and the submit guard that opens it in chunk `109308.5d46339d39`), read without loading a page. The composer's submit opens the dialog when the selected model is a work model at `ultra` effort on the merged model picker and the browser holds no `pro-usage-warning-acknowledged/<account>/<user>` flag. While the dialog is open, any further submit returns at once without sending. The dialog's answers:

| Answer | What the page does |
|---|---|
| "Got it" (focused when the dialog opens) | stores the flag and sends, if the composer text, the conversation and the selected model are unchanged since the dialog opened; otherwise cancels, and the next submit opens the dialog again |
| "Adjust effort" | opens the model picker; nothing is sent |
| the dialog closed any other way | the send is cancelled |

So the form submit opened the dialog and held the send. The click at Send's centre, which lies outside an open dialog, most likely closed it and cancelled the send; that an outside click closes it is inferred from its `onOpenChange` handler, not observed. Why none of the later Enter presses confirmed it, with "Got it" focused when the dialog opens, is not known.

## Change: answer the dialog with "Got it"

Every read of the send wait now looks for a visible dialog whose text holds "Pro consumes usage faster" and presses its "Got it" button. The wait presses it at most once per send, because a second press would confirm whatever changed under the dialog, then waits at least 5 s more for the send. "Adjust effort" is never pressed, so the selected level stays. Both labels are matched in English only; in another UI language nothing is pressed and the send fails as before. The run record says `sendDebug.proUsageWarning: { pressed }` whenever the dialog was seen: on a successful run as well as a failed one, where `pressed: false` means the dialog had no "Got it" button. Once a press is accepted, the profile holds the flag and the dialog does not open again for that account; a new or cleared profile sees it once more.

| Checked by | Fails on a copy that |
|---|---|
| Stub test: a submit opens the dialog, and "Got it" sends; the send is acknowledged after the form submit, with no other route tried and "Adjust effort" never pressed | never presses "Got it"; presses the dialog's first button; drops the further 5 s |
| Stub test: a dialog whose confirm is labelled otherwise is left alone and named in the failure record | presses the dialog's first button; drops `proUsageWarning` from the record |
| Stub test: a "Got it" that does not send (the page changed under the dialog) is pressed once, though every later route opens the dialog again | presses "Got it" on every read; never presses it; drops `proUsageWarning` from the record |
| HTTP stub test: a successful run whose answer carries `sendDebug.proUsageWarning` keeps it on the run record and the saved run file; a run without it has no `sendDebug` | drops it from the success outcome |

Not checked: a live send through the dialog, which needs Provi's consent under this repo's live-probe rule; the sender's resend on this commit is the check, and its record's `sendDebug.proUsageWarning.pressed` says whether the press happened. The controller's one line that copies the press into a successful answer's metadata has no stub test of its own. No test covers a dialog that appears only after a route's wait has ended; the next route's wait then finds it, unless that route is the click at Send's centre, which would close it as above.
