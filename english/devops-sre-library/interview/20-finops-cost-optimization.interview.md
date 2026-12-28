# Interview: FinOps & Cost Optimization

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`finops-cost-optimization.md`](../20-finops-cost-optimization/finops-cost-optimization.md)

---

## Warm-up

> [!question]- 1. What is FinOps, in engineering terms?
> FinOps (Cloud Financial Operations) is the practice of treating cloud cost as an engineering signal with the same rigor as reliability or security, with engineering, finance and product sharing ownership of it.
>
> The reason is that in the cloud, engineers make spending decisions every day: instance type, replica count, retention period, which AZ a service runs in. In the old model, finance saw an invoice a month or a quarter later, and the people reconciling it had not made any of those decisions. FinOps closes that loop: cost data is near real time, attributed to the owning team, and visible in the same workflow as latency and error rates.
>
> It is not the same as "cost cutting". The goal is value per unit of spend. Sometimes the right FinOps outcome is spending more, because it buys reliability or faster delivery that is worth it.
>
> **Follow-up:** *Who owns cloud cost?* — The team that creates the resource owns its cost. A central FinOps or platform function provides data, tooling, commitment purchasing and policy.

> [!question]- 2. Why isn't a one-off cost audit enough?
> Because savings regress. An audit fixes the state on one day, while the causes of waste keep operating.
>
> Typical regression drivers:
>
> - New services launch with generous default sizing.
> - Traffic and data volume grow.
> - A right-sized instance type gets reverted during an unrelated migration.
> - A new bucket or log group is created without a retention policy.
> - A temporary environment is never torn down.
>
> The same argument applies to reliability: you do not replace monitoring with a quarterly manual log review. So the durable approach is continuous: enforced tagging at creation time, anomaly detection, automated shutdown and expiry, and a recurring review with named owners.
>
> An audit is still useful as a starting point. It gives you the baseline and the first quick wins. The mistake is treating it as the end.
>
> **Follow-up:** *What is the first thing you automate after an audit?* — Guardrails that stop the found waste from returning, for example required tags and default retention in the IaC modules.

> [!question]- 3. Describe the FinOps lifecycle.
> The FinOps Foundation describes three phases that loop continuously: **Inform, Optimize, Operate**.
>
> | Phase | Question | Typical work |
> |---|---|---|
> | Inform | What are we spending, and on what? | Allocation, tagging, dashboards, anomaly detection, forecasting |
> | Optimize | Where can we spend less without delivering less? | Right-sizing, commitments, architecture changes, waste removal |
> | Operate | How do we keep doing this? | Automated policies, review cadence, targets, culture |
>
> It loops because architecture and traffic keep changing, so yesterday's optimization can be wrong tomorrow. It is also not strictly sequential across an organisation: one team can be in Operate for compute while still in Inform for data transfer.
>
> **Follow-up:** *Where do teams usually go wrong?* — They jump to Optimize without Inform. They buy commitments or resize things without knowing who owns the spend or whether the change helped.

> [!question]- 4. What is the difference between showback and chargeback?
> **Showback** reports to each team what their resources cost, without moving money. **Chargeback** actually debits that cost from the team's budget.
>
> Showback builds awareness with little friction. It is the usual first step, and it is where you discover that the tags are incomplete or that shared costs are unexplained.
>
> Chargeback creates a real financial incentive, but it only works if the teams trust the numbers and the organisation has agreed on the rules: how shared costs are split, how commitment discounts are distributed, and how disputes are handled.
>
> The order matters. Start with showback, fix the attribution until teams stop disputing it, then consider chargeback. Some organisations never need chargeback, because visibility plus team-level targets already change behaviour.
>
> **Follow-up:** *What happens if you charge back on bad data?* — Teams dispute the bill, argue about methodology instead of optimizing, and stop trusting cost data at all.

> [!question]- 5. What are the main levers to reduce compute cost?
> Four main ones:
>
> | Lever | Typical saving | Main trade-off |
> |---|---|---|
> | Reserved Instances / Savings Plans | about 30-70% | 1 or 3 year commitment |
> | Spot / preemptible | up to about 90% | Capacity can be reclaimed at short notice |
> | Right-sizing | varies | Needs repeated measurement |
> | Scheduled shutdown of non-prod | about 65% for nights and weekends | Needs automation and an override |
>
> I would add two more: deleting idle resources entirely, and architectural changes such as newer instance generations, ARM processors, or serverless for spiky low-volume work.
>
> Order matters. First remove waste, then right-size, then commit to the remaining steady baseline. If you commit first, you lock in the oversized footprint. Spot covers the interruption-tolerant part on top of the baseline.
>
> **Follow-up:** *Which one is usually fastest?* — Deleting idle resources and scheduling non-prod. They need no application change.

> [!question]- 6. Which non-compute costs tend to surprise people?
> The big ones are data transfer, storage that only grows, and telemetry.
>
> - **Data transfer:** cross-AZ, cross-region, internet egress, and NAT Gateway processing. It is spread over many resources and hard to see in a design review.
> - **Snapshots and backups:** with no retention policy they accumulate forever.
> - **Logs, metrics and traces:** ingestion and retention can rival the compute they observe. Some log services keep data forever by default.
> - **Orphans:** unattached volumes, idle load balancers, unused public IPs, old container images.
> - **Object storage:** old object versions and incomplete multipart uploads that no one can see in a normal listing.
>
> What they share is that nobody made an explicit decision to pay for them. They are policy gaps, so the fix is a default policy such as expiry and lifecycle rules, not a reminder.
>
> **Follow-up:** *How do you find them?* — Group billing data by usage type, not only by service, and look for lines that grow steadily.

> [!question]- 7. What is unit economics in cloud cost management?
> It expresses infrastructure spend per unit of business activity: cost per active customer, per 1,000 API requests, per completed order.
>
> ```text
> cost per unit = attributable infrastructure cost / units of business activity
> ```
>
> It answers the question a raw bill cannot: is cost growing faster or slower than the business it supports? A bill up 30% with users up 50% means each user became about 13% cheaper to serve (1.30 / 1.50 = 0.87). The bill went up and efficiency improved.
>
> The opposite also happens: a flat bill while traffic drops by half means unit cost doubled, and nobody notices if they only watch the total.
>
> It does not replace total spend. Finance still has a budget and cash flow to manage. Unit cost tells you whether growth in that total is healthy.
>
> **Follow-up:** *What do you need before you can compute it?* — Trusted cost allocation and a business activity metric over the same period.

## Core

> [!question]- 8. Why should the Inform phase come before Optimize?
> Because without attribution you cannot tell what to optimize, who should do it, or whether it worked.
>
> Suppose the total bill drops 5% after a right-sizing campaign. Was that the campaign, a traffic dip, or a team deleting a test cluster? Meanwhile the most wasteful workload may be untouched because nobody could see it was theirs. Optimizing unattributed spend can simply move cost around and make the aggregate look better.
>
> A workable Inform foundation has:
>
> - Allocation by team, service and environment, with a known percentage of unallocated spend.
> - A defined rule for shared costs.
> - Dashboards engineers actually open, with daily data.
> - Anomaly alerts routed to owners.
> - A baseline, so improvements can be measured.
>
> This does not mean waiting for perfect tagging. Obvious waste, such as unattached volumes or an idle cluster, can be removed on day one. Irreversible decisions such as 3-year commitments should wait for good data.
>
> **Follow-up:** *What allocation coverage is good enough?* — There is no universal number. Many teams target around 80-90% or more directly attributed, with the rest covered by an explicit shared-cost rule.

> [!question]- 9. How would you design a tagging strategy?
> Keep a small mandatory schema, control the allowed values, and enforce it at creation time.
>
> ```yaml
> team: payments            # owning team
> environment: prod         # prod | staging | dev
> cost-center: cc-1234      # finance identifier
> service: checkout-api     # logical service
> ```
>
> Design points:
>
> - **Few tags.** Four that are always correct beat twenty that are half filled.
> - **Controlled values.** `prod`, `Prod` and `production` become three groups. Keys and values are case sensitive in AWS.
> - **Enforce, do not document.** Use IaC module defaults, policy-as-code in CI, cloud policies that deny untagged creation, and admission control for Kubernetes labels.
> - **Activate for billing.** In AWS a tag must be activated as a cost allocation tag before it appears in billing data. It is not applied to history unless you request a backfill.
> - **Know the limits.** Some charges cannot be tagged, and resources created by controllers may not inherit tags.
>
> Also use the account or project structure as the coarse boundary. It cannot be forgotten the way a tag can.
>
> **Follow-up:** *What about existing untagged resources?* — Report them by spend, assign owners using audit logs, fix the biggest first, and set a date after which unowned non-prod resources are stopped.

> [!question]- 10. How do you query AWS cost grouped by team?
> Use the Cost Explorer API and group by the cost allocation tag.
>
> ```bash
> aws ce get-cost-and-usage \
>   --time-period Start=2026-10-01,End=2026-11-01 \
>   --granularity MONTHLY \
>   --metrics UnblendedCost \
>   --group-by Type=TAG,Key=team
> ```
>
> Things worth saying in an interview:
>
> - **The end date is exclusive.** To cover all of October, `End` must be 1 November. Using 31 October silently drops a day.
> - The `team` tag must be activated as a cost allocation tag.
> - Untagged spend appears as a group with an empty value (`team$`). Track that share; it is your allocation gap.
> - Choose the metric deliberately: unblended shows the charge as billed, amortized spreads commitment fees over the usage they cover.
> - Each API request is charged a small fee, so do not poll it in a tight loop.
>
> For resource-level or line-item analysis, use the Cost and Usage Report (CUR 2.0 data export) in S3 and query it with something like Athena.
>
> **Follow-up:** *Two groupings at once?* — Yes, up to two `--group-by` entries, for example tag and service.

> [!question]- 11. How do you handle shared costs such as NAT gateways, a Kubernetes control plane or the observability stack?
> Write an explicit shared-cost policy, agree on it in advance, and apply it consistently.
>
> | Option | Pros | Cons |
> |---|---|---|
> | Even split | Simple | Small users subsidise large ones |
> | Proportional to usage | Fairer, rewards efficiency | Needs a reliable usage metric |
> | Proportional to direct spend | Easy to compute | Direct spend may not match shared usage |
> | Held in a platform budget | No disputes about allocation | Consumers get no incentive |
>
> In practice it is often a mix. NAT and network costs are split by bytes from flow logs, observability by ingested volume, and the control plane is held by the platform team because it is small and fixed.
>
> Two rules matter more than the formula. Keep shared cost visible as its own line rather than silently blending it in. And do not dump unallocated spend onto whichever team is easiest to identify. That is a classic cause of chargeback disputes.
>
> **Follow-up:** *What about idle cluster capacity?* — Show it separately. Teams own the gap between their requests and usage; the platform team owns unrequested node capacity.

> [!question]- 12. Reserved Instances versus Savings Plans: what is the difference?
> Both trade a 1 or 3 year commitment for a discount. The difference is what you commit to.
>
> - **Reserved Instances** commit to instance attributes (family, region, platform, tenancy). Standard RIs give a larger discount and less flexibility. Convertible RIs can be exchanged.
> - **Compute Savings Plans** commit to a spend rate in USD per hour and apply across instance families, sizes and regions, plus Fargate and Lambda.
> - **EC2 Instance Savings Plans** are tied to one family in one region, with a deeper discount.
>
> For EC2, Savings Plans are usually the simpler default. RIs still matter for managed services such as RDS, ElastiCache or OpenSearch, although AWS has been adding Savings Plan options for some databases, so check current coverage.
>
> A billing commitment is not a capacity guarantee. Only zonal RIs or On-Demand Capacity Reservations reserve capacity.
>
> Other clouds have equivalents, such as committed use discounts in GCP.
>
> **Follow-up:** *Upfront or not?* — All upfront gives the largest discount but ties up cash. It is a finance decision about the cost of capital.

> [!question]- 13. What makes a workload suitable for Spot instances?
> It must tolerate losing an instance at short notice without affecting users or losing work.
>
> Good candidates: stateless web replicas behind a load balancer, CI runners, batch jobs, queue consumers with idempotent processing, and checkpointed data or training jobs. Poor candidates: single-instance databases, quorum members concentrated on Spot, and long jobs with no checkpoint.
>
> Make it work by:
>
> - Diversifying across many instance types and AZs, so one capacity pool cannot take everything.
> - Handling the notice: AWS gives 2 minutes, GCP and Azure about 30 seconds.
> - Draining: stop taking traffic, finish or re-queue work.
> - Keeping an on-demand or committed floor for the minimum capacity you cannot lose.
> - Using a PodDisruptionBudget for voluntary drains, while remembering it cannot stop the provider reclaiming a node.
>
> On AWS you no longer bid. You pay the current Spot price, with an optional maximum price.
>
> **Follow-up:** *How do you test it?* — Inject interruptions, for example with AWS Fault Injection Service, and watch error rates and job completion.

> [!question]- 14. How do you approach right-sizing?
> Measure real utilization over a representative period, resize with headroom, verify, and repeat.
>
> ```bash
> aws ce get-rightsizing-recommendation --service AmazonEC2
> ```
>
> AWS Compute Optimizer is another source. Treat both as candidates, not decisions.
>
> What I check before changing anything:
>
> - A window that includes peaks: weekly cycle at least, plus month-end if it matters.
> - Percentiles and maxima, not only averages.
> - All dimensions: CPU, memory, network, disk IOPS and throughput. EC2 does not report memory by default, so you need an agent.
> - Headroom for failover. If one of three AZs fails, the rest carry 50% more load.
> - Burstable instances, where CPU credits can hide a problem.
>
> Then change gradually, starting with low-risk workloads, and watch latency and errors with a rollback ready.
>
> The gotcha is decay. A workload sized correctly last year may be wrong now, so right-sizing belongs in a recurring review.
>
> **Follow-up:** *Vertical or horizontal?* — Often both: smaller units plus autoscaling follows demand better than a few large instances.

> [!question]- 15. How would you implement scheduled shutdown of non-production environments?
> Automate it, make it opt-out, and provide an easy override.
>
> - Tag resources, for example `schedule: office-hours`.
> - A scheduler (cloud scheduler, cron job or ready-made instance scheduler) stops them in the evening and starts them in the morning.
> - In Kubernetes, scale Deployments to zero (for example with KEDA's cron scaler or a downscaler), and let the node autoscaler remove the empty nodes.
> - For override, a temporary annotation or chat command that extends the environment and expires automatically.
>
> The math: running 12 hours a day on weekdays is 60 of 168 hours, about 64% less compute time.
>
> Gotchas:
>
> - Stopping an instance does not stop charges for its disks, IPs or load balancers.
> - A stopped RDS instance starts again automatically after 7 days.
> - Teams in other time zones and nightly test jobs need their own schedule.
> - Savings only materialise if nothing is committed to cover those hours.
>
> **Follow-up:** *Why not ask people to shut things down?* — Manual routines are forgotten. The default must be off, not on.

> [!question]- 16. How do you reduce object storage cost safely?
> Use lifecycle rules that match the real access pattern, and expire what you no longer need.
>
> ```json
> {"Rules": [{
>   "ID": "logs", "Status": "Enabled",
>   "Filter": {"Prefix": "logs/"},
>   "Transitions": [{"Days": 30, "StorageClass": "STANDARD_IA"}],
>   "Expiration": {"Days": 365},
>   "NoncurrentVersionExpiration": {"NoncurrentDays": 30},
>   "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 7}
> }]}
> ```
>
> Colder is not automatically cheaper:
>
> - Infrequent-access and archive classes charge for retrieval.
> - They have minimum storage durations (30, 90 or 180 days), and early deletion is still billed.
> - Small objects have minimum billable sizes or per-object overhead, and each transition is a paid request.
> - Some archive classes need hours to restore, which affects your recovery time.
>
> When access patterns are unknown, Intelligent-Tiering moves objects automatically for a small monitoring fee.
>
> **Follow-up:** *A versioned bucket keeps growing after you delete files. Why?* — A delete only adds a delete marker. Old versions remain until a noncurrent-version rule removes them.

> [!question]- 17. How do you control snapshot, backup and log retention cost?
> Give every class of data an explicit retention period, and make it the default.
>
> Unbounded retention is usually not a decision, just a missing one, and the cost grows steadily with no benefit past the needed window.
>
> - Derive retention from recovery objectives and legal or audit requirements. Confirm regulated periods with the compliance owners.
> - Use a tiered schedule, for example daily for 14 days, weekly for 2 months, monthly for a year.
> - Automate with AWS Backup, Data Lifecycle Manager or the database's retention settings.
> - Set log retention on every log group; in CloudWatch Logs the default is never expire.
> - Reduce log volume at the source: levels, sampling, dropping duplicate fields.
>
> A gotcha with EBS snapshots: they are incremental. Deleting an old snapshot frees only the blocks no other snapshot references, so savings can be much smaller than the volume size suggests.
>
> Also check orphaned snapshots from deleted volumes and old AMIs.
>
> **Follow-up:** *How do you prove backups are still adequate after shortening retention?* — Run restore tests and check the oldest restorable point against the requirement.

> [!question]- 18. Why is cross-AZ data transfer so often underestimated?
> Because it has no single obvious resource behind it. It appears as generic data transfer, while it is generated by thousands of service-to-service calls.
>
> On AWS it is commonly USD 0.01 per GB in each direction, so about USD 0.02 per GB transferred. 500 TB a month is about USD 10,000. Check current pricing per provider and service.
>
> It usually comes from a correct decision: spreading replicas across AZs for availability. A chatty microservice mesh then sends roughly two thirds of calls across zones in a three-AZ setup with random balancing.
>
> Ways to reduce it without giving up availability:
>
> - Zone-aware routing: Kubernetes `trafficDistribution: PreferSameZone` (`PreferClose` is its deprecated alias, needed on older clusters), or locality load balancing in a mesh.
> - Read from in-zone replicas, and let Kafka consumers fetch from the closest replica.
> - Compress payloads, batch calls, cache.
>
> Do not collapse to one AZ for production just to save this.
>
> **Follow-up:** *What is the risk of zone-aware routing?* — Uneven load: a zone with few endpoints can be overloaded. Spread replicas evenly and watch per-zone saturation.

> [!question]- 19. In Kubernetes, why do requests rather than usage drive cost?
> Because the scheduler places pods based on requests only. A node is "full" when the requests reach its allocatable capacity, even if the pods are idle.
>
> ```text
> Node allocatable: 8 vCPU
> Sum of requests:  8 vCPU   -> no more pods fit
> Actual usage:     2.1 vCPU -> 26% of requested
> ```
>
> New pods then go Pending, and Cluster Autoscaler or Karpenter adds nodes, while the existing ones sit mostly idle. You pay for close to 4 times the CPU actually used. Some of that is legitimate headroom, but usually not all.
>
> The usual cause is requests set generously at first launch and never revisited. It compounds across every workload in the cluster, which is why it is such a high-leverage target.
>
> The same applies to memory. Whichever resource fills first decides the node count, so check both.
>
> **Follow-up:** *If you lower requests, does the bill drop immediately?* — Only when nodes are actually removed. Freed requests save nothing until the autoscaler consolidates.

> [!question]- 20. Explain the Kubernetes QoS classes and their cost impact.
> Kubernetes derives a QoS class from requests and limits.
>
> | Class | Condition | Cost and risk |
> |---|---|---|
> | Guaranteed | Every container has CPU and memory requests equal to limits | Nothing overcommitted; last to be evicted |
> | Burstable | At least one request or limit, but not Guaranteed | Can use spare capacity; the usual choice |
> | BestEffort | No requests or limits | Free to the scheduler; first to suffer under pressure |
>
> Setting requests equal to limits reserves the peak all the time, so bin-packing suffers.
>
> Two precise points. First, Guaranteed pods are still CPU-throttled if they try to exceed their CPU limit; the limit is enforced whatever the request is. Second, they are not immune to eviction or OOM kill: they are just the least likely victims. Under memory pressure the kubelet considers usage above requests and pod priority.
>
> **Follow-up:** *A common production default?* — Set memory request equal to limit, set a realistic CPU request, and often omit the CPU limit, if platform policy allows.

> [!question]- 21. How do you use VPA to measure the gap without risk?
> Run it with `updateMode: "Off"`. It collects usage and publishes recommendations but never changes pods.
>
> ```yaml
> apiVersion: autoscaling.k8s.io/v1
> kind: VerticalPodAutoscaler
> metadata:
>   name: payment-service-vpa
> spec:
>   targetRef:
>     apiVersion: apps/v1
>     kind: Deployment
>     name: payment-service
>   updatePolicy:
>     updateMode: "Off"
> ```
>
> ```bash
> kubectl describe vpa payment-service-vpa
> # Target, Lower Bound, Upper Bound per container
> ```
>
> VPA is a separate add-on, not part of a default cluster. The default recommender uses a decaying histogram of roughly the last 8 days, weighted to recent samples, so month-end peaks may be missing. Compare with longer history in your metrics system.
>
> Recommendations are inputs. Check memory peaks, startup CPU spikes (JVM) and `minAllowed` / `maxAllowed` before applying.
>
> **Follow-up:** *Why not auto mode?* — Applying changes can evict and recreate pods. The `Auto` mode itself is deprecated (use `Recreate` or `InPlaceOrRecreate`); in-place resize reduces evictions, but depends on your versions.

> [!question]- 22. Cluster Autoscaler versus Karpenter: how do they affect cost?
> Both add nodes for unschedulable pods and remove unneeded ones. The difference is how they choose and repack nodes.
>
> - **Cluster Autoscaler** scales predefined node groups. It removes a node when its requested utilization is below a threshold (50% by default) and its pods fit elsewhere.
> - **Karpenter** provisions individual nodes directly, picking instance types and sizes to fit the pending pods. It actively consolidates: deleting nodes or replacing them with cheaper ones, and it mixes Spot and on-demand naturally.
>
> Karpenter usually packs tighter, at the price of more pod churn. Control that with disruption budgets, PodDisruptionBudgets and `consolidateAfter`.
>
> Neither one fixes inflated requests. They pack according to requests, so bad requests are packed efficiently and still waste money.
>
> Things that block scale-down: restrictive PDBs, pods without a controller, local storage, `safe-to-evict: "false"` or `karpenter.sh/do-not-disrupt` annotations, and strict anti-affinity.
>
> **Follow-up:** *What does HPA add?* — It changes replica count with load; the node autoscaler then follows with node count.

> [!question]- 23. What do Kubecost and OpenCost give you that the cloud bill does not?
> They allocate the cost of shared nodes down to namespace, workload and label.
>
> The cloud bill sees EC2 instances and disks. It does not know which team's pods ran on them. These tools combine node prices with metrics about requests and usage to produce a cost per workload, and they show idle and unallocated capacity.
>
> OpenCost is the open-source CNCF project; Kubecost is a commercial product built around the same idea, with more reporting and recommendations.
>
> Caveats:
>
> - Allocation is a model. A common choice is to charge the greater of request and usage, which makes over-requesting visible on the owner's bill.
> - List prices may not match your real discounted rates unless you integrate billing data.
> - Consistent labels are still required.
> - Out-of-cluster costs such as managed databases need separate handling.
>
> This is the Kubernetes version of the Inform phase. AWS also offers split cost allocation data for EKS in the CUR.
>
> **Follow-up:** *Does it reduce cost?* — No. It only shows where to act.

> [!question]- 24. How do you choose the unit for unit economics?
> Pick the unit that really drives infrastructure cost, not just the one the business already reports.
>
> | Unit | Works when | Misleads when |
> |---|---|---|
> | Per customer | Customers behave similarly | A few large customers use 100 times more |
> | Per request or transaction | Usage drives cost and is metered consistently | Request types differ widely, such as search versus video transcode |
> | Per GB stored or processed | Data pipelines and storage-heavy systems | Compute-bound work |
>
> Validate the choice: plot cost against the unit over time. If they barely correlate, it is the wrong denominator.
>
> Keep definitions stable. Changing what "active customer" means will move the metric without any engineering change.
>
> It is fine to have a business unit (per order) for leadership and technical units (per million requests, per GB ingested) for the teams who act on them.
>
> **Follow-up:** *What if usage is very uneven across customers?* — Segment by customer tier or workload type, or define a weighted unit.

## Deep

> [!question]- 25. Why can a blended unit-cost figure be actively misleading?
> Because an average hides variance. One segment can regress badly while another improves, and the blend still looks good.
>
> Example: a mature legacy product keeps getting cheaper per customer, while a new fast-growing product gets 18% more expensive per customer. The company-wide number improves. Leadership concludes all is well, and the problem grows with the fastest-growing product.
>
> There is also a mix effect in the other direction: the blended number can worsen only because customers shift toward a more expensive product, even though every segment is flat or better.
>
> So segment by product line, workload type, request class, tenant tier or region, wherever cost behaviour actually differs. Report the blend for context, and act on the segments.
>
> Do not over-segment: if allocation is weak, tiny segments produce noise.
>
> **Follow-up:** *How do you know which segmentation to use?* — Follow the architecture: separate the paths that have different cost drivers and different owners.

> [!question]- 26. How do you separate fixed and variable costs, and why does it matter?
> Fixed cost does not move with traffic in the relevant range; variable cost does.
>
> ```text
> total cost = fixed + (variable cost per unit x units)
> ```
>
> - **Fixed:** control planes, a baseline observability stack, minimum HA replicas, commitments already bought.
> - **Variable:** autoscaled compute, traffic-proportional data transfer, per-call third-party APIs.
>
> To estimate it, regress cost against units over time, or look at what you still pay at the traffic trough.
>
> It matters because it predicts how unit cost behaves. Fixed costs spread over more units, so unit cost should fall as you scale and rise when traffic drops. The marginal cost of one more customer is the variable part, which is what pricing and margin decisions need.
>
> "Fixed" is only fixed within a range. Capacity comes in steps: at some point you need another database shard or cluster.
>
> **Follow-up:** *Is a Savings Plan fixed or variable?* — Fixed for the term: you pay it whether or not you use it.

> [!question]- 27. Unit cost stays flat or rises as you scale. What does that tell you?
> Either the cost model is wrong, or there is an inefficiency that grows with scale.
>
> | Cause | Meaning |
> |---|---|
> | Fixed/variable assumption wrong | Much more of the cost is variable than you thought, so there is little to amortise |
> | Non-linear cost driver | Cost per unit of work increases with size |
>
> Non-linear drivers I would check:
>
> - Cross-service chattiness after decomposition: more services, more calls, more transfer and serialization.
> - N+1 query patterns that get worse with data size.
> - Queries scanning ever-growing tables without retention or partitioning.
> - Metric cardinality and log volume growing with pods times tenants.
> - Coordination overhead such as full-mesh communication or lock contention.
>
> Before blaming architecture, rule out billing effects: expired commitments, a price change, a new environment, or lower Spot coverage.
>
> **Follow-up:** *How do you localise it?* — Compare the growth rate of each cost component with the growth of units and drill into the ones growing faster.

> [!question]- 28. Can requests equal to limits eliminate CPU throttling?
> No. A CPU limit is enforced as a CFS quota per period, usually 100 ms, whether or not the request equals it. If the container tries to use more than its quota within a period, it is throttled until the next one.
>
> A multi-threaded process with a 500m limit gets 50 ms of CPU time per 100 ms across all threads. Eight busy threads can burn that in about 6 ms and then stall for the rest of the period. The one-minute average looks low while p99 latency suffers.
>
> What requests equal to limits does give: a reserved share that matches the ceiling, Guaranteed QoS and better eviction ordering.
>
> To actually avoid throttling:
>
> - Remove the CPU limit and keep an accurate request, which guarantees a proportional share under contention.
> - Or set the limit comfortably above the burst peak.
> - For strict cases, use Guaranteed QoS with integer CPUs and the static CPU manager for exclusive cores, and check how your version treats CFS quota there.
>
> Align runtime thread counts with the CPU available.
>
> **Follow-up:** *Which metric proves it?* — `container_cpu_cfs_throttled_periods_total` divided by `container_cpu_cfs_periods_total`.

> [!question]- 29. What is the overcommit ratio, and how aggressive should it be?
> It compares what pods are allowed to use (sum of limits) with what the node really has. It expresses the bet that not everyone peaks at once.
>
> The answer differs per resource:
>
> - **CPU is compressible.** Contention means slower processes. You can overcommit quite a lot, especially for uncorrelated workloads.
> - **Memory is not compressible.** Running out means OOM kills or eviction. Be conservative; request close to the realistic peak.
>
> Factors: how correlated the peaks are (replicas of one service peak together), how latency-sensitive the workloads are, and how fast new nodes arrive.
>
> Without limits there is no ratio to compute exactly, and one runaway pod can consume spare memory and hurt neighbours. LimitRange and ResourceQuota provide guardrails.
>
> Watch node pressure conditions, evictions, OOM kills and throttling, and adjust from evidence.
>
> **Follow-up:** *Best mix for a shared node?* — Combine latency-sensitive services with interruptible batch at lower priority, so batch is what gets squeezed.

> [!question]- 30. What are the risks of applying VPA recommendations blindly?
> The recommendation only describes the past, so it can be wrong for what comes next.
>
> - **Step changes.** A feature launch or campaign creates a new baseline that history does not contain yet. Use forward capacity planning or load tests then.
> - **Short window.** Rare peaks such as month-end or annual sales may be outside it.
> - **Memory.** An undersized value leads to OOM kills.
> - **Startup spikes.** JVM warm-up may need far more CPU than steady state.
> - **Restarts.** Automatic modes may evict pods, which hurts single replicas and stateful workloads.
> - **HPA conflict.** Do not let VPA and HPA both act on the same CPU or memory metric.
> - **Throttled history.** A CPU-limited container never shows the demand it was denied, so the recommendation may be too low.
> - **Feedback to limits.** By default VPA may scale limits proportionally with requests; check `controlledValues`.
>
> Apply in stages, with `minAllowed` and `maxAllowed`, starting with low-risk workloads.
>
> **Follow-up:** *Can VPA and HPA coexist?* — Yes, if HPA scales on a different signal such as requests per second or queue length.

> [!question]- 31. How does changing CPU requests affect HPA?
> HPA's CPU utilization is measured as a percentage of the **request**, so lowering requests raises utilization and triggers scale-out, even though real load did not change.
>
> ```text
> usage 200m, request 500m -> 40% (target 70%)
> usage 200m, request 250m -> 80% -> HPA adds replicas
>
> desired = ceil(current replicas x current / target)
> ```
>
> So a right-sizing change can be cancelled out: smaller pods, but more of them, with the same total requests or more.
>
> What to do:
>
> - Change requests and the HPA target together.
> - Recalculate so that the target in absolute millicores still makes sense.
> - Or scale on an application metric such as requests per second per pod, which is independent of requests.
> - Check `minReplicas`: a high floor with large requests is often the real waste.
>
> Watch replica count and total requested CPU after the rollout, not just per-pod figures.
>
> **Follow-up:** *Where is the real saving then?* — In total requested resources and, ultimately, node count.

> [!question]- 32. Where does Kubernetes waste hide besides oversized requests?
> In the gaps between nodes, pods and time.
>
> - **Unrequested node capacity:** poor bin-packing, wrong instance CPU-to-memory ratio, strict affinity or topology constraints.
> - **DaemonSet and system overhead:** many small nodes pay it many times.
> - **Too many small clusters:** each has a control plane and its own system stack.
> - **Idle replicas:** high `minReplicas` at night and in non-prod.
> - **Zombie workloads:** forgotten releases, completed jobs holding volumes, preview environments.
> - **Orphaned cloud objects:** PersistentVolumes with a `Retain` policy and leftover load balancers.
> - **Blocked scale-down:** PDBs that allow zero disruptions.
> - **Network:** cross-zone calls and NAT traffic, including image pulls.
> - **Old versions:** extended-support fees for outdated managed control planes.
>
> Measure three layers separately: usage versus requests (application teams), requests versus allocatable (platform team), and allocatable versus commitments (FinOps).
>
> **Follow-up:** *Which to fix first?* — Whatever is largest in money, usually over-requests and idle capacity.

> [!question]- 33. How do you size a Savings Plan or reservation commitment?
> Commit to the stable floor you are confident will exist for the whole term, after removing waste and right-sizing.
>
> The break-even point is simple. With a discount `d`, you pay `1 - d` of the on-demand price for every hour, so the commitment pays off only if it is used more than `1 - d` of the time. At 30% discount you need over 70% utilization.
>
> Process:
>
> - Look at hourly usage and take the baseline, not the average including peaks.
> - Subtract planned changes: migration to serverless, another instance family, ARM, decommissioning.
> - Leave room for Spot and on-demand.
> - Buy in tranches (laddering), so expirations are spread and you can correct course.
> - Prefer flexible plan types when the roadmap is uncertain.
>
> Then track **coverage** (how much eligible usage is discounted) and **utilization** (how much of the commitment is used). High utilization with low coverage means you can buy more.
>
> **Follow-up:** *Is 100% coverage the goal?* — No. It leaves no room for demand to fall or for architecture to change.

> [!question]- 34. What is the difference between unblended and amortized cost, and when does it matter?
> **Unblended** cost records charges as they are billed. **Amortized** cost spreads upfront and recurring commitment fees across the hours and resources that benefit from them.
>
> With an all-upfront RI, unblended shows a large spike on the purchase day and near zero cost for the covered instances afterwards. A team could look free only because it happened to receive the reservation discount.
>
> - For allocation, showback and unit economics, use amortized cost, and usually **net** amortized, which also reflects discounts.
> - For reconciling with the invoice and cash view, use unblended or the invoice data.
>
> Decide also who gets the commitment benefit. One option is to give teams an on-demand or average effective rate, and let a central budget own the commitment gain or loss. Otherwise a team's cost can change because of how discounts were applied, not because of anything it did.
>
> **Follow-up:** *Why do two dashboards disagree?* — Often different cost metrics, date boundaries, time zones, or inclusion of credits and tax.

> [!question]- 35. What would you automate in the Operate phase?
> Anything that currently depends on someone remembering.
>
> - **At creation:** required tags and default retention in IaC modules, policy checks in CI, admission policies in Kubernetes.
> - **Guardrails:** quotas, restricted expensive instance types, budgets with alerts.
> - **Cleanup:** expiry tags on temporary environments, scheduled shutdown, detection of unattached volumes and idle load balancers.
> - **Detection:** anomaly alerts routed to the owning team with the resource and the change that likely caused it.
> - **Shift left:** cost estimate on infrastructure merge requests.
> - **Cadence:** a regular review with top movers, unit cost, coverage and owned actions.
>
> Automate deletion carefully. Start with report, then notify, then stop, and delete last with a backup and a grace period. Stopping is reversible; deleting may not be.
>
> **Follow-up:** *How do you avoid being seen as a blocker?* — Give fast feedback, a documented exception path, and safe defaults rather than manual approvals.

> [!question]- 36. How do you detect cost anomalies and forecast spend?
> Detect on daily spend per owner and service, and forecast from business drivers, not only from the trend line.
>
> Detection:
>
> - Budgets with forecast thresholds catch slow overruns.
> - Anomaly detection (for example AWS Cost Anomaly Detection) catches sudden jumps.
> - Billing data lags by hours to a day, so for fast-moving risks also alert on technical signals: node count, GB transferred, log ingestion rate, GPU instances started.
>
> Forecasting:
>
> ```text
> forecast = fixed cost + forecast units x variable unit cost
>            + planned changes (launches, migrations, commitments expiring)
> ```
>
> Trend extrapolation misses step changes. Compare forecast with actual each month and explain the gap.
>
> An alert is only useful with an owner and a next action.
>
> **Follow-up:** *A leaked credential starts mining. Will budgets catch it?* — Eventually, but too slowly. Use quotas, restricted regions and security detection as the first line.

> [!question]- 37. How can NAT Gateway and egress costs be reduced?
> Find which traffic goes through the gateway, then give it a cheaper path.
>
> A NAT Gateway charges per hour and per GB processed, on top of any transfer charges. Common heavy users are object storage access, container image pulls, telemetry shipped to external services and package downloads.
>
> - Use flow logs to identify top sources and destinations.
> - Add gateway endpoints for S3 and DynamoDB, which have no hourly or processing charge.
> - Use interface endpoints for other services when volume justifies their hourly and per-GB fees.
> - Cache images and packages with a registry mirror.
> - Keep NAT per AZ so traffic does not cross zones to reach it; in small non-prod environments one shared gateway can be a deliberate saving.
> - For internet egress, use a CDN and compression.
>
> **Follow-up:** *Trade-off of a single NAT Gateway?* — Lower hourly cost, but an AZ failure cuts egress for all zones, plus cross-AZ charges.

> [!question]- 38. How do reliability and cost trade off, and how do you decide?
> Redundancy, headroom and retention all cost money, so tie them to explicit targets.
>
> - Multi-AZ adds replicas and transfer cost; multi-region adds much more.
> - N+1 or N+2 capacity is intentional idle capacity, not waste.
> - Higher utilization targets leave less room for spikes and failover.
> - Spot saves money and adds interruption risk.
> - Cutting telemetry can lengthen incidents.
>
> I decide using the SLO and the cost of downtime. If a service meets its SLO with a large margin and costs a lot, there is room to reduce. If the error budget is already exhausted, cost cuts that add risk wait.
>
> Tier the services: a payment path and an internal reporting job do not need the same redundancy.
>
> Write the decision down, so that later nobody "optimizes" away capacity that was there for failover.
>
> **Follow-up:** *Three AZs or two?* — Three can be cheaper for failover headroom: to survive the loss of one zone you provision 150% of peak need instead of 200%.

## Scenario

> [!question]- 39. The cloud bill jumped 30% last month and leadership wants cuts. What do you do?
> Find out what changed and whether it is a problem before cutting anything.
>
> 1. **Decompose:** compare both months by service, account, usage type and team. A few lines usually explain most of the delta.
> 2. **Remove calendar and billing effects:** number of days, an upfront purchase (check amortized cost), expired credits or commitments.
> 3. **Compare with business activity:** if users grew 50%, unit cost improved about 13%. Say so with numbers.
> 4. **Segment unit cost** to check that no product is hiding a regression.
> 5. **Match spikes to changes:** deploys, new environments, migrations, traffic.
> 6. **Act:**
>    - Unexplained or wasteful lines: fix now, with an owner.
>    - Healthy growth: explain it and forecast it.
>    - Inefficient growth: plan engineering work.
> 7. **Prevent:** anomaly alerts and a monthly review, so the next surprise is found in days.
>
> Avoid a blanket "everyone cut 20%". It punishes efficient teams and can damage reliability.
>
> **Follow-up:** *Leadership still wants quick savings?* — Offer reversible ones: idle resources, non-prod schedules, retention. State the risk of anything beyond that.

> [!question]- 40. Kubernetes compute cost grew 40% in a quarter while requests per second grew 12%. Walk me through it.
> The gap says efficiency dropped. I want to know where.
>
> 1. **Check the price side:** node types, Spot share, commitment expiry. If the price per vCPU-hour rose, it is not a sizing problem.
> 2. **Check the volume side:** node hours, total requests, total usage. If requests grew much faster than usage, sizing is stale.
> 3. **Attribute** with Kubecost or OpenCost by namespace and workload. Is it one offender or broad growth?
> 4. **Run VPA in Off mode** on the top 20 workloads for one or two business cycles, and compare with longer metric history.
> 5. **Find the reason.** A typical one: requests were sized for a few large pods, HPA was added later, and many pods now each reserve the old amount.
> 6. **Roll out gradually:** batch and non-critical first. Watch throttling, OOM kills, latency and HPA replica counts.
> 7. **Consolidate:** confirm the autoscaler actually removes nodes.
> 8. **Prevent:** quarterly review and a dashboard of requested versus used per team.
>
> A reduction of around 35% in requests is realistic in a badly stale fleet, but measure it instead of promising it.
>
> **Follow-up:** *Requests dropped but the bill did not. Why?* — Nodes were not removed: PDBs, anti-affinity, minimum node group size or do-not-disrupt annotations.

> [!question]- 41. Spend grew 45% year over year, revenue and customers grew 50%. Is that fine?
> At the top level yes, but I would not stop there.
>
> Cost per customer is 1.45 / 1.50 = 0.97 of last year, about 3% better. That is only a small gain for 50% growth, given that fixed costs should be amortised.
>
> 1. **Segment by product.** Suppose the legacy product got much cheaper per customer, while the new product got 18% more expensive.
> 2. **Investigate the new product.** Break its cost into compute, data transfer, database and third parties, per unit.
> 3. **Find the driver.** For example, a recent microservices split introduced many synchronous calls per request, an N+1 pattern across the network. Traces show the fan-out.
> 4. **Fix the cause:** batch calls, cache, merge chatty services, keep traffic in zone.
> 5. **Set a target** for that product's unit cost and track it.
>
> A company-wide cut would have pressured the healthy team and missed the actual regression.
>
> **Follow-up:** *Could higher unit cost for a new product be acceptable?* — Yes, early on, while fixed costs are spread over few customers. A rising trend as it grows is the warning sign.

> [!question]- 42. Data transfer charges have doubled. How do you investigate?
> First find which kind of transfer, because the fixes differ.
>
> 1. **Group billing data by usage type:** inter-AZ (`DataTransfer-Regional-Bytes` on AWS), inter-region, internet egress or NAT processing.
> 2. **Find the start date** and match it with deploys and infrastructure changes.
> 3. **Find the talkers:** VPC flow logs, joined to IPs and pods; mesh metrics for bytes per source and destination.
> 4. **Common findings:**
>    - A new service chatting across zones, or lost zone-aware routing.
>    - Kafka or database replication volume grew.
>    - S3 traffic going through NAT because an endpoint or route is missing.
>    - A new cross-region replication or backup copy.
>    - Debug logging shipped to an external vendor.
> 5. **Fix:** endpoint, locality routing, compression, batching, in-zone reads.
> 6. **Verify** in daily usage-type data after a day or two, then add an alert.
>
> Keep multi-AZ availability; reduce unnecessary bytes.
>
> **Follow-up:** *Flow logs show only IPs. Now what?* — Enrich them with ENI and pod inventory from that time window, because pod IPs are reused.

> [!question]- 43. You find many resources with no owner in a development account. How do you handle them?
> Identify, notify, stop, then delete, with a way back at each step.
>
> 1. **Inventory** and sort by monthly cost.
> 2. **Find owners:** audit logs such as CloudTrail for the creator (limited history unless archived), IaC state, naming, network connections.
> 3. **Check activity:** CPU, network, database connections, access times. Low CPU alone does not prove it is unused.
> 4. **Notify** with a deadline and mark them, for example `delete-after`.
> 5. **Stop or scale to zero** first and wait. Complaints reveal hidden owners.
> 6. **Snapshot, then delete** after the grace period. If IaC manages the resource, remove it through code.
> 7. **Prevent:** required `team` tag at creation, default expiry for temporary environments, separate sandbox accounts with budgets.
>
> Never bulk delete on a tag query alone. A shared or wrongly tagged resource can cause an outage or data loss.
>
> **Follow-up:** *Why did audits not solve this before?* — They find waste after it has been paid for. Expiry by default prevents it.

> [!question]- 44. A team disputes its chargeback invoice and says half of it is not theirs. What do you do?
> Treat it as a data quality bug until shown otherwise, and make the calculation traceable.
>
> 1. **Break the charge down** into direct resources, shared allocation and commitment effects.
> 2. **Verify direct items:** tags, creator, who actually uses them. Look for inherited or copy-pasted tags.
> 3. **Explain the shared split:** show the rule, the usage metric and their share. Check whether unallocated cost was dumped on them.
> 4. **Fix and restate** if wrong, and fix the root cause so it does not recur.
> 5. **Improve the process:** documented methodology, a preview period before charges are final, a dispute window.
>
> If disputes are frequent, go back to showback until attribution is trusted. Continuing to charge on bad data destroys cooperation, and it is hard to win back.
>
> **Follow-up:** *The rule was applied correctly but they think it is unfair?* — Review the policy with all affected teams and change it from a future period, not silently for one team.

> [!question]- 45. You have a three-year commitment, and a migration to serverless will remove much of the covered usage. What now?
> Quantify the gap first, then use whatever flexibility exists.
>
> 1. **List commitments:** type, scope, hourly amount, end date.
> 2. **Project eligible usage** after each migration step and compare with the commitment.
> 3. **Use flexibility:**
>    - Compute Savings Plans also cover Lambda and Fargate, at different discount rates.
>    - EC2 Instance Savings Plans do not, so keep that family busy with other workloads.
>    - Convertible RIs can be exchanged; Standard EC2 RIs may be sold on the marketplace.
>    - Commitments shared across an organisation can be used by other accounts.
> 4. **Re-sequence:** migrate uncommitted workloads first, or align steps with expiry dates.
> 5. **Include the stranded cost** in the migration business case. It is sunk, so the question is the total cost from now on.
> 6. **Prevent:** review the roadmap before purchases, buy in tranches.
>
> **Follow-up:** *Should the migration be delayed?* — Only if the total forward cost and benefit say so, not just to avoid seeing low utilization.

> [!question]- 46. After a right-sizing rollout, p99 latency rose but average CPU looks fine. How do you diagnose it?
> Suspect CPU throttling or contention, which averages hide.
>
> 1. **Correlate** the latency rise with the rollout time.
> 2. **Check throttling:**
>
> ```promql
> rate(container_cpu_cfs_throttled_periods_total[5m])
>   / rate(container_cpu_cfs_periods_total[5m])
> ```
>
> 3. A high ratio means the limit was lowered too far. Raise or remove the CPU limit.
> 4. **No throttling?** A lower request means a smaller CPU share under contention. Check node CPU saturation and pressure stall information; raise the request.
> 5. **Check memory:** OOM kills, restarts, more frequent GC from a smaller heap, less page cache.
> 6. **Check HPA:** replica churn changes latency because of cold starts.
> 7. **Roll back** first if users are affected, then diagnose.
> 8. **Prevent:** canary the sizing change and make latency and throttling part of the acceptance criteria.
>
> **Follow-up:** *Why did VPA not see this?* — It recommends from usage history, not from latency, and throttled demand never appears as usage.

> [!question]- 47. You want 70% of a service on Spot. How do you make that safe?
> Keep a floor you cannot lose, diversify the rest, and test losing it.
>
> 1. **Qualify the service:** stateless, fast startup, quick graceful shutdown, idempotent requests.
> 2. **Capacity split:** on-demand or committed floor that can carry critical load; Spot for the rest.
> 3. **Diversify** instance families, sizes and AZs; use a capacity-optimized allocation strategy.
> 4. **Handle interruption:** react to the notice, cordon, drain, deregister from the load balancer within 2 minutes on AWS.
> 5. **Spread pods** with topology constraints across zones and capacity types, plus PDBs for voluntary drains.
> 6. **Fallback:** on-demand when Spot is unavailable.
> 7. **Test** by injecting interruptions of a large share at once.
> 8. **Monitor** interruption rate, Pending pods, errors and the realised saving.
>
> The main risk is correlated reclaim: many nodes gone together while replacements are unavailable. Size the floor for that case.
>
> **Follow-up:** *Does it conflict with commitments?* — It can. Moving committed usage to Spot leaves the commitment unused, so plan both together.

> [!question]- 48. You are the first person asked to start FinOps in a company with no cost practice. What is your plan?
> Visibility first, safe quick wins to earn trust, then habits.
>
> 1. **First weeks:** access billing data, find the top services and accounts, assign owners, turn on budgets and anomaly alerts.
> 2. **Quick wins:** idle and orphaned resources, non-prod schedules, retention policies, missing storage endpoints.
> 3. **Allocation:** small tag schema, enforce at creation, define the shared-cost rule, publish showback.
> 4. **Optimize:** right-size, then buy conservative commitments, then tackle architecture items.
> 5. **Unit economics:** agree one or two business units with product and finance, segmented.
> 6. **Operate:** monthly review with owners, targets, automation, cost checks in design reviews.
>
> Report savings against a baseline, separating one-time from recurring and realised from estimated.
>
> The cultural part matters most: give teams data and ownership, and do not use it to blame them.
>
> **Follow-up:** *How do you show it works?* — Allocated spend percentage, unit cost trend, commitment coverage and utilization, and time to detect anomalies.
