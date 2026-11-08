# Deep Dive: Route 53 & DNS Strategies

> **Scope:** this file covers Route 53 *as a traffic-management control plane*. The protocol
> mechanics underneath it — recursion, the caching chain, negative caching, DNSSEC validation —
> live in `02-networking/deep-dives/dns-resolution-chain.deep-dive.md`. Read that first if the
> question is "why didn't my change propagate"; read this one if the question is "what answer
> should Route 53 be handing out, and why".

---

## Table of Contents

- [Hosted Zones: Public, Private, Split-Horizon](#hosted-zones-public-private-split-horizon)
- [Routing Policies: The Complete Table](#routing-policies-the-complete-table)
- [Health Checks: How They Actually Work](#health-checks-how-they-actually-work)
- [ALIAS vs CNAME](#alias-vs-cname)
- [Route 53 Resolver and Hybrid DNS](#route-53-resolver-and-hybrid-dns)
- [DNSSEC on Route 53](#dnssec-on-route-53)
- [Worked Example: Active-Active Multi-Region Failover](#worked-example-active-active-multi-region-failover)
- [Operational Reference](#operational-reference)

---

## Hosted Zones: Public, Private, Split-Horizon

A **hosted zone** is a container of records for one domain and its subdomains. Route 53 has exactly two kinds, and they are different products wearing the same UI.

| | Public hosted zone | Private hosted zone (PHZ) |
|---|---|---|
| Answers queries from | The public internet (via the 4 delegated NS records) | Only from VPCs explicitly **associated** with the zone |
| Nameservers | 4 assigned `ns-*.awsdns-*` names, must be set at the registrar | None — there is no delegation; resolution is intercepted inside the VPC |
| Requires registrar delegation | Yes | No |
| Visible in `dig @8.8.8.8` | Yes | Never |
| Cost | $0.50/zone/month (first 25), queries billed | Same zone fee; queries billed |
| DNSSEC signing | Supported | Not supported |
| Health-check-aware routing policies | Supported | Supported; private IPs need private endpoint health checks or a CloudWatch-alarm check (see below) |

### How a private hosted zone is actually resolved

There is no NS delegation involved. The mechanism is interception at the **Route 53 Resolver**, the DNS server AWS runs for every VPC at `VPC_CIDR_base + 2` (e.g. `10.0.0.2` for `10.0.0.0/16`) and at the link-local `169.254.169.253`.

```
EC2 in vpc-prod (10.0.0.0/16)
   |  query: db.internal.example.com
   v
Route 53 Resolver @ 10.0.0.2
   |
   +-- Is there a Resolver rule / PHZ associated with THIS VPC
   |   whose name matches? --> rule forwards (wins a tie), else PHZ answers
   |
   +-- No match --> recurse to public DNS normally
```

Two VPC attributes gate this entirely:

- **`enableDnsSupport`** — must be `true` or the `.2` resolver does not answer at all.
- **`enableDnsHostnames`** — must be `true` for private hosted zone records to resolve (and for EC2 public DNS names).

```bash
aws ec2 describe-vpc-attribute --vpc-id vpc-0abc --attribute enableDnsSupport
aws ec2 describe-vpc-attribute --vpc-id vpc-0abc --attribute enableDnsHostnames
```

### Split-horizon DNS

Create a **public** zone and a **private** zone for the *same* domain name. Queries from an associated VPC hit the private zone; queries from anywhere else hit the public zone.

```
example.com (public zone)     api.example.com -> 203.0.113.10  (public ALB)
example.com (private zone)    api.example.com -> 10.0.4.22     (internal NLB)
                              db.example.com  -> 10.0.6.11     (no public counterpart)
```

> **Key insight:** the private zone does not *merge* with the public zone — it **shadows** it for the whole subtree it covers. If the private `example.com` zone exists and is associated with a VPC, then `anything.example.com` resolves *only* from the private zone inside that VPC. A name that exists publicly but not privately returns **NXDOMAIN inside the VPC**, not a fallthrough to the public answer.

This shadowing is the single most common split-horizon outage: someone creates a private `example.com` zone to host two internal records, and every instance in the VPC immediately loses the ability to resolve `www.example.com`, `cdn.example.com`, and the corporate SSO endpoint.

**Mitigations:**

1. Scope the private zone to a dedicated subtree (`internal.example.com`, `aws.example.com`) instead of the apex.
2. If the apex zone must be private, mirror every required public record into it.

### Cross-account VPC association

A PHZ in account A can be associated with a VPC in account B, but it is a **two-step handshake** and cannot be done in one call or from one account.

```bash
# In the account that OWNS the hosted zone:
aws route53 create-vpc-association-authorization \
  --hosted-zone-id Z0123456789ABCDEFGHIJ \
  --vpc VPCRegion=eu-west-1,VPCId=vpc-0b2c3d4e

# In the account that OWNS the VPC:
aws route53 associate-vpc-with-hosted-zone \
  --hosted-zone-id Z0123456789ABCDEFGHIJ \
  --vpc VPCRegion=eu-west-1,VPCId=vpc-0b2c3d4e

# Back in the zone owner account — clean up the one-shot authorization:
aws route53 delete-vpc-association-authorization \
  --hosted-zone-id Z0123456789ABCDEFGHIJ \
  --vpc VPCRegion=eu-west-1,VPCId=vpc-0b2c3d4e
```

**Gotcha:** a PHZ cannot be *created* already associated with a VPC from another account — the `create-hosted-zone` call must name a VPC in its own account, so the standard landing-zone pattern is a throwaway "anchor" VPC in the networking account that exists purely to be the zone's first association. See `03-cloud-aws/deep-dives/multi-account-landing-zone-design.deep-dive.md` for where that account sits.

---

## Routing Policies: The Complete Table

| Policy | Decision input | Health-check aware | Returns | Fits when |
|---|---|---|---|---|
| **Simple** | None | No (ignored even if attached) | One record (or all values of one record set, in random client order) | Single target, no logic |
| **Weighted** | Integer weight 0–255 per record | Yes | One record, chosen proportional to weight | Canary / blue-green / gradual region shift / A-B test |
| **Latency-based (LBR)** | AWS-measured network latency from the resolver's location to each named region | Yes | The lowest-latency *healthy* region's record | Multi-region active-active where "fastest" is the goal |
| **Failover** | Primary/Secondary role + health check | Yes (mandatory on primary to be useful) | Primary while healthy, else Secondary | Active-passive, including static S3 "sorry page" |
| **Geolocation** | Resolver's geographic location (continent / country / US state) | Yes | The most specific geographic match; `Default` if no match | Data-residency, legal/licensing restrictions, localized content |
| **Geoproximity** | Geographic *distance* to a target, adjustable by a **bias** of −99…+99 | Yes | Nearest target after bias is applied | Shifting load between regions by expanding/shrinking a region's "catchment area" |
| **Multivalue answer (MVA)** | None (random selection) | Yes, per record | Up to **8** healthy records per query | Cheap client-side spread for many small endpoints; NOT a load balancer |
| **IP-based** | Client CIDR block, via a **CIDR collection** | Yes | Record mapped to the matching CIDR location | Steering known ISP/corporate ranges to a specific origin |

### Nuances that matter

- **Weighted with weight `0`** — excluded unless *every* record in the set is 0, in which case all are treated as equal. That is the clean way to drain a region without deleting records.
- **Geoproximity works with ordinary records** in public and private hosted zones; Traffic Flow is no longer required (it only adds the bias maps). Bias is not a percentage of traffic; it scales the geographic region each endpoint serves.
- **Geolocation `Default` record is mandatory in practice.** Without it, resolvers whose location Route 53 cannot map get **no answer at all** — a hard failure, not a fallback.
- **MVA is not weighted and not latency-aware.** It returns up to 8 randomly-chosen healthy records. Client behaviour (most stub resolvers take the first answer) means distribution is approximate at best.
- **Latency-based routing measures AWS-observed latency to the *resolver*, not the client.** A client using a public resolver in a different country gets routed by the resolver's position. EDNS Client Subnet (ECS) improves this where the resolver supports it; 8.8.8.8 and 1.1.1.1 differ in ECS behaviour.

### Nesting policies

Policies compose by pointing one record set at another via ALIAS-to-same-zone-record. The canonical production pattern is **latency → weighted → failover**:

```
api.example.com         (latency)
 ├── us-east-1  -> api-use1.example.com   (weighted)
 │                   ├── 90  -> alb-use1-blue   (failover primary, HC)
 │                   └── 10  -> alb-use1-green  (failover primary, HC)
 └── eu-west-1  -> api-euw1.example.com   (weighted)
                     └── 100 -> alb-euw1        (failover primary, HC)
```

**Gotcha:** every record in a weighted/latency/failover *set* must share the same name **and** the same type, and each needs a unique `SetIdentifier`. Mixing an `A` ALIAS and a `CNAME` under the same name in one set is rejected by the API, which is one more reason ALIAS is the default choice (next section).

---

## Health Checks: How They Actually Work

Route 53 public health checks run from a fleet of **health checkers in 8 AWS regions** (all of them by default, at least 3 if you choose) — not from one place. Each checker independently probes the endpoint on the configured interval.

### The aggregation rule

> **Key insight:** an endpoint health check is reported **healthy if more than 18% of health checkers consider it healthy**. This deliberately low threshold exists so that regional network partitions between a checker region and your endpoint do not flap your DNS. It also means a *partially* reachable endpoint will keep being advertised.

### The three health check types

| Type | What it evaluates | Can target a private IP? | Typical use |
|---|---|---|---|
| **Endpoint** | HTTP / HTTPS / TCP probe to an IP or a public DNS name, optional string match in the first 5120 bytes of the body | Public checks **no**; private endpoint checks (since 2026-11) **yes** | Public ALB, public origin, internal services |
| **Calculated** | Boolean expression (`AND`/`OR`/`NOT`, threshold-of-N) over up to **255** child health checks | n/a | "Region is healthy if ≥3 of 5 services are healthy" |
| **CloudWatch alarm** | The data stream behind one CloudWatch alarm in one region (not the alarm state: `SetAlarmState` has no effect) | **Yes, indirectly** — for signals a probe cannot see | Private NLB, RDS, DynamoDB throttling, custom app metric |

### Timing parameters and what they add up to

| Parameter | Values | Default |
|---|---|---|
| `RequestInterval` | `30` (standard) or `10` (fast, extra cost) seconds | 30 |
| `FailureThreshold` | 1–10 consecutive failures | 3 |
| `MeasureLatency` | Adds latency graphs, **immutable after creation** | false |
| `Inverted` | Flips the result | false |
| `Disabled` | Forces "healthy" — useful to pin a record during maintenance | false |

**Detection time = `RequestInterval` × `FailureThreshold`.**

- Standard: 30 × 3 = **90 seconds** worst case before Route 53 stops returning the record.
- Fast: 10 × 3 = **30 seconds**.

```bash
aws route53 create-health-check \
  --caller-reference "api-use1-$(date +%s)" \
  --health-check-config '{
    "Type": "HTTPS",
    "FullyQualifiedDomainName": "api-use1.example.com",
    "Port": 443,
    "ResourcePath": "/healthz/deep",
    "RequestInterval": 10,
    "FailureThreshold": 3,
    "SearchString": "\"db\":\"ok\"",
    "EnableSNI": true,
    "MeasureLatency": true
  }'

aws route53 get-health-check-status --health-check-id 1a2b3c4d-5e6f-7890-abcd-ef1234567890
```

Typical `get-health-check-status` output — note it is per-checker, not aggregated:

```json
{
  "HealthCheckObservations": [
    { "Region": "us-east-1",      "IPAddress": "15.177.10.21",
      "StatusReport": { "Status": "Success: HTTP Status Code 200, OK. Resolved IP: 203.0.113.10" } },
    { "Region": "eu-west-1",      "IPAddress": "15.177.2.9",
      "StatusReport": { "Status": "Failure: Connection timed out" } },
    { "Region": "ap-southeast-2", "IPAddress": "15.177.30.4",
      "StatusReport": { "Status": "Success: HTTP Status Code 200, OK. Resolved IP: 203.0.113.10" } }
  ]
}
```

### The private-endpoint problem and its canonical solution

Public health checkers live on the internet and **cannot** probe `10.x` addresses. Since 2026-11, **private endpoint health checks** probe them from a *health check source* in your VPC (IPs in 3 subnets / 3 AZs, up to 200 checks per source, same account, not usable in calculated checks). Where that does not fit, use the CloudWatch chain:

```
App emits metric  ->  CloudWatch alarm  ->  Route 53 CloudWatch-alarm health check  ->  record eligibility
```

Or, for an internal ALB/NLB, alarm on the load balancer's own `HealthyHostCount` metric:

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name internal-nlb-euw1-has-healthy-targets \
  --namespace AWS/NetworkELB --metric-name HealthyHostCount \
  --dimensions Name=TargetGroup,Value=targetgroup/int-api/abc Name=LoadBalancer,Value=net/int-nlb/def \
  --statistic Minimum --period 60 --evaluation-periods 2 \
  --threshold 1 --comparison-operator LessThanThreshold \
  --treat-missing-data breaching
```

**Gotcha:** a CloudWatch-alarm health check follows an alarm's metric data in **one specific region** (no cross-account alarms). If that region is the one failing, there may be insufficient data rather than a breach.

The `InsufficientDataHealthStatus` field on the health check (`Healthy` / `Unhealthy` / `LastKnownStatus`) decides what happens — leaving it at the default `LastKnownStatus` means a region that dies *silently* (metrics stop arriving) keeps being advertised as healthy forever. Set it to `Unhealthy` for failover-critical checks.

---

## ALIAS vs CNAME

| | CNAME | ALIAS (Route 53-specific) |
|---|---|---|
| Record type on the wire | `CNAME` | `A` or `AAAA` — ALIAS is a Route 53 control-plane construct, invisible to clients |
| Allowed at the zone apex | **No** (RFC 1034: a CNAME cannot coexist with the SOA/NS records that must exist at the apex) | **Yes** |
| Resolution cost to the client | Client gets the CNAME, must issue a **second** query for the target | Route 53 resolves internally and returns the final A/AAAA in **one** response |
| Query charge | Billed as a standard query | **Free** when the target is an AWS resource (ALB/NLB, CloudFront, S3 website, API Gateway, another record in the same zone) |
| Target restrictions | Any DNS name | AWS resources + records in the *same* hosted zone only |
| TTL | You set it | **Inherited from the target** for AWS resources; cannot be overridden |
| Health-check behaviour | You attach a health check manually | `EvaluateTargetHealth=true` makes Route 53 use the target's own health (e.g. ALB target health) |

### The zone-apex problem, precisely

`example.com` must have `SOA` and `NS` records. RFC 1034 forbids a `CNAME` from coexisting with any other record at the same name. Therefore `example.com CNAME my-alb-123.us-east-1.elb.amazonaws.com` is **illegal DNS** — and an ALB has no static IP you could put in an `A` record instead.

ALIAS resolves this by keeping the indirection entirely inside Route 53's authoritative server: the zone stores "apex → this ALB", and at query time Route 53 substitutes the ALB's current IPs into a normal `A` response. The client never knows.

```json
{
  "Changes": [{
    "Action": "UPSERT",
    "ResourceRecordSet": {
      "Name": "example.com",
      "Type": "A",
      "AliasTarget": {
        "HostedZoneId": "Z35SXDOTRQ7X7K",
        "DNSName": "dualstack.my-alb-123456.us-east-1.elb.amazonaws.com",
        "EvaluateTargetHealth": true
      }
    }
  }]
}
```

```hcl
resource "aws_route53_record" "apex" {
  zone_id = aws_route53_zone.public.zone_id
  name    = "example.com"
  type    = "A"

  alias {
    name                   = aws_lb.public.dns_name
    zone_id                = aws_lb.public.zone_id
    evaluate_target_health = true
  }
}
```

> **Key insight:** the `HostedZoneId` inside `AliasTarget` is **not your zone** — it is the AWS-published zone ID of the *target service in that region* (CloudFront is always `Z2FDTNDATAQYW2`; each region's ELB has its own). Hardcoding the wrong one is a classic hand-written-JSON failure; Terraform's `aws_lb.*.zone_id` attribute exists specifically to avoid it.

**`EvaluateTargetHealth` semantics:** for an ALB/NLB target it means "healthy if **at least one** target behind it is healthy". It is *not* a deep application check. An ALB whose targets all return 200 on a shallow `/ping` while the database is down still evaluates as healthy — see the active/passive health-check discussion in `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md`.

**Gotcha:** ALIAS TTL is inherited and uncontrollable. An ALIAS to an ALB is served with a **60-second** TTL because that is the ELB's own record TTL. You cannot raise it to reduce query cost, and you cannot lower it to speed up failover. If you need an explicit TTL you must abandon ALIAS and use a CNAME at a non-apex name.

---

## Route 53 Resolver and Hybrid DNS

The Resolver is the `.2` address inside every VPC. By default it answers: VPC-internal names, associated private hosted zones, and anything on the public internet. **Hybrid DNS** is the problem of making it also answer for on-premises zones, and making on-premises resolvers answer for AWS private zones.

```
                     ON-PREM                     |                 AWS
                                                 |
  corp DNS (ns.corp.local)                       |      Route 53 Resolver (10.0.0.2)
        ^                                        |            ^          |
        |  (2) forwarded query                   |            |          | (3) PHZ / public
        |      for corp.local                    |            |          v
   +----+--------------------------+   DX/VPN    |   +--------+-------+  Internet
   |  OUTBOUND endpoint ENIs       |<------------+---|  resolver rule |
   |  10.0.1.10 / 10.0.2.10        |             |   |  corp.local -> |
   +-------------------------------+             |   |  ns.corp.local |
                                                 |   +----------------+
   +-------------------------------+             |
   |  INBOUND endpoint ENIs        |<------------+--- (1) on-prem resolver forwards
   |  10.0.1.20 / 10.0.2.20        |   DX/VPN    |        aws.example.com to 10.0.1.20
   +-------------------------------+             |
```

| | Inbound endpoint | Outbound endpoint |
|---|---|---|
| Direction | On-prem / other networks → Route 53 Resolver | VPC → on-prem (or any) DNS server |
| What you create | ENIs with private IPs in ≥2 subnets (≥2 AZs required) | ENIs with private IPs in ≥2 subnets |
| Who points at whom | Your on-prem DNS **conditional forwarder** targets the inbound ENI IPs | Route 53 **Resolver rules** target your on-prem DNS IPs |
| Resolves | Private hosted zones + VPC names + public DNS | Whatever the target server is authoritative for |
| Cost | Per-ENI hourly + per-query | Per-ENI hourly + per-query |

### Resolver rules

```bash
aws route53resolver create-resolver-rule \
  --name corp-local-forward \
  --rule-type FORWARD \
  --domain-name corp.local \
  --resolver-endpoint-id rslvr-out-0a1b2c3d \
  --target-ips Ip=192.168.10.53,Port=53 Ip=192.168.11.53,Port=53

aws route53resolver associate-resolver-rule \
  --resolver-rule-id rslvr-rr-0a1b2c3d --vpc-id vpc-0abc
```

| Rule type | Effect |
|---|---|
| `FORWARD` | Send queries for this domain to the listed target IPs via an outbound endpoint |
| `SYSTEM` | Explicitly **stop** forwarding for a subdomain — carves an exception out of a broader FORWARD rule |
| `RECURSIVE` (autodefined) | The implicit default for everything else |

A `SYSTEM` rule for `aws.corp.local` layered under a `FORWARD` rule for `corp.local` is how you keep one subdomain resolving in AWS while the parent forwards on-prem.

### Resolution precedence inside a VPC

1. **Most specific name match wins.** `db.aws.example.com` matched by a PHZ for `aws.example.com` beats a FORWARD rule for `example.com`.
2. On an exact tie between a private hosted zone and a forwarding rule for the *same* name, the **Resolver rule wins** and the query is forwarded.
3. Only if nothing matches does the Resolver recurse publicly.

Share rules across accounts with **AWS RAM** rather than recreating them per account:

```bash
aws ram create-resource-share --name resolver-rules-shared \
  --resource-arns arn:aws:route53resolver:eu-west-1:111122223333:resolver-rule/rslvr-rr-0a1b2c3d \
  --principals arn:aws:organizations::111122223333:ou/o-abc123def4/ou-abcd-11112222
```

### Resolver DNS Firewall

Domain-list-based allow/deny/alert applied to outbound VPC queries, evaluated before resolution. The practical SRE use is blocking known-malicious and DNS-tunnelling domains, and — more usefully — running a rule group in `ALERT` mode first to discover what your workloads actually resolve before enforcing.

**Gotcha:** the Route 53 Resolver enforces a hard limit of **1024 packets per second per ENI** toward the `.2` address. A busy EKS node with aggressive `ndots:5` search-domain expansion (every external lookup becomes 4–5 queries) hits this ceiling and the Resolver **silently drops** the excess — surfacing as intermittent, unexplainable `EAI_AGAIN` / `Temporary failure in name resolution` in pods.

The fixes are `ndots:1` in the pod DNS config, NodeLocal DNSCache, or spreading pods across more ENIs; raising it is not an option because it is a hard per-ENI limit.

---

## DNSSEC on Route 53

Route 53 supports DNSSEC **signing** (for public hosted zones) and DNSSEC **validation** (at the Resolver, per VPC) as two separate features.

### Signing

| Key | Algorithm | Where it lives |
|---|---|---|
| **KSK** (key-signing key) | `ECDSAP256SHA256` | A KMS **asymmetric** key with usage `SIGN_VERIFY`, spec `ECC_NIST_P256`, **which must be in `us-east-1`** regardless of where you operate |
| **ZSK** (zone-signing key) | Managed entirely by Route 53 | Route 53-internal, rotated automatically |

```bash
aws route53 create-key-signing-key \
  --hosted-zone-id Z0123456789ABCDEFGHIJ \
  --key-management-service-arn arn:aws:kms:us-east-1:111122223333:key/abcd-efgh \
  --name example_com_ksk --status ACTIVE \
  --caller-reference "ksk-$(date +%s)"

aws route53 enable-hosted-zone-dnssec --hosted-zone-id Z0123456789ABCDEFGHIJ

# Then take the DS record to the REGISTRAR — this step is outside Route 53 DNS:
aws route53 get-dnssec --hosted-zone-id Z0123456789ABCDEFGHIJ
```

### Validation

```bash
aws route53resolver update-resolver-dnssec-config \
  --resource-id vpc-0abc --validation ENABLE
```

Once enabled, the VPC Resolver returns **SERVFAIL** for any zone that fails validation — including third-party zones whose operators botched a key rollover. That is the intended behaviour, and it is also an availability risk you are importing from everyone else's DNS hygiene.

**Gotcha:** the order of operations for enabling DNSSEC is unforgiving and the failure mode is a **total, un-cached outage for the domain**. Enabling requires, in strict order:

1. Create the KSK.
2. Enable signing.
3. **Wait for the old max TTL to expire.**
4. Only then publish the DS record at the registrar.

Publishing the DS record first — or disabling signing while a DS record is still published — makes every validating resolver on the internet reject the zone outright. Disabling is the reverse: remove DS at the registrar, wait out the DS TTL, *then* `disable-hosted-zone-dnssec`.

See the DNSSEC section of `02-networking/deep-dives/dns-resolution-chain.deep-dive.md` for why validating and non-validating resolvers will give you contradictory incident reports while this is broken.

---

## Worked Example: Active-Active Multi-Region Failover

### The architecture

| | us-east-1 | eu-west-1 |
|---|---|---|
| Entry point | ALB `alb-use1` | ALB `alb-euw1` |
| Record | `api.example.com` A (ALIAS), latency policy, `SetIdentifier=use1` | same name, `SetIdentifier=euw1` |
| Health check | `hc-use1`, HTTPS `/healthz/deep`, interval 10s, threshold 3 | `hc-euw1`, identical |
| TTL served | 60s (inherited from the ALB ALIAS) | 60s |

```bash
aws route53 change-resource-record-sets --hosted-zone-id Z0123 --change-batch '{
  "Changes": [
    { "Action": "UPSERT", "ResourceRecordSet": {
        "Name": "api.example.com", "Type": "A",
        "SetIdentifier": "use1", "Region": "us-east-1",
        "HealthCheckId": "hc-use1-id",
        "AliasTarget": { "HostedZoneId": "Z35SXDOTRQ7X7K",
          "DNSName": "dualstack.alb-use1-123.us-east-1.elb.amazonaws.com",
          "EvaluateTargetHealth": true } } },
    { "Action": "UPSERT", "ResourceRecordSet": {
        "Name": "api.example.com", "Type": "A",
        "SetIdentifier": "euw1", "Region": "eu-west-1",
        "HealthCheckId": "hc-euw1-id",
        "AliasTarget": { "HostedZoneId": "Z32O12XQLNTSW2",
          "DNSName": "dualstack.alb-euw1-456.eu-west-1.elb.amazonaws.com",
          "EvaluateTargetHealth": true } } }
  ]}'
```

Note the **latency policy requires the `Region` field**, not a weight. Route 53 maps the querying resolver to its internal latency table for the two named regions.

### Steady state — what a client in Frankfurt resolves

```
T+0   Client (DE) -> recursive resolver (ISP, Frankfurt)
      -> Route 53: api.example.com A?
      Route 53 latency table: resolver in eu-central -> eu-west-1 is lower latency
      Both health checks healthy -> euw1 record eligible
      <- 198.51.100.40, 198.51.100.41   TTL 60
```

The client connects to `alb-euw1`. The resolver caches for 60s. The client's own connection pool holds the TCP/TLS connection open far longer than 60s.

### T+0s — eu-west-1 application layer dies

Database connection pool exhaustion. `/healthz/deep` starts returning `503`. The ALB itself is still up and still has registered targets, so `EvaluateTargetHealth` alone would **not** catch this — this is why the explicit `hc-euw1` endpoint health check with a deep path exists.

### The failover timeline, with the real numbers

| Time | Event |
|---|---|
| **T+0s** | First `/healthz/deep` 503. Health checkers begin failing. |
| **T+0–10s** | Checker round 1 fails across most of the 8 checker regions. Still `Healthy` — threshold is 3. |
| **T+10–20s** | Round 2 fails. Still `Healthy`. |
| **T+20–30s** | Round 3 fails. Aggregate healthy-checker share drops below 18%. |
| **T+30s** | `hc-euw1` → **Unhealthy**. Route 53 stops returning the `euw1` record. **This is the control-plane failover time.** |
| **T+30s** | *New* resolver cache misses now get `203.0.113.10` (us-east-1). |
| **T+30–90s** | Resolvers that cached at T+0…T+29 are still serving the dead eu-west-1 IPs for the remainder of their 60s TTL. **Up to 60s of continued failure for already-cached clients.** |
| **T+90s** | Every TTL-respecting resolver has re-queried. |
| **T+90s → ∞** | Clients with **open keep-alive connections** to the dead ALB never re-resolve. They keep failing until the connection is closed by the ALB idle timeout, the client's pool TTL, or an application-level retry that creates a new connection. |

> **Key insight:** the honest end-to-end RTO is **health-check detection (30s) + TTL expiry (60s) + client connection-pool recycling (unbounded)**. Route 53's own reaction is the *smallest* term in that sum. Marketing "DNS failover in 30 seconds" is true only for the control plane.

### What each actor sees at T+45s

| Actor | State at T+45s |
|---|---|
| Route 53 authoritative | Returns only `203.0.113.10` (us-east-1) |
| `dig api.example.com @ns-123.awsdns-45.com` | `203.0.113.10` — correct |
| Resolver that cached at T+5s | Still returns `198.51.100.40` — stale for 20 more seconds |
| Browser that resolved at T+5s | Still has a cached answer *and* possibly an open socket |
| Mobile app with a 5-minute connection pool TTL | Still hammering the dead region |

### Making it actually fast

| Lever | Effect | Cost |
|---|---|---|
| Fast health checks (10s interval) | Detection 90s → 30s | ~2× health check cost |
| `FailureThreshold=2` | Detection 30s → 20s | Higher flap risk |
| Non-ALIAS CNAME with TTL 20 | Cache term 60s → 20s | Loses free ALIAS queries, loses apex support, more queries billed |
| Client-side retry with a *different* resolved IP | Removes the TTL term almost entirely | Application change |
| Global Accelerator instead of DNS failover | Anycast IPs, failover in **~30s with no DNS involvement at all** | $0.025/hr + per-GB |

> **Key insight:** if your RTO requirement is under ~2 minutes, DNS is the wrong layer. AWS Global Accelerator (or any anycast layer) moves failover into BGP/routing where there is no client-side cache to wait out. See `02-networking/deep-dives/anycast-and-global-traffic-management.deep-dive.md`.

### What a relational-style "just lower the TTL" answer misses

Lowering TTL to 10s increases query volume ~6×, costs more, and — per the caching-chain deep dive — is *not honoured by every resolver*; some ISP resolvers enforce a minimum floor. You pay for the lower TTL deterministically and receive the benefit probabilistically.

**Gotcha:** during the failover, **us-east-1 now receives 100% of global traffic**. If each region was sized at 60% of peak to save money, the surviving region saturates and you convert a single-region outage into a global one.

Multi-region active-active is only a DR strategy if each region is capacity-tested at **full** global peak — see `03-cloud-aws/deep-dives/aws-disaster-recovery-patterns.deep-dive.md` and `16-sre-practices/deep-dives/capacity-planning-math.deep-dive.md`.

---

## Operational Reference

```bash
# What is Route 53 actually serving right now (bypasses every cache)
dig api.example.com @ns-123.awsdns-45.com +norecurse

# Simulate how Route 53 would answer for a given resolver location / ECS subnet
aws route53 test-dns-answer \
  --hosted-zone-id Z0123456789ABCDEFGHIJ \
  --record-name api.example.com --record-type A \
  --resolver-ip 8.8.8.8 --edns0-client-subnet-ip 203.0.113.0 --edns0-client-subnet-mask 24

# Health check state and per-region observations
aws route53 get-health-check-status --health-check-id <id>
aws route53 list-health-checks --query 'HealthChecks[].{Id:Id,FQDN:HealthCheckConfig.FullyQualifiedDomainName}'

# Query logging (public zones -> CloudWatch Logs; Resolver query logging -> CW/S3/Firehose)
aws route53 create-query-logging-config --hosted-zone-id Z0123 \
  --cloud-watch-logs-log-group-arn arn:aws:logs:us-east-1:111122223333:log-group:/aws/route53/example.com

aws route53resolver create-resolver-query-log-config \
  --name vpc-prod-dns --destination-arn arn:aws:s3:::my-dns-logs
```

| Limit / default | Value |
|---|---|
| Hosted zones per account | 500 (soft) |
| Records per hosted zone | 10,000 (soft) |
| Health checks per account | 200 (soft) |
| Child health checks per calculated check | 255 |
| Records returned by multivalue answer | 8 |
| Weighted record weight range | 0–255 |
| Geoproximity bias range | −99 to +99 |
| Health check interval | 30s standard / 10s fast |
| Health check failure threshold | 1–10, default 3 |
| Healthy-checker threshold | >18% |
| Resolver packets per second per ENI | 1024 (hard) |
| VPC Resolver address | `VPC base + 2`, and `169.254.169.253` |
| CloudFront ALIAS hosted zone ID | `Z2FDTNDATAQYW2` (global constant) |

**Gotcha:** Route 53's control plane for *write* operations (`change-resource-record-sets`, health check creation) is hosted in **us-east-1** (for public zones, the opt-in **accelerated recovery** option, 2025-11, targets restoring record changes via us-west-2 within about 60 minutes). The data plane (answering queries) is globally distributed and designed for 100% availability, but during a us-east-1 control-plane event you may be unable to *change* records — including the record change you were planning to use as your manual failover mechanism.

Any DR runbook whose first step is "update the Route 53 record" has an undeclared dependency on us-east-1 and must be paired with an automatic, pre-configured health-check-driven failover that requires no API call at incident time.
