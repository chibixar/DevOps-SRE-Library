# Глубокое погружение: Kafka Troubleshooting Playbook

Диагностический справочник с индексацией по симптомам. Каждая запись построена одинаково: **симптом → что он
на самом деле означает → команды → вероятные причины → решение**. Структура как в
`06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`: сначала установите, какой слой владеет
проблемой, и только потом беритесь за исправление.

---

## Блок-схема первичного триажа

```
                        ALERT / REPORT
                              |
              +---------------+----------------+
              |                                |
     Is the CLUSTER healthy?            Only ONE app affected?
              |                                |
   kafka-topics.sh --describe           -> jump to CLIENT SIDE
     --under-replicated-partitions
     --unavailable-partitions
              |
   +----------+-----------+
   |                      |
 URP > 0 or          all zero
 offline > 0              |
   |                      |
   v                      v
BROKER/REPLICATION   Is the CONTROLLER stable?
   |                 ActiveControllerCount == 1 cluster-wide?
   |                      |
   |            +---------+---------+
   |            |                   |
   |          no (0 or >1)        yes
   |            |                   |
   |            v                   v
   |     CONTROLLER SECTION    CLIENT SIDE
   |                                |
   |                   +------------+-------------+
   |                   |            |             |
   v                 producer     consumer     admin/metadata
BROKER SIDE            |            |             |
 - disk full           |            |             +-> UnknownTopicOrPartition
 - ISR flapping        |            |                 TopicAuthorizationException
 - won't start         |            |
 - high produce        |            +-> lag growing
   latency             |                CommitFailedException
                       |                rebalance storm
                       +-> TimeoutException
                           buffer exhaustion
                           NotEnoughReplicas
```

**Первые три команды при любом Kafka-инциденте**, именно в этом порядке, до любых теорий:

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions
kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep -c "id:"   # число живых брокеров
```

**Подводный камень:** `--under-replicated-partitions` при пустом результате не печатает вообще ничего, и это
неотличимо от молчаливого сбоя команды при недоступном bootstrap-сервере.
Всегда проверяйте код возврата или запускайте рядом подсчёт брокеров.

---

## Симптом: растёт consumer lag

**Что это значит** — позиция коммита consumer group отстаёт от log end offset.
Lag — это проблема *скорости*: скорость потребления < скорости записи. Он ничего не говорит о причине.

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service
# GROUP          TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG     CONSUMER-ID       HOST
# ledger-service orders  0          88470310        88470312        2       consumer-1-a3f   /10.2.4.1
# ledger-service orders  3          81002114        91883007        10880893 consumer-2-b71  /10.2.4.2
# ledger-service orders  5          88470110        88470310        200     -                 -
```

Сначала смотрите на форму вывода и только потом на числа:

| Картина в выводе | Диагноз |
|---|---|
| Lag высокий на **всех** партициях, равномерно | Не хватает consumer'ов или медленная downstream-зависимость |
| Lag высокий на **одной** партиции | **Перекос ключей** — горячий ключ концентрирует трафик на одной партиции |
| `CONSUMER-ID` равен `-` | **Consumer не назначен** — группа ребалансируется или участников меньше, чем партиций |
| `CURRENT-OFFSET` равен `-` | Группа ни разу не коммитила offset этой партиции |
| Lag ровный и высокий, не растёт | Бэклог от прошлого сбоя; смотрите на *скорость изменения*, а не на значение |
| Lag колеблется «пилой» | Rebalance storm — см. соответствующий раздел |

| Вероятная причина | Подтверждающие признаки | Решение |
|---|---|---|
| Слишком мало consumer'ов | Участников < партиций | Масштабировать consumer'ы до (но не выше) числа партиций |
| **Consumer'ов ≥ партиций** | Лишние участники простаивают без назначений | Партиции — потолок параллелизма: **добавляйте партиции**, а не consumer'ы |
| Медленный downstream (БД, API) | CPU consumer'а низкий, в трейсах приложения долгое ожидание | Чинить downstream или писать батчами |
| Перекос ключей | Lag одной партиции доминирует | Сменить ключ партиционирования или добавить salt |
| `max.poll.records` слишком велик | Большие паузы между poll; высокий `poll-latency-max` | Уменьшить `max.poll.records` |
| Мелкие fetch | `fetch-size-avg` крошечный, высокая частота fetch | Поднять `fetch.min.bytes` — см. `kafka-performance-tuning.deep-dive.md` |
| Consumer завис/в deadlock | Lag замер, участник всё ещё в группе, прогресса нет | Снять thread dump consumer'а; искать блокирующий вызов в poll loop |

```bash
# Это проблема скорости или зависший consumer? Снимите замер дважды.
for i in 1 2; do
  kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
    | awk 'NR>1 {s+=$6} END {print systime(), "total_lag="s}'
  sleep 60
done
# 1764253330 total_lag=10881295
# 1764253390 total_lag=11204117     -> растёт ~5 380/с: скорости потребления действительно не хватает
```

> **Ключевая мысль:** добавление инстансов consumer'а сверх числа партиций не даёт **ничего**.
> Лишние участники простаивают, занимая слот членства в группе. Если lag высокий и у каждой партиции
> уже есть свой consumer, остаются только два рычага: быстрее обрабатывать каждую запись или добавить
> партиции.

**Подводный камень:** `kafka-consumer-groups.sh --describe` для группы, читающей данные транзакционного
producer'а, показывает lag, завышенный транзакционными маркерами: они занимают offset'ы, но не являются записями.
Полностью догнавший `read_committed` consumer может законно показывать небольшой постоянный
ненулевой lag. Алертите по *тренду* lag, а не по `lag > 0`.

---

## Симптом: Under-Replicated Partitions (URP)

**Что это значит** — один или несколько follower'ов выпали из ISR. Партиция всё ещё
обслуживает трафик, но гарантия durability ослаблена. URP > 0 — самый важный сигнал
здоровья Kafka.

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions
# Topic: orders  Partition: 3  Leader: 2  Replicas: 2,4,6  Isr: 2,4
# Topic: orders  Partition: 7  Leader: 1  Replicas: 1,6,3  Isr: 1,3
# Topic: payments Partition: 0 Leader: 5  Replicas: 5,6,2  Isr: 5,2
```

```bash
# Какого брокера не хватает в ISR? Посчитайте.
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions \
  | sed -E 's/.*Replicas: ([0-9,]+).*Isr: ([0-9,]+).*/\1 \2/' \
  | awk '{n=split($1,r,","); split($2,i,","); for(x in r){f=0; for(y in i) if(r[x]==i[y]) f=1;
          if(!f) print r[x]}}' | sort | uniq -c | sort -rn
#  48 6        <- брокер 6 — общий фактор во всех URP
#   1 4
```

| JMX-метрика | Значение |
|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Число URP на брокере |
| `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec` / `IsrExpandsPerSec` | **Детектор флаппинга** |
| `kafka.server:type=ReplicaFetcherManager,name=MaxLag,clientId=Replica` | Наибольшее отставание follower'а в записях |
| `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | **Записи отклоняются** |

| Вероятная причина | Признаки | Решение |
|---|---|---|
| Брокер лежит | Брокеров меньше ожидаемого; один брокер во всех URP | Перезапустить; URP уйдут по мере того, как он догонит |
| Брокер жив, но тормозит (диск, GC) | Высокий `LocalTimeMs`, долгие GC-паузы на этом брокере | Разбираться конкретно с этим брокером |
| Насыщение сети между брокерами | Высокий `RemoteTimeMs`, NIC на пределе линии | Проверить, нет ли reassignment без throttle |
| **Reassignment партиций без throttle** | Идёт reassignment | Ограничить его throttle — см. `partition-reassignment-and-rebalancing-ops.deep-dive.md` |
| Всплеск трафика выше возможностей follower fetch | URP на всех брокерах, коррелирует со скоростью записи | Масштабировать кластер или поднять `num.replica.fetchers` |
| Слишком агрессивный `replica.lag.time.max.ms` | Постоянные shrink/expand без других симптомов | Поднять относительно дефолта 30000 ms (осторожно) |

```properties
replica.lag.time.max.ms=30000      # follower выбывает из ISR, если столько времени не догонял
num.replica.fetchers=4             # fetcher-потоков на брокер; поднимать при большом числе партиций
replica.fetch.max.bytes=1048576
```

**Подводный камень:** URP = 0 **не** означает «здоров», если где-то не выполняется `min.insync.replicas`.
`UnderMinIsrPartitionCount > 0` значит, что producer'ы с `acks=all` прямо сейчас получают отказ
`NotEnoughReplicasException` — это полноценный отказ записи, масштаб которого один лишь счётчик URP
преуменьшает. Алертите по обоим.

---

## Симптом: Offline Partitions

**Что это значит** — у партиции **нет leader'а**. Она полностью недоступна и для
produce, и для fetch. Это отказ data plane, а не деградация. В `Isr` остаётся последний участник (с Eligible Leader Replicas он может быть пуст, см. `Elr`).

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions
# Topic: orders  Partition: 3  Leader: none  Replicas: 2,4,6  Isr: 4
```

| JMX-метрика | Порог алерта |
|---|---|
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | **> 0, будить немедленно** |
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | В сумме по кластеру ровно 1 |

| Вероятная причина | Решение |
|---|---|
| Все реплики партиции на лежащих брокерах | Вернуть любой брокер с репликой — единственное исправление без потерь |
| Реплики сосредоточены в одной стойке, и она отказала | Потом исправить размещение: `broker.rack` + RF ≥ числа стоек |
| Controller лежит/нестабилен | См. раздел про controller; offline partitions — это *симптом* |
| Отказ диска уничтожил единственную in-sync реплику | Unclean election (с потерями) или восстановление из mirror |

```bash
# КРАЙНЕЕ СРЕДСТВО — выбирает leader'ом out-of-sync реплику. ДАННЫЕ ТЕРЯЮТСЯ.
cat > unclean.json <<'EOF'
{"partitions":[{"topic":"orders","partition":3}]}
EOF
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type UNCLEAN --path-to-json-file unclean.json
```

> **Ключевая мысль:** unclean leader election меняет durability на availability, и этот обмен
> необратим. Лог избранной реплики становится истиной; все записи, которые были у старого leader'а
> сверх high-water mark этой реплики, пропадают навсегда, включая записи, подтверждённые
> producer'ам с `acks=all`. Принимайте это решение осознанно, вместе с владельцем данных, и никогда
> рефлекторно, чтобы погасить красный дашборд.

```properties
unclean.leader.election.enable=false   # держать false; включать на уровне топика, осознанно, если вообще
```

**Подводный камень:** включить `unclean.leader.election.enable=true` на весь кластер, «чтобы такое больше
не повторилось», значит, что следующий временный сбой молча обрежет данные без участия человека и без
алерта. Правильное постоянное решение — rack-aware размещение и RF ≥ 3, а не отключение предохранителя.

---

## Симптом: `TimeoutException` у producer'а / исчерпание буфера

**Что это значит** — две разные ошибки, которые обе выглядят как «producer завис».

```
org.apache.kafka.common.errors.TimeoutException:
  Expiring 43 record(s) for orders-3:120000 ms has passed since batch creation
```
→ Батчи пролежали в accumulator дольше `delivery.timeout.ms` без подтверждения.

```
org.apache.kafka.common.errors.TimeoutException:
  Failed to allocate memory within the configured max blocking time 60000 ms
```
→ `buffer.memory` заполнен; поток отправки блокируется в ожидании места.

```
BUFFER EXHAUSTION CHAIN

  app.send() -> [ RecordAccumulator: buffer.memory=32MB ] -> sender thread -> broker
                           ^                                      |
                           |                        broker slow / unreachable
                           |                                      |
                  batches accumulate <-------------------- acks not returning
                           |
             buffer full -> send() BLOCKS for max.block.ms
                           |
             then throws TimeoutException -> looks like "Kafka is down"
```

```bash
# Собственные метрики producer'а покажут, какой из двух случаев перед вами
# JMX: kafka.producer:type=producer-metrics,client-id=*
#   buffer-available-bytes   -> около 0 = исчерпание
#   record-queue-time-avg    -> высокое = батчи ждут брокера
#   request-latency-avg      -> высокое = тормозит сторона брокера
#   record-error-rate        -> реальные ошибки

kafka-topics.sh --bootstrap-server b1:9092 --describe --topic orders | head -3
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 1
```

| Вероятная причина | Признаки | Решение |
|---|---|---|
| Брокер недоступен (сеть/DNS/LB) | `request-latency-avg` → таймаут; ошибки соединения в логе | Восстановить связность; проверить `advertised.listeners` |
| Не выполняется `min.insync.replicas` | `NotEnoughReplicasException` в логах | Восстановить ISR — это проблема URP |
| Брокер перегружен | Высокий `RequestQueueTimeMs` на брокере | См. `kafka-performance-tuning.deep-dive.md` |
| Throughput producer'а > ёмкости кластера | `buffer-available-bytes` ~0, брокеры здоровы, но загружены | Поднять `buffer.memory`, притормозить приложение или масштабировать кластер |
| Throttling по квоте | `produce-throttle-time-avg` > 0 | Поднять квоту — см. `kafka-security-hardening.deep-dive.md` |
| Идёт выбор leader'а | Временное, проходит за секунды | Справятся retry; поднять `delivery.timeout.ms`, если слишком жёсткий |

```properties
buffer.memory=67108864        # по умолчанию 33554432
max.block.ms=60000            # сколько send() блокируется до исключения
delivery.timeout.ms=120000    # общий дедлайн; должен быть >= linger.ms + request.timeout.ms
request.timeout.ms=30000
retries=2147483647            # дефолт в современных клиентах; ограничен delivery.timeout.ms
```

**Подводный камень:** увеличение `buffer.memory` ради избавления от `TimeoutException` превращает быстрый
отказ в медленный. Буфер — это амортизатор для *всплесков*, а не лекарство от устойчивого расхождения
скоростей: если приложение пишет больше, чем принимает кластер, больший буфер лишь отодвигает то же
самое исключение и увеличивает объём in-flight данных, теряемых при гибели процесса.

---

## Симптом: `CommitFailedException` и rebalance во время обработки

**Что это значит** — consumer попытался закоммитить offset'ы партиций, которыми уже не владеет. Его
выселили из группы посреди батча, а rebalance переназначил его партиции.

```
org.apache.kafka.clients.consumer.CommitFailedException: Offset commit cannot be completed
since the consumer is not part of an active group for auto partition assignment; it is likely
that the consumer was kicked out of the group.
```

```
THE max.poll.interval.ms EVICTION

  poll() returns 500 records ----+
                                 | app processes them: 500 x 700ms = 350s
  coordinator expects another    |
  poll() within 300s ------------+
                                 |
  300s elapses -> coordinator evicts this member
                                 |
  app finishes, calls commitSync() -> CommitFailedException
                                 |
  partitions already reassigned -> the OTHER consumer reprocesses the batch -> DUPLICATES
```

| Вероятная причина | Признаки | Решение |
|---|---|---|
| Обработка медленнее `max.poll.interval.ms` | `poll-latency-max` близок к лимиту | Сначала **уменьшить `max.poll.records`** |
| Одна патологическая запись (огромная или уводящая в медленную ветку) | Выселения коррелируют с конкретными offset'ами | Таймаут на обработку записи; отправить запись в dead-letter |
| Блокирующий вызов в poll loop (синхронный HTTP, lock) | Thread dump показывает заблокированный poll-поток | Вынести работу из poll-потока |
| GC-пауза дольше `session.timeout.ms` | В GC-логе паузы на несколько секунд | Настроить heap — см. `kafka-performance-tuning.deep-dive.md` |
| `session.timeout.ms` слишком жёсткий для этой сети | Выселения во время сетевого jitter | Поднять `session.timeout.ms` (в пределах брокерного `group.max.session.timeout.ms`) |

```properties
max.poll.records=100           # первая и обычно правильная ручка
max.poll.interval.ms=300000
session.timeout.ms=45000
heartbeat.interval.ms=3000     # держать около 1/3 от session.timeout.ms
```

> **Ключевая мысль:** `session.timeout.ms` и `max.poll.interval.ms` ловят два разных отказа.
> Heartbeat идёт в **фоновом потоке**, поэтому consumer, застрявший в медленном `processRecords()`,
> исправно шлёт heartbeat — `session.timeout.ms` его никогда не поймает. Только `max.poll.interval.ms`
> обнаруживает живой, но не продвигающийся consumer. Крутить не ту настройку — самая частая пустая правка.

```java
// Правило расчёта, применённое явно
// max.poll.records x p99_processing_time_per_record < 0.5 x max.poll.interval.ms
// 100 записей x 700 мс = 70 с  <  150 с   -> безопасный запас

// Для действительно долгой обработки: pause, работа в другом потоке, poll продолжается
consumer.pause(consumer.assignment());
Future<?> work = executor.submit(() -> doLongWork());
while (!work.isDone()) consumer.poll(Duration.ofMillis(100));  // остаётся в группе; rebalance сбрасывает паузу, поэтому повторите pause в onPartitionsAssigned
consumer.resume(consumer.paused());
```

**Подводный камень:** перехватывать `CommitFailedException` и повторять коммит всегда неправильно —
партиции уже ушли, и повтор не может быть успешным. Единственная корректная обработка — отменить
побочные эффекты текущего батча (или положиться на идемпотентность) и дать rebalance завершиться. Код,
который здесь повторяет в цикле, даёт бесконечно крутящийся consumer, который ничего не обрабатывает.

---

## Симптом: Rebalance Storm

**Что это значит** — группа ребалансируется снова и снова, тратя на rebalance больше времени, чем на
обработку. Lag рисует «пилу»; throughput обваливается.

```bash
grep -E "\(Re-\)joining group|Successfully joined group" /var/log/app/consumer.log \
  | tail -20
# 14:02:11 (Re-)joining group
# 14:02:14 Successfully joined group with generation 8841
# 14:02:49 (Re-)joining group
# 14:02:52 Successfully joined group with generation 8842
# 14:03:27 (Re-)joining group ...                                <- каждые ~38 с

# Номер generation — счётчик шторма: сравните его за минуту
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE                #MEMBERS
# ledger-service b2:9092 (2)  range                PreparingRebalance   11
```

| Вероятная причина | Признаки | Решение |
|---|---|---|
| Один участник раз за разом выселяется по `max.poll.interval.ms` | Переподключается один и тот же member ID | Исправить время обработки у этого consumer'а |
| Перезапуски подов (OOM, liveness probe) | Растёт счётчик рестартов в Kubernetes | Чинить под, а не Kafka |
| Eager assignor + частое масштабирование | `STATE` ходит по кругу, стратегия `range`/`roundrobin` | Перейти на `CooperativeStickyAssignor` |
| Нет static membership при rolling restart | Каждый рестарт вызывает два rebalance | Задать `group.instance.id` |
| `session.timeout.ms` меньше сетевого jitter | Выселения без проблем с обработкой | Поднять его |

```properties
# 1. Cooperative rebalancing — на паузу встают только затронутые партиции (см. deep dive в 13-messaging-streaming)
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor

# 2. Static membership — рестарт в пределах session.timeout.ms вообще НЕ вызывает rebalance
group.instance.id=ledger-service-pod-3          # должен быть стабильным между рестартами
session.timeout.ms=45000

# 3. На стороне брокера: собирать вступающих участников пачкой, а не ребалансировать на каждого
group.initial.rebalance.delay.ms=3000
```

```yaml
# Стабильная идентичность из порядкового номера StatefulSet — обычный паттерн в Kubernetes
env:
  - name: POD_NAME
    valueFrom: { fieldRef: { fieldPath: metadata.name } }
  - name: KAFKA_GROUP_INSTANCE_ID
    value: "$(POD_NAME)"
```

**Подводный камень:** `group.instance.id` делает *упавший* consumer невидимым на весь
`session.timeout.ms` — coordinator намеренно ждёт его возвращения, а не переназначает партиции.
При `session.timeout.ms=300000` действительно мёртвый под застопорит свои партиции на
пять минут. Static membership меняет быстрое обнаружение отказов на устойчивость к рестартам;
подбирайте `session.timeout.ms` под реальную длительность рестарта, не выше.

---

## Симптом: брокер не стартует

```bash
journalctl -u kafka -n 100 --no-pager
tail -200 /var/log/kafka/server.log
```

| Ошибка в логе | Значение | Решение |
|---|---|---|
| `InconsistentClusterIdException: The Cluster ID X doesn't match stored clusterId Y` | Log dir принадлежит другому кластеру | Выяснить, какой правильный; **никогда** не править `meta.properties` вслепую |
| `InconsistentBrokerIdException` | `node.id` в конфиге ≠ `meta.properties` | Привести конфиг в соответствие с data dir, а не наоборот |
| `No meta.properties found in /var/lib/kafka` (KRaft) | Хранилище не форматировалось | `kafka-storage.sh format -t <id> -c server.properties` |
| `CorruptRecordException` / `Found invalid messages during fetch` | Повреждение сегмента, обычно после unclean shutdown | Дать recovery отработать; если не выйдет, удалить битый сегмент (данные из него теряются) |
| `There are no in-flight requests... Timed out waiting to send the call` при старте | Нет связи с controller quorum | Проверить доступность `controller.quorum.voters` |
| `Disk error while locking directory` / `Failed to acquire lock on file .lock` | Уже работает другой процесс брокера | Убить зависший процесс |
| `java.io.IOException: No space left on device` | Диск заполнен | См. раздел про заполненный диск |
| `Shutdown broker because all log dirs have failed` | Все data dir вернули ошибку | Проблема железа/монтирования; не перезапускать в то же состояние |

```bash
# Восстановление после unclean shutdown по умолчанию использует очень мало потоков и на больших логах может идти часами
grep "Recovering unflushed segment" /var/log/kafka/server.log | wc -l
# 14217
grep -c "Loading producer state" /var/log/kafka/server.log
```

```properties
num.recovery.threads.per.data.dir=8     # по умолчанию 2 (1 до 4.0) — поднимите ДО того, как понадобится
```

```bash
# Найти конкретный повреждённый сегмент
kafka-dump-log.sh --files /var/kafka-logs/orders-3/00000000000088470310.log \
  --verify-index-only --print-data-log 2>&1 | tail -20

# Несовпадение Cluster ID: посмотреть, понять и только потом решать
cat /var/lib/kafka/meta.properties
# cluster.id=MkU3OEVBNTcwNTJENDM2Qk
# node.id=3
# version=1
```

> **Ключевая мысль:** время восстановления после unclean shutdown пропорционально числу сегментов,
> которым нужна проверка контрольных сумм, а не объёму данных как таковому. Брокер с 4 000 партиций и
> мелкими сегментами восстанавливается гораздо медленнее брокера с 400 партициями и крупными. Увеличение
> `num.recovery.threads.per.data.dir` — бесплатное изменение, помогающее только во время аварии: задайте
> его в первый же день, потому что во время инцидента его не задать без ещё одного рестарта.

**Подводный камень:** удаление `meta.properties` ради «починки» несовпадения cluster ID заставляет брокер
отформатировать себя как нового пустого участника и присоединиться без данных. Все его партиции станут
under-replicated и будут реплицироваться заново с нуля, а если для чего-то он был единственной in-sync
репликой, эти данные пропали. Выясните, какой ID правильный, прежде чем трогать файл.

---

## Симптом: диск заполнен

**Что это значит** — в log dir кончилось место. Kafka помечает каталог как failed и уводит брокер
в offline. Авария настоящая; исправление не должно сделать хуже.

```bash
df -h /var/kafka-logs
du -sh /var/kafka-logs/* | sort -rh | head -10
# 412G  /var/kafka-logs/clickstream-11
# 388G  /var/kafka-logs/clickstream-4

kafka-log-dirs.sh --bootstrap-server b1:9092 --describe --broker-list 1,2,3 \
  | tail -1 | jq -r '.brokers[] | .broker, (.logDirs[].partitions[] | "\(.partition) \(.size)")' | head
```

| Вероятная причина | Решение (в безопасном порядке) |
|---|---|
| Retention слишком долгий / не задан | **Уменьшить `retention.ms` у самого большого топика** — место освобождается по мере ротации сегментов |
| Consumer застрял; compaction не может пройти дальше него | Починить consumer; cleaner продолжит работу |
| Reassignment временно удвоил занимаемое партицией место | Подождать или отменить reassignment |
| Поток log cleaner умер | `grep -i "cleaner" server.log`; перезапустить брокер, чтобы перезапустить cleaner |
| Несбалансированное размещение партиций | Переназначить — см. `partition-reassignment-and-rebalancing-ops.deep-dive.md` |

```bash
# САМОЕ БЕЗОПАСНОЕ первое действие: сократить retention самого большого топика. Подействует при
# следующей проверке retention (log.retention.check.interval.ms, по умолчанию 300000).
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name clickstream --add-config retention.ms=21600000

# Откатить после восстановления
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name clickstream --delete-config retention.ms
```

```properties
log.retention.check.interval.ms=300000
log.cleaner.enable=true
log.cleaner.threads=2
```

**Подводный камень:** никогда не делайте `rm` файлов сегментов в log dir работающего брокера. Брокер держит
открытые файловые дескрипторы и состояние индексов в памяти; удаление файлов из-под него приводит к
`CorruptRecordException` при fetch и offset-индексу, указывающему на несуществующие байты. Всегда меняйте
retention и дайте Kafka удалить самой либо сначала остановите брокер.

---

## Симптом: высокая задержка produce

**Что это значит** — выросла p99 задержка produce. Разбивка времени запроса на брокере показывает,
какой именно этап за это отвечает; гадать не нужно.

```
Produce request total time = RequestQueueTime + LocalTime + RemoteTime
                           + ThrottleTime + ResponseQueueTime + ResponseSendTime
```

| JMX `kafka.network:type=RequestMetrics,request=Produce,name=...` | Высокое значение означает |
|---|---|
| `RequestQueueTimeMs` | **Потоки request handler насыщены** → поднять `num.io.threads` |
| `LocalTimeMs` | Медленная запись на диск / flush page cache → диск или задан `flush.messages` |
| `RemoteTimeMs` | **Ожидание ack от follower'ов** → узкое место в репликации или деградировал ISR |
| `ThrottleTimeMs` | Throttling по квоте → проверить клиентские квоты |
| `ResponseQueueTimeMs` / `ResponseSendTimeMs` | Сетевые потоки или клиент медленно вычитывает ответы |

```bash
# Читайте разбивку, а не стройте теории
java -jar jmxterm.jar -l localhost:9999 -n <<'EOF'
get -b kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=LocalTimeMs,request=Produce 99thPercentile
get -b kafka.network:type=RequestMetrics,name=RemoteTimeMs,request=Produce 99thPercentile
get -b kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent OneMinuteRate
EOF
```

| Доминирующий этап | Решение |
|---|---|
| `RequestQueueTime` | Увеличить `num.io.threads` или снизить частоту запросов батчингом на producer'е |
| `LocalTime` | Проверить `await` диска; убрать любые переопределения `flush.messages`/`flush.ms` |
| `RemoteTime` при `acks=all` | Устранить отставание follower'ов, `num.replica.fetchers` или пересмотреть `acks` |
| `ThrottleTime` | Квота задана намеренно — поднять её или исправить клиента |
| Ни один не доминирует, все повышены | GC-пауза; проверить GC-лог брокера |

Полная методика тюнинга, включая расчёты по батчингу, — в
`kafka-performance-tuning.deep-dive.md`.

**Подводный камень:** `RemoteTimeMs` по определению равен нулю при `acks=0` и `acks=1`, потому что брокер
не ждёт follower'ов. Команды «лечат» высокую задержку produce переходом на `acks=1`, видят, что метрика
упала в ноль, и решают, что победили проблему репликации, — а на деле убрали гарантию durability,
и отставание follower'ов никуда не делось, только теперь его не видно.

---

## Симптом: ISR Flapping

**Что это значит** — реплики раз за разом выходят из ISR и возвращаются. Отличие от устойчивых URP:
реплики *всё же* догоняют, причём регулярно, а это указывает на периодические зависания.

```bash
grep -E "Shrinking ISR|Expanding ISR" /var/log/kafka/server.log | tail -10
# [14:02:11] INFO [Partition orders-3 broker=2] Shrinking ISR from 2,4,6 to 2,4.
#   Leader: (highWatermark: 88470310, endOffset: 88470980). Out of sync replicas: (brokerId: 6,
#   endOffset: 88470110, lastCaughtUpTimeMs: 1764253301000).
# [14:02:19] INFO [Partition orders-3 broker=2] Expanding ISR from 2,4 to 2,4,6
# [14:03:44] INFO [Partition orders-3 broker=2] Shrinking ISR from 2,4,6 to 2,4.
```

| Вероятная причина | Признаки | Решение |
|---|---|---|
| GC-паузы на follower'е | Период флаппинга совпадает с частотой GC; пауза > `replica.lag.time.max.ms` | Исправить heap/GC; брокерам нужен **небольшой** heap (6–8 ГБ) |
| Периодическое зависание IO (fsync, snapshot, backup, антивирусное сканирование) | Флаппинг через равные интервалы | Найти периодическую задачу и перенести её |
| Всплески трафика выше возможностей fetch | Флаппинг коррелирует с пиками produce | Поднять `num.replica.fetchers`, `replica.fetch.max.bytes` |
| Сетевые микровсплески / перегрузка cross-AZ | Потери пакетов или ретрансмиты на NIC follower'а | Исправление на уровне сети |
| Один медленный диск в JBOD | Флаппят только партиции на этом каталоге | Заменить диск; перенести партиции с него |
| `replica.lag.time.max.ms` слишком жёсткий | Вообще никаких других симптомов | Поднимать осторожно |

```bash
# Это GC? Сопоставьте напрямую.
grep -E "Pause Full|Pause Young" /var/log/kafka/gc.log | awk '{print $NF}' | sort -rn | head -5
# 4821ms       <- дольше, чем replica.lag.time.max.ms=30000? нет. но паузы 4,8 с уже плохо
```

```properties
# JVM брокера — большой heap даёт долгие паузы; Kafka нужна RAM в PAGE CACHE, а не в heap
# KAFKA_HEAP_OPTS="-Xms6g -Xmx6g"
# KAFKA_JVM_PERFORMANCE_OPTS="-XX:+UseG1GC -XX:MaxGCPauseMillis=20 -XX:InitiatingHeapOccupancyPercent=35"
num.replica.fetchers=4
replica.lag.time.max.ms=30000
```

**Подводный камень:** в ISR flapping часто обвиняют *leader'а*, потому что именно он пишет в лог
сообщение о shrink. Проблема у брокера, названного в `Out of sync replicas: (brokerId: 6, ...)`.
Если читать, кто написал строку лога, а не о ком она, команды начинают расследовать
здоровый брокер.

---

## Симптом: `UnknownTopicOrPartitionException`

**Что это значит** — клиент спросил про топик/партицию, которых брокер не знает или не хостит. Отсутствие
ACL `Describe` выглядит иначе: возвращается `TopicAuthorizationException`.

```
org.apache.kafka.common.errors.UnknownTopicOrPartitionException:
  This server does not host this topic-partition.
```

| Вероятная причина | Проверка | Решение |
|---|---|---|
| Топика действительно нет | `kafka-topics.sh --list \| grep orders` | Создать его или исправить опечатку |
| **ACL запрещает `Describe`** (проявляется как `TopicAuthorizationException`; топика также нет в `--list`) | `kafka-acls.sh --list --topic orders`; лог authorizer'а | Выдать `Describe` |
| Auto-create выключен, а приложение рассчитывало на него | `auto.create.topics.enable` | Создать явно; в production держать auto-create **выключенным** |
| Устаревшие метаданные клиента после reassignment | Временное, само проходит за `metadata.max.age.ms` | Обычно повторяется автоматически |
| Не тот кластер в `bootstrap.servers` | Сравнить списки топиков | Исправить конфиг |
| Топик удалён, а клиенты всё ещё подписаны | `grep "Deleting topic" controller.log` | Ожидаемо; исправить клиента |
| **Несовпадение префикса replication policy** (MM2) | Топик называется `dc1.orders`, клиент просит `orders` | См. `mirrormaker-multi-datacenter.deep-dive.md` |

```bash
kafka-topics.sh --bootstrap-server b1:9092 --list | grep -i orders
grep "is Denied Operation = Describe" /var/log/kafka/kafka-authorizer.log | tail -5
# Principal = User:ledger-consumer is Denied Operation = Describe from host = 10.2.7.33
#   on resource = Topic:LITERAL:orders for request = Metadata with resourceRefCount = 1
```

> **Ключевая мысль:** без `Describe` запрос конкретного топика получает `TOPIC_AUTHORIZATION_FAILED`,
> существует топик или нет, поэтому факт существования не раскрывается. Запрос всех топиков молча
> пропускает неавторизованные, так что `--list` под учёткой приложения может показать существующий
> топик отсутствующим. Проверьте лог authorizer'а, прежде чем заключить, что топика нет.

**Подводный камень:** `auto.create.topics.enable=true` превращает опечатку в молча созданный топик с
партициями по умолчанию и RF=1. Producer пишет успешно, consumer правильно названного топика
ничего не видит, а у вас появился нереплицируемый топик без владельца. Отключайте это в production.

---

## Симптом: нестабильность controller'а

**Что это значит** — в кластере нет активного controller'а, или несколько брокеров считают себя
controller'ом. Операции с метаданными (создание топиков, выбор leader'а, reassignment) зависают или
ведут себя непоследовательно.

```bash
# Сумма по всем брокерам ОБЯЗАНА быть ровно 1
for b in b1 b2 b3; do
  echo -n "$b: "
  java -jar jmxterm.jar -l $b:9999 -n -v silent <<< \
    'get -b kafka.controller:type=KafkaController,name=ActiveControllerCount Value'
done
# b1: 0
# b2: 1
# b3: 0

# KRaft: посмотреть на quorum напрямую
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status
# ClusterId:              MkU3OEVBNTcwNTJENDM2Qk
# LeaderId:               3
# LeaderEpoch:            47
# HighWatermark:          2847193
# CurrentVoters:          [1,2,3]
# CurrentObservers:       [4,5,6]

kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --replication
# NodeId  LogEndOffset  Lag  LastFetchTimestamp  LastCaughtUpTimestamp  Status
# 3       2847193       0    1764253330000       1764253330000          Leader
# 1       2847193       0    1764253329800       1764253329800          Follower
# 2       2102847       744346  1764252100000   1764252100000           Follower   <- сильно отстаёт
```

| Симптом | Причина | Решение |
|---|---|---|
| Сумма `ActiveControllerCount` равна 0 | Не выбран leader quorum | KRaft: quorum потерян — см. `kraft-consensus-and-metadata.deep-dive.md` |
| Сумма > 1 | Split brain (эпоха ZK) или устаревший сбор метрик | Перед действиями проверить свежесть scrape; проблемы с ZK-сессиями |
| Leader epoch быстро растёт | Controller постоянно переизбирается | Проверить GC, диск и сеть на controller-узлах |
| Растёт очередь `ControllerEventManager` | Controller перегружен | Обычно очень много партиций + массовый отказ |
| Создание топика зависает | Нет активного controller'а | Сначала чинить quorum; больше ничего не заработает |

| JMX-метрика | Норма |
|---|---|
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | В сумме 1 |
| `kafka.controller:type=ControllerEventManager,name=EventQueueSize` | Около 0 |
| `kafka.controller:type=ControllerEventManager,name=EventQueueTimeMs` | Низкий p99 |
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | 0 |

**Подводный камень:** в KRaft отстающий *voter* гораздо опаснее отстающего брокера: quorum из 3 voter'ов,
где один сильно отстал, не имеет никакого запаса отказоустойчивости, потому что потеря ещё одного voter'а
означает полную потерю quorum. `kafka-metadata-quorum.sh describe --replication` — единственное место, где
это видно, и на большинстве дашбордов по умолчанию этого нет.

---

## Разобранный инцидент 1: «Kafka лежит» в 02:14

**Page:** `OfflinePartitionsCount = 37`, частота ошибок producer'ов резко растёт. Шесть брокеров, RF=3,
`min.insync.replicas=2`, rack-aware размещение по трём AZ.

### 02:14 — Триаж

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | head -4
# Topic: clickstream  Partition: 11  Leader: none  Replicas: 4,5,6  Isr: 4
# Topic: clickstream  Partition: 23  Leader: none  Replicas: 5,6,4  Isr: 5
# Topic: sessions     Partition: 2   Leader: none  Replicas: 6,4,5  Isr: 6

kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep -c "id:"
# 3        <- ожидалось 6. Брокеры 4, 5, 6 пропали ВСЕ.
```

**Наблюдение:** реплики каждой offline-партиции лежат ровно на {4,5,6}, и это ровно те брокеры,
которых не хватает. Проблема не в Kafka, а в инфраструктуре.

### 02:16 — Подтверждение гипотезы

> **Гипотеза:** брокеры 4, 5, 6 находятся в одном домене отказа.

```bash
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 1 \
  | grep rack
# Dynamic configs for broker 1 are:
# (rack — статическая настройка; читать из server.properties)
grep broker.rack /etc/kafka/server.properties          # на b1
# broker.rack=eu-central-1a
```

| Брокер | Стойка | Состояние |
|---|---|---|
| 1, 2, 3 | `eu-central-1a` | **Работают** |
| 4, 5, 6 | `eu-central-1b` | **Лежат** |

**CONFIRMED** — AZ `eu-central-1b` недоступна. Но RF=3 с rack awareness должен был разнести
реплики по стойкам. Почему у `clickstream-11` все три реплики в одной AZ?

### 02:19 — Первопричина первопричины

```bash
grep -i "clickstream" /var/log/kafka/controller.log | grep -i "created" | head -2
# [2026-11-14 09:41:02] Created topic clickstream with 48 partitions, replication factor 3
```

Топик создали 2026-11-14, во время предыдущего инцидента, когда брокеры 1–3 были выключены на
обслуживание. Автоматический распределитель реплик разместил все реплики на единственных доступных
брокерах — все в `eu-central-1b`. Rack awareness действует **только в момент назначения**; задним
числом оно ничего не перебалансирует.

### 02:22 — Решение

| Вариант | Итог | Выбран |
|---|---|---|
| Ждать восстановления AZ | Без потери данных, длительность неизвестна | **Да**, с дедлайном 30 мин |
| Unclean leader election | Невозможно — вне этой AZ нет ни одной реплики, выбирать некого | Нет |
| Reassignment на живые брокеры | Невозможно — ни на одной реплике нет данных | Нет |

> Средств восстановления на стороне Kafka не было. Единственный рычаг — облачный провайдер. Чтобы
> это установить, понадобилось 8 минут, и это был правильный результат триажа.

### 02:51 — Восстановление и настоящее исправление

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | wc -l
# 0
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions | wc -l
# 0
```

```bash
# После инцидента: найти КАЖДЫЙ топик, у которого набор реплик в одной стойке
kafka-topics.sh --bootstrap-server b1:9092 --describe \
  | awk '/Replicas:/ {print $2, $4, $8}' > /tmp/placement.txt
# затем сопоставить брокер -> стойка и отметить партиции, чьи реплики занимают < 2 стоек

# Исправить через reassignment с throttle — см. deep dive по partition-reassignment
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json --broker-list 1,2,3,4,5,6 --generate
```

| Хронология | Прошло |
|---|---|
| Page → выяснено, что все реплики в одной AZ | 2 мин |
| → подтверждён отказ AZ, средств на стороне Kafka нет | 8 мин |
| → AZ восстановлена, URP ушли | 37 мин |
| **RTO** | **37 мин, целиком определяется облачным провайдером** |

**Урок:** rack awareness применяется только при создании. Топики, созданные, пока стойка недоступна,
навсегда размещены неправильно и молча не имеют никакой устойчивости к отказу AZ. Добавьте регулярный
аудит наборов реплик, занимающих меньше двух стоек.

---

## Разобранный инцидент 2: «пила» lag при здоровых брокерах

**Сообщение:** «lag у `ledger-service` подскакивает до 2M и падает почти до нуля, примерно каждые 4 минуты.
Дашборды Kafka все зелёные».

### Шаг 1 — Убедиться, что кластер действительно здоров

```bash
kafka-topics.sh --bootstrap-server b1:9092 --describe --under-replicated-partitions | wc -l
# 0
kafka-topics.sh --bootstrap-server b1:9092 --describe --unavailable-partitions | wc -l
# 0
```

**CONFIRMED: на стороне кластера всё в порядке.** Это проблема на стороне клиента. По блок-схеме
триажа идём в ветку consumer'а.

### Шаг 2 — Охарактеризовать «пилу»

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE                #MEMBERS
# ledger-service b2:9092 (2)  range                PreparingRebalance   12
```

`PreparingRebalance`, а не `Stable`. Повторный замер через 30 с:

```bash
# STATE: Stable, затем PreparingRebalance, затем Stable ... -> это rebalance storm,
# а «пила» lag — СИМПТОМ, а не проблема.
```

> **Гипотеза 1:** consumer'ы падают. → RULED OUT: счётчик рестартов подов не менялся 6 ч.

> **Гипотеза 2:** участника выселяют по `max.poll.interval.ms`.

### Шаг 3 — Найти выселяемого участника

```bash
grep "Member .* has left the group" /var/log/kafka/server.log | tail -5
# [14:02:49] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
#   during Stable; removing it from the group
# [14:06:31] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
# [14:10:12] Member consumer-ledger-service-7-9f2c1 in group ledger-service has left the group
```

**Всегда один и тот же участник**, каждые ~3,7 минуты. На этом поде:

```
[14:02:48] WARN  consumer poll interval exceeded: time between subsequent calls to poll()
  was longer than the configured max.poll.interval.ms (300000). offset commit will fail.
[14:02:49] ERROR CommitFailedException: Offset commit cannot be completed since the consumer
  is not part of an active group...
```

**CONFIRMED.** Участник 7 обрабатывает батч > 300 с, его выселяют, и это выселение запускает
stop-the-world rebalance `range`-assignor'а, который останавливает все 12 consumer'ов.

### Шаг 4 — Почему только участник 7?

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
  | awk 'NR>1 {print $2"-"$3, $6}' | sort -k2 -rn | head -4
# orders-7  1884201      <- в 60 раз больше всех остальных
# orders-3  31104
# orders-0  29887
```

```bash
# Перекос ключей: выгрузить выборку и посчитать ключи
kafka-console-consumer.sh --bootstrap-server b1:9092 --topic orders --partition 7 \
  --offset latest --max-messages 2000 --property print.key=true --timeout-ms 20000 \
  | awk '{print $1}' | sort | uniq -c | sort -rn | head -3
#  1847 merchant-00042      <- 92% партиции 7
#    88 merchant-01193
```

**Цепочка первопричины:**

```
one merchant (00042) generates 92% of partition 7's traffic
       |
member 7 gets a 500-record batch that is nearly all merchant-00042 records
       |
those records hit a slow enrichment path: 500 x ~640 ms = 320 s > max.poll.interval.ms = 300 s
       |
member 7 evicted -> CommitFailedException -> range assignor -> STOP-THE-WORLD rebalance
       |
all 12 consumers pause ~8 s -> lag climbs across every partition -> sawtooth
```

### Шаг 5 — Исправления в порядке отдачи

| # | Изменение | Эффект | Риск |
|---|---|---|---|
| 1 | `max.poll.records: 500 → 100` | 100 × 640 мс = 64 с, заметно меньше 300 с. **Прекращает выселения** | Нет |
| 2 | `CooperativeStickyAssignor` | Будущее выселение остановит только перемещаемые партиции | Нужен двухфазный rolling upgrade |
| 3 | `group.instance.id` на каждый под | Рестарты перестают вызывать rebalance | Медленнее обнаруживаются настоящие отказы |
| 4 | Добавить salt в ключ партиционирования для крупных мерчантов | Устраняет перекос у источника | Меняет гарантии порядка в пределах мерчанта |

```properties
max.poll.records=100
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
group.instance.id=${POD_NAME}
session.timeout.ms=45000
```

### Шаг 6 — Проверка

```bash
kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service --state
# GROUP          COORDINATOR  ASSIGNMENT-STRATEGY  STATE   #MEMBERS
# ledger-service b2:9092 (2)  cooperative-sticky   Stable  12

for i in 1 2 3; do
  kafka-consumer-groups.sh --bootstrap-server b1:9092 --describe --group ledger-service \
    | awk 'NR>1 {s+=$6} END {print "total_lag="s}'
  sleep 120
done
# total_lag=4412
# total_lag=3980
# total_lag=4107      <- ровно. «пила» исчезла.
```

| Метрика | До | После |
|---|---|---|
| Rebalance в час | ~16 | 0 |
| Пиковый lag | 2.1M | 4.4k |
| p99 сквозной задержки | 240 с | 1,8 с |
| Эффективный throughput | ~61% ёмкости | ~99% |

> **Ключевая мысль:** алерт сработал по lag, причиной был rebalance storm, триггером — один
> медленный consumer, а первопричиной — перекос ключей у producer'а, принадлежащего другой команде.
> Четыре слоя. Остановиться на «lag высокий, добавим consumer'ы» значило бы добавить участников в
> группу, уже упёршуюся в потолок по числу партиций, и не изменить ничего.

**Подводный камень:** переход на `CooperativeStickyAssignor` требует **двухфазного rolling upgrade**:
сначала выкатить с обоими assignor'ами в списке (`[CooperativeStickyAssignor, RangeAssignor]`), затем
вторым прокатом оставить только cooperative. Если перейти сразу на cooperative-only, пока старые участники
всё ещё объявляют `range`, группа не сможет договориться о стратегии и не стабилизируется.

---

## Краткая справка: симптом → первая команда

| Симптом | Первая команда |
|---|---|
| «Kafka лежит» | `kafka-topics.sh --describe --unavailable-partitions` |
| Растёт lag | `kafka-consumer-groups.sh --describe --group X` |
| «Пила» lag | `kafka-consumer-groups.sh --describe --group X --state` |
| Таймауты producer'а | JMX producer'а: `buffer-available-bytes`, `request-latency-avg` |
| Алерт по URP | `kafka-topics.sh --describe --under-replicated-partitions` |
| Записи отклоняются | `UnderMinIsrPartitionCount` + состояние ISR |
| Брокер не стартует | `tail -200 /var/log/kafka/server.log` |
| Диск заполнен | `kafka-log-dirs.sh --describe --broker-list N` |
| Топик «пропал» | `kafka-acls.sh --list --topic X` **до** `--list` по топикам |
| Зависают операции с метаданными | `kafka-metadata-quorum.sh describe --status` |
| Высокая задержка produce | Разбивка `RequestMetrics` для `request=Produce` |

---

## Связанные материалы

- `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md` — основы ISR,
  `acks` и протокола rebalance, знание которых здесь предполагается
- `kafka-performance-tuning.deep-dive.md` — методика тюнинга, стоящая за триажем задержек
- `partition-reassignment-and-rebalancing-ops.deep-dive.md` — reassignment с throttle, decommission
- `kraft-consensus-and-metadata.deep-dive.md` — потеря quorum и восстановление controller'а
- `kafka-security-hardening.deep-dive.md` — ошибки авторизации, маскирующиеся под отсутствующие топики
- `kafka-streams-internals.deep-dive.md` — особенности rebalance и restore в Streams
- `06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md` — послойный формат, которому
  следует этот playbook
