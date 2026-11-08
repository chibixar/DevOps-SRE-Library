# Deep Dive: S3 Consistency Model & Storage Classes

> **Scope:** S3 general purpose buckets — consistency and concurrency semantics, durability model,
> storage classes and their billing traps, lifecycle, versioning, multipart upload, request-rate
> scaling, replication, Object Lock and access-denied debugging. CloudFront in front of S3 is in
> [cloudfront-and-edge-caching.deep-dive.md](cloudfront-and-edge-caching.deep-dive.md); cross-region
> DR design in [aws-disaster-recovery-patterns.deep-dive.md](aws-disaster-recovery-patterns.deep-dive.md);
> KMS mechanics in [secrets-management-envelope-encryption.deep-dive.md](../../11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md).
> Tier 1 overview: [../aws.md](../aws.md) (S3).
>
> **Prices** below are approximate us-east-1 list prices in USD, used only to show the shape of the
> arithmetic — check the pricing page for your region before deciding.

---

## Table of Contents

- [The Consistency Model Today](#the-consistency-model-today)
- [The Historical Eventual Consistency Problem](#the-historical-eventual-consistency-problem)
- [Conditional Writes and Concurrency Control](#conditional-writes-and-concurrency-control)
- [Durability and Availability](#durability-and-availability)
- [Storage Classes: The Underlying Trade-offs](#storage-classes-the-underlying-trade-offs)
- [Intelligent-Tiering Internals](#intelligent-tiering-internals)
- [Lifecycle Policies](#lifecycle-policies)
- [Worked Example: Is Archiving Small Objects Worth It](#worked-example-is-archiving-small-objects-worth-it)
- [Versioning and Delete Markers](#versioning-and-delete-markers)
- [Multipart Upload](#multipart-upload)
- [Request Rate and Partitioning](#request-rate-and-partitioning)
- [Replication: CRR and SRR](#replication-crr-and-srr)
- [Object Lock and WORM](#object-lock-and-worm)
- [Encryption and Access Defaults](#encryption-and-access-defaults)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Interview / Review Questions](#interview--review-questions)

---

## The Consistency Model Today

Since **2020-12-01**, S3 provides **strong read-after-write consistency** for all object operations
in all regions, automatically, at no cost.

| Operation sequence | Guarantee |
|---|---|
| `PUT` new key → `GET` | Returns the new object |
| `PUT` overwrite → `GET` | Returns the new version, never the old |
| `DELETE` → `GET` | `404` (or the previous version is hidden behind a delete marker) |
| `PUT` / `DELETE` → `LIST` | Listing reflects the change immediately |
| Object tags / ACL / metadata update → read | Strongly consistent |
| **Bucket configuration** (versioning, policy, lifecycle, deletion/creation of bucket) | **Eventually consistent** |
| Two concurrent `PUT`s to one key | **Last writer wins**; each PUT is atomic, no partial/merged object |
| Event notifications | At-least-once, usually seconds, unordered (use the `sequencer` field) |

- **Atomic per key** — a reader sees either the full old or the full new object; never a mix.
- **No locking by default** — S3 does not serialize read-modify-write. Two writers that each read,
  modify and PUT can silently lose one update; see conditional writes.
- **Versioning enable** — AWS recommends waiting ~15 minutes after first enabling versioning before
  issuing writes that depend on it.
- **Cross-region** — consistency is per region. Replicas in another bucket are asynchronous.

**Gotcha:** "strong consistency" does not make S3 a database. Read-modify-write of a JSON manifest
by several workers still loses updates unless you use conditional writes or an external lock
(DynamoDB). Terraform's S3 backend added native S3 locking (`use_lockfile`, Terraform 1.10+) on
top of conditional writes, replacing the DynamoDB lock table.

---

## The Historical Eventual Consistency Problem

- **Before 2020-12** — read-after-write consistency only for **new** keys (with a caveat if a `GET`
  or `HEAD` for that key happened before the PUT). Overwrites and deletes were **eventually
  consistent**: a `GET` could return the old version, and a `LIST` could omit new keys.
- **Folklore it created** — "don't read your own write", cache-busting key suffixes, S3Guard for
  Hadoop/EMRFS consistent view, sleep-before-read. All obsolete for consistency purposes; still
  found in old runbooks.
- **Why it was hard** — S3 stores data redundantly across multiple AZs. A quorum-ack write with
  reads landing on any replica is cheap and highly available but can serve stale data.
- **What changed** — AWS re-architected the metadata/indexing layer (details not fully public:
  described as tighter cache coherence between the request path and the index) to make reads
  observe the latest committed write without a latency or availability regression.

> **Key insight:** S3 is a real-world case of moving along the PACELC trade-off without paying the
> usual latency cost — achieved by changing the internal metadata design, not by adding read
> quorums. See [replication-consistency-cap-theorem.deep-dive.md](../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md).

**Gotcha:** other S3-compatible stores (older MinIO configs, Ceph RGW multisite, some vendor
gateways) still have weaker guarantees, especially across sites. Code written for AWS S3's model
can break on them.

---

## Conditional Writes and Concurrency Control

| Header | On | Since | Semantics | Failure |
|---|---|---|---|---|
| `If-None-Match: *` | `PutObject`, `CompleteMultipartUpload` | 2024-08 | Write only if the key does **not** exist | `412 Precondition Failed` |
| `If-Match: <ETag>` | `PutObject`, `CompleteMultipartUpload` | 2024-11 | Write only if current ETag matches (compare-and-swap) | `412 Precondition Failed` |
| Concurrent conditional race | — | — | Another conditional write in flight on the key | `409 ConditionalRequestConflict` — retry |
| `If-Match` on `DeleteObject` | — | added later (2025) | Conditional delete | Check bucket-type support |

```bash
# Create-if-absent lock
aws s3api put-object --bucket locks-bucket --key jobs/nightly.lock \
  --body lock.json --if-none-match '*'

# Compare-and-swap on a manifest
etag=$(aws s3api head-object --bucket data --key manifest.json --query ETag --output text)
aws s3api put-object --bucket data --key manifest.json --body manifest.new.json --if-match "$etag"
```

### Enforcing conditional writes with a bucket policy

```json
{
  "Sid": "RequireIfNoneMatchOnPut",
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:PutObject",
  "Resource": "arn:aws:s3:::locks-bucket/jobs/*",
  "Condition": { "Null": { "s3:if-none-match": "true" } }
}
```

- **Lock pattern** — `If-None-Match: *` to acquire; delete to release; lifecycle expiration or a
  TTL field to recover from dead holders (S3 has no lease semantics).
- **Optimistic concurrency** — read ETag, modify, PUT with `If-Match`; on `412` re-read and retry.

**Gotcha:** for multipart objects the ETag is not an MD5 of the content — but it is still a valid
CAS token for `If-Match`. Never compare it to a locally computed MD5.

---

## Durability and Availability

| Class | Designed durability | Designed availability | SLA (availability) | AZs |
|---|---|---|---|---|
| Standard | 99.999999999% (11 nines) | 99.99% | 99.9% | ≥ 3 |
| Intelligent-Tiering | 11 nines | 99.9% | 99% | ≥ 3 |
| Standard-IA | 11 nines | 99.9% | 99% | ≥ 3 |
| **One Zone-IA** | 11 nines **within one AZ** | 99.5% | 99% | **1** |
| Glacier Instant Retrieval | 11 nines | 99.9% | 99% | ≥ 3 |
| Glacier Flexible Retrieval | 11 nines | 99.99% (after restore) | 99.9% | ≥ 3 |
| Glacier Deep Archive | 11 nines | 99.99% (after restore) | 99.9% | ≥ 3 |
| **Express One Zone** (directory buckets, since 2023-11) | 11 nines within one AZ | 99.95% | 99.9% | **1** |

- **11 nines intuition** — store 10,000,000 objects and expect to lose one every ~10,000 years on
  average from hardware failure. It says nothing about **deletion by you** — that is what
  versioning, Object Lock and replication protect against.
- **One Zone classes** — an AZ-level event (fire, flood) can destroy the data. Use only for
  reproducible data or secondary copies.
- **Express One Zone** — single-digit ms latency, session-based auth (`CreateSession`), separate
  `s3express` API namespace and directory-bucket semantics (no versioning, different LIST order).

**Gotcha:** durability is about bits, availability about requests. A 99.9% SLA allows ~43 minutes
of elevated errors per month — clients need retries with backoff regardless of class.

---

## Storage Classes: The Underlying Trade-offs

Each class trades retrieval latency and per-request cost against per-GB storage price, with
minimum-duration and minimum-size charges discouraging cold tiers for short-lived or small data.

| Class | Storage (USD/GB-mo, approx) | Retrieval fee | First-byte latency | Min duration | Min billable size |
|---|---|---|---|---|---|
| Standard | 0.023 | None | ms | None | None |
| Intelligent-Tiering | 0.023 → 0.0125 → 0.004 by tier + monitoring | None (access tiers) | ms (access tiers) | None | Objects < 128 KB not tiered |
| Standard-IA | 0.0125 | ~0.01 / GB | ms | 30 days | 128 KB |
| One Zone-IA | 0.01 | ~0.01 / GB | ms | 30 days | 128 KB |
| Glacier Instant Retrieval | 0.004 | ~0.03 / GB | ms | 90 days | 128 KB |
| Glacier Flexible Retrieval | 0.0036 | Expedited / Standard / Bulk (bulk free) | 1–5 min / 3–5 h / 5–12 h | 90 days | +40 KB overhead per object |
| Glacier Deep Archive | 0.00099 | Standard / Bulk | ≤ 12 h / ≤ 48 h | 180 days | +40 KB overhead per object |
| Express One Zone | ~0.11 (after 2025-04 price cut) | Per-request pricing, lower per request | single-digit ms | None | None |

### Billing mechanics that bite

| Mechanic | Rule | Example |
|---|---|---|
| Minimum duration | Delete/overwrite/transition early → charged for the remainder | Object deleted from Standard-IA on day 10 → billed 30 days |
| Minimum size | IA / Glacier IR bill each object as ≥ 128 KB | 1,000,000 × 4 KB objects in IA billed as 122 GB, not 3.8 GB |
| Archive overhead | Flexible / Deep: +8 KB at Standard price + 32 KB at archive price per object | Dominates for objects ≲ 100 KB |
| Retrieval | Per-GB fee + per-request fee | Restoring 50 TB from Deep Archive bulk ≈ 50,000 × 0.0025 = USD 125 + requests |
| Restore copy | Restored archive object sits as a temporary Standard copy for `Days` | Billed at Standard during that window |

```bash
aws s3api restore-object --bucket archive --key 2019/ledger.parquet \
  --restore-request '{"Days":3,"GlacierJobParameters":{"Tier":"Bulk"}}'
aws s3api head-object --bucket archive --key 2019/ledger.parquet --query Restore
# "ongoing-request=\"false\", expiry-date=\"Thu, 03 Dec 2026 00:00:00 GMT\""
```

**Gotcha:** One Zone-IA is the only non-Express class that drops multi-AZ redundancy — appropriate
only for data that exists durably elsewhere. Picking it for "cheap backups" removes the very
property backups are for.

---

## Intelligent-Tiering Internals

```
 PUT ──> Frequent Access ──30 days no access──> Infrequent Access ──90 days no access──> Archive Instant Access
             ^                                         |                                        |
             └─────────────── any access (GET) moves object back to Frequent ───────────────────┘

 Optional (opt-in per bucket/prefix/tag, asynchronous retrieval):
   Archive Access        after 90–730 days without access   (restore: minutes–hours)
   Deep Archive Access   after 180–730 days without access  (restore: ≤ 12 h)
```

| Aspect | Value |
|---|---|
| Monitoring fee | ~USD 0.0025 per 1,000 objects per month |
| Objects < 128 KB | Never tiered, always Frequent rate, **no monitoring fee** |
| Retrieval fee | None for access tiers |
| Lifecycle transition fee into Intelligent-Tiering | Per 1,000 objects |
| Min duration | None for access tiers |

### Worked example: monitoring fee vs savings

```
Object size 1 MB, cold after 30 days.
Savings per object per month (Frequent -> Infrequent):
  (0.023 − 0.0125) × 0.001 GB        = USD 0.0000105
Monitoring fee per object per month = 0.0025 / 1,000 = USD 0.0000025
Net saving ≈ USD 0.000008 per object -> worth it.

Object size 200 KB:
  (0.023 − 0.0125) × 0.0002 GB       = USD 0.0000021  < monitoring 0.0000025 -> loses money while infrequent.
Break-even object size ≈ 0.0000025 / 0.0105 GB ≈ 238 KB (Frequent -> IA only; deeper tiers lower it).
```

```bash
aws s3api put-bucket-intelligent-tiering-configuration --bucket data \
  --id archive-cold --intelligent-tiering-configuration '{
    "Id":"archive-cold","Status":"Enabled",
    "Filter":{"Prefix":"raw/"},
    "Tierings":[{"Days":180,"AccessTier":"ARCHIVE_ACCESS"},{"Days":365,"AccessTier":"DEEP_ARCHIVE_ACCESS"}]}'
```

**Gotcha:** enabling the optional Archive tiers turns synchronous `GET`s into `403 InvalidObjectState`
for archived objects — applications must handle restore. Only opt in for prefixes nobody reads
interactively.

---

## Lifecycle Policies

```json
{
  "Rules": [
    {
      "ID": "archive-old-logs",
      "Status": "Enabled",
      "Filter": { "And": { "Prefix": "logs/", "ObjectSizeGreaterThan": 131072 } },
      "Transitions": [
        { "Days": 30, "StorageClass": "STANDARD_IA" },
        { "Days": 90, "StorageClass": "GLACIER" }
      ],
      "Expiration": { "Days": 365 },
      "NoncurrentVersionTransitions": [
        { "NoncurrentDays": 30, "StorageClass": "GLACIER_IR" }
      ],
      "NoncurrentVersionExpiration": { "NoncurrentDays": 90, "NewerNoncurrentVersions": 3 }
    },
    {
      "ID": "cleanup",
      "Status": "Enabled",
      "Filter": {},
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 },
      "Expiration": { "ExpiredObjectDeleteMarker": true }
    }
  ]
}
```

| Rule | Constraint |
|---|---|
| Standard → Standard-IA / One Zone-IA | Allowed from day 0 since 2026-07; the 30-day minimum storage charge still applies |
| → Glacier classes | Allowed from day 0 |
| Transition order | Only "downhill" (Standard → IA → Glacier IR → Flexible → Deep), never back up |
| Small objects | Since **2024-09**, transitions skip objects < 128 KB by default; override with `ObjectSizeGreaterThan` / `ObjectSizeLessThan` |
| Evaluation | Asynchronous, roughly daily; day count rounds to next midnight UTC |
| Expiration billing | Stops once the object is eligible, even if deletion happens later |
| Conflicting rules | Expiration beats transition; among transitions, the cheaper class wins |
| Field names | `GLACIER` = Flexible Retrieval, `GLACIER_IR` = Instant Retrieval, `DEEP_ARCHIVE` |

```bash
aws s3api put-bucket-lifecycle-configuration --bucket logs --lifecycle-configuration file://lifecycle.json
aws s3api get-bucket-lifecycle-configuration --bucket logs
```

**Gotcha:** `put-bucket-lifecycle-configuration` **replaces** the whole configuration. Adding one rule
via CLI without including the existing rules deletes them — a common way to lose the abort-multipart
rule silently.

---

## Worked Example: Is Archiving Small Objects Worth It

**Setup:** 100,000,000 log objects × 50 KB = 5 TB (5,000 GB) in Standard, rarely read, kept 5 years.
Proposal: lifecycle to Deep Archive.

```
Standard, monthly:
  5,000 GB × 0.023                                   = USD 115.00

Deep Archive, monthly:
  data        5,000 GB × 0.00099                      = USD   4.95
  overhead    100,000,000 × 8 KB  = 800 GB × 0.023    = USD  18.40   (Standard-priced index)
              100,000,000 × 32 KB = 3,200 GB × 0.00099 = USD   3.17
  total                                              = USD  26.52
  saving vs Standard                                 = USD  88.48 / month

One-off transition requests:
  100,000,000 / 1,000 × ~0.05                         = USD 5,000

Payback = 5,000 / 88.48 ≈ 57 months  -> barely inside a 60-month retention, ignoring retrieval.
```

| Alternative | Result |
|---|---|
| Compact into 128 MB objects first (e.g. daily Parquet/tar), then archive | 5 TB / 128 MB ≈ 39,000 objects → transition cost ≈ USD 2, overhead negligible, saving ≈ USD 110/month |
| Glacier IR (128 KB minimum) | Each 50 KB object billed as 128 KB → 12.8 TB × 0.004 = USD 51/month + transitions — worse than Standard-IA math suggests |
| Leave in Standard, expire at 5 years | Simplest; USD 115/month |
| Default lifecycle since 2024-09 | Would **skip** these 50 KB objects entirely unless `ObjectSizeLessThan`/`GreaterThan` set |

> **Key insight:** for small objects, per-object charges (transition requests, archive overhead,
> minimum billable size, Intelligent-Tiering monitoring) dominate per-GB savings. Compaction beats
> clever storage-class choice. See [finops-cost-optimization.md](../../20-finops-cost-optimization/finops-cost-optimization.md).

**Gotcha:** S3 Storage Lens and Cost Explorer show bytes per class, not object-count economics.
Pull object counts and size histograms from S3 Inventory before approving an archive plan.

---

## Versioning and Delete Markers

```
Key: report.csv  (versioning Enabled)

PUT v1  ->  [v1]                         current = v1
PUT v2  ->  [v2, v1]                     current = v2, v1 noncurrent (billed)
DELETE  ->  [DM, v2, v1]                 current = delete marker -> GET returns 404
                                         v2, v1 still stored and billed
DELETE ?versionId=DM -> [v2, v1]         "undelete": v2 current again
DELETE ?versionId=v1 -> permanent removal of v1 (needs s3:DeleteObjectVersion)
```

| State | Meaning |
|---|---|
| Unversioned | Default; overwrite/delete is final |
| Enabled | Every write creates a version; cannot go back to Unversioned |
| Suspended | New writes get version ID `null`; existing versions stay |

- **NoncurrentVersionExpiration** with `NewerNoncurrentVersions` — keep N latest old versions, expire
  the rest after `NoncurrentDays`.
- **Expired object delete markers** — a delete marker with no versions behind it; clean with
  `ExpiredObjectDeleteMarker: true`, otherwise LIST performance degrades in heavily churned prefixes.
- **MFA Delete** — requires root + MFA to change versioning state or permanently delete versions;
  enabled only via CLI/API by the root user.

### Worked example: noncurrent growth

```
Bucket: 2 TB of current data, nightly full overwrite of 10% (200 GB), versioning on,
lifecycle only expires current versions after 365 days.

Noncurrent added per month ≈ 200 GB × 30 = 6,000 GB
After 12 months: ~72 TB noncurrent × 0.023 = USD ~1,656/month for data nobody sees in `aws s3 ls`.
With NoncurrentVersionExpiration NoncurrentDays=30: steady state ≈ 6 TB noncurrent ≈ USD 138/month.
```

```bash
aws s3api list-object-versions --bucket my-bucket --prefix logs/ \
  --query '{versions: length(Versions[?IsLatest==`false`]), markers: length(DeleteMarkers)}'
```

**Gotcha:** "I deleted everything and the bill did not drop" — in a versioned bucket a delete adds a
marker; every prior version is still stored and billed. Lifecycle rules written only for current
versions leave noncurrent versions accumulating indefinitely.

---

## Multipart Upload

| Limit | Value |
|---|---|
| Single `PUT` max | 5 GiB |
| Multipart recommended above | ~100 MB |
| Part size | 5 MiB – 5 GiB (last part may be smaller) |
| Max parts | 10,000 |
| Max object size | 50 TB (5 TB before 2025-12) |
| Multipart ETag | `"<md5-of-concatenated-part-md5s>-<parts>"` — not the object MD5 |

```
1 TiB object, 10,000 parts max:
  minimum part size = 1,099,511,627,776 / 10,000 ≈ 110 MB (≈ 105 MiB) -> choose 128 MiB parts (8,192 parts)
AWS CLI default chunk size 8 MiB: 8 MiB × 10,000 = ~78 GiB -> the CLI auto-raises chunk size for larger files
```

```bash
aws configure set default.s3.multipart_threshold 64MB
aws configure set default.s3.multipart_chunksize 128MB
aws configure set default.s3.max_concurrent_requests 32

aws s3api list-multipart-uploads --bucket my-bucket       # normally invisible abandoned uploads
aws s3api abort-multipart-upload --bucket my-bucket --key big.bin --upload-id "$UPLOAD_ID"
```

- **Integrity** — CRC32, CRC32C, SHA-1, SHA-256 and (since 2024-12) CRC64NVME checksums; newer SDKs
  and the CLI compute CRC-based checksums by default. Multipart uses composite or full-object checksums.
- **Parallelism** — parts upload independently and can be retried individually; throughput scales
  with concurrent part uploads until NIC or per-prefix limits.

**Gotcha:** an initiated but never completed or aborted upload keeps its parts in the bucket, billed,
and **invisible to `ListObjects`**. Every bucket needs `AbortIncompleteMultipartUpload` in lifecycle:

```json
{ "Rules": [{ "ID": "abort-incomplete-multipart", "Status": "Enabled", "Filter": {},
              "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 } }] }
```

---

## Request Rate and Partitioning

- **Per-prefix capacity** — at least **3,500** `PUT/COPY/POST/DELETE` and **11,000** `GET/HEAD`
  requests per second per partitioned prefix.
- **Automatic scaling** — since mid-2018 S3 splits partitions based on observed load; no hashed-prefix
  trick needed. Scaling is **gradual** — a cold prefix hit with a sudden 50,000 req/s burst returns
  `503 SlowDown` until partitions split.
- **Historical myth** — "randomize the first characters of keys" dates from when partitioning keyed
  on leading characters; sequential prefixes (`2026-11-30-00001`) concentrated load on one partition.

### Worked example: designing for 40,000 GET/s

```
Required: 40,000 GET/s sustained
Per prefix: 11,000 GET/s
Prefixes needed ≥ 40,000 / 11,000 ≈ 3.6 -> design ≥ 4 distinct prefixes, e.g. shard=00..07/
Use 8 for headroom: 8 × 11,000 = 88,000 GET/s potential after S3 has scaled partitions.
Pre-launch: ramp load over tens of minutes rather than step to peak.
```

| Where key design still matters | Why |
|---|---|
| LIST | Lexicographic, 1,000 keys per page — listing a huge flat namespace is slow and costly |
| Lifecycle / replication filters | Operate on prefixes and tags |
| IAM conditions | `s3:prefix`, resource ARNs per prefix |
| Cost allocation | Storage Lens prefix aggregation |

```bash
# SDK/CLI retry behaviour for 503 SlowDown
aws configure set default.retry_mode adaptive
aws configure set default.max_attempts 10
```

**Gotcha:** `503 SlowDown` from a hot prefix looks like an S3 outage in dashboards. Check
`5xxErrors` per prefix via request metrics filters and the client retry counts before escalating.

---

## Replication: CRR and SRR

```
Source bucket (versioned)                 Destination bucket (versioned, other region/account)
  PUT obj v7  ── replication rule ──async──>  obj v7 (same version ID), status REPLICA
  status PENDING -> COMPLETED / FAILED
```

```json
{
  "Role": "arn:aws:iam::111122223333:role/s3-replication",
  "Rules": [{
    "ID": "prod-to-dr",
    "Status": "Enabled",
    "Priority": 1,
    "Filter": { "Prefix": "" },
    "DeleteMarkerReplication": { "Status": "Enabled" },
    "SourceSelectionCriteria": { "SseKmsEncryptedObjects": { "Status": "Enabled" } },
    "Destination": {
      "Bucket": "arn:aws:s3:::prod-data-dr",
      "Account": "444455556666",
      "AccessControlTranslation": { "Owner": "Destination" },
      "EncryptionConfiguration": { "ReplicaKmsKeyID": "arn:aws:kms:eu-central-1:444455556666:key/abcd-..." },
      "ReplicationTime": { "Status": "Enabled", "Time": { "Minutes": 15 } },
      "Metrics": { "Status": "Enabled", "EventThreshold": { "Minutes": 15 } }
    }
  }]
}
```

```bash
aws s3api put-bucket-replication --bucket prod-data --replication-configuration file://replication.json
aws s3api head-object --bucket prod-data --key orders/2026/11/30.parquet --query ReplicationStatus
```

| Item | Replicated? |
|---|---|
| New objects after rule creation | Yes |
| Existing objects before rule | **No** — run S3 Batch Replication |
| Delete markers | Only if `DeleteMarkerReplication` enabled (filter-based V2 rules) |
| Version-specific deletes (`DELETE ?versionId=`) | **Never** — protects against malicious deletes |
| Objects that are themselves replicas | No (prevents loops in bidirectional setups); Batch Replication can |
| SSE-KMS objects | Only with `SseKmsEncryptedObjects` + destination key and KMS permissions |
| Objects in Glacier Flexible / Deep Archive at source | No |
| Lifecycle actions | No — configure lifecycle on both buckets |
| Metadata changes on replicas | Only with replica modification sync (bidirectional) |

- **RTC (Replication Time Control)** — SLA-backed, 99.9% of objects within 15 minutes; adds per-GB fee;
  metrics `ReplicationLatency`, `BytesPendingReplication`, `OperationsPendingReplication`; event
  `s3:Replication:OperationMissedThreshold`.
- **Without RTC** — best effort, usually fast, unbounded in pathological cases.

**Gotcha:** replication is asynchronous — it gives you an RPO, never zero. A cross-account
destination with `Owner: Destination` is the only way to keep a replica the source account's
admins cannot delete. See [aws-disaster-recovery-patterns.deep-dive.md](aws-disaster-recovery-patterns.deep-dive.md).

---

## Object Lock and WORM

| | **Governance mode** | **Compliance mode** | **Legal hold** |
|---|---|---|---|
| Who can delete/shorten | Principals with `s3:BypassGovernanceRetention` + header `x-amz-bypass-governance-retention: true` | **Nobody**, including root, until retention ends | Anyone with `s3:PutObjectLegalHold` can remove the hold |
| Duration | Retain-until date | Retain-until date (extend only) | Indefinite, no date |
| Use | Internal protection, testable | Regulatory WORM | Litigation, investigation |

- **Prerequisite** — versioning; Object Lock can be enabled on existing buckets since 2023-11
  (previously only at creation).
- **Scope** — locks a **version**; a plain `DELETE` still adds a delete marker (the locked version survives).
- **Default retention** — bucket-level default applied to new versions.

```bash
aws s3api put-object-lock-configuration --bucket org-cloudtrail-111111111111 \
  --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":365}}}'
aws s3api get-object-retention --bucket org-cloudtrail-111111111111 --key AWSLogs/.../file.json.gz --version-id "$V"
```

**Gotcha:** compliance-mode retention set too long cannot be undone — the only way out is closing the
account. Test with governance mode, and confirm retention periods with Legal/Compliance before
switching to compliance mode.

---

## Encryption and Access Defaults

| Default | Since | Effect |
|---|---|---|
| SSE-S3 on all new objects | 2023-01 | No unencrypted objects at rest |
| Block Public Access on for new buckets | 2023-04 | Public policies/ACLs rejected |
| Object Ownership = `BucketOwnerEnforced` for new buckets | 2023-04 | ACLs disabled; bucket owner owns every object |
| SSE-C disabled for new buckets | 2026-04 | SSE-C uploads get `403` until re-enabled in the bucket encryption configuration |

| Encryption | Key | Request overhead | Notes |
|---|---|---|---|
| SSE-S3 | AWS-owned | None | Default |
| SSE-KMS | Your KMS key | KMS call per object op unless **Bucket Key** enabled | Bucket Key cuts KMS requests by up to 99% |
| DSSE-KMS | Two layers with KMS | Higher | Dual-layer compliance requirements |
| SSE-C | Customer-supplied per request | None at KMS | Key must accompany every GET; lose key = lose data |

```bash
aws s3api put-bucket-encryption --bucket data --server-side-encryption-configuration '{
  "Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms",
    "KMSMasterKeyID":"arn:aws:kms:eu-west-1:111122223333:key/abcd-..."},"BucketKeyEnabled":true}]}'
```

**Gotcha:** SSE-KMS without Bucket Key at high request rates hits KMS request quotas (thousands to
tens of thousands per second per region, varies) and returns throttling errors that surface as S3
`503`/`ThrottlingException` — and adds KMS cost per request.

---

## Failure Modes and Debugging

### 403 AccessDenied decision walk

```
1. Account / bucket Block Public Access      -> blocks public grants regardless of policy
2. SCP / RCP in the org                       -> explicit deny wins (message may name the policy type)
3. VPC endpoint policy (if via gateway endpoint) -> silently restricts which buckets/actions
4. Bucket policy                              -> explicit Deny (e.g. aws:SourceVpce, aws:SecureTransport)
5. Identity policy                            -> needs Allow for same-account; cross-account needs BOTH sides
6. KMS key policy                             -> SSE-KMS object: kms:Decrypt on GET, kms:GenerateDataKey on PUT
7. Object ownership / ACL                     -> legacy buckets: object written by another account, ACLs enabled
8. Object state                               -> archived object returns 403 InvalidObjectState until restored
```

| Symptom | Cause | Check |
|---|---|---|
| `403` only via EKS pods, works from laptop | Gateway endpoint policy, or bucket policy `aws:SourceVpce` | `aws ec2 describe-vpc-endpoints --query 'VpcEndpoints[].PolicyDocument'` |
| `403` on GET, PUT works | SSE-KMS key policy lacks `kms:Decrypt` for reader | CloudTrail `Decrypt` event with `errorCode` |
| `403 InvalidObjectState` | Object in Glacier Flexible / Deep / IT Archive tier | `head-object` → `StorageClass`, `ArchiveStatus` |
| Bill keeps growing, `ls` shows little | Noncurrent versions, incomplete MPUs | `list-object-versions`, `list-multipart-uploads`, Storage Lens |
| `503 SlowDown` | Hot prefix scaling | Request metrics per prefix, client retries |
| `412 Precondition Failed` | Conditional write lost the race | Expected — re-read and retry |
| Replica missing objects | Pre-existing objects, KMS not configured, replica-of-replica | `ReplicationStatus`, `FAILED` count in replication metrics |
| Lambda triggered twice | At-least-once notifications | Idempotent handler keyed on `sequencer` + key |

| Evidence source | Captures | Latency / reliability |
|---|---|---|
| CloudTrail **management** events | Bucket-level API calls | Default on, ~5–15 min |
| CloudTrail **data** events | Object-level API calls with principal, `errorCode` | Opt-in, billed per event |
| Server access logs | Every request incl. anonymous, HTTP status, bytes | Best effort, hours delay, not guaranteed complete |
| S3 Inventory | Daily/weekly object list with class, size, encryption, replication status | Bulk analysis via Athena |
| Storage Lens | Org-wide usage and activity metrics | Daily |

```bash
aws s3api get-bucket-policy-status --bucket data
aws s3api get-public-access-block --bucket data
aws s3control get-public-access-block --account-id 111122223333
aws s3api get-bucket-ownership-controls --bucket data
aws s3api head-object --bucket data --key path/obj --query '{class:StorageClass,sse:ServerSideEncryption,kms:SSEKMSKeyId,repl:ReplicationStatus}'
```

**Gotcha:** S3 deliberately returns `403` instead of `404` for a missing key when the caller lacks
`s3:ListBucket` — to avoid revealing which keys exist. "Access denied" on a typo'd key is normal
without list permission; grant `s3:ListBucket` to get honest `404`s.

---

## Interview / Review Questions

1. What exactly changed in S3 consistency in 2020-12, and which operations are still eventually
   consistent today?
2. Two workers update the same JSON manifest in S3. How do you prevent lost updates without DynamoDB?
3. Why is "11 nines durability" not a backup strategy? What protects against deletion by your own admin?
4. When does Intelligent-Tiering cost more than Standard? Compute the break-even object size.
5. 100 million 50 KB objects: walk through the cost of moving them to Deep Archive and propose a better plan.
6. A versioned bucket's bill keeps rising although the team deletes data daily. Diagnose and fix.
7. What lifecycle rule should every bucket have, and what does `put-bucket-lifecycle-configuration`
   do to existing rules?
8. Explain the multipart ETag format. How large must parts be for a 2 TiB upload?
9. Is prefix randomization still needed? How do you plan for 40,000 GET/s on launch day?
10. List what S3 replication does **not** replicate by default and why version-specific deletes are excluded.
11. Governance vs compliance Object Lock: which would you use for CloudTrail logs, and how do you test it safely?
12. An EKS pod gets `403` on a bucket that works from a laptop with the same role. What layers do you check?
13. Why can SSE-KMS cause `503`s at high request rates, and what mitigates it?
14. Why does S3 return `403` instead of `404` for a missing key?
