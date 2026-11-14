# Deep Dive: Pod Security Standards

> **Scope:** why PodSecurityPolicy was removed, the three Pod Security Standards profiles and
> their exact controls, how the built-in Pod Security Admission (PSA) controller evaluates
> requests, modes, version pinning, exemptions, rollout and migration, the runtime checks PSA
> does *not* do, and when to add ValidatingAdmissionPolicy or a policy engine. Tier 1 overview:
> `../kubernetes.md`. Related: `admission-control-webhooks.deep-dive.md` (admission chain),
> `kubernetes-security-hardening-cis.deep-dive.md` (securityContext, user namespaces),
> `multi-tenancy-isolation-models.deep-dive.md` (tenant boundaries),
> `../../01-linux-systems/deep-dives/linux-security-modules-selinux-apparmor.deep-dive.md` (LSMs),
> `../../05-containers-docker/deep-dives/container-escape-vulnerabilities.deep-dive.md`.

## Table of Contents

- [Why PSP Was Removed and PSS Replaced It](#why-psp-was-removed-and-pss-replaced-it)
- [How Pod Security Admission Works](#how-pod-security-admission-works)
- [The Three Profiles](#the-three-profiles)
- [Control-by-Control Reference](#control-by-control-reference)
- [Modes Enforce Warn Audit](#modes-enforce-warn-audit)
- [Version Pinning](#version-pinning)
- [Cluster Defaults and Exemptions](#cluster-defaults-and-exemptions)
- [A Restricted-Compliant Pod Spec](#a-restricted-compliant-pod-spec)
- [Runtime Checks PSA Does Not Do](#runtime-checks-psa-does-not-do)
- [Worked Example a Restricted Namespace Rejecting a Workload](#worked-example-a-restricted-namespace-rejecting-a-workload)
- [Rolling Out PSA Across a Cluster](#rolling-out-psa-across-a-cluster)
- [Worked Example Fleet Rollout Numbers](#worked-example-fleet-rollout-numbers)
- [Migration From PodSecurityPolicy](#migration-from-podsecuritypolicy)
- [Beyond PSA ValidatingAdmissionPolicy and Policy Engines](#beyond-psa-validatingadmissionpolicy-and-policy-engines)
- [Managed Platform Notes](#managed-platform-notes)
- [Failure Modes and How to Debug Them](#failure-modes-and-how-to-debug-them)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Why PSP Was Removed and PSS Replaced It

| | PodSecurityPolicy (PSP) | Pod Security Admission (PSA) |
|---|---|---|
| Status | Deprecated 1.21, **removed 1.25** | Beta 1.23 (on by default), **GA 1.25** |
| Policy object | Cluster-scoped `PodSecurityPolicy` objects, any number | None — three fixed profiles defined in code |
| Selection | RBAC `use` verb on a PSP for the pod's SA **or** the requesting user | Labels on the **namespace** |
| Which policy applies | First PSP (alphabetical, non-mutating preferred) that admits the pod — hard to predict | Exactly the profile on the namespace label |
| Mutation | Yes — could default `runAsUser`, capabilities, seccomp | **No** — validate only |
| Granularity | Field-by-field custom | Three profiles; custom rules need another tool |
| Dry-run / staging | None built in | `warn` and `audit` modes, `--dry-run=server` on labels |

- **The design flaw** — "what policy applies to this pod" required tracing RBAC bindings to many
  PSP objects for both the pod's ServiceAccount and the *user who created the Deployment* (who is
  not the one creating the pod), a frequent source of accidental privilege.
- **The replacement** — a namespace label picks one of three profiles; nothing else to bind.

```bash
kubectl label namespace team-a \
  pod-security.kubernetes.io/enforce=restricted \
  pod-security.kubernetes.io/enforce-version=v1.31 \
  pod-security.kubernetes.io/warn=restricted \
  pod-security.kubernetes.io/audit=restricted
```

> **Key insight:** PSA trades flexibility for predictability. The policy for a pod is readable from
> one namespace label; anything finer-grained is deliberately pushed to a separate policy layer.

**Gotcha:** removing PSP also removed its *mutation*. Pods that passed under PSP because PSP
silently injected `runAsUser` or dropped capabilities fail PSA until those fields are written
explicitly into the manifests.

---

## How Pod Security Admission Works

```
 API request (CREATE/UPDATE pod, or workload with pod template)
   -> authn/authz
   -> mutating admission (webhooks, defaults)      <- PSA sees the FINAL mutated spec
   -> schema validation
   -> validating admission: PodSecurity plugin (built into kube-apiserver)
        read namespace labels (enforce/audit/warn + versions), cluster defaults, exemptions
        evaluate pod spec fields against profile@version
        enforce violation  -> 403 Forbidden            (pods only)
        warn violation     -> HTTP Warning header      (pods and workload templates)
        audit violation    -> audit event annotation   (pods and workload templates)
   -> other validating webhooks -> etcd
```

| Request | Enforce | Warn | Audit |
|---|---|---|---|
| Pod CREATE | ✓ | ✓ | ✓ |
| Pod UPDATE (spec change) | ✓ | ✓ | ✓ |
| Pod UPDATE touching only metadata, tolerations, `activeDeadlineSeconds` | ignored | ignored | ignored |
| `pods/ephemeralcontainers` (kubectl debug) | ✓ | ✓ | ✓ |
| Deployment / StatefulSet / DaemonSet / Job / CronJob / ReplicaSet / RC / PodTemplate | **✗ — not enforced** | ✓ | ✓ |
| Namespace label change | Evaluates **existing** pods, returns warnings only | — | — |

- **Static check only** — PSA compares declared fields; it never inspects images, processes or
  runtime behaviour.
- **After mutation** — a mutating webhook that adds a privileged sidecar (some service meshes'
  init containers need `NET_ADMIN`) is evaluated too; the namespace profile must accommodate it.

> **Key insight:** enforce applies to **Pods**, not to Deployments. A violating Deployment is
> accepted; its ReplicaSet then fails to create pods. The developer sees success in `kubectl
> apply` and an empty ReplicaSet.

**Gotcha:** PSA is skipped entirely for exempt namespaces/users/RuntimeClasses — and the
exemption check uses the **requesting user of the pod**, which for controller-created pods is the
ReplicaSet/Job controller, not the human who applied the Deployment.

---

## The Three Profiles

| Profile | Intent | Typical namespaces |
|---|---|---|
| **Privileged** | No restrictions | CNI, CSI node plugins, monitoring agents needing host access, `kube-system` |
| **Baseline** | Block known privilege escalations while accepting most unmodified images | Default for general workloads during migration; legacy apps |
| **Restricted** | Current hardening best practice, at the cost of compatibility | Application namespaces, multi-tenant clusters |

```
 Privileged  ⊃  Baseline  ⊃  Restricted     (each allows a subset of the previous)
   anything      no host ns,      + non-root, drop ALL,
                 no privileged,   seccomp required,
                 no hostPath,     no privilege escalation,
                 default caps     restricted volume types
```

**Gotcha:** `Restricted` is not a drop-in default for existing workloads — any image that runs as
root, needs a writable `/` owned by root, or does not set a `securityContext` fails it. That is
why `warn` and `audit` exist.

---

## Control-by-Control Reference

### Baseline (and therefore also Restricted)

| Control | Field(s) | Allowed |
|---|---|---|
| Host namespaces | `spec.hostNetwork`, `hostPID`, `hostIPC` | unset / `false` |
| Privileged | `securityContext.privileged` (all container types) | unset / `false` |
| Windows HostProcess | `securityContext.windowsOptions.hostProcess` | unset / `false` |
| Capabilities | `capabilities.add` | Only the default set: `AUDIT_WRITE`, `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `MKNOD`, `NET_BIND_SERVICE`, `SETFCAP`, `SETGID`, `SETPCAP`, `SETUID`, `SYS_CHROOT` |
| HostPath volumes | `spec.volumes[*].hostPath` | **Forbidden** (any path) |
| Host ports | `ports[*].hostPort` | unset / `0` |
| AppArmor | `appArmorProfile.type` (field GA 1.31) or legacy annotation | unset, `RuntimeDefault`, `Localhost` — not `Unconfined` |
| SELinux | `seLinuxOptions.type` | unset, `container_t`, `container_init_t`, `container_kvm_t` (newer versions add `container_engine_t`); `user`/`role` must be unset |
| `/proc` mount | `securityContext.procMount` | `Default` |
| Seccomp | `seccompProfile.type` | unset, `RuntimeDefault`, `Localhost` — **not `Unconfined`** |
| Sysctls | `spec.securityContext.sysctls` | Safe set only (e.g. `kernel.shm_rmid_forced`, `net.ipv4.ip_local_port_range`, `net.ipv4.tcp_syncookies`, `net.ipv4.ping_group_range`, `net.ipv4.ip_unprivileged_port_start`; set extended in later versions) |

### Restricted (adds to Baseline)

| Control | Field(s) | Required |
|---|---|---|
| Volume types | `spec.volumes[*]` | Only `configMap`, `csi`, `downwardAPI`, `emptyDir`, `ephemeral`, `persistentVolumeClaim`, `projected`, `secret` |
| Privilege escalation | `allowPrivilegeEscalation` | **explicitly `false`** on every container |
| Run as non-root | `runAsNonRoot` | **`true`** at pod level or on every container |
| Non-root UID | `runAsUser` | not `0` (if set) |
| Seccomp | `seccompProfile.type` | **explicitly** `RuntimeDefault` or `Localhost` (pod or every container) |
| Capabilities | `capabilities.drop` / `add` | drop must include `ALL`; add only `NET_BIND_SERVICE` |

- **Init and ephemeral containers** — every check applies to `initContainers` and
  `ephemeralContainers`, not only `containers`.
- **Pod vs container level** — `runAsNonRoot` and `seccompProfile` may be set once at
  `spec.securityContext`; `allowPrivilegeEscalation` and `capabilities` exist only per container.
- **User namespaces** — pods with `hostUsers: false` are exempt from the `runAsNonRoot`/
  `runAsUser` checks (Baseline also relaxes `procMount`), since root in the pod is unprivileged
  on the host. The old `UserNamespacesPodSecurityStandards` alpha gate is gone (removed in 1.35).

**Gotcha:** Baseline forbids **all** `hostPath` volumes, including read-only `/var/log` mounts
used by log shippers — log agents belong in a `privileged` (or exempt) namespace, not in the
application namespace with a downgraded profile.

---

## Modes Enforce Warn Audit

| Mode | Label | Effect on violation | Visible to |
|---|---|---|---|
| `enforce` | `pod-security.kubernetes.io/enforce` | Pod rejected (403) | Caller (for direct pods), controller events (for templates) |
| `warn` | `pod-security.kubernetes.io/warn` | Request allowed, `Warning:` returned | Whoever runs kubectl/Helm/Argo (if it surfaces warnings) |
| `audit` | `pod-security.kubernetes.io/audit` | Request allowed, audit annotation | Audit log readers |

```text
# warn on a Deployment (accepted)
Warning: would violate PodSecurity "restricted:latest": allowPrivilegeEscalation != false
(container "app" must set securityContext.allowPrivilegeEscalation=false), ...
deployment.apps/legacy-app created

# audit annotations on the audit event
"pod-security.kubernetes.io/audit-violations": "would violate PodSecurity \"restricted:latest\": ..."
"pod-security.kubernetes.io/enforce-policy": "baseline:v1.31"
```

- **Independence** — the three modes can carry different profiles and versions simultaneously,
  e.g. `enforce=baseline`, `warn=restricted`, `audit=restricted`: block the dangerous, surface the
  gap, record it centrally.
- **Missing label** — falls back to cluster defaults (upstream default: `privileged` for all modes).

**Gotcha:** `audit` mode needs an audit policy that records the relevant requests at `Metadata`
level or higher — on a cluster without audit logging (EKS control plane `audit` log type disabled),
audit-mode violations go nowhere.

---

## Version Pinning

```bash
kubectl label ns team-a pod-security.kubernetes.io/enforce-version=v1.31 --overwrite
```

- **Meaning** — evaluate using the profile definition *as it was* in that Kubernetes version.
- **`latest`** (default) — the definition of the running API server version; profiles can
  tighten across releases (e.g. `runAsUser != 0` was added to Restricted in 1.23).
- **Forward pin** — a version newer than the server is treated as `latest`.

| Pin | Pros | Cons |
|---|---|---|
| `latest` for `enforce` | Always current hardening | An upgrade can start rejecting previously valid pods |
| Pinned for `enforce`, `latest` for `warn`/`audit` | Stable enforcement; upgrade-time changes visible as warnings first | Pins must be bumped deliberately |

**Gotcha:** an upgrade that tightens a profile does not affect running pods — the next reschedule
(node drain, rollout) is when pods start getting rejected. Pin `enforce-version` and let `warn`
on `latest` show the gap before bumping.

---

## Cluster Defaults and Exemptions

Configured on the API server via `--admission-control-config-file` (self-managed clusters only):

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: PodSecurity
    configuration:
      apiVersion: pod-security.admission.config.k8s.io/v1      # v1 since 1.25
      kind: PodSecurityConfiguration
      defaults:                         # for namespaces WITHOUT labels
        enforce: "baseline"
        enforce-version: "latest"
        audit: "restricted"
        audit-version: "latest"
        warn: "restricted"
        warn-version: "latest"
      exemptions:
        usernames: []                   # requesting users fully exempt
        runtimeClasses: []              # e.g. ["kata"] — sandboxed pods exempt
        namespaces: ["kube-system"]
```

| Exemption | Matches | Risk |
|---|---|---|
| `namespaces` | Any pod in the namespace | Anyone who can create pods there gets privileged |
| `usernames` | The authenticated requester | Controllers create pods, so exempting a human does nothing for Deployments; exempting a controller SA exempts everything it creates |
| `runtimeClasses` | `spec.runtimeClassName` | Tenants can set the RuntimeClass themselves unless restricted by policy |

**Gotcha:** never exempt `system:serviceaccount:kube-system:replicaset-controller` (or similar
controller identities) to "fix" one workload — it exempts every pod created from every ReplicaSet
in the cluster.

---

## A Restricted-Compliant Pod Spec

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, namespace: team-a }
spec:
  replicas: 3
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      automountServiceAccountToken: false
      securityContext:                       # pod level: applies to all containers
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: app
          image: registry.example.com/web@sha256:3f1c...        # digest-pinned
          ports: [{ containerPort: 8080 }]                     # >1024: no NET_BIND_SERVICE needed
          securityContext:                   # container level: only here
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true     # not required by Restricted, recommended
            capabilities: { drop: ["ALL"] }
          volumeMounts: [{ name: tmp, mountPath: /tmp }]
          resources:
            requests: { cpu: 100m, memory: 128Mi }
            limits:   { memory: 256Mi }
      volumes:
        - name: tmp
          emptyDir: { sizeLimit: 64Mi }
```

| Field | Required by Restricted | Why it is there |
|---|---|---|
| `runAsNonRoot: true` | Yes | Kubelet refuses UID 0 at start |
| `runAsUser: 10001` | No (but avoids image-USER pitfalls) | Numeric UID makes `runAsNonRoot` verifiable |
| `seccompProfile: RuntimeDefault` | Yes | Blocks ~40+ dangerous syscalls (runtime-specific list) |
| `allowPrivilegeEscalation: false` | Yes | Sets `no_new_privs`; setuid binaries cannot gain privileges |
| `capabilities.drop: [ALL]` | Yes | Removes the default capability set |
| `readOnlyRootFilesystem` | No | Stops writes to image layers; needs writable `emptyDir` for `/tmp` |

**Gotcha:** `readOnlyRootFilesystem: true` breaks apps that write caches, PID files or temp files
to `/` paths — the error is an application-level `EROFS`/`read-only file system`, often only on
the first code path that writes.

---

## Runtime Checks PSA Does Not Do

| Check | Who does it | Failure symptom |
|---|---|---|
| Image actually runs as non-root | **Kubelet**, at container create, when `runAsNonRoot: true` | `CreateContainerConfigError: container has runAsNonRoot and image will run as root` |
| Image `USER` is a name, not a UID | Kubelet cannot resolve names | `container has runAsNonRoot and image has non-numeric user (appuser), cannot verify user is non-root` |
| Localhost seccomp profile exists on node | Runtime | `CreateContainerError` / `failed to load seccomp profile` |
| AppArmor profile loaded on node | Kubelet/runtime | Pod rejected at kubelet admission (`AppArmor` reason) |
| Syscall behaviour, exploits | Seccomp/LSM at runtime, runtime detection (Falco) | — |
| Image provenance | Signature verification policy (Kyverno/Connaisseur/Sigstore policy-controller) | — |

```dockerfile
# Fix for both kubelet errors: numeric, non-root USER in the image
RUN addgroup -g 10001 app && adduser -D -u 10001 -G app app
USER 10001:10001
```

> **Key insight:** PSA admits a spec; the kubelet still has to make it true. A pod can pass PSA
> and then fail at container creation because the image contradicts the declared
> `runAsNonRoot`.

**Gotcha:** PSA passing means *declared* configuration is safe — a correctly configured pod
running a vulnerable binary still gets exploited. PSA is one admission layer, not runtime security.

---

## Worked Example a Restricted Namespace Rejecting a Workload

**Scenario:** `team-a` is labelled `enforce=restricted` (no `warn` label). A developer applies:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: legacy-app, namespace: team-a }
spec:
  replicas: 2
  selector: { matchLabels: { app: legacy-app } }
  template:
    metadata: { labels: { app: legacy-app } }
    spec:
      containers:
        - name: app
          image: legacy-registry/old-app:2.3
          securityContext:
            capabilities:
              add: ["NET_ADMIN"]
```

1. **`kubectl apply` succeeds** — `deployment.apps/legacy-app created`. Enforce does not evaluate
   workload templates; without a `warn` label nothing is printed.
2. **No pods appear.**
   ```bash
   kubectl get deploy,rs -n team-a -l app=legacy-app
   # deployment.apps/legacy-app   0/2   0   0
   # replicaset.apps/legacy-app-7d9f8c   2   0   0
   kubectl describe rs -n team-a legacy-app-7d9f8c | sed -n '/Events/,$p'
   ```
   ```text
   Warning  FailedCreate  replicaset-controller  Error creating: pods "legacy-app-7d9f8c-x2l4q" is forbidden:
   violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "app" must set
   securityContext.allowPrivilegeEscalation=false), unrestricted capabilities (container "app" must set
   securityContext.capabilities.drop=["ALL"]; container "app" must not include "NET_ADMIN" in
   securityContext.capabilities.add), runAsNonRoot != true (pod or container "app" must set
   securityContext.runAsNonRoot=true), seccompProfile (pod or container "app" must set
   securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
   ```
3. **Via Helm or Argo CD** — the release/sync shows *success* (the Deployment was created); the
   failure surfaces only as a Progressing/Degraded health status or `helm --wait` timeout. Read the
   ReplicaSet events, not the tool summary.
4. **Triage the four violations:**

   | Violation | Class | Fix |
   |---|---|---|
   | `allowPrivilegeEscalation != false` | Field missing | Add `false` |
   | `runAsNonRoot != true` | Field missing (+ image check) | Add `true`; verify image USER is numeric non-root |
   | `seccompProfile` | Field missing | `RuntimeDefault` |
   | `NET_ADMIN` in `capabilities.add` | **Functional incompatibility** | Not fixable in YAML |

5. **`NET_ADMIN` is not allowed by Baseline either** — it is outside the default capability set.
   Moving this workload to a `baseline` namespace does not help; only `privileged` admits it.
6. **Real decision (architectural):**
   - Re-examine the need — `NET_ADMIN` is typically for iptables/routing/VPN tooling; a CNI
     feature, a mesh sidecar injected by the platform, or a node-level agent may remove it.
   - If it is genuinely required, run it in a dedicated, reviewed `privileged` namespace with its
     own RBAC — never downgrade the shared application namespace.
7. **Prevention** — add `warn=restricted` to every namespace so the apply prints the violation,
   and a CI step: `kubectl apply --dry-run=server` against a cluster with the target labels.

**Gotcha:** the PSA message lists every violated field — the skill is separating "add a field"
fixes from capability requirements that no profile short of `privileged` admits.

---

## Rolling Out PSA Across a Cluster

```bash
# 1. Which namespaces would break, today, for a given profile? (no change made)
kubectl label --dry-run=server --overwrite ns --all pod-security.kubernetes.io/enforce=baseline
# Warning: existing pods in namespace "logging" violate the new PodSecurity enforce level "baseline:latest"
# Warning: fluent-bit-8xk2p: hostPath volumes
# namespace/logging labeled (server dry run)

# 2. Inventory current labels
kubectl get ns -L pod-security.kubernetes.io/enforce,pod-security.kubernetes.io/warn,pod-security.kubernetes.io/audit
```

| Phase | Labels | Exit criterion |
|---|---|---|
| 0. Inventory | none | Dry-run warnings listed per namespace |
| 1. Observe | `warn=restricted`, `audit=restricted` | One full deploy cycle for every workload |
| 2. Baseline enforce | `enforce=baseline` + warn/audit restricted | Zero baseline violations in audit |
| 3. Restricted enforce | `enforce=restricted`, pinned version | Zero restricted violations for 2 weeks |
| 4. Default for new namespaces | Cluster default or namespace template | Every new namespace labelled at creation |

```promql
# Violations by namespace profile and mode (API server metrics)
sum by (policy_level, mode, decision) (rate(pod_security_evaluations_total[1h]))
sum(rate(pod_security_exemptions_total[1h]))
```

**Gotcha:** `warn` is only as good as the tool showing it — Argo CD and some CI wrappers discard
API warnings. Use `audit` plus a log query as the source of truth during observation.

---

## Worked Example Fleet Rollout Numbers

**Cluster:** 42 namespaces, 310 workloads. Goal: `enforce=restricted` for application namespaces.

| Step | Result |
|---|---|
| Dry-run `enforce=baseline` on all | 6 namespaces with violations: `kube-system`, `logging`, `monitoring`, `istio-system`, `cni`, `team-legacy` |
| Platform namespaces (5) | Labelled `privileged` explicitly, RBAC limited to platform team |
| Dry-run `enforce=restricted` on remaining 37 | 118 of 284 workloads violate |
| Violation breakdown | 96 missing `seccompProfile`/`allowPrivilegeEscalation`/`drop ALL` only; 17 image runs as root; 3 `hostPort`; 2 `NET_ADMIN` |
| Field-only fixes (96) | Helm library chart default `securityContext` → fixed in one release |
| Root images (17) | Rebuilt with numeric `USER`; 4 needed writable paths moved to `emptyDir` |
| `hostPort` (3) | Replaced with Service/NodePort |
| `NET_ADMIN` (2) | Moved to a dedicated privileged namespace after review |

- **Effort shape** — ~80% of violations were missing fields fixable centrally; the long tail
  (root images, capabilities) took most of the calendar time.
- **Timeline** — observe 2 weeks, baseline enforce week 3, restricted enforce week 6.

**Gotcha:** fixing the shared Helm library chart fixes manifests, not running pods — each workload
still needs a redeploy before it is actually compliant, and dormant CronJobs only prove compliance
when they next run.

---

## Migration From PodSecurityPolicy

PSP objects have no schema-level PSA equivalent; migration is a conceptual translation:

1. **Inventory** PSPs and who can `use` each (RoleBindings/ClusterRoleBindings for SAs and users).
   ```bash
   kubectl get psp                                  # only on clusters < 1.25
   kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.annotations.kubernetes\.io/psp}{"\n"}{end}' | sort | uniq -c
   ```
   The `kubernetes.io/psp` annotation records which PSP admitted each running pod.
2. **Eliminate mutation** — for every field the PSP defaulted (`runAsUser`, `fsGroup`, default
   capabilities, seccomp annotations), write it explicitly into manifests.
3. **Map to a profile** per namespace — default-ish PSPs ≈ Baseline; hardened PSPs ≈ Restricted.
   Community tools (e.g. `pspmigrator`) can suggest a profile; verify their maintenance status.
4. **Label in `warn` + `audit`**, observe a full deploy cycle, then `enforce`.
5. **Custom rules PSA cannot express** (allowed registries, specific hostPath allow-lists, UID
   ranges) — move to ValidatingAdmissionPolicy, Kyverno or Gatekeeper.
6. **Disable PSP** (remove from `--enable-admission-plugins`) before upgrading to 1.25.

| PSP field | PSA equivalent |
|---|---|
| `privileged`, `hostNetwork/PID/IPC`, `hostPorts` | Baseline |
| `allowedCapabilities`, `requiredDropCapabilities` | Baseline (default set) / Restricted (`drop ALL`) |
| `runAsUser: MustRunAsNonRoot` | Restricted `runAsNonRoot` |
| `runAsUser: MustRunAs` ranges | **None** — policy engine |
| `allowedHostPaths` (path allow-list) | **None** — Baseline forbids all hostPath |
| `volumes` allow-list | Restricted's fixed list |
| `fsGroup`, `supplementalGroups` ranges | **None** — policy engine |
| `readOnlyRootFilesystem: true` | **None** — policy engine |
| `allowedProfileNames` (seccomp/AppArmor annotations) | Baseline/Restricted seccomp rules |
| Defaulting (`defaultAddCapabilities`, defaults for user) | **None** — PSA never mutates |

**Gotcha:** clusters upgraded to 1.25 with PSP still configured fail to start the API server with
an unknown admission plugin — PSP must be removed from the plugin list first.

---

## Beyond PSA ValidatingAdmissionPolicy and Policy Engines

| | PSA | ValidatingAdmissionPolicy (VAP) | Kyverno | OPA Gatekeeper |
|---|---|---|---|---|
| Delivery | Built-in | Built-in (GA 1.30) | Webhook + controllers | Webhook + controllers |
| Language | Fixed profiles | CEL | CEL in YAML | Rego |
| Mutate | No | No (MutatingAdmissionPolicy does it, GA 1.36) | Yes | Yes (Assign/AssignMetadata) |
| Generate resources | No | No | Yes | No |
| Audit existing objects | Via namespace dry-run | No (admission only) | Yes (background scans) | Yes (audit controller) |
| Availability risk | None | None | Webhook on critical path | Webhook on critical path |
| Best for | Pod security baseline | Simple custom validation without webhooks | Platform guardrails + defaults | Complex cross-object policy |

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: no-latest-tag }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    - expression: "object.spec.containers.all(c, !c.image.endsWith(':latest') && c.image.contains(':'))"
      message: "containers must use an explicit, non-latest tag or digest"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: no-latest-tag }
spec:
  policyName: no-latest-tag
  validationActions: ["Deny"]           # or ["Warn", "Audit"] for staged rollout
  matchResources:
    namespaceSelector:
      matchLabels: { pod-security.kubernetes.io/enforce: restricted }
```

- **Layering** — PSA for the standard profile, VAP for cheap custom checks, a policy engine only
  where mutation, generation or cross-object logic is required.

**Gotcha:** string checks on image references are easy to get wrong — the expression above passes
`registry:5000/app` (the port supplies the `:`) although it has no tag. Test CEL against real
image strings with `validationActions: ["Warn", "Audit"]` before switching to `Deny`.

---

## Managed Platform Notes

| Platform | PSA behaviour |
|---|---|
| Upstream / kubeadm | PSA enabled; default `privileged` for unlabelled namespaces unless `AdmissionConfiguration` sets defaults |
| Amazon EKS | PSA enabled (1.23+); no way to pass `AdmissionConfiguration`, so unlabelled namespaces are effectively `privileged` — label every namespace |
| GKE Standard | PSA enabled; label namespaces |
| GKE Autopilot | Additional built-in restrictions beyond PSA (privileged pods and many host features blocked) |
| OpenShift | Security Context Constraints (SCC) plus PSA label synchronisation |

**Gotcha:** on managed control planes the "secure default" must live in namespace provisioning
(GitOps namespace module, Kyverno generate/mutate on Namespace) because the cluster-wide default
cannot be changed.

---

## Failure Modes and How to Debug Them

| Symptom | Cause | Debug |
|---|---|---|
| Deployment created, 0 pods | Enforce violation on pod creation | `kubectl describe rs` → `FailedCreate` |
| DaemonSet `DESIRED 5 CURRENT 0` | Same, DaemonSet controller | `kubectl describe ds` events |
| CronJob runs nothing | Job controller cannot create pods | `kubectl describe job` from the CronJob |
| `CreateContainerConfigError` after passing PSA | Image runs as root / non-numeric USER | `kubectl describe pod` event text |
| `kubectl debug` rejected | Ephemeral container violates namespace profile | `--profile=restricted`, non-root debug image |
| Mesh-injected pods rejected | Injected init container needs `NET_ADMIN`/`NET_RAW` | Use mesh CNI plugin mode; check injected spec |
| Pods rejected only after cluster upgrade | `enforce-version: latest` picked up a tightened profile | Compare pinned vs latest via warn label |
| No warnings shown in CI | Tool drops `Warning` headers | `kubectl apply --dry-run=server` directly |
| Audit violations missing | No audit policy / log type disabled | Provider audit logging config |
| Namespace label reverted | GitOps owns the Namespace object | Change it in the namespace repo |

```bash
# Every controller that failed to create pods, cluster-wide, with the PSA message
kubectl get events -A --field-selector reason=FailedCreate -o custom-columns='NS:.metadata.namespace,OBJ:.involvedObject.name,MSG:.message' | grep -i podsecurity
```

**Gotcha:** PSA failures are asynchronous for every controller-managed workload — alert on
`FailedCreate` events or on `kube_deployment_status_replicas_unavailable`, otherwise a rejected
rollout looks like a slow rollout.

---

## Interview and Review Questions

1. Why was PSP removed? What made "which policy applies to this pod" hard to answer?
2. Name the three profiles and two controls that distinguish Restricted from Baseline.
3. A Deployment in an `enforce=restricted` namespace violates the profile. Is the Deployment
   rejected? Where does the error appear?
4. What do `warn` and `audit` modes evaluate that `enforce` does not?
5. Why does pinning `enforce-version` matter during cluster upgrades?
6. A pod passes PSA but fails with `container has runAsNonRoot and image will run as root`. Explain
   both checks and who performs each.
7. Which capability additions does Baseline allow? Would `NET_ADMIN` pass Baseline?
8. Why is exempting a username rarely the right fix for a Deployment?
9. How do you find, without changing anything, which namespaces would break under `baseline`?
10. Which PSP features have no PSA equivalent, and what replaces them?
11. PSA does not mutate. What migration work does that create?
12. Compare PSA, ValidatingAdmissionPolicy and Kyverno for a "no `:latest` tags" rule.
13. How does PSA interact with service mesh sidecar injection?
14. On EKS, how do you make new namespaces secure by default given no admission config access?
15. How do user namespaces (`hostUsers: false`) change the Restricted profile's requirements?
