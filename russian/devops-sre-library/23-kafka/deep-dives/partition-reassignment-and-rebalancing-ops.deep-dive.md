# Deep Dive: переназначение партиций и эксплуатация ребалансировки кластера

Перемещение реплик партиций между брокерами — самая частая и чаще всего
проваливаемая операция в Kafka. Этот файл — про процедуру, а не про теорию; о том, чем *является*
реплика и как работает ISR, см.
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Что на самом деле делает переназначение

```
ДО:    topic-a-3   Replicas: [1,2,3]   Leader: 1   ISR: [1,2,3]

  kafka-reassign-partitions.sh --execute  с целевым набором [2,3,4]

ВО ВРЕМЯ: topic-a-3  Replicas: [2,3,4,1] Leader: 1   ISR: [1,2,3]
                     ^ ОБЪЕДИНЕНИЕ старого и нового наборов — брокер 4 теперь follower,
                       вычитывающий ВЕСЬ лог партиции с leader 1
          ...брокер 4 догоняет и входит в ISR...
          topic-a-3   Replicas: [2,3,4,1] Leader: 1   ISR: [1,2,3,4]
          ...controller выбирает нового leader из целевого набора, убирает брокер 1...

ПОСЛЕ: topic-a-3   Replicas: [2,3,4]   Leader: 2   ISR: [2,3,4]
```

- **Это полное копирование лога** — добавление реплики означает передачу всего хранимого лога
  партиции, а не дельты. Партиция в 200 GB — это 200 GB по сети.
- **Набор реплик временно расширяется** до объединения текущего и целевого. Использование диска на
  *исходных* брокерах не падает, пока переназначение не завершится.
- **Лидерство переезжает последним** — новая реплика должна войти в ISR, прежде чем её можно
  избрать, поэтому само по себе переназначение никогда не жертвует durability.
- **Оно управляется controller'ом и асинхронно** — `--execute` возвращается сразу; работа идёт
  ещё минуты или часы.

> **Ключевая мысль:** переназначение — это задача массовой передачи данных в костюме админ-команды.
> Планируйте его как backfill: оцените объём в байтах, разделите на throttle, получите длительность
> и только потом нажимайте enter.

**Подводный камень:** в режиме KRaft состояние переназначения живёт в metadata log, а не в ZK znode.
Старого трюка «удалить `/admin/reassign_partitions` в ZK, чтобы отменить» больше не существует —
используйте `--cancel`.

---

## Три формата JSON

Всё в этом инструментарии говорит на одном из трёх JSON-документов. Их путаница — главная причина
жалобы «ничего не произошло».

**1. Файл topics-to-move** — вход для `--generate`:

```json
{
  "topics": [
    { "topic": "order-events" },
    { "topic": "payment-events" }
  ],
  "version": 1
}
```

**2. План переназначения** — выход `--generate`, вход для `--execute`/`--verify`/`--cancel`:

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 0, "replicas": [2, 3, 4], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 1, "replicas": [3, 4, 5], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 2, "replicas": [4, 5, 2], "log_dirs": ["any","any","any"] }
  ]
}
```

**3. Файл выборов preferred leader** — вход для `kafka-leader-election.sh`:

```json
{
  "partitions": [
    { "topic": "order-events", "partition": 0 },
    { "topic": "order-events", "partition": 1 }
  ]
}
```

| Поле | Значение |
|---|---|
| `replicas` | Упорядоченный список ID брокеров. **Позиция 0 — это preferred leader** — порядок семантический, а не косметический |
| `log_dirs` | Целевая директория логов для каждой реплики, параллельно `replicas`. `"any"` = выбирает брокер. Используется для JBOD-перемещений внутри брокера |
| `version` | Всегда `1`; присутствует для прямой совместимости |

**Подводный камень:** `--generate` выдаёт *случайное* назначение, которое игнорирует текущее
размещение, rack awareness сверх базового распределения и размеры партиций. Относитесь к его выводу
как к черновику для правки, а не как к плану, который можно вслепую выполнить на production-кластере.

---

## Набор команд

```bash
# Сгенерировать кандидат плана (печатает CURRENT и PROPOSED — сохраните ОБА)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5,6" \
  --generate

# Выполнить с throttle (байт/с на брокер)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json \
  --throttle 50000000 \
  --execute

# Поднять/опустить throttle на ИДУЩЕМ переназначении (повторный execute, тот же файл)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json \
  --throttle 100000000 \
  --additional \
  --execute

# Проверить прогресс — это ЖЕ единственное, что снимает throttle-конфиги по завершении
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json --verify

# Отменить идущие переназначения (возврат к набору реплик до переназначения)
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan.json --cancel

# Показать всё, что сейчас переназначается, по всему кластеру
kafka-reassign-partitions.sh --bootstrap-server b1:9092 --list
```

| Флаг | Назначение | Ловушка |
|---|---|---|
| `--generate` | Черновик плана | Игнорирует объём данных и текущее размещение |
| `--execute` | Отправить план controller'у | Возвращается мгновенно; работа асинхронна |
| `--verify` | Показать прогресс **и убрать throttle** | Если пропустить, throttle останется навсегда |
| `--cancel` | Откатить идущие перемещения | Частично скопированные реплики отбрасываются |
| `--throttle` | Задать лимит скорости репликации (B/s) | Действует на *обе* стороны — leader и follower |
| `--additional` | Объединить с идущими переназначениями вместо отказа | Без него второй `--execute` падает |
| `--preserve-throttles` | Сохранить throttle-конфиги после `--verify` | Только если есть следующий батч |
| `--disable-rack-aware` | Разрешить `--generate` игнорировать `broker.rack` | Почти никогда не правильно |

**Подводный камень:** `--verify` — не read-only. Это шаг, который *удаляет*
брокерные конфиги `leader.replication.throttled.rate` / `follower.replication.throttled.rate` и
топиковые конфиги `*.throttled.replicas`. Оператор, который выполнил execute, смотрел в Grafana,
пока не стало похоже на завершение, и так и не запустил `--verify`, оставляет репликацию всего
кластера под throttle — что затем тихо калечит восстановление при *следующем* инциденте.

---

## Throttling: механизм

Throttling реализован четырьмя динамическими конфигами: два на уровне брокера и два на уровне топика.
Должны присутствовать обе половины, иначе throttle ничего не делает.

```bash
# Уровень брокера: скорость в байтах/с, на брокер
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type brokers --entity-name 4 \
  --add-config 'leader.replication.throttled.rate=50000000,follower.replication.throttled.rate=50000000'

# Уровень топика: КАКИЕ реплики попадают под throttle, в виде пар partition:broker
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics --entity-name order-events \
  --add-config 'leader.replication.throttled.replicas=[0:1,1:2,2:3],follower.replication.throttled.replicas=[0:4,1:5,2:6]'

# Посмотреть, что применено сейчас
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name 4
kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type topics --entity-name order-events

# Радикальная очистка, если --verify был пропущен
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type brokers --entity-name 4 \
  --delete-config 'leader.replication.throttled.rate,follower.replication.throttled.rate'
```

| Конфиг | Уровень | Значение |
|---|---|---|
| `leader.replication.throttled.rate` | Брокер | Макс. B/s, которые этот брокер **отдаёт** throttled-follower'ам |
| `follower.replication.throttled.rate` | Брокер | Макс. B/s, которые этот брокер **вычитывает** как throttled-follower |
| `leader.replication.throttled.replicas` | Топик | Список `partition:brokerId` throttled-реплик на стороне leader, или `*` |
| `follower.replication.throttled.replicas` | Топик | Список `partition:brokerId` throttled-реплик на стороне follower, или `*` |

### Выбор значения throttle

```
available_bw   = пропускная способность NIC минус живые produce/consume минус обычная репликация
                 напр. 10 Gbps NIC = 1250 MB/s
                       живой трафик 400 MB/s in + 600 MB/s out  -> запас ~250 MB/s
safe_throttle  = 50-60% запаса            -> ~125 MB/s  -> 125000000
duration       = bytes_to_move / (throttle * parallel_destination_brokers)
```

> **Ключевая мысль:** throttle задаётся **на брокер**, а не на переназначение. Переезд на 3 пустых
> брокера при throttle 50 MB/s потребляет до 150 MB/s суммарного egress кластера, а не 50.

**Подводный камень:** слишком *низкий* throttle — это отдельный режим отказа. Если follower не
успевает за живой скоростью produce плюс backlog, новая реплика никогда не войдёт в ISR, а `--verify`
будет вечно сообщать «in progress». In-sync реплики освобождены от throttle с обеих сторон, поэтому здоровые
follower'ы не замедляются, но реплика из списка, выпавшая из ISR, догоняет под throttle,
что затягивает under-replication. Нижняя граница throttle —
примерно 1.5× от установившейся скорости produce партиции.

---

## Rack awareness

```properties
# На каждом брокере, задаётся при старте — нельзя изменить динамически
broker.rack=eu-west-1a
```

Когда `broker.rack` задан на всех брокерах, размещение реплик в Kafka переключается с
round-robin по брокерам на round-robin **с чередованием rack'ов**: последовательные реплики
партиции размещаются в разных rack'ах, прежде чем какой-либо rack используется повторно.

```
6 брокеров, 3 rack'а, RF=3

  rack a: broker 1, broker 2
  rack b: broker 3, broker 4
  rack c: broker 5, broker 6

Без broker.rack:      p0=[1,2,3]  <- две реплики в rack a: потеря одной AZ оставляет 1 копию
С broker.rack:        p0=[1,3,5]  p1=[3,5,2]  p2=[5,2,4]   <- по реплике на rack,
                      p3=[2,4,6]  p4=[4,6,1]  p5=[6,1,3]      пока rack'ов >= RF
(иллюстрация: настоящий placer начинает со случайного брокера)
```

| Условие | Поведение размещения |
|---|---|
| `racks >= replication.factor` | Каждая реплика в отдельном rack. Потеря одной AZ = не более 1 потерянной реплики на партицию |
| `racks < replication.factor` | Распределяет максимально равномерно, затем удваивает. RF=3 на 2 rack'а = 2+1 |
| **У части брокеров нет `broker.rack`** | KRaft считает их всех одним дополнительным «rack», перекашивая размещение — молча (в режиме ZK rack awareness отключалась) |
| План переназначения написан вручную | Rack awareness **не проверяется**. Корректность — на вас |

```bash
# Аудит: у каких брокеров задан rack?
kafka-broker-api-versions.sh --bootstrap-server b1:9092 | grep ' (id: '   # "rack: null" = не задан
# 4.4+ объявляет этот скрипт deprecated в пользу kafka-cluster.sh api-versions.
# Статическое значение — broker.rack в каждом server.properties:
grep -H '^broker.rack' /etc/kafka/server.properties
```

Rack awareness также используется для **follower fetching** (`client.rack` на consumer'е +
`replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector` на
брокере), что позволяет consumer'ам читать с follower'а в той же AZ и избегать стоимости
межзонального трафика — заметной статьи в облачных счетах, см. `20-finops-cost-optimization`.

**Подводный камень:** добавление `broker.rack` в существующий кластер меняет размещение только для
*вновь созданных* партиций. Существующие остаются там, где были, часто с двумя репликами в одной
AZ. Чтобы получить выигрыш в durability, нужно явно переназначить их — и план придётся писать
вручную или проверять, потому что `--generate` отказывается работать, когда rack сообщают только часть
перечисленных брокеров (если не передать `--disable-rack-aware`).

---

## Preferred leader election и перекос лидеров

- **Preferred leader** — брокер с индексом 0 в списке `replicas`. Kafka *предпочитает* делать
  лидером именно его, чтобы лидерство было распределено так же равномерно, как список реплик.
- **Перекос лидеров** — когда после сбоев или переназначений лидерство сконцентрировано на части
  брокеров. Лидеры выполняют всю работу по produce и (обычно) всю по consume, поэтому перекос
  значит, что несколько брокеров несут большую часть нагрузки на CPU, сеть и page cache, а прочие простаивают.

```bash
# Измерить перекос: посчитать лидеров на брокер
kafka-topics.sh --bootstrap-server b1:9092 --describe | \
  grep -oP 'Leader: \K[0-9]+' | sort -n | uniq -c
#  142 1
#  139 2
#  141 3
#   12 4      <- брокер 4 только что перезапустился; ему почти ничего не принадлежит
#  144 5
#  142 6

# Сколько партиций возглавляет НЕ их preferred-реплика?
# JMX: kafka.controller:type=KafkaController,name=PreferredReplicaImbalanceCount

# Запустить preferred election для всего
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED --all-topic-partitions

# ...или только для указанного набора
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED \
  --path-to-json-file prefer.json
```

| Конфиг брокера | Default | Эффект |
|---|---|---|
| `auto.leader.rebalance.enable` | `true` | Controller периодически сам запускает preferred election |
| `leader.imbalance.check.interval.seconds` | `300` | Как часто проверяет |
| `leader.imbalance.per.broker.percentage` | `10` | Действует, только если перекос брокера превышает этот процент |

`--election-type UNCLEAN` — другой режим: он избирает лидером out-of-sync реплику. При этом
отбрасываются все записи старого лидера за пределами log end offset нового.

**Подводный камень:** `auto.leader.rebalance.enable=true` может сработать *во время* вашего
переназначения и во время rolling restart, сдвинув лидерство именно тогда, когда вы старались
держать его стабильным. На крупных кластерах с чувствительными к latency producer'ами его часто
отключают и запускают `kafka-leader-election.sh` осознанно в конце каждого шага обслуживания.

---

## Разобранный пример: вывод брокера 6 из кластера на 6 брокеров

**Кластер:** брокеры 1–6, NIC 10 Gbps, 3 rack'а (`a`:1,4 `b`:2,5 `c`:3,6).
**Исследуемый топик:** `order-events`, 12 партиций, RF=3, всего 4.2 TB, ~180 MB/s produce.
**Брокер 6 держит:** 6 реплик `order-events` (~2.1 TB из байтов реплик этого топика) плюс
другие топики; **всего нужно эвакуировать 3.4 TB**.
**Цель:** убрать брокер 6 без единой ошибки producer'ов и без просадки durability.

### Шаг 0 — предварительные проверки

```bash
# Ничего другого не должно выполняться
kafka-reassign-partitions.sh --bootstrap-server b1:9092 --list
# No partition reassignments found.

# Базовое здоровье: эти значения ОБЯЗАНЫ быть такими до старта
# JMX kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions          -> 0
# JMX kafka.controller:type=KafkaController,name=OfflinePartitionsCount        -> 0
# JMX kafka.controller:type=KafkaController,name=ActiveControllerCount (sum)   -> 1

# Проверка ёмкости: смогут ли 5 брокеров вместить данные 6?
#   сейчас занято на брокер ~3.4 TB из 8 TB  -> всего 20.4 TB
#   после:  20.4 TB / 5 = 4.1 TB на брокер из 8 TB  -> заполнено 51%. OK.
#   ВО ВРЕМЯ: брокеры-получатели держат старое+новое одновременно -> пик ~4.8 TB. Всё ещё OK.
```

> **Ключевая мысль:** настоящее ограничение по ёмкости — временный пик во время переназначения, а не
> итоговое состояние. Исходные реплики удаляются только после коммита перемещения.

### Шаг 1 — зафиксировать текущее состояние (ваш план отката)

```bash
cat > topics.json <<'EOF'
{"version":1,"topics":[{"topic":"order-events"},{"topic":"payment-events"},{"topic":"audit-log"}]}
EOF

kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5" \
  --generate > generate-output.txt

# generate-output.txt содержит два блока:
#   Current partition replica assignment
#   {"version":1,"partitions":[{"topic":"order-events","partition":0,"replicas":[1,2,6],...
#   Proposed partition reassignment configuration
#   {"version":1,"partitions":[{"topic":"order-events","partition":0,"replicas":[3,5,1],...

sed -n '2p' generate-output.txt > rollback.json   # CURRENT — сохраните, это ваш undo
sed -n '5p' generate-output.txt > plan-draft.json # PROPOSED — требует правки
```

### Шаг 2 — исправить сгенерированный план

`--generate` перемешивает всё, что переместило бы гораздо больше данных, чем нужно. Отредактируйте
так, чтобы **переезжали только реплики с брокера 6**, каждая — на наименее загруженный брокер в
rack'е, который партиция ещё не занимает.

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 0,  "replicas": [1, 2, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 3,  "replicas": [4, 5, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 7,  "replicas": [2, 3, 4], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 9,  "replicas": [5, 1, 3], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 10, "replicas": [3, 4, 2], "log_dirs": ["any","any","any"] },
    { "topic": "order-events", "partition": 11, "replicas": [1, 3, 5], "log_dirs": ["any","any","any"] }
  ]
}
```

Проверки перед выполнением — на каждой кто-то уже обжёгся:

| Проверка | Зачем |
|---|---|
| `6` нигде не встречается в `replicas` | Иначе брокер на самом деле не эвакуирован |
| Нет повторяющихся ID брокеров внутри одного списка `replicas` | RF=3 на 2 физических брокерах = тихая потеря durability; API это отклоняет, но при ручной правке большого файла такое пропускают |
| 3 реплики каждой партиции покрывают 3 rack'а | `[1,4,3]` — это rack a,a,c — переживёт потерю AZ только по везению |
| Каждая партиция топика перечислена или намеренно опущена | Опущенные партиции сохраняют старое назначение |
| `len(replicas) == replication.factor` | Переназначение — это и способ случайно изменить RF |

### Шаг 3 — подобрать throttle

```
Запас на каждый брокер-получатель:
  NIC 10 Gbps            = 1250 MB/s
  живой produce in       ~  180 MB/s  (доля leader-ingest)
  живой consume out      ~  420 MB/s
  обычная репликация     ~  360 MB/s
  --------------------------------------
  запас                  ~  290 MB/s
  берём 50%              ~  145 MB/s   -> throttle 100 MB/s, округляем вниз для надёжности

Оценка длительности:
  3.4 TB = 3,400,000 MB
  5 брокеров-получателей x 100 MB/s = 500 MB/s суммарно
  3,400,000 / 500 = 6,800 s  ~= 1 h 53 min    (с учётом contention считайте 2.5 h)
```

### Шаг 4 — выполнять батчами

Не отправляйте 3.4 TB одним планом. Разбейте по партициям так, чтобы каждый батч занимал 15–30 минут
и его можно было дёшево отменить.

```bash
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json \
  --throttle 100000000 \
  --execute

# Вид вывода:
# Current partition replica assignment
# {"version":1,"partitions":[...]}   <- это тоже сохраните, печатается каждый раз
# Save this to use as the --reassignment-json-file option during rollback
# Successfully started partition reassignments for order-events-0,order-events-3
# Warning: You must run --verify periodically, until the reassignment completes,
# to ensure throttle is removed.
```

### Шаг 5 — мониторить во время выполнения

```bash
watch -n 30 'kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json --verify'

# Status: in progress
# Reassignment of partition order-events-0 is still in progress.
# Reassignment of partition order-events-3 is completed.
# Clearing broker-level throttles on brokers 1,2,3,4,5,6
# Throttle was removed.      <- печатается только когда ГОТОВЫ ВСЕ перечисленные партиции
```

Одновременно следите:

| Метрика (JMX) | Ожидаемо | Прерывать, если |
|---|---|---|
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | Растёт (новые реплики по определению URP), затем падает | Перестала падать более чем на 10 мин |
| `kafka.server:type=ReplicaFetcherManager,name=MaxLag,clientId=Replica` | Ограничен, снижается с каждым батчем | Монотонно растёт |
| `kafka.network:type=RequestMetrics,name=TotalTimeMs,request=Produce` p99 | В нормальном диапазоне | >2× от baseline |
| `kafka.server:type=BrokerTopicMetrics,name=BytesInPerSec` | Ровно (живой трафик не затронут) | Падает — producer'ы троттлятся/получают ошибки |
| Consumer lag (`kafka-consumer-groups.sh --describe`) | Ровно | Растёт у здоровых consumer'ов |

### Шаг 6 — проверить и прибраться

```bash
# Все батчи завершены
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --reassignment-json-file plan-batch1.json --verify
# Status of partition reassignment:
# Reassignment of partition order-events-0 is completed.
# Reassignment of partition order-events-3 is completed.
# Clearing broker-level throttles on brokers 1,2,3,4,5,6
# Throttle was removed.

# Доказать, что на брокере 6 ничего нет
kafka-topics.sh --bootstrap-server b1:9092 --describe | grep -E 'Replicas: .*\b6\b'
# (нет вывода = эвакуирован)

# Доказать, что не осталось throttle-конфигов
for b in 1 2 3 4 5 6; do
  kafka-configs.sh --bootstrap-server b1:9092 --describe --entity-type brokers --entity-name $b
done | grep -i throttl
# (нет вывода)

# Выровнять лидерство после всех перестановок
kafka-leader-election.sh --bootstrap-server b1:9092 --election-type PREFERRED --all-topic-partitions
```

### Шаг 7 — остановить брокер 6

```properties
# На брокере 6 перед остановкой — гарантирует чистую передачу лидерства
controlled.shutdown.enable=true
# (по умолчанию true; настроек retry/backoff из режима ZooKeeper в 4.x больше нет)
# Дождитесь завершения процесса: это и есть конец controlled shutdown
```

```bash
systemctl stop kafka            # на брокере 6
# В его логе ожидайте:
#   INFO [KafkaServer id=6] Starting controlled shutdown
#   INFO [KafkaServer id=6] Controlled shutdown request returned successfully after 1 retries

# KRaft: снять с регистрации, чтобы controller перестал его отслеживать
kafka-cluster.sh unregister --bootstrap-server b1:9092 --id 6
```

### Что пойдёт не так, если пропустить throttle

Тот же кластер, те же 3.4 TB, `--execute` без `--throttle`:

```
t+0s     Переназначение отправлено. Пять брокеров-получателей открывают replica
         fetcher'ы к исходным лидерам и тянут НАСТОЛЬКО БЫСТРО, НАСКОЛЬКО ПОЗВОЛЯЕТ NIC.

t+10s    Трафик репликации одновременно насыщает 10 Gbps на брокерах 1-6.
         Замер: BytesOutPerSec прыгает 600 MB/s -> 1210 MB/s на брокер.

t+30s    Produce-запросы теперь стоят в очереди за fetch'ами репликации в тех же
         сетевых потоках. Produce p99 latency: 8 ms -> 2,400 ms.
         kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce
         растёт с ~1 ms до ~1,900 ms.

t+60s    Обычные (не участвующие в переназначении) follower'ы не поспевают за лидерами,
         потому что канал забит. Истекает replica.lag.time.max.ms (default 30000).
         UnderReplicatedPartitions: 0 -> 847.

t+75s    ISR многих партиций падает до 1. Топики с min.insync.replicas=2
         теперь ОТКЛОНЯЮТ ЗАПИСЬ:
           org.apache.kafka.common.errors.NotEnoughReplicasException:
             Messages are rejected since there are fewer in-sync replicas than required
         Producer'ы с retries исчерпывают delivery.timeout.ms и теряют записи.

t+90s    Page cache на каждом брокере вымывается последовательными массовыми чтениями
         холодных исторических сегментов. Fetch'и consumer'ов, попадавшие в page cache,
         становятся чтениями с диска. Consumer lag растёт по несвязанным топикам.

t+120s   Controller видит постоянное сжатие/расширение ISR на сотнях партиций и
         пишет шквал PartitionChangeRecords, добавляя нагрузку на metadata plane.

Итог: рутинная операция по ёмкости превратилась в отказ produce по всему кластеру.
         Отмена сейчас всё равно оставит частично скопированные реплики и кластер, которому
         нужно 10-20 минут, чтобы восстановить ISR.
```

> **Ключевая мысль:** throttle существует не из вежливости к сети. Он существует потому, что
> репликация без throttle конкурирует с *обычной* репликацией, а потеря обычной репликации — это то,
> что превращает фоновое копирование в отказ записи по `min.insync.replicas`.

**Подводный камень:** `--cancel` на разогнавшемся переназначении без throttle не даёт мгновенного
облегчения. Сначала дочитываются идущие fetch'и, а отброшенные частичные реплики продолжают занимать
диск, пока не отработает очистка логов. Установка throttle *до* отмены (`--additional --execute --throttle`)
часто успокаивает кластер быстрее, чем сама отмена.

---

## Добавление брокера и ребалансировка на него

Новый брокер не получает **ни одной существующей партиции**. Ему достаются только реплики
топиков/партиций, созданных после его присоединения. Без явного переназначения он почти простаивает.

```bash
# 1. Запустить брокер 7, убедиться в регистрации
kafka-broker-api-versions.sh --bootstrap-server b7:9092 | head -1
kafka-metadata-quorum.sh --bootstrap-server b1:9092 describe --status | grep Observers

# 2. Сгенерировать план по ПОЛНОМУ списку брокеров, включая новый
kafka-reassign-partitions.sh --bootstrap-server b1:9092 \
  --topics-to-move-json-file topics.json \
  --broker-list "1,2,3,4,5,6,7" \
  --generate > rebalance.txt

# 3. Урезать: перемещать только столько партиций, сколько нужно для выравнивания, а не всё
# 4. Выполнять батчами с throttle, точно как в процедуре вывода брокера
```

| Стратегия | Объём перемещения | Когда |
|---|---|---|
| Полный вывод `--generate` | До 100% данных кластера | Никогда на крупном production-кластере |
| Частичный план, отредактированный вручную | ~`1/N` данных для N-го брокера | Выбор по умолчанию |
| Дать новым топикам разместиться естественно | 0 | Кластеры с высокой сменяемостью топиков, где дисбаланс исправляется сам |
| Cruise Control / оператор `kafka-rebalance` | Целеориентированно, инкрементально, с учётом размеров и throughput | Кластеры >20 брокеров; инструмент существует ровно для этого |

**Подводный камень:** добавление брокеров при аварии по *дисковому пространству* не помогает, пока
переназначение не закончится, — а переназначению нужны свободный диск на получателях и запас по сети,
которых во время дисковой аварии нет. Масштабируйтесь до того, как будет 85%, а не на 97%. Аварийный
рычаг — уменьшить `retention.ms` у самого большого топика, это освободит место за один цикл очистки лога.

---

## Перемещения внутри брокера (JBOD)

При нескольких `log.dirs` один брокер может быть разбалансирован внутри — один диск на 95%, другой
на 40%. `log_dirs` в плане решает это без какой-либо передачи по сети.

```json
{
  "version": 1,
  "partitions": [
    { "topic": "order-events", "partition": 4, "replicas": [2],
      "log_dirs": ["/data/disk3/kafka-logs"] }
  ]
}
```

```bash
# Нужно обращаться к конкретному брокеру, а не к bootstrap кластера
kafka-reassign-partitions.sh --bootstrap-server b2:9092 \
  --reassignment-json-file move-dir.json --execute

# Посмотреть размещение и размеры по директориям
kafka-log-dirs.sh --bootstrap-server b2:9092 --describe --broker-list 2 | \
  python3 -c 'import sys,json; d=json.loads(sys.stdin.readlines()[-1]);
print([(x["logDir"], sum(p["size"] for p in x["partitions"])) for b in d["brokers"] for x in b["logDirs"]])'
```

**Подводный камень:** перемещения внутри брокера всё равно копируют партицию целиком с диска на диск
и ограничены дисковым I/O, а не replication throttle (это сетевой регулятор). Перемещение партиции в
200 GB может на всё это время загрузить шпиндели и источника, и получателя; планируйте такие операции
так же, как планировали бы сетевое переназначение.
