# Deep Dive: Apache Pulsar Architecture — Separating Serving From Storage

## The Core Architectural Split

Kafka's broker is a single unit that does both jobs at once: it serves client reads/writes **and** it owns the physical log segment files for every partition it leads, on its own local disk. Pulsar splits these two responsibilities into separate, independently-scalable layers:

```
Pulsar:
  Broker layer  — stateless, handles client protocol, routing, serving reads/writes
                  (no partition data stored on the broker itself)
  BookKeeper    — a distributed log storage system, made of "bookies," that actually
                  persists and replicates the data

Kafka:
  Broker        — handles client protocol AND owns the partition's log segments on
                  its own local disk, both roles bound to the same process/machine
```

A Pulsar **topic** is internally a managed ledger — a sequence of BookKeeper **ledgers**, each ledger itself striped and replicated across a set of **bookies** (BookKeeper's storage nodes) according to a configured ensemble size, write quorum, and ack quorum. The broker that's currently "owning" a topic (handling its traffic) holds no actual copy of the data locally — it's purely routing reads/writes to and from BookKeeper.

**Gotcha:** "stateless broker" doesn't mean zero in-memory state — the broker still caches recently-written entries for fast reads, tracks subscription cursors, etc.

- **What it does mean** — the broker holds no data that would be **lost or require recovery** if its process died.
- **Why** — the durable copy of everything already lives in BookKeeper, replicated across bookies independent of any specific broker's lifecycle.

> **Key insight:** "no locally-durable state" vs "no state whatsoever" is the distinction interviewers check when they ask "what does stateless mean here".

---

## What the Separation Buys Operationally: Broker Failure vs Partition Data Movement

This is the single biggest operational payoff of the split, and it's best understood by directly contrasting what each system must do when a node goes down.

**Kafka partition leader failure** (broker leading partition 7 of `order-events` dies):

- **Election** — Kafka elects a new leader from that partition's existing ISR set.
- **Precondition** — the new leader must already hold an in-sync, up-to-date replica of the partition's log data on its own disk; this works only because Kafka continuously replicates each partition's log, in full, to follower brokers ahead of time.
- **Degraded ISR** (fewer in-sync followers than desired, see `kafka-internals-partitions-offsets.deep-dive.md`'s `min.insync.replicas` discussion) — either reduced durability on the new leader or, worse, the partition temporarily unavailable until a sufficiently caught-up replica exists.

**Pulsar broker failure** (broker serving `order-events`'s partition dies):

- **No data moves** — the data was never on that broker; it's already durably stored and replicated across bookies independent of any broker.
- **Ownership reassignment** — Pulsar's ownership-coordination layer (ZooKeeper, or another pluggable metadata store such as Oxia) reassigns the topic to a different, already-running broker.
- **Resume** — the new broker fences and recovers the last open ledger, opens a new ledger for writes and reads the existing ones from BookKeeper — a metadata operation, not a data-replication-and-catch-up one.

**Worked example, concretely:** `order-events` at `replication.factor=3` loses the broker hosting the current leader for partition 4.

| Step | Kafka | Pulsar (equivalent topic) |
|---|---|---|
| Detect | Controller detects the failure (session timeout, typically several seconds) | Metadata-store coordination |
| Recover serving | Elect a new leader from the remaining 2 ISR members — fast, because they already hold a locally-replicated copy of the log | Ownership reassignment to another broker — sub-second to low-seconds, bounded by metadata-store coordination latency, not data volume |
| Restore full redundancy | Replicate the entire partition's data to a new third replica on a different broker — duration scales with partition size (50GB takes meaningfully longer than 500MB) | Doesn't exist at the broker layer — bookies (not brokers) were already the replication unit; bookie failure/recovery is BookKeeper's own concern, decoupled from which broker serves the topic |

**Why this matters:** the concrete, quantifiable version of "Pulsar scales/fails over brokers independently of data".

- **Practical consequence** — broker-layer autoscaling (adding/removing broker capacity to match traffic) is much cheaper in Pulsar than in Kafka.
- **Why** — it never moves log data, only reassigns which stateless broker serves which topic.

---

## Multi-Tenancy as a First-Class Primitive

Pulsar bakes a tenant/namespace hierarchy directly into its topic naming and resource model:

```
persistent://my-tenant/my-namespace/order-events
            ^^^^^^^^^  ^^^^^^^^^^^^  ^^^^^^^^^^^^
            tenant     namespace     topic
```

A **tenant** is the top-level administrative boundary (typically one per team/business unit), and a **namespace** within a tenant groups related topics and is the unit at which quotas, retention policy, replication settings, and authentication/authorization rules are applied in bulk:

```bash
pulsar-admin tenants create my-tenant --admin-roles my-tenant-admin
pulsar-admin namespaces create my-tenant/my-namespace
pulsar-admin namespaces set-retention my-tenant/my-namespace --size 10G --time 7d
```

Kafka has no equivalent first-class concept. Multi-tenancy is approximated via:

- **Naming conventions** — prefixing topic names by team.
- **ACLs** — applied per-topic-pattern.
- **Quotas** — configured per-client-ID/user.
- **Catch** — all of these work but must be deliberately designed and enforced by the operating team; they aren't an architectural primitive the platform understands and provides bulk tooling for.

**Gotcha:** "Kafka can do multi-tenancy too, just with naming conventions and ACLs" is true but understates the operational cost difference.

| Bulk policy change ("retention for every topic under this namespace is now 14 days") | Effort |
|---|---|
| Pulsar | A single namespace-level command |
| Kafka | Iterate every matching topic individually via `kafka-configs.sh`, or maintain external tooling (Terraform, a custom operator) enforcing a convention Kafka has no native concept of |

- A frequently-cited reason multi-tenant SaaS platforms with many customer-scoped topic sets evaluate Pulsar specifically for this operational leverage.

---

## Trade-off: What This Costs

- **Extra distributed system** — BookKeeper, with its own bookies, failure modes, operational tooling and tuning surface, on top of what Kafka does with a single-layer broker cluster.
- **Learning curve and maturity** — fewer managed-service options, smaller community, fewer engineers with prior hands-on Pulsar experience in the hiring pool. These are the standard counterarguments teams weigh against the architectural elegance above.

> **Key insight:** the recurring trade-off across this library — more moving parts bought the capability, but each moving part is now something to operate and staff for (see `06-kubernetes` for the same shape between a simpler orchestration model and Kubernetes's layered complexity).
