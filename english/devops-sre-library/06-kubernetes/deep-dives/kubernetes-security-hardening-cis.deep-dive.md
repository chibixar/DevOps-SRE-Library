# Deep Dive: Security Hardening and the CIS Benchmark

> **Scope:** a hardening programme organised by **attack surface**, not as a flat checklist.
> Pod Security Standards / PSA profiles are covered in `pod-security-standards.deep-dive.md` —
> this file treats PSA as one control among many and does not restate the profiles. RBAC
> mechanics are in `11-security/deep-dives/kubernetes-rbac-deep-mechanics.deep-dive.md`;
> here we cover the *dangerous permissions* and their escalation paths. See also
> `admission-control-webhooks.deep-dive.md`, `kubernetes-networking-cni-kubeproxy.deep-dive.md`,
> `11-security/deep-dives/supply-chain-security-sbom-signing.deep-dive.md`.

---

## The Attack Surfaces

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  1. CONTROL PLANE      apiserver flags, etcd encryption + TLS, kubelet API   │
│     compromise ⇒ ENTIRE CLUSTER                                              │
├──────────────────────────────────────────────────────────────────────────────┤
│  2. AUTHORIZATION      RBAC verbs, service account tokens, impersonation     │
│     compromise ⇒ lateral movement, then surface 1                            │
├──────────────────────────────────────────────────────────────────────────────┤
│  3. WORKLOAD           securityContext, container escape, host namespaces    │
│     compromise ⇒ node, then surface 2 via the node's credentials             │
├──────────────────────────────────────────────────────────────────────────────┤
│  4. NETWORK            NetworkPolicy, mTLS, egress                           │
│     compromise ⇒ reachability to everything (default is FLAT and OPEN)       │
├──────────────────────────────────────────────────────────────────────────────┤
│  5. SUPPLY CHAIN       image provenance, signatures, admission verification  │
│     compromise ⇒ you deploy the attacker's code yourself                     │
├──────────────────────────────────────────────────────────────────────────────┤
│  6. RUNTIME            syscall/behaviour detection, audit log analysis       │
│     this is where you FIND OUT that 1–5 failed                               │
└──────────────────────────────────────────────────────────────────────────────┘
```

> **Key insight:** These compose into a **chain**, and almost every real Kubernetes breach walks
> it in the same direction: workload → node → service account → control plane. Hardening value
> comes from breaking the chain at **multiple** points, because any single control will
> eventually be misconfigured in one namespace by one team on one Tuesday.

---

## 1. Control Plane

### API server flags that actually matter

| Flag | Insecure value | Required value | Why |
|---|---|---|---|
| `--anonymous-auth` | `true` | **`false`** | `true` maps unauthenticated requests to `system:anonymous`/`system:unauthenticated`. Combined with any binding to that group, it is unauthenticated cluster access |
| `--authorization-mode` | `AlwaysAllow` | **`Node,RBAC`** | `AlwaysAllow` disables authorization entirely. `Node` restricts kubelets to their own node's objects |
| `--insecure-port` | any | **removed in 1.20** | Historic plaintext port 8080 with no authn/authz |
| `--profiling` | `true` | **`false`** | `/debug/pprof` leaks memory contents, including secrets in flight |
| `--audit-log-path` | unset | **set** | No audit log = no forensics, no detection |
| `--audit-policy-file` | unset | **set** | Without a policy nothing is logged |
| `--encryption-provider-config` | unset | **set** | Secrets are stored **base64-plaintext** in etcd otherwise |
| `--service-account-lookup` | `false` | **`true`** | Validates the token's SA still exists; otherwise deleted-SA tokens remain valid until expiry |
| `--tls-cipher-suites` | default | explicit strong list | Removes CBC/3DES suites |
| `--request-timeout` | `60s` | `60s` or lower | Slowloris resistance |
| `--kubelet-certificate-authority` | unset | **set** | Without it the apiserver does not verify kubelet certs — MITM on apiserver↔kubelet |
| `--enable-admission-plugins` | — | include `NodeRestriction`, `PodSecurity`, `AlwaysPullImages` | `NodeRestriction` is what stops a compromised kubelet editing other nodes |

```bash
# Verify on a kubeadm/self-managed cluster
$ grep -E '^\s+- --(anonymous-auth|authorization-mode|profiling|audit-log-path|encryption-provider-config|enable-admission-plugins)' \
    /etc/kubernetes/manifests/kube-apiserver.yaml
    - --anonymous-auth=false
    - --authorization-mode=Node,RBAC
    - --profiling=false
    - --audit-log-path=/var/log/kubernetes/audit.log
    - --encryption-provider-config=/etc/kubernetes/enc/enc.yaml
    - --enable-admission-plugins=NodeRestriction,PodSecurity,AlwaysPullImages,ResourceQuota
```

**`AlwaysPullImages` deserves a note:** without it, any pod on a node can reference an image
already cached there, **bypassing the registry's own authorization**. A tenant who knows the
name of another tenant's private image can run it. The cost is a registry round trip per pod
start.

**Gotcha:** On managed control planes (EKS/GKE/AKS) you **cannot set most of these flags**, and
the corresponding CIS Benchmark sections are "Not Applicable" — which is why kube-bench ships
separate `eks-1.x` / `gke-1.x` profiles. Running the generic profile against EKS produces dozens
of FAILs for files that do not exist, drowning the findings that are real.

### Encryption at rest

Default Kubernetes stores Secrets in etcd **base64-encoded, not encrypted**. Anyone with the
etcd data directory, a snapshot file, or a disk image has every Secret.

```bash
# Prove it on an unencrypted cluster
$ ETCDCTL_API=3 etcdctl get /registry/secrets/default/db-password --print-value-only | hexdump -C | head -3
00000000  6b 38 73 00 0a 0c 0a 02  76 31 12 06 53 65 63 72  |k8s.....v1..Secr|
00000010  65 74 12 ... 70 61 73 73  77 6f 72 64 ... 73 33 63 |et.. password..s3c|
#                       ^^^^^^^^^^^^^^^^^^^^^^^ plaintext
```

```yaml
# /etc/kubernetes/enc/enc.yaml  — EncryptionConfiguration
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
      - configmaps                       # often overlooked; frequently holds credentials
      - "*.example.io"                   # CRDs holding sensitive data
    providers:
      # ORDER MATTERS. The FIRST provider encrypts WRITES.
      # ALL listed providers are tried, in order, for DECRYPTION.
      - kms:
          apiVersion: v2                 # v2 is GA in 1.29; v1 deprecated
          name: aws-kms
          endpoint: unix:///var/run/kmsplugin/socket.sock
          timeout: 3s
      - aescbc:
          keys:
            - name: key-2026-q4
              secret: <base64 32-byte key>
      - identity: {}                     # NO ENCRYPTION — must be LAST, or nothing is encrypted
```

| Provider | Strength | Key location | Notes |
|---|---|---|---|
| `identity` | **None** | — | The default. Plaintext |
| `secretbox` | XSalsa20-Poly1305 | **In the config file on disk** | Fast; key sits next to the data |
| `aescbc` | AES-256-CBC + PKCS#7 | In the config file | **Not authenticated** — padding-oracle concerns |
| `aesgcm` | AES-256-GCM | In the config file | Authenticated, but **requires key rotation discipline** (nonce reuse risk) |
| `kms` **v2** | Envelope: DEK per resource, KEK in a KMS | **External KMS/HSM** | **The correct choice.** v2 adds DEK caching, key-ID tracking, no per-write KMS call |

> **Key insight:** Local-key providers (`aescbc`, `secretbox`, `aesgcm`) store the encryption key
> **in a file on the control-plane node, readable by root, in the same backup as the etcd
> snapshot**. They protect against stolen disks and leaked snapshots; they do **not** protect
> against control-plane node compromise. Only `kms` with an external provider separates the key
> from the data. See `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`.

**Enabling encryption does not encrypt existing Secrets.** They stay plaintext until rewritten:

```bash
kubectl get secrets -A -o json | kubectl replace -f -
# or, the supported tool:
kubectl get secrets -A -o json | jq '.items[].metadata.managedFields=null' | kubectl replace -f -
```

### etcd

| Control | Flag | Why |
|---|---|---|
| Client TLS required | `--client-cert-auth=true`, `--trusted-ca-file` | Unauthenticated etcd on 2379 = cluster-admin, trivially |
| Peer TLS required | `--peer-client-cert-auth=true`, `--peer-trusted-ca-file` | A rogue "member" can join and read everything |
| No auto-TLS | `--auto-tls=false`, `--peer-auto-tls=false` | Self-signed auto certs are not verified against any CA |
| Listen address | `--listen-client-urls=https://127.0.0.1:2379,https://<node-ip>:2379` | Never `0.0.0.0` on a routable interface |
| Data dir permissions | `700`, owned by `etcd` | CIS 1.1.11 |
| **A dedicated CA** | separate from the Kubernetes CA | Otherwise any valid cluster client cert is also a valid etcd cert |

```bash
# The one-command check that matters most
$ curl -sk https://10.20.1.11:2379/version
curl: (56) OpenSSL SSL_read: error:…:sslv3 alert bad certificate   # ← GOOD: client cert required

# If this returns JSON, etcd is unauthenticated and the cluster is already fully compromised:
# {"etcdserver":"3.5.16","etcdcluster":"3.5.0"}
```

**Gotcha:** Encryption-at-rest protects etcd's **storage**. It does nothing for an attacker who
can reach the **apiserver** with a token that can `get secrets` — the apiserver decrypts
transparently. Encryption at rest is a control for stolen disks and leaked backups, not for
authorization failures. Both are needed; they solve different problems.

### Kubelet API

Every node runs an HTTPS API on **10250** that can exec into any container on that node.

| Setting | Insecure | Required |
|---|---|---|
| `authentication.anonymous.enabled` | `true` | **`false`** |
| `authorization.mode` | `AlwaysAllow` | **`Webhook`** (delegates to the apiserver's RBAC) |
| `authentication.webhook.enabled` | `false` | **`true`** |
| `authentication.x509.clientCAFile` | unset | **set** to the cluster CA |
| `readOnlyPort` | `10255` | **`0`** (disabled) |
| `--make-iptables-util-chains` | `false` | `true` |
| `protectKernelDefaults` | `false` | `true` |
| `streamingConnectionIdleTimeout` | `0` (never) | `5m` |
| `rotateCertificates` / `serverTLSBootstrap` | `false` | `true` |

```yaml
# /var/lib/kubelet/config.yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous: { enabled: false }
  webhook:   { enabled: true, cacheTTL: 2m }
  x509:      { clientCAFile: /etc/kubernetes/pki/ca.crt }
authorization:
  mode: Webhook
  webhook: { cacheAuthorizedTTL: 5m, cacheUnauthorizedTTL: 30s }
readOnlyPort: 0
protectKernelDefaults: true
streamingConnectionIdleTimeout: 5m
rotateCertificates: true
serverTLSBootstrap: true
eventRecordQPS: 0        # unlimited event recording aids detection
```

**What an open kubelet leaks — concretely:**

```bash
# anonymous-auth=true + authorization-mode=AlwaysAllow on 10250:
$ curl -sk https://10.20.33.7:10250/pods | jq -r '.items[].metadata.name' | head
#   full pod spec of every pod on the node — INCLUDING env vars and secret volume names

$ curl -sk https://10.20.33.7:10250/runningpods/ | jq .     # live inventory

# And the one that ends the engagement:
$ curl -sk -X POST "https://10.20.33.7:10250/run/payments/postgres-0/postgres" \
       -d "cmd=cat /var/run/secrets/kubernetes.io/serviceaccount/token"
eyJhbGciOiJSUzI1NiIsImtpZCI6…        # ← arbitrary exec in any container on the node
```

**The read-only port (10255)** has no authentication **by design** — it was never meant to be
reachable. It serves `/pods`, `/spec`, `/metrics`, and `/metrics/cadvisor`, which together
disclose the complete workload inventory, images, and node configuration of the cluster. It is
disabled by default in modern distributions; verify it anyway.

**Gotcha:** Setting `authorization.mode: Webhook` is necessary but not sufficient — the
*identity* that reaches the kubelet still needs RBAC that denies it. A ServiceAccount bound to
`system:kubelet-api-admin` (or any role with `nodes/proxy`) passes webhook authorization and
gets the exact same arbitrary-exec capability. `nodes/proxy` is a cluster-admin-equivalent
permission; audit for it explicitly.

---

## 2. RBAC: The Dangerous Permissions

Most RBAC review focuses on `cluster-admin`. The real risk is the set of innocuous-looking
permissions that are **equivalent** to it.

| Permission | Why it is cluster-admin-equivalent |
|---|---|
| **`create pods`** (any namespace) | Mount the host filesystem, mount a host-path `/var/lib/kubelet`, or run `hostPID` + `nsenter`. Also: run as **any ServiceAccount in that namespace** |
| **`create pods/exec`, `pods/attach`, `pods/portforward`** | Execute inside an existing container, inheriting its SA token and network position |
| **`get/list secrets`** (namespace-wide) | Read every SA token in the namespace → act as any of them |
| **`escalate` on roles/clusterroles** | Explicitly bypasses the privilege-escalation-prevention check. Grant yourself anything |
| **`bind` on roles/clusterroles** | Create a binding to a role you do not hold — the same outcome, different verb |
| **`impersonate`** on users/groups/serviceaccounts | Act as `system:masters` directly |
| **`create` on `serviceaccounts/token`** | Mint a token for any SA in the namespace |
| **`update/patch` on nodes** | Remove taints, change labels to attract workloads to a node you control |
| **`get` on `nodes/proxy`** | Direct kubelet API access = exec anywhere |
| **`create/update` on `mutatingwebhookconfigurations`** | Intercept and rewrite every object in the cluster |
| **`create/update` on `validatingadmissionpolicies`** / `-bindings` | Disable policy enforcement |
| **`update` on `*/finalizers`** | Ownership-reference manipulation → cross-namespace object control |
| **`create` on `certificatesigningrequests/approval`** | Issue yourself a client cert for any user/group, incl. `system:masters` |
| **`create` on `daemonsets`/`statefulsets`/`cronjobs`** | Indirect pod creation — same as `create pods`, often missed by reviewers |

> **Key insight:** `create pods` **in a single namespace** is the most common and most
> underestimated of these. Reviewers see "it's scoped to one namespace" and approve it. The
> escalation path (worked through in full at the end of this file) goes namespace → node →
> every pod on that node → the node's own credentials → frequently cluster-admin. **Namespace
> scoping does not contain pod creation, because pods run on shared nodes.**

### Finding them

```bash
# Everything bound to cluster-admin
kubectl get clusterrolebindings -o json | jq -r '
  .items[] | select(.roleRef.name=="cluster-admin")
  | "\(.metadata.name): \(.subjects//[] | map(.kind+"/"+((.namespace//"")+"/"+.name)) | join(", "))"'

# Any role granting wildcard verbs or wildcard resources
kubectl get clusterroles,roles -A -o json | jq -r '
  .items[] | . as $r | .rules[]?
  | select((.verbs[]?=="*") or (.resources[]?=="*"))
  | "\($r.kind) \($r.metadata.namespace // "-")/\($r.metadata.name): verbs=\(.verbs) res=\(.resources)"' \
  | grep -v '^ClusterRole -/cluster-admin'

# The escalation verbs specifically
kubectl get clusterroles,roles -A -o json | jq -r '
  .items[] | . as $r | .rules[]?
  | select(.verbs[]? | IN("escalate","bind","impersonate"))
  | "\($r.kind) \($r.metadata.namespace // "-")/\($r.metadata.name): \(.verbs) on \(.resources)"'

# Who can create pods, cluster-wide (needs `kubectl who-can` from krew)
kubectl who-can create pods --all-namespaces
kubectl who-can get secrets --all-namespaces
kubectl who-can '*' '*'
```

```bash
# Test a specific identity's effective permissions — the authoritative answer
kubectl auth can-i --list \
  --as=system:serviceaccount:ci:deployer --namespace=payments

kubectl auth can-i create pods \
  --as=system:serviceaccount:ci:deployer --namespace=kube-system
# no
```

### Service account tokens

| Era | Mechanism | Properties |
|---|---|---|
| Pre-1.21 | Secret-based SA token | **Never expires**, stored in a Secret, readable by anyone with `get secrets`, valid forever after the SA is deleted |
| 1.21–1.23 | `BoundServiceAccountTokenVolume` becomes default | Projected token: **time-bound**, **audience-bound**, **object-bound** to the pod |
| **1.24+** | **No Secret is auto-created** for a ServiceAccount | Legacy tokens must be requested explicitly |
| 1.26+ | Token tracking: `kubernetes.io/legacy-token-last-used` label, `serviceaccount_legacy_tokens_total` metric | Detect remaining legacy tokens; since 1.30 unused auto-generated ones are invalidated after a year, later deleted |

```yaml
# Projected token — what a modern pod actually gets
volumes:
  - name: kube-api-access
    projected:
      sources:
        - serviceAccountToken:
            path: token
            expirationSeconds: 3607        # kubelet rotates at ~80% of lifetime
            audience: https://kubernetes.default.svc
        - configMap: { name: kube-root-ca.crt, items: [{key: ca.crt, path: ca.crt}] }
        - downwardAPI:
            items: [{path: namespace, fieldRef: {fieldPath: metadata.namespace}}]
```

```yaml
# Disable automounting where it is not needed — most workloads never call the API
apiVersion: v1
kind: ServiceAccount
metadata: { name: web, namespace: shop }
automountServiceAccountToken: false
---
apiVersion: v1
kind: Pod
spec:
  serviceAccountName: web
  automountServiceAccountToken: false     # pod-level overrides SA-level
```

> **Key insight:** The `default` ServiceAccount in every namespace has **no permissions**, which
> is why teams assume automounting it is harmless. It is not: the token is a **valid cluster
> credential** that identifies a real principal, it reaches the apiserver, and it enumerates
> `/api` and `/version`. More importantly, any future RoleBinding that grants the `default` SA
> anything (a very common shortcut) instantly applies to **every pod in the namespace** that
> never opted out. Set `automountServiceAccountToken: false` on the `default` SA in every
> namespace as a baseline.

**Gotcha:** `automountServiceAccountToken: false` breaks anything that talks to the API —
service meshes using SPIFFE identity bootstrapped from the SA token, cert-manager's
`ServiceAccount` issuer, operators, and the in-cluster Prometheus scrape of a `/metrics`
endpoint requiring TLS client auth. Roll it out per-namespace with the workload owners, not
cluster-wide by fiat.

---

## 3. Workload Hardening

### The securityContext fields that matter

```yaml
apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: false
  hostNetwork: false
  hostPID: false
  hostIPC: false
  securityContext:                       # POD level
    runAsNonRoot: true
    runAsUser: 10001
    runAsGroup: 10001
    fsGroup: 10001
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile:
      type: RuntimeDefault               # blocks ~44 dangerous syscalls
    supplementalGroups: []
  containers:
    - name: app
      image: registry.corp/app@sha256:9f2a…   # DIGEST, not a tag
      imagePullPolicy: Always
      securityContext:                   # CONTAINER level — overrides pod level
        allowPrivilegeEscalation: false  # sets no_new_privs; blocks setuid binaries
        privileged: false
        readOnlyRootFilesystem: true
        runAsNonRoot: true
        capabilities:
          drop: ["ALL"]
          add: []                        # re-add NOTHING unless proven necessary
      volumeMounts:
        - { name: tmp,   mountPath: /tmp }
        - { name: cache, mountPath: /var/cache/app }
  volumes:
    - name: tmp
      emptyDir: { medium: Memory, sizeLimit: 64Mi }
    - name: cache
      emptyDir: { sizeLimit: 512Mi }
```

| Field | Default | What it blocks |
|---|---|---|
| `privileged: false` | `false` | `privileged: true` grants **all capabilities, all devices, and disables seccomp/AppArmor** — it is a root shell on the node, one `nsenter` away |
| `allowPrivilegeEscalation: false` | `true` (!) | Sets the kernel's `no_new_privs` bit. Without it, a setuid binary inside the container (`/bin/ping`, `sudo`) regains privileges the container dropped |
| `capabilities.drop: ["ALL"]` | Docker's default 14 caps | `SYS_ADMIN` (mount, namespaces), `SYS_PTRACE` (read other processes' memory), `NET_RAW` (ARP spoof, raw packets), `DAC_OVERRIDE` (bypass file permissions) |
| `readOnlyRootFilesystem: true` | `false` | Writing a webshell, dropping a binary, modifying `/etc/passwd`, persistence |
| `runAsNonRoot: true` | `false` | Container UID 0 is **host UID 0** without user namespaces. A kernel escape lands as root |
| `seccompProfile: RuntimeDefault` | **`Unconfined` unless set** | ~44 syscalls incl. `keyctl`, `ptrace`, `mount`, `bpf`, `userfaultfd`, `unshare` |
| `hostPID/hostIPC/hostNetwork: false` | `false` | `hostPID` + `SYS_PTRACE` = read any process's memory on the node, including kubelet's |
| `hostPath` volumes | allowed | `/` → full node filesystem. `/var/run/docker.sock` → container runtime control. `/var/lib/kubelet` → every pod's secrets |

> **Key insight:** `allowPrivilegeEscalation` defaults to **`true`**, and `seccompProfile`
> defaults to **unset** (= `Unconfined` at the container-runtime level, though containerd
> applies its own default for some paths). These two defaults mean an otherwise "normal" pod
> ships with no syscall filter and the ability to regain dropped privileges via setuid. They are
> the two single highest-value one-line additions to any pod spec.

### User namespaces — the structural fix

`hostUsers: false` (alpha 1.25, **GA 1.36**, `UserNamespacesSupport`) maps container UID 0 to
an unprivileged host UID. A root process inside the container is nobody on the node.

```yaml
spec:
  hostUsers: false     # requires a runtime with idmap mount support (runc 1.2+, crun)
```

This is the only control that makes `runAsUser: 0` genuinely safe, and it neutralises a large
class of CVEs that depend on being host-root after an escape.

### Enforcement

| Mechanism | Covers | Trade-off |
|---|---|---|
| **Pod Security Admission** (built-in) | The three PSS profiles, namespace-labelled | Fixed profiles; no custom rules; no mutation. See `pod-security-standards.deep-dive.md` |
| **ValidatingAdmissionPolicy** (CEL, GA 1.30) | Arbitrary validation, **in-process** | No mutation; no external data lookups; CEL only |
| **Kyverno** | Validate + **mutate** + generate + verify images | Another deployment to run and keep available |
| **OPA/Gatekeeper** | Validate + mutate, Rego | Rego learning curve; constraint-template indirection |

```yaml
# ValidatingAdmissionPolicy — no webhook, no extra pods, no availability risk
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-hardened-containers }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE","UPDATE"]
        resources: ["pods"]
  validations:
    - expression: >-
        object.spec.containers.all(c,
          has(c.securityContext) &&
          c.securityContext.?allowPrivilegeEscalation.orValue(true) == false &&
          c.securityContext.?readOnlyRootFilesystem.orValue(false) == true &&
          has(c.securityContext.capabilities) &&
          c.securityContext.capabilities.?drop.orValue([]).exists(d, d == 'ALL'))
      message: "every container must set allowPrivilegeEscalation=false, readOnlyRootFilesystem=true, capabilities.drop=[ALL]"
      reason: Forbidden
    - expression: >-
        object.spec.containers.all(c, c.image.contains('@sha256:'))
      message: "images must be referenced by digest, not tag"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: require-hardened-containers-binding }
spec:
  policyName: require-hardened-containers
  validationActions: [Deny, Audit]
  matchResources:
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: [kube-system, kube-node-lease] }
```

**Gotcha:** PSA evaluates the **Pod**, not the Deployment. A Deployment violating `restricted`
is **accepted** by the API server; the ReplicaSet controller then fails to create pods, and the
error appears in the ReplicaSet's events — not in `kubectl apply` output, and not in ArgoCD's
sync status. The Deployment sits at `0/3` with a cause nobody is looking at. Always set
`warn` alongside `enforce` so `kubectl apply` surfaces the violation immediately.

---

## 4. Network

> **Key insight:** With no NetworkPolicy, **every pod can reach every other pod, in every
> namespace, on every port.** This is not a misconfiguration — it is the specified default
> behaviour of the Kubernetes network model. A cluster with zero NetworkPolicies has zero
> network segmentation, regardless of how many namespaces it has.

```yaml
# The baseline. One of these per namespace, nothing else works without it.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny-all, namespace: payments }
spec:
  podSelector: {}                 # ALL pods in this namespace
  policyTypes: [Ingress, Egress]  # both directions; omitting Egress leaves egress wide open
---
# DNS must be explicitly re-allowed or everything breaks in a confusing way
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns-egress, namespace: payments }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: kube-system }
          podSelector:
            matchLabels: { k8s-app: kube-dns }
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
---
# Then allow exactly what is needed, explicitly
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: api-from-gateway, namespace: payments }
spec:
  podSelector: { matchLabels: { app: payments-api } }
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: infra } }
          podSelector:       { matchLabels: { app: envoy-gateway } }
      ports: [{ protocol: TCP, port: 8080 }]
```

### Egress is the control that catches exfiltration

| Target | Policy |
|---|---|
| Cloud metadata service `169.254.169.254` | **Block for all workloads** — it yields the node's IAM role. IMDSv2 hop-limit 1 is the belt-and-braces control |
| Internet | Allowlist by CIDR, or force through an egress gateway with a domain allowlist |
| Other namespaces | Default deny; allow by explicit `namespaceSelector` |
| `kube-apiserver` | Only pods that genuinely need it |

```yaml
# CRITICAL: block IMDS. Without this, any pod reads the node's IAM credentials.
  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 169.254.169.254/32      # IMDS
              - 169.254.170.2/32        # ECS task metadata
              - 10.0.0.0/8              # keep internal traffic policy-controlled
```

```bash
# The test that proves it. Run from an unprivileged debug pod in the namespace.
$ kubectl run t --rm -it --image=curlimages/curl -n payments --restart=Never -- \
    curl -s --max-time 3 http://169.254.169.254/latest/meta-data/iam/security-credentials/
command terminated with exit code 28     # ← GOOD: timed out, policy is in effect

# If this returns a role name, every pod in the cluster can assume the node's IAM role.
```

| Layer | Mechanism | Covers |
|---|---|---|
| L3/L4 in-cluster | NetworkPolicy (CNI-enforced) | Pod-to-pod IP/port. See `kubernetes-networking-cni-kubeproxy.deep-dive.md` |
| L7 in-cluster | CiliumNetworkPolicy, Istio AuthorizationPolicy | HTTP method/path, gRPC service, Kafka topic |
| Identity-based mTLS | Service mesh (`19-service-mesh`), SPIFFE | Cryptographic workload identity, not IP-based |
| Node/VPC | Security groups, NACLs | Node-to-node, egress to the internet |

**Gotcha:** NetworkPolicy is enforced **by the CNI plugin**, and not every CNI implements it.
Flannel has no NetworkPolicy support at all — the objects are accepted by the API server and
**silently do nothing**. Verify empirically with a connectivity test, never by reading
`kubectl get netpol`. The same applies to `Egress` rules on some older CNI versions.

---

## 5. Supply Chain

```
   build ──► sign ──► push ──► ADMISSION VERIFY ──► run
                                      ▲
                     the only enforcement point that cannot be skipped
```

| Control | Mechanism | Enforcement point |
|---|---|---|
| **No mutable tags** | Reference by `@sha256:…` digest | Admission policy (CEL rule above) |
| **Registry allowlist** | Only `registry.corp/*` | Admission policy |
| **Signature verification** | Cosign / Sigstore keyless with Fulcio + Rekor | Admission (Kyverno `ImageValidatingPolicy`, Connaisseur, Ratify) |
| **Provenance attestation** | SLSA provenance, in-toto | Admission, verifying the builder identity |
| **Vulnerability gate** | Trivy/Grype in CI + admission on a scan attestation | CI primarily; admission for drift |
| **SBOM** | Syft/CycloneDX attached as an attestation | Audit/response, not prevention |

```yaml
# Kyverno: verify a keyless Cosign signature AND the builder identity
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata: { name: verify-image-signatures }
spec:
  validationActions: [Deny]
  webhookConfiguration: { timeoutSeconds: 15 }
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: In, values: [payments, shop, data] }
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] }
  matchImageReferences:
    - glob: "registry.corp/*"
  validationConfigurations:
    mutateDigest: true                # pin the tag to a digest at admission
    required: true
  attestors:
    - name: cosign
      cosign:
        keyless:
          identities:
            - subjectRegExp: '^https://gitlab\.corp/.*/\.gitlab-ci\.yml@refs/heads/main$'
              issuer: "https://gitlab.corp"
        ctlog: { url: "https://rekor.sigstore.dev" }
  validations:
    - message: "image must be signed by corp CI from main"
      expression: >-
        (images.containers + images.initContainers).map(image,
          verifyImageSignatures(image, [attestors.cosign])).all(e, e > 0)
```

> **Key insight:** Scanning in CI is a *quality* gate, not a *security* control — it can be
> bypassed by anyone who can push an image or edit a pipeline. **Admission-time verification is
> the only point an attacker cannot route around**, because it is enforced by the API server on
> every pod creation regardless of how the pod got there. See
> `11-security/deep-dives/supply-chain-security-sbom-signing.deep-dive.md` and
> `11-security/deep-dives/container-image-scanning-internals.deep-dive.md`.

**Gotcha:** `mutateDigest: true` resolves tags to digests at admission — which means a pod
restarting six months later runs the **same** image, not whatever `:latest` points to now. That
is the desired security property and a frequent operational surprise when someone expects a
restart to pick up a new build.

---

## 6. Runtime Detection

Prevention fails. Detection is how you find out.

### Audit policy — what to actually log

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
rules:
  # 1. NEVER log these — pure noise that will bury everything else
  - level: None
    users: ["system:kube-proxy", "system:apiserver"]
    verbs: ["watch","list","get"]
    resources: [{group: "", resources: ["endpoints","services","configmaps","events"]}]
  - level: None
    userGroups: ["system:nodes"]
    verbs: ["get"]

  # 2. Secrets: metadata ONLY — RequestResponse would write secret VALUES to the audit log
  - level: Metadata
    resources:
      - { group: "",            resources: ["secrets"] }
      - { group: "",            resources: ["configmaps"] }
      - { group: "authentication.k8s.io", resources: ["tokenreviews"] }

  # 3. Full body for anything privilege-related
  - level: RequestResponse
    resources:
      - { group: "rbac.authorization.k8s.io", resources: ["*"] }
      - { group: "admissionregistration.k8s.io", resources: ["*"] }
      - { group: "certificates.k8s.io", resources: ["certificatesigningrequests"] }
      - { group: "policy", resources: ["*"] }

  # 4. Exec/attach/portforward — ALWAYS, these are human hands on production
  - level: RequestResponse
    resources:
      - { group: "", resources: ["pods/exec","pods/attach","pods/portforward","pods/proxy"] }
      - { group: "", resources: ["nodes/proxy"] }

  # 5. Everything else that mutates
  - level: Request
    verbs: ["create","update","patch","delete","deletecollection"]

  - level: Metadata
```

### What to alert on

| Signal | Query shape | Why |
|---|---|---|
| `pods/exec` in production | `objectRef.subresource=="exec"` and namespace in prod set | Human (or attacker) shell in production |
| Pod created with `privileged: true` | audit body or admission denial | The classic escape primitive |
| Pod with `hostPath: /` or `/var/run/docker.sock` | audit body | Node filesystem / runtime takeover |
| Any RBAC write | `objectRef.apiGroup=="rbac.authorization.k8s.io"` and verb != get/list/watch | Persistence and escalation |
| `system:anonymous` authenticated | `user.username=="system:anonymous"` with non-403 | Anonymous access is reaching something |
| 403 spike from one SA | `annotations["authorization.k8s.io/decision"]=="forbid"` grouped by user | Permission enumeration |
| New ClusterRoleBinding to `cluster-admin` | — | Almost never legitimate outside bootstrap |
| `serviceaccounts/token` create | — | Token minting |
| CSR approved with `system:masters` in the subject | — | Certificate-based backdoor |

```bash
# Who exec'd into production in the last day?
jq -r 'select(.objectRef.subresource=="exec" and (.objectRef.namespace|IN("payments","shop")))
       | [.requestReceivedTimestamp, .user.username, .objectRef.namespace, .objectRef.name,
          (.requestURI|split("?")[1])] | @tsv' \
  /var/log/kubernetes/audit.log | tail -20
```

### Falco-style runtime detection

Audit logs cover the **control plane**. They say nothing about what a process does *inside* a
container. eBPF-based runtime sensors (Falco, Tetragon, Tracee) cover that gap.

```yaml
# Falco rule: a shell spawned inside a container that should never have one
- rule: Terminal shell in container
  desc: A shell was spawned by a non-shell parent inside a container
  condition: >
    spawned_process and container
    and shell_procs
    and proc.tty != 0
    and container_entrypoint
    and not user_expected_terminal_shell_in_container_conditions
  output: >
    Shell spawned in container (user=%user.name container=%container.name
    image=%container.image.repository proc=%proc.cmdline parent=%proc.pname
    ns=%k8s.ns.name pod=%k8s.pod.name)
  priority: NOTICE
  tags: [container, shell, mitre_execution]

- rule: Read sensitive file untrusted
  desc: An attempt to read /etc/shadow, SSH keys, or SA tokens by an unexpected process
  condition: >
    open_read and sensitive_files and not proc.name in (known_readers)
  priority: WARNING

- rule: Contact K8s API Server From Container
  desc: Unexpected in-container process talking to the apiserver
  condition: >
    evt.type=connect and evt.dir=< and (fd.typechar=4 or fd.typechar=6)
    and container and k8s_api_server and not k8s_containers
  priority: NOTICE
```

| Tool | Mechanism | Strength |
|---|---|---|
| **Falco** | eBPF or kernel module, syscall rules | Mature ruleset, CNCF graduated, good K8s metadata enrichment |
| **Tetragon** (Cilium) | eBPF, with **in-kernel enforcement** | Can **kill** the process, not just alert; lower overhead |
| **Tracee** (Aqua) | eBPF | Strong signature-based detection, behavioural analysis |
| **Cloud-native** (GuardDuty EKS Runtime Monitoring, GKE Threat Detection) | Managed agent | Zero rule maintenance; opaque detections; per-node cost |

**The highest-value small rule set** (resist the urge to enable 400 rules on day one):

1. Shell spawned in a container (excluding known debug namespaces).
2. Write to a directory under `/etc`, `/bin`, `/usr/bin` in a running container.
3. Read of `/var/run/secrets/kubernetes.io/serviceaccount/token` by a process that is not the
   application.
4. Outbound connection to IMDS (`169.254.169.254`).
5. `nsenter`, `unshare`, `setns`, or `mount` syscall inside a container.
6. A new process whose binary was created after the container started.

**Gotcha:** Runtime detection without a response runbook is a cost centre. Falco in a cluster
with 60 microservices produces thousands of NOTICE events per day; without tuning and ownership
the signal is lost within a week and the team stops looking. Start with the six rules above,
route them to a channel with a named owner, and add rules only after each existing one has been
either tuned to zero false positives or deleted. See `10-incident-management`.

---

## Benchmarks and Tooling

### kube-bench

```bash
# Pick the RIGHT profile — generic profiles produce garbage on managed clusters
kubectl run kube-bench --rm -it --restart=Never \
  --image=docker.io/aquasec/kube-bench:latest \
  --overrides='{"spec":{"hostPID":true,"nodeName":"ip-10-20-33-7"}}' \
  -- --benchmark eks-1.5.0 --targets node,policies
```

```
[INFO] 3 Worker Node Security Configuration
[INFO] 3.1 Worker Node Configuration Files
[PASS] 3.1.1 Ensure that the kubeconfig file permissions are set to 644 or more restrictive
[FAIL] 3.1.4 Ensure that the kubelet configuration file ownership is set to root:root

[INFO] 3.2 Kubelet
[PASS] 3.2.1 Ensure that the --anonymous-auth argument is set to false
[FAIL] 3.2.4 Ensure that the --read-only-port argument is set to 0
[WARN] 3.2.9 Ensure that the --event-qps argument is set to 0 or a level which ensures
             appropriate event capture (Manual)

[INFO] 4 Policies
[WARN] 4.2.1 Minimize the admission of privileged containers (Manual)
[WARN] 4.3.2 Ensure that all Namespaces have Network Policies defined (Manual)

== Summary ==
42 checks PASS
7  checks FAIL
23 checks WARN
0  checks INFO
```

| Tool | Checks | Best at |
|---|---|---|
| **kube-bench** | CIS Benchmark, node/control-plane config | Infrastructure configuration compliance |
| **kubescape** | NSA/CISA hardening guidance, MITRE ATT&CK mapping, CIS | Posture scoring **plus** attack-path framing |
| **Polaris** | Workload best practices (probes, limits, securityContext) | Workload hygiene, CI gate, admission mode |
| **kubeaudit** | Workload securityContext audit | Fast, scriptable, per-manifest |
| **Trivy k8s** | Misconfig + vulnerabilities + secrets in one pass | Single tool across image and cluster |
| **rbac-tool / kubectl-who-can** | RBAC graph and reverse lookup | Answering "who can do X" |
| **kubectl-np-viewer / netassert** | NetworkPolicy visualisation / assertion | **Proving** policies actually block traffic |

### Benchmark vs real security — the honest note

> **Key insight:** A cluster can score 100% on CIS and be trivially compromised. The benchmark
> checks **file permissions and process flags**. It does not check who holds `cluster-admin`,
> whether NetworkPolicies exist and are enforced by your CNI, whether images are signed, or
> whether the `default` ServiceAccount is bound to something dangerous. Those are the things
> that get clusters breached.

| CIS covers well | CIS covers poorly or not at all |
|---|---|
| API server / kubelet / etcd flags | **Who holds which RBAC permissions** |
| File ownership and permissions on the control plane | **Whether NetworkPolicies are actually enforced** (it checks existence, manually) |
| TLS configuration of components | **Image provenance and admission verification** |
| Audit logging *enabled* | **Whether anyone reads the audit log** |
| Encryption provider *configured* | **Whether the key is adequately protected** |
| — | **Secrets in ConfigMaps, env vars, or Git** |
| — | **Over-permissive CI/CD service accounts** — statistically the most common real entry point |

This mirrors the broader compliance-vs-security distinction in `11-security`: a benchmark proves
you configured known settings correctly; it proves nothing about whether an attacker can achieve
their objective. **Run kube-bench quarterly as a regression check, and run an RBAC audit plus an
attack-path review as the actual security work.**

**Gotcha:** CIS has `Manual` / `WARN` checks for exactly the highest-value controls — "Minimize
the admission of privileged containers", "Ensure all Namespaces have Network Policies" — because
they cannot be mechanically verified. Teams report "only WARNs remaining" as success. The WARNs
*are* the security programme; the PASSes were the easy part.

---

## Worked Example: `create pods` in One Namespace → Cluster Admin

**Setup.** A CI service account, `ci:deployer`, needs to deploy to the `shop` namespace. The
platform team grants what looks like a tightly-scoped, reasonable Role.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: deployer, namespace: shop }
rules:
  - apiGroups: ["apps", ""]
    resources: ["deployments","replicasets","pods","services","configmaps"]
    verbs: ["get","list","watch","create","update","patch","delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: deployer, namespace: shop }
subjects:
  - { kind: ServiceAccount, name: deployer, namespace: ci }
roleRef: { kind: Role, name: deployer, apiGroup: rbac.authorization.k8s.io }
```

**Reviewer's reasoning:** "Namespaced. No secrets. No RBAC verbs. No cluster-scoped resources.
Approved."

**Threat:** the CI token leaks — a public pipeline log, a compromised runner, a malicious MR to
a `.gitlab-ci