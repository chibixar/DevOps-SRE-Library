# Deep Dive: Schema Evolution & Schema Registry

## Why Streaming Makes Schema Management Harder Than a Synchronous API

| | Synchronous API (REST, gRPC) | Event stream |
|---|---|---|
| Deployment of both sides | Usually within a relatively tight window of each other | Decoupled — a consumer written six months ago and never redeployed may read today's message a week from now |
| Breaking change surfaces | Immediately and visibly — the client calling a breaking-changed endpoint fails | No opportunity to negotiate at read time — no synchronous handshake |
| Feedback to the producer | Error returned to the caller | None — no error if the consumer can't understand the payload |
| Team coordination | Often the same release train, or talking during the same incident window | Producer has no idea which consumer versions exist or when they'll next deploy |

**Why this matters:** a change caught immediately in a synchronous API (the caller gets a 400, someone notices in minutes) can instead silently corrupt or crash a consumer days or weeks after the producer's change shipped.

- **Symptom location** — the failure surfaces far from the change that caused it.

> **Key insight:** schema compatibility enforcement *before* publish is the only point where this class of bug can realistically be caught.

---

## What a Schema Registry Actually Does

A Schema Registry (Confluent Schema Registry is the common reference implementation, but the pattern is vendor-neutral) is a separate service that:

- **Stores** versioned schema definitions for topics.
- **Assigns** each registered schema a unique ID.
- **Enforces** — critically — a configured **compatibility mode** at registration time, rejecting a new schema version outright if it would violate that mode against the existing registered version(s).

```
Producer workflow:
1. Producer has a new message to send, with schema version N+1
2. Producer calls the registry: "register this schema for topic order-events"
3. Registry checks: is N+1 compatible with N (per the topic's configured compatibility mode)?
   - If yes: registry assigns a schema ID, accepts it
   - If no: registry REJECTS the registration — the producer's publish attempt fails
             BEFORE the incompatible message ever reaches the topic
4. Producer serializes the message, prefixing it with the schema ID (not the full schema)
5. Consumer reads the message, extracts the schema ID, fetches the FULL schema from the
   registry (cached locally after first fetch), deserializes using that schema
```

```bash
# Confluent Schema Registry REST API — checking compatibility before registering
curl -X POST -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data '{"schema": "{...new Avro schema JSON...}"}' \
  http://schema-registry:8081/compatibility/subjects/order-events-value/versions/latest
# Returns: {"is_compatible": false} — registration would be rejected
```

**Gotcha:** prefixing messages with a schema **ID** (a small integer) rather than embedding the full schema text in every message is a meaningful, often-missed design detail.

| Approach | Per-message overhead |
|---|---|
| Full schema embedded per message (as raw JSON Schema docs sometimes do) | Significant at high throughput |
| 4-byte schema ID + registry-side cache (fetched once per schema ID, not once per message) | Negligible |

- Part of why Avro/Protobuf + a registry is the standard high-throughput pattern rather than embedding JSON Schema inline.

---

## Compatibility Modes: What Each Actually Permits

| Mode | Consumers that must keep working | Permitted changes | Forbidden changes |
|---|---|---|---|
| **Backward** | New-schema consumers reading OLD data | Add optional fields (with a default), remove any field (the new reader ignores it) | Add a field without a default |
| **Forward** | Old-schema consumers reading NEW data | Remove optional fields, add fields (consumers ignore unknown fields) | Remove a field the old schema declares without a default |
| **Full** | Both directions simultaneously | Only changes satisfying both Backward AND Forward (effectively: only add/remove fields that have defaults, never touch required fields) | Anything that breaks either direction |

**Why "backward" is the most commonly chosen default — a deliberate trade-off, not an accident:**

- **Rollout order it protects** — consumers upgrade first, then producers. A new reader can decode all the old data, so a consumer can rewind to the beginning of the topic with the new schema (Confluent's stated reason for the default).
- **Forward compatibility** — protects the opposite order: producers upgrade first and not-yet-upgraded consumers keep reading the new data. Relevant where consumer teams lag behind the producer team.

---

## Avro/Protobuf vs Raw JSON

Raw JSON has no schema enforcement mechanism of its own — any producer can publish any JSON shape, and a consumer discovers an incompatibility only at runtime, typically as a `KeyError`/`null`-field bug, not a clean registry-level rejection. Avro and Protobuf are both binary, schema-first serialization formats designed to pair with a registry:

```json
// Avro schema for order-events — the registry stores and versions exactly this
{
  "type": "record",
  "name": "OrderEvent",
  "fields": [
    {"name": "order_id", "type": "string"},
    {"name": "customer_id", "type": "string"},
    {"name": "amount_cents", "type": "long"},
    {"name": "currency", "type": "string", "default": "USD"}
  ]
}
```

**Gotcha:** for **full** compatibility Avro requires a **default value** on any field you add or remove: backward needs it on added fields, forward on removed ones.

- **Rule** — a field added without a default is, by Avro's own compatibility algorithm, *never* backward-compatible, however "obviously safe" it looks to the engineer.
- **Why** — an old-schema producer's data has no value to supply for that field when a new consumer reads it, and there's no default to fall back to.
- **Symptom** — frequent registry rejections that confuse engineers expecting "just adding a new field" to always be safe. It's only safe if a default is specified.

---

## Worked Example: A Forward-Incompatible Change Caught Before Publish

**Scenario:** the `order-events` topic has a registered Avro schema (version 3) with a required field `shipping_address` (no default, type `string`).

- A developer believes the field is unused by any consumer anymore (shipping has moved to a separate service).
- They open a PR removing `shipping_address` entirely from the producer's schema and ship it as version 4.

```
Producer deploy pipeline, schema registration step:
$ curl -X POST .../subjects/order-events-value/versions \
    --data '{"schema": "{...version 4, no shipping_address field...}"}'

Response: HTTP 409 Conflict
{
  "error_code": 409,
  "message": "Schema being registered is incompatible with an earlier schema;
              details: READER_FIELD_MISSING_DEFAULT_VALUE: field shipping_address
              in the old schema has no default and is missing in the new schema"
}
```

**What the registry checked** (topic compatibility mode `FULL`; plain `BACKWARD` would have **accepted** this removal):

1. Question — "would a consumer still running version 3's reader schema be able to read a message produced under version 4?"
2. Answer — no. A consumer expecting `shipping_address` to always be present (no default defined, not nullable) would hit a deserialization failure on every message produced under the new schema — for every consumer not yet redeployed to tolerate its absence.
3. Exposure — three downstream consumer teams were still running version-3-compatible readers, none notified of the planned removal: a fulfillment-tracking service, an analytics pipeline, and an audit-log archiver.
4. Outcome — registration rejected outright; the CI/CD pipeline's schema-registration step fails, blocking the deploy before a single incompatible message reaches the topic.

**The corrected rollout:**

1. Add a default (`"default": ""`, keeping type `string`) in a fully compatible version 4 release.
2. Let all consumers deploy updates that no longer depend on reading the field.
3. Confirm via consumer-side metrics/logs that no consumer still reads it.
4. Only then (a later version 5) remove the field — it passes `FULL` against version 4, and no consumer still runs version 3.

**Why this matters for an interview:** "the schema registry caught it" is a stronger, more concrete answer than an abstract "we use a registry for schema governance".

- **Mechanism** — a compatibility-mode check performed synchronously at registration time, before the producer can publish.
- **Effect** — what would otherwise be a multi-team incident discovered via downstream consumer error logs becomes a blocked CI step with an explicit, actionable error message.

Cross-reference: `11-security/deep-dives/supply-chain-security-sbom-signing.deep-dive.md` for the adjacent pattern of enforcing a contract/artifact check as a hard gate in a pipeline rather than relying on downstream detection.
