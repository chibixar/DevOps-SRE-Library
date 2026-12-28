# Interview: SRE Practices

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`sre-practices.md`](../16-sre-practices/sre-practices.md)

---

## Warm-up

> [!question]- 1. What is Site Reliability Engineering?
> SRE is what you get when you treat operations as a software problem. You apply engineering methods (automation, measurement, systematic removal of manual work) to keeping systems reliable. The classic phrasing from Google is that it is what happens when you ask a software engineer to design an operations function.
>
> What makes it SRE is a set of practices, not a title:
>
> - SLIs, SLOs and an error budget with a policy behind it.
> - Toil that is measured and capped.
> - Blameless postmortems.
> - Capacity planning with real data.
> - The ability to push back on services that are not ready for production.
>
> The trade-off SRE accepts openly is that 100% reliability is the wrong target. Each extra nine costs more and users often cannot notice it, so you pick a target that is good enough and spend the rest on change.
>
> The common failure is renaming an ops team to "SRE" while the work stays manual and reactive. If nobody can show you an error budget, a toil number or a postmortem action list, the practice is probably not there.
>
> **Follow-up:** *How does SRE differ from traditional ops?* — Traditional ops tends to scale people with the system. SRE tries to scale the system without scaling people linearly, by engineering the manual work away.

> [!question]- 2. How do you define toil?
> Toil is operational work that is manual, repetitive, automatable, tactical, has no enduring value, and grows linearly with the service.
>
> | Trait | Meaning |
> |---|---|
> | Manual | A human has to do it |
> | Repetitive | It keeps coming back |
> | Automatable | A machine could do it |
> | Tactical | Interrupt-driven and reactive |
> | No enduring value | The system is no better afterwards |
> | O(n) with growth | Twice the service means about twice the work |
>
> The definition is deliberately narrow. Toil is not "work I dislike" and not "all operational work". Meetings and administrative tasks are overhead, not toil. Debugging a novel failure is operational but needs judgment and usually leaves lasting improvements.
>
> Restarting a leaking service by hand every few days is toil. Finding the leak is engineering.
>
> Not every trait has to be present in full. The more of them a task has, the more confident you can be that it is toil.
>
> **Follow-up:** *Is all toil bad?* — Small amounts are unavoidable and can be useful for learning a system. It becomes harmful when it crowds out engineering, hurts morale or causes mistakes.

> [!question]- 3. What toil level does SRE aim for, and why not zero?
> The common guidance, originally Google's, is to keep toil below 50% of an SRE's time. The rest is protected for engineering work that reduces future toil or improves reliability.
>
> Why a cap: toil grows with the service. Without a limit it eats the whole week, and then nobody has time to automate, so it grows further. That is a self-reinforcing spiral.
>
> Why not zero:
>
> - New and fast-changing systems always have some manual work.
> - Automating a rare task can cost more than doing it by hand for years, and the automation itself needs maintenance.
> - Automating a poorly understood process can turn a small human mistake into a fleet-wide one.
>
> So you rank candidates by return: frequency times duration, plus error risk and interruption cost, against the cost to build and maintain the automation.
>
> The 50% is a ceiling, not a goal. A team sitting at 48% is not healthy just because it is under the line. Look at the trend and at how the load is spread between people, since an average of 30% can hide one engineer at 70%.
>
> **Follow-up:** *What happens above 50%?* — There should be an agreed response, such as reserving capacity for automation or returning some operational work to the development team.

> [!question]- 4. What is an error budget?
> An error budget is the amount of unreliability your SLO allows. It is 100% minus the SLO target over a window. A 99.9% availability SLO over 30 days allows 0.1%, which is about 43 minutes of full downtime, or one failed request in a thousand.
>
> Its real value is organisational. Without it, "are we moving too fast?" is an opinion-based argument between product and engineering. With it, both sides have agreed on a number and on what happens when it runs out.
>
> - Budget left: ship features, run experiments, take reasonable risk.
> - Budget low: slow down, add safeguards.
> - Budget gone: reliability work takes priority.
>
> It also works in the other direction. If you never spend any budget, you may be over-investing in reliability or the SLO is too loose compared with what you actually deliver, and you could move faster.
>
> The gotcha: a budget that is tracked but triggers nothing is just a report. The policy is what changes behaviour.
>
> **Follow-up:** *Request-based or time-based?* — Request-based counts bad requests and weights by traffic. Time-based counts bad minutes, which treats a quiet night the same as peak hour.

> [!question]- 5. What is the difference between DevOps, SRE and Platform Engineering?
> DevOps is a cultural movement, SRE is a concrete implementation of many of its ideas with a reliability focus, and Platform Engineering builds internal tooling as a product for developers.
>
> | | DevOps | SRE | Platform Engineering |
> |---|---|---|---|
> | Core idea | Break down the Dev/Ops wall | Operations as a software problem | Self-service internal platform |
> | Origin | Industry grassroots movement | Google | Scaling DevOps across many teams |
> | Deliverable | Practices and culture | Reliability | Platforms and golden paths |
> | Typical measures | Delivery metrics such as deploy frequency and lead time | SLOs, error budgets, toil | Adoption, time to first deploy, developer satisfaction |
>
> They are complementary. A platform team can give every service default dashboards and safe rollouts, while SRE practices decide how reliable each service needs to be.
>
> In the real world titles are inconsistent. One company's "SRE" is a sysadmin, another's "DevOps Engineer" does textbook SRE. In an interview I ask what the team actually does: who carries the pager, whether there are SLOs, and how much time goes into engineering.
>
> **Follow-up:** *What is the typical platform team failure?* — Building a platform nobody asked for and then mandating it, instead of treating developers as customers.

> [!question]- 6. What is capacity planning, and isn't autoscaling enough?
> Capacity planning makes sure you have enough resources for expected future load, with a safety margin, before you run out. Autoscaling reacts to load as it arrives, so it does not replace planning.
>
> Autoscaling has limits:
>
> - New instances take time to start and warm up, so sharp spikes can outrun it.
> - It hits ceilings: cloud quotas, max replica counts, IP address space, instance availability.
> - It usually scales the stateless tier. Databases, connection limits and third-party rate limits do not follow automatically, and scaling the front end can overwhelm them.
>
> The opposite approach, permanent over-provisioning, is safe but wasteful.
>
> Good planning combines historical data, growth trend, seasonality and planned events, then validates the per-unit capacity with load tests. "We survived last year's peak" means nothing if traffic has grown 40% since.
>
> **Follow-up:** *What do you still need to plan with autoscaling on?* — Maximum limits, quotas, scale-up lead time, headroom to cover that lead time, and every component that does not autoscale.

> [!question]- 7. Why is change management central to reliability?
> Because most production incidents correlate with a recent change: a deploy, a config push, a feature flag or an infrastructure modification. A stable system has mostly been tested by reality; a change introduces behaviour that has not.
>
> The answer is not to stop changing. It is to make change safe:
>
> - Small, frequent changes, which are easier to review and to blame correctly.
> - Progressive rollout (canary, then wider waves) with automated health checks.
> - Fast, tested rollback or feature flag off.
> - Change correlation: deploy and config markers on dashboards so "what changed?" takes seconds.
>
> Pre-deploy review helps but does not scale and never catches everything. Limiting blast radius and recovering quickly are the structural protections.
>
> The gotcha is that config and flag changes often skip the safety rails that code goes through, although they can break just as much.
>
> **Follow-up:** *Roll back or roll forward?* — Default to rollback because it returns to a known state. Roll forward when rollback is unsafe, for example after an incompatible data migration.

> [!question]- 8. Why do blameless postmortems matter to SRE specifically?
> Because the other SRE practices depend on honest data. Toil numbers, error budget accounting and capacity planning all assume people report what really happened.
>
> If people fear blame, they minimise, omit or reframe. You then get a wrong timeline, a shallow cause such as "human error", and action items that do not prevent recurrence.
>
> Blameless does not mean no accountability. It means assuming people acted reasonably given what they knew, and asking why the system made the mistake easy:
>
> - Why could one command affect all of production?
> - Why did the alert not fire?
> - Why did the runbook describe the old architecture?
>
> Accountability moves to fixing the system: each action item has an owner, a priority and a due date, and completion is tracked.
>
> The gotcha is a process that is blameless on paper while managers still use postmortems in performance discussions. People notice quickly.
>
> **Follow-up:** *What shows that postmortems work?* — Action items get finished, repeat incidents drop, and people volunteer near misses.

## Core

> [!question]- 9. How would you measure toil on a team?
> Use two sources: periodic self-reporting and analysis of tagged tickets and pages. Each covers the other's blind spots.
>
> **Surveys or time tracking** are cheap and capture work that never gets a ticket. They are biased, though.
>
> **Ticket tagging** uses recorded volume and time to resolve. A simple taxonomy:
>
> - `toil`: manual, repetitive, automatable.
> - `incident`: novel response needing judgment.
> - `project`: planned work with lasting value.
> - `investigation`: ambiguous, so audit it.
>
> Its weakness is that accuracy depends on consistent tagging, and ticket time-to-resolve is elapsed time, not effort. Record effort separately or you will count waiting as work.
>
> Also pull objective signals: pages per shift, repeated alert names, manual production actions from audit logs.
>
> Precision matters less than a consistent method that shows the trend and names the top sources. "Toil is 38%" is less useful than "five alert patterns are half of it", because the second one is actionable.
>
> **Follow-up:** *How often?* — Continuous tagging, reviewed monthly or quarterly, with a periodic independent audit of the ambiguous categories.

> [!question]- 10. Why is self-reported toil usually underestimated?
> The error is systematic, not random, so averaging more answers does not remove it.
>
> | Bias | Mechanism |
> |---|---|
> | Recall failure | Toil comes in small fragments, such as a 10-minute config push or a 15-minute log search, which are forgotten by Friday. A 3-hour coding block is remembered |
> | Social desirability | Project work sounds more skilled, so people round ambiguous time toward it, often without noticing |
> | Classification | People label repeated diagnosis as "investigation" because it feels like thinking work |
>
> Mitigations:
>
> - Capture at the moment of work: tickets, chat commands that open a record, on-call logs.
> - Sample instead of tracking everything, for example one tracked week per month.
> - Make it clear the number measures the system, not the person. If toil is read as poor performance, it will be hidden.
> - Compare survey results with ticket and paging data.
>
> A mismatch between a comfortable number and a team that says it never has time for projects is a signal to audit the measurement rather than dismiss the complaint.
>
> **Follow-up:** *Would you require detailed time tracking?* — No. It costs effort, feels like surveillance and degrades data quality. Lightweight sampling is usually enough.

> [!question]- 11. Which of these is toil: a novel outage investigation, or re-running the same runbook for a known alert for the 40th time?
> The repeated runbook is toil. The novel investigation is not, even though both are reactive and arrive as interrupts.
>
> The novel investigation needs judgment, could not have been automated in advance, and usually leaves lasting value through the postmortem and its action items.
>
> The 40th runbook run is manual, repetitive, clearly automatable because the steps are written down, and leaves the system unchanged. Nobody built the automation, so the cost keeps recurring.
>
> The practical test I apply to any "investigation" ticket: have we diagnosed this pattern before, and is there a known procedure? If yes, it is toil regardless of the label.
>
> The fix ladder for a repeated alert:
>
> 1. Fix the root cause so it stops firing.
> 2. If that is not possible yet, automate the diagnosis and remediation.
> 3. If the alert needs no action, delete or downgrade it.
>
> Automation that silently restarts things forever can hide a worsening defect, so record each automated action and review the rate.
>
> **Follow-up:** *Is writing the runbook toil?* — No. It has enduring value and is the first step toward automation.

> [!question]- 12. What makes an error budget policy actually work?
> It defines specific actions at specific thresholds, and it is agreed by engineering and product before anyone needs it.
>
> If the first discussion happens while a release is blocked, the policy gets negotiated down. Agreed in calm conditions, it removes the in-the-moment argument.
>
> A usable policy states:
>
> - The SLOs and the measurement window.
> - Tiers and what changes at each.
> - Who decides and who can grant exceptions.
> - What is exempt during a freeze.
> - The exit condition.
> - An escalation path for disagreement.
> - A review date.
>
> It needs an executive or senior owner who will back it when a commercial deadline collides with it. Without that, the first exception becomes the precedent.
>
> Track exceptions. If most breaches end in an exception, either the SLO is wrong or the organisation does not actually accept the policy, and both are worth saying openly.
>
> **Follow-up:** *What if the budget was burned by a dependency you do not control?* — Decide this in advance. Users still experienced the failure, so it usually counts, but the response targets resilience to that dependency rather than freezing unrelated work.

> [!question]- 13. Describe a graduated error budget policy.
> Instead of "everything is fine until zero, then freeze", use tiers with proportional responses. Thresholds are examples and should fit the service.
>
> | Budget remaining | Response |
> |---|---|
> | Over 50% | Normal operations, no extra process |
> | 20–50% | Canary required for releases, extra sign-off for high-blast-radius changes, queue reliability items |
> | 5–20% | Defer non-essential features, reliability work from recent postmortems is the focus, lead watches burn daily |
> | Under 5% or exhausted | Stop non-emergency changes, move capacity to reliability, lift only at a defined re-entry level |
>
> Why graduated: it gives early warning and a chance to correct before the hard stop, and the reaction matches the risk.
>
> Note that this tiering is about planning and release decisions over days or weeks. It is separate from burn-rate alerting, which pages people about fast consumption within minutes or hours. You need both: a policy tier will not wake anyone during a sharp outage.
>
> **Follow-up:** *Should canaries only start at tier two?* — No. Ideally progressive rollout is always on, and tighter tiers make the gates stricter or the waves slower.

> [!question]- 14. Why use hysteresis in an error budget policy?
> To stop the policy from flapping. If the freeze starts and ends at the same threshold, say 20%, a budget hovering near it moves the team in and out of freeze repeatedly.
>
> Each transition has a cost: announcements, replanning, ramping work back up. And none of the short unfrozen periods means the problem is solved.
>
> The fix is separate entry and exit thresholds:
>
> ```text
> enter reliability mode: budget remaining < 20%
> leave reliability mode: budget remaining > 40%
> ```
>
> It works like a thermostat that turns on at one temperature and off at a higher one.
>
> Trade-off: a wider gap gives a stronger "we have really stabilised" signal but keeps features blocked longer. With a long rolling window, recovery can take weeks even after the root cause is fixed, because the bad events are still inside the window. Some policies therefore allow exit when both conditions hold: the root-cause fix is verified and the current burn rate has stayed below 1x for an agreed period, with a named approver.
>
> **Follow-up:** *Alternative to a second threshold?* — A minimum dwell time, or requiring the budget to stay above the line for several consecutive days.

> [!question]- 15. Rolling window or calendar period for the error budget?
> I usually prefer a rolling window, such as 30 days, for operational decisions.
>
> | | Calendar period | Rolling window |
> |---|---|---|
> | Reset | All at once on a date | Each bad event leaves the window after 30 days |
> | Incident late in the period | Forgiven within days | Stays for a full window |
> | Behaviour | "Budget is gone anyway, a new one comes Monday" | No free period |
> | Ease of reporting | Matches contracts and business reporting | Slightly harder to explain |
>
> One subtlety: a rolling window does not fade an incident gradually. A single big outage counts in full until it is 30 days old, then drops out. Recovery can therefore be a sudden jump, which is one reason to pair it with a burn-rate or root-cause exit condition.
>
> Calendar windows are not wrong. SLAs are often monthly, so some teams report by calendar month and steer by a rolling window.
>
> Window length is also a choice: short windows react and forgive quickly, long ones reflect user memory better but react slowly. Using a multiple of 7 days, such as 28, keeps the same number of weekends in each window.
>
> **Follow-up:** *How much downtime does 99.9% allow over 28 days?* — About 40 minutes, against 43 over 30 days.

> [!question]- 16. A service has availability and latency SLOs. How do their budgets interact in the policy?
> Decide it in advance. There are two common approaches.
>
> **Most restrictive wins:** the worst budget determines the tier. It is simple and conservative, but one narrow latency SLO can freeze everything.
>
> **Composite score:** weight SLOs by business impact and apply tiers to the result. It is more nuanced, but weights are contentious, and a healthy SLO can mask a badly broken one.
>
> I normally start with most restrictive wins and keep the number of SLOs small, only those that reflect user pain. I can scope the response: an exhausted latency budget puts latency work first and restricts changes on that path, without necessarily blocking an unrelated security or correctness fix.
>
> The awkward case to settle beforehand is two budgets exhausted by two different causes. Who decides which gets capacity first? Usually the SLO with the larger user or contractual impact, with a named decision maker.
>
> Some SLOs, such as data correctness, deserve their own stricter rule, because wrong data is often harder to repair than downtime.
>
> **Follow-up:** *How many SLOs per service?* — Often two to four. If nobody would act on a breach, it should be a metric, not an SLO.

> [!question]- 17. What changes are allowed during an error budget freeze?
> A freeze needs a narrow, explicit exemption path. Typical allowed changes are security fixes for active or serious vulnerabilities, fixes for the cause burning the budget, rollbacks, and changes required by legal obligations.
>
> A sensible set of conditions:
>
> 1. The change meets one of the allowed reasons.
> 2. It gets expedited review, not zero review.
> 3. A named role signs off and it is recorded.
> 4. It rolls out by the safest path, with canary and a rollback plan.
>
> With no exemption path, people work around the process: an engineer who is sure the fix is obvious pushes it by hand, skipping canary at the riskiest moment. So a tight exemption path is a safety feature.
>
> The opposite failure is self-approval that everyone uses. Review exemptions after the freeze: how many there were, whether they fit the criteria, and whether any caused more trouble.
>
> Also be clear on what a freeze covers. Config, flags, infrastructure and database changes carry risk too, while certificate renewals or capacity additions may be necessary to stay up.
>
> **Follow-up:** *Does a freeze include rollbacks?* — No. Rolling back to a known good state should always be available.

> [!question]- 18. What is your view on change freezes around big events?
> A freeze is a blunt tool. It lowers the rate of change-induced incidents during the window but does not make change any safer.
>
> Side effects:
>
> - Changes pile up and then ship in a large batch afterwards, which is riskier and harder to debug.
> - There is a rush to merge just before the freeze starts.
> - The deploy path goes unused, so it may fail when an emergency needs it.
> - Some things do not freeze: certificates expire, disks fill, traffic grows.
>
> I would invest in canary analysis, automated rollback and feature flags, and keep freezes for exceptional windows where the cost of an incident is unusually high, such as a major sales peak.
>
> If we do freeze, I make it safe: keep it short, announce early, allow emergency changes through a defined path, pre-scale and test capacity beforehand, set a cut-off before the window so last-minute merges have soak time, and release the backlog afterwards in small staged steps instead of one batch.
>
> **Follow-up:** *Freeze versus error budget freeze?* — A calendar freeze is preventive and date-based. A budget freeze is triggered by measured unreliability and ends when the condition clears.

> [!question]- 19. What is a Production Readiness Review and what does it check?
> A PRR is a structured review before a service takes significant production traffic, or before SRE accepts operational ownership. It checks that the service is operable, not just functional.
>
> | Area | Question |
> |---|---|
> | SLOs | Are targets defined and measurable? |
> | Monitoring | RED for services, USE for resources, dashboards in place? |
> | Alerting | Symptom-based, tested, routed to the right rotation? |
> | Capacity | Load-tested to a stated multiple of expected peak? |
> | Resilience | Timeouts, bounded retries, circuit breakers, failure testing? |
> | Runbooks | Known failure modes documented? |
> | Rollback | Fast and actually exercised? |
> | Dependencies | Is our SLO achievable given theirs? |
>
> I would also cover security, backups with a tested restore, and on-call ownership.
>
> The dependency point is often missed: with hard serial dependencies, availabilities multiply. Three dependencies at 99.9% give about 99.7% before your own failures, so promising 99.9% on top of them requires fallbacks, redundancy or a different target.
>
> Keep it proportional to risk, and start early in design, because a checklist the day before launch only produces exceptions.
>
> **Follow-up:** *Is it a one-time gate?* — No. Re-review periodically and after major changes.

> [!question]- 20. How do you keep on-call sustainable?
> Treat a high page volume as a defect in the system or the process, not as the normal price of running production.
>
> - Every page should be urgent, actionable and need a human. Otherwise make it a ticket or delete it.
> - Alert on user-facing symptoms and budget burn rather than every resource threshold.
> - Set a load limit. Google's guidance is at most about two incidents per 12-hour shift, so each one can be followed up properly.
> - Size the rotation so people are not on call too often, often six to eight people per site, fewer if follow-the-sun.
> - Give recovery time after a bad night and compensate on-call fairly.
> - Review pages weekly, find the top repeat offenders and give the fixes real capacity.
>
> The structural lever is that SRE can decline, or hand back, operational ownership of a service that does not meet readiness criteria. That returns the pain to the team able to fix it.
>
> Watch for quiet damage: people silencing alerts, acknowledging without looking, or leaving the rotation. By then response quality has already dropped.
>
> **Follow-up:** *Is zero pages ideal?* — Not necessarily. Very quiet rotations lose practice, so run drills and game days.

> [!question]- 21. Compare the embedded, centralized and consulting SRE engagement models.
> They differ in how SREs work with product teams.
>
> | | Embedded | Central/platform | Consulting |
> |---|---|---|---|
> | How | SREs sit in one product team | One team builds shared capabilities for many | SREs join a team for weeks or months, then leave |
> | Context | Very high | Mostly platform-level | High during engagement, fades later |
> | Scaling | Needs headcount per team | Leverage through tooling, but support demand grows | One small group serves teams in turn |
> | Main risk | Absorbed into feature work | Becomes a bottleneck | Practices decay after exit |
>
> None is best in general. Embedded suits a few critical services. A platform team suits many teams with common needs, if it is self-service. Consulting suits spreading maturity without owning services forever.
>
> Large organisations usually mix them: a platform team for shared infrastructure, a few embedded SREs for the most critical services, and temporary engagements elsewhere.
>
> Whatever the model, write down who owns the pager, who sets SLOs, how work is requested and when an engagement ends. Ambiguity there hurts more than the choice of model.
>
> **Follow-up:** *Where should embedded SREs report?* — Often into an SRE management line, which protects their priorities and gives them peers.

> [!question]- 22. An SLI says "p99 latency of successful requests". What is wrong with it?
> It drops failed requests, which are often the worst user experiences. A request that hangs for 30 seconds on a dead dependency and then errors is not in the number at all.
>
> Example: 1000 requests, 950 succeed with p99 180 ms, 50 fail after 30 s. The dashboard says 180 ms while 5% of users waited half a minute for an error. Including them, p99 is 30 s.
>
> Failures can also be very fast, such as an instant 503, which would make latency look better if mixed in naively.
>
> Two sound options:
>
> 1. One latency SLI over all valid requests where a failure counts as bad (not fast enough).
> 2. Separate availability and latency SLIs, where availability counts errors and timeouts, so failures are charged to a budget somewhere.
>
> The second is common and legitimate: success-only latency is fine as long as the availability SLI really catches every failure. The bug is when a failure falls through both.
>
> I like the "good events / valid events" form, for example "share of valid requests that succeed in under 300 ms".
>
> **Follow-up:** *Do 4xx responses count?* — Usually client errors are excluded from "bad", but watch 429s and 4xx spikes caused by your own bugs.

> [!question]- 23. Server-side or client-side measurement for an SLI?
> Server-side is easy and clean, but it only sees part of what the user waits for.
>
> ```text
> user time = client queueing + network out + server processing
>           + network back + client processing/rendering
> ```
>
> Server timing covers the middle. It misses slow mobile networks, DNS and TLS setup, connection pool waits, retry backoff, and requests that never arrived, which matters most during an outage.
>
> Client-side data (RUM) reflects reality but is noisy: it includes users on bad Wi-Fi, ad blockers drop beacons, and a regression may not be yours.
>
> Practical choices, from closest to the server to closest to the user: application metrics, load balancer logs, synthetic probes, RUM. I usually set the paging SLI at the load balancer, because it is reliable and catches app crashes, and validate it regularly against RUM. Synthetics cover low-traffic paths but only test what you script.
>
> A team that has never compared server numbers with client numbers has no evidence its SLO reflects user experience.
>
> **Follow-up:** *Why would server metrics look healthy during an outage?* — If traffic never reaches the servers, there are no errors to count, so also alert on traffic drops.

> [!question]- 24. Why can't you average percentiles?
> A percentile depends on the whole distribution and is not additive. The average of two p99s is not the p99 of the combined requests.
>
> ```text
> instance A: 1000 requests, p99 = 100 ms
> instance B: 1000 requests, p99 = 500 ms
> average = 300 ms  <- has no statistical meaning
> ```
>
> The true combined p99 depends on the shape of both distributions. It also gets worse with unequal traffic, because averaging gives a nearly idle instance the same weight as a busy one.
>
> The correct way is to aggregate the raw data or histogram buckets first, then compute the percentile once:
>
> ```promql
> histogram_quantile(
>   0.99,
>   sum by (le) (rate(http_request_duration_seconds_bucket[5m]))
> )
> ```
>
> The result is interpolated within a bucket, so accuracy depends on bucket boundaries; put one at the SLO threshold. For an SLO it is often simpler to skip percentiles and compute the fraction of requests under the threshold, which aggregates exactly.
>
> Pre-computed summary quantiles have the same problem: you cannot merge them.
>
> **Follow-up:** *Can you average over time windows?* — Not percentiles. Sum the counts over the windows and recompute.

> [!question]- 25. How would you report reliability to executives?
> Translate SRE terms into business consequences and show a few trends, not the operational dashboard.
>
> | SRE phrasing | Business phrasing |
> |---|---|
> | 99.9% SLO | Checkout may be unavailable about 43 minutes a month |
> | 60% of budget consumed | We have limited room for risky releases this month |
> | Toil down from 45% to 30% | About 1.5 engineers of capacity returned to the roadmap, on a team of 10 |
>
> A minimal dashboard:
>
> 1. SLO attainment trend over 6–12 months for critical user journeys.
> 2. Error budget status per business-critical service, with the policy state.
> 3. Capacity split: features, toil, reliability investment.
> 4. Notable incidents in plain language with business impact and postmortem links.
>
> Leave out per-endpoint latency, infrastructure graphs and burn-rate tiers. They need context to read and do not inform an executive decision.
>
> The executive's question is "are we trending the right way, and do you need a decision from me?" Answer that first, and state the ask explicitly.
>
> **Follow-up:** *Why is "99.9%" alone weak?* — It always sounds good. Minutes, failed orders or money can be weighed against other priorities.

> [!question]- 26. How do you justify reliability work against feature work?
> Put it in the same currency as features: a concrete, dated, sourced consequence. "We should improve connection pool resilience" loses to "this feature unlocks a new customer segment".
>
> 1. Show the current trend: budget burn, incident frequency, utilisation approaching a limit.
> 2. Project it to a date: when the budget or the capacity runs out.
> 3. Translate that into impact: SLA credits, revenue per hour, engineer-hours lost, churn if you have measured it.
> 4. Compare the cost of the fix with the cost of inaction.
> 5. Propose a scope, an owner and how you will show it worked.
>
> Do not invent numbers. One figure that falls apart under questioning damages every later proposal. Give ranges and state assumptions.
>
> Do this the first time you see the trend rather than waiting until it is obvious.
>
> For rare catastrophic risks with no usable probability, do not fake precision. Describe the scenario and impact and ask leadership to explicitly fix it or accept the risk, with an owner and a review date.
>
> **Follow-up:** *What if the answer is still no?* — Record the accepted risk, agree the trigger that reopens it, and rely on the error budget policy.

## Deep

> [!question]- 27. What is a toil budget and how would you enforce it?
> It applies the error budget idea to toil: a ceiling with a pre-agreed response when you cross it, not just a metric.
>
> | Toil share | Response |
> |---|---|
> | Under 40% | Normal |
> | 40–50% | Flag in planning, automation items go ahead of an equal amount of feature work |
> | Over 50% | Reserve a fixed share, for example 25%, for toil reduction until under 50% for two periods |
>
> Without a response, toil drifts up slowly and gets noticed only as burnout or missed deadlines, when fixing it is much more expensive.
>
> Design points:
>
> - Agree it with whoever owns the roadmap, otherwise the reserved capacity disappears.
> - Target the biggest sources, not the easiest.
> - Verify that automation actually removed the hours.
> - Never punish the number, or people will reclassify work to stay under it. That is Goodhart's law.
> - Have escalation options: redirect tickets to the development team, or hand back ownership.
>
> **Follow-up:** *How is it different from an error budget?* — The error budget protects users. The toil budget protects the team's capacity to improve.

> [!question]- 28. A survey says toil is 20%, but the team feels overloaded. What could be hiding it?
> Usually a catch-all category. In a typical case a ticket audit shows 20% of hours tagged `toil` and 31% tagged `investigation`. An independent reviewer finds that 60% of the investigation tickets are the same five known alerts with existing runbooks.
>
> That is 0.6 × 31 ≈ 18.6 points of hidden toil, so the real figure is at least about 39%. Repeating the same check on on-call tickets may raise it further.
>
> The survey was not dishonest. The taxonomy had a blind spot: repeated diagnosis fit under a label that sounded like engineering.
>
> What I would do:
>
> - Re-tag a sample with someone other than the ticket closer.
> - Split `investigation` into "new" and "known pattern", and require a link to prior tickets or a runbook.
> - Group tickets and pages by alert name to find repeats automatically.
> - Automate or remove the top patterns, then remeasure.
>
> The conclusion changes from "comfortably under target" to "much closer than we thought, with a specific fixable cause".
>
> Audit catch-all categories periodically, because blind spots do not announce themselves.
>
> **Follow-up:** *Why an independent reviewer?* — The original closer tends to repeat their own judgment.

> [!question]- 29. Explain burn rate. At 2.3x, when is a 30-day budget exhausted?
> Burn rate is how fast you consume budget compared with the rate that would use exactly all of it by the end of the window.
>
> ```text
> burn rate = observed error ratio / (1 - SLO)
> time to exhaust a full budget = window / burn rate
> ```
>
> For a 99.9% SLO, 1x means 0.1% errors. 2.3x means 0.23% errors, and a full 30-day budget is gone in 30 / 2.3 ≈ 13 days. Not 13 weeks: that mix-up matters a lot in a planning discussion.
>
> So if a service has averaged 2.3x for eight weeks on a rolling 30-day window, the budget is not going to run out, it has been overspent for a long time, at about 230% consumption. The policy should already have triggered, and the SLO is already being missed: availability is about 99.77%.
>
> For alerting, use multiple windows and burn rates: a high rate over a short window pages (for example 14.4x over 1 hour, confirmed over 5 minutes), and a low rate over days opens a ticket. The long window shows it matters, the short one shows it is still happening.
>
> **Follow-up:** *What does 14.4x mean?* — At that rate, 2% of a 30-day budget is spent in one hour, and all of it in about two days.

> [!question]- 30. How would you compute and expose the remaining error budget?
> Budget remaining is one minus the ratio of observed errors to allowed errors over the window.
>
> ```promql
> 100 * (1 - (
>   sum(increase(http_requests_total{status=~"5.."}[30d]))
>   /
>   sum(increase(http_requests_total[30d]))
> ) / (1 - 0.999))
> ```
>
> 100 means untouched, 0 means exhausted, negative means overspent.
>
> Production caveats:
>
> - A 30-day range query is expensive and needs 30 days of retention. Use recording rules or an SLO tool, and long-term storage.
> - If the error series does not exist yet, the result can be empty rather than 100.
> - Missing scrapes during an outage can hide the worst period, so measure at the load balancer where possible.
> - Status codes miss timeouts the client gave up on and wrong answers returned with 200.
>
> Then make it visible to the people who decide priorities: in planning meetings and regular reports, with the current policy tier next to it. A number only SRE looks at cannot settle a product trade-off.
>
> **Follow-up:** *What about low-traffic services?* — A few failures swing the ratio, so use longer windows, synthetic traffic or a time-based SLI.

> [!question]- 31. How can an SLO look healthy while users are suffering?
> When the SLI measures something easier than what users experience. Several biases can stack in the same direction.
>
> Example: a dashboard shows server-side p99 of successful requests at 210 ms against a 300 ms target. An audit finds:
>
> - 4% of 42 million requests failed or timed out and were excluded.
> - Those users typically waited about 16 s: an 8 s timeout plus one retry.
> - Even successful requests had a client-observed p99 of 540 ms because of mobile networks and client processing.
>
> With 4% of requests around 16 s, the slowest 1% sits inside that failure group, so the real end-to-end p99 is about 16 seconds. The original metric was not false, it answered a different question.
>
> The worse consequence is that the error budget policy never triggered, so nothing was done and leadership believed there was headroom.
>
> How to catch it: compare SLIs against RUM, support tickets and business metrics such as completed orders. When users complain and the SLO is green, treat the SLI as the suspect.
>
> **Follow-up:** *What would you change first?* — Count failures and timeouts in the SLI, then add client-side measurement.

> [!question]- 32. Why are executive dashboards at special risk of vanity metrics?
> Because the audience is the least able to challenge a number and the most likely to fund or cut work based on it.
>
> An SRE looking at a green latency graph may ask: is this server-side? Are failures included? Is it an average of percentiles? An executive will not, and may conclude that reliability investment is unnecessary.
>
> So the bar for a headline number should be higher than for an internal panel:
>
> - Measured close to the user, on critical journeys.
> - Failures and timeouts counted.
> - Aggregated correctly, and weighted by traffic or business value.
> - Not an average across all services, which buries one failing checkout under many healthy internal APIs.
> - Definition documented and periodically audited against incidents and complaints.
>
> A simple test: did the number move during the last serious incident? If users were badly affected and the headline stayed at 99.99%, it is a vanity metric.
>
> Watch also for metrics that reward the wrong behaviour, such as incident counts, which encourage under-reporting.
>
> **Follow-up:** *Is MTTR a good headline?* — Use it carefully. Incident durations are very skewed, so a mean over few incidents is mostly noise.

> [!question]- 33. Walk through the basic capacity calculation.
> Units needed equals forecast peak demand divided by safe capacity per unit, times a margin, rounded up.
>
> ```text
> peak = 50,000 req/s
> per instance = 2,000 req/s (load-tested, within latency limits)
> margin = 1.3
> instances = (50,000 / 2,000) * 1.3 = 32.5 -> 33
> ```
>
> Each input hides work:
>
> - **Peak** is a forecast with growth, seasonality and planned events, at the relevant percentile of traffic, not a daily average.
> - **Per-unit capacity** comes from load tests with realistic request mix, data size and dependencies. It is where latency breaks the target, not where the process crashes, and it changes with releases.
> - **Margin** covers forecast error, spikes and deploys.
>
> Note that a 1.3 multiplier means running at about 77% of tested capacity at peak (1 / 1.3). If the latency-sensitive target is 60–70% utilisation, the multiplier should be about 1.4–1.7. Be explicit about which "capacity" the percentage refers to.
>
> Then add failure redundancy separately, and check the other bottlenecks: database, dependency quotas, network.
>
> **Follow-up:** *How do you keep the per-unit number current?* — Repeat load tests regularly or in the release pipeline and compare.

> [!question]- 34. How do you forecast peak demand?
> Start with history, decompose it, then add what history cannot know.
>
> ```text
> observed = trend + seasonality + noise
> ```
>
> Forecast the trend to the target date and add the seasonal effect for that time: daily, weekly and annual cycles. A straight line fitted to raw data predicts an average day for a date that is actually a holiday peak.
>
> Then add known events, such as launches, campaigns and large customer onboarding. No model can predict them from past data, so the process needs a regular input channel from product, marketing and sales.
>
> Practical points:
>
> - Use peak values at fine resolution. Hourly averages hide one-minute bursts.
> - Organic history may hide suppressed demand if you were throttling or failing.
> - Give a range (expected and high case), not one number.
> - Compare forecast with actuals and adjust.
> - Plan with lead time: quota increases, hardware or database resharding can take weeks or months.
>
> **Follow-up:** *What if the service is brand new?* — Estimate from product assumptions, load-test well above them, and launch gradually with flags or waitlists.

> [!question]- 35. How do you find the real bottleneck in a capacity plan?
> Load-test while recording several resources and see which one saturates when latency breaks.
>
> | req/s | CPU | Memory | DB connections | p99 |
> |---|---|---|---|---|
> | 1,000 | 25% | 30% | 50 | 45 ms |
> | 2,000 | 48% | 55% | 95 | 52 ms |
> | 3,000 | 72% | 78% | 145 | 68 ms |
> | 4,000 | 95% | 88% | 200 (limit) | 340 ms |
> | 5,000 | 98% | 90% | 200 (exhausted) | 2400 ms |
>
> The pool hits its limit where latency jumps. A plan based only on CPU would miss it, though here CPU at 95% is also saturated, so raising the pool alone would simply expose the CPU limit next. Always ask what the second constraint is.
>
> To confirm causality, change one thing and rerun: a bigger pool, or more CPU.
>
> Candidates to watch: CPU throttling, memory, connection and thread pools, file descriptors, disk IOPS, network, database locks, third-party rate limits.
>
> Also note that adding instances multiplies database connections, so scaling the app tier can move the failure into the database. A connection pooler or a global limit helps.
>
> **Follow-up:** *Where should load tests run?* — Somewhere production-like in data size and topology; small test databases hide the problem.

> [!question]- 36. Explain Little's Law and how you use it for sizing.
> Little's Law says the average number of items in a system equals the arrival rate times the average time each spends there.
>
> ```text
> L = λ × W
> 2,000 req/s × 0.05 s = 100 requests in flight
> ```
>
> It holds for any stable system over the long run, without assumptions about the traffic distribution.
>
> For sizing: if a request holds a worker for its whole 50 ms, you need about 100 busy workers on average. With 20 workers, the maximum throughput is 20 / 0.05 = 400 req/s, so a queue grows without bound.
>
> For a connection pool, use the time the connection is held, not total request time. If only 10 ms of the 50 is spent holding it, average usage is 20 connections.
>
> Limits:
>
> - It gives averages, so add headroom for bursts.
> - `W` rises under contention, so validate with load tests.
> - A dependency slowdown from 50 ms to 500 ms raises concurrency tenfold at the same traffic, which is how pools suddenly exhaust. Timeouts and concurrency limits protect you.
>
> **Follow-up:** *Is bigger always better for a pool?* — No. Too many database connections increase contention and can reduce throughput.

> [!question]- 37. Why does latency rise sharply as utilisation approaches 100%?
> Because requests arrive unevenly. The closer a resource is to fully busy, the less idle time it has to drain bursts, so queues build and waiting grows non-linearly.
>
> In the simple M/M/1 model:
>
> ```text
> queue wait = ρ / (μ × (1 - ρ))     ρ = λ / μ
> ```
>
> Relative to the wait at 50% utilisation:
>
> | Utilisation | Queue wait |
> |---|---|
> | 50% | 1x |
> | 70% | about 2.3x |
> | 90% | 9x |
> | 95% | 19x |
> | 99% | 99x |
>
> Real systems do not match M/M/1 exactly. With many parallel servers the knee comes later, and with more variable service times it gets worse, but the shape holds.
>
> That is why latency-sensitive services often target around 60–70% at peak, while batch jobs can run much hotter. The headroom is not waste; it absorbs bursts and failures.
>
> Averaged utilisation also misleads: 60% over five minutes can contain seconds at 100%.
>
> **Follow-up:** *What do you do past the knee?* — Shed load, bound queues and apply backpressure. Unbounded queues just turn overload into timeouts.

> [!question]- 38. What is N+1 and N+2, and how do you size for losing an availability zone?
> N is what you need to serve peak with margin. N+1 survives the loss of one unit, N+2 the loss of two, for example one in maintenance while another fails.
>
> The "unit" must match the failure domain. One spare instance does not help if a whole zone goes.
>
> ```text
> required (with margin) = 33 instances
> 3 zones, must survive 1 zone lost -> 2 zones carry 33
> per zone = ceil(33 / 2) = 17
> total = 17 × 3 = 51   (vs 33)
> ```
>
> This redundancy is separate from the traffic margin. Do not assume the 30% margin covers a zone loss, which removes a third of the fleet.
>
> Also check:
>
> - Capacity must already be running. In a zone outage everyone asks for instances at once, and autoscaling may not get them.
> - Databases, caches and load balancers need the same analysis.
> - Traffic and replicas must really be balanced across zones.
> - More zones reduce the overhead: with four zones it is 11 per zone, 44 total.
>
> **Follow-up:** *When would you accept less?* — For non-critical services, or if degraded mode is acceptable and agreed explicitly.

> [!question]- 39. How do you stop embedded SREs from turning into feature developers?
> Protect their time structurally, because goodwill alone erodes one reasonable exception at a time.
>
> The embedded SRE sits in a team measured on delivery and is a capable engineer in the planning meeting. "Just help with this one feature this sprint" repeats until the reliability work is gone.
>
> Safeguards:
>
> - An explicit floor on reliability engineering time, agreed with the product team.
> - A reporting line or sponsor outside the team's delivery chain.
> - A written charter: what the SRE owns and does not own.
> - Visible SRE artefacts reviewed regularly: SLOs, budget, toil, readiness gaps.
> - A community of SREs across teams for calibration and support.
> - Periodic review of the engagement, including ending or rotating it.
>
> I would not ban feature work. Writing some product code builds context and trust. The signal to act on is that SLOs are no longer reviewed, toil is not measured and capacity planning stopped.
>
> The opposite failure also exists: the SRE becomes the team's ops person and takes all the toil, so developers never feel it.
>
> **Follow-up:** *Who should be on call?* — Ideally SREs and developers share it, so feedback reaches the code.

> [!question]- 40. How do you make sure a consulting engagement has a lasting effect?
> Define exit criteria at the start, have the product team do the work, and check again later.
>
> A typical shape:
>
> 1. Assess against a readiness baseline and agree a few goals.
> 2. Over about six weeks, pair on SLIs and SLOs, alerts, runbooks, resilience gaps and a budget policy.
> 3. Hand over: the team's engineers own all of it, with a short support tail.
> 4. Re-review after three to six months.
>
> The main failure is checkbox adoption. Practices are implemented while consultants apply social pressure, then atrophy.
>
> To prevent it:
>
> - Pair instead of doing it for them.
> - Get a named owner in the team and product leadership buy-in.
> - Put practices into existing rituals, such as planning and weekly reviews, not new ceremonies.
> - Automate where possible, such as SLO templates and pipeline checks.
>
> Measure outcomes, not artefacts: fewer noisy pages, faster recovery, and whether the policy was actually applied. A dashboard nobody opens is not success.
>
> **Follow-up:** *When would you decline an engagement?* — When the team has no capacity or no sponsor, since the work will not stick.

> [!question]- 41. Which quantities can express the cost of not fixing a reliability problem, and what if none fit?
> Use whichever is actually grounded in data for that service.
>
> | Measure | Source needed |
> |---|---|
> | SLA service credits | Contract terms, projected availability |
> | Lost revenue per minute | Traffic-to-revenue data, allowing for delayed purchases |
> | Engineering cost | Past incident and toil hours × loaded rate |
> | Churn | A measured link between incidents and churn |
> | Capacity date | Utilisation trend against a known limit |
>
> Check the arithmetic against the SLA wording. Credits depend on the actual availability in each billing period and often require the customer to claim them, so do not assume the maximum tier. And an internal SLO miss is not necessarily an SLA breach; the SLA is normally looser.
>
> Contract interpretation should be confirmed with legal or commercial teams.
>
> For a rare catastrophic risk, such as a never-tested region loss, a made-up expected value is worse than none. Present the scenario, impact, mitigation cost and options, and ask a named leader to fund it or accept the risk in writing, with a review date.
>
> **Follow-up:** *How can you still reduce the uncertainty?* — Run a game day or restore test; it turns a guess into evidence.

## Scenario

> [!question]- 42. Your team spends most of its week on tickets and pages and has not shipped any automation in two quarters. What do you do?
> **1. Measure.** Tag two to four weeks of tickets and pages with effort and pattern name. Audit any vague category.
>
> **2. Read the result.**
>
> - A few patterns dominate: automate or fix those.
> - Mostly developer requests: build self-service or return them to the owners.
> - Mostly noisy alerts: delete, retune or downgrade them.
> - Mostly real incidents: it is a reliability problem, so use the error budget policy.
>
> **3. Create capacity.** The team cannot automate with zero free time. Get leadership to protect something specific, such as one or two engineers on a rotating basis, while one person absorbs interrupts. Temporarily pause or hand back low-value work.
>
> **4. Attack by return.** Frequency × time × risk against build cost. Start with something finishable in a couple of weeks so freed time funds the next item.
>
> **5. Verify.** Compare hours and page counts before and after.
>
> **6. Prevent.** Set a toil budget with a trigger, require readiness criteria for new services, and review the top repeats regularly.
>
> Hiring alone does not fix it: toil grows with the system, and new people spend their first months consuming time.
>
> **Follow-up:** *What if leadership refuses capacity?* — Show the trend and consequences with a date, and ask them to choose what to drop or accept the risk explicitly.

> [!question]- 43. The error budget is exhausted and a product VP demands that a major launch ships on Friday. How do you handle it?
> **1. Check the facts.** Is the SLI correct? What consumed the budget? Is the cause fixed, and what is the current burn rate?
>
> **2. Apply the written policy.** It should say what is frozen, who can grant an exception and how to escalate. I do not rewrite it in the meeting, and I do not act as the sole gatekeeper.
>
> **3. Frame the risk.** For example: we are over budget, the pool exhaustion cause is still open, the launch is expected to raise load on exactly that path, and these customers have SLAs.
>
> **4. Offer options.**
>
> - Delay until the fix is verified.
> - Ship dark or behind a flag to a small percentage with automatic rollback.
> - Reduce scope to parts that avoid the risky path.
> - Fix the cause first and add capacity, then launch.
>
> **5. Decision.** If the business overrides, the authorised owner signs the risk in writing, with guardrails: canary, abort criteria, extra on-call coverage, and agreed reliability work afterwards.
>
> **6. Follow up.** Review the exception. If overrides become routine, the policy or the SLO needs to be renegotiated openly.
>
> **Follow-up:** *Is an override a failure?* — Not by itself. A recorded, conscious exception is fine; silent repeated exceptions are the failure.

> [!question]- 44. Users report that checkout hangs, but the SLO dashboard is green. How do you investigate?
> **1. Believe the users and scope it.** Which region, client type, time and step? Declare an incident if it affects many.
>
> **2. Question the SLI.**
>
> - Does it include failures and timeouts? Check the raw error and timeout counts.
> - Where is it measured? Compare app metrics with load balancer logs and client RUM.
> - Is it an average of per-instance percentiles, or a mix where one bad endpoint is diluted?
> - Has traffic dropped? Requests may never arrive.
>
> **3. Interpret.**
>
> - LB slow but app fast: queueing before the app, connection limits, or proxy issues.
> - Client slow but LB fast: DNS, CDN, network, third-party scripts or front-end changes.
> - Only some endpoint or tenant: aggregation hides it.
> - Timeouts on a dependency: check its latency and your pool usage.
>
> **4. Mitigate.** Roll back a recent change, fail over, shorten timeouts, or disable the broken dependency feature.
>
> **5. Fix the measurement.** Count all valid requests, define the SLI per critical journey, add RUM or synthetics, recompute the past window, and restate the budget honestly.
>
> **6. Prevent.** Periodically reconcile SLIs with support tickets and business metrics such as completed orders.
>
> **Follow-up:** *What if the honest SLI shows a permanent breach?* — Say so, set a realistic interim target and plan the work to tighten it.

> [!question]- 45. Your central platform team has grown from 6 to 9 while product teams grew from 10 to 40. Queues are three weeks and teams build their own deploy scripts. What do you change?
> This is a topology problem more than a headcount problem. SREs per product team fell from 0.6 to about 0.23, so each team gets roughly 2.7 times less, and the model needs a human for every request.
>
> **Diagnose.** Categorise the queue: onboarding, feature requests, debugging, SLO consulting. Ask teams why they bypass the platform. Check the on-call load of the central team.
>
> **Change.**
>
> - Make common requests self-service: templates, golden paths, APIs, documentation.
> - Narrow the central team's mandate to shared capabilities: delivery pipeline, observability, paging.
> - Move team-specific uplift to a small rotating consulting group.
> - Define ownership: product teams run their services, the platform team runs the platform.
> - Treat the bespoke scripts as demand signals. Absorb the good ideas and migrate people rather than banning first.
>
> **Verify.** Time to onboard, ticket volume per team, platform adoption, team satisfaction, time left for platform engineering.
>
> Hiring proportionally only postpones the same bottleneck. Some hiring may still be needed to fund the transition.
>
> **Follow-up:** *What do you stop doing first?* — Manual work that repeats across many teams, because automating it has the most leverage.

> [!question]- 46. A development team asks SRE to take over on-call for their service next week. It has no SLOs, noisy alerts and an untested rollback. What do you say?
> Not yet, and here is the path to yes. Taking it as is moves the pain away from the people who can fix it.
>
> **1. Run a readiness review** and split the findings.
>
> - Blockers: no tested rollback, no symptom-based alerting, no owner or escalation path, unknown capacity.
> - Fix soon: incomplete runbooks, dashboard gaps, resilience improvements.
>
> **2. Agree a plan** with owners and dates: define SLIs and SLOs, cut noisy alerts, exercise a rollback, load-test, write runbooks for the top failures.
>
> **3. Meanwhile** developers keep the pager. SRE helps as consultants and may shadow on-call.
>
> **4. Transfer gradually:** shadow, then SRE primary with developers secondary, after a period of acceptable page load.
>
> **5. State the return condition:** if the service drifts below the bar, ownership goes back.
>
> If there is a real business deadline, escalate with the risks written down and offer temporary shared on-call with an end date, not a silent acceptance.
>
> **Follow-up:** *Doesn't this make SRE a gatekeeper?* — It can, if criteria are vague or appear late. Publish them in advance and involve SRE during design.

> [!question]- 47. A week of change freeze ends and there is an incident on the first day after. What happened and how do you prevent it?
> Most likely the freeze batched up risk: many changes shipped close together.
>
> **Respond first.** List every change since the lift: code, config, flags, infrastructure, schema. Correlate timing with symptoms. Roll back the likely candidate. With many changes at once, attribution is hard, so it may mean reverting a group.
>
> **Also consider** non-change causes that built up during the freeze: restarts that had not happened and so hid a startup bug, leaks, expiring certificates, stale caches or a broken pipeline.
>
> **Postmortem questions.** How many changes went out? Was there soak time? Did they depend on each other? Did canary run and what did it check?
>
> **Prevention.**
>
> - Release the backlog in a sequenced queue with bake time between changes.
> - Put unfinished work behind flags so deploy is separate from release.
> - Shorten or narrow future freezes to high-risk paths.
> - Keep low-risk, routine deploys running if policy allows.
> - Improve canary and rollback so the freeze is needed less.
>
> The argument for leadership: the freeze moved the risk, it did not remove it.
>
> **Follow-up:** *Which metric would show this?* — Change failure rate and batch size before and after freezes.

> [!question]- 48. Marketing announces a campaign in two weeks that should triple peak traffic. How do you prepare?
> **1. Get the numbers.** Expected and high-case traffic, shape (a push notification spikes in seconds), duration, and which journeys.
>
> **2. Model the path.** Convert to load per component, not only front-end requests: cache hit ratio, database writes, queues, third-party calls.
>
> **3. Load-test** the high case in a production-like setup, with realistic mix and cold caches. Find the first and second bottleneck.
>
> **4. Act on results.**
>
> - Stateless tier: raise minimum replicas and pre-scale.
> - Database: add read replicas, caching, pooling or a bigger instance, early.
> - External limits and quotas: request increases now.
> - Cannot reach the target: rate limits, waiting room, or ask marketing to stagger the send.
>
> **5. Prepare for failure.** Feature flags to disable costly features, load shedding, dashboards, named on-call, rollback and abort criteria.
>
> **6. Limit change** around the event.
>
> **7. Afterwards** scale down and compare forecast with actual.
>
> State clearly what capacity you can guarantee by the date and what risk remains.
>
> **Follow-up:** *Why not rely on autoscaling?* — Spikes can be faster than startup time, and stateful parts will not follow.

> [!question]- 49. During load tests, p99 jumps from tens of milliseconds to seconds at around 4,000 req/s. CPU is high but not pegged. How do you diagnose it?
> A latency cliff means something is queueing. Find which resource.
>
> **1. Reproduce** with stepped load and watch saturation, not only utilisation.
>
> **2. Check in order.**
>
> - Connection pools: active equals maximum and waiters are growing means the pool is binding.
> - Thread or worker pools: rising queue depth.
> - CPU throttling from container limits, which can hurt even when average CPU looks moderate. Also per-core hot spots from a single-threaded section.
> - Memory: garbage collection pauses or swapping.
> - Downstream: database locks, slow queries, rate limits.
> - Network and OS: retransmits, listen queue drops, file descriptors, ephemeral ports.
>
> **3. Use traces** to see where the added time is spent.
>
> **4. Test the hypothesis** by changing one thing. If a larger pool moves the cliff, confirmed. If it moves only slightly, the next constraint is close.
>
> **5. Fix** and record safe capacity per instance, well below the cliff.
>
> **6. Prevent:** alert on pool wait and queue depth, set timeouts and concurrency limits, and rerun the test on releases.
>
> Little's Law is a sanity check: pool size divided by hold time gives the maximum throughput.
>
> **Follow-up:** *Why not just raise all limits?* — You may move the overload into the database, where recovery is harder.

> [!question]- 50. A service passed its readiness review 18 months ago and now has frequent incidents. What do you do?
> The review is a snapshot, and the service has changed since.
>
> **1. Compare then and now:** traffic, data volume, dependencies, architecture, team and on-call people.
>
> **2. Mine the incidents** for repeating causes.
>
> **3. Re-run the review**, verifying instead of reading the old answers.
>
> - Capacity: is current peak near the old tested limit? Load-test again.
> - New dependencies: timeouts, bounded retries, fallbacks?
> - Alerts: still firing on symptoms, routed to the current team?
> - Runbooks: do they match reality?
> - Rollback and restore: exercised recently?
> - SLO: still what users need, and still achievable with today's dependencies?
>
> **4. Prioritise** by user impact and recurrence, using the error budget policy to get capacity.
>
> **5. Prevent drift:** re-review on a schedule by criticality and on triggers such as a new critical dependency, major redesign, traffic doubling or an ownership change. Automate the checkable items as continuous scorecards.
>
> **Follow-up:** *Would SRE hand the service back?* — As a later step, if agreed fixes are not being made and the load is unsustainable.

> [!question]- 51. You join a company with an "SRE team" that is really a ticket queue with a pager. What do you do in the first months?
> Start with observation and small wins, not a transformation announcement.
>
> **First month:** read incidents, shadow on-call, categorise tickets and pages, and ask developers and leadership what hurts.
>
> **Second month:**
>
> - Remove or fix the noisiest alerts.
> - Automate one or two top toil items.
> - Start blameless postmortems with tracked actions.
> - Pick one critical user journey and define an SLI and SLO with its product owner.
>
> **Third month and on:**
>
> - Agree an error budget policy for that service before it is breached.
> - Set a toil budget.
> - Write readiness criteria for new services.
> - Make operational ownership explicit and push self-service for repeat requests.
>
> **Show results** in business terms: fewer pages, hours recovered, faster recovery.
>
> The order matters. Trust and spare capacity come first, because a policy imposed by an overloaded team with no track record will be ignored.
>
> The hardest part is leadership support. Without it, SRE becomes a renamed ops team again. I would ask early what they are willing to trade for reliability.
>
> **Follow-up:** *How do you know it is working?* — Toil and page load trend down, and the budget actually changes a roadmap decision.
