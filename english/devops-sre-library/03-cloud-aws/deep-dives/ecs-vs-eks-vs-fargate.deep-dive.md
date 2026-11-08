# Deep Dive: ECS vs EKS vs Fargate

> **Scope:** the AWS container platform choice — control plane, compute layer, networking,
> identity, deployment mechanics, cost math and failure modes. Baseline EKS facts are in
> `../aws.md` (EKS section). Kubernetes internals are in `../../06-kubernetes/kubernetes.md` and its
> deep-dives (scheduler, CNI, autoscaling). Container runtime internals are in
> `../../05-containers-docker/deep-dives/container-runtime-architecture-runc-containerd.deep-dive.md`.
> EC2 group mechanics are in `autoscaling-internals.deep-dive.md`.

---

## Table of Contents

- [Two Orthogonal Axes](#two-orthogonal-axes)
- [Decision Matrix](#decision-matrix)
- [ECS Architecture](#ecs-architecture)
- [ECS Capacity Providers](#ecs-capacity-providers)
- [ECS Deployments](#ecs-deployments)
- [EKS Architecture](#eks-architecture)
- [EKS Data Plane Options](#eks-data-plane-options)
- [Fargate Internals and Hard Limits](#fargate-internals-and-hard-limits)
- [Networking Compared](#networking-compared)
- [Identity Compared](#identity-compared)
- [Observability and Logging](#observability-and-logging)
- [Placement and Scheduling](#placement-and-scheduling)
- [Cost Math](#cost-math)
- [Worked Example: Choosing Compute for Two Workload Profiles](#worked-example-choosing-compute-for-two-workload-profiles)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Operational Reference](#operational-reference)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Two Orthogonal Axes

"ECS vs EKS vs Fargate" conflates two independent decisions:

1. **Orchestrator / control plane** — who stores desired state and reconciles it: ECS or
   Kubernetes (EKS).
2. **Compute layer** — where containers run: EC2 instances you own, or Fargate microVMs AWS owns.

```
                     Compute layer
                 EC2 (you)          Fargate (AWS)
              ┌───────────────────┬───────────────────┐
  Orchestrator│                   │                   │
   ECS        │ ECS on EC2        │ ECS on Fargate    │  ← AWS-native API, no K8s surface
              │ (ASG cap provider)│ (FARGATE / SPOT)  │
              ├───────────────────┼───────────────────┤
   EKS        │ EKS + node groups │ EKS + Fargate     │  ← Kubernetes API, ecosystem
              │ / Karpenter       │ profiles          │
              └───────────────────┴───────────────────┘
```

> **Key insight:** "we chose Fargate over EKS" is almost always "we chose ECS+Fargate over
> EKS+EC2". Naming both axes shows you understand the architecture: Fargate is a compute option
> *under* either orchestrator, not a competitor to them.

**Gotcha:** mixing is allowed and common — an ECS cluster can run some services on Fargate and
others on EC2; an EKS cluster can run system pods on managed nodes and selected namespaces on
Fargate. Decide per workload, not per company.

---

## Decision Matrix

| Factor | ECS + Fargate | ECS + EC2 | EKS + EC2 | EKS + Fargate |
|---|---|---|---|---|
| Control-plane fee | None | None | USD 0.10/h per cluster (standard support) | Same |
| Node patching | None | You (AMI) | You / managed node groups / Auto Mode | None |
| DaemonSets / per-host agents | n/a (sidecars) | ECS daemon services | **Yes** | **No** |
| GPUs | No | Yes | Yes | No |
| Privileged / host networking | No | Yes | Yes | No |
| Spot | `FARGATE_SPOT` | EC2 Spot | EC2 Spot | **No** |
| Ecosystem (Helm, operators, CRDs) | No | No | **Yes** | Partial (no DaemonSets) |
| Startup time per task/pod | ~30–90 s (image pull, no cache) | Seconds if image cached | Seconds if cached | ~60–120 s (node per pod) |
| Bin-packing efficiency | Per task (you pay requested size) | High, you manage | High, you manage | Per pod, rounded up |
| Portability | AWS only | AWS only | Kubernetes anywhere | Kubernetes, with Fargate limits |
| Team skill needed | Low | Medium | High | Medium-high |

### Decision tree

```
Need Kubernetes API (Helm charts, operators, CRDs, multi-team platform, portability)?
  NO  → ECS
         Steady high utilisation, GPUs, or per-host agents needed?
           YES → ECS on EC2 (capacity provider + ASG)
           NO  → ECS on Fargate (+ FARGATE_SPOT for tolerant work)
  YES → EKS
         Need DaemonSets, GPUs, privileged, EBS PVs, Spot?
           YES → EC2 data plane (managed node groups, Karpenter, or Auto Mode)
           NO  → Fargate profiles for isolated namespaces, EC2 for the rest
```

**Gotcha:** "Kubernetes for portability" is only real if workloads avoid AWS-specific controllers
(ALB Ingress annotations, IRSA/Pod Identity, EBS CSI). Most EKS estates are portable in theory and
AWS-bound in practice — price the claim, do not assume it.

---

## ECS Architecture

```
            ECS control plane (regional, AWS-managed, free)
     ┌───────────────────────────────────────────────────────┐
     │ cluster ─ services (desired count, deployment config) │
     │         ─ task definitions (versioned, immutable)     │
     │         ─ service scheduler + placement engine        │
     └───────────────▲───────────────────────────▲───────────┘
                     │ ACS/TCS long-poll          │ Fargate API (internal)
        ┌────────────┴─────────────┐   ┌──────────┴────────────────┐
        │ EC2 container instance   │   │ Fargate microVM per task  │
        │  ecs-agent + containerd  │   │  (Firecracker), task ENI  │
        │  tasks share the kernel  │   │  one task = one kernel    │
        └──────────────────────────┘   └───────────────────────────┘
```

| Object | What it is | Key fields |
|---|---|---|
| **Task definition** | Versioned JSON blueprint (`family:revision`) | `containerDefinitions`, `cpu`, `memory`, `networkMode`, `taskRoleArn`, `executionRoleArn` |
| **Task** | Running instance of a task definition | `lastStatus`, `stoppedReason`, `stopCode` |
| **Service** | Keeps N tasks running, integrates with ELB | `desiredCount`, `deploymentConfiguration`, `loadBalancers` |
| **Container instance** | EC2 host registered by `ecs-agent` | `remainingResources`, `agentConnected` |
| **Capacity provider** | Where tasks run: ASG, `FARGATE`, `FARGATE_SPOT` | `base`, `weight`, managed scaling |

```json
{
  "family": "api",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "1024",
  "memory": "2048",
  "runtimePlatform": { "cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX" },
  "executionRoleArn": "arn:aws:iam::111122223333:role/ecsTaskExecutionRole",
  "taskRoleArn": "arn:aws:iam::111122223333:role/api-task",
  "ephemeralStorage": { "sizeInGiB": 30 },
  "containerDefinitions": [{
    "name": "api",
    "image": "111122223333.dkr.ecr.ap-southeast-1.amazonaws.com/api:1.42.0",
    "essential": true,
    "portMappings": [{ "containerPort": 8080, "protocol": "tcp" }],
    "stopTimeout": 60,
    "healthCheck": { "command": ["CMD-SHELL", "wget -qO- http://localhost:8080/health || exit 1"],
                     "interval": 15, "timeout": 5, "retries": 3, "startPeriod": 30 },
    "secrets": [{ "name": "DB_PASSWORD", "valueFrom": "arn:aws:secretsmanager:ap-southeast-1:111122223333:secret:api/db-AbCdEf" }],
    "logConfiguration": { "logDriver": "awslogs",
      "options": { "awslogs-group": "/ecs/api", "awslogs-region": "ap-southeast-1", "awslogs-stream-prefix": "api" } }
  }]
}
```

### Network modes

| `networkMode` | Behaviour | Fargate | Use |
|---|---|---|---|
| `awsvpc` | Task gets its own ENI, IP, security group | **Required** | Default for new work |
| `bridge` | Docker bridge, dynamic host ports | No | Legacy EC2 density |
| `host` | Shares host network namespace | No | Very high throughput, one task per port |
| `none` | No external networking | No | Batch with no network |

**Gotcha:** `awsvpc` on EC2 consumes one ENI per task; an `m5.large` has 3 ENIs (one primary), so
only 2 tasks fit. Enable **ENI trunking** (`aws ecs put-account-setting --name awsvpcTrunking --value enabled`)
on supported Nitro types to raise the limit (e.g. ~10 tasks on `m5.large`).

---

## ECS Capacity Providers

```bash
aws ecs put-cluster-capacity-providers --cluster prod \
  --capacity-providers FARGATE FARGATE_SPOT \
  --default-capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 \
    capacityProvider=FARGATE_SPOT,weight=3
```

### Split math (`base=2` on FARGATE, weights 1:3)

| Desired tasks | FARGATE | FARGATE_SPOT |
|---|---|---|
| 2 | 2 | 0 |
| 6 | 2 + 1 = 3 | 3 |
| 22 | 2 + 5 = 7 | 15 |

### ASG capacity provider and managed scaling

```
CapacityProviderReservation = M / N × 100
  M = instances needed to run all tasks (running + provisioning)
  N = instances currently running in the ASG

targetCapacity = 100  → scale until no spare instance (tight packing)
targetCapacity = 80   → keep ~20 % headroom for fast task starts
```

- **Managed scaling** — ECS creates a target-tracking policy on the ASG using the
  `CapacityProviderReservation` metric.
- **Managed termination protection** — ECS sets scale-in protection on instances that still run
  tasks; requires ASG `NewInstancesProtectedFromScaleIn`.
- **Managed draining** (2023) — instances being terminated are drained of tasks first.
- **ECS Managed Instances** (2025) — AWS-managed EC2 capacity for ECS with patching handled by AWS;
  check current feature and pricing details before adopting.

**Gotcha:** with `targetCapacity=100` and an empty cluster, the first task launch waits for an
instance to boot (minutes). Tasks sit in `PROVISIONING`; deployment timeouts in CI fire. Keep
`minimumScalingStepSize` and a target below 100 for latency-sensitive services.

---

## ECS Deployments

| Controller | Strategy | Rollback |
|---|---|---|
| `ECS` (rolling) | `minimumHealthyPercent` / `maximumPercent` | Deployment circuit breaker (`rollback: true`) |
| `ECS` built-in blue/green (2025) | Full green fleet, traffic shift, bake time | Automatic on alarm / lifecycle hook failure |
| `CODE_DEPLOY` | Blue/green with canary or linear shift via CodeDeploy | CodeDeploy rollback |
| `EXTERNAL` | Third-party controller drives task sets | Yours |

```bash
aws ecs update-service --cluster prod --service api \
  --task-definition api:43 \
  --deployment-configuration '{
    "minimumHealthyPercent": 100,
    "maximumPercent": 200,
    "deploymentCircuitBreaker": { "enable": true, "rollback": true },
    "alarms": { "alarmNames": ["api-5xx-high"], "enable": true, "rollback": true }
  }'
```

### Rolling math

| desiredCount | min% | max% | Behaviour |
|---|---|---|---|
| 6 | 100 | 200 | Start 6 new, then stop 6 old — zero dip, double capacity briefly |
| 6 | 50 | 100 | Stop 3, start 3, repeat — no extra capacity, 50 % dip |
| 1 | 0 | 100 | Stop then start — downtime |
| 1 | 100 | 200 | Start new, then stop old — no downtime |

- **Circuit breaker threshold** — fails after a number of task launch failures proportional to
  desired count, with documented lower and upper bounds (the bounds have changed over time — check
  current docs); then rolls back to the last completed deployment.
- **Health grace** — `healthCheckGracePeriodSeconds` on the service ignores ELB health during startup.

**Gotcha:** the circuit breaker counts tasks that **fail to reach RUNNING or fail health checks** — a
new version that runs healthy but returns wrong data deploys fine. Wire `alarms` to business or 5xx
metrics for semantic rollback.

---

## EKS Architecture

```
          AWS-owned VPC (per cluster, multi-AZ)          Your VPC
   ┌─────────────────────────────────────────┐   ┌──────────────────────────────────────┐
   │ kube-apiserver ×≥2  etcd ×3 (managed)   │   │  cross-account ENIs in your subnets  │
   │ scheduler, controller-manager           │◄──┤  (API → kubelet, webhooks, logs)     │
   │ EKS add-ons mgmt, OIDC issuer           │   │                                      │
   └───────────────▲─────────────────────────┘   │  nodes / Fargate pods (VPC CNI IPs)  │
                   │ public and/or private        └──────────────────────────────────────┘
                   │ API endpoint
              kubectl / CI
```

| Item | Detail |
|---|---|
| Control plane | AWS-managed, multi-AZ, auto-scaled; not visible as EC2 |
| Price | USD 0.10/h per cluster standard support; **USD 0.60/h** in extended support (since 2024) |
| Version lifecycle | ~14 months standard support + 12 months extended per minor version |
| API endpoint | Public, private, or both; public CIDR allow-list available |
| Access control | Access entries (2023, `API` / `API_AND_CONFIG_MAP`) replacing `aws-auth` ConfigMap |
| Add-ons | `vpc-cni`, `coredns`, `kube-proxy`, `aws-ebs-csi-driver`, `eks-pod-identity-agent`, others |

```bash
aws eks describe-cluster --name prod \
  --query 'cluster.{v:version,ep:resourcesVpcConfig.endpointPublicAccess,priv:resourcesVpcConfig.endpointPrivateAccess,auth:accessConfig.authenticationMode}'

aws eks create-access-entry --cluster-name prod \
  --principal-arn arn:aws:iam::111122223333:role/platform-admins
aws eks associate-access-policy --cluster-name prod \
  --principal-arn arn:aws:iam::111122223333:role/platform-admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster
```

**Gotcha:** an unplanned minor-version lag silently moves a cluster into extended support at 6× the
control-plane price. Track `cluster.version` against the EKS release calendar; upgrades are covered in
`../../06-kubernetes/deep-dives/kubernetes-upgrade-strategies.deep-dive.md`.

---

## EKS Data Plane Options

| Option | Who owns AMI/patching | Scaling | Strengths | Limits |
|---|---|---|---|---|
| **Self-managed nodes** | You | ASG + Cluster Autoscaler | Full control, custom AMIs | All lifecycle toil |
| **Managed node groups** | AWS AMI, you trigger updates | ASG + Cluster Autoscaler | Coordinated drain on update | One ASG per group; instance-type sets fixed per group |
| **Karpenter** | You choose AMI family (`EC2NodeClass`) | Karpenter provisions EC2 directly | Fast, diverse instance selection, consolidation | You operate Karpenter |
| **EKS Auto Mode** (Dec 2024) | AWS (Karpenter-based, managed) | AWS-managed | Nodes, core add-ons, LB/EBS controllers managed | Per-instance management fee; less customisation |
| **Fargate profiles** | AWS | Per pod | No nodes | See Fargate limits |

```bash
eksctl create nodegroup --cluster prod --name general-arm \
  --node-type m7g.large --nodes 3 --nodes-min 3 --nodes-max 12 --managed

eksctl create fargateprofile --cluster prod --name batch \
  --namespace batch --labels compute=fargate
```

- **Karpenter vs Cluster Autoscaler** — CA scales existing ASGs; Karpenter picks instance types per
  pending pod set and launches via EC2 Fleet. Detail in
  `../../06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md`.
- **Fargate profile selection** — up to 5 selectors (namespace + optional labels); a pod matching a
  profile is mutated to `schedulerName: fargate-scheduler`.

**Gotcha:** a pod matching a Fargate profile created **after** the pod was scheduled stays on EC2 —
profiles apply at admission. Conversely, adding a broad profile (namespace `default`) moves every new
pod there to Fargate, including ones that need DaemonSet-provided logging.

---

## Fargate Internals and Hard Limits

```
   One task / pod  ──►  one Firecracker microVM  ──►  one kernel, one ENI, one IP
                         ├─ Fargate agent (AWS)
                         ├─ containerd
                         └─ your containers (+ sidecars)
```

### Valid CPU/memory combinations (Linux, platform 1.4.0)

| vCPU | Memory range | Step |
|---|---|---|
| 0.25 | 0.5, 1, 2 GB | — |
| 0.5 | 1–4 GB | 1 GB |
| 1 | 2–8 GB | 1 GB |
| 2 | 4–16 GB | 1 GB |
| 4 | 8–30 GB | 1 GB |
| 8 | 16–60 GB | 4 GB |
| 16 | 32–120 GB | 8 GB |
| 32 (ECS only) | 60, 120, 244 GB | — |

- **8 and 16 vCPU** — added 2022, platform version 1.4.0, Linux. **32 vCPU** — added 2026 for ECS; EKS Fargate tops out at 16 vCPU / 120 GB.
- **Ephemeral storage** — 20 GiB default; ECS configurable up to 200 GiB via `ephemeralStorage`.
- **EKS Fargate sizing** — pod size = max(sum of container requests, largest init container) + 256 MB
  for Kubernetes components, rounded **up** to the next valid combination. The chosen size is in the
  pod annotation `CapacityProvisioned`.

```bash
kubectl get pod etl-7d9f -n batch -o jsonpath='{.metadata.annotations.CapacityProvisioned}'
# 0.5vCPU 2GB     <- requested 0.5 vCPU / 1.5 GiB; +256 MB pushed it to 2 GB
```

### What Fargate cannot do

| Capability | ECS Fargate | EKS Fargate |
|---|---|---|
| DaemonSets | n/a | **No** |
| Privileged containers, `hostNetwork`, `hostPort` | No | No |
| GPUs | No | No |
| EBS volumes | Yes (ECS, 2024) | No |
| EFS | Yes | Yes (static provisioning) |
| Spot | `FARGATE_SPOT` | **No** |
| Image caching between tasks | No — every task pulls | No |
| Lazy image loading | SOCI index supported | No |
| Public IP | Optional (`assignPublicIp`) | No — private subnets only |
| Load balancer target type | `ip` | `ip` (AWS Load Balancer Controller) |
| `stopTimeout` / grace | Max 120 s | `terminationGracePeriodSeconds` |
| Windows containers | Yes (ECS) | No |

> **Key insight:** Fargate's unit of everything — kernel, ENI, IP, billing, image pull — is the
> task/pod. That is the source of its isolation (no noisy neighbours on a shared kernel) and of its
> costs (no image cache, one IP each, rounding up per pod).

**Gotcha:** Fargate does not cache images. A 2 GB image costs a full pull on every task start — scale-out
of 100 tasks is 200 GB through NAT, billed per GB, and slow. Keep images small, use ECR in-region with a
VPC endpoint, and use SOCI indexes for lazy loading on ECS.

---

## Networking Compared

| | ECS `awsvpc` (EC2/Fargate) | EKS VPC CNI on EC2 | EKS Fargate |
|---|---|---|---|
| Pod/task IP | ENI per task (trunked on EC2) | Secondary IPs on node ENIs | ENI per pod |
| Security group | Per task | Per node (or per pod with SG-for-pods) | Per pod (profile/default) |
| IP consumption | 1 per task | 1 per pod + warm pool | 1 per pod |
| Density limit | ENIs per instance (trunking raises) | `maxPods` from ENI × IP limits | n/a |

### VPC CNI max pods

```
maxPods = ENIs × (IPv4 per ENI − 1) + 2

m5.large:   3 ENIs × (10 − 1) + 2 = 29
m5.xlarge:  4 ENIs × (15 − 1) + 2 = 58
c6i.large:  3 ENIs × (10 − 1) + 2 = 29

With prefix delegation (ENABLE_PREFIX_DELEGATION=true): each slot is a /28 (16 IPs);
AWS recommends capping at 110 pods for ≤ 30 vCPU instances.
```

| VPC CNI env var | Effect |
|---|---|
| `WARM_ENI_TARGET` (default 1) | Keep one spare ENI's IPs attached — wastes IPs on small subnets |
| `WARM_IP_TARGET` | Keep N spare IPs instead |
| `MINIMUM_IP_TARGET` | Floor of IPs allocated per node |
| `ENABLE_PREFIX_DELEGATION` | /28 prefixes per slot, higher density |
| `AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG` | Pods in different subnets (secondary CIDR) |

### Subnet sizing example

| Workload | IPs needed | /24 (251 usable) | /20 (4,091 usable) |
|---|---|---|---|
| 30 EC2 nodes × 29 pods (default warm) | ~30 × 39 ≈ 1,170 incl. warm ENIs | Exhausted | Fits |
| 2,000 Fargate tasks | 2,000 | Exhausted | Fits |
| 2,000 pods with prefix delegation, 20 nodes | ~2,000 + /28 fragmentation | Exhausted | Fits if contiguous /28s available |

**Gotcha:** prefix delegation needs **contiguous free /28 blocks**. A fragmented subnet with plenty of
free IPs can still fail with `InsufficientCidrBlocks`. Use dedicated pod subnets or subnet CIDR
reservations. Deeper CNI mechanics: `../../06-kubernetes/deep-dives/kubernetes-networking-cni-kubeproxy.deep-dive.md`.

---

## Identity Compared

| | ECS | EKS IRSA (2019) | EKS Pod Identity (2023) |
|---|---|---|---|
| Binding | `taskRoleArn` in task definition | ServiceAccount annotation `eks.amazonaws.com/role-arn` | `create-pod-identity-association` |
| Trust policy | `ecs-tasks.amazonaws.com` | Cluster OIDC provider + `sub` condition per SA | `pods.eks.amazonaws.com`, same trust for all clusters |
| Credential delivery | Container credentials endpoint (`169.254.170.2`) | Projected token + `AssumeRoleWithWebIdentity` | Pod Identity Agent DaemonSet (`169.254.170.23`) |
| Fargate support | Yes | Yes | **No** on EKS Fargate (EC2 nodes only) |
| Session tags | No | No | Yes (cluster, namespace, SA) → ABAC |

### ECS: two roles, often confused

| Role | Used by | Needs |
|---|---|---|
| **Task execution role** | ECS agent / Fargate | `ecr:GetAuthorizationToken`, `ecr:BatchGetImage`, `logs:CreateLogStream`, `logs:PutLogEvents`, `secretsmanager:GetSecretValue` for `secrets` |
| **Task role** | Your application code | Whatever the app calls (S3, SQS, DynamoDB) |

```bash
aws eks create-pod-identity-association --cluster-name prod \
  --namespace payments --service-account ledger \
  --role-arn arn:aws:iam::111122223333:role/ledger-pod
```

**Gotcha:** block node-role credential theft. On EKS EC2 nodes, set IMDSv2 hop limit to 1
(`HttpPutResponseHopLimit=1`) so pods cannot reach IMDS and fall back to the node role when IRSA or
Pod Identity is misconfigured. Policy evaluation detail: `iam-policy-evaluation.deep-dive.md`.

---

## Observability and Logging

| Need | ECS (EC2 or Fargate) | EKS on EC2 | EKS Fargate |
|---|---|---|---|
| Container logs | `awslogs` driver, or FireLens (Fluent Bit sidecar) | Fluent Bit DaemonSet | Built-in Fluent Bit router via ConfigMap `aws-logging` in namespace `aws-observability` |
| Metrics | Container Insights (enhanced, 2024) | Container Insights / Prometheus DaemonSet | Container Insights via ADOT collector |
| Shell into container | ECS Exec (`enableExecuteCommand`, SSM) | `kubectl exec`, ephemeral containers | `kubectl exec` |
| Events | ECS service events, EventBridge task state change | `kubectl get events` | Same |

```yaml
# EKS Fargate log routing
apiVersion: v1
kind: Namespace
metadata:
  name: aws-observability
  labels:
    aws-observability: enabled
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: aws-logging
  namespace: aws-observability
data:
  output.conf: |
    [OUTPUT]
        Name cloudwatch_logs
        Match *
        region ap-southeast-1
        log_group_name /eks/prod/fargate
        log_stream_prefix pod-
        auto_create_group true
```

```bash
aws ecs execute-command --cluster prod --task 0f9c... --container api --interactive --command "/bin/sh"
```

**Gotcha:** ECS Exec needs the **task role** (not execution role) to allow `ssmmessages:*` channel
actions, and a route to SSM endpoints. Distroless images have no shell — Exec connects and fails; use a
debug sidecar.

---

## Placement and Scheduling

| ECS (EC2 launch type) | Effect | Kubernetes equivalent |
|---|---|---|
| `spread` on `attribute:ecs.availability-zone` | Balance tasks across AZs | `topologySpreadConstraints` on `topology.kubernetes.io/zone` |
| `binpack` on `memory` | Fewest instances | Scheduler `MostAllocated` scoring / Karpenter consolidation |
| `random` | No preference | Default scoring |
| `distinctInstance` constraint | One task per host | Pod anti-affinity on `kubernetes.io/hostname` |
| `memberOf` expression (`attribute:ecs.instance-type =~ g5.*`) | Restrict hosts | `nodeSelector` / node affinity |
| Daemon scheduling strategy | One per instance | DaemonSet |

```bash
aws ecs create-service --cluster prod --service-name worker --task-definition worker:9 \
  --desired-count 12 --launch-type EC2 \
  --placement-strategy type=spread,field=attribute:ecs.availability-zone type=binpack,field=memory
```

- **Fargate** — ECS spreads Fargate tasks across the service's subnets (AZs) automatically; no
  placement strategies.
- **Kubernetes** — composed from several primitives; see
  `../../06-kubernetes/deep-dives/kubernetes-scheduler-internals.deep-dive.md`.

**Gotcha:** `binpack` alone concentrates tasks in one AZ when instances there have room — an AZ loss
then removes most of the service. Always put `spread` on AZ **before** `binpack` in the strategy list.

---

## Cost Math

Prices below are us-east-1 Linux on-demand list prices as published in 2024; check current pricing
pages before deciding — they change and differ per region.

| Item | Price |
|---|---|
| Fargate x86 vCPU-hour | USD 0.04048 |
| Fargate x86 GB-hour | USD 0.004445 |
| Fargate ARM vCPU-hour | USD 0.03238 |
| Fargate ARM GB-hour | USD 0.00356 |
| Fargate Spot | Up to ~70 % off on-demand Fargate |
| EKS control plane | USD 0.10/h (~USD 73/month) |
| `m6i.large` (2 vCPU, 8 GiB) | USD 0.096/h |
| `m7g.large` (2 vCPU, 8 GiB) | ~USD 0.0816/h |

### Example: 20 always-on services, each 1 vCPU / 2 GB

| Option | Calculation | Monthly (730 h) |
|---|---|---|
| ECS Fargate x86 | 20 × (0.04048 + 2 × 0.004445) = 20 × 0.04937 = 0.987/h | ~USD 721 |
| ECS Fargate ARM | 20 × (0.03238 + 2 × 0.00356) = 20 × 0.0395 = 0.790/h | ~USD 577 |
| ECS on EC2 `m6i.large` at 70 % packing | 20 vCPU / (2 × 0.7) ≈ 15 instances × 0.096 = 1.44/h | ~USD 1,051 |
| ECS on EC2 `m6i.large` at 90 % packing (CPU-bound: 20 / 1.8 ≈ 12; memory needs only 6) | 12 × 0.096 = 1.15/h | ~USD 841 |
| EKS on EC2 (same 12 nodes) + control plane | 841 + 73 | ~USD 914 |

- **Read the table carefully** — 1 vCPU : 2 GB is a CPU-heavy ratio; an `m6i` (1:4) wastes memory here
  and Fargate wins. A `c6i.large` (2 vCPU, 4 GiB, ~USD 0.085/h) would narrow the gap.
- **Fargate loses** at high, steady utilisation with good packing, with Savings Plans on EC2, and when
  tasks request far more than they use (you pay the request).
- **Savings Plans** — Compute Savings Plans apply to Fargate and EC2 alike.

> **Key insight:** the cost question is "how well can we pack and keep nodes busy?", not "which is
> cheaper per vCPU". Below ~60–70 % sustained node utilisation, Fargate usually wins once patching
> and on-call time are priced in. Above that, with right-sized nodes, EC2 wins.

**Gotcha:** NAT Gateway data processing (per GB) for image pulls and AWS API calls is often larger than
the compute delta. Add VPC endpoints (`ecr.api`, `ecr.dkr`, `s3` gateway, `logs`, `secretsmanager`,
`sts`) before comparing platform costs.

---

## Worked Example: Choosing Compute for Two Workload Profiles

### Profile A — bursty nightly ETL

- 0–200 short tasks between 01:00 and 03:00 Asia/Manila (17:00–19:00 UTC previous day), idle otherwise.
- No persistent state, no Kubernetes experience on the team, high cost sensitivity.

| Criterion | ECS Fargate (+Spot) | ECS EC2 | EKS |
|---|---|---|---|
| Idle cost 22 h/day | Zero | ASG to 0 possible, but scale-up latency | USD 73/month control plane + nodes |
| 0 → 200 parallel | No pre-provisioning | ASG boot race against window | Karpenter could, more moving parts |
| Ops surface | Task definition only | AMI, ASG | Cluster, add-ons, upgrades |
| Interruption tolerance | `FARGATE_SPOT` weight 4:1 | EC2 Spot | EC2 Spot |

- **Decision:** ECS on Fargate with `FARGATE` base 0, `FARGATE_SPOT` weight 4, `FARGATE` weight 1.
- **Cost check:** 200 tasks × 2 h × (0.5 vCPU × 0.04048 + 1 GB × 0.004445) ≈ 200 × 2 × 0.0247 ≈
  USD 9.9/night on-demand, ~USD 3–4/night with most on Spot.

### Profile B — multi-team platform

- Service mesh, GitOps canaries, per-node logging/metrics DaemonSets, EBS-backed stateful components,
  multi-team RBAC, stated multi-cloud requirement.

| Requirement | Rules out |
|---|---|
| DaemonSets | EKS Fargate-only |
| Mesh, Argo Rollouts, Helm, operators | ECS |
| EBS PVs for StatefulSets | EKS Fargate |
| Multi-team RBAC, admission policies | ECS (IAM-only model) |

- **Decision:** EKS with Karpenter (or managed node groups), On-Demand baseline + Spot NodePool for
  tolerant services; Fargate only for a high-isolation tenant namespace if needed.

> **Key insight:** the decisive factors were capability requirements (DaemonSets, ecosystem) and team
> capability — not price per vCPU-hour. Price is a tiebreaker after the requirements filter.

---

## Failure Modes and Debugging

### ECS stopped reasons

```bash
aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[].{stop:stopCode,reason:stoppedReason,containers:containers[].{n:name,exit:exitCode,r:reason}}'
aws ecs describe-services --cluster prod --services api --query 'services[].events[:10].[createdAt,message]'
```

| `stoppedReason` / event | Cause | Fix |
|---|---|---|
| `CannotPullContainerError: ... i/o timeout` | No route to ECR (no NAT, no endpoints, no public IP) | VPC endpoints `ecr.api`, `ecr.dkr`, `s3`; or NAT |
| `ResourceInitializationError: unable to pull secrets or registry auth` | Execution role lacks perms, or no route to Secrets Manager/SSM | Execution role policy; `secretsmanager` endpoint |
| `ResourceInitializationError: failed to validate logger args` | Log group missing, no `logs` route | Create group or `awslogs-create-group: true` + permission |
| `Essential container in task exited` | App crashed | Container `exitCode`, logs |
| `OutOfMemoryError: Container killed due to memory usage` | Exceeded hard `memory` limit | Raise memory, fix leak |
| `Task failed ELB health checks` | Health path, SG from ALB, startup slower than grace | `healthCheckGracePeriodSeconds`, SG rule ALB → task port |
| `service api was unable to place a task ... no container instance met all of its requirements` | EC2 cluster lacks CPU/memory/ENI | Capacity provider scaling, trunking |
| `SpotInterruption` (`stopCode: SpotInterruption`) | `FARGATE_SPOT` reclaimed | Expected; ensure SIGTERM handling within 120 s |

### EKS symptoms

| Symptom | Cause | Check |
|---|---|---|
| Pod `Pending`, event `0/N nodes available: Too many pods` | `maxPods` reached (ENI/IP limit) | `kubectl describe node`, prefix delegation |
| Pod `ContainerCreating`, `failed to assign an IP address` | Subnet IPs exhausted, warm pool | `aws ec2 describe-subnets --query 'Subnets[].AvailableIpAddressCount'` |
| Fargate pod `Pending` forever | No profile matched, or profile subnets public | `kubectl get pod -o jsonpath='{.spec.schedulerName}'` |
| Pods use node role permissions | IRSA/Pod Identity misconfigured, IMDS reachable | `aws sts get-caller-identity` from pod; hop limit |
| `Unauthorized` from `kubectl` | Missing access entry / `aws-auth` mapping | `aws eks list-access-entries` |
| Webhook timeouts on create | Control plane cannot reach webhook pod (SG on node) | Cluster SG → node port rules |

**Gotcha:** distroless containers have no shell — `kubectl exec` and ECS Exec fail. Use ephemeral debug
containers (`kubectl debug -it pod/x --image=busybox --target=app`) on EKS EC2, or a debug sidecar on
ECS/Fargate. Cluster-level triage: `../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`.

---

## Operational Reference

### Limits and defaults

| Item | Value |
|---|---|
| ECS control-plane cost | Free |
| EKS control plane | USD 0.10/h standard, USD 0.60/h extended support |
| Fargate max size | ECS 32 vCPU / 244 GB; EKS 16 vCPU / 120 GB (Linux) |
| Fargate ephemeral storage | 20 GiB default, up to 200 GiB (ECS) |
| Fargate `stopTimeout` max | 120 s |
| ECS `stopTimeout` default | 30 s |
| Spot / Fargate Spot warning | 2 minutes (SIGTERM on Fargate Spot) |
| EKS Fargate overhead | +256 MB per pod, rounded up |
| Fargate profile selectors | 5 |
| ECS rolling defaults | min 100 %, max 200 % |
| VPC CNI max pods (no prefix) | ENIs × (IPs − 1) + 2 |
| Prefix delegation recommended cap | 110 pods (≤ 30 vCPU) |

### Required VPC endpoints for private Fargate/ECS

| Endpoint | Type | For |
|---|---|---|
| `com.amazonaws.<region>.ecr.api` | Interface | Registry auth |
| `com.amazonaws.<region>.ecr.dkr` | Interface | Image manifests |
| `com.amazonaws.<region>.s3` | Gateway | Image layers (ECR stores layers in S3) |
| `com.amazonaws.<region>.logs` | Interface | `awslogs` |
| `com.amazonaws.<region>.secretsmanager` / `ssm` | Interface | `secrets` in task definitions |
| `com.amazonaws.<region>.ssmmessages` | Interface | ECS Exec |
| `com.amazonaws.<region>.sts` | Interface | IRSA / role assumption |

---

## Interview and Review Questions

1. **"We moved from EKS to Fargate." What is wrong with that sentence?** — Fargate is a compute layer;
   name the orchestrator (ECS+Fargate vs EKS+EC2).
2. **Task role vs task execution role?** — Execution role is for ECS/Fargate to pull images, write logs,
   fetch secrets; task role is for the application.
3. **Why can't you run a DaemonSet on EKS Fargate, and what replaces log shipping?** — No shared node;
   built-in Fluent Bit router configured via `aws-observability/aws-logging`.
4. **How many pods fit on an `m5.large` with the VPC CNI?** — 29 (3 × 9 + 2), more with prefix delegation.
5. **Why did a Fargate migration exhaust the subnet?** — One IP per task instead of per node; size pod
   subnets /20 or larger.
6. **An ECS task fails with `ResourceInitializationError: unable to pull secrets`. Path?** — Execution role
   permissions, then network route to Secrets Manager/SSM/ECR (endpoints or NAT).
7. **When is EC2 cheaper than Fargate?** — High sustained utilisation with good bin-packing and
   commitments; Fargate wins for idle-heavy, bursty or small-team workloads.
8. **What does `minimumHealthyPercent: 100, maximumPercent: 200` do?** — Launch-before-stop rolling deploy
   with no capacity dip.
9. **Why did the circuit breaker not roll back a bad release?** — It only counts failed launches/health
   checks; add CloudWatch alarms to the deployment configuration.
10. **IRSA vs Pod Identity?** — Pod Identity uses one trust policy for all clusters, an agent DaemonSet and
    session tags; IRSA uses per-cluster OIDC trust and works on Fargate.
11. **What does EKS extended support cost and why does it matter?** — USD 0.60/h vs USD 0.10/h per cluster;
    unplanned version lag multiplies control-plane cost 6×.
12. **Why spread before binpack in ECS placement?** — Binpack alone can concentrate a service in one AZ.
