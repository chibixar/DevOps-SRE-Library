# Security

## Table of Contents
- [Defense in Depth](#defense-in-depth)
- [Secrets Management](#secrets-management)
- [Principle of Least Privilege](#principle-of-least-privilege)
- [Supply Chain Security](#supply-chain-security)
- [SBOMs](#sboms)
- [Image/Artifact Signing](#imageartifact-signing)
- [Vulnerability Scanning](#vulnerability-scanning)
- [Network Security Layers](#network-security-layers)
- [Encryption: In Transit vs At Rest](#encryption-in-transit-vs-at-rest)
- [Compliance Frameworks Overview](#compliance-frameworks-overview)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Defense in Depth

No single security control is assumed sufficient — layered, independent controls mean a failure/bypass of one layer doesn't result in total compromise.

| Layer | Example controls |
|---|---|
| Network segmentation | VPC/subnet isolation |
| Identity/access | IAM, RBAC |
| Encryption | In transit and at rest |
| Runtime | Container isolation, least-privilege execution |
| Monitoring/detection | Audit logs, intrusion detection |

> **Key insight:** each layer independently reduces risk — a mature security posture doesn't rely on any single one being perfect.

**Gotcha:** treating network perimeter security (firewalls, VPC isolation) as sufficient on its own — "we're safe because we're behind a firewall" — is the classic defense-in-depth failure mode.
- Once an attacker is inside the perimeter (via a compromised credential, a vulnerable internal service, a supply-chain attack), a purely perimeter-focused model offers no further resistance.
- This is the direct motivation for zero-trust architecture (see `18-identity-access`), which assumes the perimeter will eventually be breached and designs every subsequent layer accordingly.

---

## Secrets Management

(Full envelope encryption mechanics in the dedicated deep-dive.) Secrets (credentials, API keys, encryption keys, certificates) require handling distinct from regular configuration: never committed to version control in plaintext, access scoped to only what needs them, rotated periodically (and immediately on suspected compromise), and audited for access.

| Approach | Characteristics |
|---|---|
| Environment variables (hardcoded in CI config, manifest) | Simple but commonly leaked via logs, process listings, error messages — weakest option |
| Dedicated secrets manager (Vault, AWS Secrets Manager) | Centralized, audited access, supports rotation, dynamic secret generation |
| KMS-backed envelope encryption | Secrets encrypted with a data key, data key encrypted with a master key — see deep-dive |
| Hardware security modules (HSM) | Physical/cloud-HSM-backed key storage, keys never leave the HSM boundary in plaintext — highest assurance, highest operational cost |

**Gotcha:** secrets baked into container images (even in an intermediate build layer, later "removed" in a subsequent layer) remain recoverable from the image's layer history — see `05-containers-docker` deep-dive on image layers; a secret must never touch any build-time layer at all, not just be absent from the final visible filesystem.

---

## Principle of Least Privilege

Every identity (human or service) should hold the minimum permissions necessary for its actual function, no more — a concept threading through IAM (`03-cloud-aws`), Kubernetes RBAC (`06-kubernetes`), and database access control alike.

**Gotcha — "least privilege" applied only at initial setup, never revisited:**
- **Privilege creep** — permissions accumulate over time (a role granted broad access temporarily for a one-off task, never subsequently narrowed).
- **Fix** — periodic access review/recertification, not just careful initial scoping.
- **Post-incident pattern** — well documented: the compromised credential or role usually has far more permission than the legitimate use case ever required, accumulated gradually rather than granted excessively all at once.

---

## Supply Chain Security

The "supply chain" for software includes every dependency, build tool, base image, and distribution channel between source code and running production artifact — each link is a potential point of compromise (a malicious package update, a compromised build server, a tampered base image, a compromised artifact registry).

**Notable real-world attack patterns:**
- **Dependency confusion**: an attacker publishes a malicious package to a public registry with the same name as an organization's internal/private package — if the build tooling's resolution order checks public registries before (or instead of) the intended private registry, the malicious public package can be pulled instead.
- **Typosquatting**: malicious packages published with names similar to popular legitimate packages, relying on developer typos during manual installation.
- **Compromised maintainer accounts**: a legitimate, widely-used package's maintainer account is compromised, and a malicious update is published under the real, trusted package name — bypassing any typosquatting/naming-based detection entirely, since the package name and prior history are completely legitimate.

```bash
npm config set @myorg:registry https://npm.internal.example.com/    # bind the internal scope to the private registry
pip install --index-url https://pypi.internal.example.com/simple/ package-name    # one private proxy index, no --extra-index-url
```

**Gotcha:** dependency confusion specifically exploits ambiguous or misconfigured package resolution.
- **Closes the vector** — scope internal package names explicitly (e.g. npm's `@myorg/` scope resolved only against an internal registry, never falling back to public) and configure build tooling to never silently fall back to a public registry for internally-named packages.
- **Does not close it** — relying on naming alone without resolution-order configuration.

---

## SBOMs

A Software Bill of Materials is a structured inventory of every component (direct and transitive dependency) in a software artifact — the mechanism enabling rapid "are we affected by CVE-X" assessment across an organization's full artifact inventory without needing to manually audit every build.

```bash
syft myimage:latest -o cyclonedx-json > sbom.json      # generate an SBOM for a container image
grype sbom:sbom.json                                     # scan a previously generated SBOM against known vulnerabilities
```

| Format | Characteristics |
|---|---|
| SPDX | Originated for license compliance tracking, broad industry/tooling support |
| CycloneDX | Originated specifically for security use cases, strong vulnerability-tooling ecosystem integration |

**Gotcha:** an SBOM generated once at build time becomes stale the moment a new CVE is published against a component that was already present (and already in use) before that CVE's disclosure.
- Its value comes from continuously cross-referencing stored SBOMs against newly disclosed vulnerabilities — not generating one at build time and filing it away.
- "We have SBOMs" is necessary but not sufficient without an active vulnerability cross-referencing process consuming them.

---

## Image/Artifact Signing

Cryptographic signing proves an artifact (container image, binary, package) hasn't been tampered with since it was signed by a trusted party, and that it genuinely originated from that party.

```bash
cosign sign --key cosign.key myregistry/myimage@sha256:<digest>   # by digest: a tag can move
cosign verify --key cosign.pub myregistry/myimage@sha256:<digest>
```

**Sigstore/cosign's keyless signing** addresses the operational burden of traditional key management (securely storing/rotating/distributing long-lived signing keys):
- **Identity** — short-lived certificates are issued based on an OIDC identity (e.g. a CI pipeline's own OIDC token proving "this signature came from this specific, verified CI job").
- **Proof** — the certificate plus a transparency log entry (Rekor) provide non-repudiable proof of signing.
- **Result** — no long-lived private key needs to be stored/protected at all.

```bash
cosign sign myregistry/myimage@sha256:<digest>    # keyless mode: uses OIDC identity + Fulcio-issued short-lived cert, logs to Rekor transparency log
```

**Gotcha:** signing alone proves provenance/integrity (this artifact came from who it claims and wasn't tampered with) — it says nothing about whether the artifact is actually *safe* (free of vulnerabilities, not maliciously designed from the start by its legitimate publisher) — signing and vulnerability scanning address different, complementary threat models and neither substitutes for the other.

---

## Vulnerability Scanning

```bash
trivy image myimage:latest                         # container image CVE scanning
trivy fs --scanners vuln,secret,misconfig .          # source tree scan; misconfig (IaC) is off by default
checkov -d ./terraform                               # IaC-specific misconfiguration scanning
```

**Comparison — scanning stages:**

| Stage | What's checked | Timing |
|---|---|---|
| Pre-commit / IDE | Fast, local checks (secrets accidentally staged, obvious misconfig) | Before code even leaves the developer's machine |
| CI pipeline | Full dependency/image vulnerability scan, IaC policy checks | Every build/merge request |
| Registry/admission | Policy enforcement before deployment (block images with critical CVEs from being deployed) | At deploy time, often via admission webhook (see `06-kubernetes`) |
| Runtime | Continuous monitoring of running workloads against newly disclosed CVEs | Ongoing, post-deployment |

**Gotcha:** scanning only at build/CI time misses vulnerabilities disclosed *after* an image was built and deployed.
- An image that was clean at build time becomes vulnerable the moment a new CVE is published against one of its (unchanged) dependencies.
- Continuous runtime scanning (or at minimum, periodic re-scanning of deployed artifacts against updated vulnerability databases) catches this class of exposure — build-time-only scanning structurally cannot.

---

## Network Security Layers

See `02-networking` and `06-kubernetes` for full mechanics. Summary of layered network controls relevant to a typical cloud-native stack:

| Control | Granularity |
|---|---|
| VPC/subnet isolation | Coarse, cloud-level |
| Security groups/NACLs | Host/subnet-level |
| Kubernetes NetworkPolicies | Pod-level, cluster-internal |
| Service mesh mTLS (see `19-service-mesh`) | Service-to-service, application-aware |

> **Key insight:** each control operates at a different granularity — together they provide defense in depth at the network layer specifically.

**Gotcha:** the layers are independent, so a gap in one (e.g. no NetworkPolicies inside the cluster) is not covered by a strict outer layer (VPC/SG) once traffic is already inside it.

---

## Encryption: In Transit vs At Rest

| | In transit | At rest |
|---|---|---|
| Protects against | Network eavesdropping, man-in-the-middle | Physical media theft, unauthorized storage-layer access, backup exposure |
| Typical mechanism | TLS (see `02-networking` deep-dive) | Disk/volume encryption, database-level encryption, KMS-encrypted object storage |
| Common gap | None if TLS is universally enforced | Encryption enabled but KMS key policy/access control misconfigured, effectively nullifying the protection (anyone who can decrypt can read everything, regardless of "encryption at rest" being technically enabled) |

**Gotcha:** "encrypted at rest" is a necessary but insufficient security claim on its own.
- If the key's access control is overly broad (anyone with general cloud access can also decrypt), encryption gives negligible protection against the most common threat — compromised/overprivileged internal credentials.
- The claim still stays technically true for compliance-checkbox purposes.
- The *key access control*, not merely the existence of encryption, determines actual protection.

---

## Compliance Frameworks Overview

| Framework | Focus |
|---|---|
| SOC 2 | Trust service criteria (security, availability, confidentiality, processing integrity, privacy) — common for B2B SaaS |
| ISO 27001 | International information security management system standard |
| PCI-DSS | Payment card data handling |
| HIPAA | US healthcare data privacy/security |
| GDPR | EU data protection and privacy (not security-specific, but has significant security-control implications) |

**Gotcha:** compliance certification demonstrates adherence to a defined control framework at a point in time (or over an audit period) — it does not guarantee actual security robustness against a motivated, sophisticated attacker.
- Treating "we're SOC 2 compliant" as "we're secure" conflates a specific, bounded audit scope with a much broader and harder actual security posture.
- Worth distinguishing clearly as an SRE/engineering point rather than conflating in casual conversation — compliance and security are related but distinct goals with different (sometimes only partially overlapping) practical requirements.

---

## Common Production Failure Patterns

- **Overly broad IAM/RBAC roles accumulated over time**: see Least Privilege gotcha above.
- **Secrets in Git history**: a secret committed and later "removed" in a subsequent commit remains fully recoverable from Git history unless the history itself is rewritten (and even then, any existing clones/forks retain it) — the correct response to an accidentally committed secret is always rotation (invalidate and reissue), never merely deletion from the current file state.
- **Stale vulnerability scan results treated as current**: see Vulnerability Scanning gotcha above.
- **Unscoped service account tokens/API keys with no expiration**: long-lived, broadly-scoped credentials significantly increase blast radius if leaked, compared to short-lived, narrowly-scoped, automatically-rotating credentials (OIDC-federated workload identity, where available, substantially reduces this risk class entirely — see `18-identity-access`).
- **Dependency confusion/typosquatting incidents from unscoped package resolution**: see Supply Chain Security gotcha above.
- **Encryption-at-rest with overly permissive key access**: see Encryption gotcha above — a frequent finding in security audits where the encryption checkbox is satisfied but the actual protective value is minimal.

**Gotcha:** most of these patterns pass every check on day one — they emerge over time (accumulated permissions, new CVEs, never-expiring keys), so recurring review beats one-time hardening.
