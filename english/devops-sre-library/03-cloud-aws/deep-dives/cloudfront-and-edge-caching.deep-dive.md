# Deep Dive: CloudFront & Edge Caching Internals

> **Scope:** how CloudFront routes, keys, stores and revalidates objects; origin connectivity
> and failover; edge compute; access control; and how to debug hit ratio and 5xx problems.
> Baseline CloudFront facts are in `../aws.md` (CloudFront section). Generic caching theory is in
> `../../15-architecture-patterns/deep-dives/caching-strategies.deep-dive.md`; anycast and global
> traffic steering in `../../02-networking/deep-dives/anycast-and-global-traffic-management.deep-dive.md`;
> WAF rules in `../../11-security/deep-dives/waf-and-l7-protection.deep-dive.md`; DNS aliasing in
> `route53-and-dns-strategies.deep-dive.md`.

---

## Table of Contents

- [Request Path Through the Edge](#request-path-through-the-edge)
- [Cache Behaviors as an Edge Router](#cache-behaviors-as-an-edge-router)
- [Cache Key Normalization](#cache-key-normalization)
- [Cache Policy vs Origin Request Policy vs Response Headers Policy](#cache-policy-vs-origin-request-policy-vs-response-headers-policy)
- [TTL Resolution and Cache-Control](#ttl-resolution-and-cache-control)
- [Revalidation, Stale Content and Request Collapsing](#revalidation-stale-content-and-request-collapsing)
- [Origin Shield](#origin-shield)
- [Origin Connectivity and Timeouts](#origin-connectivity-and-timeouts)
- [Origin Groups and Failover](#origin-groups-and-failover)
- [S3 Origins and Origin Access Control](#s3-origins-and-origin-access-control)
- [Signed URLs and Signed Cookies](#signed-urls-and-signed-cookies)
- [Edge Compute](#edge-compute)
- [TLS, Domains and Certificates](#tls-domains-and-certificates)
- [Invalidation vs Versioned Assets](#invalidation-vs-versioned-assets)
- [Worked Example: Diagnosing a Low Cache Hit Ratio](#worked-example-diagnosing-a-low-cache-hit-ratio)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Operational Reference](#operational-reference)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Request Path Through the Edge

```
 Viewer ──DNS (dxxxx.cloudfront.net, anycast-like latency routing)──► nearest POP
                                                                         │
                              ┌──────────────────────────────────────────┤
                              │ viewer-request: CloudFront Function / L@E│
                              │ WAF (if attached), geo restriction        │
                              │ signed URL / cookie validation            │
                              └──────────────────────────────────────────┤
                                                                         ▼
                                                                 POP cache lookup
                                                    hit ◄────────────────┤ miss
                                                                         ▼
                                                    Regional Edge Cache (REC) lookup
                                                    hit ◄────────────────┤ miss
                                                                         ▼
                                                    Origin Shield (optional, one region)
                                                    hit ◄────────────────┤ miss
                                                                         │ origin-request L@E
                                                                         ▼
                                                                      Origin
```

| Tier | Count (approximate, changes over time) | Role |
|---|---|---|
| POP / edge location | Hundreds globally (750+) | TLS termination, viewer functions, first cache |
| Regional Edge Cache | ~13 | Larger, longer-lived cache shared by many POPs |
| Origin Shield | One chosen region per origin | Single funnel to the origin, collapses misses |

### What bypasses the REC

- **Proxy methods** — `PUT`, `POST`, `PATCH`, `DELETE`, and uncached `OPTIONS` go from the POP
  straight to the origin.
- **Dynamic requests** determined non-cacheable at request time (e.g. cache policy
  `CachingDisabled`) go POP → origin.
- **Lambda@Edge origin-facing functions** execute at the REC tier, so they run on misses only.

> **Key insight:** CloudFront is valuable even at 0 % hit ratio — TLS terminates near the viewer,
> and the POP-to-origin leg rides AWS's backbone on long-lived, pre-warmed connections. A
> dynamic API behind CloudFront often gets lower p99 than direct-to-ALB from distant viewers.

**Gotcha:** `PriceClass_100` / `PriceClass_200` exclude POPs in some regions to save cost — viewers
there are served from the nearest included POP, which can add 100+ ms for Asia-Pacific or South
America. Check where your users are before restricting price class.

---

## Cache Behaviors as an Edge Router

A distribution has one default behavior (`*`) plus up to 25 ordered path-pattern behaviors by
default (quota, raisable). Evaluation is **first match in list order**.

| Behavior | Path pattern | Origin | Cache policy | Viewer protocol |
|---|---|---|---|---|
| 0 | `/api/*` | `api-alb` | `CachingDisabled` | `https-only` |
| 1 | `/static/*` | `assets-s3` | `CachingOptimized` | `redirect-to-https` |
| 2 | `/img/*` | `images-s3` + image function | custom, keys on `w` and `q` | `redirect-to-https` |
| default | `*` | `ssr-origin` | custom, short TTL | `redirect-to-https` |

### Path pattern rules

- **Case-sensitive** — `/Images/*` does not match `/images/logo.png`.
- **Wildcards** — `*` matches any characters including `/`; `?` matches exactly one character.
- **Order matters** — put `/api/v2/*` before `/api/*`; the console and API both honour list order.
- **No regex** — routing on headers or query strings requires a CloudFront Function rewriting the URI
  or selecting an origin (origin modification from Functions added 2024).

**Gotcha:** a broad pattern listed early (`/*.js`) captures `/api/config.js` before the `/api/*`
behavior — an API response then gets cached with static-asset TTLs. Review behavior order whenever
a new pattern is added.

---

## Cache Key Normalization

The **cache key** decides whether two requests are the same object. Default: host (distribution
domain) + normalized path. A cache policy can add specific query strings, headers and cookies.

```json
{
  "CachePolicyConfig": {
    "Name": "api-cache-policy",
    "MinTTL": 1,
    "DefaultTTL": 86400,
    "MaxTTL": 31536000,
    "ParametersInCacheKeyAndForwardedToOrigin": {
      "EnableAcceptEncodingGzip": true,
      "EnableAcceptEncodingBrotli": true,
      "QueryStringsConfig": { "QueryStringBehavior": "whitelist", "QueryStrings": { "Quantity": 2, "Items": ["page", "sort"] } },
      "HeadersConfig": { "HeaderBehavior": "whitelist", "Headers": { "Quantity": 1, "Items": ["Accept-Language"] } },
      "CookiesConfig": { "CookieBehavior": "none" }
    }
  }
}
```

### Cardinality multiplies

```
cache entries per path = Π (distinct values of each key dimension)

path /products/123 with:
  query page ∈ {1..20}            → 20
  query sort ∈ {price, name, new} → 3
  Accept-Language normalised to 5 values → 5
  Accept-Encoding normalised {br, gzip, identity} → 3
                                            = 900 entries for one logical page
```

| Dimension | Behaviors available | Common mistake |
|---|---|---|
| Query strings | `none`, `whitelist`, `allExcept`, `all` | `all` with tracking params (`utm_*`, `fbclid`, `gclid`) |
| Headers | `none`, `whitelist` | Keying on `User-Agent` (thousands of values) |
| Cookies | `none`, `whitelist`, `allExcept`, `all` | `all` — every analytics cookie fragments the cache |
| Accept-Encoding | Normalised flags in the policy | Adding `Accept-Encoding` as a raw header instead of the flags |

- **Normalise before keying** — a CloudFront Function can collapse `Accept-Language: en-GB,en;q=0.9`
  to `en`, or strip `utm_*` parameters, before the cache lookup.
- **Prefer `CloudFront-*` derived headers** — `CloudFront-Viewer-Country`,
  `CloudFront-Is-Mobile-Viewer` have a few values each; `User-Agent` has thousands.

> **Key insight:** every dimension in the cache key must correspond to something the origin's
> **response body** actually varies by. "The origin reads it" is not enough — that is what the
> origin request policy is for.

**Gotcha:** query-string order is part of the key — `?a=1&b=2` and `?b=2&a=1` are different
entries. Sort parameters in a viewer-request function, or in the client, if callers are not
consistent.

---

## Cache Policy vs Origin Request Policy vs Response Headers Policy

| Policy | Controls | Affects cache key | Typical managed policy |
|---|---|---|---|
| **Cache policy** | Cache key + TTLs + compression flags | **Yes** | `CachingOptimized`, `CachingDisabled` |
| **Origin request policy** | Extra values sent to origin only | **No** | `AllViewer`, `AllViewerExceptHostHeader`, `CORS-S3Origin` |
| **Response headers policy** | Headers added to viewer responses | No | `SecurityHeadersPolicy`, `CORS-With-Preflight` |

```
Viewer request headers/cookies/query
            │
            ├── in cache policy ──────────► cache key  AND forwarded to origin
            ├── in origin request policy ─► forwarded to origin only
            └── neither ──────────────────► dropped before origin
```

- **Legacy settings** — "Legacy cache settings" (`ForwardedValues`) on a behavior combine key and
  forwarding; anything forwarded is keyed. Migrate to policies to separate them.
- **Host header** — forwarding `Host` to an S3 or API Gateway origin breaks routing at the origin
  (it expects its own hostname). `AllViewerExceptHostHeader` exists for exactly this reason.
- **Response headers policy** — adds HSTS, CSP, CORS, `Server-Timing` without origin changes;
  `Server-Timing` exposes `cdn-cache-hit`, `cdn-pop`, `cdn-upstream-layer` for RUM.

**Gotcha:** with `CachingDisabled` plus no origin request policy, CloudFront forwards almost
nothing — cookies, most headers, and query strings are stripped. APIs suddenly lose
`Authorization` or session cookies. Attach `AllViewerExceptHostHeader` (or a specific policy) to
uncached API behaviors.

---

## TTL Resolution and Cache-Control

CloudFront computes an object's TTL from origin headers, clamped by the cache policy.

```
origin sends Cache-Control: s-maxage / max-age, or Expires?
   │
   ├── yes → ttl = s-maxage (preferred) else max-age else Expires
   │          ttl = clamp(ttl, MinTTL, MaxTTL)
   │
   └── no  → ttl = DefaultTTL
```

| Origin header | MinTTL = 0 | MinTTL > 0 |
|---|---|---|
| none | DefaultTTL | DefaultTTL |
| `max-age=60` | 60 (if within Max) | max(60, MinTTL) |
| `s-maxage=300, max-age=60` | 300 at CloudFront; browser sees max-age 60 | max(300, MinTTL) |
| `no-cache` / `no-store` / `private` | **Not cached** | **Cached for MinTTL** |
| `max-age=999999999` | MaxTTL | MaxTTL |

### Worked example

Cache policy `MinTTL=0, DefaultTTL=3600, MaxTTL=86400`:

| Response | Effective CloudFront TTL |
|---|---|
| `/index.html` with `Cache-Control: max-age=30` | 30 s |
| `/app.3f9a1c.js` with `Cache-Control: max-age=31536000, immutable` | 86,400 s (clamped to MaxTTL) |
| `/api/me` with `Cache-Control: private` | not cached |
| `/robots.txt` with no header | 3,600 s |

- **Error caching** — 4xx/5xx responses are cached for `ErrorCachingMinTTL` (default 10 s) unless
  overridden in custom error responses. A 1-second origin blip can serve cached 503s for 10 s.
- **Methods** — only `GET` and `HEAD` cached by default; `OPTIONS` optional per behavior.
- **`Vary`** — CloudFront does not build cache variants from `Vary`; only values in the cache key
  vary the object. `Vary: Accept-Encoding` is handled via the compression flags.

**Gotcha:** setting `MinTTL > 0` on a behavior that serves personalised pages makes CloudFront cache
`Cache-Control: private` responses — one user's account page served to the next. Keep `MinTTL = 0`
on any behavior that might carry user-specific content.

---

## Revalidation, Stale Content and Request Collapsing

### Conditional revalidation

When a cached object expires but is still stored, CloudFront sends a conditional request:

```
CloudFront ──GET /logo.png, If-None-Match: "abc", If-Modified-Since: ...──► origin
origin     ──304 Not Modified (no body)───────────────────────────────────► CloudFront
                                                    logged as RefreshHit, TTL restarted
```

- **Requires validators** — origin must send `ETag` or `Last-Modified`. S3 does both.
- **Cheap** — 304s save egress and origin CPU, but still cost a round trip.

### Stale directives (supported since 2023)

| Directive | Effect at CloudFront |
|---|---|
| `stale-while-revalidate=60` | Serve stale for up to 60 s while fetching a fresh copy asynchronously |
| `stale-if-error=300` | Serve stale for up to 300 s if origin returns 5xx or is unreachable |

```http
Cache-Control: max-age=60, stale-while-revalidate=30, stale-if-error=86400
```

### Request collapsing

- **Mechanism** — concurrent misses for the same cache key at one cache tier are merged into one
  origin fetch; the rest wait for it.
- **Disabled when** — the cache key includes high-cardinality values, or the response is not
  cacheable (`CachingDisabled`, `no-store` with MinTTL 0). Each request then goes to origin.
- **Thundering herd** — a popular object expiring at all POPs at once collapses per POP/REC, not
  globally; Origin Shield turns it into one fetch.

**Gotcha:** an origin that returns `no-store` on errors and the default on success makes collapsing
work only on the happy path — during an incident every request reaches the origin at once.
`stale-if-error` is the single most effective resilience header for cached content.

---

## Origin Shield

```
 Without Origin Shield                         With Origin Shield (region: ap-southeast-1)

 POP-SIN ─► REC-SIN ─┐                          POP-SIN ─► REC-SIN ─┐
 POP-NRT ─► REC-NRT ─┼─► origin (3 fetches)     POP-NRT ─► REC-NRT ─┼─► Shield ─► origin (1 fetch)
 POP-SYD ─► REC-SYD ─┘                          POP-SYD ─► REC-SYD ─┘
```

| Use Origin Shield when | Skip it when |
|---|---|
| Origin is expensive per request (image transform, SSR, media packaging) | Traffic is from one geography already served by one REC |
| Multiple CDNs or multiple distributions share one origin | Content is mostly uncacheable |
| Live video with many simultaneous viewers | Cost of the extra per-request charge exceeds origin savings |

- **Choose the region closest to the origin**, not the users.
- **Logs** show `OriginShieldHit` in `x-edge-detailed-result-type`.

**Gotcha:** Origin Shield adds a per-request charge on every request reaching it (all REC misses).
For a 95 %-hit static site it barely matters; for a 20 %-hit API with high volume it can exceed
the origin savings. Model it before enabling globally.

---

## Origin Connectivity and Timeouts

| Setting | Range | Default | Notes |
|---|---|---|---|
| `ConnectionAttempts` | 1–3 | 3 | Per origin, before failover/504 |
| `ConnectionTimeout` | 1–10 s | 10 s | TCP+TLS connect per attempt |
| `OriginReadTimeout` (response timeout) | 1–60 s | 30 s | Up to 180 s via quota increase |
| `OriginKeepaliveTimeout` | 1–60 s | 5 s | Idle time before CloudFront closes an origin connection |
| `OriginProtocolPolicy` | `http-only`, `https-only`, `match-viewer` | — | `match-viewer` doubles connection pools |
| `OriginSSLProtocols` | TLSv1.2, TLSv1.1, TLSv1, SSLv3 | TLSv1.2 | Must overlap with origin |

### Worst-case time to 504

```
ConnectionAttempts × ConnectionTimeout = 3 × 10 s = 30 s per origin
with an origin group: primary 30 s + secondary 30 s = 60 s before the viewer sees an error
```

- **Lower for APIs** — `ConnectionAttempts: 1`, `ConnectionTimeout: 2` gives a 2-second connect
  failure, then failover.
- **Keep-alive interaction** — origin idle timeout must be **greater** than
  `OriginKeepaliveTimeout`, or the origin closes a connection CloudFront is about to reuse → 502.
  ALB default 60 s vs CloudFront 5 s is safe; Node.js default `keepAliveTimeout` 5 s equals it and
  races (see `elb-alb-nlb-internals.deep-dive.md`).

### VPC origins (added 2024)

- **What** — CloudFront reaches an ALB, NLB or EC2 in **private subnets** without a public endpoint.
- **Why** — removes the "public ALB + prefix-list SG + secret header" pattern.
- **Before VPC origins** — restrict ALB SG to the `com.amazonaws.global.cloudfront.origin-facing`
  managed prefix list and add a custom origin header checked by an ALB rule.

**Gotcha:** the CloudFront origin-facing prefix list has many entries; it counts as dozens of rules
against the security group rules quota (default 60 inbound per SG). Adding it to an SG already near
the limit fails.

---

## Origin Groups and Failover

```json
{
  "OriginGroups": {
    "Quantity": 1,
    "Items": [{
      "Id": "primary-failover",
      "FailoverCriteria": { "StatusCodes": { "Quantity": 4, "Items": [500, 502, 503, 504] } },
      "Members": { "Quantity": 2, "Items": [{ "OriginId": "primary-alb" }, { "OriginId": "secondary-alb" }] }
    }]
  }
}
```

| Property | Behaviour |
|---|---|
| Trigger | Configured status codes, **or** connection failure / timeout to primary |
| Scope | **Per request** — no sticky cutover, no health state |
| Methods | `GET`, `HEAD`, `OPTIONS` only — writes are never failed over |
| Eligible codes | 400, 403, 404, 416, 500, 502, 503, 504 |
| Members | Exactly two |

- **Every request pays primary failure latency first** — with default timeouts that is up to 30 s.
  Tighten `ConnectionTimeout` and `ConnectionAttempts` on the primary.
- **403/404 as failover codes** — useful for S3 cross-region pairs where a missing object in the
  primary returns 403 because the bucket policy hides existence.
- **Writes** — a `POST` to a failed primary returns the error; multi-region write failover needs
  Route 53 or Global Accelerator (see `aws-disaster-recovery-patterns.deep-dive.md`).

**Gotcha:** origin-group failover is invisible in normal metrics — CloudFront reports success if the
secondary served. Alarm on the primary origin's own error metrics, or log `x-edge-detailed-result-type`,
or you discover the primary has been down for a week.

---

## S3 Origins and Origin Access Control

| | **OAC** (2022, current) | **OAI** (legacy) |
|---|---|---|
| Signing | SigV4 | Legacy identity |
| SSE-KMS objects | **Supported** (with key policy) | Not supported |
| All regions incl. opt-in | Yes | No (newer regions) |
| `PUT`/`POST` to S3 | Yes | Limited |
| Bucket policy principal | `Service: cloudfront.amazonaws.com` + `AWS:SourceArn` | OAI canonical user / ARN |

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowCloudFrontOAC",
    "Effect": "Allow",
    "Principal": { "Service": "cloudfront.amazonaws.com" },
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::assets-prod/*",
    "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E2ABCDEXAMPLE" } }
  }]
}
```

- **KMS** — the key policy must allow `kms:Decrypt` for principal `cloudfront.amazonaws.com` with the
  same `AWS:SourceArn` condition (see `iam-policy-evaluation.deep-dive.md`, KMS section).
- **REST endpoint, not website endpoint** — OAC works only with the bucket REST endpoint
  (`bucket.s3.region.amazonaws.com`). The S3 website endpoint is a custom HTTP origin and cannot use OAC.
- **Missing object = 403** — without `s3:ListBucket`, S3 returns 403 instead of 404. Map it with a
  custom error response, or grant `ListBucket` to return honest 404s.

**Gotcha:** SPAs commonly map 403 → `/index.html` with 200 to support client-side routing. That also
turns genuine permission errors (wrong bucket policy after a refactor) into a silent 200 with the app
shell — the outage looks like "blank page", not "access denied".

---

## Signed URLs and Signed Cookies

| | Signed URL | Signed cookies |
|---|---|---|
| Granularity | One object per URL | Path pattern, many objects |
| Delivery | Query params `Expires`/`Policy`, `Signature`, `Key-Pair-Id` | Cookies `CloudFront-Expires`/`CloudFront-Policy`, `CloudFront-Signature`, `CloudFront-Key-Pair-Id` |
| Policy types | Canned (expiry only) or custom (start, IP range, wildcard resource) | Same |
| Best for | Downloads, one-off files, clients without cookie jars | Paid areas, HLS/DASH with many segments |

### Key management

- **Trusted key groups** (current) — public keys uploaded to CloudFront, managed by IAM; no root user
  involvement; rotate by adding a new key to the group.
- **Trusted signers / CloudFront key pairs** (legacy) — require the root user; avoid.

```bash
aws cloudfront sign \
  --url https://media.example.com/videos/intro.mp4 \
  --key-pair-id K2JCJMDEHXQW5F \
  --private-key file://private_key.pem \
  --date-less-than 2026-12-01T00:00:00Z
```

- **Validation order** — signature validated at the POP **before** cache lookup; an invalid signature
  never reaches the cache or origin.
- **Cache key** — signing parameters must not be part of the cache key, or every signed URL is a
  unique object. With `QueryStringBehavior: whitelist` that excludes them, this is automatic; with
  `all`, confirm in logs that hits occur across different signatures.

**Gotcha:** a long-expiry signed URL is a bearer token — anyone with the link has access until
expiry. Use short expiry (minutes) with custom policies restricting `IpAddress` where clients have
stable IPs, and signed cookies scoped to the narrowest path.

---

## Edge Compute

| | **CloudFront Functions** | **Lambda@Edge** |
|---|---|---|
| Runtime | JavaScript (cloudfront-js 1.0 / 2.0) | Node.js, Python |
| Triggers | Viewer request, viewer response | Viewer req/resp, origin req/resp |
| Runs at | POP | REC (origin events) / POP-region (viewer events) |
| Max execution | Sub-millisecond budget | 5 s viewer, 30 s origin |
| Memory | 2 MB | 128 MB (viewer) – 10,240 MB (origin) |
| Network / body access | No network, no body | Network yes, body (with limits) |
| Package size | 10 KB | 1 MB viewer / 50 MB origin |
| Deployed from | Any region (global) | **us-east-1** only, replicated |
| Data store | CloudFront KeyValueStore (2023) | Any AWS service via network |
| Relative cost | ~1/6 of Lambda@Edge per request | Higher; per-request + duration |

### Typical split

| Task | Use |
|---|---|
| Redirects, URL rewrite, header normalisation, cache-key cleanup | CloudFront Functions |
| JWT validation (no network, key in KVS) | CloudFront Functions |
| Origin selection by header/cookie | CloudFront Functions (origin modification) or L@E origin-request |
| Image resizing, auth calling an IdP, body inspection | Lambda@Edge origin-request |

```javascript
// CloudFront Function (cloudfront-js-2.0): strip tracking params, normalise language
function handler(event) {
  var req = event.request;
  var qs = req.querystring;
  for (var k in qs) { if (k.startsWith('utm_') || k === 'fbclid' || k === 'gclid') { delete qs[k]; } }
  var al = req.headers['accept-language'];
  req.headers['accept-language'] = { value: (al && al.value.substring(0, 2) === 'de') ? 'de' : 'en' };
  return req;
}
```

**Gotcha:** Lambda@Edge logs go to CloudWatch Logs in the **region where the function executed**,
named `/aws/lambda/us-east-1.<function-name>`. Debugging means searching the region nearest the
viewer, not us-east-1.

---

## TLS, Domains and Certificates

| Item | Rule |
|---|---|
| ACM certificate region | **us-east-1** for CloudFront, regardless of origin region |
| SNI | Default, free; all modern clients |
| Dedicated IP (legacy clients without SNI) | Monthly fee per distribution (historically USD 600/month) |
| Security policy | `TLSv1.2_2021` recommended minimum |
| Viewer protocols | HTTP/1.1, HTTP/2, HTTP/3 (QUIC, opt-in since 2022) |
| Alternate domain names (CNAMEs) | Must be covered by the attached certificate |
| DNS | Route 53 alias A/AAAA to the distribution (zone ID `Z2FDTNDATAQYW2`) |
| Origin TLS | Origin cert must match origin domain name (or `Host` if forwarded) and chain to a public CA |

- **Duplicate CNAME** — the same alternate domain cannot be on two distributions; moving a domain
  between distributions needs a TXT-validated move or wildcard tricks.
- **Staging distributions** (continuous deployment, 2022) — route a percentage or header-selected
  share of traffic to a staging copy before promoting config changes.

**Gotcha:** CloudFront to origin uses the **origin domain name** for SNI and certificate validation.
Pointing an origin at an ALB DNS name while the ALB cert covers only `api.example.com` produces 502
`SSL certificate does not match`. Use an origin domain covered by the origin cert, or a custom
domain CNAME'd to the ALB.

---

## Invalidation vs Versioned Assets

| | Invalidation | Versioned/hashed filenames |
|---|---|---|
| Mechanism | `create-invalidation --paths "/app.js"` | Deploy `app.3f9a1c.js`, reference from HTML |
| Free tier | First 1,000 paths/month, then per path | Free |
| Wildcard | `/*` counts as one path | n/a |
| Propagation | Seconds to a few minutes, not atomic | Instant on HTML refresh |
| Concurrency limits | ~3,000 paths or 15 wildcard paths in progress per distribution | n/a |
| Browser caches | **Not affected** — only CloudFront | New URL bypasses browser cache |
| Rollback | Re-invalidate after redeploy | Point HTML back to old hash, old files still exist |

```bash
aws cloudfront create-invalidation --distribution-id E2ABCDEXAMPLE --paths "/index.html" "/manifest.json"
aws cloudfront get-invalidation --distribution-id E2ABCDEXAMPLE --id I2J0I21PCUYOIK
```

### Deploy pattern

1. Upload hashed assets with `Cache-Control: public, max-age=31536000, immutable`.
2. Upload `index.html` with `Cache-Control: no-cache` (or `max-age=60`) — the only mutable file.
3. Invalidate only `/index.html` if a short TTL is not acceptable.
4. Keep previous hashed assets for at least one HTML TTL so in-flight pages do not 404.

**Gotcha:** invalidation does not touch browser or intermediate-proxy caches. A deploy fixed by
`/*` invalidation still serves the broken `app.js` to users whose browser cached it with a long
`max-age` — only a new filename reaches them.

---

## Worked Example: Diagnosing a Low Cache Hit Ratio

**Symptom:** a product-listing page behind CloudFront shows a cache hit ratio of **12 %**
(`CacheHitRate`, additional metrics enabled), against 85 %+ expected for shared listing content.

**Step 1 — inspect the behavior's policy**

```bash
aws cloudfront get-distribution-config --id E123EXAMPLE \
  --query 'DistributionConfig.CacheBehaviors.Items[?PathPattern==`/products/*`].[CachePolicyId,OriginRequestPolicyId]'
aws cloudfront get-cache-policy --id <policy-id> \
  --query 'CachePolicy.CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.CookiesConfig'
```

- Result: `CookieBehavior: all`, inherited from a policy originally written for a session-dependent
  behavior and never revisited.

**Step 2 — quantify fragmentation**

| Cookie | Distinct values seen |
|---|---|
| ALB stickiness `AWSALB` | ~unique per visitor |
| `_ga` | ~unique per visitor |
| `_fbp` | ~unique per visitor |
| A/B bucket `ab` | 4 |

- Cache key cardinality ≈ number of visitors × 4. The cache is effectively per-visitor.
- A 12 % hit ratio is visitors reloading their own page, not sharing.

**Step 3 — confirm in logs**

```sql
-- Athena over standard logs: misses for the same URI within one minute
SELECT date_trunc('minute', from_iso8601_timestamp(concat(date,'T',time,'Z'))) AS m,
       cs_uri_stem, count(*) AS misses
FROM cloudfront_logs
WHERE x_edge_result_type = 'Miss' AND cs_uri_stem LIKE '/products/%'
GROUP BY 1, 2 ORDER BY misses DESC LIMIT 20;
```

- Many misses for the identical URI per minute from different clients; only cookies differ.
- Origin templates checked: no cookie-conditional rendering on listing pages.

**Step 4 — fix**

| Change | Why |
|---|---|
| Cache policy `CookieBehavior: none` | Page does not vary by cookie |
| Origin request policy forwarding `ab` cookie only | Origin still logs the A/B bucket |
| A/B variants done client-side or via a CloudFront Function setting a header with 4 values, keyed | Keeps variation bounded |

**Step 5 — expected result**

```
hit ratio ≈ 1 − (distinct keys × refreshes per TTL) / requests
          ≈ 1 − (2,000 listing URLs × 4 variants × 24 refreshes/day) / 4,000,000 requests/day
          ≈ 1 − 192,000 / 4,000,000 ≈ 95 %
```

- Observed recovery to 85–90 %+ within one TTL cycle; origin request rate drops ~8×.

---

## Failure Modes and Debugging

### First look: response headers

```bash
curl -sI https://www.example.com/products/123 | egrep -i 'x-cache|x-amz-cf-pop|x-amz-cf-id|age|via|cache-control'
# x-cache: Hit from cloudfront
# x-amz-cf-pop: SIN2-P3
# x-amz-cf-id: 3Xc...==          <- quote this to AWS Support
# age: 412                       <- seconds since cached at this tier
```

| `x-edge-result-type` / `X-Cache` | Meaning |
|---|---|
| `Hit` | Served from edge cache |
| `RefreshHit` | Expired, revalidated with 304 |
| `Miss` | Fetched from REC/Shield/origin |
| `LimitExceeded` | Distribution quota exceeded |
| `CapacityExceeded` | 503 due to POP capacity |
| `Error` | Origin or CloudFront error |
| `Redirect` | HTTP → HTTPS redirect |

### Symptom table

| Symptom | Likely cause | Check / fix |
|---|---|---|
| 502 `SSL certificate does not match` | Origin cert vs origin domain mismatch | Align origin domain name, cert SANs |
| 502 intermittent on keep-alive reuse | Origin idle timeout ≤ CloudFront keep-alive | Raise origin idle timeout above 5 s / configured value |
| 504 after ~30 s | Origin slow; `OriginReadTimeout` 30 s | Profile origin; raise timeout only for long endpoints |
| 504 after ~30 s on connect | Origin unreachable (SG, NACL) | Prefix list in SG; VPC origin |
| 403 from S3 origin | Bucket policy, OAC `SourceArn`, KMS key policy | CloudTrail on the bucket; key policy |
| 403 `The request could not be satisfied` | WAF block, geo restriction, invalid signature | WAF logs, `x-edge-detailed-result-type` |
| Users see others' data | Personalised response cached (MinTTL > 0, missing cookie in key) | MinTTL 0, `private`, cache key review |
| Old content after deploy | Long TTL on mutable path; browser cache | Hashed filenames; `no-cache` on HTML |
| Low hit ratio | High-cardinality key | Worked example above |
| API loses auth header | `CachingDisabled` without origin request policy | Attach `AllViewerExceptHostHeader` |

### Logs and metrics

| Source | Latency | Use |
|---|---|---|
| Standard logs (S3; v2 to CloudWatch Logs / Firehose since 2024) | Minutes | Athena analysis, billing reconciliation |
| Real-time logs (Kinesis Data Streams) | Seconds | Live hit-ratio and error dashboards |
| CloudWatch metrics (`us-east-1`, `Region=Global`) | 1 min | `Requests`, `4xxErrorRate`, `5xxErrorRate`, `BytesDownloaded` |
| Additional metrics (paid) | 1 min | `CacheHitRate`, `OriginLatency`, per-status error rates |

**Gotcha:** CloudFront metrics live in **us-east-1** only. Dashboards and alarms built in the origin's
region show nothing — a common "metrics are missing" confusion.

---

## Operational Reference

### Numbers worth memorising

| Item | Value |
|---|---|
| Free invalidation paths | 1,000/month |
| Default origin read timeout | 30 s (max 60, 180 via quota) |
| Default connection timeout × attempts | 10 s × 3 |
| Origin keep-alive default | 5 s (max 60) |
| Error caching min TTL default | 10 s |
| Origin group members | 2 |
| Cache behaviors per distribution | 25 default quota |
| Compression size range | 1,000 B – 10,000,000 B |
| CloudFront Functions package / memory | 10 KB / 2 MB |
| Lambda@Edge timeout viewer / origin | 5 s / 30 s |
| ACM cert region | us-east-1 |
| Route 53 alias hosted zone ID | `Z2FDTNDATAQYW2` |

### Cache-Control recipes

| Content | Header |
|---|---|
| Hashed static assets | `public, max-age=31536000, immutable` |
| HTML shell | `no-cache` or `max-age=60, stale-while-revalidate=30` |
| Public API list endpoint | `public, s-maxage=30, max-age=0, stale-if-error=300` |
| Personalised | `private, no-store` with MinTTL 0 |
| Error pages | Custom error response TTL 5–10 s |

---

## Interview and Review Questions

1. **Why does CloudFront help a fully uncacheable API?** — TLS termination near the viewer,
   pooled keep-alive connections over the AWS backbone, WAF/shield at the edge.
2. **Cache policy vs origin request policy?** — Cache policy defines the key and TTLs; origin request
   policy forwards extra values to origin without fragmenting the cache.
3. **Origin sends `Cache-Control: no-store` and MinTTL is 60. What happens?** — CloudFront caches for
   60 s; MinTTL overrides no-store/no-cache/private.
4. **How does origin-group failover differ from DNS failover?** — Per-request, no health state, only
   GET/HEAD/OPTIONS; every request pays the primary's failure latency.
5. **What causes intermittent 502s that vanish on retry?** — Keep-alive race: origin closes idle
   connections at or before CloudFront's keep-alive timeout.
6. **Why would hit ratio drop after enabling A/B testing?** — A new cookie or header in the cache key
   multiplies entries; key on a bounded normalised value instead.
7. **OAC vs OAI?** — OAC uses SigV4, supports SSE-KMS and all regions; OAI is legacy.
8. **Where must the CloudFront certificate live?** — ACM in us-east-1.
9. **Why prefer hashed filenames to invalidations?** — No propagation race, no cost, reaches browser
   caches, instant rollback.
10. **CloudFront Functions vs Lambda@Edge for JWT validation?** — Functions if validation is local
    (key in KeyValueStore); Lambda@Edge if it must call an IdP.
11. **When does Origin Shield cost more than it saves?** — High-volume, low-hit-ratio traffic where
    the per-request shield charge outweighs origin load reduction.
12. **Where are Lambda@Edge logs?** — CloudWatch Logs in the region that executed the function, log
    group prefixed `us-east-1.`.
