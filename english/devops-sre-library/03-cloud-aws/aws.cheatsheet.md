# AWS — Cheatsheet

## Organizations and IAM

| Item | Key fact |
|---|---|
| SCP | Caps principals incl. root; never grants; not on management account |
| RCP | Caps access to your resources (S3, KMS, STS, SQS, Secrets Manager, DynamoDB, ECR, …) |
| Explicit Deny | Always wins, any policy type |
| Same account | Identity OR resource policy Allow suffices |
| Cross account | Identity Allow (source) AND resource Allow (target) |
| KMS | Key policy must allow — IAM alone never enough |
| Boundary / session policy | Intersect — cap, never grant |
| Role creds | STS, 15 min – 12 h |
| IRSA | OIDC + `AssumeRoleWithWebIdentity`, `sub = system:serviceaccount:<ns>:<sa>` |
| EKS Pod Identity | Agent + association, principal `pods.eks.amazonaws.com` |
| `iam:PassRole` | Escalation vector — scope ARNs + `iam:PassedToService` |
| `ExternalId` / `aws:PrincipalOrgID` | Confused deputy / allow whole org |
| Region-deny SCP | Exempt IAM, STS, Route 53, CloudFront, Organizations |

## Networking

| Item | Key fact |
|---|---|
| Subnet | AZ-scoped, 5 reserved IPs |
| Public subnet | Route `0/0 → igw` |
| NAT Gateway | Per AZ (or regional mode); 5→100 Gbps; ~55k conns per destination |
| Gateway endpoint | S3/DynamoDB, free |
| Interface endpoint | ENI, hourly/AZ + per GB, reachable from on-prem |
| Peering | Non-transitive, no overlapping CIDR |
| TGW association / propagation | Which table it reads / which tables learn its CIDR |
| TGW `0/0` | Reaches an attachment, not the internet |
| Appliance mode | Symmetric AZ for stateful inspection |
| PrivateLink | NLB-fronted service, overlapping CIDR OK |
| VPN / DX | 1.25 Gbps per tunnel (large: 5 Gbps) / 50 Mbps – 400 Gbps, unencrypted by default |

## Security Group vs NACL

| | SG | NACL |
|---|---|---|
| Scope / state | ENI, stateful | Subnet, stateless |
| Rules | Allow only, all evaluated | Allow + Deny, numbered first match |
| Return traffic | Automatic | Ephemeral 1024–65535 rule |

## EC2 and EBS

| Item | Key fact |
|---|---|
| t / m / c / r | Burstable / ~4 / ~2 / ~8 GiB per vCPU |
| i, d / g, p | Local NVMe / GPU; suffix `g` = Graviton |
| Compute SP / Instance SP / Spot | ~66% / ~72% / ~90% (2-min notice) |
| Capacity guarantee | ODCR or zonal RI only — SPs are discounts |
| System / instance check fail | Host (stop/start) / guest OS (yours) |
| IMDSv2 | `--http-tokens required`, hop limit 2 for containers |
| gp3 | 3,000 IOPS + 125 MiB/s at any size |
| gp2 | 3 IOPS/GiB with burst credits — migrate to gp3 |
| io2 Block Express | 256K IOPS, 99.999%, Multi-Attach |
| st1 / sc1 | 500 / 250 MiB/s HDD, no boot |
| EBS scope | One AZ; move via snapshot |
| `modify-volume` | Online, up to 4× per rolling 24 h |

## ELB

| | ALB | NLB | GWLB |
|---|---|---|---|
| Layer | 7 | 4 | 3 (GENEVE 6081) |
| Static IP | No | Yes, per AZ | No |
| Source IP | `X-Forwarded-For` | Preserved / PPv2 | Preserved |
| Cross-zone | On, free | Off, billed | Off |
| Idle timeout | 60 s | 350 s default (TCP 60–6000) | 350 s |

| Item | Value |
|---|---|
| HC interval / timeout / unhealthy / healthy | 30 s / 5 s / 2 / 5 |
| Deregistration delay | 300 s |
| All targets unhealthy | Fails open |
| 502 / 503 / 504 / 460 | Keep-alive race / no healthy targets / target timeout / client closed |
| Keep-alive rule | Backend > ALB idle timeout |

## Auto Scaling

| Item | Key fact |
|---|---|
| Policies | Target tracking (default), step, scheduled, predictive |
| Cooldown / grace / hook heartbeat | 300 s / 300 s / 3,600 s |
| Behind LB | Health check type `ELB` |
| Instance refresh | Rolling, MinHealthy %, auto-rollback |
| Spot | `price-capacity-optimized`, ≥10 types, Capacity Rebalancing |
| First debug step | `describe-scaling-activities` |

## S3

| Class | AZs | Retrieval | Min duration |
|---|---|---|---|
| Standard / Intelligent-Tiering | ≥3 | ms | None |
| Standard-IA / One Zone-IA | ≥3 / 1 | ms + fee | 30 d |
| Express One Zone | 1 | single-digit ms | None |
| Glacier Instant | ≥3 | ms + fee | 90 d |
| Glacier Flexible | ≥3 | min – 12 h | 90 d |
| Glacier Deep Archive | ≥3 | 12 – 48 h | 180 d |

| Item | Value |
|---|---|
| Durability / consistency | 11 nines / strong read-after-write |
| Object / multipart | 50 TB / required >5 GB, 10,000 parts |
| Request rate | 3,500 write / 11,000 read per s per prefix |
| New-bucket defaults | BPA on, ACLs off, SSE-S3 on |
| Replication | New objects only; RTC = 15 min SLA |
| Lifecycle must-have | Abort incomplete MPU, noncurrent expiry |

## Databases

| | RDS | Aurora |
|---|---|---|
| Storage | EBS per instance | 6 copies / 3 AZs, to 256 TiB |
| Quorum | — | Write 4/6, read 3/6 |
| Replicas / lag | Async, seconds | Up to 15, ms |
| Failover | Multi-AZ ~60–120 s (cluster <35 s) | ~30 s |
| Cross-region | Read replica | Global Database <1 s |
| PITR | 1–35 d, ~5 min | 1–35 d |

| DynamoDB | Value |
|---|---|
| Item / partition | 400 KB / 3,000 RCU, 1,000 WCU, ~10 GB |
| RCU / WCU | 4 KB strong read (2 eventual) / 1 KB write per s |
| Transactions | 2× cost, 100 items / 4 MB |
| LSI / GSI | 5, creation-time, 10 GB collection / 20, eventual, own capacity |
| To on-demand / Streams / PITR | 4 per 24 h / 24 h / 35 d |

## Lambda and Containers

| Item | Value |
|---|---|
| Lambda timeout / memory | 30 min / 128 MB – 10,240 MB (6 vCPU max) |
| `/tmp` / sync payload | 10 GB max / 6 MB |
| Concurrency / scale rate | 1,000 per region / 1,000 per function per 10 s |
| Async retries | 2, event age up to 6 h |
| SQS visibility for Lambda | ≥6× function timeout |
| Cold-start fixes | SnapStart, Provisioned Concurrency, init outside handler |
| ECS vs EKS | Free control plane vs hourly; task role vs IRSA / Pod Identity |
| Fargate limits | No DaemonSets / privileged / GPU; ECS 32 vCPU / 244 GB, EKS 16 / 120 |
| EKS IAM mapping | Access entries, not `aws-auth` |
| EKS pod IPs | VPC CNI; prefix delegation, secondary CIDR |

## Edge and DNS

| Item | Key fact |
|---|---|
| CloudFront ACM cert | `us-east-1` |
| Default TTL / free invalidations | 24 h / 1,000 paths per month |
| S3 origin lock-down | OAC (replaces OAI) |
| Origin failover | GET/HEAD/OPTIONS only |
| Functions vs Lambda@Edge | Viewer, sub-ms, one origin call vs 30 s, any network |
| Route 53 health check | 30 s / 10 s fast, threshold 3, >18% of checkers (8 regions) |
| ALIAS vs CNAME | Apex OK, free vs no apex, billed |
| Private endpoint health | Private endpoint health check (VPC source) or CloudWatch-alarm check |
| DNSSEC KSK | KMS in `us-east-1` |

| Routing policy | Use |
|---|---|
| Simple / Multivalue | Single endpoint / up to 8 healthy records |
| Weighted | Canary, migration |
| Latency | Active-active regions |
| Failover | Active-passive DR |
| Geolocation / Geoproximity / IP-based | Compliance / distance bias / client CIDR |

## Messaging

| | SQS | SNS | EventBridge | Kinesis |
|---|---|---|---|---|
| Model | Pull queue | Push fanout | Routed bus | Ordered shards |
| Ordering | FIFO group | FIFO topic | No | Per shard |
| Retention | 4 d default, 14 max | None | Archive | 24 h – 365 d |
| Replay | No | No | Yes | Yes |
| Max message | 1 MiB | 256 KiB (to 1 MiB) | 1 MB | 10 MiB |

| Item | Value |
|---|---|
| SQS visibility default / max | 30 s / 12 h |
| Long poll / FIFO dedup | 20 s / 5 min |
| Kinesis shard | 1 MB/s or 1,000 rec/s in, 2 MB/s out |
| EventBridge targets per rule | 5 |

## Observability, KMS, Secrets

| Item | Value |
|---|---|
| Metric resolution | 60 s standard, 1 s high-res, EC2 basic 5 min |
| Metric rollup | 1 s→3 h, 1 m→15 d, 5 m→63 d, 1 h→15 mo |
| Log default retention | Never expire |
| Silent-failure alarm | Missing data = `breaching` |
| X-Ray sampling | 1 req/s + 5% |
| CloudTrail Event history | 90 d management events |
| KMS key types | AWS owned / AWS managed (yearly) / customer managed (90–2,560 d) |
| KMS `Encrypt` / deletion | 4 KB / 7–30 d window |
| Multi-Region key | Create as MRK — not convertible |
| Secrets Manager vs Parameter Store | Rotation, replication, 64 KB vs none, 4/8 KB, free tier |

## DR

| Strategy | RPO | RTO | Cost |
|---|---|---|---|
| Backup & Restore | Hours | Hours – day | Low |
| Pilot Light | Seconds – min | Tens of min – hours | Medium |
| Warm Standby | Seconds | Minutes | High |
| Active-Active | ~0 | ~0 | Highest |

| Store | Mechanism / lag |
|---|---|
| Aurora / DynamoDB | Global Database ~100 ms – 1 s / Global Tables <1 s |
| S3 / EFS | CRR (15 min with RTC) / ~15 min |
| Traffic | Route 53 failover, ARC, Global Accelerator ~30 s |
| Immutable backups | Backup Vault Lock |

## Well-Architected and Cost

| Pillar | Typical HRI |
|---|---|
| Operational Excellence | No runbooks, unowned alarms |
| Security | Old access keys, `Action: *` |
| Reliability | Single-AZ, untested restore, no quota headroom |
| Performance Efficiency | Never-revisited instance types |
| Cost Optimization | No tagging, idle resources |
| Sustainability | Overprovisioning, data kept forever |

| Lever / path | Fact |
|---|---|
| SP / Spot / Graviton | 30–72% / up to 90% / ~20% |
| Non-prod schedules / gp3 | ~65% / ~20% |
| Gateway endpoints | Remove NAT fees for S3/DynamoDB |
| Cross-AZ transfer | Billed both directions |
| Public IPv4 | Hourly per address |

## Default Quotas

| Quota | Default |
|---|---|
| VPCs / EIPs per region | 5 / 5 |
| SGs per ENI / rules per SG | 5 / 60 in + 60 out |
| Routes per table | 500 (to 1,000) |
| IAM roles / S3 buckets | 1,000 / 10,000 |
| Lambda concurrency / EKS clusters | 1,000 / 100 |
| On-Demand / Spot | vCPU-based per family group |

## Failure Patterns

| Symptom | Likely cause |
|---|---|
| Intermittent low-rate 502s | Backend keep-alive < ALB idle timeout |
| ASG healthy, LB routes nowhere | ASG health check type `EC2` |
| ASG does not scale | vCPU quota / capacity / bad template |
| All AZs lose egress | Single NAT Gateway |
| DynamoDB throttles with spare capacity | Hot partition / GSI back-pressure |
| SQS messages processed twice | Visibility < processing time |
| DB `too many connections` on burst | Lambda without RDS Proxy |
| Pods stuck `ContainerCreating` | EKS subnet IP exhaustion |
| DR restore fails | Single-region KMS key |
| SYN out, no SYN/ACK | Missing TGW return route |
| t3 slows under sustained load | CPU credits exhausted |

## Commands

| Command | Purpose |
|---|---|
| `aws sts get-caller-identity` | Who am I |
| `aws iam simulate-principal-policy` | Test a permission |
| `aws ec2 create-network-insights-path` | Reachability Analyzer |
| `aws elbv2 describe-target-health` | Target state + reason |
| `aws autoscaling describe-scaling-activities` | Why ASG did/didn't scale |
| `aws dynamodb query --return-consumed-capacity TOTAL` | Real query cost |
| `aws sqs start-message-move-task` | Redrive DLQ |
| `aws cloudtrail lookup-events` | Who called an API |
| `aws service-quotas request-service-quota-increase` | Raise a quota |
| `aws ce get-cost-and-usage` | Cost Explorer |
