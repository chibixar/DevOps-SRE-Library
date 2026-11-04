# Deep Dive: HTTP/2, HTTP/3, and QUIC Internals

## HTTP/1.1's Head-of-Line Blocking Problem

- **Application-layer head-of-line blocking** — HTTP/1.1 processes requests on a single connection strictly in order: a response to request N cannot be sent before the response to request N-1 completes, even if request N finishes processing first.
- **Historical workaround** — open multiple parallel TCP connections per origin; browsers settled on roughly 6 per host as a practical ceiling.
- **Why it only trades one bottleneck for another**:
  - Each connection independently pays TCP's slow-start "tax" (see `02-networking/deep-dives/tcp-congestion-control.deep-dive.md`).
  - More connections means more competing congestion-controlled flows sharing the same bottleneck link, with no coordination between them.

> **Gotcha:** more parallel connections hide HOL blocking but multiply slow-start cost and uncoordinated congestion competition.

---

## HTTP/2: Multiplexing Over One TCP Connection

HTTP/2 solves the application-layer problem by introducing **streams** — independent, interleavable sequences of frames multiplexed over a single TCP connection, each carrying one request/response exchange. Frames from different streams can be interleaved on the wire, so a large response body for stream 1 doesn't force a small response on stream 3 to wait until stream 1 fully completes, as it would under HTTP/1.1's strict request ordering.

```
HTTP/2 frame interleaving (simplified, DATA frames from two streams interleaved):
[HEADERS stream=1][HEADERS stream=3][DATA stream=1][DATA stream=3][DATA stream=1][DATA stream=3 END]
```

HPACK header compression maintains a shared, stateful compression context across the connection's lifetime — repeated header fields (cookies, user-agent, common headers) are sent as compact index references after the first occurrence rather than retransmitted in full every request, a meaningful bandwidth saving for request-heavy workloads with largely repetitive headers.

**The residual problem HTTP/2 does NOT solve**: HTTP/2 multiplexing happens entirely above TCP.
- **TCP delivers in sequence** — if a single packet carrying bytes for stream 1 is lost, **TCP will not deliver any subsequently-received bytes to the application, even bytes belonging to completely unrelated stream 3**, until the lost packet is retransmitted and arrives.
- **Transport-layer head-of-line blocking** — exists precisely because HTTP/2's stream independence is an application-layer illusion built on a transport with no concept of independent streams.
- **From TCP's perspective** — it is one ordered byte stream, period.

**Gotcha:** one of the most commonly misunderstood points in HTTP/2 discussions — "HTTP/2 eliminates head-of-line blocking" is only true at the application layer.
- **Under real-world packet loss** (anything above a negligible loss rate, common on cellular/WiFi links), a connection carrying many multiplexed streams can perform *worse* than several separate HTTP/1.1 connections would have.
- **Why** — a single lost packet now stalls every multiplexed stream simultaneously, instead of stalling only the one connection that happened to carry it.

---

## HTTP/3: Moving Multiplexing Below the Reliability Layer

HTTP/3 runs over **QUIC**, a transport protocol built on UDP.
- **Why UDP, not a new protocol directly on IP** — QUIC deliberately reuses UDP so it can be implemented entirely in userspace/library code without kernel or middlebox changes, since UDP is already universally permitted and understood by network equipment.
- **What QUIC reimplements** — TCP-like reliability, ordering, and congestion control.
- **The critical difference** — loss recovery and ordering apply **per-stream**, not connection-wide: a lost packet carrying data for stream 1 only stalls stream 1; streams 2 and 3, carried in separate QUIC packets, continue delivering to the application without waiting.

```
QUIC stream independence (loss of one packet only blocks its own stream):
Stream 1: [pkt A][pkt B - LOST][pkt C]   <- stream 1 stalls waiting for retransmit of pkt B
Stream 2: [pkt D][pkt E][pkt F]          <- delivered to application immediately, unaffected by stream 1's loss
```

**Combined handshake**:
- QUIC combines the transport and TLS 1.3 handshakes into a single handshake — QUIC mandates TLS 1.3 for its encryption; there is no unencrypted QUIC in practice.
- **New connections** — one round trip.
- **Resumed connections** — **0-RTT** data by reusing cryptographic state from a prior session; same underlying concept and same replay-attack caveat as TLS 1.3's 0-RTT (see `02-networking/deep-dives/tls-handshake.deep-dive.md`).

**Connection migration**:
- QUIC connections are identified by a **Connection ID** chosen by the endpoints, not by the traditional 4-tuple (source IP, source port, destination IP, destination port) that TCP relies on.
- A QUIC connection can therefore survive a client's IP address changing mid-connection (switching from WiFi to cellular, a common real-world mobile scenario) without a full reconnection.
- TCP cannot do this at all — the 4-tuple change looks like an entirely different connection to TCP's state machine.

> **Gotcha:** 0-RTT on QUIC inherits TLS 1.3's replay risk — only idempotent requests belong in early data.

---

## Comparison Table

| | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Transport | TCP | TCP | QUIC (over UDP) |
| Multiplexing | None (one request in flight per connection at a time, practically) | Yes, app-layer streams over one TCP connection | Yes, streams independent even at the transport/reliability layer |
| Head-of-line blocking | Full, per-connection | App-layer solved; TCP-layer HOL blocking still present | Eliminated — loss on one stream doesn't block others |
| Handshake cost (new connection) | TCP handshake + separate TLS handshake (sequential RTTs) | Same as HTTP/1.1 | Combined transport+TLS 1.3 handshake, 1-RTT (0-RTT on resumption) |
| Connection migration (client IP change) | Breaks the connection entirely | Breaks the connection entirely | Survives via Connection ID, no reconnection needed |
| Middlebox/firewall familiarity | Universal | Universal | Newer — some middleboxes historically rate-limit, misclassify, or block UDP/443 traffic, requiring fallback to HTTP/2 |

**Gotcha:** because QUIC runs over UDP, network equipment that treats UDP as inherently lower-priority or suspicious can silently degrade or block HTTP/3.
- **Who does this** — some corporate firewalls, older load balancers, and ISP traffic-shaping policies; UDP is historically associated with best-effort traffic like DNS, and sometimes outright blocked for non-DNS/non-VoIP use.
- **Opportunistic negotiation** — well-behaved clients and servers advertise HTTP/3 via an `Alt-Svc` header on an initial HTTP/2 response, and transparently fall back to HTTP/2 if QUIC connection attempts fail.
- **Fallback cost** — waiting for the QUIC attempt to time out adds latency if not tuned carefully.
- **Debugging "why isn't this client using HTTP/3"** — check for exactly this kind of UDP-specific network path interference rather than assuming a server/client configuration bug.

---

## Worked Example: Packet Loss Behavior Under HTTP/2 vs HTTP/3

Scenario: a mobile client on a lossy cellular connection (2% packet loss, 80ms RTT) is loading a page that issues 6 concurrent API requests multiplexed over a single connection, each expecting a modest JSON response of a few KB.

### Under HTTP/2 (TCP transport)

1. All 6 requests' response data is interleaved into the same TCP byte stream.
2. Partway through, a single packet carrying a portion of request 3's response body is lost.
3. TCP's in-order delivery guarantee means **the application cannot read any bytes for requests 4, 5, or 6**, even though their packets physically arrived intact and are sitting in the kernel's receive buffer.
4. The stall lasts until the lost packet is detected (via duplicate ACKs or an RTO) and successfully retransmitted:

| Recovery path | Cost at 80ms RTT |
|---|---|
| Fast retransmit (best case) | Roughly one RTT (~80ms) |
| Full retransmission timeout (worse case, loss not quickly detected via duplicate ACKs) | Hundreds of milliseconds, since RTO calculation includes a variance margin — see the congestion control deep-dive |

- **Blast radius** — every one of the 6 multiplexed requests experiences this same stall, even the 5 that had nothing to do with the lost packet.
- **Net effect** — a single 2%-probability loss event inflates the effective latency of the *entire batch* of requests.

### Under HTTP/3 (QUIC transport)

- The same lost packet, carrying data for stream 3 specifically, only stalls stream 3's delivery to the application.
- Streams 1, 2, 4, 5, and 6 — assuming their own packets arrived without loss — are delivered and can begin being processed/rendered **immediately**, without waiting for stream 3's retransmission.
- Only the one genuinely-affected request experiences the retransmission-driven delay; the other five complete at their normal latency.

### Quantified effect at this loss rate

With 6 independent streams each carrying roughly similar amounts of data and a uniform 2% per-packet loss probability, the probability that *at least one* of the 6 streams experiences a loss event in a given page load is meaningfully higher than 2% (compounding across however many packets each stream's data actually requires).

| Protocol | What that compounded probability determines |
|---|---|
| HTTP/2 | The probability that **the entire page's API batch** experiences a retransmission-driven stall of upwards of 80-300ms |
| HTTP/3 | Only how likely it is that **one specific request out of six** experiences that stall, while the others proceed unaffected |

> **Key insight:** HTTP/3's benefit is most pronounced on exactly the kind of lossy, variable-latency network (cellular, congested WiFi, satellite) where HTTP/2's hidden TCP-layer HOL blocking does the most damage. On a clean, low-loss wired connection the practical difference for this same workload is far smaller, since the triggering condition (packet loss) is rare enough not to matter much either way.

**Why this matters operationally**:
- **Lab bias** — synthetic performance testing from a low-loss office or data-center network can systematically understate HTTP/3's real-world benefit for a predominantly mobile user base, because the lab never triggers the loss-driven stall pattern that differentiates the two protocols.
- **Realistic testing** — needs deliberately induced packet loss (via `tc netem loss 2%` or equivalent network emulation) to actually observe the difference, not just a clean-network throughput/latency benchmark.
