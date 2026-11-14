# Глубокое погружение: оптимизация стоимости и ёмкости (bin-packing и экономика планирования)

> **Область охвата намеренно сужена.** Правильный подбор размера requests — измерение разрыва
> request-vs-usage, рабочий процесс рекомендателя VPA, коэффициенты overcommit — подробно покрыто
> в `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md` и **здесь не
> повторяется**. Этот файл предполагает, что requests уже приблизительно корректны, и задаёт
> следующий вопрос: *при данных requests, сколько реально используется из железа, за которое вы
> платите, и какие решения по планированию и форме узлов сдвигают это число?*
>
> Связанное: `autoscaling-hpa-vpa-karpenter.deep-dive.md` (циклы автомасштабирования),
> `kubernetes-resource-management-qos.deep-dive.md` (арифметика allocatable),
> `kubernetes-scheduler-internals.deep-dive.md` (механика размещения).

---

## Три числа и два коэффициента

Любой разговор о стоимости Kubernetes запутан, пока это не разделено.

```
┌─────────────────────────── за что вы ПЛАТИТЕ ────────────────────────────┐
│  ЁМКОСТЬ УЗЛА                                          16 vCPU / 64 GiB  │
│  ┌────────────────────────────────────────────────────────────────────┐ │
│  │ зарезервировано: kube-reserved + system-reserved + eviction-порог  │ │
│  │                                            ~1.1 vCPU / ~4.2 GiB    │ │
│  ├────────────────────────────────────────────────────────────────────┤ │
│  │ ALLOCATABLE                                14.9 vCPU / 59.8 GiB    │ │
│  │  ┌──────────────────────────────────────────────────────────────┐  │ │
│  │  │ Requests DaemonSet'ов                   1.4 vCPU / 3.2 GiB   │  │ │
│  │  ├──────────────────────────────────────────────────────────────┤  │ │
│  │  │ ЗАПРОШЕНО подами нагрузки              10.2 vCPU / 41 GiB    │  │ │
│  │  │   ┌────────────────────────────────────────────────────────┐ │  │ │
│  │  │   │ РЕАЛЬНО ИСПОЛЬЗУЕТСЯ                 4.1 vCPU / 29 GiB  │ │  │ │
│  │  │   └────────────────────────────────────────────────────────┘ │  │ │
│  │  ├──────────────────────────────────────────────────────────────┤  │ │
│  │  │ ███ ЗАСТРЯВШЕЕ: allocatable − запрошено  3.3 vCPU / 15.6 GiB  │  │ │
│  │  │     на практике непланируемо, 100% оплачено                  │  │ │
│  │  └──────────────────────────────────────────────────────────────┘  │ │
│  └────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

| Коэффициент | Формула | Что измеряет | Кто это чинит |
|---|---|---|---|
| **Эффективность bin-packing / аллокации** | `Σ requests / Σ allocatable` | Сколько железа **планировщик** смог раздать | Платформенная команда — формы узлов, ограничения планирования, autoscaler |
| **Эффективность утилизации** | `Σ реальное использование / Σ requests` | Насколько честны requests | Команды приложений — right-sizing (**другой файл**) |
| **Истинная эффективность** | произведение обоих = `использование / allocatable` | Что вы реально получаете за деньги | Оба |

```
Пример: bin-packing 68%  ×  утилизация 40%  =  истинная эффективность 27%
         Вы платите за 3.7× вычислений, которые потребляют ваши приложения.
```

> **Ключевая мысль:** У этих двух коэффициентов **разные владельцы и разные фиксы**, и их
> смешивание порождает провалившиеся программы оптимизации. Right-sizing парка с 40% до 80%
> утилизации, пока bin-packing остаётся на 68%, оставляет треть железа застрявшей неважно насколько
> идеальным становится каждый request. Bin-packing — это проблема **платформы**, и это та проблема,
> которую никто не измеряет.

**Подводный камень:** `kubectl top node` показывает столбец **утилизации** и ничего про requests.
Платформенная команда, глядя на `kubectl top`, заключит "узлы заняты только на 30%, нам нужно
сократить число узлов" — и затем обнаружит, что каждый новый под уходит в Pending, потому что
*запрошенная* доля была 93%. Всегда читайте `kubectl describe node | grep -A5 'Allocated resources'`
вместе с этим.

---

## Измерение bin-packing

```bash
# На узел: запрошено vs allocatable, отсортировано по потерям
kubectl get nodes -o json | jq -r '.items[].metadata.name' | while read n; do
  kubectl describe node "$n" | awk -v node="$n" '
    /Allocatable:/        {a=1}
    a && /^  cpu:/        {alloc_cpu=$2; a=0}
    /Allocated resources:/{r=1}
    r && /^  cpu /        {req=$2; gsub(/[()m%]/,"",req); r=0}
    END { printf "%-48s alloc=%-8s requested=%s\n", node, alloc_cpu, req }'
done
```

```promql
# Коэффициент bin-packing по CPU для всего кластера
sum(kube_pod_container_resource_requests{resource="cpu", node!=""})
  /
sum(kube_node_status_allocatable{resource="cpu"})

# Коэффициент bin-packing по памяти для всего кластера
sum(kube_pod_container_resource_requests{resource="memory", node!=""})
  /
sum(kube_node_status_allocatable{resource="memory"})

# Застрявший CPU на узел — реальные потери, в ядрах
sum by (node) (kube_node_status_allocatable{resource="cpu"})
  -
sum by (node) (kube_pod_container_resource_requests{resource="cpu"})

# ДОМИНИРУЮЩЕЕ измерение говорит, в какую сторону переформировать узлы.
# Если коэффициент CPU 0.90, а памяти 0.45 → вы CPU-bound → используйте лёгкие по памяти
# семейства инстансов (c-семейство). Обратное → r-семейство.
```

| Коэффициент bin-packing | Вердикт |
|---|---|
| **> 85%** | Отлично. Дальнейшие выгоды приходят от right-sizing, не от формы узла |
| **70–85%** | Здорово. Нормальный запас + фрагментация |
| **50–70%** | Значительное застревание. Исследуйте форму узлов и ограничения планирования |
| **< 50%** | Что-то структурное: переразмеренные узлы, ограничивающая affinity, или огромный под, который невозможно упаковать |

**Подводный камень:** Здоровый кластер **не должен** быть на 100% bin-packing. Вам нужен запас
для rolling-обновлений (`maxSurge` создаёт временные дополнительные поды), поглощения отказа узла,
и всплесков. Целиться в 100% гарантирует pending-поды при каждом деплое. **~80% — практический
потолок** для кластера с rolling-деплоями.

---

## Форма узла: мало больших vs много маленьких

| Измерение | **Мало больших узлов** (напр., 8 × `m6a.8xlarge`, 32 vCPU) | **Много маленьких узлов** (напр., 64 × `m6a.xlarge`, 4 vCPU) |
|---|---|---|
| **Эффективность bin-packing** | ★★★ Большие корзины поглощают поды нестандартного размера; меньше потерь на округление на узел | ★ Под на 3 vCPU на узле с 4 vCPU застревает на 1 vCPU, каждый раз |
| **Доля накладных расходов системы** | ★★★ `kube-reserved` сублинейный — GKE резервирует 2% выше 128 ГиБ против 25% первых 4 ГиБ | ★ Резервация может быть 20–25% маленького узла |
| **Налог DaemonSet'а** | ★★★ Одна копия каждого агента на узел, амортизированная по 32 vCPU | ★ Тот же набор агентов на 4 vCPU — часто 15–25% узла |
| **Радиус поражения** | ★ Потеря одного узла = 1/8 кластера | ★★★ Потеря одного узла = 1/64 |
| **Потолок подов на узел** | ★ Дефолт kubelet 110; EKS ограничивает по математике ENI/IP | ★★★ Редко связывает |
| **Исчерпание IP** | ★★★ Меньше ENI, меньше потребляемых вторичных IP | ★ Каждый узел сжигает кусок подсети; делегирование префиксов VPC-CNI становится обязательным |
| **Задержка планирования / разброс** | ★★ Меньше вариантов размещения для anti-affinity | ★★★ Лёгкий topology spread |
| **Гранулярность scale-down** | ★ Drain узла на 32 vCPU — большое, медленное, разрушительное событие | ★★★ Мелкогранулярно, дёшево |
| **Шумный сосед** | ★ 60 подов делят кеш L3 и NIC | ★★★ Естественная изоляция |
| **Эффективность стоимости на под** | ★★★ | ★ |

### Налог DaemonSet'а, количественно

Реалистичный набор агентов: CNI, kube-proxy, узловой плагин CSI, пересыльщик логов, агент метрик,
агент безопасности, node-problem-detector.

| Агент | Request CPU | Request памяти |
|---|---|---|
| `aws-node` / CNI | 25m | 64Mi |
| `kube-proxy` | 100m | 64Mi |
| `ebs-csi-node` | 30m | 120Mi |
| `fluent-bit` / vector | 100m | 256Mi |
| `node-exporter` | 50m | 64Mi |
| агент runtime security | 200m | 512Mi |
| `node-problem-detector` | 20m | 80Mi |
| **Итого на узел** | **525m** | **1160Mi** |

| Тип узла | vCPU | CPU DaemonSet'а как % allocatable |
|---|---|---|
| `m6a.large` (2 vCPU) | 1.93 alloc | **27.2%** |
| `m6a.xlarge` (4) | 3.92 | **13.4%** |
| `m6a.2xlarge` (8) | 7.91 | **6.6%** |
| `m6a.4xlarge` (16) | 15.89 | **3.3%** |
| `m6a.8xlarge` (32) | 31.85 | **1.6%** |

> **Ключевая мысль:** Переход с `m6a.large` на `m6a.4xlarge` возвращает **24% CPU каждого узла**
> только от накладных расходов DaemonSet'ов — ещё до какого-либо улучшения bin-packing. На парке
> в 200 vCPU это 48 vCPU чистой восстановленной ёмкости, бесплатно, за счёт изменения типа
> инстанса в одну строку.

### Потолки подов на узел

| Платформа | Лимит | Механизм |
|---|---|---|
| Дефолт kubelet | 110 | `--max-pods` |
| EKS, дефолт VPC-CNI | `(ENI × (IP/ENI − 1)) + 2` | `m6a.xlarge`: 4 ENI × 14 + 2 = **58** |
| EKS, делегирование префиксов | `(ENI × ((IP/ENI − 1) × 16)) + 2`, ограничено 110 | `m6a.xlarge` → **110** |
| GKE | 110 по умолчанию; per-node alias-диапазон `/24` | Определяется подсетью |

**Подводный камень:** Большие узлы без делегирования префиксов — ловушка. `m6a.8xlarge` (32 vCPU)
с дефолтным VPC-CNI получает **234 IP**, но kubelet ограничивает 110 подами — нормально. Но
`m6a.2xlarge` (8 vCPU) получает только **58** подов: если ваш средний под запрашивает 100m CPU, вы
можете разместить только 58 подов × 100m = 5.8 из 7.9 allocatable vCPU. **Вы ограничены по IP, не
по CPU**, и 27% узла недостижимо. Включите `ENABLE_PREFIX_DELEGATION=true` перед увеличением
размера.

### Практический ответ

Не "большой" или "маленький" — **гетерогенный, выбранный под нагрузку**:

| Форма нагрузки | Семейство узлов |
|---|---|
| Много маленьких stateless подов (100–500m) | Средние (8–16 vCPU), высокая плотность подов, делегирование префиксов включено |
| JVM / сервисы с большой нагрузкой на память | `r`-семейство; память — связывающее измерение |
| CPU-bound кодировщики / компиляторы | `c`-семейство |
| Несколько огромных подов (ML-воркеры на 16 vCPU) | Большие узлы, размером в **точное кратное** пода |
| Batch / прерываемое | Spot, смешанные семейства, большие |
| Синглтоны с лицензионными расходами | Наименьший подходящий узел |

Karpenter делает это почти бесплатным — один NodePool, широкое требование `instance-category`, и
он выбирает по решению. С Cluster Autoscaler та же политика означает 15+ вручную поддерживаемых
ASG.

---

## Spot-ёмкость конкретно в Kubernetes

Spot — это скидка 60–90% в обмен на уведомление об eviction за **2 минуты (AWS) / 30 секунд
(GCP)**. Специфичный для Kubernetes вопрос — как сделать это переживаемым.

### Форма node-pool'а

```yaml
# Karpenter: два NodePool'а. Spot предпочтителен, on-demand как основа.
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: spot }
spec:
  weight: 100                       # больший вес = Karpenter предпочитает этот pool
  template:
    spec:
      taints:
        - key: capacity-type
          value: spot
          effect: NoSchedule        # OPT-IN: сюда попадают только толерантные нагрузки
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["spot"] }
        - { key: karpenter.k8s.aws/instance-category, operator: In, values: ["c","m","r"] }
        - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
        # ШИРОТА — единственный главный драйвер стабильности spot.
        # 3 типа инстансов × 3 AZ = 9 пулов. 15 типов × 3 AZ = 45 пулов.
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    budgets:
      - nodes: "20%"
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: on-demand }
spec:
  weight: 10
  template:
    spec:
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["on-demand"] }
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
```

```yaml
# Сторона нагрузки: толерировать taint, ПРЕДПОЧИТАТЬ spot, но разрешить fallback на on-demand
spec:
  tolerations:
    - key: capacity-type
      operator: Equal
      value: spot
      effect: NoSchedule
  affinity:
    nodeAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          preference:
            matchExpressions:
              - { key: karpenter.sh/capacity-type, operator: In, values: ["spot"] }
```

> **Ключевая мысль:** Используйте **taint на spot-pool'е плюс toleration на безопасных нагрузках**,
> а не `nodeSelector`, прикалывающий нагрузки к spot. Taint делает spot **opt-in** (безопасный
> дефолт: ничто туда не попадает по умолчанию), в то время как `preferred` affinity держит
> on-demand доступным как автоматический overflow, когда spot-ёмкость недоступна. Жёсткий
> `nodeSelector` на spot превращает дефицит spot-ёмкости в production-аварию.

### Переживание прерывания

| Контроль | Что делает | Конфигурация |
|---|---|---|
| **PodDisruptionBudget** | Ограничивает конкурентные добровольные disruption'ы во время drain | `minAvailable: 60%` — см. ловушку ниже |
| **Topology spread по типу ёмкости** | Предотвращает все реплики на spot | `topologySpreadConstraints` на `karpenter.sh/capacity-type` |
| **Обработка прерывания** | Потребляет сигнал rebalance/termination EC2 и заранее cordon+drain | Karpenter: `--interruption-queue` (SQS). CA: AWS Node Termination Handler |
| **`terminationGracePeriodSeconds`** | Должен быть **значительно меньше 120с** | 30–60с |
| **preStop хук** | Дерегистрация от LB перед SIGTERM | `sleep 10` — классический, грубый, эффективный фикс |
| **Разброс по типу ёмкости для stateful** | Держать члены кворума вообще вне spot | Жёсткая `nodeAffinity` к on-demand |

```yaml
# Гарантировать, что хотя бы половина реплик на on-demand
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: karpenter.sh/capacity-type
    whenUnsatisfiable: ScheduleAnyway      # никогда не блокировать планирование из-за этого
    labelSelector:
      matchLabels: { app: checkout }
```

### Что реально безопасно на spot

| Нагрузка | Безопасна на spot? | Почему |
|---|---|---|
| Stateless HTTP-сервисы, ≥3 реплики, за LB | **Да** | Прерывание = один под перепланируется |
| CI-раннеры, build-агенты | **Да** | По конструкции повторяемы |
| Batch/ETL с чекпойнтингом | **Да** | Возобновляется с чекпойнта |
| Batch без чекпойнтинга, 6-часовой runtime | **Нет** | Одно прерывание тратит впустую весь прогон |
| Члены кворума stateful (etcd, Kafka, Zookeeper) | **Нет** | Коррелированное прерывание по типу инстанса = потеря кворума |
| БД с одним writer'ом | **Нет** | Стоимость failover'а превышает экономию |
| Что-либо, держащее RWO-том с медленным detach | **Рискованно** | 6-минутный force-detach > 2-минутного уведомления |

**Подводный камень — ловушка коррелированного прерывания.** Прерывания spot **не независимы**.
AWS возвращает ёмкость по типу инстанса *и* AZ, так что NodePool, ограниченный `m5.2xlarge` в
одной AZ, может потерять **все узлы одновременно**. Широта — смягчение: 15+ типов инстансов по 3
AZ делает одновременный полный возврат исчезающе маловероятным. PDB вас не спасёт — он
регулирует только *добровольные* drain'ы; возврат spot, обгоняющий drain, недобровольный.

---

## Рычаги на стороне планировщика

Каждое добавленное вами ограничение планирования **снижает эффективность bin-packing'а**. Вопрос
всегда в том, стоит ли купленная доступность застрявшей ёмкости.

### Ограничения topology spread

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule        # ЖЁСТКОЕ
    labelSelector: { matchLabels: { app: checkout } }
    minDomains: 3                            # 1.27+: требовать существования 3 зон
    nodeAffinityPolicy: Honor                # 1.26+: уважать nodeAffinity при подсчёте доменов
  - maxSkew: 2
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway        # МЯГКОЕ
    labelSelector: { matchLabels: { app: checkout } }
```

| Настройка | Доступность | Влияние на стоимость |
|---|---|---|
| `maxSkew: 1` + `DoNotSchedule` на зону | ★★★ Идеальный баланс зон | **Высокое** — поды уходят в Pending, а не в дисбаланс; форсирует провижининг узла в конкретной зоне, даже когда в другой есть место |
| `maxSkew: 1` + `ScheduleAnyway` | ★★ Best-effort | **Низкое** — только предпочтение при скоринге |
| `maxSkew: 3` + `DoNotSchedule` на hostname | ★★ Предотвращает скучивание | Умеренное |
| `podAntiAffinity` `requiredDuringScheduling` на hostname | ★★★ Один под на узел | **Очень высокое** — форсирует существование `replicas` узлов; replicas > узлов = перманентный Pending |
| `podAntiAffinity` `preferredDuringScheduling` | ★★ | Низкое |

> **Ключевая мысль:** `requiredDuringSchedulingIgnoredDuringExecution` pod anti-affinity на
> `kubernetes.io/hostname` — самая дорогая отдельная строка в Kubernetes. Она гарантирует один
> узел на реплику. Deployment с 40 репликами и этим требованием форсирует существование 40 узлов
> независимо от того, насколько малы поды. Используйте `topologySpreadConstraints` с `maxSkew`
> вместо этого — он выражает "разойтись" без "эксклюзивно владеть узлом".

Также заметьте: anti-affinity — это **O(подов × узлов)** на фазе Filter планировщика. На крупных
кластерах это измеримая регрессия задержки планирования, а не только стоимостная.

### Descheduler

Планировщик размещает под **один раз** и никогда не пересматривает это. Со временем размещение
дрейфует: узлы масштабируются вниз, поды рестартуют неравномерно, ограничения меняются.
Descheduler выселяет поды, чтобы планировщик мог их переразместить.

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
profiles:
  - name: rebalance
    pluginConfig:
      - name: RemoveDuplicates                   # >1 реплика RS на том же узле
      - name: LowNodeUtilization
        args:
          thresholds:        { cpu: 25, memory: 25, pods: 25 }   # "недоутилизированные" узлы
          targetThresholds:  { cpu: 70, memory: 70, pods: 70 }   # "переутилизированные" узлы
          # Поды выселяются с ПЕРЕутилизированных узлов в сторону НЕДОутилизированных
      - name: HighNodeUtilization                # СТОИМОСТНО-ориентированная стратегия:
        args:                                    # выселяет с НЕДОутилизированных узлов для
          thresholds: { cpu: 20, memory: 20 }    # консолидации, разрешая scale-down
      - name: RemovePodsViolatingTopologySpreadConstraint
      - name: RemovePodsViolatingInterPodAntiAffinity
      - name: RemovePodsHavingTooManyRestarts
        args: { podRestartThreshold: 100, includingInitContainers: true }
    plugins:
      balance:
        enabled: [RemoveDuplicates, HighNodeUtilization, RemovePodsViolatingTopologySpreadConstraint]
      deschedule:
        enabled: [RemovePodsViolatingInterPodAntiAffinity, RemovePodsHavingTooManyRestarts]
```

| Стратегия | Цель | Когда использовать |
|---|---|---|
| `LowNodeUtilization` | **Разброс** нагрузки равномерно | Проблемы производительности/шумного соседа |
| `HighNodeUtilization` | **Консолидация** на меньшее число узлов | **Стоимость** — сочетается со скорингом планировщика `MostAllocated` + scale-down CA |
| `RemoveDuplicates` | Разброс реплик с общих узлов | Доступность |
| `RemovePodsViolatingTopologySpreadConstraint` | Починка дрейфнувшего разброса | После событий зоны |

**Сочетайте это с правильным плагином скоринга планировщика:**

```yaml
# KubeSchedulerConfiguration: bin-pack вместо дефолтного разброса
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: NodeResourcesFit
        args:
          scoringStrategy:
            type: MostAllocated        # дефолт — LeastAllocated (разбрасывает!)
            resources:
              - { name: cpu,    weight: 1 }
              - { name: memory, weight: 1 }
```

> **Ключевая мысль:** Дефолтная стратегия скоринга `NodeResourcesFit` — это **`LeastAllocated`** —
> она активно **разбрасывает** поды по узлам, что является *противоположностью* bin-packing'у.
> Переключение на `MostAllocated` — одно изменение конфига, напрямую улучшающее коэффициент
> bin-packing и разрешающее scale-down. Это меняет изоляцию на под на плотность; сделайте это
> осознанным выбором, а не случайностью дефолтов.

**Подводный камень:** У descheduler'а **нет осведомлённости о том, что происходит дальше**. Он
выселяет под; планировщик может вернуть его на тот же узел, и descheduler выселяет его снова.
Защититесь через `maxNoOfPodsToEvictPerNode`, `evictionFailureEventNotification`, PDB на всём, и
сначала режим `--dry-run`. Пользователи Karpenter в целом **не должны** запускать стратегии
утилизации descheduler'а — консолидация Karpenter уже делает это, и они будут конфликтовать.

---

## Экономика консолидации Karpenter

Cluster Autoscaler может менять только **счётчики** в рамках групп фиксированной формы. Он
никогда не может сказать "эти поды поместились бы на более дешёвую машину". Karpenter может, и
именно туда уходит застрявшая ёмкость.

```
ДО (к чему сходятся фиксированные группы узлов)
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│ m5.2xlarge       │ │ m5.2xlarge       │ │ m5.2xlarge       │
│ 8 vCPU / 32 GiB  │ │ 8 vCPU / 32 GiB  │ │ 8 vCPU / 32 GiB  │
│ запрошено: 3.1   │ │ запрошено: 2.4   │ │ запрошено: 1.2   │
│ ███░░░░░ 39%     │ │ ██░░░░░░ 30%     │ │ █░░░░░░░ 15%     │
│ $0.384/ч         │ │ $0.384/ч         │ │ $0.384/ч         │
└──────────────────┘ └──────────────────┘ └──────────────────┘
  всего запрошено 6.7 vCPU   всего оплачено 24 vCPU   $1.152/ч

ПОСЛЕ консолидации (замена одного узла + консолидация нескольких узлов)
┌───────────────────────────┐
│ m6a.2xlarge               │   8 vCPU / 32 GiB
│ запрошено: 6.7 + 1×налог DS│  ~7.3 из 7.91 allocatable → помещается на один узел
│ ███████░ 92%              │
│ $0.3456/ч                 │
└───────────────────────────┘
  $1.152/ч → $0.3456/ч   =  сокращение на 70% на этом срезе
```

### Три действия консолидации

| Действие | Триггер | Эффект |
|---|---|---|
| **Удаление пустого узла** | У узла только поды DaemonSet'ов | Завершить. Чистый выигрыш |
| **Многоузловая консолидация** | Поды с N узлов помещаются на меньшее число | Запустить замену(ы), drain, завершить. Уменьшает **счётчик** |
| **Замена одного узла** | Поды одного узла помещаются на **более дешёвый тип** | Запустить более дешёвый, drain на него, завершить. Уменьшает **цену за единицу** — CA это вообще не может |

```yaml
spec:
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized   # именование v1
    consolidateAfter: 1m                            # как долго узел должен выглядеть консолидируемым
    budgets:
      - nodes: "15%"                                 # устойчивое состояние
      - nodes: "0"                                   # заморозить в рабочие часы
        schedule: "0 8 * * mon-fri"                  # UTC
        duration: 10h
      - nodes: "3"                                   # ограничить абсолютный churn ночью
        reasons: ["Underutilized"]
```

| `consolidationPolicy` | Поведение |
|---|---|
| `WhenEmpty` | Удаляет только узлы с нулём подов нагрузки. Консервативно; почти без churn'а |
| `Balanced` (1.14+) | Те же кандидаты, что и ниже, но действует, только когда экономия оправдывает прерывание подов |
| `WhenEmptyOrUnderutilized` | Полная консолидация, включая замену на более дешёвый тип. Максимум экономии, максимум churn'а |

**Стоимость churn'а реальна и должна быть учтена:**

- Каждая консолидация = рестарты подов = сбросы соединений, прогрев JVM, холодный старт кеша.
- Узлы замены вытягивают образы снова (если нет кеша AMI / зеркала реестра).
- `consolidateAfter: 1m` на всплесковой нагрузке производит непрерывную перетасовку.

**Практические правила:**

| Окружение | `consolidationPolicy` | `consolidateAfter` | `budgets` |
|---|---|---|---|
| Dev/staging | `WhenEmptyOrUnderutilized` | `30s` | `100%` |
| Production, stateless | `WhenEmptyOrUnderutilized` | `5m`–`15m` | `10%`, ноль в рабочие часы |
| Production, stateful | `WhenEmpty` | `5m` | `1` узел, плюс `karpenter.sh/do-not-disrupt` на подах |

```yaml
# Opt-out на уровне пода, для всего, что реально не должно двигаться
metadata:
  annotations:
    karpenter.sh/do-not-disrupt: "true"
```

**Подводный камень:** `karpenter.sh/do-not-disrupt` на **долгоживущем поде без конца** перманентно
прикалывает его узел. Karpenter никогда его не консолидирует, никогда не применит drift (так что
он никогда не получит новый пропатченный AMI), и `expireAfter` будет заблокирован. Используйте это
на Job'ах и миграциях, не на Deployment'ах — для Deployment'ов используйте PDB, который блокирует
*скорость*, а не *навсегда*.

---

## Chargeback namespace через ResourceQuota

Showback говорит командам, сколько они стоят. **ResourceQuota — единственный механизм, делающий
число обязательным.**

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: team-payments-budget, namespace: payments }
spec:
  hard:
    requests.cpu: "120"              # ← САМА бюджетная строка. Requests, не использование: это
    requests.memory: 480Gi           #   то, что драйвит провижининг узлов и, следовательно, счёт
    limits.cpu: "240"
    limits.memory: 960Gi
    requests.storage: 8Ti
    persistentvolumeclaims: "80"
    services.loadbalancers: "3"      # каждый из них — постоянный облачный расход
    services.nodeports: "0"
    count/jobs.batch: "40"
    pods: "600"
```

**Перевод квоты в деньги** (`eu-west-1`, `m6a.2xlarge` on-demand $0.3456/ч, 7.91 vCPU и 29.7 ГиБ
allocatable после резерваций и налога DaemonSet'ов):

```
120 vCPU квоты ÷ 7.91 allocatable vCPU/узел  =  15.2 → 16 узлов
Проверка памяти: 480 ГиБ ÷ 29.7 ГиБ/узел = 16.2 → 17 узлов   ← память — связывающее измерение
17 узлов × $0.3456/ч × 730 ч                    =  $4,289/месяц обязательный потолок

При реалистичном bin-packing 80%: эффективная экспозиция ≈ $5,361/месяц
```

| Механизм | Обязателен? | Атрибутирует общую стоимость? | Усилие |
|---|---|---|---|
| Showback Kubecost / OpenCost | Нет | Да (idle, система, сеть выделены отдельно) | Низкое |
| Теги распределения стоимости облака на узлах | Нет | Только на node pool | Низкое |
| **ResourceQuota** | **Да** | Нет — ограничивает requests, не реальные траты | Среднее |
| Выделенные node pool'ы на команду + taint'ы | Да | Да, точно | Высокое; разрушает bin-packing |

> **Ключевая мысль:** ResourceQuota ограничивает **requests**, а requests — то, что драйвит
> провижининг узлов. Это делает её *реальным* контролем стоимости, в отличие от дашбордов
> showback, полагающихся на добрую волю. Честное ограничение: она не атрибутирует общую стоимость
> (control plane, системные DaemonSet'ы, idle-запас, застрявшая ёмкость), так что суммы квот по
> всем namespace всегда будут суммироваться в **меньше**, чем реальный счёт. Распределяйте этот
> остаток явно, а не делая вид, что его нет.

**Подводный камень:** Выделение node pool'ов на команду даёт идеальную атрибуцию и **разрушает
bin-packing**. Восемь команд × собственный node pool = восемь отдельных пулов, каждый округляется
вверх до целого узла и каждый несёт собственный налог DaemonSet'а и собственный запас. Общий pool
с ResourceQuota стабильно стоит на 25–40% дешевле, чем per-team pool'ы, для тех же нагрузок.
Точность атрибуции не бесплатна.

---

## Простаивающие и зомби-ресурсы

Они накапливаются молча и никогда не появляются в дашборде утилизации, потому что они ничего не
*выполняют*.

### Непривязанные / неиспользуемые PVC

```bash
# PVC, привязанные к PV, но не примонтированные ни одним подом — полностью оплачены, нулевое использование
kubectl get pvc -A -o json | jq -r '
  .items[] | select(.status.phase=="Bound")
  | "\(.metadata.namespace)\t\(.metadata.name)\t\(.spec.resources.requests.storage)"' \
> /tmp/all-pvcs.txt

kubectl get pods -A -o json | jq -r '
  .items[].spec.volumes[]? | select(.persistentVolumeClaim)
  | .persistentVolumeClaim.claimName' | sort -u > /tmp/used-pvcs.txt

awk 'NR==FNR{u[$1];next} !($2 in u)' /tmp/used-pvcs.txt /tmp/all-pvcs.txt
# payments   data-postgres-3     500Gi     ← StatefulSet смасштабирован 4→1; PVC переживают scale-down
# payments   data-postgres-2     500Gi
# analytics  spark-scratch-old   2Ti
```

**Почему они существуют:** Scale-down StatefulSet'а **никогда** не удаляет PVC (см.
`statefulset-and-stateful-workload-patterns.deep-dive.md`). `gp3` по ~$0.088/ГиБ-месяц:
`3 ТиБ × $0.088 = $270/месяц` за хранилище, присоединённое ни к чему.

`StatefulSetAutoDeletePVC` (beta 1.27, GA 1.32) наконец предлагает декларативный фикс:

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenScaled:  Delete      # удалить PVC при scale-down
    whenDeleted: Delete      # удалить PVC при удалении StatefulSet'а
```

### Released PV

```bash
kubectl get pv --no-headers | awk '$5=="Released" {s+=$2+0; print} END {print "TOTAL:", s}'
# pvc-aa31…  500Gi  RWO  Retain  Released  payments/data-postgres-3
# TOTAL: 3072
```

`reclaimPolicy: Retain` оставляет PV **и лежащий в основе облачный диск** после исчезновения PVC.
Корректно для безопасности, дорого, если никто их не пожинает.

### Осиротевшие LoadBalancer'ы — самый дорогой отдельный класс

```bash
# Каждый Service типа LoadBalancer в кластере
kubectl get svc -A --field-selector spec.type=LoadBalancer \
  -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,IP:.status.loadBalancer.ingress[0].*'

# Облачные LB, на которые не претендует ни один Service — они ПО-НАСТОЯЩЕМУ осиротели (финализатор
# убран, namespace принудительно удалён, контроллер упал в середине удаления)
aws elbv2 describe-load-balancers \
  --query 'LoadBalancers[].{Name:LoadBalancerName,DNS:DNSName,Created:CreatedTime}' --output table
```

| Ресурс | Базовая месячная стоимость (eu-west-1, приблизительно) |
|---|---|
| Classic ELB | ~$18 + данные |
| NLB | ~$16 + NLCU |
| ALB | ~$16 + LCU |
| Правило переадресации GCP | ~$18 + данные |

**30 осиротевших ALB ≈ $480/месяц, буквально ничего не делая.** Структурный фикс — Gateway API
или `alb.ingress.kubernetes.io/group.name` — много маршрутов, один балансировщик нагрузки
(`ingress-gateway-api.deep-dive.md`).

### Другие повторяющиеся зомби

| Зомби | Обнаружение | Типичная стоимость |
|---|---|---|
| Завершённые Job'ы, хранящиеся вечно | `kubectl get jobs -A \| grep 1/1` со старым возрастом | Раздувание etcd; нет прямых $ |
| Накопление Evicted/Failed подов | `--field-selector status.phase=Failed` | Раздувание etcd, медленный `kubectl` |
| Неиспользуемые ConfigMap'ы/Secret'ы | Ни один под на них не ссылается | Незначительные $, реальная стоимость etcd |
| **Переразмеренные DaemonSet'ы** | Requests DaemonSet'а × число узлов | **Крупная** — см. ниже |
| Осиротевшие тома EBS (нет PV) | `aws ec2 describe-volumes --filters Name=status,Values=available` | $0.088/ГиБ-месяц |
| Простаивающие dev/staging-кластеры ночью | Узло-часы вне рабочих часов | 65% счёта dev-кластера |
| Неприсоединённые Elastic IP | `aws ec2 describe-addresses` без ассоциации | ~$3.60/месяц каждый |

**Мультипликатор DaemonSet'а, конкретно:** агент безопасности, запрашивающий `500m` CPU "на
всякий случай" на кластере из 120 узлов, резервирует **60 vCPU** перманентно — около 8 ×
`m6a.2xlarge`, ~$2,020/месяц — для агента, чьё p99-использование составляет 40m. Requests
DaemonSet'ов умножаются на число узлов и являются единственной целью с наибольшим рычагом для
right-sizing в любом кластере.

```promql
# Запрошенный CPU DaemonSet'ов, по всему парку, ранжировано
sort_desc(
  sum by (daemonset) (
    kube_pod_container_resource_requests{resource="cpu"}
    * on(namespace,pod) group_left(daemonset)
      label_replace(kube_pod_owner{owner_kind="DaemonSet"}, "daemonset", "$1", "owner_name", "(.*)")
  )
)
```

**Подводный камень:** Чистка зомби **невосстановима**, если вы ошибётесь. "Явно неиспользуемый"
PVC может быть единственной копией датасета, который читает квартальная задача. Всегда: сначала
снимок, затем *отсоединить/cordon*, а не удалять, подождать полный бизнес-цикл (месяц для
ежемесячных задач), затем удалить. Встройте инвентаризацию в повторяющийся отчёт — разовые
спринты очистки отрастают в течение квартала.

---

## Разобранный пример: аудит эффективности кластера

**Кластер.** `prod-eu-west-1`, EKS 1.31, 64 узла, все `m5.2xlarge` on-demand, одна ASG,
Cluster Autoscaler с `--expander=random`. Месячные вычисления: **$17,940**.
Финансы спрашивают, почему расходы выросли на 22%, пока трафик был плоским.

### Шаг 1 — Установить три числа

```bash
$ kubectl get nodes --no-headers | wc -l
64

$ kubectl get nodes -o json | jq -r '
  [.items[] | {
     cpu_alloc: (.status.allocatable.cpu | rtrimstr("m") | tonumber / (if test("m") then 1 else 0.001 end)),
     mem_alloc: (.status.allocatable.memory | rtrimstr("Ki") | tonumber / 1048576)
  }] | {nodes: length,
        cpu_alloc_total: (map(.cpu_alloc) | add),
        mem_alloc_gib:   (map(.mem_alloc) | add | floor)}'
{ "nodes": 64, "cpu_alloc_total": 505.6, "mem_alloc_gib": 1869 }
```

```promql
# Запрошено
sum(kube_pod_container_resource_requests{resource="cpu",   node!=""})  →  293.4
sum(kube_pod_container_resource_requests{resource="memory",node!=""})  →  1,081 GiB

# Реально использовано (среднее за 14д)
avg_over_time(sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))[14d:])  →  132.1
avg_over_time(sum(container_memory_working_set_bytes{container!=""})[14d:])           →  812 GiB
```

| Метрика | CPU | Память |
|---|---|---|
| Ёмкость узла (64 × 8 / 64 × 32) | 512 | 2,048 ГиБ |
| **Allocatable** | **505.6** | **1,869 ГиБ** |
| **Запрошено** | **293.4** | **1,081 ГиБ** |
| **Использовано (среднее за 14д)** | **132.1** | **812 ГиБ** |
| **Коэффициент bin-packing** | **58.0%** | **57.8%** |
| Коэффициент утилизации (requests→использование) | 45.0% | 75.1% |
| **Истинная эффективность** | **26.1%** | **43.4%** |

**Застряло: 212.2 vCPU и 788 ГиБ — выделено ничему, 100% оплачено.**

```
212.2 застрявших vCPU ÷ 7.9 allocatable vCPU на m5.2xlarge = 26.8 узлов чистых потерь
26.8 × $0.384/ч × 730ч = $7,513/месяц оплаты за ёмкость, которую планировщик никогда не раздал.
```

### Шаг 2 — Почему bin-packing только 58%?

```bash
# Распределение запрошенного CPU на узел — это равномерное застревание или несколько плохих узлов?
$ kubectl get nodes -o name | sed 's|node/||' | while read n; do
    kubectl describe node "$n" | awk -v n="$n" '/Allocated resources/{f=1} f&&/^  cpu /{print n, $2; exit}'
  done | awk '{gsub(/[()%]/,"",$3); print $3}' | sort -n | uniq -c
   4 11
   9 23
  18 38
  21 52
   9 71
   3 88
```

Широкий разброс от 11% до 88% — **фрагментация, не несколько выбросов**. Три вносящие вклад
причины:

```bash
# (a) Планировщик активно РАЗБРАСЫВАЕТ — дефолтная стратегия скоринга
$ kubectl -n kube-system get cm kube-scheduler-config -o yaml 2>/dev/null | grep -i scoringStrategy
# (ничего — управляемая control plane EKS, в силе дефолт LeastAllocated)

# (b) Required pod anti-affinity, форсирующая один-под-на-узел
$ kubectl get deploy -A -o json | jq -r '
  .items[] | select(.spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution)
  | "\(.metadata.namespace)/\(.metadata.name) replicas=\(.spec.replicas)"'
shop/api                 replicas=18
payments/ledger          replicas=12
search/indexer           replicas=9
#  → 39 реплик, которые не могут делить узел с себе подобными: минимум 18 узлов должны оставаться ради них

# (c) Налог DaemonSet'а на узлах по 8 vCPU
$ kubectl get ds -A -o json | jq -r '
  [.items[].spec.template.spec.containers[].resources.requests.cpu // "0"]
  | map(if test("m") then (rtrimstr("m")|tonumber) else (tonumber*1000) end) | add'
610
#  → 610m на узел × 64 узла = 39 vCPU (7.7% allocatable) ещё до какой-либо нагрузки
```

| Причина | Застрявший vCPU | Доля из 212 |
|---|---|---|
| (b) `required` anti-affinity на 39 репликах — удерживает узлы открытыми при низком заполнении | ~123 | 58% |
| (a) Скоринг разброса `LeastAllocated` на остальных подах | ~50 | 24% |
| (c) Налог DaemonSet'а, усиленный маленькими узлами | ~39 | 18% |

### Шаг 3 — Моделирование изменения типа инстанса

Заменить 64 × `m5.2xlarge` на `m6a.4xlarge` (16 vCPU / 64 ГиБ, $0.6912/ч — лучшая цена за vCPU
*и* AMD/более новое поколение).

| | `m5.2xlarge` ×64 | `m6a.4xlarge` ×? |
|---|---|---|
| vCPU на узел | 8 | 16 |
| Allocatable vCPU (после резерва EKS) | 7.90 | 15.89 |
| Налог DaemonSet'а на узел | 610m (7.7%) | 610m (**3.8%**) |
| **Чистый vCPU нагрузки на узел** | **7.29** | **15.28** |
| Узлов нужно для 293.4 запрошенных vCPU при 80% упаковки | `293.4/(7.29×0.80)` = **50.3 → 51** | `293.4/(15.28×0.80)` = **24.0 → 24** |
| On-demand $/ч на узел | 0.3840 | 0.6912 |
| **Месячно** | 51 × 0.384 × 730 = **$14,296** | 24 × 0.6912 × 730 = **$12,110** |

Уже одно это даёт **$5,830/месяц** против текущих $17,940 — но это предполагает упаковку 80%,
что текущие правила anti-affinity делают невозможным.

### Шаг 4 — Сначала исправить ограничения планирования

```yaml
# ДО — форсирует ровно один под на узел
affinity:
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector: { matchLabels: { app: api } }
        topologyKey: kubernetes.io/hostname
```

```yaml
# ПОСЛЕ — выражает "разойтись" без "владеть узлом"
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule        # баланс зон ДЕЙСТВИТЕЛЬНО стоит этой цены
    labelSelector: { matchLabels: { app: api } }
  - maxSkew: 2
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway       # разброс по хостам — ПРЕДПОЧТЕНИЕ, не требование
    labelSelector: { matchLabels: { app: api } }
```

Свойство доступности, которое реально имело значение — пережить потерю AZ — сохранено
ограничением зоны. То, за что платили — пережить потерю одного *узла* с 18 репликами, где
вероятность потери значимой доли уже пренебрежима — понижено до предпочтения.

### Шаг 5 — Миграция на Karpenter с консолидацией

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: general }
spec:
  template:
    spec:
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
      requirements:
        - { key: karpenter.sh/capacity-type, operator: In, values: ["on-demand"] }
        - { key: karpenter.k8s.aws/instance-category, operator: In, values: ["c","m","r"] }
        - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
        - { key: karpenter.k8s.aws/instance-cpu, operator: In, values: ["8","16","32"] }
      expireAfter: 720h
  limits: { cpu: "600" }
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 10m
    budgets:
      - nodes: "10%"
      - nodes: "0"
        schedule: "0 9 * * mon-fri"
        duration: 9h
```

Плюс делегирование префиксов, чтобы более крупные узлы не были ограничены по IP:

```bash
kubectl -n kube-system set env ds/aws-node ENABLE_PREFIX_DELEGATION=true WARM_PREFIX_TARGET=1
```

### Шаг 6 — Измеренный результат, четыре недели спустя

```promql
sum(kube_pod_container_resource_requests{resource="cpu",node!=""})
  / sum(kube_node_status_allocatable{resource="cpu"})
# 0.825
```

```bash
$ kubectl get nodes -L node.kubernetes.io/instance-type --no-headers | awk '{print $6}' | sort | uniq -c
      4 c6a.4xlarge
     16 m6a.4xlarge
      5 r6a.2xlarge
# 25 узлов, гетерогенно — Karpenter выбрал r-семейство для namespace с большой нагрузкой на память
```

| | До | После | Δ |
|---|---|---|---|
| Узлов | 64 | 25 | −61% |
| Типов инстансов | 1 | 3 | — |
| Общий allocatable vCPU | 505.6 | 357.4 | −29% |
| Запрошенный vCPU | 293.4 | 294.8 | +0.5% (та же нагрузка) |
| **Коэффициент bin-packing** | **58.0%** | **82.5%** | **+24.5 п.п.** |
| Налог DaemonSet'а | 39 vCPU (7.7%) | 15.3 vCPU (4.3%) | −61% |
| **Месячные вычисления** | **$17,940** | **$11,516** | **−$6,424 (−35.8%)** |

### Шаг 7 — Атрибуция экономии

| Рычаг | Месячная экономия | Доля | Усилие |
|---|---|---|---|
| Удаление `required` host anti-affinity (→ topology spread) | $3,020 | 47% | Низкое — изменение YAML в 3 Deployment'ах |
| Более крупные / гетерогенные типы инстансов (налог DaemonSet'а + упаковка) | $1,930 | 30% | Среднее — миграция на Karpenter |
| Консолидация Karpenter (непрерывное переформирование) | $1,474 | 23% | Включено выше |
| **Итого (вычисления)** | **$6,424** | 100% | |
| Также: удаление 9 осиротевших ALB + 2.5 ТиБ released PV (не вычисления, сверх этого) | $378 | — | Низкое — один вечер |

### Шаг 8 — Что намеренно *не* было сделано

Эффективность утилизации осталась ~45% по CPU: requests всё ещё примерно вдвое больше реального
использования. Это **отдельная программа** — рекомендатель VPA, пересмотр requests по командам,
весь метод в `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`.

```
Текущее состояние после этого аудита:  bin-packing 82% × утилизация 45% = 37% истинная эффективность
Если right-sizing затем достигнет 75%: 82% × 75% = 62% истинная эффективность
  → запрошенный CPU упал бы с 295 до ~177, Karpenter консолидирует 25 → ~15 узлов
  → ещё ~$4,600/месяц, сверх уже накопленных $6,424
```

> **Ключевая мысль:** Bin-packing и right-sizing **складываются мультипликативно**, и порядок
> имеет значение. Делать bin-packing сначала было правильно здесь: это не требовало координации с
> командами приложений, не несло риска недопровижининга сервиса, и принесло 36% за четыре недели.
> Right-sizing медленнее, требует переговоров по командам, и рискует throttling'ом и OOMKill'ами,
> если сделан плохо. **Сначала рычаги, принадлежащие платформе, затем — принадлежащие
> приложениям.**

**Подводный камень:** Самая крупная отдельная статья — $3,020/месяц — пришла от удаления четырёх
строк YAML, которые никто не мог обосновать. `Required` pod anti-affinity была скопирована из
поста в блоге в шаблон три года назад и унаследована каждым новым сервисом. Перед любым анализом
типов инстансов или миграцией autoscaler'а, **проаудируйте ограничения планирования и спросите,
кто запросил каждое из них.** Дорогие ограничения почти никогда не те, которые кто-то осознанно
выбрал.
