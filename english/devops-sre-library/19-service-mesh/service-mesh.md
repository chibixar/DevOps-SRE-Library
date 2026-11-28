# Service Mesh

## Table of Contents
- [What a Service Mesh Actually Solves](#what-a-service-mesh-actually-solves)
- [Data Plane vs Control Plane](#data-plane-vs-control-plane)
- [Sidecar vs Ambient (Sidecar-less) Architecture](#sidecar-vs-ambient-sidecar-less-architecture)
- [mTLS and Zero-Trust Service-to-Service Security](#mtls-and-zero-trust-service-to-service-security)
- [Traffic Management](#traffic-management)
- [Observability via the Mesh](#observability-via-the-mesh)
- [Istio vs Linkerd vs Consul Connect](#istio-vs-linkerd-vs-consul-connect)
- [Mesh Overhead & When NOT to Use One](#mesh-overhead--when-not-to-use-one)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## What a Service Mesh Actually Solves

A service mesh extracts cross-cutting network concerns — mTLS, retries, timeouts, circuit breaking, load balancing, traffic shifting, and request-level observability — out of application code and into a dedicated infrastructure layer, uniformly applied across every service without each team re-implementing the same logic in every language/framework they use.

**Before a mesh**, these concerns are typically solved one of two ways:

- **Inconsistently** — every service team hand-rolls its own retry/timeout logic, with varying quality.
- **Via a shared client library** — consistent, but requires every service to adopt and upgrade the library, which doesn't work well in polyglot environments: a Python service and a Go service can't share a Java client library.

**A mesh solves this at the network layer instead.** Every service gets the same behavior regardless of what language it's written in, because the logic lives in a proxy sitting next to (or increasingly, not directly next to — see Ambient below) every workload, not inside the application process.

> **Key insight:** the mesh's value proposition is *uniformity across a polyglot fleet*, not the individual features — each feature exists in libraries already.

**Gotcha:** a service mesh is an answer to a *specific* set of problems — uniform mTLS, uniform traffic policy, uniform golden-signal telemetry across a polyglot fleet.

- Teams sometimes adopt one reflexively as "what a mature platform has" without actually needing cross-language consistency.
- A single-language, single-framework shop can often get equivalent retry/timeout/circuit-breaker behavior from a well-maintained shared library — with far less operational complexity than running a mesh.
- See the Mesh Overhead section before treating mesh adoption as a default.

---

## Data Plane vs Control Plane

| | Data plane | Control plane |
|---|---|---|
| What it is | The proxies actually sitting in the request path (Envoy, in most meshes) | The component(s) configuring and managing the proxies (istiod, linkerd's control plane) |
| Where it runs | Alongside (sidecar) or near every workload | Centrally, typically a small number of replicas cluster-wide |
| What happens on failure | Individual proxy crash affects only its own workload's traffic | Control plane outage doesn't immediately break existing traffic (proxies cache their last-known config) but blocks new config propagation (new routes, endpoint changes, cert rotation) until it recovers |
| Scaling concern | Scales with number of workloads (one proxy per pod) | Scales with cluster size/config churn rate, not directly with request volume |

**Gotcha:** a control plane outage is *not* an immediate data-plane outage — this is a frequently-tested distinction.

- **What keeps working** — Envoy proxies continue operating on their last-received configuration (routes, clusters, certificates) even if istiod/the control plane is completely down.
- **What degrades** — endpoint lists freeze at once, so any pod churn (deploys, autoscaling, node failures) can hurt within minutes; a new service won't get routable, and a cert nearing expiry won't get rotated.

> **Key insight:** the risk is *progressive staleness*, not an instantaneous traffic-stopping event.

---

## Sidecar vs Ambient (Sidecar-less) Architecture

```
Sidecar model: a dedicated proxy container injected into EVERY workload pod
Pod: [App container] <-> [Envoy sidecar] <-> network <-> [Envoy sidecar] <-> [App container]

Ambient model: proxy capability moved out of per-pod sidecars into shared per-node/per-namespace components
Node: [ztunnel (L4, mTLS + routing)] handles traffic for ALL pods on the node
Optional: [waypoint proxy] (L7 policy, per namespace, service or pod) for traffic needing HTTP-level features
```

| | Sidecar | Ambient |
|---|---|---|
| Resource overhead | One full proxy per pod — multiplies with replica count | Shared node-level component (ztunnel) handles L4 for all pods on that node; L7 waypoint only where actually needed |
| Blast radius of proxy upgrade | Rolling restart of every workload pod (sidecar injection requires pod restart) | Node-level/waypoint component upgraded independently of application pods — no app pod restart needed |
| Feature completeness | Full L7 feature set available uniformly everywhere | Full L4 (mTLS, basic routing) everywhere by default; L7 features (header-based routing, fault injection) require explicitly deploying a waypoint proxy for that workload |
| Maturity | Original, most mature, best third-party tooling support | Newer (Istio's ambient mode GA'd more recently); fewer edge cases battle-tested in production at scale |

**Gotcha:** the sidecar model's biggest *operational* cost is often invisible until scale.

1. Sidecar injection happens at **pod creation** — changing the sidecar image requires recreating pods.
2. Therefore every proxy upgrade is effectively a **rolling restart of the entire mesh-enabled fleet**.
3. A cluster with thousands of pods across hundreds of deployments makes mesh upgrades themselves a non-trivial, carefully-sequenced operation.

> **Key insight:** this is one of ambient mode's core motivations — decoupling proxy lifecycle from application pod lifecycle.

---

## mTLS and Zero-Trust Service-to-Service Security

The mesh's control plane typically acts as (or integrates with) a **certificate authority**, issuing short-lived workload identity certificates to every proxy. Each proxy then performs mutual TLS on every service-to-service connection transparently.

- **From the application's view** — code makes a plain HTTP call to the service name and the proxy intercepts it; no TLS awareness required.
- **From the sidecar's view** — it handles the actual TLS handshake and certificate validation to the destination's sidecar.
- **Related material** — see `18-identity-access` for the general identity federation concepts, and the dedicated deep-dive for SPIFFE/SPIRE mechanics specifically.

```yaml
# Istio PeerAuthentication — enforce mTLS mesh-wide
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: istio-system
spec:
  mtls:
    mode: STRICT
```

| `mtls.mode` | Behavior |
|---|---|
| `STRICT` | Only mTLS connections accepted — plaintext rejected |
| `PERMISSIVE` | Accepts both mTLS and plaintext — used for incremental migration, never the end state |
| `DISABLE` | mTLS turned off at this scope (sidecar mode; not supported in ambient) |

**Gotcha:** `PERMISSIVE` is explicitly a migration tool, not a steady-state security posture.

- **How it persists** — common when the initial rollout "worked" and nobody circled back to flip the switch to `STRICT`.
- **What it costs** — provides none of the zero-trust guarantee the mesh was ostensibly adopted for, since any workload can still connect in plaintext, bypassing the mTLS enforcement entirely.
- **The check** — auditing for lingering `PERMISSIVE` scopes well after initial rollout is a common and valuable gap-check.

---

## Traffic Management

```yaml
# Istio VirtualService + DestinationRule — canary traffic split with retry policy
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: reviews
spec:
  hosts:
    - reviews
  http:
    - route:
        - destination: {host: reviews, subset: v1}
          weight: 90
        - destination: {host: reviews, subset: v2}
          weight: 10
      retries:
        attempts: 3
        perTryTimeout: 2s
        retryOn: 5xx,reset,connect-failure
      timeout: 10s
---
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata:
  name: reviews
spec:
  host: reviews
  subsets:
    - {name: v1, labels: {version: v1}}
    - {name: v2, labels: {version: v2}}
  trafficPolicy:
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
```

This is the same set of resilience concepts covered generically in `15-architecture-patterns` (retries, timeouts, circuit breaking) — the mesh's contribution is applying them *declaratively, at the infrastructure layer* rather than requiring every service to implement its own retry/timeout logic in application code.

**`outlierDetection` is the mesh's circuit-breaker mechanism:**

- An endpoint returning enough consecutive errors is temporarily ejected from the load-balancing pool — **passive** health checking.
- Distinct from **active** health checks, which proactively probe a dedicated health endpoint.

**Gotcha:** mesh-level retries operate *in addition to* any application-level retry logic, not instead of it.

| Layer | Retries configured | Effective amplification |
|---|---|---|
| Application only | 3 | 4x (original + 3 retries) |
| Mesh `VirtualService` only | `attempts: 3` | 4x (`attempts` counts retries) |
| Both, stacked | 3 and 3 | **up to 16x** (4 × 4) load against a struggling downstream |

- A classic, easy-to-miss retry-storm multiplier during an incident — see `15-architecture-patterns`'s retry gotcha.
- **The rule:** retry policy should be owned at exactly one layer (usually the mesh, for consistency), with application-level retries explicitly disabled/removed — not layered on top of each other by accident.

---

## Observability via the Mesh

Because every request passes through a proxy, the mesh can emit consistent golden-signal metrics (request rate, error rate, duration — see `09-observability`) for *every* service-to-service call uniformly, without each service needing its own instrumentation library for this baseline telemetry.

```bash
istioctl dashboard kiali          # mesh-wide service graph, traffic flow visualization
istioctl proxy-config clusters <pod> -n <namespace>     # Envoy's view of upstream clusters
istioctl proxy-config listeners <pod> -n <namespace>    # Envoy's configured listeners
istioctl analyze                  # static config validation, catches common misconfigurations before they cause outages
```

**Gotcha:** mesh-provided metrics cover the network hop, not service internals.

| Visible to the mesh | Invisible to the mesh |
|---|---|
| Latency/errors *between* services | A slow database query |
| Request rate per service-to-service edge | A CPU-bound computation inside the process |

- Mesh observability is a valuable, consistent **baseline layer** — not a substitute for application-level instrumentation and distributed tracing propagation (`09-observability` deep-dive).
- **Split of responsibility:** applications must still propagate trace headers through the request, even though the mesh handles the actual span reporting for the network hop itself.

---

## Istio vs Linkerd vs Consul Connect

| | Istio | Linkerd | Consul Connect |
|---|---|---|---|
| Proxy | Envoy (general-purpose, highly configurable, written in C++) | linkerd2-proxy (purpose-built in Rust, minimal feature set by design) | Envoy or built-in proxy, pluggable |
| Philosophy | Maximum feature surface, highly configurable (steep learning curve as a direct consequence) | Deliberately minimal — "the simplest mesh that could possibly work," optimized for low resource overhead and operational simplicity | Mesh as one feature of a broader service-networking/discovery platform (Consul), common in non-Kubernetes/hybrid environments |
| Resource overhead | Higher (Envoy's broad feature set costs CPU/memory per proxy) | Lower by design — a frequently-cited adoption reason for cost/density-sensitive clusters | Varies by proxy choice |
| Typical adoption driver | Teams needing the full traffic-management/extensibility feature set (complex routing, custom Envoy filters) | Teams prioritizing simplicity, low overhead, and fast time-to-value over maximum configurability | Teams already using Consul for service discovery/KV, or needing mesh across non-Kubernetes VMs alongside Kubernetes |

**Gotcha:** "Istio is the most powerful, therefore the right default choice" is a common but incomplete framing.

- **Linkerd's narrowness is deliberate** — a documented design philosophy, not an immaturity gap.
- **For the common case** (mTLS everywhere + basic traffic splitting + golden-signal metrics) it achieves the same practical outcome with meaningfully lower sidecar resource cost and operational surface area.
- **The real question** — does the project genuinely need Istio's deeper configurability (custom Envoy filters, complex multi-cluster topologies), or is it paying for unused flexibility?

---

## Mesh Overhead & When NOT to Use One

| Cost | Detail |
|---|---|
| Resource overhead | Every pod gets an additional proxy container consuming CPU/memory (sidecar model) — multiplied across every replica of every mesh-enabled service |
| Latency overhead | Every hop now traverses two proxies (source sidecar egress, destination sidecar ingress) instead of a direct connection — typically single-digit milliseconds added per hop, but compounds across long synchronous call chains (see `15-architecture-patterns`) |
| Operational complexity | A new control plane to operate, upgrade, and troubleshoot; a new class of failure mode (misconfigured `VirtualService`/`DestinationRule` silently breaking routing) on top of existing Kubernetes complexity |
| Debugging surface | A request failure can now originate from the application, the source sidecar, the network, or the destination sidecar — troubleshooting requires knowing which layer to inspect (`istioctl proxy-config`, Envoy's own admin interface) |

**Gotcha:** adopting a mesh specifically to get mTLS, when the actual requirement is "encrypt service-to-service traffic," is frequently over-engineering relative to the goal.

**Simpler alternatives** for organizations that don't also need traffic-shifting/observability/retry:

- Kubernetes `NetworkPolicy` for L3/L4 segmentation, plus TLS termination at the application/ingress layer.
- A lighter-weight mTLS-only tool.

> **Key insight:** weigh the *full* feature set actually needed against the *full* operational cost — mTLS alone does not justify the complete mesh operational burden.

---

## Common Production Failure Patterns

- **Lingering `PERMISSIVE` mTLS mode**: see the mTLS gotcha above — a security control believed enforced but silently bypassable.
- **Retry amplification from stacked application + mesh retries**: see Traffic Management gotcha above — a retry-storm multiplier that's easy to introduce accidentally during mesh adoption if application-level retries aren't audited and removed.
- **Sidecar injection webhook failures silently leaving pods unmeshed**: the mutating admission webhook that injects sidecars can fail open or be bypassed — a namespace missing the injection label, a pod with an explicit opt-out annotation. A workload believed to be mesh-protected (mTLS, policy enforcement) that's actually running without its sidecar is a silent, dangerous security gap, not a visible failure.
- **Control-plane-induced config propagation lag during an incident**: see Data Plane vs Control Plane gotcha above — a control plane under load/recovering from an outage can delay critical config changes (an emergency traffic shift, a cert rotation) exactly when fast propagation matters most.
- **Mesh upgrade causing fleet-wide pod churn (sidecar model)**: see Sidecar vs Ambient gotcha above — an underestimated blast radius for what looks like a routine proxy version bump.
- **Mesh-wide mTLS masking an actual application-level TLS misconfiguration**: once mTLS is enforced at the mesh layer, a service's own direct TLS handling (if any) can silently bitrot/misconfigure without anyone noticing, since the mesh's encryption is what's actually protecting the connection. Relevant if the mesh is ever removed/bypassed later and the application's "backup" TLS path is assumed to still work correctly.
