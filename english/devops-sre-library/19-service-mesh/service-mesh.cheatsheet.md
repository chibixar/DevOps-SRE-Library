# Service Mesh — Cheatsheet

## Data Plane vs Control Plane

| | Data plane | Control plane |
|---|---|---|
| What | Proxies in request path (Envoy) | Manages/configures proxies (istiod) |
| Failure impact | Only that workload's traffic | New config stops propagating; existing traffic keeps working on cached config |

---

## Sidecar vs Ambient

| | Sidecar | Ambient |
|---|---|---|
| Overhead | Per-pod proxy | Shared per-node (ztunnel) + optional waypoint (namespace, service or pod) for L7 |
| Upgrade blast radius | Rolling restart of all mesh pods | Independent of app pods |
| L7 features | Everywhere by default | Only where a waypoint is deployed |

---

## mTLS Modes

| Mode | Behavior |
|---|---|
| STRICT | mTLS only, plaintext rejected |
| PERMISSIVE | Both accepted — migration only, not a steady state |
| DISABLE | mTLS off (sidecar mode only) |

---

## Istio vs Linkerd vs Consul Connect

| | Istio | Linkerd | Consul Connect |
|---|---|---|---|
| Proxy | Envoy (C++, full-featured) | linkerd2-proxy (Rust, minimal) | Envoy or pluggable |
| Overhead | Higher | Lower (design goal) | Varies |
| Driver | Max configurability | Simplicity/low overhead | Non-K8s/hybrid + service discovery |

---

## Commands

| Command | Purpose |
|---|---|
| `istioctl dashboard kiali` | Service graph / traffic visualization |
| `istioctl proxy-config clusters <pod>` | Envoy's upstream cluster view |
| `istioctl analyze` | Static config validation |

---

## Gotchas (one-liners)

- Control-plane outage ≠ data-plane outage — proxies keep last-known config; risk is staleness, not instant traffic loss.
- `PERMISSIVE` mTLS left on indefinitely = zero zero-trust guarantee in practice.
- Mesh retries + app-level retries not coordinated = retry-storm amplification (up to Nx).
- Sidecar model: every proxy upgrade = rolling restart of entire mesh fleet.
- Mesh observability covers the network hop only — not in-process bottlenecks; still need app tracing.
- Adopting a full mesh just for mTLS is often over-engineering — consider NetworkPolicy + TLS termination first.
