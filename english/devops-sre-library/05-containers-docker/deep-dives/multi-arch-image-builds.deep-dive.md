# Deep Dive: Multi-Arch Image Builds

## Manifest Lists: One Tag, Many Binaries

A "multi-arch image" is not a single image file at all — a tag like `myapp:1.0` actually resolves to a **manifest list** (OCI term: "image index"), a small JSON document listing several architecture-specific image manifests, each with its own complete, independent layer stack:

```bash
docker manifest inspect myapp:1.0
```
```json
{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.index.v1+json",
  "manifests": [
    { "digest": "sha256:aaa...", "platform": { "architecture": "amd64", "os": "linux" } },
    { "digest": "sha256:bbb...", "platform": { "architecture": "arm64", "os": "linux" } }
  ]
}
```

How resolution works:

1. A client (Docker, containerd, a Kubernetes node's CRI plugin) requests `myapp:1.0`, and the registry returns the whole manifest list.
2. The client, not the registry, picks the manifest matching its own platform and pulls only that one.
3. An `arm64` Graviton EC2 instance and an `amd64` laptop pulling the identical tag transparently receive entirely different binary image content.

**Gotcha:** `docker manifest inspect` and `docker pull` against a multi-arch tag can show confusingly different things depending on client version and whether the registry even supports manifest lists — some older private registries only support single-manifest tags, silently breaking multi-arch publishing until upgraded.

---

## Two Fundamentally Different Ways to Produce the arm64 Layer

| Approach | Mechanism | Performance | Correctness risk |
|---|---|---|---|
| **QEMU user-mode emulation** (`docker buildx build --platform linux/amd64,linux/arm64`) | Every instruction in the arm64 build stage is actually executed on the build host's native CPU (e.g. amd64), with QEMU trapping and translating each arm64 instruction in userspace | Significantly slower — full instruction-level binary translation, often 5-20x slower than native for compute-heavy build steps | Lower — the actual target-architecture binary runs during build, so most genuine runtime bugs surface at build time too |
| **Native cross-compilation** (e.g. Go's `GOARCH=arm64 go build`, or a native arm64 CI runner) | The build host's own toolchain produces arm64 output without ever executing arm64 instructions during the build, OR the build genuinely runs on real arm64 hardware | Fast — no emulation overhead at all | Higher for cross-compilation specifically — nothing actually *runs* the arm64 binary during the build; architecture-specific runtime behavior is never exercised until deployment |

**Why this matters:** these two approaches fail in opposite ways — QEMU emulation is slow but exercises real execution; cross-compilation is fast but produces an untested binary.

- **The gap** — a pipeline that only does native-arch builds plus cross-compilation for the "foreign" architecture has never actually *run* the arm64 artifact before it reaches production.
- **What slips through** — architecture-specific issues: alignment-sensitive code, missing arm64-specific shared library dependencies, floating-point behavior differences.

---

## Setting Up `buildx` for Multi-Arch

```bash
docker buildx create --name multiarch --driver docker-container --use
docker buildx inspect --bootstrap
# starts the builder; official BuildKit images bundle the QEMU emulators used when no native node is attached

docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --tag myregistry/myapp:1.0 \
  --push \
  .
```

`--platform` with multiple values triggers BuildKit to build each platform's image in its own build graph, then assemble them into a single manifest list at push time.

- **`--push` is required** for multi-platform output.
- **`--load` needs the containerd image store** — it can hold a manifest list and is the default for fresh installs since Docker Engine 29.0; the classic image store cannot load a multi-platform result.
- **Common surprise** — on a classic store (including upgraded installs), engineers expect `docker images` to show a multi-platform local build and it does not.

```bash
docker buildx build --platform linux/amd64,linux/arm64 --tag myregistry/myapp:1.0 --push .
# but attaching a REAL arm64 native builder node (not QEMU) for production-quality arm64 output:
docker buildx create --name multiarch --append --node arm64builder \
  --platform linux/arm64 ssh://arm64-ci-runner
```

The `--append --node` pattern attaches a genuinely separate, architecture-native build node (a real arm64 CI runner reachable over SSH, or a cloud-hosted arm64 builder) to the same `buildx` builder instance.

- BuildKit dispatches the arm64 build stage to native hardware instead of QEMU-emulating it on the amd64 host.
- Materially faster and, as noted above, more trustworthy for anything that exercises architecture-specific code paths at build time.

---

## Worked Example: An Emulated Build That Passes CI but Fails on Real Hardware

**Scenario:**

- **Dependency** — a Node.js application depends on a native module (e.g. a compiled bcrypt binding) that bundles pre-built binaries for common architectures and falls back to compiling from source if no matching pre-built binary is found.
- **Build** — CI runs `docker buildx build --platform linux/amd64,linux/arm64` on amd64 GitHub Actions runners, using QEMU emulation for the arm64 leg; `RUN npm ci` executes (slowly, under emulation) as part of that stage.
- **Test** — the resulting arm64 image is pushed and passes a smoke test that itself also runs... on an amd64 CI runner, under QEMU, because no native arm64 CI capacity was configured.

1. **The failure**: weeks later, the arm64 image is deployed to a real Graviton-based EKS node pool. The pod `CrashLoopBackOff`s immediately with `Error: Cannot find module '../build/Release/bcrypt_lib_binding.node'` or a glibc/musl ABI mismatch segfault — something never observed in CI.
2. **Root cause diagnosis**:
   - During the QEMU-emulated `npm ci`, the native module's install script detected the target as `arm64` *correctly* (QEMU correctly reports the emulated architecture to userspace).
   - A container always uses the libc and libraries shipped **in its own image**, under QEMU and on Graviton alike; the node's OS libraries are not involved. QEMU only translates CPU instructions.
   - So a missing module or a musl/glibc mismatch (e.g. a glibc-built binary copied into a `node:24-alpine` final stage) is a defect in the image itself: it fails under emulation too, as soon as that code is loaded.
   - The same errors on real hardware therefore mean CI never loaded that code, or the node is running a different image than the one tested.
3. **Why CI didn't catch it**:
   - The smoke test never loaded the native module (for example it only checked that the process started, or called an endpoint that does not touch bcrypt).
   - Or the tag was rebuilt or moved after the test — compare the pod's image digest with the tested digest.
   - Separately, faults that depend on real hardware (memory ordering, CPU features, page size, timing) do not show up under emulation at all.
4. **Fix**: add a genuine native-arm64 CI stage (a real arm64 runner) that tests the same image digest, including native-module code paths, as a required gate before a multi-arch tag is deployable — emulated builds are acceptable for producing the artifact, but **never sufficient as the sole validation step**.

**Why this matters:** "multi-arch CI passed" is frequently misread as "verified working on both architectures" when it only verified "built successfully for both architectures."

| Claim | What establishes it |
|---|---|
| Built successfully for both architectures | Any multi-platform build (QEMU or cross-compile) |
| Runtime-correct on both architectures | QEMU emulation closes much but not all of the gap; a genuine native test runner for every target architecture is the only way to close it fully |

---

## `.dockerignore`/Base Image Variance as a Second-Order Multi-Arch Trap

**Gotcha:** `FROM node:24-alpine` resolves to a *different* manifest-list-selected image per architecture, and Alpine's musl libc vs Debian-based images' glibc is itself a common source of architecture-adjacent (not strictly architecture-caused) breakage.

- **The misattribution** — teams debugging "it works on amd64, fails on arm64" sometimes discover the actual variable was a libc difference, coincidentally correlated with which architecture they happened to test on a particular base image family — not the CPU architecture itself.
- **Method** — isolate the variable explicitly (same base image family, same libc, different arch) before concluding an issue is architecture-specific rather than libc-specific.
