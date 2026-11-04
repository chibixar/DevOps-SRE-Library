# Networking — Cheatsheet

## OSI / TCP-IP Layers

| OSI | Examples |
|---|---|
| 7 Application | HTTP, DNS, SSH |
| 4 Transport | TCP, UDP |
| 3 Network | IP, ICMP |
| 2 Data Link | Ethernet, ARP |
| 1 Physical | Cabling, radio |

---

## CIDR Quick Reference

| CIDR | Addresses | Usable (AWS, -5; GCP is -4) |
|---|---|---|
| /28 (AWS smallest) | 16 | 11 |
| /24 | 256 | 251 |
| /16 | 65,536 | 65,531 |

---

## TCP vs UDP

| | TCP | UDP |
|---|---|---|
| Connection | Yes (handshake) | No |
| Reliability | Guaranteed | None |
| Ordering | Guaranteed | None |
| Use case | HTTP, DB, SSH | DNS, video/voice, gaming |

---

## TCP Handshake / Teardown

```
Handshake: SYN -> SYN-ACK -> ACK
Teardown:  FIN -> ACK -> FIN -> ACK
```

---

## DNS Record Types

| Record | Purpose |
|---|---|
| A | Hostname → IPv4 |
| AAAA | Hostname → IPv6 |
| CNAME | Alias (can't coexist with other records at same name) |
| MX | Mail server + priority |
| TXT | Arbitrary text (SPF/DKIM) |
| NS | Zone delegation |
| SOA | Zone authority metadata |
| SRV | Service location (host+port) |
| PTR | Reverse lookup |

---

## TLS 1.2 vs 1.3

| | 1.2 | 1.3 |
|---|---|---|
| Handshake RTTs | 2 | 1 (0 with 0-RTT) |
| Forward secrecy | Optional | Mandatory |
| Cipher suites | Many legacy | AEAD only |

---

## HTTP/1.1 vs HTTP/2 vs HTTP/3

| | HTTP/1.1 | HTTP/2 | HTTP/3 |
|---|---|---|---|
| Transport | TCP | TCP | QUIC/UDP |
| Multiplexing | No | Yes (app layer) | Yes (transport layer) |
| HOL blocking | Yes | TCP-layer only | None |

---

## Load Balancer Layers

| Layer | Inspects | Examples |
|---|---|---|
| L4 | IP + port | NLB, IPVS |
| L7 | Full HTTP request | ALB, nginx, Envoy |

---

## LB Algorithms

| Algorithm | Best for |
|---|---|
| Round robin | Uniform backends |
| Least connections | Variable request duration |
| Weighted RR | Heterogeneous capacity |
| Consistent hash | Session affinity |
| Power of two choices | High-throughput, low coordination |

---

## Stateful vs Stateless Firewall

| | Security Group (stateful) | NACL (stateless) |
|---|---|---|
| Return traffic | Auto-allowed | Must explicitly allow |
| Evaluation | All rules, allow wins | First match wins |
| AWS scope | ENI/instance | Subnet |

---

## Troubleshooting Command Reference

| Command | Purpose |
|---|---|
| `ping` | Reachability + latency |
| `traceroute`/`mtr` | Per-hop path + loss |
| `dig +trace` | Full DNS resolution path |
| `curl -v` | Full request/response incl. TLS |
| `tcpdump -i eth0 -n` | Packet capture |
| `ss -tunlp` | Socket inventory |
| `nc -zv host port` | TCP port check |
| `openssl s_client -connect host:443` | TLS handshake diagnostics |

---

## Diagnostic Order: "Can't Reach Service X"

1. DNS resolving? → `dig`
2. L3/L4 reachable? → `ping`, `nc -zv`
3. TLS handshake OK? → `openssl s_client`
4. App response correct? → `curl -v`
5. Works from A not B? → routing/firewall diff between vantage points

---

## Numbers Worth Memorizing

| Item | Value |
|---|---|
| TIME_WAIT duration | ~60s (2×MSL) |
| Ephemeral port range (Linux default) | 32768–60999 |
| Default HTTPS port | 443 |
| Default HTTP port | 80 |
| Default DNS port | 53 |
| Default SSH port | 22 |
| TLS 1.0/1.1 status | Deprecated, disabled by default |

---

## Gotchas (one-liners)

- CNAME can't coexist with other records at same name → apex domains need A/ALIAS, not CNAME.
- Missing intermediate cert chain is invisible to the server operator (browser cache hides it).
- Clock skew breaks TLS cert validity and time-based tokens; Raft safety itself does not depend on synced clocks.
- Stateless NACLs need explicit outbound rules for inbound connections' return traffic.
- HTTP/2 multiplexing still head-of-line-blocks at the TCP layer; HTTP/3 (QUIC) fixes this.
- Asymmetric routing breaks stateful firewalls/NAT expecting both directions of a flow.
