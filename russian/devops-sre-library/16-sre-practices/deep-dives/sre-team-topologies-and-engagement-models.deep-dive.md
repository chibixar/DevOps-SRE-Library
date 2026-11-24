# Глубокое погружение: топологии команд SRE и модели взаимодействия

(Раздел Tier 1 «SRE vs DevOps vs Platform Engineering» концептуально отличает SRE от смежных дисциплин. Этот deep-dive — про совершенно другую ось: учитывая, что организация решила запустить функцию SRE, *как именно* люди этой функции взаимодействуют с продуктовыми/девелоперскими командами день за днём — структурный/организационный вопрос, независимый от того, какого концептуального определения SRE придерживается компания.)

## Встроенная (embedded) модель

SRE назначаются напрямую в продуктовую команду, работая бок о бок с её инженерами фич, посещая те же совещания по планированию, разделяя тот же бэклог.

```
Product Team "Checkout":
  - 6 feature engineers
  - 2 embedded SREs (report into the team's own engineering manager, or
    into a separate SRE reporting line but physically/organizationally
    co-located with this team full-time)
```

**Сила:** глубокий, конкретный контекст — встроенный SRE по-настоящему понимает архитектуру именно этого сервиса, его конкретную историю отказов, его конкретный граф зависимостей, с глубиной, которую ротационный или централизованный инженер никогда не накапливает. Доверие со стороны продуктовой команды, как правило, высоко, поскольку SRE — известный, постоянный коллега, а не внешний аудитор.

**Подводный камень — основной риск: постепенное поглощение чистой работой над фичами**:

- **Гравитация** — встроенный SRE сидит внутри команды, чья основная система стимулов (скорость спринта, дедлайны поставки фич) ориентирована на фичи, и является дефицитным, способным инженером, сидящим прямо там на планировании; постоянно тянет к тикетам фич «только в этот спринт».
- **Как это разъедает** — редко единое драматическое решение; медленное накопление кажущихся разумными исключений («мы отстаём от roadmap Q3, может SRE помочь с этой фичей just this once»).
- **Конечное состояние** — без устранения этого встроенный SRE на практике становится вторым инженером фич, теряя специфичные для SRE практики (отслеживание toil, принудительное исполнение error budget, строгость capacity planning), которые оправдывали выделенную роль.
- **Контрмера** — зрелые организации с embedded-моделью явно защищают распределение времени SRE, например жёсткий минимум времени на SRE-специфичные проекты, обеспечиваемый кем-то вне управленческой цепочки самой продуктовой команды.

---

## Централизованная / платформенная модель

Единая команда SRE обслуживает множество продуктовых команд, как правило, строя и эксплуатируя общие инфраструктурные/платформенные возможности (общий пайплайн деплоя, общий стек observability, общую on-call-ротацию реагирования на инциденты для платформенных вопросов), а не будучи встроенной в какую-либо одну команду.

```
Central SRE Platform Team (12 engineers) serves:
  Product Team A, Product Team B, Product Team C, ... Product Team N

  Interaction model: product teams consume the platform's self-service
  tooling/APIs; the central team is NOT in each product team's daily
  planning meetings, and generally does not carry operational on-call
  responsibility for any individual product team's specific service logic.
```

**Сила:** экономия от масштаба — единый, хорошо построенный кусок общей инфраструктуры (пайплайн деплоя, стандартизированный шаблон дашборда отслеживания SLO) обслуживает все продуктовые команды разом, избегая дублированных усилий N встроенных SRE, каждый из которых отдельно изобретает похожие инструменты для своей команды.

**Подводный камень — основной риск: превращение в недостаточно обеспеченное ресурсами узкое место**: команда фиксированного размера, обслуживающая растущее число продуктовых команд, сталкивается с линейно растущим спросом против размера команды, который автоматически не растёт пропорционально.

- **Источники спроса** — всё больше команд, нуждающихся в онбординге на платформу, подающих запросы на новые возможности платформы, нуждающихся в помощи с отладкой проблем уровня платформы.
- **Природа** — структурное несоответствие ёмкости, а не провал производительности или приоритизации самой центральной команды.

| Симптом | Эффект |
|---|---|
| Растущее время ожидания для запросов к платформе | Более медленная поставка для каждой команды |
| Продуктовые команды строят собственные обходные решения вне платформы | Сводит на нет весь смысл платформы |
| Центральная команда воспринимается как неотзывчивая | Даже работая на полную мощность |

---

## Консультационная / временно-встроенная модель

SRE временно взаимодействуют с конкретной продуктовой командой в течение ограниченного периода (от недель до нескольких месяцев), с явной целью поднять практики надёжности этой команды собственными силами (инструментировать правильные SLI, выстроить runbook'и, установить политику error budget, закрыть конкретные пробелы в устойчивости) — а затем уходят, возвращая текущую операционную ответственность самой продуктовой команде.

```
Engagement lifecycle (illustrative):
  Week 0: Kickoff -- SRE consultant(s) assess the team's current practices
    against a baseline (production-readiness-review-style checklist).
  Weeks 1-6: Active engagement -- implement missing SLIs/SLOs, pair with the
    team's own engineers on resilience patterns, build initial runbooks,
    establish the team's own toil-tracking and error-budget mechanisms.
  Weeks 6-8: Handoff -- the PRODUCT TEAM's own engineers (not the SRE
    consultants) take ownership of maintaining everything built during
    the engagement, with the consulting SREs available for a short
    follow-up/support tail, then fully disengaging.
```

**Сила:** масштабируется дальше, чем embedded-модель (маленькая консультационная команда может последовательно поднять много продуктовых команд со временем, вместо того чтобы быть навсегда привязанной только к одной), при этом оставляя подлинную, долгосрочную способность (в отличие от общего инструментария чисто централизованной модели, консультационная модель специально выстраивает зрелость практики самой продуктовой команды, а не просто доступ к общей инфраструктуре).

**Подводный камень:** ценность модели полностью зависит от подлинного, устойчивого внедрения после завершения консультационного взаимодействия.

- **Провал «для галочки»** — команда реализует то, о чём просят во время взаимодействия, а затем позволяет практикам атрофироваться после ухода консультантов и прекращения социального/организационного давления.
- **Результат** — никакой долгосрочной пользы; возврат к состоянию до взаимодействия в течение нескольких кварталов.
- **Решение** — явная, отслеживаемая последующая проверка (повторное ревью спустя несколько месяцев), чтобы убедиться, что подъём действительно закрепился; не предполагайте, что одной передачи знаний достаточно для гарантии устойчивого изменения поведения.

---

## Сравнительная таблица

| | Embedded | Централизованная/Платформа | Консультационная |
|---|---|---|---|
| Масштабирование с числом продуктовых команд | Плохо — требуется линейный рост численности SRE на команду | Плохо после определённого числа команд — фиксированный размер команды, растущий спрос | Хорошо — последовательные взаимодействия, не требует постоянного покрытия 1:1 на команду |
| Глубина контекста по команде | Очень высокая | Низкая (уровень платформы, не специфично для команды) | Высокая во время взаимодействия, деградирует после передачи, если не подкрепляется |
| Риск потери SRE-специфичного фокуса | Высокий (поглощение работой над фичами) | Низкий (собственный мандат платформенной команды изначально SRE-специфичен) | Низкий во время взаимодействия, но зависит от устойчивости после передачи |
| Основной риск узкого места | Структурно отсутствует, но качество варьируется от команды к команде | Становится узким местом надёжности для каждой обслуживаемой команды | Ёмкость взаимодействий (сколько команд можно поднять за квартал) |

---

## Разобранный пример: централизованная команда, становящаяся узким местом при масштабе

```
Year 1: Company has 10 product teams. A centralized SRE platform team of 6
  engineers builds and operates: a shared CI/CD pipeline, a shared
  observability stack, a shared on-call escalation/paging system, and
  provides consultative support for SLO definition to any team that asks.

  Ratio: 6 SRE engineers : 10 product teams = genuinely manageable; the
  central team can respond to most platform requests within days, and
  has enough slack capacity to proactively improve the shared platform
  itself, not just react to incoming requests.

Year 3: Company has grown to 40 product teams. The central SRE platform
  team has grown to 9 engineers (a 50% headcount increase) while the
  number of teams it serves has grown 300%.

  Ratio: 9 SRE engineers : 40 product teams -- a 2.7x worse per-team
  ratio than Year 1.

  Observed symptoms:
  - Platform onboarding requests for new services have a 3-week queue
    (versus same-week in Year 1).
  - Several product teams, frustrated by the queue, have begun building
    their OWN bespoke deployment scripts outside the shared pipeline,
    specifically to avoid waiting on the central team -- directly
    undermining the standardization the platform model was meant to provide,
    and creating a growing long-tail of non-standard, now-unsupported
    tooling the central team has no visibility into.
  - The central team, already at capacity just handling the request queue,
    has near-zero remaining time to proactively improve the shared platform
    itself -- the team has shifted from "building the platform forward" to
    "purely triaging an ever-growing backlog," a qualitatively different
    and much less sustainable mode of operating.
  - On-call burden on the 9 central engineers has grown roughly proportional
    to the 40-team surface area they're now nominally responsible for
    supporting platform-level issues across, while the rotation grew only
    from 6 to 9 people -- 4x the surface over 1.5x the people means about
    2.7x the on-call load per engineer compared with Year 1.
```

**Организационное изменение, которое это решило: гибрид платформа-плюс-embedded.**

```
Resolution: the central platform team's mandate was explicitly narrowed to
  building and operating genuinely SHARED, horizontal capabilities (the CI/CD
  pipeline itself, the observability stack's core infrastructure, the paging
  system) -- NOT providing ongoing, team-specific consultative support for
  every individual product team's SLO definition or resilience review.

  A NEW, smaller pool of "embedded-rotating" SREs (effectively a lightweight
  version of the consulting model above) was created specifically to handle
  the team-specific uplift work the central team could no longer absorb --
  these engineers rotate through product teams for bounded engagements
  (similar to the Consulting Model's lifecycle), closing team-specific gaps,
  while the central platform team focuses exclusively on the shared
  infrastructure every team then consumes self-service, without needing
  direct central-team involvement per request.

  Result after one further year: platform onboarding queue dropped back to
  under a week (self-service, not request-queued), the bespoke-workaround
  tooling sprawl stopped growing (teams had a faster supported path again,
  removing their incentive to build around the platform), and the central
  team regained enough slack capacity to resume proactive platform
  investment rather than pure request triage.
```

**Почему это важно:** узкое место Year 3 не было провалом компетентности или усилий центральной команды — это было структурное несоответствие между моделью (централизованной, управляемой запросами, специфичной для команды поддержкой), которая масштабируется сублинейно с ростом организации, и организацией, растущей быстрее, чем кривая ёмкости этой модели.

| Диагноз | Решение | Результат |
|---|---|---|
| Проблема *топологии* (верно) | Изменить саму модель взаимодействия по мере масштабирования организации | Устраняет структурное несоответствие |
| Проблема *штата* (наивно) | «Просто наймите больше центральных SRE» — неустойчивый линейный найм SRE относительно продуктовых команд | Лишь откладывает следующий порог масштаба, на котором то же узкое место появится снова |

> **Ключевая мысль:** это часто разбираемый сценарий на собеседованиях именно потому, что наивное решение проблемы со штатом выглядит разумным и не работает.
