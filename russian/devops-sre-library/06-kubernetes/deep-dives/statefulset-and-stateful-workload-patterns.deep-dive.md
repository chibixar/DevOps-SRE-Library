# Deep Dive: StatefulSet и паттерны stateful-нагрузок

> **Область охвата:** что гарантирует StatefulSet и как его контроллер это обеспечивает — стабильная
> идентичность, DNS через headless Service, упорядоченное и параллельное управление подами, хранилище
> на реплику и его сохранение, стратегии обновления (partition, OnDelete, maxUnavailable), семантика
> «не более одного» при сбое узла, безопасное для кворума нарушение, паттерны bootstrap'а и когда
> оператор должен заменить сырой StatefulSet. Обзор уровня 1: `../kubernetes.md`. См. также:
> `kubernetes-storage-csi-internals.deep-dive.md` (attach/mount, топология),
> `custom-resource-definitions-and-operators.deep-dive.md` (операторы),
> `kubernetes-backup-and-dr-velero.deep-dive.md` (снапшоты томов),
> `kubernetes-upgrade-strategies.deep-dive.md` (дренаж и PDB),
> `../../12-databases-storage/deep-dives/replication-consistency-cap-theorem.deep-dive.md`,
> `../../24-postgresql/deep-dives/postgresql-replication-and-failover.deep-dive.md`,
> `../../23-kafka/deep-dives/partition-reassignment-and-rebalancing-ops.deep-dive.md`.

## Оглавление

- [Что гарантирует StatefulSet](#что-гарантирует-statefulset)
- [Стабильная сетевая идентичность и headless Service](#стабильная-сетевая-идентичность-и-headless-service)
- [Упорядоченное создание и завершение](#упорядоченное-создание-и-завершение)
- [Внутреннее устройство контроллера и ревизии](#внутреннее-устройство-контроллера-и-ревизии)
- [Хранилище на реплику](#хранилище-на-реплику)
- [Сохранение PVC и подводный камень scale-down](#сохранение-pvc-и-подводный-камень-scale-down)
- [Изменение размера томов](#изменение-размера-томов)
- [Стратегии обновления](#стратегии-обновления)
- [Rolling-обновления на основе partition](#rolling-обновления-на-основе-partition)
- [Разобранный пример rolling-обновление, вызывающее потерю кворума](#разобранный-пример-rolling-обновление-вызывающее-потерю-кворума)
- [Сбой узла и семантика «не более одного»](#сбой-узла-и-семантика-не-более-одного)
- [Математика кворума и бюджеты нарушений](#математика-кворума-и-бюджеты-нарушений)
- [Паттерны bootstrap'а и обнаружения пиров](#паттерны-bootstrapа-и-обнаружения-пиров)
- [StatefulSet vs оператор](#statefulset-vs-оператор)
- [Разобранный пример время rollout'а и стоимость осиротевшего хранилища](#разобранный-пример-время-rolloutа-и-стоимость-осиротевшего-хранилища)
- [Режимы сбоя и как их отлаживать](#режимы-сбоя-и-как-их-отлаживать)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Что гарантирует StatefulSet

| Свойство | StatefulSet | Deployment |
|---|---|---|
| Имена подов | `<sts>-0 … <sts>-(N-1)`, стабильны при переназначении | Случайный суффикс, новый каждый раз |
| DNS на под | `<pod>.<svc>.<ns>.svc.cluster.local` через headless Service | Отсутствует |
| Хранилище | Один PVC на ординал из `volumeClaimTemplates`, переподключается к тому же ординалу | Общий PVC или отсутствует |
| Порядок старта/остановки | Упорядочен по умолчанию (`OrderedReady`) | Неупорядочен |
| Порядок rollout'а | Самый высокий ординал → 0, по одному | Surge/недоступность по любым подам |
| Уникальность идентичности | **Не более одного** пода на ординал одновременно | Surge создаёт дополнительные поды |
| Консистентность приложения | **Не обеспечивается** — репликация, failover, кворум — забота приложения | — |

```
 StatefulSet "pg" (replicas: 3, serviceName: pg-headless)
   ├── pg-0 ── PVC data-pg-0 ── PV (зона a)   DNS pg-0.pg-headless.db.svc.cluster.local
   ├── pg-1 ── PVC data-pg-1 ── PV (зона b)   DNS pg-1.pg-headless.db.svc.cluster.local
   └── pg-2 ── PVC data-pg-2 ── PV (зона c)   DNS pg-2.pg-headless.db.svc.cluster.local
```

> **Ключевая мысль:** StatefulSet даёт *стабильную идентичность и хранилище*, но не *корректное
> состояние*. Он с радостью перезапустит primary как primary на устаревших данных — кто есть primary —
> решение приложения или оператора.

**Подводный камень:** ординал 0 не особенный для Kubernetes. Топологии, предполагающие, что
`pod-0` — primary, ломаются после первого failover'а, если приложение или оператор не отслеживают
реального primary.

---

## Стабильная сетевая идентичность и headless Service

```yaml
apiVersion: v1
kind: Service
metadata: { name: postgres-headless, namespace: team-a }
spec:
  clusterIP: None                     # headless: нет VIP, нет балансировки kube-proxy
  publishNotReadyAddresses: true      # публиковать DNS для подов до того, как они Ready (обнаружение пиров)
  selector: { app: postgres }
  ports: [{ name: pg, port: 5432 }]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: postgres, namespace: team-a }
spec:
  serviceName: postgres-headless      # должен существовать; StatefulSet его не создаёт
  replicas: 3
  selector: { matchLabels: { app: postgres } }
  template:
    metadata: { labels: { app: postgres } }
    spec:
      containers:
        - name: pg
          image: postgres:16.4
```

| Запрос | Service ClusterIP | Headless Service |
|---|---|---|
| `postgres.team-a.svc` | Один VIP; kube-proxy выбирает бэкенд на соединение | A-записи для **каждого** готового IP пода |
| `postgres-0.postgres-headless.team-a.svc` | Не существует | IP `postgres-0` |
| SRV `_pg._tcp.postgres-headless.team-a.svc` | Порт VIP | По одной SRV-записи на под с его hostname |

- **Имя хоста на под** — под получает `spec.hostname=<pod>` и `spec.subdomain=<serviceName>`;
  CoreDNS синтезирует запись на под из EndpointSlice.
- **Почему это важно** — реплика, подключающаяся конкретно к primary, брокеры Kafka, объявляющие
  собственный адрес, пиры etcd/ZooKeeper в статическом списке участников: всем нужна адресуемость
  конкретного члена, которую скрывает VIP.
- **Метки пода** — `statefulset.kubernetes.io/pod-name: postgres-0` (выбрать один под Service'ом
  на под), и `apps.kubernetes.io/pod-index: "0"` (beta 1.28, GA 1.32).

```bash
kubectl run -n team-a dns-test --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup postgres-0.postgres-headless.team-a.svc.cluster.local
kubectl get endpointslices -n team-a -l kubernetes.io/service-name=postgres-headless -o wide
```

**Подводный камень:** без `publishNotReadyAddresses: true` DNS-имя пода не существует, пока он не
Ready — но многим кластеризованным системам нужны резолвящиеся пиры, *чтобы стать* Ready. Резолвер
тогда кеширует NXDOMAIN (дефолтный CoreDNS `cache 30` ограничивает это 30 с), так что bootstrap
стопорится шагами по 30 секунд.

---

## Упорядоченное создание и завершение

```bash
kubectl get pods -l app=postgres -w
# postgres-0   0/1   ContainerCreating
# postgres-0   1/1   Running
# postgres-1   0/1   ContainerCreating   <- только после того, как postgres-0 стал Running И Ready
# postgres-1   1/1   Running
# postgres-2   0/1   ContainerCreating
```

| `podManagementPolicy` | Scale up | Scale down | Rolling update |
|---|---|---|---|
| `OrderedReady` (дефолт) | 0 → N-1, каждый ждёт предшественника Running + Ready | N-1 → 0, по одному, каждый полностью завершается до следующего | Упорядочен (не зависит от политики) |
| `Parallel` | Все сразу | Все сразу | По-прежнему упорядочен сверху вниз |

- **Почему упорядочено** — присоединение к набору реплик или кворуму часто требует полностью
  инициализированного предшественника (реплике нужен работающий primary для базового бэкапа).
- **Почему обратный порядок при scale-down** — кворумная система уменьшается по одному члену,
  никогда не теряя кворум из-за одновременного ухода нескольких участников.
- **Блокированное масштабирование** — под `OrderedReady`, если любой под не Running и Ready,
  контроллер останавливает создание или удаление дальнейших подов, пока не восстановится.
- **`spec.ordinals.start`** (GA 1.31) — начать нумерацию со значения, отличного от 0; используется для
  разделения или миграции StatefulSet между кластерами/namespace'ами по ординалам.

**Подводный камень:** `Parallel` убирает свойство безопасности, ради которого существуют
StatefulSet'ы — используйте его только для независимых шардов, которым нужны стабильные имена, но
не последовательное присоединение (например, воркеры на ординал). Применение его к кворумной системе
позволяет scale-down удалить сразу нескольких избирателей.

---

## Внутреннее устройство контроллера и ревизии

```
 Согласование контроллера StatefulSet (на каждый StatefulSet):
    1. вычислить updateRevision = hash(spec.template)   (без volumeClaimTemplates)
      сохранить как ControllerRevision <sts>-<hash>
   2. для каждого ординала 0..replicas-1:
        отсутствующий под -> создать (если OrderedReady: только если все более низкие ординалы Running+Ready)
        упавший под       -> удалить и пересоздать (то же имя, тот же PVC)
   3. для каждого ординала >= replicas (scale down, сначала самый высокий): удалить
   4. rolling update: выбрать самый высокий ординал >= partition, чья ревизия != updateRevision,
        удалить его, подождать замену Running+Ready (+ minReadySeconds), повторить
   5. статус: currentRevision, updateRevision, readyReplicas, updatedReplicas, availableReplicas
```

```bash
kubectl get sts postgres -o jsonpath='{.status.currentRevision}{"  "}{.status.updateRevision}{"\n"}'
kubectl get controllerrevisions -l app=postgres
kubectl get pods -l app=postgres -L controller-revision-hash
kubectl rollout history sts/postgres
kubectl rollout status sts/postgres --timeout=20m
```

| Поле статуса | Значение |
|---|---|
| `currentRevision` | Ревизия подов, считающихся текущими (ординалы ниже partition / ещё не обновлены) |
| `updateRevision` | Ревизия последнего шаблона |
| `updatedReplicas` | Поды на `updateRevision` |
| `availableReplicas` | Готовы минимум `minReadySeconds` (GA 1.25) |

**Подводный камень:** `currentRevision == updateRevision` только после того, как *каждый* под
обновлён — с заданным `partition` они остаются разными бесконечно, и `kubectl rollout status`
никогда не завершается.

---

## Хранилище на реплику

```yaml
spec:
  volumeClaimTemplates:
    - metadata: { name: data }
      spec:
        accessModes: ["ReadWriteOnce"]
        storageClassName: gp3-wffc
        resources: { requests: { storage: 100Gi } }
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: gp3-wffc }
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer   # провижинить в зоне, куда запланирован под
allowVolumeExpansion: true
reclaimPolicy: Retain                      # PV переживает удаление PVC — сохранность данных для stateful-наборов
parameters: { type: gp3 }
```

- **Именование PVC** — `<имя-шаблона>-<sts>-<ординал>` → `data-postgres-0`. Пересоздание
  StatefulSet с тем же именем переиспользует существующие PVC.
- **Привязка к топологии** — зональный том (EBS, PD) привязывает свой ординал к этой зоне навсегда.
  PV несёт `nodeAffinity` на `topology.kubernetes.io/zone`; планировщик должен разместить под там.
- **Распределение** — используйте `topologySpreadConstraints` по зоне при первом создании; после
  этого размещение диктуют тома.

```yaml
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector: { matchLabels: { app: postgres } }
```

- **`fsGroup` на больших томах** — kubelet рекурсивно делает chown тома при каждом монтировании; на
  миллионах файлов это задерживает старт на минуты. Задайте `fsGroupChangePolicy: OnRootMismatch`.

**Подводный камень:** `volumeBindingMode: Immediate` провижинит том до планирования, в произвольной
зоне — под тогда может стать непланируемым (`volume node affinity conflict`), если в этой зоне нет
ёмкости или ограничение распределения указывает в другое место.

---

## Сохранение PVC и подводный камень scale-down

По умолчанию **scale-down не удаляет PVC ушедших ординалов** — намеренно: scale-down может быть
временным, а данные могут нуждаться в осмотре.

```bash
kubectl scale statefulset postgres --replicas=1
kubectl get pvc
# data-postgres-0   Bound
# data-postgres-1   Bound    <- всё ещё провижинен и оплачивается; пода нет
# data-postgres-2   Bound
```

- **Scale обратно вверх** — `postgres-1` переподключается к **исходному** PVC со своими старыми
  данными — не к пустому тому. Для реплики базы данных эти данные могут быть устаревшими на недели.
- **Явная политика** (`persistentVolumeClaimRetentionPolicy`: beta и включена по умолчанию с 1.27, GA 1.32):

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain     # StatefulSet удалён: сохранить PVC (дефолт)
    whenScaled: Delete      # масштабирован вниз: удалить PVC убранных ординалов после завершения их подов
```

| `whenDeleted` / `whenScaled` | Случай применения |
|---|---|
| `Retain` / `Retain` (дефолт) | Базы данных — никогда не терять данные неявно |
| `Retain` / `Delete` | Кеши/брокеры, где повторно добавленный член должен стартовать с чистого листа |
| `Delete` / `Delete` | Эфемерные тестовые кластеры |
| `Delete` / `Retain` | Редко — сохранять данные при временных scale-down, убирать при teardown |

- **Взаимодействие с `reclaimPolicy`** — `Delete` здесь убирает **PVC**; уничтожается ли облачный диск,
  зависит от `reclaimPolicy` PV (`Delete` уничтожает, `Retain` сохраняет PV в `Released`).

**Подводный камень:** реплика, повторно добавленная на сохранённый PVC с устаревшими данными, может
присоединиться с расходящейся историей (рассинхронизация timeline у Postgres, усечение лога Kafka) —
решайте для каждой системы, должен ли возвращающийся член быть сначала очищен.

---

## Изменение размера томов

`volumeClaimTemplates` **неизменяем** на существующем StatefulSet (работа upstream над разрешением
изменения шаблона хранилища продолжается; проверьте release notes для вашей версии).

```bash
# 1. StorageClass должна разрешать расширение
kubectl get sc gp3-wffc -o jsonpath='{.allowVolumeExpansion}'           # true

# 2. Расширить каждый PVC (онлайн-расширение поддерживается EBS CSI и большинством облачных дисков)
for i in 0 1 2; do
  kubectl patch pvc data-postgres-$i -p '{"spec":{"resources":{"requests":{"storage":"200Gi"}}}}'
done
kubectl get pvc -l app=postgres -o custom-columns='N:.metadata.name,REQ:.spec.resources.requests.storage,CAP:.status.capacity.storage'

# 3. Пересоздать объект StatefulSet с новым шаблоном, сохранив поды и PVC
kubectl delete sts postgres --cascade=orphan
kubectl apply -f postgres-sts.yaml       # шаблон теперь говорит 200Gi; поды переусыновлены по меткам
```

| Шаг | Сбой | Отладка |
|---|---|---|
| Патч PVC | `forbidden: only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize` | `allowVolumeExpansion` StorageClass |
| Расширение контроллером | Условие PVC `Resizing` застряло | Логи sidecar'а resizer'а CSI |
| Расширение файловой системы | `FileSystemResizePending` | Требует рестарт пода для драйверов без онлайн-расширения ФС |
| Повторное изменение размера вскоре после | EBS: одна модификация на том раз в 6 часов | Подождать, или заложить запас по размеру |

**Подводный камень:** `--cascade=orphan` обязателен — обычный `kubectl delete sts` удаляет каждый
под продакшен-базы данных сразу.

---

## Стратегии обновления

| Стратегия | Поведение | Когда использовать |
|---|---|---|
| `RollingUpdate` (дефолт) | Контроллер удаляет поды от высшего ординала к низшему, по одному, ожидая Running + Ready (+ `minReadySeconds`) | Приложение терпит по одному члену за раз, и readiness осмыслен |
| `RollingUpdate` + `partition: N` | Обновляются только ординалы ≥ N | Canary на высоких ординалах, поэтапный rollout |
| `RollingUpdate` + `maxUnavailable: K` | До K подов обновляются параллельно | Большие, терпимые кластеры; alpha 1.24, бета 1.35 (`MaxUnavailableStatefulSet`; в 1.35.4–1.36 по умолчанию выключен, в 1.37 снова включён) |
| `OnDelete` | Изменение шаблона ничего не делает, пока вы сами не удалите поды | Операторы, или ручная оркестрация primary-последним |

```yaml
spec:
  minReadySeconds: 30                 # под должен оставаться Ready 30 с до того, как тронут следующий ординал
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 0
```

### Сломанные rollout'ы требуют ручного вмешательства

1. Применяется новый шаблон с плохим образом или конфигом; `postgres-2` уходит в
   `CrashLoopBackOff`.
2. Под `OrderedReady` rollout останавливается — `postgres-1` и `postgres-0` не тронуты.
3. Шаблон откатывается. **Контроллер не заменяет `postgres-2` автоматически**: он ждёт,
   пока сломанный под станет Ready, чего никогда не произойдёт.
4. Исправление — после отката удалить сломанный под (`kubectl delete pod postgres-2`); он
   пересоздаётся на откаченной ревизии.

**Подводный камень:** «откатить коммит, и Argo CD всё починит» — ложно для StatefulSet'ов в этом
состоянии — откат обновляет шаблон, но застрявший под нуждается в ручном удалении (документировано
upstream как «forced rollback»).

---

## Rolling-обновления на основе partition

```yaml
spec:
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 2
```

- **Семантика** — только поды с ординалом **≥ partition** получают новую ревизию; более низкие
  ординалы остаются на `currentRevision` бесконечно, даже если удалены (они пересоздаются на
  *старой* ревизии).
- **Пример** — `partition: 2` на 5 репликах обновляет `postgres-4`, `postgres-3`, `postgres-2`;
  `postgres-0` и `postgres-1` сохраняют старую версию.

```
 partition: 4  -> обновить ординал 4              (canary, отстой)
 partition: 2  -> обновить ординалы 3, 2          (наблюдать репликацию/lag)
 partition: 0  -> обновить ординалы 1, 0          (часто primary последним)
```

```bash
kubectl patch sts postgres -p '{"spec":{"updateStrategy":{"rollingUpdate":{"partition":4}}}}'
kubectl get pods -l app=postgres -L controller-revision-hash
```

> **Ключевая мысль:** partition превращает rollout StatefulSet'а в явные контрольные точки — каждое
> понижение числа — это решение go/no-go, опирающееся на метрики приложения, а не только на
> готовность подов.

**Подводный камень:** под ниже partition, который удалён (дренаж узла, выселение), возвращается на
**старой** ревизии — ожидаемо, но удивляет, когда кто-то «перезапускает pod-0, чтобы подхватить фикс».

---

## Разобранный пример rolling-обновление, вызывающее потерю кворума

**Сценарий:** кворумный кластер в стиле etcd из 5 членов (кворум = 3 из 5) как StatefulSet. Оператор
поднимает версию образа для патч-релиза, предполагая «rolling update, по одному, безопасно».

1. Контроллер завершает `node-4` и запускает его замену. Проба readiness сообщает `Ready`, как
   только порт начинает слушать — **поверхностная TCP-проверка, не проверка членства в кворуме**.
   Новый `node-4` становится Ready до того, как он присоединился к группе Raft и догнал состояние.
2. Контроллер немедленно завершает `node-3`. Эффективные голосующие члены: узлы 0, 1, 2 — самый
   минимум. **Нулевой запас.**
3. Любая дополнительная заминка — сетевой сбой на одном из трёх, более медленное догоняние
   `node-4` — сбрасывает кластер ниже кворума. **Весь кластер перестаёт принимать записи**:
   полный простой, вызванный темпом rollout'а, опередившим реальное время повторного присоединения.
4. **Первопричина** — контроллер понимает только готовность Kubernetes. Проба сообщила о
   готовности слишком рано; ничто в `RollingUpdate` не замедляет темп по членству на уровне
   приложения.
5. **Исправление — два взаимодополняющих изменения:**
   - **Readiness отражает членство** — эндпоинт, сообщающий «догнавший голосующий член текущего
     кворума», а не обобщённый `/healthz`. Контроллер уже ждёт Ready; его просто обманывали.
   - **Rollout с темпом по partition** — понижать `partition` по одному ординалу за раз,
     подтверждать повторное присоединение через метрики приложения (отставание индекса raft,
     список членов) перед следующим шагом.
   - **Добавить `minReadySeconds`** — выдержка Ready в 60 с поглощает нестабильность сразу после
     присоединения.

| Таймлайн (поверхностная проба) | Голосующих членов активно |
|---|---|
| t=0 node-4 завершён | 4 |
| t=15 с node-4 «Ready» (всё ещё догоняет) | 4 (не голосует) → фактически 4 |
| t=16 с node-3 завершён | **3** (0, 1, 2) |
| t=20 с сетевой сбой на node-2 | **2 → кворум потерян** |

> **Ключевая мысль:** rollout StatefulSet'а безопасен ровно настолько, насколько правдива его
> проба readiness. Готовность Kubernetes — это прокси для здоровья приложения; для кворумных
> систем она должна кодировать членство.

**Подводный камень:** PDB не защищает от этого — PDB регулируют *добровольные* выселения
(дренажи), а не собственные удаления контроллера StatefulSet в рамках rolling update.

---

## Сбой узла и семантика «не более одного»

```
 узел NotReady / недостижим
   -> поды на нём: Ready=Unknown, статус остаётся "Running"/"Terminating" (kubelet не может подтвердить)
   -> выселение на основе taint'а после tolerationSeconds (300 с): под получает deletionTimestamp
   -> объект пода НЕ удаляется: kubelet никогда не подтверждает завершение
   -> контроллер StatefulSet НЕ создаст замену с тем же именем
   => ординал недоступен, пока: узел не вернётся, объект узла не будет удалён, или не сработает out-of-service taint
```

- **Почему** — StatefulSet'ы гарантируют не более одного пода на идентичность. Если узел просто
  отрезан сетью, старый под может всё ещё писать в свой том; второй `postgres-1` был бы
  split-brain'ом.

| Действие восстановления | Эффект | Риск |
|---|---|---|
| Дождаться возвращения узла | Kubelet подтверждает завершение, под пересоздаётся | Простой для этого ординала |
| Удалить объект Node (облачный узел реально исчез) | Pod GC убирает поды; создаётся замена | Безопасно только если инстанс реально завершён |
| Taint `node.kubernetes.io/out-of-service=nodeshutdown:NoExecute` (GA 1.28) | Принудительно удаляет поды **и** принудительно отключает тома немедленно | Нужна уверенность, что узел выключен |
| `kubectl delete pod --force --grace-period=0` | Объект API удалён; контейнер может всё ещё работать | **Split-brain**, если узел жив |

```bash
kubectl get pods -l app=postgres -o wide                    # Terminating на узле NotReady
kubectl get volumeattachments | grep <pv-name>              # всё ещё прикреплён к старому узлу
kubectl describe pod postgres-1 | grep -A3 'Multi-Attach'
# Warning FailedAttachVolume Multi-Attach error for volume "pvc-..." Volume is already exclusively attached to one node
```

- **Освобождение тома** — без out-of-service taint'а контроллер attach-detach принудительно
  отключает только после `maxWaitForUnmountDuration` (6 мин) и только когда узел точно известен как
  выключенный.

**Подводный камень:** отказ зоны лишает все ординалы, чей том живёт в этой зоне — StatefulSet'ы
не переносят хранилище между зонами. Выживание при сбое зоны должно идти от репликации приложения
(одна реплика на зону), а не от переназначения Kubernetes'ом.

---

## Математика кворума и бюджеты нарушений

| Членов (n) | Кворум ⌊n/2⌋+1 | Сбоев терпит | Безопасный `maxUnavailable` в PDB |
|---|---|---|---|
| 1 | 1 | 0 | 0 (нельзя дренировать без простоя) |
| 2 | 2 | 0 | 0 — два члена *менее* доступны, чем один |
| 3 | 2 | 1 | 1 |
| 4 | 3 | 1 | 1 — нет выигрыша по сравнению с 3 |
| 5 | 3 | 2 | 1 (держать один сбой в резерве во время обслуживания) |
| 7 | 4 | 3 | 2 |

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: etcd-pdb }
spec:
  maxUnavailable: 1
  selector: { matchLabels: { app: etcd } }
  unhealthyPodEvictionPolicy: IfHealthyBudget   # дефолт; AlwaysAllow (GA 1.31) разблокирует дренажи на crashlooping-подах
```

- **Резерв на обслуживание** — для n=5, `maxUnavailable: 1` оставляет один незапланированный сбой
  терпимым во время планового дренажа; `maxUnavailable: 2` тратит весь бюджет сбоев на обслуживание.
- **Распределение** — один член на зону (3 зоны → n=3 или n=5 с 2/2/1), так что потеря зоны стоит
  максимум ⌈n/3⌉ членов.

**Подводный камень:** `minAvailable: 100%` или `maxUnavailable: 0` делает недренируемым любой узел,
хостящий члена — обновления узлов зависают (см. `kubernetes-upgrade-strategies.deep-dive.md`).

---

## Паттерны bootstrap'а и обнаружения пиров

```bash
# Вывести ординал из hostname (работает на любой версии)
ORDINAL="${HOSTNAME##*-}"
# Или из метки downward API apps.kubernetes.io/pod-index (1.28+)
```

```yaml
      initContainers:
        - name: init-config
          image: busybox:1.36
          command: ["sh", "-c"]
          args:
            - |
              ORD="${HOSTNAME##*-}"
              if [ "$ORD" = "0" ]; then
                echo "role=bootstrap" > /config/role
              else
                echo "role=join peer=postgres-0.postgres-headless" > /config/role
              fi
          volumeMounts: [{ name: config, mountPath: /config }]
      containers:
        - name: app
          env:
            - name: POD_INDEX
              valueFrom: { fieldRef: { fieldPath: "metadata.labels['apps.kubernetes.io/pod-index']" } }
```

| Паттерн | Механизм | Ловушка |
|---|---|---|
| Статический список пиров | `peer-0.svc,peer-1.svc,peer-2.svc` из числа реплик | Масштабирование требует изменения конфига + rolling-рестарта |
| Обнаружение через DNS SRV | Запрос SRV-записей headless | Нужен `publishNotReadyAddresses` |
| Ординал-0 делает bootstrap | Init-логика на `ORDINAL == 0` | После failover'а повторное присоединение pod-0 как «bootstrap» может расколоть кластер — сначала проверьте существующие данные |
| Членство, управляемое оператором | Оператор добавляет/убирает членов через API приложения | Доступность оператора |
| Внешний доступ на под | Один Service на под через селектор `statefulset.kubernetes.io/pod-name` | N LoadBalancer'ов = N стоимостей |

**Подводный камень:** «pod-0 делает bootstrap, если его каталог данных пуст» — безопасная форма —
«pod-0 всегда делает bootstrap» переинициализирует новый кластер всякий раз, когда PVC pod-0 теряется
или заменяется.

---

## StatefulSet vs оператор

| Потребность | Сырой StatefulSet | Оператор |
|---|---|---|
| Стабильные имена, хранилище, упорядоченный старт | ✓ | ✓ (использует StatefulSet или собственное управление подами) |
| Leader election / failover | Только силами приложения | ✓ продвигает реплики, обновляет Service'ы |
| Бэкап / PITR | Внешний | Обычно встроен |
| Апгрейды primary-последним, реплики-первыми | Вручную (partition/OnDelete) | ✓ |
| Изменения членства при масштабировании | Вручную | ✓ |
| Различия конфигурации на член | Неудобно | ✓ |
| Радиус поражения бага | Ваши манифесты | Код оператора по всем кластерам, которыми он управляет |

| Система | Распространённый оператор | Управление подами |
|---|---|---|
| PostgreSQL | CloudNativePG | Управляет подами и PVC напрямую (без StatefulSet) |
| PostgreSQL | Zalando postgres-operator | StatefulSet + Patroni |
| Kafka | Strimzi | Собственный ресурс `StrimziPodSet` (заменил StatefulSet'ы) |
| Redis | различные | Обычно StatefulSet |
| Elasticsearch | ECK | StatefulSet на набор узлов |

- **Почему некоторые операторы отказываются от StatefulSet'ов** — им нужны различия на член,
  произвольное удаление члена (не только самого высокого ординала), и собственный порядок rollout'а
  (сначала реплики, primary последним).

**Подводный камень:** запуск продакшен-базы данных как сырого StatefulSet'а означает, что *вы* —
оператор — failover, верификация бэкапов и порядок обновления — это runbook'и, которыми вы должны
владеть и тестировать.

---

## Разобранный пример время rollout'а и стоимость осиротевшего хранилища

### Время rollout'а

| Параметр | Значение |
|---|---|
| Реплик | 5 |
| Изящное завершение (фактическое, из 60 с grace) | 20 с |
| Старт + replay WAL/лога до Ready (правдивая проба) | 180 с |
| `minReadySeconds` | 30 с |
| Цикл на ординал | 20 + 180 + 30 = **230 с** |
| Полный rollout | 5 × 230 с = **1 150 с ≈ 19 мин** |
| То же с поверхностной пробой (Ready на 15 с) | 5 × 65 с ≈ 5,4 мин — быстрее и небезопасно |

- **Влияние дренажа** — дренаж узла, затрагивающий одного члена, стоит одного цикла (~4 мин)
  сниженной избыточности; планируйте дренажи так, чтобы два члена никогда не были недоступны
  одновременно.

### Стоимость осиротевших PVC после scale-down

| Пункт | Значение |
|---|---|
| Kafka масштабирован 6 → 4 брокера, политика сохранения по умолчанию (`Retain`) | 2 осиротевших PVC |
| Размер на PVC | 1 TiB (1 024 GiB) gp3 |
| Цена (иллюстративная, us-east-1 gp3) | USD 0.08 за GB-месяц |
| Ежемесячная стоимость | 2 × 1 024 × 0.08 = **USD 163.84** |
| За 6 месяцев незамеченного | **≈ USD 983** |

```bash
# PVC, чей ординал >= текущего числа реплик (кандидаты-сироты) для одного StatefulSet
REPL=$(kubectl get sts kafka -o jsonpath='{.spec.replicas}')
kubectl get pvc -l app=kafka -o name | awk -F- -v r="$REPL" '{ if ($NF+0 >= r) print }'
```

**Подводный камень:** удаление осиротевших PVC освобождает облачное хранилище только если
`reclaimPolicy` PV — `Delete`; с `Retain` PV уходит в `Released`, и диск продолжает оплачиваться,
пока PV и облачный том не будут удалены.

---

## Режимы сбоя и как их отлаживать

| Симптом | Причина | Отладка |
|---|---|---|
| Существует только `pod-0`, застрял не Ready | `OrderedReady` блокирует остальные | `kubectl describe pod <sts>-0`, проба readiness |
| Пиры не могут резолвить друг друга при bootstrap'е | DNS только для Ready подов; NXDOMAIN закеширован | `publishNotReadyAddresses: true` |
| Под Pending `volume node affinity conflict` | PV в зоне без планируемого узла | `kubectl get pv -o yaml` → `nodeAffinity`; зоны узлов |
| `Multi-Attach error` | Том RWO прикреплён к старому узлу | `kubectl get volumeattachments`; состояние узла |
| Ординал недоступен часами после потери узла | Не более одного: старый под никогда не подтверждён удалённым | Статус узла; процедура out-of-service taint |
| Rollout застрял, откат ничего не дал | Сломанный под никогда не станет Ready; нужен принудительный откат | `kubectl rollout status sts`; удалить сломанный под после отката |
| `rollout status` никогда не завершается | `partition` > 0 | `kubectl get sts -o jsonpath='{.spec.updateStrategy}'` |
| Изменение шаблона отклонено `Forbidden: updates to statefulset spec for fields other than ...` | Неизменяемые поля (`volumeClaimTemplates`, `selector`, `serviceName`, `podManagementPolicy`) | Orphan-delete + пересоздание |
| Счёт за хранилище не снизился после scale-down | Сохранённые PVC | Запрос осиротевших PVC; политика сохранения |
| Медленный старт на большом томе | Рекурсивный chown `fsGroup` | `fsGroupChangePolicy: OnRootMismatch` |
| Повторно добавленный член повреждает/расходится | Устаревший сохранённый PVC присоединился заново | Логика очистки при повторном присоединении или `whenScaled: Delete` |
| Дренаж зависает на stateful-узле | PDB `ALLOWED 0` (член уже нездоров) | `kubectl get pdb`; `unhealthyPodEvictionPolicy` |

**Подводный камень:** большинство инцидентов со StatefulSet — это корректное поведение Kubernetes,
столкнувшееся с предположением приложения — «pod-0 — это primary», «Ready означает догнал»,
«scale-down убирает за собой» — так что отлаживайте предположение, а не контроллер.

---

## Вопросы для собеседования и повторения

1. Что именно гарантирует StatefulSet, и что он явно не гарантирует?
2. Как headless Service меняет разрешение DNS? Почему `publishNotReadyAddresses` обычно нужен
   для StatefulSet'ов?
3. Сравните `OrderedReady` и `Parallel`. Меняет ли `Parallel` порядок rolling-обновления?
4. Почему StatefulSet не заменяет под с недостижимого узла? Какие безопасные способы восстановить
   этот ординал?
5. Что происходит с PVC при scale-down по умолчанию, и как `persistentVolumeClaimRetentionPolicy`
   это меняет?
6. Как увеличить тома существующего StatefulSet, когда `volumeClaimTemplates` неизменяем?
7. Объясните `partition`. Что происходит, если под ниже partition удалён?
8. Плохой образ раскатан и откачен, но StatefulSet остаётся застрявшим. Почему, и в чём исправление?
9. Пройдитесь по тому, как поверхностная проба readiness может вызвать потерю кворума во время
   rollout'а.
10. Почему 4-членные кворумные кластеры не лучше 3-членных? Какой PDB подходит 5-членному кластеру?
11. Ограничивает ли PodDisruptionBudget собственное rolling-обновление контроллера StatefulSet?
12. Почему `WaitForFirstConsumer` важен для StatefulSet'ов на зональном хранилище?
13. Почему операторы вроде CloudNativePG или Strimzi избегают StatefulSet'ов?
14. Оцените время rollout'а 7-членного StatefulSet с 3-минутным догоняющим периодом и 30 с
    `minReadySeconds`.
15. Как сделать «pod-0 делает bootstrap кластера» безопасным против потери PVC и failover'а?
