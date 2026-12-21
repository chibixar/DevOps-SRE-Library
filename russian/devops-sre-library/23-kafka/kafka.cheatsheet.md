# Apache Kafka — Шпаргалка

## Основные понятия

| Термин | Значение |
|---|---|
| Broker | Хранит реплики партиций, обслуживает produce/fetch, запускает group и transaction coordinator'ы |
| Controller | Владеет метаданными кластера — выборы лидера, изменения ISR, состояние топиков/конфигов/ACL |
| Partition leader | Единственная реплика, принимающая produce и (по умолчанию) обслуживающая fetch |
| Follower | Тянет данные с лидера через `Fetch`, точно как consumer |
| LEO | Log end offset — следующий offset, который будет записан на реплике |
| High watermark (HW) | Минимальный LEO по ISR; consumer'ы никогда не читают дальше него |
| ISR | Реплики, догнавшие лидера в пределах `replica.lag.time.max.ms` (30 с); только они участвуют в clean election |
| Leader epoch | Счётчик смен лидера; follower'ы при возвращении обрезают лог до границы эпохи |
| LSO | Last stable offset — `read_committed` consumer'ы останавливаются на первой открытой транзакции |
| Group coordinator | Broker, владеющий партицией `__consumer_offsets` группы; проводит rebalance, хранит коммиты |
| Share group | Потребление в стиле очереди (4.2+): consumer'ов может быть больше партиций, ack по каждой записи, lock 30 с, 5 попыток, без порядка |
| Transaction coordinator | Broker, владеющий партицией `__transaction_state` для `transactional.id` |
| `advertised.listeners` | Адреса, возвращаемые в метаданных, — должны резолвиться и маршрутизироваться из сети клиента |
| `__cluster_metadata` | Однопартиционный Raft-лог KRaft со всеми метаданными кластера |
| Control records | Маркеры commit/abort в партициях — offset'ы идут не подряд |
| Tombstone | Значение `null` в compacted-топике — удаляет ключ по истечении `delete.retention.ms` |

## ZooKeeper и KRaft

| Аспект | ZooKeeper | KRaft |
|---|---|---|
| Хранилище метаданных | Внешний ансамбль ZK | `__cluster_metadata` на controller'ах |
| Распространение | Controller рассылает RPC | Broker'ы тянут дельты лога |
| Failover | Перезагрузка всего состояния — минуты при 100k+ партиций | Standby уже догнал — секунды |
| Потолок партиций | ~200k | Миллионы (заявление проекта) |
| Статус | Deprecated в 3.x, удалён в 4.0 | Production с 3.3; единственный режим с 4.0+ |
| Кворум | — | 3 переживают 1 потерю, 5 — 2; чётное число ничего не добавляет |
| Схема в проде | — | Выделенные controller'ы; combined только для dev/малых кластеров |

## Конфиги Producer

| Конфиг | По умолчанию (3.x) | Что делает | Когда менять |
|---|---|---|---|
| `acks` | `all` (3.0+) | `0` / `1` лидер / `all` ISR | Никогда ниже `all` для данных, которые нельзя терять |
| `enable.idempotence` | `true` (3.0+) | PID + sequence на партицию; broker отбрасывает дубли | Не выключать; `acks=1` молча отключает |
| `retries` | `2147483647` | Число повторов | Не трогать; ограничивать через `delivery.timeout.ms` |
| `delivery.timeout.ms` | 120000 | `send()` → финальный успех/ошибка с учётом повторов | Должен быть ≥ `linger.ms` + `request.timeout.ms` |
| `request.timeout.ms` | 30000 | Ожидание broker'а на один запрос | Медленные broker'ы / cross-region |
| `max.in.flight.requests.per.connection` | 5 | Неподтверждённые запросы на соединение | > 5 с идемпотентностью = `ConfigException` |
| `linger.ms` | 0 (5 в 4.0) | Ожидание заполнения batch | 5–50 для throughput; под нагрузкой часто снижает p99 |
| `batch.size` | 16384 | Байт в batch на партицию | 64–512 КиБ для throughput |
| `buffer.memory` | 33554432 | Общий объём аккумулятора; при заполнении `send()` блокируется | После устранения медлительности на стороне broker'а |
| `max.block.ms` | 60000 | Максимальная блокировка в `send()`/metadata | Fail-fast приложения |
| `compression.type` | `none` | Кодек batch'а | `lz4` — выбор по умолчанию, `zstd` для cross-region |
| `transactional.id` | — | Стабильная идентичность, fencing зомби | Exactly-once read-process-write |
| `max.request.size` | — | Максимальный размер запроса | Поднимать вместе с `message.max.bytes` на broker'е |

## Порядок и In-Flight

| Идемпотентность | In-flight | Порядок внутри партиции |
|---|---|---|
| false | 1 | Сохраняется, низкий throughput |
| false | > 1 | Может нарушиться при повторе |
| true | ≤ 5 | Сохраняется — broker отклоняет out-of-sequence |
| true | > 5 | `ConfigException` |

## Конфиги Consumer

| Конфиг | По умолчанию | Что делает | Когда менять |
|---|---|---|---|
| `group.id` | — | Членство в группе | Обязателен для subscribe/commit |
| `max.poll.records` | 500 | Записей за один `poll()` | Снижать первым делом при медленной обработке |
| `max.poll.interval.ms` | 300000 | Максимальный промежуток между poll до исключения | Поднимать в последнюю очередь, после правок records/обработки |
| `session.timeout.ms` | 45000 (3.0+) | Таймаут живости по heartbeat | Поднимать, чтобы покрыть время рестарта при static membership |
| `heartbeat.interval.ms` | 3000 | Периодичность heartbeat | Держать ≤ 1/3 `session.timeout.ms` |
| `enable.auto.commit` | true | Коммит при `poll()` | `false` для at-least-once с асинхронной обработкой |
| `auto.commit.interval.ms` | 5000 | Периодичность auto-commit | — |
| `auto.offset.reset` | `latest` | Только когда коммита нет или он вне диапазона | Задавать осознанно (`earliest` для batch-групп) |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 1 / 500 | Broker держит fetch, пока не наберутся байты или не выйдет время | Поднимать при высокой fetch-латентности и низком CPU |
| `max.partition.fetch.bytes` | 1048576 | Лимит fetch на партицию | Поднимать при крупных сообщениях |
| `isolation.level` | `read_uncommitted` | Видимость транзакционных записей | `read_committed` на транзакционном входе |
| `group.instance.id` | — | Static membership | Имя пода StatefulSet |
| `partition.assignment.strategy` | `[Range, CooperativeSticky]` | Список assignor'ов | Убрать `Range` вторым роллом |
| `client.rack` | — | AZ consumer'а для чтения с follower'ов | Снизить стоимость cross-AZ трафика |

## Конфиги Broker / Topic

| Конфиг | Уровень | По умолчанию | Production | Эффект |
|---|---|---|---|---|
| `default.replication.factor` | broker | 1 | 3 | RF для автосоздаваемых топиков |
| `min.insync.replicas` | broker/topic | 1 | 2 (RF=3) | Минимальный ISR для успеха `acks=all` |
| `unclean.leader.election.enable` | broker/topic | false | false | Лидер вне ISR = потеря данных |
| `replica.lag.time.max.ms` | broker | 30000 | 30000 | Отставание до выхода из ISR |
| `auto.create.topics.enable` | broker | true | false | Опечатки создают настоящие топики |
| `broker.rack` | broker | — | id AZ | Rack-aware размещение |
| `compression.type` | broker/topic | `producer` | `producer` | Любое другое значение пережимает каждый batch |
| `cleanup.policy` | topic | `delete` | по назначению | `delete`, `compact`, `compact,delete` |
| `retention.ms` | topic | 7 д | по назначению | Удалять закрытые сегменты старше; `-1` — вечно |
| `retention.bytes` | topic | -1 | по назначению | Лимит на **партицию** |
| `segment.bytes` / `segment.ms` | topic | 1 ГиБ / 7 д | меньше при малом объёме | Гранулярность retention = сегмент |
| `min.cleanable.dirty.ratio` | topic | 0.5 | — | Триггер compaction |
| `delete.retention.ms` | topic | 1 д | — | Время жизни tombstone |
| `min.compaction.lag.ms` / `max.compaction.lag.ms` | topic | 0 / ∞ | — | Границы возраста для compaction |
| `log.cleaner.threads` | broker | 1 | 2+ | Параллелизм cleaner'а |
| `num.network.threads` | broker | — | 6 | Поднимать при network idle < 0.3 |
| `num.io.threads` | broker | — | 16 (≈ диски × 2–8) | Поднимать при handler idle < 0.3 |
| `num.replica.fetchers` | broker | — | 4 | Параллелизм fetch у follower'ов |
| `message.max.bytes` | broker | 1048588 | — | Поднимать вместе с `replica.fetch.max.bytes` |
| `replica.fetch.max.bytes` | broker | — | 10485760 | Размер fetch у follower'а |
| `offsets.retention.minutes` | broker | 7 д | дольше для batch-групп | Offset'ы простаивающих групп истекают |
| `transaction.state.log.replication.factor` / `.min.isr` | broker | — | 3 / 2 | Durability состояния транзакций |
| `allow.everyone.if.no.acl.found` | broker | — | false | Без этого ACL не являются контролем доступа |
| `local.retention.ms` / `remote.storage.enable` | topic | — | по назначению | Tiered storage (GA 3.9); не для compacted-топиков |

## Семантика доставки → комбинация конфигов

| Семантика | Producer | Consumer | Ломается, когда |
|---|---|---|---|
| At-most-once | `acks=0` или `retries=0` | Коммит до обработки / auto-commit + async | Любой сбой теряет данные |
| At-least-once | `acks=all`, идемпотентность включена; у топика `min.insync.replicas=2` | `enable.auto.commit=false`, коммит после обработки | Дубли при crash/rebalance |
| Идемпотентный produce | как выше | — | Рестарт producer'а = новый PID |
| Exactly-once (Kafka→Kafka) | `transactional.id` + transactions API | `read_committed`, `sendOffsetsToTransaction` | Любой побочный эффект вне Kafka |
| Effectively-once (Kafka→внешняя система) | at-least-once | Идемпотентный sink или offset'ы в транзакции sink'а | Неидемпотентный sink |

## acks × min.insync.replicas (RF=3)

| `acks` | `min.insync.replicas` | Сколько потерь broker'ов переживает запись | Потери при падении лидера |
|---|---|---|---|
| `1` | любое | 2 | Да — нереплицированный хвост |
| `all` | 1 | 2 | Да — в ISR может быть только лидер |
| `all` | 2 | 1 | Нет (если не было unclean election) |
| `all` | 3 | 0 | Нет — но любой рестарт блокирует запись |

## Стратегии коммита

| Стратегия | Семантика | Режим отказа |
|---|---|---|
| Auto-commit | At-least-once при синхронной обработке | At-most-once с асинхронными worker'ами |
| `commitSync()` после batch | At-least-once | Весь batch дублируется при падении |
| `commitAsync()` + sync при revoke/shutdown | At-least-once | Callback'и не по порядку — никогда не повторять вслепую |
| На каждую запись | At-least-once, минимальный replay | Обвал throughput |
| Offset'ы в транзакции БД | Effectively-once | При assignment нужно делать seek из хранилища |
| `sendOffsetsToTransaction` | Exactly-once Kafka→Kafka | Накладные расходы транзакций |

## Assignor'ы

| Assignor | Протокол | Поведение | Применение |
|---|---|---|---|
| `RangeAssignor` | Eager | Диапазоны по топикам, партиции с одинаковыми номерами вместе | Co-partitioned join'ы |
| `RoundRobinAssignor` | Eager | Round-robin по всем партициям | Равномерное распределение |
| `StickyAssignor` | Eager | Минимум перемещений, но всё равно отзывает всё | Legacy |
| `CooperativeStickyAssignor` | Incremental | Отзываются только перемещаемые партиции | По умолчанию для новых приложений |
| Server-side (`group.protocol=consumer`, KIP-848) | Управляется broker'ом | Нет общегруппового барьера синхронизации | Kafka 4.0+ |

## Кодеки сжатия

| Кодек | Степень | CPU producer'а | Распаковка | Когда использовать |
|---|---|---|---|---|
| `none` | 1× | нет | — | Уже сжатые payload'ы |
| `gzip` | Высокая | Высокий | Медленная | Упор в полосу, CPU простаивает — редко лучший выбор |
| `snappy` | Низкая-средняя | Низкий | Быстрая | Наследие старых клиентов |
| `lz4` | Средняя | Очень низкий | Очень быстрая | Чувствительность к латентности, общий выбор |
| `zstd` | Высокая | Средний | Быстрая | Cross-region, упор в storage; клиенты ≥ 2.1 |

## Метрики → значение → алерт

| Метрика | Значение | Алерт |
|---|---|---|
| `OfflinePartitionsCount` | Нет лидера — недоступно | `> 0` → page |
| `UnderMinIsrPartitionCount` | Записи с `acks=all` падают | `> 0` 1 мин → page |
| `ActiveControllerCount` (sum) | Ровно один активный controller | `!= 1` 1 мин → page |
| `UncleanLeaderElectionsPerSec` | Выборы с потерей данных | `> 0` → page + инцидент |
| `UnderReplicatedPartitions` | ISR < RF | `> 0` 5 мин → warn; во время роллов терпимо |
| `IsrShrinksPerSec` / `IsrExpandsPerSec` | Колебания ISR | Устойчиво вне деплоев → warn |
| `RequestHandlerAvgIdlePercent` | Простой I/O-потоков | `< 0.3` 10 мин warn; `< 0.1` page |
| `NetworkProcessorAvgIdlePercent` | Простой сетевых потоков | `< 0.3` → warn |
| `RequestQueueSize` | Запросы ждут I/O-поток | Устойчивый рост → warn |
| `TotalTimeMs,request=Produce` | Разбивка латентности produce | p99 выше SLO → warn |
| `BytesInPerSec` / `BytesOutPerSec` | Throughput | % от NIC |
| `LogFlushRateAndTimeMs` | Здоровье диска | Всплеск p99 → разбираться |
| Свободное место на `log.dirs` | Остаток места | `< 25%` warn, `< 15%` page |
| Временной лаг consumer'а / `records-lag-max` | Отставание в секундах/записях | Растёт 15 мин и выше порога |
| `rebalance-rate-per-hour` | Частота rebalance | > N/час вне деплоев → warn |
| `record-error-rate` producer'а | Неудачные отправки | `> 0` устойчиво → page владельцу |
| `buffer-available-bytes` producer'а | Запас аккумулятора | Около 0 → warn |
| Лаг репликации MM2 + интервал checkpoint | Реальный DR RPO | Алертить непрерывно |

## CLI-команды

| Задача | Команда |
|---|---|
| Форматировать хранилище KRaft | `kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c server.properties` |
| Здоровье кворума | `kafka-metadata-quorum.sh --bootstrap-server k1:9092 describe --status` / `--replication` |
| Создать топик | `kafka-topics.sh --create --topic orders --partitions 48 --replication-factor 3 --config min.insync.replicas=2` |
| Описать топик | `kafka-topics.sh --describe --topic orders` |
| URP / offline / under-min-ISR | `kafka-topics.sh --describe --under-replicated-partitions` / `--unavailable-partitions` / `--under-min-isr-partitions` |
| Добавить партиции (необратимо) | `kafka-topics.sh --alter --topic orders --partitions 64` |
| Конфиг топика | `kafka-configs.sh --entity-type topics --entity-name orders --alter --add-config retention.ms=604800000` |
| Динамический конфиг broker'а | `kafka-configs.sh --entity-type brokers --entity-default --alter --add-config log.cleaner.threads=2` |
| Лаг группы | `kafka-consumer-groups.sh --describe --group orders-svc` |
| Участники группы | `kafka-consumer-groups.sh --describe --group billing-svc --members` |
| Сброс offset (без активных участников) | `kafka-consumer-groups.sh --group g --topic t --reset-offsets --to-datetime <ISO> --dry-run`, затем `--execute` |
| Цели сброса | `--to-earliest`, `--to-latest`, `--to-offset`, `--shift-by`, `--by-duration PT2H`, `--export` / `--from-file` |
| Reassign: предложить | `kafka-reassign-partitions.sh --topics-to-move-json-file f.json --broker-list "1,2,3" --generate` |
| Reassign: запустить | `kafka-reassign-partitions.sh --reassignment-json-file r.json --execute --throttle 50000000` |
| Reassign: проверить (снимает throttle) | `kafka-reassign-partitions.sh --reassignment-json-file r.json --verify` |
| Reassign: прервать | `kafka-reassign-partitions.sh --reassignment-json-file r.json --cancel` |
| Выборы preferred leader | `kafka-leader-election.sh --election-type PREFERRED --all-topic-partitions` |
| Unclean election (потеря данных) | `kafka-leader-election.sh --election-type UNCLEAN --topic t --partition 7` |
| Данные broker'а на диске | `kafka-log-dirs.sh --describe --broker-list 6` |
| Снять broker с регистрации (KRaft) | `kafka-cluster.sh unregister --bootstrap-server k1:9092 --id 6` |
| Пользователь SCRAM | `kafka-configs.sh --alter --add-config 'SCRAM-SHA-512=[...]' --entity-type users --entity-name svc` |
| ACL для producer / consumer | `kafka-acls.sh --add --allow-principal User:svc --producer --topic t` / `--consumer --topic t --group g` |
| ACL по префиксу | `kafka-acls.sh --add ... --topic pay. --resource-pattern-type prefixed` |
| Статус / рестарт Connect | `GET /connectors/<n>/status`; `POST /connectors/<n>/restart?includeTasks=true&onlyFailed=true` |
| Сброс Streams | `kafka-streams-application-reset.sh` |

## Безопасность

| Элемент | Значения |
|---|---|
| `security.protocol` | `PLAINTEXT`, `SSL` (опц. mTLS), `SASL_PLAINTEXT`, `SASL_SSL` |
| SASL `PLAIN` | Пароль как есть — TLS обязателен |
| SASL `SCRAM-SHA-256/512` | Пользователи добавляются на лету через `kafka-configs.sh`; без IdP |
| SASL `GSSAPI` | Kerberos/AD; зависимость от KDC, рассинхрон часов |
| SASL `OAUTHBEARER` | Короткоживущие токены OIDC; сбой IdP блокирует новые логины |
| Authorizer | `StandardAuthorizer` (KRaft), `AclAuthorizer` (ZK) |
| Вычисление ACL | Любой совпавший `Deny` побеждает |
| mTLS principal | По умолчанию полный DN; маппинг через `ssl.principal.mapping.rules` |
| Квоты | `producer_byte_rate`, `consumer_byte_rate`, `request_percentage` |

## Числа наизусть

| Элемент | Значение |
|---|---|
| Heap broker'а | 6–8 ГиБ, G1GC; остальное под page cache |
| `vm.swappiness` | 1 |
| `vm.max_map_count` | 262144 (≥ 2 × число сегментов) |
| `ulimit -n` | 100000 |
| Файлов на сегмент | 3 (`.log`, `.index`, `.timeindex`) |
| `transaction.timeout.ms` | 60000 |
| REST-порт Connect | 8083 |
| Расчёт числа партиций | `≥ max(target / per-partition producer, target / per-partition consumer)` |
| Расчёт диска | ingress × retention × RF ÷ 0.70, затем N+1 |

## Симптом → причина → первая проверка

| Симптом | Вероятная причина | Первая проверка |
|---|---|---|
| Bootstrap проходит, затем таймауты | Неверный `advertised.listeners` | Резолв/маршрут адресов из метаданных из сети клиента |
| `NotEnoughReplicasException` при рестарте | `min.insync.replicas` = RF | Конфиг топика; поставить RF − 1 |
| `CommitFailedException`, записи обрабатываются повторно | `max.poll.records` × обработка > `max.poll.interval.ms` | Время на запись × `max.poll.records` |
| Группа замирает при каждом деплое | Eager assignor, нет static membership | `partition.assignment.strategy`, `group.instance.id` |
| `read_committed` consumer'ы застряли, лаг не уходит | Зависшая открытая транзакция | LSO против HW; `transaction.timeout.ms` |
| Перезапущенный consumer прыгает на earliest/latest | Offset'ы истекли (`offsets.retention.minutes`) | Время простоя группы против 7 д |
| Offset'ы идут назад, `OFFSET_OUT_OF_RANGE` | Unclean leader election | `UncleanLeaderElectionsPerSec` |
| Нарушен порядок по ключу | В топик с ключами добавили партиции | История числа партиций топика |
| Один broker перегружен по CPU/сети | Дисбаланс лидеров | Выборы preferred leader |
| Медленное восстановление ISR долго после reassign | Остался throttle | Конфиги `*.replication.throttled.*` |
| Высокий CPU broker'а при обычном `BytesIn` | Пережатие / down-conversion | `compression.type` на broker'е, старые клиенты |
| `buffer-available-bytes` → 0, `TimeoutException` у producer'а | Broker медленный или партиции offline | Сначала URP/offline-партиции |
| Log dir offline, URP | Переполнен диск на одном broker'е | `kafka-log-dirs.sh`, жив ли cleaner-поток |
| Нет выборов, растёт число партиций без лидера | Потеря кворума controller'ов | `kafka-metadata-quorum.sh describe --status` |
| Лаг sink растёт, ошибок в приложении нет | Task Connect `FAILED`, коннектор `RUNNING` | Список task в `/connectors/<n>/status` |
| Исключения десериализации, поток в DLQ | Несовместимая схема | Режим совместимости subject в Registry |
| Большой счёт за cross-AZ трафик | Consumer'ы читают лидеров из чужой AZ | `RackAwareReplicaSelector` + `client.rack` |

## Подводные камни в одну строку

| Подводный камень | Правило |
|---|---|
| `min.insync.replicas` при `acks=1` | Никакой гарантии durability |
| `send()` без callback | Проглатывает истечения `delivery.timeout.ms` — запись молча пропадает |
| Eager → cooperative за один ролл | Смешение протоколов может уронить группу — два ролла |
| `retention.bytes` | На партицию: 100 ГиБ × 64 × RF 3 = 18.75 ТиБ |
| Топик с малым объёмом + сегменты 1 ГиБ | Данные хранятся намного дольше `retention.ms` |
| Поднят только `message.max.bytes` | Поднять и `replica.fetch.max.bytes`, `max.partition.fetch.bytes`, `max.request.size` |
| Пороги по offset-лагу | Значат разное для разных топиков — алертить по временному лагу / тренду |
| Потеря кворума | Замораживает метаданные, не данные — но failover невозможен |
| Аутентификация без `allow.everyone.if.no.acl.found=false` | Логирование identity, а не контроль доступа |
| ACL транзакционного producer'а | Нужны `Write` + `Describe` на `TransactionalId` |
| `errors.tolerance=all` без DLQ | Плохие записи молча отбрасываются |
| Изменение топологии/партиций Streams | Миграция с reset tool, а не деплой |
| Hard delete subject'а схемы | Старые записи не десериализуются при replay |
| Reassignment без `--verify` | Throttle остаётся навсегда |
| DR-consumer'ы MM2 с захардкоженными топиками | Ломаются на именах с префиксом `primary.` |
| Трансляция offset'ов в MM2 | Возобновление чуть позади — дубли, а не потеря |
| Сайзинг по размеру payload | Считать по сжатым байтам на диске |
| Первая команда при инциденте | `--under-replicated-partitions` + `--unavailable-partitions` |
