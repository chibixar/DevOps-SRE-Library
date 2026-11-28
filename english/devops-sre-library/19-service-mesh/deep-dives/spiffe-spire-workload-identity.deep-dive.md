# Deep Dive: SPIFFE/SPIRE Workload Identity

## The Problem: Identity Without IP Addresses or Long-Lived Secrets

Traditional service-to-service authentication has relied on two mechanisms, both weak in orchestrated infrastructure:

| Mechanism | Why it fails |
|---|---|
| Network location (IP allowlisting) | Fragile the moment IPs become dynamic — as they are in any container orchestrator |
| Long-lived shared secrets (API keys, static certificates) | Operationally painful to rotate; a single leaked secret grants standing access until someone notices and revokes it |

- **SPIFFE** (Secure Production Identity Framework For Everyone) — a standard for cryptographically verifiable, short-lived workload identity, independent of network location, designed for dynamic, ephemeral workloads.
- **SPIRE** (the SPIFFE Runtime Environment) — the reference implementation: attests a workload's identity from *platform-level evidence* (not a pre-shared secret the workload must already know) and issues a short-lived cryptographic identity document it can present to other workloads.

---

## SPIFFE IDs and the SVID

A **SPIFFE ID** is a URI uniquely naming a workload within a trust domain:

```
spiffe://example.org/ns/production/sa/payment-service
```

- **Structure** — similar to (and often directly derived from) a Kubernetes namespace + service account pairing.
- **Platform-agnostic by design** — the same scheme works for a VM, a bare-metal process, or a Kubernetes pod.
- **Why that matters** — in hybrid infrastructure, a pure Kubernetes-native mechanism (like Kubernetes' own service account tokens) doesn't extend naturally to non-Kubernetes workloads.

An **SVID** (SPIFFE Verifiable Identity Document) is the actual cryptographic proof of that identity:

| Format | Where the identity lives | Fits when |
|---|---|---|
| X.509-SVID (most common) | SPIFFE ID in the certificate's URI SAN field | Establishing a TLS connection |
| JWT-SVID | Token claims | A full TLS handshake isn't the natural fit — e.g. authenticating a single API call rather than a connection |

```
X.509-SVID certificate (simplified):
Subject: (typically empty/minimal — identity lives in the SAN, not the Subject DN)
X509v3 Subject Alternative Name:
    URI:spiffe://example.org/ns/production/sa/payment-service
Validity: NotBefore ... NotAfter (deliberately SHORT — often minutes to hours, not years)
```

The deliberately short validity window (in sharp contrast to traditional long-lived TLS certificates measured in months/years) is the central design decision: a compromised SVID has a bounded, short window of usefulness to an attacker, and routine rotation happens automatically and continuously rather than being a disruptive, manually-scheduled event the way traditional certificate rotation historically has been.

---

## Node Attestation vs Workload Attestation

SPIRE's trust establishment happens in two distinct stages, each answering a different question:

```
Stage 1 — Node Attestation: "Is this physical/virtual node what it claims to be?"
  Agent on the node presents platform-specific evidence to the SPIRE Server:
  - AWS: an instance identity document signed by AWS, provable as genuinely
    originating from a specific EC2 instance
  - Kubernetes: the agent pod's own projected service account token (k8s_psat)
  - This establishes trust in the NODE itself, before any workload identity
    is issued to anything running on it.

Stage 2 — Workload Attestation: "Which specific workload on this now-trusted
                                   node is asking for an identity?"
  The SPIRE Agent (already trusted via Stage 1) inspects the LOCAL process/container
  requesting identity using platform-specific selectors:
  - Kubernetes: pod UID, namespace, service account, container image, labels
  - Unix: process UID/GID, path of the running binary
  This is what maps "the process that just called the SPIRE Agent's local API"
  to a specific SPIFFE ID, based on registered attestation policies.
```

**Why this two-stage design matters:**

- **No pre-existing secret** — a workload never presents a secret to prove its own identity.
- **The platform is the evidence** — the fact that this process genuinely runs inside this specific pod, on this specific node (itself verified via node attestation).
- **Bootstrapping solved** — closes the classic secret-based-auth problem: how does a workload securely obtain its very first credential without already having a credential to authenticate that request?

> **Key insight:** platform-level attestation replaces the pre-shared secret entirely — there is no "secret zero" to protect.

```bash
# Node alias: one stable parent ID for every attested agent in the cluster
# (an agent's own ID is per node: .../spire/agent/k8s_psat/<cluster>/<node UID>)
spire-server entry create \
    -node \
    -spiffeID spiffe://example.org/ns/spire/sa/spire-agent \
    -selector k8s_psat:cluster:demo-cluster \
    -selector k8s_psat:agent_ns:spire \
    -selector k8s_psat:agent_sa:spire-agent

# Example SPIRE registration entry — defines the attestation policy mapping
# a specific Kubernetes workload to a specific SPIFFE ID
spire-server entry create \
    -parentID spiffe://example.org/ns/spire/sa/spire-agent \
    -spiffeID spiffe://example.org/ns/production/sa/payment-service \
    -selector k8s:ns:production \
    -selector k8s:sa:payment-service
```

---

## Automatic Rotation and the Workload API

Workloads never manually request or handle certificate files on disk in the traditional sense — instead, they connect to a local Unix domain socket (the **Workload API**, a standardized gRPC interface) and receive their current SVID (plus the trust bundle needed to validate *other* workloads' SVIDs) directly in memory, with the SPIRE Agent continuously pushing updated SVIDs as old ones approach expiry.

```
Workload process                 SPIRE Agent (same node, local Unix socket)
      |                                    |
      | --- Fetch X.509-SVID (gRPC) -----> |
      | <----- current SVID + bundle ----- |
      |                                    |
      |   (Agent proactively pushes a     |
      |    new SVID well before expiry,    |
      |    workload doesn't need to poll)  |
```

This is the mechanism underlying a service mesh's mTLS implementation in practice:

- **Istio** — Envoy gets certificates over SDS: `istio-agent` serves it by default, or the SPIRE Agent's SDS-compatible socket does when SPIRE is the identity provider.
- **Sidecar as consumer** — the mesh's sidecar holds the identity on behalf of the application.
- **Application unaware** — the application code often never interacts with SPIFFE/SPIRE directly, despite benefiting from the identity it provides.

> **Gotcha:** a workload attestation policy that's too broad — an overly generic selector, e.g. "any pod in this namespace" rather than a specific service account — can issue the same powerful identity to a different, unintended workload later deployed into that namespace.
>
> - Selector specificity directly determines the blast radius of a misconfigured or compromised deployment.
> - Careful selector design (not just "it works") is a security-relevant decision, not a minor configuration detail.

---

## Federation Across Trust Domains

Two organizationally or infrastructurally separate SPIFFE trust domains (e.g. two different companies integrating systems, or two business units running fully independent SPIRE deployments) can establish **federation** — exchanging trust bundles so that a workload in trust domain A can cryptographically verify an SVID issued by trust domain B's SPIRE Server, without either domain needing to be subsumed into the other's single hierarchy.

```
trust domain: example-a.org  <--- federation relationship --->  trust domain: example-b.org
   (independent SPIRE Server,                                   (independent SPIRE Server,
    independent root of trust)                                   independent root of trust)
```

This lets SPIFFE-based identity scale beyond one organization's internal mesh to genuine cross-organizational zero-trust service communication (see `18-identity-access`'s zero-trust-architecture deep-dive for the broader principle this instantiates at the workload-identity layer).

| Each side keeps | Each side exchanges | Never exchanged |
|---|---|---|
| Its own independent root of trust and attestation policy | Only the public trust bundle material needed for mutual verification | Private key material, or control-plane access into the other domain |
