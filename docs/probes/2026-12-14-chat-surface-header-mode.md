# Chat Surface Read From the Header Mode Switch

- **Date:** 2026-12-14, from 16:49 PST
- **Status:** Fixed and checked on the live page through the app's own readiness check. No prompt was sent, so the query journey has not run end to end on the fix
- **Surface:** ChatGPT web UI in Agentify Desktop's authenticated Electron session, read over a local DevTools port (`--remote-debugging-port=9339`, 127.0.0.1 only) on a hand-started Electron, as in the [search-unit probe](2026-09-26-search-unit-markup-probe.md). No run was in flight when the app was stopped for it (`activeQueries` empty, `inflightQueries` 0, no `running` entry in `/runs/list`)
- **Consent:** no prompt was sent. The header's mode menu was opened once to read its items and closed with Escape; no item was chosen

## Question

From 16:35 PST every ChatGPT query from one caller failed about 25 s after it started with "Chat mode required" (runs `0477b430`, `b84da7c0` at `extended-pro`, `1b54665c` at `none`), each on a new key routed to the default project page. The record said only "Agentify sends only in Chat. Use a Chat conversation or start a new one."; it named no check. The last queries that reached ChatGPT finished at 04:59 (a new project chat at `extended-pro`) and 07:39 (an existing project conversation at `thinking`).

## The page

| Page | Prompt (`role="textbox"`) `aria-label` | `[aria-label="Composer mode"]` | Header button |
|---|---|---|---|
| `https://chatgpt.com/` | Ask ChatGPT | none | `Switch mode, current mode: ChatGPT` |
| default project page (`/g/g-p-…/project`) | New chat in Agentify | none | `Switch mode, current mode: ChatGPT` |
| existing project conversation (`/g/g-p-…-images/c/…`) | Ask ChatGPT | none | `Switch mode, current mode: ChatGPT` |

The header button is a Radix menu trigger (`aria-haspopup="menu"`) at the top left of the page, 112 × 32 px. Its menu has two `menuitem` rows: "ChatGPT — Create, learn, and explore" and "Codex — Build, debug, and ship". The composer's Chat/Work group that `chatgptComposerSurface()` read since 2026-10-07 is gone from all three pages.

With no group, the check fell back to the prompt's label, which it accepted only as "Ask ChatGPT", "Message ChatGPT" or "Ask anything". A new chat in a project is labelled "New chat in <project>", so it returned `chat_surface_unconfirmed` and the send stopped before the prompt was typed. Pages labelled "Ask ChatGPT" still passed, which is why the 07:39 query in an existing conversation succeeded.

## Changes

| Change | Checked by |
|---|---|
| With no Chat/Work group, the surface check reads the header button's current mode. A mode other than `ChatGPT` is refused as `chat_surface_required`. Under a `ChatGPT` header, a prompt labelled "New chat in <project>" counts as Chat, but only when the page has no Chat/Work group at all, visible or not: the header chooses between ChatGPT and Codex, not Chat and Work, so it does not confirm Chat alone, and any other label stays `chat_surface_unconfirmed`. The Chat labels accepted before ("Ask ChatGPT", "Message ChatGPT", "Ask anything") still confirm. A Work label is refused first, now matched as a prefix ("Work with ChatGPT…") | On the live project page, after restarting the app from the change, `/ensure-ready` returned `{ active: true, reason: "chat_surface_confirmed", mode: "chatgpt", composerLabel: "New chat in Agentify" }`; the home page returned the same with "Ask ChatGPT". Stub tests: a new project chat under a ChatGPT header is confirmed and a query sends; a Codex header is refused; a project chat with no header stays unconfirmed and names its label; a Work label under a ChatGPT header is refused; an unknown or empty label under a ChatGPT header stays unconfirmed; a project label beside a hidden Chat/Work group stays unconfirmed. The first four fail on the previous check; the last three fail on a version in which the ChatGPT header alone confirmed Chat |
| The surface result carries what it read, `mode` and `composerLabel`, and a "Chat mode required" record's `detail` ends with the reason and those values, for example `(chat_surface_unconfirmed; composer=New chat in Agentify)` | Stub test through HTTP `/query` and `/runs/get`; fails on the previous mapping |
| Compatibility map entry `controller-dom-062` (`composer-surface-mode-switch`) for the header button | Map contract tests |

Not checked live: a send on a new project chat, at any mode. Pro selection on today's page was not looked at; the 07:39 query confirmed `thinking` from the closed model button's "Medium", and during this probe that button read "6.2 Sol Medium".
