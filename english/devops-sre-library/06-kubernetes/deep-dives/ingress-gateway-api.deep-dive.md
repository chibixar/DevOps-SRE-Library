# Deep Dive: Ingress and the Gateway API

> **Scope:** north-south L7 traffic entry into a cluster, why Ingress structurally failed, and
> how Gateway API's role-oriented model replaces it. For east-west mesh traffic and the GAMMA
> convergence see `19-service-mesh`. For kube-proxy/Service dataplane mechanics see
> `kubernetes-networking-cni-kubeproxy.deep-dive.md`.

---

## What Ingress Actually Is

`networking.k8s.io/v1 Ingress` is a **deliberately minimal** API: hostnames, paths, backend
Services, TLS secrets. That is the entire expressive surface.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
spec:
  ingressClassName: nginx
  tls:
    - hosts: [shop.example.com]
      secretName: shop-tls
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix          # Exact | Prefix | ImplementationSpecific
            backend:
              service:
                name: api
                port: { number: 8080 }
```

| `pathType` | Semantics |
|---|---|
| `Exact` | Case-sensitive exact match of the full path |
| `Prefix` | Match on `/`-separated **path elements**: `/api` matches `/api/v1` but **not** `/apifoo` |
| `ImplementationSpecific` | Whatever the controller decides — regex in nginx, something else elsewhere |

> **Key insight:** Ingress has **no field** for: header matching, query-param matching, method
> matching, weighted traffic splitting, request/response header manipulation, redirects,
> rewrites, timeouts, retries, mirroring, or cross-namespace backends. Everything a real
> production edge needs is absent from the spec.

---

## The Annotation Explosion

Because the spec covers ~5% of real requirements, every controller invented its own annotation
vocabulary. The result is an API that is *syntactically* portable and *semantically* not.

```yaml
metadata:
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
    nginx.ingress.kubernetes.io/auth-url: "http://authn.security.svc.cluster.local/validate"
    nginx.ingress.kubernetes.io/auth-signin: "https://sso.example.com/start?rd=$escaped_request_uri"
    nginx.ingress.kubernetes.io/auth-response-headers: "X-Auth-User,X-Auth-Groups"
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      more_set_headers "X-Frame-Options: DENY";
```

The same four capabilities across four controllers:

| Capability | nginx-ingress | Traefik | HAProxy Ingress | AWS ALB Controller |
|---|---|---|---|---|
| Path rewrite | `nginx.ingress.kubernetes.io/rewrite-target` | `traefik.ingress.kubernetes.io/router.middlewares` → a `Middleware` CR | `haproxy.org/path-rewrite` | `alb.ingress.kubernetes.io/actions.<name>` JSON blob |
| Canary / weights | `canary` + `canary-weight` | `TraefikService` weighted CR | `haproxy.org/backend-config-snippet` | `actions.<name>` with `forward.targetGroups[].weight` |
| Timeout | `proxy-read-timeout` | `router.middlewares` | `haproxy.org/timeout-server` | `target-group-attributes` |
| External auth | `auth-url` | `ForwardAuth` Middleware CR | `haproxy.org/auth-url` | `auth-type: oidc` + Cognito/OIDC fields |

**The four structural failures:**

1. **Portability is theatre.** A production Ingress is 20% spec and 80% vendor annotations.
   Migrating controllers means rewriting the 80%.
2. **No schema, no validation.** Annotations are `map[string]string`. A typo
   (`canary-weigth: "10"`) is silently accepted by the API server and silently ignored by the
   controller. There is no `kubectl explain`, no dry-run rejection, no IDE completion.
3. **Snippet annotations are an RCE-adjacent privilege boundary violation.**
   `configuration-snippet` injects raw nginx config into a process serving *every* tenant.
   CVE-2021-25742 and CVE-2023-5044 are exactly this; `--enable-annotation-validation` and
   `allow-snippet-annotations: false` exist because the model was broken.
4. **One object, two personas.** TLS certificates, listener ports, load-balancer config
   (infrastructure concerns) live in the same object as paths and backends (application
   concerns). There is no way to let a dev team edit routes without also letting them edit TLS
   and LB settings.

**Gotcha:** Ingress has been **frozen** since `networking.k8s.io/v1` in 1.19. It is not
deprecated and will not be removed, but it will never gain a field again. Every future L7
capability lands in Gateway API only. Planning a greenfield edge around Ingress in 2026 is
choosing a dead-end API deliberately.

---

## Gateway API: the Role-Oriented Model

Gateway API (`gateway.networking.k8s.io`) splits the single Ingress object along the **lines of
organisational responsibility**, not along technical lines.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ INFRASTRUCTURE PROVIDER   (cloud vendor / platform vendor)               │
│                                                                          │
│   GatewayClass  "eg-internal"   controllerName: gateway.envoyproxy.io/…  │
│     ▲ cluster-scoped. "this is a kind of load balancer you may request"  │
└─────┼────────────────────────────────────────────────────────────────────┘
      │ gatewayClassName
┌─────┼────────────────────────────────────────────────────────────────────┐
│ CLUSTER OPERATOR   (platform / SRE team)                                 │
│                                                                          │
│   Gateway  "shared-edge"  ns: infra                                      │
│     listeners:  :443 HTTPS  *.example.com  certificateRefs: wildcard-tls │
│     allowedRoutes: namespaces: selector: {shared-gateway: "true"}        │
│     ▲ owns: ports, TLS, LB address, WHICH namespaces may attach          │
└─────┼────────────────────────────────────────────────────────────────────┘
      │ parentRefs
┌─────┼────────────────────────────────────────────────────────────────────┐
│ APPLICATION DEVELOPER   (product team, in their own namespace)           │
│                                                                          │
│   HTTPRoute "shop"  ns: shop   hostnames: [shop.example.com]             │
│     rules: matches / filters / backendRefs + weights                     │
│     ▲ owns: paths, headers, canary weights, rewrites, timeouts           │
│     ▲ CANNOT touch: TLS, ports, the LB itself, other namespaces          │
└──────────────────────────────────────────────────────────────────────────┘
```

| Resource | Scope | Owner | Analogy |
|---|---|---|---|
| `GatewayClass` | Cluster | Infra provider / vendor | `StorageClass` |
| `Gateway` | Namespaced | Cluster operator | The load balancer + its listeners |
| `HTTPRoute` / `GRPCRoute` / `TLSRoute` / `TCPRoute` / `UDPRoute` | Namespaced | App developer | The routing rules |
| `ReferenceGrant` | Namespaced | Owner of the *target* namespace | Explicit cross-namespace consent |
| `BackendTLSPolicy` | Namespaced | Either | Gateway→backend TLS (upstream) |

### Version and conformance status (as of the v1.7 releases)

| API | Channel | Version |
|---|---|---|
| `GatewayClass`, `Gateway`, `HTTPRoute` | **Standard** | `v1` (GA since Gateway API v1.0, Oct 2023) |
| `GRPCRoute` | **Standard** | `v1` (GA in v1.1) |
| `ReferenceGrant` | Standard | `v1` (since v1.5) |
| `TLSRoute` (v1.5), `TCPRoute` / `UDPRoute` (v1.6) | **Standard** | `v1` |
| `BackendTLSPolicy` | **Standard** (since v1.4) | `v1` |

> **Key insight:** Gateway API ships as **CRDs installed separately**, not as part of
> Kubernetes. The "Standard" vs "Experimental" channel distinction is a release-channel choice
> you make at install time — installing the experimental channel into a production cluster
> brings in alpha CRDs whose schemas may change incompatibly.

```bash
kubectl apply --server-side -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.1/standard-install.yaml
kubectl get crd | grep gateway.networking
```

---

## Ingress vs Gateway API

| Dimension | Ingress | Gateway API |
|---|---|---|
| Personas | One object, one persona | Three resources, three personas |
| Header/method/query matching | Annotation only | **First-class** `matches` |
| Traffic splitting by weight | Annotation only | **First-class** `backendRefs[].weight` |
| Request/response header mutation | Annotation / snippet | **First-class** `filters` |
| Redirect / rewrite | Annotation | **First-class** `RequestRedirect` / `URLRewrite` filters |
| Request mirroring | Rarely available | **First-class** `RequestMirror` filter |
| Timeouts | Annotation | **First-class** `rules[].timeouts` (v1.0+) |
| Retries | Annotation | `rules[].retry` (Standard since v1.7) |
| Cross-namespace backend | Impossible | `backendRefs` + `ReferenceGrant` |
| Multiple protocols | HTTP(S) only | HTTP, HTTPS, gRPC, TLS passthrough, TCP, UDP |
| Attaching many route objects to one LB | Each Ingress may spawn its own LB | **Many HTTPRoutes → one Gateway**, by design |
| Status / observability | Thin `status.loadBalancer` | Rich per-listener, per-parentRef `conditions` |
| Extensibility | Free-text annotations | Typed `policy attachment` + `ExtensionRef` filters |
| Portability | Nominal | Enforced by a **conformance test suite** with published reports |

**Gotcha:** Gateway API is *not* a superset of every nginx annotation. Rate limiting, WAF rules,
mTLS client-cert validation, and auth are **not** in the Standard channel and still require
implementation-specific policy CRDs. The win is that they are now *typed CRDs with schemas*
rather than free-text strings.

---

## Route Matching and Precedence

An `HTTPRoute` rule matches when **all** conditions in one `matches[]` entry are satisfied;
multiple `matches[]` entries are **OR**-ed.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: shop
  namespace: shop
spec:
  parentRefs:
    - name: shared-edge
      namespace: infra
      sectionName: https          # attach to a SPECIFIC listener on the Gateway
  hostnames: ["shop.example.com"]
  rules:
    - matches:
        - path: { type: PathPrefix, value: /api/v2 }
          method: POST
          headers:
            - { name: X-Canary, value: "true" }        # Exact by default
          queryParams:
            - { name: debug, value: "1" }
      backendRefs:
        - { name: api-v2, port: 8080 }
```

### Precedence — the spec-mandated ordering

Implementations must evaluate in this exact order. The **first** criterion that distinguishes
two rules wins.

1. **Hostname specificity** - exact (`shop.example.com`) beats wildcard (`*.example.com`).
2. **`Exact` path** beats `PathPrefix`.
3. **Longest `PathPrefix` value.**
4. **Method match present** beats absent.
5. **Most header matches.**
6. **Most query-param matches.**
7. **Tie-break across objects:** oldest `metadata.creationTimestamp`, then lexicographic
   `namespace/name`.

| Rule A | Rule B | Winner | Why |
|---|---|---|---|
| `/api` prefix | `/api/v2` prefix | **B** | Longer path |
| `/api/v2` prefix, 0 headers | `/api` prefix, 2 headers | **A** | Path length is evaluated before header count |
| `/api` + header `X-A` | `/api` + headers `X-A`,`X-B` | **B** | More header matches |
| `*.example.com` + `/api/v2/orders` | `shop.example.com` + `/` | **B** | Hostname specificity outranks path length |

> **Key insight:** Precedence is **deterministic and specified**, which is the real improvement
> over Ingress. nginx-ingress resolved overlapping Ingress rules by concatenating server blocks
> in an order that depended on object creation time and merge behaviour — producing the classic
> "adding an unrelated Ingress broke routing for another team" incident. Gateway API makes
> conflicts resolvable on paper.

**Gotcha:** Rule 7 (oldest object wins) means a **deleted and recreated** HTTPRoute loses a
conflict it previously won. Two teams with genuinely overlapping hostname+path should be caught
at admission, not resolved by timestamp — `HTTPRoute.status.parents[].conditions` has no
standard route-conflict reason, so do not rely on status to reveal the overlap.

---

## Traffic Splitting, Natively

```yaml
  rules:
    - matches:
        - path: { type: PathPrefix, value: / }
      backendRefs:
        - name: shop-stable
          port: 8080
          weight: 90
        - name: shop-canary
          port: 8080
          weight: 10
```

**Semantics:**

- Weights are **relative, not percentages**. `90/10` and `9/1` are identical. `3/1/1` means
  60/20/20.
- Default `weight` is `1` if omitted.
- `weight: 0` means "never route here" — but the backend stays referenced, so it keeps its
  resolution status. Useful for a pre-warmed canary at zero traffic.
- If **all** weights are 0, nothing is forwarded; the error status is implementation-dependent.
- Splitting is **per-request**, not sticky. Session affinity requires a `SessionPersistence`
  spec (experimental) or an implementation policy.

**Header-based canary** — the pattern annotations made painful:

```yaml
  rules:
    # Rule 1: explicit opt-in beats the weighted default (more header matches wins)
    - matches:
        - path: { type: PathPrefix, value: / }
          headers:
            - { name: X-Canary, value: "always" }
      backendRefs:
        - { name: shop-canary, port: 8080 }
    # Rule 2: everyone else, 95/5
    - matches:
        - path: { type: PathPrefix, value: / }
      backendRefs:
        - { name: shop-stable, port: 8080, weight: 95 }
        - { name: shop-canary, port: 8080, weight: 5 }
```

**Gotcha:** nginx-ingress's `canary` annotation worked by creating a **second Ingress object**
that shadowed the first. Gateway API expresses this in **one** object with two rules. Teams
migrating often create two HTTPRoutes out of habit and then hit rule-7 timestamp tie-breaking
instead of the intended precedence — put both rules in one route.

---

## Filters

Filters are typed, ordered transformations applied before the request reaches `backendRefs`.

| `type` | Does | Channel |
|---|---|---|
| `RequestHeaderModifier` | set / add / remove request headers | Standard |
| `ResponseHeaderModifier` | set / add / remove response headers | Standard |
| `RequestRedirect` | 301/302/307/308 with scheme/host/port/path override | Standard |
| `URLRewrite` | rewrite hostname and/or path before forwarding | Standard |
| `RequestMirror` | duplicate the request to a second backend, responses discarded | Standard |
| `ExtensionRef` | reference an implementation-specific CRD (auth, rate limit, WAF) | Standard (the escape hatch) |

```yaml
      filters:
        - type: URLRewrite
          urlRewrite:
            path:
              type: ReplacePrefixMatch     # or ReplaceFullPath
              replacePrefixMatch: /        # /api/v2/orders → /orders
        - type: RequestHeaderModifier
          requestHeaderModifier:
            set:
              - { name: X-Forwarded-Proto, value: https }
            add:
              - { name: X-Route-Version, value: v2 }
            remove: ["X-Internal-Debug"]
        - type: RequestMirror
          requestMirror:
            backendRef: { name: shop-shadow, port: 8080 }
```

> **Key insight:** `ReplacePrefixMatch` replaces **exactly the prefix the rule matched**. With
> `path: {type: PathPrefix, value: /api/v2}` and `replacePrefixMatch: /`, the request
> `/api/v2/orders/7` is forwarded as `/orders/7`. This is the typed replacement for nginx's
> `rewrite-target: /$2` + `use-regex: true` + capture-group dance — no regex, no `$2`, no
> ordering surprises.

**Gotcha:** `RequestMirror` discards the mirrored response **and does not wait for it**, but it
*does* consume connection-pool capacity to the mirror backend. A shadow backend that stops
responding can exhaust the gateway's upstream connections and degrade the real path. Mirror
targets need the same capacity planning and circuit breaking as production backends.

---

## Cross-Namespace Routing and `ReferenceGrant`

Two distinct cross-namespace directions exist, and both require explicit consent **from the
side being referenced**:

```
 (1) Route → Gateway       HTTPRoute in `shop` attaches to Gateway in `infra`
       consent given by:   Gateway.spec.listeners[].allowedRoutes

 (2) Route → Backend       HTTPRoute in `shop` sends traffic to a Service in `payments`
       consent given by:   ReferenceGrant in the `payments` namespace
```

```yaml
# (1) The Gateway owner decides which namespaces may attach routes
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
      allowedRoutes:
        namespaces:
          from: Selector            # All | Same | Selector
          selector:
            matchLabels: { shared-gateway-access: "true" }
        kinds:
          - { group: gateway.networking.k8s.io, kind: HTTPRoute }
```

```yaml
# (2) The BACKEND's namespace owner grants permission to be targeted
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-shop-routes
  namespace: payments            # lives in the TARGET namespace — this is the whole point
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: shop            # who may reference
  to:
    - group: ""
      kind: Service
      name: payments-api         # omit `name` to allow all Services in this namespace
```

### Why this permission model exists

Without it, **any namespace could route traffic to any Service in any other namespace** simply
by naming it. That is a confused-deputy escalation:

- An attacker with write access to one low-trust namespace creates an HTTPRoute pointing at
  `payments/payments-api`, attaches it to the public Gateway, and exposes an internal-only
  service to the internet — without ever touching the `payments` namespace.
- NetworkPolicy does not help: the gateway's own pods are typically allowed to reach everything.

`ReferenceGrant` inverts the direction of trust: **the resource being referenced must opt in**.
The same object type gates `certificateRefs` to Secrets in other namespaces, for exactly the
same reason (otherwise any namespace could mount any TLS private key into a gateway listener).

**Gotcha:** A missing `ReferenceGrant` does **not** produce an error on `kubectl apply`. The
HTTPRoute is accepted; the failure appears only in status:

```bash
$ kubectl get httproute shop -n shop -o jsonpath='{.status.parents[0].conditions}' | jq -r '.[] | "\(.type)=\(.status) \(.reason): \(.message)"'
Accepted=True Accepted: Route is accepted
ResolvedRefs=False RefNotPermitted: Backend ref to Service payments/payments-api not permitted by any ReferenceGrant
```

Traffic to that rule returns **500**. Always check `ResolvedRefs`, not just `Accepted`.

---

## Reading Status — the Debugging Surface Ingress Never Had

```bash
$ kubectl get gateway shared-edge -n infra -o jsonpath='{.status}' | jq
{
  "addresses": [{ "type": "IPAddress", "value": "34.90.12.7" }],
  "conditions": [
    { "type": "Accepted",    "status": "True", "reason": "Accepted" },
    { "type": "Programmed",  "status": "True", "reason": "Programmed" }
  ],
  "listeners": [
    { "name": "https",
      "attachedRoutes": 14,
      "supportedKinds": [{ "group": "gateway.networking.k8s.io", "kind": "HTTPRoute" }],
      "conditions": [
        { "type": "Accepted",     "status": "True" },
        { "type": "Programmed",   "status": "True" },
        { "type": "ResolvedRefs", "status": "True" } ] }
  ]
}
```

| Condition | On | `True` means |
|---|---|---|
| `Accepted` | Gateway, Listener, Route | The config is syntactically valid and this controller claims it |
| `Programmed` | Gateway, Listener | The **dataplane is actually configured** and serving |
| `ResolvedRefs` | Listener, Route | All referenced Secrets/Services/Grants resolved |
| `Conflicted` | Listener | Another listener claims an overlapping hostname/port |

**`attachedRoutes: 14`** is the single most useful number: if your new route doesn't appear
there, the `allowedRoutes` selector or `parentRefs` is wrong, and no amount of curl-ing will
tell you that.

**Gotcha:** `Accepted=True, Programmed=False` is the state during LB provisioning and also the
permanent state when the cloud LB cannot be created (quota exhausted, no free subnet IPs, bad
annotations on the Gateway). Teams see `Accepted=True` and assume success. Only `Programmed`
means traffic will flow.

---

## Implementations Compared

| Implementation | Dataplane | Ingress | Gateway API | Distinguishing property |
|---|---|---|---|---|
| **ingress-nginx** | nginx + Lua | **Retired** March 2026, no further fixes; large installed base | **No** - never implemented; the planned successor InGate was retired too | Config reload on change; `configuration-snippet` risk; huge annotation surface |
| **Envoy Gateway** | Envoy | No | **Yes**, reference-grade conformance | Built by the Envoy community; xDS-based hot config, no reload |
| **Istio ingress gateway** | Envoy | Yes | **Yes**, full | Same control plane as the mesh; GAMMA for east-west (`19-service-mesh`) |
| **Cilium Gateway** | eBPF + Envoy | Yes | **Yes** | Integrates with Cilium NetworkPolicy/identity; no extra proxy hop for L3/4 |
| **Traefik** | Traefik | Yes | **Yes** | CRD-first design predating Gateway API (`IngressRoute`, `Middleware`) |
| **HAProxy Ingress / Kubernetes Ingress Controller** | HAProxy | Yes | Partial | Best raw L4/L7 throughput per core; seamless reloads |
| **AWS Load Balancer Controller** | ALB/NLB (off-cluster) | Yes | **Yes**, natively (L4 from v2.13, `HTTPRoute`/`GRPCRoute` from v2.14); VPC Lattice uses the separate **AWS Gateway API Controller** | Traffic never enters a cluster-hosted proxy; LB cost per Ingress unless `group.name` is used |
| **GKE Gateway controller** | Google Cloud LB | Yes | **Yes**, incl. multi-cluster `Gateway` | Global anycast LB; `gke-l7-global-external-managed` classes |
| **Contour** | Envoy | Yes | Yes | `HTTPProxy` CRD predecessor; strong delegation model |

**The hosted-vs-in-cluster split is the first decision:**

| | In-cluster proxy (nginx, Envoy Gateway, Traefik) | Cloud LB controller (ALB, GCLB) |
|---|---|---|
| Extra hop | Yes — LB → proxy pod → backend pod | No — LB → backend pod (IP-target mode) |
| Config change latency | Seconds (reload or xDS) | Tens of seconds to minutes (cloud API) |
| Cost model | One cloud LB (often an NLB) + proxy pod compute | Per-LB + per-LCU, scales with rule count |
| Rich L7 features | Full (anything the proxy supports) | Limited to what the cloud LB implements |
| Failure domain | Your pods — you own capacity and OOMs | Cloud-managed |
| WAF / DDoS | Bring your own | Native (AWS WAF, Cloud Armor) |

**Gotcha:** Each AWS `Ingress` creates its **own ALB** unless they share
`alb.ingress.kubernetes.io/group.name`. A 60-team cluster with one Ingress each silently
provisions 60 ALBs at ~$16/month base plus LCU — before any traffic. Gateway API structurally
fixes this: many HTTPRoutes attach to **one** Gateway. See
`kubernetes-cost-and-capacity-optimization.deep-dive.md` for orphaned-LB detection.

---

## TLS and cert-manager

```yaml
# Gateway listener referencing a Secret that cert-manager populates
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod   # cert-manager watches Gateways
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate                 # Terminate | Passthrough
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
```

| `tls.mode` | Behaviour | Route kinds usable |
|---|---|---|
| `Terminate` | Gateway decrypts; sees HTTP | `HTTPRoute`, `GRPCRoute` |
| `Passthrough` | Gateway routes on SNI only, never decrypts | `TLSRoute` only |

- **cert-manager** supports Gateway API via the `--enable-gateway-api` flag; it watches
  `Gateway` listeners and writes the Secret named in `certificateRefs`.
- **Backend (upstream) TLS** is a separate concern: `BackendTLSPolicy` attaches to a Service and
  tells the gateway to re-encrypt to the pod with a specified CA and SNI.
- A wildcard listener (`*.example.com`) plus per-team HTTPRoutes with specific hostnames is the
  standard shape — one cert, many teams, no team touching the private key.

**Gotcha:** `certificateRefs` pointing at a Secret in a *different* namespace from the Gateway
requires a `ReferenceGrant` in the Secret's namespace. Without it the listener shows
`ResolvedRefs=False, Reason=RefNotPermitted` and cannot serve the intended
certificate — clients see a TLS failure rather than an obvious configuration error.

---

## Relationship to Service Mesh and GAMMA

- **Gateway API** originally addressed only **north-south** (ingress) traffic.
- **GAMMA** (Gateway API for Mesh Management and Administration) extends the *same* HTTPRoute
  object to **east-west** service-to-service traffic.
- The mechanism: instead of `parentRefs` pointing at a `Gateway`, they point at a **Service**.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: payments-canary
  namespace: payments
spec:
  parentRefs:
    - group: ""
      kind: Service          # ← GAMMA: the parent is a Service, not a Gateway
      name: payments-api
      port: 8080
  rules:
    - backendRefs:
        - { name: payments-api-v1, port: 8080, weight: 95 }
        - { name: payments-api-v2, port: 8080, weight: 5 }
```

> **Key insight:** GAMMA means one API for both directions. A team's canary configuration is
> written identically whether the caller is the internet (via a Gateway) or another in-cluster
> service (via the mesh) — which is exactly what Istio's `VirtualService` and Linkerd's
> `ServiceProfile` each solved incompatibly. See `19-service-mesh` for the mesh dataplane.

**Gotcha:** GAMMA requires a mesh (Istio ambient/sidecar, Linkerd) — a plain ingress controller
will not implement Service-parented routes. Applying a GAMMA route to a mesh-less cluster
gets no `status` at all, because no controller claims a Service parent, and silently does nothing.

---

## Worked Example: Migrating a Real nginx Ingress to Gateway API

**Starting point.** The `shop` team's production Ingress — rewrite, canary, external auth,
body-size limit, and a security-header snippet.

### Before

```yaml
# ------- Ingress 1: main traffic, rewrite + auth + limits -------
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  namespace: shop
  annotations:
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/proxy-body-size: 25m
    nginx.ingress.kubernetes.io/proxy-read-timeout: "90"
    nginx.ingress.kubernetes.io/auth-url: "http://authn.security.svc.cluster.local:4180/oauth2/auth"
    nginx.ingress.kubernetes.io/auth-signin: "https://sso.example.com/oauth2/start?rd=$escaped_request_uri"
    nginx.ingress.kubernetes.io/auth-response-headers: "X-Auth-Request-User,X-Auth-Request-Email"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      more_set_headers "X-Frame-Options: DENY";
      more_set_headers "X-Content-Type-Options: nosniff";
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  ingressClassName: nginx
  tls:
    - hosts: [shop.example.com]
      secretName: shop-tls
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service: { name: shop-api, port: { number: 8080 } }
---
# ------- Ingress 2: the canary shadow object -------
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop-canary
  namespace: shop
  annotations:
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
    nginx.ingress.kubernetes.io/canary-by-header: "X-Canary"
    nginx.ingress.kubernetes.io/canary-by-header-value: "always"
spec:
  ingressClassName: nginx
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service: { name: shop-api-canary, port: { number: 8080 } }
```

**Problems with the "before", stated plainly:**

- 13 annotations, zero schema validation, two objects for one logical route.
- `configuration-snippet` injects raw nginx config — a privilege the platform team cannot
  safely delegate.
- TLS secret, cert-manager issuer, and routing all in one object the app team owns.
- The regex `/api(/|$)(.*)` + `$2` capture is the only way to express "strip `/api`".

### Mapping table — what becomes what

| Before (annotation / field) | After | Kind of mapping |
|---|---|---|
| `spec.rules[].host` | `HTTPRoute.spec.hostnames` | 1:1 |
| `path: /api(/\|$)(.*)` + `use-regex` | `matches[].path: {type: PathPrefix, value: /api}` | **Simplified** — no regex needed |
| `rewrite-target: /$2` | `filters[].URLRewrite.path.replacePrefixMatch: /` | **First-class field** |
| `canary: true` + `canary-weight: 10` | `backendRefs[].weight: 90 / 10` | **First-class field** |
| `canary-by-header` + `-value` | A higher-precedence rule with `matches[].headers` | **First-class field** |
| `configuration-snippet` (security headers) | `filters[].ResponseHeaderModifier.set` | **First-class field**, snippet eliminated |
| `proxy-read-timeout: 90` | `rules[].timeouts.backendRequest: 90s` | **First-class field** (Gateway API v1.0+) |
| `spec.tls` + `cert-manager.io/cluster-issuer` | Moves to the **Gateway**, owned by platform | **Persona boundary change** |
| `proxy-body-size: 25m` | **No Standard field** | Implementation-specific (Envoy Gateway `BackendTrafficPolicy` `requestBuffer`) |
| `auth-url` / `auth-signin` / `auth-response-headers` | **No Standard field** | Implementation-specific (`SecurityPolicy` with OIDC, or `ExtensionRef`) |

### After — platform-owned Gateway (namespace `infra`)

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels: { shared-gateway-access: "true" }
    - name: http-redirect
      protocol: HTTP
      port: 80
      hostname: "*.example.com"
      allowedRoutes:
        namespaces: { from: Same }
```

```yaml
# Platform-owned, in `infra`: one route that redirects all :80 to :443
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: https-redirect, namespace: infra }
spec:
  parentRefs: [{ name: shared-edge, sectionName: http-redirect }]
  rules:
    - filters:
        - type: RequestRedirect
          requestRedirect: { scheme: https, statusCode: 301 }
```

### After — app-owned HTTPRoute (namespace `shop`)

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: shop-api
  namespace: shop
spec:
  parentRefs:
    - name: shared-edge
      namespace: infra
      sectionName: https
  hostnames: ["shop.example.com"]
  rules:
    # RULE 1 — explicit canary opt-in. Wins by having more header matches.
    - matches:
        - path: { type: PathPrefix, value: /api }
          headers:
            - { name: X-Canary, value: "always" }
      filters: &shopFilters
        - type: URLRewrite
          urlRewrite:
            path: { type: ReplacePrefixMatch, replacePrefixMatch: / }
        - type: ResponseHeaderModifier
          responseHeaderModifier:
            set:
              - { name: X-Frame-Options,        value: DENY }
              - { name: X-Content-Type-Options, value: nosniff }
      timeouts: { backendRequest: 90s, request: 95s }
      backendRefs:
        - { name: shop-api-canary, port: 8080 }

    # RULE 2 — weighted default split, 90/10
    - matches:
        - path: { type: PathPrefix, value: /api }
      filters: *shopFilters
      timeouts: { backendRequest: 90s, request: 95s }
      backendRefs:
        - { name: shop-api,        port: 8080, weight: 90 }
        - { name: shop-api-canary, port: 8080, weight: 10 }
```

```yaml
# The namespace label that satisfies the Gateway's allowedRoutes selector
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    shared-gateway-access: "true"
```

### What still needs an implementation-specific resource

```yaml
# Envoy Gateway: OIDC auth + body-size limit. These have NO Standard-channel equivalent.
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata: { name: shop-oidc, namespace: shop }
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: shop-api
  oidc:
    provider:
      issuer: "https://sso.example.com"
    clientID: "shop-api"
    clientSecret: { name: shop-oidc-secret }
    redirectURL: "https://shop.example.com/oauth2/callback"
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata: { name: shop-body-limit, namespace: shop }
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: shop-api
  requestBuffer:
    limit: 25Mi                  # replaces proxy-body-size; larger bodies get 413
```

### Cutover and verification

```bash
# 1. Install CRDs + controller, create the Gateway, verify it is PROGRAMMED before routing anything
kubectl apply -f gateway.yaml
kubectl wait --for=condition=Programmed gateway/shared-edge -n infra --timeout=5m
GWIP=$(kubectl get gateway shared-edge -n infra -o jsonpath='{.status.addresses[0].value}')

# 2. Apply the route and confirm it actually attached
kubectl apply -f httproute.yaml
kubectl get httproute shop-api -n shop \
  -o jsonpath='{range .status.parents[*]}{.controllerName}{" Accepted="}{.conditions[?(@.type=="Accepted")].status}{" ResolvedRefs="}{.conditions[?(@.type=="ResolvedRefs")].status}{"\n"}{end}'
# gateway.envoyproxy.io/gatewayclass-controller Accepted=True ResolvedRefs=True

kubectl get gateway shared-edge -n infra -o jsonpath='{.status.listeners[?(@.name=="https")].attachedRoutes}'
# 1        ← the shop route (the redirect route attaches to http-redirect only)

# 3. Verify behaviour against the Gateway IP BEFORE touching DNS (Host header override)
curl -sS --resolve shop.example.com:443:$GWIP https://shop.example.com/api/orders/7 -D- -o/dev/null
# HTTP/2 200
# x-frame-options: DENY              ← ResponseHeaderModifier working
# x-content-type-options: nosniff

# Backend receives the rewritten path:
kubectl logs -n shop deploy/shop-api --tail=1
# 10.4.3.19 - "GET /orders/7 HTTP/1.1" 200     ← /api stripped by URLRewrite

# 4. Canary header opt-in hits canary 100% of the time
for i in $(seq 5); do
  curl -sS --resolve shop.example.com:443:$GWIP -H 'X-Canary: always' \
    https://shop.example.com/api/version
done
# v2 v2 v2 v2 v2

# 5. Default traffic honours the 90/10 weight
for i in $(seq 200); do
  curl -sS --resolve shop.example.com:443:$GWIP https://shop.example.com/api/version
done | sort | uniq -c
#  181 v1
#   19 v2        ← ~10%, within binomial noise for n=200

# 6. Only now, shift DNS. Keep the old Ingress in place as rollback for one TTL cycle.
```

### Outcome

| | Before | After |
|---|---|---|
| Objects owned by the app team | 2 Ingresses, incl. TLS + cert issuer | 1 HTTPRoute, no TLS material |
| Vendor annotations | 13 | 0 on the route; 2 typed CRDs for auth + body size |
| Raw config injection | `configuration-snippet` (nginx config, any tenant) | none |
| Routing precedence | Implicit, nginx merge order | Specified, deterministic |
| Load balancers | 1 per ingress-nginx install (shared) | 1 Gateway, shared by all teams |
| Portability | nginx only | Any conformant implementation |

> **Key insight:** The migration's real value is not the YAML — it is that **TLS and listener
> configuration left the app team's object**. The app team can no longer accidentally change a
> certificate, open a port, or inject nginx config, and the platform team can no longer be the
> bottleneck for a path change. That is a *permissions* outcome achieved through *API shape*,
> which is what the role-oriented design is for.

**Gotcha:** Run both the Ingress and the Gateway side by side during cutover, pointed at the
same backends, and switch via DNS — not by deleting the Ingress. Gateway API controllers and
ingress-nginx are separate dataplanes with separate IPs, so rollback is a DNS change (seconds)
rather than a re-apply (minutes, plus LB reprovisioning). Keep the old Ingress for at least one
full DNS TTL plus the longest client-side cache you know about.
