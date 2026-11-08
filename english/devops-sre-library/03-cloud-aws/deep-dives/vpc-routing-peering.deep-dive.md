# Deep Dive: VPC Routing & Peering

> **Scope:** the single-VPC and pairwise layer — CIDR rules, route tables and evaluation order, the
> `local` route, gateways (IGW, NAT, egress-only), SG vs NACL, VPC peering mechanics, a first look
> at Transit Gateway, VPC endpoints, VPC DNS, and how to debug "A cannot reach B". TGW route table
> design, appliance mode, PrivateLink as a product and DX/VPN are in
> [aws-networking-advanced-tgw-privatelink.deep-dive.md](aws-networking-advanced-tgw-privatelink.deep-dive.md).
> DNS strategy (private hosted zones, Resolver endpoints) is in
> [route53-and-dns-strategies.deep-dive.md](route53-and-dns-strategies.deep-dive.md). IP planning across
> accounts: [multi-account-landing-zone-design.deep-dive.md](multi-account-landing-zone-design.deep-dive.md).
> Routing theory: [bgp-and-internet-routing.deep-dive.md](../../02-networking/deep-dives/bgp-and-internet-routing.deep-dive.md).
> Tier 1 overview: [../aws.md](../aws.md) (VPC Networking).
>
> **Prices** are approximate us-east-1 list prices in USD, used to show the arithmetic — check the
> pricing page for your region.

---

## Table of Contents

- [VPC Building Blocks](#vpc-building-blocks)
- [Route Table Mechanics](#route-table-mechanics)
- [Route Evaluation Order](#route-evaluation-order)
- [The Local Route and More-Specific Routing](#the-local-route-and-more-specific-routing)
- [Internet, NAT and Egress-Only Gateways](#internet-nat-and-egress-only-gateways)
- [Security Groups vs Network ACLs](#security-groups-vs-network-acls)
- [VPC Peering: Mechanics and Non-Transitivity](#vpc-peering-mechanics-and-non-transitivity)
- [Peering Setup End to End](#peering-setup-end-to-end)
- [Transit Gateway: Hub-and-Spoke and Why It Is Transitive](#transit-gateway-hub-and-spoke-and-why-it-is-transitive)
- [Choosing a Connectivity Option](#choosing-a-connectivity-option)
- [VPC Endpoints: Gateway vs Interface](#vpc-endpoints-gateway-vs-interface)
- [DNS Inside the VPC](#dns-inside-the-vpc)
- [Worked Example: Multi-Account Shared Egress](#worked-example-multi-account-shared-egress)
- [Worked Example: Debugging an Unreachable Peered Database](#worked-example-debugging-an-unreachable-peered-database)
- [Failure Modes and Debugging Toolkit](#failure-modes-and-debugging-toolkit)
- [Interview / Review Questions](#interview--review-questions)

---

## VPC Building Blocks

| Element | Rule |
|---|---|
| VPC IPv4 CIDR | `/16` (65,536) to `/28` (16); primary set at creation |
| Secondary IPv4 CIDRs | 5 IPv4 CIDR blocks per VPC by default, primary included (adjustable to 50); some RFC 1918 combinations are restricted |
| IPv6 | Amazon-provided `/56` per VPC (or BYOIP / IPAM); `/64` per subnet |
| Subnet | Lives in exactly **one AZ**; CIDR inside a VPC CIDR; cannot span AZs |
| Reserved addresses per subnet | **5**: network (.0), VPC router (.1), DNS (.2), reserved (.3), broadcast (last) |
| Route table per subnet | Exactly one (explicit or the main route table) |

```
10.20.0.0/16 VPC
├── 10.20.0.0/22   private-a  (AZ a)   1,024 addresses, 1,019 usable
├── 10.20.4.0/22   private-b  (AZ b)
├── 10.20.8.0/22   private-c  (AZ c)
├── 10.20.100.0/24 public-a   (AZ a)   ALB, NAT GW
├── 10.20.101.0/24 public-b
├── 10.20.102.0/24 public-c
└── 10.20.250.0/28 tgw-a ... tgw-c     TGW attachment ENIs (/28 = 11 usable)

Subnet 10.20.0.0/22 reserved: 10.20.0.0, .1 (router), .2 (DNS), .3, 10.20.3.255
```

- **Public vs private subnet** — not a property of the subnet; it is whether its route table has a
  `0.0.0.0/0 → igw-` route.
- **Secondary CIDR for pods** — EKS with VPC CNI often adds `100.64.0.0/10` space for pod IPs.

**Gotcha:** the VPC CIDR can never be changed or removed if it is the primary — undersizing a VPC is
permanent. A `/24` VPC that later needs EKS forces secondary CIDRs and custom networking.

---

## Route Table Mechanics

| Route table kind | Associated with | Purpose |
|---|---|---|
| **Main** | Every subnet without an explicit association | Default — keep it private-only (no IGW route) |
| **Custom subnet** | Explicit subnet associations | Normal choice per tier (public, private, data) |
| **Gateway route table** (ingress routing, since 2019-12) | An IGW or VGW (edge association) | Steer **inbound** traffic to an appliance or GWLB endpoint before it reaches the subnet |
| **Local gateway / Outposts** | LGW | On-prem LAN for Outposts |

### Route targets

| Target prefix | Target | Typical destination |
|---|---|---|
| `local` | VPC router | VPC CIDR(s) |
| `igw-` | Internet Gateway | `0.0.0.0/0`, `::/0` from public subnets |
| `eigw-` | Egress-only IGW | `::/0` from private IPv6 subnets |
| `nat-` | NAT Gateway | `0.0.0.0/0` from private subnets |
| `pcx-` | VPC peering connection | Peer VPC CIDR |
| `tgw-` | Transit Gateway | Other VPCs, on-prem, default egress |
| `vgw-` | Virtual private gateway | On-prem via VPN/DX (propagated) |
| `vpce-` | Gateway Load Balancer endpoint | Inspection path |
| `eni-` | Network interface (appliance, NAT instance) | Middlebox routing |
| `pl-` (as destination) | Prefix list | Gateway endpoint (S3/DynamoDB) or managed lists |
| Core network ARN | Cloud WAN | Global WAN segments |

```bash
# Which route table does subnet X actually use? (falls back to main if no explicit association)
aws ec2 describe-route-tables --filters Name=association.subnet-id,Values=subnet-0abc \
  --query 'RouteTables[].Routes[]'
aws ec2 describe-route-tables --filters Name=vpc-id,Values=vpc-0abc Name=association.main,Values=true \
  --query 'RouteTables[].RouteTableId'
```

**Gotcha:** an empty result for `association.subnet-id` means the subnet uses the **main** route
table. Teams that put `0.0.0.0/0 → igw` in the main table make every new subnet public by default.

---

## Route Evaluation Order

1. **Longest prefix match** — a `/32` beats a `/24` beats `0.0.0.0/0`, regardless of creation order.
2. **Same prefix, static vs propagated** — static routes win over routes propagated from a VGW.
3. **Propagated equal prefixes (VGW)** — Direct Connect BGP routes are preferred over VPN routes;
   among VPN routes, BGP over static VPN routes.
4. **Prefix lists** — a route to a prefix list counts each of its CIDRs against the route table quota.

```
Destination        Target          Note
10.0.0.0/16        local           implicit, VPC CIDR
0.0.0.0/0          nat-0aaa        default egress
192.168.50.0/24    pcx-0bbb        peer VPC
192.168.50.10/32   eni-0ccc        more specific: wins for that one host
pl-63a5400a        vpce-0ddd       S3 gateway endpoint (prefix list for S3 in region)

Packet to 192.168.50.10 -> eni-0ccc (/32 beats /24)
Packet to 52.216.x.x (S3) -> vpce-0ddd (prefix-list CIDRs more specific than 0.0.0.0/0)
Packet to 8.8.8.8         -> nat-0aaa
```

| Quota | Default |
|---|---|
| Route tables per VPC | 200 |
| Routes per route table (non-propagated) | 500 (adjustable to 1,000) |
| BGP-propagated routes per route table | 100 |

**Gotcha:** routes whose target is deleted (NAT GW, peering, ENI) stay in the table with state
`blackhole` and silently drop traffic. `describe-route-tables` → `Routes[?State=='blackhole']` is the
first check after any infra teardown.

---

## The Local Route and More-Specific Routing

- **Always present** — the `local` route covers every VPC CIDR (including secondary CIDRs once
  added) and cannot be deleted.
- **Pre-2021 behaviour** — nothing could be more specific than `local`; subnet-to-subnet traffic
  inside a VPC could not be routed through an appliance.
- **Since 2021-08 ("more specific routing")** — you can add a route **more specific than the VPC
  CIDR**, matching a subnet's CIDR, with an ENI (appliance) or a Gateway Load Balancer endpoint as
  target; and you can change the `local` route's target to such a middlebox.

```
Before 2021-08:                             After 2021-08:
 app subnet  ── local ──> db subnet          app subnet RT:  10.20.8.0/22 -> vpce-gwlb (firewall)
 (no way to inspect east-west)               db subnet RT:   10.20.0.0/22 -> vpce-gwlb (symmetric)
                                             app -> firewall -> db, and back the same way
```

```bash
aws ec2 create-route --route-table-id rtb-app \
  --destination-cidr-block 10.20.8.0/22 --vpc-endpoint-id vpce-0gwlb
aws ec2 create-route --route-table-id rtb-db \
  --destination-cidr-block 10.20.0.0/22 --vpc-endpoint-id vpce-0gwlb
```

**Gotcha:** east-west inspection must be **symmetric** — both subnets' route tables must send the
return path through the same appliance AZ, or a stateful firewall sees half the flow and drops it.

---

## Internet, NAT and Egress-Only Gateways

```
Public subnet instance (10.20.100.15, EIP 3.3.3.3)
   └── route 0.0.0.0/0 -> igw    IGW does 1:1 NAT 10.20.100.15 <-> 3.3.3.3

Private subnet instance (10.20.0.25)
   └── route 0.0.0.0/0 -> nat-a  NAT GW (in public-a, EIP 4.4.4.4) -> igw
        many:1 PAT, source port rewritten, inbound connections impossible
```

| | **Internet Gateway** | **NAT Gateway** | **Egress-only IGW** |
|---|---|---|---|
| IP family | IPv4 + IPv6 | IPv4 (and NAT64 for IPv6-only clients) | IPv6 only |
| Direction | Both | Outbound-initiated only | Outbound-initiated only |
| Translation | 1:1 public ↔ private | Many:1 port address translation | None (IPv6 is global) |
| Scope | VPC, HA by design | **One AZ** per zonal NAT GW (regional mode, 2025-11, spans AZs) | VPC |
| Cost | Free (but public IPv4 is billed) | ~USD 0.045/h + ~USD 0.045/GB processed | Free |
| Limits | — | 5 Gbps scaling to 100 Gbps; **55,000 concurrent connections per unique destination (IP, port, protocol)** per NAT IP, up to 8 IPs | — |

- **Public IPv4 charge** — since **2024-02-01** every public IPv4 address (EIP, auto-assigned, NAT
  GW, ALB nodes) costs ~USD 0.005/h ≈ USD 3.65/month.
- **NAT GW per AZ** — a private subnet in AZ b routed to a NAT GW in AZ a pays cross-AZ transfer
  and loses egress if AZ a fails.
- **Private NAT GW** — no IGW, translates to a private IP; the standard fix for overlapping CIDRs
  reaching a shared network via TGW.
- **Port exhaustion** — `ErrorPortAllocation` metric > 0 means connections to one destination hit
  the 55,000 limit; add secondary IPs to the NAT GW or spread destinations.

### Worked numbers: what egress costs

```
3 NAT GWs (one per AZ), 730 h/month:   3 × 730 × 0.045       = USD  98.55
10 TB/month processed:                 10,000 GB × 0.045     = USD 450.00
Internet data transfer out (first tiers) ~10,000 GB × 0.09   = USD 900.00   (billed separately, IGW path too)
If 6 TB of that is S3 traffic: S3 gateway endpoint removes 6,000 × 0.045 = USD 270/month of NAT processing
(S3 in-region transfer to EC2 is free; only the NAT hop was costing money).
```

**Gotcha:** `0.0.0.0/0 → nat-` in a subnet that **contains** the NAT GW creates a loop; the NAT GW's
own subnet must route `0.0.0.0/0` to the IGW.

---

## Security Groups vs Network ACLs

| | **Security group** | **Network ACL** |
|---|---|---|
| Attached to | ENI | Subnet |
| State | **Stateful** — return traffic auto-allowed | **Stateless** — return traffic needs explicit rule |
| Rules | Allow only | Allow and Deny |
| Evaluation | All rules, union | Numbered order, first match wins, final `*` deny |
| Source types | CIDR, prefix list, **another SG** | CIDR only |
| Default quota | 60 inbound + 60 outbound rules per SG; 5 SGs per ENI (adjustable to 16) | 20 rules per direction (adjustable to 40) |
| Typical use | Primary control | Coarse subnet deny lists, compliance boundaries |

```
NACL for a private DB subnet (stateless -> both directions):
Inbound
  100  ALLOW  TCP 5432        from 10.20.0.0/20     (apps)
  200  ALLOW  TCP 1024-65535  from 0.0.0.0/0        (return traffic for DB-initiated calls, e.g. S3/KMS)
  *    DENY   all
Outbound
  100  ALLOW  TCP 1024-65535  to 10.20.0.0/20       (replies to app ephemeral ports)
  200  ALLOW  TCP 443         to 0.0.0.0/0
  *    DENY   all
Linux ephemeral range: 32768-60999; NAT GW and ELB use 1024-65535 -> allow 1024-65535.
```

- **Connection tracking** — SG tracking times out idle TCP flows (established default 432,000 s =
  5 days, but 350 s on Nitro v6 instance types; configurable per ENI since 2023). Flows allowed by `0.0.0.0/0` both directions may be
  **untracked**, so removing a rule cuts them immediately instead of letting tracked flows continue.
- **SG referencing** — works within a VPC, across **same-region** peering (including cross-account,
  `account/sg-id`), and since 2024-09 across Transit Gateway for VPCs in the same region with the
  feature enabled.

**Gotcha:** a NACL that allows inbound 443 but forgets outbound ephemeral ports breaks every
connection while looking correct in the SG view. NACL drops show as `REJECT` in flow logs on the
subnet's ENIs — with the SG apparently allowing the traffic.

---

## VPC Peering: Mechanics and Non-Transitivity

A peering connection is a direct routed link between exactly **two** VPCs (same or different
account/region), implemented in the AWS fabric — no gateway device, no single point of failure,
no bandwidth cap beyond instance limits.

- **Why non-transitive (mechanism, not rule)** — a peering connection only carries packets whose
  source and destination are inside the two peered VPCs' CIDRs. A route in A pointing C's CIDR at
  `pcx-AB` is accepted, but B never forwards it: the fabric drops traffic not destined for B.

```
VPC A <---pcx-AB---> VPC B <---pcx-BC---> VPC C
A -> C: route in A for C's CIDR via pcx-AB is pointless; pcx-AB only delivers to B's CIDR.
```

### No edge-to-edge routing

| Through the peer's… | Reachable from the other VPC? |
|---|---|
| Instances / ENIs (incl. **interface endpoints**, NLB, RDS) | Yes |
| Internet Gateway | **No** |
| NAT Gateway | **No** |
| VPN / Direct Connect (VGW) | **No** |
| **Gateway endpoint** (S3 / DynamoDB) | **No** |
| Another peering connection | **No** |

| Property | Value / rule |
|---|---|
| Overlapping CIDRs | Not allowed — even partial overlap with any CIDR of either VPC |
| Active peerings per VPC | 50 default (adjustable to 125) |
| Pending request expiry | 7 days |
| Hourly cost | None |
| Data transfer | Same AZ (by AZ ID): free since 2021-05; cross-AZ: ~USD 0.01/GB each direction; inter-region: inter-region transfer rates |
| SG references to peer SGs | Same region only |
| MTU | 9001 within a region; inter-region peering supports a lower MTU — check the current MTU table |
| DNS | `AllowDnsResolutionFromRemoteVpc` makes peer public hostnames resolve to private IPs |

> **Key insight:** "same AZ" is by **AZ ID** (`euw1-az1`), not AZ name. `eu-west-1a` in two accounts
> can be different physical AZs — map with `aws ec2 describe-availability-zones --query 'AvailabilityZones[].[ZoneName,ZoneId]'`.

**Gotcha:** a full mesh is O(n²): 10 VPCs need 45 peerings, 20 need 190, and every new VPC adds a
peering plus routes in every other VPC. Past a handful of VPCs, use TGW (quantified in the advanced
networking deep-dive).

---

## Peering Setup End to End

```bash
# 1. Requester (account A, eu-west-1) creates the request
aws ec2 create-vpc-peering-connection --vpc-id vpc-0aaa \
  --peer-vpc-id vpc-0bbb --peer-owner-id 222222222222 --peer-region eu-west-1

# 2. Accepter (account B) accepts
aws ec2 accept-vpc-peering-connection --vpc-peering-connection-id pcx-0abc

# 3. Routes on BOTH sides (every relevant route table)
aws ec2 create-route --route-table-id rtb-a-private --destination-cidr-block 10.30.0.0/16 \
  --vpc-peering-connection-id pcx-0abc
aws ec2 create-route --route-table-id rtb-b-private --destination-cidr-block 10.20.0.0/16 \
  --vpc-peering-connection-id pcx-0abc

# 4. Security group on B's database allows A's app SG (same region)
aws ec2 authorize-security-group-ingress --group-id sg-b-db \
  --ip-permissions 'IpProtocol=tcp,FromPort=5432,ToPort=5432,UserIdGroupPairs=[{GroupId=sg-a-app,UserId=111111111111,VpcPeeringConnectionId=pcx-0abc}]'

# 5. DNS: let A resolve B's public DNS hostnames to private IPs (accepter option, run in account B)
aws ec2 modify-vpc-peering-connection-options --vpc-peering-connection-id pcx-0abc \
  --accepter-peering-connection-options AllowDnsResolutionFromRemoteVpc=true
```

| Step forgotten | Symptom |
|---|---|
| Accept | Status `pending-acceptance`, then `expired` after 7 days |
| Route on one side | SYN reaches target, SYN-ACK has no route back → connect timeout |
| Route only in some subnets' tables | Works from one AZ / tier, not others |
| SG rule | Timeout (SG drops silently) |
| NACL ephemeral ports | Timeout, flow log `REJECT` |
| Private hosted zone association | Name resolves to nothing or to a public IP |

**Gotcha:** peering does not share Route 53 private hosted zones. Associate the PHZ with the peer VPC
(cross-account needs `create-vpc-association-authorization` first) or use Resolver rules.

---

## Transit Gateway: Hub-and-Spoke and Why It Is Transitive

A Transit Gateway is a regional virtual router; VPCs, VPNs, Direct Connect gateways and other TGWs
attach to it. Unlike peering, it is **transitive** — the TGW itself is the routing hop.

```
VPC A ---attachment---> TGW <---attachment--- VPC B
                          ^
                          |---attachment--- VPC C
A reaches B and C through the hub; no VPC-to-VPC relationship exists.
```

- **Route tables decide reachability** — each attachment is **associated** with exactly one TGW route
  table (where its traffic is looked up) and **propagates** its CIDRs into any number of them.
- **Segmentation** — a "prod" TGW route table with only prod and shared-services routes, a
  "nonprod" one with nonprod and shared services: prod and nonprod share a TGW but cannot reach each other.
- **VPC side** — the VPC's own route tables still need routes pointing remote CIDRs at `tgw-`.
- **Cost** — ~USD 0.05/h per attachment + ~USD 0.02/GB processed (charged on the sending attachment).
- **MTU** — 8500 bytes for VPC, DX and peering attachments; 1500 for VPN.

**Gotcha:** attaching a VPC does not connect it to anything. Without association + propagation (or
static routes) in the right TGW route table, and VPC routes back to `tgw-`, traffic black-holes. Full
design rules: [aws-networking-advanced-tgw-privatelink.deep-dive.md](aws-networking-advanced-tgw-privatelink.deep-dive.md).

---

## Choosing a Connectivity Option

| | **VPC Peering** | **Transit Gateway** | **PrivateLink** | **Cloud WAN** |
|---|---|---|---|---|
| Topology | Point-to-point | Regional hub (peer TGWs cross-region) | Service exposure (consumer → NLB/GWLB) | Global policy-driven WAN |
| Transitive | No | Yes | N/A (one service) | Yes |
| Overlapping CIDRs | No | No (needs NAT) | **Yes** — consumer sees a local ENI IP | No |
| Hourly cost | None | Per attachment | Per endpoint per AZ | Per core network edge + attachment |
| Data cost | Cross-AZ/region transfer only | + per-GB processing | + per-GB processing | + per-GB processing |
| Bandwidth | No aggregate limit | Up to 100 Gbps per VPC attachment (burst) | Per endpoint ENI limits | Per attachment limits |
| Best for | 2–5 VPCs, high-volume pairs | Many VPCs, on-prem, segmentation | Exposing one service to many VPCs/accounts | Multi-region estates managed as policy |

### Worked numbers: 50 TB/month between two VPCs, cross-AZ

```
Peering:  50,000 GB × 0.01 out + 50,000 GB × 0.01 in       = USD 1,000 / month
TGW:      50,000 GB × 0.02 processing                       = USD 1,000
          + 2 attachments × 730 h × 0.05                     = USD    73
          total                                              ≈ USD 1,073 / month
Same AZ IDs with peering: USD 0 transfer.
```

> **Key insight:** keep TGW as the default fabric and add a direct peering for the one or two VPC
> pairs that move tens of TB — longest-prefix match lets the more specific peering route win for
> that pair while everything else keeps using TGW.

**Gotcha:** with both a TGW route and a peering route for the same peer CIDR, the more specific
prefix wins; with **equal** prefixes in a VPC route table you cannot have two targets — creation of
the second fails, so plan which path owns which prefix.

---

## VPC Endpoints: Gateway vs Interface

| | **Gateway endpoint** | **Interface endpoint (PrivateLink)** |
|---|---|---|
| Mechanism | Route table entry: service prefix list → `vpce-` | ENI with a private IP in each chosen subnet |
| Services | **S3 and DynamoDB only** | Most AWS services, third-party and your own PrivateLink services |
| Cost | Free | ~USD 0.01/h per AZ per endpoint + ~USD 0.01/GB |
| DNS | No change; routing redirects traffic | Private DNS overrides the public service name inside the VPC |
| Reach from peered VPC / TGW / on-prem | **No** (same VPC only) | Yes (ENI is routable; DNS needs PHZ/Resolver work) |
| Security | Endpoint policy; no SG | Endpoint policy **and** security group on the ENI |
| S3 interface endpoint | — | Exists too; needed for on-prem or cross-VPC S3 access |

- **Gateway endpoint** — S3 traffic from associated subnets bypasses the NAT GW, eliminating the
  NAT processing charge for it. In SG egress rules, allow the S3 prefix list (`pl-xxxx`) rather than
  `0.0.0.0/0:443` if you lock egress down.
- **Interface endpoint with private DNS** — `sqs.eu-west-1.amazonaws.com` resolves to the endpoint's
  private IPs inside the VPC; application code does not change.

```json
{
  "Statement": [{
    "Sid": "OnlyOrgBuckets",
    "Effect": "Allow",
    "Principal": "*",
    "Action": ["s3:GetObject", "s3:PutObject", "s3:ListBucket"],
    "Resource": "*",
    "Condition": { "StringEquals": { "aws:ResourceOrgID": "o-abc123" } }
  }]
}
```

```bash
aws ec2 create-vpc-endpoint --vpc-id vpc-0aaa --service-name com.amazonaws.eu-west-1.s3 \
  --vpc-endpoint-type Gateway --route-table-ids rtb-a-private-a rtb-a-private-b rtb-a-private-c \
  --policy-document file://s3-endpoint-policy.json
aws ec2 describe-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.eu-west-1.s3
```

### Worked numbers: interface endpoint sprawl

```
15 interface endpoints (ssm, ssmmessages, ec2messages, ecr.api, ecr.dkr, sts, logs, kms, sqs, ...)
× 3 AZs × 730 h × 0.01   = USD   328.50 per VPC per month
× 20 VPCs                = USD 6,570 per month   (before per-GB charges)
Centralized endpoints in a shared VPC reached via TGW + shared PHZs: ≈ USD 328.50 + TGW processing.
```

**Gotcha:** an endpoint policy that is too narrow fails as `AccessDenied` from S3 or the service —
not as a network error — so teams debug IAM for hours. Check `describe-vpc-endpoints` →
`PolicyDocument` early when only in-VPC callers are denied.

---

## DNS Inside the VPC

| Item | Value |
|---|---|
| Route 53 Resolver address | VPC primary CIDR base **+2** (e.g. `10.20.0.2`) and `169.254.169.253` |
| `enableDnsSupport` | Default true — Resolver answers queries |
| `enableDnsHostnames` | Default true in default VPC, **false** in new VPCs — needed for private DNS of interface endpoints and PHZ hostnames |
| Query limit | **1,024 packets/s per ENI** to the Resolver — exceeding drops silently |
| Private hosted zones | Must be associated with each VPC that resolves them |
| Hybrid | Resolver inbound/outbound endpoints + forwarding rules (shared via RAM) |

```bash
aws ec2 describe-vpc-attribute --vpc-id vpc-0aaa --attribute enableDnsHostnames
aws ec2 modify-vpc-attribute --vpc-id vpc-0aaa --enable-dns-hostnames '{"Value":true}'
```

**Gotcha:** the 1,024 pps per ENI limit hits busy nodes (EKS nodes with many pods sharing the node's
ENI) as random `i/o timeout` on DNS. NodeLocal DNSCache or caching resolvers fix it. See
[route53-and-dns-strategies.deep-dive.md](route53-and-dns-strategies.deep-dive.md) and
[dns-resolution-chain.deep-dive.md](../../02-networking/deep-dives/dns-resolution-chain.deep-dive.md).

---

## Worked Example: Multi-Account Shared Egress

**Scenario:** a network account owns a TGW and an egress VPC with NAT GWs; dev, staging and prod
accounts send internet-bound traffic through it instead of running their own NAT GWs.

```
Dev VPC     (dev)  ---TGW attachment---\
Staging VPC (stg)  ---TGW attachment----> TGW (network) ---> Egress VPC: TGW subnets -> NAT GW (per AZ) -> IGW
Prod VPC    (prod) ---TGW attachment---/         ^                         |
                                                 └──── return: 10.0.0.0/8 -> tgw ◄┘
```

1. **Workload VPC route tables** — `0.0.0.0/0 → tgw-` in private subnets (no local NAT GW).
2. **TGW "workload" route table** (associated with workload attachments) — `0.0.0.0/0` static route →
   egress attachment; **no** propagation of other workload VPCs, so dev cannot reach prod.
3. **TGW "egress" route table** (associated with the egress attachment) — propagations from every
   workload attachment, so return traffic finds its VPC.
4. **Egress VPC** — TGW attachment subnets route `0.0.0.0/0 → nat-<same AZ>`; public subnets route
   `0.0.0.0/0 → igw` and `10.0.0.0/8 → tgw-` for return traffic.
5. **Blackhole** — add `10.0.0.0/8 → blackhole` in the workload TGW table so mistyped internal CIDRs
   never leak to the internet path.

### Cost comparison (10 workload VPCs, 3 AZs, 20 TB/month egress)

```
Decentralized: 30 NAT GWs × 730 × 0.045          = USD   985.50
               20,000 GB × 0.045 NAT processing   = USD   900.00
               total                              = USD 1,885.50

Centralized:   3 NAT GWs × 730 × 0.045            = USD    98.55
               11 TGW attachments × 730 × 0.05     = USD   401.50
               20,000 GB × 0.02 TGW processing     = USD   400.00
               20,000 GB × 0.045 NAT processing    = USD   900.00
               total                              = USD 1,800.05

Break-even shifts with traffic: every extra TB adds USD 20 of TGW processing to the centralized
design. If TGW attachments already exist for east-west traffic, the marginal attachment cost is 0
and centralizing wins clearly.
```

- **Trade-off** — cost and control (single egress firewall, one set of EIPs to allow-list) versus
  shared fate: the egress VPC and TGW become a dependency for internet access across the org.
- **AZ affinity** — keep egress per AZ symmetric; enable appliance mode only if a stateful
  inspection layer sits in the path.

**Gotcha:** the NAT GW's EIPs become the org's single public identity — third parties allow-list
them, and adding a NAT GW later (new AZ, port exhaustion) changes the source IP set and breaks those
integrations. Plan EIP lists as an interface contract.

---

## Worked Example: Debugging an Unreachable Peered Database

**Symptom:** app in VPC A (`10.20.0.0/16`, account 111…) times out connecting to PostgreSQL at
`10.30.8.40:5432` in VPC B (`10.30.0.0/16`, account 222…) over `pcx-0abc`. Other apps in A work.

| # | Layer | Command | Finding |
|---|---|---|---|
| 1 | DNS | `getent hosts db.internal.example` from the pod/instance | Resolves to `10.30.8.40` ✓ |
| 2 | Peering state | `aws ec2 describe-vpc-peering-connections --vpc-peering-connection-ids pcx-0abc --query 'VpcPeeringConnections[].Status'` | `active` ✓ |
| 3 | Source route | `describe-route-tables --filters Name=association.subnet-id,Values=<app subnet>` | `10.30.0.0/16 → pcx-0abc` ✓ |
| 4 | Destination return route | Same in B for DB subnet | **Missing** — DB subnet uses a different route table than B's other private subnets |
| 5 | SG / NACL | Would be next if 4 were fine | — |

```bash
# Flow logs on the DB ENI (B side) show ACCEPT inbound SYN, then nothing outbound to 10.20.x.x:
# version account eni src dst srcport dstport proto pkts bytes start end action status
2 222222222222 eni-0db 10.20.0.25 10.30.8.40 51544 5432 6 3 180 1764460800 1764460860 ACCEPT OK

# Reachability Analyzer confirms without sending traffic
aws ec2 create-network-insights-path --source eni-0app --destination eni-0db \
  --protocol tcp --destination-port 5432
aws ec2 start-network-insights-analysis --network-insights-path-id nip-0abc
aws ec2 describe-network-insights-analyses --network-insights-analysis-ids nia-0abc \
  --query 'NetworkInsightsAnalyses[0].{found:NetworkPathFound,why:Explanations[].ExplanationCode}'
```

- **Why "other apps work"** — their target DBs sit in subnets associated with the route table that
  has the peering route; this DB subnet was created later and associated with a new table.
- **Fix** — add `10.20.0.0/16 → pcx-0abc` to the DB subnet's route table (change made in account B).
- **Lesson** — the inbound ACCEPT with no reply is the fingerprint of a **return-path** problem: SGs
  are stateful, so a missing reply after ACCEPT is a route or NACL issue, not an SG.

**Gotcha:** flow logs do not record traffic to the Amazon DNS resolver, the metadata service
(`169.254.169.254`), Time Sync, DHCP or the reserved VPC router address — absence of those entries
proves nothing.

---

## Failure Modes and Debugging Toolkit

| Symptom | Likely cause | First check |
|---|---|---|
| Timeout, no flow log entry at destination | Source route missing / wrong target, TGW association | Source subnet route table; `search-transit-gateway-routes` |
| Inbound `ACCEPT`, no reply | Return route missing; NACL outbound ephemeral | Destination subnet route table; NACL egress |
| `REJECT` at destination ENI | SG or NACL | Which: SG has no deny; check NACL rule order |
| Works from 2 of 3 AZs | Route table differs per AZ subnet; TGW attachment missing in an AZ | Compare tables per subnet |
| Sudden egress loss after teardown | Route target deleted → `blackhole` | `Routes[?State=='blackhole']` |
| Intermittent outbound failures at scale | NAT GW port exhaustion | `ErrorPortAllocation`, `ConnectionAttemptCount` |
| Large packets hang (SSH ok, TLS/large responses stall) | MTU / PMTUD blocked (ICMP type 3 code 4 dropped by NACL) across VPN/inter-region | Allow ICMP "fragmentation needed"; lower MTU/MSS |
| S3 `AccessDenied` only from inside VPC | Gateway endpoint policy | `describe-vpc-endpoints` → `PolicyDocument` |
| Peer hostname resolves to public IP | `AllowDnsResolutionFromRemoteVpc` off; PHZ not associated | Peering options; PHZ VPC associations |
| Random DNS timeouts on busy nodes | 1,024 pps Resolver limit per ENI | `linklocal_allowance_exceeded` in ENA stats (`ethtool -S eth0`) |
| Cannot create peering | CIDR overlap | Compare all CIDRs incl. secondaries |

```bash
# Flow logs with useful custom fields (traffic path, flow direction, real source behind NAT)
aws ec2 create-flow-logs --resource-type VPC --resource-ids vpc-0aaa --traffic-type ALL \
  --log-destination-type cloud-watch-logs --log-group-name /vpc/flowlogs/vpc-0aaa \
  --deliver-logs-permission-arn arn:aws:iam::111111111111:role/flowlogs \
  --max-aggregation-interval 60 \
  --log-format '${version} ${interface-id} ${srcaddr} ${dstaddr} ${pkt-srcaddr} ${pkt-dstaddr} ${srcport} ${dstport} ${protocol} ${tcp-flags} ${flow-direction} ${traffic-path} ${action} ${log-status}'

# TGW route lookup
aws ec2 search-transit-gateway-routes --transit-gateway-route-table-id tgw-rtb-0abc \
  --filters Name=route-search.longest-prefix-match,Values=10.30.8.40/32

# Effective SGs and their rules on an ENI
aws ec2 describe-network-interfaces --network-interface-ids eni-0db --query 'NetworkInterfaces[0].Groups'
aws ec2 describe-security-group-rules --filters Name=group-id,Values=sg-b-db
```

| Tool | Use | Cost |
|---|---|---|
| **Reachability Analyzer** | Static analysis of a path (routes, SGs, NACLs, TGW, peering) — no packets sent | ~USD 0.10 per analysis |
| **Network Access Analyzer** | "Which paths exist from X to the internet?" — compliance queries | Per ENI analyzed |
| **VPC Flow Logs** | Observed traffic, accept/reject, aggregation 60 s or 600 s | CloudWatch / S3 ingestion |
| **Traffic Mirroring** | Full packet capture to a target | Per ENI-hour |

**Gotcha:** flow-log `action` reflects SG/NACL decisions only. A packet dropped for **lack of a route**
never reaches an evaluation point at the destination and produces no entry there — "no log" is itself
evidence, pointing at routing. Walk layers in order (DNS → route source → route return → NACL both
directions → SG → host firewall → app) before concluding; the full layered method is in
[aws-networking-advanced-tgw-privatelink.deep-dive.md](aws-networking-advanced-tgw-privatelink.deep-dive.md).

---

## Interview / Review Questions

1. What makes a subnet "public"? Why should the main route table never have an IGW route?
2. A route table has `10.0.0.0/8 → tgw`, `10.30.0.0/16 → pcx` and `10.30.8.0/24 → eni`. Where does
   a packet to `10.30.8.40` go, and to `10.31.0.5`?
3. What changed in 2021-08 about the `local` route, and what does east-west inspection require to
   work with a stateful firewall?
4. Explain *mechanically* why VPC peering is non-transitive. Can VPC A use VPC B's NAT GW or S3
   gateway endpoint over peering? Its interface endpoints?
5. List every step to make a cross-account peering work for PostgreSQL, including DNS.
6. Flow logs on the destination show `ACCEPT` for the SYN but the client times out. What layers do
   you suspect and why not the security group?
7. A NAT GW shows `ErrorPortAllocation`. What limit was hit and what are the fixes?
8. Compare SG and NACL evaluation. Write the NACL rules a private subnet needs for outbound HTTPS.
9. When is peering cheaper than TGW? Do the math for 50 TB/month cross-AZ, and explain why "same AZ"
   means AZ ID.
10. Gateway vs interface endpoints: cost, reach from on-prem, and how DNS works for each.
11. Design centralized egress for 10 accounts. Which TGW route tables, which routes, and what is the
    blast radius?
12. Why can DNS fail randomly on busy EKS nodes, and how do you prove it?
13. Large HTTPS responses hang over a VPN while small requests succeed. What is the cause and fix?
14. Why might a packet dropped by routing leave no trace in VPC Flow Logs at the destination?
