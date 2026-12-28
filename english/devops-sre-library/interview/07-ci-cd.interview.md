# Interview: CI/CD

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`ci-cd.md`](../07-ci-cd/ci-cd.md)

---

## Warm-up

> [!question]- 1. What is the difference between Continuous Integration, Continuous Delivery and Continuous Deployment?
> CI means merging small changes often and verifying each one with an automated build and tests. Continuous Delivery adds that every passing change produces a release-ready artifact, but a human decides when it goes to production. Continuous Deployment removes that human step: every change that passes the pipeline is deployed automatically.
>
> | | CI | Delivery | Deployment |
> |---|---|---|---|
> | Human gate before prod | does not deploy | yes | no |
> | Goal | catch integration issues early | main is always shippable | no release friction |
>
> Continuous Deployment requires much more trust in automation: good test coverage, progressive rollout, metric-based rollback and feature flags. Many regulated teams stop at Delivery because they need an approval record.
>
> People say "CD" for both, so I always say which one I mean.
>
> **Follow-up:** *Does running Jenkins or GitLab CI mean you do CI?* Not by itself. If branches live for weeks, you have build automation, but not continuous integration.

> [!question]- 2. What are stages and jobs in a pipeline, and what triggers a pipeline?
> A job is a unit of work that runs on a runner: a script, an image and its rules. A stage groups jobs. By default, jobs within a stage run in parallel and the next stage starts only when the previous one succeeds. Typical triggers are a push, a merge or pull request, a tag, a schedule, an API call or a manual start.
>
> ```yaml
> stages: [build, test, deploy]
>
> build:
>   stage: build
>   script: [docker build -t $CI_REGISTRY_IMAGE:$CI_COMMIT_SHA .]
>
> deploy-staging:
>   stage: deploy
>   script: [kubectl apply -f k8s/staging/]
>   environment: staging
>   rules:
>     - if: '$CI_COMMIT_BRANCH == "main"'
> ```
>
> A gotcha: jobs usually run on separate ephemeral runners, so files do not carry over. You pass outputs with artifacts. A cache is only a speed optimisation and may be missing at any time. In the example above, a real pipeline would also need to push the image before anything can deploy it.
>
> **Follow-up:** *Cache or artifacts?* Artifacts are outputs that later jobs depend on. Cache is reusable input that the job must be able to rebuild.

> [!question]- 3. Explain the test pyramid and where each test type runs in a pipeline.
> Many fast unit tests at the bottom, fewer integration tests in the middle, and a few slow end-to-end tests at the top. The point is to balance confidence against feedback time.
>
> | Type | Scope | Where it runs |
> |---|---|---|
> | Unit | one function, mocked dependencies | every commit, first |
> | Integration | several components, real or near-real dependencies | commit or merge request |
> | Contract | provider and consumer API compatibility | merge request |
> | End-to-end | whole system | merge request or pre-deploy gate |
> | Smoke | minimal sanity check | right after deploy |
>
> The inverted shape, the "ice cream cone", has mostly end-to-end tests. It gives slow and brittle pipelines, failures that are hard to localise, and developers who learn to ignore red builds.
>
> Contract tests are especially useful with microservices: they catch a breaking API change without starting the whole system.
>
> **Follow-up:** *Would you run the full e2e suite on every commit?* Usually not. I run it at merge request or pre-deploy, and keep a small critical-path subset for faster feedback.

> [!question]- 4. What is pipeline-as-code and why does it matter?
> The pipeline is defined in version-controlled files, such as `.gitlab-ci.yml`, GitHub Actions workflows or a `Jenkinsfile`, instead of being clicked together in a UI. That gives review, history, rollback, and pipeline logic that evolves with the code on each branch.
>
> Duplication is the usual problem, and each platform has a way to remove it:
>
> | Platform | Reuse mechanism |
> |---|---|
> | GitLab CI | `extends`, `include`, anchors |
> | GitHub Actions | reusable workflows, composite actions |
> | Jenkins | shared libraries |
>
> ```yaml
> .deploy_template:
>   script:
>     - kubectl apply -f k8s/$ENVIRONMENT/
>
> deploy-prod:
>   extends: .deploy_template
>   variables: { ENVIRONMENT: prod }
>   when: manual
> ```
>
> Two production points. Pipeline files run with real credentials, so changes to them deserve the same or stricter review than application code. And shared templates should be referenced by a pinned version, otherwise one bad template change breaks every repository at once.
>
> **Follow-up:** *Anchors or `extends`?* `extends` merges across included files; YAML anchors only work within one file.

> [!question]- 5. What are the DORA metrics?
> There are five now: three measure throughput and two measure instability.
>
> | Metric | Meaning | Rough "elite" level |
> |---|---|---|
> | Deployment frequency (throughput) | how often you deploy to production | on demand, many per day |
> | Change lead time (throughput) | commit to running in production | under an hour to under a day |
> | Failed deployment recovery time (throughput) | time to recover from a failed deployment | under an hour |
> | Change fail rate (instability) | share of deployments needing immediate intervention | low, roughly 5-15% or less |
> | Deployment rework rate (instability) | share of unplanned deployments caused by incidents | newer, no classic tier |
>
> Many people still say "four keys" and "MTTR"; that is the older set. The tier numbers differ between yearly reports and the 2025 report dropped the tiers, so I treat them as indicative.
>
> They must be read together. Pushing Deployment Frequency alone can raise the number while reliability gets worse. They also work badly as individual targets: people start splitting deployments or not recording failures.
>
> **Follow-up:** *Does speed trade off against stability?* DORA's finding is that strong teams tend to do well on both, largely because small changes are easier to test, review and roll back.

> [!question]- 6. Compare trunk-based development, GitFlow and GitHub Flow.
> Trunk-based uses very short-lived branches merged to main at least daily, with feature flags hiding unfinished work. GitFlow keeps long-lived `develop`, `release` and `hotfix` branches. GitHub Flow is feature branch, pull request, merge to main, deploy.
>
> | Strategy | Strength | Cost |
> |---|---|---|
> | Trunk-based | fast integration feedback | needs discipline, good tests and flag tooling |
> | GitFlow | structure for scheduled or multi-version releases | merge overhead, late integration |
> | GitHub Flow | simple | assumes you can deploy main at any time |
>
> The main problem with long-lived branches is that integration is postponed. Conflicts grow, and you find out late that two features do not work together.
>
> GitFlow still makes sense when you support several released versions, for example installed software or mobile releases. For a continuously deployed web service it is usually unnecessary weight.
>
> **Follow-up:** *What is the downside of feature flags?* They add code paths and combinations to test, and stale flags become debt. Each flag needs an owner and a removal date.

> [!question]- 7. Why should pipelines build an artifact once and promote it?
> Because the thing you tested must be the thing you ship. If you rebuild for each environment, the staging sign-off applies to an artifact that never reaches production.
>
> Even from the same commit and Dockerfile, a second build can differ: a base image tag moved, a transitive dependency published a patch, or the toolchain is not deterministic.
>
> The pattern is: build one immutable artifact, identify it by digest, and move that same digest through dev, staging and prod. Only configuration changes between environments. Promotion moves a pointer, not a rebuild.
>
> ```bash
> # retag an existing digest in the registry, no rebuild
> crane tag registry.example.com/myapp@sha256:<digest> prod
> ```
>
> The gotcha is configuration baked in at build time, for example an API URL compiled into a frontend bundle. That forces per-environment builds, so inject such values at runtime or at container start.
>
> **Follow-up:** *Does promoting by tag name guarantee the same artifact?* No. Tags are mutable. Record and deploy the digest.

## Core

> [!question]- 8. What is the difference between a stage-sequential pipeline and a DAG pipeline?
> In a stage-sequential pipeline, every job in a stage must finish before any job in the next stage starts. In a DAG pipeline, each job declares its own dependencies and starts as soon as those finish.
>
> ```yaml
> test-api:
>   stage: test
>   needs: [build-api]
>
> test-web:
>   stage: test
>   needs: [build-web]
> ```
>
> Here `test-api` does not wait for a slow `build-web`. The total work is the same, but wall-clock time can drop a lot, because it is now bounded by the critical path rather than the slowest job of every stage.
>
> Trade-offs: the graph is harder to read, and you must declare real dependencies. If you forget one, a job can start before something it needs, or deploy can run without waiting for a test. In GitLab, `needs` also controls which artifacts the job downloads. GitHub Actions is DAG-style by default: jobs run in parallel unless `needs:` links them.
>
> **Follow-up:** *How would you speed up a 40-minute pipeline?* Measure the critical path first, then parallelise or shard, cache, and move slow tests later. Do not optimise jobs that are not on that path.

> [!question]- 9. Why pin base images and CI images by digest instead of tag?
> A tag is a mutable pointer. `FROM node:24` today and next week can be different content, so the same Dockerfile produces a different image. A digest identifies exact content.
>
> ```dockerfile
> FROM node:24@sha256:<digest>
> ```
>
> The same applies to the job image in CI. A floating `ci-runner:latest` can change compilers or system packages and break a pipeline with no code change.
>
> Benefits: reproducibility, and supply-chain safety, since a moved or compromised tag does not reach you automatically.
>
> The trade-off is that pinning also freezes security patches. So pinning is only half of the practice: use Renovate or Dependabot to open digest-bump pull requests, so updates arrive as reviewable, tested changes.
>
> Another gotcha: a pinned digest can disappear if a registry cleanup policy removes untagged manifests. Mirror critical base images into your own registry and protect them.
>
> **Follow-up:** *Is a pinned base image enough for a reproducible build?* No. `apt-get install` or an unlocked dependency install in a later layer still resolves to whatever is current.

> [!question]- 10. How do you design a cache key for dependencies?
> Derive the key from a hash of the lockfile. The cache is then invalidated exactly when dependencies change and shared by all branches with the same lockfile.
>
> ```yaml
> # GitHub Actions
> - uses: actions/cache@v6
>   with:
>     path: ~/.npm
>     key: npm-${{ runner.os }}-${{ hashFiles('package-lock.json') }}
>     restore-keys: |
>       npm-${{ runner.os }}-
> ```
>
> Too broad a key, such as the branch name, serves stale content. Too narrow a key, such as the commit SHA, never hits. Include anything else that changes the result: OS, architecture, runtime version.
>
> `restore-keys` allows a partial hit: restore an older cache and let the package manager fetch the difference. That is safe for a download cache, because the tool still verifies against the lockfile. It is risky for compiled outputs or installed directories that the tool may trust blindly.
>
> A gotcha: `npm ci` deletes `node_modules` before installing, so caching `node_modules` alongside it wastes time. Cache `~/.npm` instead.
>
> **Follow-up:** *Why `npm ci` in CI?* It installs exactly from the lockfile and fails if it disagrees with `package.json`.

> [!question]- 11. What is the difference between a dependency cache and a build cache?
> A dependency cache stores downloaded packages, such as npm tarballs, pip wheels or the Maven repository. A build cache stores the results of work: compiler objects, intermediate outputs, Docker layers, even test results.
>
> | | Dependency cache | Build cache |
> |---|---|---|
> | Saves | network downloads | CPU time |
> | Invalidation | usually whole, by lockfile hash | finer, per file, task or layer |
>
> They are independent. With only a dependency cache you still recompile everything on every run; with only a build cache you may spend minutes downloading.
>
> Correctness matters more for a build cache. A bad download is normally caught by an integrity hash, but a build cache with an incomplete key silently returns a wrong output. So the key must cover all inputs: sources, dependencies, toolchain version, flags and relevant environment variables.
>
> A production habit: keep the ability to run a clean build without cache, for example on a nightly schedule, to catch builds that only work because of leftover state.
>
> **Follow-up:** *Can a cache make a pipeline slower?* Yes, when archiving and transferring a large cache takes longer than recreating it.

> [!question]- 12. How do you make Docker layer caching work on ephemeral runners?
> A fresh runner has an empty local daemon, so you have to externalise the cache, usually to a registry.
>
> ```bash
> docker buildx build \
>   --cache-from type=registry,ref=registry.example.com/myapp:buildcache \
>   --cache-to type=registry,ref=registry.example.com/myapp:buildcache,mode=max \
>   -t registry.example.com/myapp:$CI_COMMIT_SHA \
>   --push .
> ```
>
> `mode=min`, the default, caches only layers that end up in the final image. In a multi-stage build that drops the expensive builder stage. `mode=max` caches all stages, at the cost of more storage and transfer.
>
> Registry cache export needs a suitable builder, such as the `docker-container` driver or the containerd image store.
>
> The alternative is a persistent builder or a runner with a persistent disk. It avoids network round trips, but you get shared state, contention, disk cleanup and weaker isolation.
>
> Layer order matters as much as the backend: copy the lockfile and install dependencies before copying the source, otherwise any code change invalidates the install layer.
>
> **Follow-up:** *Why might the cache miss although nothing changed?* A changed base digest, build argument, file in the context, or a cache ref that another branch overwrote.

> [!question]- 13. How do secrets leak in CI, and how do you prevent it?
> The common paths are accidental: `echo` debugging, `set -x`, verbose tool output, secrets passed as command-line arguments that show up in `ps` on shared runners, and secrets written into artifacts, caches or image layers.
>
> ```bash
> # stdin keeps the token out of the process arguments
> printf '%s' "$DEPLOY_TOKEN" | docker login -u "$DEPLOY_USER" --password-stdin registry.example.com
> ```
>
> Controls:
>
> - Store secrets in CI variables or a secret manager, never in the repo.
> - Mask them, but treat masking as a safety net: base64 or any transformation bypasses it.
> - Restrict them to protected branches, tags or environments.
> - Give each job only the secrets it needs.
> - Prefer short-lived OIDC credentials over static keys.
> - Use BuildKit secret mounts, not `ARG` or `ENV`, for build-time secrets.
>
> Run secret scanning on commits. If a secret leaks, rotate it first; deleting the log or rewriting Git history does not un-leak it.
>
> **Follow-up:** *Who can read a CI variable?* Anyone who can change pipeline code that runs where the variable is available. So branch protection is part of secret protection.

> [!question]- 14. Why is OIDC federation better than static cloud keys in CI?
> With OIDC the CI system issues a signed token describing the job, and the cloud provider exchanges it for a short-lived role credential. There is no long-lived secret to store, leak or forget to rotate.
>
> ```yaml
> # GitHub Actions
> permissions:
>   id-token: write
>   contents: read
> steps:
>   - uses: aws-actions/configure-aws-credentials@v6
>     with:
>       role-to-assume: arn:aws:iam::123456789012:role/ci-deploy-role
>       aws-region: us-east-1
> ```
>
> The security is in the trust policy. Condition on the audience and on the subject claim: the exact repository plus branch or environment. A wildcard like `repo:my-org/*` lets any repository or branch assume the role. GitHub repositories created after 2026-07-15 put owner and repository IDs into `sub` (`repo:org@123/app@456:...`), so match the format the repository actually emits. GitLab offers the same with `id_tokens:`.
>
> It limits damage but does not remove it. A stolen session credential still works until it expires, often up to an hour, even after the job ends, and an attacker can use it immediately and automatically. So the role also needs least privilege.
>
> **Follow-up:** *What if malicious code runs inside the job?* It can use or steal the role for that session, so separate build roles from deploy roles.

> [!question]- 15. How do you implement a manual production gate?
> Use a manual job bound to a protected environment with required approvers. The pipeline has already proven the artifact is deployable; the human only decides when.
>
> ```yaml
> deploy-prod:
>   stage: deploy
>   environment:
>     name: production
>   resource_group: production
>   script:
>     - kubectl set image deployment/web web=$IMAGE@$IMAGE_DIGEST
>     - kubectl rollout status deployment/web --timeout=5m
>   rules:
>     - if: '$CI_COMMIT_TAG'
>       when: manual
> ```
>
> Details that matter:
>
> - A manual button alone is not access control. Restrict who can deploy through the protected environment; approval rules depend on platform and tier.
> - In GitLab, `when: manual` outside `rules` defaults to `allow_failure: true`, so the pipeline passes without it. Inside `rules` it blocks.
> - `resource_group` prevents two deployments from running at once.
> - Stop an old pipeline from deploying over a newer version.
> - `rollout status` fails the job on a stuck rollout, but it does not roll back.
>
> **Follow-up:** *Does manual approval improve safety?* Only if the approver has something to judge. Otherwise it is a rubber stamp that adds lead time, and automated gates do better.

> [!question]- 16. Compare rolling update, blue-green and canary.
> A rolling update replaces instances gradually. Blue-green builds a full second environment and switches traffic. Canary sends a small share of traffic to the new version and increases it as metrics stay healthy.
>
> | | Rolling | Blue-green | Canary |
> |---|---|---|---|
> | Exposure to a bad release | grows with progress | none before cutover, 100% after | limited to canary weight |
> | Rollback | another rollout | switch back | weight to 0 |
> | Extra capacity | small | about 2x | low to moderate |
> | Versions serving at once | yes | briefly at most | yes |
> | Complexity | low | medium | high |
>
> Rolling is a good default for stateless services with compatible changes. Blue-green fits when you need a clean cutover and very fast rollback. Canary fits high-traffic services with trustworthy metrics, because it limits how many users see a problem.
>
> None of them solves database compatibility or rolls back data already written by the bad version.
>
> **Follow-up:** *Can you canary a service with very little traffic?* Poorly: there are too few requests for a meaningful comparison. Use synthetic traffic or longer windows, or choose blue-green with smoke tests.

> [!question]- 17. Explain `maxSurge` and `maxUnavailable` in a rolling update.
> `maxSurge` is how many pods may exist above the desired count. `maxUnavailable` is how many of the desired pods may be unavailable during the rollout.
>
> ```yaml
> strategy:
>   type: RollingUpdate
>   rollingUpdate:
>     maxUnavailable: 1
>     maxSurge: 1
> ```
>
> With 10 replicas this allows up to 11 non-terminating pods and at least 9 available. Kubernetes creates new pods and removes old ones within those bounds. The defaults are 25% each.
>
> `maxUnavailable: 0` with `maxSurge: 1` keeps full capacity but needs room for an extra pod. Larger values make the rollout faster and riskier. Both cannot be zero.
>
> The whole mechanism depends on readiness probes. Without a meaningful one, a pod counts as ready as soon as its containers start, and a broken version can replace every healthy pod. `minReadySeconds` adds protection against pods that crash shortly after becoming ready.
>
> Terminating pods are not counted, so actual resource use can exceed the surge limit for a while.
>
> **Follow-up:** *What if new pods never become ready?* The rollout stalls and is marked failed after `progressDeadlineSeconds`; there is no automatic rollback.

> [!question]- 18. What is the difference between deployment and release, and how do feature flags help?
> Deployment puts code on production servers. Release makes a behaviour visible to users. Feature flags separate the two: code ships disabled and is enabled later, for internal users, then beta, then a percentage, then everyone.
>
> This enables trunk-based development, because unfinished work can merge to main safely. It also gives a fast mitigation: turning a flag off takes seconds, while a code rollback takes minutes through the pipeline.
>
> That only works if the risky change really is behind the flag. Schema migrations, dependency upgrades and startup code often are not.
>
> Costs and gotchas:
>
> - Test both states of the flag.
> - Define what happens when the flag service is unavailable; use a safe default.
> - Audit flag changes, because they are production changes.
> - Remove old flags. Reusing or forgetting one is a known cause of serious outages.
>
> **Follow-up:** *Flag rollout or canary?* A canary protects against problems anywhere in the new build, such as memory leaks. A flag targets one behaviour and specific users. They complement each other.

> [!question]- 19. What is artifact immutability and how do you enforce it?
> A published version can never be overwritten: `1.2.3` or a commit-SHA tag always means the same content. You enforce it in the registry or repository, using immutable tags or a release repository that rejects redeploys, not just by team convention.
>
> Then deploy by digest, which is immutable by construction:
>
> ```bash
> kubectl set image deployment/web web=registry.example.com/myapp@sha256:<digest>
> ```
>
> Immutability and promotion solve different problems:
>
> | Control | Prevents |
> |---|---|
> | Immutable tags | silently overwriting an approved artifact |
> | Promote, do not rebuild | shipping something different from what was validated |
>
> You need both. Two separately built images under two different immutable tags break no immutability rule and can still differ.
>
> Practical notes: if you use moving tags such as `staging` or `prod`, those cannot be immutable, so exclude them or track environment state in Git. Retention policies must not delete artifacts that are running or needed for rollback.
>
> **Follow-up:** *How do you find the source of a running image?* Tag with the commit SHA, add source labels, and keep signed provenance for the digest.

> [!question]- 20. How does artifact promotion work in a registry or artifact repository?
> It adds or moves a reference to existing content and records that the step happened. No rebuild.
>
> ```bash
> # container registry: tag an existing manifest
> crane tag registry.example.com/myapp@sha256:<digest> prod
>
> # Artifactory: promote a recorded build to the release repository
> jf rt build-promote myapp-build 42 release-local --status=released
> ```
>
> Within one repository it is a fast metadata operation. Across registries, the content has to be copied, but `crane copy` or `skopeo copy` can preserve the digest. A `docker pull`, `tag`, `push` cycle can change it, for example with multi-platform images.
>
> Common models are retagging, moving between repositories with different permissions, such as staging and release, or a GitOps pull request that changes the digest in the production environment's manifest. The last one gives review and audit for free.
>
> A good promotion record says which digest, from where to where, when, by which pipeline and who approved. Only the pipeline should have write access to the release repository.
>
> **Follow-up:** *What should be checked before promotion?* Test results, scan policy and a valid signature or provenance for that exact digest.

> [!question]- 21. What do lockfiles guarantee, and what do they not?
> A lockfile records the exact resolved versions of direct and transitive dependencies, so a version range cannot resolve differently next week. With content hashes it also guarantees the bytes are the same.
>
> A version string alone is not enough: if a registry, especially a private one, allows republishing under the same version, you get different content.
>
> | Ecosystem | Integrity check |
> |---|---|
> | Go | `go.sum` hashes, `go mod verify` for the module cache |
> | npm | `integrity` field, enforced by `npm ci` |
> | pip | hashes with `--require-hashes` |
>
> ```bash
> pip-compile --generate-hashes -o requirements.lock requirements.in
> pip install --require-hashes -r requirements.lock
> ```
>
> Lockfiles do not cover the runtime, compiler, OS packages or base image. They also do not make a dependency safe: a malicious version can be locked with a perfectly valid hash.
>
> The gotcha is having a lockfile but installing in a mode that may rewrite it. CI must use the strict install command.
>
> **Follow-up:** *How do you update dependencies then?* Through automated pull requests that change the lockfile and run the full pipeline.

> [!question]- 22. Monorepo or polyrepo: how does the choice affect CI?
> Polyrepo gives natural scoping, since a push builds one service, but pushes the cost to cross-repo coordination. A monorepo makes cross-cutting changes atomic but needs tooling to avoid building everything on every commit.
>
> | | Monorepo | Polyrepo |
> |---|---|---|
> | Cross-package change | one commit | ordered releases across repos |
> | Pipeline scoping | needs a dependency graph | free |
> | Shared library fix | applied to all at once | adopted consumer by consumer |
> | Access control | coarser by default | per repository |
> | Tooling investment | high | low |
>
> Each fails in its own way without investment: the monorepo becomes "rebuild everything", and pipeline time grows with repository size; polyrepo drifts into many versions of the same library.
>
> I would choose by team boundaries and coupling. Heavily shared code with atomic changes favours a monorepo; independent services and teams favour polyrepo.
>
> **Follow-up:** *Does a monorepo mean services deploy together?* No. They can deploy independently, so running services still need compatible APIs, even if one commit changed both sides.

> [!question]- 23. What is a flaky test and what usually causes it?
> A test that passes and fails against identical code. A test that always fails is just broken.
>
> Common causes:
>
> - **Order dependency:** relies on state left by an earlier test.
> - **Shared mutable state:** parallel workers use the same database rows, files or ports.
> - **Timing assumptions:** `sleep` then assert; fails on a loaded runner.
> - **External dependencies:** a real third-party API or a shared staging environment.
> - **Other non-determinism:** random data, clock or timezone, unordered collections.
>
> The fix depends on the cause: isolate data per test, wait for a condition instead of sleeping, inject clocks and seeds, mock external calls in unit tests. In a real end-to-end test, an unstable environment is an environment problem to fix, not a reason to quarantine the test.
>
> One important exception: intermittent failure may come from a race in the product code. Then the test is doing its job.
>
> **Follow-up:** *How do you surface order dependencies?* Randomise the test order and log the seed, so a failure can be reproduced.

> [!question]- 24. What should happen right after a deployment?
> Verify it automatically before calling the pipeline successful. A successful apply only means the platform accepted the request.
>
> The sequence I use:
>
> 1. Wait for the rollout: `kubectl rollout status deployment/web --timeout=5m`.
> 2. Run smoke tests on critical paths, including real dependencies.
> 3. Watch error rate, latency and saturation for the new version over a bake window, compared with the old one.
> 4. Record a deployment marker on dashboards.
> 5. Roll back automatically if a threshold is breached.
>
> Smoke tests should be small, fast and safe to run in production: use test accounts and avoid destructive writes. Ideally run them before sending full traffic, against the green environment or canary.
>
> Rollback must be tested, not assumed. It needs the previous artifact still in the registry, compatible database state and matching configuration.
>
> **Follow-up:** *Is a passing health endpoint enough?* No. It often shows only that the process is alive, while a business operation is broken.

## Deep

> [!question]- 25. What is the difference between repeatable, reproducible and hermetic builds?
> Repeatable: running the build again gives a working artifact that behaves the same. Reproducible: independent builds from the same inputs give bit-for-bit identical output. Hermetic: the build depends only on declared inputs, with no ambient host tools, variables or network.
>
> Many pipelines are repeatable but not reproducible: timestamps, absolute paths in debug symbols, unordered map iteration or file ordering in archives change the hash.
>
> Hermeticity is a mechanism, reproducibility is a property:
>
> | Case | Why it can happen |
> |---|---|
> | Hermetic, not reproducible | the toolchain itself is non-deterministic |
> | Reproducible, not hermetic | the hidden dependency happens to match everywhere, for now |
>
> Reproducibility matters for supply chain because independent parties can rebuild and confirm that a binary came from that source. Signing and provenance tell you who built it and how; they do not by themselves prove an independent rebuild would match. SLSA 1.x levels do not require reproducible builds.
>
> **Follow-up:** *How do you prove a build is reproducible?* Build it twice in different environments and compare digests.

> [!question]- 26. How would you make a build hermetic in practice?
> Declare every input and block everything else.
>
> - Pin the toolchain and build image by digest.
> - Fetch or vendor dependencies in a separate, verified step, then build with the network disabled.
> - Lock dependencies with hashes.
> - Pass required environment variables explicitly and fail if one is missing.
> - Use a fresh, isolated environment for each build.
>
> ```bash
> docker run --rm --network=none -v "$PWD:/src" -w /src \
>   gcc@sha256:<digest> gcc -O2 main.c -o app
> ```
>
> Bazel and similar systems go further: actions declare inputs and outputs and run sandboxed, so an undeclared dependency tends to fail visibly. The strength of the sandbox depends on the execution strategy and toolchain configuration; a default Bazel setup can still pick up a host compiler.
>
> The cost is real: migration effort, rule maintenance and awkward third-party build scripts. For most teams, pinned images, lockfiles and no network during compilation give most of the value.
>
> **Follow-up:** *Where do non-hermetic inputs hide?* `apt-get install` in Dockerfiles, install scripts that download binaries, and tools preinstalled on self-hosted runners.

> [!question]- 27. Where does build non-determinism come from and how do you remove it?
> The usual sources are time, ordering, paths, randomness and drifting inputs.
>
> | Source | Mitigation |
> |---|---|
> | Embedded timestamps | `SOURCE_DATE_EPOCH`, where the tool supports it |
> | Absolute build paths | path trimming or remapping: `go build -trimpath`, `-ffile-prefix-map` |
> | File and map ordering | sorted inputs, deterministic archive settings |
> | Random IDs or seeds | fixed seeds |
> | Floating images and dependencies | digests and lockfiles with hashes |
> | Network fetches | vendor first, build offline |
>
> Container images are a special case: file modification times and layer metadata change the digest even if the content is equivalent. Recent BuildKit versions can use `SOURCE_DATE_EPOCH` and rewrite layer timestamps.
>
> These are necessary conditions, not proof. Verify by building twice and diffing; `diffoscope` shows exactly what differs.
>
> ```bash
> export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
> ```
>
> **Follow-up:** *If builds are not reproducible, is promotion still safe?* Yes, promotion copies one artifact and never depends on rebuilding it. Reproducibility matters for verification and recovery.

> [!question]- 28. How does affected-target detection work in a monorepo, and where can it fail?
> Tools such as Nx, Turborepo, Bazel and Pants model the repo as a dependency graph. They find what changed against a base commit, then include everything that transitively depends on it.
>
> ```bash
> nx affected -t build test --base=origin/main --head=HEAD
> turbo run build --filter=...[origin/main]
> ```
>
> A change in a shared `auth-core` library selects the library and every service that imports it, although their files did not change. An unrelated service is skipped.
>
> The risk is the graph being incomplete: dynamic imports, files read at runtime, code generation, or an undeclared dependency on a root config file. Over-building wastes money; under-building silently skips a test, which is much worse.
>
> Other traps: shallow clones without the base commit, and comparing against the wrong base. On main, compare with the last successful pipeline commit, otherwise changes from a failed run are never retested.
>
> Safety nets: treat global files as affecting everything, and run a full build on a schedule.
>
> **Follow-up:** *How is this different from path filters?* Path filters know which files changed, not who depends on them, unless you maintain that list by hand.

> [!question]- 29. What is remote caching and what can go wrong with it?
> A task's inputs are hashed; if any developer or pipeline has already produced a result for that hash, the outputs are restored instead of executed. Nx, Turborepo and Bazel support this.
>
> It complements affected detection: affected scoping decides what needs to run, remote caching decides whether that exact computation was already done.
>
> Failure modes:
>
> - **Incomplete key.** A test reads an environment variable or a file that is not declared, so two different runs share a hash and a stale pass is replayed.
> - **Non-hermetic task.** It depends on a host tool that differs between machines.
> - **Cached flaky pass.** One lucky success gets reused.
> - **Poisoning.** Someone with write access uploads a malicious output.
>
> Mitigations: declare environment inputs, include the toolchain version, give write access only to trusted CI and read access to others, and periodically run without cache. Do not cache tasks with side effects, such as deployments.
>
> **Follow-up:** *How do you debug a suspicious cache hit?* Re-run with the cache bypassed and compare the result, then inspect which inputs went into the hash.

> [!question]- 30. What is cache poisoning in CI and how do you defend against it?
> An untrusted or compromised job writes tampered content into a shared cache, and a later trusted job consumes it, for example during a release build. The malicious code never appears in the repository.
>
> Exposed caches are dependency directories, build outputs, registry layer caches, shared runner disks and remote task caches.
>
> Defences:
>
> - Untrusted pipelines can read at most, never write, to trusted caches.
> - Separate caches by trust level, for example protected and unprotected branches. GitLab does this by default with cache key suffixes; GitHub scopes caches by branch.
> - Verify content against lockfile hashes.
> - Do not use shared caches in release builds when integrity matters most.
> - Use ephemeral runners, and never share a runner host or Docker daemon between untrusted and privileged jobs.
>
> Branch scoping is not a complete defence: a job that runs untrusted code in the default branch context can write a cache that later default-branch jobs trust. That is another danger of `pull_request_target`. Since June 2026 GitHub gives read-only cache tokens to default-branch runs that an outsider can trigger, which closes that path for the Actions cache, not for other shared caches.
>
> **Follow-up:** *Do lockfile hashes protect `node_modules`?* No. They check downloaded packages during install, not files already unpacked in a restored directory.

> [!question]- 31. Why are third-party actions, plugins and CI templates a supply-chain risk, and how do you reduce it?
> They are other people's code running inside your job, with access to the workspace, the job token and whatever credentials the job can reach. A malicious or compromised maintainer can steal secrets or tamper with the artifact.
>
> ```yaml
> # a tag can be moved; a full commit SHA cannot
> - uses: some-vendor/linter-action@<full-40-char-commit-sha>
> ```
>
> Mitigations:
>
> - Pin to a full commit SHA; pin included templates to a commit or protected tag.
> - Review and then fork or vendor critical ones; use an allowlist.
> - Keep privileged steps in separate jobs. In GitHub Actions a secret is not an environment variable unless you pass it, but a compromised step can still alter files, `PATH` or `GITHUB_ENV` for later steps, or read runner memory. The job is the real boundary.
> - Set minimal token `permissions:`.
> - Restrict network egress on sensitive runners.
>
> SHA pinning is not the whole answer: the action may itself download a mutable image or script at runtime. Updates must still be reviewed.
>
> **Follow-up:** *What if a popular action is compromised?* Find the runs that used the bad version, assume their secrets are stolen, rotate them, and check published artifacts.

> [!question]- 32. What is the difference between `pull_request` and `pull_request_target` in GitHub Actions?
> They differ in which code defines the workflow and what privileges it gets.
>
> | | `pull_request` from a fork | `pull_request_target` |
> |---|---|---|
> | Workflow definition | from the PR merge commit, so the author can edit it | from the base repository's default branch |
> | Repository secrets | not provided | available |
> | `GITHUB_TOKEN` | read-only | can be write |
> | Default checkout | PR merge commit | default branch of the base repository |
>
> So `pull_request` is safe because it has no privileges, not because the workflow cannot be changed. Self-hosted runners are still at risk, and repository settings for private forks can relax the restrictions.
>
> `pull_request_target` exists for trusted automation such as labelling or commenting. It becomes a critical vulnerability when it checks out the PR head and runs anything from it: `npm install` alone runs lifecycle scripts. GitHub has since added guard rails: `actions/checkout` v7 (backported to the floating major tags in July 2026) refuses to check out fork PR code there unless `allow-unsafe-pr-checkout` is set, and public repositories block the event by default since 2026-12-02 unless an Actions policy allows it. Neither stops a `run:` step that fetches the code itself.
>
> Also dangerous: interpolating PR titles or branch names straight into `run:` scripts, which is shell injection. Pass them through environment variables and quote them.
>
> **Follow-up:** *How do you get a PR comment after testing fork code?* Test in `pull_request`, then comment from a `workflow_run` workflow that treats the artifacts as untrusted data.

> [!question]- 33. How does automated canary analysis work?
> A progressive delivery controller, such as Argo Rollouts or Flagger, shifts traffic in steps and queries metrics at each step. If the canary breaches a threshold, it aborts and sends traffic back to stable.
>
> ```yaml
> metrics:
>   - name: success-rate
>     interval: 1m
>     count: 5
>     failureLimit: 1
>     successCondition: result[0] >= 0.95
>     provider:
>       prometheus:
>         address: http://prometheus:9090
>         query: |
>           sum(rate(http_requests_total{version="canary",status!~"5.."}[5m]))
>           /
>           sum(rate(http_requests_total{version="canary"}[5m]))
> ```
>
> Design points:
>
> - Compare with stable over the same period, not only with a fixed number.
> - Include latency and business metrics, not just HTTP errors.
> - Require a minimum amount of traffic, and define what no data means.
> - Make each pause long enough for the query window.
> - Exact weights need a traffic router such as a mesh or ingress; otherwise the weight is approximated by pod ratio.
>
> **Follow-up:** *What can a canary miss?* Slow leaks, daily peaks, batch jobs and rare user segments.

> [!question]- 34. How "atomic" is a blue-green cutover really?
> Less than the diagram suggests. The routing change is quick, but clients and connections do not all move at once.
>
> | Mechanism | Why it is not instant |
> |---|---|
> | DNS switch | resolver and client caching, TTLs ignored |
> | Load balancer target change | existing connections drain |
> | Kubernetes Service selector | endpoint updates propagate; open connections stay on old pods |
>
> ```bash
> kubectl patch service web -p '{"spec":{"selector":{"app":"web","version":"green"}}}'
> ```
>
> So blue must stay running while requests drain, and long-lived connections such as WebSockets or gRPC streams need explicit handling with graceful shutdown.
>
> Also think about what is shared. One database, queue or cache used by both colours brings compatibility constraints back. Background consumers and cron jobs in green may start working before any HTTP traffic is switched.
>
> Before the flip, warm up green: caches, connection pools, enough replicas for full load.
>
> **Follow-up:** *When do you delete blue?* After a bake period in which rollback is still realistic.

> [!question]- 35. How do you handle database migrations with rolling, canary or blue-green releases?
> Use expand and contract: every step stays compatible with the versions that may be running, including the one you might roll back to.
>
> Renaming a column, for example:
>
> 1. Add the new column, nullable.
> 2. Deploy code that writes both and still reads the old one.
> 3. Backfill existing rows in batches.
> 4. Deploy code that reads the new column.
> 5. Stop writing the old one.
> 6. Drop it in a later release, once rollback to old code is no longer needed.
>
> A migration that drops a column together with the code change breaks old pods during the rollout, and makes rollback fail afterwards. Blue-green does not save you if both environments share the database.
>
> Operational points: run migrations as a separate, single, serialised step, not from every application replica. Watch for locks on large tables; use online index creation and short lock timeouts. Test against production-sized data.
>
> **Follow-up:** *Do you write down-migrations?* They help in development, but in production a destructive change cannot restore lost data, so I prefer forward fixes and compatible steps.

> [!question]- 36. Why is even a small flake rate a serious problem at scale?
> Probabilities compound. With 2,000 independent tests each flaking 0.5% of the time, the chance of at least one false failure per run is `1 - 0.995^2000`, about 99.996%. Practically every run is red.
>
> Then behaviour changes. People learn that red usually means noise and press retry. A real regression that arrives in the same run is more likely to be waved through, and intermittent real bugs are retried until they pass. The pipeline stops being a gate, much like alert fatigue in monitoring.
>
> So I manage it like reliability:
>
> - Record every test result and compute a flake rate per test.
> - Set a suite-level budget and rank the worst offenders.
> - Give each flaky test an owner.
> - Fix or quarantine quickly.
>
> Retries hide the problem from the pipeline status, so count "passed on retry" as a flake and keep it visible.
>
> **Follow-up:** *How do you detect flakiness automatically?* A test that both passed and failed on the same commit is a strong signal. Correlation with particular co-running tests points to shared state.

> [!question]- 37. When do you use retries and quarantine, and what are the risks?
> Retries absorb rare noise. Quarantine takes a chronically flaky test out of the blocking path while still running and recording it.
>
> ```yaml
> # Jest: call jest.retryTimes(2) in the test or setup file
> test:
>   script:
>     - npm test -- --testPathIgnorePatterns=quarantine
>
> quarantine-test:
>   script:
>     - npm test -- quarantine
>   allow_failure: true
> ```
>
> Both assume the test is the broken part. If it fails because of a real race in the product, you have just silenced a working detector, and the bug will appear in production without a clean reproduction.
>
> Rules I apply:
>
> - Read the failure before quarantining. A business assertion failure is a bug until proven otherwise; a harness timeout is a more likely candidate.
> - Every quarantine has a ticket, owner and expiry date.
> - Cap the number of quarantined tests.
> - Never use a blanket `allow_failure` on the whole suite.
> - Keep coverage for the critical behaviour another way.
>
> **Follow-up:** *Where do retries belong?* Per test or for known infrastructure errors, not retrying the whole pipeline until it goes green.

> [!question]- 38. How does shared-library version drift happen in polyrepo, and how do you control it?
> Each consumer declares its own version of a published package. When the library releases a fix, nothing forces consumers to take it.
>
> A range like `^2.2.0` allows `2.3.1`, but with a lockfile the consumer stays on the locked version until someone updates the lockfile, whatever the range says. A range only affects the next resolution. So a security fix can be missing from a dozen services for months.
>
> Controls:
>
> - Automated update pull requests with Renovate or Dependabot.
> - Auto-merge low-risk updates when tests are good.
> - A maximum staleness policy and a dashboard of versions in use.
> - Vulnerability scanning with remediation deadlines.
> - Semantic versioning, changelogs and a deprecation window in the library.
> - Consumer contract tests in the library pipeline, so breakage is found before publishing.
>
> Then confirm the fix is deployed, not just merged: a service that has not been redeployed still runs the old library. SBOMs for running artifacts answer that.
>
> **Follow-up:** *Why is a monorepo different?* The library and consumers change in one commit, though services still need to be rebuilt and redeployed.

## Scenario

> [!question]- 39. Staging passed, production broke, and nobody changed any code between them. What do you do?
> Mitigate first: redeploy the previous known-good digest. Do not re-run the old build, because it may resolve the same bad dependency again.
>
> Then diagnose:
>
> 1. **Is it the same artifact?** Compare the image digests running in staging and production. Different digests with the same commit point to a per-environment rebuild.
> 2. **If they differ**, compare SBOMs or package lists and the base image. A transitive package published between the two builds is a classic cause.
> 3. **If they are identical**, the difference is outside the artifact: configuration, secrets, feature flags, resource limits, data volume, schema, traffic shape or a third-party endpoint.
> 4. Correlate the start of errors with deployments, flag changes and infrastructure changes.
>
> ```bash
> kubectl get pods -l app=web -o jsonpath='{.items[*].status.containerStatuses[*].imageID}'
> ```
>
> Fix and prevention: build once and promote the digest, lock the full dependency tree with hashes, pin base images, keep configuration in Git and reduce staging drift. A canary would limit the impact of whatever staging cannot catch.
>
> **Follow-up:** *The rebuild theory is confirmed. Is a lockfile enough?* It helps, but promotion removes the failure structurally.

> [!question]- 40. Tests started failing only in CI, on a pull request that did not touch the failing code. How do you investigate?
> I assume something in the environment changed until shown otherwise.
>
> 1. **Run the same commit on main.** If main fails too, the pull request is not the cause.
> 2. **Reproduce locally** with the same commit, then inside the exact CI image. Fails in the image but not on a laptop means environment.
> 3. **Compare the last green and first red logs:** runner version, image digest, tool versions, dependency install output, cache hit.
> 4. **If the image digest differs** under the same tag, diff the package lists, for example `pip list` or `dpkg -l`.
> 5. **If images match**, check the cache by running without it, then external services, time or timezone dependencies, test order and parallelism.
>
> A typical finding: the code imports a library that was never declared and only happened to be installed in the runner image. An image update changed its version.
>
> Fix both defects: declare and pin the dependency, and pin the CI image by digest. Prevent it with automated, reviewed image bumps and by printing image and tool versions in every job.
>
> **Follow-up:** *Why did developers not see it?* Their machines had the old version.

> [!question]- 41. A test called "should not double-charge on concurrent checkout" fails about 1 run in 20. A colleague wants to quarantine it. What do you say?
> Not before we read the failure. The test name and the assertion suggest a real defect.
>
> 1. **History:** how often, since which commit, and is it tied to particular co-running tests?
> 2. **Failure type:** a timeout or connection error suggests the harness. `expected 1 charge, got 2` is the behaviour under test being wrong.
> 3. **Reproduce:** run it hundreds of times in a loop, with a race detector or injected delays to widen the window.
> 4. **Read the code:** look for check-then-act, such as read balance, check, write, without a transaction or lock; or an idempotency check that is not atomic.
>
> The fix is in the product: an atomic conditional update, `SELECT ... FOR UPDATE` in a transaction, or a unique constraint on an idempotency key. A transaction alone at the default isolation level may not be enough.
>
> Then check production data for duplicate charges and involve the owners, because this may already have affected customers. Add a deterministic test that forces the interleaving.
>
> **Follow-up:** *Would a retry be acceptable meanwhile?* No. It only hides a financial bug.

> [!question]- 42. A public repository runs a `pull_request_target` workflow that checks out the PR head and runs the tests. What is the risk, and what do you do if it was exploited?
> Anyone can open a pull request and run code with the base repository's privileges. A `postinstall` script, test file or build config is enough; no merge or approval is needed once the event is allowed to run (public repositories block it by default since 2026-12-02, and checkout v7 needs `allow-unsafe-pr-checkout`). It can steal secrets passed to the job, use the write token, push to the repo or poison caches.
>
> Response:
>
> 1. Disable the workflow.
> 2. Revoke and rotate every secret reachable from it, and revoke cloud sessions.
> 3. Review workflow runs from forks, repository changes, new releases, tags, keys and workflows.
> 4. Check cloud and registry audit logs.
> 5. Purge caches and rebuild artifacts produced since exposure.
>
> Fix: run fork code under `pull_request` with no secrets and a read-only token. If a privileged follow-up is needed, use `workflow_run`, never check out the PR code there, and validate its artifacts as untrusted input.
>
> Prevent: minimal `permissions:`, secrets scoped to protected environments, and workflow linting.
>
> **Follow-up:** *Is log masking a defence?* No, the attacker can encode the value or send it over the network.

> [!question]- 43. A CI secret (a long-lived cloud access key) appeared in a job log. What do you do?
> Treat it as compromised.
>
> 1. **Contain:** deactivate or rotate the key now. Do this before cleaning up logs.
> 2. **Scope:** what can the key do, and who could read the log? Public logs are scraped quickly.
> 3. **Investigate:** check cloud audit logs for use from unexpected addresses or regions, and for new users, keys, roles or resources that would give persistence.
> 4. **Clean up:** delete the job log and artifacts, knowing this does not undo exposure.
> 5. **Find the cause:** `echo`, `set -x`, a verbose tool, an environment dump, or a transformed value that masking did not catch.
> 6. **Report** through the security incident process.
>
> Prevention: replace the static key with OIDC federation and a narrow role, limited to protected branches or environments; pass secrets through stdin or files; add secret scanning; review debug flags.
>
> If the pipeline needs the new key during migration, store it masked and protected with minimal permissions.
>
> **Follow-up:** *Would OIDC have made this harmless?* Much less harmful, but a session token is still usable until it expires.

> [!question]- 44. Pipeline duration grew from 10 to 45 minutes. How do you bring it down?
> Measure before changing anything.
>
> 1. **Break down the time:** queue, image pull, dependency restore, build, test, artifact upload.
> 2. **Queue time high?** Add or autoscale runners; check tags and concurrency limits.
> 3. **Setup slow?** Check cache hit rate, oversized caches and artifacts, clone depth and image size.
> 4. **Build slow?** Check Docker layer order, `mode=max`, incremental or remote build cache.
> 5. **Tests slow?** Shard them, find the slowest ones, move tests down the pyramid, count retries.
> 6. **Waiting on unrelated jobs?** Use `needs:` and shorten the critical path.
> 7. **Monorepo?** Run only affected targets.
>
> Also cancel superseded pipelines on branches, but not running deployments. Move heavy end-to-end or scan jobs to merge or a schedule only if the risk is acceptable and written down.
>
> Prevent regression by tracking pipeline duration percentiles and alerting when they exceed a budget.
>
> **Follow-up:** *Would you just buy bigger runners?* It is a valid quick win for CPU-bound work, but it does nothing for queueing by limits, serial steps or external waits.

> [!question]- 45. Ten minutes after a canary reaches 10%, error rate looks fine in the pipeline but customers report failures. What do you check?
> First abort the canary, because customer evidence beats a green check. Then find why the analysis was blind.
>
> - **Labels:** does the query really select the canary pods? Empty results may be treated as acceptable.
> - **Signal:** failures can be HTTP 200 with an error body, 4xx, timeouts seen only by the client, or a broken async job.
> - **Traffic:** is the sample large enough and representative? The affected endpoint or tenant may be a tiny share that an aggregate hides.
> - **Threshold:** 95% success allows 5% errors, which can be far worse than stable's 0.1%.
> - **Window:** a 5-minute rate may lag or mix in old data.
> - **Side effects:** did the canary write bad data or incompatible cache entries that now break the stable version too?
>
> That last one matters: setting the weight to zero does not repair state, so check whether errors stop after the abort.
>
> Fix: compare canary with stable, add per-route and business metrics, require a minimum request count, and add a smoke test for the broken path.
>
> **Follow-up:** *How do you test the analysis itself?* Deploy a deliberately faulty version in staging and confirm it aborts.

> [!question]- 46. A monorepo pipeline passed, but production broke in a service that was never built or tested. What happened?
> Affected detection probably under-selected. I roll back that service or the shared change first, then check:
>
> 1. **What was selected?** Read the job log or run the query again with the same base and head.
> 2. **Was the base right?** Comparing with the previous commit can skip changes from earlier failed or multi-commit pushes.
> 3. **Is the edge in the graph?** Inspect the project graph for a dynamic import, runtime config read, generated code, shared schema or root file.
> 4. **Was it a stale cache hit?** An undeclared environment variable or file can replay an old pass.
> 5. **Was it built but not redeployed, or deployed against an incompatible peer?**
>
> ```bash
> nx graph
> nx show projects --affected --base=<last-green-sha> --head=HEAD
> ```
>
> Fix: declare the missing dependency or input, treat global files as affecting all projects, use the last successful pipeline as base on main, and add a scheduled full build without cache.
>
> **Follow-up:** *Why not always build everything?* It is safe but cost grows with repository size. A periodic full run is a reasonable compromise.

> [!question]- 47. You must roll back a bad production release, but the pipeline can only deploy forward. How do you handle it, and what do you build afterwards?
> During the incident, use the fastest safe lever:
>
> 1. Turn off the feature flag, if the change is behind one.
> 2. Redeploy the previous known-good digest: change the reference in GitOps, or run `kubectl rollout undo deployment/web`.
> 3. If the database or data format changed, check that the old code still works with it before rolling back. If not, fix forward.
>
> With GitOps, a manual `kubectl` change will be reverted by the reconciler, so revert in Git.
>
> `rollout undo` restores the pod template only, not ConfigMap contents, Secrets or schema. A git revert plus a full rebuild is slower and may produce a different artifact.
>
> Afterwards I build: a one-click rollback job that takes a previous digest, retention of recent releases, expand-contract migrations, versioned configuration, automatic abort on metrics, and regular rollback drills. An untested rollback path is only an assumption.
>
> **Follow-up:** *When is rolling forward better?* When the change is irreversible or the fix is tiny, well understood and the pipeline is fast.

> [!question]- 48. You inherit a team that deploys monthly, with GitFlow, rebuilds per environment and static cloud keys. What do you change first?
> I start by measuring: the DORA metrics, where lead time is spent and what actually fails. Then I order changes by risk reduced per effort.
>
> 1. **Build once and promote by digest**, with lockfiles. This makes testing meaningful.
> 2. **Make rollback fast and tested.** This lowers the cost of every later change.
> 3. **Secure credentials:** OIDC, least privilege, protected environments, separated build and deploy jobs.
> 4. **Make CI trustworthy and fast:** fix flaky tests, keep feedback around ten minutes.
> 5. **Shrink batches:** shorter branches, feature flags, then move towards trunk-based.
> 6. **Automate delivery,** then add canary or blue-green where the risk justifies it.
>
> I would not force trunk-based development on day one: without reliable tests and flags it just ships breakage faster.
>
> Each step gets a visible measure, such as recovery time or lead time, and one pilot service before wider rollout.
>
> **Follow-up:** *Management wants "deploy daily" as a target. Good idea?* Only alongside Change Failure Rate and recovery time, otherwise it invites gaming.
