# Deep Dive: Kafka Security Hardening

Kafka ships **open by default**: a stock broker listens on `PLAINTEXT://:9092`, authenticates
nobody, authorises everything. Hardening means stacking four independent layers — transport
encryption, authentication, authorisation, and resource quotas — each of which can be enabled
without the others. For the general models see `11-security` (TLS, PKI) and `18-identity-access`
(principals, RBAC); this file covers the Kafka-specific mechanics.

---

## The Four Layers

```
                 +-------------------------------------------------+
   client  --->  | 1. TRANSPORT   TLS: is the wire encrypted?       |
                 |                security.protocol                 |
                 +-------------------------------------------------+
                 | 2. AUTHN       Who are you?                      |
                 |                mTLS cert DN  |  SASL mechanism   |
                 |                -> KafkaPrincipal "User:alice"    |
                 +-------------------------------------------------+
                 | 3. AUTHZ       May User:alice do X on Y?         |
                 |                Authorizer + ACLs                 |
                 +-------------------------------------------------+
                 | 4. QUOTAS      How much may User:alice consume?  |
                 |                byte rate / request percentage    |
                 +-------------------------------------------------+
                 |     BROKER: log segments on disk (layer 5:       |
                 |     encryption at rest — NOT a Kafka feature)    |
                 +-------------------------------------------------+
```

- **Layers are orthogonal** — you can run SASL over PLAINTEXT (authenticated but unencrypted),
  or TLS with no client auth (encrypted but anonymous). Both are real deployments and both are
  usually mistakes.
- **Authentication produces a `KafkaPrincipal`** — a `(type, name)` pair, almost always
  `User:<something>`. Everything in layer 3 and 4 keys off that string.
- **Anonymous is a real principal** — an unauthenticated connection on a `PLAINTEXT` listener
  gets `User:ANONYMOUS`, which ACLs can match. This is occasionally useful during migration.

**Gotcha:** enabling TLS does **not** enable authentication. `ssl.client.auth` defaults to
`none`, so an `SSL://` listener encrypts the wire and then hands the connection
`User:ANONYMOUS`. Teams routinely ship "secured" clusters that are encrypted and wide open.

---

## The `security.protocol` Matrix

| `security.protocol` | Wire encrypted | Authenticated by | Typical use |
|---|---|---|---|
| `PLAINTEXT` | No | Nobody (`User:ANONYMOUS`) | Dev only; inter-broker on a fully isolated network |
| `SSL` | Yes | mTLS cert DN, **only if** `ssl.client.auth=required` | Service-to-service where certs already exist |
| `SASL_PLAINTEXT` | **No** | SASL mechanism | Kerberos on a trusted LAN; **never** with `PLAIN` |
| `SASL_SSL` | Yes | SASL mechanism | **The default recommendation** for production |

> **Key insight:** `SASL_PLAINTEXT` + `PLAIN` sends the password in cleartext on the wire. The
> mechanism being named `PLAIN` and the protocol being named `PLAINTEXT` are independent facts,
> and combining them is the single most common catastrophic Kafka misconfiguration.

A broker can expose several listeners at once, each with its own protocol — this is the
mechanism that makes a zero-downtime migration possible.

```properties
listeners=INTERNAL://0.0.0.0:9092,EXTERNAL://0.0.0.0:9093,CONTROLLER://0.0.0.0:9094
advertised.listeners=INTERNAL://b1.internal:9092,EXTERNAL://kafka.example.com:9093
listener.security.protocol.map=INTERNAL:SASL_SSL,EXTERNAL:SASL_SSL,CONTROLLER:SASL_SSL
inter.broker.listener.name=INTERNAL
controller.listener.names=CONTROLLER
```

**Gotcha:** `advertised.listeners` is what clients actually connect to after bootstrap. If it
advertises an internal DNS name that external clients cannot resolve, bootstrap succeeds and
every subsequent produce/fetch fails with `TimeoutException` — a failure that looks like a
network problem and is actually a one-line config error.

---

## TLS: Keystores, Truststores, Hostname Verification

| Store | Contains | Who needs it |
|---|---|---|
| **Keystore** | This node's private key + its signed cert | Broker always; client only for mTLS |
| **Truststore** | CA cert(s) used to validate the *peer* | Client always; broker only for mTLS |

```bash
# 1. Broker key + CSR
keytool -genkey -keystore broker1.keystore.jks -alias broker1 -keyalg RSA -keysize 4096 \
  -validity 365 -storepass "$KS_PASS" -keypass "$KEY_PASS" \
  -dname "CN=b1.internal,OU=platform,O=Example,L=Berlin,C=DE" \
  -ext "SAN=dns:b1.internal,dns:kafka.example.com"

keytool -certreq -keystore broker1.keystore.jks -alias broker1 -file b1.csr -storepass "$KS_PASS" \
  -ext "SAN=dns:b1.internal,dns:kafka.example.com"    # repeat it: the CSR does not inherit it, and the CA must copy it

# 2. Sign with the internal CA, then import CA + signed cert (CA FIRST, order matters)
keytool -import -keystore broker1.keystore.jks -alias CARoot -file ca-cert -storepass "$KS_PASS" -noprompt
keytool -import -keystore broker1.keystore.jks -alias broker1 -file b1-signed.crt -storepass "$KS_PASS"

# 3. Truststore: just the CA
keytool -import -keystore client.truststore.jks -alias CARoot -file ca-cert -storepass "$TS_PASS" -noprompt
```

```properties
ssl.keystore.location=/etc/kafka/ssl/broker1.keystore.jks
ssl.keystore.password=${KS_PASS}
ssl.key.password=${KEY_PASS}
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.truststore.password=${TS_PASS}
ssl.client.auth=required
ssl.enabled.protocols=TLSv1.3,TLSv1.2
ssl.endpoint.identification.algorithm=https
```

- **`ssl.endpoint.identification.algorithm=https`** — the default since 2.0. Verifies the
  broker's advertised hostname against the cert SAN. Setting it to an empty string disables
  hostname verification and reopens MITM.
- **SANs, not CN** — modern TLS stacks ignore `CN` for hostname matching. A cert with the right
  `CN` and no `SAN` fails verification.
- **`ssl.keystore.type=PEM`** (2.7+) lets you supply `ssl.keystore.key` / `ssl.keystore.certificate.chain`
  inline, which removes JKS handling from Kubernetes secret workflows entirely.

**Gotcha:** certificate expiry is a cluster-wide simultaneous outage. All brokers are typically
issued on the same day with the same validity, so they expire on the same day. Alert on
`kafka.server:type=socket-server-metrics` failed auth rate **and** on cert `notAfter` from a
separate exporter — the broker itself will not warn you.

---

## SASL Mechanisms

| Mechanism | Credential | Stored where | Rotation | Fits when |
|---|---|---|---|---|
| `PLAIN` | username/password | **Static JAAS file on each broker** | Broker restart/roll | Never, except as a bootstrap step. No per-user add without a roll |
| `SCRAM-SHA-256` / `SCRAM-SHA-512` | salted password hash | Cluster metadata (KRaft) / ZK (legacy) | **Live, no restart** | Default choice when there is no corporate IdP |
| `GSSAPI` (Kerberos) | keytab + principal | KDC | KDC-managed | Existing AD/Kerberos estate; strongest enterprise integration |
| `OAUTHBEARER` | JWT from an OIDC IdP | External IdP | Token TTL (minutes) | Cloud-native estates with an existing IdP; short-lived creds |

```properties
# Broker: enable mechanisms per listener
sasl.enabled.mechanisms=SCRAM-SHA-512
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
listener.name.external.scram-sha-512.sasl.jaas.config=\
  org.apache.kafka.common.security.scram.ScramLoginModule required \
  username="kafka-broker" password="${BROKER_PASS}";
```

```bash
# SCRAM credentials live in the cluster, not in a file — add a user with no restart
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-name payments-producer \
  --add-config 'SCRAM-SHA-512=[iterations=8192,password=<secret>]'

kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --describe --entity-type users --entity-name payments-producer
# SCRAM credential configs for user-principal 'payments-producer' are
#   SCRAM-SHA-512=salt=...,stored_key=...,server_key=...,iterations=8192

# KRaft bootstrap chicken-and-egg: seed the first SCRAM user at format time
kafka-storage.sh format -t "$CLUSTER_ID" -c server.properties \
  --add-scram 'SCRAM-SHA-512=[name=admin,password=<secret>]'
```

```properties
# Client (SCRAM over TLS)
security.protocol=SASL_SSL
sasl.mechanism=SCRAM-SHA-512
sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required \
  username="payments-producer" password="<secret>";
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.truststore.password=${TS_PASS}
```

**Gotcha:** `SCRAM` credentials created while the cluster ran on ZooKeeper live in ZK znodes.
The in-place ZK→KRaft migration copies them into the metadata log, but moving to a freshly built
KRaft cluster (mirroring data across) does not: recreate every user there, or all clients fail
authentication at cutover.

---

## Principal Extraction from a Certificate DN

With mTLS, the default principal is the **entire** subject DN, in RFC2253 form:

```
Cert subject: CN=payments-producer, OU=platform, O=Example, L=Berlin, C=DE
Default principal: User:CN=payments-producer,OU=platform,O=Example,L=Berlin,C=DE
```

Writing ACLs against a full DN is brittle — reissuing a cert with `OU=payments` instead of
`OU=platform` silently invalidates every ACL. Map it down with `ssl.principal.mapping.rules`
(KIP-371):

```properties
ssl.principal.mapping.rules=RULE:^CN=([^,]+),OU=platform.*$/$1/L,RULE:^CN=([^,]+).*$/$1/,DEFAULT
```

| Token | Meaning |
|---|---|
| `RULE:^pattern$/replacement/` | Regex over the DN; first matching rule wins |
| `/L` suffix | Lowercase the result (`/U` uppercases) |
| `DEFAULT` | Fall back to the full DN if no rule matched |

```bash
# Verify what the broker actually derived — the authorizer log prints the principal
grep "Principal = User:" /var/log/kafka/kafka-authorizer.log | tail -5
# Principal = User:payments-producer is Allowed Operation = Write from host = 10.2.4.19
#   on resource = Topic:LITERAL:payments.events for request = Produce with resourceRefCount = 1
```

**Gotcha:** rule order matters and there is no validation. A broad rule placed first shadows
every later rule, and the only symptom is `TopicAuthorizationException` on clients whose certs
you believe are correct. Always confirm the derived principal in the authorizer log before
writing ACLs.

---

## Authorization: The ACL Model

An ACL binding is a 7-tuple:

```
(principal, host, operation, permissionType, resourceType, resourceName, patternType)
 User:alice    *     Write        ALLOW           TOPIC       payments.*      PREFIXED
```

| Resource type | Operations that matter | Needed by |
|---|---|---|
| `Topic` | `Read`, `Write`, `Describe`, `Create`, `Delete`, `Alter`, `DescribeConfigs` | Producers, consumers |
| `Group` | `Read`, `Describe`, `Delete` | Any consumer in a group |
| `Cluster` | `ClusterAction`, `Create`, `Alter`, `Describe`, `IdempotentWrite` | Brokers, admins |
| `TransactionalId` | `Write`, `Describe` | Transactional producers, Streams EOS |
| `DelegationToken` | `Describe` | Token-based clients |

```bash
# Producer: Write on the topic. (Describe is implicitly granted by Write.)
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:payments-producer \
  --operation Write --topic payments.events

# Consumer: Read on the topic AND Read on the consumer group — both are required
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:ledger-consumer \
  --operation Read --topic payments.events --group ledger-service

# Prefixed grant for a whole domain
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:payments-producer \
  --operation Write --resource-pattern-type prefixed --topic payments.

# Transactional producer / Kafka Streams EOS
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --add --allow-principal User:settlement-streams \
  --operation Write --operation Describe --transactional-id settlement- \
  --resource-pattern-type prefixed

kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties --list --topic payments.events
```

```properties
# KRaft
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
# ZooKeeper-era equivalent: kafka.security.authorizer.AclAuthorizer

allow.everyone.if.no.acl.found=false
super.users=User:admin;User:kafka-broker
```

- **`Describe` is implied** — granting `Read`, `Write`, `Alter` or `Delete` on a resource
  implicitly grants `Describe`. `DescribeConfigs` is implied by `AlterConfigs`.
- **`DENY` beats `ALLOW`** — evaluation is: if any matching DENY exists, deny; else if any
  matching ALLOW exists, allow; else fall through to `allow.everyone.if.no.acl.found`.
- **Consumers need two grants** — forgetting `--group` is the most frequent ACL bug and surfaces
  as `GroupAuthorizationException`, not a topic error.
- **`super.users` bypasses the authorizer entirely** — no ACL check, no audit trail of a denial.
  Keep it to the broker principal and a break-glass admin.

> **Key insight:** `allow.everyone.if.no.acl.found=true` is the "safe migration" setting that
> becomes permanent. It means *a resource with zero ACLs is world-open* — so adding your first
> ACL to a topic instantly locks out every client that previously used it. Teams flip it to
> `true` to stop the breakage and never flip it back, leaving a cluster where authorization
> exists only for topics someone remembered to protect.

**Gotcha:** ACL changes propagate to brokers asynchronously (via the metadata log under KRaft,
ZK watches before that). A client retried immediately after `kafka-acls.sh --add` can still be
denied for a second or two. Automation that adds an ACL and asserts access in the next line
is flaky by construction.

---

## Quotas as a Noisy-Neighbour Control

Quotas are enforcement, not authorization: they throttle a principal that is *allowed* to do
something but is doing too much of it.

| Quota config | Unit | Controls |
|---|---|---|
| `producer_byte_rate` | bytes/sec/broker | Inbound produce bandwidth |
| `consumer_byte_rate` | bytes/sec/broker | Outbound fetch bandwidth |
| `request_percentage` | % of one thread's time (I/O and network threads) | CPU share (metadata storms, tiny requests) |
| `controller_mutation_rate` | topic-partition mutations/sec | Runaway topic/partition creation |

```bash
# 20 MB/s produce, 50 MB/s consume, 200% request time (i.e. 2 full threads)
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-name batch-loader \
  --add-config 'producer_byte_rate=20971520,consumer_byte_rate=52428800,request_percentage=200'

# Cluster-wide default for everyone without a specific quota
kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --alter --entity-type users --entity-default --add-config 'producer_byte_rate=10485760'

kafka-configs.sh --bootstrap-server b1:9093 --command-config admin.properties \
  --describe --entity-type users --entity-name batch-loader
```

- **Quotas are per-broker, not cluster-wide** — a 20 MB/s quota on a 6-broker cluster permits up
  to 120 MB/s aggregate. Divide by broker count when sizing.
- **Enforcement is by delayed response**, not by error. The broker holds the response in a purgatory
  queue; the client sees latency, not a failure. Watch client `produce-throttle-time-avg` and
  `fetch-throttle-time-avg`, which are otherwise invisible symptoms.
- **`request_percentage` is the one that saves you** — byte quotas do nothing against a client
  issuing 50,000 metadata requests/sec, which is the actual shape of most noisy-neighbour
  incidents.

**Gotcha:** `request_percentage=100` means one full thread, not 100% of the broker. Total capacity is
`(num.io.threads + num.network.threads) × 100`%: with 16 I/O and 8 network threads, 2400. Setting
`request_percentage=100` believing it is "unlimited" limits the client group to 1/24 of that.

---

## Encryption at Rest and Audit Logging

**Kafka has no native encryption at rest.** The options, in order of common use:

| Approach | Protects against | Cost | Note |
|---|---|---|---|
| Volume encryption (LUKS/dm-crypt, EBS/PD encryption) | Disk theft, decommissioned media | ~0 | **Default answer.** Transparent; preserves zero-copy |
| Filesystem-level (fscrypt) | Same, per-directory | ~0 | Rarely worth the complexity over volume-level |
| Application-level envelope encryption | Broker compromise, insider read of log segments | High — breaks compaction keys if keys are encrypted, breaks zero-copy, kills compression ratio | Only where regulation requires the broker to be untrusted |

- **Volume encryption does not protect against a compromised broker** — the broker reads
  plaintext from the mounted filesystem. If the threat model is "operator must not read
  payloads," only application-level encryption works.
- **Encrypt values, never keys** — encrypting keys destroys partitioning determinism and log
  compaction (see `log-compaction-internals.deep-dive.md`).

Audit logging is likewise not a first-class feature: the authorizer writes to a dedicated log4j
logger that ships at `INFO`, which records denials; allowed decisions are logged at `DEBUG`.

```properties
# log4j.properties (3.x syntax; 4.x uses log4j2.yaml) — raise to DEBUG to capture ALLOWED decisions too
log4j.logger.kafka.authorizer.logger=DEBUG, authorizerAppender
log4j.additivity.kafka.authorizer.logger=false
```

```
Principal = User:ledger-consumer is Allowed Operation = Read from host = 10.2.7.33
  on resource = Topic:LITERAL:payments.events for request = Fetch with resourceRefCount = 1
Principal = User:rogue-app is Denied Operation = Write from host = 10.2.9.4
  on resource = Topic:LITERAL:payments.events for request = Produce with resourceRefCount = 1
```

**Gotcha:** `DEBUG` on the authorizer logger emits a line **per authorized request**, not per
connection. On a 50,000 req/s broker that is 50,000 log lines/second — enough to fill the disk
and take the broker offline. Audit the denials at `INFO` continuously; enable `DEBUG` only in
bounded windows, and never without checking the log volume first.

---

## Worked Example: PLAINTEXT → SASL_SSL With Zero Downtime

**Starting state:** 6 brokers, one listener `PLAINTEXT://:9092`, no authorizer, ~140 client
applications owned by 23 teams. **Goal:** `SASL_SSL` + SCRAM-SHA-512 + enforced ACLs, no
producer or consumer downtime, no big-bang cutover.

The whole procedure rests on one fact: **a broker can serve multiple listeners simultaneously**,
so old and new clients coexist while teams migrate on their own schedule.

### Phase 1 — Add the secure listener (rolling restart, no client impact)

```properties
# server.properties — PLAINTEXT stays exactly as it was
listeners=PLAINTEXT://0.0.0.0:9092,SECURE://0.0.0.0:9093
advertised.listeners=PLAINTEXT://b1.internal:9092,SECURE://b1.internal:9093
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,SECURE:SASL_SSL
inter.broker.listener.name=PLAINTEXT          # unchanged for now — critical

sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.secure.sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.secure.scram-sha-512.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required username="kafka-broker" password="${BROKER_PASS}";
ssl.keystore.location=/etc/kafka/ssl/broker.keystore.jks
ssl.truststore.location=/etc/kafka/ssl/truststore.jks
ssl.client.auth=none                          # SASL does authn; mTLS not required
```

```bash
# Roll one broker at a time, waiting for URP to return to 0 between each
for b in 1 2 3 4 5 6; do
  systemctl restart kafka@$b
  until [ "$(kafka-topics.sh --bootstrap-server b1:9092 \
       --describe --under-replicated-partitions | wc -l)" -eq 0 ]; do sleep 10; done
done

kafka-broker-api-versions.sh --bootstrap-server b1:9093 \
  --command-config admin.properties | head -1     # needs the admin SCRAM user; 4.4+: kafka-cluster.sh api-versions
# b1.internal:9093 (id: 1 rack: eu-central-1a) -> (
```

### Phase 2 — Create credentials and ACLs *before* enforcement

```bash
for app in kafka-broker payments-producer ledger-consumer risk-streams; do
  kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type users --entity-name "$app" \
    --add-config "SCRAM-SHA-512=[password=$(vault kv get -field=pw secret/kafka/$app)]"
done

kafka-acls.sh --bootstrap-server b1:9092 --add --allow-principal User:ledger-consumer \
  --operation Read --topic payments.events --group ledger-service
```

Authorizer is **not yet enabled**, so ACLs are inert data. This is deliberate: it lets you build
the full ACL set and review it without any chance of breaking traffic.

### Phase 3 — Enable the authorizer in permissive mode

```properties
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
allow.everyone.if.no.acl.found=true     # TEMPORARY — this is the permissive window
super.users=User:ANONYMOUS;User:kafka-broker
# denials are already logged at INFO by the default log4j config
```

`User:ANONYMOUS` as a super user keeps every legacy PLAINTEXT client working unconditionally.
`allow.everyone.if.no.acl.found=true` opens only resources with no ACLs; on resources that have them, unlisted authenticated users are denied. Both are removed in Phase 5.

### Phase 4 — Migrate clients, measure, chase stragglers

```bash
# Who is still on the insecure port? This is the migration burndown metric.
ss -tn 'sport = :9092' | awk 'NR>1 {split($5,a,":"); print a[1]}' | sort | uniq -c | sort -rn
#  412 10.2.4.19
#   88 10.2.7.33
#    3 10.2.11.7     <- the straggler nobody owns
```

| Week | Apps on :9093 | Connections on :9092 | Action |
|---|---|---|---|
| 0 | 0 | ~3,100 | Listener live, credentials seeded |
| 2 | 46 | ~2,050 | Platform-owned services migrated first |
| 5 | 121 | ~390 | Per-team deadline communicated |
| 7 | 138 | 11 | Two unowned batch jobs identified by source IP |
| 8 | 140 | 0 | Gate passed |

### Phase 5 — Flip inter-broker, then close the door

```properties
inter.broker.listener.name=SECURE
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
```

Roll all six brokers. **Only after every broker is on `SECURE` for inter-broker traffic** remove
the old listener:

```properties
listeners=SECURE://0.0.0.0:9093
advertised.listeners=SECURE://b1.internal:9093
listener.security.protocol.map=SECURE:SASL_SSL
allow.everyone.if.no.acl.found=false
super.users=User:kafka-broker;User:break-glass-admin
```

```bash
kafka-acls.sh --bootstrap-server b1:9093 --command-config admin.properties --list | wc -l
# 847
grep "is Denied" /var/log/kafka/kafka-authorizer.log | wc -l
# 0
```

### What the ordering buys you

| Step | Reversible? | Why the order is mandatory |
|---|---|---|
| Add listener | Yes, instantly | Nothing depends on it yet |
| Create ACLs | Yes | Inert without an authorizer |
| Authorizer permissive | Yes (set class back to empty + roll) | Resources without ACLs stay open; resources with ACLs already deny unlisted users, so complete Phase 2 first |
| Flip inter-broker | Yes, but needs a full roll | Flipping before all brokers expose `SECURE` splits the cluster |
| Remove PLAINTEXT | **No** — stragglers break | Must be gated on the connection count being zero |

> **Key insight:** the only irreversible step is the last one, and it is gated on a *measured*
> fact (zero connections on :9092), not on a date or an assurance from a team. Every migration
> that caused an outage removed the old listener on a schedule instead of on a measurement.

**Gotcha:** flipping `inter.broker.listener.name` to `SECURE` on broker 1 before brokers 2–6
have been restarted with the `SECURE` listener defined produces a partial cluster split: broker 1
cannot replicate from peers that are not listening where it now expects. The listener must exist
everywhere (Phase 1, fully rolled) before it is used for anything (Phase 5). Never combine the
two config changes into a single roll.

---

## Related

- `11-security` — PKI, certificate lifecycle, threat modelling
- `18-identity-access` — principal design, least privilege, credential rotation patterns
- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` — the
  transactional API whose `TransactionalId` ACLs are described above
- `kafka-troubleshooting-playbook.deep-dive.md` — diagnosing `TopicAuthorizationException`,
  `GroupAuthorizationException` and SASL handshake failures
