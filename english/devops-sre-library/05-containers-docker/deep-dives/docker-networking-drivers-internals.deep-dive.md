# Deep Dive: Docker Networking Drivers — Internals

## The Packet Path for Each Driver

Tier 1 covers the driver comparison table; this deep-dive traces the actual packet path for each, since "how does a packet actually get from container A to container B" is where production networking incidents live.

### `bridge` (default and user-defined)

```
container eth0 (veth peer A) <---> veth peer B (host side) <---> docker0/br-<id> bridge <---> host eth0 (via iptables MASQUERADE for outbound)
```

- **veth pair** — each container gets a `veth` (virtual ethernet) pair: one end lives inside the container's network namespace as `eth0`, the other is attached to the bridge device on the host.
- **Bridge device** — `docker0` for the default bridge, `br-<network-id>` for user-defined bridges.
- **Same-bridge traffic** — the bridge acts as a kernel-level L2 switch; frames between two containers on the *same* bridge are switched directly, never leaving the host's networking stack.
- **Outbound** — NAT'd via an iptables `MASQUERADE` rule in the `POSTROUTING` chain, rewriting the container's private-range source IP to the host's own address.

```bash
iptables -t nat -L POSTROUTING -n | grep MASQUERADE
# MASQUERADE  all  --  172.17.0.0/16  0.0.0.0/0
bridge link show                                    # shows veth pairs attached to which bridge
```

**Gotcha:** inbound port publishing (`-p 8080:80`) is implemented by a `DNAT` rule in the `PREROUTING`/`DOCKER` chain, and by default Docker also starts a `docker-proxy` process that listens on the host port (`userland-proxy`, on by default).

- **Symptom** — `ss -tlnp` shows port 8080 owned by `docker-proxy`, not by your application; with `"userland-proxy": false` no listener appears at all, even though the published port still works.
- **Why** — remote traffic is rewritten by `iptables` before it reaches any local socket; `docker-proxy` covers paths NAT does not (such as some loopback and IPv6-to-IPv4 connections).

### `host`

No `veth` pair, no bridge, no NAT — the container's network namespace *is* the host's network namespace. A process binding port 80 inside such a container binds port 80 on the host directly, competing for the same port space as every other host process and every other `host`-networked container. Highest performance (zero NAT/bridging overhead) but zero network isolation.

### `overlay` (Swarm, VXLAN)

```
container eth0 <-> veth <-> bridge <-> vxlan interface <-> UDP/4789 <-> physical network <-> remote host's vxlan interface <-> remote bridge <-> remote container
```

- **Encapsulation** — each container's L2 frame is wrapped inside a UDP packet (VXLAN, typically UDP port 4789).
- **Effect** — two containers on *different physical hosts* appear to share a flat L2 network regardless of the underlying physical network topology.
- **What the physical network sees** — only UDP traffic between the two host IPs; the container-to-container L2 semantics are entirely a tunnel-layer illusion maintained by VXLAN encapsulation/decapsulation at each host.

**Why this matters:** VXLAN encapsulation adds a fixed per-packet header overhead (50 bytes typically: outer IP/UDP/VXLAN headers) that reduces effective MTU.

| Physical MTU | Container-facing MTU | Outcome |
|---|---|---|
| 1500 (tight boundary) | 1500 (not adjusted) | Fragmentation or silent packet drops for larger payloads |
| 1500 | Explicitly lowered, typically to 1450 | Room left for the encapsulation header |

### `macvlan`

```
container eth0 (own MAC, own IP on physical subnet) <-> macvlan sub-interface on host NIC <-> physical switch
```

Each container gets its own MAC address and appears as a genuinely distinct Layer 2 device directly on the physical network — no bridge, no NAT, no port mapping; the container is addressable by its own IP exactly like any other physical/VM host on that subnet. Used when containers need to be first-class citizens on the physical network (legacy applications expecting a real routable IP, certain network appliance/monitoring use cases).

**Gotcha:** most cloud provider virtual NICs (AWS ENI, etc.) reject promiscuous-mode traffic and unexpected source MACs by default as an anti-spoofing security measure.

- `macvlan` frequently does not work unmodified in cloud VM environments without explicitly disabling source/destination-check or MAC-address filtering at the cloud provider's virtual networking layer.
- A frequent surprise for engineers who only tested `macvlan` on bare-metal or fully permissive hypervisor setups.

---

## Worked Example: Two Containers on the Same Custom Bridge Can't Resolve Each Other by Name

**Symptom:** `docker run --network my-net --name web nginx` and `docker run --network my-net alpine ping web` fails to resolve `web` — despite both being correctly explained by Tier 1 as "user-defined bridges support name resolution," something is still broken.

1. **First hypothesis: wrong network entirely.** Confirm both containers are actually attached to the *same* network:
   ```bash
   docker inspect web --format '{{json .NetworkSettings.Networks}}' | jq 'keys'
   docker inspect <alpine-container> --format '{{json .NetworkSettings.Networks}}' | jq 'keys'
   ```
   - If these don't match (e.g. one container attached to `my-net`, the other accidentally left on the default `bridge` because the `--network` flag was only applied to one `docker run` invocation), this is the entire root cause.
   - In this scenario the two outputs look the same at a glance (`my-net` and `my_net`), so the investigation moves on.

2. **Second hypothesis: embedded DNS server reachability.** Docker's user-defined bridge networks run an embedded DNS resolver at `127.0.0.11` inside each container's own network namespace.
   - Not a single shared DNS server IP across containers — each container gets its *own* local resolver listening on that same loopback-like address, which proxies to Docker's actual internal name resolution logic.
   ```bash
   docker exec <alpine-container> cat /etc/resolv.conf
   # nameserver 127.0.0.11
   docker exec <alpine-container> nslookup web
   ```
   - If `nslookup web` against `127.0.0.11` fails but `127.0.0.11` itself is reachable (no connection refused), the issue is the name registration itself, not DNS plumbing.
   - Check the exact container `--name` versus what's being queried — resolution is keyed on the container name or an explicit `--network-alias`, not the image name (a common mix-up when the image is also literally named `web`).

3. **Third hypothesis (the actual root cause in this incident): two different networks that merely *look* related.**
   - **Ruled out along the way** — no firewall/NetworkPolicy-equivalent is in play here.
   - **The real culprit** — `docker compose` implicit network creation:
     - the alpine container was started via plain `docker run --network my-net` (correct);
     - `web` was actually started by a Compose project named `my` with a network keyed `net`;
     - Compose prefixes network names with the project name (`<project>_<network>`), so it created `my_net`, not `my-net`.
   - `docker network ls` shows two distinct networks:
   ```bash
   docker network ls
   # NETWORK ID     NAME              DRIVER
   # abc123         my-net            bridge
   # def456         my_net            bridge
   docker network inspect my-net --format '{{json .Containers}}' | jq
   # confirms which actual containers (by ID) are attached — the source of truth over names/flags
   ```
   - **Fix** — explicitly attach both containers to the literal same network ID/name (`docker network connect my-net <container>` for any already-running container attached to the wrong network).
   - **Generalizable lesson** — **always verify network membership via `docker network inspect`'s container list rather than trusting `--network` flags or Compose file network names at face value**; name collisions across separately-created networks (manual vs Compose-managed, or across different Compose projects) are a frequent, non-obvious root cause of "same network name, different actual network" DNS resolution failures.

**Why this matters:** the default-bridge-vs-user-defined-bridge DNS distinction (Tier 1) explains the *category* of failure engineers expect, but most real-world "containers on the same network can't resolve each other" incidents are network-identity confusion:

- wrong network;
- two similarly-named networks;
- a container silently left on the wrong network due to a Compose/orchestration detail.

> **Key insight:** these outnumber fundamental DNS mechanism failures — the embedded DNS server itself is reliable once both containers are confirmed to genuinely share one network ID, which should be the first thing verified, not the last.
