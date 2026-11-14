# Deep Dive: etcd & Control Plane Internals

> **Scope:** etcd's Raft implementation, storage engine (WAL, snapshots, MVCC, bbolt), how the
> API server uses etcd (key layout, resourceVersion, watch cache, compaction), the other
> control plane components (controller-manager, scheduler leader election), sizing,
> backup/restore and member operations, and how all of it fails. Tier 1 context:
> [`../kubernetes.md`](../kubernetes.md#control-plane-architecture). Request pipeline and
> watch semantics on the client side:
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md).
> Cluster-level DR (Velero vs etcd snapshots):
> [`kubernetes-backup-and-dr-velero.deep-dive.md`](kubernetes-backup-and-dr-velero.deep-dive.md).
> Control plane upgrades: [`kubernetes-upgrade-strategies.deep-dive.md`](kubernetes-upgrade-strategies.deep-dive.md).

## Table of Contents

- [Control Plane Topology](#control-plane-topology)
- [etcd Raft vs Textbook Raft](#etcd-raft-vs-textbook-raft)
- [Timing Parameters and Elections](#timing-parameters-and-elections)
- [The Write Path](#the-write-path)
- [The Read Path and Consistency](#the-read-path-and-consistency)
- [Why Cluster Size Must Be Odd](#why-cluster-size-must-be-odd)
- [Storage Engine Internals](#storage-engine-internals)
- [How Kubernetes Uses etcd](#how-kubernetes-uses-etcd)
- [Watch Mechanism and the Watch Cache](#watch-mechanism-and-the-watch-cache)
- [Performance and Why Disk IO Dominates](#performance-and-why-disk-io-dominates)
- [Database Size, Compaction and Defragmentation](#database-size-compaction-and-defragmentation)
- [Backup and Restore](#backup-and-restore)
- [Membership Changes](#membership-changes)
- [Controller Manager and Scheduler Leader Election](#controller-manager-and-scheduler-leader-election)
- [Managed Control Planes](#managed-control-planes)
- [Health Diagnostics for an SRE](#health-diagnostics-for-an-sre)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Interview / Review Questions](#interview--review-questions)

---

## Control Plane Topology

```
                         ┌───────────── load balancer :6443 ─────────────┐
                         ▼                     ▼                         ▼
                 kube-apiserver-1      kube-apiserver-2          kube-apiserver-3   (stateless,
                   │  watch cache        │  watch cache            │  watch cache     all active)
                   └──────── gRPC :2379 (client) ───────────────────┘
                         ▼                     ▼                         ▼
                      etcd-1  ◄── peer :2380 ──►  etcd-2  ◄── peer ──►  etcd-3     (Raft: 1 leader)
                         ▲
 kube-controller-manager ┤  (active/standby via Lease, talks only to apiserver)
 kube-scheduler ─────────┤  (active/standby via Lease)
 cloud-controller-mgr ───┘
```

| Component | State | HA model | Talks to |
|---|---|---|---|
| etcd | The only persistent state | Raft quorum, one leader | Peers (2380), apiserver (2379) |
| kube-apiserver | Stateless (+ in-memory watch cache) | All replicas active behind LB | etcd, webhooks, kubelets |
| kube-controller-manager | Stateless | Leader election (Lease) | apiserver only |
| kube-scheduler | Stateless | Leader election (Lease) | apiserver only |
| cloud-controller-manager | Stateless | Leader election | apiserver, cloud API |

| Topology | Description | Trade-off |
|---|---|---|
| Stacked | etcd member on each control plane node (kubeadm default) | Fewer machines; losing a node loses an apiserver *and* an etcd member |
| External | Dedicated etcd hosts | More machines; independent failure domains and disk tuning |

- **Only the apiserver talks to etcd** — every other component goes through the API; this is
  what makes RBAC, admission and watch fan-out enforceable.
- **Ports** — 2379 client, 2380 peer, 2381 metrics/health over HTTP on kubeadm
  (`--listen-metrics-urls`).

**Gotcha:** in a stacked 3-node control plane, one node reboot drops etcd to 2/3 — still
quorate but zero fault tolerance. Never reboot a second control plane node until the first
member shows healthy again (`etcdctl endpoint health --cluster`).

---

## etcd Raft vs Textbook Raft

etcd implements Raft (Ongaro's thesis) via the `go.etcd.io/raft` library, with extensions
relevant to real-world behaviour:

- **Pre-vote** (default on since etcd 3.4, `--pre-vote`) — before incrementing its term, a node
  asks "would you vote for me?". If it cannot win, it does not disrupt the cluster. This stops a
  partitioned-then-rejoining node, whose term climbed while isolated, from forcing a needless
  election and leadership change on rejoin.
- **CheckQuorum** — a leader that cannot hear from a quorum within an election timeout steps
  down rather than keep believing it leads. Combined with pre-vote it also lets followers
  ignore vote requests while they still hear a live leader.
- **ReadIndex for linearizable reads** — instead of a log round-trip per read, the leader
  records its commit index, confirms leadership with one heartbeat round to a quorum, waits
  until its applied index ≥ that commit index, then serves the read locally. The raft library
  also supports a lease-based read mode that trusts clocks; etcd's server uses the safe
  ReadIndex path, so reads stay linearizable without depending on clock bounds.
- **Learners** (3.4+) — non-voting members that receive the log but do not count toward
  quorum, used to add members safely.
- **Leadership transfer** — `etcdctl move-leader <id>` hands leadership off before
  maintenance instead of waiting for an election timeout.

```bash
etcdctl endpoint status --write-out=table --cluster
etcdctl member list -w table
etcdctl move-leader 8e9e05c52164694d --endpoints=https://10.0.0.11:2379
```

| Raft term | etcd surface |
|---|---|
| Term | `RAFT TERM` in `endpoint status` |
| Log index | `RAFT INDEX` (proposed) / `RAFT APPLIED INDEX` |
| Leader | `IS LEADER` column, `etcd_server_is_leader` |
| Commit | `etcd_server_proposals_committed_total` |
| Apply | `etcd_server_proposals_applied_total` |

**Gotcha:** a `RAFT APPLIED INDEX` that lags `RAFT INDEX` on one member by thousands means its
apply loop (bbolt writes) is slow — a disk problem on that member even when the cluster still
commits.

---

## Timing Parameters and Elections

| Flag | Default | Guidance |
|---|---|---|
| `--heartbeat-interval` | 100 ms | ≈ max peer RTT (or a bit above) |
| `--election-timeout` | 1000 ms | ≥ 10× heartbeat is the usual rule; must exceed RTT and fsync spikes; max 50,000 ms |
| `--snapshot-count` | 100,000 (3.2+) | Applied entries between Raft snapshots |
| `--quota-backend-bytes` | 2 GiB | Recommended max ~8 GiB |
| `--max-request-bytes` | 1.5 MiB | Max request (→ object) size |
| `--max-txn-ops` | 128 | Ops per transaction |
| `--auto-compaction-mode` / `-retention` | off | Kubernetes compacts via apiserver instead |

**Worked example — cross-AZ cluster:** peer RTT p99 between AZs = 2 ms; fsync p99 = 8 ms.
Defaults (100/1000 ms) give ample headroom. A **cross-region** cluster with 70 ms RTT needs
heartbeat ≈ 100 ms and election timeout ≈ 1000–1500 ms *and* every write pays ≥ 1 RTT to the
nearest quorum member — write latency ≥ 70 ms. This is why stretched etcd across regions is
avoided.

**Election timeline after leader crash (defaults):**

```
t=0        leader dies
t≈1.0-2.0s follower election timer fires (randomised 1×–2× election-timeout)
t+≈RTT     pre-vote round, then vote round → new leader
t+≈100ms   new leader heartbeats; apiserver requests in flight fail with
           "etcdserver: leader changed" and are retried by the client
```

**Gotcha:** raising `--election-timeout` to "stop flapping" hides a disk or CPU-starvation
problem and lengthens real failover. Fix the cause (`etcd_disk_wal_fsync_duration_seconds`,
CPU throttling of the etcd static pod) first.

---

## The Write Path

Tracing a single `kubectl apply` through to durable storage:

```
kube-apiserver
  │ 1. admission done; encode to storage version (protobuf), encrypt if configured
  │ 2. etcd Txn: IF mod_revision(key) == RV THEN Put(key, value) ELSE Get(key)
  ▼
etcd member (any) ── not leader? forward proposal to leader
  ▼
leader
  │ 3. append entry to in-memory raft log; write WAL + fsync         ← disk latency #1
  │ 4. AppendEntries to followers in parallel
  ▼
followers: append to WAL + fsync, ack                                ← disk latency #2 (parallel)
  ▼
leader: majority acked → entry COMMITTED
  │ 5. apply to MVCC: new revision, bbolt write (batched commit)      ← backend commit
  │ 6. respond to apiserver with new revision → becomes resourceVersion
  ▼
followers learn commit index on next AppendEntries/heartbeat → apply locally
```

- **Commit requires a majority, not all** — a 2f+1 cluster tolerates f failures; 5 nodes
  tolerate 2, 3 nodes tolerate 1.
- **Optimistic concurrency** — the compare on `mod_revision` is how the API server produces
  `409 Conflict` when the client's `resourceVersion` is stale.
- **Batching** — the leader batches proposals and bbolt commits (`--backend-batch-interval`,
  `--backend-batch-limit`), so throughput is far above 1/fsync-latency.

**Worked example — write latency budget (3 members, same region):**

| Step | Typical |
|---|---|
| apiserver → leader gRPC | 0.5 ms |
| Leader WAL fsync | 2–5 ms (SSD) |
| Follower RTT + fsync (parallel, need 1 of 2) | 1 + 2–5 ms |
| Apply + response | 0.5 ms |
| **Total** | **~5–12 ms** |

On a network disk with 30 ms fsync p99, the same write becomes 60+ ms at p99 and every
controller, kubelet status update and lease renewal slows with it.

```bash
etcdctl put /test "value" --endpoints=https://etcd1:2379
etcdctl get /test --endpoints=https://etcd1:2379 -w json | jq '.kvs[0] | {create_revision, mod_revision, version}'
```

**Gotcha:** the API server's own etcd client timeout is ~5s per request in practice; writes
slower than that surface as `etcdserver: request timed out` and `context deadline exceeded`
in apiserver logs, i.e. HTTP 500/504 to clients.

---

## The Read Path and Consistency

| Read type | etcd flag | Served by | Guarantee | Cost |
|---|---|---|---|---|
| Linearizable (default) | `--consistency=l` | Any member via ReadIndex through leader | Sees all committed writes | 1 quorum heartbeat round |
| Serializable | `--consistency=s` | Local member state | May be stale; never "goes back" on one member | Local only |

How the API server maps Kubernetes semantics onto etcd:

| Kubernetes request | Behaviour |
|---|---|
| `GET`/`LIST` with `resourceVersion=""` (default) | Consistent read — historically always an etcd quorum read; since 1.31 (`ConsistentListFromCache`, beta on by default, GA 1.34) served from watch cache after confirming freshness via etcd progress notify |
| `resourceVersion="0"` | Any cached state from watch cache — fast, may be stale |
| `resourceVersion="N"`, `resourceVersionMatch=NotOlderThan` | Watch cache once it has caught up to N |
| `resourceVersionMatch=Exact` | Exact historical revision from etcd (fails if compacted) |

**Gotcha:** controllers that `LIST` with `resourceVersion=""` on every loop hammer etcd with
full range scans (pre-1.31 behaviour). Use informers; and on older clusters, prefer
`resourceVersion=0` LISTs where staleness is acceptable.

---

## Why Cluster Size Must Be Odd

A cluster of N members needs `floor(N/2) + 1` to commit. An even size adds no fault tolerance
over the next smaller odd size while raising the quorum size and replication overhead.

| Cluster size | Majority needed | Tolerable failures |
|---|---|---|
| 1 | 1 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 (same as 3) |
| 5 | 3 | 2 |
| 6 | 4 | 2 (same as 5) |
| 7 | 4 | 3 |

- **3 or 5 in production** — 7+ is rare: every write needs more acks, and the leader's
  outbound replication bandwidth scales with followers.
- **Zone placement** — 3 members across 3 AZs tolerate one AZ loss; 5 members across 3 AZs
  (2/2/1) still tolerate one AZ loss, plus one extra member.
- **Two-AZ trap** — 3 members across 2 AZs (2/1): losing the AZ with 2 members loses quorum.

> **Key insight:** quorum is about *the members you configured*, not the ones currently
> alive. A 5-member cluster with 2 dead members needs 3 of the remaining 3 — one more failure
> is fatal even though "3 nodes are fine".

**Gotcha:** "scaling etcd to 5 for performance" makes writes slower, not faster. etcd scales
reads somewhat (serializable reads on followers), never writes.

---

## Storage Engine Internals

```
data-dir/
 └── member/
     ├── wal/      0000000000000000-0000000000000000.wal   (64 MB segments, preallocated)
     │             append-only Raft log entries + HardState; fsync on every commit batch
     └── snap/
         ├── 000000000000000a-0000000000186a0.snap   (Raft snapshot metadata every --snapshot-count)
         └── db                                     (bbolt B+tree: the MVCC key space)
```

| Layer | Purpose | Notes |
|---|---|---|
| WAL | Durability of Raft log before apply | Replay on restart from last snapshot |
| Raft snapshot | Truncate WAL; bootstrap slow followers | Sent to followers too far behind |
| MVCC `keyIndex` (in-memory B-tree) | key → list of revisions (generations) | Rebuilt from bbolt on start — start time scales with key count |
| bbolt `db` | Revision → KeyValue; single file, mmap'd | Pages freed by compaction are reused, file never shrinks without defrag |

**MVCC revisions:**

- **Revision** — a cluster-wide, monotonically increasing 64-bit counter; every write txn
  increments it.
- **`create_revision`**, **`mod_revision`**, **`version`** — per key. Kubernetes
  `metadata.resourceVersion` is the `mod_revision` (as a string; clients must treat it as
  opaque).
- **Deletes** write a tombstone revision; history stays until compaction.

**Worked example — how fragmentation happens:**

| Event | `db_total_size` | `db_total_size_in_use` |
|---|---|---|
| Steady state | 1.2 GiB | 1.1 GiB |
| Event storm writes 2 M Events over a day | 3.8 GiB | 3.6 GiB |
| Events expire (lease TTL 1h) + compaction | 3.8 GiB | 1.1 GiB |
| `defrag` member by member | 1.2 GiB | 1.1 GiB |

**Gotcha:** the quota (`NOSPACE`) is checked against the **physical** size
(`etcd_mvcc_db_total_size_in_bytes`), not in-use size. A fragmented 2 GiB file with 500 MiB
live data still triggers the alarm.

---

## How Kubernetes Uses etcd

```bash
# Key layout (on an etcd member, with the apiserver client certs)
etcdctl get /registry --prefix --keys-only | sed -n '1,10p'
/registry/apiregistration.k8s.io/apiservices/v1.apps
/registry/configmaps/kube-system/coredns
/registry/deployments/shop/web
/registry/pods/shop/web-7d4b9-x2k8p
/registry/leases/kube-node-lease/ip-10-0-1-23.ec2.internal
/registry/db.example.com/postgresusers/shop/alice
```

| Aspect | Detail |
|---|---|
| Key pattern | `/registry/<resource>/<namespace>/<name>` (group prefix for non-core groups/CRDs) |
| Encoding | Protobuf for built-ins (`k8s\x00` magic prefix); JSON for CRDs |
| Encryption at rest | `--encryption-provider-config`; value prefix `k8s:enc:aescbc:v1:<key>:` or `k8s:enc:kms:v2:<name>:` |
| Event TTL | `--event-ttl` default 1h, via etcd leases |
| Compaction | apiserver `--etcd-compaction-interval` default 5m |
| Separate etcd for events | `--etcd-servers-overrides=/events#https://etcd-events:2379` |
| Object count | `apiserver_storage_objects{resource="pods"}` |

**Worked example — counting what fills etcd:**

```bash
etcdctl get /registry --prefix --keys-only \
  | awk -F/ 'NF>2 {print $3}' | sort | uniq -c | sort -rn | head
#  412331 events
#   52110 pods
#   48002 replicasets       ← revisionHistoryLimit default 10 × many Deployments
#    9120 secrets           ← Helm release secrets (sh.helm.release.v1.*)
```

**Gotcha:** etcd is not a general-purpose database. Large ConfigMaps (1 MiB API limit), Helm
release secrets with long history, and CRDs storing logs or blobs inflate the DB, slow every
LIST, and lengthen member start (keyIndex rebuild) and snapshot transfer.

---

## Watch Mechanism and the Watch Cache

```
etcd ──(one watch per resource type, from each apiserver)──► apiserver watch cache
                                                              (ring buffer of recent events
                                                               + current state per resource)
                                                                 │ fan-out
                                    ┌────────────────────────────┼───────────────────────┐
                                    ▼                            ▼                       ▼
                               kubelet × 5000              controllers             kubectl get -w
```

- **etcd watch** — a long-lived gRPC stream delivering every change on a key or prefix, in
  order with no gaps, starting from any revision not yet compacted.
- **Watch cache** — each apiserver keeps one etcd watch per resource and serves all client
  watches and `resourceVersion=0` lists from memory; thousands of kubelets don't each open
  an etcd watch.
- **Bookmarks** — periodic `BOOKMARK` events carry the latest resourceVersion so idle watchers
  can resume without falling behind compaction.
- **WatchList / streaming lists** (`WatchList` feature, beta on the server from 1.32 (off again
  in 1.33), client-go on by default from 1.35, GA 1.38) — informers get the initial state as a watch stream instead of
  a huge LIST, cutting apiserver memory spikes.

```bash
etcdctl watch /registry/pods/shop --prefix --rev=0     # illustrative raw watch
kubectl get --raw '/api/v1/namespaces/shop/pods?watch=1&allowWatchBookmarks=true&resourceVersion=0' | head
```

**Compaction × watch interaction:** if a watcher falls so far behind that its resume revision
is compacted, the watch fails with `mvcc: required revision has been compacted` (HTTP `410
Gone` at the Kubernetes layer: `too old resource version`). The client must **re-list** the
full state.

> **Key insight:** a watcher falls behind because the system is overloaded; the recovery
> (full re-list) adds more load to the same overloaded system. Re-list storms after an
> apiserver restart or etcd leader churn are a known cascading-failure pattern in large
> clusters — API Priority & Fairness and WatchList exist largely to contain them.

**Gotcha:** restarting all apiservers at once forces every client to re-list simultaneously.
Roll apiservers one at a time and give caches time to warm.

---

## Performance and Why Disk IO Dominates

Every commit needs a WAL `fdatasync` on a majority. Write latency is bounded by **disk sync
latency**, not CPU or network, in the common case.

| Metric | Healthy (etcd guidance) | Meaning when bad |
|---|---|---|
| `etcd_disk_wal_fsync_duration_seconds` p99 | < 10 ms | Storage too slow / contended |
| `etcd_disk_backend_commit_duration_seconds` p99 | < 25 ms | bbolt commit slow (disk or huge txns) |
| `etcd_network_peer_round_trip_time_seconds` p99 | < 50 ms (ideally few ms) | Network between members |
| `etcd_server_has_leader` | 1 | 0 = member sees no leader |
| `etcd_server_leader_changes_seen_total` | Rare increments | Elections from disk/CPU/network trouble |
| `etcd_server_proposals_pending` | Near 0 | Leader overloaded |
| `etcd_server_proposals_failed_total` | Flat | Failed proposals, usually during elections |
| `etcd_server_slow_apply_total` | Flat | Apply took > 100 ms |
| `etcd_server_heartbeat_send_failures_total` | Flat | Leader cannot send heartbeats on time |
| `etcd_mvcc_db_total_size_in_bytes` vs `_in_use_` | Ratio near 1 | Fragmentation → defrag |

```bash
etcdctl check perf --load=s                      # built-in self-test (small/medium/large/xl)
# Disk qualification before putting etcd on a volume (etcd-style workload: small sequential writes + fdatasync)
fio --rw=write --ioengine=sync --fdatasync=1 --directory=/var/lib/etcd-test \
    --size=22m --bs=2300 --name=etcd-disk-test
# look at fsync/fdatasync sync percentiles: 99.00th should be < 10 ms
journalctl -u etcd | grep -E 'took too long|slow fdatasync|failed to send out heartbeat'
```

| Log line | Meaning |
|---|---|
| `apply request took too long` | Apply > 100 ms; disk or expensive range request |
| `slow fdatasync` | WAL sync > 1 s |
| `leader failed to send out heartbeat on time; took too long, leader is overloaded likely from slow disk` | Leader I/O or CPU starvation |
| `waiting for ReadIndex response took too long` | Linearizable reads stalled |
| `mvcc: database space exceeded` | Quota alarm active |

**Cascading failure:** slow fsync on the leader → heartbeats late → followers time out → election
→ in-flight writes fail (`leader changed`) → clients retry → more load. Every write path
(pod status, lease renewals, endpoints) serialises through the leader's log, so the whole
cluster slows at once.

**Gotcha:** co-locating etcd with noisy workloads on the same disk (stacked control plane plus
container logs on the root volume) is the most common self-managed cause of fsync spikes. Give
`/var/lib/etcd` a dedicated low-latency volume.

---

## Database Size, Compaction and Defragmentation

```bash
etcdctl alarm list                                     # NOSPACE is the common one
etcdctl endpoint status --write-out=table --cluster    # DB SIZE per member
rev=$(etcdctl endpoint status -w json | jq '.[0].Status.header.revision')
etcdctl compact "$rev"                                 # logical: drop history before rev
etcdctl defrag --endpoints=https://etcd2:2379          # physical: rewrite db, one member at a time
etcdctl alarm disarm                                   # only after space is actually reclaimed
```

| Operation | Effect | Blocking? | Frequency |
|---|---|---|---|
| Compaction | Removes revisions older than N from keyIndex and bbolt | Light, incremental | apiserver every 5m |
| Defragmentation | Rewrites `db` to reclaim free pages | **Blocks reads and writes on that member** for its duration | Scheduled maintenance, when in-use/total ratio is low |
| Quota alarm | Cluster becomes read+delete-only | n/a | Avoid by alerting at ~80% of quota |

**NOSPACE recovery sequence:**

1. Confirm: `etcdctl alarm list` → `alarm:NOSPACE`; apiserver errors
   `etcdserver: mvcc: database space exceeded`.
2. Find what grew (key-count script above) and stop the writer (event storm, runaway
   controller).
3. Compact to the current revision.
4. Defrag **followers first, leader last**, one at a time, checking health between.
5. `etcdctl alarm disarm`.
6. Consider raising `--quota-backend-bytes` (≤ 8 GiB recommended) only after fixing the cause.

> **Key insight:** compaction frees space *inside* the file; only defrag shrinks the file. And
> the quota is checked against the file. Compact-without-defrag "succeeds" and the alarm
> returns.

**Gotcha:** `etcdctl defrag --cluster` defrags all members at once — each blocks while it
rewrites, which can stall the whole cluster on a multi-GiB DB. Defrag member by member.

---

## Backup and Restore

```bash
# Snapshot (from any healthy member; consistent point-in-time)
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-2026-11-30T02-00Z.db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
etcdutl snapshot status /backup/etcd-2026-11-30T02-00Z.db -w table   # hash, revision, keys, size

# Restore (etcd 3.5+: etcdutl; `etcdctl snapshot restore` is deprecated)
etcdutl snapshot restore /backup/etcd-2026-11-30T02-00Z.db \
  --name etcd-1 \
  --initial-cluster etcd-1=https://10.0.0.11:2380,etcd-2=https://10.0.0.12:2380,etcd-3=https://10.0.0.13:2380 \
  --initial-cluster-token etcd-restore-20261130 \
  --initial-advertise-peer-urls https://10.0.0.11:2380 \
  --data-dir /var/lib/etcd-restored
```

| Restore fact | Implication |
|---|---|
| Restore creates a **new cluster** (new cluster ID, member IDs) | Run restore on every member with the same snapshot, then start all |
| State rewinds to snapshot time | Pods created after the snapshot exist on nodes but not in the API; controllers reconcile |
| resourceVersions go back in time | Informers holding newer RVs misbehave; restart apiservers, controller-manager, scheduler, and ideally operators |
| `--bump-revision` + `--mark-compacted` (etcdutl, later 3.5.x patch releases and 3.6) | Moves the revision forward past any RV clients saw and forces re-lists — the recommended way to avoid "time travel" |
| Secrets encrypted at rest | Snapshot is useless without the encryption key config — back that up separately |
| Leases | Restored leases are revoked/re-granted; Events with TTL expire |

**Restore runbook (kubeadm, stacked):**

1. Stop kube-apiserver on all control plane nodes (move the static pod manifest out of
   `/etc/kubernetes/manifests`).
2. Stop etcd on all members the same way.
3. Restore the snapshot into a fresh data dir on each member (unique `--name` and peer URL).
4. Point the etcd manifest's `--data-dir` (and hostPath) at the restored dir; start etcd on all.
5. Verify `etcdctl endpoint health --cluster` and member list.
6. Start apiservers, then controller-manager and scheduler; restart kubelets if node objects
   look stale.

**Gotcha:** an etcd snapshot restores the *whole cluster* to a point in time — it cannot
restore one namespace. For per-namespace or per-app recovery use Velero-style API-level
backups (see the Velero deep-dive); keep etcd snapshots for total control-plane loss.

---

## Membership Changes

| Task | Command | Safety note |
|---|---|---|
| List | `etcdctl member list -w table` | Note IDs and peer URLs |
| Add as learner | `etcdctl member add etcd-4 --peer-urls=https://10.0.0.14:2380 --learner` | Doesn't change quorum |
| Start new member | etcd with `--initial-cluster-state=existing` and the printed `--initial-cluster` | Must use exactly the output of `member add` |
| Promote | `etcdctl member promote <id>` | Only once the learner has caught up |
| Remove | `etcdctl member remove <id>` | Remove the dead member **before** adding its replacement |
| Update peer URL | `etcdctl member update <id> --peer-urls=...` | |

**Worked example — replacing a failed member in a 3-node cluster:**

- **Wrong:** add the replacement first → membership becomes 4, quorum = 3, alive = 2 + new.
  If the new member fails to start (bad certs, wrong `--initial-cluster`), the cluster has 2 of
  4 → **quorum lost**.
- **Right:** `member remove` the dead one (membership 2, quorum 2, alive 2), then `member add
  --learner` the replacement (learners don't count), start it, wait for catch-up, `promote`.

**Quorum lost entirely (2 of 3 dead, data on survivor):** take a snapshot from the survivor
(or copy its `member/snap/db`), restore it as a new single-member cluster with
`--force-new-cluster` (or `etcdutl snapshot restore`), then add members back one by one.

**Gotcha:** a new member started with `--initial-cluster-state=new` against an existing cluster
forms its own one-node cluster with a different cluster ID and is rejected by peers
(`request cluster ID mismatch`). Always `existing` when joining.

---

## Controller Manager and Scheduler Leader Election

```bash
kubectl -n kube-system get lease kube-controller-manager kube-scheduler \
  -o custom-columns='NAME:.metadata.name,HOLDER:.spec.holderIdentity,RENEW:.spec.renewTime,DUR:.spec.leaseDurationSeconds'
```

| Flag (kcm and scheduler) | Default | Effect |
|---|---|---|
| `--leader-elect` | true | Active/standby |
| `--leader-elect-lease-duration` | 15s | Standby waits this long after the last renew |
| `--leader-elect-renew-deadline` | 10s | Leader gives up if it can't renew in this window |
| `--leader-elect-retry-period` | 2s | Renew/acquire attempt interval |
| `--leader-elect-resource-lock` | `leases` | ConfigMap/Endpoints locks removed in 1.24+ |

- **Leader election rides on etcd** — every renew is a Lease write. When etcd writes exceed the
  10s renew deadline, the leader *exits* (`leaderelection lost`) and restarts; frequent
  kcm/scheduler restarts are an etcd-latency symptom.
- **Node heartbeats** — kubelets renew `kube-node-lease/<node>` every 10s (a quarter of the
  40s lease); 5,000 nodes ≈ 500 Lease writes/s baseline load on etcd.
- **Coordinated leader election** (alpha 1.31, beta 1.33 — check version) lets control plane
  components prefer a leader running the right version during upgrades.

**Gotcha:** "kube-controller-manager keeps restarting with `leaderelection lost`" is almost
never a controller-manager bug — check apiserver→etcd latency first.

---

## Managed Control Planes

| | Self-managed (kubeadm) | EKS | GKE |
|---|---|---|---|
| etcd access | Full | None | None |
| Backups | Yours (`snapshot save`) | AWS-managed, not restorable by you | Google-managed |
| Metrics | All etcd metrics | apiserver `apiserver_storage_*` metrics; `etcd_request_duration_seconds` from apiserver | apiserver metrics only |
| DB size limit | Your `--quota-backend-bytes` | Provider-set (documented as 8 GiB on EKS at time of writing) | Provider-set |
| Defrag/compaction | Yours | Provider | Provider |

```bash
kubectl get --raw /metrics | grep -E 'apiserver_storage_(db_total_size_in_bytes|size_bytes)'   # name changed ~1.28
kubectl get --raw /metrics | grep 'apiserver_storage_objects' | sort -t' ' -k2 -rn | head
kubectl get --raw /metrics | grep 'etcd_request_duration_seconds_bucket' | head
```

**Gotcha:** on managed clusters you still own **what you put in etcd** — object counts, event
storms and huge CRs. Hitting the provider's DB size limit makes the API read-only and needs a
support case; watch `apiserver_storage_objects` and the size metric.

---

## Health Diagnostics for an SRE

```bash
etcdctl endpoint health --cluster                        # per-member health + latency
etcdctl endpoint status --cluster -w table                # leader, DB size, term, index per member
etcdctl alarm list
curl -s http://127.0.0.1:2381/metrics | grep -E '^etcd_server_(has_leader|is_leader|leader_changes_seen_total)'
curl -s http://127.0.0.1:2381/health                      # {"health":"true","reason":""}
kubectl get --raw='/readyz?verbose' | grep etcd           # apiserver's view: [+]etcd ok
```

**Diagnostic priority when the control plane feels slow:**

1. **`etcd_disk_wal_fsync_duration_seconds`** — disk latency is overwhelmingly the most common
   root cause.
2. **`etcd_server_leader_changes_seen_total`** — a rising count means network instability or a
   resource-starved member (CPU throttling also delays heartbeats).
3. **DB size vs quota and fragmentation** — approaching the quota degrades performance before
   the alarm.
4. **Request mix** — `etcd_request_duration_seconds` by `operation`/`type` on the apiserver;
   expensive full-range LISTs from a misbehaving controller.
5. **API-server-side causes** — admission webhook latency, APF queueing
   (`apiserver_flowcontrol_current_inqueue_requests`), watch-cache misses. A slow control plane
   is not always etcd, but etcd sits in every write path so check it first.

**Gotcha:** `endpoint health` passing means "a member answered a linearizable GET" — it says
nothing about tail latency. Health checks green + p99 fsync 200 ms is a real and common state.

---

## Failure Modes and Debugging

| Symptom | Likely cause | Confirm with |
|---|---|---|
| All `kubectl` writes fail: `etcdserver: mvcc: database space exceeded` | NOSPACE alarm | `etcdctl alarm list`, DB size |
| Intermittent 5xx, `etcdserver: leader changed` | Election churn | `leader_changes_seen_total`, fsync p99, CPU throttling |
| `etcdserver: request timed out` | Slow disk / overloaded leader | fsync and backend commit p99 |
| `etcdserver: request is too large` | Object > 1.5 MiB | Object size; split it |
| `etcdserver: too many operations in txn request` | > `--max-txn-ops` | Client batching |
| `apiserver readyz: [-]etcd failed` | apiserver can't reach etcd (certs, network) | Cert expiry on `apiserver-etcd-client.crt`, port 2379 |
| Member won't start: `member ... has already been bootstrapped` | Reused data dir with `--initial-cluster-state=new` | Data dir, flags |
| `request cluster ID mismatch` | Member from a different cluster | Wipe and re-add properly |
| Controllers re-list constantly, apiserver memory spikes | Watch falling behind compaction, `410 Gone` | apiserver logs `too old resource version` |
| kcm/scheduler restart loops `leaderelection lost` | Lease renew > 10s due to etcd latency | etcd latency metrics |
| Slow member start (minutes) | Huge key count rebuild, large WAL replay | DB size, snapshot-count |

**Gotcha:** kubeadm's etcd and apiserver-etcd-client certificates expire after 1 year unless
renewed (`kubeadm certs check-expiration`; control plane upgrades renew them). Expiry looks
exactly like an etcd outage.

---

## Interview / Review Questions

1. Walk a write from `kubectl apply` to durable etcd storage. Where are the fsyncs, and which
   ones are on the critical path?
2. Why does etcd use pre-vote and CheckQuorum? What failure does each prevent?
3. How does etcd serve a linearizable read without appending to the log? What is the
   difference from a serializable read?
4. Why is a 4-member cluster worse than a 3-member one? What about 3 members across 2 AZs?
5. The cluster hit `NOSPACE`. Give the exact recovery sequence and explain why compaction alone
   doesn't clear the alarm.
6. What is the relationship between `metadata.resourceVersion` and etcd revisions, and why must
   clients treat it as opaque?
7. Explain the watch cache. Why does restarting all apiservers at once hurt?
8. What does `410 Gone` / "too old resource version" mean for an informer, and what does it
   cost?
9. You need to replace a dead etcd member in a 3-node cluster. What order of operations avoids
   losing quorum?
10. After restoring an etcd snapshot, controllers behave strangely. Why, and what flags or steps
    mitigate it?
11. Which etcd metrics would you alert on, with what thresholds?
12. kube-controller-manager restarts every few minutes with `leaderelection lost`. Where do you
    look first and why?
