# Глубокое погружение: управление ресурсами, QoS, throttling и eviction

> **Область охвата:** что requests и limits реально делают на уровне cgroup, классы QoS и их
> последствия, CFS throttling, арифметика node allocatable, и конечный автомат eviction. Про
> cgroup v2 и внутреннее устройство CFS см. `01-linux-systems`. Про механику
> планирования/preemption см. `kubernetes-scheduler-internals.deep-dive.md`. Про угол стоимости
> см. `20-finops-cost-optimization/deep-dives/kubernetes-cost-rightsizing.deep-dive.md`.

---

## Requests и Limits — два несвязанных механизма

Они задаются в одном и том же блоке YAML и разделяют единицы измерения. На этом сходство заканчивается.

| | **`requests`** | **`limits`** |
|---|---|---|
| Потребляется | **kube-scheduler** | **kubelet → container-рантайм → cgroup** |
| Обеспечивается в | Момент планирования (арифметика bin-packing) | Рантайм, непрерывно, ядром |
| CPU транслируется в | `cpu.weight` (v2) / `cpu.shares` (v1) — *относительная* доля под конкуренцией | `cpu.max` quota/period — **жёсткий потолок** |
| Память транслируется в | `memory.min`/`memory.low` (мягкая защита, v2) — на практике почти ничего | `memory.max` (v2) / `memory.limit_in_bytes` (v1) — **жёсткий лимит, OOMKill при нарушении** |
| Если превышено | Ничего. Вы используете простаивающую ёмкость | CPU: **throttling**. Память: **убийство** |
| Влияет на счёт | **Да** — именно под это autoscaler провижинит узлы | Нет |
| Влияет на порядок eviction | **Да** — через класс QoS и использование-сверх-request | Косвенно |

```yaml
resources:
  requests: { cpu: 500m, memory: 1Gi }
  limits:   { cpu: "2",  memory: 2Gi }
```

Что kubelet пишет в cgroup v2 на узле:

```bash
$ CG=/sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod<uid>.slice/cri-containerd-<cid>.scope

$ cat $CG/cpu.weight
20            # 500m → shares 512 → weight ≈ 20   (weight = 1 + ((shares-2)*9999)/262142)

$ cat $CG/cpu.max
200000 100000 # 2 CPU: 200мс квоты на период 100мс

$ cat $CG/memory.max
2147483648    # жёсткий потолок 2Gi

$ cat $CG/memory.min
0             # requests.memory НЕ становится memory.min по умолчанию
```

> **Ключевая мысль:** `requests.memory` **никак не обеспечивается и не резервируется в рантайме**. Это
> чисто число для планирования. Под, запрашивающий 1Gi на узле со свободным 1Gi, может немедленно
> использовать 8Gi, если лимит не задан, и ядро с радостью это позволит — вплоть до момента, когда у
> *узла* закончится память и kubelet начнёт выселять. Memory requests создают *обещание*, о котором
> ядро ничего не знает. (`MemoryQoS` стал бета в 1.37, но `memory.min`/`memory.low` выставляются
> только если настроить `memoryReservationPolicy`; по умолчанию `None`.)

### Доли CPU под конкуренцией — разобранная арифметика

Три контейнера на узле с **4 CPU**, все пытаются использовать неограниченный CPU:

| Контейнер | `requests.cpu` | shares | weight (v2) | Честная доля из 4 CPU |
|---|---|---|---|---|
| A | `1000m` | 1024 | 39 | 1024/1792 × 4 = **2.29 CPU** |
| B | `500m` | 512 | 20 | 512/1792 × 4 = **1.14 CPU** |
| C | `250m` | 256 | 10 | 256/1792 × 4 = **0.57 CPU** |

Если B простаивает, A и C делят долю B пропорционально: A получает 1024/1280 × 4 = 3.2, C получает 0.8.
(Здесь веса посчитаны по линейному преобразованию. runc 1.3.2+ и crun 1.23+ используют нелинейное,
здесь примерно 100 / 59 / 35, так что реальные доли в v2 менее пропорциональны числам v1.)
**Shares важны только под конкуренцией.** При наличии свободного CPU каждый контейнер работает так быстро,
как может, до своего *limit*.

**Подводный камень:** `requests.cpu: 0` (или вообще не указано) даёт `cpu.shares: 2`, минимум ядра —
примерно 1/500 от контейнера, запрашивающего `1000m`. BestEffort-под на перегруженном узле не «немного
депривилегирован»; он **фактически голодает**. Это самое большое практическое различие между BestEffort и
Burstable, и оно невидимо в `kubectl top`.

---

## Три класса QoS

QoS **вычисляется, а не декларируется**. kubelet вычисляет его при admission и записывает в
`status.qosClass`. Вы не можете задать его напрямую.

| Класс | Точные критерии |
|---|---|
| **Guaranteed** | Для **каждого** контейнера (включая init- и sidecar-контейнеры): у CPU и памяти **обоих** есть request **и** limit, и **request == limit** для обоих |
| **Burstable** | Не Guaranteed, но **хотя бы у одного** контейнера задан request или limit по CPU или памяти |
| **BestEffort** | **Ни у одного** контейнера в поде **нет никакого** request или limit, ни для какого ресурса |

```bash
$ kubectl get pods -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,QOS:.status.qosClass' | sort -k3
default  cache-0       BestEffort
shop     api-7d9-x2l   Burstable
payments ledger-0      Guaranteed
```

| Spec | QoS | Почему |
|---|---|---|
| `requests{cpu:1,mem:1Gi}` `limits{cpu:1,mem:1Gi}` | **Guaranteed** | Оба заданы, оба равны |
| `requests{cpu:1,mem:1Gi}` `limits{cpu:2,mem:1Gi}` | Burstable | CPU request ≠ limit |
| `requests{mem:1Gi}` `limits{mem:1Gi}` (нет CPU) | Burstable | CPU вообще отсутствует |
| только `limits{cpu:1,mem:1Gi}` | **Guaranteed** | kubelet **по умолчанию устанавливает requests := limits**, когда заданы только limits |
| 2 контейнера: один формы Guaranteed, другой без ничего | Burstable | QoS — свойство **уровня пода**; один несоответствующий контейнер понижает весь под |
| нигде ничего не задано | BestEffort | — |

### Последствия класса

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| `oom_score_adj` | **-997** | `1000 - (1000 × memRequest / nodeAllocatableMem)`, ограничено [3, 999] | **1000** |
| Порядок целей kernel OOM-killer'а | Последний | Средний, по соотношению request | **Первый** |
| Порядок eviction у kubelet | Последний | Средний, упорядочен по *использованию сверх request* | **Первый** |
| Родительский slice cgroup | `kubepods.slice` (верхний уровень) | `kubepods-burstable.slice` | `kubepods-besteffort.slice` |
| Право на эксклюзивные CPU (`cpuManagerPolicy: static`) | **Да**, если `requests.cpu` — целое число | Нет | Нет |
| Право на `memoryManagerPolicy: Static` / NUMA pinning | **Да** | Нет | Нет |
| Доли CPU, если request опущен | н/д | н/д | 2 (минимум) |

> **Ключевая мысль:** `oom_score_adj: -997` для Guaranteed-подов означает, что ядро убьёт почти
> *всё остальное на узле первым* — включая системные демоны с дефолтными значениями — прежде чем
> Guaranteed-контейнер. Это подлинное свойство надёжности, не косметическая метка, и это главный
> технический аргумент за `requests == limits` на сервисах tier-1.

**Подводный камень:** Задание только `limits` и пропуск `requests` молча производит **Guaranteed**-под
с `requests == limits`. Команды делают это, думая, что просто «ограничивают» нагрузку, и случайно
резервируют весь limit для целей планирования — контейнер с `limits.memory: 8Gi` и без request потребляет
8Gi планируемой ёмкости, даже если использует 200Mi. Это одна из самых дорогих отдельных
неправильных конфигураций в кластере.

---

## Лимиты CPU и CFS throttling

Лимит CPU реализуется как **CFS bandwidth control**: `quota` микросекунд времени CPU на `period`.
Период по умолчанию **100 мс** (`cpu.cfs_period_us`, `--cpu-cfs-quota-period` kubelet).

```
limits.cpu: 500m   →  cpu.max = "50000 100000"   (50 мс на окно 100 мс)
limits.cpu: 2      →  cpu.max = "200000 100000"  (200 мс на 100 мс — т.е. 2 CPU параллельно)
```

### Почему bursty-приложение throttle'ится при низкой средней утилизации

```
limits.cpu = 500m  →  50мс времени CPU на период 100мс
Запрос занимает 40мс CPU. Четыре запроса приходят одновременно, обслуживаются 4 потоками.

период n     ┌───────────────────────────────────────────────┐
  0–50мс     │ 4 потока работают параллельно, сжигая 4×12.5мс│  квота исчерпана в t=12.5мс
             │ = 50мс квоты за 12.5мс реального времени       │
 12.5–100мс  │ ████████ THROTTLED — все потоки заморожены ███│  87.5мс простоя
             └───────────────────────────────────────────────┘
периоды n+1, n+2 повторяются; в n+3 остаются 10мс (по 2.5мс на поток) → завершение в t=302.5мс

Задержка по настенным часам: 302.5мс для запросов, требующих по 40мс CPU (всего 160мс).
Средняя утилизация за четыре периода: 160мс использовано / 400мс доступно = 40%.

Дашборд говорит "40% от лимита CPU". Реальность: 262.5мс жёсткого простоя, задержка более 7x.
```

> **Ключевая мысль:** Throttling обусловлен **мгновенным параллелизмом внутри окна в 100 мс**,
> не средней утилизацией. Любой усреднённый дашборд покажет комфортное число, пока нагрузка
> заморожена большую часть каждого периода. Это самая часто неправильно диагностируемая проблема
> задержки в Kubernetes.

### Правильное измерение

```bash
# Внутри контейнера, cgroup v2:
$ cat /sys/fs/cgroup/cpu.stat
usage_usec 88213441
user_usec 71002110
system_usec 17211331
nr_periods 142881          # прошедшие периоды планирования
nr_throttled 51493         # периоды, в которых квота закончилась
throttled_usec 1811290455  # общее время заморозки: 1811 секунд
```

```promql
# Доля throttled — число, которое имеет значение. Алерт выше ~5%.
rate(container_cpu_cfs_throttled_periods_total{container!=""}[5m])
  /
rate(container_cpu_cfs_periods_total{container!=""}[5m])

# Абсолютное время простоя в секунду настенного времени
rate(container_cpu_cfs_throttled_seconds_total{container!=""}[5m])
```

### Способы смягчения, по рангу

| Способ смягчения | Эффект | Стоимость |
|---|---|---|
| **Полностью убрать лимит CPU** (оставить request) | Throttling никогда; shares всё равно обеспечивают справедливость под конкуренцией | Риск «шумного соседа»; разогнавшийся процесс может отобрать у со-арендаторов только *простаивающий* запас |
| **Поднять лимит** так, чтобы квота ≥ пиковый параллелизм × CPU на запрос | Throttling исчезает | Больший коэффициент overcommit |
| **`requests == limits`** (Guaranteed) | Throttling только при реальном превышении резервирования | Нулевой выигрыш от bin-packing; самая высокая стоимость |
| **Снизить параллелизм в приложении** (`GOMAXPROCS`, размер thread pool) под квоту | Работа сериализуется вместо всплесков | Ниже пиковая пропускная способность на под |
| **Короче период CFS** (`--cpu-cfs-quota-period=10ms`) | Более тонкая квота, короче простои | Флаг kubelet на весь узел; больше накладных расходов планировщика |

**Проблема осведомлённости рантайма о контейнере:** рантайм, который выбирает свой размер по числу
CPU **узла**, а не по квоте cgroup, запускает слишком много потоков: Go-сервис, собранный
тулчейном до 1.25, с `limits.cpu: 500m` на 64-ядерном узле запускает 64 P и почти сразу
исчерпывает квоту. Go 1.25+ и JDK 10+ читают CPU-лимит cgroup (не request). Исправления для
старых рантаймов: `automaxprocs` (Go), `-XX:ActiveProcessorCount` (Java) либо задание
`GOMAXPROCS` из лимита через downward API.

```yaml
env:
  - name: GOMAXPROCS
    valueFrom:
      resourceFieldRef:
        resource: limits.cpu      # округляет ВВЕРХ до ближайшего целого; 500m → 1
```

**Подводный камень:** Совет «уберите лимиты CPU» верен для латентно-чувствительных сервисов **и
опасен для multi-tenant кластеров**. Без лимитов единственное ограничение пода — `cpu.weight`,
который ничего не делает, когда у узла есть простаивающий CPU — так что разогнавшийся под может
потребить 100% запасной ёмкости, раздувая `node_load` и ухудшая всё через давление на кеш и глубину
run-queue, даже когда «честная доля» каждого пода формально соблюдена. Честная позиция: убирать
лимиты CPU для доверенных first-party латентно-чувствительных нагрузок, оставлять их для недоверенных
или batch-арендаторов.

---

## Лимиты памяти и асимметрия

> **Ключевая мысль:** **CPU сжимаем; память — нет.** Превышение лимита CPU стоит вам задержки.
> Превышение лимита памяти стоит вам процесса. Нет «throttling памяти» —
> единственный инструмент ядра — убить что-то.

```
RSS контейнера + page cache растёт к memory.max
        │
        ├─► ядро сначала пытается ВОССТАНОВИТЬ память внутри cgroup
        │     - сбросить чистый page cache (освободить)
        │     - записать грязные страницы на диск
        │     - своп, ЕСЛИ своп включён (NodeSwap, GA 1.34; по умолчанию `NoSwap`)
        │
        └─► восстановления недостаточно, чтобы освободить достаточно
              │
              ▼
          cgroup OOM killer срабатывает ВНУТРИ cgroup
          выбирает процесс с наивысшим oom_score в этом контейнере
              │
              ├── убит PID 1  →  контейнер выходит с 137, применяется restartPolicy
              │                    kubectl describe показывает:
              │                      Last State: Terminated
              │                      Reason: OOMKilled
              │                      Exit Code: 137
              │
              └── убит ДОЧЕРНИЙ процесс →  контейнер продолжает работать, деградированно, БЕЗ события Kubernetes
                                    (пресловутый «тихий OOM»)
```

### Отличие cgroup OOM от node OOM от eviction

| Симптом | Механизм | Доказательство |
|---|---|---|
| `Reason: OOMKilled`, exit 137, под остаётся на узле, счётчик рестартов растёт | **cgroup OOM** — контейнер превысил свой собственный `limits.memory` | `kubectl describe pod`; `dmesg` показывает `Memory cgroup out of memory` |
| Под `Failed`, `Reason: Evicted`, под **удалён с узла** и перепланирован | **eviction kubelet'ом** — *узел* пересёк порог памяти | `kubectl get events`; `Reason: Evicted`, сообщение цитирует `memory.available` |
| Случайные процессы умирают, включая системные демоны; узел может уйти в `NotReady` | **kernel OOM на уровне узла** — eviction kubelet'а не успевал | `dmesg`: `Out of memory: Killed process … (kubelet)`; `node_vmstat_oom_kill` |

```bash
$ kubectl describe pod ledger-0 -n payments | sed -n '/Last State/,/Ready/p'
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Sun, 29 Nov 2026 04:11:02 +0800
      Finished:     Sun, 29 Nov 2026 06:48:19 +0800
    Restart Count:  9

$ kubectl get --raw /api/v1/nodes/ip-10-20-33-7/proxy/metrics/cadvisor \
  | grep -E 'container_oom_events_total.*ledger'
container_oom_events_total{container="ledger",namespace="payments",pod="ledger-0"} 9
```

**Page cache засчитывается в `memory.max`.** Контейнер, выполняющий интенсивный файловый I/O,
накапливает page cache в своей cgroup. Ядро восстанавливает чистый кеш перед OOM-убийством, так что
это обычно безобидно — **но** `container_memory_working_set_bytes` (который kubelet использует для
решений eviction, и который равен `memory.current` минус *неактивный* файловый кеш) всё равно может
выглядеть тревожно, и контейнер с большим количеством *грязного* или *активного* кеша реально может
получить OOM.

```promql
# Метрика, на которую стоит алертить — совпадает с тем, что реально оценивает kubelet
container_memory_working_set_bytes{container!=""}
  / on(pod,container) group_left
container_spec_memory_limit_bytes{container!=""}  > 0.9
```

**Подводный камень:** `container_memory_usage_bytes` включает **весь** page cache и обычно в 2–3 раза
больше `working_set_bytes`. Дашборды, построенные на `usage_bytes`, показывают каждый I/O-интенсивный
под как постоянно близкий к своему лимиту и генерируют бесконечные ложные алерты. Всегда используйте
`working_set_bytes`.

---

## Node Allocatable — почему 16 ГиБ это не 16 ГиБ

```
┌─────────────────────────────────────────── Ёмкость узла: 16 ГиБ, 4 vCPU ──┐
│                                                                             │
│  ┌──────────────┐                                                           │
│  │ kube-reserved│  kubelet, container-рантайм, агенты узла                  │
│  │ 1 ГиБ / 200m │  --kube-reserved=cpu=200m,memory=1Gi,ephemeral-storage=1Gi│
│  └──────────────┘                                                           │
│  ┌──────────────┐                                                           │
│  │system-reserved│ sshd, systemd, journald, демоны ядра                     │
│  │ 512Mi / 100m │  --system-reserved=cpu=100m,memory=512Mi                  │
│  └──────────────┘                                                           │
│  ┌──────────────┐                                                           │
│  │ eviction-hard│  запас, который kubelet держит свободным; НИКОГДА не планируем│
│  │ 750Mi        │  --eviction-hard=memory.available<750Mi                   │
│  └──────────────┘                                                           │
│  ┌───────────────────────────────────────────────────────────────────────┐  │
│  │              ALLOCATABLE  =  13.38 ГиБ / 3.7 CPU                      │  │
│  │              …и DaemonSet'ы съедают из этого раньше ваших подов       │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘

allocatable = capacity − kube-reserved − system-reserved − eviction-hard
```

```bash
$ kubectl get node ip-10-20-33-7 -o jsonpath='{.status.capacity}{"\n"}{.status.allocatable}{"\n"}'
{"cpu":"4","ephemeral-storage":"104845292Ki","memory":"16373544Ki","pods":"58"}
{"cpu":"3700m","ephemeral-storage":"95551679124","memory":"14032680Ki","pods":"58"}
```

### Формулы резервирования управляемых облаков (это не догадки — они опубликованы)

**EKS** (`bootstrap.sh`, память):

```
память kube-reserved = 255Mi + 11Mi × max_pods
```
Для `m5.xlarge` (58 максимум подов): `255 + 638 = 893 МиБ`.

**EKS CPU** (многоуровневая, по общему vCPU):

```
6% от 1-го ядра + 1% от 2-го + 0.5% от 3-го–4-го + 0.25% от всего выше
4 vCPU → 60 + 10 + 5 + 5 = 80m
```

**GKE память** (многоуровневая, по общей памяти):

```
25% от первых 4 ГиБ + 20% от следующих 4 ГиБ + 10% от следующих 8 ГиБ
 + 6% от следующих 112 ГиБ + 2% выше 128 ГиБ
16 ГиБ → 1024 + 819 + 819 = 2662 МиБ   ← 16% узла, ушло
```

> **Ключевая мысль:** На маленьких узлах резервирование — это **большая доля** машины. GKE
> `e2-standard-2` (2 vCPU / 8 ГиБ) резервирует 1843 МиБ памяти (23%) плюс ~1.1 ГиБ порога eviction и
> DaemonSet'ов — оставляя заметно меньше 60% оплаченной вами RAM для ваших собственных подов.
> Это самый сильный арифметический аргумент за более крупные узлы; см.
> `kubernetes-cost-and-capacity-optimization.deep-dive.md`.

### `kubeReservedCgroup` — часть, которую пропускает большинство кластеров

`--kube-reserved` по умолчанию только **вычитает из allocatable**. Он **не** ничего не обеспечивает.
Только с `--kube-reserved-cgroup=/system.slice/kubelet.service` и
`--enforce-node-allocatable=pods,kube-reserved,system-reserved` kubelet реально создаёт cgroup,
ограничивающие эти slice'ы.

| Значение `--enforce-node-allocatable` | Эффект |
|---|---|
| `pods` (дефолт) | `kubepods.slice` ограничен allocatable. Системные демоны не ограничены |
| `pods,kube-reserved` | Также ограничивает cgroup kubelet/рантайма — kubelet может быть OOM-убит своим собственным лимитом |
| `""` | Ничего не обеспечивается; allocatable — чисто справочная арифметика |

**Подводный камень:** При дефолтном обеспечении только `pods` протекающий системный демон
(скажем, log shipper, установленный через AMI, а не как DaemonSet) потребляет память, которая была
*учтена* как system-reserved, но не *ограничена* им. Он съедает запас eviction, kubelet начинает
выселять **поды**, которые хорошо укладываются в свои requests, и вся диагностика указывает на
невинные поды. `node_memory_MemAvailable_bytes` минус сумма working set'ов подов — проверка, которая
это вскрывает.

---

## Eviction

kubelet опрашивает сигналы eviction каждый `--housekeeping-interval` (10с) и действует по порогам.

### Сигналы

| Сигнал | Вычисляется как |
|---|---|
| `memory.available` | `ёмкость узла − working_set корневой cgroup` (**не** `/proc/meminfo` MemFree) |
| `nodefs.available` | Свободные байты на файловой системе, поддерживающей `--root-dir` (emptyDir, логи, writable-слои) |
| `nodefs.inodesFree` | Свободные inode на этой файловой системе |
| `imagefs.available` | Свободные байты на файловой системе образов/слоёв контейнеров (если отдельная) |
| `imagefs.inodesFree` | Свободные inode там |
| `pid.available` | Свободные PID на узле |

### Hard vs soft

| | **Hard** | **Soft** |
|---|---|---|
| Флаг | `--eviction-hard` | `--eviction-soft` + `--eviction-soft-grace-period` |
| Grace period перед действием | **Нет** | Порог должен удерживаться в течение grace period |
| Grace period завершения пода | **0 секунд — немедленный SIGKILL** | `min(pod.terminationGracePeriodSeconds, --eviction-max-pod-grace-period)` |
| По умолчанию | `memory.available<100Mi`, `nodefs.available<10%`, `imagefs.available<15%`, `nodefs.inodesFree<5%` | по умолчанию ничего не настроено |

```yaml
# KubeletConfiguration — разумная для production пара уровней
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
evictionHard:
  memory.available:  "750Mi"
  nodefs.available:  "10%"
  nodefs.inodesFree: "5%"
  imagefs.available: "15%"
evictionSoft:
  memory.available:  "1.5Gi"
  nodefs.available:  "15%"
evictionSoftGracePeriod:
  memory.available:  "2m"
  nodefs.available:  "2m"
evictionMaxPodGracePeriod: 60
evictionPressureTransitionPeriod: "5m"   # защита от флаппинга на NodeCondition
```

### Порядок eviction — точный алгоритм

Для давления **памяти** kubelet ранжирует поды, по порядку:

1. **Превышает ли использование памяти пода его `requests.memory`.** Поды под своим request
   сортируются *после* (т.е. защищены от) подов над ним, независимо от QoS.
2. **Priority пода** (`priorityClassName` → `spec.priority`), по возрастанию — под с более низким
   приоритетом выселяется первым.
3. **Использование памяти *сверх* request**, по убыванию — наибольшее превышение идёт первым.

```
Узел под давлением памяти. Кандидаты:

под        QoS         request  использование  сверх-request  priority
────────────────────────────────────────────────────────────────
cache-0    BestEffort    0Mi    1400Mi    +1400Mi         0     ← выселен 1-м
batch-9    Burstable   512Mi     900Mi     +388Mi         0     ← выселен 2-м
api-3      Burstable   512Mi     780Mi     +268Mi      1000     ← выше приоритет, 3-й
ledger-0   Guaranteed    2Gi     1.9Gi        0 (под)     2000   ← защищён
```

> **Ключевая мысль:** Класс QoS не появляется *явно* в ранжировании — он вытекает из критерия 1.
> У BestEffort-подов `requests.memory: 0`, так что **любое** использование — это «сверх request», и
> они автоматически сортируются первыми. Guaranteed-под никогда не может превысить свой request,
> не ударившись сначала в свой собственный `memory.max` и не будучи cgroup-OOM-убитым, так что он
> никогда не доходит до критерия 3.

### Условия узла и taint'ы

```bash
$ kubectl get node ip-10-20-33-7 -o jsonpath='{range .status.conditions[*]}{.type}={.status} {end}'
MemoryPressure=True DiskPressure=False PIDPressure=False Ready=True
```

| Условие | Автоматически применённый taint | Эффект для планировщика |
|---|---|---|
| `MemoryPressure=True` | `node.kubernetes.io/memory-pressure:NoSchedule` | **BestEffort-поды** сюда не планируются |
| `DiskPressure=True` | `node.kubernetes.io/disk-pressure:NoSchedule` | **Новые поды** не планируются; kubelet также выполняет сборку мусора образов |
| `PIDPressure=True` | `node.kubernetes.io/pid-pressure:NoSchedule` | Новые поды не планируются |

**Подводный камень:** Выселенные поды **не удаляются**. Они остаются объектами `Failed` со
`status.reason: Evicted` навсегда, накапливаясь до срабатывания `--terminated-pod-gc-threshold`
(дефолт 12 500 по всему кластеру). Узел с хроническим циклом eviction производит тысячи Failed-подов,
раздувающих etcd и делающих `kubectl get pods` непригодным для использования. Очищайте их явно:

```bash
kubectl get pods -A --field-selector=status.phase=Failed -o json \
 | jq -r '.items[] | select(.status.reason=="Evicted") | "\(.metadata.namespace) \(.metadata.name)"' \
 | while read ns p; do kubectl delete pod -n "$ns" "$p" --wait=false; done
```

---

## LimitRange и ResourceQuota

Две разные точки обеспечения, часто путаемые.

| | **LimitRange** | **ResourceQuota** |
|---|---|---|
| Область | **На каждый объект** (под / контейнер / PVC) | **Агрегат по namespace** |
| Может задавать дефолты | **Да** (`default`, `defaultRequest`) | Нет |
| Может отклонить | Да, при нарушении min/max | Да, если был бы превышен итог по namespace |
| Типичное применение | «Ни один контейнер не может запросить больше 4 CPU»; «незаданные requests по умолчанию 100m» | «У этой команды 40 CPU всего» |

```yaml
apiVersion: v1
kind: LimitRange
metadata: { name: defaults, namespace: shop }
spec:
  limits:
    - type: Container
      default:            { cpu: 500m, memory: 512Mi }   # → limits, если не задано
      defaultRequest:     { cpu: 100m, memory: 128Mi }   # → requests, если не задано
      min:                { cpu: 10m,  memory: 32Mi }
      max:                { cpu: "4",  memory: 8Gi }
      maxLimitRequestRatio: { cpu: 10, memory: 4 }       # limit может быть максимум в 10× больше request
    - type: PersistentVolumeClaim
      min: { storage: 1Gi }
      max: { storage: 1Ti }
```

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: shop-quota, namespace: shop }
spec:
  hard:
    requests.cpu: "40"
    requests.memory: 80Gi
    limits.cpu: "80"
    limits.memory: 160Gi
    requests.storage: 2Ti
    persistentvolumeclaims: "50"
    count/deployments.apps: "60"
    services.loadbalancers: "2"        # ← контроль стоимости: каждый LB — строка в облачном счёте
    pods: "400"
---
# Ограниченная квота: ограничить, что может потребить низкоприоритетный уровень
apiVersion: v1
kind: ResourceQuota
metadata: { name: shop-batch-quota, namespace: shop }
spec:
  hard:
    requests.cpu: "10"
  scopeSelector:
    matchExpressions:
      - operator: In
        scopeName: PriorityClass
        values: ["batch-low"]
```

> **Ключевая мысль:** Как только ResourceQuota в namespace ограничивает `requests.cpu`, **каждый под
> в этом namespace должен задать request CPU**, иначе он отклоняется напрямую:
> `must specify requests.cpu`. Именно поэтому LimitRange и ResourceQuota разворачиваются вместе —
> LimitRange поставляет дефолты, чтобы существующие манифесты не сломались в момент применения квоты.

```
Error from server (Forbidden): error when creating "job.yaml":
pods "nightly-etl-" is forbidden: failed quota: shop-quota:
must specify limits.memory,requests.memory
```

**Подводный камень:** ResourceQuota оценивается **после** мутирующего admission. Sidecar
service mesh, внедрённый при admission, засчитывается в квоту namespace, так что namespace,
рассчитанный точно под свои нагрузки, начнёт отклонять поды в день включения mesh — с ошибкой,
называющей квоту, а не инжектор. Заложите накладные расходы sidecar (дефолт Istio: 100m/128Mi на
под) в каждую квоту перед включением инъекции.

---

## PriorityClass и Preemption

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: tier-1 }
value: 1000000
globalDefault: false
preemptionPolicy: PreemptLowerPriority     # или Never
description: "Customer-facing revenue path"
```

| Встроенный класс | Значение | Примечание |
|---|---|---|
| `system-cluster-critical` | 2000000000 | Аддоны control plane |
| `system-node-critical` | 2000001000 | Наивысший; CNI, kube-proxy, плагины узла CSI |

- **Планирование:** ожидающие поды с более высоким приоритетом размещаются раньше в очереди планирования.
- **Preemption:** если под с высоким приоритетом не может быть запланирован, планировщик ищет узел,
  где выселение подов с более низким приоритетом освободило бы место, и удаляет их (уважая PDB *как
  предпочтение*, не как жёсткое ограничение).
- **`preemptionPolicy: Never`** — под всё ещё получает приоритет в очереди, но никого не выселяет.
  Это правильная настройка для большинства «важной» batch-работы.
- Priority также участвует в ранжировании eviction (критерий 2 выше), делая его **двухцелевым**
  рычагом.

См. `kubernetes-scheduler-internals.deep-dive.md` про алгоритм выбора жертв preemption и механизм
номинации.

**Подводный камень:** `globalDefault: true` на PriorityClass применяется к каждому поду, **созданному
после этого**, не называющему класс явно — существующие поды сохраняют priority 0. Кластер в итоге
получает две популяции с разными приоритетами без семантической причины, и старые выселяются первыми.
Если вы задаёте глобальный дефолт, передеплойте всё.

---

## Разобранный пример: Eviction на узле, который выглядит полупустым

**Алерт.** `KubePodEvicted` срабатывает на `ip-10-20-41-88`, 11 подов выселено за 20 минут. Дежурный
инженер проверяет узел и видит явно обильную свободную память.

### Шаг 1 — Запутывающее наблюдение

```bash
$ kubectl describe node ip-10-20-41-88 | sed -n '/Conditions:/,/Addresses:/p'
Conditions:
  Type             Status  LastTransitionTime  Reason                 Message
  MemoryPressure   True    2026-11-29 05:41    KubeletHasInsufficientMemory  kubelet has insufficient memory available
  DiskPressure     False   ...
  Ready            True    ...

$ kubectl debug node/ip-10-20-41-88 -it --image=busybox -- free -m
              total        used        free      shared  buff/cache   available
Mem:          15993       12763          40          18        3190        2900
```

**`free` сообщает 2.8 ГиБ available. kubelet говорит MemoryPressure.** Оба правы.

### Шаг 2 — Арифметика allocatable

```bash
$ kubectl get node ip-10-20-41-88 -o json | jq '{cap:.status.capacity, alloc:.status.allocatable}'
{
  "cap":   { "cpu": "4", "memory": "16376952Ki", "pods": "58" },
  "alloc": { "cpu": "3920m", "memory": "15360120Ki", "pods": "58" }
}
```

| Строка | МиБ | Примечание |
|---|---|---|
| Ёмкость узла | **15,993** | `m5.xlarge`, номинальных 16 ГиБ |
| − память `kube-reserved` | −893 | Формула EKS: `255 + 11 × 58` |
| − память `system-reserved` | −0 | **не настроено на этом AMI** |
| − `eviction-hard` `memory.available<100Mi` | −100 | дефолт EKS, никогда не поднимался |
| **= allocatable** | **15,000** | совпадает с `15360120Ki` |

Порог уже вычтен из allocatable: kubelet выселяет, когда working set узла превысит **15,993 − 100 = 15,893 МиБ**.

### Шаг 3 — Где реально находится память

```bash
$ kubectl get pods -A --field-selector spec.nodeName=ip-10-20-41-88 \
    -o custom-columns='NS:.metadata.namespace,POD:.metadata.name,QOS:.status.qosClass,REQ:.spec.containers[*].resources.requests.memory'
NS             POD                       QOS          REQ
shop           api-5f7c8-{a..f}          Burstable    512Mi   (×6)
observability  loki-ingester-2           Burstable    2Gi
observability  vector-xk22               Burstable    256Mi
data           spark-exec-{1..4}         BestEffort   <none>  (×4)
kube-system    aws-node-9kq2             Burstable    10Mi
kube-system    kube-proxy-ttl8           Burstable    100Mi
...
```

```bash
$ kubectl top pods -A --sort-by=memory | head -8
NAMESPACE       NAME                 CPU    MEMORY
data            spark-exec-3         940m   2512Mi
observability   loki-ingester-2      310m   2402Mi
data            spark-exec-1         880m   2298Mi
data            spark-exec-4         770m   1886Mi
data            spark-exec-2         610m   1555Mi
shop            api-5f7c8-a          120m    604Mi
```

### Шаг 4 — Полная числовая разбивка

| Потребитель | Запрошено | Фактический working set | Сверх-request |
|---|---|---|---|
| 4 × `spark-exec` (**BestEffort**, без requests) | **0 МиБ** | **8,251 МиБ** | **+8,251** |
| `loki-ingester-2` (Burstable, 2Gi) | 2,048 | 2,402 | +354 |
| 6 × `shop/api` (Burstable, 512Mi) | 3,072 | 3,510 | +438 |
| DaemonSet'ы (`aws-node`, `kube-proxy`, `vector`, узловой CSI) | 466 | 610 | +144 |
| **Итого по подам** | **5,586 МиБ** | **14,773 МиБ** | **+9,187** |
| kube-reserved (kubelet + containerd, *не обеспечивается*) | 893 | 1,140 | +247 |

```
Взгляд планировщика:   5,586 МиБ запрошено из 15,000 МиБ allocatable  =  37% заполнено
                    → "этот узел наполовину пуст, планируй сюда больше"

Взгляд kubelet:     working set узла ≈ 15,913 МиБ  vs  порог 15,893 МиБ
                    → MemoryPressure=True, начать выселение
```

### Шаг 5 — Почему `free` противоречил

`free` сообщил 3,190 МиБ в `buff/cache` и 2,900 "available". kubelet **не** использует
`MemAvailable`. Его сигнал `memory.available`:

```
memory.available = ёмкость узла − working_set корневой cgroup
working_set      = memory.current − inactive_file
```

Из 3,190 МиБ page cache только **неактивная** часть вычитается. Исполнители Spark активно
перечитывали директорию shuffle spill на локальном диске, удерживая ~3.1 ГиБ этого кеша
**активным**. Активный файловый кеш полностью засчитывается в working set.

```bash
$ kubectl debug node/ip-10-20-41-88 -it --image=busybox -- \
    grep -E '^(inactive_file|active_file) ' /sys/fs/cgroup/memory.stat
active_file   3284140032     # 3132 МиБ — засчитывается ПРОТИВ порога eviction
inactive_file   41943040     #   40 МиБ — исключено
```

Итак: «available» у `free` (2,900 МиБ) учитывает восстанавливаемый кеш. `memory.available`
у kubelet (~80 МиБ) учитывает только неактивный кеш. **3.1 ГиБ активного page cache — это почти всё
расхождение.**

### Шаг 6 — Первопричина, сформулированная точно

Три усиливающих друг друга дефекта, ни один из которых не «узел слишком мал»:

1. **Исполнители Spark — BestEffort.** Без request по памяти они вносят **ноль** в арифметику
   bin-packing планировщика, потребляя 8.1 ГиБ — 52% узла. Планировщик верил, что узел заполнен
   на 37%, и продолжал размещать на него поды.
2. **`system-reserved` не задан, а `kube-reserved` не обеспечивается.** containerd + kubelet
   использовали 1,140 МиБ против допуска в 893 МиБ, без какого-либо ограничения cgroup, чтобы их
   остановить. Превышение в 247 МиБ вышло прямо из запаса eviction.
3. **`eviction-hard: memory.available<100Mi` слишком тесен для узла в 16 ГиБ.** 100 МиБ —
   это 0.6% ёмкости — меньше working set'а, который может выделить один контейнер между двумя
   10-секундными опросами housekeeping. У kubelet не было времени на корректное выселение, прежде
   чем узел приблизился к kernel OOM.

### Шаг 7 — Исправление, в порядке приоритета

```yaml
# 1. BestEffort — первопричина. Дайте исполнителям Spark реальные requests.
#    (Spark на K8s: spark.kubernetes.executor.request.memory)
resources:
  requests: { cpu: 800m, memory: 3Gi }
  limits:   { memory: 3584Mi }        # limit > request: Burstable, ограниченный радиус поражения
```

```yaml
# 2. Сделайте namespace структурно неспособным производить BestEffort-поды.
apiVersion: v1
kind: LimitRange
metadata: { name: no-besteffort, namespace: data }
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 200m, memory: 512Mi }
      default:        { cpu: "2",  memory: 4Gi }
      min:            { memory: 64Mi }
```

```yaml
# 3. Реалистичные резервирования и реальный уровень eviction (KubeletConfiguration / nodeadm)
systemReserved: { cpu: 100m, memory: 512Mi, ephemeral-storage: 1Gi }
kubeReserved:   { cpu: 200m, memory: 1Gi,   ephemeral-storage: 2Gi }
enforceNodeAllocatable: ["pods", "kube-reserved", "system-reserved"]
kubeReservedCgroup:   "/runtime.slice"
systemReservedCgroup: "/system.slice"
evictionSoft:            { memory.available: "1.5Gi" }
evictionSoftGracePeriod: { memory.available: "90s"  }
evictionHard:            { memory.available: "750Mi" }
evictionMaxPodGracePeriod: 60
```

Новый allocatable: `15,993 − 1,024 − 512 − 750 = 13,707 МиБ` — **на 1,293 МиБ меньше планируемой
ёмкости, чем раньше**, что является честным числом и целью упражнения.

### Шаг 8 — Проверка

```bash
$ kubectl get node ip-10-20-41-88 -o jsonpath='{.status.allocatable.memory}{"\n"}'
14035968Ki        # ≈ 13,707 МиБ

$ kubectl get events -A --field-selector reason=Evicted --sort-by=.lastTimestamp | tail -3
# (нет событий за последние 24ч)

# Запрошенное vs использованное теперь рассказывают одну и ту же историю
$ kubectl describe node ip-10-20-41-88 | grep -A4 'Allocated resources'
Allocated resources:
  Resource           Requests      Limits
  cpu                3450m (88%)   7200m (183%)
  memory             12800Mi (93%) 17408Mi (127%)
```

Запрошенная память теперь составляет **93%** от allocatable, совпадая с ~95%, реально
используемыми. Планировщик и реальность наконец согласны.

> **Ключевая мысль, обобщённо:** Инцидент eviction на узле, который «выглядит пустым», почти
> всегда — **BestEffort или сильно недо-запрошенные поды** — они невидимы для арифметики планировщика
> и полностью видимы для ядра. Диагностика, которая мгновенно это вскрывает — сравнение
> `kubectl describe node | grep Allocated` (requests) с `kubectl top node` (фактическое). Большой
> разрыв в *неправильном* направлении — фактическое ≫ запрошенного — означает, что планировщик
> летит вслепую, и никакое количество добавленных узлов это не исправит, потому что новые узлы будут
> заполнены неправильно тем же образом.

**Подводный камень:** Повышение `evictionHard` снижает планируемую ёмкость, так что непосредственный
эффект исправления — **поды становятся непланируемыми**, пока autoscaler не добавит узлы.
Раскатывайте это изменение по node pool постепенно (новый launch template, drain-and-replace), а
не переключайте конфигурацию kubelet по всему флоту сразу, иначе вы обменяете инцидент eviction на
инцидент pending-подов.
