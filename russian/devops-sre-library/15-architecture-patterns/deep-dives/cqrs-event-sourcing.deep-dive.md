# Глубокое погружение: CQRS и Event Sourcing

## CQRS: разделение модели записи и модели чтения

Command Query Responsibility Segregation разделяет модель данных сервиса на два отдельных пути: **модель записи** («командная» сторона — валидирует и применяет операции, изменяющие состояние) и **модель чтения** («запросная» сторона — оптимизирована чисто для обслуживания чтений, часто денормализована, часто в совершенно другом хранилище данных, чем модель записи).

```
Traditional (single model):
  Application -> [single schema, serves both reads AND writes] -> one database

CQRS:
  Write path:  Application -> Command Handler -> Write Model (normalized, transactional)
  Read path:   Application -> Query Handler   -> Read Model (denormalized, read-optimized)
  Write Model's changes are propagated to the Read Model asynchronously (a "projection").
```

**Почему это важно:** единая общая модель вынуждает один дизайн схемы одновременно обслуживать две нагрузки с часто резко конфликтующими потребностями:

| Сторона | Хочет | Почему |
|---|---|---|
| Запись | Нормализацию | Избежание аномалий обновления, обеспечение ссылочной целостности, минимизация поверхности, которую должна затрагивать транзакция |
| Чтение | Денормализацию | Предварительно соединённую, предварительно агрегированную, сформированную точно под паттерн запросов конкретного UI или API, избегая дорогих join'ов во время чтения |

> **Ключевая мысль:** CQRS — это явное признание того, что это разные задачи оптимизации — заставлять одну схему обслуживать обе — компромисс, который ухудшается по мере расхождения потребностей масштабирования/формы чтения и записи.

- **Пример** — dashboard для отчётности, которому нужны сложные кросс-сущностные агрегаты, и транзакционный поток оформления заказа, которому нужна строгая консистентность на горстке строк, плохо обслуживаются одной структурой таблиц при высоком масштабе.

**Подводный камень:** CQRS не требует двух разных физических баз данных.

- **Более простая форма** — та же база данных с разными схемами/представлениями (материализованные представления, read-реплики с денормализованными проекционными таблицами) для двух сторон.
- **Опциональный дальнейший шаг** — «два отдельных хранилища данных, возможно полностью разные технологии»; не определяющее требование самого CQRS.
- **Распространённое недопонимание** — смешивание «CQRS» с «обязательно использовать Event Sourcing и NoSQL read-хранилище» переоценивает минимальную сложность паттерна.

---

## Event Sourcing: события как источник истины

Event Sourcing — это дополняющий, но действительно отделимый паттерн: вместо сохранения текущего состояния сущности (строки, которая перезаписывается при каждом обновлении), сохраняется полная, упорядоченная последовательность **событий**, которые привели к этому состоянию — сам журнал событий является источником истины, а текущее состояние всегда является производной, пересобираемой проекцией этого журнала.

```
Traditional state storage:
  accounts table: account_id=42, balance=350.00   (overwritten on every transaction)

Event Sourcing:
  events table (append-only, never updated/deleted):
    event_id=1, account_id=42, type=AccountOpened, amount=0.00,    ts=2026-01-10T09:00:00Z
    event_id=2, account_id=42, type=Deposited,     amount=500.00,  ts=2026-01-12T14:30:00Z
    event_id=3, account_id=42, type=Withdrawn,     amount=150.00,  ts=2026-02-03T11:15:00Z

  Current balance is NOT stored directly -- it's derived by replaying:
  0.00 + 500.00 - 150.00 = 350.00
```

**Пересборка состояния через replay**: чтобы ответить на вопрос «каков текущий баланс счёта 42», система читает каждое событие для этого счёта по порядку и сворачивает их в значение текущего состояния через детерминированную функцию-редьюсер (`apply(state, event) -> new_state`). Это механическое ядро Event Sourcing — текущее состояние никогда не является первичным хранимым артефактом, это всегда вычисление над журналом событий.

```python
def rebuild_account_state(events):
    state = {"balance": 0.0, "status": "closed"}
    for event in events:
        if event.type == "AccountOpened":
            state["status"] = "open"
        elif event.type == "Deposited":
            state["balance"] += event.amount
        elif event.type == "Withdrawn":
            state["balance"] -= event.amount
    return state
```

**Почему это важно:**

- **Audit trail бесплатно** — каждый исторический переход состояния явно записан, а не выводится или теряется при перезаписи.
- **Временные запросы** — отвечает на вопросы, структурно невозможные для модели, хранящей только текущее состояние: «каков был баланс 1 февраля, до снятия» требует replay'я только событий до этой временной метки.
- **Контраст** — тривиально с журналом событий; эффективно невозможно с таблицей состояния, перезаписываемой на месте, если только отдельно не построена поверх неё инфраструктура temporal/версионирования.

---

## Snapshot'ы: ограничение времени replay

Повтор всех событий с начала времён становится реальной проблемой производительности по мере накопления сущностью долгой истории — счёту с 50 000 исторических транзакций требуется сворачивать 50 000 событий каждый раз, когда нужно его текущее состояние, если это не смягчено.

```
Snapshot mechanism:
  Periodically (e.g. every 500 events, or on a time-based schedule), persist the
  CURRENT computed state alongside the event_id it was computed as-of:

  snapshot: account_id=42, as_of_event_id=49500, state={balance: 18420.00, status: open}

  Rebuilding state then only requires:
  1. Load the most recent snapshot (as_of_event_id=49500)
  2. Replay only events AFTER event_id=49500 (not from event_id=1)
```

**Подводный камень:** snapshot — это производный, одноразовый оптимизационный артефакт, а не второй источник истины — он всегда должен быть заново выводим из журнала событий в одиночку.

- **Неверный snapshot (баг редьюсера)** — удалить snapshot и пересчитать его из авторитетного журнала событий; никогда не редактировать snapshot вручную напрямую.
- **Почему это важно** — обращение со snapshot как с независимо авторитетным, даже кратко, подрывает саму причину, по которой Event Sourcing заслуживает доверия как механизм аудита.

> **Ключевая мысль:** статус журнала событий как единственного, append-only источника истины — вся суть; snapshot'ы существуют чисто для производительности replay, никогда для хранения информации, которой журнал ещё не содержит.

---

## Конкретная стоимость сложности: eventual consistency между моделью записи и моделью чтения

Поскольку модель чтения (сторона запросов CQRS, или проекция Event Sourcing) обновляется **асинхронно** после коммита модели записи, существует неотъемлемое, неизбежное окно, в котором модель записи уже приняла и зафиксировала изменение, которое модель чтения ещё не отразила.

```
T0: Write model commits "Deposited $500" event for account 42.
T1: Event is published to the projection pipeline (a queue, a CDC stream).
T2: [some delay -- milliseconds to, under load or during a projection rebuild, much longer]
T3: Read model's materialized "account summary" projection is updated to reflect
    the new $500 balance.

Between T0 and T3, a client reading account 42's balance via the read-model query
path sees the PRE-deposit balance, even though the deposit has already been
durably, irreversibly committed on the write side.
```

**Почему это важно:** это не баг, который нужно устранить инженерными усилиями — это структурная цена, которую принимают CQRS/Event Sourcing в обмен на развязку масштабирования чтения и записи. Любой UI или API, построенный на пути запроса модели чтения, должен быть спроектирован с учётом этого окна устарелости:

| Подход | Поведение |
|---|---|
| «Оптимистичный UI» (правильно) | Показывает собственное только что отправленное изменение пользователя немедленно из самого ответа команды, не дожидаясь, пока проекция модели чтения догонит |
| Наивный повторный запрос (неправильно) | Повторно запрашивает модель чтения сразу после записи, рискуя показать устаревшие данные обратно тому самому пользователю, который только что внёс изменение |

---

## Версионирование схемы события: события неизменяемы и воспроизводятся вечно

Поскольку события никогда не изменяются и не удаляются, а логика редьюсера, интерпретирующая их, может быть воспроизведена против событий, записанных годы назад, изменение схемы события — принципиально более сложная задача, чем изменение схемы изменяемой таблицы — старые события на диске не могут быть задним числом переписаны под новую схему без нарушения гарантии append-only источника истины, на которой держится весь паттерн.

```
Event schema v1: {type: "Deposited", amount: 500.00}
Event schema v2 (adds a currency field, now required by newer reducer logic):
                 {type: "Deposited", amount: 500.00, currency: "USD"}

A reducer rebuilding state from the full event history must still correctly
interpret millions of OLD v1 events that have no currency field at all --
it cannot assume every event matches the latest schema version.
```

**Подходы смягчения**:

| Подход | Механизм |
|---|---|
| Upcasting | Слой трансляции преобразует событие старой схемы в форму новой схемы во время чтения — например, по умолчанию `currency` = `"USD"` для любого события без этого поля, на основе задокументированного исторического предположения |
| Версионированные типы событий | `DepositedV1`, `DepositedV2` как явно разные типы событий, с редьюсером, обрабатывающим оба постоянно |
| Слабосхемная, только аддитивная эволюция | Только когда-либо добавлять опциональные поля, никогда не переименовывать и не перепрофилировать существующие — старые события остаются валидными под новой схемой без необходимости трансляции |

**Подводный камень:** это бремя версионирования постоянно, а не одноразовая стоимость миграции.

- **Почему** — события воспроизводятся бесконечно (пересборка snapshot'а, новая проекция, добавленная годы спустя, регуляторный аудит, требующий полного исторического replay), так что редьюсер должен корректно интерпретировать каждую версию схемы события, когда-либо записанную, навсегда.
- **Самая недооцениваемая стоимость** — это самая недооцениваемая долгосрочная стоимость обслуживания Event Sourcing.
- **Форма отказа** — команды, которые не планируют это с первого изменения схемы, накапливают всё более запутанную, с особыми случаями, логику редьюсера (`if event.get("currency") is None: ...`), разбросанную по тому, что должно быть чистой, декларативной функцией сворачивания состояния.

---

## Разобранный пример: проекция модели чтения отстаёт во время пересборки

Команде нужно добавить новое поле в свою проекцию модели чтения «история заказов клиента» (добавить агрегирующую колонку `total_lifetime_value`, которая ранее не проецировалась). Это требует полной пересборки проекции: replay всей истории событий для каждого клиента, чтобы заполнить новое поле задним числом.

```
T0: Rebuild job starts, begins replaying events from event_id=1 for all 2.4 million
    customers, writing the new projection table as it goes. Estimated full rebuild
    time at current replay throughput: 6 hours.

T0 to T0+6h: The OLD read-model projection continues serving live production
    traffic throughout the rebuild (it is not taken offline -- the rebuild
    populates a NEW projection table in parallel, to be cut over once complete).

T0+2h: A customer places a new order. This generates new events (OrderPlaced,
    PaymentCharged) that are written to the write-model event log in real time,
    as always.

T0+2h+few seconds: The LIVE projection pipeline (the one feeding the OLD,
    currently-serving table) picks up these new events normally and updates
    the old table -- customers using the live system see their new order
    reflected correctly, with no impact from the rebuild running in the background.

    BUT: the REBUILD job, which started at T0 and is replaying historical events
    in event_id order, has not yet reached T0+2h's events in its replay (it's
    still working through events from months earlier in the customer's history,
    since it started from event_id=1). The new projection table, once the
    rebuild eventually reaches and processes this customer's events, WILL
    correctly include this order -- but only once the replay catches up to it,
    potentially hours later than when the order was actually placed.

T0+6h: Rebuild completes, replay has reached the live event stream's current
    position. Cutover: traffic is switched from the old projection table to
    the new one. From this point, the new table is kept current by the same
    live projection pipeline going forward.
```

**Почему это важно:** на протяжении всего 6-часового окна пересборки, по сути, существуют две проекции одного и того же базового журнала событий, каждая по отдельности консистентна с *некоторым* представлением модели записи на момент времени, но не друг с другом.

- **Экспозиция** — любой инструментарий или dashboard, запрашивающий таблицу пересборки в процессе напрямую (а не живую, текущую обслуживающую), видит историю заказов клиента без недавних заказов.
- **Причина** — не потерянные заказы; пересборка просто ещё не дошла до этого места в replay.
- **Общность** — это и есть форма риска устарелости для пользователя при любой полной пересборке проекции: новое отчётное представление, миграция схемы, переобработка исторических событий для исправления бага.

> **Ключевая мысль:** никогда не выставлять проекцию, находящуюся в процессе пересборки, на живой трафик, пока replay полностью не догонит текущую позицию журнала событий — именно так, как это делает шаг cutover в разобранном примере.
