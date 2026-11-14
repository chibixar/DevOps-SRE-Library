# Deep Dive: Custom Resource Definitions & Operators

> **Scope:** CRD schema design (structural schemas, CEL validation, subresources, versioning),
> the controller/operator runtime (informers, workqueues, reconcile semantics, finalizers,
> owner references, leader election), and how operators fail in production. Tier 1 context:
> [`../kubernetes.md`](../kubernetes.md#custom-resources--operators). For the client-go
> primitives underneath (informers, watch bookmarks, resourceVersion semantics) see
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md);
> for conversion and validating webhooks as admission components see
> [`admission-control-webhooks.deep-dive.md`](admission-control-webhooks.deep-dive.md); for
> etcd object-size and storage limits see
> [`etcd-control-plane-internals.deep-dive.md`](etcd-control-plane-internals.deep-dive.md).

## Table of Contents

- [CRDs Are Schema, Not Behavior](#crds-are-schema-not-behavior)
- [Structural Schemas, Pruning and Defaulting](#structural-schemas-pruning-and-defaulting)
- [CEL Validation Rules](#cel-validation-rules)
- [Subresources, Printer Columns and Generation](#subresources-printer-columns-and-generation)
- [Controller Runtime Architecture](#controller-runtime-architecture)
- [The Reconcile Loop, Concretely](#the-reconcile-loop-concretely)
- [Workqueue, Requeue and Backoff](#workqueue-requeue-and-backoff)
- [Conflicting Concurrent Reconciles](#conflicting-concurrent-reconciles)
- [Status and Conditions Conventions](#status-and-conditions-conventions)
- [Finalizers and Deletion](#finalizers-and-deletion)
- [Owner References and Garbage Collection](#owner-references-and-garbage-collection)
- [Leader Election and HA](#leader-election-and-ha)
- [CRD Versioning and Conversion Webhooks](#crd-versioning-and-conversion-webhooks)
- [Scale and Performance Limits](#scale-and-performance-limits)
- [Observability of Operators](#observability-of-operators)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [When to Write an Operator vs a Plain Controller](#when-to-write-an-operator-vs-a-plain-controller)
- [Interview / Review Questions](#interview--review-questions)

---

## CRDs Are Schema, Not Behavior

A CustomResourceDefinition registers a new API type with the API server — schema, validation,
RBAC surface and etcd storage exactly like a built-in type — but **does nothing on its own**.
The controller/operator reconciling it is what makes it useful.

```
              ┌────────────────── kube-apiserver ───────────────────┐
 kubectl ───► │ /apis/db.example.com/v1/namespaces/x/postgresusers  │ ──► etcd
              │  (apiextensions-apiserver: schema, prune, default,   │   /registry/db.example.com/
              │   CEL validate, convert)                             │     postgresusers/x/alice
              └──────────────────────────┬──────────────────────────┘
                                         │ watch
                                 ┌───────▼────────┐        imperative calls
                                 │   operator     │ ─────────────────────────► PostgreSQL
                                 │ (reconciler)   │ ◄── observe actual state ── (pg_roles)
                                 └───────┬────────┘
                                         │ PATCH /status
                                         ▼
```

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: postgresusers.db.example.com        # must be <plural>.<group>
spec:
  group: db.example.com
  names:
    kind: PostgresUser
    listKind: PostgresUserList
    plural: postgresusers
    singular: postgresuser
    shortNames: [pgu]
    categories: [db]                         # `kubectl get db` lists all kinds in the category
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
      additionalPrinterColumns:
        - { name: Ready, type: string, jsonPath: '.status.conditions[?(@.type=="Ready")].status' }
        - { name: Age,   type: date,   jsonPath: .metadata.creationTimestamp }
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: [username, database]
              properties:
                username: { type: string, pattern: '^[a-z_][a-z0-9_]{0,62}$' }
                database: { type: string }
                privileges:
                  type: array
                  items: { type: string, enum: [SELECT, INSERT, UPDATE, DELETE] }
                  x-kubernetes-list-type: set
            status:
              type: object
              properties:
                observedGeneration: { type: integer, format: int64 }
                conditions:
                  type: array
                  x-kubernetes-list-type: map
                  x-kubernetes-list-map-keys: [type]
                  items:
                    type: object
                    required: [type, status]
                    properties:
                      type: { type: string }
                      status: { type: string, enum: ["True", "False", "Unknown"] }
                      reason: { type: string }
                      message: { type: string }
                      lastTransitionTime: { type: string, format: date-time }
                      observedGeneration: { type: integer, format: int64 }
```

```bash
kubectl get crd postgresusers.db.example.com -o jsonpath='{.status.conditions}' | jq
kubectl explain postgresuser.spec --recursive          # served from the CRD's published OpenAPI
kubectl api-resources --api-group=db.example.com
```

**Gotcha:** `Established=True` and `NamesAccepted=True` on the CRD status only mean the API
exists. If no controller runs, CRs are accepted forever with empty status — monitor for CRs
whose `status.observedGeneration` lags `metadata.generation`.

---

## Structural Schemas, Pruning and Defaulting

`apiextensions.k8s.io/v1` (GA 1.16) requires a **structural schema**: every field has a
`type`, no `type` hidden under `anyOf`/`oneOf`, metadata limited to `name`/`generateName`.

| Extension | Effect | Use |
|---|---|---|
| (default) pruning | Unknown fields silently **dropped** on write | Prevents junk in etcd |
| `x-kubernetes-preserve-unknown-fields: true` | Keep unknown fields under this node | Free-form config blobs |
| `x-kubernetes-embedded-resource: true` | Node is a full object (apiVersion/kind/metadata validated) | Templates (like `spec.template`) |
| `x-kubernetes-int-or-string: true` | Accepts `80` or `"http"` | Ports, percentages |
| `x-kubernetes-list-type: atomic\|set\|map` | Merge semantics for SSA / strategic merge | Lists edited by multiple managers |
| `x-kubernetes-list-map-keys` | Key fields for `map` lists | Conditions keyed by `type` |
| `x-kubernetes-map-type: atomic\|granular` | Map merge semantics | Selectors (atomic) |
| `default:` | Applied on read from etcd, on create/update | Defaulting without a webhook (GA 1.17) |
| `nullable: true` | `null` allowed instead of being pruned | Optional pointer fields |

- **Defaulting happens in three places** — on requests, on reads from etcd (so old objects
  gain new defaults), and after mutating admission. Defaults are not persisted until the next
  write.
- **Pruning is silent** — `kubectl apply` with a typo'd field succeeds and the field vanishes.
  Since 1.27 (GA) `kubectl` uses server-side field validation (`--validate=strict` default),
  which returns an error/warning for unknown fields instead.

```bash
kubectl apply -f cr.yaml --validate=strict     # error on unknown/duplicate fields (default since 1.27)
kubectl apply -f cr.yaml --validate=warn
```

**Gotcha:** `x-kubernetes-preserve-unknown-fields` at the root of `spec` disables pruning *and*
most validation for everything below it — common in Helm-generated CRDs, and the reason typos
in those CRs are never caught.

---

## CEL Validation Rules

`x-kubernetes-validations` — CEL expressions evaluated in the API server. Beta 1.25 (on by
default), **GA 1.29**. Replaces most validating webhooks for CRDs.

```yaml
spec:
  type: object
  x-kubernetes-validations:
    - rule: "self.minReplicas <= self.maxReplicas"
      message: "minReplicas must not exceed maxReplicas"
    - rule: "!has(oldSelf.database) || self.database == oldSelf.database"   # transition rule
      message: "database is immutable"
      reason: FieldValueForbidden            # 1.28+: reason + fieldPath
      fieldPath: ".database"
  properties:
    minReplicas: { type: integer }
    maxReplicas: { type: integer, maximum: 100 }
    database:
      type: string
      x-kubernetes-validations:
        - rule: "self == oldSelf"
          message: "immutable"
```

| Feature | Since | Notes |
|---|---|---|
| `self`, `oldSelf` | 1.25 beta | `oldSelf` makes it a transition rule — only evaluated on UPDATE |
| `messageExpression` | 1.27 | Dynamic error text |
| `reason`, `fieldPath` | 1.28 | Machine-readable reason, precise error path |
| `optionalOldSelf` | 1.29 alpha → 1.30 beta → 1.33 GA | Evaluate transition rule on create too |
| Cost estimation | always | Unbounded lists need `maxItems` / strings `maxLength` or the CRD is rejected |

**Gotcha:** CRD creation fails with `estimated rule cost exceeds budget` when a rule iterates a
list without `maxItems`. Bound every list and string the rules touch — it is also a DoS guard.

---

## Subresources, Printer Columns and Generation

| Subresource | Path | Behaviour |
|---|---|---|
| `status` | `/status` | Main endpoint ignores `.status`; `/status` ignores everything except `.status`; separate RBAC (`postgresusers/status`) |
| `scale` | `/scale` | `specReplicasPath`, `statusReplicasPath`, `labelSelectorPath` → HPA and `kubectl scale` work on the CR |

- **`metadata.generation`** — increments on every change to anything except `.metadata` and
  `.status` *when the status subresource is enabled*. Without it, status writes also bump
  generation and `observedGeneration` becomes meaningless.
- **`observedGeneration`** — the controller writes the generation it last acted upon;
  `generation != status.observedGeneration` means "not yet reconciled".
- **Separation of writers** — the user owns `spec`, the controller owns `status`; with the
  subresource, a user's `kubectl apply` cannot clobber status and the controller's status PUT
  cannot clobber spec.

```yaml
subresources:
  status: {}
  scale:
    specReplicasPath: .spec.replicas
    statusReplicasPath: .status.replicas
    labelSelectorPath: .status.selector
```

**Gotcha:** without the status subresource, user `spec` edits and controller `status` updates
share one `resourceVersion`, so every user edit makes the controller's next status write
`409 Conflict` — and a careless controller that does a full PUT can revert the user's spec.

---

## Controller Runtime Architecture

controller-runtime (used by Kubebuilder and Operator SDK) wraps client-go into a Manager.

```
                 ┌──────────────────────── Manager (one process) ───────────────────────┐
 API server      │                                                                       │
  watch ───────► │  Shared Informer cache (per GVK: Reflector → DeltaFIFO → Indexer)     │
                 │        │ event handlers (Add/Update/Delete)                           │
                 │        ▼                                                              │
                 │  Predicates (e.g. GenerationChanged) ──► EventHandler (map to key)    │
                 │        ▼                                                              │
                 │  Rate-limited workqueue  ── dedup by namespace/name ──┐               │
                 │        ▼                                              │               │
                 │  N workers (MaxConcurrentReconciles) ─► Reconcile(req)│               │
                 │        │  reads: client.Get → cache                   │ requeue       │
                 │        │  writes: client.Update/Patch → API server ───┘               │
                 │  Leader election (Lease) · metrics :8080 · health :8081 · webhooks    │
                 └───────────────────────────────────────────────────────────────────────┘
```

| Component | Role | Key default |
|---|---|---|
| Informer cache | Local, eventually consistent copy of watched objects | `SyncPeriod` 10h (resync re-enqueues every object) |
| Client reads | Served from cache | Stale by watch latency |
| Client writes | Direct to API server | Client QPS/burst historically 20/30 when unset |
| Workqueue | Dedups keys, rate-limits retries | Per-item exponential 5ms→1000s + overall bucket 10 qps/100 burst |
| Workers | Parallel reconciles across keys | `MaxConcurrentReconciles: 1` |
| Leader election | One active replica | Lease 15s / renew 10s / retry 2s |

```go
func (r *PostgresUserReconciler) SetupWithManager(mgr ctrl.Manager) error {
    return ctrl.NewControllerManagedBy(mgr).
        For(&dbv1.PostgresUser{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
        Owns(&corev1.Secret{}).                                    // watch Secrets we own
        Watches(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(r.mapConfigToUsers)).
        WithOptions(controller.Options{MaxConcurrentReconciles: 4}).
        Complete(r)
}
```

> **Key insight:** controllers are **level-triggered**. The event only says "something about
> key X changed"; Reconcile must read the current state and converge, never act on the event
> payload. Missed or coalesced events are therefore harmless.

**Gotcha:** `GenerationChangedPredicate` filters out status-only and metadata-only updates —
including label and annotation changes. An operator that reacts to an annotation (e.g.
`force-sync`) never sees it; combine with `AnnotationChangedPredicate` via `predicate.Or`.

---

## The Reconcile Loop, Concretely

An operator watching `PostgresUser` objects implements the same `watch → compare → reconcile`
loop Tier 1 describes for built-in controllers:

```
function Reconcile(request):
    pu = get PostgresUser(request.namespace, request.name)       # from cache
    if pu == null:
        return                                                   # deleted; finalizer already ran
    if pu.deletionTimestamp != null:
        return handleDeletion(pu)                                # see Finalizers

    ensureFinalizer(pu)

    actualUser = queryPostgres("SELECT rolname FROM pg_roles WHERE rolname = $1", pu.spec.username)

    if actualUser == null:
        createPostgresUser(pu.spec.username, pu.spec.database, pu.spec.privileges)
        setCondition(pu, Ready=True, reason="UserCreated")
    elif actualUser.privileges != pu.spec.privileges:
        alterPostgresUserPrivileges(pu.spec.username, pu.spec.privileges)
        setCondition(pu, Ready=True, reason="PrivilegesUpdated")
    else:
        setCondition(pu, Ready=True, reason="InSync")

    pu.status.observedGeneration = pu.metadata.generation
    patchStatus(pu)                                              # PATCH /status, not PUT
    return RequeueAfter(10m)                                     # re-check external drift
```

- **The operator is the translator** — Kubernetes has no idea what a "database user" is; the
  reconciler maps declarative intent onto an imperative external API.
- **External drift needs `RequeueAfter`** — nothing in Kubernetes changes when a DBA drops the
  role by hand; only a timed requeue (or the 10h resync) notices.
- **Write status with a patch** — merge-patch or SSA on `/status` avoids conflicts with spec
  edits.

| Reconcile return | Effect |
|---|---|
| `Result{}, nil` | Done; `Forget` the key (reset backoff) |
| `Result{RequeueAfter: d}, nil` | Re-enqueue after `d`, no backoff growth |
| `Result{Requeue: true}, nil` | Re-enqueue with rate limiter (backoff) — deprecated in newer controller-runtime in favour of `RequeueAfter` |
| `Result{}, err` | Re-enqueue with rate limiter; error logged and counted |
| `Result{}, reconcile.TerminalError(err)` | Logged, **not** retried (controller-runtime 0.15+) |

**Gotcha:** reconcile must be **idempotent**. It is called on every relevant event, on every
resync, after every restart and after every leader change. An implementation that
unconditionally `CREATE USER`s will fail with "role already exists" on the next pass.

---

## Workqueue, Requeue and Backoff

The default controller rate limiter is `max(perItemExponential, overallTokenBucket)`.

**Worked example — per-item backoff with base 5 ms, cap 1000 s:**

| Failure # | Delay `5ms × 2^(n-1)` |
|---|---|
| 1 | 5 ms |
| 5 | 80 ms |
| 10 | 2.56 s |
| 15 | 81.9 s |
| 18 | 655 s |
| 19+ | capped at 1000 s (~16.7 min) |

- **Overall bucket** — 10 qps, burst 100 across all keys, so a mass failure of 5,000 objects
  re-enqueues at most ~10/s after the first 100.
- **Dedup** — a key already in the queue is not added twice; a key being processed and
  re-added is marked dirty and processed once more after the current run finishes.
- **One key, one worker** — the same key is never reconciled by two goroutines in one process.

**Worked example — sizing `MaxConcurrentReconciles`:**

- 2,000 CRs, each reconcile takes 200 ms (external API call).
- Startup / leader failover: the initial list enqueues all 2,000 keys.
- 1 worker: 2,000 × 0.2 s = **400 s** before the last object is reconciled.
- 8 workers: **50 s**, but 40 req/s against the external API — check its rate limit.
- Steady state: with `RequeueAfter: 10m`, 2,000 / 600 s ≈ 3.3 reconciles/s ≈ 0.7 worker busy.

```bash
# controller-runtime metrics (default :8080/metrics)
workqueue_depth{name="postgresuser"}
workqueue_queue_duration_seconds_bucket{name="postgresuser"}   # time waiting in queue
workqueue_work_duration_seconds_bucket{name="postgresuser"}    # time in Reconcile
workqueue_retries_total{name="postgresuser"}
controller_runtime_reconcile_total{controller="postgresuser",result="error|requeue|requeue_after|success"}
```

**Gotcha:** returning an error for a *permanent* condition (invalid spec) keeps the key in
backoff forever and inflates error metrics. Set a `Ready=False, reason=InvalidSpec` condition
and return `nil` (or `TerminalError`); the next spec change triggers a new reconcile anyway.

---

## Conflicting Concurrent Reconciles

**Worked example — two writers racing on the same object:**

1. A user updates `PostgresUser/alice` `spec.privileges` from `["SELECT"]` to
   `["SELECT","INSERT"]` while the operator is reconciling the same object from a cached copy.
2. Both copies have `metadata.resourceVersion: "1042"`.
3. The workqueue deduplicates by key (namespace/name), not by resourceVersion — the watch
   event for the user's edit marks the key dirty; it is **not** reconciled in parallel.
   `MaxConcurrentReconciles` controls cross-object parallelism only.
4. The real race is between the operator's write and the user's write landing in etcd. The
   user's edit bumps `resourceVersion` to `1043`; the operator's `Update` with `1042` is
   rejected by optimistic concurrency:
   ```
   Operation cannot be fulfilled on postgresusers.db.example.com "alice":
   the object has been modified; please apply your changes to the latest version and try again
   ```
5. **Correct handling** — treat `409 Conflict` as retriable: return the error (the framework
   requeues), or use `retry.RetryOnConflict` to refetch and reapply. The dirty mark from step 3
   guarantees another reconcile against the fresh object.

| Write method | Conflict behaviour | Use for |
|---|---|---|
| `Update` (PUT with RV) | 409 if RV stale | Rare; full-object replacement |
| `Patch` merge/JSON without RV | No conflict; last writer wins per field | Status, single fields |
| `Patch` with `MergeFromWithOptimisticLock` | 409 if stale | Safe read-modify-write |
| Server-side apply (`client.Apply`, field owner) | Conflict only on fields owned by another manager | Controllers managing a subset of fields |

> **Key insight:** the dangerous bug is not the 409 itself but **swallowing** it — the
> reconcile "succeeds" against stale data, status still shows `Ready=True` from before, and
> the user's edit is never acted upon until an unrelated trigger. It does not crash or log
> loudly; it just fails to converge.

**Gotcha:** reading your own write from the cache immediately after `Update` returns the *old*
object (cache lag). Never branch on a just-written value from the cached client; use the
object returned by the write or an uncached `APIReader`.

---

## Status and Conditions Conventions

Use `metav1.Condition` (`k8s.io/apimachinery/pkg/apis/meta/v1`) and the
`meta.SetStatusCondition` helper.

| Field | Meaning |
|---|---|
| `type` | CamelCase, e.g. `Ready`, `Progressing`, `Degraded` |
| `status` | `True` / `False` / `Unknown` |
| `observedGeneration` | Generation this condition was computed for |
| `lastTransitionTime` | Only changes when `status` changes |
| `reason` | CamelCase machine token: `UserCreated`, `ConnectionFailed` |
| `message` | Human detail |

- **Positive polarity for summary conditions** — `Ready=True` is good; tooling (`kubectl
  wait`, Argo CD health, kstatus) expects it.
- **Don't churn** — rewriting `lastTransitionTime` or a timestamp in `message` on every
  reconcile creates a write per reconcile and floods watchers.

```bash
kubectl wait postgresuser/alice --for=condition=Ready --timeout=120s
kubectl get pgu -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,GEN:.metadata.generation,OBS:.status.observedGeneration'
```

**Gotcha:** Argo CD and Flux compute health for CRs only if a health check exists (built-in
Lua or `kstatus` conventions). A CR without conventional conditions shows `Healthy`
regardless — see `08-gitops-delivery`.

---

## Finalizers and Deletion

```
kubectl delete pgu alice
   │
   ▼
API server: finalizers non-empty → set metadata.deletionTimestamp (+ deletionGracePeriodSeconds)
   │          object stays readable; spec becomes effectively frozen for new finalizers
   ▼
operator sees update → DeletionTimestamp != nil
   │   DROP ROLE alice in PostgreSQL (idempotent: IF EXISTS)
   │   remove "db.example.com/finalizer" from metadata.finalizers  (PATCH)
   ▼
finalizers empty → API server deletes from etcd → watch DELETE event
```

```go
const fin = "db.example.com/finalizer"
if pu.DeletionTimestamp.IsZero() {
    if controllerutil.AddFinalizer(pu, fin) { return ctrl.Result{}, r.Update(ctx, pu) }
} else {
    if controllerutil.ContainsFinalizer(pu, fin) {
        if err := r.dropRole(ctx, pu.Spec.Username); err != nil { return ctrl.Result{}, err }
        controllerutil.RemoveFinalizer(pu, fin)
        return ctrl.Result{}, r.Update(ctx, pu)
    }
}
```

| Stuck-deletion scenario | Cause | Resolution |
|---|---|---|
| CR `Terminating` forever | Operator not running / crash-looping | Restore the operator; it finishes cleanup |
| CR `Terminating`, operator running | Cleanup keeps erroring (external system gone) | Fix external access, or remove finalizer after manual cleanup |
| Namespace `Terminating` | CRs inside hold finalizers | `kubectl get ns x -o jsonpath='{.status.conditions}'` names the blocking resources |
| CRD `Terminating` | Instances still exist (`InstanceDeletionInProgress`) | CRs must be deleted first, which needs the operator |
| Operator uninstalled before its CRs | Helm/OLM removed the controller | Reinstall, delete CRs, then uninstall |

```bash
kubectl get pgu alice -o jsonpath='{.metadata.deletionTimestamp}{"  "}{.metadata.finalizers}'
kubectl get namespace shop -o jsonpath='{range .status.conditions[*]}{.type}={.status}: {.message}{"\n"}{end}'
# Last resort, ONLY after confirming the external resource is cleaned up by hand:
kubectl patch pgu alice --type=merge -p '{"metadata":{"finalizers":null}}'
```

> **Key insight:** removing a finalizer by hand does not run the cleanup — it *skips* it. The
> external database role stays forever. Treat finalizer removal as "I have done the cleanup
> manually".

**Gotcha:** deleting a CRD deletes **every CR of that type in every namespace**. A Helm chart
that templates CRDs under `templates/` (not `crds/`) deletes all instances on `helm
uninstall`; Helm deliberately never deletes or upgrades CRDs placed in `crds/`.

---

## Owner References and Garbage Collection

```yaml
metadata:
  ownerReferences:
    - apiVersion: db.example.com/v1
      kind: PostgresUser
      name: alice
      uid: 3f1c...           # GC matches on uid, not name
      controller: true       # at most one controller owner
      blockOwnerDeletion: true
```

| Propagation policy | Behaviour | Set by |
|---|---|---|
| `Background` (default for most clients) | Owner deleted now; GC deletes dependents afterwards | `kubectl delete` default |
| `Foreground` | Owner gets `foregroundDeletion` finalizer; deleted after dependents with `blockOwnerDeletion` | `--cascade=foreground` |
| `Orphan` | Dependents kept, ownerRefs removed | `--cascade=orphan` |

- **Scope rules** — a namespaced dependent may have a cluster-scoped owner; a cluster-scoped
  dependent cannot have a namespaced owner; cross-namespace owner references are invalid (GC
  treats the owner as absent and may **delete** the dependent; events
  `OwnerRefInvalidNamespace` since 1.20).
- **`controllerutil.SetControllerReference`** — sets ownerRef with `controller: true` and
  refuses if another controller already owns the object.
- **`Owns()`** in the builder — watches owned objects and enqueues the owner; a deleted Secret
  triggers a reconcile that recreates it.

**Gotcha:** an operator that sets an ownerReference with a wrong UID (e.g. after the owner was
recreated with the same name) makes GC treat the dependent as orphaned and delete it — a
"data disappeared after restore" bug common with backup/restore of CRs. See
[`kubernetes-backup-and-dr-velero.deep-dive.md`](kubernetes-backup-and-dr-velero.deep-dive.md).

---

## Leader Election and HA

Operators normally run 2+ replicas with exactly one active reconciler, coordinated via a
`coordination.k8s.io/v1` Lease.

```
replica A (leader) ── renew Lease every RetryPeriod(2s) ──► Lease.spec.renewTime
replica B (standby) ─ poll every 2s; acquire if renewTime + LeaseDuration(15s) < now
A loses API access ─► cannot renew within RenewDeadline(10s) ─► A exits (stops reconciling)
B acquires after ≤ 15s + 2s ─► starts informers ─► full list ─► enqueues every object
```

| Parameter | controller-runtime default | Trade-off |
|---|---|---|
| `LeaseDuration` | 15s | Longer = slower failover, safer against API blips |
| `RenewDeadline` | 10s | Must be < LeaseDuration |
| `RetryPeriod` | 2s | Lease write rate |
| `LeaderElectionReleaseOnCancel` | false | true = fast handover on graceful shutdown (only if the process exits right after) |

**Worked example — failover cost:** 50,000 CRs; new leader lists them (one LIST, paginated,
watch cache) then enqueues 50,000 keys. With the 10 qps/100 burst bucket applying only to
*retries*, initial adds are not rate-limited, so the queue spikes to 50,000; at 4 workers ×
50 ms per no-op reconcile ≈ 80 reconciles/s → **~10 min** of catch-up during which new changes
wait in queue.

**Gotcha:** leader election protects against two *healthy* replicas, not against a paused
process (GC pause, frozen VM) that resumes believing it still leads. Make external side
effects idempotent and, where it matters, fence them (e.g. check the Lease holder before
destructive operations).

---

## CRD Versioning and Conversion Webhooks

A CRD can serve multiple versions (`v1alpha1`, `v1beta1`, `v1`); exactly one is
`storage: true`. Objects are persisted in the storage version *at the time they were written*;
other served versions are converted on read and write.

```yaml
versions:
  - name: v1beta1
    served: true
    storage: false
    deprecated: true
    deprecationWarning: "db.example.com/v1beta1 PostgresUser is deprecated; use v1"
  - name: v1
    served: true
    storage: true
conversion:
  strategy: Webhook                     # None = only apiVersion rewritten
  webhook:
    conversionReviewVersions: ["v1"]
    clientConfig:
      service:
        name: postgresuser-conversion-webhook
        namespace: operator-system
        path: /convert
      caBundle: <base64 PEM>
```

| Strategy | When | Cost |
|---|---|---|
| `None` | Schemas identical except version string | Free |
| `Webhook` | Renamed/restructured fields | Webhook is called on **every** cross-version read, write and watch event |

**Removing an old version safely:**

1. Switch `storage: true` to the new version (new writes use it).
2. **Migrate stored objects** — rewrite each object (no-op update, e.g.
   `kubectl get pgu -A -o json | kubectl replace -f -`, or kube-storage-version-migrator /
   the in-tree `StorageVersionMigration` API, GA 1.37).
3. Check `kubectl get crd postgresusers.db.example.com -o jsonpath='{.status.storedVersions}'`.
4. Patch `status.storedVersions` to drop the old version (only after step 2).
5. Set `served: false` for the old version; remove it from the CRD in a later release.

**Gotcha:** a conversion webhook outage breaks **reads** too — the API server must call it to
serve a `v1beta1` read of an object stored as `v1`, and to serve watch events to clients
watching the other version. A widely used CRD can become unreadable (and its controllers'
informers fail to sync) while etcd data is intact. Conversion webhooks are a hard runtime
dependency for as long as more than one version is served.

---

## Scale and Performance Limits

| Limit | Value | Consequence |
|---|---|---|
| Max object size | ~1.5 MiB (etcd `--max-request-bytes` default) | `etcdserver: request is too large`; don't put blobs in CRs |
| CRDs per cluster | No hard cap; discovery/OpenAPI cost grows | Hundreds of CRDs (e.g. Crossplane providers) slow `kubectl` discovery and API server memory |
| Objects per CRD | Tens of thousands fine; 100k+ needs care | LIST cost, informer memory in every watching controller |
| Watchers | Each controller watching a CRD caches all of it | Memory = objects × size × controllers |
| Status write rate | Every write = etcd write + watch fan-out | Heartbeat-style status timestamps are an anti-pattern |

- **Aggregated discovery** (beta 1.27, GA 1.30) — one request returns all groups, cutting the
  per-CRD discovery fan-out that made `kubectl` slow with many CRDs.
- **Cache scoping** — `cache.Options{DefaultNamespaces: ...}` or label/field selectors per
  object type bound operator memory; caching all Secrets cluster-wide is the usual OOM cause.
- **`selectableFields`** (alpha 1.30, beta 1.31, GA 1.32) — lets CRDs declare fields usable in
  `--field-selector`, enabling server-side filtering instead of client-side.

**Gotcha:** an operator that `Owns(&corev1.Secret{})` caches **every Secret in the cluster** by
default. On a large cluster that is gigabytes of RAM and a broad RBAC grant — scope the cache.

---

## Observability of Operators

| Signal | Metric / source | Alert on |
|---|---|---|
| Error rate | `controller_runtime_reconcile_errors_total` | Sustained rate > 0 |
| Latency | `controller_runtime_reconcile_time_seconds` | p99 growing |
| Backlog | `workqueue_depth`, `workqueue_queue_duration_seconds` | Depth not draining |
| Retries | `workqueue_retries_total` | Same keys retrying |
| Leadership | `leader_election_master_status` | No replica = 1 |
| Convergence | `generation` vs `status.observedGeneration` | Lag > N minutes |
| Health | `/healthz`, `/readyz` on `:8081` | Probe failures |

**Gotcha:** standby replicas report `workqueue_depth=0` and no errors — dashboards that average
across replicas hide a broken leader. Filter on the leader or sum.

---

## Failure Modes and Debugging

| Symptom | Likely cause | First check |
|---|---|---|
| CR created, status empty | Operator down, RBAC missing for the CR, wrong watch namespace | Operator logs; `kubectl auth can-i list pgu --as=system:serviceaccount:op:op` |
| `observedGeneration` lags | Reconcile erroring or queue backlog | `workqueue_depth`, logs filtered by object name |
| Operator OOMKilled at start | Caching too much (all Secrets/ConfigMaps) | Heap profile; scope cache |
| Status flips constantly | Two controllers writing the same field; non-deterministic status | `managedFields` on the object |
| `failed to list *v1.X: ... the server could not find the requested resource` | CRD not installed or version not served | `kubectl get crd`, `served` flags |
| `conversion webhook for db.example.com/v1beta1 ... failed` | Conversion webhook down / TLS | Webhook pods, `caBundle` |
| Updates silently lost | 409 swallowed; status written with PUT | Code review of write paths |
| Thundering reconcile every 10h | `SyncPeriod` resync of all objects | Expected; ensure no-op reconciles are cheap |
| CRD apply fails `metadata.annotations: Too long` | Client-side apply stores the whole CRD in `last-applied` (256 KiB limit) | `kubectl apply --server-side` |

```bash
kubectl get pgu alice -o yaml --show-managed-fields | yq '.metadata.managedFields[] | [.manager, .operation, .subresource]'
kubectl -n operator-system logs deploy/pg-operator | grep '"name":"alice"'
kubectl get lease -n operator-system
kubectl get --raw /apis/db.example.com/v1 | jq '.resources[].name'
```

**Gotcha:** the large-CRD `last-applied-configuration` annotation failure is extremely common
with big operators (Prometheus Operator, Crossplane). Install CRDs with `--server-side`.

---

## When to Write an Operator vs a Plain Controller

Kubebuilder and Operator SDK scaffold the same controller-runtime manager/reconciler —
"operator" is the name for this pattern applied to (often external, stateful) domain logic.

| Need | Tool |
|---|---|
| One-shot provisioning, no drift correction | Job, Helm hook, CI-driven Terraform |
| Templating many K8s objects from one spec | Helm/Kustomize, or a composition tool (Crossplane compositions, KRO) |
| Policy/validation only | CEL in the CRD, VAP, Kyverno |
| Continuous drift correction of external state | Operator |
| Stateful lifecycle (failover, backup, upgrade orchestration) | Operator (capability levels 3–5) |

- **Operator Framework capability levels** — 1 Basic install, 2 Seamless upgrades, 3 Full
  lifecycle (backup, failure recovery), 4 Deep insights (metrics, alerts), 5 Auto pilot
  (auto-scaling, tuning).
- **Running cost** — every operator is a long-lived, privileged process per cluster with its
  own upgrade, RBAC, cache memory and on-call surface.

GitOps reconcilers (Argo CD, Flux) are the same loop at the deployment level — see
`08-gitops-delivery`.

**Gotcha:** operators that create cloud resources (databases, buckets) turn `kubectl delete`
into a data-destroying action. Default to a `deletionPolicy: Retain` field and make destructive
cleanup explicit.

---

## Interview / Review Questions

1. A CRD exists and CRs are accepted, but nothing happens. What does that tell you, and what do
   you check?
2. Why does enabling the status subresource change how `metadata.generation` behaves, and why
   does that matter for `observedGeneration`?
3. Explain level-triggered vs edge-triggered reconciliation and why controller-runtime is
   designed around the former.
4. Can the same object be reconciled concurrently by two workers in one controller? By two
   replicas? What prevents each?
5. Your reconcile returns an error on every call for one object. Describe the retry timeline
   with default rate limiters.
6. A namespace is stuck `Terminating`. Walk through finding the cause and the safe resolution.
7. What happens to existing CRs when you delete the CRD? How does Helm treat CRDs in `crds/`?
8. How do you safely remove a deprecated served version from a CRD that has been in production
   for two years?
9. Why does a conversion webhook outage break reads, not just writes?
10. Your operator OOMs on a 3,000-node cluster but not in staging. What is the most likely
    cause?
11. When would you return `RequeueAfter` instead of an error, and when `TerminalError`?
12. CEL validation vs a validating webhook for a CRD — trade-offs and the cost-budget pitfall.
