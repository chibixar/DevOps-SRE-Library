# CI/CD

## Table of Contents
- [Continuous Integration vs Continuous Delivery vs Continuous Deployment](#continuous-integration-vs-continuous-delivery-vs-continuous-deployment)
- [Pipeline Architecture](#pipeline-architecture)
- [Build Stage](#build-stage)
- [Test Stage](#test-stage)
- [Artifact Management](#artifact-management)
- [Deploy Stage](#deploy-stage)
- [Pipeline-as-Code](#pipeline-as-code)
- [Caching Strategies](#caching-strategies)
- [Secrets in CI/CD](#secrets-in-cicd)
- [Branching Strategies](#branching-strategies)
- [Release Strategies Overview](#release-strategies-overview)
- [DORA Metrics](#dora-metrics)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Continuous Integration vs Continuous Delivery vs Continuous Deployment

| | CI | Continuous Delivery | Continuous Deployment |
|---|---|---|---|
| Scope | Merge + build + test frequently | CI + automated release-readiness (artifact always deployable) | CI + CD + fully automatic production deployment |
| Human gate before prod | N/A (doesn't deploy) | Yes, manual approval/trigger | No |
| Goal | Catch integration issues early | Reduce release friction, keep main always shippable | Eliminate release friction entirely |

**Gotcha:** "CD" is used ambiguously in casual conversation for both Delivery and Deployment — in an interview, explicitly distinguishing them (and stating which one a described pipeline actually implements) signals precision that's often missing from vaguer answers.

---

## Pipeline Architecture

A pipeline is a sequence (and/or DAG) of stages, each composed of jobs, triggered by events (push, merge request, tag, schedule, manual).

```yaml
# GitLab CI example
stages: [build, test, deploy]

build:
  stage: build
  script: [docker build -t $CI_REGISTRY_IMAGE:$CI_COMMIT_SHA .]

unit-test:
  stage: test
  script: [npm test]

deploy-staging:
  stage: deploy
  script: [kubectl apply -f k8s/staging/]
  environment: staging
  rules:
    - if: '$CI_COMMIT_BRANCH == "main"'
```

**Comparison — DAG pipelines vs stage-sequential pipelines:**

| | Stage-sequential | DAG (directed acyclic graph) |
|---|---|---|
| Execution | All jobs in a stage must finish before the next stage starts | Jobs start as soon as their specific declared dependencies finish |
| Parallelism | Coarse (stage-level) | Fine-grained (job-level) |
| Typical mechanism | `stages:` ordering (GitLab default) | `needs:` (GitLab), explicit job dependencies (GitHub Actions `needs:`) |

**Gotcha:** stage-sequential pipelines waste wall-clock time when one slow, unrelated job in a stage blocks the entire next stage from starting — DAG-based dependency declaration (`needs:`) lets independent fast jobs proceed without waiting for unrelated slow jobs in the same nominal "stage," often cutting total pipeline duration significantly without reducing actual work done.

---

## Build Stage

Compiles/packages the application into a deployable artifact (container image, binary, package). Build reproducibility matters: the same commit should always produce a functionally identical artifact, which requires pinned dependency versions (lockfiles), pinned base images (digest, not just tag — see gotcha), and deterministic build steps.

```bash
docker build -t myapp:$CI_COMMIT_SHA --build-arg VERSION=$CI_COMMIT_SHA .
docker push myregistry/myapp:$CI_COMMIT_SHA
```

**Gotcha:** tagging a base image with a mutable tag (`FROM node:24`) rather than a digest (`FROM node:24@sha256:abc123...`) means the "same" Dockerfile can produce a different image over time as the upstream tag is updated — for genuinely reproducible builds (and supply-chain security — see `11-security`), pin to digests, not just version tags, especially for anything beyond local development iteration.

---

## Test Stage

| Test type | Scope | Speed | Typical pipeline placement |
|---|---|---|---|
| Unit | Single function/class, mocked dependencies | Fastest | Every commit, earliest stage |
| Integration | Multiple components, real (or close-to-real) dependencies | Moderate | Every commit or merge request |
| End-to-end | Full system, real environment | Slowest | Merge request or pre-deploy gate, not necessarily every commit |
| Contract | API provider/consumer compatibility | Fast-moderate | Merge request, especially in microservice architectures |
| Smoke | Minimal post-deploy sanity check | Fast | Immediately after deploy, before full traffic cutover |

**Gotcha:** running the full end-to-end suite on every single commit (rather than at merge-request or pre-deploy gates) is a common cause of slow, flaky-feeling pipelines.

- **Test pyramid** — many fast unit tests, fewer integration tests, fewest and slowest e2e tests; exists specifically to balance confidence against feedback-loop speed.
- **"Ice cream cone" anti-pattern** — the inversion (mostly e2e, few unit tests) produces slow, brittle pipelines that developers learn to ignore or route around.

---

## Artifact Management

```bash
# Container registry push/pull
docker push myregistry.example.com/myapp:1.2.3
docker pull myregistry.example.com/myapp:1.2.3

# Generic artifact repository (e.g. Artifactory, Nexus, S3-backed)
curl -T myapp.jar https://artifacts.example.com/repo/myapp/1.2.3/myapp.jar
```

**Gotcha:** rebuilding the artifact separately for each deployment environment (dev build, staging build, prod build, each from a fresh `docker build`) breaks the "build once, promote the same artifact through environments" principle.

- **The failure** — differences between environment-specific builds, even subtle ones like build-time dependency resolution picking up a different patch version between builds minutes apart, undermine confidence that what was tested in staging is exactly what reaches production.
- **The correct pattern** — build one immutable artifact, then promote that *same* artifact (same image digest) through environments via configuration/environment variable changes only, never rebuilding per environment.

> **Key insight:** promotion moves a *pointer*, not bytes. If a rebuild happens between environments, the staging sign-off applies to an artifact that never reached production.

---

## Deploy Stage

```yaml
deploy-prod:
  stage: deploy
  script:
    - kubectl set image deployment/web web=myregistry/myapp:$CI_COMMIT_SHA
    - kubectl rollout status deployment/web
  environment:
    name: production
  when: manual
  rules:
    - if: '$CI_COMMIT_TAG'
```

`when: manual` combined with a protected environment and required approvers is the standard Continuous Delivery gate — the pipeline has already validated the artifact is deployable; a human decides *when* to actually trigger the deployment.

---

## Pipeline-as-Code

Defining pipelines declaratively in version-controlled files (`.gitlab-ci.yml`, `.github/workflows/*.yml`, `Jenkinsfile`) rather than configuring them through a UI — enabling code review of pipeline changes, consistent behavior across branches, and the ability to evolve pipeline logic alongside the code it builds/tests/deploys.

```yaml
# Reusable template pattern (GitLab)
.deploy_template:
  script:
    - kubectl apply -f k8s/$ENVIRONMENT/

deploy-staging:
  extends: .deploy_template
  variables: { ENVIRONMENT: staging }

deploy-prod:
  extends: .deploy_template
  variables: { ENVIRONMENT: prod }
  when: manual
```

**Gotcha:** heavy duplication across pipeline definitions for similar jobs (copy-pasted deploy steps per environment) is a maintenance burden identical in spirit to the Terraform/Terragrunt DRY problem. The deduplication mechanisms exist specifically to address this:

| Platform | DRY mechanism |
|---|---|
| GitLab CI | `extends`, `include`, YAML anchors |
| GitHub Actions | Reusable workflows |
| Jenkins | Shared libraries |

A pipeline codebase without them tends to accumulate drift between near-duplicate job definitions over time.

---

## Caching Strategies

See the dedicated deep-dive for full mechanics. Summary: dependency caches (package manager caches keyed by lockfile hash) and build caches (compiler/Docker layer caches) are the two major categories, both aiming to avoid redundant work across pipeline runs — critical for pipeline speed at scale, since CI runners are frequently ephemeral and don't retain local state between runs without explicit cache configuration.

```yaml
cache:
  key:
    files: [package-lock.json]
  paths: [.npm/]   # with `npm ci --cache .npm`; npm ci deletes node_modules
```

---

## Secrets in CI/CD

```yaml
deploy:
  script:
    - printf '%s' "$DEPLOY_TOKEN" | docker login -u "$CI_DEPLOY_USER" --password-stdin "$CI_REGISTRY"
  variables:
    DEPLOY_TOKEN: $CI_DEPLOY_PASSWORD   # from a deploy token named gitlab-deploy-token, never hardcoded
```

**Gotchas:**
- CI secret variables are frequently exposed accidentally via `echo` debugging, verbose script output (`set -x` in Bash printing every command including embedded secrets), or being passed as command-line arguments (visible in process listings like `ps aux` on shared runners) — masking features (hiding matched secret values in job output) are a safety net, not a substitute for careful script design.
- Secrets scoped to "protected branches/tags only" prevent a merge request from an untrusted fork or branch from exfiltrating production secrets by modifying pipeline YAML to print them — a critical control for any pipeline accepting external/fork-based merge requests.
- Long-lived static CI secrets (a permanent cloud deployment credential stored as a CI variable) are a larger blast-radius risk than short-lived, dynamically-issued credentials (OIDC-based federation letting the CI system assume a cloud role with an expiring session, which can still outlive the job) — modern CI/CD increasingly favors OIDC trust relationships with cloud providers over long-lived static secrets specifically to reduce this exposure window.

---

## Branching Strategies

| Strategy | Model | Trade-off |
|---|---|---|
| Trunk-based development | Short-lived branches, frequent merges to main, feature flags for incomplete work | Fast integration feedback, requires discipline and feature-flag infrastructure |
| GitFlow | Long-lived develop/release/hotfix branches | More structure for scheduled releases, but merge overhead and integration delay |
| GitHub Flow | Feature branch -> PR -> merge to main -> deploy | Simpler than GitFlow, assumes continuous deployment capability |

**Gotcha:** GitFlow's long-lived branches are a common source of large, painful merge conflicts and delayed integration feedback.

Trunk-based development — paired with feature flags to hide incomplete work from users without blocking the merge — is now broadly favored in high-velocity engineering organizations specifically because it surfaces integration problems early and often, rather than deferring them to an infrequent, high-stakes merge event.

---

## Release Strategies Overview

(Full mechanics in the dedicated deep-dive.) Rolling updates, blue-green, and canary represent increasing levels of risk mitigation at increasing operational complexity — summarized here, detailed there.

| Strategy | Rollback speed | Resource overhead during release | Blast radius of a bad release |
|---|---|---|---|
| Rolling update | Moderate (reverse the rollout) | Low (brief overlap) | Partial, grows as rollout progresses |
| Blue-green | Instant (switch traffic back) | High (2x capacity during transition) | Zero if caught before cutover, full if caught after |
| Canary | Fast (remove canary, no customer impact for most users) | Low-moderate | Minimal (small % of traffic) |

---

## DORA Metrics

The DevOps Research and Assessment (DORA) program now defines five software delivery metrics, three for throughput and two for instability. Older material lists the "four keys" and calls recovery time MTTR.

| Metric | Definition | 2021 report "elite" (rough; the 2025 report dropped these tiers) |
|---|---|---|
| Deployment frequency (throughput) | How often code is deployed to production | Multiple times per day |
| Change lead time (throughput) | Time from commit to production deployment | Less than one hour |
| Failed deployment recovery time (throughput) | Time to recover from a deployment that fails and needs immediate intervention | Less than one hour |
| Change fail rate (instability) | Share of deployments needing immediate intervention, such as a rollback or hotfix | 0-15% |
| Deployment rework rate (instability) | Share of deployments that are unplanned and caused by a production incident | Not measured then |

**Gotcha:** optimizing deployment frequency in isolation (deploying very frequently) without corresponding investment in change fail rate and recovery time can produce a high-frequency, high-incident-rate pipeline that looks good on one metric while actually degrading reliability — DORA metrics are explicitly meant to be considered together, not cherry-picked individually as a KPI target.

---

## Common Production Failure Patterns

- **Flaky tests eroding pipeline trust**: intermittently failing tests (timing-dependent, order-dependent, relying on external services without proper mocking) train engineers to reflexively retry failed pipelines rather than investigate — eventually masking genuine failures amid the noise of expected flakiness.
- **Pipeline secrets leaking via fork-based pull requests**: a CI configuration that runs untrusted fork PR pipelines with full access to repository secrets (rather than a restricted/no-secrets context for external contributions) is a well-known supply-chain attack vector.
- **"Works in staging, fails in production" from environment drift**: configuration or infrastructure differences between staging and production (different resource limits, different data volumes, different third-party service sandboxes) undermine staging's value as a genuine pre-production validation gate — the closer staging mirrors production's actual configuration, the more trustworthy a staging pass is as a signal.
- **Artifact rebuild inconsistency**: see Artifact Management gotcha above — rebuilding per environment rather than promoting one immutable artifact.
- **Deployment without automated rollback capability**: a pipeline that can deploy but has no fast, tested, automated path to roll back a bad release turns every deployment into a higher-stakes event than necessary, discouraging the frequent, small deployments that correlate with better DORA metrics and lower change failure impact.
