# Deep Dive: NUMA Architecture and Memory Locality

## Why Multi-Socket Servers Aren't Uniform Memory Machines

- **Uniform Memory Access (UMA)** — on a single-socket machine, every CPU core has effectively equal-latency access to all installed RAM. Most application-level performance reasoning implicitly relies on this assumption.
- **Multi-socket breaks it** — each physical CPU socket has its own bank of memory DIMMs directly attached to its own memory controller.
- **Remote access cost** — accessing memory attached to a *different* socket traverses an inter-socket interconnect (Intel's UPI, AMD's Infinity Fabric): physically slower, with less available bandwidth than local memory.
- **Non-Uniform Memory Access (NUMA)** — the same virtual address can be backed by physical memory that is "near" or "far" from the core currently executing, with a real, measurable latency difference between the two cases.

```text
   NUMA node 0                         NUMA node 1
 +----------------+   UPI / Infinity  +----------------+
 | cores 0-11     |<====  Fabric ====>| cores 12-23    |
 | mem controller |   (slower, less   | mem controller |
 | local DIMMs    |    bandwidth)     | local DIMMs    |
 +----------------+                   +----------------+
   local access = 10                    remote access = ~21
```

A NUMA node groups together a set of CPU cores and the memory bank physically attached to them.

- **Dual-socket server** — typically two NUMA nodes.
- **Single-socket, multiple nodes** — some modern server CPUs (AMD EPYC's chiplet designs, for instance) expose multiple NUMA nodes internally despite being one physical package, because the chiplets' memory controllers aren't uniformly equidistant from every core on the die.

> **Gotcha:** "one socket" does not imply "one NUMA node" — check `numactl --hardware` rather than counting sockets.

---

## Inspecting NUMA Topology

```bash
numactl --hardware                 # node count, CPUs per node, memory per node, and inter-node distance matrix
numastat                           # per-node memory allocation stats, numa_hit/numa_miss count page allocations, not accesses
lscpu | grep -i numa                # quick CPU-to-node mapping summary
cat /sys/devices/system/node/node0/cpulist     # which CPU core IDs belong to node 0
```

Example `numactl --hardware` output on a dual-socket server:

```
available: 2 nodes (0-1)
node 0 cpus: 0 1 2 3 4 5 6 7 8 9 10 11
node 0 size: 128768 MB
node 0 free: 41203 MB
node 1 cpus: 12 13 14 15 16 17 18 19 20 21 22 23
node 1 size: 129024 MB
node 1 free: 38560 MB
node distances:
node   0   1
  0:  10  21
  1:  21  10
```

The distance matrix (relative, not absolute latency units — `10` is the baseline "local" cost) shows accessing node 1's memory from a core on node 0 costs roughly 2.1x the latency of a local access on this specific platform — the exact ratio varies by hardware generation and interconnect, but cross-node access being meaningfully (not marginally) more expensive is universal to NUMA systems.

> **Gotcha:** distance values are relative ratios, not nanoseconds — don't compare them across hardware generations as if they were absolute latencies.

---

## The Kernel's Default Behavior and NUMA Balancing

**Local allocation policy (default)**:
- When a process touches a new page for the first time, the kernel tries to allocate the physical page from the NUMA node the requesting CPU core currently belongs to.
- Usually the right default — most processes don't migrate across cores frequently enough for it to matter.

**Where it breaks**:
1. The scheduler later migrates a thread to a core on a *different* NUMA node — for normal load-balancing reasons, the scheduler is NUMA-aware and prefers to keep tasks near their memory, but load balancing can still move them.
2. The thread's already-allocated memory stays put on the original node.
3. Every subsequent access becomes a remote, cross-node access until something corrects it.

**Automatic NUMA balancing** (`kernel.numa_balancing`, enabled by default on most modern distro kernels):

| Aspect | Behavior |
|---|---|
| Mechanism | Periodically unmaps a sample of a process's pages, lets the next access fault, uses that fault to decide whether to migrate the physical page to the node the accessing core is now on |
| Nature | Probabilistic, gradual correction — not instant |
| Cost | The periodic unmap/fault cycle costs CPU and briefly increases latency for the sampled pages |
| Benefit | Eventually improves locality for workloads whose thread-to-core assignment is unstable |

```bash
sysctl kernel.numa_balancing                 # 1 = enabled (default on most modern kernels)
cat /proc/vmstat | grep numa                 # numa_hit, numa_miss, numa_foreign counters
```

**Gotcha:** automatic NUMA balancing is a reasonable default for general-purpose, unpinned workloads but is actively counterproductive for a workload already deliberately pinned to a specific NUMA node (databases, JVMs tuned with explicit CPU affinity).
- The periodic unmap/re-fault cycle adds overhead for memory that was never going to move anyway.
- Many latency-sensitive deployment guides for databases explicitly recommend disabling it (`sysctl kernel.numa_balancing=0`) specifically when the workload is already NUMA-pinned by other means.

---

## Why This Matters for Databases and JVMs

**Unconfigured large workloads** — a database or JVM-based service that spans more memory and more threads than fit on a single NUMA node, without any NUMA-aware configuration, ends up with some fraction of its memory accesses being cross-node by pure chance of scheduler placement.
- **Who suffers most** — a large resident working set accessed at high frequency: an in-memory cache, a buffer pool, a JVM heap under constant GC pressure.
- **Symptom** — elevated and inconsistent tail latency that doesn't correlate with CPU utilization or any other obvious resource metric.
- **Why it's hidden** — the bottleneck is memory access latency, a dimension most standard dashboards don't surface at all.

**JVMs are a particularly common victim**:
- Garbage collection threads scan large portions of the heap.
- If the heap's physical pages are split unevenly across NUMA nodes relative to where GC threads happen to run, GC pause times become both longer and less predictable.
- Some JVMs expose explicit NUMA-aware heap allocation flags (interleaving or node-local heap allocation strategies) specifically to address this.

> **Gotcha:** JVM NUMA-aware heap allocation works only if explicitly enabled — it is not automatic simply because the JVM process happens to be large.

---

## numactl: Binding CPU and Memory Together

```bash
numactl --cpunodebind=0 --membind=0 -- /usr/local/bin/my-database
```

- `--cpunodebind=N`: restrict the process to running only on CPUs belonging to NUMA node N.
- `--membind=N`: restrict memory allocation to physical memory on NUMA node N only (allocation fails rather than silently falling back to a remote node, unlike the kernel's softer default preference).
- `--interleave=all`: deliberately spread allocations evenly across all nodes — counterintuitively useful for workloads that are inherently cross-node in access pattern anyway (e.g. a large shared cache accessed roughly equally by threads on every node), where fighting for perfect locality is pointless and even spreading minimizes the chance of any single node's memory controller becoming a hotspot.

**Gotcha:** `--membind` without a correctly matching `--cpunodebind` is a common misconfiguration — binding memory to node 0 while leaving CPU scheduling unrestricted lets the scheduler freely move threads to node 1's cores, at which point *every* memory access becomes cross-node by design, which is strictly worse than doing nothing at all. The two flags need to describe the same physical locality intent, not be set independently.

---

## Worked Example: Measuring and Fixing a Cross-NUMA Regression

Scenario: an in-memory key-value cache serving uniform-size lookups, identical binary and configuration in both environments.

| Environment | Hardware | p99 latency | CPU utilization |
|---|---|---|---|
| Staging | Single-socket test machine | 340 microseconds | ~35% |
| Production | Dual-socket server | 1.1 milliseconds | ~35% |

1. **Rule out the obvious**: no CPU saturation, no swapping (`vmstat` shows zero `si`/`so`), no elevated disk I/O (this is a pure in-memory workload).
   - The regression is isolated to this specific service on this specific hardware class — that narrows the search toward something hardware-topology-related rather than a generic resource bottleneck.
2. **Check NUMA topology and current placement**:
   ```bash
   numactl --hardware
   # confirms 2 NUMA nodes, as expected for this server class
   
   ps -eo pid,psr,comm | grep cache-server
   #   PID PSR COMMAND
   #  4821  14 cache-server
   #  4822   2 cache-server
   #  4823  18 cache-server
   #  4824   5 cache-server
   ```
   The `PSR` (processor currently executing this thread) column shows worker threads scattered across cores 2, 5 (node 0) and 14, 18 (node 1) — the process is not pinned, and threads are spread across both NUMA nodes.
3. **Confirm the suspicion directly**:
   ```bash
   numastat -p cache-server
   #                   Node 0          Node 1           Total
   # Heap                    15872.40        15390.12        31262.52
   # Private                  1210.75         1302.33         2513.08
   # Total (MB)              17083.15        16692.45        33775.60
   ```
   - The process's memory is split almost evenly across both nodes while its threads run on both, so a large share of accesses is likely remote; `perf mem`/`perf c2c` or vendor counters confirm actual remote accesses.
   - Directly consistent with the elevated and more variable p99 latency versus the single-socket staging environment, where this failure mode is structurally impossible since there's only one node.
4. **Apply the fix**: since the cache's entire working set fits comfortably within a single node's memory capacity (confirmed via `numactl --hardware` showing ample free memory per node relative to the cache's configured size), bind the process to a single node for both CPU and memory:
   ```bash
   numactl --cpunodebind=0 --membind=0 -- /usr/local/bin/cache-server --config prod.yaml
   ```
5. **Verify**: after restart under the pinned configuration:
   - `numastat -p cache-server` shows virtually all of the process's memory on Node 0.
   - p99 latency drops to approximately 365 microseconds — back in line with the single-socket staging baseline.
   - This confirms cross-node memory access was the actual root cause rather than some other difference between the two environments.
6. **Capacity caveat to flag going forward**: pinning to a single node means the workload can now only use that node's share of total system memory and CPU. If the cache's working set later grows to exceed one node's capacity, shift to one of:
   - **Explicit sharding across nodes** — two independent cache instances, each pinned to one node.
   - **`--interleave=all`** — accept it as a middle ground.
   - Simply removing the pin would silently reintroduce the original cross-node problem.

**Why this matters**:
- **Invisible to standard monitoring** — a textbook regression that CPU-percentage and memory-capacity monitoring cannot see (both looked identical to the healthy baseline); it only becomes visible once `numastat`/`numactl` are brought into the diagnostic loop specifically.
- **Where it fits** — see `01-linux-systems/deep-dives/linux-performance.deep-dive.md` for the broader methodology; this NUMA check slots in as one additional resource dimension beyond the standard CPU/memory/disk/network checklist, relevant specifically on multi-socket hardware.

> **Key insight:** on multi-socket hardware, "same binary, same config, same CPU%" can still mean 3x the tail latency — `numastat -p` shows where the process's memory sits, and hardware counters confirm remote access.
