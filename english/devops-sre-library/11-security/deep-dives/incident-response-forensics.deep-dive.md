# Deep Dive: Security Incident Forensics

(`10-incident-management` covers general incident response mechanics — roles, severity, communication, blameless postmortems. This deep-dive covers what's specifically *different* about a security incident: the response goal isn't only "restore service," it's "restore service without destroying the evidence needed to understand what an attacker actually did," which routinely pulls directly against the instinct to remediate immediately.)

---

## Why Security Incidents Need a Different First Instinct Than Availability Incidents

| | Availability incident (`10-incident-management`) | Suspected security compromise |
|---|---|---|
| What degrades while you wait | Uptime, continuously | Evidence is preserved while you wait; remediation destroys it |
| Correct default | Mitigate fast — roll back, fail over, restart | Preserve state first, then remediate |
| Cost of acting immediately | Low | Likely destroys the evidence of what the attacker did |

Remediating (kill the process, delete the container, patch the vulnerability, revoke the credential) very likely destroys evidence of:
- which systems the attacker touched;
- what data they accessed or exfiltrated;
- whether they established persistence elsewhere;
- whether this is an isolated incident or one node of a broader compromise.

**Gotcha:** this is the single most consequential mindset shift security forensics requires relative to standard incident response — "fix it fast" is the correct default everywhere else in `10-incident-management`.
- For a suspected compromise, acting before evidence is preserved decides between fully understanding a breach's scope (and confidently declaring it contained)...
- ...versus permanent uncertainty about whether the attacker is still present elsewhere — because the system that would have told you was wiped/restarted/patched before anyone captured its state.

---

## Evidence Preservation: Snapshot Before You Touch Anything

The specific, concrete first action on a suspected-compromised system should be capturing its current state *before* any remediation step — not after:

```
Preservation priority order (volatile evidence degrades/disappears fastest):
1. Running process list, network connections, open file handles (memory-resident,
   gone instantly on process termination or reboot)
2. Full memory snapshot/dump, if feasible (captures in-memory malware, decrypted
   credentials, attacker command history that may never touch disk at all)
3. Disk/volume snapshot (filesystem state, including any files an attacker may delete
   shortly after -- a snapshot taken even seconds too late can miss deleted artifacts)
4. Relevant log exports (see sources below) -- these CAN often be reconstructed after
   the fact from a centralized log aggregator, making them lower urgency than the
   system-local, volatile state above, assuming centralized logging was actually in place
```

```bash
# Example: preserving a suspected-compromised EC2 instance/container BEFORE remediation
aws ec2 create-snapshot --volume-id vol-0abc123 --description "forensic-preserve-INC-4821"
docker commit suspicious-container forensic-preserve:inc-4821    # writable fs only: no memory, no volumes
docker inspect suspicious-container > inc-4821-container-state.json
kubectl exec suspicious-pod -- cat /proc/1/status > inc-4821-process-state.txt   # kubectl cp (tar) copies /proc files as empty
```

**Gotcha:** `docker stop`/`kubectl delete pod`/a node reboot — all extremely routine, low-risk-seeming remediation actions in a normal incident — each independently destroy exactly the volatile evidence (running process memory, active network connections) that's most valuable and least recoverable.
- A security-incident runbook needs an explicit "do not simply restart/delete this" branch, distinct from the standard remediation playbook — precisely because the standard playbook's instincts are wrong here.

---

## Chain of Custody: When It Actually Matters

Chain of custody — a documented, unbroken record of who accessed a piece of evidence, when, and what they did with it — matters when an incident might lead to legal action (prosecution, regulatory reporting, litigation) or a compliance-driven external audit.
- Evidence whose handling can't be accounted for is vulnerable to being challenged or excluded entirely in that context.

```
Minimum chain-of-custody record for forensic evidence:
- Exact timestamp of collection (and the timestamp source's own reliability — see
  01-linux-systems/09-observability clock-skew considerations)
- Who collected it, via what specific command/tool
- Cryptographic hash (SHA-256) of the collected artifact at collection time, to later
  prove it was not altered after collection
- Every subsequent access/copy, logged with who/when/why
```

**Gotcha:** most day-to-day internal security incidents never require formal chain-of-custody rigor — but at hour one you don't reliably know whether this one will.
- **Escalation risk** — a seemingly routine internal compromise can turn out to involve customer PII, triggering regulatory reporting obligations; see this skill's Legal/Compliance confirmation requirement — flag, don't assert, whether a specific incident has legal/regulatory implications.
- **Mitigation** — treat a reasonable minimum evidentiary discipline (timestamped collection, hashing, access logging) as a cheap default for any suspected-compromise investigation.
- **Anti-pattern** — deciding partway through, once evidence was already collected casually, that formal custody now matters, then trying to retroactively reconstruct a chain that was never maintained.

---

## Containment vs Eradication vs Acting Too Early

```
Containment: isolate the affected system/account/credential so the attacker can't do
  further damage or move further laterally, WITHOUT necessarily shutting it down or
  tipping off the attacker that they've been detected (e.g. network-isolating a host
  while leaving it running, or silently revoking just the specific credential used,
  rather than a visible full shutdown).

Eradication: fully remove the attacker's presence -- malware, backdoors, unauthorized
  accounts, persistence mechanisms -- across every system found to be affected.

Eviction too early: acting on a partial understanding of an attacker's footprint --
  killing the one process you've found, revoking the one credential you've confirmed
  compromised -- before the INVESTIGATION has established the full scope, risking that
  a still-undiscovered secondary foothold remains, and that the visible remediation
  action itself alerts the attacker to destroy remaining evidence or accelerate
  whatever they were doing before you can fully map and close every access path.
```

**Gotcha:** the pressure to act immediately on the first confirmed finding is strong and, in most other incident types, correct — but premature, visible remediation against a still-active attacker can backfire.

| Visible signal to the attacker | Possible attacker response |
|---|---|
| A killed process | Accelerate data exfiltration |
| A suddenly-revoked token | Destroy logs/evidence on systems you haven't yet secured |
| A conspicuously rebooted host | Trigger a dormant secondary persistence mechanism, knowing the clock is running |

> **Key insight:** this is why containment (quiet, surgical isolation) is a separate, earlier phase than eradication (loud, comprehensive cleanup) — and why "we found it, let's just kill it right now" is not automatically right without first assessing whether it tips off a still-active adversary before investigation is complete.

---

## Log Sources Specifically Useful for Security Forensics

| Source | What it reveals |
|---|---|
| Cloud API audit logs (CloudTrail, GCP Audit Logs, Azure Activity Log) | Every control-plane action taken against cloud resources — who created/modified/deleted what, from which IP/identity, critical for determining whether an attacker pivoted from a compromised workload into broader cloud account access |
| Process execution logs (auditd, eBPF-based runtime security tooling like Falco) | What actually executed on a host/container, including short-lived processes that may never appear in any other log, revealing an attacker's actual commands run |
| Network flow logs (VPC Flow Logs, Cilium/Hubble flow logs) | Connection-level metadata (source, destination, port, byte counts) even without full packet content, useful for identifying unexpected egress destinations (a likely exfiltration or C2 callback indicator) or lateral movement between internal hosts that shouldn't normally communicate |
| Kubernetes audit logs | API-server-level record of every request against the cluster's API, useful for the equivalent of cloud-API-audit-log analysis at the cluster-control-plane layer (see `06-kubernetes`) |

**Gotcha:** every one of these sources is only useful if retention was configured *before* the incident.
- CloudTrail retention set to 90 days, or Kubernetes audit logging not enabled at all (not the default in many managed cluster configurations), means the historical window an investigation needs may simply not exist by the time anyone asks.
- Forensic log-source readiness is a decision made in advance — it cannot be improvised retroactively once an incident is underway.

---

## Worked Example: A Suspected Compromised Container — The Correct Sequence

An alert fires: a container in the `payments-api` namespace is observed making outbound connections to an IP address with no legitimate business relationship to the service, flagged by a Falco runtime rule (`Outbound connection to non-allowlisted IP from payments-api namespace`).

**Incorrect, instinct-driven first response**: immediately `kubectl delete pod` to "stop the bleeding," then investigate after.

**Correct forensic-preserving sequence**:

```
1. CONTAIN without destroying: relabel the pod so no existing allow policy selects it (policies
   are additive: a new one cannot override an allow), then apply a deny-all NetworkPolicy for
   the new label -- the pod keeps running, its process/memory state intact. Already-open
   connections may survive (CNI-dependent), so verify the suspicious connection is gone.
   kubectl label pod suspicious-pod app- quarantine=true
   kubectl apply -f isolate-pod-netpol.yaml

2. PRESERVE volatile state before anything else changes:
   kubectl exec suspicious-pod -- cat /proc/1/status > inc-evidence/proc-status.txt
   kubectl exec suspicious-pod -- ls -la /proc/1/fd > inc-evidence/open-fds.txt
   kubectl logs suspicious-pod --all-containers > inc-evidence/container-logs.txt
   kubectl logs suspicious-pod --previous > inc-evidence/prior-container-logs.txt   # only if it restarted
   # snapshot the underlying node's disk if the compromise might have touched the
   # host itself, not just the container's own filesystem

3. PRESERVE the container filesystem state:
   docker commit <container-id> forensic-preserve:inc-4821
   # or, for containerd-based runtimes, an equivalent checkpoint/export mechanism

4. GATHER correlated evidence from OTHER sources, without touching the pod further:
   - Cloud API audit logs: did this pod's associated IAM role/service account perform
     any unusual control-plane actions in the same time window?
   - Network flow logs: what OTHER internal hosts did this pod communicate with
     recently, establishing whether this is an isolated compromise or part of a
     broader lateral-movement pattern?
   - Kubernetes audit logs: was this pod's image/config modified recently, or was
     an exec/port-forward session opened into it by an unexpected identity?

5. ONLY once the above preservation and initial-scope investigation is complete:
   proceed to eradication -- redeploy the service from a known-clean image/commit,
   rotate every credential the compromised pod's ServiceAccount had access to
   (not just the one confirmed-used credential, since the investigation in step 4
   may not have found every access the attacker achieved), and retain the preserved
   evidence (steps 2-3) for the postmortem and any compliance/legal follow-up.
```

**Why this sequence specifically avoids the two failure modes above:**

| Step | What it avoids |
|---|---|
| 1 — NetworkPolicy-based containment | Stops further damage/exfiltration without a visible, attacker-noticeable shutdown and without destroying the pod's running state |
| 2-3 — preservation | Captures exactly the volatile evidence that `kubectl delete pod` would have discarded permanently |
| 4 — correlated evidence before eradication | Defers eradication until scope is reasonably understood, instead of remediating the one confirmed indicator and declaring victory while a broader foothold may remain |

> **Key insight:** the postmortem can state, with actual evidence rather than inference, what the attacker accessed and for how long — which a faster-but-evidence-destroying response would have left permanently unknowable.
