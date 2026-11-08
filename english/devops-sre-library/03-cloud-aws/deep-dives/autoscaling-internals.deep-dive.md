# Deep Dive: Auto Scaling Internals

> **Scope:** EC2 Auto Scaling group (ASG) mechanics — the control loop, policy types, warm-up,
> health checks, termination, lifecycle hooks, instance refresh, warm pools and Spot.
> Baseline concepts are in `../aws.md` (Auto Scaling section). Kubernetes-level scaling (HPA,
> Cluster Autoscaler, Karpenter) is in
> `../../06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md`. Load balancer
> draining and health check timings are in `elb-alb-nlb-internals.deep-dive.md`.

---

## Table of Contents

- [Mental Model](#mental-model)
- [The Scaling Decision Loop](#the-scaling-decision-loop)
- [Scaling Policy Types](#scaling-policy-types)
- [Target Tracking Internals](#target-tracking-internals)
- [Step and Simple Scaling](#step-and-simple-scaling)
- [Predictive and Scheduled Scaling](#predictive-and-scheduled-scaling)
- [Cooldown and Instance Warm-up](#cooldown-and-instance-warm-up)
- [Health Checks and Replacement](#health-checks-and-replacement)
- [Termination Policies and Scale-in Protection](#termination-policies-and-scale-in-protection)
- [Lifecycle Hooks](#lifecycle-hooks)
- [Warm Pools](#warm-pools)
- [Instance Refresh and Rolling Replacement](#instance-refresh-and-rolling-replacement)
- [Spot and Mixed Instances](#spot-and-mixed-instances)
- [Worked Example: Sizing a Spike Response](#worked-example-sizing-a-spike-response)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Operational Reference](#operational-reference)
- [Interview and Review Questions](#interview-and-review-questions)

---

## Mental Model

An ASG is a **desired-state reconciler** for a count of EC2 instances. Policies only ever change
one number — `DesiredCapacity` — inside the `[MinSize, MaxSize]` band. Everything else (launch,
terminate, rebalance, replace) is the reconciler driving actual state toward that number.

```
   CloudWatch metrics ──► alarms / forecasts ──► scaling policies
                                                       │  compute new desired
                                                       ▼
   scheduled actions ───────────────────────► DesiredCapacity (clamped Min..Max)
   manual set-desired-capacity ─────────────►          │
                                                       ▼
                                          ASG reconciler (per AZ)
                         ┌──────────────┬──────────────┼──────────────┬─────────────┐
                         ▼              ▼              ▼              ▼             ▼
                      Launch       Terminate      AZRebalance   ReplaceUnhealthy  Lifecycle
                   (launch tmpl)  (term policy)  (spread AZs)  (health checks)    hooks
```

| Concept | What it is | Who changes it |
|---|---|---|
| `MinSize` / `MaxSize` | Hard bounds on desired | You (IaC) |
| `DesiredCapacity` | Target count | Policies, schedules, you |
| `InService` count | Instances passing health checks | Reconciler |
| Launch template version | What a new instance looks like | You; instance refresh rolls it out |
| Suspended processes | Reconciler sub-loops turned off | You, during incidents |

> **Key insight:** "auto scaling" is two separate systems — a **decision** system (policies
> computing desired) and an **actuation** system (the reconciler). Most production problems
> live in actuation: launches failing, health checks killing new instances, or termination
> picking the wrong instance — not in the policy math.

**Gotcha:** managing `DesiredCapacity` in Terraform while policies also change it causes every
`plan` to try to reset capacity. Add `lifecycle { ignore_changes = [desired_capacity] }` or omit
the attribute after creation.

---

## The Scaling Decision Loop

Target tracking — the most used policy type — is a damped feedback controller, not a threshold
trigger.

1. **Collect** — CloudWatch receives the metric (`ASGAverageCPUUtilization` etc.) at 1-minute
   granularity with detailed monitoring; 5-minute with basic monitoring.
2. **Alarm** — the policy owns two CloudWatch alarms: a high alarm (scale out) and a low alarm
   (scale in). Their evaluation windows are deliberately asymmetric.
3. **Compute** — on alarm, the service computes a new desired capacity roughly proportional to
   `current_metric / target`, so a larger deviation produces a larger step.
4. **Damp** — instances still in warm-up are excluded from the aggregated metric and partially
   counted toward capacity, so the controller does not double-count capacity in flight.
5. **Actuate** — the reconciler launches or terminates; lifecycle hooks and health checks gate
   when new capacity counts as `InService`.

```
t=0        t=1-3 min           t=3-4 min            t=4-8 min              t=8+ min
spike ──► metric breaches ──► alarm fires (3/3) ──► instances boot + ──► warm-up ends, metric
          high alarm          desired += N          app init + hooks       aggregated again
          │◄─────────────────── 4 to 10 minutes from demand to useful capacity ───────────────►│
```

> **Key insight:** end-to-end reaction time is metric lag + alarm evaluation + boot + app init +
> warm-up — typically **4–10 minutes**. Traffic spikes arrive in seconds. Auto scaling handles
> trends; queues, load shedding and headroom handle spikes.

**Gotcha:** a target of 50 % CPU is not "50 % wasted" — it is the headroom that absorbs the
4–10 minute reaction gap. Raising the target to 80 % to save money removes the buffer that
covers boot time.

---

## Scaling Policy Types

| Type | Trigger | Adjustment | Cooldown model | Best for |
|---|---|---|---|---|
| **Target tracking** | Policy-managed alarms | Proportional, computed by AWS | Instance warm-up | Default for most fleets |
| **Step scaling** | Your CloudWatch alarm | Your step table | Instance warm-up; responds to further breaches | Non-linear response, custom metrics |
| **Simple scaling** | Your CloudWatch alarm | One fixed adjustment | Cooldown blocks further activity | Legacy; avoid |
| **Predictive** | ML forecast | Pre-sets minimum capacity ahead of time | n/a | Strong daily/weekly cycles |
| **Scheduled action** | Cron / one-time | Sets Min/Max/Desired | n/a | Known events, business hours |

### Multiple policies on one ASG

- **Scale-out** — when several policies fire, the ASG applies the one producing the **largest**
  capacity.
- **Scale-in** — also the largest resulting capacity, so scale-in only happens when **all**
  scale-in-capable policies agree.
- **Combining** — target tracking on CPU plus target tracking on `ALBRequestCountPerTarget` is a
  common pair: whichever needs more capacity wins.

**Gotcha:** a step-scaling scale-in policy combined with a target-tracking policy can fight —
target tracking scales out, step scale-in pulls back. Keep scale-in in one policy, or set
`DisableScaleIn: true` on the secondary target-tracking policy.

---

## Target Tracking Internals

### Predefined metrics

| `PredefinedMetricType` | Meaning | Notes |
|---|---|---|
| `ASGAverageCPUUtilization` | Average CPU across the group | Most common; poor for I/O-bound apps |
| `ASGAverageNetworkIn` / `Out` | Bytes per instance | Network-bound proxies |
| `ALBRequestCountPerTarget` | Requests per target per minute | Needs `ResourceLabel`; best for web tiers |

```bash
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name rps-per-target \
  --policy-type TargetTrackingScaling \
  --target-tracking-configuration '{
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/web-alb/50dc6c495c0c9188/targetgroup/web-tg/943f017f100becff"
    },
    "TargetValue": 1000.0,
    "DisableScaleIn": false
  }'
```

`ResourceLabel` format is `app/<alb-name>/<alb-id>/targetgroup/<tg-name>/<tg-id>` — the tail of
the two ARNs, joined.

### The managed alarms

| Alarm | Typical evaluation (1-min metric) | Purpose |
|---|---|---|
| `TargetTracking-<asg>-AlarmHigh-<uuid>` | 3 datapoints of 3 minutes | Fast scale-out |
| `TargetTracking-<asg>-AlarmLow-<uuid>` | 15 datapoints of 15 minutes | Slow, conservative scale-in |

- **Do not edit them** — the policy owns them and overwrites manual edits.
- **Do not delete them** — the policy stops working silently.
- **Low alarm in `INSUFFICIENT_DATA`** when the group is at zero or the metric is missing — that
  is expected, not a fault.

### Proportional math

AWS does not publish the exact algorithm; the observed behaviour approximates:

```
new_desired ≈ ceil( current_in_service × current_metric / target )
```

| Current instances | CPU now | Target | Approximate new desired |
|---|---|---|---|
| 10 | 80 % | 50 % | ceil(10 × 80/50) = **16** |
| 10 | 55 % | 50 % | ceil(11.0) = **11** |
| 10 | 30 % | 50 % | 6 (after 15 min sustained) |
| 4 | 95 % | 60 % | ceil(6.33) = **7** |

> **Key insight:** target tracking assumes the metric scales **inversely and linearly** with
> instance count. CPU on a stateless web tier does; queue depth, latency, and "active
> connections" from a long-lived-connection service do not. For those, use a custom metric that
> is per-instance (e.g. backlog per instance) so doubling instances halves the metric.

### Custom metric with metric math (backlog per instance)

```json
{
  "CustomizedMetricSpecification": {
    "Metrics": [
      { "Id": "m1", "ReturnData": false,
        "MetricStat": { "Metric": { "Namespace": "AWS/SQS", "MetricName": "ApproximateNumberOfMessagesVisible",
          "Dimensions": [{ "Name": "QueueName", "Value": "jobs" }] }, "Stat": "Sum" } },
      { "Id": "m2", "ReturnData": false,
        "MetricStat": { "Metric": { "Namespace": "AWS/AutoScaling", "MetricName": "GroupInServiceInstances",
          "Dimensions": [{ "Name": "AutoScalingGroupName", "Value": "worker-asg" }] }, "Stat": "Average" } },
      { "Id": "e1", "Expression": "m1 / m2", "Label": "BacklogPerInstance", "ReturnData": true }
    ]
  },
  "TargetValue": 100
}
```

- **Target value** = acceptable latency / per-message processing time. 10 s per message and a 1,000 s
  tolerable backlog → target 100 messages per instance.
- **`GroupInServiceInstances`** requires group metrics collection enabled
  (`aws autoscaling enable-metrics-collection --granularity 1Minute`).

**Gotcha:** if `m2` can be zero (group scaled to 0), `m1 / m2` is undefined and the policy cannot
scale from zero. Keep `MinSize ≥ 1` for target-tracked workers, or drive scale-from-zero with a
separate step policy on raw queue depth.

---

## Step and Simple Scaling

### Step scaling mechanics

Step boundaries are **relative to the alarm threshold**, not absolute metric values.

```bash
# Alarm threshold: CPU > 60
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name step-scale-out \
  --policy-type StepScaling \
  --adjustment-type ChangeInCapacity \
  --metric-aggregation-type Average \
  --estimated-instance-warmup 180 \
  --step-adjustments \
    'MetricIntervalLowerBound=0,MetricIntervalUpperBound=10,ScalingAdjustment=1' \
    'MetricIntervalLowerBound=10,MetricIntervalUpperBound=25,ScalingAdjustment=3' \
    'MetricIntervalLowerBound=25,ScalingAdjustment=6'
```

| CPU value | Breach above 60 | Step matched | Adjustment |
|---|---|---|---|
| 65 % | 5 | `[0,10)` | +1 |
| 78 % | 18 | `[10,25)` | +3 |
| 92 % | 32 | `[25,∞)` | +6 |

### Adjustment types

| `AdjustmentType` | Example | Notes |
|---|---|---|
| `ChangeInCapacity` | +3 | Absolute delta |
| `ExactCapacity` | =12 | Sets desired directly |
| `PercentChangeInCapacity` | +20 % | Rounds; use `MinAdjustmentMagnitude` so small groups still move |

### Step vs simple during warm-up

- **Step scaling** keeps evaluating while instances warm up. If the breach grows into a higher
  step, it adds only the **difference** between the new step and capacity already in flight.
- **Simple scaling** waits for the cooldown to expire before reacting to anything else — a spike
  that worsens during cooldown is ignored for up to 300 s.

**Gotcha:** step scaling needs a **matching scale-in policy** with its own alarm; forget it and the
fleet only ever grows until `MaxSize`. Target tracking creates both directions for you.

---

## Predictive and Scheduled Scaling

### Predictive scaling

| Property | Value |
|---|---|
| History used | Up to 14 days; needs at least 24 hours to produce a forecast |
| Forecast horizon | Next 48 hours, in hourly buckets |
| Forecast refresh | Several times per day (documented as every 6 hours) |
| Modes | `ForecastOnly` (evaluate), `ForecastAndScale` (act) |
| Effect | Raises **minimum** capacity per hour; reactive policies still scale above it |
| `SchedulingBufferTime` | Seconds to launch ahead of the forecast hour (0–3600) |
| `MaxCapacityBreachBehavior` | `HonorMaxCapacity` or `IncreaseMaxCapacity` with `MaxCapacityBuffer` % |

```bash
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name predictive-cpu \
  --policy-type PredictiveScaling \
  --predictive-scaling-configuration '{
    "MetricSpecifications": [{
      "TargetValue": 50,
      "PredefinedMetricPairSpecification": { "PredefinedMetricType": "ASGCPUUtilization" }
    }],
    "Mode": "ForecastOnly",
    "SchedulingBufferTime": 600
  }'

aws autoscaling get-predictive-scaling-forecast \
  --auto-scaling-group-name web-asg --policy-name predictive-cpu \
  --start-time 2026-12-01T00:00:00Z --end-time 2026-12-02T00:00:00Z
```

- **Run `ForecastOnly` for a week first** — compare forecast vs actual load in the console graph
  before switching to `ForecastAndScale`.
- **Pair with target tracking** — predictive handles the known ramp, reactive handles deviation.

### Scheduled actions

```bash
aws autoscaling put-scheduled-update-group-action \
  --auto-scaling-group-name web-asg \
  --scheduled-action-name weekday-morning \
  --recurrence "0 8 * * 1-5" \
  --time-zone "Asia/Manila" \
  --min-size 10 --max-size 40
```

- **`--time-zone`** accepts IANA names; without it, recurrence is UTC. 08:00 Asia/Manila (UTC+8) is
  00:00 UTC.
- **Set Min, not Desired** — setting `DesiredCapacity` in a schedule is overwritten by the next
  policy evaluation; raising `MinSize` holds the floor.

**Gotcha:** predictive scaling learns from history, including incidents. A week with an outage
(capacity forced to zero, metric missing) or a one-off launch event skews the forecast for up
to 14 days. Switch to `ForecastOnly` after anomalous weeks.

---

## Cooldown and Instance Warm-up

| Setting | Scope | Applies to | Default |
|---|---|---|---|
| `DefaultCooldown` | ASG | Simple scaling only (and manual scaling with `--honor-cooldown`) | 300 s |
| `DefaultInstanceWarmup` | ASG (added 2022) | Target tracking, step, predictive, instance refresh | Not set |
| `EstimatedInstanceWarmup` | Policy | Target tracking / step, when ASG-level warm-up not set | Falls back to `DefaultCooldown` |
| `InstanceWarmup` | Instance refresh preference | Refresh only | Falls back to ASG warm-up, then grace period |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --default-instance-warmup 180
```

### What warm-up actually does

- **Metric exclusion** — a warming instance's metrics are not aggregated into
  `ASGAverageCPUUtilization` for scaling decisions.
- **Capacity accounting** — warming instances count toward the "already added" capacity so the
  next evaluation does not launch them again.
- **Not a health-check grace period** — warm-up does not protect an instance from being marked
  unhealthy; `HealthCheckGracePeriod` does that.

| Warm-up value | Effect | Failure mode |
|---|---|---|
| Too short (30 s for a 3-minute JVM boot) | Cold instances report low CPU → average drops | Scale-in of freshly launched instances; flapping |
| Matches readiness | Stable | — |
| Too long (900 s for a 60 s boot) | Over-scale-out: metric keeps excluding ready instances | Overshoot, cost |

> **Key insight:** set `DefaultInstanceWarmup` to the measured time from `InService` to
> "serving at steady-state CPU". Measure it: launch one instance and plot its CPU against
> request count. Setting it at the ASG level (since 2022) makes every policy and instance
> refresh consistent.

**Gotcha:** setting `DefaultInstanceWarmup` to `0` is not the same as unset — `0` means "instances
contribute immediately", which re-introduces the cold-instance flapping it exists to prevent.

---

## Health Checks and Replacement

| Health check type | Source | Catches | Misses |
|---|---|---|---|
| `EC2` (always on) | EC2 status checks, instance state | Hardware/hypervisor failure, stopped instance | Dead application |
| `ELB` | Target group health | Application not answering health path | Health path too shallow |
| `EBS` (added 2023) | EBS volume status | Impaired attached volumes | — |
| `VPC_LATTICE` | Lattice target health | Lattice-registered targets | — |
| Custom | `set-instance-health` from your agent | Anything you define | — |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --health-check-type ELB \
  --health-check-grace-period 240

aws autoscaling set-instance-health \
  --instance-id i-0abc123 --health-status Unhealthy --no-should-respect-grace-period
```

### Grace period vs warm-up vs ELB thresholds

| Timer | Default | Protects against |
|---|---|---|
| `HealthCheckGracePeriod` | 300 s in console, 0 via API/CLI if omitted | Killing an instance still booting |
| `DefaultInstanceWarmup` | unset | Metric distortion from booting instances |
| ALB unhealthy threshold × interval | 2 × 30 s | Flapping targets |
| Lifecycle hook heartbeat | 3600 s | Hook automation hanging |

- **ELB health check type + grace period too short** — instance launched, app takes 5 min, target
  unhealthy at minute 2, ASG terminates and relaunches → infinite replacement loop.
- **Replacement is terminate-then-launch** for unhealthy instances; capacity dips by one during
  replacement unless a warm pool or spare headroom exists.

**Gotcha:** with `HealthCheckType: ELB`, a shared downstream outage (database down, every health
check fails because the health endpoint checks the DB) marks **every** instance unhealthy and
the ASG replaces the entire fleet into the same outage. Keep load balancer health checks shallow
(process alive, can serve) and put dependency checks in a separate readiness signal.

---

## Termination Policies and Scale-in Protection

### Default termination order

```
Scale-in needed
   │
   ▼
1. Pick the AZ with the most instances (keep AZs balanced)
   │
   ▼
2. Within mixed-instances groups: align On-Demand / Spot split with allocation strategy
   │
   ▼
3. Prefer instances on the oldest launch template / launch configuration
   │
   ▼
4. Prefer instances closest to the next billing hour
   │
   ▼
5. Random
```

| Policy name | Picks |
|---|---|
| `Default` | Order above |
| `AllocationStrategy` | Rebalance toward the mixed-instances allocation strategy |
| `OldestLaunchTemplate` / `OldestLaunchConfiguration` | Outdated config first — useful mid-rollout |
| `OldestInstance` | Longest-running first — rotates long-lived instances |
| `NewestInstance` | Newest first — testing a new template on a few instances |
| `ClosestToNextInstanceHour` | Billing optimisation (rarely relevant with per-second billing) |
| Custom Lambda (ARN) | Your function returns instance IDs to terminate |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --termination-policies "OldestLaunchTemplate" "OldestInstance"

aws autoscaling set-instance-protection \
  --auto-scaling-group-name worker-asg \
  --instance-ids i-0abc123 --protected-from-scale-in
```

### Scale-in protection patterns

- **Long-running job workers** — the worker sets protection on itself when it picks up a job and
  removes it when done. Scale-in only removes idle workers.
- **`NewInstancesProtectedFromScaleIn`** — group-level default; combine with the worker clearing
  its own flag, otherwise the group never scales in.
- **Protection does not stop** health-check replacement, Spot interruption, or manual termination.

**Gotcha:** `AZRebalance` can terminate instances you did not expect — after an AZ outage recovers,
the ASG launches in the recovered AZ and terminates in the over-populated ones. It launches first,
so the group can temporarily exceed `MaxSize` by 10 % or one instance (whichever is greater).
Suspend `AZRebalance` for stateful groups that must not move.

---

## Lifecycle Hooks

Hooks pause an instance in a wait state so external automation can act before it enters service
or terminates.

```
            Launch                                          Scale-in / unhealthy / refresh
              │                                                        │
              ▼                                                        ▼
          Pending                                               Terminating
              │  hook: EC2_INSTANCE_LAUNCHING                          │  hook: EC2_INSTANCE_TERMINATING
              ▼                                                        ▼
        Pending:Wait ──heartbeat──► (your automation)        Terminating:Wait ──► drain, flush, deregister
              │  complete-lifecycle-action CONTINUE                    │  CONTINUE or ABANDON
              ▼                                                        ▼
        Pending:Proceed                                        Terminating:Proceed
              │                                                        │
              ▼                                                        ▼
          InService                                               Terminated
```

```bash
aws autoscaling put-lifecycle-hook \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING \
  --heartbeat-timeout 300 \
  --default-result CONTINUE

# From the instance or automation when drain finishes
aws autoscaling complete-lifecycle-action \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --instance-id i-0abc123 \
  --lifecycle-action-result CONTINUE

# Extend the wait while work continues
aws autoscaling record-lifecycle-action-heartbeat \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --instance-id i-0abc123
```

### Timing limits

| Parameter | Value |
|---|---|
| `HeartbeatTimeout` | 30–7200 s; default 3600 s |
| Max total wait | 48 hours or 100 × heartbeat timeout, whichever is smaller |
| Notification targets | EventBridge (no config), SNS, SQS |
| EventBridge `detail-type` | `EC2 Instance-launch Lifecycle Action`, `EC2 Instance-terminate Lifecycle Action` |

### Default result semantics

| Transition | `CONTINUE` | `ABANDON` |
|---|---|---|
| Launching | Proceed to `InService` | **Terminate** the instance (fail-safe for failed setup) |
| Terminating | Terminate after remaining hooks | Terminate, **skip remaining hooks** |

> **Key insight:** a termination hook is the ASG equivalent of Kubernetes `preStop` +
> `terminationGracePeriodSeconds`. Without it, scale-in sends instances straight to termination
> while the load balancer's deregistration delay is still running — in-flight requests are cut
> when the instance shuts down, not when the LB stops sending.

### Drain order on termination

1. ASG enters `Terminating:Wait` and, if attached to a target group, starts deregistration.
2. Target group stops new requests; existing ones continue for `deregistration_delay`.
3. Instance agent receives the EventBridge event, flushes buffers, finishes jobs.
4. Agent calls `complete-lifecycle-action CONTINUE`.
5. Instance terminates.

**Gotcha:** a launch hook whose automation crashes leaves instances in `Pending:Wait` for the full
heartbeat (default one hour) — the ASG counts them toward desired capacity, so the fleet looks
"scaled" while nothing serves. Use a short heartbeat (300–600 s) with `ABANDON` as the default
result for launch hooks.

---

## Warm Pools

A warm pool keeps pre-initialised instances outside the group, ready to move into service faster
than a cold launch.

```
             Warm pool (not InService, not counted in Desired)
   ┌──────────────────────────────────────────────────────────┐
   │  Warmed:Stopped    → pay EBS only, start ~30–60 s         │
   │  Warmed:Hibernated → pay EBS + RAM snapshot, resume fast  │
   │  Warmed:Running    → pay full instance, fastest           │
   └──────────────────────────────────────────────────────────┘
                 │ scale-out pulls from pool first
                 ▼
            ASG InService ──scale-in──► back to pool (ReuseOnScaleIn=true) or terminate
```

```bash
aws autoscaling put-warm-pool \
  --auto-scaling-group-name web-asg \
  --pool-state Stopped \
  --min-size 4 \
  --max-group-prepared-capacity 20 \
  --instance-reuse-policy '{"ReuseOnScaleIn": true}'
```

| Parameter | Meaning |
|---|---|
| `PoolState` | `Stopped`, `Running`, `Hibernated` |
| `MinSize` | Minimum instances kept in the pool |
| `MaxGroupPreparedCapacity` | Cap on `InService + warm`; default is the ASG `MaxSize` |
| `ReuseOnScaleIn` | Return scaled-in instances to the pool instead of terminating |

### Numeric example

| Path | Boot + init | Scale-out of 10 instances usable after |
|---|---|---|
| Cold launch, JVM app with 4-min init | ~5 min | ~5–6 min |
| Warm pool `Stopped` (init done once) | ~45 s start + ~30 s app resume | ~1.5 min |
| Warm pool `Running` | ~0 | Health-check time only |

- **Lifecycle hooks fire on pool entry** — the launch hook runs when the instance is first prepared
  for the pool; your bootstrap must detect "going to warm pool" vs "going to service"
  (check the target lifecycle state via IMDS `autoscaling/target-lifecycle-state`).
- **Mixed instances** groups are supported only if On-Demand only and without instance weighting; **Spot is not supported**.

**Gotcha:** instances in a `Stopped` pool still hold their EBS volumes and their **AMI baked at
prepare time**. After a launch template change, warm instances are stale until an instance
refresh or pool recycle replaces them — the first scale-out after a deploy can bring old code
into service.

---

## Instance Refresh and Rolling Replacement

Instance refresh replaces instances to match the current launch template, in batches bounded by
healthy-capacity percentages.

```bash
aws autoscaling start-instance-refresh \
  --auto-scaling-group-name web-asg \
  --strategy Rolling \
  --desired-configuration '{"LaunchTemplate": {"LaunchTemplateName": "web-lt", "Version": "$Latest"}}' \
  --preferences '{
    "MinHealthyPercentage": 90,
    "MaxHealthyPercentage": 120,
    "InstanceWarmup": 180,
    "SkipMatching": true,
    "CheckpointPercentages": [10, 50, 100],
    "CheckpointDelay": 600,
    "AutoRollback": true,
    "AlarmSpecification": { "Alarms": ["web-5xx-high"] },
    "ScaleInProtectedInstances": "Ignore",
    "StandbyInstances": "Ignore"
  }'

aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg
aws autoscaling cancel-instance-refresh   --auto-scaling-group-name web-asg
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg
```

| Preference | Default | Effect |
|---|---|---|
| `MinHealthyPercentage` | 90 | Floor of healthy capacity during refresh |
| `MaxHealthyPercentage` (2023) | 100 | Above 100 → launch-before-terminate; up to 200 |
| `InstanceWarmup` | ASG warm-up | Wait before counting a new instance healthy |
| `SkipMatching` | false | Skip instances already on the target config |
| `CheckpointPercentages` / `CheckpointDelay` | none | Pause for bake time at % milestones |
| `AutoRollback` (2023) | false | Roll back on failure or alarm |
| `AlarmSpecification` | none | CloudWatch alarms that fail the refresh |
| `ScaleInProtectedInstances` | `Wait` | `Refresh`, `Ignore`, or `Wait` |

### Batch math

| Desired | Min% | Max% | Terminate-first batch | Launch-first batch |
|---|---|---|---|---|
| 20 | 90 | 100 | 2 at a time (20 − 18) | — |
| 20 | 100 | 110 | — | 2 extra launched, then 2 terminated |
| 20 | 50 | 100 | 10 at a time | — |
| 3 | 90 | 100 | 1 (minimum batch is 1) | — capacity drops to 2 |

> **Key insight:** `MinHealthyPercentage=100, MaxHealthyPercentage=200` is the EC2 analogue of
> Kubernetes `maxUnavailable: 0, maxSurge: 100%` — zero capacity dip, double cost during rollout.
> `90/100` is cheaper but on a 3-instance group it removes a third of capacity per batch.

**Gotcha:** `$Latest` is resolved at refresh start. A second template version published mid-refresh
is not picked up, and a rollback returns to the configuration captured at start — not to whatever
Terraform last applied. Pin explicit version numbers in `desired-configuration`.

---

## Spot and Mixed Instances

### Interruption signals

| Signal | Lead time | Delivery |
|---|---|---|
| **Rebalance recommendation** | Variable, usually earlier than 2 min | IMDS `events/recommendations/rebalance`, EventBridge `EC2 Instance Rebalance Recommendation` |
| **Interruption notice** | 2 minutes | IMDS `spot/instance-action`, EventBridge `EC2 Spot Instance Interruption Warning` |

```bash
# IMDSv2 — token required
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
# {"action": "terminate", "time": "2026-11-30T02:14:00Z"}   or HTTP 404 when none pending
```

- **Capacity Rebalancing** (`CapacityRebalance: true`) — the ASG launches a replacement on the
  rebalance recommendation and terminates the at-risk instance once the new one is healthy.
- **Graceful shutdown** — on notice: deregister from target groups, checkpoint work, let the ASG or
  Kubernetes (AWS Node Termination Handler or Karpenter interruption queue) cordon and drain.

### Allocation strategies

| Strategy | Optimises | Use |
|---|---|---|
| `lowest-price` | Price only, across N cheapest pools | Avoid — highest interruption rate |
| `capacity-optimized` | Deepest capacity pools | Interruption-sensitive |
| `capacity-optimized-prioritized` | Capacity, honouring override order | Prefer specific types |
| `price-capacity-optimized` (2022) | Capacity first, then price | **Recommended default** |

```bash
aws autoscaling create-auto-scaling-group \
  --auto-scaling-group-name batch-asg \
  --min-size 2 --max-size 60 --desired-capacity 10 \
  --vpc-zone-identifier "subnet-aaa,subnet-bbb,subnet-ccc" \
  --capacity-rebalance \
  --mixed-instances-policy '{
    "LaunchTemplate": {
      "LaunchTemplateSpecification": {"LaunchTemplateName": "batch-lt", "Version": "7"},
      "Overrides": [
        {"InstanceType": "m6i.large"}, {"InstanceType": "m6a.large"},
        {"InstanceType": "m5.large"},  {"InstanceType": "m7i.large"},
        {"InstanceType": "m7a.large"}, {"InstanceType": "m5a.large"}
      ]
    },
    "InstancesDistribution": {
      "OnDemandBaseCapacity": 2,
      "OnDemandPercentageAboveBaseCapacity": 25,
      "SpotAllocationStrategy": "price-capacity-optimized"
    }
  }'
```

### Split math for the config above

| Desired | On-Demand base | Above base | On-Demand above base (25 %) | Spot |
|---|---|---|---|---|
| 2 | 2 | 0 | 0 | 0 |
| 10 | 2 | 8 | 2 | 6 |
| 42 | 2 | 40 | 10 | 30 |

- **Pool diversity** — 6 types × 3 AZs = 18 Spot pools. Interruptions are correlated within a pool,
  mostly independent across pools.
- **Attribute-based selection** — `InstanceRequirements` (`VCpuCount`, `MemoryMiB`,
  `InstanceGenerations`) instead of a type list; new generations are included automatically.
- **Weights** — `WeightedCapacity` per override makes desired capacity mean vCPUs or units, not
  instance count.

**Gotcha:** listing only one instance family in one size gives 3 pools; a regional capacity event
for that family interrupts most of the Spot fleet at once. Diversify across families and
generations, not just sizes of the same family.

---

## Worked Example: Sizing a Spike Response

**Setup:** web tier, `c6i.xlarge`, each instance handles 400 req/s at 60 % CPU. Baseline 2,000
req/s. A known marketing push at 20:00 Asia/Manila (12:00 UTC) ramps to 8,000 req/s over 2
minutes. Boot + app init is 4 minutes. Target tracking on CPU at 50 %.

**Step 1 — baseline capacity**

- Per-instance at 50 % CPU ≈ 400 × 50/60 ≈ 333 req/s.
- Baseline need: 2,000 / 333 = 6 instances (running 6).

**Step 2 — spike need**

- 8,000 / 333 = 24 instances. Short by 18.

**Step 3 — reactive-only timeline**

| Time from spike | Event |
|---|---|
| 0 | Load jumps; 6 instances at ~100 % CPU, latency and errors climb |
| ~3 min | High alarm reaches 3/3 datapoints; desired ≈ ceil(6 × 100/50) = 12 |
| ~7 min | First 6 new instances `InService` and warmed |
| ~7–10 min | Metric still above target → second step to ~24 |
| ~14 min | Capacity matches demand |

- About **14 minutes of degraded service** — reactive scaling alone fails this event.

**Step 4 — fix**

```bash
aws autoscaling put-scheduled-update-group-action \
  --auto-scaling-group-name web-asg \
  --scheduled-action-name push-2026-12-01 \
  --start-time 2026-12-01T11:40:00Z \
  --min-size 26
```

- 11:40 UTC = 19:40 Asia/Manila — 20 minutes ahead, covering 4-min boot plus warm-up margin.
- 26 = 24 needed + ~10 % margin.
- A second scheduled action at 22:00 Asia/Manila (14:00 UTC) lowers `MinSize` back; target tracking
  scales in gradually over its 15-minute low alarm windows.

> **Key insight:** reactive scaling for an event with a known start time is a design error — the
> start time is information, use a schedule. Keep target tracking for the unknown tail.

---

## Failure Modes and Debugging

### First command for any ASG problem

```bash
aws autoscaling describe-scaling-activities \
  --auto-scaling-group-name web-asg --max-items 20 \
  --query 'Activities[].[StartTime,StatusCode,Description,StatusMessage]' --output table
```

| `StatusMessage` / symptom | Cause | Fix |
|---|---|---|
| `InsufficientInstanceCapacity` | AZ out of that type | More instance types, more AZs |
| `VcpuLimitExceeded` | On-Demand vCPU quota | Service Quotas increase (`L-1216C47A` standard On-Demand) |
| `InvalidParameterValue ... subnet` / no free IPs | Subnet exhausted | Larger subnets, more subnets |
| `Client.InternalError: Client error on launch` | Often KMS key policy blocks encrypted EBS | Allow `autoscaling` service-linked role on the CMK |
| Launches then terminates in a loop | ELB health check fails before app ready | Raise `HealthCheckGracePeriod`; fix health path |
| Desired grows, `InService` does not | Launch hook stuck in `Pending:Wait` | Check hook automation; shorten heartbeat |
| Never scales in | Scale-in protection on, `DisableScaleIn`, or missing step scale-in policy | Inspect policies and protection flags |
| Scales in right after scale-out | Warm-up too short | Set `DefaultInstanceWarmup` to measured readiness |
| Policy not firing | Managed alarm deleted or `INSUFFICIENT_DATA` | `describe-alarms --alarm-name-prefix TargetTracking-` |
| Fleet replaced during dependency outage | Deep health check on ELB type | Shallow health checks; suspend `ReplaceUnhealthy` during incident |

### Incident levers

```bash
# Freeze the reconciler sub-loops that are making things worse
aws autoscaling suspend-processes --auto-scaling-group-name web-asg \
  --scaling-processes ReplaceUnhealthy AZRebalance

# Resume afterward — nothing resumes them automatically
aws autoscaling resume-processes --auto-scaling-group-name web-asg
```

| Process | Suspend when |
|---|---|
| `ReplaceUnhealthy` | Health checks failing for a shared-dependency reason |
| `AZRebalance` | Stateful instances must not move during AZ recovery |
| `AlarmNotification` | Policies thrashing; you are scaling manually |
| `Launch` / `Terminate` | Full freeze for forensics |
| `ScheduledActions` | Schedule conflicts with incident capacity |
| `InstanceRefresh` | Refresh started from a bad template |

**Gotcha:** suspended processes survive Terraform applies and are invisible in most dashboards. A
group left with `AlarmNotification` suspended after an incident silently stops scaling weeks later.
Add a Config rule or a periodic check on `SuspendedProcesses`.

---

## Operational Reference

### Defaults and limits worth memorising

| Item | Value |
|---|---|
| `DefaultCooldown` | 300 s |
| `HealthCheckGracePeriod` | 300 s (console) / 0 (API if omitted) |
| Lifecycle heartbeat | default 3600 s, max 7200 s |
| Lifecycle max total wait | 48 h or 100 × heartbeat |
| Target tracking high alarm | ~3 × 1-min datapoints |
| Target tracking low alarm | ~15 × 1-min datapoints |
| Predictive history / horizon | 14 days / 48 hours |
| Instance refresh `MinHealthyPercentage` default | 90 |
| `MaxInstanceLifetime` minimum | 86,400 s (1 day) |
| AZRebalance temporary overshoot | 10 % of max or 1 instance |
| Spot interruption notice | 2 minutes |
| Group metrics granularity | 1 minute, free |

### Group metrics to enable and alarm

| Metric | Alarm idea |
|---|---|
| `GroupDesiredCapacity` vs `GroupInServiceInstances` | Gap > 0 for 15 min → launches failing |
| `GroupPendingInstances` | Sustained > 0 → stuck hooks or slow boot |
| `GroupMaxSize` vs `GroupDesiredCapacity` | Desired = Max for 10 min → hitting ceiling |
| `WarmPoolWarmedCapacity` | Below pool `MinSize` → pool not refilling |

```bash
aws autoscaling enable-metrics-collection --auto-scaling-group-name web-asg --granularity 1Minute
```

### Related services using the same engine

| Service | Scaling API | Notes |
|---|---|---|
| ECS service desired count | Application Auto Scaling | Target tracking on CPU, memory, ALB requests |
| DynamoDB provisioned capacity | Application Auto Scaling | See `dynamodb-design-patterns.deep-dive.md` |
| Lambda provisioned concurrency | Application Auto Scaling | See `lambda-cold-starts-and-concurrency.deep-dive.md` |
| Aurora replicas | Application Auto Scaling | See `rds-aurora-internals.deep-dive.md` |
| EKS nodes | Cluster Autoscaler (drives ASG) or Karpenter (bypasses ASG) | See `ecs-vs-eks-vs-fargate.deep-dive.md` |

---

## Interview and Review Questions

1. **Why does target tracking scale out in ~3 minutes but take ~15 minutes to scale in?** —
   Asymmetric managed alarms; scale-in is conservative to avoid flapping and repeated boot cost.
2. **What is the difference between cooldown and instance warm-up?** — Cooldown blocks further
   simple-scaling activity; warm-up excludes booting instances from the metric and counts them as
   in-flight capacity for target tracking and step policies.
3. **A web fleet scales out and then immediately scales the new instances back in. Cause?** —
   Warm-up shorter than app readiness; cold instances pull the average down.
4. **Why is CPU a bad target-tracking metric for a queue worker?** — Workers can be I/O-bound at low
   CPU with a growing backlog; use backlog-per-instance, which scales inversely with count.
5. **The ASG replaced every instance during a database outage. Why, and how to prevent it?** —
   ELB health check type plus a health endpoint that checks the DB; keep health checks shallow,
   suspend `ReplaceUnhealthy` as an incident lever.
6. **How do you guarantee zero capacity loss during an AMI rollout?** — Instance refresh with
   `MinHealthyPercentage: 100` and `MaxHealthyPercentage` above 100 (launch-before-terminate).
7. **What does `ABANDON` mean on a terminating lifecycle hook?** — Terminate now and skip
   remaining hooks; it cannot cancel the termination.
8. **Why use `price-capacity-optimized` over `lowest-price` for Spot?** — It avoids shallow pools
   that interrupt more; `lowest-price` concentrates capacity in the cheapest, often scarcest pools.
9. **When would a warm pool hurt you?** — After a launch template change, warm instances still run
   the old AMI until recycled; also not compatible with Spot (mixed instances: On-Demand only, no weights).
10. **An event starts at a known time. Which policy?** — Scheduled action raising `MinSize` ahead
    by boot + warm-up time; target tracking handles the remainder.
11. **Terraform keeps resetting desired capacity. Fix?** — `ignore_changes = [desired_capacity]`;
    policies own that field.
12. **Two policies disagree. Which wins?** — The one giving the largest capacity, for both scale-out
    and scale-in.
