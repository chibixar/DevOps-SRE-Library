# Глубокое погружение: внутреннее устройство планировщика Kubernetes

> **Область охвата:** очереди kube-scheduler, точки расширения Scheduling Framework и дефолтные
> плагины, математика фильтрации и оценки, topology spread, affinity, taints, preemption,
> сэмплирование на масштабе, конфигурация/профили, несколько планировщиков, и как диагностировать
> Pending-поды. Контекст Tier 1: [`../kubernetes.md`](../kubernetes.md#планирование-scheduling).
> Requests/limits, QoS и node allocatable: [`kubernetes-resource-management-qos.deep-dive.md`](kubernetes-resource-management-qos.deep-dive.md).
> Провижининг узлов для непланируемых подов (Cluster Autoscaler, Karpenter):
> [`autoscaling-hpa-vpa-karpenter.deep-dive.md`](autoscaling-hpa-vpa-karpenter.deep-dive.md).
> Топология томов: [`kubernetes-storage-csi-internals.deep-dive.md`](kubernetes-storage-csi-internals.deep-dive.md).
> Bin-packing ради стоимости: [`kubernetes-cost-and-capacity-optimization.deep-dive.md`](kubernetes-cost-and-capacity-optimization.deep-dive.md).

## Оглавление

- [Что планировщик делает и не делает](#что-планировщик-делает-и-не-делает)
- [Очереди планирования](#очереди-планирования)
- [Конвейер Scheduling Framework](#конвейер-scheduling-framework)
- [Дефолтные плагины](#дефолтные-плагины)
- [Соответствие ресурсов и почему "недостаточно CPU" может вводить в заблуждение](#соответствие-ресурсов-и-почему-недостаточно-cpu-может-вводить-в-заблуждение)
- [Математика оценки (Scoring)](#математика-оценки-scoring)
- [Node Affinity, Taints и Tolerations](#node-affinity-taints-и-tolerations)
- [Inter-Pod Affinity и Anti-Affinity](#inter-pod-affinity-и-anti-affinity)
- [Ограничения распределения по топологии подов](#ограничения-распределения-по-топологии-подов)
- [Планирование с учётом томов](#планирование-с-учётом-томов)
- [Priority и Preemption](#priority-и-preemption)
- [Scheduling Gates и Gang Scheduling](#scheduling-gates-и-gang-scheduling)
- [Производительность планировщика на масштабе](#производительность-планировщика-на-масштабе)
- [Конфигурация и профили](#конфигурация-и-профили)
- [Несколько планировщиков](#несколько-планировщиков)
- [Observability](#observability)
- [Диагностика Pending-пода](#диагностика-pending-пода)
- [Крайние случаи](#крайние-случаи)
- [Вопросы для собеседования / повторения](#вопросы-для-собеседования--повторения)

---

## Что планировщик делает и не делает

kube-scheduler наблюдает за подами с пустым `spec.nodeName` и `spec.schedulerName`,
совпадающим с его профилем, выбирает узел и пишет `Binding`. Это всё.

```
           watch: поды (nodeName="")         watch: узлы, PV, PVC, CSINode, ...
                    │                                   │
                    ▼                                   ▼
            ┌──────────────┐   pop    ┌───────────────────────────────┐   POST pods/<p>/binding
 informer → │ SchedulingQ  │ ───────► │ цикл планирования (серийный) │ ─► цикл bind'а (асинхронный)
            └──────────────┘          │ filter → score → reserve      │       │
                    ▲  requeue         └───────────────────────────────┘       ▼
                    └──────── непланируем / сбой bind'а ─────────── kubelet видит nodeName, стартует под
```

| Делает | Не делает |
|---|---|
| Выбирает узел для каждого непривязанного пода | Перемещает работающие поды (это делает descheduler) |
| Учитывает по **requests** в своём кеше | Смотрит на фактическое использование CPU/памяти |
| Выселяет поды с более низким приоритетом, если разрешено | Создаёт узлы (Cluster Autoscaler/Karpenter реагируют на Unschedulable-поды) |
| Уважает affinity, taints, spread, тома | Перепроверяет размещение после bind'а ("IgnoredDuringExecution") |

- **Обход** — прямая установка `spec.nodeName` полностью пропускает планировщик (никаких проверок taint, ресурсов или affinity, кроме admission kubelet'а). Kubelet тогда может отклонить с `OutOfcpu` / `OutOfmemory`.
- **DaemonSet'ы** — планируются дефолтным планировщиком с 1.12 (GA 1.17) через термин node affinity `matchFields: metadata.name`, внедряемый контроллером DaemonSet.

**Подводный камень:** "IgnoredDuringExecution" означает, что изменение меток узла никогда не
выселяет уже работающие там поды. Перемаркировка узлов для дренажа нагрузки ничего не делает, пока
поды не будут пересозданы.

---

## Очереди планирования

| Подочередь | Содержимое | Покидает, когда |
|---|---|---|
| `activeQ` (куча) | Поды, готовые к попытке, упорядочены по QueueSort | Извлечён циклом планирования |
| `backoffQ` | Поды, недавно упавшие | Backoff истекает: 1с начальный, удваивается, максимум 10с (`podInitialBackoffSeconds`, `podMaxBackoffSeconds`) |
| `unschedulablePods` | Поды, которым не подошёл ни один узел | Релевантное событие кластера (добавлен узел, под удалён, PV привязан...) или сброс через 5 минут (`podMaxInUnschedulablePodsDuration`) |
| gated | Поды со `schedulingGates` | Все gates удалены |

- **Requeue, управляемый событиями** — когда узел добавлен или под удалён, планировщик перемещает непланируемые поды, которым теперь могут подойти, обратно в `activeQ`/`backoffQ`.
- **QueueingHints** (бета 1.28, включено по умолчанию с 1.32, GA 1.34) — каждый плагин декларирует, какие события могут устранить его отказ, так что под, отклонённый из-за taint, не повторяется при каждом несвязанном удалении пода.
- **QueueSort** — дефолт `PrioritySort`: сначала более высокий `spec.priority`, затем FIFO по времени постановки в очередь.

**Разобранный пример — каденция повторов:** под падает 5 раз подряд, всё ещё крутясь в `backoffQ`:
1с, 2с, 4с, 8с, 10с, 10с... Если он попадает в `unschedulablePods` и ничего релевантного не происходит,
он повторяется не позднее, чем через 5 минут.

**Подводный камень:** поток высокоприоритетных непланируемых подов не блокирует поды с более
низким приоритетом — непланируемые поды покидают `activeQ`. Но поток высокоприоритетных
*планируемых* подов блокирует: очередь строго упорядочена, и поды с более низким приоритетом ждут.

---

## Конвейер Scheduling Framework

С 1.19 планирование — это конвейер плагинов. Один под за раз проходит через **цикл планирования**
(серийный); **цикл bind'а** выполняется асинхронно, так что следующий под может начаться.

```
PreEnqueue → QueueSort
──────────────── цикл планирования (один под за раз) ────────────────
PreFilter → Filter (параллельно по узлам) → PostFilter (только если 0 узлов подошло: preemption)
          → PreScore → Score (параллельно) → NormalizeScore → выбрать наивысший
          → Reserve  (предположить под на узле в кеше)
          → Permit   (одобрить / отклонить / ждать)
──────────────── цикл bind'а (асинхронная горутина) ─────────────────────
WaitOnPermit → PreBind (например, привязать PVC) → Bind (POST binding) → PostBind
сбой в любом месте после Reserve → Unreserve → под обратно в очередь
```

| Точка расширения | Назначение | Пример плагина |
|---|---|---|
| PreEnqueue (1.26+) | Держать под вне activeQ | SchedulingGates |
| QueueSort | Упорядочить ожидающие поды | PrioritySort |
| PreFilter | Предвычислить состояние уровня пода, ранний отказ | NodeResourcesFit, PodTopologySpread, InterPodAffinity |
| Filter | Жёсткие ограничения на узел | TaintToleration, NodeAffinity, NodeResourcesFit, VolumeBinding |
| PostFilter | Реакция на "ни один узел не подошёл" | DefaultPreemption |
| PreScore / Score | Ранжировать подходящие узлы 0–100 на плагин | NodeResourcesFit, BalancedAllocation, ImageLocality |
| NormalizeScore | Пересчитать баллы плагина в 0–100 | TaintToleration, NodeAffinity |
| Reserve / Unreserve | Зарезервировать ресурсы узла в кеше | VolumeBinding, DynamicResources |
| Permit | Отложить/отклонить bind | Coscheduling (внешний для дерева) |
| PreBind | Работа перед bind'ом | VolumeBinding (привязывает PV) |
| Bind | Записать binding | DefaultBinder |
| PostBind | Информационная | — |

- **Assume** — после Reserve кеш планировщика считает под работающим на узле, так что следующий под в цикле планирования уже видит уменьшенную ёмкость, до записи в API.
- **Filter выполняется параллельно** по узлам (`parallelism`, дефолт 16 горутин).

```bash
kubectl get events -A --field-selector reason=FailedScheduling
kubectl describe pod <pending-pod>    # "0/5 nodes are available: 3 Insufficient memory, 2 node(s) had untolerated taint ..."
```

**Подводный камень:** Reserve + assume делают взгляд планировщика оптимистичным. Если bind
позже падает (ошибка API, сбой тома в PreBind), Unreserve откатывает — но несколько следующих подов
уже были размещены против уменьшенной ёмкости, так что шторм сбоев bind'а может ненадолго оставить
узлы недозаполненными.

---

## Дефолтные плагины

| Плагин | Точки | Отклоняет, когда / оценивает по |
|---|---|---|
| `SchedulingGates` | PreEnqueue | `spec.schedulingGates` непусто |
| `PrioritySort` | QueueSort | — |
| `NodeUnschedulable` | Filter | `spec.unschedulable` (cordon) и нет совпадающего toleration |
| `NodeName` | Filter | Несовпадение `spec.nodeName` |
| `NodePorts` | PreFilter, Filter | `hostPort` уже используется на узле |
| `NodeResourcesFit` | PreFilter, Filter, Score | Requests превышают allocatable − запрошенное; оценка по стратегии |
| `NodeResourcesBalancedAllocation` | Score | Предпочитает сбалансированные доли CPU/памяти |
| `NodeAffinity` | Filter, Score | `nodeSelector`, обязательная/предпочитаемая node affinity |
| `TaintToleration` | Filter, Score | Нетолерируемые `NoSchedule`/`NoExecute`; меньше `PreferNoSchedule` оценивается выше |
| `InterPodAffinity` | PreFilter, Filter, Score | Обязательная (анти-)affinity; предпочитаемые термины оцениваются |
| `PodTopologySpread` | PreFilter, Filter, Score | Нарушения skew `DoNotSchedule`; балл распределения |
| `VolumeBinding` | PreFilter, Filter, Reserve, PreBind | PVC непривязан/непривязываем, node affinity PV |
| `VolumeRestrictions` | Filter | Конфликтующее использование тома (например, RWOP) |
| `VolumeZone` | Filter | Метки зоны PV vs зона узла |
| `NodeVolumeLimits` | Filter | Лимит attach у CSI (`CSINode.spec.drivers[].allocatable.count`) |
| `ImageLocality` | Score | У узла уже есть образы (взвешено по размеру) |
| `DynamicResources` | многие | DRA ResourceClaims (GA 1.34) |
| `DefaultPreemption` | PostFilter | — |
| `DefaultBinder` | Bind | — |

Дефолтные веса Score (multiPoint, последние версии): **TaintToleration 3, NodeAffinity 2,
PodTopologySpread 2, InterPodAffinity 2, NodeResourcesFit 1, NodeResourcesBalancedAllocation
1, ImageLocality 1**.

**Подводный камень:** `PreferNoSchedule` — это всего лишь вход в оценку с весом 3 против
общего ~12 — когда кластер занят, поды всё равно попадают на эти узлы. Это подсказка, не ограждение.

---

## Соответствие ресурсов и почему "недостаточно CPU" может вводить в заблуждение

NodeResourcesFit сравнивает **requests** пода с **allocatable** узла минус сумма **requests**
уже назначенных подов (включая предполагаемые поды) — чисто учёт по requests, независимо от
фактического использования.

```
allocatable = capacity − kube-reserved − system-reserved − жёсткий порог eviction
подходит  ⇔  Σ requests(на узле) + request(под) ≤ allocatable     (на ресурс: cpu, память,
                                                              ephemeral-storage, pods, расширенные)
request пода = max( max(обычные initContainers), Σ контейнеры + Σ sidecar initContainers ) + overhead
```

- **Следствие 1** — узел с реальной утилизацией 90% (`kubectl top node`) всё ещё может принимать поды, если работающие поды недо-запрашивают (BestEffort, или Burstable, превышающий request).
- **Следствие 2** — узел с реальной утилизацией 10% отказывает подам, если существующие поды *запросили* большую часть allocatable.
- **Sidecar'ы** (`initContainers` с `restartPolicy: Always`, бета включено по умолчанию 1.29, GA 1.33) — их requests добавляются в работающую сумму, в отличие от обычных init-контейнеров.
- **`spec.overhead`** — overhead RuntimeClass (Kata, gVisor) добавляется к requests.
- **Расширенные ресурсы** (`nvidia.com/gpu`) — целое число, никогда не оверкоммитится, requests должны равняться limits.
- **`pods`** — `maxPods` (дефолт kubelet 110; на EKS VPC CNI выводится из лимитов ENI) — тоже ресурс: `Too many pods`.

```bash
kubectl describe node <node> | grep -A10 "Allocated resources:"   # Σ requests/limits vs allocatable
kubectl top node <node>                                            # фактическое использование — отдельный вопрос
kubectl get pods -A --field-selector spec.nodeName=<node> \
  -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,CPU_REQ:.spec.containers[*].resources.requests.cpu'
```

> **Ключевая мысль:** "узел не занят, почему он не планирует?" и "узел на 95% CPU,
> почему планировщик продолжает добавлять поды?" — это один и тот же ответ: планировщик видит
> requests, не использование.

**Подводный камень:** под без requests (BestEffort) помещается на любой узел с оставшимися слотами
подов — он считается за ноль. Namespace без дефолта `LimitRange` может упаковать сотни
BestEffort-подов на один узел, который затем начнёт трэшиться. См. deep-dive по управлению ресурсами.

---

## Математика оценки (Scoring)

Каждый плагин Score возвращает 0–100 на узел; финальный балл = Σ (вес плагина × нормализованный
балл). Ничьи разрешаются случайно среди верхних узлов.

| `NodeResourcesFit.scoringStrategy.type` | Балл на ресурс | Эффект |
|---|---|---|
| `LeastAllocated` (дефолт) | `(allocatable − запрошено) / allocatable × 100` | Распределение по узлам |
| `MostAllocated` | `запрошено / allocatable × 100` | Bin-pack (хорошо сочетается с autoscaler'ами, схлопывающими пустые узлы) |
| `RequestedToCapacityRatio` | Пользовательская кусочная функция от утилизации | Кастомные кривые |

Ресурсы взвешены (дефолт `cpu: 1`, `memory: 1`) и усредняются. BalancedAllocation оценивает
`(1 − stddev(долей)) × 100`.

**Разобранный пример — под запрашивает 500m CPU, 2 Гиб памяти:**

| | Узел A | Узел B |
|---|---|---|
| Allocatable | 4000m, 16 Гиб | 8000m, 32 Гиб |
| Уже запрошено | 1000m, 4 Гиб | 6000m, 8 Гиб |
| После размещения (доля использования) | CPU 1500/4000 = 0.375; память 6/16 = 0.375 | CPU 6500/8000 = 0.8125; память 10/32 = 0.3125 |
| LeastAllocated | ((0.625 + 0.625)/2) × 100 = **62** | ((0.1875 + 0.6875)/2) × 100 = **43** |
| BalancedAllocation | stddev 0 → **100** | stddev 0.25 → **75** |
| Взвешенная сумма (1 + 1) | **162** | **118** |

Узел A побеждает. С `MostAllocated`, узел B оценивается как (0.8125 + 0.3125)/2 × 100 = 56
против 37 у A, но член баланса (100 против 75) всё равно решает: A 137 против B 131. Профили
bin-packing часто отключают BalancedAllocation по этой причине — тогда B побеждает 56 против 37.

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: bin-packing
    pluginConfig:
      - name: NodeResourcesFit
        args:
          scoringStrategy:
            type: MostAllocated
            resources:
              - { name: cpu, weight: 1 }
              - { name: memory, weight: 1 }
    plugins:
      score:
        disabled:
          - name: NodeResourcesBalancedAllocation
```

**Подводный камень:** оценка ранжирует только среди узлов, прошедших Filter *и*
просэмплированных (см. раздел производительности). "Почему он не выбрал очевидно лучший узел?"
на крупном кластере часто значит "этот узел никогда не оценивался".

---

## Node Affinity, Taints и Tolerations

```yaml
spec:
  nodeSelector: { kubernetes.io/arch: arm64 }             # простое AND равенств
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:                                # термины объединены ИЛИ
          - matchExpressions:                             # выражения внутри термина объединены И
              - { key: topology.kubernetes.io/zone, operator: In, values: [eu-west-1a, eu-west-1b] }
              - { key: node.kubernetes.io/instance-type, operator: NotIn, values: [t3.small] }
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 50                                      # 1-100, суммируется затем нормализуется
          preference:
            matchExpressions:
              - { key: karpenter.sh/capacity-type, operator: In, values: [spot] }
  tolerations:
    - { key: dedicated, operator: Equal, value: gpu, effect: NoSchedule }
    - { key: node.kubernetes.io/unreachable, operator: Exists, effect: NoExecute, tolerationSeconds: 60 }
```

| Эффект taint | Новые поды | Работающие поды |
|---|---|---|
| `NoSchedule` | Отклоняются, если не толерируется | Не затронуты |
| `PreferNoSchedule` | Штраф к баллу | Не затронуты |
| `NoExecute` | Отклоняются, если не толерируется | Выселяются, если не толерируется; `tolerationSeconds` задерживает выселение |

| Встроенный taint | Устанавливается | Дефолтная toleration |
|---|---|---|
| `node.kubernetes.io/not-ready` / `unreachable` (NoExecute) | Контроллер жизненного цикла узла | 300с, добавляется admission'ом `DefaultTolerationSeconds` |
| `node.kubernetes.io/unschedulable` (NoSchedule) | `kubectl cordon` | Поды DaemonSet толерируют |
| `node.kubernetes.io/memory-pressure`, `disk-pressure`, `pid-pressure` | Условия kubelet | Некоторые DaemonSet'ы толерируют |
| `node.kubernetes.io/network-unavailable` | CNI / маршруты облака не готовы | DaemonSet'ы с hostNetwork |
| `node-role.kubernetes.io/control-plane` (NoSchedule) | kubeadm | ничего |

> **Ключевая мысль:** taint'ы *отталкивают*, affinity *притягивает*. Выделенным узлам нужно оба:
> taint, чтобы другие поды держались подальше, и node affinity, чтобы выделенные поды не попадали
> в другое место.

**Подводный камень:** дефолтная toleration `unreachable` в 300с означает, что поды мёртвого узла
остаются `Running`/`Terminating` в API ~5 минут плюс `node-monitor-grace-period`, прежде чем
создаются замены. Латентно-чувствительные stateless-нагрузки часто снижают `tolerationSeconds`
до 30–60с.

---

## Inter-Pod Affinity и Anti-Affinity

```yaml
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector: { matchLabels: { app: web } }
        topologyKey: kubernetes.io/hostname       # не более одного web-пода на узел
  podAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        podAffinityTerm:
          labelSelector: { matchLabels: { app: redis } }
          topologyKey: topology.kubernetes.io/zone
```

- **Стоимость** — для каждого узла-кандидата планировщик должен рассмотреть существующие поды,
  совпадающие с селектором в этом домене топологии; исторически самый дорогой плагин, и апстрим-гайды
  предостерегали против него на кластерах свыше нескольких сотен узлов. Предвычисление в PreFilter
  улучшило это, но всё ещё масштабируется с числом совпадающих подов.
- **Симметрия** — обязательная anti-affinity обеспечивается в обоих направлениях: anti-affinity
  существующего пода может отклонить входящий под, даже если у входящего пода нет правил.
- **`namespaceSelector` / `namespaces`** — термины по умолчанию относятся к собственному namespace
  пода.
- **`matchLabelKeys`** (GA 1.33) — например, `pod-template-hash`, ограничивает правило той же
  ревизией ReplicaSet.

**Подводный камень:** обязательная anti-affinity на hostname с `replicas` > числа узлов
оставляет дополнительные реплики Pending навсегда — и во время rolling update с `maxSurge`,
surge-под не помещается. Предпочитайте topology spread с `maxSkew: 1`.

---

## Ограничения распределения по топологии подов

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule       # жёсткое (Filter); ScheduleAnyway = мягкое (Score)
    labelSelector:
      matchLabels: { app: web }
    matchLabelKeys: [pod-template-hash]    # бета 1.27: считать только поды той же ревизии
    minDomains: 3                          # GA 1.30: считать отсутствующие домены как 0 подов
    nodeAffinityPolicy: Honor              # GA 1.33: считать только узлы, на которые под мог бы попасть
    nodeTaintsPolicy: Ignore
```

**Определение:** skew для домена *d* = совпадающие поды в *d* − **глобальный минимум** среди
подходящих доменов. С `DoNotSchedule` размещение отклоняется, если оно делает skew > `maxSkew`.

**Разобранный пример — 3 зоны, `maxSkew: 1`, текущие a=3, b=2, c=2, один новый под:**

| Разместить в | Новые счётчики | max − min | Разрешено? |
|---|---|---|---|
| a | 4 / 2 / 2 | 2 | Нет |
| b | 3 / 3 / 2 | 1 | Да |
| c | 3 / 2 / 3 | 1 | Да |

**Разобранный пример — `minDomains`:** у кластера сейчас есть узлы только в 2 из 3 зон (зона c
масштабирована до нуля). Без `minDomains` минимум вычисляется только по a и b, и поды продолжают
попадать туда. С `minDomains: 3` глобальный минимум считается как 0, пока существует меньше 3
доменов, так что a/b заполняются до `maxSkew`, а дальнейшие поды уходят в Pending — что и заставляет
Cluster Autoscaler/Karpenter провижинить узел в зоне c.

| | Topology spread | Pod anti-affinity |
|---|---|---|
| Выражает | Пропорциональное распределение (`maxSkew`) | Бинарное «избегать совместного размещения» |
| Масштаб | Счётчики по домену | Попарное совпадение пода |
| Мягкий режим | `ScheduleAnyway` | термины `preferred...` |
| Типичное применение | Распределить реплики по зонам/узлам | Строго один-на-узел для кворумных систем |

- **Дефолты кластера** — когда под не указывает ограничений, планировщик применяет системные
  дефолты: `kubernetes.io/hostname` maxSkew 3 и `topology.kubernetes.io/zone` maxSkew 5, оба
  `ScheduleAnyway`, используя селектор владеющего Service/ReplicaSet пода.
- **Только на момент планирования** — распределение деградирует после scale-down или потери узла;
  ребалансировка требует descheduler (`RemovePodsViolatingTopologySpreadConstraint`).

**Подводный камень:** узлы, у которых отсутствует метка `topologyKey`, исключаются для
ограничений `DoNotSchedule` — node pool без `topology.kubernetes.io/zone` (некоторые bare-metal
установки) невидим для подов с zone-spread, которые затем уходят в Pending с
`node(s) didn't match pod topology spread constraints (missing required label)`.

---

## Планирование с учётом томов

| `volumeBindingMode` StorageClass | Когда PV выбирается/провижинится | Риск |
|---|---|---|
| `Immediate` | При создании PVC, до любого пода | Том создан в зоне X, под затем должен пойти в X — может конфликтовать с affinity/ёмкостью |
| `WaitForFirstConsumer` | Во время планирования (VolumeBinding PreBind) | Планировщик выбирает узел, провижинер создаёт том в зоне этого узла |

- **Зональное блочное хранилище** (EBS, PD) — существующий PV несёт node affinity для своей зоны;
  под, использующий его, может пойти только на узлы в этой зоне: `node(s) had volume node affinity conflict`.
- **Лимиты attach** — NodeVolumeLimits использует счётчики allocatable `CSINode` (например, лимит
  подключений EBS на тип инстанса Nitro); превышение даёт `node(s) exceed max volume count`.

```bash
kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}' | jq
kubectl get csinode <node> -o jsonpath='{.spec.drivers[*].allocatable}'
```

**Подводный камень:** под StatefulSet, чей PV в зоне a, после того как зона a теряет ёмкость,
остаётся Pending навсегда — планировщик не может переместить том. Ёмкость на зону, а не на кластер,
важна для stateful-нагрузок.

---

## Priority и Preemption

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: high-priority
value: 1000000                          # пользовательские классы ≤ 1,000,000,000
globalDefault: false
preemptionPolicy: PreemptLowerPriority  # или Never
description: "customer-facing APIs"
```

| Встроенный класс | Значение |
|---|---|
| `system-node-critical` | 2,000,001,000 |
| `system-cluster-critical` | 2,000,000,000 |
| дефолт (без класса, без globalDefault) | 0 |

**Поток preemption (DefaultPreemption, PostFilter):**

1. Запускается только когда Filter отклонил **каждый** узел.
2. Для каждого узла, где удаление подов с более низким приоритетом могло бы помочь (узлы,
   отклонённые по причинам, которые preemption не может исправить — taints, affinity, node
   selector — пропускаются: `Preemption is not helpful for scheduling`), симулировать удаление
   всех подов с более низким приоритетом, затем добавить обратно столько, сколько возможно
   (сначала наивысший приоритет), пока ожидающий под всё ещё помещается → минимальный набор жертв.
3. PodDisruptionBudget соблюдаются **по возможности**, не гарантированно — жертвы, нарушающие
   PDB, избегаются по возможности, но не гарантированно.
4. Выбрать узел по порядку: наименьшее число нарушений PDB → наименьший наивысший приоритет
   жертвы → наименьшая сумма приоритетов жертв → наименьшее число жертв → самое позднее время старта
   жертв.
5. Установить `status.nominatedNodeName` на ожидающем поде, удалить жертвы (корректно, уважая
   `terminationGracePeriodSeconds`).
6. Под возвращается в очередь и привязывается, как только ёмкость реально освобождается —
   возможно, к *другому* узлу, если он освободился первым.

**Разобранный пример — задержка preemption:** у жертв `terminationGracePeriodSeconds: 60`
и `preStop`-sleep в 20с. Высокоприоритетный под ждёт ~20–60с после номинации, плюс скачивание
образа — preemption не мгновенна.

- **`preemptionPolicy: Never`** — прыгает вперёд в очереди (по приоритету), но никогда не
  выселяет; хорошо для важной batch-работы, которая не должна нарушать сервисы.
- **Риск каскада** — неправильно настроенный `globalDefault` с высоким классом делает каждый
  новый под преемптором; выселенные поды пересоздаются, и кластер трясётся.

**Подводный камень:** preemption не учитывает поды на *других* узлах, освобождаемые
scale-up'ом. Karpenter/Cluster Autoscaler и preemption могут оба действовать: поды с низким
приоритетом выселяются, даже если новый узел прибыл бы через 60с. Используйте `Never` или более
низкие приоритеты для нагрузок, которые лучше подождут, чем будут вытеснены.

---

## Scheduling Gates и Gang Scheduling

```yaml
spec:
  schedulingGates:            # GA 1.30
    - name: example.com/quota-check
```

- **Gates** — поды создаются, но остаются вне `activeQ` (статус `SchedulingGated`), пока
  контроллер не уберёт все gates; циклы планировщика не тратятся впустую, нет реакции
  autoscaler'а.
- **Gang (всё-или-ничего) планирование** — дефолтный планировщик размещает поды по одному;
  job распределённого обучения из 8 подов может получить 6 размещённых и зависнуть в ожидании
  ёмкости, удерживая GPU.

| Подход | Механизм |
|---|---|
| Kueue | Очередь job'ов/квота; допускает целые нагрузки, снимая gates/suspension, когда квота позволяет |
| Плагин Coscheduling (scheduler-plugins) | `PodGroup` + Permit ждёт, пока `minMember` подов не станут резервируемыми |
| Volcano | Отдельный batch-планировщик с gang, очередями, честным разделением |

**Подводный камень:** gated-поды невидимы для Cluster Autoscaler/Karpenter как спрос — если
контроллер, снимающий gates, сломан, поды сидят в gated-состоянии навсегда без какого-либо
scale-up или события `FailedScheduling`. Мониторьте `scheduler_pending_pods{queue="gated"}`.

---

## Производительность планировщика на масштабе

Стоимость Filter ∝ ожидающие поды × узлы-кандидаты × плагины filter. Для крупных кластеров
планировщик прекращает поиск, как только нашёл **достаточно подходящих узлов**, и оценивает
только их.

**Адаптивный дефолт (`percentageOfNodesToScore` не задан или 0):**

```
pct  = max(5, 50 − numNodes/125)          # процент
find = max(100, numNodes × pct / 100)      # подходящих узлов для поиска перед остановкой
(кластеры ≤ 100 узлов: все узлы оцениваются)
```

| Размер кластера | pct | Подходящих узлов для поиска |
|---|---|---|
| 100 | — | все 100 |
| 500 | 46% | 230 |
| 1,000 | 42% | 420 |
| 5,000 | 10% | 500 |
| 10,000 | 5% (нижний предел) | 500 |

- **Старт round-robin** — каждый цикл начинает поиск там, где остановился последний, так что
  со временем все узлы получают рассмотрение.
- **Рычаги пропускной способности** — `parallelism` (дефолт 16), `percentageOfNodesToScore`,
  клиентский QPS к API server (`clientConnection.qps` 50 / `burst` 100 дефолты в конфигурации
  планировщика), и избегание дорогих плагинов (обязательная inter-pod affinity).

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
percentageOfNodesToScore: 50
parallelism: 32
clientConnection: { qps: 100, burst: 200 }
```

**Подводный камень:** лимиты пропускной способности часто вообще не связаны с планировщиком —
записи binding проходят через API server и etcd, и admission-вебхуки на создание пода (выше
планировщика по потоку) могут доминировать. Проверьте
`scheduler_scheduling_attempt_duration_seconds`, прежде чем настраивать.

---

## Конфигурация и профили

```yaml
apiVersion: kubescheduler.config.k8s.io/v1      # v1 GA с 1.25
kind: KubeSchedulerConfiguration
leaderElection: { leaderElect: true }
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: PodTopologySpread
        args:
          defaultingType: List
          defaultConstraints:
            - { maxSkew: 1, topologyKey: topology.kubernetes.io/zone, whenUnsatisfiable: ScheduleAnyway }
      - name: DefaultPreemption
        args: { minCandidateNodesPercentage: 10, minCandidateNodesAbsolute: 100 }
  - schedulerName: batch-binpack
    plugins:
      multiPoint:
        disabled: [{ name: PodTopologySpread }]
    pluginConfig:
      - name: NodeResourcesFit
        args: { scoringStrategy: { type: MostAllocated } }
```

```bash
kube-scheduler --config=/etc/kubernetes/scheduler-config.yaml
kubectl -n kube-system get lease kube-scheduler -o jsonpath='{.spec.holderIdentity}'
```

- **Профили** — один процесс планировщика, несколько `schedulerName`, общий кеш и очередь; нет
  гонки между ними.
- **Управляемые control plane** — EKS/GKE/AKS не позволяют менять конфигурацию дефолтного
  планировщика (GKE предлагает профиль автомасштабирования `optimize-utilization`, переключающий
  на bin-packing); кастомные профили там означают запуск второго планировщика.

**Подводный камень:** версия API конфигурации важна — `v1beta2`/`v1beta3` были удалены в
1.28/1.29. Обновление control plane со старым файлом конфигурации заставляет kube-scheduler
падать в цикле при старте.

---

## Несколько планировщиков

```yaml
spec:
  schedulerName: my-custom-scheduler
```

- **Кастомный планировщик** — другой контроллер, наблюдающий за непланируемыми подами со своим
  именем; обычно построен на Framework (scheduler-plugins) для специализированной логики: gang
  scheduling, осведомлённость о топологии GPU, bin-packing с настройкой под стоимость.
- **У отдельных процессов отдельные кеши** — два планировщика, размещающих поды на одних и тех же
  узлах, не видят предполагаемые поды друг друга; оба могут решить, что у узла есть место, и
  admission kubelet'а отклоняет проигравшего (`OutOfcpu`) после bind'а.

| | Профили (один процесс) | Отдельные планировщики |
|---|---|---|
| Кеш | Общий | Отдельный (гонка за ёмкость) |
| Использование | Разные наборы оценки/плагинов | Другая кодовая база (Volcano, кастомный) |
| Управляемые кластеры | Не настраивается для дефолта | Разверните свой |

**Подводный камень:** если два планировщика оба действуют на один и тот же под
(неправильная конфигурация), предусловие binding API server'а предотвращает двойной bind — проигравший
получает конфликт и должен обработать его как не-фатальный. Поды с опечаткой в `schedulerName`
просто остаются Pending **без событий**, поскольку ни один планировщик не претендует на них.

---

## Observability

| Метрика | Метки | Использование |
|---|---|---|
| `scheduler_pending_pods` | `queue` = active, backoff, unschedulable, gated | Отставание по классу причины |
| `scheduler_schedule_attempts_total` | `result` = scheduled, unschedulable, error; `profile` | Доля успеха/неудачи |
| `scheduler_scheduling_attempt_duration_seconds` | `result`, `profile` | Задержка на попытку |
| `scheduler_pod_scheduling_sli_duration_seconds` | `attempts` | От начала до конца от первой постановки в очередь (1.29+; заменяет устаревший `pod_scheduling_duration_seconds`) |
| `scheduler_framework_extension_point_duration_seconds` | `extension_point`, `status` | Какая фаза медленная |
| `scheduler_plugin_execution_duration_seconds` | `plugin`, `extension_point` | Какой плагин медленный (сэмплировано) |
| `scheduler_preemption_attempts_total` / `scheduler_preemption_victims` | — | Churn preemption |
| `scheduler_unschedulable_pods` | `plugin` | Какой плагин отклоняет |

**Подводный камень:** на управляемых кластерах метрики планировщика часто не скрейпятся по
умолчанию; включите метрики/логирование control plane (тип лога `scheduler` EKS, метрики control
plane GKE), чтобы видеть причины `FailedScheduling` за пределами событий, которые истекают через 1ч.

---

## Диагностика Pending-пода

```bash
kubectl get pod <pod> -o jsonpath='{.spec.nodeName}{"\n"}{.status.conditions[?(@.type=="PodScheduled")]}{"\n"}'
kubectl describe pod <pod>                                         # Events: сообщение FailedScheduling
kubectl get events -n <ns> --field-selector involvedObject.name=<pod>,reason=FailedScheduling
kubectl get pod <pod> -o jsonpath='{.status.nominatedNodeName}'    # preemption в процессе?
kubectl get pod <pod> -o jsonpath='{.spec.schedulingGates}'        # gated?
```

1. **Установлен ли `nodeName`?** Если да, это проблема kubelet/рантайма, не планировщика.
2. **Вообще нет событий?** Проверьте `schedulerName`, scheduling gates, и что планировщик
   работает (`kubectl -n kube-system get lease kube-scheduler`).
3. **Прочитайте разбивку FailedScheduling** — счётчики узлов по каждой причине говорят вам,
   какой плагин отклонил сколько узлов.
4. **Сверьтесь с ожидаемыми узлами** — `kubectl describe node`: allocatable vs запрошено,
   taints, метки, условия.
5. **Раздел preemption** — `No preemption victims found` или `Preemption is not helpful`
   означает, что приоритет это не исправит.
6. **Взгляд autoscaler'а** — отказывается ли CA/Karpenter добавлять узлы (лимиты NodePool,
   фильтры типа инстанса, нет совпадающей node group)? См. deep-dive по автомасштабированию.

**Декодер сообщений:**

| Фрагмент сообщения | Плагин | Направление исправления |
|---|---|---|
| `Insufficient cpu` / `Insufficient memory` | NodeResourcesFit | Снизить requests, добавить ёмкость, проверить requests других подов |
| `Too many pods` | NodeResourcesFit (`pods`) | maxPods / лимиты IP VPC CNI |
| `node(s) had untolerated taint {k: v}` | TaintToleration | Toleration или другие узлы |
| `node(s) didn't match Pod's node affinity/selector` | NodeAffinity | Метки vs селектор |
| `node(s) didn't match pod anti-affinity rules` | InterPodAffinity | Реплики vs домены топологии |
| `node(s) didn't match pod topology spread constraints` | PodTopologySpread | Skew, отсутствующие метки, `minDomains` |
| `node(s) had volume node affinity conflict` | VolumeBinding | Зона PV vs зоны узла |
| `pod has unbound immediate PersistentVolumeClaims` | VolumeBinding | PVC/провижинер/StorageClass |
| `node(s) exceed max volume count` | NodeVolumeLimits | Лимиты attach |
| `node(s) didn't have free ports for the requested pod ports` | NodePorts | Конфликт `hostPort` |
| `node(s) were unschedulable` | NodeUnschedulable | Закорденные узлы |

**Пример:**

```
0/12 nodes are available: 3 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: },
4 Insufficient memory, 5 node(s) had volume node affinity conflict.
preemption: 0/12 nodes are available: 4 No preemption victims found for incoming pod,
8 Preemption is not helpful for scheduling.
```

Чтение: PV прикрепляет под к одной зоне (5 узлов в другом месте выпадают); из оставшихся 4
worker-узлов в этой зоне всем не хватает памяти; нечего выселять с более низким приоритетом.
Исправление: ёмкость в этой зоне, или меньший request памяти.

**Подводный камень:** счётчики — по **первому** упавшему фильтру на узел в порядке плагинов, не
по каждой причине. Узел, помеченный как `Insufficient memory`, может также проваливать affinity —
исправление только памяти может выявить следующую причину.

---

## Крайние случаи

- **`nodeName` задан вручную** — обходит планировщик, taints (кроме выселения `NoExecute`),
  соответствие ресурсов и affinity; admission kubelet'а тогда может отклонить с `OutOfcpu`,
  оставляя `Failed`-под.
- **Узел добавлен, пока под в `unschedulablePods`** — перемещён обратно событием NodeAdd; если
  taint узла (например, `not-ready`) всё ещё присутствует, он снова падает, пока taint не снимется.
- **Поды с изменённым размером** (in-place resize, GA 1.35) — планировщик учитывает больший из
  желаемого и фактически выделенного ресурса, пока resize в процессе.
- **Статические поды** — никогда не планируются; их requests всё равно учитываются в учёте узла
  через зеркальные поды.
- **Terminating-поды** всё ещё удерживают свои requests в кеше планировщика до удаления; массовые
  rollout'ы с `terminationGracePeriodSeconds: 600` временно требуют двойной ёмкости.
- **Стоимость удаления пода / scale-down ReplicaSet'а** — выбор контроллера, не планировщика —
  распределение деградирует при scale-in.
- **Метки узлов от kubelet ограничены** — с `NodeRestriction` kubelet `--node-labels` не может
  задавать большинство меток с префиксом `kubernetes.io`/`k8s.io` (например,
  `node-role.kubernetes.io/*`); администратор или провижинер должен применить их, так что affinity
  на таких метках падает на свежеприсоединившихся узлах, пока они не промаркированы.

---

## Вопросы для собеседования / повторения

1. Пройдите через точки расширения Scheduling Framework. Какие выполняются в цикле
   планирования vs цикле bind'а, и почему разделение именно там?
2. Что такое activeQ, backoffQ и unschedulablePods? Что перемещает под между ними?
3. Узел показывает использование CPU 15%, но поды не планируются с `Insufficient cpu`.
   Объясните и приведите команды для доказательства.
4. Вычислите баллы LeastAllocated и BalancedAllocation для двух данных узлов и пода. Когда бы
   вы переключились на MostAllocated?
5. Объясните `maxSkew`, глобальный минимум и `minDomains` на примере с 3 зонами. Почему
   `minDomains` важен для автомасштабирования?
6. Topology spread vs pod anti-affinity — компромиссы, и ловушка rolling update с обязательной
   anti-affinity.
7. Опишите алгоритм preemption, порядок выбора жертв, и почему preemption не мгновенна. Как PDB
   в этом участвуют?
8. Что даёт `preemptionPolicy: Never`, и когда вы бы это использовали?
9. Как по умолчанию работает `percentageOfNodesToScore` на кластере из 5000 узлов, и что это
   подразумевает об оптимальности размещения?
10. Два планировщика vs два профиля в одном планировщике — какая гонка существует в одном и не
    существует в другом?
11. Под в Pending без событий. Перечислите возможные причины.
12. Декодируйте: `0/9 nodes are available: 3 node(s) had volume node affinity conflict, 6 Insufficient
    memory. preemption: ... 6 No preemption victims found`. Что вы делаете?
