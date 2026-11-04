# Linux Systems

## Table of Contents
- [Process Model & Lifecycle](#process-model--lifecycle)
- [Signals](#signals)
- [Memory Management](#memory-management)
- [The OOM Killer](#the-oom-killer)
- [CPU Scheduling](#cpu-scheduling)
- [cgroups (v1 vs v2)](#cgroups-v1-vs-v2)
- [Namespaces](#namespaces)
- [Filesystems](#filesystems)
- [Storage & Block Devices](#storage--block-devices)
- [I/O Scheduling](#io-scheduling)
- [systemd](#systemd)
- [Logging (syslog, journald)](#logging-syslog-journald)
- [Users, Permissions & Capabilities](#users-permissions--capabilities)
- [The /proc and /sys Filesystems](#the-proc-and-sys-filesystems)
- [Networking Stack (Kernel-Level)](#networking-stack-kernel-level)
- [Performance Troubleshooting Methodology](#performance-troubleshooting-methodology)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Process Model & Lifecycle

Every running program is a process with a PID, an address space, open file descriptors, and a process state. Processes are created via `fork()` (duplicate the calling process) followed by `exec()` (replace the address space with a new program), or via `clone()` with fine-grained control over what's shared (used by threads and containers). A process tree always traces back to PID 1 (historically `init`, now almost universally `systemd`).

Process states:

| State | Meaning |
|---|---|
| R (Running/Runnable) | On CPU or in the run queue waiting for CPU |
| S (Interruptible Sleep) | Waiting on an event (I/O, timer, signal) — can be woken by a signal |
| D (Uninterruptible Sleep) | Waiting on I/O, cannot be interrupted by signals — usually blocked on a syscall touching hardware/NFS |
| T (Stopped) | Suspended, e.g. by `SIGSTOP` or a debugger |
| Z (Zombie) | Process has exited but its parent hasn't called `wait()` to reap the exit status |

```bash
ps aux --sort=-%cpu | head       # top CPU consumers
ps -eLf                           # show threads (LWPs)
ps --ppid 1                       # children of init
cat /proc/<pid>/status            # state, memory, signal masks
```

**Gotchas:**
- A large number of `D`-state processes usually means a storage or NFS problem, not a CPU problem — they're invisible to CPU-bound diagnosis tools like `top`'s load interpretation unless you know to check state.
- Zombies cost almost nothing (just a PID table entry) but an accumulation signals a parent that never calls `wait()`/`waitpid()` — check the parent, not the zombie.
- Orphaned processes get reparented to PID 1 (or the nearest subreaper); this is normal and not a bug by itself.

---

## Signals

Signals are the kernel's asynchronous notification mechanism to processes. Each signal has a default action (terminate, core dump, stop, continue, ignore) that can be overridden by a handler, except for `SIGKILL` and `SIGSTOP`.

| Signal    | Number       | Default Action | Catchable? | Common Use                                     |
| --------- | ------------ | -------------- | ---------- | ---------------------------------------------- |
| SIGHUP    | 1            | Terminate      | Yes        | Config reload convention; terminal hangup      |
| SIGINT    | 2            | Terminate      | Yes        | Ctrl+C                                         |
| SIGQUIT   | 3            | Core dump      | Yes        | Ctrl+\                                         |
| SIGKILL   | 9            | Terminate      | **No**     | Force kill, bypasses cleanup                   |
| SIGSEGV   | 11           | Core dump      | Yes        | Invalid memory access                          |
| SIGTERM   | 15           | Terminate      | Yes        | Graceful shutdown request (default for `kill`) |
| SIGSTOP   | 19/23        | Stop           | **No**     | Pause process, cannot be caught/ignored        |
| SIGCONT   | 18/25        | Continue       | Yes        | Resume a stopped process                       |
| SIGCHLD   | 17/20        | Ignore         | Yes        | Child state change notification to parent      |
| SIGUSR1/2 | 10/12, 30/31 | Terminate      | Yes        | Application-defined                            |

```bash
kill -TERM <pid>      # graceful shutdown request
kill -9 <pid>         # SIGKILL, force (last resort — no cleanup runs)
kill -HUP <pid>       # often triggers config reload (nginx, etc.)
pkill -f "pattern"    # signal by command-line pattern match
trap 'cleanup' TERM EXIT   # bash: run cleanup on TERM or script exit
```

**Gotchas:**
- `SIGKILL` cannot be caught, which means no cleanup handlers, no flush-to-disk, no graceful connection draining — it's a last resort, not a default.
- In Kubernetes, pod termination sends `SIGTERM` then waits `terminationGracePeriodSeconds` (default 30s) before `SIGKILL`. If your app ignores `SIGTERM` or needs longer to drain, you must either handle it or tune the grace period.
- PID 1 inside a container doesn't get default signal handling the same way a normal init does — if your container's entrypoint is a shell script without a proper init/signal-forwarder (`tini`, `dumb-init`), `SIGTERM` may be ignored entirely, forcing every stop to wait out the full grace period and then hard-kill.

---

## Memory Management

Linux memory is virtual: every process sees a private address space mapped to physical frames via page tables, with the kernel's MMU handling translation. Key concepts:

- **Virtual vs resident memory**: `VSZ` (virtual size) includes everything mapped (code, libraries, memory-mapped files) even if never touched; `RSS` (resident set size) is actual physical memory in use.
- **Page cache**: Linux aggressively caches file contents in otherwise-free RAM. This memory is reclaimable instantly under pressure — "free" memory being low is not itself a problem; what matters is `available` memory (free + reclaimable cache).
- **Overcommit**: by default, Linux allows processes to allocate (`malloc`) more virtual memory than physically exists, betting that not all of it will be touched. Controlled by `vm.overcommit_memory` (0=heuristic, 1=always allow, 2=strict accounting).
- **Swap**: disk-backed overflow for anonymous (non-file-backed) memory pages. `vm.swappiness` (0-200 on kernels 5.8+, 0-100 before) tunes the kernel's preference for swapping vs reclaiming page cache.

```bash
free -h                      # total/used/free/available, swap
cat /proc/meminfo            # full breakdown: Slab, Buffers, Cached, Dirty, etc.
vmstat 1                     # si/so (swap in/out) — nonzero sustained is bad
smem -tk                     # per-process RSS/PSS/USS (accounts for shared pages)
cat /proc/<pid>/smaps_rollup # per-process memory map summary
sysctl vm.swappiness vm.overcommit_memory
```

**Comparison — memory metrics:**

| Metric | What it measures | When to use |
|---|---|---|
| VSZ | Total virtual address space reserved | Rarely useful alone — can be huge and meaningless |
| RSS | Physical pages mapped to this process | Quick per-process footprint, but double-counts shared libs across processes |
| PSS | RSS with shared pages divided proportionally among sharers | Accurate aggregate memory accounting across many processes |
| USS | Memory unique to this process (would be freed if it exited) | Best single number for "what does killing this process free" |

**Gotchas:**
- "Low free memory" is usually not a problem — the kernel uses spare RAM for page cache and will reclaim it instantly for application use. Panic only if `available` is low, not `free`.
- `vm.swappiness` of 60 (the historical default) can cause the kernel to swap out idle application memory to grow page cache, causing latency spikes when that memory is touched again — on latency-sensitive servers this is often tuned down to 1-10.
- Memory-mapped files (`mmap`) count toward RSS but are shared/reclaimable, which can make a process look like it's using far more "real" memory than it would cost to kill it.

---

## The OOM Killer

When the kernel cannot satisfy a memory allocation and reclaim/swap can't free enough, the OOM killer selects a process to kill based on an `oom_score` (memory footprint — RSS, swap, page tables — adjusted by `oom_score_adj`; niceness plays no part), favoring large memory consumers. Kernel threads and the global PID 1 are never candidates.

```bash
cat /proc/<pid>/oom_score        # current OOM badness score
cat /proc/<pid>/oom_score_adj    # -1000 to 1000, -1000 = never kill, 1000 = kill first
dmesg | grep -i "killed process" # OOM kill history
journalctl -k | grep -i oom      # kernel log, OOM events
```

**Comparison — OOM kill vs cgroup memory limit kill (cgroup v2):**

| | System-wide OOM killer | cgroup memory.max exceeded |
|---|---|---|
| Trigger | Entire host out of memory | A specific cgroup (e.g. one container) exceeds its limit |
| Scope of kill | Picks "worst" process system-wide | Kills a process within that cgroup only |
| Relevant in containers | Rare if limits are set correctly | **This is what actually kills your pod in Kubernetes** |

**Gotchas:**
- In Kubernetes, when a container exceeds its memory limit, it's the **cgroup OOM killer**, not the node-level OOM killer, that terminates it — the pod shows `OOMKilled` (exit code 137) regardless of whether the whole node was under memory pressure.
- CPU overuse never gets a process killed — it gets throttled (via CFS bandwidth control / cgroup CPU quota). Confusing "why was my pod killed instead of throttled" usually traces back to not distinguishing the memory subsystem (hard kill on limit) from CPU (soft throttle on limit) — they behave fundamentally differently under pressure.
- `oom_score_adj` set too aggressively negative on a process (common with misconfigured database workloads trying to "protect" themselves) pushes the OOM killer onto other, possibly essential, processes; if nothing is eligible, the kernel panics ("Out of memory and no killable processes").

---

## CPU Scheduling

| Scheduler / class | Mechanism | What it's for |
|---|---|---|
| **CFS** (Completely Fair Scheduler) | Virtual runtime (`vruntime`) per task — tasks with less accumulated vruntime get scheduled first | Default for normal tasks; approximates equal CPU share over time |
| **EEVDF** (Earliest Eligible Virtual Deadline First) | CFS's successor, Linux 6.6+ | Improves latency for interactive/short tasks |
| **`SCHED_FIFO` / `SCHED_RR`** | Real-time classes; preempt CFS-scheduled tasks entirely | Latency-critical tasks |

```bash
nice -n 10 <command>          # launch with lower priority (higher nice = lower priority, range -20 to 19)
renice -n -5 -p <pid>         # change priority of running process (requires privilege to go negative)
chrt -f 50 <command>          # run under SCHED_FIFO real-time policy, priority 50
taskset -c 0,1 <command>      # pin process to CPUs 0 and 1
mpstat -P ALL 1               # per-CPU utilization
```

**Gotchas:**
- CPU throttling under cgroup CPU quota (common in Kubernetes with CPU limits set) happens even when average utilization looks low — bursty workloads can exhaust their quota within a scheduling period (default 100ms) and get throttled for the remainder, producing latency spikes invisible in average-CPU graphs. Check `container_cpu_cfs_throttled_periods_total` / `nr_throttled` in cgroup stats.
- Setting a CPU **limit** without a request (or setting limit = request) on latency-sensitive workloads is a common cause of throttling-induced tail latency — removing the CPU limit (keeping only a request) is a common production fix at the cost of noisy-neighbor risk.

---

## cgroups (v1 vs v2)

Control groups let the kernel limit, account for, and isolate resource usage (CPU, memory, I/O, PIDs) for a group of processes. This is the primitive underneath every container runtime's resource limits.

| | cgroup v1 | cgroup v2 |
|---|---|---|
| Hierarchy | Multiple independent hierarchies, one per controller (cpu, memory, etc.) | Single unified hierarchy for all controllers |
| Mount | Separate mounts per controller under `/sys/fs/cgroup/<controller>/` | Single mount at `/sys/fs/cgroup/` |
| Memory pressure feedback | Limited (`memory.pressure_level`, clunky) | Native PSI (Pressure Stall Information) integration |
| Current status | Legacy; deprecated in Kubernetes 1.35, where the kubelet refuses to start on it by default (`failCgroupV1`) | Default on all modern distros (systemd-managed); GA in Kubernetes since 1.25 |

```bash
cat /sys/fs/cgroup/memory.max            # cgroup v2: memory limit for current cgroup
cat /sys/fs/cgroup/memory.current        # current usage
cat /sys/fs/cgroup/cpu.max               # "<quota> <period>", e.g. "50000 100000" = 0.5 CPU
cat /sys/fs/cgroup/cpu.stat              # nr_periods, nr_throttled, throttled_usec
systemd-cgls                             # view cgroup tree
```

**Gotchas:**
- Mixing cgroup v1 and v2 controllers (hybrid mode) is a common source of confusing container resource-limit behavior on older Kubernetes nodes — verify with `mount | grep cgroup` which mode is active before debugging limit enforcement.
- `cpu.max` of `"max 100000"` means unlimited CPU for that cgroup (no throttling) — easy to misread as a literal limit value.

---

## Namespaces

Namespaces partition kernel resources so a process sees an isolated view of the system — this is the other half of what makes a "container" (cgroups limit resource *quantity*, namespaces limit resource *visibility*).

| Namespace | Isolates |
|---|---|
| PID | Process IDs — PID 1 inside the namespace is a different PID outside |
| Network | Network interfaces, routing tables, ports, iptables rules |
| Mount | Filesystem mount points |
| UTS | Hostname and NIS domain name |
| IPC | System V IPC, POSIX message queues |
| User | UID/GID mappings — allows root-inside-namespace to map to unprivileged-outside |
| Cgroup | Cgroup root directory view |
| Time (Linux 5.6+) | Boot time and monotonic clocks |

```bash
lsns                            # list namespaces on the system
ls -la /proc/<pid>/ns/          # namespaces a process belongs to (as symlinks)
unshare --pid --net --mount --fork bash   # create new namespaces and exec a shell into them
nsenter -t <pid> -n -p bash     # enter another process's network+PID namespace
```

**Gotchas:**
- User namespaces being disabled or unmapped is a common reason "rootless" containers fail to start or fail to bind privileged ports — check `/proc/sys/user/max_user_namespaces` and kernel/distro support.
- Containers sharing the host's PID namespace (`hostPID: true` in Kubernetes) can see and signal host processes — a deliberate but security-relevant choice, not a default.

---

## Filesystems

| Filesystem | Characteristics | Typical use |
|---|---|---|
| ext4 | Journaling, mature, good general-purpose default | Root filesystem, general workloads |
| XFS | Excellent parallel I/O and large-file performance, journals metadata only | Large files, databases, high-throughput storage |
| Btrfs | Copy-on-write, native snapshots, checksums, built-in RAID-like features | Snapshot-heavy workflows, desktop use |
| ZFS | COW, checksums, snapshots, pooled storage, very mature data integrity | Storage servers, NAS, data integrity-critical workloads (not in-tree, licensing) |
| overlayfs | Union filesystem layering a read-only lower dir with a writable upper dir | Container image layers (Docker/containerd default) |
| tmpfs | RAM-backed, volatile | `/tmp`, `/run`, Kubernetes `emptyDir: {medium: Memory}` |

```bash
df -hT                      # disk usage with filesystem type
mount | column -t           # all mounted filesystems
findmnt --poll               # watch mount events
tune2fs -l /dev/sda1         # ext4 filesystem metadata/tunables
xfs_info /mountpoint         # XFS filesystem details
```

**Gotchas:**
- Journaling protects filesystem *metadata* consistency, not application data consistency — an ext4 journal replay after a crash guarantees the filesystem structure is intact, not that your database's last transaction was durably written (that's the application's/database's own WAL responsibility).
- overlayfs has copy-up semantics: modifying a file that exists only in a lower (read-only) layer copies the entire file to the upper layer first — large files modified even slightly in a container can cause unexpected disk/time cost.
- inode exhaustion (`df -i`) is a distinct failure mode from disk space exhaustion — a filesystem can report plenty of free bytes while `ENOSPC` errors occur because all inodes are consumed (common with huge numbers of small files, e.g. mail spools, cache directories).

---

## Storage & Block Devices

```bash
lsblk -f                      # block devices, filesystem, mount point, UUID
iostat -xz 1                  # per-device I/O stats: %util, await, r/s, w/s, queue depth
blkid                         # UUID/label per block device
nvme list                     # NVMe device inventory
smartctl -a /dev/sda          # SMART health/wear data
```

**Key `iostat` columns:**

| Column | Meaning |
|---|---|
| `%util` | Percentage of time the device had at least one outstanding I/O — near 100% indicates saturation (not necessarily 100% "busy" in a useful sense for SSDs/NVMe which can queue many ops) |
| `await` | Average time (ms) for I/O requests to be served, including queue time |
| `r_await` / `w_await` | Same, split by read/write — useful to isolate write-heavy latency (e.g. fsync-heavy DB workloads) |
| `avgqu-sz` / `aqu-sz` | Average queue depth — sustained high values indicate the device can't keep up with request rate |

**Gotchas:**
- On cloud block storage (EBS, Persistent Disk), `%util` near 100% doesn't necessarily mean the underlying physical storage is saturated — it may mean you've hit a provisioned IOPS/throughput ceiling, which requires resizing/reprovisioning rather than kernel-level tuning.
- `await` spikes without `%util` spikes can indicate a noisy-neighbor problem on shared multi-tenant storage, not a local kernel issue.

---

## I/O Scheduling

Linux I/O schedulers decide the order block I/O requests are dispatched to the device.

| Scheduler | Best for |
|---|---|
| `none` (noop) | NVMe/SSD with internal queuing — let the device handle reordering itself |
| `mq-deadline` | Mixed workloads, bounds max latency per request, good general default for SSD/HDD |
| `bfq` | Desktop/interactive workloads prioritizing fairness and responsiveness over raw throughput |
| `kyber` | Low-latency workloads, tunable target latency |

```bash
cat /sys/block/sda/queue/scheduler       # shows available schedulers, current in brackets
echo mq-deadline > /sys/block/sda/queue/scheduler   # change scheduler (runtime, non-persistent)
```

**Gotcha:** on cloud VMs with virtualized/NVMe-backed storage, `none` is almost always correct — the hypervisor/device already does the reordering, and an extra in-kernel scheduling layer adds latency without benefit.

---

## systemd

systemd is the init system and service manager on virtually all modern Linux distributions. Units (services, sockets, timers, mounts, targets) are declarative configuration files; systemd manages dependency ordering, parallelized startup, and supervision (automatic restart, resource limits via cgroups).

```bash
systemctl status <unit>              # current state, recent logs, cgroup
systemctl start/stop/restart <unit>
systemctl enable --now <unit>        # enable at boot AND start now
systemctl daemon-reload              # reload unit files after editing
systemctl list-units --failed        # show failed units
systemctl cat <unit>                 # show the effective unit file (including overrides)
systemctl edit <unit>                # create a drop-in override without touching the vendor file
journalctl -u <unit> -f              # follow logs for a unit
journalctl -u <unit> --since "1 hour ago"
```

Minimal service unit:

```ini
[Unit]
Description=My service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/myservice
Restart=on-failure
RestartSec=5
User=myservice
LimitNOFILE=65536
MemoryMax=512M

[Install]
WantedBy=multi-user.target
```

**Comparison — `Type=` values:**

| Type | Meaning |
|---|---|
| `simple` | Main process is the one in `ExecStart`; systemd considers it started immediately |
| `forking` | Process forks and the parent exits; systemd tracks the child via PID file |
| `oneshot` | Process runs to completion then exits; useful for setup scripts |
| `notify` | Process signals readiness via `sd_notify()`; systemd waits for this before considering it started |

**Gotchas:**
- `Restart=on-failure` combined with no `RestartSec` and a crash-looping binary can hammer the system with rapid restart attempts — always pair with `RestartSec` and consider `StartLimitBurst`/`StartLimitIntervalSec` to stop retrying after N failures in a window.
- Editing a unit file directly under `/usr/lib/systemd/system/` gets silently overwritten on package upgrade — always use `systemctl edit` (drop-in under `/etc/systemd/system/<unit>.d/override.conf`) for customizations.
- Forgetting `systemctl daemon-reload` after editing a unit file means systemd keeps using the old in-memory definition — a very common "why didn't my change take effect" issue.

---

## Logging (syslog, journald)

`journald` is systemd's structured, binary logging daemon; traditional `syslog` (rsyslog/syslog-ng) is text-based and often still used for log shipping or compliance retention requirements. Many systems run both, with journald forwarding to syslog.

```bash
journalctl -b                     # logs since last boot
journalctl -b -1                  # logs from previous boot
journalctl -p err                 # only error-priority and above
journalctl --disk-usage           # how much disk journald is using
journalctl --vacuum-time=7d       # prune logs older than 7 days
journalctl -o json-pretty         # structured output, useful for parsing
```

**Gotchas:**
- journald with `Storage=auto` persists logs only if `/var/log/journal/` exists; otherwise they stay in `/run/log/journal` and are cleared on reboot. `Storage=persistent` creates the directory. The default is chosen at build time: `auto` on many distributions, `persistent` in recent upstream systemd, so check yours. A common reason logs "disappear" after a reboot during an incident.
- Unbounded journal growth can fill `/var/log` or `/run` — `SystemMaxUse=` caps this; worth checking proactively, not just reactively during a disk-full incident.

---

## Users, Permissions & Capabilities

Standard Unix permissions (owner/group/other × read/write/execute) are supplemented by:

- **setuid/setgid bits**: a binary runs with the privilege of its owner/group rather than the invoking user (classic example: `passwd`).
- **sticky bit**: on a directory, only the file owner (or root) can delete/rename files within it, even if others have write permission (e.g. `/tmp`).
- **POSIX capabilities**: splitting root's monolithic privilege into discrete units (`CAP_NET_BIND_SERVICE` to bind ports <1024, `CAP_SYS_ADMIN` as a broad catch-all, `CAP_NET_RAW` for raw sockets). This is what lets a container run as non-root but still bind port 80, or what Kubernetes' `securityContext.capabilities` controls.

```bash
chmod u+s /path/to/binary        # set setuid
getcap /usr/bin/ping              # view capabilities on a binary
setcap cap_net_bind_service=+ep /path/to/binary   # grant a capability without full root
capsh --print                     # show current shell's capability set
```

**Gotchas:**
- Capabilities are per-binary or per-process, not inherited the way you might assume — granting a capability to a binary doesn't propagate to everything it `exec`s unless specifically designed to (ambient capabilities, ~Linux 4.3+).
- Running a container as non-root doesn't automatically mean it has no dangerous capabilities — default container capability sets (e.g. Docker's default ~14 capabilities) include things like `CAP_NET_RAW`; hardened configs explicitly `drop: [ALL]` and add back only what's needed.

---

## The /proc and /sys Filesystems

`/proc` is a virtual filesystem exposing kernel and per-process state; `/sys` exposes the kernel's device/driver model (sysfs), largely superseding ad-hoc `/proc` tunables for new subsystems.

```bash
cat /proc/cpuinfo                 # CPU details
cat /proc/loadavg                 # 1/5/15 min load averages + running/total processes
cat /proc/<pid>/limits            # effective ulimits for a process
cat /proc/<pid>/cmdline | tr '\0' ' '   # full command line (null-separated)
ls -l /proc/<pid>/fd/             # open file descriptors (symlinks to actual targets)
cat /proc/net/tcp                 # raw TCP socket table (hex-encoded)
sysctl -a                         # dump all kernel tunables (same data mostly under /proc/sys)
```

**Gotcha:** `/proc/loadavg`'s "load" includes processes in uninterruptible sleep (`D` state, e.g. blocked on disk I/O), not just CPU-runnable processes — a high load average with low CPU utilization is a strong signal of an I/O bottleneck, not a CPU one. This is one of the most common load-average misreadings in practice.

---

## Networking Stack (Kernel-Level)

(Deep protocol coverage lives in `02-networking`; this section covers the Linux-specific kernel mechanics.)

- **netfilter**: the kernel hook framework for packet filtering/NAT; `iptables`/`nftables` are userspace tools that program netfilter rule tables.
- **conntrack**: tracks connection state (for stateful firewalling/NAT) — every NATed or stateful-filtered connection has an entry; table exhaustion silently drops new connections.
- **Socket buffers**: `net.core.rmem_max`/`wmem_max` and per-protocol tuning (`net.ipv4.tcp_rmem`) control how much kernel memory buffers inbound/outbound data — undersized buffers cap achievable throughput on high-bandwidth-delay-product links.

```bash
conntrack -L | wc -l                          # current tracked connections
sysctl net.netfilter.nf_conntrack_max         # conntrack table size limit
ss -s                                          # socket summary statistics
ss -tulnp                                      # listening sockets with process info
ip route show table all
ethtool -S eth0 | grep -i drop                # NIC-level drop counters
```

**Gotcha:** conntrack table exhaustion (`nf_conntrack: table full, dropping packet` in `dmesg`) is a classic silent failure on high-connection-churn hosts (NAT gateways, busy load balancers) — new connections fail to establish with no application-visible error beyond timeouts, and the fix is raising `nf_conntrack_max` and/or reducing connection churn (keep-alives, connection pooling).

---

## Performance Troubleshooting Methodology

The USE Method (Utilization, Saturation, Errors) applied per resource (CPU, memory, disk, network) gives a structured first pass:

| Resource | Utilization | Saturation | Errors |
|---|---|---|---|
| CPU | `mpstat`, `top` | run queue length (`vmstat` `r` column > core count) | — |
| Memory | `free`, `/proc/meminfo` | swap in/out activity, PSI `memory` pressure | OOM kills in `dmesg` |
| Disk | `iostat %util` | `avgqu-sz`, `await` growth | `dmesg` I/O errors, SMART errors |
| Network | `ethtool`, interface throughput | `ss -s` retransmits, queue drops | `ifconfig`/`ip -s link` error/drop counters |

```bash
uptime                       # quick load average glance
vmstat 1 5                    # CPU/memory/IO/swap in one view, 5 samples
dstat                         # combined real-time resource view (if installed)
cat /proc/pressure/cpu        # PSI: time spent stalled on CPU contention
cat /proc/pressure/memory     # PSI: time spent stalled on memory contention
cat /proc/pressure/io         # PSI: time spent stalled on I/O contention
perf top                      # live CPU profiling by function
strace -p <pid> -c            # syscall summary for a running process
```

PSI (Pressure Stall Information, Linux 4.20+) gives a direct answer to "how much time are tasks stalled waiting for this resource" — far more actionable than utilization percentages alone, since 100% CPU utilization with no stalled tasks waiting is fine, while 60% utilization with high `some avg10` in PSI indicates real contention.

**Diagnostic order for "server is slow":**
1. `uptime` / PSI — is anything actually stalled, and on what resource?
2. `vmstat 1` — eyeball CPU (us/sy/id), memory (swap), and run queue (`r`) together.
3. Drill into the specific resource flagged: `mpstat -P ALL` for CPU imbalance, `iostat -xz` for disk, `ss -s` + `sar -n DEV` for network.
4. Per-process attribution: `pidstat`, `perf top`, `strace -c` once the resource is identified.

---

## Common Production Failure Patterns

- **Disk full silently breaks logging, then everything else**: many services fail ungracefully when they can't write logs/temp files; monitor disk usage *and* inode usage, not just one.
- **Clock skew breaks TLS and time-based logic**: certificate validation, token expiry and log correlation depend on correct time. Raft (etcd) safety does not depend on synchronized clocks (timing problems cost availability), but always run NTP/chrony and alert on drift, not just on "NTP daemon running."
- **File descriptor exhaustion**: hits as `EMFILE`/`ENFILE` errors, often from connection leaks or a too-low `ulimit -n`; check `/proc/<pid>/limits` and `ls /proc/<pid>/fd | wc -l` against the limit.
- **Thundering herd on restart**: many processes/containers starting simultaneously after a node reboot or mass redeploy can spike CPU/network/connection-pool load far beyond steady-state — stagger restarts (`maxUnavailable`/`maxSurge` in Kubernetes, systemd `RestartRandomizedDelaySec=`, 262+, or backoff with `RestartSteps=`/`RestartMaxDelaySec=`, 254+).
- **Uninterruptible (D-state) hangs on network filesystems**: an NFS/CIFS mount becoming unreachable can leave processes permanently in `D` state, un-killable even with `SIGKILL`, until the mount responds or is force-unmounted — a known operational trap with network-backed storage.
