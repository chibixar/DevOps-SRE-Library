# Deep Dive: Supply Chain Security — SBOMs & Signing

---

## The SLSA Framework: Levels of Supply Chain Integrity

SLSA (Supply-chain Levels for Software Artifacts, pronounced "salsa") defines a graduated set of requirements for build/provenance integrity, giving organizations a structured maturity model rather than a binary "secure/not secure" assessment. The old v0.1 scale ran SLSA 1–4; v1.0 replaced it with the Build track, L0–L3 (v1.2 adds a separate Source track):

| Level | Requirement | Protects against |
|---|---|---|
| Build L0 | No guarantees, no provenance required | Nothing |
| Build L1 | Provenance exists, describing how the artifact was built | Mistakes and undocumented builds (not deliberate tampering) |
| Build L2 | A hosted build platform generates and signs the provenance | Tampering after the build |
| Build L3 | Hardened builds: runs isolated from each other, signing material unreachable by build steps | Tampering during the build, forged provenance |

**Provenance** in this context is a signed, structured attestation describing exactly how an artifact was built: which source commit, which build tool/version, which build parameters, running on which build platform.

| Check | What it proves |
|---|---|
| Basic signing (covered in Tier 1) | "This artifact is signed by who it claims" |
| Provenance verification | "This artifact was built from this exact, specific source in this exact, specific way" |

> **Key insight:** provenance closes the gap where a legitimate signing key signs an artifact that didn't actually come from the claimed build process — e.g. a compromised CI runner producing a tampered artifact still signed with the legitimate organizational key, because the compromise happened at the build step, not the signing step.

```bash
slsa-verifier verify-artifact myimage.tar --provenance-path provenance.json --source-uri github.com/myorg/myrepo
```

---

## in-toto: Attesting to Each Step of the Pipeline

in-toto extends provenance beyond a single "built by X" attestation to a chain of attestations covering *every* step of a software supply chain:
- **Steps covered** — source checkout, dependency resolution, compilation, testing, packaging.
- **Linkage** — each attestation is cryptographically linked to the previous step's output.
- **What a consumer verifies** — the *entire* sequence actually occurred as expected, in the expected order, by the expected (authorized) actors — rather than trusting a single final "it's signed" attestation that says nothing about the steps leading up to it.

```
Step 1 (source checkout) --[signed attestation]--> Step 2 (dependency resolution) --[signed attestation]--> Step 3 (build) --[signed attestation]--> Step 4 (test) --[signed attestation]--> Final artifact
```

A consumer verifying an in-toto "layout" (the expected sequence of steps and which keys are authorized to sign each step) can detect if, say, the testing step was skipped entirely, or if dependency resolution happened using an unexpected/unauthorized tool — attacks that a simple "final artifact is signed" check cannot detect at all, since that check only verifies the end state, not the process that produced it.

---

## Reproducible Builds: Verifying Without Trusting the Build Infrastructure

A reproducible build is one where building the exact same source code, with the exact same build instructions, on different machines/at different times, produces **bit-for-bit identical output**.
- Independent third parties can verify an artifact corresponds to its claimed source without trusting the original build infrastructure — they rebuild it themselves and compare hashes.

**Why this is hard in practice** — many common build processes introduce non-determinism unintentionally:

| Source of non-determinism | Example |
|---|---|
| Embedded timestamps | File modification times, build timestamps baked into binaries |
| Non-deterministic iteration order | Map/dictionary key ordering in some languages isn't guaranteed stable across runs unless explicitly sorted |
| Absolute file paths | Embedded in debug symbols, differing between build machines' directory structures |
| Parallel build non-determinism | Compiler optimization passes or linker behavior that can vary based on thread scheduling in rare cases |

**Gotcha:** genuine bit-for-bit reproducibility requires deliberately eliminating each of these sources — a nontrivial engineering investment most projects don't undertake by default.
- That's why reproducible builds remain a notable, actively-discussed goal (Debian, among others, has invested heavily in this) rather than an automatic property of "just building the same source code twice."

```bash
diffoscope build-output-1.tar build-output-2.tar    # deep, recursive diff tool specifically designed to identify WHY two builds differ
```

---

## Transparency Logs: Rekor and Certificate Transparency

A transparency log is an append-only, publicly auditable, cryptographically verifiable (via a Merkle tree structure) record of signing events — anyone can verify a specific entry exists in the log and that the log itself hasn't been tampered with (via Merkle tree inclusion/consistency proofs), without needing to trust the log operator's honesty, only its cryptographic construction.

**Why this matters beyond "we have a signature"** — a transparency log provides non-repudiation and detectability for misuse of a signing identity:
- If a signing key/identity is compromised and used to sign a malicious artifact, that signing event is permanently, publicly recorded.
- The compromise becomes *detectable* — anyone monitoring the log for unexpected signing events under a given identity can notice — even if the signature itself appears cryptographically valid.

| Log | Ecosystem | What it detects |
|---|---|---|
| Certificate Transparency (original motivation) | TLS | Mis-issued certificates — all issued certificates must be publicly logged, so a CA issuing a certificate for a domain it shouldn't have becomes detectable |
| Sigstore Rekor | Artifact signing | Unexpected signing events under a given identity — the same transparency principle applied to artifacts |

```bash
rekor-cli search --artifact myimage.tar      # check if a specific artifact has a corresponding entry in the public transparency log
rekor-cli get --uuid <entry-uuid>              # retrieve and verify a specific log entry's inclusion proof
```

---

## Practical SBOM Consumption: From Inventory to Action

Generating an SBOM is the easy part; the organizational value comes from systematically consuming it against an ongoing vulnerability feed:

```
Workflow:
1. Every build generates an SBOM, stored centrally (tagged with the artifact's version/digest)
2. A vulnerability database (NVD, OSV, or a commercial feed) is continuously monitored for new CVE disclosures
3. On a new CVE disclosure, automatically cross-reference against ALL stored SBOMs
   (not just the most recent build) to identify every deployed artifact containing the affected component
4. Generate a prioritized remediation list: which deployed artifacts are affected,
   ranked by deployment criticality/exposure
```

```bash
grype sbom:stored-sbom.json --only-fixed    # filter to only vulnerabilities that actually have an available fix
```

**Why cross-referencing against historical SBOMs (not just the latest build) matters:**
- Actual risk exposure at any moment is a function of everything currently *deployed* — which may include older artifact versions still running in production, not yet redeployed with a newer build.
- A process that only scans the most recent build misses the (often larger) population of already-deployed-but-not-latest artifacts.

> **Key insight:** that population is where actual exposure usually lives — "the latest build" by definition isn't deployed everywhere simultaneously in any reasonably-sized, continuously-operating system.

---

## Admission-Time Enforcement: Tying Signing/SBOM Checks to Deployment Gates

```yaml
# Kyverno policy requiring image signature verification before admission (see 06-kubernetes admission-control deep-dive)
apiVersion: policies.kyverno.io/v1     # legacy ClusterPolicy can't be created on Kyverno 1.20+
kind: ImageValidatingPolicy
metadata:
  name: verify-image-signatures
spec:
  validationActions: [Deny]
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  matchImageReferences:
    - glob: "myregistry.example.com/*"
  attestors:
    - name: cosign
      cosign:
        key:
          data: |
            -----BEGIN PUBLIC KEY-----
            ...
            -----END PUBLIC KEY-----
  validations:
    - expression: >-
        images.containers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0) &&
        images.initContainers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0) &&
        images.ephemeralContainers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0)
      message: "image signature verification failed"
```

This closes the loop between supply chain security tooling (SBOM generation, signing) and actual runtime enforcement:

| | Without admission-time check | With admission-time signature verification |
|---|---|---|
| Effect of signing/SBOMs | Purely advisory — useful for audit/investigation after the fact | An unsigned (or signed-by-an-untrusted-key) image is **blocked from ever running** |
| Control type | Detective (find out after the fact) | Preventative (stop it before it ever executes) |

**Gotcha:** the preventative posture is materially stronger but requires the supply chain tooling (CI signing, key management) to be reliable enough that `failurePolicy: Fail`-style enforcement (see `06-kubernetes` admission-control deep-dive) doesn't itself become a source of deployment-blocking outages from tooling flakiness rather than genuine security violations.
