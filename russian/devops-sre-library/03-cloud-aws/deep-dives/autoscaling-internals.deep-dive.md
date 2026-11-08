# Глубокое погружение: внутреннее устройство Auto Scaling

> **Область:** механика EC2 Auto Scaling group (ASG) — цикл управления, типы политик, прогрев,
> health check'и, завершение, lifecycle hook'и, instance refresh, warm pools и Spot.
> Базовые концепции — в `../aws.md` (раздел Auto Scaling). Масштабирование на уровне Kubernetes (HPA,
> Cluster Autoscaler, Karpenter) — в
> `../../06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md`. Дренаж балансировщика
> нагрузки и тайминги health check — в `elb-alb-nlb-internals.deep-dive.md`.

---

## Оглавление

- [Ментальная модель](#ментальная-модель)
- [Цикл принятия решения о масштабировании](#цикл-принятия-решения-о-масштабировании)
- [Типы политик масштабирования](#типы-политик-масштабирования)
- [Внутреннее устройство target tracking](#внутреннее-устройство-target-tracking)
- [Step и simple scaling](#step-и-simple-scaling)
- [Predictive и scheduled scaling](#predictive-и-scheduled-scaling)
- [Cooldown и прогрев инстансов](#cooldown-и-прогрев-инстансов)
- [Health check'и и замена](#health-checkи-и-замена)
- [Политики завершения и защита от scale-in](#политики-завершения-и-защита-от-scale-in)
- [Lifecycle Hook'и](#lifecycle-hookи)
- [Warm Pools](#warm-pools)
- [Instance Refresh и rolling-замена](#instance-refresh-и-rolling-замена)
- [Spot и mixed instances](#spot-и-mixed-instances)
- [Разобранный пример: размер реакции на всплеск](#разобранный-пример-размер-реакции-на-всплеск)
- [Режимы сбоя и отладка](#режимы-сбоя-и-отладка)
- [Операционный справочник](#операционный-справочник)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## Ментальная модель

ASG — это **согласователь желаемого состояния** для количества EC2-инстансов. Политики меняют только
одно число — `DesiredCapacity` — в диапазоне `[MinSize, MaxSize]`. Всё остальное (запуск,
завершение, ребаланс, замена) — это работа согласователя по приведению реального состояния к этому числу.

```
   метрики CloudWatch ──► алерты / прогнозы ──► политики масштабирования
                                                        │  вычисляют новое желаемое
                                                        ▼
   плановые действия ───────────────────────► DesiredCapacity (ограничено Min..Max)
   ручная установка desired-capacity ────────►          │
                                                        ▼
                                          Согласователь ASG (по AZ)
                         ┌──────────────┬──────────────┼──────────────┬─────────────┐
                         ▼              ▼              ▼              ▼             ▼
                      Запуск       Завершение    AZRebalance   ReplaceUnhealthy  Lifecycle
                   (launch tmpl)  (полит. заверш)  (распредел AZ) (health check)    hook'и
```

| Концепция | Что это | Кто меняет |
|---|---|---|
| `MinSize` / `MaxSize` | Жёсткие границы для желаемого | Вы (IaC) |
| `DesiredCapacity` | Целевое количество | Политики, расписания, вы |
| Счётчик `InService` | Инстансы, прошедшие health check | Согласователь |
| Версия launch template | Как выглядит новый инстанс | Вы; instance refresh раскатывает её |
| Приостановленные процессы | Отключённые под-циклы согласователя | Вы, во время инцидентов |

> **Ключевая мысль:** «auto scaling» — это две отдельные системы: система **принятия решений**
> (политики, вычисляющие желаемое) и система **актуации** (согласователь). Большинство production-проблем
> живут в актуации: падающие запуски, health check'и, убивающие новые инстансы, или завершение,
> выбирающее не тот инстанс — не в математике политик.

**Подводный камень:** управление `DesiredCapacity` в Terraform, пока политики тоже его меняют, приводит к тому, что каждый
`plan` пытается сбросить ёмкость. Добавьте `lifecycle { ignore_changes = [desired_capacity] }` или уберите
этот атрибут после создания.

---

## Цикл принятия решения о масштабировании

Target tracking — наиболее используемый тип политики — это демпфированный контроллер обратной связи, а не пороговый
триггер.

1. **Сбор** — CloudWatch получает метрику (`ASGAverageCPUUtilization` и т.п.) с гранулярностью
   1 минута при детальном мониторинге; 5 минут при базовом мониторинге.
2. **Алерт** — политика владеет двумя алертами CloudWatch: верхним алертом (scale out) и нижним алертом
   (scale in). Их окна оценки намеренно асимметричны.
3. **Вычисление** — при срабатывании алерта сервис вычисляет новую желаемую ёмкость примерно пропорционально
   `текущая_метрика / target`, так что большее отклонение даёт больший шаг.
4. **Демпфирование** — инстансы, всё ещё находящиеся в прогреве, исключаются из агрегированной метрики и частично
   учитываются в ёмкости, так что контроллер не учитывает дважды ёмкость «в полёте».
5. **Актуация** — согласователь запускает или завершает; lifecycle hook'и и health check'и определяют,
   когда новая ёмкость засчитывается как `InService`.

```
t=0        t=1-3 мин           t=3-4 мин            t=4-8 мин              t=8+ мин
всплеск ─► метрика превышена ─► алерт срабатывает ─► инстансы грузятся + ─► прогрев завершён, метрика
           верхний алерт          (3/3)              desired += N          инициализация прил. + hook'и  агрегируется снова
           │◄─────────────────── от 4 до 10 минут от спроса до полезной ёмкости ───────────────►│
```

> **Ключевая мысль:** время реакции от начала до конца = задержка метрики + оценка алерта + загрузка + инициализация приложения +
> прогрев — обычно **4–10 минут**. Всплески трафика приходят за секунды. Auto scaling справляется
> с трендами; очереди, load shedding и запас мощности справляются со всплесками.

**Подводный камень:** цель в 50% CPU — это не «50% потрачено впустую» — это запас мощности, поглощающий
разрыв реакции в 4–10 минут. Поднятие цели до 80% для экономии денег убирает буфер, который
покрывает время загрузки.

---

## Типы политик масштабирования

| Тип | Триггер | Корректировка | Модель cooldown | Лучше всего для |
|---|---|---|---|---|
| **Target tracking** | Алерты, управляемые политикой | Пропорциональная, вычисляется AWS | Прогрев инстанса | По умолчанию для большинства флотов |
| **Step scaling** | Ваш алерт CloudWatch | Ваша таблица шагов | Прогрев инстанса; реагирует на дальнейшие нарушения | Нелинейная реакция, кастомные метрики |
| **Simple scaling** | Ваш алерт CloudWatch | Одна фиксированная корректировка | Cooldown блокирует дальнейшую активность | Устаревшее; избегать |
| **Predictive** | ML-прогноз | Заранее задаёт минимальную ёмкость | н/д | Сильные дневные/недельные циклы |
| **Scheduled action** | Cron / одноразово | Задаёт Min/Max/Desired | н/д | Известные события, рабочие часы |

### Несколько политик на одном ASG

- **Scale-out** — когда несколько политик срабатывают, ASG применяет ту, что даёт **наибольшую**
  ёмкость.
- **Scale-in** — также наибольшую итоговую ёмкость, так что scale-in происходит только когда **все**
  политики, способные на scale-in, согласны.
- **Комбинирование** — target tracking по CPU плюс target tracking по `ALBRequestCountPerTarget` — это
  распространённая пара: побеждает та, что требует больше ёмкости.

**Подводный камень:** политика step-scaling scale-in в комбинации с политикой target-tracking может конфликтовать —
target tracking масштабирует наружу, step scale-in тянет назад. Держите scale-in в одной политике, либо установите
`DisableScaleIn: true` на вторичной политике target-tracking.

---

## Внутреннее устройство target tracking

### Предопределённые метрики

| `PredefinedMetricType` | Значение | Примечания |
|---|---|---|
| `ASGAverageCPUUtilization` | Средний CPU по группе | Самая распространённая; плохо для I/O-зависимых приложений |
| `ASGAverageNetworkIn` / `Out` | Байт на инстанс | Сетевые прокси |
| `ALBRequestCountPerTarget` | Запросов на таргет в минуту | Нужен `ResourceLabel`; лучше всего для web-уровней |

```bash
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name rps-per-target \
  --policy-type TargetTrackingScaling \
  --target-tracking-configuration '{
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/web-alb/50dc6c495c0c9188/targetgroup/web-tg/943f017f100becff"
    },
    "TargetValue": 1000.0,
    "DisableScaleIn": false
  }'
```

Формат `ResourceLabel` — `app/<alb-name>/<alb-id>/targetgroup/<tg-name>/<tg-id>` — хвост
двух ARN, объединённый вместе.

### Управляемые алерты

| Алерт | Типичная оценка (метрика 1-мин) | Назначение |
|---|---|---|
| `TargetTracking-<asg>-AlarmHigh-<uuid>` | 3 точки данных по 3 минуты | Быстрый scale-out |
| `TargetTracking-<asg>-AlarmLow-<uuid>` | 15 точек данных по 15 минут | Медленный, консервативный scale-in |

- **Не редактируйте их** — политика владеет ими и перезаписывает ручные изменения.
- **Не удаляйте их** — политика молча перестаёт работать.
- **Нижний алерт в `INSUFFICIENT_DATA`**, когда группа на нуле или метрика отсутствует — это
  ожидаемо, а не сбой.

### Пропорциональная математика

AWS не публикует точный алгоритм; наблюдаемое поведение приближённо соответствует:

```
new_desired ≈ ceil( current_in_service × current_metric / target )
```

| Текущие инстансы | CPU сейчас | Target | Примерное новое желаемое |
|---|---|---|---|
| 10 | 80% | 50% | ceil(10 × 80/50) = **16** |
| 10 | 55% | 50% | ceil(11.0) = **11** |
| 10 | 30% | 50% | 6 (после 15 мин устойчивого состояния) |
| 4 | 95% | 60% | ceil(6.33) = **7** |

> **Ключевая мысль:** target tracking предполагает, что метрика масштабируется **обратно и линейно** с
> количеством инстансов. CPU на stateless web-уровне так и делает; глубина очереди, задержка и «активные
> соединения» от сервиса с долгоживущими соединениями — нет. Для них используйте кастомную метрику, которая
> является per-instance (например, бэклог на инстанс), так что удвоение инстансов уменьшает метрику вдвое.

### Кастомная метрика с metric math (бэклог на инстанс)

```json
{
  "CustomizedMetricSpecification": {
    "Metrics": [
      { "Id": "m1", "ReturnData": false,
        "MetricStat": { "Metric": { "Namespace": "AWS/SQS", "MetricName": "ApproximateNumberOfMessagesVisible",
          "Dimensions": [{ "Name": "QueueName", "Value": "jobs" }] }, "Stat": "Sum" } },
      { "Id": "m2", "ReturnData": false,
        "MetricStat": { "Metric": { "Namespace": "AWS/AutoScaling", "MetricName": "GroupInServiceInstances",
          "Dimensions": [{ "Name": "AutoScalingGroupName", "Value": "worker-asg" }] }, "Stat": "Average" } },
      { "Id": "e1", "Expression": "m1 / m2", "Label": "BacklogPerInstance", "ReturnData": true }
    ]
  },
  "TargetValue": 100
}
```

- **Целевое значение** = приемлемая задержка / время обработки сообщения. 10 с на сообщение и допустимый бэклог
  1000 с → target 100 сообщений на инстанс.
- **`GroupInServiceInstances`** требует включённого сбора групповых метрик
  (`aws autoscaling enable-metrics-collection --granularity 1Minute`).

**Подводный камень:** если `m2` может быть нулём (группа масштабирована до 0), `m1 / m2` не определено и политика не может
масштабироваться с нуля. Держите `MinSize ≥ 1` для воркеров с target-tracking, либо управляйте масштабированием с нуля
отдельной step-политикой по сырой глубине очереди.

---

## Step и simple scaling

### Механика step scaling

Границы шагов **относительны порогу алерта**, а не абсолютным значениям метрики.

```bash
# Порог алерта: CPU > 60
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name step-scale-out \
  --policy-type StepScaling \
  --adjustment-type ChangeInCapacity \
  --metric-aggregation-type Average \
  --estimated-instance-warmup 180 \
  --step-adjustments \
    'MetricIntervalLowerBound=0,MetricIntervalUpperBound=10,ScalingAdjustment=1' \
    'MetricIntervalLowerBound=10,MetricIntervalUpperBound=25,ScalingAdjustment=3' \
    'MetricIntervalLowerBound=25,ScalingAdjustment=6'
```

| Значение CPU | Превышение выше 60 | Совпавший шаг | Корректировка |
|---|---|---|---|
| 65% | 5 | `[0,10)` | +1 |
| 78% | 18 | `[10,25)` | +3 |
| 92% | 32 | `[25,∞)` | +6 |

### Типы корректировки

| `AdjustmentType` | Пример | Примечания |
|---|---|---|
| `ChangeInCapacity` | +3 | Абсолютная дельта |
| `ExactCapacity` | =12 | Задаёт желаемое напрямую |
| `PercentChangeInCapacity` | +20% | Округляет; используйте `MinAdjustmentMagnitude`, чтобы малые группы тоже двигались |

### Step vs simple во время прогрева

- **Step scaling** продолжает оценивать, пока инстансы прогреваются. Если нарушение вырастает до более высокого
  шага, добавляется только **разница** между новым шагом и уже находящейся в полёте ёмкостью.
- **Simple scaling** ждёт истечения cooldown, прежде чем реагировать на что-либо ещё — всплеск,
  усиливающийся во время cooldown, игнорируется до 300 с.

**Подводный камень:** step scaling нуждается в **соответствующей политике scale-in** со своим собственным алертом; забудьте
про неё, и флот будет только расти до `MaxSize`. Target tracking создаёт оба направления за вас.

---

## Predictive и scheduled scaling

### Predictive scaling

| Свойство | Значение |
|---|---|
| Используемая история | До 14 дней; нужно минимум 24 часа для построения прогноза |
| Горизонт прогноза | Следующие 48 часов, по часовым корзинам |
| Обновление прогноза | Несколько раз в день (задокументировано как каждые 6 часов) |
| Режимы | `ForecastOnly` (оценивать), `ForecastAndScale` (действовать) |
| Эффект | Поднимает **минимальную** ёмкость в час; реактивные политики по-прежнему масштабируют выше неё |
| `SchedulingBufferTime` | Секунды для запуска заранее до часа прогноза (0–3600) |
| `MaxCapacityBreachBehavior` | `HonorMaxCapacity` или `IncreaseMaxCapacity` с `MaxCapacityBuffer` % |

```bash
aws autoscaling put-scaling-policy \
  --auto-scaling-group-name web-asg \
  --policy-name predictive-cpu \
  --policy-type PredictiveScaling \
  --predictive-scaling-configuration '{
    "MetricSpecifications": [{
      "TargetValue": 50,
      "PredefinedMetricPairSpecification": { "PredefinedMetricType": "ASGCPUUtilization" }
    }],
    "Mode": "ForecastOnly",
    "SchedulingBufferTime": 600
  }'

aws autoscaling get-predictive-scaling-forecast \
  --auto-scaling-group-name web-asg --policy-name predictive-cpu \
  --start-time 2026-12-01T00:00:00Z --end-time 2026-12-02T00:00:00Z
```

- **Сначала запустите `ForecastOnly` на неделю** — сравните прогноз с реальной нагрузкой на графике в консоли
  перед переключением на `ForecastAndScale`.
- **Комбинируйте с target tracking** — predictive обрабатывает известный рост, реактивное — отклонение.

### Scheduled actions

```bash
aws autoscaling put-scheduled-update-group-action \
  --auto-scaling-group-name web-asg \
  --scheduled-action-name weekday-morning \
  --recurrence "0 8 * * 1-5" \
  --time-zone "Asia/Manila" \
  --min-size 10 --max-size 40
```

- **`--time-zone`** принимает имена IANA; без него повторение — в UTC. 08:00 Asia/Manila (UTC+8) — это
  00:00 UTC.
- **Задавайте Min, а не Desired** — задание `DesiredCapacity` в расписании перезаписывается следующей
  оценкой политики; поднятие `MinSize` держит пол.

**Подводный камень:** predictive scaling учится на истории, включая инциденты. Неделя с аутажем
(ёмкость принудительно нулевая, метрика отсутствует) или разовое событие запуска искажает прогноз до
14 дней. Переключайтесь на `ForecastOnly` после аномальных недель.

---

## Cooldown и прогрев инстансов

| Настройка | Область | Применяется к | По умолчанию |
|---|---|---|---|
| `DefaultCooldown` | ASG | Только simple scaling (и ручное масштабирование с `--honor-cooldown`) | 300 с |
| `DefaultInstanceWarmup` | ASG (добавлено в 2022) | Target tracking, step, predictive, instance refresh | Не задано |
| `EstimatedInstanceWarmup` | Политика | Target tracking / step, когда прогрев на уровне ASG не задан | Откатывается к `DefaultCooldown` |
| `InstanceWarmup` | Настройка instance refresh | Только refresh | Откатывается к прогреву ASG, затем к grace period |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --default-instance-warmup 180
```

### Что прогрев реально делает

- **Исключение метрики** — метрики прогревающегося инстанса не агрегируются в
  `ASGAverageCPUUtilization` для решений о масштабировании.
- **Учёт ёмкости** — прогревающиеся инстансы учитываются в «уже добавленной» ёмкости, так что
  следующая оценка не запускает их снова.
- **Не grace period для health check** — прогрев не защищает инстанс от пометки
  unhealthy; это делает `HealthCheckGracePeriod`.

| Значение прогрева | Эффект | Режим сбоя |
|---|---|---|
| Слишком короткое (30 с для 3-минутной загрузки JVM) | Холодные инстансы сообщают о низком CPU → среднее падает | Scale-in свежезапущенных инстансов; flapping |
| Соответствует готовности | Стабильно | — |
| Слишком длинное (900 с для 60-секундной загрузки) | Избыточный scale-out: метрика продолжает исключать готовые инстансы | Перехлест, стоимость |

> **Ключевая мысль:** установите `DefaultInstanceWarmup` на измеренное время от `InService` до
> «обслуживания при устойчивом состоянии CPU». Измерьте его: запустите один инстанс и постройте график CPU против
> количества запросов. Установка на уровне ASG (с 2022 года) делает каждую политику и instance
> refresh согласованными.

**Подводный камень:** установка `DefaultInstanceWarmup` в `0` — это не то же самое, что незаданное — `0` означает «инстансы
учитываются немедленно», что заново вносит flapping холодных инстансов, для предотвращения которого это существует.

---

## Health check'и и замена

| Тип health check | Источник | Ловит | Пропускает |
|---|---|---|---|
| `EC2` (всегда включён) | Status check EC2, состояние инстанса | Сбой оборудования/гипервизора, остановленный инстанс | Мёртвое приложение |
| `ELB` | Здоровье target group | Приложение не отвечает на health path | Health path слишком поверхностный |
| `EBS` (добавлено в 2023) | Статус тома EBS | Повреждённые подключённые тома | — |
| `VPC_LATTICE` | Здоровье таргета Lattice | Таргеты, зарегистрированные в Lattice | — |
| Кастомный | `set-instance-health` от вашего агента | Что угодно, что вы определите | — |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --health-check-type ELB \
  --health-check-grace-period 240

aws autoscaling set-instance-health \
  --instance-id i-0abc123 --health-status Unhealthy --no-should-respect-grace-period
```

### Grace period vs прогрев vs пороги ELB

| Таймер | По умолчанию | Защищает от |
|---|---|---|
| `HealthCheckGracePeriod` | 300 с в консоли, 0 через API/CLI если опущено | Убийство ещё загружающегося инстанса |
| `DefaultInstanceWarmup` | не задано | Искажение метрики от загружающихся инстансов |
| Порог unhealthy ALB × интервал | 2 × 30 с | Flapping таргетов |
| Heartbeat lifecycle hook | 3600 с | Зависание автоматизации hook |

- **Тип health check ELB + слишком короткий grace period** — инстанс запущен, приложение занимает 5 мин,
  таргет unhealthy на 2 минуте, ASG завершает и перезапускает → бесконечный цикл замены.
- **Замена — это завершение-затем-запуск** для unhealthy инстансов; ёмкость падает на один во время
  замены, если не существует warm pool или запасной мощности.

**Подводный камень:** с `HealthCheckType: ELB` общий аутаж downstream-зависимости (база данных недоступна, каждый health
check падает, потому что health-эндпоинт проверяет БД) помечает **каждый** инстанс как unhealthy, и
ASG заменяет весь флот тем же самым аутажем. Держите health check'и балансировщика нагрузки поверхностными
(процесс жив, может обслуживать), а проверки зависимостей размещайте в отдельном сигнале готовности.

---

## Политики завершения и защита от scale-in

### Порядок завершения по умолчанию

```
Нужен scale-in
   │
   ▼
1. Выбрать AZ с наибольшим количеством инстансов (держать AZ сбалансированными)
   │
   ▼
2. Внутри групп mixed-instances: выровнять разделение On-Demand / Spot со стратегией выделения
   │
   ▼
3. Предпочесть инстансы на самом старом launch template / launch configuration
   │
   ▼
4. Предпочесть инстансы, ближайшие к следующему часу биллинга
   │
   ▼
5. Случайно
```

| Имя политики | Выбирает |
|---|---|
| `Default` | Порядок выше |
| `AllocationStrategy` | Ребаланс в сторону стратегии выделения mixed-instances |
| `OldestLaunchTemplate` / `OldestLaunchConfiguration` | Сначала устаревшая конфигурация — полезно в середине rollout'а |
| `OldestInstance` | Сначала самый долгоживущий — ротирует долгоживущие инстансы |
| `NewestInstance` | Сначала новейший — тестирование нового шаблона на нескольких инстансах |
| `ClosestToNextInstanceHour` | Оптимизация биллинга (редко актуально при посекундном биллинге) |
| Кастомная Lambda (ARN) | Ваша функция возвращает ID инстансов для завершения |

```bash
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name web-asg \
  --termination-policies "OldestLaunchTemplate" "OldestInstance"

aws autoscaling set-instance-protection \
  --auto-scaling-group-name worker-asg \
  --instance-ids i-0abc123 --protected-from-scale-in
```

### Паттерны защиты от scale-in

- **Долгоработающие воркеры заданий** — воркер устанавливает защиту на себя, когда берёт задание, и
  снимает её по завершении. Scale-in удаляет только простаивающих воркеров.
- **`NewInstancesProtectedFromScaleIn`** — дефолт на уровне группы; комбинируйте со сбросом воркером
  собственного флага, иначе группа никогда не уменьшится.
- **Защита не останавливает** замену по health check, прерывание Spot или ручное завершение.

**Подводный камень:** `AZRebalance` может завершить инстансы, которых вы не ожидали — после восстановления аутажа AZ,
ASG запускает в восстановленной AZ и завершает в перенаселённых. Он запускает сначала,
так что группа может временно превысить `MaxSize` на 10% или один инстанс (в зависимости от того, что больше).
Приостановите `AZRebalance` для stateful-групп, которые не должны перемещаться.

---

## Lifecycle Hook'и

Hook'и приостанавливают инстанс в состоянии ожидания, чтобы внешняя автоматизация могла действовать перед тем, как он войдёт в
обслуживание или завершится.

```
            Запуск                                          Scale-in / unhealthy / refresh
              │                                                        │
              ▼                                                        ▼
          Pending                                               Terminating
              │  hook: EC2_INSTANCE_LAUNCHING                          │  hook: EC2_INSTANCE_TERMINATING
              ▼                                                        ▼
        Pending:Wait ──heartbeat──► (ваша автоматизация)        Terminating:Wait ──► дренаж, flush, дерегистрация
              │  complete-lifecycle-action CONTINUE                    │  CONTINUE или ABANDON
              ▼                                                        ▼
        Pending:Proceed                                        Terminating:Proceed
              │                                                        │
              ▼                                                        ▼
          InService                                               Terminated
```

```bash
aws autoscaling put-lifecycle-hook \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING \
  --heartbeat-timeout 300 \
  --default-result CONTINUE

# От инстанса или автоматизации, когда дренаж завершён
aws autoscaling complete-lifecycle-action \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --instance-id i-0abc123 \
  --lifecycle-action-result CONTINUE

# Продлить ожидание, пока работа продолжается
aws autoscaling record-lifecycle-action-heartbeat \
  --auto-scaling-group-name web-asg \
  --lifecycle-hook-name drain-connections \
  --instance-id i-0abc123
```

### Тайминговые ограничения

| Параметр | Значение |
|---|---|
| `HeartbeatTimeout` | 30–7200 с; по умолчанию 3600 с |
| Максимальное общее ожидание | 48 часов или 100 × heartbeat timeout, смотря что меньше |
| Цели уведомлений | EventBridge (без конфигурации), SNS, SQS |
| `detail-type` EventBridge | `EC2 Instance-launch Lifecycle Action`, `EC2 Instance-terminate Lifecycle Action` |

### Семантика результата по умолчанию

| Переход | `CONTINUE` | `ABANDON` |
|---|---|---|
| Launching | Переход к `InService` | **Завершить** инстанс (защита от сбоя неудачной настройки) |
| Terminating | Завершить после оставшихся hook'ов | Завершить, **пропустить оставшиеся hook'и** |

> **Ключевая мысль:** hook завершения — это ASG-эквивалент Kubernetes `preStop` +
> `terminationGracePeriodSeconds`. Без него scale-in отправляет инстансы прямо в завершение,
> пока задержка дерегистрации балансировщика нагрузки всё ещё выполняется — запросы в полёте прерываются,
> когда инстанс выключается, а не когда LB прекращает отправку.

### Порядок дренажа при завершении

1. ASG входит в `Terminating:Wait` и, если подключён к target group, начинает дерегистрацию.
2. Target group прекращает новые запросы; существующие продолжаются в течение `deregistration_delay`.
3. Агент инстанса получает событие EventBridge, сбрасывает буферы, завершает задания.
4. Агент вызывает `complete-lifecycle-action CONTINUE`.
5. Инстанс завершается.

**Подводный камень:** launch hook, чья автоматизация падает, оставляет инстансы в `Pending:Wait` на весь
heartbeat (по умолчанию один час) — ASG считает их в желаемой ёмкости, так что флот выглядит
«масштабированным», пока ничего не обслуживается. Используйте короткий heartbeat (300–600 с) с `ABANDON` как результатом
по умолчанию для launch hook'ов.

---

## Warm Pools

Warm pool держит предварительно инициализированные инстансы вне группы, готовые перейти в обслуживание быстрее,
чем холодный запуск.

```
             Warm pool (не InService, не учитывается в Desired)
   ┌──────────────────────────────────────────────────────────┐
   │  Warmed:Stopped    → оплата только EBS, старт ~30–60 с         │
   │  Warmed:Hibernated → оплата EBS + снапшот RAM, быстрое возобновление│
   │  Warmed:Running    → полная оплата инстанса, самый быстрый        │
   └──────────────────────────────────────────────────────────┘
                 │ scale-out забирает из пула первым делом
                 ▼
            ASG InService ──scale-in──► обратно в пул (ReuseOnScaleIn=true) или завершение
```

```bash
aws autoscaling put-warm-pool \
  --auto-scaling-group-name web-asg \
  --pool-state Stopped \
  --min-size 4 \
  --max-group-prepared-capacity 20 \
  --instance-reuse-policy '{"ReuseOnScaleIn": true}'
```

| Параметр | Значение |
|---|---|
| `PoolState` | `Stopped`, `Running`, `Hibernated` |
| `MinSize` | Минимум инстансов, хранимых в пуле |
| `MaxGroupPreparedCapacity` | Предел на `InService + warm`; по умолчанию — `MaxSize` ASG |
| `ReuseOnScaleIn` | Возвращать инстансы, прошедшие scale-in, в пул вместо завершения |

### Числовой пример

| Путь | Загрузка + инициализация | Scale-out из 10 инстансов пригоден после |
|---|---|---|
| Холодный запуск, JVM-приложение с 4-мин инициализацией | ~5 мин | ~5–6 мин |
| Warm pool `Stopped` (инициализация выполнена один раз) | ~45 с старт + ~30 с возобновление приложения | ~1,5 мин |
| Warm pool `Running` | ~0 | Только время health check |

- **Lifecycle hook'и срабатывают при входе в пул** — launch hook выполняется, когда инстанс впервые подготавливается
  для пула; ваш bootstrap должен определить «идёт в warm pool» против «идёт в обслуживание»
  (проверить целевое lifecycle-состояние через IMDS `autoscaling/target-lifecycle-state`).
- Группы **mixed instances** поддерживаются только если они чисто On-Demand и без instance weighting; **Spot не поддерживается**.

**Подводный камень:** инстансы в пуле `Stopped` всё ещё держат свои тома EBS и свой **AMI, запечённый на момент
подготовки**. После изменения launch template warm-инстансы устаревают, пока instance
refresh или recycle пула их не заменит — первый scale-out после деплоя может ввести старый код
в обслуживание.

---

## Instance Refresh и rolling-замена

Instance refresh заменяет инстансы для соответствия текущему launch template, партиями, ограниченными
процентами здоровой ёмкости.

```bash
aws autoscaling start-instance-refresh \
  --auto-scaling-group-name web-asg \
  --strategy Rolling \
  --desired-configuration '{"LaunchTemplate": {"LaunchTemplateName": "web-lt", "Version": "$Latest"}}' \
  --preferences '{
    "MinHealthyPercentage": 90,
    "MaxHealthyPercentage": 120,
    "InstanceWarmup": 180,
    "SkipMatching": true,
    "CheckpointPercentages": [10, 50, 100],
    "CheckpointDelay": 600,
    "AutoRollback": true,
    "AlarmSpecification": { "Alarms": ["web-5xx-high"] },
    "ScaleInProtectedInstances": "Ignore",
    "StandbyInstances": "Ignore"
  }'

aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg
aws autoscaling cancel-instance-refresh   --auto-scaling-group-name web-asg
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg
```

| Настройка | По умолчанию | Эффект |
|---|---|---|
| `MinHealthyPercentage` | 90 | Пол здоровой ёмкости во время refresh |
| `MaxHealthyPercentage` (2023) | 100 | Выше 100 → запуск-перед-завершением; до 200 |
| `InstanceWarmup` | Прогрев ASG | Ожидание перед учётом нового инстанса как здорового |
| `SkipMatching` | false | Пропустить инстансы, уже находящиеся на целевой конфигурации |
| `CheckpointPercentages` / `CheckpointDelay` | нет | Пауза для времени выдержки на процентных вехах |
| `AutoRollback` (2023) | false | Откатиться при сбое или алерте |
| `AlarmSpecification` | нет | Алерты CloudWatch, которые проваливают refresh |
| `ScaleInProtectedInstances` | `Wait` | `Refresh`, `Ignore` или `Wait` |

### Математика партий

| Желаемое | Min% | Max% | Партия завершение-сначала | Партия запуск-сначала |
|---|---|---|---|---|
| 20 | 90 | 100 | по 2 за раз (20 − 18) | — |
| 20 | 100 | 110 | — | 2 дополнительных запущены, затем 2 завершены |
| 20 | 50 | 100 | по 10 за раз | — |
| 3 | 90 | 100 | 1 (минимальная партия — 1) | — ёмкость падает до 2 |

> **Ключевая мысль:** `MinHealthyPercentage=100, MaxHealthyPercentage=200` — это EC2-аналог
> Kubernetes `maxUnavailable: 0, maxSurge: 100%` — нулевой провал ёмкости, двойная стоимость во время rollout'а.
> `90/100` дешевле, но в группе из 3 инстансов убирает треть ёмкости за партию.

**Подводный камень:** `$Latest` разрешается в момент начала refresh. Вторая версия шаблона, опубликованная в середине
refresh, не подхватывается, а откат возвращает к конфигурации, зафиксированной на старте — не к тому, что
Terraform применил последним. Закрепляйте явные номера версий в `desired-configuration`.

---

## Spot и mixed instances

### Сигналы прерывания

| Сигнал | Время упреждения | Доставка |
|---|---|---|
| **Рекомендация ребаланса** | Переменное, обычно раньше 2 мин | IMDS `events/recommendations/rebalance`, EventBridge `EC2 Instance Rebalance Recommendation` |
| **Уведомление о прерывании** | 2 минуты | IMDS `spot/instance-action`, EventBridge `EC2 Spot Instance Interruption Warning` |

```bash
# IMDSv2 — требуется токен
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
# {"action": "terminate", "time": "2026-11-30T02:14:00Z"}   или HTTP 404, если ничего не ожидается
```

- **Capacity Rebalancing** (`CapacityRebalance: true`) — ASG запускает замену по
  рекомендации ребаланса и завершает инстанс под риском, как только новый становится здоровым.
- **Корректное выключение** — по уведомлению: дерегистрация из target group, checkpoint работы, сигнал
  ASG или Kubernetes (AWS Node Termination Handler или очередь прерываний Karpenter) выполнить cordon и drain.

### Стратегии выделения

| Стратегия | Оптимизирует | Использование |
|---|---|---|
| `lowest-price` | Только цену, по N самым дешёвым пулам | Избегать — самая высокая частота прерываний |
| `capacity-optimized` | Самые глубокие пулы ёмкости | Чувствительные к прерыванию |
| `capacity-optimized-prioritized` | Ёмкость, соблюдая порядок override | Предпочесть конкретные типы |
| `price-capacity-optimized` (2022) | Сначала ёмкость, затем цена | **Рекомендуемый по умолчанию** |

```bash
aws autoscaling create-auto-scaling-group \
  --auto-scaling-group-name batch-asg \
  --min-size 2 --max-size 60 --desired-capacity 10 \
  --vpc-zone-identifier "subnet-aaa,subnet-bbb,subnet-ccc" \
  --capacity-rebalance \
  --mixed-instances-policy '{
    "LaunchTemplate": {
      "LaunchTemplateSpecification": {"LaunchTemplateName": "batch-lt", "Version": "7"},
      "Overrides": [
        {"InstanceType": "m6i.large"}, {"InstanceType": "m6a.large"},
        {"InstanceType": "m5.large"},  {"InstanceType": "m7i.large"},
        {"InstanceType": "m7a.large"}, {"InstanceType": "m5a.large"}
      ]
    },
    "InstancesDistribution": {
      "OnDemandBaseCapacity": 2,
      "OnDemandPercentageAboveBaseCapacity": 25,
      "SpotAllocationStrategy": "price-capacity-optimized"
    }
  }'
```

### Математика разделения для конфигурации выше

| Желаемое | On-Demand база | Сверх базы | On-Demand сверх базы (25%) | Spot |
|---|---|---|---|---|
| 2 | 2 | 0 | 0 | 0 |
| 10 | 2 | 8 | 2 | 6 |
| 42 | 2 | 40 | 10 | 30 |

- **Разнообразие пулов** — 6 типов × 3 AZ = 18 пулов Spot. Прерывания коррелированы внутри пула,
  в основном независимы между пулами.
- **Выбор по атрибутам** — `InstanceRequirements` (`VCpuCount`, `MemoryMiB`,
  `InstanceGenerations`) вместо списка типов; новые поколения включаются автоматически.
- **Веса** — `WeightedCapacity` на override делает желаемую ёмкость в единицах vCPU или условных единицах, а не
  в количестве инстансов.

**Подводный камень:** указание только одного семейства инстансов в одном размере даёт 3 пула; региональное событие ёмкости
для этого семейства прерывает большую часть Spot-флота одновременно. Диверсифицируйте по семействам и
поколениям, а не только по размерам одного и того же семейства.

---

## Разобранный пример: размер реакции на всплеск

**Настройка:** web-уровень, `c6i.xlarge`, каждый инстанс обрабатывает 400 req/s при 60% CPU. Базовая линия 2000
req/s. Известный маркетинговый пуш в 20:00 Asia/Manila (12:00 UTC) растёт до 8000 req/s за 2
минуты. Загрузка + инициализация приложения — 4 минуты. Target tracking по CPU на 50%.

**Шаг 1 — базовая ёмкость**

- На инстанс при 50% CPU ≈ 400 × 50/60 ≈ 333 req/s.
- Базовая потребность: 2000 / 333 = 6 инстансов (работает 6).

**Шаг 2 — потребность при всплеске**

- 8000 / 333 = 24 инстанса. Нехватка 18.

**Шаг 3 — таймлайн только реактивного масштабирования**

| Время от всплеска | Событие |
|---|---|
| 0 | Нагрузка скачет; 6 инстансов на ~100% CPU, задержка и ошибки растут |
| ~3 мин | Верхний алерт достигает 3/3 точек данных; desired ≈ ceil(6 × 100/50) = 12 |
| ~7 мин | Первые 6 новых инстансов `InService` и прогреты |
| ~7–10 мин | Метрика всё ещё выше target → второй шаг до ~24 |
| ~14 мин | Ёмкость соответствует спросу |

- Около **14 минут деградированного сервиса** — только реактивное масштабирование проваливает это событие.

**Шаг 4 — исправление**

```bash
aws autoscaling put-scheduled-update-group-action \
  --auto-scaling-group-name web-asg \
  --scheduled-action-name push-2026-12-01 \
  --start-time 2026-12-01T11:40:00Z \
  --min-size 26
```

- 11:40 UTC = 19:40 Asia/Manila — на 20 минут раньше, покрывая 4-минутную загрузку плюс запас прогрева.
- 26 = 24 нужных + ~10% запаса.
- Второе плановое действие в 22:00 Asia/Manila (14:00 UTC) опускает `MinSize` обратно; target tracking
  масштабируется вниз постепенно в своих 15-минутных окнах нижнего алерта.

> **Ключевая мысль:** реактивное масштабирование для события с известным временем начала — ошибка проектирования — время
> начала известно, используйте расписание. Держите target tracking для неизвестного хвоста.

---

## Режимы сбоя и отладка

### Первая команда для любой проблемы ASG

```bash
aws autoscaling describe-scaling-activities \
  --auto-scaling-group-name web-asg --max-items 20 \
  --query 'Activities[].[StartTime,StatusCode,Description,StatusMessage]' --output table
```

| `StatusMessage` / симптом | Причина | Исправление |
|---|---|---|
| `InsufficientInstanceCapacity` | В AZ закончился этот тип | Больше типов инстансов, больше AZ |
| `VcpuLimitExceeded` | Квота vCPU On-Demand | Увеличение Service Quotas (`L-1216C47A` standard On-Demand) |
| `InvalidParameterValue ... subnet` / нет свободных IP | Подсеть исчерпана | Подсети побольше, больше подсетей |
| `Client.InternalError: Client error on launch` | Часто политика ключа KMS блокирует шифрованный EBS | Разрешить service-linked role `autoscaling` на CMK |
| Запускается, затем зацикленно завершается | Health check ELB проваливается до готовности приложения | Поднять `HealthCheckGracePeriod`; исправить health path |
| Desired растёт, `InService` — нет | Launch hook завис в `Pending:Wait` | Проверить автоматизацию hook; сократить heartbeat |
| Никогда не уменьшается | Защита от scale-in включена, `DisableScaleIn`, или отсутствует step-политика scale-in | Проверить политики и флаги защиты |
| Масштабируется вниз сразу после scale-out | Прогрев слишком короткий | Задать `DefaultInstanceWarmup` на измеренную готовность |
| Политика не срабатывает | Управляемый алерт удалён или `INSUFFICIENT_DATA` | `describe-alarms --alarm-name-prefix TargetTracking-` |
| Флот заменён во время аутажа зависимости | Глубокий health check на ELB | Поверхностные health check'и; приостановить `ReplaceUnhealthy` во время инцидента |

### Рычаги для инцидента

```bash
# Заморозить под-циклы согласователя, которые ухудшают ситуацию
aws autoscaling suspend-processes --auto-scaling-group-name web-asg \
  --scaling-processes ReplaceUnhealthy AZRebalance

# Возобновить после — ничто не возобновляется автоматически
aws autoscaling resume-processes --auto-scaling-group-name web-asg
```

| Процесс | Приостановить когда |
|---|---|
| `ReplaceUnhealthy` | Health check'и падают по причине общей зависимости |
| `AZRebalance` | Stateful-инстансы не должны перемещаться во время восстановления AZ |
| `AlarmNotification` | Политики мечутся; вы масштабируете вручную |
| `Launch` / `Terminate` | Полная заморозка для форензики |
| `ScheduledActions` | Расписание конфликтует с ёмкостью инцидента |
| `InstanceRefresh` | Refresh начат с плохого шаблона |

**Подводный камень:** приостановленные процессы переживают применения Terraform и невидимы в большинстве дашбордов. Группа,
оставленная с приостановленным `AlarmNotification` после инцидента, молча прекращает масштабироваться неделями позже.
Добавьте правило Config или периодическую проверку `SuspendedProcesses`.

---

## Операционный справочник

### Значения по умолчанию и лимиты, которые стоит запомнить

| Пункт | Значение |
|---|---|
| `DefaultCooldown` | 300 с |
| `HealthCheckGracePeriod` | 300 с (консоль) / 0 (API, если опущено) |
| Heartbeat lifecycle | по умолчанию 3600 с, максимум 7200 с |
| Максимальное общее ожидание lifecycle | 48 ч или 100 × heartbeat |
| Верхний алерт target tracking | ~3 × точки данных по 1 мин |
| Нижний алерт target tracking | ~15 × точек данных по 1 мин |
| История / горизонт predictive | 14 дней / 48 часов |
| `MinHealthyPercentage` instance refresh по умолчанию | 90 |
| Минимум `MaxInstanceLifetime` | 86 400 с (1 день) |
| Временный перехлест AZRebalance | 10% от max или 1 инстанс |
| Уведомление о прерывании Spot | 2 минуты |
| Гранулярность групповых метрик | 1 минута, бесплатно |

### Групповые метрики для включения и алертов

| Метрика | Идея алерта |
|---|---|
| `GroupDesiredCapacity` vs `GroupInServiceInstances` | Разрыв > 0 в течение 15 мин → запуски падают |
| `GroupPendingInstances` | Устойчивое > 0 → застрявшие hook'и или медленная загрузка |
| `GroupMaxSize` vs `GroupDesiredCapacity` | Desired = Max в течение 10 мин → упирается в потолок |
| `WarmPoolWarmedCapacity` | Ниже `MinSize` пула → пул не пополняется |

```bash
aws autoscaling enable-metrics-collection --auto-scaling-group-name web-asg --granularity 1Minute
```

### Связанные сервисы, использующие тот же движок

| Сервис | API масштабирования | Примечания |
|---|---|---|
| ECS service desired count | Application Auto Scaling | Target tracking по CPU, памяти, запросам ALB |
| DynamoDB provisioned capacity | Application Auto Scaling | См. `dynamodb-design-patterns.deep-dive.md` |
| Lambda provisioned concurrency | Application Auto Scaling | См. `lambda-cold-starts-and-concurrency.deep-dive.md` |
| Реплики Aurora | Application Auto Scaling | См. `rds-aurora-internals.deep-dive.md` |
| Узлы EKS | Cluster Autoscaler (управляет ASG) или Karpenter (обходит ASG) | См. `ecs-vs-eks-vs-fargate.deep-dive.md` |

---

## Вопросы для собеседования и ревью

1. **Почему target tracking масштабируется наружу за ~3 минуты, но занимает ~15 минут, чтобы масштабироваться внутрь?** —
   Асимметричные управляемые алерты; scale-in консервативен, чтобы избежать flapping и повторной стоимости загрузки.
2. **В чём разница между cooldown и прогревом инстанса?** — Cooldown блокирует дальнейшую
   активность simple-scaling; прогрев исключает загружающиеся инстансы из метрики и учитывает их как
   ёмкость в полёте для target tracking и step-политик.
3. **Web-флот масштабируется наружу, а затем немедленно масштабирует новые инстансы обратно. Причина?** —
   Прогрев короче готовности приложения; холодные инстансы тянут среднее вниз.
4. **Почему CPU — плохая метрика target-tracking для воркера очереди?** — Воркеры могут быть I/O-зависимыми при низком
   CPU с растущим бэклогом; используйте бэклог на инстанс, который масштабируется обратно пропорционально количеству.
5. **ASG заменил каждый инстанс во время аутажа базы данных. Почему, и как это предотвратить?** —
   Тип health check ELB плюс health-эндпоинт, проверяющий БД; держите health check'и поверхностными,
   приостанавливайте `ReplaceUnhealthy` как рычаг для инцидента.
6. **Как гарантировать нулевую потерю ёмкости во время rollout'а AMI?** — Instance refresh с
   `MinHealthyPercentage: 100` и `MaxHealthyPercentage` выше 100 (запуск-перед-завершением).
7. **Что означает `ABANDON` на завершающемся lifecycle hook?** — Завершить сейчас и пропустить
   оставшиеся hook'и; это не может отменить завершение.
8. **Почему использовать `price-capacity-optimized` вместо `lowest-price` для Spot?** — Это избегает мелких пулов,
   которые прерываются чаще; `lowest-price` концентрирует ёмкость в самых дешёвых, часто самых дефицитных пулах.
9. **Когда warm pool может навредить?** — После изменения launch template warm-инстансы всё ещё работают на
   старом AMI, пока не будут рециклированы; также несовместим со Spot (mixed instances: только On-Demand, без весов).
10. **Событие начинается в известное время. Какая политика?** — Scheduled action, поднимающее `MinSize` заранее
    на время загрузки + прогрева; target tracking обрабатывает остаток.
11. **Terraform постоянно сбрасывает желаемую ёмкость. Исправление?** — `ignore_changes = [desired_capacity]`;
    политики владеют этим полем.
12. **Две политики не согласны. Кто побеждает?** — Та, что даёт наибольшую ёмкость, и для scale-out
    и для scale-in.
