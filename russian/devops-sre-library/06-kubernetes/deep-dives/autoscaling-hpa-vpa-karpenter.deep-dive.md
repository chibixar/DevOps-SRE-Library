# Глубокое погружение: автомасштабирование — HPA, VPA, Cluster Autoscaler, Karpenter

> **Область охвата:** четыре контура управления автомасштабированием, их алгоритмы и то, как они
> конфликтуют друг с другом. Про *подбор размера requests как упражнение по экономии* см.
> `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`. Про
> *bin-packing и экономику ёмкости* см. `kubernetes-cost-and-capacity-optimization.deep-dive.md`.
> Почему под вообще непланируем — в `kubernetes-scheduler-internals.deep-dive.md`.

---

## Три измерения

```
                    ┌──────────────────────────────────────────┐
                    │              БОЛЬШЕ УЗЛОВ                │
                    │   Cluster Autoscaler / Karpenter         │
                    │   триггер: непланируемые поды            │
                    └───────────────▲──────────────────────────┘
                                    │  (HPA создаёт поды, которые CA не может разместить)
   ┌────────────────────────────────┼─────────────────────────────────┐
   │        БОЛЬШЕ ПОДОВ            │          БОЛЬШЕ ПОДЫ ПО РАЗМЕРУ  │
   │        HPA                     │          VPA                    │
   │  триггер: метрика vs target    │   триггер: наблюдаемое использование │
   │  меняет .spec.replicas         │   меняет .resources.requests    │
   └────────────────────────────────┴─────────────────────────────────┘
                 ▲                                    ▲
                 └────────── КОНФЛИКТ ────────────────┘
          оба реагируют на CPU → петля обратной связи → см. раздел "HPA+VPA"
```

| Автоскейлер | Масштабирует | Реагирует на | Время реакции (типичное) | Разрушительно? |
|---|---|---|---|---|
| **HPA** | число реплик | метрика vs target | 15–60с вверх, 5мин+ вниз | Нет (добавляет/убирает поды) |
| **VPA** | requests/limits на под | историческое использование | минуты–часы | **Да** — выселяет поды для изменения размера (кроме resize in place) |
| **Cluster Autoscaler** | размер node group | pending-поды / низкая утилизация | 30с решение + 1–4мин загрузка | Да при scale-down |
| **Karpenter** | отдельные узлы | *требования* pending-подов | 5–15с решение + 30–90с загрузка | Да (консолидация/drift) |

**Подводный камень:** эти четыре контура **не** координируются друг с другом. Каждый читает
одно и то же состояние кластера и действует независимо. Каждый production-инцидент
автомасштабирования в конечном счёте является багом взаимодействия между двумя из них, а не
багом внутри одного.

---

## HPA: цикл управления

Контроллер HPA работает внутри `kube-controller-manager`, опрашивая каждые
`--horizontal-pod-autoscaler-sync-period` (**дефолт 15с**).

```
каждые 15с:
  1. перечислить поды, совпадающие с селектором scaleTargetRef
  2. получить метрики для этих подов (metrics.k8s.io / custom.metrics.k8s.io / external.metrics.k8s.io)
  3. отбросить поды, которые: не Ready, всё ещё в окне инициализации,
     без метрик, или в данный момент завершаются
  4. вычислить desiredReplicas
  5. применить behavior (окно стабилизации + политики)
  6. если изменилось → записать .spec.replicas в subresource scale
```

### Формула масштабирования

```
desiredReplicas = ceil( currentReplicas × ( currentMetricValue / desiredMetricValue ) )
```

**Разобранная арифметика:**

| currentReplicas | currentMetric (средняя утилизация CPU) | target | отношение | сырое | ceil → desired |
|---|---|---|---|---|---|
| 4 | 85% | 50% | 1.70 | 6.8 | **7** |
| 7 | 46% | 50% | 0.92 | 6.44 | **7** (в пределах допуска) |
| 7 | 22% | 50% | 0.44 | 3.08 | **4** |

**Полоса допуска.** `--horizontal-pod-autoscaler-tolerance` по умолчанию **0.1**. Если
`|ratio − 1| ≤ 0.1`, HPA ничего не делает. Именно поэтому target в 50% реально держит нагрузку
между **45% и 55%** — не ровно на 50%. С версии 1.33+ это настраивается per-HPA через
`spec.behavior.scaleUp/scaleDown.tolerance` (alpha 1.33, **GA 1.37**, `HPAConfigurableTolerance`).

**Несколько метрик:** когда `spec.metrics` содержит больше одной записи, HPA вычисляет
`desiredReplicas` для **каждой независимо и берёт максимум**. Он никогда не усредняет их.

### Типы метрик

| `type` | API обслуживается | Пример | Усредняется? |
|---|---|---|---|
| `Resource` | `metrics.k8s.io` (metrics-server) | cpu, memory | Да — среднее на под |
| `ContainerResource` | `metrics.k8s.io` | cpu одного именованного контейнера (1.30 GA) | Да |
| `Pods` | `custom.metrics.k8s.io` | `http_requests_per_second` | Да — среднее на под |
| `Object` | `custom.metrics.k8s.io` | `requests_per_second` Ingress'а | Нет — сырое значение vs target |
| `External` | `external.metrics.k8s.io` | глубина очереди SQS, лаг потребителя Kafka | Нет — сырое или `AverageValue` |

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: checkout
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: checkout
  minReplicas: 4
  maxReplicas: 60
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: { type: Utilization, averageUtilization: 60 }
    - type: External
      external:
        metric:
          name: kafka_consumergroup_lag
          selector: { matchLabels: { consumergroup: checkout } }
        target: { type: AverageValue, averageValue: "500" }   # 500 msgs of lag per pod
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0        # react immediately
      policies:
        - type: Percent
          value: 100                        # at most double
          periodSeconds: 15
        - type: Pods
          value: 10                         # …or at most +10 pods
          periodSeconds: 15
      selectPolicy: Max                     # take the more permissive
    scaleDown:
      stabilizationWindowSeconds: 600       # 10 min of sustained low load before shrinking
      policies:
        - type: Percent
          value: 10
          periodSeconds: 60                 # shed at most 10% per minute
```

### Семантика `behavior` точно

- **`stabilizationWindowSeconds`** — контроллер хранит скользящую историю вычисленных
  `desiredReplicas`. Для **scale-down** берётся **максимум** за окно; для **scale-up** —
  **минимум**. Дефолт: `300` для scaleDown, `0` для scaleUp.
- **`policies`** — ограничения темпа. Каждая означает «не более X за `periodSeconds`».
- **`selectPolicy`** — `Max` (дефолт, самый разрешающий), `Min` или `Disabled`.
  `scaleDown.selectPolicy: Disabled` — правильный способ сделать HPA только-scale-up.

> **Ключевая мысль:** `Utilization` вычисляется против **requests, не limits, не ёмкости узла**.
> `averageUtilization: 60` на поде с `requests.cpu: 100m` означает «масштабировать, когда среднее
> использование превышает 60m». Если кто-то снижает request до 50m, не трогая HPA, эффективный
> триггер уменьшается вдвое, и флот удваивается. Таргеты HPA и requests ресурсов — это
> **связанная конфигурация**, которую нужно пересматривать вместе.

**Подводный камень:** `metrics-server` отдаёт среднее с разрешением ~15с и затуханием за 1
минуту. Собственный 15-секундный цикл HPA поверх этого означает, что **реальная сквозная
реакция на всплеск CPU составляет 30–90 секунд**, а не 15. Для масштабирования,
критичного к задержке, ведите HPA от внешней метрики темпа запросов или глубины очереди
(опережающий индикатор), а не от CPU (запаздывающий индикатор).

---

## VPA: Recommender / Updater / Admission Controller

VPA **не** встроен в Kubernetes — это отдельный деплоймент `autoscaling.k8s.io` из
`kubernetes/autoscaler`, состоящий из трёх компонентов.

| Компонент | Читает | Пишет | Роль |
|---|---|---|---|
| **Recommender** | историю metrics-server + собственные CRD-чекпоинты | `VPA.status.recommendation` | Вычисляет target/lowerBound/upperBound/uncappedTarget |
| **Updater** | `VPA.status` vs живые спецификации подов | **Выселения** подов | Решает, какие поды достаточно неверно размерены, чтобы их стоило перезапустить |
| **Admission Controller** | входящие запросы создания подов | изменённые `resources` | Внедряет рекомендованные requests в под на admission |

```
 выборки использования ──► Recommender ──► VPA.status.recommendation
                                           │
                       ┌──────────────────┴──────────────────┐
                       ▼                                     ▼
                    Updater                        Admission Controller
                  выселяет под ───────────────►  изменяет НОВЫЙ под
                  (уважает PDB)                   заменяющий его
```

**Модель recommender'а:** перцентили затухающей гистограммы, половинный период затухания 24ч.

- **Target CPU** — **90-й перцентиль** наблюдаемого использования.
- **Target памяти** — **90-й перцентиль пиков по интервалам** (интервал 24ч), плюс запас
  безопасности (`--recommendation-margin-fraction`, дефолт 0.15).
- **Память трактуется как жёсткий пол**, потому что превышение — это OOMKill, а не
  throttling. VPA также напрямую поднимает рекомендации по памяти в ответ на наблюдаемые
  события OOM.

### Режимы обновления

| `updateMode` | Изменение на admission | Выселение | Применение |
|---|---|---|---|
| `"Off"` | Нет | Нет | **Только рекомендации.** Безопасный, read-only выбор по умолчанию для анализа |
| `"Initial"` | Да (при создании) | Нет | Подобрать размер при создании пода; никогда не нарушать работающий под |
| `"Recreate"` | Да | Да, при любом неверном размере | Применить новые значения через выселение |
| `"InPlaceOrRecreate"` | Да | Только если in-place resize не удался | Менять размер работающих подов с меньшими нарушениями |
| `"InPlace"` | Да | Нет | Только in-place resize; **alpha** (VPA 1.7.0, feature gate `InPlace`) |
| `"Auto"` | Да | Да | **Deprecated**, сейчас то же, что `Recreate`; указывайте режим явно |

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: checkout
spec:
  targetRef: { apiVersion: apps/v1, kind: Deployment, name: checkout }
  updatePolicy:
    updateMode: "Recreate"
    minReplicas: 2            # updater refuses to evict if it would drop below this
  resourcePolicy:
    containerPolicies:
      - containerName: "*"
        minAllowed:  { cpu: 50m,  memory: 128Mi }
        maxAllowed:  { cpu: "4",  memory: 8Gi }
        controlledResources: ["cpu", "memory"]
        controlledValues: RequestsAndLimits   # or RequestsOnly
```

**`controlledValues: RequestsAndLimits`** сохраняет исходное *соотношение* limit:request при
масштабировании. `RequestsOnly` двигает только requests — что тихо превращает Guaranteed-под в
Burstable (см. `kubernetes-resource-management-qos.deep-dive.md`).

### In-place resize (то, что меняет расчёты VPA)

`InPlacePodVerticalScaling` (alpha 1.27, beta 1.33, **GA 1.35**, subresource `resize`) позволяет kubelet
обновлять лимиты cgroup работающего контейнера без его перезапуска, при условии
`resizePolicy: [{resourceName: cpu, restartPolicy: NotRequired}]`. CPU надёжно изменяется
размером in place; **уменьшения** памяти разрешены с GA, но best-effort (отклоняются, пока usage выше
нового limit). VPA использует это только в in-place режимах; `Recreate` по-прежнему означает **перезапуски подов**.

---

## Конфликт HPA + VPA

> **Ключевая мысль:** HPA по CPU и VPA по CPU для одной и той же нагрузки — это **петля
> положительной обратной связи, сходящаяся к бессмыслице**, и она явно не поддерживается.

Механизм, шаг за шагом:

1. Нагрузка растёт. Поды работают на 90% своего CPU-request'а.
2. **HPA** видит утилизацию 90% vs target 60% → добавляет реплики.
3. Больше реплик → утилизация на под падает до 55%.
4. **VPA** наблюдает, что p90-использование теперь составляет 55% от request → рекомендует
   *более низкий* request.
5. Более низкий request → *то же абсолютное использование* теперь *более высокий процент* от
   request.
6. **HPA** снова видит утилизацию 90% → добавляет ещё больше реплик.
7. Переход к 4. Флот растёт, пока каждый под уменьшается, бесконечно.

| Комбинация | Поддерживается? | Примечания |
|---|---|---|
| HPA по CPU/памяти + VPA по CPU/памяти | **Нет** | Петля выше |
| HPA по CPU + VPA только по **памяти** (`controlledResources: ["memory"]`) | **Да** | Стандартный, безопасный паттерн |
| HPA по **кастомной/внешней** метрике (QPS, лаг) + VPA по CPU и памяти | **Да** | Рекомендуемая комбинация |
| VPA `updateMode: "Off"` + HPA по чему угодно | Да | VPA чисто рекомендательный |

```yaml
# Безопасная комбинация: HPA ведёт реплики от лага очереди; VPA подбирает размер только памяти.
spec:
  resourcePolicy:
    containerPolicies:
      - containerName: "*"
        controlledResources: ["memory"]
```

**Подводный камень:** по умолчанию updater пропускает нагрузки с менее чем 2 репликами
(`--min-replicas`). Понизьте его (или задайте `updatePolicy.minReplicas: 1`), и single-replica сервис
с `updateMode: Recreate` без PDB получит жёсткое окно простоя каждый раз, когда рекомендация
дрейфует за порог выселения (`>10%` разница, или использование вне `[lowerBound, upperBound]`).

---

## Cluster Autoscaler: Scale-Up и гораздо более сложный Scale-Down

CA работает на **node group'ах** (ASG / MIG / VMSS). Он никогда не создаёт узел напрямую — он
меняет желаемый размер node group и ждёт облачного провайдера.

### Scale-up

```
каждые --scan-interval (дефолт 10с):
  1. найти поды со .status.phase=Pending и reason=Unschedulable
  2. для каждой кандидатной node group:
       построить ШАБЛОННЫЙ узел (из существующего узла, или из тегов ASG, если группа на 0)
       прогнать предикаты планировщика против шаблона
  3. если шаблон группы может разместить >=1 pending-под → это кандидат
  4. применить EXPANDER, чтобы выбрать среди кандидатов
  5. увеличить desiredCapacity; пометить группу "в backoff", если провижининг не удался
  6. ждать --max-node-provision-time (дефолт 15м) регистрации узла
```

| Expander | Выбирает группу, которая… | Хорошо для |
|---|---|---|
| `random` | …случайно | Неинтересно |
| `most-pods` | …планирует больше всего pending-подов | Batch-всплеск |
| `least-waste` | …оставляет меньше всего простаивающих CPU/памяти после размещения подов | **Дефолт; обычный выбор по стоимости** |
| `price` | …самая дешёвая (только GCE, GKE и Equinix Metal) | Стоимость, специфично для облака |
| `priority` | …имеет наивысший настроенный приоритет (ConfigMap) | Сначала Spot, fallback на on-demand |
| `grpc` | …выбирается внешним сервисом | Кастомная политика |

Можно сцепить несколько expander'ов: `--expander=priority,least-waste` (priority фильтрует,
least-waste разрешает ничьи).

### Scale-down — и всё, что его блокирует

```
узел является кандидатом на scale-down, если:
  sum(requests его подов) / allocatable  <  --scale-down-utilization-threshold   (дефолт 0.5)
  И он находится ниже этого порога --scale-down-unneeded-time                   (дефолт 10м)
  И каждый под на нём можно перепланировать в другом месте (симуляция)
тогда: cordon, drain, terminate — по умолчанию по одному узлу за раз
```

**Блокеры — запомните этот список, это и есть весь ответ на «почему мой кластер не
масштабируется вниз»:**

| Блокер | Детали | Обход |
|---|---|---|
| **Поды с локальным хранилищем** | Любой под с `emptyDir` или `hostPath` | `--skip-nodes-with-local-storage=false`, или аннотация пода `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` |
| **Поды без контроллера-владельца** | Голые поды (без owner'а ReplicaSet/Job/StatefulSet) | Та же аннотация |
| **Поды kube-system без PDB** | CoreDNS, metrics-server, облачные контроллеры | `--skip-nodes-with-system-pods=false`, или **добавить PDB** (правильное исправление) |
| **PodDisruptionBudget был бы нарушен** | `minAvailable` уже на пределе | Исправить PDB или добавить реплики |
| **Поды с ограничительной affinity/anti-affinity** | Симуляция не находит альтернативного узла | Ослабить до `preferred` |
| **У пода `safe-to-evict: "false"`** | Явная аннотация opt-out | Удалить её |
| **Узел помечен `scale-down-disabled: "true"`** | `cluster-autoscaler.kubernetes.io/scale-down-disabled` | Удалить её |
| **Node group уже на `minSize`** | | Понизить min |
| **У пода terminationGracePeriodSeconds > `--max-graceful-termination-sec`** (600) | Не блокер: CA ждёт не дольше этого и удаляет узел, обрывая завершение | Сократить grace period или поднять флаг |

> **Ключевая мысль:** самая распространённая единственная причина кластера, который
> масштабируется вверх, но никогда вниз, — это **Deployment рядом с kube-system DaemonSet'ом
> без PDB** — чаще всего CoreDNS или агент метрик, развёрнутый как Deployment, а не как
> DaemonSet. Поды DaemonSet корректно игнорируются CA; поды Deployment в `kube-system` — нет.

**Подводный камень:** симуляция scale-down CA использует **предикаты планировщика**, а не его
*оценку (scoring)*. Под, который технически *может* поместиться в другом месте, будет считаться
перепланируемым, даже если его перемещение нарушает `preferred` topology spread или помещает его
на узел, который сам вот-вот будет масштабирован вниз. Метание между двумя наполовину пустыми
узлами — известный результат; `--scale-down-delay-after-add` (10м) и `--max-scale-down-parallelism`
существуют, чтобы это демпфировать.

---

## Karpenter: совершенно другая модель

CA спрашивает: *«какая из моих предопределённых node group должна стать больше?»*
Karpenter спрашивает: *«какой самый дешёвый отдельный инстанс удовлетворяет этим конкретным
pending-подам?»*

```
pending-поды ──► Karpenter группирует их батчами (--batch-max-duration 10с, простой 1с)
                        │
                        ▼
            агрегировать требования: общий cpu/память, arch, ограничения зоны,
            допускаемые taint'ы, topology spread, hostPort, GPU …
                        │
                        ▼
            запросить вселенную типов инстансов EC2NodeClass/NodePool (часто 400+ типов)
            отфильтровать по требованиям → оценить по цене → выбрать
                        │
                        ▼
            создать инстанс НАПРЯМУЮ (CreateFleet) — без ASG, без MIG
            зарегистрировать NodeClaim; узел присоединяется за ~30-60с
```

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    metadata:
      labels: { workload-class: general }
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: default
      requirements:
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["spot", "on-demand"]
        - key: kubernetes.io/arch
          operator: In
          values: ["amd64", "arm64"]
        - key: karpenter.k8s.aws/instance-category
          operator: In
          values: ["c", "m", "r"]
        - key: karpenter.k8s.aws/instance-generation
          operator: Gt
          values: ["5"]
      taints: []
      expireAfter: 720h                  # force node replacement after 30 days (patching)
      terminationGracePeriod: 48h
  limits:
    cpu: "2000"
    memory: 4000Gi
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized   # v1 name (was WhenUnderutilized)
    consolidateAfter: 1m
    budgets:
      - nodes: "10%"                      # at most 10% of nodes disrupted concurrently
      - nodes: "0"                        # …and zero during business hours
        schedule: "0 8 * * mon-fri"       # UTC
        duration: 10h
```

### Три причины disruption у Karpenter

| Причина | Триггер | Управляется |
|---|---|---|
| **Expiration** | Узел старше `expireAfter` | `spec.template.spec.expireAfter` |
| **Drift** | Живой узел больше не совпадает со спецификацией NodePool/EC2NodeClass (новый AMI, изменённые userData, изменённые требования) | Автоматически; `budgets` throttle'ят это |
| **Consolidation** | Существует более дешёвое расположение | `consolidationPolicy`, `consolidateAfter` |

**Consolidation делает три вещи**, в порядке приоритета:

1. **Удаление пустого узла** — узел только с подами DaemonSet завершается.
2. **Многоузловая консолидация** — поды N узлов помещаются на меньшее число узлов → замена.
3. **Замена одного узла** — поды одного узла помещаются на *более дешёвый тип инстанса* →
   запустить более дешёвый, drain на него, завершить старый.

Пункт 3 — это возможность, которой CA структурно не может обладать: CA может менять только
*количества* внутри групп с фиксированной формой.

`consolidationPolicy` принимает `WhenEmpty`, `Balanced` (Karpenter 1.14+: консолидировать, только когда
экономия оправдывает disruption подов) или `WhenEmptyOrUnderutilized` (дефолт).

### CA vs Karpenter

| | **Cluster Autoscaler** | **Karpenter** |
|---|---|---|
| Единица масштабирования | Node group (ASG/MIG/VMSS) | Отдельный узел (`NodeClaim`) |
| Форма инстанса | Фиксирована на группу; вы предопределяете их | Выбирается при каждом решении из полного каталога |
| Node group'ы, нужные для 5 форм × 3 AZ | 15 ASG | **1 NodePool** |
| Задержка scale-up | API ASG + загрузка: типично **2–5 мин** | Прямой `CreateFleet` + загрузка: типично **40–90 с** |
| Качество bin-packing | Ограничено формами, которые вы определили | Почти оптимально; выбирает подходящую форму |
| Консолидация / переформирование | Нет (только изменения количества) | **Да** — основная функция |
| Обработка Spot | Через отдельные spot-ASG + политику смешанных инстансов | Нативный `capacity-type: spot`, автоматическая оптимизация по цене/ёмкости, обработка прерываний встроена |
| Переносимость | Все основные облака + много провайдеров | AWS зрелый; провайдер Azure примерно GA; остальные незрелые |
| Ментальная модель | «Подобрать размер группы» | «Подобрать размер узла» |
| Режим сбоя | Группа на максимуме, поды застревают в pending | Достигнуты `limits` NodePool, или ни один тип инстанса не удовлетворяет требованиям |

**Подводный камень:** консолидация Karpenter уважает PDB и
`karpenter.sh/do-not-disrupt: "true"`, но **не** `cluster-autoscaler.kubernetes.io/safe-to-evict:
"false"` — эта аннотация специфична для CA. Команды, мигрирующие с CA на Karpenter, часто
обнаруживают, что их аннотации «никогда меня не выселяй» тихо игнорируются.

---

## Разобранный пример 1: трассировка scale-up от начала до конца

**Сценарий.** Промо-кампания начинается в 10:00:00. Трафик на `checkout` растёт с 1200 rps до
6000 rps за ~20 секунд. Target HPA: CPU 60%, `requests.cpu: 500m`, сейчас 12 реплик на кластере
с **нулевой запасной ёмкостью** (все узлы на ~95% запрошенного).

### Хронология, измерено

| Настенное время | Δ | Событие | Куда уходит время |
|---|---|---|---|
| `10:00:00` | — | Скачок трафика. CPU пода растёт до 480m (96% от request) | — |
| `10:00:28` | +28с | Цикл сбора metrics-server завершается, и затухающее за 1 минуту среднее отражает большую часть скачка | **лаг конвейера метрик ~15–30с** |
| `10:00:35` | +7с | Срабатывает цикл синхронизации HPA. `ratio = 96/60 = 1.60` → `ceil(12 × 1.60) = 20`. Политика `scaleUp` `Percent 100 / 15с` разрешает до 24, так что 20 остаётся | **интервал опроса HPA ≤15с** |
| `10:00:35` | +0с | `.spec.replicas` Deployment'а 12 → 20. Контроллер ReplicaSet создаёт 8 подов | <1с |
| `10:00:36` | +1с | Планировщик: 2 пода помещаются в остаточную ёмкость → путь Running. **6 подов → `Unschedulable`** (`0/14 nodes are available: 14 Insufficient cpu`) | <1с |
| `10:00:41` | +5с | Закрывается окно батча Karpenter. Агрегирует 6 подов × 500m = 3 vCPU + 6 × 1Gi. Оценивает типы инстансов, выбирает `c6a.2xlarge` spot (8 vCPU / 16 GiB) — один узел покрывает все шесть | **окно батча 5–10с** |
| `10:00:43` | +2с | `CreateFleet` возвращает ID инстанса | облачный API ~1–2с |
| `10:01:19` | +36с | Инстанс EC2 достигает `running`; загрузка cloud-init / Bottlerocket | **загрузка VM 30–45с** |
| `10:01:48` | +29с | Стартует kubelet, TLS bootstrap, готов плагин CNI, узел `Ready`. Запланированы и стартуют DaemonSet'ы (CNI, kube-proxy, агент логов, CSI node) | **bootstrap узла 25–40с** |
| `10:01:52` | +4с | Планировщик привязывает 6 pending-подов к новому узлу | <1с |
| `10:02:21` | +29с | Загрузка образа (образ приложения 1.1 ГиБ, не кеширован на совершенно новом узле) | **загрузка образа 20–60с** |
| `10:02:26` | +5с | Стартует контейнер; прогрев JVM | — |
| `10:02:53` | +27с | Readiness-проба проходит (`initialDelaySeconds: 20` + прогрев JVM); поды добавлены в endpoint'ы Service | **readiness 20–40с** |

**Итого: 2 минуты 53 секунды от скачка трафика до обслуживающей ёмкости.**

### Куда реально ушла задержка

| Фаза | Длительность | % от итога | Можно ли это исправить? |
|---|---|---|---|
| Наблюдение метрики + решение HPA | 35с | 20% | **Да** — вести HPA от внешней метрики rps/лага вместо CPU; сокращает до ~10с |
| Решение о провижининге узла (батч Karpenter) | 6с | 3% | Незначительно (`--batch-max-duration`) |
| Загрузка VM + kubelet + CNI | 65с | 38% | **Частично** — минимальный образ ОС (Bottlerocket/Flatcar), предзапечённый AMI, меньше DaemonSet'ов |
| Загрузка образа | 29с | 17% | **Да** — предзагрузка через DaemonSet, меньший образ, или AMI с запечённым образом |
| Старт контейнера + readiness | 32с | 18% | **Да** — быстрее прогрев, CRaC/AppCDS для JVM, честный `initialDelaySeconds` |
| Планирование | ~2с | 1% | Нет |

> **Ключевая мысль:** только **3% задержки scale-up приходится на решение автоскейлера**. ~75%
> — это bootstrap узла + загрузка образа + готовность приложения. Команды настраивают
> `--scan-interval` и `stabilizationWindowSeconds` HPA, гоняясь за проблемой, которая почти
> полностью живёт в образе и AMI.

**Реальное смягчение для известного скачка трафика: over-provisioning с pause-подами.**

```yaml
# A low-priority placeholder Deployment that reserves warm capacity.
# Real pods preempt it instantly (preemption is sub-second); the autoscaler then
# replaces the evicted pause pods in the background.
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: overprovisioning }
value: -10                      # NEGATIVE — lower than any real workload
globalDefault: false
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: overprovisioning, namespace: kube-system }
spec:
  replicas: 4
  selector: { matchLabels: { app: overprovisioning } }
  template:
    metadata: { labels: { app: overprovisioning } }
    spec:
      priorityClassName: overprovisioning
      terminationGracePeriodSeconds: 0
      containers:
        - name: pause
          image: registry.k8s.io/pause:3.9
          resources:
            requests: { cpu: "2", memory: 4Gi }   # reserve a real slice
            limits:   { cpu: "2", memory: 4Gi }
```

Это превращает 76-секундное ожидание провижининга узла в **субсекундную preemption**, ценой
постоянной оплаты 8 vCPU / 16 ГиБ простаивающей ёмкости. Этот компромисс — всё решение —
квантифицируйте его в деньгах, а не в ощущениях.

**Подводный камень:** требуется `priorityClassName` с отрицательным значением. Приоритет `0`
означает, что pause-поды конкурируют на равных с нагрузками дефолтного приоритета и не будут
выселены.

---

## Разобранный пример 2: scale-down, который никогда не происходит

**Сценарий.** Ночной batch завершается в 02:00. Кластер падает с 48 узлов до нагрузки, которой
нужно ~14. В 09:00 следующим утром в кластере всё ещё **41 узел**. Счёт не изменился.

### Шаг 1 — CA вообще пытается?

```bash
$ kubectl -n kube-system logs deploy/cluster-autoscaler --tail=200 | grep -i 'scale.down'
I1129 02:14:31  scale_down.go: Node ip-10-20-41-9 - cpu requested utilization 0.182
I1129 02:14:31  scale_down.go: Node ip-10-20-41-9 is unneeded since 2026-11-29 02:04:28 duration 10m3s
I1129 02:14:31  scale_down.go: Scale-down: node ip-10-20-41-9 cannot be removed:
                pod kube-system/metrics-server-5d4b9c7f8-xz2qp is not replicated and has no PDB
I1129 02:14:31  scale_down.go: Node ip-10-20-52-77 - cpu requested utilization 0.097
I1129 02:14:31  scale_down.go: Scale-down: node ip-10-20-52-77 cannot be removed:
                pod observability/fluent-aggregator-0 has local storage and is not marked safe-to-evict
```

CA **оценивает** и **отклоняет**. Это хороший случай — причины напечатаны.

### Шаг 2 — авторитетный ответ по каждому узлу

```bash
# CA пишет status ConfigMap; также проверьте аннотацию узла, которую он поддерживает
$ kubectl -n kube-system get configmap cluster-autoscaler-status -o jsonpath='{.data.status}' | head -40
Cluster-autoscaler status at 2026-11-29 09:02:11:
Cluster-wide:
  Health:      Healthy (ready=41 unready=0 notStarted=0 registered=41)
  ScaleUp:     NoActivity
  ScaleDown:   CandidatesPresent (candidates=27)
NodeGroups:
  Name: eks-general-20260612-abc
    Health: Healthy (ready=41 ... minSize=3 maxSize=80)
    ScaleDown: CandidatesPresent (candidates=27)
```

27 кандидатов, 0 удалений. Классический заблокированный scale-down.

### Шаг 3 — классифицировать все блокеры разом

```bash
# Какие не-DaemonSet поды на недоутилизированных узлах не имеют контроллера или PDB?
$ for n in $(kubectl get nodes -o name | sed 's|node/||'); do
    kubectl get pods -A --field-selector spec.nodeName=$n --no-headers \
      -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,OWNER:.metadata.ownerReferences[0].kind'
  done | grep -v DaemonSet | awk '{print $3}' | sort | uniq -c | sort -rn
    612 ReplicaSet
     41 <none>          # ← голые поды, каждый блокирует свой узел
     18 StatefulSet
      6 Job
```

```bash
$ kubectl get pdb -A
NAMESPACE        NAME              MIN AVAILABLE   ALLOWED DISRUPTIONS   AGE
payments         payments-pdb      2               1                     220d
kube-system      coredns-pdb       1               0                     400d     # ← 0 разрешено
```

`coredns-pdb` показывает `ALLOWED DISRUPTIONS: 0`. У CoreDNS `replicas: 2`, `minAvailable: 1`, и
одна реплика **уже недоступна** (CrashLoopBackOff после изменения ConfigMap в 01:50). С нулём
разрешённых нарушений **CA отказывается дренировать любой узел, хостящий под CoreDNS**, а
anti-affinity CoreDNS распределяет его по всему флоту.

### Шаг 4 — три первопричины, ранжированные

| # | Причина | Заблокировано узлов | Исправление |
|---|---|---|---|
| 1 | `coredns-pdb` с 0 разрешённых нарушений (одна реплика в crashloop) | все узлы, хостящие CoreDNS | Исправить реплику в crashloop; поднять реплики CoreDNS до 3, чтобы `minAvailable: 1` оставлял запас |
| 2 | 41 голый под (`ownerReferences: <none>`), оставшийся после сессии отладки `kubectl run` и сломанной очистки Job'а | 19 | Удалить их; добавить `ttlSecondsAfterFinished` к Job'ам |
| 3 | `fluent-aggregator-0` использует `emptyDir` для своего буфера | 1 | Пометить `cluster-autoscaler.kubernetes.io/safe-to-evict: "true"` (буфер воспроизводим) или перенести на PVC |

### Шаг 5 — устранение и результат

```bash
# 2 — голые поды
kubectl get pods -A -o json \
  | jq -r '.items[] | select(.metadata.ownerReferences==null)
           | "\(.metadata.namespace) \(.metadata.name)"' \
  | while read ns p; do kubectl delete pod -n "$ns" "$p" --wait=false; done

# 3 — opt-in локального хранилища
kubectl -n observability patch statefulset fluent-aggregator --type=merge -p \
 '{"spec":{"template":{"metadata":{"annotations":{"cluster-autoscaler.kubernetes.io/safe-to-evict":"true"}}}}}'

# 1 — запас CoreDNS
kubectl -n kube-system scale deploy coredns --replicas=3
```

```bash
# 22 минуты спустя
$ kubectl get nodes --no-headers | wc -l
16
```

**41 → 16 узлов.** При `c6a.2xlarge` on-demand (~$0.306/ч), 25 возвращённых узлов ≈
**$5 580/месяц**.

> **Ключевая мысль:** заблокированный scale-down почти никогда не является багом автоскейлера.
> Это **PDB с нулём разрешённых нарушений, голые поды и `emptyDir`** — в этом порядке частоты.
> Три команды выше (grep логов CA, `kubectl get pdb -A` и фильтр `jq` для голых подов) решают
> подавляющее большинство случаев менее чем за пять минут.

**Подводный камень:** `ALLOWED DISRUPTIONS: 0` на PDB — это *также* то, что вы получаете от
совершенно здорового Deployment'а с `replicas: 1` и `minAvailable: 1`. Команды добавляют PDB
для «защиты» одиночек и тем самым навечно пришпиливают узел. PDB на single-replica нагрузке —
это тупик scale-down по конструкции — либо запускайте 2 реплики, либо принимайте disruption.
