# Study Roadmap

A suggested read-through order for someone starting from zero and building toward interview-ready depth. Not tied to any certification path — this is a knowledge-dependency ordering, not a syllabus for a specific exam.

Each phase assumes the previous phase's concepts are load-bearing. You can skip around once you have the fundamentals, but don't start at Kubernetes without Linux + networking underneath it.

## Phase 1 — Fundamentals (Linux & Networking)

Everything else in this library sits on top of these two themes. Containers are Linux processes with namespaces; Kubernetes networking is iptables/IPVS/eBPF rules; TLS termination at a load balancer is still just a TCP connection underneath.

1. **01-linux-systems** — process model, memory (OOM killer, cgroups v1/v2), filesystems, systemd, `/proc`, signal handling.
   - Deep-dive when ready: `linux-performance`, `filesystems-internals`.
2. **02-networking** — OSI/TCP-IP layers, TCP handshake/teardown, UDP, DNS resolution, TLS handshake, load balancing algorithms, routing basics.
   - Deep-dive when ready: `tcp-congestion-control`, `dns-resolution-chain`, `tls-handshake`.
3. **01-linux-systems** deep-dive: `linux-networking-netfilter` — now that TCP/IP concepts exist, netfilter/conntrack internals will make sense.

**Checkpoint:** you should be able to explain what happens between typing a URL and the first byte arriving back, at the packet/socket level, without hand-waving.

## Phase 2 — Cloud & Infrastructure as Code

4. **03-cloud-aws** — VPC, EC2, IAM, S3, RDS, ELB, Auto Scaling as the concrete instantiation of networking/Linux concepts in a managed cloud.
   - Deep-dive when ready: `vpc-routing-peering`, `iam-policy-evaluation`, `elb-alb-nlb-internals`, `rds-aurora-internals`.
5. **04-terraform-terragrunt** — declarative infra management: HCL, providers, state, the dependency graph, modules.
   - Deep-dive when ready: `state-internals-locking`, `terraform-graph-execution`.
6. **18-identity-access** — OAuth2/OIDC/SAML now make sense once IAM and federated identity concepts from AWS are familiar.

**Checkpoint:** you should be able to design a VPC from scratch (subnets, route tables, NAT) and write a Terraform module with proper state management without copy-pasting a tutorial.

## Phase 3 — Containers & Orchestration

7. **05-containers-docker** — namespaces, cgroups (tying back to Phase 1), image layers, Docker networking/storage drivers.
8. **06-kubernetes** — the largest theme. Control plane architecture first (API server, etcd, scheduler, controller-manager), then workload objects (Deployment/StatefulSet/DaemonSet), then networking (CNI/kube-proxy/Services), then storage (PV/PVC/CSI).
   - Deep-dive when ready: `kubernetes-networking-cni-kubeproxy`, `etcd-control-plane-internals`, `kubernetes-scheduler-internals`, `kubernetes-resource-management-qos`, `autoscaling-hpa-vpa-karpenter`.
   - Save `kubernetes-troubleshooting`, `admission-control-webhooks`, `kubernetes-security-hardening-cis`, and `kubernetes-upgrade-strategies` for after you've operated a cluster, not before.
9. **19-service-mesh** — once Kubernetes networking (Services, CNI) is solid, the mesh's data plane/control plane split and mTLS model make sense as an additional layer on top, not a replacement for it.
   - Deep-dive when ready: `spiffe-spire-workload-identity` — easiest to absorb once you already understand certificates (`02-networking` TLS deep-dive) and Kubernetes service accounts.

**Checkpoint:** given a pod stuck in `Pending` or `CrashLoopBackOff`, you should have a structured diagnostic flow, not a guess-and-check approach.

## Phase 4 — Delivery Pipeline

10. **07-ci-cd** — pipeline stages, build/test/deploy, caching, artifact promotion.
11. **08-gitops-delivery** — the declarative evolution of CD: ArgoCD/Flux reconciliation, Helm templating, progressive delivery (canary/blue-green tie back to `07-ci-cd` deep-dive).
    - Deep-dive when ready: `argocd-sync-reconciliation`, `helm-templating-internals`.
12. **21-testing-quality-engineering** — read this alongside/right after CI/CD: the testing pyramid, contract testing, and IaC testing tools are what actually populate a pipeline's validation stages; load testing/chaos engineering/game days validate what the pipeline ships once it's running.
    - Deep-dive when ready: `load-testing-methodology`; save `chaos-engineering-principles` for after Phase 5 (you need observability and incident process in place first to run a meaningful game day).

**Checkpoint:** you should be able to explain the difference between push-based CD (pipeline deploys) and pull-based GitOps (agent reconciles), and when each is appropriate.

## Phase 5 — Observability & Reliability

13. **09-observability** — metrics/logs/traces as the three pillars, PromQL, SLOs and error budgets as a formalism (introduced here, expanded later in this phase by `16-sre-practices`).
    - Deep-dive when ready: `promql`, `distributed-tracing-propagation`, `slo-error-budget-math`.
14. **10-incident-management** — on-call, incident command, postmortems — what happens when the SLOs from the previous theme get breached.
15. **16-sre-practices** — error budget policy, toil, capacity planning — the operating philosophy that ties observability and incident management into a coherent discipline.
    - Deep-dive when ready: `error-budget-policy-design`, `capacity-planning-math`.
    - Now circle back to `21-testing-quality-engineering`'s `chaos-engineering-principles` deep-dive and its worked game day — it directly exercises the incident-management roles and observability signals from this phase.

**Checkpoint:** you should be able to write an SLO, calculate its error budget, and explain what policy kicks in when the budget is exhausted.

## Phase 6 — Data, Messaging, Security, Architecture

These can be read in any order relative to each other, but assume Phases 1-5.

16. **12-databases-storage** — replication, CAP theorem in practice, backup/restore strategy.
17. **24-postgresql** — read right after `12-databases-storage`: takes the generic replication/backup theory and goes one level down into one engine's actual mechanics — process model, MVCC/VACUUM, WAL, indexing, HA/failover, connection pooling.
    - Deep-dive when ready: `mvcc-and-vacuum-internals`, `wal-checkpoints-and-durability`; save `postgresql-troubleshooting-playbook` for after you've operated an instance.
18. **13-messaging-streaming** — queues vs streams, delivery guarantees, Kafka's partition model introduced at a generic level.
19. **23-kafka** — read right after `13-messaging-streaming`: this theme doesn't repeat the queue-vs-stream basics, it goes one level deeper into Kafka specifically — KRaft, ISR/replication contracts, producer/consumer internals, exactly-once semantics, capacity sizing.
    - Deep-dive when ready: `kraft-consensus-and-metadata`, `kafka-performance-tuning`; save `kafka-troubleshooting-playbook` for after you've operated a cluster.
20. **11-security** — secrets management, supply chain security (SBOMs, signing).
21. **14-scripting-automation** — Bash/Python idioms for ops tooling, idempotent automation design.
22. **15-architecture-patterns** — distributed systems failure modes, caching strategies, resilience patterns — the synthesis of everything above into design vocabulary.
23. **20-finops-cost-optimization** — cost as a continuous engineering concern; the Kubernetes right-sizing deep-dive leans directly on Phase 3's cgroup/scheduling material, and unit economics leans on the capacity-planning mindset from Phase 5.
    - Deep-dive when ready: `kubernetes-cost-rightsizing`, then `unit-economics-methodology`.

## Phase 7 — System Design (synthesis)

24. **17-system-design** — the interview framework (clarify → estimate → design → data model → deep dive → trade-offs) applied generically. This is where every prior theme gets exercised together.
    - Deep-dive: `back-of-envelope-estimation` first (you need the math before the case studies make sense), then `consistent-hashing-sharding`, then `case-studies` last — the worked examples assume everything above.

**Final checkpoint:** given an open-ended system design prompt, you should be able to drive the full framework end-to-end in 35-40 minutes without needing to look anything up — every primitive (load balancer, cache, queue, consistent hashing, replication trade-off) should be immediately available vocabulary, not something you're deriving from first principles live.

## Phase 8 — Algorithms & Data Structures (interview prep, read anytime)

25. **22-algorithms** — orthogonal to the infra phases above: this is coding-interview preparation (complexity analysis, core data structures, DP, graphs, strings), not infrastructure knowledge. It doesn't depend on Phases 1-7 and they don't depend on it — read it in parallel with any phase, or save it for a dedicated interview-prep stretch. Sequenced last here only because algorithmic pattern recognition (recognizing a problem shape, proving complexity) is the same muscle `17-system-design`'s case studies exercise at a larger scale — reading this theme last reinforces that muscle right after using it in Phase 7, rather than leaving it dormant.
    - Follow the theme's own learning path (in its "How to Use This Theme" section) rather than this roadmap's phase structure — it's a multi-week curriculum in its own right.
    - Deep-dive when ready: whichever family you're weakest in per your own failure log — `dynamic-programming-mastery` and `graph-algorithms-mastery` are the highest-leverage two if forced to pick.

## Notes on pacing

- Tier 1 files are reference depth, not meant to be read linearly in one sitting — use the ToC, jump to subtopics, come back later.
- Tier 2 cheatsheets are for spaced-repetition-style review once you've read Tier 1 once — don't start with the cheatsheet, you'll memorize terms without the mental model behind them.
- Deep-dives are optional and non-linear — read the ones relevant to what you're about to touch or what keeps coming up as a follow-up question you can't answer well.
