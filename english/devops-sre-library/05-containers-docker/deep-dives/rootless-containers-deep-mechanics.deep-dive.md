# Deep Dive: Rootless Containers — Deep Mechanics

## The Core Problem Rootless Mode Solves

The traditional Docker model runs `dockerd` as root, meaning every container — regardless of what `USER` directive the image sets — is ultimately created and managed by a root-privileged daemon process.

- **Risk** — a vulnerability in `dockerd` itself, or a misconfiguration granting excess container capability, has a direct path to genuine host root.
- **Rootless mode** (rootless Docker/Podman) — runs the **entire container engine**, not just the containers, as an unprivileged user.
- **Guarantee** — even a complete compromise of the engine process never has more privilege on the host than that unprivileged user already had.

**Why this matters:** a categorically different guarantee than "running the process inside the container as non-root via `USER`" (covered in the Tier 1 file).

| | `USER` non-root in the image | Rootless engine |
|---|---|---|
| Protects against | In-container privilege escalation | What a *broken container boundary* can reach |
| Assumes | The container boundary itself holds | Nothing — there was never a root-privileged process on the host side to escalate into in the first place |

---

## User Namespaces: the Core Primitive

A user namespace remaps a *range* of UIDs/GIDs between "inside the namespace" and "on the host" — a process can genuinely be UID 0 from its own perspective (and from the perspective of any code running inside the same user namespace, including the kernel's own namespace-aware permission checks for that namespace) while holding an ordinary, unprivileged UID from the host's perspective.

```bash
cat /proc/<pid>/uid_map
#          0       1000          1
#          1     100000      65536
# container UID 0   -> host UID 1000 (the user who runs the engine)
# container UID 1   -> host UID 100000
# container UID 65536 -> host UID 165535
```

These two mapping lines are the entire trick — "root inside the container" is simply your own unprivileged UID on the host:

- **No extra privilege** — container root has no sudo rights and no special kernel capability grant on the host.
- **File ownership** — files created by "root" inside the container are owned by your UID on the host; files of other container users are owned by subordinate UIDs, which have no `/etc/passwd` entry.
- **Privileged operations fail** — binding a raw socket, loading a kernel module, modifying another user's files fail exactly as for any other unprivileged process.
- **Why** — the kernel's capability checks are evaluated against the *host* UID/capability set for operations that cross namespace boundaries.

---

## `newuidmap`/`newgidmap`: the setuid Bridge

An unprivileged user cannot, by themselves, write arbitrary UID mapping ranges into `/proc/<pid>/uid_map` for more than their own single UID — mapping a *range* (needed so the container sees a plausible 0-65535 UID space) requires delegated permission, configured once (by a real admin, with real root) via `/etc/subuid` and `/etc/subgid`:

```
# /etc/subuid
alice:100000:65536
```

This grants `alice` the right to map host UIDs 100000-165535 into any user namespace she creates. The actual mapping is then performed by `newuidmap`/`newgidmap` — small, deliberately minimal **setuid-root** helper binaries that read `/etc/subuid` to validate the requested mapping is one `alice` is actually entitled to, then perform the privileged `/proc/<pid>/uid_map` write on her behalf.

**Gotcha:** rootless containers are not purely "no privileged code involved anywhere" — there is still a small, audited, setuid-root binary in the path.

| Privileged component | Scope at root privilege |
|---|---|
| `newuidmap`/`newgidmap` (rootless) | Exactly one thing — validate-and-write a UID mapping |
| Always-root daemon (rootful) | An entire container engine's API surface |

> **Key insight:** minimizing the *size* of privileged code rather than eliminating it entirely is a recurring theme in rootless/sandboxed design generally — a good interview-level nuance to volunteer.

---

## Rootless Networking: Why It Can't Just Use a Bridge

Normal Docker networking (the `bridge` driver) requires creating virtual ethernet pairs, attaching them to a bridge device, and programming iptables NAT rules — all genuinely privileged kernel operations unavailable to an unprivileged process. Rootless mode instead runs a **userspace network stack** that requires zero special privilege, at a real performance cost:

- **pasta** (Podman's default), **slirp4netns** and **VPNKit**: userspace network programs that the container's network namespace connects to through an unprivileged TUN/TAP device — packets in and out of the namespace are processed by a userspace program, not forwarded purely inside the kernel.
- **RootlessKit**: the framework rootless Docker uses to orchestrate this, including port exposure via a userspace forwarder (Podman uses its own `rootlessport`, or pasta's forwarding).

**Why this matters:** userspace network emulation has measurably higher latency and lower throughput than kernel-native bridge networking — every packet crosses a userspace/kernel boundary transition that native bridging avoids.

- **Real trade-off** — genuine, not theoretical; why rootless mode is generally not the default recommendation for high-throughput production container networking despite its security benefits.
- **Where it's adopted** — CI runners, developer workstations, and genuinely untrusted multi-tenant build environments, where the security property matters more than raw network throughput.

---

## The Specific Limitations

| Limitation | Root cause |
|---|---|
| Cannot bind ports below 1024 without extra config | Binding privileged ports is a capability (`CAP_NET_BIND_SERVICE`) check against the *host* UID on the real host-side bind(), which is done by an unprivileged forwarder (RootlessKit for Docker; `rootlessport` or pasta for Podman); an ordinary host UID doesn't have it by default |
| Some storage drivers (`overlay2` in certain kernel/config combos) don't work rootless | overlayfs historically required privileged mount() in older kernels; modern kernels (5.11+) support unprivileged/user-namespaced overlay mounts, but older distro kernels fall back to the slower `fuse-overlayfs` |
| `--net=host` grants no host privilege, and its meaning differs per engine | Rootless Podman shares the real host network namespace, but ports below 1024 stay restricted; in rootless Docker before 29.5 "host" meant RootlessKit's namespace, so ports were not reachable from the real host (29.5+ can share the real one) |
| Cgroup v1 limitations | Cgroup v1 delegation to unprivileged users is poorly supported; rootless cgroup resource limits generally require cgroup v2 with systemd user-session delegation |

---

## Worked Example: Debugging a Rootless Container Failing to Bind Port 80

**Symptom:** `podman run -p 80:80 nginx` (rootless) fails with a `permission denied` bind error for port 80. With pasta (the rootless default) the error comes from pasta; on a rootless bridge network it is the more explicit `Error: rootlessport cannot expose privileged port 80, you can add 'net.ipv4.ip_unprivileged_port_start=80' to /etc/sysctl.conf...`. Worth walking through *why* it occurs and the actual fix options.

1. **Confirm this is the privileged-port issue specifically, not a generic networking failure**: the `rootlessport` message names the exact sysctl, which is the fast path — otherwise, reproduce directly: `podman run -p 8080:80 nginx` (an unprivileged host-side port) should succeed immediately, confirming the container and image are fine and the issue is purely the privileged host port.
2. **Root cause**:
   - `net.ipv4.ip_unprivileged_port_start` is a host kernel sysctl controlling the lowest port number an unprivileged process may `bind()`.
   - Default is 1024 — ports 0-1023 are reserved for privileged processes system-wide, independent of containers entirely.
   - Podman's userspace port forwarder (pasta, or `rootlessport` on a bridge network), which performs the actual `bind(0.0.0.0:80)` on the host side to forward traffic into the container's namespace, is itself an ordinary unprivileged process and is subject to this exact same kernel check.
3. **Fix option A (host-level, requires real root, changes host-wide behavior)**:
   ```bash
   sudo sysctl net.ipv4.ip_unprivileged_port_start=80
   # persist: echo "net.ipv4.ip_unprivileged_port_start=80" | sudo tee -a /etc/sysctl.conf
   ```
   This lowers the privileged-port floor for the *entire host*, not just this container — a legitimate but non-trivial hardening trade-off to flag before applying on a shared/multi-tenant host.
4. **Fix option B (rootless Docker only, no host-wide sysctl change)**: grant the specific capability to the `rootlesskit` binary via `setcap`, then restart the rootless daemon:
   ```bash
   sudo setcap cap_net_bind_service=ep $(which rootlesskit)
   ```
   This is narrower than lowering a host-wide kernel floor, but it does **not** help the Podman case above: Podman forwards ports with its own `rootlessport` (or pasta), not the `rootlesskit` binary.
5. **Fix option C (avoid the problem entirely)**:
   - Bind the container to an unprivileged host port (`-p 8080:80`).
   - Put a privileged, intentionally-root reverse proxy in front of it — nginx/HAProxy on the host, or a Kubernetes Service/Ingress in a cluster context.
   - In most real deployments, nothing inside the rootless container layer should need to bind port 80 directly at all — the actual internet-facing bind happens at the load balancer/ingress layer, not the application container itself.

| Fix | Requires | Scope |
|---|---|---|
| A — lower `ip_unprivileged_port_start` | Real root | Entire host |
| B — `setcap` on rootlesskit (rootless Docker only) | Real root (once) | One binary, one capability |
| C — unprivileged host port + front proxy | Nothing on the rootless side | Architecture-level |

**Why this matters:** engineers unfamiliar with rootless mechanics frequently reach for "just make it privileged" (`--privileged`, or switching back to rootful mode entirely), discarding the entire security benefit rootless mode was adopted for.

> **Key insight:** the actual fix is almost always one of the narrow options above that applies to your engine, each of which preserves the no-root-daemon guarantee while unblocking the specific privileged-port operation.
