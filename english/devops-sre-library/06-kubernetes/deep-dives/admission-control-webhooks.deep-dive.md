# Deep Dive: Admission Control & Webhooks

> **Scope:** the admission stage of the API request pipeline — built-in admission plugins,
> mutating/validating webhooks, in-process CEL policies (ValidatingAdmissionPolicy,
> MutatingAdmissionPolicy), policy engines (Gatekeeper, Kyverno), and how all of it fails.
> Tier 1 context: [`../kubernetes.md`](../kubernetes.md#control-plane-architecture). For the
> full request lifecycle and API Priority & Fairness see
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md);
> for Pod Security Admission see [`pod-security-standards.deep-dive.md`](pod-security-standards.deep-dive.md);
> for CIS-level hardening of admission see
> [`kubernetes-security-hardening-cis.deep-dive.md`](kubernetes-security-hardening-cis.deep-dive.md).

## Table of Contents

- [The Full Request Processing Pipeline](#the-full-request-processing-pipeline)
- [Built-in Admission Plugins](#built-in-admission-plugins)
- [Webhook Mechanics on the Wire](#webhook-mechanics-on-the-wire)
- [WebhookConfiguration Field Reference](#webhookconfiguration-field-reference)
- [Ordering, Parallelism and Reinvocation](#ordering-parallelism-and-reinvocation)
- [failurePolicy and the Self-Inflicted Outage](#failurepolicy-and-the-self-inflicted-outage)
- [Scoping Webhooks Safely](#scoping-webhooks-safely)
- [TLS, Certificates and Network Reachability](#tls-certificates-and-network-reachability)
- [Latency and Its Compounding Effect](#latency-and-its-compounding-effect)
- [ValidatingAdmissionPolicy and CEL](#validatingadmissionpolicy-and-cel)
- [MutatingAdmissionPolicy](#mutatingadmissionpolicy)
- [OPA Gatekeeper and Kyverno](#opa-gatekeeper-and-kyverno)
- [Writing a Webhook Server Correctly](#writing-a-webhook-server-correctly)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Edge Cases](#edge-cases)
- [Interview / Review Questions](#interview--review-questions)

---

## The Full Request Processing Pipeline

Every API request that creates/modifies/deletes an object passes through a strictly ordered
pipeline before being persisted to etcd.

```
client ──HTTPS──► kube-apiserver
   │
   ├─ 1. Authentication        who?            fail → 401
   ├─ 2. API Priority&Fairness  queue/shed      fail → 429
   ├─ 3. Authorization (RBAC)   may they?       fail → 403
   ├─ 4. Mutating admission     built-in plugins ──► MutatingAdmissionPolicy (CEL)
   │                            ──► MutatingAdmissionWebhook (serial, ordered)
   ├─ 5. Schema validation      OpenAPI / strategy.Validate   fail → 422
   ├─ 6. Validating admission   built-in plugins (PodSecurity, ResourceQuota, ...)
   │                            ──► ValidatingAdmissionPolicy (CEL, in-process)
   │                            ──► ValidatingAdmissionWebhook (parallel)
   └─ 7. Persist to etcd        optimistic concurrency         fail → 409
```

- **Authentication** — establishes *who* is making the request (client cert, bearer token, OIDC
  token, etc.); produces a username, UID and groups, nothing more.
- **Authorization (RBAC or other authorizer)** — determines *whether* that identity can perform
  this verb on this resource; a binary allow/deny from Role/ClusterRoleBindings (or Node,
  webhook, ABAC authorizers).
- **Mutating admission** — built-in mutating plugins and webhooks can **modify** the object
  before it is persisted: inject sidecars, set defaults, add labels.
- **Schema validation** — the (possibly mutated) object is validated against the resource's
  OpenAPI schema and the type's validation strategy: structure, required fields, types.
- **Validating admission** — plugins and webhooks that can only **accept or reject**; no
  further mutation is permitted, by design.
- **Persist** — only after surviving every prior stage is the object written to etcd.

```bash
kubectl get validatingwebhookconfigurations
kubectl get mutatingwebhookconfigurations
kubectl get validatingwebhookconfigurations <name> -o yaml    # failurePolicy, rules, timeoutSeconds
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings
```

> **Key insight:** mutation runs strictly before validation so that validation examines exactly
> what will be persisted. If validation ran first, a later mutation could turn an accepted
> object into one that would have failed validation in its final form.

- **Authorization precedes admission** — a webhook can never *grant* access; it can only
  further restrict or mutate an already-authorized request.
- **Admission applies to writes only** — `CREATE`, `UPDATE`, `DELETE`, `CONNECT`
  (`pods/exec`, `pods/attach`, `pods/portforward`). `GET`/`LIST`/`WATCH` never hit admission.
- **Quota is evaluated after mutation** — an injected sidecar's requests count against
  `ResourceQuota`.

**Gotcha:** `kubectl auth can-i` answers only stage 3. A request can be authorized and still be
rejected by admission — "RBAC says yes but it fails" is almost always an admission controller.

---

## Built-in Admission Plugins

Compiled-in plugins, enabled with `--enable-admission-plugins` and
`--disable-admission-plugins` on kube-apiserver. A default set is on even if you pass nothing.

| Plugin | Phase | What it does | Default on |
|---|---|---|---|
| `NamespaceLifecycle` | Validating | Rejects creates in terminating/non-existent namespaces; protects `default`, `kube-system`, `kube-public` | Yes |
| `LimitRanger` | Both | Applies `LimitRange` defaults; rejects out-of-range requests/limits | Yes |
| `ServiceAccount` | Mutating | Sets `serviceAccountName: default`, mounts projected token | Yes |
| `DefaultStorageClass` | Mutating | Fills `storageClassName` on PVCs without one | Yes |
| `DefaultTolerationSeconds` | Mutating | Adds `not-ready`/`unreachable` NoExecute tolerations, 300s | Yes |
| `Priority` | Mutating | Resolves `priorityClassName` to `spec.priority` | Yes |
| `RuntimeClass` | Mutating | Adds `spec.overhead` from the RuntimeClass | Yes |
| `PodSecurity` | Validating | Enforces Pod Security Standards per namespace label (GA 1.25) | Yes |
| `ResourceQuota` | Validating | Enforces namespace quota — should be last in the chain | Yes |
| `NodeRestriction` | Validating | Kubelet may modify only its own Node and pods bound to it | Not by default; kubeadm and managed providers enable it |
| `StorageObjectInUseProtection` | Mutating | Adds `kubernetes.io/pvc-protection` / `pv-protection` finalizers | Yes |
| `TaintNodesByCondition` | Mutating | Taints new Nodes `not-ready` until kubelet reports ready | Yes |
| `MutatingAdmissionWebhook` | Mutating | Calls mutating webhooks | Yes |
| `ValidatingAdmissionWebhook` | Validating | Calls validating webhooks | Yes |
| `ValidatingAdmissionPolicy` | Validating | Evaluates CEL policies in-process | Yes (GA 1.30) |
| `AlwaysPullImages` | Mutating | Forces `imagePullPolicy: Always` (multi-tenant image theft defence) | No |
| `EventRateLimit` | Validating | Rate-limits Event writes (alpha, needs config file) | No |

```bash
# kubeadm static pod — see what is actually enabled
grep -- '--enable-admission-plugins' /etc/kubernetes/manifests/kube-apiserver.yaml
kube-apiserver -h | grep -A3 'enable-admission-plugins'   # prints the default-on list for that version
```

- **Managed control planes (EKS, GKE, AKS)** — you cannot change the built-in plugin list; only
  webhooks and CEL policies are under your control.
- **Order of built-ins is fixed** in code since 1.10; the order of the flag value does not
  matter.

**Gotcha:** `NodeRestriction` is what stops a compromised node's kubelet credential from
relabelling *other* nodes or reading arbitrary secrets via pod binding — check it is on for
self-managed clusters.

---

## Webhook Mechanics on the Wire

For each matching webhook the API server sends an `AdmissionReview` via HTTPS POST, containing
the object, the operation, the requester's identity and, for `UPDATE`/`DELETE`, the old object.

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "request": {
    "uid": "705ab4f5-6393-11e8-b7cc-42010a800002",
    "kind":     { "group": "", "version": "v1", "kind": "Pod" },
    "resource": { "group": "", "version": "v1", "resource": "pods" },
    "subResource": "",
    "requestKind":     { "group": "", "version": "v1", "kind": "Pod" },
    "requestResource": { "group": "", "version": "v1", "resource": "pods" },
    "name": "web-7d4b9",
    "namespace": "shop",
    "operation": "CREATE",
    "userInfo": { "username": "system:serviceaccount:kube-system:replicaset-controller",
                  "groups": ["system:serviceaccounts", "system:authenticated"] },
    "object":    { "...": "the full Pod being created (after earlier mutations)" },
    "oldObject": null,
    "dryRun": false,
    "options": { "kind": "CreateOptions", "apiVersion": "meta.k8s.io/v1" }
  }
}
```

The webhook answers with the same `uid` and either allows (optionally with a patch) or denies.

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "response": {
    "uid": "705ab4f5-6393-11e8-b7cc-42010a800002",
    "allowed": true,
    "patchType": "JSONPatch",
    "patch": "W3sib3AiOiAiYWRkIiwgInBhdGgiOiAiL3NwZWMvY29udGFpbmVycy8tIiwgInZhbHVlIjogey4uLn19XQ==",
    "warnings": ["image tag :latest is discouraged"],
    "auditAnnotations": { "policy-version": "2026-11-01" }
  }
}
```

A denial carries an HTTP-style status the client sees verbatim:

```json
{ "response": { "uid": "...", "allowed": false,
  "status": { "code": 403, "message": "container web has no memory limit" } } }
```

| Response field | Purpose | Notes |
|---|---|---|
| `uid` | Correlates with request | Must echo the request uid, or the call is treated as an error |
| `allowed` | Accept/reject | Required |
| `patch` + `patchType` | Mutation | Base64 JSON Patch (RFC 6902); `JSONPatch` is the only supported type |
| `status.code` / `.message` | Rejection detail | Surfaced as `admission webhook "x" denied the request: <message>` |
| `warnings` | Non-blocking messages | Since 1.19; shown by kubectl as `Warning:`; max 120 chars each recommended |
| `auditAnnotations` | Keys added to the audit event | Prefixed with the webhook name |

- **`requestKind` vs `kind`** — with `matchPolicy: Equivalent`, a request to
  `apps/v1beta1` may be converted and sent as `apps/v1`; `requestKind` shows what the client
  actually sent.
- **Sidecar injection** is just a patch — Istio's `istio-sidecar-injector` and Linkerd's proxy
  injector intercept Pod `CREATE` and return an `add` op on `/spec/containers/-`; the original
  manifest never mentions the sidecar.
- **The object is what the controller created, not what you applied** — a webhook on Pods sees
  pods created by the ReplicaSet controller (`userInfo` = the controller's SA), not your
  Deployment.

```json
[
  { "op": "add", "path": "/metadata/labels/team", "value": "payments" },
  { "op": "add", "path": "/spec/containers/-", "value": { "name": "proxy", "image": "envoy:v1.31" } }
]
```

**Gotcha:** JSON Patch `add` on `/metadata/labels/team` fails if `/metadata/labels` does not
exist. Webhooks must emit `{"op":"add","path":"/metadata/labels","value":{...}}` when the map
is absent — a classic bug that only shows on objects created without any labels.

---

## WebhookConfiguration Field Reference

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: pod-policy.example.com
  annotations:
    cert-manager.io/inject-ca-from: policy-system/policy-webhook-cert   # CA injector fills caBundle
webhooks:
  - name: pods.policy.example.com              # must be fully qualified, unique in the config
    admissionReviewVersions: ["v1"]            # required in v1
    sideEffects: None                          # None | NoneOnDryRun
    failurePolicy: Fail                        # Fail (v1 default) | Ignore
    matchPolicy: Equivalent                    # Equivalent (v1 default) | Exact
    timeoutSeconds: 5                          # 1-30, v1 default 10
    clientConfig:
      service: { namespace: policy-system, name: policy-webhook, path: /validate, port: 443 }
      caBundle: <base64 PEM>
    rules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers"]
        operations: ["CREATE", "UPDATE"]
        scope: Namespaced                      # Cluster | Namespaced | "*"
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: [kube-system, policy-system] }
    objectSelector:
      matchExpressions:
        - { key: policy.example.com/skip, operator: DoesNotExist }
    matchConditions:                           # CEL pre-filter; beta 1.28, GA 1.30
      - name: not-node-users
        expression: "!request.userInfo.username.startsWith('system:node:')"
```

| Field | Values / default (admissionregistration v1) | Why it matters |
|---|---|---|
| `failurePolicy` | `Fail` default (was `Ignore` in v1beta1) | Decides availability vs enforcement on webhook error |
| `timeoutSeconds` | 1–30, default 10 (was 30 in v1beta1) | Counts against the client's request timeout |
| `sideEffects` | `None`, `NoneOnDryRun` | Others (`Some`, `Unknown`) forbidden in v1; webhooks with side effects break `--dry-run=server` |
| `matchPolicy` | `Equivalent` default | Catches requests via other API versions of the same resource |
| `reinvocationPolicy` | `Never` default, `IfNeeded` (mutating only) | Re-calls the webhook if later mutations changed the object |
| `rules[].scope` | `*` default | `Cluster` matches only cluster-scoped objects |
| `namespaceSelector` | Label selector on the **Namespace** | For a `Namespace` object itself, matched against its own labels |
| `objectSelector` | Label selector on the object (old and new) | Labels are user-controlled — not a security boundary |
| `matchConditions` | Up to 64 CEL expressions, ANDed | Filters without a network call; errors follow `failurePolicy` |

- **`clientConfig.url`** — alternative to `service`, for out-of-cluster webhooks; must be
  `https`, no user/password, no fragments or query.
- **`kubernetes.io/metadata.name`** — immutable label auto-set on every Namespace since 1.21
  (GA 1.22); the safe way to exclude namespaces by name.

**Gotcha:** `resources: ["pods"]` does **not** match subresources. To police `kubectl exec`
you need `pods/exec` with operation `CONNECT`; to cover ephemeral debug containers you need
`pods/ephemeralcontainers`. Conversely `resources: ["*/*"]` matches everything including
`leases` and `events` — at the default 10s timeout and `Fail` that can take the control plane
down.

---

## Ordering, Parallelism and Reinvocation

```
                 MUTATING (serial)                         VALIDATING (parallel)
obj ─► built-in ─► MAP ─► wh-A ─► wh-B ─► wh-C ─┐         ┌─► VAP (in-process)
                                                ├─schema─►├─► wh-X ─┐
           IfNeeded: if wh-B/wh-C changed obj,  │         ├─► wh-Y ─┼─► all allow? ─► etcd
           wh-A (IfNeeded) is called once more ─┘         └─► wh-Z ─┘   any deny → reject
```

- **Mutating webhooks are serial** — each sees the previous one's output. The API server
  orders them by configuration, then list order within a configuration; the docs explicitly say
  not to rely on any order.
- **Validating webhooks are parallel** — total latency ≈ the slowest one, not the sum.
  They must be side-effect-free because a peer may reject the request anyway.
- **Reinvocation (`reinvocationPolicy: IfNeeded`)** — if any later plugin modifies the object,
  webhooks with `IfNeeded` are called **at most one additional time**. Built-in mutating
  plugins are re-run too.
- **Idempotency is mandatory** — a reinvoked sidecar injector must detect its own sidecar and
  not add a second one.

| Property | Mutating webhook | Validating webhook | ValidatingAdmissionPolicy |
|---|---|---|---|
| Can modify | Yes (JSON Patch) | No | No |
| Execution | Serial | Parallel | In-process, before webhooks |
| Network hop | Yes | Yes | No |
| Reinvocation | Optional, once | n/a | n/a |
| Sees final object | No (later mutators may change it) | Yes | Yes |

**Gotcha:** never *validate* inside a mutating webhook. A later mutator can change the object
after your check — put the check in a validating webhook or VAP so it sees the final form.

---

## failurePolicy and the Self-Inflicted Outage

`failurePolicy: Fail` means that if the webhook is unreachable, times out, returns non-2xx, or
returns an unparsable body, the API request itself is **rejected**.

| | `Fail` | `Ignore` |
|---|---|---|
| Webhook down → | Matching requests rejected | Matching requests admitted unchecked |
| Right for | Security policy, required invariants | Defaulting, labelling, best-effort mutation |
| Failure is | Loud (outage) | Silent (policy gap) |
| Observability | Rejection errors in clients | `apiserver_admission_webhook_fail_open_total` (1.38+; `_count` before) |

- **`Fail`** — the safer choice for security enforcement (a down policy webhook never silently
  allows everything), but a crashed or overloaded webhook can **block all matching operations
  cluster-wide**, including those needed to repair it.
- **`Ignore`** — keeps the cluster available, but enforcement silently stops exactly when the
  infrastructure is unhealthy, which is when you want it strictest.

**The classic deadlock:**

```
webhook Deployment (ns: policy-system) ── all replicas die (bad rollout / node loss)
          │
ReplicaSet controller: CREATE Pod policy-webhook-xyz
          │
apiserver ─► calls webhook (matches pods in all namespaces) ─► no endpoints ─► Fail
          │
          └─► Pod CREATE rejected ─► webhook never comes back ─► loop
```

This pattern has caused real, publicly documented production outages. Mitigations, in order of
effectiveness:

1. **Exclude the webhook's own namespace and `kube-system`** via `namespaceSelector`.
2. **`failurePolicy: Ignore`** for non-security mutators (label injectors, defaulters).
3. **≥ 2 replicas, PDB, anti-affinity, `priorityClassName: system-cluster-critical`** for the
   webhook server.
4. **Short `timeoutSeconds` (2–5s)** so a *hung* webhook doesn't hold requests for 10s each.
5. **Break-glass runbook** — deleting the configuration always works (see below).

```bash
# Break-glass: webhooks are never called for admissionregistration objects themselves
kubectl delete validatingwebhookconfiguration pod-policy.example.com
# or soften instead of deleting
kubectl patch validatingwebhookconfiguration pod-policy.example.com --type=json \
  -p='[{"op":"replace","path":"/webhooks/0/failurePolicy","value":"Ignore"}]'
```

> **Key insight:** admission webhooks are not invoked for `ValidatingWebhookConfiguration`,
> `MutatingWebhookConfiguration`, `ValidatingAdmissionPolicy` or
> `ValidatingAdmissionPolicyBinding` objects — this is what guarantees an admin can always
> remove a broken webhook. GitOps tools (Argo CD self-heal) will put it back, so pause the sync
> first.

**Gotcha:** `Fail` + a rule on `leases` or `nodes` stalls node heartbeats; nodes go `NotReady`
after `node-monitor-grace-period` (40s default; 50s since 1.32) and NoExecute evictions follow
after 300s. A webhook outage becomes a workload outage.

---

## Scoping Webhooks Safely

```yaml
webhooks:
  - name: my-policy.example.com
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "kube-node-lease", "webhook-system"]
    objectSelector:
      matchLabels: { app.kubernetes.io/managed-by: helm }
    matchConditions:
      - name: exclude-leases-and-events
        expression: "!(request.resource.resource in ['leases','events'])"
```

| Scoping tool | Evaluated against | Cost | Security boundary? |
|---|---|---|---|
| `rules` | GVR + operation + scope | Free | Yes |
| `namespaceSelector` | Namespace labels | Free (informer) | Only if tenants can't label namespaces |
| `objectSelector` | Object labels (old + new) | Free | No — object author controls labels |
| `matchConditions` | CEL over request, object, oldObject, authorizer | µs, in-process | Yes, if expression is sound |

- **Exclude system namespaces** — `kube-system`, `kube-node-lease`, and the webhook's own
  namespace.
- **Prefer opt-in for tenants** — `namespaceSelector: {matchLabels: {policy: enforced}}` lets a
  rollout proceed namespace by namespace; opt-out is safer for security-critical policies once
  stable.
- **`matchConditions` can call the authorizer** — e.g.
  `authorizer.group('').resource('pods').namespace(request.namespace).check('admin').allowed()`
  to exempt privileged users without a round-trip.

**Gotcha:** if tenants have `patch` on their own Namespace objects, an opt-out label on the
namespace is a bypass. Either deny namespace label edits (VAP) or switch to an opt-in label
only cluster admins set.

---

## TLS, Certificates and Network Reachability

The API server is the **client**; the webhook is a TLS **server**. Every hop below must work.

```
kube-apiserver (control plane network)
   │  1. resolve service → endpoints (apiserver uses its own endpoint lookup, not CoreDNS)
   │  2. TCP to pod IP:targetPort    ← firewall / SG / NetworkPolicy / overlay reachability
   │  3. TLS: verify cert against caBundle, SAN = <svc>.<ns>.svc
   │  4. POST /validate?timeout=5s
   ▼
webhook pod
```

| Symptom (client error text) | Layer | Typical cause |
|---|---|---|
| `x509: certificate signed by unknown authority` | TLS | `caBundle` stale after cert rotation; CA injector not running |
| `x509: certificate is valid for X, not policy-webhook.policy-system.svc` | TLS | SAN missing the `<svc>.<ns>.svc` name |
| `no endpoints available for service "policy-webhook"` | Endpoints | All pods unready/crashed, selector mismatch |
| `context deadline exceeded` / `Client.Timeout exceeded` | Network or slow server | Blocked port, overloaded webhook |
| `connection refused` | Network | Wrong `targetPort`, server not listening |
| `EOF` / `tls: handshake failure` | TLS | Server speaks HTTP, or TLS version/cipher mismatch |

- **Managed control planes reach nodes through a firewall** — GKE private clusters allow only
  443/10250 from the master range by default; a webhook on 8443/9443 needs an extra firewall
  rule. On EKS the cluster security group must allow the webhook port to the node/pod SG.
- **Overlay CNI on EKS** — if pods use a non-VPC overlay (e.g. Calico/Cilium overlay replacing
  VPC CNI), the managed control plane cannot route to pod IPs; webhook pods need
  `hostNetwork: true` or the CNI's documented workaround.
- **NetworkPolicy** — a default-deny ingress policy in the webhook namespace must allow the
  control plane source range on the webhook port.
- **SAN requirement** — Go's TLS stack ignores CN since Go 1.15; certificates without SANs fail.

```bash
kubectl get validatingwebhookconfiguration pod-policy.example.com \
  -o jsonpath='{.webhooks[0].clientConfig.caBundle}' | base64 -d | openssl x509 -noout -subject -enddate
kubectl -n policy-system get secret policy-webhook-cert -o jsonpath='{.data.tls\.crt}' \
  | base64 -d | openssl x509 -noout -text | grep -A1 'Subject Alternative Name'
kubectl -n policy-system get endpointslices -l kubernetes.io/service-name=policy-webhook
```

**Gotcha:** cert-manager rotates the serving cert (default 90d, renew at 2/3 lifetime) and the
CA injector updates `caBundle`. If the CA itself rotates and the injector is down, every
webhook call fails at once — alert on `caBundle` expiry, not just the leaf.

---

## Latency and Its Compounding Effect

Every matching webhook adds a network round-trip to the operation. Pod `CREATE` is the hottest
admission path in most clusters.

**Worked example — Pod CREATE admission budget:**

| Stage | p99 latency | Serial/parallel |
|---|---|---|
| Mutating: mesh injector | 45 ms | Serial |
| Mutating: Kyverno mutate | 60 ms | Serial |
| Mutating: image digest resolver (calls registry) | 180 ms | Serial |
| Reinvocation of injector (IfNeeded) | 45 ms | Serial |
| Validating: Kyverno validate | 70 ms | Parallel |
| Validating: Gatekeeper | 90 ms | Parallel |
| VAP (CEL) | < 1 ms | In-process |
| **Total admission p99** | **45+60+180+45 + max(70,90) = 420 ms** | |

- **Job fan-out** — a Job with `parallelism: 500` creates pods at the controller-manager's
  client QPS; at ~0.4s admission per pod and ReplicaSet/Job controllers' bounded concurrency,
  pod creation becomes admission-bound long before scheduler-bound.
- **HPA scale-out** — 50 → 200 replicas during a spike waits on admission before any pod is
  even `Pending`.
- **Timeouts add up** — the client's request timeout (kubectl default none, controllers often
  30s–60s) must exceed the *sum* of mutating timeouts.

```bash
kubectl get --raw /metrics | grep -E 'apiserver_admission_webhook_admission_duration_seconds_(bucket|count)' \
  | grep 'name="pods.policy.example.com"'
```

| Metric | Labels | Use |
|---|---|---|
| `apiserver_admission_webhook_admission_duration_seconds` | `name`, `type`, `operation`, `rejected` | Per-webhook latency histogram |
| `apiserver_admission_webhook_rejection_total` (1.38+; `_count` before) | `name`, `error_type` (`calling_webhook_error`, `apiserver_internal_error`, `no_error`), `rejection_code` | Distinguishes policy denials from webhook failures |
| `apiserver_admission_webhook_request_total` | `name`, `code`, `rejected` | Request rate and HTTP codes |
| `apiserver_admission_webhook_fail_open_total` (1.38+; `_count` before) | `name` | `Ignore` webhooks that failed open |
| `apiserver_admission_step_admission_duration_seconds` | `type`, `operation` | Total mutating vs validating time |

**Gotcha:** the image-digest pattern (webhook calls a registry) puts an external dependency in
the Pod create path. A registry slowdown becomes a cluster-wide scale-up slowdown — cache
aggressively and keep such webhooks `Ignore`.

---

## ValidatingAdmissionPolicy and CEL

In-process validation using CEL — no webhook server, no TLS, no network. Alpha 1.26, beta
1.28, **GA 1.30** (`admissionregistration.k8s.io/v1`).

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-limits }
spec:
  failurePolicy: Fail
  paramKind: { apiVersion: v1, kind: ConfigMap }
  matchConstraints:
    resourceRules:
      - apiGroups: ["apps"]
        apiVersions: ["v1"]
        resources: ["deployments"]
        operations: ["CREATE", "UPDATE"]
  variables:
    - name: containers
      expression: "object.spec.template.spec.containers"
  validations:
    - expression: "variables.containers.all(c, has(c.resources.limits) && 'memory' in c.resources.limits)"
      messageExpression: "'deployment ' + object.metadata.name + ' has a container without a memory limit'"
      reason: Invalid
    - expression: "object.spec.replicas <= int(params.data.maxReplicas)"
      message: "replicas above namespace maximum"
  auditAnnotations:
    - key: replicas
      valueExpression: "string(object.spec.replicas)"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: require-limits-prod }
spec:
  policyName: require-limits
  validationActions: [Deny, Audit]          # Deny | Warn | Audit (Deny and Warn are exclusive)
  paramRef:
    name: limits-config
    namespace: policy-system
    parameterNotFoundAction: Deny
  matchResources:
    namespaceSelector:
      matchLabels: { env: prod }
```

| Aspect | Webhook | ValidatingAdmissionPolicy |
|---|---|---|
| Runtime | Separate pod, HTTPS | Inside kube-apiserver |
| Failure modes | Network, TLS, crash, timeout | Expression error, cost limit |
| Latency | ms–100s of ms | µs |
| Expressiveness | Anything (external lookups) | CEL over request/object/params; no external calls |
| Mutation | Yes (mutating webhook) | No (see MutatingAdmissionPolicy) |
| Rollout | Deploy server + config | Apply two objects; `Warn`/`Audit` first |
| Type checking | None until runtime | Expressions type-checked against schema; warnings in `status.typeChecking` |

- **CEL variables** — `object`, `oldObject`, `request`, `params`, `namespaceObject`,
  `authorizer`, `variables`.
- **Cost budget** — each expression has an estimated and runtime cost limit; unbounded loops
  over large lists are rejected at create time.
- **`validationActions`** — `Warn` returns HTTP warnings, `Audit` adds to the audit log; use
  both before `Deny`.

**Gotcha:** on `DELETE`, `object` is `null` and `oldObject` is set. Expressions that
dereference `object` unguarded error out, and with `failurePolicy: Fail` block deletes —
restrict `operations` or guard with `request.operation != 'DELETE'`.

---

## MutatingAdmissionPolicy

CEL-based **mutation** in-process: alpha 1.32, beta 1.34, **GA 1.36**
(`admissionregistration.k8s.io/v1`, on by default). A policy does nothing without a binding.

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata: { name: add-team-label }
spec:
  matchConstraints:
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], resources: ["pods"], operations: ["CREATE"] }
  reinvocationPolicy: IfNeeded
  mutations:
    - patchType: ApplyConfiguration
      applyConfiguration:
        expression: >
          Object{ metadata: Object.metadata{ labels: {"team": namespaceObject.metadata.labels["team"]} } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata: { name: add-team-label }
spec:
  policyName: add-team-label
```

- **Patch types** — `ApplyConfiguration` (server-side-apply merge semantics) and `JSONPatch`.
- **Runs before mutating webhooks** in the mutating phase.
- **Use case** — replaces simple labelling/defaulting webhooks; sidecar injectors with complex
  templating stay as webhooks for now.

**Gotcha:** on control planes older than 1.36 managed providers may not expose it; don't
design a platform around it without checking the provider's enabled API list.

---

## OPA Gatekeeper and Kyverno

Both are admission webhook implementations with declarative policy; both also run a background
**audit** controller that scans existing objects.

```yaml
# Kyverno ValidatingPolicy (CEL; legacy ClusterPolicy no longer executes since Kyverno 1.20)
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: require-resource-limits
spec:
  validationActions: [Deny]           # Deny | Audit | Warn
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    - message: "CPU and memory limits are required"
      expression: >-
        object.spec.containers.all(c,
          c.?resources.?limits.?cpu.hasValue() &&
          c.?resources.?limits.?memory.hasValue())
```

```yaml
# OPA Gatekeeper ConstraintTemplate (Rego) + Constraint
apiVersion: templates.gatekeeper.sh/v1
kind: ConstraintTemplate
metadata:
  name: k8srequiredlabels
spec:
  crd:
    spec:
      names: { kind: K8sRequiredLabels }
      validation:
        openAPIV3Schema:
          type: object
          properties:
            labels: { type: array, items: { type: string } }
  targets:
    - target: admission.k8s.gatekeeper.sh
      rego: |
        package k8srequiredlabels
        violation[{"msg": msg}] {
          required := input.parameters.labels
          provided := input.review.object.metadata.labels
          missing := required[_]
          not provided[missing]
          msg := sprintf("missing required label: %v", [missing])
        }
---
apiVersion: constraints.gatekeeper.sh/v1beta1
kind: K8sRequiredLabels
metadata: { name: ns-must-have-owner }
spec:
  enforcementAction: dryrun          # deny | dryrun | warn
  match:
    kinds: [{ apiGroups: [""], kinds: ["Namespace"] }]
  parameters: { labels: ["owner"] }
```

| | OPA Gatekeeper | Kyverno |
|---|---|---|
| Policy language | Rego (also CEL via K8sNativeValidation engine in newer releases) | CEL in YAML (`policies.kyverno.io` types); legacy patterns/JMESPath gone in 1.20 |
| Mutation | Yes (`Assign`, `AssignMetadata`, `ModifySet`) — secondary | First-class (`MutatingPolicy`) |
| Resource generation | No | Yes (`GeneratingPolicy`, e.g. default NetworkPolicy per namespace) |
| Image verification | Via external data providers | Built-in `ImageValidatingPolicy` (cosign, notary) |
| Audit | Periodic, results in `status.violations` | Background scan → `PolicyReport` CRs |
| Portability | Rego reused outside K8s | K8s-only |
| Learning curve | Steeper | Lower for K8s teams |

**Audit-first rollout** — `Audit`/`dryrun` → observe → `Enforce`/`deny`:

1. Deploy in audit mode; violations are reported, nothing blocked.
2. Review `kubectl get policyreports -A` (Kyverno) or
   `kubectl get k8srequiredlabels ns-must-have-owner -o jsonpath='{.status.totalViolations}'`
   (Gatekeeper) over a representative period (include a release cycle and batch jobs).
3. Fix or exempt legitimate violators.
4. Switch to enforce; keep the webhook's own namespace excluded.

**Gotcha:** enforcing a Pod-level policy breaks *controllers*, not users. The Deployment is
accepted, the ReplicaSet controller's Pod creates are denied, and the only signal is
`FailedCreate` events on the ReplicaSet. Kyverno's auto-gen (`spec.autogen.podControllers`)
exist precisely to also validate at the Deployment level so users see the error at apply time.

---

## Writing a Webhook Server Correctly

| Requirement | Why | How |
|---|---|---|
| Idempotent mutation | Reinvocation, retries | Check before add (`if sidecar exists → no-op`) |
| Fast, no blocking I/O on the hot path | Timeout = rejection under `Fail` | Informer caches, not live API GETs |
| Handle `dryRun: true` | `kubectl --dry-run=server` | No external side effects; declare `sideEffects: None` |
| Handle all operations you register | `DELETE` has no `object` | Branch on `request.operation` |
| Echo `uid` | Correlation | Copy `request.uid` to `response.uid` |
| HA | Deadlock avoidance | ≥ 2 replicas, PDB, spread, priority class |
| Graceful shutdown | Rolling update drops in-flight calls | `preStop` sleep ≥ endpoint propagation, readiness gate |
| Version skew | API server sends `v1` only if listed | `admissionReviewVersions: ["v1"]` |

```go
// controller-runtime webhook skeleton (sigs.k8s.io/controller-runtime/pkg/webhook/admission)
func (h *PodValidator) Handle(ctx context.Context, req admission.Request) admission.Response {
    if req.Operation == admissionv1.Delete {
        return admission.Allowed("delete not checked")
    }
    pod := &corev1.Pod{}
    if err := h.decoder.Decode(req, pod); err != nil {
        return admission.Errored(http.StatusBadRequest, err)
    }
    for _, c := range pod.Spec.Containers {
        if _, ok := c.Resources.Limits[corev1.ResourceMemory]; !ok {
            return admission.Denied(fmt.Sprintf("container %s has no memory limit", c.Name))
        }
    }
    return admission.Allowed("")
}
```

**Gotcha:** a webhook that does a live `GET` against the API server for every admission call
creates a feedback loop — under load, API server slowness slows the webhook, which slows the
API server. Read from an informer cache.

---

## Failure Modes and Debugging

| Symptom | Likely cause | First command |
|---|---|---|
| `Internal error occurred: failed calling webhook "x": ... context deadline exceeded` | Webhook slow/unreachable | `kubectl -n <ns> get pods,endpointslices` for the webhook service |
| `admission webhook "x" denied the request: ...` | Policy denial (working as designed) | Read the message; check policy in audit mode |
| Deployment applied, no pods appear | Pod-level policy denies ReplicaSet controller | `kubectl describe rs <rs>` → `FailedCreate` |
| Every write in cluster slow | Over-broad rule (`*/*`) + slow webhook | `apiserver_admission_webhook_admission_duration_seconds` by `name` |
| Nodes flapping NotReady | Webhook matching `leases`/`nodes` | Check `rules`, exclude `kube-node-lease` |
| Duplicate sidecars | Non-idempotent injector + reinvocation | Inspect pod spec, injector logs |
| `kubectl apply --dry-run=server` fails only | `sideEffects` not None/NoneOnDryRun | `kubectl get mutatingwebhookconfiguration -o yaml` |
| Policy "doesn't work" | Rule misses subresource / API version | Check `rules`, `matchPolicy`, `operations` |
| Namespace stuck deleting | Webhook denies `DELETE` of finalizer-holding objects | Webhook logs; exclude `DELETE` |

**Which webhook mutated my object?** Audit logs record it (1.20+) at `Metadata` level and above:

```json
"annotations": {
  "mutation.webhook.admission.k8s.io/round_0_index_2":
    "{\"configuration\":\"istio-sidecar-injector\",\"webhook\":\"sidecar-injector.istio.io\",\"mutated\":true}",
  "patch.webhook.admission.k8s.io/round_0_index_2":
    "{\"configuration\":\"istio-sidecar-injector\",\"webhook\":\"sidecar-injector.istio.io\",\"patch\":[...],\"patchType\":\"JSONPatch\"}"
}
```

**Triage sequence:**

1. **Reproduce with server dry-run** — `kubectl apply --dry-run=server -f obj.yaml` runs the
   whole admission chain without persisting.
2. **Identify the webhook** — the error names it; otherwise list configurations whose `rules`
   match the GVR.
3. **Check endpoints and pod health** of its service.
4. **Check TLS** — decode `caBundle`, compare with the serving cert's issuer and SANs.
5. **Check reachability from the control plane** — firewall/SG/NetworkPolicy on the target
   port (see [`kubernetes-networking-cni-kubeproxy.deep-dive.md`](kubernetes-networking-cni-kubeproxy.deep-dive.md)).
6. **Check latency metrics** per webhook name.
7. **Break glass** only if the cluster is degraded: patch `failurePolicy: Ignore` or delete
   the configuration, with GitOps sync paused.

**Gotcha:** on managed control planes you cannot read API server logs live; enable control
plane logging (EKS `api` + `audit` log types to CloudWatch, GKE Cloud Logging) **before** the
incident.

---

## Edge Cases

- **Webhooks and `CONNECT`** — `pods/exec` admission sees a `PodExecOptions` object, not a Pod;
  decode accordingly.
- **Namespace deletion** — the namespace controller issues `DELETE` for every object; a webhook
  denying deletes keeps the namespace `Terminating` indefinitely.
- **Static/mirror pods** — kubelet creates mirror pods for static pods; admission can reject
  them (`NodeRestriction`, PSA), leaving the static pod running but invisible in the API.
- **Server-side apply** — the webhook sees the merged result, not the applied patch;
  `managedFields` changes too.
- **Status subresource** — writes to `/status` are `UPDATE` on subresource `status`; a rule on
  `pods` without `pods/status` won't see kubelet status updates (good — keep it that way).
- **Ordering with PSA** — a sidecar injector adding a privileged init container (e.g. Istio
  `istio-init` with `NET_ADMIN`) is checked by `PodSecurity` *after* injection; `restricted`
  namespaces reject it unless the mesh uses the CNI plugin mode.
- **Generated names** — on `CREATE` with `generateName`, `request.name` is empty; name-based
  logic must use `object.metadata.generateName`.
- **Large objects** — AdmissionReview carries the object twice on `UPDATE`; very large CRs
  (~1 MiB) can exceed webhook server body limits.
- **API server count** — each API server replica calls the webhook independently; webhook
  capacity must cover total cluster write rate, not per-replica rate.

---

## Interview / Review Questions

1. Why does mutating admission run before validating admission, and why are validating webhooks
   allowed to run in parallel while mutating ones are not?
2. A Deployment applies successfully but no pods are created. Walk through how you would prove a
   validating webhook is the cause.
3. Explain the webhook self-deadlock. Name four mitigations and rank them.
4. What are the v1 defaults for `failurePolicy`, `timeoutSeconds` and `matchPolicy`, and how did
   they differ in `v1beta1`?
5. Why is `objectSelector` not a security boundary, and when is `namespaceSelector` not one
   either?
6. How do you ensure a webhook also governs `kubectl exec` and ephemeral debug containers?
7. Three mutating webhooks at 50/80/200 ms p99 and two validating at 60/90 ms — what is the
   admission p99 for a Pod create, and what changes if one mutator has `reinvocationPolicy:
   IfNeeded`?
8. When would you choose ValidatingAdmissionPolicy over a webhook, and what can it not do?
9. How do you find which webhook added a container to a running Pod?
10. Why can an admin always delete a broken `ValidatingWebhookConfiguration`, and what usually
    puts it back?
11. Your webhook works on a self-managed cluster but times out on GKE private / EKS with an
    overlay CNI. What is different?
12. How do you roll out a new Kyverno or Gatekeeper policy to a 300-namespace cluster without an
    outage?
