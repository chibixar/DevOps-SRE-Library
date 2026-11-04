# Deep Dive: BGP and Internet Routing

## Autonomous Systems and Path Vector Routing

- **Autonomous System (AS)** — a network under a single administrative entity's routing policy; the internet is a graph of them.
- **ASN** — each AS's globally unique number, a 16-bit or, increasingly, 32-bit integer (e.g. AS15169 for Google, AS13335 for Cloudflare).
- **BGP (Border Gateway Protocol)** — glues these independently-administered networks together by exchanging reachability information: "I (this AS) can reach this IP prefix, and here is the sequence of ASes a packet would traverse to get there."

BGP is a **path vector** protocol, a distinct category from the link-state protocols (OSPF, IS-IS) used *within* a single AS:

| | Link-state (OSPF, IS-IS) | Path vector (BGP) |
|---|---|---|
| What each router knows | A full topology map of the network | For each reachable prefix, the literal sequence of AS numbers a route passes through — the **AS_PATH** attribute |
| Why BGP doesn't use the other model | — | A full map is infeasible at internet scale across independently-administered networks with no shared trust |
| Loop prevention | Computed from the full topology | A receiving router's only structural mechanism: if its own AS number already appears anywhere in an advertised AS_PATH, it discards the route outright, since accepting it would create a routing loop back through itself |

```
Route advertisement for 93.184.216.0/24, as seen by a router several hops away:
AS_PATH: 64512 65001 65002 13335

Interpretation: this router's own upstream advertised a path through AS64512,
which learned it from AS65001, which learned it from AS65002, which learned it
from AS13335 (the actual origin AS announcing this prefix).
```

**Gotcha:** AS_PATH length is a routing *preference* signal (shorter paths are generally preferred, all else equal), not a reliability or latency guarantee.
- **No latency/bandwidth in path selection** — BGP's core algorithm has no concept of actual link latency or bandwidth.
- **Example** — a shorter AS_PATH can traverse a congested, high-latency trans-oceanic link while a longer AS_PATH stays entirely within well-provisioned regional infrastructure; BGP by itself cannot tell the difference.
- **Latency-aware routing** requires additional mechanisms layered on top — traffic engineering via BGP communities, or application-layer anycast/CDN routing.

---

## eBGP vs iBGP

| | eBGP (external) | iBGP (internal) |
|---|---|---|
| Runs between | Routers in different ASes | Routers within the same AS |
| TTL / hop expectation | Typically directly connected peers (TTL often set to 1 by default, `ebgp-multihop` needed otherwise) | Can traverse multiple internal hops |
| AS_PATH modification | Each eBGP hop prepends its own ASN to AS_PATH | iBGP does not modify AS_PATH, so AS_PATH cannot detect loops inside an AS — hence the rule below that iBGP-learned routes are not passed to other iBGP peers |
| Full-mesh requirement | Not applicable (point-to-point relationships between ASes) | Without route reflectors, every iBGP router needs a direct session with every other iBGP router in the AS (routes learned via iBGP are not, by default, re-advertised to other iBGP peers, to prevent loops) — route reflectors relax this full-mesh requirement at scale |

**Why this distinction matters operationally**:
- **Who hits it** — an engineer managing a multi-router network that peers externally via BGP (a company running its own ASN for multi-homed internet connectivity, or a cloud provider's edge).
- **Requirement** — route reflectors or a full iBGP mesh internally, so routes learned from one external peer actually propagate to every other router in the AS that needs them.
- **Common first-time mistake** — correctly configuring eBGP sessions to upstream providers but forgetting that iBGP routes don't propagate transitively without a full mesh or reflectors, leaving some internal routers with an incomplete view of externally-learned routes.

---

## Route Advertisement, Withdrawal, and Convergence

BGP routers exchange UPDATE messages containing either newly reachable prefixes (with their path attributes) or explicit withdrawals of previously-advertised prefixes that are no longer reachable via that peer.

**Why BGP convergence is slow** — tens of seconds to minutes across the wider internet after a failure, unlike link-state protocols that can recompute an entire topology quickly from a single flooded update. Each AS along the affected path must individually:
1. Process the withdrawal.
2. Potentially explore and advertise an alternate path (if one exists).
3. Propagate that change onward.

> **Key insight:** BGP convergence is a serial, hop-by-hop process rather than a simultaneous recomputation.

```bash
# Common operational visibility commands (from a router or route-server perspective)
show bgp summary                        # peer sessions, prefix counts received/advertised per peer
show bgp neighbor <ip> routes            # routes received from a specific peer
show ip bgp <prefix>                     # full path attribute detail for a specific prefix, including AS_PATH
```

**Gotcha:** "route flapping" — a prefix rapidly oscillating between reachable and withdrawn, often from a flaky physical link.
- **Cost** — forces repeated recomputation and re-advertisement across every downstream AS, consuming disproportionate control-plane CPU on routers far from the actual fault.
- **Route flap dampening** — suppressing re-advertisement of a prefix that has flapped too many times within a window, for a penalty period; historically used to mitigate this.
- **Why it fell out of favor** at many large operators — it can also suppress legitimate, fast-converging recovery, trading one operational problem for another.

---

## BGP Hijacks and RPKI

A BGP hijack occurs when an AS advertises a prefix it does not legitimately control.
- **Why it's possible** — BGP's design trusts the advertising AS by default, with no cryptographic verification baked into the base protocol. Any misbehaving or misconfigured router can announce "I can reach this /24" for a prefix belonging to someone else.
- **Effect** — peers that accept the advertisement start routing traffic for that prefix toward the hijacking AS instead of the legitimate owner.

| Cause | Example |
|---|---|
| Malicious | Traffic interception, often targeting cryptocurrency exchanges or financial services specifically |
| Accidental misconfiguration (far more common in practice) | A router operator fat-fingering a route filter, or re-advertising a customer's more-specific prefix without proper scoping |

**RPKI (Resource Public Key Infrastructure)**:
- **ROA (Route Origination Authorization)** — the prefix's legitimate owner cryptographically signs a statement "AS X is authorized to originate prefix Y," published in a repository that routers can fetch and validate against.
- **ROV (Route Origin Validation)** — a router checks each received advertisement's claimed origin AS against known ROAs and classifies it as Valid, Invalid, or NotFound (no ROA exists for this prefix at all).
- **Enforcement trend** — operators increasingly configure edge routers to outright reject Invalid routes rather than merely de-preferring them, directly blocking hijacks that claim an origin AS contradicting a published ROA.

```bash
# Example of checking ROA status for a prefix via a public RPKI validator tool
rpki-client -v /tmp/rpki-output
# or, via a web-based validator / looking glass, check origin validation state for a specific prefix+ASN pair
```

**Gotcha:** RPKI/ROV only validates the **origin AS** of a route — not the entire AS_PATH.
- **Not caught** — a sophisticated attacker who gets a route accepted as originating from the *correct* AS (e.g. by compromising or colluding with that AS, or via certain path-manipulation attacks).
- **BGPsec** — full path validation exists as a specification but has seen negligible real-world deployment, due to the computational and operational cost of cryptographically signing every AS hop.
- **Right mental model** — RPKI/ROV closes the single most common and easiest-to-execute class of hijack (false origin claims); it is not a complete solution to BGP's trust model.

---

## Worked Example: Tracing a Route Leak Incident Pattern

Scenario — a generalized pattern matching several well-documented public incidents, described here in anonymized form for the mechanics, not any specific named event:
- A mid-sized regional ISP (AS64500) normally only serves as a transit provider for its own direct downstream customers.
- It suddenly begins appearing in the AS_PATH for a large number of globally-significant prefixes it has no legitimate business routing — including prefixes belonging to a major cloud provider and a large CDN.

1. **Symptom reported**: multiple unrelated organizations report elevated latency and intermittent packet loss reaching specific cloud-hosted services, with no change on their own end.
2. **Hypothesis 1 — this AS is leaking its full internal routing table to an external peer, and that peer is accepting and re-propagating it**:
   - **Common root cause** — a misconfigured route filter on a BGP session between a smaller AS and one of its upstream/peer ASes.
   - **Correct, scoped behavior** for a regional ISP's BGP policy — advertise only its own customer prefixes.
   - **What happens instead** — it advertises **every prefix in its full routing table**, including prefixes it merely learned from one upstream and was never authorized to re-advertise onward.
3. **Checking public route-collector data** (read-only, e.g. via RIPE RIS or RouteViews archives/looking-glass tools) for the affected prefixes during the incident window:
   - **Expected** — prefixes normally advertised with a short, stable path directly from the legitimate origin AS.
   - **Observed** — AS64500 suddenly appearing in the AS_PATH.
   - **Signature of a leak/hijack** — an AS_PATH that abruptly includes an AS with no prior, logical reason to be on that path.
4. **Why this causes real packet loss, not just a cosmetic routing anomaly**:
   - Some fraction of the internet's routers, following normal BGP best-path selection (often favoring the path with specific attributes depending on each router's local policy, not purely path length), accept the leaked, incorrect route for at least part of the leak's duration.
   - Traffic for the affected prefixes gets black-holed or misrouted toward AS64500's actual network capacity, which was never provisioned to carry that volume of transit traffic.
   - Result — congestion and loss even for routes that were only partially affected.
5. **Resolution pattern**:
   - The leaking AS's upstream peer (the one that accepted and re-propagated the over-broad advertisement) applies or corrects a **prefix filter** — commonly an IRR-based (Internet Routing Registry) or RPKI-based filter restricting what prefixes/origins it will accept from that specific peer — and/or
   - The leaking AS corrects its own outbound route-map/filter-list to only advertise its legitimate customer prefixes going forward.
   - Convergence back to the correct paths across the wider internet typically takes minutes once the correction propagates, consistent with BGP's hop-by-hop convergence characteristic described above.
6. **Lasting mitigation**: widespread ROA publication for the affected prefixes, if not already in place, plus RPKI-based origin validation adoption at major transit providers along likely leak paths.
   - **RPKI's limit here** — this incident pattern (over-broad full-table leak rather than a deliberately falsified origin) is only partially addressed by origin-only validation, since the leaked routes often have a technically correct origin AS at the end of an otherwise-illegitimate path.
   - **More complete mitigation** — prefix filtering and IRR-based route object hygiene between adjacent ASes, which RPKI's origin validation complements but does not fully replace.

**Why this matters**:
- **Not rare** — BGP's fundamental trust-everyone-by-default design means route leaks and hijacks are a recurring category of internet-wide incident, not edge cases.
- **Standard first clue** — a prefix's AS_PATH suddenly including an AS with no legitimate business being there, correlated with onset of latency/loss reports from unrelated networks.
- **Related reading** — `02-networking/networking.md` for routing fundamentals; `02-networking/deep-dives/anycast-and-global-traffic-management.deep-dive.md` for how BGP-based anycast routing uses this same path-selection mechanism in a deliberate, controlled way rather than as a failure mode.
