# Interview: Service Mesh

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`service-mesh.md`](../19-service-mesh/service-mesh.md)

---

## Warm-up

> [!question]- 1. What is a service mesh and what problem does it solve?
> A service mesh is an infrastructure layer that takes network concerns out of application code: mTLS, retries, timeouts, circuit breaking, load balancing, traffic shifting and request-level telemetry. Proxies in the traffic path implement them, and a control plane configures the proxies.
>
> The point is uniformity. Every one of these features already exists in some library. Without a mesh you either get each team hand-rolling retry and timeout logic with varying quality, or a shared client library that is consistent but has to be adopted and upgraded by every service. The library approach breaks down in a polyglot fleet, because a Go service cannot use a Java library.
>
> A mesh moves that logic next to the workload, so a Python, Go and Java service behave the same way and a platform team can change policy without rebuilding applications.
>
> The trade-off is that you now run a distributed system to manage your distributed system: more resources, more latency, more places for a request to fail.
>
> **Follow-up:** *When would you not need one?* — A single-language shop with a good shared library and no hard requirement for workload identity can often get the same outcome with far less operational work.

> [!question]- 2. What is the difference between the data plane and the control plane?
> The data plane is the set of proxies that actually carry requests. The control plane configures and manages those proxies but is not in the request path.
>
> | | Data plane | Control plane |
> |---|---|---|
> | Example | Envoy, linkerd2-proxy, ztunnel | istiod, Linkerd control plane |
> | Location | Beside or near every workload | A few central replicas |
> | Scales with | Traffic and number of workloads | Number of services, pods and config churn |
> | Failure | Affects the traffic through that proxy | Stops new config and certificates |
>
> In Istio, istiod watches the Kubernetes API and mesh resources, translates them into Envoy configuration, pushes it over the xDS APIs, and acts as the certificate authority. The proxies then make every per-request decision locally, without calling istiod.
>
> That separation matters for reliability: a control plane outage does not immediately stop traffic.
>
> **Follow-up:** *Does request volume load the control plane?* — Not directly. Its load comes from the number of proxies, the number of objects they need to know about and how often those change.

> [!question]- 3. How does the sidecar model work?
> A proxy container is injected into every meshed pod, and all of the pod's inbound and outbound TCP traffic is transparently redirected through it.
>
> ```
> [App] -> [Envoy] -> network (mTLS) -> [Envoy] -> [App]
> ```
>
> In Istio, a mutating admission webhook adds the `istio-proxy` container when the pod is created. An init container (or the Istio CNI plugin) installs iptables rules that redirect outbound traffic to Envoy on port 15001 and inbound traffic to port 15006. The application still connects to the normal service name and has no idea a proxy is there.
>
> Benefits: full L7 features everywhere, a clear per-workload security boundary, and a mature ecosystem.
>
> Costs: one proxy per pod in CPU and memory, two extra hops per request, and proxy upgrades require pods to be recreated.
>
> **Follow-up:** *Does labelling a namespace mesh the existing pods?* — No. Injection happens only at pod creation, so you need `kubectl rollout restart`.

> [!question]- 4. What is ambient mode?
> Ambient is Istio's sidecar-less data plane. It splits the proxy into two layers.
>
> - **ztunnel**: a per-node DaemonSet that handles L4 for all enrolled pods on the node: mTLS, identity, L4 authorization and TCP telemetry.
> - **waypoint**: an optional Envoy deployment that handles L7: HTTP routing, retries, fault injection, L7 authorization and HTTP metrics. You deploy it only where you need those features, typically per namespace or per service.
>
> You enroll a namespace with a label, and application pods are not restarted or modified:
>
> ```bash
> kubectl label namespace shop istio.io/dataplane-mode=ambient
> istioctl waypoint apply -n shop --enroll-namespace
> ```
>
> The gains are lower resource overhead and a proxy lifecycle separated from the application lifecycle. The costs are that L7 features are opt-in, a shared node component has a wider blast radius, and it is younger than the sidecar model. It reached GA in Istio 1.24.
>
> **Follow-up:** *What happens to HTTP routing rules with no waypoint?* — They are not applied, because ztunnel only understands L4.

> [!question]- 5. What is mTLS and how does a mesh provide it?
> Mutual TLS means both sides of a connection present a certificate and verify each other, so you get encryption plus authentication of the client as well as the server.
>
> In a mesh, the control plane acts as, or integrates with, a certificate authority. Each proxy gets a short-lived certificate that encodes the workload identity, usually derived from the Kubernetes service account, for example `spiffe://cluster.local/ns/shop/sa/cart`. The source proxy originates TLS and the destination proxy terminates it. The application sends ordinary plaintext to the service name and the proxy intercepts it.
>
> Rotation is automatic, so nobody manages certificate files or expiry dates per service.
>
> What it does not give you: authorization. mTLS tells you who is calling. You still need a policy such as Istio `AuthorizationPolicy` to say whether that caller is allowed. Traffic between the application and its local proxy is also not encrypted, although it stays inside the pod's network namespace.
>
> **Follow-up:** *Is mTLS end-user authentication?* — No. It authenticates workloads. End users still need something like JWT validation.

> [!question]- 6. What do STRICT, PERMISSIVE and DISABLE mean in PeerAuthentication?
> They control what an Istio workload accepts on the server side.
>
> | Mode | Behavior |
> |---|---|
> | `STRICT` | Only mTLS is accepted; plaintext is rejected |
> | `PERMISSIVE` | Both mTLS and plaintext are accepted |
> | `DISABLE` | mTLS is turned off for that scope |
>
> ```yaml
> apiVersion: security.istio.io/v1
> kind: PeerAuthentication
> metadata:
>   name: default
>   namespace: istio-system
> spec:
>   mtls:
>     mode: STRICT
> ```
>
> A policy named like this in the root namespace applies mesh-wide. Namespace policies override it, and workload policies with a selector override the namespace one. You can also set exceptions per port.
>
> The default behavior is permissive, so that you can adopt the mesh without breaking unmeshed clients. It is a migration tool. Leaving it on means any pod that can reach the port can still talk in plaintext.
>
> **Follow-up:** *Does PeerAuthentication control what the client sends?* — No. Client behavior comes from auto mTLS or a `DestinationRule` TLS setting.

> [!question]- 7. What telemetry does a mesh give you for free?
> Consistent golden-signal metrics for every service-to-service call: request rate, error rate and latency, labelled with source and destination workload. You also get proxy access logs, TCP metrics for non-HTTP traffic, a service dependency graph, and proxy-generated trace spans.
>
> The value is that it is uniform. A legacy service with no instrumentation shows up with the same metrics as a well-instrumented one.
>
> The limit is that the proxy sees only the network. It can tell you that `checkout` to `inventory` has a p99 of 2 seconds. It cannot tell you that the cause is a slow database query or a CPU-bound loop inside the process. You still need application metrics and tracing.
>
> ```bash
> istioctl dashboard kiali   # service graph; Kiali and Prometheus must be installed
> ```
>
> **Follow-up:** *Do you get distributed traces with no code changes?* — Not complete ones. The application must copy trace headers from inbound to outbound requests, or the spans cannot be joined into one trace.

> [!question]- 8. Name the main service meshes and how they differ.
> The three that usually come up are Istio, Linkerd and Consul service mesh (Consul Connect).
>
> | | Istio | Linkerd | Consul |
> |---|---|---|---|
> | Proxy | Envoy (C++), or ztunnel plus waypoint | linkerd2-proxy (Rust, purpose-built) | Envoy; a built-in proxy exists but is not meant for heavy production use |
> | Philosophy | Maximum features and configurability | Deliberately small and simple | Mesh as part of service discovery and networking |
> | Overhead | Higher with sidecars | Low by design | Depends on deployment |
> | Typical reason | Complex routing, extensibility | Simplicity, fast adoption | Mixed VMs and Kubernetes, existing Consul |
>
> Cilium Service Mesh is also worth mentioning: it uses eBPF for L3/L4 and Envoy for L7.
>
> I would not call Istio the automatic default. For mTLS, golden metrics and simple traffic splitting, Linkerd achieves the same outcome with less to operate. Check licensing and release policy too: since 2024 the open-source Linkerd project has not published its own stable release artifacts, only edge releases, with stable builds coming from vendors.

## Core

> [!question]- 9. A control plane goes down completely. What happens to traffic?
> Existing traffic keeps flowing. Proxies work from the last configuration and certificates they received and do not ask the control plane per request.
>
> What stops working:
>
> - No config changes: new routes, policies or traffic shifts do not propagate.
> - No endpoint updates: proxies keep the old list of pod IPs. If deployments, autoscaling or node failures happen during the outage, proxies send traffic to dead pods and never learn about new ones. This is often the first real symptom, and it can appear within minutes.
> - No certificate issuance or rotation: new proxies cannot get identity, and existing certificates eventually expire (24 hours by default in Istio, renewed well before that).
> - Pod creation may fail: Istio's injection webhook is served by istiod and by default fails closed.
>
> So it is progressive degradation, and how fast it hurts depends on churn. A static cluster survives hours; a busy one does not.
>
> Prevention: run several istiod replicas with a PodDisruptionBudget and topology spread, set resource requests, and alert on push errors and proxies that are out of sync.
>
> **Follow-up:** *What should you avoid doing during the outage?* — Restarting workloads or draining nodes, since new pods cannot get config or certificates.

> [!question]- 10. How does the control plane deliver configuration to Envoy?
> Through the xDS APIs, a set of gRPC streaming APIs where the proxy subscribes and the control plane pushes updates.
>
> | API | Delivers |
> |---|---|
> | LDS | Listeners: what ports to accept and which filters to run |
> | RDS | HTTP routes |
> | CDS | Clusters: logical upstreams and their policies |
> | EDS | Endpoints: the actual pod IPs behind a cluster |
> | SDS | Certificates and keys |
>
> Istio uses ADS, which multiplexes them on one stream so updates arrive in a safe order. The proxy acknowledges or rejects each update; a rejected one leaves the old config in place.
>
> Delivery is eventually consistent. After you apply a resource, different proxies receive it at slightly different times.
>
> ```bash
> istioctl proxy-status
> ```
>
> This shows whether each proxy has acknowledged the latest config. `SYNCED` is good, `STALE` means istiod sent something and got no acknowledgement, which points to a connectivity or overload problem.
>
> **Follow-up:** *Where do you watch propagation latency?* — istiod metrics such as `pilot_proxy_convergence_time`, plus the push error and rejection counters.

> [!question]- 11. What are VirtualService and DestinationRule, and how do they differ?
> `VirtualService` says where a request goes. `DestinationRule` says how to talk to that destination after routing has chosen it.
>
> - VirtualService: host matching, header or path routing, weights, timeouts, retries, fault injection, mirroring.
> - DestinationRule: subsets (named groups of pods by label), load balancing algorithm, connection pool limits, outlier detection, client TLS settings.
>
> ```yaml
> apiVersion: networking.istio.io/v1
> kind: VirtualService
> metadata:
>   name: reviews
> spec:
>   hosts: [reviews]
>   http:
>     - route:
>         - destination: {host: reviews, subset: v1}
>           weight: 90
>         - destination: {host: reviews, subset: v2}
>           weight: 10
> ---
> apiVersion: networking.istio.io/v1
> kind: DestinationRule
> metadata:
>   name: reviews
> spec:
>   host: reviews
>   subsets:
>     - {name: v1, labels: {version: v1}}
>     - {name: v2, labels: {version: v2}}
> ```
>
> The classic mistake is referencing a subset that no DestinationRule defines, which produces 503s. `istioctl analyze` catches it.
>
> **Follow-up:** *What order do you apply them in?* — Add the subsets first, then the route that uses them. Remove in the reverse order.

> [!question]- 12. How do you do a canary release with a mesh, and why is it better than replica ratios?
> Deploy the new version as a separate Deployment with a distinct `version` label behind the same Service, define subsets in a `DestinationRule`, and shift weights in a `VirtualService`: 1, 5, 25, 50, 100 percent, checking metrics at each step.
>
> Without a mesh, the split follows the pod count. To send 1 percent you need roughly 99 old pods and 1 new one. With a mesh, traffic percentage is independent of replica count, so one canary pod can receive exactly 1 percent. You can also route by header, so only internal testers reach the new version.
>
> In practice you automate it with Argo Rollouts or Flagger, which adjust the weights and roll back based on error rate and latency.
>
> Gotchas:
>
> - The canary still needs enough capacity for its share; scale it along with the weight.
> - Weights apply per request, not per user, so one user can bounce between versions unless you pin by header or cookie.
> - Both versions must be compatible with the same database schema and message formats.
> - Low-traffic services produce too few samples to judge a 1 percent canary.
>
> **Follow-up:** *Does the split apply at the server side?* — No. In sidecar mode the calling proxy applies it, so callers outside the mesh bypass it.

> [!question]- 13. How do retries and timeouts work in Istio, and what are the traps?
> You configure them per route in a `VirtualService`:
>
> ```yaml
> http:
>   - route:
>       - destination: {host: reviews}
>     timeout: 10s
>     retries:
>       attempts: 3
>       perTryTimeout: 2s
>       retryOn: 5xx,reset,connect-failure
> ```
>
> `timeout` is the total budget including all retries. `perTryTimeout` limits each attempt. `attempts` is the number of retries, so 3 means up to 4 requests in total.
>
> Traps:
>
> - Istio retries HTTP requests by default (2 retries) even if you configured nothing.
> - The default HTTP route timeout is disabled, so set one.
> - Retrying non-idempotent operations such as a payment POST can execute them twice, especially with `5xx` in `retryOn`.
> - If `timeout` is smaller than the sum of the attempts, later retries never happen.
> - Retries during a real outage add load to a service that is already failing.
>
> **Follow-up:** *How do you disable retries?* — Set `retries: {attempts: 0}` on the route.

> [!question]- 14. Explain retry amplification when both the application and the mesh retry.
> The two layers do not know about each other, so their attempts multiply.
>
> If the application makes up to 3 attempts and the mesh makes up to 3 attempts for each of those, one user request can become 9 requests to the struggling service. If "3" means 3 retries at both layers, that is 4 times 4, so 16.
>
> It gets worse down a call chain. With 3 attempts at each of three hops, the bottom service can see 27 times the load, exactly when it is least able to cope. This turns a brief slowdown into a retry storm and a sustained outage.
>
> The rule is to own retries at one layer. Usually that is the mesh, for consistency, with application retries removed. The exception is where only the application knows whether a retry is safe, such as operations with idempotency keys; then retry there and turn mesh retries off for that route.
>
> Also:
>
> - Retry at one level of the call chain, not every level.
> - Use a retry budget, so retries are capped as a percentage of normal traffic (Linkerd and Envoy support this).
> - Audit application clients and SDK defaults during mesh adoption.
>
> **Follow-up:** *How do you detect it?* — Compare inbound request rate at the callee with the rate at the edge, and look at Envoy retry statistics and the `URX` response flag.

> [!question]- 15. What is outlier detection and how does it differ from active health checking?
> Outlier detection is passive health checking. The proxy watches real traffic, and if an endpoint returns too many consecutive errors it is temporarily ejected from the load-balancing pool.
>
> ```yaml
> trafficPolicy:
>   outlierDetection:
>     consecutive5xxErrors: 5
>     interval: 30s
>     baseEjectionTime: 30s
>     maxEjectionPercent: 50
> ```
>
> The ejection time grows each time the same endpoint is ejected again. After it expires, the endpoint returns to the pool.
>
> Active health checking sends probe requests to a health endpoint regardless of traffic. In Kubernetes, readiness probes already do that and remove pods from endpoints. Outlier detection complements them by catching a pod that passes its probe but fails real requests.
>
> Points to watch:
>
> - `maxEjectionPercent` defaults low (10 percent), so with a bad majority most bad pods stay in rotation.
> - Each client proxy keeps its own view; there is no shared decision.
> - If the errors come from a shared dependency, ejecting healthy-but-unlucky pods concentrates load on the rest.
>
> **Follow-up:** *Is this a circuit breaker?* — Partly. It is per endpoint. Connection pool limits are the other half.

> [!question]- 16. How does circuit breaking work in Istio?
> With two mechanisms in a `DestinationRule`: connection pool limits, which cap concurrency, and outlier detection, which ejects failing endpoints.
>
> ```yaml
> trafficPolicy:
>   connectionPool:
>     tcp:
>       maxConnections: 100
>     http:
>       http1MaxPendingRequests: 50
>       http2MaxRequests: 100
>   outlierDetection:
>     consecutive5xxErrors: 5
>     baseEjectionTime: 30s
> ```
>
> When a limit is exceeded, Envoy rejects the request immediately with a 503 and the `UO` (upstream overflow) response flag. Failing fast protects the callee and stops callers from piling up threads waiting on it.
>
> This differs from a library circuit breaker with closed, open and half-open states. Envoy limits are instantaneous concurrency thresholds, not a state machine on error rate.
>
> The limits are enforced by each client proxy independently, so the total the server can receive is roughly the limit times the number of client pods. Size them with that in mind.
>
> **Follow-up:** *How do you know the limit is being hit?* — `UO` flags in access logs and rising `upstream_rq_pending_overflow` statistics.

> [!question]- 17. What is the difference between PeerAuthentication and AuthorizationPolicy?
> `PeerAuthentication` decides how peers must authenticate at the transport level, meaning mTLS or not. `AuthorizationPolicy` decides what an authenticated (or anonymous) caller is allowed to do.
>
> ```yaml
> apiVersion: security.istio.io/v1
> kind: AuthorizationPolicy
> metadata:
>   name: payments-allow-checkout
>   namespace: payments
> spec:
>   selector:
>     matchLabels: {app: payments}
>   action: ALLOW
>   rules:
>     - from:
>         - source:
>             principals: ["cluster.local/ns/shop/sa/checkout"]
>       to:
>         - operation: {methods: ["POST"], paths: ["/charge"]}
> ```
>
> Evaluation order is CUSTOM, then DENY, then ALLOW. If no ALLOW policy applies to a workload, requests are allowed. As soon as one does, anything not matched is denied. A policy with an empty spec therefore denies everything in its scope.
>
> Identity-based rules need mTLS: in permissive mode a plaintext caller has no principal.
>
> **Follow-up:** *Which gives you zero trust?* — Both together: STRICT mTLS for identity and default-deny authorization with explicit allows.

> [!question]- 18. Service mesh or Kubernetes NetworkPolicy: which do you use?
> They work at different layers and are best used together.
>
> | | NetworkPolicy | Mesh policy |
> |---|---|---|
> | Layer | L3/L4: IPs, pods, ports | Workload identity, and L7 methods and paths |
> | Enforced by | CNI plugin, in the node's network stack | Proxy |
> | Encryption | None | mTLS |
> | Bypass | Hard from inside the pod | Possible if traffic avoids the proxy |
>
> A sidecar is not a strong boundary against a compromised pod: traffic can be excluded from redirection, and a container with enough privileges can get around the proxy. NetworkPolicy is enforced outside the pod, so it still applies.
>
> If the only need is segmentation, NetworkPolicy alone is much cheaper. If you need encryption in transit, identity-based authorization or L7 control, you need more.
>
> One gotcha: NetworkPolicy must allow the mesh's own traffic, including the path to the control plane (port 15012 in Istio) and, in ambient mode, HBONE on port 15008. A CNI only enforces NetworkPolicy if it supports it.
>
> **Follow-up:** *Why is that easy to miss?* — A default-deny policy blocks proxy-to-control-plane traffic and the symptom looks like a mesh bug.

> [!question]- 19. Why does gRPC often load-balance badly in plain Kubernetes, and how does a mesh help?
> A Kubernetes Service balances at L4, per connection. gRPC runs on HTTP/2, which multiplexes many requests over one long-lived connection. So a client picks one pod when it connects and sends everything there. New pods added by autoscaling get almost no traffic.
>
> A mesh proxy understands HTTP/2 and balances per request. It keeps a pool of connections to the endpoints it learned from the control plane and distributes individual RPCs among them, with algorithms such as least-request.
>
> Without a mesh the alternatives are client-side gRPC load balancing with a headless Service, or setting a server `MAX_CONNECTION_AGE` so clients reconnect periodically.
>
> The mesh can only do this if it knows the protocol. In Istio, name the port with a protocol prefix or set `appProtocol`:
>
> ```yaml
> ports:
>   - name: grpc-api
>     port: 9090
>     appProtocol: grpc
> ```
>
> If traffic is treated as opaque TCP, you are back to per-connection balancing.
>
> **Follow-up:** *Does ambient fix this with ztunnel only?* — No. ztunnel is L4, so you need a waypoint for request-level balancing.

> [!question]- 20. How does protocol selection work, and why does it matter?
> The proxy needs to know whether a port carries HTTP, gRPC or raw TCP, because L7 features only work for HTTP-based protocols.
>
> Istio determines it from the Service port's `appProtocol` field or name prefix (`http-`, `grpc-`, `tcp-` and so on). Without that it tries to detect HTTP by inspecting the first bytes.
>
> Why it matters:
>
> - If HTTP is treated as TCP, you silently lose path routing, retries, HTTP metrics and L7 authorization.
> - Server-first protocols, where the server speaks before the client (MySQL, SMTP), can stall or break with auto-detection, because the proxy waits for client bytes. Declare them as `tcp`.
> - Declaring `http` on a port that carries TLS or a binary protocol causes connection errors.
>
> When a routing rule "does nothing", check how the proxy actually sees the port:
>
> ```bash
> istioctl proxy-config listeners <pod> -n <namespace>
> istioctl analyze -n <namespace>
> ```
>
> **Follow-up:** *What if the application already does TLS itself?* — The mesh sees encrypted bytes and can only do L4 handling, possibly routing on SNI.

> [!question]- 21. How do you migrate an existing cluster to STRICT mTLS safely?
> Incrementally, using PERMISSIVE as the bridge and metrics as the proof.
>
> 1. Install the mesh with the default permissive behavior.
> 2. Inject namespaces one at a time and restart workloads; check they are healthy.
> 3. Find remaining plaintext. Istio metrics carry `connection_security_policy`; on destination-reported metrics, anything other than `mutual_tls` is a caller still in plaintext.
>
> ```promql
> sum by (source_workload, destination_workload) (
>   rate(istio_requests_total{reporter="destination",
>        connection_security_policy!="mutual_tls"}[5m])
> )
> ```
>
> Include TCP metrics too, and observe over a full business cycle so that weekly or monthly jobs show up.
>
> 4. Fix the stragglers: unmeshed namespaces, external scrapers, ingress paths, CronJobs.
> 5. Set STRICT per namespace, then mesh-wide.
> 6. Remove leftover exceptions and alert or enforce by admission policy against new permissive scopes.
>
> Rollback is switching the mode back to PERMISSIVE, which takes effect in seconds.
>
> **Follow-up:** *What typically breaks?* — Clients outside the mesh, and `DestinationRule` objects that force TLS mode `DISABLE`.

> [!question]- 22. What are the costs of running a service mesh?
> Four kinds: resources, latency, operations and debugging.
>
> - **Resources:** with sidecars, every replica reserves CPU and memory for a proxy. Across thousands of pods this is significant, and proxy memory grows with the amount of configuration it receives. istiod also needs capacity.
> - **Latency:** each hop goes through a source and a destination proxy. It is usually low single-digit milliseconds, mostly visible in tail latency, and it adds up along deep synchronous call chains.
> - **Operations:** another control plane to upgrade, a CA to protect, CRDs to learn, and compatibility with Kubernetes versions.
> - **Debugging:** a failure can now come from the app, the source proxy, the network or the destination proxy, and a bad `VirtualService` can break routing with no application change.
>
> Telemetry is another hidden cost: per-edge metrics with many labels can multiply Prometheus cardinality.
>
> Before adopting, I would benchmark with realistic traffic rather than rely on vendor numbers, and budget people to own it.
>
> **Follow-up:** *How do you reduce overhead?* — Scope proxy configuration with the `Sidecar` resource, right-size proxy requests, trim telemetry labels, or move to ambient.

> [!question]- 23. When would you advise against adopting a service mesh?
> When the problem is narrower than the tool.
>
> - The only requirement is encryption in transit. Consider CNI-level encryption (WireGuard or IPsec), TLS in the application, or a lighter mTLS-only option.
> - The only requirement is segmentation. NetworkPolicy does that.
> - A small number of services, mostly in one language with good shared libraries.
> - No team able to own upgrades and debug the proxy at 3 a.m.
> - Workloads that are extremely latency-sensitive or mostly batch or non-HTTP traffic.
>
> Note that CNI encryption is not the same as mTLS: it encrypts traffic between nodes and does not give each workload a cryptographic identity. So if the requirement is real workload authentication, say so and weigh the mesh.
>
> I would ask which specific capabilities are needed, in what order, and what the alternative costs. A mesh is justified when several of uniform mTLS, identity-based policy, traffic shifting and consistent telemetry are needed across a polyglot fleet.
>
> **Follow-up:** *If you must adopt, how do you limit risk?* — Start with a few non-critical namespaces and only mTLS and telemetry, then add traffic features as needed.

> [!question]- 24. How does a mesh handle traffic entering and leaving the cluster?
> Through ingress and egress gateways, which are standalone proxies at the mesh edge configured by the same control plane.
>
> **Ingress:** a gateway terminates external TLS and routes into the mesh, where traffic continues over mTLS. You configure it with Istio `Gateway` plus `VirtualService`, or the Kubernetes Gateway API, which is the direction Istio is moving.
>
> **Egress:** by default Istio lets workloads call unknown external hosts (`ALLOW_ANY`). With `REGISTRY_ONLY`, only registered destinations are reachable, and you add externals with a `ServiceEntry`:
>
> ```yaml
> apiVersion: networking.istio.io/v1
> kind: ServiceEntry
> metadata:
>   name: payment-api
> spec:
>   hosts: [api.example.com]
>   ports:
>     - {number: 443, name: tls, protocol: TLS}
>   resolution: DNS
>   location: MESH_EXTERNAL
> ```
>
> Neither `REGISTRY_ONLY` nor an egress gateway is a security boundary on its own, because a compromised pod may bypass its proxy. Enforce with NetworkPolicy or firewall rules that only the gateway may reach the internet.
>
> **Follow-up:** *Why use ServiceEntry if access is already open?* — To get timeouts, retries, metrics and policy for that dependency.

> [!question]- 25. What is SPIFFE, and what is SPIRE?
> SPIFFE is a standard for workload identity: short-lived, cryptographically verifiable and independent of network location. SPIRE is its reference implementation, which attests workloads and issues those identities.
>
> The problem it solves is that the two older approaches fail in orchestrated environments. IP allowlisting breaks because pod IPs are dynamic. Long-lived API keys and certificates are hard to rotate and give standing access if leaked.
>
> Key terms:
>
> - **SPIFFE ID:** a URI naming a workload in a trust domain, such as `spiffe://example.org/ns/production/sa/payment-service`.
> - **SVID:** the signed document proving that ID, either an X.509 certificate or a JWT.
> - **Trust bundle:** the public keys used to verify SVIDs from a trust domain.
> - **Workload API:** the local interface from which a workload fetches its SVIDs and bundles.
>
> It works across Kubernetes, VMs and bare metal, which Kubernetes service account tokens alone do not do naturally.
>
> **Follow-up:** *Does a mesh use it?* — Istio and Consul use SPIFFE-format identities. Using SPIRE itself as the issuer is optional in Istio.

> [!question]- 26. X.509-SVID versus JWT-SVID: when do you use each?
> X.509-SVID is the default choice for connections, used for mTLS. The SPIFFE ID sits in the certificate's URI SAN, and the holder proves possession of the private key during the handshake, so it cannot simply be replayed by someone who observed it.
>
> JWT-SVID is a signed token with the SPIFFE ID in the `sub` claim. It is useful where an end-to-end TLS connection is not possible, for example when an L7 load balancer or API gateway terminates TLS in the middle, or when authenticating a single API call to an external system.
>
> The weakness of JWT-SVID is that it is a bearer token: whoever holds it can use it until it expires. Mitigate that with:
>
> - a specific `aud` claim, which the receiver must validate, so a token for service A cannot be replayed to service B;
> - very short lifetimes;
> - only ever sending it over TLS.
>
> Prefer X.509-SVID unless something in the path forces JWT.
>
> **Follow-up:** *Why is the Subject DN not used for identity?* — SPIFFE defines the URI SAN as the identity; verifiers must check that field.

## Deep

> [!question]- 27. Walk through the path of a request between two meshed pods in Istio sidecar mode.
> Say `cart` calls `http://inventory:8080`.
>
> 1. The app resolves the name through DNS and gets the Service ClusterIP.
> 2. It opens a TCP connection. iptables in the pod's network namespace redirects it to Envoy on port 15001.
> 3. Envoy recovers the original destination, matches a listener and route, applies `VirtualService` rules, and picks a cluster.
> 4. From that cluster's endpoints it selects a pod IP itself, so kube-proxy's load balancing is effectively bypassed.
> 5. It opens (or reuses) an mTLS connection to that pod, verifying the server identity.
> 6. On the destination, iptables redirects the inbound connection to Envoy on port 15006.
> 7. That Envoy terminates mTLS, checks `PeerAuthentication` and `AuthorizationPolicy`, and forwards to the application locally.
> 8. The response returns along the same path, and both proxies record metrics.
>
> Envoy's own traffic is exempt from redirection because it runs as a dedicated UID (1337), which avoids loops.
>
> This tells you where policies act: routing, retries and outlier detection happen at the client proxy; authentication and authorization at the server proxy.
>
> **Follow-up:** *What if the app itself runs as UID 1337?* — Its traffic skips the proxy.

> [!question]- 28. How does the Istio CA issue and rotate workload certificates?
> The private key is generated locally and never leaves the pod.
>
> 1. `istio-agent` in the sidecar container generates a key and a certificate signing request.
> 2. It sends the CSR to istiod over TLS, authenticating with the pod's projected service account token.
> 3. istiod validates the token with the Kubernetes API and signs a certificate whose URI SAN is `spiffe://<trust-domain>/ns/<namespace>/sa/<serviceaccount>`.
> 4. The agent hands the key and certificate to Envoy over SDS, a local socket, and renews them before expiry with no restart.
>
> Default workload certificate lifetime is 24 hours.
>
> By default istiod generates a self-signed root. For production, plug in an intermediate CA signed by your own offline root (the `cacerts` secret), or integrate an external issuer through cert-manager or SPIRE. That keeps the root key out of the cluster and makes multi-cluster trust possible.
>
> Watch the long-lived certificates, not just the short ones. Workload certs rotate themselves; the root and intermediate do not rotate by themselves, and their expiry takes down the whole mesh.
>
> **Follow-up:** *Identity is per what?* — Per service account, so workloads sharing `default` are indistinguishable to policy.

> [!question]- 29. How does ztunnel carry traffic, and what does a waypoint change?
> ztunnel carries traffic between nodes using HBONE, an HTTP CONNECT tunnel over mTLS on port 15008.
>
> Traffic from an enrolled pod is redirected to the ztunnel on its node; the redirection is set up by the Istio CNI agent. ztunnel uses a certificate for the source workload's own identity, not a node identity, and tunnels to the ztunnel on the destination node, which enforces L4 policy and delivers to the pod.
>
> With a waypoint, the path becomes:
>
> ```
> app -> ztunnel -> waypoint (L7) -> ztunnel -> app
> ```
>
> The waypoint terminates the tunnel, applies HTTP routing, retries and L7 authorization, and opens a new one to the destination.
>
> Two consequences:
>
> - L7 policy lives at the destination's waypoint, not in the client proxy as with sidecars.
> - The destination ztunnel now sees the waypoint as the peer, so L4 rules that allow only the original caller must be revisited.
>
> L7 policies should attach to the waypoint with `targetRefs`. ztunnel cannot evaluate L7 attributes: an ALLOW rule that uses them never matches, so traffic is denied, while a DENY rule made only of L7 attributes never matches either, so traffic is allowed.
>
> **Follow-up:** *Is there always an extra hop with a waypoint?* — Yes, and it may be on another node or zone.

> [!question]- 30. Compare the failure and security blast radius of sidecar and ambient.
> With sidecars, a proxy crash or out-of-memory kill affects one pod. Each proxy holds only its own workload's key. The cost is that upgrades touch every pod.
>
> With ambient, ztunnel is shared by all enrolled pods on a node. If it crashes or is restarted, every one of them is affected, and long-lived connections through it are broken. It also holds keys for all the identities on that node, so compromising the node or ztunnel exposes more. A waypoint is shared by the services behind it, so one noisy tenant or a bad filter affects the others.
>
> On the other side, ambient has advantages:
>
> - The application pod no longer contains the proxy or its keys, so a compromised application does not share a pod with them.
> - A waypoint can be scaled and resourced independently with its own HPA and PodDisruptionBudget.
> - Security patches to the proxy do not require restarting applications.
>
> So it is a trade: better lifecycle and efficiency against stronger shared-fate. Plan ztunnel upgrades node by node, and give waypoints multiple replicas.
>
> **Follow-up:** *Is ztunnel an L7 proxy?* — No, it is a deliberately small Rust L4 proxy, which limits its attack surface.

> [!question]- 31. Why are sidecar mesh upgrades hard, and how do you do them safely?
> The proxy image is fixed when a pod is created, so upgrading the data plane means recreating every meshed pod. That is a rolling restart of the whole fleet, including the services nobody likes to restart.
>
> The safe approach in Istio is a revision-based canary of the control plane:
>
> 1. Install the new istiod as a separate revision next to the old one.
> 2. Move one low-risk namespace to it, using `istio.io/rev` or, better, a revision tag.
> 3. Restart its workloads and check `istioctl proxy-status` and metrics.
> 4. Move more namespaces in waves.
> 5. Remove the old revision when no proxy uses it.
>
> ```bash
> istioctl tag set canary --revision <new-revision>
> kubectl label namespace shop istio.io/rev=canary istio-injection- --overwrite
> kubectl rollout restart deployment -n shop
> ```
>
> Rollback is relabelling back and restarting.
>
> Prerequisites: PodDisruptionBudgets, correct readiness probes and graceful shutdown. Data plane proxies may lag the control plane within the supported skew but should not be newer. Upgrade gateways too, and keep up, since skipping many versions is not supported.
>
> **Follow-up:** *What about CRDs?* — They are cluster-wide and shared by revisions, so check compatibility and deprecations first.

> [!question]- 32. What are the startup and shutdown ordering problems with sidecars?
> Traditionally the app and proxy are peer containers with no ordering guarantee.
>
> - **Startup:** the app starts before Envoy is ready, and its first outbound calls fail with connection refused. Istio offers `holdApplicationUntilProxyStarts`.
> - **Shutdown:** the proxy exits while the app is still finishing requests or flushing data. You tune drain duration or exit on zero active connections.
> - **Jobs:** the app container completes but the proxy keeps running, so the Job never finishes. The old workaround is calling the proxy's `/quitquitquit` endpoint.
> - **Init containers:** their network calls can fail, because redirection is set up but Envoy is not running yet.
>
> Kubernetes native sidecars solve most of this. An init container with `restartPolicy: Always` starts before the app containers, stays running, and is stopped after them; it does not block Job completion. The feature is enabled by default from Kubernetes 1.29 and stable in 1.33, and Istio injects the proxy that way by default since 1.27 for eligible pods.
>
> Ambient avoids these problems for L4 because there is no per-pod proxy.
>
> **Follow-up:** *Where does the init-container issue remain?* — Init containers ordered before the native sidecar still run without it.

> [!question]- 33. Sidecars use a lot of memory and istiod is busy. Why, and what do you do?
> By default every sidecar receives configuration for every service and endpoint visible in the mesh. Memory per proxy grows with cluster size, and each change is pushed to everyone, so cost grows roughly with proxies times services.
>
> The fix is to scope what each proxy knows with the `Sidecar` resource:
>
> ```yaml
> apiVersion: networking.istio.io/v1
> kind: Sidecar
> metadata:
>   name: default
>   namespace: shop
> spec:
>   egress:
>     - hosts:
>         - "./*"
>         - "istio-system/*"
>         - "shared/*"
> ```
>
> Also use `exportTo` on services and mesh resources, and discovery selectors so istiod ignores irrelevant namespaces.
>
> The risk is that an undeclared dependency becomes unknown to the proxy. With `ALLOW_ANY` it silently passes through without mesh routing features; with `REGISTRY_ONLY` it fails. So derive the dependency list from real traffic metrics first.
>
> Then measure: proxy memory, push time, push size, and config via `istioctl proxy-config`.
>
> **Follow-up:** *Also control CPU?* — Set realistic requests; proxy CPU follows request rate and payload more than config size.

> [!question]- 34. A meshed call returns 503. How do you read what happened?
> Look at Envoy's access log on both sides and read the response flag, which tells you why the proxy produced that status.
>
> | Flag | Meaning |
> |---|---|
> | `NR` | No route configured |
> | `NC` | No cluster found |
> | `UH` | No healthy upstream |
> | `UF` | Upstream connection failure (often TLS or network) |
> | `UC` | Upstream connection terminated |
> | `UO` | Circuit breaker overflow |
> | `URX` | Retry limit exceeded |
> | `UT` | Upstream request timeout (usually a 504) |
> | `DC` | Downstream (client) disconnected |
>
> ```bash
> kubectl logs <pod> -c istio-proxy -n <ns>
> istioctl proxy-config clusters <pod> -n <ns>
> istioctl proxy-config endpoints <pod> -n <ns>
> istioctl proxy-config routes <pod> -n <ns>
> ```
>
> Access logging may need to be enabled. A 503 with no flag in the client log, and an entry in the server log, usually came from the application itself. No server-side entry means the request never arrived: think routing, endpoints, mTLS mismatch or NetworkPolicy.
>
> **Follow-up:** *Common cause of sporadic `UC`?* — The application closes idle keep-alive connections before the proxy does.

> [!question]- 35. What does `istioctl analyze` catch, and what does it miss?
> It is static analysis of mesh and Kubernetes configuration, either from the live cluster or from files.
>
> ```bash
> istioctl analyze -A
> istioctl analyze --use-kube=false ./manifests/
> ```
>
> It catches things such as a `VirtualService` referring to a missing host, subset or gateway, namespaces without injection enabled, pods missing the proxy, conflicting policies and deprecated settings.
>
> It does not prove the system works. It will not tell you that an application retries on its own, that a policy is too permissive by design, that a timeout is wrong for the workload, or that certificates cannot be fetched because of a firewall. Checking files offline also lacks knowledge of what exists in the cluster.
>
> So I use layers:
>
> 1. `analyze` in CI and against the cluster.
> 2. `proxy-status` to confirm config reached the proxies.
> 3. `proxy-config` to see what a specific proxy actually holds.
> 4. Access logs and metrics to see what it does.
>
> **Follow-up:** *Why look at proxy-config if the YAML is right?* — Another resource may override or conflict with it, or the update may have been rejected.

> [!question]- 36. How can a workload end up silently outside the mesh, and how do you prevent it?
> Injection is done by a mutating admission webhook at pod creation, and several things can skip it:
>
> - the namespace lacks the injection or revision label;
> - the pod opts out with `sidecar.istio.io/inject: "false"`;
> - the pod uses `hostNetwork`;
> - the webhook failed open, or was removed, when the pod was created;
> - pods were created before the label was added;
> - ports or IP ranges are excluded from redirection with annotations;
> - in ambient, the namespace or pod is not enrolled.
>
> Nothing errors. In permissive mode traffic still works, so the gap is invisible.
>
> Controls:
>
> - STRICT mTLS, so unmeshed clients are rejected by meshed servers. This does not protect an unmeshed server, which accepts anything.
> - Admission policy (Kyverno, Gatekeeper or ValidatingAdmissionPolicy) restricting opt-outs.
> - NetworkPolicy as a second boundary.
> - A periodic check comparing pods against `istioctl proxy-status`, plus alerts on non-mTLS traffic.
>
> **Follow-up:** *Does Istio's webhook fail open by default?* — Istio's injector normally uses `failurePolicy: Fail`; verify your installation, and remember selectors still decide what it sees.

> [!question]- 37. How do you propagate trace context, and why can't the mesh do it for you?
> The application must copy trace headers from the incoming request to every outgoing request it makes while handling it.
>
> The proxy sees an inbound request and, separately, several outbound connections from the same pod. It has no way of knowing which outbound call belongs to which inbound request, because that link exists only inside the process.
>
> Headers to forward are the W3C `traceparent` and `tracestate`, or B3 headers (`x-b3-traceid`, `x-b3-spanid`, `x-b3-sampled` and so on), depending on configuration. Envoy also uses `x-request-id`. OpenTelemetry instrumentation libraries do this automatically, often without code changes through auto-instrumentation agents.
>
> Without propagation you get many disconnected two-span traces instead of one request tree.
>
> The mesh spans also describe only the network hop. To see time spent in a database query or a function you need application spans.
>
> **Follow-up:** *What about asynchronous work through a queue?* — The application has to put the context in message headers; the proxy does not understand that link.

> [!question]- 38. Explain SPIRE's node attestation and workload attestation.
> They are two stages that answer different questions.
>
> **Node attestation:** is this machine or node what it claims to be? The SPIRE Agent presents platform evidence to the SPIRE Server. On AWS that is the signed instance identity document. In Kubernetes it is typically a projected service account token of the agent pod (`k8s_psat`), which the server validates with the API server. The agent then receives its own SVID.
>
> **Workload attestation:** which process is asking? A workload connects to the agent's local Unix socket. The agent gets the caller's PID from the kernel and gathers facts about it: UID, GID and binary path for Unix; namespace, service account, pod labels and image for Kubernetes, via the kubelet. Those facts are matched against registration entries, and matching SVIDs are returned.
>
> The important property is that the workload presents no secret. The platform's own observation is the evidence, which solves the "secret zero" problem of getting the first credential.
>
> The trust has not vanished: it now rests on the platform, the node and the agent. Root on a node can impersonate any workload that node is entitled to.
>
> **Follow-up:** *Why two stages?* — So a server only issues identities to workloads via nodes it already trusts.

> [!question]- 39. What is a SPIRE registration entry, and why does selector design matter?
> A registration entry maps a set of selectors to a SPIFFE ID, under a parent that says which agents or nodes may issue it.
>
> ```bash
> spire-server entry create \
>   -parentID spiffe://example.org/k8s-node \
>   -spiffeID spiffe://example.org/ns/production/sa/payment-service \
>   -selector k8s:ns:production \
>   -selector k8s:sa:payment-service
> ```
>
> Here `k8s-node` is assumed to be a node alias entry covering the cluster's agents. In Kubernetes, the SPIRE Controller Manager usually creates entries from `ClusterSPIFFEID` resources instead of manual commands.
>
> All selectors in an entry must match. So each extra selector narrows who qualifies.
>
> If the entry only says `k8s:ns:production`, every workload in that namespace receives the payment service's identity, including something deployed later by another team or an attacker who can create a pod there.
>
> Choose selectors that are hard to forge for the threat model: namespace plus service account at least, possibly image digest. Pod labels are weak if many people can set them. Also restrict who can create pods with that service account, because RBAC is now part of your identity system.
>
> **Follow-up:** *Can a workload match several entries?* — Yes, and it receives several SVIDs.

> [!question]- 40. How does the SPIFFE Workload API handle rotation, and how does it relate to a mesh?
> The Workload API is a gRPC interface on a local Unix domain socket. A workload opens a stream and receives its SVID, private key and the trust bundles. The agent pushes new ones before expiry, so the workload does not poll or restart. The stream also delivers bundle updates, and if a workload loses its entitlement the agent simply stops issuing it new SVIDs.
>
> The application has to use it correctly: use a library such as go-spiffe that reloads in place. A program that reads a certificate once at startup will fail when it expires. For software that only reads files, `spiffe-helper` can write and refresh them on disk.
>
> In a mesh, the proxy consumes identity for the application. Note the interface detail: Envoy gets certificates through SDS. Istio's `istio-agent` serves SDS itself, and for SPIRE integration the SPIRE Agent exposes an SDS-compatible socket that Envoy uses instead. The application never sees either.
>
> Short lifetimes bound the damage of a stolen key, but they make the issuer an availability dependency: if the SPIRE Server is down longer than the renewal window, identities expire.
>
> **Follow-up:** *How do you size TTL?* — Long enough to survive a realistic issuer outage, short enough to limit exposure.

> [!question]- 41. What is SPIFFE trust domain federation, and how does it relate to multi-cluster?
> Federation lets two independent trust domains verify each other's identities by exchanging trust bundles. Each keeps its own root, its own registration entries and its own control plane. Only public verification material is shared, never private keys or administrative access.
>
> ```
> example-a.org  <--- exchange public bundles --->  example-b.org
> ```
>
> Bundles are served from a bundle endpoint and refreshed automatically, so root rotation does not break the relationship.
>
> Federation gives authentication only. After verifying that a caller is `spiffe://example-b.org/...`, you still have to authorize it, and you should name specific IDs, not trust the whole domain. Trusting a domain means trusting its attestation hygiene.
>
> For multi-cluster Istio within one organization, the usual approach is simpler: all clusters use intermediate CAs under a common root, so certificates verify everywhere. You also need service discovery across clusters and network connectivity, directly or through east-west gateways.
>
> Use federation when the domains are separately owned and should stay that way.
>
> **Follow-up:** *Two clusters with self-signed Istio roots?* — mTLS between them fails verification; plan the shared root before you need it.

## Scenario

> [!question]- 42. After enabling STRICT mTLS, some clients start failing. How do you diagnose it?
> First restore service if it is critical: set PERMISSIVE on the affected scope, then investigate.
>
> 1. **Identify the failing callers.** Before and after the change, query destination metrics for `connection_security_policy` other than `mutual_tls`. The client usually sees a connection reset or a 503 with `UF`.
> 2. **Is the client meshed?** Check `istioctl proxy-status` and the pod's containers, or ambient enrollment. Unmeshed callers cannot speak the mesh's mTLS. Fix by injecting and restarting them.
> 3. **Is the client outside the cluster?** A load balancer or external monitor connecting directly. Route it through the ingress gateway, or add a port-level exception.
> 4. **Is the client meshed but sending plaintext?** Look for a `DestinationRule` with `tls.mode: DISABLE`, or excluded outbound ports.
> 5. **Is it a scraper?** Prometheus hitting an application metrics port directly is a common one. Use Istio metrics merging or give Prometheus mesh certificates.
>
> ```bash
> istioctl x describe pod <server-pod> -n <ns>
> ```
>
> This shows the effective policy and matching rules.
>
> Kubelet probes are normally not the problem because Istio rewrites HTTP probes.
>
> Prevention: inventory plaintext traffic over a full cycle before switching, move namespace by namespace, and document each exception with an owner.

> [!question]- 43. A downstream service slowed down and then collapsed under several times its normal traffic. What happened?
> My first hypothesis is retry amplification.
>
> 1. **Measure it.** Compare requests arriving at the failing service with requests entering the system. If edge traffic is flat and the callee's rate is several times higher, the extra load is retries.
> 2. **Find the layers.** Check mesh retries in `VirtualService` objects, remembering Istio's default of 2 retries even with none configured. Check application HTTP clients, SDK defaults, and retries at the gateway or load balancer.
> 3. **Walk the chain.** Retries at several hops multiply.
> 4. **Check Envoy statistics** for upstream retries and the `URX` flag.
>
> Immediate mitigation: set `attempts: 0` on that route, shed load with connection pool limits, and if needed rate limit at the edge. Scaling up alone may not keep up.
>
> Then fix the original slowness, which is a separate cause.
>
> Prevention:
>
> - retries at exactly one layer;
> - retry only idempotent operations;
> - per-try and total timeouts, with shorter budgets deeper in the chain;
> - retry budgets, backoff with jitter;
> - circuit breaking and outlier detection;
> - a load test that injects failures, using mesh fault injection.
>
> Apply mitigation through your normal change process, since a bad `VirtualService` can make things worse.

> [!question]- 44. You applied a VirtualService canary, but 100 percent of traffic still goes to v1. Why?
> Work from config to proxy.
>
> 1. **Run `istioctl analyze`** for missing hosts or subsets.
> 2. **Is the caller meshed?** Routing is applied by the calling proxy. An unmeshed client goes through the plain Service.
> 3. **Does the host match?** A short name resolves relative to the resource's namespace. A `VirtualService` in another namespace may refer to a different host. Use the FQDN. For external traffic it must list the gateway in `gateways`.
> 4. **Is the port treated as HTTP?** If it is opaque TCP, `http` rules are ignored.
> 5. **Is there a conflicting rule?** Two `VirtualService` objects for one host in sidecar mode, or an earlier match that catches everything.
> 6. **Did the config arrive?** `istioctl proxy-status`, then:
>
> ```bash
> istioctl proxy-config routes <caller-pod> -n <ns> -o json
> ```
>
> Check that the weighted clusters are present. A `Sidecar` or `exportTo` restriction can hide the rule.
>
> 7. **Ambient?** L7 rules need a waypoint, and the namespace or service must be set to use it.
>
> Also check sample size: with long-lived connections in L4 handling or very little traffic, 10 percent may look like zero.
>
> Prevention: validate in CI and verify the split with metrics as part of the rollout.

> [!question]- 45. istiod has been down for two hours. What is your plan?
> First, assess impact. Existing traffic should still flow, but endpoint data is frozen and new pods may not be created.
>
> Immediately:
>
> - Freeze deployments, pause node drains and, where possible, scale-down operations.
> - Check certificate expiry on a few workloads to learn the deadline: `istioctl proxy-config secret <pod>`.
>
> Diagnose:
>
> 1. `kubectl get pods,deploy -n istio-system` and events: pending, crash looping, OOMKilled?
> 2. Logs of the previous container instance.
> 3. Was it an OOM from config growth or a churn storm? A bad upgrade? Expired CA certificate? Node or quota problem?
> 4. Is it up but unreachable? Check endpoints, NetworkPolicy and ports 15012 and 15017.
>
> Fix according to the cause: more memory and replicas, roll back the upgrade, or renew the CA. If pod creation is blocked by the webhook and something critical must start, changing the webhook failure policy lets pods start unmeshed, which STRICT peers will reject, so it is a last resort with security sign-off.
>
> After recovery, watch for a reconnect surge and confirm with `proxy-status`. Restart proxies whose certificates expired.
>
> Prevention: multiple replicas, HPA, PodDisruptionBudget, scoped config, and alerts on istiod health and certificate expiry.

> [!question]- 46. p99 latency rose after adopting the mesh. How do you investigate?
> Do not assume the mesh is guilty; measure each segment.
>
> 1. **Compare** source-reported and destination-reported latency for the edge, plus application-side timing. A gap between source and destination points at the network or client proxy; a gap between destination proxy and app timing points at the app or server proxy.
> 2. **Check proxy CPU throttling.** A low CPU limit on the sidecar is a very common cause of tail latency. Look at `container_cpu_cfs_throttled_periods_total` for `istio-proxy`.
> 3. **Check concurrency and config size** of the proxy, and memory pressure.
> 4. **Count hops.** Ten sequential calls each adding a few milliseconds is visible. A waypoint in another zone adds more.
> 5. **Look for behavior changes:** retries hiding failures as latency, load balancing algorithm differences, locality, protocol misdetection, connection reuse.
> 6. **Check telemetry extras:** full access logging, high trace sampling, heavy Wasm or Lua filters.
>
> To confirm, run the same load test meshed and unmeshed in staging.
>
> Fixes: raise or remove proxy CPU limits, scope configuration, reduce telemetry, parallelize or shorten call chains, or move to ambient for services needing only L4.
>
> Prevention: baseline latency before rollout so there is something to compare with.

> [!question]- 47. A Kubernetes Job in a meshed namespace never completes. Why, and what do you do?
> The job container has finished, but the sidecar is still running, so the pod does not reach a terminal state.
>
> Confirm it:
>
> ```bash
> kubectl get pod <pod> -n <ns> \
>   -o jsonpath='{.status.containerStatuses[*].state}'
> ```
>
> You will see the application terminated with exit code 0 and `istio-proxy` still running. CronJobs then pile up, or get skipped if `concurrencyPolicy: Forbid`.
>
> Options, best first:
>
> 1. **Native sidecars** (the default since Istio 1.27; check the setting and version). The proxy is an init container with `restartPolicy: Always`, and Kubernetes stops it when the job finishes.
> 2. **Ambient mode**, where there is no proxy container.
> 3. **Ask the proxy to exit** at the end of the script: `curl -XPOST http://localhost:15020/quitquitquit`. It needs a shell or HTTP client, and it must run on failure paths too.
> 4. **Disable injection** for the Job. This is simple but the Job loses mesh identity and will be rejected by STRICT servers.
>
> Related symptom: a Job that fails instantly on its first call because the proxy was not ready yet, fixed by `holdApplicationUntilProxyStarts` or native sidecars.
>
> Add an `activeDeadlineSeconds` as a safety net and alert on long-running Jobs.

> [!question]- 48. An audit asks you to prove all service-to-service traffic is encrypted and authenticated. What do you check?
> I would show configuration, runtime evidence and the gaps.
>
> **Configuration:**
>
> ```bash
> kubectl get peerauthentication -A
> kubectl get destinationrule -A -o yaml   # look for tls mode DISABLE
> ```
>
> Check for PERMISSIVE or DISABLE at namespace, workload and port level, since they override mesh-wide STRICT.
>
> **Coverage:** every workload is actually in the mesh: no opt-out annotations, excluded ports or IP ranges, `hostNetwork` pods, or namespaces without injection.
>
> **Runtime:** destination metrics grouped by `connection_security_policy`, for HTTP and TCP, over a long window.
>
> **Scope honestly:** traffic to external services and databases, traffic from unmeshed workloads to unmeshed servers (which mesh metrics may not show at all), UDP, and the loopback hop between app and proxy are not covered by mesh mTLS.
>
> **Authentication versus authorization:** mTLS proves identity; show `AuthorizationPolicy` default-deny if the control requires restriction. Also show CA custody, certificate lifetime and rotation.
>
> Then enforce continuously with admission policy and alerts, so the answer stays true.
>
> Whether this satisfies a specific regulation is for the compliance team to confirm.

> [!question]- 49. A new service in a namespace was able to call the payments API although it should not. How do you investigate?
> Treat it as a security incident: preserve logs first, then close the gap.
>
> 1. **Who was the caller?** Take the principal from the destination proxy's access logs or metrics.
> 2. **Was it authenticated at all?** An empty principal means plaintext, so check for PERMISSIVE.
> 3. **Which policies apply to payments?** No ALLOW policy means everything is allowed. Or a broad rule such as a whole namespace or `principals: ["*"]`.
> 4. **Did it share an identity?** If the new service runs under the same service account as an allowed one, policy cannot tell them apart. The same happens with SPIRE when a selector matches too broadly, such as namespace only.
> 5. **Was policy enforced?** Check that the payments pod has a proxy, the policy selector matches its labels, and the port is not excluded. In ambient, check where the policy is attached.
>
> Fix: a default-deny policy, explicit allows naming specific principals, one service account per workload, STRICT mTLS, narrow selectors, and NetworkPolicy as a second layer.
>
> Then review RBAC: anyone able to create pods with an allowed service account can assume that identity.
>
> Prevention: policy checks in CI and admission, and alerts on denied and unexpected source principals.

> [!question]- 50. A routine proxy security patch must go to a fleet of 3,000 meshed pods. How do you roll it out?
> With sidecars this is a fleet-wide restart, so I plan it as a production change.
>
> 1. **Assess urgency.** Is the vulnerability reachable in our configuration? That sets the pace.
> 2. **Check readiness:** PodDisruptionBudgets, readiness probes, graceful shutdown, spare cluster capacity for surge pods, and services with a single replica.
> 3. **Gateways first** if they are exposed to untrusted traffic.
> 4. **Install the patched control plane** as a new revision (or patch in place for a small patch release, depending on your practice).
> 5. **Restart in waves:** test, low-risk production namespaces, then the rest, with a bake time and automatic stop on error rate or latency.
> 6. **Track progress** with `istioctl proxy-status`, which shows each proxy's version, until no old one remains. Remember Jobs, rarely deployed services and StatefulSets.
> 7. **Rollback:** point the revision tag back and restart the affected wave.
>
> Rate matters: restarting too many at once overloads istiod, the scheduler and image pulls.
>
> In ambient, you would upgrade ztunnel node by node and waypoints separately, without restarting applications, though connections through ztunnel are still disrupted, so drain nodes where that matters.
>
> Prevention of future pain: automate the waves and upgrade regularly.

> [!question]- 51. You are asked to design mesh adoption for 80 services written in four languages. What do you propose?
> I would start with requirements, then roll out one capability at a time.
>
> 1. **Define goals:** for example mTLS and identity, golden signals, and canaries. If only one is needed, evaluate simpler options.
> 2. **Choose** a mesh and mode by those goals: Linkerd or Istio ambient if L4 security and metrics dominate; Istio with sidecars or waypoints if rich L7 control is needed. Prototype and measure overhead.
> 3. **Prepare:** one service account per workload, declared port protocols, PodDisruptionBudgets, a real CA hierarchy, control plane HA and dashboards.
> 4. **Onboard in waves** in permissive mode, starting with non-critical services.
> 5. **Audit application retries and timeouts** as each service joins, so layers do not stack.
> 6. **Enforce STRICT**, then default-deny authorization namespace by namespace.
> 7. **Add traffic features** where teams ask for them.
>
> Operating model: a platform team owns the mesh; service teams own their routes through templates with guardrails; CI runs `istioctl analyze`.
>
> Have an exit path: how to remove a namespace from the mesh, and keep in mind that application TLS you stop testing may no longer work afterwards.
>
> Success measures: percentage of traffic on mTLS, incidents caused by the mesh, latency and resource overhead.
