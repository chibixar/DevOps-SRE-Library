# Deep Dive: Connection Pooling Internals

(Tier 1 `12-databases-storage/databases-storage.md` covers session/transaction/statement pool modes in table form and the transaction-mode-vs-session-features gotcha. This deep-dive covers why connections are expensive in the first place, and the specific multi-instance connection math that turns horizontal application scaling into a database outage.)

---

## Why Establishing a Database Connection Is Expensive

A new database connection isn't a single lightweight operation — it's a stack of sequential, individually-costly steps, each adding latency before the connection is usable:

```
1. TCP handshake (SYN/SYN-ACK/ACK) -- one network round-trip minimum, more if the
   client and database are in different AZs/regions.
2. TLS handshake (if encrypted, which it should be) -- additional round-trip(s) for
   the cipher negotiation and certificate exchange, plus the CPU cost of the
   asymmetric-crypto handshake operations themselves.
3. Database-level authentication -- credential verification, which for some auth
   methods (SCRAM, Kerberos) involves its own additional challenge-response round-trip(s)
   layered on top of the TCP/TLS connection already established.
4. Backend process/thread spin-up -- database-model-dependent, but often the most
   expensive step: PostgreSQL forks an entire new OS process per connection (not a
   thread), with associated memory allocation and per-connection backend state setup;
   MySQL spins up a thread instead (lighter-weight than a process-per-connection fork,
   but still non-trivial compared to reusing an already-initialized connection).
```

**Gotcha:** PostgreSQL's process-per-connection model means connection count is bounded by both configured `max_connections` AND the real memory/CPU cost of maintaining that many OS processes simultaneously.
- **Practical ceiling** — typically in the hundreds, not the tens of thousands some NoSQL/thread-based systems can sustain.
- **Consequence** — an external pooler (reducing the number of actual backend processes needed) matters more for PostgreSQL specifically than for a thread-based or connection-multiplexing-native database engine.

---

## Client-Side Pooling vs a Dedicated External Pooler

```
Client-side pooling: each application instance maintains its own in-process pool of
  already-established connections (standard in most ORMs/database drivers by default)
  -- reduces the PER-REQUEST connection-establishment cost within that one instance,
  since connections are reused across requests rather than opened fresh each time.

External pooler (PgBouncer, ProxySQL): a separate process/service sitting between
  every application instance and the actual database, maintaining its OWN pool of
  real backend connections to the database, and multiplexing many more client-facing
  logical connections onto a much smaller number of actual backend connections.
```

```
Application instances (each with client-side pool, e.g. 20 connections each)
     |         |         |         |
     v         v         v         v
     [ PgBouncer: external pooler, maintains e.g. 50 REAL backend connections ]
                          |
                          v
                   [ PostgreSQL: max_connections=100 ]
```

**Why this matters specifically for horizontally-scaled applications:**
- **Client-side pooling** — solves per-instance connection reuse, but does nothing to coordinate the *total* connection count across instances; it has no visibility into what every *other* instance is doing.
- **The math** — 50 horizontally-scaled pods × a client-side pool of 20 = up to 1,000 simultaneous connections at the database, however well-behaved each individual pod's pool is.
- **External pooler** — sitting in front of all instances, it is the only mechanism that actually bounds the *total* backend connection count, by multiplexing many logical client connections onto a fixed, smaller number of real backend connections.

---

## Transaction-Mode vs Session-Mode Pooling

```
Session mode: a client-facing connection is mapped to one dedicated backend connection
  for the ENTIRE duration of the client's session (until it explicitly disconnects) --
  behaviorally identical to connecting directly to the database, fully compatible with
  every session-level feature, but provides essentially no multiplexing benefit (one
  client connection still consumes one backend connection the whole time, whether
  actively querying or idle).

Transaction mode: a backend connection is only held for the duration of a single
  transaction, then immediately returned to the pool and potentially handed to a
  DIFFERENT client's next transaction -- this is what enables the dramatic multiplexing
  ratio (many client-facing connections sharing a much smaller backend connection pool),
  since a connection idle between transactions (which is most of the time, for most
  request-response application patterns) is available for reuse rather than sitting
  reserved and unused.
```

**Gotcha — what breaks under transaction-mode pooling**: any feature that depends on session-level state persisting *across* transaction boundaries breaks, because the physical backend connection underneath a given client session can change between transactions:
- **Prepared statements** (if prepared at the session level, outside any single transaction) may not exist on whichever backend connection handles the *next* transaction, since that preparation happened against a different physical connection. PgBouncer 1.21+ tracks protocol-level named prepared statements in transaction mode when `max_prepared_statements` is non-zero (default 200 in current releases); SQL-level `PREPARE` is still not tracked.
- **Advisory locks** (PostgreSQL's `pg_advisory_lock`, explicitly session-scoped) can be acquired on one physical connection and become unreleasable/invisible from the application's perspective if a subsequent operation lands on a different physical connection via the pool.
- **`SET` statements** affecting session configuration (e.g. `SET search_path`, `SET statement_timeout`) apply only to whichever physical connection executed them — a later transaction landing on a *different* physical connection silently does not see that configuration, with no error raised, just quietly different behavior than expected. (PgBouncer restores only tracked parameters that PostgreSQL reports to clients, such as `TimeZone`, `DateStyle` and `application_name`; `search_path` is one of them only from PostgreSQL 18.)

Transaction-mode pooling (the throughput-maximizing choice for high-concurrency workloads) is explicitly a trade-off, not a strictly-better default. Applications relying on any of the above session-level features need to:
1. avoid them; or
2. explicitly re-establish them per-transaction; or
3. fall back to session-mode pooling (sacrificing multiplexing efficiency) for the specific connections/workloads that genuinely need those semantics.

---

## Worked Example: Diagnosing a "Too Many Connections" Outage

**Setup:**

| Parameter | Value |
|---|---|
| Workload | Kubernetes Deployment, HPA-autoscaled between 10 and 60 pods on CPU utilization |
| Client-side pool | Standard ORM-managed, 15 connections per pod |
| Database | `max_connections = 500`, ~50 reserved for superuser/monitoring (`superuser_reserved_connections`, plus `reserved_connections` on PostgreSQL 16+), ~450 usable |
| Pooler | None — pods connect directly |

```
At 10 pods (normal/baseline traffic):     10 * 15 = 150 connections -- comfortably within 450
At 40 pods (moderate traffic spike):      40 * 15 = 600 connections -- EXCEEDS 450 already
At 60 pods (full scale-out, peak load):   60 * 15 = 900 connections -- nearly double capacity
```

**The incident:**
1. During a traffic spike, the HPA (Horizontal Pod Autoscaler) scales the deployment from 10 to 45 pods over roughly 3 minutes in response to rising CPU utilization.
2. Each new pod immediately initializes its own client-side pool, opening connections eagerly (a common ORM default — establish the full configured pool size at startup rather than lazily on first use).
3. By the 31st pod (`31 * 15 = 465 > 450` usable connections), new connection attempts from any pod — not just the newest ones — fail with `FATAL: remaining connection slots are reserved for ...` (`FATAL: sorry, too many clients already` once every slot is taken; `too many connections for role` only if the role has its own `CONNECTION LIMIT`).
4. Existing, already-established connections on earlier pods keep working, but any pod needing to open a *new* connection (e.g. after a connection was dropped for any reason, or during the pool's own periodic connection recycling) now fails.

**Why this is worse than a simple capacity problem** — the failure is non-uniform and confusing to diagnose from inside any single pod's logs:

| Pods | Observed behavior |
|---|---|
| 1-30 (already holding connections) | Appear healthy |
| 31-45 (still establishing their configured pool size) | Connection failures |
| 1-30, moments later | Fail intermittently the moment any existing connection needs re-establishing (a brief network blip, a connection recycled after reaching its max-lifetime setting) — the *global* count is already over capacity |

> **Key insight:** the failure appears to "spread" to pods that were working fine moments earlier, with no code change or deploy having occurred on those pods at all.

```
Diagnostic query on the database side, confirming total connection count against max_connections:
SELECT count(*), state FROM pg_stat_activity GROUP BY state;
SHOW max_connections;
-- confirms: current connection count is at/near max_connections, correlated in time
-- with the HPA scale-out event visible in Kubernetes events/metrics
```

**The fix**: introduce an external pooler (PgBouncer) in transaction mode between all application pods and the database.
- **Bounded backend pool** — PgBouncer is configured for a fixed real-backend-connection pool (e.g. 80 real connections to PostgreSQL), regardless of pod count or how many client-facing connections the pods collectively request.
- **After the fix** — scaling from 10 to 60 pods changes only the number of *client-facing* connections PgBouncer manages; PgBouncer handles those in the thousands, being lightweight per-connection compared to PostgreSQL's process-per-connection model.
- **Result** — the PostgreSQL backend connection count stays capped at 80 regardless of pod count, fully decoupling application horizontal-scaling behavior from database connection-capacity limits — the coordination problem client-side-only pooling structurally cannot solve on its own.
