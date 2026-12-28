# Собеседование: Apache Kafka

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`kafka.md`](../23-kafka/kafka.md)

---

## Разминка

> [!question]- 1. Что такое Kafka и из каких основных компонентов она состоит?
> Kafka - это партиционированный, реплицируемый, append-only commit log. Producers дописывают records в topics, consumers читают их в своём темпе, и чтение ничего не удаляет; удаляет retention policy.
>
> Основные компоненты:
>
> - **Broker**: хранит partition replicas и обслуживает запросы produce и fetch.
> - **Controller**: владеет метаданными кластера: leader election, состав ISR, topics и ACLs.
> - **Partition leader**: реплика, которая принимает все записи и по умолчанию все чтения.
> - **Follower**: забирает данные с leader, почти как consumer.
> - **Group coordinator**: broker, управляющий consumer group и её committed offsets.
> - **Transaction coordinator**: broker, управляющий состоянием transactional producers.
>
> Отличие от классической очереди в том, что broker не отслеживает подтверждения по каждому сообщению. Consumer group просто хранит offset на каждую partition, поэтому много групп могут независимо читать одни и те же данные и перечитывать их.
>
> **Уточняющий вопрос:** *Broker сам пушит сообщения consumers?* Нет. Consumers и followers делают pull, что даёт естественный backpressure.

> [!question]- 2. Как клиент находит нужный broker и почему важен `advertised.listeners`?
> Клиент подключается к любому серверу из `bootstrap.servers`, запрашивает metadata и получает leader каждой partition и адрес каждого broker. Дальше он общается с этими brokers напрямую.
>
> Возвращаемые адреса берутся из `advertised.listeners`. Если они не резолвятся или недоступны оттуда, где работает клиент, bootstrap проходит, а затем каждый produce или fetch падает по таймауту. Это очень частая история с Kubernetes, NAT, VPC peering и балансировщиками.
>
> ```properties
> listeners=INTERNAL://0.0.0.0:9092,EXTERNAL://0.0.0.0:9093
> advertised.listeners=INTERNAL://b1.internal:9092,EXTERNAL://kafka.example.com:9093
> listener.security.protocol.map=INTERNAL:SASL_SSL,EXTERNAL:SASL_SSL
> ```
>
> Заводите отдельный listener на каждую сеть и проверяйте из сети клиента, а не с хоста broker. Балансировщик годится как bootstrap-точка входа, но каждому broker всё равно нужен собственный доступный адрес.
>
> **Уточняющий вопрос:** *Как это диагностировать?* Запустить `kafka-broker-api-versions.sh` из сети клиента и проверить, доступны ли advertised host и port каждого broker.

> [!question]- 3. Объясните topics, partitions, consumer groups и порядок сообщений.
> Topic разделён на partitions, и каждая partition - это упорядоченный log со своими offsets. Kafka гарантирует порядок только **внутри partition**, но не по всему topic.
>
> Record с ключом при default partitioner попадает в `hash(key) % numPartitions`, поэтому все records с одним ключом сохраняют порядок. Records с null key распределяются по partitions липкими (sticky) батчами.
>
> Внутри consumer group каждая partition назначается ровно одному участнику. Поэтому число partitions - это потолок параллелизма: при 12 partitions тринадцатый consumer будет простаивать. Разные группы независимы, и каждая получает все данные.
>
> Подводный камень: hot key концентрирует нагрузку на одной partition, и добавление consumers не помогает. Нужно менять ключ или добавить к нему salt и смириться с более слабым порядком для этого ключа.
>
> **Уточняющий вопрос:** *Как получить полный порядок?* Одна partition, ценой параллелизма. Обычно реальное требование - порядок в рамках одной сущности, тогда ключом берут ID этой сущности. (Для работы в стиле очереди без порядка есть share groups, production-ready с 4.2: они позволяют consumers быть больше, чем partitions.)

> [!question]- 4. Что такое LEO, high watermark и ISR?
> - **LEO** (log end offset): следующий offset для записи на конкретной реплике.
> - **ISR** (in-sync replicas): реплики, догонявшие leader в пределах `replica.lag.time.max.ms`, по умолчанию 30 секунд.
> - **High watermark**: offset, до которого данные есть у всех участников ISR. Это точка коммита, и consumers никогда не читают дальше неё.
>
> ```text
> Leader    LEO=9
> Follower  LEO=8   in ISR
> Follower  LEO=6   in ISR
> High watermark = 6  -> consumers see offsets 0..5
> ```
>
> Только участники ISR могут стать leader при clean election, поэтому committed records переживают failover. Отстающий follower удаляется из ISR: запись продолжается, но избыточность снижается.
>
> Для этого и существует `min.insync.replicas`: без него ISR может сжаться до одного leader, и `acks=all` всё равно будет успешным при единственной копии.
>
> **Уточняющий вопрос:** *Что такое last stable offset?* Граница для `read_committed` consumers: они останавливаются перед первой ещё открытой транзакцией.

> [!question]- 5. Чем ZooKeeper mode отличается от KRaft?
> В ZooKeeper mode метаданные кластера лежат во внешнем ансамбле ZooKeeper, а один из brokers избирается controller. В KRaft кворум Kafka controllers хранит метаданные во внутреннем Raft log `__cluster_metadata`.
>
> | | ZooKeeper | KRaft |
> |---|---|---|
> | Что эксплуатировать | Kafka и ZK | Только Kafka |
> | Доставка метаданных | Controller пушит RPC | Brokers тянут log |
> | Failover controller | Перезагрузка всего состояния | Standby уже актуален |
> | Масштаб по partitions | Ограничен временем перезагрузки | Намного выше |
>
> KRaft готов для production с 3.3, а в Kafka 4.0 ZooKeeper удалён полностью. Кластер на ZooKeeper не может перейти сразу на 4.0: сначала миграция на KRaft на переходном релизе 3.x.
>
> В production используют 3 или 5 выделенных controllers. Совмещённые узлы broker + controller - для разработки и маленьких кластеров, потому что нагрузка data plane или GC pause могут затормозить кворум метаданных.
>
> **Уточняющий вопрос:** *Сколько отказов выдерживают 3 и 5 controllers?* Один и два. Чётное число не добавляет устойчивости.

> [!question]- 6. Что делает настройка producer `acks`?
> Она определяет, когда producer считает запись успешной.
>
> - `acks=0`: ответ не ожидается. Быстрее всего, и потери не видны.
> - `acks=1`: leader записал у себя. Если он умрёт раньше, чем followers скопируют, record потерян.
> - `acks=all`: запись есть у всех реплик, входящих сейчас в ISR. Это default с Kafka 3.0.
>
> Одного `acks=all` мало, потому что ISR может сжаться до одной реплики. Обычная надёжная комбинация:
>
> ```properties
> # topic
> replication.factor=3
> min.insync.replicas=2
> # producer
> acks=all
> enable.idempotence=true
> ```
>
> Учтите, что «записано» означает page cache у leader и followers, а не fsync на диск. Надёжность обеспечивается копиями на нескольких машинах, желательно в разных racks или зонах.
>
> Подводный камень: `min.insync.replicas` проверяется только при `acks=all`. Producer с `acks=1` от него ничего не получает.
>
> **Уточняющий вопрос:** *`acks=all` ждёт все реплики?* Нет, только текущий ISR.

> [!question]- 7. Как работает retention в Kafka? Delete против compact.
> Управляется параметром `cleanup.policy`.
>
> - `delete` (default): удаляет целые старые segments, когда они старше `retention.ms` (7 дней по умолчанию) или partition превысила `retention.bytes`.
> - `compact`: сохраняет как минимум последнее значение каждого ключа; старые значения со временем удаляются. Record с null value, tombstone, удаляет ключ.
> - `compact,delete`: компактирует и дополнительно удаляет segments старше времени retention.
>
> Delete подходит для потоков событий, где нужно временное окно. Compact - для состояния: changelogs, конфигурация, CDC и `__consumer_offsets`.
>
> Две детали, которые любят интервьюеры. Чтение никак не влияет на retention: данные лежат независимо от того, прочитал ли их кто-то. И active segment не компактируется, поэтому на тихом topic данные могут жить дольше ожидаемого, пока segment не сменится.
>
> **Уточняющий вопрос:** *`retention.bytes` задаётся на topic?* Нет, на partition. Чтобы получить объём на диске, умножьте на число partitions и replication factor.

> [!question]- 8. Что такое consumer lag и что делает `auto.offset.reset`?
> Lag - это log end offset минус committed offset группы, по каждой partition. Он показывает, насколько отстаёт обработка.
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group orders-svc
> ```
>
> `auto.offset.reset` применяется только когда у группы нет валидного committed offset: новая группа, протухшие offsets или offset вне log. `latest` (default) прыгает в конец, `earliest` читает с начала, `none` выдаёт ошибку.
>
> Ловушка в production: committed offsets пустой группы удаляются через `offsets.retention.minutes`, по умолчанию 7 дней. Batch job, запускаемый раз в две недели, молча начнёт с `latest` и пропустит данные.
>
> Для алертов тренд или lag по времени полезнее голого числа. Десять тысяч records - это доли секунды на нагруженном topic и часы на тихом.
>
> **Уточняющий вопрос:** *Может ли lag быть ненулевым без проблем?* Да. В transactional topics control markers занимают offsets.

## Основы

> [!question]- 9. Как сочетаются replication factor, `min.insync.replicas` и `acks`?
> Вместе они определяют, сколько потерь brokers вы переживёте без потери данных и без блокировки записи. При RF=3:
>
> | `acks` | `min.insync.replicas` | Сколько brokers можно потерять и продолжать писать | Потеря при падении leader |
> |---|---|---|---|
> | `1` | любое | 2 | Возможна |
> | `all` | 1 | 2 | Возможна, в ISR может остаться только leader |
> | `all` | 2 | 1 | Подтверждённые записи не теряются при clean election |
> | `all` | 3 | 0 | Нет, но любой restart блокирует запись |
>
> Стандартный выбор: RF=3, `min.insync.replicas=2`, `acks=all`, реплики в трёх зонах. Можно потерять один broker и продолжать писать. При потере двух producers получают `NotEnoughReplicasException`, и это намеренно: лучше отказать в записи, чем хранить одну копию. Consumers по-прежнему могут читать committed data с оставшегося leader.
>
> Подводный камень: broker defaults - `default.replication.factor=1` и `min.insync.replicas=1`, и auto-created topics наследуют их. Задавайте оба явно и отключайте `auto.create.topics.enable`.
>
> **Уточняющий вопрос:** *Почему не `min.insync.replicas=3`?* Тогда обычный rolling restart вызывает отказ записи.

> [!question]- 10. Что такое unclean leader election?
> Это разрешение реплике, не входящей в ISR, стать leader. Вы возвращаете доступность, но все records, которые эта реплика не успела скопировать, теряются навсегда, включая подтверждённые с `acks=all`.
>
> По умолчанию выключено (`unclean.leader.election.enable=false`). В этом режиме partition, у которой все подходящие реплики недоступны, остаётся offline, пока одна из них не вернётся.
>
> ```bash
> # крайняя мера, одна partition, с согласия владельца данных
> kafka-leader-election.sh --bootstrap-server k1:9092 \
>   --election-type UNCLEAN --topic orders --partition 7
> ```
>
> Симптомы unclean election: consumers видят, что offsets пошли назад, или получают `OFFSET_OUT_OF_RANGE`, а новые records занимают offsets, где раньше лежали другие данные. Алерт на `UncleanLeaderElectionsPerSec`.
>
> Перед этим проверьте, можно ли восстановить пропавший broker или диск и есть ли данные в mirror-кластере. Включить это на весь кластер, «чтобы partitions никогда не уходили в offline», означает молчаливое обрезание данных при следующем временном сбое.
>
> **Уточняющий вопрос:** *Когда это допустимо?* Для данных, где доступность важнее полноты, например часть метрик или логов; задаётся на уровне topic.

> [!question]- 11. Как выбрать количество partitions?
> Отталкиваться от throughput и нужного параллелизма consumers:
>
> ```text
> partitions >= max(target / per-partition producer rate,
>                   target / per-partition consumer rate)
> ```
>
> Например, 200 MB/s при consumers, обрабатывающих 8 MB/s на partition, требуют минимум 25, я бы взял 32. Обычно ограничивает consumer из-за обращений к базе или API. Это нужно измерять, а не угадывать.
>
> Цена большего числа partitions:
>
> - Больше параллелизм consumers и распределение по brokers.
> - Больше открытых файлов, memory maps и метаданных.
> - Меньше batches на partition, значит хуже сжатие и больше запросов.
> - Больше leaders для переноса при падении broker и больше работы репликации.
>
> Для keyed topics берите с запасом при создании, потому что добавление partitions позже ломает размещение ключей. Выбирайте число, удобно делящееся на количество brokers и consumers, например 48.
>
> **Уточняющий вопрос:** *Можно ли уменьшить число partitions?* Нет. Создаётся новый topic с меньшим числом partitions, и на него переводят producers и consumers.

> [!question]- 12. Что происходит при добавлении partitions в существующий topic?
> Существующие данные остаются на месте, но `hash(key) % numPartitions` меняется, и многие ключи начинают попадать в другую partition. Порядок по ключу на границе изменения нарушается: новые records ключа могут быть прочитаны раньше старых, ещё лежащих в прежней partition.
>
> ```bash
> # необратимо
> kafka-topics.sh --bootstrap-server k1:9092 --alter --topic orders --partitions 64
> ```
>
> Другие эффекты: consumer group делает rebalance; в compacted topics актуальное и устаревшее значения ключа могут оказаться в разных partitions; stateful-обработка вроде Kafka Streams находит своё state не там; join, требующие co-partitioning, перестают совпадать.
>
> Для topics без ключей и без состояния это обычно безвредно. Consumer с `auto.offset.reset=latest` может пропустить records, записанные в новые partitions до того, как он их обнаружит.
>
> Безопасная миграция для keyed topics - новый topic с нужным числом partitions: либо полностью вычитать старый перед переключением, либо перелить данные отдельным обработчиком.
>
> **Уточняющий вопрос:** *Разгрузит ли это hot partition?* Не при одном горячем ключе: он всё равно хэшируется в одну partition.

> [!question]- 13. Как работает idempotent producer и чего он не покрывает?
> Broker выдаёт producer ID, и каждый batch несёт sequence number по partition. Если retry доставляет batch, который broker уже записал, он отбрасывается; последовательности не по порядку отклоняются. Поэтому retries не создают ни дубликатов, ни перестановок.
>
> Включён по умолчанию с 3.0 и требует `acks=all`, `retries > 0` и `max.in.flight.requests.per.connection <= 5`.
>
> | Idempotence | In-flight | Порядок при retries |
> |---|---|---|
> | off | 1 | Сохраняется |
> | off | больше 1 | Может нарушиться |
> | on | до 5 | Сохраняется |
>
> Подводный камень: если idempotence явно не задана, а выставлен `acks=1`, она молча отключается. Если задана явно с конфликтующим значением, producer не стартует.
>
> Чего он не покрывает: перезапущенный producer получает новый ID; приложение, дважды вызвавшее `send()`, создаёт два record; действие ограничено одной сессией producer. На дубликаты на стороне consumer это тоже не влияет.
>
> **Уточняющий вопрос:** *Что покрывает перезапуски?* Стабильный `transactional.id` с транзакциями или дедупликация на стороне consumer.

> [!question]- 14. Объясните producer batching: `linger.ms` и `batch.size`.
> Records собираются по partitions в record accumulator. Batch отправляется, когда достигает `batch.size` байт или проходит `linger.ms`, и раньше, если sender отправляет другие batches на тот же broker.
>
> ```properties
> batch.size=262144
> linger.ms=20
> compression.type=lz4
> ```
>
> Defaults - 16 KB и 0 ms (5 ms в Kafka 4.0). Они работают в паре. При высоком throughput увеличение только `linger.ms` ничего не даёт, потому что 16 KB заполняются раньше. При низком увеличение только `batch.size` бесполезно, потому что batches не наполняются.
>
> Крупные batches - это намного меньше запросов, гораздо лучшее сжатие и меньший CPU на broker. Под нагрузкой несколько миллисекунд linger часто снижают p99, потому что очередь запросов broker перестаёт расти.
>
> Для проверки смотрите `batch-size-avg`, `records-per-request-avg`, `record-queue-time-avg` и `compression-rate-avg`.
>
> **Уточняющий вопрос:** *Что происходит при заполнении `buffer.memory`?* `send()` блокируется до `max.block.ms` и затем бросает исключение; со стороны это похоже на зависание приложения.

> [!question]- 15. Какой compression codec выбрать и где происходит сжатие?
> Producer сжимает каждый batch, broker хранит его как есть, consumer распаковывает. Поэтому настройку topic стоит оставлять `compression.type=producer`.
>
> | Codec | Степень сжатия | CPU | Когда |
> |---|---|---|---|
> | `lz4` | Средняя | Очень низкий | Default на все случаи |
> | `zstd` | Высокая | Средний | Cross-zone или cross-region, стоимость хранения |
> | `snappy` | Низкая-средняя | Низкий | Legacy |
> | `gzip` | Высокая | Высокий | Сейчас редко оправдан |
> | `none` | 1x | Нет | Уже сжатые payloads |
>
> Сжатие окупается несколько раз: меньше трафика producer, репликации, диска и egress на consumers.
>
> Если topic требует другой codec, чем использует producer, broker вынужден пережимать каждый batch, тратя CPU и heap.
>
> Степень сжатия больше зависит от размера batch, чем от codec, поэтому сначала настройте batching. В бенчмарках используйте репрезентативные payloads через `--payload-file`; синтетические случайные данные дают обманчивые цифры.
>
> **Уточняющий вопрос:** *Распаковывает ли broker когда-нибудь?* Он валидирует входящие batches, а пережимать вынужден при несовпадении codec или конвертации в старый формат сообщений.

> [!question]- 16. Как producer должен обрабатывать ошибки отправки?
> Всегда проверяйте результат `send()` - через callback или возвращённый `Future`. Без этого record, протухший после всех retries, исчезает молча.
>
> ```java
> producer.send(record, (meta, ex) -> {
>     if (ex != null) {
>         log.error("send failed key={}", record.key(), ex);
>         failureCounter.increment();
>     }
> });
> ```
>
> Retries по умолчанию фактически не ограничены и ограничиваются `delivery.timeout.ms` (120 с), который покрывает batching, все попытки и backoff. Он должен быть не меньше `linger.ms + request.timeout.ms`. Поэтому настраивайте дедлайн, а не `retries`.
>
> Когда дедлайн истёк, приложение должно решить: вернуть ошибку выше, записать в локальный outbox или отправить в dead-letter. И помните: таймаут не доказывает, что record не записан - могло потеряться подтверждение.
>
> Вызывайте `flush()` или `close()` при остановке, иначе буферизованные records пропадут вместе с процессом.
>
> **Уточняющий вопрос:** *Как согласовать запись в базу и публикацию в Kafka?* Transactional outbox с CDC, а не две независимые записи.

> [!question]- 17. Чем `session.timeout.ms` отличается от `max.poll.interval.ms`?
> Они ловят два разных отказа.
>
> - `session.timeout.ms` (45 с): прекратились heartbeats из фонового потока - значит мёртв процесс или его сеть.
> - `max.poll.interval.ms` (5 мин): приложение не вызывало `poll()` - оно живо, но не продвигается.
>
> Consumer, застрявший в медленном запросе к базе, спокойно шлёт heartbeats. Поймает его только poll interval: consumer выходит из группы, его partitions переезжают, а следующий commit падает с `CommitFailedException`.
>
> `heartbeat.interval.ms` (3 с) должен быть не больше трети session timeout.
>
> Правило расчёта, которое я использую:
>
> ```text
> max.poll.records x worst-case time per record  <  half of max.poll.interval.ms
> ```
>
> Чтобы убрать eviction, сначала уменьшите `max.poll.records`, затем ускорьте обработку и только потом увеличивайте interval.
>
> **Уточняющий вопрос:** *А для очень долгих задач?* Обрабатывать в worker thread, сделать `pause()` для partitions, продолжать вызывать `poll()` и по завершении `resume()`. Rebalance не сохраняет паузу, поэтому в `onPartitionsAssigned` вызовите `pause()` снова.

> [!question]- 18. Сравните стратегии commit offsets.
> | Стратегия | Результат | Риск |
> |---|---|---|
> | Auto-commit | At-least-once при синхронной обработке в poll loop | Потери, если records уходят в async workers |
> | `commitSync()` после batch | At-least-once | Блокирует; при падении batch перечитывается |
> | `commitAsync()` плюс `commitSync()` при revoke и shutdown | At-least-once, быстрее | Неудачные async commits требуют аккуратности |
> | Commit на каждый record | Минимальный replay | Очень высокий request rate |
> | Offsets в транзакции базы-приёмника | Effectively once | Нужен `seek()` при assignment |
> | `sendOffsetsToTransaction` | Exactly once, Kafka в Kafka | Накладные расходы транзакций |
>
> Для at-least-once делайте commit **после** обработки; commit до неё даёт at-most-once.
>
> Коммитится следующий offset для чтения, то есть последний обработанный плюс один.
>
> При параллельных workers коммитить можно только до того offset, ниже которого всё завершено, иначе при падении вы пропустите дыры.
>
> Не повторяйте async commit вслепую: старый offset может перезаписать более новый.
>
> **Уточняющий вопрос:** *Достаточно ли at-least-once?* Обычно да, если приёмник идемпотентен, например upsert по уникальному event ID.

> [!question]- 19. Eager и cooperative rebalancing, static membership и KIP-848.
> При **eager** assignors (Range, RoundRobin, Sticky) каждый участник отдаёт все partitions и потом получает новое назначение, поэтому останавливается вся группа. **Cooperative** (`CooperativeStickyAssignor`) отзывает только те partitions, которые должны переехать; остальные продолжают обрабатываться.
>
> **Static membership** (`group.instance.id`, стабильный для инстанса, например имя pod в StatefulSet) позволяет перезапущенному участнику вернуть свои partitions без rebalance, если он уложился в `session.timeout.ms`. Цена: partitions действительно умершего участника ждут этот таймаут.
>
> **KIP-848** (`group.protocol=consumer`, GA в 4.0) переносит назначение в broker coordinator и согласует участников инкрементально, без общего синхронизационного барьера. Клиенты должны включить его явно.
>
> ```properties
> partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
> group.instance.id=orders-consumer-2
> session.timeout.ms=60000
> ```
>
> Подводный камень миграции: существующей группе только с eager нужны два rolling restart: сначала указать оба assignor, потом убрать eager. В default 3.x уже есть и Range, и CooperativeSticky, поэтому там достаточно одного прохода с удалением Range.
>
> **Уточняющий вопрос:** *Что запускает rebalance?* Вход и выход участников, таймауты, изменение подписки или числа partitions.

> [!question]- 20. Как настроить at-most-once, at-least-once и exactly-once в Kafka?
> | Гарантия | Producer | Consumer |
> |---|---|---|
> | At-most-once | `acks=0` или без retries | Commit до обработки |
> | At-least-once | `acks=all`, idempotence, `min.insync.replicas=2` на topic | Commit после обработки, auto-commit выключен |
> | Exactly-once, Kafka в Kafka | Транзакции с `transactional.id` | `read_committed`, offsets отправляются в транзакции |
> | Effectively-once, из Kafka наружу | At-least-once | Идемпотентный sink или offsets вместе с результатом |
>
> Важная граница: транзакции Kafka атомарны только внутри Kafka. HTTP-вызов, письмо или запись в базу при abort не откатываются. Там нужна идемпотентность: уникальный ключ, upsert или таблица обработанных событий, обновляемая в той же транзакции базы.
>
> На практике большинство систем работает в режиме at-least-once с идемпотентными consumers, потому что это просто и работает с любым sink.
>
> **Уточняющий вопрос:** *Даёт ли idempotent producer exactly-once?* Нет. Он убирает только дубликаты от собственных retries в пределах одной сессии.

> [!question]- 21. Как работают транзакции Kafka?
> Producer с `transactional.id` регистрируется у transaction coordinator. Он пишет в несколько partitions, добавляет consumer offsets и затем делает commit или abort. Coordinator хранит состояние в `__transaction_state` и записывает commit или abort markers во все участвующие partitions.
>
> ```java
> producer.initTransactions();
> producer.beginTransaction();
> producer.send(output);
> producer.sendOffsetsToTransaction(offsets, consumer.groupMetadata());
> producer.commitTransaction();
> ```
>
> `initTransactions()` увеличивает producer epoch, что отсекает (fencing) zombie-инстанс с тем же ID: он получает `ProducerFencedException` и должен закрыться. При других abortable-ошибках вызовите `abortTransaction()` и отмотайте consumer на последние committed offsets.
>
> Consumers нужен `isolation.level=read_committed`. Default `read_uncommitted` отдаёт и отменённые records.
>
> Подводный камень: `read_committed` consumers останавливаются на первой открытой транзакции, поэтому зависший producer держит их, пока `transaction.timeout.ms` (60 с по умолчанию) не отменит её.
>
> **Уточняющий вопрос:** *Почему offsets идут не подряд?* Markers занимают offsets.

> [!question]- 22. Почему данные могут лежать на диске намного дольше `retention.ms`?
> Retention работает целыми segments. Segment удаляется, только когда он закрыт и его самый новый record старше `retention.ms`. Active segment не удаляется, пока не сменится.
>
> Segments сменяются по `segment.bytes` (1 GiB) или `segment.ms` (7 дней). Поэтому тихий topic с retention в один день может хранить данные за неделю и больше. Лечится уменьшением `segment.ms` или `segment.bytes` на этом topic.
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics --entity-name audit \
>   --alter --add-config retention.ms=86400000,segment.ms=3600000
> ```
>
> Другие причины: timestamps из будущего, выставленные producer, не дают segment удалиться; `retention.bytes` задаётся на partition, так что 100 GiB при 64 partitions и RF=3 допускают около 19 TiB; а на compacted topics retention не действует вовсе.
>
> Не впадайте в крайности: крошечные segments - это много файлов и memory maps.
>
> **Уточняющий вопрос:** *Как быстро освободится место после уменьшения retention?* При следующей проверке retention, по умолчанию раз в 5 минут, плюс задержка удаления файлов.

> [!question]- 23. Почему Kafka быстрая?
> Broker делает очень мало работы на каждое сообщение.
>
> - **Sequential append** в файлы segments, с чем диски справляются хорошо.
> - **OS page cache** вместо кэша в heap: нет двойного кэширования и затрат на GC, а кэш остаётся тёплым после перезапуска процесса.
> - **Zero-copy** чтение через `sendfile()`: данные идут из page cache в сеть, не заходя в JVM.
> - **Batching** на всём пути, сжатые batches хранятся и отдаются без изменений.
> - **Горизонтальное масштабирование** за счёт партиционирования.
>
> Записи не fsync-аются по одной; надёжность даёт репликация.
>
> Что ломает эти преимущества: TLS на пути fetch (данные нужно шифровать в user space, zero-copy теряется), down-conversion сообщений для старых клиентов, пережатие на broker и consumers, читающие старые данные мимо кэша и вытесняющие горячие страницы.
>
> Поэтому broker обычно получает скромный heap, около 6-8 GiB, а остальная RAM достаётся page cache.
>
> **Уточняющий вопрос:** *Поможет ли больший heap?* Обычно нет. Он отнимает память у кэша и может удлинить GC pauses.

> [!question]- 24. Что мониторить и на что алертить в кластере Kafka?
> Будить (page) при влиянии на пользователей:
>
> - `OfflinePartitionsCount > 0`: partitions недоступны.
> - `UnderMinIsrPartitionCount > 0`: записи с `acks=all` падают.
> - Сумма `ActiveControllerCount` по controllers не равна 1.
> - `UncleanLeaderElectionsPerSec > 0`: потеря данных.
> - Мало места на диске, ошибки producer, растущий lag consumer по времени.
>
> Предупреждать по опережающим признакам:
>
> - `UnderReplicatedPartitions` дольше нескольких минут, не считая плановых рестартов.
> - `IsrShrinksPerSec` стабильно выше нуля.
> - `RequestHandlerAvgIdlePercent` и `NetworkProcessorAvgIdlePercent` ниже 0.3.
> - p99 produce и fetch из `RequestMetrics`.
> - Частота rebalance и статус tasks в Connect.
>
> Включайте клиентские метрики. Зелёный дашборд brokers не покажет consumer в цикле rebalance или producer с исчерпанным буфером.
>
> Подводный камень: остановившаяся consumer group может перестать отдавать свои метрики lag, поэтому измеряйте lag и снаружи.
>
> **Уточняющий вопрос:** *Какие две команды вы выполните первыми в инциденте?* `kafka-topics.sh --describe` с `--under-replicated-partitions` и с `--unavailable-partitions`.

> [!question]- 25. Как защитить кластер Kafka?
> Четыре независимых слоя: шифрование при передаче, аутентификация, авторизация и quotas.
>
> | `security.protocol` | Шифрование | Аутентификация |
> |---|---|---|
> | `PLAINTEXT` | Нет | Нет |
> | `SSL` | Да | mTLS только при `ssl.client.auth=required` |
> | `SASL_PLAINTEXT` | Нет | SASL |
> | `SASL_SSL` | Да | SASL, обычный выбор для production |
>
> ```properties
> authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
> allow.everyone.if.no.acl.found=false
> super.users=User:admin;User:broker
> ```
>
> Защищайте также inter-broker и controller listeners. Нативного шифрования at rest в Kafka нет, поэтому используйте шифрование томов; если сами brokers не должны видеть payloads, шифруйте values в приложении, но не keys, потому что от keys зависят партиционирование и compaction.
>
> Типичная ошибка: включить TLS и считать кластер защищённым. Без аутентификации клиентов каждое соединение - это `User:ANONYMOUS`. Следите и за сроком сертификатов: сертификаты brokers часто истекают одновременно.
>
> **Уточняющий вопрос:** *Сколько стоит TLS?* Заметный CPU и меньший fetch throughput, в основном из-за потери zero-copy.

> [!question]- 26. Как работают Kafka ACLs и что нужно producer и consumer?
> ACL говорит, что principal с какого-то host разрешена или запрещена операция над ресурсом, заданным точно (literal) или по префиксу. Совпавший `Deny` всегда сильнее `Allow`.
>
> - Producer: `Write` на topic (`Describe` подразумевается).
> - Consumer: `Read` на topic **и** `Read` на group.
> - Transactional producer: дополнительно `Write` на `TransactionalId`.
> - Kafka Streams: ещё права на создание и использование internal topics с префиксом `application.id`.
>
> ```bash
> kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --add --allow-principal User:billing --consumer --topic orders --group billing-svc
>
> kafka-acls.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --add --allow-principal User:team-pay --operation Write \
>   --topic pay. --resource-pattern-type prefixed
> ```
>
> Забытое право на group - самая частая ошибка, проявляется как `GroupAuthorizationException`.
>
> Ловушка: при `allow.everyone.if.no.acl.found=true` ресурс без ACL открыт всем, а добавление первого ACL внезапно отрезает всех, кто в нём не указан.
>
> **Уточняющий вопрос:** *Что такое `super.users`?* Principals, обходящие авторизацию; список должен быть минимальным.

> [!question]- 27. Что такое Kafka Connect и как в нём обрабатывать ошибки?
> Connect - это framework для переноса данных между Kafka и внешними системами с помощью connector plugins. В distributed mode workers образуют группу, распределяют между собой tasks и хранят configs, offsets и status в трёх compacted topics. Converters отвечают за сериализацию; простые transforms могут изменять records.
>
> ```json
> "errors.tolerance": "all",
> "errors.deadletterqueue.topic.name": "dlq.orders-sink",
> "errors.deadletterqueue.context.headers.enable": "true"
> ```
>
> Dead-letter queue работает для **sink** connectors и в основном покрывает ошибки конвертации и transforms; ошибки записи в целевую систему зависят от connector. `errors.tolerance=all` без DLQ молча выбрасывает плохие records, а DLQ, за которой никто не следит, немногим лучше.
>
> Следите за статусом tasks, а не только connector: connector может быть `RUNNING` с task в `FAILED`:
>
> ```bash
> curl -s http://connect:8083/connectors/orders-sink/status
> curl -s -X POST 'http://connect:8083/connectors/orders-sink/restart?includeTasks=true&onlyFailed=true'
> ```
>
> Мониторьте также lag группы `connect-<name>`.
>
> **Уточняющий вопрос:** *Что ограничивает параллелизм sink?* `tasks.max` и число входных partitions.

> [!question]- 28. Как управлять схемами и совместимостью?
> Для brokers payload - это байты. Контракты обеспечивают serializers и внешний schema registry: producer пишет ID схемы в каждом сообщении, а consumers получают и кэшируют схему.
>
> | Режим | Смысл | Обновлять первыми |
> |---|---|---|
> | `BACKWARD` | Новая схема читает старые данные | Consumers |
> | `FORWARD` | Старая схема читает новые данные | Producers |
> | `FULL` | И то и другое | Любых |
> | `*_TRANSITIVE` | Проверка против всех версий, а не только последней | Как выше |
>
> В Avro безопасны добавление поля с default и удаление поля с default. В Protobuf никогда не переиспользуйте номера полей.
>
> В production ставьте `auto.register.schemas=false` и проверяйте совместимость в CI, чтобы приложение не могло случайно опубликовать новую схему. Registry делайте высокодоступным и берегите его topic `_schemas`.
>
> Подводный камень: hard delete схемы, на которую ещё ссылаются хранящиеся records, делает их нечитаемыми при replay. Для compacted topics рассмотрите transitive-режимы, потому что очень старые records живут долго.
>
> **Уточняющий вопрос:** *Изменение всё равно несовместимо?* Публиковать в новый версионированный topic и мигрировать.

## Глубже

> [!question]- 29. Как метаданные хранятся и распространяются в KRaft?
> Все метаданные - это последовательность records в `__cluster_metadata`, log из одной partition, реплицируемый по Raft. Records описывают topics, изменения partitions, регистрации brokers, configs, ACLs и так далее.
>
> Active controller - это Raft leader и единственный, кто пишет. Остальные voters применяют log как hot standby. Brokers - observers: они читают log и применяют его, не участвуя в голосовании.
>
> Чтобы log не рос бесконечно, узлы пишут snapshots материализованного состояния и обрезают старые segments. Новый или отставший узел загружает snapshot и проигрывает хвост.
>
> ```bash
> kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status
> kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --replication
> kafka-dump-log.sh --cluster-metadata-decoder --files <metadata-log-segment>
> ```
>
> Brokers регистрируются и стартуют в состоянии **fenced**; unfenced они становятся только догнав метаданные, поэтому «холодный» broker не получает leadership.
>
> Держите `metadata.log.dir` на надёжном томе, а кворум - в пределах одного региона, разнесённым по зонам.
>
> **Уточняющий вопрос:** *Что лежит в `meta.properties`?* Cluster ID и node ID; при несовпадении cluster ID узел не стартует.

> [!question]- 30. Почему failover controller в KRaft настолько быстрее?
> Потому что новому controller не нужно ничего загружать.
>
> В ZooKeeper mode шаги были такие: обнаружить потерю ZK session, выбрать controller, прочитать из ZooKeeper состояние каждого topic и partition, перестроить кэш и разослать это состояние brokers. Загрузка и рассылка растут с числом partitions, поэтому на больших кластерах это могло занимать минуту и больше.
>
> В KRaft standby controllers всё это время применяли тот же log. После Raft election, занимающего несколько секунд или меньше в зависимости от таймаутов, новый leader готов. Brokers продолжают читать log и получают только изменения.
>
> Это также удешевляет перезапуски brokers, поскольку broker продолжает с последнего metadata offset, и поднимает практический потолок по partitions.
>
> Две оговорки. Число partitions на broker всё равно ограничено file handles, memory maps, page cache и репликацией. И быстрый failover метаданных - не то же самое, что восстановление клиентов: клиенты обновляют metadata, когда запрос падает.
>
> **Уточняющий вопрос:** *Какой таймаут определяет обнаружение?* `controller.quorum.fetch.timeout.ms`, по умолчанию 2 с. Слишком низкий на медленной сети вызывает постоянные перевыборы.

> [!question]- 31. Что происходит, если кворум controllers теряет большинство?
> Метаданные замораживаются. Brokers продолжают обслуживать produce и fetch для существующих leaders на основе последних метаданных, но ничего нельзя изменить.
>
> - Нет leader elections: если broker умрёт сейчас, его partitions останутся недоступны.
> - Нет изменений ISR: если откажет follower живого leader, leader не сможет сжать ISR, и записи с `acks=all` в эту partition встанут.
> - Нет изменений topics, configs, ACL, нет reassignment.
> - Перезапущенные brokers не могут вернуться.
>
> То есть это не мгновенный outage, но кластер не может себя лечить. Считайте это инцидентом высшей критичности.
>
> Обнаруживается через `describe --status` (нет leader или таймаут команды) и `ActiveControllerCount`. Если brokers не отвечают, спрашивайте controllers напрямую через `--bootstrap-controller`.
>
> Восстановление: вернуть упавших voters с нетронутыми metadata directories. Это чистый путь. Принудительное пересоздание кворума - крайняя мера, способная потерять committed metadata, поэтому следуйте процедуре именно для вашей версии и сначала сделайте копию metadata directories. Никогда не форматируйте с новым cluster ID.
>
> **Уточняющий вопрос:** *Почему не четыре controllers?* Большинство - три, так что выдерживается всё равно один отказ.

> [!question]- 32. Как проходит миграция с ZooKeeper на KRaft?
> Она выполняется на релизе 3.x, поддерживающем оба режима (последний - 3.9), с выделенными controllers.
>
> 1. Развернуть кворум KRaft controllers с `zookeeper.metadata.migration.enable=true` и подключением к ZK.
> 2. Прокатить brokers с флагом миграции и настройками кворума, всё ещё в ZK mode.
> 3. Controller копирует метаданные из ZK и переходит в dual-write: главный KRaft, но пишет и обратно в ZK.
> 4. Прокатить brokers в KRaft mode (`process.roles=broker`), убрав настройки ZK.
> 5. Финализировать: убрать флаг миграции с controllers.
> 6. Вывести ZooKeeper из эксплуатации.
>
> Откат возможен до финализации, аккуратно и в обратном порядке. После шага 5 пути назад нет.
>
> Предусловия: controllers не должны быть combined-узлами, у всех brokers должна быть поддерживаемая версия inter-broker protocol, и на каждом broker должна быть включена миграция, иначе копирование не начнётся. Проверьте feature gaps своей версии; инструменты, читающие или пишущие ZooKeeper напрямую, нужно заменить.
>
> **Уточняющий вопрос:** *Что проверить перед финализацией?* Состояние миграции - завершена, нет under-replicated partitions, клиенты и инструменты работают, прошёл период наблюдения.

> [!question]- 33. Что такое leader epoch и зачем он нужен?
> Leader epoch - это счётчик, растущий при каждой смене leader у partition. Каждый batch помечается им, а реплики хранят короткую историю «epoch - начальный offset».
>
> Когда follower перезапускается или видит нового leader, он спрашивает у leader, где закончился его последний epoch, и обрезает свой log до этой точки, прежде чем снова делать fetch.
>
> Старый подход обрезал log до собственного high watermark follower. Поскольку high watermark follower отстаёт от leader, неудачная по времени пара отказов могла обрезать committed data или оставить две реплики с разными records на одном offset. Epochs закрывают эту дыру.
>
> Epochs также дают fencing: запросы с устаревшим epoch отклоняются, и старый leader, оказавшийся отрезанным, не может продолжать действовать как leader. Возвращается `NOT_LEADER_OR_FOLLOWER` или ошибка fencing, и клиенты обновляют metadata.
>
> Consumers тоже используют epochs, чтобы обнаружить обрезание после unclean election, а не молча читать другие данные на том же offset.
>
> **Уточняющий вопрос:** *Могут ли всё же потеряться подтверждённые данные?* Да: unclean election, `acks=1` или одновременная потеря несброшенного page cache всеми репликами.

> [!question]- 34. Как log compaction устроен внутри?
> Log состоит из чистой части, уже компактированной, и грязной, ещё нет. Active segment никогда не компактируется.
>
> Cleaner thread выбирает partition с самым высоким dirty ratio выше `min.cleanable.dirty.ratio` (0.5) или превысившую `max.compaction.lag.ms` и делает два прохода:
>
> 1. Сканирует грязную часть и строит map «хэш ключа - последний offset».
> 2. Переписывает segments с начала log, выбрасывая records, перекрытые более поздним offset, и подменяет файлы.
>
> Offsets сохраняются, поэтому в compacted log есть пропуски.
>
> Эксплуатационные моменты:
>
> - Map живёт в `log.cleaner.dedupe.buffer.size` (128 MB на все cleaner threads, около 24 байт на ключ). Если мал, за проход делается лишь часть работы.
> - Для очистки нужно временное место на диске.
> - Если cleaner thread умирает, broker продолжает работать, а диски заполняются. Следите за `max-dirty-percent` и `time-since-last-run-ms`.
> - Records должны иметь ключи; compacted topic отклоняет records без ключа.
>
> **Уточняющий вопрос:** *В любой момент на ключ только одно значение?* Нет. Compaction гарантирует лишь сохранение последнего; consumers всё равно должны обрабатывать дубликаты.

> [!question]- 35. Как работают tombstones и зачем нужен `delete.retention.ms`?
> Tombstone - это record с ключом и null value. Compaction сначала удаляет старые значения и оставляет tombstone. Позже, после `delete.retention.ms` (24 ч), следующий проход удаляет и сам tombstone.
>
> Задержка нужна consumers. Если бы tombstone исчезал сразу, отставший consumer никогда не узнал бы об удалении и вечно хранил бы старое значение в локальном состоянии. Поэтому `delete.retention.ms` должен быть больше самого длинного ожидаемого простоя consumer или полного перестроения.
>
> Отсчёт начинается не с момента записи tombstone, а когда cleaner впервые его обработает. На тихом topic это может случиться гораздо позже.
>
> Для дедлайна удаления, например по требованию приватности, нужны ещё `max.compaction.lag.ms` и достаточно маленький `segment.ms`, чтобы очистка действительно произошла. Копии в нижестоящих системах и бэкапах требуют отдельной обработки.
>
> **Уточняющий вопрос:** *Что меняет `compact,delete`?* Segments старше `retention.ms` удаляются, даже если в них единственное значение ключа, поэтому никогда не применяйте это к topic-источнику истины.

> [!question]- 36. Что такое tiered storage?
> Tiered storage (KIP-405, production-ready в 3.9) держит свежие segments на дисках brokers и копирует закрытые в удалённое хранилище, например object store. Consumers читают свежие данные локально, а старые offsets подтягиваются через broker из удалённого уровня.
>
> ```properties
> # broker
> remote.log.storage.system.enable=true
> remote.log.storage.manager.class.name=<plugin class>
> # topic
> remote.storage.enable=true
> local.retention.ms=86400000
> retention.ms=2592000000
> ```
>
> Плюсы: локальный диск рассчитывается на короткое окно, умноженное на RF, длинный retention больше не требует новых brokers, а замена broker или reassignment переносят гораздо меньше данных.
>
> Ограничения: Apache Kafka даёт framework, а storage plugin нужно поставить самому; compacted topics не поддерживаются; чтение старых данных медленнее и зависит от удалённого хранилища; нужно мониторить отставание копирования и remote-ошибки. Если upload не проходит, локальные segments нельзя удалить, и диски заполняются.
>
> **Уточняющий вопрос:** *Это бэкап?* Нет. Удаления и retention действуют и на удалённые данные.

> [!question]- 37. p99 latency на produce высокая. Как разложить её на стороне broker?
> Использовать разбивку `RequestMetrics` для `request=Produce`:
>
> | Компонент | Высокое значение указывает на |
> |---|---|
> | `RequestQueueTimeMs` | Перегруженные I/O threads |
> | `LocalTimeMs` | Медленный диск или стопоры writeback |
> | `RemoteTimeMs` | Ожидание followers при `acks=all` |
> | `ThrottleTimeMs` | Client quota |
> | `ResponseQueueTimeMs` | Занятые network threads |
> | `ResponseSendTimeMs` | Медленная сеть или клиент |
>
> Исправление зависит от доминирующей части. Queue time: увеличить `num.io.threads` или, лучше, сократить число запросов batching-ом. Local time: проверить `await` диска, настройки dirty pages и конфиги принудительного flush. Remote time: найти медленный follower, подумать про `num.replica.fetchers`, проверить сеть.
>
> Добавление I/O threads, когда проблема в диске, только ухудшает ситуацию.
>
> Подводный камень: при переходе на `acks=1` `RemoteTimeMs` исчезает, но отставание followers остаётся, а надёжность вы отдали.
>
> **Уточняющий вопрос:** *На broker всё хорошо, а клиент видит задержку?* Смотрите batching клиента и `record-queue-time-avg`, GC pauses в клиенте и сетевой путь.

> [!question]- 38. Как работает partition reassignment и зачем его throttle-ить?
> Reassignment сначала добавляет новые реплики, поэтому набор реплик временно равен объединению старого и нового. Они копируют весь хранящийся log с leader, входят в ISR, и только потом старые реплики удаляются. Процесс асинхронный и может занимать часы.
>
> ```bash
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file plan.json --execute --throttle 50000000
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file plan.json --verify
> ```
>
> Без throttle копирование конкурирует с живым трафиком и обычной репликацией и может вызвать сжатие ISR и отказы записи. Throttle действует на каждый broker, поэтому суммарный трафик выше. Слишком низкий throttle означает, что новая реплика никогда не догонит входящую запись.
>
> `--verify` также снимает throttle; если его пропустить, ограничение останется и замедлит будущее восстановление.
>
> И ещё: сохраните текущее назначение для отката, проверьте результат `--generate`, потому что он может переносить гораздо больше нужного, дробите работу на батчи и учитывайте временный расход диска.
>
> **Уточняющий вопрос:** *Как остановить?* `--cancel`, он возвращает прежний набор реплик.

> [!question]- 39. Что даёт rack awareness и что такое follower fetching?
> Если `broker.rack` равен availability zone, Kafka при назначении разносит реплики каждой partition по зонам. При трёх зонах и RF=3 потеря одной зоны стоит не больше одной реплики на partition.
>
> Это действует в момент назначения. Включение на существующем кластере не переносит уже имеющиеся реплики, а написанный вручную reassignment plan никто за вас не проверит. Поэтому периодически проводите аудит размещения.
>
> Follower fetching позволяет consumers читать с реплики в своей зоне, что снижает стоимость cross-zone трафика:
>
> ```properties
> # broker
> broker.rack=az-a
> replica.selector.class=org.apache.kafka.common.replica.RackAwareReplicaSelector
> # consumer
> client.rack=az-a
> ```
>
> Follower отдаёт данные только до известного ему high watermark, поэтому появляется небольшая дополнительная задержка. Producers по-прежнему пишут в leader, и трафик репликации всё так же пересекает зоны.
>
> **Уточняющий вопрос:** *Можно ли растянуть один кластер Kafka между регионами?* Только при низкой стабильной задержке и аккуратном размещении кворума. Для удалённых регионов - отдельные кластеры с асинхронным mirroring.

> [!question]- 40. Как Kafka Streams распараллеливает работу?
> Topology делится на sub-topologies, и каждая получает по одной task на входную partition. Tasks распределяются по stream threads всех инстансов с общим `application.id`, который одновременно является ID consumer group.
>
> При 12 partitions и одной sub-topology будет 12 tasks. Три инстанса по два threads дают шесть threads, по две tasks на thread. Threads сверх числа tasks простаивают. Tasks на одном thread обрабатываются в одном цикле, поэтому одна медленная или горячая task задерживает соседей.
>
> Операция, меняющая ключ, например `selectKey` или `groupBy`, с последующей агрегацией или join создаёт внутренний **repartition topic**. Это ещё один круг через brokers и часто самая большая скрытая цена. Если ключ уже правильный, используйте `groupByKey()`.
>
> ```java
> System.out.println(builder.build().describe());
> ```
>
> Проверяйте этот вывод перед деплоем: имена internal topics и stores фактически входят в контракт обновления, поэтому именуйте операторы явно.
>
> **Уточняющий вопрос:** *Что будет, если изменить `application.id`?* Это станет новым приложением с пустым состоянием, а старые internal topics останутся.

> [!question]- 41. Как хранится и восстанавливается состояние в Kafka Streams?
> Stateful-операторы держат локальный store, обычно RocksDB в `state.dir`, и пишут каждое изменение в compacted **changelog topic**. Changelog - источник истины; локальный store можно восстановить из него.
>
> При failover без локального состояния новый владелец проигрывает changelog до начала обработки этой task, что для больших stores занимает минуты. Чтобы сократить:
>
> - `num.standby.replicas=1` держит тёплую копию на другом инстансе.
> - Держите `state.dir` на персистентном хранилище, а не в default под `/tmp`.
> - Используйте static membership, чтобы не переносить tasks при рестартах.
>
> Память RocksDB - off-heap и растёт с числом stores и tasks, поэтому контейнеры получают OOM kill даже при разумном `-Xmx`. Ограничьте её через `RocksDBConfigSetter` с общими block cache и write buffer manager.
>
> Standbys стоят дополнительного диска и fetch-трафика changelog.
>
> Подводный камень: закрытие инстанса Streams по умолчанию не выводит его из consumer group, поэтому tasks могут ждать session timeout перед переездом.
>
> **Уточняющий вопрос:** *Зачем record cache?* Он дедуплицирует обновления по ключу перед отправкой дальше, поэтому промежуточных результатов видно меньше.

> [!question]- 42. Объясните KStream, KTable, GlobalKTable, co-partitioning и windows.
> - **KStream**: каждый record - независимое событие.
> - **KTable**: последнее значение на ключ; null удаляет. Партиционирована по tasks.
> - **GlobalKTable**: полная копия на каждом инстансе, годится только для небольших справочников.
>
> Join stream-stream, stream-table и table-table по primary key требуют **co-partitioned** входов: одинаковое число partitions и одинаковое партиционирование ключа. Разное число partitions даёт ошибку при старте; разные partitioners - молча пропущенные совпадения. Для join с GlobalKTable и foreign-key join таблиц этого требования нет.
>
> Join stream-table запускается только records из stream и смотрит в таблицу в её текущем состоянии (versioned stores умеют lookup по timestamp), поэтому replay может дать другой результат.
>
> Windows: **tumbling** (фиксированные, без пересечения), **hopping** (пересекающиеся, умножают записи), **sliding** (по разнице во времени между records), **session** (по паузе неактивности). Join stream-stream требует window.
>
> Records, пришедшие после конца окна плюс **grace**, отбрасываются. Следите за `dropped-records-total`, потому что ничего не падает.
>
> **Уточняющий вопрос:** *Какое время используется?* Event time из timestamp record, если topic или extractor не задают иное.

> [!question]- 43. Что делает `exactly_once_v2` в Kafka Streams?
> Он помещает весь цикл в одну транзакцию Kafka: обновления changelog, выходные records и входные offsets. Либо коммитится всё, либо ничего, поэтому падение не приводит к двойному подсчёту.
>
> ```properties
> processing.guarantee=exactly_once_v2
> # commit interval по умолчанию становится 100 ms
> commit.interval.ms=100
> ```
>
> v2 использует один producer на stream thread вместо одного на task, что масштабируется намного лучше первой версии. Нужны brokers 2.5 или новее и здоровый topic `__transaction_state` (RF=3, min ISR 2). Downstream consumers должны использовать `read_committed`.
>
> Цена: частые commits добавляют запись markers и нагрузку на coordinator, а downstream видит результат только после commit. Увеличение `commit.interval.ms` меняет задержку на throughput.
>
> После нештатного падения под EOS task может быть вынуждена стереть и восстановить локальное состояние, поэтому standbys становятся ещё важнее.
>
> Ограничение: внешние побочные эффекты, например вызов API из processor, не покрываются.
>
> **Уточняющий вопрос:** *Включён ли по умолчанию?* Нет, default - `at_least_once`.

> [!question]- 44. Как работает MirrorMaker 2 и зачем нужна трансляция offsets?
> MM2 построен на Kafka Connect и состоит из трёх connectors: **Source** копирует данные, конфиги topics и topic ACLs; **Checkpoint** транслирует offsets consumer groups; **Heartbeat** шлёт records для проверки живости и lag.
>
> Репликация асинхронна, и offsets в целевом кластере отличаются от исходных: целевой log мог начаться позже, а retention, compaction, transaction markers и retries сдвигают позиции. Разница не является константой.
>
> MM2 записывает пары offsets в topic offset-syncs, и checkpoint connector по ним пишет транслированные group offsets в `<source>.checkpoints.internal`. Трансляция консервативна: consumers продолжают с истинной позиции или раньше, поэтому получаются дубликаты, а не пропуски.
>
> ```properties
> emit.checkpoints.enabled=true
> sync.group.offsets.enabled=true
> offset-syncs.topic.location=target
> ```
>
> `sync.group.offsets.enabled` по умолчанию false, поэтому без него ничего не применяется к `__consumer_offsets` целевого кластера. Обновляются только группы, неактивные на target. Храните offset syncs на target, чтобы они пережили потерю source.
>
> **Уточняющий вопрос:** *Где запускать MM2?* Желательно рядом с target: читать удалённо, писать локально.

> [!question]- 45. Сравните active-passive и active-active, а также replication policies.
> | | Active-passive | Active-active |
> |---|---|---|
> | Записи | Один кластер | Оба |
> | Конфликты | Нет | Ваша ответственность |
> | Failover | Перенаправить клиентов и offsets | Producers меняют регион; состояние consumers сложнее |
> | RPO | Replication lag | Replication lag |
>
> `DefaultReplicationPolicy` переименовывает topics с alias источника (`dc1.orders`). Этот префикс предотвращает циклы репликации и делает active-active возможным. Consumers должны подписываться на оба, например `(dc1\.)?orders`.
>
> `IdentityReplicationPolicy` сохраняет имена, что упрощает failover, но безопасна только при односторонней репликации.
>
> Active-active не даёт глобального порядка. Закрепляйте каждый ключ за одним домашним регионом или проектируйте records так, чтобы их можно было безопасно сливать.
>
> **Stretched cluster** на три зоны даёт синхронную репликацию и RPO 0 при отказе зоны, но не защищает от потери региона, ошибки оператора или портящего данные producer.
>
> Постоянно алертите на end-to-end latency MM2; при проблемах с WAN ваш реальный RPO - это backlog.
>
> **Уточняющий вопрос:** *Почему failback сложен?* У каждой стороны могут быть records, которых нет у другой, поэтому нужна сверка, а не просто разворот потока.

> [!question]- 46. Сравните SASL mechanisms и объясните mTLS principals.
> | Mechanism | Учётные данные | Замечания |
> |---|---|---|
> | `PLAIN` | Username и password | Передаются как есть, TLS обязателен; файловое хранилище по умолчанию требует рестартов |
> | `SCRAM-SHA-256/512` | Salted hashes в метаданных кластера | Пользователи добавляются на лету; хорош без identity provider |
> | `GSSAPI` | Kerberos | Подходит инфраструктуре с AD; зависимость от KDC и часов |
> | `OAUTHBEARER` | OIDC tokens | Короткоживущие, централизованные identity; зависимость от provider |
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9094 --command-config admin.properties \
>   --alter --entity-type users --entity-name orders-svc \
>   --add-config 'SCRAM-SHA-512=[password=<secret>]'
> ```
>
> В KRaft первый inter-broker SCRAM-пользователь заводится через `kafka-storage.sh format --add-scram`.
>
> При mTLS principal по умолчанию - это полный subject DN сертификата. Отображайте его в нечто стабильное, иначе перевыпущенный сертификат с изменённым полем сломает ACL:
>
> ```properties
> ssl.principal.mapping.rules=RULE:^CN=([^,]+).*$/$1/,DEFAULT
> ```
>
> Правила применяются по порядку. Сертификатам нужны SANs для проверки hostname; не отключайте `ssl.endpoint.identification.algorithm`.
>
> **Уточняющий вопрос:** *Как убедиться, какой principal получился?* Посмотреть authorizer log.

> [!question]- 47. Как работают quotas?
> Quotas ограничивают, сколько может использовать user или client ID, чтобы сдерживать шумных соседей.
>
> | Quota | Что ограничивает |
> |---|---|
> | `producer_byte_rate` | Байты produce в секунду |
> | `consumer_byte_rate` | Байты fetch в секунду |
> | `request_percentage` | Время на network и I/O threads |
> | `controller_mutation_rate` | Темп создания и удаления topics и partitions |
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --alter \
>   --entity-type users --entity-name batch-loader \
>   --add-config 'producer_byte_rate=20971520,request_percentage=200'
> ```
>
> Byte quotas действуют **на broker**, поэтому quota 20 MB/s на шести brokers допускает до 120 MB/s при распределённой нагрузке. `request_percentage=100` - это время одного thread, а не весь broker.
>
> Quota применяется задержкой клиента, а не ошибками. Поэтому приложение под throttling просто выглядит медленным; проверяйте `produce-throttle-time-avg` и `fetch-throttle-time-avg`.
>
> Request quotas важны, потому что клиент, засыпающий broker мелкими запросами, перегружает его при малой полосе.
>
> **Уточняющий вопрос:** *Задавать default?* Да, через `--entity-default`, чтобы неизвестные клиенты были ограничены.

## Сценарии

> [!question]- 48. Consumer lag продолжает расти. Ваши действия.
> Сначала понять, проблема в кластере или в приложении: under-replicated и unavailable partitions. Затем посмотреть на группу:
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group ledger
> kafka-consumer-groups.sh --bootstrap-server k1:9092 --describe --group ledger --state
> ```
>
> Читаем картину:
>
> - **Lag на всех partitions**: не хватает мощности или тормозит зависимость. Проверить время обработки, CPU, latency downstream и не вырос ли produce rate.
> - **Lag на одной partition**: hot key, медленный broker или один застрявший инстанс. Посмотреть выборку ключей и кто из участников её держит.
> - **Нет consumer ID**: участники пропали или группа делает rebalance.
> - **Offset застыл**: poison record, deadlock или открытая транзакция.
>
> Снять дважды, чтобы понять, растёт lag или рассасывается.
>
> Исправления: добавлять consumers только до числа partitions; ускорять или батчить запись в downstream; обрабатывать параллельно по ключам; менять ключ партиционирования при перекосе; отправлять poison records в dead-letter. Partitions добавлять только подумав о порядке по ключу.
>
> Проверить и retention: если lag по времени приближается к `retention.ms`, данные вот-вот потеряются, так что сначала увеличьте retention.
>
> Профилактика: алерты на lag по времени и его тренд.

> [!question]- 49. Consumer group делает rebalance каждые несколько минут и перечитывает одни и те же records. Что не так?
> Классическая причина - участник превышает `max.poll.interval.ms`: его удаляют, partitions переезжают, его commit падает с `CommitFailedException`, а новый владелец перечитывает batch.
>
> Проверяем по порядку:
>
> 1. `--describe --state` показывает, стабильна ли группа и какой assignor она использует.
> 2. Логи consumer и coordinator: какой участник уходит и почему.
> 3. Всегда один и тот же участник? Тогда смотрим его partition: перекос или медленный record.
> 4. Перезапуски pods, OOM kill, liveness probes, долгие GC pauses.
>
> Пример: 500 records по 700 ms - это 350 с, больше лимита 300 с.
>
> Исправляем по порядку:
>
> ```properties
> max.poll.records=100
> partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
> group.instance.id=${POD_NAME}
> ```
>
> Уменьшение `max.poll.records` прекращает eviction. Cooperative assignment и static membership уменьшают радиус поражения; смену assignor для eager-only группы катите в два шага.
>
> Не повторяйте неудавшийся commit: partition уже не ваша. Делайте обработку идемпотентной, чтобы повторы были безвредны.
>
> Профилактика: таймауты на downstream-вызовы, мониторинг poll interval и частоты rebalance.

> [!question]- 50. Пришёл алерт об under-replicated partitions. Что делаете?
> URP значит, что часть followers вне ISR: обслуживание идёт, но избыточность меньше. Проверьте, нет ли также partitions ниже min ISR или offline - это намного срочнее.
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --under-replicated-partitions
> kafka-topics.sh --bootstrap-server k1:9092 --describe --under-min-isr-partitions
> ```
>
> Ищем закономерность, сравнивая `Replicas` и `Isr`:
>
> - **Везде не хватает одного broker**: он упал или болеет. Проверить процесс, логи, диск, GC, сеть.
> - **Разбросано по brokers**: перегрузка, насыщение сети или reassignment без throttle.
> - **ISR постоянно сжимается и расширяется**: периодические стопоры, GC, один медленный диск, всплески трафика.
>
> В строках лога о сжатии ISR сообщение пишет leader, но проблема у реплики, указанной как out of sync.
>
> Исключите плановые работы: rolling restart или reassignment.
>
> Устраните причину и дождитесь URP = 0, затем при перекосе leadership запустите preferred leader election. Не перезапускайте другие brokers, пока URP не нулевой.
>
> Профилактика: запас мощности, reassignment с throttle, алерты на частоту сжатия ISR. Увеличение `replica.lag.time.max.ms` лишь прячет реальную проблему.

> [!question]- 51. После пропажи нескольких brokers partitions ушли в offline. Как реагируете?
> Offline значит без leader: producers и consumers этих partitions получают ошибки. Это инцидент.
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --unavailable-partitions
> ```
>
> 1. Выписать реплики offline partitions и сопоставить с пропавшими brokers и их racks.
> 2. Проверить кворум controllers: без него выборов не будет, даже если хорошие реплики есть.
> 3. Выяснить, почему brokers пропали: отказ зоны, полный диск, неудачная раскатка конфигурации, истёкший сертификат.
>
> Решение без потерь - вернуть broker, который был в ISR, вместе с его диском. Reassignment не поможет, если ни у одной живой реплики нет данных.
>
> Unclean election возможен, только если жива хоть какая-то out-of-sync реплика, и он теряет данные. Это бизнес-решение вместе с владельцем данных с заранее согласованным дедлайном. Если есть mirror-кластер, failover может быть лучше.
>
> Потом выяснить, почему все реплики оказались в одном failure domain: нет `broker.rack`, ручной reassignment или topics, созданные во время недоступности зоны. Проверить размещение всех topics и исправить reassignment с throttle.
>
> Алерт: `OfflinePartitionsCount > 0` будит немедленно.

> [!question]- 52. Во время rolling restart producers получают `NotEnoughReplicasException`. Почему?
> У partition оказалось меньше in-sync replicas, чем `min.insync.replicas`, пока broker был недоступен.
>
> Две обычные причины:
>
> - **Конфигурация**: `min.insync.replicas` равен replication factor, или у topic RF=2 при min ISR 2. Любой одиночный рестарт блокирует запись.
> - **Процедура**: следующий broker перезапустили раньше, чем предыдущий вернулся в ISR.
>
> Диагностика:
>
> ```bash
> kafka-topics.sh --bootstrap-server k1:9092 --describe --topic orders
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics \
>   --entity-name orders --describe
> ```
>
> Исправление: RF=3 и min ISR 2. Остановить раскатку, пока реплики не догонят. Ошибка retriable, поэтому producers с разумным `delivery.timeout.ms` переживают короткие разрывы.
>
> Безопасный rolling restart:
>
> 1. Убедиться, что нет under-replicated и offline partitions.
> 2. Перезапустить один broker с controlled shutdown.
> 3. Дождаться нуля under-replicated partitions.
> 4. Повторить, затем запустить preferred leader election.
>
> Не снижайте min ISR до 1 по привычке: это молча жертвует надёжностью.

> [!question]- 53. Producer сообщает о `TimeoutException`. Как диагностируете?
> Сначала прочитать текст сообщения, потому что таймауты бывают разные.
>
> - "Expiring N record(s) ... since batch creation": не получено подтверждение в пределах `delivery.timeout.ms`.
> - "Failed to allocate memory within max blocking time": `buffer.memory` заполнен.
> - "Topic not present in metadata": topic отсутствует, нет прав или нет связи.
>
> Затем проверить:
>
> 1. Здоровье кластера: offline, under-min-ISR, under-replicated partitions.
> 2. Связность до каждого advertised-адреса broker, а также ошибки TLS и SASL.
> 3. Это одна partition или broker? Тогда дело в конкретном leader.
> 4. Метрики producer: `buffer-available-bytes`, `record-queue-time-avg`, `request-latency-avg`, `produce-throttle-time-avg`.
> 5. Разбивку времени запроса на broker.
>
> Исправлять корень: broker или сеть, ISR, quota или реальную нехватку мощности. Лучший batching и сжатие часто возвращают запас.
>
> Увеличение `buffer.memory` или таймаутов гасит короткие всплески, но лишь откладывает отказ, если нагрузка постоянно выше того, что принимает кластер.
>
> Профилактика: обрабатывать ошибки в callback, алертить на `record-error-rate` и решить, что делает приложение при недоступности Kafka, например outbox или load shedding.

> [!question]- 54. Диск broker почти заполнен. Что делаете?
> Действовать до заполнения: полный log directory уходит в offline и может утянуть за собой broker.
>
> ```bash
> df -h /var/lib/kafka
> kafka-log-dirs.sh --bootstrap-server k1:9092 --describe --broker-list 3
> ```
>
> Найти самые большие topics и причину: рост трафика, изменение retention, перекос размещения, умерший cleaner на compacted topics, незавершённый reassignment или сбой upload в tiered storage.
>
> Самое безопасное быстрое облегчение для `delete` topics - сократить retention, подтвердив у владельца, что данные consumers не нужны:
>
> ```bash
> kafka-configs.sh --bootstrap-server k1:9092 --entity-type topics \
>   --entity-name clickstream --alter --add-config retention.ms=21600000
> ```
>
> Применится при следующей проверке retention, потом настройку нужно вернуть. Для compact-only topics это ничего не даёт.
>
> Альтернативы: расширить том или перенести partitions между дисками или brokers, помня, что переносу нужны временное место и время.
>
> Никогда не удаляйте файлы segments руками под работающим broker.
>
> Профилактика: ранние алерты на свободное место и темп роста, явный retention, запас на отказ одного broker.

> [!question]- 55. Как безопасно вывести broker из кластера?
> Сначала убрать с него все реплики; простая остановка оставит partitions under-replicated навсегда.
>
> 1. Pre-check: нет under-replicated и offline partitions, не идёт reassignment, у остающихся brokers есть запас по диску и сети.
> 2. Убедиться, что число brokers всё ещё удовлетворяет RF и распределению по racks.
> 3. Составить план по **всем** topics на этом broker, включая внутренние вроде `__consumer_offsets`. Переносить только затронутые реплики. Сохранить текущее назначение для отката.
> 4. Выполнять батчами с throttle.
>
> ```bash
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file batch1.json --execute --throttle 50000000
> kafka-reassign-partitions.sh --bootstrap-server k1:9092 \
>   --reassignment-json-file batch1.json --verify
> ```
>
> 5. Следить за produce latency, ISR и consumer lag.
> 6. Убедиться, что на broker нет partitions, затем остановить его.
> 7. В KRaft отменить регистрацию:
>
> ```bash
> kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6
> ```
>
> 8. Запустить preferred leader election и убрать broker из мониторинга и клиентских конфигов.
>
> Добавление broker - обратная операция: он не получает существующие partitions, пока вы их не переназначите.

> [!question]- 56. Нужно поднять producer throughput в несколько раз. Как подходите?
> Сначала измерить и найти узкое место, а уже потом добавлять brokers.
>
> ```bash
> kafka-producer-perf-test.sh --topic perf-test --num-records 5000000 \
>   --payload-file sample.txt --throughput -1 \
>   --producer-props bootstrap.servers=k1:9092 acks=all linger.ms=20 batch.size=262144   # 4.2+: --command-property
> ```
>
> Проверить records на запрос, idle ratios потоков broker, разбивку времени запроса, загрузку диска и сети и перекос по partitions.
>
> Затем по порядку:
>
> 1. **Batching**: больший `batch.size` и немного `linger.ms`. Крошечные запросы - самое частое ограничение.
> 2. **Compression**: lz4 или zstd, это сокращает и репликацию, и хранение.
> 3. **Partitions и keys**: достаточно leaders, распределённых по brokers, без hot key.
> 4. **Broker**: `num.io.threads`, `num.network.threads`, `num.replica.fetchers` по метрикам.
> 5. **OS**: `vm.swappiness=1`, dirty page ratios, `noatime`, XFS, лимиты файлов и maps.
> 6. **Scale out**, затем reassignment partitions.
>
> Менять по одному параметру и не трогать настройки надёжности, чтобы сравнение было честным. Тестировать и с работающими consumers, и с одним выключенным broker.
>
> Профилактика: планировать мощность по измеренным лимитам broker с запасом.

> [!question]- 57. Как без downtime перевести PLAINTEXT-кластер на SASL_SSL с ACL?
> Держать старые и новые listeners параллельно.
>
> 1. Добавить listener `SASL_SSL` рядом с `PLAINTEXT` через rolling restart. Включить сертификаты и SASL-конфигурацию broker.
> 2. Создать пользователей и собрать список topics и groups каждого клиента.
> 3. Включить authorizer в мягком режиме: `allow.everyone.if.no.acl.found=true`, временно добавив `User:ANONYMOUS` в super users, чтобы plaintext-клиенты продолжали работать.
> 4. Добавить ACL. Осторожно: как только у ресурса появился ACL, аутентифицированным пользователям, не указанным в нём, **отказывают**, поэтому добавляйте права всем пользователям ресурса разом.
> 5. Переводить клиентов по командам и следить за соединениями на старом порту.
> 6. Перевести inter-broker (и controller) трафик на защищённые listeners ещё одной раскаткой.
> 7. Когда измеренное число соединений на старом порту равно нулю, убрать `PLAINTEXT`, удалить `ANONYMOUS` из super users и выставить `allow.everyone.if.no.acl.found=false`.
>
> Все шаги обратимы до последнего. Последний открывайте по измерению, а не по дате. Перед отключением fallback проверьте, что у каждого живого principal есть явные ACL, включая brokers, Connect, Streams и админские инструменты.
>
> Никогда не добавляйте listener и не переключайте на него inter-broker трафик в одной раскатке.

> [!question]- 58. Основной датацентр потерян. Как делаете failover с MirrorMaker 2?
> Это должен быть отрепетированный runbook.
>
> 1. Объявить инцидент и принять решение о failover; это решение часто самая долгая часть RTO.
> 2. **Fence** основного кластера, чтобы частично ожившая площадка не принимала записи и не расколола данные.
> 3. Зафиксировать последние значения replication lag и heartbeat timestamps: это оценка RPO.
> 4. Проверить транслированные group offsets на DR-кластере:
>
> ```bash
> kafka-consumer-groups.sh --bootstrap-server dr1:9092 --describe --group ledger
> ```
>
> 5. Запустить consumers с подпиской и на зеркальный topic `primary.orders`, и на локальный `orders`.
> 6. Перенаправить producers в локальный topic `orders`, не в зеркальный.
> 7. Проверить lag, уровень ошибок и бизнес-проверки.
>
> Ожидайте часть потерянных records (не успели отзеркалиться) и часть дубликатов (отставание checkpoints), поэтому consumers должны быть идемпотентны.
>
> Failback: на старом основном кластере могут быть records, которые DR не получил, а на DR - новые. Держать его под fence, извлечь и сверить разницу, отреплицировать DR обратно и переключиться в плановое окно.
>
> Профилактика: заранее проверить на DR ACL, схемы, quotas, мощность и DNS и проводить учения.

> [!question]- 59. Consumer с `read_committed` застрял, хотя producers пишут. Почему?
> Скорее всего, открытая транзакция. Consumer может читать только до last stable offset, который держит самая старая незавершённая транзакция в этой partition.
>
> Проверки:
>
> 1. Страдают только `read_committed` читатели? Если тестовый consumer с `read_uncommitted` видит более новые данные, дело в транзакции.
> 2. В остальном consumer здоров, делает poll и состоит в группе?
> 3. Найти открытую транзакцию:
>
> ```bash
> kafka-transactions.sh --bootstrap-server k1:9092 list
> kafka-transactions.sh --bootstrap-server k1:9092 find-hanging --broker-id 1
> ```
>
> 4. Определить producer и проверить, завис он, упал или очень медленно коммитит.
>
> Обычно coordinator отменяет транзакцию после `transaction.timeout.ms`, или перезапущенный producer с тем же `transactional.id` отсекает старый. Действительно зависшую транзакцию, неизвестную coordinator, можно отменить через `kafka-transactions.sh abort` для этой partition; делайте это осторожно, вместе с владельцем.
>
> Не переключайте consumer на `read_uncommitted` в качестве исправления: он обработает отменённые данные.
>
> Профилактика: стабильный `transactional.id`, короткие транзакции, разумный таймаут, алерты на разрыв между high watermark и last stable offset и актуальные версии brokers.

> [!question]- 60. Рассчитайте кластер: 50 MB/s в среднем, 100 MB/s в пике, retention 3 дня, RF=3, три consumer groups.
> Фиксируем допущения: это сжатые байты на проводе, у brokers 12 TB полезного диска и 10 GbE.
>
> ```text
> Daily data   = 50 MB/s x 86400 = 4.32 TB
> 3 days x RF3 = 38.9 TB
> At 70% max   = 55.5 TB  -> 5 brokers, plus 1 spare = 6
> Peak in      = 100 producer + 200 replication = 300 MB/s
> Peak out     = 200 replication + 300 consumers = 500 MB/s
> Per broker   = about 50 in, 83 out: far below 10 GbE
> ```
>
> Значит, ограничивающий фактор - диск. При шести brokers заполнение около 54% в норме и 65%, если данные перереплицированы на пять.
>
> Partitions: если consumer обрабатывает 5 MB/s на partition, для пика нужно минимум 20; для роста keyed topic берём 48.
>
> Дальше - разнести по трём зонам с `broker.rack`, поставить три controllers и заложить RF=3, min ISR 2.
>
> Проверить то, чего не видит расчёт steady state: чтение с диска при replay, трафик восстановления после потери broker, рост трафика, накладные расходы индексов и стоимость cross-zone. Если retention растёт, рассмотреть tiered storage. Подтвердить нагрузочным тестом.
