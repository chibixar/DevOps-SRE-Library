# Facts that expire

Prices, limits, defaults and maturity status that are likely to change. Re-check every quarter
(next: 2027-03-31). When you re-check or change one, update the date. File paths are relative to
`english/devops-sre-library/`; apply changes to the Russian edition too.

The list is partial: most of the 2026-12-31 AWS audit rows are not in it.

| Theme | Fact | File | Source | Checked |
|---|---|---|---|---|
| 03-cloud-aws | SQS maximum message size 1 MiB | 03-cloud-aws/aws.md | https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html | 2026-12-31 |
| 03-cloud-aws | S3 maximum object size 50 TB (December 2025) | 03-cloud-aws/aws.md | https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html | 2026-12-31 |
| 03-cloud-aws | NLB TCP idle timeout 350 s default, 60-6000 s | 03-cloud-aws/deep-dives/elb-alb-nlb-internals.deep-dive.md | https://docs.aws.amazon.com/elasticloadbalancing/latest/network/update-idle-timeout.html | 2026-12-31 |
| 03-cloud-aws | DynamoDB on-demand/provisioned break-even about 29% utilisation | 03-cloud-aws/aws.md | https://aws.amazon.com/dynamodb/pricing/on-demand/ | 2026-12-31 |
| 05-containers-docker | containerd image store default on fresh installs since Docker 29.0 | 05-containers-docker/deep-dives/multi-arch-image-builds.deep-dive.md | https://docs.docker.com/engine/storage/containerd/ | 2026-12-31 |
| 05-containers-docker | Kaniko archived 2025-06-03 | 05-containers-docker/deep-dives/container-escape-vulnerabilities.deep-dive.md | https://github.com/GoogleContainerTools/kaniko | 2026-12-31 |
| 18-identity-access | OAuth 2.1 still a draft (draft-18, 2026-12-11) | 18-identity-access/identity-access.md | https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/ | 2026-12-31 |
| 06-kubernetes | Latest Kubernetes minor is 1.38 (v1.38.0, released 2026-12-16) | 06-kubernetes/kubernetes.md | https://dl.k8s.io/release/stable.txt | 2026-12-31 |
| 06-kubernetes | MutatingAdmissionPolicy GA 1.36 (admissionregistration.k8s.io/v1); needs a binding | 06-kubernetes/deep-dives/admission-control-webhooks.deep-dive.md | https://kubernetes.io/docs/reference/access-authn-authz/mutating-admission-policy/ | 2026-12-31 |
| 06-kubernetes | Admission webhook rejection/fail_open metrics: _total replaces deprecated _count in 1.38 | 06-kubernetes/deep-dives/admission-control-webhooks.deep-dive.md | https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-1.38.md | 2026-12-31 |
| 06-kubernetes | Kyverno 1.20 removes legacy ClusterPolicy/CleanupPolicy engine; CEL policy types only | 06-kubernetes/deep-dives/admission-control-webhooks.deep-dive.md | https://kyverno.io/blog/2026/11/12/announcing-kyverno-release-1.20/ | 2026-12-31 |
| 06-kubernetes | HPA configurable tolerance GA 1.37 | 06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md | https://kubernetes.io/docs/reference/command-line-tools-reference/feature-gates/ | 2026-12-31 |
| 06-kubernetes | HPA ContainerResource metrics GA 1.30 | 06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md | https://kubernetes.io/docs/reference/command-line-tools-reference/feature-gates/ | 2026-12-31 |
| 06-kubernetes | VPA InPlaceOrRecreate GA in VPA 1.6.0; InPlace alpha since 1.7.0 | 06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md | https://github.com/kubernetes/autoscaler/blob/master/vertical-pod-autoscaler/docs/features.md | 2026-12-31 |
| 06-kubernetes | Gateway API standard channel (1.7.1): TLSRoute (1.5), TCPRoute/UDPRoute (1.6), BackendTLSPolicy, ReferenceGrant v1 | 06-kubernetes/deep-dives/ingress-gateway-api.deep-dive.md | https://github.com/kubernetes-sigs/gateway-api/releases | 2026-12-31 |
| 06-kubernetes | HTTPRoute retry (codes, attempts) Standard in Gateway API 1.7 | 06-kubernetes/deep-dives/ingress-gateway-api.deep-dive.md | https://github.com/kubernetes-sigs/gateway-api/releases/tag/v1.7.0 | 2026-12-31 |
| 06-kubernetes | kube-proxy IPVS mode deprecated 1.35 | 06-kubernetes/deep-dives/kubernetes-networking-cni-kubeproxy.deep-dive.md | https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-1.35.md | 2026-12-31 |
| 06-kubernetes | kubelet failCgroupV1 defaults to true from 1.35 | 06-kubernetes/deep-dives/kubernetes-upgrade-strategies.deep-dive.md | https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-1.35.md | 2026-12-31 |
| 06-kubernetes | StorageVersionMigration GA 1.37 (storagemigration.k8s.io/v1) | 06-kubernetes/deep-dives/kubernetes-upgrade-strategies.deep-dive.md | https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-1.37.md | 2026-12-31 |
| 06-kubernetes | User namespaces (UserNamespacesSupport) GA 1.36 | 06-kubernetes/deep-dives/kubernetes-security-hardening-cis.deep-dive.md | https://kubernetes.io/docs/reference/command-line-tools-reference/feature-gates/ | 2026-12-31 |
| 06-kubernetes | MemoryQoS beta 1.37; memoryReservationPolicy default None | 06-kubernetes/deep-dives/kubernetes-resource-management-qos.deep-dive.md | https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/ | 2026-12-31 |
| 06-kubernetes | Burstable oom_score_adj is clamped to 3..999 in kubelet code (docs page says 2) | 06-kubernetes/kubernetes.md | https://github.com/kubernetes/kubernetes/blob/release-1.38/pkg/kubelet/qos/policy.go | 2026-12-31 |
| 06-kubernetes | MaxUnavailableStatefulSet beta 1.35; off by default 1.35.4-1.36, on 1.37 | 06-kubernetes/deep-dives/statefulset-and-stateful-workload-patterns.deep-dive.md | https://kubernetes.io/docs/reference/command-line-tools-reference/feature-gates/ | 2026-12-31 |
| 06-kubernetes | In-tree volume plugins removed: EBS and AzureDisk 1.27, GCE PD 1.28 | 06-kubernetes/deep-dives/kubernetes-storage-csi-internals.deep-dive.md | https://kubernetes.io/docs/reference/storage/volume-types/ | 2026-12-31 |
| 06-kubernetes | Velero 1.19 completely removes the Restic fs-backup path | 06-kubernetes/deep-dives/kubernetes-backup-and-dr-velero.deep-dive.md | https://github.com/vmware-tanzu/velero/blob/main/changelogs/CHANGELOG-1.19.md | 2026-12-31 |
