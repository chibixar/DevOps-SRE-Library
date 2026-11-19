# Deep Dive: Artifact Promotion and Immutability

## "Build Once, Promote Everywhere": The Core Principle

The principle (introduced briefly in `ci-cd.md`'s Artifact Management section) states:

1. **Build exactly one immutable artifact per change.**
2. **Move that *same* artifact** — same bytes, same digest — through every environment (dev, staging, prod) via configuration changes only.
3. **Never run a fresh build per environment.**

- **What moves between environments** — a *reference*: a tag, a promotion record, pointing at an unchanged artifact.
- **What never happens** — `docker build` (or `mvn package`, or any equivalent) running again against the same source for a different target environment.

```bash
# Build once, at merge time, under a unique tag (you cannot build or push to a digest)
docker build -t myregistry/myapp:$GIT_SHA .
docker push myregistry/myapp:$GIT_SHA   # the output reports the digest

# Promote: point more tags at that digest, no rebuild
docker pull myregistry/myapp@sha256:7f9c2e1a...
docker tag myregistry/myapp@sha256:7f9c2e1a... myregistry/myapp:staging
docker tag myregistry/myapp@sha256:7f9c2e1a... myregistry/myapp:prod   # same digest, different tag
docker push myregistry/myapp:staging
docker push myregistry/myapp:prod
```

The digest (`sha256:7f9c2e1a...`) is the actual identity of the artifact; the tag (`staging`, `prod`, `v1.2.3`) is a mutable pointer humans and deployment tooling use for convenience. Promotion is the act of moving that pointer — the underlying content never changes between the staging deployment and the prod deployment.

**Why this matters**: this is the artifact-level equivalent of the GitOps principle that Git is the single source of truth for *deployed configuration* — build-once-promote-everywhere is the corresponding principle for *deployed binaries*: what's validated in staging must be, byte-for-byte, what ships to prod, or staging validation provides a weaker guarantee than it appears to.

---

## Why Rebuilding Per Environment Is an Anti-Pattern, Precisely

A pipeline that runs `docker build` separately for staging and for prod — even from the identical Dockerfile and identical source commit — is **not guaranteed to produce identical artifacts**, for exactly the reasons covered in the build-reproducibility deep-dive:

- **Unpinned base image tags** resolving differently at two different points in time.
- **A dependency resolver** picking up a newly-published patch version between the two build invocations.
- **Build-time non-determinism** in the toolchain itself.

> **Key insight:** even in the best case where the two builds *happen* to produce identical bytes, there is no way to verify this without comparing digests — the pipeline has no mechanism forcing or confirming equivalence, it's simply hoping.

```yaml
# Anti-pattern: rebuilds per environment, no artifact-identity guarantee
deploy-staging:
  script:
    - docker build -t myapp:staging .   # build #1
    - docker push myapp:staging

deploy-prod:
  script:
    - docker build -t myapp:prod .      # build #2, same source, NOT guaranteed same bytes
    - docker push myapp:prod
```

**Gotcha**: this anti-pattern is especially insidious because it frequently *works* for a long time before failing.

- **Why it hides** — most builds, most of the time, are close enough to deterministic that per-environment rebuilds produce functionally equivalent artifacts.
- **When it bites** — a dependency's patch release introduces a behavior change between the staging build and the (later) prod build.
- **How it presents** — "staging passed, prod broke" with no code change in between; exactly the incident class worked through below.

---

## Artifact Repository Promotion Mechanics

Artifact repositories (container registries, Artifactory, Nexus) support promotion as a first-class, metadata-only operation — moving or copying a reference without re-uploading content:

```bash
# Artifactory: promote a build from a staging repo to a release repo
# (copies metadata/reference, not re-building the artifact)
jf rt build-promote myapp-build 42 release-local --status=released

# Container registry equivalent: re-tag by digest reference, no re-push of layers
# (most registries deduplicate by digest — re-tagging is a metadata operation,
# the underlying layer blobs are not re-uploaded if already present)
crane tag myregistry/myapp@sha256:7f9c2e1a... prod
```

The key operational properties:

- **Fast** — metadata-only, no layer re-upload.
- **Auditable** — a single discrete event with a clear "this exact artifact was promoted from staging to prod at this timestamp by this pipeline run" record.

That audit record is both an operational convenience and a compliance requirement in regulated environments — see `11-security` for change-audit requirements.

---

## Worked Example: A Per-Environment Rebuild Incident

**Setup**:

- **The Dockerfile** installs dependencies via `pip install -r requirements.txt`.
- **`requirements.txt` pins `requests==2.31.0`** but leaves the transitive dependency `urllib3` unpinned — resolved to "latest compatible" at build time. A common oversight, since `requirements.txt` often pins direct dependencies without a full lockfile covering the transitive tree.
- **The pipeline rebuilds the image independently** for staging and for prod, roughly six hours apart: staging deploy at 09:00 UTC, prod deploy at 15:00 UTC the same day, after a staging sign-off gate.

**Timeline**:

- **09:00 UTC** — Staging build runs. `urllib3` resolves to `2.2.1` (the latest compatible version published at that moment). Image built, pushed as `myapp:staging-b142`, deployed. Full regression suite run against staging passes.
- **09:00–15:00 UTC** — `urllib3` publishes `2.2.2` to the public package index, and in this hypothetical scenario that release changes how a connection-pool retry edge case is handled (a legitimate bugfix upstream, but one that changes retry timing under an error condition this service implicitly depends on; the real 2.2.2 release notes describe no such change).
- **14:00 UTC** — Staging sign-off given based on the 09:00 build's test results.
- **15:00 UTC** — Prod deploy triggered. The pipeline, following the per-environment-rebuild anti-pattern, runs `docker build` *again* from the same Dockerfile and same commit — but `pip install` now resolves `urllib3` to `2.2.2` (published in the intervening six hours), producing a **different image** than the one validated in staging, despite identical source and identical Dockerfile.
- **15:20 UTC** — Prod image deployed. Within minutes, a spike in request timeouts to a flaky downstream dependency appears — the new `urllib3` retry behavior interacts badly with this service's existing custom retry wrapper, causing double-retry amplification under exactly the failure condition the downstream flakiness triggers, overwhelming the downstream service's connection pool.
- **Diagnosis**: on-call compares the prod image's installed package list (`pip freeze` run inside the live container, or recorded in the image's build metadata if captured) against the staging image that was actually validated — finds `urllib3` differs (`2.2.1` vs `2.2.2`), despite both being built from the identical Git commit. This is the smoking gun: the artifact that got signed off was not the artifact that shipped.

**Fix, both immediate and structural**:
- Immediate: roll back prod to the previous known-good image digest (not "redeploy the same tag," which would just rebuild again and potentially pick up `2.2.2` a second time — roll back to the specific previously-working digest).
- Structural: switch to build-once-promote-everywhere (build exactly one image at merge time, promote its digest through staging then prod with no rebuild in between) and add a full transitive lockfile (`pip-compile`-generated `requirements.lock` or equivalent) so that even a from-scratch rebuild would be reproducible regardless.

```bash
# Structural fix 1: promote the exact validated digest, never rebuild
docker pull myapp@sha256:<digest-validated-in-staging>
docker tag myapp@sha256:<digest-validated-in-staging> myapp:prod
docker push myapp:prod

# Structural fix 2: pin the full transitive dependency tree
pip-compile --generate-hashes requirements.in --output-file requirements.lock
pip install -r requirements.lock --require-hashes
```

**Why this matters**: this incident required *zero* code changes to occur — the only input that changed was wall-clock time between two rebuilds of identical source, which is precisely the failure mode build-once-promote-everywhere is designed to structurally eliminate rather than merely reduce the probability of.

---

## Immutability Enforcement at the Registry Level

Mature artifact repositories support tag immutability as an enforced policy, not just a convention — once a given tag (or, more precisely, once a version identifier is used) is pushed, any attempt to overwrite it is rejected outright rather than silently accepted.

```bash
# Amazon ECR: reject any push that reuses an existing tag in this repository
aws ecr put-image-tag-mutability --repository-name myapp --image-tag-mutability IMMUTABLE
```

**Gotcha**: immutability at the registry level protects against *accidental* overwrite (a CI misconfiguration pushing a new build under an already-promoted tag) but does not, by itself, prevent the rebuild-drift incident above.

That incident didn't overwrite an existing tag — it created two genuinely different artifacts under two different tags (`staging-b142` vs whatever the prod build was tagged), both legitimately pushed.

| Control | Failure mode it addresses |
|---|---|
| Immutable tags | Silent overwrite of an already-promoted artifact |
| Promotion-not-rebuild | Validated-vs-shipped drift between environments |

> **Key insight:** these are two different failure modes. A mature pipeline needs both controls — neither substitutes for the other.
