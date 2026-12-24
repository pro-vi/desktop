# ADR 0012: CI on the Household Tart Runner Is the Check of Record

- **Status:** Accepted
- **Date:** 2026-09-18
- **Amended:** 2026-12-24 (CI installs without scripts; see "Amendment")
- **Deciders:** Agentify Desktop maintainers and the 2026-09-18 build session; one ChatGPT Pro extended consult (run `a62da830`)
- **References:** `docs/gate/2026-09-18-ci-revival.md`, `docs/gate/2026-09-18-clean-environment-acceptance.md`, plan `2026-09-18-001`, `CLAUDE.md` "Canonical gate"

## Context

Nothing machine-enforced a green main: the inherited `ubuntu-latest` workflow had produced zero runs on any main push since 2026-05-18 (workflow active, Actions enabled, cause unnamed), and the discipline was "the agent remembers to run `npm test`".

## Decision

Every push to `main` runs the suite on the household Linux Tart VM (`[self-hosted, Linux, ARM64, tart]`, Node 24, `npm ci --ignore-scripts && npm test`). A revision is verified only by a green run for its exact SHA — missing, queued, canceled, or overdue evidence does not verify it, and work that depends on a push is not done until that run is green or the push is explicitly recorded unresolved. Triggers are push-to-main plus `workflow_dispatch` (the no-fire diagnostic path: dispatch works even when push delivery does not, separating trigger delivery from runner pickup). No `pull_request` trigger, because this repo takes no PRs. (Corrected 2026-12-23: this sentence used to say the missing trigger keeps a fork's code off the shared household runner. It does not, since a fork's PR can add its own workflow with the same runner labels. The protection is the repo's Actions setting "Require approval for all external contributors", `approval_policy: all_external_contributors`, set on 2026-12-23; before that only first-time contributors needed approval.) The workflow's token is read-only. No concurrency group — nothing to supersede without PRs, and a ref-keyed group replaces pending runs even with cancel-in-progress off; every SHA keeps its run.

## Rationale

Rejected: GitHub-hosted `ubuntu-latest` (the dead config — hosted minutes cost, delivery unproven over four months); PR-required branch protection (contradicts the direct-to-main solo model — the gate is post-push detection, stated honestly, not prevention); a git pre-push hook as enforcement (untracked, per-clone, invisible to other machines — documented as an optional convenience); an in-band missing-run watchdog (every runner shares the laptop, so it is blind to exactly the failure it would guard; deferred until a second host exists).

## Consequences

Positive: a red suite is machine-visible on main within minutes of a push; a planted defect is detected through the real path (receipt linked above); the first Linux runs caught two latent suite defects the dev Mac had never surfaced.

Negative: runs queue up to 24h while the laptop sleeps; the two visual-proof tests skip on display-less CI and keep their macOS-local venue (GUI CI lane deferred in `BACKLOG.md`).

## Revisit Triggers

- A second CI host exists (`nas/ROADMAP.md` Phase 6, the Mac Mini) — revisit the watchdog deferral and the queue-lag tolerance.
- The runner's download speed from GitHub rises enough for the npm cache to restore in seconds. The cache was removed on 2026-12-23: in the six runs before, the restore timed out every time, the Node setup step took 301 to 461 s, and `npm ci` without the cache took 17 to 48 s in five of them and 175 s in one.
- GUI-test evidence is needed in CI — xvfb on `ci-linux` or a per-repo `ci-macos` lane (`BACKLOG.md` entry with the family precedent).

## Amendment: 2026-12-24

CI installs with `npm ci --ignore-scripts`, so a run no longer depends on downloading Electron's binary.

Until then it did. npm 11.19.0 on the runner names unreviewed install scripts in a warning and still runs them, so `electron`'s own script installed the binary. `npm ci` took four minutes in the first run with 39.8.10 and 10 to 23 s in four later ones, which fits one download and the runner's cache afterwards (inferred from the times). The tests needed it, because Electron 39's package throws when it is loaded without its binary, and `electron-browser-backend.mjs` loaded it. The first run with 45.8.2 spent eight minutes on the download and failed before any test.

Electron 45's package starts that download when it is loaded without its binary, so no module that a test runs loads it now: the entry, which runs inside Electron, hands over the window class. The other install script among the packages belongs to `electron-winstaller` and concerns Windows. A lane that launches the real renderer needs `npm run prepare` after the install.
