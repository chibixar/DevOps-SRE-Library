# Deep Dive: Threat Modeling Methodology

(Tier 1 `11-security/security.md` covers defense-in-depth and least-privilege as standing principles — threat modeling is the structured *process* for deciding where those principles need to be applied hardest for a specific system, before it's built or when its architecture changes.)

---

## STRIDE: A Systematic Enumeration Framework, Not a Checklist to Rush Through

STRIDE (originally Microsoft's framework) decomposes "what could go wrong, security-wise" into six categories, each mapping to a violated security property — its value is forcing a *systematic* pass over a design rather than relying on whatever threats happen to come to mind first (which tends to over-represent whatever vulnerability class the reviewer most recently read about):

| Category | Violates | Representative question for infrastructure systems |
|---|---|---|
| **S**poofing | Authentication | Can an entity convincingly claim to be someone/something it isn't? |
| **T**ampering | Integrity | Can data or code be modified by someone unauthorized, in transit or at rest? |
| **R**epudiation | Non-repudiation | Can an actor perform an action and later credibly deny having done it, due to missing/forgeable audit records? |
| **I**nformation disclosure | Confidentiality | Can data be read by someone unauthorized to read it? |
| **D**enial of service | Availability | Can a legitimate user be prevented from getting service? |
| **E**levation of privilege | Authorization | Can an entity perform an action beyond what it's authorized to do? |

**Gotcha:** STRIDE is a *categorization and enumeration* tool, not an automatic threat generator.
- Walking all six letters for every component forces breadth, but doesn't substitute for understanding the specific system's data flows and trust relationships.
- A shallow pass that assigns one generic concern per letter and stops ("S: someone could spoof a user, mitigated by auth" — done) produces an illusion of thoroughness without the depth that makes threat modeling useful.
- The categories are prompts for investigation, not a form to fill in quickly.

---

## Data-Flow Diagrams and Explicit Trust Boundaries

The companion technique to STRIDE is drawing an explicit Data Flow Diagram (DFD):

| DFD element | Represents |
|---|---|
| Processes (boxes) | Your running components |
| Data stores (open-ended rectangles) | Databases, queues, buckets |
| External entities | Actors outside your control, like end users or third-party APIs |
| Data flows (arrows) | Data moving between elements |
| **Trust boundaries** (critical) | Explicit lines where data crosses from one trust level to another — public internet into your edge, an unauthenticated zone into an authenticated zone, a less-privileged service into a more-privileged one |

```
[External User] --(1: HTTPS request)--> |TRUST BOUNDARY: internet -> edge|
     --> [API Gateway] --(2: internal RPC)--> |TRUST BOUNDARY: edge -> internal network|
     --> [Admin Service] --(3: SQL query)--> |TRUST BOUNDARY: app -> data store|
     --> [(Database)]
```

**Why trust boundaries are the real point of the exercise:**
- **Where bugs live** — the overwhelming majority of real-world vulnerabilities occur at a trust boundary crossing, where data moving from a less-trusted context into a more-trusted one is not (or is insufficiently) validated, re-authenticated, or re-authorized.
- **Where scrutiny is cheaper to skip** — an input already validated twice *within* the same trust zone (two internal services that already trust each other, both behind the same authentication layer) is far lower-risk than the single crossing point where external, attacker-controlled input first enters the system.

**Gotcha:** threat modeling that draws data flows without marking trust boundaries explicitly spreads attention evenly across the whole diagram instead of concentrating it where it's warranted — at every line the diagram crosses from one trust level into a higher one.

---

## Cadence: Design-Time Exercise vs Ongoing Practice

```
One-time-at-design-time model: threat model produced once, during initial architecture
  review, before the system is built. Cheap, fits naturally into a design-review process.
  Risk: becomes stale the moment the architecture changes (a new external integration added,
  a new data store introduced, an internal-only service made internet-facing) without the
  threat model being revisited to reflect it.

Ongoing-practice model: threat model is a living document, explicitly revisited on every
  material architecture change (new trust boundary introduced, new data classification
  handled, new external dependency added) -- not re-done from scratch each time, but
  incrementally updated at exactly the diagram regions that changed.
```

**Gotcha:** the practical failure mode isn't picking the wrong cadence in the abstract — "revisit on architecture change" requires someone to recognize when a change is architecturally significant enough, and that recognition doesn't happen automatically.
- **Explicit trigger** — e.g. "any PR adding a new external-facing endpoint or a new trust boundary crossing requires a threat-model-diff as part of review".
- **Without one** — a team defaults to the one-time-at-design-time model by neglect, not by deliberate choice, leaving the threat model's assumptions silently invalidated by subsequent, unreviewed architectural drift.

---

## Worked Example: Threat-Modeling a Simple Internal Admin API

**The system**: an internal admin API lets support engineers look up and modify customer account status (suspend/reactivate). It's reachable only from the internal VPN-connected network (not public internet), authenticates callers via an internal SSO-issued JWT, and writes directly to the primary customer database.

```
[Support Engineer's browser] --(1: HTTPS + JWT)--> |TRUST BOUNDARY: VPN-only network -> admin API|
    --> [Admin API service] --(2: direct SQL UPDATE)--> |TRUST BOUNDARY: app -> primary DB|
    --> [(Customer DB — shared with production customer-facing services)]
```

**STRIDE walkthrough, focused specifically at the two marked trust boundaries:**

- **Spoofing** (boundary 1): JWT validation confirms *an* SSO identity — but does the API verify the JWT's audience claim is specifically "admin-api," or would a JWT issued for an unrelated internal tool (e.g. an internal wiki) also pass, since both were issued by the same SSO?
  - **This is the concrete gap found**: the API validates the JWT signature and expiry, but not the `aud` claim — any valid internal SSO token, regardless of what it was originally issued for, is accepted.
- **Tampering** (boundary 2): is the admin action (suspend/reactivate) logged with enough detail (which engineer, which account, old/new status, timestamp) to support later audit, or does the direct SQL `UPDATE` simply happen with no separate audit trail beyond the database's own row-level `updated_at`?
- **Repudiation** (boundary 2): if no separate, append-only audit log exists, a support engineer who suspends the wrong account (accidentally or maliciously) leaves no record distinguishing "the admin API did this at engineer X's request" from any other process that might have touched that row — the database alone cannot attribute the change to a specific actor if the application layer didn't record it.
- **Information disclosure** (boundary 1): does the API's account-lookup response return more customer data (full payment details, full address history) than a support engineer's task actually requires, given the API sits behind only network-level (VPN) + identity (JWT) controls, with no additional field-level authorization?
- **Denial of service**: is there rate limiting on this internal API at all, given VPN access is often treated as "already trusted enough" that DoS protections get skipped for internal-only endpoints — a single misbehaving internal script issuing a tight loop of lookups could degrade the primary customer database, which is *shared* with production customer-facing traffic.
- **Elevation of privilege** (boundary 1, the audience gap again): because any internal SSO token is accepted regardless of intended audience, an engineer with access to a lower-privilege internal tool's token (if that token happened to leak, or if that tool has a vulnerability exposing tokens) could present it to the admin API and be treated as a legitimate admin-API caller.

**The concrete missing control identified**: JWT audience-claim validation at trust boundary 1.
- **The fix** — narrow and specific: validate `aud == "admin-api"` (or equivalent) on every incoming token, rejecting any token issued for a different internal consumer, even though it carries a validly-signed, non-expired SSO identity.

> **Key insight:** this gap was invisible from a component-level security review ("is authentication implemented? yes, JWT validation exists") — it only became visible by explicitly tracing the trust boundary and asking what, specifically, crosses it and what's actually checked at that exact crossing point.

**Why this matters as the illustrative point of the whole exercise:** that is exactly the discipline STRIDE-plus-DFD is designed to force, and exactly the kind of finding a generic "do we have auth" checklist review would not surface.
