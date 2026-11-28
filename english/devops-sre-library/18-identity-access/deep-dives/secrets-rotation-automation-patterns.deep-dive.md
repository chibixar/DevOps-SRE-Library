# Deep Dive: Secrets Rotation Automation Patterns

- **Already covered** — `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md` covers the encryption side of secrets management (envelope encryption, key hierarchies, dynamic secrets as Vault implements them) and the "secret zero" bootstrapping problem.
- **This deep-dive** — goes deeper specifically on **rotation as an operational process**: dynamic secrets as the ideal case, and the dual-credential pattern required when a credential can't be made fully dynamic, including the specific, common failure mode of rotating too eagerly.

---

## Dynamic Secrets as the Rotation Problem's Ideal Solution

The cleanest answer to "how do we rotate this credential safely" is often "don't have a long-lived credential to rotate in the first place."
- **Mechanism** — covered in depth in the cross-referenced deep-dive's dynamic secrets section: Vault's database secrets engine generating a unique, short-TTL credential per consumer/request.
- **Effect** — where that model fully applies, the entire rotation problem this file addresses simply doesn't arise; each credential expires and is discarded on its own short schedule.
- **Why** — no coordinated "swap everyone over" step is ever needed, since nothing is ever shared across more than one consumer in the first place.

```
Dynamic secrets sidestep rotation entirely:
Consumer A requests credential -> gets cred_A (TTL 1 hour) -> expires naturally
Consumer B requests credential -> gets cred_B (TTL 1 hour) -> expires naturally
(cred_A and cred_B are DIFFERENT values -- no "rotation" event ever coordinates
 across A and B, because they never shared a credential to begin with)
```

**Why this deep-dive exists despite dynamic secrets being the ideal**: not every credential CAN be made fully dynamic — some systems have a genuinely singular, shared, long-lived credential by necessity:
- a third-party API's single API key issued once by an external vendor with no per-consumer credential-issuance capability;
- a database credential shared by a legacy application that can't be refactored to request per-connection dynamic credentials;
- a TLS certificate's private key, shared identically by every instance of a horizontally-scaled service.

For exactly these cases — where a single, shared, long-lived credential genuinely exists and periodically needs replacing — the dual-credential rotation pattern is the correct, safe mechanism.

---

## The Dual-Credential Rotation Pattern

```
WRONG sequence (revoke-then-propagate -- the common failure mode):
1. Generate new credential.
2. Revoke the OLD credential immediately.
3. Propagate the new credential to all consuming services.

-- Between steps 2 and 3, EVERY consumer still using the (now-revoked) old
   credential fails authentication, for however long propagation takes to
   reach them.

CORRECT sequence (provision, propagate, confirm, THEN revoke):
1. Provision the NEW credential, with the OLD credential still fully valid
   and unrevoked (most systems supporting rotation allow at least two
   simultaneously-valid credentials/versions for exactly this purpose --
   e.g. AWS IAM access keys support two active keys per IAM user (roles have
   no long-term access keys), specifically to enable this pattern).
2. Propagate the new credential to EVERY consuming service/instance.
3. CONFIRM full propagation -- verify, not merely assume, that every
   consumer is actually now using the new credential (e.g. via metrics/logs
   showing authentication attempts now using the new credential's
   identifier, or an explicit consumer-side acknowledgment mechanism).
4. ONLY AFTER confirmed full propagation: revoke the OLD credential.
```

**Why "confirm full propagation," not merely "propagate and wait a reasonable amount of time," is the step that actually matters**:
- **Elapsed time is not confirmation** — assuming propagation is complete after some elapsed time (without actually verifying it) reintroduces exactly the same risk the dual-credential pattern exists to eliminate, just with extra steps.
- **Who gets missed** — a consumer that failed to pick up the new credential for ANY reason: a stale cached config, a deployment that didn't restart, a consumer that's simply been down/unreachable during the propagation window.
- **Result** — it will still be silently relying on the old credential at the moment it's revoked, producing the exact same outage the pattern was designed to prevent.
- **Worse** — the outage is delayed and now harder to diagnose, because the team believes propagation was already confirmed complete.

---

## Worked Example: A Partial Outage from Premature Revocation

```
Scenario: a shared database credential ("svc_reporting_db_user") is used by
four separate consuming services: ReportGenerator, ScheduledExportJob,
AdminDashboard, and a legacy BatchReconciler service that runs only once
per week (Sunday nights) and has had minimal operational attention in
over a year.

Rotation walkthrough:
T0: New credential "svc_reporting_db_user_v2" is provisioned; old credential
    "v1" remains fully valid and active in the database.
T0+10min: New credential is pushed to ReportGenerator, ScheduledExportJob,
    and AdminDashboard's configuration (via the secrets manager, triggering
    each service to pick up the new value on its next config refresh cycle).
T0+30min: Monitoring confirms ReportGenerator, ScheduledExportJob, and
    AdminDashboard are all now authenticating with "v2" -- their logs show
    successful connections using the new credential identifier. The
    rotation operator, satisfied that "propagation is complete" based on
    these three services' confirmed status, proceeds to revoke "v1".
T0+35min: "v1" is revoked.

THE GAP: BatchReconciler was never included in the propagation step at all
-- it wasn't in the rotation runbook's consumer list, because nobody
currently on the rotation team was aware it existed or that it depended
on this credential; its configuration still references "v1" exclusively,
and it has no scheduled run between T0 and the revocation, so NOTHING
would have surfaced this gap during the rotation window itself.

T0+5 days (the following Sunday night): BatchReconciler runs on its weekly
schedule, attempts to authenticate with "v1" -- now revoked -- and fails
outright. Its failure isn't noticed until Monday morning, when the weekly
reconciliation report it was supposed to produce is missing, triggering
an investigation that eventually traces back to a credential rotation
performed five days earlier, now with "v1" long since revoked and the
original rotation runbook/context no longer front-of-mind for whoever
investigates.
```

**Why this specific failure mode — a genuine partial outage, DELAYED by days — is more insidious than an immediate, obvious failure**:

| Failure timing | Diagnosis |
|---|---|
| Immediate — all four services breaking the moment "v1" is revoked | Noticed and diagnosed quickly, with the rotation event still fresh and the causal link obvious |
| Delayed — surfacing only when an infrequently-run consumer's schedule eventually comes around | Actively obscures the causal connection to the rotation event; the on-call engineer investigating a missing Monday-morning report five days later has no particular reason to immediately suspect "a credential rotation performed the previous Tuesday" |

- **Slower diagnosis** — and the underlying lesson (an incomplete consumer inventory) is easy to miss even after the immediate symptom is fixed.
- **Review question that catches it** — "how did this consumer get left off the rotation list in the first place," not just "how do we fix BatchReconciler's config now."

---

## The Corrected Sequence That Would Have Avoided It

```
1. BEFORE initiating rotation: build (or, better, maintain CONTINUOUSLY, not
   freshly reconstructed per-rotation) a complete, verified inventory of
   every consumer of this credential -- not from institutional memory or
   a potentially-stale runbook, but from an authoritative source (e.g.
   database connection/audit logs over a sufficiently long window, such as
   at least one full month, to catch infrequent/weekly/monthly consumers
   that a shorter observation window would miss entirely).

2. Provision "v2", propagate to EVERY consumer identified in that inventory
   (including BatchReconciler).

3. Confirm propagation using a method that specifically accounts for
   INFREQUENT consumers -- for BatchReconciler specifically, this means
   either triggering a manual test authentication (not waiting for its
   natural weekly schedule to confirm it picked up the new credential)
   or explicitly holding the rotation's final revocation step until AFTER
   its next natural scheduled run has been observed to succeed with "v2" --
   NOT assuming success merely because the more frequently-run consumers
   already confirmed.

4. Only once EVERY identified consumer (including the infrequent ones,
   explicitly verified, not assumed) is confirmed on "v2": revoke "v1".
```

**Why building the consumer inventory from authoritative logs, not institutional memory or an existing runbook, is the specific, generalizable fix**:
- **Not a pattern failure** — the dual-credential PATTERN was followed correctly; steps 1-2 of the correct sequence were followed precisely for the consumers that were known.
- **Actual root cause** — an incomplete CONSUMER INVENTORY, a different and arguably more fundamental problem that no amount of careful sequencing of provision/propagate/confirm/revoke steps fixes if the list of "who needs to be propagated to" is wrong from the start.
- **Generalizes beyond secrets** — any coordinated multi-consumer migration (a schema change, a deprecated API version sunset, a TLS certificate rotation requiring every TLS client to trust a new CA) has this exact same failure mode as its most common root cause: "is our consumer inventory actually complete, verified against an authoritative source, not assumed from memory."

> **Key insight:** worth recognizing as a recurring pattern, not a one-off mistake specific to this one credential.

---

## Gotcha: Automation Can Encode This Mistake Just as Easily as a Human Can

**Automating the dual-credential rotation sequence (a genuinely good practice, reducing the risk of a human skipping a step under time pressure) does not automatically fix an incomplete consumer inventory**.
- **Naive pipeline** — provisions, propagates (to whatever list of consumers it was configured with), waits a fixed time interval, and then revokes.
- **Same failure, faster** — it will happily and efficiently execute exactly the same premature-revocation failure if its consumer list is incomplete, or if "waited a fixed time interval" is substituted for "actually confirmed propagation."
- **What automation changes** — who/what performs each step, not whether each step's underlying assumption (a complete consumer list, genuine confirmation rather than an elapsed-time proxy for confirmation) is actually correct.

**Well-designed pipeline** — explicitly query for active confirmation signals instead of sleeping for a configured duration and then proceeding unconditionally:
1. Check recent authentication logs for continued use of the OLD credential identifier.
2. Refuse to proceed to revocation while any such recent old-credential usage is still observed.
3. Revoke only once that gate passes.

> **Key insight:** this turns "confirm propagation" from a manually-judged step into a genuinely automatable, verifiable gate, not merely a timer.
