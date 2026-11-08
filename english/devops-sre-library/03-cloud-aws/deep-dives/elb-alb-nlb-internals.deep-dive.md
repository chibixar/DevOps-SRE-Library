# Deep Dive: ELB Internals — ALB, NLB, GWLB

> **Scope:** the AWS load balancer family's internal mechanics and operational failure modes.
> Algorithm theory — round robin vs least connections vs P2C, consistent hashing, active vs
> passive health checking, DSR — is in
> `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md` and is **not** repeated here.
> This file is about what ELB specifically does, what its defaults are, and the timeouts that
> cause production incidents.

---

## Table of Contents

- [The Family Compared](#the-family-compared)
- [How ELB Scales Internally](#how-elb-scales-internally)
- [Cross-Zone Load Balancing](#cross-zone-load-balancing)
- [Target Groups and Target Types](#target-groups-and-target-types)
- [Health Checks: Unhealthy vs Deregistered](#health-checks-unhealthy-vs-deregistered)
- [Deregistration Delay and Connection Draining](#deregistration-delay-and-connection-draining)
- [Sticky Sessions](#sticky-sessions)
- [Idle Timeout and the 502 Problem](#idle-timeout-and-the-502-problem)
- [ALB Routing Rules](#alb-routing-rules)
- [TLS, SNI and Certificate Management](#tls-sni-and-certificate-management)
- [Gateway Load Balancer](#gateway-load-balancer)
- [Worked Example: Intermittent 502s](#worked-example-intermittent-502s)
- [Operational Reference](#operational-reference)

---

## The Family Compared

| | **ALB** | **NLB** | **GWLB** | **CLB** (legacy) |
|---|---|---|---|---|
| OSI layer | **7** | **4** | **3** (gateway) | 4 / 7 |
| Protocols | HTTP, HTTPS, HTTP/2, gRPC, WebSocket | TCP, UDP, TLS, TCP_UDP | **GENEVE (port 6081)** | TCP, SSL, HTTP, HTTPS |
| Routing | Host, path, header, query, method, source IP | **5-tuple flow hash only** | 5-tuple flow hash to appliances | Basic |
| Target types | `instance`, `ip`, `lambda` | `instance`, `ip`, **`alb`** | `instance`, `ip` | instance |
| Static IP | **No** — DNS name only | **Yes** — one ENI per AZ, optional EIP | Via endpoints | No |
| Preserve client source IP | No — use `X-Forwarded-For` | **Yes** (default for instance/IP targets) | Yes (full packet encapsulated) | No |
| TLS termination | Yes | Yes (TLS listener) or passthrough | No | Yes |
| mTLS | **Yes** (native, since 2023) | Passthrough only | n/a | No |
| WAF integration | **Yes** | No | No | No |
| Cognito/OIDC auth | **Yes** | No | No | No |
| Latency added | ~ms (L7 parse + buffer) | **~100 µs** | ~µs | ms |
| Throughput | Millions of req/s, auto-scales | **Millions of flows/s**, handles spikes natively | Line rate | Lower |
| Cross-zone LB | **Always on, free** | **Off by default**, billed when on | Off by default | Off by default (free when on) |
| Connection multiplexing to targets | **Yes** — pooled keep-alive | No — 1:1 flow | n/a | No |
| Pricing unit | LCU | NLCU | GLCU | hourly + per-GB |
| Idle timeout | **60 s default**, 1–4000 s | **350 s default** (TCP listeners: 60–6000 s; TLS fixed) | n/a | 60 s |
| Slow start | Yes (30–900 s) | No | No | No |
| Use when | HTTP microservices, path routing, WAF, auth | Static IP, extreme throughput, non-HTTP, PrivateLink | Transparent firewall/IDS insertion | Never for new builds |

> **Key insight:** the ALB/NLB choice is usually framed as "L7 features vs L4 speed", but the operationally decisive differences are **source IP preservation**, **static IP**, and **connection multiplexing**.
>
> An ALB opens its own pooled connections to targets (so 10,000 client connections may become 200 backend connections); an NLB maps flows 1:1 (so 10,000 client connections are 10,000 backend connections). That single difference drives backend connection-pool sizing, ephemeral port exhaustion, and the keep-alive behaviour that causes the 502s in this file's worked example.

### The decision tree

```
Need to inspect/route on HTTP content, host, path, headers?
  YES -> ALB
  NO  -> Need a static IP, or non-HTTP (TCP/UDP), or sub-ms latency,
         or PrivateLink service exposure?
           YES -> NLB
           NO  -> Need transparent 3rd-party appliance insertion (firewall/IDS)?
                    YES -> GWLB
                    NO  -> ALB (default)
```

**Gotcha:** "NLB is faster so use NLB" is wrong more often than it is right. NLB's ~100 µs advantage is irrelevant to an application whose p50 is 80 ms, while losing `X-Forwarded-For` normalisation, WAF, path routing, HTTP/2-to-HTTP/1.1 translation, and per-request load balancing (NLB balances *flows*; a single long-lived HTTP/2 connection pins all its requests to one target).

Choose NLB for a *requirement* — static IP, UDP, PrivateLink, TLS passthrough — not for latency.

---

## How ELB Scales Internally

An ELB is not one device. It is a **fleet of load balancer nodes, one or more per enabled AZ**, fronted by a DNS name that resolves to their addresses.

```
                   my-alb-123456.eu-west-1.elb.amazonaws.com
                                  |
                       DNS A record, TTL 60 s
                                  |
           +----------------------+----------------------+
           |                      |                      |
      LB node(s)             LB node(s)             LB node(s)
       in AZ-a                in AZ-b                in AZ-c
      (1..N EC2-                                     
       backed, auto-
       scaled by AWS)
           |                      |                      |
           +----------------------+----------------------+
                                  |
                        target group members
```

### What scaling actually means

| Mechanism | Detail |
|---|---|
| **Vertical** | AWS replaces nodes with larger ones — invisible, no IP change |
| **Horizontal** | AWS adds nodes and **adds their IPs to the DNS record** |
| **Scaling trigger** | Sustained traffic growth, evaluated over minutes |
| **Scaling time** | Historically 4–7 minutes per step; faster now but **not instantaneous** |

### Why pre-warming used to matter — and what replaced it

Before roughly 2018, a sudden traffic spike (a product launch, a load test, a TV advert) arrived faster than ELB could add nodes, producing 503s and connection timeouts. The remedy was a support ticket asking AWS to "pre-warm" the load balancer to an expected capacity.

| | Then (CLB era) | Now (ALB/NLB) |
|---|---|---|
| Spike handling | Slow scaling, 503s | ALB scales much faster; **NLB handles spikes natively with no warm-up** |
| Pre-warming | Support ticket required | **No longer offered** for ALB/NLB |
| Still a concern? | — | For extreme, instantaneous spikes on ALB — ramp load tests rather than step them |

> **Key insight:** pre-warming is obsolete, but the **reason** it existed is not. ALB still scales reactively over minutes. A load test that jumps from 0 to 50,000 req/s in one second measures ALB's scaling behaviour, not your application's. Ramp over 5–10 minutes, or use NLB if instantaneous spike absorption is a genuine requirement.

### The client-side DNS caching problem

> **ELB scaling is expressed through DNS.** A client that resolves the ELB's name once and caches the result forever will keep using the **old, smaller set of nodes** after AWS scales out — and will send traffic to a **removed node's IP** after AWS scales in.

| Client behaviour | Consequence |
|---|---|
| Respects the 60 s TTL | Correct — picks up new nodes within a minute |
| **JVM with `networkaddress.cache.ttl=-1`** (the historical default with a security manager) | Caches **forever**; traffic concentrates on stale nodes and eventually hits removed IPs |
| Connection pool with no max connection age | Holds connections to old nodes indefinitely |
| Resolver returning only one A record and the client using only the first | Uses one node; no spread |

```java
// The fix, set before any network call
java.security.Security.setProperty("networkaddress.cache.ttl", "30");
java.security.Security.setProperty("networkaddress.cache.negative.ttl", "0");
```

```
# Confirm how many nodes the ALB currently has
dig +short my-alb-123456.eu-west-1.elb.amazonaws.com
10.0.1.42
10.0.2.57
10.0.3.19     <- three nodes, one per AZ, today

# Tomorrow under load:
dig +short my-alb-123456.eu-west-1.elb.amazonaws.com
10.0.1.42
10.0.1.98     <- AZ-a scaled to 2 nodes
10.0.2.57
10.0.2.103
10.0.3.19
10.0.3.77
```

**Gotcha:** never hardcode an ELB's IP addresses, and never put them in a firewall rule. They change without notice. For an allow-list requirement, use an **NLB with Elastic IPs** (the only ELB with genuinely static addresses), or allow-list the AWS-published prefix list for the region. Teams discover this when an ELB scales in at 3 a.m. and their partner's firewall is pointed at an IP that no longer exists.

### LCU pricing — what actually drives the bill

An ALB bills on the **maximum of four dimensions**, per hour:

| Dimension | 1 LCU = |
|---|---|
| New connections | 25/second |
| Active connections | **3,000/minute** |
| Processed bytes | 1 GB/hour (EC2 targets) |
| Rule evaluations | 1,000/second |

NLB (NLCU):

| Dimension | 1 NLCU = |
|---|---|
| New connections (TCP) | 800/second |
| Active connections (TCP) | 100,000/minute |
| Processed bytes | 1 GB/hour |

**Gotcha:** the **rule evaluations** dimension catches people. An ALB with 80 listener rules evaluates up to 80 rules per request (rules are evaluated in priority order until a match). At 2,000 req/s with an average of 40 rules evaluated, that is 80,000 rule-evaluations/second = **80 LCU** from that dimension alone, likely dominating the bill. Order rules by traffic volume — put the highest-traffic path first — and consolidate where possible.

---

## Cross-Zone Load Balancing

| | **ALB** | **NLB** | **GWLB** |
|---|---|---|---|
| Default | **Enabled, cannot be disabled at the LB level** | **Disabled** | Disabled |
| Configurable | Per target group (since 2022) | Per LB and per target group | Per target group |
| Cross-AZ data transfer charge | **None** — AWS absorbs it for ALB | **Charged** ($0.01/GB each direction) when enabled | Charged |

### The distribution problem it solves

```
WITHOUT cross-zone (NLB default):

  AZ-a node  --> only AZ-a targets:  [t1]            each gets 50% of AZ-a traffic... no, 100%/1
  AZ-b node  --> only AZ-b targets:  [t2, t3, t4]    each gets 1/3 of AZ-b traffic

  DNS round-robin sends ~50% of client traffic to each AZ node.

  t1 receives 50%           <-- 4x the load of its peers
  t2, t3, t4 receive ~16.7% each
```

```
WITH cross-zone:

  Every node --> all targets: [t1, t2, t3, t4]
  Each target receives 25%
```

> **Key insight:** without cross-zone load balancing, **traffic is split evenly across AZs, not across targets**. An uneven target count per AZ therefore produces proportionally uneven target load. This is the single most common cause of "one instance is at 90% CPU and the others are at 20%" on an NLB, and it is invisible unless you look at per-AZ target counts.

### The NLB trade-off

| Enable cross-zone on NLB when | Leave it off when |
|---|---|
| Target counts per AZ are uneven or autoscale independently | Each AZ has an identical, stable target count |
| Target count per AZ is small (1–3) — a single failure skews badly | Cross-AZ data transfer cost is material (high-throughput workloads) |
| You need resilience to an entire AZ's targets failing | You want strict AZ isolation for blast radius |

```bash
# NLB: cross-zone at the load balancer level
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $NLB \
  --attributes Key=load_balancing.cross_zone.enabled,Value=true

# Or per target group (allows mixed behaviour)
aws elbv2 modify-target-group-attributes --target-group-arn $TG \
  --attributes Key=load_balancing.cross_zone.enabled,Value=true
```

**Gotcha:** enabling cross-zone on a high-throughput NLB can add a surprising line to the bill: at 100 TB/month, roughly ⅔ of traffic crosses an AZ boundary, and at $0.01/GB **in each direction** that is approximately **$1,340/month** in data transfer that did not exist before. ALB does not have this problem because AWS does not charge for ALB cross-zone traffic — a genuine and frequently overlooked cost difference between the two.

---

## Target Groups and Target Types

| Target type | Registers | Source IP seen by the target | Notes |
|---|---|---|---|
| `instance` | EC2 instance ID | ALB: LB node IP; **NLB: the real client IP** | Target must be in the LB's VPC |
| `ip` | Any IP in the VPC, a peered VPC, or **on-prem via DX/VPN** | ALB: LB node IP; **NLB: LB node IP unless `preserve_client_ip` is on** | The only way to target on-prem or containers with awsvpc networking |
| `lambda` | Lambda function ARN | n/a | **ALB only**; the LB synthesises an event |
| `alb` | An ALB ARN | n/a | **NLB only** — how you get a static IP in front of an ALB |

### Protocol versions (ALB)

```bash
aws elbv2 create-target-group --name api-tg --protocol HTTP --port 8080 \
  --vpc-id vpc-0abc --target-type ip --protocol-version HTTP2
```

| `--protocol-version` | Use |
|---|---|
| `HTTP1` | Default |
| `HTTP2` | Backend speaks HTTP/2 (ALB still accepts HTTP/1.1 from clients) |
| `GRPC` | gRPC backends; health checks use the gRPC health protocol, success codes are gRPC status codes |

**Gotcha:** an ALB with `GRPC` protocol version requires health check success codes expressed as **gRPC status codes** (`0` = OK), not HTTP codes. Leaving `--matcher HttpCode=200` on a gRPC target group makes every target permanently unhealthy, and the error surface — "Health checks failed with these codes: [12]" — means `UNIMPLEMENTED`, i.e. the backend does not implement the gRPC health service at all.

---

## Health Checks: Unhealthy vs Deregistered

### Parameters and defaults

| Parameter | ALB default | NLB default | Range |
|---|---|---|---|
| `HealthCheckProtocol` | HTTP | TCP | HTTP/HTTPS/TCP/gRPC |
| `HealthCheckPath` | `/` | n/a | — |
| `HealthCheckIntervalSeconds` | **30** | **30** | 5–300 |
| `HealthCheckTimeoutSeconds` | **5** | 6 (HTTP) / 10 (TCP) | 2–120 |
| `HealthyThresholdCount` | **5** | 3 | 2–10 |
| `UnhealthyThresholdCount` | **2** | 3 | 2–10 |
| `Matcher` | `200` | — | `200-299`, `200,202`, gRPC `0` |

**Detection time = `Interval × UnhealthyThreshold`.** ALB default: 30 × 2 = **60 seconds** before a dead target stops receiving traffic.

```bash
aws elbv2 modify-target-group --target-group-arn $TG \
  --health-check-interval-seconds 10 \
  --health-check-timeout-seconds 5 \
  --healthy-threshold-count 2 \
  --unhealthy-threshold-count 2 \
  --matcher HttpCode=200
# detection: 10 x 2 = 20 s
```

### The distinction that matters

| | **Unhealthy** | **Deregistered / draining** |
|---|---|---|
| Trigger | Health check failures | `deregister-targets`, ASG termination, ECS task stop |
| New requests | **Stopped** | **Stopped** |
| In-flight requests | **No draining guarantee** — the docs do not promise they complete | **Allowed to complete** for `deregistration_delay` |
| Target returns to service | Automatically, after `HealthyThreshold` successes | Only by re-registering |
| `TargetHealth.State` | `unhealthy` | `draining` |
| Client impact | **Errors likely** (502/504 if the app is hung or gone) | **None**, if the delay exceeds request duration |

> **Key insight:** these two paths have completely different client impact, and the difference is entirely about **in-flight requests**. A graceful deploy must go through *deregistration*, never through letting health checks fail.
>
> An application that implements graceful shutdown by immediately returning 503 from `/health` and then exiting has chosen the violent path: the ALB takes up to 60 seconds to notice, during which it keeps routing new requests to a process that is refusing them, and the process exit then cuts whatever was in flight.

### Correct graceful shutdown sequence

```
1. Orchestrator sends SIGTERM / ALB deregistration begins
2. App starts failing /health (so nothing new is routed if dereg is slow)
3. App KEEPS SERVING in-flight and newly-arrived requests
4. ALB stops sending new requests (deregistration takes effect)
5. App drains: waits for in-flight requests to complete
6. App exits
   -- all within deregistration_delay --
```

```yaml
# ECS task definition — the three numbers that must agree
stopTimeout: 120                       # SIGTERM -> SIGKILL grace
healthCheckGracePeriodSeconds: 60      # ignore ELB health checks after task start
# and on the target group:
# deregistration_delay.timeout_seconds = 120
```

### `TargetHealth` reason codes

| Reason | Meaning |
|---|---|
| `Target.ResponseCodeMismatch` | Responded, but not with a matcher code |
| `Target.Timeout` | No response within `HealthCheckTimeoutSeconds` |
| `Target.FailedHealthChecks` | Generic failure |
| `Target.NotRegistered` | Not in the target group |
| `Target.NotInUse` | Registered but in an AZ the LB does not have enabled |
| `Target.InvalidState` | Instance stopped/terminated |
| `Elb.InternalError` | ELB-side problem |
| `Target.DeregistrationInProgress` | Draining |

**Gotcha:** `Target.NotInUse` is the silent one. An instance registered in `eu-west-1c` when the load balancer only has subnets in `1a` and `1b` reports as a target, appears in the console, and **receives zero traffic forever**. The ASG considers it healthy, the target group lists it, and nothing alarms. Audit with `describe-target-health` and compare the AZ set against the LB's enabled subnets.

---

## Deregistration Delay and Connection Draining

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=deregistration_delay.timeout_seconds,Value=120 \
  Key=deregistration_delay.connection_termination.enabled,Value=false
```

| Attribute | Default | Range |
|---|---|---|
| `deregistration_delay.timeout_seconds` | **300 s** | 0–3600 |
| `deregistration_delay.connection_termination.enabled` (NLB) | `false` | — |
| `target_group_health.dns_failover.minimum_healthy_targets.count` | `off` | — |
| `slow_start.duration_seconds` (ALB) | `0` (off) | 30–900 |

### Choosing the value

| Workload | Delay |
|---|---|
| Short HTTP APIs (p99 < 1 s) | **30 s** |
| Typical web app | 60–120 s |
| Long-polling / SSE | ≥ max poll duration |
| WebSocket | Can be hours — usually better to handle reconnection in the client |
| File upload / report generation | ≥ p99.9 request duration |

**Slow start** ramps traffic to a newly healthy target linearly over the configured window instead of hitting it with its full share immediately — the fix for JIT warm-up, cold caches and lazy connection pools.

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $TG \
  --attributes Key=slow_start.duration_seconds,Value=120
```

**Gotcha:** the **default deregistration delay is 300 seconds**, and almost nobody changes it. Every rolling deploy therefore waits 5 minutes per batch for targets that finished draining in 2 seconds. A 10-batch rolling deploy spends **50 minutes** waiting on a timer. Set it to a value derived from your actual p99.9 request duration — this single attribute is usually the largest and easiest win in deploy duration.

---

## Sticky Sessions

```bash
# ALB — load-balancer-generated cookie
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=lb_cookie \
  Key=stickiness.lb_cookie.duration_seconds,Value=3600

# ALB — application-controlled cookie
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=app_cookie \
  Key=stickiness.app_cookie.cookie_name,Value=JSESSIONID

# NLB
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=source_ip
```

| Type | LB | Mechanism | Duration |
|---|---|---|---|
| `lb_cookie` | ALB | ALB sets `AWSALB` / `AWSALBCORS` | 1 s – 7 days |
| `app_cookie` | ALB | ALB keys off **your** cookie, wraps it in `AWSALBAPP` | 1 s – 7 days |
| `source_ip` | NLB | 5-tuple → consistent target | Flow lifetime |

### Why stickiness is usually the wrong fix

| Problem | Consequence |
|---|---|
| Uneven load | Long-lived sessions concentrate on whichever target was chosen first |
| Deploys are destructive | Every target replacement drops its sessions |
| Scale-out is ineffective | New targets receive only *new* sessions, not existing load |
| NAT'd clients | `source_ip` stickiness pins an entire corporate office to one target |
| Masks statelessness debt | The real fix is externalising session state |

> **Key insight:** sticky sessions are a workaround for server-side session state. The correct fix is to move state to ElastiCache/DynamoDB and make targets interchangeable.
>
> Stickiness is legitimate for genuinely local state — an in-memory WebSocket connection, a long-running upload — and illegitimate as a substitute for stateless design. The consistent-hashing and session-affinity theory is in `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md`.

**Gotcha:** `app_cookie` stickiness does **not** route based on your cookie's value in the way most people assume. The ALB adds its **own** `AWSALBAPP` cookie alongside yours and uses that for affinity; your named cookie only tells the ALB *when* to establish affinity. If your application rotates `JSESSIONID` on every response, the ALB re-establishes affinity constantly and stickiness quietly does nothing.

---

## Idle Timeout and the 502 Problem

### The idle timeout

```bash
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB \
  --attributes Key=idle_timeout.timeout_seconds,Value=60
```

| | ALB | NLB | CLB |
|---|---|---|---|
| Default | **60 s** | **350 s** | 60 s |
| Range | 1–4000 s | 60–6000 s (configurable since 2023) | 1–4000 s |
| Applies to | **Both** front-end (client↔ALB) and back-end (ALB↔target) connections | TCP flow idle | Both |

### The mechanism of the 502

The ALB maintains a **pool of keep-alive connections to each target**. When the target's HTTP server decides a connection has been idle too long, it closes it. If the ALB selects that connection for a request at the same moment, the request is sent into a socket the target is closing.

```
  ALB keep-alive pool to target t1
  |
  t=0     connection C established, request served, C returned to pool, idle
  |
  t=5.000 target's keep-alive timeout (5 s) fires
  |       target sends FIN on C
  |
  t=5.001 ALB picks C from the pool for a NEW request   <-- RACE
  |       ALB writes the request bytes to C
  |
  t=5.002 FIN arrives / target responds RST
  |
  t=5.003 ALB has a request it cannot complete and cannot safely retry
  |       -> 502 Bad Gateway
  |       -> access log: target_status_code "-", elb_status_code 502
  |       -> metric: TargetConnectionErrorCount +1
```

> **Key insight:** **the backend's keep-alive timeout must be strictly greater than the ALB's idle timeout.** If the ALB is willing to hold a connection for 60 seconds and the backend closes it at 5 seconds, the ALB will repeatedly try to reuse connections the backend has already abandoned. The direction of the inequality is the entire fix, and getting it backwards is the single most common cause of low-rate, unexplainable 502s on AWS.

### The rule, with margin

```
backend_keepalive_timeout  >  alb_idle_timeout + margin

Recommended:  backend >= alb_idle + 15 s     (covers clock skew and in-flight FIN)
Typical:      alb_idle = 60 s  ->  backend keep-alive = 75 s or more
```

### Default keep-alive timeouts by runtime

| Runtime / server | Default keep-alive | Safe for ALB default (60 s)? |
|---|---|---|
| **Node.js `http.Server`** | **5 s** (Node ≥ 8), `headersTimeout` 60 s | **NO** |
| **Go `net/http`** | No idle timeout by default (`IdleTimeout: 0` → falls back to `ReadTimeout`) | Depends — often yes, set it explicitly |
| **nginx** `keepalive_timeout` | 75 s | **Yes** |
| **Apache** `KeepAliveTimeout` | 5 s | **NO** |
| **Tomcat** `connectionTimeout` | 60 s / `keepAliveTimeout` inherits it | **Borderline** — equal is not greater |
| **Gunicorn** `--keep-alive` | **2 s** | **NO** |
| **Puma** `persistent_timeout` | 20 s | **NO** |
| **Spring Boot (embedded Tomcat)** | 60 s | **Borderline** |
| **Kestrel (.NET)** | 130 s | Yes |
| **Envoy** | 1 hour | Yes |

**Node.js, Gunicorn, Puma and Apache are all unsafe at their defaults** behind an ALB with its default 60-second idle timeout. That is a very large fraction of real deployments.

```javascript
// Node.js / Express
const server = app.listen(8080);
server.keepAliveTimeout = 75_000;   // MUST exceed the ALB idle timeout
server.headersTimeout   = 80_000;   // MUST exceed keepAliveTimeout, or Node resets early
```

```python
# Gunicorn
# gunicorn --keep-alive 75 --timeout 120 app:app
keepalive = 75
timeout = 120
```

```go
srv := &http.Server{
    Addr:              ":8080",
    ReadHeaderTimeout: 10 * time.Second,
    ReadTimeout:       30 * time.Second,
    WriteTimeout:      60 * time.Second,
    IdleTimeout:       75 * time.Second,  // > ALB idle timeout
}
```

```nginx
# nginx — default 75s is already correct; do not lower it below the ALB idle timeout
keepalive_timeout 75s;
keepalive_requests 10000;
```

### ALB 5xx taxonomy

| Code | `TargetResponseTime` | Meaning |
|---|---|---|
| **502** | — | Target closed the connection, sent a malformed response, or the connection was reset. **Usually the keep-alive race.** |
| **503** | — | **No healthy targets** in the target group |
| **504** | = idle timeout | Target did not respond within the idle timeout |
| **500** | — | ALB-internal error (rare), or auth/Lambda configuration failure |
| **460** | — | **Client** closed the connection before the ALB could respond |
| **463** | — | Malformed `X-Forwarded-For` (more than 30 IPs) |
| **464** | — | Incompatible protocol versions between listener and target group |

| Metric | Meaning |
|---|---|
| `HTTPCode_ELB_5XX_Count` | The ALB generated the 5xx |
| `HTTPCode_Target_5XX_Count` | The **target** returned the 5xx |
| `TargetConnectionErrorCount` | **The ALB could not establish/use a connection to the target** |
| `UnHealthyHostCount` | Targets failing health checks |
| `RejectedConnectionCount` | ALB hit its connection limit |

> **Key insight:** `HTTPCode_ELB_5XX_Count` rising while `HTTPCode_Target_5XX_Count` stays flat means **the application never saw the request**. That single comparison instantly separates "my app is broken" from "the path to my app is broken", and it is the first thing to check on any ALB 5xx report.

**Gotcha:** ALB's idle timeout applies to both sides of the proxy, but the **504** it produces is attributed to the target while the **502** is attributed to the connection. A long-running request (a report, a large upload) that exceeds the idle timeout produces a 504 even though the backend is working perfectly and will eventually finish — and then produces an orphaned, completed operation the client never learned about.

For genuinely long operations, use an async pattern (202 + polling) rather than raising `idle_timeout` to 900 seconds, which only moves the cliff.

---

## ALB Routing Rules

Rules are evaluated in **priority order** (1 = first). The first match wins; the default action applies if nothing matches.

```bash
aws elbv2 create-rule --listener-arn $LISTENER --priority 10 \
  --conditions '[
    {"Field":"host-header","HostHeaderConfig":{"Values":["api.example.com"]}},
    {"Field":"path-pattern","PathPatternConfig":{"Values":["/v2/*"]}},
    {"Field":"http-header","HttpHeaderConfig":{"HttpHeaderName":"X-Canary","Values":["true"]}}
  ]' \
  --actions '[{"Type":"forward","TargetGroupArn":"'$TG_V2'"}]'
```

| Condition field | Matches on |
|---|---|
| `host-header` | `Host` header, wildcards supported |
| `path-pattern` | URL path, `*` and `?` wildcards |
| `http-header` | Any header, including custom |
| `http-request-method` | `GET`, `POST`, … |
| `query-string` | Key/value pairs |
| `source-ip` | Client CIDR (the **real** source IP, not `X-Forwarded-For`) |

| Action type | Effect |
|---|---|
| `forward` | To one or more target groups with **weights** — this is how weighted canary deploys work |
| `redirect` | HTTP 301/302 with host/path/query/protocol rewriting — **no backend involved** |
| `fixed-response` | Static status + body — maintenance pages, blocking |
| `authenticate-cognito` | Cognito user pool |
| `authenticate-oidc` | Any OIDC IdP |

### Weighted forward — canary without a service mesh

```json
{
  "Type": "forward",
  "ForwardConfig": {
    "TargetGroups": [
      { "TargetGroupArn": "arn:...:targetgroup/app-stable/aaa", "Weight": 95 },
      { "TargetGroupArn": "arn:...:targetgroup/app-canary/bbb", "Weight": 5 }
    ],
    "TargetGroupStickinessConfig": { "Enabled": true, "DurationSeconds": 3600 }
  }
}
```

### HTTP→HTTPS redirect without a backend

```json
{
  "Type": "redirect",
  "RedirectConfig": {
    "Protocol": "HTTPS", "Port": "443",
    "Host": "#{host}", "Path": "/#{path}", "Query": "#{query}",
    "StatusCode": "HTTP_301"
  }
}
```

| Limit | Value |
|---|---|
| Rules per ALB | **100** (soft, raisable) |
| Conditions per rule | 5 |
| Values per condition | 5 |
| Wildcards per value | 5 |
| Certificates per ALB | 25 (+1 default) |
| Target groups per ALB | 100 |
| Targets per target group | 1,000 |
| Target groups per action | 5 |

**Gotcha:** `source-ip` conditions match the **actual TCP source IP**, which behind CloudFront is a CloudFront edge IP, not the end user. An IP allow-list rule on an ALB fronted by CloudFront allow-lists CloudFront, i.e. everyone. For CloudFront-fronted ALBs, enforce IP restrictions in **WAF** (which can read `X-Forwarded-For`), or use a CloudFront custom header plus an ALB rule that rejects requests lacking it.

---

## TLS, SNI and Certificate Management

```bash
aws elbv2 create-listener --load-balancer-arn $ALB \
  --protocol HTTPS --port 443 \
  --certificates CertificateArn=arn:aws:acm:eu-west-1:111122223333:certificate/default \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06 \
  --default-actions Type=forward,TargetGroupArn=$TG

# Additional SNI certificates
aws elbv2 add-listener-certificates --listener-arn $LISTENER \
  --certificates CertificateArn=arn:aws:acm:...:certificate/api \
                 CertificateArn=arn:aws:acm:...:certificate/admin
```

| Concept | Behaviour |
|---|---|
| **Default certificate** | Served to clients that send **no SNI** |
| **SNI certificates** | Up to **25** additional; ALB picks by `Host`/SNI, preferring an exact match over a wildcard |
| **Security policy** | Fixed, named TLS version + cipher suite sets |
| **mTLS** | `verify` mode (ALB validates against your trust store) or `passthrough` (headers carry the cert for the app to validate) |

### Security policies

| Policy | Min TLS | Note |
|---|---|---|
| `ELBSecurityPolicy-TLS13-1-2-2021-06` | 1.2 | **Current recommended default** |
| `ELBSecurityPolicy-TLS13-1-3-2021-06` | **1.3 only** | Strictest; breaks older clients |
| `ELBSecurityPolicy-FS-1-2-Res-2020-10` | 1.2, forward secrecy only | Compliance-oriented |
| `ELBSecurityPolicy-2016-08` | 1.0 | **Legacy — fails most compliance scans** |

### mTLS

```bash
aws elbv2 modify-listener --listener-arn $LISTENER \
  --mutual-authentication Mode=verify,TrustStoreArn=$TRUSTSTORE,IgnoreClientCertificateExpiry=false
```

ALB then forwards:

```
X-Amzn-Mtls-Clientcert              (URL-encoded PEM chain)
X-Amzn-Mtls-Clientcert-Leaf
X-Amzn-Mtls-Clientcert-Subject
X-Amzn-Mtls-Clientcert-Issuer
X-Amzn-Mtls-Clientcert-Serial-Number
X-Amzn-Mtls-Clientcert-Validity
```

**Gotcha:** ACM certificates auto-renew **only if the domain validation still passes**. DNS-validated certificates require the `_acm-validation` CNAME to remain in the zone **forever** — deleting it after issuance (a common "cleanup" action) silently breaks renewal, and the failure surfaces 13 months later as an expired certificate on a Saturday.

Email-validated certificates are worse: they require a human to click a link every renewal. Always use DNS validation, never delete the validation records, and alarm on `DaysToExpiry < 30` via the ACM CloudWatch metric.

---

## Gateway Load Balancer

GWLB inserts third-party network appliances (firewalls, IDS/IPS, DPI) transparently into the traffic path.

```
  Source VPC                         Appliance VPC
  +-------------+                    +---------------------------+
  | subnet      |                    |   GWLB                    |
  |  route:     |   GENEVE 6081      |     |                     |
  |  0.0.0.0/0  |------------------->|   target group            |
  |  -> gwlbe   |   (encapsulated,   |     |- firewall-1         |
  |             |    original packet |     |- firewall-2         |
  | GWLB        |    fully preserved)|     `- firewall-3         |
  | endpoint    |<-------------------|                           |
  +-------------+                    +---------------------------+
```

| Property | Value |
|---|---|
| Protocol | **GENEVE, port 6081** |
| Transparency | The original packet is encapsulated, not modified — appliances see true source/destination |
| Flow stickiness | 5-tuple (default), 3-tuple, or 2-tuple — **required** for stateful appliances |
| Consumer side | A **GWLB endpoint** (a PrivateLink-style VPC endpoint) in the consumer VPC |
| Scaling | Appliance fleet in an ASG behind the GWLB target group |
| Health checks | Standard target group health checks against the appliances |

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $GWLB_TG --attributes \
  Key=target_failover.on_deregistration,Value=rebalance \
  Key=target_failover.on_unhealthy,Value=rebalance
```

**Gotcha:** `target_failover.on_unhealthy` defaults to `no_rebalance`, meaning existing flows pinned to a **failed** appliance are **not moved** — they simply black-hole until the client times out. This is deliberate (rebalancing breaks stateful inspection for those flows) but it is rarely what you want during an appliance failure.

Set it to `rebalance` and accept that in-flight connections through the dead appliance will be reset rather than hanging.

---

## Worked Example: Intermittent 502s

### The report

> "Users see 'Bad Gateway' maybe once every few hundred requests. Can't reproduce. Nothing in the application logs."

### Architecture

```
CloudFront -> ALB (prod-alb, 3 AZs) -> target group api-tg (ip targets)
                                          -> ECS Fargate: api, 12 tasks
                                             Node.js 20 / Express, port 8080
```

---

### Step 1 — Quantify it and locate the layer

```bash
aws cloudwatch get-metric-data --start-time 2026-11-29T08:00:00Z --end-time 2026-11-29T14:00:00Z \
 --metric-data-queries '[
  {"Id":"elb5xx","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"HTTPCode_ELB_5XX_Count","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"tgt5xx","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"HTTPCode_Target_5XX_Count","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"connerr","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"TargetConnectionErrorCount","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"req","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"RequestCount","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"unhealthy","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"UnHealthyHostCount","Dimensions":[{"Name":"TargetGroup","Value":"targetgroup/api-tg/def"},
    {"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},"Period":300,"Stat":"Maximum"}}]'
```

| Metric (per 5-min period, typical) | Value |
|---|---|
| `RequestCount` | 360,000 |
| `HTTPCode_ELB_5XX_Count` | **1,142** |
| `HTTPCode_Target_5XX_Count` | **0** |
| `TargetConnectionErrorCount` | **1,142** |
| `UnHealthyHostCount` | **0** |

**Error rate: 1,142 / 360,000 = 0.32%** — about 1 in 315 requests, matching the report.

| Observation | Inference |
|---|---|
| `ELB_5XX` = 1,142, `Target_5XX` = 0 | **The application never received these requests.** Not an app bug. |
| `TargetConnectionErrorCount` = `ELB_5XX` exactly | **Every** 5xx is a connection-level failure between ALB and target |
| `UnHealthyHostCount` = 0 | Not a health check problem; targets are up |
| Errors spread evenly across all 12 tasks | Not one bad task |
| Errors present at all traffic levels | Not capacity |

> **Key insight:** `TargetConnectionErrorCount` equalling `HTTPCode_ELB_5XX_Count` one-for-one is a near-definitive fingerprint. It means the ALB failed at the **connection** layer — not that the target returned an error, not that it timed out waiting for a response, but that the socket itself was unusable. There are only a handful of causes, and keep-alive mismatch is overwhelmingly the most common.

---

### Step 2 — Access logs

```bash
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=access_logs.s3.enabled,Value=true \
  Key=access_logs.s3.bucket,Value=prod-alb-logs \
  Key=access_logs.s3.prefix,Value=prod-alb
```

```sql
-- Athena over the ALB access log table
SELECT elb_status_code,
       target_status_code,
       request_processing_time,
       target_processing_time,
       response_processing_time,
       count(*) AS n
FROM alb_logs
WHERE day = '2026/11/29' AND elb_status_code = '502'
GROUP BY 1,2,3,4,5
ORDER BY n DESC
LIMIT 10;
```

```
elb_status_code  target_status_code  request_proc  target_proc  response_proc    n
502              -                      0.000        -1.000        -1.000      13,704
```

| Field | Value | Meaning |
|---|---|---|
| `target_status_code` | `-` | **No HTTP response was ever received from the target** |
| `target_processing_time` | `-1` | ALB **could not send the request** to the target |
| `request_processing_time` | `0.000` | The failure was instantaneous, not a timeout |

A timeout would show `target_processing_time` ≈ the idle timeout. `0.000` with `-1` means the connection failed the instant the ALB tried to use it.

Check whether specific targets dominate:

```sql
SELECT target_ip, count(*) AS n
FROM alb_logs
WHERE day = '2026/11/29' AND elb_status_code = '502'
GROUP BY 1 ORDER BY n DESC;
```

```
target_ip      n
10.0.2.131   1,164
10.0.1.88    1,151
10.0.3.42    1,149
...          ...     (evenly spread across all 12)
```

Evenly distributed → a **systemic** property of every target, not a failing instance.

---

### Step 3 — The configuration comparison

```bash
aws elbv2 describe-load-balancer-attributes --load-balancer-arn $ALB \
  --query "Attributes[?Key=='idle_timeout.timeout_seconds']"
```

```json
[{ "Key": "idle_timeout.timeout_seconds", "Value": "60" }]
```

The application:

```javascript
// src/server.js — as deployed
const app = require('./app');
const server = app.listen(8080, () => console.log('listening'));
// no keepAliveTimeout set
```

Node.js 20 defaults:

| Setting | Default |
|---|---|
| `server.keepAliveTimeout` | **5,000 ms** |
| `server.headersTimeout` | 60,000 ms |

---

### Step 4 — The timeout math

```
ALB idle_timeout        = 60,000 ms
Node keepAliveTimeout   =  5,000 ms

  The ALB is willing to hold a pooled connection idle for 60 s.
  Node closes it after 5 s of idleness.

  For any connection idle between 5 s and 60 s:
    - Node has sent FIN and considers it closed.
    - The ALB still has it in its keep-alive pool and believes it is usable.
    - The next request assigned to that connection is written into a dead socket.
    -> 502
```

**Why the rate is 0.32% and not higher:**

```
Traffic:                      1,200 req/s
ALB nodes:                    ~6 (2 per AZ under this load)
Pooled connections per node per target: ~8
Total pooled connections:     6 x 12 targets x 8 = 576

A connection 502s only if it is selected for reuse in the narrow window
between Node sending FIN and the ALB observing it (~1-5 ms).

At 1,200 req/s spread over 576 connections, each connection is reused
roughly every 480 ms. The probability that a given reuse lands inside the
race window is small -- but across 1,200 req/s it produces a steady
~3.8 errors/second = 0.32%.
```

This explains every observed property: steady rate, no clustering, present at all traffic levels, evenly spread across targets, invisible to the application.

**Why the application logs showed nothing:** Node closed the connection *before* any request arrived on it. From the application's perspective, an idle connection timed out normally — which is not an error and is not logged. There is no failed request to log because the request never reached the Node process.

---

### Step 5 — Confirming it directly

```bash
# Run against one ECS task's IP from a bastion in the same VPC.
# Send a request, wait 8 s (past Node's 5 s), reuse the same connection.
curl -v --keepalive-time 120 \
  http://10.0.2.131:8080/health \
  --next --max-time 30 \
  http://10.0.2.131:8080/health 2>&1 | grep -E "Connection|Re-using|Closing|HTTP/"
```

```
* Connected to 10.0.2.131 (10.0.2.131) port 8080
< HTTP/1.1 200 OK
< Connection: keep-alive
< Keep-Alive: timeout=5                 <-- the smoking gun, advertised by Node
* Connection #0 to host 10.0.2.131 left intact
* Re-using existing connection with host 10.0.2.131
* Recv failure: Connection reset by peer
* Closing connection
```

`Keep-Alive: timeout=5` is Node telling every client — including the ALB — that it will close after 5 seconds. The ALB does not honour this advertised value; it uses its own `idle_timeout`.

---

### Step 6 — The fix

```javascript
// src/server.js
const app = require('./app');
const server = app.listen(8080, () => console.log('listening on 8080'));

// MUST exceed the ALB idle_timeout (60 s) with margin
server.keepAliveTimeout = 75_000;

// MUST exceed keepAliveTimeout, or Node resets connections waiting for headers
server.headersTimeout = 80_000;
```

```hcl
# Pin the ALB side explicitly so a future change to either is a visible diff
resource "aws_lb" "prod" {
  name               = "prod-alb"
  load_balancer_type = "application"
  idle_timeout       = 60   # <-- backend keepAliveTimeout MUST exceed this
}
```

### Verification

| Metric | Before | After deploy |
|---|---|---|
| `HTTPCode_ELB_5XX_Count` / 5 min | 1,142 | **0–2** |
| `TargetConnectionErrorCount` / 5 min | 1,142 | **0–2** |
| Error rate | 0.32% | **< 0.001%** |
| `RequestCount` | 360,000 | 360,000 (unchanged) |
| `TargetResponseTime` p99 | 0.41 s | 0.41 s (unchanged) |

The residual 0–2 is genuine connection churn (task replacement, scale events) and is expected.

---

### Why the obvious approaches fail

| Proposed fix | Why it does not work |
|---|---|
| "Add retries at the client" | Hides it; a non-idempotent `POST` cannot be safely retried, and the ALB will not retry for you |
| "Increase the number of tasks" | Unrelated — it is not a capacity problem; more tasks means more pooled connections and the same rate |
| "Lower the ALB idle timeout to 5 s to match" | Technically closes the gap, but kills keep-alive reuse entirely, massively increasing TCP+TLS handshakes and latency |
| "Switch to NLB" | NLB does not pool connections, so this specific race disappears — but you lose path routing, WAF, HTTP/2 translation and `X-Forwarded-For`. Changing load balancer type to fix a one-line config is not proportionate. |
| "It's an AWS problem, open a ticket" | AWS's answer is this file's rule |

### The general rule, restated

```
For EVERY proxy hop in a chain, the UPSTREAM idle timeout must be
STRICTLY LESS than the DOWNSTREAM keep-alive timeout.

  Client  --(60s)-->  CloudFront  --(60s)-->  ALB  --(60s)-->  App (75s)
                                                                  ^
                                      the last hop must be LARGEST

Violating this at ANY hop produces 502s at that hop.
```

CloudFront's origin keep-alive timeout defaults to 5 seconds and is configurable to 60 (up to 120 on request) — the same inequality applies between CloudFront and the ALB. A three-hop chain has two places to get this wrong.

**Gotcha:** this class of bug survives every pre-production environment. Staging has low traffic, so connections are rarely idle for 5–60 seconds *and* reused at exactly the wrong millisecond. The error rate is proportional to connection reuse frequency, which is proportional to traffic — so it appears only in production, at a rate low enough to be dismissed as "transient network issues" for months.

Add a synthetic check that holds a keep-alive connection idle for 10 seconds and reuses it; it costs nothing and catches this before users do.

---

## Operational Reference

```bash
# --- Inventory ---
aws elbv2 describe-load-balancers --query 'LoadBalancers[].{Name:LoadBalancerName,Type:Type,DNS:DNSName,State:State.Code}' --output table
aws elbv2 describe-listeners --load-balancer-arn $ALB
aws elbv2 describe-rules --listener-arn $LISTENER --query 'Rules[].{P:Priority,C:Conditions[].Field,A:Actions[].Type}'

# --- Target health, with reasons ---
aws elbv2 describe-target-health --target-group-arn $TG \
  --query 'TargetHealthDescriptions[].{Id:Target.Id,AZ:Target.AvailabilityZone,State:TargetHealth.State,Reason:TargetHealth.Reason,Desc:TargetHealth.Description}' \
  --output table

# --- All attributes (the numbers that cause incidents) ---
aws elbv2 describe-load-balancer-attributes --load-balancer-arn $ALB --output table
aws elbv2 describe-target-group-attributes  --target-group-arn $TG  --output table

# --- Access logs on, to S3 ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=access_logs.s3.enabled,Value=true \
  Key=access_logs.s3.bucket,Value=prod-alb-logs \
  Key=access_logs.s3.prefix,Value=prod-alb

# --- Connection logs (who connected, TLS details) — separate from access logs ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=connection_logs.s3.enabled,Value=true \
  Key=connection_logs.s3.bucket,Value=prod-alb-logs

# --- Graceful drain of one target ---
aws elbv2 deregister-targets --target-group-arn $TG --targets Id=10.0.2.131,Port=8080
aws elbv2 wait target-deregistered --target-group-arn $TG --targets Id=10.0.2.131,Port=8080

# --- Deletion protection (do this on every production LB) ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB \
  --attributes Key=deletion_protection.enabled,Value=true
```

### Athena table for ALB access logs

```sql
CREATE EXTERNAL TABLE alb_logs (
  type string, time string, elb string, client_ip_port string, target_ip_port string,
  request_processing_time double, target_processing_time double, response_processing_time double,
  elb_status_code string, target_status_code string, received_bytes bigint, sent_bytes bigint,
  request string, user_agent string, ssl_cipher string, ssl_protocol string,
  target_group_arn string, trace_id string, domain_name string, chosen_cert_arn string,
  matched_rule_priority string, request_creation_time string, actions_executed string,
  redirect_url string, lambda_error_reason string, target_port_list string,
  target_status_code_list string, classification string, classification_reason string
)
ROW FORMAT SERDE 'org.apache.hadoop.hive.serde2.RegexSerDe'
WITH SERDEPROPERTIES (
 'serialization.format' = '1',
 'input.regex' = '([^ ]*) ([^ ]*) ([^ ]*) ([^ ]*):([0-9]*) ([^ ]*)[:-]([0-9]*) ([-.0-9]*) ([-.0-9]*) ([-.0-9]*) (|[-0-9]*) (-|[-0-9]*) ([-0-9]*) ([-0-9]*) \"([^ ]*) (.*) (- |[^ ]*)\" \"([^\"]*)\" ([A-Z0-9-_]+) ([A-Za-z0-9.-]*) ([^ ]*) \"([^\"]*)\" \"([^\"]*)\" \"([^\"]*)\" ([-.0-9]*) ([^ ]*) \"([^\"]*)\" \"([^\"]*)\" \"([^ ]*)\" \"([^\\s]+?)\" \"([^\\s]+)\" \"([^ ]*)\" \"([^ ]*)\"'
)
LOCATION 's3://prod-alb-logs/prod-alb/AWSLogs/111122223333/elasticloadbalancing/eu-west-1/';
```

### Defaults worth memorising

| Setting | Default |
|---|---|
| ALB idle timeout | **60 s** |
| NLB idle timeout | 350 s default (TCP 60–6000 s) |
| Deregistration delay | **300 s** |
| Health check interval | 30 s |
| ALB unhealthy threshold | **2** |
| ALB healthy threshold | **5** |
| Health check timeout | 5 s |
| ALB cross-zone | **On, free, not disableable at LB level** |
| NLB cross-zone | **Off, billed when on** |
| Slow start | Off |
| Stickiness | Off |
| ALB DNS TTL | 60 s |
| Rules per ALB | 100 |
| SNI certificates per ALB | 25 |
| Targets per target group | 1,000 |
| Node.js keepAliveTimeout | **5 s** |
| nginx keepalive_timeout | 75 s |
| Gunicorn keep-alive | **2 s** |
| CloudFront origin keep-alive | **5 s** (configurable to 60) |

### Alarms worth having

| Metric | Alarm |
|---|---|
| `TargetConnectionErrorCount` | `> 0` sustained — the keep-alive fingerprint |
| `HTTPCode_ELB_5XX_Count` | rate-based, compared against `HTTPCode_Target_5XX_Count` |
| `UnHealthyHostCount` | `>= 1` |
| `HealthyHostCount` | `< N` (per AZ, via `Minimum`) |
| `TargetResponseTime` **p99** | SLO-derived, never `Average` |
| `RejectedConnectionCount` | `> 0` |
| `ActiveConnectionCount` | trend, for LCU cost |
| `ClientTLSNegotiationErrorCount` | spikes after a security-policy change |

**Gotcha:** `HealthyHostCount` must be alarmed with the **`Minimum`** statistic and the **AvailabilityZone dimension included**, otherwise you are averaging across AZs and will not notice that one AZ has dropped to zero healthy targets while the other two carry the load. The symptom is elevated latency and uneven resource usage with no alarm firing — the classic "it's fine on average" failure of aggregate monitoring.
