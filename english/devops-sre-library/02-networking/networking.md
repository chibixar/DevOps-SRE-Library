# Networking

## Table of Contents
- [OSI and TCP/IP Models](#osi-and-tcpip-models)
- [Ethernet & ARP](#ethernet--arp)
- [IP Addressing & Subnetting](#ip-addressing--subnetting)
- [Routing Fundamentals](#routing-fundamentals)
- [TCP](#tcp)
- [UDP](#udp)
- [TCP vs UDP](#tcp-vs-udp)
- [DNS](#dns)
- [TLS/SSL](#tlsssl)
- [HTTP/1.1, HTTP/2, HTTP/3](#http11-http2-http3)
- [Load Balancing](#load-balancing)
- [NAT](#nat)
- [Firewalls & Security Groups](#firewalls--security-groups)
- [VPNs & Tunneling](#vpns--tunneling)
- [Network Troubleshooting Toolkit](#network-troubleshooting-toolkit)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## OSI and TCP/IP Models

The OSI model (7 layers) is the conceptual teaching reference; the TCP/IP model (4-5 layers) is what's actually implemented. Interview answers should map concepts fluidly between both.

| OSI Layer | TCP/IP Layer | Examples |
|---|---|---|
| 7 Application | Application | HTTP, DNS, SSH, gRPC |
| 6 Presentation | Application | TLS (often discussed here or at session) |
| 5 Session | Application | TLS session management, sockets API |
| 4 Transport | Transport | TCP, UDP |
| 3 Network | Internet | IP, ICMP, routing |
| 2 Data Link | Link | Ethernet, ARP, switches |
| 1 Physical | Link | Cabling, radio, electrical signaling |

**Gotcha:** "Layer 7 load balancing" vs "Layer 4 load balancing" is one of the most common interview questions — L4 operates on IP/port only (fast, protocol-agnostic, can't inspect HTTP headers/paths), L7 terminates and inspects the application protocol (enables path-based routing, header manipulation, but costs more CPU and adds a hop in the TLS trust chain if terminating TLS).

---

## Ethernet & ARP

Ethernet frames carry IP packets across a local segment using MAC addresses. ARP (Address Resolution Protocol) resolves an IP address to a MAC address within a broadcast domain; ARP caches avoid repeated broadcast lookups.

```bash
ip link show                   # interfaces, MAC addresses, MTU
ip neigh show                  # ARP/neighbor cache
arping -c 3 192.168.1.1        # manual ARP probe
```

**Gotcha:** ARP cache poisoning (deliberate or via misconfiguration, e.g. duplicate IP on a segment) causes intermittent, hard-to-diagnose connectivity — symptoms look like packet loss but are actually traffic being delivered to the wrong host.

---

## IP Addressing & Subnetting

CIDR notation (`10.0.0.0/16`) expresses a network address plus prefix length indicating how many leading bits are fixed (network portion) vs variable (host portion). A `/24` has 256 addresses (254 usable after network/broadcast reservation); a `/16` has 65,536.

| CIDR | Addresses | Common use |
|---|---|---|
| /32 | 1 | Single host route |
| /24 | 256 | Typical subnet |
| /16 | 65,536 | Typical VPC |
| /8 | 16,777,216 | Rare, very large private allocation |

```bash
ipcalc 10.0.0.0/22                 # subnet calculator: network, broadcast, usable range
```

**Gotcha:** in cloud VPCs the platform reserves some addresses in every subnet. AWS reserves 5 (the first four and the last), so a `/24` gives 251 usable IPs, not 254; GCP reserves 4 in a primary range (the first two and the last two), giving 252. A frequent source of off-by-a-few capacity planning mistakes.

---

## Routing Fundamentals

A routing table maps destination prefixes to next-hops. The longest-prefix match wins when multiple routes could apply. Static routes are manually configured; dynamic routing protocols (BGP, OSPF) propagate routes automatically across larger networks.

```bash
ip route show                         # kernel routing table
ip route get 8.8.8.8                   # which route/interface would be used for this destination
traceroute 8.8.8.8                     # hop-by-hop path (uses TTL expiry + ICMP)
mtr 8.8.8.8                            # continuous traceroute + loss/latency stats per hop
```

**Comparison — static vs dynamic routing:**

| | Static | Dynamic (BGP/OSPF) |
|---|---|---|
| Configuration | Manual, per-route | Protocol propagates routes automatically |
| Convergence on failure | None (manual intervention) | Automatic rerouting around failures |
| Use case | Small/simple networks, cloud route tables | ISP backbones, multi-region/multi-DC failover, cloud VPN/Direct Connect routing |

**Gotcha:** asymmetric routing (traffic out one path, return traffic via another) breaks stateful firewalls/NAT that expect to see both directions of a flow — common when multiple network paths exist (multiple NAT gateways, ECMP routing) without session affinity.

---

## TCP

TCP provides reliable, ordered, connection-oriented byte-stream delivery via sequence numbers, acknowledgments, retransmission, and flow/congestion control.

**Three-way handshake:**
```
Client -> SYN (seq=x)              -> Server
Client <- SYN-ACK (seq=y, ack=x+1) <- Server
Client -> ACK (ack=y+1)            -> Server
```

**Four-way teardown (or three-way with combined FIN-ACK):**
```
Client -> FIN -> Server
Client <- ACK <- Server
Client <- FIN <- Server
Client -> ACK -> Server
```

Key mechanisms:
- **Sequence/ACK numbers**: every byte is numbered; ACKs confirm receipt, enabling retransmission of lost segments.
- **Flow control**: receiver advertises a window size limiting how much unacknowledged data the sender can have in flight, preventing receiver buffer overflow.
- **Congestion control**: sender-side algorithm (see deep-dive) limiting send rate based on inferred network capacity, preventing network-level congestion collapse.
- **TIME_WAIT**: after active close, the closing side holds the connection in `TIME_WAIT` for 2×MSL (Maximum Segment Lifetime, typically giving ~60s total) to absorb any delayed duplicate segments from the old connection before the tuple can be reused.

```bash
ss -tn state established            # established TCP connections
ss -tn state time-wait | wc -l      # count TIME_WAIT connections
cat /proc/sys/net/ipv4/tcp_fin_timeout  # FIN_WAIT_2 timeout; does not change TIME_WAIT
sysctl net.ipv4.tcp_tw_reuse        # allow reusing TIME_WAIT sockets for new outgoing connections
```

**Gotchas:**
- A large number of connections stuck in `TIME_WAIT` on a high-throughput client (e.g. a load generator or proxy making many short-lived outbound connections) can exhaust the ephemeral port range, causing `EADDRNOTAVAIL` — fixed by connection pooling/keep-alive (preferred) or `tcp_tw_reuse` (use carefully, only safe for outgoing connections, not for listening sockets accepting from many clients behind NAT).
- "Half-open" connections (one side thinks it's established, the other has silently gone away — common after an abrupt network partition or a crashed peer that never sent FIN/RST) are invisible until a keepalive or an actual data send attempt times out; TCP keepalive defaults are often far too slow (hours) for failure detection at application-relevant timescales, so application-level heartbeats are typically used instead.

---

## UDP

UDP is connectionless and unreliable: no handshake, no retransmission, no ordering guarantee, no congestion control (the application or a protocol built on top, like QUIC, must implement any of these if needed). This minimal overhead makes it suitable for latency-sensitive or loss-tolerant workloads.

```bash
ss -un                              # UDP sockets
nc -u -l 5000                       # listen on UDP port (netcat)
```

---

## TCP vs UDP

| | TCP | UDP |
|---|---|---|
| Connection | Connection-oriented (handshake) | Connectionless |
| Reliability | Guaranteed delivery, retransmission | None, packets can be lost silently |
| Ordering | Guaranteed | None |
| Overhead | Higher (headers, ACKs, handshake) | Minimal |
| Congestion control | Built-in | None (unless layered on top, e.g. QUIC) |
| Use cases | HTTP, databases, SSH — anything needing correctness | DNS queries, video/voice streaming, gaming, metrics (StatsD) |

---

## DNS

Hierarchical, distributed name resolution. Full resolution chain: stub resolver (on the client) → recursive resolver (ISP or public like 8.8.8.8/1.1.1.1) → root servers → TLD servers (.com, .org) → authoritative nameservers for the domain.

| Record type | Purpose |
|---|---|
| A | Hostname → IPv4 address |
| AAAA | Hostname → IPv6 address |
| CNAME | Alias to another hostname (cannot coexist with other records at the same name) |
| MX | Mail exchange server, with priority |
| TXT | Arbitrary text — SPF/DKIM/domain verification |
| NS | Delegates a subdomain/zone to specific nameservers |
| SOA | Zone authority metadata (serial number, refresh/retry/expire timers) |
| SRV | Service location (port + host) for protocol-specific discovery |
| PTR | Reverse DNS (IP → hostname) |

```bash
dig example.com A +short
dig example.com NS
dig +trace example.com              # show full resolution path from root servers
dig -x 8.8.8.8                      # reverse lookup
nslookup example.com
```

**Gotchas:**
- DNS TTL governs how long resolvers cache a record — low TTLs (common before a planned cutover/failover) increase query load and latency sensitivity to resolver round-trips; high TTLs delay propagation of changes, a classic trade-off during DNS-based failover or blue-green cutovers.
- Clients and intermediate resolvers often cache far more aggressively or far less predictably than the TTL suggests (browser DNS cache, OS-level cache, misbehaving resolvers ignoring TTL) — "why does DNS caching break during failover" is really "you don't control every cache in the chain, and some ignore your TTL entirely," making health-check-based failover (not pure DNS TTL expiry) necessary for fast, reliable cutovers.
- CNAME records cannot coexist with other record types at the same name (e.g. can't have both a CNAME and a TXT record for the same apex-adjacent name) — this is why root/apex domains typically can't use a CNAME (can't alias the zone apex while also having required NS/SOA records at that name) and need an A record or provider-specific "ALIAS"/"ANAME" workaround instead.

---

## TLS/SSL

TLS provides confidentiality, integrity, and (usually) authentication over a transport connection, almost always TCP. "SSL" is the deprecated predecessor name still used colloquially. Modern deployments use TLS 1.2 or 1.3 exclusively; TLS 1.0/1.1 are considered insecure and disabled by default in current software.

Core concepts:
- **Certificate chain**: a leaf certificate (for your domain) is signed by an intermediate CA, which is signed by a root CA trusted by the client's trust store. Servers must present the full chain (leaf + intermediates) — missing intermediates is one of the most common TLS misconfiguration errors, often invisible to the server operator because their own browser already cached the intermediate from a prior visit elsewhere.
- **SNI (Server Name Indication)**: the hostname the client is requesting is sent *unencrypted* in the TLS ClientHello, even in TLS 1.3, unless Encrypted Client Hello (ECH) is used, allowing a server to present the correct certificate when hosting multiple domains on one IP. Without SNI, each HTTPS-serving domain would need its own IP.
- **Forward secrecy**: modern cipher suites use ephemeral key exchange (ECDHE) so that compromise of the server's long-term private key doesn't allow retroactive decryption of previously captured traffic.

```bash
openssl s_client -connect example.com:443 -servername example.com   # inspect certificate chain, protocol version
openssl x509 -in cert.pem -noout -dates -subject -issuer            # cert validity window, subject, issuer
curl -vI https://example.com 2>&1 | grep -i "SSL\|TLS"
```

**Comparison — TLS 1.2 vs TLS 1.3:**

| | TLS 1.2 | TLS 1.3 |
|---|---|---|
| Handshake RTTs | 2 | 1 (0 with 0-RTT early data on resumption) |
| Cipher suite negotiation | Many legacy options possible | Drastically reduced, only AEAD ciphers |
| Forward secrecy | Optional (depends on cipher choice) | Mandatory |

**Gotchas:**
- Certificate expiry remains one of the single most common self-inflicted outages in the industry — automated renewal (ACME/Let's Encrypt, cert-manager in Kubernetes) with alerting on renewal failure (not just expiry proximity) is the standard mitigation.
- Clock skew on either endpoint breaks certificate validity checks (`notBefore`/`notAfter`) in ways that look like a networking or certificate problem but are actually an NTP/time-sync problem.

---

## HTTP/1.1, HTTP/2, HTTP/3

| | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Transport | TCP | TCP | QUIC (over UDP) |
| Multiplexing | No (head-of-line blocking per connection, mitigated by multiple parallel connections) | Yes, multiple streams per TCP connection | Yes, streams independent even at transport level |
| Head-of-line blocking | Yes | Reduced (app layer) but still exists at TCP layer (one lost packet blocks all streams) | Eliminated (QUIC streams are independent, loss on one stream doesn't block others) |
| Header compression | None | HPACK | QPACK |
| Connection setup | TCP handshake + TLS handshake (sequential) | Same as HTTP/1.1 | Combined QUIC+TLS 1.3 handshake, fewer RTTs |

**Gotcha:** HTTP/2's multiplexing solves application-layer head-of-line blocking but a single lost TCP segment still stalls *all* multiplexed streams on that connection until retransmission completes — this residual TCP-layer HOL blocking is the specific problem QUIC/HTTP3 was designed to solve by moving multiplexing below the reliability layer.

---

## Load Balancing

| Layer | Operates on | Examples |
|---|---|---|
| L4 | IP + port, no payload inspection | NLB (AWS), raw HAProxy TCP mode, IPVS |
| L7 | Full HTTP(S) request (headers, path, cookies) | ALB (AWS), nginx, HAProxy HTTP mode, Envoy |

**Algorithms:**

| Algorithm | Behavior | Best for |
|---|---|---|
| Round robin | Cycles through backends sequentially | Uniform backend capacity/request cost |
| Least connections | Routes to backend with fewest active connections | Variable request duration |
| Weighted round robin | Round robin biased by assigned weight | Heterogeneous backend capacity |
| IP hash / consistent hash | Routes based on client identifier hash | Session affinity without shared session store |
| Random (power of two choices) | Picks 2 random backends, routes to the less loaded | High-throughput systems where perfect state tracking is too costly |

**Gotchas:**
- Health check misconfiguration (checking a shallow `/health` endpoint that doesn't exercise real dependencies) causes a load balancer to keep routing traffic to a backend that's actually failing downstream calls — a classic cause of "load balancer says healthy, users report errors."
- Client-side connection reuse/keep-alive combined with simplistic round-robin at connection-establishment time, but not per-request, causes severe load imbalance if request costs vary — long-lived connections can pin disproportionate load to whichever backend happened to be selected when the connection was opened. This is the direct motivation for L7 (per-request) load balancing or protocols with built-in multiplexed connection balancing.

---

## NAT

See `01-linux-systems` for kernel-level netfilter NAT mechanics. Conceptually: NAT rewrites IP addresses (and often ports) to allow many private-address hosts to share one or a few public addresses — essential given IPv4 exhaustion, but it breaks the end-to-end addressing model, complicating peer-to-peer protocols (hence STUN/TURN/ICE for things like WebRTC) and requiring careful handling of connection state for any inbound-initiated traffic.

---

## Firewalls & Security Groups

| | Stateful firewall (security groups) | Stateless firewall (NACLs) |
|---|---|---|
| Return traffic | Automatically allowed (tracked by connection state) | Must be explicitly allowed by a separate rule |
| Evaluation | All rules evaluated, allow wins | Ordered, first match wins |
| Scope (AWS) | Attached to ENI/instance | Attached to subnet |

**Gotcha:** forgetting that stateless ACLs require explicit *outbound* rules for the return traffic of an *inbound* connection (and vice versa) is one of the most common AWS networking misconfigurations for engineers used to stateful-only firewalls.

---

## VPNs & Tunneling

| Type | Mechanism | Use case |
|---|---|---|
| Site-to-site IPsec | Encrypts/encapsulates IP packets between gateways | Connecting on-prem to cloud VPC |
| WireGuard | Modern, minimal-code, UDP-based tunnel with strong default crypto | Simpler, faster alternative to IPsec/OpenVPN |
| GRE | Encapsulation without encryption | Tunneling non-IP or overlay traffic where confidentiality isn't the goal |
| VPC Peering / Transit Gateway | Cloud-native routing-level connection, no encapsulation overhead | Connecting VPCs without traversing the public internet |

---

## Network Troubleshooting Toolkit

```bash
ping -c 4 host                       # basic reachability + latency
traceroute / mtr host                # path + per-hop loss/latency
dig / nslookup                        # DNS resolution
curl -v https://host                  # full request/response including TLS handshake detail
tcpdump -i eth0 -n host <ip> and port 443    # packet capture
ss -tunlp                             # socket state inventory
nc -zv host port                      # TCP port reachability check
openssl s_client -connect host:443    # TLS-layer diagnostics
```

**Diagnostic order for "can't reach service X":**
1. DNS resolving correctly? (`dig`)
2. L3/L4 reachable? (`ping`, `nc -zv`, `traceroute`)
3. TLS handshake succeeding? (`openssl s_client`)
4. Application-layer response correct? (`curl -v`)
5. If all pass from one location but not another: routing/firewall/security-group difference between the two vantage points.

---

## Common Production Failure Patterns

- **MTU mismatches**: packets fragmenting unexpectedly or being silently dropped when a path's MTU is smaller than assumed and ICMP "fragmentation needed" messages are blocked by an intermediate firewall (breaking Path MTU Discovery) — symptom is large requests/responses hanging while small ones work fine.
- **DNS resolver exhaustion**: a service making excessive DNS lookups (e.g. no caching, or a buggy client re-resolving on every request) can overwhelm a local resolver or hit cloud-provider DNS query rate limits.
- **Asymmetric routing breaking stateful inspection**: see Routing Fundamentals above.
- **Ephemeral port exhaustion**: a host making very high volumes of outbound connections (especially through NAT, which shares a limited port range across all users of that NAT) running out of available source ports, with new outbound connections failing silently or with `EADDRNOTAVAIL`.
- **Load balancer pre-warming**: a load balancer scaling its own capacity based on traffic patterns can be overwhelmed by a sudden traffic spike faster than it can scale (common with cloud-managed LBs) — for expected spikes, reserve capacity in advance (AWS ALB/NLB: LCU capacity reservation, which replaced support-ticket "pre-warming").
