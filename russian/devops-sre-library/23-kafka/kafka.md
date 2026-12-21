# Apache Kafka

Справочник уровня оператора по Apache Kafka 3.x–4.x. Общие понятия — очередь против стрима,
терминология гарантий доставки, идемпотентный consumer и DLQ — описаны в
`13-messaging-streaming/messaging-streaming.md`; этот файл считает их известными и спускается
на уровень ниже — в механику, конфиги и эксплуатацию самой Kafka.

## Оглавление

- [Обзор архитектуры](#обзор-архитектуры)
- [ZooKeeper и KRaft](#zookeeper-и-kraft)
- [Топики, партиции и репликация](#топики-партиции-и-репликация)
- [Механика Producer](#механика-producer)
- [Механика Consumer](#механика-consumer)
- [Семантика доставки и транзакции](#семантика-доставки-и-транзакции)
- [Retention, compaction и хранение](#retention-compaction-и-хранение)
- [Пример расчёта ёмкости](#пример-расчёта-ёмкости)
- [Тюнинг производительности](#тюнинг-производительности)
- [Мониторинг и алертинг](#мониторинг-и-алертинг)
- [Безопасность](#безопасность)
- [Kafka Connect](#kafka-connect)
- [Kafka Streams и ksqlDB](#kafka-streams-и-ksqldb)
- [Управление схемами](#управление-схемами)
- [Операционный runbook](#операционный-runbook)
- [Multi-DC и Disaster Recovery](#multi-dc-и-disaster-recovery)
- [Типичные production-сбои](#типичные-production-сбои)

---

## Обзор архитектуры

Kafka — это партиционированный, реплицируемый, append-only commit log. Broker'ы хранят реплики
партиций на локальном диске и отдают их по бинарному TCP-протоколу; маршрутизацию делают клиенты.

```
                         ┌──────────── Controller quorum (KRaft) ───────────┐
                         │  C1 (leader)      C2 (follower)    C3 (follower) │
                         │        __cluster_metadata (Raft log)             │
                         └───────────────┬──────────────────────────────────┘
                                         │ metadata deltas (fetch)
          ┌──────────────────────────────┼──────────────────────────────┐
          ▼                              ▼                              ▼
   ┌─────────────┐               ┌─────────────┐               ┌─────────────┐
   │  Broker 1   │               │  Broker 2   │               │  Broker 3   │
   │ orders-0 (L)│◄─replica fetch│ orders-0 (F)│               │ orders-0 (F)│
   │ orders-1 (F)│               │ orders-1 (L)│──────────────►│ orders-1 (F)│
   │ orders-2 (F)│               │ orders-2 (F)│               │ orders-2 (L)│
   └──────▲──────┘               └──────▲──────┘               └──────▲──────┘
          │ produce/fetch to leader     │                             │
   ┌──────┴───────┐                     │                      ┌──────┴───────┐
   │  Producers   │─────────────────────┘                      │ Consumer grp │
   │ (partitioner)│                                            │ (coordinator │
   └──────────────┘                                            │  on a broker)│
                                                               └──────────────┘
```

| Компонент                   | Роль                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| **Broker**                  | Хранит реплики партиций, обслуживает produce/fetch, запускает group и transaction coordinator'ы  |
| **Controller**              | Владеет метаданными кластера — выборы лидера, изменения ISR, состояние топиков/конфигов/ACL      |
| **Partition leader**        | Единственная реплика, принимающая produce и (по умолчанию) обслуживающая fetch                   |
| **Follower**                | Тянет данные с лидера запросами `Fetch` точно как consumer                                       |
| **Group coordinator**       | Broker, владеющий партицией `__consumer_offsets` группы; проводит rebalance и хранит коммиты     |
| **Transaction coordinator** | Broker, владеющий партицией `__transaction_state` для `transactional.id`                         |

- **Маршрутизация на стороне клиента** — клиенты получают метаданные (топик → партиция → лидер) от любого bootstrap broker'а, а затем общаются напрямую с каждым лидером. `bootstrap.servers` — лишь точка входа.
- **Pull-модель** — consumer'ы и follower'ы тянут данные; broker никогда не пушит. Backpressure неявный.
- **Page cache, а не heap** — broker'ы пишут в page cache ОС и полагаются на последовательный I/O плюс zero-copy `sendfile()` при чтении. Heap 6 ГиБ на машине с 64 ГиБ — норма.
- **Advertised listeners** — `advertised.listeners` — это то, что метаданные возвращают клиентам. Неверное значение — причина №1 ситуации «bootstrap подключается, а потом всё уходит в таймаут».

```properties
# Базовые настройки listener'ов broker'а (для лаборатории показан KRaft-узел combined-роли; в проде роли разделять)
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@k1:9093,2@k2:9093,3@k3:9093
listeners=PLAINTEXT://:9092,CONTROLLER://:9093
advertised.listeners=PLAINTEXT://k1.example.internal:9092
controller.listener.names=CONTROLLER
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
log.dirs=/var/lib/kafka/data
```

> **Ключевая мысль:** throughput Kafka берётся из того, что broker почти ничего не делает с каждым сообщением: batch'и приходят сжатыми, записываются как есть и отдаются как есть. Всё, что заставляет broker вскрывать batch'и (down-conversion, пережатие на стороне broker'а, TLS на пути fetch), стоит реального CPU.

**Подводный камень:** `advertised.listeners` должен резолвиться и маршрутизироваться оттуда, где работает клиент, — изнутри Kubernetes, через VPC peering, через NAT. Клиенты спокойно сделают bootstrap через балансировщик, а потом упадут на адресах отдельных broker'ов, которые он вернёт.

---

## ZooKeeper и KRaft

KRaft заменяет внешний ансамбль ZooKeeper на Raft-кворум controller'ов Kafka, которые
хранят метаданные в топике `__cluster_metadata`. Режим ZooKeeper удалён в Kafka 4.0.

| Аспект                            | Режим ZooKeeper                                                             | Режим KRaft                                                          |
| --------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Хранилище метаданных              | Внешний ансамбль ZK (znodes)                                                | Однопартиционный Raft-лог `__cluster_metadata` на controller'ах      |
| Controller                        | Один broker, избранный через ephemeral node в ZK                            | Активный controller = Raft-лидер кворума                             |
| Распространение метаданных        | Controller пушит RPC `UpdateMetadata`/`LeaderAndIsr`                        | Broker'ы забирают дельты лога метаданных (pull, с отслеживанием offset) |
| Failover controller'а             | Новый controller перезагружает всё состояние из ZK — минуты при 100k+ партиций | Standby-controller'ы уже держат лог в памяти — секунды            |
| Потолок партиций (эмпирика)       | ~200k на кластер                                                            | Проект заявляет миллионы на кластер                                  |
| Что эксплуатировать               | Kafka + ZK (отдельные auth, TLS, обновления)                                | Только Kafka                                                         |
| Идентичность кластера             | `cluster.id` в ZK                                                           | `kafka-storage.sh format --cluster-id` на каждом узле                |
| Статус версий                     | Deprecated в 3.x, удалён в 4.0                                              | Production-ready с 3.3; единственный режим в 4.0+                    |

```bash
# Форматировать хранилище на новом KRaft-узле (один раз на узел, везде один и тот же cluster id)
KAFKA_CLUSTER_ID="$(kafka-storage.sh random-uuid)"
kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c /etc/kafka/server.properties

# Здоровье кворума: лидер, эпоха, high watermark, отставание follower'ов
kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status
kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --replication
```

| Схема развёртывания | Когда |
|---|---|
| **Combined** (`process.roles=broker,controller`) | Dev, малые кластеры — GC-пауза broker'а останавливает и controller |
| **Выделенные controller'ы** (3 или 5 узлов) | Production — изолирует метаданные от нагрузки data plane |

- **Размер кворума** — 3 controller'а переживают 1 отказ, 5 — 2. Чётное число не добавляет отказоустойчивости.
- **Миграция** — ZK → KRaft идёт через мостовой релиз с dual-write (3.x), затем финализируется. Прыгнуть из ZK-кластера сразу на 4.0 нельзя.

> **Ключевая мысль:** KRaft превращает метаданные в лог, который broker'ы проигрывают, — та же абстракция, что и для пользовательских данных. Failover становится «повысить уже догнавшего follower'а» вместо «перезагрузить всё из внешнего хранилища».

**Подводный камень:** потеря кворума (2 из 3 controller'ов) замораживает метаданные, а не данные — существующие лидеры продолжают обслуживать produce/fetch, но ни выборы лидера, ни изменение ISR, ни создание топика, ни изменение ACL невозможны. Broker, умерший во время потери кворума, оставляет свои партиции без лидера.

Подробный разбор: `deep-dives/kraft-consensus-and-metadata.deep-dive.md`

---

## Топики, партиции и репликация

Основы партиций и offset'ов — в `13-messaging-streaming/messaging-streaming.md` (Kafka
Fundamentals) и `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.
Этот раздел описывает контракт репликации.

```
Partition orders-0, RF=3, min.insync.replicas=2

Leader  (b1): [0 1 2 3 4 5 6 7 8]        LEO=9
Follower(b2): [0 1 2 3 4 5 6 7]          LEO=8   in ISR
Follower(b3): [0 1 2 3 4 5]              LEO=6   in ISR (within replica.lag.time.max.ms)
                          ▲
                  High watermark = 6  → consumers see offsets 0..5 only
```

- **LEO** (log end offset) — следующий offset, который будет записан на реплике.
- **High watermark (HW)** — минимальный LEO по ISR; точка коммита. Consumer'ы никогда не читают дальше неё.
- **ISR** (in-sync replicas) — реплики, догнавшие LEO лидера в пределах `replica.lag.time.max.ms` (по умолчанию 30 с). Только участники ISR допускаются к clean leader election.
- **Leader epoch** — монотонный счётчик смен лидера; follower'ы при возвращении обрезают лог до границы эпохи, что предотвращает расхождение логов.

| Конфиг | Уровень | По умолчанию | Значение в production | Эффект |
|---|---|---|---|---|
| `default.replication.factor` | broker | 1 | 3 | RF для автосоздаваемых топиков |
| `min.insync.replicas` | broker/topic | 1 | 2 (при RF=3) | Минимальный размер ISR для успеха записи с `acks=all` |
| `unclean.leader.election.enable` | broker/topic | false | false | Разрешить реплике вне ISR стать лидером (потеря данных) |
| `replica.lag.time.max.ms` | broker | 30000 | 30000 | Сколько follower может отставать до выхода из ISR |
| `auto.create.topics.enable` | broker | true | false | Опечатки в именах топиков создают настоящие топики |
| `broker.rack` | broker | — | id AZ | Rack-aware размещение реплик |

**Матрица durability (RF=3):**

| `acks` | `min.insync.replicas` | Сколько упавших broker'ов переживает запись | Потеря данных при падении лидера |
|---|---|---|---|
| `1` | любое | 2 | Да — нереплицированный хвост теряется |
| `all` | 1 | 2 | Да — ISR мог сжаться до одного лидера |
| `all` | 2 | 1 | Нет (если не было unclean election) |
| `all` | 3 | 0 | Нет — но рестарт любого одного broker'а блокирует запись |

**Компромиссы числа партиций:**

| Больше партиций | Меньше партиций |
|---|---|
| Выше максимальный параллелизм consumer'ов (1 consumer на партицию в группе) | Меньше метаданных, быстрее failover controller'а |
| Больше суммарный throughput по broker'ам | Меньше открытых файловых дескрипторов (3 файла на сегмент: `.log`, `.index`, `.timeindex`) |
| Мельче batch'и на партицию → хуже сжатие, больше запросов | Крупнее batch'и, лучше сжатие |
| Выше end-to-end латентность при `acks=all` (больше работы по репликации на broker) | Ниже накладные расходы репликации |
| Дольше недоступность при смерти broker'а с множеством лидеров | Горячие партиции при перекосе распределения ключей |

```text
partitions ≥ max(target_throughput / per_partition_producer_throughput,
                 target_throughput / per_partition_consumer_throughput)
Example: 200 MB/s target, consumer handles 8 MB/s per partition → ≥ 25 → pick 32
```

> **Ключевая мысль:** партиции можно добавлять, но нельзя удалять, а добавление меняет `hash(key) % numPartitions` — каждый producer с ключами начинает слать существующие ключи в другие партиции. Для топиков с ключами закладывайте запас при создании.

**Подводный камень:** `min.insync.replicas` действует только при `acks=all`. Топик с `min.insync.replicas=2` и producer'ами на `acks=1` не имеет никакой гарантии durability.

---

## Механика Producer

```
send() → serializer → partitioner → RecordAccumulator (per-partition batches, buffer.memory)
                                            │ batch full (batch.size) or linger.ms elapsed
                                            ▼
                                   Sender thread → ProduceRequest per broker
                                            │ up to max.in.flight.requests.per.connection
                                            ▼
                                   ack (per acks) → callback / Future
```

| Конфиг | По умолчанию (3.x) | Примечания |
|---|---|---|
| `acks` | `all` (с 3.0) | `0` — fire-and-forget, `1` — только лидер, `all` — весь ISR |
| `enable.idempotence` | `true` (с 3.0) | PID + sequence number на партицию; broker отбрасывает дубли |
| `retries` | `2147483647` | На практике ограничен `delivery.timeout.ms` |
| `delivery.timeout.ms` | 120000 | Верхняя граница от `send()` до успеха/ошибки, включая повторы |
| `request.timeout.ms` | 30000 | Ожидание ответа broker'а на один запрос |
| `max.in.flight.requests.per.connection` | 5 | Неподтверждённые запросы на соединение с broker'ом |
| `linger.ms` | 0 (5 в 4.0) | Ожидание заполнения batch |
| `batch.size` | 16384 | Лимит batch на партицию в байтах |
| `buffer.memory` | 33554432 | Общая память аккумулятора; при заполнении `send()` блокируется |
| `max.block.ms` | 60000 | Максимальная блокировка в `send()`/получении метаданных до `TimeoutException` |
| `compression.type` | `none` | `gzip`, `snappy`, `lz4`, `zstd` |
| `partitioner.class` | — (встроенный) | С ключом → хеш murmur2; ключ null → sticky partitioning (KIP-480, KIP-794) |

**Порядок и in-flight запросы:**

| `enable.idempotence` | `max.in.flight...` | Повторы | Порядок внутри партиции |
|---|---|---|---|
| false | 1 | вкл. | Сохраняется, низкий throughput |
| false | >1 | вкл. | **Может нарушиться** — batch 2 проходит, batch 1 повторяется после него |
| true | ≤5 | вкл. | Сохраняется — broker отклоняет batch'и out-of-sequence, producer восстанавливает порядок |
| true | >5 | — | Ошибка конфигурации (`ConfigException`) |

- **Требования идемпотентности** — `acks=all`, `retries > 0`, `max.in.flight.requests.per.connection ≤ 5`. Явный `enable.idempotence=true` с `acks=1` падает на старте; если идемпотентность оставлена по умолчанию, установка `acks=1` молча её отключает.
- **Область идемпотентности** — в пределах сессии producer'а и партиции. Перезапущенный producer получает новый PID; против дублей между рестартами нужны транзакции или дедупликация на стороне consumer'а.

**Кодеки сжатия:**

| Кодек | Степень | CPU producer'а | Скорость распаковки | Когда использовать |
|---|---|---|---|---|
| `none` | 1× | нет | — | Уже сжатые payload'ы (картинки, зашифрованные blob'ы) |
| `gzip` | Высокая | Высокий | Медленная | Упор в полосу, CPU простаивает — сейчас редко лучший выбор |
| `snappy` | Низкая-средняя | Низкий | Быстрая | Старый дефолт многих клиентов |
| `lz4` | Средняя | Очень низкий | Очень быстрая | Чувствительность к латентности, общий выбор |
| `zstd` | Высокая | Средний | Быстрая | Cross-region каналы, кластеры с упором в storage; нужны клиенты ≥ 2.1 |

```properties
# Producer с высоким throughput и durability
acks=all
enable.idempotence=true
linger.ms=20
batch.size=262144
compression.type=lz4
buffer.memory=67108864
delivery.timeout.ms=120000
```

- **`compression.type` на стороне broker'а** — значение по умолчанию `producer` сохраняет кодек producer'а. Любое другое заставляет broker распаковывать и пережимать каждый batch.
- **`delivery.timeout.ms` ≥ `linger.ms` + `request.timeout.ms`** — проверяется на старте.

> **Ключевая мысль:** `linger.ms` — это ручка throughput, замаскированная под ручку латентности: linger в 5–20 мс под нагрузкой обычно *снижает* p99, потому что меньшее число более полных запросов не даёт очереди запросов broker'а расти.

**Подводный камень:** `send()` без callback (или без проверки `Future`) проглатывает истечения `delivery.timeout.ms`. Приложение ничего не пишет в лог, а запись пропала — всегда обрабатывайте исключение в callback.

Подробный разбор: `deep-dives/kafka-performance-tuning.deep-dive.md` (Producer Batching Math)

---

## Механика Consumer

```java
consumer.subscribe(List.of("orders"));
while (running) {
    ConsumerRecords<String, Order> records = consumer.poll(Duration.ofMillis(500));
    for (ConsumerRecord<String, Order> r : records) {
        process(r);                       // все записи нужно обработать в пределах max.poll.interval.ms
    }
    consumer.commitSync();                // коммит после обработки → at-least-once
}
```

- **Однопоточность** — `KafkaConsumer` не thread-safe. Параллельте по партициям (больше инстансов) или отдавайте записи в пул worker'ов и управляйте коммитами вручную.
- **Две проверки живости** — фоновый heartbeat-поток доказывает, что жив процесс (`session.timeout.ms`); периодичность `poll()` доказывает, что жив цикл обработки (`max.poll.interval.ms`).

| Конфиг | По умолчанию | Примечания |
|---|---|---|
| `group.id` | — | Обязателен для subscribe/commit |
| `max.poll.records` | 500 | Записей, возвращаемых за один `poll()` |
| `max.poll.interval.ms` | 300000 | Максимальный промежуток между вызовами `poll()` до исключения участника |
| `session.timeout.ms` | 45000 (с 3.0) | Таймаут живости по heartbeat |
| `heartbeat.interval.ms` | 3000 | ≤ 1/3 от `session.timeout.ms` |
| `enable.auto.commit` | true | Коммитит при `poll()` каждые `auto.commit.interval.ms` |
| `auto.commit.interval.ms` | 5000 | — |
| `auto.offset.reset` | `latest` | Применяется, только когда закоммиченного offset нет (или он вне диапазона) |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 1 / 500 | Broker держит fetch, пока не наберутся байты или не выйдет время |
| `max.partition.fetch.bytes` | 1048576 | Лимит fetch на партицию |
| `isolation.level` | `read_uncommitted` | `read_committed` для транзакционного входа |
| `group.instance.id` | — | Включает static membership |

**Ловушка `max.poll.interval.ms`:**

```text
max.poll.records=500, per-record processing = 800 ms (slow downstream API)
500 × 0.8 s = 400 s > 300 s max.poll.interval.ms
→ consumer leaves group → rebalance → partition reassigned → batch reprocessed
→ commitSync() throws CommitFailedException → loop repeats forever
```

Чинить по порядку — уменьшить `max.poll.records`, ускорить/распараллелить обработку, и только потом поднимать `max.poll.interval.ms`.

**Стратегии коммита:**

| Стратегия | Семантика | Стоимость | Режим отказа |
|---|---|---|---|
| Auto-commit | At-least-once, если обработка синхронна внутри цикла | Нет | At-most-once, если записи отданы асинхронным worker'ам до того, как следующий `poll()` их закоммитит |
| `commitSync()` после batch | At-least-once | Блокирующий round-trip на batch | Дубли всего batch при падении |
| `commitAsync()` + `commitSync()` при shutdown/revoke | At-least-once | Неблокирующий | Callback'и async-коммитов не по порядку — никогда не повторять async-коммиты вслепую |
| Коммит на каждую запись | At-least-once, минимальный replay | Очень высокий поток запросов | Обвал throughput |
| Offset'ы хранятся вместе с результатом (транзакция БД) | Effectively-once | Сложность приложения | При assignment нужно делать seek из внешнего хранилища |
| Транзакционный (`sendOffsetsToTransaction`) | Exactly-once Kafka→Kafka | Накладные расходы транзакций | См. следующий раздел |

**Partition assignor'ы:**

| Assignor | Протокол | Поведение | Применение |
|---|---|---|---|
| `RangeAssignor` | Eager | Непрерывные диапазоны по топикам; партиции с одинаковыми номерами из разных топиков вместе | Co-partitioned join'ы; неравномерно при множестве топиков |
| `RoundRobinAssignor` | Eager | Round-robin по всем партициям | Равномерно, игнорирует прошлое назначение |
| `StickyAssignor` | Eager | Сбалансированно, минимум перемещений — но всё равно сначала отзывает всё | Legacy |
| `CooperativeStickyAssignor` | Cooperative (incremental) | Отзываются только перемещаемые партиции; остальные продолжают обрабатываться | Выбор по умолчанию для новых приложений |
| Server-side (`group.protocol=consumer`, KIP-848) | Управляется broker'ом | Coordinator вычисляет назначение; нет общегруппового барьера синхронизации | Клиенты и broker'ы Kafka 4.0+ |

- **Список по умолчанию** — `partition.assignment.strategy=[RangeAssignor, CooperativeStickyAssignor]` с 3.0, поэтому существующие группы могут перейти на cooperative, убрав `RangeAssignor` вторым rolling restart.
- **Static membership** — задайте `group.instance.id` каждому инстансу (например, имя пода StatefulSet). Рестарт в пределах `session.timeout.ms` возвращается с тем же назначением и не вызывает rebalance. Поднимите `session.timeout.ms`, чтобы покрыть время рестарта.
- **Share groups (KIP-932, production-ready с 4.2)** — альтернатива в стиле очереди: consumer'ов в одной share group может быть больше, чем партиций, записи блокируются (`share.record.lock.duration.ms`, 30 с) и подтверждаются по одной, число попыток доставки ограничено (`share.delivery.count.limit`, 5), порядка по ключу нет; в 4.4 добавлена dead-letter queue.

```properties
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
group.instance.id=orders-consumer-2
session.timeout.ms=60000
max.poll.records=100
```

> **Ключевая мысль:** eager rebalance — это stop-the-world барьер для всей группы; cooperative + static membership превращает большинство деплоев и рестартов подов в события без rebalance или с затрагиванием одной партиции.

**Подводный камень:** прямое переключение с eager assignor на `CooperativeStickyAssignor` за один rolling restart смешивает протоколы и может уронить группу. Делайте два ролла: сначала указать оба (cooperative первым), затем убрать eager.

Подробный разбор: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md` (CommitFailedException, Rebalance Storms)

---

## Семантика доставки и транзакции

Общие определения — в `13-messaging-streaming/messaging-streaming.md` (Delivery
Guarantees). Таблица ниже — точная конфигурация Kafka для каждой из них.

| Семантика | Producer | Consumer | Примечания |
|---|---|---|---|
| At-most-once | `acks=0` или `retries=0` | `enable.auto.commit=true` с асинхронной обработкой, или коммит *до* обработки | Потеря при любом сбое |
| At-least-once | `acks=all`, `enable.idempotence=true`, retries по умолчанию; у топика `min.insync.replicas=2` | `enable.auto.commit=false`, коммит *после* обработки | Дубли при crash/rebalance consumer'а |
| Идемпотентный produce | как выше | — | Нет дублей от повторов producer'а в пределах одной сессии |
| Exactly-once (Kafka→Kafka) | `transactional.id=<stable-unique>`; transactions API | `isolation.level=read_committed`; offset'ы коммитятся через `sendOffsetsToTransaction` | Read-process-write атомарен внутри Kafka |
| Effectively-once (Kafka→внешняя система) | at-least-once | Идемпотентный sink (upsert, уникальный ключ) или offset'ы в транзакции sink'а | Транзакции Kafka не распространяются на внешние системы |

```java
producer.initTransactions();                       // fencing старых producer'ов с тем же transactional.id
while (running) {
    ConsumerRecords<K, V> in = consumer.poll(Duration.ofMillis(200));
    producer.beginTransaction();
    try {
        for (ConsumerRecord<K, V> r : in) producer.send(transform(r));
        producer.sendOffsetsToTransaction(offsetsOf(in), consumer.groupMetadata());
        producer.commitTransaction();
    } catch (ProducerFencedException e) {
        producer.close(); break;                    // этим transactional.id владеет более новый инстанс
    } catch (KafkaException e) {
        producer.abortTransaction();                // consumer должен сделать seek к последнему коммиту
    }
}
```

| Элемент | Назначение |
|---|---|
| `transactional.id` | Стабильная идентичность между рестартами; включает fencing зомби через producer epoch |
| `transaction.timeout.ms` (по умолчанию 60000) | Coordinator прерывает транзакцию, открытую дольше этого |
| `__transaction_state` | Внутренний топик с состоянием transaction coordinator |
| Control records (маркеры commit/abort) | Пишутся в каждую партицию; занимают offset'ы — offset'ы идут не подряд |
| LSO (last stable offset) | `read_committed` consumer'ы читают только до первой открытой транзакции |

- **`read_uncommitted`** (по умолчанию) — читает прерванные и незавершённые транзакционные записи.
- **`read_committed`** — отфильтровывает прерванные записи, блокируется на LSO. Зависшая транзакция останавливает всех `read_committed` consumer'ов партиции до `transaction.timeout.ms`.
- **Сторона broker'а** — `transaction.state.log.replication.factor=3`, `transaction.state.log.min.isr=2`.

> **Ключевая мысль:** exactly-once в Kafka — гарантия замкнутого мира: входные offset'ы и выходные записи коммитятся атомарно *внутри Kafka*. Как только побочный эффект выходит за пределы Kafka (запись в БД, HTTP-вызов), вы снова в at-least-once плюс идемпотентность.

**Подводный камень:** лаг consumer'а, посчитанный как `LEO − committed offset`, завышает лаг на транзакционных топиках (control-маркеры, прерванные записи), а зависшая открытая транзакция выглядит как лаг, который не уходит, пока consumer кажется простаивающим, — сравните LSO с HW.

Подробный разбор: `deep-dives/kafka-streams-internals.deep-dive.md` (Exactly-Once v2)

---

## Retention, compaction и хранение

```
/var/lib/kafka/data/orders-0/
├── 00000000000000000000.log        ← closed segment (eligible for deletion/compaction)
├── 00000000000000000000.index      ← sparse offset → byte position
├── 00000000000000000000.timeindex  ← timestamp → offset
├── 00000000000005242880.log        ← active segment (never deleted or compacted)
├── leader-epoch-checkpoint
└── partition.metadata
```

| Конфиг (топик / дефолт broker'а) | По умолчанию | Значение |
|---|---|---|
| `cleanup.policy` / `log.cleanup.policy` | `delete` | `delete`, `compact` или `compact,delete` |
| `retention.ms` / `log.retention.hours` | 7 дней (168 ч) | Удалять закрытые сегменты старше этого; `-1` = вечно |
| `retention.bytes` / `log.retention.bytes` | -1 | Лимит размера на **партицию** |
| `segment.bytes` / `log.segment.bytes` | 1 ГиБ | Размер для ролла сегмента |
| `segment.ms` / `log.roll.hours` | 7 дней | Время для ролла сегмента |
| `min.cleanable.dirty.ratio` | 0.5 | Триггер compaction: dirty / всего байт |
| `delete.retention.ms` | 86400000 (1 д) | Сколько tombstone'ы живут после compaction |
| `min.compaction.lag.ms` | 0 | Минимальный возраст, после которого запись можно компактить |
| `max.compaction.lag.ms` | ∞ | Принудительный compaction записи после этого возраста |
| `log.cleaner.threads` | 1 | Cleaner-потоков на broker |

- **Гранулярность retention — сегмент** — сегмент удаляется, только когда его *самая новая* запись старше `retention.ms`. Топики с малым объёмом и сегментами 1 ГиБ могут хранить данные намного дольше retention; задавайте `segment.ms` соответственно.
- **Compaction** — оставляет последнее значение по каждому ключу; значение `null` (tombstone) удаляет ключ по истечении `delete.retention.ms`. Используется для changelog'ов, `__consumer_offsets`, config/offset-топиков Connect, CDC-снапшотов.
- **`compact,delete`** — компактится *и* ограничен по времени; подходит для оконного состояния.

**Tiered storage (KIP-405, GA в 3.9):**

```
 Producers ─► Leader local log (hot, local.retention.ms) ──copy closed segments──► Remote store
                                                                                   (S3/GCS/HDFS via
 Consumers ◄─ recent offsets from local disk                                        RemoteStorageManager
 Consumers ◄─ old offsets fetched from remote ◄───────────────────────────────────  plugin)
```

```properties
# Broker
remote.log.storage.system.enable=true
remote.log.storage.manager.class.name=<plugin RemoteStorageManager class>
remote.log.metadata.manager.class.name=org.apache.kafka.server.log.remote.metadata.storage.TopicBasedRemoteLogMetadataManager

# Topic
remote.storage.enable=true
local.retention.ms=86400000       # 1 день на диске broker'а
retention.ms=2592000000           # 30 дней всего (local + remote)
```

| Без tiered storage | С tiered storage |
|---|---|
| Диск = полный retention × RF | Диск = локальный retention × RF; в remote — одна копия |
| Замена broker'а заново реплицирует всю историю | Заново реплицируется только локальное окно |
| Долгий retention требует больше broker'ов | Retention отвязан от числа broker'ов |

- **Нужен плагин** — Apache Kafka поставляет фреймворк и менеджер метаданных, но не `RemoteStorageManager` для S3/GCS; используйте вендорский или open-source плагин.
- **Не поддерживается** — compacted-топики не могут использовать tiered storage.

> **Ключевая мысль:** retention — это решение по сайзингу дисков раньше, чем решение по политике данных: каждый лишний день умножается на ingress × RF. Tiered storage — единственный рычаг, разрывающий это умножение.

**Подводный камень:** `retention.bytes` задаётся на партицию, а не на топик. Значение 100 ГиБ на топике с 64 партициями и RF=3 допускает 18.75 ТиБ занятого диска.

Подробный разбор: `deep-dives/log-compaction-internals.deep-dive.md`

---

## Пример расчёта ёмкости

**Входные данные:**

| Параметр | Значение |
|---|---|
| Средний ingress (сжатый, в сети) | 50 MB/s |
| Пиковый ingress | 100 MB/s |
| Retention | 3 дня |
| Replication factor | 3 |
| Consumer-групп, читающих весь поток | 3 |
| Диск broker'а (полезный, после RAID/JBOD) | 12 TB |
| NIC broker'а | 10 Gbit/s ≈ 1,250 MB/s |
| Целевая максимальная утилизация диска | 70% |

**Диск:**

```text
Daily ingress        = 50 MB/s × 86,400 s            = 4,320,000 MB ≈ 4.32 TB/day
Retained (1 copy)    = 4.32 TB × 3 days              = 12.96 TB
Replicated           = 12.96 TB × RF 3               = 38.88 TB
With 70% ceiling     = 38.88 TB / 0.70               = 55.5 TB raw needed
Brokers for disk     = 55.5 TB / 12 TB               = 4.6 → 5
N+1 (survive 1 loss) = 6 brokers → 72 TB raw
Utilisation          = 38.88 / 72 = 54% normal, 38.88 / 60 = 65% with one broker down
```

**Сеть (на весь кластер, в пике):**

```text
Inbound  = producer 100 MB/s + replication (RF−1) × 100 = 300 MB/s
Outbound = replication 200 MB/s + consumers 3 × 100       = 500 MB/s
Per broker (6) = 50 MB/s in, ~83 MB/s out → ~7% of a 10 Gbit NIC
```

**Пропускная способность записи на диск:** 300 MB/s ÷ 6 = 50 MB/s последовательной записи на broker — тривиально для NVMe,
приемлемо для gp3 с provisioned ≥ 250 MB/s.

**Партиции:**

```text
Peak 100 MB/s, slowest consumer processes 5 MB/s per partition → ≥ 20 partitions
Keyed topic, growth headroom ×2 → 48 partitions (divisible by 6 brokers and 3/4/6/8/12/16/24 consumers)
```

**Результат:**

| Измерение | Требуется | Дают 6 broker'ов | Ограничивает? |
|---|---|---|---|
| Диск | 55.5 TB | 72 TB | **Да** |
| Сеть | 800 MB/s всего | 7,500 MB/s | Нет |
| Запись на диск | 300 MB/s всего | ≥ 1,500 MB/s | Нет |
| Page cache | Последние ~5 мин горячих данных: 100 MB/s × 300 s × 3 ≈ 90 GB на кластер | 6 × ~50 GB свободной RAM | С запасом |

> **Ключевая мысль:** в кластерах с большим retention ограничением становится диск, и tiered storage меняет ответ; в кластерах с большим fan-out (10+ consumer-групп) первым упирается сетевой egress.

**Подводный камень:** считайте по сжатым байтам, как они ложатся на диск, а не по размеру payload в приложении — и пересчитывайте после смены кодека. Replay лага (consumer читает 3 дня бэклога) добавляет промахи page cache и чтения с диска, которые расчёт установившегося режима не учитывает.

---

## Тюнинг производительности

**Симптом → ручка:**

| Симптом | Вероятная причина | Ручка / действие |
|---|---|---|
| Низкий throughput producer'а, много мелких запросов | Batch'и не заполняются | Поднять `linger.ms` (5–50), `batch.size` (64–512 КиБ) |
| `TimeoutException` у producer'а, `buffer-available-bytes` → 0 | Аккумулятор полон; broker медленный или партиции offline | Сначала чинить broker; затем `buffer.memory`, `max.block.ms` |
| Высокий p99 produce при `acks=all` | Медленный follower / cross-AZ репликация | `num.replica.fetchers`, проверить ISR, `replica.fetch.max.bytes` |
| `RequestHandlerAvgIdlePercent` < 0.3 | I/O-потоки насыщены | `num.io.threads` (≈ диски × 2–8), проверить латентность диска |
| `NetworkProcessorAvgIdlePercent` < 0.3 | Сетевые потоки насыщены (TLS, много соединений) | `num.network.threads` |
| Высокий CPU broker'а при обычном `BytesIn` | Пережатие на broker'е или down-conversion | `compression.type=producer` на broker'е, обновить старых клиентов |
| Высокая fetch-латентность consumer'а, низкий CPU | Fetch слишком мелкий | `fetch.min.bytes`, `fetch.max.wait.ms`, `max.partition.fetch.bytes` |
| Промахи page cache при чтении consumer'ами | Отстающие consumer'ы читают холодные данные | Больше RAM, tiered storage, изолировать replay-consumer'ов |
| GC-паузы на broker'е | Слишком большой heap | Heap 6–8 ГиБ, G1GC; RAM оставить page cache |
| Дисбаланс лидеров после рестартов | Preferred-лидеры не восстановлены | `auto.leader.rebalance.enable=true` или запустить preferred election |
| Счёт за cross-AZ трафик | Consumer'ы читают лидеров из чужой AZ | `replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` + `client.rack` у consumer'а |

**Базовые настройки broker'а:**

```properties
num.network.threads=6
num.io.threads=16
num.replica.fetchers=4
socket.send.buffer.bytes=1048576
socket.receive.buffer.bytes=1048576
replica.fetch.max.bytes=10485760
message.max.bytes=1048588
log.flush.interval.messages=9223372036854775807   # оставить flush на откуп ОС (по умолчанию)
```

**Базовые настройки ОС:**

```bash
sysctl -w vm.swappiness=1
sysctl -w vm.dirty_background_ratio=5
sysctl -w vm.dirty_ratio=60
sysctl -w vm.max_map_count=262144      # ≥ 2 × общее число сегментов (каждый .index/.timeindex отображается через mmap)
ulimit -n 100000                        # файловые дескрипторы: 3 на сегмент + сокеты
# XFS или ext4, смонтированные с noatime; для JBOD — отдельная запись log.dirs на каждый диск
```

> **Ключевая мысль:** тюньте от пути запроса на broker'е наружу — метрики idle-percent и очереди запросов говорят, кто узкое место, broker или клиент, ещё до того, как тронута хоть одна клиентская настройка.

**Подводный камень:** если поднять `message.max.bytes` на broker'е, не поднимая `replica.fetch.max.bytes`, `max.partition.fetch.bytes` у consumer'а и `max.request.size` у producer'а, получатся записи, которые принимаются, но не могут эффективно реплицироваться или читаться.

Подробный разбор: `deep-dives/kafka-performance-tuning.deep-dive.md`

---

## Мониторинг и алертинг

**JMX broker'а (MBean → значение → алерт):**

| MBean | Значение | Форма алерта |
|---|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Партиции с ISR < RF, где этот broker — лидер | `> 0` 5 мин → warn; во время rolling restart терпимо |
| `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | Партиции ниже `min.insync.replicas` — записи с `acks=all` падают | `> 0` 1 мин → page |
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | Партиции без лидера — недоступны | `> 0` → page немедленно |
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | 1 на активном controller'е, 0 на остальных | Сумма по кластеру `!= 1` 1 мин → page |
| `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec` / `IsrExpandsPerSec` | Колебания состава ISR | Устойчивый shrink rate > 0 вне деплоев → warn (ISR flapping) |
| `kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent` | Доля времени простоя I/O-потоков (0–1) | `< 0.3` 10 мин → warn; `< 0.1` → page |
| `kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent` | Доля простоя сетевых потоков | `< 0.3` → warn |
| `kafka.network:type=RequestChannel,name=RequestQueueSize` | Запросы, ждущие I/O-поток | Устойчивый рост → warn |
| `kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce` | Разбивка латентности produce (также `RequestQueueTimeMs`, `LocalTimeMs`, `RemoteTimeMs`) | p99 выше SLO → warn |
| `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | Unclean election'ы (потеря данных) | `> 0` → page + инцидент |
| `kafka.server:type=BrokerTopicMetrics,name=BytesInPerSec` / `BytesOutPerSec` | Throughput | Дашборды ёмкости; алерт по % от NIC |
| `kafka.log:type=LogFlushStats,name=LogFlushRateAndTimeMs` | Латентность flush (здоровье диска) | Всплеск p99 → разбираться с диском |
| Свободное место на `log.dirs` (node exporter) | Остаток места | `< 25%` warn, `< 15%` page |

**Клиентские метрики:**

| Метрика | Сторона | Значение | Форма алерта |
|---|---|---|---|
| `kafka.consumer:type=consumer-fetch-manager-metrics,client-id=*` → `records-lag-max` | Consumer | Максимальный лаг по назначенным партициям | По группе: лаг растёт 15 мин *и* выше порога |
| Лаг группы через `kafka-consumer-groups.sh` / Burrow / exporter | Внешняя | Закоммиченный offset против LEO по партициям | Предпочитать **временной лаг** (секунды отставания) числу offset'ов |
| `kafka.consumer:type=consumer-coordinator-metrics` → `rebalance-rate-per-hour` | Consumer | Частота rebalance | > N/час вне деплоев → warn |
| `kafka.producer:type=producer-metrics` → `record-error-rate` | Producer | Неудачные отправки | `> 0` устойчиво → page команде-владельцу |
| `kafka.producer:type=producer-metrics` → `buffer-available-bytes` | Producer | Запас аккумулятора | Около 0 → warn |
| `request-latency-avg` / `request-latency-max` | Producer | Время ответа broker'а с точки зрения клиента | p99 выше SLO |

```bash
# Offset-лаг по партициям для одной группы
kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group orders-svc
# GROUP  TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG    CONSUMER-ID  HOST  CLIENT-ID

# Все under-replicated / unavailable партиции по кластеру
kafka-topics.sh --bootstrap-server k1:9092 --describe --under-replicated-partitions
kafka-topics.sh --bootstrap-server k1:9092 --describe --unavailable-partitions
kafka-topics.sh --bootstrap-server k1:9092 --describe --under-min-isr-partitions
```

> **Ключевая мысль:** алертите по влиянию на пользователя — `OfflinePartitionsCount`, `UnderMinIsrPartitionCount`, доля ошибок producer'а, временной лаг consumer'а. URP и idle-percent — опережающие индикаторы для дашбордов и предупреждений, а не для page.

**Подводный камень:** порог по offset-лагу значит разное для разных топиков — 10 000 записей это 0.1 с на firehose и сутки на audit-топике. Алертите по тренду лага или временному лагу, а также по consumer'ам, которые *перестали коммитить* (лаг ровный, но ненулевой, участников нет).

Подробный разбор: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md`

---

## Безопасность

Четыре слоя — шифрование в транзите (TLS), аутентификация (mTLS или SASL), авторизация (ACL),
квоты. У каждого listener'а свой `security.protocol`.

| `security.protocol` | Шифрование | Аутентификация |
|---|---|---|
| `PLAINTEXT` | Нет | Нет |
| `SSL` | TLS | Опциональный mTLS (`ssl.client.auth=required`) |
| `SASL_PLAINTEXT` | Нет | SASL — при PLAIN credentials идут открытым текстом |
| `SASL_SSL` | TLS | SASL |

**Механизмы SASL:**

| Механизм | Хранилище credentials | Сильные стороны | Слабые стороны |
|---|---|---|---|
| `PLAIN` | JAAS-файл или кастомный callback | Простота | Пароль передаётся как есть — TLS обязателен; статический файл требует rolling restart для изменения |
| `SCRAM-SHA-256` / `SCRAM-SHA-512` | Метаданные кластера (KRaft) / ZK | Salted challenge-response; пользователи добавляются на лету через `kafka-configs.sh` | Нет интеграции с центральным IdP |
| `GSSAPI` (Kerberos) | KDC / Active Directory | Enterprise SSO, на тикетах | Зависимость от KDC, рассинхрон часов, операционная тяжесть |
| `OAUTHBEARER` | Внешний IdP (OIDC) | Короткоживущие токены, центральная идентичность | Нужны настройка token endpoint/callback'и; сбой IdP блокирует новые логины |

```properties
# Listener broker'а: SASL_SSL со SCRAM
listeners=SASL_SSL://:9094,CONTROLLER://:9093
listener.security.protocol.map=SASL_SSL:SASL_SSL,CONTROLLER:SSL
sasl.enabled.mechanisms=SCRAM-SHA-512
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
inter.broker.listener.name=SASL_SSL
ssl.keystore.location=/etc/kafka/tls/broker.p12
ssl.keystore.type=PKCS12
ssl.truststore.location=/etc/kafka/tls/truststore.p12
ssl.endpoint.identification.algorithm=https
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
allow.everyone.if.no.acl.found=false
super.users=User:admin
```

```bash
# Создать пользователя SCRAM
kafka-configs.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --alter --add-config 'SCRAM-SHA-512=[iterations=8192,password=<from-secret-store>]' \
  --entity-type users --entity-name orders-svc

# ACL для producer (Write + Describe + Create на топик; кластерный IdempotentWrite не нужен с 2.8, KIP-679)
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:orders-svc --producer --topic orders

# ACL для consumer (Read на топик + Read на группу)
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:billing-svc --consumer --topic orders --group billing-svc

# ACL по префиксу для namespace команды
kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
  --add --allow-principal User:team-pay --operation All \
  --topic pay. --resource-pattern-type prefixed

kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties --list --topic orders
```

| Понятие ACL | Значения |
|---|---|
| Типы ресурсов | `Topic`, `Group`, `Cluster`, `TransactionalId`, `DelegationToken`, `User` |
| Типы шаблонов | `literal`, `prefixed` (`match` для запросов) |
| Операции | `Read`, `Write`, `Create`, `Delete`, `Alter`, `Describe`, `ClusterAction`, `DescribeConfigs`, `AlterConfigs`, `IdempotentWrite`, `All` |
| Вычисление | Любой совпавший `Deny` побеждает `Allow` |

- **Authorizer** — `StandardAuthorizer` в KRaft; `kafka.security.authorizer.AclAuthorizer` в режиме ZK.
- **mTLS principal** — по умолчанию полный DN сертификата; маппится через `ssl.principal.mapping.rules` (например, извлечь CN).
- **Квоты** — `producer_byte_rate`, `consumer_byte_rate`, `request_percentage` на user/client-id через `kafka-configs.sh --entity-type users|clients`.

> **Ключевая мысль:** аутентификация без `allow.everyone.if.no.acl.found=false` — это логирование identity, а не контроль доступа: любой аутентифицированный principal по-прежнему может читать любой топик без ACL.

**Подводный камень:** транзакционным producer'ам нужны `Write` + `Describe` на `TransactionalId`, а приложениям Kafka Streams — `Create` на внутренние топики с префиксом их `application.id`; отсутствие этих прав проявляется как `TransactionalIdAuthorizationException` или сбои на старте, а не как понятные ошибки ACL.

Подробный разбор: `deep-dives/kafka-security-hardening.deep-dive.md`

---

## Kafka Connect

Фреймворк для перемещения данных между Kafka и внешними системами через подключаемые коннекторы —
без собственного кода producer/consumer.

```
            ┌──────────────── Connect cluster (group.id=connect-prod) ──────────────┐
 Source DB ─┤ Worker 1: [jdbc-source task0] [s3-sink task1]                         │
            │ Worker 2: [jdbc-source task1] [s3-sink task0]   REST :8083            │
            │ Worker 3: [s3-sink task2]                                             │
            └───────┬───────────────────────────────┬───────────────────────────────┘
                    │ configs / offsets / status    │ data
                    ▼                               ▼
        connect-configs  connect-offsets  connect-status        Kafka topics ──► S3
        (compacted, RF=3)
```

| Режим | Состояние | Масштабирование | Применение |
|---|---|---|---|
| Standalone | Локальный файл offset'ов | Один процесс | Dev, edge-агенты |
| Distributed | Три compacted-топика Kafka | Worker'ы образуют группу; task'и перераспределяются между worker'ами | Production |

```properties
# connect-distributed.properties
bootstrap.servers=k1:9092,k2:9092,k3:9092
group.id=connect-prod
config.storage.topic=connect-configs
offset.storage.topic=connect-offsets
status.storage.topic=connect-status
config.storage.replication.factor=3
offset.storage.replication.factor=3
status.storage.replication.factor=3
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=io.confluent.connect.avro.AvroConverter
value.converter.schema.registry.url=http://schema-registry:8081
plugin.path=/opt/connect/plugins
```

**Конвертеры:**

| Конвертер | Формат на проводе | Схема | Примечания |
|---|---|---|---|
| `org.apache.kafka.connect.json.JsonConverter` | JSON | Встроенный envelope при `schemas.enable=true` | Envelope раздувает каждое сообщение; `false` теряет типы |
| `org.apache.kafka.connect.storage.StringConverter` | Строка UTF-8 | Нет | Ключи |
| `org.apache.kafka.connect.converters.ByteArrayConverter` | Сырые байты | Нет | Pass-through |
| Конвертеры Avro / Protobuf / JSON Schema | Бинарный + id схемы | Schema registry | Production-дефолт для типизированных данных |

**Sink-коннектор с DLQ:**

```json
{
  "name": "orders-s3-sink",
  "config": {
    "connector.class": "<sink connector class>",
    "tasks.max": "6",
    "topics": "orders",
    "errors.tolerance": "all",
    "errors.deadletterqueue.topic.name": "dlq.orders-s3-sink",
    "errors.deadletterqueue.topic.replication.factor": "3",
    "errors.deadletterqueue.context.headers.enable": "true",
    "errors.log.enable": "true",
    "errors.retry.timeout": "300000",
    "transforms": "route",
    "transforms.route.type": "org.apache.kafka.connect.transforms.RegexRouter",
    "transforms.route.regex": "(.*)",
    "transforms.route.replacement": "archive-$1"
  }
}
```

```bash
curl -s -X PUT -H 'Content-Type: application/json' \
  --data @orders-s3-sink.config.json http://connect:8083/connectors/orders-s3-sink/config
curl -s http://connect:8083/connectors/orders-s3-sink/status
curl -s -X POST 'http://connect:8083/connectors/orders-s3-sink/restart?includeTasks=true&onlyFailed=true'
curl -s -X PUT http://connect:8083/connectors/orders-s3-sink/pause
```

- **Область DLQ** — `errors.deadletterqueue.*` действует на **sink**-коннекторы и покрывает сбои конвертеров/трансформаций; ошибки внутри `put()` коннектора зависят от самого коннектора.
- **`tasks.max`** — верхняя граница; sink не может использовать больше task'ов, чем входных партиций.
- **Статус коннектора и статус task** — коннектор `RUNNING` с task `FAILED` — частый случай; всегда проверяйте task'и.

> **Ключевая мысль:** Connect — это consumer-группа worker'ов: все проблемы с rebalance, лагом и `max.poll.interval.ms` применимы. Мониторьте лаг sink по consumer-группе `connect-<connector-name>`, как у любого другого consumer'а.

**Подводный камень:** `errors.tolerance=all` без мониторинга DLQ-топика превращает сбои в молчаливую потерю данных, а без `errors.deadletterqueue.topic.name` плохие записи просто отбрасываются.

---

## Kafka Streams и ksqlDB

| | Kafka Streams | ksqlDB |
|---|---|---|
| Форма | Java-библиотека, встроенная в ваше приложение | Серверный кластер, выполняющий SQL-подобные запросы (построен на Streams) |
| Развёртывание | Поды/инстансы вашего приложения | Отдельные серверы ksqlDB |
| Единица масштабирования | Stream task = входная партиция; инстансы приложения разделяют `application.id` | То же, управляется сервером |
| Состояние | Локальный RocksDB + compacted changelog-топики | То же |
| Язык | Java/Scala DSL или Processor API | Диалект SQL |
| Лицензия | Apache 2.0 | Confluent Community Licence |
| Когда использовать | Логика принадлежит сервису; полный контроль | Аналитикам/ops нужны потоковые запросы без кодовой базы |

```
input topic (12 partitions) ──► 12 stream tasks ──► state store (RocksDB) ──► output topic
                                       │                    │
                                       │                    └─► <app-id>-<store>-changelog (compacted)
                                       └─► repartition topic (<app-id>-...-repartition) on key change
```

| Понятие | Значение |
|---|---|
| **KStream** | Поток записей — каждая запись это событие |
| **KTable** | Changelog-представление — последнее значение по ключу, партиционировано |
| **GlobalKTable** | Полная копия таблицы на каждом инстансе — join'ы без co-partitioning |
| **Co-partitioning** | Входы join'а должны иметь одинаковое число партиций и партиционирование ключей |
| **Standby replicas** | `num.standby.replicas` — тёплые копии состояния для быстрого failover |
| **EOS** | `processing.guarantee=exactly_once_v2` |

```properties
application.id=orders-enricher
bootstrap.servers=k1:9092
processing.guarantee=exactly_once_v2
num.standby.replicas=1
replication.factor=3
state.dir=/var/lib/kstreams
```

```sql
-- ksqlDB: оконный подсчёт по стриму
CREATE STREAM orders (order_id VARCHAR KEY, amount DOUBLE, country VARCHAR)
  WITH (KAFKA_TOPIC='orders', VALUE_FORMAT='AVRO');

CREATE TABLE orders_per_country AS
  SELECT country, COUNT(*) AS cnt
  FROM orders WINDOW TUMBLING (SIZE 1 MINUTE)
  GROUP BY country
  EMIT CHANGES;
```

> **Ключевая мысль:** приложение Streams — это stateful-инфраструктура, замаскированная под stateless-сервис: рестарт пода без персистентного `state.dir` или standby запускает полное восстановление из changelog, которое может длиться дольше аварии, которую вы чинили.

**Подводный камень:** изменение числа входных партиций или топологии работающего Streams-приложения (переименованные операторы, новый шаг repartition) ломает соответствие state store и внутренних топиков; планируйте это как миграцию с `kafka-streams-application-reset.sh`, а не как деплой.

Подробный разбор: `deep-dives/kafka-streams-internals.deep-dive.md`

---

## Управление схемами

Broker'ы Kafka относятся к payload'ам как к непрозрачным байтам. Контракты схем обеспечиваются
сериализаторами клиентов и внешним schema registry.

```
Producer ─ serialize(record) ─► registry: register/lookup subject "orders-value" → id 42
         ─ send [magic 0x0][id 42][avro bytes] ─► Kafka
Consumer ◄─ read id 42 ─► registry: fetch schema 42 (cached) ─► deserialize
```

| Режим совместимости | Допустимое изменение | Порядок обновления |
|---|---|---|
| `BACKWARD` (частый дефолт) | Новая схема читает старые данные — удалять поля, добавлять необязательные | Сначала consumer'ы |
| `FORWARD` | Старая схема читает новые данные — добавлять поля, удалять необязательные | Сначала producer'ы |
| `FULL` | И то, и другое | Любой |
| `*_TRANSITIVE` | Проверка против всех предыдущих версий, а не только последней | Как выше |
| `NONE` | Что угодно | Поломки на вашей совести |

| Формат | Эволюция схемы | Размер | Инструменты |
|---|---|---|---|
| Avro | Сильная; совместимость определяется default-значениями | Компактный | Зрелая поддержка в registry |
| Protobuf | Номера полей; никогда не переиспользовать | Компактный | Сильная кроссъязыковая кодогенерация |
| JSON Schema | Самая слабая семантика | Большой | Простая отладка |

- **Именование subject** — по умолчанию `TopicNameStrategy` (`<topic>-value`); `RecordNameStrategy` позволяет несколько типов событий в топике.
- **CI-гейт** — запускайте проверки совместимости против registry в пайплайне до деплоя; в production-producer'ах ставьте `auto.register.schemas=false`.

> **Ключевая мысль:** schema registry — жёсткая runtime-зависимость каждого типизированного producer'а и каждого consumer'а, увидевшего новый id схемы: запускайте его в HA и бэкапьте его топик `_schemas`.

**Подводный камень:** удаление subject (soft delete) не убирает id, уже вшитые в сохранённые сообщения; hard delete может сделать старые записи недесериализуемыми для replay и новых consumer-групп.

Подробный разбор: `13-messaging-streaming/deep-dives/schema-evolution-and-registry.deep-dive.md`

---

## Операционный runbook

Все команды выполняются с клиентским конфигом с credentials; для краткости в примерах опущен
`--command-config admin.properties`.

**Топики и конфиги:**

```bash
kafka-topics.sh --bootstrap-server k1:9092 --create --topic orders \
  --partitions 48 --replication-factor 3 \
  --config min.insync.replicas=2 --config retention.ms=259200000

kafka-topics.sh --bootstrap-server k1:9092 --describe --topic orders
kafka-topics.sh --bootstrap-server k1:9092 --alter --topic orders --partitions 64   # необратимо; перемапливает ключи

kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name orders \
  --alter --add-config retention.ms=604800000
kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name orders --describe
kafka-configs.sh --bootstrap-server k1:9092 --entity-type brokers --entity-default \
  --alter --add-config log.cleaner.threads=2                                         # динамический конфиг broker'а
```

**Reassignment партиций:**

```json
// topics-to-move.json
{ "version": 1, "topics": [ { "topic": "orders" } ] }
```

```bash
# 1. Сгенерировать предложение (ничего не перемещает)
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --topics-to-move-json-file topics-to-move.json --broker-list "1,2,3,4,5" --generate
# Сохранить "Current partition replica assignment" как rollback.json
# Сохранить "Proposed partition reassignment configuration" как reassign.json
```

```json
// reassign.json (отредактированная/явная форма)
{
  "version": 1,
  "partitions": [
    { "topic": "orders", "partition": 0, "replicas": [1, 2, 3], "log_dirs": ["any", "any", "any"] },
    { "topic": "orders", "partition": 1, "replicas": [2, 3, 4], "log_dirs": ["any", "any", "any"] }
  ]
}
```

```bash
# 2. Выполнить с throttle репликации (байт/с на broker)
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --execute --throttle 50000000

# 3. Опрашивать; --verify также снимает throttle после завершения
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --verify

# Прервать идущий reassignment
kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
  --reassignment-json-file reassign.json --cancel
```

**Выборы лидера:**

```bash
# Вернуть лидерство preferred (первым) репликам после рестартов
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type PREFERRED --all-topic-partitions

# Крайняя мера для offline-партиции без живых участников ISR — с потерей данных
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type UNCLEAN \
  --topic orders --partition 7
```

**Сброс offset'ов consumer'а** (в группе не должно быть активных участников):

```bash
kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --describe --members

# Всегда сначала dry-run (это поведение по умолчанию, если не заданы ни --dry-run, ни --execute)
kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --topic orders \
  --reset-offsets --to-datetime 2026-11-30T00:00:00.000Z --dry-run

kafka-consumer-groups.sh --bootstrap-server k1:9092 --group billing-svc --topic orders \
  --reset-offsets --to-datetime 2026-11-30T00:00:00.000Z --execute

# Другие цели
#   --to-earliest | --to-latest | --to-offset 12345 | --shift-by -1000 | --by-duration PT2H
#   --topic orders:0,3 (конкретные партиции) | --all-topics
#   --export > offsets.csv  затем  --from-file offsets.csv --execute   (сохранить + восстановить)
```

**Вывод broker'а из эксплуатации (KRaft):**

```text
1. Generate reassignment excluding the broker:  --broker-list "1,2,3,4,5" (broker 6 removed)
2. Execute with --throttle; --verify until complete
3. Confirm empty:  kafka-log-dirs.sh --bootstrap-server k1:9092 --describe --broker-list 6
4. Stop the broker process (controlled shutdown)
5. kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6
6. Remove from monitoring, DNS, advertised endpoints
```

**Rolling restart (по одному broker'у):**

```bash
for b in k1 k2 k3 k4 k5 k6; do
  ssh "$b" 'sudo systemctl restart kafka'            # SIGTERM → controlled shutdown сначала переносит лидеров
  # Ждать, пока перезапущенный broker вернётся во все ISR
  # важен exit status: недоступный bootstrap тоже ничего не выводит в stdout
  until out=$(kafka-topics.sh --bootstrap-server k1:9092,k2:9092,k3:9092 --describe --under-replicated-partitions) && [ -z "$out" ]; do
    sleep 10
  done
done
kafka-leader-election.sh --bootstrap-server k1:9092 --election-type PREFERRED --all-topic-partitions
```

| Предполётная проверка | Команда / условие |
|---|---|
| Нет URP перед началом | `--describe --under-replicated-partitions` пуст |
| Нет offline-партиций | `--describe --unavailable-partitions` пуст |
| Кворум controller'ов здоров | `kafka-metadata-quorum.sh describe --status` показывает всех voter'ов, лаг мал |
| `controlled.shutdown.enable=true` | По умолчанию; лидеры переезжают до завершения процесса |
| Активный controller — последним (выделенные controller'ы) | Сначала рестарт follower'ов, лидер последним |

> **Ключевая мысль:** у любой разрушающей операции одна форма — убедиться, что URP пуст, изменить одну вещь, дождаться пустого URP, затем ребалансировать лидеров. Пропуск ожидания — это то, как рутинный ролл превращается в аварию `UnderMinIsr`.

**Подводный камень:** забытый `--verify` после reassignment с throttle оставляет `leader.replication.throttled.rate` / `follower.replication.throttled.rate` навсегда — последующее восстановление broker'а реплицируется с ограниченной скоростью.

Подробный разбор: `deep-dives/partition-reassignment-and-rebalancing-ops.deep-dive.md`

---

## Multi-DC и Disaster Recovery

| Паттерн | Механизм | RPO | RTO | Компромисс |
|---|---|---|---|---|
| Растянутый кластер (3 AZ, один регион) | `broker.rack` на AZ, RF=3, `min.insync.replicas=2` | 0 | Секунды (авто-выборы лидера) | Cross-AZ латентность при `acks=all`; нежизнеспособен между далёкими регионами |
| Active-passive (MM2) | Async-репликация primary → DR | Лаг репликации (секунды–минуты) | Минуты — переключить клиентов, транслировать offset'ы | Данные в пути теряются; DR в основном простаивает |
| Active-active (MM2 в обе стороны) | Каждый регион пишет локально и зеркалит в другой | Лаг репликации | Почти ноль для producer'ов | Consumer'ы должны работать с remote-топиками с префиксом и семантикой дублей/слияния |
| Растянутый между регионами (2.5 DC) | Синхронные реплики в двух DC + tiebreaker-controller | 0 | Секунды | Нужны низколатентные каналы между DC |

**MirrorMaker 2 (на базе Connect):**

| Коннектор | Задача |
|---|---|
| `MirrorSourceConnector` | Реплицирует данные и конфиги топиков; пишет offset syncs |
| `MirrorCheckpointConnector` | Транслирует offset'ы consumer-групп в `<source>.checkpoints.internal` на целевом кластере |
| `MirrorHeartbeatConnector` | Шлёт heartbeat'ы для end-to-end проверки живости и обнаружения топологии |

```properties
# mm2.properties — запускать через connect-mirror-maker.sh mm2.properties
clusters=primary,dr
primary.bootstrap.servers=p1:9092,p2:9092,p3:9092
dr.bootstrap.servers=d1:9092,d2:9092,d3:9092

primary->dr.enabled=true
primary->dr.topics=orders|payments|.*-events
primary->dr.groups=.*
dr->primary.enabled=false

replication.factor=3
sync.topic.configs.enabled=true
sync.group.offsets.enabled=true
sync.group.offsets.interval.seconds=30
emit.checkpoints.interval.seconds=30
offset-syncs.topic.location=target
# DefaultReplicationPolicy по умолчанию переименовывает в "primary.orders"; IdentityReplicationPolicy сохраняет имена
replication.policy.class=org.apache.kafka.connect.mirror.DefaultReplicationPolicy
```

```
primary: orders  ──MirrorSource──►  dr: primary.orders
primary: group billing-svc @ offset 10,500
          └──MirrorCheckpoint──►  dr: primary.checkpoints.internal  (billing-svc → primary.orders @ 10,480)
                                   sync.group.offsets.enabled → written into dr __consumer_offsets
```

- **Трансляция offset'ов** — offset'ы источника и цели различаются (retention, compaction, транзакции). Checkpoint'ы приблизительны и отстают на интервал checkpoint; consumer'ы возобновляются чуть *позади* → дубли, а не потеря.
- **Предотвращение петель** — `DefaultReplicationPolicy` добавляет префикс с alias источника и никогда не зеркалит повторно топик, чей префикс — это цель. `IdentityReplicationPolicy` это отключает — не используйте её для active-active.
- **Безопасность синхронизации групп** — MM2 пишет транслированные offset'ы только для групп без активных участников на целевом кластере.

**Чек-лист DR failover:**

| Шаг | Действие |
|---|---|
| 1 | Зафиксировать лаг репликации MM2 на момент аварии — это реально полученный RPO |
| 2 | Остановить producer'ов на primary (или убедиться, что primary лежит) |
| 3 | Убедиться, что транслированные offset'ы групп есть на DR (`kafka-consumer-groups.sh --describe` на DR) |
| 4 | Переключить consumer'ов на DR — имена `primary.<topic>`, если не identity policy |
| 5 | Переключить producer'ов на топики DR |
| 6 | Спланировать failback: развернуть направление MM2, ресинхронизировать, затем переключить обратно в окно |

> **Ключевая мысль:** RPO для DR на MM2 равен лагу репликации плюс интервал checkpoint — измеряйте оба непрерывно и алертите по ним, иначе эту цифру вы узнаете при первом настоящем failover.

**Подводный камень:** consumer'ы на стороне DR с захардкоженными именами топиков ломаются на топиках с префиксом `primary.`; подписывайтесь по шаблону (`(primary\.)?orders`) или продумайте политику именования до go-live.

Подробный разбор: `deep-dives/mirrormaker-multi-datacenter.deep-dive.md`

---

## Типичные production-сбои

Общие сбои messaging-систем (немониторимый лаг, неидемпотентные consumer'ы, горячие ключи,
неограниченные повторы) перечислены в `13-messaging-streaming/messaging-streaming.md`. Специфичные для Kafka:

| Паттерн | Триггер | Симптом | Предотвращение / исправление |
|---|---|---|---|
| **Цикл исключения по `max.poll.interval.ms`** | Медленная обработка × большой `max.poll.records` | `CommitFailedException`, одни и те же записи обрабатываются повторно, лаг «пилой» | Снизить `max.poll.records`; асинхронная обработка с паузой партиций |
| **Rebalance storm при деплое** | Eager assignor, нет static membership, rolling restart | Пауза всей группы на каждом рестарте пода | `CooperativeStickyAssignor` + `group.instance.id`; протокол KIP-848 на 4.0 |
| **Авария `acks=all` из-за одного broker'а** | `min.insync.replicas` = RF | `NotEnoughReplicasException` при любом рестарте | `min.insync.replicas = RF − 1` |
| **Молчаливая потеря при `acks=1`** | Лидер упал до того, как follower'ы забрали данные | Дыры в данных ниже по потоку, ошибок нет | `acks=all` + `min.insync.replicas=2` |
| **Потеря данных при unclean election** | `unclean.leader.election.enable=true` или ручная UNCLEAN election | Offset'ы идут назад, consumer'ы видят `OFFSET_OUT_OF_RANGE` | Держать false; алерт на `UncleanLeaderElectionsPerSec` |
| **Переполнен диск на одном broker'е** | Перекос партиций, изменение retention, застрявший compaction | Broker помечает log dir offline, партиции становятся under-replicated | Алерт на 75%; rebalance; проверить `kafka-log-dirs.sh`; жив ли cleaner-поток |
| **Перемаппинг ключей после увеличения партиций** | `--alter --partitions` на топике с ключами | Нарушен порядок по ключу между старыми/новыми партициями | Закладывать запас; или мигрировать в новый топик |
| **Зависшая транзакция блокирует consumer'ов** | Producer упал посреди транзакции | `read_committed` consumer'ы застряли на LSO | Короткий `transaction.timeout.ms`; стабильный `transactional.id`, чтобы рестарт делал fence/abort |
| **Неверный `advertised.listeners`** | NAT/K8s/LB на пути | Bootstrap проходит, затем таймауты produce/fetch | Listener на каждую сеть; тестировать из сети клиента |
| **Истекли offset'ы consumer'а** | Группа простаивает дольше `offsets.retention.minutes` (7 д) | Перезапущенный consumer прыгает по `auto.offset.reset` | Поднять retention для batch-групп; задавать `auto.offset.reset` осознанно |
| **Дисбаланс лидеров** | Рестарты без preferred election | Один broker перегружен по CPU/сети | `auto.leader.rebalance.enable=true`; preferred election после роллов |
| **Забытый throttle** | Reassignment без `--verify` | Медленное восстановление ISR спустя месяцы | Всегда `--verify`; аудит конфигов `*.replication.throttled.*` |
| **Потеря кворума controller'ов** | 2 из 3 controller'ов лежат | Нет выборов; копятся партиции без лидера | Выделенные controller'ы в 3 AZ; алерт на `ActiveControllerCount` |
| **Поломка схемы** | Задеплоена несовместимая схема | Исключения десериализации у consumer'ов, поток в DLQ | Проверки совместимости registry в CI; `auto.register.schemas=false` |
| **Task Connect молча упал** | Task `FAILED` при коннекторе `RUNNING` | Лаг sink растёт, ошибок в приложении нет | Алерт на статус task через REST/JMX и на лаг группы sink |

> **Ключевая мысль:** большинство инцидентов Kafka — это нарушенные конфигурационные контракты между сторонами, которые никогда не разговаривали: `acks` producer'а против `min.insync.replicas` топика, время обработки consumer'а против `max.poll.interval.ms`, число партиций против порядка ключей. Описывайте контракт для каждого топика и проверяйте его на ревью.

**Подводный камень:** первая команда в любом инциденте Kafka — `kafka-topics.sh --describe --under-replicated-partitions` плюс `--unavailable-partitions`: она за секунды отделяет «проблему кластера» от «проблемы клиента».

Подробный разбор: `deep-dives/kafka-troubleshooting-playbook.deep-dive.md`
