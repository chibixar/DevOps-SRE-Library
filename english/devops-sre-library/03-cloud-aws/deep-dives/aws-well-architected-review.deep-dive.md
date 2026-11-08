# Deep Dive: The Well-Architected Review as a Method

> **Scope:** running a Well-Architected Review as a genuine engineering review, not as a
> procurement ritual. The pillars overlap heavily with material covered properly elsewhere —
> `20-finops-cost-optimization` for cost, `11-security` for security controls,
> `16-sre-practices` for reliability and operational practice,
> `10-incident-management` for the operational excellence feedback loop. This file is about the
> **method**: what to ask, how to run the session, how to triage what comes out, and where the
> framework stops being useful.

---

## Table of Contents

- [What the Framework Is and Is Not](#what-the-framework-is-and-is-not)
- [The Six Pillars](#the-six-pillars)
- [Pillar 1 — Operational Excellence](#pillar-1--operational-excellence)
- [Pillar 2 — Security](#pillar-2--security)
- [Pillar 3 — Reliability](#pillar-3--reliability)
- [Pillar 4 — Performance Efficiency](#pillar-4--performance-efficiency)
- [Pillar 5 — Cost Optimization](#pillar-5--cost-optimization)
- [Pillar 6 — Sustainability](#pillar-6--sustainability)
- [How to Actually Run a Review](#how-to-actually-run-a-review)
- [HRIs and Triage](#hris-and-triage)
- [Where the Framework Is Useful and Where It Is Theatre](#where-the-framework-is-useful-and-where-it-is-theatre)
- [Worked Example: An Abbreviated Review](#worked-example-an-abbreviated-review)
- [Operational Reference](#operational-reference)

---

## What the Framework Is and Is Not

| It **is** | It is **not** |
|---|---|
| A structured question set that makes implicit assumptions explicit | A certification, audit, or compliance control |
| A forcing function for conversations teams avoid | A measure of architectural quality |
| A shared vocabulary between engineering and leadership | A substitute for design review or threat modelling |
| A way to surface **unknown unknowns** across six axes at once | Prescriptive — it asks questions, it does not mandate answers |
| A prioritisation input | A prioritisation output |

> **Key insight:** the framework's actual value is **question coverage**, not the answers. A team that thinks hard about reliability every day will learn almost nothing from the Reliability pillar — and will learn a great deal from the Sustainability or Operational Excellence pillar they never think about. The review is a breadth instrument used to find the axis you have been neglecting, not a depth instrument.

### The structure

```
Framework
  └── 6 Pillars
        └── Design Principles (the "why")
              └── Questions   (OPS 1..11, SEC 1..11, REL 1..12, PERF 1..5, COST 1..11, SUS 1..6)
                    └── Best Practices  (checkboxes, ~50-60 per pillar)
                          └── Improvement Plan items
Lenses: Serverless, SaaS, Data Analytics, Machine Learning, IoT, Financial Services,
        Healthcare, Games, HPC, Migration, Container Build
```

A **Lens** overlays domain-specific questions. Use the Serverless Lens for a Lambda-heavy workload; use the SaaS Lens for anything multi-tenant. Running only the base framework on a multi-tenant SaaS misses the tenant-isolation questions entirely, and tenant isolation is where multi-tenant systems actually fail.

**Gotcha:** the Well-Architected Tool is scoped to a **workload**, not an account or an organisation. Defining the workload boundary too broadly ("all of production") produces findings so generic they are unactionable; too narrowly ("this one Lambda") misses the systemic issues. The right granularity is **one service with one owning team and one on-call rotation** — the unit that can actually act on the findings.

---

## The Six Pillars

| Pillar | Core question | Most commonly neglected |
|---|---|---|
| **Operational Excellence** | Can we run, observe, and change this safely? | By everyone, because it has no incident attached to it |
| **Security** | Can we detect and contain a compromise? | Detection and response, not prevention |
| **Reliability** | Does it survive the failures we know happen? | Testing the recovery, not designing it |
| **Performance Efficiency** | Are we using the right resources, sized correctly? | Revisiting choices made 3 years ago |
| **Cost Optimization** | Do we know what this costs and why? | Attribution — knowing *which* feature costs what |
| **Sustainability** | Are we minimising the resources consumed per unit of work? | Almost universally |

---

## Pillar 1 — Operational Excellence

### Design principles

- Perform operations as code
- Make frequent, small, reversible changes
- Refine operations procedures frequently
- Anticipate failure
- Learn from all operational failures
- Use managed services
- Implement observability for actionable insights

### The questions a reviewer actually asks

| # | Question | What you are really probing |
|---|---|---|
| OPS 1 | How do you determine what your priorities are? | Is there a written relationship between business outcomes and engineering work, or is it whoever shouts loudest? |
| OPS 2 | How do you structure your organisation to support business outcomes? | Who owns this at 3 a.m. and do they have the authority to fix it? |
| OPS 4 | How do you implement observability? | Can you answer a question you did not anticipate, or only read pre-built dashboards? |
| OPS 5 | How do you reduce defects and improve flow? | What is the lead time from commit to production, and what is the change failure rate? |
| OPS 6 | How do you mitigate deployment risks? | Can you roll back in under 5 minutes without a human decision tree? |
| OPS 8 | How do you utilise workload observability? | Are alerts tied to **user-visible symptoms** or to resource metrics? |
| OPS 10 | How do you manage workload and operations events? | Is there a documented severity scale and does anyone follow it? |
| OPS 11 | How do you evolve operations? | Do postmortem actions get completed, or do they decay in a backlog? |

### Probing questions that get real answers

Generic questions get generic answers. These do not:

- "Walk me through the last production incident. Start from the first alert." — reveals detection, escalation, tooling and runbook quality in one narrative.
- "What percentage of your on-call pages last month were actionable?" — if the answer is below ~70%, alerting is the finding.
- "Show me the rollback for the deploy you did yesterday." — not the documented procedure, the actual command.
- "How long between a commit merging and it running in production?"
- "What is the oldest open action item from a postmortem?"

### Common real-world findings

| Finding | Frequency | Typical risk |
|---|---|---|
| Runbooks exist but are stale, untested, or written for an audience that already knows the answer | Very high | Medium |
| Alerts fire on CPU/memory rather than SLIs; 60%+ of pages are non-actionable | Very high | **High** |
| No documented, practised rollback — "we roll forward" is the stated strategy with no evidence it is faster | High | **High** |
| Deployment requires manual steps not in version control | High | Medium |
| Postmortem actions have no owner and no due date | High | Medium |
| Single person holds critical operational knowledge | High | **High** |
| No dashboard shows the user-facing SLI; only infrastructure metrics | High | High |

See `16-sre-practices/deep-dives/toil-measurement-frameworks.deep-dive.md` and `09-observability/deep-dives/alerting-design-burn-rate-multiwindow.deep-dive.md` for the depth behind OPS 4/8.

**Gotcha:** Operational Excellence findings are consistently the most numerous and the most ignored. They have no customer-visible incident attached, no compliance deadline, and no cost line — so they lose every prioritisation argument to a Security or Cost finding.

The counter is to express them in incident terms: "no tested rollback" is not an ops-hygiene item, it is **the multiplier on every future incident's duration**, and should be scored as such.

---

## Pillar 2 — Security

### Design principles

- Implement a strong identity foundation
- Maintain traceability
- Apply security at all layers
- Automate security best practices
- Protect data in transit and at rest
- Keep people away from data
- Prepare for security events

### The questions

| # | Question | What you are really probing |
|---|---|---|
| SEC 1 | How do you securely operate your workload? | Is there a separation between who can change the guardrails and who operates inside them? |
| SEC 2 | How do you manage identities for people and machines? | Are there long-lived IAM user access keys anywhere? |
| SEC 3 | How do you manage permissions? | Could you answer "who can delete this bucket?" in under 10 minutes? |
| SEC 4 | How do you detect and investigate security events? | GuardDuty on and **routed to a human**, or on and ignored? |
| SEC 5 | How do you protect your network resources? | Is there any egress control at all? |
| SEC 8 | How do you protect your data at rest? | Encrypted — but who holds the key and who can use it? |
| SEC 9 | How do you protect your data in transit? | Internal service-to-service too, or only at the edge? |
| SEC 10 | How do you anticipate, respond to, and recover from incidents? | Has a security incident runbook ever been exercised? |
| SEC 11 | How do you incorporate security into the development lifecycle? | Is SAST/dependency scanning blocking, or advisory and ignored? |

### Probing questions

- "Show me an IAM policy for a production service role." — if it contains `"Action": "*"` or `"Resource": "*"`, you have your finding.
- "How would you know, today, if a credential had been exfiltrated?"
- "Who approved the last change to a production security group, and where is that record?"
- "What happens to an engineer's access the day they leave?"
- "Can a compromised EC2 instance in prod reach the internet on arbitrary ports?"

### Common findings

| Finding | Frequency | Typical risk |
|---|---|---|
| Long-lived IAM user access keys, sometimes in CI variables | High | **HRI** |
| Over-broad IAM policies (`*` on action or resource) copied from a tutorial | Very high | **HRI** |
| GuardDuty / Security Hub enabled but findings go to an unmonitored email alias | Very high | **HRI** |
| No egress filtering — compromised workloads can exfiltrate freely | Very high | High |
| Secrets in environment variables or, worse, in the repo | Medium | **HRI** |
| IMDSv1 still permitted | Medium | **HRI** |
| S3 buckets without Block Public Access at the account level | Medium | **HRI** |
| TLS terminated at the edge, plaintext internally | High | Medium |
| No security incident response plan, or one never exercised | Very high | High |
| CloudTrail not organisation-wide, or not in a separate immutable account | Medium | High |

See `11-security/deep-dives/threat-modeling-methodology.deep-dive.md` (SEC 1/11), `03-cloud-aws/deep-dives/iam-policy-evaluation.deep-dive.md` (SEC 3), and `11-security/deep-dives/incident-response-forensics.deep-dive.md` (SEC 10).

**Gotcha:** Security findings are the easiest to *collect* and the easiest to score as HRI, which creates a systematic bias — a review run by a security-leaning reviewer produces a findings list that is 70% security, and the team correctly perceives it as a security audit wearing a Well-Architected badge. Keep the pillar proportions roughly balanced, or declare up front that this is a security-focused review and drop the pretence of breadth.

---

## Pillar 3 — Reliability

### Design principles

- Automatically recover from failure
- Test recovery procedures
- Scale horizontally to increase aggregate availability
- Stop guessing capacity
- Manage change through automation

### The questions

| # | Question | What you are really probing |
|---|---|---|
| REL 1 | How do you manage service quotas and constraints? | Do you know which quota you will hit first under 3× load? |
| REL 2 | How do you plan your network topology? | Have you run out of IP space, and is there a plan for when you do? |
| REL 3 | How do you design workload service architecture? | Are failure domains understood, or is everything one blast radius? |
| REL 5 | How do you design interactions to mitigate or withstand failures? | Timeouts, retries with jitter, circuit breakers, bulkheads — present or assumed? |
| REL 6 | How do you monitor workload resources? | Do you detect a failure before a customer reports it? |
| REL 8 | How do you implement change? | Is a deploy a routine non-event or a scheduled risk? |
| REL 9 | How do you back up data? | **When did you last restore one?** |
| REL 11 | How do you design your workload to withstand component failures? | Which single component, removed, takes the service down? |
| REL 12 | How do you test reliability? | Has an AZ failure ever been simulated? |
| REL 13 | How do you plan for disaster recovery? | What are the RPO/RTO, who agreed them, and when were they last measured? |

### Probing questions

- "What is your RTO? Who in the business agreed to that number? When was it last **measured**?"
- "Name the single component whose failure takes the whole service down." — if the answer is "nothing", you are talking to someone who has not drawn the dependency graph.
- "When did you last restore a backup into a working environment?"
- "What happens if the database is slow — not down, slow?" — degraded dependencies are the harder failure mode and the less-designed-for one.
- "Show me the retry configuration." — unbounded retries without jitter are a self-inflicted DDoS.

### Common findings

| Finding | Frequency | Typical risk |
|---|---|---|
| Backups exist, **restores have never been tested** | Very high | **HRI** |
| No documented RPO/RTO, or numbers nobody in the business has seen | Very high | High |
| Single-AZ dependency hidden somewhere (a NAT Gateway, an EBS-backed singleton, one Redis node) | High | **HRI** |
| Retries without exponential backoff and jitter | High | High |
| No circuit breaker — a slow dependency cascades into total failure | High | High |
| Service quotas never reviewed; DR region quotas at defaults | High | High |
| Health checks that do not exercise real dependencies | Very high | Medium |
| Capacity planning by intuition | High | Medium |
| No chaos/game-day testing of any kind | Very high | Medium |

See `03-cloud-aws/deep-dives/aws-disaster-recovery-patterns.deep-dive.md` (REL 9/13), `15-architecture-patterns/deep-dives/distributed-systems-failure-modes.deep-dive.md` (REL 5), and `16-sre-practices/deep-dives/capacity-planning-math.deep-dive.md` (REL 1).

**Gotcha:** "we have multi-AZ" is the most frequent and least examined reliability answer. Multi-AZ RDS does not make the application multi-AZ; an ASG spanning three AZs with a single NAT Gateway is not multi-AZ for egress; a Redis cluster with `cluster-enabled no` and one node is a single point of failure regardless of what the ASG around it does.

Always ask the follow-up: **"draw the dependency graph and mark every component that exists exactly once."**

---

## Pillar 4 — Performance Efficiency

### Design principles

- Democratise advanced technologies (use managed services instead of building)
- Go global in minutes
- Use serverless architectures
- Experiment more often
- Consider mechanical sympathy — match the technology to the access pattern

### The questions

| # | Question | What you are really probing |
|---|---|---|
| PERF 1 | How do you select appropriate cloud resources? | Was the instance family chosen deliberately, or copied? |
| PERF 2 | How do you select and use compute resources? | Is anything still on a previous-generation instance type? |
| PERF 3 | How do you store, manage, and access data? | Is the data store matched to the access pattern? |
| PERF 4 | How do you select and configure networking resources? | Placement groups, enhanced networking, CDN, cross-AZ traffic |
| PERF 5 | How do you evolve your workload to take advantage of new releases? | When did you last re-evaluate a technology choice? |

### Probing questions

- "Why this instance type?" — "it's what we've always used" is the finding.
- "What is your p99, and what is the SLO?"
- "When did you last load test, and at what multiple of current peak?"
- "What percentage of requests are served from cache, and what is the miss cost?"
- "You are on `m5`. Graviton (`m7g`) is typically 20–40% better price/performance. What is blocking the migration?"

### Common findings

| Finding | Frequency | Typical risk |
|---|---|---|
| Previous-generation instance types still running (`m4`/`m5`, `gp2` volumes) | Very high | Low–Medium |
| No load testing, or load testing at 1× current peak only | High | Medium |
| Over-provisioned "for safety" with no utilisation data | Very high | Low (but a Cost HRI) |
| Wrong data store for the access pattern (RDS used as a queue, DynamoDB used for analytics) | Medium | **High** |
| No CDN in front of static assets | Medium | Low |
| Graviton never evaluated | Very high | Low |
| `gp2` not migrated to `gp3` (strictly cheaper and faster) | Very high | Low |

**Gotcha:** Performance Efficiency findings are nearly always *also* Cost findings, and the review will produce them twice under different pillars.

Deduplicate when you build the backlog — a single "migrate to Graviton + gp3" item serving two pillars is one piece of work, not two, and presenting it twice inflates the apparent findings count and erodes the team's trust in the exercise.

---

## Pillar 5 — Cost Optimization

### Design principles

- Implement Cloud Financial Management
- Adopt a consumption model
- Measure overall efficiency
- Stop spending on undifferentiated heavy lifting
- Analyse and attribute expenditure

### The questions

| # | Question | What you are really probing |
|---|---|---|
| COST 1 | How do you implement cloud financial management? | Does anyone own the bill? |
| COST 2 | How do you govern usage? | Can a developer launch an unbounded-cost resource without a guardrail? |
| COST 3 | How do you monitor usage and cost? | Is cost allocated to teams/features, or is it one undifferentiated number? |
| COST 5 | How do you evaluate cost when you select services? | Was cost modelled before building, or discovered after? |
| COST 6 | How do you meet cost targets when you select resource type, size and number? | Right-sizing based on measured utilisation |
| COST 7 | How do you use pricing models? | Savings Plans / RI coverage and expiry tracking |
| COST 8 | How do you plan for data transfer charges? | Cross-AZ and NAT Gateway costs, which are invisible until they are large |
| COST 10 | How do you evaluate new services? | Is there a cadence for re-evaluating, or is the architecture frozen at launch? |

### Probing questions

- "What does one customer cost you to serve?" — if there is no unit economics answer, that is COST 3.
- "What percentage of your compute is covered by Savings Plans, and when does the current commitment expire?"
- "Show me your cost allocation tags and the percentage of spend they actually cover."
- "What is your NAT Gateway bill?" — frequently a four-figure monthly surprise.
- "What is the most expensive thing in this account that nobody uses?"

### Common findings

| Finding | Frequency | Typical risk |
|---|---|---|
| No cost allocation tagging, or tags covering <50% of spend | Very high | Medium |
| Zero or expired Savings Plan / RI coverage on steady-state compute | High | Medium |
| Orphaned resources: unattached EBS volumes, idle NAT Gateways, old snapshots, unused EIPs | Very high | Low |
| CloudWatch log groups with **never-expire** retention | Very high | Low–Medium |
| Over-provisioned instances (sustained <20% CPU) | Very high | Medium |
| Cross-AZ data transfer unexamined | High | Medium |
| No budget alerts or anomaly detection | High | Medium |
| No unit economics — cost per customer/transaction unknown | Very high | Medium |
| Dev/test environments running 24×7 | Very high | Low |

See `20-finops-cost-optimization/deep-dives/unit-economics-methodology.deep-dive.md` (COST 3) and `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md` (COST 6).

**Gotcha:** Cost findings are the easiest to quantify and therefore dominate executive attention, which systematically distorts the review. A $4,000/month saving is concrete; "untested backups" is not.

Present cost findings with a saving figure **and** present the reliability findings with an expected-loss figure (`downtime minutes × revenue per minute × probability`), or cost will win every prioritisation conversation by default — regardless of which finding actually threatens the business more.

---

## Pillar 6 — Sustainability

### Design principles

- Understand your impact
- Establish sustainability goals
- Maximise utilisation
- Anticipate and adopt new, more efficient offerings
- Use managed services
- Reduce the downstream impact of your cloud workloads

### The questions

| # | Question | What you are really probing |
|---|---|---|
| SUS 1 | How do you select regions? | Carbon intensity of the region's grid, alongside latency and cost |
| SUS 2 | How do you align usage with user patterns? | Does capacity scale down when nobody is using it? |
| SUS 3 | How do you take advantage of software and architecture patterns? | Async/batch processing instead of always-on polling |
| SUS 4 | How do you take advantage of data access and usage patterns? | Lifecycle policies, deleting data nobody reads |
| SUS 5 | How do you select and use hardware? | Graviton, right-sizing, managed services |
| SUS 6 | How do your development and deployment processes affect sustainability? | CI/CD efficiency, idle dev environments |

### Common findings

| Finding | Frequency |
|---|---|
| No awareness of this pillar at all | Very high |
| Dev/test running 24×7 | Very high |
| Over-provisioning as default practice | Very high |
| No data lifecycle policies — everything kept forever | Very high |
| x86 where Graviton would work | Very high |
| Region selected by habit, never evaluated for carbon intensity | Very high |

> **Key insight:** Sustainability and Cost Optimization findings are **approximately the same list**. Lower utilisation means more hardware per unit of work, which means both more money and more carbon. The practical use of this pillar is as a **second argument for the same remediation** — useful when the organisation has an ESG commitment and the cost argument alone has not moved anyone. It is rarely the pillar that finds something new.

**Gotcha:** the Sustainability pillar is the one most likely to be run as pure theatre — a slide saying "we considered sustainability" with no measurement behind it. If you are going to include it, commit to a measurable proxy (Graviton adoption %, average CPU utilisation, GB-months of data stored per active customer) and track it. Otherwise be honest and say you are running a five-pillar review.

---

## How to Actually Run a Review

### Format

| Parameter | Recommendation |
|---|---|
| Duration | **4 hours** for one workload, as 2× 2-hour sessions |
| Format | Workshop with live discussion — **not** a questionnaire sent by email |
| Facilitator | Someone **outside** the owning team |
| Scope | One workload, defined and agreed in writing before the session |
| Output | A findings table, not a score |
| Cadence | Every 6–12 months, or after any significant architectural change |

### Who must be in the room

| Role | Why they are non-negotiable |
|---|---|
| **Workload owner / tech lead** | Only person who knows the actual current state |
| **On-call engineer** | Knows what actually breaks, which differs from what the design says breaks |
| **Facilitator (external to the team)** | Asks the naive question nobody internal will ask |
| **Security representative** | SEC pillar depth |
| **Product owner / business stakeholder** | **The only person who can state the RPO/RTO and the cost/reliability trade-off** |

| Role | Why their absence ruins it |
|---|---|
| Product owner absent | Every reliability and cost finding ends in "we'd need to ask the business" and the review produces no decisions |
| On-call absent | You review the architecture as designed, not as it behaves |
| Facilitator internal | The team's blind spots are the facilitator's blind spots |

> **Key insight:** the single highest-leverage structural choice is **an external facilitator plus a present product owner**. The external facilitator surfaces assumptions; the product owner converts findings into accepted or rejected risk on the spot. Without the product owner, the output is a list of things engineering would like to do, which is not a review outcome — it is a wish list, and it will be treated as one.

### Session structure

```
0:00  Scope and ground rules
      - Define the workload boundary explicitly
      - State: this is NOT an audit. Findings are not failures.
      - Psychological safety: "I don't know" is a valid and valuable answer
0:15  Architecture walkthrough by the workload owner
      - Draw it live. Do not use the slide from the design doc.
      - The facilitator marks every single-instance component
0:45  Pillar 1 (Operational Excellence)
1:30  Pillar 2 (Security)
      -- break --
2:15  Pillar 3 (Reliability)
3:00  Pillars 4, 5, 6 (Performance, Cost, Sustainability) - faster, more overlap
3:40  Findings review, risk assignment, owner assignment
4:00  Close
```

### Ground rules that make the difference

1. **"I don't know" is a finding, not a failure.** If the room does not know whether backups restore, that *is* the finding.
2. **No scoring, no percentage complete.** The moment a number appears, the team optimises for the number.
3. **Every finding gets a named owner before anyone leaves the room.** Unowned findings have a completion rate near zero.
4. **Record the accepted risks explicitly.** "We know and we accept it" is a legitimate, valuable outcome — it converts an unknown risk into a known, documented one.
5. **No remediation design during the session.** It consumes all the time and produces half-considered solutions. Capture, move on.

**Gotcha:** a review conducted as a questionnaire sent to the team to fill in produces, with near-total consistency, a document in which everything is fine. People answer the question they think is being asked, mark the best practice as implemented because a version of it exists somewhere, and the review discovers nothing.

The entire value is in the **live follow-up question** — "show me", "when was that last tested", "walk me through the last time that happened". That cannot be asynchronous.

---

## HRIs and Triage

### The classification

| Level | Definition | Response |
|---|---|---|
| **HRI** — High Risk Issue | Significant negative impact on business outcomes. Data loss, extended outage, breach, severe cost overrun. | Remediate on a committed timeline, or formally accept with executive sign-off |
| **MRI** — Medium Risk Issue | Negative impact, bounded in scope or likelihood | Scheduled remediation |
| **Low** | Improvement opportunity | Backlog |
| **Accepted risk** | Known, documented, consciously not remediated | Re-review next cycle |
| **Not applicable** | Genuinely does not apply to this workload | Document **why** |

### Scoring findings honestly

The framework does not give you a risk score. Construct one:

```
Risk = Impact x Likelihood

Impact:      1 Negligible | 2 Minor | 3 Moderate | 4 Major | 5 Severe
Likelihood:  1 Rare       | 2 Unlikely | 3 Possible | 4 Likely | 5 Almost certain

Risk >= 15  -> HRI
Risk 8-14   -> MRI
Risk <= 7   -> Low
```

Then add the dimension the framework omits entirely:

```
Priority = Risk / Effort

Effort:  S = < 1 week   |  M = 1-4 weeks  |  L = 1-3 months  |  XL = > 3 months
```

> **Key insight:** the framework produces **risk**, not **priority**. A Risk-20 finding requiring six months of application rewriting and a Risk-12 finding fixable in an afternoon should not be ordered by risk alone.
>
> Sorting by `Risk / Effort` puts the quick structural wins first, builds credibility for the review process, and buys the political capital needed for the expensive items. A findings list sorted purely by risk starts with the hardest item, stalls, and discredits the whole exercise.

### From findings to a backlog

| Step | Action |
|---|---|
| 1 | **Deduplicate** across pillars — Graviton appears under PERF, COST and SUS; it is one ticket |
| 2 | **Group** into themes — seven IAM findings become one "IAM least-privilege remediation" epic |
| 3 | **Score** Risk and Effort for each |
| 4 | **Sort** by `Risk / Effort` |
| 5 | **Assign** a named owner and a date for the top N |
| 6 | **Formally accept** the rest, in writing, with a review date |
| 7 | **Create actual tickets** in the actual tracker — the Well-Architected Tool's improvement plan is not a backlog anyone looks at |
| 8 | **Schedule the re-review** before leaving the room |

**Gotcha:** the Well-Architected Tool will happily record 40 HRIs. A list of 40 high-risk issues is operationally identical to a list of zero — the team cannot act on it, leadership cannot prioritise it, and everyone learns to ignore the output.

Cap the HRI list at **5–7 items** for a single review cycle. If the honest assessment produces 40, the finding is not 40 findings; the finding is that this workload needs a re-architecture and should be escalated as such, not delivered as a checklist.

---

## Where the Framework Is Useful and Where It Is Theatre

### Genuinely useful

| Use | Why |
|---|---|
| **Finding the neglected axis** | Teams are deep on 2 pillars and blind on 4. The breadth is the point. |
| **Forcing the RPO/RTO conversation** | Most teams have never had the business state these numbers. REL 13 compels it. |
| **Shared vocabulary with leadership** | "We have 3 HRIs in Reliability" travels upward in a way "our backups are untested" does not. |
| **Onboarding a new team or inherited system** | The question set is a structured discovery tool for a system nobody present designed. |
| **Pre-launch gate** | Catching "no rollback plan" before launch rather than during the first incident. |
| **Making accepted risk explicit** | Converting unknown risk into documented, owned, revisited risk is real value. |
| **Post-acquisition / due diligence** | A standard lens across heterogeneous systems. |

### Where it becomes theatre

| Failure mode | What it looks like |
|---|---|
| **Compliance checkbox** | Run annually because a customer contract requires it; findings never actioned; next year's review rediscovers the same items |
| **Score chasing** | Treated as a number to maximise. Teams mark best practices "implemented" on a technicality. **The framework deliberately has no score for this reason** — organisations invent one anyway. |
| **Consultant deliverable** | 120-page PDF, 60 findings, no owners, no dates, filed and never opened |
| **Questionnaire by email** | Everything is fine. Nothing is discovered. |
| **Wrong granularity** | Scoped to "all of AWS" — findings too generic to act on |
| **Substitute for design review** | Reviewing a system six months after launch is not the same as reviewing the design before building it |
| **Substitute for threat modelling** | SEC questions are breadth-first; they will not find your specific attack path. Use STRIDE/PASTA — see `11-security/deep-dives/threat-modeling-methodology.deep-dive.md` |
| **Pillar imbalance** | A security team runs it, produces 30 security findings and 2 of everything else, and the team correctly dismisses it as a security audit |

### The honest critique

1. **It is breadth-first by construction, and breadth-first finds shallow problems.** It will reliably find "no cross-region backups". It will not find "your idempotency key has a race condition under concurrent retries". Deep problems need deep review.
2. **It is AWS-authored, and the implied answer to many questions is "use more AWS managed services."** Often correct, sometimes not, and never neutral. Read PERF 1 and the "use managed services" principle with that in mind.
3. **The best practice lists are long and the marginal value declines steeply.** The first 15 best practices per pillar carry most of the signal; practices 40–60 are frequently irrelevant to a given workload and generate noise that trains people to skim.
4. **It has no concept of effort or cost of remediation.** You must add that dimension or the output is unprioritisable.
5. **It measures *stated* practice, not *actual* practice.** Only live follow-up questions close that gap, which makes the facilitator's skill the dominant variable in review quality — a fact the tooling does not acknowledge.
6. **It is a point-in-time snapshot of a continuously changing system.** A review from 14 months ago describes a system that no longer exists.

> **Key insight:** the framework is a **conversation scaffold**, and the value is produced almost entirely by the quality of the conversation, not by the question list. A skilled facilitator with a blank page and five good questions will outperform an unskilled one working through all 57 questions in the tool. Use the tool to ensure coverage and to record outcomes; do not mistake completing it for having done a review.

---

## Worked Example: An Abbreviated Review

### The workload

**"OrderFlow"** — a B2B order management SaaS. 180 enterprise customers, €14.4M ARR.

```
                    Route 53 -> CloudFront -> WAF
                                   |
                            ALB (eu-west-1, 3 AZ)
                                   |
                    ECS Fargate: api (12 tasks), worker (4 tasks)
                                   |
        +--------------------+-----+------------------+-------------+
        |                    |                        |             |
  Aurora PostgreSQL    DynamoDB: sessions        S3: documents   SQS: jobs
  (writer + 1 reader)  (on-demand)               (4.2 TB)        (standard)
  800 GB                                                          |
        |                                                    Lambda: pdf-gen
  ElastiCache Redis
  (single node, cache.r6g.large)
```

| Fact | Value |
|---|---|
| Region | eu-west-1 only |
| IaC | Terraform, ~80% coverage; ALB listener rules and some IAM managed in console |
| CI/CD | GitLab CI → ECS rolling deploy; manual approval to prod |
| Monitoring | CloudWatch metrics + alarms; no tracing |
| On-call | 3 engineers, weekly rotation |
| Monthly AWS spend | $38,400 |
| Tagging | `Environment` only, ~60% coverage |
| Backups | Aurora automated, 7-day retention. DynamoDB PITR on. S3 versioning on. |
| DR | "We'd restore to another region" — no documented plan |
| Compliance | SOC 2 Type II in progress |

### Session extract — Reliability

> **Facilitator:** "REL 9 — how do you back up data?"
> **Tech lead:** "Aurora automated backups, 7 days. DynamoDB PITR. S3 versioning."
> **Facilitator:** "When did you last restore one?"
> **Tech lead:** "...we restored a table in staging about a year ago, I think? Not the main database."
> **Facilitator:** "So a full production restore has never been performed."
> **Tech lead:** "No."
> → **Finding REL-01**

> **Facilitator:** "REL 13 — what is your RTO?"
> **Tech lead:** "A few hours? Maybe four?"
> **Facilitator (to product owner):** "Is four hours acceptable to your enterprise customers?"
> **Product owner:** "Our MSA with the top 20 accounts commits to 99.9% monthly, which is 43 minutes a month. Four hours in one event breaches it for that month and triggers service credits."
> **Tech lead:** "I did not know that."
> → **Finding REL-02** — and the most valuable 90 seconds of the entire review

> **Facilitator:** "Draw the dependency graph. Mark everything that exists exactly once."
> *(Redis circled.)*
> **Facilitator:** "What happens if that node fails?"
> **On-call engineer:** "Sessions are in DynamoDB, so logins survive. But we cache the product catalogue and pricing in Redis. A cold cache means every request hits Aurora. We saw this in March — Aurora CPU went to 100% and the whole thing fell over for about 20 minutes until the cache refilled."
> **Facilitator:** "So a single-node cache failure is a total outage. Is there a postmortem?"
> **On-call:** "Yes. The action was 'move to cluster mode'. It's still open."
> → **Findings REL-03** and **OPS-02**

### Session extract — Security

> **Facilitator:** "SEC 2 — any long-lived IAM user access keys?"
> **Tech lead:** "CI uses an IAM user. We've been meaning to move to OIDC."
> **Facilitator:** "What can that user do?"
> **Tech lead:** *(opens console)* `AdministratorAccess`.
> **Facilitator:** "How old is the key?"
> **Tech lead:** "...created 2023."
> → **Finding SEC-01**

> **Facilitator:** "SEC 4 — how would you learn about a security event?"
> **Tech lead:** "GuardDuty is on."
> **Facilitator:** "Where do the findings go?"
> **Tech lead:** "An SNS topic... I think it emails `aws-alerts@`."
> **Facilitator:** "Who reads that?"
> *(silence)*
> → **Finding SEC-02**

### Session extract — Cost

> **Facilitator:** "COST 3 — what does one customer cost to serve?"
> **Product owner:** "We know revenue per customer. Not cost."
> **Facilitator:** "So you cannot tell whether your largest customer is profitable."
> **Product owner:** "No. And we're about to price a new tier."
> → **Finding COST-01**

> **Facilitator:** "What is your NAT Gateway spend?"
> **Tech lead:** *(checks Cost Explorer)* "$1,890 last month. That's... higher than I expected."
> **Facilitator:** "Do you have a Gateway endpoint for S3?"
> **Tech lead:** "No."
> → **Finding COST-02**

### The findings table

| ID | Pillar | Finding | Impact | Likelihood | **Risk** | Level | Effort | **Risk/Effort** | Owner |
|---|---|---|---|---|---|---|---|---|---|
| **SEC-01** | Security | CI uses a long-lived IAM user key with `AdministratorAccess`, created 2023, never rotated | 5 | 4 | **20** | **HRI** | **S** | **20.0** | Platform lead |
| **REL-01** | Reliability | Production database restore has never been tested; RTO is unknown and unvalidated | 5 | 4 | **20** | **HRI** | **S** | **20.0** | DBA |
| **COST-02** | Cost | No S3 Gateway endpoint; all S3 traffic traverses NAT Gateway (~$1,890/mo) | 2 | 5 | 10 | MRI | **S** | **10.0** | Platform lead |
| **SEC-02** | Security | GuardDuty findings routed to an unmonitored alias; no detection path exists | 5 | 4 | **20** | **HRI** | **S** | **20.0** | Security |
| **REL-03** | Reliability | Single-node ElastiCache Redis is a confirmed total-outage SPOF (occurred March, 20 min) | 5 | 3 | 15 | **HRI** | **M** | **7.5** | Tech lead |
| **REL-02** | Reliability | No documented DR plan; stated RTO (~4 h) breaches a contractual 99.9% SLA | 5 | 3 | 15 | **HRI** | **L** | **5.0** | Tech lead + PO |
| **OPS-01** | Ops | No distributed tracing; cross-service latency diagnosis is guesswork | 3 | 5 | 15 | **HRI** | **M** | **7.5** | Tech lead |
| **OPS-02** | Ops | Postmortem actions have no owners or due dates; the March Redis action is still open | 3 | 5 | 15 | **HRI** | **S** | **15.0** | Eng manager |
| **COST-01** | Cost | No unit economics; per-customer cost unknown while a new pricing tier is being designed | 3 | 5 | 15 | MRI | **M** | **7.5** | PO + Finance |
| **SEC-03** | Security | No egress filtering; a compromised task can reach any internet host | 4 | 3 | 12 | MRI | M | 6.0 | Security |
| **OPS-03** | Ops | ~20% of infrastructure managed in the console; ALB rules and some IAM not in Terraform | 3 | 4 | 12 | MRI | M | 6.0 | Platform lead |
| **REL-04** | Reliability | DR-region service quotas never raised; failover would fail at launch | 4 | 3 | 12 | MRI | **S** | **12.0** | Platform lead |
| **COST-03** | Cost | Tagging covers ~60% of spend; `Environment` only, no `Service`/`Team`/`CostCentre` | 2 | 5 | 10 | MRI | M | 5.0 | Platform lead |
| **PERF-01** | Perf | ECS tasks on x86; Graviton not evaluated (est. 20–30% price/perf gain) | 2 | 5 | 10 | Low | M | 5.0 | Tech lead |
| **COST-04** | Cost | Zero Savings Plan coverage on steady-state Fargate (est. $7,400/yr) | 2 | 5 | 10 | MRI | **S** | **10.0** | Finance |
| **SUS-01** | Sustain. | Staging and dev run 24×7; no scheduled shutdown | 1 | 5 | 5 | Low | **S** | **5.0** | Platform lead |

### Prioritised backlog (sorted by Risk/Effort)

| Sprint | Items | Rationale |
|---|---|---|
| **Sprint 1** | SEC-01, SEC-02, REL-01 | Three HRIs, all effort **S**. Highest Risk/Effort on the board. OIDC for CI is a day. Routing GuardDuty to PagerDuty is an hour. A restore test is a day. |
| **Sprint 1** | OPS-02, REL-04, COST-02, COST-04 | All **S** effort, Risk/Effort ≥ 10. COST-02 and COST-04 together save ~$2,500/mo and fund the rest of the programme. |
| **Sprint 2–3** | REL-03, OPS-01, COST-01 | Medium effort, Risk 15. Redis cluster mode closes a demonstrated outage path. |
| **Sprint 3–4** | SEC-03, OPS-03, COST-03, PERF-01 | Medium effort, Risk 10–12. |
| **Q2 project** | REL-02 | The DR programme. Large, needs business sign-off on RPO/RTO and budget. Depends on REL-01 being done first. |
| **Opportunistic** | SUS-01 | Low risk, trivial effort, do it when someone has a slow afternoon. |

### What this review actually produced

| Outcome | Detail |
|---|---|
| **The highest-value moment was 90 seconds long** | REL-02: the product owner stating a contractual 99.9% SLA the engineering team did not know existed. No technical investigation would have surfaced that. It took one question and the right person in the room. |
| **Four of eight HRIs were effort `S`** | Fixable within one sprint. This is typical and it is the argument for sorting by Risk/Effort: the review delivers visible value in two weeks, which is what makes the next review happen. |
| **Two cost findings funded the programme** | $2,500/month ≈ $30,000/year, against a remediation programme costing roughly one engineer-quarter. The conversation with leadership became self-financing. |
| **One finding was a known, ignored postmortem action** | REL-03/OPS-02. The review did not discover the Redis SPOF — the March incident did. The review discovered that **knowing about a risk and doing nothing is the organisation's default behaviour**, which is the more important finding. |
| **Accepted risks were recorded** | Single-region operation was formally accepted for 6 months pending the DR programme, with the product owner's name against it. That converts an unexamined assumption into an owned decision. |

> **Key insight:** note what this review did **not** find. It did not find a subtle concurrency bug, an exploitable IDOR in the API, a Terraform state corruption risk, or a query plan that degrades at 10× data volume. Those require code review, penetration testing, and load testing respectively.
>
> The Well-Architected Review found eight structural, well-known categories of risk that the team had either not examined or had examined and not acted on. **That is exactly what it is good for, and expecting more from it is how it becomes theatre.**

**Gotcha:** the single most common failure after a review like this is that the findings table is produced, circulated, agreed — and then nothing in the team's actual planning process changes. The findings must enter the **same backlog, with the same ticket format, in the same prioritisation forum** as feature work, competing on equal terms.

A separate "Well-Architected remediation" tracker is a parking lot. Schedule the re-review date before the session ends and put it in calendars; the existence of a dated re-review is the only mechanism that reliably converts findings into completed work.

---

## Operational Reference

```bash
# --- Well-Architected Tool ---
aws wellarchitected list-workloads
aws wellarchitected create-workload \
  --workload-name OrderFlow --description "B2B order management SaaS" \
  --environment PRODUCTION --aws-regions eu-west-1 \
  --lenses wellarchitected serverless \
  --review-owner "platform-team@example.com"

aws wellarchitected list-lens-review-improvements \
  --workload-id <id> --lens-alias wellarchitected \
  --query 'ImprovementSummaries[?RiskCounts.HIGH>`0`].{Q:QuestionTitle,Pillar:PillarId}'

aws wellarchitected get-lens-review --workload-id <id> --lens-alias wellarchitected \
  --query 'LensReview.PillarReviewSummaries[].{Pillar:PillarName,High:RiskCounts.HIGH,Medium:RiskCounts.MEDIUM}'

aws wellarchitected create-milestone --workload-id <id> --milestone-name "2026-Q4-baseline"
```

### Evidence-gathering commands for each pillar

```bash
# SEC 2 — long-lived access keys, with age
aws iam list-users --query 'Users[].UserName' --output text | tr '\t' '\n' | while read u; do
  aws iam list-access-keys --user-name "$u" \
    --query "AccessKeyMetadata[?Status=='Active'].{User:UserName,Created:CreateDate}" --output text
done

# SEC 3 — policies granting Action:* or Resource:*
aws accessanalyzer list-findings --analyzer-arn $ANALYZER \
  --filter '{"status":{"eq":["ACTIVE"]}}' --query 'findings[].{Res:resource,Type:resourceType}'

# SEC 4 — is anyone looking at GuardDuty?
aws guardduty list-detectors
aws guardduty get-findings-statistics --detector-id <id> --finding-statistic-types COUNT_BY_SEVERITY

# REL 1 — quota headroom
aws service-quotas list-service-quotas --service-code ec2 \
  --query 'Quotas[?contains(QuotaName,`On-Demand`)].{Name:QuotaName,Value:Value}' --output table

# REL 9 — when was the last successful restore / backup?
aws backup list-restore-jobs --by-created-after 2026-05-01T00:00:00Z
aws backup list-backup-jobs --by-state FAILED --by-created-after 2026-11-01T00:00:00Z

# REL 11 — find the singletons
aws elasticache describe-replication-groups \
  --query 'ReplicationGroups[?length(NodeGroups[0].NodeGroupMembers)==`1`].ReplicationGroupId'
aws ec2 describe-nat-gateways --query 'NatGateways[].{Id:NatGatewayId,AZ:SubnetId,VPC:VpcId}'

# COST 3 — tag coverage
aws ce get-cost-and-usage --time-period Start=2026-11-01,End=2026-11-30 \
  --granularity MONTHLY --metrics UnblendedCost --group-by Type=TAG,Key=Service

# COST 7 — Savings Plan coverage
aws ce get-savings-plans-coverage --time-period Start=2026-11-01,End=2026-11-30 \
  --query 'SavingsPlansCoverages[].Coverage.CoveragePercentage'

# COST 6 / PERF 2 — right-sizing and idle resources
aws compute-optimizer get-ec2-instance-recommendations \
  --query 'instanceRecommendations[?finding==`OVER_PROVISIONED`].{Id:instanceArn,Current:currentInstanceType}'
aws ce get-rightsizing-recommendation --service AmazonEC2

# COST — orphans
aws ec2 describe-volumes --filters Name=status,Values=available \
  --query 'Volumes[].{Id:VolumeId,Size:Size,Created:CreateTime}' --output table
aws ec2 describe-addresses --query 'Addresses[?AssociationId==null].PublicIp'

# OPS 4 — alarms that do nothing on silent failure
aws cloudwatch describe-alarms \
  --query 'MetricAlarms[?length(InsufficientDataActions)==`0`].AlarmName'

# Baseline posture across pillars
aws securityhub get-findings \
  --filters '{"ComplianceStatus":[{"Value":"FAILED","Comparison":"EQUALS"}],
              "SeverityLabel":[{"Value":"CRITICAL","Comparison":"EQUALS"}]}' \
  --query 'Findings[].{Title:Title,Resource:Resources[0].Id}'
```

### Review artefacts checklist

| Artefact | Must contain |
|---|---|
| **Workload definition** | Explicit boundary, owner, business criticality, environment |
| **Architecture diagram** | Drawn **during** the session, not the one from the design doc |
| **Findings table** | ID, pillar, finding, impact, likelihood, risk, level, effort, risk/effort, **named owner** |
| **Accepted risks register** | Finding, reason accepted, **who accepted it**, review date |
| **Prioritised backlog** | Tickets in the real tracker, not in the WA Tool |
| **Milestone in the WA Tool** | Snapshot for comparison at the next review |
| **Re-review date** | **In calendars before the session ends** |

### Cadence

| Trigger | Action |
|---|---|
| New workload, pre-launch | Full review |
| Every 6 months (tier-1 workloads) | Full review |
| Every 12 months (tier-2/3) | Full review |
| Major architectural change | Targeted review of affected pillars |
| After a Sev-1 incident | Targeted Reliability + Operational Excellence review |
| Post-acquisition | Full review with a focus on Security |

**Gotcha:** the framework's best practice lists change as AWS adds services and revises guidance, so a finding marked "not applicable" in 2024 may be very applicable now — the Sustainability pillar did not exist before 2021, and the Security pillar's guidance on IMDSv2, mTLS and egress control has materially tightened.

Create a **milestone** in the Well-Architected Tool at every review so the next one diffs against a snapshot rather than starting from a blank page, and treat a finding's "not applicable" justification as something to re-validate, not to carry forward unexamined.
