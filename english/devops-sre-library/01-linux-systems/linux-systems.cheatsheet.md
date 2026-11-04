# Linux Systems — Cheatsheet

## Process States

| State | Meaning |
|---|---|
| R | Running/runnable |
| S | Interruptible sleep |
| D | Uninterruptible sleep (I/O) — NOT killable with SIGKILL |
| T | Stopped |
| Z | Zombie — exited, not reaped by parent |

---

## Signals

| Signal | # | Catchable | Default action |
|---|---|---|---|
| SIGHUP | 1 | Yes | Terminate / reload convention |
| SIGINT | 2 | Yes | Terminate |
| SIGKILL | 9 | **No** | Terminate, no cleanup |
| SIGSEGV | 11 | Yes | Core dump |
| SIGTERM | 15 | Yes | Terminate (graceful) |
| SIGSTOP | 19/23 | **No** | Stop |
| SIGCONT | 18/25 | Yes | Continue |

---

## Memory Metrics

| Metric | Meaning | Use when |
|---|---|---|
| VSZ | Total virtual space reserved | Rarely useful alone |
| RSS | Physical pages mapped | Quick per-process footprint (double-counts shared) |
| PSS | RSS, shared pages divided proportionally | Accurate aggregate across processes |
| USS | Memory unique to process | "What's freed if I kill this" |

- `free` vs `available`: low **free** is normal (page cache); low **available** is the real signal.
- `vm.swappiness` (0-200, or 0-100 before kernel 5.8): higher = more eager to swap out anon memory for cache.
- `vm.overcommit_memory`: 0=heuristic, 1=always allow, 2=strict accounting.

---

## OOM Kill vs CPU Throttle

| | Memory over limit | CPU over limit |
|---|---|---|
| Action | Hard kill (OOMKilled, exit 137) | Soft throttle, no kill |
| Scope (container) | cgroup OOM killer kills the process | CFS bandwidth throttling |

`oom_score_adj`: -1000 (never kill) to 1000 (kill first).

---

## cgroups v1 vs v2

| | v1 | v2 |
|---|---|---|
| Hierarchy | Multiple, per-controller | Single unified |
| Mount | `/sys/fs/cgroup/<controller>/` | `/sys/fs/cgroup/` |
| PSI support | No | Yes |
| Kubernetes | Deprecated in 1.35; kubelet refuses to start on it by default | GA since 1.25 |

`cpu.max` format: `<quota> <period>` in µs. `"max 100000"` = unlimited.

---

## Namespaces

| Namespace | Isolates |
|---|---|
| PID | Process IDs |
| Network | Interfaces, routes, ports |
| Mount | Mount points |
| UTS | Hostname |
| IPC | SysV IPC, POSIX queues |
| User | UID/GID mapping |
| Cgroup | Cgroup root view |

---

## Filesystems

| FS | Best for |
|---|---|
| ext4 | General-purpose default |
| XFS | Large files, parallel I/O, databases |
| Btrfs/ZFS | COW, snapshots, checksums |
| overlayfs | Container image layers |
| tmpfs | RAM-backed (`/tmp`, `emptyDir: Memory`) |

---

## iostat Key Columns

| Column | Meaning |
|---|---|
| `%util` | % time ≥1 outstanding I/O |
| `await` | Avg ms per request incl. queue |
| `avgqu-sz`/`aqu-sz` | Avg queue depth |

---

## I/O Schedulers

| Scheduler | Best for |
|---|---|
| none | NVMe/SSD, cloud VMs |
| mq-deadline | General default, bounded latency |
| bfq | Desktop/interactive fairness |
| kyber | Low-latency tunable |

---

## systemd Unit Types

| Type | Meaning |
|---|---|
| simple | Main process = ExecStart |
| forking | Parent forks and exits, tracked via PID file |
| oneshot | Runs to completion |
| notify | Waits for `sd_notify()` readiness |

---

## systemd Commands

| Command | Purpose |
|---|---|
| `systemctl status <unit>` | State + recent logs |
| `systemctl daemon-reload` | Reload unit files (required after edits) |
| `systemctl edit <unit>` | Create drop-in override (don't edit vendor files) |
| `journalctl -u <unit> -f` | Follow unit logs |
| `journalctl --vacuum-time=7d` | Prune old logs |

---

## Capabilities

| Capability | Grants |
|---|---|
| CAP_NET_BIND_SERVICE | Bind ports <1024 without full root |
| CAP_SYS_ADMIN | Broad admin catch-all |
| CAP_NET_RAW | Raw sockets |

---

## USE Method Quick Reference

| Resource | Utilization | Saturation | Errors |
|---|---|---|---|
| CPU | `mpstat`/`top` | run queue > core count (`vmstat` r) | — |
| Memory | `free` | swap activity, PSI | OOM in `dmesg` |
| Disk | `iostat %util` | `avgqu-sz`, `await` | `dmesg`, SMART |
| Network | `ethtool` throughput | `ss -s` retransmits | `ip -s link` drops |

---

## Numbers Worth Memorizing

| Item | Value |
|---|---|
| Default `terminationGracePeriodSeconds` (K8s) | 30s |
| `nice` range | -20 (highest priority) to 19 (lowest) |
| cgroup v2 default CFS period | 100ms |
| PSI introduced | Linux 4.20 |
| Time namespace introduced | Linux 5.6 |
| EEVDF scheduler introduced | Linux 6.6 |

---

## Diagnostic Commands Quick Reference

| Command | Purpose |
|---|---|
| `ps aux --sort=-%cpu` | Top CPU processes |
| `vmstat 1` | CPU/mem/IO/swap snapshot |
| `cat /proc/pressure/{cpu,memory,io}` | PSI stall time |
| `ss -tulnp` | Listening sockets + process |
| `conntrack -L \| wc -l` | Active tracked connections |
| `strace -p <pid> -c` | Syscall summary |
| `perf top` | Live CPU profiling |
| `ls /proc/<pid>/fd \| wc -l` | Open FD count vs ulimit |

---

## Common Gotchas (one-liners)

- `D` state processes = I/O wait, not CPU — invisible to CPU-only diagnosis.
- `SIGKILL`/`SIGSTOP` cannot be caught or ignored.
- High load average + low CPU usage = I/O bottleneck (loadavg counts D-state).
- Memory limit exceeded → hard kill; CPU limit exceeded → throttle, no kill.
- overlayfs copy-up: modifying a file in a lower layer copies the *whole file* up first.
- inode exhaustion ≠ disk space exhaustion — check `df -i` separately.
- conntrack table full → silent new-connection drops, no app-visible error.
- Editing unit files directly under `/usr/lib/systemd/system/` gets overwritten on upgrade.
