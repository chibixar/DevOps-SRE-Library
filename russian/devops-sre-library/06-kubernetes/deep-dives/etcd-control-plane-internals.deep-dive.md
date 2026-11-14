# Глубокое погружение: внутреннее устройство etcd и control plane

> **Область охвата:** реализация Raft в etcd, движок хранения (WAL, снапшоты, MVCC, bbolt), как
> API server использует etcd (раскладка ключей, resourceVersion, кеш watch, compaction), другие
> компоненты control plane (controller-manager, выбор лидера планировщика), подбор размера,
> backup/restore и операции с членами, и то, как всё это ломается. Контекст Tier 1:
> [`../kubernetes.md`](../kubernetes.md#архитектура-control-plane). Конвейер запроса и семантика
> watch на стороне клиента:
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md).
> DR уровня кластера (Velero vs снапшоты etcd):
> [`kubernetes-backup-and-dr-velero.deep-dive.md`](kubernetes-backup-and-dr-velero.deep-dive.md).
> Обновления control plane: [`kubernetes-upgrade-strategies.deep-dive.md`](kubernetes-upgrade-strategies.deep-dive.md).

## Оглавление

- [Топология Control Plane](#топология-control-plane)
- [Raft в etcd vs учебный Raft](#raft-в-etcd-vs-учебный-raft)
- [Параметры тайминга и выборы](#параметры-тайминга-и-выборы)
- [Путь записи](#путь-записи)
- [Путь чтения и консистентность](#путь-чтения-и-консистентность)
- [Почему размер кластера должен быть нечётным](#почему-размер-кластера-должен-быть-нечётным)
- [Внутреннее устройство движка хранения](#внутреннее-устройство-движка-хранения)
- [Как Kubernetes использует etcd](#как-kubernetes-использует-etcd)
- [Механизм watch и кеш watch](#механизм-watch-и-кеш-watch)
- [Производительность и почему доминирует дисковый I/O](#производительность-и-почему-доминирует-дисковый-io)
- [Размер базы данных, compaction и дефрагментация](#размер-базы-данных-compaction-и-дефрагментация)
- [Backup и restore](#backup-и-restore)
- [Изменения членства](#изменения-членства)
- [Выбор лидера Controller Manager и Scheduler](#выбор-лидера-controller-manager-и-scheduler)
- [Управляемые control plane](#управляемые-control-plane)
- [Диагностика здоровья для SRE](#диагностика-здоровья-для-sre)
- [Режимы сбоев и отладка](#режимы-сбоев-и-отладка)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## Топология Control Plane

```
                         ┌───────────── балансировщик нагрузки :6443 ─────────────┐
                         ▼                     ▼                         ▼
                 kube-apiserver-1      kube-apiserver-2          kube-apiserver-3   (stateless,
                   │  кеш watch          │  кеш watch              │  кеш watch       все активны)
                   └──────── gRPC :2379 (клиент) ───────────────────┘
                         ▼                     ▼                         ▼
                      etcd-1  ◄── peer :2380 ──►  etcd-2  ◄── peer ──►  etcd-3     (Raft: 1 лидер)
                         ▲
 kube-controller-manager ┤  (active/standby через Lease, говорит только с apiserver)
 kube-scheduler ─────────┤  (active/standby через Lease)
 cloud-controller-mgr ───┘
```

| Компонент | Состояние | Модель HA | Говорит с |
|---|---|---|---|
| etcd | Единственное персистентное состояние | Кворум Raft, один лидер | Пирами (2380), apiserver (2379) |
| kube-apiserver | Stateless (+ кеш watch в памяти) | Все реплики активны за LB | etcd, webhook'и, kubelet'ы |
| kube-controller-manager | Stateless | Выбор лидера (Lease) | Только apiserver |
| kube-scheduler | Stateless | Выбор лидера (Lease) | Только apiserver |
| cloud-controller-manager | Stateless | Выбор лидера | apiserver, облачный API |

| Топология | Описание | Компромисс |
|---|---|---|
| Stacked | Член etcd на каждом узле control plane (дефолт kubeadm) | Меньше машин; потеря узла теряет apiserver *и* член etcd |
| Внешняя | Выделенные хосты etcd | Больше машин; независимые домены отказа и тюнинг диска |

- **Только apiserver говорит с etcd** — каждый другой компонент идёт через API; именно это
  делает RBAC, admission и веер watch обеспечиваемыми.
- **Порты** — 2379 клиент, 2380 peer, 2381 метрики/health по HTTP на kubeadm
  (`--listen-metrics-urls`).

**Подводный камень:** в stacked control plane из 3 узлов перезагрузка одного узла роняет etcd
до 2/3 — всё ещё кворум, но нулевая отказоустойчивость. Никогда не перезагружайте второй узел
control plane, пока первый член снова не покажет здоровье (`etcdctl endpoint health
--cluster`).

---

## Raft в etcd vs учебный Raft

etcd реализует Raft (диссертация Онгаро) через библиотеку `go.etcd.io/raft`, с расширениями,
важными для реального поведения:

- **Pre-vote** (включено по умолчанию с etcd 3.4, `--pre-vote`) — прежде чем увеличить свой
  term, узел спрашивает: «проголосовал бы ты за меня?». Если он не может победить, он не
  нарушает работу кластера. Это останавливает узел, который был в партиции, а затем
  присоединяется снова (чей term рос, пока он был изолирован), от принуждения кластера к
  ненужным выборам и смене лидерства при повторном присоединении.
- **CheckQuorum** — лидер, не слышащий кворум в течение таймаута выборов, уходит в отставку,
  вместо того чтобы продолжать думать, что он лидирует. В комбинации с pre-vote это также
  позволяет последователям игнорировать запросы голосов, пока они всё ещё слышат живого
  лидера.
- **ReadIndex для линеаризуемых чтений** — вместо кругового пробега через лог на каждое
  чтение, лидер записывает свой индекс коммита, подтверждает лидерство одним раундом
  heartbeat к кворуму, ждёт, пока его применённый индекс ≥ этого индекса коммита, затем
  обслуживает чтение локально. Библиотека raft также поддерживает режим чтения на основе
  lease, доверяющий часам; сервер etcd использует безопасный путь ReadIndex, так что чтения
  остаются линеаризуемыми без зависимости от границ часов.
- **Learner'ы** (3.4+) — не голосующие члены, получающие лог, но не учитывающиеся в кворуме,
  используются для безопасного добавления членов.
- **Передача лидерства** — `etcdctl move-leader <id>` передаёт лидерство перед обслуживанием
  вместо ожидания таймаута выборов.

```bash
etcdctl endpoint status --write-out=table --cluster
etcdctl member list -w table
etcdctl move-leader 8e9e05c52164694d --endpoints=https://10.0.0.11:2379
```

| Термин Raft | Поверхность etcd |
|---|---|
| Term | `RAFT TERM` в `endpoint status` |
| Индекс лога | `RAFT INDEX` (предложенный) / `RAFT APPLIED INDEX` |
| Лидер | Колонка `IS LEADER`, `etcd_server_is_leader` |
| Commit | `etcd_server_proposals_committed_total` |
| Apply | `etcd_server_proposals_applied_total` |

**Подводный камень:** `RAFT APPLIED INDEX`, отстающий от `RAFT INDEX` на одном члене на
тысячи, означает, что его цикл apply (записи bbolt) медленный — проблема диска на этом члене,
даже когда кластер всё ещё коммитит.

---

## Параметры тайминга и выборы

| Флаг | Дефолт | Рекомендация |
|---|---|---|
| `--heartbeat-interval` | 100 мс | ≈ макс. RTT до пира (или чуть выше) |
| `--election-timeout` | 1000 мс | Обычное правило ≥ 10× heartbeat; должен превышать RTT и всплески fsync; макс. 50 000 мс |
| `--snapshot-count` | 100 000 (3.2+) | Применённые записи между Raft-снапшотами |
| `--quota-backend-bytes` | 2 ГиБ | Рекомендуемый макс. ~8 ГиБ |
| `--max-request-bytes` | 1.5 МиБ | Макс. размер запроса (→ объекта) |
| `--max-txn-ops` | 128 | Операций на транзакцию |
| `--auto-compaction-mode` / `-retention` | выкл | Kubernetes компактирует через apiserver вместо этого |

**Разобранный пример — кластер между AZ:** p99 RTT между пирами между AZ = 2 мс; p99 fsync =
8 мс. Дефолты (100/1000 мс) дают обильный запас. **Межрегиональный** кластер с RTT 70 мс
нуждается в heartbeat ≈ 100 мс и таймауте выборов ≈ 1000–1500 мс *и* каждая запись платит ≥ 1
RTT до ближайшего члена кворума — задержка записи ≥ 70 мс. Именно поэтому растянутый по
регионам etcd избегают.

**Хронология выборов после падения лидера (дефолты):**

```
t=0        лидер умирает
t≈1.0-2.0с таймер выборов последователя срабатывает (рандомизирован 1×–2× election-timeout)
t+≈RTT     раунд pre-vote, затем раунд голосования → новый лидер
t+≈100мс   новый лидер шлёт heartbeat'ы; запросы apiserver в полёте падают с
           "etcdserver: leader changed" и повторяются клиентом
```

**Подводный камень:** повышение `--election-timeout` для «прекращения метания» скрывает
проблему диска или CPU-голодания и удлиняет реальный failover. Сначала исправьте причину
(`etcd_disk_wal_fsync_duration_seconds`, throttling CPU статического пода etcd).

---

## Путь записи

Трассировка одного `kubectl apply` до надёжного хранилища:

```
kube-apiserver
  │ 1. admission выполнен; кодирование в storage-версию (protobuf), шифрование, если настроено
  │ 2. etcd Txn: IF mod_revision(key) == RV THEN Put(key, value) ELSE Get(key)
  ▼
член etcd (любой) ── не лидер? переслать предложение лидеру
  ▼
лидер
  │ 3. добавить запись в лог raft в памяти; записать WAL + fsync         ← задержка диска #1
  │ 4. AppendEntries последователям параллельно
  ▼
последователи: добавить в WAL + fsync, подтвердить                      ← задержка диска #2 (параллельно)
  ▼
лидер: большинство подтвердило → запись ЗАКОММИЧЕНА
  │ 5. применить к MVCC: новая revision, запись bbolt (пакетный commit)   ← коммит backend'а
  │ 6. ответить apiserver новой revision → становится resourceVersion
  ▼
последователи узнают индекс коммита при следующем AppendEntries/heartbeat → применяют локально
```

- **Коммит требует большинства, не всех** — кластер 2f+1 терпит f сбоев; 5 узлов терпят 2, 3
  узла терпят 1.
- **Оптимистичная конкурентность** — сравнение по `mod_revision` — то, как API server
  производит `409 Conflict`, когда `resourceVersion` клиента устарел.
- **Пакетирование** — лидер пакетирует предложения и коммиты bbolt
  (`--backend-batch-interval`, `--backend-batch-limit`), так что пропускная способность
  значительно выше 1/задержка-fsync.

**Разобранный пример — бюджет задержки записи (3 члена, тот же регион):**

| Шаг | Типично |
|---|---|
| apiserver → лидер gRPC | 0.5 мс |
| fsync WAL лидера | 2–5 мс (SSD) |
| RTT последователя + fsync (параллельно, нужен 1 из 2) | 1 + 2–5 мс |
| Apply + ответ | 0.5 мс |
| **Итого** | **~5–12 мс** |

На сетевом диске с p99 fsync 30 мс та же запись становится 60+ мс на p99, и каждое обновление
контроллера, статуса kubelet и обновление lease замедляется вместе с этим.

```bash
etcdctl put /test "value" --endpoints=https://etcd1:2379
etcdctl get /test --endpoints=https://etcd1:2379 -w json | jq '.kvs[0] | {create_revision, mod_revision, version}'
```

**Подводный камень:** собственный таймаут клиента etcd у API server на практике ~5с на
запрос; записи медленнее этого проявляются как `etcdserver: request timed out` и `context
deadline exceeded` в логах apiserver, т.е. HTTP 500/504 клиентам.

---

## Путь чтения и консистентность

| Тип чтения | Флаг etcd | Обслуживается | Гарантия | Стоимость |
|---|---|---|---|---|
| Линеаризуемое (дефолт) | `--consistency=l` | Любой член через ReadIndex через лидера | Видит все закоммиченные записи | 1 раунд heartbeat кворума |
| Сериализуемое | `--consistency=s` | Локальное состояние члена | Может быть устаревшим; никогда не «идёт назад» на одном члене | Только локально |

Как API server отображает семантику Kubernetes на etcd:

| Запрос Kubernetes | Поведение |
|---|---|
| `GET`/`LIST` с `resourceVersion=""` (дефолт) | Консистентное чтение — исторически всегда чтение кворума etcd; с версии 1.31 (`ConsistentListFromCache`, beta включена по умолчанию, GA 1.34) обслуживается из кеша watch после подтверждения свежести через progress notify etcd |
| `resourceVersion="0"` | Любое кешированное состояние из кеша watch — быстро, может быть устаревшим |
| `resourceVersion="N"`, `resourceVersionMatch=NotOlderThan` | Кеш watch, как только он догнал N |
| `resourceVersionMatch=Exact` | Точная историческая revision из etcd (падает, если скомпактировано) |

**Подводный камень:** контроллеры, делающие `LIST` с `resourceVersion=""` на каждом проходе
цикла, бьют etcd полными range-сканами (поведение до 1.31). Используйте informer'ы; а на
более старых кластерах предпочитайте LIST'ы с `resourceVersion=0`, где приемлема устарелость.

---

## Почему размер кластера должен быть нечётным

Кластеру из N членов нужно `floor(N/2) + 1` для коммита. Чётный размер не добавляет
отказоустойчивости по сравнению со следующим меньшим нечётным размером, при этом повышая
размер кворума и накладные расходы на репликацию.

| Размер кластера | Нужно большинство | Переносимые сбои |
|---|---|---|
| 1 | 1 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 (как у 3) |
| 5 | 3 | 2 |
| 6 | 4 | 2 (как у 5) |
| 7 | 4 | 3 |

- **3 или 5 в production** — 7+ встречается редко: каждой записи нужно больше подтверждений,
  и исходящая пропускная способность репликации лидера масштабируется с числом последователей.
- **Размещение по зонам** — 3 члена по 3 AZ переносят потерю одной AZ; 5 членов по 3 AZ (2/2/1)
  всё ещё переносят потерю одной AZ, плюс один дополнительный член.
- **Ловушка двух AZ** — 3 члена по 2 AZ (2/1): потеря AZ с 2 членами теряет кворум.

> **Ключевая мысль:** кворум — это про *сконфигурированных вами членов*, а не про сейчас живых.
> Кластер из 5 членов с 2 мёртвыми членами нуждается в 3 из оставшихся 3 — ещё один сбой
> фатален, даже несмотря на то что «3 узла в порядке».

**Подводный камень:** «масштабирование etcd до 5 ради производительности» делает записи
медленнее, не быстрее. etcd масштабирует чтения в некоторой степени (сериализуемые чтения на
последователях), никогда — записи.

---

## Внутреннее устройство движка хранения

```
data-dir/
 └── member/
     ├── wal/      0000000000000000-0000000000000000.wal   (сегменты 64 МБ, преаллоцированы)
     │             only-append записи лога Raft + HardState; fsync на каждый пакет коммита
     └── snap/
         ├── 000000000000000a-0000000000186a0.snap   (метаданные снапшота Raft каждые --snapshot-count)
         └── db                                     (B+-дерево bbolt: пространство ключей MVCC)
```

| Слой | Назначение | Примечания |
|---|---|---|
| WAL | Надёжность лога Raft до применения | Воспроизведение при рестарте с последнего снапшота |
| Снапшот Raft | Усечение WAL; bootstrap отстающих последователей | Отправляется последователям, слишком сильно отставшим |
| MVCC `keyIndex` (B-дерево в памяти) | ключ → список revision (поколений) | Пересобирается из bbolt при старте — время старта масштабируется с числом ключей |
| bbolt `db` | Revision → KeyValue; один файл, mmap'ed | Страницы, освобождённые compaction'ом, переиспользуются, файл никогда не уменьшается без defrag |

**Revision в MVCC:**

- **Revision** — монотонно возрастающий 64-битный счётчик на весь кластер; каждая запись-транзакция
  его увеличивает.
- **`create_revision`**, **`mod_revision`**, **`version`** — на ключ. `metadata.resourceVersion`
  Kubernetes — это `mod_revision` (как строка; клиенты должны трактовать его как непрозрачное
  значение).
- **Удаления** пишут revision-надгробие; история сохраняется до compaction.

**Разобранный пример — как происходит фрагментация:**

| Событие | `db_total_size` | `db_total_size_in_use` |
|---|---|---|
| Устойчивое состояние | 1.2 ГиБ | 1.1 ГиБ |
| Шторм событий пишет 2 млн Event'ов за день | 3.8 ГиБ | 3.6 ГиБ |
| Event'ы истекают (TTL lease 1ч) + compaction | 3.8 ГиБ | 1.1 ГиБ |
| `defrag` член за членом | 1.2 ГиБ | 1.1 ГиБ |

**Подводный камень:** квота (`NOSPACE`) проверяется против **физического** размера
(`etcd_mvcc_db_total_size_in_bytes`), не размера в использовании. Фрагментированный файл на
2 ГиБ с 500 МиБ живых данных всё равно срабатывает тревогу.

---

## Как Kubernetes использует etcd

```bash
# Раскладка ключей (на члене etcd, с клиентскими сертификатами apiserver)
etcdctl get /registry --prefix --keys-only | sed -n '1,10p'
/registry/apiregistration.k8s.io/apiservices/v1.apps
/registry/configmaps/kube-system/coredns
/registry/deployments/shop/web
/registry/pods/shop/web-7d4b9-x2k8p
/registry/leases/kube-node-lease/ip-10-0-1-23.ec2.internal
/registry/db.example.com/postgresusers/shop/alice
```

| Аспект | Деталь |
|---|---|
| Шаблон ключа | `/registry/<resource>/<namespace>/<name>` (префикс группы для не-core групп/CRD) |
| Кодирование | Protobuf для встроенных типов (magic-префикс `k8s\x00`); JSON для CRD |
| Шифрование на покое | `--encryption-provider-config`; префикс значения `k8s:enc:aescbc:v1:<key>:` или `k8s:enc:kms:v2:<name>:` |
| TTL событий | `--event-ttl` дефолт 1ч, через lease'ы etcd |
| Compaction | apiserver `--etcd-compaction-interval` дефолт 5м |
| Отдельный etcd для событий | `--etcd-servers-overrides=/events#https://etcd-events:2379` |
| Число объектов | `apiserver_storage_objects{resource="pods"}` |

**Разобранный пример — подсчёт того, что заполняет etcd:**

```bash
etcdctl get /registry --prefix --keys-only \
  | awk -F/ 'NF>2 {print $3}' | sort | uniq -c | sort -rn | head
#  412331 events
#   52110 pods
#   48002 replicasets       ← дефолт revisionHistoryLimit 10 × много Deployment'ов
#    9120 secrets           ← секреты релизов Helm (sh.helm.release.v1.*)
```

**Подводный камень:** etcd — не база данных общего назначения. Большие ConfigMap'ы (лимит API
1 МиБ), секреты релизов Helm с долгой историей и CRD, хранящие логи или блобы, раздувают БД,
замедляют каждый LIST и удлиняют старт члена (пересборка keyIndex) и передачу снапшота.

---

## Механизм watch и кеш watch

```
etcd ──(один watch на тип ресурса, от каждого apiserver)──► кеш watch apiserver
                                                              (кольцевой буфер последних событий
                                                               + текущее состояние на ресурс)
                                                                 │ веер
                                    ┌────────────────────────────┼───────────────────────┐
                                    ▼                            ▼                       ▼
                               kubelet × 5000              контроллеры            kubectl get -w
```

- **watch etcd** — долгоживущий gRPC-стрим, доставляющий каждое изменение по ключу или
  префиксу, по порядку, без пропусков, начиная с любой ещё не скомпактированной revision.
- **Кеш watch** — каждый apiserver держит один watch etcd на тип ресурса и обслуживает все
  клиентские watch'и и списки `resourceVersion=0` из памяти; тысячи kubelet'ов не открывают
  каждый свой собственный watch etcd.
- **Bookmark'и** — периодические события `BOOKMARK` несут последний resourceVersion, так что
  простаивающие наблюдатели могут возобновиться, не отстав от compaction.
- **WatchList / потоковые списки** (функция `WatchList`, на сервере beta с 1.32 (в 1.33 снова
  выключена), в client-go включена с 1.35, GA 1.38) — informer'ы получают начальное состояние как
  watch-стрим вместо огромного LIST, срезая всплески памяти apiserver.

```bash
etcdctl watch /registry/pods/shop --prefix --rev=0     # иллюстративный сырой watch
kubectl get --raw '/api/v1/namespaces/shop/pods?watch=1&allowWatchBookmarks=true&resourceVersion=0' | head
```

**Взаимодействие compaction × watch:** если наблюдатель отстаёт настолько, что его revision
возобновления скомпактирована, watch падает с `mvcc: required revision has been compacted`
(HTTP `410 Gone` на уровне Kubernetes: `too old resource version`). Клиент должен
**перечислить заново (re-list)** полное состояние.

> **Ключевая мысль:** наблюдатель отстаёт, потому что система перегружена; восстановление
> (полный re-list) добавляет ещё больше нагрузки на ту же перегруженную систему. Штормы
> re-list после рестарта apiserver или смены лидера etcd — известный паттерн каскадного сбоя
> в больших кластерах — API Priority & Fairness и WatchList существуют во многом, чтобы
> сдерживать именно это.

**Подводный камень:** рестарт всех apiserver'ов одновременно вынуждает каждого клиента
перечислять заново одновременно. Обновляйте apiserver'ы по одному и давайте кешам время
прогреться.

---

## Производительность и почему доминирует дисковый I/O

Каждому коммиту нужен `fdatasync` WAL на большинстве. Задержка записи ограничена **задержкой
синхронизации диска**, не CPU или сетью, в обычном случае.

| Метрика | Здорово (рекомендация etcd) | Что значит плохое значение |
|---|---|---|
| p99 `etcd_disk_wal_fsync_duration_seconds` | < 10 мс | Хранилище слишком медленное / перегруженное |
| p99 `etcd_disk_backend_commit_duration_seconds` | < 25 мс | Коммит bbolt медленный (диск или огромные транзакции) |
| p99 `etcd_network_peer_round_trip_time_seconds` | < 50 мс (в идеале несколько мс) | Сеть между членами |
| `etcd_server_has_leader` | 1 | 0 = член не видит лидера |
| `etcd_server_leader_changes_seen_total` | Редкие приращения | Выборы из-за проблем диска/CPU/сети |
| `etcd_server_proposals_pending` | Около 0 | Лидер перегружен |
| `etcd_server_proposals_failed_total` | Плоско | Неудачные предложения, обычно во время выборов |
| `etcd_server_slow_apply_total` | Плоско | Apply занял > 100 мс |
| `etcd_server_heartbeat_send_failures_total` | Плоско | Лидер не может вовремя отправлять heartbeat'ы |
| `etcd_mvcc_db_total_size_in_bytes` vs `_in_use_` | Отношение близко к 1 | Фрагментация → defrag |

```bash
etcdctl check perf --load=s                      # встроенный самотест (small/medium/large/xl)
# Квалификация диска перед размещением etcd на томе (нагрузка в стиле etcd: мелкие последовательные записи + fdatasync)
fio --rw=write --ioengine=sync --fdatasync=1 --directory=/var/lib/etcd-test \
    --size=22m --bs=2300 --name=etcd-disk-test
# смотрите перцентили синхронизации fsync/fdatasync: 99.00th должен быть < 10 мс
journalctl -u etcd | grep -E 'took too long|slow fdatasync|failed to send out heartbeat'
```

| Строка лога | Значение |
|---|---|
| `apply request took too long` | Apply > 100 мс; диск или дорогой range-запрос |
| `slow fdatasync` | Синхронизация WAL > 1с |
| `leader failed to send out heartbeat on time; took too long, leader is overloaded likely from slow disk` | Голодание I/O или CPU у лидера |
| `waiting for ReadIndex response took too long` | Линеаризуемые чтения застряли |
| `mvcc: database space exceeded` | Активна тревога квоты |

**Каскадный сбой:** медленный fsync у лидера → поздние heartbeat'ы → таймаут у последователей
→ выборы → записи в полёте падают (`leader changed`) → клиенты повторяют → больше нагрузки.
Каждый путь записи (статус пода, обновление lease, endpoint'ы) сериализуется через лог лидера,
так что весь кластер замедляется разом.

**Подводный камень:** совместное размещение etcd с шумными нагрузками на том же диске (stacked
control plane плюс логи контейнеров на корневом томе) — самая распространённая самоуправляемая
причина всплесков fsync. Дайте `/var/lib/etcd` выделенный том с низкой задержкой.

---

## Размер базы данных, compaction и дефрагментация

```bash
etcdctl alarm list                                     # NOSPACE — обычная
etcdctl endpoint status --write-out=table --cluster    # DB SIZE на член
rev=$(etcdctl endpoint status -w json | jq '.[0].Status.header.revision')
etcdctl compact "$rev"                                 # логически: отбросить историю до rev
etcdctl defrag --endpoints=https://etcd2:2379          # физически: переписать db, по одному члену за раз
etcdctl alarm disarm                                   # только после того, как место реально освобождено
```

| Операция | Эффект | Блокирующая? | Частота |
|---|---|---|---|
| Compaction | Убирает revision старше N из keyIndex и bbolt | Лёгкая, инкрементальная | apiserver каждые 5м |
| Дефрагментация | Переписывает `db`, освобождая страницы | **Блокирует чтения и записи на этом члене** на время выполнения | Запланированное обслуживание, когда отношение в-использовании/всего низкое |
| Тревога квоты | Кластер становится только read+delete | н/п | Избегайте, алертя на ~80% квоты |

**Последовательность восстановления NOSPACE:**

1. Подтвердить: `etcdctl alarm list` → `alarm:NOSPACE`; ошибки apiserver
   `etcdserver: mvcc: database space exceeded`.
2. Найти, что выросло (скрипт подсчёта ключей выше), и остановить писателя (шторм событий,
   неуправляемый контроллер).
3. Скомпактировать до текущей revision.
4. Дефрагментировать **сначала последователей, лидера последним**, по одному, проверяя
   здоровье между ними.
5. `etcdctl alarm disarm`.
6. Рассмотреть повышение `--quota-backend-bytes` (рекомендуется ≤ 8 ГиБ) только после
   исправления причины.

> **Ключевая мысль:** compaction освобождает место *внутри* файла; только defrag уменьшает
> файл. А квота проверяется против файла. Compaction без defrag «успешен», и тревога
> возвращается.

**Подводный камень:** `etcdctl defrag --cluster` дефрагментирует все члены одновременно —
каждый блокируется, пока переписывает, что может застопорить весь кластер на многогигабайтной
БД. Дефрагментируйте по одному члену.

---

## Backup и restore

```bash
# Снапшот (с любого здорового члена; консистентный момент времени)
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-2026-11-30T02-00Z.db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
etcdutl snapshot status /backup/etcd-2026-11-30T02-00Z.db -w table   # хеш, revision, ключи, размер

# Restore (etcd 3.5+: etcdutl; `etcdctl snapshot restore` устарел)
etcdutl snapshot restore /backup/etcd-2026-11-30T02-00Z.db \
  --name etcd-1 \
  --initial-cluster etcd-1=https://10.0.0.11:2380,etcd-2=https://10.0.0.12:2380,etcd-3=https://10.0.0.13:2380 \
  --initial-cluster-token etcd-restore-20261130 \
  --initial-advertise-peer-urls https://10.0.0.11:2380 \
  --data-dir /var/lib/etcd-restored
```

| Факт о restore | Следствие |
|---|---|
| Restore создаёт **новый кластер** (новый ID кластера, ID членов) | Выполните restore на каждом члене с тем же снапшотом, затем запустите все |
| Состояние откатывается к моменту снапшота | Поды, созданные после снапшота, существуют на узлах, но не в API; контроллеры согласовывают |
| resourceVersion'ы идут назад во времени | Informer'ы, держащие более новые RV, ведут себя неправильно; рестартуйте apiserver'ы, controller-manager, планировщик и, в идеале, операторы |
| `--bump-revision` + `--mark-compacted` (etcdutl, более поздние патч-релизы 3.5.x и 3.6) | Сдвигает revision вперёд за любой RV, который видели клиенты, и форсирует re-list — рекомендуемый способ избежать «путешествия во времени» |
| Секреты, зашифрованные на покое | Снапшот бесполезен без конфигурации ключа шифрования — бэкапьте её отдельно |
| Lease'ы | Восстановленные lease'ы отзываются/перевыдаются; Event'ы с TTL истекают |

**Runbook восстановления (kubeadm, stacked):**

1. Остановить kube-apiserver на всех узлах control plane (вынести манифест статического пода
   из `/etc/kubernetes/manifests`).
2. Остановить etcd на всех членах тем же способом.
3. Восстановить снапшот в свежую data dir на каждом члене (уникальные `--name` и peer URL).
4. Указать `--data-dir` (и hostPath) манифеста etcd на восстановленную директорию; запустить
   etcd на всех.
5. Проверить `etcdctl endpoint health --cluster` и список членов.
6. Запустить apiserver'ы, затем controller-manager и планировщик; перезапустить kubelet'ы,
   если объекты узлов выглядят устаревшими.

**Подводный камень:** снапшот etcd восстанавливает *весь кластер* к моменту времени — он не
может восстановить один namespace. Для восстановления по namespace или по приложению
используйте backup'ы на уровне API в стиле Velero (см. deep-dive по Velero); храните снапшоты
etcd для полной потери control plane.

---

## Изменения членства

| Задача | Команда | Примечание по безопасности |
|---|---|---|
| Список | `etcdctl member list -w table` | Отметьте ID и peer URL |
| Добавить как learner | `etcdctl member add etcd-4 --peer-urls=https://10.0.0.14:2380 --learner` | Не меняет кворум |
| Запустить новый член | etcd с `--initial-cluster-state=existing` и напечатанным `--initial-cluster` | Должен использовать точно вывод `member add` |
| Повысить | `etcdctl member promote <id>` | Только когда learner догнал |
| Удалить | `etcdctl member remove <id>` | Удалите мёртвый член **до** добавления его замены |
| Обновить peer URL | `etcdctl member update <id> --peer-urls=...` | |

**Разобранный пример — замена упавшего члена в кластере из 3 узлов:**

- **Неправильно:** сначала добавить замену → членство становится 4, кворум = 3, живы = 2 +
  новый. Если новый член не стартует (плохие сертификаты, неправильный
  `--initial-cluster`), в кластере 2 из 4 → **кворум потерян**.
- **Правильно:** `member remove` мёртвого (членство 2, кворум 2, живы 2), затем `member add
  --learner` замену (learner'ы не учитываются), запустить его, дождаться догона, `promote`.

**Полная потеря кворума (2 из 3 мертвы, данные на выжившем):** сделать снапшот с выжившего
(или скопировать его `member/snap/db`), восстановить как новый одночленный кластер с
`--force-new-cluster` (или `etcdutl snapshot restore`), затем добавлять членов обратно по
одному.

**Подводный камень:** новый член, запущенный с `--initial-cluster-state=new` против
существующего кластера, формирует свой собственный одноузловой кластер с другим ID кластера и
отклоняется пирами (`request cluster ID mismatch`). Всегда используйте `existing` при
присоединении.

---

## Выбор лидера Controller Manager и Scheduler

```bash
kubectl -n kube-system get lease kube-controller-manager kube-scheduler \
  -o custom-columns='NAME:.metadata.name,HOLDER:.spec.holderIdentity,RENEW:.spec.renewTime,DUR:.spec.leaseDurationSeconds'
```

| Флаг (kcm и scheduler) | Дефолт | Эффект |
|---|---|---|
| `--leader-elect` | true | Active/standby |
| `--leader-elect-lease-duration` | 15с | Standby ждёт столько после последнего обновления |
| `--leader-elect-renew-deadline` | 10с | Лидер сдаётся, если не может обновиться в этом окне |
| `--leader-elect-retry-period` | 2с | Интервал попыток обновления/получения |
| `--leader-elect-resource-lock` | `leases` | Блокировки ConfigMap/Endpoints убраны в 1.24+ |

- **Выбор лидера едет на etcd** — каждое обновление — это запись Lease. Когда записи etcd
  превышают 10-секундный deadline обновления, лидер *выходит* (`leaderelection lost`) и
  перезапускается; частые рестарты kcm/scheduler — симптом задержки etcd.
- **Heartbeat узлов** — kubelet'ы обновляют `kube-node-lease/<node>` каждые 10с (четверть
  40-секундного lease); 5000 узлов ≈ 500 записей Lease/с базовой нагрузки на etcd.
- **Координированный выбор лидера** (alpha 1.31, beta 1.33 — проверьте версию) позволяет
  компонентам control plane предпочитать лидера, работающего на правильной версии, во время
  обновлений.

**Подводный камень:** «kube-controller-manager постоянно перезапускается с
`leaderelection lost`» почти никогда не является багом controller-manager'а — сначала
проверьте задержку apiserver→etcd.

---

## Управляемые control plane

| | Самоуправляемый (kubeadm) | EKS | GKE |
|---|---|---|---|
| Доступ к etcd | Полный | Нет | Нет |
| Бэкапы | Ваши (`snapshot save`) | Управляются AWS, вы не можете их восстановить | Управляются Google |
| Метрики | Все метрики etcd | Метрики apiserver `apiserver_storage_*`; `etcd_request_duration_seconds` от apiserver | Только метрики apiserver |
| Лимит размера БД | Ваш `--quota-backend-bytes` | Устанавливается провайдером (задокументировано как 8 ГиБ на EKS на момент написания) | Устанавливается провайдером |
| Defrag/compaction | Ваши | Провайдер | Провайдер |

```bash
kubectl get --raw /metrics | grep -E 'apiserver_storage_(db_total_size_in_bytes|size_bytes)'   # имя изменилось ~1.28
kubectl get --raw /metrics | grep 'apiserver_storage_objects' | sort -t' ' -k2 -rn | head
kubectl get --raw /metrics | grep 'etcd_request_duration_seconds_bucket' | head
```

**Подводный камень:** на управляемых кластерах вы всё ещё владеете **тем, что кладёте в
etcd** — число объектов, штормы событий и огромные CR. Достижение лимита размера БД
провайдера делает API read-only и требует обращения в поддержку; следите за
`apiserver_storage_objects` и метрикой размера.

---

## Диагностика здоровья для SRE

```bash
etcdctl endpoint health --cluster                        # здоровье + задержка на член
etcdctl endpoint status --cluster -w table                # лидер, размер БД, term, индекс на член
etcdctl alarm list
curl -s http://127.0.0.1:2381/metrics | grep -E '^etcd_server_(has_leader|is_leader|leader_changes_seen_total)'
curl -s http://127.0.0.1:2381/health                      # {"health":"true","reason":""}
kubectl get --raw='/readyz?verbose' | grep etcd           # взгляд apiserver: [+]etcd ok
```

**Приоритет диагностики, когда control plane кажется медленным:**

1. **`etcd_disk_wal_fsync_duration_seconds`** — задержка диска подавляюще самая частая
   первопричина.
2. **`etcd_server_leader_changes_seen_total`** — растущий счётчик означает нестабильность
   сети или голодающий по ресурсам член (CPU throttling тоже задерживает heartbeat'ы).
3. **Размер БД против квоты и фрагментация** — приближение к квоте ухудшает производительность
   до тревоги.
4. **Микс запросов** — `etcd_request_duration_seconds` по `operation`/`type` на apiserver;
   дорогие полные range-LIST'ы от неисправно ведущего себя контроллера.
5. **Причины на стороне API server'а** — задержка admission webhook'ов, очередь APF
   (`apiserver_flowcontrol_current_inqueue_requests`), промахи кеша watch. Медленный control
   plane не всегда означает etcd, но etcd сидит на каждом пути записи, так что проверяйте его
   первым.

**Подводный камень:** прохождение `endpoint health` означает «член ответил на линеаризуемый
GET» — это ничего не говорит о хвостовой задержке. Health-проверки зелёные + p99 fsync 200 мс
— реальное и распространённое состояние.

---

## Режимы сбоев и отладка

| Симптом | Вероятная причина | Подтвердить через |
|---|---|---|
| Все записи `kubectl` падают: `etcdserver: mvcc: database space exceeded` | Тревога NOSPACE | `etcdctl alarm list`, размер БД |
| Периодические 5xx, `etcdserver: leader changed` | Метание выборов | `leader_changes_seen_total`, p99 fsync, throttling CPU |
| `etcdserver: request timed out` | Медленный диск / перегруженный лидер | p99 fsync и коммита backend'а |
| `etcdserver: request is too large` | Объект > 1.5 МиБ | Размер объекта; разбить его |
| `etcdserver: too many operations in txn request` | > `--max-txn-ops` | Пакетирование клиента |
| `apiserver readyz: [-]etcd failed` | apiserver не может достать etcd (сертификаты, сеть) | Истечение сертификата `apiserver-etcd-client.crt`, порт 2379 |
| Член не стартует: `member ... has already been bootstrapped` | Переиспользованная data dir с `--initial-cluster-state=new` | Data dir, флаги |
| `request cluster ID mismatch` | Член из другого кластера | Очистить и правильно добавить заново |
| Контроллеры постоянно re-list'ят, память apiserver скачет | Watch отстаёт от compaction, `410 Gone` | Логи apiserver `too old resource version` |
| Циклы рестартов kcm/scheduler `leaderelection lost` | Обновление Lease > 10с из-за задержки etcd | Метрики задержки etcd |
| Медленный старт члена (минуты) | Пересборка огромного числа ключей, большое воспроизведение WAL | Размер БД, snapshot-count |

**Подводный камень:** сертификаты etcd и apiserver-etcd-client kubeadm истекают через 1 год,
если не обновлены (`kubeadm certs check-expiration`; обновления control plane их обновляют).
Истечение выглядит в точности как аутаж etcd.

---

## Вопросы для собеседования и ревью

1. Проведите запись от `kubectl apply` до надёжного хранилища etcd. Где fsync'и, и какие из
   них на критическом пути?
2. Почему etcd использует pre-vote и CheckQuorum? Какой сбой предотвращает каждый из них?
3. Как etcd обслуживает линеаризуемое чтение без добавления в лог? В чём разница с
   сериализуемым чтением?
4. Почему кластер из 4 членов хуже, чем из 3? А 3 члена по 2 AZ?
5. Кластер уткнулся в `NOSPACE`. Приведите точную последовательность восстановления и
   объясните, почему одна только compaction не снимает тревогу.
6. Какова связь между `metadata.resourceVersion` и revision'ами etcd, и почему клиенты должны
   трактовать это как непрозрачное значение?
7. Объясните кеш watch. Почему рестарт всех apiserver'ов одновременно вредит?
8. Что означает `410 Gone` / «too old resource version» для informer'а, и чего это стоит?
9. Вам нужно заменить мёртвый член etcd в кластере из 3 узлов. Какой порядок операций
   избегает потери кворума?
10. После восстановления снапшота etcd контроллеры ведут себя странно. Почему, и какие флаги
    или шаги это смягчают?
11. На какие метрики etcd вы бы алертили, с какими порогами?
12. kube-controller-manager перезапускается каждые несколько минут с `leaderelection lost`.
    Куда вы смотрите сначала и почему?
