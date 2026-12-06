# Deep Dive: Query Optimization & EXPLAIN Plans

(Tier 1 `12-databases-storage/databases-storage.md`'s Indexing Fundamentals section notes `EXPLAIN ANALYZE` shows actual execution stats versus the planner's theoretical intent — this deep-dive goes into reading that output in depth and diagnosing the specific case where the planner's estimates are simply wrong.)

---

## Scan Types: What the Planner Is Actually Choosing Between

```
Seq Scan (sequential scan): reads every row in the table, in physical storage order,
  checking each against the query's filter condition. O(table size) regardless of
  how selective the filter is. Correct choice when a large fraction of the table's
  rows will match anyway (an index lookup's per-row overhead isn't worth paying if
  you're going to end up reading most of the table regardless).

Index Scan: uses a B-tree (or other) index to directly locate matching rows' physical
  locations, then fetches each matching row individually from the table heap. Efficient
  when the filter is highly selective (few matching rows), since it avoids reading
  the vast majority of non-matching rows entirely -- but each matched row requires a
  separate random-access heap fetch, which is expensive per-row at scale.

Bitmap Heap Scan: an intermediate strategy -- first builds an in-memory bitmap of
  matching row locations from the index (or multiple indexes, combined via bitmap
  AND/OR), then fetches the actual rows from the heap in PHYSICAL STORAGE ORDER
  rather than index order, converting many small random I/Os into fewer, larger,
  more sequential I/Os. The planner favors this over a plain Index Scan specifically
  when enough rows match that random-access index-scan fetches would be inefficient,
  but not so many that a full Seq Scan is cheaper outright.
```

**Gotcha:** "my query isn't using the index I created" is very often not a bug.
- If the filter matches a large fraction of the table, a Seq Scan genuinely is faster — an Index Scan's per-row random heap access cost, multiplied across a large result set, exceeds the cost of reading the whole table sequentially.
- The planner choosing Seq Scan despite an applicable index is frequently the *correct* decision, not evidence the index isn't working.

---

## Join Algorithms: Nested Loop, Hash Join, Merge Join

```
Nested Loop Join: for each row in the outer relation, scan the inner relation (often
  via an index) looking for matches. O(outer_rows * inner_lookup_cost). Efficient when
  the outer relation is small and the inner lookup is cheap (indexed) -- degrades badly
  if the outer relation is large, since the inner lookup cost is paid once per outer row.

Hash Join: build an in-memory hash table from the smaller relation (keyed on the join
  column), then probe it once per row of the larger relation. O(smaller_rows + larger_rows)
  -- generally efficient for large, unsorted relations with no useful index on the join
  column, at the cost of memory to hold the hash table (and disk spill if it doesn't fit).

Merge Join: requires both relations sorted (or already ordered via an index) on the
  join column, then merges them in a single linear pass, like merging two sorted lists.
  Very efficient IF both inputs are already sorted (e.g. both have an index on the join
  column) -- otherwise the planner must pay an explicit sort cost first, which can make
  Merge Join more expensive than Hash Join despite its linear-merge-step efficiency.
```

**Why the planner picks one over another** — primarily estimated relation sizes and the availability of useful sort order (via an index) on the join columns:

| Input shape | Favored join |
|---|---|
| Small outer relation joined to a large, indexed inner relation | Nested Loop |
| Two large, unsorted relations | Hash Join |
| Two relations already sorted on the join key (or cheap to sort) | Merge Join |

**Gotcha**: this decision is made entirely from the planner's *row-count estimates*, not actual data.
- If those estimates are wrong (see below), the planner can confidently choose Nested Loop for what it believes is a small outer relation that's actually enormous.
- The resulting join executes orders of magnitude slower than the planner's own cost estimate predicted.

---

## Why Planner Cost Estimates Can Be Wrong

```
Stale statistics: the planner's row-count and selectivity estimates come from
  statistics gathered by ANALYZE (run automatically by autovacuum on a schedule, or
  manually) -- a table that's grown or changed distribution significantly since the
  last ANALYZE run has stale statistics the planner is still using, producing
  estimates that no longer reflect the table's actual current data distribution.

Correlated columns the planner doesn't know are correlated: the planner's default
  statistics model assumes columns are independent -- a query filtering on BOTH
  `city = 'New York'` AND `zip_code = '10001'` is treated as if each condition
  independently reduces the row count, multiplying their individual selectivities
  together -- even though these two columns are, in reality, almost perfectly
  correlated (zip code 10001 IS New York), meaning the actual combined selectivity
  is roughly the same as either condition alone, not their product. This produces
  a systematically UNDER-estimated row count for the combined filter, since the
  planner believes the combination is far more selective than it actually is.
```

```sql
-- PostgreSQL 10+: explicit multi-column statistics to fix correlated-column misestimation
CREATE STATISTICS city_zip_stats (dependencies) ON city, zip_code FROM addresses;
ANALYZE addresses;
```

**Gotcha:** the correlated-columns problem is specifically insidious because it isn't fixed by running `ANALYZE` more often.
- `ANALYZE` refreshes per-column statistics, but the default model still doesn't capture *cross-column* correlation unless explicitly told to via `CREATE STATISTICS` (PostgreSQL) or equivalent extended-statistics mechanisms in other engines.
- A perfectly fresh `ANALYZE` can still feed the planner systematically wrong joint-selectivity estimates for correlated columns indefinitely — until someone creates the extended statistics object telling the planner about the correlation.

---

## Estimated vs Actual Row Counts: The Primary Misestimation Signal

```sql
EXPLAIN ANALYZE SELECT * FROM orders WHERE customer_id = 48213 AND status = 'shipped';
```

```
Bitmap Heap Scan on orders  (cost=4.30..812.45 rows=12 width=96) (actual time=0.08..145.22 rows=48000 loops=1)
  Recheck Cond: (customer_id = 48213)
  Filter: (status = 'shipped')
  ->  Bitmap Index Scan on idx_orders_customer  (cost=0.00..4.30 rows=12 width=0) (actual time=0.05..0.05 rows=48200 loops=1)
```

**Reading this:**

| Field | Meaning | Value here |
|---|---|---|
| `rows=` in the cost estimate | The planner's *predicted* row count | 12 |
| `rows=` in the `actual time=...rows=...` portion | What was *actually* returned when the query ran | 48,000 |

> **Key insight:** a roughly 4,000x discrepancy between estimated (12) and actual (48,000) rows is the single clearest, most direct signal that the planner's statistics are wrong for this specific predicate — not a query-syntax problem, not a missing-index problem (an index was used here, correctly, per the plan), but a statistics-accuracy problem specifically.

**Why this specific number (estimated vs actual) is the primary diagnostic signal:**
- **Plan shape follows the estimate** — the planner chose this plan shape (Bitmap Heap Scan, this join order if joins were involved, this join algorithm) *because* it believed only 12 rows would match.
- **Wrong at scale** — a plan efficient for 12 rows (e.g. a Nested Loop against another table, assuming this result set stays tiny) can be catastrophically inefficient when 48,000 rows actually flow through it.
- **Cascading error** — a large gap doesn't just mean "the number was wrong"; every downstream plan-shape decision that depended on that number was potentially also wrong.
- **Fix the cause** — fixing the underlying statistics (not just tolerating the one slow query) matters for every other query touching the same misestimated predicate.

---

## Worked Example: A Query That Looks Fine in EXPLAIN But Is Slow in Practice

A reporting query joins `orders` to `customers`, filtered by a `region` column recently repopulated via a bulk data-migration job:

```sql
EXPLAIN SELECT o.* FROM orders o JOIN customers c ON o.customer_id = c.id
WHERE c.region = 'APAC';
```

```
-- EXPLAIN (no ANALYZE, planner's theoretical estimate only):
Nested Loop  (cost=0.43..156.80 rows=18 width=120)
  ->  Index Scan on customers c  (cost=0.29..8.45 rows=3 width=8)
        Index Cond: (region = 'APAC')
  ->  Index Scan on orders o  (cost=0.43..49.20 rows=6 width=120)
        Index Cond: (customer_id = c.id)
```

This looks entirely reasonable — low cost number (156.80), a Nested Loop over what the planner believes are only 3 matching customers, each with roughly 6 orders — nothing here suggests a problem, and a developer reviewing only this `EXPLAIN` output (without `ANALYZE`) would reasonably conclude the query is fine. **In production, the same query takes 40+ seconds.**

**Diagnosis — re-run with `ANALYZE` to get actual execution numbers**:

```sql
EXPLAIN ANALYZE SELECT o.* FROM orders o JOIN customers c ON o.customer_id = c.id
WHERE c.region = 'APAC';
```

```
Nested Loop  (cost=0.43..156.80 rows=18 width=120) (actual time=0.31..39840.55 rows=94000 loops=1)
  ->  Index Scan on customers c  (cost=0.29..8.45 rows=3 width=8) (actual time=0.02..412.90 rows=6100 loops=1)
        Index Cond: (region = 'APAC')
  ->  Index Scan on orders o  (cost=0.43..49.20 rows=6 width=120) (actual time=0.01..6.46 rows=15.4 loops=6100)
        Index Cond: (customer_id = c.id)
```

**The misestimation revealed:**

| | Planner estimate | Actual |
|---|---|---|
| Customers with `region = 'APAC'` | 3 | 6,100 |
| Inner index scans executed by the Nested Loop | 3 | 6,100 |

- **Cause** — a region reclassification from the recent bulk migration changed the real-world distribution of the `region` column dramatically (APAC grew from a small fraction of customers to a large one).
- **Why the planner didn't know** — `ANALYZE` was never re-run after that migration, so the planner still works from pre-migration statistics that treat `region = 'APAC'` as a rare, highly-selective value.
- **Why the plan hurts** — a Nested Loop pays its inner-index-scan cost once *per outer row*.
- **The right plan** — a Hash Join (build one hash table from the smaller `orders` or `customers` side, probe once) is dramatically more efficient at this row count, and is exactly the plan the planner would have chosen with current statistics.

**The fix**:
```sql
ANALYZE customers;
-- Re-running EXPLAIN ANALYZE after this typically shows the planner switching to a
-- Hash Join automatically, now that its row-count estimate for region='APAC' matches reality,
-- without any query rewrite or index change needed -- the query's LOGIC was always fine;
-- the planner's STATISTICS were stale, and the plan shape it chose was a direct, correct
-- consequence of the wrong input, not an independent planner bug.
```

> **Key insight:** `EXPLAIN` without `ANALYZE` shows the planner's *belief*, which can look perfectly reasonable while being built on stale foundations — `EXPLAIN ANALYZE`'s estimated-vs-actual comparison exposes whether that belief is still true.

This is the recurring, interview-relevant lesson — a large gap between the two numbers should redirect debugging effort toward table statistics rather than toward query rewriting or indexing changes that wouldn't address the root cause:
- `ANALYZE`;
- autovacuum configuration;
- extended multi-column statistics for correlated predicates.
