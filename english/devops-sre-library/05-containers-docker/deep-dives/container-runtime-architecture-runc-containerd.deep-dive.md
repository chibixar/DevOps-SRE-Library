# Deep Dive: Container Runtime Architecture — runc & containerd

## Two Specifications, Not One

"OCI" (Open Container Initiative) is frequently treated as a single spec, but it actually defines two separate, independently versioned specifications that solve different problems:

| Spec | Defines | Reference implementation |
|---|---|---|
| **OCI Image Spec** | The on-disk/registry format of an image — manifest JSON, layer tarballs, config blob, content-addressed digests | `containerd`'s image store, any OCI-compliant registry |
| **OCI Runtime Spec** | The `config.json` schema describing *how to run* an already-unpacked bundle (namespaces, cgroups, mounts, capabilities) and the lifecycle state machine (`create`/`start`/`kill`/`delete`) a runtime must implement | `runc` |

**Why this matters:**

- **Independent compliance** — a tool can be fully OCI Image Spec compliant (Buildah, Kaniko, Docker's builder) without implementing any part of the Runtime Spec, and vice versa.
- **`runc` never parses a Dockerfile or a registry manifest** — by the time `runc` is invoked, something upstream (containerd's `snapshotter` + `differ`) has already unpacked the image's layers into a flat root filesystem and generated a Runtime Spec `config.json` bundle.

> **Key insight:** conflating the two specs is a common interview-level mistake — "OCI-compliant" is meaningless without saying *which* spec.

---

## The Full Call Chain

```
docker CLI
  -> dockerd (REST API, build, networking, volumes)
     -> containerd (gRPC, image pull/unpack, container lifecycle, metadata/snapshots)
        -> containerd-shim-runc-v2 (one long-lived shim process PER container)
           -> runc (short-lived CLI invocation, exits after setup)
              -> clone(CLONE_NEWPID|CLONE_NEWNET|CLONE_NEWNS|CLONE_NEWUTS|CLONE_NEWIPC|...)
              -> write cgroup control files (memory.max, cpu.max, ...)
              -> pivot_root() into the unpacked image rootfs
              -> execve("/entrypoint-binary", argv, envp)
```

`runc` is deliberately a thin, short-lived process:

1. It is invoked.
2. It constructs the namespaces/cgroups/mounts described in `config.json`.
3. It execs the container's actual entrypoint in place of itself — replacing its own process image via `execve`, not forking a child it then babysits.
4. The `runc` CLI invocation returns control to its caller.

> **Key insight:** **`runc` itself is not running while your container runs** — after the `execve` call, the PID that was `runc` *is* your application process (same PID, new program image).

---

## Why the Shim Exists: Surviving a containerd Restart

If `runc` exits immediately after `execve`, something must still be the parent process reaping the container's exit code, holding its stdio streams, and reporting status back to containerd — that something is `containerd-shim-runc-v2`, which stays running for the container's entire lifetime (one instance per container; for CRI pods, one shim normally serves the whole pod).

**Gotcha:** the shim is intentionally *not* a child of `containerd`'s own process tree in the way you'd expect — it's re-parented (via double-fork plus explicit detachment) so that **restarting or even crashing the `containerd` daemon does not kill running containers**.

- **Why it's the key design property** — `systemctl restart containerd` (or a containerd crash/OOM) does not take down every running pod on the node.
- **How** — the shims, and the containers below them, are structurally independent processes; containerd merely reconnects to them once it comes back up and re-attaches to the existing shim sockets.
- **Without the shim** — `containerd` would need to be the direct parent of every container process, so any daemon restart would orphan-then-kill the entire node's workload.
- **Scale impact** — unacceptable at Kubernetes scale: a node running 40 pods would have all 40 restart simultaneously on every containerd upgrade.

```bash
ps -ef | grep containerd-shim
# root  18422  1  containerd-shim-runc-v2 -namespace k8s.io -id <container-id> -address /run/containerd/containerd.sock
# note PPID is 1 (reparented to init), not containerd's PID
```

---

## Worked Example: Tracing `docker run nginx` to the Final `execve`

1. `docker run -d --name web nginx` — CLI sends a REST request to `dockerd` over the Unix socket (`/var/run/docker.sock`).
2. `dockerd` resolves the image reference, checks its local image store, and (if absent) pulls and unpacks the layers. Where this happens depends on the image store: with the containerd image store (default for fresh installs since Engine 29.0) containerd's content store and `overlayfs` snapshotter do it; with the classic `overlay2` graph driver `dockerd` manages the layers itself (see `image-layer-caching.deep-dive.md`).
3. `dockerd` calls containerd's gRPC `Containers` and `Tasks` services: `Create` (build the OCI bundle: rootfs path + generated `config.json`), then `Start`.
4. containerd's task service forks a new `containerd-shim-runc-v2` process for this specific container, passing it the bundle path.
5. The shim execs `runc create <container-id>` as a subprocess, pointing at the bundle.
6. `runc create`:
   - performs the `clone()` call establishing the new namespaces;
   - writes the cgroup v2 control files (`memory.max`, `cpu.max`, `pids.max`) under `/sys/fs/cgroup/system.slice/docker-<id>.scope/`;
   - sets up the mount namespace via `pivot_root`;
   - then **pauses**, waiting in a "created" state — the process exists but hasn't exec'd the real entrypoint yet.
   - This two-phase create/start split lets Kubernetes-style orchestration set up a sandbox before committing to start, notably used for pause-container/pod-sandbox setups in CRI.
7. `runc start <container-id>` (a separate, second invocation) signals the paused process to proceed, which performs the final `execve("/docker-entrypoint.sh", ...)` — at this instant, the PID that housed the waiting `runc init` process becomes `nginx`'s own entrypoint process (PID 1 inside the container's PID namespace, some ordinary PID on the host).
8. `runc start` exits. The shim is now the sole long-lived supervisor: it holds nginx's stdout/stderr file descriptors (feeding Docker's logging driver), waits on the process via `waitpid()`, and reports the eventual exit code back to containerd (and from there to `dockerd`, surfaced as the container's `State.ExitCode`).

**Why this matters for debugging:** it is `dockerd` that writes what `docker logs` shows: the shim passes stdout/stderr through FIFOs, and `dockerd` reads them and runs the logging driver. By default stopping the daemon also stops containers; only with `live-restore` do they keep running, output waiting in the FIFO (64K by default) until the daemon returns, and a full buffer blocks further logging.

---

## CRI: Kubernetes Doesn't Talk to Docker at All

Kubernetes nodes running `containerd` (the overwhelming majority post-dockershim-removal, see Tier 1) have the kubelet talk directly to containerd's **CRI (Container Runtime Interface)** plugin via gRPC — `dockerd` is not in the picture at all on such nodes.

```
kubelet -> containerd (CRI plugin) -> containerd-shim-runc-v2 -> runc
```

- **One layer shorter** than the Docker Desktop/CLI chain above.
- **Same restart survival** — a pod's container processes survive a `containerd` restart on a Kubernetes node exactly as described above.
- **Operational payoff** — the shim-per-container model makes rolling restarts of the node's container runtime a non-event for already-running workloads.

```bash
crictl ps                      # CRI-level container list, bypasses dockerd entirely
crictl inspect <container-id>  # shows the runtime spec bundle path and PID
```

---

## Alternative OCI Runtimes: Why `runc` Isn't the Only Option

Because the Runtime Spec is a well-defined interface, several drop-in alternatives to `runc` exist, selectable via containerd's `runtime_type`/`RuntimeClass` in Kubernetes:

- **`gVisor` (`runsc`)**: intercepts syscalls in a userspace sandbox kernel rather than letting the container talk to the host kernel directly — trades some syscall-path performance for a materially stronger isolation boundary against kernel-vulnerability-class escapes (see `container-escape-vulnerabilities.deep-dive.md`).
- **`Kata Containers`**: runs each container inside a lightweight VM (its own kernel), implementing the same OCI Runtime Spec interface so it's a transparent swap from the orchestrator's point of view, at the cost of VM-level startup latency and per-container memory overhead.

**Gotcha:** `RuntimeClass` in Kubernetes lets different pods on the same node use different runtimes simultaneously (e.g. untrusted multi-tenant workloads on `gVisor`, trusted internal services on plain `runc`) — this is frequently the actual mechanism behind "sandboxed" pod claims in multi-tenant clusters, not a namespace-only isolation story (see `multi-tenancy-isolation-models.deep-dive.md`).
