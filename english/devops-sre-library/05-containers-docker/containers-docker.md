# Containers & Docker

## Table of Contents
- [What a Container Actually Is](#what-a-container-actually-is)
- [Docker Architecture](#docker-architecture)
- [Images and Layers](#images-and-layers)
- [Dockerfile Best Practices](#dockerfile-best-practices)
- [Multi-Stage Builds](#multi-stage-builds)
- [Container Networking](#container-networking)
- [Storage & Volumes](#storage--volumes)
- [Resource Limits](#resource-limits)
- [Container Runtimes: Docker vs containerd vs CRI-O](#container-runtimes-docker-vs-containerd-vs-cri-o)
- [Docker Compose](#docker-compose)
- [Security](#security)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## What a Container Actually Is

A container is not a lightweight VM — it's a regular Linux process (or group of processes) with restricted visibility (namespaces) and bounded resource consumption (cgroups), running directly on the host kernel with no hypervisor layer.

- **No "container kernel"** — every container on a host shares that host's single kernel.
- **Consequence** — Linux containers cannot run a different OS kernel (e.g. a Windows container cannot run on a Linux host kernel without a VM layer underneath, as in Docker Desktop's architecture).

| | Container | Virtual Machine |
|---|---|---|
| Isolation boundary | Namespaces + cgroups (process-level) | Hypervisor (hardware-level) |
| Kernel | Shared with host | Own kernel per VM |
| Startup time | Milliseconds to low seconds | Tens of seconds to minutes |
| Density per host | High (shared kernel overhead is minimal) | Lower (full OS overhead per VM) |
| Isolation strength | Weaker (shared kernel attack surface) | Stronger (hardware-enforced boundary) |

See `01-linux-systems` for the full namespace/cgroup mechanics underlying this.

---

## Docker Architecture

```
docker CLI  --(REST API over Unix socket)-->  dockerd (daemon)
                                                  |
                                                  v
                                              containerd  (manages container lifecycle, image pull/storage)
                                                  |
                                                  v
                                              runc  (OCI runtime — actually creates namespaces/cgroups, execs the process)
```

| Component | Responsibility |
|---|---|
| `dockerd` | Image building, networking, volume management, the Docker API; delegates actual container lifecycle (create, start, stop) to `containerd` |
| `containerd` | Container lifecycle; invokes `runc` |
| `runc` | The reference OCI (Open Container Initiative) runtime implementation — low-level namespace/cgroup setup and process execution |

> **Key insight:** this layering is why `containerd` can run independently of Docker entirely — Kubernetes nodes commonly run bare `containerd` with no `dockerd` at all, since Kubernetes only needs the CRI (Container Runtime Interface) layer, not Docker's additional build/CLI/API surface.

```bash
docker info                      # daemon-level info: storage driver, cgroup version, runtime
docker system df                 # disk usage by images/containers/volumes/build cache
docker system prune -a           # remove unused images, containers, networks (careful — destructive)
```

---

## Images and Layers

A Docker image is a stack of read-only layers, each representing a filesystem diff from the layer below, assembled at runtime via a union filesystem (overlayfs — see `01-linux-systems/deep-dives/filesystems-internals`). Each `Dockerfile` instruction that modifies the filesystem (`RUN`, `COPY`, `ADD`) creates a new layer; metadata-only instructions (`ENV`, `LABEL`, `CMD`) don't create a filesystem layer but do add to the image's configuration.

```bash
docker image history myimage:latest       # layer-by-layer size/command breakdown
docker inspect myimage:latest             # full image metadata, including layer digests
```

**Gotcha:** layers are content-addressed and cached by Docker's build cache keyed on the instruction plus its inputs — but `RUN` caching is keyed on the instruction's *text*, not its semantic effect.

- **Text change, same effect** — `RUN apt-get update && apt-get install -y curl` with no actual package list changes still gets cache-invalidated if you add a single character anywhere in that line.
- **Same text, different effect** — identical `RUN` text reuses the cached layer even when running it again would give a different result: a week-old `apt-get update` layer keeps serving the old package lists until an earlier layer changes or you build with `--no-cache`.
- **Practical implication** — order Dockerfile instructions from least-frequently-changing to most-frequently-changing to maximize cache reuse across builds (see the image-layer-caching deep-dive for the full mechanics).

---

## Dockerfile Best Practices

```dockerfile
FROM node:24-slim AS base
WORKDIR /app

# Dependency installation first — changes less often than app code
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App code last — changes most often
COPY . .

# Run as non-root (the official node images ship a "node" user, UID 1000)
USER node

EXPOSE 3000
CMD ["node", "server.js"]
```

**Gotchas:**
- `COPY . .` before installing dependencies busts the dependency-install cache layer on every single code change, even though dependencies haven't changed — always copy dependency manifests (`package.json`, `requirements.txt`, `go.mod`) and install dependencies *before* copying the rest of the application source.
- `ADD` has extra behavior beyond `COPY` (automatic tar extraction, remote URL fetching) that's rarely what you actually want and can introduce unexpected behavior/security risk (fetching from a URL at build time without integrity verification) — `COPY` is preferred unless you specifically need `ADD`'s extraction behavior.
- Running as root inside the container (the default if `USER` is never set) means a container breakout or a vulnerability in the containerized process has root privileges *within the container's namespace*, which combined with certain misconfigurations (privileged mode, mounted host paths, excessive capabilities) can escalate to host-level compromise — always set a non-root `USER`.

---

## Multi-Stage Builds

Multi-stage builds separate the build environment (compilers, build-time dependencies, source code) from the final runtime image, copying only the compiled artifact across the stage boundary — dramatically reducing final image size and attack surface (no compiler, no build tools, no source code in the shipped image).

```dockerfile
FROM golang:1.27 AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /app ./cmd/server

FROM gcr.io/distroless/static-debian13
COPY --from=builder /app /app
USER nonroot:nonroot
ENTRYPOINT ["/app"]
```

The final image here contains only the statically compiled binary and a minimal distroless base (no shell, no package manager, no libc even, for a CGO-disabled static Go binary) — this is both a size optimization and a meaningful security hardening step, since an attacker who compromises the running process has no shell, no package manager, and essentially no tools to pivot further within the container.

**Gotcha:** forgetting `--from=builder` and instead referencing a layer by its numeric stage index (`COPY --from=0`) works but is fragile — inserting a new stage earlier in the Dockerfile silently shifts every subsequent numeric index, while named stages (`AS builder`) are immune to this reordering hazard.

---

## Container Networking

| Docker network driver | Behavior |
|---|---|
| `bridge` (default) | Private internal network on the host, NAT'd to the outside via iptables, containers reach each other by IP or (on user-defined bridges) by container name via embedded DNS |
| `host` | Container shares the host's network namespace entirely — no isolation, no port mapping needed/possible, highest performance (no NAT overhead) |
| `none` | No networking at all |
| `overlay` | Multi-host networking (Docker Swarm), VXLAN-encapsulated |
| `macvlan` | Container gets its own MAC address, appears as a distinct device on the physical network |

```bash
docker network create --driver bridge my-net
docker run --network my-net --name web nginx
docker run --network my-net alpine ping web    # works: user-defined bridges provide DNS resolution by container name
docker run nginx                                 # default bridge: no automatic DNS, must use --link (deprecated) or IP
```

**Gotcha:** the *default* bridge network does not provide automatic DNS-based container-name resolution (a historical limitation retained for backward compatibility) — only user-defined bridge networks do. This trips up engineers who expect `docker run` containers to resolve each other by name without creating an explicit network first.

---

## Storage & Volumes

| | Bind mount | Named volume | tmpfs mount |
|---|---|---|---|
| Location | Arbitrary host path | Docker-managed location (`/var/lib/docker/volumes/`) | RAM only |
| Persistence | Tied to host path lifecycle | Persists independent of container lifecycle, managed by Docker | Lost on container stop |
| Portability | Host-path-dependent, less portable | Portable across hosts if using a volume driver (e.g. NFS-backed) | N/A |
| Typical use | Local development, mounting source code | Databases, any data that should outlive the container | Secrets, scratch space that shouldn't touch disk |

```bash
docker run -v /host/path:/container/path myimage          # bind mount
docker run -v myvolume:/container/path myimage             # named volume
docker run --tmpfs /container/path myimage                 # tmpfs
docker volume inspect myvolume                              # shows actual host-side storage location
```

**Gotcha:** a named volume's data survives `docker rm` of the container that used it (and even `docker rmi` of the image) — a frequent source of "I deleted everything, why does the database still have old data" confusion; `docker volume rm` or `docker compose down -v` is needed to actually remove it. `docker system prune --volumes` does not: since Docker Engine 23.0 it removes only unused *anonymous* volumes.

---

## Resource Limits

```bash
docker run --memory=512m --memory-swap=512m --cpus=1.5 myimage
```

| Flag | Effect |
|---|---|
| `--memory` | Sets the cgroup memory limit — hard cap, OOM-killed on exceed (see `01-linux-systems` for the OOM mechanics) |
| `--memory-swap` | Sets the combined memory+swap limit; setting it equal to `--memory` effectively disables swap for the container — a common production hardening choice, since swapping a containerized workload's memory to disk often produces worse, harder-to-diagnose latency than an outright OOM kill |
| `--cpus` | Maps to a CFS quota/period ratio under the hood — `--cpus=1.5` on a 100ms period translates to a 150ms quota per period |

---

## Container Runtimes: Docker vs containerd vs CRI-O

| | Docker (dockerd) | containerd | CRI-O |
|---|---|---|---|
| Scope | Full platform: build, CLI, API, networking, volumes | Container lifecycle only, no build/CLI | Kubernetes-specific, implements CRI directly, minimal scope |
| Kubernetes integration | Historically via dockershim (removed in Kubernetes 1.24+) | Native CRI support | Native CRI support, purpose-built for Kubernetes only |
| Typical use today | Local development, CI build steps | Kubernetes node container runtime (most common choice) | Kubernetes node container runtime (OpenShift's default) |

**Why dockershim removal mattered**:

- **What dockershim was** — a shim layer translating CRI calls into Docker API calls, adding an extra translation layer and maintenance burden for functionality Kubernetes didn't need (Docker's build/CLI/API surface is irrelevant to a kubelet, which only needs to create/manage containers via CRI).
- **What removal (Kubernetes 1.24) did not mean** — "Docker-built images stop working"; OCI-compliant images built by Docker run identically under containerd/CRI-O, since the image format is standardized.
- **What it did affect** — only clusters using `dockerd` *as the node's runtime*, which needed to migrate to containerd or CRI-O directly.

---

## Docker Compose

```yaml
# no top-level "version:" key: it is obsolete and Compose warns about it
services:
  web:
    build: .
    ports:
      - "3000:3000"
    environment:
      - DATABASE_URL=postgres://postgres:example@db:5432/app
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
    environment:
      - POSTGRES_PASSWORD=example   # mandatory for this image; use a secret outside local dev
      - POSTGRES_DB=app
    volumes:
      - dbdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      retries: 5
volumes:
  dbdata:
```

```bash
docker compose up -d
docker compose logs -f web
docker compose down -v        # also remove named volumes
```

**Gotcha:** `depends_on` without a `condition` only waits for the dependency *container to start*, not for the application inside it to be ready to accept connections — a database container "starting" is not the same as PostgreSQL having finished initialization and being ready for connections; `condition: service_healthy` (requiring a defined `healthcheck`) is necessary for genuine readiness-gated startup ordering.

---

## Security

```bash
docker run --read-only --tmpfs /tmp myimage                    # read-only root filesystem
docker run --cap-drop=ALL --cap-add=NET_BIND_SERVICE myimage   # minimal capabilities
docker run --security-opt=no-new-privileges myimage             # prevent privilege escalation via setuid binaries
docker scout cves myimage                                        # Docker's scanner; replaces the removed "docker scan"
trivy image myimage                                               # common standalone vulnerability scanner
```

**Gotcha:** `--privileged` grants essentially all capabilities plus access to host devices, fully defeating container isolation — it's sometimes used as a lazy fix for "my container can't do X" (often a missing specific capability or a device access need) when a far narrower, auditable `--cap-add` or `--device` flag would achieve the same functional result without the massive security exposure.

---

## Common Production Failure Patterns

- **Disk fills up from unbounded image/container accumulation**: CI runners or long-lived hosts building/pulling many images without periodic `docker system prune` accumulate unused layers indefinitely — `/var/lib/docker` growing to fill the disk is a common, entirely avoidable incident.
- **PID 1 signal handling**: a container's entrypoint running as PID 1 without proper signal forwarding (a raw shell script, or an application that doesn't handle `SIGTERM`) means `docker stop` (which sends `SIGTERM`, waits, then `SIGKILL`s) always hits the full timeout before force-killing — using `tini`/`dumb-init` as a minimal init process, or `--init`, ensures proper signal propagation and zombie process reaping.
- **Image layer bloat from unremoved build artifacts**: installing build tools, downloading source archives, then deleting them in a *later* layer doesn't reduce image size.
  - **Why** — deleted files in a later layer are still present in the earlier layer and still count toward the image's total size; overlayfs layers are additive, and a later layer's deletion is a whiteout marker, not a reduction of earlier layers' actual stored bytes.
  - **Fix** — combine install-build-cleanup into a single `RUN` instruction (one layer), or use multi-stage builds to avoid ever including the build tooling in the final image layer stack at all.
- **Host port exhaustion from excessive dynamic port mapping**: a host running many containers each with multiple dynamically-mapped ports can exhaust the ephemeral port range used for Docker's `-p` port publishing, especially in CI environments spinning up many short-lived containers concurrently.
- **Orphaned networks/volumes after `docker-compose down` without `-v`**: teams frequently forget that `docker compose down` alone leaves named volumes intact (by design, to prevent accidental data loss) — this is usually correct behavior but surprises engineers expecting a full environment reset.
