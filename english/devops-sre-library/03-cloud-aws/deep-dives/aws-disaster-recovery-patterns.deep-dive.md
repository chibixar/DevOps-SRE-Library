# Deep Dive: AWS Disaster Recovery Patterns

> **Scope:** region-level and account-level disaster recovery on AWS. Database-agnostic backup
> theory is in `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`;
> active-active application architecture is in
> `15-architecture-patterns/deep-dives/multi-region-active-active-architecture.deep-dive.md`;
> the DNS failover mechanics referenced throughout are in
> `03-cloud-aws/deep-dives/route53-and-dns-strategies.deep-dive.md`.

---

## Table of Contents

- [RPO and RTO: Define Them Before Anything Else](#rpo-and-rto-define-them-before-anything-else)
- [The Four Strategies](#the-four-strategies)
- [Data Replication Per Data Store](#data-replication-per-data-store)
- [Infrastructure Reproducibility](#infrastructure-reproducibility)
- [DNS and Traffic Failover](#dns-and-traffic-failover)
- [Backup Services and Point-in-Time Recovery](#backup-services-and-point-in-time-recovery)
- [DR Testing and Game Days](#dr-testing-and-game-days)
- [Worked Example: RPO/RTO for a 3-Tier Architecture](#worked-example-rporto-for-a-3-tier-architecture)
- [Operational Reference](#operational-reference)

---

## RPO and RTO: Define Them Before Anything Else

| Term | Definition | The question it answers |
|---|---|---|
| **RPO** — Recovery Point Objective | Maximum acceptable **data loss**, measured in time | "How much work can we afford to lose?" |
| **RTO** — Recovery Time Objective | Maximum acceptable **downtime** | "How long can we be unavailable?" |
| **RCO** — Recovery Consistency Objective | Acceptable cross-service inconsistency after recovery | "Can the order exist without its payment record?" |

```
        DISASTER
            |
  <---------+--------->
   RPO              RTO
 (data loss)     (downtime)
    |                |
 last good        service
 recovery         restored
   point
```

### The discipline

1. **RPO/RTO are business decisions, not engineering ones.** Engineering states what each tier costs; the business picks.
2. **They are per-workload, not per-company.** A payments ledger and a marketing site do not share an RPO.
3. **"Zero" is not an answer.** True RPO=0 requires synchronous cross-region replication, which means every write pays the inter-region round trip — ~70 ms eu-west-1↔us-east-1. Almost no system survives that latency budget.
4. **The stated RPO/RTO must be *tested*, not asserted.** An untested DR plan has an RTO of "unknown" by definition.

> **Key insight:** the RPO floor is set by the **slowest-replicating data store in the dependency graph**, and the RTO floor by the **longest sequential step in the recovery runbook**. Both are determined by a single worst element, not an average. Teams routinely quote the RPO of their primary database and forget the S3 bucket replicating at 15-minute lag or the Secrets Manager secret that exists in only one region.

**Gotcha:** an RTO that excludes **decision time** is fiction. Real recovery is `detect → page → assemble → diagnose → decide to fail over → execute → verify`. The technical execution is often the shortest segment. A runbook claiming a 20-minute RTO where the failover decision requires a VP's approval has a real RTO measured in hours. Measure RTO from the start of the incident, not from the moment someone types the first command.

---

## The Four Strategies

| | **Backup & Restore** | **Pilot Light** | **Warm Standby** | **Multi-Site Active-Active** |
|---|---|---|---|---|
| **RPO** | Hours (last backup) | Minutes (async replication) | Seconds–minutes | Near-zero to seconds |
| **RTO** | **Hours to days** | **Tens of minutes to hours** | **Minutes** | **Near-zero to minutes** |
| What runs in DR region | Nothing — backups only | **Data replicating; compute off/minimal** | **Scaled-down but running** full stack | **Full production capacity**, serving traffic |
| Databases in DR | Snapshots in S3 | **Running replica** | Running replica | Active, bidirectional or multi-writer |
| Compute in DR | Not provisioned | AMIs/images ready, ASG at 0, or definitions only | ASG at minimum (1–2 instances) | Full fleet |
| Load balancer in DR | No | Usually not | **Yes, running** | Yes, receiving traffic |
| Scale-up needed at failover | Everything | Everything compute | **Horizontal scale only** | **None** |
| Relative monthly cost | **~5%** of prod | ~15–25% | ~50–70% | **~200%+** |
| Failover triggers | Manual, long runbook | Semi-automated | Mostly automated | Automatic (health-check/DNS/anycast) |
| Is it tested in practice? | Rarely — restores are slow | Occasionally | Regularly feasible | **Continuously, by serving real traffic** |
| Typical fit | Dev/test, archives, low-criticality internal tools | Internal business apps, batch systems | Customer-facing revenue systems | Payments, trading, critical APIs, global products |

### Backup & Restore

```
REGION A (prod)                      REGION B (DR)
  EC2 / ECS / RDS                      (nothing running)
       |
   AWS Backup ------> Backup vault ------> copied vault
   snapshots          (region A)           (region B)
       |
   S3 data --------> CRR ---------------> S3 bucket
```

**Recovery procedure:** provision the VPC → restore the RDS snapshot → launch compute → restore S3/config → repoint DNS → validate.

The RTO is dominated by the **restore**, not by the IaC apply:

| Restore operation | Realistic duration |
|---|---|
| Terraform apply for a full VPC + ALB + ASG + RDS | 20–40 min |
| RDS snapshot restore, 500 GB | **30–60 min** |
| RDS restore + first-touch EBS warm-up penalty | Degraded IO for **hours** afterward unless Fast Snapshot Restore is enabled |
| Aurora snapshot restore, 500 GB | 15–30 min |
| EBS volume from snapshot, 1 TB, lazy-loaded | Available in minutes, **full performance after hours** |
| DynamoDB table restore from PITR, 100 GB | 20–60 min |

**Gotcha:** an EBS volume restored from a snapshot is available almost immediately but reads are **lazy-loaded from S3 on first touch**, so the first pass over the data runs at a fraction of normal IOPS — frequently for hours. A database restored this way appears "up" and then performs catastrophically under real load, which looks like an application bug during an already-stressful recovery.

Enable **Fast Snapshot Restore** on the DR-critical snapshots (billed per snapshot per AZ per hour) or accept that your RTO includes a performance-degraded tail that is not in the runbook.

### Pilot Light

```
REGION A (prod)                      REGION B (DR)
  ALB + ASG (12 tasks)                 ALB: NOT created
  Aurora writer + readers  --async-->  Aurora Global Database SECONDARY (running, read-only)
  DynamoDB                 --------->  DynamoDB Global Table replica (running)
  S3                       --CRR---->  S3 replica bucket
  ECR images               --repl--->  ECR replica
                                       ASG defined, desired=0
                                       Terraform state ready to apply
```

The **data layer is always on and replicating**; the compute layer is cold but pre-defined.

**Failover:** promote the database → scale the ASG from 0 → create/attach the load balancer → update DNS.

| Step | Duration |
|---|---|
| Promote Aurora Global secondary | **< 1 min** (managed), ~1 min unplanned |
| `terraform apply` the compute layer | 5–15 min |
| ASG 0 → N, instances boot and pass health checks | 5–10 min |
| Route 53 health check detection + TTL | 1–2 min |
| **Total** | **~15–30 min** |

### Warm Standby

Identical to pilot light except **the full stack is already running at minimum scale** — ALB exists, ASG has 1–2 instances, the app is deployed and health-checking.

> **Key insight:** the decisive advantage of warm standby over pilot light is not the few minutes saved at failover. It is that the DR region is **continuously exercised**.
>
> A pilot light region that has never run the current application version will fail at the worst possible moment on something trivial — a missing IAM permission, an expired certificate, a parameter-store key that was never copied. A warm standby that serves health checks and a 1% canary of real traffic proves those things every minute of every day.

Warm standby is also the only tier where **"failover" and "scale up" are separate, independently testable operations**. You can test scale-up without failing over, and fail over a canary without scaling up.

### Multi-Site Active-Active

Both regions serve production traffic simultaneously. There is no "failover" event — there is only traffic shifting.

| Requirement | Why |
|---|---|
| **Multi-region writable data** | Aurora Global Database write forwarding, DynamoDB Global Tables, or application-level sharding by region |
| **Conflict resolution strategy** | Last-writer-wins, CRDTs, or region-partitioned ownership of each entity |
| **Each region sized for 100% of global peak** | Otherwise losing one region saturates the other |
| **Idempotent, retry-safe writes** | Requests may be retried into a different region |
| **No cross-region synchronous dependencies** | Any such dependency makes both regions fail together |

> **Key insight:** the most common and most expensive active-active mistake is **sizing each region for 50% of peak**. The whole point is surviving the loss of one region — and the moment that happens, the survivor needs 100%. A 2-region active-active at 60/60 sizing converts a single-region outage into a global brownout. Budget for 100/100 or accept that your DR strategy only works at off-peak hours.

**Gotcha:** active-active is a **data model problem disguised as an infrastructure problem**. Deploying the stack in two regions is the easy part.

Deciding what happens when a customer updates their address in eu-west-1 and us-east-1 within the same 200 ms is the hard part, and no amount of infrastructure solves it. If the application cannot tolerate last-writer-wins and has no partition key that assigns regional ownership, active-active is not available to you at any budget — and the honest answer is warm standby.

---

## Data Replication Per Data Store

### Comparison

| Data store | Mechanism | Typical lag | Failover | RPO contribution |
|---|---|---|---|---|
| **Aurora Global Database** | Storage-layer physical replication | **< 1 s** (typically ~100 ms) | Managed planned switchover; unplanned promotion ~1 min | **~1 s** |
| **RDS cross-region read replica** | Logical/physical replication | **Seconds to minutes**, unbounded under load | Manual promote, 5–15 min | **minutes** |
| **DynamoDB Global Tables** | Multi-active, stream-based | **< 1 s** typical | None needed — already active | **~1 s** |
| **S3 Cross-Region Replication** | Async object replication | **Minutes**, SLA only with RTC | None needed | **15 min with RTC, unbounded without** |
| **EBS snapshots** | Point-in-time, copied cross-region | Snapshot interval | Restore | **= snapshot interval** |
| **ElastiCache Global Datastore** | Redis cross-region replication | < 1 s | Manual promote, ~1 min | **~1 s** |
| **EFS replication** | Managed cross-region | ~15 min RPO | Failover to the replica | **15 min** |
| **MSK / Kafka** | MirrorMaker 2 or MSK Replicator | Seconds | Consumer repoint + offset translation | **seconds, plus offset skew** |
| **Secrets Manager** | Multi-region secret replicas | Seconds | Read the replica | ~0 |
| **KMS** | A usable key in the DR region (**Multi-Region** or per-Region) | n/a | Transparent | n/a if a key exists; **total loss if not** |
| **ECR** | Cross-region replication rules | Minutes | Pull from the replica | n/a |

---

### Aurora Global Database

```bash
aws rds create-global-cluster \
  --global-cluster-identifier app-global \
  --source-db-cluster-identifier arn:aws:rds:eu-west-1:111122223333:cluster:app-primary

aws rds create-db-cluster \
  --db-cluster-identifier app-secondary --region us-east-1 \
  --engine aurora-postgresql --global-cluster-identifier app-global

# PLANNED: zero data loss, roles swap
aws rds switchover-global-cluster \
  --global-cluster-identifier app-global \
  --target-db-cluster-identifier arn:aws:rds:us-east-1:111122223333:cluster:app-secondary

# UNPLANNED: primary is gone, accept the replication-lag data loss
aws rds failover-global-cluster \
  --global-cluster-identifier app-global \
  --target-db-cluster-identifier arn:aws:rds:us-east-1:111122223333:cluster:app-secondary \
  --allow-data-loss
```

| Property | Value |
|---|---|
| Replication | **Storage-layer**, not SQL replay — does not consume writer CPU |
| Typical lag | ~100 ms, measured by `AuroraGlobalDBReplicationLag` |
| Secondary regions | Up to **10** |
| Readers per secondary | Up to 16 |
| Planned switchover RPO | **0** |
| Unplanned failover RPO | = replication lag at the moment of failure |
| Unplanned failover RTO | **< 1 min** typically |
| Write forwarding | Supported (Aurora MySQL and PostgreSQL) — secondary accepts writes and forwards to the primary, adding the inter-region RTT |

> **Key insight:** Aurora Global Database replicates at the **storage layer**, shipping redo log records rather than replaying SQL. This is why its lag is ~100 ms rather than the seconds-to-minutes of a logical read replica, and why a heavy write load on the primary does not degrade replication the way binlog replay does. It is the single biggest RPO lever available for a relational workload on AWS.

**Gotcha:** `switchover-global-cluster` (planned, RPO=0) and `failover-global-cluster --allow-data-loss` (unplanned) are different operations with different guarantees, and the unplanned one **will not run without the explicit flag**.

A runbook that only documents the planned command fails during a real regional outage, because the planned switchover requires the primary to be reachable. Both commands belong in the runbook, with the criterion for choosing between them stated explicitly.

---

### DynamoDB Global Tables

```bash
aws dynamodb update-table --table-name AppTable \
  --replica-updates '[{"Create":{"RegionName":"us-east-1"}}]'
```

| Property | Value |
|---|---|
| Model | **Multi-active** — every replica accepts writes |
| Lag | Typically < 1 s |
| Conflict resolution | **Last-writer-wins by item timestamp** (MREC, default); MRSC gives multi-Region strong consistency across exactly 3 Regions (3 replicas, or 2 + witness) |
| Prerequisite | DynamoDB Streams with `NEW_AND_OLD_IMAGES` |
| Cost | Replicated writes (rWCU) priced like single-Region writes, billed in every replica Region, plus cross-region data transfer |
| Failover | None required |

**Last-writer-wins, precisely:** two writes to the same item in two regions within the replication window → the one with the later timestamp survives, **the other is silently discarded**. No error, no conflict record, no notification.

```
t=0.000  eu-west-1: SET balance = 100   (was 150, -50 withdrawal)
t=0.050  us-east-1: SET balance = 130   (was 150, -20 withdrawal)
t=0.400  replication converges
         both regions: balance = 130    <-- the 50 withdrawal VANISHED
```

Mitigations:

| Mitigation | Mechanism |
|---|---|
| **Region-partitioned ownership** | Route each customer to one home region; cross-region writes only during failover |
| **Conditional writes** | `ConditionExpression` prevents some classes of lost update, but **only within a region** — it does not coordinate across replicas |
| **Atomic counters** | `ADD` is applied as a delta and is safe under LWW in a way that `SET` is not |
| **CRDT-shaped data** | Model as an append-only set of events rather than a mutable value |

**Gotcha:** `ConditionExpression` gives you no cross-region protection. A conditional write succeeds locally against the local replica's state, and the replication layer then resolves the conflict by timestamp regardless of the condition. Engineers reasonably assume optimistic concurrency control carries over to Global Tables; it does not, and the resulting lost updates are invisible until a reconciliation job finds them.

---

### S3 Cross-Region Replication

```json
{
  "Role": "arn:aws:iam::111122223333:role/s3-crr-role",
  "Rules": [{
    "ID": "replicate-all",
    "Status": "Enabled",
    "Priority": 1,
    "Filter": {},
    "DeleteMarkerReplication": { "Status": "Enabled" },
    "Destination": {
      "Bucket": "arn:aws:s3:::app-data-dr",
      "StorageClass": "STANDARD_IA",
      "ReplicationTime":  { "Status": "Enabled", "Time": { "Minutes": 15 } },
      "Metrics":          { "Status": "Enabled", "EventThreshold": { "Minutes": 15 } },
      "EncryptionConfiguration": { "ReplicaKmsKeyID": "arn:aws:kms:us-east-1:111122223333:key/mrk-abc" }
    },
    "SourceSelectionCriteria": {
      "SseKmsEncryptedObjects": { "Status": "Enabled" }
    }
  }]
}
```

#### The caveats that matter

| Caveat | Detail |
|---|---|
| **Versioning required** on both buckets | Non-negotiable |
| **Pre-existing objects are NOT replicated** | CRR applies only to objects written **after** the rule is enabled. Existing data needs **S3 Batch Replication**. |
| **Delete markers** | Not replicated unless `DeleteMarkerReplication: Enabled` |
| **Version deletes are never replicated** | `DELETE` of a specific `versionId` is deliberately not propagated — this is a safety feature against malicious deletion |
| **No SLA without RTC** | Default replication is "usually minutes", **unbounded** in the worst case. **Replication Time Control** gives a 15-minute SLA at ~$0.015/GB extra. |
| **KMS-encrypted objects** | Need `SourceSelectionCriteria` + a destination-region key; S3 decrypts with the source key and re-encrypts with that one, so a Multi-Region Key is **not required**. |
| **Lifecycle transitions are not replicated** | The destination needs its own lifecycle policy |
| **Chained replication** | A→B→C requires `ReplicaModifications` enabled |

```bash
# Replicate the data that already existed when you enabled CRR
aws s3control create-job --account-id 111122223333 \
  --operation '{"S3ReplicateObject":{}}' \
  --manifest-generator '{"S3JobManifestGenerator":{
      "SourceBucket":"arn:aws:s3:::app-data",
      "EnableManifestOutput":false,
      "Filter":{"EligibleForReplication":true,"ObjectReplicationStatuses":["NONE","FAILED"]}}}' \
  --priority 10 --role-arn arn:aws:iam::111122223333:role/s3-batch-role --no-confirmation-required

# Monitor replication health
aws cloudwatch get-metric-statistics --namespace AWS/S3 \
  --metric-name ReplicationLatency \
  --dimensions Name=SourceBucket,Value=app-data Name=DestinationBucket,Value=app-data-dr Name=RuleId,Value=replicate-all \
  --start-time 2026-11-29T00:00:00Z --end-time 2026-11-29T12:00:00Z --period 300 --statistics Maximum
```

**Gotcha:** enabling CRR on an existing bucket and declaring the DR plan complete is one of the most common and most damaging DR errors in practice. **None of the existing objects replicate.** A 40 TB bucket with CRR enabled last Tuesday contains, in the DR region, only what was written since Tuesday.

The condition is silent — the replication configuration shows `Enabled`, the metrics show 100% success, and the DR bucket is nearly empty. Always follow `put-bucket-replication` with an S3 Batch Replication job, and verify with an object count on both sides.

---

### KMS: the dependency that breaks everything else

> **Key insight:** a KMS key is **regional**. Every encrypted snapshot, every encrypted S3 object, every Secrets Manager secret is decryptable **only in the region of its key**. Copy an encrypted RDS snapshot to another region with the default key and it is re-encrypted with the destination's key — fine.
>
> S3 replication re-encrypts an SSE-KMS object with the destination key in `ReplicaKmsKeyID`, so single-region keys work there; without that configuration such objects are not replicated. Where the same ciphertext must decrypt in both regions, use **Multi-Region Keys (MRKs)**, which share key material across regions under the same key ID and must be created as MRKs up front — an existing single-region key **cannot be converted**.

```bash
aws kms create-key --multi-region --description "app data MRK" --region eu-west-1
aws kms replicate-key --key-id mrk-abc123 --replica-region us-east-1
```

**Gotcha:** this is the most common hidden single point of failure in otherwise well-designed DR plans. The data replicated correctly, the infrastructure deployed correctly, and nothing can be decrypted. It is discovered during the first real failover, not during planning, because nobody tests *reading* the replicated data. Make "decrypt a replicated object in the DR region" an explicit test step.

---

## Infrastructure Reproducibility

> **IaC is not a DR best practice. It is a DR prerequisite.** Every strategy except active-active requires creating infrastructure in a region where it does not currently exist, under time pressure, correctly, the first time.

### What DR demands of your Terraform

| Requirement | Implementation |
|---|---|
| **Region is a variable, not a hardcoded string** | `var.region` everywhere; no `us-east-1` literals |
| **AZ names are not hardcoded** | `data.aws_availability_zones` — `eu-west-1a` has no counterpart in `us-east-1` |
| **AMI IDs are looked up, not pinned** | AMIs are regional; `data.aws_ami` with a name filter, or copy AMIs cross-region |
| **State backend survives the primary region** | S3 backend with CRR + a DynamoDB lock table as a **Global Table** |
| **No region-specific resource ARNs in config** | Construct them from `data.aws_region` |
| **Certificates exist in the DR region** | ACM certs are regional; CloudFront requires `us-east-1` |
| **Parameter Store / Secrets replicated** | Multi-region secrets, or a replication Lambda |
| **Service quotas raised in the DR region** | Quotas are **per-region** and default-low |

```hcl
# The state backend is itself a DR dependency
terraform {
  backend "s3" {
    bucket         = "tfstate-prod"          # with CRR to the DR region
    key            = "app/terraform.tfstate"
    region         = "eu-west-1"
    dynamodb_table = "tfstate-locks"         # DynamoDB GLOBAL TABLE
    encrypt        = true
    kms_key_id     = "arn:aws:kms:eu-west-1:111122223333:key/mrk-abc"  # MRK
  }
}

data "aws_availability_zones" "available" { state = "available" }

data "aws_ami" "app" {
  most_recent = true
  owners      = ["self"]
  filter { name = "name"; values = ["app-base-*"] }
}

module "app" {
  source = "../../modules/app"
  providers = { aws = aws.dr }

  region             = var.dr_region
  availability_zones = slice(data.aws_availability_zones.available.names, 0, 3)
  ami_id             = data.aws_ami.app.id
  desired_capacity   = var.dr_desired_capacity   # 0 for pilot light, 2 for warm standby
}
```

> **Key insight:** the primary region's Terraform state living **only** in the primary region's S3 bucket is a self-referential DR failure. If us-east-1 is down and your state is in us-east-1, you cannot `terraform apply` the DR region. CRR on the state bucket plus a DynamoDB Global Table for locks is the minimum; a state bucket in a *third* region is better.

See `04-terraform-terragrunt/deep-dives/state-internals-locking.deep-dive.md` for the locking mechanics and `04-terraform-terragrunt/deep-dives/terraform-workspaces-vs-terragrunt-environments.deep-dive.md` for structuring the per-region configuration.

**Gotcha:** **service quotas are per-region and default to low values.** Your production region has had its EC2 vCPU limit, Lambda concurrency, ENI count and VPC-per-region quota raised over years of incremental support tickets. The DR region has none of that.

A failover that tries to launch 200 instances into a region with a 64-vCPU quota fails at step one, and a quota increase request takes **hours to days** — exactly the time you do not have. Audit DR-region quotas quarterly and pre-raise them. `aws service-quotas list-service-quotas --service-code ec2 --region <dr>` compared against the primary is a 5-minute check that prevents a total DR failure.

---

## DNS and Traffic Failover

The mechanics are covered in `03-cloud-aws/deep-dives/route53-and-dns-strategies.deep-dive.md`. The DR-specific points:

| Approach | Failover time | Notes |
|---|---|---|
| **Route 53 failover routing + health checks** | 30 s detection + TTL (60 s typical) + client cache | The standard answer; see the TTL discussion below |
| **Route 53 ARC routing controls** | **Seconds**, no health-check dependency | A manual on/off switch with a 5-region data plane; the most reliable manual failover available |
| **Global Accelerator** | **~30 s**, no DNS involved | Anycast IPs; clients never re-resolve |
| **CloudFront origin failover** | Per-request, immediate | Only for CloudFront-fronted origins |
| **Manual record change** | Minutes + TTL | Depends on the Route 53 control plane in **us-east-1** |

### Application Recovery Controller routing controls

```bash
aws route53-recovery-cluster get-routing-control-state \
  --routing-control-arn arn:aws:route53-recovery-control::111122223333:controlpanel/abc/routingcontrol/euw1 \
  --region eu-west-1

aws route53-recovery-cluster update-routing-control-state \
  --routing-control-arn arn:aws:route53-recovery-control::111122223333:controlpanel/abc/routingcontrol/euw1 \
  --routing-control-state Off
```

| ARC feature | Purpose |
|---|---|
| **Routing controls** | Manual on/off per cell, backed by a Route 53 health check |
| **Safety rules** | "Never turn both off"; "at least one must be On" — prevents the fat-finger total outage |
| **Readiness checks** | Continuously verifies the DR region has matching capacity, quotas and config |
| **5-region data plane** | The control API itself survives a regional outage |

> **Key insight:** ARC readiness checks are the most under-used DR feature on AWS. They continuously compare the DR region's resources against the primary — ASG capacity, quota headroom, DynamoDB capacity, subnet count — and tell you **before** the incident that the DR region cannot absorb the load. That is the gap that kills most DR plans: the plan was correct when written and drifted silently for 14 months.

**Gotcha:** a DR runbook whose first step is "update the Route 53 record" has an undeclared dependency on the Route 53 **control plane**, which is hosted exclusively in **us-east-1**. During a us-east-1 event you may be unable to make that change.

Pre-configure health-check-driven failover (data plane, globally distributed, always available) or use ARC routing controls (5-region data plane) so that failover requires no control-plane write at incident time.

---

## Backup Services and Point-in-Time Recovery

### AWS Backup

```bash
aws backup create-backup-plan --backup-plan '{
  "BackupPlanName": "prod-daily-with-dr-copy",
  "Rules": [{
    "RuleName": "daily-35d",
    "TargetBackupVaultName": "prod-vault",
    "ScheduleExpression": "cron(0 2 ? * * *)",
    "StartWindowMinutes": 60,
    "CompletionWindowMinutes": 360,
    "Lifecycle": { "DeleteAfterDays": 35 },
    "CopyActions": [{
      "DestinationBackupVaultArn": "arn:aws:backup:us-east-1:111122223333:backup-vault:dr-vault",
      "Lifecycle": { "MoveToColdStorageAfterDays": 30, "DeleteAfterDays": 365 }
    }]
  }]
}'

aws backup create-backup-selection --backup-plan-id <id> --backup-selection '{
  "SelectionName": "tagged-prod",
  "IamRoleArn": "arn:aws:iam::111122223333:role/AWSBackupDefaultServiceRole",
  "ListOfTags": [{"ConditionType":"STRINGEQUALS","ConditionKey":"Backup","ConditionValue":"prod"}]
}'
```

### Vault Lock — the ransomware control

```bash
aws backup put-backup-vault-lock-configuration \
  --backup-vault-name dr-vault \
  --min-retention-days 30 --max-retention-days 365 \
  --changeable-for-days 3       # after 3 days this becomes IRREVERSIBLE, even for root
```

> **Key insight:** Vault Lock in compliance mode is the only AWS backup control that survives a **fully compromised root account**. Once `changeable-for-days` elapses, nobody — not you, not AWS Support — can shorten the retention or delete a recovery point.
>
> Every other backup protection assumes the attacker did not get admin. This is also why it is genuinely dangerous: a misconfigured compliance lock means paying for backups you cannot delete for a year.

### PITR per service

| Service | PITR mechanism | Granularity | Window |
|---|---|---|---|
| **RDS / Aurora** | Automated backups + transaction logs | **~5 min**, any second within the window | 1–35 days |
| **DynamoDB** | Continuous backups | **Per second** | **35 days** |
| **S3** | Versioning (not true PITR) | Per object version | Lifecycle-governed |
| **EFS** | AWS Backup | Per backup | Per plan |
| **DocumentDB / Neptune** | Automated backups | ~5 min | 1–35 days |

```bash
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier prod-db \
  --target-db-instance-identifier prod-db-recovered \
  --restore-time 2026-11-29T09:45:00Z

aws dynamodb restore-table-to-point-in-time \
  --source-table-name AppTable --target-table-name AppTable-recovered \
  --restore-date-time 2026-11-29T09:45:00Z
```

**Gotcha:** PITR **always restores to a new resource** — a new RDS instance, a new DynamoDB table. It never restores in place. The runbook must therefore include the cutover: repoint the application, update the connection string / table name, handle the new endpoint.

And critically, the restored DynamoDB table has **no GSIs matching the original unless you specify them**, **no auto-scaling settings**, **no TTL config**, **no Streams**, and **no tags**. Teams restore the data successfully and then spend another hour discovering what else the table had.

---

## DR Testing and Game Days

> **An untested DR plan is a hypothesis.** The failure rate of first-time DR executions is high, and the failures are almost never in the part that was designed — they are in IAM permissions, quotas, certificates, DNS, hardcoded endpoints and undocumented manual steps.

### Testing ladder

| Level | Test | Frequency | Production risk |
|---|---|---|---|
| 1 | **Restore verification** — restore a backup into an isolated VPC and run a data integrity check | Weekly, automated | None |
| 2 | **Component failover** — fail over one dependency (a read replica, one AZ) | Monthly | Low |
| 3 | **DR region readiness check** — ARC readiness + quota comparison + deploy the current app version to DR | Monthly, automated | None |
| 4 | **Partial traffic shift** — route 5% of production traffic to the DR region for an hour | Quarterly | Medium |
| 5 | **Full game day** — declared regional failure, full failover, full failback | **Semi-annually** | High, scheduled |

### What a game day must measure

| Metric | How |
|---|---|
| **Actual RTO** | Stopwatch from "disaster declared" to "SLIs green in DR" |
| **Actual RPO** | Compare a known write timestamp in the primary against the last record present in DR |
| **Runbook accuracy** | Count the steps that were wrong, missing, or needed improvisation |
| **Decision latency** | Time from detection to the decision to fail over |
| **Who was blocked** | Every "I don't have permission to do that" is a finding |

### Failback — the half nobody plans

Failback is usually **harder** than failover:

1. The DR region has accumulated writes the primary does not have.
2. Replication must be re-established **in reverse**.
3. There is no pre-built automation, because the DR region was never the source.
4. It must happen during business hours (nobody schedules a second outage at 3 a.m.).

A DR plan without a documented, tested failback procedure is half a plan.

### Chaos engineering as continuous DR testing

AWS Fault Injection Service (FIS) runs the small experiments that prevent the big surprise:

```json
{
  "description": "AZ power interruption - eu-west-1a",
  "targets": {
    "asg-instances": {
      "resourceType": "aws:ec2:instance",
      "resourceTags": { "Environment": "prod" },
      "filters": [{ "path": "Placement.AvailabilityZone", "values": ["eu-west-1a"] }],
      "selectionMode": "ALL"
    }
  },
  "actions": {
    "stop": { "actionId": "aws:ec2:stop-instances", "targets": { "Instances": "asg-instances" },
              "parameters": { "startInstancesAfterDuration": "PT15M" } }
  },
  "stopConditions": [
    { "source": "aws:cloudwatch:alarm",
      "value": "arn:aws:cloudwatch:eu-west-1:111122223333:alarm:checkout-error-budget-burn" }
  ],
  "roleArn": "arn:aws:iam::111122223333:role/FISRole"
}
```

The `stopConditions` block is the part that makes this responsible: the experiment aborts automatically if a real SLO alarm fires. See `21-testing-quality-engineering/deep-dives/chaos-engineering-principles.deep-dive.md` for the methodology and `16-sre-practices` for tying experiment budgets to error budgets.

**Gotcha:** the most common game-day finding is not technical. It is that the **runbook assumes knowledge the on-call engineer does not have** — which account, which role, which order, what "verified" means. A runbook written by the architect who designed the system is not a runbook; it is notes.

Validate it by having someone who has never performed the failover execute it unaided, and treat every clarifying question they ask as a defect in the document.

---

## Worked Example: RPO/RTO for a 3-Tier Architecture

### The system

```
                        Route 53: app.example.com
                                |
                          CloudFront (global)
                                |
                    ALB (eu-west-1, 3 AZs)
                                |
          ECS Fargate: web (8 tasks) + api (12 tasks)
                                |
        +-----------------------+-----------------------+
        |                       |                       |
  Aurora PostgreSQL       DynamoDB: sessions      S3: user-uploads
  (writer + 2 readers)    (on-demand)             (4.2 TB)
  800 GB, 1,200 writes/s  3,000 writes/s          ~40 GB/day new
        |
  ElastiCache Redis (cache-aside, cluster mode, 3 shards)
```

| Component | Detail |
|---|---|
| Region | eu-west-1 |
| Traffic | 1,200 req/s peak, 400 req/s trough |
| Monthly cost (prod) | **$38,400** |
| Secrets | Secrets Manager — DB credentials, 3 API keys |
| Encryption | KMS, currently **single-region keys** |
| IaC | Terraform, state in S3 eu-west-1, DynamoDB locks eu-west-1 |

### Strategy 1 — Backup & Restore

| Component | DR mechanism | Restore time | RPO contribution |
|---|---|---|---|
| Aurora 800 GB | Daily automated snapshot, cross-region copy | 35 min restore | **up to 24 h** |
| DynamoDB sessions | PITR + on-demand backup copied | 25 min | up to 24 h |
| S3 4.2 TB | Daily `aws s3 sync` batch job | Already present | **up to 24 h** |
| Redis | Not backed up — cache, rebuilt cold | 0 | n/a |
| Infrastructure | `terraform apply` | 25 min | n/a |
| ECS images | ECR replication | 0 | n/a |
| Secrets | **Single-region — must be recreated manually** | **15 min + approvals** | n/a |

```
RTO sequence (strictly sequential where dependencies exist):

  Detect + page + assemble                       20 min
  Decide to invoke DR (requires director sign-off) 25 min
  terraform apply VPC + ALB + ECS cluster        25 min
  Restore Aurora snapshot                        35 min   } parallel
  Restore DynamoDB                               25 min   } with Aurora
  Recreate secrets, update task definitions      15 min
  Deploy ECS services, wait for healthy targets  12 min
  EBS/Aurora first-touch performance degradation (+2-4 h at reduced capacity)
  Update Route 53 + TTL propagation               3 min
  Smoke test + sign-off                          15 min
  -----------------------------------------------------
  RTO  = 20+25+25+35+15+12+3+15                = 150 min = 2.5 h
         (plus hours of degraded performance)
  RPO  = 24 h   <-- set by the DAILY SNAPSHOT INTERVAL
```

| | Value |
|---|---|
| **RPO** | **24 hours** |
| **RTO** | **2.5 hours** (nominal) + 2–4 h degraded |
| **DR monthly cost** | **$1,850** (4.8% of prod) — snapshot storage, S3 replica storage, ECR replication |

**The constraint that sets the RPO floor:** the **daily snapshot interval**. Nothing else matters — Aurora could restore in 5 minutes and the RPO would still be 24 hours. To improve it you must change the replication mechanism, not the restore speed.

---

### Strategy 2 — Pilot Light

| Component | DR mechanism | RPO contribution |
|---|---|---|
| Aurora 800 GB | **Aurora Global Database** secondary, 1 small reader running | **~1 s** |
| DynamoDB sessions | **Global Table** replica | **< 1 s** |
| S3 4.2 TB | **CRR with RTC** (15-min SLA) + Batch Replication backfill done | **15 min** |
| Redis | Not replicated — cold start, cache-aside tolerates it | n/a (degraded perf) |
| Infrastructure | VPC/subnets/SGs **pre-created**; ALB and ECS service defined, desired=0 | n/a |
| Secrets | **Multi-region replicas** | 0 |
| KMS | **MRKs** | 0 |

```
RTO sequence:

  Detect + page + assemble                       20 min
  Decide (pre-authorised runbook, no sign-off)    5 min
  Promote Aurora Global secondary                 1 min
  terraform apply ALB + ECS desired=0 -> 12       8 min
  ECS tasks pull images, start, pass health       7 min
  Route 53 health check + TTL                     2 min
  Smoke test                                     10 min
  -----------------------------------------------------
  RTO  = 53 min
  RPO  = 15 min   <-- set by S3 REPLICATION TIME CONTROL
```

| | Value |
|---|---|
| **RPO** | **15 minutes** |
| **RTO** | **53 minutes** |
| **DR monthly cost** | **$7,300** (19% of prod) |

> **Key insight:** the RPO moved from 24 hours to 15 minutes, and the binding constraint moved from Aurora to **S3**. Aurora is now at ~1 second and DynamoDB at <1 second, but S3 CRR with RTC guarantees only 15 minutes.
>
> **The RPO of the system is the worst RPO of any component in the critical path.** Spending more on database replication from here buys nothing until S3 is addressed — and S3 cannot go below 15 minutes without writing to both buckets from the application.

---

### Strategy 3 — Warm Standby

Everything from pilot light, plus the DR region continuously running 2 web tasks, 3 api tasks, an active ALB, an Aurora reader of production size, and a 1-shard Redis cluster.

```
RTO sequence:

  Detect + page                                  12 min   (automated alarm, faster)
  Decide (automated health-check failover begins) 0 min
  Promote Aurora Global secondary                 1 min
  ECS scale 3 -> 12 tasks                         5 min
  Route 53 health check already triggered         0 min
  TTL propagation                                 1 min
  Verify                                          5 min
  -----------------------------------------------------
  RTO  = 24 min
  RPO  = 15 min   <-- STILL S3 RTC
```

| | Value |
|---|---|
| **RPO** | **15 minutes** (unchanged) |
| **RTO** | **24 minutes** |
| **DR monthly cost** | **$21,500** (56% of prod) |

Note that **RPO did not improve at all** between pilot light and warm standby. Warm standby buys RTO, not RPO. Paying $14,200/month more for the same RPO is rational only if the 29-minute RTO reduction is worth it.

---

### Strategy 4 — Multi-Site Active-Active

| Component | Change required |
|---|---|
| Aurora | Global Database **with write forwarding**, or shard customers by home region |
| DynamoDB | Global Table — already multi-active |
| **S3** | **Application writes to both regions synchronously**, or an S3 Multi-Region Access Point with the application tolerating async reads |
| Redis | Independent cluster per region, cache-aside so divergence is harmless |
| ECS | **12 tasks in each region** (each sized for 100% of global peak, not 50%) |
| Route 53 | Latency-based with health checks |
| Application | **Idempotent writes**, conflict-tolerant data model |

```
RTO: Route 53 health check 30 s + TTL 60 s = 90 s for cached clients
     New clients: immediate
     Open connections: until pool recycle

RPO: Aurora write forwarding      ~0 (single logical writer)
     DynamoDB LWW                 ~1 s, with possible lost updates
     S3 dual-write                0 if synchronous, 15 min if not
     ---------------------------------------------------------
     RPO = ~1 s  (if S3 dual-write is implemented)
     RPO = 15 min (if S3 stays on CRR)
```

| | Value |
|---|---|
| **RPO** | **~1 second** (requires S3 dual-write) |
| **RTO** | **~90 seconds** |
| **DR monthly cost** | **$41,000** (107% of prod — the second region costs slightly more due to cross-region transfer) |
| **Engineering cost** | **3–6 months** of application work for idempotency, conflict handling and dual-write |

---

### The comparison

| | Backup & Restore | Pilot Light | Warm Standby | Active-Active |
|---|---|---|---|---|
| **RPO** | 24 h | 15 min | 15 min | ~1 s |
| **RTO** | 2.5 h (+4 h degraded) | 53 min | 24 min | 90 s |
| **DR monthly cost** | $1,850 | $7,300 | $21,500 | $41,000 |
| **% of prod spend** | 4.8% | 19% | 56% | 107% |
| **Annual DR cost** | $22,200 | $87,600 | $258,000 | $492,000 |
| **Engineering effort to build** | 2 weeks | 6 weeks | 8 weeks | **3–6 months** |
| **Ongoing test burden** | Quarterly restore test | Quarterly game day | Monthly + continuous | Continuous (it is production) |
| **Binding RPO constraint** | Daily snapshot interval | **S3 CRR RTC = 15 min** | **S3 CRR RTC = 15 min** | S3 dual-write or app-level |
| **Binding RTO constraint** | Aurora restore + decision latency | Decision latency + ECS start | **Detection latency** | DNS TTL + client caching |

### Reading the numbers

| Transition | Cost delta | RPO gain | RTO gain | Verdict |
|---|---|---|---|---|
| Backup&Restore → Pilot Light | **+$5,450/mo** | 24 h → 15 min (**96× better**) | 2.5 h → 53 min | **The best value by a wide margin.** Almost all the RPO benefit for 14% of the active-active cost. |
| Pilot Light → Warm Standby | +$14,200/mo | **none** | 53 min → 24 min | Buys 29 minutes of RTO for $170k/year. Justify it with a revenue-per-minute figure or don't do it. |
| Warm Standby → Active-Active | +$19,500/mo | 15 min → 1 s | 24 min → 90 s | Only justifiable when the data model already supports it, or when regulatory/latency requirements demand multi-region presence anyway. |

### Deciding with revenue-per-minute

```
Revenue:                  $14.4M/year  =  $27.40 per minute
Assumed regional outages: 1 per 3 years

Expected downtime cost per year, by strategy:
  Backup & Restore   (150 min + 240 degraded @50%)  = 270 effective min / 3 yr = 90 min/yr x $27.40 = $2,466
  Pilot Light        ( 53 min)                      =  53 / 3 = 17.7 min/yr    x $27.40 =   $485
  Warm Standby       ( 24 min)                      =  24 / 3 =  8   min/yr    x $27.40 =   $219
  Active-Active      (1.5 min)                      = 1.5 / 3 =  0.5 min/yr    x $27.40 =    $14

Annual DR cost vs expected annual downtime cost:
  Backup & Restore    $22,200  +  $2,466  =  $24,666
  Pilot Light         $87,600  +    $485  =  $88,085
  Warm Standby       $258,000  +    $219  = $258,219
  Active-Active      $492,000  +     $14  = $492,014
```

> **Key insight:** on pure expected-value arithmetic, **Backup & Restore wins** for this business. The calculation deliberately omits what actually drives these decisions: contractual SLA penalties, regulatory minimums, reputational damage, customer churn after a 2.5-hour outage, and the fact that a 24-hour RPO means losing a full day of customer uploads — which is not a revenue line, it is a trust event.
>
> Present the arithmetic **and** name what it excludes. A DR tier chosen on EV alone is usually wrong; a DR tier chosen without EV is usually over-engineered.

### The three findings that would come out of a real review here

1. **A missing KMS key in the DR region invalidates the entire plan above pilot light.** Configure CRR with a destination-region `ReplicaKmsKeyID` (or MRKs) and prove the DR roles can decrypt. MRKs cannot be retrofitted onto existing keys, so switching to them is a data migration.
2. **Terraform state in eu-west-1 only.** A eu-west-1 outage prevents the `terraform apply` that every strategy except active-active depends on. Fix: CRR on the state bucket, DynamoDB lock table as a Global Table.
3. **S3 is the RPO floor at every tier above Backup & Restore**, and nobody noticed because the conversation was about the database. The 15-minute RTC SLA is the number to quote to the business, not Aurora's 1 second.

**Gotcha:** every RPO/RTO figure above assumes the **decision to fail over is made promptly**. In the Backup & Restore row, 25 of the 150 minutes are "wait for a director to approve". In real incidents that number is routinely 60–120 minutes, because the first 30 minutes are spent hoping the primary region recovers on its own — which it sometimes does, making the hesitation rational.

Pre-authorise the failover decision with an explicit, objective trigger ("if the primary region's error rate exceeds 50% for 10 consecutive minutes, on-call executes DR without further approval"), or your tested RTO and your real RTO will differ by an hour.

---

## Operational Reference

```bash
# --- Aurora Global Database ---
aws rds describe-global-clusters --global-cluster-identifier app-global
aws cloudwatch get-metric-statistics --namespace AWS/RDS \
  --metric-name AuroraGlobalDBReplicationLag \
  --dimensions Name=DBClusterIdentifier,Value=app-secondary \
  --start-time 2026-11-29T00:00:00Z --end-time 2026-11-29T12:00:00Z --period 300 --statistics Maximum
aws rds switchover-global-cluster --global-cluster-identifier app-global --target-db-cluster-identifier <arn>
aws rds failover-global-cluster   --global-cluster-identifier app-global --target-db-cluster-identifier <arn> --allow-data-loss

# --- DynamoDB Global Tables ---
aws dynamodb describe-table --table-name AppTable --query 'Table.Replicas'
aws cloudwatch get-metric-statistics --namespace AWS/DynamoDB \
  --metric-name ReplicationLatency \
  --dimensions Name=TableName,Value=AppTable Name=ReceivingRegion,Value=us-east-1 \
  --start-time ... --end-time ... --period 300 --statistics Average Maximum

# --- S3 replication health ---
aws s3api get-bucket-replication --bucket app-data
aws s3api head-object --bucket app-data --key path/file --query ReplicationStatus
aws s3api list-objects-v2 --bucket app-data     --query 'KeyCount'
aws s3api list-objects-v2 --bucket app-data-dr  --query 'KeyCount'    # these must match

# --- AWS Backup ---
aws backup list-backup-jobs --by-state FAILED --by-created-after 2026-11-22T00:00:00Z
aws backup list-copy-jobs --by-state FAILED
aws backup list-recovery-points-by-backup-vault --backup-vault-name dr-vault \
  --query 'RecoveryPoints[0:5].{Arn:RecoveryPointArn,Created:CreationDate,Size:BackupSizeInBytes}'
aws backup describe-backup-vault --backup-vault-name dr-vault --query 'Locked'

# --- Quota parity check: the 5-minute audit that saves a DR invocation ---
for r in eu-west-1 us-east-1; do
  echo "== $r"
  aws service-quotas get-service-quota --service-code ec2 \
    --quota-code L-1216C47A --region $r --query 'Quota.Value'    # Standard On-Demand vCPUs
  aws service-quotas get-service-quota --service-code lambda \
    --quota-code L-B99A9384 --region $r --query 'Quota.Value'    # Concurrent executions
done

# --- Route 53 ARC ---
aws route53-recovery-readiness get-readiness-check-status --readiness-check-name dr-readiness
aws route53-recovery-cluster get-routing-control-state --routing-control-arn <arn>

# --- FIS ---
aws fis start-experiment --experiment-template-id EXT123
aws fis list-experiments --query 'experiments[0:5].{Id:id,State:state.status,Template:experimentTemplateId}'
```

### Numbers worth memorising

| Item | Value |
|---|---|
| Aurora Global Database lag | ~100 ms–1 s |
| Aurora Global unplanned failover | < 1 min |
| Aurora Global secondary regions | 10 max |
| DynamoDB Global Table lag | < 1 s typical |
| DynamoDB PITR window | **35 days** |
| RDS automated backup retention | 1–35 days |
| RDS PITR granularity | ~5 min |
| S3 RTC SLA | **15 minutes** for 99.99% of objects |
| S3 CRR without RTC | **No SLA** |
| S3 CRR on existing objects | **None** — needs Batch Replication |
| EFS cross-region replication RPO | ~15 min |
| Route 53 health check detection | 30 s (fast) / 90 s (standard) |
| Global Accelerator failover | ~30 s |
| Backup Vault Lock grace period | 3–36,500 days (`changeable-for-days`) |
| KMS multi-region key | Must be created as MRK; **not convertible** |

**Gotcha:** the single most reliable predictor of a failed DR invocation is **how long ago it was last tested**. Infrastructure drifts, application dependencies accumulate, certificates expire, quotas stay unraised, and the engineer who wrote the runbook leaves. A plan tested 18 months ago is not a plan — and the Readiness Checks in Route 53 ARC exist precisely because AWS observed this pattern often enough to build a product around it.

If you take one operational commitment from this file, make it a **calendar-enforced quarterly game day with a written RTO/RPO measurement**, not a better architecture diagram.
