# Deep Dive: IPv6 Transition Mechanics

## IPv6 Addressing Essentials

IPv6 addresses are 128 bits, written as eight groups of four hex digits (`2001:0db8:85a3:0000:0000:8a2e:0370:7334`), with two standard shorthand rules: leading zeros within a group can be dropped, and **one** run of consecutive all-zero groups can be collapsed to `::` (only once per address, since two `::` would make the expansion ambiguous).

| Address type | Prefix | Purpose |
|---|---|---|
| Global unicast | `2000::/3` | Publicly routable, the IPv6 equivalent of a public IPv4 address |
| Unique local (ULA) | `fc00::/7` (commonly `fd00::/8` in practice) | Private addressing, roughly analogous to RFC1918 IPv4 space, not globally routed |
| Link-local | `fe80::/10` | Auto-assigned on every interface, scoped to the local link only, used for neighbor discovery and never routed off-link |
| Multicast | `ff00::/8` | Replaces IPv4 broadcast entirely — IPv6 has no broadcast address at all |

**Gotcha:** every IPv6-enabled interface has a link-local address automatically, regardless of whether global addressing is configured — this is not optional or a sign of misconfiguration; protocols like Neighbor Discovery depend on it being present, and seeing a `fe80::` address alongside (or even in place of, if global addressing failed) a global address is normal, not evidence of a problem by itself.

---

## SLAAC vs DHCPv6

| | SLAAC (Stateless Address Autoconfiguration) | DHCPv6 |
|---|---|---|
| Mechanism | Host generates its own address from a Router Advertisement's announced prefix + an interface identifier (historically EUI-64 from the MAC address, now commonly a privacy-extension random identifier instead) | Central DHCPv6 server assigns addresses explicitly, analogous to DHCPv4 |
| State tracked centrally | None — no server remembers which host has which address | Yes — server maintains a lease table |
| DNS server configuration | Via RDNSS option in Router Advertisements (if the router supports it) or DHCPv6 stateless mode | Via DHCPv6 options directly |
| Typical use | Default on most consumer/cloud networking, simple and resilient to a DHCP server outage | Enterprise networks wanting centralized address tracking/audit, or networks needing fine-grained per-host configuration |

**Gotcha:** SLAAC with privacy extensions (enabled by default on most modern OSes) generates a **new random interface identifier periodically**.
- **Effect** — a host's own global IPv6 address can change over time even without any network reconfiguration, breaking any assumption that it is stable the way a static or DHCP-leased IPv4 address typically is.
- **Trap** — firewall rules or allowlists keyed on a specific IPv6 address for a dynamically-addressed host.
- **Fix** — match on the (typically stable) network prefix instead, or disable privacy extensions on that host with a deliberately stable identifier.

---

## Dual-Stack Operation

Dual-stack means a host, service, or network path operates both IPv4 and IPv6 simultaneously, with the application/OS choosing which to use per-connection — the dominant real-world transition strategy, since it requires no translation layer and degrades gracefully (a dual-stack client reaches an IPv4-only server via IPv4, and an IPv6-only server via IPv6, as long as both paths are actually healthy).

**Happy Eyeballs (RFC 8305)** is the client-side algorithm most modern OS resolvers/browsers use to avoid dual-stack's biggest practical pitfall.

| | Naive IPv6-first | Happy Eyeballs |
|---|---|---|
| Behavior | Try IPv6 first, fall back to IPv4 only after a full connection timeout | Race both address families concurrently with a short staggered delay — favor IPv6 slightly, start the IPv4 attempt after a short interval like 250ms if IPv6 hasn't connected yet, use whichever connects first |
| Reachable-but-broken IPv6 path (half-configured IPv6, a firewall silently dropping IPv6 only, a misconfigured router advertising IPv6 connectivity that doesn't work end-to-end) | Adds the full timeout duration (often many seconds) to every single connection attempt | Masked from the end user's perceived latency — only a small added delay |

**Gotcha:** Happy Eyeballs makes the IPv6 breakage itself much harder to notice from the client side, since it "just works" via the IPv4 fallback.

---

## NAT64 and DNS64

For networks that are IPv6-only on the access/client side but need to reach IPv4-only destinations (a deliberate simplification strategy some mobile carriers and newer cloud-native networks use, since running IPv6-only infrastructure avoids needing to manage dual-stack complexity or scarce IPv4 address space for every internal host):

- **DNS64**: a DNS resolver that, when a query for a domain returns only an A record (no AAAA record exists), synthesizes a corresponding AAAA record by embedding the IPv4 address into a well-known IPv6 prefix (`64:ff9b::/96` by default, or a locally-configured prefix).
- **NAT64**: a gateway that intercepts traffic destined for addresses in that synthesized prefix and performs actual protocol translation, rewriting the IPv6 packet into an IPv4 packet (and tracking the reverse translation for return traffic) to actually reach the IPv4-only destination.

```
Client (IPv6-only) queries legacy-service.example.com
  -> DNS64 resolver: no AAAA exists, A record is 203.0.113.50
  -> DNS64 synthesizes: 64:ff9b::cb00:7132  (IPv4 address embedded in the well-known prefix)
Client connects to 64:ff9b::cb00:7132
  -> NAT64 gateway intercepts, translates to an IPv4 packet toward 203.0.113.50
  -> Legacy IPv4-only server responds normally, unaware any translation occurred
```

**Gotcha:** NAT64/DNS64 breaks any application that embeds or validates raw IPv4 literals rather than relying purely on DNS resolution.
- **Examples** — hardcoded IP allowlists; applications that construct connection strings from a config-supplied literal IPv4 address instead of a hostname.
- **Why it breaks** — a hardcoded IPv4 address has no corresponding synthesized AAAA record to resolve through, since no DNS lookup happens at all in that code path.
- **Diagnosis trap** — a real compatibility problem for legacy or poorly-configured client software, distinct from (and easy to misdiagnose as) a general "IPv6 doesn't work here" problem.

---

## Operational Gotchas in Kubernetes/Cloud Dual-Stack

Running dual-stack Kubernetes clusters or cloud VPCs surfaces a specific, recurring set of operational traps:

- **Security group / NetworkPolicy rule duplication**: IPv4 and IPv6 traffic are filtered by entirely separate rule sets in most implementations (separate iptables/ip6tables chains, separate cloud security group rule types).
  - A rule added for IPv4 traffic has zero effect on IPv6 traffic to the same port unless an equivalent IPv6 rule is added explicitly.
  - **Common incident pattern** — a firewall rule change deployed correctly for IPv4 leaves IPv6 traffic either unexpectedly open (if the IPv6 rule set defaults more permissively) or unexpectedly blocked (if it defaults to deny and nobody added the IPv6-specific allow rule).
- **Service/Ingress dual-stack configuration**: Kubernetes Services default to single-stack (IPv4) unless `ipFamilyPolicy: PreferDualStack` (or `RequireDualStack`) and `ipFamilies` are explicitly set.
  - A Pod with a dual-stack network attachment can still end up behind a Service that only ever gets an IPv4 ClusterIP.
  - Result — IPv6-only clients silently can't reach it via the Service abstraction, even though the underlying Pods are dual-stack-capable. (See `06-kubernetes` for the general Service/networking model this builds on.)
- **DNS record parity**: the application layer only gets IPv6 reachability if both an AAAA record exists *and* the full network path (security groups, NACLs, NetworkPolicy, load balancer listener configuration) genuinely supports IPv6 end-to-end.
  - Having one without the other produces exactly the failure mode this deep-dive's worked example walks through below.

---

## Worked Example: A Service Reachable Over IPv4 but Timing Out Over IPv6

Scenario: a backend service is confirmed healthy and reachable by every internal IPv4-based health check and by most clients, but a subset of external users (on networks that prefer IPv6, increasingly common as mobile carriers default to IPv6-first dual-stack) report connection timeouts reaching the exact same hostname.

1. **Confirm the asymmetry directly** rather than assuming — force each protocol explicitly from a dual-stack test client:
   ```bash
   curl -4 -v https://api.example.com/health      # forces IPv4
   curl -6 -v https://api.example.com/health      # forces IPv6
   ```
   The `-4` request succeeds normally; the `-6` request hangs and eventually times out at the TCP connection stage, never reaching the TLS handshake — this immediately narrows the problem to L3/L4 reachability over IPv6 specifically, not an application or TLS-layer issue (ruling out a large category of theories in one step).
2. **Check whether an AAAA record even exists**:
   ```bash
   dig api.example.com AAAA +short
   ```
   In this scenario, it returns a valid address — `2001:db8:abcd:12::50` — meaning the DNS layer is not the gap; the record resolves correctly and Happy Eyeballs would indeed attempt the IPv6 path, consistent with why only IPv6-preferring clients (not IPv4-only ones) are affected.
3. **Trace reachability at the network layer**:
   ```bash
   traceroute6 2001:db8:abcd:12::50
   # or
   mtr -6 api.example.com
   ```
   This shows the path progressing through several hops and then simply stopping — no ICMPv6 time-exceeded responses beyond a certain hop, and no TCP SYN-ACK ever arrives.

   | Signature | Points to |
   |---|---|
   | ICMPv6 unreachable/destination errors from the last responding hop | Routing failure |
   | "Path just stops" — no ICMPv6 beyond a hop, no SYN-ACK | Firewall or security group silently dropping the traffic (this scenario) |
4. **Check the actual firewall/security group configuration** at the load balancer or edge:
   - In this scenario, the load balancer's listener security group has an IPv4 ingress rule for port 443 (`0.0.0.0/0 -> 443`) but **no corresponding IPv6 rule** (`::/0 -> 443`).
   - Why — the IPv6 rule was simply never added when the service was first provisioned, since the original configuration predated the service having an AAAA record at all, and nobody revisited the security group when dual-stack DNS was added later.
5. **Root cause confirmed**: AAAA record correctly resolves, routing to the load balancer's IPv6 address is intact up to the edge, but the security group's IPv4-only ingress rule means IPv6 SYN packets are silently dropped at the load balancer itself — exactly the "DNS record parity without network path parity" gap described above.
6. **Fix (to hand off, per read-only investigation norms)**: add the missing IPv6 ingress rule mirroring the existing IPv4 rule (`::/0 -> tcp/443`, or scoped to known client ranges if the IPv4 rule is similarly scoped rather than fully open) on the load balancer's security group, then re-run the `curl -6` test from step 1 to confirm the TCP handshake now completes and the health check succeeds over IPv6.

**Why this matters**:
- **Why it's common** — IPv4 and IPv6 reachability are configured, tested, and alerted-on independently in most organizations' tooling.
- **Monitoring blind spot** — a setup that only ever probes a service over IPv4 (common, since most synthetic monitoring agents default to IPv4-first) shows the service as perfectly healthy throughout an incident actively affecting a real, and growing, fraction of IPv6-preferring end users.

> **Key insight:** probe every public endpoint over both `-4` and `-6` — single-stack monitoring of a dual-stack service is half a health check.
