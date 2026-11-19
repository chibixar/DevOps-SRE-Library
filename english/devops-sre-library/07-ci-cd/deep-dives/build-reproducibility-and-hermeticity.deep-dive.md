# Deep Dive: Build Reproducibility and Hermeticity

## Repeatable vs Reproducible: A Distinction That Actually Matters

| Property | Definition | Strength |
|---|---|---|
| **Repeatable** | Running it again (same source, same environment) produces a build that behaves the same way — tests pass the same, the artifact works | Weaker |
| **Reproducible** | Running it again, potentially on a *different* machine, at a *different* time, produces a **bit-for-bit identical artifact** — the same file hash, not just "functionally equivalent" output | Strictly stronger |

**The gap between these two is where most build systems silently live.** A pipeline can be perfectly repeatable (always produces a working artifact) while being completely non-reproducible. Common non-reproducibility sources:

- **Embedded build timestamps** in the output binary.
- **Non-deterministic map/set iteration order** baked into generated code.
- **Compiler-embedded absolute build paths** in debug symbols.

**Why reproducibility is the one that matters for supply chain:** if two independent parties can build the same source and get different bytes, no one can cryptographically attest "this binary came from this exact source" — precisely the guarantee projects like Reproducible Builds (used by Debian) are built around. SLSA 1.x levels do not require reproducible builds.

> **Key insight:** "it built successfully and the tests passed" is frequently treated as synonymous with "the build is good." But a non-reproducible build means you cannot independently verify that the artifact running in production actually corresponds to the source code it claims to.
>
> - That is exactly the trust gap that signing and provenance attestation (see `11-security`) exist to close.
> - They *cannot* close it if the underlying build process itself is non-deterministic.

---

## Hermeticity: Build Isolation From the Ambient Environment

A **hermetic** build is one whose output depends *only* on its explicitly declared inputs — source files, a pinned set of dependency versions, a pinned toolchain version — and nothing else. Concretely:

- **No network access during the build step itself** — every dependency must already be fetched/vendored/cached before the build starts, not fetched ad hoc mid-build.
- **No implicit dependency on anything already present on the host machine** — a globally installed compiler version, a system library, an environment variable the build script happens to read.

```bash
# Non-hermetic: the build silently depends on whatever compiler version
# happens to be on $PATH on this specific machine/runner.
gcc -O2 main.c -o app

# Much closer to hermetic: toolchain image pinned by digest (a tag can move),
# no network, and nothing taken from tools installed on the host.
docker run --rm --network=none -v "$(pwd):/src" gcc@sha256:<digest> gcc -O2 /src/main.c -o /src/app
```

**Bazel** is the canonical example of a build system designed around hermeticity as a first-class constraint:

- **Sandboxes each build action** — no network, restricted filesystem access limited to declared inputs.
- **Fails loudly** if an action tries to read a file it didn't declare as a dependency — rather than silently succeeding and producing a build that happens to work *this time* because of something incidental on the current machine.

**Gotcha**: hermeticity and reproducibility are related but distinct — neither implies the other.

| Case | Possible? | Why |
|---|---|---|
| Hermetic but non-reproducible | Yes | The compiler itself has non-deterministic behavior — embedding a timestamp, or an unordered hash-map iteration in generated output |
| Non-hermetic but reproducible | Yes, by coincidence | The ambient dependency it silently relies on happens to be identical across every machine it's run on — until it isn't |

> **Key insight:** hermeticity is the *mechanism* that makes reproducibility achievable at scale and diagnosable when it breaks; reproducibility is the actual property being sought.

---

## Lockfiles: A Reproducibility Mechanism With Real Limits

A lockfile (`package-lock.json`, `Pipfile.lock`, `Cargo.lock`, `go.sum`) pins the *exact resolved version* of every dependency (direct and transitive), removing the non-determinism of a version-range resolver (`^2.1.0` potentially resolving differently depending on what's published at install time) from the reproducibility equation. This is necessary but not sufficient.

**The limit**: a lockfile pins a *version string*, not the *bytes* behind that version.

If a package registry allows republishing different content under an already-published version number, a lockfile referencing `auth-lib@2.3.1` provides no guarantee that `2.3.1` resolves to the same bytes today as it did when the lockfile was generated. Most mature registries explicitly forbid republishing, but not universally — and it is historically a real incident class:

- **A maintainer force-pushing a modified tarball** to an existing npm version.
- **A private/internal registry** with looser republish controls than a public one.

```bash
# go.sum records a hash of module content, not just the version: the go command
# rejects a download whose hash differs. `go mod verify` additionally checks that
# modules already in the local cache were not modified since they were downloaded.
go mod verify
```

```
# package-lock.json (npm) also records an integrity hash per resolved package:
"auth-lib": {
  "version": "2.3.1",
  "resolved": "https://registry.npmjs.org/auth-lib/-/auth-lib-2.3.1.tgz",
  "integrity": "sha512-9f2a1c...=="
}
```

**Why this matters**:

- **The content hash is the guarantee** — `go.sum`'s content-hash model and npm's `integrity` field are the actual reproducibility guarantee; the version string alone is not.
- **Hash-free lockfiles are weaker than they look** — any lockfile format that records only a version without a content hash provides no byte-level assurance.
- **Enforcement at install time closes the gap** — `npm ci` / `pip install --require-hashes` verifying hashes, not just matching versions, is what actually works in practice. Merely having *a* lockfile present is not enough.

---

## Worked Example: "Worked on My Machine, Failed in CI" Traced to Non-Hermeticity

**Symptom**: a Python service's test suite passes consistently on every developer's laptop and has passed in CI for months, then starts failing intermittently in CI only, with a `TypeError` inside a date-parsing call that no one touched in the failing PR's diff.

**Diagnostic walkthrough**:

1. Confirm the failure is CI-only: reproduce locally with the exact failing commit — passes. Rules out a straightforward logic bug in the diff itself.
2. Check CI runner provisioning: the CI runner image is a shared, periodically-updated base image (`ci-runner:latest`), not a pinned digest — a strong early hypothesis given the "started failing with no code change" symptom. **Hypothesis: the runner's ambient Python version or an ambient system package changed.**
3. Pull the exact runner image used for a passing run (an older pipeline's logs record `ci-runner@sha256:1a2b...`) and the one used for the first failing run (`ci-runner@sha256:9f3e...`) — different digests under the same `latest` tag, confirming the image *did* change between runs.
4. Diff the two images' installed package list via `pip list` inside each. Two findings:
   - **The system's `python3-dateutil` was bumped `2.8.2` → `2.9.0`** in the newer base image — installed at the OS package layer, not pinned in the project's own `requirements.txt`/lockfile.
   - **The project had an undeclared, implicit dependency on `dateutil`** being available at all — used by a transitive library that doesn't declare it as a direct dependency, relying on it happening to be present system-wide.
5. **Root cause confirmed**: the build was never hermetic — it silently depended on an ambient system package not captured by the project's own lockfile, so a completely unrelated base-image update (routine OS package refresh) changed the actual dependency version used at test time, with zero visible change in the project's own diff.

**Fix** — two changes, addressing the two distinct defects that combined to produce this incident:

| Change | Gap it closes | Defect addressed |
|---|---|---|
| Declare `python-dateutil` as an explicit, version-pinned direct dependency in `requirements.txt`/lockfile | Implicit-dependency gap | Hermeticity violation (undeclared dependency) |
| Pin the CI runner image to a specific digest rather than a floating `latest` tag | Ambient-environment-drift gap | Non-reproducibility vector (unpinned base image) |

```yaml
# Before: floating tag, non-hermetic re: base image content
image: ci-runner:latest

# After: pinned digest, eliminates this entire failure class
image: ci-runner@sha256:1a2b3c4d5e6f...
```

---

## Reproducibility Checklist for CI Pipelines

| Risk | Mitigation |
|---|---|
| Floating base image tags (`node:24`, `ci-runner:latest`) | Pin to digest, not tag (see also the digest-pinning gotcha in `ci-cd.md`'s Build Stage) |
| Lockfile without content hashes | Prefer formats/tools that record and verify integrity hashes (`go.sum`, npm `integrity`, `--require-hashes`) |
| Build reads ambient environment variables implicitly | Explicitly declare and inject every environment variable the build depends on; fail fast if an expected one is unset rather than silently defaulting |
| Non-deterministic compiler/build-tool output (embedded timestamps, unordered map serialization) | Use build tools/flags with documented deterministic-output support (e.g. `SOURCE_DATE_EPOCH` for reproducible timestamps, supported by many modern toolchains) |
| Network access mid-build fetching unpinned resources | Vendor/cache all dependencies before the build step; hermetic build systems (Bazel) enforce this by sandboxing network access entirely |

**Gotcha**: none of these individually guarantee reproducibility — they're necessary conditions, not sufficient ones.

- **Verify, don't assume** — a build claiming reproducibility should actually be *verified*: build twice, independently, and diff the resulting artifact hashes. Nominally satisfying the checklist items is not evidence.
- **Why the discipline exists** — the Reproducible Builds project's entire methodology is built around this verify-don't-assume principle, precisely because reproducibility failures are frequently subtle and don't announce themselves until someone actually checks.
