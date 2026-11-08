# Deep Dive: EventBridge, SQS и SNS — внутреннее устройство AWS-мессенджинга

> **Область охвата:** триада управляемого AWS-мессенджинга и выбор между её компонентами.
> Log-style стриминг (Kinesis, Kafka, MSK), теория партиционирования/упорядочивания и эволюция
> схем находятся в `13-messaging-streaming` — в частности
> `13-messaging-streaming/deep-dives/kinesis-vs-kafka-architecture.deep-dive.md` и
> `13-messaging-streaming/deep-dives/fifo-ordering-and-partitioning-strategies.deep-dive.md`.
> Этот файл — о слое очередь/топик/шина и его семантике durability.

---

## Оглавление

- [Таблица решений](#таблица-решений)
- [SQS: Standard vs FIFO](#sqs-standard-vs-fifo)
- [Visibility Timeout: механика и ловушка](#visibility-timeout-механика-и-ловушка)
- [Polling, батчинг и пропускная способность](#polling-батчинг-и-пропускная-способность)
- [DLQ и redrive](#dlq-и-redrive)
- [SNS: fanout и durability](#sns-fanout-и-durability)
- [EventBridge: шины, паттерны, архив, Scheduler](#eventbridge-шины-паттерны-архив-scheduler)
- [Разобранный пример: пайплайн заказов, теряющий события](#разобранный-пример-пайплайн-заказов-теряющий-события)
- [Справочник по эксплуатации](#справочник-по-эксплуатации)

---

## Таблица решений

| | **SQS** | **SNS** | **EventBridge** |
|---|---|---|---|
| Модель | Очередь, точка-точка, pull | Топик, pub-sub, push | Шина событий, pub-sub, push, маршрутизация по содержимому |
| Потребителей на сообщение | Ровно один (на очередь) | Все подписчики | Все совпавшие правила |
| Триггер доставки | Потребитель **опрашивает (polls)** | SNS **проталкивает (pushes)** | EventBridge **проталкивает (pushes)** |
| Durability при недоступном потребителе | Сообщение ждёт до **14 дней** | Повторяется по политике доставки, затем отбрасывается или уходит в DLQ | Повторяется **24 ч**, затем отбрасывается или уходит в DLQ |
| Логика маршрутизации | Отсутствует (идентичность очереди *и есть* маршрутизация) | Политики фильтрации подписки (по атрибутам или телу) | Богатые JSON **event patterns** по всему событию |
| Упорядочивание | Только FIFO-очереди, в пределах message-group | Только FIFO-топики | **Отсутствует** |
| Макс. размер сообщения | 1 МиБ (2 ГБ через Extended Client + S3) | 256 КиБ по умолчанию, до 1 МиБ | 1 МБ |
| Пропускная способность | Standard: ~неограничено; FIFO: 300 сообщ/с (3000 батчами), 70k/с в high-throughput режиме | ~неограничено (standard) | 10 000 PutEvents/с по умолчанию (зависит от региона, можно повысить) |
| Replay | Нет (только DLQ redrive) | Нет | **Да** — архив + replay |
| Инструменты для схем | Отсутствуют | Отсутствуют | **Реестр схем** + обнаружение + генерация кода |
| Сторонние/SaaS-источники | Нет | Нет | **Да** (источники событий партнёров: Datadog, PagerDuty, Zendesk, Shopify…) |
| События AWS-сервисов | Нет | Некоторые сервисы публикуют | **Да** — каждый видимый в CloudTrail API-вызов, плюс нативные события сервисов |
| Планирование | Delay-очереди (≤15 мин), задержка на сообщение | Нет | **EventBridge Scheduler** — cron/rate/одноразово, гранулярность 1 мин, учёт часовых поясов |
| Задержка (типичная) | Низкая, мс (short poll) | Низкая, мс | ~0.5с p50, может быть секунды на p99 |
| Форма тарификации | $0.40 / млн запросов (standard) | $0.50 / млн публикаций + за доставку | $1.00 / млн опубликованных событий (события от AWS-источников бесплатны) |

### Выбор одной фразой для каждого

- **SQS** — «воркер должен сделать это ровно один раз, и мне нужен буфер, поглощающий простой или
  медлительность потребителя».
- **SNS** — «N независимых сторон должны быть уведомлены, и все они — мои».
- **EventBridge** — «что-то произошло; кому интересно, тот подпишется, включая команды и SaaS-
  инструменты, которые я не контролирую, и я хочу маршрутизировать по содержимому так, чтобы
  производитель не знал о потребителях».

> **Ключевая мысль:** реальная ось различий — не «очередь против топика», а **кто владеет
> связанностью (coupling)**. SQS связывает производитель→очередь→один потребитель. SNS связывает
> производитель→топик, где ARN топика производителя — это контракт. EventBridge переворачивает всё
> целиком: производитель испускает *факт* на шину, а потребители объявляют интерес через паттерны —
> у производителя нигде в коде или IaC нет списка потребителей.

**Подводный камень:** все три сервиса регулярно используются *вместе*, а не вместо друг друга.
Production-паттерн почти всегда таков: `производитель → EventBridge или SNS (fanout) → SQS на
каждого потребителя (буфер durability) → вычисления`. Рассматривать выбор как взаимоисключающий —
самая распространённая ошибка проектирования в этой области.

---

## SQS: Standard vs FIFO

| | Standard | FIFO (требуется суффикс `.fifo`) |
|---|---|---|
| Упорядочивание | **Наилучшее усилие (best-effort)**, не гарантировано | Строгое, **в пределах message group ID** |
| Доставка | **At-least-once** (возможны дубликаты) | Exactly-once *обработка* в пределах окна дедупликации |
| Пропускная способность | Почти неограничена | 300 сообщ/с (3 000 батчами по 10); **high-throughput режим**: 70 000 сообщ/с на очередь (зависит от региона), 9 000 на message group |
| Дедупликация | Отсутствует | `MessageDeduplicationId` (явный) или хэш содержимого, окно **5 минут** |
| Параллелизм | Неограниченное число потребителей | Ограничен числом уникальных message group ID |
| Delay-очередь | Да | Да, но **только на уровне очереди** — нет задержки на сообщение |
| Цена | $0.40/млн | $0.50/млн |

### Message group ID — регулятор параллелизма

```
MessageGroupId = "customer#1001"  -->  [m1, m2, m3]  строго упорядочено, одно в обработке одновременно
MessageGroupId = "customer#1002"  -->  [m4, m5]      строго упорядочено, обрабатывается ПАРАЛЛЕЛЬНО с 1001
MessageGroupId = "ALL"            -->  [всё]         строго упорядочено, ФАКТИЧЕСКИ ОДНОПОТОЧНО
```

> **Ключевая мысль:** FIFO-очередь — это не «медленная очередь». Это **N независимых упорядоченных
> очередей**, мультиплексированных поверх одного ресурса, где N — кардинальность ваших message group
> ID. Выбор `MessageGroupId = order_id` даёт массивный параллелизм с упорядочиванием на уровне
> заказа; выбор константы делает систему однопоточной.
>
> Это то же рассуждение о partition key, что и в Kafka — см.
> `13-messaging-streaming/deep-dives/fifo-ordering-and-partitioning-strategies.deep-dive.md`.

### Дедупликация, точно

```bash
aws sqs send-message \
  --queue-url https://sqs.eu-west-1.amazonaws.com/111122223333/orders.fifo \
  --message-body '{"orderId":"ORD-9001","action":"charge"}' \
  --message-group-id "ORD-9001" \
  --message-deduplication-id "ORD-9001-charge-attempt-1"
```

- Если тот же `MessageDeduplicationId` отправлен снова в пределах **5 минут**, SQS принимает
  вызов, возвращает успех и **молча отбрасывает** сообщение.
- При `ContentBasedDeduplication=true` ID дедупликации — это SHA-256 тела, а значит два
  *легитимно идентичных* тела, отправленные с разницей в 4 минуты, схлопываются в одно.

**Подводный камень:** 5-минутное окно дедупликации **не настраивается**. Шторм ретраев
продолжительностью 6 минут доставит дубликаты несмотря на FIFO. «Exactly-once» в SQS FIFO — это
exactly-once *в пределах 5-минутного окна*, не более того. Долговечная идемпотентность по-прежнему
остаётся задачей потребителя — см.
`15-architecture-patterns/deep-dives/idempotency-keys-and-exactly-once-apis.deep-dive.md`.

### Почему standard SQS вообще дублирует

SQS хранит каждое сообщение избыточно на нескольких хостах. Вызов `ReceiveMessage` выбирает
подмножество хостов. Если один хост недоступен в момент, когда приходит `DeleteMessage`, сообщение
может появиться снова. Это не баг, который можно настроить — это цена модели доступности.

**Подводный камень:** каждый потребитель SQS обязан быть идемпотентным, без исключений.
Количество production-инцидентов, вызванных предположением «at-most-once» (дублирующиеся списания,
дублирующиеся письма, двойное списание товара со склада), значительно превышает количество
инцидентов, вызванных потерей сообщений.

---

## Visibility Timeout: механика и ловушка

Когда потребитель получает сообщение, SQS **не** удаляет его. Он скрывает его на
`VisibilityTimeout` секунд. Удаляет его только явный `DeleteMessage`.

```
t=0    ReceiveMessage -> потребитель A получает сообщение, receipt handle R1
       сообщение становится НЕВИДИМЫМ на VisibilityTimeout (по умолчанию 30с)
t=30   если DeleteMessage не пришёл -> сообщение снова становится ВИДИМЫМ
t=30   потребитель B получает ТО ЖЕ сообщение, receipt handle R2
       -> сообщение теперь обрабатывается ДВАЖДЫ одновременно
t=55   потребитель A заканчивает, вызывает DeleteMessage(R1) -> успех, сообщение удалено
t=80   потребитель B заканчивает, вызывает DeleteMessage(R2) -> ReceiptHandleIsInvalid
       (побочные эффекты B уже произошли)
```

| Параметр | По умолчанию | Максимум |
|---|---|---|
| `VisibilityTimeout` | 30с | 12 часов |
| `MessageRetentionPeriod` | 4 дня | 14 дней |
| `ReceiveMessageWaitTimeSeconds` (long poll) | 0 (short poll) | 20с |
| `DelaySeconds` | 0 | 900с (15 мин) |
| `maxReceiveCount` (redrive) | — | 1 000 |
| Сообщений в полёте (standard) | — | 120 000 |
| Сообщений в полёте (FIFO) | — | 120 000 |

> **Ключевая мысль:** ловушка дублирующейся обработки — самый распространённый баг SQS. Она **не**
> сигнализируется ошибкой на happy path — потребитель A успешно завершается в штатном режиме. Вы
> обнаруживаете её позже как дублирующиеся строки, дублирующиеся письма или удвоенные счётчики.
> Симптом в метриках — `ApproximateNumberOfMessagesVisible` отказывается опустошаться, при этом
> воркеры рапортуют об успехе.

### Обнаружение

```bash
# ApproximateReceiveCount > 1 на успешно обрабатываемых сообщениях = у вас есть этот баг
aws sqs receive-message --queue-url $Q \
  --attribute-names ApproximateReceiveCount ApproximateFirstReceiveTimestamp \
  --max-number-of-messages 10
```

CloudWatch: рост `ApproximateAgeOfOldestMessage` при здоровом и ненулевом
`NumberOfMessagesDeleted` — вот отпечаток этого бага.

### Три исправления, в порядке предпочтения

**1. Heartbeat — продлевать видимость, пока работа продолжается.** Правильное исправление для
действительно переменной по длительности работы.

```python
import boto3, threading
sqs = boto3.client("sqs")

def heartbeat(queue_url, receipt_handle, stop_event, extend_to=60, every=20):
    while not stop_event.wait(every):
        sqs.change_message_visibility(
            QueueUrl=queue_url,
            ReceiptHandle=receipt_handle,
            VisibilityTimeout=extend_to,   # НОВОЕ окно, начинающееся сейчас, а не дополнение
        )

def handle(queue_url, msg):
    stop = threading.Event()
    t = threading.Thread(target=heartbeat, args=(queue_url, msg["ReceiptHandle"], stop))
    t.start()
    try:
        do_slow_work(msg["Body"])
        sqs.delete_message(QueueUrl=queue_url, ReceiptHandle=msg["ReceiptHandle"])
    finally:
        stop.set(); t.join()
```

**2. Установить visibility timeout выше p99.9 времени обработки.** Просто, но длинный таймаут
также означает, что сообщение *упавшего* воркера застревает невидимым на столь же долгий срок — вы
меняете риск дублирования на задержку восстановления.

**3. Сделать потребитель идемпотентным.** Обязательно в любом случае; первые два пункта лишь
снижают частоту.

### Специфика Lambda event-source mapping

| Правило | Деталь |
|---|---|
| Visibility timeout vs таймаут функции | Visibility timeout очереди должен быть **≥ в 6 раз больше таймаута функции** (собственная рекомендация AWS, и консоль требует ≥ таймаута функции) |
| Удаление | Lambda удаляет сообщения **только если весь обработчик батча завершился успешно** |
| Частичные сбои | Без `ReportBatchItemFailures` **одно плохое сообщение переотправляет весь батч из 10** |

```yaml
# Частичный сбой батча — избегает переобработки 9 хороших сообщений
FunctionResponseTypes:
  - ReportBatchItemFailures
```

```python
def handler(event, context):
    failures = []
    for record in event["Records"]:
        try:
            process(record)
        except Exception:
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}
```

**Подводный камень:** без `ReportBatchItemFailures` одно отравленное сообщение в батче из 10
вызывает переотправку всех 10, переобработку всех 10 (9 из них избыточно) и инкремент
`ApproximateReceiveCount` у всех 10 — так что 9 здоровых сообщений достигают `maxReceiveCount` и
попадают в DLQ рядом с настоящим сбоем. DLQ, полный абсолютно валидных сообщений, — признак именно
этой неправильной конфигурации.

---

## Polling, батчинг и пропускная способность

| | Short polling (`WaitTimeSeconds=0`) | Long polling (`WaitTimeSeconds=1..20`) |
|---|---|---|
| Поведение | Выбирает подмножество хостов, возвращается немедленно — возможно, пусто, даже когда сообщения есть | Ждёт до N секунд прихода сообщения; опрашивает все хосты |
| Пустые получения | Часты → оплачиваемые запросы впустую | Редки |
| Задержка на пустой очереди | Мгновенный пустой ответ, затем ваш цикл засыпает | Возвращается, как только сообщение приходит |
| Стоимость | Может быть **в 10–100 раз выше** на простаивающих очередях | Минимальна |

```bash
aws sqs set-queue-attributes --queue-url $Q \
  --attributes ReceiveMessageWaitTimeSeconds=20
```

**Подводный камень:** short polling — **значение по умолчанию** (`ReceiveMessageWaitTimeSeconds=0`).
Простаивающая очередь, опрашиваемая в плотном цикле 20 воркерами, генерирует ~миллионы
оплачиваемых пустых получений в день. Это одна из самых распространённых находок типа «почему SQS
вообще в моём отчёте о расходах» — см. `20-finops-cost-optimization`.

---

## DLQ и redrive

Dead-letter queue — обычная очередь SQS, указанная в **redrive-политике** исходной очереди.
Сообщения переносятся туда после `maxReceiveCount` попыток получения.

```json
{
  "deadLetterTargetArn": "arn:aws:sqs:eu-west-1:111122223333:orders-dlq",
  "maxReceiveCount": 5
}
```

```bash
aws sqs set-queue-attributes --queue-url $ORDERS_Q --attributes '{
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:eu-west-1:111122223333:orders-dlq\",\"maxReceiveCount\":\"5\"}"
}'

# Redrive обратно в исходную очередь (нативно с ноября 2021 — кастомный скрипт не нужен)
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:eu-west-1:111122223333:orders-dlq \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks --source-arn arn:aws:sqs:eu-west-1:111122223333:orders-dlq
```

### Правила, которые кусаются

- DLQ FIFO-очереди **тоже должна быть FIFO**; DLQ standard-очереди должна быть standard.
- В standard-очередях `MessageRetentionPeriod` DLQ отсчитывается от **исходного времени постановки**,
  а не от попадания в DLQ (FIFO при переносе сбрасывает метку). Standard-сообщение, которое 3 дня безуспешно пыталось обработаться в исходной
  очереди с 4-дневным retention, имеет в DLQ **1 день** в запасе, а не 4.
- Всегда устанавливайте retention DLQ на максимум **14 дней**. Это ничего не стоит и является
  разницей между расследованием сбоя и гаданием о нём.

> **Ключевая мысль:** `ApproximateNumberOfMessagesVisible` на DLQ должна алертиться при **> 0**, а
> не при каком-то пороге. DLQ — это бинарный сигнал: либо ваша система справляется со всем, либо
> нужен взгляд человека. Пороговые алерты на DLQ существуют потому, что команды устали от шума, что
> означает — они отключили единственный недвусмысленный сигнал корректности, который у них был.

**Подводный камень:** DLQ с `maxReceiveCount=1` превращает каждый транзиентный сбой (500-мс
всплеск БД) в dead letter. `maxReceiveCount` от 3 до 5 в сочетании с visibility timeout,
достаточно долгим для реального backoff между попытками, — обычный баланс. Обратите внимание, что
SQS не даёт **никакого экспоненциального backoff** между переотправками — интервал равен ровно
visibility timeout, каждый раз.

---

## SNS: fanout и durability

### Протоколы подписки

| Протокол | Durable? | Политика повторов |
|---|---|---|
| **SQS** | **Да** — сообщение сохраняется в очереди | SNS повторяет в SQS; сама SQS затем хранит его до 14 дней |
| **Lambda** | **Нет** — попытка доставки в памяти | Async Lambda: 2 повтора за ~3 мин, затем собственный async DLQ Lambda / on-failure destination |
| **HTTP/S** | Нет | 3 повтора по умолчанию; кастомная политика — до 100, суммарно не дольше 3 600 с |
| **Email / Email-JSON** | Нет | Наилучшее усилие |
| **SMS** | Нет | Наилучшее усилие |
| **Kinesis Data Firehose** | Буферизовано | Firehose обрабатывает свою доставку сам |
| **Mobile push** | Нет | Наилучшее усилие |

### Standard vs FIFO топики

| | Standard-топик | FIFO-топик |
|---|---|---|
| Упорядочивание | Наилучшее усилие | В пределах message group |
| Дедупликация | Нет | Окно 5 мин |
| Разрешённые подписчики | Все протоколы | **Только SQS-очереди**: FIFO сохраняет порядок и дедупликацию; standard допустима без них |
| Пропускная способность | Почти неограничена | 300 сообщ/с (3 000 батчами) |

### Политики фильтрации

```json
{
  "eventType":   ["order.created", "order.updated"],
  "totalAmount": [{ "numeric": [">=", 1000] }],
  "region":      [{ "anything-but": ["test-region"] }]
}
```

По умолчанию политика фильтрации инспектирует **атрибуты сообщения**. Установите
`FilterPolicyScope=MessageBody`, чтобы фильтровать сам payload:

```bash
aws sns set-subscription-attributes --subscription-arn $SUB \
  --attribute-name FilterPolicyScope --attribute-value MessageBody
```

### Канонический durable-fanout: SNS → SQS

```
                        +--> SQS: inventory-q   --> воркер инвентаря
PutEvents / Publish     |
  производитель --> SNS -+--> SQS: billing-q     --> воркер биллинга
                        |
                        +--> SQS: analytics-q   --> firehose
                        |
                        +--> SQS: email-q       --> воркер email
```

Каждый подписчик получает **собственный буфер**. Недоступность, медлительность или редеплой
одного потребителя никак не влияет на остальных и ничего не теряет.

Требуется: политика ресурса очереди должна разрешать SNS отправлять в неё, с ограничением по
source ARN.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "sns.amazonaws.com" },
    "Action": "sqs:SendMessage",
    "Resource": "arn:aws:sqs:eu-west-1:111122223333:billing-q",
    "Condition": { "ArnEquals": { "aws:SourceArn": "arn:aws:sns:eu-west-1:111122223333:order-events" } }
  }]
}
```

Включите **raw message delivery**, иначе каждому потребителю придётся разворачивать конверт SNS:

```bash
aws sns set-subscription-attributes --subscription-arn $SUB \
  --attribute-name RawMessageDelivery --attribute-value true
```

**Подводный камень:** SNS → Lambda выглядит проще и требует на один ресурс меньше, именно поэтому
его продолжают выбирать. Он даёт ~3 минуты повторов, а затем событие исчезает. Любой сбой
нижестоящего сервиса длиннее 3 минут — это **тихая, невосстановимая потеря данных**: replay не из
чего. Разобранный ниже пример прослеживает это в точности.

---

## EventBridge: шины, паттерны, архив, Scheduler

### Типы шин

| Шина | Получает |
|---|---|
| `default` | Все события AWS-сервисов в аккаунте, плюс ваши вызовы `PutEvents` |
| Кастомная шина | Только то, что вы отправляете туда через `PutEvents`, или пересылку между аккаунтами/организациями |
| Шина партнёрских событий | SaaS-события партнёров (Datadog, PagerDuty, Shopify, Auth0, …) |

### Структура события

```json
{
  "version": "0",
  "id": "7bf73129-1428-4cd3-a780-95db273d1602",
  "detail-type": "order.created",
  "source": "com.example.orders",
  "account": "111122223333",
  "time": "2026-11-29T09:14:03Z",
  "region": "eu-west-1",
  "resources": ["arn:aws:dynamodb:eu-west-1:111122223333:table/Orders"],
  "detail": {
    "orderId": "ORD-9001",
    "customerId": "CUST-1001",
    "totalAmount": 1499.00,
    "currency": "EUR",
    "items": [{ "sku": "SKU-7", "qty": 2 }]
  }
}
```

Только `detail-type`, `source` и `detail` — ваши. Остальное задаёт EventBridge.

### Event patterns

Паттерны совпадают по **структуре**, а не по языку запросов. Поле, названное в паттерне, должно
существовать и совпадать; ненаправленные поля игнорируются.

```json
{
  "source": ["com.example.orders"],
  "detail-type": ["order.created"],
  "detail": {
    "totalAmount": [{ "numeric": [">", 1000] }],
    "currency": ["EUR", "GBP"],
    "customerId": [{ "prefix": "CUST-" }],
    "items": { "sku": [{ "anything-but": { "prefix": "TEST-" } }] },
    "promoCode": [{ "exists": false }]
  }
}
```

| Matcher | Пример |
|---|---|
| Точное совпадение | `["order.created"]` |
| `prefix` / `suffix` | `[{"prefix": "CUST-"}]` |
| `anything-but` | `[{"anything-but": ["test"]}]` |
| `numeric` | `[{"numeric": [">=", 100, "<", 1000]}]` |
| `exists` | `[{"exists": false}]` |
| `cidr` | `[{"cidr": "10.0.0.0/8"}]` |
| `equals-ignore-case` | `[{"equals-ignore-case": "EUR"}]` |
| `wildcard` | `[{"wildcard": "ORD-*-EU"}]` |
| `$or` | альтернация верхнего уровня по полям |

```bash
# Протестировать паттерн против примера события БЕЗ деплоя правила
aws events test-event-pattern \
  --event-pattern file://pattern.json \
  --event file://sample-event.json
```

### Цели, повторы и DLQ

- До **5 целей на правило**.
- Повтор по умолчанию: **24 часа / 185 попыток** с экспоненциальным backoff.
- DLQ на каждую цель (SQS-очередь) перехватывает то, что исчерпало повторы.
- **Input transformers** переформатируют событие до того, как оно достигнет цели.

```json
{
  "Rule": "high-value-orders",
  "Targets": [{
    "Id": "fraud-review-queue",
    "Arn": "arn:aws:sqs:eu-west-1:111122223333:fraud-review",
    "DeadLetterConfig": { "Arn": "arn:aws:sqs:eu-west-1:111122223333:eb-dlq" },
    "RetryPolicy": { "MaximumRetryAttempts": 20, "MaximumEventAgeInSeconds": 3600 },
    "InputTransformer": {
      "InputPathsMap": { "oid": "$.detail.orderId", "amt": "$.detail.totalAmount" },
      "InputTemplate": "{\"order\":\"<oid>\",\"amount\":<amt>,\"reason\":\"high-value\"}"
    }
  }]
}
```

### Архив и replay — возможность, которой нет ни у SQS, ни у SNS

```bash
aws events create-archive \
  --archive-name orders-archive \
  --event-source-arn arn:aws:events:eu-west-1:111122223333:event-bus/orders \
  --retention-days 90 \
  --event-pattern '{"source":["com.example.orders"]}'

aws events start-replay \
  --replay-name backfill-analytics-20261129 \
  --event-source-arn arn:aws:events:eu-west-1:111122223333:archive/orders-archive \
  --event-start-time 2026-11-20T00:00:00Z \
  --event-end-time 2026-11-21T00:00:00Z \
  --destination '{"Arn":"arn:aws:events:eu-west-1:111122223333:event-bus/orders",
                  "FilterArns":["arn:aws:events:eu-west-1:111122223333:rule/orders/analytics-sink"]}'
```

| Свойство replay | Поведение |
|---|---|
| Упорядочивание | **Не гарантировано** — воспроизведённые события приходят не по порядку |
| Область целей | `FilterArns` ограничивает replay конкретными правилами — критично, иначе вы повторно триггерите биллинг |
| Скорость | Быстрее реального времени; без контроля темпа |
| Идемпотентность | Полностью ваша забота |

> **Ключевая мысль:** архив+replay — причина, по которой EventBridge правильный выбор для нового
> потребителя, которому нужны исторические данные. Подключение аналитического сервиса к SNS-fanout
> даёт ему только события начиная с сегодняшнего дня. В EventBridge вы воспроизводите последние 90
> дней только в правило этого потребителя.

### EventBridge Scheduler

Отдельный от правил с расписаниями сервис, строго лучший выбор для нового функционала.

| | Правило с `ScheduleExpression` | **EventBridge Scheduler** |
|---|---|---|
| Расписаний на аккаунт | Ограничено квотой правил | **1 000 000** |
| Цели | Типы целей EventBridge | **270+ AWS API** через universal target |
| Одноразовые расписания | Нет | **Да** (`at(...)`) |
| Учёт часового пояса / DST | Нет (только UTC) | **Да** |
| Гибкое временное окно | Нет | Да — распределяет вызовы, избегая thundering herd |
| Автоудаление после завершения | Нет | Да |

```bash
aws scheduler create-schedule \
  --name nightly-reconciliation \
  --schedule-expression "cron(0 2 * * ? *)" \
  --schedule-expression-timezone "Europe/Dublin" \
  --flexible-time-window '{"Mode":"FLEXIBLE","MaximumWindowInMinutes":15}' \
  --target '{"Arn":"arn:aws:lambda:eu-west-1:111122223333:function:reconcile",
             "RoleArn":"arn:aws:iam::111122223333:role/SchedulerInvokeRole",
             "RetryPolicy":{"MaximumRetryAttempts":3}}'
```

### Реестр схем

EventBridge может **обнаруживать** схемы из трафика на шине и генерировать типизированные
привязки кода.

```bash
aws schemas create-discoverer --source-arn arn:aws:events:eu-west-1:111122223333:event-bus/orders
aws schemas list-schemas --registry-name discovered-schemas
aws schemas get-code-binding-source \
  --registry-name discovered-schemas \
  --schema-name com.example.orders@order.created \
  --language Python36 --output-file bindings.zip
```

**Подводный камень:** доставка в EventBridge — **at-least-once без какой-либо гарантии
упорядочивания** — даже best-effort в пределах одного источника. Два события, опубликованные с
разницей в 500 мс, могут прийти в обратном порядке. Любой потребитель, зависящий от
последовательности, должен нести версию/временную метку в payload и сам отклонять обновления не по
порядку. Команды, мигрирующие с Kafka, регулярно предполагают, что упорядочивание переживёт
миграцию; это не так.

---

## Разобранный пример: пайплайн заказов, теряющий события

### Наивный дизайн v1

```
POST /orders
   |
   v
order-service --publish--> SNS-топик: order-events
                               |
                               +--> Lambda: update-inventory
                               +--> Lambda: send-confirmation-email
                               +--> Lambda: write-to-analytics
```

Три Lambda, три подписки SNS, без очередей. Проходит код-ревью, потому что мал, проходит
нагрузочное тестирование, потому что ничего не падает, и работает восемь месяцев.

### Инцидент

**Контекст:** Чёрная пятница. ~400 заказов/минуту устойчиво. Lambda `update-inventory` пишет в
таблицу DynamoDB и вызывает внутренний API ценообразования.

| Время (UTC) | Событие |
|---|---|
| 14:02:00 | Деплой pricing API вносит баг пула соединений. Он начинает возвращать `504` через 30с. |
| 14:02:10 | Вызовы `update-inventory` начинают упираться в 30-секундный таймаут Lambda. |
| 14:02:10 | SNS помечает доставку как неудавшуюся. **Начинается повтор async-вызова Lambda: попытка 2 через ~1 мин, попытка 3 ещё через ~2 мин.** |
| 14:05:30 | Все три попытки для когорты 14:02:00 исчерпаны. On-failure destination не настроен. **Эти события пропали.** |
| 14:02–14:19 | Pricing API остаётся сломан 17 минут. |
| 14:19:00 | Pricing API откатан. `update-inventory` мгновенно восстанавливается и начинает успешно обрабатывать *новые* заказы. |
| 14:21:00 | Дашборды выглядят зелёными. Частота ошибок — ноль. Никто не получает алерт. |
| **На следующий день** | Сверка склада обнаруживает **~6 800 заказов**, по которым инвентарь так и не был списан. Перепродажа товара по 140 SKU. |

### Точная трассировка сбоя

```
order-service --> SNS.Publish("order.created", ORD-88421)   [SNS возвращает 200 — производитель считает, что готово]
   |
   SNS --> Lambda.Invoke(update-inventory, async)
             попытка 1  14:02:11  -> Task timed out after 30.00 seconds
             попытка 2  14:03:14  -> Task timed out after 30.00 seconds
             попытка 3  14:05:27  -> Task timed out after 30.00 seconds
             DestinationConfig.OnFailure = null
             DeadLetterConfig            = null
             ==> событие ОТБРОШЕНО. Никаких следов нигде, кроме счётчика Invocations/Errors.
```

**Что сделало это невидимым:**

1. Производитель получил `200` от SNS. С точки зрения производителя событие было доставлено.
2. `send-confirmation-email` и `write-to-analytics` завершились успешно — клиенты получили письма
   по заказам, которые так и не попали в инвентарь, что *хуже*, чем заметный простой.
3. Нет долговечного артефакта. Нет глубины очереди, нет DLQ, нет архива. Единственное
   свидетельство — всплеск метрики `Errors` на одной Lambda, и единственный способ узнать, *какие*
   заказы потеряны, — сравнить таблицу заказов с учётным реестром инвентаря постфактум.
4. Единственный существовавший алерт — `Lambda Errors > 0` — сработал, был подтверждён как
   «проблема pricing API, откатываем» и закрыт, когда ошибки вернулись к нулю. Никто не связал
   «ошибки прекратились» с «17 минут событий были уничтожены».

### Количественная оценка потерь

```
400 заказов/мин x 17 мин             = 6 800 опубликованных событий
Каждое успешно достигло SNS           = 6 800 попыток доставки SNS
Каждое исчерпало 3 async-попытки      = 20 400 неудачных вызовов
Восстановимых событий впоследствии    = 0
```

### Исправление v2: SNS → SQS → Lambda

```
POST /orders
   |
   v
order-service --publish--> SNS-топик: order-events
                               |
          +--------------------+--------------------+
          v                    v                    v
   SQS: inventory-q      SQS: email-q        SQS: analytics-q
   (retention 14д)        (retention 14д)     (retention 14д)
          |                    |                    |
          v                    v                    v
   Lambda update-inventory  Lambda email      Firehose -> S3
          |
          v  после maxReceiveCount=5
   SQS: inventory-dlq (14д)
```

Воспроизведение того же инцидента на v2:

| Время | Поведение v2 |
|---|---|
| 14:02:00 | SNS доставляет в `inventory-q`. Сообщение **долговечно сохранено**. |
| 14:02:11 | Lambda event-source mapping забирает его; функция упирается в таймаут. `DeleteMessage` не выдан. |
| 14:02:11 + visibility timeout (180с) | Сообщение снова становится видимым. `ApproximateReceiveCount` = 2. |
| 14:02–14:19 | Повторы продолжаются. Сообщения, исчерпавшие `maxReceiveCount=5`, попадают в `inventory-dlq` — **всё ещё долговечны, всё ещё воспроизводимы**. Сообщения, всё ещё в цикле, остаются в основной очереди. |
| 14:02:30 | **Срабатывает алерт `ApproximateAgeOfOldestMessage > 60с`.** Это алерт *на бэклог*, категорически отличный от алерта на счётчик ошибок: он говорит «работа не выполняется», что и есть реальное условие, видимое пользователю. |
| 14:19:00 | Pricing API восстанавливается. Lambda вычерпывает бэклог с настроенным параллелизмом. |
| 14:24:00 | Основная очередь на нуле. DLQ держит ~1 900 сообщений, исчерпавших повторы. |
| 14:25:00 | `aws sqs start-message-move-task --source-arn <dlq-arn>` воспроизводит их. |
| 14:31:00 | **Ноль потерянных заказов.** |

Конфигурация Lambda event-source mapping, делающая это возможным:

```hcl
resource "aws_lambda_event_source_mapping" "inventory" {
  event_source_arn                   = aws_sqs_queue.inventory.arn
  function_name                      = aws_lambda_function.update_inventory.arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 5
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config { maximum_concurrency = 50 }  # защищает pricing API от шторма при вычерпывании бэклога
}

resource "aws_sqs_queue" "inventory" {
  name                       = "inventory-q"
  visibility_timeout_seconds = 180            # >= 6x таймаута функции в 30с
  message_retention_seconds  = 1209600        # 14 дней

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.inventory_dlq.arn
    maxReceiveCount     = 5
  })
}
```

### v3: зачем EventBridge, если SNS→SQS уже работает

SNS→SQS решает проблему durability. Она не решает проблему **связанности (coupling)** или
**ретроактивного подключения**.

| Требование, возникающее на 9-м месяце | SNS→SQS | EventBridge |
|---|---|---|
| Команда фрода хочет только заказы > €1 000 | Новая подписка + политика фильтрации, или фильтрация в их потребителе | Правило с `numeric`-паттерном — ноль изменений в производителе |
| Команда фрода хочет последние 30 дней таких заказов для backfill модели | **Невозможно** — ничего не сохранено | `start-replay`, ограниченный их правилом |
| Команда партнёра в другом AWS-аккаунте хочет эти события | Подписка SNS между аккаунтами + правка политики топика | Цель кросс-аккаунтной шины, или правило на уровне организации |
| Datadog должен получать события заказов | Кастомный Lambda-пересыльщик | Нативный API destination |
| Кто-то должен задокументировать форму события | Страница в wiki, которая устаревает | Реестр схем + обнаружение + сгенерированные привязки |

### Три правила, закодированные в этом примере

1. **Push-цель без собственного долговечного буфера — это дизайн с потерей данных.** SNS→Lambda,
   EventBridge→Lambda и SNS→HTTP разделяют это свойство.
2. **Алертите по возрасту бэклога, не по счётчику ошибок.** `ApproximateAgeOfOldestMessage`
   переживает ловушку «ошибки вернулись к нулю», которая скрывала этот инцидент целый день.
3. **Частичный успех по веткам fanout хуже полного сбоя.** Письма ушли по заказам, которые так и
   не были выполнены. Очереди на каждого потребителя делают каждую ветку независимо
   восстановимой, а не независимо дырявой.

**Подводный камень:** добавление SQS между SNS и Lambda меняет профиль упорядочивания и задержки.
Вы приобретаете durability и теряете ~десятки-сотни миллисекунд, плюс теперь у вас есть очередь,
чью глубину нужно мониторить, и чей visibility timeout нужно держать в синхронизации с таймаутом
функции. Это реальная операционная стоимость — и она однозначно оправдана для всего, чья потеря
является бизнес-событием.

---

## Справочник по эксплуатации

```bash
# --- SQS ---
aws sqs get-queue-attributes --queue-url $Q --attribute-names All
aws sqs get-queue-attributes --queue-url $Q --attribute-names \
  ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateAgeOfOldestMessage
aws sqs purge-queue --queue-url $Q            # cooldown 60с; необратимо
aws sqs start-message-move-task --source-arn $DLQ_ARN

# --- SNS ---
aws sns list-subscriptions-by-topic --topic-arn $T
aws sns get-subscription-attributes --subscription-arn $SUB
aws sns publish --topic-arn $T --message file://msg.json \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"order.created"}}'

# --- EventBridge ---
aws events put-events --entries file://events.json
aws events list-rules --event-bus-name orders
aws events list-targets-by-rule --rule high-value-orders --event-bus-name orders
aws events test-event-pattern --event-pattern file://p.json --event file://e.json
aws events describe-rule --name high-value-orders --event-bus-name orders
```

### Алерты, которые стоит иметь

| Метрика | Namespace | Алерт на |
|---|---|---|
| `ApproximateAgeOfOldestMessage` | `AWS/SQS` | `> SLO` (настоящий сигнал бэклога) |
| `ApproximateNumberOfMessagesVisible` (DLQ) | `AWS/SQS` | `> 0` |
| `NumberOfMessagesSent` vs `NumberOfMessagesDeleted` | `AWS/SQS` | устойчивое расхождение |
| `NumberOfNotificationsFailed` | `AWS/SNS` | `> 0` |
| `NumberOfNotificationsFilteredOut-InvalidAttributes` | `AWS/SNS` | `> 0` (некорректные публикации) |
| `FailedInvocations` | `AWS/Events` | `> 0` |
| `InvocationsSentToDlq` | `AWS/Events` | `> 0` |
| `ThrottledRules` | `AWS/Events` | `> 0` |

### Лимиты, которые стоит запомнить

| Лимит | Значение |
|---|---|
| Макс. размер сообщения SQS | 1 МиБ (2 ГБ через Extended Client Library + S3) |
| Макс. retention SQS | 14 дней |
| Макс. visibility timeout SQS | 12 часов |
| Макс. задержка SQS | 15 минут |
| Макс. long poll SQS | 20 секунд |
| В полёте SQS (standard / FIFO) | 120 000 / 120 000 |
| Пропускная способность SQS FIFO | 300/с, 3 000/с батчами; high-throughput режим 70 000/с |
| Макс. размер сообщения SNS | 256 КиБ по умолчанию, до 1 МиБ |
| Подписок на топик SNS | 12 500 000 |
| Целей на правило EventBridge | 5 |
| Правил на шину EventBridge | 300 (мягкий лимит) |
| Макс. размер события EventBridge | 1 МБ |
| Окно повторов EventBridge | 24 часа / 185 попыток |
| Retention архива EventBridge | бессрочно или N дней |
| Расписаний на аккаунт Scheduler | 1 000 000 |

**Подводный камень:** SQS (1 МиБ), SNS (256 КиБ по умолчанию) и EventBridge (1 МБ) ограничивают размер сообщения. Стандартный
обходной путь — паттерн **claim-check**: записать payload в S3, опубликовать только
bucket/ключ плюс correlation ID.

SQS Extended Client Library делает это прозрачно для Java; на всех остальных языках это
реализуется вручную — и самописные версии регулярно забывают про правило жизненного цикла S3,
оставляя бакет, который растёт вечно с payload'ами, которые никто никогда больше не прочитает.
