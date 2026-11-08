# Deep Dive: DynamoDB Design Patterns

> **Scope:** data modelling and capacity mechanics for DynamoDB. The relational counterpart —
> normalisation, joins, query planning — is in `12-databases-storage`; sharding theory generally
> is in `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md`. The one-paragraph
> summary lives in `03-cloud-aws/aws.md`; this file is the modelling discipline underneath it.

---

## Table of Contents

- [Why Single-Table Design Exists](#why-single-table-design-exists)
- [Partitions: What Actually Happens](#partitions-what-actually-happens)
- [Hot Partitions and Adaptive Capacity](#hot-partitions-and-adaptive-capacity)
- [Secondary Indexes: LSI vs GSI](#secondary-indexes-lsi-vs-gsi)
- [The Access-Pattern-First Methodology](#the-access-pattern-first-methodology)
- [Composite Sort Keys and Hierarchies](#composite-sort-keys-and-hierarchies)
- [Sparse Indexes](#sparse-indexes)
- [The Overloaded GSI Pattern](#the-overloaded-gsi-pattern)
- [Capacity Modes and the Cost Cliff](#capacity-modes-and-the-cost-cliff)
- [Streams and Lambda](#streams-and-lambda)
- [Transactions and Their Cost](#transactions-and-their-cost)
- [Worked Example: E-Commerce Single-Table Design](#worked-example-e-commerce-single-table-design)
- [Operational Reference](#operational-reference)

---

## Why Single-Table Design Exists

DynamoDB has **no joins**. That is not a missing feature; it is the trade that buys predictable single-digit-millisecond latency at any table size.

- **Relational approach** — normalise into many tables, reassemble at read time with joins. The query planner hides the cost; the cost grows with data volume and join cardinality.
- **DynamoDB approach** — pre-join at **write** time by co-locating related items under one partition key, so every access pattern is **one** `Query`.

| | Multi-table (relational habit) | Single-table (DynamoDB idiom) |
|---|---|---|
| Fetch order + its items + customer | 3 round trips, or an application-side join | **1 `Query`** on `PK = ORDER#9001` |
| Latency | 3× network + 3× service time, p99 compounds | 1× |
| Consistency across the three reads | None — three separate points in time | One consistent `Query` result set |
| Capacity planning | 3 tables to size and monitor | 1 |
| Cost | 3 read charges | 1 read charge covering all items in the partition |
| Schema flexibility | Each table has its own key design | One generic `PK`/`SK` carrying many entity types |

> **Key insight:** the goal of single-table design is **one request per access pattern**. Not "fewer tables" for its own sake. If you have five access patterns and five tables and each pattern is satisfied by exactly one request against exactly one table, you have already achieved the real objective — and you should not refactor into one table for ideological reasons.

### When single-table is the wrong call

| Situation | Prefer multiple tables |
|---|---|
| Entities have genuinely independent lifecycles and no shared access patterns | Yes |
| Different entities need wildly different TTL, backup, or encryption policies | Yes |
| Entities belong to different teams with different deploy cadences | Yes |
| You need per-entity capacity isolation (one entity's spike must not throttle another) | Yes |
| Access patterns are still being discovered / the product is pre-PMF | Yes — refactoring a single-table design is expensive |
| High read amplification: you always fetch one entity type from a partition containing 50 others | Yes |

**Gotcha:** the most expensive mistake in DynamoDB is not a bad key design — it is **designing the table before enumerating the access patterns**. A relational schema can absorb a new query with a new index or a new join. A DynamoDB table that lacks the key structure for a new access pattern requires one of:

- a full table scan (unacceptable at scale)
- a new GSI (cost + backfill time)
- a data migration

The design is far less forgiving, which is why the methodology section below is non-optional.

---

## Partitions: What Actually Happens

A DynamoDB table is physically split into **partitions**. Each partition is an independently stored and replicated unit backed by SSD, replicated to 3 AZs.

```
Item written with PK = "CUST#1001"
     |
     v
  MD5(PK) -> 128-bit hash
     |
     v
  hash space [0 .. 2^128) divided into ranges, one range per partition
     |
     v
  Partition P7  (range covering this hash)
     |
     +-- items sorted by SK within the partition (B-tree)
     |      CUST#1001 | #META
     |      CUST#1001 | ADDR#home
     |      CUST#1001 | ORDER#2026-11-29#9001
     v
  replicated to 3 AZs, write acked after a quorum
```

### Partition hard limits

| Limit | Value | Consequence |
|---|---|---|
| Throughput per partition | **3,000 RCU** and **1,000 WCU** | The ceiling any single partition key can sustain |
| Storage per partition | **~10 GB** | Exceeding it splits the partition by sort key range |
| Item collection size (base table + all **LSIs** for one PK) | **10 GB** | **Hard wall** — writes fail with `ItemCollectionSizeLimitExceededException` |
| Item size | **400 KB** | Including attribute names |
| `Query` result page | 1 MB | Paginate with `LastEvaluatedKey` |

### How partitions are created

Partitions are added, never removed, for two reasons:

1. **Throughput split** — provisioned capacity exceeds what the current partition count supports.
2. **Storage split** — a partition reaches ~10 GB.

```
Initial:  1 partition,  1000 WCU
Scale to: 5000 WCU  -->  5 partitions, each gets 1000 WCU
Scale back to 1000 WCU --> still 5 partitions, each now gets 200 WCU
```

> **Key insight:** **partitions never merge.** If you briefly provisioned 40,000 WCU to run a backfill, your table permanently has ~40 partitions. Scale back to 1,000 WCU and each partition now has **25 WCU** — and a key that previously worked fine now throttles at a trickle.
>
> This is "throughput dilution", and it is the classic reason a table that once performed starts throttling after a capacity change that *looked* harmless. On-demand mode and adaptive capacity have made this far less visible, but it is still the mechanism underneath.

### Split-for-heat

Since 2019, DynamoDB also performs **split-for-heat**: it isolates a hot sort-key range into its own partition automatically. This mitigates, but does not eliminate, hot partitions — split-for-heat can divide a partition by sort key, but **it cannot split a single partition key**. A single `PK` with no sort-key diversity is still capped at 3,000 RCU / 1,000 WCU forever.

**Gotcha:** `ProvisionedThroughputExceededException` on a table whose CloudWatch `ConsumedWriteCapacityUnits` sits far below the provisioned figure is almost always per-partition throttling, not table-level. Table-level metrics *average* across partitions and therefore hide the exact condition you are debugging. Use CloudWatch Contributor Insights for DynamoDB to see the actual offending key.

---

## Hot Partitions and Adaptive Capacity

### The three classic hot-key shapes

| Shape | Example PK | Why it burns |
|---|---|---|
| **Low cardinality** | `PK = "STATUS#ACTIVE"` | Millions of items, one partition |
| **Monotonic / time-based** | `PK = "2026-11-29"` | 100% of today's writes hit one partition; yesterday's partitions are idle |
| **Celebrity** | `PK = "USER#taylorswift"` | Cardinality is fine; the *distribution* is not |

### Adaptive capacity — what it does and does not do

| Mechanism | Behaviour | Limitation |
|---|---|---|
| **Instantaneous adaptive capacity** | Lets a hot partition borrow unused capacity from siblings, automatically, within seconds | Bounded by the partition's own 3,000 RCU / 1,000 WCU hard ceiling |
| **Split-for-heat** | Isolates a hot *sort-key range* into a new partition | Cannot split a single partition key |
| **Burst capacity** | 5 minutes (300 s) of unused capacity banked per partition | Consumed once; no guarantee it is available |

> **Key insight:** adaptive capacity rescues **imbalanced** workloads. It cannot rescue a **single key** exceeding 1,000 WCU, because that key maps to exactly one partition by definition of the hash. No amount of table-level capacity fixes it.

### Write sharding — the fix for a single hot key

```python
import random, hashlib

SHARDS = 20

def write_shard_key(logical_pk: str) -> str:
    # Random suffix: perfect spread, but reads must fan out to all shards
    return f"{logical_pk}#{random.randint(0, SHARDS - 1)}"

def calculated_shard_key(logical_pk: str, item_id: str) -> str:
    # Deterministic suffix: a known item_id can be read with ONE GetItem
    n = int(hashlib.md5(item_id.encode()).hexdigest(), 16) % SHARDS
    return f"{logical_pk}#{n}"
```

| Sharding style | Write spread | Read cost |
|---|---|---|
| **Random suffix** | Perfect | `N` parallel `Query` calls, merged client-side |
| **Calculated suffix** (hash of a known attribute) | Perfect | **1** `GetItem` if you know the attribute; `N` queries otherwise |

Reading a sharded partition:

```python
import boto3
from concurrent.futures import ThreadPoolExecutor

ddb = boto3.client("dynamodb")

def query_shard(base_pk, shard):
    return ddb.query(
        TableName="AppTable",
        KeyConditionExpression="PK = :pk",
        ExpressionAttributeValues={":pk": {"S": f"{base_pk}#{shard}"}},
    )["Items"]

def query_all_shards(base_pk, shards=SHARDS):
    with ThreadPoolExecutor(max_workers=shards) as ex:
        results = ex.map(lambda s: query_shard(base_pk, s), range(shards))
    return [item for page in results for item in page]
```

### Fixing the time-series anti-pattern

```
BAD:   PK = "2026-11-29"              SK = "EVENT#<uuid>"
       -> one partition absorbs 100% of today's writes

GOOD:  PK = "2026-11-29#<0-19>"       SK = "EVENT#<uuid>"
       -> 20 partitions share today's writes; reads fan out 20-wide

BETTER (if a natural dimension exists):
       PK = "DEVICE#<deviceId>"       SK = "2026-11-29T14:02:03Z"
       -> spread is natural, time-range queries per device are a single Query
```

**Gotcha:** write sharding is not free — you trade a write-side hot spot for read-side fan-out and client-side merging. Choose the shard count deliberately: too few and you still throttle, too many and every read becomes 100 parallel queries.

A shard count of `ceil(peak_WCU_for_that_key / 1000) × 2` is a reasonable starting heuristic. The count is also effectively **immutable** once data is written — changing it requires a migration, so size it for 2-year growth.

---

## Secondary Indexes: LSI vs GSI

| | **LSI** (Local Secondary Index) | **GSI** (Global Secondary Index) |
|---|---|---|
| Partition key | **Must be the same as the base table's** | **Any attribute** |
| Sort key | A different attribute | Any attribute (optional) |
| Created | **Only at table creation — never after** | Any time, including on a live table |
| Deleted | Only by deleting the table | Any time |
| Max per table | **5** | **20** (soft, raisable) |
| Consistency | **Strongly consistent reads available** | **Eventually consistent only** |
| Capacity | **Shares the base table's** RCU/WCU | **Its own, independent** RCU/WCU |
| Item collection size limit | **Imposes a 10 GB per-PK hard limit** | No such limit |
| Key uniqueness | Not required | Not required |
| Projection | `KEYS_ONLY` / `INCLUDE` / `ALL` | Same |

### The 10 GB trap — the single biggest reason to avoid LSIs

> **Key insight:** the moment a table has **any** LSI, the combined size of the base-table items plus all LSI entries for a **single partition key** is hard-capped at **10 GB**. Exceed it and writes to that partition key fail permanently with `ItemCollectionSizeLimitExceededException`. There is no way to raise it, and because LSIs cannot be removed without deleting the table, there is no in-place remedy.

This turns a successful customer into an outage: `PK = "TENANT#bigcorp"` accumulates 10 GB of items and that tenant simply stops being able to write, while every other tenant is fine.

```bash
# Monitor it BEFORE it becomes an incident
aws dynamodb describe-table --table-name AppTable \
  --query 'Table.LocalSecondaryIndexes[].IndexName'

# ReturnItemCollectionMetrics gives you the size estimate on every write
aws dynamodb put-item --table-name AppTable --item file://item.json \
  --return-item-collection-metrics SIZE
```

```json
{
  "ItemCollectionMetrics": {
    "ItemCollectionKey": { "PK": { "S": "TENANT#bigcorp" } },
    "SizeEstimateRangeGB": [8.0, 9.0]
  }
}
```

### GSI mechanics

- A GSI is a **separate physical table** maintained asynchronously by DynamoDB.
- A base-table write costs WCU on the base table **and** on every GSI whose projected attributes changed.
- An update that changes an indexed key attribute costs the GSI a **delete + insert** (2 writes).
- GSI replication lag is typically single-digit milliseconds but is **not bounded**.

### GSI back-pressure — the failure mode nobody expects

> **Key insight:** if a GSI is throttled in **provisioned** mode, DynamoDB eventually throttles **writes to the base table**, because it cannot let the GSI fall arbitrarily behind. An under-provisioned GSI therefore takes down writes to a table that has plenty of its own capacity. This is the reason GSIs on busy tables should be on-demand, or on auto-scaling with generous headroom.

### Projections

| Projection | Stores | Use when |
|---|---|---|
| `KEYS_ONLY` | Index keys + table keys | You only need the keys, then `BatchGetItem` the base table |
| `INCLUDE` | Keys + a named list | You need a handful of attributes — cheapest useful option |
| `ALL` | Everything | Query must be fully served from the index |

**Gotcha:** `KEYS_ONLY` looks economical, but a `Query` returning 100 keys followed by a `BatchGetItem` for 100 items costs **100 additional reads plus a second round trip**. If the pattern is read-heavy, `INCLUDE` with the 3–4 attributes you actually render is almost always cheaper overall despite the larger index.

Compute it: extra storage is $0.25/GB-month; extra reads are $0.25 per million. At 10M queries/month, the reads dominate by orders of magnitude.

---

## The Access-Pattern-First Methodology

### The procedure, in order

1. **Enumerate every access pattern.** In business language, with an expected rate and an expected result-set size. Do not write the key schema yet.
2. **Classify each** as: get-one-by-id, get-many-by-parent, range-scan, filter-by-status, aggregate.
3. **Identify the entities** and their relationships (1:1, 1:N, M:N).
4. **Pick the base table `PK`** so the highest-volume patterns are single-partition `Query` calls.
5. **Design the `SK`** so related items sort into usable ranges.
6. **Fill the gaps with GSIs** — one GSI per remaining pattern, then merge them via overloading.
7. **Validate:** every pattern must map to `GetItem`, `Query`, or `BatchGetItem`. **A `Scan` in the list means the design is incomplete.**
8. **Stress the key design** against cardinality and skew before writing code.

### The access-pattern table template

| # | Access pattern | Entity | Rate | Result size | Index | Key condition |
|---|---|---|---|---|---|---|
| 1 | Get customer by ID | Customer | 5k/s | 1 | base | `PK=CUST#<id> AND SK=#META` |
| 2 | List customer's orders, newest first | Order | 500/s | ~20 | base | `PK=CUST#<id> AND begins_with(SK,"ORDER#")`, `ScanIndexForward=false` |

Fill this in **completely** before `create-table`. If a stakeholder cannot describe an access pattern precisely enough to fill a row, that pattern is not yet understood well enough to design for.

**Gotcha:** "we'll figure out reporting later" is where single-table designs go to die. Analytical access patterns (group-by, aggregate, ad-hoc filter) are structurally incompatible with DynamoDB and should **never** be retrofitted onto the operational table.

Plan the escape hatch up front: Streams → Kinesis Firehose → S3 → Athena, or a zero-ETL integration to Redshift/OpenSearch. See `13-messaging-streaming/deep-dives/change-data-capture-patterns.deep-dive.md`.

---

## Composite Sort Keys and Hierarchies

A sort key supports `begins_with`, `between`, `<`, `>`, `<=`, `>=`. Encoding a hierarchy into it gives you one index that answers queries at **every level** of that hierarchy.

```
SK = "COUNTRY#US#STATE#CA#CITY#SF#ZIP#94105"

begins_with(SK, "COUNTRY#US")                          -> everything in the US
begins_with(SK, "COUNTRY#US#STATE#CA")                 -> everything in California
begins_with(SK, "COUNTRY#US#STATE#CA#CITY#SF")         -> everything in San Francisco
```

One index, four levels of granularity, no extra GSIs.

### Rules for composite sort keys

| Rule | Why |
|---|---|
| Fixed, most-significant-first ordering | `begins_with` only works left to right |
| Zero-pad all numbers | `"ITEM#9"` sorts **after** `"ITEM#10"` lexicographically; `"ITEM#0009"` does not |
| Use ISO-8601 for timestamps | `2026-11-29T14:02:03Z` sorts chronologically as a string; `29/11/2026` does not |
| Pick a delimiter absent from the data | `#` is conventional; verify no ID contains it |
| Never reorder after launch | Existing items would need rewriting |

### Time-range queries

```python
ddb.query(
    TableName="AppTable",
    KeyConditionExpression="PK = :pk AND SK BETWEEN :start AND :end",
    ExpressionAttributeValues={
        ":pk":    {"S": "CUST#1001"},
        ":start": {"S": "ORDER#2026-11-01"},
        ":end":   {"S": "ORDER#2026-11-30T23:59:59Z"},
    },
    ScanIndexForward=False,   # newest first
    Limit=25,
)
```

**Gotcha:** `ScanIndexForward=False` reverses the **read direction within the partition**, which is free. `Limit` applies **before** any `FilterExpression`, so `Limit=25` with a filter can return 0 items while still consuming the read capacity for 25. Filters are applied after the read and save you nothing but network bytes — if you are filtering, the key design is wrong.

---

## Sparse Indexes

A GSI only contains items that have **both** of the index's key attributes. Omit the attribute and the item is **absent from the index entirely**.

```
Base table:
  PK=ORDER#9001  SK=#META  status=SHIPPED     (no GSI1PK attribute)
  PK=ORDER#9002  SK=#META  status=PENDING     GSI1PK="PENDING"  GSI1SK="2026-11-29"
  PK=ORDER#9003  SK=#META  status=PENDING     GSI1PK="PENDING"  GSI1SK="2026-11-29"

GSI1 contains exactly 2 items out of 50,000,000.
```

The application **removes** `GSI1PK` when the order ships:

```python
ddb.update_item(
    TableName="AppTable",
    Key={"PK": {"S": "ORDER#9002"}, "SK": {"S": "#META"}},
    UpdateExpression="SET #s = :shipped REMOVE GSI1PK, GSI1SK",
    ExpressionAttributeNames={"#s": "status"},
    ExpressionAttributeValues={":shipped": {"S": "SHIPPED"}},
)
```

> **Key insight:** a sparse index turns "find all items in state X" — the archetypal full-scan query — into a `Query` over an index whose size is proportional to the **number of items currently in that state**, not to the table. A work queue of 200 pending jobs in a 50-million-item table costs the same to drain as if the table had 200 rows.

| Sparse index use case | Shape |
|---|---|
| Work queue / pending items | `GSI1PK` present only while pending |
| Flagged-for-review | Attribute set only by the fraud rule |
| Items with an expiry | `GSI1PK = "EXPIRES"`, `GSI1SK = <iso timestamp>` |
| Entity-type lookup | `GSI1PK` set only on `#META` items |

**Gotcha:** `REMOVE` on a GSI key attribute costs a **GSI delete write**, and re-adding it costs a **GSI insert**. An item that ping-pongs between states (pending → processing → pending) generates 2 GSI writes per transition on top of the base write. At high churn this can make the index more expensive than the scan it replaced — measure `ConsumedWriteCapacityUnits` per index, not just per table.

---

## The Overloaded GSI Pattern

With a hard limit of 20 GSIs and a real cost per GSI, you cannot afford one index per access pattern. **Overloading** means a single GSI serves many unrelated patterns because different entity types write different semantic values into the same generic attribute names.

```
GSI1:  PK = GSI1PK,  SK = GSI1SK

Base item                    GSI1PK               GSI1SK                 Pattern served
---------------------------------------------------------------------------------------------
CUST#1001  | #META           EMAIL#a@b.com        CUST#1001              Login by email
ORDER#9001 | #META           CUST#1001            2026-11-29T14:02:03Z   Customer's orders by date
ORDER#9001 | #META  (GSI2)   STATUS#PENDING       2026-11-29T14:02:03Z   Pending orders queue
PROD#SKU-7 | #META           CAT#electronics      PRICE#0000012999       Products in category by price
SHIP#TRK-5 | #META           ORDER#9001           2026-11-30T08:00:00Z   Shipments for an order
```

One physical index, five access patterns. `GSI1PK` means "email" for a customer, "customer id" for an order, "category" for a product — the attribute name is generic precisely so it can carry different meanings.

### The discipline this requires

| Requirement | Why |
|---|---|
| Every item carries an `EntityType` attribute | You must be able to tell what you got back |
| Access to the table goes through a **single data-access layer** | Raw `GSI1PK` is meaningless without the convention encoded in code |
| The key convention is documented and tested | It is implicit schema with no database-side enforcement |
| Single-table-design tooling (NoSQL Workbench, ElectroDB, OneTable, DynamoDBMapper) | Hand-building keys as string concatenation across a codebase is how the convention rots |

**Gotcha:** overloaded GSIs are genuinely hard to read in the console and genuinely hard to debug. An engineer looking at a raw item sees `GSI1PK = "CUST#1001"` on an order and has no way to know what query that serves without reading application code. Mitigate by:

1. Keeping an access-pattern table in the repo next to the Terraform.
2. Naming the attributes after the *access pattern* where possible (`GSI1PK` → `CustomerOrdersPK`) when the overloading is limited.
3. Never, ever letting ad-hoc scripts write items outside the data-access layer.

---

## Capacity Modes and the Cost Cliff

| | **On-demand (PAY_PER_REQUEST)** | **Provisioned** |
|---|---|---|
| Billing | Per request | Per provisioned capacity-hour |
| Write price (us-east-1, Standard class) | **$0.625 per million WRU** | **$0.00065 per WCU-hour** |
| Read price | **$0.125 per million RRU** | **$0.00013 per RCU-hour** |
| Scaling | Instant to 2× the previous peak; beyond that, ~30 min to adapt | Auto Scaling reacts in minutes via CloudWatch alarms |
| Throttling | Only above the table's account/table limits or per-partition ceilings | Whenever consumption exceeds provisioned + burst |
| Reserved Capacity discount | **No** | **Yes** — up to ~50% for 1–3 year commitments |
| Mode switches | To provisioned: **any time** | To on-demand: **up to 4 per rolling 24 h** |
| Best for | Spiky, unpredictable, new, or low-duty-cycle workloads | Steady, predictable, high-volume workloads |

### The cost cliff, computed

One WCU = 1 write/s of ≤1 KB. One month = 730 hours = 2,628,000 seconds.

**Provisioned, 1 WCU for a month:**
`$0.00065 × 730 = $0.4745`

**On-demand, the same number of writes if fully utilised:**
`2,628,000 writes × $0.625 / 1,000,000 = $1.6425`

> **Key insight:** on-demand costs about **3.5× more per unit of throughput** than provisioned at 100% utilisation (it was about 7× before the on-demand price cut of November 2024). The break-even is therefore around **29% average utilisation**: below that, on-demand is cheaper; above it, provisioned wins. Reserved Capacity at ~50% off pushes the break-even down to roughly 14%.

| Average utilisation of provisioned capacity | Cheaper mode |
|---|---|
| < 29% | On-demand |
| 29–40% | Roughly equal — favour on-demand for operational simplicity |
| > 40% | Provisioned with auto scaling |
| > 50% and predictable | Provisioned + **Reserved Capacity** |

Worked comparison — a table sustaining 2,000 writes/s during a 10-hour business day and ~0 overnight:

```
Writes per month = 2000/s x 36,000 s/day x 22 business days = 1,584,000,000
On-demand        = 1,584,000,000 x $0.625/1M                = $990.00

Provisioned at a flat 2000 WCU (must cover the peak)
                 = 2000 x $0.00065 x 730                    = $949.00
   ... but utilisation is only 1.584e9 / (2000 x 2,628,000) = 30%

Provisioned with Auto Scaling (target 70%, scales 200 <-> 2900 WCU)
   effective average ~900 WCU                               = $427.05
```

Auto Scaling turns a 30%-utilised provisioned table into a ~65%-utilised one and halves the bill. The flat-provisioned middle column is the configuration most teams actually ship.

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace dynamodb --resource-id table/AppTable \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --min-capacity 200 --max-capacity 4000

aws application-autoscaling put-scaling-policy \
  --service-namespace dynamodb --resource-id table/AppTable \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --policy-name wcu-target-70 --policy-type TargetTrackingScaling \
  --target-tracking-scaling-policy-configuration '{
     "TargetValue": 70.0,
     "PredefinedMetricSpecification": {"PredefinedMetricType":"DynamoDBWriteCapacityUtilization"},
     "ScaleOutCooldown": 60, "ScaleInCooldown": 300 }'
```

### Read/write unit arithmetic

| Operation | Units consumed |
|---|---|
| Write, item ≤ 1 KB | 1 WCU |
| Write, item 3.2 KB | 4 WCU (round **up** per KB) |
| Strongly consistent read, item ≤ 4 KB | 1 RCU |
| **Eventually** consistent read, ≤ 4 KB | **0.5 RCU** |
| Transactional read, ≤ 4 KB | **2 RCU** |
| Transactional write, ≤ 1 KB | **2 WCU** |
| `Query` returning 10 items totalling 30 KB | `ceil(30/4) = 8` RCU strong, 4 RCU eventual — **billed on total bytes read, not item count** |

**Gotcha:** `Query` and `Scan` are billed on the **bytes read before any `FilterExpression` is applied**. A `Scan` of a 100 GB table with a filter that returns 3 items consumes capacity for 100 GB — roughly 13 million RCU eventually consistent (26 million strongly consistent). This is the single most expensive accidental operation in DynamoDB and it is one line of code. Deny `dynamodb:Scan` in IAM for application roles and force the conversation.

---

## Streams and Lambda

DynamoDB Streams is an ordered, 24-hour change log, **per partition key**.

| `StreamViewType` | Record contains |
|---|---|
| `KEYS_ONLY` | Only the key attributes |
| `NEW_IMAGE` | The item after the change |
| `OLD_IMAGE` | The item before the change |
| `NEW_AND_OLD_IMAGES` | Both — the default choice for CDC |

```bash
aws dynamodb update-table --table-name AppTable \
  --stream-specification StreamEnabled=true,StreamViewType=NEW_AND_OLD_IMAGES
```

```hcl
resource "aws_lambda_event_source_mapping" "ddb_stream" {
  event_source_arn                   = aws_dynamodb_table.app.stream_arn
  function_name                      = aws_lambda_function.projector.arn
  starting_position                  = "LATEST"
  batch_size                         = 100
  maximum_batching_window_in_seconds = 5

  # Without these, ONE poison record blocks the shard for the full 24h retention
  maximum_retry_attempts        = 3
  maximum_record_age_in_seconds = 3600
  bisect_batch_on_function_error = true

  destination_config {
    on_failure { destination_arn = aws_sqs_queue.stream_dlq.arn }
  }

  filter_criteria {
    filter {
      pattern = jsonencode({
        eventName = ["INSERT", "MODIFY"]
        dynamodb  = { NewImage = { EntityType = { S = ["ORDER"] } } }
      })
    }
  }
}
```

| Property | Value |
|---|---|
| Retention | **24 hours**, not configurable |
| Ordering | Guaranteed **per partition key**; none across keys |
| Delivery | **Exactly once** into the stream; **at least once** to the consumer |
| Shards | Map to table partitions; Lambda concurrency = shard count (× `ParallelizationFactor`, up to 10) |
| Read cost | Lambda/Kinesis Adapter polling is **free** for Lambda; `GetRecords` API is billed |

### Common uses

| Pattern | Flow |
|---|---|
| Maintain a materialised view | Stream → Lambda → write an aggregate item back |
| Search index | Stream → Lambda → OpenSearch |
| Analytics | Stream → Kinesis Data Streams → Firehose → S3 → Athena |
| Cross-service events | Stream → Lambda → EventBridge (see the messaging deep dive) |
| Audit log | Stream with `NEW_AND_OLD_IMAGES` → S3 |

**Gotcha:** the default event-source-mapping behaviour is to retry a failing batch **until the 24-hour retention expires**, and because ordering is preserved per shard, that batch **blocks every subsequent record on the same shard** for up to 24 hours.

A single malformed item stops the entire downstream projection, and the symptom is "our search index stopped updating yesterday" with no errors anywhere except a Lambda `IteratorAge` metric climbing linearly.

Always set `maximum_retry_attempts`, `maximum_record_age_in_seconds`, `bisect_batch_on_function_error`, and an `on_failure` destination. Alarm on `IteratorAge > 60000` ms.

---

## Transactions and Their Cost

`TransactWriteItems` and `TransactGetItems` give ACID across up to **100 items** (or 4 MB) in **one region, one account**.

```python
ddb.transact_write_items(TransactItems=[
    # Decrement inventory only if enough remains
    {"Update": {
        "TableName": "AppTable",
        "Key": {"PK": {"S": "PROD#SKU-7"}, "SK": {"S": "#INVENTORY"}},
        "UpdateExpression": "SET qty = qty - :n",
        "ConditionExpression": "qty >= :n",
        "ExpressionAttributeValues": {":n": {"N": "2"}},
    }},
    # Create the order only if it does not already exist (idempotency)
    {"Put": {
        "TableName": "AppTable",
        "Item": {"PK": {"S": "ORDER#9001"}, "SK": {"S": "#META"},
                 "EntityType": {"S": "ORDER"}, "total": {"N": "129.98"}},
        "ConditionExpression": "attribute_not_exists(PK)",
    }},
    # Verify the customer is active without modifying them
    {"ConditionCheck": {
        "TableName": "AppTable",
        "Key": {"PK": {"S": "CUST#1001"}, "SK": {"S": "#META"}},
        "ConditionExpression": "#s = :active",
        "ExpressionAttributeNames": {"#s": "status"},
        "ExpressionAttributeValues": {":active": {"S": "ACTIVE"}},
    }},
], ClientRequestToken="order-9001-create")
```

| Property | Value |
|---|---|
| Max items | 100 |
| Max payload | 4 MB |
| Cost | **2× WCU** for writes, **2× RCU** for reads |
| Isolation | Serializable |
| Scope | One region, one account; **multiple tables allowed** |
| Idempotency | `ClientRequestToken`, **10-minute** window |
| Same item twice in one transaction | **Rejected** |
| Failure | All-or-nothing; `TransactionCanceledException` with per-item `CancellationReasons` |

### When *not* to use a transaction

| Instead of a transaction | Use |
|---|---|
| Single-item conditional update | `UpdateItem` with `ConditionExpression` — **1× cost, same atomicity** |
| Counter increment | `ADD` / `SET x = x + :n` — atomic natively |
| Cross-service consistency | **Saga pattern** — see `15-architecture-patterns/deep-dives/saga-pattern-compensating-transactions.deep-dive.md` |
| Eventual consistency is acceptable | Streams-driven projection |

> **Key insight:** a single-item conditional write is already atomic and costs **half** what the equivalent transaction does. The most common misuse of `TransactWriteItems` is wrapping one item in it "for safety" — paying double for a guarantee `UpdateItem` already provides. Transactions earn their cost only when **two or more items must change together**.

**Gotcha:** `TransactionCanceledException` has a `CancellationReasons` array, one entry per item, in the order you supplied them. Most SDK error handlers log only the exception message, which says nothing useful.

Always log `CancellationReasons` — it tells you exactly which `ConditionExpression` failed (`ConditionalCheckFailed`) versus which item was throttled (`ThrottlingError`) versus a genuine conflict (`TransactionConflict`). These three need completely different responses: reject, retry with backoff, and retry immediately respectively.

---

## Worked Example: E-Commerce Single-Table Design

### Step 1 — The access patterns (before any key design)

| # | Access pattern | Rate | Result | Entity |
|---|---|---|---|---|
| 1 | Get customer profile by customer ID | 5,000/s | 1 | Customer |
| 2 | Get customer by email (login) | 200/s | 1 | Customer |
| 3 | List a customer's addresses | 300/s | 1–5 | Address |
| 4 | List a customer's orders, newest first, paginated | 800/s | 25/page | Order |
| 5 | Get an order with all its line items | 1,200/s | 1 + 1–50 | Order, OrderItem |
| 6 | List all orders in `PENDING_FULFILMENT`, oldest first | 10/s | ~200 | Order |
| 7 | List products in a category, cheapest first | 400/s | 50/page | Product |
| 8 | Get product by SKU | 3,000/s | 1 | Product |
| 9 | Get current inventory for a SKU | 2,000/s | 1 | Inventory |
| 10 | List shipments for an order | 150/s | 1–3 | Shipment |
| 11 | Find an order by tracking number | 50/s | 1 | Shipment |
| 12 | List a customer's orders in a date range | 100/s | varies | Order |

Twelve patterns. Every one must resolve to `GetItem` or `Query`.

### Step 2 — What a relational modeller produces (and why it fails here)

```sql
CREATE TABLE customers    (customer_id PK, email UNIQUE, name, created_at);
CREATE TABLE addresses    (address_id PK, customer_id FK, line1, city, postcode);
CREATE TABLE orders       (order_id PK, customer_id FK, status, total, created_at);
CREATE TABLE order_items  (order_id FK, sku FK, qty, unit_price, PRIMARY KEY(order_id, sku));
CREATE TABLE products     (sku PK, category, name, price);
CREATE TABLE inventory    (sku PK, qty_available);
CREATE TABLE shipments    (shipment_id PK, order_id FK, tracking_number UNIQUE, carrier);
```

Translated naively into seven DynamoDB tables, here is what breaks:

| Pattern | Relational translation | What it actually costs in DynamoDB |
|---|---|---|
| #5 "order + items" | `JOIN orders ON order_items` | **2 requests**, 2× latency, no cross-request consistency |
| #4 "customer's orders" | `WHERE customer_id = ? ORDER BY created_at DESC` | `orders.PK = order_id` → **full table `Scan` with a filter**. At 10M orders this is ~$6 per query. |
| #6 "pending orders" | `WHERE status = 'PENDING'` | **Full `Scan`**, every time, 10/s |
| #7 "category by price" | `WHERE category=? ORDER BY price` | **Full `Scan`** |
| #11 "by tracking number" | `WHERE tracking_number = ?` | **Full `Scan`** of shipments |
| #2 "by email" | `WHERE email = ?` | **Full `Scan`** of customers |

> **Key insight:** the relational modeller's instinct is "the primary key is the entity's identity." In DynamoDB the primary key is **the access path**. Five of twelve patterns degrade to full-table `Scan` purely because the keys were chosen to identify rows rather than to answer questions. The design is not slow because DynamoDB is limited — it is slow because the key schema encodes no information about how the data is read.

The relational modeller's second instinct — "I'll add indexes" — produces one GSI per failing pattern. That is five GSIs, five sets of capacity to provision, five write amplification multipliers on every order write, and it still does not solve #5, because **a GSI cannot create a join**.

### Step 3 — The single-table key schema

```
Table: AppTable
  PK (S), SK (S)
  GSI1: GSI1PK (S), GSI1SK (S)      -- overloaded
  GSI2: GSI2PK (S), GSI2SK (S)      -- overloaded, sparse for status
```

### Step 4 — The item table

| Entity | PK | SK | GSI1PK | GSI1SK | GSI2PK | GSI2SK | Other attributes |
|---|---|---|---|---|---|---|---|
| Customer | `CUST#1001` | `#META` | `EMAIL#jo@ex.com` | `CUST#1001` | — | — | `EntityType=CUSTOMER`, `name`, `createdAt` |
| Address | `CUST#1001` | `ADDR#home` | — | — | — | — | `EntityType=ADDRESS`, `line1`, `city`, `postcode` |
| Address | `CUST#1001` | `ADDR#work` | — | — | — | — | `EntityType=ADDRESS`, … |
| Order (customer view) | `CUST#1001` | `ORDER#2026-11-29T14:02:03Z#9001` | — | — | — | — | `EntityType=ORDER_REF`, `orderId=9001`, `total`, `status` |
| Order (canonical) | `ORDER#9001` | `#META` | `CUST#1001` | `2026-11-29T14:02:03Z` | `STATUS#PENDING_FULFILMENT` | `2026-11-29T14:02:03Z` | `EntityType=ORDER`, `total=129.98`, `currency=EUR` |
| OrderItem | `ORDER#9001` | `ITEM#0001#SKU-7` | — | — | — | — | `EntityType=ORDER_ITEM`, `qty=2`, `unitPrice=64.99` |
| OrderItem | `ORDER#9001` | `ITEM#0002#SKU-9` | — | — | — | — | `EntityType=ORDER_ITEM`, … |
| Shipment | `ORDER#9001` | `SHIP#TRK-5501` | `TRACK#TRK-5501` | `ORDER#9001` | — | — | `EntityType=SHIPMENT`, `carrier=DHL` |
| Product | `PROD#SKU-7` | `#META` | `CAT#electronics` | `PRICE#0000006499` | — | — | `EntityType=PRODUCT`, `name`, `price=64.99` |
| Inventory | `PROD#SKU-7` | `#INVENTORY` | — | — | — | — | `EntityType=INVENTORY`, `qty=412` |

Note the deliberate choices:

- **`ORDER#9001` appears twice** — once under `CUST#1001` as a lightweight reference for pattern #4/#12, once as `PK=ORDER#9001` holding the canonical record plus its line items for pattern #5. That duplication is the "pre-join at write time" trade, and it is intentional.
- **`PRICE#0000006499`** — price in cents, zero-padded to 10 digits, so lexicographic sort equals numeric sort.
- **`ITEM#0001#SKU-7`** — a zero-padded ordinal so line items retain insertion order, with the SKU appended for uniqueness.
- **`GSI2PK` exists only on orders that are not yet fulfilled** — this is the sparse index for pattern #6.

### Step 5 — Every access pattern resolved

| # | Index | Key condition | Cost |
|---|---|---|---|
| 1 | base | `GetItem PK=CUST#1001, SK=#META` | 1 RCU |
| 2 | **GSI1** | `Query GSI1PK=EMAIL#jo@ex.com` | 0.5 RCU |
| 3 | base | `Query PK=CUST#1001 AND begins_with(SK,"ADDR#")` | 0.5 RCU |
| 4 | base | `Query PK=CUST#1001 AND begins_with(SK,"ORDER#")`, `ScanIndexForward=false`, `Limit=25` | ~1 RCU |
| 5 | base | `Query PK=ORDER#9001` → returns `#META` + all `ITEM#*` in **one call** | ~1–3 RCU |
| 6 | **GSI2** | `Query GSI2PK=STATUS#PENDING_FULFILMENT`, `ScanIndexForward=true` | proportional to **pending count only** |
| 7 | **GSI1** | `Query GSI1PK=CAT#electronics`, sorted by `GSI1SK` = padded price | ~5 RCU/page |
| 8 | base | `GetItem PK=PROD#SKU-7, SK=#META` | 1 RCU |
| 9 | base | `GetItem PK=PROD#SKU-7, SK=#INVENTORY` | 1 RCU |
| 10 | base | `Query PK=ORDER#9001 AND begins_with(SK,"SHIP#")` | 0.5 RCU |
| 11 | **GSI1** | `Query GSI1PK=TRACK#TRK-5501` | 0.5 RCU |
| 12 | base | `Query PK=CUST#1001 AND SK BETWEEN "ORDER#2026-11-01" AND "ORDER#2026-11-30T23:59:59Z"` | ~1 RCU |

**Twelve patterns. Two GSIs. Zero `Scan` operations.**

### Step 6 — Pattern #5 in full

```python
resp = ddb.query(
    TableName="AppTable",
    KeyConditionExpression="PK = :pk",
    ExpressionAttributeValues={":pk": {"S": "ORDER#9001"}},
)
```

Returns, in one round trip, in sort-key order:

```json
{
  "Items": [
    { "PK":{"S":"ORDER#9001"}, "SK":{"S":"#META"},
      "EntityType":{"S":"ORDER"}, "total":{"N":"129.98"},
      "status":{"S":"PENDING_FULFILMENT"} },
    { "PK":{"S":"ORDER#9001"}, "SK":{"S":"ITEM#0001#SKU-7"},
      "EntityType":{"S":"ORDER_ITEM"}, "qty":{"N":"2"}, "unitPrice":{"N":"64.99"} },
    { "PK":{"S":"ORDER#9001"}, "SK":{"S":"ITEM#0002#SKU-9"},
      "EntityType":{"S":"ORDER_ITEM"}, "qty":{"N":"1"}, "unitPrice":{"N":"0.00"} },
    { "PK":{"S":"ORDER#9001"}, "SK":{"S":"SHIP#TRK-5501"},
      "EntityType":{"S":"SHIPMENT"}, "carrier":{"S":"DHL"} }
  ],
  "Count": 4,
  "ScannedCount": 4,
  "ConsumedCapacity": { "TableName": "AppTable", "CapacityUnits": 0.5 }
}
```

`#META` sorts first because `#` (0x23) precedes `I` and `S` in ASCII — which is exactly why the metadata sort key is conventionally `#META` rather than `META`. The application dispatches on `EntityType`.

### Step 7 — The write path

Order creation touches three items atomically:

```python
ddb.transact_write_items(TransactItems=[
    {"Update": {   # decrement inventory, refuse if insufficient
        "TableName": "AppTable",
        "Key": {"PK": {"S": "PROD#SKU-7"}, "SK": {"S": "#INVENTORY"}},
        "UpdateExpression": "SET qty = qty - :n",
        "ConditionExpression": "qty >= :n",
        "ExpressionAttributeValues": {":n": {"N": "2"}}}},
    {"Put": {      # canonical order + sparse GSI2 key for the pending queue
        "TableName": "AppTable",
        "Item": {"PK":{"S":"ORDER#9001"}, "SK":{"S":"#META"},
                 "EntityType":{"S":"ORDER"},
                 "GSI1PK":{"S":"CUST#1001"}, "GSI1SK":{"S":"2026-11-29T14:02:03Z"},
                 "GSI2PK":{"S":"STATUS#PENDING_FULFILMENT"},
                 "GSI2SK":{"S":"2026-11-29T14:02:03Z"},
                 "total":{"N":"129.98"}, "status":{"S":"PENDING_FULFILMENT"}},
        "ConditionExpression": "attribute_not_exists(PK)"}},
    {"Put": {      # denormalised reference under the customer partition
        "TableName": "AppTable",
        "Item": {"PK":{"S":"CUST#1001"},
                 "SK":{"S":"ORDER#2026-11-29T14:02:03Z#9001"},
                 "EntityType":{"S":"ORDER_REF"}, "orderId":{"S":"9001"},
                 "total":{"N":"129.98"}, "status":{"S":"PENDING_FULFILMENT"}}}},
], ClientRequestToken="order-9001-create")
```

Fulfilment removes the item from the pending queue by **deleting the sparse key**:

```python
ddb.update_item(
    TableName="AppTable",
    Key={"PK": {"S": "ORDER#9001"}, "SK": {"S": "#META"}},
    UpdateExpression="SET #s = :f REMOVE GSI2PK, GSI2SK",
    ExpressionAttributeNames={"#s": "status"},
    ExpressionAttributeValues={":f": {"S": "FULFILLED"}},
)
```

GSI2 now contains only genuinely pending orders — pattern #6 reads ~200 items regardless of whether the table holds 10 million orders or 10 billion.

### Step 8 — Capacity and hot-key check

| PK pattern | Cardinality | Peak writes/s on one key | Risk |
|---|---|---|---|
| `CUST#<id>` | Millions | <10 | None |
| `ORDER#<id>` | Tens of millions | <5 | None |
| `PROD#SKU-7` | Thousands | **Flash sale: 5,000/s** | **Exceeds the 1,000 WCU partition ceiling** |

The `#INVENTORY` item for a hot SKU is a genuine hot key. Fix it with deterministic shards:

```
PK = "PROD#SKU-7#INV#00" .. "PROD#SKU-7#INV#09"  SK = "#INVENTORY"   (10 shards, qty split)
```

Decrement a randomly-chosen shard; read all 10 and sum for the displayed total. The per-shard `ConditionExpression` still prevents overselling that shard, and the aggregate is eventually correct. The alternative — a Redis counter in front of DynamoDB — is also valid, and strictly better if the display value must be exact in real time.

### The two sentences this example exists to produce

1. A DynamoDB primary key is **an access path, not an identity** — design it from the query list, never from the entity list.
2. **Duplication at write time is the price of single-request reads**, and it is a deliberate purchase, not a modelling failure.

**Gotcha:** the `ORDER_REF` duplication under `CUST#1001` means an order's `status` and `total` exist in **two** items. Any code path that updates one and not the other produces a customer-facing order list that disagrees with the order detail page.

The only safe implementations are (a) a `TransactWriteItems` updating both, or (b) a DynamoDB Streams consumer that projects `ORDER#<id>#META` changes onto the `ORDER_REF`. Choosing neither — and relying on every developer to remember — is how denormalised data diverges, and it diverges silently.

---

## Operational Reference

```bash
# --- Create a single-table design with two overloaded GSIs ---
aws dynamodb create-table --table-name AppTable \
  --attribute-definitions \
    AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S \
    AttributeName=GSI1PK,AttributeType=S AttributeName=GSI1SK,AttributeType=S \
    AttributeName=GSI2PK,AttributeType=S AttributeName=GSI2SK,AttributeType=S \
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST \
  --global-secondary-indexes \
    'IndexName=GSI1,KeySchema=[{AttributeName=GSI1PK,KeyType=HASH},{AttributeName=GSI1SK,KeyType=RANGE}],Projection={ProjectionType=ALL}' \
    'IndexName=GSI2,KeySchema=[{AttributeName=GSI2PK,KeyType=HASH},{AttributeName=GSI2SK,KeyType=RANGE}],Projection={ProjectionType=INCLUDE,NonKeyAttributes=[total,status,EntityType]}' \
  --stream-specification StreamEnabled=true,StreamViewType=NEW_AND_OLD_IMAGES \
  --sse-specification Enabled=true,SSEType=KMS

# --- Always ask for capacity; it is the only way to know what a query really costs ---
aws dynamodb query --table-name AppTable \
  --key-condition-expression "PK = :pk" \
  --expression-attribute-values '{":pk":{"S":"ORDER#9001"}}' \
  --return-consumed-capacity INDEXES

# --- PITR / backup ---
aws dynamodb update-continuous-backups --table-name AppTable \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
aws dynamodb restore-table-to-point-in-time \
  --source-table-name AppTable --target-table-name AppTable-restore \
  --restore-date-time 2026-11-29T13:00:00Z

# --- Global Tables (multi-region active-active) ---
aws dynamodb update-table --table-name AppTable \
  --replica-updates '[{"Create":{"RegionName":"us-east-1"}}]'

# --- Find the hot key ---
aws dynamodb update-contributor-insights \
  --table-name AppTable --contributor-insights-action ENABLE
aws cloudwatch get-metric-data --metric-data-queries file://top-keys.json \
  --start-time 2026-11-29T13:00:00Z --end-time 2026-11-29T15:00:00Z
```

### Limits worth memorising

| Limit | Value |
|---|---|
| Item size | 400 KB |
| Partition throughput | 3,000 RCU / 1,000 WCU |
| Partition storage | ~10 GB |
| Item collection (with LSI) | **10 GB hard** |
| LSIs per table | 5, **creation-time only** |
| GSIs per table | 20 (soft) |
| `Query`/`Scan` page | 1 MB |
| `BatchGetItem` | 100 items / 16 MB |
| `BatchWriteItem` | 25 items / 16 MB |
| `TransactWriteItems` | 100 items / 4 MB |
| Transaction idempotency window | 10 minutes |
| Streams retention | 24 hours |
| Table/account default throughput quota | 40,000 RCU / 40,000 WCU per table and per account (raisable) |
| Capacity mode switch | to on-demand 4 per 24 h; to provisioned any time |
| On-demand : provisioned price ratio | ~3.5× |
| On-demand break-even utilisation | ~29% |

### Alarms worth having

| Metric | Alarm on |
|---|---|
| `ThrottledRequests` / `WriteThrottleEvents` / `ReadThrottleEvents` | `> 0` |
| `SystemErrors` | `> 0` |
| `ConsumedWriteCapacityUnits` per **index** | approaching provisioned |
| `OnlineIndexPercentageProgress` | during a GSI backfill |
| Lambda `IteratorAge` on the stream | `> 60000` ms |
| `UserErrors` | spikes indicate a bad client deploy |

**Gotcha:** adding a GSI to a large live table triggers a **backfill** that reads the entire table. In provisioned mode this competes with production traffic and can throttle it; in on-demand mode it is invisible operationally but shows up as a one-off spike on the bill.

On a multi-TB table the backfill takes **hours to days**, during which `IndexStatus` is `CREATING` and the index returns incomplete results if queried. Plan GSI additions as scheduled changes with a known duration — treat "add an index" as a migration, not a config tweak.
