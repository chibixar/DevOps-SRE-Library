# Deep Dive: консенсус KRaft и метаданные кластера

Плоскость метаданных Kafka — то, как согласуется, хранится и распространяется состояние кластера, — была заменена
целиком между Kafka 2.8 (preview KRaft) и Kafka 4.0 (ZooKeeper удалён полностью). Этот файл
разбирает механику этой плоскости, а не data plane; о логах партиций, ISR и offset'ах см.
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Две архитектуры бок о бок

```
ZOOKEEPER ERA (<= 3.x)                     KRAFT ERA (>= 3.3 GA, mandatory in 4.0)

  +----------------+                         +------------------------------+
  |  ZK ensemble   |  znodes                 |  Controller quorum (3 or 5)  |
  |  (3 or 5 JVMs) |<-----+                  |  active + N-1 hot standbys   |
  +----------------+      |                  |  Raft over __cluster_metadata|
         ^                |                  +--------------+---------------+
         | watches        |                                 | metadata log records
         |                |                                 | (fetch, not push)
  +------+---------+      |                  +--------------v---------------+
  | ONE broker is  |------+                  |  Brokers (metadata followers)|
  | the controller |  pushes LeaderAndIsr     |  each replays the same log  |
  +----------------+  to all brokers          +------------------------------+
         |
  +------v---------+
  | Other brokers  |
  +----------------+
```

- **Эра ZK** — истина живёт в znode'ах ZooKeeper; один брокер выигрывает гонку за эфемерный znode в ZK и
  становится *тем самым* контроллером; он кэширует все метаданные в heap и рассылает RPC остальным.
- **Эра KRaft** — истина живёт в Kafka-топике (`__cluster_metadata`), реплицируемом по Raft;
  активный контроллер — это просто лидер Raft; брокеры *вытягивают* лог, как обычные реплики.
- **Структурное изменение** — метаданные перестали быть внешним состоянием, которое надо загружать, и
  стали внутренне реплицируемым логом событий с адресацией по offset.

> **Ключевая мысль:** KRaft не сделал метаданные «быстрее для чтения». Он сделал так, что они *уже
> есть везде*. Стоимость failover падает потому, что ничего не нужно загружать, а не потому, что
> загрузка стала быстрее.

**Подводный камень:** «KRaft» — это не отдельный продукт или тип процесса, который вы устанавливаете, а режим
`kafka-server-start.sh`, выбираемый через `process.roles` в `server.properties`. Никакого
`kraft-server-start.sh` не существует.

---

## `__cluster_metadata`: лог метаданных

Внутренний топик с одной партицией, реплицируемый по Raft. Это **не** обычный топик: им
управляет `KafkaRaftClient`, а не replica manager, и он невидим для
`kafka-topics.sh --list`.

| Свойство | Значение / поведение |
|---|---|
| Имя топика | `__cluster_metadata` |
| Партиции | Ровно 1 (`topicId` — фиксированный зарезервированный UUID) |
| Реплики | Участники controller quorum (`controller.quorum.voters`) |
| Репликация | Raft (выборы лидера + сопоставление логов), а не репликация на основе ISR/fetch |
| Очистка | Снапшоты, а не retention по времени — см. `metadata.log.max.record.bytes.between.snapshots` |
| Путь на диске | `metadata.log.dir`, иначе первый элемент `log.dirs` |
| Формат записей | Типизированные записи метаданных: `TopicRecord`, `PartitionRecord`, `PartitionChangeRecord`, `RegisterBrokerRecord`, `BrokerRegistrationChangeRecord`, `ProducerIdsRecord`, `AccessControlEntryRecord`, `ConfigRecord` |

```bash
# Inspect the metadata log directly — the single most useful KRaft debugging command
kafka-dump-log.sh --cluster-metadata-decoder \
  --files /var/lib/kafka/metadata/__cluster_metadata-0/00000000000000000000.log | head -40

# Shape of output:
# baseOffset: 0 lastOffset: 2 count: 3 ... isTransactional: false isControl: true
# | offset: 1 CreateTime: 1711... payload: {"type":"REGISTER_BROKER_RECORD","version":0,
#     "data":{"brokerId":1,"incarnationId":"8hT...","brokerEpoch":42,"endPoints":[...],
#     "rack":"eu-west-1a","fenced":true}}
```

**Снапшоты** здесь заменяют компакцию. Когда лог вырастает сверх настроенного порога,
контроллер записывает файлы `checkpoint` (`00000000000000012345-0000000003.checkpoint`), содержащие
полное материализованное состояние, и затем обрезает префикс. Брокер, присоединяющийся позже, загружает
самый новый снапшот и проигрывает только хвост.

**Подводный камень:** `metadata.log.dir` по умолчанию попадает в `log.dirs[0]`. Если этот каталог — JBOD-диск
с данными, который переполнится или выйдет из строя, вы потеряете и реплику лога метаданных на этом узле.
Размещайте лог метаданных на отдельном небольшом надёжном томе на controller-узлах.

---

## Controller quorum

```
controller.quorum.voters = 1@c1:9093, 2@c2:9093, 3@c3:9093
                           ^  ^        ^
                           |  |        +-- controller listener (NOT the broker 9092 listener)
                           |  +----------- host
                           +-------------- node.id, must be globally unique across the cluster
```

| Роль | `process.roles` | Участвует в Raft? | Обслуживает produce/fetch? |
|---|---|---|---|
| Выделенный контроллер | `controller` | Да (voter) | Нет |
| Выделенный брокер | `broker` | Нет (observer — читает лог) | Да |
| Combined-узел | `broker,controller` | Да (voter) | Да |

- **Активный контроллер** — лидер Raft; единственный узел, который *пишет* записи метаданных.
- **Standby-контроллеры** — follower'ы Raft; они проигрывают тот же лог, поэтому их образ в памяти
  постоянно актуален. Они горячие, а не холодные.
- **Брокеры** — *observer'ы* Raft. Они читают `__cluster_metadata`, но не имеют голоса и не могут
  стать контроллером.

### Почему размер quorum нечётный

Raft для коммита требует строгого большинства (`floor(N/2) + 1`).

| Voters | Нужное большинство | Переносимых отказов | Вердикт |
|---|---|---|---|
| 1 | 1 | 0 | Только dev/test |
| 2 | 2 | **0** | Строго хуже, чем 1 — вдвое больше поверхность отказа, нулевая устойчивость |
| 3 | 2 | 1 | Стандартный выбор для production |
| 4 | 3 | **1** | Та же устойчивость, что у 3, выше задержка коммита — никогда так не делайте |
| 5 | 3 | 2 | Крупные/критичные кластеры, 3 AZ + запас |
| 7 | 4 | 3 | Редко оправдано; задержка коммита растёт с шириной quorum |

> **Ключевая мысль:** чётный quorum ничего не даёт. N=4 переносит ровно столько же отказов, сколько
> N=3, но требует, чтобы каждую запись метаданных подтверждал ещё один узел.

### Combined или выделенные узлы

| Измерение | Combined (`broker,controller`) | Выделенные контроллеры |
|---|---|---|
| Минимум узлов | 3 | 3 контроллера + N брокеров |
| Blast radius | GC-пауза / шторм page cache от трафика данных может застопорить Raft | Плоскость метаданных изолирована от data plane |
| Rolling restart | Каждый рестарт перемещает оба вида лидерства | Независимые домены рестарта |
| Путь обновления | Сложнее — миграция с ZK прямо запрещает combined-режим | Обязательны для миграции ZK→KRaft |
| Рекомендуется для | Dev, малые кластеры, edge/одностоечные инсталляции | Всё критичное для production |

```properties
# Dedicated controller node
process.roles=controller
node.id=1
controller.quorum.voters=1@c1:9093,2@c2:9093,3@c3:9093
listeners=CONTROLLER://:9093
controller.listener.names=CONTROLLER
metadata.log.dir=/var/lib/kafka/metadata

# Broker node in the same cluster
process.roles=broker
node.id=101
controller.quorum.voters=1@c1:9093,2@c2:9093,3@c3:9093
controller.listener.names=CONTROLLER
listeners=PLAINTEXT://:9092
```

**Подводный камень:** `controller.quorum.voters` статичен — он должен быть побайтово одинаковым на каждом узле,
включая брокеры (им он нужен, чтобы найти quorum). Изменение voters на живом кластере
требует пути dynamic quorum (`controller.quorum.bootstrap.servers` +
`kafka-metadata-quorum.sh add-controller/remove-controller`, KIP-853: новые кластеры с 3.9,
конвертация статического quorum требует `kraft.version=1`, Kafka 4.1+); иначе — перезапуск всего кластера.

---

## Формирование кластера и идентичность

```bash
# 1. Mint a cluster ID — ONCE, for the whole cluster
KAFKA_CLUSTER_ID="$(kafka-storage.sh random-uuid)"
echo "$KAFKA_CLUSTER_ID"      # e.g. MkU3OEVBNTcwNTJENDM2Qk

# 2. Format storage on EVERY node with the SAME id
kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c /etc/kafka/server.properties

# 3. Verify what got written
cat /var/lib/kafka/metadata/meta.properties
# version=1
# cluster.id=MkU3OEVBNTcwNTJENDM2Qk
# node.id=1
# directory.id=xJ5k...
```

```bash
# Live quorum state — the KRaft equivalent of "who is the controller"
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# ClusterId:              MkU3OEVBNTcwNTJENDM2Qk
# LeaderId:               2
# LeaderEpoch:            17
# HighWatermark:          4820193
# MaxFollowerLag:         3
# MaxFollowerLagTimeMs:   12
# CurrentVoters:          [1,2,3]
# CurrentObservers:       [101,102,103,104,105,106]

kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --replication
# NodeId  LogEndOffset  Lag  LastFetchTimestamp  LastCaughtUpTimestamp  Status
# 2       4820196       0    1711458301234       1711458301234          Leader
# 1       4820196       0    1711458301180       1711458301180          Follower
# 3       4820193       3    1711458301155       1711458301155          Follower
# 101     4820190       6    1711458301101       1711458301101          Observer
```

**Подводный камень:** узел, отформатированный с другим `cluster.id`, откажется стартовать с
`InconsistentClusterIdException`. Обычная причина — повторный запуск `random-uuid` на каждом узле в цикле
config management вместо однократной генерации и подстановки через шаблон.

---

## Разобранный пример: failover контроллера при 100,000 партиций

Сценарий: 30 брокеров, 10,000 топиков, 100,000 партиций, RF=3 → **300,000 реплик партиций**.
Узел активного контроллера жёстко убит (вывод EC2-инстанса из эксплуатации, без graceful shutdown).

### Хронология в режиме ZooKeeper

| Фаза | Что происходит | Типичная стоимость |
|---|---|---|
| 1. Обнаружение | ZK-сессия эфемерного znode контроллера должна истечь. `zookeeper.session.timeout.ms` по умолчанию **18000** | ~6–18 с |
| 2. Выборы | Выжившие брокеры наперегонки создают `/controller`; один выигрывает | < 1 с |
| 3. **Загрузка состояния** | Новый контроллер читает `/brokers/topics/*`, `/brokers/topics/*/partitions/*/state` из ZK — **одно чтение znode на партицию**, ~100,000 чтений | 15–60 с |
| 4. Построение образа | Материализация 300,000 записей о репликах в кэше контроллера в heap | 5–20 с |
| 5. Распространение | Отправка `UpdateMetadata` + `LeaderAndIsr` 30 брокерам; payload — *полное* состояние топиков, порциями | 10–40 с |
| **Итого** | Всё это время запись в затронутые партиции недоступна | **~40–120 с** |

Доминирует шаг 3: стоимость растёт **линейно с числом партиций**, и каждое чтение — это
сетевой round-trip к ансамблю ZK.

```
ZK failover cost  ~=  session_timeout  +  (partitions x per_znode_read)  +  full_push
                  ~=  18s             +  (100,000 x ~0.4ms serialised)  +  ~20s
```

### Хронология в режиме KRaft

| Фаза | Что происходит | Типичная стоимость |
|---|---|---|
| 1. Обнаружение | Follower'ы Raft не получают heartbeat в течение `controller.quorum.fetch.timeout.ms` (по умолчанию **2000**) | ~2 с |
| 2. Выборы | Выборы Raft; рандомизированный backoff до `controller.quorum.election.backoff.max.ms` (1000) | < 1 с |
| 3. **Загрузка состояния** | **Ноль.** Standby уже проиграл каждую запись; его образ на high watermark | ~0 с |
| 4. Построение образа | Уже построен | 0 с |
| 5. Распространение | Брокеры продолжают читать тот же лог; идут только *дельта*-записи и только по партициям, у которых реально сменился лидер | ~1 с |
| **Итого** | | **~2–5 с** |

### Разница в цифрах

```
ZK mode   : 40–120 s of metadata-plane unavailability
KRaft mode:   2–5  s
Improvement: roughly 10x–30x, and the gap WIDENS with partition count
             because KRaft's path has no per-partition term at all.
```

Побочные эффекты того же изменения:

- **Потолок партиций** — практические лимиты режима ZK были ~4,000 партиций на брокер и ~200,000
  на кластер, ограниченные временем перезагрузки контроллера и размером полной рассылки `LeaderAndIsr`.
  KRaft поднимает это до порядка ~1,000,000 партиций на кластер; рекомендация на брокер растёт
  примерно до ~10,000–20,000 (по-прежнему ограничено file handles, page cache и fan-out репликации —
  см. `kafka-performance-tuning.deep-dive.md`).
- **Рестарт брокера** — перезапускающийся брокер продолжает читать `__cluster_metadata` с последнего
  offset вместо получения полной рассылки метаданных, поэтому время рестарта перестаёт расти с размером
  кластера.
- **Детерминированный порядок** — у каждого изменения метаданных есть metadata offset, поэтому на вопрос «что произошло
  раньше» можно ответить постфактум, сделав дамп лога. В режиме ZK для этого приходилось сопоставлять
  логи контроллера с разных брокеров.

**Подводный камень:** цифра KRaft выше — это восстановление *плоскости метаданных*. Клиентам всё ещё нужно это заметить,
что ограничено `metadata.max.age.ms` (по умолчанию 300000 = 5 мин), если только раньше не упадёт запрос и не
заставит обновиться. Быстрый failover контроллера не помогает producer'у, который бодро шлёт данные
устаревшему лидеру, пока не получит `NOT_LEADER_OR_FOLLOWER` — а он получит и тогда обновится.

---

## Ключевые параметры

| Параметр | По умолчанию | Эффект |
|---|---|---|
| `controller.quorum.fetch.timeout.ms` | 2000 | Столько follower ждёт без fetch-ответа лидера, прежде чем начать выборы. Меньше = быстрее failover, выше риск ложных срабатываний |
| `controller.quorum.election.timeout.ms` | 1000 | Столько кандидат ждёт голосов перед повтором |
| `controller.quorum.election.backoff.max.ms` | 1000 | Верхняя граница рандомизированного backoff; предотвращает livelock из-за split vote |
| `controller.quorum.request.timeout.ms` | 2000 | Таймаут на каждый Raft RPC |
| `controller.quorum.append.linger.ms` | 25 | Окно батчинга перед тем, как лидер сбросит/реплицирует записи метаданных. Увеличение меняет задержку записи метаданных на пропускную способность |
| `metadata.log.segment.bytes` | 1 GiB | Размер ротации сегмента лога метаданных |
| `metadata.max.retention.bytes` / `.ms` | 100 MiB / 7 d | Retention сегментов лога метаданных, предшествующих снапшоту |
| `metadata.log.max.record.bytes.between.snapshots` | 20 MiB | Порог запуска снапшота |
| `broker.heartbeat.interval.ms` | 2000 | Heartbeat живости брокер → контроллер |
| `broker.session.timeout.ms` | 9000 | Контроллер делает fence брокеру после такого времени без heartbeat |

**Подводный камень:** `controller.quorum.fetch.timeout.ms=2000` агрессивен для контроллеров, разделённых
WAN-каналом. Растягивание controller quorum по регионам с RTT >50 мс вызывает чехарду выборов;
quorum должен жить внутри одного региона, распределённый по AZ. Межрегиональная связь идёт через MirrorMaker 2 —
см. `mirrormaker-multi-datacenter.deep-dive.md`.

---

## Жизненный цикл брокера в KRaft

```
         kafka-storage.sh format
                  |
                  v
          +---------------+   registers via BrokerRegistration RPC
          |   FENCED      |-------------------------------------+
          | (not serving) |                                     |
          +-------+-------+                                     v
                  | caught up to metadata high watermark   controller writes
                  | AND heartbeat says "want to unfence"   RegisterBrokerRecord
                  v                                        (fenced=true)
          +---------------+
          |    ACTIVE     |  eligible for leadership, serves clients
          +-------+-------+
                  |
     controlled shutdown RPC  |  OR  missed heartbeats > broker.session.timeout.ms
                  v
          +---------------+
          | CONTROLLED_   |  leaders moved off first, then
          | SHUTDOWN /    |  BrokerRegistrationChange(fenced=true)
          | FENCED        |
          +---------------+
```

- **Fenced** — важное новое состояние: брокер, который запущен и проигрывает метаданные, но ещё не
  догнал, никогда не получает лидерство. В режиме ZK аналогичного барьера не было, поэтому только что
  перезапущенному брокеру могли отдать лидерство, пока он ещё холодный.
- **Unfencing инициируется брокером** — брокер просит снять fence в своём heartbeat, когда его
  metadata offset достаточно близок к offset контроллера; решает контроллер.

```bash
# Is a broker fenced? Registration state is visible in the metadata log
kafka-dump-log.sh --cluster-metadata-decoder --files .../__cluster_metadata-0/*.log \
  | grep -E 'REGISTER_BROKER_RECORD|BROKER_REGISTRATION_CHANGE_RECORD'
```

**Подводный камень:** брокер, застрявший в FENCED без явной ошибки, почти всегда не может достучаться до
controller listener (`controller.listener.names` / firewall на 9093) или отстаёт по логу метаданных,
потому что его диск насыщен. Проверьте `MaxFollowerLag` в `describe --status`, прежде чем подозревать
что-то более экзотическое.

---

## Миграция ZooKeeper → KRaft

Концептуально: запустить KRaft controller quorum в **migration mode**, дать ему *импортировать* состояние ZK
в `__cluster_metadata`, затем переключать брокеры по одному, после чего финализировать и убрать ZK.

```
Phase 0  ZK ensemble + ZK-mode brokers                       [normal ZK cluster]
           |
Phase 1  Provision controller quorum with
         zookeeper.metadata.migration.enable=true
         + ZK connection details                             [controllers idle, waiting]
           |
Phase 2  Rolling-restart brokers with
         zookeeper.metadata.migration.enable=true
         + controller.quorum.voters + controller.listener.names
         (still process.roles unset = ZK mode)               [brokers register with KRaft]
           |
Phase 3  Controller detects ALL brokers are migration-ready,
         copies ZK state -> __cluster_metadata               [DUAL WRITE: both ZK and KRaft]
           |
Phase 4  Rolling-restart brokers as process.roles=broker,
         remove all zookeeper.* config                       [brokers now pure KRaft]
           |
Phase 5  Rolling-restart controllers removing
         zookeeper.metadata.migration.enable                 [MIGRATION FINALISED]
           |
Phase 6  Decommission ZK ensemble
```

| Фаза | Возможен откат на ZK? | Почему |
|---|---|---|
| 1–3 | **Да** | Dual-write сохраняет ZK совместимым в роли источника истины |
| 4 (раскатана частично) | **Да**, брокер за брокером | Всё ещё dual-write |
| 5 и далее | **Нет** | Финализация прекращает запись в ZK; состояние ZK теперь устарело |

```properties
# Phase 1 — controller in migration mode
process.roles=controller
node.id=3000
controller.quorum.voters=3000@c1:9093,3001@c2:9093,3002@c3:9093
controller.listener.names=CONTROLLER
listeners=CONTROLLER://:9093
zookeeper.metadata.migration.enable=true
zookeeper.connect=zk1:2181,zk2:2181,zk3:2181
inter.broker.protocol.version=3.7

# Phase 2 — existing broker, still ZK mode, migration-enabled
broker.id=1
zookeeper.metadata.migration.enable=true
zookeeper.connect=zk1:2181,zk2:2181,zk3:2181
controller.quorum.voters=3000@c1:9093,3001@c2:9093,3002@c3:9093
controller.listener.names=CONTROLLER
inter.broker.protocol.version=3.7
```

```bash
# Confirm migration actually completed before touching Phase 5
grep -i "Completed migration of metadata from ZooKeeper to KRaft" /var/log/kafka/controller.log
# Metric: kafka.controller:type=KafkaController,name=ZkMigrationState
#   0=NONE 1=MIGRATION 2=PRE_MIGRATION 3=POST_MIGRATION 4=ZK   (обратите внимание на порядок 1 и 2)
```

Жёсткие предусловия, и все они бьют на практике:

- **Combined-режим для миграции не поддерживается** — контроллеры должны быть выделенными узлами.
- **`inter.broker.protocol.version` должен быть >= 3.4** на каждом брокере *до* начала.
- **На каждом брокере должна быть включена миграция.** Один пропущенный узел молча стопорит Phase 3;
  контроллер лишь пишет в лог, что всё ещё ждёт.
- **Не должно использоваться возможностей, существующих только в ZK** — в частности, SCRAM-учётки, хранящиеся в ZK,
  нужно мигрировать, а любой инструментарий, пишущий znode напрямую, остановить.

**Подводный камень:** Phase 5 — дверь в одну сторону без поддерживаемого downgrade. Снимите полный снапшот ZK и
убедитесь, что на активном контроллере `ZkMigrationState=3 (POST_MIGRATION)`, прежде чем финализировать, и
держите ансамбль ZK запущенным (но неиспользуемым) ещё как минимум один полный период retention.

---

## Потеря quorum: что это на самом деле значит

Потеря *большинства* controller voters — это KRaft-эквивалент потери ансамбля ZK.

| Состояние quorum | Запись метаданных | Существующие produce/consume | Выборы лидера при отказе брокера |
|---|---|---|---|
| Большинство живо | Работает | Работают | Работают |
| Живо ровно большинство | Работает (запаса устойчивости нет) | Работают | Работают |
| **Большинство потеряно** | **Заблокирована** | **Продолжаются** на текущих лидерах | **Заблокированы** |

Что продолжает работать при потере quorum — это удивляет людей:

- **Produce и consume продолжаются** для партиций, чей текущий лидер жив. Брокеры
  обслуживают запросы по последнему известному образу метаданных; контроллер не нужен на каждый запрос.
- **Координация consumer group продолжается** — group coordinator'ы это брокеры, а
  `__consumer_offsets` — обычный топик.

Что ломается немедленно:

- **Никакого create/delete/alter топиков**, изменений конфигов, ACL и reassignment партиций.
- **Никаких выборов лидера** — если брокер умирает, его лидерства никуда не переносятся. Эти партиции
  уходят в offline и остаются там.
- **Никакой регистрации брокеров** — перезапущенный брокер навсегда остаётся FENCED и не возвращается в строй.
- **Выделение `ProducerId`** стопорится, поэтому новые идемпотентные/транзакционные producer'ы не могут
  инициализироваться (существующие с выделенным PID продолжают работать).

> **Ключевая мысль:** потеря quorum — не мгновенный outage, а **замороженный кластер**. Он деградирует
> в outage при *следующем* отказе брокера, потому что ничего нельзя починить. Считайте это
> SEV-1 с момента обнаружения, а не когда упадёт трафик.

```bash
# Detect quorum loss
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# LeaderId: -1       <-- no leader = no quorum

# JMX, for alerting:
#   kafka.controller:type=KafkaController,name=ActiveControllerCount
#     -> must sum to exactly 1 across the whole cluster
#   kafka.server:type=raft-metrics,name=current-leader  -> -1 when leaderless
#   kafka.server:type=broker-metadata-metrics,name=last-applied-record-lag-ms
#     -> growing on brokers = they are not receiving metadata
```

Восстановление — это **вернуть voters, а не пересобирать quorum.** Варианты в порядке предпочтения:

1. **Вернуть мёртвых voters** с тем же `node.id` и нетронутым `metadata.log.dir`.
   Это единственный чистый путь, восстановление без потери метаданных.
2. **Заменить voter узлом с пустым диском, но тем же `node.id`** — он заново реплицирует лог
   метаданных с выжившего лидера. Безопасно только пока большинство ещё существует.
3. **Unclean-восстановление quorum** (ручная пересборка из самого свежего выжившего лога метаданных;
   штатной команды Kafka для этого нет, поэтому сначала сделайте копию лога) — крайняя мера, только когда большинство потеряно навсегда. Любые записи
   метаданных, закоммиченные, но отсутствующие на выжившем узле, **теряются**, что может означать потерянные
   топики, ACL или состояние reassignment.

**Подводный камень:** никогда не «чините» потерю quorum, переформатируя контроллер свежим
`kafka-storage.sh format` с новым cluster ID. Это создаёт второй, пустой кластер, который ваши
брокеры отвергнут с `InconsistentClusterIdException` — а если затем переформатировать и брокеры
под него, вы молча выбросите все метаданные топиков, оставив сегменты данных на
диске осиротевшими.
