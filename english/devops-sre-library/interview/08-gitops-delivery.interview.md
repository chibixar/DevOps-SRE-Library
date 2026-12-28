# Interview: GitOps & Delivery

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`gitops-delivery.md`](../08-gitops-delivery/gitops-delivery.md)

---

## Warm-up

> [!question]- 1. What is GitOps?
> GitOps is an operating model where Git holds the declarative desired state of a system, and an automated agent continuously reconciles the live system toward it.
>
> It is more than "YAML in Git". Four properties matter:
>
> - **Declarative:** the repo describes the end state, not the steps to get there.
> - **Versioned and immutable:** every change is a commit, so you get history, diffs and rollback by revert.
> - **Pulled:** an agent fetches and applies changes; CI does not push into the cluster.
> - **Continuously reconciled:** drift is detected, and optionally corrected, all the time, not only at deploy time.
>
> It is the Kubernetes controller pattern applied to the whole set of resources an application should have. If CI runs `kubectl apply` from a Git repo, you have infrastructure as code with version control, but not GitOps: nothing notices a manual change until the next pipeline run.
>
> **Follow-up:** *Does GitOps require Kubernetes?* — No. It is most mature there because the API is declarative and built around reconciliation, but the model applies to any system that has an agent able to converge it.

> [!question]- 2. What is the difference between push and pull deployment?
> In push, the CI pipeline connects to the cluster and runs `kubectl apply` or `helm upgrade`. In pull, an agent watching Git applies the change itself.
>
> | | Push | Pull |
> |---|---|---|
> | Cluster credentials | Held by CI, outside the cluster | Held by the agent |
> | Drift detection | None by default | Continuous |
> | CI compromise | Direct cluster access | Limited to what CI can write to Git and the registry |
> | New cluster | Add credentials and jobs to CI | Install or register an agent |
>
> In a pull setup CI only builds artifacts and proposes a Git change, such as a new image tag.
>
> The trade-off: push gives immediate, synchronous feedback in the pipeline ("the deploy failed, job is red"). With pull, the pipeline ends before the rollout happens, so you need notifications or a step that waits on the agent's status.
>
> **Follow-up:** *Is pull automatically secure?* — No. If CI can push straight to the deployment branch, or push a mutable tag that is already referenced, a compromised CI still reaches production.

> [!question]- 3. What is an Argo CD Application?
> It is the core custom resource: it binds a **source** (repo, revision, path or Helm chart) to a **destination** (cluster and namespace), plus a sync policy.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: Application
> metadata:
>   name: web-app
>   namespace: argocd
> spec:
>   project: default
>   source:
>     repoURL: https://github.com/myorg/k8s-manifests.git
>     targetRevision: main
>     path: apps/web
>   destination:
>     server: https://kubernetes.default.svc
>     namespace: web
>   syncPolicy:
>     automated:
>       prune: true
>       selfHeal: true
> ```
>
> The application controller renders the source, compares it with live state and reports the result. With `automated` set, it also applies the difference. Without it, someone runs `argocd app sync`.
>
> `prune` and `selfHeal` are both off by default, even when automated sync is on. That surprises people who delete a file from Git and see the resource stay in the cluster.

> [!question]- 4. What is the difference between sync status and health status?
> Sync status answers "does the live state match Git?" Health status answers "is what is running actually working?"
>
> - **Sync:** `Synced`, `OutOfSync`, `Unknown`.
> - **Health:** `Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`.
>
> They are independent. `Synced` plus `Degraded` means the manifests were applied exactly as written and the result is broken: a bad image, a missing config key, crash-looping pods. `OutOfSync` plus `Healthy` means the application works but differs from Git, for example after a manual hotfix or a new commit not yet applied.
>
> Health is computed per resource type. A Deployment is healthy when the rollout has completed and replicas are available; it becomes `Degraded` when it exceeds `progressDeadlineSeconds`. CRDs need a built-in or custom Lua health check, otherwise they do not contribute meaningful health.
>
> **Follow-up:** *Should a pipeline treat `Synced` as a successful deploy?* — No. Wait for both, for example `argocd app wait web-app --sync --health`.

> [!question]- 5. What does `selfHeal: true` do?
> It makes Argo CD revert live changes that diverge from Git, instead of only reporting them.
>
> Without it, a manual `kubectl edit` shows as `OutOfSync` and stays until someone syncs or a new commit triggers automated sync. With it, the controller, which watches the managed resources, triggers a sync within seconds.
>
> This is what makes Git the continuously true source of state rather than a historical record.
>
> Gotchas:
>
> - It fights anything else that legitimately writes the same field: an HPA, an operator, a mutating webhook.
> - It also reverts your emergency hotfix during an incident. The runbook should say how to pause: disable automated sync on that Application, fix, commit the fix, re-enable.
> - If the Application is itself managed by a parent app or ApplicationSet, the parent may turn auto-sync back on. Make the change in Git or suspend at the right level.
>
> **Follow-up:** *Does selfHeal require automated sync?* — Yes, it is a setting under `syncPolicy.automated`.

> [!question]- 6. What is the difference between Helm and Kustomize?
> Helm **templates**: variables, conditionals and loops produce YAML. Kustomize **patches**: you overlay structural changes onto plain, valid YAML.
>
> | | Helm | Kustomize |
> |---|---|---|
> | Base files | Templates, not valid YAML alone | Valid YAML |
> | Packaging | Versioned charts, repositories, OCI | No real distribution model |
> | Logic | Conditionals, loops, functions | Patches, generators, transformers |
> | In kubectl | No | `kubectl apply -k` |
> | Release tracking | Yes, with rollback | None |
>
> Use Helm when you distribute something that others configure, especially third-party software. Use Kustomize for your own services where environments differ in a few fields and you want readable diffs.
>
> Helm gets hard to read when a chart tries to expose every field as a value. Kustomize gets hard when you have many patches stacked and cannot tell what the final object is without building it.
>
> ```bash
> helm template web ./mychart -f values-prod.yaml
> kustomize build overlays/prod/
> ```

> [!question]- 7. Why can you not commit plain Kubernetes Secrets to Git, and what are the options?
> Base64 is encoding, not encryption, and Git keeps history: a secret deleted later is still recoverable. A leaked secret must be rotated, not just removed.
>
> Three common approaches:
>
> | Approach | What is in Git | Who decrypts or fetches |
> |---|---|---|
> | Sealed Secrets | Ciphertext for one cluster's public key | In-cluster controller |
> | SOPS | Encrypted values, keys from KMS, age or PGP | Flux natively, Argo CD via a plugin |
> | External Secrets Operator | A reference to a path in a secret manager | Operator creates the Secret |
>
> External Secrets is usually the best fit when you already run a secret manager: rotation happens in one place and nothing sensitive is in Git. SOPS and Sealed Secrets keep everything in Git, which helps in isolated environments but makes rotation a commit and key management your job.
>
> In all three cases a normal Kubernetes Secret ends up in the cluster, so you still need RBAC and encryption at rest for etcd.
>
> **Follow-up:** *A secret was committed by mistake. What first?* — Rotate it. History rewriting comes second.

> [!question]- 8. How do you roll back in GitOps?
> The preferred way is `git revert` of the bad commit and let the agent reconcile. Git stays the source of truth and the rollback is reviewed and audited.
>
> Argo CD also has:
>
> ```bash
> argocd app history web-app
> argocd app rollback web-app <history-id>
> ```
>
> Two caveats. Rollback is **rejected while automated sync is enabled**, so you must disable it first. And it only changes the cluster: Git still contains the bad version, so the app shows `OutOfSync` and re-enabling auto-sync redeploys the problem.
>
> With Flux you revert in Git, or temporarily `flux suspend` the Kustomization and intervene, then resume.
>
> Neither approach undoes side effects: database migrations, messages already published, data already written. Those need forward fixes or separate remediation. That is why schema changes should be backward compatible with the previous application version.
>
> **Follow-up:** *When is the UI/CLI rollback justified?* — When Git is unavailable or a revert is blocked and you need to restore service now, followed immediately by a Git fix.

## Core

> [!question]- 9. Why is the pull model considered more secure? Where does that argument stop?
> Because no external system needs standing, powerful credentials to the cluster. CI systems run third-party actions and plugins, have wide network access and are a common supply-chain target. In push, compromising CI often means compromising every cluster it deploys to.
>
> In pull, CI can at most change what it can write: Git and the registry. With branch protection and required review, a malicious change still has to pass a human.
>
> Where it stops:
>
> - A bot with direct write to the deployment branch bypasses review.
> - A compromised CI can publish a malicious image; if image automation or a mutable tag picks it up, it ships. Use digests, signing and admission verification.
> - The agent itself is highly privileged. Argo CD's default install can do almost anything in the cluster, so its UI, API, repo credentials and RBAC are now the target.
> - A central Argo CD holds credentials for all clusters, which recreates the concentration you removed from CI.
> - Whoever can merge to the GitOps repo effectively has deploy rights. Git permissions are cluster permissions.
>
> **Follow-up:** *How do you limit the agent?* — AppProjects or Flux service account impersonation, scoped RBAC, SSO, and no default `admin` account for daily use.

> [!question]- 10. Describe Flux's architecture.
> Flux v2 is a set of small controllers, the GitOps Toolkit, each with its own CRDs:
>
> - **source-controller:** `GitRepository`, `OCIRepository`, `HelmRepository`, `Bucket`; fetches and produces artifacts.
> - **kustomize-controller:** `Kustomization`; builds and applies.
> - **helm-controller:** `HelmRelease`; performs real Helm installs and upgrades.
> - **notification-controller:** alerts and incoming webhooks (`Receiver`).
> - **image controllers:** optional, scan registries and commit tag updates.
>
> ```yaml
> apiVersion: source.toolkit.fluxcd.io/v1
> kind: GitRepository
> metadata:
>   name: web-app-source
> spec:
>   interval: 1m
>   url: https://github.com/myorg/k8s-manifests.git
>   ref:
>     branch: main
> ---
> apiVersion: kustomize.toolkit.fluxcd.io/v1
> kind: Kustomization
> metadata:
>   name: web-app
> spec:
>   interval: 5m
>   sourceRef:
>     kind: GitRepository
>     name: web-app-source
>   path: ./apps/web
>   prune: true
> ```
>
> "Where it comes from" is separate from "what to do with it", so many Kustomizations can share one source. Flux's `Kustomization` is not the same thing as a `kustomization.yaml` file.

> [!question]- 11. Argo CD or Flux: how do you choose?
> Both solve the same problem well. The difference is architectural.
>
> | | Argo CD | Flux |
> |---|---|---|
> | Model | `Application` bundles source, destination and policy | Composable source and apply CRDs |
> | UI | Rich built-in UI | CLI and CRD first; UIs are add-ons |
> | Multi-cluster | Commonly a central instance | Commonly an agent per cluster |
> | Tenancy | `AppProject` plus Argo RBAC | Kubernetes RBAC and service account impersonation |
> | Helm | Renders with `helm template` | Real Helm releases |
> | Progressive delivery | Argo Rollouts | Flagger |
>
> I would pick Argo CD when application teams need self-service visibility: resource trees, diffs, sync buttons. I would pick Flux when the platform team wants small building blocks, per-cluster autonomy and native Kubernetes permissions.
>
> The Helm difference is practical: with Argo CD, `helm list` shows nothing for apps it deploys, and `helm rollback` is not an option. With Flux's HelmRelease, release history exists.
>
> **Follow-up:** *Can you run both?* — Yes, for example Flux for cluster add-ons and Argo CD for applications, but they must never own the same objects.

> [!question]- 12. How quickly does a Git change reach the cluster?
> It depends on detection: polling interval or webhook.
>
> Argo CD polls Git by default roughly every three minutes (120 s plus jitter in current versions; the value is `timeout.reconciliation` in `argocd-cm`). Flux uses `spec.interval` on each source and Kustomization.
>
> For fast feedback, configure webhooks: the Git server calls Argo CD's `/api/webhook`, or a Flux `Receiver`, on push. Keep polling as a fallback, since webhooks get lost.
>
> To force it manually:
>
> ```bash
> argocd app get web-app --refresh
> flux reconcile kustomization web-app --with-source
> ```
>
> Shortening the interval across hundreds of apps is the wrong fix: it loads the Git server, the repo-server and the API server, and can trigger rate limits.
>
> **Follow-up:** *Change merged, still not deployed after ten minutes?* — Check which revision the tool last fetched. If it is old, the problem is fetching: credentials, rate limit, webhook. If it is new, the problem is rendering or sync: look at conditions and events.

> [!question]- 13. What is pruning, and why is it dangerous?
> Pruning deletes live resources that are no longer in the desired state. `prune: true` in Argo CD's automated policy or in a Flux Kustomization.
>
> Without pruning, removed manifests leave orphans that keep running, cost money and may still receive traffic. With pruning, a mistake in Git becomes a real deletion: a removed file, a wrong `path`, a broken `resources:` list, a generator that returns less than expected. The agent is doing exactly what it was told.
>
> Protections:
>
> - Require review and show a rendered diff on every PR.
> - Protect critical objects: `argocd.argoproj.io/sync-options: Prune=false` or `Delete=false`; in Flux, the annotation `kustomize.toolkit.fluxcd.io/prune: disabled`.
> - Argo CD refuses by default to auto-sync an app to zero resources (`allowEmpty: false`), which catches the worst case but not a partial deletion.
> - `PrunePropagationPolicy` and `PruneLast=true` to control order.
> - Keep stateful things (PVCs, databases, namespaces, CRDs) in separate apps with pruning disabled.
>
> Deleting a CRD deletes all its custom resources; deleting a Namespace deletes everything in it.

> [!question]- 14. What is the app-of-apps pattern?
> A root `Application` whose source directory contains other `Application` manifests. Syncing the root creates the children, and each child syncs its own workload.
>
> ```text
> gitops-repo/
> ├── root-app.yaml
> ├── apps/                 # child Application manifests
> │   ├── web.yaml
> │   └── payments.yaml
> └── manifests/            # what the children deploy
>     ├── web/{base,overlays}
>     └── payments/{base,overlays}
> ```
>
> Onboarding an application becomes one new file in `apps/`. It also bootstraps a fresh cluster: apply the root app and everything follows. Flux does the same with a Kustomization that applies other Kustomizations.
>
> Cautions:
>
> - Whoever can write to `apps/` can create Applications, including ones in the `default` project with any destination. Restrict that directory.
> - With `prune` on the root and a cascading finalizer on the children, deleting a child file removes its workloads too.
> - It is static: each app and cluster needs its own file. At fleet scale use ApplicationSet.
>
> **Follow-up:** *How do you order the children?* — Sync waves on the child Applications, which needs an Application health check configured, since Argo CD removed the built-in one.

> [!question]- 15. How do you isolate tenants in a shared GitOps setup?
> In Argo CD, with `AppProject`. It restricts which source repos, which destination clusters and namespaces, and which resource kinds the project's Applications may use.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: AppProject
> metadata:
>   name: team-payments
>   namespace: argocd
> spec:
>   sourceRepos:
>     - https://github.com/myorg/payments-deploy.git
>   destinations:
>     - server: https://kubernetes.default.svc
>       namespace: payments-*
>   clusterResourceWhitelist: []
> ```
>
> Pair it with Argo CD RBAC mapped to SSO groups. The `default` project allows everything, so lock it down. Never let tenants create Applications in the `argocd` namespace with a project of their choice.
>
> In Flux, use Kubernetes RBAC: each tenant's Kustomization or HelmRelease sets `serviceAccountName`, so the controller impersonates it. Also disable cross-namespace source references and set a default service account; otherwise the controllers apply with their own cluster-admin rights.
>
> **Follow-up:** *Why block cluster-scoped resources?* — A ClusterRoleBinding or webhook from one tenant escalates privileges over everyone.

> [!question]- 16. Monorepo, repo per app, or repo per environment?
> It decides blast radius, access control and how promotion works, so I choose based on ownership.
>
> | | Monorepo | Per app | Per environment |
> |---|---|---|---|
> | Blast radius | A shared base can break everything | One app, all environments | All apps, one environment |
> | Consistency | Easy | Hard | Easy within an environment |
> | Access control | Path rules, CODEOWNERS | Repo permissions per team | Repo permissions per environment |
> | Promotion | PR between directories | PR in the app repo | PR across repos |
>
> A monorepo suits a central platform team. Per-app repos suit teams that own their deploy configuration. A separate production repo is useful when access to prod manifests must be restricted.
>
> Two rules apply to all of them. Keep deployment config separate from application source, so a tag bump does not retrigger the build and permissions can differ. And use directories for environments, not long-lived branches: environment branches drift, and merging between them drags unrelated changes.
>
> **Follow-up:** *Monorepo scaling issue?* — The repo-server re-renders many apps on each commit; use the `manifest-generate-paths` annotation.

> [!question]- 17. How do you promote a release from staging to production in GitOps?
> Build once, then move a **reference** to the same artifact through environments with Git changes.
>
> ```yaml
> # overlays/staging/kustomization.yaml
> images:
>   - name: payments-service
>     newTag: v2.4.1
> # overlays/prod/kustomization.yaml
> images:
>   - name: payments-service
>     newTag: v2.3.9   # promotion PR changes this to v2.4.1
> ```
>
> Nothing is rebuilt. The PR is the change record: what moved, where, who approved. The agent deploys after merge.
>
> Make the promotion gated, not mechanical. A bot that opens or merges the PR should first check that staging is running that exact version and is healthy: tests passed, error rate and latency acceptable. Otherwise a version that failed staging can still be promoted.
>
> Prefer digests (`digest: sha256:...`) over tags so the artifact cannot change underneath you.
>
> Watch for config promotion too: it is not only the image tag. A new env var or resource change has to travel with the version, so keep shared changes in the base carefully, since a base change hits all environments at once.

> [!question]- 18. What is inside a Helm chart and how do values get resolved?
> A chart is `Chart.yaml` (name, version, dependencies), `values.yaml` (defaults), `templates/`, optionally `charts/` for dependencies, `crds/`, and `values.schema.json`.
>
> Value precedence, lowest to highest:
>
> 1. Chart's `values.yaml`.
> 2. Parent chart values that override a subchart.
> 3. `-f` files, in order; later wins.
> 4. `--set`, `--set-string`, `--set-file`.
>
> Maps are deep-merged; **lists are replaced entirely**. That catches people who override one element of an `env` list and lose the rest.
>
> ```bash
> helm template web ./mychart -f values-prod.yaml --set image.tag=v2.0.0 --debug
> helm get values web --all      # computed values of a live release
> helm diff upgrade web ./mychart -f values-prod.yaml   # plugin
> ```
>
> `--set` is convenient but leaves no record in Git, so in GitOps put values in files.
>
> **Follow-up:** *Chart version vs appVersion?* — `version` is the chart package's own version; `appVersion` is informational, the version of the application it ships.

> [!question]- 19. How does Helm track releases, and what goes wrong if that state is lost?
> Each revision is stored as a Secret in the release namespace (`sh.helm.release.v1.<name>.v<N>`), holding the chart, values and rendered manifest. `helm history` and `helm rollback` read it.
>
> ```bash
> helm history web -n web
> helm rollback web 3 -n web
> kubectl get secrets -n web -l owner=helm
> ```
>
> If a restore brings back the workloads but not these Secrets, Helm believes there is no release. `helm upgrade` fails with "has no deployed releases", and `helm install` fails because the objects already exist.
>
> Fix options: restore the release Secrets from backup, or let Helm adopt the objects. Adoption needs the label `app.kubernetes.io/managed-by=Helm` and annotations `meta.helm.sh/release-name` and `meta.helm.sh/release-namespace`; newer Helm versions also offer `--take-ownership`.
>
> Another common state problem is a release stuck in `pending-upgrade` after a killed CI job. Roll back to the last deployed revision.
>
> **Follow-up:** *Does this apply under Argo CD?* — No. Argo CD only renders charts, so there are no release Secrets.

> [!question]- 20. How does Kustomize work with bases and overlays?
> The base holds complete, valid manifests. Each overlay references the base and declares only the differences.
>
> ```yaml
> # overlays/prod/kustomization.yaml
> resources:
>   - ../../base
> patches:
>   - path: patch-replicas.yaml
>     target:
>       kind: Deployment
>       name: web
> images:
>   - name: myapp
>     newTag: v2.0.0
> configMapGenerator:
>   - name: web-config
>     literals:
>       - LOG_LEVEL=warn
> ```
>
> Patches can be strategic merge or JSON 6902. Built-in transformers set namespace, labels, images and replicas.
>
> The most useful feature in GitOps is `configMapGenerator`: it appends a content hash to the name and rewrites references, so a config change rolls the Deployment automatically. Without it, pods keep the old config until restarted.
>
> Gotcha: `commonLabels` also modifies selectors, which are immutable on Deployments, so adding it to an existing app fails. Use `labels` with `includeSelectors: false`.
>
> **Follow-up:** *Old hashed ConfigMaps?* — Pruning removes them.

> [!question]- 21. Can you combine Helm and Kustomize?
> Yes. The usual pattern is Helm for the upstream or platform chart, and Kustomize to patch what the chart does not expose as a value.
>
> Ways to do it:
>
> - `helm template ... > base.yaml` committed to Git, then overlays on it. The rendered output is reviewable, but you must re-render on upgrades.
> - Kustomize's `helmCharts` field, which needs `--enable-helm` (in Argo CD, `kustomize.buildOptions`).
> - Flux `HelmRelease` with `postRenderers`, which patches during the real Helm operation.
>
> It solves the problem of a third-party chart lacking a knob, without forking the chart.
>
> The cost is two layers to reason about, and patches that silently stop matching or break after a chart upgrade renames objects. Render in CI and diff the final output, not just the values.
>
> I would not use it by default: if I own the chart, I add the value instead. A related GitOps option is the "rendered manifests" pattern: CI renders everything and commits plain YAML, so the PR shows exactly what will be applied.

> [!question]- 22. Compare Sealed Secrets, SOPS and External Secrets Operator.
> **Sealed Secrets:** `kubeseal` encrypts with the cluster controller's public key. Only that controller can decrypt. By default the ciphertext is also bound to name and namespace. Simple, but per cluster, and the private keys must be backed up.
>
> **SOPS:** encrypts values inside YAML, leaving keys readable, so diffs make sense. Keys come from cloud KMS, age or PGP, and one file can have several recipients. Flux decrypts natively; Argo CD needs a plugin, and rendered secrets then pass through its cache.
>
> **External Secrets Operator:** Git holds only a pointer.
>
> ```yaml
> apiVersion: external-secrets.io/v1
> kind: ExternalSecret
> metadata:
>   name: db-credentials
> spec:
>   refreshInterval: 1h
>   secretStoreRef:
>     name: aws-secrets-manager
>     kind: ClusterSecretStore
>   target:
>     name: db-credentials
>   data:
>     - secretKey: password
>       remoteRef:
>         key: prod/db/password
> ```
>
> It gives central rotation and audit, but adds a runtime dependency on the secret store. Scope the operator's cloud identity, because a `ClusterSecretStore` usable from any namespace lets one team read another's secrets.
>
> **Follow-up:** *Does rotation restart pods?* — No. Env vars need a restart; mounted files update eventually.

> [!question]- 23. How does progressive delivery fit into GitOps?
> The canary strategy is declared in Git; an in-cluster controller executes it. Argo Rollouts replaces the Deployment with a `Rollout`; Flagger wraps an existing Deployment with a `Canary` resource.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: Rollout
> metadata:
>   name: web
> spec:
>   strategy:
>     canary:
>       steps:
>         - setWeight: 20
>         - pause: {}          # waits for manual promotion
> ```
>
> (Selector and pod template omitted.)
>
> Git says *what the process should be*; the controller decides *whether it is going well* from live metrics. CI does not have to sit and poll.
>
> Points to know:
>
> - Without a traffic router, weights are approximated by replica ratios. Precise percentages need a mesh or supported ingress.
> - An aborted rollout does not change Git. Git still declares the bad version, so you must revert it.
> - A controller like Flagger changes traffic objects at runtime; make sure the GitOps agent does not revert those changes.
>
> ```bash
> kubectl argo rollouts get rollout web
> kubectl argo rollouts promote web
> ```

> [!question]- 24. What is Argo CD's three-way diff, and what is server-side diff?
> A plain two-way comparison would flag every field the cluster adds: status, defaults, injected values. The default diff therefore uses three inputs: desired state from Git, live state, and the last-applied configuration recorded in the `kubectl.kubernetes.io/last-applied-configuration` annotation.
>
> - A field declared in Git or previously applied that now differs is drift.
> - A field never declared is left alone.
> - A field removed from Git but still live is detected, because last-applied remembers it.
>
> **Server-side diff** (opt-in, `argocd.argoproj.io/compare-options: ServerSideDiff=true`) runs a server-side apply dry run, so the API server applies defaulting and admission logic first. It removes many false diffs, especially with CRDs and mutating webhooks. It pairs naturally with `ServerSideApply=true`, which also solves "annotation too long" on large CRDs.
>
> The important consequence: three-way diff does **not** solve the HPA conflict if Git declares `replicas`, because that field is then owned by Git. The cleanest fix is to leave it out of the manifest.

> [!question]- 25. What is Crossplane and how is it different from Terraform?
> Crossplane represents cloud resources as Kubernetes custom resources, and provider controllers continuously reconcile them against the cloud API.
>
> ```yaml
> apiVersion: rds.aws.upbound.io/v1beta1
> kind: Instance
> metadata:
>   name: payments-db
> spec:
>   forProvider:
>     region: us-east-1
>     engine: postgres
>     instanceClass: db.r6g.large
>     allocatedStorage: 100
> ```
>
> (Trimmed: credentials and other required settings are omitted.)
>
> | | Terraform | Crossplane |
> |---|---|---|
> | Execution | Episodic `plan`/`apply` | Always-on control loop |
> | State | State file | Objects in etcd, mapped to external resources |
> | Drift | Found at the next plan | Corrected on the next reconcile |
> | Preview | Strong `plan` | Weak; a Git diff does not show the cloud effect |
>
> Because they are ordinary objects, Argo CD and Flux manage them with no special integration.
>
> Trade-offs: you now run a critical control plane, losing etcd matters, provider coverage and behavior vary, and correction is not instant: the poll interval is often minutes. Only fields you manage are enforced.

## Deep

> [!question]- 26. How does Argo CD order resources within a sync?
> By **phase**, then **sync wave**, then **kind**, then name.
>
> Phases are `PreSync`, `Sync`, `PostSync`, plus `SyncFail`. Within a phase, waves run in ascending order (default 0, negative first). Within a wave, a built-in kind order applies, so namespaces and similar prerequisites go first.
>
> ```yaml
> metadata:
>   annotations:
>     argocd.argoproj.io/sync-wave: "-1"
> ```
>
> Argo CD applies a wave and waits until its resources are healthy before starting the next. So one object that never becomes healthy blocks everything after it.
>
> Typical uses: CRDs before custom resources, operator before its instances, config before consumers.
>
> Gotchas:
>
> - Waves only order one Application's sync. They do not coordinate across unrelated Applications.
> - A custom resource whose CRD is in the same app may fail the dry run; `SkipDryRunOnMissingResource=true` helps.
> - A CRD without a health check counts as done once applied, so "wait" may not mean "ready".
>
> Flux expresses order with `dependsOn` between Kustomizations or HelmReleases, plus `wait` or `healthChecks`.

> [!question]- 27. How do resource hooks work? How would you run a database migration?
> Hooks are manifests annotated to run at a sync phase. A migration is a `PreSync` Job:
>
> ```yaml
> apiVersion: batch/v1
> kind: Job
> metadata:
>   name: db-migrate
>   annotations:
>     argocd.argoproj.io/hook: PreSync
>     argocd.argoproj.io/hook-delete-policy: BeforeHookCreation
> spec:
>   backoffLimit: 0
>   template:
>     spec:
>       restartPolicy: Never
>       containers:
>         - name: migrate
>           image: myapp:v2.4.1
> ```
>
> If it fails, the sync fails and the new Deployment is not applied.
>
> Delete policies: `BeforeHookCreation` (default) removes the previous one before creating the next and keeps the last run's logs; `HookSucceeded` cleans up on success; `HookFailed` on failure.
>
> Design points:
>
> - Hooks run on every sync, including self-heal syncs, so migrations must be idempotent.
> - PreSync runs before resources in the Sync phase, so a ConfigMap or Secret the Job needs may not exist yet on first install.
> - Migrations must be backward compatible (expand, then contract), because old pods run against the new schema and rollback does not revert it.
> - Selective sync does not run hooks.
>
> **Follow-up:** *Delete hooks?* — `PostDelete`, and `PreDelete` in recent versions, run when the Application is deleted, not when one resource is pruned.

> [!question]- 28. Argo CD and an HPA keep fighting over replicas. How do you solve it?
> Git declares `replicas: 3`, the HPA scales to 7, Argo CD sees drift and, with self-heal, scales back to 3, repeatedly.
>
> **Best fix:** remove `spec.replicas` from the manifest, so Argo CD has no opinion. When removing it from an existing app, take care: a client-side apply that drops a previously applied field can reset replicas to the default of 1 once. Remove it from the last-applied annotation first or use server-side apply carefully.
>
> **Alternative:** tell Argo CD to ignore it.
>
> ```yaml
> spec:
>   ignoreDifferences:
>     - group: apps
>       kind: Deployment
>       jsonPointers:
>         - /spec/replicas
>   syncPolicy:
>     syncOptions:
>       - RespectIgnoreDifferences=true
> ```
>
> The sync option matters. `ignoreDifferences` alone only affects the diff: a sync triggered by another change still applies `replicas: 3`. `RespectIgnoreDifferences` keeps the live value during sync, for resources that already exist.
>
> For fields written by controllers generally, `managedFieldsManagers` lets you ignore anything owned by a named field manager.
>
> **Follow-up:** *Same issue in Flux?* — Omit the field; server-side apply then leaves it to the HPA.

> [!question]- 29. What causes a perpetual OutOfSync or a sync loop?
> Something makes desired and live differ again right after every apply.
>
> Common causes:
>
> - **Non-deterministic rendering:** `randAlphaNum`, `now`, or a chart generating a password or certificate on each render. `lookup` returns empty under `helm template`, so "generate only if missing" logic regenerates every time.
> - **Mutating webhooks or operators** injecting sidecars, defaults or labels.
> - **API normalization:** `cpu: 1000m` stored as `1`, empty lists dropped, unknown fields pruned from a CRD.
> - **Two owners:** two Applications declaring the same object.
> - **HPA or another controller** writing a declared field.
>
> Diagnose:
>
> ```bash
> argocd app diff web-app
> argocd app manifests web-app > a.yaml       # render twice with hard refresh and compare
> kubectl get deploy web -o yaml --show-managed-fields
> ```
>
> `managedFields` shows who last wrote each field.
>
> Fix at the source: make rendering deterministic, write values in canonical form, try server-side diff, and only then `ignoreDifferences`, scoped as narrowly as possible. Broad ignores hide real drift.

> [!question]- 30. What does the repo-server do, and why can its output differ from your local render?
> The repo-server clones the source and renders it: plain YAML, `helm template`, `kustomize build` or a plugin. The application controller then diffs the result. It caches rendered manifests, keyed mainly by revision and parameters.
>
> Differences from your laptop:
>
> - Another Helm or Kustomize version.
> - Different `Capabilities`: Kubernetes version and API versions passed to the render.
> - Values files, parameters or release name set on the Application.
> - Missing plugins or environment variables.
> - `lookup` has no cluster access in template mode.
>
> ```bash
> argocd app manifests web-app            # what Argo CD actually rendered
> argocd app get web-app --hard-refresh   # bypass the manifest cache
> ```
>
> A new commit normally gets a new cache key. Staleness appears when the input changes but the Git SHA does not: a chart republished under the same version, a remote Kustomize base on a moving branch. Pin dependencies.
>
> **Follow-up:** *Repo-server is slow with a large monorepo?* — Add replicas, use `manifest-generate-paths`, and watch memory and render timeouts.

> [!question]- 31. In a Helm template, why does `.Release.Name` fail inside `range`?
> Because `range` and `with` rebind the dot to the current item. `.Release` then looks for a field on that item. Use `$`, which always refers to the root context.
>
> ```yaml
> {{- range .Values.items }}
> - name: {{ .name }}-{{ $.Release.Name }}
> {{- end }}
> ```
>
> The typical error is `nil pointer evaluating interface {}.Name`, or "can't evaluate field Release in type ...".
>
> The same scoping affects named templates: `include "x" .` passes the current scope, so inside a loop you pass `$`, or build a dict:
>
> ```yaml
> {{- include "mychart.item" (dict "root" $ "item" .) | nindent 2 }}
> ```
>
> Pipelines read left to right, each output becoming the last argument of the next function:
>
> ```yaml
> name: {{ .Values.name | lower | quote }}
> ```
>
> Related gotchas: `default` treats `false` and `0` as empty, so `.Values.enabled | default true` can never be false. And quote values like `"true"` or `"0123"` that YAML would otherwise retype.

> [!question]- 32. Explain whitespace control, `include` vs `template`, and `nindent`.
> Template tags leave surrounding whitespace in the output, and YAML is indentation-sensitive. `{{-` trims whitespace before the tag, including the newline; `-}}` trims after it. Over-trimming glues lines together.
>
> Named templates live in `_helpers.tpl`:
>
> ```yaml
> {{- define "mychart.labels" -}}
> app.kubernetes.io/name: {{ .Chart.Name }}
> app.kubernetes.io/instance: {{ .Release.Name }}
> {{- end -}}
> ```
>
> ```yaml
> metadata:
>   labels:
>     {{- include "mychart.labels" . | nindent 4 }}
> ```
>
> `template` is a Go action: its output cannot be piped. `include` is a Helm function that returns a string, so you can indent or transform it. That is why `include` is preferred.
>
> `indent N` pads every line; `nindent N` adds a newline first, then pads. Under a key like `labels:` you want `nindent`, combined with `{{-`.
>
> Template names are global across a chart and its subcharts, so prefix them with the chart name to avoid silent overrides.
>
> **Follow-up:** *Debugging invalid YAML?* — `helm template --debug` prints the broken output with line numbers.

> [!question]- 33. How do subcharts and global values work?
> Dependencies are declared in `Chart.yaml`, fetched with `helm dependency update` and pinned in `Chart.lock`.
>
> ```yaml
> # Chart.yaml
> dependencies:
>   - name: postgresql
>     version: "12.x.x"
>     repository: https://charts.bitnami.com/bitnami
>     condition: postgresql.enabled
> ```
>
> ```yaml
> # parent values.yaml
> global:
>   imageRegistry: myregistry.example.com
> postgresql:
>   enabled: true
>   auth:
>     database: myapp
> ```
>
> Keys under `postgresql:` become the subchart's root `.Values`, so it sees `.Values.auth.database`. A subchart cannot read the parent's values. `global:` is the exception: every chart in the tree sees `.Values.global.*`, but only if the chart's templates actually use it.
>
> Gotchas:
>
> - A misspelled subchart key is silently ignored. A `values.schema.json` helps.
> - A version range like `12.x.x` plus no committed lock gives non-reproducible builds.
> - An alias changes the key you must use.
> - Bundling a database as a subchart ties its lifecycle to the application release, usually undesirable in production.

> [!question]- 34. How do Helm hooks and CRDs behave?
> Hooks are resources annotated to run at lifecycle points: `pre-install`, `post-install`, `pre-upgrade`, `post-upgrade`, `pre-rollback`, `post-rollback`, `pre-delete`, `post-delete`, `test`.
>
> ```yaml
> annotations:
>   "helm.sh/hook": pre-upgrade
>   "helm.sh/hook-weight": "-5"
>   "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
> ```
>
> Lower weights run first. Helm waits for hook Jobs to complete. Hook resources are not managed as part of the release, so `helm uninstall` does not necessarily remove them. The default delete policy is `before-hook-creation`, so a same-named hook is replaced on the next run, but the last one stays behind unless you add `hook-succeeded`.
>
> CRDs in the `crds/` directory are installed on first install and **never upgraded or deleted** by Helm. Upgrading an operator chart can therefore leave old CRDs. Apply CRDs separately, or manage them as their own GitOps app.
>
> Argo CD maps many Helm hooks to its own: `pre-install` and `pre-upgrade` become `PreSync`. It cannot tell install from upgrade, and rollback hooks are not supported.

> [!question]- 35. How do you validate Helm and Kustomize changes in CI?
> Render with the real values for every environment, then validate and diff the output.
>
> ```bash
> helm lint ./mychart -f values-prod.yaml
> helm template web ./mychart -f values-prod.yaml | kubeconform -strict -summary
> kustomize build overlays/prod | kubeconform -strict -summary
> ```
>
> Each layer catches different things:
>
> - `helm lint`: chart structure and obvious template errors, only for the values given.
> - Rendering per environment: conditionals that break under one combination.
> - Schema validation: wrong or unknown fields. CRDs need their schemas supplied, or they are skipped or fail.
> - Server-side dry run or `helm template --dry-run=server`: admission and live API versions; needs cluster access.
> - Policy checks (Conftest, Kyverno CLI): organization rules.
> - A rendered diff posted on the PR: the thing reviewers actually need.
>
> Also check for deprecated APIs before cluster upgrades, and unit test complex charts (`helm unittest` plugin).
>
> A lint pass is not evidence that production renders correctly. Keep CI tool versions aligned with the versions the GitOps agent uses.

> [!question]- 36. What is an ApplicationSet?
> A controller that generates many Applications from one template plus a **generator**: list, clusters, Git directories or files, pull requests, SCM provider, and combinators like matrix and merge.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: ApplicationSet
> metadata:
>   name: web-app-fleet
> spec:
>   goTemplate: true
>   generators:
>     - clusters:
>         selector:
>           matchLabels:
>             env: production
>   template:
>     metadata:
>       name: 'web-app-{{.name}}'
>     spec:
>       project: default
>       source:
>         repoURL: https://github.com/myorg/k8s-manifests.git
>         targetRevision: main
>         path: apps/web
>       destination:
>         server: '{{.server}}'
>         namespace: web
> ```
>
> A newly registered cluster with the label gets the app automatically.
>
> The risk is the mirror image: if the cluster stops matching, or a generator returns fewer items, Applications are deleted, and their resources with them. Guard with `preserveResourcesOnDeletion` and the `applicationsSync` policy.
>
> **Follow-up:** *Why is templating `project` from Git input dangerous?* — Whoever edits that input can choose a more privileged project.

> [!question]- 37. Hub-and-spoke or an agent in every cluster?
> | | Hub-and-spoke | Per cluster |
> |---|---|---|
> | Control planes | One | N |
> | Visibility | Single pane | Needs aggregation |
> | Failure blast radius | Whole fleet's reconciliation | One cluster |
> | Credentials | Hub holds access to all clusters | Each agent holds only its own |
> | Network | Hub must reach each API server | Only outbound to Git and registry |
> | Upgrades | One | N, with version skew |
>
> A hub outage does not stop workloads; it stops reconciliation and deployments. The bigger risk is security and bad upgrades: one compromised hub is the whole fleet.
>
> Per-cluster agents suit air-gapped sites, edge locations and strict compliance boundaries. A hub suits a modest number of clusters in one trust domain with teams that want one UI.
>
> Middle grounds: several regional or per-environment hubs, sharding the application controller to scale a large hub, or pull-style agent architectures where the spoke connects outward. In Flux, a hub can target remote clusters with `spec.kubeConfig`, though per-cluster is the common style.
>
> At minimum, keep production and non-production in different control planes.

> [!question]- 38. What does Flux image automation do, and how do its resources chain?
> It scans a registry, chooses a tag by policy and **commits** the change to Git.
>
> ```text
> ImageRepository (scan tags) -> ImagePolicy (select) -> ImageUpdateAutomation (commit) -> Kustomization (deploy)
> ```
>
> ```yaml
> apiVersion: image.toolkit.fluxcd.io/v1
> kind: ImagePolicy
> metadata:
>   name: payments-service
>   namespace: flux-system
> spec:
>   imageRepositoryRef:
>     name: payments-service
>   policy:
>     semver:
>       range: '>=2.3.0 <2.4.0'
> ```
>
> The manifest carries a marker saying which field to rewrite:
>
> ```yaml
> image: registry.example.com/payments-service:2.3.1 # {"$imagepolicy": "flux-system:payments-service"}
> ```
>
> (Older releases use `v1beta1`/`v1beta2` APIs; current ones serve `v1`.)
>
> The controllers are optional. It differs from the rest of GitOps because it adds an autonomous writer to Git. If it pushes to the deployed branch, publishing an image is deploying it, with no review.
>
> **Follow-up:** *Argo CD equivalent?* — Argo CD Image Updater, a separate project.

> [!question]- 39. How do you make image automation safe?
> Limit what can be selected, and add a review point before it reaches the deployed branch.
>
> 1. **Scope the policy.** `>=2.3.0 <2.4.0` allows patch releases only. Never use "latest by name" for production.
> 2. **Push to a side branch** and open a PR:
>
> ```yaml
> git:
>   checkout:
>     ref:
>       branch: main
>   push:
>     branch: flux-image-updates
> ```
>
> Flux does not create the PR; a small CI job does. Merge can be automatic only after checks pass.
>
> 3. **Protect `main`**, so the bot cannot push directly, and restrict its write scope.
> 4. **Secure the registry:** immutable tags, restricted push rights, signatures verified at admission.
> 5. **Environment tiers:** auto-commit to staging; production via promotion PR.
>
> The trap with a pinned range is staleness. Once you move upstream to 2.4 and forget to widen the range, fixes released in 2.4.x, including security fixes, are silently ignored. Treat the range like a dependency pin with an owner, and alert when newer tags exist outside it.
>
> Also note that a semver pre-release or a badly formatted tag may be skipped silently; check the policy's status for the selected tag.

> [!question]- 40. How does canary analysis decide pass or fail?
> The controller runs metric queries at intervals and evaluates conditions. Failed measurements beyond the allowed limit fail the analysis, and the rollout aborts.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: AnalysisTemplate
> metadata:
>   name: error-rate-check
> spec:
>   args:
>     - name: service-name
>   metrics:
>     - name: error-rate
>       interval: 1m
>       count: 5
>       failureLimit: 1
>       successCondition: len(result) > 0 && result[0] <= 0.02
>       provider:
>         prometheus:
>           address: http://prometheus.monitoring:9090
>           query: |
>             sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary",status=~"5.."}[2m]))
>             /
>             sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary"}[2m]))
> ```
>
> `failureLimit` is the number of failures **tolerated**: with 1, the second failed measurement aborts. The default is 0.
>
> Also: the canary label must really exist in your metrics; empty results and `NaN` (zero traffic) need deliberate handling; `inconclusiveLimit` covers ambiguous results. Check latency and business signals too, and compare against the stable version, not only a fixed threshold.

> [!question]- 41. Why is canary analysis unreliable on low-traffic services, and what do you do?
> Because reliability depends on the **number of requests sampled**, not the traffic percentage.
>
> Take 200 requests per minute and a 5% canary: 10 per minute, about 20 in a two-minute window. With a true error rate of 1% and a 2% threshold, a single error gives 5% and fails the check. The chance of at least one error is about 18% per measurement. The reverse also happens: a broken version can look clean by luck.
>
> Options:
>
> - Longer query windows: more samples, slower detection.
> - Higher canary weight: more samples, more users exposed.
> - Require a minimum request count before judging, encoded in the query or the condition; otherwise return inconclusive.
> - Tolerate some failed measurements (`failureLimit`, `consecutiveErrorLimit` is for provider errors, not bad results).
> - Add synthetic traffic or smoke tests.
> - If there is too little traffic, do not pretend: use blue-green with tests and manual promotion.
>
> Detection time is roughly the number of measurements needed times the interval, plus metric lag. Copying one AnalysisTemplate between services with very different traffic is a classic mistake.
>
> **Follow-up:** *Why compare to a baseline?* — It cancels background noise that affects both versions.

> [!question]- 42. What are Crossplane compositions, and what changes with pruning infrastructure?
> A platform team defines its own API with a `CompositeResourceDefinition`, and a `Composition` expands each instance into real resources: database, security group, encryption, backups, tags. Application teams write a few lines:
>
> ```yaml
> apiVersion: platform.example.com/v1alpha1
> kind: Database
> metadata:
>   name: payments-db
>   namespace: payments
> spec:
>   parameters:
>     storageGB: 100
>     tier: large
> ```
>
> It is like a Terraform module, but a live API with RBAC and discovery.
>
> Version matters: in Crossplane v1 this object is a *claim*; v2 makes composite resources namespaced and drops claims for them. Compositions now use function pipelines; the older inline patch-and-transform mode was removed in v2.
>
> Pruning is higher stakes: removing this file can delete the real database. Protect it:
>
> - On managed resources, `deletionPolicy: Orphan` (v1), or `managementPolicies` without `Delete`.
> - `Prune=false` on the object in Argo CD.
> - Cloud-side deletion protection and tested backups.
>
> **Follow-up:** *Is backup retention in the claim enough?* — No. Deletion protection and independent snapshots matter.

## Scenario

> [!question]- 43. An application is Synced but Degraded after a release. What do you do?
> Synced means Git was applied correctly, so I debug the workload, not the GitOps sync.
>
> 1. Find the failing resource:
>
> ```bash
> argocd app get web-app
> ```
>
> 2. Inspect it:
>
> ```bash
> kubectl -n web rollout status deploy/web
> kubectl -n web get pods
> kubectl -n web describe pod <pod>
> kubectl -n web logs <pod> --previous
> ```
>
> 3. Read the signal:
>    - `ImagePullBackOff`: wrong tag, registry auth.
>    - `CrashLoopBackOff`: application error, missing config or secret key.
>    - `CreateContainerConfigError`: referenced ConfigMap or Secret absent.
>    - `Pending`: resources, affinity, PVC.
>    - Running but not ready: readiness probe or dependency.
>
> 4. Mitigate: check whether old pods still serve traffic, which a rolling update usually guarantees. Then `git revert` the release commit.
> 5. Prevent: rendered diff on PRs, startup config validation, progressive rollout with analysis, alerts on Degraded.
>
> Do not fix it with `kubectl edit`: self-heal reverts it, or it leaves Git wrong.

> [!question]- 44. A sync has been stuck in Progressing for 30 minutes. How do you diagnose it?
> The aggregate status does not say which object is blocking, so I look per resource.
>
> ```bash
> argocd app get web-app                 # operation message, per-resource sync and health, hooks
> argocd app resources web-app           # resource inventory
> kubectl get events -n web --sort-by=.lastTimestamp
> ```
>
> The operation message often names what it is waiting for.
>
> Usual causes:
>
> - **Unhealthy resource:** crash-looping Deployment, `Pending` pod, unbound PVC, Ingress or LoadBalancer that never gets an address.
> - **Blocked wave:** an earlier wave never becomes healthy, so later objects are not created. The catch is a dependency cycle: wave 0 needs something in wave 1.
> - **Hook:** a PreSync Job hanging, or a hook stuck on a finalizer.
> - **Custom health check** that never returns healthy.
> - **Admission webhook** unavailable.
>
> Then `argocd app terminate-op web-app`, fix the cause in Git, and sync again. Without terminating, the running operation keeps using the old revision.
>
> Prevention: `activeDeadlineSeconds` on hook Jobs, sensible progress deadlines, and alerts on long-running sync operations.

> [!question]- 45. Someone removed a directory from Git and production resources were deleted. What now?
> First stop further damage, then restore, then find why it was possible.
>
> 1. **Freeze:** disable automated sync or `flux suspend` the affected objects, including parents that would re-enable it.
> 2. **Scope:** what was deleted? Check the merged diff, events and controller logs. Separate stateless from stateful.
> 3. **Restore stateless:** `git revert`, then sync. Order matters for namespaces and CRDs.
> 4. **Restore data:** PVCs, databases and custom resources removed by CRD deletion do not come back from Git. Check volume reclaim policy, snapshots, Velero and database backups. Secrets generated in the cluster may need recreation.
> 5. **Check stuck objects:** finalizers may leave things in `Terminating`.
>
> Prevention:
>
> - `Prune=false` / `Delete=false` on namespaces, CRDs, PVCs; stateful resources in separate apps.
> - `preserveResourcesOnDeletion` on ApplicationSets.
> - CODEOWNERS and required review for those paths.
> - CI that renders before and after and fails or flags on removed objects.
> - Retain reclaim policy and tested restores.
>
> The agent behaved correctly. The gap was that a destructive diff could merge without anyone seeing it as destructive.

> [!question]- 46. Staging suddenly runs the production image and config, and no one changed staging. How do you find out why?
> Something else is writing to the staging namespace.
>
> 1. Ask the object who owns it:
>
> ```bash
> kubectl -n payments get deploy payments -o yaml --show-managed-fields
> ```
>
> Argo CD's tracking annotation or instance label names the Application.
>
> 2. Look for overlap:
>
> ```bash
> argocd app list
> argocd app get payments-legacy     # path, destination, resources
> ```
>
> Argo CD raises a `SharedResourceWarning` when two apps claim the same object.
>
> 3. Correlate: `git log -- manifests/payments/` against both apps' history. A production promotion commit lining up with a staging change is the evidence.
>
> A typical cause is a leftover Application whose `path` is a parent directory with `recurse: true`, or a copy-pasted destination or overlay reference.
>
> 4. Fix: disable its auto-sync, then delete it **without cascade** (`argocd app delete payments-legacy --cascade=false`), so it does not delete objects the correct app owns. Re-sync the correct app.
> 5. Prevent: point at leaf overlays, restrict destinations per AppProject, use separate clusters or namespaces per environment, `FailOnSharedResource=true`, and CI that rejects overlapping ownership.

> [!question]- 47. A canary passed at first and then rolled back automatically. Product asks: "Is everything fine now?" How do you answer?
> "New traffic is back on the old version. That does not yet mean the effects are cleaned up."
>
> 1. Confirm the state:
>
> ```bash
> kubectl argo rollouts get rollout checkout
> kubectl get analysisrun -n checkout
> ```
>
> The Rollout shows `Degraded` with stable serving. Check the router really sends zero to canary and error rates recovered.
>
> 2. Read why it failed: which metric, which measurements. A bug triggered by accumulated load, such as connection pool exhaustion, can pass early measurements and fail later.
> 3. Quantify impact: requests that hit the canary during the window, failures, affected users.
> 4. Check side effects: partial writes, duplicated or lost messages, payments left in intermediate states, schema or cache changes in the new format. Rollback reverts routing only.
> 5. Fix Git: revert the version, otherwise desired state still says "deploy the bad one".
> 6. Follow up: remediation or reconciliation job, a test for the bug, and tuning of analysis if detection was slow.
>
> Also verify the rollback was not a false positive before blaming the code.

> [!question]- 48. One commit broke the app in all 40 production clusters at once. What happened and how do you prevent it?
> One ApplicationSet or shared base fanned the same commit out to every cluster, with automated sync and no gate.
>
> **Now:** revert the commit, confirm clusters picked it up (webhook or refresh), and check stragglers. If a config key caused crash loops, a rolling update may have preserved old pods; check before assuming total outage.
>
> **Prevention, in layers:**
>
> - **Waves of clusters:** canary, then a small group, then the rest.
>
> ```yaml
> strategy:
>   type: RollingSync
>   rollingSync:
>     steps:
>       - matchExpressions:
>           - {key: wave, operator: In, values: [canary]}
>       - matchExpressions:
>           - {key: wave, operator: In, values: [production]}
>         maxUpdate: 25%
> ```
>
> RollingSync (progressive syncs, which must be enabled in many versions) matches labels on the generated Applications and waits for each step to become Healthy before continuing. It triggers syncs itself instead of per-app auto-sync.
>
> - Argo health is coarse: add Rollouts with metric analysis inside each cluster, or an external promotion gate with soak time.
> - Alternatively pin `targetRevision` per wave and promote by PR.
> - Validate config at startup in CI.

> [!question]- 49. A staging cluster received all production workloads right after it was provisioned. Why?
> It was registered with the label the cluster generator selects, such as `env: production`. The ApplicationSet trusts the inventory completely, so registration **is** the deployment decision. A copied bootstrap script or a template with a production default is the usual cause.
>
> Steps:
>
> 1. Assess harm first: the workloads run with production config. Are they consuming production queues, running cron jobs, calling payment providers, writing to production databases?
> 2. Stop it at the source: scale down or block dangerous consumers, then fix the cluster label.
> 3. Remember that removing the label makes the ApplicationSet delete those Applications and, by default, their resources. Here that is probably wanted, but decide deliberately, and temporarily disable auto-sync if the label change is not immediate.
> 4. Rotate any production secrets that landed in the non-production cluster.
>
> Prevention:
>
> - No default environment; registration fails without an explicit value.
> - Cluster registration declared in Git and reviewed.
> - AppProjects limiting production apps to known production destinations.
> - Separate control planes and secret-store access for production, so a mislabelled cluster cannot read production secrets.

> [!question]- 50. You must change something urgently in production during an incident, but self-heal reverts it. What do you do?
> First ask whether Git can be fast enough. An expedited PR with one approver is usually a couple of minutes and keeps everything consistent. That is my default.
>
> If it cannot, pause reconciliation deliberately:
>
> ```bash
> argocd app set web-app --sync-policy none
> flux suspend kustomization web-app
> ```
>
> Then:
>
> 1. Announce it in the incident channel.
> 2. Make the change and verify.
> 3. Immediately put the same change into Git.
> 4. Re-enable and confirm the diff is empty.
>
> ```bash
> argocd app diff web-app
> argocd app set web-app --sync-policy automated --self-heal --auto-prune
> flux resume kustomization web-app
> ```
>
> Pitfalls: a parent app or ApplicationSet may restore the sync policy; with Flux, a parent Kustomization may un-suspend the child. A forgotten suspension means later merges silently do not deploy, so alert on suspended or manual-sync production apps.
>
> Prevention is a written break-glass procedure with permissions and a time limit, not improvisation at 3 a.m.

> [!question]- 51. A cluster was rebuilt from Git, but secrets cannot be decrypted. What happened?
> With Sealed Secrets, the new controller generated a new key pair. Everything in Git was encrypted for the old public key, so it cannot be decrypted.
>
> Check:
>
> ```bash
> kubectl get sealedsecrets -A
> kubectl logs -n kube-system deploy/sealed-secrets-controller
> ```
>
> The logs show "no key could decrypt secret".
>
> Recovery:
>
> - If the old keys were backed up, restore **all** key Secrets (the controller creates new ones periodically and keeps old ones) and restart the controller.
> - If not, the ciphertext is useless. Rebuild from the real sources, or rotate credentials, then re-seal.
>
> ```bash
> kubectl get secret -n kube-system -l sealedsecrets.bitnami.com/sealed-secrets-key -o yaml > keys.yaml
> ```
>
> That file is highly sensitive: encrypted offline storage, never Git.
>
> Lesson: "everything is in Git" is not a DR plan. List what lives outside Git: decryption keys, repo credentials, Helm release state, data, cluster registrations. Rehearse a rebuild. The same applies to a lost SOPS age key; KMS-backed keys reduce that risk if the key and its grants survive.

> [!question]- 52. Design a GitOps delivery setup for 20 services, three environments and several clusters.
> I would start with the simplest layout that keeps production separate and reviewable.
>
> - **Repos:** application code in service repos; one deployment repo with `apps/<service>/base` and `overlays/{dev,staging,prod}`; platform add-ons in another.
> - **CI:** build once, scan, sign, push; then open a PR bumping the digest. No cluster credentials.
> - **CD:** Argo CD or Flux; separate control plane for production. Generate Applications from the directory and cluster inventory.
> - **Promotion:** dev auto-merges; staging after tests; production requires approval plus healthy-staging evidence.
> - **Rollout:** canary with analysis for critical services, rolling update for the rest; clusters in waves.
> - **Secrets:** External Secrets with per-environment identities.
> - **Guardrails:** branch protection, CODEOWNERS, AppProjects, rendered diffs, schema and policy checks, pruning protection for stateful objects.
> - **Operations:** webhooks with polling fallback, notifications, alerts on OutOfSync, Degraded and suspended apps, documented break-glass.
> - **DR:** bootstrap from Git, with keys and registrations backed up.
>
> I would ask about team ownership, compliance separation and release frequency first, since they change the repo and topology choices.
