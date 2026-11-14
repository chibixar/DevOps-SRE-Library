# Глубокое погружение: резервное копирование Kubernetes и DR с Velero

> **Область охвата:** что в кластере реально находится под риском, механика снимка/восстановления
> etcd, архитектура Velero и её два пути резервного копирования томов, и реалистичный RTO кластера.
> Про теорию резервного копирования на уровне БД (PITR, WAL, модели консистентности) см.
> `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`. Про Git как источник
> истины см. `08-gitops-delivery`. Про внутреннее устройство снимков CSI см.
> `kubernetes-storage-csi-internals.deep-dive.md`.

---

## Что реально нужно резервировать

Кластер содержит четыре категории состояния с совершенно разными свойствами восстановления.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 1. ОБЪЯВЛЕННОЕ ЖЕЛАЕМОЕ СОСТОЯНИЕ   Deployment'ы, Service'ы, ConfigMap'ы, CR  │
│    Источник истины: Git              → ВОСПРОИЗВОДИМО. `git` + `argocd sync`  │
│    Ценность резервной копии: НИЗКАЯ                                           │
├──────────────────────────────────────────────────────────────────────────────┤
│ 2. СОСТОЯНИЕ, СГЕНЕРИРОВАННОЕ КОНТРОЛЛЕРОМ   ReplicaSet'ы, EndpointSlice'ы,   │
│                                    Event'ы, подресурсы .status, Lease'ы       │
│    Источник истины: контроллеры    → РЕГЕНЕРИРУЕТСЯ автоматически             │
│    Ценность резервной копии: НОЛЬ (активно вредно восстанавливать)            │
├──────────────────────────────────────────────────────────────────────────────┤
│ 3. ИМПЕРАТИВНОЕ / НЕ-ДЕКЛАРАТИВНОЕ СОСТОЯНИЕ   Secret'ы, созданные операторами │
│                                    (TLS от cert-manager, учётные данные БД   │
│                                    от оператора), вручную пропатченные        │
│                                    объекты, привязки PVC↔PV, SA-токены,       │
│                                    bootstrap-configmap'ы                      │
│    Источник истины: НИГДЕ БОЛЬШЕ   → ДОЛЖНО РЕЗЕРВИРОВАТЬСЯ                   │
│    Ценность резервной копии: ВЫСОКАЯ — и систематически упускается           │
├──────────────────────────────────────────────────────────────────────────────┤
│ 4. ДАННЫЕ PERSISTENT VOLUME          Файлы БД, объектные хранилища, очереди, │
│                                    загруженные файлы, Prometheus TSDB         │
│    Источник истины: диск           → НЕЗАМЕНИМО                              │
│    Ценность резервной копии: КРИТИЧЕСКАЯ                                     │
└──────────────────────────────────────────────────────────────────────────────┘
```

| Категория | Теряется, если кластер погибает? | Механизм восстановления | Реалистичный RTO |
|---|---|---|---|
| 1 — объявленное | Нет | `terraform apply` + GitOps-согласование | 30–90 мин |
| 2 — сгенерированное | Неважно | Контроллеры пересоздают | секунды |
| 3 — императивное | **Да** | Velero, или повторная выдача через оператор | минуты–часы, или ре-бутстрап |
| 4 — данные PV | **Да** | Velero + снимки CSI, или нативный бэкап БД | минуты–часы |

> **Ключевая мысль:** При зрелом GitOps **бэкап etcd близок к бесполезному для восстановления
> приложений и всё ещё существенен для восстановления кластера.** Объекты в etcd регенерируются из
> Git; что *не* в Git — то самое, что вам нужно — Secret'ы, выданные операторами, привязки PV↔PVC,
> и данные на томах. Команды, запускающие GitOps и одновременно ночные снимки etcd, часто имеют
> непротестированный путь восстановления ровно для того состояния, которое важно.

**Честная таблица решений:**

| Сценарий | Корректный путь восстановления |
|---|---|
| Кто-то удалил Deployment | `git revert` + sync. Бэкап не задействован. |
| Кто-то удалил namespace с PVC | **Velero namespace restore** (объекты + данные тома) |
| Плохое обновление CRD повредило кастомные ресурсы | **Velero selective restore** объектов этого CRD |
| Потерян кворум etcd, data-директория повреждена | **Восстановление снимка etcd** |
| Весь кластер/регион исчез | **Пересборка из IaC + GitOps, затем Velero-restore данных PV** |
| Таблица БД удалена в 14:03 | **Database PITR** (не Velero — см. `12-databases-storage`) |

**Подводный камень:** Резервирование и восстановление категории 2 активно вредно. Восстановление
устаревших объектов `EndpointSlice`, старых `ReplicaSet`'ов, или полей `.status` сбивает с толку
контроллеры и может привести к отправке трафика на поды, которых уже не существует. Velero
исключает большинство из них по умолчанию (`events`, `nodes`, `endpoints` через дефолты
`--exclude-resources` и метку `velero.io/exclude-from-backup`) — не переопределяйте это без причины.

---

## Снимок и восстановление etcd

### Снятие снимка

```bash
ETCDCTL_API=3 etcdctl \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /backup/etcd-$(date -u +%Y%m%dT%H%M%SZ).db
```

```
{"level":"info","msg":"created temporary db file","path":"/backup/etcd-20261129T021500Z.db.part"}
{"level":"info","msg":"fetching snapshot","endpoint":"https://127.0.0.1:2379"}
{"level":"info","msg":"fetched snapshot","took":"4.112s","size":"812 MB"}
Snapshot saved at /backup/etcd-20261129T021500Z.db
```

```bash
# Проверить, что он читаем, и отметить ревизию — снимок, который нельзя прочитать, не бэкап
$ etcdutl snapshot status /backup/etcd-20261129T021500Z.db --write-out=table
+----------+-----------+------------+------------+
|   HASH   | REVISION  | TOTAL KEYS | TOTAL SIZE |
+----------+-----------+------------+------------+
| c7bd3a19 |  48213776 |     118442 |     812 MB |
+----------+-----------+------------+------------+
```

> **Ключевая мысль:** `snapshot save` — это **консистентное на момент времени чтение всего
> keyspace'а**, обслуживаемое одним членом. Это не требует координации кворума и не
> приостанавливает записи. Это также **незашифровано на диске, если не использовался
> `EncryptionConfiguration`** — снимок содержит каждый Secret в кластере в том виде, в котором
> etcd его хранил. Относитесь к файлу снимка как к credential'у уровня cluster-admin. См.
> `kubernetes-security-hardening-cis.deep-dive.md`.

### Восстановление — полная, корректная процедура

Восстановление — это **не** «вернуть файл на место». `snapshot restore` создаёт совершенно новую
data-директорию с **новым cluster ID**; здесь сначала восстанавливается один член.

```bash
# ── 0. СНАЧАЛА ОСТАНОВИТЬ ВСЁ ────────────────────────────────────────────────
# На КАЖДОМ control-plane узле: остановить apiserver, чтобы ничего не писало во время восстановления.
sudo mv /etc/kubernetes/manifests/kube-apiserver.yaml /root/
sudo mv /etc/kubernetes/manifests/etcd.yaml           /root/
sudo crictl ps | grep -E 'etcd|apiserver'    # подтвердить, что исчезли

# ── 1. СОХРАНИТЬ повреждённую data-директорию (криминалистика + второй шанс) ─
sudo mv /var/lib/etcd /var/lib/etcd.broken-$(date -u +%s)

# ── 2. ВОССТАНОВИТЬ в НОВУЮ data-директорию, ОДИН ЧЛЕН ───────────────────────
sudo etcdutl snapshot restore /backup/etcd-20261129T021500Z.db \
  --name            cp-1 \
  --initial-cluster cp-1=https://10.20.1.11:2380 \
  --initial-advertise-peer-urls https://10.20.1.11:2380 \
  --initial-cluster-token etcd-restored-20261129 \
  --data-dir /var/lib/etcd
```

```
2026-11-29T06:02:11Z  info  restoring snapshot  {"path": "/backup/etcd-20261129T021500Z.db",
  "wal-dir": "/var/lib/etcd/member/wal", "data-dir": "/var/lib/etcd",
  "snap-dir": "/var/lib/etcd/member/snap"}
2026-11-29T06:02:14Z  info  added member  {"cluster-id": "9f1c42b7e8aa1d30",
  "member-id": "8e9e05c52164694d", "added-peer-id": "8e9e05c52164694d"}
2026-11-29T06:02:14Z  info  restored snapshot
```

```bash
# ── 3. Направить статический под etcd на восстановленную директорию, кластер из одного члена ──
sudo sed -i 's|--initial-cluster=.*|--initial-cluster=cp-1=https://10.20.1.11:2380|' /root/etcd.yaml
sudo sed -i 's|--initial-cluster-state=.*|--initial-cluster-state=new|'              /root/etcd.yaml
sudo sed -i 's|--initial-cluster-token=.*|--initial-cluster-token=etcd-restored-20261129|' /root/etcd.yaml
sudo mv /root/etcd.yaml /etc/kubernetes/manifests/

# ── 4. Проверить, что один член здоров, ДО добавления кого-либо обратно ──────
sudo ETCDCTL_API=3 etcdctl --endpoints=https://10.20.1.11:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint status --write-out=table
# +---------------------------+------------------+---------+---------+-----------+
# |         ENDPOINT          |        ID        | VERSION | DB SIZE | IS LEADER |
# +---------------------------+------------------+---------+---------+-----------+
# | https://10.20.1.11:2379   | 8e9e05c52164694d | 3.5.16  |  812 MB |      true |
# +---------------------------+------------------+---------+---------+-----------+

# ── 5. Вернуть apiserver, подтвердить, что кластер читает ────────────────────
sudo mv /root/kube-apiserver.yaml /etc/kubernetes/manifests/
kubectl get nodes

# ── 6. ТОЛЬКО ТЕПЕРЬ масштабироваться обратно до 3 членов, по одному за раз ──
# На cp-1: объявить нового члена ДО его запуска
sudo etcdctl member add cp-2 --peer-urls=https://10.20.1.12:2380
# → выводит ETCD_INITIAL_CLUSTER / ETCD_INITIAL_CLUSTER_STATE=existing

# На cp-2: стереть старую data-директорию, установить --initial-cluster-state=existing, запустить etcd
sudo rm -rf /var/lib/etcd && sudo mv /root/etcd.yaml /etc/kubernetes/manifests/
# дождаться, пока cp-2 сообщит о здоровье, ЗАТЕМ повторить для cp-3
```

### Оговорки, которые приводят к неудачным восстановлениям

| Оговорка | Что идёт не так | Корректная обработка |
|---|---|---|
| **Новый cluster ID** | Выжившие члены отклоняют восстановленного члена: `cluster ID mismatch` | Каждый член должен быть пересобран из того же восстановления, со стёртой data-директорией |
| **Несогласованное восстановление нескольких членов** (разные снимки, `--initial-cluster` или token) | Члены не образуют один кластер или их данные различаются | Восстановить каждого члена из **одного и того же** снимка с одинаковыми `--initial-cluster` и token (у каждого свои `--name` и peer URL) либо восстановить одного и добавить остальных через `member add` |
| **Не остановлен apiserver первым** | Записи попадают в старый etcd во время восстановления и теряются; клиенты видят дёргающееся состояние | Сначала убрать манифесты статических подов, подтвердить через `crictl ps` |
| **Не стёрт `/var/lib/etcd` на остальных членах** | Они переподключаются со старым WAL и старым cluster ID | `rm -rf` data-директорию на каждом не-восстановленном члене |
| **`--data-dir` уже существует** | `etcdutl` отказывает: `data-dir "…" exists` | Убрать старую в сторону; никогда не восстанавливать поверх неё |
| **Снимок старше текущего CA / сертификаты ротированы с тех пор** | Восстановленные объекты ссылаются на SA-токены, подписанные ключом, которого больше не существует | Резервировать `/etc/kubernetes/pki` вместе с каждым снимком etcd |
| **Изменения в процессе с момента снимка** | Поды, работающие в кластере, отсутствуют в восстановленном etcd; kubelet сообщает о них как об orphan'ах, и контроллеры их удаляют | Ожидайте шторм согласования; выполните drain нагрузок, если дельта большая |

**Подводный камень:** Снимок бесполезен без `/etc/kubernetes/pki/`. Ключ подписи ServiceAccount
(`sa.key`) подписывает каждый токен ServiceAccount; CA etcd и apiserver'а подписывают каждый
сертификат компонента. Восстановите etcd с *другим* `sa.key`, и **каждый под в кластере**
немедленно провалит валидацию токена. Резервируйте директорию PKI в той же задаче, в тот же бакет,
с тем же retention.

```bash
tar czf /backup/pki-$(date -u +%Y%m%dT%H%M%SZ).tgz -C /etc/kubernetes pki
```

**Управляемые control plane (EKS/GKE/AKS) вообще не предоставляют доступ к etcd.** Вы не можете
снять его снимок, и вы не можете его восстановить. На этих платформах **Velero — не оптимизация,
это единственный существующий бэкап объектов кластера.**

---

## Архитектура Velero

```
┌───────────────────────── Кластер Kubernetes ──────────────────────────────┐
│                                                                           │
│  ┌──────────────────────────────────────────────────┐                     │
│  │ Deployment velero (ns: velero)                   │                     │
│  │  ├── backup-controller      наблюдает за Backup CR│                     │
│  │  ├── restore-controller     наблюдает за Restore CR│                    │
│  │  ├── schedule-controller    cron → объекты Backup │                     │
│  │  ├── gc-controller          обеспечивает TTL       │                     │
│  │  └── backup-repo-controller репозитории kopia      │                   │
│  └────────┬─────────────────────────────────┬───────┘                     │
│           │ обнаруживает + читает ВСЕ объекты API│                         │
│           │ (динамический клиент, discovery API) │                        │
│           ▼                                 │                             │
│   kube-apiserver                            │                             │
│           ▲                                 │                             │
│           │ CR CSI VolumeSnapshot           │                             │
│  ┌────────┴──────────┐                      │                             │
│  │ snapshot-controller│                     │                             │
│  │ + драйвер CSI      │                     │                             │
│  └───────────────────┘                      │                             │
│                                             │                             │
│  ┌──────────────────────────────────────────▼───────┐                     │
│  │ DaemonSet node-agent (было: DaemonSet restic)    │                     │
│  │  hostPath /var/lib/kubelet/pods                  │                     │
│  │  kopia → загрузка файлов (restic убран в 1.19)   │                     │
│  └──────────────────────────────────────────────────┘                     │
└───────────────────────────────────────────┬───────────────────────────────┘
                                            │
   ┌────────────────────────────────────────▼────────────────────────────────┐
   │ BackupStorageLocation   s3://backups/velero/                            │
   │   backups/<name>/                                                       │
   │     velero-backup.json          метаданные                              │
   │     <name>.tar.gz               ВСЕ объекты API, сжатое дерево JSON     │
   │     <name>-logs.gz              лог бэкапа                              │
   │     <name>-volumesnapshots.json.gz   хендлы снимков CSI                 │
   │     <name>-podvolumebackups.json.gz  ссылки kopia                       │
   │   kopia/<ns>/                   контент-адресуемые данные уровня файлов │
   ├─────────────────────────────────────────────────────────────────────────┤
   │ VolumeSnapshotLocation  (нативные облачные снимки живут в ОБЛАКЕ,       │
   │                          не в бакете — привязаны к региону!)            │
   └─────────────────────────────────────────────────────────────────────────┘
```

| CRD | Назначение |
|---|---|
| `Backup` | Одна операция резервного копирования + её статус |
| `Restore` | Одна операция восстановления |
| `Schedule` | Cron-спецификация, создающая объекты `Backup` |
| `BackupStorageLocation` (BSL) | Куда идут метаданные объектов и данные kopia |
| `VolumeSnapshotLocation` (VSL) | Куда идут снимки облачных томов |
| `PodVolumeBackup` / `PodVolumeRestore` | Рабочие единицы на уровне тома для node-agent'а |
| `DataUpload` / `DataDownload` | Рабочие единицы Snapshot Data Movement (v1.12+) |
| `BackupRepository` | Репозиторий kopia, один на namespace+BSL |
| `DeleteBackupRequest` | Асинхронное удаление, включая удалённые объекты |

---

## Два пути резервного копирования томов

Это самое важное решение в Velero, и команды регулярно его ошибаются.

| | **CSI / облачный снимок** | **Резервное копирование файловой системы (FSB)** — kopia |
|---|---|---|
| Механизм | CR `VolumeSnapshot` → драйвер CSI → облачный API снимков | node-agent читает примонтированную файловую систему под `/var/lib/kubelet/pods` и загружает файлы |
| Скорость | **Секунды** (copy-on-write на уровне хранилища) | Минуты–часы (пропорционально размеру данных, в первый раз) |
| Инкрементальность | Да, на уровне хранилища | **Да**, контент-адресуемая дедупликация между бэкапами |
| Куда попадают данные | **Хранилище снимков облачного провайдера, в том регионе** | **Ваш объектный бакет** — BSL |
| Восстановление в другом регионе | Требует явного шага копирования снимка | **Нативно** — просто укажите на бакет |
| Восстановление между облаками / провайдерами | **Невозможно** | **Да** |
| Работает с `emptyDir` / NFS / локальным PV (`hostPath` не поддерживается) | Нет | **Да** |
| Требует драйвер CSI с поддержкой снимков | **Да** | Нет |
| Консистентность приложения | Только crash-consistent (нужны хуки) | Только crash-consistent (нужны хуки) |
| Влияние на производительность нагрузки | Пренебрежимо | **Значительное** — читает каждый файл, насыщает I/O узла |
| Включается через | `--features=EnableCSI` + `VolumeSnapshotClass`, помеченный `velero.io/csi-volumesnapshot-class: "true"` | `--use-node-agent`, плюс per-volume opt-in/out аннотации |

**Snapshot Data Movement (v1.12+)** — третий вариант и всё чаще правильный выбор по умолчанию:
взять **CSI-снимок**, затем заставить node-agent примонтировать этот снимок и загрузить его
содержимое в BSL через kopia. Вы получаете скорость снимка *и* переносимость бакета.

```yaml
# Включается на уровне бэкапа
spec:
  snapshotMoveData: true
  datamover: velero
```

| Путь | Скорость | Переносимость | Влияние на нагрузку |
|---|---|---|---|
| Только CSI-снимок | ★★★ | ✗ | ★★★ |
| FSB (kopia) | ★ | ★★★ | ★ |
| **Snapshot Data Movement** | ★★ | ★★★ | ★★★ |

### Включение/исключение томов из FSB

```yaml
# По умолчанию opt-IN: FSB резервирует только тома, названные в этой аннотации.
# (тома hostPath не поддерживаются ни в одном режиме.)
metadata:
  annotations:
    backup.velero.io/backup-volumes: data,wal
---
# Режим opt-OUT (--default-volumes-to-fs-backup): все тома пода; лишние исключаются явно.
metadata:
  annotations:
    backup.velero.io/backup-volumes-excludes: cache,tmp
```

**Подводный камень:** Тома `emptyDir` **резервируются** через FSB в режиме opt-out.
Под с 40 ГиБ scratch-директорией `emptyDir` молча добавляет 40 ГиБ к каждому бэкапу, замедляет
узел до ползания во время окна, и восстанавливает мусор. Проверяйте
`backup-volumes-excludes` для всего со scratch-пространством, и проверяйте
`velero backup describe --details` на размеры томов.

---

## Хуки резервного копирования — делаем бэкапы консистентными на уровне приложения

Снимок тома захватывает диск в процессе записи. Для базы данных это означает воспроизведение WAL
при восстановлении; пофайловая копия живой data-директории может оказаться непригодной. Хуки выполняют
команды **внутри контейнера** вокруг бэкапа тома — каждый хук это отдельный exec.

```yaml
metadata:
  annotations:
    # ── PRE: выполняется ДО снимка/загрузки для томов этого пода ──
    pre.hook.backup.velero.io/container: postgres
    pre.hook.backup.velero.io/command: >-
      ["/bin/bash","-c","psql -U postgres -c CHECKPOINT"]
    pre.hook.backup.velero.io/timeout: 3m
    pre.hook.backup.velero.io/on-error: Fail        # Fail | Continue

    # Здесь нет pg_backup_start/stop: такая backup-сессия должна жить в одном соединении
    # и прерывается, как только psql внутри хука завершается.
    # Атомарный снимок одного тома с данными и WAL восстановим и без неё;
    # CHECKPOINT лишь сокращает replay WAL. Для нескольких томов или файловых копий нужен
    # нативный бэкап базы (pg_basebackup, архивирование WAL или оператор).
```

Хуки также можно объявлять **на объекте Backup**, выбирая поды по меткам — предпочтительнее,
потому что это держит заботы о бэкапе вне манифестов приложения:

```yaml
apiVersion: velero.io/v1
kind: Backup
spec:
  hooks:
    resources:
      - name: pg-checkpoint
        includedNamespaces: [payments]
        labelSelector:
          matchLabels: { app: postgres, role: primary }
        pre:
          - exec:
              container: postgres
              command: ["/bin/bash","-c","psql -U postgres -c CHECKPOINT"]
              timeout: 3m
              onError: Fail
        # Post-хук не нужен: после CHECKPOINT нечего отменять.
        # Post-хуки подходят для обратимых шагов: fsfreeze --unfreeze после
        # заморозки файловой системы в pre-хуке или удаление файла дампа,
        # записанного pre-хуком на том. Каждый exec — новый процесс.
```

| Фаза хука | Когда | Эффект `on-error: Fail` |
|---|---|---|
| `pre.hook.backup` | До того, как тома этого пода засняты/загружены | **Весь бэкап** помечается `PartiallyFailed`, и тома этого пода пропускаются |
| `post.hook.backup` | После, безусловно | Бэкап помечается `PartiallyFailed`; снимок всё ещё существует |
| `post.hook.restore` (`InitRestoreHook` / exec) | После того, как под запущен после восстановления | Restore помечается `PartiallyFailed` |

> **Ключевая мысль:** `pre`-хук с `on-error: Fail` — единственная конфигурация, дающая вам
> *безопасный* режим отказа. С `Continue` провалившийся pre-хук с `pg_dump` производит бэкап,
> выглядящий **зелёным во всех дашбордах**, но без консистентной копии. Бэкапы, лгущие о своей
> собственной консистентности, хуже, чем отсутствие бэкапов, потому что они вытесняют реальный
> план восстановления.

**Подводный камень:** Хук `exec` выполняется через подресурс `exec` пода, что требует оболочку и
клиентский бинарник **внутри контейнера**. У distroless-образов нет ни того, ни другого — хук
падает с `exec: "psql": executable file not found in $PATH`. Либо поставляйте sidecar с
инструментарием, либо используйте собственный механизм резервного копирования оператора БД и
позвольте Velero резервировать только метаданные оператора.

---

## Расписания, TTL и retention

```yaml
apiVersion: velero.io/v1
kind: Schedule
metadata:
  name: daily-full
  namespace: velero
spec:
  schedule: "CRON_TZ=Asia/Manila 0 2 * * *"   # часовой пояс задаётся внутри cron-строки
  # в ScheduleSpec нет поля часового пояса; без CRON_TZ действует часовой пояс сервера
  useOwnerReferencesInBackup: false     # true → удаление Schedule удаляет её Backup'ы
  template:
    ttl: 720h0m0s                       # 30 дней — ЕДИНСТВЕННЫЙ контроль retention у Velero
    includedNamespaces: ["*"]
    excludedNamespaces: [kube-system, velero, kube-node-lease]
    excludedResources:
      - events
      - events.events.k8s.io
      - nodes
      - pods.metrics.k8s.io
    snapshotVolumes: true
    snapshotMoveData: true
    defaultVolumesToFsBackup: false
    storageLocation: s3-primary
    volumeSnapshotLocations: [aws-eu-west-1]
    hooks:
      resources: [ ... ]
```

| Поле | Эффект |
|---|---|
| `ttl` | По истечении этого gc-controller удаляет Backup CR **и** его удалённые данные |
| `includedNamespaces: ["*"]` | Все namespace, включая созданные позже |
| `excludedResources` | Убирает шум и состояние категории 2 |
| `includeClusterResources` | `null` = включать, только если резервируются все namespace; `true`/`false` для принудительного значения |
| `orLabelSelectors` | Несколько селекторов, объединённых через ИЛИ (v1.10+) |
| `snapshotVolumes: false` | Только объекты — быстро, полезно для страховочного бэкапа перед изменением |

**У Velero нет retention по схеме GFS (grandfather-father-son).** Есть только плоский TTL на
бэкап. GFS требует нескольких Schedule:

```yaml
# Три расписания, три TTL
daily-full    "0 2 * * *"      ttl: 168h    # 7 дней
weekly-full   "0 3 * * 0"      ttl: 1440h   # 60 дней
monthly-full  "0 4 1 * *"      ttl: 8760h   # 365 дней
```

**Подводный камень:** `kubectl delete backup` удаляет только CR `Backup`; данные остаются в
object storage, и sync-контроллер создаёт CR заново. **Удалённые данные** убирает
`velero backup delete` (через `DeleteBackupRequest`). Удаление целого namespace `velero` или
восстановление из старого снимка etcd тоже не удаляет удалённые данные: синхронизация бэкапов
(каждые `--backup-sync-period`, по умолчанию 1 мин) находит их снова. Установите **политику
object-lock/immutability на бакете**, чтобы скомпрометированный кластер не мог удалить
собственные бэкапы.

---

## Семантика восстановления

```bash
velero restore create prod-ns-restore \
  --from-backup daily-full-20261129020013 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --existing-resource-policy update \
  --wait
```

| Флаг / поле | Поведение |
|---|---|
| `--namespace-mappings old:new` | Восстановить в **другой namespace**. Переписывает `metadata.namespace` на каждом объекте |
| `--existing-resource-policy` | `none` (по умолчанию — пропустить существующие объекты) или `update` (пропатчить их) |
| `--include-resources` / `--exclude-resources` | Выборочное восстановление по kind |
| `--selector` | Подмножество на основе меток |
| `--restore-volumes=false` | Только объекты; PVC привязываются ни к чему |
| `--status-include-resources` | Восстановить `.status` для конкретных kind'ов (редко; обычно неверно) |

**Что Velero всегда переписывает или отбрасывает при восстановлении:**

- `metadata.uid`, `resourceVersion`, `selfLink`, `creationTimestamp` — убираются.
- `spec.clusterIP` у Service'ов — **очищается** (выделяется новый), если не headless.
- `spec.nodeName` у Pod'ов — очищается.
- `PersistentVolume.spec.claimRef.uid` — переписывается, чтобы совпадать с новым PVC.
- NodePorts — по умолчанию сохраняются; `--preserve-nodeports=false` для переаллокации.

### Порядок восстановления

Velero восстанавливает в **фиксированном порядке приоритета**, так чтобы зависимости существовали
до их зависимых:

```
CustomResourceDefinition → Namespace → StorageClass → VolumeSnapshotClass
  → VolumeSnapshotContent → VolumeSnapshot → PersistentVolume → PersistentVolumeClaim
  → ServiceAccount → Secret → ConfigMap → LimitRange → Pod
  → ReplicaSet → Clusters/ClusterResourceSet → …всё остальное в алфавитном порядке
```

**Подводный камень:** `--namespace-mappings` переписывает `metadata.namespace`, но **не
переписывает ссылки внутри тел объектов**. ConfigMap, содержащий
`host: postgres.payments.svc.cluster.local`, хост Ingress'а, `destination.namespace` ArgoCD, или
аннотация ServiceAccount с ARN IAM-роли, скоупленной к старому namespace — всё это переживает без
изменений и всё ломается. Ремаппинг namespace — *механическое* переименование, а не семантическое;
заложите время на grep восстановленных манифестов на старое имя namespace.

---

## Миграция кластера с Velero

Объектная модель Velero делает межкластерную миграцию first-class сценарием — с ограничениями.

```bash
# На ИСХОДНОМ кластере
velero backup create migrate-2026q4 \
  --include-namespaces payments,shop,data \
  --snapshot-move-data \
  --wait

# На ЦЕЛЕВОМ кластере: установить Velero, указывающий на ТОТ ЖЕ бакет, СНАЧАЛА READ-ONLY
velero install \
  --provider aws --plugins velero/velero-plugin-for-aws:v1.15.0 \
  --bucket prod-velero-backups --backup-location-config region=eu-west-1 \
  --use-node-agent --features=EnableCSI
velero backup-location set default --access-mode=ReadOnly   # никогда не позволяйте новому кластеру делать GC бэкапов источника

velero backup get          # контроллер синхронизации обнаруживает migrate-2026q4 в течение ~1 мин
velero restore create --from-backup migrate-2026q4 --wait
```

| Требование | Почему |
|---|---|
| У целевого установлены **те же CRD** (или они в бэкапе) | Иначе кастомные ресурсы недекодируемы |
| Версия Kubernetes целевого в пределах **одного минора** от источника | Версии API всё ещё должны обслуживаться |
| `--snapshot-move-data` или FSB при пересечении региона/облака | Облачные снимки привязаны к региону и провайдеру |
| Имена StorageClass совпадают, или **restore item action** их переназначает | PVC ссылаются на класс по имени |
| BSL на целевом установлен в `ReadOnly` | Предотвращает удаление бэкапов источника gc-controller'ом нового кластера |

**Подводный камень:** Восстановление в кластер с **другим дефолтным StorageClass** молча
перепровижинит тома на другом хранилище — нагрузка gp3, приземляющаяся на HDD `standard`, или
нагрузка RWX, приземляющаяся на класс RWO, и никогда не планирующаяся. Используйте `ConfigMap` с
меткой плагина `velero.io/change-storage-class`, чтобы переназначить явно:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: change-storage-class-config
  namespace: velero
  labels:
    velero.io/plugin-config: ""
    velero.io/change-storage-class: RestoreItemAction
data:
  gp2: gp3-wffc            # старое имя класса → новое имя класса
  premium-rwo: ssd-csi
```

---

## Cluster DR: реалистичный RTO и аргумент rebuild-vs-restore

### Сколько реально стоит полная пересборка кластера

| Фаза | Механизм | Реалистичная длительность |
|---|---|---|
| Провижининг VPC/подсетей/IAM/control plane | Terraform/Terragrunt (`04-terraform-terragrunt`) | 15–25 мин (сам control plane EKS ~10 мин) |
| Группы узлов достигают Ready | ASG/Karpenter + bootstrap | 5–10 мин |
| Add-on'ы платформы (CNI, CSI, cert-manager, ingress, mesh, ArgoCD) | Bootstrap GitOps | 10–20 мин |
| Объекты приложений согласованы | Sync app-of-apps через ArgoCD/Flux | 10–30 мин |
| **Не-декларативные Secret'ы переизданы** | cert-manager, ESO, bootstrap оператора | 5–30 мин (или заблокировано — см. ниже) |
| **Данные PV восстановлены** | Velero / нативное восстановление БД | **минуты до многих часов** — пропорционально данным |
| Переключение DNS + прогрев | Route53/traffic manager + заполнение кеша | 5–30 мин |
| **Общий RTO (stateless)** | | **45–90 минут** |
| **Общий RTO (stateful, 2 ТБ)** | | **4–12 часов**, полностью доминируется данными |

> **Ключевая мысль — "скот, а не питомцы", применённое честно:** для **stateless**-нагрузок
> пересборка из IaC + Git *быстрее, безопаснее и лучше протестирована*, чем восстановление
> кластера. Путь пересборки отрабатывается каждый раз, когда вы создаёте dev-кластер; путь
> восстановления отрабатывается только во время инцидента. Для **stateful**-нагрузок аргумент
> полностью инвертируется: узкое место — это байты на диске, и никакой объём декларативного
> инструментария не заставит 2 ТБ двигаться быстрее. **Разделяйте ваш план DR по этой линии**, а
> не по границам кластера.

### Где rebuild-from-Git тихо проваливается

| Пробел | Симптом во время DR | Смягчение |
|---|---|---|
| Secret'ы существуют только в кластере | Приложения CrashLoop из-за отсутствующих учётных данных; в Git нечего восстанавливать | **External Secrets Operator** / Vault / SOPS-in-Git, чтобы Secret'ы тоже были декларативны |
| cert-manager должен переиздать 400 сертификатов | ACME **rate limit**: 50 сертификатов на зарегистрированный домен в неделю | Velero-restore Secret'ов сертификатов; или wildcard; или приватный CA |
| Состояние, инициализированное оператором (пользователи БД, слоты репликации) | Оператор согласует в пустую БД и падает | Документируйте порядок bootstrap'а; держите бэкапы на уровне оператора |
| Привязки PVC↔PV | Восстановленные PVC привязываются к свежепровижиненным пустым томам | Velero восстанавливает PV + claimRef вместе; никогда не восстанавливайте PVC отдельно |
| Объекты с областью кластера, не в Git (вручную созданные CRD, конфиги webhook'ов) | Admission webhook'и отсутствуют → политика молча не применяется | `velero backup --include-cluster-resources=true` как страховочная сетка |
| Реестр образов в том же упавшем регионе | Ничего не может быть вытянуто | Межрегиональная репликация реестра |

**Подводный камень:** ACME rate limit — самый распространённый сюрприз DR. Кластер с 400
сертификатами, управляемыми cert-manager'ом, пытающийся переиздать их все во время пересборки,
получает 50 и затем жёстко падает на неделю. Либо резервируйте Secret'ы `kubernetes.io/tls` через
Velero (они восстанавливаются мгновенно и остаются валидными), либо используйте приватный CA.
Обнаружьте это во время game day, а не во время аварии.

---

## Разобранный пример: восстановление namespace в другой кластер, с хуком БД

**Сценарий.** Namespace `payments` в `prod-eu` должен быть восстановлен в `dr-eu-west-2` для
квартального DR-упражнения: 1 StatefulSet Postgres (PVC 180 ГиБ), 1 Deployment API, Secret'ы,
выданные cert-manager'ом и External Secrets, и ConfigMap-управляемая миграционная задача.

### Шаг 0 — Предусловия

```bash
# Исходный кластер: класс снимков CSI должен быть помечен, чтобы Velero мог его найти
$ kubectl get volumesnapshotclass -o custom-columns='NAME:.metadata.name,DRIVER:.driver,LABEL:.metadata.labels'
NAME            DRIVER             LABEL
ebs-snapclass   ebs.csi.aws.com    map[velero.io/csi-volumesnapshot-class:true]

$ velero version
Client: v1.19.0
Server: v1.19.0

$ kubectl -n velero get bsl,vsl
NAME                                  PHASE       LAST VALIDATED   AGE
backupstoragelocation/s3-primary      Available   38s              412d
NAME                                              AGE
volumesnapshotlocation/aws-eu-west-1              412d
```

### Шаг 1 — Бэкап с checkpoint-хуком перед снимком

```yaml
# backup-payments.yaml
apiVersion: velero.io/v1
kind: Backup
metadata:
  name: payments-dr-20261129
  namespace: velero
spec:
  includedNamespaces: [payments]
  includeClusterResources: true          # CRD, ClusterRole, от которых зависит ns
  excludedResources: [events, events.events.k8s.io]
  storageLocation: s3-primary
  volumeSnapshotLocations: [aws-eu-west-1]
  snapshotVolumes: true
  snapshotMoveData: true                 # CSI-снимок → kopia → бакет (с возможностью кросс-региона)
  ttl: 168h0m0s
  hooks:
    resources:
      - name: pg-checkpoint
        includedNamespaces: [payments]
        labelSelector:
          matchLabels:
            app.kubernetes.io/name: postgres
            role: primary
        pre:
          - exec:
              container: postgres
              command:
                - /bin/bash
                - -c
                - |
                  set -euo pipefail
                  psql -U postgres -At -c "CHECKPOINT;"
                  echo "checkpoint done, redo LSN: $(psql -U postgres -At -c 'SELECT redo_lsn FROM pg_control_checkpoint()')"
              timeout: 5m
              onError: Fail              # нездоровая база должна ПРОВАЛИТЬ бэкап, а не молча пройти
```

```bash
$ kubectl apply -f backup-payments.yaml
$ velero backup describe payments-dr-20261129 --details
Name:         payments-dr-20261129
Phase:        Completed
Namespaces:   Included: payments
Started:      2026-11-29 02:00:13 +0800
Completed:    2026-11-29 02:07:41 +0800

Resource List:
  apps/v1/Deployment:          payments/payments-api
  apps/v1/StatefulSet:         payments/postgres
  v1/PersistentVolumeClaim:    payments/data-postgres-0
  v1/PersistentVolume:         pvc-3f91ad22-...
  v1/Secret:                   payments/pg-superuser, payments/payments-tls, payments/stripe-key
  v1/ConfigMap:                payments/migration-scripts, payments/kube-root-ca.crt
  v1/Service:                  payments/postgres-headless, payments/payments-api
  v1/ServiceAccount:           payments/payments-api
  batch/v1/Job:                payments/db-migrate-v41

Backup Volumes:
  CSI Snapshots:
    payments/data-postgres-0:
      Snapshot: snap-0d4f219a8c3b7e215
      Data Movement:
        Operation ID: du-9f21ac...
        Data Mover:   velero
        Uploader Type: kopia
        Snapshot Size: 180 GiB  (transferred: 41.2 GiB after dedup/compression)

HooksAttempted:  1
HooksFailed:     0
```

```bash
# Доказать, что хук реально выполнился — этот шаг проверки команды пропускают
$ velero backup logs payments-dr-20261129 | grep -iE 'hook|checkpoint'
time="..." level=info msg="running exec hook" hookName=pg-checkpoint hookPhase=pre pod=payments/postgres-0
time="..." level=info msg="stdout: checkpoint done, redo LSN: 7F/2A1C0480" hookPhase=pre
```

### Шаг 2 — Подготовка целевого кластера

```bash
$ kubectl config use-context dr-eu-west-2

# Установить Velero против ТОГО ЖЕ бакета, read-only, чтобы DR не мог делать GC бэкапов prod'а
velero install \
  --provider aws \
  --plugins velero/velero-plugin-for-aws:v1.15.0 \
  --bucket prod-velero-backups \
  --prefix velero \
  --backup-location-config region=eu-west-1 \
  --snapshot-location-config region=eu-west-2 \
  --use-node-agent \
  --features=EnableCSI \
  --namespace velero

velero backup-location set default --access-mode=ReadOnly

# Имена StorageClass различаются между двумя кластерами — явно переназначить
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: change-storage-class-config
  namespace: velero
  labels:
    velero.io/plugin-config: ""
    velero.io/change-storage-class: RestoreItemAction
data:
  gp3-prod: gp3-dr
EOF
```

```bash
$ velero backup get
NAME                      STATUS      CREATED                         EXPIRES   STORAGE LOCATION
payments-dr-20261129      Completed   2026-11-29 02:00:13 +0800       6d        default
```

### Шаг 3 — Восстановление в переназначенный namespace

```bash
velero restore create payments-dr-test \
  --from-backup payments-dr-20261129 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --existing-resource-policy none \
  --wait
```

```
Restore request "payments-dr-test" submitted successfully.
Waiting for restore to complete.
...........................................................
Restore completed with status: PartiallyFailed.
```

```bash
$ velero restore describe payments-dr-test --details
Phase:  PartiallyFailed (run `velero restore logs payments-dr-test` for more information)

Errors:
  Namespaces:
    payments-dr:
      error restoring jobs.batch/payments-dr/db-migrate-v41: Job.batch "db-migrate-v41"
        is invalid: spec.selector: Invalid value: ... field is immutable

Warnings:
  Cluster:  could not restore, CustomResourceDefinition "externalsecrets.external-secrets.io"
            already exists and is different
  Namespaces:
    payments-dr:
      could not restore, Secret "payments-tls" already exists. Warning: the in-cluster version is different

Restore Item Operations:
  Operation for persistentvolumeclaims payments-dr/data-postgres-0:
    Restore Item Action Plugin:  velero.io/csi-pvc-restorer
    Operation ID:                dd-1a7f...
    Phase:                       Completed
    Progress:                    193273528320 of 193273528320 complete (Bytes)
    Progress description:        Completed
```

### Шаг 4 — Разбор двух отказов

| Проблема | Причина | Действие |
|---|---|---|
| `Job db-migrate-v41` — неизменяемый `spec.selector` | Velero восстановил Job *включая* сгенерированный контроллером селектор `controller-uid`. Job'ы **не** осмысленно восстанавливаемы | Исключить Job'ы: `--exclude-resources jobs.batch`. Миграция перезапустится из манифеста GitOps |
| `Secret payments-tls` уже существует и отличается | cert-manager в DR-кластере уже выдал собственный сертификат для DR-хостнейма | **Корректное поведение.** `--existing-resource-policy none` сохранил DR-валидный сертификат, вместо того чтобы перезаписать его prod-сертификатом для неверного хостнейма |

```bash
# Перезапустить чисто, исключив Job'ы
velero restore create payments-dr-test-2 \
  --from-backup payments-dr-20261129 \
  --include-namespaces payments \
  --namespace-mappings payments:payments-dr \
  --exclude-resources jobs.batch,events,events.events.k8s.io \
  --wait
# Restore completed with status: Completed.
```

### Шаг 5 — Верификация, в порядке, который реально доказывает восстановление

```bash
# ── 5a. Объекты существуют, тома привязаны ───────────────────────────────────
$ kubectl -n payments-dr get pvc,pod,sts,deploy
NAME                                   STATUS   VOLUME        CAPACITY   STORAGECLASS
persistentvolumeclaim/data-postgres-0  Bound    pvc-ba77c1…   180Gi      gp3-dr      # ← переназначенный класс

NAME                       READY   STATUS    RESTARTS   AGE
pod/postgres-0             1/1     Running   0          3m12s
pod/payments-api-6f9b-k2x  1/1     Running   0          3m10s

# -- 5b. Postgres восстановился из crash-consistent снимка (обычный replay WAL) --
$ kubectl -n payments-dr logs postgres-0 | grep -iE 'interrupted|recovery|redo|ready'
LOG:  database system was interrupted; last known up at 2026-11-29 02:00:41 +08
LOG:  database system was not properly shut down; automatic recovery in progress
LOG:  redo starts at 7F/2A1C0480
LOG:  redo done at 7F/2C884A18
LOG:  database system is ready to accept connections

# ^^^ Ожидаемо для снимка работающего сервера. CHECKPOINT-хук делает replay коротким:
#     redo начинается с LSN, который напечатал pre-хук.

# ── 5c. ВЕРИФИКАЦИЯ ДАННЫХ — счётчики строк и бизнес-инвариант ────────────────
$ kubectl -n payments-dr exec postgres-0 -c postgres -- \
    psql -U postgres -d payments -At -c "
      SELECT 'ledger_entries', count(*) FROM ledger_entries
      UNION ALL SELECT 'accounts', count(*) FROM accounts
      UNION ALL SELECT 'max_entry_ts', max(created_at)::text FROM ledger_entries
      UNION ALL SELECT 'balance_sum', sum(amount)::text FROM ledger_entries;"
ledger_entries|48211903
accounts|112884
max_entry_ts|2026-11-29 01:59:47.113+08
balance_sum|0.00                        # ← инвариант двойной записи держится: не повреждено

# Сравнить с ИСТОЧНИКОМ на момент бэкапа
$ kubectl --context prod-eu -n payments exec postgres-0 -c postgres -- \
    psql -U postgres -d payments -At -c \
    "SELECT count(*) FROM ledger_entries WHERE created_at <= '2026-11-29 02:00:13+08';"
48211903                                 # ← точное совпадение

# ── 5d. ВЕРИФИКАЦИЯ ПРИЛОЖЕНИЯ — единственный тест, который имеет значение ───
$ kubectl -n payments-dr port-forward svc/payments-api 8080:8080 >/dev/null 2>&1 &
$ curl -s localhost:8080/healthz/deep | jq
{ "db": "ok", "migrations": "41", "replica_lag_bytes": 0, "status": "healthy" }

$ curl -s localhost:8080/v1/accounts/112884/balance | jq
{ "account_id": 112884, "balance": "4218.55", "currency": "PHP", "as_of": "2026-11-29T01:59:47+08:00" }

# ── 5e. Измерить RTO и записать его ───────────────────────────────────────────
# бэкап завершён          02:07:41
# восстановление начато    06:14:02
# postgres Ready          06:19:38
# healthcheck приложения зелёный 06:21:11
#   → RTO восстановления данных: 7м09с для 180 ГиБ (41 ГиБ по проводу, дедуп kopia)
#   → RPO: 7м28с (окно начала бэкапа → завершения бэкапа)
```

### Шаг 6 — Чему реально научило упражнение

| Находка | Серьёзность | Фикс |
|---|---|---|
| Job'ы невосстановимы (неизменяемый селектор) | Низкая | Добавить `jobs.batch` в `excludedResources` в шаблоне Schedule |
| 180 ГиБ восстановлено как 41 ГиБ по проводу за 7 мин | — | Подтверждает жизнеспособность Snapshot Data Movement + дедупа kopia для этого датасета |
| Secret'ы cert-manager'а столкнулись; политика `none` нас спасла | **Дизайн подтверждён** | Держать `--existing-resource-policy none` как дефолт |
| ConfigMap `payments-api` всё ещё говорил `postgres.payments.svc` | **Высокая** | Ремаппинг namespace не переписывает ссылки. Используйте *короткое* имя сервиса, или шаблонизируйте namespace |
| Аннотация IRSA ServiceAccount указывала на prod IAM-роль | **Высокая** | ARN роли — scoped на namespace в её trust policy; DR нужна своя. Исключить аннотацию или пропатчить её после |
| Никто раньше этого не запускал | **Самая высокая** | Планировать квартально; обе находки "Высокая" выше были бы авариями |

> **Ключевая мысль:** *Завершение* восстановления почти ничего не доказало. Находки, которые
> имели значение — жёстко закодированный namespace в ConfigMap и ARN IRSA-роли — были найдены на
> шаге 5d, за счёт нагрузки на **приложение**, а не на инструмент бэкапа. DR-тест, останавливающийся
> на `Phase: Completed`, валидирует Velero. DR-тест, завершающийся успешной бизнес-транзакцией,
> валидирует восстановление.

**Подводный камень:** Это упражнение целиком восстанавливало в namespace в *другом* кластере.
Восстановление в **тот же** namespace на **том же** кластере, пока нагрузка работает — другая и
гораздо более опасная операция: Velero по умолчанию пропускает существующие объекты
(`--existing-resource-policy none`), так что вы получаете наполовину старый, наполовину новый
namespace с восстановленным PV, не привязанным ни к чему. Для восстановления на месте **сначала
удалите namespace**, подтвердите, что PV освобождены, затем восстановите — и примите, что это
жёсткий простой, а не горячий ремонт.
