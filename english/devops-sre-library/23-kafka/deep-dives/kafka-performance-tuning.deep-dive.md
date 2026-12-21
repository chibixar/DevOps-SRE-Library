# Deep Dive: Kafka Performance Tuning

Kafka's performance model is unusual: it is an I/O-bound system that deliberately refuses to
manage its own cache, and a network-bound system that deliberately refuses to parse its own
payloads. Tuning it means tuning the *operating system* at least as much as the broker.
Prerequisite: `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`
for segment layout and sequential-write basics.

---

## The Page-Cache-Centric Design

Kafka stores no message cache in the JVM heap. A produced record is written to a file; a
consumed record is read from a file. Whether that touches a disk is entirely the kernel's
decision.

```
PRODUCE PATH
  network thread -> request queue -> IO thread
       -> FileChannel.write() into the active segment
       -> lands in PAGE CACHE (dirty page)
       -> returns to client (acks)                      <-- NO fsync here by default
       -> kernel flushes to disk later (pdflush/writeback)

CONSUME PATH (hot — the common case)
  network thread -> request queue -> IO thread
       -> FileChannel.transferTo()  ==  sendfile(2)
       -> PAGE CACHE ---------------------------------> NIC
          (no user-space buffer, no JVM heap copy, no GC pressure)

CONSUME PATH (cold — consumer reading old data)
       -> page cache MISS -> actual disk read -> page cache -> NIC
          and the cold read EVICTS hot pages that live consumers needed
```

Why this is the right choice for Kafka specifically:

- **No double caching** — a JVM-heap cache would duplicate every byte the kernel already holds
  in page cache, halving effective RAM utilisation.
- **No GC cost** — a multi-gigabyte on-heap byte cache is a guaranteed source of long
  stop-the-world pauses. Page cache is off-heap, kernel-managed, and GC-invisible.
- **Survives process restart** — restart a broker and the page cache is still warm. An on-heap
  cache starts empty, and the first minutes after restart would be a disk-read storm.
- **Readahead for free** — the kernel detects Kafka's sequential access and prefetches, which
  is exactly the access pattern Kafka generates.

### The JVM heap sizing implication

> **Key insight:** on a Kafka broker, heap you give the JVM is heap you take away from the page
> cache. A bigger heap makes Kafka *slower*, not faster.

| Broker RAM | Recommended heap | Page cache available | Note |
|---|---|---|---|
| 32 GB | 6 GB | ~25 GB | Typical mid-size broker |
| 64 GB | 6–8 GB | ~55 GB | Sweet spot for most deployments |
| 128 GB | 8–12 GB | ~115 GB | Heap grows only with partition/connection count |
| 256 GB | 12–16 GB | ~240 GB | Beyond this, more heap buys nothing |

Heap is consumed by: per-partition metadata, the index page cache (`.index`/`.timeindex` mmaps
are off-heap but their bookkeeping is not), request objects in flight, SSL buffers (significant —
see below), and the replica fetcher state. It is **not** consumed by message payloads at rest.

```bash
# Production baseline
export KAFKA_HEAP_OPTS="-Xms6g -Xmx6g"
export KAFKA_JVM_PERFORMANCE_OPTS="-server \
  -XX:+UseG1GC \
  -XX:MaxGCPauseMillis=20 \
  -XX:InitiatingHeapOccupancyPercent=35 \
  -XX:G1HeapRegionSize=16M \
  -XX:MetaspaceSize=96m \
  -XX:+ExplicitGCInvokesConcurrent \
  -Djava.awt.headless=true"
```

- **`-Xms` == `-Xmx`** — prevents heap resizing pauses and makes memory accounting predictable
  next to a cgroup limit.
- **G1 with a 20 ms pause target** — Kafka's allocation profile (short-lived request objects) is
  exactly what G1's young collection handles well.
- **ZGC/Shenandoah** are viable on very large heaps but rarely needed; if your heap is big
  enough for ZGC to matter, the heap is probably misconfigured.

```bash
# Verify the page cache is actually doing its job
free -g
#               total        used        free      shared  buff/cache   available
# Mem:             64           9           1           0          53          54
#                                                        ^^^^^^^^^^ this should dominate

# Per-file cache residency (requires the `vmtouch` tool)
vmtouch -v /var/kafka-logs/order-events-0/
#   Pages: 512000/512000  Resident: 98.4%     <- hot partition, good
#   Pages: 512000/512000  Resident:  3.1%     <- cold; reads here hit disk
```

See `01-linux-systems` for page cache reclaim, `vm.swappiness`, dirty-page writeback mechanics
and `/proc/meminfo` interpretation.

**Gotcha:** `vm.swappiness=0` is the folk advice and it is wrong. On modern kernels `0` means
"never swap, OOM-kill instead," which turns a recoverable memory squeeze into a dead broker.
Use `vm.swappiness=1`: swapping is effectively disabled, but the kernel retains it as an escape
valve rather than killing the JVM.

---

## Zero-Copy and What Breaks It

`sendfile(2)` moves bytes from page cache directly into the socket buffer inside the kernel.
Kafka invokes it via `FileChannel.transferTo()`.

```
WITHOUT zero-copy (4 copies, 2 context switch pairs):
  disk -> kernel page cache -> USER BUFFER -> kernel socket buffer -> NIC

WITH sendfile (2 copies, 1 context switch pair):
  disk -> kernel page cache -------------------> kernel socket buffer -> NIC
                                 (DMA-gather can elide even this on capable NICs)
```

### What disables it

| Condition | Zero-copy? | Why |
|---|---|---|
| Plaintext fetch, no conversion | **Yes** | Bytes go out exactly as stored |
| **TLS (`SSL`/`SASL_SSL`) fetch** | **No** | Bytes must be encrypted — requires user-space access |
| Message format down-conversion for an old client | **No** | Broker must rewrite every record batch in heap |
| Broker-side decompression (e.g. `compression.type` differs from producer's) | **No** | Recompression requires materialising the batch |
| `read_committed` fetch | **Yes** | The broker adds the aborted-transaction list; the consumer does the filtering |

> **Key insight:** enabling TLS on a Kafka broker is not a 2–5% overhead like on a typical HTTP
> service. It removes the single mechanism that made Kafka's fetch path cheap. Expect **20–40%
> throughput reduction** and a corresponding CPU increase on the broker.

```
Measured shape on a 64 GB / 16 vCPU broker, 10 Gbps NIC, 1 KB records:

  PLAINTEXT   : 940 MB/s out,  broker CPU ~22%,  p99 fetch 4 ms
  SSL (TLSv1.3): 610 MB/s out, broker CPU ~71%,  p99 fetch 11 ms
                 ^ -35% throughput, ~3x CPU
```

Mitigations, in order of effectiveness:

- **Keep inter-broker replication on a PLAINTEXT listener** inside a trusted network boundary,
  while client traffic uses `SASL_SSL`. Replication is typically 2× the client write volume at
  RF=3, so this recovers most of the loss. Security trade-off is real — see
  `kafka-security-hardening.deep-dive.md`.
- **Use AES-NI-capable CPUs and a GCM cipher suite** (`TLS_AES_256_GCM_SHA384` on TLSv1.3).
  Hardware-accelerated AES is several times faster than CBC alternatives.
- **Avoid message-format down-conversion** — upgrade old clients. Down-conversion is both a
  zero-copy killer and a heap-allocation storm; it has caused OOM on brokers serving one legacy
  consumer.

```bash
# Is down-conversion happening? These metrics are the tell:
# kafka.network:type=RequestMetrics,name=TemporaryMemoryBytes,request=Fetch
# kafka.server:type=BrokerTopicMetrics,name=FetchMessageConversionsPerSec,topic=<t>
# kafka.server:type=BrokerTopicMetrics,name=ProduceMessageConversionsPerSec,topic=<t>
```

**Gotcha:** `log.message.format.version` left at an old value "for compatibility" forces
conversion for *modern* clients too, in the opposite direction. On any cluster where all clients
are ≥0.11, this setting should be absent (it is removed entirely in Kafka 4.0).

---

## Filesystem, Mount and Disk Layout

```bash
# Recommended mount
/dev/nvme1n1  /var/kafka-logs  xfs  noatime,nodiratime,largeio,inode64  0 2
```

| Option | Effect |
|---|---|
| `noatime` | Suppresses an inode write on every read. Kafka reads constantly; this is free throughput |
| `nodiratime` | Same for directory access times |
| `largeio` (XFS) | Reports a larger optimal I/O size, encouraging bigger readahead |
| `inode64` (XFS) | Required for filesystems >1 TB to avoid inode exhaustion in the low 32-bit region |
| `nobarrier` | Do not use: removed from XFS in Linux 4.19, so cache flushes can no longer be disabled by mount option |

| Filesystem | Verdict |
|---|---|
| **XFS** | Recommended. Better large-file and parallel-append behaviour, lower lock contention than ext4 under many concurrent writers |
| **ext4** | Works. Use `data=writeback` + a larger journal; measurably more journal contention at high partition counts |
| **ZFS / btrfs** | Copy-on-write destroys Kafka's sequential-write assumption and adds its own ARC cache that competes with page cache. Avoid |
| **NFS / network FS** | Avoid. Kafka assumes POSIX rename/fsync semantics that network filesystems weaken |

### JBOD vs RAID

| | JBOD (`log.dirs` = many disks) | RAID 10 | RAID 5/6 |
|---|---|---|---|
| Usable capacity | 100% | 50% | ~67–83% |
| Write amplification | 1× | 2× | Parity read-modify-write — severe |
| Disk failure impact | Only partitions on that disk affected | Transparent | Transparent, but rebuild cripples performance |
| Rebalance after disk loss | Kafka's problem (reassignment) | Controller's problem | Controller's problem |
| Recommended | **Yes**, with RF≥3 | Acceptable | **No** |

```properties
# JBOD: one directory per physical device, never per partition of one device
log.dirs=/data/d1/kafka,/data/d2/kafka,/data/d3/kafka,/data/d4/kafka
```

> **Key insight:** Kafka already replicates at the partition level. RAID replicates again at the
> block level. RF=3 on RAID 10 means six physical copies of every byte for the durability of
> three — you are paying twice for one guarantee.

```bash
# Per-disk balance check
kafka-log-dirs.sh --bootstrap-server b1:9092 --describe --broker-list 1 | tail -1 | \
  python3 -m json.tool | grep -c '"partition"'
df -h /data/d*
```

**Gotcha:** before Kafka 1.0 (KIP-112) a single failed JBOD disk took the whole broker down;
since then only the affected log dir goes offline. KRaft gained JBOD support in 3.7 (KIP-858),
so early KRaft releases could not use this layout. In every case
monitor
`kafka.log:type=LogManager,name=OfflineLogDirectoryCount`.

---

## Broker Threading and Queues

```
             N network threads                 M io threads
 clients -->  [Acceptor] --> socket --> [ requestQueue ] --> [handler] --> log/page cache
                               read         (bounded,            |
                               request       queued.max.requests)|
                                                                 v
              [ responseQueue per network thread ] <-------------+
                               |
                               v  sendfile / write
                            clients
```

| Config | Default | Sizing rule | Symptom when too low |
|---|---|---|---|
| `num.network.threads` | 3 | ~1 per 2 cores, cap ~8–12 | `NetworkProcessorAvgIdlePercent` < 0.3 |
| `num.io.threads` | 8 | ~2× disk count, or ~#cores | `RequestHandlerAvgIdlePercent` < 0.3 |
| `queued.max.requests` | 500 | Raise only if network idle is high and IO idle is low | Request queue full → network threads block → clients see latency, not errors |
| `num.replica.fetchers` | 1 | 2–4 on multi-disk brokers; more parallel fetch streams per source broker | Follower lag, chronic URP |
| `socket.send.buffer.bytes` | 102400 | `BDW = bandwidth × RTT`; 1 MB+ for cross-AZ | Low throughput per connection despite idle CPU |
| `socket.receive.buffer.bytes` | 102400 | Same | Same |
| `socket.request.max.bytes` | 104857600 | Must exceed `max.message.bytes` + overhead | Broker closes the connection (`InvalidReceiveException` in its log) |
| `background.threads` | 10 | Rarely tuned | Slow log deletion/cleanup |

```bash
# The two idle ratios are THE broker saturation signals. Both should stay > 0.3.
# kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent
# kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent

# Where is time actually going? Break down total request time:
# kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce   <- threads starved
# kafka.network:type=RequestMetrics,name=LocalTimeMs,request=Produce          <- disk/page cache
# kafka.network:type=RequestMetrics,name=RemoteTimeMs,request=Produce         <- waiting for ISR acks
# kafka.network:type=RequestMetrics,name=ResponseQueueTimeMs,request=Produce  <- network threads busy
# kafka.network:type=RequestMetrics,name=ResponseSendTimeMs,request=Produce   <- slow client / TCP
```

> **Key insight:** the five-component request-time breakdown is the most valuable diagnostic in
> Kafka. High `RemoteTimeMs` on produce means slow followers, not a slow broker — tuning the
> broker's threads will not help. High `LocalTimeMs` means disk. High `RequestQueueTimeMs` means
> `num.io.threads`.

**Gotcha:** raising `num.io.threads` when `LocalTimeMs` is the dominant term makes things worse —
more threads contending for the same saturated disk increases queueing and context switching.
Always read the breakdown before touching a thread count.

---

## OS-Level Settings

```bash
# /etc/sysctl.d/99-kafka.conf
vm.swappiness=1
vm.dirty_background_ratio=5          # start writeback early, keep flushes small and frequent
vm.dirty_ratio=60                    # tolerate a large dirty set before blocking writers
vm.max_map_count=262144              # each segment index is an mmap; high partition counts exhaust the default
net.core.wmem_max=16777216
net.core.rmem_max=16777216
net.ipv4.tcp_wmem=4096 65536 16777216
net.ipv4.tcp_rmem=4096 87380 16777216
net.core.somaxconn=4096
net.ipv4.tcp_max_syn_backlog=4096

# File descriptors: ~ (partitions_per_broker x segments_per_partition x 3) + connections
# /etc/security/limits.d/kafka.conf
kafka  -  nofile  1000000
```

| Setting | Why Kafka specifically |
|---|---|
| `vm.dirty_background_ratio=5` | Kafka produces a steady dirty-page stream. Flushing early and continuously avoids a periodic multi-GB writeback stall that shows up as a produce latency spike |
| `vm.dirty_ratio=60` | The ceiling at which writers *block*. Keep it well above background so bursts absorb into cache |
| `vm.max_map_count` | Default 65530. Each partition holds ≥2 mmapped index files; 20,000 partitions/broker blows through it and the broker dies with `OutOfMemoryError: Map failed` |
| `nofile=1000000` | Three FDs per segment plus one per connection. `Too many open files` is the classic broker crash |

**Gotcha:** `log.flush.interval.messages` / `log.flush.interval.ms` exist and are almost always
the wrong knob. Forcing Kafka to fsync per N messages discards the entire page-cache design in
exchange for durability you already have from replication (`acks=all` +
`min.insync.replicas=2`). Leave flush to the OS; get durability from replicas.

---

## Producer Batching Math

```
                       linger.ms window
   |<------------------------------------>|
   send() send() send() send() send() ... |---- batch sealed, compressed, sent
   t0                                    t0+linger

   Batch is ALSO sealed early if it reaches batch.size bytes.
   Effective batch = min( batch.size, records arriving within linger.ms )
```

| Config | Default | Effect |
|---|---|---|
| `batch.size` | 16384 (16 KB) | Max bytes per partition batch. Hit → send immediately |
| `linger.ms` | 0 (5 since 4.0) | Max wait for more records. `0` = send as soon as a sender thread is free |
| `buffer.memory` | 33554432 (32 MB) | Total client-side buffer across all partitions |
| `max.block.ms` | 60000 | How long `send()` blocks when `buffer.memory` is full before throwing |
| `max.in.flight.requests.per.connection` | 5 | Unacked requests per connection. >1 with `enable.idempotence=false` can reorder on retry |
| `compression.type` | `none` | Applied per batch — bigger batches compress far better |
| `delivery.timeout.ms` | 120000 | Total deadline: must be ≥ `linger.ms + request.timeout.ms` |

### The math

```
Scenario: 50,000 records/sec, 1 KB each, 12 partitions, uniform key distribution.
Per-partition rate = 50,000 / 12 = 4,167 rec/s = 4.17 MB/s = 4.17 KB/ms

linger.ms=0:
  Batch fills only with whatever accumulated while the previous request was in flight.
  Observed avg batch ~ 3 KB (3 records). Requests/sec = 50,000/3 ~= 16,700
  -> 16,700 produce requests/s hitting the broker's io threads
  -> compression ratio poor (little data to find redundancy in): ~1.4x
  -> added latency: ~0 ms

linger.ms=10:
  Accumulates 4.17 KB/ms x 10 ms = 41.7 KB  -> exceeds batch.size=16384, so the
  BATCH SIZE is the binding constraint, not linger. Batch = 16 KB (16 records),
  sealed after ~3.8 ms.
  Requests/sec = 50,000/16 ~= 3,125        (-81% requests)
  compression ratio: ~2.8x
  added latency: ~3.8 ms

linger.ms=10 + batch.size=131072 (128 KB):
  Now linger binds: 41.7 KB per batch (41 records), sealed at 10 ms.
  Requests/sec = 50,000/41 ~= 1,220        (-93% vs linger=0)
  compression ratio: ~3.4x
  added latency: ~10 ms (bounded, predictable)
  broker CPU for produce handling: roughly -70%
```

> **Key insight:** `linger.ms` and `batch.size` are a *pair*. Raising `linger.ms` with the
> default 16 KB `batch.size` does nothing at high throughput, because the size limit is reached
> first. Raising `batch.size` with `linger.ms=0` does nothing at low throughput, because batches
> are never full. Tune both or neither.

```properties
# High throughput, latency-tolerant (log/metrics ingestion)
batch.size=262144
linger.ms=50
compression.type=lz4
acks=all
enable.idempotence=true
buffer.memory=134217728

# Low latency, throughput-tolerant (request/response-adjacent events)
batch.size=16384
linger.ms=0
compression.type=none
acks=1
max.in.flight.requests.per.connection=1
```

```bash
# Client-side metrics that confirm batching is working
# kafka.producer:type=producer-metrics,client-id=X,attribute=batch-size-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=records-per-request-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=compression-rate-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=record-queue-time-avg  <- ~= linger
# kafka.producer:type=producer-metrics,client-id=X,attribute=buffer-available-bytes
```

**Gotcha:** `buffer.memory` exhaustion does not show as a Kafka error first — it shows as
`send()` *blocking* for up to `max.block.ms`, which in a synchronous application looks like the
application hanging. If your producer thread pool is stalling and the broker looks healthy,
check `buffer-available-bytes` before anything else.

---

## Consumer Fetch Sizing

| Config | Default | Effect |
|---|---|---|
| `fetch.min.bytes` | 1 | Broker waits until this much data is available. Raising it batches server-side |
| `fetch.max.wait.ms` | 500 | Cap on that wait — the latency ceiling `fetch.min.bytes` introduces |
| `fetch.max.bytes` | 52428800 (50 MB) | Max per fetch response across all partitions |
| `max.partition.fetch.bytes` | 1048576 (1 MB) | Max per partition. Not a hard cap: a larger first record batch is still returned so the consumer progresses |
| `max.poll.records` | 500 | Records returned per `poll()`. Controls processing-loop duration, not network |
| `max.poll.interval.ms` | 300000 | Deadline between polls before the consumer is ejected from the group |
| `receive.buffer.bytes` | 65536 | TCP receive buffer; raise to 1 MB for cross-AZ/region |

```
Throughput-oriented:   fetch.min.bytes=1048576, fetch.max.wait.ms=500
                       -> broker returns at most ~2 responses/sec per consumer when idle,
                          large efficient responses when busy. Adds up to 500 ms latency.

Latency-oriented:      fetch.min.bytes=1, fetch.max.wait.ms=100
                       -> immediate return, many small fetch requests, higher broker CPU.
```

> **Key insight:** `max.poll.records` and `max.poll.interval.ms` are a latent correctness pair.
> `max.poll.records × per_record_processing_time` must stay well under `max.poll.interval.ms`,
> or the consumer is ejected mid-batch and the subsequent commit fails. See
> `kafka-troubleshooting-playbook.deep-dive.md` for `CommitFailedException`.

**Gotcha:** `max.partition.fetch.bytes` is not a hard cap: if the first record batch in a partition
is larger, it is returned anyway so the consumer can progress (KIP-74). Size consumer memory for
the largest batch the topic accepts (`max.message.bytes`), and keep the fetch limit at or above it
to avoid inefficient one-batch fetches.

---

## Compression Codec Selection

Compression happens **per record batch**, on the producer, and the broker stores the compressed
batch verbatim (when `compression.type=producer`, the default on topics).

| Codec | Ratio (JSON) | Compress MB/s/core | Decompress MB/s/core | CPU | Use when |
|---|---|---|---|---|---|
| `none` | 1.0× | — | — | None | Payloads already compressed (images, Avro+Snappy blobs), or ultra-low-latency |
| `gzip` | **4.5–6×** | ~40 | ~250 | **Highest** | Network/storage cost dominates and CPU is cheap; cold archival topics |
| `snappy` | 2.5–3× | ~400 | ~1200 | Low | Legacy default; superseded by lz4 in nearly every case |
| `lz4` | 2.8–3.2× | **~550** | **~2500** | Low | **Default recommendation.** Best throughput-per-CPU |
| `zstd` | **4–5×** | ~250 (level 3) | ~900 | Medium | Best overall ratio/CPU balance; cross-DC replication, high-egress-cost links |

```
Decision rule:

  Is network egress or storage BILLED by the byte (cross-AZ, cross-region, MirrorMaker)?
       yes -> zstd   (ratio wins; the CPU cost is cheaper than the transfer cost)
       no  -> is broker CPU the bottleneck?
                 yes -> lz4
                 no  -> zstd if you want the disk savings, lz4 if you want headroom
  Are records < 200 bytes and sent with linger.ms=0?
       -> compression is near-useless (nothing to deduplicate in a 1-record batch).
          Fix batching first; THEN pick a codec.
```

```properties
# Producer
compression.type=zstd
# zstd level is tunable in newer clients
compression.zstd.level=3

# Topic-level: 'producer' keeps the producer's codec (enables zero-copy on fetch).
# Setting anything else forces BROKER-SIDE RECOMPRESSION of every batch.
compression.type=producer
```

> **Key insight:** setting a topic-level `compression.type` different from what producers send
> forces the broker to decompress and recompress every batch — destroying zero-copy on the
> produce path, adding heap churn, and multiplying broker CPU. Standardise the codec on the
> *producers* and leave the topic at `producer`.

**Gotcha:** `gzip`'s ratio advantage evaporates when batches are small. At 3 KB batches gzip
achieves ~1.6× while costing 10× the CPU of lz4. Compression ratio is a function of batch size
far more than of codec choice.

---

## Worked Example: A Tuning Session, 180 MB/s → 740 MB/s

**Cluster:** 6 brokers, 16 vCPU, 64 GB RAM, 4× NVMe (JBOD), 10 Gbps NIC.
**Workload:** 1.2 KB JSON records, 24 partitions, RF=3, `acks=all`,
`min.insync.replicas=2`, 400 producer instances.
**Starting point:** 180 MB/s sustained ingest, produce p99 = 310 ms, brokers at 85% CPU.
**Target:** >600 MB/s with p99 under 100 ms.

### Baseline measurement

```bash
kafka-producer-perf-test.sh \
  --topic perf-test --num-records 20000000 --payload-file sample-1200b.jsonl --throughput -1 \
  --producer-props bootstrap.servers=b1:9092 acks=all \
    batch.size=16384 linger.ms=0 compression.type=none   # 4.2+: --command-property

# 20000000 records sent, 150234.1 records/sec (171.95 MB/sec),
#   309.44 ms avg latency, 1842.00 ms max latency,
#   287 ms 50th, 701 ms 95th, 1104 ms 99th, 1780 ms 99.9th.
```

Diagnostics at baseline:

| Metric | Value | Reading |
|---|---|---|
| `RequestHandlerAvgIdlePercent` | 0.08 | **IO threads saturated** |
| `NetworkProcessorAvgIdlePercent` | 0.62 | Network threads fine |
| `RequestQueueTimeMs` p99 (Produce) | 241 ms | **Queueing is the latency** |
| `LocalTimeMs` p99 (Produce) | 9 ms | Disk is fine |
| `RemoteTimeMs` p99 (Produce) | 41 ms | Replication acceptable |
| `producer: records-per-request-avg` | 2.9 | **Batching is effectively off** |
| Produce requests/sec cluster-wide | ~51,000 | Each carrying ~3.5 KB |
| Broker CPU | 85%, mostly in request handling | Per-request overhead, not per-byte work |

> **Diagnosis:** this cluster is not bandwidth-bound or disk-bound. It is bound by the *number
> of requests*, each of which carries almost no data. The fix is on the client, not the broker.

### Change 1 — Producer batching

```properties
batch.size=262144      # was 16384
linger.ms=20           # was 0
```

```
20000000 records sent, 382901.4 records/sec (438.19 MB/sec),
  88.12 ms avg latency, 402.00 ms max latency,
  71 ms 50th, 164 ms 95th, 238 ms 99th.
```

| Metric | Before | After | Delta |
|---|---|---|---|
| Throughput | 172 MB/s | 438 MB/s | **+155%** |
| records-per-request-avg | 2.9 | 196 | +6,660% |
| Produce requests/sec | 51,000 | 1,950 | **−96%** |
| `RequestHandlerAvgIdlePercent` | 0.08 | 0.44 | IO threads no longer saturated |
| `RequestQueueTimeMs` p99 | 241 ms | 18 ms | Queue drained |
| p99 latency | 1104 ms | 238 ms | −78% |

**Which knob moved which metric:** `batch.size` raised bytes-per-request; `linger.ms` ensured
batches actually filled. Both were required — with `linger.ms=0` the larger `batch.size` was
never reached.

### Change 2 — Compression

```properties
compression.type=lz4
```

```
20000000 records sent, 521338.0 records/sec (596.60 MB/sec),
  74.90 ms avg latency, 361.00 ms max latency,
  61 ms 50th, 139 ms 95th, 201 ms 99th.
```

| Metric | Before | After | Delta |
|---|---|---|---|
| Logical throughput | 438 MB/s | 597 MB/s | +36% |
| `compression-rate-avg` | 1.0 | 0.33 (≈3.0×) | Wire bytes cut to a third |
| Actual network bytes | 438 MB/s | ~199 MB/s | Replication fan-out also shrank 3× |
| Broker CPU | 61% | 58% | Lower — fewer bytes to write, checksum and replicate |
| Producer CPU | 18% | 34% | Cost moved to the client, where there are 400 of them |

**Which knob moved which metric:** compression traded producer CPU (distributed across 400
instances) for broker network and disk (concentrated on 6 machines). At RF=3 every saved
produced byte saves three replicated bytes.

### Change 3 — Broker threads

`RequestHandlerAvgIdlePercent` was 0.44 — acceptable but the 16-vCPU boxes had headroom, and
`num.io.threads` was still at the default 8 with 4 NVMe devices.

```properties
num.io.threads=16          # was 8  (4 disks, 16 cores)
num.network.threads=6      # was 3
num.replica.fetchers=4     # was 1  (4 disks, parallel fetch streams)
```

```
20000000 records sent, 611204.7 records/sec (699.47 MB/sec),
  58.31 ms avg latency, 288.00 ms max latency,
  48 ms 50th, 104 ms 95th, 151 ms 99th.
```

| Metric | Before | After | Delta |
|---|---|---|---|
| Throughput | 597 MB/s | 700 MB/s | +17% |
| `RequestHandlerAvgIdlePercent` | 0.44 | 0.58 | Headroom restored |
| `RemoteTimeMs` p99 (Produce) | 38 ms | 16 ms | **`num.replica.fetchers` — followers ack faster** |
| `UnderReplicatedPartitions` during bursts | 4–11 | 0 | Followers keep up |

**Which knob moved which metric:** `num.replica.fetchers=4` is the one that mattered. With
`acks=all`, produce latency includes waiting for followers; a single fetcher thread per source
broker was serialising replication across 4 disks' worth of partitions.

### Change 4 — OS tuning

```bash
sysctl -w vm.dirty_background_ratio=5     # was 10
sysctl -w vm.dirty_ratio=60               # was 20
sysctl -w vm.max_map_count=262144         # was 65530
sysctl -w net.core.wmem_max=16777216
mount -o remount,noatime /var/kafka-logs
```

```
20000000 records sent, 646118.2 records/sec (739.42 MB/sec),
  52.04 ms avg latency, 194.00 ms max latency,
  44 ms 50th, 91 ms 95th, 127 ms 99th.
```

| Metric | Before | After | Why |
|---|---|---|---|
| Throughput | 700 MB/s | 739 MB/s | +6% from `noatime` alone (one fewer inode write per read) |
| **Max latency** | 288 ms | 194 ms | `dirty_ratio=20` was causing periodic synchronous writeback stalls; raising the ceiling and lowering the background threshold made flushing continuous instead of bursty |
| `LocalTimeMs` p99 | 11 ms | 6 ms | Fewer writeback blocking events |

### Summary

| Step | Throughput | p99 | Dominant effect |
|---|---|---|---|
| Baseline | 172 MB/s | 1104 ms | Request-count bound |
| + batching | 438 MB/s | 238 ms | **Biggest single win (+155%)** |
| + lz4 | 597 MB/s | 201 ms | 3× fewer wire bytes, incl. replication |
| + broker threads | 700 MB/s | 151 ms | Replication parallelism cut `RemoteTimeMs` |
| + OS tuning | **739 MB/s** | **127 ms** | Removed writeback latency spikes |
| **Total** | **+330%** | **−88%** | |

> **Key insight:** the largest gain came from a two-line **client** change, on a cluster where
> every instinct said "add brokers." Server-side tuning contributed ~24% of the total. Always
> read `records-per-request-avg` and the request-time breakdown before provisioning hardware.

**Gotcha:** `kafka-producer-perf-test.sh` with `--record-size` generates random uppercase
letters (A–Z), so the compression ratio it shows has nothing to do with your data. Use
`--payload-file` with representative production records when evaluating a codec.
