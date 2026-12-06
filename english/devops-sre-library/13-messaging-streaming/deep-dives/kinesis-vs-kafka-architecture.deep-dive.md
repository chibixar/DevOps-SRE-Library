# Deep Dive: Kinesis vs Kafka — Architecture & Operational Trade-offs

## Shards vs Partitions: The Same Idea, Different Ownership Model

Both systems use the identical conceptual unit of parallelism — an ordered, independently-consumable sub-stream — but call it something different and attach different operational mechanics to it.

- **Shared properties** — a Kinesis **shard** and a Kafka **partition** both guarantee ordering only within themselves, both are the unit a consumer/worker is assigned to, and both are the dimension you scale by adding more of.
- **Divergence** — who provisions and manages the underlying infrastructure those units run on:

```
Kafka: you provision brokers (EC2/on-prem), you decide partition count per topic,
       you manage disk, replication, broker failure, upgrades, ZooKeeper/KRaft.

Kinesis: AWS provisions and manages the shard infrastructure. You request shard
         count (directly, or let On-Demand mode scale it for you). No brokers,
         no disks, no cluster upgrades — a fully-managed API surface over
         AWS-internal infrastructure you never see.
```

**Gotcha:** the most important distinction to articulate in an interview — and it's not "Kinesis is just managed Kafka".

| | Kinesis shard | Kafka partition |
|---|---|---|
| Throughput model | Per-shard metered, hard limits: 1MB/s or 1000 records/s in, 2MB/s out | No hard per-partition ceiling baked into the platform — real ceiling is whatever the broker's disk/network can sustain |
| At the limit | Explicit `ProvisionedThroughputExceededException` to the producer — a hard, enforced quota | Soft degradation |

---

## Capacity Modes: Provisioned vs On-Demand

```bash
# Provisioned mode: explicit shard count, billed per shard-hour regardless of usage
aws kinesis create-stream --stream-name order-events --shard-count 8

# On-Demand mode: AWS auto-scales shard count based on observed throughput,
# billed per GB in/out (plus per stream-hour in On-demand Standard), not per shard-hour
aws kinesis create-stream --stream-name order-events \
  --stream-mode-details StreamMode=ON_DEMAND
```

On-Demand mode removes most capacity planning — it accommodates up to double the peak write throughput of the previous 30 days and scales shards automatically, but can throttle if traffic more than doubles that peak within 15 minutes. Kafka has no equivalent "the platform scales partition count for me" mode; partition count is always an explicit operator decision.

**Why this matters:** On-Demand's convenience carries a real cost multiplier — per-unit pricing is materially higher than well-utilized Provisioned capacity.

| Traffic shape | Cheaper mode | Why |
|---|---|---|
| Stable, predictable, high-volume | Provisioned, manually-tuned shard count | Capacity stays well-utilized |
| Spiky or unpredictable | On-Demand, despite the higher per-unit cost | Provisioned would be sized for the peak and sit mostly idle |

- A standard FinOps trade-off (see `20-finops-cost-optimization`) layered directly into the choice of streaming platform mode.

---

## Resharding: Kinesis's Split/Merge vs Kafka's One-Way Partition Increase

This is the deepest structural difference. In provisioned mode (on-demand manages shards itself), Kinesis shards can be **split** (one shard becomes two, each inheriting half the original hash-key range) or **merged** (two adjacent shards become one) at any time, without downtime, while the stream continues accepting writes:

```bash
# new starting key = midpoint of shard 3's range in an evenly split 8-shard stream
aws kinesis split-shard --stream-name order-events \
  --shard-to-split shardId-000000000003 \
  --new-starting-hash-key 148873535527910577765226390751398592512
```

**Kinesis after a split/merge:**

- **Old shards aren't deleted immediately** — they move to `CLOSED` and stay readable (down to their final sequence number) until they age out of the retention window.
- **Effect** — in-flight consumers draining a closed shard's remaining records don't lose data mid-operation.
- **KCL** — a consumer on the Kinesis Client Library handles the transition automatically via the shard lineage graph it tracks in its lease table.

**Kafka partition changes:**

- **Increase only** — `kafka-topics.sh --alter --partitions N` at any time; never decrease.
- **No data rebalance** — new messages hash into the larger partition space going forward; a key's messages already routed to partition 3 under the old count stay there.
- **Broken assumption** — the same key may now hash to a different partition for new messages, silently breaking "same key always goes to the same partition" the moment partition count changes.
- **Practice** — partition count is treated as fixed-at-creation for any topic that depends on key-based ordering.

**Gotcha:** "Kafka lets you add partitions too" is a common half-true answer that misses the operational consequence.

- **Kafka** — adding partitions to a running, ordering-sensitive topic is a correctness hazard because of the reordering-by-reassignment effect above.
- **Kinesis** — split/merge is designed to preserve hash-key-range continuity: a split cleanly divides one range into two contiguous sub-ranges, so a key's shard assignment is always well-defined and doesn't silently jump.

> **Key insight:** resharding is a genuinely safe live operation in Kinesis in a way partition-count changes are not in Kafka.

---

## Retention Model

| | Kinesis | Kafka |
|---|---|---|
| Default retention | 24 hours | 7 days (`log.retention.hours=168`); configurable (`retention.ms`, `retention.bytes`) |
| Maximum retention | Up to 365 days (extra cost; beyond 7 days billed per GB-month) | Effectively unbounded (limited by available disk; some deployments retain indefinitely, "log compaction" topics retain forever by key) |
| Billing basis | Retention duration directly billed, tiered (24h included; up to 7 days per shard-hour in provisioned mode, per GB-month in on-demand; beyond 7 days per GB-month) | Retention is a disk-capacity-planning problem, not a separate line-item API cost |

**Why this matters:** replaying 90 days of historical events for backfill/reprocessing changes shape between platforms.

- **Kinesis** — an explicit, visible cost decision: the first 7 days at the extended-retention rate, days 8-90 as long-term storage per GB-month.
- **Self-managed Kafka** — "provision enough disk": a capacity-planning problem, not a line-item billing decision.
- **Effect** — changes how the cost conversation happens with stakeholders, even though the underlying capability (long replay windows) is similar.

---

## Worked Example: Choosing Between Them for a Specific Workload

**Scenario:** a clickstream ingestion pipeline for web/mobile click events.

| Parameter | Value |
|---|---|
| Sustained rate | 15,000 events/sec |
| Average event size | 800 bytes (≈ 12MB/s sustained) |
| Spikes | Occasional 3x during flash sales |
| Consumers | Real-time fraud-scoring consumer + batch analytics warehouse loader, reading the same events independently |

**Throughput math for Kinesis:**

1. Bytes: 12MB/s ÷ 1MB/s per shard = 12 shards; records: 15,000/s ÷ 1,000/s per shard = 15 shards. The higher limit wins: 15 shards minimum.
2. At the 3x spike (36MB/s, 45,000 records/s) — 45 shards needed.
3. Options — over-provision to 45 shards permanently (wasteful at baseline), or On-Demand mode to auto-scale through the spike.
4. On-Demand caveat — a 3x jump is more than double the recent peak, so if it arrives within 15 minutes producers can be throttled until shards are added; pre-scale for planned sales.

Decision reasoning:

- **If the team has no existing Kafka operational expertise and wants to avoid owning broker capacity planning, patching, and failover entirely** — Kinesis On-Demand is the better choice despite the higher per-unit cost.
  - Operational-overhead savings (no cluster to run) outweigh the cost premium at this volume.
  - The two independent consumer groups (fraud scoring, analytics) map directly onto Kinesis's "multiple independent consumer applications can each read the full stream via separate KCL applications" model.
- **If the team already runs Kafka elsewhere (existing on-call runbooks, existing MSK/Confluent Cloud contracts, existing tooling) and needs retention well beyond what Kinesis's extended-retention tier makes cost-effective** (e.g. 180+ days for compliance replay) — Kafka (or a managed Kafka offering, trading some of the "fully self-managed" overhead away) is the better fit.
  - Long retention is a disk-cost problem rather than a separate retention charge.

**The trade-off made explicit either way:**

| | Kinesis | Kafka |
|---|---|---|
| You gain | Out of infrastructure ownership | Unbounded tuning flexibility; typically lower marginal cost at sustained high volume |
| You pay | Metered, per-shard-hour pricing; harder throughput ceiling per unit of parallelism | Owning the cluster's operational lifecycle |

- See `13-messaging-streaming/messaging-streaming.md`'s Kafka vs RabbitMQ vs SQS table for the adjacent "operational complexity vs managed convenience" framing, which applies here too.
