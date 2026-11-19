# Deep Dive: Pipeline Caching Strategies

## Why Caching Is Architecturally Hard in CI

Unlike a long-running server where filesystem/memory state naturally persists, CI runners are frequently ephemeral by design (fresh VM or container per job, for isolation and reproducibility).

- Any caching strategy must explicitly **export state after a job and import it before the next**, via some external storage mechanism:

| Storage mechanism | Typical use |
|---|---|
| The CI platform's own cache feature, backed by object storage | Dependency caches |
| A registry | Docker layer caching |
| A shared network filesystem | Self-hosted runners |

> **Key insight:** this externalization step is where most caching complexity and failure modes live.

---

## Cache Key Design: The Central Design Decision

A cache's key determines both hit rate and correctness — too broad a key (e.g. keyed only on branch name) risks serving a stale cache after dependencies change; too narrow a key (e.g. keyed on every file in the repo) effectively disables caching by invalidating on every commit.

```yaml
# GitLab CI
cache:
  key:
    files:
      - package-lock.json      # cache key derived from this file's content hash
  paths:
    - .npm/   # download cache (`npm ci --cache .npm`), not node_modules
```

```yaml
# GitHub Actions
- uses: actions/cache@v6
  with:
    path: ~/.npm
    key: npm-${{ hashFiles('package-lock.json') }}
    restore-keys: |
      npm-
```

The `files`/`hashFiles` pattern is the correct general approach: the cache key is a hash of the lockfile's content specifically (not the branch, not a static string), meaning the cache is correctly invalidated exactly when dependencies actually change, and correctly shared/reused across any branch/commit with an identical lockfile — maximizing hit rate without sacrificing correctness.

**`restore-keys` (GitHub Actions) / fallback cache keys** — provide a prefix-matching fallback when an exact key match isn't found.

- **Use** — partial cache reuse, e.g. falling back to yesterday's `~/.npm` download cache even if today's lockfile changed slightly, letting the package manager only fetch the delta rather than starting from zero.
- **Requirement** — the underlying tool (npm, pip, etc.) must correctly reconcile a stale-but-close cache against the current lockfile, rather than assuming the cache is already fully correct.

> **Gotcha:** that reconciliation requirement is a subtle correctness condition that's easy to overlook when configuring fallback keys for tools that don't handle partial/stale caches gracefully.

---

## Dependency Cache vs Build Cache: Two Different Problems

| | Dependency cache | Build cache |
|---|---|---|
| Caches | Downloaded packages (`~/.npm`, pip wheels, Maven .m2) | Compiled artifacts, intermediate build outputs (compiler object files, Docker layers) |
| Invalidation granularity | Typically whole-cache, keyed on lockfile hash | Often finer-grained, per-file or per-layer |
| Primary benefit | Avoid redundant network downloads | Avoid redundant compilation/processing work |

Both matter independently — a pipeline with a well-cached package download directory but no compiler/build output caching still redoes all compilation work from scratch every run, and vice versa. Comprehensive caching strategy addresses both layers.

---

## Docker Layer Caching in Ephemeral CI: The Core Problem

Docker's build cache lives on the local Docker daemon's disk — on an ephemeral CI runner with a fresh daemon per job, there is no local cache to hit, making every build from a shared Dockerfile start completely cold unless the cache is externalized.

**Registry-based cache export/import** (see also the image-layer-caching deep-dive in `05-containers-docker`):

```bash
docker buildx build \
  --cache-from type=registry,ref=myregistry/myapp:buildcache \
  --cache-to type=registry,ref=myregistry/myapp:buildcache,mode=max \
  -t myregistry/myapp:$CI_COMMIT_SHA \
  --push .
```

This pushes the build cache as a separate tagged artifact to the registry after every build and pulls it at the start of the next — restoring cross-run cache continuity on infrastructure that otherwise has none.

| Cache mode | What gets cached | Effect on multi-stage builds |
|---|---|---|
| `mode=min` (default) | Only the final image's layers | Cache for intermediate build stages is discarded — including the often-expensive compiler/dependency-install stage that gets discarded from the final image |
| `mode=max` | All stages, including intermediate ones | The builder stage is reused across runs |

> **Gotcha:** without `mode=max`, every build re-executes the expensive builder stage from scratch even with registry caching enabled, defeating much of the purpose.

**Runner-local persistent cache (alternative to registry-based)** — some CI platforms support persistent runner-local caching (a Kubernetes-executor GitLab Runner backed by a PVC, or a self-hosted runner with a genuinely persistent disk).

- **Gain** — avoids the registry round-trip entirely.
- **Cost** — trades network transfer time for infrastructure complexity: the PVC/disk becomes a shared, potentially-contended resource across concurrent pipeline runs, and requires its own lifecycle management/cleanup.

---

## The Staleness-vs-Speed Trade-off, Quantified

A cache that's too eager to hit can mask a genuine problem.

- **Failure mode** — a dependency cache that doesn't correctly invalidate on a transitive dependency change (a sub-dependency updated without the top-level lockfile hash changing, in ecosystems with looser lockfile guarantees).
- **Effect** — the pipeline silently tests against stale dependencies, passing tests that would fail against what actually gets deployed.
- **Prerequisite** — lockfiles with full, deterministic dependency trees (`package-lock.json`, `Pipfile.lock`, `go.sum`) are required for safe aggressive caching.

> **Key insight:** without a complete lockfile, the cache key can't actually capture "did anything relevant change," undermining the entire cache-correctness argument above.

```bash
npm ci    # strictly honors package-lock.json, fails if it's out of sync with package.json — safer for CI than `npm install`
```

`npm ci` (and ecosystem equivalents like `pip install -r requirements.txt --require-hashes`) is specifically designed for CI use: it fails fast if the lockfile and manifest are inconsistent, rather than silently resolving a new dependency tree the way `npm install` would — this is both a correctness safeguard and a precondition for trustworthy lockfile-keyed caching.

---

## Monorepo Caching: Scoping Cache Invalidation to Changed Paths

In a monorepo with multiple independently-deployable services, a naive single cache key covering the entire repository invalidates (and potentially rebuilds) every service's dependencies/artifacts on any change anywhere in the repo, even to an unrelated service — extremely wasteful at scale.

```yaml
# Conceptual: path-scoped cache keys per service
cache:
  key: "service-a-${CI_COMMIT_REF_SLUG}-${HASH_OF[services/service-a/package-lock.json]}"
  paths: [services/service-a/.npm/]
```

Tools like Nx, Turborepo, and Bazel address this more rigorously via **content-based task caching**:

- **Cache unit** — rather than a single coarse cache key, each build/test *task* for each package/target is cached.
- **Cache key** — a hash of that specific target's actual input files (source code, its own dependencies, relevant config).
- **Invalidation** — a change to `service-a` only invalidates `service-a`'s cached tasks, leaving every other service's cache (build output, test results) intact and reusable.
- **Payoff** — often skips re-execution entirely for genuinely unaffected packages: not just avoiding redundant dependency installation, but skipping redundant test/build execution altogether when inputs are provably unchanged.

```bash
nx affected --target=test                 # only runs tests for packages affected by the current change set
turbo run build --filter=...[origin/main]  # packages changed relative to main, plus their dependents
```

This task-level, content-addressed caching (frequently combined with **remote caching** — sharing the cache across the whole team/CI fleet via a shared remote store, not just within a single pipeline run) represents a more sophisticated caching tier beyond simple dependency/layer caching, directly addressing the specific scaling problem monorepos create for naive whole-repository cache strategies.

---

## Cache Poisoning and Security Considerations

A shared build cache (especially registry-based or runner-shared-disk caches) accessible to multiple pipelines/branches creates a potential **cache poisoning** vector.

```text
untrusted run (e.g. fork PR with cache write access)
        │  writes tampered artifact
        ▼
  shared cache ──────────► later trusted pipeline run consumes it unknowingly
```

| Mitigation | How |
|---|---|
| Scope write access separately from read access | Untrusted contexts can read but not write to the shared cache |
| Verify integrity (maximum rigor) | Check cache contents' checksums rather than trusting cache contents implicitly |

> **Gotcha:** this becomes increasingly relevant as caching infrastructure (and its trust boundary) grows more sophisticated and more centrally shared across a CI fleet — the attack applies when cache write access isn't properly scoped.
