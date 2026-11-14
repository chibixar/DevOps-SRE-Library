# Deep Dive: Container Escape Vulnerabilities

## Why Escapes Are Possible At All

Every container escape vector ultimately exploits the same structural fact: containers share one kernel with the host (see Tier 1's VM comparison table).

| | Container isolation | VM isolation |
|---|---|---|
| Nature | Kernel-enforced *policy* | Hardware-enforced *boundary* (hypervisor) |
| Mechanisms | Namespaces restrict visibility, cgroups restrict consumption, capabilities restrict privileged operations | Hypervisor |

> **Key insight:** every vector below is a variation on "something granted this container more access to the single shared kernel/host than the isolation policy was supposed to allow."

---

## Vector 1: Privileged Mode

```bash
docker run --privileged -it alpine sh
```

`--privileged` grants essentially the full Linux capability set, disables the default seccomp/AppArmor confinement profiles, and gives the container direct access to host devices (`/dev/*`). A privileged container can, among other things, directly access host block devices:

```bash
# inside a --privileged container
fdisk -l                          # lists the HOST's actual disk devices, not just container-visible ones
mkdir /mnt/hostfs
mount /dev/sda1 /mnt/hostfs        # mounts the host's real root filesystem, fully read-write, inside the container
chroot /mnt/hostfs                # now operating as root in the actual host filesystem
```

**Why this matters:**

- **Not "root inside the container"** — that's the default anyway without a `USER` directive.
- **What it actually does** — removes the kernel-level restrictions that would otherwise prevent that root user from reaching host devices/capabilities at all.
- **Common misuse** — reached for surprisingly often as a lazy fix for "my container can't access this device", when a narrow `--device` + specific `--cap-add` would achieve the same functional result without blanket exposure.

---

## Vector 2: Docker Socket Mount — "The Keys to the Host"

```bash
docker run -v /var/run/docker.sock:/var/run/docker.sock -it docker:cli sh
```

Mounting the host's Docker socket into a container gives that container's process the ability to issue **any** Docker API command the host's `dockerd` will accept — including launching brand new, arbitrary containers with `--privileged` and host bind mounts, which is a full, direct path to host root, entirely independent of any vulnerability in the mounted-socket container itself.

**Worked example — escalation walkthrough:**

1. Attacker gains code execution inside a CI runner container that was configured with `-v /var/run/docker.sock:/var/run/docker.sock` (an extremely common pattern for "build Docker images from within a CI job container" — the so-called Docker-outside-of-Docker pattern).
2. From inside that container, the Docker CLI (or raw `curl --unix-socket /var/run/docker.sock`) is fully functional, talking to the **host's** `dockerd` as if issued from the host itself — the socket mount doesn't create an isolated/sandboxed Docker API view; it's the real host daemon's real control socket.
   ```bash
   docker -H unix:///var/run/docker.sock ps
   # shows every container running on the HOST, not just this one
   ```
3. Attacker issues a new container run request with the host's root filesystem bind-mounted and `--privileged`:
   ```bash
   docker -H unix:///var/run/docker.sock run --rm -it --privileged -v /:/hostfs alpine chroot /hostfs sh
   ```
4. This command is processed by the host's real `dockerd` (root-privileged by default), which happily creates a brand-new privileged container with the *entire host root filesystem* bind-mounted and accessible — `chroot /hostfs sh` now provides a shell with full read-write access to every file on the host, including `/etc/shadow`, SSH host keys, and anything else on disk.
5. **Full host compromise achieved** — not through any kernel vulnerability or namespace escape technique at all, simply through legitimate, fully-authorized use of an API socket that should never have been exposed to that container in the first place.

**Hardening:**

- Never mount `/var/run/docker.sock` into untrusted or even semi-trusted containers.
- If "build images from inside CI" is the actual requirement, use a rootless, daemonless builder that doesn't grant full daemon control as a side effect of granting build capability:
  - rootless BuildKit;
  - Buildah;
  - `docker buildx` with a remote BuildKit instance reached over a narrowly-scoped TCP/TLS endpoint, not the raw root socket. (Kaniko, once the usual answer, was archived in 2025.)

---

## Vector 3: Shared Kernel Vulnerabilities

A kernel bug reachable from inside a namespace-confined process — not a container-specific bug, but a genuine kernel vulnerability exploitable regardless of namespace boundaries — bypasses the entire isolation model, because namespaces/cgroups are themselves kernel features implemented in the same kernel the bug lives in.

Notable real-world classes:

- **Dirty COW/Dirty Pipe-style memory-corruption primitives** — arbitrary file overwrite from within a container, reaching host-visible files via procfs tricks.
- **`io_uring`-related privilege escalation CVEs.**
- **cgroup-release-agent abuse** — writing to `release_agent` in a cgroup v1 hierarchy to get the kernel to execute an attacker-controlled script with host-level privilege when the cgroup becomes empty.

**Why this matters:** this is the fundamental, structural argument for stronger isolation (gVisor, Kata Containers — see `container-runtime-architecture-runc-containerd.deep-dive.md`) for genuinely untrusted multi-tenant workloads.

- No amount of careful capability/namespace configuration eliminates the shared-kernel attack surface itself.
- It only reduces the *number* of privileged operations available to an attacker who hasn't yet found a kernel bug — not the *existence* of that remaining shared-kernel risk.

---

## Vector 4: `CAP_SYS_ADMIN` Abuse

`CAP_SYS_ADMIN` is frequently called "the new root" because it alone grants a huge, loosely-defined grab-bag of operations:

- mounting filesystems;
- modifying namespaces;
- certain `ioctl()` operations with historically under-scoped permission checks.

A container granted `CAP_SYS_ADMIN` without full `--privileged` can often still mount arbitrary filesystems — including re-mounting a previously read-only path as read-write, or mounting a cgroup filesystem with permissive options enabling the release-agent technique above.

> **Key insight:** capability grants need to be evaluated individually and skeptically, not just checked against a binary "privileged or not" flag.

```bash
docker run --cap-add=SYS_ADMIN -it alpine sh
capsh --print                      # inside the container, confirms actual effective capability set
```

**Gotcha:** `docker inspect` and Kubernetes `securityContext.capabilities.add` both make it trivial to grant `SYS_ADMIN` as "just one more capability" in a list — treat any request for this specific capability as requiring the same scrutiny as a `--privileged` request, not a routine capability addition.

---

## Vector 5: Namespace Sharing with the Host (`--pid=host`, `--net=host`, `--ipc=host`)

Each of these intentionally removes one specific isolation boundary:

| Flag | Boundary removed | Exposure |
|---|---|---|
| `--pid=host` | PID namespace | Container sees (and, with sufficient capability, can signal/kill) every host process, not just its own |
| `--net=host` | Network namespace | Network isolation eliminated entirely (covered in the networking deep-dive) |
| `--ipc=host` | IPC namespace | Shares System V IPC and POSIX shared memory segments with the host — has historically enabled reading sensitive data left in shared memory by unrelated host processes |

```bash
docker run --pid=host -it alpine sh
ps aux    # shows every process on the HOST, not just this container's own PID namespace
```

**Why this matters:** these flags are frequently added for legitimate debugging/monitoring tooling (a container needing to observe host-level process activity, e.g. certain security/observability agents).

- The hardening takeaway isn't "never use these".
- It is: treat any container requesting them as requiring the same security review rigor as `--privileged`, scoped to exactly the one namespace actually needed, for exactly the workload that genuinely requires it.

---

## Hardening Checklist Mapped to Each Vector

| Vector | Hardening |
|---|---|
| `--privileged` | Never use in production; replace with narrowly scoped `--cap-add`/`--device` |
| Docker socket mount | Never mount into untrusted containers; use daemonless builders for CI image-building needs |
| Shared kernel CVEs | Keep host kernel patched; use gVisor/Kata for genuinely untrusted multi-tenant workloads; enable seccomp (default profile blocks many of the syscalls these CVEs rely on) |
| `CAP_SYS_ADMIN` | Treat as privileged-equivalent in review; drop all capabilities by default (`--cap-drop=ALL`) and add back only what's specifically needed |
| `--pid=host`/`--net=host`/`--ipc=host` | Scope to specific, reviewed workloads only; never as a default/lazy fix for an unrelated problem |

See `rootless-containers-deep-mechanics.deep-dive.md` for the complementary defense of removing the always-root daemon from the equation entirely, which closes an entire class of these escalation paths regardless of individual flag hygiene.
