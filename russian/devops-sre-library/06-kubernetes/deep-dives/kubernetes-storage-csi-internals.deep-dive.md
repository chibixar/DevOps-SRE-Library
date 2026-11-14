# Глубокое погружение: внутреннее устройство Kubernetes Storage и CSI

> **Область охвата:** сам механизм Container Storage Interface — разделение на плагины, сайдкары,
> RPC жизненного цикла тома, семантика StorageClass, снапшоты, расширение. О том, *как stateful-нагрузки
> потребляют* это (порядковые номера, `volumeClaimTemplates`, осиротевшие PVC при scale-down), см.
> `statefulset-and-stateful-workload-patterns.deep-dive.md`. О роли планировщика в topology-aware
> биндинге см. `kubernetes-scheduler-internals.deep-dive.md`.

---

## Зачем вообще существует CSI

До CSI драйверы хранилища были **in-tree** — скомпилированы прямо в бинарники `kubelet` и
`kube-controller-manager`.

- **Связанность релизов** — исправление бага в драйвере AWS EBS требовало патч-релиза Kubernetes.
- **Радиус поражения** — паникующий драйвер хранилища ронял ключевые компоненты control plane.
- **Загрязнение зависимостей** — SDK вендоров вендорились прямо в дерево Kubernetes.
- **Утечка учётных данных** — секреты каждого облачного провайдера жили в конфигурации control plane.

CSI вынес драйверы **из процесса** за контракт gRPC. In-tree драйверы теперь удалены
(`CSIMigration` завершена; in-tree код для EBS и Azure Disk удалён в 1.27, для GCE PD — в
1.28), так что даже PV `kubernetes.io/aws-ebs` тихо перенаправляются на `ebs.csi.aws.com`.

> **Ключевая мысль:** CSI — это не API Kubernetes. Это **обобщённая gRPC-спецификация** с тремя
> сервисами (`Identity`, `Controller`, `Node`). Kubernetes интегрируется с ним целиком через
> *сайдкар-контейнеры*, транслирующие объекты API Kubernetes в RPC CSI. Автор драйвера не пишет
> ни строчки кода, осведомлённого о Kubernetes.

**Подводный камень:** `CSIMigration` означает, что PV, написанный годы назад со
`spec.awsElasticBlockStore`, всё ещё работает — но вся диагностика теперь происходит в подах
CSI-драйвера, а не в логах kubelet. Инженеры грепают `kubelet` на ошибки подключения EBS и
ничего не находят, потому что ошибка живёт в сайдкаре `csi-attacher` пода `ebs-csi-controller`.

---

## Разделение на два плагина: Controller vs Node

CSI-драйвер развёрнут как **две отдельные рабочие нагрузки** с совершенно разными привилегиями
и размещением.

| | **Controller-плагин** | **Node-плагин** |
|---|---|---|
| Тип рабочей нагрузки | `Deployment` (обычно 2 реплики + leader election) | `DaemonSet` (один под на узел) |
| Где работает | Где угодно (часто на taint'нутых control-plane-узлах) | Каждый узел, способный разместить тома |
| Общается с | **API backend'а хранилища** (AWS EC2 API, контроллер SAN, NFS-сервер) | **Локальным ядром** (mount, mkfs, сессии iSCSI/NVMe) |
| Нужны облачные учётные данные | **Да** — IRSA / workload identity | Нет (обычно) |
| Нужны привилегии хоста | Нет | **Да** — `privileged: true`, распространение монтирования хоста |
| Реализуемые сервисы CSI | `Identity` + `Controller` | `Identity` + `Node` |
| Типичные RPC | `CreateVolume`, `DeleteVolume`, `ControllerPublishVolume`, `CreateSnapshot` | `NodeStageVolume`, `NodePublishVolume`, `NodeGetInfo`, `NodeExpandVolume` |

```
                 ┌──────────────────────── Control plane ─────────────────────────┐
                 │  kube-apiserver  ←→  etcd                                      │
                 └───────▲───────────────────────────▲────────────────────────────┘
                         │ watch/update PVC,PV,VA    │
   ┌─────────────────────┴───────────┐               │
   │  csi-controller Deployment      │               │
   │  ┌───────────────────────────┐  │               │
   │  │ external-provisioner      │  │               │
   │  │ external-attacher         │  │ gRPC over     │
   │  │ external-resizer          │──┼─ UNIX socket ─┼──► CSI driver container
   │  │ external-snapshotter      │  │  /csi/csi.sock│    (Controller service)
   │  └───────────────────────────┘  │               │            │
   └─────────────────────────────────┘               │            ▼
                                                     │     Storage backend API
                         ┌───────────────────────────┴──┐   (EC2 CreateVolume …)
                         │  kubelet (on worker node)    │
                         │        │ gRPC                │
   ┌─────────────────────┴────────▼──────────────────┐  │
   │  csi-node DaemonSet pod (privileged)            │  │
   │  ┌─────────────────────────┐                    │  │
   │  │ node-driver-registrar   │ registers socket   │  │
   │  └─────────────────────────┘ with kubelet       │  │
   │  ┌─────────────────────────┐                    │  │
   │  │ CSI driver (Node svc)   │ mkfs / mount /     │  │
   │  └─────────────────────────┘ bind-mount         │  │
   └─────────────────────────────────────────────────┘  │
```

**Подводный камень:** сбой `livenessProbe` node-плагина приводит к перезапуску пода DaemonSet,
что разрушает сокет регистрации. Уже смонтированные тома продолжают работать (монтирование живёт
в mount namespace хоста, а не контейнера), но **новые монтирования/размонтирования становятся
невозможны** — поды на этом узле зависают в `ContainerCreating` или `Terminating` без очевидной
ошибки, пока вы не посмотрите на счётчик перезапусков node-плагина.

---

## Сайдкары: что на самом деле делает каждый

Это **контейнеры, поддерживаемые сообществом** (`registry.k8s.io/sig-storage/*`), а не часть
драйвера вендора. Каждый наблюдает за одним типом объекта API Kubernetes и транслирует его в один
RPC CSI.

| Сайдкар | Наблюдает за | Вызывает RPC CSI | Создаёт/обновляет |
|---|---|---|---|
| `external-provisioner` | `PersistentVolumeClaim` (несвязанный, совпадающий с его `provisioner`) | `CreateVolume` / `DeleteVolume` | Объект `PersistentVolume` |
| `external-attacher` | `VolumeAttachment` | `ControllerPublishVolume` / `ControllerUnpublishVolume` | `VolumeAttachment.status.attached` |
| `external-resizer` | `PVC` с увеличенным `spec.resources.requests.storage` | `ControllerExpandVolume` | `PVC.status.conditions` → `FileSystemResizePending` |
| `external-snapshotter` | `VolumeSnapshot` / `VolumeSnapshotContent` | `CreateSnapshot` / `DeleteSnapshot` | `VolumeSnapshotContent` |
| `node-driver-registrar` | ничего (выполняется один раз) | `NodeGetInfo` | Регистрирует сокет драйвера в директории регистрации плагинов kubelet |
| `livenessprobe` | ничего | `Probe` | Предоставляет `/healthz` для собственного liveness драйвера |

**Детали, важные для триажа:**

- **`external-provisioner`** держит leader-election lease. Два реплика контроллера, действует
  только один. Если держатель lease завис, провижининг останавливается по всему кластеру без
  единого события.
- **`external-attacher`** — это **no-op для драйверов, устанавливающих `attachRequired: false`**
  в своём объекте `CSIDriver` (NFS, CephFS, большинство файловых драйверов). Блочные драйверы
  устанавливают `true`.
- **`node-driver-registrar`** пишет в `/var/lib/kubelet/plugins_registry/<driver>-reg.sock`.
  Неверный `--kubelet-registration-path` (часто на нестандартных корневых директориях kubelet,
  например EKS Bottlerocket или k3s) делает драйвер тихо невидимым для kubelet.
- **`external-resizer`** обрабатывает только *controller*-половину расширения. Изменение размера
  файловой системы делает kubelet, вызывая `NodeExpandVolume`.

```yaml
# Объект CSIDriver — объявляет возможности драйвера Kubernetes
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: ebs.csi.aws.com
spec:
  attachRequired: true            # → используются объекты VolumeAttachment + external-attacher
  podInfoOnMount: false           # → передавать имя/ns/uid пода в контекст NodePublishVolume
  fsGroupPolicy: File             # File | ReadWriteOnceWithFSType | None
  volumeLifecycleModes: [Persistent, Ephemeral]
  storageCapacity: true           # → драйвер публикует CSIStorageCapacity для планировщика
```

**Подводный камень:** `fsGroupPolicy: None` означает, что Kubernetes **не будет** делать
`chown -R` тома в `spec.securityContext.fsGroup`. На многотерабайтном томе дефолтная политика
`File` означает, что kubelet рекурсивно делает chown каждого inode в момент монтирования —
документированная причина времени старта пода в 10+ минут. `fsGroupChangePolicy: OnRootMismatch`
на поде сокращает это до одной проверки stat.

---

## Полный жизненный цикл тома

CSI намеренно разбивает монтирование на **два этапа** — `NodeStageVolume` (глобальный, один раз
на узел) и `NodePublishVolume` (на под). Это существует для того, чтобы один RWX-том, смонтированный
пятью подами на одном узле, выполнял дорогую работу (вход iSCSI, `mkfs`, монтирование файловой
системы) ровно один раз.

```
 PVC created
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. PROVISION    external-provisioner → CreateVolume(name, capacity, params)│
│                 Backend creates the disk. PV object written with volumeHandle│
│                 PVC → Bound                                                 │
└────────────────────────────────────────────────────────────────────────────┘
     │  (scheduler places pod on node-7)
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. ATTACH       attachdetach-controller creates VolumeAttachment            │
│                 external-attacher → ControllerPublishVolume(volID, nodeID)  │
│                 Backend attaches disk to the VM.  /dev/nvme1n1 appears      │
└────────────────────────────────────────────────────────────────────────────┘
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. STAGE        kubelet → NodeStageVolume(volID, stagingTargetPath, fsType) │
│                 Driver: mkfs if blank, then mount device → staging dir      │
│                 /var/lib/kubelet/plugins/kubernetes.io/csi/<drv>/<hash>/globalmount│
│                 ONCE PER NODE regardless of pod count                       │
└────────────────────────────────────────────────────────────────────────────┘
     │
     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. PUBLISH      kubelet → NodePublishVolume(volID, staging, targetPath)     │
│                 Driver: bind-mount staging → pod dir                        │
│                 /var/lib/kubelet/pods/<poduid>/volumes/kubernetes.io~csi/…  │
│                 ONCE PER POD                                                │
└────────────────────────────────────────────────────────────────────────────┘
     │
   Pod runs ... Pod deleted
     │
     ▼  NodeUnpublishVolume(targetPath)        ← unbind-mount, per pod
     ▼  NodeUnstageVolume(stagingTargetPath)   ← unmount, when last pod gone
     ▼  ControllerUnpublishVolume(volID,node)  ← detach from VM
     ▼  DeleteVolume(volID)                    ← ONLY if reclaimPolicy: Delete
```

**Порядок разрушения строго обратный**, и каждый шаг зависит от завершения предыдущего.
Именно поэтому застрявший `NodeUnpublishVolume` (например, процесс, держащий открытый файловый
дескриптор внутри протёкшего mount namespace) блокирует отключение, что блокирует том от
возможности когда-либо подключиться где-то ещё.

**Подводный камень:** `ControllerUnpublishVolume` **не** вызывается, если объект узла удалён до
завершения отключения — `VolumeAttachment` принудительно удаляется, а облачный диск остаётся
подключённым к VM, которая больше не существует с точки зрения Kubernetes. На AWS это проявляется
как 6-минутный таймаут принудительного отключения, после которого том наконец становится
переиспользуемым. Обработчики завершения узла существуют отчасти для того, чтобы корректно
осушить тома перед исчезновением инстанса.

---

## StorageClass: каждое поле, меняющее поведение

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3-retain-wffc
provisioner: ebs.csi.aws.com            # must match CSIDriver.metadata.name
parameters:                              # OPAQUE — passed verbatim to CreateVolume
  type: gp3
  iops: "4000"
  throughput: "250"
  encrypted: "true"
  kmsKeyId: arn:aws:kms:eu-west-1:111122223333:key/abcd-1234
  csi.storage.k8s.io/fstype: xfs
reclaimPolicy: Retain                    # Delete (default) | Retain
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer  # Immediate (default) | WaitForFirstConsumer
allowedTopologies:
  - matchLabelExpressions:
      - key: topology.ebs.csi.aws.com/zone
        values: [eu-west-1a, eu-west-1b]
mountOptions: [noatime]
```

| Поле | Семантика | Изменяемо после создания? |
|---|---|---|
| `provisioner` | Какой CSI-драйвер обрабатывает этот класс | **Нет** — StorageClass неизменяем, кроме `allowVolumeExpansion` |
| `parameters` | Специфичные для драйвера пары ключ/значение, Kubernetes никогда их не интерпретирует | Нет |
| `reclaimPolicy` | Что происходит с PV при удалении PVC | Нет (но можно пропатчить `persistentVolumeReclaimPolicy` самого **PV**) |
| `allowVolumeExpansion` | Переключатель для действий `external-resizer` при увеличении размера PVC | **Да** |
| `volumeBindingMode` | `Immediate` = провижинить при создании PVC; `WaitForFirstConsumer` = провижинить после планирования | Нет |
| `allowedTopologies` | Ограничивает, какие топологические сегменты может использовать `CreateVolume` | Нет |
| `mountOptions` | Добавляется к вызову монтирования в `NodeStageVolume` | Нет |

### `volumeBindingMode` — самое значимое отдельное поле

- **`Immediate`** — PVC связывается сразу же при создании. Провижинер выбирает зону
  **до того, как существует какое-либо решение о планировании**, обычно по round-robin или из
  первой топологии в своём списке. Планировщик затем *вынужден* разместить под в этой зоне.
- **`WaitForFirstConsumer` (WFFC)** — PVC остаётся `Pending` с причиной
  `WaitForFirstConsumer`, пока под, ссылающийся на него, не будет запланирован. Планировщик
  выполняет свой полный набор предикатов (taint'ы, affinity, ресурсы, распределение), выбирает
  узел, и *затем* провижинер создаёт том в зоне этого узла.

> **Ключевая мысль:** При биндинге `Immediate` **хранилище диктует планирование**. При WFFC
> **планирование диктует хранилище**. Для любого зонального блочного хранилища в мульти-AZ
> кластере WFFC — правильный дефолт, а `Immediate` — скрытый простой, ожидающий, когда зона
> заполнится.

**Подводный камень:** WFFC также взаимодействует с Cluster Autoscaler. Под, ожидающий на WFFC
PVC, *является* незапланируемым подом, так что CA/Karpenter корректно провижинит для него узел.
При `Immediate` CA должен симулировать зональное ограничение из уже связанного PV, что требует
поведения `--balance-similar-node-groups` и корректных зональных меток ASG, чтобы это вообще
работало.

---

## Режимы доступа

| Режим | Сокращение | Значение | Кто поддерживает |
|---|---|---|---|
| `ReadWriteOnce` | RWO | Монтируем на чтение-запись **одним узлом** (не одним подом) | Всё блочное хранилище: EBS, GCE-PD, Azure Disk, Ceph RBD |
| `ReadOnlyMany` | ROX | Монтируем на чтение-только многими узлами | Снапшоты-как-тома, некоторые NFS/object-backed |
| `ReadWriteMany` | RWX | Монтируем на чтение-запись многими узлами | **Только файловое/сетевое хранилище**: EFS, Azure Files, CephFS, NFS, Longhorn |
| `ReadWriteOncePod` | RWOP | Монтируем на чтение-запись ровно **одним подом** по всему кластеру (1.22 alpha, 1.27 beta, 1.29 GA) | CSI-драйверы, включающие поддержку; обеспечивается kubelet + планировщиком |

> **Ключевая мысль:** RWO означает **один узел**, а не один под. Два пода одного и того же
> Deployment, попавшие на *один и тот же* узел, могут оба одновременно писать в RWO-том — вектор
> тихого повреждения данных для любой нагрузки, предполагающей эксклюзивность (SQLite, LevelDB,
> дизайн с единственным писателем без leader election). `ReadWriteOncePod` существует конкретно,
> чтобы закрыть эту дыру.

**Практическое ограничение, с которым сталкивается большинство команд:** `Deployment` с
`replicas: 3` и RWO PVC либо (a) прикалывает все три пода к одному узлу, либо (b) оставляет два
пода застрявшими в `Pending` с ошибками `node(s) had volume node affinity conflict` /
multi-attach. RWO + несколько реплик — почти всегда ошибка моделирования — используйте
`StatefulSet` с `volumeClaimTemplates` (один том на реплику) или переходите на RWX.

```
Multi-Attach error for volume "pvc-8f2a…"
Volume is already exclusively attached to one node and can't be attached to another
```

**Подводный камень:** эта ошибка также *нормальное* переходное состояние во время rolling-
обновления RWO StatefulSet между узлами — новый под не может подключиться, пока том старого пода
не отключён. При `RollingUpdate` и медленном отключении это может сохраняться на протяжении
полного таймаута принудительного отключения. Порядок в стиле `recreate` у StatefulSet
(завершить полностью, затем создать) — именно то, что делает это безопасным.

---

## Снапшоты и клоны

Снапшоты требуют отдельно установленных **CRD снапшотов + snapshot-controller** — они *не*
встроены в Kubernetes, хотя группа API выглядит почти core.

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: ebs-snapclass
driver: ebs.csi.aws.com
deletionPolicy: Retain                   # Retain | Delete
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: postgres-data-2026-11-29
spec:
  volumeSnapshotClassName: ebs-snapclass
  source:
    persistentVolumeClaimName: data-postgres-0
```

**Объектная модель, три уровня:**

- **`VolumeSnapshot`** — namespace'd, пользовательский. Аналог PVC.
- **`VolumeSnapshotContent`** — cluster-scoped, представляет реальный снапшот backend'а.
  Аналог PV.
- **`VolumeSnapshotClass`** — как его создавать. Аналог StorageClass.

**Восстановление = создание PVC с `dataSource`:**

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-postgres-restored
spec:
  storageClassName: gp3-retain-wffc
  dataSource:
    name: postgres-data-2026-11-29
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 100Gi          # must be >= the snapshot's source size
```

**Клон = `dataSource`, указывающий на живой PVC** (`kind: PersistentVolumeClaim`). Требует
возможности контроллера `CLONE_VOLUME`, и источник + цель должны разделять StorageClass и
namespace.

> **Ключевая мысль:** CSI-снапшот **crash-consistent, не application-consistent**. Он захватывает
> блочное устройство ровно таким, какое оно есть, посреди записи. Для базы данных это эквивалентно
> выдёргиванию шнура питания — восстановимо через replay WAL в Postgres/MySQL, но *не* замена
> логического дампа. Консистентность на уровне приложения требует quiesce приложения (`fsfreeze`,
> удерживаемый `FLUSH TABLES WITH READ LOCK`) или его собственного протокола бэкапа (`pg_backup_start` и
> `pg_backup_stop` в одной сессии) — см. паттерн хуков бэкапа Velero в `kubernetes-backup-and-dr-velero.deep-dive.md` и
> `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`.

**Подводный камень:** `deletionPolicy: Delete` на `VolumeSnapshotClass` означает, что удаление
namespace'd `VolumeSnapshot` удаляет реальный облачный снапшот. Удаление всего namespace,
следовательно, уничтожает ваши бэкапы. Используйте `Retain` для всего, что вы назвали бы бэкапом.

---

## Расширение тома

Расширение — это **двухфазная операция**, и только первая фаза автоматическая.

| Фаза | Актор | RPC | Что происходит |
|---|---|---|---|
| 1. Controller-расширение | `external-resizer` | `ControllerExpandVolume` | Backend увеличивает блочное устройство (EBS `ModifyVolume`) |
| 2. Node-расширение | kubelet | `NodeExpandVolume` | `resize2fs` / `xfs_growfs` расширяет файловую систему, заполняя устройство |

```bash
kubectl patch pvc data-postgres-0 -p '{"spec":{"resources":{"requests":{"storage":"200Gi"}}}}'

kubectl get pvc data-postgres-0 -o jsonpath='{.status.conditions}' | jq
# [{"type":"FileSystemResizePending",
#   "status":"True",
#   "message":"Waiting for user to (re-)start a pod to finish file system resize of volume on node."}]
```

- **Онлайн-расширение** — поддерживается, когда драйвер устанавливает *node*-возможность
  `ExpandVolume`, а файловая система поддерживает онлайн-рост (ext4 и xfs — обе поддерживают).
  Рестарт пода не нужен; kubelet запускает `NodeExpandVolume` против живого монтирования.
- **Офлайн-расширение** — если у драйвера нет онлайн node-расширения, PVC остаётся в
  `FileSystemResizePending`, пока под не будет удалён и пересоздан. Это условие выше.
- **Уменьшение никогда не поддерживается.** API server прямо отклоняет уменьшение.

**Подводный камень — облачный cooldown:** AWS EBS применяет **минимум 6 часов между
модификациями тома**. Неудавшееся расширение (например, вы запросили размер, превышающий
максимум gp3) оставляет PVC в цикле ретраев, который не может завершиться успешно шесть часов,
при этом `external-resizer` логирует `VolumeModificationRateExceeded`. На стороне Kubernetes
исправления нет; остаётся только ждать.

---

## Эфемерные тома

Два различных механизма, часто путаемые:

| | **CSI ephemeral inline** | **Generic ephemeral volume** |
|---|---|---|
| API | `spec.volumes[].csi` | `spec.volumes[].ephemeral.volumeClaimTemplate` |
| С версии | 1.15 (GA 1.25) | 1.21 (GA 1.23) |
| Создаёт PVC? | **Нет** | **Да** — именуется `<pod>-<volumeName>`, принадлежит поду |
| Драйвер должен объявить | `volumeLifecycleModes: [Ephemeral]` | Ничего особенного — работает любой провижинер |
| RPC жизненного цикла | **Только `NodePublishVolume`** (без provision, без attach, без stage) | Полный обычный жизненный цикл |
| Применение | Secrets-store CSI, внедрение конфигурации, scratch от локального драйвера | Scratch-диск на под, требующий реального провижининга |

```yaml
# Generic ephemeral: реальный, провижининговый scratch-диск на 50Gi, удаляется вместе с подом
volumes:
  - name: scratch
    ephemeral:
      volumeClaimTemplate:
        spec:
          accessModes: [ReadWriteOnce]
          storageClassName: gp3-retain-wffc
          resources: { requests: { storage: 50Gi } }
```

```yaml
# CSI inline: драйвер secrets-store, вообще без объектов PVC/PV
volumes:
  - name: secrets
    csi:
      driver: secrets-store.csi.k8s.io
      readOnly: true
      volumeAttributes:
        secretProviderClass: app-vault-secrets
```

**Подводный камень:** Generic ephemeral volumes учитываются в `ResourceQuota` namespace'а для
`persistentvolumeclaims` и `requests.storage` — Job, разворачивающийся веером на 500 параллельных
подов, каждый с эфемерным томом на 50Gi, тихо остановит планирование на границе квоты,
проявляясь как поды в `Pending` с событием превышения квоты на *PVC*, не на поде.

---

## Разобранный пример: вечный `Pending` на границе AZ

**Сценарий.** EKS-кластер в 3 AZ, `eu-west-1a/b/c`. Команда `analytics` разворачивает новый
`StatefulSet` с томом `gp3` на 500Gi. Под никогда не стартует.

### Шаг 1 — Наблюдаем

```bash
$ kubectl get pod analytics-0 -n analytics
NAME          READY   STATUS    RESTARTS   AGE
analytics-0   0/1     Pending   0          11m

$ kubectl describe pod analytics-0 -n analytics
...
Events:
  Type     Reason            Age                From               Message
  ----     ------            ----               ----               -------
  Warning  FailedScheduling  56s (x3 over 11m)  default-scheduler  0/9 nodes are available:
           3 node(s) had untolerated taint, 6 node(s) had volume node affinity conflict.
```

### Шаг 2 — Численно подтверждаем несовпадение

```bash
$ kubectl get pv $(kubectl get pvc data-analytics-0 -n analytics -o jsonpath='{.spec.volumeName}') \
    -o jsonpath='{.spec.nodeAffinity}' | jq
{
  "required": {
    "nodeSelectorTerms": [
      { "matchExpressions": [
          { "key": "topology.ebs.csi.aws.com/zone", "operator": "In", "values": ["eu-west-1a"] } ] }
    ]
  }
}

$ kubectl get nodes -L topology.kubernetes.io/zone
# 3 nodes in eu-west-1a (all tainted NoSchedule), 3 in eu-west-1b, 3 in eu-west-1c
```

**Том в `eu-west-1a`. Пригодные узлы есть только в `eu-west-1b` и `eu-west-1c`.**

### Шаг 3 — Почему под не берёт ни один узел?

```bash
$ kubectl get sc gp3-default -o yaml | grep -E 'volumeBindingMode|provisioner'
provisioner: ebs.csi.aws.com
volumeBindingMode: Immediate            # ← root cause
```

Последовательность событий, восстановленная:

| T | Событие |
|---|---|
| T+0с | PVC `data-analytics-0` создан контроллером StatefulSet |
| T+1с | `external-provisioner` видит несвязанный PVC на классе `Immediate` — **не ждёт пода** |
| T+1с | Вызывает `CreateVolume` без предпочтения топологии; драйвер выбирает `eu-west-1a` (первая зона в его кеше топологии `NodeGetInfo`) |
| T+4с | PV создан с `nodeAffinity`, жёстко привязанным к `eu-west-1a`; PVC → `Bound` |
| T+5с | Под создан. Планировщик обязан соблюдать `nodeAffinity` PV — это жёсткий фильтр |
| T+5с | …но в `eu-west-1a` нет планируемых узлов (более раннее сокращение ASG плюс taint `NoSchedule` от node-problem-detector) |
| T+6с | `VolumeBinding` отклоняет все узлы в 1b и 1c, `TaintToleration` — узлы в 1a. Запасного пути, игнорирующего affinity PV, нет |
| T+10с | Под остаётся `Pending`; планировщик повторяет попытки, пока не появится пригодный узел в 1a |

> **Ключевая мысль:** При биндинге `Immediate` зона тома выбирается **до того, как планировщик
> получает хоть какое-то слово**, и становится неподвижным ограничением. Если в этой зоне нет
> ёмкости, под невозможно запланировать — и это выглядит как нехватка ёмкости в кластере, где в
> других зонах полно свободных узлов.

### Шаг 4 — Исправление

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3-wffc
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  encrypted: "true"
reclaimPolicy: Delete
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer   # ← the fix
```

Последовательность устранения (существующий PV нельзя переместить между зонами — его нужно
пересоздать):

```bash
# 1. New StorageClass, and make it the default
kubectl apply -f gp3-wffc.yaml
kubectl annotate sc gp3-default storageclass.kubernetes.io/is-default-class=false --overwrite
kubectl annotate sc gp3-wffc   storageclass.kubernetes.io/is-default-class=true  --overwrite

# 2. Snapshot the orphaned volume first if it holds data (it does not here — pod never started)
# 3. Delete the StatefulSet (keep nothing), its PVC, and let it recreate against the new class
kubectl delete statefulset analytics -n analytics --cascade=orphan
kubectl delete pod analytics-0 -n analytics
kubectl delete pvc data-analytics-0 -n analytics
# 4. Patch the StatefulSet's volumeClaimTemplate storageClassName and re-apply
kubectl apply -f analytics-statefulset.yaml
```

### Шаг 5 — Проверяем

```bash
$ kubectl get pvc data-analytics-0 -n analytics
NAME               STATUS    VOLUME   CAPACITY   STORAGECLASS   AGE
data-analytics-0   Pending                       gp3-wffc       3s
# Reason: WaitForFirstConsumer  ← correct, this is the desired intermediate state

$ kubectl get pvc data-analytics-0 -n analytics -w
data-analytics-0   Pending   ...
data-analytics-0   Bound     pvc-aa71… 500Gi RWO gp3-wffc   18s

$ kubectl get pv pvc-aa71… -o jsonpath='{.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values}'
["eu-west-1c"]      # ← provisioned in the zone the scheduler actually chose
```

**Обобщаемый урок:**

- `Immediate` — это **дефолтный** `volumeBindingMode`, и это неверный дефолт для любого
  зонального блочного хранилища в мульти-AZ кластере. Проверьте каждый StorageClass на это.
- Симптом (`Pending`, `volume node affinity conflict`) указывает на планирование; первопричина — это
  **инверсия порядка планирования** при создании тома. Диагностика, которая мгновенно всё проясняет, — сравнение
  `PV.spec.nodeAffinity` с меткой `topology.kubernetes.io/zone` узла.
- `allowedTopologies` на StorageClass — это *дополнение*, а не замена — он сужает, какие зоны
  могут использоваться, но всё равно не связывает выбор с решением планировщика.

**Подводный камень:** преобразование StorageClass в WFFC **не** исправляет ретроспективно
существующие связанные PV. Они навсегда сохраняют жёсткую зональную привязку. Миграция требует
снапшота → восстановления в новый PVC, или репликации на уровне приложения в новый набор реплик.
Планируйте это заранее, прежде чем переключать дефолтный класс кластера.
