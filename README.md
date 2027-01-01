# DevOps / SRE Knowledge Library

A vendor-neutral, markdown-based DevOps/SRE reference library for revision and interview
preparation. Built for a practicing SRE/DevOps engineer who wants dense, accurate reference
material — not a tutorial, not marketing copy, not a certification course.

Available in two languages, each a complete, independent copy of the same library:

- 🇬🇧 **[English](english/devops-sre-library/00-meta/index.md)**
- 🇷🇺 **[Русский](russian/devops-sre-library/00-meta/index.md)**

> **Best way to browse (especially `interview/` tap-to-reveal Q&A):**
> - 🌐 **Web (GitHub Pages):** **[chibixar.github.io/DevOps-SRE-Library](https://chibixar.github.io/DevOps-SRE-Library/)** — full-text search, dark mode, and interactive tap-to-reveal interview callouts.
> - 💎 **Local (Obsidian):** Open `english/devops-sre-library` or `russian/devops-sre-library` (or the repository root) as an Obsidian vault (`interview/*.interview.md` uses native Obsidian `> [!question]-` foldable callouts).

## How this library is organized

Every topic ("theme") lives in its own numbered folder (`01-linux-systems`,
`02-networking`, ... `18-identity-access`) and is split into up to three tiers:

| Tier | File pattern | Purpose |
|---|---|---|
| **Tier 1** | `<theme>.md` | Comprehensive revision document. Table of contents, conceptual explanations, command/config snippets, comparison tables, "gotchas," production-failure notes. This is the file to read start-to-finish once, then revisit section by section. |
| **Tier 2** | `<theme>.cheatsheet.md` | Strict condensation of Tier 1 — tables only, no prose. The "30 seconds before the interview" file. |
| **Tier 3** | `deep-dives/*.deep-dive.md` | Mastery-level internals: worked examples, protocol walkthroughs, edge cases. Optional reading, no length limit. Only exists for topics that genuinely warrant going beyond interview depth. |

Each language edition also has a `00-meta/` folder with three cross-cutting files:

- **`index.md`** — the full link tree: every theme's Tier 1/Tier 2 files, with a one-line
  description of what each theme covers, plus a table of every deep-dive by theme.
- **`glossary.md`** — alphabetical, single-line definitions of every acronym/term used across
  the library, for quick cross-theme lookup.
- **`study-roadmap.md`** — a suggested phased read-through order for someone starting from
  zero, grouped fundamentals → cloud/infra → orchestration → delivery →
  observability/reliability → system design. Not tied to any certification.

## Where to start

1. New to the library? Start at the **[index](english/devops-sre-library/00-meta/index.md)**
   ([RU](russian/devops-sre-library/00-meta/index.md)) to see every theme and jump to what you need.
2. Starting from zero and want a guided order? Read the
   **[study roadmap](english/devops-sre-library/00-meta/study-roadmap.md)**
   ([RU](russian/devops-sre-library/00-meta/study-roadmap.md)) first.
3. Hit an unfamiliar acronym mid-read? Check the
   **[glossary](english/devops-sre-library/00-meta/glossary.md)**
   ([RU](russian/devops-sre-library/00-meta/glossary.md)).
4. Revising for an interview tomorrow? Go straight to the relevant theme's
   `*.cheatsheet.md` file.
5. Want to actually master a subsystem, not just pass an interview question about it? Read
   the theme's Tier 1 file, then its `deep-dives/` folder.

## Full theme list

| # | Theme | Covers |
|---|---|---|
| 01 | Linux Systems | Process model, memory, filesystems, systemd, performance tooling |
| 02 | Networking | OSI/TCP-IP, TCP/UDP, DNS, TLS, load balancing, routing |
| 03 | Cloud (AWS) | VPC, EC2, IAM, S3, RDS, ELB, Auto Scaling |
| 04 | Terraform / Terragrunt | HCL, state, dependency graph, modules, DRY patterns |
| 05 | Containers / Docker | Runtime fundamentals, image layers, networking, storage |
| 06 | Kubernetes | Control plane, workloads, networking, scheduling, storage, troubleshooting |
| 07 | CI/CD | Pipeline design, caching, release strategies |
| 08 | GitOps / Delivery | ArgoCD/Flux reconciliation, Helm, progressive delivery |
| 09 | Observability | Metrics, logs, traces, PromQL, SLOs/error budgets |
| 10 | Incident Management | On-call, incident command, postmortems |
| 11 | Security | Secrets management, supply chain security, SBOMs, signing |
| 12 | Databases / Storage | Replication, CAP theorem, backup/restore, storage engines |
| 13 | Messaging / Streaming | Queues vs streams, delivery guarantees, Kafka internals |
| 14 | Scripting / Automation | Bash/Python for ops, idempotency, automation design |
| 15 | Architecture Patterns | Distributed systems failure modes, caching, resilience patterns |
| 16 | SRE Practices | Error budgets, toil, capacity planning |
| 17 | System Design | Interview framework: requirements → scale → design → trade-offs |
| 18 | Identity & Access | OAuth2/OIDC, SAML, zero trust |
| 19 | Service Mesh | Sidecar/ambient data plane, mTLS, traffic management, Istio/Linkerd/Consul Connect |
| 20 | FinOps & Cost Optimization | Cost allocation, compute/storage levers, Kubernetes right-sizing, unit economics |
| 21 | Testing & Quality Engineering | Testing pyramid, contract testing, IaC testing, load testing, chaos engineering |
| 22 | Algorithms & Data Structures | Interview-focused patterns: trees/graphs, DP, greedy, backtracking, bit manipulation, concurrency problems |
| 23 | Kafka | Brokers/partitions/replication, KRaft consensus, producer/consumer semantics, Streams, log compaction, MirrorMaker |
| 24 | PostgreSQL | MVCC/vacuum, WAL/checkpoints, index internals, replication/failover, PITR/backup, performance tuning |

## Scope and tone

- **Vendor-neutral by default.** AWS, GitLab CI, Terraform, and Kubernetes are used as
  illustrative examples because they're the most common real-world tools — not because the
  content is meant to be AWS-specific or GitLab-specific.
- **No fluff.** Every sentence is expected to carry information. No "in today's fast-paced
  world" filler, no marketing language, no unexplained jargon.
- **Density over prose style.** This is a reference library for someone who already has
  intermediate baseline knowledge and wants to refresh or go deeper — not an onboarding guide
  that explains what a server is.

## Contributing / extending

See `AGENTS.md` inside each language's `devops-sre-library/` folder for the structural rules
this library follows (tiering conventions, what belongs in Tier 1 vs Tier 2 vs a deep-dive,
how the index/glossary/roadmap should stay in sync with content changes). If you're using an
AI coding agent to extend this library, point it at that file first.
