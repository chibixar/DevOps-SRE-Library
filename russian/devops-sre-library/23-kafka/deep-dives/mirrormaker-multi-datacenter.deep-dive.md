# Deep Dive: MirrorMaker 2 и Kafka в нескольких дата-центрах

Межкластерная репликация в Kafka **асинхронна и перенумеровывает offset'ы**. Эти два свойства
порождают все сложные проблемы этого файла: ненулевой RPO по построению и offset'ы consumer'ов,
бессмысленные в целевом кластере. MirrorMaker 2 (MM2) решает вторую; первую не решает ничто.
Об общей постановке backup/DR см.
`12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md`.

---

## Почему заменили MirrorMaker 1

| | MirrorMaker 1 | MirrorMaker 2 |
|---|---|---|
| Реализация | Голый цикл consumer→producer | Коннекторы Kafka Connect |
| Создание топиков | Вручную или auto-create с неверным конфигом | Создаются автоматически, **конфиг + ACL синхронизируются** |
| Новые партиции | Не обнаруживаются | Обнаруживаются и переносятся |
| Offset'ы consumer'ов | **Не реплицируются вообще** | Транслируются через checkpoint'ы |
| Защита от петель | Нет — делали сами | Встроена, через распознавание префикса кластера |
| Масштабирование / HA | Запустить больше процессов и надеяться | Модель rebalance + task из Connect |
| Мониторинг | Consumer lag, приблизительно | `replication-latency-ms` по партициям, heartbeat'ы |

> **Ключевая мысль:** фатальным изъяном MM1 была не пропускная способность — при failover нечем
> было сообщить consumer'ам, откуда продолжать. Команды восстанавливали соответствие offset'ов
> вручную, плохо и под давлением. Checkpoint-коннектор MM2 существует именно для того, чтобы
> failover был процедурой, а не импровизацией.

**Подводный камень:** MM2 — не демон с собственным протоколом. Это три **коннектора** Kafka Connect,
и всё, что вы знаете о Connect — worker'ы, task'и, топики `connect-offsets`/`connect-configs`/
`connect-status`, rebalance, REST API, — применимо. Запуск в «dedicated»-режиме
`connect-mirror-maker.sh` скрывает слой Connect, но не убирает его.

---

## Архитектура: три коннектора

```
        SOURCE CLUSTER (dc1)                    TARGET CLUSTER (dc2)
   +--------------------------+           +----------------------------------+
   | orders                   |           | dc1.orders                       |
   | payments                 |  Mirror   | dc1.payments                     |
   | __consumer_offsets       |  Source   |                                  |
   |                          |---------->|                                  |
   | heartbeats          <----|  Mirror   | dc1.heartbeats                   |
   |                     write|  Heartbeat|                                  |
   |                          |           |                                  |
   | (group offsets read)-----|  Mirror   | dc1.checkpoints.internal         |
   |                          | Checkpoint| __consumer_offsets (optional sync)|
   +--------------------------+           +----------------------------------+
                                   ^
                            MM2 Connect cluster
                      (runs AT the target, consuming remotely)
```

| Коннектор | Читает | Пишет | Назначение |
|---|---|---|---|
| **MirrorSourceConnector** | Партиции топиков источника | `<alias>.<topic>` на target | Собственно копирование данных; также синхронизирует конфиги топиков, число партиций, ACL |
| **MirrorCheckpointConnector** | `__consumer_offsets` источника + топик offset-sync | `<alias>.checkpoints.internal` на target (и опционально `__consumer_offsets` на target) | **Трансляция offset'ов** — сопоставляет закоммиченный offset группы на источнике эквивалентному offset на target |
| **MirrorHeartbeatConnector** | — | `heartbeats` на источнике, зеркалируется на target | Периодически отправляет запись с timestamp; сквозная проверка живости и измерение lag независимо от объёма данных |

```
Internal topics MM2 creates:
  mm2-offset-syncs.<target-alias>.internal   <- (upstreamOffset, downstreamOffset) pairs, on the SOURCE
  mm2-configs.<source-alias>.internal        <- Connect config storage
  mm2-status.<source-alias>.internal         <- Connect status
  mm2-offsets.<source-alias>.internal        <- Connect's own source-offset storage
  <source-alias>.checkpoints.internal        <- translated group offsets, on the TARGET
```

- **Запускайте MM2 на стороне target, а не источника.** Удалённое чтение + локальная запись
  устойчивее: сбой WAN приостанавливает fetch (дёшево повторяется), а не подвешивает produce в полёте.
- **Один Connect-кластер MM2 может обслуживать много потоков** — `clusters=dc1,dc2,dc3` плюс флаги
  `enabled` на каждую пару, всё в одном `mm2.properties`.
- **Heartbeat'ы — единственный сигнал lag, работающий на простаивающем топике.** Lag репликации,
  вычисленный по offset'ам данных, не определён, когда ничего не пишется.

**Подводный камень:** `mm2-offset-syncs.<target>.internal` по умолчанию живёт на кластере-**источнике**.
Жёсткая потеря источника уничтожает данные синхронизации, нужные MM2 для трансляции offset'ов. Задайте
`offset-syncs.topic.location=target`, чтобы соответствие пережило то событие, ради которого оно существует.

---

## Переименование топиков и защита от петель

`DefaultReplicationPolicy` добавляет к каждому реплицированному топику префикс — alias кластера-источника:

```
dc1: orders   --MM2-->   dc2: dc1.orders
dc2: orders   --MM2-->   dc1: dc2.orders
```

Защита от петель прямо вытекает из этого именования:

```
  dc1.orders arrives at dc2
        |
   MM2 (dc2 -> dc1) considers replicating it back
        |
   topic name starts with a KNOWN cluster alias ("dc1")  ->  SKIP
        |
   no infinite loop
```

| Политика | Имя на target | Защита от петель | Компромисс |
|---|---|---|---|
| `DefaultReplicationPolicy` | `dc1.orders` | **Да** — префикс alias служит маркером петли | После failover consumer'ы должны подписаться на другое имя |
| `IdentityReplicationPolicy` | `orders` | **Нет** — безопасна только для строго однонаправленных потоков | Consumer'ы сохраняют то же имя топика; failover намного проще |
| Своя `ReplicationPolicy` | Любое | Ваша ответственность | Нужна, когда обязательна унаследованная схема именования |

```properties
replication.policy.class=org.apache.kafka.connect.mirror.DefaultReplicationPolicy
replication.policy.separator=.
# Consumer'ы могут подписаться по regex, чтобы получать и локальную, и зеркальную копии:
#   subscribe(Pattern.compile("(dc1\\.)?orders"))
```

> **Ключевая мысль:** `IdentityReplicationPolicy` делает DR failover тривиальным (имя топика везде
> одно) и делает active-active **структурно невозможным** — без префикса нельзя отличить локально
> записанную запись от зеркальной, и A→B→A зацикливается навсегда.
> Выбор политики репликации — это выбор топологии, сделанный в первый же день.

**Подводный камень:** смена политики репликации на работающем потоке — не изменение конфига, а
миграция. Новая политика пишет в топики с другими именами, поэтому репликация стартует заново с
настроенного `auto.offset.reset` в пустые топики, а старые топики перестают обновляться и
продолжают занимать диск.

---

## Проблема трансляции offset'ов

Это ядро MM2 и самая часто неправильно понимаемая часть межкластерной Kafka.

### Почему offset'ы не совпадают

```
SOURCE dc1, topic orders, partition 3
  offset 1000  record A
  offset 1001  record B
  offset 1002  record C   <- retention deleted 0..999 long ago

TARGET dc2, topic dc1.orders, partition 3
  offset 0     record A        <- MM2 started here; target log began empty
  offset 1     record B
  offset 2     record C

Consumer group "ledger" committed offset 1002 on dc1.
Resuming at offset 1002 on dc2 would skip ~1000 records that do not exist there.
```

Offset'ы расходятся по нескольким независимым причинам, и эти причины накладываются:

| Причина | Влияние на соответствие |
|---|---|
| Лог на target начался пустым, когда на источнике retention уже удалил часть данных | Большой постоянный сдвиг |
| Retry produce на источнике создал дубликат batch'а | Источник продвигается дальше target |
| Транзакционные маркеры / прерванные транзакции на источнике | Offset'ы источника заняты маркерами, которые не зеркалируются как записи |
| Compaction на источнике удалил записи до зеркалирования | На источнике есть пропуски, на target нет |
| Перезапуск MM2 с другими границами batch'ей | Небольшие сдвиги |

> **Ключевая мысль:** разница offset'ов источник→target — **не константа**, которую можно
> посчитать один раз и прибавлять. Она со временем дрейфует по каждой партиции. Любой runbook с фразой
> «прибавьте N к offset» неверен и молча пропустит или перечитает данные в самый неподходящий момент.

### Как это решают checkpoint'ы

```
1. MirrorSourceConnector, while copying, periodically records a correspondence:
      "source offset 1002  ==  target offset 2"
   into mm2-offset-syncs.<target>.internal           [the OFFSET SYNC]

2. MirrorCheckpointConnector periodically reads the SOURCE's __consumer_offsets:
      group "ledger", orders-3, committed = 1002

3. It interpolates against the nearest offset sync and writes to the TARGET:
      <alias>.checkpoints.internal:
        { consumerGroupId: "ledger", topicPartition: dc1.orders-3,
          upstreamOffset: 1002, downstreamOffset: 2, metadata: "..." }

4. At failover, RemoteClusterUtils (or the automatic sync) reads the checkpoint and
   commits downstreamOffset=2 for group "ledger" on dc2.
```

```properties
# Поведение checkpoint'ов
emit.checkpoints.enabled=true
emit.checkpoints.interval.seconds=60
sync.group.offsets.enabled=true              # писать транслированные offset'ы прямо в __consumer_offsets на target
sync.group.offsets.interval.seconds=60
offset-syncs.topic.location=target
groups=.*
groups.exclude=console-consumer-.*,connect-.*,__.*
refresh.groups.enabled=true
refresh.groups.interval.seconds=600
```

```java
// Ручная трансляция — то, что автоматическая синхронизация делает под капотом
Map<TopicPartition, OffsetAndMetadata> translated =
    RemoteClusterUtils.translateOffsets(mm2Props, "dc1", "ledger", Duration.ofSeconds(30));
// { dc1.orders-3 -> OffsetAndMetadata(2), dc1.orders-7 -> OffsetAndMetadata(1874), ... }
```

**Трансляция консервативна по замыслу.** Возвращаемый offset — это последняя точка синхронизации
**на уровне или до** закоммиченного offset, никогда не после:

```
offset syncs recorded:  src 900 -> tgt 0 ,  src 1500 -> tgt 600
group committed:        src 1002
translated result:      tgt 0+(nothing interpolatable past the sync)  ->  resumes EARLY
consequence:            records between tgt 0 and the true position are REPROCESSED
```

- **Трансляция никогда не пропускает; она может дублировать.** Для DR это правильный перекос —
  at-least-once при failover восстановимо, потеря данных — нет.
- **Окно дублирования ≈ `offset.lag.max`** (по умолчанию 100) **на партицию**, плюс то, что
  добавляет интервал checkpoint'ов.
- **`sync.group.offsets.enabled=true` пишет только в группы, неактивные на target.**
  Группу, активно читающую там, он не перетрёт — поэтому во время active-active теста offset'ы
  выглядят «не синхронизированными», а после остановки consumer'ов появляются мгновенно.

```properties
offset.lag.max=100        # насколько sync может отстать до новой точки синхронизации; меньше = точнее трансляция, больше внутреннего трафика
```

**Подводный камень:** `sync.group.offsets.enabled` по умолчанию **false**. Checkpoint'ы пишутся в
`<alias>.checkpoints.internal`, но в `__consumer_offsets` на target их никто не записывает, пока вы
не включите эту настройку или сами не вызовете `RemoteClusterUtils`. Многие команды обнаруживают при
failover, что данные трансляции есть, но их никто не применил.

---

## Топологии

### Active–Passive (DR)

```
          PRODUCERS                          (no producers)
              |
      +-------v--------+   MM2 one-way   +----------------+
      |   dc1 ACTIVE   |---------------->|  dc2 PASSIVE   |
      |  orders        |                 |  dc1.orders    |
      +----------------+                 +----------------+
              |                                   |
         CONSUMERS                        (consumers idle/stopped,
                                           offsets kept warm by checkpoints)
```

- **Самый простой вариант и выбор по умолчанию.** Один кластер на запись, без разрешения конфликтов и петель.
- **Пассивная сторона не бездействует** — checkpoint'ы держат offset'ы consumer'ов актуальными, поэтому failover быстрый.
- **Failback требует развернуть поток в обратную сторону** и разобраться с данными, принятыми dc2, пока он был активным.

### Active–Active

```
      PRODUCERS(eu)                                     PRODUCERS(us)
           |                                                  |
   +-------v--------+                                 +-------v--------+
   | dc1            |<------------- MM2 ------------->| dc2            |
   | orders  (local)|                                 | orders  (local)|
   | dc2.orders     |                                 | dc1.orders     |
   +----------------+                                 +----------------+
           |                                                  |
   consumers subscribe to                           consumers subscribe to
   Pattern "(dc2\.)?orders"                         Pattern "(dc1\.)?orders"
```

- **Каждый кластер владеет своим локальным топиком**; зеркальная копия read-only по соглашению —
  ничто в Kafka это не обеспечивает.
- **Глобального порядка нет.** Запись в `orders` и запись в `dc2.orders` имеют несвязанные offset'ы
  и никаких гарантий межкластерного порядка.
- **Разделяйте владение записью**, а не только трафик — направляйте записи данного ключа ровно в
  один кластер, иначе получите проблему разрешения конфликтов, которую Kafka за вас не решит.

### Hub-and-Spoke / Агрегация

```
   dc1 ---\
   dc2 -----> aggregate cluster: dc1.events, dc2.events, dc3.events
   dc3 ---/     (analytics consumers read all three with a regex subscription)
```

| Топология | Конфликты записи | Сложность failover | Типичный драйвер |
|---|---|---|---|
| Active–passive | Нет | Умеренная — одна процедура переключения | Регуляторный DR, RTO в минутах |
| Active–active | **Решать вам** | Высокая — двунаправленное состояние offset'ов | Локальная по задержке запись в нескольких регионах |
| Hub-and-spoke | Нет (hub только на чтение) | Н/П — hub не является целью HA | Централизованная аналитика, загрузка в data lake |

**Подводный камень:** active–active **не** даёт вам единый геораспределённый топик. Он даёт два
топика, каждый из которых содержит свою часть данных плюс зеркальную копию другой.
Consumer'ы должны читать оба, и любая логика, предполагающая единый полностью упорядоченный поток
по ключу, ломается в тот момент, когда ключ записан в обоих регионах.

---

## Анализ RPO / RTO

```
RPO = asynchronous replication lag at the instant of failure
      = (produce ack on source) -> (record durable on target)

      source batch linger + MM2 consumer fetch + WAN RTT + target produce + target replication
          ~5 ms          +    ~50-500 ms     +  ~80 ms  +    ~5 ms      +     ~10 ms
      = hundreds of milliseconds under healthy conditions
      = whatever the backlog is when the WAN is degraded  <- the number that actually matters

RTO = detect + decide + repoint producers + translate offsets + start consumers
```

| Фактор | Влияние на RPO |
|---|---|
| Пропускная способность WAN < пиковой скорости записи | MM2 отстаёт на пиках; RPO = длительность backlog, может быть минуты–часы |
| `emit.checkpoints.interval.seconds` | Устаревание offset'ов независимо от устаревания данных → лишняя повторная обработка, а не потеря |
| `offset.lag.max` | Гранулярность трансляции → размер окна дубликатов |
| Отказ worker'ов MM2 | RPO растёт линейно с длительностью отказа |
| Настройка `acks` на источнике | `acks=1` может потерять данные *ещё до того*, как MM2 их увидит — составляющая RPO, с которой MM2 помочь не может |

```bash
# Единственный достоверный замер RPO: сравнивать timestamp'ы heartbeat'ов, а не offset'ы
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats --partition 0 --max-messages 1 \
  --property print.timestamp=true --offset $(($(kafka-get-offsets.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats | cut -d: -f3) - 1))
# CreateTime:1764412800123  dc1  1764412800123
# Сравнить с now() на target -> сквозной lag репликации в мс
```

| JMX-метрика (`kafka.connect.mirror:type=MirrorSourceConnector`) | Значение |
|---|---|
| `replication-latency-ms-avg` / `-max` | Timestamp записи → время добавления на target. **Метрика RPO** |
| `record-age-ms-max` | Возраст записей, зеркалируемых прямо сейчас |
| `byte-rate`, `record-rate` | Пропускная способность; сравнивать со скоростью записи на источнике |
| `checkpoint-latency-ms-max` (CheckpointConnector) | Устаревание трансляции offset'ов |

**Подводный камень:** consumer lag source-коннектора MM2 на кластере-источнике — лишь *частичный*
сигнал RPO: он перестаёт учитывать запись, как только MM2 её прочитал, но до того, как она надёжно
сохранена на target. При замедлении на стороне target lag выглядит нормально, а реальный RPO растёт.
Используйте `replication-latency-ms` или возраст heartbeat'а — оба измеряются сквозным образом.

---

## Базовая конфигурация

```properties
# mm2.properties — запуск: connect-mirror-maker.sh mm2.properties
clusters=dc1,dc2
dc1.bootstrap.servers=dc1-b1:9092,dc1-b2:9092,dc1-b3:9092
dc2.bootstrap.servers=dc2-b1:9092,dc2-b2:9092,dc2-b3:9092

dc1->dc2.enabled=true
dc1->dc2.topics=orders,payments,customers\..*
dc1->dc2.topics.exclude=.*\.internal,__.*,.*-changelog
dc1->dc2.groups=.*
dc1->dc2.groups.exclude=console-consumer-.*,connect-.*

dc2->dc1.enabled=false            # active-passive

# Точность репликации
sync.topic.configs.enabled=true
sync.topic.acls.enabled=true
refresh.topics.enabled=true
refresh.topics.interval.seconds=300
replication.factor=3
checkpoints.topic.replication.factor=3
heartbeats.topic.replication.factor=3
offset-syncs.topic.replication.factor=3
offset-syncs.topic.location=target

# Offset'ы
emit.checkpoints.enabled=true
emit.checkpoints.interval.seconds=30
sync.group.offsets.enabled=true
sync.group.offsets.interval.seconds=30
offset.lag.max=50

# Пропускная способность через WAN
tasks.max=16
dc1->dc2.producer.override.compression.type=zstd
dc1->dc2.producer.override.batch.size=524288
dc1->dc2.producer.override.linger.ms=100
dc1->dc2.producer.override.acks=all
dc1->dc2.consumer.receive.buffer.bytes=10485760          # MirrorSource читает consumer.*, а не consumer.override.*
dc1->dc2.consumer.fetch.min.bytes=1048576
dc1->dc2.consumer.max.partition.fetch.bytes=10485760
```

- **`tasks.max` ограничивает параллелизм на уровне партиций** — поток с 400 партициями и
  `tasks.max=4` даёт 100 партиций на task и не будет успевать на загруженном WAN.
- **`zstd` — правильный кодек для меж-DC** — байты в WAN дороже CPU. См. таблицу кодеков в
  `kafka-performance-tuning.deep-dive.md`.
- **Для канала с большим BDP нужно увеличивать TCP-буферы.** RTT 100 мс при 1 Гбит/с требует ~12 МБ
  в полёте; 64 КБ по умолчанию ограничивают одно соединение ~5 Мбит/с независимо от ёмкости канала.

**Подводный камень:** `sync.topic.configs.enabled=true` копирует `retention.ms` топика-источника на
target. Если у DR-кластера диски меньше и вы рассчитывали на более короткий локальный retention,
MM2 молча перезаписывает его на каждом цикле refresh и заполняет диски.

---

## Разобранный пример: DR failover с количественной оценкой окна потерь

**Исходные данные:** `dc1` активен (3 брокера, 240 партиций в 14 топиках, запись ~95 МБ/с),
`dc2` пассивен, MM2 работает на 3 Connect-worker'ах в dc2, `tasks.max=16`,
`sync.group.offsets.enabled=true`, `emit.checkpoints.interval.seconds=30`, `offset.lag.max=50`.
**Инцидент:** dc1 теряет питание в **14:22:10 UTC**. Полностью, мгновенно, без graceful shutdown.

### T+0 — Установить фактическую позицию репликации

```bash
# Насколько отстал dc2? Возраст heartbeat'а — это ground truth.
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats --partition 0 --max-messages 1 \
  --property print.timestamp=true --offset $(($(kafka-get-offsets.sh --bootstrap-server dc2-b1:9092 --topic dc1.heartbeats | cut -d: -f3) - 1))
# CreateTime:1764253316000   dc1   1764253316000
#   = 14:21:56 UTC

date -u +%s%3N
# 1764253330000   = 14:22:10 UTC
```

| Замер | Значение |
|---|---|
| Последний зеркалированный heartbeat | 14:21:56 |
| Время отказа | 14:22:10 |
| **Разрыв репликации (RPO)** | **14 секунд** |
| Скорость записи в момент отказа | ~95 МБ/с |
| **Оценка нереплицированных данных** | **~1.33 ГБ** |
| Записей при среднем размере ~1.1 КБ | **~1.2 миллиона записей** |

> **Ключевая мысль:** значение RPO нужно измерить со стороны *target* до любых восстановительных
> действий, и брать его надо из heartbeat'ов. Когда вы уже перезапустили MM2 или переключились,
> свидетельства о том, сколько было потеряно, исчезли. Зафиксировав это в первые пять минут, вы
> потом сможете ответить на вопрос «что мы потеряли».

### T+2 мин — Убедиться, что checkpoint'ы доехали, и изучить их

```bash
kafka-console-consumer.sh --bootstrap-server dc2-b1:9092 \
  --topic dc1.checkpoints.internal --from-beginning \
  --formatter org.apache.kafka.connect.mirror.formatters.CheckpointFormatter | tail -3
# Checkpoint{consumerGroupId=ledger, topicPartition=dc1.orders-3,
#   upstreamOffset=88471203, downstreamOffset=88469940, metadata=}
# Checkpoint{consumerGroupId=ledger, topicPartition=dc1.orders-7,
#   upstreamOffset=88402119, downstreamOffset=88400855, metadata=}
# Checkpoint{consumerGroupId=risk-engine, topicPartition=dc1.payments-1,
#   upstreamOffset=12004431, downstreamOffset=12003982, metadata=}

kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --describe --group ledger
# GROUP   TOPIC        PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
# ledger  dc1.orders   3          88469940        88470310        370
# ledger  dc1.orders   7          88400855        88401190        335
```

Цикл `sync.group.offsets` уже записал `CURRENT-OFFSET` — группа спозиционирована и готова.
Обратите внимание: `upstreamOffset ≠ downstreamOffset` (дрейф ~1263 на партиции 3) — это ровно то
допущение о постоянном сдвиге offset'ов, на котором ошибается ручная трансляция.

### T+5 мин — Остановить кровотечение: изолировать (fence) мёртвый кластер

```bash
# Не дать наполовину восстановившемуся dc1 принимать записи после перенаправления producer'ов.
# Делается на уровне DNS/LB, а НЕ в расчёте на то, что dc1 так и останется лежать.
# (точная команда зависит от вашего LB; главное — это происходит ДО шага 4)
```

### T+8 мин — Перенаправить producer'ы

```properties
# Конфиг producer'а — новый bootstrap, а имя топика меняется при использовании DefaultReplicationPolicy
bootstrap.servers=dc2-b1:9092,dc2-b2:9092,dc2-b3:9092
```

| Producer пишет в | Почему |
|---|---|
| `orders` (локальный, без префикса) на dc2 | Новые записи локальны для dc2; **не пишите в `dc1.orders`** |
| | Запись в зеркальный топик ломает failback и путает обнаружение петель |

### T+12 мин — Запустить consumer'ы с транслированных offset'ов

```bash
# Если sync.group.offsets НЕ был включён, примените трансляцию явно ДО запуска consumer'ов:
kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --group ledger \
  --reset-offsets --to-offset 88469940 --topic dc1.orders:3 --execute
```

Теперь consumer'ы должны читать **оба** топика — зеркальную историю и новые локальные записи:

```java
consumer.subscribe(Pattern.compile("(dc1\\.)?orders"));
```

### T+20 мин — Проверить и оценить количественно

```bash
kafka-consumer-groups.sh --bootstrap-server dc2-b1:9092 --describe --group ledger | head -5
# GROUP   TOPIC        PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
# ledger  dc1.orders   3          88470310        88470310        0
# ledger  orders       3          4471            4471            0
```

| Результат | Значение |
|---|---|
| **RPO (данные, безвозвратно потерянные вместе с dc1)** | ~14 с ≈ 1.2 млн записей |
| **Повторно обработанные дубликаты** (консервативность checkpoint'ов) | ~370 записей/партицию × 240 ≈ **~89 000** |
| **RTO (отказ → consumer'ы догнали)** | **~20 минут**, из них ~8 мин — принятие решения о failover |
| Доминирующая составляющая RTO | Задержка человеческого решения, а не какой-либо технический шаг |

### Проблема failback

```
dc1 returns at T+6h with 1.2M records that dc2 never received,
AND dc2 now holds 6 hours of records dc1 never received.

  dc1.orders[...] : unreplicated tail, offsets 88470310+
  dc2.orders      : 6h of new local writes

Neither cluster is a superset. There is no "just reverse MM2" that merges them.
```

| Шаг failback | Действие |
|---|---|
| 1 | **Не** давать dc1 принимать трафик producer'ов. Держать его изолированным |
| 2 | Выгрузить нереплицированный хвост dc1 в offline-топик/файл для ручной сверки |
| 3 | Включить репликацию `dc2->dc1`; dc1 получает `dc2.orders` и догоняет |
| 4 | Дождаться, пока возраст аналога `dc1.heartbeats` (`dc2.heartbeats` на dc1) упадёт ниже 1 с |
| 5 | Плановое окно обслуживания: остановить producer'ы, дать дочитать, перенаправить на dc1, развернуть поток |
| 6 | Сверить хвост из шага 2 через идемпотентный путь приёма в приложении, никогда не сырым replay |

**Подводный камень:** главный риск failover — не потеря данных, а **split-brain**. Если dc1 частично
восстановится, пока перенаправляются producer'ы, оба кластера будут принимать записи в один и тот же
логический топик, а MM2 охотно зеркалирует в обе стороны. Fencing dc1 на уровне сети/LB должен
произойти *до* перенаправления producer'ов и не должен зависеть от содействия самого dc1.

---

## Операционный чек-лист

| Проверка | Команда / метрика | Норма |
|---|---|---|
| Поток жив | `curl -s dc2-connect:8083/connectors \| jq` | Все три коннектора `RUNNING` |
| Сбои task'ов | `curl -s dc2-connect:8083/connectors/MirrorSourceConnector/status` | Нет task'ов в `FAILED` |
| Сквозной lag | Возраст новейшей записи `<src>.heartbeats` | < 5 с |
| Задержка репликации | `replication-latency-ms-max` | В пределах бюджета RPO |
| Новые топики подхвачены | Сравнить список топиков источника с `<alias>.*` на target | Нет отсутствующих топиков |
| Новые партиции подхвачены | `kafka-topics.sh --describe` на обеих сторонах | Количество совпадает |
| Трансляция offset'ов свежая | Возраст новейшей записи в `<alias>.checkpoints.internal` | < 2× интервала checkpoint'ов |
| Запас на target | Диск target + ёмкость по записи | Выдерживает всплеск backlog после отказа WAN |

**Подводный камень:** `refresh.topics.interval.seconds` (по умолчанию 600) означает, что топик,
созданный на источнике, не зеркалируется до 10 минут, и расширение партиций — тоже. При failover в
этом окне самые новые топики на target просто отсутствуют — не отстают, а отсутствуют. Уменьшайте
интервал на кластерах, где топики создаются в self-service.

---

## Связанные материалы

- `12-databases-storage/deep-dives/backup-restore-strategies.deep-dive.md` — постановка RPO/RTO,
  почему асинхронная репликация — не backup, паттерны failback и сверки
- `kafka-performance-tuning.deep-dive.md` — кодеки сжатия и размеры TCP-буферов для WAN-каналов
- `kafka-security-hardening.deep-dive.md` — межкластерные credentials и синхронизация ACL, выполняемая MM2
- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` —
  механика `__consumer_offsets`, лежащая в основе трансляции offset'ов
