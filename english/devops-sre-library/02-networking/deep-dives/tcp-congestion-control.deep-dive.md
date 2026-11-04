# Deep Dive: TCP Congestion Control

## Why Congestion Control Exists

Without congestion control, every sender would transmit as fast as the receiver's advertised window allowed, regardless of network capacity along the path. Multiple senders doing this simultaneously causes **congestion collapse**:
1. Routers' queues overflow.
2. Packets are dropped.
3. Senders retransmit, adding more load to an already-overloaded path.
4. Effective throughput can drop to near zero even though senders are transmitting at full rate.

Congestion control makes each sender a good citizen by inferring available network capacity and self-limiting.

The congestion window (`cwnd`) is maintained independently of the flow-control receive window (`rwnd`); the actual amount of data a sender can have in flight is `min(cwnd, rwnd)`.

---

## Classic TCP: Slow Start and Congestion Avoidance

**Slow start**: a new connection starts with a small `cwnd` (historically 1-4 segments, RFC 6928 recommends an initial window of 10 segments on modern stacks) and doubles it every RTT (exponential growth) until either packet loss occurs or `cwnd` reaches `ssthresh` (slow start threshold), at which point the algorithm transitions to congestion avoidance.

**Congestion avoidance**: once past `ssthresh`, classic Reno-style TCP grows `cwnd` linearly (one segment per RTT, additive increase) instead of exponentially — this is the AIMD (Additive Increase, Multiplicative Decrease) principle.

| Loss signal | Interpretation | Reaction |
|---|---|---|
| 3 duplicate ACKs (fast retransmit) | Mild congestion | `cwnd` is reduced (Reno halves it, CUBIC cuts to about 70%) rather than reset to the slow-start minimum — this is fast recovery |
| Full retransmission timeout (RTO) | More severe — no ACKs at all | `cwnd` drops to 1 segment, `ssthresh` to about half the data in flight (CUBIC: about 70% of `cwnd`), then slow start again |

```
cwnd
 |                                    ___loss event -> cwnd reduced
 |                            ___----     \___
 |                    ___----               \___congestion avoidance (linear)
 |            ___----
 |    ___----   <- slow start (exponential)
 |___/
 +------------------------------------------------> time
```

**Why this matters for short-lived connections**:
- **Never leaves slow start** — a connection that only transfers a small amount of data has its achievable throughput fundamentally capped by how many RTTs it takes for `cwnd` to grow large enough.
- **Fresh connection per request** — pays the slow-start "tax" every single time.
- **Reused connection** — its `cwnd` is already warmed up.

> **Key insight:** this is why HTTP/1.1 connection reuse (keep-alive) and HTTP/2 connection multiplexing matter so much for performance.

---

## Modern Algorithms: Cubic and BBR

**CUBIC** (Linux default since kernel 2.6.19):
- **Growth function** — replaces Reno's linear growth with a cubic function of time since the last congestion event.
- **Why** — more aggressive in regaining lost throughput after a loss event on high-bandwidth, high-latency ("long fat") networks, where Reno's strictly linear 1-segment-per-RTT growth is far too slow to use available bandwidth.
- **RTT fairness** — CUBIC's growth function is independent of RTT, unlike Reno, which implicitly favors connections with shorter RTT because they get more growth opportunities per unit time. This gives CUBIC better fairness across flows with different RTTs.

**BBR** (Bottleneck Bandwidth and RTT, developed at Google, available as a pluggable Linux congestion control module since kernel 4.9) takes a fundamentally different approach:
- **Not loss-based** — instead of using packet loss as the primary congestion signal, BBR actively models the path's bottleneck bandwidth and minimum RTT.
- **Pacing** — sends at a rate matching the estimated bottleneck bandwidth directly.
- **Avoids bufferbloat** — the classic loss-based problem of deliberately filling buffers until they overflow just to detect the ceiling.

| | CUBIC (loss-based) | BBR (model-based) |
|---|---|---|
| Congestion signal | Packet loss | Estimated bandwidth + RTT model |
| Behavior on bottleneck | Fills queue until packet drops, then backs off | Paces to estimated bandwidth, avoiding queue buildup |
| Performance on lossy links (not congestion-caused loss, e.g. WiFi) | Misinterprets random loss as congestion, backs off unnecessarily | More robust — doesn't treat non-congestive loss as a signal to slow down |
| Bufferbloat | Contributes to it (intentionally probes until loss) | Designed to minimize it |
| Fairness with competing CUBIC flows | N/A (baseline) | Historically criticized for being overly aggressive against CUBIC flows sharing a bottleneck in earlier BBR versions (BBRv2/v3 address this; mainline Linux still ships v1) |

```bash
sysctl net.ipv4.tcp_congestion_control         # current algorithm
sysctl net.ipv4.tcp_available_congestion_control
sysctl -w net.ipv4.tcp_congestion_control=bbr  # switch algorithm (requires bbr module loaded)
ss -ti                                          # per-connection congestion control stats: cwnd, rtt, retransmits
```

---

## Reading `ss -ti` Output

```
$ ss -ti
ESTAB 0 0 10.0.1.5:443 203.0.113.9:51234
    cubic wscale:7,7 rto:204 rtt:3.2/1.1 mss:1448 pmtu:1500
    cwnd:38 ssthresh:21 bytes_acked:184032 segs_out:142 segs_in:98
    send 137.4Mbps lastsnd:12 lastrcv:3012 lastack:12
    retrans:2/45 rcv_space:62540
```

- `rtt:3.2/1.1` — smoothed RTT and mean deviation (ms); the deviation feeds RTO calculation (RTO is typically `srtt + 4*rttvar`, a Jacobson/Karels-derived formula ensuring the timeout adapts to both the RTT level and its variability).
- `cwnd:38` — congestion window in segments; multiply by `mss` for bytes.
- `ssthresh:21` — the window size at which the connection transitioned (or will transition) from slow start to congestion avoidance.
- `retrans:2/45` — 2 retransmitted segments currently outstanding / 45 retransmitted over the connection's lifetime (not a ratio to segments sent) — a steadily growing total indicates real packet loss on the path, not necessarily congestion (could be a flaky link).

---

## Bandwidth-Delay Product and Why Buffer Sizing Matters

The bandwidth-delay product (BDP) is `bandwidth × RTT` — it represents the amount of data that can be "in flight" on the path at any instant to fully utilize the available bandwidth. If the TCP window (receive buffer, ultimately) is smaller than the BDP, the connection cannot achieve full throughput no matter how good the underlying link is, because the sender runs out of window and must stall waiting for ACKs before sending more.

**Worked example**:

| Quantity | Value |
|---|---|
| Path | 100ms RTT, 1 Gbps available bandwidth |
| BDP | `1,000,000,000 bits/sec × 0.1 sec = 100,000,000 bits = 12.5 MB` |
| Receive window cap | 1MB (e.g. an application pinning `SO_RCVBUF`, or a low `tcp_rmem` max; default maximums are usually several MB) |
| Max achievable throughput | Roughly `1MB / 0.1s = 10MB/s = 80Mbps` — far below the 1Gbps link capacity |

**Gotcha:** this is the single most common cause of "my file transfer across regions/continents is mysteriously slow despite plenty of bandwidth." Fixes:
- Increase `net.ipv4.tcp_rmem`/`tcp_wmem` maximum values (these bound autotuning; `net.core.rmem_max`/`wmem_max` cap only explicit `SO_RCVBUF`/`SO_SNDBUF` requests) to accommodate the calculated BDP, or
- Use multiple parallel TCP streams to work around a single-stream window limitation.

```bash
# Calculate required buffer for a given bandwidth/RTT target
# buffer_bytes = (bandwidth_bps / 8) * rtt_seconds
sysctl -w net.core.rmem_max=16777216
sysctl -w net.core.wmem_max=16777216
sysctl -w net.ipv4.tcp_rmem="4096 87380 16777216"
sysctl -w net.ipv4.tcp_wmem="4096 65536 16777216"
```

---

## ECN (Explicit Congestion Notification)

ECN allows routers to signal incipient congestion by marking a packet's IP header (rather than dropping it), letting TCP reduce its sending rate without the cost of an actual lost (and retransmitted) packet.
- **Requirement** — both endpoints and all routers along the path must support and not strip ECN markings for it to function.
- **History** — widely supported today but historically disabled by default on many systems due to middlebox interference.
- **Modern Linux default** — "ECN on request": the receiver advertises support, enabling it per-connection rather than globally forcing it.

```bash
sysctl net.ipv4.tcp_ecn      # 0=off, 1=on for all connections, 2=on if requested by peer (common default)
```

---

## Practical Diagnosis Workflow

When investigating throughput complaints:

1. Check `ss -ti` for the connection's congestion control algorithm, `cwnd`, and `retrans` count — nonzero sustained retransmissions point to loss on the path, not a local misconfiguration.
2. Calculate expected BDP for the path's known bandwidth/RTT; compare against configured buffer maximums (`tcp_rmem`/`tcp_wmem` max, `rmem_max`/`wmem_max`).
3. If loss-driven and the path is known to be lossy-but-not-congested (e.g. wireless hop, satellite link), consider BBR over CUBIC — loss-based algorithms systematically underperform on such paths.
4. If single-stream throughput is capped well below link capacity with low loss and good RTT/buffer sizing, check for application-level serialization (not reading/writing fast enough to keep the pipe full) before assuming a transport-layer cause.
