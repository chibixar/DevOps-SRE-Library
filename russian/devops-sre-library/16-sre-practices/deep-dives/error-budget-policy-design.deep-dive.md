# Глубокое погружение: дизайн политики Error Budget

## За пределами базовой заморозки: проектирование градуированной политики

Наивная политика error budget («100% бюджета осталось = нормальная работа, 0% = заморозить всё») — это грубая бинарность, не отражающая нюансы, нужные реальным организациям — градуированная, многоуровневая политика, привязанная к конкретным порогам остатка бюджета, с конкретными, заранее согласованными действиями на каждом уровне, даёт намного более применимое и пропорциональное руководство.

```
Tier 1 (Budget > 50% remaining): Normal operations.
  - No additional process overhead.
  - Standard release cadence and risk tolerance.

Tier 2 (Budget 20-50% remaining): Heightened caution.
  - New releases require canary analysis before full rollout (if not already standard practice).
  - Risky/high-blast-radius changes require additional review sign-off.
  - Team begins prioritizing a backlog of known reliability improvements for the next planning cycle.

Tier 3 (Budget 5-20% remaining): Reliability priority.
  - Non-essential feature releases are deferred.
  - Active reliability work (addressing root causes from recent postmortems) becomes the team's
    primary focus for the remainder of the budget period.
  - Daily/frequent budget-burn monitoring by the team lead.

Tier 4 (Budget < 5% remaining, or fully exhausted): Hard freeze.
  - All non-emergency changes halted.
  - All available engineering capacity redirected to reliability work specifically.
  - Freeze lifts only once budget recovers above a defined re-entry threshold (often NOT the
    same as the tier boundary — see hysteresis discussion below) or the measurement window resets.
```

**Подводный камень — эта политика должна быть определена и согласована ДО того, как она понадобится**:

| Политика согласована | Вероятный исход |
|---|---|
| Впервые *во время* реального кризиса исчерпания бюджета | Оспаривается, размывается под деловым давлением или просто игнорируется |
| Спокойно заранее, когда ни один конкретный релиз ещё ею не блокируется | Держится |

> **Ключевая мысль:** заранее согласованная политика устраняет сиюминутные переговоры между инженерией и бизнес-/продуктовыми стейкхолдерами о том, должен ли «этот конкретный случай» быть исключением — исключения, согласовываемые под давлением, если повторяются достаточно часто, делают политику бессмысленной.

---

## Гистерезис: избегание дребезга политики

Политика, которая запускает заморозку ровно на пороге (скажем, 20% остатка бюджета) и снимает заморозку ровно тогда, когда бюджет возвращается обратно выше этого же порога, уязвима к **дребезгу (flapping)**.

- **Триггер** — скорость расходования бюджета, колеблющаяся прямо около порога, заставляет систему быстро осциллировать между замороженным и размороженным состояниями.
- **Цена** — каждый переход несёт собственные накладные расходы (сообщение о заморозке, возобновление работы, переключение контекста) без обеспечения реальной стабильности ни в одном из состояний.

```
WITHOUT hysteresis: freeze triggers at 20%, lifts at 20% (same threshold)
  -> burn rate hovering near 20% causes the system to flap in and out of freeze
     repeatedly, each time briefly, providing no real stabilization benefit

WITH hysteresis: freeze triggers at 20%, but only LIFTS once budget recovers to 40%
  -> requires a more substantial, sustained recovery before resuming normal operations,
     avoiding rapid oscillation and providing a genuine "we've actually stabilized" signal
     before declaring the reliability-priority period over
```

Это напрямую аналогично гистерезису в системах управления в целом (термостат, включающий отопление при 68°F и выключающий при 72°F, а не оба при ровно 70°F, чтобы избежать быстрого цикла вкл/выкл) — применение того же принципа к переходам политики error budget предотвращает операционный churn политики, которая технически хорошо определена, но практически нестабильна на своей границе.

---

## Время сброса бюджета: rolling window vs календарный период

```
Calendar-period reset: budget resets to 100% on the 1st of each month (or each quarter)
  -> PROBLEM: an incident occurring on the 28th of the month consumes budget right before
     a "fresh start" just days later — the policy's teeth are blunted right when the
     incident's lessons are freshest, since the team is about to get a clean slate regardless

Rolling window (e.g. trailing 30 days): budget is calculated over the PREVIOUS 30 days,
continuously, not reset to a fixed calendar boundary
  -> an incident keeps counting in full until it is 30 days old, then drops out of the
     window: the budget recovers as bad events leave, not at an arbitrary calendar boundary
```

**Почему rolling window обычно предпочтительнее в зрелой практике SRE**: сброс по календарному периоду создаёт два искажения.

| Искажение | Календарный сброс | Rolling window |
|---|---|---|
| Извращённый стимул около границы | Команда, которая уже израсходовала свой бюджет, имея всего несколько дней в запасе, имеет мало стимула быть осторожной — свежий бюджет придёт в любом случае | Нет «бесплатного» периода, когда расходование бюджета не имеет последствий |
| Произвольный «полный отбой» | Ровно в точке сброса, даже если лежащая в основе проблема надёжности, вызвавшая расходование, не исправлена | Восстановление нужно заслужить: плохие события выходят из окна, только когда им исполняется полный срок окна, а не в административную календарную дату |

---

## Несколько SLO и взаимодействие политик

У сервиса обычно есть несколько отдельных SLO (доступность, latency, возможно SLO свежести данных или корректности) — полная политика error budget должна определять, как они взаимодействуют, поскольку они могут быть независимо исчерпаны в разное время или в комбинации.

```
Policy interaction options:
1. Most-restrictive-wins: if ANY SLO's error budget is exhausted, the most restrictive
   applicable tier (across all SLOs) applies — simple, conservative, but can trigger a
   full freeze from a single SLO's issue even if others are healthy.
2. Weighted/composite: define a single composite reliability score combining multiple
   SLOs (e.g. weighted by business impact), and apply policy tiers to the composite score
   rather than each SLO independently — more nuanced, but adds complexity and requires
   agreeing on relative weights in advance (itself a potentially contentious negotiation).
```

**Подводный камень:** команды иногда определяют многочисленные SLO, не продумав заранее это взаимодействие, обнаруживая только во время реального сценария нарушения нескольких SLO одновременно, что нет согласованного ответа на вопрос «какая политика применяется, когда и бюджет latency, И бюджет доступности одновременно исчерпаны, но не из-за одного и того же инцидента» — эта неоднозначность должна быть разрешена как часть изначального дизайна политики, а не импровизироваться во время реального инцидента.

---

## Исключения и экстренные изменения во время заморозки

Даже жёсткая заморозка обычно нуждается в явном, узком пути исключения для действительно срочных изменений (патч безопасности для активно эксплуатируемой уязвимости, фикс именно той проблемы, что вызвала исчерпание бюджета в первую очередь) — без этого жёсткая заморозка сама может стать риском надёжности/безопасности, блокируя изменения, которые на самом деле *улучшили* бы ситуацию.

```
Illustrative exemption criteria (must ALL be true):
1. The change directly addresses an active security vulnerability OR is a fix for the
   specific root cause currently consuming the error budget (not an unrelated feature).
2. The change has gone through an expedited but non-zero review (not bypassing review
   entirely, just compressing its timeline).
3. Explicit sign-off from [defined role, e.g. the SRE lead or incident commander if one
   is still active] is obtained and documented.
4. The change itself is deployed via the safest available mechanism (canary, not a
   full-fleet simultaneous rollout) specifically BECAUSE it's happening during an
   already-elevated-risk period.
```

**Почему чрезмерное ограничение исключений — тоже режим сбоя**: политика заморозки вообще без пути исключения стимулирует обходные пути.

- **Форма обходного пути** — инженер, убеждённый, что его фикс «очевидно нормальный», разворачивает его полностью вне обычного процесса, обходя собственные механизмы безопасности заморозки, такие как canary-анализ, именно потому, что официальный путь изменений заблокирован.
- **Исключение как функция безопасности** — хорошо спроектированный, узкий, но реальный путь исключения — это функция *безопасности* политики, а не лазейка, ослабляющая её.
- **Условие** — критерии должны быть действительно ограничительными и требовать реальной подотчётности (явное одобрение, документирование), а не быть тривиально самопредоставляемыми.

---

## Коммуникация состояния политики: делаем бюджет видимым

Политика, зависящая от конкретного числа остатка бюджета, применима на практике, только если это число действительно видимо и понятно людям, чьи решения она должна влиять (не только команде SRE, но и продакт-менеджерам, и руководству инженерии, решающим, что приоритизировать).

```promql
# Example: a dashboard panel showing remaining error budget as a percentage
100 * (1 - (
  sum(increase(http_requests_total{status=~"5.."}[30d]))
  /
  sum(increase(http_requests_total[30d]))
) / (1 - 0.999))
```

**Подводный камень:** число бюджета, похороненное в дашборде, на который никто за пределами команды SRE на самом деле не смотрит, не даёт никакой из тех межфункциональных выгод для принятия решений, ради которых этот фреймворк разработан.

- **Источник силы** — общая, видимая, взаимно понятная цифра, на которую ссылаются и инженерные, и продуктовые стейкхолдеры в одних и тех же разговорах о планировании/приоритизации.
- **Требуемое усилие** — активная коммуникация (регулярные отчёты, включение в совещания по планированию), сверх простого технического расчёта и наличия числа где-то.
