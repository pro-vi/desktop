# First live reads of Gemini's chat list

- **Date:** 2026-12-25
- **Status:** the list was read right at the first attempt; an old page was not loaded again until `4c6bdbf`
- **Surface:** the signed-in Gemini page in Agentify Desktop, application revision `ef9ff4f`, Electron 45.8.2, through the shared MCP server with the `core` tools

## Question

`agentify_list_conversations` was built from other people's public code for the page. Does it read the real sidebar, and does a link it returns open the chat it names?

## Procedure

1. With no list tab open, `POST /conversations/list` with `limit: 100`. A filter kept counts, positions and the form of the links, and dropped every title.
2. The same call again, then `agentify_list_conversations` through MCP with `search` set to the title of a test chat made an hour earlier.
3. `agentify_read_conversation` with the `chatUrl` from that reply.

Nothing was sent to Gemini, and no private title was recorded.

## Observations

- 30 chats, all with a title, 30 different links of the form `/app/<16 hexadecimal digits>`, positions 1 to 30. The first call took 3 s and opened one tab, and the later calls used the same one.
- `unreadablePositions` was empty and `latestMayBeLeftOut` false. `mayBeIncomplete` was true, because the sidebar scrolls.
- The test chat, the newest one known, stood at position 1. `search` found it as the only one of 30.
- `agentify_read_conversation` returned it complete, with both turns, at the same address.
- `pinned` was null for every chat, and no row gave a date.

## An old page was not loaded again

A page older than a minute should be loaded again before it is read. At a later call on `ef9ff4f` the reply said that the page was 28 minutes old. The tab showed Gemini's start page, without a sign-in, a check or terms, so of the conditions for a new load only one can have failed: any text in the prompt box counted as a person's draft. The box itself was not seen.

`4c6bdbf` keeps such a page only while its window has the focus as well. On that revision, two calls 80 seconds apart each came from a page 2 seconds old, with 30 chats, all with a title and a link of their own.

## The form of the rows

`POST /conversations/list` with `report: true` on `4c6bdbf`, of which only `structure` and counts were kept:

- 30 `div[data-test-id="conversation"]`, all visible, each with a `conversation-title`, an `actions-menu-button`, one link `/app/<id>` and one attribute `data-conversation-id="c_<id>"`. How they are nested is not in the report.
- No `conversations-list` or other known list element around them, and no folded section.
- No link to a chat outside the rows, and no second copy of the list.

## Not settled

- What a pinned chat looks like: either the account had none, or the page marks them in a way the tool does not know.
- An account slot other than 0, a closed sidebar, and a chat with a Gem.
