# Deep Dive: внутреннее устройство Kafka Streams

Kafka Streams — это **библиотека**, а не кластер: никакого сервера Streams, который нужно эксплуатировать,
нет. Приложение, встраивающее её, — обычный JVM-процесс, который одновременно является Kafka consumer'ом,
Kafka producer'ом и хостом локального RocksDB. Почти все эксплуатационные сюрпризы порождает
именно третья роль. Механика consumer group здесь считается известной; см.
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Топология: граф выполнения

Топология — это DAG из трёх видов узлов, скомпилированный из DSL или объявленный напрямую через
Processor API.

| Тип узла | Читает из | Пишет в | Пример |
|---|---|---|---|
| **Source** | Kafka-топика | Нижестоящие процессоры | `builder.stream("orders")` |
| **Processor** | Вышестоящего узла | Нижестоящие узлы, опционально state store | `filter`, `map`, `aggregate`, `join` |
| **Sink** | Вышестоящего узла | Kafka-топик | `.to("enriched-orders")` |

```
         SOURCE: orders              SOURCE: customers
              |                             |
         KSTREAM-FILTER                KTABLE-SOURCE
              |                             |
              +------> KSTREAM-KTABLE-JOIN <+
                              |
                       KSTREAM-AGGREGATE ----> [STATE STORE: order-totals]
                              |                         |
                              |                    (changelog)
                              v                         v
                       SINK: order-summary    app-id-order-totals-changelog
```

```java
Topology topology = builder.build();
System.out.println(topology.describe());   // print this before every deploy
```

- **Вывод `topology.describe()` — это контракт**: он называет каждый внутренний топик и store.
  Сравнивайте его между релизами; неожиданное переименование означает потерю данных при обновлении.
- **Значимая единица — sub-topology.** Топология разбивается на sub-topologies в каждой
  точке, где данные должны быть **репартиционированы** (узел `through`/`repartition` или любая меняющая ключ
  операция, за которой следует агрегация или join).
- **Каждая sub-topology распараллеливается независимо** — задачи выделяются на каждую sub-topology,
  поэтому приложение с двумя sub-topologies над 12 партициями даёт 24 задачи, а не 12.

> **Ключевая мысль:** меняющая ключ операция (`selectKey`, `map`, `flatMap`, `groupBy`), за которой следует
> stateful-операция, молча вставляет внутренний **repartition-топик**. Это полный дополнительный
> круг через брокер — produce, репликация, повторное потребление — и это самая крупная скрытая
> статья расходов в большинстве приложений Streams. `groupByKey` (без смены ключа) её избегает; `groupBy` — нет.

**Подводный камень:** имена внутренних топиков содержат `application.id`. Смена `application.id`, чтобы «сбросить
приложение», оставляет все changelog- и repartition-топики осиротевшими и стартует с пустым state store — это не
сброс, а тихая полная потеря состояния плюс постоянная утечка диска на старых топиках.

---

## Потоки, задачи и партиции

```
application.id = order-processor      3 instances x num.stream.threads=2 = 6 stream threads
input topic "orders" = 12 partitions, single sub-topology  -> 12 tasks (0_0 .. 0_11)

  Instance A                Instance B                Instance C
  +---------------+         +---------------+         +---------------+
  | thread-1      |         | thread-1      |         | thread-1      |
  |  task 0_0     |         |  task 0_4     |         |  task 0_8     |
  |  task 0_1     |         |  task 0_5     |         |  task 0_9     |
  | thread-2      |         | thread-2      |         | thread-2      |
  |  task 0_2     |         |  task 0_6     |         |  task 0_10    |
  |  task 0_3     |         |  task 0_7     |         |  task 0_11    |
  +---------------+         +---------------+         +---------------+
```

| Понятие | Правило |
|---|---|
| **Количество задач** | `max(partitions)` по топикам каждой sub-topology, просуммированное по всем sub-topologies |
| **ID задачи** | `<subtopology>_<partition>` — например, `1_7` это sub-topology 1, партиция 7 |
| **Поток** | Владеет 0..N задачами, выполняет их **последовательно** в одном poll-цикле. Один consumer на поток |
| **Максимальный полезный параллелизм** | Общее число задач. Потоки сверх этого простаивают |
| **Задача — единица назначения** | Задачи перемещаются между потоками/инстансами при rebalance; партиции никогда не дробятся |

- **Задачи — это не потоки** — одна медленная задача блокирует все остальные задачи того же потока, потому что
  поток обрабатывает свои задачи в едином цикле. Поэтому одна горячая партиция ухудшает работу
  несвязанных партиций, оказавшихся на том же потоке.
- **`num.stream.threads` против инстансов** — потоки разделяют JVM heap и нативную память RocksDB;
  инстансы — нет. При большом состоянии предпочитайте больше инстансов, а не больше потоков.
- **Избыточные потоки — чистое расточительство**: 8 потоков на 4 задачи оставляют 4 потока простаивающими,
  при этом они продолжают держать consumer-соединения и память.

```properties
application.id=order-processor
num.stream.threads=2
```

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group order-processor
# TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG   CONSUMER-ID
# orders  0          8847231         8847245         14    order-processor-...-StreamThread-1-consumer
```

**Подводный камень:** ID consumer group в Streams — это **и есть** `application.id`. Два разных приложения
с общим `application.id` молча вступают в одну группу, делят партиции между собой, и
каждое видит половину данных — без единой ошибки где бы то ни было.

---

## State store, RocksDB и changelog

За каждым stateful-оператором (`aggregate`, `count`, `reduce`, оконные операции, table join) стоит
**state store**: встроенный экземпляр RocksDB на локальном диске плюс Kafka-топик, делающий его
отказоустойчивым.

```
   record in  --->  [ RocksDB: memtable -> SST files on local disk ]
                              |
                              +---> changelog topic  <app-id>-<store>-changelog
                                    cleanup.policy=compact
                                    key = store key, value = store value
                                    tombstone = key deleted
```

| Свойство | Подробности |
|---|---|
| Расположение store | `${state.dir}/${application.id}/${task-id}/rocksdb/${store-name}` |
| `state.dir` по умолчанию | `/tmp/kafka-streams` — **всегда переопределяйте** |
| Имя changelog | `<application.id>-<store-name>-changelog` |
| Политика changelog | `cleanup.policy=compact` (оконные store: `compact,delete` с retention = window + grace) |
| Путь записи | Запись в store → produce в changelog, под EOS оба в одной транзакции |
| Восстановление | Проигрывание changelog с начала в новый RocksDB |

- **Changelog — источник истины, RocksDB — кэш**: потеря локального диска стоит
  *времени* восстановления, но никогда корректности.
- **Changelog компактируется**, поэтому его размер стремится к числу различных ключей, а не
  к числу обновлений. См. `log-compaction-internals.deep-dive.md`.
- **У `in-memory` store тоже есть changelog** — `Stores.inMemoryKeyValueStore()` убирает
  диск, но не стоимость восстановления.
- **Отключение логирования** (`Materialized.withLoggingDisabled()`) делает store невосстановимым.
  Допустимо только для состояния, которое можно перестроить из внешней системы.

```java
builder.stream("orders", Consumed.with(Serdes.String(), orderSerde))
    .groupByKey()
    .aggregate(
        OrderTotal::new,
        (key, order, total) -> total.add(order.amount()),
        Materialized.<String, OrderTotal, KeyValueStore<Bytes, byte[]>>as("order-totals")
            .withKeySerde(Serdes.String())
            .withValueSerde(orderTotalSerde)
            .withCachingEnabled()            // record cache: dedupes updates before emit
    )
    .toStream()
    .to("order-summary");
```

**Память RocksDB находится off-heap и выделяется на каждый store каждой задачи.** Это причина номер один того,
что контейнеры Streams получают OOMKilled в Kubernetes несмотря на правильно заданный `-Xmx`:

```
per task per store ≈ write_buffer_size × max_write_buffer_number + block_cache_size
default           ≈ 16 MB × 3 + 50 MB = 98 MB  (off-heap, invisible to the JVM)

12 tasks × 2 stores × 98 MB = 2.35 GB off-heap on one instance
```

```java
// Bound it with a SHARED cache and write-buffer manager across all stores in the process
public class BoundedRocksDBConfig implements RocksDBConfigSetter {
    private static final Cache CACHE = new LRUCache(512L * 1024 * 1024);
    private static final WriteBufferManager WBM = new WriteBufferManager(256L * 1024 * 1024, CACHE);
    @Override public void setConfig(String storeName, Options options, Map<String, Object> configs) {
        BlockBasedTableConfig t = (BlockBasedTableConfig) options.tableFormatConfig();
        t.setBlockCache(CACHE);
        t.setCacheIndexAndFilterBlocks(true);
        options.setTableFormatConfig(t);
        options.setWriteBufferManager(WBM);
    }
}
```

```properties
rocksdb.config.setter=com.example.BoundedRocksDBConfig
state.dir=/var/lib/kafka-streams
statestore.cache.max.bytes=10485760
```

**Подводный камень:** `statestore.cache.max.bytes` (ранее `cache.max.bytes.buffering`) — это **record
cache**, буфер дедупликации эмитов в JVM heap, совершенно отдельный от block cache
RocksDB. Тюнить один, имея в виду другой, — частый тупик. Record cache также
меняет *семантику вывода*: больший кэш отдаёт вниз по потоку меньше промежуточных обновлений и позже.

---

## KStream, KTable и GlobalKTable

| | `KStream` | `KTable` | `GlobalKTable` |
|---|---|---|---|
| Семантика | Поток событий — каждая запись это факт | Changelog — каждая запись делает upsert ключа | Changelog, полностью реплицированный |
| Повторный ключ | Два независимых события | Второе заменяет первое | Второе заменяет первое |
| Значение `null` | Обычная запись | **Tombstone** — удаляет ключ | Tombstone |
| Партиционирование | Распределено по задачам | Распределено по задачам | **Каждый инстанс держит все партиции** |
| Нужно co-partitioning для join | Да | Да | **Нет** |
| Join срабатывает по | Только левой стороне (стороне stream) | Любой стороне | Только стороне stream |
| Расход памяти/диска | Нет (stateless, если нет агрегации) | 1/N данных на инстанс | **Полный датасет на каждом инстансе** |
| Типичное применение | Транзакции, клики, телеметрия | Текущий баланс счёта, последнее состояние | Небольшие справочники: курсы валют, коды стран |

> **Ключевая мысль:** `GlobalKTable` покупает свободу от co-partitioning ценой полной
> репликации на каждом инстансе *и* полной загрузки при старте. Это верно для справочной таблицы
> на 50k строк и катастрофа для таблицы сущностей на 50M строк — деплоймент из 20 инстансов держал бы
> 20 полных копий, и каждый рестарт перечитывал бы весь топик до начала обработки.

**Подводный камень:** join с `GlobalKTable` **не** синхронизированы по времени. Глобальный store обновляется
отдельным `GlobalStreamThread` по собственному расписанию, поэтому запись stream может соединиться с версией
справочных данных, которая новее или старше её собственного timestamp. Везде, где важна
временна́я корректность, используйте co-partitioned `KTable`.

---

## Co-partitioning: жёсткое требование

Два топика co-partitioned, когда:

1. **Одинаковое число партиций** и
2. **Одинаковая стратегия партиционирования** на одном типе ключа (идентичные байты сериализованного ключа → тот же
   номер партиции).

```
         orders (12 partitions)        customers (12 partitions)
         key = customerId              key = customerId
                |                              |
         task 0_7 owns orders-7  +  customers-7   <- same customerId lands in both
```

Если число партиций различается, Streams сразу падает с ошибкой:

```
org.apache.kafka.streams.errors.TopologyException: Invalid topology:
  stream-stream join topics orders (12 partitions) and customers (6 partitions)
  are not co-partitioned
```

```java
// Fix by forcing a repartition to the matching count — costs a full topic round trip
KStream<String, Customer> aligned = customers
    .repartition(Repartitioned.<String, Customer>as("customers-aligned").withNumberOfPartitions(12));
```

**Подводный камень:** co-partitioning молча ломается, когда producer в сервисе другой команды использует
кастомный partitioner или пишет ключи `String` там, где Streams ожидает побайтово идентичную `byte[]`-кодировку.
*Количество* партиций совпадает, join компилируется, а записи просто никогда не сопоставляются — на выходе
получается тихо неполный результат, а не ошибка.

---

## Join

| Join | Слева | Справа | Оконный | Вывод при отсутствии правой стороны |
|---|---|---|---|---|
| **Stream–Stream** | `KStream` | `KStream` | **Обязательно** (`JoinWindows`) | Inner: ничего. Left: `(l, null)` после закрытия окна |
| **Stream–Table** | `KStream` | `KTable` | Нет | Inner: ничего. Left: `(l, null)` сразу |
| **Table–Table** | `KTable` | `KTable` | Нет (есть вариант с foreign key) | Inner: tombstone. Left: `(l, null)` |
| **Stream–GlobalTable** | `KStream` | `GlobalKTable` | Нет | Inner: ничего. Left: `(l, null)` |

```java
// Stream-stream: both sides buffered in windowed state stores for the window duration
orders.join(shipments,
    (order, shipment) -> new Fulfilled(order, shipment),
    JoinWindows.ofTimeDifferenceAndGrace(Duration.ofMinutes(30), Duration.ofMinutes(5)),
    StreamJoined.with(Serdes.String(), orderSerde, shipmentSerde));

// Stream-table: lookup only, no buffering of the stream side
orders.join(customerTable, (order, customer) -> order.withCustomer(customer));
```

- **Дорогой — это stream–stream join**: обе стороны материализуются в оконные
  store на всё окно + grace period, каждый со своим changelog. 30-минутное окно на
  двух потоках по 100 MB/min буферизует ~6 ГБ состояния.
- **Stream–table join асимметричен** — вывод порождает только запись со стороны stream. Обновление
  таблицы не эмитит задним числом join для уже прошедших записей stream.
- **Table–table join эмитит с любой стороны** — одно обновление широко ссылаемой строки
  справа может породить всплеск выходных записей.

**Подводный камень:** stream–table join ищет *текущее* значение таблицы, а не значение на момент
timestamp записи stream. Поэтому проигрывание исторических данных через stream–table join соединяет
старые события с сегодняшней таблицей и даёт результаты, отличные от тех, что выдал живой прогон.
Из-за этого stream–table join невоспроизводимы при повторной обработке, если не проигрывать и таблицу.

---

## Оконные операции

| Тип | Сдвигается на | Пересекаются | Запись принадлежит | Стоимость store |
|---|---|---|---|---|
| **Tumbling** | Размер окна | Нет | Ровно 1 окну | 1× |
| **Hopping** | `advanceBy` < size | Да | `size / advance` окнам | **`size / advance`×** |
| **Sliding** | Управляется событиями | Да | Окнам, где пара укладывается в разницу | Умеренная |
| **Session** | Период неактивности | Нет (сливаются) | Сессии динамического размера | Переменная; слияние при позднем приходе |

```java
TimeWindows.ofSizeAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1));            // tumbling
TimeWindows.ofSizeAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1))
           .advanceBy(Duration.ofMinutes(1));                                        // hopping: 5x writes
SlidingWindows.ofTimeDifferenceAndGrace(Duration.ofMinutes(5), Duration.ofMinutes(1));
SessionWindows.ofInactivityGapAndGrace(Duration.ofMinutes(10), Duration.ofMinutes(2));
```

- **Grace period — это допуск на позднее поступление.** После `window end + grace` поздняя запись
  отбрасывается и учитывается в `dropped-records-total`. Grace по умолчанию — 24 часа в старых версиях
  и `0` с билдерами `...WithNoGrace` (`...AndGrace` задаёт его явно) — это изменение поведения легко пропустить.
- **Hopping-окна умножают записи** — 5-минутное окно со сдвигом 1 минута пишет каждую
  запись в 5 окон, с 5-кратным трафиком changelog и 5-кратным размером store.
- **Retention окна должен превышать size + grace**, иначе Streams отклонит топологию.
- **Session-окна сливаются задним числом** — запись, пришедшая между двумя сессиями, объединяет их,
  эмитя tombstone для обеих старых сессий и одну запись для объединённой.

**Подводный камень:** окна управляются **event time** (`timestamp.extractor`), которое по умолчанию равно
встроенному timestamp записи. Если для топика задано `message.timestamp.type=LogAppendTime` (брокерный
дефолт: `log.message.timestamp.type`), каждая запись несёт время прибытия на брокер, и event-time оконная обработка без всякой ошибки вырождается
в processing-time — из-за чего обработка неупорядоченных данных и grace period теряют
смысл.

---

## Standby-реплики и процесс восстановления

```
num.standby.replicas=1

  Instance A (ACTIVE task 0_3)          Instance B (STANDBY task 0_3)
  RocksDB  <--- changelog ---+          RocksDB <--- changelog (continuous tail read)
  processes records          |                  does NOT process records
                             +------------------+

  Instance A dies -> B's store is already ~current -> restore is seconds, not minutes
```

| Параметр | Эффект |
|---|---|
| `num.standby.replicas` | Тёплые копии на задачу. `1` — стандартное production-значение |
| `acceptable.recovery.lag` (по умолчанию 10000) | Standby с таким отставанием от конца считается «догнавшим» и может сразу принять задачу |
| `max.warmup.replicas` (по умолчанию 2) | Ограничение числа одновременных warm-up задач, чтобы ограничить нагрузку на брокеры от восстановления |
| `probing.rebalance.interval.ms` (по умолчанию 10 мин) | Как часто Streams перепроверяет, готов ли warm-up к повышению |
| `task.assignor.class` | `HighAvailabilityTaskAssignor` (по умолчанию) оставляет задачи на отстающих, но живых инстансах, а не переносит их |

**Оценка времени восстановления** — это число, определяющее ваш SLO восстановления:

```
restore_seconds = changelog_bytes / effective_restore_throughput

effective throughput: 30-80 MB/s per task-thread, bounded by RocksDB bulk-write, not network.
Parallelism = number of restoring threads on the instance.
```

> **Ключевая мысль:** High Availability assignor намеренно оставляет задачу на инстансе, чьё
> состояние *устарело*, пока warm-up копия догоняет в другом месте, а затем мигрирует. Так кратковременная
> несвежесть обменивается на доступность — противоположность старому поведению «перенести немедленно и блокироваться
> на restore». Если вам строгая свежесть важнее доступности, это та ручка, которую нужно понимать.

```java
// Observe restores — without this you are blind during recovery
streams.setGlobalStateRestoreListener(new StateRestoreListener() {
    public void onRestoreStart(TopicPartition tp, String store, long start, long end) {
        log.info("restore start {} {} records={}", store, tp, end - start);
    }
    public void onRestoreEnd(TopicPartition tp, String store, long totalRestored) {
        log.info("restore end {} {} restored={}", store, tp, totalRestored);
    }
    public void onBatchRestored(TopicPartition tp, String s, long end, long n) { }
});
```

**Подводный камень:** standby-реплики непрерывно расходуют fetch-полосу брокеров и держат на диске полную вторую
копию состояния. `num.standby.replicas=1` удваивает дисковый след Streams
и добавляет постоянный fetch-трафик changelog — заложите это в бюджет, а не обнаруживайте, когда
диски заполнятся.

---

## Exactly-Once v2

`exactly_once_v2` (EOSv2, Kafka 2.5+, единственный поддерживаемый режим EOS в 4.x) делает
цикл consume → обновление состояния → produce → commit offset атомарным.

| | `at_least_once` (по умолчанию) | `exactly_once_v2` |
|---|---|---|
| Producer'ы | Один на поток | **Один на поток** (v1 использовал по одному на *задачу*) |
| Commit interval по умолчанию | 30000 мс | **100 мс** |
| Цена по пропускной способности | Базовый уровень | обычно ~5–15% |
| Цена по задержке | Базовый уровень | +commit interval для нижестоящих читателей |
| При сбое | Повторы могут дублировать вывод и дважды учитывать состояние | Состояние и вывод откатываются вместе |
| Требование к потребителям | Нет | Consumer'ы должны задать `isolation.level=read_committed` |

```properties
processing.guarantee=exactly_once_v2
commit.interval.ms=100
transaction.timeout.ms=60000
# broker-side, required:
transaction.state.log.replication.factor=3
transaction.state.log.min.isr=2
```

- **EOSv2 сократил число producer'ов с одного на задачу до одного на поток**, поэтому он масштабируется до большого
  числа партиций там, где v1 захлёбывался под нагрузкой на transaction coordinator.
- **`read_committed` обязателен ниже по потоку** — без него читатель видит прерванные записи, и
  exactly-once был бессмысленен.
- **`transaction.timeout.ms` должен превышать максимальное время, в течение которого транзакция остаётся открытой**
  (commit interval плюс самая долгая заминка обработки), иначе coordinator прервёт её прямо под потоком.
- **EOS не покрывает внешние побочные эффекты** — та же граница, что и у низкоуровневого транзакционного API,
  описанного в `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

**Подводный камень:** EOS принуждает `commit.interval.ms=100`, поэтому каждая задача коммитит транзакцию ~10×/сек,
каждый раз записывая marker в каждую выходную партицию. На топологии с множеством выходных топиков это
резко умножает число мелких записей и часто становится причиной «EOS замедлил наш кластер» —
повышение `commit.interval.ms` до 1000 мс возвращает большую часть пропускной способности ценой 1 с
задержки видимости ниже по потоку.

---

## Разобранный пример: агрегация, changelog и стоимость rebalance

**Приложение:** `order-processor`, 3 инстанса × 2 потока, вход `orders` с 12 партициями,
изначально `num.standby.replicas=0`, `processing.guarantee=exactly_once_v2`.

### Шаг 1 — Проследить одну запись через топологию

```java
builder.stream("orders", Consumed.with(Serdes.String(), orderSerde))   // key = customerId
    .groupByKey()
    .aggregate(OrderTotal::new,
        (k, order, total) -> total.add(order.amount()),
        Materialized.as("order-totals"))
    .toStream().to("order-summary");
```

Запись `key="cust-8841", value={amount: 42.50}` приходит в `orders-7`, которой владеет задача `0_7`:

| # | Действие | Где | Что наблюдаемо |
|---|---|---|---|
| 1 | `poll()` возвращает запись | StreamThread-1, Instance B | `records-consumed-total` +1 |
| 2 | `get("cust-8841")` | RocksDB `0_7/rocksdb/order-totals` | попадание в block cache или чтение SST |
| 3 | Выполняется агрегатор: 310.00 + 42.50 = 352.50 | heap | `process-rate` +1 |
| 4 | `put("cust-8841", 352.50)` | RocksDB memtable | — |
| 5 | Produce в changelog | `order-processor-order-totals-changelog-7` | ключ `cust-8841`, значение `352.50` |
| 6 | Record cache удерживает эмит | heap (`statestore.cache.max.bytes`) | вниз по потоку **ещё не** отправлено |
| 7 | Flush кэша или тик коммита | — | `order-summary-7` получает `cust-8841 → 352.50` |
| 8 | Commit: offsets + changelog + вывод в одной транзакции | transaction coordinator | `commit-rate` +1 |

> **Ключевая мысль:** из-за шага 6 «вывод агрегации запаздывает / в нём не хватает записей» почти
> всегда означает record cache, а не баг. При включённом кэшировании downstream видит *последнее* значение по ключу
> за каждый flush, а не каждое промежуточное. `withCachingDisabled()` эмитит каждое обновление — это правильно
> для change-data фидов и губительно для счётчиков с высокой частотой обновлений.

```bash
kafka-console-consumer.sh --bootstrap-server b1:9092 \
  --topic order-processor-order-totals-changelog --from-beginning \
  --property print.key=true --property print.offset=true | head -4
# offset:4410221  cust-8841  {"total":310.00,"count":7}
# offset:4410222  cust-9003  {"total":88.10,"count":2}
# offset:4410223  cust-8841  {"total":352.50,"count":8}   <- our record; offset 4410221 now compactable
```

### Шаг 2 — Оценить размер состояния

| Величина | Значение |
|---|---|
| Различные клиенты (ключи) | 18,000,000 |
| Сериализованные ключ + значение | ~96 байт |
| Логический размер store | 18M × 96 B ≈ **1.73 ГБ** |
| Партиции / задачи | 12 |
| Состояние на задачу | ~144 МБ |
| На инстанс (4 задачи) | ~576 МБ RocksDB + ~390 МБ off-heap буферов RocksDB |
| Размер changelog после компакции | ~1.9 ГБ (сжатый хвост + несжатая голова) |
| Changelog на партицию | ~160 МБ |

### Шаг 3 — Instance B умирает. Оцениваем восстановление.

```
t+0s     Instance B (threads 1-2, tasks 0_4..0_7) is SIGKILLed
t+0s     No clean close -> no LeaveGroup sent
t+45s    session.timeout.ms (45000) expires; coordinator declares B dead
t+45s    Rebalance: tasks 0_4..0_7 assigned across A and C
t+46s    A and C open EMPTY RocksDB dirs for the new tasks, enter RESTORING
t+46s    Restore consumers read each changelog partition from offset 0
...
t+?      RUNNING
```

Арифметика восстановления без standby:

```
state to restore      = 4 tasks x 144 MB  = 576 MB
split across          = 2 surviving instances, 2 restoring threads each
per restoring thread  = 144 MB
throughput            = ~45 MB/s per thread (RocksDB bulk write bound)

restore               = 144 MB / 45 MB/s  = ~3.2 s (4 moved tasks, 4 surviving threads: one each)
total unavailability  = 45 s (detection) + 1 s (rebalance) + ~3 s (restore)
                      = ~49 s, of which 92% is DETECTION, not restore
```

Тот же сбой при store объёмом 40 ГБ:

```
per task              = 40 GB / 12 = 3.33 GB
restore per task      = 3.33 GB / 45 MB/s = ~74 s
one moved task/thread = ~74 s
total                 = 45 + 1 + 74 = ~120 s  -> restore now dominates
```

### Шаг 4 — Применить исправления и измерить заново

| Изменение | Механизм | Эффект в случае 40 ГБ |
|---|---|---|
| `session.timeout.ms=10000`, `heartbeat.interval.ms=3000` | Более быстрое обнаружение отказа | 45 с → 10 с |
| `num.standby.replicas=1` | Тёплый store уже читает хвост changelog | restore 74 с → догон ~2 с |
| `acceptable.recovery.lag=10000` | Standby повышается сразу, если укладывается в lag | позволяет избежать probing-раунда |
| По SIGTERM закрыть и запросить выход из группы (4.2+: `streams.close(CloseOptions.groupMembershipOperation(GroupMembershipOperation.LEAVE_GROUP))`) | Отправляется LeaveGroup; обычный `close()` по умолчанию его не шлёт | плановые рестарты: обнаружение → ~0 с |

```
Unplanned kill, after:   10 s detection + 1 s rebalance + ~2 s catch-up  = ~13 s   (was ~120 s)
Planned rolling restart: ~0 s detection + 1 s rebalance + ~2 s catch-up  = ~3 s
```

```java
// Confirm standbys exist. Restore consumers commit no offsets, so kafka-consumer-groups.sh
// does not show changelog partitions; ask the application.
for (ThreadMetadata t : streams.metadataForLocalThreads()) {
    log.info("{} active={} standby={}", t.threadName(), t.activeTasks(), t.standbyTasks());
}
```

> **Ключевая мысль:** при малом состоянии во времени восстановления доминирует **обнаружение отказа**
> (`session.timeout.ms`), и standby почти не важны. При большом доминирует **пропускная способность
> восстановления**, и standby — единственный действенный рычаг. Измерьте размер store на задачу, прежде чем
> решать, какую ручку крутить — у этих двух режимов противоположные ответы.

**Подводный камень:** `kafka-streams-application-reset.sh` удаляет внутренние топики и сбрасывает входные offset'ы.
Запускать его можно только при **полностью остановленном** приложении; запуск против работающего приложения
оставляет группу в несогласованном состоянии с осиротевшими changelog и задачами, восстанавливающимися из
топиков, которые удаляются у них из-под ног.

---

## Справочник эксплуатационных метрик

| Метрика (JMX `kafka.streams:type=...`) | На что смотреть |
|---|---|
| `stream-metrics ... state` | Всё, кроме `RUNNING`, дольше нескольких секунд |
| `stream-thread-metrics ... process-rate` | Падение до 0 на одном потоке = поток застрял в медленной задаче |
| `stream-thread-metrics ... commit-latency-avg` | Рост = давление на transaction coordinator или брокер |
| `stream-task-metrics ... dropped-records-total` | **Не ноль = поздние записи за пределами grace отбрасываются** |
| `stream-state-metrics ... block-cache-hit-ratio` | Ниже ~0.90 = чтения RocksDB идут на диск |
| `stream-thread-metrics ... poll-latency-max` | Приближается к `max.poll.interval.ms` = скорое исключение из группы |
| Consumer `records-lag-max` на `-restore-consumer` | Прогресс restore во время восстановления |

**Подводный камень:** `dropped-records-total` и строка `WARN` в логе (`Skipping record for expired window`) —
единственные сигналы того, что grace period отбрасывает данные. Ничего не падает, а на дашбордах по умолчанию
эта метрика встречается редко, поэтому неверная настройка окна может месяцами оставаться незамеченной.

---

## См. также

- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` — протокол consumer
  group, cooperative rebalancing, транзакционный API, лежащий в основе EOSv2
- `log-compaction-internals.deep-dive.md` — как компактируются changelog-топики
- `kafka-performance-tuning.deep-dive.md` — page cache и размеры fetch, ограничивающие скорость восстановления
- `kafka-troubleshooting-playbook.deep-dive.md` — rebalance-штормы, `CommitFailedException`
