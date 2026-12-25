# First live read of Gemini's chat list

- **Date:** 2026-12-25
- **Status:** passed at the first attempt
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

## Not settled

- Which row form the page uses. A structure report comes only with a refusal.
- What a pinned chat looks like: either the account had none, or the page marks them in a way the tool does not know.
- An account slot other than 0, a closed sidebar, and a chat with a Gem.
