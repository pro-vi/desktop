# Reading an older ChatGPT conversation by its saved link

On 2026-12-27, Agentify Desktop `746dfe5` opened one older conversation on the signed-in ChatGPT surface. The local inventory had a tentative Project link and no transcript for that chat.

## Procedure

1. Restart an idle Desktop. In a new tab, call `agentify_read_conversation` once with the reader’s plain `/c/<id>` address and `maxChars: 1`. Send no prompt.
2. Compare the returned conversation and Project IDs with the inventory. Reopen the Markdown file and check its byte count, character count and SHA-256 against the response. Check the matching entry in the artifact index.
3. Close the test tab. Call `agentify_query_transcript` for the same identity with `refresh: "never"`.

## Observations

ChatGPT served a Project URL with the requested conversation ID. Its Project ID matched the tentative association after removing the name from the URL. The tab showed no block when checked before closing.

The reader reported `complete: true` and `previewTruncated: true`. The owner-only Markdown file contained both the question and the reply. The counts and checksum matched. The artifact index recorded the same path, checksum and served URL.

The offline query returned `transcript_no_complete_snapshot`. The saved Markdown file remained available. A successful conversation read alone did not make this chat searchable through the Transcript Library.

This check covers one rendered conversation. It does not establish how many other saved links still work, whether all branches were present or whether attachments can be retrieved.
