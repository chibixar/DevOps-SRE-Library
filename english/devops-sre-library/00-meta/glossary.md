# Glossary

Alphabetical, single-line definitions of acronyms and terms used across the library. Cross-theme lookup — if you hit an unfamiliar term in any Tier 1/2/3 file, check here first.

## A
- **ABAC** — Attribute-Based Access Control; authorization decisions based on attributes of user/resource/environment rather than fixed roles.
- **ACID** — Atomicity, Consistency, Isolation, Durability; transactional guarantees in relational databases.
- **ACL** — Access Control List; ordered rules granting/denying access to a resource.
- **ADR** — Architecture Decision Record; a short document capturing a significant design decision and its rationale.
- **AFT** — Account Factory for Terraform; AWS Control Tower's Terraform-based account-vending pipeline.
- **AIMD** — Additive Increase, Multiplicative Decrease; TCP congestion control's core algorithm (and basis for client-side rate limiting/backoff).
- **AMI** — Amazon Machine Image; a template used to launch EC2 instances.
- **APF** — API Priority and Fairness; Kubernetes API server mechanism that queues and fairly shares request capacity across priority levels, replacing flat `--max-requests-inflight` limits.
- **ARN** — Amazon Resource Name; AWS's globally unique identifier format for resources.
- **ASG** — Auto Scaling Group; AWS construct that maintains a target fleet size for EC2 instances.
- **AuthN** — Authentication; verifying identity.
- **AuthZ** — Authorization; verifying permission.

## B
- **Backoff (exponential)** — Retry strategy where wait time between retries grows exponentially, often with jitter, to avoid thundering herd.
- **Bastion host** — Hardened jump server used as the sole entry point into a private network.
- **BFF** — Backend-For-Frontend; a dedicated API gateway per client type (mobile, web), shaped to that client's specific data needs rather than one generic shared gateway.
- **BGP** — Border Gateway Protocol; the path-vector routing protocol that glues the internet's autonomous systems together via AS_PATH advertisement.
- **Blue-green deployment** — Release strategy running two identical environments, switching traffic atomically from old (blue) to new (green).
- **BookKeeper** — Apache's distributed log storage system; Pulsar's storage layer, decoupled from its stateless broker/serving layer.
- **Break-glass** — An emergency, deliberately out-of-band access procedure (e.g. a local admin account) that doesn't depend on the primary identity provider, used when the IdP itself is unavailable.
- **Bulkhead pattern** — Isolating resources (thread pools, connections) per dependency so one failure doesn't exhaust shared capacity.

## C
- **CAP theorem** — A distributed system can only guarantee two of Consistency, Availability, Partition tolerance at once; in practice, partition tolerance is mandatory, so the real trade-off is C vs A.
- **CD** — Continuous Delivery/Deployment; automating release of validated code to production (delivery = manual gate, deployment = fully automatic).
- **CFN** — AWS CloudFormation; AWS-native IaC tool.
- **CGroups** — Control Groups; Linux kernel feature limiting/accounting resource usage (CPU, memory, I/O) per process group.
- **CI** — Continuous Integration; frequently merging and validating code changes via automated build/test.
- **CIDR** — Classless Inter-Domain Routing; notation for IP address ranges (e.g. 10.0.0.0/16).
- **CNAME** — Canonical Name record; DNS record aliasing one domain name to another.
- **CNI** — Container Network Interface; the plugin spec Kubernetes uses to configure pod networking.
- **ConfigMap** — Kubernetes object storing non-confidential key-value configuration.
- **Conntrack** — Linux kernel connection tracking subsystem; backs NAT and stateful firewalling (iptables/nftables).
- **Consistent hashing** — Hashing scheme that minimizes redistribution when nodes are added/removed from a hash ring.
- **containerd** — Container lifecycle daemon sitting between Docker/Kubernetes and `runc`; handles image pull/unpack, snapshots, and spawns a per-container shim process.
- **COW** — Copy-on-Write; deferring duplication of data until a write occurs (used in filesystems, container image layers, fork()).
- **CRD** — Custom Resource Definition; Kubernetes API extension mechanism for user-defined resource types.
- **CRI** — Container Runtime Interface; the gRPC API kubelet uses to talk to a container runtime (containerd/CRI-O) without depending on Docker directly.
- **CSI** — Container Storage Interface; the plugin spec Kubernetes uses for storage provisioning.
- **CVE** — Common Vulnerabilities and Exposures; public identifier for a known security vulnerability.
- **Cedar** — AWS's authorization policy language, designed for human-readable, analyzable/verifiable policies as an alternative to Rego/OPA.
- **Chargeback** — FinOps practice of actually debiting cloud cost against the owning team's budget, as opposed to showback (visibility only).
- **Chaos engineering** — Deliberately injecting bounded failure into a system to verify its resilience mechanisms actually work, against a predefined steady-state hypothesis.
- **CIS Benchmark** — Center for Internet Security hardening standard; the reference checklist `kube-bench` and similar tools audit a cluster/node configuration against.
- **CQRS** — Command Query Responsibility Segregation; separating the write model from the read model so each can scale/evolve independently.
- **Contract testing** — Verifying two independently-deployed services agree on an interface's shape (via recorded "pacts") without running either side's full implementation.
- **CRDT** — Conflict-free Replicated Data Type; a data structure that merges concurrent updates automatically and deterministically, used for active-active multi-region write conflict resolution.
- **Crossplane** — Kubernetes-native tool provisioning actual cloud infrastructure via CRDs and the reconciliation-loop pattern ("Infrastructure as Data").

## D
- **DaemonSet** — Kubernetes object ensuring a copy of a pod runs on every (or selected) node.
- **DHCP** — Dynamic Host Configuration Protocol; automatic IP address assignment.
- **DLQ** — Dead Letter Queue; destination for messages that repeatedly fail processing.
- **DNS** — Domain Name System; hierarchical name resolution for IP addresses.
- **DORA metrics** — deployment frequency, change lead time, failed deployment recovery time (throughput); change fail rate, deployment rework rate (instability). Formerly the "four keys", with recovery time called MTTR.
- **DRY** — Don't Repeat Yourself; design principle, notably Terragrunt's core value proposition over raw Terraform.
- **DSR** — Direct Server Return; load balancing mode where response traffic bypasses the LB.
- **Data plane** — The proxies/components actually sitting in the request path (e.g. Envoy sidecars), as distinct from the control plane that configures them.
- **DCS** — Distributed Consensus Store; the external quorum store (etcd, Consul, ZooKeeper, or the Kubernetes API) Patroni uses to hold the PostgreSQL leader lock.
- **Debezium** — Open-source log-based Change Data Capture (CDC) platform, reading a database's own WAL/binlog to stream row-level changes as events.
- **DHCPv6** — DHCP for IPv6; stateful address assignment, used alongside or instead of SLAAC.
- **Dijkstra's algorithm** — Single-source shortest path algorithm for non-negative edge weights; `O((V+E) log V)` with a binary heap; breaks on negative edges because it finalizes a node's distance the first time it's popped.
- **DSU** — Disjoint Set Union (Union-Find); maintains a partition under merge/same-set queries, amortized `O(α(n))` with path compression and union by rank.

## E
- **Envoy** — High-performance L4/L7 proxy; the most common data-plane proxy implementation underlying Istio, Consul Connect, and many API gateways.
- **EBS** — Elastic Block Store; AWS network-attached block storage for EC2.
- **ECR** — Elastic Container Registry; AWS-managed Docker/OCI image registry.
- **ECS** — Elastic Container Service; AWS-native container orchestrator (distinct from EKS).
- **EFS** — Elastic File System; AWS-managed, NFS-based shared network file storage.
- **EKS** — Elastic Kubernetes Service; AWS-managed Kubernetes control plane.
- **ELB** — Elastic Load Balancer; AWS's family of load balancers (ALB, NLB, CLB, GWLB).
- **EMF** — Embedded Metric Format; a structured CloudWatch log line format that's automatically parsed into metrics without a separate `PutMetricData` call.
- **ENI** — Elastic Network Interface; a virtual network card attachable to EC2 instances.
- **Envelope encryption** — Encrypting data with a data key, then encrypting that data key with a master key (KMS pattern).
- **Event Sourcing** — Storing the sequence of events as the source of truth and rebuilding current state by replaying them, rather than storing only current state.
- **etcd** — Distributed, strongly-consistent key-value store using Raft; Kubernetes' backing store for all cluster state.
- **Exponential backoff** — see Backoff.

## F
- **Falco** — eBPF/kernel-syscall-based runtime security detection tool; flags anomalous in-container behavior (e.g. a shell spawned where none should exist) that static image scanning can't catch.
- **Fargate** — AWS serverless compute layer for containers, usable as a launch type for both ECS and EKS, removing the need to manage underlying EC2 worker nodes.
- **Feature flag** — A runtime toggle decoupling code deployment from feature release, enabling gradual rollout, kill switches, and A/B testing without a redeploy.
- **Fencing** — Preventing a failed/partitioned node from taking further action on shared resources (e.g. STONITH).
- **Fenwick tree (Binary Indexed Tree / BIT)** — Compact data structure supporting prefix-sum queries with point updates in `O(log n)`; smaller constant factor than a segment tree but limited to invertible operations.
- **FIDO2/WebAuthn** — Public-key-cryptography-based authentication standard underlying passkeys; phishing-resistant because signatures are cryptographically bound to the requesting origin.
- **Finalizer** — Kubernetes mechanism that blocks object deletion until a controller performs cleanup.
- **FinOps** — Cloud financial operations; the Inform/Optimize/Operate discipline of treating cost as a continuous engineering concern.
- **Flagger** — Progressive delivery controller (canary/blue-green) commonly paired with Flux, analogous to Argo Rollouts for ArgoCD.

## G
- **GAMMA** — Gateway API for Mesh Management and Administration; extends Gateway API's `HTTPRoute` object from north-south ingress to east-west service-mesh traffic by pointing `parentRefs` at a Service instead of a Gateway.
- **Game day** — A scheduled, deliberate incident simulation exercising both technical resilience and the human incident-response process together.
- **Gatekeeper (OPA)** — Kubernetes admission controller enforcing OPA/Rego policies as `ConstraintTemplate`/`Constraint` CRDs.
- **GiST / GIN / BRIN** — PostgreSQL index types beyond B-tree: GiST for geometry/ranges/nearest-neighbor, GIN for arrays/jsonb/full-text, BRIN for block-range summaries on huge physically-ordered append-only tables.
- **GitOps** — Operating model where Git is the single source of truth for declarative infrastructure/app state, reconciled continuously by an agent (ArgoCD, Flux).
- **gRPC** — High-performance RPC framework using HTTP/2 and Protocol Buffers.
- **GSI / LSI** — Global/Local Secondary Index; DynamoDB secondary access patterns — a GSI has its own partition key and eventually-consistent capacity, an LSI shares the base table's partition key and capacity.
- **GVK / GVR** — Group-Version-Kind / Group-Version-Resource; Kubernetes' two coordinates for a resource type — GVK is how a client/scheme types an object, GVR is how the API server addresses it on the wire.
- **GWLB** — Gateway Load Balancer; AWS L3 load balancer for transparently inserting third-party virtual appliances (firewalls, IDS/IPS) into a traffic path via GENEVE encapsulation.

## H
- **HAProxy** — High-performance TCP/HTTP load balancer, often used as an ingress/LB layer.
- **HOT (heap-only tuple)** — PostgreSQL update optimization: if no indexed column changes and free space exists on the same page, the update avoids writing new index entries.
- **HPA** — Horizontal Pod Autoscaler; Kubernetes controller scaling pod replica count based on metrics.
- **HRI / MRI** — High Risk Issue / Medium Risk Issue; AWS Well-Architected Review severity classifications for findings, used to triage and cap remediation scope.
- **HSTS** — HTTP Strict Transport Security; header forcing browsers to use HTTPS.
- **HTTP/3 / QUIC** — HTTP over QUIC, a UDP-based transport combining the TCP+TLS handshake into one round trip and applying loss recovery per-stream, eliminating transport-layer head-of-line blocking that HTTP/2 still has.

## I
- **IaC** — Infrastructure as Code; defining infrastructure declaratively/programmatically (Terraform, CloudFormation, Pulumi).
- **IAM** — Identity and Access Management; AWS's (or general) system for authN/authZ of cloud resources.
- **ICS** — Incident Command System; structured incident response roles/hierarchy, borrowed from emergency services.
- **Idempotency** — Property where applying an operation multiple times has the same effect as applying it once.
- **ImageRepository / ImagePolicy / ImageUpdateAutomation** — Flux's Image Automation Controllers: scan a registry for new tags, select one per policy (e.g. semver range), and commit the chosen tag back to Git autonomously.
- **Ingress** — Kubernetes API object routing external HTTP(S) traffic into cluster services.
- **initramfs** — Temporary root filesystem loaded by the bootloader into RAM, containing just enough drivers/tools to mount the real root filesystem (e.g. for encrypted or exotic storage) before handing off to it.
- **IOPS** — Input/Output Operations Per Second; storage performance metric.
- **IRSA** — IAM Roles for Service Accounts; AWS EKS mechanism binding AWS IAM roles to Kubernetes service accounts via OIDC federation.
- **io_uring** — Modern Linux async I/O interface using submission/completion ring buffers, avoiding per-operation syscall overhead that epoll/aio incur.
- **ISR** — In-Sync Replicas; Kafka replicas caught up to the partition leader's log end offset within `replica.lag.time.max.ms`; only ISR members are eligible for clean leader election.

## J
- **JWT** — JSON Web Token; compact, signed token format used for claims-based authentication.

## K
- **k6** — Scriptable, open-source load-testing tool supporting both closed-loop (VU-based) and open-loop (constant-arrival-rate) load generation.
- **Kafka** — Distributed event streaming platform using an append-only partitioned log.
- **Karpenter** — Kubernetes node autoscaler that provisions right-sized nodes directly from pending pod requirements (bypassing ASGs/node groups) and aggressively consolidates underutilized nodes.
- **Kinesis** — AWS's fully-managed event streaming service; shards are its parallelism unit (analogous to Kafka partitions) and support live resharding.
- **KRaft** — Kafka's Raft-based built-in metadata quorum (`__cluster_metadata` log) replacing the external ZooKeeper ensemble; the only mode since Kafka 4.0.
- **kubelet** — Node agent that ensures containers described in PodSpecs are running and healthy.
- **kube-proxy** — Node component implementing Kubernetes Service abstraction via iptables/IPVS/eBPF rules.
- **KMS** — Key Management Service; managed service for creating/controlling encryption keys.
- **Kyverno** — Kubernetes-native policy engine using plain YAML (no Rego) for validating, mutating, and generating resources via admission webhooks.

## L
- **Latency percentile (p50/p95/p99)** — The value below which X% of observed latencies fall; p99 captures tail latency.
- **LCA** — Lowest Common Ancestor; the deepest tree node that is an ancestor of two given nodes (algorithms interview staple).
- **LCS** — Longest Common Subsequence; classic two-sequence DP, `dp[i][j]` over prefixes of both strings, `O(nm)`.
- **Leader election** — Distributed coordination process selecting one node to act as coordinator/primary.
- **LEO** — Log End Offset; the next offset to be written on a Kafka partition replica.
- **LIS** — Longest Increasing Subsequence; `O(n²)` DP or `O(n log n)` via patience sorting/binary search over a `tails` array.
- **LSM tree** — Log-Structured Merge tree; write-optimized storage structure (memtable + immutable sorted SSTables, merged via background compaction) underlying many NoSQL/time-series databases.
- **LSN** — Log Sequence Number; a byte position in the PostgreSQL WAL stream; replication lag is measured as an LSN diff.
- **LSO** — Last Stable Offset; the point up to which a Kafka `read_committed` consumer may read — blocked by any open transaction.

## M
- **macvlan** — Docker network driver giving a container its own MAC address, appearing as a distinct device on the physical network.
- **MFA** — Multi-Factor Authentication.
- **mTLS** — Mutual TLS; both client and server authenticate each other via certificates.
- **MTTR** — Mean Time To Recovery (or Repair); average time to restore service after an incident.
- **MTU** — Maximum Transmission Unit; largest packet size a network link can carry without fragmentation.
- **Multi-account landing zone** — AWS Organizations/Control Tower-managed account structure (management, log archive, security, per-environment workload accounts) with SCPs as permission ceilings across them.
- **MVCC** — Multi-Version Concurrency Control; readers never block writers and vice versa by keeping multiple row versions (tagged with `xmin`/`xmax` in PostgreSQL) and resolving visibility per-snapshot.

## N
- **NACL** — Network Access Control List; stateless, subnet-level firewall in AWS VPC.
- **NAT** — Network Address Translation; rewriting IP addresses in packet headers (commonly for private-to-public egress).
- **NAT64/DNS64** — IPv6-transition mechanisms allowing IPv6-only clients to reach IPv4-only destinations via a translating gateway.
- **nftables** — Modern Linux packet filtering framework replacing iptables.
- **NodePort** — Kubernetes Service type exposing a port on every node's IP.
- **NUMA** — Non-Uniform Memory Access; multi-socket server architecture where each socket has faster access to its own local memory than to another socket's memory.

## O
- **OAC / OAI** — Origin Access Control / Origin Access Identity; CloudFront mechanisms restricting an S3 origin to CloudFront only — OAC (2022+) is the current approach, OAI is legacy.
- **OCI** — Open Container Initiative; defines two distinct specs — the Image Spec (on-disk/registry image format) and the Runtime Spec (how a runtime like `runc` sets up and executes a container).
- **OIDC** — OpenID Connect; identity layer on top of OAuth2 providing authentication (ID tokens).
- **OOM killer** — Linux kernel mechanism that kills processes when the system is critically low on memory.
- **OPA** — Open Policy Agent; general-purpose policy engine (Rego language), commonly used for Kubernetes admission control and externalized authorization.
- **OpenTelemetry (OTel)** — Vendor-agnostic observability framework/SDK unifying metrics, traces, and logs instrumentation, with a Collector component for pipeline processing/export.

## P
- **Patroni** — De facto standard PostgreSQL HA manager; uses an external DCS (etcd/Consul/ZooKeeper/Kubernetes API) for leader election via a TTL lock, with self-demotion if the lock can't be renewed.
- **PDB** — Pod Disruption Budget; Kubernetes object limiting voluntary disruptions to a set of pods.
- **PITR** — Point-In-Time Recovery; restoring a database to an exact timestamp using base backup + WAL/binlog replay.
- **PKCE** — Proof Key for Code Exchange; OAuth2 extension protecting the authorization code flow for public clients.
- **PromQL** — Prometheus Query Language; the query language for Prometheus time-series data.
- **PSP / PSA / PSS** — PodSecurityPolicy (removed in 1.25) / Pod Security Admission (its built-in replacement controller) / Pod Security Standards (the three fixed profiles — Privileged, Baseline, Restricted — PSA enforces via namespace labels).
- **pgBackRest** — Parallel, full/diff/incremental PostgreSQL physical backup tool with delta restore and encryption; the most complete option among the WAL-G/Barman/pgBackRest family.
- **Pulsar** — Apache Pulsar; event streaming platform separating stateless serving brokers from a dedicated distributed storage layer (BookKeeper), unlike Kafka's combined broker/storage model.
- **PV / PVC** — PersistentVolume / PersistentVolumeClaim; Kubernetes storage abstraction decoupling pods from physical storage.

## Q
- **QEMU** — Machine emulator/virtualizer; in container builds, used in user-mode emulation to execute foreign-architecture instructions during multi-arch image builds.
- **QoS (Kubernetes)** — Quality of Service class (`Guaranteed`/`Burstable`/`BestEffort`) derived from a pod's requests/limits, determining eviction order under node pressure.
- **QPS** — Queries Per Second.
- **Quorum** — Minimum number of nodes that must agree for a distributed operation (read/write/election) to succeed.
- **QUIC** — see HTTP/3.

## R
- **RAFT** — Consensus algorithm for maintaining a replicated log across a cluster of nodes (used by etcd).
- **RBAC** — Role-Based Access Control.
- **RCO** — Recovery Consistency Objective; the acceptable degree of cross-service data inconsistency after a disaster-recovery failover (e.g. can an order exist without its payment record).
- **RCP** — Resource Control Policy; AWS Organizations guardrail (since Nov 2024) capping what can be done *to* resources in member accounts, regardless of caller — the resource-side counterpart to an SCP.
- **RDS** — Relational Database Service; AWS managed relational database offering.
- **Rego** — OPA's declarative policy language.
- **RocksDB** — Embedded key-value store (LSM tree) used as the local state-store engine in Kafka Streams and similar stream-processing frameworks.
- **RPKI** — Resource Public Key Infrastructure; cryptographically validates that a BGP route announcement is authorized by the legitimate address-space holder, mitigating route hijacks.
- **RPO** — Recovery Point Objective; maximum acceptable data loss, measured in time.
- **RTO** — Recovery Time Objective; maximum acceptable downtime during recovery.
- **RTT** — Round-Trip Time.
- **runc** — Reference OCI Runtime Spec implementation; the low-level tool that actually creates namespaces/cgroups and execs a container's entrypoint process.
- **Rootless containers** — Container engine mode running the entire daemon (not just the containerized process) as an unprivileged host user via user namespaces, closing a class of daemon-compromise-to-host-root escalations.

## S
- **Saga pattern** — Microservices alternative to 2PC: a sequence of local transactions with compensating actions to undo prior steps if a later step fails, either choreography-based (event-driven) or orchestration-based (a central coordinator).
- **SAML** — Security Assertion Markup Language; XML-based protocol for exchanging authentication/authorization assertions (SSO).
- **SASL** — Simple Authentication and Security Layer; a pluggable authentication framework (mechanisms include `PLAIN`, `SCRAM`, `GSSAPI`/Kerberos, `OAUTHBEARER`) used by Kafka and other protocols.
- **SBOM** — Software Bill of Materials; inventory of components/dependencies in a software artifact.
- **SCC** — Strongly Connected Components; a maximal set of directed-graph vertices where every vertex reaches every other; found via Kosaraju's (2 DFS passes) or Tarjan's (1 DFS, `low`/`disc` arrays) algorithm, both `O(V+E)`.
- **Schema Registry** — Centralized service (e.g. Confluent Schema Registry) versioning event schemas and enforcing compatibility (backward/forward/full) between producers and consumers evolving independently.
- **SCP** — Service Control Policy; AWS Organizations guardrail setting a maximum permission ceiling (not a grant) across accounts/OUs.
- **SCRAM** — Salted Challenge Response Authentication Mechanism; a SASL mechanism (e.g. `SCRAM-SHA-256`) storing salted password hashes rather than cleartext, used by Kafka and PostgreSQL.
- **Segment tree** — Binary-tree data structure supporting range query + point update (and, with lazy propagation, range update) in `O(log n)`; more general than a Fenwick tree but with a larger constant factor.
- **Showback** — FinOps practice of reporting cost attribution to teams for visibility without actually debiting their budget (contrast chargeback).
- **SIGTERM / SIGKILL** — Unix signals; SIGTERM requests graceful shutdown (catchable), SIGKILL forcibly terminates (uncatchable).
- **SLA** — Service Level Agreement; a contractual commitment with consequences for breach.
- **SLAAC** — Stateless Address Autoconfiguration; IPv6 mechanism letting a host self-assign an address from router-advertised prefixes without a DHCP server.
- **SLI** — Service Level Indicator; a measured metric of service behavior (e.g. request latency).
- **SLO** — Service Level Objective; a target value/range for an SLI.
- **SPIFFE** — Secure Production Identity Framework For Everyone; a standard for cryptographically verifiable, short-lived workload identity independent of network location.
- **SPIRE** — The SPIFFE Runtime Environment; the reference implementation issuing SVIDs based on platform-level node/workload attestation.
- **SPOF** — Single Point of Failure.
- **Shim (containerd-shim)** — Long-lived, re-parented process that supervises one running container's lifecycle, keeping it alive across containerd daemon restarts.
- **SSI** — Serializable Snapshot Isolation; PostgreSQL's Serializable isolation implementation — adds no blocking locks, instead tracking read/write dependencies and aborting one transaction of a detected dangerous structure (catches write skew that Repeatable Read misses).
- **STRIDE** — Threat-modeling framework enumerating Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege.
- **STS** — Security Token Service; AWS service issuing temporary credentials.
- **StatefulSet** — Kubernetes object managing stateful pods with stable identity and ordered deployment/scaling.
- **STONITH** — Shoot The Other Node In The Head; fencing technique forcibly powering off a suspect node.
- **SVID** — SPIFFE Verifiable Identity Document; the actual cryptographic proof (X.509 or JWT) of a SPIFFE identity, deliberately short-lived.

## T
- **Terratest** — Go-based IaC testing library that actually provisions real infrastructure in a sandbox, asserts against it, then destroys it — distinct from static analysis (`validate`/`tflint`/`checkov`).
- **TGW** — Transit Gateway; AWS managed hub connecting many VPCs/on-prem networks via a single routing construct, replacing a full mesh of VPC peering connections.
- **Trie (prefix tree)** — Tree data structure storing strings by shared prefix; `insert`/`search`/`startsWith` are all `O(L)` in key length regardless of how many keys are stored.
- **Two-Phase Commit (2PC)** — Distributed transaction protocol (prepare phase, then commit phase) guaranteeing atomicity across participants, at the cost of blocking if the coordinator fails mid-protocol; largely superseded by the Saga pattern across microservice boundaries.
- **TLS** — Transport Layer Security; cryptographic protocol securing network communication.
- **Toil** — Manual, repetitive, automatable operational work that scales linearly with service growth (SRE terminology).
- **TSP** — Travelling Salesman Problem; the canonical bitmask-DP problem (`dp[mask][i]`), exponential but tractable for `n ≲ 20`.
- **TTL** — Time To Live; expiration counter for cached data, DNS records, or packets (hop limit).

## U
- **UDP** — User Datagram Protocol; connectionless, unreliable transport protocol.

## V
- **vcluster** — Virtual Kubernetes cluster: a full API server/control plane running as pods inside a namespace of a host cluster, giving tenants control-plane-level isolation while still sharing the host's underlying nodes/kernel.
- **Velero** — Kubernetes backup/restore and disaster-recovery tool snapshotting cluster object state plus (via plugins) persistent volume data.
- **veth pair** — Virtual Ethernet device pair acting as a cross-namespace cable; the primitive underlying container/pod networking (bridges, CNI plugins).
- **VIP** — Virtual IP; an address not tied to a single physical interface, owned/failed-over by a load balancer or HA cluster (e.g. a Patroni-managed PostgreSQL primary).
- **VPA** — Vertical Pod Autoscaler; Kubernetes controller that observes pod resource usage and suggests right-sized requests/limits (`updateMode: Off`) or applies them (`Initial`, `Recreate`, `InPlaceOrRecreate`, `InPlace`; `Auto` is deprecated).
- **VPC** — Virtual Private Cloud; logically isolated network within a cloud provider.
- **VPC Peering** — Direct network connection between two VPCs at the routing layer.
- **VXLAN** — Virtual Extensible LAN; UDP-based encapsulation protocol letting an overlay network span multiple physical hosts (used by Docker's `overlay` driver and many Kubernetes CNI plugins).

## W
- **WAF** — Web Application Firewall; L7 traffic inspection (signature or anomaly-based) sitting in front of an application, e.g. the OWASP Core Rule Set as a common signature baseline.
- **WAL** — Write-Ahead Log; durability mechanism where changes are logged before being applied to the main data store.
- **WebAuthn** — see FIDO2/WebAuthn.
- **Webhook (admission)** — Kubernetes API server callback (validating/mutating) invoked before an object is persisted.
- **Workload API** — SPIFFE's standardized local gRPC interface through which a workload (or its sidecar) fetches its current SVID and trust bundle without handling certificate files directly.

## X
- **XFS / ext4** — Common Linux filesystem types; XFS favors large-file/parallel I/O workloads, ext4 is the general-purpose default.
- **XID** — Transaction ID; PostgreSQL's 32-bit per-transaction counter — wraparound (reuse without freezing) would make old tuples appear to vanish, which VACUUM's freezing prevents.

## Y
- **YAML** — "YAML Ain't Markup Language"; human-readable data serialization format used pervasively in Kubernetes/CI configs.

## Z
- **Zero trust** — Security model assuming no implicit trust based on network location; every request is authenticated/authorized regardless of origin.
- **Zookeeper** — Distributed coordination service (leader election, config, naming) historically used by Kafka before KRaft.
- **ztunnel** — Istio ambient mode's shared per-node component handling L4 mTLS/routing for all pods on that node, without per-pod sidecars.
