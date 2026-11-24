# Deep Dive: Log Aggregation Architecture

## The Pipeline, End to End

"Centralized logging" is a pipeline, not a single tool — understanding each stage matters for diagnosing where logs go missing, get delayed, or get dropped under load:

```
Application (writes to stdout/stderr, or a local file)
   -> Shipping agent (Fluent Bit / Fluentd / Vector / Grafana Alloy) — runs as a node-level
      DaemonSet or a sidecar, tails logs, parses/enriches, buffers, forwards
   -> (optional) Aggregation/routing tier (a central Fluentd/Vector cluster, Kafka as a
      durable buffer) — batches, re-routes by destination, smooths backpressure
   -> Backend (Loki, Elasticsearch/OpenSearch, a cloud log sink) — indexes and stores
   -> Query/visualization layer (Grafana, Kibana)
```

**Why a node-level agent, not direct-from-application shipping:**

| | Direct-from-application | Node-level agent (DaemonSet reading container stdout via the container runtime's log files, or a sidecar) |
|---|---|---|
| Connection count | Multiplied by instance count — each process opens its own connection to the backend | One per node/agent |
| Coupling | Application uptime/performance coupled to the logging backend's availability | Decoupled entirely — the application just writes to stdout and exits, indifferent to whether the pipeline downstream is healthy |

---

## Buffering and Backpressure

The shipping agent sits between a (nearly) unbounded source of log volume and a backend with finite ingestion capacity — what happens when the backend falls behind is the single most operationally important design question in log pipeline architecture.

```ini
# Fluent Bit — representative buffering config
[SERVICE]
    storage.path      /var/log/flb-storage/
[INPUT]
    Name              tail
    Path              /var/log/containers/*.log
    storage.type      filesystem
[OUTPUT]
    Name              loki
    Match             *
    Host              loki-gateway
    storage.total_limit_size  1G    # applies to filesystem-buffered chunks; oldest are dropped
    retry_limit       5
```

- **In-memory buffering** is fast but bounded by available RAM, and loses buffered-but-unsent logs if the agent process restarts.
- **Disk-backed buffering** (`storage.type filesystem` in Fluent Bit, Vector's disk buffer) survives agent restarts, at the cost of disk I/O and eventually filling local disk if the backend outage is prolonged.
- **Backpressure propagation**: a well-designed agent will slow its own read rate from the source once its buffer is full, rather than either dropping logs silently or crashing.
  - File tailing — the agent pausing does not slow the application: the runtime keeps writing log files, and lines not read before rotation removes them are lost.
  - Blocking risk — the application can stall only when it writes into a pipe or log driver that blocks (e.g. direct shipping, or Docker's default `blocking` delivery mode with a slow log driver).

**Gotcha:** teams frequently assume "centralized logging" guarantees every log line is eventually delivered.

- **Reality** — under sustained backend unavailability or a sufficiently large traffic spike, every shipping agent has a finite buffer; once exceeded, logs are lost.
- **Silently** — typically just an incrementing `dropped` counter in the agent's own internal metrics, easy to miss unless the shipping agent's own health is itself being monitored.
- **Rule** — treat log delivery as best-effort under extreme load unless the pipeline has been explicitly validated (via a durable queue like Kafka in front of the backend) to survive a backend outage without loss.

---

## Parse-at-Ingest vs Parse-at-Query

This is the single biggest architectural fork between log backend families, and it drives almost every downstream cost/performance trade-off.

**Elasticsearch/OpenSearch — parse (and index) at ingest:**

- Every log line is parsed into structured fields at write time, and every field is indexed (inverted index per field, by default).
- **Gain** — fast full-text search and fast filtering on any field.
- **Cost** — ingest-time CPU and storage overhead; the index itself is often comparable in size to, or larger than, the raw log data.

**Loki — index only labels, store log lines as unindexed compressed blobs:**

- Loki deliberately indexes only a small set of labels — the same label concept as Prometheus, bounded-cardinality metadata like `namespace`, `pod`, `app`.
- The actual log line content is stored as compressed, unindexed chunks.
- **Query path** — first narrow down to the relevant chunks via the label index (cheap, since label cardinality is deliberately kept low), then do a linear/grep-style scan of the matching chunks' content at query time (`LogQL` filter expressions like `|= "connection timeout"`).

```logql
# Loki query — label selector narrows chunks first, then a line filter scans content
{namespace="checkout", app="api"} |= "connection timeout" | json | duration > 500ms
```

**Why this matters:** Loki's design directly mirrors the same cardinality-cost lesson from Prometheus metrics (see `cardinality-explosion-and-metric-design.deep-dive.md`).

| Backend | The bet |
|---|---|
| Loki | Keep the *indexed* dimension bounded so the index stays small and cheap; push the expensive, unbounded part (full log content) to cheap object storage that's only scanned, not indexed |
| Elasticsearch | Pay the indexing cost at ingest for every field, in exchange for genuinely fast arbitrary-field search without needing to know in advance which fields will be queried |

---

## Worked Example: Query Latency and Storage Cost, Same Log Volume

Assume a service producing 50 GB/day of raw JSON log lines (a realistic volume for a moderately busy microservice fleet), retained for 30 days — 1.5 TB of raw log volume.

**Elasticsearch-style (index every field):**

```
Raw data:               1.5 TB
Index overhead:         typically 100-150% of raw data size for a reasonably field-rich
                        JSON log line (field data structures, inverted indices per field)
Estimated storage:      1.5 TB + ~1.5 TB index ≈ 3.0 TB total
Query for a specific
field value
(e.g. user_id=48213):   fast — milliseconds to low seconds, since user_id has its own
                        inverted index; the query goes directly to matching documents
                        without scanning unrelated ones
```

**Loki-style (index only `namespace`, `app`, `pod` — 3 labels, low cardinality):**

```
Raw data (compressed):  1.5 TB raw -> roughly 150-300 GB compressed (Loki typically achieves
                        5-10x compression on repetitive log text via gzip/snappy on chunks)
Index overhead:         negligible — only label combinations are indexed, perhaps a few
                        hundred to a few thousand distinct series total
Estimated storage:      ~150-300 GB total
Query for a specific
field value
(e.g. user_id=48213,
NOT one of the indexed
labels):                slow relative to Elasticsearch — Loki must scan every chunk matching
                        the label selector (e.g. all of {app="api"} for the full 30-day
                        window) looking for a line containing that value, since user_id was
                        never indexed; this can take tens of seconds to minutes depending on
                        how much chunk data falls inside the label-narrowed window
```

**Why this matters — which workload favors which:**

| Workload | Better fit | Why |
|---|---|---|
| Predominantly "show me logs for this known service/pod/namespace, narrowed by time" — the overwhelming majority of incident-response log queries, where the responder already knows *which* service is implicated from a metrics/trace pivot | Loki | Cheap and fast precisely because that access pattern matches Loki's indexed dimensions |
| Frequent, fast, ad-hoc search across arbitrary unpredictable fields across the entire fleet — security/forensic investigation, "find every log line anywhere mentioning this specific account ID regardless of which service produced it" | Elasticsearch | Full-field indexing, despite needing roughly 10–20x the storage of Loki in this example — that query pattern would require scanning enormous chunk volumes in Loki |

**Gotcha:** teams sometimes pick Loki expecting Elasticsearch-equivalent arbitrary-field query performance "because it's cheaper," without recognizing that the cost savings come specifically from *not* having that capability.

- **Selection criterion** — the actual query access pattern the team will realistically use during incidents, not storage cost alone.
- **Converse mismatch** — teams running Elasticsearch purely for structured application logs with well-known, label-like dimensions (service, environment, pod) are often paying full-text-index costs for a query pattern that never actually needs full-text search.
- **Action** — revisit that mismatch during a cost review (see `20-finops-cost-optimization` for the broader cost-allocation angle on this kind of over-provisioned-for-the-actual-workload pattern).
