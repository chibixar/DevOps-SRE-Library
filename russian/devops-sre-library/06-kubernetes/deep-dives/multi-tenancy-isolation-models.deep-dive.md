# Глубокое погружение: модели изоляции multi-tenancy

> **Область охвата:** спектр изоляции от общих namespace до выделенных кластеров, границы
> control plane, сети, вычислений, ядра, идентичности и data plane, которые даёт или не даёт
> каждая модель, измерения noisy-neighbour за пределами CPU, и как multi-tenancy ломается.
> Обзор Tier 1: `../kubernetes.md`. Связанные материалы: `pod-security-standards.deep-dive.md`
> (hardening нагрузок), `kubernetes-security-hardening-cis.deep-dive.md` (пути эскалации RBAC),
> `kubernetes-resource-management-qos.deep-dive.md` (quota, QoS, выселение),
> `admission-control-webhooks.deep-dive.md` (движки политик),
> `../../11-security/deep-dives/kubernetes-rbac-deep-mechanics.deep-dive.md`,
> `../../05-containers-docker/deep-dives/container-escape-vulnerabilities.deep-dive.md`.

## Оглавление

- [Спектр, а не бинарный выбор](#спектр-а-не-бинарный-выбор)
- [Модели доверия и выбор точки на спектре](#модели-доверия-и-выбор-точки-на-спектре)
- [Слои изоляции](#слои-изоляции)
- [Мягкая multi-tenancy на основе namespace](#мягкая-multi-tenancy-на-основе-namespace)
- [RBAC и утечки на уровне кластера](#rbac-и-утечки-на-уровне-кластера)
- [Сетевая изоляция](#сетевая-изоляция)
- [Изоляция ресурсов и noisy neighbours](#изоляция-ресурсов-и-noisy-neighbours)
- [Изоляция узлов через выделенные пулы](#изоляция-узлов-через-выделенные-пулы)
- [Риск общего ядра и песочницы рантайма](#риск-общего-ядра-и-песочницы-рантайма)
- [Облачная идентичность и метаданные](#облачная-идентичность-и-метаданные)
- [Виртуальные кластеры](#виртуальные-кластеры)
- [Жёсткая multi-tenancy через отдельные кластеры](#жёсткая-multi-tenancy-через-отдельные-кластеры)
- [Фреймворки tenancy и обеспечение политик](#фреймворки-tenancy-и-обеспечение-политик)
- [Разобранный пример: noisy neighbour, прослеженный до отсутствующей ResourceQuota](#разобранный-пример-noisy-neighbour-прослеженный-до-отсутствующей-resourcequota)
- [Разобранный пример: тенант обходит выделенный пул узлов](#разобранный-пример-тенант-обходит-выделенный-пул-узлов)
- [Режимы сбоев и как их отлаживать](#режимы-сбоев-и-как-их-отлаживать)
- [Чеклист онбординга тенанта](#чеклист-онбординга-тенанта)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Спектр, а не бинарный выбор

«Multi-tenant Kubernetes» охватывает спектр; каждая точка обменивает операционную простоту и
стоимость на изоляцию. Нет правильной модели, есть только правильная модель **для данного уровня
доверия между тенантами**.

```
 weaker isolation, cheaper                                         stronger isolation, costlier
 ─────────────────────────────────────────────────────────────────────────────────────────────>
 shared ns  │ namespace per    │ + dedicated     │ + sandboxed   │ virtual       │ cluster per
 (labels)   │ tenant (RBAC,    │ node pools      │ runtime       │ cluster       │ tenant
            │ quota, NetPol)   │ (taints)        │ (gVisor/Kata) │ (vcluster)    │ (own account)
```

| Модель | Общее | Механизм изоляции | Радиус поражения при побеге из контейнера |
|---|---|---|---|
| **На основе namespace (мягкая)** | Control plane, ядро, узлы | RBAC + ResourceQuota + NetworkPolicy + PSA | Общий узел, соразмещённые тенанты, возможно учётные данные кластера на узле |
| **Namespace + выделенные пулы узлов** | Control plane, объекты на уровне кластера | Taint'ы/toleration'ы + принудительное размещение | Узлы этого тенанта; control plane всё ещё общий |
| **Песочница рантайма** | Control plane, узлы (ядро хоста защищено) | Ядро userspace gVisor / micro-VM Kata на под | Сначала требуется побег из песочницы |
| **Виртуальные кластеры (vcluster)** | Узлы хоста, ядро, планирование хоста | API server и хранилище данных на тенанта как поды | То же, что мягкая tenancy в рантайме; API изолирован |
| **Отдельные кластеры** | Только инфраструктура облачного аккаунта/региона | Отдельные control plane, часто отдельные аккаунты | Ограничено этим кластером |

> **Ключевая мысль:** виртуальные кластеры изолируют *API*, выделенные узлы изолируют *рантайм*,
> песочницы изолируют *ядро*. Комбинируйте их; ни один отдельный механизм не покрывает все три.

**Подводный камень:** «один namespace на команду» — это **мягкая** модель tenancy даже при
идеальном RBAC — ядро и узлы остаются общими, пока что-то явно их не разделит.

---

## Модели доверия и выбор точки на спектре

| Отношение тенантов | Пример | Угроза | Минимальная модель |
|---|---|---|---|
| Одна команда, несколько приложений | Один продукт, несколько сервисов | Ошибки, конкуренция за ресурсы | Namespace + quota |
| Внутренние команды, одна компания | Платформа, обслуживающая 30 продуктовых команд | Ошибки, случайный доступ, noisy neighbours | Namespace + quota + NetPol + базовый/ограниченный PSA + движок политик |
| Регулируемые vs нерегулируемые данные | Нагрузки с данными держателей карт PCI рядом с маркетингом | Область соответствия, латеральное перемещение | Минимум выделенные пулы узлов; обычно отдельный кластер/аккаунт (подтвердите область с Compliance) |
| Внешние клиенты, запускающие ваш код | SaaS-воркеры на клиента | Враждебная изоляция данных | Отдельные кластеры, или песочница рантайма + выделенные узлы |
| Внешние клиенты, запускающие **свой** код | CI-as-a-service, ноутбуки | Враждебный код, эксплойты ядра | Песочница рантайма (micro-VM) + выделенные узлы, или VM/кластер на тенанта |

- **Границы соответствия** — приемлем ли общий кластер для регулируемой нагрузки — это решение
  Legal/Compliance, а не инженерный дефолт; разделение по кластеру и аккаунту — общепринятый
  консервативный дизайн.
- **Реальность стоимости** — более сильные модели умножают фиксированные затраты (control plane,
  базовый набор аддонов, поверхность on-call).

**Подводный камень:** модель tenancy задаётся **наименее доверенным** тенантом. Одна команда,
запускающая недоверенные плагины в общем кластере, понижает изоляцию каждого тенанта до модели
угроз этой команды.

---

## Слои изоляции

| Слой | Общий по умолчанию | Контроль | Риск обхода |
|---|---|---|---|
| Доступ к API | Да | RBAC на namespace | Глаголы эскалации, wildcard-роли, `create pods` → кража токена SA |
| Объекты на уровне кластера | Да | Запретить тенантам; платформа владеет CRD, StorageClass, IngressClass | Установка CRD/webhook'ов тенантами |
| Admission | Да | Метки PSA, VAP/Kyverno/Gatekeeper | Тенант правит метки собственного namespace |
| Сеть | Плоская (любой под достаёт любой под) | NetworkPolicy default-deny + allow | Поды `hostNetwork` игнорируют NetPol |
| DNS | Да — все Service резолвятся | Нет на уровень выше | Service discovery между тенантами |
| Вычисления (CPU/память) | Да | ResourceQuota, LimitRange, QoS | Отсутствующая quota в одном namespace |
| PID, эфемерное хранилище, inode'ы | Да | `podPidsLimit`, requests/limits `ephemeral-storage` | Fork-бомбы, наводнения логов |
| Узлы | Да | Taint'ы + принудительные toleration'ы/affinity | Тенант сам добавляет toleration'ы |
| Ядро | Да | gVisor/Kata, user namespace, seccomp | CVE ядра |
| Облачная идентичность | Роль узла общая | IRSA / EKS Pod Identity / GKE Workload Identity; блокировка IMDS | Не задан лимит хопов IMDSv2 |
| Ingress/LB | Общий контроллер | Политика владения hostname | Коллизия host/path, `externalIPs` |
| Наблюдаемость | Общие Prometheus/Loki | Обеспечение метки тенанта, фронтенды запросов на тенанта | Логи утекают секреты между тенантами |
| Ёмкость control plane | Общие API server/etcd | APF FlowSchema, квоты количества объектов | Шторм LIST одного тенанта |

**Подводный камень:** большинство инцидентов tenancy происходят из слоя, который никто не
перечислил — DNS, логи, hostname LB — а не из RBAC.

---

## Мягкая multi-tenancy на основе namespace

Минимально жизнеспособный тенант: namespace + RBAC + ResourceQuota + LimitRange + default-deny
NetworkPolicy + метки PSA.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: tenant-a
  labels:
    tenant: tenant-a
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.31
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: tenant-a-quota
  namespace: tenant-a
spec:
  hard:
    requests.cpu: "40"
    requests.memory: 80Gi
    limits.cpu: "80"
    limits.memory: 160Gi
    pods: "100"
    requests.ephemeral-storage: 200Gi
    persistentvolumeclaims: "20"
    requests.storage: 2Ti
    services.loadbalancers: "2"
    services.nodeports: "0"
    count/secrets: "200"
    count/configmaps: "200"
---
apiVersion: v1
kind: LimitRange
metadata:
  name: tenant-a-defaults
  namespace: tenant-a
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 250m, memory: 256Mi, ephemeral-storage: 1Gi }
      default:        { cpu: 500m, memory: 512Mi, ephemeral-storage: 2Gi }
      max:            { cpu: "4",  memory: 8Gi }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: tenant-a-admins
  namespace: tenant-a
subjects:
  - kind: Group
    name: tenant-a-admins          # from the OIDC groups claim
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: admin                       # built-in aggregated role, namespace-scoped via RoleBinding
  apiGroup: rbac.authorization.k8s.io
```

| Объект | Ограничивает | **Не** ограничивает |
|---|---|---|
| ResourceQuota | Сумму requests/limits, число объектов на namespace | Реальную конкуренцию в рантайме на узле |
| LimitRange | Дефолты на контейнер и мин/макс | Агрегированное использование |
| RBAC | Глаголы API на ресурсах в namespace | Сеть, ядро, узлы |
| NetworkPolicy | Достижимость подов L3/L4 | Service discovery через DNS, поды hostNetwork |
| PSA | Поля securityContext пода | Поведение в рантайме |

- **Побочный эффект quota** — как только quota покрывает `requests.cpu`, каждый под в namespace
  **должен** задать `requests.cpu` или будет отклонён (`must specify requests.cpu`), если
  LimitRange не внедряет дефолт.
- **ClusterRole `admin`** — включает создание Role/RoleBinding внутри namespace, но
  предотвращение эскалации не даёт предоставлять права, которых нет у самого связывающего.

**Подводный камень:** ResourceQuota ограничивает **сумму** заявленных значений в namespace. Она
ничего не говорит о конкуренции с другими namespace на том же узле — квоты ограничивают
обещания, не физику.

---

## RBAC и утечки на уровне кластера

| Право, данное тенанту | Почему оно ломает tenancy |
|---|---|
| `create pods` в собственном namespace | Действует как любой ServiceAccount и монтирует любой Secret **в этом namespace** — безопасно, только если ничто в namespace не более привилегировано, чем тенант |
| `create pods` + разрешительный PSA | `hostPath: /` или `privileged` → root узла → каждый соразмещённый тенант |
| `update namespaces` (свой) | Может менять метки PSA (`enforce: privileged`) и метки тенанта, используемые селекторами NetworkPolicy |
| `create` CRD / webhook'ов | На уровне кластера; webhook тенанта может перехватывать объекты каждого тенанта |
| `list secrets` по всему кластеру | Читает учётные данные всех тенантов |
| `escalate`, `bind`, `impersonate` | Обходит предотвращение эскалации RBAC |
| `nodes/proxy` | Доступ к API kubelet → exec в любой под на узле |
| `create persistentvolumes` | Может создать PV, указывающий на диск/путь NFS другого тенанта |
| `create services` с `externalIPs` | MITM любого IP (CVE-2020-8554); блокируйте плагином admission `DenyServiceExternalIPs` (1.21+) или политикой; `externalIPs` deprecated с 1.36 |

```bash
# Audit what a tenant identity can do — run for each tenant group
kubectl auth can-i --list --as=jane@example.com --as-group=tenant-a-admins -n tenant-a
kubectl auth can-i update namespace/tenant-a --as-group=tenant-a-admins --as=x
kubectl auth can-i create validatingwebhookconfigurations --as-group=tenant-a-admins --as=x
```

- **Защита меток namespace** — объекты namespace находятся на уровне кластера; встроенная роль
  `admin` не даёт `update namespaces`. Сохраняйте это так и обеспечивайте метки PSA/тенанта
  политикой, чтобы даже автоматизация платформы не могла их сдвинуть.
- **`kubernetes.io/metadata.name`** — неизменяемая метка, устанавливаемая API server'ом на
  каждый namespace (GA 1.22); используйте её в `namespaceSelector` NetworkPolicy вместо
  изменяемой кастомной метки.

**Подводный камень:** объекты на уровне кластера (StorageClass, IngressClass, PriorityClass,
RuntimeClass, CRD) — это общее глобальное пространство имён — два тенанта, которым нужны разные
версии одного и того же CRD, не могут сосуществовать в одном кластере. Это самый сильный
аргумент в пользу виртуальных кластеров.

---

## Сетевая изоляция

```
              tenant-a                         tenant-b
   ┌────────────────────────────┐   ┌────────────────────────────┐
   │ default-deny ingress+egress│   │ default-deny ingress+egress│
   │ allow: same namespace      │   │ allow: same namespace      │
   │ allow: DNS -> kube-system  │   │ allow: DNS -> kube-system  │
   │ allow: from ingress-nginx  │   │ allow: from ingress-nginx  │
   └────────────────────────────┘   └────────────────────────────┘
                  ✗  no path between tenant namespaces  ✗
```

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny, namespace: tenant-a }
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-same-ns-and-dns, namespace: tenant-a }
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
  ingress:
    - from:
        - podSelector: {}                                  # same namespace
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: ingress-nginx }
  egress:
    - to: [{ podSelector: {} }]
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector:       { matchLabels: { k8s-app: kube-dns } }
      ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
```

| Механизм | Область | Кто пишет | Статус |
|---|---|---|---|
| NetworkPolicy | Namespace | Тенант или платформа | GA; обеспечение зависит от CNI |
| AdminNetworkPolicy / BaselineAdminNetworkPolicy | Кластер, оценивается до/после NetworkPolicy | Только платформа | CRD `policy.networking.k8s.io/v1alpha1`; поддержка CNI варьируется |
| CiliumClusterwideNetworkPolicy / Calico GlobalNetworkPolicy | Кластер | Платформа | Специфично для CNI, production-grade |
| AuthorizationPolicy service mesh | L7, на основе идентичности | Платформа/тенант | Требует mesh; см. `../../19-service-mesh/` |

- **Почему кластерные политики должны принадлежать платформе** — NetworkPolicy, принадлежащие
  тенанту, могут быть удалены или расширены самим тенантом; политика deny-cross-tenant на уровне
  кластера не может.
- **DNS не изолирован** — любой под может резолвить `svc.tenant-b.svc.cluster.local`. Имена
  утекают топологию, даже когда соединения заблокированы.

**Подводный камень:** NetworkPolicy не применяется к подам `hostNetwork: true`, и обработка
трафика, локального для узла, варьируется по CNI — тенант, которому разрешён `hostNetwork`
(privileged PSA), полностью обходит сетевую изоляцию.

---

## Изоляция ресурсов и noisy neighbours

| Измерение | Общий ресурс | Контроль | Дефолт без контроля |
|---|---|---|---|
| CPU | CPU узла через веса CFS | `requests` (вес), `limits` (квота) | BestEffort получает `cpu.shares: 2` — голодает, но нерезервированные всплески потребляют простаивающий CPU |
| Память | RAM узла | `limits` (`memory.max`), выселение | Давление узла → выселения Burstable-подов других тенантов |
| PID | PID-пространство узла | kubelet `podPidsLimit` | Fork-бомба исчерпывает PID узла → `PIDPressure` |
| Эфемерное хранилище | Диск узла (`nodefs`) | Requests/limits `ephemeral-storage` | Наводнение логов/emptyDir → `DiskPressure` выселяет соседей |
| Inode'ы | Файловая система узла | Только мониторинг | Миллионы мелких файлов → выселение по `nodefs.inodesFree` |
| Пропускная способность сети | ENI/NIC | Аннотации плагина пропускной способности CNI (`kubernetes.io/egress-bandwidth`), выделенные узлы | Один тенант насыщает NIC |
| Таблица conntrack | Netfilter узла | Размер `nf_conntrack_max` | Шторм соединений → дропы для всех |
| IP подов | Слоты подсети / ENI | Квота `pods`, делегирование префиксов | Исчерпание IP → `FailedCreatePodSandBox` по всему кластеру |
| API server / etcd | Control plane | APF FlowSchema на тенанта, квоты `count/*` | Шторм LIST одного контроллера → 429 для всех |
| Приоритет планировщика | Preemption | `PriorityClass` + `scopeSelector` quota | Тенант использует приоритет `system-cluster-critical` |

```yaml
# Stop tenants from using high PriorityClasses (they would preempt other tenants)
apiVersion: v1
kind: ResourceQuota
metadata: { name: no-high-priority, namespace: tenant-a }
spec:
  hard: { pods: "0" }
  scopeSelector:
    matchExpressions:
      - { scopeName: PriorityClass, operator: In, values: ["system-cluster-critical", "system-node-critical", "platform-high"] }
```

```yaml
# Per-tenant API fairness. The built-in "service-accounts" FlowSchema (precedence 9000) queues
# ByUser; this one matches first (lower number) and fair-queues by namespace instead.
# Control-plane controllers keep their own built-in schemas with even lower precedence numbers.
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata: { name: tenant-service-accounts }
spec:
  priorityLevelConfiguration: { name: workload-low }
  matchingPrecedence: 8500
  distinguisherMethod: { type: ByNamespace }      # one noisy namespace cannot crowd out the rest
  rules:
    - subjects: [{ kind: Group, group: { name: system:serviceaccounts } }]
      resourceRules: [{ verbs: ["*"], apiGroups: ["*"], resources: ["*"], namespaces: ["*"] }]
```

### Разобранная арифметика — размер quota относительно ёмкости узла

| Пункт | Значение |
|---|---|
| Узлы | 20 × m6i.4xlarge (16 vCPU, 64 ГиБ) |
| Allocatable на узел (прибл.) | 15.89 vCPU, ~57 ГиБ |
| Allocatable кластера | ~318 vCPU, ~1140 ГиБ |
| Резерв платформы (DaemonSet'ы, система) | 10% → ~286 vCPU доступно |
| Тенанты | 8 |
| Сумма квот `requests.cpu`, если каждому дать по 40 | 320 vCPU — **переподписка на 12%** |

- Квоты, суммирующиеся выше ёмкости, — это *переподписка по замыслу*; нормально, если
  autoscaling добавляет узлы, тихий риск SLO, если число узлов фиксировано.
- Для фиксированных кластеров держите `sum(quota.requests) ≤ ёмкость × целевая утилизация`, или
  привязывайте рост quota к лимитам `max` autoscaler'а.

**Подводный камень:** квоты `limits.cpu` без квот `requests.cpu` позволяют тенанту запросить
`1m` и ограничить `4` — планировщик пакует десятки на один узел, и все они бурстят одновременно.

---

## Изоляция узлов через выделенные пулы

```yaml
# Node pool for tenant-a: taint + label
#   taint:  tenant=tenant-a:NoSchedule
#   label:  tenant=tenant-a
spec:
  tolerations:
    - { key: tenant, operator: Equal, value: tenant-a, effect: NoSchedule }
  nodeSelector:
    tenant: tenant-a
```

| Механизм | Удерживает других **снаружи** | Удерживает тенанта **внутри** |
|---|---|---|
| Taint на узлах тенанта | Да (поды без toleration) | Нет |
| `nodeSelector` / affinity на подах тенанта | Нет | Да |
| Оба, написаны тенантом | Да/Да — **но тенант контролирует оба поля** | — |
| Оба, **внедрены/принудительны через admission** | Да | Да, и тенант не может отказаться |

- **Варианты обеспечения** — admission-плагины `PodNodeSelector` + `PodTolerationRestriction`
  (аннотации namespace `scheduler.alpha.kubernetes.io/node-selector` и
  `scheduler.alpha.kubernetes.io/tolerationsWhitelist`; плагины должны быть включены на API
  server'е, доступны не на каждом managed control plane), или политика mutate + validate
  Kyverno/Gatekeeper.
- **Karpenter** — один NodePool на тенанта с taint'ом и меткой в его шаблоне; поды тенанта могут
  попасть только туда, если политика принудительно задаёт селектор.

**Подводный камень:** toleration'ы — это *разрешение приземлиться*, не *требование
приземлиться*. Тенант, способный писать свои собственные toleration'ы, может толерировать любой
taint в кластере (`operator: Exists` без ключа) и запланироваться на любой выделенный пул,
включая платформенный.

---

## Риск общего ядра и песочницы рантайма

Если под в `tenant-a` добивается побега из контейнера через уязвимость ядра, компрометация —
**на уровне хоста**:

- Она достигает каждого пода на этом узле, независимо от namespace, RBAC или NetworkPolicy — всё
  это конструкции уровня API, вне которых теперь находится атакующий.
- Она читает учётные данные kubelet'а и любые смонтированные Secret'ы соразмещённых подов.
- **Изоляция namespace — это административная граница, не граница безопасности** против
  атакующего, сбежавшего из контейнера.

| Смягчение | Механизм | Накладные расходы | Версия / статус |
|---|---|---|---|
| PSA `restricted` + seccomp `RuntimeDefault` | Меньше системных вызовов, нет привилегий | ~0 | GA (PSA 1.25) |
| User namespace (`hostUsers: false`) | Root контейнера ≠ root хоста | ~0 | GA 1.36, включено по умолчанию с 1.33 (нужно ядро ≥6.3 с idmap-монтированием и поддерживающим рантаймом) |
| gVisor (`runsc`) | Userspace-ядро перехватывает системные вызовы | CPU на syscall-тяжёлых и I/O-нагрузках; некоторые syscall не поддерживаются | Зрелый; GKE Sandbox |
| Kata Containers | Лёгкая VM на под | Память на под (десятки МиБ), более медленный старт | Зрелый; нужна вложенная виртуализация или bare metal |
| Выделенные узлы на тенанта | Побег достигает только своих узлов | Потери на bin-packing | — |
| Managed VM на под (EKS Fargate, GKE Sandbox) | VM или песочница, управляемая провайдером, на под | Ограничения функций (нет DaemonSet/privileged на Fargate) | Специфично для провайдера |

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: gvisor }
handler: runsc
overhead:
  podFixed: { cpu: 100m, memory: 64Mi }      # added to scheduling and quota accounting
scheduling:
  nodeSelector: { sandbox: gvisor }           # only nodes with runsc installed
---
apiVersion: v1
kind: Pod
spec:
  runtimeClassName: gvisor
  hostUsers: false
```

- **EKS Fargate** — каждый под работает в своей собственной micro-VM; нет DaemonSet'ов, нет
  privileged-подов, нет hostPath — managed-форма изоляции ядра на под.

**Подводный камень:** песочница защищает ядро хоста, но не *сеть* — под в песочнице без
NetworkPolicy всё равно достаёт каждый под другого тенанта и эндпоинт облачных метаданных.

---

## Облачная идентичность и метаданные

```
 pod ──> 169.254.169.254 (IMDS) ──> node IAM role credentials   ✗ shared by every tenant on the node
 pod ──> projected SA token ──> STS AssumeRoleWithWebIdentity ──> tenant role  ✓ IRSA
 pod ──> EKS Pod Identity agent (169.254.170.23) ──> tenant role               ✓ Pod Identity
```

| Контроль | Эффект |
|---|---|
| Требуется IMDSv2 + лимит хопов 1 | Поды в сети пода не могут достать IMDS (контейнер добавляет хоп) |
| NetworkPolicy egress deny `169.254.169.254/32` | Глубокая защита; зависит от CNI |
| IRSA / EKS Pod Identity на SA тенанта | Роль наименьшей привилегии на тенанта |
| Условие trust policy на `sub` = `system:serviceaccount:<ns>:<sa>` | SA другого тенанта не может принять роль |

```bash
# Proof from an unprivileged pod in a tenant namespace — should time out
kubectl -n tenant-a run imds-test --rm -it --restart=Never --image=curlimages/curl:8.10.1 -- \
  curl -s -m 3 http://169.254.169.254/latest/meta-data/iam/security-credentials/
```

**Подводный камень:** trust policy IRSA, использующая `StringLike` с
`system:serviceaccount:*:app`, позволяет любому тенанту, создавшему SA с именем `app` в своём
namespace, принять роль другого тенанта. Закрепляйте namespace в условии.

---

## Виртуальные кластеры

```
 host cluster
 └── namespace vc-tenant-a
     ├── vcluster control plane pod (API server + controllers + datastore: SQLite/etcd/external DB)
     ├── syncer  ── watches tenant API ──> creates real pods in vc-tenant-a on host
     │               renamed e.g. <pod>-x-<vns>-x-<vcluster>
     └── synced pods (run on shared host nodes, host kernel)
 tenant kubeconfig ──> vcluster API server (not the host API)
```

| Что тенант может, внутри vcluster | Не трогая хост |
|---|---|
| Создавать namespace, CRD, ClusterRole, webhook'и | Да — хранятся в хранилище данных vcluster |
| Выбирать свою минорную версию Kubernetes | В рамках поддерживаемого диапазона vcluster |
| Запускать операторов, которым нужен cluster-admin | Да, admin только виртуального API |
| Получить реальный узел, hostPath, privileged-под | Только если политика хоста позволяет — к синхронизированным подам применяются PSA/политики хоста |

- **Что синхронизируется вниз** — поды, Service, ConfigMap/Secret, используемые подами, PVC,
  Ingress (настраиваемо); объекты более высокого уровня (Deployment, CRD) остаются виртуальными.
- **Контроли на стороне хоста всё ещё нужны** — ResourceQuota, LimitRange, NetworkPolicy, PSA на
  namespace хоста для vcluster ограничивают всё, что запускает тенант.

**Подводный камень:** vcluster решает multi-tenancy *API/control plane*, не изоляцию
*выполнения нагрузки* — синхронизированные поды делят узлы хоста и ядро. Рассматривайте его как
дополнение к quota, политике и изоляции узлов на стороне хоста, никогда не как замену.

---

## Жёсткая multi-tenancy через отдельные кластеры

- **Устраняет** риск общего ядра, общего узла и общего control plane; остаточная общая
  поверхность — это облачный регион и аккаунт-проводка (или ничего, с аккаунтом на тенанта).
- **Стоит** N control plane на патчинг, мониторинг и обновление; базовый набор аддонов × N;
  нет межтенантского bin-packing.

### Разобранная арифметика — фиксированная стоимость кластера на тенанта

| Пункт | На кластер в месяц | 50 тенантов |
|---|---|---|
| Control plane EKS (USD 0.10/ч × 730 ч) | USD 73 | USD 3 650 |
| Базовый набор аддонов: 3 × системных узла m6i.large (иллюстративно on-demand ~USD 0.096/ч) | ~USD 210 | ~USD 10 500 |
| NAT gateway (1 на AZ × 3, ~USD 0.045/ч каждый, без данных) | ~USD 99 | ~USD 4 950 |
| **Фиксированный итог до нагрузок** | **~USD 382** | **~USD 19 100** |

- Цены иллюстративны (прайс-листы us-east-1; проверьте текущие региональные цены).
- Эквивалент общего кластера: один control plane и один базовый набор аддонов — экономия
  мягкой tenancy — это в основном фиксированная стоимость, плюс выигрыш от bin-packing'а.

| | Namespace tenancy | vcluster | Кластер на тенанта |
|---|---|---|---|
| Изоляция API | Частичная (только на уровне namespace) | Полная (виртуальная) | Полная |
| Изоляция рантайма | Нет по умолчанию | Нет по умолчанию | Полная |
| Тенант может ставить CRD | Нет | Да | Да |
| Фиксированная стоимость на тенанта | ~0 | 1 небольшой набор подов control plane | Полный control plane + аддоны |
| Поверхность обновления | 1 кластер | 1 хост + N vcluster | N кластеров |
| Требуемый инструментарий флота | Низкий | Средний | Высокий (см. `../../08-gitops-delivery/deep-dives/multi-cluster-fleet-management.deep-dive.md`) |

**Подводный камень:** кластер-на-тенанта переносит сложность с изоляции на управление флотом —
без инструментария GitOps-флота 50 кластеров разъезжаются в 50 разных конфигураций в течение
квартала.

---

## Фреймворки tenancy и обеспечение политик

| Инструмент | Модель | Что добавляет |
|---|---|---|
| Capsule | CRD «Tenant», группирующий namespace | Создание namespace, принадлежащих тенанту, в рамках лимитов, принудительные селекторы узлов, разрешённые StorageClass/IngressClass, quota по всем namespace тенанта |
| vcluster | Виртуальный control plane на тенанта | Полная изоляция API |
| Kyverno | Движок политик (validate/mutate/generate) | Генерация дефолтных NetPol/quota на новый namespace, внедрение toleration'ов, блокировка hostPath |
| OPA Gatekeeper | Движок политик (Rego, ConstraintTemplates) | Валидация (мутация через Assign), аудит существующих объектов |
| ValidatingAdmissionPolicy | Встроенная валидация CEL (GA 1.30) | Нет риска недоступности webhook'а; только валидация |

```yaml
# Kyverno: every new namespace gets a default-deny NetworkPolicy
apiVersion: policies.kyverno.io/v1
kind: GeneratingPolicy
metadata: { name: tenant-default-deny }
spec:
  evaluation:
    synchronize: { enabled: true }        # recreated if the tenant deletes it
  matchConstraints:
    objectSelector: { matchLabels: { tenant-managed: "true" } }
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["namespaces"] }
  variables:
    - name: netpol
      expression: >-
        [{"apiVersion": dyn("networking.k8s.io/v1"), "kind": dyn("NetworkPolicy"),
          "metadata": dyn({"name": "default-deny"}),
          "spec": dyn({"podSelector": dyn({}), "policyTypes": dyn(["Ingress", "Egress"])})}]
  generate:
    - expression: generator.Apply(object.metadata.name, variables.netpol)
```

**Подводный камень:** webhook'и политик находятся на критическом пути каждого деплоя тенанта —
простой Kyverno с `failurePolicy: Fail` — это простой для всех тенантов. Запускайте их в HA с
PDB и исключайте `kube-system` и собственный namespace движка политик.

---

## Разобранный пример: noisy neighbour, прослеженный до отсутствующей ResourceQuota

**Инцидент:** SLO задержки API Тенанта B (p99 < 200 мс) неоднократно нарушается в рабочие часы,
без деплоя, изменения кода или роста трафика на сервисах Тенанта B.

1. **Гипотеза: регрессия у Тенанта B.** История деплоев и объём запросов ровные относительно
   предыдущей недели. **ОПРОВЕРГНУТО.**
2. **Гипотеза: конкуренция на уровне узла.**
   ```bash
   kubectl get pods -n tenant-b -o wide | awk 'NR>1 {print $7}' | sort -u     # nodes hosting tenant-b
   kubectl top node <node-name>
   kubectl describe node <node-name> | grep -A6 'Allocated resources'
   ```
   Узлы на 95%+ реального CPU, зарезервировано через requests только ~60% allocatable —
   «планировщик видит место, ядро видит конкуренцию» (см.
   `kubernetes-scheduler-internals.deep-dive.md`). **ПОДТВЕРЖДЕНО.**
3. **Находим источник.**
   ```bash
   kubectl top pods -A --sort-by=cpu | head -20
   kubectl get resourcequota,limitrange -n tenant-a
   ```
   Batch-job в `tenant-a` потребляет намного больше CPU, чем его крошечный legacy-request;
   у `tenant-a` **нет ResourceQuota и нет LimitRange**. Поды — Burstable с `requests.cpu: 10m` и
   без лимита, так что планировщик упаковал многих на узлы Тенанта B, и ничто их не троттлило.
4. **Механизм, численно** — на узле с 16 vCPU под конкуренцией CFS делит CPU по весу:

   | Нагрузка | requests.cpu | Подов на узле | Всего долей (shares) |
   |---|---|---|---|
   | tenant-b api (Guaranteed) | 2000m | 4 | 4 × 2048 = 8192 |
   | tenant-a batch (без лимита) | 10m | 40 | 40 × 10 = 400 |

   Доли благоприятствуют тенанту B (8192 против 400) **только пока тенант B использует свой
   полный request**. Поды тенанта B чувствительны к задержке и в основном простаивают между
   запросами; batch тенанта A впитывает каждый простаивающий цикл, так что всплески запросов от
   B упираются в задержку очереди выполнения, а пропускная способность памяти и кеш узла
   насыщены — доли это не изолируют.
5. **Первопричина** — мягкая tenancy без quota/LimitRange на *каждом* namespace не даёт никакой
   изоляции ресурсов; правильная конфигурация Тенанта B не могла защитить его от неограниченного
   потребления соседа на общих узлах.
6. **Исправление:**
   - ResourceQuota и LimitRange на каждом namespace тенанта, генерируемые политикой при создании
     namespace.
   - Дефолты `limits.cpu` для batch-нагрузок; или перенос batch на выделенный, taint'нутый пул
     узлов.
   - Алерт на namespace без ResourceQuota.

```promql
# Namespaces with running pods but no ResourceQuota
count by (namespace) (kube_pod_info) unless count by (namespace) (kube_resourcequota)
```

**Подводный камень:** доли CPU защищают *запрошенный* CPU под конкуренцией, не задержку —
общие кеши, пропускная способность памяти и задержка очереди выполнения не разделяются cgroup'ами.
Тенантам, чувствительным к задержке, нужна изоляция узлов, а не только квоты.

---

## Разобранный пример: тенант обходит выделенный пул узлов

**Ситуация:** узлы GPU taint'нуты `dedicated=ml:NoSchedule` для ML-тенанта. Ежемесячный обзор
расходов показывает поды веб-команды на узлах GPU.

1. **Гипотеза: taint отсутствует.**
   ```bash
   kubectl get nodes -l node-pool=gpu -o custom-columns='N:.metadata.name,T:.spec.taints'
   ```
   Taint присутствует на всех узлах GPU. **ОПРОВЕРГНУТО.**
2. **Гипотеза: веб-поды толерируют всё.**
   ```bash
   kubectl get pods -n web -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.tolerations}{"\n"}{end}' | grep -i exists
   ```
   Поды несут `tolerations: [{operator: Exists}]` — скопировано из примера DaemonSet в общем
   Helm-чарте. **ПОДТВЕРЖДЕНО.**
3. **Почему планировщик выбрал узлы GPU** — они были самыми пустыми, а scoring благоприятствует
   наименее занятым узлам.
4. **Исправление:**
   - Validate-политика: toleration'ы для `dedicated=*` только в namespace, помеченных для этого
     пула; отклонять toleration'ы `Exists` с пустым ключом вне платформенных namespace.
   - Mutate-политика: внедрять `nodeSelector` для пула каждого тенанта.

| Влияние на стоимость (иллюстративно) | Значение |
|---|---|
| Стоимость узла GPU в час (например, g5.xlarge on-demand) | ~USD 1.006 |
| Узлов, удерживаемых живыми веб-подами (consolidation заблокирован) | 3 |
| Ежемесячные потери | 3 × 1.006 × 730 ≈ **USD 2 203** |

**Подводный камень:** taint без admission-политики — это соглашение, не контроль — он
останавливает только поды, чьи авторы не скопировали блестящий toleration.

---

## Режимы сбоев и как их отлаживать

| Сбой | Симптом | Диагностика |
|---|---|---|
| Отсутствующая quota в одном namespace | Задержка/выселения других тенантов | Запрос namespace без quota; `kubectl top pods -A` |
| Quota блокирует деплои | `exceeded quota` в событиях ReplicaSet | `kubectl describe resourcequota -n <ns>` (использовано vs hard) |
| `must specify requests.cpu` | Поды отклонены после добавления quota | Добавить дефолты LimitRange |
| Межтенантский трафик всё ещё работает | Соединения проходят между namespace | `kubectl get netpol -A`; режим обеспечения CNI; поды hostNetwork |
| DNS ломается после default-deny | Все резолвинги зависают по таймауту | Egress allow UDP+TCP 53 до kube-dns |
| Тенант на неверных узлах | Поды на выделенных пулах | Аудит toleration'ов; admission-политика |
| Злоупотребление PriorityClass | Поды других тенантов вытесняются | `kubectl get pods -A -o custom-columns=...priorityClassName`; `scopeSelector` quota |
| Throttling API для всех | `429` у всех тенантов | `apiserver_flowcontrol_rejected_requests_total` по flow schema; distinguisher на namespace |
| Исчерпание IP | `FailedCreatePodSandBox ... failed to assign an IP` по всему кластеру | Свободные IP подсети; квоты `pods` на тенанта |
| Угон hostname Ingress | Host тенанта A маршрутизирован к тенанту B | Политика: разрешённые hostname на namespace; логи конфликтов ingress-контроллера |
| Утечка логов/метрик | Тенант видит логи других | Обеспечение тенанта на фронтенде запросов (Loki `X-Scope-OrgID`, прокси меток Prometheus) |

**Подводный камень:** большинство контролей tenancy падают **открыто** при отсутствии — нет
quota означает без лимита, нет NetworkPolicy означает allow-all, нет метки PSA означает
privileged. Проверяйте на отсутствие контролей, не только на их содержание.

---

## Чеклист онбординга тенанта

| № | Контроль | Объект / механизм | Проверка |
|---|---|---|---|
| 1 | Namespace с неизменяемой идентичностью тенанта | `kubernetes.io/metadata.name`, метки, обеспеченные политикой | `kubectl get ns --show-labels` |
| 2 | RBAC через группу IdP, на уровне namespace | RoleBinding → `admin`/`edit` | `kubectl auth can-i --list` |
| 3 | PSA | `enforce: restricted` (или baseline + namespace-исключение) | `kubectl label --dry-run=server` |
| 4 | ResourceQuota (вычисления, хранилище, число объектов, LB, NodePort) | ResourceQuota | `kubectl describe quota` |
| 5 | Дефолты LimitRange | LimitRange | Под без ресурсов получает дефолты |
| 6 | Default-deny NetworkPolicy + DNS + allow ingress | Сгенерировано политикой, `synchronize: true` | Тест `nc` между namespace падает |
| 7 | Ограничение PriorityClass | `scopeSelector` quota | Под с высоким приоритетом отклонён |
| 8 | Размещение на узлах (если выделенные) | Внедрённый селектор + toleration | Поды только на узлах тенанта |
| 9 | Облачная идентичность | Роль IRSA/Pod Identity закреплена за `ns:sa` | Тест IMDS зависает по таймауту |
| 10 | Владение hostname Ingress | Политика на хостах Ingress/HTTPRoute | Чужой host отклонён |
| 11 | Tenancy наблюдаемости | Метка тенанта/ID org | Тенант не может запрашивать других |
| 12 | Отнесение затрат | Метки namespace/тенанта в инструменте учёта затрат | Строка тенанта существует |

**Подводный камень:** онбординг вручную расходится — каждая строка выше принадлежит шаблону
(generate Kyverno, Capsule Tenant, или модуль namespace GitOps), чтобы тенант №31 получил те же
контроли, что и тенант №1.

---

## Вопросы для собеседования и повторения

1. Почему изоляция namespace — это административная граница, а не граница безопасности?
2. Что изолирует каждый из vcluster, выделенных пулов узлов и gVisor? Какая комбинация подходит
   для недоверенного клиентского кода?
3. ResourceQuota настроена; может ли тенант всё равно заморить соседа голодом? Приведите два
   механизма.
4. Что происходит с подами без запросов ресурсов после добавления quota `requests.cpu`?
5. Почему одних taint'ов недостаточно, чтобы выделить узлы тенанту? Как обеспечить размещение?
6. Перечислите четыре общих ресурса помимо CPU и памяти, вызывающих инциденты noisy-neighbour.
7. Почему селекторы namespace в NetworkPolicy должны использовать `kubernetes.io/metadata.name`?
8. Как тенант с `create services` может перехватить трафик другого тенанта, и как это
   блокируется?
9. Как остановить тенанта от вытеснения подов других тенантов?
10. Что конкретно даёт атакующему побег из контейнера на общем узле?
11. Объясните ошибку trust policy IRSA, позволяющую одному тенанту принять роль другого.
12. Оцените фиксированную ежемесячную стоимость 30 кластеров EKS против одного общего кластера.
13. Что даёт API Priority and Fairness для multi-tenancy, и что меняет
    `distinguisherMethod: ByNamespace`?
14. Какие контроли tenancy падают открыто при отсутствии, и как бы вы это проверили?
15. Когда вы выбрали бы Capsule вместо vcluster, и наоборот?
