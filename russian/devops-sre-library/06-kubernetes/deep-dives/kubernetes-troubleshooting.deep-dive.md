# Глубокое погружение: Kubernetes Troubleshooting

> **Область охвата:** послойный диагностический метод для сбоев Kubernetes — admission,
> планирование, kubelet и рантайм, сеть пода, Service/DNS, здоровье узла, control plane,
> приложение. Обзор Tier 1: `../kubernetes.md`. Связанные deep-dive: `kubernetes-scheduler-internals.deep-dive.md`
> (Filter/Score), `kubernetes-resource-management-qos.deep-dive.md` (OOM, throttling, выселение),
> `kubernetes-networking-cni-kubeproxy.deep-dive.md` (datapath), `kubernetes-storage-csi-internals.deep-dive.md`
> (attach/mount), `admission-control-webhooks.deep-dive.md` (сбои webhook'ов),
> `etcd-control-plane-internals.deep-dive.md` (задержка API server/etcd).

## Оглавление

- [Многослойная модель диагностики](#многослойная-модель-диагностики)
- [Источники улик и как долго они живут](#источники-улик-и-как-долго-они-живут)
- [Жизненный цикл пода и расшифровка статусов](#жизненный-цикл-пода-и-расшифровка-статусов)
- [Слой 1. Admission и отклонения API](#слой-1-admission-и-отклонения-api)
- [Слой 2. Поды застряли в Pending](#слой-2-поды-застряли-в-pending)
- [Слой 3. Запланирован, но не стартует](#слой-3-запланирован-но-не-стартует)
- [CrashLoopBackOff и коды завершения](#crashloopbackoff-и-коды-завершения)
- [Пробы, вызывающие простои](#пробы-вызывающие-простои)
- [Слой 4. Сеть пода](#слой-4-сеть-пода)
- [Слой 5. Service и DNS](#слой-5-service-и-dns)
- [Сбои на уровне узла](#сбои-на-уровне-узла)
- [Застрявшее Terminating и финализаторы](#застрявшее-terminating-и-финализаторы)
- [Симптомы Control Plane](#симптомы-control-plane)
- [Слой 6. Проблемы приложения, похожие на инфраструктурные](#слой-6-проблемы-приложения-похожие-на-инфраструктурные)
- [Отладка без shell](#отладка-без-shell)
- [Разобранный пример: периодическая задержка 5с, прослеженная до DNS](#разобранный-пример-периодическая-задержка-5с-прослеженная-до-dns)
- [Триаж симптомов по всему кластеру](#триаж-симптомов-по-всему-кластеру)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Многослойная модель диагностики

Определите, *какой слой* владеет сбоем, прежде чем читать логи приложения. Запрос или rollout
проходит слои в этом порядке:

```
 kubectl apply / controller
        |
        v
 [1] API + admission ........ authn, authz, mutating/validating webhooks, PSA, quota, schema
        |  object persisted in etcd
        v
 [2] Scheduling ............. kube-scheduler Filter/Score -> spec.nodeName set
        |
        v
 [3] Kubelet + runtime ...... image pull, volume attach/mount, sandbox (CNI ADD), container start
        |
        v
 [4] Pod networking ......... pod IP, routes, CNI policy, node-to-node path
        |
        v
 [5] Service + DNS .......... EndpointSlices, kube-proxy/eBPF rules, CoreDNS
        |
        v
 [6] Application ............ process health, dependencies, pools, GC, timeouts
```

- **Эмпирическое правило** — подтвердите каждый нижний слой одним дешёвым чтением, прежде чем
  идти выше.
- **Цена пропуска** — «приложение возвращает 502» часто означает слой 5 (пустые endpoint'ы) или
  слой 3 (половина реплик так и не стартовала), а не код приложения.
- **Направление** — отлаживайте снизу вверх для нового rollout'а, сверху вниз для регрессии
  ранее работавшего сервиса (сравнивайте с известно-здоровым соседом на каждом слое).

| Слой | Одна команда, доказывающая здоровье |
|---|---|
| 1 Admission | `kubectl get <kind> <name>` возвращает объект; `kubectl get rs` показывает `DESIRED == CURRENT` |
| 2 Scheduling | `kubectl get pod <p> -o jsonpath='{.spec.nodeName}'` непусто |
| 3 Kubelet | `kubectl get pod <p> -o jsonpath='{.status.containerStatuses[*].state}'` показывает `running` |
| 4 Сеть пода | `kubectl debug` в под, `ip addr` + достать IP соседнего пода |
| 5 Service/DNS | `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` перечисляет готовые адреса |
| 6 Приложение | метрики/логи приложения, проверки зависимостей, трейсы запросов |

> **Ключевая мысль:** большая часть потраченного впустую времени инцидента уходит на отладку
> слоя 6, пока сломан более низкий слой. Одно чтение на слой стоит секунды; неверный слой стоит
> весь инцидент.

**Подводный камень:** слой может быть *частично* здоров — 2 из 6 реплик в Pending всё ещё
позволяют Service отвечать, так что симптом — задержка или всплески 503, а не чистый простой.
Всегда считайте, а не просто проверяйте наличие.

---

## Источники улик и как долго они живут

| Источник | Команда | Хранение / оговорка |
|---|---|---|
| События | `kubectl events --for pod/<p>` (kubectl ≥1.26) или `kubectl get events --field-selector involvedObject.name=<p>` | Дефолт `--event-ttl=1h` на kube-apiserver; дедуплицируются по `count`; исчезают после TTL |
| Статус пода | `kubectl get pod <p> -o yaml` → `status.conditions`, `containerStatuses[].lastState` | Хранится только **последнее** завершённое состояние |
| Логи контейнера | `kubectl logs <p> -c <c> [--previous]` | Текущий + один предыдущий инстанс; ротируется kubelet'ом (дефолты `containerLogMaxSize` 10Mi, `containerLogMaxFiles` 5) |
| Журнал kubelet | `journalctl -u kubelet --since "-30m"` на узле, или `kubectl debug node/<n>` | Локально на узле; теряется вместе с узлом |
| Рантайм | `crictl ps -a`, `crictl inspect <id>`, `crictl logs <id>` на узле | Локально на узле |
| Control plane | Логи API server/scheduler/controller-manager; управляемые кластеры: экспорт логов провайдера (control plane logging EKS в CloudWatch, нужно включать по типу лога) | Выключено по умолчанию на EKS |
| Audit-лог | Audit-backend API server'а | Только если настроена audit-политика |
| Метрики | Prometheus `kube_pod_container_status_last_terminated_reason`, `container_cpu_cfs_throttled_periods_total` | Разрешение интервала скрейпа |

```bash
# Live, cluster-wide, chronological event stream — run in a dedicated terminal during an incident
kubectl get events -A --watch --sort-by=.lastTimestamp

# Only warnings, last hour, newest last
kubectl get events -A --field-selector type=Warning --sort-by=.lastTimestamp | tail -50

# Everything that happened to one object (pods, its ReplicaSet, its PVC)
kubectl events -n shop --for replicaset/api-7d9f8c --watch
```

> **Ключевая мысль:** события — единственная улика для слоёв 1–3, не требующая доступа к узлу,
> и они по умолчанию истекают через час. Захватите их (`kubectl get events -A -o yaml > ev.yaml`)
> в начале инцидента, прежде чем они устареют.

**Подводный камень:** `--sort-by=.lastTimestamp` неверно упорядочивает события, заполняющие
только `eventTime` (events.k8s.io/v1 от более новых компонентов); `kubectl events` сортирует
корректно по обоим полям.

---

## Жизненный цикл пода и расшифровка статусов

```
 Pending ──(scheduled)──> Pending(ContainerCreating / Init:N/M / PodInitializing)
    │                                   │
    │ unschedulable                     ├─> Running ──> Succeeded (all exited 0, restartPolicy Never/OnFailure)
    ▼                                   │       │
 FailedScheduling event                 │       └─> Failed (non-zero, no restart)
                                        └─> Waiting reason: ImagePullBackOff / CrashLoopBackOff /
                                                            CreateContainerConfigError / RunContainerError
```

- **Столбец `STATUS` синтезируется kubectl'ом** — он показывает самый интересный
  `waiting.reason` или `terminated.reason` контейнера, а не `status.phase`.
- **`phase`** имеет только пять значений: `Pending`, `Running`, `Succeeded`, `Failed`, `Unknown`.
- **Conditions** — `PodScheduled`, `PodReadyToStartContainers` (GA 1.37), `Initialized`,
  `ContainersReady`, `Ready`; первое condition со значением `False` говорит, на какой стадии
  застряло.

| Показанный STATUS | Слой | Значение | Первая проверка |
|---|---|---|---|
| `Pending` (нет узла) | 2 | Не запланирован | событие `FailedScheduling` |
| `ContainerCreating` | 3 | Идёт sandbox, CNI, том или pull | События: `FailedMount`, `FailedCreatePodSandBox` |
| `Init:0/2` | 3/6 | Init-контейнер 1 не завершён | `kubectl logs <p> -c <init>` |
| `Init:CrashLoopBackOff` | 6 | Init-контейнер падает повторно | логи init `--previous` |
| `PodInitializing` | 3 | Init завершён, стартуют основные контейнеры | pull образов основных контейнеров |
| `ErrImagePull` / `ImagePullBackOff` | 3 | Реестр, аутентификация, тег | текст события |
| `InvalidImageName` | 1/3 | Некорректная ссылка | опечатка в spec |
| `CreateContainerConfigError` | 3 | Отсутствует ConfigMap/Secret или ключ, `runAsNonRoot` против root-образа | текст события |
| `CreateContainerError` / `RunContainerError` | 3 | Рантайм не смог создать/запустить (неверная команда, путь монтирования) | `crictl` / текст события |
| `CrashLoopBackOff` | 6 (обычно) | Процесс завершается повторно | `logs --previous`, код выхода |
| `OOMKilled` | 3/6 | Достигнут `memory.max` | лимиты против working set |
| `Error` | 6 | Завершился ненулевым кодом, ещё не перезапущен | код выхода |
| `Completed` | — | Завершился с 0 | ожидаемо только для Job |
| `Evicted` | узел | Выселение kubelet'ом из-за давления узла | `status.message` |
| `OutOfcpu` / `OutOfmemory` / `NodeAffinity` | узел | kubelet **отклонил допуск** пода после планирования (гонка или устаревший кеш планировщика) | allocatable узла, статические поды |
| `Terminating` (долго) | — | Финализаторы, недостижимый узел, зависший preStop | см. Застрявшее Terminating |
| `Unknown` | узел | Узел перестал отчитываться | conditions узла |

**Подводный камень:** под, показывающий `Running` с `READY 0/1`, — это сбой readiness, а не
краш — он удаляется из EndpointSlice и не получает трафик, что выглядит как «Service сломан».

---

## Слой 1. Admission и отклонения API

Синхронные сбои возвращаются вызывающему; асинхронные (контроллер, создающий поды из шаблона)
проявляются только как **события на владеющем контроллере**.

```
 Deployment accepted ──> ReplicaSet created ──> RS controller POST /pods ──X rejected
                                                      │
                                                      └─> Event on ReplicaSet: FailedCreate
                                                          "Error creating: pods ... is forbidden: ..."
```

```bash
kubectl get rs -n shop -l app=api                 # DESIRED 3, CURRENT 0 => pods never admitted
kubectl describe rs -n shop api-7d9f8c | sed -n '/Events/,$p'
```

| Фрагмент текста отклонения | Источник | Направление исправления |
|---|---|---|
| `exceeded quota: ... requested: requests.cpu=...` | ResourceQuota | Поднять квоту или выровнять requests |
| `must specify requests.cpu` (или `limits.memory`) | ResourceQuota на этот ресурс без дефолта LimitRange | Добавить requests или LimitRange |
| `violates PodSecurity "restricted:latest"` | Pod Security Admission | См. `pod-security-standards.deep-dive.md` |
| `failed calling webhook "x": ... context deadline exceeded` | Backend webhook'а недоступен/медленный, `failurePolicy: Fail` | Поды webhook'а, Service, NetworkPolicy к webhook'у |
| `admission webhook "x" denied the request: ...` | Движок политик (Kyverno/Gatekeeper) | Читайте сообщение политики |
| `is forbidden: User "..." cannot create resource` | RBAC | `kubectl auth can-i create pods --as=system:serviceaccount:ns:sa -n ns` |
| `no matches for kind "X" in version "Y"` | Удалённая версия API / CRD не установлен | `kubectl api-resources \| grep -i x` |
| `field is immutable` | Изменение selector'а, `volumeClaimTemplates` StatefulSet, шаблон Job | Пересоздать объект |

```bash
# Who can do what — the authoritative RBAC answer
kubectl auth can-i --list --as=system:serviceaccount:shop:api -n shop

# Which webhooks could be intercepting pods in this namespace
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations \
  -o custom-columns='NAME:.metadata.name,FAIL:.webhooks[*].failurePolicy,TIMEOUT:.webhooks[*].timeoutSeconds'

# Server-side dry run runs admission (incl. webhooks with sideEffects None/NoneOnDryRun) without persisting
kubectl apply -f deploy.yaml --dry-run=server
```

> **Ключевая мысль:** успешный `kubectl apply` означает, что допуск прошёл только *Deployment*.
> Отклонения на уровне пода (quota, PSA enforce, webhook'и подов) проявляются на ReplicaSet,
> за которым никто не наблюдает.

**Подводный камень:** webhook с `failurePolicy: Fail`, чей backend работает *в том же
кластере*, может заблокировать восстановление в deadlock — поды webhook'а не могут быть
пересозданы, потому что создание пода вызывает сам webhook. Исключите его собственный namespace
через `namespaceSelector`.

---

## Слой 2. Поды застряли в Pending

```bash
kubectl get pod <pod> -o jsonpath='{.spec.nodeName}'    # empty = not scheduled
kubectl describe pod <pod> | sed -n '/Events/,$p'        # FailedScheduling with per-reason counts
```

Сообщение `FailedScheduling` агрегирует результаты Filter по каждому узлу:

```
0/12 nodes are available: 3 Insufficient cpu, 4 node(s) had untolerated taint {dedicated: gpu},
5 node(s) didn't match Pod's node affinity/selector. preemption: 0/12 nodes are available:
3 No preemption victims found for incoming pod, 9 Preemption is not helpful for scheduling.
```

- **Суммы счётчиков дают общее число узлов** — каждый узел отклоняется только по своему
  *первому* сработавшему фильтру.
- **«Preemption is not helpful»** — сработавший фильтр не связан с ресурсами, так что выселение
  подов с более низким приоритетом не поможет.

| Фрагмент сообщения | Причина | Диагностика |
|---|---|---|
| `Insufficient cpu` / `memory` | Сумма **requests** превышает allocatable (использование не имеет значения) | `kubectl describe node` → Allocated resources |
| `untolerated taint {k: v}` | Taint без совпадающего toleration | `kubectl get nodes -o custom-columns=N:.metadata.name,T:.spec.taints` |
| `didn't match Pod's node affinity/selector` | Метка отсутствует/опечатка | `kubectl get nodes -L <label>` |
| `didn't match pod affinity/anti-affinity rules` | Обязательный anti-affinity при слишком малом числе узлов/зон | Сопоставьте домены с числом реплик |
| `didn't match pod topology spread constraints` | `whenUnsatisfiable: DoNotSchedule` с нарушенным skew | `maxSkew`, подходящие домены |
| `had volume node affinity conflict` | PV привязан к другой зоне | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'` |
| `pod has unbound immediate PersistentVolumeClaims` | PVC не привязан (провижинер, StorageClass) | `kubectl describe pvc` |
| `Too many pods` | Узел достиг `maxPods` (EKS VPC CNI: зависит от ENI/IP) | `kubectl get node -o jsonpath='{.status.allocatable.pods}'` |
| `node(s) were unschedulable` | Узел закордонирован | `kubectl get nodes` → `SchedulingDisabled` |
| Вообще нет события | Неверный `schedulerName`, планировщик лежит, или под заблокирован gate'ом (`schedulingGates`, GA 1.30) | `kubectl get pod -o jsonpath='{.spec.schedulerName} {.spec.schedulingGates}'` |

### Разобранная арифметика — «Insufficient cpu» на узле, загруженном на 20%

| Узел | Allocatable CPU | Сумма requests | Фактическое использование | Свободно для планирования |
|---|---|---|---|---|
| m5.xlarge (4 vCPU) | 3920m | 3700m | 800m | **220m** |

- Под, запрашивающий `500m`, не помещается: 3700 + 500 > 3920.
- `kubectl top node` показывает 20% CPU, так что событие выглядит неверным — это не так;
  планировщик считает **requests**, никогда не использование.
- Варианты исправления — выровнять переразмеренные поды, добавить узлы, или снизить request
  этого пода.

```bash
# Requests vs allocatable for every node
kubectl describe nodes | grep -A8 'Allocated resources' | grep -E 'Name:|cpu|memory'
# Autoscaler explanation for not scaling up
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl -n kube-system logs deploy/cluster-autoscaler --since=15m | grep -i 'scale-up\|NotTriggerScaleUp'
# Karpenter
kubectl -n kube-system logs deploy/karpenter --since=15m | grep -i 'could not schedule\|incompatible'
```

- **Cluster Autoscaler `NotTriggerScaleUp`** — ни один шаблон группы узлов не может
  удовлетворить под (селектор не совпадает ни с одной группой, группа на `maxSize`, несовпадение
  GPU/архитектуры).
- **Karpenter** — «incompatible with nodepool» перечисляет требование, исключившее каждый
  NodePool (фильтры семейства инстансов, `capacity-type`, зона). См.
  `autoscaling-hpa-vpa-karpenter.deep-dive.md`.

**Подводный камень:** StorageClass с `WaitForFirstConsumer` задерживает привязку PVC до
планирования, так что PVC показывает `Pending` *по замыслу*, пока не будет запланирован под,
его использующий, — это не сбой провижинера.

---

## Слой 3. Запланирован, но не стартует

Последовательность старта kubelet — каждая стрелка может сломаться независимо:

```
 pod bound to node
   -> admit (resources, node affinity re-check, OutOfcpu)
   -> volumes: attach (attach-detach controller / CSI ControllerPublish) -> mount (NodeStage/NodePublish)
   -> RunPodSandbox (pause container) -> CNI ADD (IP allocation)
   -> pull images (init first, then main)
   -> create + start init containers, sequentially
   -> create + start main containers (+ native sidecars, restartPolicy: Always init containers, GA 1.33)
   -> startup probe -> readiness/liveness
```

| Причина события | Типичное сообщение | Причина |
|---|---|---|
| `FailedAttachVolume` | `Multi-Attach error for volume "pvc-..." Volume is already exclusively attached to one node` | RWO-том всё ещё подключён к старому (мёртвому/дренируемому) узлу |
| `FailedMount` | `MountVolume.SetUp failed ... configmap "x" not found` | Отсутствует ConfigMap/Secret (необязательный) |
| `FailedMount` | `Unable to attach or mount volumes: timed out waiting for the condition` | Node-плагин CSI не работает, медленное подключение |
| `FailedCreatePodSandBox` | `failed to setup network for sandbox ... failed to assign an IP address` | Исчерпание IP CNI (EKS: подсеть или ENI IP) |
| `FailedCreatePodSandBox` | `plugin type="calico" failed (add): ... connection refused` | Демон CNI не готов на узле |
| `Failed` | `Error: container has runAsNonRoot and image will run as root` | `securityContext.runAsNonRoot: true` + образ `USER 0` |
| `Failed` | `Error: couldn't find key DB_URL in Secret shop/db` | Отсутствует ключ в `secretKeyRef` |
| `BackOff` | `Back-off pulling image` | Pull продолжает падать |

### Сбои pull образа

| Текст ошибки | Причина | Исправление |
|---|---|---|
| `unauthorized` / `401` / `no basic auth credentials` | Отсутствуют/истекли `imagePullSecrets` (в рамках namespace), истёк токен ECR (12ч) на статическом секрете | Credential provider, `imagePullSecrets` SA |
| `manifest unknown` / `not found` | Тег не запушен, опечатка | `crane ls <repo>` / UI реестра |
| `no matching manifest for linux/arm64` | Образ с одной архитектурой на узле Graviton/ARM | Multi-arch сборка, см. `../../05-containers-docker/deep-dives/multi-arch-image-builds.deep-dive.md` |
| `toomanyrequests` | Rate limit Docker Hub (анонимный на IP-источник; NAT-шлюз концентрирует весь кластер на одном IP) | Аутентифицированные pull'ы, pull-through кеш |
| `i/o timeout` / `no route to host` | Путь egress до реестра (NAT, VPC endpoint, прокси) | `crictl pull` на уровне узла для изоляции |
| `x509: certificate signed by unknown authority` | CA приватного реестра не доверен containerd'ом | `hosts.toml` containerd / CA bundle узла |

```bash
# On the node (or via kubectl debug node/<n>): isolate registry vs kubelet
crictl pull 123456789012.dkr.ecr.ap-southeast-1.amazonaws.com/api:1.4.2
crictl images | grep api
```

**Multi-Attach после сбоя узла:** attach-detach-controller не отключит том от узла, который
всё ещё может его использовать. Он принудительно отключает только после
`maxWaitForUnmountDuration` (6 минут), как только узел подтверждённо выключен, или немедленно,
если на узле стоит taint `node.kubernetes.io/out-of-service` (неграциозное выключение узла,
GA 1.28).

**Подводный камень:** `imagePullPolicy: Always` с изменяемым тегом (`:latest`) делает каждый
рестарт свежим обращением к реестру — простой реестра превращает рутинную перепланировку пода
в `ImagePullBackOff` по всему флоту. Закрепляйте digest'ы или неизменяемые теги.

---

## CrashLoopBackOff и коды завершения

CrashLoopBackOff — это **не состояние ошибки** — это kubelet, ожидающий перед следующим
рестартом.

| Рестарт № | Back-off до следующего старта (по умолчанию) |
|---|---|
| 1 | 10 с |
| 2 | 20 с |
| 3 | 40 с |
| 4 | 80 с |
| 5 | 160 с |
| 6+ | **300 с (потолок)** |

- **Сброс** — back-off сбрасывается после того, как контейнер успешно проработал 10 минут.
- **Заметка о версии** — `KubeletCrashLoopBackOffMax` (бета, включён с 1.35) позволяет в конфиге
  kubelet ограничить задержку; `ReduceDefaultCrashLoopBackOffDecay` — alpha. Дефолты выше
  действуют, пока их не изменили.
- **Следствие** — после ~6 падений под проводит 5 минут простоя между попытками; исправленная
  конфигурация может быть повторно опробована только через 5 минут. Удаление пода сбрасывает
  кривую.

```bash
kubectl logs <pod> -c <container> --previous          # the crashed instance — the one with the error
kubectl get pod <pod> -o jsonpath='{range .status.containerStatuses[*]}{.name}{" "}{.lastState.terminated.reason}{" "}{.lastState.terminated.exitCode}{"\n"}{end}'
```

| Код выхода | Сигнал | Значение | Следующий шаг |
|---|---|---|---|
| 0 | — | Чистое завершение; для Deployment всё равно рестартует | Почему процесс завершается? (нет foreground-режима, скрипт завершился) |
| 1 | — | Общая ошибка приложения | `logs --previous` |
| 2 | — | Неверное использование shell / ошибка аргумента CLI | command/args |
| 126 | — | Команда найдена, но не исполняема | режим файла, монтирование `noexec` |
| 127 | — | Команда не найдена | путь `command:`, distroless-образ без shell |
| 128 | — | Неверный аргумент выхода / сбой старта на уровне рантайма | `crictl inspect` |
| 134 | SIGABRT (6) | Abort, assertion, фатальная ошибка JVM | core dump, лог hs_err |
| 137 | SIGKILL (9) | **OOMKilled**, если `reason: OOMKilled`; иначе убит после grace period или внешним актором | `lastState.terminated.reason` |
| 139 | SIGSEGV (11) | Segfault — нативный код, бинарник неверной архитектуры, несовпадение glibc/musl | бинарник/архитектура |
| 143 | SIGTERM (15) | Запрошено graceful-завершение (сбой liveness, выселение, rollout) | события `Killing` |

> **Ключевая мысль:** `--previous` — самый забываемый флаг в отладке Kubernetes. После рестарта
> обычный `kubectl logs` показывает *новый* инстанс — часто пустой — пока ошибка в предыдущем.
> Хранится только один предыдущий инстанс.

- **OOMKilled vs выселение** — OOMKilled — это ядро, обеспечивающее `memory.max` контейнера;
  выселение — это kubelet, высвобождающий память *узла* (`status.reason: Evicted`). Разные
  исправления: лимиты против размера узла. Подробности в
  `kubernetes-resource-management-qos.deep-dive.md`.
- **Exit 137 без OOMKilled** — убийство из-за liveness-пробы, превысившей
  `terminationGracePeriodSeconds`, или node-level OOM, убивший процесс в поде без лимитов.

**Подводный камень:** контейнер, убитый OOM-killer'ом ядра из-за *дочернего* процесса
(например, воркера, форкнутого главным процессом), может не показывать `OOMKilled`, если PID 1
выжил — проверьте счётчик `oom_kill` в `memory.events` cgroup или `container_oom_events_total`.

---

## Пробы, вызывающие простои

| Проба | Действие при сбое | Типичное неправильное применение |
|---|---|---|
| `startupProbe` | Убить + рестарт после `failureThreshold × periodSeconds` | Отсутствует → liveness убивает медленно стартующие приложения |
| `livenessProbe` | Убить + рестарт контейнер | Проверяет зависимость (БД) → сбой БД рестартует весь флот |
| `readinessProbe` | Убрать из EndpointSlice | Слишком поверхностно → трафик на сломанные поды; слишком глубоко → каскадный unready |

### Разобранная арифметика — liveness убивает медленно стартующий JVM

```yaml
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }
  initialDelaySeconds: 10
  periodSeconds: 10
  failureThreshold: 3
```

- Убийство происходит через ≈ 10 + 10 × 3 = **40 с** после старта.
- Приложению нужно 55 с под лимитом CPU 500m (throttling во время прогрева JIT) → убивается
  каждый раз → CrashLoopBackOff с exit 143 и без ошибки приложения в логах.
- Исправление — startup-проба, дающая 5 минут, после чего вступает liveness:

```yaml
startupProbe:
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 10
  failureThreshold: 30          # 300 s budget
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 10
  failureThreshold: 3
```

```bash
kubectl get events --field-selector reason=Unhealthy -n shop | tail
# "Liveness probe failed: Get http://10.0.3.17:8080/healthz: context deadline exceeded"
```

**Подводный камень:** `timeoutSeconds` пробы по умолчанию равен **1 с**. Контейнер,
throttled по CPU и отвечающий за 1.2 с, проваливает каждую пробу, будучи абсолютно здоровым —
проверьте throttling, прежде чем обвинять приложение.

---

## Слой 4. Сеть пода

Пройдите путь; отметьте каждый хоп уликами, прежде чем делать вывод.

```
 pod A netns ──veth──> node A (routes, iptables/eBPF, NetworkPolicy) ──> VPC/underlay (SG, NACL, routes)
   ──> node B ──veth──> pod B netns ──> process listening on port?
```

| Проверка | Команда (из debug-контейнера в поде) | Здоровый результат |
|---|---|---|
| У пода есть IP и дефолтный маршрут | `ip addr; ip route` | IP из pod CIDR, default через gateway |
| Конфигурация DNS | `cat /etc/resolv.conf` | `nameserver` = ClusterIP kube-dns (или NodeLocal 169.254.20.10) |
| Достать IP соседнего пода напрямую | `nc -vz 10.0.5.22 8080` | `succeeded` — доказывает L3/L4 без Service/DNS |
| Достать ClusterIP Service | `nc -vz 172.20.14.3 80` | Успех → существуют правила kube-proxy |
| Достать Service по имени | `curl -sv http://api.shop.svc.cluster.local` | Резолвится + подключается |
| Path MTU | `ping -M do -s 1472 <peer>` | Нет `Frag needed` (overlay уменьшает MTU на 50 байт для VXLAN) |

| Симптом | Вероятный слой | Улики для сбора |
|---|---|---|
| `connection refused` | Целевой под достигнут, ничего не слушает (неверный порт, приложение забиндилось на `127.0.0.1`) | `ss -ltnp` в цели |
| `i/o timeout` до IP пода | Policy drop, SG/NACL, маршрутизация | Список NetworkPolicy, логи политик CNI (Cilium `hubble observe --verdict DROPPED`) |
| Работает с того же узла, падает между узлами | Underlay, SG между узлами, заблокирована инкапсуляция overlay (VXLAN UDP 4789) | Тест узел-узел |
| Работает на IP, падает на имя | DNS (слой 5) | `dig` против IP CoreDNS |
| Большие ответы зависают, маленькие проходят | MTU / чёрная дыра PMTUD | Размеры `ping -M do` |

```bash
# NetworkPolicies selecting the target pod — compare with a known-good peer service
kubectl get networkpolicy -n shop -o wide
kubectl get pod api-0 -n shop --show-labels
# Cilium: live drop reasons
kubectl -n kube-system exec ds/cilium -- cilium-dbg monitor --type drop
```

> **Ключевая мысль:** раздельная проверка IP пода, ClusterIP и DNS-имени разбивает одно
> расплывчатое «не могу подключиться» на три точные слоя тремя командами.

**Подводный камень:** NetworkPolicy по умолчанию allow, пока *любая* политика не выберет под;
добавление первой `Ingress`-политики в namespace тихо запрещает всё, что явно не разрешено —
включая скрейпы Prometheus и трафик из namespace ingress-контроллера.

---

## Слой 5. Service и DNS

### Service → endpoint'ы

```bash
kubectl get svc api -n shop -o wide                                # selector, ports, targetPort
kubectl get endpointslices -n shop -l kubernetes.io/service-name=api -o wide
kubectl get pods -n shop -l app=api -o wide --show-labels          # does the selector match anything?
```

| Находка | Причина |
|---|---|
| Нет адресов EndpointSlice | Селектор не совпадает ни с одним подом (опечатка в метке, неверный namespace) |
| Адреса есть, `ready: false` | Readiness не проходит |
| `targetPort` ≠ порту контейнера | Подключение к закрытому порту → `connection refused` |
| Именованный `targetPort` (`http`) не определён в `ports[].name` пода | У endpoint'а нет порта |
| `externalTrafficPolicy: Local` + health-check'и LB падают на некоторых узлах | Узлы без локальных endpoint'ов намеренно убираются из LB |

- **Endpoints vs EndpointSlices** — v1 `Endpoints` устарел с 1.33 (предупреждения при
  использовании); kube-proxy по умолчанию читает EndpointSlice с 1.19 — отлаживайте через
  slices, не `Endpoints`.

### Путь резолвинга DNS

```
 app getaddrinfo("db") ──> /etc/resolv.conf
      search shop.svc.cluster.local svc.cluster.local cluster.local <node search domains>
      options ndots:5
 ──> CoreDNS ClusterIP (DNAT by kube-proxy, UDP 53) ──> CoreDNS pod
      kubernetes plugin answers *.cluster.local from its informer cache
      forward plugin sends everything else to upstream (/etc/resolv.conf of node, VPC resolver)
```

### Разобранная арифметика — усиление запросов из-за `ndots:5`

Под в `shop` резолвит `api.stripe.com` (2 точки < 5, так что сначала пробуется search-список).
С 4 search-доменами и запросами и A, и AAAA:

| Попытка | Запрашиваемое имя | Результат |
|---|---|---|
| 1 | `api.stripe.com.shop.svc.cluster.local` | NXDOMAIN |
| 2 | `api.stripe.com.svc.cluster.local` | NXDOMAIN |
| 3 | `api.stripe.com.cluster.local` | NXDOMAIN |
| 4 | `api.stripe.com.ap-southeast-1.compute.internal` | NXDOMAIN |
| 5 | `api.stripe.com.` | ответ |

- 5 имён × 2 типа записи = **10 запросов** на один внешний резолвинг; при 2000 внешних
  резолвингах/с на кластер это 20000 qps на CoreDNS.
- Исправления — завершающая точка в хостнейме (`api.stripe.com.`),
  `dnsConfig.options: [{name: ndots, value: "2"}]` на под, NodeLocal DNSCache, `autopath` CoreDNS
  (нужен `pods verified`, больше памяти).

```bash
# From a debug container
dig +search +showsearch api.stripe.com            # shows every search-list attempt
dig @172.20.0.10 api.shop.svc.cluster.local +short
kubectl -n kube-system logs -l k8s-app=kube-dns --since=10m | grep -E 'SERVFAIL|i/o timeout|REFUSED'
kubectl -n kube-system get configmap coredns -o yaml   # Corefile: forward, cache, log plugins
```

| Симптом DNS | Вероятная причина |
|---|---|
| Периодические задержки ровно в 5 с | Потерян UDP-пакет, таймаут ретрая glibc 5 с — гонка conntrack DNAT при параллельных A/AAAA |
| `SERVFAIL` только для внешних имён | Upstream-резолвер падает/троттлит (AWS VPC resolver: 1024 пакета/с на ENI) |
| Таймауты по всему кластеру под нагрузкой | CoreDNS throttled по CPU или слишком мало реплик |
| Работает для одних подов, не работает для других | У NetworkPolicy egress отсутствует UDP **и** TCP 53 до kube-system |
| Устаревший ответ после изменения Service | Кеширование на стороне клиента (JVM `networkaddress.cache.ttl`) |

```bash
kubectl top pod -n kube-system -l k8s-app=kube-dns
# Throttling ratio from cAdvisor metrics (PromQL)
# rate(container_cpu_cfs_throttled_periods_total{pod=~"coredns.*"}[5m])
#   / rate(container_cpu_cfs_periods_total{pod=~"coredns.*"}[5m])
```

**Подводный камень:** egress NetworkPolicy, разрешающая только UDP 53, ломает большие
DNS-ответы — ответы свыше 512 байт (или буфера EDNS) усекаются и повторяются по **TCP 53**.
Разрешайте оба протокола.

---

## Сбои на уровне узла

```
 kubelet ──heartbeat──> Lease (kube-node-lease, renew every 10 s)
                  └──> NodeStatus update (on change, or every 5 min)
 node-lifecycle-controller: no Lease renewal for node-monitor-grace-period
      -> Ready=Unknown, taint node.kubernetes.io/unreachable:NoExecute
      -> pods evicted after their tolerationSeconds (default 300 s via DefaultTolerationSeconds)
```

- **`node-monitor-grace-period`** — исторически дефолт 40 с; поднят до 50 с в 1.32. Проверьте
  свою версию.
- **Время до перепланирования пода с мёртвого узла** ≈ grace period + 300 с toleration ≈
  **5.7–5.8 мин** для Deployment'ов. Поды StatefulSet **не** заменяются, пока не подтверждено
  исчезновение старого пода (см. `statefulset-and-stateful-workload-patterns.deep-dive.md`).

| Условие узла | Триггер (жёсткие дефолты выселения kubelet'а, Linux) | Эффект |
|---|---|---|
| `MemoryPressure` | `memory.available < 100Mi` | Выселение BestEffort/Burstable сверх request; taint `NoSchedule` |
| `DiskPressure` | `nodefs.available < 10%`, `imagefs.available < 15%`, `nodefs.inodesFree < 5%` | Image GC, затем выселения |
| `PIDPressure` | `pid.available` ниже порога (если настроено) | Выселения |
| `Ready=False` | kubelet сообщает, что рантайм/CNI не готовы | taint'ы `NotReady`, `NoSchedule`/`NoExecute` |
| `Ready=Unknown` | Lease не продлевается | Taint unreachable |

```bash
kubectl describe node <n> | sed -n '/Conditions/,/Addresses/p'
kubectl get node <n> -o jsonpath='{.spec.taints}'
# Node shell without SSH: host filesystem mounted at /host
kubectl debug node/<n> -it --image=busybox:1.36
chroot /host journalctl -u kubelet --since "-20m" | tail -100
chroot /host crictl ps -a | head
```

**Подводный камень:** `DiskPressure`, вызванный логами контейнера или `emptyDir`, выселяет
поды, которые *не* являются виновниками (выселение ранжирует по QoS и использованию сверх
request) — найдите писателя через `du` под `/var/lib/kubelet/pods` и `/var/log/pods`, прежде
чем выселения перерастут в каскад.

---

## Застрявшее Terminating и финализаторы

```
 DELETE pod -> deletionTimestamp set -> preStop hook -> SIGTERM -> wait terminationGracePeriodSeconds
   -> SIGKILL -> kubelet confirms -> API object removed (only if finalizers list empty)
```

| Застрявший объект | Причина | Read-only диагностика |
|---|---|---|
| Под на мёртвом узле | Kubelet не может подтвердить завершение | `kubectl get pod -o wide` → узел `NotReady`/`Unknown` |
| Под с финализатором | Контроллер, владеющий финализатором, не работает | `kubectl get pod <p> -o jsonpath='{.metadata.finalizers}'` |
| Namespace `Terminating` | Ресурс внутри не может быть удалён, или агрегированный API (`metrics.k8s.io`) недоступен | `kubectl get ns <ns> -o jsonpath='{.status.conditions}'` |
| PVC `Terminating` | `kubernetes.io/pvc-protection` — всё ещё используется подом | `kubectl describe pvc` → `Used By` |
| PV `Terminating` | `kubernetes.io/pv-protection` — всё ещё привязан | Статус PVC |
| Инстанс CRD | Финализатор оператора, оператор удалён первым | Логи владеющего контроллера |

```bash
# What blocks a namespace from deleting
kubectl get ns team-old -o jsonpath='{range .status.conditions[*]}{.type}{": "}{.message}{"\n"}{end}'
kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n1 kubectl get -n team-old --ignore-not-found --show-kind -o name
kubectl get apiservices | grep -v True            # unavailable aggregated APIs block namespace GC
```

> **Ключевая мысль:** ручное удаление финализатора пропускает защищаемую им очистку (облачный
> балансировщик, снапшот EBS, DNS-запись). Сначала исправьте или восстановите владеющий
> контроллер; снимайте финализаторы только когда подтверждено исчезновение внешнего ресурса.

**Подводный камень:** `kubectl delete pod --force --grace-period=0` немедленно удаляет объект
API, но **не** останавливает контейнер на недостижимом узле. Для StatefulSet это может запустить
два пода с одной и той же идентичностью и одним и тем же томом — split-brain.

---

## Симптомы Control Plane

| Симптом | Вероятная причина | Улики |
|---|---|---|
| `kubectl` медленный везде | Задержка etcd (fsync диска), CPU API server'а, крупные LIST-вызовы | `apiserver_request_duration_seconds`, p99 `etcd_disk_wal_fsync_duration_seconds` > 10 мс |
| `429 Too Many Requests` | Переполнена очередь API Priority and Fairness | `apiserver_flowcontrol_rejected_requests_total` по `flow_schema` |
| `etcdserver: request timed out` | etcd перегружен или идут выборы лидера | `etcd_server_leader_changes_seen_total` |
| `etcdserver: mvcc: database space exceeded` | Достигнута квота etcd (дефолт 2 ГиБ, рекомендуемый максимум 8 ГиБ), кластер только для чтения | defrag + compaction |
| Контроллеры перестают действовать (нет новых подов, нет масштабирования) | controller-manager потерял lease лидера | `kubectl get lease -n kube-system kube-controller-manager -o yaml` |
| Поды не планируются, нет событий | Планировщик лежит / не лидер | `kubectl get lease -n kube-system kube-scheduler` |
| `x509: certificate has expired` | Сертификаты kubeadm (1 год) не ротированы | `kubeadm certs check-expiration` |

```bash
kubectl get --raw='/readyz?verbose' | grep -v '+'      # only failing checks
kubectl get --raw='/livez?verbose'  | grep -v '+'
kubectl get flowschemas,prioritylevelconfigurations
kubectl get --raw /metrics | grep apiserver_flowcontrol_current_inqueue_requests
```

**Подводный камень:** недоступный агрегированный APIService (metrics-server, адаптер custom
metrics) заставляет `kubectl api-resources` и инструменты, тяжёлые на discovery (Helm, Argo CD),
падать или тормозить по всему кластеру — выглядит как простой API server'а, но на деле одно
сломанное расширение.

---

## Слой 6. Проблемы приложения, похожие на инфраструктурные

| Выглядит как | На самом деле | Различающая улика |
|---|---|---|
| Сетевая нестабильность, периодические таймауты | Исчерпание пула соединений приложения | Метрики времени ожидания пула; таймауты только на одной зависимости |
| «LB сломан», 50% ошибок | Readiness-проба слишком поверхностна — под Ready, пока зависимость лежит | Ошибки по подам; `/ready` возвращает 200 во время сбоя |
| Случайные всплески задержки | CPU throttling под жёстким `limits.cpu` | Доля `container_cpu_cfs_throttled_periods_total` > 20% |
| Приложение медленное после изменения лимита | Давление GC JVM: heap размерен от лимита cgroup (`MaxRAMPercentage`), лимит слишком близок к working set | Паузы GC в логах коррелируют с задержкой |
| 502 на каждом деплое | Нет задержки `preStop`; под убран из endpoint'ов *после* обработки SIGTERM | Ошибки совпадают по времени с rollout'ом |
| Сбросы соединений после простоя | Idle-таймаут LB/NAT короче keepalive приложения (AWS NLB 350 с TCP idle) | Сбросы после фиксированного периода простоя |

```yaml
# Close the deploy-time 502 window: keep serving while endpoint removal propagates
lifecycle:
  preStop:
    sleep: { seconds: 10 }      # native sleep action: beta 1.30, GA 1.34; older: exec sleep
terminationGracePeriodSeconds: 40
```

**Подводный камень:** удаление endpoint'а и SIGTERM происходят **параллельно**, не
последовательно — kube-proxy, ingress-контроллеры и облачные LB узнают об удалении каждый в
своём темпе, так что приложение, немедленно выходящее по SIGTERM, роняет запросы в полёте и
новомаршрутизированные запросы.

---

## Отладка без shell

У distroless- и scratch-образов нет shell. Используйте эфемерные контейнеры (GA 1.25):

```bash
# Attach a toolbox sharing the pod's network namespace; --target also joins the process namespace
kubectl debug -it api-0 -n shop --image=nicolaka/netshoot:v0.13 --target=app

# Inside: inspect the target's filesystem through its PID
ls -l /proc/1/root/etc/
cat /proc/1/environ | tr '\0' '\n'

# Copy the pod with a different image/command (original keeps running)
kubectl debug api-0 -n shop -it --copy-to=api-0-dbg --container=app --image=busybox:1.36 -- sh
kubectl debug api-0 -n shop --copy-to=api-0-dbg --set-image=app=api:1.4.2-debug --share-processes

# Node-level shell; host fs at /host
kubectl debug node/ip-10-0-3-17.ap-southeast-1.compute.internal -it --image=busybox:1.36
```

| Режим | Разделяет с целью | Применение | Ограничения |
|---|---|---|---|
| Эфемерный (`kubectl debug <pod>`) | network ns; process ns с `--target` | Живая инспекция сети/процессов | Не может быть удалён; нет портов/проб; применяется admission (PSA) |
| `--copy-to` | Ничего живого — новый под | Изменение команды/образа падающего пода | Другой IP пода, нет живого трафика |
| `node/<n>` | Host-сеть, PID, монтирование `/host` | Kubelet, рантайм, диск | Нужен privileged-способный namespace и RBAC |

- **`--profile`** — более новый kubectl предлагает `general`, `baseline`, `restricted`,
  `netadmin`, `sysadmin` для установки securityContext debug-контейнера; дефолт изменился с
  `legacy` в недавних релизах (проверьте `kubectl debug --help`).
- **Взаимодействие с PSA** — в namespace `restricted` привилегированный debug-контейнер будет
  отклонён; используйте `--profile=restricted` или non-root образ.
- **Gatekeeper/Kyverno** — политики реестра образов применяются и к debug-образам; зеркалируйте
  образ toolbox в одобренный реестр.

**Подводный камень:** эфемерные контейнеры остаются в spec пода, пока под не будет удалён, и
не учитываются ни в каком ресурсном учёте — долгоживущий `netshoot`, прикреплённый к production-
подам, невидим для квот и планирования ёмкости.

---

## Разобранный пример: периодическая задержка 5с, прослеженная до DNS

**Симптом:** p99-задержка `checkout` подскакивает со 120 мс до 5.1 с для ~1% запросов после
роста кластера с 40 до 120 узлов. Деплоев не было. Доля ошибок ровная.

1. **Гипотеза: регрессия приложения.** Трейсы показывают, что 5 с тратятся *до* исходящего
   HTTP-подключения к `payments`. **ОПРОВЕРГНУТО** — время кода приложения не изменилось.
2. **Гипотеза: DNS.** Разрыв почти точно равен 5.0 с — дефолтный таймаут резолвера glibc.
   ```bash
   kubectl debug -it checkout-7c9-abc --image=nicolaka/netshoot:v0.13 --target=app
   for i in $(seq 1 200); do dig +tries=1 +time=1 payments.shop.svc.cluster.local >/dev/null || echo fail; done | wc -l
   ```
   7 из 200 запросов зависают по таймауту. **ПОДТВЕРЖДЕНО** — потеря DNS-пакетов.
3. **Гипотеза: CoreDNS перегружен.** `kubectl top` показывает 2 пода CoreDNS на 180m/200m
   лимита; доля throttled-периодов 35%. **ПОДТВЕРЖДЕНО (способствующий фактор)** — 2 реплики
   рассчитаны на 40 узлов.
4. **Гипотеза: гонка conntrack.** На узле клиента:
   ```bash
   kubectl debug node/<n> -it --image=nicolaka/netshoot:v0.13 -- conntrack -S | grep -o 'insert_failed=[0-9]*'
   ```
   `insert_failed` увеличивается с каждым таймаутом — параллельные запросы A/AAAA с одного и
   того же сокета проигрывают гонку DNAT. **ПОДТВЕРЖДЕНО (первопричина)**.
5. **Исправление (предложено, применено через репозиторий платформы):**
   - Развернуть NodeLocal DNSCache — поды запрашивают локальный на узле IP по не-DNAT'ящемуся
     пути; upstream использует TCP.
   - Масштабировать CoreDNS cluster-proportional-autoscaler'ом (например, 1 реплика на 16
     узлов, минимум 2).
   - Убрать лимит CPU у CoreDNS; оставить request.
6. **Верификация:** 0 из 2000 запросов падают; p99 вернулся к 125 мс; `insert_failed` ровный
   24 часа.

| Сигнал | До | После |
|---|---|---|
| Доля таймаутов резолвинга | 3.5% | 0% |
| Доля throttling CoreDNS | 35% | 0% (нет лимита) |
| p99 checkout | 5.1 с | 125 мс |

> **Ключевая мысль:** режим задержки на круглом числе (1 с, 5 с, 30 с) — это таймаут *чего-то*.
> Сопоставьте число с известным дефолтом, прежде чем читать код.

**Подводный камень:** образы на musl (Alpine) игнорируют `options single-request-reopen` —
классическое средство glibc против гонки conntrack — NodeLocal DNSCache исправляет это для обеих
libc.

---

## Триаж симптомов по всему кластеру

| Симптом | Вероятный слой | Первая команда |
|---|---|---|
| `kubectl` медленный или подвисает по таймауту | Control plane (API server/etcd) | `kubectl get --raw='/readyz?verbose'` |
| Много подов одновременно в Pending | Ёмкость / autoscaler | `kubectl get nodes`; статус/логи autoscaler'а |
| Много подов в CrashLoopBackOff после деплоя | Приложение / конфигурация | `kubectl rollout status`; `kubectl logs --previous` |
| Новые поды не создаются, существующие в порядке | Admission (webhook, quota, PSA) | События `kubectl describe rs` |
| Периодическая связность по всему кластеру | DNS / CNI | Метрики CoreDNS; логи агента CNI |
| Все поды на одном узле нездоровы | Узел | `kubectl describe node`; журнал kubelet |
| Сломан один namespace | Политика namespace (RBAC, NetworkPolicy, quota, `namespaceSelector` webhook'а) | `kubectl get resourcequota,networkpolicy -n <ns>` |
| Поды в одной AZ падают | Зональная зависимость (EBS, IP подсети, зональный LB) | `kubectl get nodes -L topology.kubernetes.io/zone` |
| Всё вечно в Terminating | Финализаторы / недоступный APIService | `kubectl get apiservices` |
| Сломаны только новые узлы | Bootstrap узла (AMI, версия CNI, IAM) | сравните `kubectl get node -o wide` старый vs новый |

**Подводный камень:** «сломан один namespace» часто означает admission-webhook, чей
`namespaceSelector` совпадает с меткой, только что добавленной в этот namespace — проверьте
область действия webhook'а, прежде чем NetworkPolicy.

---

## Вопросы для собеседования и повторения

1. Под в состоянии `Running`, но `0/1 READY`, а Service возвращает 503. Какие слои вы
   проверяете и в каком порядке?
2. `kubectl apply` Deployment'а проходит успешно, но ни один под не появляется. Где
   записывается ошибка и почему не в выводе apply?
3. `FailedScheduling: 0/10 nodes are available: 10 Insufficient memory`, но при этом
   `kubectl top nodes` показывает использование памяти 40%. Объясните и предложите три
   исправления.
4. Проведите по хронологии back-off CrashLoopBackOff. Когда она сбрасывается?
5. Код выхода 137 без `OOMKilled` — что ещё может его производить?
6. Почему liveness-проба, проверяющая базу данных, может вызвать полный простой?
7. Под достаёт IP соседнего пода, но не имя Service. Перечислите следующие три проверки.
8. Объясните усиление `ndots:5` и три способа его уменьшить.
9. Почему периодические сбои DNS часто показывают ровно 5 с задержки? Как доказать гонку
   conntrack?
10. Сколько времени занимает перепланирование подов Deployment'а с упавшего узла при дефолтах?
    Какие настройки это меняют?
11. Namespace застрял в `Terminating`. Какие два класса причин существуют и как их отличить?
12. Почему `kubectl delete pod --force` опасен для пода StatefulSet на недостижимом узле?
13. Как отлаживать distroless-контейнер, падающий прежде, чем вы успеваете к нему подключиться?
14. `kubectl` периодически возвращает `429`. Какой механизм за это отвечает и как найти шумного
    клиента?
15. Деплои вызывают всплеск 502 на 2–3 секунды. В чём механизм и исправление?
