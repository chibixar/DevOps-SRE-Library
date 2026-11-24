# Глубокое погружение: приоритизация надёжности как фичи

(Опирается на механику политики из `error-budget-policy-design.deep-dive.md` — этот deep-dive именно про вышестоящую проблему: как вообще добиться попадания работы по надёжности в roadmap в организациях, где руководство продукта/инженерии взвешивает инвестиции в надёжность против инвестиций в фичи как подлинный, оспариваемый компромисс, а не автоматический, заранее согласованный триггер политики.)

## Антипаттерн: работа по надёжности постоянно депреоритизируется

| | Работа над фичами | Работа по надёжности |
|---|---|---|
| История приоритизации | Встроенная, интуитивная: именованная клиентоориентированная возможность, часто привязанная к конкретной возможности выручки, обязательству продаж или видимому пункту roadmap, который стейкхолдеры уже ожидают | Структурно недостающая: «снизить вариативность p99 latency» или «исправить риск исчерпания пула соединений при пиковой нагрузке» не имеет столь же яркой, индивидуально атрибутируемой истории |
| Влияние на ожидаемую ценность | Обычно сформулировано | Часто не сформулировано — даже когда оно (предотвращённые инциденты, предотвращённая потеря выручки, предотвращённый отток клиентов) может быть больше, чем у многих фич, конкурирующих за тот же слот в roadmap |

```
Typical roadmap review, reliability item framed abstractly:
  "We should invest in improving database connection pool resilience,
   because it's a known risk area and good engineering practice."

Typical roadmap review, a feature item framed concretely:
  "This feature unlocks selling to Segment X customers, representing an
   estimated $400,000 in new annual contract value, requested by name by
   3 specific prospective customers currently in the sales pipeline."
```

**Почему это важно:** работа по надёжности, представленная в первом, абстрактном регистре, проигрывает практически любой разговор о приоритизации roadmap против фичи, представленной во втором, конкретном регистре.

- **Не иррациональность** — руководство не иррационально и действительно ценит надёжность.
- **Механизм** — метод приоритизации, который фактически используют большинство организаций (сравнение конкретного, количественно измеренного влияния между конкурирующими вариантами), структурно ставит в невыгодное положение всё, что представлено только качественно.

> **Ключевая мысль:** это самая распространённая причина, по которой зрело звучащие опасения о надёжности («нам действительно стоит это исправить») повторно депреоритизируются квартал за кварталом, даже когда все номинально согласны, что это важно.

---

## Решение: количественная оценка цены бездействия, а не только ценности действия

Эффективная техника — не аргументировать важность работы по надёжности в абстрактном виде, а **спроецировать текущий тренд вперёд** и перевести его на тот же конкретный язык деловых последствий, который уже используют предложения по фичам, специально количественно оценивая, во что обходится продолжающееся бездействие к конкретной будущей дате.

```
Projection framework:
1. Identify the current trend (e.g. error-budget burn rate, a specific
   recurring incident pattern's frequency, a specific resource utilization
   trend approaching a known limit).
2. Project forward at the CURRENT rate to a specific future date/threshold.
3. Translate that future threshold crossing into a CONCRETE business
   consequence with a number attached (a contractual SLA penalty, an
   estimated revenue-impact-per-hour-of-outage figure, a specific customer
   contract's reliability clause).
4. Present the choice as: "cost of the reliability work" vs "cost of
   projected inaction by [specific date]" -- the same comparative framing
   feature proposals already implicitly use (cost of building vs value gained).
```

**Подводный камень:** это требует реального наличия лежащих в основе данных — реально измеренного тренда скорости расходования бюджета, реального условия SLA-контракта, реальной исторической оценки стоимости инцидента.

- **Сфабрикованное число** — голословная «большая цифра» подрывает доверие при первой же проверке.
- **Длительный ущерб** — как только проекция хоть раз оказалась необоснованной, последующие действительно обоснованные предложения из того же источника сталкиваются с намного более высокой планкой скептицизма.

> **Ключевая мысль:** сила — в том, что проекция обоснована так же строго, как оценка влияния на выручку у фичи — не риторический трюк, а применение к предложениям по надёжности того же стандарта доказательности, который организация уже применяет к фичам, что обычно и есть фактически недостающий ингредиент.

---

## Разобранный пример: две попытки представить одно и то же предложение

**Попытка 1 (неудачная, чисто качественная):**

```
Proposal presented to roadmap review, Q1:
  "Our payment-processing service's error rate has been creeping up over
   the last few months. We think we should prioritize investigating and
   fixing the underlying causes before it becomes a bigger problem."

Roadmap review outcome: deprioritized behind three named feature items,
  each with an attached revenue estimate. Reliability proposal rescheduled
  "for next quarter's planning" -- a soft deferral with no specific
  commitment attached.
```

**Попытка 2 (успешная, количественно оценённая), представленная в следующем квартале, после того как лежащий в основе тренд продолжился:**

```
Proposal presented to roadmap review, Q2, by the SAME team, same underlying
issue, now with concrete data gathered over the intervening quarter:

Data presented:
  - Error-budget burn rate for the payment-processing service's 99.9%
    availability SLO has averaged 2.3x sustainable over the last 8 weeks
    (measured, not estimated -- pulled directly from the existing burn-rate
    dashboard, see slo-error-budget-math.deep-dive.md for the underlying math).
  - At 2.3x, a 30-day error budget lasts about 13 days (30 / 2.3). After 8
    weeks at that rate the rolling 30-day budget is already overspent (about
    230% consumed), and availability is about 99.77% -- below the 99.9% SLA
    today, not at some vague point "eventually."
  - The company's three largest enterprise customers' contracts include an
    explicit 99.9% uptime SLA clause with a defined service-credit penalty:
    5% of monthly contract value per 0.1% of SLA breach, up to a maximum
    of 30% of monthly contract value.
  - Combined monthly contract value across those three customers: $210,000.
  - Projected consequence if the current burn rate continues unaddressed:
    99.77% is 0.13 points below the SLA, i.e. one full 0.1% step of breach,
    so 5% of monthly contract value in service credits across those three
    customers = $10,500/month in contractually OWED credits, recurring
    every month the breach condition persists. A slide to 99.7% would be
    two steps (10%, $21,000/month), and each further 0.1% adds another
    $10,500, up to the 30% cap.
  - Estimated engineering cost to address the root cause (identified via
    the existing postmortem history as a specific, well-understood
    connection-pool exhaustion pattern under peak load): 3 engineers,
    4 weeks = roughly 480 engineer-hours.

Roadmap review outcome: approved for the NEXT sprint (not deferred),
  specifically because the proposal now presented a concrete, dated,
  dollar-quantified cost-of-inaction figure directly comparable to the
  revenue-impact figures competing feature proposals were already using
  in the same review -- the decision-making FRAMEWORK didn't need to
  change, only the reliability proposal's own framing needed to match it.
```

**Почему это важно:** лежащая в основе инженерная проблема и её сложность были по сути идентичны между Q1 и Q2.

- **Что не изменилось** — фактическая серьёзность проблемы; возможно, она просто продолжилась вдоль тренда, уже измеримого в Q1 с чуть меньшим объёмом данных.
- **Что изменилось** — **доказательная полнота представления**.

| | Предложение Q1 | Предложение Q2 |
|---|---|---|
| Что оно требовало от руководства | Доверять качественному суждению против конкурирующих, строго количественно оценённых предложений по фичам | Сравнить одинаково строгую, одинаково датированную, одинаково выраженную в долларах проекцию |
| Асимметрия относительно предложений по фичам | Присутствует | Полностью устранена |

> **Ключевая мысль:** ожидание, пока количественно измеримый тренд полностью не обоснует себя, прежде чем поднимать предложение (как фактически, пусть и непреднамеренно, произошло между Q1 и Q2), не является необходимым — применяйте ту же строгость количественной оценки при *первом* же упоминании тревожного тренда, а не только после накопления достаточного объёма данных, делающих аргументацию очевидной задним числом.

---

## Заметка о конкретных величинах, которые делают эту технику рабочей

Техника обобщается за пределы этого единичного примера со штрафом SLA — любое из следующего может служить фигурой «конкретной цены бездействия», выбранной на основе того, что фактически контрактно, операционно или исторически обосновано для конкретного рассматриваемого сервиса:

```
- Contractual SLA service-credit penalties (as in the worked example above)
- Historical incident cost estimates (engineer-hours spent on past incidents
  from this same root cause, multiplied by a loaded engineering cost rate)
- Estimated revenue-per-minute of outage, for revenue-generating services
  with a directly measurable transaction-to-revenue conversion rate
- Customer churn risk, where historically quantifiable (e.g. "customers who
  experienced 2+ SLA-breaching incidents in a rolling 90-day window have
  historically churned at 3x the baseline rate" -- if this correlation has
  actually been measured from historical data, not merely asserted)
```

**Подводный камень:** не каждая проблема надёжности имеет одинаково чистый, доступный путь количественной оценки.

| Тип риска | Правильный аргумент приоритизации |
|---|---|
| Лежащие в основе данные существуют и конкретны | Описанная выше техника количественной оценки — здесь особенно мощна |
| Действительно важный, но сложно поддающийся количественной оценке риск (редкий, но катастрофический режим отказа в «хвосте», без исторического прецедента для оценки вероятности) | Совершенно другой аргумент — например, явное принятие риска/одобрение руководства, а не аргумент конкуренции в roadmap |

> **Ключевая мысль:** навязывание ощущаемого как сфабрикованное числа действительно сложно поддающемуся количественной оценке риску хуже, чем честное представление его как качественного решения о принятии риска, которое руководство должно принять явно — не маскируйте это под ложную количественную определённость, которой на самом деле нет.
