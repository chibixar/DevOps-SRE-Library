# Глубокое погружение: observability AWS — CloudWatch и X-Ray

> **Область:** нативный для AWS observability-стек и его острые углы. Vendor-neutral теория —
> SLO и error budget, кардинальность как общая проблема, архитектура OTel, стандарты распространения
> контекста трассировки, дизайн алертинга — живёт в `09-observability`, особенно в
> `09-observability/deep-dives/cardinality-explosion-and-metric-design.deep-dive.md`,
> `09-observability/deep-dives/opentelemetry-architecture.deep-dive.md` и
> `09-observability/deep-dives/distributed-tracing-propagation.deep-dive.md`. Этот файл —
> о том, во что эти концепции обходятся и как они себя ведут *на AWS*.

---

## Оглавление

- [Метрики CloudWatch: namespace, измерения, кардинальность](#метрики-cloudwatch-namespace-измерения-кардинальность)
- [Разрешение, retention и агрегация](#разрешение-retention-и-агрегация)
- [Metric Math](#metric-math)
- [Алерты: состояния, отсутствующие данные, составные алерты](#алерты-состояния-отсутствующие-данные-составные-алерты)
- [Обнаружение аномалий](#обнаружение-аномалий)
- [CloudWatch Logs: структура, retention, стоимость](#cloudwatch-logs-структура-retention-стоимость)
- [Язык запросов Logs Insights](#язык-запросов-logs-insights)
- [Metric Filters и Subscription Filters](#metric-filters-и-subscription-filters)
- [Embedded Metric Format (EMF)](#embedded-metric-format-emf)
- [X-Ray: сегменты, сэмплирование, карта сервисов](#x-ray-сегменты-сэмплирование-карта-сервисов)
- [AWS Distro for OpenTelemetry (ADOT)](#aws-distro-for-opentelemetry-adot)
- [Разобранный пример: диагностика регрессии задержки](#разобранный-пример-диагностика-регрессии-задержки)
- [Операционный справочник](#операционный-справочник)

---

## Метрики CloudWatch: namespace, измерения, кардинальность

Метрика CloudWatch уникально идентифицируется тройкой **(namespace, имя метрики, точный набор измерений)**.

```
Namespace:  MyApp/Checkout
MetricName: Latency
Dimensions: { Service=checkout, Environment=prod, Endpoint=/v1/orders }
```

> **Ключевая мысль:** измерения (dimensions) — это **не теги, по которым вы фильтруете**. Каждая отдельная *комбинация* значений измерений создаёт **отдельную тарифицируемую кастомную метрику**. `{Service=checkout}` и `{Service=checkout, Environment=prod}` — это две разные метрики с двумя раздельными платежами, и запрос первой **не** агрегирует вторую.

### Стоимость кардинальности, вычислено

Кастомные метрики стоят **$0,30 на метрику в месяц** (первые 10 000; дешевле выше).

| Измерения | Кардинальность каждого | Всего метрик | Месячная стоимость |
|---|---|---|---|
| `Service` | 20 | 20 | $6 |
| `Service` × `Environment` | 20 × 3 | 60 | $18 |
| `Service` × `Environment` × `Endpoint` | 20 × 3 × 40 | 2400 | $720 |
| `+ StatusCode` | × 15 | 36 000 | **$8910** |
| `+ CustomerId` | × 5000 | 180 000 000 | **~$43,7M** |

Один разработчик, добавляющий `CustomerId` «для отладки» — одна строка кода, без флага ревью — производит счёт больше, чем инфраструктура, которую он мониторит.

### Правила, предотвращающие это

| Правило | Причина |
|---|---|
| **Никогда** не помещайте неограниченное значение в измерение | ID пользователя, ID запроса, trace ID, email, session ID, полный путь URL |
| Группируйте значения высокой кардинальности в корзины | `/v1/orders/{id}` а не `/v1/orders/8831`; `2xx/4xx/5xx` а не `200/201/204/400/…` |
| Держите общее количество комбинаций измерений на имя метрики под ~1000 | Сверх этого используйте логи + Logs Insights вместо этого |
| Помещайте контекст высокой кардинальности в **логи**, не в метрики | Строка лога с ID клиента стоит ~$0,0000005; измерение метрики стоит $0,30/месяц навсегда |
| Ограничение 30 измерений на метрику | Жёсткий лимит API |

Vendor-neutral версия этого аргумента — почему кардинальность является фундаментальным драйвером стоимости в каждой системе метрик, не только в CloudWatch — в `09-observability/deep-dives/cardinality-explosion-and-metric-design.deep-dive.md`.

**Подводный камень:** метрики CloudWatch **нельзя удалить**: такого API нет, данные устаревают через **15 месяцев**. Плата пропорциональна часам и начисляется только за часы, когда отправлялись данные, поэтому 500 000 метрик высокой кардинальности за один час стоят около 1/730 их месячной цены, но оставленный работать publisher платит полностью, пока его не остановят.

Задним числом ничего не вычистить, поэтому ревью-барьер должен быть на коде, который *публикует*, а не на дашборде после.

---

## Разрешение, retention и агрегация

| | **Стандартное разрешение** | **Высокое разрешение** |
|---|---|---|
| Гранулярность | 60 секунд | **1 секунда** |
| Как установить | По умолчанию | `StorageResolution=1` на `PutMetricData` |
| Минимальный период алерта | 60 с | **10 с** (и 30 с) |
| Стоимость алерта | $0,10/алерт/месяц | **$0,30**/алерт/месяц |
| Стоимость метрики | $0,30/метрика/месяц | Та же на метрику, но **намного больше вызовов `PutMetricData`** |

### Автоматический rollup и сюрприз исчезновения данных

| Возраст точки данных | Хранится как | Retention |
|---|---|---|
| 0 – 3 часа | 1 секунда (только высокое разрешение) | 3 часа |
| 0 – 15 дней | 1 минута | 15 дней |
| 15 – 63 дня | 5 минут | 63 дня |
| 63 – 455 дней | 1 час | **15 месяцев** |
| > 455 дней | — | Удалено |

> **Ключевая мысль:** дашборд, показывающий график с периодом в 1 минуту поверх 30-дневного окна, молча возвращает **ничего** на дни 16–30, потому что данных с 1-минутным периодом больше не существует в этом возрасте. График не предупреждает вас; он просто становится плоским или пустым. Дашборды, предназначенные для ежемесячного обзора, должны использовать период 5 минут или более грубый, а квартальные обзоры нуждаются в 1 часе.

### Статистики, доступные без дополнительной стоимости

Каждая метрика поддерживает `Average`, `Sum`, `Minimum`, `Maximum`, `SampleCount` и процентили `p0.1`–`p99.9` — но **процентили вычисляются из сырых точек данных**, так что они доступны только там, где существуют сырые точки (и совсем недоступны для метрик, опубликованных как пред-агрегированные значения `StatisticSet`).

**Подводный камень:** `Average` метрики задержки почти всегда неверная статистика, и это дефолт в консоли. Сервис с p50 = 20 мс и p99 = 4000 мс имеет среднее около 60 мс, что выглядит отлично, пока 1% пользователей ждут четыре секунды.

Алертите на `p99` (или лучше, на burn rate SLI — см. `09-observability/deep-dives/alerting-design-burn-rate-multiwindow.deep-dive.md`). Также отметьте, что **усреднение процентиля по периодам математически бессмысленно** — консоль с радостью позволит вам это сделать.

---

## Metric Math

Metric math позволяет алерту или графику вычислять над несколькими метриками.

```json
[
  { "Id": "errors", "MetricStat": {
      "Metric": { "Namespace": "AWS/ApplicationELB", "MetricName": "HTTPCode_Target_5XX_Count",
                  "Dimensions": [{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}] },
      "Period": 60, "Stat": "Sum" }, "ReturnData": false },
  { "Id": "requests", "MetricStat": {
      "Metric": { "Namespace": "AWS/ApplicationELB", "MetricName": "RequestCount",
                  "Dimensions": [{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}] },
      "Period": 60, "Stat": "Sum" }, "ReturnData": false },
  { "Id": "error_rate", "Expression": "100 * (errors / requests)",
    "Label": "5xx error rate %", "ReturnData": true }
]
```

| Функция | Использование |
|---|---|
| `SEARCH('{Namespace,Dim} MetricName="X"', 'Sum', 300)` | Динамическое совпадение метрик — дашборд, автоматически подхватывающий новые инстансы |
| `FILL(m1, 0)` | Заменить отсутствующие точки данных нулём — критично для разреженных метрик ошибок |
| `RATE(m1)` | Скорость изменения в секунду |
| `ANOMALY_DETECTION_BAND(m1, 2)` | Ожидаемая полоса, используемая алертами аномалий |
| `SUM([m1, m2, m3])` | Объединить по метрикам |
| `IF(m1 > 100, 1, 0)` | Условие |
| `SERVICE_QUOTA(m1)` | Значение квоты для метрики использования — алертить при приближении к лимитам |

```
# Алерт, когда вы в пределах 20% от квоты сервиса
e1 = m1 / SERVICE_QUOTA(m1) * 100     # m1 = AWS/Usage ResourceCount
```

**Подводный камень:** `errors / requests` возвращает **нет данных**, когда `requests` равно 0, а не деление на ноль и не 0. Алерт тогда переходит в `INSUFFICIENT_DATA`, а не `OK` — и если `TreatMissingData` установлен в `breaching`, простаивающий в 3 часа ночи сервис кого-то будит.

Идиома — `100 * (FILL(errors, 0) / requests)` в комбинации с `TreatMissingData: notBreaching`, плюс **отдельный** алерт на падение `requests` до нуля, что и является условием, которое реально важно, когда трафик исчезает.

---

## Алерты: состояния, отсутствующие данные, составные алерты

### Состояния и оценка

| Состояние | Значение |
|---|---|
| `OK` | В пределах порога |
| `ALARM` | Нарушение |
| `INSUFFICIENT_DATA` | Недостаточно точек данных для решения |

Ключевые параметры:

| Параметр | Эффект |
|---|---|
| `Period` | Длина каждого окна оценки |
| `EvaluationPeriods` | Сколько недавних окон рассматривается |
| `DatapointsToAlarm` | **M из N** — алерт, если M из последних N окон нарушены |
| `TreatMissingData` | `missing` (по умолчанию) / `notBreaching` / `breaching` / `ignore` |

```bash
# «3 из последних 5 одноминутных периодов выше 1% частоты ошибок»
aws cloudwatch put-metric-alarm \
  --alarm-name checkout-5xx-rate \
  --metrics file://metric-math.json \
  --threshold 1 --comparison-operator GreaterThanThreshold \
  --evaluation-periods 5 --datapoints-to-alarm 3 \
  --treat-missing-data notBreaching \
  --alarm-actions arn:aws:sns:eu-west-1:111122223333:pager \
  --ok-actions arn:aws:sns:eu-west-1:111122223333:pager
```

| `TreatMissingData` | Поведение при пробеле |
|---|---|
| `missing` (по умолчанию) | Пробелы игнорируются при оценке; если **все** периоды отсутствуют → `INSUFFICIENT_DATA` |
| `notBreaching` | Отсутствие считается хорошим — верно для разреженных счётчиков ошибок |
| `breaching` | Отсутствие считается плохим — верно для метрики heartbeat/liveness |
| `ignore` | Алерт сохраняет своё текущее состояние через пробел |

### Составные алерты

Комбинируют алерты булевой логикой. Основное применение — **подавление шума downstream**.

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name checkout-service-degraded \
  --alarm-rule "(ALARM(checkout-5xx-rate) OR ALARM(checkout-p99-latency)) AND NOT ALARM(rds-maintenance-window)" \
  --actions-suppressor rds-failover-in-progress \
  --actions-suppressor-wait-period 120 \
  --alarm-actions arn:aws:sns:eu-west-1:111122223333:pager
```

| Функция | Эффект |
|---|---|
| `AlarmRule` | `ALARM()`, `OK()`, `INSUFFICIENT_DATA()` комбинированные с `AND`/`OR`/`NOT` |
| `ActionsSuppressor` | Назвать другой алерт; пока **он** в `ALARM`, этот составной не предпринимает действий |
| `ActionsSuppressorWaitPeriod` | Grace period перед включением подавления |
| Стоимость | $0,50/составной алерт/месяц |

> **Ключевая мысль:** составные алерты с `ActionsSuppressor` — это то, как вы останавливаете одно failover базы данных от пейджинга восьми владельцев сервисов. Один алерт первопричины (`rds-failover-in-progress`) подавляет восемь алертов-симптомов. Без этого каждый мульти-сервисный инцидент генерирует шторм пейджей, активно мешающий реагированию — см. `10-incident-management/deep-dives/sev-escalation-paging-architecture.deep-dive.md`.

**Подводный камень:** алерт, чья метрика просто **прекращает публиковаться** (приложение упало, агент умер, Lambda перестала вызываться), переходит в `INSUFFICIENT_DATA`, что по умолчанию **вообще не вызывает никаких действий**. Самый опасный сбой — полная тишина — тот, что дефолтная конфигурация игнорирует.

Либо установите `TreatMissingData: breaching` на алерты, критичные для liveness, либо добавьте `--insufficient-data-actions`, указывающий на тот же топик SNS. Аудит на это: `aws cloudwatch describe-alarms --query 'MetricAlarms[?length(InsufficientDataActions)==\`0\`].AlarmName'`.

---

## Обнаружение аномалий

CloudWatch обучает модель на до двух неделях истории, изучая часовую/дневную/недельную сезонность, и производит ожидаемую полосу.

```bash
aws cloudwatch put-anomaly-detector \
  --namespace AWS/ApplicationELB --metric-name TargetResponseTime \
  --dimensions Name=LoadBalancer,Value=app/prod-alb/abc --stat Average \
  --configuration '{"ExcludedTimeRanges":[{"StartTime":"2026-11-27T00:00:00","EndTime":"2026-11-28T23:59:59"}]}'

aws cloudwatch put-metric-alarm --alarm-name latency-anomaly \
  --comparison-operator GreaterThanUpperThreshold \
  --evaluation-periods 3 --datapoints-to-alarm 2 \
  --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB","MetricName":"TargetResponseTime",
      "Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},"Period":300,"Stat":"Average"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 2)","ReturnData":true}]'
```

| Оператор сравнения | Алертит когда |
|---|---|
| `GreaterThanUpperThreshold` | Выше полосы — обычный выбор для задержки/ошибок |
| `LessThanLowerThreshold` | Ниже полосы — трафик исчезает |
| `LessThanLowerOrGreaterThanUpperThreshold` | Любая сторона |

`ExcludedTimeRanges` — это то, как вы останавливаете прошлый инцидент от того, чтобы быть изученным как норма.

**Подводный камень:** обнаружению аномалий нужен **минимум три дня** данных, и оно хорошо работает только на метриках с реальной сезонностью. На метрике, легитимно всплесковой (пакетные задания, маркетинговые кампании, всплески, вызванные деплоями), полоса становится настолько широкой, что реальные инциденты попадают внутрь неё — постоянно зелёный алерт, ничего не обнаруживающий.

Обнаружение аномалий — это *дополнение* к статическим порогам на основе SLO, никогда не замена, и оно никогда не должно быть единственным, что стоит между вами и видимым пользователям аутажем.

---

## CloudWatch Logs: структура, retention, стоимость

```
Группа логов    /aws/lambda/checkout-api          <- retention, KMS, metric filters, подписки задаются ЗДЕСЬ
  Поток логов 2026/11/29/[$LATEST]abc123         <- один на среду выполнения / инстанс / контейнер
    События лога  { timestamp, message }
```

### Форма ценообразования

| Компонент | Цена (eu-west-1, прибл.) |
|---|---|
| **Поступление** (Standard) | **$0,57 / ГБ** |
| Поступление (Essentials, бывший Infrequent Access) | $0,285 / ГБ |
| Хранение | $0,03 / ГБ-месяц (сжато, обычно ~10:1) |
| Запрос Logs Insights | **$0,0057 / ГБ просканировано** |
| Live Tail | $0,01 / минута |
| Data Protection (маскирование PII) | $0,12 / ГБ |

> **Ключевая мысль:** поступление доминирует. При $0,57/ГБ, 1 ТБ/месяц логов — это **$570 в поступлении** и около **$3 в хранении**. Каждый разговор о стоимости CloudWatch Logs на самом деле — разговор о *том, что вы логируете*, не о retention — хотя retention — однокликовое исправление для половины, относящейся к хранению.

### Ловушка никогда-не-истекает

> **Дефолтный retention для каждой группы логов CloudWatch — `Never expire`.**

Группа логов, созданная в 2019 и забытая, всё ещё хранит каждый байт. Аудит на уровне аккаунта:

```bash
# Каждая группа логов без заданного retention, самая большая первой
aws logs describe-log-groups \
  --query 'logGroups[?retentionInDays==null].{Name:logGroupName,GB:storedBytes}' \
  --output json | jq 'sort_by(-.GB) | .[:30] | map({Name, GB: (.GB/1073741824 | floor)})'
```

```bash
# Установить разумное значение по умолчанию по всему аккаунту
aws logs describe-log-groups --query 'logGroups[?retentionInDays==null].logGroupName' --output text \
  | tr '\t' '\n' | while read lg; do
      aws logs put-retention-policy --log-group-name "$lg" --retention-in-days 30
    done
```

Валидные значения retention (всё остальное отклоняется): `1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653`.

### Политика retention по типу лога

| Тип лога | Retention | Обоснование |
|---|---|---|
| Отладка приложения | 7 дней | Исследовано в течение недели или никогда |
| Инфо/ошибки приложения | 30 дней | Покрывает цикл ежемесячного обзора |
| Логи доступа | 30 дней в CW, затем S3 | Объём высокий; S3 + Athena примерно в 20× дешевле для хранения |
| VPC Flow Logs | **Отправлять в S3 напрямую** | Редко стоит ценообразования поступления CloudWatch |
| CloudTrail | 90 дней в CW, 7 лет в S3 | Управляется compliance; S3 Glacier для хвоста |
| Аудит/compliance | Согласно регуляции, в S3 с Object Lock | CloudWatch — не архив |

### Класс логов Essentials (бывший Infrequent Access)

```bash
aws logs create-log-group --log-group-name /aws/app/verbose-debug --log-group-class INFREQUENT_ACCESS
```

Поступление за половину цены. Компромисс: **никаких metric filters, никаких subscription filters, никакого Live Tail, никаких алертов** — только запросы Logs Insights. Верно для высокообъёмных логов, которые вы запрашиваете изредка и по которым никогда не алертите.

**Подводный камень:** перемещение логов в S3 для экономии денег работает, но распространённая реализация — запланированная `create-export-task` — **асинхронна, одна экспортная задача на аккаунт за раз, и не имеет встроенного планирования**.

Надёжный паттерн — **subscription filter → Kinesis Data Firehose → S3** с конвертацией в Parquet, что непрерывно, параллельно, и производит формат, который Athena может эффективно запрашивать. См. `09-observability/deep-dives/log-aggregation-architecture.deep-dive.md`.

---

## Язык запросов Logs Insights

### Структура pipeline

```
fields | filter | stats | sort | limit | parse | display
```

| Команда | Назначение |
|---|---|
| `fields` | Выбрать / вычислить поля |
| `filter` | Булев фильтр (`=`, `!=`, `<`, `like`, `=~`, `in`, `ispresent()`) |
| `stats` | Агрегировать, опционально `by` измерению(ям) |
| `sort` | Упорядочить (`asc` / `desc`) |
| `limit` | Ограничить результаты (максимум 10 000) |
| `parse` | Извлечь поля из неструктурированного текста, glob или regex |
| `dedup` | Дедуплицировать по полям |
| `display` | Финальный выбор столбцов вывода |

### Реальные запросы

**Частота ошибок в минуту:**

```sql
fields @timestamp, @message
| filter @message like /ERROR/
| stats count() as errors by bin(1m)
| sort @timestamp desc
```

**Холодные старты Lambda и их стоимость:**

```sql
filter @type = "REPORT"
| fields @initDuration, @duration, @billedDuration, @maxMemoryUsed / 1000000 as memUsedMB
| filter ispresent(@initDuration)
| stats count() as coldStarts,
        avg(@initDuration) as avgInitMs,
        pct(@initDuration, 99) as p99InitMs,
        max(@initDuration) as maxInitMs
  by bin(5m)
```

**Задержка p50/p90/p99 по эндпоинту из структурированных JSON-логов:**

```sql
fields @timestamp, endpoint, duration_ms, status_code
| filter ispresent(duration_ms)
| stats count() as n,
        pct(duration_ms, 50) as p50,
        pct(duration_ms, 90) as p90,
        pct(duration_ms, 99) as p99,
        max(duration_ms) as worst
  by endpoint
| sort p99 desc
| limit 20
```

**Парсинг неструктурированного лога доступа ALB:**

```sql
parse @message /^(?<type>\S+) (?<time>\S+) (?<elb>\S+) (?<client>\S+) (?<target>\S+) (?<request_processing_time>\S+) (?<target_processing_time>\S+) (?<response_processing_time>\S+) (?<elb_status_code>\S+) (?<target_status_code>\S+)/
| filter elb_status_code = "502"
| stats count() as n by target, target_status_code
| sort n desc
```

**Найти самые медленные запросы и их trace ID:**

```sql
fields @timestamp, @requestId, trace_id, endpoint, duration_ms, customer_id
| filter duration_ms > 3000
| sort duration_ms desc
| limit 50
```

**Корреляция между группами логов по trace ID:**

```bash
aws logs start-query \
  --log-group-names /aws/lambda/checkout-api /aws/ecs/pricing-svc /aws/ecs/inventory-svc \
  --start-time $(date -d '2 hours ago' +%s) --end-time $(date +%s) \
  --query-string 'fields @timestamp, @log, @message
                  | filter trace_id = "1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b"
                  | sort @timestamp asc'
```

Поле `@log` определяет, из какой группы логов пришла каждая строка — именно это делает один запрос кросс-сервисным таймлайном.

### Системные поля

| Поле | Присутствует в |
|---|---|
| `@message` | Все |
| `@timestamp` | Все |
| `@logStream`, `@log` | Все |
| `@ingestionTime` | Все |
| `@requestId`, `@duration`, `@billedDuration`, `@memorySize`, `@maxMemoryUsed`, `@initDuration` | Строки `REPORT` Lambda |

**Подводный камень:** Logs Insights тарифицирует **$0,0057 за ГБ просканировано**, и сканирует **каждый байт в каждой группе логов в диапазоне времени** до применения вашего фильтра. Запрос за 30 дней по группе логов на 2 ТБ стоит около **$11,40 — за выполнение**. Инженер, итерирующий по запросу во время инцидента, может запустить его 30 раз.

Всегда сужайте диапазон времени сначала, всегда сужайте список групп логов, и помещайте самый селективный `filter` сразу после `fields`. Также отметьте **15-минутный таймаут запроса** и **потолок в 10 000 результатов**.

---

## Metric Filters и Subscription Filters

### Metric filters — логи становятся метрикой

```bash
aws logs put-metric-filter \
  --log-group-name /aws/lambda/checkout-api \
  --filter-name payment-declined \
  --filter-pattern '{ $.event = "payment_declined" && $.amount > 100 }' \
  --metric-transformations \
     metricName=PaymentDeclinedHighValue,metricNamespace=MyApp/Checkout,metricValue=1,defaultValue=0,unit=Count
```

| Синтаксис шаблона | Пример |
|---|---|
| Простой текст | `ERROR` |
| Несколько терминов (AND) | `"ERROR" "timeout"` |
| OR | `?ERROR ?WARN` |
| Исключить | `ERROR -debug` |
| Поле JSON | `{ $.level = "ERROR" }` |
| JSON числовое | `{ $.duration_ms > 1000 }` |
| JSON составное | `{ $.level = "ERROR" && $.service = "checkout" }` |
| Разделено пробелами | `[ip, user, timestamp, request, status_code=5*, size]` |

**`defaultValue=0` критичен.** Без него метрика публикует **ничего**, когда нет совпадения, так что алерт сидит в `INSUFFICIENT_DATA` вместо `OK`, а `Sum` за спокойный период возвращает нет данных, а не ноль.

### Subscription filters — логи становятся потоком

```bash
aws logs put-subscription-filter \
  --log-group-name /aws/ecs/checkout \
  --filter-name to-firehose \
  --filter-pattern '' \
  --destination-arn arn:aws:firehose:eu-west-1:111122223333:deliverystream/logs-to-s3 \
  --role-arn arn:aws:iam::111122223333:role/CWLtoFirehose
```

| Назначение | Использование |
|---|---|
| **Kinesis Data Streams** | Fan-out к нескольким потребителям, воспроизведение |
| **Kinesis Data Firehose** | → S3 / OpenSearch / Splunk / Datadog, с конвертацией в Parquet |
| **Lambda** | Трансформация, маршрутизация, алертинг в реальном времени |
| **Межаккаунтное назначение** | Центральный аккаунт логирования |

| Лимит | Значение |
|---|---|
| Subscription filters на группу логов | **5** |
| Subscription filters на уровне аккаунта | 1 на аккаунт |
| Пропускная способность к назначению Lambda | Ограничена конкурентностью Lambda |

**Подводный камень:** записи, доставленные subscription filter, **закодированы в base64 и сжаты gzip**, упакованы в JSON-конверт. Каждый потребитель должен декодировать и распаковать перед тем, как что-либо делать. Написанные вручную Lambda-потребители, делающие `json.loads(event['awslogs']['data'])` напрямую, падают немедленно.

Баг второго порядка — забыть, что один batch может содержать события из **нескольких потоков логов** — производит потребителей, молча атрибутирующих все строки первому увиденному потоку.

```python
import base64, gzip, json

def handler(event, context):
    payload = base64.b64decode(event["awslogs"]["data"])
    data = json.loads(gzip.decompress(payload))
    # data["logGroup"], data["logStream"], data["logEvents"][]
    for e in data["logEvents"]:
        process(data["logGroup"], data["logStream"], e["timestamp"], e["message"])
```

---

## Embedded Metric Format (EMF)

EMF позволяет вам выдавать **структурированную строку лога**, которую CloudWatch автоматически парсит в метрики — без вызова API `PutMetricData`, без дополнительной задержки, без throttling.

```json
{
  "_aws": {
    "Timestamp": 1764412923000,
    "CloudWatchMetrics": [{
      "Namespace": "MyApp/Checkout",
      "Dimensions": [["Service"], ["Service", "Endpoint"]],
      "Metrics": [
        { "Name": "Latency",     "Unit": "Milliseconds" },
        { "Name": "ItemCount",   "Unit": "Count" }
      ]
    }]
  },
  "Service": "checkout",
  "Endpoint": "/v1/orders",
  "Latency": 142,
  "ItemCount": 3,
  "customerId": "CUST-1001",
  "orderId": "ORD-9001",
  "traceId": "1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b"
}
```

### Почему это правильный дефолт для кастомных метрик

| | API `PutMetricData` | **EMF** |
|---|---|---|
| Сетевой вызов в пути запроса | **Да** — добавляет задержку, может упасть, может throttle'иться | **Нет** — просто строка лога в stdout |
| Throttling | 500 TPS на аккаунт на регион (по умолчанию) | Нет |
| Модель стоимости | $0,30/метрика/месяц + вызовы API | Поступление логов + $0,30/метрика/месяц |
| Контекст высокой кардинальности | Невозможен (становится тарифицируемой метрикой) | **Да** — дополнительные поля только для логов, запрашиваемы в Logs Insights, **не тарифицируются как метрики** |
| Атомарность со строкой лога | Отдельно | Та же запись |
| Работает в Lambda | Да, но добавляет вызовы SDK, чувствительные к холодному старту | Да, `print()` достаточно |

> **Ключевая мысль:** массив `Dimensions` — это массив **массивов** — каждый внутренний массив является отдельным *набором* измерений, и каждый набор производит собственную метрику. `[["Service"], ["Service","Endpoint"]]` создаёт 2 семейства метрик, не 1.
>
> Критически важно, что **поля, присутствующие в JSON, но не перечисленные в `Dimensions`, хранятся только как поля лога**: `customerId`, `orderId` и `traceId` выше полностью запрашиваемы с Logs Insights и стоят **ничего** как метрики. Это чистое разделение «агрегированного сигнала» от «контекста высокой кардинальности», которое чистые системы метрик не могут выразить.

```python
from aws_embedded_metrics import metric_scope

@metric_scope
def handler(event, context, metrics):
    metrics.set_namespace("MyApp/Checkout")
    metrics.set_dimensions({"Service": "checkout", "Endpoint": "/v1/orders"})
    metrics.put_metric("Latency", 142, "Milliseconds")
    metrics.put_metric("ItemCount", 3, "Count")
    # Высокая кардинальность — только лог, нулевая стоимость метрики
    metrics.set_property("customerId", "CUST-1001")
    metrics.set_property("orderId", "ORD-9001")
    metrics.set_property("traceId", get_trace_id())
```

**Подводный камень:** EMF не освобождает вас от дисциплины кардинальности. Всё, что вы помещаете в массив `Dimensions`, всё ещё является тарифицируемой кастомной метрикой со всей той же мультипликацией. Дисциплина такая: **измерения = ограниченные перечисления; всё остальное = обычные свойства.** Причина, по которой EMF помогает, в том, что он делает дешёвый вариант (свойство лога) таким же простым в написании, как дорогой, вместо требования второго API.

---

## X-Ray: сегменты, сэмплирование, карта сервисов

### Модель данных

```
Trace  (trace_id: 1-5759e988-bd862e3fe1be46a994272793)
  |                        ^^^^^^^^ epoch секунды, hex  ^^^^^^^^ 96-битное случайное
  +-- Segment    "api-gateway"              (один на сервис)
  |     +-- Subsegment  "lambda-invoke"     (удалённый вызов)
  +-- Segment    "checkout-lambda"
  |     +-- Subsegment  "DynamoDB.GetItem"  (AWS SDK, авто-инструментировано)
  |     +-- Subsegment  "pricing-api"       (HTTP downstream)
  |     +-- Subsegment  "render"            (кастомный, внутри процесса)
  +-- Segment    "pricing-service"
        +-- Subsegment  "RDS.query"
```

| Концепция | Определение |
|---|---|
| **Segment** | Представление одного сервиса о запросе — тайминг, аннотации, метаданные, ошибки |
| **Subsegment** | Единица работы внутри сегмента (downstream-вызов, внутрипроцессная операция) |
| **Annotation** | Индексированная пара ключ-значение, **фильтруемая**, максимум **50 на трейс** |
| **Metadata** | Неиндексированная, не фильтруемая, произвольный размер |
| **Error / Fault / Throttle** | `error` = 4xx, `fault` = 5xx, `throttle` = 429 |

> **Ключевая мысль:** аннотации индексированы и ищутся; метаданные — нет. Если вы не можете фильтровать по значению в консоли X-Ray, оно было помещено в метаданные. Бюджетируйте свои 50 аннотаций намеренно — `customer_tier`, `feature_flag`, `region`, `deployment_version` стоит аннотировать; полное тело запроса — метаданные.

### Заголовок трейса

```
X-Amzn-Trace-Id: Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=1
```

| Поле | Значение |
|---|---|
| `Root` | Trace ID — `1-<8 hex epoch секунд>-<24 hex случайное>` |
| `Parent` | ID сегмента вызывающего |
| `Sampled` | `0` / `1` / `?` (downstream решает) |

### Правила сэмплирования

```bash
aws xray create-sampling-rule --sampling-rule '{
  "RuleName": "checkout-high-rate",
  "Priority": 100,
  "FixedRate": 0.10,
  "ReservoirSize": 5,
  "ServiceName": "checkout-api",
  "ServiceType": "*",
  "Host": "*",
  "HTTPMethod": "POST",
  "URLPath": "/v1/orders*",
  "ResourceARN": "*",
  "Version": 1
}'
```

| Поле | Значение |
|---|---|
| `ReservoirSize` | Трассировать это количество запросов **в секунду** безусловно |
| `FixedRate` | Сэмплировать эту долю запросов **сверх** резервуара |
| `Priority` | Меньшее число оценивается первым |

**Правило по умолчанию** — `ReservoirSize=1, FixedRate=0.05` — 1 запрос/секунду плюс 5% остального.

```
При 1000 req/s с правилом по умолчанию:
  резервуар   = 1 req/s
  fixed rate  = 0,05 x 999 = ~50 req/s
  итого       = ~51 трейс/с  (5,1%)
```

**Сэмплирование решается один раз в точке входа и распространяется** через флаг `Sampled`. Downstream-сервис не может включить себя в сэмплирование, если edge сэмплировал наружу — именно поэтому существует резервуар: он гарантирует пол трейсов даже на сервисе с низким трафиком.

### Карта сервисов

Карта сервисов выводится из отношений сегментов. Каждый узел показывает частоту запросов, среднюю задержку и процент error/fault/throttle. Это самый быстрый способ ответить «какой хоп стал медленным» без чтения ни одного трейса.

### Выражения фильтрации

```
service("checkout-api") AND responsetime > 3
annotation.customer_tier = "enterprise" AND error = true
http.status = 502
service("pricing-svc") { fault = true }
duration > 5 AND annotation.deployment = "v2.14.0"
```

### Ценообразование

| Пункт | Цена |
|---|---|
| Записанные трейсы | $5,00 за миллион |
| Полученные / просканированные трейсы | $0,50 за миллион |
| Retention трейса | **30 дней**, фиксировано |
| Insights | $1,00 за миллион проанализированных трейсов |

**Подводный камень:** поиск X-Ray `ListTraceSummaries`/filter-expression покрывает только **последние 6 часов** по умолчанию и максимум 30 дней retention — нет долгосрочного хранилища трейсов. Регрессия задержки, замеченная в понедельник, начавшаяся в прошлом месяце, **не имеет данных трейсов**.

Если трейсы важны для постфактум-анализа, экспортируйте их непрерывно (коллектор OTel → S3), а не полагайтесь на retention X-Ray. Также отметьте, что трейсы `Sampled=0` не просто не хранятся — downstream-сервисам никогда не говорили трассировать, так что нечего восстанавливать.

---

## AWS Distro for OpenTelemetry (ADOT)

ADOT — это поддерживаемая AWS сборка OpenTelemetry Collector и SDK, со специфичными для AWS экспортёрами и детекторами ресурсов.

```
   Приложение (OTel SDK, W3C traceparent)
          |  OTLP (gRPC 4317 / HTTP 4318)
          v
   ADOT Collector  (sidecar / DaemonSet / EC2-агент / Lambda-слой)
     receivers:  otlp, awsxray, prometheus, statsd
     processors: batch, resourcedetection, filter, attributes, tail_sampling
     exporters:  awsxray, awsemf, prometheusremotewrite, otlp
          |
    +-----+-----+--------------+------------------+
    v           v              v                  v
  X-Ray     CloudWatch     Amazon Managed     3rd party
            (через EMF)    Prometheus         (Datadog, …)
```

```yaml
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }

processors:
  batch: { timeout: 5s, send_batch_size: 512 }
  resourcedetection:
    detectors: [env, ecs, ec2, eks]
    timeout: 2s
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors-always
        type: status_code
        status_code: { status_codes: [ERROR] }
      - name: slow-always
        type: latency
        latency: { threshold_ms: 1000 }
      - name: baseline
        type: probabilistic
        probabilistic: { sampling_percentage: 5 }

exporters:
  awsxray:
    region: eu-west-1
    indexed_attributes: [customer_tier, deployment_version]
  awsemf:
    namespace: MyApp/OTel
    log_group_name: /aws/otel/metrics
    dimension_rollup_option: NoDimensionRollup

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [resourcedetection, tail_sampling, batch]
      exporters: [awsxray]
    metrics:
      receivers: [otlp, prometheus]
      processors: [resourcedetection, batch]
      exporters: [awsemf]
```

### Почему ADOT вместо нативного X-Ray SDK

| | X-Ray SDK | **ADOT / OTel** |
|---|---|---|
| Формат распространения | `X-Amzn-Trace-Id` (проприетарный AWS) | **W3C `traceparent`** + X-Ray, оба поддерживаются |
| Vendor lock-in | Полный | Нет — поменяйте экспортёр |
| Сэмплирование | Только head-based | Head **и tail-based** |
| Метрики + трейсы + логи | Только трейсы | Все три сигнала |
| Экосистема инструментации | Поддерживается AWS, уже | Экосистема OTel |
| Статус | Режим обслуживания | **Рекомендуемый путь** |

> **Ключевая мысль:** **tail-based сэмплирование** — самая весомая операционная причина поместить коллектор в путь. Head-based сэмплирование решает в точке входа, до того, как вы знаете, будет ли запрос медленным или упадёт — так что вы сохраняете 5% трейсов, а 95% ваших ошибок не трассированы.
>
> Tail-сэмплирование буферизует полный трейс на несколько секунд, а затем сохраняет **100% ошибок, 100% медленных запросов и 5% скучных**. Это переворачивает экономику трассировки: вы платите за трейсы, которые важны.

Для деталей на уровне протокола по распространению контекста и спецификации W3C см. `09-observability/deep-dives/distributed-tracing-propagation.deep-dive.md`; для топологии коллектора и паттернов развёртывания — `09-observability/deep-dives/opentelemetry-architecture.deep-dive.md`.

**Подводный камень:** tail-сэмплирование требует, чтобы **все span'ы трейса достигали одного и того же инстанса коллектора**. Горизонтально масштабируемый уровень коллекторов за round-robin балансировщиком нагрузки разделяет трейсы между инстансами, и каждый инстанс принимает решение о сэмплировании по частичному трейсу — производя сломанные, наполовину-сэмплированные трейсы, выглядящие как баги инструментации.

Исправление — двухуровневый коллектор: stateless первый уровень, маршрутизирующий по trace ID (экспортёр `loadbalancing` с `routing_key: traceID`) во второй уровень, где работает tail-сэмплирование.

---

## Разобранный пример: диагностика регрессии задержки

### Отчёт

> «Checkout ощущается медленным с сегодняшнего утра. Нет ошибок, ничего не упало».

Алерт не сработал. Частота ошибок 0,02%, без изменений. Это самый сложный класс инцидента, потому что ничего не сломано — просто стало хуже.

### Архитектура

```
Клиент -> CloudFront -> ALB -> ECS: checkout-api (Fargate, 12 задач)
                                  |-- DynamoDB: AppTable
                                  |-- ECS: pricing-svc -> RDS Aurora PostgreSQL
                                  `-- ECS: inventory-svc -> DynamoDB
```

---

### Шаг 1 — Метрики: подтвердить, что это реально, и ограничить blast radius

```bash
aws cloudwatch get-metric-statistics \
  --namespace AWS/ApplicationELB --metric-name TargetResponseTime \
  --dimensions Name=LoadBalancer,Value=app/prod-alb/abc123 \
  --start-time 2026-11-28T00:00:00Z --end-time 2026-11-29T12:00:00Z \
  --period 3600 --extended-statistics p50 p90 p99 \
  --query 'Datapoints[*].{T:Timestamp,p50:ExtendedStatistics.p50,p90:ExtendedStatistics.p90,p99:ExtendedStatistics.p99}' \
  --output table | sort
```

```
------------------------------------------------------------
|                  GetMetricStatistics                     |
+----------------------+--------+--------+-----------------+
|          T           |  p50   |  p90   |      p99        |
+----------------------+--------+--------+-----------------+
|  2026-11-28T08:00:00Z|  0.082 |  0.210 |      0.455      |
|  2026-11-28T20:00:00Z|  0.079 |  0.205 |      0.441      |
|  2026-11-29T06:00:00Z|  0.081 |  0.208 |      0.449      |
|  2026-11-29T08:00:00Z|  0.084 |  0.390 |      2.980      |   <-- перегиб
|  2026-11-29T09:00:00Z|  0.086 |  0.412 |      3.120      |
|  2026-11-29T11:00:00Z|  0.085 |  0.428 |      3.340      |
+----------------------+--------+--------+-----------------+
```

**Находки:**

| Наблюдение | Вывод |
|---|---|
| p50 плоский на ~82 мс | Распространённый путь не затронут |
| p90 вырос в 2× (208 → 428 мс) | Значимое меньшинство затронуто |
| p99 вырос в **7,4×** (449 мс → 3340 мс) | Конкретное подмножество запросов катастрофически медленнее |
| Начало между 06:00 и 08:00 | Коррелировать с логом деплоя |

> **Ключевая мысль:** p50 без изменений + p99 взрыв — это классическая сигнатура деградации **условного** пути — ветки промаха кэша, конкретного сегмента клиентов, конкретной формы запроса — а не глобальной проблемы ресурса. Истощение CPU или давление памяти тоже сдвигает p50. Это единственное наблюдение исключает «масштабируй флот вверх» как ответ ещё до того, как кто-либо его предложит.

Исключить очевидные инфраструктурные причины:

```bash
aws cloudwatch get-metric-data --start-time 2026-11-29T05:00:00Z --end-time 2026-11-29T12:00:00Z \
  --metric-data-queries '[
   {"Id":"cpu","MetricStat":{"Metric":{"Namespace":"AWS/ECS","MetricName":"CPUUtilization",
     "Dimensions":[{"Name":"ServiceName","Value":"checkout-api"},{"Name":"ClusterName","Value":"prod"}]},
     "Period":300,"Stat":"Average"}},
   {"Id":"mem","MetricStat":{"Metric":{"Namespace":"AWS/ECS","MetricName":"MemoryUtilization",
     "Dimensions":[{"Name":"ServiceName","Value":"checkout-api"},{"Name":"ClusterName","Value":"prod"}]},
     "Period":300,"Stat":"Average"}},
   {"Id":"req","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB","MetricName":"RequestCount",
     "Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc123"}]},"Period":300,"Stat":"Sum"}}]'
```

| Метрика | До | После | Вердикт |
|---|---|---|---|
| CPU ECS | 34% | 36% | **Не ограничено ресурсом** |
| Память ECS | 51% | 52% | Не память |
| RequestCount | 1180/мин | 1205/мин | **Не рост трафика** |
| `TargetConnectionErrorCount` ALB | 0 | 0 | Не связность |

Сервис выполняет тот же объём работы с теми же ресурсами, в 7× медленнее на хвосте. Что-то изменилось в том, *что* он делает.

---

### Шаг 2 — Трейсы: найти хоп

Карта сервисов X-Ray для 08:00–12:00, отфильтрована по медленным трейсам:

```
responsetime > 2
```

```
          [клиент]
             |
      [ALB]  avg 3.21s   100 трейсов
             |
   [checkout-api]  avg 3.18s   100 трейсов
        |        |          |
   [DynamoDB] [pricing-svc] [inventory-svc]
    avg 8мс    avg 3.02s      avg 11мс
                  |
             [Aurora PG]
              avg 2.98s      <-- 93% от общей задержки
```

```bash
aws xray get-trace-summaries \
  --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T11:00:00Z \
  --filter-expression 'service("pricing-svc") AND responsetime > 2' \
  --query 'TraceSummaries[0:5].{Id:Id,Dur:Duration,Http:Http.HttpURL}' --output table

aws xray batch-get-traces --trace-ids 1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b \
  --query 'Traces[0].Segments[].Document' --output text | jq -r '.name, .start_time, .end_time'
```

Разбор сегментов одного медленного трейса:

```
checkout-api                   0.000s -> 3.184s   (3184 мс всего)
 |- DynamoDB.GetItem           0.004s -> 0.011s   (   7 мс)
 |- pricing-svc HTTP POST      0.012s -> 3.040s   ( 3028 мс)  <-- здесь
 |   `- (удалённый сегмент)
 |      pricing-svc            0.015s -> 3.036s
 |       |- RDS.query          0.019s -> 3.001s   ( 2982 мс)  <-- и здесь
 |       `- serialize          3.002s -> 3.034s   (  32 мс)
 `- inventory-svc HTTP GET     3.045s -> 3.056s   (  11 мс)
```

**Один subsegment составляет 94% запроса.** `RDS.query` внутри `pricing-svc`.

Сравнение *быстрого* трейса из того же окна показывает `RDS.query` на 14 мс. Тот же эндпоинт, тот же сервис, разница в 213× — так что это не «база данных медленная», это «**некоторые** запросы медленные».

---

### Шаг 3 — Логи: найти какие запросы, и почему

```bash
aws logs start-query --log-group-names /aws/ecs/pricing-svc \
  --start-time $(date -d '2026-11-29 05:00' +%s) --end-time $(date -d '2026-11-29 12:00' +%s) \
  --query-string '
    fields @timestamp, query_name, duration_ms, rows_returned, customer_tier, product_count
    | filter ispresent(duration_ms) and query_name = "bulk_price_lookup"
    | stats count() as n,
            pct(duration_ms,50) as p50,
            pct(duration_ms,99) as p99,
            avg(product_count) as avgProducts
      by bin(30m)
    | sort @timestamp asc'
```

```
@timestamp            n      p50     p99      avgProducts
2026-11-29 05:30   1,420   13.2    41.8        6.1
2026-11-29 06:00   1,388   13.8    43.0        6.0
2026-11-29 06:30   1,402   14.1    44.2        6.2
2026-11-29 07:00   1,395   12.9    40.1        6.0
2026-11-29 07:30   1,411   15.0   118.0       11.4     <-- avgProducts растёт
2026-11-29 08:00   1,433   18.2  2,940.0      38.7     <-- и p99 взрывается
2026-11-29 08:30   1,409   19.1  3,010.0      41.2
2026-11-29 11:30   1,427   19.8  3,180.0      44.0
```

**Количество** запросов плоское. `product_count` на запрос вырос с ~6 до ~44.

Теперь разбиваем по измерению, объясняющему это:

```sql
fields @timestamp, duration_ms, product_count, customer_tier, feature_flags
| filter query_name = "bulk_price_lookup" and @timestamp > 1764403200000
| stats count() as n, pct(duration_ms,99) as p99, avg(product_count) as avgProducts
  by customer_tier, feature_flags
| sort p99 desc
```

```
customer_tier   feature_flags                     n       p99      avgProducts
enterprise      ["bundle_pricing_v2"]           412    3,340.0         61.8
enterprise      []                            1,180       44.1          6.3
standard        ["bundle_pricing_v2"]           ...        ...           ...
standard        []                           18,402       39.8          5.9
```

**Затронуты только enterprise-клиенты с флагом `bundle_pricing_v2`.** 412 запросов за 30 минут из ~20 000 — **2%**. Именно та форма, что оставляет p50 нетронутым и уничтожает p99.

Подтвердить время раскатки флага:

```sql
fields @timestamp, @message
| filter @message like /feature_flag_change/ and @message like /bundle_pricing_v2/
| sort @timestamp asc
| limit 5
```

```
2026-11-29T07:14:02Z  {"event":"feature_flag_change","flag":"bundle_pricing_v2",
                       "from":"off","to":"enterprise","actor":"deploy-pipeline",
                       "release":"pricing-svc@v2.14.0"}
```

**07:14** — совпадает с корзиной 07:30, где `avgProducts` впервые вырос.

Теперь сам запрос:

```sql
fields @timestamp, query_name, duration_ms, sql_plan_hash, rows_examined, rows_returned
| filter query_name = "bulk_price_lookup" and duration_ms > 2000
| stats count() as n, avg(rows_examined) as examined, avg(rows_returned) as returned
  by sql_plan_hash
```

```
sql_plan_hash   n     examined      returned
a3f91c          398   4,820,114        61.8
7b20de            2      18,402         6.0
```

**4,8 миллиона строк просмотрено, чтобы вернуть 62.** Последовательное сканирование.

```sql
-- Из SQL-лога приложения
SELECT p.sku, p.base_price, b.bundle_discount
FROM   prices p
LEFT JOIN bundle_rules b ON b.sku = ANY(p.bundle_skus)
WHERE  p.tenant_id = $1 AND p.sku = ANY($2);
```

В `bundle_rules` 180 000 строк и нет индекса, применимого к `b.sku = ANY(p.bundle_skus)`. Для 6 SKU вложенный цикл планировщика был терпим; для 62 SKU он вырождается. Feature flag изменил *форму* ввода, и план запроса перевернулся.

---

### Шаг 4 — Полная причинная цепочка

| Слой | Сигнал | Вывод |
|---|---|---|
| **Метрики** | p50 плоский, p99 ×7,4, CPU/память/трафик плоские | Условный путь, не истощение ресурса. Начало 07:00–08:00. |
| **Карта сервисов** | `pricing-svc` → Aurora = 93% задержки | Вина на один хоп глубже, не в checkout-api |
| **Трейсы** | Subsegment `RDS.query` = 2982 мс против 14 мс на быстрых трейсах | Подмножество запросов, не все |
| **Логи (агрегированные)** | `product_count` 6 → 44 в 07:30 | Размер ввода изменился, частота запросов нет |
| **Логи (измерения)** | Только `enterprise` + `bundle_pricing_v2` | 2% трафика — объясняет расхождение p50/p99 точно |
| **Логи (аудит флага)** | Флаг включён в 07:14 релизом `pricing-svc@v2.14.0` | Первопричина идентифицирована с timestamp'ом и актором |
| **Логи (план запроса)** | `rows_examined` 4,8М для 62 возвращённых | Отсутствующий индекс; план перевернулся при большей кардинальности ввода |

**Всего прошло: ~18 минут.** Каждый слой сужал пространство поиска примерно на порядок величины.

---

### Шаг 5 — Устранение

| Горизонт | Действие |
|---|---|
| **Немедленно** | Отключить `bundle_pricing_v2`. p99 возвращается к ~450 мс в течение одного цикла деплоя. |
| **Краткосрочно** | `CREATE INDEX CONCURRENTLY idx_bundle_rules_sku ON bundle_rules USING GIN (sku);` — валидировать с `EXPLAIN (ANALYZE, BUFFERS)` перед повторным включением. См. `12-databases-storage/deep-dives/query-optimization-and-explain-plans.deep-dive.md`. |
| **Краткосрочно** | Повторно включить флаг для 1% enterprise-трафика, наблюдать p99 по комбинации флагов. |
| **Структурно** | Алертить на **p99 на эндпоинт**, не среднее на балансировщик нагрузки. Существующий алерт был на `Average TargetResponseTime > 1s` и никогда бы не сработал. |
| **Структурно** | **Tail-based сэмплирование** через ADOT. Head-based сэмплирование на 5% захватило эти трейсы только по удаче — 412 медленных запросов за 30 мин × 5% = ~20 трейсов. Tail-сэмплирование сохраняет все их. |
| **Структурно** | Выдавать `customer_tier`, `feature_flags` и `product_count` как **аннотации X-Ray**, так что `annotation.feature_flag = "bundle_pricing_v2" AND responsetime > 2` становится однострочным запросом вместо расследования в Logs Insights. |
| **Процесс** | Изменения feature flag должны появляться на том же дашборде, что и задержка. Изменение флага и регрессия были в 16 минутах друг от друга, и никто не связал их 40 минут. |

---

### Для чего годился каждый инструмент, а для чего нет

| Инструмент | Отвечал на | Не мог ответить на |
|---|---|---|
| **Метрики CloudWatch** | «Это реально? Когда началось? Насколько плохо?» | «Где?» |
| **Карта сервисов X-Ray** | «Какой сервис и какой хоп?» | «Какие запросы?» |
| **Детали трейса X-Ray** | «Какая операция внутри этого хопа?» | «Почему только некоторые?» |
| **Logs Insights (агрегированные)** | «Что изменилось во вводе?» | — |
| **Logs Insights (по измерениям)** | «Какие 2% запросов, и что их отличает?» | — |
| **Logs Insights (аудит)** | «Кто что изменил, когда?» | — |

> **Ключевая мысль:** порядок метрики→трейсы→логи — не конвенция, это **градиент стоимости и кардинальности**. Метрики дёшевы для запроса и низкой кардинальности, так что они ограничивают проблему во времени и масштабе. Трейсы — средней стоимости и показывают топологию, так что они локализуют её до компонента.
>
> Логи дороги за запрос и произвольно высокой кардинальности, так что они объясняют это — и только когда вы знаете, какую группу логов и какое 30-минутное окно сканировать. Запуск этой последовательности в обратную сторону означает сканирование терабайтов логов в поисках чего-то, что вы ещё не можете описать.

**Подводный камень:** всё это расследование зависело от того, что приложение выдавало **структурированные логи с правильными полями** — `duration_ms`, `product_count`, `customer_tier`, `feature_flags`, `rows_examined`, `sql_plan_hash`. Ничего из этого не автоматично.

С текстовыми логами разбивка по измерениям в Шаге 3 невозможна, и расследование застревает после того, как трейс указывает на Aurora без способа отличить 2% от 98%. Структурированное логирование — не приятное дополнение; это разница между 18-минутной диагностикой и двухдневной.

---

## Операционный справочник

```bash
# --- Метрики ---
aws cloudwatch list-metrics --namespace MyApp/Checkout
aws cloudwatch put-metric-data --namespace MyApp/Checkout \
  --metric-data 'MetricName=Latency,Value=142,Unit=Milliseconds,StorageResolution=1,Dimensions=[{Name=Service,Value=checkout}]'
aws cloudwatch get-metric-data --metric-data-queries file://q.json \
  --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T12:00:00Z

# --- Алерты ---
aws cloudwatch describe-alarms --state-value ALARM --output table
aws cloudwatch describe-alarm-history --alarm-name checkout-5xx-rate --max-records 20
aws cloudwatch set-alarm-state --alarm-name checkout-5xx-rate --state-value ALARM \
  --state-reason "game day test"          # протестировать путь уведомления от начала до конца
# Аудит: алерты, игнорирующие случай тихого сбоя
aws cloudwatch describe-alarms \
  --query 'MetricAlarms[?length(InsufficientDataActions)==`0`].AlarmName' --output text

# --- Логи ---
aws logs tail /aws/ecs/checkout --follow --since 10m --format short
aws logs start-query --log-group-names /aws/ecs/checkout \
  --start-time $(date -d '1 hour ago' +%s) --end-time $(date +%s) \
  --query-string 'fields @timestamp,@message | filter @message like /ERROR/ | limit 50'
aws logs get-query-results --query-id <id>
aws logs put-retention-policy --log-group-name /aws/ecs/checkout --retention-in-days 30
aws logs describe-log-groups --query 'logGroups[?retentionInDays==null].logGroupName'

# --- X-Ray ---
aws xray get-service-graph --start-time 2026-11-29T10:00:00Z --end-time 2026-11-29T12:00:00Z
aws xray get-trace-summaries --start-time ... --end-time ... \
  --filter-expression 'service("pricing-svc") AND responsetime > 2'
aws xray batch-get-traces --trace-ids 1-6929a1b2-3c4d5e6f7a8b9c0d1e2f3a4b
aws xray get-sampling-rules
aws xray get-insight-summaries --start-time ... --end-time ... --states ACTIVE
```

### Цифры, которые стоит запомнить

| Пункт | Значение |
|---|---|
| Кастомная метрика | $0,30/месяц (первые 10k) |
| Стандартный алерт / алерт высокого разрешения / составной | $0,10 / $0,30 / $0,50 в месяц |
| Поступление логов (Standard / IA) | $0,57 / $0,285 за ГБ |
| Хранение логов | $0,03 за ГБ-месяц |
| Logs Insights | $0,0057 за ГБ просканировано |
| Трейсы X-Ray записаны / получены | $5,00 / $0,50 за миллион |
| Уровни retention метрик | 1с→3ч, 1мин→15дн, 5мин→63дн, 1ч→15мес |
| Данные метрики не удаляются до | 15 месяцев без данных |
| Retention логов по умолчанию | **Never expire** |
| Throttle `PutMetricData` | 500 TPS/аккаунт/регион (по умолчанию) |
| Измерений на метрику | максимум 30 |
| Аннотаций X-Ray на трейс | 50 |
| Retention трейсов X-Ray | 30 дней |
| Сэмплирование X-Ray по умолчанию | резервуар 1 req/s + 5% |
| Subscription filters на группу логов | 5 |
| Потолок результатов / таймаут Logs Insights | 10 000 / 15 мин |
| Алертов на аккаунт | 5000 (soft) |

**Подводный камень:** метрики CloudWatch **региональны и ограничены аккаунтом**. У multi-region, multi-account парка нет единого окна по умолчанию — дашборд в tooling-аккаунте, показывающий production-метрики, требует либо **cross-account observability** (ссылки observability-access-manager CloudWatch, современный ответ), либо потоков метрик в центральное хранилище.

Команды регулярно обнаруживают это после построения 40 дашбордов не в том аккаунте. Настройте связь monitoring-аккаунта как часть landing zone, а не как ретрофит; см. `03-cloud-aws/deep-dives/multi-account-landing-zone-design.deep-dive.md`.
