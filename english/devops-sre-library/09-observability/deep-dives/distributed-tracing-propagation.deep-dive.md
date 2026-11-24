# Deep Dive: Distributed Tracing & Context Propagation

## Anatomy of a Span

A span is the fundamental unit of a trace — representing a single logical operation with a well-defined start and end time:

```json
{
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "spanId": "00f067aa0ba902b7",
  "parentSpanId": "a3ce929d0e0e4736",
  "name": "inventory-service.check_stock",
  "startTimeUnixNano": 1730000000000000000,
  "endTimeUnixNano": 1730000000018000000,
  "attributes": { "db.system.name": "postgresql", "db.query.text": "SELECT ...", "http.response.status_code": 200 },
  "status": { "code": "OK" },
  "events": [{ "name": "cache_miss", "timestamp": 1730000000005000000 }]
}
```

- **Attributes** (tags) provide queryable/filterable context (which database, which customer tier, which error type) — the equivalent of structured log fields, but attached to the span rather than a log line.
- **Events** are timestamped occurrences *within* a span's duration (a cache miss partway through, a retry attempt) — richer than a single start/end timestamp alone, without requiring a separate child span for every minor sub-occurrence.
- **Status** indicates whether the operation succeeded, failed, or is unset — critical for computing error rates directly from trace data, and for visually highlighting failed spans in a trace waterfall view.

---

## Context Propagation Mechanics: W3C Trace Context

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             │  └──────────────┬───────────────┘ └───────┬──────┘ └┬┘
          version          trace-id (32 hex)       parent-span-id  flags
                                                      (16 hex)    (01=sampled)
```

When Service A calls Service B:

1. A includes this `traceparent` header in the outbound request.
2. B reads it and generates its own new span ID for the work it's about to do.
3. B records A's span ID as its parent.
4. (Critically) B propagates a **new** `traceparent` header — same trace-id, but now B's own span ID as the parent-span-id — to any further downstream calls B makes.

> **Key insight:** step 4 is how the parent-child span tree accurately reflects the actual call graph across the entire distributed request, not just a flat list of unrelated spans sharing a trace ID.

**`tracestate`** — a companion header to `traceparent`:

- **Carries** vendor-specific trace state that needs to survive across service boundaries, even through intermediaries that don't understand a specific vendor's extensions.
- **Allows** multiple tracing systems/vendors to coexist in the same propagated context without colliding.
- **When it matters** — organizations mid-migration between tracing backends, or using multiple observability vendors simultaneously for different purposes.

---

## Where Propagation Breaks: The Practical Failure Points

1. **Asynchronous/queue-based boundaries**: a message published to Kafka/SQS/RabbitMQ doesn't automatically carry trace context the way an HTTP header does.
   - Publisher must explicitly inject the trace context into the message's own metadata/headers (most message systems support arbitrary headers/attributes for exactly this purpose).
   - Consumer must explicitly extract it to continue the same trace rather than starting an entirely new, disconnected one.
   - Symptom — teams instrumenting HTTP call chains thoroughly but treating message-queue-based communication as an afterthought routinely end up with traces that mysteriously terminate at a queue boundary, with the downstream consumer's processing appearing as a completely separate, uncorrelated trace.
2. **Third-party/unowned service calls**: an external API you don't control won't propagate your trace context back (it has no reason to know about it).
   - The span representing that external call is necessarily a "leaf" in your trace.
   - You can still measure its duration and record it as a span, but you can't see "inside" it the way you can for services you've instrumented yourself.
3. **Thread pool / async task boundaries within a single process**: in languages/runtimes where work is handed off to a separate thread or async task, the tracing SDK's context (often stored in thread-local storage or an async-context-tracking mechanism) must be explicitly carried across that handoff.
   - Symptom — a naive thread pool submission that doesn't propagate the current trace context produces spans that are technically correct but disconnected from the parent trace, appearing as orphaned or root-level spans instead of properly nested children.
4. **Load balancers/proxies stripping unrecognized headers**: some older or strictly-configured proxies/load balancers strip headers they don't explicitly recognize — a `traceparent` header silently dropped at such a hop breaks propagation at exactly that point, with no error, just a trace that unexpectedly starts fresh on the far side of that hop.

```bash
# Quick diagnostic: confirm a service is actually receiving/forwarding the traceparent header
curl -v -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" https://service-b.internal/health
# Then check service-b's own outbound calls (via its logs or a packet capture) to confirm it propagates a traceparent with the SAME trace-id onward
```

---

## Sampling Strategies: Head-Based vs Tail-Based

**Head-based sampling**: the sampling decision (keep or discard this trace) is made at the very start of a trace (often by the first service, or a central decision propagated via the `traceparent` flags field) — before anything is known about how the request will actually turn out (fast/slow, success/error).

```
traceparent: ...-01   <- the trailing "01" flag indicates "sampled"
traceparent: ...-00   <- "00" = "not sampled" — downstream parent-based samplers then skip it (a hint, not a mandate)
```

**Tail-based sampling**: the decision is deferred until the *entire* trace has completed, by buffering all spans for a trace (typically in a collector layer, not in each individual service) and then deciding retroactively whether to keep or discard the complete trace based on its actual characteristics (did it error, was it unusually slow, does it match some pattern of interest).

| | Head-based | Tail-based |
|---|---|---|
| Decision timing | Before the request completes | After the request completes |
| Infrastructure requirement | Minimal — just a sampling rate config per service | Requires buffering all spans for a trace somewhere (collector) until completion |
| Can prioritize "interesting" traces | No — decision made blind to outcome | Yes — can specifically retain all errors/slow traces regardless of overall sample rate |
| Overhead | Lower (discarded traces never generate/export spans at all) | Higher (every span must be generated and sent to the buffering collector, even for traces ultimately discarded) |

**Why tail-based sampling directly addresses a real head-based sampling blind spot:**

- **The blind spot** — with head-based sampling at, say, 1% globally, a rare but severe error occurring in 0.1% of requests has only a 1% chance of being captured in any given occurrence.
- **Result** — the vast majority of actual instances of that rare, important failure are simply never traced at all, precisely because the sampling decision couldn't have known in advance that this particular request would be the interesting one.
- **Tail-based fix** — since it decides after the fact, it can implement a policy like "always keep traces with an error status, or with latency above the p99 threshold, but only sample 1% of normal successful traces."

> **Key insight:** this directly solves the "rare severe issues get systematically under-sampled" problem that head-based sampling cannot avoid by construction.

```yaml
# OTel Collector tail_sampling processor example
processors:
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors-policy
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow-traces-policy
        type: latency
        latency: { threshold_ms: 1000 }
      - name: default-sample-rate
        type: probabilistic
        probabilistic: { sampling_percentage: 1 }
```

**The operational cost of tail-based sampling:**

| Cost dimension | Effect of tail-based sampling |
|---|---|
| Instrumentation overhead | Not reduced — every span must be generated regardless of the eventual decision |
| Network traffic to the collector | Not reduced — the collector needs the complete picture before it can decide |
| Long-term storage | Reduced — the only thing it actually cuts |
| Collector compute/memory | Increased — spans are buffered until the decision; must be sized accordingly |

**Gotcha:** for very high-throughput systems, tail-based sampling trades storage cost savings for collector buffering cost and raw network traffic — it is not simply strictly better than head-based; it's a different point on the cost/completeness trade-off curve.

---

## Trace-Metrics Correlation: Exemplars

Modern observability pipelines (Prometheus with exemplar support, OpenTelemetry) can attach a specific trace ID to an individual histogram observation as an "exemplar" — letting you click directly from an anomalous point on a latency histogram graph in a metrics dashboard straight to the specific trace that produced that exact data point, without needing to separately search traces by approximate timestamp.

```
# OpenMetrics text format with an exemplar attached to a histogram bucket
http_request_duration_seconds_bucket{le="1.0"} 1823 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736"} 0.98 1730000000.0
```

This directly operationalizes the "Three Pillars Working Together" workflow described in the Tier 1 file — exemplars are the literal data-level link connecting a metric data point to the trace that contributed to it, eliminating the manual "find a trace from roughly this time window that looks representative" step that would otherwise be needed to pivot from metrics to traces.

---

## Clock Skew and Its Effect on Trace Waterfalls

Spans from different services (potentially different hosts, different containers) each record their own start/end timestamps using their local clock. Even small clock skew between hosts can produce visually confusing trace waterfalls:

- **A child span appearing to start *before* its parent span.**
- **Spans overlapping** in ways that don't reflect the true causal/temporal relationship.
- **Cause** — purely clock disagreement, not any actual logical inconsistency in the request flow.

This is a direct, practical consequence of the clock synchronization concerns raised generally in `01-linux-systems` (NTP/chrony).

| Aspect | Detail |
|---|---|
| Backend behavior | Varies — some normalize/clamp visually inconsistent timestamps, others display the raw skew-affected data as-is |
| Underlying fix | Same as for any other clock-sensitive distributed system concern: tightly synchronized clocks across all hosts participating in tracing |
| Target | Sub-millisecond skew — achievable with properly configured chrony/NTP, or PTP for even tighter requirements |
