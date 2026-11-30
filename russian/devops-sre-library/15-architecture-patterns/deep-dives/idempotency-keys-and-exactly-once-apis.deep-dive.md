# Глубокое погружение: ключи идемпотентности и exactly-once API

(Покрытие идемпотентных consumer'ов в `13-messaging-streaming` рассматривает дублирующуюся доставку **сообщений** в асинхронных, построенных на очередях системах. Этот deep-dive рассматривает структурно похожую, но отдельную проблему для **синхронных HTTP API**: клиент не может определить, достиг ли его собственный запрос сервера и был ли им обработан, потому что именно *ответ*, а не запрос, был потерян при передаче.)

## Проблема: клиент не может отличить «никогда не дошёл» от «обработан, ответ потерян»

Клиент делает изменяющий HTTP-запрос (например, `POST /charges` для списания с карты клиента), и соединение завершается по таймауту до прихода какого-либо ответа. С точки зрения клиента, есть как минимум три неразличимые возможности:

```
1. The request never reached the server at all (network failure before the server
   received anything) -- retrying is completely safe.
2. The request reached the server, was processed, and SUCCEEDED, but the response
   never made it back to the client (server crashed after committing but before
   replying; a network partition on the return path) -- retrying naively would
   cause a SECOND charge.
3. The request reached the server and FAILED, but the failure response itself
   was lost in transit -- retrying may be safe or unsafe depending on the
   specific failure's nature.
```

Клиент не может определить только по таймауту, какая из этих трёх произошла — это прямой пример проблемы частичного отказа, рассмотренной в общем виде в `distributed-systems-failure-modes.deep-dive.md` («вы не можете отличить медленный узел от мёртвого узла»), применённой конкретно к паре запрос/ответ, а не к живучести узла.

**Почему это важно:** наивная логика retry (см. раздел «Retry и Backoff» в Tier 1 `architecture-patterns.md`) явно построена на предположении, что повторяемая операция идемпотентна.

- **Реальная стоимость** — для списания платежа неидемпотентный retry в сценарии 2 выше вызывает настоящее, реальное дублирующее списание, а не теоретический граничный случай.
- **Назначение ключа** — сделать retry в сценарии 2 безопасным, без необходимости клиенту когда-либо корректно определять, какой из трёх сценариев реально произошёл.

---

## Механизм: ключи, генерируемые клиентом, дедупликация на стороне сервера

Клиент генерирует уникальный ключ (обычно UUID) **один раз**, до первой попытки, и отправляет его с каждой попыткой той же логической операции — включая retry. Сервер использует этот ключ для распознавания «это тот же логический запрос, что и раньше», независимо от того, был ли ответ на предыдущую попытку клиента когда-либо получен.

```http
POST /charges HTTP/1.1
Idempotency-Key: 7c1a9e34-6f21-4b8a-9d02-5e441a9f0c3e
Content-Type: application/json

{"customer_id": "cust-884", "amount": 4500, "currency": "USD"}
```

```
Client-side behavior:
1. Generate idempotency_key = uuid4() ONCE, before the first attempt.
2. Send the request with that key.
3. On timeout/connection failure (not an explicit error response): retry with
   the EXACT SAME key, not a new one.
4. On receiving an explicit error response: do NOT retry with the same key
   if the error indicates a non-retryable business failure (e.g. "card declined")
   -- only retry for genuinely transient/ambiguous failures (timeouts, 5xx, connection resets).
```

**Подводный камень:** ключ идемпотентности должен генерироваться **клиентом**, до первой попытки.

- **Ломается, если** — сервер генерирует ключ, или клиент генерирует новый ключ на каждом retry; тогда у сервера нет способа распознать retry как «ту же логическую операцию» в отличие от действительно новой.
- **Самая распространённая ошибка реализации** — обращение с ключом идемпотентности как с присвоенным сервером ID запроса (полезным для трассировки, но бесполезным для дедупликации), а не как с принадлежащим клиенту, стабильным при retry токеном.

---

## Реализация на стороне сервера: атомарная проверка-и-запись относительно побочного эффекта

Сервер должен атомарно проверить, был ли данный ключ идемпотентности уже обработан, и если нет, записать его как «в процессе» или «завершён» в **той же транзакции**, что и сам побочный эффект (списание) — выполнение этого как двух отдельных, неатомарных шагов заново вносит ровно ту race condition, которую ключи идемпотентности призваны устранить.

```sql
-- Table storing idempotency key state, keyed by the client-provided key
CREATE TABLE idempotency_keys (
  key              TEXT PRIMARY KEY,
  status           TEXT NOT NULL,  -- 'in_progress' | 'completed' | 'failed'
  response_body    JSONB,
  response_status  INT,
  created_at       TIMESTAMPTZ NOT NULL,
  locked_until     TIMESTAMPTZ  -- for the in-flight race below
);
```

```python
def handle_charge_request(idempotency_key, payload):
    with db.transaction():
        # Claim the key first: the PRIMARY KEY lets exactly one request insert it.
        claimed = db.query(
            "INSERT INTO idempotency_keys (key, status, created_at, locked_until) "
            "VALUES (%s, 'in_progress', now(), now() + interval '60 seconds') "
            "ON CONFLICT (key) DO NOTHING RETURNING key",
            idempotency_key
        )
        if not claimed:
            existing = db.query("SELECT status, response_body, response_status FROM idempotency_keys WHERE key = %s", idempotency_key)
            if existing.status == "completed":
                # Already processed -- return the ORIGINAL response, do not re-charge.
                return existing.response_status, existing.response_body
            # A concurrent request with the SAME key is still being processed (or it crashed).
            # See the race-handling and recovery notes below -- do not charge here.
            raise ConcurrentRequestInProgress()

    # Side effect happens OUTSIDE the above transaction, deliberately, since a
    # real payment charge to an external processor cannot itself be part of a
    # local DB transaction -- see the "in-flight" race handling below.
    result = payment_processor.charge(payload)

    db.execute(
        "UPDATE idempotency_keys SET status='completed', response_body=%s, response_status=%s WHERE key=%s",
        result.body, result.status, idempotency_key
    )
    return result.status, result.body
```

**Почему это важно:** `INSERT ... ON CONFLICT DO NOTHING` по первичному ключу — это то, что делает захват ключа атомарным для любого одновременного запроса с тем же ключом. Один `SELECT ... FOR UPDATE` этого не даёт: в PostgreSQL он блокирует только возвращённые строки, поэтому для ещё не существующего ключа не блокирует ничего.

- **При «проверить-затем-вставить»** — два почти одновременных запроса с одним ключом (исходный и retry клиента, перекрывающийся во времени) могут оба увидеть «нет существующей записи».
- **Результат** — двойное списание либо, при уникальном ключе, необработанная ошибка ограничения у проигравшего.

---

## Race condition «в полёте»: дубликат прибывает до завершения первого

Конкретный, действительно хитрый случай: retry клиента прибывает, пока **исходный** запрос ещё обрабатывается (ещё не завершился по таймауту с точки зрения сервера, просто медленный).

- **Обнаружение** — проверка статуса `in_progress` выше справляется с обнаружением этого.
- **Требуемое поведение** — повторённый запрос должен реально **дождаться** завершения исходного и вернуть его результат.
- **Почему не просто выдать ошибку** — это вынудило бы клиента в очередной retry, потенциально бесконечно, если исходный запрос оказывается стабильно медленным.

```python
def handle_charge_request_with_wait(idempotency_key, payload, max_wait_seconds=10):
    for _ in range(max_wait_seconds * 10):  # poll every 100ms
        with db.transaction():
            claimed = db.query("INSERT INTO idempotency_keys (key, status, created_at, locked_until) VALUES (%s, 'in_progress', now(), now() + interval '60 seconds') ON CONFLICT (key) DO NOTHING RETURNING key", idempotency_key)
            if claimed:
                break  # proceed to actually perform the charge below
            existing = db.query("SELECT status, response_body, response_status FROM idempotency_keys WHERE key = %s", idempotency_key)
            if existing.status == "completed":
                return existing.response_status, existing.response_body
        time.sleep(0.1)  # existing.status == 'in_progress' from another concurrent request -- wait and re-poll
    else:
        raise RequestTimeout("original request still in progress after max wait")
    # ... perform charge as before
```

**Подводный камень:** этот подход с ожиданием через polling — осознанный компромисс:

| Вариант | Стоимость |
|---|---|
| Ожидание через polling (этот подход) | Небольшая добавленная задержка для повторённого запроса — вплоть до `max_wait_seconds` для завершения исходного |
| (a) Выполнить второе, дублирующее списание | Ручной возврат средств, эскалация в поддержку, репутационная стоимость |
| (b) Вернуть бесполезную ошибку | Вынуждает клиента в очередной цикл retry |

> **Ключевая мысль:** для платёжного API добавленное ожидание почти всегда корректно — клиент и так собирался подождать несколько лишних секунд через собственную логику retry/backoff.

**Подводный камень — сбой после захвата ключа:** если процесс умирает до финального `UPDATE`, строка навсегда остаётся `in_progress`. Используйте `locked_until` как lease: после его истечения один worker перехватывает ключ условным `UPDATE ... SET locked_until = ... WHERE key = %s AND status = 'in_progress' AND locked_until < now() RETURNING key`. Прежде чем списывать снова, выясните, не произошло ли списание (запросите провайдера или передайте ему тот же idempotency key).

---

## Истечение ключа и компромиссы хранения

Ключи идемпотентности не могут храниться вечно — таблица `idempotency_keys` растёт неограниченно без политики retention, и на практике крайне маловероятно, что клиент повторит запрос с тем же ключом позже некоторого ограниченного, разумного окна после исходной попытки (большинство провайдеров API используют 24-часовое окно retention как общепринятый по индустрии стандарт по умолчанию).

```
Trade-off: retention window too SHORT (e.g. 5 minutes)
  -> a client that retries after a long outage/backoff period (longer than 5
     minutes) generates a NEW idempotency key by the time it retries, defeating
     the deduplication the original key was meant to provide for that specific
     logical operation.

Trade-off: retention window too LONG (e.g. indefinite)
  -> unbounded storage growth, and in practice provides no additional real
     protection beyond a reasonable window, since genuine client retry logic
     essentially never waits that long before either succeeding or giving up
     and surfacing a hard failure to the end user/operator.
```

**Подводный камень:** окно истечения и собственная максимальная длительность retry/backoff клиента должны быть скоординированы.

- **Пример** — клиент повторяет (с экспоненциальным backoff) до 48 часов; сервер истекает ключи идемпотентности через 24 часа.
- **Результат** — retry после отметки в 24 часа обрабатываются как совершенно новые, недедуплицированные запросы, молча заново внося именно тот риск дублирующего списания, который ключ был призван предотвратить.
- **Владение** — межкомандный (клиентская библиотека и серверный API) контракт, который легко рассинхронизировать, если явно не задокументирован и не протестирован.

---

## Разобранный пример: retry после таймаута, который на самом деле был успехом

```
T0: Client generates idempotency_key = "a1b2c3d4-...", sends
    POST /charges {amount: 4500, customer: cust-884} with that key.

T1: Server receives the request, begins processing: records the key as
    in_progress, calls out to the external payment processor.

T2: External payment processor successfully charges the card, returns a
    success confirmation to the server.

T3: Server updates idempotency_keys row to status='completed', writes the
    response body, and attempts to send the HTTP response back to the client.

T4: The TCP connection between client and server is reset (a load balancer's
    connection idle timeout fires at exactly the wrong moment; a transient
    network blip on the response path specifically) -- the success response
    NEVER reaches the client, even though the charge genuinely succeeded and
    is already durably recorded on both the payment processor's side and the
    server's own idempotency_keys table.

T5: Client's HTTP library reports a timeout/connection error (no response
    received) -- from the CLIENT's perspective, this is indistinguishable
    from "the request never reached the server at all."

T6: Client's retry logic fires: resends POST /charges with the SAME
    idempotency_key = "a1b2c3d4-..." (not a new one -- this is the critical
    correct behavior).

T7: Server receives the retried request, looks up idempotency_key
    "a1b2c3d4-...", finds status='completed' from T3, and returns the
    ORIGINAL stored response (the success confirmation) WITHOUT calling the
    payment processor again.

T8: Client receives a successful response on this second attempt and
    considers the operation complete -- the customer was charged exactly
    ONCE (at T2), despite the client having made two separate HTTP requests.
```

**Почему это важно:** без ключа идемпотентности шаг T7 не имел бы способа распознать retry как дубликат уже завершённой операции.

- **Исход** — сервер обрабатывает его как совершенно новый запрос на списание, реально списывая с карты клиента повторно в T7.
- **Кто платит** — клиент (видя два списания в своей выписке) и бизнес (нуждающийся вручную обнаружить и вернуть дубликат).

> **Ключевая мысль:** ценность механизма сконцентрирована именно в этом сценарии — запрос, который **реально завершился успехом**, где было потеряно только подтверждение; единственный самый трудный случай для клиента для корректного рассуждения без серверной помощи.
