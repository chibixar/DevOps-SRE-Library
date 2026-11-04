# Deep Dive: Linux Networking & Netfilter

## Packet Journey Through the Kernel: Ingress

Tracing an inbound packet from NIC to application socket reveals every point where it can be dropped, filtered, or redirected — essential for debugging "packets vanish somewhere between the wire and my application."

1. **NIC receive**: hardware writes the frame into a ring buffer (RX ring) via DMA. If the ring buffer is full (host can't drain it fast enough), the NIC drops the frame and increments a hardware drop counter (`ethtool -S eth0 | grep -i drop`).
2. **Interrupt / NAPI poll**: the NIC raises an interrupt (or, under NAPI — New API — polling continues without further interrupts while packets are arriving, reducing interrupt storm under load) and the kernel driver pulls frames off the ring into an `sk_buff` (socket buffer, the kernel's universal packet representation).
3. **netfilter PREROUTING hook**: the first netfilter hook point, *before* routing. In order: raw-table rules (`-t raw`, used to disable connection tracking for specific traffic), the conntrack lookup (a new connection gets its entry here; if `nf_conntrack_max` is exceeded, the packet is dropped with no signal to the application), then mangle and NAT (DNAT) rules.
4. **Routing decision**: the kernel consults the routing table to decide if the packet is for a local socket or needs forwarding. This determines whether it proceeds through the `INPUT` chain (destined locally) or `FORWARD` chain (being routed through, e.g. this host acting as a router/gateway).
5. **netfilter INPUT hook** (if locally destined): filter rules (ACCEPT/DROP/REJECT) evaluate here. This is where most host-based firewall rules live; they can already match on conntrack state.
6. **Conntrack confirm**: after the packet passes the filters, a new connection's entry is committed to the connection tracking table; later packets match it at step 3.
7. **Protocol stack processing**: TCP/UDP layer handling — sequence number validation, checksum verification, reassembly if fragmented.
8. **Socket delivery**: the packet's destination port/address is matched to a socket's receive queue (`sk_rcvbuf`). If the receive buffer is full (application isn't reading fast enough; TCP normally shrinks the advertised window first), packets are dropped and a counter increments (`TcpExtTCPRcvQDrop`, or `UdpRcvbufErrors` for UDP). `TcpExtListenOverflows`/`TcpExtListenDrops` are a different thing: a full accept queue on a listening socket.

```bash
ethtool -S eth0 | grep -iE 'drop|discard|error'   # NIC-level drops
cat /proc/net/softnet_stat                         # per-CPU softirq packet processing stats (2nd column = drops)
nstat -az | grep -i drop                           # kernel network stack drop counters by type
ss -tnlp                                            # listening sockets, check Recv-Q/Send-Q for backlog
```

---

## netfilter Architecture: Tables, Chains, Hooks

netfilter defines five hook points in the packet path (`PREROUTING`, `INPUT`, `FORWARD`, `OUTPUT`, `POSTROUTING`). `iptables` organizes rules into tables, each table registering at specific hooks:

| Table | Purpose | Hooks used |
|---|---|---|
| `raw` | Exempt traffic from conntrack (performance, or protocols conntrack handles poorly) | PREROUTING, OUTPUT |
| `mangle` | Packet header modification (TTL, TOS/DSCP marking) | All five |
| `nat` | Source/destination address translation | PREROUTING, INPUT, OUTPUT, POSTROUTING (not FORWARD — NAT decision made once per connection, cached in conntrack) |
| `filter` | Accept/drop/reject decisions (default table) | INPUT, FORWARD, OUTPUT |
| `security` | SELinux/AppArmor-related marking | INPUT, FORWARD, OUTPUT |

Processing order within a single packet's traversal, for a locally-destined packet: `raw/PREROUTING` → conntrack → `mangle/PREROUTING` → `nat/PREROUTING` (DNAT) → routing decision → `mangle/INPUT` → `filter/INPUT` → local delivery.

```bash
iptables -t nat -L -n -v --line-numbers      # NAT table rules with packet/byte counters
iptables -t filter -L INPUT -n -v
iptables-save > /tmp/rules.backup             # dump entire ruleset for inspection/backup
conntrack -L -p tcp                            # list TCP connections being tracked
conntrack -S                                   # conntrack subsystem statistics (insert failures, etc.)
```

---

## iptables vs nftables

```bash
# iptables: match-action rule, append to chain
iptables -A INPUT -p tcp --dport 443 -j ACCEPT

# nftables: equivalent, but rules live in named tables/chains you define
nft add rule inet filter input tcp dport 443 accept
```

| | iptables | nftables |
|---|---|---|
| Rule evaluation | Linear scan per chain, O(n) in rule count | Can use sets/maps for O(1)-ish lookups at scale |
| Syntax | Fixed built-in tables (filter, nat, mangle) | User-defined table/chain names and structure |
| Atomic ruleset reload | Per table only (iptables-restore commits each table atomically) | Yes, the whole ruleset in one transaction |
| Kernel status | Legacy, translated to nftables backend on modern kernels (iptables-nft) | Native, actively developed |
| Used by Kubernetes | kube-proxy iptables mode (legacy but still common) | kube-proxy nftables mode (newer), Cilium uses eBPF instead of either |

**Why this matters for Kubernetes:**

- **Rule count scales with the cluster** — kube-proxy's iptables mode programs one or more rules per Service/Endpoint.
- **Two costs at thousands of Services/Endpoints** — linear rule evaluation becomes a measurable per-packet latency problem, and control-plane update latency suffers because every Service change requires regenerating large rule sets.
- **The direct motivation** for nftables-mode kube-proxy and eBPF-based dataplanes (Cilium), both of which use hash-map lookups instead of linear chain traversal.

---

## Conntrack Deep Dive

Conntrack maintains a hash table of connection tuples (protocol, source IP/port, destination IP/port, and for NAT, the translated tuple) along with connection state (`NEW`, `ESTABLISHED`, `RELATED`, `INVALID` for TCP; analogous pseudo-states for UDP/ICMP based on timeout heuristics since those protocols have no real connection state).

```bash
conntrack -L -o extended | head               # detailed view: timeout remaining, state, mark
sysctl net.netfilter.nf_conntrack_max          # table size ceiling
sysctl net.netfilter.nf_conntrack_count        # current entries (compare against max)
sysctl net.netfilter.nf_conntrack_tcp_timeout_established  # default 432000s (5 days!)
```

**Failure mode — conntrack table exhaustion:**

- **Trigger** — `nf_conntrack_count` approaches `nf_conntrack_max`; new connection attempts then fail silently at the netfilter layer.
- **What each side sees** — `dmesg` shows `nf_conntrack: table full, dropping packet`; the application sees only a connection timeout (packets are silently dropped, no RST is sent), with no indication the cause was a kernel table limit rather than a network or remote-service problem.
- **Where it bites** — high-churn systems: NAT gateways, Kubernetes nodes with many short-lived Service connections, hosts behind a load balancer.
- **Fix, part 1** — raise `nf_conntrack_max` proportional to expected concurrent connections. Rule of thumb: several times peak concurrent connections, since table slots aren't instantly reclaimed on connection close — they linger per timeout.
- **Fix, part 2** — ensure `nf_conntrack_buckets` (hash table size) scales with it, to avoid hash collision degradation.

**Why ESTABLISHED timeout defaults matter:**

- **The default is 5 days.** A connection that's gone idle — client crashed without sending FIN, network partition ate the FIN — occupies a conntrack slot for up to that long.
- **On high-churn systems** this accumulates stale entries that silently consume table capacity.
- **Hardening step** — tune it down (e.g. to 1 hour for typical HTTP workloads, lower if you understand your traffic's idle patterns) once conntrack exhaustion has been identified as a risk.

---

## NAT Mechanics: SNAT, DNAT, Masquerade

- **DNAT** (Destination NAT): rewrites the destination address, typically used for port-forwarding/ingress (a packet arriving for the load balancer's public IP gets its destination rewritten to a backend pod/container IP).
- **SNAT** (Source NAT): rewrites the source address, typically for egress (outbound packets from a private-IP container get the node's/gateway's public-facing IP as source so return traffic routes back correctly).
- **MASQUERADE**: a dynamic form of SNAT that automatically uses the outgoing interface's current IP — necessary when the interface's IP isn't static or known in advance (common on cloud instances, home routers with DHCP WAN addresses).

```bash
iptables -t nat -A PREROUTING -p tcp --dport 8080 -j DNAT --to-destination 10.0.1.5:80
iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE
```

**Why NAT hooks PREROUTING/INPUT/OUTPUT/POSTROUTING, but not FORWARD:**

- **NAT decisions are made once per connection** and the translation is cached in the conntrack entry.
- **Subsequent packets** in the same connection are translated automatically from that cached state, without re-evaluating NAT table rules.
- **Consequence** — NAT rules matching on things like TCP flags behave unexpectedly if you expect them to apply per-packet; they only evaluate for the first packet establishing the conntrack entry.

---

## Socket Buffers and the Throughput-Latency Relationship

TCP throughput on a single connection is fundamentally bounded by `min(congestion window, receive window) / RTT`. Socket buffer sizing controls the receive window ceiling:

```bash
sysctl net.ipv4.tcp_rmem    # min default max, in bytes — autotuning range for receive buffer
sysctl net.ipv4.tcp_wmem    # same for send buffer
sysctl net.core.rmem_max    # ceiling for explicit SO_RCVBUF requests (does not cap tcp_rmem autotuning)
sysctl net.core.wmem_max
```

- **Where it bites** — high bandwidth-delay-product links, e.g. cross-region connections with 100+ms RTT and multi-Gbps capacity. Default buffer sizes cap achievable throughput far below link capacity.
- **Classic symptom** — a single TCP stream achieving only a fraction of available bandwidth on a long-haul connection, despite no packet loss.
- **Fix** — raise `tcp_rmem`/`tcp_wmem` max values and `net.core.rmem_max`/`wmem_max` to accommodate the calculated bandwidth-delay product (bandwidth × RTT).

---

## Debugging Workflow: "Packets Aren't Arriving"

A structured elimination process, in order of where packets are most commonly silently dropped:

1. **NIC/driver level**: `ethtool -S` for hardware drops, ring buffer overruns.
2. **softirq/NAPI level**: `/proc/net/softnet_stat` — non-zero in the 2nd column (drops) means the kernel couldn't process packets fast enough from the NIC queue, often a CPU/interrupt-affinity issue on high packet-rate systems.
3. **netfilter raw/conntrack**: `conntrack -S` for insertion failures, `dmesg` for table-full messages.
4. **netfilter filter rules**: explicit DROP/REJECT rules — `iptables -L -n -v` with counters to see which rule is actually matching (a rule with a nonzero packet counter that shouldn't be matching indicates a rule-ordering or specificity bug).
5. **Socket receive buffer**: `ss -tn` showing a persistently large `Recv-Q` (data not yet read), or `netstat -s | grep -i "buffer errors"` — application not reading fast enough.
6. **Application-level**: only after the above are ruled out — is the application actually listening on the expected interface/port (`0.0.0.0` vs `127.0.0.1` binding mistakes are extremely common)?

```bash
tcpdump -i eth0 -n 'tcp port 443' -c 20     # capture at the wire to confirm packets ARE arriving at the NIC
tcpdump -i any -n icmp                       # check if ICMP (needed for PMTUD) is being filtered somewhere
```

If `tcpdump` on the receiving host's interface shows the packet arriving but the application never sees it, the drop is happening somewhere in steps 2-5 above — narrowing between kernel-stack and netfilter versus application-level is the single most valuable diagnostic fact `tcpdump` provides in this workflow.
