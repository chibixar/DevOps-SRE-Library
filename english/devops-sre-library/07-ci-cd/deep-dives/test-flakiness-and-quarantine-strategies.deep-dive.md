# Deep Dive: Test Flakiness and Quarantine Strategies

## What Actually Makes a Test Flaky

A flaky test is one that produces different results (pass/fail) across runs *against identical code* — the defining property is the absence of any actual code change between a passing run and a failing one.

- **Not flaky: simply wrong** — always fails, correctly, because the code it tests is broken.
- **Not flaky: correctly sensitive** — reacts to a real environmental difference that changed for a legitimate reason.

The common root causes:

- **Test-order dependency**: a test that implicitly relies on state left behind by a previously-run test (a shared database row, a module-level variable not reset between tests) passes when run in one order and fails when run in another.
  - Frameworks that parallelize or randomize execution order specifically to surface this class of bug will intermittently expose it.
  - A framework that always runs tests in the same fixed order can mask it indefinitely.
- **Shared mutable state**: parallel test workers (common for speeding up large suites) writing to a shared resource without proper isolation (a shared temp file path, a shared port number, a shared external test database) race against each other — one worker's test observes another worker's in-progress state.
- **Timing/concurrency assumptions**: a test asserting on behavior that depends on real wall-clock timing (`sleep(100)` then assert something completed) is inherently sensitive to the actual execution environment's load — a CI runner under heavier contention than usual (shared infrastructure, noisy neighbors) can cause a timing assumption that normally holds to intermittently fail, with zero code change.
- **External dependency instability**: a test hitting a real external service (a third-party API, even a shared internal staging environment) inherits that dependency's own availability and latency characteristics as a source of test-result variance that has nothing to do with the code under test.

**Why this matters:**

| Cause | Defect class | Where the fix belongs |
|---|---|---|
| Test-order dependency, shared mutable state, timing assumptions | Genuine **test** defects — the test itself is poorly isolated/designed | In the test |
| External dependency instability | Often a **test design** defect too — a unit/integration test should not depend on live external infrastructure (see the test-pyramid placement guidance in `ci-cd.md`) | Redesign the test |
| External dependency instability, test correctly behaving as an integration/e2e test | Environment defect | Improve environment reliability, not quarantine the test |

> **Gotcha:** distinguishing which case you're in is the central diagnostic challenge, covered in the worked example below.

---

## The Organizational Cost: Why Flakiness Is Worse Than It Looks

A single flaky test failing occasionally seems like a minor nuisance, but the actual cost compounds non-linearly with suite size and team size.

- **Worked numbers** — with even a modest 0.5% flake rate per test and a suite of 2,000 tests, the probability that *at least one* test flakes on any given run is roughly `1 - (0.995)^2000 ≈ 99.996%`.
- **Meaning** — in practice, almost every single pipeline run shows at least one failure that has nothing to do with the change being tested, even though each individual test rarely flakes.

**The behavioral consequence:**

1. Engineers learn, correctly from their own repeated experience, that a red pipeline is more likely to be noise than a real problem.
2. The reflexive response becomes "just re-run it" rather than "investigate this failure" — individually rational (re-running is faster than investigating) but organizationally corrosive.
3. The entire team is trained to treat CI failures as something to route around rather than trust.
4. A *genuine* regression introduced in the same pipeline run as a coincidental flake is now statistically likely to be waved through by the same "just re-run it" reflex.
5. Worst case — the re-run passes because the flaky test (not the real regression) was the one that failed the first time, and a different flaky test fails the second time, masking the actual problem across multiple retries.

**Why this matters for interview framing specifically** — "flaky tests are annoying" undersells the actual systemic risk.

> **Key insight:** flakiness erodes the pipeline's *signal-to-noise ratio* to the point where the pipeline stops functioning as a reliable gate at all. That is a process/trust failure with the same severity class as a monitoring system that cries wolf so often that genuine alerts get ignored (the alert-fatigue problem covered in `10-incident-management`).

---

## Quarantine and Auto-Retry: Useful, But Not Free

**Auto-retry** (re-running a failed test automatically, once or twice, before marking the overall run as failed) is the most common mitigation, built into most modern test runners:

```js
// Jest has no config key for this: call it in a test or setup file
jest.retryTimes(2); // retry a failed test up to 2 additional times
```

**Quarantine** (moving a known-flaky test out of the suite's blocking path — it still runs and its results are tracked, but a failure doesn't block merge/deploy) is the structural response once a specific test is identified as chronically flaky rather than reacted to ad hoc via retries.

```yaml
# Conceptual: quarantined tests run but don't gate the pipeline
test:
  script:
    - npm test -- --testPathIgnorePatterns=quarantine
quarantine-test:
  script:
    - npm test -- --testPathPatterns=quarantine
  allow_failure: true   # tracked, visible, but non-blocking
```

**The risk both mechanisms share, and the one that actually matters** — auto-retry and quarantine both implicitly assume the test itself is the defective component.

- **Counter-case** — a test that's "flaky" because it's correctly, intermittently catching a genuine race condition *in the code under test* (not in the test's own harness) is not a flaky test at all; it's a reliable detector of an unreliable system.
- **Effect of retry/quarantine** — doesn't make the underlying race condition go away; it just stops the team from being told about it, which is strictly worse than the status quo.
- **Outcome** — the bug ships to production, where it manifests as a genuinely intermittent production incident with none of the diagnostic context (a clean, reproducible-ish local repro, a specific commit under test) that catching it in CI would have provided.

> **Gotcha:** quarantine must never be a silent, permanent action — every quarantined test needs an attached, tracked investigation (a ticket, an owner, an expiry). The default failure mode of quarantine is "quarantined forever, root cause never investigated," which converts a visible, naggy CI signal into an invisible, permanently-masked one — the worst possible outcome if the underlying cause turns out to be real.

---

## Flakiness Detection via Historical Pass-Rate Tracking

Distinguishing "this test failed once, might be flaky, might be a real regression" from "this test is known-flaky" requires tracking pass/fail history per test across runs, not just looking at a single run's result in isolation — most mature CI platforms (and dedicated tools like BuildPulse, or built-in features such as CircleCI Test Insights) compute a rolling flake rate per test:

```
test: "PaymentService > should retry on timeout"
last 50 runs: 47 pass, 3 fail
flake rate: 6%
pattern: fails only when run in parallel with "PaymentService > should handle concurrent writes"
         (co-occurrence analysis points at shared state between these two specific tests)
```

A test with a non-trivial flake rate *and* a failure pattern correlated with specific co-running tests (rather than uniformly random) is strong evidence for the test-isolation/shared-state causes above, pointing the investigation directly at the actual mechanism rather than requiring a human to guess.

---

## Worked Example: Flaky Test vs Real Race Condition

**Symptom**: `OrderService > should not double-charge on concurrent checkout requests` fails intermittently, roughly 1 in 20 runs, with no correlation to any specific code change — it has failed intermittently for weeks, across many unrelated PRs.

**Investigation walkthrough**:

1. Pull the historical pass-rate data: 47 failures out of ~900 runs over the past month (~5.2% flake rate), no correlation with which PR introduced the run, no correlation with co-running tests (rules out shared-test-state as the mechanism — this isn't the "two tests fighting over a shared fixture" pattern).
2. Read the failing assertion specifically: `expected totalCharges to equal 1, received 2` — this is not a timeout, not a framework/harness error, not an infrastructure flake (no network error, no "connection refused" in the failure output) — it's a direct, substantive assertion failure on the actual business logic the test exists to verify.
3. Reproduce locally under load: run the specific test 500 times in a tight loop with artificially injected scheduling jitter (a small random sleep inserted at a few points in the checkout code path, specifically to perturb goroutine/thread scheduling without changing logic) — reproduces the double-charge **4 times out of 500**, confirming this is a genuine, reproducible-under-the-right-conditions race condition, not a test-harness artifact.
4. Code-level root cause: the checkout path performs a read-then-write on an account balance (`read balance` → `check sufficient funds` → `write new balance`) without a transaction or row-level lock — two concurrent checkout requests for the same account can both read the same starting balance before either writes, producing a classic check-then-act race, with the double-charge assertion failure being the test's (correct) way of surfacing it.
5. **Conclusion**: this is explicitly *not* a candidate for quarantine or auto-retry — it is a real, intermittent production bug (a double-charge defect is about as high-severity as a financial-service bug gets) that happens to also be intermittent in CI for the exact same underlying reason it would be intermittent in production: it depends on precise, low-probability request-timing overlap.

**Fix** — wrap the read-check-write sequence in a database transaction with appropriate row-level locking (`SELECT ... FOR UPDATE`, or an atomic compare-and-swap at the application layer).

- **Effect** — eliminates the race at its source rather than papering over its CI symptom.
- **Result** — the test's flake rate drops to genuinely zero (not just "below the threshold where anyone notices"), because the actual non-determinism in the system under test has been removed, not merely hidden from the pipeline.

**Why this matters as the core takeaway** — the diagnostic discipline that separates a genuinely flaky test from a real intermittent bug is specificity of the failure:

| Failure type | Examples | Treatment |
|---|---|---|
| Harness-level, pointing at test infrastructure | Timeout, connection error, "element not found" in a UI test | Reasonable quarantine candidate pending a harness fix |
| Substantive assertion failure on the actual behavior under test, however infrequent | `expected totalCharges to equal 1, received 2` | A real bug report until proven otherwise — never defaulted to "probably just flaky" |
