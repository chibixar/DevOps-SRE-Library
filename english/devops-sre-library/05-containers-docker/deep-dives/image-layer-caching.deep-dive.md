# Deep Dive: Image Layer Caching

## Content-Addressable Layer Identity

Each Docker image layer is identified by a content hash — a SHA-256 digest of the layer's tar archive content for the on-disk/registry representation, separate from a "cache key" used during build-time cache matching.

- **Deduplication** — this content-addressing is what enables it: two images sharing an identical base layer (e.g. both built `FROM node:24-slim`) store that layer's data exactly once on disk.
- **Transfer** — the shared layer is transferred exactly once over the network when pulling, regardless of how many downstream images reference it.

```bash
docker inspect myimage --format '{{json .RootFS.Layers}}' | jq
# ["sha256:a3ed95caeb...", "sha256:0d8bdf5cf5...", ...]
docker manifest inspect myimage:latest    # registry-side manifest, shows layer digests without pulling the image
```

---

## The Build Cache Matching Algorithm

During `docker build`, each Dockerfile instruction is evaluated against the build cache layer by layer:

- **Hit condition** — for a cache hit at instruction N, every instruction from 1 through N must match the cache exactly (instruction text and the resulting layer's parent chain).
- **Cascade** — a cache miss at any instruction invalidates the cache for every subsequent instruction, even if a later instruction's text is byte-identical to a previous build, because its "parent" layer (the cumulative result of everything before it) has changed.

```dockerfile
FROM node:24-slim          # Layer 1: cached (base image pull)
WORKDIR /app                # Layer 2: cached if layer 1 unchanged
COPY package*.json ./       # Layer 3: cache depends on file CONTENT hash of package*.json, not just the instruction text
RUN npm ci                  # Layer 4: cached ONLY if layer 3 was a cache hit (package.json unchanged)
COPY . .                    # Layer 5: cache depends on content hash of the entire build context matched by "."
CMD ["node", "server.js"]   # Layer 6 (metadata only, no filesystem layer)
```

| Instruction | Cache key | Consequence |
|---|---|---|
| `COPY`/`ADD` | Hash of the actual files being copied — their content, not just their names/paths — plus the parent chain | Changing a single character inside `package.json` correctly invalidates `COPY package*.json ./` (and everything after it) while base image layers (1-2) stay cached — Docker detects the file content changed even though the instruction text didn't |
| `RUN` | Purely the literal instruction string, plus the parent chain | `RUN npm ci` cache-hits regardless of what's actually on the filesystem *if the preceding layer (COPY) was also a cache hit*; cache-misses if the literal text changes even slightly (adding a flag, a comment, whitespace in some Docker versions), **regardless of whether the semantic effect would be identical** |

> **Key insight:** this asymmetry (content-aware for COPY/ADD, text-only for RUN) is the single most important mechanical fact for understanding why Dockerfile instruction ordering matters so much for cache efficiency.

---

## Why Ordering Instructions by Change Frequency Matters

Given the cascading invalidation rule (a cache miss at instruction N invalidates everything after N, regardless of whether those later instructions would have matched), the optimal Dockerfile ordering places instructions from least-frequently-changing to most-frequently-changing:

```dockerfile
# BAD: application code copied before dependency installation
FROM python:3.12-slim
WORKDIR /app
COPY . .                              # invalidated on EVERY code change
RUN pip install -r requirements.txt   # re-runs on every code change too, even if requirements.txt didn't change!

# GOOD: dependency manifest copied and installed first
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt   # only re-runs when requirements.txt content actually changes
COPY . .                              # invalidated on code change, but this is now the LAST layer — nothing after it to cascade into
```

| Version | What a one-line code change triggers | Rebuild time |
|---|---|---|
| BAD | `COPY . .` (which includes `requirements.txt` as part of the full context copy) comes before the install, so any file change invalidates the copy, which invalidates the install that depends on it — a full `pip install` re-run | Minutes (full dependency reinstall) |
| GOOD | `pip install` only re-executes when `requirements.txt`'s content actually changes; code-only changes rebuild just the final `COPY . .` layer | Seconds |

---

## BuildKit: Cache Mounts and Parallel Build Graphs

| | Classic build (`DOCKER_BUILDKIT=0`) | BuildKit (default builder since Docker 23.0, engine behind `docker buildx`) |
|---|---|---|
| Execution model | Strictly linear sequence | Dependency graph of the Dockerfile's instructions (similar in spirit to Terraform's resource graph) |
| Parallelism | None | Independent stages execute in parallel (relevant for multi-stage builds with independent stages) |
| Cache mounts | No | Yes — persistent cache directories that survive across builds *without* becoming part of the final image layer |

```dockerfile
# syntax=docker/dockerfile:1
FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci
COPY . .
```

`--mount=type=cache` gives `npm` a persistent cache directory (`/root/.npm`, npm's own package cache) that BuildKit preserves across builds *independent of the Dockerfile's layer cache invalidation rules*.

- **When `package.json` changes** — the `npm ci` layer is invalidated per the normal caching rules above, forcing a re-run.
- **But** — the cache mount still has previously-downloaded package tarballs, so `npm ci` only downloads the specific changed/new packages rather than re-fetching the entire dependency tree from the network.

> **Key insight:** layer caching is all-or-nothing (full cache hit or full re-execution), while cache mounts provide genuine incremental caching *within* a single instruction's re-execution.

```bash
docker buildx build --cache-from type=registry,ref=myregistry/myimage:cache \
                     --cache-to type=registry,ref=myregistry/myimage:cache,mode=max \
                     -t myimage:latest .
```

**Registry-based cache export/import** (`--cache-to`/`--cache-from` with `type=registry`) solves the CI-specific problem of build caches not persisting across ephemeral CI runners:

- **Problem** — Docker's default local build cache lives on the runner's disk, which doesn't persist between isolated job runs; every CI build on a fresh runner starts with zero build cache, forcing a full rebuild regardless of how well-ordered the Dockerfile is.
- **Fix** — export the build cache to a registry (as a separate, specially-tagged image/manifest) after each build, and import it at the start of the next build, restoring cross-run cache continuity even on fully ephemeral infrastructure.

| Mode | Exports cache for | Multi-stage impact |
|---|---|---|
| `mode=min` (default) | Only the final stage | Misses reuse opportunities for the (often expensive) builder stage |
| `mode=max` | *Every* layer, including intermediate multi-stage build stages | Builder stage reuse preserved |

---

## Measuring Cache Effectiveness

```bash
docker build --progress=plain . 2>&1 | grep -E "CACHED|RUN"
```

Look for `CACHED` prefixes in BuildKit's plain-text output — a build with poor cache utilization shows few or no `CACHED` lines even for instructions that logically shouldn't have changed. Usual causes:

1. An overly broad `COPY . .` placed too early relative to actual change frequency.
2. A build context that includes files that change on every build for reasons unrelated to the actual application logic — timestamps embedded by a build tool, `.git` directory changes, auto-generated files not excluded via `.dockerignore`.

```
# .dockerignore — excluding files that would otherwise invalidate COPY . . unnecessarily
.git
node_modules
*.log
.env
dist/
```

**Gotcha:** a missing or incomplete `.dockerignore` is a frequently-overlooked cache-busting source.

- If `.git` is included in the build context, *any* git operation that touches `.git`'s internal state can alter the computed content hash of the build context subset including `.git`.
- This includes operations that don't change tracked file content, like a `git fetch` updating remote-tracking refs.
- Result — any `COPY . .` or `COPY .` instruction that wasn't scoped to exclude it is invalidated.

---

## Image Size vs Layer Count: A Common Misconception

A frequent but imprecise optimization target is "minimize layer count" — in reality, total image size (and more specifically, what's actually duplicated vs shared across images) matters far more than raw layer count for both storage and pull-time performance.

Combining multiple `RUN` instructions into one (`RUN cmd1 && cmd2 && cmd3`) cuts both ways:

| Effect | Detail |
|---|---|
| Benefit | Reduces layer count, and can reduce size if it allows cleanup of intermediate artifacts within the same layer (preventing the "deleted in a later layer still counts" problem described in the Tier 1 file) |
| Cost | Excessively combining unrelated instructions into one giant `RUN` destroys cache granularity — a change anywhere in it forces re-execution of the entire thing, even the parts that didn't logically need to change |

> **Key insight:** the actual goal is balancing cache granularity (more, smaller, logically-scoped `RUN` instructions ordered by change frequency) against final size (multi-stage builds to exclude build-time-only artifacts entirely, rather than trying to minimize-and-cleanup within a single stage).
