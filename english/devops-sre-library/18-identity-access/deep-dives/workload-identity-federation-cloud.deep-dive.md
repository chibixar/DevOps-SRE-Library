# Deep Dive: Workload Identity Federation for CI/CD

- **Tier 1 coverage** — `18-identity-access/identity-access.md`'s "Workload Identity & Federation" section covers the basic GitHub Actions-to-AWS OIDC flow and flags the trust-policy `Condition` scoping gotcha at a summary level.
- **This deep-dive** — the actual token exchange mechanics, why this model is a meaningfully different security posture than static credentials (not just a "best practice" label), and a concrete misconfiguration and its consequence in full detail.

---

## Why Static Cloud Credentials in CI Secrets Are a Standing Liability

```
Traditional pattern: an AWS IAM user's long-lived access key + secret key pair
is generated once, stored as a CI system's encrypted secret variable, and
used by every pipeline run indefinitely until someone manually rotates it.

Problems inherent to this model, independent of how well the secret is
"protected":
- The credential is valid indefinitely (until manual rotation), regardless
  of whether any given pipeline run actually needed access at that moment.
- Anyone with access to view/export CI secrets (a CI admin, a misconfigured
  log that accidentally echoes an env var, a compromised CI runner) obtains
  a credential usable from ANYWHERE, not just from within a legitimate
  pipeline run -- the credential itself carries no inherent binding to
  "this specific pipeline, this specific commit, this specific moment."
- Rotation is an operational chore someone has to remember to do, and in
  practice is frequently neglected for years at a time precisely because
  nothing forces it.
```

**Why this is the core problem, not merely "secrets can leak"**:
- **Unbounded standing access** — even a *perfectly* protected static credential (never logged, never leaked, encrypted at rest) still represents it.
- **Inherent risk** — its risk profile doesn't depend on whether it's ever actually mishandled; it's inherent to the credential's indefinite validity and lack of built-in context-binding.
- **Same reasoning, new boundary** — the "secret zero" and dynamic-secrets reasoning covered in `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`'s dynamic secrets section, applied specifically to the CI-to-cloud-provider authentication boundary.

---

## The Actual OIDC Token Exchange Flow

```
1. A GitHub Actions workflow job requests a short-lived OIDC ID token from
   GitHub's own built-in OIDC token endpoint (automatically available inside
   a job granted `permissions: id-token: write`, no stored secret needed):

   curl -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
        "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com"

2. GitHub issues a signed JWT, scoped specifically to THIS workflow run,
   with claims identifying exactly which repository/branch/workflow/actor
   produced it:

   {
     "iss": "https://token.actions.githubusercontent.com",
     "sub": "repo:my-org/my-infra-repo:ref:refs/heads/main",
     "aud": "sts.amazonaws.com",
     "repository": "my-org/my-infra-repo",
     "ref": "refs/heads/main",
     "workflow": "deploy.yml",
     "exp": 1700000900   -- valid for minutes, not indefinitely
   }

3. The job presents this token to AWS STS:

   aws sts assume-role-with-web-identity \
     --role-arn arn:aws:iam::123456789012:role/github-ci-deploy-role \
     --role-session-name github-actions-deploy \
     --web-identity-token "$GITHUB_OIDC_TOKEN"

4. AWS STS validates: (a) the token's signature against GitHub's published
   OIDC provider public keys (established once via an AWS IAM OIDC Identity
   Provider resource trusting token.actions.githubusercontent.com), and
   (b) the IAM role's trust policy Condition block against the token's
   claims (sub, aud) -- if both checks pass, STS issues TEMPORARY AWS
   credentials (access key, secret key, session token), valid for a
   bounded duration (commonly 1 hour, configurable up to the role's max
   session duration).

5. The job uses these temporary credentials for the rest of its run.
   No long-lived AWS access key was ever generated, stored, or transmitted
   at any point in this entire flow.
```

**Why this is a meaningfully different security posture, not just a different mechanism for the same risk**: the credential issued in step 4 is:
- **(a) Short-lived by construction** — minutes to an hour, not indefinitely valid.
- **(b) Context-bound** — only obtainable in the first place by presenting a token GitHub would only issue to a workflow run matching specific, auditable claims (this exact repo, this exact branch, at this exact moment).
- **(c) Zero standing secret** — there's nothing to leak from a CI secrets store, because nothing long-lived was ever stored there.

| Leaked credential | Exploitation window | Regeneration by attacker |
|---|---|---|
| Static key | Unbounded, until manual rotation | Not needed — the key itself is the access |
| Temporary credential from this flow | Bounded and short — expires on its own | Impossible without ALSO being able to pass through the same GitHub-identity-bound token issuance step again |

---

## The Trust Policy Condition Block: Where the Actual Security Boundary Lives

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
      },
      "StringLike": {
        "token.actions.githubusercontent.com:sub": "repo:my-org/my-infra-repo:ref:refs/heads/main"
      }
    }
  }]
}
```

**The scoping mistake, precisely**:

| Policy block | What it proves | What it does not prove |
|---|---|---|
| `Principal.Federated` | AWS will accept *some* validly-GitHub-issued token — GitHub's OIDC provider is trusted as an identity source | *Which* GitHub repository/branch/workflow that token is allowed to represent for the purpose of assuming *this specific role* |
| `Condition` — `sub` claim match | The narrowing — exclusively here | — |

- **Failure** — omitting the `sub` match, or writing it too broadly, leaves the `Principal` trust technically correct (this really is GitHub's OIDC provider) while the actual authorization scope is far wider than intended.

```
Too broad (the mistake): Condition matching only "repo:my-org/*" (any repo in
  the org) or, worse, omitting the sub condition check entirely (matching
  only aud) -- either of these technically "work" (OIDC federation is
  configured, tokens are validated, nothing is obviously broken) while
  granting this role to EVERY repository in the organization, or in the
  worst case every GitHub repository anywhere whose workflow requests a
  token with this audience, far beyond the single infra-deployment repo
  this role was actually intended for.
```

---

## Worked Example: A Misconfigured Trust Policy Granting Cross-Repo Access

```
Scenario: Org "my-org" has two repositories:
  - my-infra-repo: the legitimate, intended user of a highly privileged
    "github-ci-deploy-role" (full write access to production AWS resources).
  - marketing-site-repo: an unrelated, much lower-trust repository
    (a simple static marketing website, maintained by a different, smaller
    team with less security scrutiny on its CI workflow changes) in the SAME
    GitHub organization.

The trust policy was configured with:
  "StringLike": { "token.actions.githubusercontent.com:sub": "repo:my-org/*" }

-- intended, at the time, as a shortcut to "avoid having to update the trust
policy every time we rename the infra repo or add a new branch," but with
the unintended side effect of matching ANY repository in "my-org", including
marketing-site-repo.

Incident walkthrough:
1. A contributor (possibly with lower scrutiny on their PR, since this repo
   is considered low-stakes) adds a new GitHub Actions workflow step to
   marketing-site-repo's CI pipeline -- innocuous-looking, or in a malicious
   scenario, deliberately added by an attacker who gained write access to
   this lower-security repo specifically BECAUSE it's less scrutinized than
   the infra repo.
2. That workflow step requests an OIDC token exactly as shown in the flow
   above, with sub = "repo:my-org/marketing-site-repo:ref:refs/heads/main".
3. The workflow calls sts:AssumeRoleWithWebIdentity against
   "github-ci-deploy-role" -- the SAME role intended only for my-infra-repo.
4. AWS STS checks the Condition: does "repo:my-org/marketing-site-repo:..."
   match the pattern "repo:my-org/*"? YES -- the wildcard matches ANY
   repository under "my-org", not just the intended one.
5. STS issues temporary, highly-privileged production AWS credentials to a
   workflow running in the marketing website's repository -- a repository
   with no legitimate business need for, and likely much less rigorous
   review process around, production infrastructure access.
```

**Why this specific failure mode is dangerous precisely because nothing appears broken**:
- **Everything worked as configured** — the OIDC federation works, token validation succeeds, temporary credentials are issued correctly per the (flawed) policy.
- **No signal** — no error, no alert, no obviously anomalous log entry distinguishing this from a legitimate assumption by the intended repo, because from AWS's perspective, the policy's condition was satisfied exactly as written.
- **Where the bug lives** — purely in the *scope* of what was written, not in any runtime malfunction.

> **Key insight:** this is a configuration-review problem, not something that would surface through normal operational monitoring.

**The fix**: scope the `sub` condition to the exact repository and branch, never a wildcard spanning multiple repositories:

```json
"StringEquals": {
  "token.actions.githubusercontent.com:sub": "repo:my-org/my-infra-repo:ref:refs/heads/main"
}
```

**Gotcha — scoping to the repository alone, without the branch, is often still too broad**:

| `sub` scope | Who can assume the role |
|---|---|
| `repo:my-org/*` | Any repository in the org — the incident above |
| `repo:my-org/my-infra-repo:*` (any ref in that repo) | A workflow running against an arbitrary feature branch — potentially one an attacker has pushed to, if they have any write access to the repo at all, even without merge rights to `main` |
| `repo:my-org/my-infra-repo:ref:refs/heads/main` | Only the specific protected branch |
| A specific GitHub Environment with its own required-reviewers protection rule | Better still — GitHub Actions supports embedding the environment name in the token's claims specifically for this purpose |

For any role granting meaningful production access, pin the `ref` portion of the `sub` claim (or the environment), not just the repository name alone.

**Claim format:** the `sub` values above are the name-only format. Repositories created, renamed or transferred after 2026-07-15 (not GitHub Enterprise Server) default to immutable subjects, `repo:my-org@123456/my-infra-repo@456789:ref:refs/heads/main`, and older ones can opt in. Write the condition in the format the repository actually emits.

---

## Cross-Reference: Where This Fits Alongside Pipeline and IaC Practices

- **Pipeline-side half** — how the CI job itself is structured to request and use these credentials, and how the corresponding Terraform/Terragrunt IAM role and OIDC provider resources are defined and reviewed, is covered operationally in `04-terraform-terragrunt`'s pipeline coverage and `terragrunt-skyro`-style IRSA/assumable-role patterns referenced there.
- **This deep-dive's focus** — specifically the identity/trust mechanics and the scoping failure mode, not the Terraform resource definitions themselves.
- **Broader principle** — "never store a long-lived secret where a platform-native identity primitive already exists" is the same one covered for in-cluster workloads via IRSA/Workload Identity in `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`'s "Secret Zero" section.

> **Key insight:** CI-to-cloud federation is the same pattern applied one layer further up the pipeline — from the CI system to the cloud provider rather than from a running workload to a secrets manager.
