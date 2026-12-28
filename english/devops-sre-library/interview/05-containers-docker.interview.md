# Interview: Containers & Docker

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`containers-docker.md`](../05-containers-docker/containers-docker.md)

---

## Warm-up

> [!question]- 1. What actually is a container?
> A container is an ordinary Linux process (or group of processes) that runs directly on the host kernel with restricted visibility and bounded resources. There is no hypervisor and no guest kernel.
>
> Three ingredients make it:
>
> - **Namespaces** control what the process can see: PIDs, network, mounts, hostname, IPC, users.
> - **cgroups** control what it can consume: CPU, memory, PIDs, I/O.
> - **A separate root filesystem**, usually an overlayfs mount of the image layers, switched to with `pivot_root`.
>
> On top of that, runtimes add security restrictions: a reduced capability set, a seccomp filter and often an AppArmor or SELinux profile.
>
> The kernel has no "container" object. It just sees a process that belongs to certain namespaces and a cgroup. You can verify this with `ps` on the host: the containerized process is right there with a normal PID.
>
> ```bash
> docker inspect --format '{{.State.Pid}}' web   # host-side PID
> ```
>
> **Follow-up:** *Can you run a Windows container on a Linux host?* — Not natively, because containers share the host kernel. You need a VM with a matching kernel underneath.

> [!question]- 2. How does a container differ from a virtual machine?
> A VM virtualizes hardware and runs its own kernel. A container virtualizes the operating system view and shares the host kernel.
>
> | | Container | VM |
> |---|---|---|
> | Isolation boundary | Namespaces, cgroups | Hypervisor |
> | Kernel | Shared with host | One per VM |
> | Startup | Milliseconds to seconds | Tens of seconds to minutes (microVMs are faster) |
> | Density | High | Lower |
> | Isolation strength | Weaker | Stronger |
>
> The trade-off is density and speed against isolation. A kernel vulnerability reachable from a container can compromise the host and every neighbour. To escape a VM you need a hypervisor or device-emulation bug, which is a much smaller attack surface.
>
> So for trusted internal services containers are fine. For untrusted multi-tenant code, I would add a stronger boundary: gVisor, Kata Containers, or separate VMs per tenant. In practice the two are combined: containers running inside VMs.
>
> **Follow-up:** *Where does Kata fit?* — It looks like a container runtime to the orchestrator but runs each pod inside a lightweight VM.

> [!question]- 3. Describe the Docker architecture from the CLI down to the process.
> ```
> docker CLI -> dockerd -> containerd -> containerd-shim-runc-v2 -> runc -> your process
> ```
>
> - **docker CLI** is only a client. It sends REST calls, by default over `/var/run/docker.sock`.
> - **dockerd** provides the Docker API, builds (through BuildKit), networking and volumes.
> - **containerd** manages container lifecycle, and can also manage image pull and storage.
> - **shim** is one long-lived process per container that holds stdio and collects the exit status.
> - **runc** is the OCI runtime. It creates namespaces and cgroups, execs the entrypoint and exits.
>
> The layering matters because lower pieces work without the upper ones. Kubernetes nodes commonly run containerd with no dockerd at all.
>
> A security consequence: anyone who can talk to the Docker socket can ask a root daemon to do almost anything, so socket access or membership in the `docker` group is effectively root.
>
> ```bash
> docker info   # storage driver, cgroup version, default runtime
> ```
>
> **Follow-up:** *Is runc running while your container runs?* — No. It exits after starting the process.

> [!question]- 4. What is an image, and what is a layer?
> An image is a stack of read-only filesystem layers plus a JSON config (entrypoint, env, user, and so on). Each layer is a diff on top of the one below. At runtime a union filesystem, normally overlayfs, merges them and adds a thin writable layer per container.
>
> Instructions that change the filesystem (`RUN`, `COPY`, `ADD`, and `WORKDIR` when it creates a directory) produce layers. Metadata instructions such as `ENV`, `LABEL`, `CMD` or `EXPOSE` only change the config.
>
> Layers are content-addressed by SHA-256, so identical layers are stored and transferred once. Ten images built on the same base share that base on disk.
>
> ```bash
> docker image history myimage:latest   # size per instruction
> docker inspect myimage:latest         # config and layer digests
> ```
>
> Production gotcha: the writable layer is lost when the container is removed, and heavy writes there are slow because of copy-on-write. Data that matters or is write-heavy belongs in a volume.
>
> **Follow-up:** *What is copy-up?* — Modifying a file from a lower layer first copies the whole file into the upper layer.

> [!question]- 5. What is the difference between `COPY` and `ADD`?
> `COPY` copies files from the build context (or another stage) into the image. `ADD` does that plus two extra things:
>
> - automatically extracts **local** tar archives (including gzip, bzip2, xz);
> - can fetch a remote URL or a Git repository.
>
> Files downloaded from a URL are **not** auto-extracted.
>
> The default choice is `COPY`, because it is predictable. With `ADD`, someone can rename a file to a tarball and silently change behaviour, or pull a remote artifact with no integrity check.
>
> Use `ADD` when you actually want extraction of a local archive, or a verified remote download:
>
> ```dockerfile
> ADD --checksum=sha256:<digest> https://example.com/tool.tar.gz /tmp/tool.tar.gz
> ```
>
> The alternative is to download, verify, unpack and delete inside one `RUN`, so the archive never persists in a layer.
>
> **Follow-up:** *And `CMD` versus `ENTRYPOINT`?* — `ENTRYPOINT` is the executable, `CMD` supplies default arguments that `docker run` arguments replace. Use the exec (JSON array) form so signals reach the process.

> [!question]- 6. Bind mount, named volume and tmpfs: when do you use each?
> | | Bind mount | Named volume | tmpfs |
> |---|---|---|---|
> | Location | Any host path | Docker-managed (`/var/lib/docker/volumes/`) | Memory |
> | Survives container removal | Yes | Yes | No, gone on stop |
> | Typical use | Local development, config files | Databases and persistent data | Secrets, scratch space |
>
> ```bash
> docker run -v /host/src:/app myimage        # bind mount
> docker run -v pgdata:/var/lib/data myimage  # named volume
> docker run --tmpfs /run/secrets myimage     # tmpfs
> docker volume inspect pgdata                # where it lives
> ```
>
> Bind mounts depend on the host's directory layout and UID ownership, so they are less portable and can expose sensitive host files. Named volumes can use drivers such as NFS to work across hosts. tmpfs counts against memory and can be swapped out if swap is enabled.
>
> Gotcha: an empty named volume mounted over a non-empty image directory is pre-populated with the image content. A bind mount just hides the image content.
>
> **Follow-up:** *Does `docker rm` delete volume data?* — No, not for named volumes.

> [!question]- 7. Which Docker network drivers do you know?
> | Driver | Behaviour |
> |---|---|
> | `bridge` (default) | Private network on the host, NAT to the outside |
> | `host` | Shares the host network namespace; no port mapping |
> | `none` | Only loopback |
> | `overlay` | Multi-host network (Swarm), VXLAN encapsulation |
> | `macvlan` | Container has its own MAC and IP on the physical network |
>
> There is also `ipvlan`, similar to macvlan but sharing the parent interface's MAC.
>
> How to choose: user-defined `bridge` for almost all single-host setups; `host` when NAT overhead or huge port ranges matter and you accept losing isolation; `macvlan` when a legacy app or appliance needs to look like a real machine on the LAN; `overlay` for Swarm across hosts; `none` for batch jobs that must not talk to anything.
>
> ```bash
> docker network create --driver bridge my-net
> docker run -d --network my-net --name web nginx
> ```
>
> **Follow-up:** *Does Kubernetes use these drivers?* — No. Kubernetes networking is done by CNI plugins.

> [!question]- 8. What do `--memory`, `--memory-swap` and `--cpus` do?
> They set cgroup limits on the container.
>
> - `--memory` is a hard cap. If the kernel cannot reclaim enough inside the cgroup, its OOM killer kills a process.
> - `--memory-swap` is the **total** of memory plus swap. Setting it equal to `--memory` means no swap. If you set only `--memory`, the container may by default use that much again in swap (when the host has swap).
> - `--cpus` sets a CFS quota over a period. With the default 100 ms period, `--cpus=1.5` gives 150 ms of CPU time per period.
>
> ```bash
> docker run --memory=512m --memory-swap=512m --cpus=1.5 myimage
> ```
>
> Disabling swap is common because a swapping service gives slow, hard-to-diagnose latency, while an OOM kill is loud and clear.
>
> The behaviour differs: exceeding memory kills, exceeding CPU only throttles. Also set `--pids-limit` to contain fork bombs.
>
> **Follow-up:** *What if you set no limits?* — The container can consume all host resources and hurt its neighbours.

## Core

> [!question]- 9. How does the build cache decide whether to reuse a layer?
> BuildKit walks the Dockerfile and, for each step, checks whether it already has a result for the same operation on the same parent.
>
> - **`COPY`/`ADD`:** the key includes a checksum of the copied files (content and relevant metadata, not just names; modification time is ignored).
> - **`RUN`:** the key is the command string and its environment on top of the parent state. It does not look at what the command would download or produce.
>
> A miss invalidates everything that depends on that step, even if later instructions are textually identical.
>
> The important consequence is that `RUN` can be stale:
>
> ```dockerfile
> RUN apt-get update
> RUN apt-get install -y curl   # may use an old, cached package index
> ```
>
> That is why you write `apt-get update && apt-get install` in one instruction. To force fresh results use `docker build --no-cache` or `--no-cache-filter <stage>`, or change a build argument that the step uses. For security patches, scheduled rebuilds with `--pull --no-cache` are a good habit.
>
> **Follow-up:** *Does a secret mount change the cache key?* — Changing only the secret's content does not invalidate the step.

> [!question]- 10. How do you order a Dockerfile for cache efficiency?
> From least frequently changing to most frequently changing: base image, system packages, dependency manifests, dependency install, then application code.
>
> ```dockerfile
> FROM python:3.12-slim
> WORKDIR /app
> COPY requirements.txt .
> RUN pip install --no-cache-dir -r requirements.txt
> COPY . .
> CMD ["python", "app.py"]
> ```
>
> The classic mistake is `COPY . .` before the install. Any one-line code change then invalidates the copy, and the dependency install after it re-runs. The build goes from seconds to minutes.
>
> Two supporting practices:
>
> - A good `.dockerignore`, so irrelevant files (`.git`, `node_modules`, logs, build output) do not change the checksum.
> - Lockfiles (`package-lock.json`, `go.sum`) copied with the manifest, so installs are reproducible.
>
> Do not collapse everything into one giant `RUN`. That destroys cache granularity.
>
> **Follow-up:** *In CI every build is still slow. Why?* — Ephemeral runners start with an empty cache; you need to export and import it, for example through a registry.

> [!question]- 11. What is a multi-stage build and why use it?
> It is a Dockerfile with several `FROM` stages, where the final image copies only the needed artifacts from earlier ones. Compilers, build dependencies and source code stay behind.
>
> ```dockerfile
> FROM golang:1.27 AS builder
> WORKDIR /src
> COPY go.mod go.sum ./
> RUN go mod download
> COPY . .
> RUN CGO_ENABLED=0 go build -o /app ./cmd/server
>
> FROM gcr.io/distroless/static-debian13
> COPY --from=builder /app /app
> USER nonroot:nonroot
> ENTRYPOINT ["/app"]
> ```
>
> Benefits: much smaller images, faster pulls, fewer CVEs to triage, and fewer tools for an attacker.
>
> Extras worth mentioning: `--target` builds a specific stage (for example a test stage), BuildKit builds independent stages in parallel and skips unused ones, and `COPY --from` can reference an external image.
>
> Gotcha: use named stages. `COPY --from=0` silently points elsewhere when someone adds a stage above.
>
> **Follow-up:** *Why `CGO_ENABLED=0`?* — To produce a static binary; a dynamically linked one would fail on the static distroless base.

> [!question]- 12. Distroless, Alpine or slim: how do you pick a base image?
> | Base | Contents | Trade-off |
> |---|---|---|
> | `*-slim` (Debian) | glibc, shell, apt, trimmed | Most compatible, somewhat larger |
> | Alpine | musl libc, busybox, apk | Very small, musl differences |
> | Distroless | Runtime essentials only, no shell or package manager | Small attack surface, harder to debug |
> | `scratch` | Nothing | Only for fully static binaries; bring CA certs yourself |
>
> I default to distroless for compiled languages and slim when I need compatibility. With Alpine I check for musl issues: prebuilt Python wheels or Node native modules built for glibc, and differences in DNS resolver behaviour or allocator performance.
>
> Debugging a distroless container needs a different approach: a sidecar sharing namespaces, `docker debug` where available, or ephemeral containers in Kubernetes.
>
> ```bash
> docker run -it --pid=container:web --net=container:web --cap-add=SYS_PTRACE nicolaka/netshoot
> ```
>
> Pin by digest for reproducibility, and have automation that bumps the digest, or you stop receiving patches.

> [!question]- 13. Why should a container not run as root, and how do you enforce it?
> Without a `USER` instruction, the process runs as UID 0. Without user namespaces, that is the same UID 0 as on the host, limited by namespaces, capabilities and seccomp. If anything weakens those limits (privileged mode, a mounted host path, an extra capability, a runtime bug), root inside becomes a path to root outside.
>
> ```dockerfile
> RUN addgroup --system app && adduser --system --ingroup app app
> COPY . .
> USER app
> ```
>
> Enforcement happens at several levels:
>
> - `docker run --user 10001:10001`
> - Kubernetes `runAsNonRoot: true` and an admission policy
> - A numeric `USER 10001`, because Kubernetes cannot verify a username is non-root
>
> Practical issues: the app cannot bind ports below 1024 in some environments (use 8080), and volume ownership must match the UID (`COPY --chown`, or `fsGroup` in Kubernetes).
>
> Keep application files owned by root and read-only to the app user, so a compromised process cannot rewrite its own code.
>
> **Follow-up:** *Is non-root the same as rootless?* — No. Rootless means the whole engine runs unprivileged.

> [!question]- 14. What is the PID 1 problem?
> The first process in a PID namespace is PID 1, and the kernel treats it specially.
>
> - Signals with the **default** disposition are not delivered to it. If the app installs no `SIGTERM` handler, `SIGTERM` does nothing.
> - Orphaned processes are reparented to it, and it must reap them, or zombies accumulate.
>
> So `docker stop` sends `SIGTERM`, waits the grace period (10 seconds by default), then sends `SIGKILL`. In-flight requests are cut and deploys are slow.
>
> A second trap is the shell form. `CMD node server.js` runs as `/bin/sh -c ...`, and the shell may not forward signals.
>
> Fixes:
>
> ```dockerfile
> ENTRYPOINT ["node", "server.js"]        # exec form, app handles SIGTERM
> ```
>
> ```bash
> docker run --init myimage               # tini as PID 1
> ```
>
> In an entrypoint script, finish with `exec "$@"` so the application replaces the shell. Use `tini` or `dumb-init` if the app spawns children.
>
> **Follow-up:** *What does exit code 137 tell you?* — 128 + 9: killed by `SIGKILL`, from a stop timeout, an OOM kill or a manual kill.

> [!question]- 15. You delete a large file in a later `RUN`. Why is the image not smaller?
> Layers are additive. The earlier layer still contains the file's bytes. The later layer only records a **whiteout** marker that hides it in the merged view.
>
> ```dockerfile
> # Bad: archive stays in the first layer
> RUN curl -fsSLO https://example.com/big.tar.gz
> RUN tar xzf big.tar.gz && rm big.tar.gz
>
> # Good: it never gets committed
> RUN curl -fsSLO https://example.com/big.tar.gz \
>     && tar xzf big.tar.gz \
>     && rm big.tar.gz
> ```
>
> The better fix is usually a multi-stage build, where the build tooling never enters the final layer stack.
>
> This is also a security issue: a secret copied in one layer and deleted in the next is still extractable from the image with `docker save` and unpacking the layers. Such a secret must be treated as leaked and rotated.
>
> Find the culprit with:
>
> ```bash
> docker image history --no-trunc myimage
> ```
>
> Tools like `dive` show the files per layer.
>
> **Follow-up:** *Does fewer layers mean a smaller image?* — Not by itself. What is stored in them matters.

> [!question]- 16. How do you pass a secret to a build without leaking it into the image?
> Never use `ENV`, `ARG` or `COPY` for secrets. `ENV` persists in the image config, `ARG` values can show up in history and provenance metadata, and copied files stay in layers.
>
> Use BuildKit secret or SSH mounts, which exist only during that `RUN`:
>
> ```dockerfile
> # syntax=docker/dockerfile:1
> RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci
> ```
>
> ```bash
> docker build --secret id=npmrc,src=$HOME/.npmrc .
> ```
>
> For private Git dependencies:
>
> ```dockerfile
> RUN --mount=type=ssh git clone git@example.com:org/repo.git
> ```
>
> ```bash
> docker build --ssh default .
> ```
>
> The mount itself is not stored, but the command can still leak the value if it writes it into a file, a config or a log.
>
> At runtime, inject secrets from the orchestrator or a secret manager, preferably as files. Environment variables are visible in `docker inspect` and often end up in crash dumps.
>
> **Follow-up:** *A secret already got into a pushed image. What now?* — Rotate it first; deleting the tag is not enough.

> [!question]- 17. Why can't two containers resolve each other by name on the default bridge?
> The default `bridge` network has no automatic name resolution. Only user-defined networks get Docker's embedded DNS. This is kept for backward compatibility; the old workaround was `--link`, which is legacy.
>
> ```bash
> docker network create my-net
> docker run -d --network my-net --name web nginx
> docker run --rm --network my-net alpine ping -c1 web   # resolves
> ```
>
> On a user-defined network, `/etc/resolv.conf` in the container shows `nameserver 127.0.0.11`. That resolver answers for container names and `--network-alias` values, and forwards other queries upstream. In Compose, service names resolve as well.
>
> Other advantages of user-defined networks: better isolation between unrelated stacks, and you can attach or detach running containers with `docker network connect`.
>
> Gotcha: DNS resolves names, not readiness. The name can resolve while the application is not listening yet. Also, use the **container port** between containers, not the published host port.
>
> **Follow-up:** *Does the image name work as a hostname?* — No, only the container name, service name or alias.

> [!question]- 18. What happens when you publish a port with `-p 8080:80`?
> Docker adds NAT rules so that traffic to host port 8080 is DNAT-ed to the container's IP on port 80. Outbound traffic from the container network is masqueraded to the host's address.
>
> By default dockerd also starts a `docker-proxy` process for each published port. It listens on the host port and handles cases NAT rules do not cover well, such as some localhost and hairpin traffic. So `ss -tlnp` normally shows `docker-proxy` on 8080. With `userland-proxy: false` you may see no such process.
>
> ```bash
> iptables -t nat -L DOCKER -n
> iptables -t nat -L POSTROUTING -n | grep MASQUERADE
> ss -tlnp | grep 8080
> ```
>
> Security gotcha: by default `-p` binds to all interfaces, and Docker's rules are evaluated in a way that bypasses host firewall tools such as `ufw`. For local-only access bind explicitly:
>
> ```bash
> docker run -p 127.0.0.1:8080:80 nginx
> ```
>
> Put your own filtering rules in the `DOCKER-USER` chain.
>
> **Follow-up:** *What does `EXPOSE` do?* — Only documents the port; it publishes nothing without `-p` or `-P`.

> [!question]- 19. What are the pros and cons of host networking?
> With `--network host` the container uses the host's network namespace directly. There is no veth pair, bridge or NAT.
>
> Pros:
>
> - No NAT or bridge overhead: lowest latency, highest throughput.
> - No port mapping, useful for large or dynamic port ranges.
> - Lets monitoring agents observe host interfaces.
>
> Cons:
>
> - No network isolation: the container can reach services bound to host loopback.
> - Port conflicts with host processes and other host-networked containers.
> - Harder to run several replicas on one host.
> - `-p` flags are ignored.
>
> ```bash
> docker run --network host nginx   # binds host port 80 directly
> ```
>
> On Docker Desktop the "host" is the Linux VM, so behaviour differs from a native Linux host (newer versions offer an opt-in host networking feature).
>
> I treat it as a reviewed exception: justified by measured performance or a real need to see host networking, not as a way to "make connectivity work".
>
> **Follow-up:** *What is the Kubernetes equivalent?* — `hostNetwork: true`, usually restricted by admission policy.

> [!question]- 20. Docker, containerd and CRI-O: how do they differ?
> | | Docker Engine | containerd | CRI-O |
> |---|---|---|---|
> | Scope | Build, API, CLI, networking, volumes | Container and image lifecycle | Just what Kubernetes needs |
> | Kubernetes | Needs the external `cri-dockerd` adapter | Native CRI plugin | Native CRI |
> | Typical use | Developer machines, CI | Most common node runtime | OpenShift default |
>
> All of them normally use an OCI runtime such as runc underneath, so the running container looks much the same.
>
> Kubernetes only needs the Container Runtime Interface: pull images, create sandboxes and containers, report status. Docker's build and CLI features are irrelevant to the kubelet.
>
> For debugging a Kubernetes node use `crictl`, or `ctr`/`nerdctl` for containerd:
>
> ```bash
> crictl ps
> crictl logs <container-id>
> ctr -n k8s.io containers list
> ```
>
> Kubernetes containers live in the `k8s.io` containerd namespace, which is why `ctr` shows nothing without `-n k8s.io`.
>
> **Follow-up:** *Is a containerd namespace a Linux namespace?* — No, it is just logical partitioning of containerd's metadata.

> [!question]- 21. Kubernetes removed dockershim. Did Docker-built images stop working?
> No. Images built by Docker are OCI-compatible (or Docker's closely related format), and containerd and CRI-O run them the same way.
>
> Dockershim was a layer inside the kubelet that translated CRI calls into Docker API calls. It added a hop, since dockerd then called containerd anyway, and it was extra code to maintain. It was removed in Kubernetes **1.24**.
>
> What was actually affected:
>
> - Nodes using dockerd as the runtime had to move to containerd or CRI-O (or add `cri-dockerd`).
> - Workloads that mounted `/var/run/docker.sock` to talk to the node's Docker broke. That included in-cluster image builders, some log and monitoring agents.
> - Node-level scripts using `docker ps` had to switch to `crictl`.
> - Docker-specific log or daemon settings (`daemon.json`, registry mirrors) had to be re-created in the new runtime.
>
> Developers can keep using Docker to build and test.
>
> **Follow-up:** *How do you build images inside a cluster then?* — BuildKit (including rootless mode), Buildah or a similar daemonless builder, rather than the node's runtime socket.

> [!question]- 22. Does `depends_on` in Compose guarantee the database is ready?
> Not by itself. The short form only controls start order: the database **container** is started before the app. PostgreSQL may still be initializing.
>
> ```yaml
> services:
>   web:
>     build: .
>     depends_on:
>       db:
>         condition: service_healthy
>   db:
>     image: postgres:16
>     environment:
>       - POSTGRES_PASSWORD=example
>     volumes:
>       - dbdata:/var/lib/postgresql/data
>     healthcheck:
>       test: ["CMD-SHELL", "pg_isready -U postgres"]
>       interval: 5s
>       retries: 5
> volumes:
>   dbdata:
> ```
>
> (The official postgres image refuses to initialize without `POSTGRES_PASSWORD` or an explicit auth setting; use a secret outside local development.) The top-level `version:` key is obsolete in Compose v2 and can be dropped.
>
> Other conditions: `service_started` and `service_completed_successfully`, the latter being useful for migration jobs.
>
> Startup ordering is not resilience. The database can restart later, so the application still needs connection retries with backoff. Kubernetes has no `depends_on` at all, which makes that even more important.
>
> **Follow-up:** *Does Docker restart an unhealthy container?* — Not on its own; restart policies react to exit, not health status.

> [!question]- 23. How do you harden a container at run time?
> Start from least privilege and add back only what is needed.
>
> ```bash
> docker run --user 10001:10001 \
>   --read-only --tmpfs /tmp \
>   --cap-drop=ALL --cap-add=NET_BIND_SERVICE \
>   --security-opt=no-new-privileges \
>   --memory=512m --cpus=1 --pids-limit=200 \
>   myimage
> ```
>
> - `--read-only`: an attacker cannot modify the filesystem; writable paths are explicit.
> - `--cap-drop=ALL`: removes the default capability set.
> - `no-new-privileges`: setuid binaries and file capabilities cannot raise privileges.
> - Keep the default seccomp and AppArmor/SELinux profiles.
> - Never use `--privileged` or mount the Docker socket.
>
> On the image side: minimal base, non-root user, scan in CI (`trivy image myimage` or `docker scout cves`; the old `docker scan` is gone), sign images and verify signatures at deploy.
>
> Gotcha: added capabilities are not automatically effective for a non-root user in Docker. For low ports, listening on 8080 is often simpler than granting `NET_BIND_SERVICE`.
>
> **Follow-up:** *How do you find which writable paths an app needs?* — Run with `--read-only` in staging, watch for errors, and check `docker diff` on a normal run.

> [!question]- 24. What does `--privileged` really do, and what do you use instead?
> It removes most of the isolation: all capabilities, seccomp and AppArmor confinement disabled, access to all host devices, and writable access to parts of `/sys` and `/proc` that are normally protected.
>
> Root in such a container can mount the host disk:
>
> ```bash
> fdisk -l                      # shows host disks
> mount /dev/sda1 /mnt/hostfs
> chroot /mnt/hostfs
> ```
>
> So it is effectively root on the host.
>
> Usually the real need is much narrower:
>
> | Need | Instead |
> |---|---|
> | One device | `--device /dev/ttyUSB0` |
> | Change network settings | `--cap-add=NET_ADMIN` |
> | Debug with ptrace | `--cap-add=SYS_PTRACE` |
> | Low port | `--cap-add=NET_BIND_SERVICE` or a high port |
>
> The method: identify the failing operation (error message, `strace`, audit logs), then grant only that.
>
> **Follow-up:** *Is Docker-in-Docker affected?* — The classic `dind` image needs `--privileged`, which is a good reason to use a rootless or remote builder.

> [!question]- 25. A long-lived Docker host keeps filling its disk. What consumes it and how do you manage it?
> Usually images, stopped containers, build cache, volumes and container logs under `/var/lib/docker`.
>
> ```bash
> docker system df -v
> du -xhd1 /var/lib/docker
> ```
>
> Cleanup:
>
> ```bash
> docker container prune
> docker image prune -a --filter "until=168h"
> docker builder prune --filter "until=168h"
> docker volume prune        # anonymous volumes only since Docker 23
> ```
>
> `docker system prune -a` removes stopped containers, unused networks, all images without a container and build cache. With `--volumes` it also removes unused anonymous volumes; named volumes need `docker volume rm` or `docker volume prune -a`. Check before running, because data removal cannot be undone.
>
> Logs are the one `prune` does not fix. The default `json-file` driver does not rotate:
>
> ```json
> { "log-driver": "json-file", "log-opts": { "max-size": "50m", "max-file": "3" } }
> ```
>
> It applies to newly created containers. Prevention: scheduled pruning on CI runners, log rotation, disk alerts, or ephemeral runners.

## Deep

> [!question]- 26. Which namespaces does a container use, and what does each isolate?
> | Namespace | Isolates |
> |---|---|
> | `pid` | Process IDs; the container sees its own PID 1 |
> | `net` | Interfaces, routes, firewall rules, ports |
> | `mnt` | Mount table, so the root filesystem |
> | `uts` | Hostname and domain name |
> | `ipc` | System V IPC, POSIX message queues |
> | `user` | UID/GID mappings and capabilities |
> | `cgroup` | The visible cgroup hierarchy |
> | `time` | Boot and monotonic clocks (rarely used by Docker) |
>
> Docker does **not** enable user namespaces by default; you opt in with `userns-remap` or rootless mode.
>
> You can inspect them:
>
> ```bash
> ls -l /proc/<pid>/ns
> lsns -p <pid>
> nsenter -t <pid> -n ss -tlnp   # host tools inside the container's netns
> ```
>
> `nsenter` is very useful for distroless containers, since you bring your own tools.
>
> Not everything is namespaced: the kernel itself, the clock's wall time, most sysctls and `/proc/meminfo` show host values. That is why older runtimes and tools inside containers misjudge available memory and CPUs.

> [!question]- 27. How would you build a container by hand?
> Three steps: namespaces, root filesystem, cgroup.
>
> ```bash
> # 1. New namespaces
> sudo unshare --pid --net --mount --uts --ipc --fork /bin/bash
> hostname my-container
>
> # 2. Switch root (rootfs is an unpacked image directory)
> mount --make-rprivate /
> mount --bind rootfs rootfs
> cd rootfs && mkdir -p old_root
> pivot_root . old_root
> cd /
> mount -t proc proc /proc
> umount -l /old_root && rmdir /old_root
> ```
>
> ```bash
> # 3. From the host: limits via cgroup v2
> mkdir /sys/fs/cgroup/demo
> echo 256M > /sys/fs/cgroup/demo/memory.max
> echo "50000 100000" > /sys/fs/cgroup/demo/cpu.max
> echo <host-pid> > /sys/fs/cgroup/demo/cgroup.procs
> ```
>
> What is still missing compared with a real runtime: network wiring (veth pair and bridge), overlayfs for layered storage, dropped capabilities, seccomp, device restrictions, and masked `/proc` paths.
>
> The point of the exercise is that `unshare` alone gives visibility isolation only. It does not limit resources or change the filesystem.
>
> **Follow-up:** *Why mount a new `/proc`?* — Otherwise `ps` still reads the host's process list.

> [!question]- 28. Why do runtimes use `pivot_root` instead of `chroot`?
> `chroot` only changes where path lookup starts for a process. The old root is still mounted in the namespace, and a privileged process has well-known ways to break out, for example by keeping a handle outside the new root and walking up.
>
> `pivot_root` swaps the root **mount** of the mount namespace: the new filesystem becomes `/` and the old root is moved to a directory, which is then unmounted. After that there is nothing to walk back to.
>
> ```bash
> pivot_root . old_root
> umount -l old_root
> ```
>
> It only gives that guarantee together with a private mount namespace, and `pivot_root` requires the new root to be a mount point, which is why runtimes bind-mount the rootfs onto itself first.
>
> The filesystem being pivoted into is an overlayfs mount: read-only image layers as lower directories plus a per-container writable upper directory. Many containers therefore share one copy of the image on disk.
>
> **Follow-up:** *Does this make escapes impossible?* — No. Added capabilities, host mounts and kernel or runtime bugs bypass it.

> [!question]- 29. What enforces the memory limit, and what exactly happens when it is hit?
> The kernel's cgroup memory controller. The runtime only writes the value:
>
> ```bash
> cat /proc/<pid>/cgroup
> cd /sys/fs/cgroup/system.slice/docker-<id>.scope/   # systemd cgroup driver
> cat memory.max memory.current memory.events
> ```
>
> As usage approaches `memory.max`, the kernel reclaims memory charged to that cgroup, mainly page cache. If reclaim is not enough, the cgroup OOM killer picks a process **inside that cgroup** and sends `SIGKILL`. Other containers are not affected.
>
> Subtleties:
>
> - If the killed process is PID 1, the container exits, typically with code 137. If it is a child, the container may keep running in a broken state (Kubernetes on cgroup v2 kills the whole container by default, via `memory.oom.group`).
> - `memory.current` includes page cache, so high usage is not always a problem. Look at anonymous memory or the working set.
> - tmpfs usage counts against the limit.
>
> ```bash
> docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' web
> ```
>
> **Follow-up:** *Can a container be OOM-killed while under its limit?* — Yes, if the host itself runs out of memory and the global OOM killer chooses it.

> [!question]- 30. How can a container be CPU-throttled while average CPU looks low?
> CFS quota is enforced per period, not averaged over time. `cpu.max = "50000 100000"` means 50 ms of CPU time per 100 ms period, summed over all cores.
>
> If a multi-threaded app handles a burst on several cores, it can spend the 50 ms in the first 20 ms of the period. It is then frozen for the remaining 80 ms. Averaged over a second or a minute, usage may look like 30%, yet requests see added latency.
>
> ```bash
> cat /sys/fs/cgroup/.../cpu.stat
> # nr_periods 50000
> # nr_throttled 1823
> # throttled_usec 94210000
> ```
>
> The signal is `nr_throttled / nr_periods` and throttled time, not CPU percentage. In cAdvisor that is `container_cpu_cfs_throttled_periods_total` over `container_cpu_cfs_periods_total`.
>
> Fixes: raise or remove the limit (keeping requests or weights), and match concurrency to the quota: `GOMAXPROCS`, JVM `ActiveProcessorCount`, worker counts. Runtimes that see all host cores make this much worse.
>
> **Follow-up:** *What does `--cpu-shares` do differently?* — It is a relative weight that matters only under contention, not a ceiling.

> [!question]- 31. OCI defines which specifications? Why does the distinction matter?
> The two that matter here are separate:
>
> | Spec | Defines | Examples |
> |---|---|---|
> | **Image Spec** | Manifest, image index, config, layer tarballs, digests | Registries, containerd image store, BuildKit, Buildah |
> | **Runtime Spec** | `config.json` plus rootfs bundle, and the create/start/kill/delete lifecycle | runc, crun, runsc, Kata |
>
> There is also a **Distribution Spec** for the registry HTTP API.
>
> A tool can implement one without the others. A builder produces images and knows nothing about namespaces. `runc` never parses a Dockerfile or pulls from a registry: something above it, such as containerd, pulls the image, unpacks the layers into a root filesystem and generates `config.json`.
>
> ```bash
> runc spec                 # generates a sample config.json
> sudo runc run demo        # in a bundle dir containing config.json and rootfs/
> ```
>
> So "OCI-compliant" is vague unless you say which spec.
>
> **Follow-up:** *Why is this useful in practice?* — You can swap the builder, registry or runtime independently.

> [!question]- 32. Walk me through `docker run nginx` down to the final `execve`.
> 1. The CLI sends create and start requests to dockerd over the Unix socket.
> 2. dockerd resolves the image and pulls it if missing. Layers are unpacked into an overlayfs-based filesystem (by dockerd's `overlay2` driver or by containerd snapshotters, depending on version and configuration).
> 3. dockerd sets up networking and mounts, then asks containerd over gRPC to create the container and task.
> 4. containerd starts a `containerd-shim-runc-v2` for it.
> 5. The shim runs `runc create` with the bundle (`config.json` plus rootfs).
> 6. runc's init process is placed in new namespaces and the cgroup, mounts are prepared, `pivot_root` is done, capabilities and seccomp are applied. It then **waits**.
> 7. `runc start` releases it, and it calls `execve` on the entrypoint. The same PID now is nginx: PID 1 inside, an ordinary PID outside.
> 8. runc exits. The shim remains, holds stdio and reports the exit code.
>
> The create/start split leaves a window to configure the environment, such as networking or hooks, before user code runs.
>
> **Follow-up:** *Where does the exit code show up?* — `State.ExitCode` in `docker inspect`.

> [!question]- 33. Why does the containerd shim exist?
> Because runc exits after starting the container, and something has to stay with the process. The shim:
>
> - holds the stdin/stdout/stderr pipes;
> - waits on the process and records its exit status;
> - gives containerd an API to signal and exec into it.
>
> Crucially it is detached from containerd (reparented away from it), so restarting or crashing containerd does **not** kill running containers. When containerd returns, it reconnects to the shims. Otherwise every runtime upgrade would restart the whole node's workload.
>
> ```bash
> ps -ef | grep containerd-shim
> # PPID is not containerd's PID, typically 1
> ```
>
> Nuance for Docker: restarting **dockerd** stops containers by default unless `"live-restore": true` is configured. With live restore, containers keep running, but if the daemon stays down, log pipes are not drained and a chatty app can eventually block.
>
> Under CRI, a shim usually serves a whole pod rather than one container.
>
> **Follow-up:** *Can you manage containers while containerd is down?* — Not through its API; the processes run, but you have no lifecycle control until it returns.

> [!question]- 34. What alternatives to runc exist, and when would you use them?
> Anything implementing the runtime interface can be plugged in under containerd or CRI-O.
>
> - **crun**: written in C, lighter and faster to start; same isolation model.
> - **gVisor (`runsc`)**: a user-space kernel intercepts the container's system calls, so the application does not talk to the host kernel directly. Much smaller host attack surface, at a cost in syscall- and I/O-heavy workloads and some compatibility gaps.
> - **Kata Containers**: each pod runs in a lightweight VM with its own kernel. Hardware boundary, at a cost in memory and startup time, and it needs virtualization support.
>
> In Kubernetes you select them per pod:
>
> ```yaml
> apiVersion: node.k8s.io/v1
> kind: RuntimeClass
> metadata:
>   name: gvisor
> handler: runsc
> ---
> # pod spec
> runtimeClassName: gvisor
> ```
>
> Trusted services stay on runc; untrusted tenant code or CI jobs go to gVisor or Kata on the same cluster. A Kubernetes namespace alone is not a sandbox.
>
> **Follow-up:** *Does gVisor need a VM?* — No, though it can use hardware virtualization as one of its platforms.

> [!question]- 35. How do user namespaces work, and how do `/etc/subuid` and `newuidmap` fit in?
> A user namespace maps ID ranges between inside and outside.
>
> ```bash
> cat /proc/<pid>/uid_map
> #   0   1000     1        # rootless: container root is your own UID
> #   1   100000   65536    # other container UIDs come from /etc/subuid
> ```
>
> Container UID 0 is the user's own UID 1000, container UID 1 is host UID 100000. Inside, the process has capabilities over resources owned by that namespace; against host resources it is just an unprivileged UID.
>
> An unprivileged user may only map their own single UID. Mapping a range needs delegation, set up by an administrator:
>
> ```
> # /etc/subuid and /etc/subgid
> alice:100000:65536
> ```
>
> The small setuid-root helpers `newuidmap` and `newgidmap` (they may use file capabilities instead) check the request against these files and write the map. So there is still privileged code in the path, but it does one narrow thing, instead of a whole root daemon.
>
> Gotchas: overlapping subuid ranges let two users' containers share host UIDs; files on volumes appear with odd owners; missing entries give errors about insufficient UIDs when unpacking images.
>
> **Follow-up:** *Who does rootless container UID 0 map to?* — By default in Podman and rootless Docker, the invoking user's own UID; UIDs from 1 upward come from the subuid range.

> [!question]- 36. What does rootless mode give you that `USER` does not?
> `USER` changes who the process is **inside** the container. The engine is still root. Rootless mode runs the daemon (if any), runtime and containers as an unprivileged user.
>
> | | `USER` non-root | Rootless engine |
> |---|---|---|
> | Protects against | Privilege abuse inside the container | What a broken boundary can reach |
> | Assumes | The boundary holds | No root engine exists to escalate into |
>
> After an escape in rootless mode, the attacker holds that user's privileges. That can still be serious: they can read that user's files, SSH keys and other containers of the same user. So use a dedicated account. A kernel privilege escalation bug still defeats it.
>
> Using both is best: a non-root `USER` inside a rootless engine.
>
> Related option: rootful Docker with `userns-remap` remaps container UIDs but keeps the daemon as root, so socket access is still root access.
>
> **Follow-up:** *Where is rootless most valuable?* — CI runners, shared developer hosts and build systems running untrusted code.

> [!question]- 37. What are the limitations of rootless containers, and why is networking one of them?
> Normal bridge networking needs veth pairs and NAT rules in the host network namespace, which an unprivileged user cannot create. Rootless engines use a user-space path instead: **slirp4netns**, **VPNKit** or **pasta** (the default in Podman 5), with a port forwarder such as **RootlessKit** for published ports. Extra copying and user-space processing mean lower throughput and higher latency, and source IPs may be hidden depending on the forwarder.
>
> Other limitations:
>
> | Limitation | Cause |
> |---|---|
> | Ports below 1024 | `net.ipv4.ip_unprivileged_port_start` defaults to 1024 |
> | Overlay storage on old kernels | Unprivileged overlayfs needs 5.11+; otherwise `fuse-overlayfs` |
> | Resource limits | Need cgroup v2 and systemd delegation |
> | Host networking | Podman can share the host netns; in rootless Docker before 29.5 `--net=host` meant the RootlessKit namespace |
> | Some features | No real device access, limited AppArmor, NFS storage issues |
>
> Gotcha: controller delegation may include memory and pids but not CPU by default, so `--cpus` may not work until configured.
>
> **Follow-up:** *Is the performance cost always relevant?* — No. For builds and dev it rarely matters; for high-throughput services it can.

> [!question]- 38. How do multi-architecture images work?
> One tag points to an **image index** (Docker calls it a manifest list), which lists a separate manifest per platform. Each manifest has its own layers.
>
> ```json
> {
>   "mediaType": "application/vnd.oci.image.index.v1+json",
>   "manifests": [
>     { "digest": "sha256:aaa...", "platform": { "architecture": "amd64", "os": "linux" } },
>     { "digest": "sha256:bbb...", "platform": { "architecture": "arm64", "os": "linux" } }
>   ]
> }
> ```
>
> The client fetches the index, picks the entry matching its own OS and architecture, then pulls that manifest.
>
> ```bash
> docker buildx imagetools inspect myapp:1.0
> docker build --platform linux/arm64 .
> ```
>
> Gotchas: an `exec format error` usually means the wrong architecture was pulled or built. Old registries or tools may not handle indexes. Scanning or signing should cover every platform digest, not only the one your CI machine resolves. Copy tools must preserve the index; a naive pull, tag, push may publish only one platform.
>
> **Follow-up:** *Is the index digest the same as the platform digest?* — No. Pinning the index digest keeps multi-arch behaviour; pinning a platform digest locks one architecture.

> [!question]- 39. QEMU emulation, cross-compilation or native builders: what are the trade-offs?
> | Approach | Speed | Runs target code during build? |
> |---|---|---|
> | QEMU user-mode emulation | Slow, often several times to tens of times for compilation | Yes, emulated |
> | Cross-compilation | Native speed | No |
> | Native builder per architecture | Native speed | Yes, on real CPU |
>
> ```bash
> docker buildx create --name multiarch --driver docker-container --use
> docker buildx build --platform linux/amd64,linux/arm64 -t registry/app:1.0 --push .
> ```
>
> Cross-compile pattern, running the compiler natively:
>
> ```dockerfile
> FROM --platform=$BUILDPLATFORM golang:1.27 AS build
> ARG TARGETOS TARGETARCH
> WORKDIR /src
> COPY . .
> RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /app .
> ```
>
> Native nodes can be appended with `docker buildx create --append --name multiarch ssh://arm64-host`.
>
> Multi-platform output normally needs `--push`; `--load` of several platforms works only with the containerd image store.
>
> **Follow-up:** *Which would you choose?* — Cross-compile where the toolchain is good, and test on native hardware regardless.

> [!question]- 40. What are BuildKit cache mounts and remote caches, and how do they differ from layer caching?
> Layer caching is all or nothing: a step is reused or fully re-executed.
>
> A **cache mount** is a persistent directory available during a `RUN` but not stored in the image:
>
> ```dockerfile
> # syntax=docker/dockerfile:1
> COPY package*.json ./
> RUN --mount=type=cache,target=/root/.npm npm ci
> ```
>
> When the lockfile changes, the step re-runs, but npm only downloads what is missing.
>
> A **remote cache** solves ephemeral CI runners:
>
> ```bash
> docker buildx build \
>   --cache-from type=registry,ref=registry/app:cache \
>   --cache-to type=registry,ref=registry/app:cache,mode=max \
>   -t registry/app:1.0 --push .
> ```
>
> `mode=min` (default) exports only layers that end up in the final image; `mode=max` also exports intermediate stages, so the expensive builder stage is reused. It costs more storage and upload time.
>
> Important: cache mounts are **not** included in `--cache-to`. On a fresh runner they are empty unless the builder is persistent.
>
> **Follow-up:** *Which builder do you need for registry cache export?* — A `docker-container` or similar builder, or the default one with the containerd image store.

> [!question]- 41. Name the main container escape vectors.
> All of them come down to the shared kernel: something gives the container more access than the policy intended.
>
> | Vector | Hardening |
> |---|---|
> | `--privileged` | Narrow `--cap-add` / `--device` |
> | Docker socket mounted | Daemonless or remote builders |
> | Writable host paths (`/`, `/etc`) | Avoid, or mount read-only and narrow |
> | Broad capabilities, especially `CAP_SYS_ADMIN` | `--cap-drop=ALL`, add individually |
> | `--pid=host`, `--net=host`, `--ipc=host` | Reviewed exceptions only |
> | Kernel vulnerabilities (Dirty COW, Dirty Pipe, io_uring bugs) | Patch hosts, seccomp, gVisor or Kata |
> | Runtime vulnerabilities (e.g. runc CVE-2019-5736, CVE-2024-21626) | Patch runc and containerd |
>
> Most real incidents come from misconfiguration rather than zero-days. So admission policy that blocks the dangerous settings, plus runtime detection (unexpected mounts, shells, namespace changes), covers a lot.
>
> Configuration reduces what an attacker can do but cannot remove the shared-kernel risk. For hostile tenants you need a stronger boundary.
>
> **Follow-up:** *What is the first defence against kernel CVEs?* — A patched kernel; seccomp helps by blocking syscalls many exploits need.

> [!question]- 42. Why is `CAP_SYS_ADMIN` called "the new root"?
> Because it covers a huge, loosely related set of privileged operations: mounting and unmounting filesystems, creating and joining namespaces, many `ioctl`s and administrative syscalls.
>
> With it, a container may be able to remount protected paths read-write, or mount a cgroup v1 hierarchy and abuse `release_agent`, which makes the kernel execute a script on the **host** when a cgroup empties. In practice the default AppArmor profile blocks mounts, so these chains often also need confinement disabled, but you should not rely on that.
>
> Docker's default seccomp profile is also capability-aware: granting `SYS_ADMIN` unlocks syscalls such as `mount` that were filtered before.
>
> ```bash
> docker run --rm --cap-add=SYS_ADMIN alpine grep Cap /proc/self/status
> capsh --decode=<CapEff value>   # on a host with libcap tools
> ```
>
> In review I treat a request for `SYS_ADMIN` like a request for `--privileged`: ask which operation fails and look for a narrower capability, such as `BPF` or `PERFMON` for observability agents on newer kernels.
>
> **Follow-up:** *What do `--pid=host` and `--ipc=host` expose?* — All host processes, and host shared memory and IPC objects.

## Scenario

> [!question]- 43. A container keeps restarting with exit code 137. How do you investigate?
> 137 means `SIGKILL`. I find out who sent it.
>
> 1. **Check the state:**
>
> ```bash
> docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' app
> dmesg -T | grep -i -E 'oom|killed process'
> docker events --since 1h --filter container=app
> ```
>
> 2. **OOMKilled true, or a cgroup OOM in the kernel log:** the container hit its limit. Look at the memory graph. A steady climb suggests a leak; a spike suggests a big request or batch; an immediate kill suggests the limit is below startup needs. Check the JVM or Node heap settings against the limit, remembering non-heap memory.
> 3. **Global OOM in `dmesg`:** the host ran out of memory. Find the real consumer and set limits.
> 4. **No OOM, `stop`/`kill` events:** someone or something stopped it and it ignored `SIGTERM`: check PID 1 and signal handling.
> 5. **Orchestrated:** check liveness probe failures, which kill and restart.
>
> Fix: correct the leak or size the limit from measured peak plus headroom. Raising the limit alone only postpones a leak.
>
> Prevention: alert on memory close to the limit and on restart counts, and load test with production limits.

> [!question]- 44. `docker stop` always takes 10 seconds. What is wrong and how do you fix it?
> The process is not exiting on `SIGTERM`, so Docker waits the grace period and sends `SIGKILL`.
>
> 1. **See what PID 1 is:**
>
> ```bash
> docker top app
> docker inspect -f '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' app
> ```
>
> 2. **PID 1 is `/bin/sh -c ...`:** the shell form is used and the shell is not forwarding the signal. Switch to exec form.
> 3. **PID 1 is an entrypoint script:** make sure it ends with `exec "$@"`.
> 4. **PID 1 is the app:** it has no `SIGTERM` handler, and PID 1 gets no default action. Add a handler that stops accepting work, drains and exits, or run with `--init`.
> 5. **It has a handler but is slow:** draining takes longer than the grace period. Raise it (`docker stop -t 30`, `stop_grace_period` in Compose) or make shutdown faster.
> 6. **Process manager in between** (`npm start`): run the binary directly.
>
> Verify:
>
> ```bash
> time docker stop app
> docker inspect -f '{{.State.ExitCode}}' app   # should no longer be 137
> ```
>
> Also check `STOPSIGNAL`: some servers expect `SIGQUIT` for graceful shutdown.

> [!question]- 45. Two containers on "the same network" cannot resolve each other. Diagnose it.
> Verify the assumption first, because the usual cause is that they are not on the same network.
>
> 1. **Actual membership:**
>
> ```bash
> docker inspect web --format '{{json .NetworkSettings.Networks}}'
> docker network ls
> docker network inspect my-net --format '{{json .Containers}}'
> ```
>
> Watch for look-alike names: `my-net` versus `myproject_default` created by Compose, or two Compose projects each with their own network.
>
> 2. **Default bridge?** It has no name resolution. Move both to a user-defined network.
> 3. **DNS plumbing:**
>
> ```bash
> docker exec client cat /etc/resolv.conf     # 127.0.0.11
> docker exec client nslookup web
> ```
>
> 4. **Name mismatch:** resolution uses container name, service name or `--network-alias`, not the image name.
> 5. **Name resolves but connection fails:** then it is not DNS. Check that the server listens on `0.0.0.0` rather than `127.0.0.1`, and that you use the container port.
>
> Fix: `docker network connect my-net web`, or declare a shared external network in both Compose files.
>
> Prevention: define networks explicitly with fixed names.

> [!question]- 46. A container works, but `curl` from the host to the published port fails. What do you check?
> I walk the path from the application outward.
>
> 1. **Is it running and published?**
>
> ```bash
> docker ps
> docker port app
> ```
>
> An image `EXPOSE` without `-p` publishes nothing.
>
> 2. **Is the app listening, and on which address?** The most common cause is binding to `127.0.0.1` inside the container; NAT-ed traffic arrives on `eth0`.
>
> ```bash
> docker run --rm --net=container:app nicolaka/netshoot ss -tlnp
> ```
>
> 3. **Right container port?** `-p 8080:80` while the app listens on 3000 fails.
> 4. **Does it answer from inside its network namespace?** If yes, the app is fine and the problem is in publishing.
> 5. **Host side:** is the port bound by `docker-proxy`, or restricted to `127.0.0.1`? Are Docker's NAT rules present? Reloading or flushing the host firewall can delete them; restarting Docker recreates them.
> 6. **Remote clients only fail:** check cloud firewall rules, host `DOCKER-USER` rules and routing.
>
> ```bash
> iptables -t nat -L DOCKER -n
> docker logs app
> ```
>
> Also check for subnet overlap: a Docker bridge using the same range as a VPN or office network breaks return traffic.

> [!question]- 47. Large transfers hang across an overlay network, but ping works. Why?
> This pattern points to MTU. VXLAN adds about 50 bytes of headers over IPv4. If the underlay MTU is 1500, the container interface must be about 1450 (lower with encryption or a smaller underlay such as a VPN).
>
> Small packets (ping, TCP handshake) fit. Full-size segments do not, and if ICMP "fragmentation needed" messages are filtered, the connection stalls, often during TLS handshake or large responses.
>
> 1. **Test with the don't-fragment bit:**
>
> ```bash
> ping -M do -s 1422 <peer-container>   # 1422 + 28 = 1450
> ```
>
> 2. **Compare MTUs** inside containers, on the bridge and VXLAN device, and on the host NIC:
>
> ```bash
> ip link show
> tcpdump -ni eth0 udp port 4789
> ```
>
> 3. **Fix** by setting the network MTU:
>
> ```bash
> docker network create -d overlay \
>   --opt com.docker.network.driver.mtu=1400 app-net
> ```
>
> Existing networks need recreating. Also confirm the Swarm ports are open between hosts: TCP 2377, TCP and UDP 7946, UDP 4789.
>
> Prevention: derive container MTU from the underlay MTU in provisioning, and include a large-payload check in network tests.

> [!question]- 48. `macvlan` works on bare metal but not on cloud VMs. Why?
> `macvlan` gives each container its own MAC address on the parent interface. Cloud virtual networks only expect the MACs and IPs they assigned to the VM's virtual NIC, and drop the rest as anti-spoofing protection.
>
> Diagnosis:
>
> 1. From the container, try to reach the gateway and watch on the host:
>
> ```bash
> tcpdump -eni eth0 arp or icmp
> ```
>
> Frames leave with the container's MAC, but no replies come back.
>
> 2. Test from another VM on the subnet: nothing reaches the container.
>
> Also remember a normal Linux behaviour: the **host itself** cannot talk to its own macvlan containers through the parent interface. That is expected and not a cloud issue.
>
> Options:
>
> - Disabling source/destination check helps with some routed setups on some providers, but usually does not make unknown MACs work.
> - `ipvlan` shares the parent's MAC, so it gets further, but the extra IPs still have to be assigned or routed to that VM in the cloud network.
> - Most often the right answer is bridge with published ports, or the platform's native networking (for example a CNI that allocates IPs from the VPC).
>
> Prevention: test network designs on the real target platform, not only on a permissive hypervisor.

> [!question]- 49. A CI job mounts `/var/run/docker.sock` to build images. You are asked to review it.
> This gives the job root on the runner host. The socket is the real daemon's control API, not a sandbox.
>
> ```bash
> docker run --rm -it --privileged -v /:/hostfs alpine chroot /hostfs sh
> ```
>
> Any code in the job, including a malicious dependency install script, can do this. From there it can read other jobs' secrets, credentials on the host, and persist on the runner. Mounting the socket read-only does not help, because API requests still work.
>
> Alternatives, from preferred:
>
> | Option | Note |
> |---|---|
> | Rootless BuildKit or Buildah | No root daemon; may need specific seccomp/AppArmor or userns settings |
> | Remote BuildKit over mTLS | Isolated, disposable build hosts; client can still run arbitrary builds there |
> | Ephemeral VM per job | Strong boundary, socket access stays inside the VM |
>
> Kaniko was a common answer, but the original Google repository was archived in 2025, so I would not start new work on it. Privileged `dind` isolates the daemon's state but not the host.
>
> Interim measures: dedicated runners for trusted branches only, no production credentials on them, frequent rebuilds, and audit logging.

> [!question]- 50. Rootless `podman run -p 80:80 nginx` fails. Walk through the fix.
> The bind fails with `permission denied`; `rootlessport` (bridge networks) also names `ip_unprivileged_port_start`, while pasta, the default, reports its own bind error.
>
> 1. **Confirm the cause.** `podman run -p 8080:80 nginx` works, so the image and container are fine; only the host-side bind fails.
> 2. **Why:** the port forwarder that binds on the host is an unprivileged process, and the kernel reserves ports below `net.ipv4.ip_unprivileged_port_start` (default 1024).
> 3. **Options:**
>
> ```bash
> # A: lower the floor for the whole host
> sudo sysctl net.ipv4.ip_unprivileged_port_start=80
> echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/99-ports.conf
> ```
>
> - **A** affects every user on the host; weigh it on shared machines.
> - **B (rootless Docker):** `sudo setcap cap_net_bind_service=ep $(which rootlesskit)`, then restart the rootless daemon. This does not apply to Podman, which uses its own `rootlessport` or pasta. A package upgrade can drop the capability.
> - **C:** publish 8080 and put a load balancer, reverse proxy or firewall redirect in front on port 80.
>
> I would pick C where possible. What I would not do is switch to rootful or `--privileged`, which throws away the reason for using rootless.

> [!question]- 51. An arm64 image passed CI but crash-loops on real arm64 nodes. How do you approach it?
> "Built for both architectures" is not "verified on both".
>
> 1. **Read the error:**
>    - `exec format error`: a wrong-architecture binary, for example an amd64 binary downloaded by a hardcoded URL into the arm64 image.
>    - `Cannot find module` or symbol errors: a native dependency missing or built for a different libc or architecture.
>    - Segfault or `illegal instruction`: CPU feature assumptions, memory-ordering bugs, or page size (some arm64 kernels use 64 KB pages).
> 2. **Confirm what actually runs:** compare the pod's image digest with what CI tested, and check the files with `file` on the binaries.
> 3. **Reproduce on native arm64 hardware** with the same digest.
> 4. **Separate architecture from libc:** use the same base image family on amd64 and arm64. A failure that follows Alpine (musl) versus Debian (glibc) is a libc problem.
> 5. **Look at the CI path:** QEMU hides differences in timing, memory ordering and CPU features; cross-compiled binaries never ran at all.
>
> Fix: correct the dependency or download logic (use `TARGETARCH`), and add a native arm64 test stage as a required gate before the tag is published.
>
> Prevention: canary the new architecture on a small node pool first.

> [!question]- 52. CI image builds take 12 minutes even for a one-line change. How do you speed them up?
> Measure first:
>
> ```bash
> docker buildx build --progress=plain . 2>&1 | tee build.log
> grep -E 'CACHED|DONE' build.log
> ```
>
> 1. **Nothing is `CACHED`:** ephemeral runners have no local cache. Add `--cache-from`/`--cache-to type=registry,mode=max`, or use a persistent builder.
> 2. **Cache breaks at the dependency install:** fix ordering so manifests are copied and installed before the source.
> 3. **Cache breaks at `COPY . .` unexpectedly:** the context changes each run: `.git`, generated files, timestamps. Add `.dockerignore`:
>
> ```
> .git
> node_modules
> dist/
> *.log
> .env
> ```
>
> 4. **Early invalidation by build args:** a commit SHA or build date declared near the top and used in `RUN` busts everything after. Move it to the end.
> 5. **The install itself is slow:** add cache mounts and a nearby package mirror.
> 6. **Emulated arm64 leg:** cross-compile or use native builders.
> 7. **Big context or image:** check transfer and export times; use multi-stage builds.
>
> Prevention: track build duration and review Dockerfile changes for cache impact.

> [!question]- 53. An image has grown from 200 MB to 2 GB. How do you find and fix the cause?
> 1. **Find the heavy layer:**
>
> ```bash
> docker image history --no-trunc myimage
> docker history myimage --format '{{.Size}}\t{{.CreatedBy}}'
> ```
>
> Then inspect files with `dive` or by unpacking `docker save` output.
>
> 2. **Typical causes and fixes:**
>    - The build context was copied wholesale (`.git`, datasets, `node_modules`): add `.dockerignore`, copy specific paths.
>    - Build tools and dev dependencies in the runtime image: multi-stage, `npm ci --omit=dev`.
>    - Package caches: clean in the same `RUN`, for example `rm -rf /var/lib/apt/lists/*`, `pip --no-cache-dir`, or use cache mounts.
>    - Delete or `chown -R` in a later layer: deletion does not free space, and `chown` duplicates every file. Use `COPY --chown`.
>    - Base image changed from slim to full: switch back.
> 3. **Verify** size and that the app still works, since aggressive trimming can remove CA certificates, timezone data or shared libraries.
> 4. **Check history for secrets:** if the whole context was copied, `.env` or keys may have shipped. Rotate them.
>
> Prevention: an image size budget in CI and layer review on base image or Dockerfile changes.

> [!question]- 54. You deleted and recreated a database stack, but old data is still there. Explain.
> Named volumes outlive containers and images. `docker rm`, `docker rmi` and `docker compose down` all leave them.
>
> 1. **Look:**
>
> ```bash
> docker volume ls
> docker inspect db --format '{{json .Mounts}}'
> docker volume inspect myproject_dbdata
> ```
>
> Compose prefixes volume names with the project name, so the same project reattaches the same volume.
>
> 2. **Side effect:** the official PostgreSQL image runs initialization only on an empty data directory. Changing `POSTGRES_PASSWORD` or init scripts has no effect on an existing volume, which looks like "my config is ignored".
> 3. **If a reset is really intended** and the data is disposable or backed up:
>
> ```bash
> docker compose down -v
> # or: docker volume rm myproject_dbdata
> ```
>
> `-v` removes the named volumes declared in the file and anonymous ones. It is irreversible.
>
> 4. **If data must stay:** change the password inside the database and apply schema changes with migrations.
>
> The reverse surprise also happens: renaming the project directory changes the prefix, a new empty volume appears, and data seems lost although the old volume still exists.
