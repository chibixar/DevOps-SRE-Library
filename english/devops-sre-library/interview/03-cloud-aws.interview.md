# Interview: AWS

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`aws.md`](../03-cloud-aws/aws.md)

---

## Warm-up

> [!question]- 1. Why do teams use many AWS accounts instead of one?
> The account is the strongest isolation boundary AWS gives you. IAM namespace, service quotas and the bill all stop at the account edge.
>
> - **Blast radius:** stolen credentials or a bad wildcard policy reach only one account.
> - **Quotas:** a runaway dev job cannot exhaust production Lambda concurrency or vCPU.
> - **Cost:** the account ID is a cost dimension nobody can forget to tag.
> - **Compliance:** regulated scope stays in its own accounts.
>
> The usual granularity is one account per workload per environment, grouped into OUs under AWS Organizations. The price is that each account needs a baseline (logging, guardrails, identity, networking), so you automate it with a landing zone.
>
> **Follow-up:** *What runs in the management account?* — As little as possible: organization management and billing. SCPs do not restrict it.

> [!question]- 2. What is the difference between an IAM user and an IAM role?
> A user is a long-lived identity with a password or access keys. A role is an identity you assume to get temporary credentials from STS.
>
> | | User | Role |
> |---|---|---|
> | Credentials | Long-lived | Temporary, 15 min to 12 h |
> | Used by | Break-glass, legacy tools | Workloads, cross-account, SSO, CI |
>
> A role has two policy sides: the **trust policy** says who may assume it, and the **permission policies** say what the session may do.
>
> Prefer roles everywhere: humans come in through IAM Identity Center, workloads use instance profiles, task roles or EKS identity, CI uses OIDC federation. Leaked long-lived keys are one of the most common causes of compromise.
>
> **Follow-up:** *What is role chaining?* — Assuming a role from a role session. The new session is capped at 1 hour.

> [!question]- 3. What makes a subnet public or private?
> Only its route table. A subnet is public when it has a route `0.0.0.0/0` to an Internet Gateway.
>
> An instance in a public subnet also needs a public or Elastic IP to be reachable, plus security group and NACL rules that allow it. A private subnet has no IGW route; outbound IPv4 internet goes through a NAT Gateway that sits in a public subnet.
>
> Typical layout: load balancers and NAT gateways in public subnets; application servers, nodes and databases in private ones, spread over at least three AZs. Each subnet lives in exactly one AZ, and AWS reserves 5 addresses in each.
>
> **Gotcha:** subnets without an explicit association use the **main** route table. If someone adds an IGW route there, every new subnet becomes public by default.

> [!question]- 4. Compare security groups and network ACLs.
> A security group is a stateful firewall on a network interface. A NACL is a stateless firewall on a subnet.
>
> | | Security group | NACL |
> |---|---|---|
> | Scope | ENI | Subnet |
> | State | Return traffic allowed automatically | Return traffic needs its own rule |
> | Rules | Allow only | Allow and deny |
> | Evaluation | All rules combined | Numbered, first match wins |
> | References | CIDR, prefix list, another SG | CIDR only |
>
> Use security groups as the main control and NACLs for coarse subnet-level denies, such as blocking a CIDR.
>
> **Gotcha:** with a custom NACL you must allow ephemeral ports (usually 1024-65535) for return traffic. If you forget, connections time out although the security groups look correct.

> [!question]- 5. When would you choose an ALB and when an NLB?
> ALB works at layer 7 (HTTP, HTTPS, gRPC, WebSocket). NLB works at layer 4 (TCP, UDP, TLS).
>
> - **ALB:** host, path and header routing, weighted canaries, WAF, OIDC/Cognito authentication, `X-Forwarded-For`.
> - **NLB:** static IP per AZ, non-HTTP protocols, very high throughput, source IP preservation, fronting a PrivateLink service.
>
> Another important difference: ALB terminates connections and pools its own to targets; NLB maps flows one to one. With HTTP/2 or gRPC behind an NLB, one long-lived connection pins all requests to one target.
>
> Default to ALB for HTTP. Pick NLB for a concrete requirement, not just "it is faster".
>
> **Follow-up:** *What is GWLB for?* — Transparently inserting firewall or IDS appliances using GENEVE encapsulation.

> [!question]- 6. EBS versus instance store?
> EBS is a network-attached block device that persists independently of the instance. Instance store is disk physically in the host, and its data is lost on stop, termination or host failure.
>
> - **EBS:** boot volumes, databases, anything durable. Snapshots, resizing, detach and reattach. Lives in **one AZ**.
> - **Instance store:** very high IOPS and low latency for caches, scratch space, or systems that replicate data themselves (Cassandra, Kafka).
>
> To move EBS data to another AZ or region you take a snapshot and restore it there.
>
> **Gotcha:** a volume restored from a snapshot loads blocks lazily from S3, so first reads are slow. Use Fast Snapshot Restore or pre-read the volume before relying on it in a recovery.

> [!question]- 7. Which S3 storage classes do you know, and how do you choose?
> You trade storage price against retrieval cost, latency and minimum commitment.
>
> | Class | Use | Min duration |
> |---|---|---|
> | Standard | Hot data | none |
> | Intelligent-Tiering | Unknown access pattern | none |
> | Standard-IA / One Zone-IA | Infrequent, instant access | 30 days |
> | Glacier Instant Retrieval | Quarterly access | 90 days |
> | Glacier Flexible Retrieval | Archive, minutes to hours | 90 days |
> | Glacier Deep Archive | Compliance, up to 12-48 h | 180 days |
> | Express One Zone | Single-digit ms, high rate | none |
>
> One Zone classes keep data in a single AZ, so use them only for reproducible data.
>
> **Gotcha:** IA and Glacier Instant bill a minimum of 128 KB per object, and archive classes add per-object overhead. Moving millions of tiny objects to a colder class can cost more than leaving them.

> [!question]- 8. What is the difference between RDS Multi-AZ and a read replica?
> Multi-AZ is for availability. A read replica is for read scaling and disaster recovery.
>
> | | Multi-AZ instance | Read replica |
> |---|---|---|
> | Replication | Synchronous | Asynchronous |
> | Readable | No | Yes |
> | Failover | Automatic, about 60-120 s | Manual promotion |
> | Cross-region | No | Yes |
>
> There is also the **Multi-AZ DB cluster** (MySQL and PostgreSQL): one writer and two readable standbys, semi-synchronous, failover typically under 35 s.
>
> **Gotcha:** Multi-AZ does not protect against a bad `DELETE`; it replicates it immediately. For that you need point-in-time recovery, which restores into a new instance.

> [!question]- 9. What are RPO and RTO?
> RPO is how much data you can afford to lose, measured in time. RTO is how long the service may be unavailable.
>
> An RPO of 5 minutes means the last recoverable point must never be older than 5 minutes. That is decided by your replication or backup mechanism. An RTO of 1 hour covers the whole chain: detection, paging, decision, execution and verification.
>
> Both are business decisions per workload. Engineering prices the options; the business picks. Zero RPO across regions needs synchronous replication and pays inter-region latency on every write.
>
> **Gotcha:** a number that has never been tested is a guess. The system's RPO is the worst RPO of any store on the critical path, not only the database.

> [!question]- 10. What EC2 purchase options exist?
> - **On-Demand:** no commitment, highest price.
> - **Savings Plans:** 1 or 3 year commitment to an hourly spend. Compute SP (up to about 66%) is flexible across family, region, Fargate and Lambda; EC2 Instance SP (up to about 72%) is tied to a family and region.
> - **Reserved Instances:** older model, still used for RDS, ElastiCache and others.
> - **Spot:** up to about 90% off, can be reclaimed with a 2-minute notice.
> - **On-Demand Capacity Reservations:** guarantee capacity in an AZ, no discount by themselves.
>
> A normal mix: commit for the steady baseline, On-Demand for variable load, Spot for stateless and batch work.
>
> **Follow-up:** *Does a Savings Plan guarantee capacity?* — No. It is only a discount. Capacity needs an ODCR or a zonal RI.

## Core

> [!question]- 11. How does IAM decide whether a request is allowed?
> Everything is denied by default, and an explicit deny in any applicable policy always wins. Otherwise every layer that applies must allow.
>
> 1. Explicit deny anywhere: deny.
> 2. RCPs (on the resource side) must allow.
> 3. SCPs (on the principal side) must allow.
> 4. Within one account, a resource-based policy naming the principal can be enough on its own.
> 5. Otherwise the identity policy must allow.
> 6. A permissions boundary, if set, must allow.
> 7. A session policy, if passed, must allow.
>
> Only identity-based and resource-based policies (and legacy ACLs) **grant**. SCPs, RCPs, boundaries, session and VPC endpoint policies only filter.
>
> **Gotcha:** if the resource policy names a role ARN, a boundary or session policy still limits it; if it names the role session ARN or an IAM user, their implicit deny does not.
>
> **Follow-up:** *Where is KMS different?* — The key policy must allow, directly or by delegating to the account's IAM.

> [!question]- 12. How does access differ between same-account and cross-account?
> Within one account, an allow in either the identity policy or the resource policy is usually enough. Across accounts you need **both**: the caller's identity policy and the target's resource policy.
>
> | Case | Required |
> |---|---|
> | Same account, S3/SQS/Lambda | Either side |
> | Cross account | Both sides |
> | KMS key | Key policy always |
> | Role assumption | Trust policy, plus caller permission for `sts:AssumeRole` |
>
> Services without resource policies (EC2, RDS APIs) cannot be shared that way: you assume a role in the target account.
>
> ```json
> {"Effect":"Allow",
>  "Principal":{"AWS":"arn:aws:iam::111111111111:role/etl"},
>  "Action":"s3:GetObject",
>  "Resource":"arn:aws:s3:::reports-b/*"}
> ```
>
> **Gotcha:** `s3:ListBucket` applies to the bucket ARN, `s3:GetObject` to `bucket/*`. Also, trusting `arn:aws:iam::<id>:root` trusts every identity in that account that has permission to assume.

> [!question]- 13. What is an SCP and what are its limits?
> A Service Control Policy caps the maximum permissions of principals in member accounts, including their root user. It never grants anything.
>
> - An action must be allowed at **every** level from root through OUs to the account, and denied at none.
> - It does not apply to the management account or to service-linked roles.
> - It does not restrict external principals using your resource policies; that is what **RCPs** do.
>
> Most organizations keep `FullAWSAccess` attached and add deny statements. An allow-list is stricter but every new service needs a change.
>
> A common guardrail is a region deny with `aws:RequestedRegion`, with `NotAction` exemptions for global services (IAM, STS, Organizations, Route 53, CloudFront) and a break-glass role.
>
> **Gotcha:** moving an account between OUs changes its effective permissions immediately. Test new SCPs on a canary OU first.

> [!question]- 14. How should workloads get AWS credentials, including on EKS?
> Through a role that yields temporary credentials, never through static keys.
>
> | Place | Mechanism |
> |---|---|
> | EC2 | Instance profile via IMDS |
> | ECS | Task role |
> | EKS | IRSA or EKS Pod Identity |
> | CI | OIDC federation |
> | On-premises | IAM Roles Anywhere |
>
> **IRSA:** a ServiceAccount annotation names the role; a projected OIDC token is exchanged with `AssumeRoleWithWebIdentity`; the trust policy pins `sub=system:serviceaccount:<ns>:<sa>` and `aud`.
>
> **Pod Identity:** an agent DaemonSet plus an association API; the trust principal is `pods.eks.amazonaws.com`, the same for all clusters, with session tags for ABAC. It does not work on EKS Fargate.
>
> **Gotcha:** if the setup is broken, the SDK may fall back to the node role. Block pod access to IMDS (IMDSv2 with hop limit 1).
>
> **Follow-up:** *Why pin `sub`?* — Without it, any workload of that OIDC issuer can assume the role.

> [!question]- 15. How does a NAT Gateway work and what are its pitfalls?
> It does many-to-one port address translation so private resources can open outbound IPv4 connections. Nothing can initiate a connection inwards.
>
> - It lives in **one AZ**. Deploy one per AZ and point each private route table at the local one, otherwise an AZ failure removes egress everywhere and you pay cross-AZ transfer. (The newer **regional** mode, 2025-11, spans AZs automatically.)
> - It scales from 5 to 100 Gbps.
> - About 55,000 concurrent connections per unique destination (IP, port, protocol) per NAT IP. Watch `ErrorPortAllocation`.
> - You pay per hour and per GB processed.
>
> Fixes for port exhaustion: connection reuse, additional NAT IPs, or VPC endpoints.
>
> **Gotcha:** S3 and DynamoDB traffic through NAT is wasted money; a free gateway endpoint removes it. Also, the NAT's own subnet must route `0.0.0.0/0` to the IGW.
>
> **Follow-up:** *IPv6 equivalent?* — An egress-only Internet Gateway.

> [!question]- 16. Gateway endpoints versus interface endpoints?
> Both give private access to AWS services, by different mechanisms.
>
> | | Gateway | Interface (PrivateLink) |
> |---|---|---|
> | Services | S3, DynamoDB | Most services, partners, your own |
> | Mechanism | Prefix-list route | ENI with private IP |
> | Cost | Free | Per hour per AZ plus per GB |
> | From on-prem or peered VPC | No | Yes |
> | Controls | Endpoint policy | Endpoint policy and security group |
>
> Private DNS on an interface endpoint makes the normal service hostname resolve to private IPs, so code does not change.
>
> A common setup is a free S3 gateway endpoint for in-VPC traffic, plus an S3 interface endpoint only where on-prem needs S3.
>
> **Gotcha:** a restrictive endpoint policy shows up as `AccessDenied`, not as a network error, so people debug IAM for hours.

> [!question]- 17. VPC peering, Transit Gateway or PrivateLink?
> Peering connects two VPCs, TGW is a regional hub for many, PrivateLink exposes one service.
>
> | | Peering | TGW | PrivateLink |
> |---|---|---|---|
> | Transitive | No | Yes | n/a |
> | Overlapping CIDRs | No | No | Yes |
> | Extra cost | None | Attachment-hour and GB | Endpoint-hour and GB |
>
> Peering cannot use the other VPC's IGW, NAT, VPN or gateway endpoint, and a full mesh grows as n(n-1)/2: 20 VPCs need 190 links.
>
> TGW adds segmentation through route tables and centralizes egress, inspection and hybrid links. PrivateLink is one-way: the consumer initiates, no routes are exchanged.
>
> **Follow-up:** *Would you ever mix them?* — Yes. TGW as the default, plus direct peering for one pair moving many terabytes, to avoid processing fees.

> [!question]- 18. What is IMDSv2 and why does it matter?
> The instance metadata service at `169.254.169.254` hands out role credentials. IMDSv1 answers a plain GET, so a server-side request forgery bug in your app can steal them.
>
> IMDSv2 requires a session token obtained with a `PUT`, then sent in a header. Most SSRF bugs cannot do that. The response hop limit also stops the token from travelling further than intended.
>
> ```bash
> aws ec2 modify-instance-metadata-options --instance-id i-xxxx \
>   --http-tokens required --http-put-response-hop-limit 2
> ```
>
> Use hop limit 2 when containers on a bridge network legitimately need IMDS; use 1 to keep pods away from the node role.
>
> Enforce it in launch templates and organization-wide with a declarative policy.
>
> **Gotcha:** old SDKs and hand-written `curl` scripts break when you require tokens. Check the `MetadataNoToken` metric first.

> [!question]- 19. gp2 versus gp3, and why can a volume suddenly become slow?
> gp2 ties performance to size: 3 IOPS per GiB, with burst credits up to 3,000 for small volumes. gp3 gives a 3,000 IOPS and 125 MiB/s baseline at any size, and you provision more separately. It is usually cheaper too.
>
> The classic incident: a 100 GiB gp2 volume has a 300 IOPS baseline. Bursting at 3,000, the credit bucket empties in about half an hour, then latency jumps while CPU stays idle. `BurstBalance` falls to zero.
>
> ```bash
> aws ec2 modify-volume --volume-id vol-xxxx --volume-type gp3 --iops 6000 --throughput 250
> ```
>
> The change is online. Modifications are rate limited, and after resizing you must grow the partition and filesystem.
>
> **Gotcha:** the instance type has its own EBS throughput and IOPS ceiling. A bigger volume will not help if the instance is the limit.
>
> **Follow-up:** *Similar effect on compute?* — `t` instances run out of CPU credits.

> [!question]- 20. What Auto Scaling policy types are there?
> - **Target tracking:** keep a metric at a value, such as 50% CPU or requests per target. The default choice.
> - **Step scaling:** different adjustments by size of alarm breach.
> - **Simple scaling:** one adjustment, then cooldown. Legacy.
> - **Scheduled:** change min, max or desired at a known time.
> - **Predictive:** forecasts from up to 14 days of history and scales ahead.
>
> Reaction time is metric lag, alarm evaluation, boot, application init and warm-up, often 4 to 10 minutes. So reactive scaling follows trends, not sharp spikes. For those, use headroom, scheduled scaling, warm pools or a queue.
>
> When several policies apply, the ASG takes the largest resulting capacity.
>
> **Gotcha:** if Terraform manages `desired_capacity` while policies change it, every apply resets capacity. Ignore that attribute.
>
> **Follow-up:** *Metric for queue workers?* — Backlog per instance, not CPU.

> [!question]- 21. How do ASG health checks and lifecycle hooks work?
> By default an ASG only checks EC2 status. An instance with a dead application stays "healthy". Set the health check type to `ELB` so target group failures cause replacement, and set a grace period longer than the boot time.
>
> Lifecycle hooks pause an instance:
>
> - `Pending:Wait`: bootstrap or register before it enters service.
> - `Terminating:Wait`: drain connections, finish jobs, flush logs.
>
> Automation then calls `complete-lifecycle-action`. The heartbeat timeout defaults to one hour.
>
> **Gotchas:**
> - A grace period that is too short creates an endless launch and terminate loop.
> - A health endpoint that checks the database can make the ASG replace the whole fleet during a database outage.
> - A launch hook whose automation crashes leaves instances waiting; use a short heartbeat and `ABANDON` as default.

> [!question]- 22. What do ALB 502, 503, 504 and 460 mean?
> | Code | Usual cause |
> |---|---|
> | 502 | Target closed or reset the connection, or sent a malformed response |
> | 503 | No registered or healthy targets |
> | 504 | Target did not answer within the idle timeout, or could not be connected in time |
> | 460 | Client closed the connection first |
> | 561 | Authentication (OIDC) error |
>
> First compare `HTTPCode_ELB_5XX_Count` with `HTTPCode_Target_5XX_Count`. ELB errors with flat target errors mean the load balancer generated the error, often without the app ever seeing the request.
>
> Then use access logs: `target_status_code` of `-` means no response came back; the processing time fields show where it stopped.
>
> ```bash
> aws elbv2 describe-target-health --target-group-arn <arn>
> ```
>
> **Gotcha:** if **all** targets are unhealthy, ALB fails open and routes to all of them.

> [!question]- 23. What consistency does S3 provide, and how do you handle concurrent writers?
> Since December 2020 S3 is strongly consistent for object reads and listings after PUT, overwrite and DELETE. Bucket configuration changes are still eventually consistent.
>
> It does not lock. Two concurrent PUTs to a key mean last writer wins, so read-modify-write can lose updates.
>
> Use **conditional writes**:
>
> - `If-None-Match: *` writes only if the key does not exist (a simple lock).
> - `If-Match: <etag>` writes only if the object is unchanged (compare-and-swap).
>
> ```bash
> aws s3api put-object --bucket locks --key job.lock --body l.json --if-none-match '*'
> ```
>
> A failed condition returns `412`; a concurrent conflict can return `409`, so retry.
>
> **Gotcha:** there are no lease semantics. A dead lock holder leaves the object behind, so you need an expiry rule of your own.

> [!question]- 24. How do you secure an S3 bucket?
> Several layers, all of which must permit the access.
>
> - **Block Public Access** at account and bucket level.
> - **Object Ownership = BucketOwnerEnforced**, which disables ACLs.
> - **Encryption:** SSE-S3 is the default; SSE-KMS gives key control and audit. Enable S3 Bucket Keys to cut KMS calls.
> - **Bucket policy:** deny non-TLS (`aws:SecureTransport`), restrict to your org or VPC endpoint.
> - **Versioning and Object Lock** against deletion and ransomware.
> - **Visibility:** CloudTrail data events for sensitive buckets, Access Analyzer for external sharing.
>
> **Gotchas:** an SSE-KMS reader also needs `kms:Decrypt`. S3 returns 403 rather than 404 for a missing key if the caller lacks `s3:ListBucket`. A `Deny` on `aws:SourceVpce` can lock out your own admins and AWS services, so plan the exceptions.

> [!question]- 25. How does Aurora differ from standard RDS?
> RDS replicates instances; Aurora replicates storage.
>
> | | RDS | Aurora |
> |---|---|---|
> | Storage | EBS per instance | Shared cluster volume, 6 copies in 3 AZs |
> | Sent to storage | Data pages and logs | Redo records only |
> | Replica lag | Seconds, can grow | Usually under 100 ms |
> | Failover | Multi-AZ 60-120 s | Usually under 30 s with a replica |
> | Storage size | Provisioned | Grows automatically |
>
> Aurora replicas read the same volume, so adding one does not copy data. It offers up to 15 replicas, fast clones and Global Database.
>
> Trade-offs: different pricing (I/O billed per request unless I/O-Optimized), and it is not identical to the community engine.
>
> **Gotcha:** a CPU-bound or badly planned query is just as slow on Aurora. A cluster with no replica has a failover measured in minutes.

> [!question]- 26. Explain DynamoDB keys and capacity units.
> The partition key is hashed to choose a physical partition. An optional sort key orders items within that key and enables range queries.
>
> - **1 RCU:** one strongly consistent read per second up to 4 KB, or two eventually consistent ones.
> - **1 WCU:** one write per second up to 1 KB.
> - Transactional reads and writes cost double.
> - Item limit 400 KB; one partition sustains about 3,000 RCU and 1,000 WCU.
>
> Modes: **on-demand** bills per request and suits spiky or new workloads; **provisioned** with auto scaling is cheaper for steady traffic.
>
> **Gotchas:** `Query` and `Scan` are billed on data read **before** the filter expression. A filter saves network bytes, not capacity. `Limit` also applies before the filter, so a page can come back empty.
>
> **Follow-up:** *How do you see real cost?* — `--return-consumed-capacity TOTAL`.

> [!question]- 27. LSI versus GSI?
> | | LSI | GSI |
> |---|---|---|
> | Partition key | Same as table | Any attribute |
> | Created | Only with the table | Any time |
> | Reads | Strong or eventual | Eventual only |
> | Capacity | Shares the table's | Its own |
> | Limit | 5 | 20 by default |
>
> An LSI imposes a hard 10 GB limit on all items sharing one partition key (table plus LSIs), and you cannot remove it without recreating the table. That is why GSIs are the usual choice.
>
> A GSI is an asynchronously maintained copy. Writes consume capacity on it too, and projections (`KEYS_ONLY`, `INCLUDE`, `ALL`) decide what it stores.
>
> **Gotcha:** an under-provisioned GSI throttles writes to the **base table**, even when the table itself has spare capacity.
>
> **Follow-up:** *What is a sparse index?* — Only items that have the index key appear in it, which gives a cheap filtered view such as "pending orders".

> [!question]- 28. What is a Lambda cold start and how do you reduce it?
> When no initialised environment is free, Lambda creates one: sandbox, code download, runtime start, then your init code. The first request waits for all of it.
>
> You control the package size, runtime, memory and init code.
>
> 1. Raise memory: CPU scales with it (1 vCPU at 1,769 MB).
> 2. Trim dependencies and import lazily.
> 3. Create SDK clients outside the handler so warm calls reuse them.
> 4. Use SnapStart (Java, Python, .NET).
> 5. Use provisioned concurrency for a guarantee.
>
> Measure with `Init Duration` in the `REPORT` log line.
>
> **Gotchas:** the `Duration` metric excludes init, so dashboards can look fine while users wait. Keep-warm pings keep only about one environment warm. VPC attachment no longer adds seconds; slow connections to your dependencies still do.

> [!question]- 29. Reserved versus provisioned concurrency?
> Reserved concurrency **isolates and caps**. Provisioned concurrency **pre-initialises**.
>
> | | Reserved | Provisioned |
> |---|---|---|
> | Purpose | Guarantee and limit a share | Remove cold starts |
> | Cost | Free | Billed while allocated |
> | Above the number | Throttled | Spills to on-demand |
> | Applied to | Function | Version or alias |
>
> Required concurrency is request rate times duration: 200 req/s at 0.5 s needs 100. The default account quota is 1,000 per region, shared by all functions, so one spiking function can throttle the rest.
>
> Reserved concurrency 0 is a kill switch. A low value protects a fragile downstream such as a database.
>
> **Follow-up:** *When is provisioned cheaper?* — Only at high steady utilisation, roughly above 60% at typical list prices. Otherwise you are buying latency.

> [!question]- 30. SQS, SNS, EventBridge or Kinesis?
> | | Model | Use for |
> |---|---|---|
> | SQS | Pull queue | Work queue, buffering |
> | SNS | Push topic | Fanout to many subscribers |
> | EventBridge | Bus with content rules | Integration, AWS and SaaS events |
> | Kinesis | Ordered shards, replayable | High-volume streaming |
>
> SQS keeps messages up to 14 days. SNS has no storage for consumers to come back to. EventBridge can archive and replay. Kinesis keeps data 24 hours to 365 days with many independent readers.
>
> They combine: SNS or EventBridge for fanout, then one SQS queue per consumer as a durable buffer.
>
> **Gotcha:** SQS standard, SNS and EventBridge deliver at least once, so consumers must be idempotent.
>
> **Follow-up:** *Large payloads?* — Claim check: store in S3 and send the pointer.

> [!question]- 31. ECS, EKS and Fargate: how do you choose?
> There are two separate choices: the **orchestrator** (ECS or EKS) and the **compute** (EC2 or Fargate). Fargate runs under either one.
>
> - **ECS:** simple, AWS-native, no control plane fee.
> - **EKS:** Kubernetes API and ecosystem (Helm, operators, CRDs), a fee per cluster and regular version upgrades.
> - **Fargate:** no nodes to patch, one micro-VM per task or pod. No privileged containers or GPUs, and no DaemonSets on EKS.
> - **EC2:** GPUs, host agents, better bin-packing at high utilisation.
>
> Pick by requirements and team skill first, then price.
>
> **Gotcha:** Fargate does not cache images, so large images slow every scale-out. EKS clusters left on an old version fall into extended support at about six times the control plane price.
>
> **Follow-up:** *Task role or execution role in ECS?* — Execution role pulls images and secrets; task role is for your code.

> [!question]- 32. Which Route 53 routing policies exist, and what is an ALIAS record?
> | Policy | Use |
> |---|---|
> | Simple | One answer, no health checks |
> | Weighted | Canary, migration |
> | Latency | Active-active regions |
> | Failover | Active-passive |
> | Geolocation | Legal or localisation; add a default |
> | Geoproximity | Distance with bias |
> | IP-based | Known client ranges |
> | Multivalue | Up to 8 healthy records |
>
> **ALIAS** is a Route 53 construct that answers with the target's A or AAAA records directly. Unlike CNAME, it works at the zone apex (`example.com`), queries to AWS targets are free, and the TTL comes from the target.
>
> **Gotchas:** without a `Default` geolocation record, unmapped clients get no answer. Latency routing is based on the resolver's location, not necessarily the user's.
>
> **Follow-up:** *Why no CNAME at the apex?* — A CNAME cannot coexist with the SOA and NS records there.

> [!question]- 33. How do KMS envelope encryption and key policies work? Where do secrets go?
> KMS generates a data key. You encrypt data locally with it and store the encrypted data key next to the data. Decryption asks KMS to unwrap that key. Direct `Encrypt` is limited to 4 KB.
>
> The **key policy** is authoritative. IAM policies count only if the key policy delegates to the account. Grants give temporary access to services such as EBS.
>
> Customer managed keys give you policy control, rotation and cross-account use; AWS managed keys cannot be shared.
>
> | | Secrets Manager | Parameter Store |
> |---|---|---|
> | Rotation | Built in | No |
> | Replication | Yes | No |
> | Size | 64 KB | 4 or 8 KB |
> | Cost | Per secret | Standard tier free |
>
> **Gotcha:** keys are regional, and deleting one makes data unrecoverable; deletion has a 7-30 day window. A single-region key cannot be converted to multi-Region.

> [!question]- 34. CloudWatch, CloudTrail and Config: what does each answer, and what is an alarm trap?
> - **CloudWatch:** how is it performing? Metrics, logs, alarms.
> - **CloudTrail:** who called which API, when and from where? Event history keeps 90 days; use an organization trail for retention.
> - **Config:** what did the resource look like, and is it compliant?
>
> The alarm trap is **missing data**. If the app dies and stops publishing, the alarm goes to `INSUFFICIENT_DATA` or stays green with `notBreaching`. For heartbeat metrics use `breaching`. For sparse error counters `notBreaching` is right.
>
> Use percentiles for latency, `Minimum` for healthy host counts, "M of N" datapoints against flapping, and composite alarms against page storms.
>
> **Gotcha:** log groups never expire by default, and data events (S3 object level) are off unless you enable them.
>
> **Follow-up:** *Can an alarm test its own notification path?* — `set-alarm-state` forces it.

> [!question]- 35. Describe the four disaster recovery strategies.
> | Strategy | In the DR region | RPO | RTO | Cost |
> |---|---|---|---|---|
> | Backup and restore | Backups and IaC | Hours | Hours to a day | Low |
> | Pilot light | Live data, compute off | Seconds to minutes | Tens of minutes | Medium |
> | Warm standby | Full stack, scaled down | Seconds to minutes | Minutes | High |
> | Active-active | Full capacity, serving | Near zero | Near zero | Highest |
>
> Choose per workload from business impact. Warm standby's big advantage over pilot light is that the region is continuously exercised, so missing permissions, certificates or parameters show up before the disaster.
>
> **Gotcha:** replication also copies corruption and deletes. You still need point-in-time and immutable backups (Backup Vault Lock). And check DR-region quotas: they start at defaults.
>
> **Follow-up:** *Most common active-active mistake?* — Sizing each region for half the peak; the survivor needs all of it.

## Deep

> [!question]- 36. How do you let teams create IAM roles without letting them escalate?
> Require a **permissions boundary** on every role they create, and control `iam:PassRole`.
>
> The effective permission is identity policy intersected with the boundary. The platform writes the boundary; teams get role-creation rights only under a condition:
>
> ```json
> {"Effect":"Allow",
>  "Action":["iam:CreateRole","iam:PutRolePolicy","iam:AttachRolePolicy"],
>  "Resource":"arn:aws:iam::123456789012:role/team-a/*",
>  "Condition":{"StringEquals":{"iam:PermissionsBoundary":
>    "arn:aws:iam::123456789012:policy/TeamBoundary"}}}
> ```
>
> Also deny removing the boundary and editing the boundary policy (`iam:CreatePolicyVersion`, `iam:SetDefaultPolicyVersion`).
>
> `iam:PassRole` is the classic escalation: whoever can pass an admin role to a Lambda or EC2 they control effectively becomes admin. Scope it to the team's role path and add `iam:PassedToService`.
>
> **Follow-up:** *Does a boundary grant anything?* — No, it only caps.

> [!question]- 37. What is the confused deputy problem and how do you prevent it?
> A trusted intermediary is tricked into using its access on behalf of someone who should not have it.
>
> **Service principals:** if your queue policy allows `sns.amazonaws.com` with no condition, a topic in any account can publish to it. Pin the source:
>
> ```json
> "Condition": {"ArnEquals": {"aws:SourceArn":
>   "arn:aws:sns:ap-southeast-1:111122223333:order-events"}}
> ```
>
> **Third-party SaaS** assuming your role: require a per-customer `sts:ExternalId`, so another customer of the vendor cannot make it use your role.
>
> **Inside your organization:** use `aws:PrincipalOrgID` instead of listing accounts.
>
> **Gotchas:** `aws:SourceIp` is absent or private for calls through VPC endpoints and AWS services, so IP-based denies break them. `aws:MultiFactorAuthPresent` is absent for long-term keys, so a deny needs `BoolIfExists`.

> [!question]- 38. Explain TGW route table association and propagation. How do you isolate prod from non-prod?
> **Association** decides which route table is consulted for traffic arriving from an attachment; each attachment has exactly one. **Propagation** advertises an attachment's CIDRs into route tables; it can be many.
>
> For isolation: associate prod VPCs with `RT-PROD`, non-prod with `RT-NONPROD`, and propagate only same-environment and shared-services CIDRs into each. With no route there is no path, whatever security groups say.
>
> A `0.0.0.0/0` static route points at the egress VPC attachment. Disable default association and propagation on the TGW, or every new attachment joins one flat table.
>
> **Gotchas:**
> - Three route tables must agree for egress: the spoke VPC, the TGW, and the egress VPC's return route.
> - A broad blackhole route does not block a more specific propagated route, because longest prefix wins.
> - TGW peering needs static routes; nothing propagates across it.

> [!question]- 39. What is TGW appliance mode and when do you need it?
> You need it when stateful appliances sit in an inspection VPC behind a Transit Gateway.
>
> By default TGW tries to keep traffic in the source AZ. For a flow between instances in different AZs, the request goes to the appliance in AZ-a and the reply to the appliance in AZ-b. The second one never saw the SYN and drops the packet.
>
> The symptom is intermittent TCP failures that depend on AZ placement.
>
> ```bash
> aws ec2 modify-transit-gateway-vpc-attachment \
>   --transit-gateway-attachment-id tgw-attach-inspection \
>   --options ApplianceModeSupport=enable
> ```
>
> With it on, both directions of a flow are pinned to the same AZ. Enable it only on the **inspection VPC attachment**, not on spokes.
>
> **Gotcha:** centralized inspection means TGW processes traffic twice, so model the cost. Also create a TGW attachment subnet in every AZ you use: workloads in an AZ without one cannot reach the TGW.

> [!question]- 40. Direct Connect versus Site-to-Site VPN, and how do you design hybrid connectivity?
> | | VPN | Direct Connect |
> |---|---|---|
> | Path | IPsec over internet | Dedicated circuit |
> | Setup | Minutes | Weeks |
> | Bandwidth | 1.25 Gbps per standard tunnel (large: 5 Gbps) | Up to 400 Gbps |
> | Latency | Variable | Consistent |
> | Encryption | Yes | No by default |
>
> A resilient design uses two DX connections in two locations, with VPN as backup, BGP everywhere. ECMP on a TGW aggregates VPN tunnels. For encryption over DX use MACsec or IPsec on top.
>
> For the same prefix, AWS prefers Direct Connect over VPN, and longest prefix beats everything.
>
> **Gotcha:** advertising more prefixes than the VIF limit (100 by default on private and transit VIFs, raisable to 1,000) takes the BGP session down entirely. Summarize, and monitor the prefix count.
>
> **Follow-up:** *How do you test failover?* — Shut the BGP session in a planned window and verify traffic moves to the backup.

> [!question]- 41. How do ALB and NLB scale, and what goes wrong with DNS and cross-zone balancing?
> An ALB is a fleet of nodes behind a DNS name. It scales by changing node size and adding nodes, and DNS returns the new IPs with a 60 s TTL. An NLB has a node per AZ with stable addresses and absorbs spikes much better.
>
> So:
> - Never hardcode ALB IPs. Clients that cache DNS forever (some JVM configurations) keep hitting old nodes.
> - ALB still scales reactively. Ramp load tests; for a known big event, reserve capacity (LCU reservation).
>
> **Cross-zone:** on by default for ALB; off by default for NLB. When off, traffic is split per AZ node, so one target alone in an AZ can get 50% while three in the other get about 17% each. Turning it on for NLB adds inter-AZ transfer charges.
>
> **Follow-up:** *Why does gRPC behind NLB load unevenly?* — One long-lived connection carries all requests.

> [!question]- 42. How does target tracking work internally?
> It creates two CloudWatch alarms and behaves like a damped controller. The high alarm reacts after about 3 one-minute datapoints; the low alarm needs about 15, so scale-in is deliberately slow.
>
> The new capacity is roughly proportional:
>
> ```text
> desired ≈ ceil(current × metric / target)
> 10 instances at 80% CPU, target 50%  ->  16
> ```
>
> This assumes the metric falls when you add instances. CPU on stateless web servers does; latency or raw queue depth does not.
>
> **Instance warm-up** excludes booting instances from the metric and counts them as capacity in flight. Set the ASG default warm-up to the measured time until an instance is really serving. Too short causes flapping; too long causes overshoot.
>
> **Gotcha:** do not edit or delete the managed alarms. And the target is your headroom: raising it to save money removes the buffer that covers boot time.

> [!question]- 43. How do you roll out a new AMI, speed up scale-out, and run Spot safely in an ASG?
> **Instance refresh** replaces instances in batches:
>
> ```bash
> aws autoscaling start-instance-refresh --auto-scaling-group-name web \
>   --preferences '{"MinHealthyPercentage":100,"MaxHealthyPercentage":150,"AutoRollback":true}'
> ```
>
> Above 100% max it launches before terminating. Add checkpoints and alarms; pin a launch template version, since rollback needs a fixed configuration.
>
> **Warm pools** keep pre-initialised stopped or running instances for slow-booting apps. Recycle them after template changes, or old images come back into service.
>
> **Spot:** use a mixed instances policy, many instance types and all AZs, `price-capacity-optimized`, an On-Demand base, and Capacity Rebalancing. Handle the 2-minute notice by draining and checkpointing.
>
> **Follow-up:** *Protect long jobs from scale-in?* — Scale-in protection set by the worker while busy. It does not stop Spot interruption or health replacement.

> [!question]- 44. Explain Aurora's storage quorum.
> Data is split into 10 GiB protection groups, each with 6 copies, two in each of 3 AZs. Writes need 4 of 6; reads for recovery need 3 of 6.
>
> - Lose a whole AZ: 4 copies remain, writes continue.
> - Lose an AZ plus one more copy: 3 remain, writes stop, but data can be read and repaired.
> - 4 + 3 > 6, so any read quorum overlaps the latest write quorum.
>
> The writer sends only **redo log records**; storage nodes build pages themselves. Normal reads do not use a quorum, because the writer tracks which segments are up to date and reads one.
>
> Small segments are repaired quickly, which shrinks the window for a second failure.
>
> **Gotcha:** storage surviving an AZ loss is not enough. You still need a replica in another AZ to promote, or recovery means creating a new instance.
>
> **Follow-up:** *Which reader gets promoted?* — Lowest promotion tier, then largest size. Set tiers so a small analytics reader is never chosen.

> [!question]- 45. How does Aurora Global Database work?
> Storage-level asynchronous replication to read-only secondary clusters in other regions, with typical lag under a second and little load on the writer.
>
> Two operations:
>
> - **Switchover:** planned, waits for the secondary to catch up, no data loss.
> - **Failover:** the primary is impaired; you accept losing the lag.
>
> ```bash
> aws rds failover-global-cluster --global-cluster-identifier orders \
>   --target-db-cluster-identifier <secondary-arn> --allow-data-loss
> ```
>
> Both commands belong in the runbook with a clear rule for choosing. Aurora PostgreSQL can bound RPO with `rds.global_db_rpo`, which blocks commits when secondaries lag too far, trading availability for data safety.
>
> **Gotcha:** intra-region RPO is zero for acknowledged commits; cross-region is not. Also plan how applications find the new writer: a global writer endpoint or your own DNS change. Watch `AuroraGlobalDBReplicationLag`.

> [!question]- 46. Why can DynamoDB throttle with spare capacity, and how do you fix a hot partition?
> Limits apply per partition as well as per table: about 3,000 RCU and 1,000 WCU. A single busy key maps to one partition.
>
> Typical bad keys: low cardinality (`STATUS#ACTIVE`), today's date, or one very popular customer or product.
>
> Adaptive capacity and automatic splitting help uneven workloads, but they cannot split a single key value without sort key diversity.
>
> Fixes:
> - Choose a higher-cardinality key such as device or user ID.
> - **Write sharding:** `key#0..N`, then fan out on reads. A suffix calculated from a known attribute keeps single-item reads cheap.
> - Cache hot reads (DAX or a cache).
> - On-demand mode for unpredictable totals; it does not remove the per-key ceiling.
>
> Find the key with Contributor Insights. Table-level metrics average it away.
>
> **Gotcha:** partitions do not merge. A temporary huge provisioned value leaves many partitions behind.

> [!question]- 47. What is single-table design, and when would you not use it?
> DynamoDB has no joins, so you pre-join at write time: related items share a partition key and one `Query` returns them.
>
> The method: list every access pattern first, design `PK` and `SK` for the busiest ones, add GSIs for the rest, and make sure none needs a `Scan`.
>
> ```text
> PK=ORDER#9001  SK=#META
> PK=ORDER#9001  SK=ITEM#0001
> PK=CUST#1001   SK=ORDER#2026-11-29#9001
> ```
>
> Tools: composite sort keys, sparse indexes, and an overloaded GSI with generic `GSI1PK`/`GSI1SK`.
>
> Avoid it when access patterns are still unknown, entities have separate lifecycles, teams or backup needs, or the workload is analytics. Stream that data to S3 and query it there.
>
> **Gotcha:** duplicated data must be updated together, using a transaction or a Streams projection, or it drifts silently.

> [!question]- 48. What do DynamoDB Streams, transactions and Global Tables guarantee?
> **Streams:** a 24-hour change log, ordered per item key. Consumers get records at least once. With Lambda, a poison record blocks its shard, so set retry limits, record age, batch bisection and a failure destination, and alarm on `IteratorAge`.
>
> **Transactions:** up to 100 items or 4 MB, all-or-nothing in one region and account, at double capacity cost. A single-item conditional write is already atomic and cheaper.
>
> **Global Tables:** multi-active replication. In the default eventually consistent mode, concurrent writes in two regions are resolved by **last writer wins**, silently. Condition expressions check only the local replica. Newer multi-Region strong consistency avoids this with extra latency and restrictions.
>
> Practical answer: give each customer a home region, or model changes as appended events.
>
> **Follow-up:** *Does PITR restore in place?* — No, to a new table; you must reapply settings such as auto scaling, streams, TTL and tags.

> [!question]- 49. How fast does Lambda scale, how do event sources differ, and what is SnapStart?
> Each function can add 1,000 concurrent executions every 10 seconds, up to the account or reserved limit. The older "3,000 burst then 500 per minute" answer is outdated.
>
> | Source | On error or throttle |
> |---|---|
> | Synchronous (API Gateway) | Caller gets it and decides |
> | Asynchronous (S3, SNS, EventBridge) | Function errors: 2 retries; throttles: retried up to 6 h |
> | SQS | Message returns after visibility timeout |
> | Kinesis, DynamoDB Streams | Shard blocks until success or expiry |
>
> For SQS, cap scaling with the event source mapping's `MaximumConcurrency`; only reserved concurrency causes throttled receives and premature DLQ moves.
>
> **SnapStart** snapshots the initialised environment when you publish a version and restores it on cold start.
>
> **Gotcha:** random seeds, unique IDs, connections and credentials are frozen in the snapshot. Recreate them in after-restore hooks.

> [!question]- 50. Explain the SQS visibility timeout and FIFO semantics.
> Receiving a message only hides it. It is removed by `DeleteMessage`. If processing outlives the visibility timeout (default 30 s, max 12 h), another consumer gets it and the work happens twice.
>
> Fixes: make consumers idempotent, extend visibility with a heartbeat (`ChangeMessageVisibility`) for long jobs, and for Lambda set the timeout to at least 6 times the function timeout. Enable `ReportBatchItemFailures` so one bad message does not return the whole batch.
>
> **FIFO** orders messages within a `MessageGroupId`, which is also the unit of parallelism: one constant group means single-threaded. Deduplication works only within 5 minutes, so "exactly once" is bounded.
>
> Use long polling (20 s) to cut empty receives, and a DLQ with `maxReceiveCount` around 3-5.
>
> **Gotcha:** on standard queues the retention clock keeps running from the original send, so give the DLQ the full 14 days.

> [!question]- 51. How do CloudFront cache keys and TTLs work?
> The **cache policy** defines the cache key and TTL bounds. The **origin request policy** forwards extra headers, cookies or query strings without adding them to the key.
>
> Every value in the key multiplies variants. Include only what changes the response body.
>
> TTL: the origin's `s-maxage` or `max-age` is clamped between `MinTTL` and `MaxTTL`; with no header, `DefaultTTL` applies.
>
> **Gotchas:**
> - `MinTTL > 0` makes CloudFront cache even `private` or `no-store` responses, so one user may see another's page.
> - With caching disabled and no origin request policy, `Authorization` and cookies never reach the origin.
> - Error responses are cached for 10 s by default.
>
> Deploy hashed filenames with a long `max-age` and a short TTL on HTML. Invalidation does not clear browser caches.
>
> **Follow-up:** *Why CDN an uncacheable API?* — TLS ends near the user and requests use AWS's backbone on reused connections.

> [!question]- 52. How do Route 53 health checks, private endpoints and hybrid DNS work?
> Checkers around the world probe independently; the endpoint is healthy if more than 18% say so. Detection is interval (30 or 10 s) times threshold (3 by default). Then clients still wait out TTLs and keep old connections, so real RTO is longer.
>
> Public checkers cannot reach private IPs. Use **private endpoint health checks** (run from a source in your VPC, since 2026-11) or a health check based on a **CloudWatch alarm**, with insufficient data set to unhealthy where silence should fail over.
>
> **Hybrid DNS:** on-prem forwards to a Resolver **inbound** endpoint; VPCs reach on-prem zones through an **outbound** endpoint and forwarding rules shared with RAM.
>
> **Gotchas:**
> - A private zone for `example.com` shadows the public one: missing names return NXDOMAIN inside the VPC.
> - Record changes depend on the us-east-1 control plane; rely on pre-configured health checks or routing controls for failover.
> - The VPC resolver limit is 1,024 packets per second per ENI.

> [!question]- 53. Describe a multi-account landing zone and the data perimeter.
> Under AWS Organizations: a management account with no workloads; a Security OU with **log archive** and **audit** accounts; an Infrastructure OU with network and shared services; Workloads split into prod and non-prod; sandbox, policy-staging and suspended OUs. Control Tower or your own IaC vends accounts with a baseline.
>
> Log archive and audit are separate because audit tooling is used daily and has a larger attack surface; the evidence must survive its compromise.
>
> Design OUs around which policies accounts need, not the org chart.
>
> **Data perimeter:**
> - RCPs: only my organization can access my resources (`aws:PrincipalOrgID`).
> - SCPs: my principals can access only my resources (`aws:ResourceOrgID`).
> - Network conditions: only from expected VPCs or IPs.
>
> Humans use IAM Identity Center, with break-glass access independent of the IdP.
>
> **Gotcha:** non-overlapping CIDRs must be planned from day one, ideally with IPAM.

> [!question]- 54. How do S3 replication, Object Lock and performance scaling work?
> **Replication** (CRR/SRR) is asynchronous and needs versioning. It covers only new objects; use Batch Replication for existing ones. Version deletes are never replicated, delete markers only if enabled, and lifecycle rules are not copied. Replication Time Control adds a 15-minute SLA. SSE-KMS objects need explicit configuration and key permissions.
>
> **Object Lock:** governance mode can be bypassed with a special permission; compliance mode cannot be shortened by anyone, including root; legal hold has no end date.
>
> **Performance:** at least 3,500 writes and 11,000 reads per second per prefix. Scaling is gradual, so a sudden burst may get `503 SlowDown`; retry with backoff and spread over prefixes. Use multipart for large objects (required above 5 GB, up to 10,000 parts) and always add a lifecycle rule to abort incomplete uploads.
>
> **Follow-up:** *Is key randomisation still needed?* — No.

> [!question]- 55. How do you control CloudWatch metric cost and design tracing?
> Every unique combination of dimension values is a separate billed metric. A customer ID as a dimension can create millions.
>
> Keep dimensions bounded and put high-cardinality context in logs. **Embedded Metric Format** helps: you log JSON, CloudWatch extracts metrics from declared dimensions, and the other fields stay queryable without becoming metrics. No `PutMetricData` calls in the request path.
>
> Also set log retention, and remember Logs Insights bills per GB scanned. Old 1-minute data rolls up after 15 days.
>
> **Tracing:** X-Ray's default sampling is 1 request per second plus 5%. Head sampling decides before you know whether a request fails. OpenTelemetry (ADOT) with **tail sampling** keeps all errors and slow traces.
>
> **Gotcha:** tail sampling needs all spans of a trace on one collector, so route by trace ID before sampling.

> [!question]- 56. How do you run a Well-Architected review, and which cost levers matter most?
> The framework has six pillars: operational excellence, security, reliability, performance efficiency, cost optimization and sustainability.
>
> Review **one workload** in a live workshop with an outside facilitator, the owners, someone on call and a product owner who can accept risk. Ask for evidence: "show me the last restore", not "do you have backups?". Rank findings by risk and effort, give each an owner, and put them in the normal backlog.
>
> Main cost levers:
> - Right-size and delete idle resources.
> - Savings Plans for the steady floor, Spot for interruptible work.
> - Graviton, gp3, off-hours schedules for non-prod.
> - S3 lifecycle and log retention.
> - Data transfer: gateway endpoints, cross-AZ traffic, NAT processing.
>
> Right-size **before** committing.
>
> **Gotcha:** cost findings are easy to quantify and tend to crowd out reliability ones. Put an expected-loss figure on those too.

## Scenario

> [!question]- 57. A role has an admin identity policy but gets AccessDenied. How do you debug it?
> Do not start by editing the identity policy. Find which layer denied.
>
> 1. **Who am I?** `aws sts get-caller-identity`. A wrong profile or a fallback to the node role is common.
> 2. **Read the message.** It often names the layer: "explicit deny in a service control policy", "resource control policy", "permissions boundary", "no VPC endpoint policy allows". EC2 may return an encoded message; use `decode-authorization-message`.
> 3. **CloudTrail:** `errorCode`, `errorMessage`, principal ARN, region, endpoint ID.
> 4. **If SCP:** walk the ancestry.
>
> ```bash
> aws organizations list-parents --child-id <account>
> aws organizations list-policies-for-target --target-id <ou> --filter SERVICE_CONTROL_POLICY
> ```
>
> 5. Otherwise check boundary, session policy, resource and key policies, endpoint policy. Check conditions such as region, tags or MFA.
>
> Fix at the layer that denies: nothing in the account can override an SCP. Prevent repeats by testing SCPs on a canary OU.
>
> **Gotcha:** the policy simulator does not model every layer. IAM changes are also eventually consistent.

> [!question]- 58. A role in account A cannot read an SSE-KMS object in account B, although the bucket policy allows it. Why?
> Cross-account KMS access needs permission on both sides, and the S3 error can hide that KMS is the problem.
>
> Check all of these:
>
> 1. Role A identity policy: `s3:GetObject` on the object ARN.
> 2. Bucket policy in B: allows role A.
> 3. Role A identity policy: `kms:Decrypt` on the key ARN in B.
> 4. Key policy in B: allows role A.
> 5. SCPs, RCPs and any VPC endpoint policy.
>
> Look in CloudTrail for a failed `Decrypt` with an `errorCode`.
>
> If the key is the AWS managed `aws/s3` key, stop: its policy cannot be changed, so cross-account reads cannot work. Re-encrypt with a customer managed key.
>
> Also check object ownership on old buckets: with ACLs enabled, an object written by a third account may not belong to the bucket owner.
>
> **Follow-up:** *Why 403 for a key that does not exist?* — Without `s3:ListBucket`, S3 hides existence.

> [!question]- 59. An app times out connecting to a database in a peered VPC. Walk through it.
> Follow the path layer by layer, in both directions.
>
> 1. **DNS:** does the name resolve to the private IP?
> 2. **Peering:** is it `active`?
> 3. **Source subnet route table:** peer CIDR to `pcx-`?
> 4. **Destination subnet route table:** return route? Check the table actually associated with the database subnet.
> 5. **Security group** on the database: inbound from the app's CIDR or SG.
> 6. **NACLs** both ways, including ephemeral ports.
> 7. **Listener** and host firewall.
>
> Flow logs help: `ACCEPT` for the inbound SYN but a client timeout points to the reply path (route or NACL), not the stateful security group. `REJECT` means SG or NACL. No record at the destination suggests the packet never arrived.
>
> Reachability Analyzer checks routes, SGs and NACLs without sending traffic.
>
> Prevention: create routes for every relevant table from IaC.
>
> **Follow-up:** *Works from two AZs only?* — Compare per-AZ route tables.

> [!question]- 60. Users get occasional 502s from an ALB and the app logs show nothing. What do you do?
> Suspect a keep-alive race.
>
> 1. **Metrics:** `HTTPCode_ELB_502_Count` up, `HTTPCode_Target_5XX_Count` flat: the app did not produce the error.
> 2. **Access logs:** `target_status_code` is `-` and the failure is immediate, not at a timeout. Errors spread evenly over targets means configuration, not one bad host.
> 3. **Compare timeouts:** ALB idle timeout is 60 s by default. Node.js defaults to 5 s keep-alive, Gunicorn to 2 s.
>
> The target closes an idle connection just as the ALB reuses it.
>
> **Fix:** backend keep-alive longer than the ALB idle timeout.
>
> ```javascript
> server.keepAliveTimeout = 75000;
> server.headersTimeout = 80000;
> ```
>
> Also check other causes: app crashes or restarts, bad response headers, deploys without draining.
>
> Prevention: set both values explicitly in code and IaC, and alarm on `TargetConnectionErrorCount`. The same rule applies at each hop, including CloudFront to ALB.

> [!question]- 61. An ASG keeps replacing instances, or its desired count rises but nothing launches. What do you check?
> Start with scaling activities; they state the reason.
>
> ```bash
> aws autoscaling describe-scaling-activities --auto-scaling-group-name web --max-items 20
> ```
>
> **Nothing launches:**
> - `VcpuLimitExceeded`: raise the quota.
> - `InsufficientInstanceCapacity`: more instance types and AZs.
> - No free IPs in subnets.
> - Bad launch template, or a KMS key policy that blocks encrypted volumes (instance terminates right away).
> - Suspended processes, or desired already at max.
>
> **Replacement loop:**
> - Check target health reason codes.
> - Grace period shorter than boot time.
> - Wrong health path or port, or security group does not admit the ALB.
> - User data failing: read console output and cloud-init logs.
>
> During investigation you can suspend `ReplaceUnhealthy` to keep an instance for inspection, and resume it afterwards.
>
> Prevention: alarm on the gap between desired and in-service capacity, and keep health checks shallow.

> [!question]- 62. p99 latency rose sharply, p50 did not, and nothing alarmed. How do you investigate?
> A flat p50 with a much higher p99 means a subset of requests takes a slow path, not general resource exhaustion.
>
> 1. **Metrics:** confirm with percentiles, find the start time, check traffic, CPU and memory.
> 2. **Correlate** with deploys, config and feature flag changes.
> 3. **Traces:** filter slow ones and compare with fast ones to find the slow hop.
> 4. **Logs:** group slow requests by tenant, endpoint, input size, flag, query.
> 5. **Database:** check the query plan and rows examined.
>
> A typical finding: a flag makes some customers send much larger requests, and a query without an index turns into a scan.
>
> **Mitigate** first (turn the flag off or roll back), then fix the index or query.
>
> Prevention: alarm on p99 or SLO burn rate per endpoint, not average latency; keep structured logs with the fields you need to split on; use tail sampling.

> [!question]- 63. A flash sale will bring 2,000 req/s to a Lambda API that takes 2 s. What happens and what do you do?
> Required concurrency is 2,000 × 2 = **4,000**. With the default quota of 1,000, about three quarters of the concurrency is missing: clients get throttled, and every other function sharing the pool suffers too.
>
> Before the event:
> 1. Request a concurrency quota increase with headroom.
> 2. Reserve concurrency for other critical functions.
> 3. Schedule provisioned concurrency ahead of the start.
> 4. **Reduce duration.** At 0.5 s you need only 1,000.
> 5. Move non-interactive work behind SQS.
> 6. Check downstreams: database connections (RDS Proxy), API Gateway throttles, third parties.
> 7. Load test.
>
> During the event watch `Throttles`, `ConcurrentExecutions`, p99 and spillover invocations.
>
> **Follow-up:** *Is the scaling rate a problem?* — At 1,000 per 10 s it reaches 4,000 in about 30-40 s; the quota is the main limit.

> [!question]- 64. After a 17-minute downstream outage, thousands of orders were never processed, though errors are back to zero. What happened and how do you fix it?
> Likely design: SNS or EventBridge invoking Lambda directly. The function failed, async retries ran out within minutes, and with no DLQ or on-failure destination the events were discarded. The producer got success, so nothing looked wrong on its side.
>
> **Recover:** find the gap by reconciling the source of truth (orders table) against results, then republish idempotently. An EventBridge archive would allow replay, if it existed.
>
> **Fix:**
> ```text
> producer -> SNS/EventBridge -> SQS per consumer -> Lambda
>                                     -> DLQ
> ```
> Set 14-day retention, visibility at least 6 times the function timeout, `ReportBatchItemFailures`, and limit concurrency so draining does not overwhelm the recovered service. Redrive the DLQ with `start-message-move-task`.
>
> **Prevent:** alarm on `ApproximateAgeOfOldestMessage` and any DLQ depth, not only error counts. Use an outbox if publishing can fail after the database commit.

> [!question]- 65. DynamoDB writes are being throttled although consumed capacity is well below provisioned. Diagnose.
> Averages at table level hide the cause.
>
> 1. **Which resource throttles?** Check throttle metrics for the table and each **GSI**. A small GSI back-pressures base writes.
> 2. **Hot key?** Enable Contributor Insights. One key is capped near 1,000 WCU.
> 3. **Short bursts?** 1-minute averages hide second-long spikes; compare `Sum` with capacity times the period.
> 4. **Recent changes:** bulk job, new index backfill, a date-based key, an auto scaling limit or slow scaling.
> 5. **Account or table quota**, especially in on-demand mode with a sudden jump far above the previous peak.
>
> Fixes by cause: raise GSI capacity or use on-demand; shard or redesign the hot key; pace batch jobs; pre-warm before known events.
>
> Clients should retry with exponential backoff and jitter, and handle `UnprocessedItems` in batch writes.
>
> Prevention: alarms on throttle events per table and index.

> [!question]- 66. Aurora failed over in 30 seconds, but the application was down for 10 minutes. Why?
> The database recovered; the clients did not.
>
> Check:
> 1. `describe-events` for the real failover timeline.
> 2. App errors: connection timeouts, or `cannot execute INSERT in a read-only transaction` (pool still attached to the old writer).
> 3. Was the app using the **cluster endpoint** rather than an instance endpoint?
> 4. DNS caching: the JVM may cache far longer than the 5 s TTL.
> 5. Pool settings: no validation, unlimited lifetime, no socket timeout. A dead TCP connection can hang for many minutes on OS defaults.
>
> Fixes: short DNS cache, `socketTimeout` and TCP keepalives, pool `maxLifetime`, evict on read-only errors, a topology-aware driver or RDS Proxy.
>
> Retries must be idempotent: a timed-out `COMMIT` may have succeeded.
>
> Prevention: test with `aws rds failover-db-cluster` in game days.

> [!question]- 67. Pods are stuck in ContainerCreating on EKS with "failed to assign an IP address". What now?
> With the VPC CNI every pod takes a VPC IP, so suspect address exhaustion or a per-node limit.
>
> ```bash
> kubectl describe pod <pod>
> aws ec2 describe-subnets --query 'Subnets[].[SubnetId,AvailableIpAddressCount]'
> kubectl logs -n kube-system -l k8s-app=aws-node
> ```
>
> - **Subnet full:** add pod subnets, a secondary CIDR (`100.64.0.0/10`) with custom networking.
> - **Warm pool waste:** tune `WARM_IP_TARGET` and `MINIMUM_IP_TARGET`.
> - **Node limit reached** (usually "Too many pods"): max is ENIs × (IPs per ENI − 1) + 2; enable prefix delegation or use bigger nodes.
> - Prefix delegation needs contiguous /28 blocks, so fragmentation can still fail.
> - CNI IAM permissions missing or `aws-node` unhealthy.
>
> Prevention: size subnets for peak pods (not nodes) and alarm on free IPs.
>
> **Follow-up:** *ECS tasks cannot pull images?* — Check the execution role and the route to ECR, S3 and logs (NAT or endpoints).

> [!question]- 68. The S3 bill keeps growing although the team deletes data daily. Find the reason.
> Look at what is stored, not at what `aws s3 ls` shows.
>
> 1. **Versioning:** a delete only adds a marker; old versions are still billed.
> 2. **Incomplete multipart uploads:** invisible in object listings.
> 3. **Wrong class economics:** tiny objects in IA (128 KB minimum), early deletion fees.
> 4. **Requests or transfer** rather than storage; check the usage type in Cost Explorer.
>
> Use Storage Lens or S3 Inventory, plus:
>
> ```bash
> aws s3api list-object-versions --bucket b --max-items 100
> aws s3api list-multipart-uploads --bucket b
> ```
>
> **Fix:** lifecycle rules with `NoncurrentVersionExpiration`, expired delete marker cleanup and `AbortIncompleteMultipartUpload`. Confirm retention requirements before deleting history.
>
> **Gotcha:** `put-bucket-lifecycle-configuration` replaces the whole configuration, so include existing rules.
>
> Prevention: bake these rules into the bucket module.

> [!question]- 69. CloudFront has a 12% hit ratio on a public product page. How do you fix it?
> Usually the cache key is too wide.
>
> 1. Check the behavior that matches the path (first match wins) and its cache policy.
> 2. Look for all cookies, all query strings, or headers such as `User-Agent` in the key. Analytics cookies make every visitor unique.
> 3. Check origin `Cache-Control`: `private`, `no-store` or tiny `max-age`.
> 4. Use logs and `curl -sI` to see `X-Cache` and `Age`.
>
> Fix: key only on values that change the response; forward other values with the origin request policy; strip `utm_*` and normalise headers with a CloudFront Function; consider Origin Shield.
>
> Before widening caching, confirm the page really is not personalised. Otherwise users may see each other's data. If that already happens, disable caching for the path and invalidate immediately, then treat it as a security incident.
>
> Prevention: alarm on `CacheHitRate` and review policy changes.

> [!question]- 70. The primary region is failing. How do you run the failover, and what commonly breaks?
> Follow a tested runbook with a pre-agreed trigger, so you do not lose an hour deciding.
>
> 1. **Confirm and declare:** your signals and AWS Health. Check the DR region is healthy.
> 2. **Check replication lag** and record expected data loss.
> 3. **Fence** the primary writers to avoid split brain.
> 4. **Promote data:** Aurora global failover; Global Tables are already writable.
> 5. **Scale compute** from IaC.
> 6. **Shift traffic** using data-plane mechanisms: health checks or ARC routing controls.
> 7. **Verify** business flows, then communicate.
>
> What commonly breaks: low quotas, missing secrets or certificates, KMS key permissions in the DR region, Terraform state only in the failed region, hardcoded regional ARNs, and objects never replicated because they predate the replication rule.
>
> Then plan **failback**: reverse replication and move in a controlled window.
>
> Prevention: regular game days measuring real RPO and RTO.


