# Deep Dive: Advanced AWS Networking — Transit Gateway & PrivateLink

> **Prerequisite:** this file assumes
> `03-cloud-aws/deep-dives/vpc-routing-peering.deep-dive.md` — route table longest-prefix
> evaluation, the immutable `local` route, why VPC peering is non-transitive, and the basic
> Gateway-vs-Interface endpoint distinction. Nothing here repeats that material. This file is
> about what you need once the topology outgrows peering: TGW route table design, appliance
> mode, cross-region, PrivateLink as a *product* you expose, and the DX/VPN decision.

---

## Table of Contents

- [Attachment Types and What Each Implies](#attachment-types-and-what-each-implies)
- [TGW Route Tables: Association vs Propagation](#tgw-route-tables-association-vs-propagation)
- [Segmentation Patterns](#segmentation-patterns)
- [The N² Problem, Quantified](#the-n-problem-quantified)
- [Appliance Mode and Stateful Inspection](#appliance-mode-and-stateful-inspection)
- [Cross-Region TGW Peering](#cross-region-tgw-peering)
- [VPC Endpoints: Gateway vs Interface, In Depth](#vpc-endpoints-gateway-vs-interface-in-depth)
- [PrivateLink: Exposing Your Own Service](#privatelink-exposing-your-own-service)
- [Direct Connect vs Site-to-Site VPN](#direct-connect-vs-site-to-site-vpn)
- [Worked Example: 20 VPCs, TGW vs Full Mesh](#worked-example-20-vpcs-tgw-vs-full-mesh)
- [Operational Reference](#operational-reference)

---

## Attachment Types and What Each Implies

A Transit Gateway is a regional virtual router. Everything connects to it as an **attachment**, and the attachment type determines both the data path and the routing semantics.

| Attachment type | What it connects | Notable mechanics |
|---|---|---|
| **VPC** | One VPC, via one subnet **per AZ** you choose | TGW creates an ENI in each chosen subnet. Resources in an AZ with **no** attachment subnet cannot reach the TGW. |
| **VPN** | Site-to-Site VPN (IPsec) | Two tunnels per connection; supports BGP (dynamic) or static. ECMP across tunnels possible. |
| **Direct Connect Gateway** | One or more DX private VIFs | The DXGW is the intermediary; a DXGW can associate with up to 6 TGWs. |
| **TGW Peering** | Another TGW, same or different region/account | **Static routes only** — no propagation, no BGP. |
| **Connect** | GRE tunnel over a VPC or DX attachment to a third-party virtual appliance | Enables BGP with SD-WAN appliances; up to 4 Connect peers per Connect attachment, one GRE tunnel each (5 Gbps per peer). |

### The VPC attachment subnet rule

```
VPC 10.20.0.0/16, 3 AZs
  az-a: subnet-tgw-a (10.20.250.0/28)   <- TGW ENI created here
  az-b: subnet-tgw-b (10.20.250.16/28)  <- TGW ENI created here
  az-c: (no attachment subnet)          <- NO TGW ENI

Instance in az-c sends to 10.30.0.0/16 via TGW:
  the subnet route points at the TGW, but az-c has no TGW ENI, so the
  packet is not forwarded: only resources in an AZ with an attachment
  subnet can reach the TGW. This is behind "it works from two of our
  three AZs" tickets.
```

**Best practice is boring and absolute:** create a dedicated `/28` TGW attachment subnet in **every** AZ the VPC uses. They cost nothing, and the alternative is that workloads in that AZ cannot reach the TGW at all.

```bash
aws ec2 create-transit-gateway-vpc-attachment \
  --transit-gateway-id tgw-0a1b2c3d4e5f \
  --vpc-id vpc-0prod1 \
  --subnet-ids subnet-tgw-a subnet-tgw-b subnet-tgw-c \
  --options "DnsSupport=enable,Ipv6Support=disable,ApplianceModeSupport=disable" \
  --tag-specifications 'ResourceType=transit-gateway-attachment,Tags=[{Key=Name,Value=prod-app-a}]'
```

**Gotcha:** a VPC attachment's subnet list is editable *after* creation (you can add an AZ later), but the TGW ENI's IP address in each subnet is permanent for the life of the attachment. Security groups do **not** apply to TGW ENIs; NACLs on the attachment subnet **do**.

A restrictive NACL on a TGW attachment subnet silently drops transit traffic and is invisible in VPC Flow Logs at the instance level — check flow logs on the **attachment ENI**, not the instance.

---

## TGW Route Tables: Association vs Propagation

These two words are the entire TGW mental model and they are routinely conflated.

| | **Association** | **Propagation** |
|---|---|---|
| Question it answers | "When traffic *arrives from* this attachment, **which route table does the TGW consult**?" | "Should this attachment's CIDRs be **advertised into** that route table?" |
| Cardinality | One attachment → **exactly one** route table | One attachment → **many** route tables |
| Direction | Ingress lookup | Reachability advertisement |
| Alternative | None | Static routes (`create-transit-gateway-route`) |

```
                      +------------------------------------------+
                      |            Transit Gateway               |
  VPC-A attach -------|-- associated with --> RT-SPOKE            |
                      |                        routes: 10.99/16   |
  VPC-B attach -------|-- associated with --> RT-SPOKE            |
                      |                                           |
  Shared attach ------|-- associated with --> RT-SHARED           |
                      |                        routes: 10.1/16,   |
                      |                                10.2/16    |
                      +------------------------------------------+

VPC-A and VPC-B both ASSOCIATE with RT-SPOKE, which contains ONLY the
shared-services route -> A and B can reach shared, but NOT each other.
Shared ASSOCIATES with RT-SHARED, which has routes to both spokes
-> shared can reach and reply to both.
```

> **Key insight:** segmentation in a TGW is implemented **entirely by which route table an attachment is associated with and what is propagated into it**. Security groups and NACLs are a second, independent layer. If you want VPC-A and VPC-B isolated, you achieve it by *not propagating* them into a shared route table — not by writing deny rules. A route that does not exist cannot be bypassed by a misconfigured SG.

```bash
# Association: one per attachment
aws ec2 associate-transit-gateway-route-table \
  --transit-gateway-route-table-id tgw-rtb-spoke \
  --transit-gateway-attachment-id tgw-attach-vpcA

# Propagation: advertise VPC-A's CIDR into the shared RT (but not into RT-SPOKE)
aws ec2 enable-transit-gateway-route-table-propagation \
  --transit-gateway-route-table-id tgw-rtb-shared \
  --transit-gateway-attachment-id tgw-attach-vpcA

# Static route: required for TGW peering and for default-route steering
aws ec2 create-transit-gateway-route \
  --transit-gateway-route-table-id tgw-rtb-spoke \
  --destination-cidr-block 0.0.0.0/0 \
  --transit-gateway-attachment-id tgw-attach-egress

# Blackhole a CIDR explicitly
aws ec2 create-transit-gateway-route \
  --transit-gateway-route-table-id tgw-rtb-spoke \
  --destination-cidr-block 10.77.0.0/16 --blackhole
```

### Propagation vs static — when to use which

| Use propagation when | Use static routes when |
|---|---|
| The attachment's CIDRs may change (secondary CIDR added later) | The target is a **TGW peering attachment** (propagation is unsupported) |
| You want automatic reachability as VPCs are added | You are steering a **default route** (`0.0.0.0/0`) to an egress or inspection VPC |
| Standard spoke-to-hub reachability | You need a **more specific** override of a propagated route |
| | You want a **blackhole** |

### Route evaluation inside the TGW

Longest-prefix match, then this tiebreak order for equal prefixes:

1. Static (blackhole counts as static)
2. Propagated from a **VPC** attachment
3. Propagated from a **Direct Connect Gateway** attachment
4. Propagated from a **VPN / Connect** attachment

**Gotcha:** the two commands above are independent, and neither one implies the other. Attaching a VPC *does* enable propagation into the TGW's **default** route table if default propagation is on — which is why the very first thing to do on a new TGW is turn both defaults **off**:

```bash
aws ec2 create-transit-gateway \
  --description "prod hub" \
  --options "DefaultRouteTableAssociation=disable,DefaultRouteTablePropagation=disable,AutoAcceptSharedAttachments=disable,DnsSupport=enable,VpnEcmpSupport=enable,AmazonSideAsn=64512"
```

Leaving `DefaultRouteTableAssociation=enable` means every new attachment joins one flat any-to-any route table. Your carefully designed segmentation exists in the console and is bypassed by every VPC anyone attaches afterwards.

---

## Segmentation Patterns

### Pattern 1 — Flat (anti-pattern beyond a lab)

One route table, everything associated and propagated. Any VPC reaches any VPC. Equivalent to a full mesh with none of the explicitness.

### Pattern 2 — Hub-and-spoke (the default correct answer)

```
RT-SPOKE   associated: all workload VPCs
           routes:     0.0.0.0/0 -> egress attach (static)
                       10.99.0.0/16 -> shared attach (propagated)
           NOT present: any other spoke CIDR

RT-SHARED  associated: shared-services VPC, egress VPC
           routes:     all spoke CIDRs (propagated)
```

Spokes talk to shared services and the internet. Spokes cannot talk to each other. This is the structure the landing-zone deep dive assumes — see `03-cloud-aws/deep-dives/multi-account-landing-zone-design.deep-dive.md`.

### Pattern 3 — Environment isolation

```
RT-PROD      associated: prod VPCs      propagated into: prod VPCs + shared
RT-NONPROD   associated: dev/stg VPCs   propagated into: dev/stg VPCs + shared
RT-SHARED    associated: shared         propagated into: everything
```

Prod and non-prod are mutually unreachable at the routing layer. A developer cannot accidentally point a staging service at a production database because **there is no route**, regardless of security group content.

### Pattern 4 — Centralised inspection

```
RT-SPOKE       0.0.0.0/0 -> inspection attach   (static)
RT-INSPECTION  <all spoke CIDRs>                (propagated)
               0.0.0.0/0 -> egress attach       (static)
```

Every packet between any two spokes, and every packet to the internet, transits a firewall VPC. Requires appliance mode (next section).

**Gotcha:** a spoke's **VPC** route table and the **TGW** route table are two different things and both must be right. The VPC subnet route table needs `0.0.0.0/0 -> tgw-xxxx`; the TGW route table needs `0.0.0.0/0 -> egress attachment`. Debugging "spoke can't reach the internet" means checking both, plus the egress VPC's return route for the spoke CIDR pointing back at the TGW. Three route tables, one path.

---

## The N² Problem, Quantified

Full-mesh VPC peering requires `n(n-1)/2` connections, and — because peering is non-transitive — each VPC needs a route entry per peer in **every** subnet route table.

| VPCs | Peering connections | Route entries **per VPC route table** | Total route entries (3 RTs/VPC) |
|---|---|---|---|
| 5 | 10 | 4 | 60 |
| 10 | 45 | 9 | 270 |
| 20 | **190** | **19** | **1,140** |
| 50 | 1,225 | 49 | 7,350 |
| 100 | 4,950 | 99 | 29,700 |

The ceiling: **500 non-propagated routes per VPC route table by default** (raisable to 1,000, but with a documented caveat that network performance might be impacted). A full mesh spends one route per peer in every table, so at 50 VPCs each table already carries 49 hand-maintained routes before a single on-prem or endpoint route.

Adding one VPC to an existing full mesh of 20:

- 20 new peering connections to create and accept
- 20 × 3 = 60 route entries in existing VPCs' tables
- 20 × 3 = 60 new entries in the new VPC's tables
- **~120 route-table mutations across 21 accounts** for one VPC

Adding one VPC to a TGW:

- 1 attachment
- 1 association, 1 propagation
- **1 route in the new VPC's subnet tables** (`0.0.0.0/0` or the summarised RFC1918 supernet → TGW)

> **Key insight:** the decisive argument for TGW is not throughput or features — it is that **the operational cost of adding the Nth VPC is O(1) instead of O(N)**, and that the routing policy lives in one place you can review rather than smeared across N accounts' route tables.

### When peering is still the right answer

| Keep peering when | Because |
|---|---|
| Exactly 2–3 VPCs, stable | TGW's hourly + per-GB cost buys you nothing |
| Very high bandwidth between two VPCs | Peering has **no bandwidth limit** and **no per-GB processing fee**; TGW charges per GB and caps at 100 Gbps per VPC attachment per AZ (a single flow is further limited by EC2 to 5 Gbps outside a cluster placement group) |
| Latency-critical path | Peering is a direct fabric path; TGW adds a hop |
| Cross-account one-off (e.g. a vendor VPC) | Simpler blast radius than granting a TGW attachment |

**Gotcha:** TGW charges **per attachment-hour** *and* **per GB processed** — and a packet from spoke A to spoke B through a TGW is processed **once** (one TGW, one charge), but a packet from spoke A through an inspection VPC to spoke B is processed **twice** (A→inspection, inspection→B).

Centralised inspection silently doubles your TGW data processing bill. Model this before adopting pattern 4; see `20-finops-cost-optimization`.

---

## Appliance Mode and Stateful Inspection

### The problem

A stateful firewall must see **both directions of a flow on the same appliance instance**. By default, a TGW makes an independent AZ-affinity decision per direction:

```
WITHOUT appliance mode:

  Spoke-A (az-a)  --> TGW --> Inspection VPC, az-a appliance --> Spoke-B (az-b)
  Spoke-B (az-b)  --> TGW --> Inspection VPC, az-b appliance --> Spoke-A (az-a)
                                    ^^^^^^^^^^^^^^^^^^^^^^^
                           Different appliance. It never saw the SYN.
                           -> drops the SYN/ACK as an out-of-state packet.

  Symptom: TCP handshakes fail intermittently; ICMP works fine;
           "it works when both instances happen to be in the same AZ".
```

### The fix

```bash
aws ec2 modify-transit-gateway-vpc-attachment \
  --transit-gateway-attachment-id tgw-attach-inspection \
  --options ApplianceModeSupport=enable
```

With appliance mode enabled **on the inspection VPC's attachment**, the TGW hashes the 5-tuple and pins **both directions of a flow to the same AZ** for the life of the flow.

| | Appliance mode OFF (default) | Appliance mode ON |
|---|---|---|
| AZ selection | Per-direction, prefers source AZ | Symmetric, 5-tuple hashed, flow-sticky |
| Stateful appliances | Break intermittently | Work |
| Cross-AZ traffic | Minimised | May increase (flow pinned to the hashed AZ) |
| Enable it on | n/a | **The appliance/inspection VPC attachment only**, not the spokes |

### Where it belongs in the topology

```
Spoke VPCs
   | 0.0.0.0/0 and inter-spoke traffic -> TGW
   v
TGW  RT-SPOKE: 0.0.0.0/0 -> tgw-attach-inspection (static)
   |
   v
Inspection VPC  [appliance mode ON]
   GWLB endpoints -> Gateway Load Balancer -> firewall fleet (Palo Alto / Fortinet /
                                              AWS Network Firewall)
   |
   v
TGW  RT-INSPECTION: spoke CIDRs (propagated), 0.0.0.0/0 -> tgw-attach-egress
   |
   v
Egress VPC (NAT GW + IGW)
```

**Gotcha:** appliance mode is a property of a **VPC attachment**, and enabling it on the *spoke* attachments instead of the inspection attachment does nothing useful while adding cross-AZ charges. The symptom of getting this wrong is the same as not enabling it at all — intermittent TCP failures that correlate with AZ placement and therefore look random.

Confirm with `describe-transit-gateway-vpc-attachments --query 'TransitGatewayVpcAttachments[].{Id:TransitGatewayAttachmentId,Appliance:Options.ApplianceModeSupport}'`.

---

## Cross-Region TGW Peering

```bash
aws ec2 create-transit-gateway-peering-attachment \
  --transit-gateway-id tgw-euw1-hub \
  --peer-transit-gateway-id tgw-use1-hub \
  --peer-account-id 111122223333 \
  --peer-region us-east-1

# In the accepter region:
aws ec2 accept-transit-gateway-peering-attachment \
  --transit-gateway-attachment-id tgw-attach-peer-xyz

# Static routes are MANDATORY on both sides:
aws ec2 create-transit-gateway-route \
  --transit-gateway-route-table-id tgw-rtb-euw1-spoke \
  --destination-cidr-block 10.100.0.0/16 \
  --transit-gateway-attachment-id tgw-attach-peer-xyz
```

| Property | Value |
|---|---|
| Encryption | Automatic over the AWS global backbone (AES-256) |
| Routing | **Static only** — no propagation, no BGP |
| Transitivity | **Not transitive** — TGW-A↔TGW-B and TGW-B↔TGW-C does *not* give A↔C |
| Multicast | Not supported over peering |
| Bandwidth | Up to 100 Gbps per available AZ |
| Cost | Attachment-hours on both sides + inter-region data transfer |
| Same-region peering | Supported (e.g. to join two TGWs in different accounts) |

> **Key insight:** TGW peering reintroduces the non-transitivity you adopted TGW to escape, one level up. A 4-region mesh needs 6 TGW peerings and static routes maintained in both directions of each. For multi-region designs, Cloud WAN exists specifically to replace hand-maintained TGW peering meshes with a policy document — worth evaluating once you pass ~3 regions.

**Gotcha:** overlapping CIDRs across regions make peering useless — there is no NAT inside a TGW. A global IP address plan (one non-overlapping supernet per region, allocated through IPAM) must exist **before** the first cross-region peering, not after.

Retrofitting a re-IP onto running production is the most expensive networking remediation there is.

---

## VPC Endpoints: Gateway vs Interface, In Depth

| | **Gateway endpoint** | **Interface endpoint (PrivateLink)** |
|---|---|---|
| Services | **S3 and DynamoDB only** | 100+ AWS services, Marketplace services, your own services |
| Mechanism | Route table entry → managed **prefix list** | **ENI with a private IP** in each chosen subnet |
| Hourly cost | **$0.00** | ~$0.01/hr **per AZ per endpoint** (~$7.30/mo per AZ) |
| Data cost | **$0.00** | ~$0.01/GB processed |
| Cross-VPC / cross-region reachable | **No** — route-table scoped to the VPC; not usable over peering, VPN, DX or TGW | **Yes** — it's an IP in your VPC, reachable from anywhere routed to it |
| On-prem reachable | No | **Yes** via DX/VPN |
| DNS | No change; route table transparently redirects | Private DNS overrides the public service name, or use the endpoint-specific DNS name |
| Security groups | N/A | **Yes** — the ENI has SGs |
| Policy | Endpoint policy | Endpoint policy |
| Scales with | Nothing to scale | 10 Gbps per AZ, scales automatically up to 100 Gbps |

### Gateway endpoint

```bash
aws ec2 create-vpc-endpoint \
  --vpc-id vpc-0prod1 --vpc-endpoint-type Gateway \
  --service-name com.amazonaws.eu-west-1.s3 \
  --route-table-ids rtb-priv-a rtb-priv-b rtb-priv-c \
  --policy-document file://s3-endpoint-policy.json
```

What it actually adds to the route table:

```
Destination                 Target
pl-6da54004 (com.amazonaws.eu-west-1.s3)    vpce-0abc123
```

Longest-prefix match applies: the prefix list expands to S3's actual public CIDRs, which are far more specific than `0.0.0.0/0`, so S3 traffic takes the endpoint and everything else still goes to the NAT Gateway.

> **Key insight:** a Gateway endpoint is **free in both dimensions** and removes S3/DynamoDB traffic from the NAT Gateway, where it was costing $0.045/GB processing plus the data transfer. For any workload moving meaningful volume to S3 from private subnets, this is the single highest-ROI line of Terraform in an AWS account. It takes about 90 seconds to add.

### S3 Gateway vs S3 Interface endpoint

Since 2021, S3 also supports **interface** endpoints. They are not a replacement:

| | S3 Gateway endpoint | S3 Interface endpoint |
|---|---|---|
| Cost | Free | Hourly + per-GB |
| Reachable from on-prem / peered VPC | No | Yes |
| DNS | Public S3 name, route-redirected | Private DNS or `bucket.vpce-xxx-yyy.s3.eu-west-1.vpce.amazonaws.com` |
| Use when | Traffic originates **inside this VPC** | Traffic originates on-prem or in another VPC via TGW/DX |

The common production answer is **both**: a gateway endpoint for in-VPC traffic (free), an interface endpoint only in the VPC that needs to serve on-prem.

### Endpoint policies

An endpoint policy is a resource policy evaluated **in addition to** IAM and the bucket policy. It cannot grant; it only restricts what can pass through the endpoint.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowOnlyOurBuckets",
    "Effect": "Allow",
    "Principal": "*",
    "Action": ["s3:GetObject", "s3:PutObject", "s3:ListBucket"],
    "Resource": [
      "arn:aws:s3:::acme-prod-data",
      "arn:aws:s3:::acme-prod-data/*"
    ],
    "Condition": {
      "StringEquals": { "aws:PrincipalOrgID": "o-abc123def4" }
    }
  }]
}
```

This is the mechanism for **data-exfiltration prevention**: combine an S3 endpoint policy restricting `aws:ResourceOrgID` (or an explicit bucket list) with an SCP denying `s3:*` unless `aws:sourceVpce` matches your endpoint. The result is that credentials stolen from an EC2 instance cannot be used to write to an attacker's bucket, because the only network path to S3 is an endpoint that refuses non-org buckets.

See `03-cloud-aws/deep-dives/iam-policy-evaluation.deep-dive.md` for how the layers combine.

```json
// SCP companion — deny S3 access that does not come through our endpoints
{
  "Effect": "Deny",
  "Action": "s3:*",
  "Resource": "*",
  "Condition": {
    "StringNotEquals": { "aws:sourceVpce": ["vpce-0abc123", "vpce-0def456"] },
    "Bool": { "aws:ViaAWSService": "false" }
  }
}
```

### Centralised interface endpoints

Interface endpoints at ~$7.30/AZ/month × 3 AZs × 20 VPCs × 10 services = **$4,380/month** in hourly charges alone. The fix is to put them in one shared-services VPC and reach them over the TGW.

```
Shared Services VPC
  vpce-ssm, vpce-ssmmessages, vpce-ec2messages, vpce-ecr-api, vpce-ecr-dkr,
  vpce-logs, vpce-sts, vpce-kms, vpce-secretsmanager   (3 AZs each)
  Private DNS: DISABLED on the endpoints
  Route 53 private hosted zones: one per service name, ALIAS -> endpoint DNS,
                                 associated with every spoke VPC
       ^
       | TGW
       |
  Spoke VPCs (no endpoints of their own)
```

```bash
# Disable the endpoint's own private DNS so you can control resolution centrally
aws ec2 modify-vpc-endpoint --vpc-endpoint-id vpce-0abc --no-private-dns-enabled

# One PHZ per service, associated with every spoke
aws route53 create-hosted-zone --name ssm.eu-west-1.amazonaws.com \
  --vpc VPCRegion=eu-west-1,VPCId=vpc-shared --caller-reference "ssm-$(date +%s)" \
  --hosted-zone-config PrivateZone=true
```

20 VPCs × 10 services goes from 600 endpoint-AZs to 30. See the Route 53 deep dive for the cross-account PHZ association handshake.

**Gotcha:** centralising endpoints trades $4,000/month for **TGW per-GB processing on all of that traffic** plus a shared-fate dependency — the shared VPC's endpoints going down takes SSM, ECR pulls and CloudWatch Logs offline for all 20 VPCs simultaneously.

Run the arithmetic on your actual GB volume; for high-throughput ECR pulls the TGW processing fee can exceed the endpoint hourly savings.

---

## PrivateLink: Exposing Your Own Service

This is the part of PrivateLink that is not "an AWS service endpoint" — you publish *your* service and consumers create interface endpoints to it.

```
   PROVIDER ACCOUNT                        |        CONSUMER ACCOUNT
                                           |
  +------------------------------+         |      +----------------------+
  | VPC 10.50.0.0/16             |         |      | VPC 10.60.0.0/16     |
  |                              |         |      |                      |
  |  NLB (internal)              |         |      |  Interface endpoint  |
  |    |                         |         |      |    ENI 10.60.3.41    |
  |    +-- targets: app fleet    |         |      |    ENI 10.60.4.41    |
  |                              |         |      |         ^            |
  |  VPC Endpoint Service        |<--------+------+---------+            |
  |  com.amazonaws.vpce.eu-west-1|  PrivateLink   |  app connects to     |
  |  .vpce-svc-0a1b2c3d4e        |  (AWS fabric)  |  10.60.3.41:443      |
  +------------------------------+         |      +----------------------+

  NO peering. NO TGW. NO route exchange. CIDRs MAY OVERLAP.
```

> **Key insight:** PrivateLink is **unidirectional and NAT'd**. The consumer initiates; the provider sees the traffic arriving from the NLB, not from the consumer's VPC.
>
> Because no routes are exchanged, the two VPCs can use **identical, overlapping CIDR blocks** — which is exactly why SaaS vendors use PrivateLink rather than peering to reach thousands of customer VPCs.

### Provider side

```bash
# 1. Internal NLB (or GWLB) fronting your service
aws elbv2 create-load-balancer --name svc-nlb --type network --scheme internal \
  --subnets subnet-a subnet-b subnet-c

# 2. Publish it as an endpoint service
aws ec2 create-vpc-endpoint-service-configuration \
  --network-load-balancer-arns arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/net/svc-nlb/abc \
  --acceptance-required \
  --supported-ip-address-types ipv4

# 3. Whitelist who may even SEE/connect to the service
aws ec2 modify-vpc-endpoint-service-permissions \
  --service-id vpce-svc-0a1b2c3d4e \
  --add-allowed-principals arn:aws:iam::444455556666:root \
                           arn:aws:iam::777788889999:role/AppRole

# 4. Optional: a private DNS name you own, verified by TXT record
aws ec2 modify-vpc-endpoint-service-configuration \
  --service-id vpce-svc-0a1b2c3d4e \
  --private-dns-name api.partner.example.com
```

### Consumer side

```bash
aws ec2 create-vpc-endpoint --vpc-endpoint-type Interface \
  --vpc-id vpc-0consumer \
  --service-name com.amazonaws.vpce.eu-west-1.vpce-svc-0a1b2c3d4e \
  --subnet-ids subnet-c1 subnet-c2 \
  --security-group-ids sg-allow-443 \
  --private-dns-enabled
```

### Seeing the real client IP

Because PrivateLink NATs, the provider's NLB sees the endpoint, not the client. Two options:

| Option | Mechanism | Caveat |
|---|---|---|
| **Proxy protocol v2** | NLB prepends a TLV header containing the **VPC endpoint ID** | Application must parse PPv2 |
| **TLS listener with client certs** | Identity at the application layer | Separate PKI to run |

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn $TG --attributes Key=proxy_protocol_v2.enabled,Value=true
```

The PPv2 custom TLV (type `0xEA`, subtype `0x01`) carries the `vpce-id`, which is how a multi-tenant SaaS provider attributes a request to a specific customer endpoint.

| PrivateLink limit | Value |
|---|---|
| Endpoint services per account per region | 50 (soft) |
| Endpoint connections per service | 50 (soft, raisable to thousands) |
| Allowed principals per service | 10,000 |
| Bandwidth per endpoint ENI | 10 Gbps baseline, bursts to 100 Gbps |
| Supported LB types for the service | NLB, GWLB (**not ALB** directly) |

**Gotcha:** you cannot put an **ALB** behind a VPC endpoint service. The documented workaround is an NLB with the ALB registered as an `alb` target type — which works, but you now pay for two load balancers, you lose the client IP twice over, and NLB health checks only verify the ALB is reachable, not that any target behind it is healthy.

Budget for the extra hop and the diminished health signal before promising an L7-routed service over PrivateLink.

---

## Direct Connect vs Site-to-Site VPN

| | **Site-to-Site VPN** | **Direct Connect (DX)** |
|---|---|---|
| Medium | IPsec over the public internet | Dedicated physical circuit to an AWS DX location |
| Provisioning time | **Minutes** | **Weeks to months** (cross-connect, carrier, LOA-CFA) |
| Bandwidth | **1.25 Gbps per standard tunnel** (up to 5 Gbps for large-bandwidth tunnels); ECMP across tunnels on TGW | 1 / 10 / 100 / 400 Gbps dedicated; 50 Mbps–25 Gbps hosted |
| Latency | Internet-variable | Consistent, low |
| Jitter | High | Low |
| Encryption | Always (IPsec) | **None by default** — add MACsec (hardware) or IPsec VPN over DX |
| Data transfer out | Standard internet egress rates (~$0.09/GB) | **$0.02–0.05/GB** depending on location |
| Monthly fixed | ~$36/connection + data | Port-hours (1 Gbps ≈ $220/mo) + cross-connect + carrier |
| SLA | 99.95% per VPN connection | 95% single connection; 99.9% with one connection at each of 2 locations; **99.99%** with 2 connections in each of 2 locations |
| Resilience | 2 tunnels built in | Single DX is a **SPOF** — needs a second link |

### The standard production topology

```
On-prem DC
  |-- DX primary   (10 Gbps, DX location A) ---> DXGW ---> TGW
  |-- DX secondary (10 Gbps, DX location B) ---> DXGW ---> TGW
  |-- S2S VPN backup (over internet)        --------------> TGW
```

BGP path selection drives failover:

| Preference signal | Effect |
|---|---|
| Longest prefix match | Wins over everything — advertise a more specific prefix on the preferred path |
| AWS local preference community `7224:7300` | High — preferred |
| `7224:7200` | Medium |
| `7224:7100` | Low |
| AS_PATH length | Shorter wins (prepend on the backup to deprioritise it) |
| DX vs VPN | **DX is always preferred over VPN** for the same prefix |

> **Key insight:** "DX is always preferred over VPN for the same prefix" is a hard AWS rule, not a BGP convention. You cannot make a VPN the primary path over an active DX by any amount of AS prepending. If you need the VPN to take over, the DX BGP session must actually go down — which is why DX failover testing means administratively shutting the BGP session, not pulling a cable.

### Virtual interface types

| VIF | Reaches | Notes |
|---|---|---|
| **Private VIF** | One VPC (via VGW) or many (via DXGW) | The normal choice |
| **Transit VIF** | A **TGW** via DXGW | Required for DX→TGW; up to 4 per dedicated connection, a hosted connection carries a single VIF of any type |
| **Public VIF** | AWS public endpoints (S3, DynamoDB public IPs) over DX | Advertises your public prefixes to AWS |

| DX limit | Value |
|---|---|
| Routes advertised from on-prem over a private/transit VIF | **100** default, up to 1,000 with prefix controls |
| Prefixes AWS advertises to on-prem per TGW (transit VIF, IPv4+IPv6) | 200 |
| VPCs (virtual private gateways) per DXGW (private VIF) | 20 |
| TGWs per DXGW (transit VIF) | 6 |
| Transit VIFs per dedicated connection | 4 |
| BGP ASN | 64512–65534 private, or your public ASN |

**Gotcha:** the **default 100-route advertisement limit** is the most common DX production incident. On-prem advertises 101 prefixes, the BGP session is **torn down entirely** — not truncated — and the whole hybrid link goes dark.

The fix is route summarisation on the customer router before it reaches the AWS peering, which must be designed in up front because discovering it means an outage. Monitor advertised prefix count as a first-class metric, not the BGP session state alone.

---

## Worked Example: 20 VPCs, TGW vs Full Mesh

### The requirement

| Item | Value |
|---|---|
| VPCs | 20 — 12 prod, 6 non-prod, 1 shared services, 1 egress |
| Accounts | 15 (some accounts own 2 VPCs) |
| Region | eu-west-1, 3 AZs, all VPCs span all 3 |
| Connectivity needed | Every VPC ↔ shared services; prod ↔ prod; non-prod ↔ non-prod; **prod ⊥ non-prod**; all → internet via central egress |
| On-prem | 2× 10 Gbps DX + VPN backup |
| Inter-VPC traffic | 40 TB/month |
| Internet egress | 15 TB/month |

### IP plan

```
Supernet              10.0.0.0/12   (10.0.0.0 - 10.15.255.255)
  Prod VPCs           10.0.0.0/16 .. 10.11.0.0/16     (12 x /16)
  Non-prod VPCs       10.12.0.0/18 .. 10.13.64.0/18   (6 x /18)
  Shared services     10.14.0.0/16
  Egress              10.15.0.0/16
TGW attachment subnets: x.x.250.0/28, .16/28, .32/28 in every VPC
```

A single summarised route — `10.0.0.0/12 → tgw` — covers everything in each spoke's subnet route table.

### TGW route table design

```
tgw-0hub  (ASN 64512, DefaultRouteTableAssociation=disable,
                      DefaultRouteTablePropagation=disable)

+------------------+-----------------------------+----------------------------------+
| Route table      | ASSOCIATED attachments      | ROUTES                           |
+------------------+-----------------------------+----------------------------------+
| RT-PROD          | 12 prod VPC attachments     | 10.0.0.0/16 .. 10.11.0.0/16      |
|                  |                             |   (propagated, 12 prod VPCs)     |
|                  |                             | 10.14.0.0/16 (prop, shared)      |
|                  |                             | 192.168.0.0/16 (prop, DXGW)      |
|                  |                             | 0.0.0.0/0 -> egress (STATIC)     |
|                  |                             | 10.12.0.0/15 -> BLACKHOLE        |
+------------------+-----------------------------+----------------------------------+
| RT-NONPROD       | 6 non-prod VPC attachments  | 10.12.0.0/18 .. 10.13.64.0/18    |
|                  |                             |   (propagated, 6 nonprod VPCs)   |
|                  |                             | 10.14.0.0/16 (prop, shared)      |
|                  |                             | 0.0.0.0/0 -> egress (STATIC)     |
|                  |                             | 10.0.0.0/13 -> BLACKHOLE         |
|                  |                             | 10.8.0.0/14 -> BLACKHOLE         |
+------------------+-----------------------------+----------------------------------+
| RT-SHARED        | shared-services attachment  | 10.0.0.0/12 (prop, all 18 spokes)|
|                  |                             | 192.168.0.0/16 (prop, DXGW)      |
|                  |                             | 0.0.0.0/0 -> egress (STATIC)     |
+------------------+-----------------------------+----------------------------------+
| RT-EGRESS        | egress VPC attachment       | 10.0.0.0/12 (prop, all spokes)   |
+------------------+-----------------------------+----------------------------------+
| RT-ONPREM        | DXGW attachment, VPN attach | 10.0.0.0/16 .. 10.11.0.0/16 prod |
|                  |                             | 10.14.0.0/16 (prop, shared)      |
|                  |                             | NOT non-prod -> on-prem can't    |
|                  |                             | reach dev/staging                |
+------------------+-----------------------------+----------------------------------+
```

The explicit **blackhole** routes only catch traffic that nothing more specific matches: longest prefix wins before static-over-propagated is considered. If someone later propagates a non-prod VPC into `RT-PROD`, its `/18` beats the `10.12.0.0/15` blackhole. To survive that, add a static blackhole per non-prod `/18` (static beats propagated for the same prefix) and review propagations.

```hcl
locals {
  prod_vpcs = { for k, v in var.vpcs : k => v if v.env == "prod" }
}

resource "aws_ec2_transit_gateway_route_table_association" "prod" {
  for_each                       = local.prod_vpcs
  transit_gateway_attachment_id  = aws_ec2_transit_gateway_vpc_attachment.this[each.key].id
  transit_gateway_route_table_id = aws_ec2_transit_gateway_route_table.prod.id
}

resource "aws_ec2_transit_gateway_route_table_propagation" "prod_into_prod" {
  for_each                       = local.prod_vpcs
  transit_gateway_attachment_id  = aws_ec2_transit_gateway_vpc_attachment.this[each.key].id
  transit_gateway_route_table_id = aws_ec2_transit_gateway_route_table.prod.id
}

resource "aws_ec2_transit_gateway_route" "prod_blackhole_nonprod" {
  destination_cidr_block         = "10.12.0.0/15"
  blackhole                      = true
  transit_gateway_route_table_id = aws_ec2_transit_gateway_route_table.prod.id
}
```

(See `04-terraform-terragrunt` for the module-versioning and cross-account patterns this sits inside.)

### Cost comparison

**Option A — Transit Gateway**

| Line item | Calculation | Monthly |
|---|---|---|
| VPC attachments | 20 × $0.05/hr × 730 | $730.00 |
| DXGW (transit VIF) attachment | 1 × $0.05/hr × 730 | $36.50 |
| VPN attachment (backup) | 1 × $0.05/hr × 730 | $36.50 |
| Data processing — inter-VPC | 40,000 GB × $0.02 | $800.00 |
| Data processing — egress via TGW | 15,000 GB × $0.02 | $300.00 |
| NAT Gateway (3 AZs, central) | 3 × $0.045/hr × 730 | $98.55 |
| NAT processing | 15,000 GB × $0.045 | $675.00 |
| **TGW subtotal** | | **$2,676.55** |

**Option B — Full-mesh VPC peering** (for inter-VPC only; egress and on-prem still need separate solutions)

| Line item | Calculation | Monthly |
|---|---|---|
| Peering connections | 190 × $0.00 | **$0.00** |
| Inter-AZ data transfer (same-region peering) | 40,000 GB × $0.01 each direction ≈ $0.02/GB round | $800.00 |
| Per-VPC NAT Gateways (no central egress possible without TGW) | 20 VPCs × 3 AZ × $0.045 × 730 | $1,971.00 |
| NAT processing | 15,000 GB × $0.045 | $675.00 |
| DX: VGW per VPC (a DXGW takes 20 VGWs, so 20 VPCs leave no headroom) | one VGW and attachment to manage per VPC | — |
| **Peering subtotal (incomplete)** | | **$3,446.00+** |

> **Key insight:** full mesh looks cheaper in isolation because peering has no hourly or processing fee. It stops being cheaper the moment you account for the things peering **cannot do** — centralised egress (you now pay for 60 NAT Gateways instead of 3), centralised inspection, and DX to more than 20 VPCs on one DXGW. The honest comparison is not "TGW fee vs $0", it is "TGW fee vs the architecture you are forced into without it."

### Operational comparison

| Dimension | Full mesh (20 VPCs) | TGW |
|---|---|---|
| Connections to manage | 190 | 20 attachments |
| Route entries per VPC route table | 19 + endpoints + local | **1** (`10.0.0.0/12 → tgw`) |
| Total route entries across the estate | ~1,140 | ~60 |
| Adding VPC #21 | 20 peerings, ~120 route-table edits, 21 accounts touched | 1 attachment, 1 association, 1 propagation, 1 route |
| Removing a VPC | 20 peerings deleted, 60 stale routes to find | 1 attachment deleted |
| Segmentation (prod ⊥ non-prod) | Enforced by *not creating* peerings — but any engineer with VPC rights can create one | Enforced by TGW route tables in the network account; spoke accounts **cannot** grant themselves a route |
| Centralised inspection | Impossible | Native (appliance mode) |
| DX to all VPCs | 1 DXGW, 20 VGWs | 1 transit VIF |
| Audit question "can dev reach prod?" | Inspect 190 peerings + 60 route tables | `aws ec2 search-transit-gateway-routes` — one command |

```bash
# The audit that is one command on TGW and a project on full mesh
aws ec2 search-transit-gateway-routes \
  --transit-gateway-route-table-id tgw-rtb-nonprod \
  --filters "Name=type,Values=static,propagated" \
  --query 'Routes[].{CIDR:DestinationCidrBlock,State:State,Attach:TransitGatewayAttachments[0].ResourceId}' \
  --output table
```

Realistic output:

```
----------------------------------------------------------
|                 SearchTransitGatewayRoutes             |
+----------------+-----------+---------------------------+
|      CIDR      |   State   |          Attach           |
+----------------+-----------+---------------------------+
|  10.12.0.0/18  |  active   |  vpc-0dev1                |
|  10.12.64.0/18 |  active   |  vpc-0dev2                |
|  10.13.0.0/18  |  active   |  vpc-0stg1                |
|  10.14.0.0/16  |  active   |  vpc-0shared              |
|  0.0.0.0/0     |  active   |  vpc-0egress              |
|  10.0.0.0/13   | blackhole |  -                        |
|  10.8.0.0/14   | blackhole |  -                        |
+----------------+-----------+---------------------------+
```

No production CIDR appears. That single table is the evidence an auditor wants, and it is the entire reason to centralise routing policy.

### The break-even

Below roughly **4–5 VPCs with no central egress and no DX**, peering is cheaper and simpler. Above that, TGW's fixed cost is bought back immediately by NAT Gateway consolidation alone, and the operational argument dominates long before the financial one.

**Gotcha:** TGW is a **regional** resource and a **single logical failure domain** for every attached VPC. It is highly available within the region by design, but a routing mistake — a wrong propagation, a mis-scoped static route — has a blast radius of your entire estate rather than one peering connection.

The mitigation is treating TGW route tables as the highest-change-control-tier IaC you own: separate state file, mandatory plan review, no console access in production. See `04-terraform-terragrunt/deep-dives/drift-detection-and-remediation.deep-dive.md`.

---

## Operational Reference

```bash
# --- TGW inventory and state ---
aws ec2 describe-transit-gateways
aws ec2 describe-transit-gateway-attachments \
  --query 'TransitGatewayAttachments[].{Id:TransitGatewayAttachmentId,Type:ResourceType,Res:ResourceId,State:State}' --output table
aws ec2 get-transit-gateway-route-table-associations --transit-gateway-route-table-id tgw-rtb-prod
aws ec2 get-transit-gateway-route-table-propagations --transit-gateway-route-table-id tgw-rtb-prod
aws ec2 get-transit-gateway-attachment-propagations --transit-gateway-attachment-id tgw-attach-xyz

# --- Is there a route for this destination? ---
aws ec2 search-transit-gateway-routes --transit-gateway-route-table-id tgw-rtb-prod \
  --filters "Name=route-search.exact-match,Values=10.5.0.0/16"

# --- Path tracing (the single most useful connectivity tool) ---
aws ec2 create-network-insights-path \
  --source i-0src --destination i-0dst --destination-port 443 --protocol tcp
aws ec2 start-network-insights-analysis --network-insights-path-id nip-0abc
aws ec2 describe-network-insights-analyses --network-insights-analysis-ids nia-0abc \
  --query 'NetworkInsightsAnalyses[0].{Path:NetworkPathFound,Explain:Explanations[].ExplanationCode}'

# --- Endpoints ---
aws ec2 describe-vpc-endpoints --filters Name=vpc-id,Values=vpc-0prod1 \
  --query 'VpcEndpoints[].{Id:VpcEndpointId,Svc:ServiceName,Type:VpcEndpointType,State:State}' --output table
aws ec2 describe-vpc-endpoint-services --query 'ServiceNames' --output text | tr '\t' '\n' | grep ssm
aws ec2 describe-prefix-lists --filters Name=prefix-list-name,Values='*s3*'

# --- PrivateLink service side ---
aws ec2 describe-vpc-endpoint-connections --filters Name=service-id,Values=vpce-svc-0a1b
aws ec2 accept-vpc-endpoint-connections --service-id vpce-svc-0a1b --vpc-endpoint-ids vpce-0xyz

# --- DX ---
aws directconnect describe-connections
aws directconnect describe-virtual-interfaces \
  --query 'virtualInterfaces[].{Id:virtualInterfaceId,Type:virtualInterfaceType,State:virtualInterfaceState,BGP:bgpPeers[0].bgpStatus}'
aws directconnect describe-direct-connect-gateway-associations --direct-connect-gateway-id dxgw-0abc
```

### Numbers worth memorising

| Item | Value |
|---|---|
| TGW bandwidth per VPC attachment | 100 Gbps per AZ |
| Single-flow limit (EC2) | 5 Gbps outside a cluster placement group; no per-flow TGW figure is published |
| TGW bandwidth per VPN tunnel | 1.25 Gbps (large-bandwidth: 5 Gbps) |
| TGW peering attachment bandwidth | 100 Gbps per AZ |
| TGW routes | 10,000 total across all route tables of one TGW |
| TGW attachments | 5,000 per TGW |
| TGW route tables | 20 per TGW |
| TGWs per region per account | 5 |
| TGWs a VPC can attach to | 5 (one attachment per VPC per TGW) |
| VPC route table routes | 500 default, 1,000 max |
| Interface endpoint bandwidth | 10 Gbps per AZ, scales to 100 Gbps |
| Interface endpoints per VPC | 50 (soft) |
| DX advertised routes | 100 default, up to 1,000 (session drops if exceeded) |
| DXGW ↔ VPCs / TGWs | 20 / 6 |
| TGW data processing | ~$0.02/GB |
| TGW attachment | ~$0.05/hr |
| Interface endpoint | ~$0.01/hr/AZ + ~$0.01/GB |
| Gateway endpoint | free |

**Gotcha:** `0.0.0.0/0` in a **TGW** route table does not reach the internet by itself — it reaches whatever attachment you point it at. There is no implicit internet in a Transit Gateway; the egress VPC's IGW is the only thing that touches the internet.

Engineers who read the TGW route table and see a default route frequently conclude connectivity exists when the egress VPC's return route for the spoke CIDR is missing, producing the classic one-way path where the SYN arrives and the SYN/ACK is dropped. Always verify **both** directions, and use Reachability Analyzer rather than reasoning about it.
