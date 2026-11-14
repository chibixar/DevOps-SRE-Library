# Deep Dive: API Machinery & client-go

> **Scope:** how the API server processes a request, how watches work on the wire, and the
> client-go primitives every controller is built from. For the **operator pattern** itself
> (CRD design, reconcile semantics, controller-runtime, Kubebuilder) see
> `custom-resource-definitions-and-operators.deep-dive.md`. For **admission webhooks** as a
> component see `admission-control-webhooks.deep-dive.md`. For **etcd** beneath it all see
> `etcd-control-plane-internals.deep-dive.md`.

---

## The API Request Lifecycle

Every single mutating request — `kubectl apply`, a controller's `Update`, a kubelet status
patch — traverses the same ordered pipeline inside `kube-apiserver`.

```
HTTP request
    │
 ┌──▼──────────────────────────────────────────────────────────────────────┐
 │ 1. AUTHENTICATION   x509 client cert | bearer token (SA JWT) | OIDC |    │
 │                     webhook | bootstrap token → (username, uid, groups)  │
 │                     FAIL → 401 Unauthorized                              │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 2. API PRIORITY & FAIRNESS   classify into a FlowSchema → PriorityLevel  │
 │                     queue or reject.  FAIL → 429 Too Many Requests       │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 3. AUTHORIZATION    RBAC → Node → ABAC → Webhook (ordered chain)         │
 │                     verb+group+resource+namespace+name                   │
 │                     FAIL → 403 Forbidden                                 │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 4. MUTATING ADMISSION   built-in plugins, then MutatingAdmissionWebhooks │
 │                     (in webhook-name order, reinvocation if needed)      │
 │                     → object may be MODIFIED (sidecars, defaults, labels)│
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 5. SCHEMA VALIDATION / DEFAULTING   decode to internal version,          │
 │                     apply registry defaults, run strategy.Validate()     │
 │                     FAIL → 422 Invalid                                   │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 6. VALIDATING ADMISSION   ValidatingAdmissionWebhooks (PARALLEL) +       │
 │                     ValidatingAdmissionPolicy (CEL, in-process, 1.30 GA) │
 │                     may REJECT, may NOT modify                           │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 7. QUOTA   ResourceQuota admission re-check (after mutations)            │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 8. PERSIST   encode to storage version → encrypt (if EncryptionConfig)   │
 │              → etcd Txn with a resourceVersion precondition              │
 │              FAIL → 409 Conflict                                         │
 └─────────────────────────────────────────────────────────────────────────┘
    │
    ├──► 200/201 response to caller (encoded in the caller's requested version)
    └──► etcd watch event ──► apiserver watch cache ──► all watching clients
```

**Order facts that matter:**

- **Authorization happens before admission.** A webhook can never grant access; it can only
  further restrict or mutate an already-authorized request.
- **Mutating runs before validating, deliberately.** A sidecar injector adds a container; the
  PSA validator then checks the *final* object including the injected container.
- **Validating webhooks run in parallel** and must be side-effect-free; mutating webhooks run
  **serially** because each sees the previous one's output.
- **Quota is evaluated after mutation** — an injected sidecar's requests count against quota.

**Gotcha:** A `MutatingWebhookConfiguration` with `failurePolicy: Fail` and no
`namespaceSelector` excluding `kube-system` will brick the cluster if the webhook's own backing
pods go down — the webhook cannot start because starting it requires calling itself. Always
exclude the namespace the webhook runs in, and set `timeoutSeconds` low (default 10s, maximum 30s).

---

## Groups, Versions, Resources, and the Hub Version

A Kubernetes resource is addressed by a **GVR** (group/version/resource) and typed by a **GVK**
(group/version/kind).

| Concept | Example | Notes |
|---|---|---|
| Group | `apps`, `batch`, `""` (core) | Core group has an empty name: `/api/v1/...` vs `/apis/apps/v1/...` |
| Version | `v1`, `v1beta1`, `v2` | Per-group, independently versioned |
| Kind | `Deployment` | Go type name, CamelCase, singular |
| Resource | `deployments` | URL path segment, lowercase, plural |
| Subresource | `deployments/scale`, `pods/exec`, `pods/log` | **Separately RBAC-authorized** |

```bash
$ kubectl api-resources --api-group=apps
NAME                  SHORTNAMES   APIVERSION   NAMESPACED   KIND
controllerrevisions                apps/v1      true         ControllerRevision
daemonsets            ds           apps/v1      true         DaemonSet
deployments           deploy       apps/v1      true         Deployment
replicasets           rs           apps/v1      true         ReplicaSet
statefulsets          sts          apps/v1      true         StatefulSet

$ kubectl get --raw /apis/apps/v1 | jq -r '.resources[] | .name'
controllerrevisions
daemonsets
daemonsets/status
deployments
deployments/scale
deployments/status
...
```

### Version conversion via the internal hub

Multiple external versions of the same kind can exist simultaneously. Converting between every
pair would be O(n²). Kubernetes avoids this with a **hub-and-spoke** model.

```
        v1beta1 ──┐                           ┌──► v1beta1
                  │                           │
        v1beta2 ──┼──► __internal ◄──► etcd ──┼──► v1beta2
                  │    (the hub)              │
             v1 ──┘                           └──► v1
                  n converters, not n²
```

- Every external version has `ConvertTo(internal)` and `ConvertFrom(internal)`.
- The **internal version** (`__internal`) is a Go-only type, never served over HTTP, never
  stored. It is the superset the API machinery reasons about.
- Exactly one external version per group is the **storage version** — what actually lands in
  etcd. `kubectl get --raw /apis/<group>/<version>` and the `APIService`/CRD
  `storage: true` flag determine it.

For **CRDs**, conversion is either `None` (strategic no-op, only version strings rewritten) or a
**conversion webhook**:

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
spec:
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service: { namespace: system, name: conv-webhook, path: /convert }
  versions:
    - name: v1alpha1
      served: true
      storage: false          # still served for compatibility
      deprecated: true
      deprecationWarning: "example.io/v1alpha1 is deprecated; use v1"
    - name: v1
      served: true
      storage: true           # exactly one version may be storage:true
```

> **Key insight:** Flipping `storage: true` to a new version does **not** rewrite existing
> objects in etcd. They stay encoded in the old version until something writes them. To finish
> a migration you must touch every object (`kubectl get <crd> -A -o yaml | kubectl replace -f -`
> or the `storage-version-migrator`), **then** remove the old version from `spec.versions`.
> Removing it first makes the stored objects undecodable and the resource unreadable.

**Gotcha:** `status.storedVersions` on the CRD is the authoritative list of versions actually
present in etcd. The API server refuses to drop a version still listed there. Checking it is the
first step of any CRD version removal.

---

## The Watch Mechanism

A watch is a **long-lived HTTP response with chunked transfer encoding**, streaming newline-
delimited JSON (or protobuf) events.

```bash
$ kubectl get --raw '/api/v1/namespaces/default/pods?watch=1&resourceVersion=48213776' &
{"type":"ADDED",   "object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213801",...}}}
{"type":"MODIFIED","object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213809",...}}}
{"type":"DELETED", "object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213844",...}}}
{"type":"BOOKMARK","object":{"kind":"Pod","metadata":{"resourceVersion":"48213902"}}}
```

| Event type | Meaning |
|---|---|
| `ADDED` | Object created, **or** appeared in the watched set (a label changed to match the selector) |
| `MODIFIED` | Object updated and still matches |
| `DELETED` | Object deleted, **or** no longer matches the selector |
| `BOOKMARK` | No object change — "the stream is current as of this resourceVersion" |
| `ERROR` | Terminal; a `Status` object follows, typically `410 Gone` |

### `resourceVersion` semantics

`resourceVersion` is **an opaque string that happens to be an etcd revision**. Never parse it,
never compare two objects' values arithmetically across resource types. But its *per-watch*
semantics are well defined:

| `resourceVersion` param on a LIST/WATCH | Behaviour |
|---|---|
| unset / `""` | **Most recent** — served from etcd with a quorum read. Expensive. |
| `"0"` | "Any version, as recent as convenient" — served from the **apiserver watch cache**. Cheap, possibly slightly stale. The default for informer initial LISTs. |
| specific value `"48213776"` | Must be at least this fresh; watch resumes *after* that revision |
| any + `resourceVersionMatch=NotOlderThan` | Explicit, preferred spelling of the above (1.19+) |
| any + `resourceVersionMatch=Exact` | Exactly that revision; fails with `410` if compacted |

### The `410 Gone` / "too old resource version" error

```
E1129 11:04:22 reflector.go:150] k8s.io/client-go/informers/factory.go:150:
  Failed to watch *v1.Pod: failed to list *v1.Pod:
  The provided continue parameter is too old to display a consistent list result.
  (watch of *v1.Pod ended with: too old resource version: 48213776 (48918302))
```

**Cause chain:**

1. etcd **compacts** old revisions (default every 5 minutes, `--etcd-compaction-interval`).
2. The apiserver **watch cache** holds a bounded ring buffer of recent events (sized per
   resource, ~100–1000 events).
3. A client disconnected (network blip, apiserver rollover, pod restart) and tries to resume
   from a `resourceVersion` older than both.
4. The apiserver can no longer produce the intermediate events → `410 Gone`.

**Client recovery is a full relist**, not a resume:

```
watch fails with 410
   ↓
Reflector discards its resourceVersion
   ↓
LIST (rv="0", paginated with ?limit=500&continue=...)  ← can be expensive
   ↓
Store.Replace(allObjects, newResourceVersion)          ← full cache rebuild
   ↓
DeltaFIFO emits Sync/Replaced deltas for everything
   ↓
every object goes through the controller's UpdateFunc again
   ↓
WATCH resumes from newResourceVersion
```

> **Key insight:** A relist is why **controllers must be idempotent**. After a 410, your
> reconciler is invoked for *every* object it watches, with no indication that nothing changed.
> A reconciler that performs a non-idempotent side effect (post a Slack message, charge a card,
> increment a counter) on every `UpdateFunc` will fire the whole backlog at once.

### Watch bookmarks

Without bookmarks, a controller watching a quiet resource (say, `StorageClass` — changes once a
year) holds a `resourceVersion` that ages until it is compacted, guaranteeing a 410 on the next
reconnect. `BOOKMARK` events (`allowWatchBookmarks=true`, default-on for informers since 1.17)
periodically push a no-op event carrying a fresh `resourceVersion`, keeping idle watchers
resumable.

**Gotcha:** The watch cache is **per-apiserver-instance**. Behind a load balancer with 3
apiservers, a reconnecting client may land on an instance whose cache is at a slightly *earlier*
revision than the one it disconnected from. With `resourceVersion="0"` this can return a *stale*
list — the "I just created it and the next GET says it doesn't exist" class of bug. Use
`resourceVersionMatch=NotOlderThan` with the known RV, or a consistent read (`rv` unset), when
read-after-write matters.

---

## client-go Architecture

Everything above the raw REST client exists to answer one question efficiently: *"what is the
current state of all objects of type X, without hammering the API server?"*

```
                      kube-apiserver
                            │  LIST + WATCH (one connection per resource type)
                            ▼
   ┌─────────────────────────────────────────────────────────────┐
   │ REFLECTOR                                                   │
   │  ListAndWatch loop; on 410 → relist; tracks lastSyncRV      │
   └───────────────────────────┬─────────────────────────────────┘
                               │ Add / Update / Delete / Replace / Sync
                               ▼
   ┌─────────────────────────────────────────────────────────────┐
   │ DeltaFIFO                                                   │
   │  map[key] → []Delta  (ordered deltas per object key)        │
   │  FIFO over KEYS, accumulating deltas per key                │
   └───────────────────────────┬─────────────────────────────────┘
                               │ Pop() in the informer's single processLoop goroutine
                               ▼
   ┌──────────────────┬────────────────────────────────────────────┐
   │ INDEXER / STORE  │ sharedProcessor → listeners                │
   │ thread-safe      │   ├── listener A: OnAdd/OnUpdate/OnDelete  │
   │ map + indices    │   ├── listener B: …                        │
   │ (by namespace,   │   └── each has its own ring buffer so a    │
   │  custom indices) │      slow handler cannot block the others  │
   └────────▲─────────┴──────────────────┬─────────────────────────┘
            │ reads                      │ handlers enqueue KEYS (ns/name), not objects
   ┌────────┴─────────┐                  ▼
   │ LISTER           │        ┌────────────────────────────┐
   │ Get / List from  │        │ WORKQUEUE (rate-limited)   │
   │ the local cache  │        │  dedup + delay + backoff   │
   └──────────────────┘        └──────────┬─────────────────┘
            ▲                              │ Get()
            └──────────────────────────────┤
                              ┌────────────▼────────────┐
                              │ WORKERS × N             │
                              │  reconcile(key):        │
                              │   obj = lister.Get(key) │
                              │   …do work…             │
                              │   Forget / AddRateLimited│
                              └─────────────────────────┘
```

### Component responsibilities

| Component | Responsibility | Key property |
|---|---|---|
| **Reflector** | LIST+WATCH one GVR, feed DeltaFIFO | Owns relist-on-410 recovery |
| **DeltaFIFO** | Queue of *deltas keyed by object key* | Coalesces: 10 updates to one pod before Pop → one entry with 10 deltas |
| **Indexer / Store** | Thread-safe local cache + secondary indices | `ByIndex("byOwner", uid)` avoids O(n) scans |
| **Lister** | Typed read-only accessor over the Indexer | **Never hits the API server** |
| **SharedIndexInformer** | Reflector + DeltaFIFO + Indexer + event distribution | *Shared* = one watch serves many handlers |
| **SharedInformerFactory** | Dedupes informers per GVR across controllers | Starting 5 controllers on Pods ⇒ **1** pod watch |
| **Workqueue** | Dedup by key, rate limit, retry with backoff | Decouples event rate from reconcile rate |

### Why the workqueue holds keys, not objects

- **Deduplication.** 50 rapid updates to `default/web-1` collapse into one queue entry if the
  worker hasn't picked it up yet. Reconciling once against final state is both cheaper and
  *more correct* than reconciling 50 intermediate states.
- **Freshness.** The worker calls `lister.Get(key)` at reconcile time, getting the newest cached
  object, not a stale snapshot captured at event time.
- **Deletion handling.** A key whose object is gone from the Lister means "deleted" — the
  reconciler handles creation, update and deletion through one code path.

### The rate limiter

`workqueue.DefaultControllerRateLimiter()` is the **max** of two limiters:

| Limiter | Behaviour |
|---|---|
| `ItemExponentialFailureRateLimiter` | Per-item: 5ms, 10ms, 20ms, … doubling, capped at 1000s |
| `BucketRateLimiter` (token bucket) | Overall: 10 qps, burst 100 — across *all* items |

```go
// Forget() resets the per-item failure count. Forgetting on success is mandatory —
// omit it and a single earlier failure permanently penalises that key's future latency.
if err := c.reconcile(key); err != nil {
    c.queue.AddRateLimited(key)   // backoff
    return true
}
c.queue.Forget(key)               // reset backoff
```

**Gotcha:** `queue.Done(key)` must be called in a `defer` for every `Get()`. It is what allows
the same key to be re-queued and picked up again. Forgetting it means that key is processed
exactly once per process lifetime and then silently never again — a notoriously hard-to-find
"my controller stopped reacting to one specific object" bug.

---

## Optimistic Concurrency and the Conflict-Retry Pattern

Kubernetes has **no locks**. Every `Update` carries the object's `metadata.resourceVersion`,
which the apiserver uses as an etcd transaction precondition.

```
Client A: GET pod (rv=1000) ──┐
Client B: GET pod (rv=1000) ──┤
Client A: PUT pod (rv=1000) ──┴──► etcd Txn: if(mod_rev==1000) put ⇒ OK, now rv=1001
Client B: PUT pod (rv=1000) ─────► etcd Txn: if(mod_rev==1000) ⇒ FAILS
                                   ◄── 409 Conflict
                                   "the object has been modified;
                                    please apply your changes to the latest version"
```

```go
import "k8s.io/client-go/util/retry"

err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
    // MUST re-GET inside the closure — retrying with the same stale object
    // will conflict forever.
    cur, err := client.AppsV1().Deployments(ns).Get(ctx, name, metav1.GetOptions{})
    if err != nil {
        return err
    }
    cur.Spec.Replicas = ptr.To[int32](5)
    _, err = client.AppsV1().Deployments(ns).Update(ctx, cur, metav1.UpdateOptions{})
    return err
})
```

| Approach | Conflict-safe? | Clobbers concurrent changes? | Notes |
|---|---|---|---|
| `Update` with rv, no retry | Fails on conflict | No | Correct but brittle |
| `Update` with `RetryOnConflict` | Yes | No | **The standard pattern** |
| `Update` with `resourceVersion: ""` | Never conflicts | **Yes, silently** | Dangerous; last-write-wins |
| `Patch` (strategic/merge/JSON) | No conflict by default | Partially | Field-scoped; good for status |
| Server-Side Apply | Conflicts only on **contested fields** | No | Best for declarative controllers |

**Gotcha:** `retry.RetryOnConflict` with the **same object** re-used across attempts is a
guaranteed infinite-conflict loop. The re-`Get` inside the closure is not optional. Reviewers
should treat a `RetryOnConflict` closure without a `Get` as a defect on sight.

---

## Server-Side Apply and Field Ownership

SSA (GA in 1.22) moves merge logic from the client into the apiserver and records **who owns
which field** in `metadata.managedFields`.

```bash
$ kubectl apply --server-side --field-manager=platform-team -f deploy.yaml
$ kubectl get deploy web -o yaml --show-managed-fields | yq '.metadata.managedFields'
- manager: platform-team
  operation: Apply
  apiVersion: apps/v1
  time: "2026-11-29T08:14:02Z"
  fieldsType: FieldsV1
  fieldsV1:
    f:spec:
      f:replicas: {}
      f:template:
        f:spec:
          f:containers:
            k:{"name":"app"}:        # ← associative list keyed by name, not index
              f:image: {}
              f:resources: {}
- manager: kube-controller-manager
  operation: Update
  subresource: status
  fieldsV1:
    f:status: { ... }
```

**Rules:**

- An **Apply** that *stops* listing a field it previously owned ⇒ the field is **removed**
  (or reverts to default). This is how SSA does pruning without a client-side last-applied
  annotation.
- An Apply that sets a field owned by a *different* manager with a different value ⇒
  **409 Conflict** listing the conflicting fields and owners.
- `--force-conflicts` takes ownership. Use it deliberately, not reflexively.

```
error: Apply failed with 1 conflict: conflict with "hpa-controller" using apps/v1:
  .spec.replicas
Please review the fields above--they currently have other managers. Use --force-conflicts
to overwrite them.
```

> **Key insight:** That exact error is the **correct, desired** behaviour when an HPA owns
> `spec.replicas` and a GitOps tool tries to apply a hard-coded value. The fix is to remove
> `replicas` from the applied manifest (so the HPA stays the sole owner), **not** to add
> `--force-conflicts` — which makes GitOps and the HPA fight on every sync. ArgoCD's
> `ignoreDifferences` on `/spec/replicas` is the same idea expressed declaratively
> (see `08-gitops-delivery/deep-dives/argocd-sync-reconciliation.deep-dive.md`).

**Gotcha:** SSA treats lists as **associative** only if the Go type carries a `+listType=map`
/ `patchMergeKey` marker. CRD authors who omit `x-kubernetes-list-type: map` get `atomic` lists,
where any apply touching one element takes ownership of the **entire list** — two controllers
appending to the same list then permanently clobber each other.

---

## Finalizers and the Deletion Flow

`DELETE` on an object with a non-empty `metadata.finalizers` does **not** delete it.

```
DELETE /api/v1/namespaces/x/persistentvolumeclaims/data
   │
   ├── finalizers == []  →  removed from etcd immediately
   │
   └── finalizers != []  →  set metadata.deletionTimestamp = now
                            set metadata.deletionGracePeriodSeconds
                            object REMAINS readable, now "terminating"
                              │
                              │  each controller watching it:
                              │    sees deletionTimestamp != nil
                              │    performs its external cleanup
                              │    REMOVES ITS OWN finalizer string
                              ▼
                            finalizers == []  →  apiserver garbage-collects the object
```

```go
const myFinalizer = "storage.example.io/cleanup-bucket"

if obj.DeletionTimestamp.IsZero() {
    if !controllerutil.ContainsFinalizer(obj, myFinalizer) {
        controllerutil.AddFinalizer(obj, myFinalizer)
        return r.Update(ctx, obj)
    }
} else {
    if controllerutil.ContainsFinalizer(obj, myFinalizer) {
        if err := r.deleteExternalBucket(ctx, obj); err != nil {
            return ctrl.Result{}, err          // retry; finalizer stays, object stays
        }
        controllerutil.RemoveFinalizer(obj, myFinalizer)
        return ctrl.Result{}, r.Update(ctx, obj)
    }
}
```

**Common built-in finalizers:**

| Finalizer | On | Removed when |
|---|---|---|
| `kubernetes.io/pvc-protection` | PVC | No pod is using it |
| `kubernetes.io/pv-protection` | PV | Not bound to a PVC |
| `foregroundDeletion` | Any owner | All dependents deleted first |
| `kubernetes` | Namespace | All namespaced objects in it are gone |

**Namespace stuck `Terminating` — the canonical incident:**

```bash
$ kubectl get ns legacy -o jsonpath='{.status.conditions}' | jq -r '.[].message'
Discovery failed for some groups, 1 failing: unable to retrieve the complete list of server APIs:
metrics.example.io/v1beta1: the server is currently unable to handle the request
```

The namespace controller must enumerate **every** API resource to delete its contents. A
dead `APIService` (an aggregated API whose backing pods are gone) makes discovery fail, and the
namespace hangs forever. The fix is to delete the broken `APIService`, **not** to force-remove
the namespace finalizer — doing that orphans every object inside it in etcd permanently.

```bash
# Correct fix
kubectl get apiservice | grep False
kubectl delete apiservice v1beta1.metrics.example.io
```

**Gotcha:** `kubectl delete --force --grace-period=0` does **not** bypass finalizers. It only
shortens the graceful-termination window for pods. The only way to bypass a finalizer is to
remove it from `metadata.finalizers`, which should be treated as data-loss-adjacent.

---

## API Priority and Fairness

APF (GA 1.29) replaced the blunt `--max-requests-inflight` counters. It prevents one misbehaving
client from starving the control plane.

```
request ──► match the FIRST FlowSchema by matchingPrecedence (lower = earlier)
                 │ subject: user / group / serviceaccount
                 │ rule:    verbs × apiGroups × resources × namespaces
                 ▼
         PriorityLevelConfiguration
                 │ nominalConcurrencyShares  (slice of total concurrency)
                 │ type: Limited | Exempt
                 ▼
         queue set: queues × handSize × queueLengthLimit
                 │ shuffle sharding by flowDistinguisher (usually the username/namespace)
                 ▼
         executed  |  queued  |  rejected 429 (Retry-After)
```

| Built-in priority level | Purpose |
|---|---|
| `system` | kubelet / node traffic |
| `leader-election` | Lease renewals — must never be starved |
| `node-high` | Node status updates |
| `workload-high` | Core controllers (kube-controller-manager, scheduler) |
| `workload-low` | Everything else, including most operators |
| `global-default` | Unmatched requests |
| `catch-all` | Last resort, tiny concurrency |
| `exempt` | `system:masters` — **never queued, never throttled** |

```bash
# Who is being throttled, and by which priority level?
$ kubectl get --raw /metrics | grep -E 'apiserver_flowcontrol_(rejected|current_inflight)' | head
apiserver_flowcontrol_rejected_requests_total{flow_schema="service-accounts",priority_level="workload-low",reason="queue-full"} 18422
apiserver_flowcontrol_current_inflight_requests{priority_level="workload-low",request_kind="regular"} 31

# Which flow within that level is hogging it?
$ kubectl get --raw /debug/api_priority_and_fairness/dump_priority_levels
```

**Shuffle sharding** is the key defence: each flow (distinguished by user or namespace) is
hashed to `handSize` queues out of `queues`. Two heavy flows are overwhelmingly unlikely to
collide on *all* their queues, so a runaway operator degrades itself rather than everyone.

> **Key insight:** `system:masters` is bound to the `exempt` priority level. A debugging script
> run with cluster-admin credentials in a tight loop **cannot be throttled by APF** and will
> happily melt the apiserver. Operate with a scoped service account, not the admin kubeconfig.

**Gotcha:** A controller hitting 429s should honour the `Retry-After` header. client-go's
default rate limiter does **not** read it — `rest.Config.RateLimiter` client-side throttling
(default `QPS: 5, Burst: 10`) and server-side APF are independent, and the client-side one is
what produces `Waited for 1.9s due to client-side throttling` log spam. Raising client QPS
without checking APF headroom just moves the queue from the client to the server.

---

## Worked Example: `kubectl apply` End to End, Then the Controller's Reaction

### Part A — the server-side pipeline

```bash
$ kubectl apply -f web.yaml -v=8 2>&1 | grep -E 'Request Body|^I.*(GET|PATCH|POST) http|Response Status'
I1129 09:41:02  GET https://api.cluster:443/openapi/v3/apis/apps/v1 200 OK in 12 ms
I1129 09:41:02  GET https://api.cluster:443/apis/apps/v1/namespaces/shop/deployments/web 200 OK in 8 ms
I1129 09:41:02  Request Body: {"spec":{"template":{"spec":{"containers":[{"name":"app","image":"shop/web:2.7.1"}]}}}}
I1129 09:41:02  PATCH https://api.cluster:443/apis/apps/v1/namespaces/shop/deployments/web?fieldManager=kubectl-client-side-apply 200 OK in 61 ms
deployment.apps/web configured
```

What those 61 milliseconds contain:

| Stage | What happened here | Time |
|---|---|---|
| TLS + **authn** | Client cert `CN=alice, O=platform` → user `alice`, group `platform` | 1 ms |
| **APF** | FlowSchema `global-default` → `workload-low`; concurrency available, not queued | <1 ms |
| **authz** (RBAC) | `alice` → RoleBinding `platform-editors` → `patch deployments` in `shop` ⇒ allow | 2 ms |
| **mutating admission** | `DefaultStorageClass`, `ServiceAccount` plugin, then webhook `istio-sidecar-injector` injects `istio-proxy` + `istio-init` containers (+100m CPU, +128Mi) | **38 ms** ← the webhook round trip dominates |
| **defaulting + validation** | Decode `apps/v1` → internal; default `strategy.rollingUpdate.maxSurge=25%`, `terminationGracePeriodSeconds=30`, `dnsPolicy=ClusterFirst`; `strategy.Validate()` | 3 ms |
| **validating admission** | PSA (`enforce: baseline`) checks the *post-injection* pod template; `ValidatingAdmissionPolicy` CEL rule "image must come from registry.corp" evaluates in-process | 6 ms |
| **quota** | `ResourceQuota shop-quota`: injected sidecar counted — `requests.cpu` 11.4 → 11.7 of 20 ⇒ allow | 2 ms |
| **persist** | Encode to storage version `apps/v1`, AES-GCM envelope-encrypt (Secrets only; not this object), etcd `Txn{if mod_rev==48213776}` | 8 ms |
| **response + watch fanout** | 200 OK; etcd watch event → apiserver watch cache → ~40 connected watchers | 1 ms |

**Gotcha:** 62% of the request latency was one mutating webhook. `apiserver_admission_webhook_admission_duration_seconds` is the metric; a webhook at p99 > 100 ms turns every pod create in the cluster into a slow operation, and `timeoutSeconds: 30` with `failurePolicy: Fail` turns a webhook outage into a cluster-wide write outage.

### Part B — the controller reacting

```
etcd rev 48213777
   │
   ▼  apiserver watch cache
   │
   ▼  {"type":"MODIFIED","object":{Deployment web, rv:48213777}}
   │
 Reflector (deployment informer) → DeltaFIFO["shop/web"] = [{Updated, obj}]
   │
   ▼  informer processLoop Pop()
   │
 Indexer.Update(obj)                       ← local cache now current
   │
   ▼  sharedProcessor → each listener's ring buffer
   │
 OnUpdate(old, new) in the controller's event handler:
     if old.ResourceVersion == new.ResourceVersion { return }   // skip resyncs
     key, _ := cache.MetaNamespaceKeyFunc(new)                  // "shop/web"
     queue.Add(key)
   │
   ▼  workqueue dedups; worker goroutine Get() → "shop/web"
   │
 reconcile("shop/web"):
     dep, err := lister.Deployments("shop").Get("web")   ← LOCAL cache read, 0 API calls
     if apierrors.IsNotFound(err) { /* deleted */ }
     …compare desired vs observed, act…
   │
   ▼  queue.Forget(key); queue.Done(key)
```

```go
package main

import (
	"context"
	"fmt"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	appslisters "k8s.io/client-go/listers/apps/v1"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/util/workqueue"
	"k8s.io/klog/v2"
)

type Controller struct {
	lister appslisters.DeploymentLister
	synced cache.InformerSynced
	queue  workqueue.TypedRateLimitingInterface[string]
}

func main() {
	cfg, err := clientcmd.BuildConfigFromFlags("", clientcmd.RecommendedHomeFile)
	if err != nil {
		klog.Fatal(err)
	}
	// Client-side throttling defaults are 5 QPS / 10 burst — far too low for a
	// controller that does bulk writes. Raise deliberately, and check APF headroom.
	cfg.QPS, cfg.Burst = 50, 100

	client := kubernetes.NewForConfigOrDie(cfg)

	// resyncPeriod: periodically re-emit Update events for every cached object.
	// 0 disables it. A non-zero value is a safety net against missed events —
	// it is NOT a substitute for correct watch handling, and it costs a full
	// reconcile sweep every interval.
	factory := informers.NewSharedInformerFactory(client, 10*time.Minute)
	depInformer := factory.Apps().V1().Deployments()

	c := &Controller{
		lister: depInformer.Lister(),
		synced: depInformer.Informer().HasSynced,
		queue: workqueue.NewTypedRateLimitingQueue(
			workqueue.DefaultTypedControllerRateLimiter[string]()),
	}

	depInformer.Informer().AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc: func(obj any) { c.enqueue(obj) },
		UpdateFunc: func(old, new any) {
			oldD, newD := old.(*appsv1.Deployment), new.(*appsv1.Deployment)
			// Resync re-delivers unchanged objects with identical resourceVersion.
			// Skipping them avoids a full reconcile storm every resyncPeriod.
			if oldD.ResourceVersion == newD.ResourceVersion {
				return
			}
			c.enqueue(new)
		},
		DeleteFunc: func(obj any) {
			// On a missed delete the informer delivers a tombstone, not the object.
			if tomb, ok := obj.(cache.DeletedFinalStateUnknown); ok {
				obj = tomb.Obj
			}
			c.enqueue(obj)
		},
	})

	ctx := context.Background()
	factory.Start(ctx.Done())
	if !cache.WaitForCacheSync(ctx.Done(), c.synced) {
		klog.Fatal("cache sync failed")
	}
	// Never reconcile before caches are synced: lister.Get would return NotFound
	// for objects that exist, and a naive controller would "clean them up".

	for i := 0; i < 4; i++ {
		go c.runWorker(ctx)
	}
	<-ctx.Done()
}

func (c *Controller) enqueue(obj any) {
	key, err := cache.MetaNamespaceKeyFunc(obj) // "namespace/name"
	if err != nil {
		klog.Errorf("key func: %v", err)
		return
	}
	c.queue.Add(key)
}

func (c *Controller) runWorker(ctx context.Context) {
	for {
		key, shutdown := c.queue.Get()
		if shutdown {
			return
		}
		func() {
			defer c.queue.Done(key) // MANDATORY — without it the key is never processed again
			if err := c.reconcile(ctx, key); err != nil {
				klog.Errorf("reconcile %s: %v", key, err)
				c.queue.AddRateLimited(key) // 5ms → 10ms → 20ms … capped at 1000s
				return
			}
			c.queue.Forget(key) // reset this key's backoff counter
		}()
	}
}

func (c *Controller) reconcile(ctx context.Context, key string) error {
	ns, name, err := cache.SplitMetaNamespaceKey(key)
	if err != nil {
		return err
	}
	dep, err := c.lister.Deployments(ns).Get(name) // local cache — no API call
	if apierrors.IsNotFound(err) {
		klog.Infof("deployment %s deleted; cleaning up", key)
		return nil // idempotent delete path
	}
	if err != nil {
		return err
	}
	fmt.Printf("reconciling %s image=%s ready=%d/%d\n",
		key, dep.Spec.Template.Spec.Containers[0].Image,
		dep.Status.ReadyReplicas, *dep.Spec.Replicas)
	return nil
}
```

**The four defects this sketch is written to avoid** — all of them real, all of them common:

| # | Defect | Consequence |
|---|---|---|
| 1 | Reconciling before `WaitForCacheSync` | Lister returns `NotFound` for existing objects; a GC-style controller deletes real resources |
| 2 | Missing `defer queue.Done(key)` | That key is reconciled once ever, then silently ignored forever |
| 3 | No `ResourceVersion` equality check in `UpdateFunc` | Every `resyncPeriod` triggers a full reconcile of every object — looks like a 10-minute-period thundering herd |
| 4 | Not handling `cache.DeletedFinalStateUnknown` | Type assertion panic on a delete observed only via relist |

> **Key insight:** The informer/workqueue split exists so that **event rate and reconcile rate
> are decoupled**. A thousand rapid changes to one object produce one reconcile against final
> state. A controller written directly against `Watch()` without this machinery will
> instead perform a thousand reconciles against a thousand intermediate states — slower, and
> wrong.

**Gotcha:** `SharedInformerFactory` only deduplicates informers created **through the same
factory instance**. A codebase that constructs a second factory (common when a library creates
its own) opens a *second* watch on the same resource. On a cluster with 80,000 pods, an
accidental duplicate pod informer costs an extra ~400 MB of controller RSS and doubles the
apiserver's serialization work for that watch.
