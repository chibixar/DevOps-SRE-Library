# Deep Dive: OpenTelemetry Architecture

## The SDK/API Separation

OpenTelemetry deliberately splits instrumentation into two layers: the **API** (the set of interfaces application/library code calls — `tracer.start_span()`, `meter.create_counter()`) and the **SDK** (the concrete implementation that actually processes, batches, and exports telemetry).

```
Application code
   -> depends on: OTel API (interfaces only, no behavior)
Runtime wiring (main()/bootstrap code)
   -> configures: OTel SDK (the actual implementation, exporters, processors)
```

**Why this separation matters:**

| Who | Depends on | Effect |
|---|---|---|
| Library author (a database driver, an HTTP client library) | API only — stable interfaces with effectively no behavior of their own if no SDK is ever registered | Calling a span method with no SDK configured is a safe no-op, not an error |
| Application that uses the library | Pulls in and configures a concrete SDK | The only place exporters and sampling behavior are chosen |

> **Key insight:** a library can ship OTel instrumentation without forcing every consumer to adopt a specific backend, a specific exporter, or even OpenTelemetry's runtime behavior at all — instrumentation is inert until an application opts into a configured SDK.

**Gotcha:** conflating the API and SDK (importing SDK-specific types directly in library code, rather than only the API's interfaces) silently reintroduces the vendor/backend coupling OTel was designed to eliminate.

- **Effect** — a library that imports a specific SDK implementation couples every consumer of that library to that SDK's dependency footprint and configuration requirements.
- **Why it's easy to miss** — "OpenTelemetry" appears in the import path either way.

---

## The Collector: Receivers, Processors, Exporters

The Collector is a standalone, vendor-agnostic process (or sidecar, or DaemonSet) that receives telemetry over a wire protocol (OTLP), transforms it, and routes it to one or more backends — moving backend-specific configuration out of application code entirely.

```
receivers (ingest telemetry)  ->  processors (transform/filter/batch)  ->  exporters (send to backends)
```

```yaml
receivers:
  otlp:
    protocols: { grpc: { endpoint: "0.0.0.0:4317" }, http: { endpoint: "0.0.0.0:4318" } }

processors:
  batch: {}
  probabilistic_sampler:
    sampling_percentage: 15
  resource:
    attributes:
      - key: deployment.environment
        value: production
        action: upsert

exporters:
  prometheusremotewrite:
    endpoint: "http://mimir:9009/api/v1/push"
  otlp_grpc/tempo:           # `otlp` is a deprecated alias of `otlp_grpc`
    endpoint: "tempo:4317"
    tls: { insecure: true }

service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch, resource]
      exporters: [prometheusremotewrite]
    traces:
      receivers: [otlp]
      processors: [probabilistic_sampler, resource, batch]
      exporters: [otlp_grpc/tempo]
```

Each pipeline (`metrics`, `traces`, `logs`) is configured independently — a signal can flow through a different processor chain and land on a completely different backend without the application or its instrumentation needing any awareness of that routing. Migrating backends (swapping `prometheusremotewrite` for a different metrics backend, or adding a second exporter to dual-write during a migration) is purely a Collector config change.

**Why this matters:** the Collector is what makes "vendor-neutral instrumentation" actually operationally real, not just theoretically possible.

| | Without a Collector | With a Collector |
|---|---|---|
| What each application must know | Direct network access to, and direct configuration for, every backend it exports to | Exactly one thing — the Collector's OTLP endpoint |
| Where backend concerns live (authentication, protocol translation, retry/backoff behavior, fan-out) | Duplicated across every instrumented service | One centrally-managed piece of infrastructure |

---

## Auto-Instrumentation vs Manual Instrumentation

| | Auto-instrumentation | Manual instrumentation |
|---|---|---|
| Setup effort | Minimal — typically an agent/library attached at startup (a Java agent jar, a Python `opentelemetry-instrument` wrapper) that patches known frameworks automatically | Requires explicit code changes — wrapping specific functions/handlers with span creation |
| Coverage | Covers well-known frameworks/libraries the auto-instrumentation package recognizes (common HTTP servers, DB drivers, RPC frameworks) | Covers exactly what's deliberately instrumented — including business-logic-specific spans auto-instrumentation can never know to create |
| Span/attribute quality | Generic — framework-level detail (HTTP method, route, status code) | Can include business-meaningful detail (which specific workflow step, which customer tier, domain-specific state) |
| Maintenance | Low — upgrades with the instrumentation library | Higher — spans must be kept in sync with code changes as the codebase evolves |

**Why this matters:**

- **Auto-instrumentation is the correct default** for broad baseline coverage — every HTTP call, every DB query gets a span with near-zero engineering effort.
- **Its blind spot** — it cannot see inside business logic it doesn't recognize; the *most* interesting spans for debugging an actual production issue (a specific pricing calculation step, a specific multi-stage order-fulfillment workflow) are usually the manually-instrumented ones.
- **Auto-only result** — broad but shallow traces: good enough to localize "which service/DB call was slow," insufficient to answer "which business logic branch inside that service was slow and why."

> **Key insight:** the two are complementary, not substitutes.

---

## Unifying Three Historically Separate Ecosystems

**Before OpenTelemetry**, metrics, traces, and logs each had largely independent instrumentation ecosystems and client libraries:

- A Prometheus client library for metrics, a separate OpenTracing/OpenCensus-era SDK for traces, yet another logging framework.
- Full observability for a service meant integrating three unrelated SDKs, each with its own configuration, versioning, and failure modes.
- No built-in mechanism to correlate them — manually propagating a trace ID into log lines, for example, had to be wired by hand in each codebase.

**With OpenTelemetry**, a single SDK generates all three signal types with shared context propagation built in by construction:

- A span's trace ID is automatically available to attach to log lines emitted during that span's lifetime.
- Resource attributes (service name, environment, version) are attached consistently across all three signal types from one configuration point, rather than separately configured (and kept in sync) in three unrelated libraries.

**Gotcha:** OTel's logs support is the newest and historically least mature of the three signals.

- **Common reality** — many existing systems still emit logs through a separate, pre-existing logging framework (structlog, Log4j, a cloud provider's native logging agent) rather than the OTel logs SDK directly, using only an OTel-aware log *processor/exporter* to pick up and forward those existing log lines with trace-context correlation attached.
- **Overstatement to avoid** — treating "logs" as fully unified under OTel in the same mature sense as metrics and traces, for an arbitrary existing codebase.
- **Action** — verify the actual maturity of the logs signal for a given language SDK before assuming full parity.

---

## Worked Example: One Collector, Two Backends, Zero Application Changes

A team runs a checkout service instrumented once with the OTel SDK, exporting OTLP to a single gateway Collector (tail sampling needs every span of a trace in one instance, so a per-service sidecar cannot do it; with several replicas, put a tier that routes by trace ID in front). The requirement: send metrics to Prometheus-compatible storage and traces to a tracing backend, with trace sampling applied before export to control cost — all without touching the application.

```yaml
receivers:
  otlp:
    protocols: { grpc: { endpoint: "0.0.0.0:4317" } }

processors:
  batch:
    timeout: 5s
    send_batch_size: 1000
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: keep-all-errors
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: sample-rest
        type: probabilistic
        probabilistic: { sampling_percentage: 5 }

exporters:
  prometheusremotewrite:
    endpoint: "http://mimir:9009/api/v1/push"
  otlp_grpc/jaeger:
    endpoint: "jaeger-collector:4317"
    tls: { insecure: true }

service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [prometheusremotewrite]
    traces:
      receivers: [otlp]
      processors: [tail_sampling, batch]
      exporters: [otlp_grpc/jaeger]
```

- **What the application knows** — it never references Mimir, Jaeger, sampling percentages, or batching behavior; it only emits OTLP to the Collector endpoint.
- **Six months later** — when the team migrates from Jaeger to a different tracing backend, the only change required is the `otlp_grpc/jaeger` exporter block in this Collector config.
- **Application impact** — none; redeployed with zero code or instrumentation changes.

> **Key insight:** this is precisely the vendor-neutrality guarantee the API/SDK/Collector architecture was designed to provide.
