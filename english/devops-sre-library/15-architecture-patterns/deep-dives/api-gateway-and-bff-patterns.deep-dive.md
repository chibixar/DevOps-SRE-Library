# Deep Dive: API Gateway & Backend-For-Frontend (BFF) Patterns

## The API Gateway: A Single Front Door for Cross-Cutting Concerns

An API Gateway sits in front of a set of backend services and centralizes concerns that would otherwise need to be duplicated inside every individual service: authentication/authorization, rate limiting, TLS termination, request routing to the correct backend, and sometimes request/response aggregation (combining calls to multiple backend services into a single client-facing response).

```
Without a gateway:
  Mobile client -> Orders Service    (each service independently handles auth, rate limiting)
  Mobile client -> Inventory Service
  Mobile client -> Pricing Service

With a gateway:
  Mobile client -> [API Gateway: auth, rate limit, route] -> Orders Service
                                                           -> Inventory Service
                                                           -> Pricing Service
```

**Why this matters:** without a gateway, every backend service re-implements the same auth-token validation, rate-limiting logic, and TLS handling.

- **Duplicated effort** — the same logic written and maintained N times.
- **Duplicated *risk*** — a security fix (a JWT validation bug, an expired-certificate rotation) has to be correctly applied N times across N services instead of once at a single chokepoint.

> **Key insight:** centralizing these concerns is the gateway's core value proposition — directly analogous to why a reverse proxy/load balancer centralizes TLS termination rather than every backend instance terminating its own TLS.

**Gotcha — the gateway becomes a shared coupling point for unrelated clients**: a single gateway serves every client type (web, mobile, third-party partner API consumers).

- **Blast radius of a change** — a change needed by one client type (a new response shape, a new rate-limit tier) risks affecting, or at minimum requires careful review against, every *other* client type sharing that same gateway configuration.
- **The trade** — the gateway's simplicity (one thing to operate, one place to look) is bought at the cost of coupling otherwise-unrelated clients' evolution to each other's release cadence and risk tolerance.

---

## The Backend-For-Frontend (BFF) Pattern: A Dedicated Gateway Per Client Type

A BFF is a gateway (or a thin service layer) built and owned specifically for one client type's needs — a separate BFF for the mobile app, a separate one for the web frontend, each shaped precisely to that client's own data and interaction patterns, rather than one generic gateway trying to serve all clients identically.

```
Mobile BFF  -> aggregates/shapes responses specifically for the mobile app's screens
               (smaller payloads, fewer round trips, mobile-specific auth flow)

Web BFF     -> aggregates/shapes responses specifically for the web frontend's needs
               (can afford larger payloads, different pagination/caching assumptions)

Both BFFs call the SAME underlying backend services (Orders, Inventory, Pricing) --
the backend services themselves are unaware of which BFF is calling them.
```

| | Single shared gateway | Per-client BFF |
|---|---|---|
| Operational overhead | One thing to deploy/monitor/scale | N things to deploy/monitor/scale (one per client type) |
| Coupling between unrelated client types | High — a web-specific need can force changes reviewed against mobile too | Low — each BFF evolves independently, on its own release cadence |
| Response shape optimization | Generic — must satisfy the superset of all clients' needs, or force clients to over/under-fetch | Precise — each BFF returns exactly what its one client type needs, nothing more |
| Team ownership clarity | Ambiguous (who owns the gateway when every frontend team has a stake in it) | Clear (the mobile team owns the mobile BFF, the web team owns the web BFF) |

**Gotcha:** a BFF is not a replacement for a gateway's cross-cutting concerns (auth, rate limiting, TLS) — most real architectures layer both:

```
Client -> [Shared edge gateway: TLS termination, coarse-grained rate limiting, DDoS protection]
            -> Mobile BFF / Web BFF (client-specific aggregation/shaping)
                 -> Backend services
```

> **Key insight:** treating "BFF" and "API Gateway" as mutually exclusive alternatives, rather than complementary layers that typically coexist, is a common conceptual confusion.

---

## Worked Example: Mobile Over-Fetching Through a Generic Gateway

A product listing screen in a mobile app needs to display, for each product: name, thumbnail URL, and current price. The company's single shared API Gateway exposes one generic `GET /products/{id}` endpoint, originally designed to serve the full web product-detail page, which needs far more:

```json
// Actual response from the generic gateway endpoint, used identically
// by both the web product-detail page AND the mobile listing screen:
{
  "id": "9981",
  "name": "Wireless Mouse",
  "thumbnail_url": "https://cdn.example.com/9981-thumb.jpg",
  "full_description": "A 2400-page-equivalent marketing description...",
  "price": 24.99,
  "currency": "USD",
  "related_products": [ /* 12 full nested product objects */ ],
  "reviews_summary": { "average": 4.3, "count": 812, "top_reviews": [ /* 5 full review objects */ ] },
  "warehouse_stock_by_region": { /* 40 regional stock entries, irrelevant to the listing screen */ },
  "seller_metadata": { /* internal fields the mobile app never displays */ }
}
```

```
Measured impact on the mobile listing screen (which renders 20 products per page):
- Actual payload needed per product: ~150 bytes (name, thumbnail_url, price)
- Actual payload RECEIVED per product: ~14 KB (full nested response above)
- Total over-the-wire payload for a 20-product listing page: ~280 KB,
  of which roughly 99% is data the listing screen never renders at all.
- On a mobile network with meaningfully higher latency and lower, often
  metered bandwidth than the office/web environment the gateway was
  originally tuned for, this translated to a measured 1.8s additional
  load time for the listing screen specifically on cellular connections,
  versus ~0.3s for the equivalent data actually needed.
```

**Why this matters:** the generic gateway endpoint isn't wrong for the web product-detail page (which genuinely needs most of that payload) — the over-fetching problem is specifically a mismatch between one generic response shape and a second client type's much narrower needs, the textbook symptom the BFF pattern exists to solve.

**The fix — introducing a Mobile BFF, without touching the underlying backend services:**

```
New Mobile BFF endpoint: GET /mobile/products/listing?ids=9981,...

Mobile BFF implementation:
  1. Calls the EXISTING Products Service's internal API (same backend, no changes)
  2. Discards everything except name, thumbnail_url, price
  3. Returns a minimal, mobile-shaped array response:
     [{"id": "9981", "name": "Wireless Mouse", "thumb": "...", "price": 24.99}, ...]

Result: ~150 bytes/product instead of ~14 KB/product, listing screen load time
on cellular drops from 1.8s to approximately 0.3s -- matching the web page's
performance despite mobile's worse network conditions, because the payload
is now sized to actually match what's rendered.
```

The underlying `Products Service` was never modified — the BFF is a thin, client-specific shaping layer sitting between the shared gateway/backend services and this one client type, exactly the architectural insertion point the pattern is designed around. The web product-detail page continues using the original generic endpoint unchanged, since it genuinely needs that fuller payload.

---

## Choosing Between Them: A Practical Decision Guide

```
Use a single shared gateway when:
  - Client types have genuinely similar data/shape needs (e.g. two web apps
    for different internal teams, both consuming similarly-shaped data)
  - Team size/operational maturity can't yet support operating N separate
    gateway deployments
  - The cross-cutting concerns (auth, rate limiting) are the dominant need,
    and response-shape divergence between clients is minor or nonexistent

Introduce per-client BFFs when:
  - Client types have measurably different data/latency/payload-size needs
    (the mobile-vs-web over-fetching symptom above is the textbook trigger)
  - Each client's frontend team wants independent release cadence without
    cross-team gateway-config review as a bottleneck
  - The aggregation logic needed per client type is complex enough that
    embedding it generically in a shared gateway would make that gateway's
    own codebase an unmanageable, multi-team-owned tangle
```

**Gotcha:** teams sometimes introduce BFFs prematurely, before any actual shape-mismatch problem has been measured.

- **Real, immediate cost** — more services to deploy, monitor, and keep secure.
- **Theoretical benefit** — future flexibility that may never materialize if client needs never actually diverge.
- **Right justification** — concrete, measured evidence like the over-fetching worked example above (payload size, load-time delta), not an abstract "it's a best practice" argument alone.
