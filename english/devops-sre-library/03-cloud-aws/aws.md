# AWS

## Table of Contents
- [Account Structure and Landing Zone](#account-structure-and-landing-zone)
- [IAM](#iam)
- [VPC Networking](#vpc-networking)
- [Advanced Networking: TGW, PrivateLink, Hybrid](#advanced-networking-tgw-privatelink-hybrid)
- [EC2](#ec2)
- [EBS and Instance Storage](#ebs-and-instance-storage)
- [Elastic Load Balancing](#elastic-load-balancing)
- [Auto Scaling](#auto-scaling)
- [S3](#s3)
- [RDS and Aurora](#rds-and-aurora)
- [DynamoDB](#dynamodb)
- [Lambda](#lambda)
- [Containers: ECS, EKS, Fargate](#containers-ecs-eks-fargate)
- [CloudFront](#cloudfront)
- [Route 53](#route-53)
- [Messaging: SQS, SNS, EventBridge, Kinesis](#messaging-sqs-sns-eventbridge-kinesis)
- [Observability: CloudWatch, X-Ray, CloudTrail, Config](#observability-cloudwatch-x-ray-cloudtrail-config)
- [KMS and Secrets](#kms-and-secrets)
- [Disaster Recovery](#disaster-recovery)
- [Well-Architected Framework](#well-architected-framework)
- [Cost Levers](#cost-levers)
- [Service Quotas and Limits](#service-quotas-and-limits)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Account Structure and Landing Zone

Full treatment: `deep-dives/multi-account-landing-zone-design.deep-dive.md`

- **AWS Organizations** — many accounts under one payer (management account); consolidated billing, policy inheritance down an OU tree.
- **Account = hard blast-radius boundary** — IAM, quotas, billing and most resource limits are per account; separate per environment and per workload.
- **Landing zone** — the pre-built baseline every new account inherits: log archive, audit/security tooling, networking, SSO, guardrails.
- **Control Tower** — AWS's managed landing zone: sets up OUs, Account Factory (account vending), preventive (SCP) and detective (Config) controls.

```
Management account (billing, Organizations, nothing else runs here)
├── OU: Security
│   ├── log-archive      (org CloudTrail, Config, VPC Flow Logs — immutable)
│   └── audit            (GuardDuty / Security Hub delegated admin, break-glass read)
├── OU: Infrastructure
│   ├── network          (TGW, egress VPC, Route 53 Resolver, DX)
│   └── shared-services  (CI runners, artifact registry, monitoring account)
├── OU: Workloads
│   ├── OU: Prod         (prod-app-a, prod-app-b)
│   └── OU: NonProd      (dev, staging)
├── OU: Sandbox          (personal accounts, budget-capped, auto-nuked)
└── OU: Suspended        (closed / quarantined accounts, deny-all SCP)
```

### Organization policy types

| Policy | Applies to | Effect |
|---|---|---|
| SCP (Service Control Policy) | IAM principals in member accounts (incl. account root) | Caps the maximum permissions — never grants |
| RCP (Resource Control Policy) | Resources in member accounts (S3, KMS, STS, SQS, Secrets Manager, DynamoDB, ECR and other supported services) | Caps what any principal (incl. external) can do to your resources |
| Declarative policies | Service configuration (e.g. block public AMI sharing, IMDSv2 default) | Enforces a setting regardless of API calls |
| Tag policies | Resource tags | Standardizes tag keys/values; reports non-compliance |
| Backup policies | AWS Backup plans | Org-wide backup plans attached by OU |

### SCP mechanics

- **Inheritance** — effective permission = intersection of every SCP from root → OU chain → account; one missing Allow anywhere blocks the action.
- **Management account** — SCPs never apply to it; keep workloads out of it.
- **Service-linked roles** — not restricted by SCPs.
- **Default** — `FullAWSAccess` is attached everywhere; deny-list strategy (add Deny statements) is the common pattern over allow-list.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyOutsideApprovedRegions",
    "Effect": "Deny",
    "NotAction": ["iam:*", "sts:*", "organizations:*", "route53:*", "cloudfront:*", "support:*"],
    "Resource": "*",
    "Condition": { "StringNotEquals": { "aws:RequestedRegion": ["eu-west-1", "ap-southeast-1"] } }
  }]
}
```

### Cross-account access

- **Pattern** — human logs in via IAM Identity Center (SSO) → permission set → role in target account; workloads use `sts:AssumeRole` with a trust policy naming the exact source role.
- **`ExternalId`** — required when a third party assumes a role in your account (confused-deputy protection).
- **`aws:PrincipalOrgID`** — condition key to allow "any principal in my org" on resource policies without listing accounts.

```bash
aws organizations list-policies-for-target --target-id <ou-or-account-id> --filter SERVICE_CONTROL_POLICY
aws organizations list-parents --child-id <account-id>          # walk up to the root
aws sts assume-role --role-arn arn:aws:iam::111122223333:role/Deploy --role-session-name ci --external-id <id>
```

> **Key insight:** an `AccessDenied` that no identity policy explains is usually an SCP — walk the OU chain with `list-parents` and check every attached policy; the error message often names "explicit deny in a service control policy".

**Gotcha:** SCPs restrict the maximum possible permissions even for the account root user; they never grant. Region-deny SCPs must exempt global services (IAM, STS, Route 53, CloudFront, Organizations) or those break in subtle ways.

---

## IAM

Full treatment: `deep-dives/iam-policy-evaluation.deep-dive.md`

- **User** — long-lived identity with access keys; for humans use Identity Center instead, for workloads use roles.
- **Group** — collection of users for policy attachment; not a principal.
- **Role** — assumable identity issuing temporary STS credentials; the standard for workloads, cross-account and federation.
- **Policy** — JSON document: `Effect`, `Action`, `Resource`, `Condition`, optionally `Principal` (resource policies only).

| | IAM User | IAM Role |
|---|---|---|
| Credentials | Long-lived access keys | Temporary, auto-rotating via STS (15 min – 12 h) |
| Intended use | Rare — break-glass, legacy systems | Workloads, cross-account, federated/SSO identity |
| Assumed by | N/A (is itself an identity) | Users, services, federated identities via `sts:AssumeRole*` |

### Policy types

| Type | Attached to | Grants? | Typical use |
|---|---|---|---|
| Identity-based (managed / inline) | User, group, role | Yes | Normal permissions |
| Resource-based | Resource (S3 bucket, KMS key, SQS queue, role trust policy) | Yes, can name external principals | Cross-account access |
| Permissions boundary | User or role | No — caps identity policies | Delegated self-service role creation |
| Session policy | Passed at `AssumeRole` | No — caps the session | Scoping down a shared role |
| SCP / RCP | Org, OU, account | No — caps | Org guardrails |
| ACLs (S3, legacy) | Bucket / object | Yes | Disable — use Object Ownership = BucketOwnerEnforced |

### Evaluation order

```
Request
  │
  ├─ Any explicit Deny in ANY applicable policy? ──────────── yes → DENY
  ├─ SCP / RCP chain allows it?                    ─────────── no  → DENY
  ├─ Resource-based policy allows it?  (same-account: may be enough on its own)
  ├─ Identity-based policy allows it?              ─────────── no (and no RBP allow) → DENY
  ├─ Permissions boundary allows it?               ─────────── no  → DENY
  ├─ Session policy allows it?                     ─────────── no  → DENY
  └─ ALLOW
```

| Scenario | What must allow |
|---|---|
| Same account | Identity policy OR resource policy (boundaries/session policies still cap) |
| Cross account | Identity policy in the source account AND resource policy in the target account |
| KMS key | Key policy must allow (directly or by delegating to the account's IAM policies) — identity policy alone is never enough |
| Role assumption | Caller's identity policy allows `sts:AssumeRole` AND the role's trust policy names the caller |

### Permissions boundaries

- **Purpose** — let developers create roles for their own services without being able to escalate beyond a ceiling.
- **Pattern** — grant `iam:CreateRole` only with condition `iam:PermissionsBoundary = arn:...:policy/DevBoundary`; the boundary also denies removing itself.
- **Effective permissions** — intersection of identity policy and boundary.

### Workload identity

| Mechanism | Where | How it works |
|---|---|---|
| EC2 instance profile | EC2 | Role credentials via IMDS at `169.254.169.254` |
| ECS task role | ECS | Credentials endpoint per task (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) |
| IRSA | EKS | ServiceAccount annotation → projected OIDC token → `sts:AssumeRoleWithWebIdentity`; trust policy pins `sub = system:serviceaccount:<ns>:<sa>` |
| EKS Pod Identity | EKS | Pod Identity Agent DaemonSet + association API; trust principal `pods.eks.amazonaws.com`; no per-cluster OIDC provider |
| IAM Roles Anywhere | On-prem / other clouds | X.509 certificate from a trusted CA exchanged for role credentials |
| OIDC federation | CI (GitLab, GitHub) | CI-issued JWT → `AssumeRoleWithWebIdentity`; condition on project/branch claim |

```json
{
  "Effect": "Allow",
  "Principal": { "Federated": "arn:aws:iam::111122223333:oidc-provider/oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": {
    "oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE:sub": "system:serviceaccount:payments:api",
    "oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE:aud": "sts.amazonaws.com"
  } }
}
```

### Condition keys worth knowing

| Key | Use |
|---|---|
| `aws:PrincipalOrgID` | Allow anyone in the org on a resource policy |
| `aws:SourceIp` / `aws:SourceVpce` / `aws:SourceVpc` | Restrict to network origin (VPC keys only work through endpoints) |
| `aws:PrincipalTag/*`, `aws:ResourceTag/*` | ABAC — match principal tag to resource tag |
| `aws:SecureTransport` | Deny non-TLS requests (S3 bucket policies) |
| `aws:MultiFactorAuthPresent` | Require MFA for sensitive actions |
| `aws:SourceArn` / `aws:SourceAccount` | Confused-deputy protection for service principals |

### Debugging

```bash
aws sts get-caller-identity                                   # who am I actually
aws iam simulate-principal-policy --policy-source-arn <role-arn> \
  --action-names s3:GetObject --resource-arns arn:aws:s3:::my-bucket/key
aws accessanalyzer list-findings --analyzer-arn <arn>         # external / unused access
aws iam get-role --role-name MyRole --query 'Role.AssumeRolePolicyDocument'
```

- **Access Analyzer** — finds resources shared outside the zone of trust, unused roles/permissions, and validates policies before deploy.
- **CloudTrail `errorCode=AccessDenied`** — the authoritative record of which call failed and the principal ARN used.

**Gotcha:** `iam:PassRole` is the classic privilege-escalation vector — anyone who can pass a privileged role to a resource they control (EC2, Lambda, ECS task) can act as that role. Scope it to specific role ARNs and add `iam:PassedToService`.

---

## VPC Networking

Full treatment: `deep-dives/vpc-routing-peering.deep-dive.md`

- **VPC** — regional, isolated software-defined network; primary CIDR /16–/28 plus secondary CIDRs.
- **Subnet** — AZ-scoped range; AWS reserves 5 IPs per subnet (network, router, DNS, future, broadcast).
- **Public subnet** — route table has `0.0.0.0/0 → igw-*`; nothing else makes it public.

| Component | Purpose |
|---|---|
| Subnet | AZ-scoped IP range within the VPC |
| Route table | Per-subnet routing; longest-prefix match, `local` route always wins for VPC CIDR |
| Internet Gateway (IGW) | Bidirectional internet for resources with public IPs; horizontally scaled, no AZ |
| Egress-only IGW | Outbound-only IPv6 |
| NAT Gateway | Outbound-only IPv4 internet for private subnets; per-AZ resource (or a regional one in regional mode) |
| Security Group | Stateful ENI-level firewall |
| Network ACL | Stateless subnet-level firewall |
| VPC Peering | 1:1 VPC routing, non-transitive |
| Transit Gateway | Regional hub router, transitive |
| VPC Endpoint | Private access to AWS/PrivateLink services |
| VPC Flow Logs | Accept/reject metadata per ENI, to CloudWatch Logs / S3 |

| | Public subnet | Private subnet |
|---|---|---|
| Route to 0.0.0.0/0 | Internet Gateway | NAT Gateway (outbound only) or none |
| Inbound internet access | Possible (public IP + SG/NACL allow) | Not possible directly |
| Typical residents | Load balancers, NAT gateways | Application servers, databases, EKS nodes |

### Security Group vs NACL

|                | Security Group                                     | Network ACL                                     |
| -------------- | -------------------------------------------------- | ----------------------------------------------- |
| Scope          | ENI (instance, pod with SG-for-pods, endpoint, LB) | Subnet                                          |
| State          | Stateful — return traffic auto-allowed             | Stateless — return traffic needs explicit rule  |
| Rules          | Allow only                                         | Allow and Deny                                  |
| Evaluation     | All rules evaluated, any match allows              | Numbered order, first match wins                |
| References     | CIDR, prefix list, other SG                        | CIDR only                                       |
| Default        | Deny in, allow all out                             | Default NACL allows all; custom NACL denies all |
| Return traffic | Automatic                                          | Must allow ephemeral ports 1024–65535           |
| Typical use    | Primary control                                    | Coarse subnet-level deny (block a CIDR)         |

### NAT Gateway

- **Per AZ** — deploy one per AZ and route each AZ's private subnets to its own NAT. The regional availability mode (since 2025-11) instead expands across AZs automatically: one NAT gateway, no public subnet, public connectivity only.
- **Scale** — 5 Gbps baseline, auto-scales to 100 Gbps; ~55,000 simultaneous connections per unique destination (IP, port, protocol).
- **Cost** — hourly plus per-GB processed; S3/DynamoDB traffic through NAT is pure waste when a Gateway endpoint exists.
- **`ErrorPortAllocation`** — CloudWatch metric that fires on connection-limit exhaustion to a single destination.

### VPC Endpoints

| | Gateway endpoint | Interface endpoint (PrivateLink) |
|---|---|---|
| Services | S3, DynamoDB only | Most AWS services + partner/own services |
| Mechanism | Prefix-list route in route table | ENI with private IP in your subnet |
| Cost | Free | Hourly per AZ + per GB |
| DNS | Public service DNS unchanged | Private DNS overrides service hostname |
| Reachable from on-prem / peered VPC | No | Yes |
| Policy | Endpoint policy | Endpoint policy + SG on the ENI |

```bash
aws ec2 describe-route-tables --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 describe-security-groups --group-ids sg-xxxx
aws ec2 describe-network-acls --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 describe-vpc-endpoints --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 create-network-insights-path --source eni-a --destination eni-b --protocol tcp --destination-port 5432
```

> **Key insight:** debug connectivity layer by layer, both directions — route table → NACL in and out → SG → target listener. Reachability Analyzer answers it in one call; Flow Logs `REJECT` tells you a firewall dropped it, absence of any record tells you routing never delivered it.

**Gotchas:**
- VPC Peering is non-transitive and does not support overlapping CIDRs or edge-to-edge routing (no using the peer's IGW/NAT/VPN).
- A single NAT Gateway for all AZs is a SPOF and a cross-AZ data-transfer bill.
- NACL return rules forgotten for ephemeral ports produce one-way connections that look like timeouts.

---

## Advanced Networking: TGW, PrivateLink, Hybrid

Full treatment: `deep-dives/aws-networking-advanced-tgw-privatelink.deep-dive.md`

### Transit Gateway

- **What** — regional managed router; attachments = VPC, VPN, Direct Connect Gateway, TGW peering, Connect (GRE/BGP for SD-WAN).
- **Association** — each attachment is associated with exactly one TGW route table (decides which table it looks up).
- **Propagation** — an attachment advertises its CIDRs into one or more route tables (decides who can reach it).
- **Segmentation** — separate route tables (prod, nonprod, shared) with selective propagation = isolation without separate TGWs.
- **Peering** — inter-region TGW peering needs static routes on both sides; no propagation across peering.

```
             ┌──────────────────── TGW ─────────────────────┐
             │  RT-PROD      RT-NONPROD      RT-SHARED      │
  prod VPCs ─┤  assoc        —               propagates     │
  dev  VPCs ─┤  —            assoc           propagates     │
  shared   ──┤  propagates   propagates      assoc          │
  egress   ──┤  0/0 static   0/0 static      —              ├── IGW
             └──────────────────────────────────────────────┘
```

| | VPC Peering | Transit Gateway | PrivateLink |
|---|---|---|---|
| Topology | 1:1 mesh, non-transitive | Hub-and-spoke, transitive | Consumer → one service |
| Overlapping CIDRs | Not allowed | Not allowed | Allowed |
| Scale | N(N−1)/2 links; painful past ~10 VPCs | Thousands of attachments | Per service |
| Cost | Data transfer only (free same-AZ) | Per attachment-hour + per GB processed | Per endpoint-AZ-hour + per GB |
| Exposes | Whole VPC (filtered by SG/NACL) | Whole VPC (filtered by RT/SG) | One NLB/GWLB-fronted service |
| Use when | Few VPCs, high volume, lowest latency | Many VPCs, hybrid, central egress/inspection | SaaS / shared service across accounts, overlapping IPs |

### Appliance mode

- **Problem** — TGW picks an AZ per flow direction; stateful firewalls in an inspection VPC see only half a flow and drop it.
- **Fix** — enable `ApplianceModeSupport` on the inspection VPC attachment so both directions use the same AZ.

### PrivateLink

- **Provider** — internal NLB (or GWLB) → endpoint service → allow-list principals → optional private DNS name (verified by TXT).
- **Consumer** — interface endpoint in their VPC; traffic is one-directional (consumer initiates).
- **Client IP** — provider sees NLB IPs unless Proxy Protocol v2 is enabled on the NLB target group.
- **Centralized endpoints** — one shared-services VPC hosts interface endpoints; spokes resolve via Private Hosted Zones associated across accounts.

### Hybrid connectivity

| | Site-to-Site VPN | Direct Connect |
|---|---|---|
| Transport | IPsec over internet | Dedicated / hosted fiber circuit |
| Bandwidth | 1.25 Gbps per standard tunnel, up to 5 Gbps for large-bandwidth tunnels (ECMP on TGW to aggregate) | Dedicated 1/10/100/400 Gbps; hosted 50 Mbps – 25 Gbps |
| Latency | Variable | Consistent |
| Setup time | Minutes | Weeks |
| Encryption | Yes (IPsec) | No by default — MACsec or VPN over DX |
| Typical role | Backup path, small sites | Primary path for production hybrid |

- **Standard topology** — two DX connections at two DX locations + VPN backup; BGP with AS-path prepending / local preference to steer.
- **DX advertised prefix limit** — exceeding it drops the BGP session; summarize.

```bash
aws ec2 search-transit-gateway-routes --transit-gateway-route-table-id tgw-rtb-xxxx \
  --filters Name=type,Values=static,propagated
aws ec2 get-transit-gateway-route-table-associations --transit-gateway-route-table-id tgw-rtb-xxxx
aws ec2 describe-vpc-endpoint-service-configurations
aws directconnect describe-virtual-interfaces
```

**Gotcha:** `0.0.0.0/0` in a TGW route table reaches an attachment, not the internet. If the egress VPC lacks a return route for the spoke CIDR back to the TGW, SYN goes out and SYN/ACK is dropped — always verify both directions.

---

## EC2

- **Instance type naming** — `m7g.2xlarge` = family `m`, generation `7`, attribute `g` (Graviton), size `2xlarge`.
- **Attributes** — `g` Graviton/ARM, `i` Intel, `a` AMD, `d` local NVMe, `n` enhanced networking, `e` extra memory/storage, `z` high frequency.

| Family prefix | Optimized for |
|---|---|
| `t` (t3, t4g) | Burstable — baseline CPU + credits; cheap for low-average load |
| `m` (m6i, m7g) | General purpose, ~4 GiB per vCPU |
| `c` (c6i, c7g) | Compute, ~2 GiB per vCPU |
| `r` (r6i, r7g), `x` | Memory, ~8 GiB+ per vCPU |
| `i`, `d`, `im`, `is` | Storage — high-IOPS local NVMe |
| `g`, `p`, `inf`, `trn` | GPU / ML accelerators |
| `hpc` | Tightly coupled HPC, EFA networking |

### Purchase options

| Option | Discount vs On-Demand | Commitment | Interruptible | Use for |
|---|---|---|---|---|
| On-Demand | 0% | None | No | Spiky, unknown, short-lived |
| Compute Savings Plan | up to ~66% | 1 or 3 yr USD/hour spend | No | Baseline across EC2, Fargate, Lambda, any region/family |
| EC2 Instance Savings Plan | up to ~72% | 1 or 3 yr, one family + region | No | Stable fleet on a known family |
| Reserved Instances | up to ~72% | 1 or 3 yr, instance attributes | No | Legacy; still used for RDS, ElastiCache, OpenSearch, Redshift |
| Spot | up to ~90% | None | Yes, 2-minute notice | Stateless, batch, CI, diversified ASGs |
| On-Demand Capacity Reservation | 0% (combine with SP) | None, pay while reserved | No | Guarantee capacity in an AZ (DR, launches, scarce GPU) |
| Dedicated Host | Varies | Optional | No | Per-socket/core licensing, compliance |

- **Savings Plans vs capacity** — SPs and regional RIs give a discount, not capacity; only ODCRs (or zonal RIs) reserve capacity.

### Nitro

- **What** — AWS's hypervisor stack: networking, EBS and management offloaded to dedicated Nitro cards; near bare-metal performance.
- **Implications** — EBS appears as NVMe devices (`/dev/nvme1n1`, not `/dev/xvdf`); ENA driver required; `.metal` instances available.
- **Nitro Enclaves** — isolated VM partition with no network/storage for processing secrets.

### Instance metadata (IMDS)

| | IMDSv1 | IMDSv2 |
|---|---|---|
| Access | Plain HTTP GET | PUT for session token, then GET with token header |
| SSRF exposure | Credential theft via any request forgery | Mitigated (PUT + TTL + hop limit) |
| Hop limit | — | Default 1; set 2 for containers that need IMDS |
| Enforce | — | `--http-tokens required` |

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,MetadataOptions.HttpTokens]' --output table
aws ec2 describe-instance-status --instance-ids i-xxxx       # system vs instance status checks
aws ec2 modify-instance-metadata-options --instance-id i-xxxx --http-tokens required --http-put-response-hop-limit 2
aws ssm start-session --target i-xxxx                         # shell without SSH keys or open port 22
```

| Status check | Means | Fix |
|---|---|---|
| System status failed | Host hardware / hypervisor | Stop/start (moves to new host); auto-recovery |
| Instance status failed | Guest OS, kernel, network config, full disk | Your problem — console output, screenshot, rescue volume |

**Gotcha:** `t`-family instances throttle to baseline once CPU credits are exhausted — a CPU-bound service that "randomly" slows under sustained load is usually credit exhaustion (`CPUCreditBalance` → 0), not an application bug.

---

## EBS and Instance Storage

| | EBS | Instance Store |
|---|---|---|
| Persistence | Survives stop/termination (unless delete-on-termination) | Lost on stop, termination, host failure |
| Attachment | Network block device, detachable | Physically on the host |
| Performance | Provisioned IOPS/throughput, network-bound | Very high IOPS, no network hop |
| Scope | One AZ | One host |
| Use case | Boot, databases, anything durable | Cache, scratch, replicated data (Cassandra, Kafka with replication) |

### Volume types

| Type | Media | Baseline / max | Notes |
|---|---|---|---|
| gp3 | SSD | 3,000 IOPS + 125 MiB/s included at any size; provision more independently | Default choice; usually cheaper than gp2 |
| gp2 | SSD | 3 IOPS/GiB, burst to 3,000 on small volumes | Legacy — burst-credit exhaustion on small volumes; migrate to gp3 in place |
| io2 Block Express | SSD | Up to 256,000 IOPS, sub-ms latency | 99.999% durability; Multi-Attach supported |
| io1 | SSD | Provisioned IOPS | Legacy, replaced by io2 |
| st1 | HDD | Throughput-optimized, up to 500 MiB/s | Large sequential — logs, ETL; cannot boot |
| sc1 | HDD | Cold, up to 250 MiB/s | Cheapest; infrequent access; cannot boot |

### Snapshots

- **Incremental** — stored in S3 (AWS-managed), only changed blocks; deleting an old snapshot never breaks newer ones.
- **Lazy restore** — a volume from a snapshot loads blocks on first read; first-touch latency is high. Fix with Fast Snapshot Restore or pre-warm by reading every block (`fio`/`dd`).
- **Cross-AZ / cross-region** — the only way to move a volume; copy snapshot, restore in target.
- **Data Lifecycle Manager / AWS Backup** — scheduled snapshots with retention.

```bash
aws ec2 describe-volumes --filters Name=volume-type,Values=gp2 --query 'Volumes[].[VolumeId,Size]'
aws ec2 modify-volume --volume-id vol-xxxx --volume-type gp3 --iops 6000 --throughput 250
aws ec2 describe-volumes-modifications --volume-ids vol-xxxx
aws ec2 create-snapshot --volume-id vol-xxxx --description "pre-upgrade"
```

- **`modify-volume`** — online, no detach; up to 4 modifications per volume in a rolling 24 h (each must finish before the next); extend the filesystem afterward (`growpart` + `resize2fs`/`xfs_growfs`).

**Gotcha:** EBS volumes are AZ-locked. AZ-failure recovery that assumes "reattach the volume elsewhere" fails — design for snapshot automation or application-level replication across AZs.

---

## Elastic Load Balancing

Full treatment: `deep-dives/elb-alb-nlb-internals.deep-dive.md`

| | ALB | NLB | GWLB | CLB |
|---|---|---|---|---|
| Layer | 7 (HTTP/HTTPS, gRPC, WebSocket) | 4 (TCP, UDP, TLS) | 3 (GENEVE 6081) | 4/7 legacy |
| Routing | Host, path, header, method, query, source IP; weighted | Port → target group | Transparent to appliances | Basic |
| Static IP | No (DNS name; use Global Accelerator) | Yes, one per AZ / EIP | No | No |
| Source IP | `X-Forwarded-For` | Preserved (instance/IP targets) or Proxy Protocol v2 | Preserved | Header |
| TLS | Terminates, SNI, mTLS | Terminate or pass through | No | Terminates |
| Security groups | Yes | Yes (optional, since 2023) | No | Yes |
| Cross-zone | On, free | Off by default, billed when on | Off by default | Configurable |
| Idle timeout | 60 s default | 350 s default (TCP 60–6000 s) | 350 s | 60 s |
| Use for | Microservices, WAF, Cognito/OIDC auth | Extreme throughput, static IP, non-HTTP, PrivateLink | Inline firewalls / IDS | Nothing new |

### How ELB scales

- **ALB** — fleet of nodes behind a DNS name; scales by adding nodes, DNS returns new IPs (TTL 60 s). Clients caching DNS miss new nodes.
- **NLB** — one node per enabled AZ, Hyperplane-backed; scales without new IPs.
- **Pre-warming** — not needed normally; for a known step-change (launch, sale) use LCU reservation or contact support.
- **Billing** — LCU = max of new connections, active connections, processed bytes, rule evaluations per hour.

### Health checks and draining

| Setting | Default (ALB) | Why it matters |
|---|---|---|
| Interval | 30 s | Detection time = interval × unhealthy threshold |
| Timeout | 5 s | Slow health endpoints flap |
| Unhealthy threshold | 2 | ~60 s to remove a dead target |
| Healthy threshold | 5 | ~150 s before a new target receives traffic |
| Deregistration delay | 300 s | Deploys feel slow; lower to longest request time + margin |
| Slow start | Off | Cold JVMs swamped on registration without it |

- **All targets unhealthy** — ALB fails open and routes to all of them.
- **ASG + ELB** — set ASG health check type `ELB` or the ASG keeps instances the LB already stopped using.
- **Graceful shutdown order** — deregister → drain (delay) → SIGTERM → app stops accepting → exit; container stop timeout must exceed the drain.

### The 502 rule

- **Mechanism** — ALB reuses a keep-alive connection; backend closed it (idle) a moment earlier → ALB gets RST → 502.
- **Rule** — backend keep-alive timeout > ALB idle timeout (e.g. ALB 60 s, app 65–75 s). Node.js defaults to 5 s, Gunicorn to 2 s — both cause this.
- **Fingerprint** — `HTTPCode_ELB_502_Count` with `TargetConnectionErrorCount` > 0, low and intermittent, worse at low traffic.

| ALB code | Usual meaning |
|---|---|
| 502 | Target closed connection / malformed response / keep-alive race |
| 503 | No registered or healthy targets in target group |
| 504 | Target did not respond within idle timeout |
| 460 | Client closed connection before ALB responded |
| 561 | Authentication (OIDC/Cognito) failure |

```bash
aws elbv2 describe-target-health --target-group-arn <tg-arn> \
  --query 'TargetHealthDescriptions[].[Target.Id,TargetHealth.State,TargetHealth.Reason]' --output table
aws elbv2 describe-load-balancer-attributes --load-balancer-arn <lb-arn>
aws elbv2 describe-target-group-attributes --target-group-arn <tg-arn>
aws elbv2 modify-load-balancer-attributes --load-balancer-arn <lb-arn> \
  --attributes Key=access_logs.s3.enabled,Value=true Key=access_logs.s3.bucket,Value=my-lb-logs
```

**Gotchas:**
- Moving ALB → NLB breaks apps that parse `X-Forwarded-For`; NLB never sets it.
- Alarm `HealthyHostCount` with `Minimum` per AZ — averaging hides one AZ at zero.
- Stickiness masks uneven load and stateful apps; fix session storage instead.

---

## Auto Scaling

Full treatment: `deep-dives/autoscaling-internals.deep-dive.md`

- **ASG** — keeps `desired` between `min` and `max` across AZs, replaces unhealthy instances, rebalances AZs.
- **Launch template** — AMI, type, SGs, user data, IMDS options; versioned. Launch configurations are deprecated.
- **Mixed instances policy** — multiple types and On-Demand/Spot split in one ASG.

| Policy | Behavior | Use when |
|---|---|---|
| Target tracking | Keeps a metric at a target (CPU 50%, `ALBRequestCountPerTarget`) | Default choice |
| Step scaling | Adds/removes by alarm breach magnitude | Need asymmetric, aggressive steps |
| Simple scaling | One adjustment, then cooldown | Legacy |
| Scheduled | Changes min/max/desired at a time | Known daily/weekly patterns |
| Predictive | Forecasts from 14 days of history, scales ahead | Recurring cyclical load with slow boot |

### Timing knobs

| Knob | Default | Effect |
|---|---|---|
| Default cooldown | 300 s | Simple scaling only — blocks further activity |
| Instance warmup | Unset → falls back to cooldown | Excludes booting instances from metric aggregation |
| Health check grace period | 300 s (console) | Prevents killing instances still booting |
| Lifecycle hook heartbeat | 3,600 s | Time to complete hook before default result |
| Metric period | 60 s (detailed) / 300 s (basic EC2) | Scaling reacts no faster than this plus alarm evaluation |

### Lifecycle and replacement

- **Lifecycle hooks** — `Pending:Wait` (bootstrap, register) and `Terminating:Wait` (drain, flush logs, deregister); complete with `complete-lifecycle-action`.
- **Instance refresh** — rolling replacement to a new launch template; `MinHealthyPercentage`, checkpoints, auto-rollback on alarm.
- **Warm pools** — pre-initialized stopped/hibernated instances to cut scale-out time for slow-booting apps.
- **Scale-in protection** — per instance; protect instances running long jobs.
- **Termination policy** — default: rebalance AZs, then oldest launch template, then closest to billing hour.

### Spot handling

- **Interruption notice** — 2 minutes, via IMDS `spot/instance-action` and EventBridge.
- **Rebalance recommendation** — earlier signal; Capacity Rebalancing launches a replacement before the interruption.
- **Allocation strategy** — `price-capacity-optimized`; diversify across ≥10 instance types and all AZs.

```bash
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names my-asg
aws autoscaling describe-scaling-activities --auto-scaling-group-name my-asg --max-items 20
aws autoscaling start-instance-refresh --auto-scaling-group-name my-asg \
  --preferences '{"MinHealthyPercentage":90,"InstanceWarmup":120,"AutoRollback":true}'
aws autoscaling complete-lifecycle-action --auto-scaling-group-name my-asg \
  --lifecycle-hook-name drain --instance-id i-xxxx --lifecycle-action-result CONTINUE
```

> **Key insight:** scaling lag = metric period + alarm evaluation periods + launch + boot + warmup + health check. For a 4-minute boot, no policy tuning rescues a 30-second spike — use warm pools, predictive or scheduled scaling, or headroom.

**Gotcha:** `describe-scaling-activities` is the first stop for "ASG did not scale" — it shows `InsufficientInstanceCapacity`, vCPU quota exceeded, and invalid launch template errors that never surface anywhere else.

---

## S3

Full treatment: `deep-dives/s3-consistency-storage-classes.deep-dive.md`

- **Model** — flat key-value object store; "folders" are key prefixes. Objects up to 50 TB (5 TB before December 2025).
- **Durability** — 11 nines design target, data stored across ≥3 AZs (except One Zone classes).
- **Consistency** — strong read-after-write for PUT, overwrite, DELETE and LIST since December 2020. No conditional-locking semantics beyond conditional writes (`If-None-Match`, `If-Match`).

### Storage classes

| Class | AZs | Retrieval | Min duration | Min billable size | Use case |
|---|---|---|---|---|---|
| Standard | ≥3 | ms | None | None | Hot data |
| Intelligent-Tiering | ≥3 | ms (archive tiers optional) | None | Objects <128 KB not tiered | Unknown / changing access |
| Standard-IA | ≥3 | ms, per-GB retrieval fee | 30 days | 128 KB | Infrequent, needs instant access |
| One Zone-IA | 1 | ms, retrieval fee | 30 days | 128 KB | Re-creatable infrequent data |
| Express One Zone | 1 (directory bucket) | single-digit ms | None | None | ML training, high-rate low-latency |
| Glacier Instant Retrieval | ≥3 | ms, higher retrieval fee | 90 days | 128 KB | Archive accessed ~quarterly |
| Glacier Flexible Retrieval | ≥3 | minutes – 12 h | 90 days | 40 KB overhead | Archive, rare retrieval |
| Glacier Deep Archive | ≥3 | 12 – 48 h | 180 days | 40 KB overhead | Compliance retention |

### Lifecycle

- **Transitions** — Standard → IA (from day 0 since 2026-07; IA's 30-day minimum storage charge still applies) → Glacier tiers; minimum-duration charges apply if deleted early.
- **Expiration** — current versions, noncurrent versions (`NoncurrentVersionExpiration`), expired delete markers.
- **Always add** — `AbortIncompleteMultipartUpload` (e.g. 7 days); orphaned parts are billed and invisible in `ls`.
- **Small objects** — transitioning millions of tiny objects costs more in per-request transition fees than it saves.

```json
{
  "Rules": [{
    "ID": "tier-and-clean",
    "Status": "Enabled",
    "Filter": { "Prefix": "logs/" },
    "Transitions": [{ "Days": 30, "StorageClass": "STANDARD_IA" }, { "Days": 90, "StorageClass": "GLACIER" }],
    "NoncurrentVersionExpiration": { "NoncurrentDays": 30 },
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
  }]
}
```

### Security

| Control | Default / recommendation |
|---|---|
| Block Public Access | On by default for new buckets (2023); enforce at account level |
| Object Ownership | `BucketOwnerEnforced` default — ACLs disabled |
| Encryption at rest | SSE-S3 default for all new objects (2023); SSE-KMS for key control + audit; enable S3 Bucket Keys to cut KMS calls |
| TLS | Bucket policy deny on `aws:SecureTransport = false` |
| Network | Restrict with `aws:SourceVpce` via Gateway endpoint |
| Versioning + Object Lock | Ransomware / WORM protection (governance or compliance mode) |
| Access Points | Per-application policies on shared buckets |
| Access logs / CloudTrail data events | Who read what — data events cost extra |

### Performance and replication

- **Request rate** — 3,500 writes and 11,000 reads per second per prefix, auto-scaling partitions; key-prefix randomization is no longer needed.
- **Multipart upload** — recommended >100 MB, required >5 GB; up to 10,000 parts, 5 MiB – 5 GiB each.
- **Transfer Acceleration** — upload via CloudFront edge for long-distance clients.
- **CRR / SRR** — async replication of new objects only; existing objects need Batch Replication; Replication Time Control gives a 15-minute SLA.

```bash
aws s3 sync ./dist s3://my-bucket/app/ --delete
aws s3api put-bucket-versioning --bucket my-bucket --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket my-bucket --lifecycle-configuration file://lifecycle.json
aws s3api get-public-access-block --bucket my-bucket
aws s3api list-multipart-uploads --bucket my-bucket          # orphaned uploads
```

**Gotchas:**
- Deleting in a versioned bucket only adds a delete marker; all versions keep billing until a noncurrent-version lifecycle rule expires them.
- IAM Allow does not help when a bucket policy, BPA, RCP or SCP denies — every layer must permit.
- SSE-KMS objects need `kms:Decrypt` on the key for readers, including cross-account ones.

---

## RDS and Aurora

Full treatment: `deep-dives/rds-aurora-internals.deep-dive.md`

- **RDS** — managed MySQL, PostgreSQL, MariaDB, SQL Server, Oracle, Db2 on EBS; one instance owns its storage.
- **Aurora** — MySQL/PostgreSQL-compatible engine on a shared, distributed storage layer decoupled from compute.

### RDS HA options

| | Multi-AZ instance | Multi-AZ DB cluster | Read Replica |
|---|---|---|---|
| Purpose | HA | HA + read scale | Read scale, DR |
| Standbys | 1, not readable | 2, readable | Up to 15 (engine-dependent) |
| Replication | Synchronous block-level | Semi-synchronous (engine log) | Asynchronous |
| Failover | Automatic, ~60–120 s, DNS flip | Automatic, typically <35 s | Manual promotion |
| Cross-region | No | No | Yes |

### Aurora storage

- **Layout** — cluster volume split into 10 GB protection groups, 6 copies across 3 AZs, auto-grows to 256 TiB (128 TiB on older engine versions).
- **Quorum** — writes need 4/6, reads 3/6; tolerates losing an AZ for writes and an AZ+1 copy for reads.
- **Log is the database** — the writer ships only redo log records to storage; pages are materialized by storage nodes.
- **Replicas** — up to 15, read the same volume; lag typically <100 ms (cache invalidation only).
- **Failover** — promote a replica (priority tiers 0–15), typically ~30 s, mostly DNS/connection time.

| | RDS (EBS) | Aurora |
|---|---|---|
| Storage | EBS per instance, provisioned size | Shared, auto-scaling cluster volume |
| Copies | 1 (2 with Multi-AZ) | 6 across 3 AZs |
| Replica lag | Seconds+ (async replay) | Milliseconds |
| Failover | 60–120 s | ~30 s, faster with RDS Proxy / AWS JDBC wrapper |
| Cross-region | Read replicas | Global Database (<1 s lag, managed switchover/failover) |
| Serverless | No | Serverless v2 (ACU scaling) |
| Cost model | Instance + provisioned GB | Instance + GB used + I/O (or I/O-Optimized) |

### Operations

- **Endpoints** — Aurora: cluster (writer), reader (load-balanced), custom, instance. Apps must use the cluster endpoint for writes.
- **Backups** — automated, PITR retention 1–35 days, ~5-minute granularity; restore always creates a new instance/cluster.
- **RDS Proxy** — connection pooling, faster failover, IAM auth; essential for Lambda → RDS.
- **Parameter groups** — static params need reboot; `pending-reboot` status is easy to miss.
- **Blue/green deployments** — staged major-version upgrade with switchover in about a minute.

```bash
aws rds describe-db-instances --db-instance-identifier mydb \
  --query 'DBInstances[].[DBInstanceStatus,MultiAZ,EngineVersion,PendingModifiedValues]'
aws rds describe-db-clusters --db-cluster-identifier mycluster --query 'DBClusters[].DBClusterMembers'
aws rds failover-db-cluster --db-cluster-identifier mycluster       # game-day test
aws rds describe-events --source-type db-cluster --duration 1440
```

**Gotchas:**
- Apps without connection retry and short DNS TTL caching (JVM default can be infinite) turn a 30 s failover into a long outage.
- Read-your-writes is not guaranteed on replicas; route that read to the writer.
- Aurora auto minor version upgrade and maintenance windows cause restarts — check `PendingMaintenanceActions`.

---

## DynamoDB

Full treatment: `deep-dives/dynamodb-design-patterns.deep-dive.md`

- **Model** — serverless key-value/document store; partition key (hash) decides the physical partition, optional sort key orders items within it.
- **Design method** — list access patterns first, then design keys; single-table design co-locates related entities under one partition key.
- **Limits** — item 400 KB; partition 3,000 RCU / 1,000 WCU / ~10 GB.

| Unit | Definition |
|---|---|
| 1 RCU | 1 strongly consistent read/s of ≤4 KB, or 2 eventually consistent |
| 1 WCU | 1 write/s of ≤1 KB |
| Transactional | 2× the RCU/WCU cost |

### Capacity modes

| | On-demand | Provisioned |
|---|---|---|
| Billing | Per request | Per RCU/WCU-hour |
| Scaling | Instant up to 2× previous peak; beyond that ramps | Auto Scaling (target tracking), lags spikes |
| Best for | Spiky, unknown, low utilization | Steady load, >~30% utilization |
| Switching | To provisioned: any time | To on-demand: up to 4 times per 24 h |

### Indexes

| | LSI | GSI |
|---|---|---|
| Key | Same partition key, different sort key | Any partition/sort key |
| Created | Table creation only | Any time (backfill reads the whole table) |
| Consistency | Strong or eventual | Eventual only |
| Capacity | Shares table capacity | Own capacity; throttled GSI back-pressures base-table writes |
| Limit | 5; 10 GB per item collection | 20 (soft) |

### Patterns

- **Composite sort key** — `ORDER#2026-11-30#123` enables `begins_with` and range queries on hierarchies/time.
- **Sparse index** — GSI on an attribute only some items have (e.g. `open_ticket`) = cheap filtered view.
- **Overloaded GSI** — generic `GSI1PK/GSI1SK` attributes reused by many entity types.
- **Write sharding** — append `#0..N` suffix to a hot key, scatter-gather on read.
- **Streams** — 24 h change log → Lambda for projections, audit, cross-region; Global Tables use it internally.
- **Transactions** — up to 100 items / 4 MB, ACID, double cost; idempotency token valid 10 minutes.
- **TTL** — free expiry of items, deleted typically within days, emits stream records.

```bash
aws dynamodb query --table-name App --key-condition-expression "PK = :pk AND begins_with(SK, :sk)" \
  --expression-attribute-values '{":pk":{"S":"USER#123"},":sk":{"S":"ORDER#"}}' --return-consumed-capacity TOTAL
aws dynamodb describe-continuous-backups --table-name App
aws dynamodb update-continuous-backups --table-name App --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
```

- **Contributor Insights** — finds hot keys by partition key.
- **PITR** — 35-day window, restores to a new table.

**Gotcha:** a hot partition throttles regardless of table-level capacity — adaptive capacity redistributes but cannot exceed 3,000 RCU / 1,000 WCU per partition key. Low-cardinality or "today's date" keys hit this first.

---

## Lambda

Full treatment: `deep-dives/lambda-cold-starts-and-concurrency.deep-dive.md`

- **Model** — function runs in a Firecracker microVM execution environment; one request per environment at a time.
- **Billing** — requests + GB-seconds (1 ms granularity); Arm (Graviton) is cheaper per GB-s.

| Limit | Value |
|---|---|
| Timeout | 30 min max (Managed Instances async / event source: 90 min) |
| Memory | 128 MB – 10,240 MB; CPU scales with memory (~1 vCPU at 1,769 MB, 6 vCPU at max) |
| `/tmp` ephemeral storage | 512 MB default, up to 10 GB |
| Sync payload | 6 MB request / response |
| Deployment package | 50 MB zipped direct, 250 MB unzipped; container image 10 GB |
| Default account concurrency | 1,000 per region (soft) |
| Scale-up rate | 1,000 concurrent executions per function every 10 s |

### Lifecycle and cold starts

```
INIT (cold)                         INVOKE              (frozen)     SHUTDOWN
download code → start runtime  →  handler runs  →  env reused  →  reaped after idle
→ run init code outside handler     (warm path)        for next request
```

| Lever | Effect |
|---|---|
| Runtime choice | Go/Rust/Node/Python cold-start fastest; JVM/.NET slowest without SnapStart |
| SnapStart | Restores from a snapshot of the initialized environment (Java, Python, .NET) |
| Provisioned Concurrency | Pre-initialized environments, no cold starts, billed while idle |
| Smaller package, lazy imports | Shorter INIT |
| Init code outside handler | SDK clients and connections reused across invocations |

### Concurrency

| Type | Effect |
|---|---|
| Unreserved | Shared account pool |
| Reserved | Guarantees and caps a function's concurrency; 0 = disable |
| Provisioned | Warm environments; can be auto-scaled on a schedule or utilization |

- **Throttle** — sync callers get `429 TooManyRequestsException`; async and event-source invokes retry.

### Invocation models

| Model | Sources | Retries | Failure handling |
|---|---|---|---|
| Synchronous | API Gateway, ALB, SDK `invoke` | Caller's job | Error returned to caller |
| Asynchronous | S3, SNS, EventBridge | 2 retries, up to 6 h event age | On-failure destination / DLQ |
| Event source mapping (poll) | SQS, Kinesis, DynamoDB Streams, MSK | Until success or expiry | SQS: redrive to DLQ; streams: bisect batch, max retry, on-failure destination |

```bash
aws lambda get-function-concurrency --function-name my-fn
aws lambda put-provisioned-concurrency-config --function-name my-fn --qualifier live --provisioned-concurrent-executions 20
aws lambda update-function-configuration --function-name my-fn --memory-size 1024 --timeout 30
aws logs tail /aws/lambda/my-fn --follow --filter-pattern "REPORT"     # Init Duration = cold start
```

**Gotchas:**
- VPC-attached functions need NAT or VPC endpoints to reach AWS APIs and the internet.
- Lambda + RDS without RDS Proxy exhausts DB connections at scale-out.
- SQS visibility timeout must be ≥6× the function timeout or messages are redelivered while still processing.

---

## Containers: ECS, EKS, Fargate

Full treatment: `deep-dives/ecs-vs-eks-vs-fargate.deep-dive.md`. See `06-kubernetes` for Kubernetes itself.

> **Key insight:** two orthogonal choices — orchestrator (ECS or EKS) and capacity (EC2 you manage, or Fargate). "ECS vs Fargate" is a category error.

| | ECS | EKS |
|---|---|---|
| API | AWS-proprietary (task definitions, services) | Kubernetes |
| Control plane cost | Free | Per-cluster hourly fee |
| Ecosystem | AWS-native integrations | Helm, operators, CNCF tooling, portability |
| Upgrade burden | None for control plane | Kubernetes minor version every ~14 months of standard support; add-ons |
| IAM per workload | Task role | IRSA / Pod Identity |
| Networking | `awsvpc` ENI per task | VPC CNI: pod IPs from VPC subnets |
| Choose when | AWS-only, small platform team | Multi-cloud skills, rich ecosystem, platform engineering |

### Capacity

| | EC2 (managed node groups / ASG / Karpenter) | Fargate |
|---|---|---|
| Node management | You patch AMIs, scale nodes | None — per-task/pod micro-VM |
| Billing | Instance-hours | vCPU + GB per second of task |
| DaemonSets / privileged | Yes | No DaemonSets (EKS), no privileged, no host access |
| GPU | Yes | No |
| Max size | Instance type | ECS 32 vCPU / 244 GB (ephemeral to 200 GiB); EKS 16 vCPU / 120 GB (175 GiB) |
| Spot | Spot instances | Fargate Spot (ECS only) |
| Fit | Dense packing, GPUs, high utilization | Spiky, small, isolation-first workloads |

### EKS specifics

- **Control plane** — AWS-managed API server and etcd across 3 AZs.
- **Access** — EKS access entries (API) replace the `aws-auth` ConfigMap for mapping IAM to Kubernetes RBAC.
- **VPC CNI** — each pod consumes a VPC IP; max pods per node bounded by ENIs × IPs. Prefix delegation (/28 per slot) raises density; plan large subnets or secondary CIDR (100.64.0.0/10).
- **Node scaling** — Karpenter provisions right-sized nodes from pod requirements; Cluster Autoscaler scales fixed node groups.
- **Auto Mode** — AWS manages nodes, Karpenter, CNI, storage and LB controllers.
- **Load balancers** — AWS Load Balancer Controller: Ingress → ALB, Service `type: LoadBalancer` → NLB, `target-type: ip` for pod-direct.

### ECS specifics

- **Task definition** — containers, CPU/memory, task role vs execution role (execution role pulls images and secrets).
- **Service** — desired count, deployment circuit breaker with rollback, ALB integration.
- **Capacity providers** — map services to Fargate, Fargate Spot or ASGs with managed scaling.
- **Placement (EC2)** — strategies `spread` (AZ), `binpack` (memory/CPU), `random`; constraints `distinctInstance`, `memberOf`.

```bash
aws eks update-kubeconfig --name my-cluster --region eu-west-1
aws eks list-access-entries --cluster-name my-cluster
aws eks list-pod-identity-associations --cluster-name my-cluster
aws ecs describe-services --cluster prod --services api --query 'services[].deployments'
aws ecs describe-tasks --cluster prod --tasks <task-arn> --query 'tasks[].[lastStatus,stoppedReason]'
```

**Gotcha:** EKS pod IP exhaustion looks like pods stuck `ContainerCreating` with CNI "failed to assign an IP address" — the subnet is full, not the node. Size pod subnets for peak pods, not peak nodes.

---

## CloudFront

Full treatment: `deep-dives/cloudfront-and-edge-caching.deep-dive.md`

- **What** — global CDN: 750+ edge locations plus Regional Edge Caches, optional Origin Shield as a single mid-tier.
- **Distribution** — origins (S3, ALB, custom HTTP, API Gateway, Lambda function URL) + ordered cache behaviors (path patterns).
- **Certificates** — ACM certificate must be in `us-east-1`.

```
Viewer → Edge POP ──miss──→ Regional Edge Cache ──miss──→ (Origin Shield) ──→ Origin
          ▲ CloudFront Functions (viewer req/resp)
          ▲ Lambda@Edge (viewer or origin req/resp)
```

### Cache key and policies

- **Cache policy** — what goes into the cache key (headers, cookies, query strings) and TTLs (default 24 h).
- **Origin request policy** — what is forwarded to the origin without being in the key.
- **Hit-ratio rule** — every header/cookie/query string in the key multiplies variants; whitelist only what changes the response.
- **Origin Access Control (OAC)** — S3 origin readable only by the distribution; replaces legacy OAI and supports SSE-KMS.

|                       | CloudFront Functions                                    | Lambda@Edge                                          |
| --------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| Runtime               | JavaScript (restricted)                                 | Node.js, Python                                      |
| Triggers              | Viewer request / response                               | Viewer + origin request / response                   |
| Max duration          | Sub-millisecond                                         | 30 s (viewer and origin)                             |
| Network / body access | One call to a distribution origin, no body              | Yes                                                  |
| Scale / cost          | Millions req/s, cheapest                                | Regional, higher cost                                |
| Use                   | Header rewrite, redirects, URL normalization, JWT check | Auth with lookups, origin selection, body transforms |

### Availability and access control

- **Origin groups** — primary/secondary failover on configured status codes or timeouts; applies to GET/HEAD/OPTIONS only.
- **Signed URLs / signed cookies** — private content authorized at the edge with key groups; cookies for many files.
- **AWS WAF + Shield** — attach WAF web ACL to the distribution; Shield Standard is automatic.
- **Invalidation** — first 1,000 paths/month free; propagation takes minutes. Prefer versioned (hashed) asset filenames.

```bash
aws cloudfront create-invalidation --distribution-id EXXXX --paths "/index.html"
aws cloudfront get-distribution-config --id EXXXX --query 'DistributionConfig.CacheBehaviors'
curl -sI https://cdn.example.com/app.js | grep -iE 'x-cache|age|cache-control'
```

**Gotcha:** forwarding all headers or cookies to the origin ("legacy cache settings: all") turns CloudFront into a pass-through with ~0% hit ratio. Check `CacheHitRate` and the `X-Cache` header before blaming the origin.

---

## Route 53

Full treatment: `deep-dives/route53-and-dns-strategies.deep-dive.md`

- **Hosted zones** — public (internet) and private (associated with VPCs, resolved by the VPC resolver at `.2`/`169.254.169.253`).
- **Split-horizon** — same name in public and private zones; VPC clients get private answers.
- **Cross-account PHZ** — create association authorization in zone account → associate from VPC account.

| Routing policy | Behavior | Typical use |
|---|---|---|
| Simple | One record set, no health checks | Single endpoint |
| Weighted | Split by weight (0–255) | Canary, blue/green, migrations |
| Latency | Lowest measured latency region | Active-active multi-region |
| Failover | Primary/secondary by health check | Active-passive DR |
| Geolocation | By continent/country/state; needs a default | Compliance, localization |
| Geoproximity | By distance with bias | Shift load between regions |
| IP-based | By client CIDR | ISP/partner-specific routing |
| Multivalue answer | Up to 8 healthy records | Simple client-side spread |

### ALIAS vs CNAME

| | ALIAS | CNAME |
|---|---|---|
| Zone apex | Allowed | Not allowed (RFC) |
| Targets | AWS resources (ELB, CloudFront, S3 website, API GW, other records in zone) | Any hostname |
| Query cost | Free for AWS targets | Billed |
| TTL | Target's TTL | Your TTL |
| Health | `EvaluateTargetHealth` | Separate health check |

### Health checks

- **Checkers** — public checkers in 8 AWS regions; endpoint healthy if >18% of checkers report healthy.
- **Timing** — interval 30 s (standard) or 10 s (fast); failure threshold default 3 → ~30–90 s detection.
- **Types** — endpoint (HTTP/HTTPS/TCP, optional string match), calculated (AND/OR of children), CloudWatch alarm-based; private endpoint checks from a source in your VPC (since 2026-11).
- **Total failover time** — detection + record TTL + resolver/client caching; clients ignoring TTL dominate.

### Resolver and hybrid DNS

- **Inbound endpoint** — on-prem resolvers forward to AWS (to resolve PHZs).
- **Outbound endpoint + forwarding rules** — VPC queries for `corp.example.com` forwarded to on-prem; share rules via RAM.
- **DNS Firewall** — allow/deny domain lists for VPC egress DNS.
- **DNSSEC** — KSK backed by a KMS key in `us-east-1`; DS record goes to the registrar.
- **Application Recovery Controller** — routing controls give a manual, data-plane-only failover switch independent of the console.

```bash
aws route53 list-hosted-zones-by-name --dns-name example.com
aws route53 test-dns-answer --hosted-zone-id ZXXXX --record-name api.example.com --record-type A
aws route53 get-health-check-status --health-check-id <id>
dig +short api.example.com @ns-123.awsdns-45.com     # authoritative answer, bypasses caches
```

**Gotcha:** health checks decide which answer Route 53 serves, not when clients switch. Failover speed is bounded by TTLs and misbehaving client caches — Route 53 control-plane actions (record changes) are in `us-east-1`; data-plane health-check failover is the resilient path.

---

## Messaging: SQS, SNS, EventBridge, Kinesis

Full treatment: `deep-dives/eventbridge-sqs-sns-messaging.deep-dive.md`

| | SQS | SNS | EventBridge | Kinesis Data Streams |
|---|---|---|---|---|
| Model | Queue (pull) | Pub/sub topic (push) | Event bus, content routing (push) | Ordered log of shards (pull) |
| Consumers | One logical consumer group | Fanout to many subscribers | Up to 5 targets per rule, many rules | Many independent readers |
| Ordering | FIFO queues per message group | FIFO topics | No | Per shard (partition key) |
| Retention | 4 days default, 14 max | None (deliver or retry) | Archive optional, replay | 24 h default, up to 365 days |
| Replay | No | No | Archive + replay | Yes, by sequence / timestamp |
| Filtering | No (consumer-side) | Filter policies | Rich event patterns | No |
| Throughput | Nearly unlimited (standard) | Very high | Soft quota per region | 1 MB/s or 1,000 rec/s write per shard |
| Use for | Work queues, buffering, decoupling | Fanout, notifications | Integration, SaaS/AWS events, scheduling | Streaming analytics, ordered high-volume events |

### SQS mechanics

- **Standard** — at-least-once, best-effort ordering; consumers must be idempotent.
- **FIFO** — exactly-once processing within a 5-minute dedup window; `MessageGroupId` is the parallelism unit.
- **Visibility timeout** — default 30 s, max 12 h; message reappears if not deleted in time.
- **Long polling** — `WaitTimeSeconds` up to 20 s; cuts empty receives and cost.
- **DLQ** — `maxReceiveCount` in redrive policy; native redrive back to source; DLQ retention must exceed source.

### Patterns

- **Durable fanout** — SNS → multiple SQS queues (each with its own DLQ) → consumers.
- **Claim check** — SQS caps a message at 1 MiB and EventBridge at 1 MB (both raised from 256 KB), SNS at 256 KiB by default (configurable to 1 MiB), Kinesis at 10 MiB per record; store large payloads in S3 and send the pointer.
- **Outbox** — write event to DB table in the same transaction, relay to bus; avoids dual-write loss.
- **EventBridge Scheduler** — one-off and cron schedules (millions), replaces cron instances.
- **Kinesis consumers** — shared throughput 2 MB/s per shard, or enhanced fan-out 2 MB/s per consumer per shard; on-demand mode removes shard planning.

```bash
aws sqs get-queue-attributes --queue-url <url> --attribute-names All
aws sqs start-message-move-task --source-arn <dlq-arn>                # redrive DLQ to source
aws sns list-subscriptions-by-topic --topic-arn <arn>
aws events test-event-pattern --event-pattern file://pattern.json --event file://event.json
aws kinesis describe-stream-summary --stream-name clicks
```

| Alarm | Meaning |
|---|---|
| `ApproximateAgeOfOldestMessage` (SQS) | Consumers falling behind or stuck |
| `ApproximateNumberOfMessagesVisible` on DLQ > 0 | Poison messages |
| `FailedInvocations` (EventBridge rule) | Targets rejecting events |
| `NumberOfNotificationsFailed` (SNS) | Subscriber delivery failing |
| `GetRecords.IteratorAgeMilliseconds` (Kinesis) | Consumer lag |

**Gotcha:** a Lambda subscribed directly to SNS with no DLQ or on-failure destination silently drops events after async retries are exhausted — put SQS between them for anything that must not be lost.

---

## Observability: CloudWatch, X-Ray, CloudTrail, Config

Full treatment: `deep-dives/aws-observability-cloudwatch-xray.deep-dive.md`

| Service | Answers | Data |
|---|---|---|
| CloudWatch Metrics | How is it performing? | Time series per namespace + dimensions |
| CloudWatch Logs | What did it say? | Log groups / streams, Logs Insights queries |
| CloudWatch Alarms | Should someone act? | Metric / metric-math / composite alarms → SNS, ASG, SSM |
| X-Ray / ADOT | Where is the latency or error in the request path? | Traces, segments, service map |
| CloudTrail | Who called which API, when, from where? | Management + data events |
| AWS Config | What did the resource look like, and is it compliant? | Configuration history + rules |
| GuardDuty / Security Hub | Is something malicious or misconfigured? | Threat findings / aggregated posture |

### Metrics

- **Resolution** — standard 60 s; high-resolution down to 1 s (custom metrics, extra cost); EC2 basic monitoring is 5 min.
- **Retention rollup** — 1 s for 3 h, 1 min for 15 days, 5 min for 63 days, 1 h for 15 months.
- **Cardinality** — each unique dimension combination is a billed metric; never put request IDs or user IDs in dimensions.
- **EMF** — Embedded Metric Format: structured log lines that CloudWatch extracts into metrics; no `PutMetricData` throttling.
- **Cross-account observability** — link source accounts to a central monitoring account (OAM).

### Alarms

| Setting | Notes |
|---|---|
| Period × evaluation periods | Detection time; "M out of N" datapoints reduces flapping |
| Missing data treatment | `missing` / `notBreaching` / `breaching` / `ignore` — silent failures need `breaching` |
| Statistic | Percentiles (p99) for latency, `Minimum` for healthy counts, `Sum` for errors |
| Composite alarms | AND/OR of alarms; suppress noise, page on correlated failure |
| Anomaly detection | Band from 2 weeks of history; good for seasonal traffic |

### Logs

- **Default retention** — never expire; set retention per log group or pay forever.
- **Logs Insights** — `fields | filter | stats | sort | limit` pipeline; billed per GB scanned.
- **Metric filters** — log pattern → metric; **subscription filters** — stream to Lambda/Firehose/OpenSearch (5 per log group).
- **Essentials class** (formerly Infrequent Access) — half ingestion price; no metric/subscription filters, Live Tail or EMF.

```sql
fields @timestamp, @message
| filter level = "ERROR"
| stats count(*) as errors by bin(5m), service
| sort errors desc
| limit 20
```

### Tracing

- **X-Ray** — segments (per service) and subsegments (downstream calls); trace header `X-Amzn-Trace-Id`; default sampling 1 req/s + 5%.
- **ADOT** — AWS Distro for OpenTelemetry; vendor-neutral SDKs/collector exporting to X-Ray, CloudWatch, or any OTLP backend. Prefer it for new code.

### Audit and config

- **CloudTrail Event history** — 90 days of management events, free, per region.
- **Organization trail** — all accounts and regions to the log-archive bucket; enable log file validation.
- **Data events** — S3 object and Lambda invoke level; high volume, selective enablement.
- **CloudTrail Lake** — SQL over events with long retention; closed to new customers since 2026-05-31.
- **AWS Config** — recorder + managed/custom rules + conformance packs; aggregator in the audit account.

```bash
aws logs describe-log-groups --query 'logGroups[?!retentionInDays].[logGroupName,storedBytes]' --output table
aws logs put-retention-policy --log-group-name /app/api --retention-in-days 30
aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=DeleteBucket --max-results 20
aws configservice get-resource-config-history --resource-type AWS::EC2::SecurityGroup --resource-id sg-xxxx
aws cloudwatch describe-alarms --state-value ALARM
```

**Gotcha:** CloudWatch metrics and logs are regional and account-scoped — a multi-account estate has no single pane until cross-account observability is linked. Alarms with `notBreaching` missing-data treatment stay green when the emitter dies.

---

## KMS and Secrets

- **KMS** — regional HSM-backed key service; keys never leave KMS in plaintext; every use is a CloudTrail event.
- **Envelope encryption** — KMS generates a data key (`GenerateDataKey`); data encrypted locally with it; encrypted data key stored next to data. Direct `Encrypt` is limited to 4 KB.

| Key type | Who controls policy | Rotation | Cost | Cross-account use |
|---|---|---|---|---|
| AWS owned | AWS | AWS | Free | No visibility |
| AWS managed (`aws/s3`, `aws/ebs`) | AWS | Automatic yearly | Free storage, per-request | No — cannot edit key policy |
| Customer managed (CMK) | You (key policy) | Optional automatic, 90–2,560 days | Monthly per key + requests | Yes, via key policy + grants |
| Multi-Region key | You | Same as CMK | Per replica | Replicas share key material across regions |

### Key policy and access

- **Key policy is mandatory** — default policy delegates to the account root, letting IAM policies grant access; without it IAM cannot grant use.
- **Grants** — temporary, programmatic delegation (used by EBS, RDS when attaching encrypted volumes).
- **Deletion** — scheduled, 7–30 day waiting period; disable first and watch CloudTrail for usage.
- **Quotas** — shared per-region request rate across cryptographic operations; high-volume S3 SSE-KMS throttles without S3 Bucket Keys.

### Secrets storage

| | Secrets Manager | SSM Parameter Store |
|---|---|---|
| Purpose | Secrets with rotation | Config + secrets (`SecureString`) |
| Rotation | Built-in via Lambda; managed for RDS/Aurora/Redshift | None built-in |
| Cross-region replication | Yes | No |
| Size | 64 KB | 4 KB standard, 8 KB advanced |
| Cost | Per secret per month + API calls | Standard tier free |
| Resource policy / cross-account | Yes | Advanced tier sharing via RAM |
| Use for | DB credentials, API keys needing rotation | Feature flags, endpoints, low-churn secrets |

```bash
aws kms describe-key --key-id alias/app --query 'KeyMetadata.[KeyState,KeyManager,MultiRegion]'
aws kms get-key-policy --key-id alias/app --policy-name default
aws kms get-key-rotation-status --key-id alias/app
aws secretsmanager describe-secret --secret-id prod/db --query '[RotationEnabled,LastRotatedDate]'
aws secretsmanager get-secret-value --secret-id prod/db --query SecretString --output text
```

**Gotcha:** KMS is the dependency that breaks DR — encrypted snapshots, backups and replicated S3 objects are unusable in another region or account without a key there and a key policy that allows it. Multi-Region keys must be created as such; a single-region key cannot be converted.

---

## Disaster Recovery

Full treatment: `deep-dives/aws-disaster-recovery-patterns.deep-dive.md`

- **RPO** — maximum acceptable data loss (time since last recoverable point).
- **RTO** — maximum acceptable time to restore service.
- **Rule** — derive both from business impact (revenue/minute, regulatory) before picking architecture; cost rises steeply as both approach zero.

| Strategy | Standby region state | RPO | RTO | Relative cost | Failover action |
|---|---|---|---|---|---|
| Backup & Restore | Backups only (AWS Backup copies, snapshots, IaC) | Hours | Hours – a day | Low | Provision everything from IaC, restore data |
| Pilot Light | Data replicated live; compute off or minimal | Seconds – minutes | Tens of minutes – hours | Medium | Start/scale compute, promote DB, switch DNS |
| Warm Standby | Full stack running at reduced capacity | Seconds | Minutes | High | Scale up, promote DB, shift traffic |
| Multi-Site Active-Active | Full capacity, serving traffic | Near zero | Near zero | Highest (~2× prod) | Stop routing to the failed region |

### Data replication per store

| Store | Cross-region mechanism | Typical lag / RPO |
|---|---|---|
| Aurora | Global Database (read-only secondary regions) | ~100 ms – 1 s; managed failover <1 min |
| RDS | Cross-region read replica, cross-region automated backups | Seconds – minutes |
| DynamoDB | Global Tables (multi-active) | <1 s typical |
| S3 | CRR (+ RTC for 15-min SLA) | Minutes; no SLA without RTC |
| EBS / EC2 | Snapshot copy, AWS Backup cross-region copy | Snapshot interval |
| EFS | EFS replication | ~15 min |
| Secrets / keys | Secrets Manager replication, KMS Multi-Region keys | Near real-time |

### Building blocks

- **AWS Backup** — central plans across services, cross-account/region copies, Vault Lock (compliance mode = immutable, ransomware control).
- **IaC** — the standby region must be reproducible from code; the IaC state backend itself is a DR dependency.
- **Traffic failover** — Route 53 failover/latency records, ARC routing controls, Global Accelerator (~30 s failover without DNS caching).
- **Quota parity** — the DR region needs the same raised quotas (vCPU, IPs, Lambda concurrency) before the event.
- **Testing** — tabletop → component restore → region failover game day; measure actual RPO/RTO; plan and test failback.
- **AWS FIS** — Fault Injection Service for scripted AZ/instance/API fault experiments.

```bash
aws backup list-recovery-points-by-backup-vault --backup-vault-name prod-vault --max-results 10
aws backup describe-backup-vault --backup-vault-name prod-vault --query '[Locked,MinRetentionDays]'
aws rds describe-global-clusters --query 'GlobalClusters[].GlobalClusterMembers'
aws s3api get-bucket-replication --bucket my-bucket
```

> **Key insight:** a backup that has never been restored is a hypothesis. The strongest predictor of a failed DR invocation is how long ago it was last tested — schedule quarterly game days with measured RTO/RPO.

**Gotcha:** replication faithfully copies corruption and deletes. Region-level replication covers region loss; only point-in-time backups with immutable retention cover bad deploys and ransomware — you need both.

---

## Well-Architected Framework

Full treatment: `deep-dives/aws-well-architected-review.deep-dive.md`

- **What** — a set of pillar questions and best practices used to review a workload; output is a list of risks, not a certificate.
- **WA Tool** — console tool recording answers per workload, lenses (Serverless, SaaS, Financial Services, Container Build), milestones.
- **Risk levels** — HRI (high-risk issue) and MRI (medium-risk issue) per question.

| Pillar | Core question | Typical high-risk finding |
|---|---|---|
| Operational Excellence | Can you run, observe and change it safely? | No runbooks; alarms nobody owns; manual deploys |
| Security | Are identities, data and infrastructure protected and audited? | Long-lived access keys; `Action: *` policies; GuardDuty findings unread |
| Reliability | Does it recover from failure and handle demand? | Single-AZ components; untested restores; no quota headroom |
| Performance Efficiency | Are resources the right type and size for the load? | Never-revisited instance types; no load testing |
| Cost Optimization | Are you paying only for value delivered? | No tagging/allocation; idle resources; no Savings Plans |
| Sustainability | Is resource use minimized for the outcome? | Overprovisioning; no Graviton; data kept forever |

### Running a review

1. Scope one workload, with the owning engineers and someone who carries the pager.
2. Collect evidence before the session (IAM credential report, quotas, backup jobs, tag coverage, alarms).
3. Walk pillars, asking for evidence ("show me the last restore") not intent ("we have backups").
4. Classify findings HRI/MRI, score risk × effort, convert to backlog items with owners.
5. Re-review on a cadence (milestone) or after major architecture change.

```bash
aws iam generate-credential-report && aws iam get-credential-report --query Content --output text | base64 -d
aws service-quotas list-service-quotas --service-code ec2 --query 'Quotas[?QuotaName==`Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances`]'
aws resourcegroupstaggingapi get-resources --tag-filters Key=cost-center --query 'length(ResourceTagMappingList)'
aws wellarchitected list-workloads
```

**Gotcha:** a review answered from memory produces theatre — every "yes" should be backed by a command output or a dated artifact, and HRIs without owners and dates are not findings, they are trivia.

---

## Cost Levers

See `20-finops-cost-optimization` for the full discipline — allocation, tagging, the Inform/Optimize/Operate lifecycle.

| Lever | Typical saving | Mechanism | Watch out for |
|---|---|---|---|
| Savings Plans / RIs | 30–72% on steady compute | 1–3 yr commitment | Commit to the trough, not the peak |
| Spot | up to 90% | Spare capacity, 2-min interruption | Needs diversified, stateless workloads |
| Graviton (Arm) | ~20% price-performance | `*g` instance families, Lambda Arm | Multi-arch images |
| Right-sizing | Varies, often 20–40% | Compute Optimizer, utilization data | Memory metrics need the CloudWatch agent |
| Schedules | ~65% for 9×5 non-prod | Stop dev/test out of hours | Stateful dependencies on restart |
| gp2 → gp3 | ~20% on EBS | In-place `modify-volume` | Re-check IOPS needs of large gp2 volumes |
| S3 lifecycle / Intelligent-Tiering | 40–95% on cold data | Tier aging data | Minimum-duration and transition fees |
| Gateway endpoints | All NAT processing for S3/DynamoDB | Free route-table endpoints | Endpoint policies can block access |
| Log retention | Linear with storage | Retention per log group, IA class | Compliance retention requirements |
| Data transfer design | Often the surprise line | Same-AZ traffic, CloudFront egress, PrivateLink | Cross-AZ is billed both directions |
| Orphan cleanup | Small but continuous | Unattached EBS, old snapshots, idle EIPs/LBs | Snapshots backing AMIs |

### Data transfer

| Path | Billed? |
|---|---|
| Inbound from internet | Free |
| Within one AZ (private IP) | Free |
| Cross-AZ in a region | Yes, each direction |
| Through NAT Gateway | NAT processing per GB + normal transfer |
| Cross-region | Yes, per GB |
| Out to internet | Yes, tiered; CloudFront egress usually cheaper |
| Public IPv4 address | Hourly per address (since 2024), including in-use |

```bash
aws ce get-cost-and-usage --time-period Start=2026-11-01,End=2026-11-30 --granularity MONTHLY \
  --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE
aws ce get-savings-plans-coverage --time-period Start=2026-11-01,End=2026-11-30
aws compute-optimizer get-ec2-instance-recommendations --max-results 20
aws ec2 describe-volumes --filters Name=status,Values=available --query 'Volumes[].[VolumeId,Size,CreateTime]'
```

**Gotcha:** `BlendedCost` averages RI/SP rates across an organization and hides who benefits — use unblended or amortized cost for showback, and CUR (Cost and Usage Report) for anything beyond service-level totals.

---

## Service Quotas and Limits

- **Soft quota** — default, raisable via Service Quotas console/API or support case; some increases take days.
- **Hard limit** — fixed by design (Lambda 30 min, DynamoDB item 400 KB, SQS 1 MiB message).
- **Scope** — almost all quotas are per account per region; DR and new regions start at defaults.
- **API rate limits** — per-account throttling on control-plane APIs (`ThrottlingException`, `RequestLimitExceeded`); use SDK retries with backoff and jitter.

| Quota | Default | Notes |
|---|---|---|
| VPCs per region | 5 | Soft |
| Elastic IPs per region | 5 | Soft |
| On-Demand instances | vCPU-based per family group | Most common "ASG did not scale" cause |
| Spot instances | vCPU-based | Separate from On-Demand |
| Security groups per ENI | 5 | Soft, up to 16 |
| Rules per security group | 60 in + 60 out | Soft; product with SGs per ENI is capped |
| Route table routes | 500 | Soft, up to 1,000 |
| IAM roles per account | 1,000 | Soft |
| Managed policies per role | 20 | Soft, up to 25 |
| S3 buckets per account | 10,000 | Soft |
| Lambda concurrent executions | 1,000 per region | Soft |
| EKS clusters per region | 100 | Soft |
| CloudWatch `PutMetricData` | 500 TPS default | Use EMF to avoid |

```bash
aws service-quotas list-service-quotas --service-code ec2 --query 'Quotas[].[QuotaName,Value]' --output table
aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384
aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-1216C47A --desired-value 512
aws service-quotas list-requested-service-quota-change-history --service-code ec2
```

- **Monitor** — many quotas publish `AWS/Usage` metrics; alarm with metric math `usage / SERVICE_QUOTA(usage) > 0.8`.

**Gotcha:** quota increases are not inherited by new accounts or regions — an account vended yesterday or a DR region invoked today runs at defaults until someone raises them. Use Service Quotas request templates in Organizations to apply increases to new accounts automatically.

---

## Common Production Failure Patterns

| Pattern | Symptom | Root cause | Prevention |
|---|---|---|---|
| IMDSv1 SSRF credential theft | Role credentials used from unknown IPs (GuardDuty finding) | App fetches `169.254.169.254/.../security-credentials/` on attacker's behalf | Enforce IMDSv2 (`--http-tokens required`), declarative policy |
| Single NAT Gateway | All AZs lose egress when one AZ fails; high cross-AZ bill | One NAT shared by every private subnet | One NAT per AZ, per-AZ route tables |
| NAT port exhaustion | Intermittent outbound timeouts to one API | >55k connections to one destination | Connection pooling, more NAT IPs, VPC endpoints |
| ALB keep-alive 502s | Low, intermittent 502s, worse at low traffic | Backend keep-alive < ALB idle timeout | Backend keep-alive > ALB idle timeout |
| ASG vs ELB health mismatch | LB routes nowhere, ASG reports healthy | ASG health check type `EC2` | Health check type `ELB` with grace period |
| Unscaled ASG | Desired rises, no instances launch | vCPU quota, `InsufficientInstanceCapacity`, bad template | Quota alarms, multiple types/AZs, read scaling activities |
| RDS/Aurora failover blindness | Minutes of errors after a 30–120 s failover | No retries, DNS cached forever, pinned connections | Retries, short DNS TTL, RDS Proxy / smart driver |
| DynamoDB hot partition | Throttling with spare table capacity | Low-cardinality or time-based partition key | Key redesign, write sharding, Contributor Insights |
| GSI back-pressure | Base-table writes throttled | Under-provisioned GSI | GSI capacity ≥ base write rate, on-demand |
| SQS duplicate processing | Same message handled multiple times | Visibility timeout < processing time | Visibility ≥ 6× function timeout, idempotent consumers |
| Lambda connection storm | DB `too many connections` on burst | Each environment opens its own connection | RDS Proxy, reserved concurrency cap |
| EKS IP exhaustion | Pods stuck `ContainerCreating` | Pod subnets full (VPC CNI) | Prefix delegation, secondary CIDR, larger subnets |
| Cross-account trust too broad | Unintended role assumption found in audit | Trust policy trusts `:root` of an account | Trust specific role ARNs, `ExternalId`, `PrincipalOrgID` |
| SCP region-deny breaks global services | IAM/Route 53/CloudFront calls fail | `aws:RequestedRegion` deny without exemptions | `NotAction` exemptions for global services |
| KMS-blocked DR restore | Snapshots/backups unusable in DR region | No usable key in the DR region, missing key policy | Destination-region or Multi-Region keys, cross-account key policy tested |
| Never-expiring logs | CloudWatch Logs dominates the bill | Default retention never expire | Org-wide retention policy |
| Versioned bucket cost creep | "Empty" bucket still costs money | Noncurrent versions and delete markers retained | Noncurrent-version expiration lifecycle |
| SG reference sprawl | Change in one team's SG breaks another's access | SGs referencing SGs across teams/accounts | Ownership tags, prefix lists, review referenced SGs before edits |
| One-way TGW path | SYN leaves, SYN/ACK never returns | Missing return route in TGW or egress VPC | Reachability Analyzer, symmetric route review |

> **Key insight:** most AWS outages in practice are not AWS failures — they are defaults left unexamined (retention, health check type, keep-alive, quotas, single NAT). A pre-production checklist of these defaults prevents more incidents than any multi-region design.

**Gotcha:** the AWS Health Dashboard reports AWS-side events per account — check `aws health describe-events` (Business/Enterprise support) before spending an hour proving your own config is at fault, and the reverse before blaming AWS.
