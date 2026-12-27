# ADR 0024: Export saved history without starting Desktop

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

An agent needs to copy a local profile without contacting a provider or putting conversation text in model context. Ordinary MCP reads can start Desktop through `ensureDesktopRunning`. A new MCP handler would have to resolve the caller's state directory and isolate a long file operation from other clients. Copying the entire state directory would include other profiles, forgotten records and application state.

## Decision

Run `export-history` in the foreground through the Node launcher. Resolve the caller's state directory once. Read the persisted stores through their own parsers without running startup recovery. Keep ZIP selection and import separate. Only committed records in the chosen profile can contribute.

Publish a private plaintext directory. Keep the evidence for each distinct version, request, verified answer, imported record and local file. A matching chat ID alone cannot restore material after a forget. Recheck source revisions and staged files before publishing. Reopen the copy and verify its members before returning the manifest path.

Return one JSON line with counts or a fixed failure reason. A successful copy describes the eligible local records. Account and attachment coverage remain unknown.

## Consequences

The caller needs shell access and disk space for an independent copy. A later forget leaves prior copies intact. Changes after the observation cutoff can appear in the next export. Verification requires additional local reads but keeps the response size dependent on counter widths and the manifest path.

## Revisit triggers

Reconsider the entry point if an MCP-only consumer needs export and can provide equivalent caller isolation, cancellation and offline startup guarantees. Reconsider coverage only with a source that can establish the complete set for a profile.

## References

- `runHistoryExport`, `exportHistory` and `resultFor` own dispatch, publication and reporting.
- [Archive tests](../../tests/history-export.test.mjs) check selection, byte identity, interruption and concurrent publication.
- [Offline comparison](../../scripts/e2e-history-export.mjs) checks process isolation and [measures context cost](../token-cost-paths.md#copy-saved-chatgpt-history-offline).
