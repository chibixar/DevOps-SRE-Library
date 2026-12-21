# Deep Dive: Log Compaction Internals

Compaction turns Kafka's append-only log into a durable, replayable key-value changelog: for
every key, the latest value survives forever; everything superseded is eventually reclaimed.
Segment file layout and offset mechanics are assumed — see
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Compaction vs Deletion

```properties
cleanup.policy=delete           # default — drop whole segments past retention
cleanup.policy=compact          # keep latest value per key, forever
cleanup.policy=compact,delete   # both: compact, AND age out old segments entirely
```

| | `delete` | `compact` |
|---|---|---|
| Unit of removal | Whole segment | Individual record |
| Trigger | Segment age / total log size | Dirty-byte ratio |
| Guarantee | "Data from the last N days" | "Latest value for every key ever written" |
| Log size bound | Time/size based | Bounded by **cardinality of the key space** |
| Offsets | Contiguous within retained range | **Sparse** — gaps where records were removed |
| Requires keys | No | **Yes** — the broker rejects null-key writes |

> **Key insight:** a compacted topic's size is governed by how many *distinct keys* exist, not
> by how much data you write. Writing 10 TB across 1 million keys compacts down to roughly
> 1 million records. Writing 10 TB across 10 billion keys compacts to nothing useful.

**Gotcha:** a compacted topic rejects records with a `null` key: the produce request fails with
`InvalidRecordException`. Null-key records already in the log from before the topic was switched
to `compact` are discarded when the cleaner rewrites those segments. Make sure every record is
keyed before changing `cleanup.policy`.

---

## Anatomy of a Compacted Log

```
           CLEAN / TAIL                      DIRTY / HEAD
  +---------------------------------+  +-------------------------+
  | already compacted at least once |  | never compacted         |
  | at most one record per key      |  | may contain duplicates  |
  | OFFSETS ARE SPARSE              |  | offsets contiguous      |
  +---------------------------------+  +-------------------------+
  ^                                  ^                           ^
  log start offset            cleaner point                  log end offset
                              (firstDirtyOffset)

  Active segment is NEVER compacted -- it is being written to.
```

| Term | Definition |
|---|---|
| **Tail / clean portion** | Everything before the cleaner point. Guaranteed at most one record per key |
| **Head / dirty portion** | From the cleaner point to the log end. Arbitrary duplicates |
| **Cleaner point** | Offset up to which compaction has completed. Persisted in `cleaner-offset-checkpoint` |
| **Active segment** | The segment currently being appended to. Always excluded from compaction |
| **Dirty ratio** | `dirty_bytes / (dirty_bytes + clean_bytes)` — the trigger metric |

```bash
# The cleaner's persisted state, one line per partition
cat /var/kafka-logs/cleaner-offset-checkpoint
# 0
# 3
# user-profiles 0 184203
# user-profiles 1 177901
# __consumer_offsets 12 9920104
#   ^topic        ^partition ^cleaner point (firstDirtyOffset)
```

**Gotcha:** the active segment is never compacted, so a low-traffic compacted topic can hold
duplicates indefinitely if the active segment never rolls. `segment.ms` (default 7 days) is the
backstop; on compacted topics it is commonly lowered to hours so the head actually becomes
eligible.

---

## The Cleaner Threads

```properties
log.cleaner.enable=true                    # default true; MUST be on or __consumer_offsets breaks
log.cleaner.threads=1                      # cleaner threads per broker
log.cleaner.dedupe.buffer.size=134217728   # 128 MB TOTAL, shared across all cleaner threads
log.cleaner.io.buffer.size=524288          # read/write buffer per thread
log.cleaner.io.max.bytes.per.second=1.7976931348623157E308   # throttle (default: unlimited)
log.cleaner.backoff.ms=15000               # sleep when no log is dirty enough
log.cleaner.min.cleanable.ratio=0.5        # default dirty ratio trigger
log.cleaner.delete.retention.ms=86400000   # default tombstone retention (24 h)
log.cleaner.min.compaction.lag.ms=0
log.cleaner.max.compaction.lag.ms=9223372036854775807
```

The cleaner loop, per thread:

1. **Pick the dirtiest log** — scan all compacted partitions, compute dirty ratio, select the
   highest that exceeds `min.cleanable.dirty.ratio`.
2. **Build the offset map** (pass 1) — see below.
3. **Recopy** (pass 2) — see below.
4. **Checkpoint** the new cleaner point, swap files, delete originals.
5. **Back off** `log.cleaner.backoff.ms` if nothing qualified.

```bash
# Cleaner health — these four metrics tell the whole story
# kafka.log:type=LogCleanerManager,name=max-dirty-percent
#     -> if this pins at 100 and stays, the cleaner is stuck or dead
# kafka.log:type=LogCleanerManager,name=time-since-last-run-ms
# kafka.log:type=LogCleaner,name=cleaner-recopy-percent
# kafka.log:type=LogCleaner,name=max-clean-time-secs
# kafka.log:type=LogCleaner,name=max-buffer-utilization-percent
#     -> near 100 means the dedupe buffer is too small (see gotcha)

grep -i "Cleaner 0" /var/log/kafka/log-cleaner.log | tail -20
```

**Gotcha:** if a cleaner thread throws, it **dies silently** and the broker keeps running. The
only symptoms are `max-dirty-percent` climbing to 100 and disks filling. On older versions a
single corrupt or oversized record could kill the thread permanently until broker restart.
Alert on `time-since-last-run-ms` exceeding ~10× `log.cleaner.backoff.ms`.

---

## Trigger: `min.cleanable.dirty.ratio`

```
dirty_ratio = dirty_bytes / (dirty_bytes + clean_bytes)

A partition becomes eligible when:
    dirty_ratio >= min.cleanable.dirty.ratio          (default 0.5)
 OR (now - earliest_dirty_record_timestamp) > max.compaction.lag.ms

A record becomes eligible only when:
    (now - record_timestamp) > min.compaction.lag.ms   (default 0)
```

| Config | Default | Raise it when | Lower it when |
|---|---|---|---|
| `min.cleanable.dirty.ratio` | 0.5 | CPU/IO cost of cleaning matters more than disk — cleaning is less frequent but each run does more work | You need compaction to converge fast (Streams changelogs, config topics); `0.1` is common |
| `min.compaction.lag.ms` | 0 | Consumers must be guaranteed to see every intermediate value for a window of time (CDC replay, audit) | Never needed by default |
| `max.compaction.lag.ms` | ∞ | — | Regulatory deletion deadlines (GDPR): forces compaction even on a mostly-clean log so tombstones actually take effect |
| `segment.ms` | 604800000 (7 d) | — | Low-traffic compacted topics, so the active segment rolls and becomes compactable |
| `segment.bytes` | 1073741824 (1 GiB) | — | 100–256 MB on compacted topics; the cleaner works segment-granular and smaller segments compact sooner |

> **Key insight:** `min.cleanable.dirty.ratio=0.5` means a compacted topic can legitimately sit
> at **twice** its compacted size and the cleaner will do nothing. That is correct behaviour,
> not a bug. If you need a tighter bound, lower the ratio — and accept more cleaner I/O.

```bash
# Per-topic override
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name user-profiles \
  --add-config 'cleanup.policy=compact,min.cleanable.dirty.ratio=0.1,segment.bytes=134217728,delete.retention.ms=86400000,min.compaction.lag.ms=0'
```

**Gotcha:** `min.compaction.lag.ms` and `max.compaction.lag.ms` are *record*-level and
*partition*-level respectively, and they interact. Setting `max.compaction.lag.ms` smaller than
`min.compaction.lag.ms` produces a log that is perpetually scheduled for cleaning but whose
records are never eligible — the cleaner spins without reclaiming anything.

---

## Pass 1: Building the Offset Map

The cleaner scans the **dirty** portion and builds an in-memory hash map:
`MD5(key) -> highest offset seen for that key`.

```
SkimpyOffsetMap layout:
  entry = 16-byte MD5 digest + 8-byte offset = 24 bytes
  slots = dedupe.buffer.size / 24, scaled by load factor

  log.cleaner.dedupe.buffer.size = 134217728 (128 MB)
  log.cleaner.io.buffer.load.factor = 0.9
  usable entries ~= 134217728 / 24 * 0.9 ~= 5,033,164 keys
```

| Parameter | Formula | 128 MB default |
|---|---|---|
| Bytes per entry | 24 (MD5 + long) | 24 |
| Max distinct keys per cleaning pass | `buffer × load_factor / 24` | ~5.0 M |
| Per thread | Buffer is **split** across `log.cleaner.threads` | 2 threads → ~2.5 M each |

**What happens when the map is too small:** the cleaner does not fail. It compacts only as much
of the dirty section as fits, advances the cleaner point partially, and leaves the rest for the
next pass. The result is a topic that never fully converges and a `cleaner-recopy-percent` that
stays high — lots of I/O, little reclaim.

```
Sizing worked out:
  Topic: user-profiles, 24 partitions, 40 million distinct user IDs
  Keys per partition = 40,000,000 / 24 = 1,666,667
  Bytes needed       = 1,666,667 x 24 / 0.9 = 44.4 MB per partition cleaned
  With log.cleaner.threads=2, each needs 44.4 MB -> buffer must be >= 88.8 MB
  Default 128 MB: adequate. At 200M keys it would NOT be.

  log.cleaner.dedupe.buffer.size=268435456    # 256 MB, headroom for growth
```

> **Key insight:** the dedupe buffer is sized by **distinct keys in the dirty section of a
> single partition**, not by topic size and not by total keys. Partitioning a high-cardinality
> compacted topic more widely is a legitimate way to keep each partition's key set inside the
> buffer.

**Gotcha:** `log.cleaner.dedupe.buffer.size` comes out of the **JVM heap**, and it is allocated
up front. Raising it to 1 GB on a broker with `-Xmx6g` consumes a sixth of the heap permanently.
Raise `-Xmx` in step, or reduce `log.cleaner.threads` so the same buffer goes further per thread.

---

## Pass 2: Recopy

With the map built, the cleaner walks segments **from the log start** (not from the cleaner
point — the clean tail must be re-examined, since a key in the tail may have been superseded in
the head) and writes survivors into new `.cleaned` segment files.

```
For each record R at offset O with key K:
    map_offset = offsetMap.get(K)

    KEEP  if  map_offset == null                    (key not in dirty section at all)
    KEEP  if  O >= map_offset                       (this IS the latest occurrence)
    DROP  if  O <  map_offset                       (superseded by a later write)

    Additional rule for tombstones (value == null):
    KEEP  if  batch has no delete horizon yet (stamp now + delete.retention.ms) or now < horizon
    DROP  otherwise                                  (tombstone has served its purpose)
```

File-level choreography — the reason compaction is crash-safe:

```
1. write      00000000000000000000.log.cleaned      (survivors only)
               00000000000000000000.index.cleaned
               00000000000000000000.timeindex.cleaned
2. flush + fsync the .cleaned files
3. rename     *.cleaned  ->  *.swap
4. delete     the original *.log / *.index / *.timeindex
5. rename     *.swap     ->  *.log / *.index / *.timeindex

On restart, the broker's recovery logic completes any interrupted sequence by
inspecting which of .cleaned / .swap exist.
```

Two further behaviours that matter operationally:

- **Segment grouping** — the cleaner merges several small post-compaction segments into one
  output segment up to `segment.bytes`, preventing a compacted log from degenerating into
  thousands of tiny files.
- **Offsets are preserved, not renumbered** — a surviving record keeps its original offset. This
  is why compacted logs have gaps, and why a consumer must never assume `offset+1` exists.

**Gotcha:** compaction temporarily needs disk space for the `.cleaned` copies **in addition to**
the originals. A compacted partition at 95% disk cannot be compacted — the operation that would
free space requires free space first. Budget headroom equal to the largest partition's clean
size.

---

## Tombstones and `delete.retention.ms`

A **tombstone** is a record with a non-null key and a `null` value. It means "this key is
deleted."

```
Why tombstones can't be removed immediately:

  t=0    producer sends  (user-42, null)      <- delete user 42
  t=0    consumer C is 6 hours behind
  t=1m   cleaner runs, removes BOTH the old (user-42, {...}) value
         AND the tombstone, because the tombstone is "just another superseded record"
  t=6h   consumer C reaches this part of the log
         -> C sees NOTHING about user-42
         -> C's local materialised view STILL CONTAINS user-42 with its old value
         -> PERMANENT divergence; C never learns about the delete
```

The fix is the two-phase tombstone lifecycle:

```
Phase A  (compaction run 1)
   The tombstone SUPERSEDES the old value -> old value removed.
   The tombstone itself is RETAINED, and the segment's last-modified
   timestamp is recorded.

   <------------- delete.retention.ms (default 86400000 = 24 h) ------------->
   During this window, any consumer reading the log WILL observe the tombstone.

Phase B  (a later compaction run, after the window)
   The tombstone itself is removed. The key now has no trace in the log.
```

| Config | Scope | Default | Meaning |
|---|---|---|---|
| `delete.retention.ms` | Topic | 86400000 (24 h) | Minimum time a tombstone is retained *after* the compaction that made it the only record for its key |
| `log.cleaner.delete.retention.ms` | Broker | 86400000 | Cluster default for the above |

> **Key insight:** `delete.retention.ms` is a **correctness** setting, not a storage setting. It
> must exceed the worst-case time any consumer can be behind — including a consumer that is
> offline for maintenance and resumes later. Set it to your maximum tolerable consumer downtime,
> not to whatever makes disks smallest.

Sizing it:

```
  Max consumer downtime tolerated         : 24 h  (overnight deploy window)
  Longest observed restore/rebuild time   : 4 h   (Streams state store restore)
  Safety factor                           : 2x
  delete.retention.ms = (24 + 4) * 2 = 56 h -> 201600000
```

**Gotcha:** the clock does **not** start when the tombstone is produced. It starts when a
compaction run processes the segment containing it. On a topic with
`min.cleanable.dirty.ratio=0.5` and low write volume, that first compaction may be weeks away —
so a tombstone can live far longer than `delete.retention.ms` suggests. Conversely, for GDPR-
style "must be gone within N days" requirements, `delete.retention.ms` alone is not sufficient;
you also need `max.compaction.lag.ms` to force the compaction to happen.

---

## `cleanup.policy=compact,delete`

Both policies run. Compaction keeps the latest value per key; deletion then removes whole
segments older than `retention.ms` regardless of whether they held the only copy of a key.

```
retention.ms = 7 days, cleanup.policy = compact,delete

  Day 0   key "A" written, value v1
  Day 1-6 no further writes for "A"
  Day 7   the segment holding (A, v1) ages out and is DELETED
          -> key "A" is GONE even though v1 was its latest value
```

| Policy | Semantics | Use for |
|---|---|---|
| `compact` | Latest value per key, **forever** | Streams changelogs, config topics, `__consumer_offsets` |
| `compact,delete` | Latest value per key, **for `retention.ms`** | Windowed-store changelogs, time-bounded CDC, any keyspace that grows unboundedly over time |
| `delete` | Time/size window of all records | Event streams |

The legitimate use case is **unbounded key spaces**: a Kafka Streams windowed store generates a
new key per `(key, window)` pair, so the key space grows forever and pure compaction would never
bound the log. `compact,delete` with `retention.ms` ≥ window retention is the correct policy —
and Streams sets it automatically for windowed changelogs.

**Gotcha:** `compact,delete` on a topic that is someone's source of truth is silent data loss.
A key not updated within `retention.ms` vanishes. Never apply it to a materialised-state topic
where "no recent update" is normal.

---

## Primary Use Cases

| Use case | Key | Value | Why compaction |
|---|---|---|---|
| **Streams state store changelog** | Store key | Latest state | Restore = replay changelog. Compaction bounds restore time to O(distinct keys), not O(all updates) |
| **`__consumer_offsets`** | `(group, topic, partition)` | Latest committed offset | Built-in compacted topic; this is why `log.cleaner.enable=false` breaks consumer groups |
| **`__transaction_state`** | `transactional.id` | Latest transaction state | Same mechanism for the transaction coordinator |
| **CDC / database mirror** | Primary key | Latest row image | Full-table snapshot obtainable by reading from offset 0 |
| **Config / feature-flag topic** | Config key | Latest value | New service instance bootstraps full config by reading the topic |
| **Entity cache topic** | Entity ID | Latest entity | Consumers build a complete local lookup table from the log alone |

> **Key insight:** compaction is what makes "the log is the database" practical. Without it,
> rebuilding a materialised view means replaying every change ever made. With it, you replay
> approximately one record per key.

**Gotcha:** `__consumer_offsets` is compacted with `segment.bytes=104857600` and
`min.cleanable.dirty.ratio=0.5` by default, and it has 50 partitions. On a cluster with very
many consumer groups committing frequently, it is often the single most cleaner-intensive topic
on the broker — and if the cleaner falls behind on it, offset lookups slow and group
coordination degrades. Check its dirty ratio before anything else when the cleaner looks sick.

---

## Worked Example: Tracing a Compaction Run

**Topic:** `user-profiles`, partition 0, `cleanup.policy=compact`,
`segment.bytes=4096` (tiny, for the example; 4.0+ rejects values below 1 MB), `delete.retention.ms=86400000`,
`min.cleanable.dirty.ratio=0.5`. "Now" is `2026-03-15T12:00:00Z`.

### Before: log contents

```
SEGMENT 00000000000000000000.log      (clean, last compacted 2026-03-10)
+--------+-----------+-------------------------+----------------------+
| Offset | Key       | Value                   | Timestamp            |
+--------+-----------+-------------------------+----------------------+
|   0    | user-001  | {"tier":"free"}         | 2026-03-01T08:00:00Z |
|   3    | user-002  | {"tier":"free"}         | 2026-03-01T09:00:00Z |
|   7    | user-003  | {"tier":"pro"}          | 2026-03-02T10:00:00Z |
|  11    | user-004  | {"tier":"free"}         | 2026-03-02T11:00:00Z |
+--------+-----------+-------------------------+----------------------+
   note the sparse offsets: 1,2,4,5,6,8,9,10 were removed in an earlier run

SEGMENT 00000000000000000012.log      (dirty)
+--------+-----------+-------------------------+----------------------+
|  12    | user-001  | {"tier":"pro"}          | 2026-03-11T08:00:00Z |
|  13    | user-005  | {"tier":"free"}         | 2026-03-11T09:00:00Z |
|  14    | user-002  | NULL  (tombstone)       | 2026-03-11T10:00:00Z |
|  15    | user-001  | {"tier":"enterprise"}   | 2026-03-12T08:00:00Z |
|  16    | user-006  | {"tier":"pro"}          | 2026-03-12T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000017.log      (dirty)
+--------+-----------+-------------------------+----------------------+
|  17    | user-003  | NULL  (tombstone)       | 2026-03-13T08:00:00Z |
|  18    | user-005  | {"tier":"pro"}          | 2026-03-13T09:00:00Z |
|  19    | user-001  | {"tier":"enterprise"}   | 2026-03-14T08:00:00Z |
|  20    | user-007  | {"tier":"free"}         | 2026-03-14T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000021.log      (ACTIVE — excluded from compaction)
+--------+-----------+-------------------------+----------------------+
|  21    | user-004  | {"tier":"pro"}          | 2026-03-15T08:00:00Z |
|  22    | user-008  | {"tier":"free"}         | 2026-03-15T09:00:00Z |
+--------+-----------+-------------------------+----------------------+
```

### Eligibility check

```
clean_bytes (segment 0)        = 1,840
dirty_bytes (segments 12, 17)  = 4,120     [active segment excluded from BOTH]
dirty_ratio = 4120 / (4120 + 1840) = 0.691

0.691 >= min.cleanable.dirty.ratio (0.5)  ->  ELIGIBLE
```

### Pass 1 — offset map over the dirty section (offsets 12–20)

```
MD5(key) -> latest offset in dirty range

  user-001 -> 19        (seen at 12, 15, 19; keep highest)
  user-002 -> 14        (tombstone)
  user-003 -> 17        (tombstone)
  user-005 -> 18        (seen at 13, 18)
  user-006 -> 16
  user-007 -> 20

6 entries x 24 bytes = 144 bytes of a 128 MB buffer. Trivially fits.
```

### Pass 2 — recopy, walking from offset 0

| Offset | Key | map lookup | Rule applied | Verdict |
|---|---|---|---|---|
| 0 | user-001 | 19 | `0 < 19` → superseded | **DROP** |
| 3 | user-002 | 14 | `3 < 14` → superseded by tombstone | **DROP** |
| 7 | user-003 | 17 | `7 < 17` → superseded by tombstone | **DROP** |
| 11 | user-004 | *absent* | Not in dirty section → latest known | **KEEP** |
| 12 | user-001 | 19 | `12 < 19` | **DROP** |
| 13 | user-005 | 18 | `13 < 18` | **DROP** |
| 14 | user-002 | 14 | `14 == 14`, tombstone already 4 days old, but this is the *first* compaction to process it, so the retention clock starts **now** | **KEEP** (tombstone, clock starts) |
| 15 | user-001 | 19 | `15 < 19` | **DROP** |
| 16 | user-006 | 16 | `16 == 16` | **KEEP** |
| 17 | user-003 | 17 | `17 == 17`, tombstone, clock starts now | **KEEP** (tombstone) |
| 18 | user-005 | 18 | `18 == 18` | **KEEP** |
| 19 | user-001 | 19 | `19 == 19` | **KEEP** |
| 20 | user-007 | 20 | `20 == 20` | **KEEP** |
| 21, 22 | — | — | Active segment, not processed | **KEEP** (untouched) |

### After: log contents

```
SEGMENT 00000000000000000000.log      (new clean tail; grouped into one segment)
+--------+-----------+-------------------------+----------------------+
|  11    | user-004  | {"tier":"free"}         | 2026-03-02T11:00:00Z |
|  14    | user-002  | NULL  (tombstone)       | 2026-03-11T10:00:00Z |
|  16    | user-006  | {"tier":"pro"}          | 2026-03-12T09:00:00Z |
|  17    | user-003  | NULL  (tombstone)       | 2026-03-13T08:00:00Z |
|  18    | user-005  | {"tier":"pro"}          | 2026-03-13T09:00:00Z |
|  19    | user-001  | {"tier":"enterprise"}   | 2026-03-14T08:00:00Z |
|  20    | user-007  | {"tier":"free"}         | 2026-03-14T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000021.log      (active, unchanged)
+--------+-----------+-------------------------+----------------------+
|  21    | user-004  | {"tier":"pro"}          | 2026-03-15T08:00:00Z |
|  22    | user-008  | {"tier":"free"}         | 2026-03-15T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

Records: 15 -> 9     Offsets present: 11,14,16,17,18,19,20,21,22
cleaner point advanced to 21
```

Note that `user-004` now appears **twice** — at offset 11 (clean tail) and offset 21 (active
segment). That is expected and correct: the active segment was not eligible, so the duplicate
survives until the next run after that segment rolls.

### The next run, 24+ hours later

The first run at `2026-03-15T12:00:00Z` set the delete horizon to 24 h later; the next compaction
happens at `2026-03-17T03:00:00Z` (39 h later, past `delete.retention.ms` of 24 h):

| Offset | Key | Verdict | Reason |
|---|---|---|---|
| 11 | user-004 | **DROP** | Superseded by offset 21, now compactable |
| 14 | user-002 | **DROP** | Tombstone past `delete.retention.ms` — removed for good |
| 17 | user-003 | **DROP** | Same |
| 16, 18, 19, 20 | — | KEEP | Still the latest for their keys |
| 21, 22 | — | KEEP | Latest for `user-004`, `user-008` |

```
Final state: 6 records for 6 distinct live keys.
  user-001 -> enterprise   (offset 19)
  user-005 -> pro          (offset 18)
  user-006 -> pro          (offset 16)
  user-007 -> free         (offset 20)
  user-004 -> pro          (offset 21)
  user-008 -> free         (offset 22)
  user-002, user-003 -> absent entirely (deleted, tombstones reclaimed)

15 records written originally -> 6 retained. Steady-state size == key cardinality.
```

### Verifying it yourself

```bash
# Dump a segment with keys visible
kafka-dump-log.sh --files /var/kafka-logs/user-profiles-0/00000000000000000000.log \
  --print-data-log --deep-iteration
# offset: 14 position: 212 CreateTime: 1773223800000 keySize: 8 valueSize: -1 ...
#   payload: null              <- valueSize: -1 IS the tombstone marker

# Watch the dirty ratio move
# JMX kafka.log:type=LogCleanerManager,name=max-dirty-percent

# Force a compaction for testing: write enough to push the ratio over,
# then lower the threshold temporarily
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name user-profiles --add-config min.cleanable.dirty.ratio=0.01

# Read the compacted result from the beginning
kafka-console-consumer.sh --bootstrap-server b1:9092 --topic user-profiles \
  --from-beginning --property print.key=true --property print.offset=true \
  --property print.timestamp=true
```

**Gotcha:** `kafka-console-consumer.sh` prints tombstones as a key with the value `null`, which
is visually indistinguishable from the literal string `"null"` in a JSON payload. Add
`--property null.literal=<TOMBSTONE>` or inspect `valueSize: -1` in `kafka-dump-log.sh` output
when the distinction matters — confusing the two has produced real incidents where a
deserialiser treated a tombstone as a malformed record and crashed the consumer in a loop.
