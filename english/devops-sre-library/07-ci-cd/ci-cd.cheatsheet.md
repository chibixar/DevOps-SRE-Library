# CI/CD — Cheatsheet

## CI vs Continuous Delivery vs Continuous Deployment

| | CI | Delivery | Deployment |
|---|---|---|---|
| Human gate before prod | N/A | Yes | No |
| Auto-deploys to prod | No | No | Yes |

---

## DAG vs Stage-Sequential Pipelines

| | Stage-sequential | DAG (`needs:`) |
|---|---|---|
| Granularity | Stage-level | Job-level |
| Parallelism | Coarse | Fine-grained |

---

## Test Pyramid

| Type | Speed | Scope | Placement |
|---|---|---|---|
| Unit | Fastest | Single function, mocked | Every commit |
| Integration | Moderate | Multiple components | Every commit/MR |
| E2E | Slowest | Full system | MR/pre-deploy gate |
| Contract | Fast-moderate | API compat | MR |
| Smoke | Fast | Minimal sanity | Post-deploy |

---

## Release Strategy Trade-offs

| Strategy | Rollback speed | Resource overhead | Blast radius |
|---|---|---|---|
| Rolling | Moderate | Low | Grows with progress |
| Blue-green | Instant | High (2x) | Zero (pre-cutover) / full (post) |
| Canary | Fast | Low-moderate | Minimal (% of traffic) |

---

## Branching Strategies

| Strategy | Model | Trade-off |
|---|---|---|
| Trunk-based | Short branches, frequent merge, feature flags | Fast feedback, needs discipline |
| GitFlow | Long-lived develop/release/hotfix | More structure, merge overhead |
| GitHub Flow | Feature branch -> PR -> merge -> deploy | Simple, assumes CD capability |

---

## DORA Metrics

| Metric | Definition | 2021 "elite" (tiers dropped in 2025) |
|---|---|---|
| Deployment frequency | How often to prod | Multiple times/day |
| Change lead time | Commit to prod | < 1 hour |
| Failed deployment recovery time | Recover from a failed deploy (formerly MTTR) | < 1 hour |
| Change fail rate | % deploys needing immediate fix | 0-15% |
| Deployment rework rate | % unplanned, incident-driven deploys | not measured then |

---

## Commands/Config Quick Reference

| Pattern | Purpose |
|---|---|
| `FROM node:24@sha256:...` | Pinned digest, reproducible build |
| `cache: {key: {files: [lockfile]}}` | Dependency cache keyed by lockfile hash |
| `when: manual` | Human-gated deploy trigger (Delivery) |
| `rules: if: $CI_COMMIT_TAG` | Tag-triggered deploy |

---

## Gotchas (one-liners)

- "CD" ambiguously means Delivery OR Deployment — always disambiguate.
- Pin base images by digest, not mutable tag, for reproducible builds.
- Build once, promote the SAME artifact through environments — never rebuild per environment.
- Ice-cream-cone anti-pattern (mostly E2E, few unit tests) = slow, brittle pipelines.
- Secrets leak via `echo`, `set -x`, or process args visible in `ps aux` on shared runners.
- Fork-based PRs must run in a restricted/no-secrets context.
- Flaky tests train engineers to retry-and-ignore, masking real failures.
- Optimizing deployment frequency alone, without change fail rate/recovery time, can hide declining reliability.
