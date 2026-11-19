# Deep Dive: Monorepo vs Polyrepo Pipeline Design

## The Structural Problem Each Model Creates

**Polyrepo** (one Git repository per service/package) gives each pipeline a natural, free scoping boundary — a push to `payments-service` only ever triggers `payments-service`'s own pipeline, because there is no other code in that repository to build.

- **The cost** — pushed entirely to *cross-repo coordination*. When a shared library changes, every consuming repo must independently discover the new version, bump its dependency declaration, and run its own pipeline.
- **The mechanism** — a Renovate/Dependabot PR per consumer, or a manual coordinated release; never anything the CI system does natively.

**Monorepo** (all services/packages in one repository) inverts this:

- **The benefit** — cross-package changes are trivial: a single atomic commit updates a shared library and every consumer in the same PR, with the type checker/compiler immediately catching breakage.
- **The cost** — a naive "build everything on every push" pipeline wastes enormous compute rebuilding and retesting packages the commit never touched, and that waste grows directly with repository size and commit frequency.

> **Key insight:** neither model eliminates the coordination problem — it only relocates it.

| Model | Where the coordination cost lands | Failure if neglected |
|---|---|---|
| Polyrepo | Dependency-update tooling and release coordination discipline | Version drift across consumers |
| Monorepo | Build-graph correctness — the system must know precisely which packages a change affects | Wastes compute rebuilding everything, or worse, silently skips something actually affected |

---

## The Affected-Package Graph: How Monorepo Tooling Solves Scoping

Tools like **Nx, Turborepo, Bazel, and Pants** model the repository as a dependency graph of discrete *targets* — a package, a build target, a test suite — each with an explicit (or inferred, via import analysis) set of upstream dependencies.

On a given change set, the tool:

1. **Computes the *affected* subgraph** — every target whose inputs changed relative to a base commit, where "inputs" means its own source files *or* any target it transitively depends on.
2. **Scopes build/test execution** to exactly that subgraph.

```bash
# Nx: determine affected projects relative to main
nx show projects --affected --base=origin/main

# Nx: only build/test what's actually affected
nx affected --target=build --base=origin/main
nx affected --target=test --base=origin/main

# Turborepo: filter by what changed relative to a ref
turbo run build --filter=...[origin/main]
```

The `...` syntax in Turborepo's filter means "this package and everything that depends on it" — critical because affectedness isn't just "did this package's own files change," it's transitive: if `shared-auth-lib` changes, every package that imports it is also affected, even though none of *their* files changed, because their build output is a function of `shared-auth-lib`'s content too.

**Gotcha — affectedness detection is only as correct as the dependency graph it's computed from.**

- **How the graph is built** — Nx and Bazel derive it from explicit manifest declarations (a `BUILD` file listing dependencies, or a `package.json`'s `dependencies` field for workspace packages) or from static import analysis.
- **What's invisible to it** — dynamic/runtime dependencies the tool can't see statically: a string-based dynamic `require()`, or a config file read at runtime that happens to reference another package's output path.
- **The resulting false negative** — the tool skips rebuilding/retesting a package it doesn't know is actually affected. This surfaces later as a production bug traced back to "the pipeline passed, but it never actually tested the thing that broke."

> **Key insight:** this is the single most dangerous failure mode of affected-graph-based CI. Over-building is wasteful but safe; under-building is a silent correctness gap.

---

## Worked Example: Scoping a Monorepo Build to One Shared-Library Change

Repository layout (Nx-style monorepo, three deployable services plus one shared library):

```
repo/
├── libs/
│   └── auth-core/          # shared library, used by all three services
├── apps/
│   ├── api-gateway/         # depends on auth-core
│   ├── billing-service/     # depends on auth-core
│   └── notifications-service/  # does NOT depend on auth-core
```

A developer changes a single file in `libs/auth-core/src/token-validator.ts` (fixing a JWT expiry-check off-by-one) and opens a PR against `main`.

```bash
nx show projects --affected --base=origin/main --head=HEAD
# Output:
# auth-core
# api-gateway
# billing-service
```

`notifications-service` is correctly excluded — it has no dependency edge on `auth-core` in the graph. Its build/test targets are skipped entirely, and the pipeline's CI job for it either doesn't run or reports a cached "no-op" pass instantly, rather than redundantly rebuilding and retesting ~40 seconds of unrelated test suite.

> **Key insight:** on a monorepo with 30 services and a change touching one leaf service with no dependents, the affected set is exactly that one service — a single-service-equivalent pipeline duration despite the repository containing everything.

```yaml
# GitLab CI: scoping a job to the affected set computed in an earlier job
compute-affected:
  stage: prepare
  script:
    - nx show projects --affected --base=$CI_MERGE_REQUEST_DIFF_BASE_SHA --head=HEAD > affected.txt
  artifacts:
    paths: [affected.txt]

build-test:
  stage: build
  needs: [compute-affected]
  script:
    - nx affected -t build test --base=$CI_MERGE_REQUEST_DIFF_BASE_SHA
```

**Why this matters for CI cost at scale**: without affected-scoping, a monorepo with 200 packages and 50 merges/day running a full build+test on every single merge turns CI compute cost into **a function of repository size rather than change size**.

- **It gets strictly worse over time** — as the organization grows the monorepo, the per-merge cost grows with it, independent of how small the changes are.
- **The endpoint is unworkable** — 30+ minute pipelines for a one-line change, economically and practically untenable.

That is precisely the problem affected-graph tooling exists to solve.

---

## Remote Caching: The Complement to Affected-Graph Scoping

The two mechanisms answer different questions:

| Mechanism | Question it answers |
|---|---|
| Affected-graph scoping | What needs to run? |
| Remote caching | Has this exact computation already been done by anyone, ever — regardless of which pipeline run or developer machine ran it? |

Nx Cloud, Turborepo's remote cache, and Bazel's remote cache all work the same way:

1. **Hash the target's inputs** — source files, dependency versions, compiler flags.
2. **On a hash match** against a previously-stored result, restore the output artifact directly rather than re-executing the build/test.

```bash
turbo run test --filter=...[origin/main] --cache=remote:rw
# If a teammate already ran this exact test target against this exact input hash
# (even on a different branch, even locally on their own machine), the result is
# fetched from the remote cache instead of re-executed.
```

**Gotcha**: remote cache correctness depends entirely on the input hash capturing *every* actual input.

- **The common omission** — an environment variable the test reads but which isn't declared as a cache-key input; `NODE_ENV` or a feature-flag default are typical culprits.
- **The consequence** — two genuinely different test runs hash identically and incorrectly reuse a stale cached result, silently passing a test that would fail if actually executed under the current environment.
- **The analogy** — this is the monorepo-tooling analog of the cache-poisoning concern covered in the pipeline-caching-strategies deep-dive: same underlying risk (a cache serving stale/incorrect results as if they were fresh), different mechanism.

---

## Polyrepo's Cross-Repo Dependency Coordination Problem

In polyrepo, there is no single build graph spanning repository boundaries — a shared library lives in its own repository, is published as a versioned package (an npm package, a Python wheel, a JAR), and every consumer declares a version constraint against the published package, not against the library's source directly.

```
shared-auth-lib (own repo) --publish--> package registry (v2.3.1)
    |
    +--> api-gateway repo: package.json declares "auth-lib": "^2.3.0"
    +--> billing-service repo: package.json declares "auth-lib": "^2.2.0"   <- NOT yet updated
```

When `shared-auth-lib` publishes a fix as `v2.3.1`:

- **`api-gateway`** — its `^2.3.0` range allows the fix, but it arrives only when the lockfile is updated (or on a fresh resolution without one).
- **`billing-service`** — its `^2.2.0` range does not. The fix simply doesn't reach it until someone (a human, or a Renovate/Dependabot bot) opens a PR bumping the declared version range, and `billing-service`'s own independent pipeline runs and validates the bump.

> **Key insight:** there is no mechanism forcing this to happen promptly, or at all — version drift across consumers of a shared library is polyrepo's structural norm, not an edge case.

**Gotcha — this is the direct inverse of the monorepo under-building risk above.**

- **What polyrepo risks** — not silently skipping a test, but silently *not propagating a fix* for an arbitrarily long time, across an arbitrary number of consumers, each independently deciding when (or whether) to adopt the new version.
- **The security consequence** — a vulnerability patched in a shared library (see `11-security` for dependency-vulnerability scanning) can remain exploitable in a dozen consuming services for months.
- **What prevents it** — version-bump automation plus enforcement: a policy requiring consumers to stay within some maximum staleness window of the latest published version, actively maintained.
- **The monorepo contrast** — the equivalent fix is atomic and immediate for every consumer in the same commit.

---

## Choosing Between the Models: The Actual Trade-off

| | Monorepo | Polyrepo |
|---|---|---|
| Cross-package atomic changes | Trivial (one commit, one PR) | Requires coordinated multi-repo release sequencing |
| Pipeline scoping complexity | High (requires affected-graph tooling to avoid waste) | Low (repo boundary *is* the scope, by construction) |
| Shared-library fix propagation | Immediate, atomic, impossible to "forget" a consumer | Delayed, per-consumer, requires active dependency-bump tooling/policy |
| Access control granularity | Coarser by default (repo-level permissions cover everything) | Finer-grained (per-repo access control maps naturally to per-service ownership) |
| Tooling investment required | Significant (Bazel/Nx/Turborepo setup and maintenance) | Minimal (any CI system works out of the box per repo) |

Neither is strictly superior — each degrades in a characteristic way when its required investment isn't made:

| Model | Degrades into, without investment in… |
|---|---|
| Monorepo | The "rebuild everything, always" anti-pattern — absent serious affected-graph tooling |
| Polyrepo | Silent, long-lived version drift across services — absent automated dependency-bump tooling and staleness policy |

> **Key insight:** the choice is really about which coordination cost an organization is better equipped to absorb — build-graph tooling complexity, or cross-repo release process discipline.
