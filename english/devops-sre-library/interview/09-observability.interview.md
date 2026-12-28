# Interview: Observability

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`observability.md`](../09-observability/observability.md)

---

## Warm-up

> [!question]- 1. What are the three pillars of observability, and what question does each answer?
> Metrics, logs and traces. Metrics answer "how much, how fast, how often, over time". Logs answer "what exactly happened". Traces answer "where did this one request spend its time across services".
>
> | Pillar | Detail level | Cost driver |
> |---|---|---|
> | Metrics | Aggregated | Number of time series |
> | Logs | Full event detail | Volume in bytes |
> | Traces | Per request, per operation | Number of spans kept |
>
> The value comes from correlating them: a metric tells you something is wrong, a trace shows which hop is slow, the logs for that trace ID show why. Three separate tools with no shared identifiers force a human to line things up by timestamp.
>
> A good addition in an interview: monitoring checks for failures you predicted, while observability lets you ask new questions about failures you did not predict, without shipping new code.
>
> **Follow-up:** *Which would you set up first?* — Metrics with symptom-based alerting, because detection comes before diagnosis. Then structured logs with a request ID, then tracing.

> [!question]- 2. Explain the four Prometheus metric types.
> Counter, gauge, histogram and summary.
>
> - **Counter** only goes up and resets to zero on process restart: total requests, total errors. You almost always query it with `rate()` or `increase()`.
> - **Gauge** goes up and down and represents a current value: memory in use, queue depth, temperature. You can graph it directly or use `avg_over_time()`.
> - **Histogram** counts observations into cumulative buckets (`_bucket{le="..."}`), plus `_sum` and `_count`. Quantiles are computed on the server.
> - **Summary** computes quantiles inside the client and exposes them as ready values, plus `_sum` and `_count`.
>
> ```text
> http_requests_total{method="GET",status="200"} 15420
> http_request_duration_seconds_bucket{le="0.1"} 9200
> http_request_duration_seconds_bucket{le="+Inf"} 15420
> ```
>
> A common mistake is using a gauge for something that accumulates. You then lose every increment that happens between scrapes and cannot handle restarts.
>
> **Follow-up:** *Are newer options available?* — Native histograms in Prometheus use automatic exponential buckets, giving better resolution at lower series cost. Check that your version and backend support them.

> [!question]- 3. What is the difference between pull-based and push-based metrics collection?
> In the pull model the monitoring server scrapes an HTTP endpoint on each target. In the push model the application sends metrics to a collector.
>
> | | Pull | Push |
> |---|---|---|
> | Discovery | Server must know the targets | Clients must know the collector |
> | Dead target | Visible at once as `up == 0` | Has to be inferred from silence |
> | Short-lived jobs | Awkward | Natural |
> | Network | Server must reach targets | Targets only need outbound access |
>
> Prometheus is pull-based. It uses service discovery (Kubernetes, cloud APIs, files) plus relabeling to decide what to scrape. Pull also lets you debug a target by opening `/metrics` yourself, and lets the server control the scrape rate.
>
> Push fits batch jobs, serverless functions and targets behind NAT. Neither model is better in general.
>
> **Follow-up:** *Can Prometheus receive pushed data?* — Yes, through the remote-write receiver or the OTLP receiver when enabled, but then you lose the automatic `up` signal for those sources.

> [!question]- 4. Structured versus unstructured logging: why does it matter?
> Structured logging writes each event as fields, usually JSON, instead of a free-form sentence. That makes logs reliably queryable.
>
> ```json
> {"timestamp":"2026-10-31T14:23:01Z","level":"error","event":"order_processing_failed","order_id":12345,"error":"connection timeout"}
> ```
>
> With plain text you have to reverse-engineer fields with regex at read time. That is fragile: someone rewords a message and the parser, dashboard or alert silently stops matching. With structured logs the parsing happens at write time, where the code knows exactly what each value is.
>
> The cost is that JSON is harder to read in a terminal and somewhat larger. Many libraries print pretty output locally and JSON in production.
>
> Good practice: keep field names and types consistent across services, include a trace or request ID on every line, use a stable `event` name, and never log secrets or personal data.
>
> **Follow-up:** *What goes wrong with inconsistent types?* — In an index with a fixed mapping, `user_id` sent as a number by one service and a string by another can cause rejected documents.

> [!question]- 5. What is a span, and what is a trace?
> A span is one operation with a start time and duration: an HTTP handler, a database query, a queue publish. A trace is the tree of all spans for one request, tied together by a shared trace ID.
>
> Each span carries:
>
> - trace ID, its own span ID, and the parent span ID
> - name, start and end time
> - **attributes**: queryable context such as route or database system
> - **events**: timestamped points inside the span, such as a cache miss or a retry
> - **status**: unset, OK or error
>
> ```text
> api-gateway (50ms)
> └── order-service.create_order (45ms)
>     ├── inventory.check_stock (18ms)
>     └── payment.charge (20ms)
> ```
>
> The waterfall shows where time went and whether calls ran in sequence or in parallel. Gaps between a parent and its children are often the interesting part: unaccounted time means uninstrumented work, pool waits or garbage collection.
>
> **Follow-up:** *When do you add a child span rather than an event?* — A span when the operation has a meaningful duration you want to measure; an event when it is a point in time.

> [!question]- 6. Define SLI, SLO, SLA and error budget.
> An SLI is a measurement of user-visible behaviour. An SLO is the target for that SLI over a window. An SLA is a contract with consequences. The error budget is what the SLO allows you to fail: 100% minus the target.
>
> Example:
>
> - SLI: share of requests answered successfully within 300 ms
> - SLO: 99.9% over 28 days
> - SLA: 99.5% per month, with service credits
> - Error budget: 0.1% of requests in 28 days
>
> The SLA is normally looser than the internal SLO, so you react well before you owe anyone money.
>
> A good SLI is measured close to the user. Average server latency can look fine while users suffer from slow networks, CDN problems or requests that never reach your server. Load balancer or client-side measurements are often more honest.
>
> **Follow-up:** *Why not target 100%?* — It is unachievable, users cannot perceive the difference beyond their own network's reliability, and a zero budget forbids any change.

> [!question]- 7. What are the RED and USE methods?
> RED is for request-driven services: Rate, Errors, Duration. USE is for resources: Utilization, Saturation, Errors.
>
> | Method | Question | Example |
> |---|---|---|
> | RED | Is the service doing its work well? | requests/s, 5xx ratio, p99 latency |
> | USE | Is something underneath running out of room? | CPU %, run queue or throttling, disk errors |
>
> You need both. A service can look healthy on RED while its connection pool is at 95% and about to start queueing. USE gives the leading indicator; RED tells you whether users are affected.
>
> The related "four golden signals" are latency, traffic, errors and saturation, which is basically RED plus saturation.
>
> Page on RED-style symptoms. Use USE data mostly for diagnosis and capacity planning.
>
> **Follow-up:** *What is the difference between utilization and saturation?* — Utilization is how busy the resource is; saturation is how much work is waiting for it. A CPU can average 60% and still be heavily throttled by a container limit.

> [!question]- 8. What is OpenTelemetry, and what problem does it solve?
> OpenTelemetry (OTel) is a vendor-neutral standard with APIs, SDKs, a wire protocol (OTLP) and a Collector for producing and moving metrics, logs and traces.
>
> Before it, each vendor shipped its own agent and SDK, so changing backend meant re-instrumenting code. With OTel you instrument once, and the destination is a configuration matter.
>
> ```text
> App (OTel SDK) -> OTel Collector -> metrics backend / trace backend / log backend
> ```
>
> It also gives shared context and resource attributes (service name, version, environment) across signals, which makes correlation much easier.
>
> What it is not: a storage or visualisation backend. You still need something like Prometheus, Tempo, Jaeger, Loki or a commercial product.
>
> Maturity differs by signal and language. Tracing and metrics are generally well established; logs support is newer, and many teams keep their existing logging library and bridge it into OTel.
>
> **Follow-up:** *Does OTel remove all lock-in?* — No. Dashboards, alert rules and query languages are still backend specific. It removes lock-in at the instrumentation layer.

## Core

> [!question]- 9. Why are histograms preferred over summaries across a fleet?
> Because histogram buckets can be added together and precomputed quantiles cannot.
>
> A summary calculates, say, p99 inside each instance. If you have 20 pods, you get 20 p99 values. Averaging or taking the maximum of them does not give the p99 of all requests, especially when traffic is uneven. The information needed is already gone.
>
> A histogram exposes counts per bucket. Counts are additive, so you sum them across instances and compute the quantile once:
>
> ```promql
> histogram_quantile(0.99,
>   sum by (le, service) (rate(http_request_duration_seconds_bucket[5m])))
> ```
>
> Histograms also let you choose the quantile and the time window at query time, and give exact "share of requests under X" SLIs if X is a bucket boundary.
>
> The trade-off: accuracy depends on bucket layout, and every bucket is a separate series. Summaries can be precise for one instance without tuning buckets.
>
> **Follow-up:** *Can you aggregate anything from a summary?* — Yes, `_sum` and `_count` are additive, so a fleet-wide average works. Quantiles do not.

> [!question]- 10. Walk me through the Prometheus architecture.
> The server discovers targets, scrapes them over HTTP, stores samples in a local time-series database, and evaluates rules. Alerts are sent to Alertmanager, and Grafana or the API queries it with PromQL.
>
> Components:
>
> - **Exporters and instrumented apps** expose `/metrics`
> - **Service discovery and relabeling** choose targets and shape labels
> - **TSDB** keeps recent data in an in-memory head block plus a write-ahead log, then compacts to blocks on disk
> - **Rule engine** runs recording and alerting rules
> - **Alertmanager** groups, deduplicates, inhibits, silences and routes
>
> ```yaml
> scrape_configs:
>   - job_name: web-app
>     kubernetes_sd_configs:
>       - role: pod
>     relabel_configs:
>       - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
>         action: keep
>         regex: "true"
> ```
>
> For HA you usually run two identical servers scraping the same targets, and Alertmanager deduplicates their alerts.
>
> **Follow-up:** *`relabel_configs` versus `metric_relabel_configs`?* — The first acts on targets before the scrape; the second acts on samples after the scrape and before storage, so it can drop expensive series.

> [!question]- 11. When should you use the Pushgateway, and when not?
> Use it for service-level batch jobs that may finish before Prometheus can scrape them. Do not use it as a general way to push metrics from long-running services.
>
> Why not:
>
> - You lose the `up` signal. Prometheus scrapes the gateway, which stays healthy while your job is dead.
> - Pushed series **never expire**. The last value stays until someone deletes it, so stale data looks current.
> - It becomes a single point of failure and a bottleneck.
>
> For a batch job, push a completion timestamp and alert on its age:
>
> ```promql
> time() - backup_last_success_timestamp_seconds > 26 * 3600
> ```
>
> Set `honor_labels: true` on the gateway scrape job so the pushed `job` and `instance` labels are not overwritten.
>
> Alternatives: the node exporter textfile collector for cron jobs tied to a host, or OTLP push into a Collector.
>
> **Follow-up:** *A nightly job stopped running and nobody noticed. Why?* — The alert checked the value or the failure metric, which stayed at its last good state. Alert on the age of the last success instead.

> [!question]- 12. Where does a single Prometheus stop scaling, and what do Thanos, Mimir or Cortex add?
> A single server is limited by local disk, memory for active series, and the fact that it only sees its own targets. These systems add durable long-term storage, a global query view and horizontal scale.
>
> | Approach | How it works |
> |---|---|
> | Federation | A higher-level Prometheus scrapes selected, usually pre-aggregated series from others |
> | Thanos | Sidecar or receiver ships data to object storage; a query layer fans out and deduplicates HA pairs |
> | Mimir / Cortex | Prometheus remote-writes to a horizontally scaled, multi-tenant cluster backed by object storage |
>
> Instrumentation and PromQL largely stay the same.
>
> Trade-offs: more components to operate, remote-write adds network dependency and some lag, and global queries can be slow. Cardinality problems do not disappear; you just hit the limit later and pay more.
>
> A practical rule is to keep alerting close to the data, on local Prometheus where possible, so a global layer outage does not silence alerts.
>
> **Follow-up:** *Why not federate everything?* — Pulling all raw series just moves the bottleneck to the parent. Federate aggregates only.

> [!question]- 13. Why use `rate()` on counters instead of subtracting values?
> Because `rate()` handles counter resets and gives a per-second value over a window. Raw subtraction goes negative after a restart.
>
> ```promql
> # wrong: breaks on restart
> http_requests_total - http_requests_total offset 5m
>
> # right
> rate(http_requests_total[5m])
> ```
>
> `rate()` walks the samples in the range, treats any decrease as a reset, and extrapolates toward the window edges. That is why `increase()` can return a non-integer such as 2.5 requests.
>
> Related functions:
>
> - `increase()` is the total growth over the range, essentially `rate()` times the window
> - `irate()` uses only the last two samples, so it is spiky and suited to zoomed-in graphs, not alerts
> - `delta()` and `deriv()` are for gauges
>
> Order matters: apply `rate()` first and aggregate after. `rate(sum(...))` hides individual resets and produces wrong spikes.
>
> **Follow-up:** *How long should the range be?* — At least about four times the scrape interval, so a missed scrape still leaves two samples. With fewer than two you get no result.

> [!question]- 14. What is the difference between an instant vector and a range vector?
> An instant vector has one value per series at a given time. A range vector has a list of samples per series over a time window.
>
> ```promql
> http_requests_total        # instant vector
> http_requests_total[5m]    # range vector
> ```
>
> You cannot graph a range vector or do arithmetic on it. A function such as `rate()`, `increase()` or `avg_over_time()` turns it back into an instant vector. A graph is just an instant query evaluated at every step across the time axis.
>
> Two related details:
>
> - An instant selector looks back for the latest sample, five minutes by default, and staleness markers remove series that disappear.
> - `offset 1h` shifts the evaluation into the past, useful for comparing with an earlier period.
>
> One practical gotcha in Grafana: a fixed `[1m]` range on a long time span with a large step skips most of the data. Use `$__rate_interval`, which adapts to the step and scrape interval.
>
> **Follow-up:** *What does `avg_over_time()` do?* — Averages each series' samples over time, not across series. Across series you use `avg()`.

> [!question]- 15. Explain `by` and `without` in PromQL aggregation.
> `by` lists the labels to keep; everything else is aggregated away. `without` lists the labels to remove; everything else is kept.
>
> ```promql
> sum by (status) (rate(http_requests_total[5m]))
> avg without (instance) (rate(http_requests_total[5m]))
> ```
>
> With neither clause, you get exactly one series. That is a quiet bug: you expected a per-endpoint breakdown and got a total, with no error.
>
> Choosing between them:
>
> - `by` is explicit and gives predictable output labels, good for alerts with known routing labels
> - `without` preserves labels you may not know about, such as `cluster`, which suits reusable recording rules
>
> In alerts, check which labels survive. If you `sum` away `service` or `team`, Alertmanager cannot route on them.
>
> ```promql
> sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))
> / sum by (service) (rate(http_requests_total[5m]))
> ```
>
> **Follow-up:** *Why not average ratios across instances?* — An average of ratios ignores traffic weight. Sum numerators and denominators separately, then divide.

> [!question]- 16. How would you write error-rate and latency queries for a service?
> Error ratio is failed requests over all requests. Latency is a quantile computed from summed histogram buckets.
>
> ```promql
> # error percentage
> 100 * sum(rate(http_requests_total{service="checkout",status=~"5.."}[5m]))
>     / sum(rate(http_requests_total{service="checkout"}[5m]))
>
> # p99 latency
> histogram_quantile(0.99,
>   sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout"}[5m])))
>
> # share of requests faster than 300ms (needs an le="0.3" bucket)
> sum(rate(http_request_duration_seconds_bucket{service="checkout",le="0.3"}[5m]))
> / sum(rate(http_request_duration_seconds_count{service="checkout"}[5m]))
> ```
>
> The third form is usually the best SLI: it is exact at a bucket boundary and maps directly onto an error budget.
>
> Watch two edge cases. With no traffic the ratio is `NaN` and the alert does not fire. And if there have been no errors and the 5xx series does not exist yet, the numerator is empty, so the result is empty rather than 0.
>
> **Follow-up:** *How do you catch total traffic loss?* — A separate alert on request rate dropping, or `absent()` for a missing series.

> [!question]- 17. Which SLI would you choose, and why prefer request-based over time-based?
> I pick something that reflects what the user experiences, usually availability and latency ratios of good events to total events, measured at the edge.
>
> Time-based SLOs count bad minutes. That needs a rule for what makes a minute "bad", and it loses detail: 1% errors can be counted as fully down or fully up depending on the threshold. It also treats a minute at 3am like a minute at peak.
>
> Request-based SLOs count failed interactions:
>
> ```text
> SLI = good requests / total requests
> ```
>
> So a 1-minute full outage and 100 minutes at 1% errors cost the same budget, given steady traffic, because the same number of requests failed.
>
> Weaknesses of request-based: during a total outage users may stop sending requests, so failures are undercounted; low-traffic services get noisy ratios; and one heavy client can dominate. Synthetic probes help with the first two.
>
> Pipelines and batch systems need other SLIs, such as freshness, completeness and correctness.
>
> **Follow-up:** *Do 4xx responses count as errors?* — Usually not, but watch 429 and unexpected 4xx spikes caused by your own bad deploy.

> [!question]- 18. How much downtime do 99%, 99.9% and 99.99% allow?
> Budget is window length times (1 − SLO).
>
> | SLO | Per 30 days | Per year |
> |---|---|---|
> | 99% | 7.2 hours | 3.65 days |
> | 99.9% | 43.2 minutes | 8.76 hours |
> | 99.95% | 21.6 minutes | 4.38 hours |
> | 99.99% | 4.32 minutes | 52.6 minutes |
> | 99.999% | 26 seconds | 5.26 minutes |
>
> The quick method: 30 days is 43,200 minutes, so 0.1% is 43.2 minutes. Each extra nine divides by ten.
>
> The practical point matters more than the arithmetic. At 99.99%, four minutes a month is shorter than a human can respond to a page, open a laptop and act. That target requires automated detection and failover, redundancy, and safe progressive delivery. Each nine costs substantially more.
>
> For request-based SLOs, state it in requests: 100 million requests a month at 99.9% allows 100,000 failures.
>
> **Follow-up:** *28 or 30 days?* — 28 days always contains the same number of weekends, so comparisons are fairer. Burn-rate constants such as 14.4 assume 30 days and shift slightly for 28.

> [!question]- 19. What is an error budget policy?
> It is an agreement, made in advance, about what changes when the budget runs low. Without it the budget is just a number on a dashboard.
>
> Example:
>
> | Budget remaining | Action |
> |---|---|
> | Over 50% | Normal delivery |
> | 20–50% | More care: feature flags, smaller rollouts |
> | 0–20% | Pause non-essential releases, prioritise reliability |
> | Exhausted | Freeze features until the budget recovers |
>
> It works because product and engineering leadership signed it before the incident. That replaces an argument about whether "things have been bad lately" with a rule.
>
> Details worth settling: security fixes and reliability fixes are exempt from freezes, who can grant an exception, and how to treat budget burned by a third party or a planned event.
>
> A budget that is never spent is also a signal: the SLO is too loose, or the team is too cautious and could ship faster.
>
> **Follow-up:** *What if leadership overrides it every time?* — Then the SLO or the policy is wrong. Renegotiate it openly; an ignored policy is worse than none.

> [!question]- 20. Why alert on symptoms rather than causes?
> Because symptoms map to user pain, and causes often do not. CPU at 85% may be perfectly fine, while users can be failing with every resource graph green.
>
> A symptom alert ("checkout is burning error budget 14 times too fast") is actionable and catches failure modes you never predicted. A list of cause alerts is noisy and always incomplete.
>
> I still keep a few cause-based alerts where the failure is certain and there is time to prevent it:
>
> - disk will fill within hours
> - certificate expires in days
> - quota nearly exhausted
> - redundancy lost: one replica left
>
> ```promql
> predict_linear(node_filesystem_avail_bytes[6h], 4 * 3600) < 0
> ```
>
> Every page should need a human to act now. Everything else is a ticket or a dashboard. Each alert should name an owner and link to a runbook and a dashboard.
>
> **Follow-up:** *How do you find the cause then?* — Dashboards, traces and logs. Cause signals belong in diagnosis, not necessarily in the pager.

> [!question]- 21. What is a burn rate?
> Burn rate is how fast you are consuming the error budget compared with the pace that would use it exactly over the SLO window.
>
> ```text
> burn rate = observed error ratio / (1 - SLO)
> ```
>
> For a 99.9% SLO the budget ratio is 0.1%. An observed error ratio of 1% is a burn rate of 10. Sustained, that empties a 30-day budget in 3 days.
>
> | Burn rate | 30-day budget lasts |
> |---|---|
> | 1 | 30 days |
> | 6 | 5 days |
> | 14.4 | about 2 days |
> | 1000 (100% errors) | 43 minutes |
>
> It is useful because one threshold scheme works for any SLO: you express severity as a multiple and derive the error ratio from each service's target.
>
> **Follow-up:** *Is burn rate 0.5 a problem?* — No. You will finish the window with half the budget unused.

> [!question]- 22. How do you make logs, metrics and traces work together?
> Use shared identifiers and consistent metadata, so you can move from one signal to the next with a click.
>
> 1. **Same resource labels** everywhere: `service`, `environment`, `version`, `region`
> 2. **Trace ID in every log line**, injected by the logging library from the active context
> 3. **Exemplars** on latency histograms, pointing to a sample trace ID
> 4. Tooling links configured: metric panel to trace, trace span to logs
>
> The incident flow:
>
> ```text
> SLO alert (metrics: when) -> slow traces (where) -> logs for that trace ID (what)
> ```
>
> For example, an alert fires for checkout latency, traces show one database span taking most of the time, and logs for that trace show a lock-wait warning.
>
> The chain is only as strong as its weakest link: one service that does not forward context or omits the trace ID breaks it for that segment. Sampling also matters, since a log may reference a trace that was not kept.
>
> **Follow-up:** *Why not put trace ID in a metric label?* — It is unique per request and would explode cardinality. That is what exemplars are for.

> [!question]- 23. What makes a good incident dashboard?
> It answers one question for one person in seconds: is this service healthy, and if not, where should I look next.
>
> - Around six panels on the first screen: rate, error ratio, latency percentiles, key saturation
> - Thresholds drawn on the panels, such as a line at the SLO target
> - Ratios and percentages, not raw numbers: memory as % of limit
> - Sensible axis scales, so a 2% error spike does not look flat on a 0–100% axis
> - Deploy markers on the graphs
> - Drill-down links to dependency and per-pod views instead of showing everything at once
> - No dead panels showing "No data"
>
> Dashboards tend to grow, because adding a panel feels safe and removing one feels risky. So someone has to own and prune them, and they should be kept as code and reviewed.
>
> Capacity trends belong on a separate dashboard; they serve a different decision on a different schedule.
>
> **Follow-up:** *How do you test a dashboard?* — Ask someone who did not build it to diagnose a past incident or a game-day fault with it.

> [!question]- 24. What should an alert contain besides the expression?
> Enough for a half-awake responder to start acting immediately.
>
> - A summary that states the user impact
> - Severity, which decides page or ticket
> - Owner or team label for routing
> - A runbook link
> - A dashboard deep link with the service and time range pre-filled
>
> ```yaml
> - alert: CheckoutHighErrorRate
>   expr: |
>     sum(rate(http_requests_total{service="checkout",status=~"5.."}[5m]))
>     / sum(rate(http_requests_total{service="checkout"}[5m])) > 0.05
>   for: 2m
>   labels: { severity: page, team: payments }
>   annotations:
>     summary: "Checkout error rate above 5%"
>     dashboard: "https://grafana.example/d/checkout?var-service=checkout"
>     runbook: "https://wiki.example/runbooks/checkout-errors"
> ```
>
> `for` requires the condition to hold before firing, which filters blips but adds delay, and the timer resets if the expression stops matching even once.
>
> Test rules with `promtool test rules`, and check routing with a real test alert.
>
> **Follow-up:** *What if a runbook only says "investigate"?* — Add first checks, likely causes and safe mitigations, or question whether the alert should page.

> [!question]- 25. How do you prevent and reduce alert fatigue?
> Page only for urgent, actionable, user-affecting problems, and review what actually fired.
>
> Why it matters: if most pages need no action, people learn to acknowledge and ignore, and the real one gets the same treatment.
>
> Steps:
>
> 1. Pull alert history: the noisiest rules usually account for most pages
> 2. For each: was action taken? If not, delete it, downgrade it to a ticket or fix the threshold
> 3. Replace cause alerts with SLO burn-rate alerts
> 4. Use Alertmanager grouping so one failure is one notification
> 5. Use inhibition: if the cluster is down, suppress the per-service alerts
> 6. Use time-boxed silences for maintenance, never permanent ones
>
> Also handle flapping with multi-window conditions, `for`, or `keep_firing_for`.
>
> Track pages per on-call shift as a team health metric, and make alert review part of the handover.
>
> **Follow-up:** *Is deleting alerts risky?* — Less than keeping ignored ones. Downgrade first if unsure, and check past incidents to see whether it ever gave a useful signal.

## Deep

> [!question]- 26. What is cardinality and how is it calculated?
> Cardinality is the number of unique time series. For one metric the upper bound is the **product** of the distinct values of every label, not the number of labels.
>
> ```text
> method(4) * status(6) * service(20) * instance(50) = 24,000 series
> ```
>
> Add one label with 3 values and you triple it. Add `user_id` and you may multiply it by a million. A histogram multiplies again by its number of buckets.
>
> The real count is the number of combinations that actually occur, which is often lower than the theoretical maximum.
>
> It matters because every active series costs memory in the head block (index entries, labels, an in-memory chunk), commonly estimated at a few kilobytes. More series also mean more WAL, compaction and query work.
>
> Churn counts too: short-lived pods create new series constantly, so total series over a day can be far larger than active series at any moment.
>
> **Follow-up:** *What is safe for a label?* — A small, bounded, slowly changing set: region, method, status class, route template.

> [!question]- 27. Which labels cause cardinality explosions, and what do you use instead?
> Anything unbounded.
>
> | Bad label | Instead |
> |---|---|
> | User or account ID | Log field or span attribute |
> | Request or trace ID | Exemplar |
> | Raw URL path | Route template `/orders/:id` |
> | Error message text | Small `error_type` enum; full text in logs |
> | Pod or container ID on long-retention series | Aggregate by service or deployment with recording rules |
> | Timestamps, emails, session IDs | Do not put them in metrics |
>
> Watch for hidden unbounded values: unmatched routes returning 404 (scanners generate endless paths), so bucket them as `unknown`; and client-controlled headers such as user agent.
>
> Defences:
>
> - Code review that asks "how many values can this have?"
> - Scrape limits: `sample_limit`, `label_limit`, `label_value_length_limit`
> - `metric_relabel_configs` to drop a bad label or series
> - Per-tenant series limits in scalable backends
>
> Be careful with `labeldrop`: if removing a label makes two series identical, you get duplicate-sample errors.
>
> **Follow-up:** *What happens when `sample_limit` is exceeded?* — The whole scrape fails and the target shows as down, so alert on it.

> [!question]- 28. A new `user_id` label went onto a counter. Estimate the impact.
> Multiply the existing combinations by the number of users, then by the memory per series.
>
> ```text
> existing: method(3) * status(4) = 12
> users:    730,000
> new series ≈ 12 * 730,000 = 8.76 million   (upper bound)
> memory   ≈ 8.76M * 3 KB ≈ 26 GB
> ```
>
> If the server used about 550 MB for 183,000 series with an 8 GB limit, it gets OOM-killed. Real numbers are usually below the upper bound, since not every user hits every method and status, but it is still millions.
>
> The blast radius is the important part: a shared Prometheus going down removes metrics and alerts for every team, not only the one that made the change. After restart it replays the WAL, which still contains those series, so it can crash-loop.
>
> Fix: stop the source (roll back or drop the label in `metric_relabel_configs`), give temporary memory if needed, and move the per-user analysis to logs or a data warehouse.
>
> **Follow-up:** *How would you detect it early?* — Alert on `prometheus_tsdb_head_series` growth and on `scrape_samples_post_metric_relabeling` per target.

> [!question]- 29. How does `histogram_quantile()` work, and how accurate is it?
> It finds the bucket where the target rank falls and interpolates linearly inside it. The result is an estimate, and its error is bounded by the width of that bucket.
>
> With buckets `0.1, 0.5, 1, 5, +Inf`, a true p99 of 0.3 s lands in the 0.1–0.5 bucket. The function assumes observations are spread evenly there, so the answer could be well off if they cluster near one end.
>
> ```promql
> histogram_quantile(0.99,
>   sum by (le, service) (rate(http_request_duration_seconds_bucket[5m])))
> ```
>
> Things to know:
>
> - Keep `le` in the aggregation, or you get no result
> - Apply `rate()` before `sum`
> - If the quantile falls in `+Inf`, it returns the highest finite boundary, so latency looks capped
> - Put a bucket exactly at your SLO threshold
> - With little traffic, high quantiles jump around
>
> Also remember you cannot add percentiles across services to get end-to-end latency.
>
> **Follow-up:** *How do you get an exact SLI then?* — Ratio of the `le="0.3"` bucket to `_count`; no interpolation is involved.

> [!question]- 30. Explain vector matching and why a query might return nothing.
> Binary operations between two vectors pair series whose labels match exactly. If no pair matches, the result is empty with no error.
>
> Typical cause: one side has an extra label, for example `status` on the errors side only.
>
> | Modifier | Effect |
> |---|---|
> | `on(l1, l2)` | Match only on these labels |
> | `ignoring(l)` | Match on all except these |
> | `group_left(x)` | Many-to-one: left is the many side, copy label `x` from the right |
> | `group_right(x)` | The reverse |
>
> ```promql
> # share of each status per instance
> sum by (instance, status) (rate(http_requests_total[5m]))
> / on(instance) group_left
> sum by (instance) (rate(http_requests_total[5m]))
>
> # enrich with an info metric
> rate(http_requests_total[5m]) * on(instance) group_left(datacenter) node_info
> ```
>
> `on()` alone does not solve a many-to-one join: if several series match on one side without `group_left` or `group_right`, Prometheus returns an error. Aggregating first is often the cleanest fix.
>
> **Follow-up:** *How do you debug it?* — Run each side separately and compare the label sets.

> [!question]- 31. What are recording rules and subqueries, and when do you use each?
> A recording rule evaluates an expression on a schedule and stores the result as a new series. A subquery evaluates an inner expression repeatedly at query time.
>
> ```yaml
> - record: service:http_requests:rate5m
>   expr: sum by (service) (rate(http_requests_total[5m]))
> ```
>
> ```promql
> # peak 5m request rate seen in the last hour, evaluated every minute
> max_over_time(rate(http_requests_total[5m])[1h:1m])
> ```
>
> Recording rules make dashboards and alerts fast and consistent, especially for long SLO windows such as 30 days. Subqueries are handy for ad-hoc investigation but expensive, because the inner query is computed again for every step, every time the panel refreshes.
>
> Gotchas: a recording rule has no history before it was created unless you backfill, and it only reduces query cost, not ingestion cardinality, since the raw series are still stored.
>
> Naming convention is `level:metric:operations`.
>
> **Follow-up:** *Can you average a recorded p99 over a day?* — You can, but it is not the daily p99. Record the buckets or ratios and compute the final value from them.

> [!question]- 32. What is the difference between the OpenTelemetry API and SDK?
> The API is the set of interfaces that code calls. The SDK is the implementation that samples, batches and exports.
>
> A library depends only on the API. If the application configures no SDK, those calls are no-ops with minimal overhead. The application, at startup, installs the SDK and chooses exporters and sampling.
>
> ```text
> library code -> OTel API
> app bootstrap -> OTel SDK + exporters + sampler
> ```
>
> That lets library authors ship instrumentation without forcing a backend, exporter or heavy dependency on users.
>
> The typical mistake is a shared internal library importing SDK classes and configuring exporters itself. Every consumer then inherits its dependencies and configuration, which can conflict.
>
> The opposite production gotcha: the app is instrumented but nobody initialised the SDK, or initialised it after clients were created, so you get silence and no error.
>
> **Follow-up:** *How do you verify telemetry is leaving the app?* — Use a console or debug exporter, enable SDK diagnostic logs, and check the Collector's accepted and refused counters.

> [!question]- 33. How does the OTel Collector work, and why run one?
> It is a standalone process built from receivers, processors and exporters, wired into pipelines per signal.
>
> ```yaml
> receivers:
>   otlp:
>     protocols: { grpc: {}, http: {} }
> processors:
>   memory_limiter: { check_interval: 1s, limit_percentage: 80 }
>   batch: {}
> exporters:
>   otlp_grpc/traces:
>     endpoint: "tempo:4317"
>     tls: { insecure: true }   # plaintext in-cluster; TLS is the default
> service:
>   pipelines:
>     traces:
>       receivers: [otlp]
>       processors: [memory_limiter, batch]
>       exporters: [otlp_grpc/traces]
> ```
>
> Apps only need to know one endpoint. Authentication, retries, filtering, redaction, sampling and fan-out live in one place, and you can dual-write during a backend migration.
>
> Common deployment: an agent per node or sidecar, plus a central gateway.
>
> Gotchas: a component defined but not listed in a pipeline does nothing. Processor order matters: `memory_limiter` first, then filtering and sampling, `batch` near the end. The Collector needs its own monitoring.
>
> **Follow-up:** *Must you use one?* — No, SDKs can export directly, but then backend concerns are spread across every service.

> [!question]- 34. Auto-instrumentation versus manual instrumentation?
> Auto-instrumentation attaches to known frameworks and clients with little or no code change. Manual instrumentation is spans and metrics you write yourself. Use both.
>
> | | Auto | Manual |
> |---|---|---|
> | Effort | Low | Higher, maintained with the code |
> | Coverage | HTTP, RPC, database, messaging libraries | Your business logic |
> | Detail | Route, status, statement | Workflow step, order type, decision taken |
>
> Start with auto to get the service map and context propagation quickly. Then add manual spans and attributes where auto leaves blind spots, such as a long gap inside a handler with no children.
>
> Costs to watch with auto: very chatty spans increasing volume, agent overhead and startup time, and attributes such as SQL statements or URLs capturing sensitive data.
>
> ```python
> with tracer.start_as_current_span("price.calculate") as span:
>     span.set_attribute("cart.items", len(items))
> ```
>
> **Follow-up:** *Are high-cardinality span attributes a problem?* — Much less than metric labels, since spans are stored as events, but size and indexing still cost money.

> [!question]- 35. How does W3C Trace Context propagation work?
> The caller sends a `traceparent` header; the callee continues the same trace with a new span ID.
>
> ```text
> traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
>              version - trace-id (32 hex) - parent-id (16 hex) - flags
> ```
>
> 1. Service A creates a client span and injects its trace ID and span ID
> 2. Service B extracts them and creates a server span with A's span as parent
> 3. When B calls C, it injects the same trace ID with B's current span ID
>
> That rewriting at each hop is what builds the tree rather than a flat list.
>
> Flag `01` means the caller sampled the trace. It is a hint; parent-based samplers follow it, which keeps traces complete.
>
> A companion `tracestate` header carries vendor-specific data. All participants must agree on the format: mixing B3 and W3C propagators splits traces unless both are configured.
>
> **Follow-up:** *Any security concern?* — Incoming headers from the internet are untrusted. At the edge you may restart the trace so clients cannot force sampling or pollute trace IDs.

> [!question]- 36. Where does context propagation usually break?
> At boundaries that the instrumentation does not cover automatically.
>
> - **Queues**: context must be injected into message headers by the producer and extracted by the consumer. Otherwise the consumer starts a new trace.
> - **Threads and async tasks**: context held in thread-local or async-local storage is not carried to a pool worker unless wrapped.
> - **Proxies and gateways**: some strip unknown headers.
> - **Uninstrumented or legacy services**: they may not forward the header.
> - **Mixed formats**: B3 on one side, W3C on the other.
> - **Third parties**: their internals stay invisible; your client span is a leaf.
>
> Symptoms: orphan root spans, traces that stop at a queue, or missing parents.
>
> ```bash
> curl -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" https://service-b.example/api
> # then check that B's outbound calls and logs carry the same trace-id
> ```
>
> For batch consumers that process many messages at once, use **span links** to reference each producer context, since a span has only one parent.
>
> **Follow-up:** *Does a service mesh solve this?* — Not fully. Sidecars create spans, but the application must still forward headers from inbound to outbound calls.

> [!question]- 37. Head-based versus tail-based sampling?
> Head sampling decides at the start of a trace. Tail sampling decides after the trace is complete.
>
> | | Head | Tail |
> |---|---|---|
> | Knows the outcome | No | Yes |
> | Keeps all errors and slow traces | No | Yes, by policy |
> | Infrastructure | Trivial | Stateful collectors buffering spans |
> | App and network overhead | Low | All spans generated and sent |
>
> With 1% head sampling, a failure affecting 0.1% of requests is captured about 1 time in 100 occurrences. Tail sampling can say: keep all errors, all traces over 1 s, and 1% of the rest.
>
> ```yaml
> tail_sampling:
>   decision_wait: 10s
>   policies:
>     - { name: errors, type: status_code, status_code: { status_codes: [ERROR] } }
>     - { name: slow, type: latency, latency: { threshold_ms: 1000 } }
>     - { name: rest, type: probabilistic, probabilistic: { sampling_percentage: 1 } }
> ```
>
> Critical detail: all spans of a trace must reach the same collector instance, so put a layer using the load-balancing exporter keyed by trace ID in front. Spans arriving after `decision_wait` may be lost or handled separately.
>
> **Follow-up:** *Does sampling distort metrics?* — Yes if derived from sampled spans. Generate RED metrics before sampling.

> [!question]- 38. What are exemplars, and what does clock skew do to traces?
> An exemplar is a sample trace ID attached to a metric observation, usually a histogram bucket. It lets you click from a latency spike straight to a real slow request.
>
> ```text
> http_request_duration_seconds_bucket{le="1.0"} 1823 # {trace_id="4bf92f35..."} 0.98 1730000000.0
> ```
>
> This is OpenMetrics syntax. In Prometheus, exemplar storage is a feature you have to enable, and the dashboard data source must be linked to the trace backend. They add no label cardinality. If the referenced trace was sampled away, the link leads nowhere.
>
> Clock skew: each host timestamps spans with its own clock. With skew, a child can appear to start before its parent or end after it, and apparent network time can be negative. Duration within one span is reliable; comparisons across hosts are only as good as time sync.
>
> Fix it with healthy NTP or chrony on all hosts and alert on offset. Some backends adjust skew visually, which can hide the problem.
>
> **Follow-up:** *How do you tell skew from real async work?* — Check whether the offset is consistent for every span from one particular host.

> [!question]- 39. Describe a log pipeline and how it handles backpressure.
> Application writes to stdout, a node agent or sidecar tails and enriches, an optional aggregation or queue tier buffers, the backend stores, and a UI queries.
>
> ```text
> app -> agent (Fluent Bit / Vector / Alloy) -> [Kafka] -> Loki or Elasticsearch -> Grafana / Kibana
> ```
>
> An agent decouples apps from backend availability and keeps connection counts low.
>
> When the backend slows, the agent buffers:
>
> - **Memory**: fast, limited, lost on restart
> - **Disk**: survives restarts, still finite
> - **Durable queue**: absorbs longer outages and allows replay, at added cost
>
> Once buffers are full, something gives: the agent pauses reading or drops. With file tailing, the app keeps writing and unread files are eventually rotated away. With a blocking pipe or log driver, the application itself can stall.
>
> So delivery is best effort unless designed and tested otherwise. Monitor dropped records, retries, buffer usage and ingestion lag. Audit logs need a stricter path than debug logs.
>
> Also note Promtail reached end of life on 2026-03-02; Grafana Alloy replaces it.
>
> **Follow-up:** *How do you protect against one noisy app?* — Per-source rate limits and quotas, and alerting on volume by service.

> [!question]- 40. Loki versus Elasticsearch: how do you choose?
> It depends on the query pattern. Elasticsearch or OpenSearch indexes content at ingest. Loki indexes only a small set of labels and scans the log text at query time.
>
> | | Elasticsearch | Loki |
> |---|---|---|
> | Ingest cost | High | Low |
> | Storage | Index plus data | Compressed chunks, tiny index |
> | Arbitrary search across everything | Fast | Slow, brute force |
> | "Logs of this service, last hour" | Fast | Fast |
>
> ```logql
> {namespace="checkout", app="api"} |= "connection timeout" | json | duration > 500ms
> ```
>
> Loki fits incident debugging where you already know the service. Elasticsearch fits security, forensics or search by an arbitrary value across the fleet.
>
> In Loki, keep labels bounded. A `user_id` label creates a huge number of tiny streams and hurts performance badly; put it in the line or in structured metadata. An experimental bloom-filter feature can speed up needle searches that filter on structured metadata.
>
> Elasticsearch gotchas: mapping explosion from dynamic fields, shard sizing and retention management.
>
> **Follow-up:** *How do you cut log cost?* — Drop debug noise, sample repetitive successes, shorten hot retention and archive to object storage.

## Scenario

> [!question]- 41. Prometheus is OOM-killed repeatedly. What do you do?
> Suspect cardinality, but confirm it.
>
> 1. Confirm the reason: pod status shows `OOMKilled`, and see when it started compared with deploys.
> 2. Look at series count over time:
>
> ```promql
> prometheus_tsdb_head_series
> topk(10, count by (__name__) ({__name__=~".+"}))
> topk(10, scrape_samples_post_metric_relabeling)
> ```
>
> 3. Or use the status endpoint, which is cheaper:
>
> ```bash
> curl http://localhost:9090/api/v1/status/tsdb
> ```
>
> A step change in one metric or target points to a new label. Flat series with high memory points to heavy queries, rules or churn. If it cannot stay up long enough to query, run `promtool tsdb analyze` on the data directory.
>
> 4. Mitigate: roll back the offending deploy, or drop the metric or label with `metric_relabel_configs`. Raise memory temporarily so WAL replay completes. Deleting the WAL is a last resort because it loses recent data.
>
> 5. Prevent: scrape limits, an alert on series growth, review of new labels, and separate instances or tenant limits for shared platforms. Also have an external check that alerts when Prometheus itself is down.

> [!question]- 42. Latency SLO alert fires for checkout. Walk through your investigation.
> Confirm impact first, then narrow from when to where to why.
>
> 1. **Scope**: which endpoints, regions, versions, customers? Is the error ratio affected too? Did traffic change?
> 2. **Change correlation**: deploys, config, feature flags, infrastructure changes near the start time. If a change lines up, roll it back first and analyse afterwards.
> 3. **Traces**: filter checkout in that window, sort by duration, compare a slow trace with a normal one. Look for one long span, many repeated calls (N+1), retries, or gaps with no child spans.
> 4. **Logs**: pull by trace ID from a slow trace. Timeouts, pool waits, lock waits.
> 5. **Resources**: USE on the suspected component: CPU throttling, memory and GC, connection pool saturation, database locks, downstream latency.
>
> Interpretation: all instances slow suggests a shared dependency; one instance suggests a node or pod problem; a gap before the database span suggests waiting for a connection.
>
> Then mitigate (rollback, scale, shed load, disable a feature), verify the SLI recovers, and record follow-ups such as a saturation alert or a missing span.

> [!question]- 43. Design SLO alerting for a 99.9% service.
> Use multi-window, multi-burn-rate alerts.
>
> | Burn rate | Long / short window | Budget spent | Error ratio | Action |
> |---|---|---|---|---|
> | 14.4 | 1h / 5m | 2% | 1.44% | Page |
> | 6 | 6h / 30m | 5% | 0.6% | Page |
> | 3 | 1d / 2h | 10% | 0.3% | Ticket |
> | 1 | 3d / 6h | 10% | 0.1% | Ticket |
>
> Threshold = budget fraction × (SLO window / long window). For the first: 0.02 × 720 / 1 = 14.4. The Google SRE Workbook's recommended-parameters table lists rows 1, 2 and 4; the 3x tier appears in the same chapter's example rules.
>
> ```yaml
> - alert: ErrorBudgetFastBurn
>   expr: |
>     (service:error_ratio:rate1h > 14.4 * 0.001 and service:error_ratio:rate5m > 14.4 * 0.001)
>     or
>     (service:error_ratio:rate6h > 6 * 0.001 and service:error_ratio:rate30m > 6 * 0.001)
>   labels: { severity: page }
> ```
>
> The long window shows the burn is significant; the short one shows it is still happening, so the alert clears soon after recovery. Both must be joined by `and` in one rule, not two separate alerts.
>
> I would add recording rules, a runbook, `promtool test rules`, and special handling for low traffic.

> [!question]- 44. An SLO alert on a low-traffic service keeps paging for single failures. What now?
> The ratio is statistically meaningless at low volume. At 10 requests an hour, one failure is 10% errors, a burn rate of 100 against a 99.9% SLO.
>
> Check first: how many requests are in each window, and how many failures triggered the page.
>
> Options, with trade-offs:
>
> 1. **Minimum traffic condition**, simple but hides real outages at night:
>
> ```promql
> service:error_ratio:rate1h > 0.0144
> and service:error_ratio:rate5m > 0.0144
> and sum by (service) (increase(http_requests_total[1h])) > 100
> ```
>
> 2. **Minimum failed count** instead of minimum traffic
> 3. **Synthetic probes** to create steady signal and catch total outages
> 4. **Aggregate** related small services into one SLO
> 5. **Lower the target or lengthen the window** to match what the service can really promise
> 6. **Ticket, not page**, if nobody needs to wake up
> 7. Client retries, if a single failure has no user impact
>
> Then prevent recurrence: when defining an SLO, check how many bad events the budget actually allows. If it is fewer than a handful per window, the SLO is not usable as a paging signal.

> [!question]- 45. Traces stop at a Kafka topic; the consumer shows up as separate traces. Fix it.
> The context is not crossing the message boundary.
>
> 1. Read a message from the topic and check its headers. Is `traceparent` there?
> 2. **Missing**: the producer does not inject. Check that the Kafka client is instrumented, that the SDK is initialised before the client is created, and that the client library version is supported. Check any relay such as a connector or stream processor that drops headers.
> 3. **Present**: the consumer does not extract, uses a different propagator, or loses context when handing work to another thread.
>
> Manual version:
>
> ```python
> headers = {}
> inject(headers)                       # producer
> producer.send(topic, value, headers=[(k, v.encode()) for k, v in headers.items()])
>
> ctx = extract({k: v.decode() for k, v in msg.headers or []})   # consumer
> with tracer.start_as_current_span("orders.process", context=ctx, kind=SpanKind.CONSUMER):
>     handle(msg)
> ```
>
> For batch consumption, use span links to each message's context rather than choosing one parent.
>
> Consider that long queue delays make very long traces, which tail sampling may cut off; links are cleaner there. Prevent regression with an integration test asserting that the trace ID survives the hop.

> [!question]- 46. Users report errors, but all dashboards are green. How do you investigate?
> Believe the users and find what the telemetry does not see.
>
> 1. Get specifics: time, endpoint, region, client, error text, a request ID.
> 2. Check where the SLI is measured. Requests failing at DNS, CDN, load balancer or TLS never reach server metrics. Compare edge logs with application counts.
> 3. Check aggregation: a global 0.1% can be 100% for one tenant, region or endpoint. Break down by label.
> 4. Check what counts as error: 200 with an error body, 429 or other 4xx caused by us, client timeouts where the server later succeeded.
> 5. Check latency: averages hide tails.
> 6. Check the data itself: `up == 0`, dropped targets, stale panels, a renamed metric that makes a ratio empty, gaps in ingestion.
> 7. Reproduce from outside with `curl -v` from the affected location.
>
> ```promql
> up == 0
> absent(http_requests_total{job="checkout"})
> ```
>
> Fix the incident, then fix the blind spot: move the SLI closer to the user, add synthetic probes and real-user monitoring, add per-region breakdowns, and alert on missing data.

> [!question]- 47. Logs from one service stopped appearing in the central system. Troubleshoot it.
> Walk the pipeline stage by stage.
>
> 1. **Application**: is it writing anything? `kubectl logs <pod>`. Check log level, whether it now logs to a file, and buffered stdout.
> 2. **Agent**: is it running on that node? Check its own logs for parse errors, permission problems, excluded namespaces, retries.
> 3. **Agent metrics**: records in versus out, dropped, buffer full.
> 4. **Transport**: network policy, TLS certificate, credentials, DNS.
> 5. **Backend**: rejected writes, such as rate limits (429), out-of-order or too-old entries, mapping conflicts in Elasticsearch, too many streams in Loki, full disk.
> 6. **Query**: did a label or index name change? Is the time range right? A wrong timestamp parse or timezone places logs in the past or future.
>
> Where it stops tells you the cause: visible locally but agent input is zero means a tailing or discovery problem; output errors mean transport or backend.
>
> Recovery may be possible from node files if they have not rotated. Prevent with an alert on per-service log volume dropping to zero and on agent drop counters.

> [!question]- 48. Tracing costs doubled and engineering wants a cut without losing debugging value. What do you do?
> Measure where the volume comes from before cutting.
>
> 1. Break down spans by service, operation and size. Usually health checks, very chatty database or cache spans, loops and a few huge attributes dominate.
> 2. Cheap wins: filter health and readiness endpoints, disable noisy auto-instrumentations, trim large attributes, find a recent change that added spans.
> 3. Sampling: move from keep-most to tail sampling that keeps all errors and slow traces plus a small share of normal ones. Add per-service rate limits.
> 4. Generate request metrics **before** sampling, so dashboards and SLOs stay accurate.
> 5. Shorten retention for ordinary traces.
>
> Account for tail sampling costs: collectors need memory to buffer traces, traffic to them does not shrink, and all spans of one trace must reach the same instance. If the bill is mainly application or network overhead, head sampling helps more.
>
> Verify: compare stored volume, check that known error traces are still present, watch collector dropped-span metrics, and confirm that exemplar links still resolve often enough.

> [!question]- 49. A service wants a 99.99% SLO but depends on a 99.9% service and a 99.95% database. What do you say?
> With hard serial dependencies and independent failures, the ceiling is the product:
>
> ```text
> 0.999 * 0.9995 ≈ 0.9985  ->  about 99.85%
> ```
>
> That is roughly 65 minutes of budget a month before counting the service's own failures, while 99.99% allows 4.3 minutes. The target is not achievable with this design.
>
> Options:
>
> - Make the dependency soft: cache, fallback response, default value, queue the work for later
> - Add redundancy: replicas or a second provider, remembering that correlated failures reduce the benefit
> - Timeouts, bounded retries with backoff and circuit breakers so a slow dependency does not sink you
> - Define different SLOs per user journey: reads at a higher target than writes
> - Lower the target to what users need
>
> Also check what was measured: a dependency's published SLA is not its real performance, which may be much better or worse. Use history.
>
> Then verify fallbacks with fault injection; an untested fallback should not be counted. And ask what 99.99% would cost, since it needs automated failover rather than a human response.

> [!question]- 50. You inherit 38-panel dashboards and hundreds of noisy alerts. How do you fix the monitoring?
> Start from what users need and what on-call actually uses, not from the existing list.
>
> 1. **Inventory**: alert firing history, how often action was taken, dashboard views, rules that reference metrics that no longer exist.
> 2. **Define two or three SLOs** per critical service, agreed with its owners.
> 3. **Add burn-rate alerts** and run them in parallel with the old ones for a few weeks, comparing against real incidents.
> 4. **Prune**: delete or downgrade alerts with no action. Keep cause alerts for disk, certificates and quotas.
> 5. **Restructure dashboards**: one health page (RED, about six panels), linked dependency and saturation pages (USE), capacity separately. Aggregate per-pod panels and drill down.
> 6. **Make them usable**: thresholds, percentage of limits, deploy markers, templated links and runbooks on every page.
> 7. **Keep it healthy**: everything as code with owners and review, `promtool check rules` and `promtool test rules` in CI, a regular alert review, and a post-incident question: did monitoring detect it, and did it help?
>
> Measure success with pages per shift, share of actionable pages, time to detect, and incidents first reported by customers.
