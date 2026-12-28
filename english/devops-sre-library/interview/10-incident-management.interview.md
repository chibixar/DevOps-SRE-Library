# Interview: Incident Management

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`incident-management.md`](../10-incident-management/incident-management.md)

---

## Warm-up

> [!question]- 1. What counts as an incident?
> An incident is an unplanned event that degrades a service, or threatens to, and needs a coordinated human response beyond what automated remediation already handles.
>
> Three parts of that definition matter:
>
> - **Unplanned**: a maintenance window that goes as expected is not an incident.
> - **Degradation or risk of it**: you don't wait for users to complain. A disk that will be full in an hour qualifies.
> - **Coordinated human response**: a crashed pod that Kubernetes restarts with no user impact is just noise.
>
> The declaration bar is a real design choice. If it is too high, serious problems are handled ad hoc: no coordinator, no stakeholder updates, no postmortem. If it is too low, "incident" stops meaning "this is serious" and people get tired of it.
>
> In practice teams under-declare more than they over-declare, because the process feels heavy or blame-inviting. So make declaring cheap (one chat command), make it acceptable to downgrade or close as a false alarm, and publicly treat an unnecessary declaration as fine.
>
> **Follow-up:** *What is your rule of thumb when unsure?* — Declare. Downgrading costs a few minutes; a late declaration costs coordination you cannot get back.

> [!question]- 2. How do you classify severity?
> By actual or imminent user and business impact, not by how hard or interesting the technical problem is.
>
> | Severity | Impact | Response |
> |---|---|---|
> | SEV1 | Full outage or severe, widespread impact | Immediate, all needed responders, executive visibility |
> | SEV2 | Significant but partial degradation | Immediate, narrower team |
> | SEV3 | Minor impact, workaround exists | Business hours |
> | SEV4 | Cosmetic or negligible | Normal ticket, no incident process |
>
> A one-line config typo that takes the site down is SEV1. A fascinating kernel bug that affects no users is not an incident at all.
>
> Good severity definitions are measurable, so a tired engineer can apply them without debate: for example "checkout error rate above 20% for 5 minutes" or "any confirmed data loss or security exposure is at least SEV1". Level names and counts differ between companies; what matters is that each level maps to a defined response: who is paged, how often updates go out, whether a postmortem is mandatory.
>
> **Follow-up:** *Can severity change mid-incident?* — Yes, and it should as you learn more. Announce the change. When in doubt start higher and downgrade.

> [!question]- 3. What are the main incident roles?
> Four roles, each with a distinct job:
>
> | Role | Responsibility |
> |---|---|
> | Incident Commander (IC) | Owns the response: coordinates, prioritises, makes the final calls |
> | Operations / Technical Lead | Drives investigation and mitigation |
> | Communications Lead | Updates stakeholders, status page, customers |
> | Scribe | Keeps a timestamped log of actions, decisions and findings |
>
> The point is separation of concerns. The person debugging should not be answering managers, and the person coordinating should not be buried in a terminal.
>
> Roles are not job titles. A junior engineer can be IC and a principal engineer can be the technical lead working under that IC's coordination. In a small incident one person holds all roles; as it grows you split them off, usually comms and scribe first, then the technical work from command.
>
> A common gotcha is that roles are assigned implicitly and everyone assumes someone else has them. State it explicitly in the channel: "I'm IC, Ana is tech lead, Ben is comms."
>
> **Follow-up:** *Who is IC when nobody has said?* — Usually the first responder, by default, until they explicitly hand it over.

> [!question]- 4. Walk me through the incident lifecycle.
> Detection, triage, declaration, investigation, mitigation, resolution, postmortem, follow-up actions.
>
> 1. **Detection**: an alert, or a human report from a customer or colleague.
> 2. **Triage**: assess severity and route to the right people.
> 3. **Declaration**: open the channel and assign roles.
> 4. **Investigation**: form hypotheses and gather data from metrics, logs, traces and recent changes.
> 5. **Mitigation**: stop user impact, for example rollback, failover, flag off.
> 6. **Resolution**: confirm service levels are back to normal and stable.
> 7. **Postmortem**: structured analysis of contributing factors.
> 8. **Follow-up**: action items tracked until done.
>
> It is not strictly linear. Investigation and mitigation loop, severity gets re-assessed, and mitigation often happens before anyone understands the cause.
>
> The two stages people skip are confirmation and follow-up. Declaring victory the moment the graph dips leads to reopening, and a postmortem whose actions are never done changes nothing.
>
> **Follow-up:** *Where is most time usually lost?* — It varies by team, so measure per phase instead of guessing.

> [!question]- 5. What is the difference between mitigation and resolution or a root-cause fix?
> Mitigation stops the user pain. Resolution is confirmed return to normal. The root-cause fix removes the reason it happened, and can be days later.
>
> Example: a bad deploy causes errors. Rolling back mitigates in minutes. Watching error rate and latency stay normal confirms resolution. Finding the bug, fixing it and adding a test is follow-up work.
>
> The rule is **mitigate first**. Under pressure engineers want to understand the "real" cause before touching anything, which extends user impact for no benefit. Typical fast mitigations:
>
> - Roll back the last change
> - Disable a feature flag
> - Fail over to a healthy zone or replica
> - Shed load, rate limit, or scale out
>
> Two caveats. First, grab cheap evidence before destroying it (logs, a heap or thread dump, one isolated pod) if it takes seconds, not minutes. Second, check the mitigation is safe: rolling back past a schema migration or failing over to a lagging replica can make things worse.
>
> **Follow-up:** *When do you investigate first?* — When no safe mitigation is known, or acting blindly risks data loss or corruption.

> [!question]- 6. What is a postmortem and what goes into it?
> A written analysis after an incident that explains what happened, which factors contributed, and what will change. It is not a report on who is at fault.
>
> Standard sections:
>
> 1. Summary: one paragraph with impact
> 2. Timeline: timestamped, with one stated timezone
> 3. Contributing factors / root causes
> 4. Impact: duration, users affected, error budget spent, revenue if relevant
> 5. What went well
> 6. What went poorly, and where we got lucky
> 7. Action items: specific, owned, dated, tracked
>
> Agree in advance when one is mandatory, for example every SEV1 and SEV2, any data loss, any error-budget breach, and valuable near misses. Otherwise it gets negotiated every time, usually downwards.
>
> Aim to publish a draft within about 3 to 5 business days while memory is fresh.
>
> The test of a good postmortem is whether a reader from another team could learn something and whether the action items measurably reduce recurrence.
>
> **Follow-up:** *Who writes it?* — A named owner, often the IC or tech lead, with input from everyone involved.

> [!question]- 7. What is a runbook and what makes a good one?
> A step-by-step procedure for a specific, recurring, known failure mode, written so that an on-call engineer who doesn't know the subsystem can act safely at 3am.
>
> Structure that works:
>
> - **Trigger / symptoms**: which alert, what it looks like
> - **Impact**: what users feel
> - **Diagnosis**: copy-pasteable commands with expected output
> - **Mitigation**: ordered actions, each with its risk and how to verify
> - **Escalation**: when (time limit) and to whom
>
> ```markdown
> ## Runbook: DB connection pool exhaustion
> Alert: DatabaseConnectionPoolSaturation
> 1. Check pool usage: <dashboard link>
> 2. If it started with a deploy: kubectl rollout undo deployment/api
> 3. If not resolved in 15 min: escalate to DB on-call
> ```
>
> Link it directly from the alert. The main failure is drift: a runbook pointing to a removed command is worse than none, because it wastes incident time and destroys trust. Review them on a schedule and exercise them in game days. Also remember that with GitOps a manual `kubectl rollout undo` may be reverted by the controller, so the runbook must say to revert in Git.
>
> **Follow-up:** *Runbook or automation?* — If the steps are deterministic and safe, automate them and keep the runbook for the judgment calls.

> [!question]- 8. What does a blameless postmortem mean?
> It assumes people acted reasonably given the information, tools and pressure they had. The question is "what in our system allowed this action to cause impact?", not "who messed up?".
>
> This has an operational reason, not just a kind one. If mistakes are punished, people hide near misses, delay declaring, and give sanitised accounts. You lose the data you need to improve reliability.
>
> So instead of "the engineer ran the delete against production", you write "the tool accepted a production target with no confirmation, and production and staging prompts looked identical". The second version leads to a fix.
>
> Blameless does **not** mean no accountability. People are still responsible for engaging honestly in the review and finishing their action items. What is removed is punishment for an honest mistake. Deliberate sabotage or repeated wilful disregard of safeguards is a separate matter, handled outside the postmortem.
>
> **Follow-up:** *Do you remove names?* — Using roles ("the on-call engineer") often helps, but the culture matters far more than anonymisation.

## Core

> [!question]- 9. Why shouldn't the Incident Commander debug the problem?
> Because then nobody is coordinating. Command is a full-time job during a serious incident, and debugging demands deep, narrow focus. One person can't do both well.
>
> When the IC is heads-down in a terminal:
>
> - Parallel workstreams go untracked and work is duplicated
> - Stakeholder updates stop
> - Nobody notices the investigation has been stuck on one hypothesis for 30 minutes
> - Conflicting changes go out unchecked
> - Escalation happens late
>
> The IC should be asking: what is the current impact, what is our fastest mitigation, who is doing what, when do we check back, do we need more people?
>
> The exception is a small team or a minor incident where one person wears all hats. That is a conscious trade-off. The trigger to split is a second responder arriving, severity rising, or updates being missed.
>
> If the IC turns out to be the only person who knows the failing system, they should hand command to someone else and become the technical lead.
>
> **Follow-up:** *Does the IC need deep technical knowledge?* — Enough to judge risk and ask good questions; facilitation and decisiveness matter more.

> [!question]- 10. What authority does the IC have over more senior people?
> For the scope and duration of the incident, the IC has the final say on coordination and response decisions, even over senior engineers or executives who are present.
>
> Without this you get several senior people directing the response independently: one starts a rollback while another is halfway through a different fix.
>
> This authority has to be agreed **before** incidents happen, with leadership explicitly backing it. Many teams adopt the role title but slide back to org-chart deference under pressure.
>
> In practice:
>
> - Executives get information through the comms lead, not by questioning debuggers
> - A senior person with an idea proposes it; the IC decides
> - If a senior person wants to run the response, they take over IC through an explicit handoff
>
> The authority is bounded. It does not cover business decisions outside the response, such as legal notification or refunds, which go to their owners. And a good IC listens: final say is not a substitute for input. A useful technique is "I plan to fail over in two minutes, any strong objection?".
>
> **Follow-up:** *An executive keeps interrupting?* — Politely redirect them to the comms channel and the next update time.

> [!question]- 11. How do you hand off the IC role during a long incident?
> Explicitly, with a summary, a confirmed acceptance and a public announcement.
>
> 1. Outgoing IC summarises: current impact and status, what was tried, what is in progress and by whom, open risks, next steps, next promised update
> 2. Incoming IC confirms understanding and says they accept, not just "ok"
> 3. Timestamped announcement: "IC handoff from X to Y at 14:00 UTC"
> 4. Outgoing IC stays for a short overlap for questions, then leaves fully
>
> The risk is an implicit handoff: the IC goes to sleep assuming someone picked it up. That leaves an authority vacuum, with decisions stalling or several people making them.
>
> For incidents that run for many hours, plan rotation proactively. Decision quality drops with fatigue, and the tired person is the worst judge of it. A limit of a few hours per shift is reasonable, and the same applies to technical responders.
>
> A written state summary pinned in the channel makes handoffs far cheaper and helps late joiners too.
>
> **Follow-up:** *Outgoing IC stays around and keeps giving orders?* — That breaks single command; they now advise through the new IC.

> [!question]- 12. What do you do during the Communications Lead role, and what goes into an update?
> The comms lead owns all outward messaging so responders aren't interrupted: internal stakeholders, support teams, the status page and sometimes key customers.
>
> Internal template:
>
> ```
> [TIME UTC] Status: <brief, factual>
> Impact: <who and what, how badly>
> Actions in progress: <what is happening now>
> Next update: <time>
> ```
>
> Key practices:
>
> - Commit to a cadence, for example every 30 minutes for SEV1, and send the update even if nothing changed
> - State what you know and what you don't; no speculation about cause
> - Write impact in user terms ("card payments fail for some users"), not component terms
> - One source of truth that people are pointed to, so "any news?" messages stop
>
> The comms lead pulls information from the channel or asks the IC, never pings the person mid-debug.
>
> **Follow-up:** *Nothing changed since the last update, do you still send it?* — Yes. "No change, still working on X, next update 15:30" proves someone is on it. Silence invites interruptions.

> [!question]- 13. A stakeholder asks "when will it be fixed?". What do you say?
> I commit to the next communication time, not to a resolution time I don't control.
>
> "We've identified the likely cause and are rolling back. I'll update you at 14:30" is honest. "Fixed in 30 minutes" is a promise about an outcome I can't guarantee; when it passes, trust drops and every later message is doubted.
>
> What I can legitimately share:
>
> - What is happening now and what the next step is
> - Known durations of mechanical operations, clearly labelled: "a full rollback normally takes about 10 minutes; we'll confirm recovery after that"
> - Workarounds users can apply now
> - Confidence level: "likely cause, not yet confirmed"
>
> If leadership needs an estimate for a business decision, such as whether to notify partners, give a range with assumptions and say what would invalidate it.
>
> The same applies even more strongly to the public status page, where an ETA is read as a promise.
>
> **Follow-up:** *When is an ETA acceptable?* — When the remaining work is well understood and bounded, for example a restore at a measured rate, and you still state it as an estimate.

> [!question]- 14. Describe an escalation policy. How do you choose the ack window?
> An escalation policy defines who is notified, in what order, and how long each has to acknowledge before the next layer is paged.
>
> ```
> L1: Primary on-call            ack 5 min
> L2: Secondary on-call          ack 5 min
> L3: Team lead (phone call)     ack 10 min
> L4: Engineering manager / wider escalation
> ```
>
> The window is a trade-off:
>
> | Window | Failure |
> |---|---|
> | Too short (60-90 s) | Escalates past someone who is already waking up or investigating; two people collide |
> | Too long (20+ min) | An unreachable primary means users suffer for no reason |
>
> Set it from the realistic time for a woken person to pick up the phone and tap acknowledge, per severity tier, then check real ack-time data. Don't copy vendor defaults.
>
> Gotchas: make pages override do-not-disturb, use phone calls for the urgent tier, test the chain periodically, and make sure ack doesn't silence the problem forever. Many platforms can re-trigger if an acknowledged incident stays open.
>
> **Follow-up:** *Ack versus escalate?* — Ack means "I own this now". Asking for help should be a separate, encouraged action.

> [!question]- 15. What does the pipeline look like from an alert firing to a person being paged?
> It is several stages, and knowing them helps you debug both "nobody was paged" and "forty people were paged".
>
> 1. **Alert fires** in Prometheus or another monitoring system
> 2. **Routing**: which team owns it, usually by label matching
> 3. **Grouping, deduplication, inhibition**: is it part of something already firing?
> 4. **Escalation policy**: who, in what order, with what ack window
> 5. **Delivery**: push, SMS, phone call
> 6. **Ack tracking**: did a human confirm in time?
>
> If nobody was paged, walk it in order: did the rule evaluate and fire (including missing data)? Is it silenced or inhibited? Which route matched? Did the receiver deliver (check notification failure metrics and the paging platform log)? Was the schedule populated? Did the phone block the notification?
>
> A good practice is an always-firing "watchdog" alert that feeds an external dead man's switch, so you learn when the alerting pipeline itself is broken.
>
> **Follow-up:** *Which stage fails most silently?* — Routing and schedules: a syntactically valid route to a disbanded team raises no error.

> [!question]- 16. What is alert routing and follow-the-sun? What goes wrong?
> Routing maps an alert to an owning team, typically via labels kept next to the alert rules.
>
> ```yaml
> route:
>   receiver: catch-all
>   routes:
>     - matchers: [team="payments"]
>       receiver: payments-ticket
>       routes:
>         - matchers: [severity="page"]
>           receiver: payments-page
> ```
>
> Follow-the-sun adds time of day: pages go to whichever region is in working hours, so nobody is woken routinely. A 24/7 fallback remains only if regions don't cover the whole clock, for severities that cannot wait.
>
> What goes wrong:
>
> - **Ownership drift**: a service moves teams but the label still points to the old rotation. Nothing errors.
> - **Missing labels**: alerts fall to the default receiver that nobody watches.
> - **Handover gaps**: an incident in progress at region change needs an explicit handoff.
>
> Fixes: derive ownership from a service catalog, fail CI if a rule has no owner label, review routes periodically, test them with `amtool config routes test`, and make the catch-all go to a monitored queue.
>
> **Follow-up:** *Cost of follow-the-sun?* — Needs enough skilled people per region and disciplined written handovers.

> [!question]- 17. What is alert fatigue and how do you fix it?
> When responders get many false, non-actionable or self-resolving pages, they start reacting with less urgency to all pages, including real ones. It is a property of the alert stream, not of the engineer's diligence.
>
> Fixes, technical:
>
> - Page on **symptoms** users feel (error rate, latency), not every cause (CPU high)
> - Use SLO **burn-rate** alerts with multiple windows
> - Group, deduplicate and inhibit
> - Delete or downgrade alerts that need no action; send them to tickets or dashboards
> - Automate the response where it is deterministic
>
> Fixes, organisational:
>
> - Treat sustained high page volume as an incident of its own, with an owner
> - Review every page at on-call handover: was it actionable?
> - Track pages per shift and the out-of-hours share; Google's SRE guidance suggests about two incidents per 12-hour shift as a maximum
> - Give on-call time to fix noisy alerts
>
> Gotcha: simply raising thresholds reduces noise but silently delays detection. Check the effect on time-to-detect.
>
> **Follow-up:** *Test for whether something should page?* — It is urgent, user-affecting or imminently so, and needs a human action now.

> [!question]- 18. What makes on-call sustainable?
> Manageable load, enough people, clear support, and recovery time.
>
> - **Rotation size**: enough people that each is primary only occasionally; Google's SRE book puts the minimum for 24/7 primary plus secondary at 8 for a single-site team, or 6 per site for two sites
> - **Primary and secondary**, so one missed page is not an outage
> - **Page volume**: low enough that each incident can be followed up properly
> - **Good tooling**: actionable alerts, linked runbooks, access already granted and tested
> - **Compensation and time off** after a bad night, without having to ask
> - **Onboarding**: shadow, then reverse-shadow, before going primary
> - **Handover**: ongoing issues, silences in place, risky changes coming
> - **Psychological safety** to escalate without looking weak
>
> The gotcha is measuring only reliability and not the people. A service can have great uptime because two experts are quietly exhausted, which is both a retention risk and a single point of failure.
>
> Developers sharing on-call for their own services also helps, because the people who can remove the noise are the ones feeling it.
>
> **Follow-up:** *What do you do if the rotation is too small?* — Merge rotations with shared runbooks, page only the critical tier out of hours, and make the staffing risk explicit to management.

> [!question]- 19. Why do "Five Whys" often produce bad postmortems?
> Because people run it as a single chain, take the first plausible answer at each step, and end with one "root cause". Real incidents come from several factors interacting.
>
> ```
> Linear:  outage <- pool exhausted <- traffic spike <- marketing campaign
>
> Branching: pool exhausted because
>   - traffic spiked (trigger)
>   - AND pool was sized for average load
>   - AND nothing shed load near the limit
>   - AND the alert at 95% gave no lead time
> ```
>
> The linear version concludes "coordinate campaigns better". The branching one gives four things to fix, three of which protect you against any future spike.
>
> Better practice:
>
> - At each level ask "what else contributed?"
> - Ask "how" and "what made this make sense at the time" as well as "why"
> - Separate the trigger from the conditions that made it harmful
> - Include why detection and recovery took as long as they did
>
> A postmortem with exactly one root cause has usually stopped too early.
>
> **Follow-up:** *How many action items then?* — Not one per factor automatically; prioritise the few with the best risk reduction and record what you accept.

> [!question]- 20. How do you write good action items?
> Each one is specific, has a single owner, a due date, a clear completion criterion and a ticket in the team's normal backlog.
>
> ```
> Weak:   Improve database monitoring.
> Strong: Alert when connection pool usage exceeds 70% for 10 min
>         (currently 95%). Owner: database team lead. Due: 2027-01-15.
> ```
>
> Points that matter:
>
> - **Same tracker as other work.** A checklist inside the postmortem document is invisible at planning time and rarely gets done.
> - **A mix of types**: prevent, detect, mitigate, process, capacity, training. If every postmortem says "add monitoring, update runbook", the process has become ritual.
> - **Prefer system fixes** over "be more careful" or "train people".
> - **Priority and a review loop**: overdue items from SEV1s get escalated.
> - **Few and real** beats many and aspirational. Explicitly accepting a risk is better than a ticket everyone knows will never be done.
>
> Measure completion rate within the committed time, not the number of items created.
>
> **Follow-up:** *Who protects the capacity?* — Management, for example through an error-budget policy that shifts work to reliability when the budget is burned.

> [!question]- 21. What should "What went well" and "Where we got lucky" contain?
> "What went well" lists specific practices worth repeating. "Where we got lucky" lists conditions that, had they been slightly different, would have made it much worse.
>
> | Weak | Useful |
> |---|---|
> | "Team collaborated well" | "On-call opened the DB runbook within 5 minutes, which led straight to the rollback" |
> | "We were lucky" | "It happened at 02:00; at peak, about ten times more users would have been hit" |
>
> Luck examples worth capturing:
>
> - The one expert happened to be awake
> - Someone noticed a graph by chance, no alert fired
> - The backup was fine but had never been restore-tested
> - The corruption was noticed before backups rotated out
>
> Each piece of luck is a real weakness that simply didn't bite this time, so many deserve an action item. They are essentially free lessons.
>
> Going well also matters: knowing the kill switch saved the day tells you to build kill switches elsewhere.
>
> **Follow-up:** *A good test for "went well" entries?* — Could another team deliberately copy it? If not, it is filler.

> [!question]- 22. How do you build an accurate incident timeline?
> From evidence first, memory second.
>
> | Source | Good for |
> |---|---|
> | Monitoring and alert history | Exact onset, firing, recovery times |
> | Incident channel logs | Who did what and why, timestamped |
> | Deploy, CI and audit logs | Changes and manual actions |
> | Version control | Emergency fixes |
> | Interviews | Reasoning, confusion, context |
>
> Memory is unreliable for timing and subject to hindsight bias: the messy middle gets compressed into a tidy path that looks obvious afterwards. But only people can tell you why an action seemed right at the time, so both are needed.
>
> Practical points:
>
> - Use one timezone, ideally UTC, and check clock skew between sources
> - Record when the failure **started**, not only when it was detected
> - Include dead ends and wrong hypotheses; they show where tooling misled people
> - Export chat and capture dashboards early, before retention removes them
>
> A scribe during the incident, or a bot that records channel messages, makes this far easier.
>
> **Follow-up:** *Alert time or impact start?* — Both; the difference is your detection delay.

> [!question]- 23. How do you facilitate a postmortem meeting?
> With a neutral facilitator, ideally not the person most involved, and a prepared draft timeline so the meeting is about analysis rather than recalling facts.
>
> The facilitator guards against two failures:
>
> 1. **Premature closure**: the group grabs the first plausible explanation to end an uncomfortable talk. Ask "what else contributed?" and "what would still be true if that fix had been in place?"
> 2. **Indirect blame**: rephrase in real time.
>
> | Instead of | Ask |
> |---|---|
> | "Why didn't you check X?" | "What would have made X visible before deploy?" |
> | "Who approved this?" | "What did review have to go on?" |
>
> Also: state the blameless premise, invite quieter participants, ask what people saw and expected at each decision point, park solution design for a follow-up, and finish with owners and dates.
>
> Senior leaders in the room can suppress candour, so think about who attends.
>
> **Follow-up:** *Someone says "it was totally my fault"?* — Acknowledge it, then move to why the system let one action cause this much damage.

> [!question]- 24. Why is mean MTTR a weak metric?
> It mixes unlike incidents and is dominated by outliers, because durations are heavily right-skewed.
>
> ```
> 20 incidents x 25 min + 1 incident x 840 min
> mean   = (500 + 840) / 21 ≈ 63.8 min
> median = 25 min
> ```
>
> One outlier makes the "typical" incident look more than 2.5 times longer.
>
> Also, a rise may just mean a different mix: more slow data-corruption cases and fewer quick failovers, with no process regression. And with small samples, quarter-to-quarter changes are often noise.
>
> Better:
>
> - Report median and p90, plus total incident-minutes or error budget consumed for aggregate impact
> - Segment by severity and failure class
> - Break down by phase
> - Read the individual long incidents
>
> Never make MTTR a target. People will close early, reclassify, or avoid declaring.
>
> **Follow-up:** *What does the R stand for?* — Repair, recover, resolve or respond depending on who you ask, so define start and stop points before comparing anything.

> [!question]- 25. What are MTTA and MTTR, and what else would you track?
> MTTA is mean time from alert to human acknowledgement. MTTR is usually mean time from incident start to confirmed recovery or resolution.
>
> MTTA tells you about paging health: rising values suggest fatigue, broken notifications or a bad schedule. It says nothing about how well you fix things, and a reflexive ack can make it look great.
>
> Alongside them I'd track:
>
> - **Time to detect**: failure onset to alert
> - **Time to mitigate**: when users stopped hurting, often more meaningful than "resolved"
> - **Detection source**: alerts versus customers telling you
> - **Repeat incident rate** for the same cause
> - **Action item completion** on time
> - **Change failure rate**: how many deploys cause incidents
> - **Page load** per shift and out of hours
> - **SLO / error budget** consumption
>
> Customer-detected share and repeat rate are especially telling: one exposes monitoring gaps, the other shows the learning loop isn't working.
>
> **Follow-up:** *MTBF?* — Mean time between failures; limited for software, where "failures" differ wildly. SLO attainment is usually more useful.

> [!question]- 26. How do you know the incident management process itself is working?
> By looking at outcomes and recurring patterns, not at the volume of paperwork.
>
> Signals of poor health:
>
> - Same underlying cause recurs: actions are ineffective or not finished
> - Action items overdue or never ticketed
> - Incidents declared late, or first reported by customers
> - No clear IC, or the IC debugging
> - Postmortems arriving weeks late
> - Runbooks that fail when used
>
> These are mostly process failures, not technical ones, so they return until the process changes: the declaration bar, role assignment, action-item tracking.
>
> A useful practice is a periodic cross-incident review, a "postmortem of postmortems", say quarterly. Individually unrelated incidents may share a theme: config changes without staged rollout, one dependency, weak detection in one area. That justifies bigger investments that no single incident would.
>
> Game days test the process without waiting for a real outage: paging, access, roles and comms.
>
> **Follow-up:** *Fewer declared incidents, is that good?* — Not necessarily; it may mean under-declaration. Check customer reports and SLO data.

## Deep

> [!question]- 27. Where did the Incident Command System come from, and what does tech take from it?
> ICS came out of US wildland firefighting in the 1970s, after large California fires exposed coordination failures: incompatible terminology, unclear authority, duplicated effort, no way to scale the organisation.
>
> Tech, notably Google SRE practice, borrows these ideas:
>
> - **Common terminology and predefined roles**, so people who don't know each other can work together
> - **Modular organisation**: one person holds all roles in a small incident; in a large one, roles and sub-leads are staffed from the same template
> - **Single command** with explicit transfer
> - **Manageable span of control**
> - **A shared state document** and planned handoffs
> - **Formal demobilisation**
>
> ```
> IC
> ├── Operations lead
> │   ├── Database team
> │   └── Network team
> ├── Communications lead
> └── Planning / scribe
> ```
>
> The value is not inventing structure mid-crisis, when improvisation is least reliable.
>
> Don't copy it whole. Full ICS has sections such as logistics and finance that a software incident rarely needs. Keep it light or people will avoid declaring.
>
> **Follow-up:** *How do you make it stick?* — Training, drills, and using it on small incidents so it is habitual.

> [!question]- 28. What is span of control and how does it apply to incidents?
> It is the number of people or workstreams one lead coordinates directly. ICS guidance is roughly 3 to 7, with 5 as a good target.
>
> An IC directing 15 engineers who are each chasing a different hypothesis will lose track. Signs:
>
> - The IC can't say who is doing what
> - Status reports get lost or unanswered
> - Two people do the same check, or make conflicting changes
> - Decisions queue behind the IC
>
> The fix is an intermediate layer: for example three workstreams (database, network, application), each with a lead who coordinates its people and reports to the IC at set checkpoints. Side discussions move to sub-channels; decisions and findings come back to the main channel.
>
> Also reduce the crowd. People who are only watching should read a status summary instead of joining the call, and those not needed should be released.
>
> The skill is noticing overload in real time and restructuring, not reciting the number.
>
> **Follow-up:** *Risk of sub-teams?* — Silos. Keep short syncs and require that any change to shared systems is announced centrally.

> [!question]- 29. What is demobilisation and why bother?
> It is formally standing the response down: closing the incident and releasing everyone who was pulled in.
>
> Without it, people stay half on the hook. They keep checking graphs, don't go to bed, don't return to normal work, and nobody is sure who is watching.
>
> A closure message:
>
> ```
> Incident resolved at 03:40 UTC, stable for 45 minutes.
> All responders released. On-call (primary) keeps watching.
> Temporary changes to revert: replicas 20 -> 8, alert silence until 09:00.
> Postmortem owner: tech lead, draft by 2027-01-07.
> ```
>
> Things to check before closing:
>
> - Service levels stable for a defined bake period
> - Temporary mitigations listed with owners: scaled capacity, disabled flags, silences, suspended GitOps sync, emergency access
> - Backlogs and queues drained, data repair tracked
> - Status page and stakeholders updated
> - Follow-ups and postmortem owner assigned
>
> The forgotten silence or suspended sync is a classic cause of the next incident.
>
> **Follow-up:** *Mitigated but not fixed?* — Downgrade or close the live incident, and keep a tracked item with an owner and a date.

> [!question]- 30. What is Unified Command and when does a single IC not apply?
> Unified Command is used when an incident spans organisations with no single authority over all of them. Their commanders agree shared objectives and strategy, while each keeps authority over its own people and resources.
>
> The tech case: your service is down because of a cloud provider or vendor. You can't command their responders, and they can't change your system.
>
> So:
>
> - Your IC runs your response fully: failover, degraded mode, customer comms
> - Appoint a liaison who owns the vendor ticket and escalation path
> - Share evidence: timestamps with timezone, request IDs, regions, impact
> - Agree sync points and record what they commit to
> - Don't just wait; work your own mitigations in parallel
>
> Two mistakes: **overreach**, behaving as though you command their teams, and **underreach**, going passive on your own side because "it's their outage".
>
> Within one company, you usually can and should appoint one person with authority across teams, since shared leadership exists somewhere.
>
> **Follow-up:** *What should be ready beforehand?* — Support tier, escalation contacts, and a tested degraded mode or failover plan.

> [!question]- 31. Why are cross-team incidents structurally different, and what fails?
> A shared dependency such as auth, a database cluster, a service mesh or a config service breaks, and several teams each see their own service failing. Every team's on-call process works as designed, and the combined result is chaos.
>
> Three failure modes:
>
> 1. **Separate declarations** for one cause: several channels, several ICs, duplicated investigation
> 2. **Conflicting mitigations**: one team rolls the shared service back while another scales it up, and each masks the other's effect
> 3. **No coordination authority across peers**: no rule for whose IC leads
>
> Improving each team's process doesn't help. You need a layer above them:
>
> - A visible shared channel where "this looks like [shared service], not just us" gets posted immediately
> - A defined major incident commander who can merge incidents
> - A rule that changes to a shared system are proposed and confirmed there first
> - Change events from all teams visible on one timeline
> - Grouping and dependency-aware alerting so the common cause surfaces early
>
> **Follow-up:** *Which team should touch the shared service?* — Its owning team, coordinated by the major incident commander; consumers mitigate on their own side.

> [!question]- 32. Explain the major incident commander pattern.
> It is one person with authority across several team-level incidents that share a cause.
>
> ```
> Major Incident Commander
> ├── Team A IC      (Team A's own mitigation and comms)
> ├── Team B IC      (Team B's own mitigation and comms)
> └── Platform IC    (the shared root cause)
> ```
>
> Responsibilities:
>
> - Recognise the common cause and merge channels, timeline and state
> - Decide sequencing and priority for anything touching the shared dependency
> - Keep one external message rather than three different ones
>
> Team ICs keep authority over actions scoped to their own service, such as enabling a fallback, shedding load, or updating their stakeholders.
>
> This avoids both no coordination and one person trying to direct dozens of unfamiliar engineers directly.
>
> Define the role in advance: a duty rotation, how to page it, and when to engage it (for example two or more teams affected by a suspected common cause). If nobody holds it, the first person who sees the pattern takes it and says so.
>
> In ICS terms this is closer to Area Command, an authority over several incidents, than to Unified Command, which is joint command of one.
>
> **Follow-up:** *Why not the platform IC?* — They should stay focused on fixing the dependency.

> [!question]- 33. How do you prevent conflicting mitigation actions?
> Make "announce, check, then execute" the norm for any change during an incident.
>
> ```
> "About to roll back config-service to the previous version.
>  Affects all consumers. Any objection or conflicting action in flight?"
> ```
>
> Then the IC confirms, you execute, and you report the result.
>
> Why: two reasonable changes made minutes apart can interfere. Say one team rolls back a shared config service while another scales it. Depending on timing and tooling, new replicas may still come from the bad version, so the symptom returns and it looks as if the rollback didn't work.
>
> Supporting practices:
>
> - One channel per incident and one change at a time on a given component, so you can attribute effects
> - State the expected result and how you'll verify it
> - Freeze unrelated deploys to affected systems, including automated ones such as autoscalers or GitOps sync if they will fight you
> - Change events posted automatically to the channel
> - Access controls so only the owning team changes shared services
>
> The check costs under a minute. Keep it low-ceremony or people will skip it.
>
> **Follow-up:** *Nobody answers?* — The IC decides; silence after a short stated window shouldn't stall mitigation.

> [!question]- 34. Explain grouping, inhibition and silencing in Alertmanager.
> - **Grouping** bundles related alerts into one notification
> - **Inhibition** suppresses notifications for some alerts while another alert is firing
> - **Silencing** is a manual, time-limited mute based on matchers
>
> ```yaml
> route:
>   receiver: platform
>   group_by: [alertname, cluster]
>   group_wait: 30s       # wait before the first notification of a group
>   group_interval: 5m    # wait before notifying about changes to the group
>   repeat_interval: 4h   # re-notify if still firing
>
> inhibit_rules:
>   - source_matchers: [alertname="RedisClusterDown"]
>     target_matchers: [alertname=~".*(HighErrorBudgetBurn|RedisConnectivityFailed)"]
>     equal: [cluster]
> ```
>
> Use `matchers`; the older `match` and `match_re` forms are deprecated.
>
> Trade-offs: longer `group_wait` gives a more complete first page but delays it. Grouping too broadly hides a second, unrelated failure inside an existing notification. A wide inhibition rule can swallow a genuine independent problem, so constrain it with `equal`. If the labels in `equal` are missing on both sides, they count as equal, which can inhibit far more than intended.
>
> **Follow-up:** *Does grouping work across routes?* — No. Alerts sent to different routes or receivers are notified separately.

> [!question]- 35. A shared Redis fails over and 12 teams get about 150 pages. How do you design it to produce one?
> Alert on the cause at the source, route it to the owner, and inhibit the downstream symptom pages.
>
> Why 150 happens: each of 12 services has a burn-rate alert and a Redis connectivity alert, 24 rules firing within seconds, each escalating separately.
>
> Design:
>
> 1. A `RedisClusterDown` alert from monitoring Redis itself, routed to platform on-call
> 2. Consistent labels, such as `cluster` or `dependency`, on downstream alerts
> 3. Inhibit rules covering **both** the burn-rate and connectivity alerts
> 4. `group_wait` long enough for the source alert to fire first
> 5. A blast-radius list on that page: annotation, dashboard or catalog link
>
> Note that inhibited alerts are not included in the notification, so the page won't list the affected services by itself.
>
> Trade-offs: a brief failover may recover before the source alert's `for` duration, leaving symptoms uninhibited. And suppressing every consumer alert can hide one that doesn't recover, for example a client that never reconnects. Scope the inhibition, and let it lift naturally when the source resolves. Teams can still get non-paging notices.
>
> **Follow-up:** *Alternative?* — Event correlation in the paging platform, grouping by dependency graph.

> [!question]- 36. How does aggregate MTTR hide a growing problem?
> Different phases can move in opposite directions and cancel out.
>
> | Quarter | Detect | Triage | Investigate | Mitigate | Confirm | Total |
> |---|---|---|---|---|---|---|
> | Q1 | 4 | 3 | 20 | 12 | 3 | 42 |
> | Q2 | 9 | 3 | 15 | 12 | 3 | 42 |
> | Q3 | 15 | 3 | 10 | 11 | 3 | 42 |
>
> (minutes)
>
> The headline says stable. In fact detection nearly quadrupled, while growing familiarity made diagnosis faster.
>
> The cause in this example: alert thresholds were loosened several times after incidents to cut false positives. Each change was reasonable; nobody tracked the cumulative effect on time to first alert.
>
> Fixes: revert, or better, use multi-window burn-rate alerting, which improves precision without just widening thresholds. And require that any threshold change states its effect on detection time, ideally replayed against past incidents.
>
> Caveat: phase means add up to the total mean, but phase medians generally do not.
>
> **Follow-up:** *How do you collect phase data cheaply?* — Record a few timestamps per incident: onset, alert, ack, mitigated, resolved.

> [!question]- 37. How do you decompose MTTR and what does each phase tell you?
> Split it into detect, triage, investigate, mitigate and confirm, then fix the longest one.
>
> | Phase | If slow, look for |
> |---|---|
> | Detect | Missing instrumentation, insensitive thresholds, long `for` windows |
> | Triage | Unclear ownership, vague severity rules, wrong routing |
> | Investigate | Poor observability, no runbook, unfamiliar system, no change history |
> | Mitigate | Slow rollback, no kill switch, manual approvals, missing access |
> | Confirm | Weak success criteria, long bake needed, backlog draining |
>
> Two incidents of 60 minutes can need opposite fixes: one lost 50 minutes before anyone knew (instrumentation), the other knew at minute two and spent 50 rolling back (deployment tooling).
>
> Limits: phases overlap and loop in real life, mitigation often happens before root cause is known, and timestamps are approximations. Use this to point you at incidents worth reading, not as precise accounting. Look at the distribution per phase and by failure class, not just an average.
>
> **Follow-up:** *Which phase is usually cheapest to improve?* — Depends on your data, but linking runbooks and recent deploys to alerts is often a quick win.

> [!question]- 38. What is a hero-narrative postmortem and why is it harmful?
> It tells the incident as a success story about one person's brilliant save: "Thanks to Priya's deep knowledge, she patched the running process and averted a longer outage."
>
> The facts may be true and the praise deserved. The harm is that the systemic finding disappears: recovery depended on one person's undocumented knowledge and availability, using a risky manual change in production. Celebrating it signals this is fine, so nobody documents the procedure or trains a second person.
>
> Rewrite it:
>
> > "Diagnosis needed knowledge currently held by one engineer. They were reachable; otherwise there was no documented procedure and mitigation would likely have taken hours."
>
> With actions:
>
> - Write and test the runbook
> - Train a second engineer
> - Add an integrity guard that stops the job automatically
> - Reconcile and verify the manual patch in source control
>
> Keep the recognition; give it directly and warmly. In the document, treat the need for heroics as a finding.
>
> **Follow-up:** *How do you spot it?* — Phrases like "luckily X knew" or "saved the day" without a matching action item.

> [!question]- 39. Name other ways a postmortem process quietly degrades.
> Each has a different cause, so each needs its own fix.
>
> | Anti-pattern | Sign | Fix |
> |---|---|---|
> | Historical record only | Great timeline, no real change | Actions go into the sprint backlog |
> | Vague actions | "Improve monitoring" | Owner, date, completion criteria |
> | Stale learning | Draft weeks later | Publishing SLA of 3-5 business days |
> | Hero narrative | "Saved the day" | Treat reliance on heroics as a finding |
> | Single root cause | One tidy cause | Branching contributing factors |
> | Ritual actions | Same two items every time | Actions that follow from the analysis |
> | Isolated documents | Same theme keeps recurring unnoticed | Periodic cross-incident review |
> | Blame by phrasing | "Failed to check" | Facilitator reframes to the system |
>
> "What happened" is satisfying to write and has a clear end. "What should change" involves contested priorities, so it tends to trail off. That is where management attention is needed.
>
> A process can look healthy by volume and change nothing, so measure completion and recurrence.
>
> **Follow-up:** *Why does lateness matter beyond memory?* — The wider audience has moved on, and the chance to fund the fixes is weaker.

> [!question]- 40. When do you update the public status page, and how granular should it be?
> Acknowledge fast, within minutes of confirming customer impact. A short honest note beats a detailed one 30 minutes late: "We are investigating reports of checkout failures. Next update by 14:30 UTC."
>
> Silence reads as either "they don't know" or "they're hiding it". The usual failure is not indifference; nobody owns the decision because everyone is mitigating. So assign comms at declaration, set a time target per severity, and pre-approve templates so no sign-off chain blocks the first post.
>
> Granularity:
>
> | | One status per product | Per component or region |
> |---|---|---|
> | Unaffected customers | Worried unnecessarily | Can see their part is green |
> | Effort under pressure | Low | Higher |
> | Risk | Overstating | Wrongly showing green |
>
> A practical answer: component-level in general, but early in an incident mark a broader set as "investigating" and narrow it as scope firms up.
>
> Security incidents differ: what you say and when may be constrained by legal obligations, so involve legal early.
>
> **Follow-up:** *Automate the status page from alerts?* — Partly at most; a false public outage is costly, so a human usually confirms.

> [!question]- 41. What infrastructure requirement does a status page have?
> It must be independent of the system it reports on, otherwise it fails exactly when needed.
>
> Shared dependencies to look for:
>
> - Same cloud account, region or Kubernetes cluster
> - Same DNS zone or provider, CDN, load balancer
> - Same SSO, so you can't log in to post during an auth outage
> - Email or SMS sending that depends on the broken database
> - Deployment pipeline needed to publish an update
> - Assets or an API fetched from production
>
> This is why hosted status-page products exist. If you self-host, treat independence as a hard requirement: separate provider or at least separate account and region, static content, separate credentials with a break-glass path.
>
> A hosted vendor isn't automatically independent; it may run on the same cloud provider, so check.
>
> Subscriber notifications (email, SMS, webhook, RSS) have their own fan-out that can lag or fail, so test it. The same independence logic applies to your incident tooling: chat, paging, runbooks and dashboards. Have a fallback bridge and offline copies.
>
> **Follow-up:** *How do you verify it?* — Run a game day assuming the primary region and SSO are gone.

## Scenario

> [!question]- 42. You're paged at 3am: API error rate is 30% and climbing. What do you do?
> 1. **Ack** so escalation knows someone has it.
> 2. **Confirm impact** on the dashboard: which endpoints, regions, since when. If real, declare now; 30% and rising is likely SEV1 or SEV2.
> 3. **Get roles**: I'm IC and tech lead for now, and page the secondary so one of us can coordinate.
> 4. **Ask what changed** around onset: deploys, flags, config, infra, traffic, certificate expiry, dependency status.
> 5. **Mitigate**:
>    - Change correlates: roll it back or disable the flag
>    - One zone or instance set bad: drain it
>    - Overload: scale or shed load
>    - Dependency down: fail over or degrade gracefully
> 6. **Verify** error rate and latency recover, then watch for a bake period.
> 7. **Communicate** throughout: first status within minutes, then on a cadence.
> 8. **Close** explicitly, list temporary changes, schedule the postmortem.
>
> If I have no solid lead after about 15 minutes, I escalate to the people who own the suspect component. Before restarting everything, I save logs or keep one bad pod.
>
> **Prevention** follows from the postmortem: canary releases with automated rollback, deploy markers on dashboards, a runbook linked from the alert.

> [!question]- 43. You roll back the suspect deploy but errors continue. Now what?
> Treat it as new evidence, not as a reason to roll back further at random.
>
> 1. **Did the rollback actually happen?** Check running image or version on all instances. GitOps may have re-applied the bad version; a rollout may be stuck; a CDN or cache may still serve old content.
> 2. **Is the signal fresh?** Rate windows lag by minutes. Also check retry storms and draining backlogs.
> 3. **Did the deploy leave persistent effects?** A schema migration, poisoned cache, bad messages in a queue or corrupted rows survive a code rollback.
> 4. **Is it really the cause?** Compare onset with the deploy time precisely. If errors started earlier, it was coincidence.
> 5. **What else changed?** Flags, config, infrastructure, traffic, certificates, quotas, a dependency.
> 6. **Is someone else acting on the same system?** Uncoordinated changes can mask each other.
>
> Meanwhile: tell the IC and channel the hypothesis is ruled out, update stakeholders, pull in the dependency owner, and consider a different mitigation such as traffic shift or degraded mode.
>
> **Prevention:** expand-and-contract migrations so rollback stays safe, feature flags for risky paths, and versioned cache keys.

> [!question]- 44. An alert fired but nobody responded for 40 minutes. How do you investigate?
> Walk the paging pipeline with evidence, keeping it blameless.
>
> 1. **Rule**: when did it start firing? Alert history shows whether the delay was before or after firing (`for` duration, missing data, flapping that keeps resetting).
> 2. **Silences and inhibitions**: was something muting it? A forgotten broad silence is common.
> 3. **Routing**: which receiver got it? A stale team label may send it to an abandoned channel.
> 4. **Severity**: did it go to chat or ticket instead of paging?
> 5. **Schedule**: was anyone on call? Gaps appear with leave, offboarding, timezone errors.
> 6. **Delivery**: platform logs for push, SMS and call. Do-not-disturb or no signal?
> 7. **Ack and escalation**: was it acked by reflex and forgotten? Did the policy have a second layer?
>
> Then look at context: had the person been paged many times that week? That points to fatigue, not negligence.
>
> **Fixes** match the finding: routing tests and owner checks in CI, phone calls with override for critical pages, escalation to a secondary, silence expiry and review, schedule gap alerts, noise reduction.
>
> **Prevention:** regular end-to-end test pages and a dead man's switch for the pipeline.

> [!question]- 45. Two teams are fighting the same incident separately: one rolls back a shared config service, the other scales it up. The symptom keeps returning. How do you handle it?
> Stop further changes first, then merge the response.
>
> 1. **Call a hold**: "No more changes to config-service without confirmation here."
> 2. **Take or assign major incident command**, announced explicitly.
> 3. **Merge** into one channel and one timeline with both teams and the config service owner.
> 4. **Reconstruct what changed** from deploy and audit logs: times, versions, replica counts.
> 5. **Establish actual state**: which version each replica runs now. A mix of good and bad versions would explain intermittent errors.
> 6. **One action**: the owning team brings all replicas to the known-good version and verifies, then decides on capacity separately.
> 7. **Check downstream**: stale or malformed values cached by clients may need a refresh.
> 8. **One stakeholder message** for the whole event.
>
> In the postmortem, the finding isn't that either team acted badly; both acted reasonably with partial visibility.
>
> **Prevention:** a shared major-incident channel, "propose before executing" for shared components, change events visible to consumers, restricted write access, grouped alerts pointing at the dependency, and staged rollouts for config.

> [!question]- 46. Customers have been complaining for 40 minutes and the status page is still green. The incident is being worked. What do you do?
> Post now; don't wait for a root cause.
>
> 1. **Assign a comms lead** immediately, or take it if I'm IC and nobody else can for two minutes.
> 2. **Confirm scope** with the tech lead and support: what fails, for whom, since when.
> 3. **Publish** an honest first note:
>
> ```
> We are investigating checkout failures that started around 13:20 UTC.
> Some purchases are not completing. Next update by 14:15 UTC.
> ```
>
> 4. **Mark components broadly** while scope is uncertain.
> 5. **Brief support** with the same wording and any workaround.
> 6. **Keep the cadence**, without ETAs I can't back.
> 7. **Close honestly**: duration and impact matching what customers experienced, and say whether a postmortem will follow.
>
> Don't backdate or minimise; customers compare with their own experience.
>
> In the postmortem, ask why it took 40 minutes: usually no owner, unclear authority to publish, or a slow approval chain.
>
> **Prevention:** comms role assigned at declaration, per-severity time targets, pre-approved templates, and an automatic reminder in the incident channel if nothing has been posted.

> [!question]- 47. Your quarterly report shows MTTR went from 30 to 65 minutes and leadership is alarmed. How do you respond?
> First find out whether the typical incident changed, before proposing any fix.
>
> 1. **Check definitions**: did start or end points, severity rules or tooling change?
> 2. **Check the distribution**: median and p90 next to the mean. One 14-hour incident among 20 short ones can explain the whole jump.
> 3. **Check the mix**: segment by severity and failure class. More hard incidents, or did quick ones stop being declared? Fewer trivial incidents raises the average while things improve.
> 4. **Check phases**: which one grew, detection, triage, investigation, mitigation or confirmation?
> 5. **Read the long incidents** individually.
>
> Then report plainly: what moved, why, what we'll do, and what we don't know. With few data points, say that it may be noise.
>
> | Finding | Action |
> |---|---|
> | Single outlier | Address that failure class |
> | Detection slower | Fix alerting |
> | Mitigation slower | Rollback and flag tooling |
> | Definition change | Restate comparably |
>
> **Prevention:** report median, p90, total impact minutes and error budget instead of one mean, and never set MTTR as an individual target.

> [!question]- 48. The same kind of outage has now happened three times, each with a postmortem. What's wrong?
> The learning loop is broken. I'd diagnose the process, not just the outage.
>
> 1. **Pull all three postmortems** and compare timelines and factors.
> 2. **Check the action items**: ticketed? done? on time?
> 3. If **not done**: why? No owner, not in the backlog, always outranked by features, too large to start.
> 4. If **done but it recurred**: they addressed triggers or symptoms. Look for the shared underlying condition; redo the analysis with branching factors.
> 5. If each was **analysed alone**: nobody connected them, so a cross-incident review is needed.
>
> Fixes:
>
> - Treat it as one reliability project with an owner and milestones
> - Put it in front of leadership with cumulative cost: minutes, error budget, pages, engineering hours
> - Use the error-budget policy to claim capacity
> - Ship an interim mitigation now (guardrail, runbook, automation)
> - Or explicitly accept the risk, signed by someone who owns it
>
> **Prevention:** track repeat-incident rate, review overdue actions regularly, and verify fixes with a game day or fault injection, not just a closed ticket.

> [!question]- 49. You're IC and the incident call has 25 people, everyone talking, several hypotheses, no progress. What do you do?
> This is a span-of-control failure; add structure.
>
> 1. **Take the floor**: "I'm IC. Pausing for two minutes to reorganise."
> 2. **State the situation**: impact, what we know, what is ruled out.
> 3. **Assign roles**: tech lead, scribe, comms.
> 4. **Split into two to four workstreams**, each with a named lead, a hypothesis and a check-in time: "Database: confirm or rule out lock contention, report at 14:10."
> 5. **Move investigation** to sub-channels; decisions and findings return to the main one.
> 6. **Release the audience**: observers follow written updates; executives go to comms.
> 7. **Set rules**: announce changes before making them.
> 8. **Keep a loop**: impact, progress, decide, reassign, next checkpoint.
>
> Address people by name; "can someone check" gets no owner. In parallel, ask whether a mitigation is available without knowing the cause.
>
> **Prevention:** IC training and drills, a default template for large incidents, a named scribe early, and a norm that joining means checking in with the IC.

> [!question]- 50. A SEV1 has run for six hours overnight. The same people have been on it throughout. What now?
> Rotate people deliberately before fatigue causes a second incident.
>
> 1. **Assess state**: is user impact still ongoing? If mitigated, step down to a watch mode.
> 2. **Bring in relief** for IC, tech lead and comms, from another region or the secondary rotation; page management if needed.
> 3. **Write a handoff**: impact, timeline so far, hypotheses ruled out, actions in flight, temporary changes, risks, next update time.
> 4. **Hand off explicitly**: incoming IC confirms, announcement with timestamp, short overlap, outgoing people leave.
> 5. **Stagger** so not all context changes at once.
> 6. **Release** anyone no longer needed, clearly.
> 7. **Protect recovery**: time off, on-call swapped for the next night.
>
> Tired engineers miss things and take risky shortcuts, and they rarely volunteer to leave, so the IC has to tell them.
>
> **Prevention:** a maximum shift length in the incident process, pre-agreed relief paths, a live state document so handoffs are cheap, and more than one person able to run each critical system.

> [!question]- 51. An engineer ran a destructive command in production and caused an outage. A manager asks you who it was and what will happen to them. How do you run this?
> First recover, then redirect the question to the system.
>
> During the incident: the engineer is often the best source of facts, so keep them involved if they are able, and make clear they are not on trial. Stop further damage, restore from backup or replica, verify data.
>
> With the manager: "They did something the system allowed and that looked reasonable at the time. If we punish it, the next person hides it. What I can give you is why it was possible and what will change."
>
> In the postmortem, ask:
>
> - Why did one person have that access directly?
> - Why was production hard to tell from other environments?
> - Why was there no confirmation, dry run or deletion protection?
> - Did the runbook or ticket suggest the command?
> - How long did restore take, and had it been tested?
>
> Actions: least privilege and just-in-time access, changes through a pipeline with review, deletion protection, distinct prompts, tested restores.
>
> Accountability remains: honest participation and completing the actions. If there is evidence of intent, that is a separate HR or security process, not the postmortem.
