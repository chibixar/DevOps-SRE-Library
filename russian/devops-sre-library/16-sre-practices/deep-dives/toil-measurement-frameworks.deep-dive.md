# Глубокое погружение: фреймворки измерения Toil

(Раздел Tier 1 про Toil устанавливает определение — ручной, повторяющийся, автоматизируемый, тактический, без долгосрочной ценности, масштабируется линейно с ростом — и цель ~50%. Этот deep-dive — про намного более сложную практическую проблему: как на самом деле измерить toil достаточно точно, чтобы цифре можно было доверять и действовать на её основе.)

## Методология измерения 1: опросы отслеживания времени

Простейший подход: периодически просить инженеров самостоятельно сообщать, как они потратили своё время, категоризированное по корзинам (работа над фичами, toil, on-call/реагирование на инциденты, встречи, прочее).

```
Weekly self-report example (per engineer):
- Feature/project engineering: 18 hours
- Toil (manual deploys, manual scaling adjustments, repetitive investigation): 9 hours
- On-call/incident response: 7 hours
- Meetings/planning: 6 hours
```

**Подводный камень — самоотчитанные оценки toil систематически смещены, а не просто зашумлены**: инженеры склонны недоотчитывать toil по структурным причинам, а не из-за случайной ошибки.

| Смещение | Механизм |
|---|---|
| Сбой памяти (не нечестность) | Toil перемежается мелкими фрагментами в течение дня (10-минутный ручной push конфига здесь, 15-минутный ручной grep логов там), которые не воспринимаются как отдельный, запоминающийся блок так, как это делает 3-часовая сессия написания кода фичи — ретроспективное самоотчитание (конец дня или недели) систематически недоучитывает его |
| Социальная желательность | Toil по определению — менее престижная, менее «инженерная» категория; инженеры, заполняющие собственное распределение, имеют мягкий, но реальный стимул округлять в сторону более лестной корзины «проектной работы», осознанно или нет |

---

## Методология измерения 2: тегирование и анализ категорий тикетов

Более структурно надёжный подход: каждый операционный тикет/задача (в любой системе отслеживания, которую использует команда) помечается в момент создания или закрытия категорией, и процент toil вычисляется из **фактически зафиксированного объёма тикетов и времени до разрешения**, а не из ретроспективной человеческой памяти.

```
Ticket tagging scheme example:
- category: toil        (manual, repetitive, matches the Tier 1 definition exactly)
- category: incident     (novel investigation/response, not automatable by definition)
- category: project      (planned engineering work with enduring value)
- category: investigation (ambiguous -- see the measurement-error section below)
```

**Почему это важно:**

| | Опросы отслеживания времени | Тегирование категорий тикетов |
|---|---|---|
| Смещение из-за сбоя памяти | Подвержено | Менее подвержено — тикет существует как отдельный, снабжённый временной меткой артефакт, независимо от того, насколько фрагментированной ощущалась работа |
| Специфичный риск | Смещение самоотчёта (выше) | Сама таксономия может быть неверной или слишком грубой; точность целиком зависит от того, кто триажит/закрывает тикет, правильно и последовательно применяя категорию |

**Подводный камень:** неоднозначная корзина «investigation» в частности провоцирует именно ту мисклассификацию, которую разбирает пример ниже.

---

## Отличие toil от ценной, но некомфортной инженерной работы

Распространённая ошибка измерения: работа, которая неприятна, управляется прерываниями или операционно смежна, рефлекторно помечается как «toil», даже когда она не удовлетворяет критериям «автоматизируемости» и «без долгосрочной ценности» из определения Tier 1.

```
NOT toil (despite feeling similar): a novel, never-seen-before production incident
  requiring genuine investigation and judgment to diagnose -- this is high-value,
  non-repetitive engineering work, even though it's reactive/tactical in the moment,
  because it's not automatable BY DEFINITION (if it were automatable, it wouldn't
  have required novel investigation) and often DOES leave enduring value (the
  postmortem's action items genuinely improve the system).

GENUINELY toil: re-running the SAME manual diagnostic runbook for the SAME
  previously-diagnosed, well-understood alert pattern for the 40th time, with
  no automation ever built despite it recurring identically every time.
```

**Подводный камень:** граница между этими двумя не всегда чёткая на практике — именно здесь закрадывается ошибка измерения.

- **Скрытый toil** — категория «investigation», которая не отличает «подлинно новое, беспрецедентное расследование» от «ручная передиагностика известного, уже решённого паттерна, потому что никто ещё не автоматизировал диагностику», прячет toil внутри того, что выглядит как легитимная не-toil инженерная работа.
- **Последствие** — фреймворк, который не форсирует именно это различение, стабильно недоучитывает реальный toil, часто существенно.

---

## Бюджет Toil как операционный механизм

По аналогии с error budget (`error-budget-policy-design.deep-dive.md`), бюджет toil рассматривает цель ~50% не как аспирационный ориентир, а как потолок с явным, заранее согласованным организационным ответом при нарушении.

```
Toil budget policy (illustrative):
- Toil < 40% of team capacity: normal operations, no specific intervention needed.
- Toil 40-50%: flagged in the team's regular planning review; automation backlog
  items get prioritized ahead of an equivalent amount of new feature work.
- Toil > 50% (budget breached): the team's NEXT planning cycle must allocate a
  fixed minimum percentage (e.g. 25%) of total capacity specifically to toil-
  reduction automation work, tracked and reviewed explicitly, until toil
  measurement falls back under 50% for two consecutive measurement periods.
```

**Почему это важно:** в точности как и с error budget, процент toil, измеряемый и отчитываемый без прикреплённого организационного последствия при превышении цели, — это измерение без зубов.

- **Дрейф** — команды, которые «отслеживают toil» чисто как информационную метрику, без заранее согласованного ответа политики, видят, как цифра тихо дрейфует вверх бесконечно; ничто структурно не вынуждает коррекцию.
- **Позднее обнаружение** — к тому моменту, когда это замечают как реальную проблему (хроническая усталость on-call, пропущенные дедлайны проектов, расплывчато приписываемые «занятости»), это часто уже накопилось далеко за точку, в которой скромная инвестиция в автоматизацию могла бы решить проблему дёшево.

---

## Разобранный пример: измеренные 20% toil, маскирующие реальные 45%

```
Initial measurement (quarterly time-tracking survey, self-reported, aggregated
across an 8-engineer SRE team):
  Toil: 20% of total team capacity
  Project engineering: 45%
  On-call/incident response: 20%
  Meetings/other: 15%

Conclusion drawn at the time: "comfortably under the 50% target, no action needed."
```

```
A deeper audit is prompted six months later, not because the 20% number raised
suspicion on its own, but because the team's actual felt experience (persistent
sense of being "too busy for project work," frequent complaints about repetitive
on-call pages) didn't match a comfortable 20% toil figure. The audit re-examines
the underlying ticket data directly, rather than relying on the quarterly survey:

Ticket category breakdown (re-tagged by an independent reviewer, not the
original ticket-closer, specifically checking the "investigation" bucket):
  - Tickets originally tagged "toil": 20% of total ticket-hours (matches the
    survey number -- this part was accurate)
  - Tickets originally tagged "investigation": 31% of total ticket-hours

  Of that 31% "investigation" bucket, the reviewer examined the actual ticket
  content and found:
  - 60% of "investigation" tickets were resolving the SAME five recurring
    alert patterns, each with an IDENTICAL, previously-documented diagnostic
    procedure already written up in a runbook from a prior incident -- this
    is not novel investigation, it is UN-AUTOMATED, REPETITIVE toil that was
    simply mistagged because "investigation" felt like the more accurate-
    sounding category to whoever closed each individual ticket, without
    anyone checking whether this specific alert pattern had already been
    seen and diagnosed before.
  - The remaining 40% of "investigation" tickets were genuinely novel,
    first-time-seen issues -- correctly non-toil.

Recomputed toil percentage:
  Original toil (20%) + reclassified toil from investigation bucket
  (60% of 31% = 18.6%) = approximately 38.6%. A further reclassification
  of a subset of "on-call" tickets that showed the same repeated-pattern
  characteristic adds another 6.4 points, bringing the team's corrected
  figure to approximately 45%.
```

**Почему это важно:** исходная цифра 20% не была сфабрикована или небрежно измерена — это была честная сводка по таксономии со структурным слепым пятном: категория «investigation», достаточно широкая, чтобы поглотить подлинно повторяющуюся, автоматизируемую работу под ярлыком, который звучал как легитимная не-toil инженерия.

| | Исходные 20% | Скорректированные ~45% |
|---|---|---|
| Позиция относительно цели 50% | Комфортно ниже | Всё ещё технически ниже, но едва-едва |
| Разговор о планировании | «Действий не требуется» | «Мы в одном плохом квартале от нарушения бюджета, и у нас есть конкретная, выявленная, автоматизируемая причина (пять повторяющихся паттернов алертов с нулевыми инвестициями в автоматизацию), готовая к решению» |

> **Ключевая мысль:** любой фреймворк измерения toil нуждается в периодическом, независимом аудите, специально нацеленном на собственные неоднозначные/сборные категории, а не только в одноразовом дизайне таксономии — слепые пятна не объявляют о себе сами; они тихо накапливают неправильно классифицированный toil именно там, где названия категорий звучат наиболее легитимно.
