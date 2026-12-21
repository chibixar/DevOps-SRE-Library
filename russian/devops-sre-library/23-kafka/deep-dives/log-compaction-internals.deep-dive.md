# Deep Dive: внутреннее устройство log compaction

Compaction превращает append-only лог Kafka в долговечный, воспроизводимый key-value changelog:
для каждого ключа последнее значение живёт вечно; всё перекрытое со временем вычищается.
Устройство файлов сегментов и механика offset'ов считаются известными — см.
`13-messaging-streaming/deep-dives/kafka-internals-partitions-offsets.deep-dive.md`.

---

## Compaction против удаления

```properties
cleanup.policy=delete           # по умолчанию — удалять целые сегменты старше retention
cleanup.policy=compact          # хранить последнее значение по каждому ключу, вечно
cleanup.policy=compact,delete   # оба: компактить И удалять по возрасту старые сегменты целиком
```

| | `delete` | `compact` |
|---|---|---|
| Единица удаления | Целый сегмент | Отдельная запись |
| Триггер | Возраст сегмента / общий размер лога | Доля dirty-байт |
| Гарантия | «Данные за последние N дней» | «Последнее значение для каждого когда-либо записанного ключа» |
| Ограничение размера лога | По времени/размеру | Ограничен **кардинальностью пространства ключей** |
| Offset'ы | Непрерывны в пределах сохранённого диапазона | **Разрежены** — пропуски там, где записи удалены |
| Требует ключей | Нет | **Да** — брокер отклоняет записи с null-ключом |

> **Ключевая мысль:** размер compacted-топика определяется тем, сколько в нём *уникальных ключей*,
> а не тем, сколько данных вы записали. 10 ТБ, записанные по 1 миллиону ключей, сжимаются примерно
> до 1 миллиона записей. 10 ТБ по 10 миллиардам ключей не сжимаются ни во что полезное.

**Подводный камень:** compacted-топик отклоняет записи с `null`-ключом: produce-запрос падает с
`InvalidRecordException`. Записи без ключа, оставшиеся в логе с тех пор, когда топик ещё не был
`compact`, удаляются, когда cleaner переписывает эти сегменты. Убедитесь, что у каждой записи есть
ключ, прежде чем менять `cleanup.policy`.

---

## Анатомия compacted-лога

```
            CLEAN / TAIL                      DIRTY / HEAD
   +---------------------------------+  +-------------------------+
   | already compacted at least once |  | never compacted         |
   | at most one record per key      |  | may contain duplicates  |
   | OFFSETS ARE SPARSE              |  | offsets contiguous      |
   +---------------------------------+  +-------------------------+
   ^                                  ^                           ^
   log start offset            cleaner point                  log end offset
                               (firstDirtyOffset)

   Active segment is NEVER compacted -- it is being written to.
```

| Термин | Определение |
|---|---|
| **Tail / clean-часть** | Всё до cleaner point. Гарантированно не более одной записи на ключ |
| **Head / dirty-часть** | От cleaner point до конца лога. Произвольные дубликаты |
| **Cleaner point** | Offset, до которого compaction завершён. Сохраняется в `cleaner-offset-checkpoint` |
| **Active-сегмент** | Сегмент, в который сейчас идёт запись. Всегда исключён из compaction |
| **Dirty ratio** | `dirty_bytes / (dirty_bytes + clean_bytes)` — метрика-триггер |

```bash
# Сохранённое состояние cleaner'а, по строке на партицию
cat /var/kafka-logs/cleaner-offset-checkpoint
# 0
# 3
# user-profiles 0 184203
# user-profiles 1 177901
# __consumer_offsets 12 9920104
#   ^топик        ^партиция ^cleaner point (firstDirtyOffset)
```

**Подводный камень:** active-сегмент никогда не компактится, поэтому compacted-топик с малым
трафиком может бесконечно хранить дубликаты, если active-сегмент так и не роллится. `segment.ms`
(по умолчанию 7 дней) — страховка; на compacted-топиках его обычно снижают до часов, чтобы head
действительно становился пригодным для очистки.

---

## Потоки cleaner'а

```properties
log.cleaner.enable=true                    # по умолчанию true; ДОЛЖЕН быть включён, иначе ломается __consumer_offsets
log.cleaner.threads=1                      # потоков cleaner'а на брокер
log.cleaner.dedupe.buffer.size=134217728   # 128 МБ ВСЕГО, делятся между всеми потоками cleaner'а
log.cleaner.io.buffer.size=524288          # буфер чтения/записи на поток
log.cleaner.io.max.bytes.per.second=1.7976931348623157E308   # троттлинг (по умолчанию: без ограничений)
log.cleaner.backoff.ms=15000               # сон, когда ни один лог недостаточно dirty
log.cleaner.min.cleanable.ratio=0.5        # порог dirty ratio по умолчанию
log.cleaner.delete.retention.ms=86400000   # хранение tombstone'ов по умолчанию (24 ч)
log.cleaner.min.compaction.lag.ms=0
log.cleaner.max.compaction.lag.ms=9223372036854775807
```

Цикл cleaner'а, для каждого потока:

1. **Выбрать самый dirty лог** — просканировать все compacted-партиции, посчитать dirty ratio,
   выбрать наибольший из превышающих `min.cleanable.dirty.ratio`.
2. **Построить offset map** (проход 1) — см. ниже.
3. **Переписать** (проход 2) — см. ниже.
4. **Зафиксировать** в checkpoint новый cleaner point, подменить файлы, удалить оригиналы.
5. **Сделать паузу** `log.cleaner.backoff.ms`, если ничего не подошло.

```bash
# Здоровье cleaner'а — эти четыре метрики рассказывают всю историю
# kafka.log:type=LogCleanerManager,name=max-dirty-percent
#     -> если упёрлась в 100 и не падает, cleaner застрял или умер
# kafka.log:type=LogCleanerManager,name=time-since-last-run-ms
# kafka.log:type=LogCleaner,name=cleaner-recopy-percent
# kafka.log:type=LogCleaner,name=max-clean-time-secs
# kafka.log:type=LogCleaner,name=max-buffer-utilization-percent
#     -> около 100 означает, что dedupe-буфер слишком мал (см. подводный камень)

grep -i "Cleaner 0" /var/log/kafka/log-cleaner.log | tail -20
```

**Подводный камень:** если поток cleaner'а бросает исключение, он **умирает молча**, а брокер
продолжает работать. Единственные симптомы — `max-dirty-percent` ползёт к 100 и заполняются диски.
На старых версиях одна повреждённая или слишком большая запись могла убить поток навсегда, до
перезапуска брокера. Алертите, когда `time-since-last-run-ms` превышает ~10× `log.cleaner.backoff.ms`.

---

## Триггер: `min.cleanable.dirty.ratio`

```
dirty_ratio = dirty_bytes / (dirty_bytes + clean_bytes)

A partition becomes eligible when:
    dirty_ratio >= min.cleanable.dirty.ratio          (default 0.5)
 OR (now - earliest_dirty_record_timestamp) > max.compaction.lag.ms

A record becomes eligible only when:
    (now - record_timestamp) > min.compaction.lag.ms   (default 0)
```

| Конфиг | По умолчанию | Повышать, когда | Понижать, когда |
|---|---|---|---|
| `min.cleanable.dirty.ratio` | 0.5 | Затраты CPU/IO на очистку важнее диска — очистка реже, но каждый запуск делает больше работы | Нужна быстрая сходимость compaction (changelog'и Streams, конфиг-топики); часто ставят `0.1` |
| `min.compaction.lag.ms` | 0 | Consumer'ам нужно гарантированно видеть каждое промежуточное значение в течение некоторого окна (CDC replay, аудит) | По умолчанию не требуется никогда |
| `max.compaction.lag.ms` | ∞ | — | Регуляторные сроки удаления (GDPR): форсирует compaction даже на почти чистом логе, чтобы tombstone'ы реально подействовали |
| `segment.ms` | 604800000 (7 д) | — | Compacted-топики с малым трафиком, чтобы active-сегмент роллился и становился компактируемым |
| `segment.bytes` | 1073741824 (1 ГиБ) | — | 100–256 МБ на compacted-топиках; cleaner работает с гранулярностью сегмента, и мелкие сегменты компактятся раньше |

> **Ключевая мысль:** `min.cleanable.dirty.ratio=0.5` означает, что compacted-топик может вполне
> законно занимать **вдвое** больше своего compacted-размера, и cleaner ничего не сделает. Это корректное
> поведение, а не баг. Нужна более жёсткая граница — понизьте ratio и примите больший объём I/O cleaner'а.

```bash
# Переопределение на уровне топика
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name user-profiles \
  --add-config 'cleanup.policy=compact,min.cleanable.dirty.ratio=0.1,segment.bytes=134217728,delete.retention.ms=86400000,min.compaction.lag.ms=0'
```

**Подводный камень:** `min.compaction.lag.ms` действует на уровне *записи*, а
`max.compaction.lag.ms` — на уровне *партиции*, и они взаимодействуют. Если задать
`max.compaction.lag.ms` меньше `min.compaction.lag.ms`, получится лог, который вечно стоит в плане
на очистку, но чьи записи никогда не пригодны для неё — cleaner крутится вхолостую.

---

## Проход 1: построение offset map

Cleaner сканирует **dirty**-часть и строит в памяти hash map:
`MD5(key) -> наибольший встреченный offset этого ключа`.

```
SkimpyOffsetMap layout:
  entry = 16-byte MD5 digest + 8-byte offset = 24 bytes
  slots = dedupe.buffer.size / 24, scaled by load factor

  log.cleaner.dedupe.buffer.size = 134217728 (128 MB)
  log.cleaner.io.buffer.load.factor = 0.9
  usable entries ~= 134217728 / 24 * 0.9 ~= 5,033,164 keys
```

| Параметр | Формула | 128 МБ по умолчанию |
|---|---|---|
| Байт на запись | 24 (MD5 + long) | 24 |
| Макс. уникальных ключей за проход очистки | `buffer × load_factor / 24` | ~5.0 млн |
| На поток | Буфер **делится** между `log.cleaner.threads` | 2 потока → ~2.5 млн каждому |

**Что происходит, когда map слишком мала:** cleaner не падает. Он компактит лишь ту часть
dirty-секции, которая помещается, частично продвигает cleaner point и оставляет остальное на
следующий проход. Итог — топик, который никогда не сходится до конца, и стабильно высокий
`cleaner-recopy-percent`: много I/O, мало освобождённого места.

```
Sizing worked out:
  Topic: user-profiles, 24 partitions, 40 million distinct user IDs
  Keys per partition = 40,000,000 / 24 = 1,666,667
  Bytes needed       = 1,666,667 x 24 / 0.9 = 44.4 MB per partition cleaned
  With log.cleaner.threads=2, each needs 44.4 MB -> buffer must be >= 88.8 MB
  Default 128 MB: adequate. At 200M keys it would NOT be.

  log.cleaner.dedupe.buffer.size=268435456    # 256 MB, headroom for growth
```

> **Ключевая мысль:** размер dedupe-буфера определяется **уникальными ключами в dirty-секции
> одной партиции**, а не размером топика и не общим числом ключей. Разбить высококардинальный
> compacted-топик на большее число партиций — законный способ уместить набор ключей каждой
> партиции в буфер.

**Подводный камень:** `log.cleaner.dedupe.buffer.size` берётся из **JVM heap** и выделяется
заранее. Поднять его до 1 ГБ на брокере с `-Xmx6g` — значит навсегда отдать шестую часть heap. Увеличивайте
`-Xmx` синхронно или уменьшайте `log.cleaner.threads`, чтобы на поток доставалось больше того же буфера.

---

## Проход 2: переписывание

Построив map, cleaner проходит сегменты **с начала лога** (а не с cleaner point — clean tail нужно
перепроверить, поскольку ключ из tail мог быть перекрыт в head) и пишет выжившие записи в новые
файлы сегментов `.cleaned`.

```
For each record R at offset O with key K:
    map_offset = offsetMap.get(K)

    KEEP  if  map_offset == null                    (key not in dirty section at all)
    KEEP  if  O >= map_offset                       (this IS the latest occurrence)
    DROP  if  O <  map_offset                       (superseded by a later write)

    Additional rule for tombstones (value == null):
    KEEP  if  batch has no delete horizon yet (stamp now + delete.retention.ms) or now < horizon
    DROP  otherwise                                  (tombstone has served its purpose)
```

Хореография на уровне файлов — причина, по которой compaction устойчив к сбоям:

```
1. write      00000000000000000000.log.cleaned      (survivors only)
               00000000000000000000.index.cleaned
               00000000000000000000.timeindex.cleaned
2. flush + fsync the .cleaned files
3. rename     *.cleaned  ->  *.swap
4. delete     the original *.log / *.index / *.timeindex
5. rename     *.swap     ->  *.log / *.index / *.timeindex

On restart, the broker's recovery logic completes any interrupted sequence by
inspecting which of .cleaned / .swap exist.
```

Ещё два поведения, важных в эксплуатации:

- **Группировка сегментов** — cleaner объединяет несколько мелких сегментов после compaction в
  один выходной сегмент размером до `segment.bytes`, не давая compacted-логу выродиться в
  тысячи крошечных файлов.
- **Offset'ы сохраняются, а не перенумеровываются** — выжившая запись сохраняет исходный offset.
  Поэтому в compacted-логах есть пропуски, и consumer не должен считать, что `offset+1` существует.

**Подводный камень:** compaction временно требует места на диске под копии `.cleaned`
**в дополнение** к оригиналам. Compacted-партицию на диске, заполненном на 95%, скомпактить нельзя —
операция, которая освободила бы место, сначала требует свободного места. Закладывайте запас,
равный clean-размеру самой большой партиции.

---

## Tombstone'ы и `delete.retention.ms`

**Tombstone** — запись с ненулевым ключом и значением `null`. Она означает «этот ключ
удалён».

```
Why tombstones can't be removed immediately:

  t=0    producer sends  (user-42, null)      <- delete user 42
  t=0    consumer C is 6 hours behind
  t=1m   cleaner runs, removes BOTH the old (user-42, {...}) value
         AND the tombstone, because the tombstone is "just another superseded record"
  t=6h   consumer C reaches this part of the log
         -> C sees NOTHING about user-42
         -> C's local materialised view STILL CONTAINS user-42 with its old value
         -> PERMANENT divergence; C never learns about the delete
```

Решение — двухфазный жизненный цикл tombstone'а:

```
Phase A  (compaction run 1)
   The tombstone SUPERSEDES the old value -> old value removed.
   The tombstone itself is RETAINED, and the segment's last-modified
   timestamp is recorded.

   <------------- delete.retention.ms (default 86400000 = 24 h) ------------->
   During this window, any consumer reading the log WILL observe the tombstone.

Phase B  (a later compaction run, after the window)
   The tombstone itself is removed. The key now has no trace in the log.
```

| Конфиг | Область | По умолчанию | Значение |
|---|---|---|---|
| `delete.retention.ms` | Топик | 86400000 (24 ч) | Минимальное время хранения tombstone'а *после* compaction, который сделал его единственной записью по своему ключу |
| `log.cleaner.delete.retention.ms` | Брокер | 86400000 | Кластерное значение по умолчанию для параметра выше |

> **Ключевая мысль:** `delete.retention.ms` — настройка **корректности**, а не хранения. Она
> должна превышать максимально возможное отставание любого consumer'а — включая consumer,
> который отключён на обслуживание и вернётся позже. Выставляйте её по максимально допустимому
> простою consumer'а, а не по тому, что даёт самые маленькие диски.

Расчёт значения:

```
  Max consumer downtime tolerated         : 24 h  (overnight deploy window)
  Longest observed restore/rebuild time   : 4 h   (Streams state store restore)
  Safety factor                           : 2x
  delete.retention.ms = (24 + 4) * 2 = 56 h -> 201600000
```

**Подводный камень:** отсчёт времени **не** начинается в момент записи tombstone'а. Он начинается,
когда очередной запуск compaction обрабатывает содержащий его сегмент. На топике с
`min.cleanable.dirty.ratio=0.5` и малым объёмом записи до первого compaction могут пройти недели —
так что tombstone может жить гораздо дольше, чем подсказывает `delete.retention.ms`. И наоборот,
для требований в духе GDPR «должно исчезнуть за N дней» одного `delete.retention.ms` недостаточно;
нужен ещё `max.compaction.lag.ms`, чтобы compaction гарантированно произошёл.

---

## `cleanup.policy=compact,delete`

Работают обе политики. Compaction хранит последнее значение по каждому ключу; затем удаление
убирает целые сегменты старше `retention.ms`, независимо от того, была ли там единственная копия ключа.

```
retention.ms = 7 days, cleanup.policy = compact,delete

  Day 0   key "A" written, value v1
  Day 1-6 no further writes for "A"
  Day 7   the segment holding (A, v1) ages out and is DELETED
          -> key "A" is GONE even though v1 was its latest value
```

| Политика | Семантика | Применение |
|---|---|---|
| `compact` | Последнее значение по ключу, **вечно** | Changelog'и Streams, конфиг-топики, `__consumer_offsets` |
| `compact,delete` | Последнее значение по ключу, **в течение `retention.ms`** | Changelog'и windowed store, CDC с ограничением по времени, любое пространство ключей, неограниченно растущее со временем |
| `delete` | Окно всех записей по времени/размеру | Потоки событий |

Законный сценарий — **неограниченные пространства ключей**: windowed store в Kafka Streams
порождает новый ключ на каждую пару `(key, window)`, поэтому пространство ключей растёт вечно, и
чистый compaction никогда не ограничил бы лог. Правильная политика — `compact,delete` с
`retention.ms` ≥ retention окна, и Streams автоматически ставит её для windowed changelog'ов.

**Подводный камень:** `compact,delete` на топике, который для кого-то является источником истины, —
это тихая потеря данных. Ключ, не обновлявшийся в течение `retention.ms`, исчезает. Никогда не
применяйте её к топику с материализованным состоянием, где «давно не обновлялся» — норма.

---

## Основные сценарии применения

| Сценарий | Ключ | Значение | Зачем compaction |
|---|---|---|---|
| **Changelog state store в Streams** | Ключ store | Последнее состояние | Восстановление = replay changelog'а. Compaction ограничивает время восстановления до O(уникальных ключей), а не O(всех обновлений) |
| **`__consumer_offsets`** | `(group, topic, partition)` | Последний закоммиченный offset | Встроенный compacted-топик; поэтому `log.cleaner.enable=false` ломает consumer group'ы |
| **`__transaction_state`** | `transactional.id` | Последнее состояние транзакции | Тот же механизм для transaction coordinator |
| **CDC / зеркало базы данных** | Первичный ключ | Последний образ строки | Полный снимок таблицы получается чтением с offset 0 |
| **Топик конфигурации / feature flags** | Ключ конфига | Последнее значение | Новый инстанс сервиса загружает весь конфиг чтением топика |
| **Топик-кэш сущностей** | ID сущности | Последняя версия сущности | Consumer'ы строят полную локальную lookup-таблицу из одного лишь лога |

> **Ключевая мысль:** именно compaction делает идею «лог и есть база данных» практичной. Без него
> перестроить материализованное представление — значит проиграть все когда-либо сделанные
> изменения. С ним вы проигрываете примерно по одной записи на ключ.

**Подводный камень:** `__consumer_offsets` по умолчанию компактится с `segment.bytes=104857600` и
`min.cleanable.dirty.ratio=0.5` и имеет 50 партиций. На кластере с большим числом consumer group,
часто коммитящих offset'ы, это нередко самый нагружающий cleaner топик на брокере — и если cleaner
на нём отстаёт, поиск offset'ов замедляется и координация групп деградирует. Когда cleaner
выглядит нездоровым, первым делом проверьте dirty ratio этого топика.

---

## Разобранный пример: трассировка запуска compaction

**Топик:** `user-profiles`, партиция 0, `cleanup.policy=compact`,
`segment.bytes=4096` (крошечный, для примера; 4.0+ отклоняет значения меньше 1 MB), `delete.retention.ms=86400000`,
`min.cleanable.dirty.ratio=0.5`. «Сейчас» — `2026-03-15T12:00:00Z`.

### До: содержимое лога

```
SEGMENT 00000000000000000000.log      (clean, last compacted 2026-03-10)
+--------+-----------+-------------------------+----------------------+
| Offset | Key       | Value                   | Timestamp            |
+--------+-----------+-------------------------+----------------------+
|   0    | user-001  | {"tier":"free"}         | 2026-03-01T08:00:00Z |
|   3    | user-002  | {"tier":"free"}         | 2026-03-01T09:00:00Z |
|   7    | user-003  | {"tier":"pro"}          | 2026-03-02T10:00:00Z |
|  11    | user-004  | {"tier":"free"}         | 2026-03-02T11:00:00Z |
+--------+-----------+-------------------------+----------------------+
   note the sparse offsets: 1,2,4,5,6,8,9,10 were removed in an earlier run

SEGMENT 00000000000000000012.log      (dirty)
+--------+-----------+-------------------------+----------------------+
|  12    | user-001  | {"tier":"pro"}          | 2026-03-11T08:00:00Z |
|  13    | user-005  | {"tier":"free"}         | 2026-03-11T09:00:00Z |
|  14    | user-002  | NULL  (tombstone)       | 2026-03-11T10:00:00Z |
|  15    | user-001  | {"tier":"enterprise"}   | 2026-03-12T08:00:00Z |
|  16    | user-006  | {"tier":"pro"}          | 2026-03-12T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000017.log      (dirty)
+--------+-----------+-------------------------+----------------------+
|  17    | user-003  | NULL  (tombstone)       | 2026-03-13T08:00:00Z |
|  18    | user-005  | {"tier":"pro"}          | 2026-03-13T09:00:00Z |
|  19    | user-001  | {"tier":"enterprise"}   | 2026-03-14T08:00:00Z |
|  20    | user-007  | {"tier":"free"}         | 2026-03-14T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000021.log      (ACTIVE — excluded from compaction)
+--------+-----------+-------------------------+----------------------+
|  21    | user-004  | {"tier":"pro"}          | 2026-03-15T08:00:00Z |
|  22    | user-008  | {"tier":"free"}         | 2026-03-15T09:00:00Z |
+--------+-----------+-------------------------+----------------------+
```

### Проверка пригодности

```
clean_bytes (segment 0)        = 1,840
dirty_bytes (segments 12, 17)  = 4,120     [active segment excluded from BOTH]
dirty_ratio = 4120 / (4120 + 1840) = 0.691

0.691 >= min.cleanable.dirty.ratio (0.5)  ->  ELIGIBLE
```

### Проход 1 — offset map по dirty-секции (offset'ы 12–20)

```
MD5(key) -> latest offset in dirty range

  user-001 -> 19        (seen at 12, 15, 19; keep highest)
  user-002 -> 14        (tombstone)
  user-003 -> 17        (tombstone)
  user-005 -> 18        (seen at 13, 18)
  user-006 -> 16
  user-007 -> 20

6 entries x 24 bytes = 144 bytes of a 128 MB buffer. Trivially fits.
```

### Проход 2 — переписывание, начиная с offset 0

| Offset | Ключ | Поиск в map | Применённое правило | Вердикт |
|---|---|---|---|---|
| 0 | user-001 | 19 | `0 < 19` → перекрыта | **DROP** |
| 3 | user-002 | 14 | `3 < 14` → перекрыта tombstone'ом | **DROP** |
| 7 | user-003 | 17 | `7 < 17` → перекрыта tombstone'ом | **DROP** |
| 11 | user-004 | *отсутствует* | Нет в dirty-секции → последняя известная | **KEEP** |
| 12 | user-001 | 19 | `12 < 19` | **DROP** |
| 13 | user-005 | 18 | `13 < 18` | **DROP** |
| 14 | user-002 | 14 | `14 == 14`, tombstone, ему уже 4 дня, но это *первый* compaction, который его обрабатывает, поэтому отсчёт retention начинается **сейчас** | **KEEP** (tombstone, отсчёт пошёл) |
| 15 | user-001 | 19 | `15 < 19` | **DROP** |
| 16 | user-006 | 16 | `16 == 16` | **KEEP** |
| 17 | user-003 | 17 | `17 == 17`, tombstone, отсчёт пошёл сейчас | **KEEP** (tombstone) |
| 18 | user-005 | 18 | `18 == 18` | **KEEP** |
| 19 | user-001 | 19 | `19 == 19` | **KEEP** |
| 20 | user-007 | 20 | `20 == 20` | **KEEP** |
| 21, 22 | — | — | Active-сегмент, не обрабатывается | **KEEP** (не тронуты) |

### После: содержимое лога

```
SEGMENT 00000000000000000000.log      (new clean tail; grouped into one segment)
+--------+-----------+-------------------------+----------------------+
|  11    | user-004  | {"tier":"free"}         | 2026-03-02T11:00:00Z |
|  14    | user-002  | NULL  (tombstone)       | 2026-03-11T10:00:00Z |
|  16    | user-006  | {"tier":"pro"}          | 2026-03-12T09:00:00Z |
|  17    | user-003  | NULL  (tombstone)       | 2026-03-13T08:00:00Z |
|  18    | user-005  | {"tier":"pro"}          | 2026-03-13T09:00:00Z |
|  19    | user-001  | {"tier":"enterprise"}   | 2026-03-14T08:00:00Z |
|  20    | user-007  | {"tier":"free"}         | 2026-03-14T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

SEGMENT 00000000000000000021.log      (active, unchanged)
+--------+-----------+-------------------------+----------------------+
|  21    | user-004  | {"tier":"pro"}          | 2026-03-15T08:00:00Z |
|  22    | user-008  | {"tier":"free"}         | 2026-03-15T09:00:00Z |
+--------+-----------+-------------------------+----------------------+

Records: 15 -> 9     Offsets present: 11,14,16,17,18,19,20,21,22
cleaner point advanced to 21
```

Обратите внимание: `user-004` теперь встречается **дважды** — на offset 11 (clean tail) и на
offset 21 (active-сегмент). Это ожидаемо и корректно: active-сегмент не подлежал очистке, поэтому
дубликат доживает до следующего запуска после того, как этот сегмент будет роллирован.

### Следующий запуск, через 24+ часа

Первый запуск в `2026-03-15T12:00:00Z` установил delete horizon на 24 ч позже; следующий compaction
происходит `2026-03-17T03:00:00Z` (на 39 ч позже, за пределами `delete.retention.ms` в 24 ч):

| Offset | Ключ | Вердикт | Причина |
|---|---|---|---|
| 11 | user-004 | **DROP** | Перекрыта offset 21, который теперь компактируем |
| 14 | user-002 | **DROP** | Tombstone старше `delete.retention.ms` — удалён окончательно |
| 17 | user-003 | **DROP** | То же |
| 16, 18, 19, 20 | — | KEEP | Всё ещё последние для своих ключей |
| 21, 22 | — | KEEP | Последние для `user-004`, `user-008` |

```
Final state: 6 records for 6 distinct live keys.
  user-001 -> enterprise   (offset 19)
  user-005 -> pro          (offset 18)
  user-006 -> pro          (offset 16)
  user-007 -> free         (offset 20)
  user-004 -> pro          (offset 21)
  user-008 -> free         (offset 22)
  user-002, user-003 -> absent entirely (deleted, tombstones reclaimed)

15 records written originally -> 6 retained. Steady-state size == key cardinality.
```

### Проверяем самостоятельно

```bash
# Дамп сегмента с видимыми ключами
kafka-dump-log.sh --files /var/kafka-logs/user-profiles-0/00000000000000000000.log \
  --print-data-log --deep-iteration
# offset: 14 position: 212 CreateTime: 1773223800000 keySize: 8 valueSize: -1 ...
#   payload: null              <- valueSize: -1 И ЕСТЬ маркер tombstone'а

# Наблюдать за движением dirty ratio
# JMX kafka.log:type=LogCleanerManager,name=max-dirty-percent

# Форсировать compaction для теста: записать достаточно, чтобы ratio превысил порог,
# затем временно понизить порог
kafka-configs.sh --bootstrap-server b1:9092 --alter --entity-type topics \
  --entity-name user-profiles --add-config min.cleanable.dirty.ratio=0.01

# Прочитать результат compaction с самого начала
kafka-console-consumer.sh --bootstrap-server b1:9092 --topic user-profiles \
  --from-beginning --property print.key=true --property print.offset=true \
  --property print.timestamp=true
```

**Подводный камень:** `kafka-console-consumer.sh` печатает tombstone'ы как ключ со значением
`null`, что визуально неотличимо от буквальной строки `"null"` в JSON-payload. Добавьте
`--property null.literal=<TOMBSTONE>` или смотрите `valueSize: -1` в выводе `kafka-dump-log.sh`,
когда различие важно — путаница между ними приводила к реальным инцидентам, когда
десериализатор принимал tombstone за битую запись и ронял consumer в цикле.
