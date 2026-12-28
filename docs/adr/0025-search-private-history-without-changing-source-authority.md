# ADR 0025: Keep search separate from conversation evidence

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

[Offline exports](0024-export-saved-history-without-starting-desktop.md) preserve versions of one conversation with different replies to the same question. A rendered read can also survive when a structured snapshot is unavailable. Headings inside Markdown cannot prove where turns start. The registration lacks a profile and a guarantee of completeness.

## Decision

Build a private index from one verified manifest. Preserve occurrence-level references and pair turns within the same version. A checked destination can supply a Project ID. A starting link alone cannot. Keep registered reads in a separately requested, unassigned index. Apply deletion and disabling checks across profiles when building it. Search never adds a library entry.

Literal retrieval works without a model. An optional offline encoder can rank other passages as candidates. A similarity score grants no authority to assign identity, infer a reply or assert that the requested fact exists.

## Consequences and revisit triggers

An index is another sensitive historical copy that survives changes to live state. Returning an archived file path still requires a fresh digest check. Revisit unassigned reads if a receipt proves profile, lifetime, completeness and turn boundaries. The rules are exercised by [history index tests](../../tests/history-index.test.mjs) and the [bilingual comparison](../token-cost-paths.md#search-an-offline-history-copy).
