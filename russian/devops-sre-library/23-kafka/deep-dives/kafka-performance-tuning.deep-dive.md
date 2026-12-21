# Глубокое погружение: тюнинг производительности Kafka

Модель производительности Kafka необычна: это I/O-bound система, которая сознательно отказывается
управлять собственным кэшем, и network-bound система, которая сознательно отказывается разбирать
собственные payload'ы. Тюнить её — значит тюнить *операционную систему* как минимум не меньше, чем брокер.
Что нужно знать заранее: `13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`
— структура сегментов и основы последовательной записи.

---

## Дизайн вокруг page cache

Kafka не держит кэш сообщений в JVM heap. Произведённая запись пишется в файл; потреблённая
запись читается из файла. Коснётся ли это диска —
целиком решение ядра.

```
PRODUCE PATH
  network thread -> request queue -> IO thread
       -> FileChannel.write() в активный сегмент
       -> попадает в PAGE CACHE (dirty page)
       -> ответ клиенту (acks)                           <-- по умолчанию здесь НЕТ fsync
       -> ядро сбрасывает на диск позже (pdflush/writeback)

CONSUME PATH (hot — типичный случай)
  network thread -> request queue -> IO thread
       -> FileChannel.transferTo()  ==  sendfile(2)
       -> PAGE CACHE ---------------------------------> NIC
          (нет user-space буфера, нет копии в JVM heap, нет нагрузки на GC)

CONSUME PATH (cold — consumer читает старые данные)
       -> page cache MISS -> реальное чтение с диска -> page cache -> NIC
          и холодное чтение ВЫТЕСНЯЕТ горячие страницы, нужные живым consumer'ам
```

Почему это правильный выбор именно для Kafka:

- **Нет двойного кэширования** — кэш в JVM heap дублировал бы каждый байт, который ядро уже держит
  в page cache, вдвое снижая эффективное использование RAM.
- **Нет затрат на GC** — многогигабайтный on-heap байтовый кэш — гарантированный источник долгих
  stop-the-world пауз. Page cache находится off-heap, управляется ядром и невидим для GC.
- **Переживает рестарт процесса** — перезапустите брокер, и page cache всё ещё тёплый. On-heap
  кэш стартует пустым, и первые минуты после рестарта превратились бы в шторм дисковых чтений.
- **Readahead бесплатно** — ядро распознаёт последовательный доступ Kafka и делает prefetch, а
  Kafka порождает именно такой паттерн доступа.

### Следствие для размера JVM heap

> **Ключевая мысль:** на Kafka-брокере heap, отданный JVM, — это heap, отнятый у page cache.
> Больший heap делает Kafka *медленнее*, а не быстрее.

| RAM брокера | Рекомендуемый heap | Доступно под page cache | Примечание |
|---|---|---|---|
| 32 GB | 6 GB | ~25 GB | Типичный брокер среднего размера |
| 64 GB | 6–8 GB | ~55 GB | Оптимум для большинства инсталляций |
| 128 GB | 8–12 GB | ~115 GB | Heap растёт только с числом партиций/соединений |
| 256 GB | 12–16 GB | ~240 GB | Дальше увеличение heap ничего не даёт |

Heap расходуется на: метаданные по партициям, кэш индексных страниц (mmap'ы `.index`/`.timeindex`
находятся off-heap, но их учётные структуры — нет), объекты запросов в полёте, SSL-буферы (значительно —
см. ниже) и состояние replica fetcher'ов. Он **не** расходуется на payload'ы сообщений at rest.

```bash
# Базовая production-конфигурация
export KAFKA_HEAP_OPTS="-Xms6g -Xmx6g"
export KAFKA_JVM_PERFORMANCE_OPTS="-server \
  -XX:+UseG1GC \
  -XX:MaxGCPauseMillis=20 \
  -XX:InitiatingHeapOccupancyPercent=35 \
  -XX:G1HeapRegionSize=16M \
  -XX:MetaspaceSize=96m \
  -XX:+ExplicitGCInvokesConcurrent \
  -Djava.awt.headless=true"
```

- **`-Xms` == `-Xmx`** — исключает паузы на изменение размера heap и делает учёт памяти предсказуемым
  рядом с лимитом cgroup.
- **G1 с целевой паузой 20 мс** — профиль аллокаций Kafka (короткоживущие объекты запросов) — это
  ровно то, с чем хорошо справляется young-сборка G1.
- **ZGC/Shenandoah** применимы на очень больших heap, но нужны редко; если ваш heap достаточно велик,
  чтобы ZGC имел значение, heap, вероятно, неправильно настроен.

```bash
# Проверить, что page cache действительно делает свою работу
free -g
#               total        used        free      shared  buff/cache   available
# Mem:             64           9           1           0          53          54
#                                                        ^^^^^^^^^^ это должно преобладать

# Резидентность кэша по файлам (нужна утилита `vmtouch`)
vmtouch -v /var/kafka-logs/order-events-0/
#   Pages: 512000/512000  Resident: 98.4%     <- горячая партиция, хорошо
#   Pages: 512000/512000  Resident:  3.1%     <- холодная; чтения здесь идут на диск
```

См. `01-linux-systems` о reclaim page cache, `vm.swappiness`, механике writeback dirty-страниц
и интерпретации `/proc/meminfo`.

**Подводный камень:** `vm.swappiness=0` — это народный совет, и он неверен. На современных ядрах `0` означает
«никогда не свопить, вместо этого OOM-kill», что превращает восстановимую нехватку памяти в мёртвый брокер.
Используйте `vm.swappiness=1`: свопинг фактически отключён, но ядро сохраняет его как аварийный
клапан вместо убийства JVM.

---

## Zero-copy и что его ломает

`sendfile(2)` перемещает байты из page cache прямо в буфер сокета внутри ядра.
Kafka вызывает его через `FileChannel.transferTo()`.

```
БЕЗ zero-copy (4 копии, 2 пары переключений контекста):
  disk -> page cache ядра -> USER BUFFER -> буфер сокета ядра -> NIC

С sendfile (2 копии, 1 пара переключений контекста):
  disk -> page cache ядра ----------------------> буфер сокета ядра -> NIC
                                 (DMA-gather на способных NIC убирает даже это)
```

### Что его отключает

| Условие | Zero-copy? | Почему |
|---|---|---|
| Plaintext fetch без конверсии | **Да** | Байты уходят ровно так, как хранятся |
| **TLS (`SSL`/`SASL_SSL`) fetch** | **Нет** | Байты нужно шифровать — требуется доступ из user space |
| Down-conversion формата сообщений для старого клиента | **Нет** | Брокер должен переписать каждый record batch в heap |
| Декомпрессия на стороне брокера (например, `compression.type` отличается от producer'ского) | **Нет** | Для повторного сжатия batch нужно материализовать |
| Fetch с `read_committed` | **Да** | Брокер добавляет список прерванных транзакций; фильтрацию выполняет consumer |

> **Ключевая мысль:** включение TLS на Kafka-брокере — это не 2–5% накладных расходов, как у типичного
> HTTP-сервиса. Оно убирает единственный механизм, делавший fetch path Kafka дешёвым. Ожидайте **снижения
> throughput на 20–40%** и соответствующего роста CPU на брокере.

```
Типичная картина замеров на брокере 64 GB / 16 vCPU, NIC 10 Gbps, записи по 1 KB:

  PLAINTEXT   : 940 MB/s out,  CPU брокера ~22%,  p99 fetch 4 ms
  SSL (TLSv1.3): 610 MB/s out, CPU брокера ~71%,  p99 fetch 11 ms
                 ^ -35% throughput, ~3x CPU
```

Меры по смягчению, в порядке эффективности:

- **Оставить межброкерную репликацию на PLAINTEXT-listener'е** внутри доверенной сетевой границы,
  а клиентский трафик пустить через `SASL_SSL`. Репликация обычно в 2× превышает объём клиентской записи при
  RF=3, так что это возвращает большую часть потерь. Компромисс по безопасности реален — см.
  `kafka-security-hardening.deep-dive.md`.
- **Использовать CPU с AES-NI и GCM cipher suite** (`TLS_AES_256_GCM_SHA384` на TLSv1.3).
  Аппаратно ускоренный AES в разы быстрее CBC-альтернатив.
- **Избегать down-conversion формата сообщений** — обновляйте старые клиенты. Down-conversion одновременно
  убивает zero-copy и устраивает шторм аллокаций в heap; он приводил к OOM на брокерах, обслуживавших один
  legacy consumer.

```bash
# Происходит ли down-conversion? Это видно по следующим метрикам:
# kafka.network:type=RequestMetrics,name=TemporaryMemoryBytes,request=Fetch
# kafka.server:type=BrokerTopicMetrics,name=FetchMessageConversionsPerSec,topic=<t>
# kafka.server:type=BrokerTopicMetrics,name=ProduceMessageConversionsPerSec,topic=<t>
```

**Подводный камень:** `log.message.format.version`, оставленный на старом значении «для совместимости», вынуждает
конверсию и для *современных* клиентов, только в обратном направлении. В любом кластере, где все клиенты
≥0.11, этой настройки быть не должно (в Kafka 4.0 она удалена полностью).

---

## Файловая система, монтирование и раскладка дисков

```bash
# Рекомендуемое монтирование
/dev/nvme1n1  /var/kafka-logs  xfs  noatime,nodiratime,largeio,inode64  0 2
```

| Опция | Эффект |
|---|---|
| `noatime` | Убирает запись inode при каждом чтении. Kafka читает постоянно; это бесплатный throughput |
| `nodiratime` | То же для времени доступа к директориям |
| `largeio` (XFS) | Сообщает больший оптимальный размер I/O, поощряя более крупный readahead |
| `inode64` (XFS) | Необходима для файловых систем >1 TB, чтобы не исчерпать inode в нижней 32-битной области |
| `nobarrier` | Не использовать: удалена из XFS в Linux 4.19, отключить сброс кэша опцией монтирования больше нельзя |

| Файловая система | Вердикт |
|---|---|
| **XFS** | Рекомендуется. Лучше работает с большими файлами и параллельными append'ами, меньше lock contention, чем у ext4, при множестве одновременных писателей |
| **ext4** | Работает. Используйте `data=writeback` + больший журнал; при большом числе партиций contention на журнале заметно выше |
| **ZFS / btrfs** | Copy-on-write разрушает предположение Kafka о последовательной записи и добавляет собственный ARC-кэш, конкурирующий с page cache. Избегать |
| **NFS / сетевые FS** | Избегать. Kafka рассчитывает на POSIX-семантику rename/fsync, которую сетевые файловые системы ослабляют |

### JBOD против RAID

| | JBOD (`log.dirs` = много дисков) | RAID 10 | RAID 5/6 |
|---|---|---|---|
| Полезная ёмкость | 100% | 50% | ~67–83% |
| Write amplification | 1× | 2× | Parity read-modify-write — тяжёлый |
| Влияние отказа диска | Затронуты только партиции на этом диске | Прозрачно | Прозрачно, но rebuild калечит производительность |
| Ребалансировка после потери диска | Забота Kafka (reassignment) | Забота контроллера | Забота контроллера |
| Рекомендуется | **Да**, при RF≥3 | Приемлемо | **Нет** |

```properties
# JBOD: по одной директории на физическое устройство, а не на партицию одного устройства
log.dirs=/data/d1/kafka,/data/d2/kafka,/data/d3/kafka,/data/d4/kafka
```

> **Ключевая мысль:** Kafka уже реплицирует на уровне партиций. RAID реплицирует ещё раз на блочном
> уровне. RF=3 поверх RAID 10 означает шесть физических копий каждого байта ради надёжности
> трёх — вы дважды платите за одну гарантию.

```bash
# Проверка баланса по дискам
kafka-log-dirs.sh --bootstrap-server b1:9092 --describe --broker-list 1 | tail -1 | \
  python3 -m json.tool | grep -c '"partition"'
df -h /data/d*
```

**Подводный камень:** до Kafka 1.0 (KIP-112) отказ одного диска в JBOD ронял весь брокер;
с тех пор offline уходит только затронутый log dir. KRaft получил поддержку JBOD в 3.7 (KIP-858),
поэтому ранние релизы KRaft не могли использовать такую раскладку. В любом случае
мониторьте
`kafka.log:type=LogManager,name=OfflineLogDirectoryCount`.

---

## Потоки и очереди брокера

```
             N network threads                 M io threads
 clients -->  [Acceptor] --> socket --> [ requestQueue ] --> [handler] --> log/page cache
                               read         (ограничена,           |
                               request       queued.max.requests)|
                                                                 v
              [ responseQueue на каждый network thread ] <-------+
                               |
                               v  sendfile / write
                            clients
```

| Конфиг | По умолчанию | Правило подбора | Симптом при слишком малом значении |
|---|---|---|---|
| `num.network.threads` | 3 | ~1 на 2 ядра, потолок ~8–12 | `NetworkProcessorAvgIdlePercent` < 0.3 |
| `num.io.threads` | 8 | ~2× числа дисков или ~#ядер | `RequestHandlerAvgIdlePercent` < 0.3 |
| `queued.max.requests` | 500 | Повышать, только если network idle высок, а IO idle низок | Очередь запросов полна → network threads блокируются → клиенты видят задержку, а не ошибки |
| `num.replica.fetchers` | 1 | 2–4 на многодисковых брокерах; больше параллельных fetch-потоков на каждый брокер-источник | Отставание follower'ов, хронические URP |
| `socket.send.buffer.bytes` | 102400 | `BDW = bandwidth × RTT`; 1 MB+ для cross-AZ | Низкий throughput на соединение при простаивающем CPU |
| `socket.receive.buffer.bytes` | 102400 | Так же | Так же |
| `socket.request.max.bytes` | 104857600 | Должен превышать `max.message.bytes` + накладные расходы | Брокер закрывает соединение (`InvalidReceiveException` в его логе) |
| `background.threads` | 10 | Тюнится редко | Медленное удаление/очистка логов |

```bash
# Два idle-коэффициента — ГЛАВНЫЕ сигналы насыщения брокера. Оба должны быть > 0.3.
# kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent
# kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent

# Куда на самом деле уходит время? Разложите общее время запроса:
# kafka.network:type=RequestMetrics,name=RequestQueueTimeMs,request=Produce   <- не хватает потоков
# kafka.network:type=RequestMetrics,name=LocalTimeMs,request=Produce          <- диск/page cache
# kafka.network:type=RequestMetrics,name=RemoteTimeMs,request=Produce         <- ожидание acks от ISR
# kafka.network:type=RequestMetrics,name=ResponseQueueTimeMs,request=Produce  <- network threads заняты
# kafka.network:type=RequestMetrics,name=ResponseSendTimeMs,request=Produce   <- медленный клиент / TCP
```

> **Ключевая мысль:** пятикомпонентная разбивка времени запроса — самая ценная диагностика в
> Kafka. Высокий `RemoteTimeMs` на produce означает медленных follower'ов, а не медленный брокер — тюнинг
> потоков брокера не поможет. Высокий `LocalTimeMs` означает диск. Высокий `RequestQueueTimeMs` означает
> `num.io.threads`.

**Подводный камень:** повышение `num.io.threads`, когда доминирует `LocalTimeMs`, делает только хуже —
больше потоков конкурирует за тот же насыщенный диск, растут очереди и переключения контекста.
Всегда читайте разбивку, прежде чем менять число потоков.

---

## Настройки уровня ОС

```bash
# /etc/sysctl.d/99-kafka.conf
vm.swappiness=1
vm.dirty_background_ratio=5          # начинать writeback рано, сбрасывать понемногу и часто
vm.dirty_ratio=60                    # допускать большой dirty-набор, прежде чем блокировать писателей
vm.max_map_count=262144              # каждый индекс сегмента — это mmap; много партиций исчерпывают дефолт
net.core.wmem_max=16777216
net.core.rmem_max=16777216
net.ipv4.tcp_wmem=4096 65536 16777216
net.ipv4.tcp_rmem=4096 87380 16777216
net.core.somaxconn=4096
net.ipv4.tcp_max_syn_backlog=4096

# File descriptors: ~ (partitions_per_broker x segments_per_partition x 3) + connections
# /etc/security/limits.d/kafka.conf
kafka  -  nofile  1000000
```

| Настройка | Почему это важно именно для Kafka |
|---|---|
| `vm.dirty_background_ratio=5` | Kafka порождает равномерный поток dirty-страниц. Ранний и непрерывный сброс избегает периодического многогигабайтного writeback-затыка, который проявляется как всплеск produce latency |
| `vm.dirty_ratio=60` | Потолок, на котором писатели *блокируются*. Держите его намного выше background, чтобы всплески поглощались кэшем |
| `vm.max_map_count` | По умолчанию 65530. Каждая партиция держит ≥2 mmap'нутых индексных файла; 20 000 партиций на брокер пробивают этот лимит, и брокер умирает с `OutOfMemoryError: Map failed` |
| `nofile=1000000` | Три FD на сегмент плюс один на соединение. `Too many open files` — классическое падение брокера |

**Подводный камень:** `log.flush.interval.messages` / `log.flush.interval.ms` существуют и почти всегда
являются не той ручкой. Заставить Kafka делать fsync каждые N сообщений — значит выбросить весь дизайн
на page cache в обмен на durability, которую репликация уже даёт (`acks=all` +
`min.insync.replicas=2`). Оставьте flush операционной системе; durability берите из реплик.

---

## Математика batching'а producer'а

```
                       окно linger.ms
   |<------------------------------------>|
   send() send() send() send() send() ... |---- batch запечатан, сжат, отправлен
   t0                                    t0+linger

   Batch ТАКЖЕ запечатывается досрочно, если достигает batch.size байт.
   Effective batch = min( batch.size, записи, пришедшие за linger.ms )
```

| Конфиг | По умолчанию | Эффект |
|---|---|---|
| `batch.size` | 16384 (16 KB) | Максимум байт в batch на партицию. Достигнут → отправить немедленно |
| `linger.ms` | 0 (5 с 4.0) | Максимальное ожидание новых записей. `0` = отправлять, как только освободится sender thread |
| `buffer.memory` | 33554432 (32 MB) | Общий буфер на стороне клиента по всем партициям |
| `max.block.ms` | 60000 | Сколько `send()` блокируется при полном `buffer.memory`, прежде чем бросить исключение |
| `max.in.flight.requests.per.connection` | 5 | Неподтверждённые запросы на соединение. >1 при `enable.idempotence=false` может менять порядок при retry |
| `compression.type` | `none` | Применяется к batch — крупные batch'и сжимаются гораздо лучше |
| `delivery.timeout.ms` | 120000 | Общий дедлайн: должен быть ≥ `linger.ms + request.timeout.ms` |

### Расчёт

```
Сценарий: 50 000 записей/сек, по 1 KB, 12 партиций, равномерное распределение ключей.
Скорость на партицию = 50,000 / 12 = 4,167 rec/s = 4.17 MB/s = 4.17 KB/ms

linger.ms=0:
  Batch наполняется только тем, что накопилось, пока был в полёте предыдущий запрос.
  Наблюдаемый средний batch ~ 3 KB (3 записи). Requests/sec = 50,000/3 ~= 16,700
  -> 16 700 produce-запросов/с бьют по io threads брокера
  -> коэффициент сжатия плохой (мало данных для поиска избыточности): ~1.4x
  -> добавленная задержка: ~0 ms

linger.ms=10:
  Накапливает 4.17 KB/ms x 10 ms = 41.7 KB  -> превышает batch.size=16384, поэтому
  ограничивает РАЗМЕР BATCH, а не linger. Batch = 16 KB (16 записей),
  запечатывается примерно через 3.8 ms.
  Requests/sec = 50,000/16 ~= 3,125        (-81% запросов)
  коэффициент сжатия: ~2.8x
  добавленная задержка: ~3.8 ms

linger.ms=10 + batch.size=131072 (128 KB):
  Теперь ограничивает linger: 41.7 KB на batch (41 запись), запечатывание на 10 ms.
  Requests/sec = 50,000/41 ~= 1,220        (-93% относительно linger=0)
  коэффициент сжатия: ~3.4x
  добавленная задержка: ~10 ms (ограниченная, предсказуемая)
  CPU брокера на обработку produce: примерно -70%
```

> **Ключевая мысль:** `linger.ms` и `batch.size` — это *пара*. Повышение `linger.ms` при дефолтном
> `batch.size` 16 KB ничего не даёт при высоком throughput, потому что лимит по размеру достигается
> раньше. Повышение `batch.size` при `linger.ms=0` ничего не даёт при низком throughput, потому что batch'и
> никогда не заполняются. Тюньте оба или ни один.

```properties
# Высокий throughput, задержка некритична (приём логов/метрик)
batch.size=262144
linger.ms=50
compression.type=lz4
acks=all
enable.idempotence=true
buffer.memory=134217728

# Низкая задержка, throughput некритичен (события рядом с request/response)
batch.size=16384
linger.ms=0
compression.type=none
acks=1
max.in.flight.requests.per.connection=1
```

```bash
# Клиентские метрики, подтверждающие, что batching работает
# kafka.producer:type=producer-metrics,client-id=X,attribute=batch-size-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=records-per-request-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=compression-rate-avg
# kafka.producer:type=producer-metrics,client-id=X,attribute=record-queue-time-avg  <- ~= linger
# kafka.producer:type=producer-metrics,client-id=X,attribute=buffer-available-bytes
```

**Подводный камень:** исчерпание `buffer.memory` сначала проявляется не как ошибка Kafka, а как
*блокировка* `send()` на время до `max.block.ms`, что в синхронном приложении выглядит как
зависание приложения. Если пул producer-потоков встаёт, а брокер выглядит здоровым,
первым делом проверьте `buffer-available-bytes`.

---

## Размеры fetch у consumer'а

| Конфиг | По умолчанию | Эффект |
|---|---|---|
| `fetch.min.bytes` | 1 | Брокер ждёт, пока не накопится столько данных. Повышение даёт batching на стороне сервера |
| `fetch.max.wait.ms` | 500 | Ограничение этого ожидания — потолок задержки, которую вносит `fetch.min.bytes` |
| `fetch.max.bytes` | 52428800 (50 MB) | Максимум на один fetch-ответ по всем партициям |
| `max.partition.fetch.bytes` | 1048576 (1 MB) | Максимум на партицию. Не жёсткий потолок: более крупный первый record batch всё равно возвращается, чтобы consumer продвигался |
| `max.poll.records` | 500 | Записей за один `poll()`. Управляет длительностью цикла обработки, а не сетью |
| `max.poll.interval.ms` | 300000 | Дедлайн между poll'ами, после которого consumer исключается из группы |
| `receive.buffer.bytes` | 65536 | Приёмный TCP-буфер; для cross-AZ/региона поднимайте до 1 MB |

```
Ориентация на throughput: fetch.min.bytes=1048576, fetch.max.wait.ms=500
                          -> в простое брокер возвращает не более ~2 ответов/сек на consumer,
                             под нагрузкой — крупные эффективные ответы. Добавляет до 500 ms задержки.

Ориентация на latency:    fetch.min.bytes=1, fetch.max.wait.ms=100
                          -> немедленный возврат, много мелких fetch-запросов, выше CPU брокера.
```

> **Ключевая мысль:** `max.poll.records` и `max.poll.interval.ms` — это скрытая пара, влияющая на корректность.
> `max.poll.records × per_record_processing_time` должно оставаться заметно меньше `max.poll.interval.ms`,
> иначе consumer будет исключён посреди batch, и последующий commit упадёт. См.
> `kafka-troubleshooting-playbook.deep-dive.md` про `CommitFailedException`.

**Подводный камень:** `max.partition.fetch.bytes` — не жёсткий потолок: если первый record batch в партиции
больше, он всё равно возвращается, чтобы consumer продвигался (KIP-74). Рассчитывайте память consumer'а на
самый большой batch, который принимает топик (`max.message.bytes`), и держите лимит fetch не ниже него,
чтобы избежать неэффективных fetch по одному batch.

---

## Выбор кодека сжатия

Сжатие происходит **на уровне record batch**, на producer'е, а брокер сохраняет сжатый
batch как есть (при `compression.type=producer` — дефолте для топиков).

| Кодек | Коэффициент (JSON) | Сжатие MB/s/core | Распаковка MB/s/core | CPU | Когда использовать |
|---|---|---|---|---|---|
| `none` | 1.0× | — | — | Нет | Payload'ы уже сжаты (изображения, Avro+Snappy blob'ы) или нужна сверхнизкая задержка |
| `gzip` | **4.5–6×** | ~40 | ~250 | **Максимальный** | Доминирует стоимость сети/хранения, а CPU дёшев; холодные архивные топики |
| `snappy` | 2.5–3× | ~400 | ~1200 | Низкий | Legacy-дефолт; почти во всех случаях вытеснен lz4 |
| `lz4` | 2.8–3.2× | **~550** | **~2500** | Низкий | **Рекомендация по умолчанию.** Лучший throughput на единицу CPU |
| `zstd` | **4–5×** | ~250 (level 3) | ~900 | Средний | Лучший общий баланс коэффициент/CPU; cross-DC репликация, каналы с дорогим egress |

```
Правило выбора:

  Сетевой egress или хранение ТАРИФИЦИРУЮТСЯ побайтно (cross-AZ, cross-region, MirrorMaker)?
       да  -> zstd   (выигрывает коэффициент; CPU дешевле передачи)
       нет -> является ли CPU брокера узким местом?
                 да  -> lz4
                 нет -> zstd, если нужна экономия диска, lz4, если нужен запас
  Записи < 200 байт и отправляются с linger.ms=0?
       -> сжатие почти бесполезно (в batch из 1 записи нечего дедуплицировать).
          Сначала почините batching; ПОТОМ выбирайте кодек.
```

```properties
# Producer
compression.type=zstd
# уровень zstd настраивается в новых клиентах
compression.zstd.level=3

# Уровень топика: 'producer' сохраняет кодек producer'а (zero-copy на fetch остаётся).
# Любое другое значение вынуждает ПОВТОРНОЕ СЖАТИЕ НА БРОКЕРЕ каждого batch.
compression.type=producer
```

> **Ключевая мысль:** топиковый `compression.type`, отличающийся от того, что шлют producer'ы,
> заставляет брокер распаковывать и заново сжимать каждый batch — уничтожая zero-copy на produce
> path, добавляя churn в heap и умножая CPU брокера. Стандартизируйте кодек на
> *producer'ах*, а топик оставьте в `producer`.

**Подводный камень:** преимущество `gzip` по коэффициенту испаряется на мелких batch'ах. На batch'ах 3 KB gzip
достигает ~1.6×, стоя в 10× больше CPU, чем lz4. Коэффициент сжатия зависит от размера batch
гораздо сильнее, чем от выбора кодека.

---

## Разобранный пример: сессия тюнинга, 180 MB/s → 740 MB/s

**Кластер:** 6 брокеров, 16 vCPU, 64 GB RAM, 4× NVMe (JBOD), NIC 10 Gbps.
**Нагрузка:** JSON-записи по 1.2 KB, 24 партиции, RF=3, `acks=all`,
`min.insync.replicas=2`, 400 инстансов producer'а.
**Исходная точка:** устойчивый приём 180 MB/s, produce p99 = 310 мс, брокеры на 85% CPU.
**Цель:** >600 MB/s при p99 ниже 100 мс.

### Базовый замер

```bash
kafka-producer-perf-test.sh \
  --topic perf-test --num-records 20000000 --payload-file sample-1200b.jsonl --throughput -1 \
  --producer-props bootstrap.servers=b1:9092 acks=all \
    batch.size=16384 linger.ms=0 compression.type=none   # 4.2+: --command-property

# 20000000 records sent, 150234.1 records/sec (171.95 MB/sec),
#   309.44 ms avg latency, 1842.00 ms max latency,
#   287 ms 50th, 701 ms 95th, 1104 ms 99th, 1780 ms 99.9th.
```

Диагностика на базовой линии:

| Метрика | Значение | Интерпретация |
|---|---|---|
| `RequestHandlerAvgIdlePercent` | 0.08 | **IO threads насыщены** |
| `NetworkProcessorAvgIdlePercent` | 0.62 | Network threads в порядке |
| `RequestQueueTimeMs` p99 (Produce) | 241 ms | **Задержка — это очередь** |
| `LocalTimeMs` p99 (Produce) | 9 ms | Диск в порядке |
| `RemoteTimeMs` p99 (Produce) | 41 ms | Репликация приемлема |
| `producer: records-per-request-avg` | 2.9 | **Batching фактически выключен** |
| Produce-запросов/сек по кластеру | ~51,000 | Каждый несёт ~3.5 KB |
| CPU брокера | 85%, в основном на обработке запросов | Накладные расходы на запрос, а не работа над байтами |

> **Диагноз:** этот кластер не упирается ни в пропускную способность, ни в диск. Он упирается в *число
> запросов*, каждый из которых почти не несёт данных. Чинить нужно клиента, а не брокер.

### Изменение 1 — batching producer'а

```properties
batch.size=262144      # было 16384
linger.ms=20           # было 0
```

```
20000000 records sent, 382901.4 records/sec (438.19 MB/sec),
  88.12 ms avg latency, 402.00 ms max latency,
  71 ms 50th, 164 ms 95th, 238 ms 99th.
```

| Метрика | До | После | Дельта |
|---|---|---|---|
| Throughput | 172 MB/s | 438 MB/s | **+155%** |
| records-per-request-avg | 2.9 | 196 | +6,660% |
| Produce-запросов/сек | 51,000 | 1,950 | **−96%** |
| `RequestHandlerAvgIdlePercent` | 0.08 | 0.44 | IO threads больше не насыщены |
| `RequestQueueTimeMs` p99 | 241 ms | 18 ms | Очередь разгрузилась |
| p99 latency | 1104 ms | 238 ms | −78% |

**Какая ручка сдвинула какую метрику:** `batch.size` увеличил байты на запрос; `linger.ms` обеспечил,
что batch'и реально заполнялись. Нужны были оба — при `linger.ms=0` увеличенный `batch.size`
никогда не достигался.

### Изменение 2 — сжатие

```properties
compression.type=lz4
```

```
20000000 records sent, 521338.0 records/sec (596.60 MB/sec),
  74.90 ms avg latency, 361.00 ms max latency,
  61 ms 50th, 139 ms 95th, 201 ms 99th.
```

| Метрика | До | После | Дельта |
|---|---|---|---|
| Логический throughput | 438 MB/s | 597 MB/s | +36% |
| `compression-rate-avg` | 1.0 | 0.33 (≈3.0×) | Байты в сети сокращены до трети |
| Фактические байты в сети | 438 MB/s | ~199 MB/s | Fan-out репликации тоже уменьшился в 3× |
| CPU брокера | 61% | 58% | Ниже — меньше байт писать, считать checksum и реплицировать |
| CPU producer'а | 18% | 34% | Затраты переехали на клиента, а их 400 |

**Какая ручка сдвинула какую метрику:** сжатие обменяло CPU producer'ов (распределён по 400
инстансам) на сеть и диск брокеров (сосредоточены на 6 машинах). При RF=3 каждый сэкономленный
произведённый байт экономит три реплицированных.

### Изменение 3 — потоки брокера

`RequestHandlerAvgIdlePercent` был 0.44 — приемлемо, но у машин с 16 vCPU оставался запас, а
`num.io.threads` всё ещё стоял на дефолтных 8 при 4 NVMe-устройствах.

```properties
num.io.threads=16          # было 8  (4 диска, 16 ядер)
num.network.threads=6      # было 3
num.replica.fetchers=4     # было 1  (4 диска, параллельные fetch-потоки)
```

```
20000000 records sent, 611204.7 records/sec (699.47 MB/sec),
  58.31 ms avg latency, 288.00 ms max latency,
  48 ms 50th, 104 ms 95th, 151 ms 99th.
```

| Метрика | До | После | Дельта |
|---|---|---|---|
| Throughput | 597 MB/s | 700 MB/s | +17% |
| `RequestHandlerAvgIdlePercent` | 0.44 | 0.58 | Запас восстановлен |
| `RemoteTimeMs` p99 (Produce) | 38 ms | 16 ms | **`num.replica.fetchers` — follower'ы подтверждают быстрее** |
| `UnderReplicatedPartitions` во время всплесков | 4–11 | 0 | Follower'ы успевают |

**Какая ручка сдвинула какую метрику:** значение имел именно `num.replica.fetchers=4`. При
`acks=all` produce latency включает ожидание follower'ов; один fetcher-поток на брокер-источник
сериализовал репликацию партиций, лежащих на 4 дисках.

### Изменение 4 — тюнинг ОС

```bash
sysctl -w vm.dirty_background_ratio=5     # было 10
sysctl -w vm.dirty_ratio=60               # было 20
sysctl -w vm.max_map_count=262144         # было 65530
sysctl -w net.core.wmem_max=16777216
mount -o remount,noatime /var/kafka-logs
```

```
20000000 records sent, 646118.2 records/sec (739.42 MB/sec),
  52.04 ms avg latency, 194.00 ms max latency,
  44 ms 50th, 91 ms 95th, 127 ms 99th.
```

| Метрика | До | После | Почему |
|---|---|---|---|
| Throughput | 700 MB/s | 739 MB/s | +6% от одного только `noatime` (на одну запись inode меньше на каждое чтение) |
| **Max latency** | 288 ms | 194 ms | `dirty_ratio=20` вызывал периодические затыки из-за синхронного writeback; повышение потолка и снижение фонового порога сделали сброс непрерывным вместо рывков |
| `LocalTimeMs` p99 | 11 ms | 6 ms | Меньше событий блокирующего writeback |

### Итог

| Шаг | Throughput | p99 | Доминирующий эффект |
|---|---|---|---|
| Baseline | 172 MB/s | 1104 ms | Упор в число запросов |
| + batching | 438 MB/s | 238 ms | **Самый большой выигрыш (+155%)** |
| + lz4 | 597 MB/s | 201 ms | В 3× меньше байт в сети, включая репликацию |
| + потоки брокера | 700 MB/s | 151 ms | Параллелизм репликации срезал `RemoteTimeMs` |
| + тюнинг ОС | **739 MB/s** | **127 ms** | Убраны всплески задержки от writeback |
| **Итого** | **+330%** | **−88%** | |

> **Ключевая мысль:** наибольший выигрыш дало двухстрочное изменение на **клиенте** — в кластере, где
> все инстинкты говорили «добавляйте брокеры». Серверный тюнинг дал ~24% от общего результата. Всегда
> смотрите `records-per-request-avg` и разбивку времени запроса, прежде чем заказывать железо.

**Подводный камень:** `kafka-producer-perf-test.sh` с `--record-size` генерирует случайные заглавные
буквы (A–Z), поэтому показанный им коэффициент сжатия не имеет отношения к вашим данным. Оценивая кодек,
используйте `--payload-file` с репрезентативными production-записями.
