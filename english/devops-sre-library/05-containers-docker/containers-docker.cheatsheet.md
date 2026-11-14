# Containers & Docker — Cheatsheet

## Container vs VM

| | Container | VM |
|---|---|---|
| Isolation | Namespaces + cgroups | Hypervisor |
| Kernel | Shared with host | Own kernel |
| Startup | ms-seconds | seconds-minutes |
| Isolation strength | Weaker | Stronger |

## Docker Architecture Stack

```
docker CLI -> dockerd -> containerd -> runc (OCI runtime)
```

## Bind Mount vs Named Volume vs tmpfs

| | Bind mount | Named volume | tmpfs |
|---|---|---|---|
| Location | Arbitrary host path | Docker-managed | RAM only |
| Persists past container | Yes (host path) | Yes (Docker-managed) | No |

## Docker Network Drivers

| Driver | Behavior |
|---|---|
| bridge (default) | Private NAT'd network, no auto-DNS unless user-defined |
| host | Shares host network namespace entirely |
| none | No networking |
| overlay | Multi-host (Swarm), VXLAN |
| macvlan | Own MAC, appears as distinct physical device |

## Docker vs containerd vs CRI-O

| | Docker | containerd | CRI-O |
|---|---|---|---|
| Scope | Full platform (build+CLI+API) | Lifecycle only | K8s-only, minimal |
| K8s runtime today | No (dockershim removed 1.24) | Most common | OpenShift default |

## Resource Limit Flags

| Flag | Effect |
|---|---|
| `--memory` | Hard cap, OOM-killed on exceed |
| `--memory-swap` = `--memory` | Disables swap |
| `--cpus` | CFS quota/period ratio |

## Security Flags

| Flag | Effect |
|---|---|
| `--read-only` | Read-only root filesystem |
| `--cap-drop=ALL --cap-add=X` | Minimal capability set |
| `--security-opt=no-new-privileges` | Block setuid escalation |
| `--privileged` | Grants nearly all capabilities + host devices — avoid |

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `docker info` | Daemon info: storage driver, cgroup version |
| `docker system df` | Disk usage breakdown |
| `docker system prune -a` | Remove unused images/containers/networks |
| `docker image history <img>` | Layer-by-layer size breakdown |
| `docker volume inspect <vol>` | Host-side storage location |
| `trivy image <img>` | Vulnerability scan |

## Compose `depends_on`

`depends_on` alone waits for container start, NOT app readiness. Use `condition: service_healthy` + a `healthcheck` for true readiness gating.

## Numbers Worth Memorizing

| Item | Value |
|---|---|
| CFS default period | 100ms |
| dockershim removed | Kubernetes 1.24 |

## Gotchas (one-liners)

- `RUN` cache invalidates on ANY text change to the instruction, not semantic change — order Dockerfile least-to-most frequently changing.
- `COPY . .` before dependency install busts cache on every code change.
- Default bridge network has NO auto-DNS by container name — only user-defined bridges do.
- Named volumes survive `docker rm`/`docker rmi` — use `docker volume rm` to actually delete data.
- Deleted files in a later layer still bloat image size (earlier layer bytes remain) — combine install+cleanup in one RUN, or use multi-stage builds.
- PID 1 without signal forwarding (no tini/dumb-init) → `docker stop` always hits full timeout before SIGKILL.
- `ADD` auto-extracts tars and fetches URLs — prefer `COPY` unless you need that behavior.
