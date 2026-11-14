# Kubernetes

## Оглавление
- [Архитектура Control Plane](#архитектура-control-plane)
- [etcd](#etcd)
- [API Machinery и client-go](#api-machinery-и-client-go)
- [Компоненты Worker-узла](#компоненты-worker-узла)
- [Паттерн цикла согласования](#паттерн-цикла-согласования)
- [Pod'ы](#podы)
- [Deployment](#deployment)
- [StatefulSet](#statefulset)
- [DaemonSet](#daemonset)
- [Job и CronJob](#job-и-cronjob)
- [Сравнение рабочих нагрузок](#сравнение-рабочих-нагрузок)
- [Service и DNS](#service-и-dns)
- [Сетевая модель кластера: CNI и kube-proxy](#сетевая-модель-кластера-cni-и-kube-proxy)
- [Network Policy](#network-policy)
- [Ingress и Gateway API](#ingress-и-gateway-api)
- [ConfigMap и Secret](#configmap-и-secret)
- [Хранилище: PV, PVC и CSI](#хранилище-pv-pvc-и-csi)
- [Namespace и Resource Quota](#namespace-и-resource-quota)
- [Планирование (Scheduling)](#планирование-scheduling)
- [Health-пробы](#health-пробы)
- [Resource Requests, Limits и QoS](#resource-requests-limits-и-qos)
- [Автомасштабирование: HPA, VPA и автомасштабирование узлов](#автомасштабирование-hpa-vpa-и-автомасштабирование-узлов)
- [Pod Disruption Budget](#pod-disruption-budget)
- [Оптимизация стоимости и ёмкости](#оптимизация-стоимости-и-ёмкости)
- [RBAC](#rbac)
- [Pod Security Standards и admission](#pod-security-standards-и-admission)
- [Admission Control и policy-движки](#admission-control-и-policy-движки)
- [Защитное усиление и CIS](#защитное-усиление-и-cis)
- [Модели multi-tenancy изоляции](#модели-multi-tenancy-изоляции)
- [Custom Resource и операторы](#custom-resource-и-операторы)
- [Backup и Disaster Recovery](#backup-и-disaster-recovery)
- [Обновление кластера](#обновление-кластера)
- [Основы kubectl](#основы-kubectl)
- [Framework для troubleshooting](#framework-для-troubleshooting)
- [Типичные production-сбои](#типичные-production-сбои)

---

## Архитектура Control Plane

Control plane хранит желаемое состояние и принимает решения по планированию/оркестрации. В управляемых предложениях (EKS, GKE, AKS) он работает в инфраструктуре провайдера; kubeadm-кластеры запускают его как статические поды на control-plane узлах.

| Компонент | Ответственность |
|---|---|
| `kube-apiserver` | Единственный компонент, обращающийся к etcd; аутентифицирует, авторизует, допускает (admission), валидирует, сохраняет; обслуживает REST + watch |
| `etcd` | Raft-реплицированное, строго консистентное key-value хранилище всего состояния кластера |
| `kube-scheduler` | Привязывает незапланированные поды (`spec.nodeName` пусто) к узлам через filter → score |
| `kube-controller-manager` | Основные циклы управления — Deployment, ReplicaSet, Node, EndpointSlice, Job, GC, namespace |
| `cloud-controller-manager` | Специфичная для облака логика — балансировщики нагрузки, метаданные узлов, жизненный цикл узлов, маршруты — вынесена из ядра |

```text
   kubectl / controllers / kubelets
                | HTTPS + watch
                v
        +----------------+       +------+
        | kube-apiserver | <---> | etcd |
        +----------------+       +------+
           ^           ^
           |           |
   +-----------+  +--------------------------+
   | scheduler |  | controller-manager / CCM |
   +-----------+  +--------------------------+
```

- **HA** — apiserver stateless, масштабируется за балансировщиком; scheduler и controller-manager работают active/passive через `Lease` в `kube-system`.
- **Health** — `kubectl get --raw='/readyz?verbose'` перечисляет проверки apiserver, включая etcd; `kubectl get lease -n kube-system kube-scheduler` показывает лидера.

> **Ключевая мысль:** каждый компонент, кроме apiserver, обращается к состоянию кластера только через REST/watch-интерфейс apiserver — доступность apiserver является самой критичной зависимостью.

**Подводный камень:** etcd может быть здоров, пока кластер мёртв — при недоступном apiserver ничто не читает и не пишет состояние; работающие поды выживают только потому, что kubelet-ы сохраняют то, что у них уже есть.

---

## etcd

etcd хранит каждый объект под `/registry/<resource>/<namespace>/<name>`. Записи идут через Raft: лидер добавляет запись в свой WAL, реплицирует и коммитит после того, как кворум выполнил fsync. Подробнее: [etcd и внутреннее устройство control plane](deep-dives/etcd-control-plane-internals.deep-dive.md).

| Участников | Кворум | Переносимых отказов |
|---|---|---|
| 1 | 1 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 (нет выигрыша относительно 3) |
| 5 | 3 | 2 |

| Лимит / метрика | Значение | Эффект |
|---|---|---|
| `--quota-backend-bytes` | 2 ГиБ по умолчанию, рекомендуемый максимум ~8 ГиБ | Превышение → алярм `NOSPACE`, кластер read-only |
| Максимальный размер запроса | ~1.5 МиБ | Огромные ConfigMap/CR отклоняются |
| `etcd_disk_wal_fsync_duration_seconds` p99 | < 10 мс | Медленный диск → выборы лидера, задержки apiserver |
| `etcd_disk_backend_commit_duration_seconds` p99 | < 25 мс | Медленные коммиты тормозят путь записи |
| `etcd_server_leader_changes_seen_total` | ~стабильно | Частые смены = проблемы с диском или сетью |

```bash
etcdctl --endpoints=https://127.0.0.1:2379 --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint status --cluster -w table     # лидер, размер БД, raft-индекс по участнику
etcdctl alarm list                        # NOSPACE?
etcdctl defrag --cluster                  # вернуть место на диске после компакции; кратко блокирует участника
```

- **Компакция vs дефрагментация** — apiserver компактит старые ревизии каждые 5 мин (логическое освобождение); дефрагментация реально возвращает место на диске.
- **Watch cache** — apiserver держит один etcd-watch на тип ресурса и раздаёт события клиентам из своего кэша.
- **Диск** — etcd зависит от fsync; выделенный low-latency SSD, никогда не разделяемый с шумными нагрузками.

**Подводный камень:** чётное число участников добавляет вероятность отказа без выигрыша в отказоустойчивости; контроллеры, спамящие событиями, могут вытолкнуть БД за квоту, что проявляется как «кластер read-only», а не как постепенное замедление.

---

## API Machinery и client-go

Каждый запрос — `kubectl`, контроллер, kubelet — проходит один конвейер. Подробнее: [API machinery и client-go](deep-dives/kubernetes-api-machinery-and-client-go.deep-dive.md).

```text
request -> authentication -> authorization (RBAC) -> mutating admission
        -> schema validation -> validating admission -> etcd write -> watch events
```

- **GVR / GVK** — Group/Version/Resource — это REST-путь (`/apis/apps/v1/namespaces/x/deployments`); Group/Version/Kind — тип тела.
- **Storage version** — для каждого ресурса в etcd хранится одна версия; apiserver конвертирует при чтении/записи, поэтому `v1` и `v1beta1` — это представления одного объекта.
- **resourceVersion** — ревизия etcd на каждом объекте; основа для watch'ей и оптимистичной конкурентности.

```text
apiserver --LIST+WATCH--> Reflector --> DeltaFIFO --> Indexer (локальный кэш)
                                                  \--> handlers --> workqueue --> reconcile()
```

| Механизм | Что делает | Режим отказа |
|---|---|---|
| LIST + WATCH | Снимок, затем поток с этого `resourceVersion` | Слишком старый → `410 Gone` → relist |
| Watch bookmarks | Периодические обновления RV без изменения объекта | Без них — больше relist'ов после переподключения |
| Shared informer | Один кэш на тип на процесс | Чтения из кэша могут быть устаревшими |
| Workqueue | Дедупликация ключей, retry с ограничением скорости | Горячий цикл, если reconcile всегда ошибается |
| Оптимистичная конкурентность | Update несёт `resourceVersion` | Устарел → `409 Conflict`; повторный GET и retry |
| Server-side apply | `managedFields` фиксирует, какое поле каким менеджером управляется | Конфликт с другим менеджером; `--force-conflicts` забирает владение |
| Finalizer'ы | Удаление ставит `deletionTimestamp`; объект остаётся, пока `metadata.finalizers` не пуст | Отсутствующий контроллер → застрявший `Terminating` |
| ownerReferences | GC удаляет зависимые объекты (`--cascade=background/foreground/orphan`) | Осиротевшие объекты остаются с `orphan` |
| API Priority and Fairness | `FlowSchema` → `PriorityLevelConfiguration`; очередь, затем `429` | Один болтливый клиент морит голодом весь свой уровень |

```bash
kubectl api-resources --verbs=list -o wide
kubectl apply --server-side --field-manager=ci -f app.yaml   # без лимита 256 КиБ на аннотацию last-applied
kubectl get deploy web -o yaml --show-managed-fields
kubectl get flowschemas,prioritylevelconfigurations
```

> **Ключевая мысль:** контроллеры level-triggered — они согласуют текущее состояние из кэша, а не из события; пропущенное событие безвредно, устаревший кэш — нет.

**Подводный камень:** контроллер, делающий неограниченные LIST без informer'ов, может перегрузить etcd и вызвать срабатывание APF для всего кластера.

---

## Компоненты Worker-узла

| Компонент | Ответственность |
|---|---|
| `kubelet` | Отслеживает поды, назначенные его узлу; управляет рантаймом через CRI; выполняет пробы; сообщает статус; обеспечивает eviction |
| `kube-proxy` | Реализует Service через iptables/IPVS/nftables (или заменяется eBPF dataplane вроде Cilium) |
| Container-рантайм | containerd/CRI-O; тянет образы, создаёт контейнеры через CRI |
| CNI-плагин | Вызывается рантаймом при создании/удалении sandbox; IP, маршруты, интерфейсы |
| Node lease | `Lease` в `kube-node-lease`, обновляется ~каждые 10 с; пропуски обновлений → `NotReady` |

```bash
kubectl describe node <node>     # ёмкость, allocatable, условия, taint'ы, поды
journalctl -u kubelet -f         # на узле — ошибки рантайма, монтирования, eviction
crictl ps -a; crictl logs <id>   # представление рантайма
```

- **Условия узла** — `Ready`, `MemoryPressure`, `DiskPressure`, `PIDPressure`, `NetworkUnavailable`.
- **Eviction not-ready** — taint'ы `node.kubernetes.io/not-ready` / `unreachable` с `tolerationSeconds: 300` по умолчанию.

**Подводный камень:** `Pending` без `spec.nodeName` — проблема планировщика; назначен, но не стартует — проблема kubelet/рантайма/CNI/CSI — это первая развилка в любой диагностике старта пода.

---

## Паттерн цикла согласования

Каждый контроллер — встроенный или оператор — наблюдает за объектами, сравнивает наблюдаемое состояние со `spec`, и действует, чтобы их сблизить, непрерывно и идемпотентно.

```text
watch(объект) -> сравнить(реальное, желаемое) -> reconcile() -> обновить status -> повторить
```

- **Самоисцеление** — под, удалённый вручную, но принадлежащий ReplicaSet, заменяется на следующем проходе, обычно за секунды.
- **Eventual consistency** — `kubectl apply` возвращается, когда объект сохранён, а не когда мир ему соответствует.
- **generation / observedGeneration** — изменение spec увеличивает `metadata.generation`; контроллер пишет `status.observedGeneration`, как только обработал его.

> **Ключевая мысль:** это самая несущая ментальная модель для любого поведения Kubernetes — [CRD и операторы](deep-dives/custom-resource-definitions-and-operators.deep-dive.md) применяют тот же цикл к кастомным типам.

**Подводный камень:** ручное редактирование ресурса, которым владеет другой контроллер (ReplicaSet Deployment'а, StatefulSet оператора), откатывается на следующем reconcile.

---

## Pod'ы

Pod — наименьшая развёртываемая единица — контейнеры, разделяющие network namespace (один IP, `localhost`), IPC и тома. Sidecar'ы несут вспомогательные функции вроде пересыльщиков логов и mesh-прокси (см. `19-service-mesh`).

```yaml
apiVersion: v1
kind: Pod
metadata: { name: my-pod }
spec:
  terminationGracePeriodSeconds: 30
  initContainers:
    - { name: init-setup, image: busybox:1.36, command: ["sh", "-c", "echo setup"] }
    - { name: log-shipper, image: fluent/fluent-bit:3.0, restartPolicy: Always }  # нативный sidecar
  containers:
    - name: app
      image: myapp:1.0
      ports: [{ containerPort: 8080 }]
      lifecycle: { preStop: { exec: { command: ["sleep", "5"] } } }
```

| Фаза / статус | Значение |
|---|---|
| `Pending` | Принят; идёт планирование, pull образа или init не завершены |
| `Running` | Привязан, минимум один контейнер работает |
| `Succeeded` / `Failed` | Все контейнеры завершились, exit 0 / ненулевой |
| `Init:0/1` | Init-контейнеры выполняются или падают |
| `CrashLoopBackOff` | Рестарты с экспоненциальной задержкой, ограничено 5 мин |

**Последовательность завершения:**

1. Под получает `deletionTimestamp`; он удаляется из EndpointSlice параллельно с шагом 2.
2. kubelet выполняет `preStop`, затем отправляет SIGTERM процессу PID 1.
3. После `terminationGracePeriodSeconds` (по умолчанию 30, включает `preStop`) — SIGKILL.

- **Нативные sidecar'ы** — init-контейнеры с `restartPolicy: Always` стартуют до и останавливаются после основных контейнеров (GA в 1.33).
- **Ephemeral-контейнеры** — добавляются через `kubectl debug`, никогда не перезапускаются, без портов и проб.

**Подводные камни:**
- Обычные init-контейнеры выполняются последовательно до завершения — зависший держит под в `Init:0/1`, что часто ошибочно принимают за проблему приложения.
- Удаление из endpoint'ов гонится с SIGTERM — без короткого sleep в `preStop` rollout'ы теряют запросы в полёте.

---

## Deployment

Deployment управляет ReplicaSet'ами, которые управляют подами — rolling-обновления, откат и масштабирование для stateless-нагрузок.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  replicas: 3
  minReadySeconds: 10
  strategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 1, maxSurge: 1 } }
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers: [{ name: web, image: "myapp:2.0" }]
```

| Поле | По умолчанию | Эффект |
|---|---|---|
| `maxSurge` / `maxUnavailable` | 25% / 25% | Доп. поды разрешены / поды разрешено отсутствовать во время rollout'а |
| `minReadySeconds` | 0 | Время готовности, прежде чем под считается доступным |
| `progressDeadlineSeconds` | 600 | Помечает `Progressing=False`; не откатывает автоматически |
| `revisionHistoryLimit` | 10 | Сколько старых ReplicaSet хранится для отката |
| `strategy.type` | `RollingUpdate` | `Recreate` сначала убивает все старые поды |

```bash
kubectl rollout status deployment/web
kubectl rollout history deployment/web
kubectl rollout undo deployment/web --to-revision=2
kubectl rollout restart deployment/web     # изменение аннотации шаблона → свежие поды
```

**Подводный камень:** любое изменение `.spec.template` (не только образа) создаёт новый ReplicaSet — старые остаются с 0 репликами до `revisionHistoryLimit`; `selector` неизменяем после создания.

---

## StatefulSet

StatefulSet даёт подам стабильную идентичность, стабильное хранилище и упорядоченный жизненный цикл — базы данных, Kafka, кворумные системы. Подробнее: [StatefulSet и паттерны stateful-нагрузок](deep-dives/statefulset-and-stateful-workload-patterns.deep-dive.md).

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: postgres }
spec:
  serviceName: postgres-headless
  replicas: 3
  podManagementPolicy: OrderedReady            # или Parallel
  updateStrategy: { type: RollingUpdate, rollingUpdate: { partition: 0 } }
  persistentVolumeClaimRetentionPolicy: { whenDeleted: Retain, whenScaled: Retain }
  selector: { matchLabels: { app: postgres } }
  template:
    metadata: { labels: { app: postgres } }
    spec:
      containers:
        - name: postgres
          image: postgres:16
          volumeMounts: [{ name: data, mountPath: /var/lib/postgresql/data }]
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: 10Gi } } }
```

| Свойство | Поведение |
|---|---|
| Имена | `postgres-0`, `postgres-1` … стабильны при перепланировании |
| DNS | `postgres-0.postgres-headless.<ns>.svc.cluster.local` через headless Service (`clusterIP: None`) |
| Порядок | Создание 0→N, каждый ждёт, пока предыдущий станет `Running and Ready`; scale-down N→0 |
| Хранилище | Один PVC на ординал (`data-postgres-1`), переподключается к тому же ординалу |
| Scale-down | PVC сохраняются по умолчанию — данные и стоимость остаются |
| Обновления | `RollingUpdate` — сначала самый старший ординал; `partition` для канареек; `OnDelete` для ручного контроля |

- **Partition-канарейка** — `partition: 2` на 3 репликах обновляет только `postgres-2`; снизьте до 0, чтобы завершить.
- **Безопасность кворума** — PDB `maxUnavailable: 1` плюс readiness, отражающая реальное членство в кластере.

**Подводные камни:**
- При `OrderedReady` сломанная ревизия останавливает rollout; отката шаблона недостаточно — удалите застрявший под, чтобы он подхватил откаченный spec.
- Readiness, проходящая до того, как участник реально присоединился к кластеру, позволяет катиться следующему ординалу — два упавших участника на 3-узловом кворуме — это потеря кворума.

---

## DaemonSet

Один под на узел (или на выбранные узлы) — сборщики логов, node_exporter, CNI-агенты, CSI node-плагины, security-агенты.

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata: { name: node-exporter }
spec:
  updateStrategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 1 } }
  selector: { matchLabels: { app: node-exporter } }
  template:
    metadata: { labels: { app: node-exporter } }
    spec:
      priorityClassName: system-node-critical
      tolerations: [{ operator: Exists }]        # запускается на любом узле, включая tainted
      containers: [{ name: node-exporter, image: "prom/node-exporter:v1.8.1" }]
```

- **Планирование** — поды DaemonSet проходят через обычный планировщик с неявным node affinity на один узел; taint'ы, toleration'ы и селекторы применяются как обычно.
- **Один на узел** — обеспечивается reconciliation-логикой контроллера DaemonSet, а не отдельным путём планирования.

**Подводный камень:** requests DaemonSet оплачиваются на каждом узле — 200m/256Mi на 100 маленьких узлах — это 20 ядер накладных расходов ещё до того, как приземлится какая-либо рабочая нагрузка.

---

## Job и CronJob

Job запускает поды до завершения с контролем retry и параллелизма; CronJob создаёт Job'ы по расписанию.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata: { name: nightly-backup }
spec:
  schedule: "0 2 * * *"
  timeZone: "Asia/Manila"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 3
      activeDeadlineSeconds: 600
      ttlSecondsAfterFinished: 3600
      template:
        spec:
          restartPolicy: OnFailure
          containers: [{ name: backup, image: "myapp:backup" }]
```

| Поле | По умолчанию | Примечание |
|---|---|---|
| `backoffLimit` | 6 | Попыток перед `Failed` у Job |
| `activeDeadlineSeconds` | нет | Ограничение по настенному времени; важнее `backoffLimit` |
| `ttlSecondsAfterFinished` | нет | Авто-удаление завершённого Job и подов |
| `completions` / `parallelism` | 1 / 1 | Нужно успехов всего / одновременных подов |
| `completionMode: Indexed` | `NonIndexed` | Поды получают `JOB_COMPLETION_INDEX` для шардированной работы |
| `podFailurePolicy` | нет | Быстрый провал или игнор по коду выхода / disruption condition |
| `concurrencyPolicy` | `Allow` | `Forbid` пропускает, `Replace` убивает текущий Job |
| `timeZone` | TZ контроллера | Имя IANA |

**Подводные камни:**
- `Allow` накапливает пересекающиеся запуски, если job выполняется дольше своего интервала — ставьте `Forbid` для бэкапов и миграций.
- Запуск позже `startingDeadlineSeconds` пропускается; без него более 100 пропущенных расписаний (простой контроллера) дают warning `TooManyMissedTimes`, но последний запуск всё равно стартует.

---

## Сравнение рабочих нагрузок

| | Deployment | StatefulSet | DaemonSet | Job/CronJob |
|---|---|---|---|---|
| Идентичность пода | Взаимозаменяемая, случайные имена | Стабильная, порядковые имена | Один на узел | Эфемерная, run-to-completion |
| Хранилище | Общее/эфемерное | Выделенный PVC на под, сохраняется | Разное, часто hostPath | Эфемерное |
| Порядок масштабирования | Неупорядоченный, параллельный | Упорядоченный по умолчанию | Привязан к числу узлов | `parallelism` / `completions` |
| Стратегия обновления | RollingUpdate / Recreate | RollingUpdate (partition) / OnDelete | RollingUpdate / OnDelete | Новый Job на запуск |
| Кейс использования | Stateless API | Базы данных, кворумные системы | Node-агенты | Batch, по расписанию, миграции |

**Подводный камень:** StatefulSet сам по себе не делает приложение безопасным для stateful-запуска — репликация, failover и бэкапы остаются задачей приложения или оператора.

---

## Service и DNS

Service даёт стабильный виртуальный IP и DNS-имя поверх меняющихся IP подов; kube-proxy или eBPF-программы реализуют балансировку.

| Тип Service | Поведение |
|---|---|
| ClusterIP (по умолчанию) | Внутренний виртуальный IP |
| NodePort | Статический порт (30000–32767) на каждом узле |
| LoadBalancer | Облачный LB через cloud-controller-manager или LB-контроллер |
| ExternalName | DNS CNAME, без проксирования |
| Headless (`clusterIP: None`) | Без VIP; DNS возвращает IP подов — StatefulSet'ы, клиентская балансировка |

```yaml
apiVersion: v1
kind: Service
metadata: { name: web }
spec:
  type: ClusterIP
  selector: { app: web }
  ports: [{ name: http, port: 80, targetPort: 8080 }]
```

| Поле | Эффект |
|---|---|
| `externalTrafficPolicy: Local` | Сохраняет IP клиента, без второго хопа; узлы без endpoint'ов не проходят health-check LB |
| `internalTrafficPolicy: Local` | Маршрутизирует только к endpoint'ам на том же узле |
| `sessionAffinity: ClientIP` | Липкость по IP клиента (таймаут по умолчанию 10800 с) |
| `publishNotReadyAddresses` | Headless DNS включает неготовые поды (peer discovery) |

| DNS-имя (CoreDNS) | Резолвится в |
|---|---|
| `<svc>.<ns>.svc.cluster.local` | ClusterIP, либо IP подов, если headless |
| `<pod>.<svc>.<ns>.svc.cluster.local` | IP пода (headless + StatefulSet/`subdomain`) |
| `_<port>._<proto>.<svc>.<ns>.svc.cluster.local` | SRV-запись |

```bash
kubectl get endpointslices -l kubernetes.io/service-name=web
kubectl run dnstest --rm -it --image=busybox:1.36 --restart=Never -- nslookup web.default
```

- **ndots:5** — значение по умолчанию в `resolv.conf` пода; имена с менее чем 5 точками сначала проходят search-домены, поэтому внешний FQDN стоит 4-5 запросов. Используйте завершающую точку или `dnsConfig.options`.

**Подводный камень:** селектор, не совпадающий ни с одним подом, молча даёт пустой EndpointSlice — DNS резолвится, соединения падают; проверяйте endpoint'ы прежде, чем винить сеть.

---

## Сетевая модель кластера: CNI и kube-proxy

Kubernetes требует плоскую сеть; CNI-плагины реализуют её, а kube-proxy (или eBPF) реализует Service. Подробнее: [сеть, CNI и kube-proxy](deep-dives/kubernetes-networking-cni-kubeproxy.deep-dive.md).

1. Поды достигают любых подов на любом узле без NAT.
2. Агенты узла достигают всех подов на этом узле.
3. Под видит свой IP так же, как его видят другие.
4. Service предоставляют стабильные виртуальные IP (kube-proxy/eBPF, не CNI).

```text
kubelet -> CRI RunPodSandbox -> создаётся netns
        -> CNI ADD (конфиг в /etc/cni/net.d) -> IPAM выделяет IP -> veth + маршруты
```

| Модель | Примеры | Компромисс |
|---|---|---|
| Overlay (VXLAN/Geneve) | Flannel, Calico VXLAN, Cilium tunnel | Любой underlay; накладные расходы инкапсуляции, меньший MTU |
| Нативная маршрутизация (BGP/облачные маршруты) | Calico BGP, Cilium native | Без инкапсуляции; underlay должен маршрутизировать pod CIDR'ы |
| IP из облачного VPC | AWS VPC CNI, Azure CNI | Поды — это VPC-адреса; исчерпание подсети, лимиты ENI/IP ограничивают макс. число подов |

| Режим kube-proxy | Механика | Поведение при масштабе |
|---|---|---|
| iptables | `KUBE-SERVICES` → `KUBE-SVC-*` → `KUBE-SEP-*` со случайной вероятностью | Последовательное сопоставление, полные перезаписи; медленно при тысячах Service |
| IPVS | L4 LB в ядре, хэш-поиск, несколько алгоритмов (deprecated с 1.35) | Поиск O(1) |
| nftables | Наборы/карты, инкрементальные обновления (GA в 1.33) | Преемник режима iptables |
| eBPF (Cilium) | Поиск Service в BPF-картах на уровне сокета/TC | Полностью заменяет kube-proxy |

```bash
iptables-save -t nat | grep KUBE-SVC | head    # режим iptables, на узле
ipvsadm -Ln                                     # режим IPVS
cilium status; cilium service list              # Cilium
conntrack -S                                    # счётчики insert_failed / drop
```

- **AWS VPC CNI** — поды берут вторичные IP/префиксы с ENI; максимум подов зависит от типа инстанса; делегирование префиксов повышает плотность.
- **MTU** — overlay должен вычитать инкапсуляцию (VXLAN 50 байт); несовпадение → маленькие запросы работают, большие зависают.

**Подводный камень:** исчерпание conntrack и гонки DNS по UDP (`insert_failed`) вызывают прерывистые таймауты, похожие на баги приложения — сначала проверяйте `conntrack -S` и задержку CoreDNS.

---

## Network Policy

Сеть плоская по умолчанию — любой под достигает любого пода в любом namespace. Объекты NetworkPolicy инертны, если их не применяет CNI (Calico, Cilium, AWS VPC CNI с включённой policy).

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: deny-all, namespace: team-a }
spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-from-web, namespace: team-a }
spec:
  podSelector: { matchLabels: { app: api } }
  policyTypes: ["Ingress"]
  ingress:
    - from: [{ podSelector: { matchLabels: { app: web } } }]
      ports: [{ protocol: TCP, port: 8080 }]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns-egress, namespace: team-a }
spec:
  podSelector: {}
  policyTypes: ["Egress"]
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
```

| Форма правила | Значение |
|---|---|
| `- namespaceSelector` + `podSelector` в одном элементе | AND — совпадающие поды в совпадающих namespace |
| Два отдельных элемента списка | OR — любой под в этих namespace, или совпадающие поды в своём namespace |
| `ipBlock` | CIDR для внешнего трафика; IP подов за SNAT могут не совпадать |
| Ни одна policy не выбирает под | Весь трафик в этом направлении разрешён |

- **Расширения CNI** — `CiliumNetworkPolicy` (L7, FQDN egress), Calico `GlobalNetworkPolicy` (на весь кластер, упорядоченная, явный deny).
- **Точка применения** — iptables/ipset'ы (Calico) или BPF-программы на veth пода (Cilium).

**Подводный камень:** policy — это allow-листы — как только любая policy выбирает под для направления, это направление становится default-deny, кроме объединения разрешений; default-deny egress без DNS-правила ломает все резолвы.

---

## Ingress и Gateway API

Ingress — это спецификация HTTP(S)-маршрутизации без встроенной реализации — контроллер (ingress-nginx, Traefik, AWS Load Balancer Controller) реализует её. Gateway API — его ролевой преемник. Подробнее: [Ingress и Gateway API](deep-dives/ingress-gateway-api.deep-dive.md).

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-ingress
  annotations: { nginx.ingress.kubernetes.io/rewrite-target: / }
spec:
  ingressClassName: nginx
  tls: [{ hosts: [app.example.com], secretName: app-tls }]
  rules:
    - host: app.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend: { service: { name: api-service, port: { number: 80 } } }
```

```text
GatewayClass (провайдер инфраструктуры) -> Gateway (оператор кластера: listener'ы, TLS, allowedRoutes)
                                     ^ parentRefs
                 HTTPRoute / GRPCRoute / TLSRoute (команда приложения, свой namespace)
                                     -> backendRefs (Service, взвешенные)
```

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: api, namespace: team-a }
spec:
  parentRefs: [{ name: public-gw, namespace: infra }]
  hostnames: ["app.example.com"]
  rules:
    - matches: [{ path: { type: PathPrefix, value: /api } }]
      backendRefs:
        - { name: api-v1, port: 80, weight: 90 }
        - { name: api-v2, port: 80, weight: 10 }
```

| | Ingress | Gateway API |
|---|---|---|
| Роли | Один объект, один владелец | GatewayClass / Gateway / Route разделены по персонам |
| Протоколы | HTTP(S) | HTTP, gRPC, TLS passthrough; TCP/UDP (Standard с v1.6) |
| Split, совпадение по заголовкам, rewrite | Аннотации контроллера | Нативные поля и `filters` |
| Межнеймспейсовость | Не определена | `parentRefs` + `allowedRoutes`; backend'ам нужен `ReferenceGrant` |
| Статус | Минимальное поле `loadBalancer` | Условия `Accepted` / `ResolvedRefs` / `Programmed` по каждому parent |
| Переносимость | Низкая (диалекты аннотаций) | Высокая для базовых возможностей |

- **Приоритет** — точный путь > самый длинный префикс > метод > число заголовков > query-параметры; при равенстве побеждает самый старый Route.
- **TLS** — cert-manager выпускает сертификаты для Ingress `tls` или listener Gateway `certificateRefs`.
- **Mesh (GAMMA)** — Route с `Service` как `parentRef` для east-west трафика.
- **ingress-nginx** — community-проект закрыт (best-effort поддержка закончилась в марте 2026, исправлений больше нет); переходите на Gateway API или другой контроллер.

```bash
kubectl get gatewayclass,gateway,httproute,referencegrant -A
kubectl describe httproute api -n team-a     # сначала status.parents[].conditions
```

**Подводный камень:** HTTPRoute, который ничего не делает, обычно показывает `Accepted=False` (listener `allowedRoutes` исключает его namespace) или `ResolvedRefs=False` (отсутствует `ReferenceGrant`) — читайте статус прежде, чем трогать контроллер.

---

## ConfigMap и Secret

| | ConfigMap | Secret |
|---|---|---|
| Назначение | Неконфиденциальная конфигурация | Учётные данные, токены, ключи, TLS |
| Хранение в etcd | Открытый текст | Base64 — НЕ зашифровано, если не настроено encryption at rest |
| Лимит размера | 1 МиБ | 1 МиБ |
| Потребление | Переменные окружения, смонтированные файлы | Переменные окружения, смонтированные файлы, `imagePullSecrets` |
| `immutable: true` | Поддерживается | Поддерживается — kubelet прекращает watch, меньше нагрузки на apiserver |

```yaml
# kube-apiserver --encryption-provider-config
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources: ["secrets"]
    providers:
      - kms: { apiVersion: v2, name: cloud-kms, endpoint: unix:///var/run/kms.sock }
      - identity: {}
```

```bash
kubectl create secret generic db-credentials --from-literal=password=mysecret
kubectl get secret db-credentials -o jsonpath='{.data.password}' | base64 -d
```

- **Внешние хранилища** — External Secrets Operator или Secrets Store CSI Driver синхронизируют из Vault, AWS Secrets Manager, GCP Secret Manager.

**Подводные камни:**
- Base64 — это кодирование, а не шифрование — любой с `get secret` или доступом к etcd прочитает его; включайте encryption at rest (KMS v2) и ограничивайте `list secrets`.
- Смонтированные ConfigMap/Secret обновляются примерно за ~1 мин (синхронизация kubelet), но приложение должно перечитать их; переменные окружения и монтирования с `subPath` никогда не обновляются без рестарта.
- `imagePullSecrets` должны жить в namespace пода.

---

## Хранилище: PV, PVC и CSI

Подробнее: [внутреннее устройство хранилища и CSI](deep-dives/kubernetes-storage-csi-internals.deep-dive.md).

| Концепция | Роль |
|---|---|
| Volume | Определение хранилища на уровне пода (`emptyDir`, `configMap`, ссылка на PVC …) |
| PersistentVolume (PV) | Представление реального хранилища на уровне кластера |
| PersistentVolumeClaim (PVC) | Запрос в рамках namespace (размер, режим, класс); привязывается 1:1 к PV |
| StorageClass | Шаблон для динамического выделения через CSI-драйвер |
| VolumeAttachment | Том, подключённый к узлу (CSI controller publish) |

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: gp3 }
provisioner: ebs.csi.aws.com
parameters: { type: gp3 }
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: data-claim }
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: gp3
  resources: { requests: { storage: 20Gi } }
```

```text
Controller-плагин (Deployment)                Node-плагин (DaemonSet)
  external-provisioner -> CreateVolume         NodeStageVolume   (форматирование + глобальный mount)
  external-attacher    -> ControllerPublish    NodePublishVolume (bind-mount в под)
  external-resizer     -> ControllerExpand     NodeExpandVolume  (расширение ФС)
  external-snapshotter -> CreateSnapshot       node-driver-registrar -> kubelet
```

Жизненный цикл: PVC → provision PV → bind → под запланирован → attach → stage → publish → контейнер стартует; демонтаж — в обратном порядке.

| Поле StorageClass | Значения | Эффект |
|---|---|---|
| `volumeBindingMode` | `Immediate` (по умолчанию) / `WaitForFirstConsumer` | WFFC создаёт том в той зоне, куда приземлился под |
| `reclaimPolicy` | `Delete` (динамика по умолчанию) / `Retain` | Удаляет ли удаление PVC сам диск |
| `allowVolumeExpansion` | bool | Разрешено ли увеличение размера PVC (никогда не уменьшение) |
| `allowedTopologies` | метки зон | Ограничивает, где создаются тома |
| `mountOptions` | список | Передаются в mount на узле |

| Режим доступа | Значение |
|---|---|
| ReadWriteOnce (RWO) | Чтение-запись одним узлом — несколько подов на этом узле могут его делить |
| ReadOnlyMany (ROX) | Только чтение многими узлами |
| ReadWriteMany (RWX) | Чтение-запись многими узлами — NFS/EFS/CephFS; большинство блочных хранилищ не может |
| ReadWriteOncePod (RWOP) | Чтение-запись одним подом (GA 1.29) |

- **Снэпшоты** — `VolumeSnapshotClass` / `VolumeSnapshot` / `VolumeSnapshotContent`; восстановление или клонирование через `dataSource` PVC.
- **Расширение** — увеличьте `spec.resources.requests.storage`; следите за условием `FileSystemResizePending`.
- **Эфемерные** — `emptyDir` (учитывается в ephemeral-storage), generic ephemeral volumes (PVC, привязанный к жизни пода), CSI inline volumes.
- **fsGroup** — рекурсивный chown на каждом mount'е замедляет большие тома; `fsGroupChangePolicy: OnRootMismatch` этого избегает.

```bash
kubectl describe pvc data-claim     # события ProvisioningFailed, WaitForFirstConsumer
kubectl get volumeattachments,csidrivers,csinodes
```

**Подводные камни:**
- `Immediate`-биндинг создаёт зональный диск до планирования — под затем может работать только в этой зоне (`volume node affinity conflict`); используйте `WaitForFirstConsumer`.
- Перемещения RWO ждут detach; мёртвый узел, удерживающий attachment, даёт `Multi-Attach error` примерно на 6 мин до force-detach.

---

## Namespace и Resource Quota

Namespace ограничивают область имён, RBAC, квот, LimitRange и policy — сами по себе они не являются границей изоляции (см. [Модели multi-tenancy изоляции](#модели-multi-tenancy-изоляции)).

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: team-quota, namespace: team-a }
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
    limits.memory: 80Gi
    pods: "50"
    requests.storage: 500Gi
    services.loadbalancers: "2"
---
apiVersion: v1
kind: LimitRange
metadata: { name: defaults, namespace: team-a }
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 100m, memory: 128Mi }
      default: { memory: 256Mi }
      max: { cpu: "4", memory: 8Gi }
```

| Объект | Область | Применяется на |
|---|---|---|
| ResourceQuota | Сумма по namespace | Admission — отклоняет create |
| LimitRange | На контейнер/под/PVC | Admission — подставляет значения по умолчанию, проверяет min/max |

**Подводный камень:** как только квота покрывает `requests.cpu`/`memory`, поды без этих полей отклоняются — поставляйте LimitRange с `defaultRequest` в том же изменении.

---

## Планирование (Scheduling)

Планировщик прогоняет каждый поставленный в очередь под через scheduling framework — filter (пригодность), score (ранжирование), bind. Подробнее: [внутреннее устройство планировщика](deep-dives/kubernetes-scheduler-internals.deep-dive.md).

```text
PreEnqueue -> QueueSort -> PreFilter -> Filter -> PostFilter (preemption, если ничего не подошло)
           -> PreScore -> Score -> NormalizeScore -> Reserve -> Permit -> PreBind -> Bind
```

| Filter-плагин | Отклоняет узел, когда |
|---|---|
| `NodeResourcesFit` | Запросы превышают allocatable минус уже запрошенное |
| `TaintToleration` | Нетолерируемый taint `NoSchedule`/`NoExecute` |
| `NodeAffinity` | Несовпадение обязательного affinity / `nodeSelector` |
| `VolumeBinding` / `VolumeZone` | Топология PV не совпадает с зоной узла |
| `PodTopologySpread` | Ограничение `DoNotSchedule` превысило бы `maxSkew` |
| `InterPodAffinity` | Нарушено обязательное (anti-)affinity |

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions: [{ key: node-type, operator: In, values: ["compute-optimized"] }]
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            labelSelector: { matchLabels: { app: web } }
            topologyKey: kubernetes.io/hostname
  topologySpreadConstraints:
    - maxSkew: 1
      topologyKey: topology.kubernetes.io/zone
      whenUnsatisfiable: DoNotSchedule
      labelSelector: { matchLabels: { app: web } }
      matchLabelKeys: ["pod-template-hash"]
  tolerations: [{ key: dedicated, operator: Equal, value: gpu, effect: NoSchedule }]
  priorityClassName: high-priority
```

| | Node Affinity | Taint + Toleration |
|---|---|---|
| Направление | Под требует/предпочитает свойства узла | Узел отталкивает поды, которые его не толерируют |
| По умолчанию | Поды без affinity идут куда угодно | Поды без toleration не могут попасть на tainted узел |
| Типичное применение | «Запускать на узлах с меткой X» | «Зарезервировать эти узлы под нагрузку Y» |
| Выделенные узлы | Притягивает владельца | Отталкивает всех остальных — используйте оба |

| Эффект taint'а | Эффект |
|---|---|
| `NoSchedule` | Новые поды без toleration не планируются |
| `PreferNoSchedule` | Мягкая версия |
| `NoExecute` | Также вытесняет работающие поды без toleration (после `tolerationSeconds`) |

- **Topology spread** — `maxSkew` ограничивает разницу в числе совпадающих подов между доменами; `matchLabelKeys: [pod-template-hash]` распределяет каждую ревизию rollout'а отдельно.
- **Preemption** — если ничего не подходит, PostFilter вытесняет поды с более низким приоритетом (PDB best-effort) и выставляет `status.nominatedNodeName`.
- **Масштаб** — `percentageOfNodesToScore` прекращает фильтрацию раньше на больших кластерах; `spec.schedulerName` выбирает другой планировщик или профиль.

```bash
kubectl get events -A --field-selector reason=FailedScheduling
# "0/12 nodes are available: 3 Insufficient cpu, 9 node(s) had untolerated taint ..."
```

**Подводный камень:** обязательный affinity проверяется только при планировании — удаление метки узла не вытесняет работающие поды; и «Insufficient cpu» считает причины по узлам, а не доказывает, что кластер полон.

---

## Health-пробы

| Проба | Назначение | Следствие при отказе |
|---|---|---|
| `livenessProbe` | Процесс функционален? | Контейнер перезапускается |
| `readinessProbe` | Может ли он сейчас обслуживать трафик? | Удаляется из EndpointSlice, не перезапускается |
| `startupProbe` | Старт завершён? | Задерживает liveness/readiness; провал сверх порога убивает контейнер |

```yaml
livenessProbe:  { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 3 }
readinessProbe: { httpGet: { path: /ready, port: 8080 }, periodSeconds: 5 }
startupProbe:   { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 30 }  # бюджет 300 с
```

- **По умолчанию** — `periodSeconds` 10, `timeoutSeconds` 1, `failureThreshold` 3, `successThreshold` 1 (для liveness/startup должно быть 1).
- **Обработчики** — `httpGet`, `tcpSocket`, `exec`, `grpc`.

**Подводные камни:**
- Liveness, проверяющая зависимости, или переиспользующая endpoint readiness с жёстким таймингом, вызывает штормы рестартов под нагрузкой — liveness = «завис ли?», readiness = «может ли сейчас хорошо обслуживать?».
- Без `startupProbe` медленно стартующие (прогрев JVM, прогрев кэша) убиваются liveness до того, как успеют завершить старт.

---

## Resource Requests, Limits и QoS

Requests и limits — независимые механизмы: requests управляют планированием и долей CPU; limits — это runtime-ограничения, применяемые cgroups. Подробнее: [управление ресурсами и QoS](deep-dives/kubernetes-resource-management-qos.deep-dive.md).

```yaml
resources:
  requests: { cpu: 250m, memory: 256Mi, ephemeral-storage: 1Gi }
  limits:   { memory: 512Mi }      # лимит CPU намеренно опущен — см. подводный камень
```

| Ресурс | Что делает request | Что делает limit | Превышение limit |
|---|---|---|---|
| CPU | Резервация планировщика + доля `cpu.weight` | Квота CFS за период 100 мс | Throttling (задержка), никогда не убивается |
| Память | Резервация планировщика, ранжирование eviction | cgroup `memory.max` | OOM-kill (exit 137, `OOMKilled`) |
| Ephemeral storage | Резервация планировщика | kubelet мониторит использование | Под вытесняется (evicted) |

| Класс QoS | Условие | `oom_score_adj` | Порядок eviction |
|---|---|---|---|
| Guaranteed | requests == limits по CPU и памяти у каждого контейнера | -997 | Последний |
| Burstable | Какой-то request/limit задан, не Guaranteed | 3–999 (по размеру request) | Средний |
| BestEffort | Нет requests/limits | 1000 | Первый |

```text
Allocatable = Capacity - kube-reserved - system-reserved - eviction-threshold
```

| Жёсткий порог eviction kubelet по умолчанию | Значение |
|---|---|
| `memory.available` | < 100Mi |
| `nodefs.available` | < 10% |
| `imagefs.available` | < 15% |
| `nodefs.inodesFree` | < 5% |

- **Ранжирование eviction** — сначала поды, использующие больше своего request, затем по PriorityClass, затем по использованию сверх request.
- **PriorityClass** — `value` задаёт порядок preemption и eviction; встроенные `system-cluster-critical`, `system-node-critical`; `preemptionPolicy: Never` проходит без очереди, но без вытеснения.
- **LimitRange / ResourceQuota** — значения по умолчанию и итоги по namespace, см. [Namespace и Resource Quota](#namespace-и-resource-quota).
- **In-place resize** — subresource `resize` меняет requests/limits без рестарта (GA 1.35), по `resizePolicy`.

```bash
kubectl get pod <pod> -o jsonpath='{.status.qosClass}'
kubectl describe node <node> | grep -A8 "Allocated resources"
# коэффициент throttling в PromQL: container_cpu_cfs_throttled_periods_total / container_cpu_cfs_periods_total
```

**Подводные камни:**
- Низкие CPU-лимиты троттлят многопоточные приложения в пределах 100-мс периода даже при низком среднем использовании — многие команды задают CPU requests и не задают CPU limit.
- Лимит памяти намного выше request позволяет узлу переподписаться — поды получают OOM-kill или evicted, пока `kubectl top node` выглядит наполовину пустым.

---

## Автомасштабирование: HPA, VPA и автомасштабирование узлов

Три измерения — реплики (HPA/KEDA), размер на под (VPA), число узлов (Cluster Autoscaler/Karpenter). Подробнее: [автомасштабирование HPA, VPA, Karpenter](deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md).

| | HPA | VPA | Cluster Autoscaler | Karpenter |
|---|---|---|---|---|
| Масштабирует | Число реплик | Requests/limits | Node-группы (ASG/MIG) | Отдельные узлы, любой тип инстанса |
| Триггер | Метрика против цели | История использования | Непланируемые поды; недогруженные узлы | Непланируемые поды; консолидация |
| Выбор формы | — | — | Предопределён по группе | Наилучшее совпадение на ожидающий батч |
| Нужен рестарт | Нет | Да (кроме in-place resize) | — | — |

```text
desiredReplicas = ceil(currentReplicas * currentMetricValue / targetValue)
```

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: web-hpa }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: web }
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Resource
      resource: { name: cpu, target: { type: Utilization, averageUtilization: 70 } }  # % от REQUEST
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 300
      policies: [{ type: Percent, value: 50, periodSeconds: 60 }]
```

| Параметр HPA | По умолчанию |
|---|---|
| Период синхронизации | 15 с |
| Допуск | 0.1 (без действий в пределах ±10%) |
| Стабилизация scale-down / scale-up | 300 с / 0 с |
| Типы метрик | `Resource`, `ContainerResource`, `Pods`, `Object`, `External` |

- **KEDA** — событийно-управляемое (глубина очереди, лаг Kafka), питает HPA через External-метрики, может масштабировать до нуля.
- **VPA** — recommender (гистограммы использования) → updater (вытесняет) → admission-контроллер (переписывает requests); `updateMode` `Off` / `Initial` / `Recreate` / `InPlaceOrRecreate` / `InPlace` (alpha) (`Auto` deprecated).

| Поведение Cluster Autoscaler | По умолчанию / триггер |
|---|---|
| Scale-up | Pending-поды, которые поместились бы на симулированный узел какой-то группы |
| Кандидат на scale-down | Requests узла < 50% от allocatable (`--scale-down-utilization-threshold`) |
| Время "не нужен" | 10 мин (`--scale-down-unneeded-time`) |
| Блокеры | Нарушение PDB, голые поды, локальное хранилище, `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"`, поды kube-system без PDB |

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: default }
spec:
  template:
    spec:
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["spot", "on-demand"] }
      expireAfter: 720h
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
    budgets: [{ nodes: "10%" }]
  limits: { cpu: "1000" }
```

- **Karpenter disruption** — консолидация, drift (NodePool/NodeClass изменились), expiration; блокируется на под аннотацией `karpenter.sh/do-not-disrupt: "true"` и PDB.
- **Spot interruption** — дренируется заранее перед изъятием, если настроена очередь interruption.

```bash
kubectl describe hpa web-hpa      # ScalingActive, AbleToScale, ошибки метрик
kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i scale
kubectl get nodepools,nodeclaims
```

**Подводные камни:**
- HPA и VPA на одной и той же метрике CPU/памяти конфликтуют — VPA меняет request, на который делит HPA; используйте VPA `Off` рядом с HPA, либо HPA на кастомных метриках.
- Поды без requests делают utilization для HPA неопределённым (`missing request for cpu`) и позволяют автомасштабировщикам узлов упаковывать вслепую.

---

## Pod Disruption Budget

PDB ограничивает одновременные добровольные disruption'ы через eviction API — drain'ы, scale-down автомасштабировщика, консолидация Karpenter. Не покрывает крах узла, OOM-kill или аппаратный отказ.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: web-pdb }
spec:
  maxUnavailable: 1                          # или minAvailable: 2
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector: { matchLabels: { app: web } }
```

| Настройка | Эффект |
|---|---|
| `minAvailable` | Поды, которые должны оставаться доступными (число или %) |
| `maxUnavailable` | Поды, которым разрешено быть недоступными; масштабируется с репликами — предпочтительно |
| `unhealthyPodEvictionPolicy: AlwaysAllow` | Drain'ы могут вытеснять уже нездоровые поды |
| `kubectl delete pod` | Обходит PDB — только eviction API его соблюдает |
| `kubectl get pdb -A` | `ALLOWED DISRUPTIONS = 0` означает, что drain'ы заблокируются |

**Подводный камень:** `minAvailable`, равный числу реплик, или одна реплика с `minAvailable: 1`, блокирует каждый drain и апгрейд с «cannot evict pod as it would violate the pod's disruption budget».

---

## Оптимизация стоимости и ёмкости

Отслеживайте три числа на каждый ресурс — allocatable, requested, used — и два соотношения. Подробнее: [оптимизация стоимости и ёмкости](deep-dives/kubernetes-cost-and-capacity-optimization.deep-dive.md).

| Соотношение | Формула | Какие потери выявляет |
|---|---|---|
| Allocation (bin-packing) | sum(requests) / sum(allocatable) | Застрявшая ёмкость узла, которую никто не зарезервировал |
| Эффективность requests | sum(usage) / sum(requests) | Поды с завышенным request — зарезервировано, но простаивает |

| Рычаг | Механизм | Компромисс |
|---|---|---|
| Rightsizing requests | Рекомендации VPA, p95 использования | Слишком туго → throttling/OOM |
| Форма узла | Меньше, но крупнее узлов = меньше накладных расходов на узел | Больший blast radius, медленнее drain'ы |
| Spot-ёмкость | Разнообразные типы инстансов, PDB, обработка interruption | Изымается с коротким уведомлением (2 мин на AWS) |
| Консолидация | Karpenter `WhenEmptyOrUnderutilized`, CA scale-down | Churn подов |
| Скоринг планировщика | `NodeResourcesFit` с `MostAllocated` | Меньше запаса на узел |
| Chargeback | Квота + метки владения; стоимость по requests (OpenCost) | Команды оптимизируют requests, а не usage |
| Очистка «зомби» | Освобождённые PV, осиротевшие LB, простаивающие namespace | Нужны метки владения для безопасных действий |

```bash
kubectl get pv | grep -E "Released|Available"              # оплаченные диски без claim
kubectl get svc -A --field-selector spec.type=LoadBalancer
```

> **Ключевая мысль:** счёт следует за requests, а не за usage — узел «полон», когда requests его заполнили, даже при 10% CPU.

**Подводный камень:** огульные аннотации `do-not-disrupt` / `safe-to-evict: "false"` и строгие PDB молча отключают консолидацию — стоимость растёт, пока дашборды утилизации выглядят нормально.

---

## RBAC

RBAC привязывает субъектов (пользователей, группы, ServiceAccount) к глаголам (verbs) на ресурсах — в рамках namespace (Role/RoleBinding) или на весь кластер (ClusterRole/ClusterRoleBinding). Он только allow-only; deny-правил нет.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { namespace: team-a, name: pod-reader }
rules:
  - { apiGroups: [""], resources: ["pods", "pods/log"], verbs: ["get", "list", "watch"] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: read-pods, namespace: team-a }
subjects: [{ kind: ServiceAccount, name: ci-deployer, namespace: team-a }]
roleRef: { kind: Role, name: pod-reader, apiGroup: rbac.authorization.k8s.io }
```

| Привязка | Область предоставленных правил |
|---|---|
| Role + RoleBinding | Этот namespace |
| ClusterRole + ClusterRoleBinding | Весь кластер, включая ресурсы в области кластера |
| ClusterRole + RoleBinding | Правила ClusterRole, ограниченные namespace RoleBinding |

- **Агрегированные ClusterRole** — `aggregationRule` объединяет роли, помеченные, например, `rbac.authorization.k8s.io/aggregate-to-view: "true"`.
- **Токены ServiceAccount** — проецируемые, привязанные к аудитории, с ограниченным временем жизни (`kubectl create token <sa>`); legacy Secret-токены больше не создаются автоматически.

```bash
kubectl auth can-i create deployments --as=system:serviceaccount:team-a:ci-deployer -n team-a
kubectl auth can-i --list --as=system:serviceaccount:team-a:ci-deployer -n team-a
kubectl auth whoami
```

**Подводный камень:** `roleRef` неизменяем — перепривязка означает удалить и создать заново; и привязка ClusterRole не является кластерной, если это не ClusterRoleBinding.

---

## Pod Security Standards и admission

PodSecurityPolicy был удалён в 1.25; встроенный Pod Security Admission (PSA) применяет Pod Security Standards (PSS) для каждого namespace через метки. Подробнее: [Pod Security Standards](deep-dives/pod-security-standards.deep-dive.md).

| Профиль | Намерение | Ключевые проверки |
|---|---|---|
| `privileged` | Без ограничений | — |
| `baseline` | Блокирует известные способы эскалации | Без `privileged`, hostNetwork/PID/IPC, hostPath, hostPorts, опасных добавленных capabilities |
| `restricted` | Усиленный | baseline + `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, сброс `ALL` (можно добавить только `NET_BIND_SERVICE`), seccomp `RuntimeDefault`/`Localhost`, ограниченные типы томов |

| Метка namespace | Эффект |
|---|---|
| `pod-security.kubernetes.io/enforce: restricted` | Отклонять нарушающие поды |
| `pod-security.kubernetes.io/audit: restricted` | Только аннотация в audit-логе |
| `pod-security.kubernetes.io/warn: restricted` | Только предупреждение клиенту |
| `pod-security.kubernetes.io/enforce-version: v1.31` | Зафиксировать набор проверок на версии |

```yaml
securityContext:                 # уровень контейнера, проходит "restricted"
  runAsNonRoot: true
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: ["ALL"] }
  seccompProfile: { type: RuntimeDefault }
```

```bash
kubectl label ns team-a pod-security.kubernetes.io/enforce=restricted --dry-run=server --overwrite
# server dry-run перечисляет существующие поды, которые нарушили бы профиль
```

- **Область** — enforce применяется к подам; warn и audit также оценивают шаблоны рабочих нагрузок (Deployment, Job).
- **Исключения** — имена пользователей, runtimeClass'ы, namespace в `AdmissionConfiguration` apiserver.

**Подводный камень:** enforce отклоняет поды, а не Deployment — Deployment принимается, а его ReplicaSet молча не может создать поды; сначала выкатывайте `warn` + `audit`.

---

## Admission Control и policy-движки

Admission выполняется после authn/authz и до сохранения — сначала mutating, затем валидация схемы, затем validating. Подробнее: [admission control и webhook'и](deep-dives/admission-control-webhooks.deep-dive.md).

| Механизм | Язык | Типичное применение |
|---|---|---|
| Встроенные плагины | Скомпилированы внутрь | `NamespaceLifecycle`, `LimitRanger`, `ResourceQuota`, `PodSecurity` |
| MutatingAdmissionWebhook | Любой HTTPS-сервис | Инъекция sidecar, значения по умолчанию |
| ValidatingAdmissionWebhook | Любой HTTPS-сервис | Кастомные правила отказа |
| ValidatingAdmissionPolicy | CEL, in-process (GA 1.30) | Простые валидации без webhook'а |
| OPA Gatekeeper | Rego (`ConstraintTemplate` + Constraint) | Политика организации, аудит существующих объектов |
| Kyverno | CEL-policy в YAML | типы Validating / Mutating / Generating / ImageValidating |

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: { name: policy-webhook }
webhooks:
  - name: validate.policy.example.com
    failurePolicy: Fail
    timeoutSeconds: 5
    sideEffects: None
    admissionReviewVersions: ["v1"]
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: ["kube-system", "policy-system"] }
    rules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] }
    clientConfig: { service: { name: policy-webhook, namespace: policy-system, path: /validate } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-team-label }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - { apiGroups: ["apps"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["deployments"] }
  validations:
    - expression: "has(object.metadata.labels) && 'team' in object.metadata.labels"
      message: "label 'team' is required"
```

`ValidatingAdmissionPolicyBinding` с `validationActions: [Deny]` (или `Warn`, `Audit`) активирует policy.

| Поле webhook | По умолчанию | Почему важно |
|---|---|---|
| `failurePolicy` | `Fail` | Webhook недоступен → совпадающие запросы отклоняются |
| `timeoutSeconds` | 10 (макс 30) | Добавляется напрямую к задержке запроса |
| `namespaceSelector` / `objectSelector` | Совпадает со всем | Исключите собственный namespace webhook'а и kube-system |
| `reinvocationPolicy` | `Never` | `IfNeeded` перезапускает мутаторы после более поздних мутаций |
| `matchPolicy` | `Equivalent` | Также ловит ресурс через другие версии API |

```bash
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings
```

**Подводный камень:** webhook с `failurePolicy: Fail`, совпадающий с подами в своём собственном namespace, приводит к deadlock'у — его поды умирают, замена не может быть допущена, и создание подов останавливается, пока конфигурацию не удалят.

---

## Защитное усиление и CIS

CIS Kubernetes Benchmark — общепринятый чек-лист; инструментарий его автоматизирует. Подробнее: [защитное усиление и CIS](deep-dives/kubernetes-security-hardening-cis.deep-dive.md).

| Поверхность | Контроли |
|---|---|
| Control plane | `--anonymous-auth=false`, RBAC + Node authorizer, политика аудита, encryption at rest, mTLS etcd, приватный API endpoint |
| kubelet | `authentication.anonymous.enabled: false`, `authorization.mode: Webhook`, read-only порт 10255 выключен, ротация сертификатов |
| RBAC | Минимальные привилегии, без wildcard'ов, пересмотр опасных глаголов ниже |
| Workload'ы | PSA `restricted`, не-root, read-only rootfs, сброс capabilities, seccomp, `automountServiceAccountToken: false` |
| Сеть | Default-deny NetworkPolicy; блокировка instance metadata (169.254.169.254) или принудительный IMDSv2 hop limit |
| Supply chain | Подписанные образы (cosign/Sigstore), пиннинг по digest, разрешённые registry через admission, SBOM + сканирование |
| Runtime | Детекции Falco/Tetragon, алертинг по audit-логу |

| Разрешение | Почему это фактически эскалация |
|---|---|
| `create pods` (или рабочих нагрузок) | Монтировать любой ServiceAccount в namespace; hostPath/privileged, если разрешает PSA |
| `get/list secrets` | Прочитать каждый токен SA и учётные данные в области |
| `escalate`, `bind` на роли | Выдать себе права, которых у вас нет |
| `impersonate` | Действовать от имени любого пользователя/группы, включая `system:masters` |
| `nodes/proxy` | Прямой доступ к API kubelet — exec в любой под на узле |
| `patch` на конфигурации webhook | Перехватить или отключить admission |

```bash
kube-bench run --targets node        # проверки CIS для узла
trivy k8s --report summary           # сканирование misconfig + уязвимостей
```

**Подводный камень:** `create pods` в namespace — это почти «каждый секрет, который достижим его ServiceAccount'ам» — относитесь к этому как к привилегированному праву, а не умолчанию для разработчика.

---

## Модели multi-tenancy изоляции

Изоляция — это спектр от общих namespace до отдельных кластеров. Подробнее: [модели multi-tenancy изоляции](deep-dives/multi-tenancy-isolation-models.deep-dive.md).

| Модель | Изоляция | Стоимость/эксплуатация | Слабое место |
|---|---|---|---|
| Namespace на тенанта (мягкая) | RBAC, квота, LimitRange, NetPol, PSA | Наименьшая | Общее ядро и ресурсы в области кластера (CRD, webhook'и) |
| + изолированный рантайм | gVisor/Kata через `RuntimeClass` | Средняя; накладные расходы по perf | Общий control plane |
| Виртуальный кластер (vcluster) | Свой apiserver на тенанта, поды синхронизируются с хостом | Средняя | Общие узлы, если не сочетается с изоляцией узлов |
| Выделенные node-пулы | Taint'ы + affinity на тенанта | Средняя; хуже bin-packing | Общий control plane |
| Кластер на тенанта (жёсткая) | Полная | Наивысшая; нужен fleet-инструментарий | Разрастание, бремя апгрейдов |

**Базовый набор мягкой multi-tenancy на namespace:**

1. RoleBinding только для группы тенанта — без ClusterRoleBinding.
2. ResourceQuota + значения по умолчанию в LimitRange.
3. Default-deny NetworkPolicy + явные разрешения.
4. Метка enforce PSA `restricted` (или `baseline`).
5. Admission-policy для registry, обязательных меток, запрета `hostPath`.

**Подводный камень:** одного namespace без ResourceQuota достаточно, чтобы шумный сосед заморил голодом остальных — и namespace никогда не защищают от container escape на общем ядре.

---

## Custom Resource и операторы

CRD расширяет API схемой; оператор — это контроллер с доменной логикой (failover, бэкапы, апгрейды) для этого типа. Подробнее: [CRD и операторы](deep-dives/custom-resource-definitions-and-operators.deep-dive.md).

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: backups.example.com }
spec:
  group: example.com
  scope: Namespaced
  names: { plural: backups, singular: backup, kind: Backup, shortNames: [bk] }
  versions:
    - name: v1
      served: true
      storage: true
      subresources: { status: {} }
      additionalPrinterColumns: [{ name: Phase, type: string, jsonPath: .status.phase }]
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: [schedule]
              properties:
                schedule: { type: string }
                retentionDays: { type: integer, minimum: 1 }
            status: { type: object, x-kubernetes-preserve-unknown-fields: true }
```

| Концепция | Механика |
|---|---|
| Структурная схема | Обязательна в `apiextensions.k8s.io/v1`; неизвестные поля обрезаются |
| CEL-валидация | Правила `x-kubernetes-validations` внутри схемы |
| Subresource `status` | Spec и status пишутся раздельно; `generation` увеличивается только при изменении spec |
| Версии | Много `served`, ровно одна `storage`; conversion `None` или `Webhook` |
| Condition'ы | `status.conditions[]` с `type`, `status`, `reason`, `observedGeneration` |
| Фреймворки | controller-runtime / kubebuilder, Operator SDK |

- **Правила reconcile** — идемпотентность, level-triggered, писать status, а не spec, выставлять ownerReferences, использовать finalizer'ы для внешней очистки.
- **Конкурентные reconcile** — писатели конкурируют за `resourceVersion`; проигравший получает `409 Conflict` и ставится в очередь повторно.
- **Оператор vs контроллер** — оператор, когда у домена есть логика Day-2; обычный контроллер — для простой связки.

```bash
kubectl get crds
kubectl explain backups.spec --api-version=example.com/v1
```

**Подводный камень:** CRD без работающего контроллера инертен — объекты сохраняются, ничего не происходит; удаление CRD удаляет каждый ресурс этого типа по всему кластеру.

---

## Backup и Disaster Recovery

Резервируйте состояние кластера (объекты) и данные (тома) раздельно. GitOps восстанавливает большинство объектов; данным нужны настоящие бэкапы. Подробнее: [backup и DR с Velero](deep-dives/kubernetes-backup-and-dr-velero.deep-dive.md).

| Что | Как | Восстанавливает |
|---|---|---|
| Снэпшот etcd | `etcdctl snapshot save` (только self-managed) | Весь кластер на момент времени, тот же кластер |
| Velero object backup | Читает через apiserver, JSON в object storage | Namespace/ресурсы в тот же или другой кластер |
| Velero CSI snapshots | `VolumeSnapshot` через CSI-драйвер | Быстро; тот же регион/провайдер |
| Velero file-system backup | Kopia через node-агент | Переносимо между провайдерами; медленнее |
| GitOps-репозиторий | Повторная синхронизация Argo CD / Flux | Манифесты, не данные и не runtime-состояние |

```bash
etcdctl snapshot save /backup/etcd-2026-11-30.db --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
etcdutl snapshot status /backup/etcd-2026-11-30.db -w table
velero backup create ns-team-a --include-namespaces team-a --snapshot-volumes --ttl 720h
velero schedule create daily --schedule="0 3 * * *" --include-namespaces team-a --ttl 168h
velero restore create --from-backup ns-team-a --namespace-mappings team-a:team-a-restore
```

```yaml
metadata:                         # аннотации пода: app-consistent бэкап
  annotations:
    pre.hook.backup.velero.io/container: postgres
    pre.hook.backup.velero.io/command: '["/bin/sh","-c","psql -c CHECKPOINT"]'
    backup.velero.io/backup-volumes: data      # opt-in файловый бэкап
```

| Объект Velero | Роль |
|---|---|
| `BackupStorageLocation` | Бакет для JSON объектов и FS-бэкапов |
| `VolumeSnapshotLocation` | Конфигурация снэпшотов провайдера |
| `Backup` / `Schedule` | Разовые / по расписанию бэкапы; TTL по умолчанию 720ч |
| `Restore` | По умолчанию пропускает существующие объекты; `--existing-resource-policy=update` перезаписывает |

- **RTO** — пересборка GitOps + восстановление данных обычно быстрее и чище полного восстановления etcd; управляемые control plane вообще не дают доступа к etcd.
- **Тест** — восстанавливайте в тестовый кластер по расписанию; невосстановленный бэкап — непроверенный.

**Подводный камень:** crash-consistent снэпшоты работающей базы данных могут быть невосстановимы — используйте pre-hook'и (freeze/checkpoint) или собственный backup-инструментарий базы данных.

---

## Обновление кластера

Обновляйтесь на одну минорную версию за раз — сначала control plane, затем аддоны, затем узлы. Подробнее: [стратегии обновления](deep-dives/kubernetes-upgrade-strategies.deep-dive.md).

| Компонент | Допустимый разброс относительно kube-apiserver |
|---|---|
| kube-apiserver (HA-пиры) | ±1 минорная во время апгрейда |
| controller-manager, scheduler | Та же или на 1 минорную старше |
| kubelet, kube-proxy | Та же или до 3 минорных старше (1.28+), никогда новее |
| kubectl | ±1 минорная |

1. Сделайте бэкап (снэпшот etcd / Velero); прочитайте changelog «Urgent Upgrade Notes».
2. Найдите используемые устаревшие API; мигрируйте манифесты, Helm-чарты, CR.
3. Обновите control plane — etcd (self-managed), apiserver, затем controller-manager/scheduler.
4. Обновите версионно-зависимые аддоны — CNI, CSI, CoreDNS, kube-proxy, autoscaler.
5. Обновите node-пулы — surge/replace или blue-green.

| Стратегия узлов | Механика | Компромисс |
|---|---|---|
| Surge / rolling replace | Новый узел поднят, cordon + drain старого, удаление | Нужен запас; PDB задают темп |
| Blue-green node-группа | Новая группа, перенос нагрузок, удаление старой | Быстрый откат; кратковременно двойная ёмкость |
| In-place | Апгрейд kubelet на существующих узлах | Без доп. ёмкости; дрейф, снежинки |

| Удалено в | API |
|---|---|
| 1.16 | `extensions/v1beta1` Deployment/DaemonSet/ReplicaSet |
| 1.22 | `networking.k8s.io/v1beta1` Ingress, `apiextensions.k8s.io/v1beta1` CRD, admissionregistration `v1beta1` |
| 1.25 | PodSecurityPolicy, `batch/v1beta1` CronJob, `policy/v1beta1` PDB |

```bash
kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
pluto detect-helm -o wide                                  # или kubent
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data
kubectl convert -f old.yaml --output-version apps/v1       # плагин kubectl-convert
```

**Подводный камень:** удалённые API ломают то, что кластер уже не показывает — секреты Helm-релизов, всё ещё ссылающиеся на удалённую версию, блокируют `helm upgrade` даже после конвертации живых объектов.

---

## Основы kubectl

```bash
kubectl get pods -o wide --watch
kubectl describe pod <pod>                                # события, условия — первая диагностика
kubectl logs <pod> -c <container> --previous              # предыдущий упавший инстанс
kubectl logs -l app=web --all-containers --since=10m
kubectl debug <pod> -it --image=busybox:1.36 --target=<container>   # ephemeral-контейнер, безопасно для distroless
kubectl debug node/<node> -it --image=busybox:1.36        # шелл на узле, host fs в /host
kubectl events --for pod/<pod> --watch
kubectl get events -A --sort-by=.lastTimestamp
kubectl top pods --containers; kubectl top nodes          # нужен metrics-server
kubectl apply -f manifest.yaml --dry-run=server           # полная цепочка admission, ничего не сохраняется
kubectl diff -f manifest.yaml
kubectl get pods -A --field-selector=status.phase!=Running
kubectl explain deployment.spec.strategy --recursive
```

| Флаг / паттерн | Применение |
|---|---|
| `-o jsonpath=` / `-o custom-columns=` | Извлечение полей без jq |
| `--field-selector` | Фильтр на стороне сервера (`status.phase`, `spec.nodeName`) |
| `-l` / `--selector` | Фильтр по меткам |
| `--as=` / `--as-group=` | Имперсонация для тестирования RBAC |
| `-v=6` … `-v=9` | Показать HTTP-вызовы к apiserver |

**Подводный камень:** `kubectl exec` не работает на distroless-образах — используйте `kubectl debug --target`, чтобы разделить process namespace с контейнером.

---

## Framework для troubleshooting

Работайте снизу вверх и останавливайтесь на первом уровне с доказательством отказа. Подробнее: [troubleshooting](deep-dives/kubernetes-troubleshooting.deep-dive.md).

| Уровень | Симптом | Первая проверка |
|---|---|---|
| 1. Планирование | `Pending`, без узла | Причины `FailedScheduling`; квота; привязка PVC |
| 2. Ёмкость | `Pending`, автомасштабировщик бездействует | Логи CA/Karpenter, максимум группы, доступность инстансов |
| 3. Старт | `ContainerCreating`, `ImagePullBackOff`, `CreateContainerConfigError` | События: авторизация образа, IP CNI, attach/mount CSI, отсутствующий ConfigMap/Secret |
| 4. Выполнение | `CrashLoopBackOff`, `OOMKilled` | `logs --previous`, `lastState.terminated.reason`, пробы |
| 5. Сеть пода | Таймауты под→под | NetworkPolicy, агент CNI, MTU, conntrack |
| 6. Service/DNS | Резолвится, но нет соединения; NXDOMAIN | EndpointSlice, селектор, `targetPort`, CoreDNS, `ndots` |
| 7. Приложение | Ошибки за здоровой инфраструктурой | Зависимости, конфигурация, семантика readiness |

| Код выхода / причина | Значение |
|---|---|
| 0 | Чистый выход — проверьте `restartPolicy` и команду |
| 1 | Ошибка приложения |
| 126 / 127 | Команда не исполняема / не найдена |
| 137 | SIGKILL — OOM-kill или убийство после grace period |
| 143 | SIGTERM — штатное завершение |
| `CreateContainerConfigError` | Упомянутый ConfigMap/Secret/ключ отсутствует |

**Триаж на уровне кластера:**

1. `kubectl get nodes` — NotReady, условия давления.
2. `kubectl get pods -n kube-system` — CoreDNS, CNI, CSI, kube-proxy.
3. `kubectl get --raw='/readyz?verbose'` — проверки apiserver и etcd.
4. Недавние изменения — webhook'и, NetworkPolicy, апгрейды node-пула или аддонов.

**Подводный камень:** многие «сетевые» отказы — это пустой EndpointSlice, неверный `targetPort` или падающая readiness-проба — подтверждайте endpoint'ы прежде, чем проходить слои CNI.

---

## Типичные production-сбои

| Паттерн | Причина | Исправление / предотвращение |
|---|---|---|
| CrashLoopBackOff из-за проб | Агрессивный liveness на медленном или загруженном приложении | `startupProbe`; раздельная семантика liveness/readiness |
| Pending из-за фрагментации | Суммарная ёмкость есть, но ни один узел не вмещает | Более крупные узлы, автомасштабировщик, меньшие requests |
| ImagePullBackOff | Отсутствующие/просроченные `imagePullSecrets`, лимиты registry | Pull-through кэш, аутентифицированные pull'ы |
| Service в никуда | Опечатка в селекторе / несовпадение меток | Проверяйте EndpointSlice заранее |
| Застрявший `Terminating` | Finalizer, чей контроллер исчез | Переустановите контроллер; в крайнем случае `kubectl patch ... -p '{"metadata":{"finalizers":[]}}' --type=merge` |
| Замедление всего кластера | Задержка диска etcd или размер БД; троттлинг APF | Метрики fsync etcd, дефрагментация, поиск болтливых клиентов |
| Drain'ы зависают | PDB с 0 разрешённых disruption, `do-not-disrupt` | PDB с `maxUnavailable`, исправление нездоровых подов |
| Ни один под не допускается | Webhook недоступен с `failurePolicy: Fail` | Исключить свой namespace + kube-system; HA webhook |
| Задержка при низком CPU | Тугие CPU-лимиты, троттлинг CFS | Снять/поднять CPU-лимиты, следить за коэффициентом throttling |
| Eviction на «наполовину пустом» узле | Burstable-поды выше requests, memory pressure | Реалистичные requests, лимит памяти = request |
| Зональный PV застрял | `Immediate`-биндинг, несовпадение зоны | StorageClass с `WaitForFirstConsumer` |
| Апгрейд ломает деплои | Удалённый API в чартах/состоянии релиза Helm | Сканирование устаревших API перед апгрейдом |
| Прерывистые таймауты DNS | Гонки conntrack, `ndots:5`, недомасштабированный CoreDNS | NodeLocal DNSCache, FQDN с завершающей точкой, масштабирование CoreDNS |

**Подводный камень:** большинство инцидентов на уровне кластера сводятся к общей зависимости — etcd, webhook, CoreDNS или CNI — так что проверяйте их прежде отдельных рабочих нагрузок.
