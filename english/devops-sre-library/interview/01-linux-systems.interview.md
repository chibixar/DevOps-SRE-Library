# Interview: Linux Systems

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`linux-systems.md`](../01-linux-systems/linux-systems.md)

---

## Warm-up

> [!question]- 1. What is a zombie process, and how do you get rid of it?
> A zombie is a process that has exited but whose parent has not yet collected its exit status with `wait()` or `waitpid()`. All its memory and file descriptors are gone; only the PID table entry remains.
>
> You cannot kill it, because it is already dead. The problem is in the parent:
>
> - Check that the parent handles `SIGCHLD` and reaps its children.
> - If the parent is broken, restart it. When it exits, the zombie is reparented to PID 1 (or the nearest subreaper), which reaps it.
>
> ```bash
> ps -eo pid,ppid,state,cmd | awk '$3=="Z"'
> ```
>
> A few short-lived zombies are normal. A growing number matters because each one holds a PID, and PID limits (`kernel.pid_max`, the cgroup `pids.max`) can be exhausted, after which `fork()` fails. In containers this happens when PID 1 is an application that never reaps adopted children.
>
> **Follow-up:** *Is an orphan the same as a zombie?* — No. An orphan is still running and its parent has died. It is reparented, which is normal.

> [!question]- 2. What is the difference between `SIGTERM` and `SIGKILL`?
> `SIGTERM` (15) is a polite request to stop. `SIGKILL` (9) is the kernel removing the process.
>
> - `SIGTERM` can be caught, blocked or ignored. A well-written service handles it: stops accepting work, drains connections, flushes data and exits.
> - `SIGKILL` cannot be caught, blocked or ignored. No cleanup runs, so you can get half-written files, stale lock files and dropped requests.
>
> `kill <pid>` sends `SIGTERM` by default. Use `SIGKILL` only after the process has had a reasonable time to exit. Orchestrators do exactly this: Kubernetes sends `SIGTERM`, waits `terminationGracePeriodSeconds` (30 s by default), then sends `SIGKILL`.
>
> ```bash
> kill -TERM 1234
> trap 'cleanup' TERM EXIT   # bash
> ```
>
> **Follow-up:** *Which other signal cannot be caught?* — `SIGSTOP`, which pauses the process until `SIGCONT`.

> [!question]- 3. `free` shows almost no free memory. Is that a problem?
> Usually not. Linux uses spare RAM as page cache for file data and reclaims it when applications need memory. Idle RAM would be wasted.
>
> The number to look at is `available`: the kernel's estimate of how much memory new allocations can get without swapping. It includes free memory plus reclaimable cache and slab.
>
> ```bash
> free -h
> grep -E 'MemFree|MemAvailable|SReclaimable|SUnreclaim' /proc/meminfo
> vmstat 1                      # si/so columns
> cat /proc/pressure/memory
> ```
>
> Real memory trouble looks like: low `available`, sustained swap-in and swap-out, rising memory PSI, or OOM kills.
>
> Gotcha: monitoring that alerts on `MemFree` produces constant false alarms. Alert on `MemAvailable` or on pressure.
>
> **Follow-up:** *Is all cache reclaimable?* — No. Dirty pages must be written back first, and `tmpfs` or shared memory counts as cache but cannot simply be dropped.

> [!question]- 4. How is a new process created in Linux?
> The classic pattern is `fork()` followed by `exec()`.
>
> - `fork()` creates a child that is a copy of the parent. Memory is not copied immediately: pages are shared copy-on-write and duplicated only when one side writes.
> - `exec()` replaces the program in the current process with a new one. The PID stays the same, and open file descriptors stay open unless marked close-on-exec.
>
> Underneath, `clone()` lets the caller choose what is shared. Threads share the address space and file table. Containers are started by passing flags that create new namespaces.
>
> The gap between `fork()` and `exec()` is useful: a shell uses it to set up redirections and pipes before running the program.
>
> Gotcha: forking a process with a very large heap can fail under strict overcommit, and even with copy-on-write the page tables must be copied, which causes a pause. This is why some runtimes use `posix_spawn` or `vfork`.
>
> **Follow-up:** *Where does the process tree start?* — At PID 1, today almost always `systemd`.

> [!question]- 5. What process states do you know?
> The ones you see in `ps`:
>
> | State | Meaning |
> |---|---|
> | `R` | Running, or runnable and waiting for a CPU |
> | `S` | Interruptible sleep: waiting for an event, wakes on a signal |
> | `D` | Uninterruptible sleep: inside a kernel operation, usually I/O |
> | `T` | Stopped by `SIGSTOP`, job control or a debugger |
> | `Z` | Zombie: exited but not reaped |
>
> Most processes on a healthy system are in `S`. A few `D` states that come and go are normal. Many processes that stay in `D` point to a storage or NFS problem, not a CPU problem.
>
> ```bash
> ps -eo state,pid,ppid,wchan:32,cmd
> cat /proc/<pid>/status
> ```
>
> **Follow-up:** *What is `wchan`?* — The kernel function the task is sleeping in. It is a quick hint about what it is waiting for.

> [!question]- 6. What is the difference between VSZ, RSS, PSS and USS?
> They answer different questions about how much memory a process uses.
>
> | Metric | Meaning |
> |---|---|
> | VSZ | All mapped virtual address space, touched or not |
> | RSS | Physical pages currently mapped, shared pages counted in full |
> | PSS | RSS with each shared page divided between the processes sharing it |
> | USS | Pages private to this process |
>
> VSZ is often huge and tells you little. RSS is a quick per-process view, but if you sum it across 50 worker processes you count shared libraries and shared memory 50 times. PSS can be summed honestly. USS is roughly what you would get back by killing the process.
>
> ```bash
> cat /proc/<pid>/smaps_rollup
> smem -tk
> ```
>
> Gotcha: a container's memory usage is not the sum of RSS. The cgroup also charges page cache and kernel memory, so `memory.current` can be much higher.
>
> **Follow-up:** *What do you watch against a container limit?* — The working set (usage minus inactive file cache), plus `memory.stat` to see what it consists of.

> [!question]- 7. What is an inode? How do hard links and symlinks differ?
> An inode holds a file's metadata: type, permissions, owner, size, timestamps, link count and pointers to the data blocks. It does not hold the file name. Names live in directory entries that map a name to an inode number.
>
> - A **hard link** is another directory entry pointing to the same inode. Both names are equal. It cannot cross filesystems, and normally cannot point to a directory.
> - A **symlink** is a separate file whose content is a path. It can cross filesystems and can dangle if the target is removed.
>
> ```bash
> ls -li file
> ln file hardlink
> ln -s file symlink
> stat file
> ```
>
> `rm` removes a name and decrements the link count. The data is freed only when the count is zero and no process still has the file open.
>
> **Follow-up:** *Why is `mv` within one filesystem instant?* — It only changes directory entries. Across filesystems it has to copy the data.

> [!question]- 8. What are setuid, setgid and the sticky bit?
> They are special permission bits on top of the usual read, write and execute.
>
> - **setuid** on a binary: it runs with the effective UID of the file owner. `passwd` uses it to update `/etc/shadow`.
> - **setgid** on a binary does the same for the group. On a directory, new files inherit the directory's group, which is handy for shared folders.
> - **Sticky bit** on a directory: only the file's owner, the directory's owner or root can delete or rename a file in it. `/tmp` has it.
>
> ```bash
> chmod u+s /path/binary
> chmod g+s /srv/shared
> chmod +t /srv/scratch
> find / -xdev -perm -4000 -type f    # audit setuid binaries
> ```
>
> Security note: setuid-root binaries are a classic privilege escalation path. Keep the list short, mount untrusted filesystems with `nosuid`, and prefer capabilities where possible. Linux ignores setuid on scripts.
>
> **Follow-up:** *What stops setuid inside a hardened container?* — `no_new_privs` (`allowPrivilegeEscalation: false` in Kubernetes).

## Core

> [!question]- 9. Load average is 40 on an 8-core host, but CPU is 10% busy. Why?
> Linux load average counts tasks in uninterruptible sleep (`D` state) as well as runnable ones. So load is demand on the system, not just CPU demand. Here the tasks are most likely stuck on disk or network storage.
>
> ```bash
> ps -eo state,pid,wchan:32,cmd | awk '$1=="D"'
> vmstat 1                  # column b = blocked, wa = I/O wait
> iostat -xz 1              # await, queue size per device
> cat /proc/pressure/io
> dmesg -T | tail -50       # I/O errors, "task blocked for more than 120 seconds"
> ```
>
> Reading the results:
>
> - High `await` on a local device: saturated or failing disk, or a cloud volume at its IOPS limit.
> - `wchan` showing NFS or RPC functions: a hung or slow network mount. Local `iostat` may look completely idle.
> - Lock-related functions: kernel contention, not necessarily I/O.
>
> Gotcha: low `%iowait` does not rule out I/O. It is only idle time with I/O outstanding and is unreliable on multi-core hosts.
>
> **Follow-up:** *What tells you more than load average?* — PSI, which reports the share of time tasks were stalled per resource.

> [!question]- 10. `df -h` shows free space, but writes fail with "No space left on device". What do you check?
> `ENOSPC` does not only mean that data blocks ran out.
>
> - **Inodes:** `df -i`. Millions of small files (sessions, mail spool, cache) can use them all. On ext4 the count is fixed at `mkfs` time.
> - **Right filesystem:** `findmnt -T <path>` to see where the application really writes.
> - **Reserved blocks:** ext4 keeps about 5% for root by default.
> - **Quotas:** user, group or project quotas.
> - **Other limits:** inotify watch limits also return `ENOSPC`, which confuses people.
>
> ```bash
> df -h /var/lib/app; df -i /var/lib/app
> find /var -xdev -printf '%h\n' | sort | uniq -c | sort -rn | head
> tune2fs -l /dev/sda1 | grep -i 'reserved\|inode'
> ```
>
> Fix for inode exhaustion: delete or consolidate files. To get more inodes on ext4 you must recreate the filesystem (`mkfs.ext4 -i` or `-N`). XFS allocates inodes dynamically up to a configurable percentage.
>
> Prevention: alert on inode usage as well as bytes.
>
> **Follow-up:** *And the reverse: `df` full but `du` shows little?* — Deleted files still held open, or files hidden under a mount point.

> [!question]- 11. What is the difference between cgroups and namespaces?
> - **cgroups** limit and account for what a group of processes can *use*: CPU, memory, I/O, number of PIDs.
> - **Namespaces** limit what a process can *see*: process IDs, network stack, mounts, hostname, IPC, user IDs.
>
> A container is not a kernel object. It is ordinary processes with namespaces for isolation, cgroups for limits, a layered root filesystem, and usually reduced capabilities, a seccomp filter and an LSM profile.
>
> ```bash
> lsns
> ls -l /proc/<pid>/ns/
> cat /proc/<pid>/cgroup
> systemd-cgls
> ```
>
> Because all containers share the host kernel, isolation is weaker than a VM: a kernel vulnerability affects everything on the node. If you need a stronger boundary, use a VM-based or sandboxed runtime.
>
> Gotcha: namespaces do not limit resources. A container without cgroup limits can starve its neighbours.
>
> **Follow-up:** *Can you have one without the other?* — Yes. `systemd` puts ordinary services into cgroups without namespaces, and `unshare` creates namespaces without limits.

> [!question]- 12. A pod was `OOMKilled`, but the node had plenty of free memory. How?
> The container hit its own cgroup limit (`memory.max`). When the kernel cannot reclaim enough inside that cgroup, the cgroup OOM killer kills a process there, whatever the node has free.
>
> Confirm it:
>
> ```bash
> kubectl describe pod <pod>              # Last State: OOMKilled, exit code 137
> dmesg -T | grep -i -A5 'oom'            # on the node
> cat /sys/fs/cgroup/memory.events        # oom, oom_kill counters
> ```
>
> Exit code 137 only means `SIGKILL`, so check the reason: a failed liveness probe or an expired grace period also ends in 137.
>
> Typical causes: a real leak, a runtime heap sized without regard to the limit (JVM, Node), memory outside the heap, files written to a memory-backed `emptyDir`, or a burst under load.
>
> Fix: find what grows (`memory.stat` splits anon, file, shmem, slab), then size the runtime and the limit with headroom.
>
> **Follow-up:** *What happens when CPU goes over the limit?* — No kill. The processes are throttled.

> [!question]- 13. How does the OOM killer choose its victim?
> It computes a badness score for each process, mainly from how much memory it uses (resident memory, swap and page tables) relative to what is available, then shifted by `oom_score_adj`. The highest score is killed.
>
> - `oom_score_adj` ranges from -1000 (never kill) to 1000 (kill first).
> - Kernel threads and the global PID 1 are not candidates.
> - Niceness and runtime are not part of the modern heuristic.
>
> ```bash
> cat /proc/<pid>/oom_score /proc/<pid>/oom_score_adj
> journalctl -k | grep -i 'killed process'
> ```
>
> The biggest process is often the victim even if something else caused the shortage: the database dies because a batch job leaked.
>
> Gotcha: protecting too much with -1000 is dangerous. The killer then takes less important but necessary processes, and if nothing is eligible the kernel panics.
>
> Userspace tools such as `systemd-oomd` act earlier, using PSI, before the system thrashes.
>
> **Follow-up:** *How does Kubernetes influence this?* — It sets `oom_score_adj` by QoS class: Guaranteed pods are the most protected, BestEffort the first to go.

> [!question]- 14. Explain overcommit, swap and `swappiness`.
> **Overcommit:** `malloc` reserves virtual memory; physical pages are assigned only on first touch. The kernel can therefore promise more than it has.
>
> | `vm.overcommit_memory` | Behaviour |
> |---|---|
> | `0` | Heuristic (default): refuses only obviously excessive requests |
> | `1` | Always allow |
> | `2` | Strict: commit limited to swap plus a ratio of RAM; `malloc` can fail |
>
> **Swap** is disk backing for anonymous pages, those with no file behind them. File pages can be dropped and re-read; anonymous pages can only be swapped.
>
> **`vm.swappiness`** sets the relative preference for reclaiming anonymous memory versus page cache. The default is 60. The range is 0-200 on kernels 5.8 and later. It is not a percentage threshold of memory use.
>
> Latency-sensitive servers often set 1-10 so idle application pages are not pushed out and then faulted back slowly.
>
> Some swap is useful for cold pages. Sustained `si`/`so` in `vmstat` is the problem sign.
>
> **Follow-up:** *Does `swappiness=0` disable swap?* — No. The kernel can still swap under severe pressure.

> [!question]- 15. How does the Linux CPU scheduler share the CPU? What do `nice` and real-time classes do?
> Normal tasks go to the fair scheduler. CFS tracks `vruntime`, the weighted CPU time each task has received, and runs the task that is furthest behind. Since Linux 6.6, EEVDF replaces that selection logic: it picks among eligible tasks by earliest virtual deadline, which gives better latency control.
>
> - **`nice`** (-20 to 19) changes the weight. Lower value, larger share. It matters only when CPUs are contended.
> - **`SCHED_FIFO` and `SCHED_RR`** are real-time classes. They preempt all normal tasks. FIFO runs until it blocks, yields or is preempted by higher priority; RR adds a time slice.
>
> ```bash
> nice -n 10 ./batch.sh
> renice -n -5 -p <pid>      # negative needs privilege
> chrt -f 50 ./realtime-app
> taskset -c 0,1 ./app
> ```
>
> Gotcha: a busy-looping real-time task can starve a CPU. The kernel reserves a little time for normal tasks by default, but do not rely on that.
>
> **Follow-up:** *Does `nice` help against a cgroup CPU quota?* — No. Weights divide CPU within contention; a quota is a hard ceiling.

> [!question]- 16. What changed from cgroup v1 to cgroup v2?
> v1 has a separate hierarchy for each controller, so one process can sit in different places in the CPU tree and the memory tree. v2 has a single unified hierarchy for all controllers.
>
> | | v1 | v2 |
> |---|---|---|
> | Mount | `/sys/fs/cgroup/<controller>/` | `/sys/fs/cgroup/` |
> | Memory limit | `memory.limit_in_bytes` | `memory.max`, plus `memory.high` |
> | CPU quota | `cpu.cfs_quota_us` | `cpu.max` |
> | PSI per cgroup | No | Yes |
>
> v2 also lets the memory and I/O controllers cooperate, so buffered writeback can be attributed and throttled. `memory.high` gives a soft brake: reclaim and slow down before the hard limit.
>
> ```bash
> stat -fc %T /sys/fs/cgroup     # cgroup2fs means v2
> cat /sys/fs/cgroup/cpu.max     # "50000 100000" = 0.5 CPU; "max 100000" = unlimited
> ```
>
> Gotcha: old agents and runtimes (older JVMs in particular) read v1 paths and, on a v2 host, size themselves to the whole machine. Kubernetes deprecated v1 in 1.35: by default the kubelet no longer starts on a v1 node.
>
> **Follow-up:** *What is hybrid mode?* — Both mounted at once, a common source of confusion.

> [!question]- 17. Which namespaces exist, and how do you debug from inside one?
> | Namespace | Isolates |
> |---|---|
> | PID | Process IDs |
> | Network | Interfaces, routes, ports, firewall rules |
> | Mount | Mount points |
> | UTS | Hostname |
> | IPC | System V IPC, POSIX message queues |
> | User | UID and GID mappings |
> | Cgroup | View of the cgroup tree |
> | Time | Boot-time and monotonic clocks (5.6+) |
>
> ```bash
> lsns
> unshare --pid --net --mount --fork --mount-proc bash
> nsenter -t <pid> -n ss -tlnp
> ```
>
> `nsenter -n` is very useful with distroless containers: you enter only the network namespace and keep the host's tools.
>
> User namespaces let root inside the container map to an unprivileged UID outside, which reduces the damage of a breakout. If they are disabled (`user.max_user_namespaces=0` or a distro restriction), rootless containers fail to start.
>
> Gotcha: `hostPID` or `hostNetwork` removes that isolation and should be a deliberate, reviewed choice.
>
> **Follow-up:** *What do containers in one Kubernetes pod share?* — Network and IPC by default; PID only if `shareProcessNamespace` is set.

> [!question]- 18. What are Linux capabilities?
> Capabilities split root's all-or-nothing power into separate privileges that can be granted one at a time.
>
> | Capability | Allows |
> |---|---|
> | `CAP_NET_BIND_SERVICE` | Bind ports below 1024 |
> | `CAP_NET_RAW` | Raw sockets and packet sockets |
> | `CAP_NET_ADMIN` | Configure interfaces, routes, firewall |
> | `CAP_SYS_PTRACE` | Trace other processes |
> | `CAP_SYS_ADMIN` | A very broad catch-all, close to root |
>
> ```bash
> setcap cap_net_bind_service=+ep /usr/local/bin/web
> getcap /usr/local/bin/web
> grep Cap /proc/<pid>/status
> capsh --print
> ```
>
> Container hardening: run as non-root, `drop: ["ALL"]`, add back only what is needed.
>
> Gotchas: capabilities of a non-root process are not automatically kept across `exec`; that needs ambient capabilities (4.3+). In Kubernetes, adding a capability to a non-root container may therefore have no effect unless the binary has file capabilities. Copying a binary can also lose them.
>
> **Follow-up:** *Is non-root enough?* — No. Also consider capabilities, `no_new_privs`, seccomp and the LSM profile.

> [!question]- 19. What is a systemd unit, and what do the service `Type=` values mean?
> A unit is a declarative description of something systemd manages: service, socket, timer, mount, target and others. systemd orders them, starts them in parallel, supervises them and places services in cgroups.
>
> | `Type=` | Considered started when |
> |---|---|
> | `simple` | The process is forked, even if it is not ready |
> | `exec` | The binary has been executed successfully |
> | `forking` | The parent exits, leaving a daemon (use `PIDFile=`) |
> | `oneshot` | The process finishes |
> | `notify` | The service sends `READY=1` through `sd_notify()` |
>
> ```ini
> [Service]
> Type=notify
> ExecStart=/usr/local/bin/myservice
> Restart=on-failure
> RestartSec=5
> User=myservice
> LimitNOFILE=65536
> MemoryMax=512M
> ```
>
> Gotchas: use `systemctl edit` for changes, because vendor files are overwritten on upgrade. Run `systemctl daemon-reload` after editing by hand. Limits in `/etc/security/limits.conf` do not apply to services.
>
> **Follow-up:** *How do you stop a restart storm?* — `RestartSec` with `StartLimitBurst` and `StartLimitIntervalSec`.

> [!question]- 20. What is the difference between `After=` and `Requires=` in systemd?
> They are two independent axes. `After=` and `Before=` control **order**. `Wants=` and `Requires=` control **which units get pulled in** and how failures propagate.
>
> `Requires=postgresql.service` alone does not mean PostgreSQL starts first: both can start in parallel and race. `After=postgresql.service` alone does not start PostgreSQL at all; it only orders the two if both are being started.
>
> ```ini
> [Unit]
> Wants=postgresql.service
> After=postgresql.service
> ```
>
> - `Wants=`: soft, continue even if it fails.
> - `Requires=`: hard; with `After=`, this unit does not start if the required one fails to start. Explicit stop or restart of it propagates too.
>
> The classic case is networking: `network.target` does not mean the network is configured. You need both `Wants=network-online.target` and `After=network-online.target`.
>
> Gotcha: even correct ordering only waits for "started". With `Type=simple` the dependency may not be listening yet, so the application should still retry.
>
> **Follow-up:** *How do you fix readiness properly?* — `Type=notify`, socket activation, or retries in the client.

> [!question]- 21. How does journald differ from syslog, and why might logs vanish after a reboot?
> journald collects service stdout and stderr, syslog messages and kernel messages into a structured, indexed binary journal. syslog daemons such as rsyslog write text files and are still common for forwarding and retention. Many systems run both.
>
> Logs vanish because the journal may be volatile. With `Storage=auto`, it is persistent only if `/var/log/journal/` exists; otherwise it lives in `/run/log/journal` and is lost on reboot. `Storage=persistent` creates the directory and keeps logs on disk. The default is set at build time (`auto` on many distributions, `persistent` in recent upstream systemd), so check.
>
> ```bash
> journalctl -u nginx -f
> journalctl -u nginx --since "1 hour ago" -p err
> journalctl -b -1                 # previous boot
> journalctl --list-boots
> journalctl --disk-usage
> journalctl --vacuum-time=7d
> ```
>
> Gotchas: cap growth with `SystemMaxUse=`. Rate limiting (`RateLimitBurst`) can silently drop messages from a noisy service just when you need them; the journal notes that messages were suppressed.
>
> **Follow-up:** *Where should production logs end up?* — Shipped off the host to central storage, because the host may be gone.

> [!question]- 22. What are `/proc` and `/sys`, and what do you actually read there?
> Both are virtual filesystems: the content is generated by the kernel on read and nothing is on disk. `/proc` exposes processes and kernel state. `/sys` exposes the device and driver model, and hosts the cgroup mount.
>
> ```bash
> cat /proc/loadavg
> cat /proc/meminfo
> cat /proc/<pid>/limits                  # effective limits of a running process
> tr '\0' ' ' < /proc/<pid>/cmdline
> ls -l /proc/<pid>/fd                    # open files and sockets
> cat /proc/<pid>/stack                   # kernel stack (root)
> cat /sys/block/sda/queue/scheduler
> sysctl -a                               # tunables under /proc/sys
> ```
>
> Production value: `/proc/<pid>/limits` shows the limits the process really has, which often differ from what your shell reports with `ulimit`. `/proc/<pid>/fd` and `exe` let you inspect, and even recover, deleted files that are still open.
>
> Gotcha: `sysctl -w` and writes into `/sys` are not persistent. Put settings in `/etc/sysctl.d/` or a udev rule.
>
> **Follow-up:** *Are all sysctls per container?* — No. Only namespaced ones; many are global to the node.

> [!question]- 23. What are netfilter, iptables, nftables and conntrack?
> - **netfilter** is the kernel framework with hooks in the packet path: `PREROUTING`, `INPUT`, `FORWARD`, `OUTPUT`, `POSTROUTING`.
> - **iptables** and **nftables** are tools that program rules into those hooks.
> - **conntrack** records each connection so the kernel can do stateful filtering and NAT.
>
> | iptables table | Purpose |
> |---|---|
> | `raw` | Exempt traffic from conntrack |
> | `mangle` | Modify headers, set marks |
> | `nat` | Address translation |
> | `filter` | Accept, drop, reject (default) |
> | `security` | Security labels for LSM |
>
> ```bash
> iptables -L -n -v --line-numbers
> iptables -t nat -L -n -v
> nft list ruleset
> conntrack -L -p tcp
> ```
>
> Routing decides the chain: packets for this host go to `INPUT`, forwarded ones to `FORWARD`. A common mistake is filtering container traffic in `INPUT` when it actually goes through `FORWARD`.
>
> Gotcha: on modern distros `iptables` is often the `iptables-nft` front end. Mixing it with legacy iptables gives two rule sets and confusing results.
>
> **Follow-up:** *Where do you see which rule matches?* — Packet counters with `-v`, or `nft` trace.

> [!question]- 24. Which I/O schedulers exist, and which would you pick?
> The I/O scheduler decides the order in which block requests are sent to the device.
>
> | Scheduler | Use for |
> |---|---|
> | `none` | NVMe and most cloud virtual disks; the device reorders internally |
> | `mq-deadline` | General purpose, bounds request latency; good for HDD and SATA SSD |
> | `bfq` | Desktops and slow devices where fairness matters |
> | `kyber` | Fast devices with target latencies |
>
> ```bash
> cat /sys/block/sda/queue/scheduler        # current one in brackets
> echo mq-deadline > /sys/block/sda/queue/scheduler
> ```
>
> The reason for `none` on fast devices: reordering costs CPU, and the device or hypervisor already does it better with many parallel queues.
>
> Gotchas: the `echo` change does not survive a reboot, so use a udev rule. cgroup I/O controls depend on the setup: `io.weight` is implemented by BFQ or by the `io.cost` controller, while `io.max` throttling works independently of the scheduler.
>
> **Follow-up:** *Will changing the scheduler fix a slow cloud volume?* — Rarely. Check provisioned IOPS and throughput first.

> [!question]- 25. How do you read `iostat -xz`?
> Focus on latency, queue depth and rate, per device.
>
> | Column | Meaning |
> |---|---|
> | `r/s`, `w/s` | Requests completed per second |
> | `rkB/s`, `wkB/s` | Throughput |
> | `r_await`, `w_await` | Average ms per request, including queue time |
> | `aqu-sz` | Average number of requests in flight |
> | `%util` | Share of time with at least one request in flight |
>
> ```bash
> iostat -xz 1
> ```
>
> Ignore the first report: it is the average since boot.
>
> `%util` at 100% means saturation for a single spinning disk, but not for NVMe or arrays that serve many requests in parallel. A better signal is `await` rising above the device's normal level while queue depth grows and throughput stops increasing.
>
> On cloud volumes a flat ceiling in IOPS or MB/s with growing `await` usually means the provisioned limit. The fix is a bigger volume or more provisioned performance, not kernel tuning. The instance itself may also have an I/O cap.
>
> **Follow-up:** *Which process is doing the I/O?* — `pidstat -d 1` or `iotop`.

> [!question]- 26. What is the USE method, and what does PSI add?
> For each resource check **Utilization** (how busy), **Saturation** (how much work is queued) and **Errors**.
>
> | Resource | Utilization | Saturation | Errors |
> |---|---|---|---|
> | CPU | `mpstat` | `vmstat` `r` above CPU count | Hardware events in `dmesg` |
> | Memory | `free` | Swapping, memory PSI | OOM kills |
> | Disk | `iostat` | `aqu-sz`, `await` | `dmesg`, SMART |
> | Network | interface throughput | drops, retransmits | `ip -s link` |
>
> PSI (Linux 4.20+) directly measures time lost waiting for CPU, memory or I/O.
>
> ```bash
> cat /proc/pressure/{cpu,memory,io}
> # some avg10=15.23 avg60=8.77 avg300=4.21 total=...
> # full avg10=9.88 ...
> ```
>
> `some` means at least one task was stalled; `full` means all non-idle tasks were stalled at once. 100% CPU with no stalls can be fine; 60% with high pressure means real contention. In cgroup v2 each group has its own `*.pressure` files.
>
> Limit of USE: it covers resources, not locks, slow dependencies or application bugs.
>
> **Follow-up:** *What do you use for services?* — RED: rate, errors, duration.

## Deep

> [!question]- 27. Latency spikes, but average CPU usage is 30%. The container has a CPU limit. What is happening?
> Very likely CFS bandwidth throttling. A CPU limit is a quota per period, 100 ms by default. A limit of 0.5 CPU means 50 ms of CPU time in each period, shared by all threads. Eight busy threads use it in about 6 ms, then all of them wait for the next period. Averaged over a minute, usage still looks low.
>
> ```bash
> cat /sys/fs/cgroup/cpu.max
> cat /sys/fs/cgroup/cpu.stat
> # nr_periods 184320
> # nr_throttled 41200     -> 22% of periods throttled
> # throttled_usec ...
> ```
>
> In Prometheus: `container_cpu_cfs_throttled_periods_total` divided by `container_cpu_cfs_periods_total`.
>
> Options:
>
> - Raise the limit.
> - Remove the limit and keep a request. Good for latency, but there is a noisy-neighbour risk.
> - Reduce burstiness: cap worker pools, match `GOMAXPROCS` or JVM active processors to the quota (newer runtimes do some of this automatically).
>
> Gotcha: monitoring intervals of 15-60 s hide 100 ms bursts, so usage graphs alone cannot rule this out.
>
> **Follow-up:** *Does a CPU request cause throttling?* — No. It sets a weight and is used for scheduling.

> [!question]- 28. Why can a container ignore `SIGTERM` and always take the full grace period to stop?
> Its process is PID 1 in the PID namespace. The kernel protects a namespace's init: a signal whose action is the default one is not applied. So without an explicit handler, `SIGTERM` does nothing, and the runtime eventually sends `SIGKILL` from outside.
>
> The second common cause is a shell entrypoint. The shell is PID 1, receives the signal and does not forward it to the application it started.
>
> Fixes:
>
> - Use the exec form: `ENTRYPOINT ["/app"]`, not `ENTRYPOINT /app`.
> - In wrapper scripts, finish with `exec "$@"`.
> - Handle `SIGTERM` in the application.
> - Use a small init (`tini`, `dumb-init`, `docker run --init`), which forwards signals and reaps zombies.
>
> ```sh
> #!/bin/sh
> set -e
> ./prepare-config.sh
> exec /usr/local/bin/app
> ```
>
> Check with `cat /proc/1/cmdline` inside the container, and look at `SigCgt` in `/proc/1/status` to see which signals are caught.
>
> Impact: slow rollouts and dropped requests.
>
> **Follow-up:** *Still errors during rollout with correct handling?* — Endpoint removal is asynchronous; keep serving briefly after `SIGTERM`, for example with a `preStop` delay.

> [!question]- 29. Why can't you kill a process in `D` state, even with `kill -9`?
> A signal is acted on when the task returns from the kernel or wakes interruptibly. In uninterruptible sleep it does neither, so `SIGKILL` stays pending until the operation finishes. The kernel does this because abandoning the operation halfway could leave kernel state or data inconsistent.
>
> Typical causes: a hung NFS or CIFS server, a failing disk, a stuck storage path, or a driver bug. Some waits are "killable" (`TASK_KILLABLE`) and do respond to `SIGKILL`, but not all.
>
> ```bash
> ps -eo state,pid,wchan:32,cmd | awk '$1=="D"'
> cat /proc/<pid>/stack
> dmesg -T | grep -i 'blocked for more than'
> echo w > /proc/sysrq-trigger     # dump blocked tasks to the kernel log
> ```
>
> The fix is underneath: restore the NFS server or network path, or repair the storage. For a dead NFS mount, `umount -f` or `umount -l` may help; lazy unmount only detaches the name and does not necessarily release stuck tasks. Sometimes only a reboot works.
>
> Prevention: choose NFS mount options deliberately. `soft` returns errors instead of hanging but risks data corruption for writes.
>
> **Follow-up:** *Why does this raise load average?* — `D` tasks are counted in it.

> [!question]- 30. What is the VFS, and why can a deleted file still take up disk space?
> The Virtual File System is the kernel layer that gives the same system calls to all filesystems: ext4, XFS, NFS, overlayfs, tmpfs.
>
> | Object | Represents |
> |---|---|
> | superblock | A mounted filesystem |
> | inode | A file's metadata and data location |
> | dentry | A name pointing to an inode, cached |
> | file | One open instance: offset and flags |
>
> Because these are separate, two processes can open one file with independent offsets, while a forked child shares the parent's file object and its offset.
>
> `unlink()` removes the name. The inode and blocks stay while the link count or the open reference count is above zero. So a rotated log that a daemon still writes to keeps growing invisibly: `df` counts it, `du` cannot see it.
>
> ```bash
> lsof +L1                       # open files with link count 0
> ls -l /proc/<pid>/fd | grep deleted
> ```
>
> Fix: make the process reopen its logs or restart it. In an emergency you can truncate through `/proc/<pid>/fd/<n>`.
>
> **Follow-up:** *Proper prevention?* — `logrotate` with a `postrotate` reload, or `copytruncate`, which can lose a few lines.

> [!question]- 31. What does journaling protect? Does a successful `write()` mean the data is safe?
> A successful `write()` only means the data is in the page cache. It can be lost on power failure until it is flushed. For durability the application must call `fsync()` or `fdatasync()`, and for a newly created or renamed file also `fsync` the directory.
>
> The journal protects the filesystem's own metadata consistency after a crash. It does not make your application's transactions durable.
>
> | ext4 mode | Journals | Note |
> |---|---|---|
> | `data=ordered` (default) | Metadata; data is written before the commit | No stale blocks exposed |
> | `data=journal` | Metadata and data | Safest, slowest |
> | `data=writeback` | Metadata only, no ordering | May expose stale data after a crash |
>
> ext4 also uses extents and delayed allocation, which improve layout but widen the window where data exists only in memory.
>
> The safe replace pattern: write a temp file, `fsync`, `rename` over the old one, `fsync` the directory.
>
> Gotcha: after a failed `fsync`, do not assume a retry will work; the dirty pages may already be discarded. Also check that the storage layer honours flushes.
>
> **Follow-up:** *How do databases cope?* — A write-ahead log with `fsync` at commit.

> [!question]- 32. How does overlayfs work, and what surprises does it cause in containers?
> overlayfs stacks read-only lower directories (image layers) under one writable upper directory and presents a merged view.
>
> - **Read:** upper first, then lower layers in order.
> - **Write to a lower file:** copy-up. The file is copied to the upper layer first, so a one-byte change to a 5 GB file can copy 5 GB.
> - **Delete a lower file:** a whiteout is created in the upper layer. The data stays in the image.
>
> ```bash
> mount -t overlay overlay \
>   -o lowerdir=/l2:/l1,upperdir=/up,workdir=/work /merged
> ```
>
> Consequences:
>
> - Removing files in a later Dockerfile layer does not shrink the image. Create and clean up in the same `RUN`, or use multi-stage builds.
> - A `RUN chmod -R` or `chown -R` over big files can duplicate them into a new layer.
> - Runtime writes to image files pay copy-up on first modification and fill node ephemeral storage.
>
> Put databases and write-heavy data on volumes, not the container filesystem.
>
> **Follow-up:** *Does reading trigger copy-up?* — No, only opening for write or changing metadata.

> [!question]- 33. How would you choose between ext4, XFS and a copy-on-write filesystem?
> | Filesystem | Strengths | Watch out for |
> |---|---|---|
> | ext4 | Mature, predictable, good default; can shrink offline | Fixed inode count |
> | XFS | Parallel I/O, large files and filesystems (allocation groups, B+trees) | Cannot be shrunk |
> | Btrfs / ZFS | Snapshots, checksums, built-in volume features | Fragmentation and write amplification with random writes; ZFS is out of the kernel tree |
> | tmpfs | RAM speed | Volatile, counts against memory |
>
> Copy-on-write never overwrites a block in place: it writes a new one and switches pointers atomically. That makes snapshots cheap and lets checksums detect silent corruption; with redundancy it can also repair it.
>
> For databases, ext4 or XFS is the usual safe choice. On Btrfs, `chattr +C` disables COW for new files in a directory, at the cost of checksums.
>
> ```bash
> df -hT
> xfs_growfs /data
> zpool status
> btrfs scrub start /mnt
> ```
>
> Gotcha: a snapshot on the same disks is not a backup.
>
> **Follow-up:** *Can you fsck a mounted filesystem?* — Do not repair a mounted one; `xfs_repair` requires it unmounted.

> [!question]- 34. What is advisory locking? How do `flock` and `fcntl` locks differ?
> Linux file locks are mostly **advisory**: the kernel does not stop a process from reading or writing a locked file. Locks work only if all cooperating processes check them.
>
> | | `flock()` | `fcntl()` `F_SETLK` |
> |---|---|---|
> | Granularity | Whole file | Byte ranges |
> | Owned by | Open file description | Process and inode |
> | After `fork()` | Shared with the child | Not inherited |
> | Release | Last descriptor of that description closed | Closing **any** descriptor for the file in that process |
>
> The last row is the famous trap: a library opens and closes the same file, and your lock silently disappears. Open file description locks (`F_OFD_SETLK`) give byte ranges with `flock`-like ownership and avoid it.
>
> A practical use is preventing overlapping cron jobs:
>
> ```bash
> flock -n /var/lock/backup.lock /usr/local/bin/backup.sh
> ```
>
> The lock is released automatically if the process dies, which is better than a PID file.
>
> Gotcha: locking over NFS behaves differently and depends on the protocol version and server.
>
> **Follow-up:** *Do not delete the lock file. Why?* — A new process would lock a new inode while the old one is still held.

> [!question]- 35. What problem does `io_uring` solve compared with `epoll` and the old AIO?
> `epoll` only says which descriptors are ready; each transfer still needs its own syscall. Old Linux AIO was reliably asynchronous mainly for `O_DIRECT` and could block otherwise. `epoll` also does not help with regular files, which are always "ready".
>
> `io_uring` (5.1+) is a true asynchronous interface built on two rings shared between userspace and kernel:
>
> - **Submission queue:** the application places requests (read, write, accept, fsync and more).
> - **Completion queue:** the kernel places results.
>
> One `io_uring_enter()` can submit many operations and wait for completions, and completed entries can be read with no syscall. Extras: `SQPOLL` (a kernel thread polls the submission queue), registered buffers and files, and zero-copy send.
>
> Example: 1,000,000 messages per second, each a read and a write, is about 2,000,000 syscalls per second with `epoll`. With batches of 256 it is under 10,000.
>
> Gotcha: submitting one operation and waiting for it gains almost nothing. The benefit comes from batching.
>
> **Follow-up:** *Cost of `SQPOLL`?* — CPU spent polling while busy; after an idle timeout the thread sleeps and must be woken.

> [!question]- 36. Why is `io_uring` not used everywhere, and how can it behave differently between hosts?
> Two reasons: security and version differences.
>
> - It is a large, young kernel interface with a history of serious vulnerabilities. Its operations also do not pass through seccomp syscall filtering in the usual way, so many container runtimes block the `io_uring` syscalls in their default profile.
> - Available operations and behaviour depend on the kernel version.
>
> The sysctl `kernel.io_uring_disabled` (6.6+):
>
> | Value | Meaning |
> |---|---|
> | `0` | Anyone may create rings |
> | `1` | Unprivileged processes may not, unless in `io_uring_group` |
> | `2` | Disabled for everyone |
>
> ```bash
> uname -r
> sysctl kernel.io_uring_disabled
> strace -f -e trace=io_uring_setup <app>    # look for EPERM or ENOSYS
> ```
>
> Software often falls back to `epoll` silently. Two hosts with the same binary then perform differently, and nothing is logged.
>
> Practice: log which I/O backend was chosen, and benchmark with the real kernel and security profile.
>
> **Follow-up:** *Should you enable it for a CPU-light service?* — Usually not; the syscall overhead is not the bottleneck.

> [!question]- 37. Walk me through an incoming packet, from the NIC to the application.
> 1. The NIC writes the frame by DMA into an RX ring. If the ring is full, it is dropped in hardware.
> 2. An interrupt triggers NAPI polling; the driver builds an `sk_buff`.
> 3. `PREROUTING`: raw rules, then conntrack lookup, mangle, then DNAT.
> 4. Routing decision: local delivery or forwarding.
> 5. `INPUT` (or `FORWARD`, then `POSTROUTING`): filtering rules.
> 6. The TCP or UDP layer validates and processes it.
> 7. Data is queued on the socket; the application reads it.
>
> | Drop point | Where to look |
> |---|---|
> | NIC ring | `ethtool -S eth0`, `ip -s link` |
> | Softirq backlog | `/proc/net/softnet_stat` column 2; column 3 is budget exhaustion |
> | Conntrack | `conntrack -S`, `dmesg` |
> | Firewall | `iptables -L -n -v` counters |
> | Listen queue | `nstat -az TcpExtListenDrops`, `ss -ltn` |
> | UDP socket buffer | `nstat -az UdpRcvbufErrors` |
>
> For TCP, a slow reader mostly shrinks the advertised window rather than dropping data.
>
> Gotcha: `tcpdump` sees incoming packets before netfilter, so seeing a packet in `tcpdump` does not mean the firewall let it through.
>
> **Follow-up:** *What if XDP is in use?* — It can drop packets before `tcpdump` sees them.

> [!question]- 38. Explain SNAT, DNAT and MASQUERADE. Why do large clusters move away from iptables?
> - **DNAT** rewrites the destination: port forwarding, or a Service IP to a pod IP. Done in `PREROUTING` or `OUTPUT`.
> - **SNAT** rewrites the source for outbound traffic. Done in `POSTROUTING`.
> - **MASQUERADE** is SNAT that takes the outgoing interface's current address, for dynamic IPs.
>
> NAT rules are evaluated only for the first packet of a connection. The result is stored in conntrack and applied to the rest, so changing a rule does not move existing connections.
>
> ```bash
> iptables -t nat -A PREROUTING -p tcp --dport 8080 -j DNAT --to-destination 10.0.1.5:80
> iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
> ```
>
> Scale: kube-proxy in iptables mode creates rules for every Service and endpoint. Matching Services is a linear walk, and updating huge rule sets is slow. nftables mode uses maps for near constant-time lookup; IPVS uses hash tables (deprecated in Kubernetes since 1.35); eBPF dataplanes such as Cilium replace much of the path.
>
> **Follow-up:** *UDP traffic still goes to a deleted pod. Why?* — A stale conntrack entry; it must expire or be flushed.

> [!question]- 39. Describe the Linux boot process.
> 1. **Firmware** (BIOS or UEFI) initialises hardware. BIOS runs code from the MBR; UEFI loads an `.efi` file from the FAT32 EFI System Partition, chosen by NVRAM boot entries.
> 2. **Bootloader** (GRUB2, systemd-boot) loads the kernel and initramfs and passes the command line.
> 3. **Kernel** decompresses, sets up memory, CPUs and built-in drivers.
> 4. **initramfs**, a temporary root in RAM, loads storage drivers, assembles RAID or LVM, unlocks LUKS, finds the real root.
> 5. **`switch_root`** moves to the real root filesystem.
> 6. **PID 1** (`systemd`) starts units up to the default target.
>
> ```bash
> cat /proc/cmdline
> efibootmgr -v
> lsinitrd            # or lsinitramfs on Debian family
> systemd-analyze
> ```
>
> The symptom tells you the stage: a firmware screen means boot entries; a GRUB prompt means bootloader configuration; a `dracut` or `initramfs` shell means the root device was not found; `systemd` emergency mode often means a bad `/etc/fstab` entry.
>
> Gotcha: do not edit `grub.cfg` by hand; it is regenerated. Edit `/etc/default/grub`.
>
> **Follow-up:** *Why is initramfs needed at all?* — The kernel cannot include every driver and tool needed to reach the root filesystem.

> [!question]- 40. What is NUMA, and when does it matter?
> On multi-socket servers, and some chiplet CPUs, memory is attached to particular CPU nodes. Access to local memory is faster and has more bandwidth than access to another node's memory.
>
> Linux allocates a page on the node of the CPU that first touches it. If the thread later runs on another node, its accesses become remote. The scheduler and automatic NUMA balancing try to keep tasks and memory together, but not perfectly.
>
> ```bash
> numactl --hardware              # nodes, memory, distance matrix
> numastat                        # system-wide hit/miss allocation counters
> numastat -p <pid>               # one process's memory per node
> ps -eLo pid,tid,psr,comm        # CPU of each thread
> numactl --cpunodebind=0 --membind=0 -- ./db
> ```
>
> It matters for databases, caches and large JVM heaps. For workloads bigger than one node, use `--interleave=all`, one instance per node, or the application's NUMA options (for example `-XX:+UseNUMA`).
>
> Gotchas: distances in the matrix are relative, not nanoseconds. `--membind` can cause OOM while other nodes have free memory.
>
> **Follow-up:** *Keep automatic balancing on?* — Usually yes; for carefully pinned workloads measure, and often disable it.

> [!question]- 41. What are SELinux and AppArmor, and how do they differ?
> Both are Linux Security Modules that add mandatory access control on top of normal permissions. A request must pass both, so a process can be denied even with mode `777`.
>
> | | SELinux | AppArmor |
> |---|---|---|
> | Model | Labels and type enforcement | Path-based profiles |
> | Policy | Very fine-grained, harder | Simpler to read and write |
> | Modes | Enforcing, Permissive, Disabled | Enforce, Complain, unconfined |
> | Typical distros | RHEL family, SLES 16, openSUSE | Ubuntu, Debian, SUSE 15 |
>
> With SELinux the label stays with the file whatever path reaches it, but files can be mislabeled. AppArmor is easier, but path rules can be sidestepped if the same file is reachable by another path.
>
> ```bash
> getenforce; ls -Z; ps -eZ
> ausearch -m avc -ts recent
> aa-status
> journalctl -k | grep -i 'apparmor="DENIED"'
> ```
>
> Container runtimes can apply `container_t` or a default AppArmor profile, depending on their configuration.
>
> Gotcha: do not "fix" by disabling. Use permissive or complain mode to diagnose, then write a narrow rule.
>
> **Follow-up:** *What does `audit2allow` do?* — Generates rules from denials; review them, as they may be too broad.

> [!question]- 42. Compare `Wants`, `Requires`, `BindsTo` and `PartOf`. Does a crashed dependency stop dependents?
> | Directive | Effect |
> |---|---|
> | `Wants=` | Pull in; ignore failure |
> | `Requires=` | Pull in; with `After=`, do not start if it fails; explicit stop or restart propagates |
> | `Requisite=` | Fail immediately if it is not already active |
> | `BindsTo=` | Also stop when the other unit becomes inactive for any reason |
> | `PartOf=` | Propagate stop and restart only, not start |
> | `Conflicts=` | The two cannot run together |
>
> A subtle point: with plain `Requires=`, a dependency that crashes or exits on its own does not necessarily stop the dependent. For "live and die together", use `BindsTo=` with `After=`.
>
> When propagation does stop dependents, systemd does not reconcile like a controller: they do not automatically come back just because the dependency recovered. `Restart=` does not apply to a unit stopped deliberately by systemd.
>
> `OnFailure=alert@%n.service` starts a notification unit when a unit enters the failed state.
>
> Gotcha: `BindsTo=` suits devices and mounts that can disappear. Used on something that flaps, it gives "my service stops for no reason" with no crash in its own log.
>
> **Follow-up:** *How do you see the graph?* — `systemctl list-dependencies`, with `--reverse` for dependents.

> [!question]- 43. What is socket activation?
> systemd creates the listening socket itself, from a `.socket` unit, and starts the service when the first connection arrives, passing it the open file descriptor.
>
> ```ini
> # myapp.socket
> [Socket]
> ListenStream=8080
> [Install]
> WantedBy=sockets.target
> ```
>
> ```ini
> # myapp.service
> [Service]
> ExecStart=/usr/local/bin/myapp
> ```
>
> Benefits:
>
> - During a restart connections queue in the backlog instead of getting "connection refused".
> - Dependent services can start in parallel, since the sockets exist early.
> - Rarely used services consume nothing until needed.
>
> The application must support it: it takes the inherited descriptor (via `sd_listen_fds()`) instead of binding the port itself.
>
> Gotcha: an open port says nothing about readiness. The first client waits for the whole startup, and a full backlog or client timeout still causes errors. Port-based health checks can also be misleading.
>
> **Follow-up:** *How do you enable it?* — `systemctl enable --now myapp.socket`, not the service.

> [!question]- 44. How do you profile CPU usage with `perf` and read a flame graph?
> `perf` samples the running stacks at a fixed rate and builds a statistical picture of where CPU time goes.
>
> ```bash
> perf top
> perf record -F 99 -a -g -- sleep 30
> perf report
> perf script | stackcollapse-perf.pl | flamegraph.pl > cpu.svg
> ```
>
> 99 Hz is used instead of 100 to avoid sampling in lockstep with periodic timers.
>
> Reading a flame graph: the width of a frame is the share of samples that included it. The x-axis is **not** time; stacks are sorted alphabetically. The y-axis is stack depth. Wide frames at the top are where CPU is actually burned; wide frames lower down are callers.
>
> Gotchas:
>
> - Broken stacks without frame pointers: use `--call-graph=dwarf` or LBR.
> - JIT languages need symbol maps.
> - Containers may need host access and matching symbols.
> - An on-CPU profile shows nothing about waiting. For latency caused by blocking, use off-CPU analysis (eBPF tools such as `offcputime`).
>
> **Follow-up:** *Why prefer `perf` over `strace` in production?* — `strace` stops the process on every syscall and can slow it dramatically.

## Scenario

> [!question]- 45. "The server is slow." What are your first five minutes?
> First clarify: slow for whom, which operation, since when, and what changed. Then work from resources to processes.
>
> 1. **Anything obviously broken?** `dmesg -T | tail -50` for OOM kills, I/O errors, full conntrack table.
> 2. **Is something stalled, and on what?** `uptime`, `cat /proc/pressure/*`.
> 3. **Overview:** `vmstat 1`. `r` above CPU count means CPU saturation; `si`/`so` means swapping; `b` and `wa` suggest I/O; `st` means the hypervisor is taking CPU.
> 4. **Drill down:**
>    - CPU: `mpstat -P ALL 1` (one hot core?).
>    - Disk: `iostat -xz 1`, `df -h`, `df -i`.
>    - Network: `ss -s`, `sar -n TCP,ETCP 1`, `ip -s link`.
>    - Cgroup: `cpu.stat` throttling.
> 5. **Attribute:** `pidstat 1`, `pidstat -d 1`, `perf top`, `strace -c -p <pid>` with care.
>
> If the host looks healthy, say so and move outward: dependencies, DNS, network path, application metrics.
>
> State the method (USE), form one hypothesis at a time and test it. Record what you saw before restarting anything, since a restart destroys evidence.
>
> **Follow-up:** *Everything is normal but it is still slow?* — The time is probably spent waiting on a dependency or a lock; use tracing and off-CPU analysis.

> [!question]- 46. A busy NAT host drops new connections, while existing ones work. What do you suspect?
> A full conntrack table. Existing connections already have entries; new ones need a slot and are dropped. Clients just see timeouts.
>
> Check:
>
> ```bash
> dmesg -T | grep 'table full'
> sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
> conntrack -S
> conntrack -L -p tcp | awk '{print $4}' | sort | uniq -c
> ```
>
> Fix:
>
> - Raise `nf_conntrack_max`, and the hash size (`nf_conntrack_buckets`) with it, so lookups stay fast.
> - Reduce churn: keep-alives and connection pooling.
> - Review timeouts. The default for established TCP is 432000 s (5 days), so dead idle connections linger. Lower it carefully: long idle legitimate connections would break.
> - For very high volume stateless traffic, bypass tracking with `raw` table `NOTRACK`, but not for NATed flows.
>
> Also rule out SNAT port exhaustion, which looks similar: many connections to one destination from one source IP. `conntrack -S` insert failures hint at it; add source IPs.
>
> Prevention: alert at about 80% of the maximum.
>
> **Follow-up:** *Do the sysctls persist?* — Only if put in `/etc/sysctl.d/`, and the module must be loaded when they are applied.

> [!question]- 47. The disk is 100% full according to `df`, but `du` accounts for only 40%. What is going on?
> `du` walks visible names; `df` asks the filesystem for allocated blocks. The gap is data with no visible name.
>
> 1. **Deleted but open files**, the usual cause:
>
> ```bash
> lsof +L1
> ```
>
> A large `SIZE` with link count 0 points to a process, often a logger, after rotation or a manual `rm`.
>
> 2. **Fix without restart** if necessary, by truncating through the descriptor:
>
> ```bash
> : > /proc/<pid>/fd/<n>
> ```
>
> Check you have the right descriptor. Otherwise reload or restart the service so it reopens the file.
>
> 3. **Files hidden under a mount point:** data written into a directory before something was mounted over it. Inspect through a bind mount:
>
> ```bash
> mount --bind / /mnt && du -xsh /mnt/*
> ```
>
> 4. **Other causes:** `du` run without permission to read some directories, reserved ext4 blocks, snapshots on Btrfs, ZFS or LVM.
>
> Prevention: fix `logrotate` with a `postrotate` signal, log to journald or stdout with size caps, and alert on growth rate, not just a threshold.
>
> **Follow-up:** *Why did `rm` not free space?* — It removed the name, not the open reference.

> [!question]- 48. A container gets "Permission denied" on a mounted host directory, although files are `777`. What do you do?
> Unix permissions look fine, so check the layers above them.
>
> 1. `getenforce`. If `Enforcing`, suspect SELinux.
> 2. Find the denial:
>
> ```bash
> ausearch -m avc -ts recent
> # avc: denied { read } comm="myapp" name="config.yml"
> #   scontext=system_u:system_r:container_t:s0:c171,c860
> #   tcontext=unconfined_u:object_r:user_home_t:s0 tclass=file
> ```
>
> 3. Read it: a `container_t` process is denied a file labeled with a host type. The bind mount kept the host label.
> 4. Fix the label, not the policy:
>
> ```bash
> semanage fcontext -a -t container_file_t '/home/app/config(/.*)?'
> restorecon -Rv /home/app/config
> # or let the runtime relabel:
> podman run -v /home/app/config:/config:Z myimage
> ```
>
> `:z` is a shared label, `:Z` private to one container. Never use them on system directories or a home directory: relabeling can break the host.
>
> `chcon` works but is lost on the next relabel. `chmod` changes nothing.
>
> If there is no AVC: check `dontaudit` rules (`semodule -DB`), user namespace UID mapping, read-only mounts, NFS root squash, AppArmor.
>
> **Follow-up:** *Why not `audit2allow` here?* — It would let all containers read a widely used host type.

> [!question]- 49. After a kernel update a server drops into a `dracut` shell and does not boot. How do you handle it?
> The shell tells you the stage: initramfs is running and the real root was never mounted. So application units are not the problem.
>
> 1. Read the messages above the prompt, for example `/dev/mapper/vg_root-lv_root does not exist`. The root device never appeared.
> 2. Restore service first: reboot and pick the previous kernel in GRUB. If it boots, the hardware is fine and the new initramfs or kernel is suspect.
> 3. In the emergency shell compare what is there:
>
> ```bash
> cat /proc/cmdline        # right root= and rd.lvm.lv= ?
> ls /dev /dev/mapper
> lsmod | grep -E 'nvme|virtio|megaraid'
> lvm pvscan
> ```
>
> No disks and no driver module means the initramfs lacks the storage driver. Disks present but no volume points to LVM, RAID or a wrong UUID.
>
> 4. Fix from the old kernel:
>
> ```bash
> dracut -f --add-drivers "nvme" /boot/initramfs-<ver>.img <ver>
> lsinitrd /boot/initramfs-<ver>.img | grep nvme
> ```
>
> 5. Find why: host-only mode built the image in a chroot or image pipeline that did not see the real hardware.
>
> Prevention: canary kernel updates per hardware type, keep fallback kernels, have serial console access.
>
> **Follow-up:** *No old kernel?* — Boot rescue media, chroot, rebuild.

> [!question]- 50. Boot time went from 12 to 45 seconds after an update. How do you find the cause?
> 1. See which phase grew:
>
> ```bash
> systemd-analyze
> # 3.9s (kernel) + 1.2s (initrd) + 41.7s (userspace)
> ```
>
> Userspace, so look at units.
>
> 2. `systemd-analyze blame` lists each unit's own start time. It is useful but misleading: a slow unit running in parallel may delay nothing.
> 3. `systemd-analyze critical-chain` shows the chain that determined the finish:
>
> ```text
> multi-user.target @41.655s
> └─cloud-init.service @10.630s +31.021s
>   └─network-online.target @10.625s
> ```
>
> `@` is when the unit started, `+` is how long it took.
>
> 4. Read its log: `journalctl -u cloud-init -b`, and compare with a good boot. Here, the metadata datasource is probed with repeated timeouts after the detection order changed.
> 5. Fix the cause: pin `datasource_list` to the platform actually used.
> 6. Verify with another reboot.
>
> Other frequent offenders: `*-wait-online` services waiting for an unused interface, missing devices in `fstab` (90 s timeout; use `nofail` where appropriate) and DNS timeouts.
>
> Prevention: record boot time on new images and fail the pipeline on regressions.
>
> **Follow-up:** *Graphical view?* — `systemd-analyze plot > boot.svg`.

> [!question]- 51. Same binary and config: p99 is 0.35 ms in staging and 1.1 ms in production, CPU is 35% in both. Where do you look?
> Same software, different result, so compare the environments. Say production is dual-socket and staging single-socket.
>
> 1. Rule out the basics: no swapping (`vmstat`), no throttling (`cpu.stat`), no disk or network anomaly, same kernel and CPU frequency governor.
> 2. Check topology and placement:
>
> ```bash
> numactl --hardware
> ps -eLo pid,tid,psr,comm | grep cache
> numastat -p <pid>
> ```
>
> Threads running on both nodes with memory split between nodes suggests remote access. `numa_miss` in plain `numastat` counts off-node *allocations*, not accesses, so for actual remote accesses use hardware counters (`perf mem`, `perf c2c`, vendor tools).
>
> 3. Test the hypothesis by pinning one instance:
>
> ```bash
> numactl --cpunodebind=0 --membind=0 -- cache-server --config prod.yaml
> ```
>
> If p99 returns to the staging level, NUMA was the cause.
>
> 4. Account for capacity: one instance now has one node's CPU and memory. Options: one instance per node with sharding, or interleave.
>
> Note that binding memory without binding CPUs can make things worse.
>
> Prevention: test on the same hardware class as production.
>
> **Follow-up:** *In Kubernetes?* — CPU Manager, Memory Manager and Topology Manager policies.

> [!question]- 52. A single TCP stream between two regions reaches only 100 Mbit/s on a 10 Gbit/s link with no visible loss. Why?
> TCP throughput is bounded by the smaller of the congestion and receive windows divided by the round-trip time. With long RTT, a small window leaves the link idle.
>
> 1. Compute the bandwidth-delay product: 10 Gbit/s × 150 ms ≈ 188 MB in flight. At 100 Mbit/s the effective window is only about 1.9 MB.
> 2. See what limits it:
>
> ```bash
> ss -tin dst <peer>      # cwnd, rtt, retrans, rwnd_limited, sndbuf_limited
> sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max
> iperf3 -c <peer> -P 8
> ```
>
> If eight streams scale almost linearly, the per-connection window or congestion control is the limit.
>
> 3. Fix according to the result:
>    - `rwnd_limited` or `sndbuf_limited`: raise the maximums of `tcp_rmem`/`tcp_wmem`.
>    - Small `cwnd` with retransmits: there is loss; consider BBR.
>    - Application sets `SO_RCVBUF`: that disables autotuning and is capped by `rmem_max`.
>    - Neither: the application sends small chunks and waits.
>
> Bigger buffers cost memory across many connections, so tune where needed.
>
> **Follow-up:** *Window scaling?* — Without it the window is capped at 64 KB; check that no middlebox strips it.

> [!question]- 53. A service starts returning "Too many open files". Walk through it.
> The process hit its descriptor limit (`EMFILE`), or less often the system-wide limit (`ENFILE`). Sockets count as descriptors.
>
> 1. Check the real limit and usage:
>
> ```bash
> grep 'open files' /proc/<pid>/limits
> ls /proc/<pid>/fd | wc -l
> cat /proc/sys/fs/file-nr
> ```
>
> 2. See what is open:
>
> ```bash
> lsof -p <pid> | awk '{print $5}' | sort | uniq -c
> ss -tanp | grep <name> | awk '{print $1}' | sort | uniq -c
> ```
>
> Many `CLOSE-WAIT` sockets mean the peer closed and the application never called `close()`: a leak in the code. Many established connections to one dependency means missing pooling or a slow dependency. Many regular files means a file handle leak.
>
> 3. Decide: a steadily growing count is a leak, so raising the limit only delays failure. A plateau that follows load means the limit is too low.
> 4. Raise it in the right place: `LimitNOFILE=65536` in a drop-in, then `daemon-reload` and restart. `ulimit` in your shell or `limits.conf` does not affect a systemd service.
>
> Prevention: export descriptor usage as a metric and alert on the ratio.
>
> **Follow-up:** *Can you change it without restart?* — `prlimit --pid <pid> --nofile=65536:65536`.

> [!question]- 54. Clients time out, but `tcpdump` on the server shows their SYN packets arriving. What next?
> The packets reach the host, so the network up to the NIC works. Now find where they die inside, or whether the reply gets back.
>
> 1. Look for SYN-ACK in the capture. If it is sent and the client keeps retrying, the problem is the return path: routing, an asymmetric path, a stateful firewall or security group.
> 2. If there is no reply, check listening:
>
> ```bash
> ss -ltnp          # 127.0.0.1 instead of 0.0.0.0?
> ```
>
> A closed port would normally answer with RST, so silence suggests a drop.
>
> 3. Firewall counters: `iptables -L -n -v`, `nft list ruleset`.
> 4. Conntrack: `dmesg`, `conntrack -S`.
> 5. Accept queue overflow:
>
> ```bash
> ss -ltn          # for listeners Recv-Q = queued, Send-Q = backlog
> nstat -az TcpExtListenOverflows TcpExtListenDrops
> ```
>
> If full, the application accepts too slowly; fix that and raise the backlog and `net.core.somaxconn`.
>
> 6. Reverse path filtering (`rp_filter`) drops packets arriving on an unexpected interface.
>
> A tool such as `pwru` or `dropwatch` shows where in the kernel a packet is freed.
>
> **Follow-up:** *Only large transfers hang?* — Suspect MTU: path MTU discovery broken by blocked ICMP.

> [!question]- 55. A service starts fine by hand but fails at boot. How do you debug it?
> Something differs between boot and a manual start: timing or environment.
>
> 1. Read the evidence:
>
> ```bash
> systemctl status myapp
> journalctl -b -u myapp
> systemctl cat myapp
> ```
>
> 2. **Ordering race** (most common): the network, a mount or a database is not ready yet. "Cannot assign requested address" or "name resolution failed" are typical. Fix with `Wants=` plus `After=network-online.target`, `RequiresMountsFor=/data`, or `After=` the local dependency.
> 3. **Environment:** your shell has variables, `PATH` and a working directory that systemd does not set. Use `Environment=`, `EnvironmentFile=`, `WorkingDirectory=`, absolute paths.
> 4. **Identity and security:** a different `User=`, missing directory in `/run` (use `RuntimeDirectory=`), SELinux context, limits.
> 5. **Not enabled:** `systemctl is-enabled myapp`; check `[Install]`.
> 6. **Start limit:** quick repeated failures leave it failed; add `Restart=on-failure` with `RestartSec=`, and `systemctl reset-failed` while testing.
>
> Do not fix it with `sleep 30`. Make the dependency explicit and let the application retry.
>
> Verify with a real reboot.
>
> **Follow-up:** *How do you check the unit file?* — `systemd-analyze verify myapp.service`.
