# Deep Dive: Identity Provider Outage Blast Radius

Tier 1 and the SSO/zero-trust deep-dives cover how centralized identity providers (IdPs) work; this deep-dive covers the specific operational risk of that centralization — what actually breaks, what keeps working, and the break-glass procedures that bridge the gap, when the IdP itself is unavailable.

---

## What Actually Breaks vs What Keeps Working During an IdP Outage

```
BREAKS immediately during an IdP outage:
- Any NEW login attempt -- a user without an existing valid session cannot
  authenticate at all, since the IdP (the only component that can verify
  credentials/issue new tokens) is unreachable.
- Any session/token explicitly requiring RE-AUTHENTICATION (step-up auth
  for a sensitive action, a session that's already expired and needs renewal).
- Any token INTROSPECTION-based validation (per `oauth2-oidc-flows.deep-dive.md`'s
  introspection-vs-self-contained comparison) -- a Resource Server configured
  to check token validity against the IdP in real time fails closed the
  moment the IdP is unreachable, even for an otherwise still-valid token.

KEEPS WORKING during an IdP outage:
- Any already-issued, NOT-YET-EXPIRED session/token, validated via
  SELF-CONTAINED verification (a JWT whose signature is checked locally
  against a cached/pinned public key, with no live call back to the IdP) --
  the Resource Server can continue validating these tokens entirely
  independently of the IdP's current availability, right up until the
  token's own `exp` claim is reached.
```

**Why this nuance is the single most important, and most frequently misunderstood, operational fact about IdP outages**:
- **"The IdP is down" ≠ "authentication is down"** in any absolute sense — it specifically means "new authentication and re-authentication are down."
- **Existing sessions survive** — already-authenticated, actively-used sessions can continue functioning completely normally for as long as their tokens remain valid, provided the Resource Servers validating them use self-contained (not introspection-based) validation.

| Validation choice | IdP outage experience |
|---|---|
| Self-contained JWT validation | "Most logged-in users barely notice anything" |
| Live introspection | "Every single request everywhere fails immediately" |

> **Key insight:** this single architectural choice determines the outage experience independent of the outage's actual root cause or duration.

---

## Session/Token Lifetime as a Direct Blast-Radius Control

```
Short-lived tokens (e.g. 5-15 minute access tokens, refreshed frequently
via a refresh token that itself requires periodic IdP contact):
  Blast radius of an IdP outage: SMALL duration-wise for individual tokens,
  but tokens expire and require IdP-contacted refresh FREQUENTLY -- an
  outage lasting longer than the token lifetime starts breaking even
  already-authenticated users' sessions as their tokens naturally expire
  and can't be renewed.

Long-lived tokens (e.g. several-hour or day-long access tokens, less
frequent refresh):
  Blast radius of an IdP outage: LARGER if the token IS somehow compromised
  (a stolen long-lived token remains valid and exploitable for a correspondingly
  longer window) -- but an IdP outage of moderate duration has comparatively
  LESS impact on already-logged-in users, since their existing tokens simply
  keep working for longer without needing IdP contact at all.
```

**Why this is a genuine, explicit trade-off requiring a deliberate choice, not a default to leave unexamined**:

| Change | Benefit | Directly and proportionally increases |
|---|---|---|
| Shorten token lifetime | Smaller exploitation window of a potentially-compromised token | Operational blast radius of any future IdP outage — more sessions failing sooner as their shorter-lived tokens expire during the outage window |
| Lengthen token lifetime | More resilient to brief IdP outages | The damage a single compromised token can do before it naturally expires |

- **No universal optimum** — there is no lifetime value that optimizes both dimensions simultaneously.
- **Deciding factor** — which risk (a compromised-token's exploitation window, vs an IdP-outage's user-facing blast radius) the organization is more exposed to or more concerned about for a given system's actual risk profile.
- **Make it explicit** — state it as an explicit decision, not an unexamined default inherited from a framework's out-of-the-box setting.

---

## Break-Glass Emergency Access: The Deliberately Out-of-Band Account

```
The problem break-glass solves: if EVERY administrative access path routes
through the primary IdP (fully centralized authentication, by design, for
every single system including the ones an on-call engineer would need
during an incident), then an IdP outage renders the organization UNABLE
TO ADMINISTER its own systems at precisely the moment administrative
access might be most urgently needed (e.g. to diagnose/fix the IdP outage
itself, or to respond to a DIFFERENT, concurrent incident that happens to
coincide with the IdP outage).

Break-glass design: a small number of emergency admin accounts/credentials
that explicitly do NOT depend on the primary IdP for authentication --
e.g. a local admin account on critical systems, a separate, independently-
secured credential store, or a hardware-key-only authentication path that
bypasses the centralized IdP's own login flow entirely.
```

```
Hardening requirements specific to break-glass accounts (these are NOT
optional refinements -- an under-hardened break-glass account is itself
a severe standing risk, precisely because it's designed to bypass the
organization's normal, centralized access controls):

- Credentials stored in a SEPARATE, independently-secured location (e.g.
  a physical safe, or a secrets vault with its OWN independent auth path
  not dependent on the same IdP) -- never alongside routine operational
  secrets.
- Usage must be HEAVILY audited -- every single use of a break-glass
  credential should trigger an immediate, high-priority alert to security
  leadership, since legitimate use should be rare and exceptional by design.
- Access to the break-glass credential itself should require MULTIPLE
  people/approval (a two-person control, or at minimum logged single-use
  access with mandatory post-use review) specifically because it bypasses
  the organization's normal authorization checks entirely.
- Regularly TESTED (a break-glass procedure that's never actually
  exercised is frequently discovered to be broken -- an expired
  certificate, a decommissioned bastion host, a credential nobody
  remembers the location of -- precisely at the moment it's needed most).
```

**Why "regularly tested" is the single most commonly neglected requirement, and the most consequential one**:
- **Rarely used → silently rots** — a break-glass procedure is, by its very nature, used rarely, which makes it the piece of an organization's access architecture most likely to silently rot without anyone noticing, since nothing in normal day-to-day operations exercises it.
- **How it rots** — an account that's expired, a bastion host decommissioned in an unrelated infrastructure cleanup, institutional knowledge of its location lost to attrition.
- **Paper vs practice** — an organization with a well-documented break-glass procedure on paper that has never actually attempted to use it in a drill has, in practice, an unverified and frequently non-functional procedure.

**Gotcha:** discovering this during an actual emergency (precisely the worst possible time) is a recurring, well-documented failure pattern.

---

## Worked Incident Walkthrough: An IdP Outage Survived, Then a Gap Exposed

```
T0 (09:00 UTC): The organization's central IdP experiences a significant
outage (a backend database issue on the IdP vendor's side) lasting
approximately 4 hours.

T0+5min: On-call engineers notice elevated login failures via monitoring,
but existing employee sessions across most internal tools (built using
self-contained JWT validation, access tokens with an 8-hour lifetime
issued earlier that morning before the outage began) continue functioning
completely normally -- most of the workforce, already logged in since
the start of their workday, experiences NO disruption at all, because
their tokens expire only after the outage ends.

T0+2hr: Only tokens that were already close to expiry (issued before
05:00 UTC, for example by night-shift or early staff) have reached the end
of their lifetime and fail to refresh. The fraction of failing sessions
grows slowly for as long as the outage lasts -- this is the
self-contained-validation "keeps working until expiry" window running out
in real time, tracking how long each individual user's token had left at
the moment the outage began.

T0+4hr: IdP outage resolves. New logins and token refreshes succeed again
immediately; the incident is functionally over from an availability
perspective.

GAP EXPOSED, discovered in the post-incident review: throughout the
ENTIRE 4-hour window, new-employee ONBOARDING (first-ever login for
anyone starting that day) and ALL password-reset flows were completely
blocked, since both of these specifically require fresh IdP-mediated
authentication with no possible self-contained-token fallback (there's
no pre-existing valid token for someone who has never logged in, or whose
password reset specifically requires live IdP interaction). Additionally,
the review reveals that the organization's documented break-glass
procedure for granting emergency IT-admin access to manually assist
affected new hires referenced a bastion host that had been decommissioned
eight months earlier during an unrelated infrastructure consolidation
project -- the procedure, had anyone actually needed to invoke it during
this outage, would have failed.
```

**Why the "incident was survived" framing, while true for the majority of the existing workforce, significantly understates the actual gap**:
- **What worked** — the self-contained token validation design genuinely did its job exactly as intended; most users experienced no disruption, a real and meaningful resilience property worth correctly crediting to that architectural choice.
- **Two different claims** — "most existing users were fine" and "the organization's access-management capability was fully intact" are not the same.
- **Obscured impact** — new-hire onboarding and password resets being fully blocked for 4 hours is a real, material business impact that the "survived the outage" framing can obscure if the post-incident review stops at "existing sessions kept working."
- **What the review must examine separately** — the categories of access that have NO self-contained-token fallback available at all, by their very nature (first-time auth, credential reset).
- **Break-glass failure** — discovered only in review rather than during the incident itself (fortunately, since it wasn't actually needed this time); exactly the kind of untested-break-glass risk described above, caught this time by luck rather than by design.

**The corrective actions this walkthrough's gap should drive**:
1. Explicitly identify and document, in advance, which access categories (onboarding, password reset, any flow requiring fresh IdP interaction with no token-based fallback) have NO graceful degradation path during an IdP outage, rather than discovering this reactively during a live incident.
2. Establish and, critically, REGULARLY TEST a break-glass procedure specifically covering these categories, not just infrastructure-admin break-glass access.
3. Revisit the break-glass documentation/asset-inventory process to ensure decommissioned infrastructure referenced by a break-glass runbook is caught and the runbook updated as part of routine infrastructure change management, not left to be discovered only during an actual emergency.
