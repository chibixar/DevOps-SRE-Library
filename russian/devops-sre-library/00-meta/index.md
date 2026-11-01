# База знаний DevOps / SRE — Индекс

Вендор-нейтральная справочная библиотека для повторения материала и подготовки к собеседованиям по DevOps/SRE. У каждой темы есть Tier 1 (подробный конспект для повторения), Tier 2 (шпаргалка) и, где указано, Tier 3 deep-dive (материалы для глубокого погружения во внутреннее устройство).

## 00 — Мета
- [glossary.md](glossary.md) — алфавитные определения всех акронимов/терминов, используемых в библиотеке
- [study-roadmap.md](study-roadmap.md) — рекомендуемый поэтапный порядок чтения с нуля

## 01 — Linux Systems
Модель процессов, управление памятью, файловые системы, systemd, инструменты профилирования, сетевой стек Linux с точки зрения ядра.
- [linux-systems.md](../01-linux-systems/linux-systems.md)
- [linux-systems.cheatsheet.md](../01-linux-systems/linux-systems.cheatsheet.md)

## 02 — Networking
Модель OSI/TCP-IP, механика TCP/UDP, DNS, TLS, балансировка нагрузки, маршрутизация — стек, на котором строятся все остальные темы.
- [networking.md](../02-networking/networking.md)
- [networking.cheatsheet.md](../02-networking/networking.cheatsheet.md)

## 03 — Cloud (AWS)
Базовые сервисы AWS (EC2, VPC, IAM, S3, RDS, ELB, Auto Scaling) как иллюстративный пример для концепций облачной инфраструктуры.
- [aws.md](../03-cloud-aws/aws.md)
- [aws.cheatsheet.md](../03-cloud-aws/aws.cheatsheet.md)

## 04 — Terraform / Terragrunt
Infrastructure as code: HCL, управление состоянием, граф зависимостей, дизайн модулей и DRY-паттерны Terragrunt поверх Terraform.
- [terraform-terragrunt.md](../04-terraform-terragrunt/terraform-terragrunt.md)
- [terraform-terragrunt.cheatsheet.md](../04-terraform-terragrunt/terraform-terragrunt.cheatsheet.md)

## 05 — Containers / Docker
Основы контейнерного рантайма, сборка образов, кеширование слоёв, сетевые и storage-драйверы Docker.
- [containers-docker.md](../05-containers-docker/containers-docker.md)
- [containers-docker.cheatsheet.md](../05-containers-docker/containers-docker.cheatsheet.md)

## 06 — Kubernetes
Архитектура control plane, объекты нагрузки, сеть (CNI/kube-proxy), планировщик, хранилище, диагностика проблем.
- [kubernetes.md](../06-kubernetes/kubernetes.md)
- [kubernetes.cheatsheet.md](../06-kubernetes/kubernetes.cheatsheet.md)

## 07 — CI/CD
Дизайн пайплайнов, стадии build/test/deploy, стратегии кеширования, стратегии релиза (canary, blue-green, rolling).
- [ci-cd.md](../07-ci-cd/ci-cd.md)
- [ci-cd.cheatsheet.md](../07-ci-cd/ci-cd.cheatsheet.md)

## 08 — GitOps / Delivery
Декларативная доставка с Git как единственным источником истины: циклы согласования ArgoCD/Flux, шаблонизация Helm, progressive delivery.
- [gitops-delivery.md](../08-gitops-delivery/gitops-delivery.md)
- [gitops-delivery.cheatsheet.md](../08-gitops-delivery/gitops-delivery.cheatsheet.md)

## 09 — Observability
Метрики, логи, трейсы, PromQL, SLO/error budget — три столпа observability и то, как они складываются в работающий alerting.
- [observability.md](../09-observability/observability.md)
- [observability.cheatsheet.md](../09-observability/observability.cheatsheet.md)

## 10 — Incident Management
Дежурства (on-call), управление инцидентами, постмортемы, классификация серьёзности, коммуникация во время живого инцидента.
- [incident-management.md](../10-incident-management/incident-management.md)
- [incident-management.cheatsheet.md](../10-incident-management/incident-management.cheatsheet.md)

## 11 — Security
Управление секретами, безопасность supply chain, SBOM, подписание артефактов — вопросы безопасности на стыке с инфраструктурой/платформой.
- [security.md](../11-security/security.md)
- [security.cheatsheet.md](../11-security/security.cheatsheet.md)

## 12 — Databases / Storage
Модели репликации, гарантии консистентности, теорема CAP на практике, стратегия backup/restore, движки хранения данных.
- [databases-storage.md](../12-databases-storage/databases-storage.md)
- [databases-storage.cheatsheet.md](../12-databases-storage/databases-storage.cheatsheet.md)

## 13 — Messaging / Streaming
Очереди сообщений vs потоки событий, гарантии доставки, модель партиций/офсетов/consumer group в Kafka.
- [messaging-streaming.md](../13-messaging-streaming/messaging-streaming.md)
- [messaging-streaming.cheatsheet.md](../13-messaging-streaming/messaging-streaming.cheatsheet.md)

## 14 — Scripting / Automation
Идиомы и подводные камни Bash, Python для ops-тулинга, идемпотентность, паттерны проектирования автоматизации.
- [scripting-automation.md](../14-scripting-automation/scripting-automation.md)
- [scripting-automation.cheatsheet.md](../14-scripting-automation/scripting-automation.cheatsheet.md)

## 15 — Architecture Patterns
Отказоустойчивость распределённых систем, стратегии кеширования, паттерны устойчивости (circuit breaker, bulkhead, retry).
- [architecture-patterns.md](../15-architecture-patterns/architecture-patterns.md)
- [architecture-patterns.cheatsheet.md](../15-architecture-patterns/architecture-patterns.cheatsheet.md)

## 16 — SRE Practices
Error budget и дизайн политик на его основе, снижение toil, планирование мощностей — операционная философия SRE как дисциплины.
- [sre-practices.md](../16-sre-practices/sre-practices.md)
- [sre-practices.cheatsheet.md](../16-sre-practices/sre-practices.cheatsheet.md)

## 17 — System Design
Фреймворк собеседования по system design в общем виде: требования, оценка масштаба, high-level дизайн, модель данных, trade-off'ы.
- [system-design.md](../17-system-design/system-design.md)
- [system-design.cheatsheet.md](../17-system-design/system-design.cheatsheet.md)

## 18 — Identity & Access
Потоки OAuth2/OIDC, федерация SAML, архитектура zero-trust — как работают authN/authZ в современных распределённых системах.
- [identity-access.md](../18-identity-access/identity-access.md)
- [identity-access.cheatsheet.md](../18-identity-access/identity-access.cheatsheet.md)

## 19 — Service Mesh
Data plane (sidecar/ambient) vs control plane, mTLS и идентичность нагрузок, управление трафиком и trade-off'ы Istio/Linkerd/Consul Connect.
- [service-mesh.md](../19-service-mesh/service-mesh.md)
- [service-mesh.cheatsheet.md](../19-service-mesh/service-mesh.cheatsheet.md)

## 20 — FinOps & Cost Optimization
Финансовые операции облака как непрерывная инженерная дисциплина: аллокация затрат, рычаги стоимости compute/storage, right-sizing в Kubernetes, unit economics.
- [finops-cost-optimization.md](../20-finops-cost-optimization/finops-cost-optimization.md)
- [finops-cost-optimization.cheatsheet.md](../20-finops-cost-optimization/finops-cost-optimization.cheatsheet.md)

## 21 — Testing & Quality Engineering
Пирамида тестирования с фокусом на инфраструктуру, contract testing, инструменты тестирования IaC, нагрузочное тестирование и тестирование производительности, chaos engineering, game day, feature flags.
- [testing-quality-engineering.md](../21-testing-quality-engineering/testing-quality-engineering.md)
- [testing-quality-engineering.cheatsheet.md](../21-testing-quality-engineering/testing-quality-engineering.cheatsheet.md)

## 22 — Algorithms & Data Structures
Алгоритмические паттерны для собеседований: массивы/строки, деревья/графы, динамическое программирование, жадные алгоритмы, бэктрекинг, битовые операции, задачи на конкурентность и playbook собеседования в стиле FAANG.
- [algorithms.md](../22-algorithms/algorithms.md)
- [algorithms.cheatsheet.md](../22-algorithms/algorithms.cheatsheet.md)

## 23 — Kafka
Внутреннее устройство Apache Kafka: брокеры/партиции/репликация, слой метаданных на консенсусе KRaft, семантика producer/consumer, Kafka Streams, log compaction, MirrorMaker, практики эксплуатации и безопасности.
- [kafka.md](../23-kafka/kafka.md)
- [kafka.cheatsheet.md](../23-kafka/kafka.cheatsheet.md)

## 24 — PostgreSQL
Внутреннее устройство PostgreSQL: MVCC/vacuum, WAL/checkpoint'ы, типы индексов (B-tree/GIN/BRIN), репликация/failover, PITR и инструменты бэкапа, конкуренция за блокировки и настройка производительности.
- [postgresql.md](../24-postgresql/postgresql.md)
- [postgresql.cheatsheet.md](../24-postgresql/postgresql.cheatsheet.md)

## Вопросы для собеседования
Вопросы и ответы по каждой теме, ответ открывается по нажатию (сворачиваемые callouts Obsidian).
- [01 — Linux Systems](../interview/01-linux-systems.interview.md)
- [02 — Networking](../interview/02-networking.interview.md)
- [03 — Cloud (AWS)](../interview/03-cloud-aws.interview.md)
- [04 — Terraform / Terragrunt](../interview/04-terraform-terragrunt.interview.md)
- [05 — Containers / Docker](../interview/05-containers-docker.interview.md)
- [06 — Kubernetes](../interview/06-kubernetes.interview.md)
- [07 — CI/CD](../interview/07-ci-cd.interview.md)
- [08 — GitOps / Delivery](../interview/08-gitops-delivery.interview.md)
- [09 — Observability](../interview/09-observability.interview.md)
- [10 — Incident Management](../interview/10-incident-management.interview.md)
- [11 — Security](../interview/11-security.interview.md)
- [12 — Databases / Storage](../interview/12-databases-storage.interview.md)
- [13 — Messaging / Streaming](../interview/13-messaging-streaming.interview.md)
- [14 — Scripting / Automation](../interview/14-scripting-automation.interview.md)
- [15 — Architecture Patterns](../interview/15-architecture-patterns.interview.md)
- [16 — SRE Practices](../interview/16-sre-practices.interview.md)
- [17 — System Design](../interview/17-system-design.interview.md)
- [18 — Identity & Access](../interview/18-identity-access.interview.md)
- [19 — Service Mesh](../interview/19-service-mesh.interview.md)
- [20 — FinOps & Cost Optimization](../interview/20-finops-cost-optimization.interview.md)
- [21 — Testing & Quality Engineering](../interview/21-testing-quality-engineering.interview.md)
- [22 — Algorithms & Data Structures](../interview/22-algorithms.interview.md)
- [23 — Kafka](../interview/23-kafka.interview.md)
- [24 — PostgreSQL](../interview/24-postgresql.interview.md)

## Индекс deep-dive материалов (Tier 3)

| Тема | Deep-dive |
|---|---|
| 01 Linux | linux-performance, linux-networking-netfilter, filesystems-internals, systemd-unit-dependency-ordering, linux-security-modules-selinux-apparmor, io-uring-and-modern-async-io, linux-boot-process-and-kernel-init, numa-architecture-and-memory-locality |
| 02 Networking | tcp-congestion-control, dns-resolution-chain, tls-handshake, load-balancing-algorithms, bgp-and-internet-routing, http2-http3-quic-internals, ipv6-transition-mechanics, network-namespaces-and-virtual-networking, anycast-and-global-traffic-management |
| 03 AWS | vpc-routing-peering, iam-policy-evaluation, s3-consistency-storage-classes, autoscaling-internals, ecs-vs-eks-vs-fargate, lambda-cold-starts-and-concurrency, rds-aurora-internals, cloudfront-and-edge-caching, multi-account-landing-zone-design, aws-disaster-recovery-patterns, aws-networking-advanced-tgw-privatelink, aws-observability-cloudwatch-xray, aws-well-architected-review, dynamodb-design-patterns, elb-alb-nlb-internals, eventbridge-sqs-sns-messaging, route53-and-dns-strategies |
| 04 Terraform | state-internals-locking, terraform-graph-execution, terragrunt-dry-dependency-patterns, provider-plugin-protocol-internals, terraform-module-versioning-strategies, import-and-state-migration, terraform-workspaces-vs-terragrunt-environments, drift-detection-and-remediation |
| 05 Containers | container-internals-namespaces-cgroups, image-layer-caching, container-runtime-architecture-runc-containerd, rootless-containers-deep-mechanics, multi-arch-image-builds, docker-networking-drivers-internals, container-escape-vulnerabilities |
| 06 Kubernetes | kubernetes-networking-cni-kubeproxy, kubernetes-scheduler-internals, etcd-control-plane-internals, admission-control-webhooks, kubernetes-troubleshooting, custom-resource-definitions-and-operators, kubernetes-upgrade-strategies, multi-tenancy-isolation-models, pod-security-standards, statefulset-and-stateful-workload-patterns, autoscaling-hpa-vpa-karpenter, ingress-gateway-api, kubernetes-api-machinery-and-client-go, kubernetes-backup-and-dr-velero, kubernetes-cost-and-capacity-optimization, kubernetes-resource-management-qos, kubernetes-security-hardening-cis, kubernetes-storage-csi-internals |
| 07 CI/CD | pipeline-caching-strategies, release-strategies-canary-bluegreen, monorepo-vs-polyrepo-pipeline-design, build-reproducibility-and-hermeticity, artifact-promotion-and-immutability, pipeline-security-supply-chain, test-flakiness-and-quarantine-strategies |
| 08 GitOps | argocd-sync-reconciliation, helm-templating-internals, progressive-delivery-metric-analysis, multi-cluster-fleet-management, gitops-repo-structure-patterns, flux-image-automation, crossplane-and-infrastructure-as-data |
| 09 Observability | promql, distributed-tracing-propagation, slo-error-budget-math, cardinality-explosion-and-metric-design, log-aggregation-architecture, alerting-design-burn-rate-multiwindow, opentelemetry-architecture, dashboard-design-principles |
| 10 Incident Mgmt | postmortem-facilitation, incident-command-system, sev-escalation-paging-architecture, status-page-and-external-communication, incident-metrics-mttr-mtta-analysis, multi-team-incident-coordination, postmortem-anti-patterns |
| 11 Security | secrets-management-envelope-encryption, supply-chain-security-sbom-signing, kubernetes-rbac-deep-mechanics, container-image-scanning-internals, threat-modeling-methodology, waf-and-l7-protection, incident-response-forensics |
| 12 Databases | replication-consistency-cap-theorem, backup-restore-strategies, database-sharding-strategies, query-optimization-and-explain-plans, connection-pooling-internals, distributed-transactions-two-phase-commit, time-series-database-internals |
| 13 Messaging | kafka-internals-partitions-offsets, kinesis-vs-kafka-architecture, schema-evolution-and-registry, pulsar-architecture, change-data-capture-patterns, fifo-ordering-and-partitioning-strategies |
| 14 Scripting | bash-advanced-traps-subshells, python-async-for-ops-tooling, ansible-internals-and-performance, structured-logging-in-scripts, go-for-cli-tooling, secure-secret-handling-in-automation |
| 15 Architecture | distributed-systems-failure-modes, caching-strategies, saga-pattern-compensating-transactions, cqrs-event-sourcing, api-gateway-and-bff-patterns, idempotency-keys-and-exactly-once-apis, multi-region-active-active-architecture |
| 16 SRE Practices | error-budget-policy-design, capacity-planning-math, toil-measurement-frameworks, sli-sampling-and-measurement-bias, sre-team-topologies-and-engagement-models, reliability-as-a-feature-prioritization, sre-metrics-dashboards-executive-reporting |
| 17 System Design | back-of-envelope-estimation, consistent-hashing-sharding, case-studies, case-study-news-feed-system, case-study-distributed-job-scheduler, case-study-file-storage-and-sync-service, case-study-distributed-rate-limiter-at-scale, estimation-pitfalls-and-sanity-checks |
| 18 Identity | oauth2-oidc-flows, saml-sso-federation, zero-trust-architecture, workload-identity-federation-cloud, passkeys-and-webauthn, authorization-policy-engines-opa-cedar, identity-provider-outage-blast-radius, secrets-rotation-automation-patterns |
| 19 Service Mesh | spiffe-spire-workload-identity |
| 20 FinOps | kubernetes-cost-rightsizing, unit-economics-methodology |
| 21 Testing & QE | load-testing-methodology, chaos-engineering-principles |
| 22 Algorithms | advanced-data-structures, backtracking-and-combinatorics, binary-search-patterns, bit-manipulation-and-bitmask-dp, concurrency-interview-problems, dynamic-programming-mastery, faang-interview-playbook, graph-algorithms-mastery, greedy-proofs-and-exchange-arguments, string-algorithms-kmp-hashing, tree-algorithms-and-lca |
| 23 Kafka | kafka-performance-tuning, kafka-security-hardening, kafka-streams-internals, kafka-troubleshooting-playbook, kraft-consensus-and-metadata, log-compaction-internals, mirrormaker-multi-datacenter, partition-reassignment-and-rebalancing-ops |
| 24 PostgreSQL | index-internals-btree-gin-brin, lock-contention-and-zero-downtime-migrations, mvcc-and-vacuum-internals, pitr-and-backup-tooling, postgresql-performance-tuning, postgresql-replication-and-failover, postgresql-troubleshooting-playbook, wal-checkpoints-and-durability |
