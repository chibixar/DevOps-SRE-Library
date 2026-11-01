# Глоссарий

Алфавитные, однострочные определения акронимов и терминов, используемых в библиотеке. Кросс-тематический справочник — если встретили незнакомый термин в любом файле Tier 1/2/3, сначала проверьте здесь.

## A
- **ABAC** — Attribute-Based Access Control; авторизация на основе атрибутов пользователя/ресурса/окружения, а не фиксированных ролей.
- **ACID** — Atomicity, Consistency, Isolation, Durability; транзакционные гарантии в реляционных базах данных.
- **ACL** — Access Control List; упорядоченный список правил разрешения/запрета доступа к ресурсу.
- **ADR** — Architecture Decision Record; короткий документ, фиксирующий значимое архитектурное решение и его обоснование.
- **AFT** — Account Factory for Terraform; пайплайн выпуска аккаунтов AWS Control Tower на базе Terraform.
- **AIMD** — Additive Increase, Multiplicative Decrease; базовый алгоритм управления перегрузкой в TCP (и основа клиентского rate limiting/backoff).
- **AMI** — Amazon Machine Image; шаблон для запуска инстансов EC2.
- **APF** — API Priority and Fairness; механизм API-сервера Kubernetes, который ставит запросы в очереди и справедливо делит пропускную способность между уровнями приоритета, заменяя плоские лимиты `--max-requests-inflight`.
- **ARN** — Amazon Resource Name; формат глобально уникального идентификатора ресурсов в AWS.
- **ASG** — Auto Scaling Group; конструкция AWS, поддерживающая целевой размер флота EC2-инстансов.
- **AuthN** — Authentication; проверка подлинности (кто вы).
- **AuthZ** — Authorization; проверка прав доступа (что вам разрешено).

## B
- **Backoff (экспоненциальный)** — стратегия повторных попыток, при которой время ожидания между retry растёт экспоненциально, часто с jitter, чтобы избежать thundering herd.
- **Bastion host** — защищённый jump-сервер, служащий единственной точкой входа в приватную сеть.
- **BFF** — Backend-For-Frontend; отдельный API gateway под каждый тип клиента (mobile, web), заточенный под его конкретные потребности в данных, вместо одного общего универсального шлюза.
- **BGP** — Border Gateway Protocol; path-vector протокол маршрутизации, связывающий автономные системы интернета друг с другом через анонсы AS_PATH.
- **Blue-green deployment** — стратегия релиза с двумя идентичными окружениями, атомарным переключением трафика со старого (blue) на новое (green).
- **BookKeeper** — распределённая система хранения логов Apache; слой хранения Pulsar, отделённый от его stateless слоя брокеров/обслуживания.
- **Break-glass** — аварийная, намеренно вынесенная за обычный контур процедура доступа (например, локальная учётная запись администратора), не зависящая от основного identity provider; используется, когда сам IdP недоступен.
- **Bulkhead pattern** — изоляция ресурсов (пулы потоков, соединений) по каждой зависимости отдельно, чтобы один отказ не исчерпал общую ёмкость.

## C
- **CAP-теорема** — распределённая система может гарантировать одновременно только два из трёх свойств: Consistency, Availability, Partition tolerance; на практике partition tolerance обязательна, поэтому реальный trade-off — C vs A.
- **CD** — Continuous Delivery/Deployment; автоматизация доставки проверенного кода в продакшн (delivery = ручной gate, deployment = полностью автоматически).
- **CFN** — AWS CloudFormation; нативный для AWS инструмент IaC.
- **CGroups** — Control Groups; механизм ядра Linux для ограничения/учёта использования ресурсов (CPU, память, I/O) по группам процессов.
- **CI** — Continuous Integration; частое слияние и проверка изменений кода через автоматизированную сборку/тесты.
- **CIDR** — Classless Inter-Domain Routing; нотация для диапазонов IP-адресов (например, 10.0.0.0/16).
- **CNAME** — Canonical Name record; DNS-запись, создающая алиас одного доменного имени на другое.
- **CNI** — Container Network Interface; спецификация плагинов, используемая Kubernetes для настройки сети подов.
- **ConfigMap** — объект Kubernetes для хранения неконфиденциальной конфигурации в формате ключ-значение.
- **Conntrack** — подсистема отслеживания соединений в ядре Linux; лежит в основе NAT и stateful firewall (iptables/nftables).
- **Consistent hashing** — схема хеширования, минимизирующая перераспределение данных при добавлении/удалении узлов из hash ring.
- **containerd** — демон управления жизненным циклом контейнеров между Docker/Kubernetes и `runc`; отвечает за pull/распаковку образов, snapshot'ы и запускает отдельный shim-процесс на каждый контейнер.
- **COW** — Copy-on-Write; отложенное дублирование данных до момента записи (используется в файловых системах, слоях образов контейнеров, fork()).
- **CRD** — Custom Resource Definition; механизм расширения API Kubernetes пользовательскими типами ресурсов.
- **CRI** — Container Runtime Interface; gRPC API, через который kubelet общается с container runtime (containerd/CRI-O) без прямой зависимости от Docker.
- **CSI** — Container Storage Interface; спецификация плагинов, используемая Kubernetes для предоставления хранилища.
- **CVE** — Common Vulnerabilities and Exposures; публичный идентификатор известной уязвимости безопасности.
- **Cedar** — язык политик авторизации от AWS, рассчитанный на читаемые человеком и поддающиеся анализу/верификации политики; альтернатива Rego/OPA.
- **Chargeback** — практика FinOps, при которой облачные расходы реально списываются с бюджета команды-владельца, в отличие от showback (только видимость).
- **Chaos engineering** — намеренное внесение ограниченных отказов в систему, чтобы проверить, что её механизмы устойчивости действительно работают, относительно заранее заданной гипотезы об устойчивом состоянии (steady state).
- **CIS Benchmark** — стандарт hardening от Center for Internet Security; эталонный чеклист, по которому `kube-bench` и подобные инструменты аудируют конфигурацию кластера/узлов.
- **CQRS** — Command Query Responsibility Segregation; разделение модели записи и модели чтения, чтобы каждая могла масштабироваться и развиваться независимо.
- **Contract testing** — проверка того, что два независимо деплоящихся сервиса согласны о форме интерфейса (через записанные «pact»-контракты), без запуска полной реализации любой из сторон.
- **CRDT** — Conflict-free Replicated Data Type; структура данных, автоматически и детерминированно объединяющая конкурентные изменения; используется для разрешения конфликтов записи в active-active multi-region.
- **Crossplane** — Kubernetes-native инструмент, создающий реальную облачную инфраструктуру через CRD и паттерн reconciliation loop («Infrastructure as Data»).

## D
- **DaemonSet** — объект Kubernetes, гарантирующий запуск копии пода на каждом (или выбранном подмножестве) узле.
- **DHCP** — Dynamic Host Configuration Protocol; автоматическое назначение IP-адресов.
- **DLQ** — Dead Letter Queue; место назначения для сообщений, многократно не прошедших обработку.
- **DNS** — Domain Name System; иерархическое разрешение имён в IP-адреса.
- **DORA metrics** — deployment frequency, change lead time, failed deployment recovery time (throughput); change fail rate, deployment rework rate (instability). Раньше — «four keys», а recovery time называли MTTR.
- **DRY** — Don't Repeat Yourself; принцип проектирования, в частности основное ценностное предложение Terragrunt поверх «сырого» Terraform.
- **DSR** — Direct Server Return; режим балансировки нагрузки, при котором ответный трафик минует балансировщик.
- **Data plane** — прокси/компоненты, реально находящиеся на пути запроса (например, sidecar'ы Envoy), в отличие от control plane, который их конфигурирует.
- **DCS** — Distributed Consensus Store; внешнее кворумное хранилище (etcd, Consul, ZooKeeper или API Kubernetes), в котором Patroni держит блокировку лидера PostgreSQL.
- **Debezium** — open-source платформа log-based Change Data Capture (CDC): читает WAL/binlog самой базы и передаёт построчные изменения как события.
- **DHCPv6** — DHCP для IPv6; stateful-назначение адресов, используется вместе со SLAAC или вместо него.
- **Алгоритм Дейкстры** — алгоритм кратчайших путей из одной вершины при неотрицательных весах рёбер; `O((V+E) log V)` с бинарной кучей; ломается на отрицательных рёбрах, потому что фиксирует расстояние до вершины при первом извлечении.
- **DSU** — Disjoint Set Union (Union-Find); поддерживает разбиение на множества с операциями объединения и проверки принадлежности одному множеству, амортизированно `O(α(n))` при path compression и union by rank.

## E
- **Envoy** — высокопроизводительный L4/L7 прокси; самая распространённая реализация data plane в основе Istio, Consul Connect и многих API gateway.
- **EBS** — Elastic Block Store; сетевое блочное хранилище AWS для EC2.
- **ECR** — Elastic Container Registry; управляемый AWS реестр образов Docker/OCI.
- **ECS** — Elastic Container Service; нативный для AWS оркестратор контейнеров (отличается от EKS).
- **EFS** — Elastic File System; управляемое AWS разделяемое сетевое файловое хранилище на базе NFS.
- **EKS** — Elastic Kubernetes Service; управляемый AWS control plane Kubernetes.
- **ELB** — Elastic Load Balancer; семейство балансировщиков нагрузки AWS (ALB, NLB, CLB, GWLB).
- **EMF** — Embedded Metric Format; структурированный формат строки лога CloudWatch, автоматически разбираемый в метрики без отдельного вызова `PutMetricData`.
- **ENI** — Elastic Network Interface; виртуальная сетевая карта, подключаемая к инстансам EC2.
- **Envelope encryption** — шифрование данных ключом данных, который затем шифруется мастер-ключом (паттерн KMS).
- **Event Sourcing** — хранение последовательности событий как источника истины и восстановление текущего состояния их повторным проигрыванием вместо хранения только текущего состояния.
- **etcd** — распределённое строго консистентное key-value хранилище на основе Raft; хранилище всего состояния кластера Kubernetes.
- **Exponential backoff** — см. Backoff.

## F
- **Falco** — инструмент runtime-детектирования угроз на основе eBPF/системных вызовов ядра; отмечает аномальное поведение внутри контейнера (например, запуск shell там, где его быть не должно), которое не ловится статическим сканированием образов.
- **Fargate** — serverless compute-слой AWS для контейнеров, доступный как launch type и для ECS, и для EKS; избавляет от управления нижележащими worker-узлами EC2.
- **Feature flag** — runtime-переключатель, отделяющий деплой кода от релиза функциональности; позволяет постепенную раскатку, kill switch и A/B-тестирование без повторного деплоя.
- **Fencing** — предотвращение действий отказавшего/изолированного узла над общими ресурсами (например, STONITH).
- **Fenwick tree (Binary Indexed Tree / BIT)** — компактная структура данных для запросов префиксных сумм с точечными обновлениями за `O(log n)`; константа меньше, чем у дерева отрезков, но применима только к обратимым операциям.
- **FIDO2/WebAuthn** — стандарт аутентификации на криптографии с открытым ключом, лежащий в основе passkeys; устойчив к фишингу, поскольку подписи криптографически привязаны к запрашивающему origin.
- **Finalizer** — механизм Kubernetes, блокирующий удаление объекта до выполнения контроллером операций очистки.
- **FinOps** — финансовые операции облака; дисциплина Inform/Optimize/Operate, в которой стоимость — непрерывная инженерная задача.
- **Flagger** — контроллер progressive delivery (canary/blue-green), обычно используемый в паре с Flux; аналог Argo Rollouts для ArgoCD.

## G
- **GAMMA** — Gateway API for Mesh Management and Administration; расширяет объект `HTTPRoute` из Gateway API с north-south ingress на east-west трафик service mesh: `parentRefs` указывает на Service вместо Gateway.
- **Game day** — запланированная намеренная симуляция инцидента, проверяющая одновременно техническую устойчивость и человеческий процесс реагирования.
- **Gatekeeper (OPA)** — admission controller Kubernetes, применяющий политики OPA/Rego в виде CRD `ConstraintTemplate`/`Constraint`.
- **GiST / GIN / BRIN** — типы индексов PostgreSQL помимо B-tree: GiST для геометрии/диапазонов/nearest-neighbor, GIN для массивов/jsonb/полнотекстового поиска, BRIN — сводки по диапазонам блоков для огромных append-only таблиц с физической упорядоченностью.
- **GitOps** — операционная модель, при которой Git является единственным источником истины для декларативного состояния инфраструктуры/приложений, непрерывно согласуемого агентом (ArgoCD, Flux).
- **gRPC** — высокопроизводительный RPC-фреймворк на основе HTTP/2 и Protocol Buffers.
- **GSI / LSI** — Global/Local Secondary Index; вторичные паттерны доступа DynamoDB — у GSI свой partition key и eventually consistent ёмкость, LSI разделяет partition key и ёмкость базовой таблицы.
- **GVK / GVR** — Group-Version-Kind / Group-Version-Resource; две системы координат типа ресурса в Kubernetes — по GVK клиент/scheme типизирует объект, по GVR API-сервер адресует его на уровне запросов.
- **GWLB** — Gateway Load Balancer; L3-балансировщик AWS для прозрачного встраивания сторонних виртуальных appliance (firewall, IDS/IPS) в путь трафика через инкапсуляцию GENEVE.

## H
- **HAProxy** — высокопроизводительный TCP/HTTP балансировщик нагрузки, часто используемый как слой ingress/LB.
- **HOT (heap-only tuple)** — оптимизация обновлений в PostgreSQL: если не меняется ни одна индексированная колонка и на той же странице есть свободное место, обновление не создаёт новых записей в индексах.
- **HPA** — Horizontal Pod Autoscaler; контроллер Kubernetes, масштабирующий число реплик подов на основе метрик.
- **HRI / MRI** — High Risk Issue / Medium Risk Issue; классы серьёзности находок AWS Well-Architected Review, по которым приоритизируют и ограничивают объём исправлений.
- **HSTS** — HTTP Strict Transport Security; заголовок, принуждающий браузеры использовать HTTPS.
- **HTTP/3 / QUIC** — HTTP поверх QUIC — транспорта на UDP, объединяющего handshake TCP+TLS в один round trip и восстанавливающего потери по каждому stream отдельно, что устраняет head-of-line blocking транспортного уровня, остающийся в HTTP/2.

## I
- **IaC** — Infrastructure as Code; декларативное/программное определение инфраструктуры (Terraform, CloudFormation, Pulumi).
- **IAM** — Identity and Access Management; система AWS (или общая) для authN/authZ облачных ресурсов.
- **ICS** — Incident Command System; структурированная иерархия ролей/реагирования на инциденты, заимствованная из экстренных служб.
- **Идемпотентность** — свойство, при котором многократное применение операции даёт тот же эффект, что и однократное.
- **ImageRepository / ImagePolicy / ImageUpdateAutomation** — Image Automation Controllers во Flux: сканируют registry на новые теги, выбирают тег по политике (например, диапазон semver) и самостоятельно коммитят его обратно в Git.
- **Ingress** — объект API Kubernetes, маршрутизирующий внешний HTTP(S)-трафик внутрь кластера к сервисам.
- **initramfs** — временная корневая файловая система, загружаемая bootloader'ом в RAM; содержит ровно те драйверы/инструменты, что нужны для монтирования настоящей корневой ФС (например, на зашифрованном или нестандартном хранилище) перед передачей ей управления.
- **IOPS** — Input/Output Operations Per Second; метрика производительности хранилища.
- **IRSA** — IAM Roles for Service Accounts; механизм AWS EKS, связывающий роли AWS IAM с service account'ами Kubernetes через OIDC-федерацию.
- **io_uring** — современный интерфейс асинхронного I/O в Linux на кольцевых буферах submission/completion, избавляющий от накладных расходов на syscall на каждую операцию, присущих epoll/aio.
- **ISR** — In-Sync Replicas; реплики Kafka, догнавшие log end offset лидера партиции в пределах `replica.lag.time.max.ms`; только участники ISR могут участвовать в clean leader election.

## J
- **JWT** — JSON Web Token; компактный подписанный формат токена для claims-based аутентификации.

## K
- **k6** — open-source инструмент нагрузочного тестирования со сценариями на скриптах, поддерживающий как closed-loop (на основе VU), так и open-loop (constant arrival rate) генерацию нагрузки.
- **Kafka** — распределённая платформа потоковой передачи событий на основе append-only партиционированного лога.
- **Karpenter** — автоскейлер узлов Kubernetes, создающий узлы подходящего размера напрямую по требованиям pending-подов (в обход ASG/node group) и агрессивно консолидирующий недозагруженные узлы.
- **Kinesis** — полностью управляемый сервис потоковой передачи событий AWS; шарды — его единица параллелизма (аналог партиций Kafka), поддерживают resharding на лету.
- **KRaft** — встроенный в Kafka кворум метаданных на Raft (лог `__cluster_metadata`), заменивший внешний ансамбль ZooKeeper; единственный режим начиная с Kafka 4.0.
- **kubelet** — агент узла, обеспечивающий запуск и работоспособность контейнеров, описанных в PodSpec.
- **kube-proxy** — компонент узла, реализующий абстракцию Service в Kubernetes через правила iptables/IPVS/eBPF.
- **KMS** — Key Management Service; управляемый сервис для создания и контроля ключей шифрования.
- **Kyverno** — Kubernetes-native движок политик на обычном YAML (без Rego) для валидации, мутации и генерации ресурсов через admission webhooks.

## L
- **Перцентиль задержки (p50/p95/p99)** — значение, ниже которого попадает X% наблюдаемых задержек; p99 отражает хвостовую задержку.
- **LCA** — Lowest Common Ancestor; самый глубокий узел дерева, являющийся предком двух заданных узлов (классика алгоритмических собеседований).
- **LCS** — Longest Common Subsequence; классическая DP по двум последовательностям, `dp[i][j]` по префиксам обеих строк, `O(nm)`.
- **Leader election** — процесс распределённой координации, выбирающий один узел в качестве координатора/primary.
- **LEO** — Log End Offset; следующий offset, который будет записан на реплике партиции Kafka.
- **LIS** — Longest Increasing Subsequence; DP за `O(n²)` либо `O(n log n)` через patience sorting/бинарный поиск по массиву `tails`.
- **LSM-дерево** — Log-Structured Merge tree; оптимизированная под запись структура хранения (memtable + неизменяемые отсортированные SSTable, объединяемые фоновой compaction), лежащая в основе многих NoSQL/time-series баз данных.
- **LSN** — Log Sequence Number; позиция в байтах в потоке WAL PostgreSQL; отставание репликации измеряется как разница LSN.
- **LSO** — Last Stable Offset; граница, до которой может читать consumer Kafka с `read_committed`, — её удерживает любая открытая транзакция.

## M
- **macvlan** — сетевой драйвер Docker, дающий контейнеру собственный MAC-адрес, так что он виден в физической сети как отдельное устройство.
- **MFA** — Multi-Factor Authentication; многофакторная аутентификация.
- **mTLS** — Mutual TLS; взаимная аутентификация клиента и сервера по сертификатам.
- **MTTR** — Mean Time To Recovery (или Repair); среднее время восстановления сервиса после инцидента.
- **MTU** — Maximum Transmission Unit; максимальный размер пакета, который может пройти по сетевому каналу без фрагментации.
- **Multi-account landing zone** — структура аккаунтов под управлением AWS Organizations/Control Tower (management, log archive, security, workload-аккаунты по окружениям) с SCP в качестве потолка разрешений над ними.
- **MVCC** — Multi-Version Concurrency Control; читатели не блокируют писателей и наоборот: хранится несколько версий строк (помеченных `xmin`/`xmax` в PostgreSQL), а видимость определяется для каждого snapshot.

## N
- **NACL** — Network Access Control List; stateless firewall на уровне подсети в AWS VPC.
- **NAT** — Network Address Translation; перезапись IP-адресов в заголовках пакетов (чаще всего для исходящего трафика из приватной сети в публичную).
- **NAT64/DNS64** — механизмы перехода на IPv6, позволяющие IPv6-only клиентам обращаться к IPv4-only ресурсам через транслирующий шлюз.
- **nftables** — современный фреймворк фильтрации пакетов в Linux, заменяющий iptables.
- **NodePort** — тип Service в Kubernetes, открывающий порт на IP-адресе каждого узла.
- **NUMA** — Non-Uniform Memory Access; архитектура многосокетных серверов, в которой каждый сокет обращается к своей локальной памяти быстрее, чем к памяти другого сокета.

## O
- **OAC / OAI** — Origin Access Control / Origin Access Identity; механизмы CloudFront, ограничивающие доступ к S3 origin только через CloudFront, — OAC (с 2022 года) является актуальным подходом, OAI — legacy.
- **OCI** — Open Container Initiative; определяет две разные спецификации — Image Spec (формат образа на диске/в registry) и Runtime Spec (как runtime вроде `runc` настраивает и запускает контейнер).
- **OIDC** — OpenID Connect; слой идентификации поверх OAuth2, предоставляющий аутентификацию (ID-токены).
- **OOM killer** — механизм ядра Linux, завершающий процессы при критической нехватке памяти.
- **OPA** — Open Policy Agent; универсальный движок политик (язык Rego), часто используемый для admission control в Kubernetes и вынесенной авторизации.
- **OpenTelemetry (OTel)** — вендор-независимый фреймворк/SDK observability, унифицирующий инструментирование метрик, трейсов и логов, с компонентом Collector для обработки и экспорта в пайплайне.

## P
- **Patroni** — де-факто стандартный HA-менеджер PostgreSQL; использует внешний DCS (etcd/Consul/ZooKeeper/API Kubernetes) для выбора лидера через блокировку с TTL и сам понижает себя, если блокировку не удаётся продлить.
- **PDB** — Pod Disruption Budget; объект Kubernetes, ограничивающий количество добровольных нарушений работы набора подов.
- **PITR** — Point-In-Time Recovery; восстановление базы данных к точному моменту времени с помощью базового бэкапа + replay WAL/binlog.
- **PKCE** — Proof Key for Code Exchange; расширение OAuth2, защищающее Authorization Code flow для публичных клиентов.
- **PromQL** — Prometheus Query Language; язык запросов для time-series данных Prometheus.
- **PSP / PSA / PSS** — PodSecurityPolicy (удалён в 1.25) / Pod Security Admission (встроенный контроллер ему на замену) / Pod Security Standards (три фиксированных профиля — Privileged, Baseline, Restricted, — которые PSA применяет через метки namespace).
- **pgBackRest** — инструмент параллельного физического бэкапа PostgreSQL (full/diff/incremental) с delta restore и шифрованием; самый полный вариант в семействе WAL-G/Barman/pgBackRest.
- **Pulsar** — Apache Pulsar; платформа потоковой передачи событий, отделяющая stateless брокеры от выделенного распределённого слоя хранения (BookKeeper), в отличие от объединённой модели брокер/хранилище в Kafka.
- **PV / PVC** — PersistentVolume / PersistentVolumeClaim; абстракция хранилища в Kubernetes, отделяющая поды от физического хранилища.

## Q
- **QEMU** — эмулятор/виртуализатор машин; при сборке контейнеров используется в режиме user-mode эмуляции для выполнения инструкций чужой архитектуры во время multi-arch сборки образов.
- **QoS (Kubernetes)** — класс Quality of Service (`Guaranteed`/`Burstable`/`BestEffort`), выводимый из requests/limits пода и определяющий порядок eviction при нехватке ресурсов на узле.
- **QPS** — Queries Per Second; запросов в секунду.
- **Кворум (quorum)** — минимальное число узлов, которое должно согласиться, чтобы распределённая операция (чтение/запись/выборы) прошла успешно.
- **QUIC** — см. HTTP/3.

## R
- **RAFT** — алгоритм консенсуса для поддержания реплицированного лога в кластере узлов (используется в etcd).
- **RBAC** — Role-Based Access Control; контроль доступа на основе ролей.
- **RCO** — Recovery Consistency Objective; допустимая степень несогласованности данных между сервисами после failover при disaster recovery (например, может ли заказ существовать без записи о платеже).
- **RCP** — Resource Control Policy; guardrail AWS Organizations (с ноября 2024), ограничивающий, что можно делать *с* ресурсами в member-аккаунтах независимо от вызывающего, — аналог SCP со стороны ресурса.
- **RDS** — Relational Database Service; управляемая реляционная база данных AWS.
- **Rego** — декларативный язык политик OPA.
- **RocksDB** — встраиваемое key-value хранилище (LSM-дерево), используемое как локальный движок state store в Kafka Streams и подобных фреймворках потоковой обработки.
- **RPKI** — Resource Public Key Infrastructure; криптографически проверяет, что анонс маршрута BGP разрешён законным владельцем адресного пространства, снижая риск перехвата маршрутов (route hijack).
- **RPO** — Recovery Point Objective; максимально допустимая потеря данных, измеряемая во времени.
- **RTO** — Recovery Time Objective; максимально допустимое время простоя во время восстановления.
- **RTT** — Round-Trip Time; время кругового пробега пакета.
- **runc** — референсная реализация OCI Runtime Spec; низкоуровневый инструмент, который непосредственно создаёт namespace'ы/cgroups и выполняет exec entrypoint-процесса контейнера.
- **Rootless containers** — режим контейнерного движка, при котором весь демон (а не только процесс в контейнере) работает от непривилегированного пользователя хоста через user namespaces, что закрывает целый класс эскалаций от компрометации демона до root на хосте.

## S
- **Saga pattern** — альтернатива 2PC для микросервисов: последовательность локальных транзакций с компенсирующими действиями, отменяющими предыдущие шаги при сбое последующего; бывает choreography-based (на событиях) или orchestration-based (с центральным координатором).
- **SAML** — Security Assertion Markup Language; XML-based протокол обмена утверждениями об аутентификации/авторизации (SSO).
- **SASL** — Simple Authentication and Security Layer; подключаемый фреймворк аутентификации (механизмы `PLAIN`, `SCRAM`, `GSSAPI`/Kerberos, `OAUTHBEARER`), используемый Kafka и другими протоколами.
- **SBOM** — Software Bill of Materials; перечень компонентов/зависимостей программного артефакта.
- **SCC** — Strongly Connected Components; максимальное множество вершин ориентированного графа, в котором каждая достижима из каждой; ищется алгоритмом Косарайю (2 прохода DFS) или Тарьяна (1 DFS, массивы `low`/`disc`), оба за `O(V+E)`.
- **Schema Registry** — централизованный сервис (например, Confluent Schema Registry), версионирующий схемы событий и обеспечивающий совместимость (backward/forward/full) между независимо развивающимися producer'ами и consumer'ами.
- **SCP** — Service Control Policy; guardrail AWS Organizations, задающий потолок разрешений (а не выдающий их) для аккаунтов/OU.
- **SCRAM** — Salted Challenge Response Authentication Mechanism; SASL-механизм (например, `SCRAM-SHA-256`), хранящий солёные хеши паролей вместо открытого текста; используется в Kafka и PostgreSQL.
- **Segment tree (дерево отрезков)** — структура данных на бинарном дереве с запросами на отрезке и точечным обновлением (а с lazy propagation — и обновлением на отрезке) за `O(log n)`; универсальнее дерева Фенвика, но с большей константой.
- **Showback** — практика FinOps: отчёт о расходах по командам для видимости без реального списания с их бюджета (ср. chargeback).
- **SIGTERM / SIGKILL** — сигналы Unix; SIGTERM запрашивает корректное завершение (перехватывается), SIGKILL принудительно завершает (не перехватывается).
- **SLA** — Service Level Agreement; контрактное обязательство с последствиями за нарушение.
- **SLAAC** — Stateless Address Autoconfiguration; механизм IPv6, позволяющий хосту самому назначить себе адрес из префиксов, анонсируемых маршрутизатором, без DHCP-сервера.
- **SLI** — Service Level Indicator; измеримая метрика поведения сервиса (например, задержка запроса).
- **SLO** — Service Level Objective; целевое значение/диапазон для SLI.
- **SPIFFE** — Secure Production Identity Framework For Everyone; стандарт криптографически проверяемой короткоживущей идентичности нагрузки, не зависящей от сетевого расположения.
- **SPIRE** — The SPIFFE Runtime Environment; референсная реализация, выдающая SVID на основе платформенной аттестации узла/нагрузки.
- **SPOF** — Single Point of Failure; единая точка отказа.
- **Shim (containerd-shim)** — долгоживущий переподчинённый (re-parented) процесс, управляющий жизненным циклом одного запущенного контейнера и сохраняющий его живым при перезапусках демона containerd.
- **SSI** — Serializable Snapshot Isolation; реализация уровня изоляции Serializable в PostgreSQL — не добавляет блокирующих блокировок, а отслеживает read/write зависимости и прерывает одну из транзакций обнаруженной опасной структуры (ловит write skew, который пропускает Repeatable Read).
- **STRIDE** — фреймворк моделирования угроз, перечисляющий Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege.
- **STS** — Security Token Service; сервис AWS, выдающий временные учётные данные.
- **StatefulSet** — объект Kubernetes, управляющий stateful-подами со стабильной идентичностью и упорядоченным развёртыванием/масштабированием.
- **STONITH** — Shoot The Other Node In The Head; техника fencing, принудительно отключающая подозрительный узел.
- **SVID** — SPIFFE Verifiable Identity Document; собственно криптографическое доказательство (X.509 или JWT) идентичности SPIFFE, намеренно короткоживущее.

## T
- **Terratest** — библиотека тестирования IaC на Go, которая реально создаёт инфраструктуру в sandbox, проверяет её и затем уничтожает, — в отличие от статического анализа (`validate`/`tflint`/`checkov`).
- **TGW** — Transit Gateway; управляемый AWS хаб, соединяющий множество VPC/on-prem сетей через единую конструкцию маршрутизации вместо full mesh из VPC peering.
- **Trie (префиксное дерево)** — древовидная структура данных, хранящая строки по общим префиксам; `insert`/`search`/`startsWith` — за `O(L)` от длины ключа независимо от числа хранимых ключей.
- **Two-Phase Commit (2PC)** — протокол распределённых транзакций (фаза prepare, затем фаза commit), гарантирующий атомарность между участниками ценой блокировки при отказе координатора посреди протокола; на границах микросервисов в основном вытеснен паттерном Saga.
- **TLS** — Transport Layer Security; криптографический протокол защиты сетевого соединения.
- **Toil** — ручная, повторяющаяся, автоматизируемая операционная работа, масштабирующаяся линейно с ростом сервиса (терминология SRE).
- **TSP** — Travelling Salesman Problem (задача коммивояжёра); каноническая задача bitmask DP (`dp[mask][i]`), экспоненциальная, но решаемая при `n ≲ 20`.
- **TTL** — Time To Live; счётчик истечения срока действия для кешированных данных, DNS-записей или пакетов (hop limit).

## U
- **UDP** — User Datagram Protocol; connectionless, ненадёжный транспортный протокол.

## V
- **vcluster** — виртуальный кластер Kubernetes: полноценный API-сервер/control plane, работающий в виде подов в namespace хост-кластера; даёт тенантам изоляцию на уровне control plane при общих узлах/ядре хоста.
- **Velero** — инструмент backup/restore и disaster recovery для Kubernetes: снимает состояние объектов кластера и (через плагины) данные persistent volume.
- **veth pair** — пара виртуальных Ethernet-устройств, работающая как кабель между namespace'ами; примитив в основе сети контейнеров/подов (bridge, CNI-плагины).
- **VIP** — Virtual IP; адрес, не привязанный к одному физическому интерфейсу, которым владеет и который переносит при failover балансировщик или HA-кластер (например, primary PostgreSQL под управлением Patroni).
- **VPA** — Vertical Pod Autoscaler; контроллер Kubernetes, наблюдающий за потреблением ресурсов подами и предлагающий подобранные requests/limits (`updateMode: Off`) или применяющий их (`Initial`, `Recreate`, `InPlaceOrRecreate`, `InPlace`; `Auto` deprecated).
- **VPC** — Virtual Private Cloud; логически изолированная сеть внутри облачного провайдера.
- **VPC Peering** — прямое сетевое соединение между двумя VPC на уровне маршрутизации.
- **VXLAN** — Virtual Extensible LAN; протокол инкапсуляции поверх UDP, позволяющий overlay-сети охватывать несколько физических хостов (используется драйвером `overlay` в Docker и многими CNI-плагинами Kubernetes).

## W
- **WAF** — Web Application Firewall; инспекция L7-трафика (по сигнатурам или аномалиям) перед приложением, например с OWASP Core Rule Set в качестве распространённого базового набора сигнатур.
- **WAL** — Write-Ahead Log; механизм обеспечения durability, при котором изменения логируются до применения к основному хранилищу данных.
- **WebAuthn** — см. FIDO2/WebAuthn.
- **Webhook (admission)** — callback API-сервера Kubernetes (validating/mutating), вызываемый перед сохранением объекта.
- **Workload API** — стандартизованный SPIFFE локальный gRPC-интерфейс, через который нагрузка (или её sidecar) получает актуальный SVID и trust bundle без прямой работы с файлами сертификатов.

## X
- **XFS / ext4** — распространённые типы файловых систем Linux; XFS предпочтительнее для больших файлов/параллельного I/O, ext4 — универсальный выбор по умолчанию.
- **XID** — Transaction ID; 32-битный счётчик транзакций PostgreSQL — при wraparound (повторном использовании без freeze) старые кортежи как будто исчезли бы, что предотвращается freeze со стороны VACUUM.

## Y
- **YAML** — «YAML Ain't Markup Language»; человекочитаемый формат сериализации данных, повсеместно используемый в конфигурациях Kubernetes/CI.

## Z
- **Zero trust** — модель безопасности, не предполагающая неявного доверия на основе сетевого расположения; каждый запрос аутентифицируется/авторизуется независимо от источника.
- **Zookeeper** — сервис распределённой координации (выборы лидера, конфигурация, нейминг), исторически использовавшийся Kafka до появления KRaft.
- **ztunnel** — общий per-node компонент режима Istio ambient, обеспечивающий L4 mTLS/маршрутизацию для всех подов узла без sidecar'ов в каждом поде.
