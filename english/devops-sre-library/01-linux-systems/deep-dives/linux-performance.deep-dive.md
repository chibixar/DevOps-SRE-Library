# Deep Dive: Linux Performance

## Why the USE Method Isn't Enough On Its Own

The USE method (Utilization, Saturation, Errors) gives structure but not depth. A sustained methodology for real production incidents needs: (1) a fast triage pass to identify *which* resource is the bottleneck, (2) tools to drill into *why* that resource is saturated, and (3) enough understanding of kernel internals to interpret the numbers correctly rather than pattern-matching on dashboard shapes.

Brendan Gregg's performance analysis checklists remain the reference methodology. The 60-second Linux performance check:

```bash
uptime                                    # load averages, trend over 1/5/15 min
dmesg -T | tail -50                       # OOM kills, hardware errors, driver resets
vmstat 1 5                                # procs(r,b), memory, swap(si,so), io(bi,bo), cpu(us,sy,id,wa,st)
mpstat -P ALL 1                           # per-CPU breakdown — look for one hot core
pidstat 1                                 # per-process CPU over time
iostat -xz 1                              # per-device utilization/latency
free -m                                   # memory headline numbers
sar -n DEV 1                              # network throughput
sar -n TCP,ETCP 1                         # TCP retransmits, connection resets
top                                       # overview, sorted
```

The `vmstat` columns deserve specific attention beyond the headline CPU percentages:
- `r` (run queue): processes waiting for CPU time. If sustained `r` > number of logical CPUs, you are CPU-saturated regardless of what the percentage utilization says, because utilization doesn't capture queueing delay.
- `b` (blocked): processes in uninterruptible sleep, waiting on I/O. Sustained non-zero `b` with high `wa` (I/O wait CPU time) confirms disk-bound behavior.
- `st` (steal time): CPU time stolen by the hypervisor for other tenants on shared cloud infrastructure. Non-trivial `st` on a "fully utilized" VM means you're not actually getting the CPU you're paying for — a classic noisy-neighbor signature on older/non-dedicated cloud instance types.

---

## PSI (Pressure Stall Information) In Depth

PSI, introduced in Linux 4.20 and now standard on all modern kernels, directly answers "how much wall-clock time did tasks spend stalled waiting for this resource" — a fundamentally more actionable metric than utilization.

```
$ cat /proc/pressure/cpu
some avg10=0.00 avg60=0.00 avg300=0.00 total=0
$ cat /proc/pressure/memory
some avg10=2.52 avg60=1.11 avg300=0.46 total=8345123
full avg10=0.12 avg60=0.08 avg300=0.03 total=423112
$ cat /proc/pressure/io
some avg10=15.23 avg60=8.77 avg300=4.21 total=93482011
full avg10=9.88 avg60=5.02 avg300=2.10 total=51234098
```

- `some`: percentage of time at least one task was stalled on this resource.
- `full`: percentage of time **all** non-idle tasks were stalled simultaneously (for CPU, `full` is undefined system-wide: kernels 5.13+ still print the line, set to zero; it is meaningful per cgroup).
- The `avg10/60/300` fields are exponentially weighted moving averages over 10s/60s/300s windows, analogous to load averages but resource-specific and bounded 0-100.

A memory `full avg10` above low single digits under sustained conditions means your workload is actually getting killed by memory pressure (reclaim stalls, swap thrashing) even if `free -m` shows some memory nominally "free" — that free memory may be too fragmented or page-cache-locked to satisfy allocation requests without stalling.

The kubelet exposes PSI metrics for node, pods and containers (`KubeletPSI`: alpha in 1.33, beta in 1.34, stable in 1.36) for monitoring; node-pressure eviction still works on thresholds such as `memory.available`, not on PSI. Tools like `systemd-oomd` do use PSI directly to make earlier, smarter OOM decisions than waiting for the kernel's last-resort OOM killer.

---

## CPU Profiling with perf

`perf` is the standard Linux profiler, sampling the instruction pointer (and optionally full stack) at a fixed frequency to build a statistical picture of where CPU time goes.

```bash
perf top                                      # live, continuously updating view by function
perf record -F 99 -a -g -- sleep 30           # sample at 99Hz, all CPUs, with call graphs, for 30s
perf report                                   # analyze the recorded data interactively
perf script | stackcollapse-perf.pl | flamegraph.pl > out.svg   # generate a flame graph
```

Why 99Hz and not a round number like 100Hz: sampling at a frequency that's coprime with common periodic kernel/application activities (timers firing at 100Hz, 1000Hz) avoids lockstep sampling bias where you repeatedly catch the same phase of a periodic event.

Flame graphs read bottom-up: the x-axis is NOT time, it's alphabetically sorted stack frames aggregated by frequency — width represents the proportion of samples where that function was on the stack, not execution duration in sequence. The y-axis is stack depth. Wide plateaus at any level indicate hot functions; look for wide frames near the top of the flame graph (leaf functions actually consuming CPU, as opposed to just being callers).

---

## Memory Internals: Why "Free" Memory Numbers Lie

The kernel's memory accounting has several categories that get collapsed into misleading single numbers by naive tooling:

```
$ cat /proc/meminfo
MemTotal:       32827648 kB
MemFree:         1203456 kB
MemAvailable:   24501234 kB
Buffers:          412032 kB
Cached:         18234112 kB
SwapCached:            0 kB
Active:         12023456 kB
Inactive:        9834221 kB
Dirty:             45632 kB
Writeback:             0 kB
Slab:            1823445 kB
SReclaimable:    1203441 kB
SUnreclaim:       620004 kB
```

- `MemFree` is genuinely unused memory — the kernel keeps this intentionally low because unused RAM is wasted opportunity for caching.
- `MemAvailable` is the kernel's own estimate of memory available for new allocations without swapping, accounting for reclaimable cache and slab — this is the number to alert on, not `MemFree`.
- `Dirty` pages are modified page-cache pages not yet written to disk. A sudden spike in `Dirty` combined with a slow flush (`Writeback` staying high) indicates the storage backend can't keep up with the write rate — this manifests as application-level write latency even though the write() syscall itself returned quickly (because it only wrote to page cache).
- `SReclaimable` vs `SUnreclaim`: slab (kernel object cache, e.g. for dentries/inodes) that can versus cannot be reclaimed under pressure. High `SUnreclaim` growth over time without bound is a kernel memory leak signature, often from a buggy driver or kernel module.

### The vfs cache / dentry-inode pressure case

A host with heavy filesystem metadata churn (e.g. a build server creating/deleting millions of small files) can exhaust slab memory on dentry/inode caches well before exhausting page cache for file *contents*. `slabtop` shows this distinctly:

```bash
slabtop -o | head -20
```

Look for `dentry` and `*_inode_cache` entries dominating. `vm.vfs_cache_pressure` (default 100) controls the kernel's relative eagerness to reclaim this vs page cache — raising it (e.g. to 200) during metadata-heavy workloads can prevent slab from crowding out useful page cache, at the cost of more directory lookup latency.

---

## Disk I/O Deep Dive: Beyond %util

`%util` near 100% on a spinning disk genuinely means it's saturated (one I/O at a time, effectively). On SSDs/NVMe with internal parallelism, `%util` at 100% can coexist with substantial remaining capacity, because the metric only tracks "device had at least one outstanding request," not how many it could concurrently serve.

The more reliable modern signal is comparing `await` against the device's known baseline latency, and watching queue depth (`aqu-sz`) trend over time relative to throughput:

```bash
iostat -xz 1
# Device  r/s  w/s  rkB/s  wkB/s  r_await  w_await  aqu-sz  %util
# nvme0n1 1200 340  48000  13600     0.42     1.1    0.65    38.2
```

**Reading the result:**

- **Genuine saturation signal** — queue depth consistently above what the device's advertised concurrency supports, combined with rising `await`. This holds regardless of what `%util` says.
- **Cloud block storage caveat** (EBS gp3, Persistent Disk) — the relevant ceiling is often the provisioned IOPS/throughput limit, not the physical device. `%util` and `await` degrade sharply and immediately once that ceiling is hit.

> **Key insight:** from inside the guest OS, hitting a provisioned IOPS ceiling looks identical to a hardware bottleneck — but the fix is a volume resize, not kernel tuning.

---

## Worked Example: Diagnosing a Latency Regression

Scenario: API p99 latency jumped from 40ms to 400ms after a deploy, CPU utilization graphs look flat and unremarkable (60%).

1. **Rule out the obvious**: `dmesg -T` — no OOM kills, no hardware errors. `vmstat 1` — `r` column occasionally spikes to 2x core count during the slow periods, but average CPU `us+sy` is unchanged.
2. **This is the key signal**: flat average utilization with periodic run-queue spikes means the workload became burstier, not heavier on average — consistent with CPU throttling if running under a cgroup CPU quota.
3. Check `cat /sys/fs/cgroup/cpu.stat`:
   ```
   nr_periods 184320
   nr_throttled 41200
   throttled_usec 892341000
   ```
   22% of scheduling periods are being throttled. This is the smoking gun — the container has a CPU limit that bursty request-handling threads are hitting within 100ms scheduling windows, even though *average* usage looks fine over longer windows.
4. **Root cause**: the deploy added a new code path that briefly spawns extra goroutines/threads for request handling, creating short CPU bursts above the quota ceiling within individual 100ms periods, even though the 1-second or 1-minute average stayed under the limit.
5. **Fix options**: raise the CPU limit (if cluster capacity allows), remove the CPU limit entirely and rely on requests + node-level bin-packing, or reduce the burstiness of the new code path (worker pool with a fixed concurrency cap instead of unbounded goroutine spawning).

This case illustrates why a single `top`/CPU-percentage dashboard without `cpu.stat` throttling visibility can completely miss cgroup-induced latency regressions — the symptom (tail latency) and the cause (CPU limit misconfiguration) live in different metrics, and the averaging window of the monitoring tool matters as much as the resource itself.
