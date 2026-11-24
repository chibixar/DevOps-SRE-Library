# Глубокое погружение: SLI Sampling и смещение измерения

(`09-observability/deep-dives/slo-error-budget-math.deep-dive.md` покрывает арифметику error budget и burn rate, когда у вас уже есть корректно измеренный SLI. Этот deep-dive — про предшествующую, более фундаментальную проблему: действительно ли SLI, над которым вы считаете эту математику, измеряет то, что вы думаете, что он измеряет.)

## Смещение выборки 1: измерение только успешных запросов

SLI latency, вычисленный как «p99 latency успешных запросов», молча исключает упавшие запросы из распределения latency целиком. Отказы очень часто находятся на экстремумах:

- **Самые медленные** — запрос, который таймаутится, ожидая зависшую downstream-зависимость, прежде чем в итоге упасть с ошибкой.
- **Самые быстрые** (иногда) — запрос, мгновенно отклонённый на балансировщике нагрузки с кодом 503, даже не дойдя до приложения.

В любом случае их исключение искажает картину того, что фактически испытали пользователи.

```
Raw request log for a 1-minute window, 1000 total requests:
  950 requests: succeeded, latency distribution has p99 = 180ms
  50 requests:  FAILED after a 30-second timeout each (a downstream dependency
                was hung) -- these are excluded from the "successful requests"
                latency calculation entirely

Reported SLI: "p99 latency = 180ms" -- looks healthy.

Reality experienced by the 5% of users who hit the failing path: a 30-SECOND
wait before receiving an error, which happened to 50 out of 1000 real users
in this window and is completely invisible in the reported metric.
```

**Почему это важно:** SLI latency, учитывающий только успешные запросы, структурно слеп именно к тому режиму отказа, который с наибольшей вероятностью порождает жалобы пользователей и тикеты поддержки.

- **Симптом** — «страница просто зависает» — прямой симптом исключённых 50 запросов выше.
- **Ложное успокоение** — дашборд, показывающий комфортный p99 180мс, успокаивает именно тогда, когда это происходит.

**Корректная практика** (SRE book Google: отслеживать latency ошибок, а не просто отфильтровывать их): учитывать **все** запросы, используя один из вариантов:

| Вариант | Как обрабатываются отказы |
|---|---|
| Единый SLI latency | Обрабатывать отказ как бесконечное/максимальное значение latency |
| Два отдельных SLI (более распространено) | Доступность и latency отслеживаются отдельно, каждый подлежит собственному error budget |

> **Ключевая мысль:** никогда не отбрасывайте отказы из расчёта latency молча.

---

## Смещение выборки 2: измерение на стороне клиента vs на стороне сервера

**Latency на стороне сервера** измеряет от момента получения сервером запроса до момента отправки ответа — она структурно исключает время сетевой передачи (время, за которое запрос добирается от клиента к серверу и ответ возвращается обратно), а также любые очереди на стороне клиента (запрос, стоящий в собственной исходящей очереди клиента, прежде чем вообще быть отправленным, распространено при исчерпании пула соединений на стороне клиента или бэкоффе retry).

```
True end-to-end latency the USER experiences:
  [client-side queueing] + [network transit to server] + [server processing]
  + [network transit back] + [client-side rendering/processing of the response]

Server-side-only measurement captures ONLY the middle "server processing"
segment -- potentially a small fraction of the user's actual experienced delay,
especially for geographically distant users or users on degraded network
connections (mobile, high-latency regions).
```

**Подводный камень:** latency на стороне сервера почти всегда то, что проще всего инструментировать — никаких изменений кода на стороне клиента, никакого RUM-пайплайна (real user monitoring), просто существующее логирование запросов на стороне сервера.

- **Почему это дефолт** — именно эта простота — причина, по которой большинство команд измеряют её первой и часто исключительно её.
- **Напряжение** — «проще всего измерить» и «на самом деле отражает пользовательский опыт» часто находятся в прямом конфликте.
- **Пробел в доказательствах** — команда, отчитывающаяся только по latency на стороне сервера, никогда не проверенная против клиентских/RUM-данных, не имеет реального доказательства того, что её SLO отражает подлинную воспринимаемую пользователем надёжность — только структурно частичную прокси-оценку для неё.

---

## Смещение выборки 3: перцентили нельзя усреднять

Тонкая, но распространённая статистическая ошибка: усреднение значений p99, вычисленных независимо для нескольких инстансов или нескольких временных окон, **не** даёт валидный агрегированный p99 — перцентили не являются линейными, аддитивными статистиками так, как ими являются среднее или сумма.

```
Instance A: 1000 requests, p99 latency = 100ms
Instance B: 1000 requests, p99 latency = 500ms

INCORRECT: "aggregate p99 = average(100, 500) = 300ms"

CORRECT approach: combine the full underlying latency distributions (or
sufficiently fine-grained histogram buckets) from BOTH instances into a
single 2000-request dataset, and compute the p99 of THAT combined dataset
directly -- which could be considerably different from either instance's
individual p99, or from the naive 300ms average, depending on the actual
shape of each instance's distribution.
```

**Почему это важно:** именно эта ошибка постоянно встречается в инструментах дашбордов, вычисляющих перцентили на инстанс, а затем применяющих простую агрегацию усреднения/среднего по инстансам, чтобы получить панель «флот-wide p99» — результат выглядит как перцентиль, но не имеет валидной статистической интерпретации как таковой.

**Корректный подход** — нативно поддерживается системами метрик на основе гистограмм, например, `histogram_quantile()` Prometheus, работающий над агрегированными бакетами гистограммы (покрыто в deep-dive по PromQL в `09-observability`):

1. Сначала агрегировать лежащие в основе бакетированные данные распределения.
2. Вычислить перцентиль **один раз**, над объединёнными данными.

> **Ключевая мысль:** никогда не усредняйте заранее вычисленные перцентили по инстансам или временным окнам, независимо от того, насколько интуитивным кажется такое усреднение.

---

## Разобранный пример: SLO, который выглядел здоровым, но не был

```
Reported SLO status (dashboard, server-side-only, success-only measurement):
  SLI: p99 latency of successful requests, measured server-side
  Target: p99 < 300ms
  Measured (30-day window): p99 = 210ms
  Status: WITHIN SLO, comfortable margin.
```

```
Independent audit introduces client-side RUM instrumentation and recomputes
the SAME 30-day window using END-TO-END (client-observed) latency, INCLUDING
failed/retried requests in the distribution:

  Total requests in window: 42,000,000
  Successful (server-side definition): 40,320,000 (96%)
  Failed/timed-out: 1,680,000 (4%)

  Of the "successful" 40,320,000:
    Server-side p99: 210ms (matches the original dashboard -- this part was
      measured correctly for what it was measuring)
    CLIENT-OBSERVED p99 for the SAME successful requests: 540ms -- because
      a meaningful fraction of the client base is on mobile networks with
      80-150ms of additional round-trip transit time NOT captured by
      server-side timing, plus client-side rendering/JS-execution time
      the server has no visibility into at all.

  Of the 1,680,000 FAILED requests (4% of total, entirely excluded from the
  original SLI): the majority had experienced a FULL client-side retry cycle
  before ultimately failing -- initial request timeout at 8 seconds, one
  retry attempt also timing out at 8 seconds, totaling roughly 16 seconds
  of user-perceived wait before an error was finally shown. This 16-second
  figure appears NOWHERE in the original "p99 of successful requests,
  server-side" metric.

Recomputed TRUE end-to-end SLI, all requests, client-observed:
  - 96% of requests: experienced roughly 540ms (client-observed, successful)
  - 4% of requests: experienced roughly 16,000ms before failing
  - True p99 across the FULL combined distribution: approximately 16,000ms
    (since the 99th percentile falls within the ~4% failure tail once
    failures are correctly included, rather than within the much faster
    success-only distribution the original metric was drawn from)
```

**Почему это важно:** исходный дашборд не врал — 210мс действительно были p99 успешных запросов на стороне сервера. Но каждое из трёх смещений выше складывалось в одном и том же направлении:

| Смещение | Что оно скрывало |
|---|---|
| Исключение отказов | 16-секундный хвост, целиком |
| Измерение только на стороне сервера | 300+ мс реальной latency на стороне клиента/сети, даже для «успешного» большинства |
| Агрегированная отчётность | Давала руководству ложное ощущение комфортного запаса SLO, которое подлинное клиентски-воспринимаемое измерение немедленно пометило бы как серьёзную проблему надёжности, расходующую бюджет |

- **Организационное последствие** — политика error budget (`error-budget-policy-design.deep-dive.md`) никогда не срабатывала ни на одном уровне реагирования.
- **Почему** — SLI, питавший её, измерял нечто материально более лёгкое для удовлетворения, чем то, что фактически испытывали пользователи.

> **Ключевая мысль:** графически «здоровый» SLO может быть, в метрике, которая на самом деле важна, серьёзно нарушен всё это время.
