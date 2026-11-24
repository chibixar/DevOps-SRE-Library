# SRE Practices — Cheatsheet

## SRE Core Idea

"Operations as a software problem" — SRE is defined by PRACTICES (error budgets, toil limits, blameless postmortems), not the job title alone.

---

## Toil: The Defining Characteristics

| Characteristic | Meaning |
|---|---|
| Manual | Requires human execution |
| Repetitive | Recurs |
| Automatable | A machine could do it |
| Tactical | Reactive, not strategic |
| No enduring value | Doesn't improve the system permanently |
| Scales linearly with growth | 2x traffic = ~2x this work |

Target: toil < ~50% of time (Google guidance), not zero.

---

## Error Budget as Policy Tool

Tracked error budget WITHOUT an enforced policy on exhaustion = measurement without teeth. The policy (freeze, reliability focus) is the actual value.

---

## SRE vs DevOps vs Platform Engineering

| | DevOps | SRE | Platform Engineering |
|---|---|---|---|
| Framing | Cultural movement | Opinionated DevOps implementation | Internal platform as product |
| Deliverable | Practices/culture | Reliability via engineering | Self-service tooling |

---

## Change Management

Most incidents correlate with recent change. Change freezes are a blunt instrument — reduce rate during freeze, cause post-freeze pile-up, don't improve underlying change safety.

Better levers: canary analysis, fast rollback, feature flags.

---

## Production Readiness Review Checklist

- Monitoring (RED/USE metrics instrumented)
- Alerting (symptom-based, tested, routed correctly)
- Capacity (load-tested to N× peak)
- Resilience (timeouts/retries/circuit breakers configured)
- Documentation (runbooks for known failure modes)
- Rollback (tested, fast mechanism)
- Dependencies (their SLOs factored into this service's achievable SLO)

---

## Gotchas (one-liners)

- "SRE" title ≠ SRE practice — look for error budgets, toil tracking, blameless postmortems.
- Not all ops work is toil — novel incident investigation isn't (it's not repetitive/automatable).
- Toil grows silently with scale if unmeasured, crowding out engineering time.
- Error budget without enforced policy = measurement theater.
- Change freezes don't fix underlying change-safety — they just delay and batch risk.
- High on-call page volume is a system/process signal, not an unavoidable cost — push back.
- Production readiness reviews done once at launch go stale as a system evolves and scales.
- Capacity planning on stale historical peaks under-provisions for growth/seasonality.
