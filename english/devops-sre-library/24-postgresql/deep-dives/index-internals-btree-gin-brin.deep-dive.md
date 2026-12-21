# Deep Dive: Index Internals — B-tree, GIN, GiST, BRIN, Hash

Physical structure of each access method, what query shapes each one actually serves, index bloat mechanics, and a worked sizing decision on a large table.

> **Key insight:** choosing an index type is choosing a physical data structure. "Which index is faster" is the wrong question; "what shape is my data, and what shape is my predicate" determines the answer before any benchmark runs.

---

## B-tree Physical Structure

PostgreSQL's B-tree is a Lehman–Yao B-link tree: every page has a **right-link** to its sibling, which allows readers to proceed concurrently with page splits without locking the whole level.

```
                         META PAGE (block 0)
                         fast root -> block 412
                                  |
                                  v
  level 2 (root)   +----------------------------------------+
                   | [k:100|->p1] [k:500|->p2] [k:900|->p3]  |--right-> (none)
                   +----------------------------------------+
                        /             |              \
  level 1 (internal) +-------+   +-------+      +-------+
                     |  ...  |-->|  ...  |----->|  ...  |-->
                     +-------+   +-------+      +-------+
                       /   \        /   \          /   \
  level 0 (leaf)  +------+ +------+ +------+ +------+ +------+
                  |k,TID |>|k,TID |>|k,TID |>|k,TID |>|k,TID |   <- doubly-linked
                  +------+ +------+ +------+ +------+ +------+
                                                   ^
                                    leaf scan proceeds along right-links
```

**Per-page layout** — the same 8 KB page structure as the heap, with a `BTPageOpaqueData` special area holding `btpo_prev`, `btpo_next`, `btpo_level`, and flags.

| Property | Value |
|---|---|
| Page size | 8 KB |
| Max index entry size | `~2704 B` (1/3 of a page) — larger values error with `index row size ... exceeds btree version 4 maximum` |
| Default fillfactor | 90 (leaf), internal pages packed to 70 |
| Fanout, `bigint` key (8 B key + 6 B TID + 4 B ItemId ≈ 20 B) | ~370 entries/page |
| Fanout, 40-char `text` key | ~140 entries/page |

**Height for realistic row counts** (bigint key, ~370 fanout, 90% fill ≈ 333 effective):

| Rows | Leaf pages | Height (levels) | Buffer reads per point lookup |
|---|---|---|---|
| 10 K | 30 | 2 (root + leaf) | 2 index + 1 heap = 3 |
| 1 M | 3,000 | 3 | 3 index + 1 heap = 4 |
| 100 M | 300,000 | 4 | 4 index + 1 heap = 5 |
| 10 B | 30,000,000 | 5 | 5 index + 1 heap = 6 |

> **Key insight:** a B-tree over 10 billion rows is only one level deeper than one over 1 million. B-tree lookup cost is essentially flat across realistic data sizes — which is why "the table got big so the index got slow" is almost always bloat, cache-miss rate, or a wrong plan, not tree depth.

**How a scan executes:**

```
1. Read the meta page -> fast root block.
2. Descend: at each internal page, binary-search the key, follow the child pointer.
   If the key is greater than the page's high key, follow the RIGHT-LINK instead
   (a concurrent split moved it) -- this is the Lehman-Yao concurrency trick.
3. At the leaf, binary-search to the first matching entry.
4. For a range scan, walk right-links across leaves, emitting TIDs in key order.
5. For each TID: heap fetch (Index Scan), or check the VM and skip (Index Only Scan),
   or accumulate into a bitmap and fetch in physical order (Bitmap Heap Scan).
```

```sql
CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT * FROM bt_metap('idx_orders_created_at');
--  magic | version | root | level | fastroot | fastlevel | allequalimage
-- 340322 |       4 |  412 |     3 |      412 |         3 | t

SELECT type, live_items, dead_items, avg_item_size, page_size, free_size
FROM bt_page_stats('idx_orders_created_at', 412);
```

**Gotcha:** `level` from `bt_metap` is 0-based for the leaf level, so `level = 3` means a **4-level** tree. Off-by-one here is a common source of confusion when estimating I/O per lookup.

---

## Index-Only Scans and the Visibility Map

An index entry stores the key and a TID, but **not** whether the row is visible. To avoid the heap fetch, PostgreSQL consults the visibility map: if the TID's page is marked all-visible, the index tuple alone is sufficient.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT created_at FROM orders WHERE created_at >= '2026-01-01';
```

```
Index Only Scan using idx_orders_created_at on orders
  (cost=0.57..8412.33 rows=412044 width=8) (actual time=0.031..84.2 rows=411980 loops=1)
  Index Cond: (created_at >= '2026-01-01'::date)
  Heap Fetches: 0                       <-- the fast path
  Buffers: shared hit=2184
```

```
  Heap Fetches: 388201                  <-- VM stale: an Index Only Scan that isn't
  Buffers: shared hit=2184 read=191044
```

| Requirement for a true index-only scan | Check |
|---|---|
| Every column referenced (SELECT list, WHERE, ORDER BY) is in the index | Use `INCLUDE` for payload columns (PG11+) |
| Visibility map is current for the pages touched | `VACUUM` the table; check `Heap Fetches` |
| Access method supports it | B-tree, and GiST/SP-GiST for some opclasses. **GIN never does** |

```sql
-- Covering index: keys for ordering/filtering, INCLUDE for payload (PG11+).
CREATE INDEX idx_orders_cover ON orders (customer_id, created_at) INCLUDE (total_amount, status);
```

- **`INCLUDE` columns live only in leaf pages** — they do not inflate internal pages or reduce fanout, and they are not usable for `Index Cond` or ordering.
- **`INCLUDE` on a unique index** adds payload without affecting the uniqueness constraint.

**Gotcha:** `Heap Fetches` on a heavily-updated table is never zero for long, because every update un-sets the all-visible bit for the page. Index-only scans are a read-mostly optimisation; on a hot OLTP table they quietly degrade into ordinary index scans with extra planning optimism.

---

## B-tree Deduplication (PG13+)

Before PG13, a thousand rows with the same key stored a thousand full index tuples. PG13 stores one **posting list** tuple holding the key once plus an array of TIDs.

```
Pre-PG13 leaf page:            PG13+ with deduplication:
 [k='active' | TID1]            [k='active' | TID1,TID2,TID3,...,TID187]   <- one tuple
 [k='active' | TID2]            [k='pending'| TID1,...,TID42]
 [k='active' | TID3]
 ... 187 entries
```

| Aspect | Detail |
|---|---|
| Enabled by | `deduplicate_items = on` (default), per-index storage parameter |
| Applies to | Non-unique indexes with low cardinality; **also unique indexes**, where it compacts version churn from updates |
| Requires | `allequalimage` opclass support — equal values must be byte-identical (fails for `numeric`, `float` with `-0`, some collations) |
| Typical gain | 2–5× size reduction on low-cardinality columns; dramatically reduces the "unique index bloat from UPDATE churn" problem |
| Gained on existing index by | `REINDEX` after upgrading to PG13+ — it is not retroactive |

```sql
SELECT indexrelid::regclass, bt_metap.allequalimage
FROM pg_index JOIN LATERAL bt_metap(indexrelid::regclass::text) ON true
WHERE indrelid = 'orders'::regclass;

ALTER INDEX idx_orders_status SET (deduplicate_items = off);  -- rarely useful
```

**Gotcha:** upgrading to PG13+ with `pg_upgrade` does **not** rebuild indexes, so no deduplication benefit appears until you `REINDEX CONCURRENTLY`. Teams report "PG13 didn't shrink our indexes at all" and conclude the feature doesn't work.

---

## Index Bloat and REINDEX

Index pages are not merged when entries are deleted. VACUUM removes dead index entries (phase 2) and puts fully-empty pages on the index's free page list for reuse — but it **never shrinks the index file** and never rebalances partially-empty pages.

```
After a large DELETE + VACUUM:
  [leaf 90% full][leaf 4% full][leaf 2% full][leaf 95% full][leaf 3% full]
                      ^^^^ reusable only for keys in THAT key range ^^^^
```

| Bloat driver | Mechanism |
|---|---|
| **Random-key inserts + deletes** | Page splits leave half-full pages scattered across the key space |
| **Non-HOT updates** | Every update inserts a new index entry; the old becomes dead until vacuumed |
| **Bulk deletes** | Leaves wide, sparsely-populated key ranges that only similar keys can refill |
| **Monotonic key + delete-old pattern** | The classic worst case: always insert at the right edge, always delete at the left — left pages become permanently empty but the file never shrinks |

```sql
-- Exact measurement (reads the whole index):
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstatindex('idx_orders_created_at');
--  version | tree_level | index_size  | root_block_no | internal_pages | leaf_pages |
--  avg_leaf_density | leaf_fragmentation
--        4 |          3 | 4294967296  |           412 |           1204 |     519000 |
--              31.44   |              62.8

-- Cheap proxy: unused indexes (drop before you bother reindexing them)
SELECT s.relname AS table, s.indexrelname AS index,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, s.idx_scan
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

| `avg_leaf_density` | Interpretation |
|---|---|
| > 80% | Healthy |
| 50–80% | Normal churn, not worth acting on |
| < 50% | Significant bloat; reindex will roughly halve the size |
| < 30% | Severe; reindex is clearly worth the effort |

```sql
-- PG12+: online, no ACCESS EXCLUSIVE for the bulk of the work.
REINDEX INDEX CONCURRENTLY idx_orders_created_at;
REINDEX TABLE CONCURRENTLY orders;
```

**Gotcha:** `REINDEX CONCURRENTLY` that fails or is cancelled leaves an **invalid** index named `<original>_ccnew` consuming disk and being maintained on every write while never being used for reads. Find them with `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` and drop them explicitly — nothing cleans them up automatically.

---

## GIN: Generalized Inverted Index

GIN indexes **the elements inside a value**, not the value: one entry per array element, per JSONB key/value, per lexeme.

```
         GIN structure
  entry tree (B-tree over KEYS/elements)
       |
       +-- key 'postgres' -> posting LIST  (few TIDs, inline in the entry)
       +-- key 'database' -> posting TREE  (many TIDs: a separate B-tree of TIDs)
       +-- key 'index'    -> posting LIST
                                |
  pending list (fastupdate=on): unsorted, appended-to buffer of new entries
       [new entry][new entry][new entry]...  flushed into the main tree by
                                             VACUUM or when it exceeds gin_pending_list_limit
```

| Property | Detail |
|---|---|
| **Good for** | `@>`, `<@`, `?`, `?&`, `?\|` on arrays/JSONB; `@@` full-text search; trigram `LIKE '%x%'` via `pg_trgm` |
| **Bad at** | Range/ordering queries; anything needing sorted output; index-only scans (**never** supported) |
| **Build cost** | Expensive; raise `maintenance_work_mem` substantially before a build |
| **Update cost** | A single row insert may touch many entries (one per element) — this is what `fastupdate` mitigates |
| **Size** | Usually smaller than an equivalent set of B-trees, but larger than BRIN by orders of magnitude |

**Operator classes matter enormously for JSONB:**

```sql
-- Default jsonb_ops: indexes every key AND every value. Supports ? ?& ?| @> <@
CREATE INDEX idx_doc_gin ON documents USING gin (payload);

-- jsonb_path_ops: indexes hashes of full key->value PATHS only. Supports @> only.
-- Typically 3-5x smaller and faster for containment queries.
CREATE INDEX idx_doc_gin_path ON documents USING gin (payload jsonb_path_ops);

-- Trigram substring search
CREATE EXTENSION pg_trgm;
CREATE INDEX idx_name_trgm ON customers USING gin (full_name gin_trgm_ops);
SELECT * FROM customers WHERE full_name ILIKE '%mendoz%';
```

**The `fastupdate` pending list trade-off:**

| `fastupdate` | Write path | Read path |
|---|---|---|
| `on` (default) | Appends to an unsorted pending list — fast, O(1)-ish | **Every query must linearly scan the entire pending list** in addition to the main tree |
| `off` | Inserts directly into the entry/posting trees — slower writes | Consistent read latency |

```sql
ALTER INDEX idx_doc_gin SET (fastupdate = off);
ALTER INDEX idx_doc_gin SET (gin_pending_list_limit = '2MB');  -- cap the scan cost
SELECT pg_size_pretty(pg_relation_size('idx_doc_gin')), gin_clean_pending_list('idx_doc_gin');
```

**Gotcha:** `fastupdate = on` produces a sawtooth latency profile on search queries — fast right after a vacuum, progressively slower as the pending list grows toward `gin_pending_list_limit` (default 4 MB), then fast again. Teams chase "random" p99 spikes in search endpoints for weeks before finding this. For read-latency-sensitive search, set `fastupdate = off`.

---

## GiST: Generalized Search Tree

GiST is a *framework* for balanced trees over types with no natural total order. Each internal node stores a **predicate that is true for everything below it** (e.g. a bounding box containing all child geometries).

| Property | Detail |
|---|---|
| **Lossy by design** | The internal predicate over-approximates. The index returns candidates; the executor re-checks each one against the actual value (`Recheck Cond` in EXPLAIN) |
| **Used by** | PostGIS geometry, `range` types, `tsquery`, `point`/`box`, `btree_gist` for exclusion constraints, `pg_trgm` similarity |
| **Supports** | `&&` overlap, `@>` containment, `<<` / `>>` positional, **nearest-neighbour `ORDER BY geom <-> point` (KNN)** — a capability GIN does not have |
| **vs GIN for full-text** | GiST is smaller and faster to build/update but lossy and slower to query; GIN is larger, slower to update, faster and exact for search. **Default to GIN for `tsvector`** |

```sql
CREATE EXTENSION btree_gist;
-- Exclusion constraint: no two bookings for the same room may overlap in time.
ALTER TABLE bookings ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (room_id WITH =, during WITH &&);

-- KNN: 10 nearest stores, ordered by distance, using the index for ordering
CREATE INDEX idx_stores_geom ON stores USING gist (location);
SELECT name, location <-> ST_Point(121.0, 14.6) AS dist
FROM stores ORDER BY location <-> ST_Point(121.0, 14.6) LIMIT 10;
```

**SP-GiST** is the space-partitioning sibling (quadtrees, radix trees) — non-balanced, disjoint partitions. Best for `inet`/`cidr` prefix matching and `text` prefix search.

**Gotcha:** a GiST index whose bounding predicates overlap heavily (e.g. geometries inserted in random order, or very long-lived ranges mixed with short ones) degenerates toward a sequential scan, because a search descends many branches. `gist_buffering` during build and `CLUSTER`ing on the geometry help; plain "add a GiST index" without considering data distribution often disappoints.

---

## BRIN: Block Range Index

BRIN stores, per **range of heap blocks** (default 128 pages = 1 MB), a tiny summary — for `minmax`, just the min and max value.

```
  heap:  [blocks 0-127] [blocks 128-255] [blocks 256-383] ...
            |                 |                  |
  BRIN:  min=2026-01-01   min=2026-01-03    min=2026-01-06
         max=2026-01-03   max=2026-01-06    max=2026-01-09

  Query: WHERE created_at = '2026-01-07'
    -> range 1: 01-01..01-03  SKIP
    -> range 2: 01-03..01-06  SKIP
    -> range 3: 01-06..01-09  SCAN all 128 blocks, filter row by row
```

| Property | Detail |
|---|---|
| **Size** | Astonishingly small. A BRIN on a 500 GB table is typically **a few hundred KB to a few MB** |
| **Build/maintain cost** | Near-zero; inserts just widen the summary for the current range |
| **Hard requirement** | **Physical correlation** between column values and heap block order |
| **Returns** | A bitmap of candidate blocks → always a `Bitmap Heap Scan` with a recheck. Never a point lookup, never index-only |
| **Opclasses** | `minmax` (default), `minmax_multi` (PG14+, tolerates outliers), `bloom` (PG14+, equality on uncorrelated data), `inclusion` for ranges/geometry |

```sql
CREATE INDEX idx_events_ts_brin ON events USING brin (created_at) WITH (pages_per_range = 32);

-- Check correlation FIRST -- this number decides whether BRIN is viable at all.
SELECT attname, correlation, n_distinct
FROM pg_stats WHERE tablename = 'events' AND attname IN ('created_at','customer_id');
--   attname   | correlation | n_distinct
-- -------------+-------------+------------
--  created_at  |      0.9998 |         -1     <- BRIN excellent
--  customer_id |      0.0021 |     412880     <- BRIN useless

-- Summarize ranges added since the last autovacuum (otherwise new blocks are unsummarized):
SELECT brin_summarize_new_values('idx_events_ts_brin');
-- Or, PG10+, let it happen automatically:
ALTER INDEX idx_events_ts_brin SET (autosummarize = on);
```

| `correlation` | BRIN verdict |
|---|---|
| > 0.95 (or < −0.95) | Excellent — append-only timestamps, monotonic IDs |
| 0.5–0.95 | Marginal; consider `minmax_multi` or smaller `pages_per_range` |
| < 0.5 | **Useless.** Every range's min/max spans the whole value domain, so no range is ever skipped and the "index scan" reads the whole table *plus* the index |

> **Gotcha:** BRIN silently degrades rather than failing. A BRIN on a well-correlated column stays excellent until one of these happens:
>
> - `UPDATE`s relocate rows.
> - A `pg_repack` rewrites the table in a different order.
> - A backfill inserts historical rows at the physical end.
>
> Correlation is a *property of current physical layout*, not of the schema, and nothing warns you when it decays — monitor `pg_stats.correlation` for any column with a BRIN on it.

---

## Hash Indexes

| Era | Status |
|---|---|
| **Pre-PG10** | **Not WAL-logged.** Not crash-safe, not replicated to standbys, had to be manually `REINDEX`ed after any crash. Universally advised against |
| **PG10+** | Fully WAL-logged, crash-safe, replicated. Gained single-page vacuum and better bucket splits |

| Aspect | Hash | B-tree |
|---|---|---|
| Supports | `=` only | `=`, `<`, `>`, `BETWEEN`, `ORDER BY`, prefix `LIKE 'abc%'` |
| Size on long keys | Smaller — stores a 32-bit hash, not the value | Stores the full key |
| Unique constraints | **Not supported** | Supported |
| Multicolumn | **Not supported** | Supported |
| Index-only scans | **Not supported** (value isn't stored) | Supported |

```sql
-- The one clear win: equality lookups on long values, e.g. URLs or long tokens.
CREATE INDEX idx_url_hash ON pages USING hash (url);   -- url averages 180 bytes
-- Hash index: ~45 MB.  Equivalent B-tree: ~410 MB.
```

**Gotcha:** hash indexes are still a niche choice even post-PG10, because the moment anyone needs `ORDER BY`, a range, or a unique constraint on that column, you need the B-tree anyway and end up maintaining both. Reach for hash only when the key is long, the workload is strictly equality, and the size difference is material.

---

## Partial, Expression, and Multicolumn Indexes

**Partial indexes** — index only the rows matching a predicate:

```sql
-- Classic: a queue table where only a tiny fraction is pending.
CREATE INDEX idx_jobs_pending ON jobs (created_at) WHERE status = 'pending';
-- 400 M-row table, 8,000 pending rows -> index is ~200 KB instead of ~12 GB.

-- Partial UNIQUE: only one active subscription per customer, unlimited cancelled ones.
CREATE UNIQUE INDEX uq_active_sub ON subscriptions (customer_id) WHERE status = 'active';
```

- The planner uses a partial index only if it can **prove** the query predicate implies the index predicate. `WHERE status = 'pending'` matches; `WHERE status = $1` **does not** (unless the generic plan is discarded for a custom plan with the literal).
- Partial indexes break HOT updates for any column in the predicate — changing `status` is an indexed-column change.

**Expression indexes** — index the result of a function:

```sql
CREATE INDEX idx_customers_lower_email ON customers (lower(email));
SELECT * FROM customers WHERE lower(email) = 'a@b.com';   -- must match EXACTLY

CREATE INDEX idx_orders_month ON orders (date_trunc('month', created_at));
CREATE INDEX idx_payload_status ON events ((payload->>'status'));
```

- The function must be `IMMUTABLE`. `now()`, `to_char(ts, ...)` with a session timezone, and most `timestamptz`→`date` casts are not.
- **`ANALYZE` collects separate statistics for the expression**, which is often an underrated secondary benefit — it fixes estimation for that expression, not just access.

**Multicolumn column order:**

```
Index on (a, b, c) can serve:
   WHERE a = ?                        YES (prefix)
   WHERE a = ? AND b = ?              YES (prefix)
   WHERE a = ? AND b = ? AND c = ?    YES (full)
   WHERE a = ? AND c = ?              PARTIAL - descends on a, filters c in the leaves
   WHERE b = ?                        NO useful descent (full index scan at best)
   ORDER BY a, b                      YES (ordered output, no sort node)
   ORDER BY b                         NO
```

| Rule | Reasoning |
|---|---|
| **Equality columns first, range column last** | `WHERE a = 1 AND b > 5` on `(a, b)` is one contiguous leaf range; on `(b, a)` it is many |
| **Put the `ORDER BY` columns in index order after the equality columns** | Eliminates the Sort node entirely |
| **Most selective first is a myth** when equality is involved | With all-equality predicates, any order gives the same leaf range; what matters is which *prefixes* other queries need |
| **One index can serve many queries via its prefixes** | `(tenant_id, status, created_at)` serves 3 query shapes — prefer this over three separate indexes |

**Gotcha:** `(a, b)` and `(b, a)` are *not* interchangeable, but the planner will still use `(a, b)` for a `WHERE b = ?` query as a full index scan when the index is much smaller than the table — producing a plan that looks indexed in EXPLAIN but reads the entire index. Check `Index Cond:` vs `Filter:` in the plan output: a predicate under `Filter` was not used for descent.

---

## Decision Table: Data Shape → Index Type

| Data / query shape | Index | Why |
|---|---|---|
| Equality or range on a scalar, moderate cardinality | **B-tree** | Default. Ordering, uniqueness, index-only scans |
| `ORDER BY col LIMIT n` | **B-tree** on `col` | Ordered leaf scan, no sort |
| Highly selective subset of a huge table (`status='pending'`) | **Partial B-tree** | Index is orders of magnitude smaller |
| `lower(x) = ?`, `payload->>'k' = ?` | **Expression B-tree** | Also fixes statistics for the expression |
| `=` on long text/URLs, no ordering ever needed | **Hash** (PG10+) | 32-bit hash vs full key |
| Array containment `tags @> ARRAY['x']` | **GIN** | One entry per element |
| JSONB containment `payload @> '{"a":1}'` | **GIN `jsonb_path_ops`** | 3–5× smaller than `jsonb_ops` |
| JSONB key existence `payload ? 'k'` | **GIN `jsonb_ops`** | `path_ops` doesn't support `?` |
| Full-text `tsvector @@ tsquery` | **GIN** | Exact, fast; GiST only if update rate dominates |
| `LIKE '%substring%'` | **GIN `gin_trgm_ops`** | The only index that serves leading-wildcard LIKE |
| Geometry overlap / nearest-neighbour | **GiST** | Bounding-box tree, KNN support |
| Range overlap `&&`, exclusion constraints | **GiST** (+ `btree_gist`) | The only AM supporting `EXCLUDE` |
| IP prefix / text prefix partitioning | **SP-GiST** | Disjoint space partitioning |
| Huge append-only table, range query on a monotonic column | **BRIN** | Megabytes instead of gigabytes |
| Equality on an *uncorrelated* column of a huge table, and you can accept false positives | **BRIN `bloom`** (PG14+) | Tiny, probabilistic |
| Append-only but with occasional out-of-order inserts | **BRIN `minmax_multi`** (PG14+) | Tolerates outliers that would ruin plain minmax |

---

## Worked Example: Indexing a 1.4-Billion-Row Event Table

**Table:** `telemetry.device_events`, append-only ingest from IoT devices.

```sql
\d+ telemetry.device_events
--  Column      | Type                     | Notes
-- -------------+--------------------------+----------------------------
--  event_id    | bigint                   | PK, identity
--  device_id   | uuid                     | 2.1 M distinct devices
--  recorded_at | timestamptz              | monotonically increasing on insert
--  event_type  | text                     | 14 distinct values
--  payload     | jsonb                    | ~340 bytes average
--
-- 1,418,000,000 rows, heap = 612 GB, insert rate 24,000 rows/s, zero UPDATEs.
```

```sql
SELECT attname, correlation, n_distinct, avg_width
FROM pg_stats WHERE schemaname='telemetry' AND tablename='device_events';
--   attname    | correlation | n_distinct  | avg_width
-- -------------+-------------+-------------+-----------
--  event_id    |      1.0000 |          -1 |         8
--  recorded_at |      0.9997 |    -0.42    |         8
--  device_id   |      0.0008 |     2100000 |        16
--  event_type  |      0.0412 |          14 |         9
--  payload     |     -0.0021 |          -1 |       341
```

**Three query shapes to serve:**

| # | Query | Frequency | SLO |
|---|---|---|---|
| Q1 | `WHERE recorded_at BETWEEN a AND b` (hour/day windows, dashboards) | 400/min | < 2 s |
| Q2 | `WHERE device_id = ? ORDER BY recorded_at DESC LIMIT 100` (device detail page) | 1,200/min | < 50 ms |
| Q3 | `WHERE payload @> '{"alarm":"overheat"}'` over the last 7 days | 20/min | < 5 s |

### Candidate analysis

| Candidate | Est. size | Build time | Insert overhead | Serves |
|---|---|---|---|---|
| B-tree on `recorded_at` | **31 GB** | ~70 min | ~8% | Q1 excellently, Q2 partially |
| BRIN on `recorded_at`, `pages_per_range=128` | **1.1 MB** | ~4 min | ~0% | Q1 |
| B-tree on `(device_id, recorded_at DESC)` | **58 GB** | ~130 min | ~15% | Q2 |
| BRIN on `device_id` | 1.1 MB | 4 min | 0% | **Nothing** — correlation 0.0008 |
| GIN `jsonb_ops` on `payload` | **212 GB** | ~6 h | ~35% | Q3 and key-existence |
| GIN `jsonb_path_ops` on `payload` | **61 GB** | ~3 h | ~20% | Q3 only (`@>`) |
| Partial GIN `jsonb_path_ops` WHERE recent | **1.2 GB** | ~4 min | ~1% | Q3 for the 7-day window |

### Reasoning per query

**Q1 → BRIN, not B-tree.** `recorded_at` correlation is 0.9997 (pure append). A 1-hour window is ~86 M rows across a contiguous ~37 GB block span.

```sql
CREATE INDEX idx_de_recorded_brin ON telemetry.device_events
  USING brin (recorded_at) WITH (pages_per_range = 32, autosummarize = on);
```

```
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM telemetry.device_events
WHERE recorded_at >= '2026-06-01 00:00' AND recorded_at < '2026-06-01 01:00';

Aggregate  (actual time=1284.3..1284.3 rows=1 loops=1)
  ->  Bitmap Heap Scan on device_events (actual time=12.1..1102.8 rows=86412004 loops=1)
        Recheck Cond: ((recorded_at >= ...) AND (recorded_at < ...))
        Rows Removed by Index Recheck: 412881         <- BRIN's block granularity
        Heap Blocks: lossy=4788224
        Buffers: shared hit=4788228 read=4
        ->  Bitmap Index Scan on idx_de_recorded_brin (actual time=11.9..11.9 rows=47882240 loops=1)
              Buffers: shared hit=4                   <- FOUR buffer reads for the whole index
Execution Time: 1284.9 ms
```

- **1.1 MB of index, 4 buffer reads, 1.28 s** against the 2 s SLO.
- A 31 GB B-tree would finish in ~1.1 s — a 14% improvement for **28,000× the index size** and an 8% write-throughput tax on a 24 K rows/s ingest. Not worth it.

**Q2 → B-tree, mandatory.** `device_id` correlation is 0.0008; BRIN cannot skip a single range. A 100-row lookup needs a point descent.

```sql
CREATE INDEX CONCURRENTLY idx_de_device_recorded
  ON telemetry.device_events (device_id, recorded_at DESC);
```

```
Limit  (actual time=0.071..0.312 rows=100 loops=1)
  ->  Index Scan using idx_de_device_recorded on device_events
        (actual time=0.069..0.298 rows=100 loops=1)
        Index Cond: (device_id = 'c3f1...'::uuid)
        Buffers: shared hit=104
Execution Time: 0.344 ms
```

- 58 GB is a real cost, but it is the **only** structure that meets a 50 ms SLO at 1,200 req/min.
- Column order matters: `(device_id, recorded_at DESC)` makes the `LIMIT 100` a contiguous leaf read with **no Sort node**. `(recorded_at, device_id)` would require scanning every event for all devices in time order.

**Q3 → partial GIN, scoped to the query's own window.** A full GIN on `payload` costs 61–212 GB and a 20–35% ingest tax, to serve 20 queries/min that only ever look back 7 days.

```sql
CREATE INDEX CONCURRENTLY idx_de_payload_recent
  ON telemetry.device_events USING gin (payload jsonb_path_ops)
  WHERE recorded_at > '2026-05-25';
ALTER INDEX idx_de_payload_recent SET (fastupdate = off);  -- predictable search latency
```

```
Bitmap Heap Scan on device_events (actual time=88.4..3204.1 rows=1882 loops=1)
  Recheck Cond: (payload @> '{"alarm": "overheat"}'::jsonb)
  Filter: (recorded_at > '2026-05-25'::timestamptz)
  ->  Bitmap Index Scan on idx_de_payload_recent (actual time=84.1..84.1 rows=1882 loops=1)
Execution Time: 3241.7 ms
```

- 1.2 GB instead of 61 GB; ~1% ingest overhead instead of 20%.
- The partial predicate must be **rolled forward** — a scheduled job rebuilds it with a new boundary weekly, under `CONCURRENTLY`, then drops the old one. That operational cost is the price of the 50× size saving.

### Final result

| | Before (B-tree on everything) | After |
|---|---|---|
| Total index size | 301 GB | 59.2 GB |
| Index/heap ratio | 49% | 9.7% |
| Sustained ingest | 14,100 rows/s (indexes were the bottleneck) | 23,800 rows/s |
| Q1 p95 | 0.9 s | 1.3 s |
| Q2 p95 | 0.4 ms | 0.3 ms |
| Q3 p95 | 2.8 s | 3.4 s |
| Nightly `VACUUM` duration | 4 h 20 m | 38 m |

> **Key insight:** the biggest win was replacing a 31 GB B-tree with a 1.1 MB BRIN on the one column where physical correlation was near-perfect — and *refusing* to do the same on `device_id`, where correlation was 0.0008. The same index type was the best and the worst choice on the same table, decided entirely by `pg_stats.correlation`.

> **Gotcha:** this entire design depends on the table remaining append-only.
>
> - **Failure chain** — a backfill job inserts 2023 data at the physical end of the heap → `recorded_at` correlation collapses → the BRIN stops skipping ranges → Q1 degrades from 1.3 s to a 612 GB sequential scan.
> - **Silent** — no error, no plan change visible in EXPLAIN's structure, and no alert.
> - **Rule** — backfills into BRIN-indexed tables must either go into a separate partition or be followed by a `CLUSTER`/`pg_repack` on the correlated column.

---

## Cross-References

- `mvcc-and-vacuum-internals.deep-dive.md` — the visibility map that index-only scans depend on, HOT updates and index write amplification.
- `lock-contention-and-zero-downtime-migrations.deep-dive.md` — `CREATE INDEX` vs `CREATE INDEX CONCURRENTLY` locking.
- `postgresql-performance-tuning.deep-dive.md` — `random_page_cost` and `effective_cache_size`, which decide whether the planner uses these indexes at all.
- `../../12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md` — reading the plans shown above, and planner misestimation.
