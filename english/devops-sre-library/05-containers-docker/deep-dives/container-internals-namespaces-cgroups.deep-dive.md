# Deep Dive: Container Internals — Namespaces & cgroups

## Building a "Container" by Hand

To genuinely understand what `docker run` does under the hood, constructing a minimal container manually using raw Linux primitives is the clearest teaching exercise.

```bash
# 1. Create a new set of namespaces and exec a shell into them
unshare --pid --net --mount --uts --ipc --fork /bin/bash

# Inside this shell, we're now in new PID/network/mount/UTS/IPC namespaces,
# but still sharing the host's root filesystem and cgroup.

# 2. Set a new hostname (isolated by the UTS namespace, doesn't affect the host)
hostname my-container

# 3. Mount a new /proc so PID-namespace-aware tools work correctly
mount -t proc proc /proc

# 4. Without a new root filesystem, we're still seeing the host's files —
# a real container uses pivot_root or chroot to switch to the image's filesystem
```

This demonstrates the core insight — namespaces alone give you PID/network/hostname isolation, but a container also needs:

| Ingredient | Provides | Supplied by |
|---|---|---|
| Namespaces | Isolated *visibility* | `unshare` (or `runc`) |
| Distinct root filesystem | The image's files instead of the host's | `pivot_root`, which `runc` performs using the extracted image layers mounted via overlayfs |
| cgroups | Constrained *consumption* (resource limits) | Not provided by `unshare` alone |

> **Key insight:** namespaces + cgroups + a chrooted filesystem, together, are what `runc` actually assembles when Docker/containerd ask it to start a container.

---

## PID Namespace: The "Container Has Its Own PID 1" Illusion

```bash
docker run alpine ps aux
# PID   USER     TIME  COMMAND
#   1   root     0:00  ps aux
```

Inside the container's PID namespace, the first process created is PID 1 — but on the host, that same process has an entirely different, ordinary PID:

```bash
docker inspect --format '{{.State.Pid}}' <container-id>   # the host-side PID
ps -p <host-pid> -o pid,ppid,pidns   # (on systems with pidns column support) confirms it's a different PID namespace
```

PID 1 inside a namespace has special kernel responsibilities inherited from traditional Unix init semantics:

- **Orphan reaper** — the default target for orphaned processes within that namespace; any process whose parent dies gets reparented to namespace-PID-1, not the host's PID 1.
- **Default signal handling is disabled for PID 1** unless the process explicitly installs a handler — PID 1's default disposition for most signals is to ignore them, a kernel-level special case that doesn't apply to any other PID.
- **Consequence** — a bare application (or worse, a shell script) running directly as PID 1 often *ignores* `SIGTERM` entirely, forcing `docker stop` to always wait the full grace period before `SIGKILL`.

```bash
docker run --init alpine sleep 100    # --init injects a minimal init process as PID 1, properly forwarding signals
```

`--init` (backed by `docker-init`, a `tini`-based binary shipped with Docker Engine and used by the daemon) makes the injected PID 1 a tiny, correct init implementation that:

- forwards signals to the real application process (running as PID 2+) — fixes `SIGTERM` being ignored;
- reaps zombie children — fixes zombies accumulating from any child processes the application spawns.

---

## Mount Namespace and the Root Filesystem Switch

```bash
# What runc effectively does (simplified) to set up a container's filesystem:
mount --bind /var/lib/containers/my-container/rootfs /mnt/newroot
cd /mnt/newroot
mkdir -p old_root
pivot_root . old_root
cd /
umount -l old_root       # detach the old root, now inaccessible from within the namespace
rmdir old_root
```

| | `pivot_root` (preferred by container runtimes) | `chroot` |
|---|---|---|
| Mechanism | Atomically swaps the process's root filesystem | Changes the apparent root, not the *kernel's* notion of the process's root in as strong a way |
| Old root | Completely unreachable from within the new mount namespace | Well-known to be escapable with sufficient privilege |
| Boundary strength | Materially stronger when combined with a mount namespace | Weaker |

The actual filesystem the container sees is an overlayfs mount (see `01-linux-systems/deep-dives/filesystems-internals`) combining the image's read-only layers with a writable upper layer unique to that container instance — this is why multiple containers from the same image share the same underlying read-only layer data on disk (deduplicated, single copy) while each maintains independent writable state.

---

## cgroups: What Actually Enforces the Limits

```bash
# cgroup v2 — find a running container's cgroup
cat /proc/<container-pid>/cgroup
# Typically something like: 0::/system.slice/docker-<container-id>.scope

ls /sys/fs/cgroup/system.slice/docker-<container-id>.scope/
cat /sys/fs/cgroup/system.slice/docker-<container-id>.scope/memory.max
cat /sys/fs/cgroup/system.slice/docker-<container-id>.scope/memory.current
cat /sys/fs/cgroup/system.slice/docker-<container-id>.scope/cpu.max
cat /sys/fs/cgroup/system.slice/docker-<container-id>.scope/cpu.stat
```

When Docker/containerd create a container with `--memory=512m --cpus=1.5`:

1. `runc` writes these values directly into the cgroup's control files before (or as part of) starting the container process.
2. The container process is then simply a normal Linux process that happens to be a member of this cgroup.
3. The kernel enforces the limits identically to how it would for any other cgroup member, with zero container-specific kernel code involved.

> **Key insight:** this is the concrete mechanism behind "containers are just processes with limits" — there is no container-aware code path in the kernel; `runc` configures standard kernel primitives (namespaces for visibility, cgroups for limits) and the kernel treats the resulting process exactly like any other.

**The memory limit enforcement path**:

1. As the cgroup's `memory.current` approaches `memory.max`, the kernel's memory reclaim logic for that cgroup becomes increasingly aggressive — reclaiming page cache attributable to that cgroup specifically, not system-wide.
2. If reclaim cannot free enough to satisfy an allocation, the cgroup's own OOM killer (distinct from the system-wide OOM killer, see `01-linux-systems`) selects a process *within that cgroup* to kill.
3. The container exits and Kubernetes reports `OOMKilled` — without affecting any other container or the host. On cgroup v2 the kubelet (1.28+) sets `memory.oom.group`, so all processes in that container are killed together unless `singleProcessOOMKill` is enabled.

---

## CPU cgroup: Quota, Period, and the Throttling Math

```
cpu.max = "150000 100000"
```

This means: in every 100ms period (the second number), this cgroup's processes may consume at most 150ms of *aggregate* CPU time across all cores (the first number) — equivalent to 1.5 full CPU cores if fully parallelized, but critically, this is a hard ceiling *per period*, not a smoothed average over a longer window.

**Worked example of throttling despite "low average" utilization**:

- **Limit** — `cpu.max = "50000 100000"` (0.5 CPU).
- **Burst** — within a single 100ms period, the process briefly spawns enough concurrent work to consume 50ms of CPU time in the first 20ms of the period (a legitimate burst, e.g. handling a batch of incoming requests simultaneously).
- **Result** — it is throttled — prevented from running at all — for the remaining 80ms of that period.
- **Dashboard view** — CPU usage averaged over a full second might look like 30%, well under its 50% nominal limit.

```
period (100ms): |█████ 50ms used in first 20ms █████|······· throttled 80ms ·······|
```

> **Key insight:** the period-level hard ceiling, not the longer-window average, is why cgroup CPU throttling causes tail-latency spikes that don't correlate with dashboards showing average CPU over 1-minute or longer windows — the throttling event and its damage happen and resolve entirely within a single 100ms window, invisible at coarser monitoring granularity.

```bash
cat /sys/fs/cgroup/.../cpu.stat
# nr_periods 50000
# nr_throttled 1823
# throttled_usec 94210000
```

`nr_throttled / nr_periods` gives the fraction of scheduling periods where this specific cgroup hit its ceiling and was throttled — this ratio, not raw CPU percentage, is the correct signal for diagnosing cgroup-induced latency issues (see the linux-performance deep-dive for a full worked diagnostic example).

---

## User Namespaces and Rootless Containers

A user namespace maps UID/GID ranges between the namespace's view and the host's view — a process can be UID 0 (root) *inside* its user namespace while being an unprivileged, ordinary UID on the host, meaning even a full container "root" compromise cannot escalate to genuine host root privilege (the mapped UID simply has no special privilege on the host side).

```bash
cat /proc/<pid>/uid_map
#          0     100000      65536
# (UID 0-65535 -> host 100000-165535: the userns-remap layout; rootless engines map UID 0 to your own UID)
```

**Rootless Docker/Podman** run the entire container engine itself as an unprivileged user, using user namespaces for every container it manages.

- **Benefit** — closes an entire class of container-escape-to-host-root vulnerabilities that exist when the container daemon itself runs as root (the traditional Docker daemon model).
- **Cost** — some functionality that genuinely requires host-level privilege is unavailable or needs workarounds in rootless mode:
  - binding ports below 1024 without additional capability grants;
  - certain storage driver optimizations;
  - some networking configurations.

---

## Why Container Escapes Happen Despite All This

Given namespaces + cgroups + (optionally) user namespaces, container escapes still occur through several well-documented mechanism classes:

1. **Shared kernel vulnerabilities**: a kernel bug exploitable from within a namespace (e.g. certain Dirty COW-class vulnerabilities, io_uring-related CVEs) can allow a process to affect the host directly, because ultimately every container shares one kernel attack surface — this is the fundamental isolation weakness relative to VMs' hardware-enforced boundary.
2. **Excessive capabilities/privileged mode**: `--privileged` or broad `--cap-add` grants (especially `CAP_SYS_ADMIN`, often called "the new root" due to how much it enables) can allow direct manipulation of host resources from within the container.
3. **Mounted host paths with write access**: bind-mounting sensitive host directories (`/`, `/etc`, the Docker socket `/var/run/docker.sock`) into a container exposes the host to any compromised process in that container.
   - Host directories — direct host filesystem access.
   - Docker socket — full control over the host's Docker daemon, and therefore the ability to launch new, unrestricted privileged containers.
   - Mounting the Docker socket is a particularly common and particularly dangerous anti-pattern seen in CI/CD tooling that needs to "build images from within a container."
4. **Misconfigured user namespace mapping or namespace sharing** (`--pid=host`, `--net=host`, `--ipc=host`) intentionally removes specific isolation boundaries for functional reasons (debugging, performance) but correspondingly removes the security benefit of that specific namespace for the lifetime of that container.
