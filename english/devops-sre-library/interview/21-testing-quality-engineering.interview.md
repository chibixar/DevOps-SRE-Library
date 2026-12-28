# Interview: Testing & Quality Engineering

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`testing-quality-engineering.md`](../21-testing-quality-engineering/testing-quality-engineering.md)

---

## Warm-up

> [!question]- 1. What is the testing pyramid, and why is it shaped that way?
> It is a model for how to distribute tests: many unit tests at the bottom, fewer integration tests in the middle, and a small number of end-to-end tests at the top.
>
> The shape follows cost and feedback speed:
>
> | Layer | Speed | Strength | Weakness |
> |---|---|---|---|
> | Unit | Milliseconds | Cheap, precise failure location | Says nothing about real interactions |
> | Integration | Seconds to minutes | Tests real boundaries | Needs dependencies or a sandbox |
> | E2E | Minutes or more | Highest fidelity, user view | Slow, flaky, hard to debug |
>
> The idea is to catch each bug at the cheapest layer that can detect it. If a validation rule is wrong, you want to learn that in seconds in CI, not twenty minutes into an apply against a shared environment.
>
> The pyramid is a heuristic, not a law. Some codebases, especially thin glue between services, get more value from integration tests than unit tests. What matters is that most of your confidence does not come from the slowest and least reliable tier.
>
> **Follow-up:** *What is the opposite shape called?* The "ice cream cone": mostly manual and E2E checks with very few unit tests.

> [!question]- 2. How do the pyramid layers map to infrastructure code?
> Unit tests check the logic of one module or script without real infrastructure, integration tests check that components really work together, and E2E tests check the deployed system from the user's side.
>
> | Layer | Infrastructure example |
> |---|---|
> | Unit | Terraform variable validation, a parsing function in a Python automation script, a policy rule tested with sample input |
> | Integration | A Helm chart renders and passes schema validation with `kubeconform`; a module is applied in a sandbox account and its outputs are asserted |
> | E2E | A synthetic transaction against staging that crosses the real load balancer, service and database |
>
> Below the unit layer there is also static analysis: formatting, `terraform validate`, linting and security scanning. It is very cheap and should run on every change.
>
> The borders are a bit blurry for declarative code. A chart render plus schema check needs no cluster, so some people call it a unit test. The label matters less than the property: how fast it is, what it needs, and which bugs it can catch.
>
> **Follow-up:** *Does `terraform plan` count as a test?* It is the most basic one. It shows the intended diff, but it does not prove the resulting resources behave correctly.

> [!question]- 3. What is contract testing?
> Contract testing checks that two independently deployed services agree on the interface between them, without running both full implementations together.
>
> The most common form is consumer-driven:
>
> - The **consumer** writes tests against a mock provider and records the requests it sends and the responses it relies on. That record is the contract, called a pact in the Pact tool.
> - The contract is published to a shared **broker**.
> - The **provider's** CI fetches the contracts and replays the requests against its real implementation, checking that the responses still satisfy them.
>
> The value is that a provider learns it would break a consumer before it deploys, without a shared integration environment. It also tells the provider which fields are actually used, so unused ones can be changed safely.
>
> It does not test business correctness, performance, authentication setup or network configuration. It tests the shape and agreed semantics of specific interactions.
>
> **Follow-up:** *Is it the same as schema validation?* No. A schema describes everything the provider offers; a consumer contract describes what a particular consumer depends on, verified against running code.

> [!question]- 4. What is the difference between load, stress, soak and spike testing?
> Each answers a different production question.
>
> | Type | Question | Pattern |
> |---|---|---|
> | Load | Do we meet latency and error targets at expected peak? | Sustained expected peak |
> | Stress | Where does it break, and how? | Increase beyond peak until failure |
> | Soak | Is it stable over a long time? | Moderate load for hours or days |
> | Spike | Do we survive a sudden jump? | Near-instant step up from baseline |
>
> The common mistake is to run only load tests and believe the system is "performance tested". That says nothing about the failure mode (stress), about memory leaks or connection pool exhaustion (soak), or about whether autoscaling and caches can react to a sudden burst (spike).
>
> Choose based on risk. A flash-sale system needs spike tests. A long-running JVM service or one that recycles connections needs soak tests. Anything with a capacity plan needs a stress test to know the real headroom.
>
> **Follow-up:** *What do you watch in a stress test besides the breaking point?* Whether degradation is graceful, for example fast 429 or 503 responses, and whether the system recovers on its own once load drops.

> [!question]- 5. What is chaos engineering?
> It is the practice of deliberately injecting failure into a system in a controlled, bounded way, to verify that resilience mechanisms actually work.
>
> Retries, circuit breakers, failover and autoscaling often look correct in code review and configuration, but they run rarely, so nobody knows whether they work until a real incident. Chaos engineering exercises them on purpose.
>
> It is an experiment, not random destruction:
>
> 1. Define the steady state with measurable metrics.
> 2. State a hypothesis, for example "if one pod dies, error rate stays under 1%".
> 3. Inject a realistic failure with a limited blast radius.
> 4. Observe, abort if thresholds are breached.
> 5. Fix what you learned and repeat.
>
> The output is a verified fact or a falsified assumption with a specific fix.
>
> The production gotcha: you need decent observability first. If you cannot see error rate and latency clearly, you cannot judge an experiment, and you are just causing outages.
>
> **Follow-up:** *Should you run chaos on a system you already know is fragile?* No. Fix the known weaknesses first; an experiment there teaches you nothing new.

> [!question]- 6. What is a game day?
> A game day is a scheduled, deliberately run incident simulation where a team responds to an injected or simulated failure as if it were real.
>
> Unlike an automated chaos experiment, it tests people and process as well as technology. You assign real incident roles (incident commander, technical lead, scribe), follow the real runbooks and escalation paths, and debrief afterwards.
>
> A typical structure:
>
> 1. Pick a scenario, such as a dependency failure or zone outage.
> 2. Write success criteria before starting.
> 3. Run it live with a facilitator who knows the injected fault.
> 4. Debrief immediately: what matched, what surprised us, which runbooks or alerts were missing.
> 5. Track action items to completion.
>
> The findings are often mundane but important: a stale runbook command, a dashboard nobody can find, a missing permission, a pager that goes to the wrong rotation.
>
> **Follow-up:** *Do participants need to know in advance?* For early game days, yes. Later you can keep the scenario or timing secret, as long as leadership and stakeholders are informed and there is a way to abort.

> [!question]- 7. What does it mean that feature flags separate deployment from release?
> Deployment puts code on production servers; release makes users exercise it. A feature flag lets you do these at different times.
>
> You can ship code "dark" with the flag off, then enable it for internal users, then 1%, then everyone, and turn it off instantly if something goes wrong. No new build or rollout is needed.
>
> | Use | How the flag helps |
> |---|---|
> | Gradual rollout | Enable for a percentage and ramp |
> | Kill switch | Disable a bad feature without a rollback |
> | A/B test | Different segments get different paths |
> | Test in production | Beta users exercise real infrastructure |
>
> The cost: every live flag means two code paths that must both work, and flags that are never removed become permanent untested complexity.
>
> A flag is also not a fix for everything. It cannot undo a destructive schema migration or data already written by the new path.
>
> **Follow-up:** *What happens if the flag service is down?* The SDK should use a cached value or a safe default, so the flag system never becomes a hard dependency of the request path.

## Core

> [!question]- 8. Why do platform teams often end up with an inverted testing pyramid, and how do you fix it?
> Because unit-testing infrastructure feels unnatural, teams rely on "apply to staging and look at it". That is slow, manual, flaky and hard to reproduce.
>
> The economics are the same as for application code. A mistake caught in seconds in CI is far cheaper than one found halfway through an apply that has left shared state partly changed.
>
> To fix it, add the cheap layers first:
>
> - `fmt`, `validate`, `tflint`, `checkov` on every merge request.
> - Variable `validation` blocks, preconditions and postconditions in modules.
> - `terraform test` with plan-only runs or mocked providers for module logic.
> - `helm lint`, `helm template` piped to `kubeconform`, and policy tests for rendered manifests.
> - Unit tests for automation scripts, with the cloud API faked.
>
> Then keep a few real-provisioning tests for critical or widely reused modules, and a small smoke test after deployment.
>
> A practical rule: each time a bug reaches staging or production, ask which cheaper layer could have caught it and add a check there.
>
> **Follow-up:** *How would you measure improvement?* Time to feedback on a merge request, share of failures caught before apply, and change failure rate.

> [!question]- 9. What do `terraform validate`, `tflint`, `checkov` and Terratest each catch?
> They check different things, and only the last one creates real resources.
>
> | Tool | What it checks | Real infrastructure |
> |---|---|---|
> | `terraform validate` | Syntax, references, types, provider schema | No |
> | `tflint` | Lint rules, unused declarations, provider-specific mistakes such as an invalid instance type | No |
> | `checkov` | Security and policy misconfiguration, such as a public bucket or open ingress | No |
> | Terratest | Actual behaviour after a real apply | Yes, then destroyed |
>
> ```bash
> terraform init -backend=false && terraform validate
> tflint --init && tflint --recursive
> checkov -d . --framework terraform
> go test -v -timeout 30m ./test/...
> ```
>
> `validate` needs `init` so it has provider schemas, but it does not need cloud credentials or state. Provider-specific `tflint` checks require enabling the matching plugin ruleset.
>
> Terratest is a Go library, not a standalone command; you run it with `go test`.
>
> The gotcha with scanners is noise. If hundreds of findings are ignored, the gate is useless. Start by blocking on a small high-severity set and require a written reason for every suppression.
>
> **Follow-up:** *Which would catch a security group that looks right but blocks traffic?* Only a test against real infrastructure.

> [!question]- 10. What does `terraform plan` tell you, and what does it miss?
> It compares configuration with state and refreshed real resources, and shows what Terraform intends to create, change or destroy. It is the essential review artifact, but it is not proof of correctness.
>
> What it misses:
>
> - Whether the result behaves as intended, for example whether traffic really flows.
> - Errors raised only by the cloud API at apply time: quotas, name collisions, missing permissions, invalid combinations.
> - Values "known after apply", which cannot be reviewed.
> - Effects of eventual consistency and ordering.
> - Drift in attributes Terraform does not manage.
>
> Good practice is to save the plan and apply exactly that file:
>
> ```bash
> terraform plan -out=tfplan
> terraform show -json tfplan > plan.json
> terraform apply tfplan
> ```
>
> The JSON lets you run policy checks, for instance failing the pipeline if a database is going to be replaced or destroyed.
>
> The production gotcha: reviewers skim long plans and miss a `-/+` replacement on a stateful resource. Automate detection of destroys, and treat the saved plan as sensitive because it can contain secrets.
>
> **Follow-up:** *How do you protect a critical resource?* `lifecycle { prevent_destroy = true }` plus provider-side deletion protection.

> [!question]- 11. How does a Terratest test work, and what is the role of `defer`?
> It applies a module for real, asserts on the result, and destroys it.
>
> ```go
> func TestVpcModule(t *testing.T) {
>     t.Parallel()
>     opts := &terraform.Options{TerraformDir: "../examples/vpc"}
>     defer terraform.DestroyContext(t, t.Context(), opts) // Terratest v2 API
>     terraform.InitAndApplyContext(t, t.Context(), opts)
>     vpcID := terraform.OutputContext(t, t.Context(), opts, "vpc_id")
>     assert.Regexp(t, "^vpc-", vpcID)
> }
> ```
>
> `defer` is registered before the apply, so cleanup runs even if the apply fails halfway or an assertion fails.
>
> It is not an absolute guarantee. If `go test` hits its timeout (10 minutes by default) it panics and deferred calls do not run. A killed CI runner does the same. So set `-timeout` generously and run a scheduled sweeper that deletes old tagged resources in the sandbox account.
>
> Also randomise resource names, so parallel runs do not collide, and give each run its own state.
>
> Asserting that an ID starts with `vpc-` is weak. A useful test checks behaviour: send an HTTP request to the endpoint, or confirm that a private subnet cannot be reached from outside.
>
> **Follow-up:** *Where should these tests run?* In a dedicated sandbox account with budgets, quotas and no network path to production.

> [!question]- 12. When is real-provisioning IaC testing worth the cost?
> When the module is widely reused, the change is risky, or behaviour cannot be verified statically.
>
> Costs include cloud spend, runs that can take many minutes (databases and clusters especially), flakiness from API throttling and eventual consistency, leftover resources, and the maintenance of test code and a sandbox account.
>
> Good candidates:
>
> - Shared networking, IAM and cluster modules used by many teams.
> - Changes to routing, firewall rules or failover configuration.
> - Upgrades of a major provider or module version.
>
> Poor candidates are thin wrappers around one resource, where you would mostly be testing the cloud provider.
>
> I would layer it: static checks on every commit, plan-level or mocked tests on every merge request, real provisioning only when the relevant module paths change or nightly, and a full upgrade test (apply the old version, then the new) before a release.
>
> That upgrade test is often forgotten. A module can apply cleanly from nothing yet force replacement of resources for existing users.
>
> **Follow-up:** *Can a local cloud emulator replace it?* It helps with fast feedback, but it does not reproduce real IAM, quotas or service behaviour.

> [!question]- 13. Walk me through a consumer-driven contract testing workflow in CI.
> The consumer generates the contract, the broker stores it, the provider verifies it, and a deployment check gates releases.
>
> 1. The consumer's tests run against the Pact mock server and produce a pact file.
> 2. CI publishes it to the broker, tagged with the consumer version (commit SHA) and branch.
> 3. A broker webhook triggers provider verification when a contract changes.
> 4. The provider's CI also verifies on every change, against contracts from consumers' main branches and deployed versions.
> 5. Verification results are published back.
> 6. Before deploying, each side asks whether its version is compatible with what is in that environment:
>
> ```bash
> pact-broker can-i-deploy \
>   --pacticipant order-service \
>   --version "$GIT_SHA" \
>   --to-environment production
> ```
>
> 7. After deploying, record it with `pact-broker record-deployment`.
>
> Without step 6 you only have test results, not a gate.
>
> The provider needs **provider states**, such as "order 42 exists", to set up data before each replayed interaction.
>
> **Follow-up:** *What stops a new unimplemented consumer expectation from breaking the provider's build?* Pact's pending pacts: a new contract is reported but does not fail the provider until it has been verified successfully once.

> [!question]- 14. Why are contract tests needed if you already have unit tests and E2E tests?
> Unit tests cannot prove interoperability, and E2E tests prove it too slowly and too late.
>
> | Type | Proves the services work together | Problem |
> |---|---|---|
> | Unit | No | Each side tests against its own assumptions; mocks drift |
> | Contract | Yes, for recorded interactions | Needs cross-team adoption |
> | E2E | Yes | Slow, flaky, needs a full environment, unclear ownership |
>
> The classic failure: the consumer mocks a field as `userId`, the provider renames it to `user_id`, and both unit suites stay green.
>
> A contract test makes the mock itself verifiable: the same expectations used by the consumer are replayed against the real provider. Each side runs in its own pipeline, gets fast feedback, and the failure names the consumer and interaction.
>
> It does not replace E2E completely. You still want a few journeys to check configuration, authentication, networking and multi-service behaviour. Contract tests let you keep that set small.
>
> **Follow-up:** *When is contract testing not worth it?* When one team owns and deploys both sides together, or for a public API with unknown consumers, where schema compatibility checks fit better.

> [!question]- 15. Why does partial adoption of contract testing give false confidence?
> Because the guarantee comes from verification. If consumers write pacts but the provider never runs them, a pact is only documentation.
>
> Ways this happens:
>
> - The provider team never added the verification job.
> - Verification runs but is non-blocking and is permanently red.
> - Results are not published, so the broker cannot answer compatibility questions.
> - No `can-i-deploy` check before release, so an incompatible version ships anyway.
> - Only some consumers participate, and the breaking change hits one that does not.
>
> This is why it is mainly an organisational change, not a tool choice. One team cannot adopt it alone.
>
> I would start with one consumer and provider pair that has had real breakages, make both pipelines participate, gate the deployment, and expand after it proves its value.
>
> The gotcha: a green consumer build feels like safety, but it only shows the consumer works with its own mock.
>
> **Follow-up:** *What metric shows real adoption?* The share of integrations whose deployed versions have a successful verification in the broker.

> [!question]- 16. How would you design a basic k6 load test with pass/fail criteria?
> Define the traffic shape and the thresholds that decide success, then let the exit code gate the pipeline.
>
> ```javascript
> import http from 'k6/http';
> import { check, sleep } from 'k6';
>
> export const options = {
>   stages: [
>     { duration: '2m', target: 100 }, // ramp up
>     { duration: '5m', target: 100 }, // steady
>     { duration: '2m', target: 0 },   // ramp down
>   ],
>   thresholds: {
>     http_req_duration: ['p(95)<500', 'p(99)<1000'],
>     http_req_failed: ['rate<0.01'],
>   },
> };
>
> export default function () {
>   const res = http.get('https://staging.example.com/api/orders');
>   check(res, { 'status is 200': (r) => r.status === 200 });
>   sleep(1);
> }
> ```
>
> An important detail: a failed `check` does not fail the run. You need a threshold, here on `http_req_failed` or on `checks`. Otherwise fast error responses can even make latency look good.
>
> This script uses the closed model with virtual users. If the goal is "sustain N requests per second", use an arrival-rate executor.
>
> Also use varied test data, otherwise you mostly measure cache hits.
>
> **Follow-up:** *Why ramp up?* To let caches, pools, JIT and autoscaling warm up, unless you are deliberately testing a spike.

> [!question]- 17. Why should a load test gate on percentiles and not averages?
> Because latency distributions are skewed, and the mean hides the tail that users notice.
>
> ```text
> p50:     45 ms
> p95:    180 ms
> p99:  1,450 ms
> mean:    72 ms   <- looks comfortably passing
> ```
>
> A large cluster of fast requests dominates the mean, while garbage collection pauses, lock contention or a slow dependency create a long tail.
>
> At scale the tail is large: at 10,000 requests per second, 1% is 100 requests every second. And a page that makes many backend calls has a high chance of hitting at least one slow one, so tail latency affects far more than 1% of users.
>
> So set thresholds such as p95 and p99 with an error rate limit.
>
> Gotchas: you cannot average percentiles from several load generators or time windows; merge the histograms. Also separate successful and failed requests, and look at the time series, since a whole-run percentile can hide degradation in the last few minutes.
>
> **Follow-up:** *Is p99 always enough?* Not for high-volume or critical paths; also check p99.9 and the maximum, with enough samples for them to mean something.

> [!question]- 18. How does the choice of test environment affect load test results?
> Results are only valid for the environment tested. A non-representative one can be wrong in either direction, not merely imprecise.
>
> Differences that matter:
>
> - Instance sizes, replica counts and autoscaling settings.
> - Data volume: a query on 10,000 rows may use a plan that collapses at 100 million.
> - Cache warmth and key distribution.
> - Network topology, such as single zone against multi-zone.
> - Stubbed dependencies that respond instantly and never rate limit.
> - Connection limits, quotas and configuration drift.
>
> You cannot extrapolate linearly from a smaller environment, because the bottleneck is often a shared resource such as a database or a lock, which does not scale with replica count.
>
> Options: a production-sized ephemeral environment created from the same IaC, testing in production with synthetic tenants during low traffic, shadowing real traffic, or gradually shifting more real load to a subset of instances.
>
> Always write down the known differences next to the results.
>
> **Follow-up:** *What is the risk of shadow traffic?* Duplicated side effects: payments, emails and writes must be isolated.

> [!question]- 19. What is a steady-state hypothesis, and why is it mandatory?
> It is a measurable statement of normal behaviour that you expect to hold during the failure. For example: "while one order-service pod is killed, error rate stays below 1% and p99 latency below 800 ms."
>
> Without it you only observe that "something changed", with no pass or fail verdict and no objective point to abort.
>
> A good hypothesis:
>
> - Uses user-facing outcomes (success rate, latency, orders completed), not internal values like CPU.
> - Has numeric thresholds and a time window.
> - Names the fault and the scope.
> - Includes recovery, such as "back to baseline within 90 seconds".
> - Is written before the experiment, so you cannot move the goalposts.
>
> Before injecting anything, confirm the system is actually in steady state and that there is enough traffic for the metrics to be meaningful. A 1% threshold on five requests a minute tells you nothing.
>
> The thresholds should come from SLOs where they exist.
>
> **Follow-up:** *What if the hypothesis holds?* That is a useful result: record it, automate it, and widen the scope or try a harsher fault.

> [!question]- 20. What are the formal principles of chaos engineering?
> The Principles of Chaos Engineering, which grew out of work at Netflix, list five:
>
> 1. **Build a hypothesis around steady-state behaviour** using measurable outputs.
> 2. **Vary real-world events**: instance death, dependency timeouts, network partitions, traffic spikes.
> 3. **Run experiments in production**, because staging does not reproduce real traffic and heterogeneity.
> 4. **Automate experiments to run continuously**, because systems change and resilience regresses.
> 5. **Minimise blast radius**, affecting as few users as needed to learn something, with the ability to stop.
>
> These are the difference between an engineering discipline and breaking things for fun.
>
> Priority matters: choose events by likelihood and impact, often from past incidents, rather than whatever the tool makes easy.
>
> Automation comes late. First run an experiment manually, understand it, and confirm the abort works; only then schedule it. An unattended experiment without an automatic abort is just a scheduled outage.
>
> **Follow-up:** *Does "run in production" mean skip staging?* No. Start in staging and move to production progressively.

> [!question]- 21. What categories of failure can you inject, and what does each validate?
> Four broad categories.
>
> | Category | Examples | Validates |
> |---|---|---|
> | Infrastructure | Kill a pod or instance, lose a zone, fill a disk | Redundancy, failover, autoscaling, rescheduling |
> | Network | Latency, packet loss, DNS failure, partition | Timeouts, retries, circuit breakers |
> | Application | Dependency returns errors or malformed data, exhaust a connection pool | Graceful degradation, rarely used error paths |
> | Resource | CPU or memory pressure in a container | Throttling and OOM behaviour, limits, scaling signals |
>
> Partial failures are usually more revealing than total ones. A dead dependency fails fast; a slow one holds threads and connections, and the problem cascades upstream.
>
> Other useful faults are expired certificates, clock skew and unavailability of the control plane or configuration service.
>
> Choose from your own incident history and architecture risks.
>
> The gotcha: check the fault actually took effect. A selector that matches no pods, or a mesh or connection reuse that bypasses the fault, gives a false "we are resilient".
>
> **Follow-up:** *Which would you run first?* Killing a single replica of a stateless service: low risk and it validates basic assumptions.

> [!question]- 22. How do you control the blast radius of a chaos experiment?
> Start with the smallest scope that can still teach you something, and make stopping automatic.
>
> Levers:
>
> - **Environment**: development or staging before production.
> - **Targets**: one pod, then a percentage, then a zone.
> - **Traffic**: internal users or a canary cohort first.
> - **Duration**: a few minutes with an explicit end time.
> - **Magnitude**: 100 ms of latency before several seconds.
> - **Permissions**: the chaos tool only allowed to act in opted-in namespaces.
>
> Abort conditions are tied to the steady-state metrics and checked during the run, not only afterwards. There should also be a manual stop that everyone knows, and it must not depend on the thing being broken.
>
> Practical safeguards: agree a time window, announce it, do not run during an active incident, a release freeze or a traffic peak, and check the error budget first.
>
> The gotcha is that faults may not revert cleanly. A pod restarts, but filled disks, changed firewall rules or queued retries can outlast the experiment, so test the rollback itself.
>
> **Follow-up:** *Who can abort?* Anyone involved, without needing approval.

> [!question]- 23. A game day tests two halves. What are they?
> The technical behaviour and the human process.
>
> | Half | Questions |
> |---|---|
> | Technical | Does it fail over? How long does it take? Is data intact? |
> | Human | Did the right person get paged? Could they find the dashboard? Does the runbook match reality? Did escalation and communication work? |
>
> A test of only the first half misses much of the value. Recovery time in real incidents is often dominated by detection, diagnosis and coordination, not by the failover itself.
>
> To test the human side properly, use the real process: declare the incident, assign roles, keep a timestamped log, and have the responder work from the documentation without hints from the author of the system.
>
> Giving the runbook to someone who did not write it is especially revealing. Implicit knowledge, missing access and outdated commands surface quickly.
>
> Keep it blameless. The target is the system and the process, not the person, or people will stop being honest.
>
> **Follow-up:** *What should the facilitator do if the responder gets stuck?* Note the gap, give a hint after an agreed time, and continue; abort if real impact appears.

> [!question]- 24. How do feature flags compare with canary deployments?
> A canary routes some traffic to a new version of the deployment; a flag switches a code path inside a version for selected users or requests.
>
> | | Canary deployment | Feature flag |
> |---|---|---|
> | Unit of change | Whole build | One feature |
> | Targeting | Traffic share | User, tenant, region, percentage |
> | Rollback | Shift traffic back | Flip the flag |
> | Catches | Crashes, startup, config, dependency upgrades | Feature-specific errors and business impact |
> | Cost | Routing and metric analysis | Code branches and flag debt |
>
> They complement each other. Deploy the code dark using a canary to prove the binary is healthy, then release the feature gradually with a flag.
>
> For percentage rollout, assignment should be sticky, usually by hashing a stable user ID with the flag key, so a user does not flip between behaviours.
>
> The gotcha: aggregate metrics can hide a problem affecting 1% of users. Tag metrics and logs with the flag variant so you can compare groups.
>
> **Follow-up:** *Which would you use for a runtime upgrade?* A canary; a flag cannot switch the runtime underneath the process.

## Deep

> [!question]- 25. What is the difference between open-loop and closed-loop load generation?
> In a closed-loop model, a fixed number of virtual users each wait for a response before sending the next request. In an open-loop model, requests arrive at a set rate regardless of how fast earlier ones finish.
>
> The relationship in a closed loop is roughly:
>
> ```text
> throughput = VUs / (response time + think time)
> ```
>
> So when the system slows down, the generator automatically sends less. It backs off exactly when you want to see what happens under pressure.
>
> Real independent users on the internet do not coordinate to slow down. Requests keep arriving, queues build and latency grows sharply.
>
> Closed-loop is not always wrong. It is a fair model for a fixed worker pool, a batch client or a connection-limited internal caller. Pick the model that matches how real traffic behaves.
>
> k6 and Gatling support both; `wrk2` was built to add a constant rate to `wrk` and measure latency correctly.
>
> **Follow-up:** *What is the quick sanity check?* Compare achieved requests per second with the rate you intended. A VU count is not a request rate.

> [!question]- 26. How do you configure an open-loop test in k6, and what can still go wrong?
> Use an arrival-rate executor.
>
> ```javascript
> export const options = {
>   scenarios: {
>     constant_rate: {
>       executor: 'constant-arrival-rate',
>       rate: 500,          // iterations per timeUnit
>       timeUnit: '1s',
>       duration: '5m',
>       preAllocatedVUs: 500,
>       maxVUs: 2000,
>     },
>   },
>   thresholds: {
>     http_req_duration: ['p(99)<500'],
>     dropped_iterations: ['count==0'],
>   },
> };
> ```
>
> Things that still go wrong:
>
> - **VU exhaustion.** Each in-flight iteration needs a VU. At 500 per second and 2 seconds each you need about 1,000. If none is free, k6 drops the iteration, so the real rate falls. Watch `dropped_iterations`.
> - **Iterations are not requests.** If one iteration makes three requests, the request rate is three times higher.
> - **No `sleep` needed** for pacing; it only ties up VUs.
> - **Generator saturation.** If the load machine is out of CPU, sockets or bandwidth, you are measuring it, not the service.
>
> For finding a breaking point, use `ramping-arrival-rate`.
>
> **Follow-up:** *How do you size VUs?* Rate multiplied by expected iteration duration, plus headroom.

> [!question]- 27. What is coordinated omission?
> It is a measurement error where the load generator stops sending requests while the system is stalled, so the bad latencies that those requests would have experienced are never recorded.
>
> Example: you intend to send 100 requests per second from one blocking client, and the server freezes for 10 seconds. A naive tool records one slow request of 10 seconds. In reality about 1,000 requests should have been sent, and they would have waited between 0 and 10 seconds. The reported percentiles look excellent.
>
> The term was popularised by Gil Tene. The fix is to schedule requests at the intended rate and measure latency from the **intended** send time, not the actual one. `wrk2` does this.
>
> It is related to the open against closed loop issue but not identical: that one is about reduced offered load, this one about the recorded numbers being biased.
>
> In k6 arrival-rate mode, dropped iterations are also missing samples, so treat any drops as a failed or invalid run.
>
> **Follow-up:** *Where else does it appear?* Any monitoring probe that waits for the previous check before starting the next.

> [!question]- 28. How does Little's Law help when planning or checking a load test?
> Little's Law says that in a stable system, concurrency equals arrival rate multiplied by average time in the system:
>
> ```text
> L = λ × W
> ```
>
> Uses:
>
> - **Sizing the generator.** 500 requests per second at 200 ms means about 100 requests in flight. If latency rises to 2 s, that becomes 1,000.
> - **Sizing the service.** Compare in-flight requests with thread pools and database connection pools. If 1,000 are in flight and each needs one of 50 database connections for most of its time, you have a queue.
> - **Checking results.** With 500 VUs, no think time and 200 ms latency, throughput should be near 2,500 per second. A very different number means something else is limiting.
>
> It uses averages and assumes a steady state, so it does not describe tail latency or a run that is still ramping or collapsing.
>
> It also explains cascading failure: a downstream slowdown raises `W`, concurrency rises at the same arrival rate, and pools fill up.
>
> **Follow-up:** *What happens near saturation?* Queueing delay grows non-linearly, so small increases in load cause large latency jumps. That is why you keep headroom.

> [!question]- 29. How do you run a soak test, and what are you looking for?
> Hold a realistic, moderate-to-peak load for many hours or days, and look at trends rather than a single pass or fail number.
>
> Signals to watch:
>
> - Memory growth that never levels off, or a rising post-GC heap baseline.
> - Open file descriptors, sockets, threads or goroutines increasing.
> - Database connections leaking from pools.
> - Disk filling with logs or temporary files.
> - Queue or consumer lag slowly growing.
> - Latency creeping up as tables grow or caches fragment.
> - Periodic events: certificate or token refresh, log rotation, cron jobs, compaction.
>
> Run long enough to cross token expiry times and at least one cycle of scheduled jobs.
>
> Avoid hiding problems: do not redeploy during the test, and check restart counts. A container that is OOM-killed and restarted every three hours can still produce a good overall error rate.
>
> Compare the first hour with the last hour.
>
> **Follow-up:** *Memory grows and then flattens. Is it a leak?* Probably not; it may be a cache or runtime warm-up. A leak keeps growing under constant load.

> [!question]- 30. How do you find the capacity limit of a service and turn it into a capacity plan?
> Step the arrival rate up and hold each step long enough to stabilise, until the SLO is breached.
>
> For each step record achieved throughput, percentiles, error rate, saturation of CPU, memory, pools and dependencies. You are looking for the **knee**: the point where latency rises sharply or throughput stops increasing.
>
> Then:
>
> 1. Identify the bottleneck resource, not only the number.
> 2. Derive safe capacity per replica, below the knee, for example at 60–70% of it.
> 3. Check how it scales: double the replicas and see whether throughput doubles.
> 4. Plan for peak forecast plus the loss of a zone or some replicas.
> 5. Set autoscaling signals and limits from the data.
>
> A per-pod number is misleading if the database is the real limit; adding pods may then make it worse by adding connections.
>
> Also test what happens above the limit and after load drops. Retry storms can keep a system down even when the original traffic has gone (a metastable failure).
>
> **Follow-up:** *How often do you repeat it?* On significant changes and regularly, since capacity drifts with code and data.

> [!question]- 31. How do you add performance testing to CI/CD without slowing everything down?
> Tier it, like the pyramid.
>
> | When | Test | Purpose |
> |---|---|---|
> | Each merge request | Micro-benchmarks, short smoke load | Catch obvious regressions |
> | Merge or nightly | Fixed-rate load test in a stable environment | Compare with baseline |
> | Before major events | Full load, stress, spike | Capacity confidence |
> | Scheduled | Soak | Leaks |
>
> Use thresholds so the tool returns a non-zero exit code; k6 does this automatically when a threshold fails.
>
> The hard part is noise. Shared runners and environments vary, so a tight threshold becomes flaky and gets ignored. Mitigate with dedicated generators and environment, a warm-up period, comparison against a rolling baseline, several runs, and tolerances based on measured variance.
>
> Keep absolute SLO thresholds as well. Relative comparison alone lets performance erode by 3% per release without ever failing.
>
> Store results with the commit and environment version so you can bisect a regression.
>
> **Follow-up:** *Block the merge on failure?* Only once the signal is stable; start as a warning.

> [!question]- 32. How do you write a scheduled pod-kill experiment in Chaos Mesh?
> In Chaos Mesh 2.x, recurring experiments use a separate `Schedule` resource that wraps the chaos spec.
>
> ```yaml
> apiVersion: chaos-mesh.org/v1alpha1
> kind: Schedule
> metadata:
>   name: kill-order-service-pod
>   namespace: chaos-testing
> spec:
>   schedule: "@every 10m"
>   concurrencyPolicy: Forbid
>   historyLimit: 5
>   type: PodChaos
>   podChaos:
>     action: pod-kill
>     mode: one
>     selector:
>       namespaces: [staging]
>       labelSelectors:
>         app: order-service
> ```
>
> Older examples put a `scheduler.cron` field inside `PodChaos`. That was removed in 2.0.
>
> Points to check:
>
> - `mode` sets how many pods: `one`, `all`, `fixed`, `fixed-percent`, `random-max-percent`.
> - Confirm the selector matches the intended pods.
> - Restrict which namespaces can be targeted, with RBAC and the namespace filter.
> - Pause with the annotation `experiment.chaos-mesh.org/pause=true` or delete the schedule.
>
> Killing a pod is only meaningful with traffic running and metrics watched. A pod that comes back `Ready` does not prove no requests failed.
>
> **Follow-up:** *Why might requests fail here?* No graceful shutdown, endpoint removal racing with SIGTERM, or too few replicas.

> [!question]- 33. How would you inject network latency, and why is latency more interesting than a hard failure?
> With a `NetworkChaos` delay, scoped to one path and time-limited.
>
> ```yaml
> apiVersion: chaos-mesh.org/v1alpha1
> kind: NetworkChaos
> metadata:
>   name: order-to-payment-latency
> spec:
>   action: delay
>   mode: all
>   selector:
>     namespaces: [staging]
>     labelSelectors: {app: order-service}
>   direction: to
>   target:
>     mode: all
>     selector:
>       namespaces: [staging]
>       labelSelectors: {app: payment-service}
>   delay:
>     latency: "200ms"
>     jitter: "50ms"
>   duration: "10m"
> ```
>
> Without `target`, the delay applies to the selected pods' traffic broadly, not to one dependency.
>
> A dead dependency usually produces fast connection errors. A slow one keeps requests open, so threads and connections accumulate and the caller fails too, then its callers.
>
> This tests whether timeouts are shorter than the caller's deadline, whether retries are bounded with backoff and jitter, and whether circuit breakers open on slowness, not only on errors.
>
> Many clients have very long or no default timeout; this experiment finds them.
>
> **Follow-up:** *What is retry amplification?* Three attempts at each of three layers can produce up to 27 calls to the bottom service.

> [!question]- 34. Why run chaos experiments in production, and what must be true first?
> Because staging differs in traffic shape, data volume, scale, configuration and infrastructure mix, so a mechanism that works there may not work in production.
>
> Production experiments are the last step, not the first. Prerequisites:
>
> - The same experiment has passed in staging.
> - Good observability on user-facing metrics, with alerting.
> - A written hypothesis and automated abort thresholds.
> - A small blast radius and a tested rollback.
> - Error budget available.
> - On-call and stakeholders informed, with a named owner.
> - A quiet but representative time window.
>
> Then increase scope gradually.
>
> It is not a single yes or no decision. Many organisations run some experiments in production, such as losing one replica, and keep destructive ones, such as data corruption, in isolated environments.
>
> In regulated environments, agree approval and audit expectations beforehand.
>
> The gotcha: if you already expect the experiment to cause an outage, do not run it. Fix the weakness first.
>
> **Follow-up:** *What is the counter-argument?* Real users are exposed to risk; the reply is that the weakness exists anyway and it is better to meet it in a controlled window.

> [!question]- 35. Why automate chaos experiments, and how do you do it safely?
> A game day proves resilience on one day. Later deployments, configuration changes and new dependencies can silently break it, so continuous experiments act as regression tests for resilience.
>
> A safe path:
>
> 1. Run manually and understand the behaviour.
> 2. Define the hypothesis and abort conditions as code.
> 3. Run on a schedule in staging or as a pipeline stage.
> 4. Promote to production for low-risk faults with automatic abort.
>
> Before each run the automation should check preconditions: the system is healthy, no active incident, no deployment freeze, enough error budget. During the run it should poll the metrics and stop the fault on breach.
>
> Failures need an owner and a ticket, otherwise the experiment gets disabled the first time it is annoying.
>
> Also fail closed: if the metrics query returns no data, abort. Missing data is not success.
>
> And record every run, so on-call can quickly answer whether an alert was caused by an experiment, without training them to ignore alerts.
>
> **Follow-up:** *Which tools?* Chaos Mesh and LitmusChaos for Kubernetes, cloud services such as AWS Fault Injection Service, and commercial platforms like Gremlin.

> [!question]- 36. How do you get more out of contract tests without making them brittle?
> Assert only what the consumer actually needs, and match on type and structure rather than exact values.
>
> Guidelines:
>
> - Use matchers: "a string", "an array with at least one item", a regex for formats.
> - Use exact values only where the value drives behaviour, such as a status enum or an error code.
> - Do not list fields you never read; that blocks harmless provider changes.
> - Include error cases the consumer handles, such as 404 or 409.
> - Set up data with provider states, not by depending on a shared database.
> - Keep business rules in the provider's own functional tests.
>
> For message-based integration, Pact also supports message contracts, verifying the payload a producer emits without a real broker in the test.
>
> Consumer contracts do not catch everything: a new enum value the consumer cannot parse, or changed semantics with the same shape, may pass. Consumers should be tolerant readers, and providers should follow additive-change rules with deprecation periods.
>
> **Follow-up:** *How do you remove a field safely?* Check no verified consumer contract uses it, confirm with real usage telemetry, then remove.

> [!question]- 37. What is testing in production, and how do you make it safe?
> It means validating behaviour with real infrastructure and traffic, in addition to, not instead of, pre-production testing.
>
> Techniques:
>
> | Technique | Idea |
> |---|---|
> | Feature flags | Internal or beta users first |
> | Canary | Small traffic share with automated analysis |
> | Shadow traffic | Copy requests, discard responses |
> | Synthetic transactions | Scripted journeys run continuously |
> | Chaos experiments | Controlled fault injection |
>
> Safety requirements: a small blast radius, observability that can separate the tested cohort, a fast rollback or kill switch, and isolation of test data.
>
> Isolation is where teams get hurt. Synthetic orders and test users must be marked so they do not trigger real payments or emails, distort analytics or billing, or break reconciliation.
>
> Be careful with irreversible actions: data migrations and external side effects cannot be undone by flipping a flag.
>
> Privacy and regulatory constraints on using real user data need to be checked with the responsible teams.
>
> **Follow-up:** *What is a smoke test after deploy?* A few fast, non-destructive checks that the critical path works, used to trigger automatic rollback.

> [!question]- 38. How do you manage the lifecycle of feature flags?
> Treat each flag as temporary by default, with an owner and a planned removal.
>
> - Classify it: release, experiment, operational (kill switch) or permission. Only the last two are normally long-lived.
> - At creation record owner, purpose, default and expiry date.
> - Create the cleanup ticket at the same time.
> - After full rollout, remove the condition and dead code first, deploy, then delete the flag from the flag system.
> - Fail or warn in CI for expired flags, and review stale ones regularly.
>
> The order of removal matters. If you delete the flag from the service first, running code may fall back to the default, usually off, and silently disable a released feature.
>
> Test both states while the flag lives. You do not need every combination of all flags; test the current production configuration, the intended next one and any known interactions.
>
> Also treat flag changes as production changes: access control, audit log and visibility on dashboards, since a flag flip can cause an incident like any deployment.
>
> **Follow-up:** *Why not reuse an old flag name?* Old code or configuration may still react to it and activate dead behaviour.

> [!question]- 39. How do you unit-test Terraform modules without creating resources?
> Use the built-in `terraform test` framework (Terraform 1.6 and later) with plan-only runs, and provider mocking (1.7 and later).
>
> ```hcl
> # tests/naming.tftest.hcl
> mock_provider "aws" {}
>
> run "bucket_name_has_env_prefix" {
>   command = plan
>
>   variables {
>     env  = "dev"
>     name = "logs"
>   }
>
>   assert {
>     condition     = aws_s3_bucket.this.bucket == "dev-logs"
>     error_message = "Unexpected bucket name"
>   }
> }
>
> run "rejects_unknown_env" {
>   command = plan
>   variables {
>     env  = "banana"
>     name = "logs"
>   }
>   expect_failures = [var.env]
> }
> ```
>
> Note that `command` defaults to `apply`, so without mocks and `command = plan` you create real resources.
>
> This tests your logic: naming, conditionals, `for_each` expressions, validation rules. It cannot show that the cloud accepts the configuration or that traffic flows, because mocked computed values are fabricated.
>
> Terratest remains useful for behavioural checks such as making real HTTP calls.
>
> **Follow-up:** *Do you need Go?* Not for `terraform test`; tests are written in HCL.

## Scenario

> [!question]- 40. A load test passed with 500 virtual users and p99 of 220 ms, but production had a latency incident at about 500 requests per second. What happened?
> First suspect a closed-loop test that never delivered 500 requests per second.
>
> **1. Check achieved throughput** in the test output. If it shows about 340 per second, then 500 VUs was not 500 requests per second: each VU waits for the response and any think time before sending again.
>
> **2. Check the production numbers**: arrival rate, percentiles and the saturated resource at incident time.
>
> **3. Re-run with an arrival-rate executor** at 500 per second and above, with zero dropped iterations. If p99 jumps to, say, 1.8 seconds, you have reproduced it.
>
> **4. If it still passes**, look at representativeness: endpoint mix, payload sizes, data volume, cache hit ratio, connection churn, dependencies that were stubbed, and retries from real clients.
>
> **5. Find the bottleneck** with profiles and traces: pool waits, CPU throttling, lock contention, slow queries.
>
> **Prevention:** define load targets as request rates, assert on achieved rate and dropped iterations in the thresholds, test with headroom such as 1.5 to 2 times peak, and review methodology, not only results.
>
> **Follow-up:** *What do you tell stakeholders?* The earlier result was invalid for the load claimed, not merely slightly optimistic.

> [!question]- 41. During a database failover game day, recovery took 34 minutes against a target of 90 seconds. How do you handle the debrief and follow-up?
> Treat it as a successful exercise: it found the problem at a time you chose.
>
> **1. Build the timeline** and split the time into detection, diagnosis and recovery. Suppose alerts fired after 8 minutes, the runbook used a client flag removed in an upgrade, and the engineer spent about 12 minutes working it out.
>
> **2. List each gap between belief and reality:**
>
> - The runbook was stale.
> - Failover believed automatic needed a manual trigger.
> - The connection pool did not reconnect to the new primary quickly, so error rate hit 4.2% against a 1% target.
>
> **3. Create actions with owners and dates:**
>
> | Action | When |
> |---|---|
> | Fix and re-test the runbook | Immediately |
> | Fix and test automated failover | Within two weeks |
> | Fix pool reconnection: connection lifetime, validation, DNS caching, retries | Next sprint |
>
> **4. Re-run the same scenario** to verify. A fix that has not been exercised is still an assumption.
>
> Keep it blameless. Also tell the owners of the recovery objective that the real number is currently 34 minutes, not 90 seconds.
>
> **Follow-up:** *How do you stop the runbook going stale again?* Automate the steps, or exercise them on a schedule.

> [!question]- 42. A provider team deployed a change and broke a consumer, even though "we have contract tests". How do you investigate?
> Follow the chain and find which link did not hold.
>
> **1. Is there a contract for the broken interaction?** If the consumer never wrote a test for that endpoint or field, nothing could verify it. Add it.
>
> **2. Was it published**, from the consumer version actually running in production? A stale or branch-only contract verifies the wrong thing.
>
> **3. Did the provider verify it?** Check the pipeline log: the job may be missing, filtered to the wrong contract selectors, allowed to fail, or not publishing results.
>
> **4. Was there a `can-i-deploy` gate**, against the target environment, and were deployments recorded? Without records the broker does not know what is in production.
>
> **5. Is the contract too loose or the change invisible to it?** For example a new enum value or changed meaning with the same structure.
>
> **6. Was it really a contract problem?** It may be authentication, routing or a timeout, which contract tests do not cover.
>
> **Fix:** restore compatibility first, by rollback or an additive change, then close the specific gap.
>
> **Prevention:** make verification and `can-i-deploy` required steps, alert on bypasses, and keep a few E2E smoke journeys.
>
> **Follow-up:** *How should the field rename have been done?* Expand and contract: add the new field, migrate consumers, then remove the old one.

> [!question]- 43. You join a team whose only infrastructure testing is "apply to staging and click around". What do you do in the first quarter?
> Improve the cheapest layers first, driven by real failures.
>
> **1. Gather data.** Review recent incidents and failed pipelines and classify them: syntax, policy, wrong values, unexpected replacement, runtime behaviour.
>
> **2. Weeks 1–3, static checks** on every merge request: `fmt`, `validate`, `tflint`, `checkov` with a small blocking rule set, `helm template` with `kubeconform`.
>
> **3. Weeks 3–6, plan safety:** publish the plan to reviewers, block or require approval for destroys and replacements, apply the saved plan.
>
> **4. Weeks 6–10, module tests:** validation rules and `terraform test` for the most reused modules.
>
> **5. Then behavioural tests** for one or two critical modules in a sandbox account with cleanup and a budget.
>
> **6. Replace manual clicking** with a scripted smoke test or synthetic transaction.
>
> I would not mandate coverage everywhere. Adoption fails when checks are slow or noisy, so keep merge request feedback within a few minutes and fix or remove flaky checks.
>
> **Measure:** feedback time, failed applies, change failure rate and time spent verifying manually.
>
> **Follow-up:** *A large legacy codebase has 800 findings. What now?* Baseline them, block only new ones, and pay down the critical ones separately.

> [!question]- 44. Your E2E suite takes 90 minutes and fails randomly. Developers just rerun it. How do you fix it?
> Treat it as a signal-quality problem: a test nobody trusts is not protecting anything.
>
> **1. Measure.** Collect per-test pass rates and durations over many runs. Identify tests that both pass and fail on the same commit.
>
> **2. Classify causes:** fixed sleeps and race conditions, shared test data, order dependence, unstable environment or third parties, resource starvation on runners, and real intermittent product bugs.
>
> **3. Quarantine** flaky tests out of the blocking gate, each with an owner and a deadline, so the gate becomes meaningful again. Delete those that add nothing.
>
> **4. Fix:** wait on conditions instead of sleeping, create isolated data per test, stub external parties you do not control, use ephemeral environments.
>
> **5. Push coverage down.** Replace many E2E cases with unit, integration and contract tests, leaving a few critical journeys.
>
> **6. Speed up** with parallel execution once tests are independent.
>
> Automatic retries can reduce pain but hide real race conditions, so record every retry as a flake.
>
> **Prevention:** a time budget for the suite and tracking of flake rate.
>
> **Follow-up:** *Can a flaky test be a real bug?* Yes, often concurrency or timeout issues that also happen to users.

> [!question]- 45. A chaos experiment that kills one pod of a three-replica service causes a burst of 502 errors. How do you diagnose and fix it?
> The hypothesis is falsified; stop the experiment and find where requests were lost.
>
> **1. Correlate timing.** Do errors appear at the moment of the kill, or later while the replacement starts? Which component returns the 502: ingress, mesh or the service's caller?
>
> **2. At kill time**, likely causes are:
>
> - The app exits immediately on SIGTERM and drops in-flight requests.
> - Endpoint removal is still propagating while the pod has stopped accepting.
> - Clients reuse keep-alive connections to the dead pod.
> - No retry for idempotent requests.
>
> **3. When the replacement starts**, check for a missing or shallow readiness probe that admits traffic too early.
>
> **4. Check capacity**: can two replicas carry the load without CPU throttling or OOM?
>
> **Fixes:** graceful shutdown that drains, a short `preStop` delay, adequate `terminationGracePeriodSeconds`, correct readiness, bounded retries, and spreading replicas across nodes.
>
> A PodDisruptionBudget helps with voluntary evictions such as node drains, but it does not stop a pod being killed or crashing.
>
> Also check whether the fault was a graceful delete or an immediate kill; a `gracePeriod` of 0 bypasses your shutdown handling, and only retries help then.
>
> **Follow-up:** *Then what?* Re-run the identical experiment to confirm.

> [!question]- 46. Management asks you to "prove we can handle Black Friday". How do you plan it?
> Turn the request into measurable targets, then test the failure modes, not only the average day.
>
> **1. Targets:** forecast peak request rate per critical journey, with a safety factor, and SLOs for latency and errors.
>
> **2. Traffic model:** realistic mix, data distribution including hot keys, open-loop arrival rate.
>
> **3. Environment:** production-like, or controlled tests in production with synthetic data. Coordinate with third parties before sending load at them.
>
> **4. Tests:** load at forecast peak, stress to find the knee, spike for the opening minute, soak for the duration of the event.
>
> **5. Failure cases under load:** lose a zone, slow the payment provider, restart a cache.
>
> **6. Operations:** check quotas, pre-scale, verify alerts and runbooks in a game day, prepare flags to shed non-essential features, define a change freeze.
>
> **7. Report honestly:** "validated to X requests per second under these conditions; first bottleneck is Y; these things were not tested."
>
> Testing cannot prove a guarantee. It reduces unknowns and shows the headroom.
>
> Re-test after fixes, since removing one bottleneck exposes the next, and leave time for that.
>
> **Follow-up:** *Is autoscaling enough?* Not for a sharp spike; new capacity takes minutes to become useful.

> [!question]- 47. Latency degrades after six hours under constant load, although your 10-minute load test always passes. What do you do?
> This is a soak problem: something accumulates over time.
>
> **1. Confirm load is constant**, including generator health, so the change is in the system.
>
> **2. Overlay time series** and find what moves with latency:
>
> | Signal | Suggests |
> |---|---|
> | Heap baseline rising, longer GC pauses | Memory leak or unbounded cache |
> | Pool waits, connections rising | Connection leak |
> | File descriptors or threads rising | Resource leak |
> | Disk or log volume growth | Full or slow disk |
> | Query time rising with row count | Missing index, table or index bloat |
> | Consumer lag growing | Processing slower than arrival |
> | Sudden step | Token expiry, scheduled job, credit exhaustion on burstable resources |
>
> **3. Narrow it down** with heap or thread dumps taken early and late, and compare. Traces show which span grew.
>
> **4. Fix and re-run** for at least as long as it took to fail.
>
> A scheduled restart is an acceptable short-term mitigation but not a fix.
>
> **Prevention:** regular soak tests and alerts on growth trends, not only static thresholds.
>
> **Follow-up:** *Why did the short test pass?* Nothing had accumulated enough yet.

> [!question]- 48. A release behind a feature flag causes errors. You turn the flag off, but errors continue. Why, and what now?
> Turning a flag off only stops new executions of the guarded path; it does not undo effects or cover unguarded changes.
>
> **1. Verify the flag change reached the application**: SDK connection, cache or polling interval, instances that read the flag only at startup, the right environment and targeting rule.
>
> **2. Check which variant requests are actually getting**, from logs or traces.
>
> **3. Look for side effects that persist:** records written in the new format that the old path cannot read, messages already queued, poisoned cache entries, a schema migration shipped with the release.
>
> **4. Look for changes outside the flag:** refactoring, a library upgrade or configuration in the same deployment. If so, roll back the deployment.
>
> **5. Mitigate:** purge or fix cache entries, drain or dead-letter bad messages, repair data with a reviewed script.
>
> **Prevention:** make the old path able to read new data, use expand and contract for schemas, test flag-on then flag-off as an explicit scenario, and log flag changes on dashboards.
>
> **Follow-up:** *Rollback or roll forward?* Whichever restores service fastest and is safe with the data already written.

> [!question]- 49. A Terratest run in CI timed out and left resources running in the sandbox account. How do you handle it and prevent it?
> Clean up first, then fix why cleanup was skipped.
>
> **1. Identify resources** by the run's unique prefix or tags. Confirm you are in the sandbox account before deleting anything.
>
> **2. Destroy them.** If state was lost with the runner, delete by tag, in dependency order.
>
> **3. Find the cause.** The `go test` default timeout of 10 minutes panics without running deferred functions; a cancelled CI job or a killed runner does the same. A destroy can also fail itself, for example on a non-empty bucket or a resource still attached.
>
> **4. Fix:**
>
> ```bash
> go test -v -timeout 45m ./test/...
> ```
>
> - Set the CI job timeout longer than the test timeout.
> - Keep `defer terraform.DestroyContext` before the apply.
> - Randomise names and tag everything with run ID and time.
> - Make test resources force-deletable.
> - Run a scheduled sweeper for anything older than a few hours.
> - Set budget alerts and quotas.
>
> The sweeper is the important safety net, because no in-process cleanup survives every failure.
>
> **Follow-up:** *Why did the next run also fail?* Probably name collisions or quota used by orphans.
