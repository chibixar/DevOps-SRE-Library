
# Deep Dive: Multi-Account Landing Zone Design

> **Scope:** how an AWS Organization is laid out, governed and vended at scale — OU design, SCP/RCP
> evaluation, cross-account trust, centralized identity and logging, IP planning and the account
> vending pipeline. Policy evaluation inside a single account (identity vs resource policy,
> permissions boundaries, session policies) is in
> [iam-policy-evaluation.deep-dive.md](iam-policy-evaluation.deep-dive.md). Network hub design is in
> [aws-networking-advanced-tgw-privatelink.deep-dive.md](aws-networking-advanced-tgw-privatelink.deep-dive.md)
> and [vpc-routing-peering.deep-dive.md](vpc-routing-peering.deep-dive.md). Tier 1 overview:
> [../aws.md](../aws.md) (Account & Organization Structure).

---

## Table of Contents

- [Why Multiple Accounts](#why-multiple-accounts)
- [Organizations Mechanics](#organizations-mechanics)
- [Control Tower, Account Factory and Account Vending](#control-tower-account-factory-and-account-vending)
- [The Canonical Account Structure](#the-canonical-account-structure)
- [OU Design Patterns](#ou-design-patterns)
- [SCP Evaluation Mechanics](#scp-evaluation-mechanics)
- [Resource Control Policies and the Data Perimeter](#resource-control-policies-and-the-data-perimeter)
- [Worked Example: An SCP Blocking a Legitimate Action](#worked-example-an-scp-blocking-a-legitimate-action)
- [Cross-Account Role Assumption Mechanics](#cross-account-role-assumption-mechanics)
- [Human Identity: IAM Identity Center and Root Access](#human-identity-iam-identity-center-and-root-access)
- [Centralized Logging and Security Services](#centralized-logging-and-security-services)
- [Network Account and IP Address Planning](#network-account-and-ip-address-planning)
- [The Account Vending Pipeline](#the-account-vending-pipeline)
- [Failure Modes and Debugging](#failure-modes-and-debugging)
- [Edge Cases](#edge-cases)
- [Interview / Review Questions](#interview--review-questions)

---

## Why Multiple Accounts

The AWS account is the only **hard** isolation boundary AWS offers. Everything inside one account
shares an IAM namespace, service quotas and a bill.

| Boundary | Inside one account | Across accounts |
|---|---|---|
| **IAM** | One policy mistake (`"Resource": "*"`) reaches every resource | Access requires an explicit trust on both sides |
| **Service quotas** | A runaway dev job exhausts the prod Lambda concurrency / EIP / vCPU quota | Quotas are per account per region |
| **Blast radius** | Compromised credentials see everything | Compromise is contained to one account's resources |
| **Billing** | Needs perfect tagging to split cost | Account ID is a free, untaggable-by-mistake cost dimension |
| **Compliance scope** | PCI/regulated scope covers the whole account | Regulated workloads isolated in their own accounts |

- **Account per workload per environment** — the default granularity (`payments-prod`, `payments-dev`).
- **Account per team** — only when teams own a single workload; otherwise env boundaries blur.
- **Account per tenant** — for hard multi-tenancy (regulated customers), at the cost of fleet size.

> **Key insight:** accounts are cheap (no fee) — the cost is the **operational baseline** each one
> must carry (logging, guardrails, identity, networking). A landing zone exists to make that
> baseline automatic, so account count stops being a cost driver.

**Gotcha:** quotas are per account, so splitting accounts *multiplies* headroom — but org-level
quotas (accounts per organization, default 10 for a new org, raised via a quota request) and
per-account soft limits on new accounts (low initial EC2 vCPU quotas) bite during vending.

---

## Organizations Mechanics

```text
Organization (o-abc123)
└── Root (r-ab12)                       <- policies attached here apply to every member account
    ├── OU: Security (ou-ab12-11111111)
    │   └── Account 111111111111
    └── OU: Workloads
        └── OU: Production              <- up to 5 OU levels below the root
            └── Account 333333333333
Management account: owns the org, pays the bill, is NOT governed by SCPs/RCPs
```

| Concept | What it is | Notes |
|---|---|---|
| **Management account** | Creates the org, consolidated billing, authors policies | Exempt from SCPs and RCPs — keep it empty of workloads |
| **Member account** | Any other account | Joins by `create-account` or by invitation |
| **OU** | Container for accounts and OUs | Max depth: 5 levels under root |
| **Delegated administrator** | A member account allowed to run an org-wide service | GuardDuty, Security Hub, Config, IPAM, Firewall Manager, IAM Identity Center, CloudFormation StackSets |
| **Trusted access** | Lets a service act across the org | `aws organizations enable-aws-service-access` |

### Policy types

| Policy type | Applies to | Effect |
|---|---|---|
| **SCP** (service control policy) | IAM principals in member accounts | Ceiling on what principals can do |
| **RCP** (resource control policy, since 2024-11) | Resources in member accounts | Ceiling on what can be done *to* resources, whoever the caller |
| **Declarative policy** (since 2024-12) | Service configuration (EC2 first: IMDSv2 default, block public AMI/snapshot sharing, VPC Block Public Access) | Enforced by the service control plane, survives new APIs |
| **Tag policy** | Tag keys/values | Standardizes tags; enforcement only for listed resource types |
| **Backup policy** | AWS Backup plans | Org-wide backup plans pushed into accounts |
| **AI services opt-out policy** | AI service data usage | Opt out of content use for service improvement |

```bash
aws organizations list-roots
aws organizations list-organizational-units-for-parent --parent-id r-ab12
aws organizations list-accounts-for-parent --parent-id ou-ab12-11111111
aws organizations list-delegated-administrators
aws organizations enable-policy-type --root-id r-ab12 --policy-type RESOURCE_CONTROL_POLICY
```

**Gotcha:** the management account is outside every SCP and RCP. Anything running there — a CI
runner, an analytics job, a forgotten IAM user — runs with no guardrails. Treat it like a root CA.

---

## Control Tower, Account Factory and Account Vending

AWS Control Tower sits on top of AWS Organizations and provides a **landing zone**: an opinionated
baseline of accounts, OUs, guardrails and centralized logging that would otherwise be hand-built.

- **Account Factory** — the account-creation path: Service Catalog product in the console, or
  **AFT** (Account Factory for Terraform) when the request itself should be Terraform in Git.
- **What vending does on each request** — creates the account, enrolls it into the target OU,
  attaches inherited guardrails, wires CloudTrail/Config into the log-archive account, provisions
  `AWSControlTowerExecution` and Identity Center access.
- **Account vending** as a term means this automated, self-service-capable path — as opposed to
  creating accounts by hand, which produces inconsistent baselines (one account missing the
  CloudTrail integration because it predates the baseline). That inconsistency is a recurring
  audit finding in orgs that outgrew manual creation.

### Control types

| Control behaviour | Implemented with | Catches |
|---|---|---|
| **Preventive** | SCPs; RCPs and declarative policies in newer landing zone versions | The API call before it happens |
| **Detective** | AWS Config rules | Non-compliant state after the fact |
| **Proactive** | CloudFormation Hooks | Non-compliant resources in a CloudFormation deploy, before creation |

### Build options

| Option | Strength | Weakness |
|---|---|---|
| **Control Tower + console Account Factory** | Fastest start, AWS-managed baseline | ClickOps requests, limited customization |
| **Control Tower + AFT** | Account requests in Git, Terraform customizations per account | AFT itself is a sizeable pipeline (CodePipeline, Step Functions, DynamoDB) to operate |
| **Control Tower + CfCT** (Customizations for Control Tower) | CloudFormation StackSets + SCPs from a manifest | CloudFormation-only |
| **Landing Zone Accelerator (LZA)** | Heavy compliance baselines (regulated sectors) as config files | Large CDK-based solution, slower iteration |
| **Pure Organizations + own Terraform** | Full control | You own drift detection, enrollment and every baseline gap |

- **Landing zone version** — Control Tower versions its landing zone (3.x line at time of writing).
  Version 3.0 moved to an **organization-level CloudTrail trail**. Upgrades are explicit actions.
- **Drift** — moving an enrolled account between OUs outside Control Tower, or editing a CT-managed
  SCP, puts the landing zone into a *drifted* state that must be repaired (`Re-register OU` /
  landing zone reset).

**Gotcha:** never edit Control Tower-managed SCPs (`aws-guardrails-*`) directly. Attach your own
SCPs alongside them; CT overwrites its own on the next update and flags drift.

---

## The Canonical Account Structure

```text
Management account (root of the Organization; billing, Organizations API, policy authoring — NOT a workload account)
├── Security OU
│   ├── Log Archive account       (immutable CloudTrail/Config/VPC Flow Log storage — write-mostly)
│   └── Audit/Security account    (cross-account read for security tooling, GuardDuty/Security Hub delegated admin)
├── Infrastructure OU
│   ├── Network account           (Transit Gateway hub, egress/inspection VPCs, IPAM, Route 53 Resolver rules)
│   └── Shared Services account   (CI/CD runners, artifact registries, shared DNS zones)
├── Workloads OU
│   ├── Production OU
│   │   ├── prod-app-a
│   │   └── prod-app-b
│   └── NonProduction OU
│       ├── dev
│       └── staging
├── Sandbox OU                    (individual/experimental accounts, aggressive SCPs, budget-capped, often auto-expiring)
├── Policy Staging OU             (test new SCPs/RCPs on canary accounts before promoting to Workloads)
└── Suspended OU                  (deny-all SCP; accounts parked before closure)
```

| Account | Who writes | Who reads | Key controls |
|---|---|---|---|
| **Management** | Platform admins (break-glass only) | Billing / FinOps | No workloads, MFA root, SCP authoring |
| **Log Archive** | Log delivery services only | Security (read), auditors | S3 Object Lock, bucket policy denies delete, minimal human access |
| **Audit / Security** | Security tooling | Security team daily | Delegated admin for GuardDuty, Security Hub, Inspector, Macie |
| **Network** | Network team via IaC | Workload accounts via RAM shares | TGW, shared subnets, IPAM pools |
| **Shared Services** | Platform team | Workload pipelines | CI runners assume deploy roles into workloads |

### Why log archive and audit are separate accounts

- **Log archive purpose** — immutability. Sources can write; nobody, including workload admins
  and ideally audit admins, can delete or overwrite (Object Lock + bucket policy + SCP).
- **Audit purpose** — broad read/query across accounts, so it needs frequent day-to-day human
  access and has a larger attack surface.
- **Co-locating them** means a compromise of the busy audit tooling directly threatens the evidence
  meant to survive exactly that compromise.
- **Separating them** keeps the forensic record intact while the audit account itself is investigated.

**Gotcha:** "Shared Services" tends to become a junk drawer. Anything with write access into prod
accounts (CI runners) is effectively prod — give it prod-grade guardrails or split it per env.

---

## OU Design Patterns

> **Key insight:** design OUs around **policy**, not around the org chart. An OU exists because a
> set of accounts needs the same SCP/RCP set. Re-orgs then never force account moves.

| Pattern | Example OUs | Good for | Breaks when |
|---|---|---|---|
| **By environment** | Prod / NonProd / Sandbox | Environment-specific guardrails (prod: no `ec2:*` outside approved regions, no IAM users) | Business units need different compliance regimes |
| **By business unit** | Payments / Lending / Marketing | Chargeback reporting | Guardrails then duplicate per BU × env |
| **Hybrid (env under workload)** | Workloads/Prod, Workloads/NonProd | Most orgs | Deep nesting beyond 3 levels gets hard to reason about |
| **By compliance regime** | Workloads/PCI, Workloads/Standard | Regulated scope isolation | — |

- **Policy Staging OU** — attach a new SCP here first, move one canary account in, watch CloudTrail
  for `AccessDenied` for a week, then attach to the real OU.
- **Exceptions OU** — avoid. Exceptions belong as conditions (`aws:PrincipalArn`, tags) inside the
  policy, otherwise the exceptions OU accumulates unrelated accounts and loses all guardrails.
- **Suspended OU** — deny-all SCP (except a break-glass role) for accounts awaiting closure.

**Gotcha:** moving an account between OUs changes its effective SCP set **immediately**. A move from
NonProd to Prod can instantly break running automation that NonProd allowed (instance types,
regions). Treat OU moves as change-managed deploys.

---

## SCP Evaluation Mechanics

SCPs never grant permissions — they cap the maximum any principal in an account can have,
**including the account's root user**. An action is allowed only if:

```text
identity/resource policy allows
  AND every SCP level from Root -> OU -> ... -> account allows it
  AND no SCP at any level explicitly denies it
  AND (same for RCPs on the resource side, permissions boundaries, session policies)
```

- **Explicit Deny anywhere wins** — a Deny at the root OU cannot be undone lower down.
- **Allow must exist at every level** — SCP Allows are *intersected*, not unioned. If the account's
  parent OU only allows `s3:*` and `ec2:*`, attaching `FullAWSAccess` to the account changes nothing.
- **Inheritance of Deny** — Deny statements are inherited by every child OU and account.

### Deny-list vs allow-list strategy

```text
Deny-list (common):                       Allow-list (strict):
Root:   FullAWSAccess                     Root:   FullAWSAccess
OU:     FullAWSAccess + Deny X, Y         OU:     Allow s3:*, ec2:*, rds:*   (no FullAWSAccess)
Acct:   FullAWSAccess                     Acct:   FullAWSAccess
Effective: everything except X, Y         Effective: only s3, ec2, rds
```

| | Deny-list | Allow-list |
|---|---|---|
| Default | `FullAWSAccess` stays attached at every level | `FullAWSAccess` removed, explicit service Allows |
| New AWS service launch | Available immediately | Blocked until added |
| Maintenance | Low | High — every new service needs a policy change |
| Fit | Most orgs | Highly regulated, small service footprint |

### Who SCPs do not affect

| Not affected | Why it matters |
|---|---|
| Management account principals | Guardrails do not protect the most powerful account |
| **Service-linked roles** | An SCP cannot stop e.g. AWS Config's SLR from doing its job |
| Resource-based-policy access by principals **outside** the org | That is what RCPs cover |
| AWS service principals acting on your behalf | Same |

### Limits and language

| Limit | Value |
|---|---|
| Max SCP document size | **10,240 characters** (whitespace counts — minify) |
| SCPs attached per root/OU/account | **10** |
| OU nesting depth | 5 levels below root |
| Language | Since **2025-09** SCPs support the full IAM policy language (conditions on Allow, `NotResource`, etc.); before that, Allow statements could not carry conditions |

### Region restriction pattern

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyLeavingOrganization",
      "Effect": "Deny",
      "Action": ["organizations:LeaveOrganization"],
      "Resource": "*"
    },
    {
      "Sid": "DenyRegionsOutsideApproved",
      "Effect": "Deny",
      "NotAction": [
        "iam:*", "organizations:*", "sts:*", "support:*", "account:*",
        "cloudfront:*", "route53:*", "route53domains:*", "waf:*", "wafv2:*", "shield:*",
        "globalaccelerator:*", "budgets:*", "ce:*", "cur:*", "health:*", "trustedadvisor:*",
        "s3:ListAllMyBuckets", "s3:GetAccountPublicAccessBlock", "ec2:DescribeRegions"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:RequestedRegion": ["eu-west-1", "eu-central-1"] },
        "ArnNotLike": { "aws:PrincipalArn": ["arn:aws:iam::*:role/BreakGlassAdmin"] }
      }
    }
  ]
}
```

- **`NotAction` + Deny** — denies everything *except* global services whenever the request targets
  an unapproved region. The exempt list must cover global services whose control plane lives in
  `us-east-1` (IAM, CloudFront, Route 53, WAF for CloudFront, Organizations).
- **`aws:PrincipalArn` exemption** — keeps a break-glass role usable; avoid exempting whole accounts.
- **Control Tower alternative** — the landing zone "Region deny" setting implements the same idea.

**Gotcha:** an under-specified `NotAction` list breaks things quietly — e.g. ACM certificates for
CloudFront must be in `us-east-1`; deny `acm:*` there and every CloudFront deploy fails with a
generic `AccessDenied`. Always canary region SCPs in the Policy Staging OU.

---

## Resource Control Policies and the Data Perimeter

SCPs constrain **your principals**. They cannot stop an **external** principal from using a
too-permissive bucket policy in your account. RCPs (since 2024-11) close that gap from the
resource side.

| Perimeter | Question | Control | Key condition |
|---|---|---|---|
| **Identity** | Only my principals can access my resources | RCP | `aws:PrincipalOrgID` |
| **Resource** | My principals can only access my resources | SCP | `aws:ResourceOrgID` |
| **Network** | Access only from expected networks | RCP / SCP / endpoint policy | `aws:SourceVpce`, `aws:SourceVpc`, `aws:SourceIp` |

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "EnforceOrgIdentities",
    "Effect": "Deny",
    "Principal": "*",
    "Action": ["s3:*", "sqs:*", "kms:*", "secretsmanager:*", "sts:AssumeRole"],
    "Resource": "*",
    "Condition": {
      "StringNotEqualsIfExists": { "aws:PrincipalOrgID": "o-abc123" },
      "BoolIfExists": { "aws:PrincipalIsAWSService": "false" }
    }
  }]
}
```

- **RCP shape** — `Effect` must be `Deny`, `Principal` must be `"*"`.
- **Supported services** — launched with S3, STS, KMS, SQS and Secrets Manager; AWS has been
  adding services, check the current list before relying on coverage.
- **`PrincipalIsAWSService`** — exempts service principals (CloudTrail writing to S3, etc.) that
  are not members of your org.
- **Third-party integrations** — vendors reading your buckets need an explicit exception
  (`aws:PrincipalAccount` list), otherwise the RCP breaks them on day one.

**Gotcha:** RCPs, like SCPs, do not apply to the management account's resources. A bucket there
is outside the perimeter — another reason to keep it empty.

---

## Worked Example: An SCP Blocking a Legitimate Action

**Scenario:** a platform engineer in `prod-app-a` runs `ec2:RunInstances` with `iam:PassRole` and
gets `AccessDenied`. The engineer's role has an identity policy allowing both, no conditions.

1. **Do not start with the identity policy** — it is already confirmed permissive. Go to ground
   truth: CloudTrail's `errorCode`/`errorMessage` for the denied call.

   ```bash
   aws cloudtrail lookup-events \
     --lookup-attributes AttributeKey=EventName,AttributeValue=RunInstances \
     --max-results 5 \
     --query 'Events[].CloudTrailEvent' --output text | jq '{errorCode, errorMessage}'
   ```

2. **Read the message wording** — it distinguishes the layer:

   | Message fragment | Denying layer |
   |---|---|
   | `with an explicit deny in a service control policy` | SCP explicit Deny |
   | `because no service control policy allows` | SCP implicit deny (allow-list gap) |
   | `with an explicit deny in a resource control policy` | RCP |
   | `with an explicit deny in an identity-based policy` | Identity policy |
   | `because no identity-based policy allows` | Missing identity Allow |
   | `with an explicit deny in a permissions boundary` | Boundary |

   Format is service-dependent; most services include the policy type and some now include the
   policy ARN. EC2 often returns an encoded message — decode it:

   ```bash
   aws sts decode-authorization-message --encoded-message "$MSG" --query DecodedMessage --output text | jq .
   ```

3. **Enumerate applicable SCPs** up the ancestry (account → Production OU → Workloads OU → root):

   ```bash
   aws organizations list-parents --child-id 333333333333
   aws organizations list-policies-for-target --target-id 333333333333 --filter SERVICE_CONTROL_POLICY
   aws organizations list-policies-for-target --target-id ou-ab12-prod0001 --filter SERVICE_CONTROL_POLICY
   aws organizations describe-policy --policy-id p-abcd1234 --query Policy.Content --output text | jq .
   ```

4. **Find the culprit** — a Production OU SCP restricts instance types after a past incident with an
   accidentally launched GPU instance. The call asked for a newer type (`m7i.xlarge`) not yet on
   the list:

   ```json
   {
     "Effect": "Deny",
     "Action": "ec2:RunInstances",
     "Resource": "arn:aws:ec2:*:*:instance/*",
     "Condition": {
       "StringNotEquals": { "ec2:InstanceType": ["t3.micro", "t3.small", "m6i.large", "m6i.xlarge"] }
     }
   }
   ```

5. **Remediate at the right layer** — no in-account change (role, boundary, policy) can fix an SCP
   ceiling. Either the platform/security team adds the type to the OU SCP (management-account
   change, canaried via Policy Staging OU), or the workload uses an approved type. A pattern match
   (`StringNotLike` with `m6i.*`, `m7i.*`) ages better than exact names.

> **Key insight:** the whole investigation collapses to one CloudTrail lookup if the responder reads
> the error wording first. The IAM policy simulator covers SCPs only partially (no RCPs, limited
> request context), so it is the wrong first tool for this class of denial.

**Gotcha:** CloudTrail `lookup-events` covers management events for 90 days in the **calling
account and region** only. For org-wide search, query the org trail in the log-archive account
(Athena, or CloudTrail Lake if already in use — closed to new customers since 2026-05-31).

---

## Cross-Account Role Assumption Mechanics

Every cross-account path (audit reading workloads, CI deploying into prod) uses the same two-sided
handshake:

```text
Caller account 222222222222                     Target account 333333333333
+-------------------------------+               +--------------------------------------+
| role/SecurityAuditRole        |  sts:Assume   | role/AuditReadOnly                   |
| identity policy:              |  Role ------> | trust policy: Principal = caller ARN |
|   Allow sts:AssumeRole on     |               | permissions policy: ReadOnlyAccess   |
|   arn:...:333...:role/Audit*  |               +--------------------------------------+
+-------------------------------+
Both sides must allow. Plus: caller's SCPs must allow sts:AssumeRole; target's RCPs (sts) must allow.
```

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::222222222222:role/SecurityAuditRole" },
    "Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
    "Condition": {
      "StringEquals": { "aws:PrincipalOrgID": "o-abc123" }
    }
  }]
}
```

| Trust principal form | Who can assume | Use |
|---|---|---|
| Specific role ARN | Only that role | Default for internal cross-account |
| `arn:aws:iam::222222222222:root` | **Any** principal in 222… whose identity policy allows `sts:AssumeRole` on this role | Delegating the decision to the caller account's admins |
| `"AWS": "*"` + `aws:PrincipalOrgID` condition | Any principal in the org | Org-wide read roles; pair with `aws:PrincipalArn` pattern |
| Service principal (`ec2.amazonaws.com`) | That service | Instance profiles, Lambda execution roles |

- **`sts:ExternalId`** — a confused-deputy guard for **third-party** SaaS assuming into your
  account. Internal org roles gain nothing from it; use `aws:PrincipalOrgID`/`aws:PrincipalArn`.
- **Role chaining** — assuming a role from an assumed-role session caps the new session at
  **1 hour**, whatever `MaxSessionDuration` says. CI jobs that chain and run longer fail mid-deploy.
- **Session tags / source identity** — propagate who the human was (`sts:SetSourceIdentity`) so
  CloudTrail in the target account shows the original identity, not just the role.
- **Trust policies referencing a deleted role** — the ARN is replaced with the role's unique ID
  (`AROA...`); recreating a role with the same name does **not** restore trust.

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::333333333333:role/AuditReadOnly \
  --role-session-name audit-$(whoami) \
  --source-identity "$(whoami)" \
  --duration-seconds 3600
```

**Gotcha:** a trust policy naming the account root (`arn:aws:iam::222222222222:root`) silently
grants assumption to every sufficiently privileged identity in that account — including ones added
later for unrelated purposes. It "works" in testing because the intended role can assume it, which
masks the over-grant. This is one of the most common cross-account audit findings.

---

## Human Identity: IAM Identity Center and Root Access

| Mechanism | What it does | Notes |
|---|---|---|
| **IAM Identity Center** | Federates an IdP (Entra ID, Okta) via SAML + SCIM | Org-instance lives in management or a delegated admin account |
| **Permission set** | Template of policies | Materializes as `AWSReservedSSO_<Name>_<hash>` role in each assigned account |
| **Assignment** | Group × permission set × account | Do assignments by group, never by user |
| **ABAC** | IdP attributes become session tags (`aws:PrincipalTag/team`) | Lets one permission set cover many teams |
| **Centralized root access** (since 2024-11) | Remove member-account root credentials; run privileged root tasks via `sts:AssumeRoot` from management/delegated account | Removes the need to vault root passwords + MFA per account |

```bash
aws iam enable-organizations-root-credentials-management
aws iam enable-organizations-root-sessions
aws iam list-organizations-features
```

- **Break-glass** — at least two IAM users or roles in the management account (or a dedicated
  account) with hardware MFA, alerting on every use, independent of the IdP. If Entra ID / Okta is
  down, Identity Center is down for humans. See
  [identity-provider-outage-blast-radius.deep-dive.md](../../18-identity-access/deep-dives/identity-provider-outage-blast-radius.deep-dive.md).
- **No IAM users in workload accounts** — enforce with an SCP denying `iam:CreateUser` and
  `iam:CreateAccessKey` except for an exempted automation role.

**Gotcha:** `AWSReservedSSO_*` roles are recreated with a **new random suffix** if the permission
set is deleted and re-provisioned. Resource policies and KMS key policies that pinned the exact
role ARN break; reference them with `aws:PrincipalArn` + `ArnLike` on
`arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_Admin_*`.

---

## Centralized Logging and Security Services

```text
Member accounts (all regions)
   | CloudTrail (org trail)      AWS Config (recorder)      VPC Flow Logs     GuardDuty findings
   v                              v                          v                 v
Log Archive account                                                       Audit account
  s3://org-cloudtrail-<id>  (Object Lock, deny-delete policy, KMS)          GuardDuty / Security Hub
  s3://org-config-<id>                                                      delegated admin,
  s3://org-flowlogs-<id>                                                    Config aggregator,
                                                                            Athena over log buckets (read-only)
```

| Service | Org mechanism | Admin location |
|---|---|---|
| CloudTrail | Organization trail from management (or delegated admin) | Delivery to log archive |
| AWS Config | Recorder in every account/region; aggregator | Audit account |
| GuardDuty | Delegated admin + auto-enable for new accounts | Audit account |
| Security Hub | Delegated admin + central configuration | Audit account |
| IAM Access Analyzer | Organization-zone analyzer | Audit account |
| Firewall Manager | Delegated admin | Network or security account |

### Log bucket hardening

```json
{
  "Sid": "DenyDeleteAndPolicyChange",
  "Effect": "Deny",
  "Principal": "*",
  "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:PutBucketPolicy",
             "s3:PutLifecycleConfiguration", "s3:PutBucketObjectLockConfiguration"],
  "Resource": ["arn:aws:s3:::org-cloudtrail-111111111111", "arn:aws:s3:::org-cloudtrail-111111111111/*"],
  "Condition": { "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::111111111111:role/LogArchiveBreakGlass" } }
}
```

- **Object Lock in compliance mode** — nobody, including root, can delete before retention ends.
  Pick retention carefully: it cannot be shortened. Retention length is a compliance decision —
  confirm with Legal/Compliance.
- **KMS key for logs** — key policy in log archive; workload accounts must not be able to disable it.

### Worked numbers: CloudTrail data events

| Item | Value |
|---|---|
| Management events, first copy per account/region | Free |
| Data events (S3 object-level, Lambda invoke) | ~USD 0.10 per 100,000 events (list price, check region) |
| Busy data lake: 2,000,000,000 S3 GET/PUT per month | 2,000,000,000 / 100,000 × 0.10 = **USD 2,000 / month** |
| Same with advanced event selectors limited to `PutObject`/`DeleteObject` on 3 sensitive buckets (~5% of volume) | **~USD 100 / month** |

**Gotcha:** a second organization trail or per-account trails duplicate management events, and only
the first copy is free. Multiple trails created by different teams is a classic silent cost line.

---

## Network Account and IP Address Planning

- **VPC IPAM** — central pools, delegated admin in the network account, allocates non-overlapping
  CIDRs to accounts on request; overlaps are the one network mistake TGW and peering cannot route around.
- **RAM sharing** — the network account shares TGW, Resolver rules, prefix lists, and (VPC sharing)
  **subnets** into workload accounts. Participants launch resources in a subnet they do not own.
- **Pick one model per OU** — VPC-per-account (TGW attached) or shared VPCs (subnets shared to
  many accounts). Mixing both doubles the routing mental model.

### Worked example: carving 10.0.0.0/8

```text
10.0.0.0/8      organization supernet (16,777,216 addresses)
├── 10.0.0.0/12   region eu-west-1   (1,048,576)
│   ├── 10.0.0.0/14   prod             (262,144)  -> 64 VPCs of /20
│   ├── 10.4.0.0/14   nonprod          (262,144)
│   ├── 10.8.0.0/14   shared/network
│   └── 10.12.0.0/14  reserve
├── 10.16.0.0/12  region eu-central-1
└── ...           16 region blocks of /12 in total

One /20 VPC (4,096 addresses), 3 AZs:
  private  3 × /22  = 3,072   (workloads, 1,019 usable each after 5 reserved)
  public   3 × /24  =   768   (ALB/NAT only)
  tgw      3 × /28  =    48   (TGW attachment ENIs)
  spare             =   208
```

| Decision | Recommendation |
|---|---|
| VPC size | `/20`–`/19` for typical workloads; EKS with VPC CNI consumes one IP per pod |
| EKS pods | Secondary CIDR from `100.64.0.0/10` for pods (non-routable outside the VPC) |
| Region blocks | Aggregate per region so TGW peering routes are one summary each |
| Reserve | Keep ≥ 25% unallocated per region for acquisitions and new envs |

```bash
aws ec2 describe-ipam-pools --query 'IpamPools[].{id:IpamPoolId,cidr:Locale,desc:Description}'
aws ec2 get-ipam-pool-allocations --ipam-pool-id ipam-pool-0abc
aws ram get-resource-shares --resource-owner SELF
```

**Gotcha:** default VPCs in every region of every vended account use `172.31.0.0/16` — the same
range everywhere. Delete them in the vending baseline, otherwise someone peers two of them one day
and discovers the overlap.

---

## The Account Vending Pipeline

```text
 Git MR (account request)
        |
        v
 [1] Validate: name/email unique, OU exists, cost center tag present
        |
        v
 [2] Create account  -> organizations:CreateAccount (async, returns car-... request ID)
        |
        v
 [3] Enroll: move to OU, Control Tower enrollment, inherited SCP/RCP
        |
        v
 [4] Global baseline: delete default VPCs, IAM password policy, S3 account BPA, EBS default
     encryption, IMDSv2 default, Access Analyzer, budgets + alerts
        |
        v
 [5] Security baseline: GuardDuty/Security Hub/Config auto-enabled via delegated admin
        |
        v
 [6] Network: IPAM allocation, VPC or RAM subnet share, TGW attachment + route table association
        |
        v
 [7] Access: Identity Center group assignments, CI deploy role trusting Shared Services
        |
        v
 [8] Hand-off: account ID + role ARNs published to a registry / parameter store
```

### AFT account request

```hcl
module "prod_app_c" {
  source = "./modules/aft-account-request"

  control_tower_parameters = {
    AccountEmail              = "aws+prod-app-c@example.com"
    AccountName               = "prod-app-c"
    ManagedOrganizationalUnit = "Production (ou-ab12-prod0001)"
    SSOUserEmail              = "platform-admins@example.com"
    SSOUserFirstName          = "Platform"
    SSOUserLastName           = "Admins"
  }

  account_tags = {
    "cost-center" = "1234"
    "environment" = "prod"
  }

  change_management_parameters = {
    change_requested_by = "platform-team"
    change_reason       = "new payments workload"
  }

  custom_fields = {
    vpc_size = "20"
  }

  account_customizations_name = "prod-baseline"
}
```

### Raw Organizations path

```bash
aws organizations create-account \
  --email aws+prod-app-c@example.com \
  --account-name prod-app-c \
  --role-name OrganizationAccountAccessRole \
  --iam-user-access-to-billing DENY

aws organizations describe-create-account-status --create-account-request-id car-0123456789abcdef
aws organizations move-account --account-id 444444444444 \
  --source-parent-id r-ab12 --destination-parent-id ou-ab12-prod0001
```

| Lifecycle fact | Value / behaviour |
|---|---|
| Account email | Must be globally unique across AWS; plus-addressing works if the mail system supports it |
| `OrganizationAccountAccessRole` | `AdministratorAccess`, trusts the management account root — restrict or replace after baseline |
| Account closure | Enters a **90-day post-closure** period (reopenable via Support), then permanent |
| Closure rate | Capped per rolling 30 days (a percentage of member accounts) — bulk sandbox cleanup must be paced |
| Removing an account from the org | Requires the account to have its own payment method and standalone sign-up info |

**Gotcha:** `create-account` is asynchronous and can fail after minutes (email in use, quota). A
pipeline that does not poll `describe-create-account-status` to `SUCCEEDED` will try to baseline an
account ID that does not exist yet.

---

## Failure Modes and Debugging

| Symptom | Likely cause | Check |
|---|---|---|
| `AccessDenied ... explicit deny in a service control policy` | SCP at some ancestry level | `list-parents` + `list-policies-for-target` per level |
| `AccessDenied ... no service control policy allows` | Allow-list strategy missing a service | Look for an OU without `FullAWSAccess` |
| CloudFront/ACM/IAM calls fail after region SCP | Global service missing from `NotAction` | CloudTrail `awsRegion` = `us-east-1` on the failing call |
| External vendor suddenly cannot read bucket | New RCP enforcing `aws:PrincipalOrgID` | CloudTrail `errorMessage` names resource control policy |
| Control Tower shows landing zone drift | Account moved outside CT, CT SCP edited, OU deleted | Control Tower console drift banner; re-register OU |
| New account missing GuardDuty | Auto-enable not on, or account joined by invitation before setting | `aws guardduty list-members` in delegated admin |
| CI deploy fails after ~60 min | Role chaining 1-hour cap | `AssumeRole` event chain in CloudTrail; use a direct role with longer `MaxSessionDuration` |
| Cross-account access broken after role recreate | Trust policy holds old unique ID `AROA...` | `aws iam get-role --query Role.AssumeRolePolicyDocument` in target |
| Org trail has gaps for one account | Account suspended / left org / trail excluded region | `aws cloudtrail get-trail-status`; S3 prefix `AWSLogs/o-abc123/<acct>/` |
| Duplicate CloudTrail charges | Per-account trails alongside org trail | `aws cloudtrail describe-trails --include-shadow-trails` per account |

```bash
# Effective SCP set for one account, walking the ancestry up to the root
target=333333333333
while :; do
  echo "== $target"
  aws organizations list-policies-for-target --target-id "$target" \
    --filter SERVICE_CONTROL_POLICY --query 'Policies[].Name' --output text
  case "$target" in r-*) break;; esac
  target=$(aws organizations list-parents --child-id "$target" --query 'Parents[0].Id' --output text)
done
```

**Gotcha:** SCP and RCP changes are eventually consistent — allow a short propagation delay before
concluding a policy change "did not work". Retrying instantly and then editing again is how
conflicting half-changes accumulate.

---

## Edge Cases

- **Invited accounts** — accounts that joined by invitation lack `OrganizationAccountAccessRole`;
  create it manually before automation can reach them.
- **Service-linked roles** — immune to SCPs; an SCP "deny all Config changes" does not stop the
  Config SLR. Protect configuration with SCPs on the *human/CI* APIs instead.
- **`aws:RequestedRegion` for global services** — IAM, Organizations, STS global endpoint report
  `us-east-1`; STS regional endpoints report their own region.
- **Suspended accounts** — closing an account does not delete resources immediately; billing stops,
  but data remains during the post-closure period.
- **Moving accounts between orgs** — leave old org, accept invitation to new; SCPs, RAM shares,
  delegated admin and Identity Center assignments all drop, and RAM-shared subnets disappear from
  under running instances.
- **Delegated admin removal** — deregistering a delegated admin for GuardDuty or Security Hub
  disassociates member accounts; findings history in the old admin is not migrated.
- **Tag policy enforcement** — only enforced for listed resource types; a "compliant" report does
  not mean untagged resources do not exist.

**Gotcha:** an account leaving the org loses every SCP instantly — `organizations:LeaveOrganization`
must be denied at the root, or a compromised account admin can remove its own guardrails.

---

## Interview / Review Questions

1. Why is the AWS account, not the VPC or IAM, the primary isolation boundary? Name three things
   that are shared inside an account and separated across accounts.
2. An OU has an SCP allowing only `s3:*` and `ec2:*`. The account under it has `FullAWSAccess`.
   Can a principal in the account call `rds:CreateDBInstance`? Why?
3. Which principals and roles are never affected by SCPs, and what risk does each create?
4. Contrast SCPs and RCPs. Which one stops an external account from reading a bucket whose policy
   allows `"Principal": "*"`?
5. Write the condition that makes a trust policy accept any role in your org but nothing outside it.
   When is `sts:ExternalId` the right tool instead?
6. A CI pipeline assumes `DeployRole` in Shared Services, then chains into `prod` and fails after
   exactly one hour. Explain and fix.
7. Why separate Log Archive from Audit? What controls make the log bucket tamper-evident against an
   administrator?
8. Walk through debugging an `AccessDenied` on `RunInstances` when the identity policy is `*:*`.
   What is your first command and what wording do you look for?
9. What breaks if you deploy a region-restriction SCP with only `iam:*` and `sts:*` exempted?
10. Design the IP plan for 4 regions × 3 environments with EKS. Where do pod IPs come from?
11. What does account vending do that `create-account` alone does not? List the baseline steps.
12. What happens to an account's guardrails, RAM-shared subnets and Identity Center access when it
    is moved to another organization?
13. When would you choose an allow-list SCP strategy over deny-list, and what is the operational cost?
14. What does centralized root access management change compared with vaulting root credentials
    per account?
