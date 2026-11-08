# Deep Dive: IAM Policy Evaluation Logic

> **Scope:** how AWS decides Allow or Deny for one API request — every policy type, the order and
> combination rules, same-account vs cross-account, KMS and role trust specifics, conditions, ABAC,
> and how to debug a denial. Baseline IAM facts are in `../aws.md` (IAM section). Organisation
> structure and SCP strategy are in `multi-account-landing-zone-design.deep-dive.md`. Workload
> federation (OIDC → STS) is in `../../18-identity-access/deep-dives/workload-identity-federation-cloud.deep-dive.md`;
> general policy-engine design in `../../18-identity-access/deep-dives/authorization-policy-engines-opa-cedar.deep-dive.md`;
> KMS envelope encryption in `../../11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`.

---

## Table of Contents

- [The Request Context](#the-request-context)
- [Policy Types](#policy-types)
- [The Evaluation Algorithm](#the-evaluation-algorithm)
- [Same-Account vs Cross-Account](#same-account-vs-cross-account)
- [Role Trust Policies and Role Assumption](#role-trust-policies-and-role-assumption)
- [KMS Key Policies and the Double Lock](#kms-key-policies-and-the-double-lock)
- [SCPs and RCPs](#scps-and-rcps)
- [Permissions Boundaries](#permissions-boundaries)
- [Session Policies](#session-policies)
- [Policy Grammar Pitfalls](#policy-grammar-pitfalls)
- [Condition Keys and Operators](#condition-keys-and-operators)
- [ABAC With Tags](#abac-with-tags)
- [Confused Deputy and Service Principals](#confused-deputy-and-service-principals)
- [Worked Example: Cross-Account Encrypted S3 Read](#worked-example-cross-account-encrypted-s3-read)
- [Debugging Denials](#debugging-denials)
- [Operational Reference](#operational-reference)
- [Interview and Review Questions](#interview-and-review-questions)

---

## The Request Context

Every signed API call becomes a **request context** that policies are matched against.

| Context element | Example | Matched by |
|---|---|---|
| Principal | `arn:aws:sts::111111111111:assumed-role/app/i-0abc` | `Principal`, `aws:PrincipalArn`, `aws:PrincipalTag/*` |
| Action | `s3:GetObject` | `Action` / `NotAction` |
| Resource | `arn:aws:s3:::data-bucket/reports/q3.csv` | `Resource` / `NotResource` |
| Environment | source IP, VPC endpoint, time, TLS, region | `aws:SourceIp`, `aws:SourceVpce`, `aws:CurrentTime`, `aws:SecureTransport`, `aws:RequestedRegion` |
| Resource data | tags on the target | `aws:ResourceTag/*`, service keys (`s3:prefix`) |
| Request data | tags/values being set | `aws:RequestTag/*`, `aws:TagKeys`, `iam:PermissionsBoundary` |

> **Key insight:** policies never see "the user". They see a context of key-value pairs. Every
> "why is this denied" question is "which policy statement matched or failed to match which
> context key" — debugging means reconstructing the context.

**Gotcha:** one console click or SDK call may issue several API actions (e.g. listing a bucket in the
console calls `s3:ListAllMyBuckets`, `s3:GetBucketLocation`, `s3:ListBucket`). A policy that allows the
action you thought of still fails on a companion action — check CloudTrail for the actual `eventName`.

---

## Policy Types

| Type | Attached to | Grants? | Limits? | Scope |
|---|---|---|---|---|
| **Identity-based** (managed, inline) | User, group, role | **Yes** | — | Principal |
| **Resource-based** | Bucket, key, queue, topic, role (trust), Lambda, Secrets Manager, ECR | **Yes** | — | Resource, can name other accounts |
| **Permissions boundary** | User or role | No | **Yes** — caps identity policies | One principal |
| **SCP** (Organizations) | Root, OU, account | No | **Yes** — caps principals in member accounts | Org-wide, principals |
| **RCP** (Organizations, Nov 2024) | Root, OU, account | No | **Yes** — caps access to resources in member accounts | Org-wide, resources |
| **Session policy** | Passed at `AssumeRole*` / `GetFederationToken` | No | **Yes** — caps that session | One session |
| **ACLs** (S3, legacy) | Bucket/object | Yes | — | Cross-account grants without JSON |
| **VPC endpoint policy** | Interface/gateway endpoint | No | **Yes** — caps traffic through that endpoint | Network path |

> **Key insight:** only **identity-based** and **resource-based** policies (and legacy ACLs) grant.
> Everything else is a filter. An empty SCP or boundary does not give access — it removes it.

**Gotcha:** VPC endpoint policies are a forgotten layer. A request denied with
"no VPC endpoint policy allows" succeeds from a laptop and fails from the private subnet — the identity
and resource policies are fine, the endpoint policy is the default-replaced restrictive one.

---

## The Evaluation Algorithm

AWS's documented flow for a request (simplified; follow the order top to bottom):

```
                    ┌──────────────────────────────┐
request context ──► │ 1. Any explicit Deny in ANY  │── yes ──► DENY (final)
                    │    applicable policy?        │
                    └──────────────┬───────────────┘
                                   │ no
                    ┌──────────────▼───────────────┐
                    │ 2. RCPs apply (resource in   │── no Allow ──► DENY (implicit)
                    │    member account)?          │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 3. SCPs apply (principal in  │── no Allow ──► DENY (implicit)
                    │    member account)?          │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 4. Resource-based policy     │── Allow (same account, see notes) ──► ALLOW
                    │    allows this principal?    │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 5. Identity-based policy     │── no Allow ──► DENY (implicit)
                    │    allows?                   │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 6. Permissions boundary      │── no Allow ──► DENY (implicit)
                    │    (if set) allows?          │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 7. Session policy (if any)   │── no Allow ──► DENY (implicit)
                    │    allows?                   │
                    └──────────────┬───────────────┘
                                   ▼
                                 ALLOW
```

### As a formula

```
Same account:
  ALLOW iff  no explicit Deny
        AND  (RCP allows, if RCPs apply) AND (SCP allows, if SCPs apply)
        AND  ( resource policy allows the principal
               OR (identity allows AND boundary allows AND session policy allows) )

Cross account:
  ALLOW iff  no explicit Deny in either account
        AND  caller-account SCPs allow AND resource-account RCPs allow
        AND  identity policy (+ boundary + session policy) in caller account allows
        AND  resource policy in resource account allows the caller
```

### Same-account resource-policy nuance

| Resource policy names | Boundary / session policy implicit deny limits it? |
|---|---|
| IAM user ARN | No |
| Role **session** ARN (`assumed-role/...`) | No |
| Role ARN (`role/app`) | **Yes** — boundary and session policy still apply |
| Account (`:root`) | Delegates to identity policy — identity must allow |

This follows AWS's published evaluation documentation; confirm edge cases with the policy simulator
before relying on them.

**Gotcha:** "explicit Deny wins" applies across **every** policy type including SCPs, RCPs, boundaries,
session and endpoint policies. A Deny with a `Condition` that accidentally matches (e.g.
`aws:SourceIp` on requests that arrive via a service or VPC endpoint, where the key is absent or
different) blocks everything.

---

## Same-Account vs Cross-Account

| Scenario | Identity policy needed | Resource policy needed |
|---|---|---|
| Same account, S3/SQS/SNS/Lambda | Either one suffices | Either one suffices |
| Same account, **KMS key** | Only if key policy delegates to IAM | **Yes** (key policy is authoritative) |
| Same account, **role trust** | Only if trust names `:root` | **Yes** (trust policy) |
| Cross account, any resource | **Yes**, in caller account | **Yes**, in resource account |
| Cross account, resource without resource policies (e.g. EC2, RDS) | — | Not possible — assume a role in the target account |

```json
// Bucket policy in account B (222222222222) allowing a role in account A
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowAccountAReader",
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/MyRoleInAccountA" },
    "Action": ["s3:GetObject"],
    "Resource": "arn:aws:s3:::account-b-bucket/*"
  }, {
    "Sid": "AllowList",
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/MyRoleInAccountA" },
    "Action": "s3:ListBucket",
    "Resource": "arn:aws:s3:::account-b-bucket"
  }]
}
```

- **Bucket vs object ARN** — `s3:ListBucket` applies to the bucket ARN; `s3:GetObject` to
  `bucket/*`. Mixing them up is the most common S3 policy bug.
- **Role ARN in Principal is resolved to a unique ID** — delete and recreate the role and the policy
  shows `AROA...` and no longer matches the new role. Re-save the policy after recreating roles.
- **Object Ownership** — new buckets default to `BucketOwnerEnforced` (since April 2023), disabling ACLs;
  objects written cross-account are owned by the bucket owner.

**Gotcha:** "my role has `s3:*` on `*`, why is cross-account access denied?" — the identity policy only
lets the role *attempt* the call. Without the bucket policy (and the KMS key policy, if SSE-KMS) in the
target account naming it, the answer is always Deny.

---

## Role Trust Policies and Role Assumption

A role has two policy faces: the **trust policy** (resource-based — who may assume) and **permission
policies** (identity-based — what the session may do).

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/ci-runner" },
    "Action": ["sts:AssumeRole", "sts:TagSession"],
    "Condition": {
      "StringEquals": { "sts:ExternalId": "b7f1c0de-vendor-42" },
      "StringLike": { "aws:PrincipalArn": "arn:aws:iam::111111111111:role/ci-*" }
    }
  }]
}
```

| Assumption call | Who calls | Trust principal |
|---|---|---|
| `AssumeRole` | IAM principal | `"AWS": "<arn or account>"` |
| `AssumeRoleWithWebIdentity` | OIDC token holder (EKS IRSA, GitHub Actions, GitLab CI) | `"Federated": "arn:aws:iam::<acct>:oidc-provider/<issuer>"` + `sub`/`aud` conditions |
| `AssumeRoleWithSAML` | SAML assertion holder | `"Federated": "arn:aws:iam::<acct>:saml-provider/<name>"` |
| Service | EC2, Lambda, ECS tasks | `"Service": "ec2.amazonaws.com"` etc. |

### Session properties

| Property | Value |
|---|---|
| `MaxSessionDuration` | 1–12 h per role (default 1 h) |
| Role chaining (role → role) | Session capped at **1 hour** regardless of `MaxSessionDuration` |
| `sts:ExternalId` | Third-party confused-deputy protection |
| `sts:SourceIdentity` | Persisted identity across chained sessions, visible in CloudTrail |
| Session tags | Passed with `sts:TagSession`, usable as `aws:PrincipalTag/*` |

**Gotcha:** an OIDC trust policy without a `sub` condition trusts **every** workload of that issuer — for
GitHub Actions that is every repository on GitHub. Always pin
`token.actions.githubusercontent.com:sub` (or the GitLab/EKS equivalent) with `StringEquals` or a narrow
`StringLike`.

---

## KMS Key Policies and the Double Lock

The **key policy** is the primary authority for a KMS key. IAM policies count only if the key policy
delegates to the account.

```json
{
  "Sid": "Enable IAM User Permissions",
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::222222222222:root" },
  "Action": "kms:*",
  "Resource": "*"
}
```

| Key policy contains | IAM policy alone grants `kms:Decrypt`? |
|---|---|
| Root delegation statement above | **Yes**, for principals in that account |
| Only named principals | **No** — principal must be named in the key policy |
| Neither (locked key) | No one — recovery needs AWS Support |

### KMS-specific mechanics

- **Grants** — temporary, programmatic permissions (`kms:CreateGrant`) used by EBS, RDS, and others to
  use a key on your behalf; list with `aws kms list-grants`.
- **`kms:ViaService`** — restrict use to calls made through a service:
  `"kms:ViaService": "s3.ap-southeast-1.amazonaws.com"`.
- **`kms:EncryptionContext:*`** — bind decryption to context (e.g. S3 passes `aws:s3:arn`).
- **Cross-account** — key policy in the key's account names the external principal **and** the
  external principal's identity policy allows `kms:Decrypt` on the key ARN.

```bash
aws kms get-key-policy --key-id <key-id> --policy-name default --output text
aws kms list-grants --key-id <key-id>
```

**Gotcha:** keys created by IaC with a hand-written key policy frequently omit the root delegation
statement. Every IAM policy in the account then has no effect on that key, and the error looks
identical to a missing IAM permission.

---

## SCPs and RCPs

| | **SCP** | **RCP** (Nov 2024) |
|---|---|---|
| Restricts | Principals in member accounts | Resources in member accounts |
| Affects external principals | No | **Yes** — caps access from anyone, including other orgs |
| Management account | Not affected | Not affected |
| Service-linked roles | Not affected | — |
| Services supported | All | Initially S3, STS, KMS, SQS, Secrets Manager; list expanding |
| Default policy | `FullAWSAccess` attached | `RCPFullAWSAccess` attached |
| Max per target | 10 | 5 |
| Size | 10,240 characters | 5,120 characters |

### Inheritance

```
Root          [FullAWSAccess]
 └─ OU prod   [FullAWSAccess, DenyRegionsOutsideApSoutheast]
     └─ Acct  [FullAWSAccess]

Effective = intersection down the path: an action must be allowed at EVERY level
            and not denied at ANY level.
```

### Deny-list SCP (common pattern)

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyOutsideAllowedRegions",
    "Effect": "Deny",
    "NotAction": ["iam:*", "organizations:*", "sts:*", "support:*", "cloudfront:*", "route53:*", "budgets:*"],
    "Resource": "*",
    "Condition": {
      "StringNotEquals": { "aws:RequestedRegion": ["ap-southeast-1", "ap-southeast-5"] },
      "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/OrgBreakGlass" }
    }
  }]
}
```

### RCP data-perimeter pattern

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
      "StringNotEqualsIfExists": { "aws:PrincipalOrgID": "o-exampleorgid" },
      "BoolIfExists": { "aws:PrincipalIsAWSService": "false" }
    }
  }]
}
```

- **Language** — historically SCP `Allow` statements could not use `Condition` or specific `Resource`;
  AWS expanded SCP language support in 2025. Check current docs before relying on conditional Allows.
- **Global services** — `iam`, `organizations`, `route53`, `cloudfront`, `sts` endpoints resolve to
  `us-east-1`; region-deny SCPs must exempt them via `NotAction`.

**Gotcha:** SCPs do not apply to the management account. Workloads in the management account are
outside every guardrail — keep it empty of workloads.

---

## Permissions Boundaries

A boundary caps what a specific user or role's identity policies can grant.

```
Effective = identity policy ∩ boundary   (and resource-policy nuance above)

identity: s3:*, dynamodb:*, iam:*
boundary: s3:*, dynamodb:*, logs:*
result:   s3:*, dynamodb:*            (iam:* dropped, logs:* never granted)
```

### Self-service role creation pattern

1. Platform defines `TeamBoundary` (deny `iam:*` except on own path, deny org/billing, allow team-tagged
   resources).
2. Teams get `iam:CreateRole`/`iam:PutRolePolicy`/`iam:AttachRolePolicy` **only** with the boundary
   condition.
3. Teams cannot remove or change the boundary.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "CreateRolesOnlyWithBoundary",
    "Effect": "Allow",
    "Action": ["iam:CreateRole", "iam:PutRolePermissionsBoundary"],
    "Resource": "arn:aws:iam::123456789012:role/team-a/*",
    "Condition": { "StringEquals": { "iam:PermissionsBoundary": "arn:aws:iam::123456789012:policy/TeamBoundary" } }
  }, {
    "Sid": "ManagePoliciesOnBoundedRoles",
    "Effect": "Allow",
    "Action": ["iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRolePolicy"],
    "Resource": "arn:aws:iam::123456789012:role/team-a/*",
    "Condition": { "StringEquals": { "iam:PermissionsBoundary": "arn:aws:iam::123456789012:policy/TeamBoundary" } }
  }, {
    "Sid": "NoBoundaryEscape",
    "Effect": "Deny",
    "Action": ["iam:DeleteRolePermissionsBoundary", "iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion"],
    "Resource": ["arn:aws:iam::123456789012:policy/TeamBoundary", "arn:aws:iam::123456789012:role/*"]
  }, {
    "Sid": "PassOnlyTeamRoles",
    "Effect": "Allow",
    "Action": "iam:PassRole",
    "Resource": "arn:aws:iam::123456789012:role/team-a/*"
  }]
}
```

**Gotcha:** forgetting to deny `iam:CreatePolicyVersion` on the boundary policy itself lets a team edit
the boundary to `*`. Also scope `iam:PassRole` — without it a team can pass an admin role to a Lambda
they control and escalate.

---

## Session Policies

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::222222222222:role/data-reader \
  --role-session-name ticket-review \
  --duration-seconds 3600 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::reports/2026/11/*"}]}'
```

| Property | Detail |
|---|---|
| Inline `--policy` | Up to 2,048 characters (packed size limit applies) |
| Managed `--policy-arns` | Up to 10 |
| Effect | Session = role permissions ∩ session policy |
| Use | Per-request least privilege, broker services, multi-tenant SaaS |

**Gotcha:** session policies cannot add permissions. A broker that "grants" a tenant extra access via a
session policy still fails if the role itself lacks it — and a role broad enough for all tenants makes the
session policy the only isolation, so test it as a security boundary.

---

## Policy Grammar Pitfalls

| Element | Trap | Safe use |
|---|---|---|
| `NotAction` + `Allow` | Grants **every other action**, including future services | Only in Deny statements or with a tight Resource |
| `NotPrincipal` + `Deny` | Must list the role ARN **and** session ARN, or denies the principal you meant to exempt | Use `Principal: "*"` + `ArnNotLike aws:PrincipalArn` |
| `NotResource` + `Allow` | Grants everything except a few resources | Avoid |
| Wildcard in Principal | `"AWS": "*"` = anyone, including anonymous for S3 | Pair with `aws:PrincipalOrgID` condition |
| `"Version": "2008-10-17"` | Policy variables (`${aws:username}`) not supported | Always `2012-10-17` |
| Action case | Actions are case-insensitive; ARNs are case-sensitive | Copy ARNs exactly |
| Resource for list ops | `s3:ListBucket` on `bucket/*` never matches | Bucket ARN for bucket-level actions |

### Multiple values and keys

| Structure | Logic |
|---|---|
| Multiple condition **operators** in one statement | AND |
| Multiple **keys** under one operator | AND |
| Multiple **values** for one key | OR |
| Multiple **statements** | Evaluated independently; any Allow allows, any Deny denies |

```json
"Condition": {
  "StringEquals": { "aws:RequestedRegion": ["ap-southeast-1", "ap-southeast-5"] },
  "Bool": { "aws:SecureTransport": "true" }
}
```

→ (region is `ap-southeast-1` **OR** `ap-southeast-5`) **AND** TLS.

**Gotcha:** policy size limits bite before logic does — managed policy 6,144 characters, inline role
policies 10,240 aggregate, 20 managed policies per role by default. Splitting large policies across
attachments works; compressing with wildcards often over-grants.

---

## Condition Keys and Operators

### Operators

| Operator family | Examples | Note |
|---|---|---|
| String | `StringEquals`, `StringLike`, `StringNotEquals` | `Like` supports `*` and `?` |
| ARN | `ArnLike`, `ArnEquals` | Prefer over String for ARNs |
| Numeric / Date | `NumericLessThan`, `DateGreaterThan` | — |
| Bool | `Bool` | `"true"` / `"false"` as strings |
| IP | `IpAddress`, `NotIpAddress` | CIDR |
| Null | `Null` | `"true"` = key absent |
| `...IfExists` | `StringEqualsIfExists` | Match if key absent |
| Set operators | `ForAllValues:`, `ForAnyValue:` | Multi-valued keys (`aws:TagKeys`) |

### High-value global keys

| Key | Use | Trap |
|---|---|---|
| `aws:PrincipalOrgID` | Allow anyone in the org | Not present for service principals |
| `aws:SourceVpce` / `aws:SourceVpc` | Bucket only via endpoint | Present only for requests via an endpoint |
| `aws:SourceIp` | Office IP restriction | **Absent/meaningless via VPC endpoints and AWS services** |
| `aws:ViaAWSService` | Allow when a service calls on your behalf | Combine with IP denies |
| `aws:CalledVia` | Which services were in the chain (e.g. CloudFormation) | Multi-valued |
| `aws:MultiFactorAuthPresent` / `aws:MultiFactorAuthAge` | Require recent MFA | Absent for long-term access keys → use `BoolIfExists` carefully |
| `aws:SecureTransport` | Deny HTTP | — |
| `aws:RequestedRegion` | Region guardrails | Global services report us-east-1 |
| `aws:SourceArn` / `aws:SourceAccount` | Confused-deputy protection for service principals | — |
| `aws:PrincipalIsAWSService` | Exempt service principals from perimeter denies | — |

```json
{
  "Sid": "DenyNonOfficeUnlessViaService",
  "Effect": "Deny",
  "Action": "*",
  "Resource": "*",
  "Condition": {
    "NotIpAddress": { "aws:SourceIp": ["203.0.113.0/24"] },
    "Bool": { "aws:ViaAWSService": "false" }
  }
}
```

**Gotcha:** `"Bool": {"aws:MultiFactorAuthPresent": "false"}` in a Deny does **not** catch long-term
access keys — the key is absent, not false. Use `"BoolIfExists": {"aws:MultiFactorAuthPresent": "false"}`
to deny both.

---

## ABAC With Tags

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "SameTeamOnly",
    "Effect": "Allow",
    "Action": ["ec2:StartInstances", "ec2:StopInstances", "ec2:RebootInstances"],
    "Resource": "arn:aws:ec2:*:*:instance/*",
    "Condition": { "StringEquals": { "aws:ResourceTag/team": "${aws:PrincipalTag/team}" } }
  }, {
    "Sid": "TagOnCreateWithOwnTeam",
    "Effect": "Allow",
    "Action": ["ec2:RunInstances", "ec2:CreateTags"],
    "Resource": ["arn:aws:ec2:*:*:instance/*", "arn:aws:ec2:*:*:volume/*"],
    "Condition": {
      "StringEquals": { "aws:RequestTag/team": "${aws:PrincipalTag/team}" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["team", "env", "service"] }
    }
  }, {
    "Sid": "RunInstancesSupportingResources",
    "Effect": "Allow",
    "Action": "ec2:RunInstances",
    "Resource": ["arn:aws:ec2:*:*:subnet/*", "arn:aws:ec2:*:*:security-group/*",
                 "arn:aws:ec2:*:*:network-interface/*", "arn:aws:ec2:*::image/*", "arn:aws:ec2:*:*:key-pair/*"]
  }, {
    "Sid": "NoRetagging",
    "Effect": "Deny",
    "Action": ["ec2:CreateTags", "ec2:DeleteTags"],
    "Resource": "*",
    "Condition": { "Null": { "aws:ResourceTag/team": "false" }, "StringNotEquals": { "aws:ResourceTag/team": "${aws:PrincipalTag/team}" } }
  }]
}
```

| | RBAC (ARN lists) | ABAC (tags) |
|---|---|---|
| New resource | Policy update | Tag on create |
| New team | New role + policy | Same policy, new tag value |
| Audit | Read the policy | Read policy **and** every tag |
| Failure mode | Policy sprawl | Tag drift = privilege drift |
| Support | All services | Varies per service and action — check service authorization reference |

> **Key insight:** in ABAC the security boundary moves from policy documents to **who can write tags**.
> Lock `CreateTags`/`TagResource` for the authorisation tag keys, and source principal tags from the IdP
> (SAML/OIDC session tags) so users cannot self-assign a team.

**Gotcha:** many actions do not support `aws:ResourceTag` (e.g. some `List*`/`Describe*`). A pure ABAC
policy silently denies those; add explicit non-tag statements for read-only discovery actions.

---

## Confused Deputy and Service Principals

```
 Attacker account ──"please process bucket X"──► Service (deputy) ──uses its own principal──► Your bucket X
                                                                    (your policy trusts the service)
```

- **Problem** — a resource policy trusting `Service: sns.amazonaws.com` lets SNS topics in **any**
  account publish to your queue.
- **Fix** — always pair service principals with `aws:SourceArn` and/or `aws:SourceAccount`.

```json
{
  "Effect": "Allow",
  "Principal": { "Service": "sns.amazonaws.com" },
  "Action": "sqs:SendMessage",
  "Resource": "arn:aws:sqs:ap-southeast-1:111122223333:orders",
  "Condition": { "ArnEquals": { "aws:SourceArn": "arn:aws:sns:ap-southeast-1:111122223333:order-events" } }
}
```

| Cross-account third party | Control |
|---|---|
| SaaS vendor assumes your role | `sts:ExternalId` unique per customer |
| AWS service writes to your bucket (logs, CloudTrail) | `aws:SourceArn` + `aws:SourceAccount` |
| Org-internal | `aws:PrincipalOrgID` / `aws:ResourceOrgID` |

**Gotcha:** `aws:SourceArn` is only populated when a service acts on behalf of a resource. For direct
principal calls it is absent — a Deny keyed on it with `StringNotEquals` (no `IfExists`) blocks normal
callers.

---

## Worked Example: Cross-Account Encrypted S3 Read

**Setup:** role `etl` in account A (111111111111) reads `s3://reports-b/2026/` in account B
(222222222222). Objects use SSE-KMS with CMK `k-b` in account B. Both accounts in one org; prod OU SCP
restricts regions to `ap-southeast-1`.

### Required statements

| # | Where | Policy type | Statement |
|---|---|---|---|
| 1 | A | Identity (role `etl`) | Allow `s3:GetObject` on `arn:aws:s3:::reports-b/*`, `s3:ListBucket` on bucket |
| 2 | A | Identity (role `etl`) | Allow `kms:Decrypt` on `arn:aws:kms:ap-southeast-1:222222222222:key/k-b` |
| 3 | B | Bucket policy | Allow principal `arn:aws:iam::111111111111:role/etl` the same S3 actions |
| 4 | B | KMS key policy | Allow principal `role/etl` `kms:Decrypt` (optionally `kms:ViaService` s3) |
| 5 | Org | SCP (A) | Region allowed, no deny on s3/kms |
| 6 | Org | RCP (B), if any | Principal is in org → allowed |
| 7 | A (if used) | VPC endpoint policy | Allows `reports-b` bucket |

### Evaluation trace for `GetObject reports-b/2026/q3.csv`

| Step | Check | Result |
|---|---|---|
| Explicit deny | None in A identity, SCP, B bucket, RCP, endpoint | pass |
| SCP (A) | `FullAWSAccess` + region deny not triggered (`ap-southeast-1`) | pass |
| RCP (B) | `aws:PrincipalOrgID` matches | pass |
| Identity (A) | Statement 1 | Allow |
| Resource (B) | Statement 3 | Allow |
| S3 → KMS `Decrypt` (via S3, on behalf of `etl`) | Statement 2 + 4 | Allow |
| **Outcome** | | **200 OK** |

### Failure variants

| Missing | Error seen |
|---|---|
| Statement 3 | `AccessDenied` from S3, no KMS call made |
| Statement 4 | `AccessDenied` from S3 — message mentions KMS / `kms:Decrypt` in recent SDKs; CloudTrail in B shows denied `Decrypt` |
| Statement 2 | Same as above, CloudTrail in A/B shows identity-policy implicit deny |
| `ListBucket` on bucket ARN | `GetObject` of a missing key returns 403 not 404 |
| Endpoint policy | `AccessDenied ... no VPC endpoint policy allows` |

**Gotcha:** the KMS denial surfaces as an S3 `AccessDenied`, sending people to fix the bucket policy
for hours. Check CloudTrail in the **key's** account for `Decrypt` events with `errorCode`.

---

## Debugging Denials

### Order of investigation

1. **Read the error message** — many services now state the policy type: `with an explicit deny in a
   service control policy`, `because no identity-based policy allows the s3:GetObject action`,
   `because no resource-based policy allows`, `no VPC endpoint policy allows`, `no permissions boundary
   allows`.
2. **Decode encoded messages** (EC2 and some others):
   `aws sts decode-authorization-message --encoded-message <msg>` (needs `sts:DecodeAuthorizationMessage`).
3. **Confirm who you are** — `aws sts get-caller-identity`; IRSA/instance-role fallbacks are common.
4. **CloudTrail** — find the event, read `errorCode`, `errorMessage`, `userIdentity.arn`,
   `sessionContext`, `vpcEndpointId`, `sourceIPAddress`.
5. **Simulate** — check identity + resource + boundary with the simulator.
6. **Walk the layers** — explicit deny → SCP/RCP → resource → identity → boundary → session → endpoint.

```bash
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111111111111:role/etl \
  --action-names s3:GetObject kms:Decrypt \
  --resource-arns arn:aws:s3:::reports-b/2026/q3.csv \
  --query 'EvaluationResults[].[EvalActionName,EvalDecision,MatchedStatements[].SourcePolicyId]'

aws iam simulate-custom-policy \
  --policy-input-list file://identity.json \
  --permissions-boundary-policy-input-list file://boundary.json \
  --resource-policy file://bucket.json \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::reports-b/2026/q3.csv

aws cloudtrail lookup-events \
  --lookup-attributes AttributeKey=EventName,AttributeValue=GetObject \
  --start-time 2026-11-30T01:00:00Z --max-results 20
```

### Tool coverage

| Tool | Identity | Resource | Boundary | SCP | RCP | Endpoint | Note |
|---|---|---|---|---|---|---|---|
| Error message | — | — | — | — | — | — | Fastest pointer; coverage varies per service |
| Policy simulator | Yes | If supplied | Yes | Partial, depends on context | Check docs | No | Narrower than production evaluation |
| CloudTrail | Ground truth | | | | | | Data events (S3 object) must be enabled |
| Access Analyzer validation | Lint | Lint | | | | | `validate-policy` finds grammar/security issues |
| Access Analyzer custom checks | `check-no-new-access`, `check-access-not-granted` | | | | | | CI gate for policy changes |
| Access Analyzer unused access (2023) | Unused roles, keys, permissions | | | | | | Least-privilege trimming |

```bash
aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://identity.json
aws accessanalyzer check-no-new-access --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY
```

**Gotcha:** IAM is eventually consistent. A role created and used within seconds (CI creating a role then
immediately assuming it) fails intermittently with `AccessDenied` or `InvalidClientTokenId`. Add a short
retry with backoff rather than treating the first failure as a policy bug.

---

## Operational Reference

### Limits

| Item | Default |
|---|---|
| Managed policy size | 6,144 characters |
| Inline policies per role (aggregate) | 10,240 characters |
| Inline policies per user / group (aggregate) | 2,048 / 5,120 characters |
| Managed policies per role / user | 20 (raisable to 25) / 10 (raisable to 20) |
| Trust policy size | 2,048 characters (raisable to 8,192) |
| Managed policy versions | 5 |
| SCP / RCP size | 10,240 / 5,120 characters |
| SCPs / RCPs per target | 10 / 5 |
| Role session duration | 1–12 h; 1 h when chained |
| Session policy inline | 2,048 characters |

### Decision cheat table

| Question | Answer |
|---|---|
| Does an SCP grant? | No — only filters |
| Does a boundary grant? | No — only filters |
| Same account, bucket policy allows role ARN, identity silent | Allowed (subject to boundary/session for role ARN) |
| Cross account, identity allows, bucket silent | Denied |
| KMS, key policy names no one, IAM allows | Denied unless root delegation present |
| Explicit Deny in SCP, explicit Allow everywhere else | Denied |
| SCP on management account | Not applied |

---

## Interview and Review Questions

1. **Walk through IAM evaluation order.** — Explicit deny anywhere → RCP → SCP → resource policy →
   identity → boundary → session; implicit deny by default.
2. **Can an SCP grant permissions?** — No. SCPs and boundaries only filter; identity and resource
   policies grant.
3. **Cross-account S3 read denied although the role has `s3:*`. Why?** — Bucket policy in the target
   account must also allow; add KMS key policy if SSE-KMS.
4. **Why does an IAM policy with `kms:Decrypt` have no effect?** — Key policy lacks the root delegation
   statement; key policy is authoritative.
5. **SCP vs RCP?** — SCP caps principals in your accounts; RCP caps access to resources in your
   accounts, including from external principals.
6. **How do you let teams create roles safely?** — Mandatory permissions boundary via
   `iam:PermissionsBoundary` condition, deny boundary edits, scope `iam:PassRole`.
7. **What is wrong with `NotAction` in an Allow?** — Grants all other actions including future ones.
8. **Why does `aws:SourceIp` break requests through a VPC endpoint?** — Requests via endpoints carry
   private IPs (or none for service calls); use `aws:SourceVpce` / `aws:ViaAWSService`.
9. **How do you enforce MFA for access keys too?** — `BoolIfExists` on `aws:MultiFactorAuthPresent`
   false in a Deny.
10. **What is the confused-deputy risk with service principals?** — Any account's resource can use the
    service against you; add `aws:SourceArn`/`aws:SourceAccount`.
11. **Why must OIDC trust policies pin `sub`?** — Otherwise every workload from that issuer can assume
    the role.
12. **Fastest ground truth for a denial?** — The error message policy-type phrase, then CloudTrail
    `errorMessage` in the right account.
