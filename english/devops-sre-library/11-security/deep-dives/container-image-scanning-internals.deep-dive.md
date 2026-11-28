# Deep Dive: Container Image Scanning Internals

(Tier 1 `11-security/security.md` covers scanning as a pipeline stage and tool invocation — `trivy`, `grype`. This deep-dive covers how a scanner actually determines "this image contains vulnerability X," why two scanners can disagree on the same image, and the base-image fan-out problem this produces operationally.)

---

## Step One: Building a Package Inventory From Image Layers

A container image is a stack of filesystem layers, each a diff against the layer below it (see `05-containers-docker` for the layer/union-filesystem mechanics). A scanner's first job is reconstructing a flat, de-duplicated package inventory from that layered diff stack — not scanning the final merged filesystem blindly, but walking each layer and extracting package-manager metadata specifically:

```
Layer 1 (base OS):      /var/lib/dpkg/status, /var/lib/rpm/Packages  -> OS package list + versions
Layer 2 (language deps): package-lock.json, Gemfile.lock, go.sum, requirements.txt (or installed
                          site-packages/node_modules metadata) -> language-ecosystem package list
Layer 3 (app COPY):      application source, often no new package manager metadata
```

The scanner parses each layer's package-manager-specific metadata rather than inferring installed software from raw file content:

| Ecosystem | Metadata parsed |
|---|---|
| dpkg | `/var/lib/dpkg/status` |
| rpm | RPM database (SQLite, ndb or Berkeley DB, depending on distro version) |
| npm | `package-lock.json` |
| Python | installed `.dist-info` metadata |
| Go | embedded module info via `go version -m` |

> **Key insight:** a scanner can miss software installed via an unusual method (a binary copied in directly, or built from source without going through a package manager at all) even though it is genuinely present and genuinely vulnerable — there's no package-manager record for the metadata parser to find.

**Gotcha:** language-ecosystem scanning (npm, pip, Maven) is a structurally different problem from OS-package scanning and commonly requires a separate scan mode/flag.
- `trivy image` scans both by default, but a scanner limited to OS packages silently misses every vulnerable npm/pip transitive dependency bundled into the image.
- A clean OS-package scan result says nothing about the application-dependency layer, and vice versa.
- A genuinely complete scan must cover both package universes, which are inventoried via entirely different parsing logic.

---

## Step Two: Matching Inventory Against Vulnerability Databases

Once the scanner has a flat list of `(package name, installed version)` pairs, it cross-references each against one or more vulnerability feeds:

| Source | Covers | Update cadence concern |
|---|---|---|
| NVD (National Vulnerability Database) | General CVE records, severity (CVSS) scoring | Can lag weeks behind initial disclosure for CVSS scoring specifically |
| OS-vendor advisories (Debian Security Tracker, RHEL errata, Alpine `secdb`) | OS-package-specific fixed-version mapping, often more precise than NVD's generic version ranges | Vendor-specific release cadence |
| Language-ecosystem advisories (GitHub Advisory Database, PyPA advisory DB, npm audit feed) | Vulnerabilities in library/package-manager-distributed dependencies specifically | Driven by community/maintainer disclosure, variable lag |

```bash
grype myimage:latest -o table
trivy image --pkg-types os,library myimage:latest
```

**Why matching is harder than a simple version-number comparison:**
- **The CVE record** — states "affects package X, versions < 2.3.1".
- **The backport** — OS distributions frequently backport a security fix into an older upstream version number without bumping it to match upstream's fixed version.
- **Example** — Debian does this routinely, shipping `2.1.4-3+deb11u2` with the CVE fix backported, which numerically looks "vulnerable" by a naive comparison against upstream's `2.3.1` fixed-version claim.
- **The consequence** — scanners that don't consult the OS vendor's own advisory/fixed-version mapping (which tracks these backports) produce false positives on exactly this pattern.

> **Key insight:** backport-unaware matching is the single most common source of "my scanner says I'm vulnerable but I've already patched it" disputes.

---

## Why Two Scanners Disagree on the Same Image

Running `trivy` and `grype` against the identical image digest routinely produces different vulnerability counts and even different CVE lists — this is not a bug in either tool, it's a structural consequence of each scanner's independent choices:

```
Source of disagreement 1: database freshness — scanner A's embedded/cached vulnerability
  database was last updated 6 hours ago; scanner B's was updated 3 days ago. A newly
  disclosed CVE appears in A's results and not B's, purely due to sync timing.

Source of disagreement 2: matching heuristic differences — scanner A trusts the OS vendor's
  backport-aware fixed-version advisory for Debian packages; scanner B falls back to a
  generic NVD version-range comparison for the same package, producing a false positive
  that A correctly suppresses.

Source of disagreement 3: differing CVE applicability logic — some CVEs are conditional
  (e.g. "only exploitable if compiled with flag X" or "only affects the server component,
  not the client library shipped in the same package") — scanners vary in how precisely
  they encode and check these conditions versus flagging the package unconditionally.
```

**Gotcha:** "which scanner is right" is often not well-posed — different scanners can each be internally consistent and defensible while disagreeing, because matching for OS-distributed packages is inherently a best-effort heuristic process, not a deterministic lookup.

| Practice | Why |
|---|---|
| Don't pick one scanner as unquestioned ground truth | Its output is a heuristic, not a lookup |
| Track the scanner's *fixed-version-aware* false-positive rate for your OS/package ecosystem | Measures how well it handles backports where you actually run |
| Treat "no fix available" findings with more skepticism | Matching logic for those is often less precise |
| Trust "a fix is available, upgrade to version Y" findings more | Easier to verify directly |

---

## The Base-Image Inheritance Problem

A CVE disclosed against a package in a widely-used base image (`ubuntu:22.04`, `node:24-slim`, `python:3.12-slim`) doesn't just affect that base image — it affects every single derived image built `FROM` it, immediately, the moment the CVE is disclosed, regardless of whether any derived image's own Dockerfile or application code changed at all:

```
ubuntu:22.04 (contains vulnerable openssl 3.0.2)
  |
  +-- FROM ubuntu:22.04 -> internal/api-gateway:v4.1   (vulnerable, inherited)
  +-- FROM ubuntu:22.04 -> internal/auth-service:v2.7  (vulnerable, inherited)
  +-- FROM ubuntu:22.04 -> internal/worker:v1.14       (vulnerable, inherited)
  +-- ... (dozens more derived images across the org)
```

The fix exists at exactly one layer — the base image — but the vulnerability *appears* in every derived image's scan report until two separate things both happen:
1. The base image is rebuilt/republished with the patched package.
2. **And** every derived image is rebuilt `FROM` the new base image digest and republished itself.

> **Key insight:** a scanner flagging `internal/worker:v1.14` is correctly reporting a real vulnerability in that image's actual deployed filesystem — but the remediation isn't "patch something in `internal/worker`'s own Dockerfile," it's "wait for/trigger a base image update, then rebuild this image on top of it."

**Why this creates a rebuild-dependency-graph problem:**
- An organization with dozens or hundreds of images built from a handful of shared base images has an implicit dependency graph (which images are `FROM` which base, at which tag/digest).
- Most CI pipelines don't track that graph explicitly.
- When a base image CVE is fixed, nothing automatically connects "base image X was patched" to "therefore, these 40 specific downstream image repositories need a rebuild triggered" — unless the graph is deliberately modeled and automated.

---

## Worked Example: Tracing a Base-Image CVE Fan-Out

An organization uses `python:3.11-slim` as the base for 34 internal service images. A CVE is disclosed against `libexpat` (a transitive OS dependency pulled in by the base image, CVSS 7.5, remote DoS via a crafted XML payload) on 2026-03-02.

```
Day 0  (2026-03-02): CVE-2026-XXXXX disclosed. Scanner re-scans (nightly) of all 34
                      derived images now flag libexpat as vulnerable in every one of them.
                      This is a correct, simultaneous flag across all 34 — not 34
                      independent problems, but 1 problem surfaced 34 times.

Day 1  (2026-03-03): Debian's security tracker publishes a backported fix for the
                      Debian release python:3.11-slim is built on. Upstream python:3.11-slim
                      image maintainers rebuild and republish the base image tag with the
                      patched libexpat included.

Day 1-2: The organization's own base-image pipeline detects the upstream base image digest
         changed (via a scheduled digest-diff check against the upstream registry) and
         rebuilds an internal pinned mirror: internal-registry/python:3.11-slim-patched.

Day 2-5: Each of the 34 downstream services needs its own CI pipeline triggered to rebuild
         FROM the new base digest and republish. Without an automated fan-out trigger, this
         requires either 34 manual rebuild triggers, or waiting for each service's own
         next regularly-scheduled deploy (which could be days to weeks away for a
         low-change-frequency service) to incidentally pick up the new base layer.

Day 5+: Scan dashboard still shows the CVE as "open" for any of the 34 not yet rebuilt --
        NOT because the fix doesn't exist, but because the fix hasn't propagated through
        the dependency graph to that specific image yet.
```

**The actual remediation bottleneck, quantified:**
- **Upstream fix availability** — 1 day.
- **Fleet remediation** — until every one of 34 downstream images is individually rebuilt and redeployed.
- **Dominant factor** — if 10 of those 34 services deploy only weekly and have no automated base-image-bump trigger, organizational remediation time for this single CVE is set by the slowest downstream rebuild cadence, not by the 1-day upstream fix.
- **Mitigation** — mature image-management setups run automated base-image-bump pipelines: a bot opens/auto-merges a PR bumping the base image digest the moment a new patched base is available, triggering an automatic rebuild.

> **Key insight:** without that automation, "the CVE is fixed" (true, upstream) and "the CVE is remediated" (false, across much of the fleet) remain different, and often very differently-timed, claims.
