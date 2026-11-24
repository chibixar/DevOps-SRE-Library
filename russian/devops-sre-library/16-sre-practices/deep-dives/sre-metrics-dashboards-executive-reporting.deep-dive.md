# Глубокое погружение: метрики SRE, дашборды и отчётность для руководства

(См. `sli-sampling-and-measurement-bias.deep-dive.md` про лежащую в основе проблему корректности измерения, которую этот deep-dive полагает уже решённой — отчётность наверх — это проблема *фрейминга* и *отбора*, надстроенная над корректно измеренным SLI, а не замена получению правильного измерения в первую очередь. Дашборд, красиво сообщающий некорректно измеренный SLI, хуже простого, сообщающего корректный.)

## Проблема перевода: метрики SRE — это не бизнес-метрики

SLO, error budget и проценты toil — это точные, специфичные для SRE внутренние конструкции — нетехнический стейкхолдер-руководитель не имеет врождённой причины знать, что означает «43.2 минуты оставшегося error budget», или почему это должно иметь для него значение относительно десятков других цифр, конкурирующих за его внимание.

```
SRE-internal framing              -> Business-relevant translation
----------------------------------------------------------------------
"99.9% availability SLO"          -> "Our checkout flow is available to
                                      customers 99.9% of the time -- the
                                      remaining 0.1% represents roughly
                                      43 minutes/month of potential
                                      transaction loss"

"Error budget 60% consumed"       -> "We've used 60% of our allowed
                                      monthly 'reliability risk budget' --
                                      we have room for planned feature
                                      releases this month, but reduced
                                      room for additional risk-taking"

"Toil reduced from 45% to 30%"    -> "We freed up the equivalent of
                                      roughly 1.5 engineers' worth of
                                      capacity per month, now redirected
                                      to roadmap feature work instead of
                                      repetitive manual operations"
```

**Почему это важно:** процент аптайма сам по себе — абстракция, на которую большинство руководителей научились кивать, по-настоящему не осознавая её масштаба.

| Фрейминг | Как руководитель его читает |
|---|---|
| «99.9%» | Звучит равномерно хорошо независимо от того, действительно ли это адекватно для бизнес-контекста |
| «43 минуты/месяц потенциальной потери транзакций на нашем самом доходном потоке» | Масштаб, о котором нетехнический стейкхолдер действительно может рассуждать и сопоставлять с другими бизнес-приоритетами |

> **Ключевая мысль:** работа по переводу — аптайм как защита выручки, снижение toil как возвращённая инженерная ёмкость, доступная для обязательств roadmap — именно то, что превращает внутреннюю метрику SRE в нечто, информирующее бизнес-решение, а не просто принимаемое к сведению и забываемое.

---

## Риск метрик надёжности для галочки («vanity metrics»)

Метрика может выглядеть равномерно хорошо на дашборде руководителя, при этом отражая смещение измерения, которое маскирует подлинные проблемы, видимые пользователям — ровно тот режим сбоя, разобранный в примере `sli-sampling-and-measurement-bias.deep-dive.md`, где метрика p99 latency на стороне сервера, только для успешных запросов, выглядела комфортно здоровой, пока реальная latency, наблюдаемая клиентом (включая отказы и сетевую передачу), была драматически хуже.

**Подводный камень:** дашборды для руководства находятся в *более высоком*, а не более низком, риске представления метрик «для галочки», чем операционные дашборды SRE.

| | Дашборд для руководства | Операционный дашборд SRE |
|---|---|---|
| Может ли аудитория задать вопрос «это со стороны сервера или клиента, включает ли это отказы, является ли это артефактом усреднённого перцентиля»? | Наименее оснащена для этого | Намного более вероятно это заметит — достаточно близко к лежащим в основе данным и инструментам, чтобы заметить, что что-то выглядит не так |
| Вероятность, что смещённая метрика будет поймана | Ниже | Выше |
| Вероятность, что это напрямую повлияет на реальное бизнес-решение | Выше — например, руководство решает, что инвестиции в надёжность не нужны, основываясь на ложно комфортной заголовочной цифре | Ниже |

> **Ключевая мысль:** заголовочная цифра надёжности, смещённая в измерении, на дашборде руководства — более значимый сбой, чем то же самое смещение на внутреннем ops-дашборде.

---

## Рекомендуемая минимальная структура дашборда для руководства

```
Executive dashboard (recommended structure -- a SMALL number of trend
lines, not a dense operational panel grid):

1. "Overall service health" -- a single, simple trend line (e.g. monthly
   SLO attainment percentage over the trailing 6-12 months), showing
   whether reliability is improving, stable, or degrading over time --
   NOT a real-time, minute-by-minute view.

2. "Error budget status" -- a single gauge/progress indicator per
   business-critical service (not per internal microservice), showing
   remaining budget as a simple percentage, with a brief note on current
   policy tier if relevant (normal / caution / reliability-priority --
   see error-budget-policy-design.deep-dive.md).

3. "Engineering capacity allocation" -- a simple pie or trend showing the
   feature-work vs toil vs reliability-investment split over time,
   framed specifically around capacity available for roadmap commitments.

4. "Notable incidents" -- a short, plain-language list of any incidents
   that materially affected the above numbers in the reporting period,
   with business impact stated in business terms (affected customers,
   estimated revenue impact, SLA consequences if any) -- NOT a technical
   root-cause writeup (that belongs in the full postmortem document,
   linked but not reproduced here).
```

**Почему это важно:** намеренное ограничение малым числом линий тренда само по себе является ключевым дизайнерским решением, а не второстепенной мыслью.

- **Задача дашборда руководства** — ответить на вопрос «надёжность движется в правильном направлении, и требует ли что-то здесь моего внимания или решения».
- **Операционный дашборд** — плотный и многопанельный, правильно, для своей собственной другой аудитории; он вовсе не оптимизируется под этот вопрос.
- **Ловушка «больше прозрачности»** — добавление большего числа панелей, как правило, делает дашборд руководителя *менее* эффективным; аудитория не будет сканировать десять линий тренда в поисках той, что важна.

> **Ключевая мысль:** представляйте одну-две уже отобранные важные линии, на видном месте.

---

## Разобранный пример: одни и те же данные, два дашборда

**Операционный дашборд SRE (правильный для своей аудитории):**

```
Panel 1: Request rate by endpoint, broken out by region, 5-minute resolution
Panel 2: p50/p95/p99 latency by endpoint, by region, by status code
Panel 3: Error rate by endpoint, by error type (4xx breakdown, 5xx breakdown)
Panel 4: Burn-rate alert status, all four tiers (5m/1h, 30m/6h, 2h/1d, 6h/3d)
Panel 5: Database connection pool utilization, per shard
Panel 6: Per-instance CPU/memory/disk, with outlier highlighting
Panel 7: Deployment markers overlaid on all of the above (correlating
         recent changes with metric shifts)
Panel 8: On-call page volume and MTTA/MTTR trend, last 90 days
Panel 9: Toil ticket category breakdown, trailing 30 days
Panel 10: Active error-budget consumption, broken out by SLO (availability,
          latency, correctness), trailing 30-day rolling window
```

**Версия тех же данных для руководителя:**

```
Panel 1: "Checkout service reliability" -- single trend line, monthly SLO
         attainment %, trailing 12 months.
Panel 2: "Reliability budget remaining this month" -- single gauge, 68%
         remaining, status: Normal.
Panel 3: "Engineering time: features vs. operational work" -- simple
         pie chart, this quarter: 62% feature/project work, 24% toil,
         14% reliability investment, with a one-line note: "toil down
         from 38% two quarters ago, freeing roughly 2 engineers' worth
         of capacity for roadmap work."
Panel 4: "Notable incidents this quarter" -- 2 bullet points, plain
         language, each with a one-sentence business-impact statement
         and a link to the full postmortem for anyone who wants detail.
```

**Что было намеренно опущено и почему:**

```
- Per-endpoint/per-region breakdowns: omitted because the executive
  audience needs to know "is the service healthy," not WHICH specific
  endpoint in WHICH specific region is contributing -- that level of
  detail is exactly what the SRE team needs for diagnosis, but provides
  no additional DECISION-RELEVANT information to an executive, only noise.
- Raw percentile panels (p50/p95/p99 as separate numbers): omitted in
  favor of a single "SLO attainment %" figure that ALREADY incorporates
  the latency threshold the organization agreed mattered -- showing the
  raw percentiles separately would require the executive to re-derive
  the same "is this good or bad" judgment the SLO threshold was
  specifically designed to answer for them already.
- Burn-rate alert tier detail (the four-tier 5m/1h through 6h/3d scheme):
  omitted because this is purely an OPERATIONAL alerting-sensitivity
  mechanism (determining who gets paged and how urgently) -- it has no
  independent business-decision relevance once collapsed into the single
  "budget remaining + policy tier" figure already shown in Panel 2.
- Infrastructure-level panels (CPU/memory/disk, connection pools): omitted
  entirely -- these are diagnostic tools for the SRE team investigating
  a SPECIFIC problem, not status indicators meaningful to a business
  stakeholder, who has no actionable response available even if shown
  that a specific shard's connection pool were at 85% utilization.
```

**Почему это важно:** каждое опущение выше — осознанный выбор, а не упрощение из-за лени или нехватки доступной детализации. Каждая опущенная панель либо:

- **Требовала контекста, специфичного для SRE**, чтобы быть корректно интерпретированной — делая её активно сбивающей с толку, а не просто ненужной, для аудитории руководителя; либо
- **Не добавляла никакой информации** сверх того, что уже сообщали сохранённые, агрегированные панели на правильном уровне абстракции — для лица, принимающего решение о *том, стоит ли выделять больше инвестиций в надёжность*, а не о *том, на какой конкретный шард посмотреть дальше*.

**Распространённая ошибка** — рефлекторное повторное использование панелей операционного дашборда (возможно, с немного сниженной детализацией) для отчётности руководству, вместо намеренного перепроектирования вокруг иного фактического вопроса другой аудитории.

> **Ключевая мысль:** эти два дашборда должны выглядеть значительно по-разному по структуре, а не только по числу панелей — они отвечают на подлинно разные вопросы для подлинно разных нужд принятия решений.
