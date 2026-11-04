# Deep Dive: Anycast and Global Traffic Management

## What Anycast Actually Is

Anycast is the practice of announcing the **same IP address or prefix** from multiple physically distinct locations via BGP, and letting normal BGP path selection route each client's traffic to whichever announcing location is topologically "nearest."

- **"Nearest" means BGP best path** — whichever announcement wins best-path selection in the routers along the way (local policy such as local preference first, then AS_PATH length and further tie-breakers), not a measurement of physical geographic distance. See `02-networking/deep-dives/bgp-and-internet-routing.deep-dive.md` for the underlying path-selection mechanics.
- **No central decision** — every anycast location advertises an identical prefix; the internet's own routing fabric, not any centralized traffic-management decision, determines which instance a given client actually reaches.

```
                [BGP announces 203.0.113.0/24]
Location A (US) ---------------\
                                  \
Location B (EU) ------------------+---- Global BGP routing fabric
                                  /
Location C (APAC) --------------/

Client in Germany -> BGP path selection -> routed to Location B (EU), shortest AS_PATH from Germany's ISP
Client in Japan    -> BGP path selection -> routed to Location C (APAC), shortest AS_PATH from Japan's ISP
```

**Gotcha:** "nearest" in anycast is a routing-topology concept, not a geographic one.
- **Unusual peering is common** — e.g. an ISP in one country routing internationally through a transit provider based in a different region, for cost or peering-agreement reasons.
- **Result** — the client can be anycast-routed to a location that is geographically farther but topologically "closer" in terms of AS hops.
- **Not a misconfiguration** — counterintuitive routing that looks broken is actually the honest output of BGP's path-selection logic operating on real-world peering relationships.

---

## Anycast vs DNS-Based Geo-Routing

| | Anycast | DNS-based geo-routing |
|---|---|---|
| Mechanism | Same IP from multiple locations; BGP routes each client to the nearest announcing instance | DNS resolver returns different IPs for the same hostname depending on the querying resolver's (not necessarily the end client's) apparent location |
| Granularity of control | Coarse — can't do fine-grained percentage splits between locations; it's "whichever BGP decides is nearest," full stop | Fine-grained — can weight traffic by arbitrary percentages, do true A/B splits, or route by precise client-reported location metadata if using an ECS-aware (EDNS Client Subnet) provider |
| Failover speed | Extremely fast — a BGP withdrawal from a failed location propagates and reroutes traffic typically within seconds to tens of seconds, no caching layer involved | Bound by DNS TTL and every downstream resolver/client cache in the chain (see `02-networking/deep-dives/dns-resolution-chain.deep-dive.md`) — can be anywhere from seconds to hours depending on caching behavior that's largely outside the operator's control |
| Accuracy of "nearest" | Based on actual network topology (BGP path cost) | Based on the **resolving DNS server's** location unless ECS is used — a client using a distant public resolver (8.8.8.8 from a location far from the client) can be routed based on the resolver's location, not the client's, unless the resolver properly supports and forwards ECS |
| Operational complexity | Requires owning/announcing IP space consistently from multiple physical locations (your own ASN, or a provider that does this for you) | No special network infrastructure needed beyond a geo-aware DNS provider |

**Gotcha:** DNS-based geo-routing's accuracy is fundamentally limited because DNS resolution happens at the **resolver**, not the client — the resolver's apparent location is all the authoritative DNS server typically has to go on.
- **ECS (EDNS Client Subnet)** — partially fixes this by letting the resolver forward a truncated version of the client's own subnet to the authoritative server.
- **Adoption is inconsistent** — ECS is itself a privacy trade-off (leaking partial client network information to every authoritative server in the resolution chain), so many large public resolvers support it only partially or not at all.
- **Net effect** — DNS geo-routing accuracy for clients behind large public resolvers (a growing share of all traffic) is often worse in practice than operators assume.

---

## Where Anycast Is Used in Practice

| Use case | Why anycast |
|---|---|
| **DNS root and TLD servers** | All of the internet's root server "letters" and most major TLD infrastructure is anycast. Despite handling enormous global query volume from a small number of logical server identities, it doesn't buckle under normal load or routine DDoS attempts — load and attack traffic are both distributed across every physical instance of the announcement, not concentrated on one machine (see the DNS deep-dive) |
| **CDN edge networks** | Most large CDNs anycast their edge IP space so a request for a cached asset is automatically routed to a nearby edge location without any DNS-layer geo-logic being strictly necessary — though many CDNs layer DNS-based routing on top for finer control than anycast alone provides |
| **DDoS mitigation services** | Scrubbing-center providers anycast their mitigation IP space so an attack's volume is automatically spread across every scrubbing location globally. A volumetric attack that might overwhelm a single location's capacity gets divided across the anycast fabric, each location absorbing only the portion BGP happens to route to it |
| **Public recursive DNS resolvers** (8.8.8.8, 1.1.1.1) | Both operate as anycast services so a client anywhere in the world reaches a topologically nearby instance with low latency, without the operator needing to publish or manage different IPs per region |

> **Gotcha:** anycast spreads load and attack traffic only as evenly as BGP spreads clients — a location that happens to attract a large share of routes absorbs a proportionally large share of the attack.

---

## The Operational Trade-off: No Fine-Grained Traffic Splitting

> **Key insight:** **anycast cannot do percentage-based traffic splitting** — the defining limitation, and the most common reason an architecture decision between anycast and DNS-based routing goes wrong.

- **No "10% to the canary"** — there's no way to say "send 10% of traffic to the new canary location and 90% to the established ones."
- **Why** — BGP routes each client deterministically to whatever it computes as the best path, and that computation has no percentage-weighting concept built into it.
- **What weighted routing requires instead** (canary releases, gradual regional rollouts, A/B infrastructure testing):
  - DNS-based weighted routing.
  - An L7 load balancer layer behind the anycast entry point.
  - A client-side/application-level routing decision.
- **Bottom line** — anycast alone can only ever express "nearest wins," not "X% here, Y% there."

**Gotcha:** architectures that need both anycast's fast-failover properties and fine-grained traffic control commonly use a layered approach:

```text
client --> anycast entry IP --> nearest regional PoP --> L7 LB / service mesh --> backend v1 (90%)
           (proximity + DDoS     (region chosen by BGP)   (percentage routing)   --> backend v2 (10%)
            absorption)
```

- **Layer 1: anycast** — gets traffic to the nearest regional entry point, optimizing for proximity and DDoS absorption.
- **Layer 2: L7 load balancer or service mesh** *within* the region — handles percentage-based canary/weighted routing to specific backend versions.
- **The design mistake** — conflating the two layers (expecting anycast itself to support a canary rollout) surfaces only when the rollout is actually attempted and turns out to be all-or-nothing per anycast location rather than smoothly adjustable.

---

## Worked Example: Anycast Failover During a Regional Outage

Scenario: a globally anycast API endpoint (`203.0.113.10`, announced from three regions: US-East, EU-West, APAC-Southeast) experiences a complete regional outage in EU-West — a data center power event takes down every server at that location simultaneously.

1. **Pre-outage steady state**: European clients' BGP paths resolve to EU-West as the nearest anycast instance; health is normal, latency for those clients is typically 5-15ms to the local instance.
2. **Outage onset**: every server at EU-West becomes unreachable simultaneously. Critically, **the anycast IP itself does not become unreachable** from the perspective of BGP, as long as the BGP announcement for the failed location is actually withdrawn.
   - **Withdrawal paths** — the network-layer BGP announcement is withdrawn correctly as part of the outage response, or (in many real deployments) the edge routers at that location detect the loss of healthy upstream servers and stop announcing the prefix.
   - **The operationally critical detail** — anycast failover depends entirely on that withdrawal happening, either automatically via health-check-integrated route advertisement or by an operator/automation explicitly withdrawing it.
3. **BGP withdrawal propagates**: once EU-West's edge routers stop announcing `203.0.113.0/24`, that withdrawal propagates hop-by-hop across the internet's BGP fabric.
   - Typically completes within single-digit seconds to tens of seconds for a clean withdrawal.
   - Much faster than DNS TTL-based failover, which depends on caches expiring rather than an active signal propagating.
4. **Traffic reroutes automatically**: European clients, whose previous BGP path pointed to the now-withdrawn EU-West announcement, recompute their best path using the next-best available route — most commonly whichever of US-East or APAC-Southeast has the next-shortest AS_PATH from their specific network position, often but not always US-East for most of Europe given typical transatlantic peering relationships.
5. **Observable effect**: European client latency to the API jumps from roughly 10ms (previously local EU-West instance) to roughly 75-95ms (now routed across the Atlantic to US-East).
   - A real, user-visible latency regression — but the service **remains available and functioning** throughout.
   - That's the entire point of anycast's failover model: it trades a latency penalty for continued availability, automatically.
   - No DNS caches need to expire and no client-side reconnection logic is required beyond normal TCP/TLS retry behavior for the handful of in-flight connections actively talking to the EU-West servers at the exact moment of failure.
6. **The one class of client that doesn't recover transparently**: connections already established to the EU-West site are not migrated.
   - **Why** — the IP address is the same everywhere, but TCP/TLS state lives only at the site that accepted the connection; packets now landing elsewhere match no connection.
   - **What happens** — those connections are reset or time out and must be retried by the client/application; the retry's BGP path lookup naturally picks up the already-rerouted path.
   - **Consequence** — anycast failover is excellent for new connection attempts but doesn't rescue already-established long-lived connections; long-lived WebSocket or gRPC streams held open to the failed region still need explicit client-side reconnect logic, same as any other backend failure.
7. **Recovery**: once EU-West's servers and BGP announcement are restored, European clients' BGP paths naturally reconverge back to the now-nearest EU-West instance over a similar propagation timescale, with no manual DNS or client-side intervention needed.
   - **Core strength** — the entire failover and failback cycle is driven purely by the BGP announcement's presence or absence: speed, no caching-layer dependency.
   - **Core limitation** — no ability to gracefully drain traffic with a percentage ramp the way a load balancer or DNS weighted-routing failback typically would.

**Why this matters**:
- **Where anycast is preferred** — availability-critical, latency-sensitive global entry points (DNS, CDN edges, DDoS-exposed surfaces), where "fail fast to the next-nearest healthy location, even at a latency cost" is the correct trade-off.
- **Why it's rarely the only layer** — the worked example's step 6 (no graceful traffic ramp on failback, no percentage control) is exactly why a mature architecture typically puts anycast underneath DNS-based or L7-based finer-grained control.
- **Scenarios that need the finer layer** — canary rollouts, gradual regional failback, A/B testing: anything that requires something more adjustable than "nearest BGP path wins."
