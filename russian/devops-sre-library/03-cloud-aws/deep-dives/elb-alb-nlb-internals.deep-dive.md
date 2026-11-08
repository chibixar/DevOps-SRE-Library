# Deep Dive: Внутреннее устройство ELB — ALB, NLB, GWLB

> **Область охвата:** внутренняя механика семейства балансировщиков нагрузки AWS и
> операционные режимы отказов. Теория алгоритмов — round robin vs least connections vs P2C,
> consistent hashing, активные vs пассивные health-проверки, DSR — находится в
> `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md` и **не** повторяется здесь.
> Этот файл — о том, что конкретно делает ELB, каковы его значения по умолчанию, и о таймаутах,
> вызывающих production-инциденты.

---

## Оглавление

- [Семейство в сравнении](#семейство-в-сравнении)
- [Как ELB масштабируется внутри](#как-elb-масштабируется-внутри)
- [Cross-Zone Load Balancing](#cross-zone-load-balancing)
- [Target Group'ы и типы целей](#target-groupы-и-типы-целей)
- [Health-проверки: Unhealthy vs Deregistered](#health-проверки-unhealthy-vs-deregistered)
- [Deregistration Delay и Connection Draining](#deregistration-delay-и-connection-draining)
- [Sticky-сессии](#sticky-сессии)
- [Idle Timeout и проблема 502](#idle-timeout-и-проблема-502)
- [Правила маршрутизации ALB](#правила-маршрутизации-alb)
- [TLS, SNI и управление сертификатами](#tls-sni-и-управление-сертификатами)
- [Gateway Load Balancer](#gateway-load-balancer)
- [Разобранный пример: перемежающиеся 502](#разобранный-пример-перемежающиеся-502)
- [Справочник по эксплуатации](#справочник-по-эксплуатации)

---

## Семейство в сравнении

| | **ALB** | **NLB** | **GWLB** | **CLB** (устаревший) |
|---|---|---|---|---|
| Уровень OSI | **7** | **4** | **3** (gateway) | 4 / 7 |
| Протоколы | HTTP, HTTPS, HTTP/2, gRPC, WebSocket | TCP, UDP, TLS, TCP_UDP | **GENEVE (порт 6081)** | TCP, SSL, HTTP, HTTPS |
| Маршрутизация | Host, path, header, query, method, source IP | **Только хэш 5-tuple потока** | Хэш 5-tuple потока к appliance'ам | Базовая |
| Типы целей | `instance`, `ip`, `lambda` | `instance`, `ip`, **`alb`** | `instance`, `ip` | instance |
| Статический IP | **Нет** — только DNS-имя | **Да** — один ENI на AZ, опционально EIP | Через endpoint'ы | Нет |
| Сохранение IP клиента | Нет — используйте `X-Forwarded-For` | **Да** (по умолчанию для instance/IP-целей) | Да (весь пакет инкапсулирован) | Нет |
| Терминация TLS | Да | Да (TLS-листенер) или passthrough | Нет | Да |
| mTLS | **Да** (нативно, с 2023) | Только passthrough | н/д | Нет |
| Интеграция с WAF | **Да** | Нет | Нет | Нет |
| Cognito/OIDC-аутентификация | **Да** | Нет | Нет | Нет |
| Добавляемая задержка | ~мс (L7-парсинг + буферизация) | **~100 мкс** | ~мкс | мс |
| Пропускная способность | Миллионы запросов/с, автомасштабирование | **Миллионы потоков/с**, нативно переносит всплески | Line rate | Ниже |
| Cross-zone LB | **Всегда включено, бесплатно** | **Выключено по умолчанию**, тарифицируется при включении | Выключено по умолчанию | Выключено по умолчанию (бесплатно при включении) |
| Мультиплексирование соединений к целям | **Да** — пул с keep-alive | Нет — поток 1:1 | н/д | Нет |
| Единица тарификации | LCU | NLCU | GLCU | почасовая + за ГБ |
| Idle timeout | **60 с по умолчанию**, 1–4000 с | **350 с по умолчанию** (TCP-листенеры: 60–6000 с; TLS — фиксировано) | н/д | 60 с |
| Slow start | Да (30–900 с) | Нет | Нет | Нет |
| Когда использовать | HTTP-микросервисы, маршрутизация по path, WAF, auth | Статический IP, экстремальная пропускная способность, не-HTTP, PrivateLink | Прозрачная вставка firewall/IDS | Никогда для новых проектов |

> **Ключевая мысль:** выбор ALB/NLB обычно формулируют как «L7-функции против L4-скорости», но
> операционно решающие различия — это **сохранение IP клиента**, **статический IP** и
> **мультиплексирование соединений**.
>
> ALB открывает собственные пулированные соединения к целям (поэтому 10 000 клиентских соединений
> могут превратиться в 200 backend-соединений); NLB отображает потоки 1:1 (поэтому 10 000
> клиентских соединений — это 10 000 backend-соединений). Именно это единственное различие
> определяет размер пула backend-соединений, исчерпание эфемерных портов и поведение keep-alive,
> которое вызывает 502 в разобранном примере этого файла.

### Дерево решений

```
Нужно инспектировать/маршрутизировать по HTTP-содержимому, host, path, заголовкам?
  ДА -> ALB
  НЕТ -> Нужен статический IP, или не-HTTP (TCP/UDP), или задержка меньше мс,
         или экспозиция PrivateLink-сервиса?
           ДА -> NLB
           НЕТ -> Нужна прозрачная вставка стороннего appliance (firewall/IDS)?
                    ДА -> GWLB
                    НЕТ -> ALB (по умолчанию)
```

**Подводный камень:** утверждение «NLB быстрее, значит используй NLB» неверно чаще, чем верно.
Преимущество NLB в ~100 мкс неактуально для приложения с p50 80 мс, а взамен теряются нормализация
`X-Forwarded-For`, WAF, маршрутизация по path, трансляция HTTP/2-в-HTTP/1.1 и балансировка по
запросам (NLB балансирует *потоки*; одно долгоживущее HTTP/2-соединение закрепляет все свои запросы
за одной целью).

Выбирайте NLB под конкретное *требование* — статический IP, UDP, PrivateLink, TLS passthrough — а
не ради задержки.

---

## Как ELB масштабируется внутри

ELB — это не одно устройство. Это **флот узлов балансировщика, один или несколько на каждую
включённую AZ**, перед которыми стоит DNS-имя, разрешающееся в их адреса.

```
                   my-alb-123456.eu-west-1.elb.amazonaws.com
                                  |
                       DNS A-запись, TTL 60 с
                                  |
           +----------------------+----------------------+
           |                      |                      |
      LB-узел(ы)             LB-узел(ы)             LB-узел(ы)
       в AZ-a                 в AZ-b                 в AZ-c
      (1..N на базе
       EC2, авто-
       масштабируемые AWS)
           |                      |                      |
           +----------------------+----------------------+
                                  |
                        участники target group
```

### Что на самом деле означает масштабирование

| Механизм | Детали |
|---|---|
| **Вертикальное** | AWS заменяет узлы на более крупные — незаметно, без смены IP |
| **Горизонтальное** | AWS добавляет узлы и **добавляет их IP в DNS-запись** |
| **Триггер масштабирования** | Устойчивый рост трафика, оцениваемый на протяжении минут |
| **Время масштабирования** | Исторически 4–7 минут за шаг; сейчас быстрее, но **не мгновенно** |

### Почему раньше имел значение pre-warming — и что пришло на смену

Примерно до 2018 года внезапный всплеск трафика (запуск продукта, нагрузочный тест, ТВ-реклама)
приходил быстрее, чем ELB успевал добавлять узлы, что порождало 503 и таймауты соединений. Решением
был тикет в поддержку с просьбой «прогреть» (pre-warm) балансировщик до ожидаемой ёмкости.

| | Тогда (эпоха CLB) | Сейчас (ALB/NLB) |
|---|---|---|
| Обработка всплесков | Медленное масштабирование, 503 | ALB масштабируется намного быстрее; **NLB нативно переносит всплески без прогрева** |
| Pre-warming | Требовался тикет в поддержку | **Больше не предлагается** для ALB/NLB |
| Всё ещё проблема? | — | Для экстремальных, мгновенных всплесков на ALB — наращивайте нагрузочные тесты плавно, а не ступенчато |

> **Ключевая мысль:** pre-warming устарел, но **причина**, по которой он существовал, — нет. ALB
> по-прежнему масштабируется реактивно на протяжении минут. Нагрузочный тест, прыгающий с 0 до
> 50 000 запросов/с за одну секунду, измеряет поведение масштабирования ALB, а не вашего
> приложения. Наращивайте нагрузку плавно в течение 5–10 минут, или используйте NLB, если
> мгновенное поглощение всплеска — действительно требование.

### Проблема кэширования DNS на стороне клиента

> **Масштабирование ELB выражается через DNS.** Клиент, который разрешил имя ELB один раз и
> закэшировал результат навсегда, продолжит использовать **старый, меньший набор узлов** после
> того, как AWS масштабируется наружу — и будет отправлять трафик на **IP удалённого узла** после
> того, как AWS масштабируется внутрь.

| Поведение клиента | Последствие |
|---|---|
| Соблюдает TTL 60 с | Корректно — подхватывает новые узлы в течение минуты |
| **JVM с `networkaddress.cache.ttl=-1`** (исторически значение по умолчанию при наличии security manager) | Кэширует **навсегда**; трафик концентрируется на устаревших узлах и в итоге попадает на удалённые IP |
| Пул соединений без максимального возраста соединения | Удерживает соединения к старым узлам бесконечно |
| Резолвер возвращает только одну A-запись, а клиент использует только первую | Использует один узел; нет распределения |

```java
// Исправление, устанавливается до любого сетевого вызова
java.security.Security.setProperty("networkaddress.cache.ttl", "30");
java.security.Security.setProperty("networkaddress.cache.negative.ttl", "0");
```

```
# Проверить, сколько узлов сейчас у ALB
dig +short my-alb-123456.eu-west-1.elb.amazonaws.com
10.0.1.42
10.0.2.57
10.0.3.19     <- три узла, по одному на AZ, сегодня

# Завтра под нагрузкой:
dig +short my-alb-123456.eu-west-1.elb.amazonaws.com
10.0.1.42
10.0.1.98     <- AZ-a масштабировалась до 2 узлов
10.0.2.57
10.0.2.103
10.0.3.19
10.0.3.77
```

**Подводный камень:** никогда не захардкоживайте IP-адреса ELB и никогда не вставляйте их в
правило firewall'а. Они меняются без предупреждения. Для требования allow-list используйте
**NLB с Elastic IP** (единственный ELB с действительно статическими адресами) или добавьте в
allow-list опубликованный AWS prefix list для региона. Команды обнаруживают это, когда ELB
масштабируется внутрь в 3 часа ночи, а firewall партнёра указывает на IP, которого уже не
существует.

### Тарификация LCU — что реально формирует счёт

ALB тарифицируется по **максимуму из четырёх измерений**, в час:

| Измерение | 1 LCU = |
|---|---|
| Новые соединения | 25/секунду |
| Активные соединения | **3 000/минуту** |
| Обработанные байты | 1 ГБ/час (цели EC2) |
| Оценки правил | 1 000/секунду |

NLB (NLCU):

| Измерение | 1 NLCU = |
|---|---|
| Новые соединения (TCP) | 800/секунду |
| Активные соединения (TCP) | 100 000/минуту |
| Обработанные байты | 1 ГБ/час |

**Подводный камень:** измерение **оценок правил** часто застаёт врасплох. ALB с 80 правилами
листенера оценивает до 80 правил на запрос (правила оцениваются в порядке приоритета до первого
совпадения). При 2 000 запросов/с и в среднем 40 оценённых правилах это 80 000 оценок правил в
секунду = **80 LCU** только из этого измерения, зачастую доминируя в счёте. Упорядочивайте правила
по объёму трафика — ставьте путь с наибольшим трафиком первым — и консолидируйте, где возможно.

---

## Cross-Zone Load Balancing

| | **ALB** | **NLB** | **GWLB** |
|---|---|---|---|
| По умолчанию | **Включено, нельзя отключить на уровне LB** | **Выключено** | Выключено |
| Настраиваемость | На уровне target group (с 2022) | На уровне LB и на уровне target group | На уровне target group |
| Плата за передачу данных между AZ | **Отсутствует** — AWS берёт её на себя для ALB | **Тарифицируется** ($0.01/ГБ в каждом направлении) при включении | Тарифицируется |

### Проблема распределения, которую это решает

```
БЕЗ cross-zone (по умолчанию для NLB):

  узел AZ-a  --> только цели AZ-a:  [t1]            каждая получает 50% трафика AZ-a... нет, 100%/1
  узел AZ-b  --> только цели AZ-b:  [t2, t3, t4]    каждая получает 1/3 трафика AZ-b

  DNS round-robin отправляет ~50% клиентского трафика на каждый узел AZ.

  t1 получает 50%           <-- в 4 раза больше нагрузки, чем у соседей
  t2, t3, t4 получают по ~16.7%
```

```
С cross-zone:

  Каждый узел --> все цели: [t1, t2, t3, t4]
  Каждая цель получает 25%
```

> **Ключевая мысль:** без cross-zone load balancing **трафик делится поровну между AZ, а не между
> целями**. Поэтому неравномерное количество целей на AZ приводит к пропорционально неравномерной
> нагрузке на цели. Это самая распространённая причина ситуации «один инстанс на 90% CPU, а
> остальные на 20%» на NLB, и она невидима, если не смотреть на количество целей в разрезе AZ.

### Компромисс NLB

| Включайте cross-zone на NLB, когда | Оставляйте выключенным, когда |
|---|---|
| Количество целей на AZ неравномерно или автомасштабируется независимо | У каждой AZ одинаковое, стабильное количество целей |
| Количество целей на AZ мало (1–3) — один отказ сильно искажает распределение | Стоимость передачи данных между AZ существенна (high-throughput нагрузки) |
| Нужна устойчивость к отказу всех целей целой AZ | Нужна строгая изоляция AZ ради ограничения blast radius |

```bash
# NLB: cross-zone на уровне балансировщика
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $NLB \
  --attributes Key=load_balancing.cross_zone.enabled,Value=true

# Или на уровне target group (позволяет смешанное поведение)
aws elbv2 modify-target-group-attributes --target-group-arn $TG \
  --attributes Key=load_balancing.cross_zone.enabled,Value=true
```

**Подводный камень:** включение cross-zone на high-throughput NLB может добавить неожиданную
строку в счёт: при 100 ТБ/месяц примерно ⅔ трафика пересекает границу AZ, и при $0.01/ГБ **в
каждом направлении** это примерно **$1 340/месяц** на передачу данных, которой раньше не было.
У ALB этой проблемы нет, потому что AWS не берёт плату за cross-zone трафик ALB — настоящее и
часто упускаемое ценовое различие между этими двумя типами.

---

## Target Group'ы и типы целей

| Тип цели | Регистрирует | IP клиента, видимый целью | Заметки |
|---|---|---|---|
| `instance` | ID инстанса EC2 | ALB: IP узла LB; **NLB: реальный IP клиента** | Цель должна находиться в VPC балансировщика |
| `ip` | Любой IP в VPC, пиринговом VPC или **on-prem через DX/VPN** | ALB: IP узла LB; **NLB: IP узла LB, если не включён `preserve_client_ip`** | Единственный способ нацелиться на on-prem или контейнеры с awsvpc-сетью |
| `lambda` | ARN функции Lambda | н/д | **Только ALB**; LB синтезирует событие |
| `alb` | ARN ALB | н/д | **Только NLB** — так вы получаете статический IP перед ALB |

### Версии протокола (ALB)

```bash
aws elbv2 create-target-group --name api-tg --protocol HTTP --port 8080 \
  --vpc-id vpc-0abc --target-type ip --protocol-version HTTP2
```

| `--protocol-version` | Применение |
|---|---|
| `HTTP1` | По умолчанию |
| `HTTP2` | Backend говорит на HTTP/2 (ALB всё равно принимает HTTP/1.1 от клиентов) |
| `GRPC` | gRPC backend'ы; health-проверки используют gRPC health protocol, коды успеха — gRPC status-коды |

**Подводный камень:** ALB с версией протокола `GRPC` требует, чтобы коды успеха health-проверки
были выражены как **gRPC status-коды** (`0` = OK), а не HTTP-коды. Оставление
`--matcher HttpCode=200` на gRPC target group делает каждую цель перманентно нездоровой, и
поверхность ошибки — «Health checks failed with these codes: [12]» — означает `UNIMPLEMENTED`,
т.е. backend вообще не реализует gRPC health service.

---

## Health-проверки: Unhealthy vs Deregistered

### Параметры и значения по умолчанию

| Параметр | По умолчанию для ALB | По умолчанию для NLB | Диапазон |
|---|---|---|---|
| `HealthCheckProtocol` | HTTP | TCP | HTTP/HTTPS/TCP/gRPC |
| `HealthCheckPath` | `/` | н/д | — |
| `HealthCheckIntervalSeconds` | **30** | **30** | 5–300 |
| `HealthCheckTimeoutSeconds` | **5** | 6 (HTTP) / 10 (TCP) | 2–120 |
| `HealthyThresholdCount` | **5** | 3 | 2–10 |
| `UnhealthyThresholdCount` | **2** | 3 | 2–10 |
| `Matcher` | `200` | — | `200-299`, `200,202`, gRPC `0` |

**Время обнаружения = `Interval × UnhealthyThreshold`.** По умолчанию для ALB: 30 × 2 =
**60 секунд**, прежде чем мёртвая цель перестаёт получать трафик.

```bash
aws elbv2 modify-target-group --target-group-arn $TG \
  --health-check-interval-seconds 10 \
  --health-check-timeout-seconds 5 \
  --healthy-threshold-count 2 \
  --unhealthy-threshold-count 2 \
  --matcher HttpCode=200
# обнаружение: 10 x 2 = 20 с
```

### Различие, которое имеет значение

| | **Unhealthy** | **Deregistered / draining** |
|---|---|---|
| Триггер | Сбои health-проверки | `deregister-targets`, завершение ASG, остановка ECS-задачи |
| Новые запросы | **Останавливаются** | **Останавливаются** |
| Запросы в полёте | **Draining не гарантирован** — документация не обещает, что они завершатся | **Разрешено завершиться** в течение `deregistration_delay` |
| Возврат цели в обслуживание | Автоматически, после `HealthyThreshold` успехов | Только путём повторной регистрации |
| `TargetHealth.State` | `unhealthy` | `draining` |
| Влияние на клиента | **Возможны ошибки** (502/504, если приложение зависло или вышло) | **Отсутствует**, если задержка превышает длительность запроса |

> **Ключевая мысль:** эти два пути имеют совершенно разное влияние на клиента, и разница целиком
> сводится к **запросам в полёте**. Корректный деплой должен проходить через *дерегистрацию*,
> никогда — через допущение сбоя health-проверок.
>
> Приложение, реализующее graceful shutdown через немедленный возврат 503 с `/health` с
> последующим выходом, выбрало жёсткий путь: ALB требуется до 60 секунд, чтобы это заметить, и
> всё это время он продолжает маршрутизировать новые запросы процессу, который их отвергает, а
> выход процесса обрывает всё, что было в полёте.

### Корректная последовательность graceful shutdown

```
1. Оркестратор отправляет SIGTERM / начинается дерегистрация в ALB
2. Приложение начинает возвращать сбой на /health (чтобы новое не маршрутизировалось, если dereg медленный)
3. Приложение ПРОДОЛЖАЕТ обслуживать запросы в полёте и только что пришедшие
4. ALB прекращает отправку новых запросов (дерегистрация вступает в силу)
5. Приложение дренируется: ждёт завершения запросов в полёте
6. Приложение завершается
   -- всё в пределах deregistration_delay --
```

```yaml
# Определение задачи ECS — три числа, которые должны совпадать
stopTimeout: 120                       # отсрочка SIGTERM -> SIGKILL
healthCheckGracePeriodSeconds: 60      # игнорировать health-проверки ELB после старта задачи
# и на target group:
# deregistration_delay.timeout_seconds = 120
```

### Коды причин `TargetHealth`

| Причина | Значение |
|---|---|
| `Target.ResponseCodeMismatch` | Ответил, но не с кодом matcher'а |
| `Target.Timeout` | Нет ответа в пределах `HealthCheckTimeoutSeconds` |
| `Target.FailedHealthChecks` | Общий сбой |
| `Target.NotRegistered` | Не в target group |
| `Target.NotInUse` | Зарегистрирована, но в AZ, которую LB не включает |
| `Target.InvalidState` | Инстанс остановлен/завершён |
| `Elb.InternalError` | Проблема на стороне ELB |
| `Target.DeregistrationInProgress` | Дренирование |

**Подводный камень:** `Target.NotInUse` — тихая причина. Инстанс, зарегистрированный в
`eu-west-1c`, когда у балансировщика есть подсети только в `1a` и `1b`, отображается как цель,
появляется в консоли и **никогда не получает трафик**. ASG считает его здоровым, target group его
перечисляет, и ничего не срабатывает. Проверяйте через `describe-target-health` и сравнивайте
набор AZ с включёнными подсетями LB.

---

## Deregistration Delay и Connection Draining

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=deregistration_delay.timeout_seconds,Value=120 \
  Key=deregistration_delay.connection_termination.enabled,Value=false
```

| Атрибут | По умолчанию | Диапазон |
|---|---|---|
| `deregistration_delay.timeout_seconds` | **300 с** | 0–3600 |
| `deregistration_delay.connection_termination.enabled` (NLB) | `false` | — |
| `target_group_health.dns_failover.minimum_healthy_targets.count` | `off` | — |
| `slow_start.duration_seconds` (ALB) | `0` (выкл) | 30–900 |

### Выбор значения

| Нагрузка | Задержка |
|---|---|
| Короткие HTTP API (p99 < 1 с) | **30 с** |
| Типичное веб-приложение | 60–120 с |
| Long-polling / SSE | ≥ максимальной длительности опроса |
| WebSocket | Может быть часами — обычно лучше обрабатывать переподключение на клиенте |
| Загрузка файлов / генерация отчёта | ≥ длительности запроса p99.9 |

**Slow start** линейно наращивает трафик на новую здоровую цель на протяжении настроенного окна
вместо немедленной отправки полной доли — исправление для JIT-прогрева, холодных кэшей и ленивых
пулов соединений.

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $TG \
  --attributes Key=slow_start.duration_seconds,Value=120
```

**Подводный камень:** **значение deregistration delay по умолчанию — 300 секунд**, и почти никто
его не меняет. Поэтому каждый rolling-деплой ждёт 5 минут на каждую партию для целей, дренирование
которых завершилось за 2 секунды. Rolling-деплой из 10 партий тратит **50 минут** на ожидание
таймера. Установите значение, выведенное из вашей реальной длительности запроса p99.9 — этот один
атрибут обычно является самой крупной и простой победой в сокращении времени деплоя.

---

## Sticky-сессии

```bash
# ALB — кука, сгенерированная балансировщиком
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=lb_cookie \
  Key=stickiness.lb_cookie.duration_seconds,Value=3600

# ALB — кука, управляемая приложением
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=app_cookie \
  Key=stickiness.app_cookie.cookie_name,Value=JSESSIONID

# NLB
aws elbv2 modify-target-group-attributes --target-group-arn $TG --attributes \
  Key=stickiness.enabled,Value=true \
  Key=stickiness.type,Value=source_ip
```

| Тип | LB | Механизм | Длительность |
|---|---|---|---|
| `lb_cookie` | ALB | ALB устанавливает `AWSALB` / `AWSALBCORS` | 1 с – 7 дней |
| `app_cookie` | ALB | ALB привязывается к **вашей** куке, оборачивая её в `AWSALBAPP` | 1 с – 7 дней |
| `source_ip` | NLB | 5-tuple → постоянная цель | Время жизни потока |

### Почему stickiness обычно неверное решение

| Проблема | Последствие |
|---|---|
| Неравномерная нагрузка | Долгоживущие сессии концентрируются на той цели, что была выбрана первой |
| Деплои разрушительны | Каждая замена цели сбрасывает её сессии |
| Scale-out неэффективен | Новые цели получают только *новые* сессии, а не существующую нагрузку |
| Клиенты за NAT | Stickiness `source_ip` закрепляет весь корпоративный офис за одной целью |
| Маскирует технический долг statelessness | Настоящее исправление — вынести состояние сессии вовне |

> **Ключевая мысль:** sticky-сессии — это обходной путь для серверного состояния сессии.
> Правильное исправление — перенести состояние в ElastiCache/DynamoDB и сделать цели
> взаимозаменяемыми.
>
> Stickiness легитимна для действительно локального состояния — in-memory WebSocket-соединения,
> длительной загрузки — и нелегитимна как замена stateless-дизайна. Теория consistent hashing и
> session affinity — в `02-networking/deep-dives/load-balancing-algorithms.deep-dive.md`.

**Подводный камень:** stickiness `app_cookie` **не** маршрутизирует на основе значения вашей куки
так, как большинство людей предполагает. ALB добавляет **свою собственную** куку `AWSALBAPP` рядом
с вашей и использует именно её для affinity; ваша именованная кука лишь сообщает ALB, *когда*
устанавливать affinity. Если ваше приложение меняет `JSESSIONID` на каждый ответ, ALB постоянно
переустанавливает affinity, и stickiness незаметно перестаёт что-либо делать.

---

## Idle Timeout и проблема 502

### Idle timeout

```bash
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB \
  --attributes Key=idle_timeout.timeout_seconds,Value=60
```

| | ALB | NLB | CLB |
|---|---|---|---|
| По умолчанию | **60 с** | **350 с** | 60 с |
| Диапазон | 1–4000 с | 60–6000 с (настраивается с 2023) | 1–4000 с |
| Применяется к | **Обоим** — соединениям клиент↔ALB и ALB↔цель | Простою TCP-потока | Обоим |

### Механизм 502

ALB поддерживает **пул keep-alive-соединений к каждой цели**. Когда HTTP-сервер цели решает, что
соединение простаивало слишком долго, он его закрывает. Если ALB выбирает это же соединение для
запроса в этот самый момент, запрос отправляется в сокет, который цель уже закрывает.

```
  Пул keep-alive ALB к цели t1
  |
  t=0     соединение C установлено, запрос обслужен, C возвращено в пул, простаивает
  |
  t=5.000 срабатывает таймаут keep-alive цели (5 с)
  |       цель отправляет FIN на C
  |
  t=5.001 ALB выбирает C из пула для НОВОГО запроса   <-- ГОНКА
  |       ALB записывает байты запроса в C
  |
  t=5.002 приходит FIN / цель отвечает RST
  |
  t=5.003 у ALB есть запрос, который он не может завершить и не может безопасно повторить
  |       -> 502 Bad Gateway
  |       -> access log: target_status_code "-", elb_status_code 502
  |       -> метрика: TargetConnectionErrorCount +1
```

> **Ключевая мысль:** **таймаут keep-alive backend'а должен быть строго больше, чем idle timeout
> ALB.** Если ALB готов держать соединение 60 секунд, а backend закрывает его через 5 секунд, ALB
> будет раз за разом пытаться переиспользовать соединения, которые backend уже забросил.
> Направление этого неравенства — всё исправление целиком, и перепутать его — самая
> распространённая причина низкочастотных, необъяснимых 502 в AWS.

### Правило, с запасом

```
backend_keepalive_timeout  >  alb_idle_timeout + запас

Рекомендация:  backend >= alb_idle + 15 с     (покрывает рассинхронизацию часов и FIN в полёте)
Типично:       alb_idle = 60 с  ->  backend keep-alive = 75 с или больше
```

### Таймауты keep-alive по умолчанию в разных рантаймах

| Рантайм / сервер | Keep-alive по умолчанию | Безопасен для ALB по умолчанию (60 с)? |
|---|---|---|
| **Node.js `http.Server`** | **5 с** (Node ≥ 8), `headersTimeout` 60 с | **НЕТ** |
| **Go `net/http`** | Нет idle timeout по умолчанию (`IdleTimeout: 0` → откат к `ReadTimeout`) | Зависит — часто да, но установите явно |
| **nginx** `keepalive_timeout` | 75 с | **Да** |
| **Apache** `KeepAliveTimeout` | 5 с | **НЕТ** |
| **Tomcat** `connectionTimeout` | 60 с / `keepAliveTimeout` наследует его | **На грани** — равенство не означает «больше» |
| **Gunicorn** `--keep-alive` | **2 с** | **НЕТ** |
| **Puma** `persistent_timeout` | 20 с | **НЕТ** |
| **Spring Boot (встроенный Tomcat)** | 60 с | **На грани** |
| **Kestrel (.NET)** | 130 с | Да |
| **Envoy** | 1 час | Да |

**Node.js, Gunicorn, Puma и Apache небезопасны при настройках по умолчанию** за ALB с его
стандартным 60-секундным idle timeout. Это очень большая доля реальных развёртываний.

```javascript
// Node.js / Express
const server = app.listen(8080);
server.keepAliveTimeout = 75_000;   // ДОЛЖЕН превышать idle timeout ALB
server.headersTimeout   = 80_000;   // ДОЛЖЕН превышать keepAliveTimeout, иначе Node сбрасывает раньше
```

```python
# Gunicorn
# gunicorn --keep-alive 75 --timeout 120 app:app
keepalive = 75
timeout = 120
```

```go
srv := &http.Server{
    Addr:              ":8080",
    ReadHeaderTimeout: 10 * time.Second,
    ReadTimeout:       30 * time.Second,
    WriteTimeout:      60 * time.Second,
    IdleTimeout:       75 * time.Second,  // > idle timeout ALB
}
```

```nginx
# nginx — значение по умолчанию 75s уже корректно; не понижайте его ниже idle timeout ALB
keepalive_timeout 75s;
keepalive_requests 10000;
```

### Таксономия 5xx у ALB

| Код | `TargetResponseTime` | Значение |
|---|---|---|
| **502** | — | Цель закрыла соединение, отправила некорректный ответ, или соединение было сброшено. **Обычно это гонка keep-alive.** |
| **503** | — | **Нет здоровых целей** в target group |
| **504** | = idle timeout | Цель не ответила в пределах idle timeout |
| **500** | — | Внутренняя ошибка ALB (редко), или сбой конфигурации auth/Lambda |
| **460** | — | **Клиент** закрыл соединение до того, как ALB смог ответить |
| **463** | — | Некорректный `X-Forwarded-For` (больше 30 IP) |
| **464** | — | Несовместимые версии протокола между листенером и target group |

| Метрика | Значение |
|---|---|
| `HTTPCode_ELB_5XX_Count` | 5xx сгенерирован ALB |
| `HTTPCode_Target_5XX_Count` | 5xx вернула **цель** |
| `TargetConnectionErrorCount` | **ALB не смог установить/использовать соединение с целью** |
| `UnHealthyHostCount` | Цели, не проходящие health-проверки |
| `RejectedConnectionCount` | ALB достиг лимита соединений |

> **Ключевая мысль:** рост `HTTPCode_ELB_5XX_Count` при неизменном `HTTPCode_Target_5XX_Count`
> означает, что **приложение никогда не видело запрос**. Одно это сравнение мгновенно отделяет
> «моё приложение сломано» от «путь к моему приложению сломан», и это первое, что нужно проверять
> при любом отчёте о 5xx на ALB.

**Подводный камень:** idle timeout ALB применяется к обеим сторонам прокси, но производимый им
**504** приписывается цели, а **502** — соединению. Долго выполняющийся запрос (отчёт, большая
загрузка), превышающий idle timeout, порождает 504, даже если backend работает безупречно и в
итоге завершится — а затем порождает осиротевшую, завершённую операцию, о которой клиент так и не
узнал.

Для действительно длительных операций используйте асинхронный паттерн (202 + опрос), а не
повышайте `idle_timeout` до 900 секунд, что лишь сдвигает обрыв дальше.

---

## Правила маршрутизации ALB

Правила оцениваются в **порядке приоритета** (1 = первое). Побеждает первое совпадение; если
ничего не совпало, применяется действие по умолчанию.

```bash
aws elbv2 create-rule --listener-arn $LISTENER --priority 10 \
  --conditions '[
    {"Field":"host-header","HostHeaderConfig":{"Values":["api.example.com"]}},
    {"Field":"path-pattern","PathPatternConfig":{"Values":["/v2/*"]}},
    {"Field":"http-header","HttpHeaderConfig":{"HttpHeaderName":"X-Canary","Values":["true"]}}
  ]' \
  --actions '[{"Type":"forward","TargetGroupArn":"'$TG_V2'"}]'
```

| Поле условия | Совпадает по |
|---|---|
| `host-header` | Заголовку `Host`, поддерживаются wildcard'ы |
| `path-pattern` | URL-пути, wildcard'ы `*` и `?` |
| `http-header` | Любому заголовку, включая кастомные |
| `http-request-method` | `GET`, `POST`, … |
| `query-string` | Парам key/value |
| `source-ip` | CIDR клиента (**реальный** source IP, не `X-Forwarded-For`) |

| Тип действия | Эффект |
|---|---|
| `forward` | В одну или несколько target group с **весами** — так работают взвешенные canary-деплои |
| `redirect` | HTTP 301/302 с переписыванием host/path/query/protocol — **без участия backend'а** |
| `fixed-response` | Статический статус + тело — страницы обслуживания, блокировка |
| `authenticate-cognito` | Пул пользователей Cognito |
| `authenticate-oidc` | Любой OIDC IdP |

### Weighted forward — canary без service mesh

```json
{
  "Type": "forward",
  "ForwardConfig": {
    "TargetGroups": [
      { "TargetGroupArn": "arn:...:targetgroup/app-stable/aaa", "Weight": 95 },
      { "TargetGroupArn": "arn:...:targetgroup/app-canary/bbb", "Weight": 5 }
    ],
    "TargetGroupStickinessConfig": { "Enabled": true, "DurationSeconds": 3600 }
  }
}
```

### Редирект HTTP→HTTPS без backend'а

```json
{
  "Type": "redirect",
  "RedirectConfig": {
    "Protocol": "HTTPS", "Port": "443",
    "Host": "#{host}", "Path": "/#{path}", "Query": "#{query}",
    "StatusCode": "HTTP_301"
  }
}
```

| Лимит | Значение |
|---|---|
| Правил на ALB | **100** (мягкий, можно повысить) |
| Условий на правило | 5 |
| Значений на условие | 5 |
| Wildcard'ов на значение | 5 |
| Сертификатов на ALB | 25 (+1 по умолчанию) |
| Target group на ALB | 100 |
| Целей на target group | 1 000 |
| Target group на действие | 5 |

**Подводный камень:** условия `source-ip` совпадают по **реальному TCP source IP**, который за
CloudFront — это IP edge-узла CloudFront, а не конечного пользователя. Правило allow-list по IP на
ALB, стоящем за CloudFront, добавляет в allow-list CloudFront, т.е. всех подряд. Для ALB за
CloudFront применяйте ограничения по IP в **WAF** (который умеет читать `X-Forwarded-For`), либо
используйте кастомный заголовок CloudFront плюс правило ALB, отклоняющее запросы без него.

---

## TLS, SNI и управление сертификатами

```bash
aws elbv2 create-listener --load-balancer-arn $ALB \
  --protocol HTTPS --port 443 \
  --certificates CertificateArn=arn:aws:acm:eu-west-1:111122223333:certificate/default \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06 \
  --default-actions Type=forward,TargetGroupArn=$TG

# Дополнительные SNI-сертификаты
aws elbv2 add-listener-certificates --listener-arn $LISTENER \
  --certificates CertificateArn=arn:aws:acm:...:certificate/api \
                 CertificateArn=arn:aws:acm:...:certificate/admin
```

| Концепция | Поведение |
|---|---|
| **Сертификат по умолчанию** | Выдаётся клиентам, не отправившим **SNI** |
| **SNI-сертификаты** | До **25** дополнительных; ALB выбирает по `Host`/SNI, предпочитая точное совпадение wildcard'у |
| **Security policy** | Фиксированные, именованные наборы версий TLS + cipher suite |
| **mTLS** | Режим `verify` (ALB проверяет против вашего trust store) или `passthrough` (заголовки несут сертификат для проверки приложением) |

### Security policy

| Policy | Мин. TLS | Заметка |
|---|---|---|
| `ELBSecurityPolicy-TLS13-1-2-2021-06` | 1.2 | **Текущее рекомендуемое значение по умолчанию** |
| `ELBSecurityPolicy-TLS13-1-3-2021-06` | **только 1.3** | Самый строгий; ломает старых клиентов |
| `ELBSecurityPolicy-FS-1-2-Res-2020-10` | 1.2, только forward secrecy | Ориентирован на compliance |
| `ELBSecurityPolicy-2016-08` | 1.0 | **Устаревший — не проходит большинство compliance-сканов** |

### mTLS

```bash
aws elbv2 modify-listener --listener-arn $LISTENER \
  --mutual-authentication Mode=verify,TrustStoreArn=$TRUSTSTORE,IgnoreClientCertificateExpiry=false
```

Далее ALB пересылает:

```
X-Amzn-Mtls-Clientcert              (URL-кодированная цепочка PEM)
X-Amzn-Mtls-Clientcert-Leaf
X-Amzn-Mtls-Clientcert-Subject
X-Amzn-Mtls-Clientcert-Issuer
X-Amzn-Mtls-Clientcert-Serial-Number
X-Amzn-Mtls-Clientcert-Validity
```

**Подводный камень:** сертификаты ACM автопродлеваются **только если проверка владения доменом
всё ещё проходит**. Сертификаты с DNS-валидацией требуют, чтобы CNAME `_acm-validation` оставалась
в зоне **навсегда** — удаление её после выпуска (частое действие «очистки») тихо ломает продление,
и сбой всплывает через 13 месяцев в виде истёкшего сертификата в субботу.

Сертификаты с валидацией по email ещё хуже: они требуют, чтобы человек кликал по ссылке при
каждом продлении. Всегда используйте DNS-валидацию, никогда не удаляйте записи валидации и
настройте алерт на `DaysToExpiry < 30` через метрику CloudWatch ACM.

---

## Gateway Load Balancer

GWLB прозрачно вставляет сторонние сетевые appliance'ы (firewall'ы, IDS/IPS, DPI) в путь трафика.

```
  Исходный VPC                       VPC appliance'ов
  +-------------+                    +---------------------------+
  | подсеть     |                    |   GWLB                    |
  |  маршрут:   |   GENEVE 6081      |     |                     |
  |  0.0.0.0/0  |------------------->|   target group            |
  |  -> gwlbe   |   (инкапсулиро-    |     |- firewall-1         |
  |             |    ванный,         |     |- firewall-2         |
  | endpoint    |    исходный пакет  |     `- firewall-3         |
  | GWLB        |    полностью       |                           |
  |             |<-------------------|                           |
  +-------------+    сохранён)       +---------------------------+
```

| Свойство | Значение |
|---|---|
| Протокол | **GENEVE, порт 6081** |
| Прозрачность | Исходный пакет инкапсулирован, а не изменён — appliance'ы видят истинные source/destination |
| Закрепление потока | 5-tuple (по умолчанию), 3-tuple или 2-tuple — **обязательно** для stateful-appliance'ов |
| Сторона потребителя | **GWLB endpoint** (VPC endpoint в стиле PrivateLink) в VPC потребителя |
| Масштабирование | Флот appliance'ов в ASG за target group GWLB |
| Health-проверки | Стандартные health-проверки target group против appliance'ов |

```bash
aws elbv2 modify-target-group-attributes --target-group-arn $GWLB_TG --attributes \
  Key=target_failover.on_deregistration,Value=rebalance \
  Key=target_failover.on_unhealthy,Value=rebalance
```

**Подводный камень:** `target_failover.on_unhealthy` по умолчанию равен `no_rebalance`, что
означает: существующие потоки, закреплённые за **отказавшим** appliance'ом, **не переносятся** —
они просто уходят в чёрную дыру, пока клиент не словит таймаут. Это сделано намеренно
(ребалансировка ломает stateful-инспекцию для этих потоков), но это редко то, что нужно во время
отказа appliance'а.

Установите в `rebalance` и смиритесь с тем, что соединения в полёте через мёртвый appliance будут
сброшены, а не зависнут.

---

## Разобранный пример: перемежающиеся 502

### Жалоба

> «Пользователи видят 'Bad Gateway' примерно раз на несколько сотен запросов. Воспроизвести не
> удаётся. В логах приложения ничего нет.»

### Архитектура

```
CloudFront -> ALB (prod-alb, 3 AZ) -> target group api-tg (ip-цели)
                                          -> ECS Fargate: api, 12 задач
                                             Node.js 20 / Express, порт 8080
```

---

### Шаг 1 — Количественно оценить и локализовать слой

```bash
aws cloudwatch get-metric-data --start-time 2026-11-29T08:00:00Z --end-time 2026-11-29T14:00:00Z \
 --metric-data-queries '[
  {"Id":"elb5xx","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"HTTPCode_ELB_5XX_Count","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"tgt5xx","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"HTTPCode_Target_5XX_Count","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"connerr","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"TargetConnectionErrorCount","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"req","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"RequestCount","Dimensions":[{"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},
    "Period":300,"Stat":"Sum"}},
  {"Id":"unhealthy","MetricStat":{"Metric":{"Namespace":"AWS/ApplicationELB",
    "MetricName":"UnHealthyHostCount","Dimensions":[{"Name":"TargetGroup","Value":"targetgroup/api-tg/def"},
    {"Name":"LoadBalancer","Value":"app/prod-alb/abc"}]},"Period":300,"Stat":"Maximum"}}]'
```

| Метрика (за типичный 5-минутный период) | Значение |
|---|---|
| `RequestCount` | 360 000 |
| `HTTPCode_ELB_5XX_Count` | **1 142** |
| `HTTPCode_Target_5XX_Count` | **0** |
| `TargetConnectionErrorCount` | **1 142** |
| `UnHealthyHostCount` | **0** |

**Частота ошибок: 1 142 / 360 000 = 0.32%** — примерно 1 из 315 запросов, что совпадает с жалобой.

| Наблюдение | Вывод |
|---|---|
| `ELB_5XX` = 1 142, `Target_5XX` = 0 | **Приложение никогда не получало эти запросы.** Это не баг приложения. |
| `TargetConnectionErrorCount` = `ELB_5XX` точно | **Каждый** 5xx — сбой на уровне соединения между ALB и целью |
| `UnHealthyHostCount` = 0 | Это не проблема health-проверок; цели в порядке |
| Ошибки равномерно распределены по всем 12 задачам | Не одна плохая задача |
| Ошибки присутствуют при любом уровне трафика | Это не ёмкость |

> **Ключевая мысль:** совпадение `TargetConnectionErrorCount` с `HTTPCode_ELB_5XX_Count` один в
> один — почти однозначный отпечаток. Это означает, что ALB отказал на уровне **соединения** — не
> то, что цель вернула ошибку, не то, что истёк таймаут в ожидании ответа, а то, что сам сокет был
> непригоден к использованию. Причин тому — считаные единицы, и рассогласование keep-alive — самая
> распространённая из них с большим отрывом.

---

### Шаг 2 — Access-логи

```bash
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=access_logs.s3.enabled,Value=true \
  Key=access_logs.s3.bucket,Value=prod-alb-logs \
  Key=access_logs.s3.prefix,Value=prod-alb
```

```sql
-- Athena по таблице access-логов ALB
SELECT elb_status_code,
       target_status_code,
       request_processing_time,
       target_processing_time,
       response_processing_time,
       count(*) AS n
FROM alb_logs
WHERE day = '2026/11/29' AND elb_status_code = '502'
GROUP BY 1,2,3,4,5
ORDER BY n DESC
LIMIT 10;
```

```
elb_status_code  target_status_code  request_proc  target_proc  response_proc    n
502              -                      0.000        -1.000        -1.000      13,704
```

| Поле | Значение | Смысл |
|---|---|---|
| `target_status_code` | `-` | **От цели не был получен ни один HTTP-ответ** |
| `target_processing_time` | `-1` | ALB **не смог отправить запрос** цели |
| `request_processing_time` | `0.000` | Сбой был мгновенным, а не таймаутом |

Таймаут показал бы `target_processing_time` ≈ значению idle timeout. `0.000` с `-1` означает, что
соединение отказало в тот же миг, когда ALB попытался его использовать.

Проверим, доминируют ли конкретные цели:

```sql
SELECT target_ip, count(*) AS n
FROM alb_logs
WHERE day = '2026/11/29' AND elb_status_code = '502'
GROUP BY 1 ORDER BY n DESC;
```

```
target_ip      n
10.0.2.131   1,164
10.0.1.88    1,151
10.0.3.42    1,149
...          ...     (равномерно по всем 12)
```

Равномерное распределение → **системное** свойство каждой цели, а не отказ одного инстанса.

---

### Шаг 3 — Сравнение конфигурации

```bash
aws elbv2 describe-load-balancer-attributes --load-balancer-arn $ALB \
  --query "Attributes[?Key=='idle_timeout.timeout_seconds']"
```

```json
[{ "Key": "idle_timeout.timeout_seconds", "Value": "60" }]
```

Приложение:

```javascript
// src/server.js — как развёрнуто
const app = require('./app');
const server = app.listen(8080, () => console.log('listening'));
// keepAliveTimeout не установлен
```

Значения Node.js 20 по умолчанию:

| Настройка | По умолчанию |
|---|---|
| `server.keepAliveTimeout` | **5 000 мс** |
| `server.headersTimeout` | 60 000 мс |

---

### Шаг 4 — Арифметика таймаутов

```
ALB idle_timeout        = 60 000 мс
Node keepAliveTimeout   =  5 000 мс

  ALB готов держать пулированное соединение простаивающим 60 с.
  Node закрывает его после 5 с простоя.

  Для любого соединения, простаивающего между 5 с и 60 с:
    - Node отправил FIN и считает его закрытым.
    - ALB всё ещё держит его в своём пуле keep-alive и считает его пригодным.
    - Следующий запрос, назначенный на это соединение, записывается в мёртвый сокет.
    -> 502
```

**Почему частота 0.32%, а не выше:**

```
Трафик:                       1 200 запросов/с
Узлов ALB:                    ~6 (2 на AZ при этой нагрузке)
Пулированных соединений на узел на цель: ~8
Всего пулированных соединений: 6 x 12 целей x 8 = 576

Соединение даёт 502 только если оно выбрано для переиспользования в узком окне
между отправкой FIN от Node и обнаружением этого ALB (~1-5 мс).

При 1 200 запросах/с, распределённых по 576 соединениям, каждое соединение
переиспользуется примерно раз в 480 мс. Вероятность того, что конкретное
переиспользование попадёт в окно гонки, мала -- но при 1 200 запросах/с это
даёт устойчивые ~3.8 ошибки/секунду = 0.32%.
```

Это объясняет все наблюдаемые свойства: устойчивую частоту, отсутствие кластеризации, наличие при
любом уровне трафика, равномерное распределение по целям, невидимость для приложения.

**Почему в логах приложения ничего не было:** Node закрыл соединение *до того*, как на него пришёл
какой-либо запрос. С точки зрения приложения, простаивающее соединение закрылось по таймауту в
штатном режиме — это не ошибка и не логируется. Нет провалившегося запроса для логирования, потому
что запрос никогда не достиг процесса Node.

---

### Шаг 5 — Прямое подтверждение

```bash
# Выполнить против IP одной ECS-задачи с bastion в той же VPC.
# Отправить запрос, подождать 8 с (дольше 5 с у Node), переиспользовать то же соединение.
curl -v --keepalive-time 120 \
  http://10.0.2.131:8080/health \
  --next --max-time 30 \
  http://10.0.2.131:8080/health 2>&1 | grep -E "Connection|Re-using|Closing|HTTP/"
```

```
* Connected to 10.0.2.131 (10.0.2.131) port 8080
< HTTP/1.1 200 OK
< Connection: keep-alive
< Keep-Alive: timeout=5                 <-- вот оно, объявлено самим Node
* Connection #0 to host 10.0.2.131 left intact
* Re-using existing connection with host 10.0.2.131
* Recv failure: Connection reset by peer
* Closing connection
```

`Keep-Alive: timeout=5` — это Node, сообщающий каждому клиенту — включая ALB — что он закроется
через 5 секунд. ALB не учитывает это объявленное значение; он использует собственный
`idle_timeout`.

---

### Шаг 6 — Исправление

```javascript
// src/server.js
const app = require('./app');
const server = app.listen(8080, () => console.log('listening on 8080'));

// ДОЛЖЕН превышать idle_timeout ALB (60 с) с запасом
server.keepAliveTimeout = 75_000;

// ДОЛЖЕН превышать keepAliveTimeout, иначе Node сбрасывает соединения, ожидающие заголовков
server.headersTimeout = 80_000;
```

```hcl
# Явно закрепить сторону ALB, чтобы будущее изменение любой из сторон было видимым diff'ом
resource "aws_lb" "prod" {
  name               = "prod-alb"
  load_balancer_type = "application"
  idle_timeout       = 60   # <-- backend keepAliveTimeout ДОЛЖЕН превышать это
}
```

### Проверка

| Метрика | До | После деплоя |
|---|---|---|
| `HTTPCode_ELB_5XX_Count` / 5 мин | 1 142 | **0–2** |
| `TargetConnectionErrorCount` / 5 мин | 1 142 | **0–2** |
| Частота ошибок | 0.32% | **< 0.001%** |
| `RequestCount` | 360 000 | 360 000 (без изменений) |
| `TargetResponseTime` p99 | 0.41 с | 0.41 с (без изменений) |

Остаточные 0–2 — это настоящая смена соединений (замена задач, события масштабирования), и это
ожидаемо.

---

### Почему очевидные подходы не работают

| Предложенное исправление | Почему не работает |
|---|---|
| «Добавить ретраи на клиенте» | Маскирует проблему; неидемпотентный `POST` нельзя безопасно повторить, и ALB не будет повторять за вас |
| «Увеличить число задач» | Не связано — это не проблема ёмкости; больше задач означает больше пулированных соединений и ту же частоту |
| «Понизить idle timeout ALB до 5 с, чтобы совпадало» | Технически закрывает разрыв, но полностью убивает переиспользование keep-alive, резко увеличивая количество TCP+TLS-хендшейков и задержку |
| «Переключиться на NLB» | NLB не пулирует соединения, поэтому эта конкретная гонка исчезает — но вы теряете маршрутизацию по path, WAF, трансляцию HTTP/2 и `X-Forwarded-For`. Менять тип балансировщика ради исправления однострочной настройки непропорционально. |
| «Это проблема AWS, открыть тикет» | Ответ AWS — это правило из этого файла |

### Общее правило, переформулированное

```
Для КАЖДОГО прокси-хопа в цепочке idle timeout ВЫШЕСТОЯЩЕГО звена должен быть
СТРОГО МЕНЬШЕ таймаута keep-alive НИЖЕСТОЯЩЕГО звена.

  Клиент  --(60с)-->  CloudFront  --(60с)-->  ALB  --(60с)-->  Приложение (75с)
                                                                   ^
                                       последний хоп должен быть САМЫМ БОЛЬШИМ

Нарушение этого НА ЛЮБОМ хопе порождает 502 на этом хопе.
```

Таймаут keep-alive origin'а у CloudFront по умолчанию 5 секунд и настраивается до 60 (до 120 по
запросу) — то же неравенство применимо между CloudFront и ALB. Цепочка из трёх хопов даёт два
места, где можно ошибиться.

**Подводный камень:** этот класс багов переживает любое pre-production окружение. В staging
низкий трафик, поэтому соединения редко простаивают 5–60 секунд *и* переиспользуются именно в
нужную миллисекунду. Частота ошибок пропорциональна частоте переиспользования соединений, которая
пропорциональна трафику — поэтому проблема проявляется только в production, с частотой достаточно
низкой, чтобы месяцами списываться на «временные сетевые проблемы».

Добавьте синтетическую проверку, которая держит keep-alive-соединение простаивающим 10 секунд и
переиспользует его; это ничего не стоит и ловит проблему раньше пользователей.

---

## Справочник по эксплуатации

```bash
# --- Инвентаризация ---
aws elbv2 describe-load-balancers --query 'LoadBalancers[].{Name:LoadBalancerName,Type:Type,DNS:DNSName,State:State.Code}' --output table
aws elbv2 describe-listeners --load-balancer-arn $ALB
aws elbv2 describe-rules --listener-arn $LISTENER --query 'Rules[].{P:Priority,C:Conditions[].Field,A:Actions[].Type}'

# --- Здоровье целей, с причинами ---
aws elbv2 describe-target-health --target-group-arn $TG \
  --query 'TargetHealthDescriptions[].{Id:Target.Id,AZ:Target.AvailabilityZone,State:TargetHealth.State,Reason:TargetHealth.Reason,Desc:TargetHealth.Description}' \
  --output table

# --- Все атрибуты (числа, вызывающие инциденты) ---
aws elbv2 describe-load-balancer-attributes --load-balancer-arn $ALB --output table
aws elbv2 describe-target-group-attributes  --target-group-arn $TG  --output table

# --- Включить access-логи, в S3 ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=access_logs.s3.enabled,Value=true \
  Key=access_logs.s3.bucket,Value=prod-alb-logs \
  Key=access_logs.s3.prefix,Value=prod-alb

# --- Логи соединений (кто подключился, детали TLS) — отдельно от access-логов ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB --attributes \
  Key=connection_logs.s3.enabled,Value=true \
  Key=connection_logs.s3.bucket,Value=prod-alb-logs

# --- Graceful-дренирование одной цели ---
aws elbv2 deregister-targets --target-group-arn $TG --targets Id=10.0.2.131,Port=8080
aws elbv2 wait target-deregistered --target-group-arn $TG --targets Id=10.0.2.131,Port=8080

# --- Защита от удаления (делайте это на каждом production LB) ---
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB \
  --attributes Key=deletion_protection.enabled,Value=true
```

### Таблица Athena для access-логов ALB

```sql
CREATE EXTERNAL TABLE alb_logs (
  type string, time string, elb string, client_ip_port string, target_ip_port string,
  request_processing_time double, target_processing_time double, response_processing_time double,
  elb_status_code string, target_status_code string, received_bytes bigint, sent_bytes bigint,
  request string, user_agent string, ssl_cipher string, ssl_protocol string,
  target_group_arn string, trace_id string, domain_name string, chosen_cert_arn string,
  matched_rule_priority string, request_creation_time string, actions_executed string,
  redirect_url string, lambda_error_reason string, target_port_list string,
  target_status_code_list string, classification string, classification_reason string
)
ROW FORMAT SERDE 'org.apache.hadoop.hive.serde2.RegexSerDe'
WITH SERDEPROPERTIES (
 'serialization.format' = '1',
 'input.regex' = '([^ ]*) ([^ ]*) ([^ ]*) ([^ ]*):([0-9]*) ([^ ]*)[:-]([0-9]*) ([-.0-9]*) ([-.0-9]*) ([-.0-9]*) (|[-0-9]*) (-|[-0-9]*) ([-0-9]*) ([-0-9]*) \"([^ ]*) (.*) (- |[^ ]*)\" \"([^\"]*)\" ([A-Z0-9-_]+) ([A-Za-z0-9.-]*) ([^ ]*) \"([^\"]*)\" \"([^\"]*)\" \"([^\"]*)\" ([-.0-9]*) ([^ ]*) \"([^\"]*)\" \"([^\"]*)\" \"([^ ]*)\" \"([^\\s]+?)\" \"([^\\s]+)\" \"([^ ]*)\" \"([^ ]*)\"'
)
LOCATION 's3://prod-alb-logs/prod-alb/AWSLogs/111122223333/elasticloadbalancing/eu-west-1/';
```

### Значения по умолчанию, которые стоит запомнить

| Настройка | По умолчанию |
|---|---|
| Idle timeout ALB | **60 с** |
| Idle timeout NLB | 350 с по умолчанию (TCP 60–6000 с) |
| Deregistration delay | **300 с** |
| Интервал health-проверки | 30 с |
| Unhealthy threshold ALB | **2** |
| Healthy threshold ALB | **5** |
| Таймаут health-проверки | 5 с |
| Cross-zone ALB | **Включено, бесплатно, нельзя отключить на уровне LB** |
| Cross-zone NLB | **Выключено, тарифицируется при включении** |
| Slow start | Выключено |
| Stickiness | Выключено |
| DNS TTL ALB | 60 с |
| Правил на ALB | 100 |
| SNI-сертификатов на ALB | 25 |
| Целей на target group | 1 000 |
| keepAliveTimeout Node.js | **5 с** |
| keepalive_timeout nginx | 75 с |
| Keep-alive Gunicorn | **2 с** |
| Keep-alive origin'а CloudFront | **5 с** (настраивается до 60) |

### Алерты, которые стоит иметь

| Метрика | Алерт |
|---|---|
| `TargetConnectionErrorCount` | устойчиво `> 0` — отпечаток keep-alive |
| `HTTPCode_ELB_5XX_Count` | по частоте, в сравнении с `HTTPCode_Target_5XX_Count` |
| `UnHealthyHostCount` | `>= 1` |
| `HealthyHostCount` | `< N` (на AZ, через `Minimum`) |
| `TargetResponseTime` **p99** | выводится из SLO, никогда не `Average` |
| `RejectedConnectionCount` | `> 0` |
| `ActiveConnectionCount` | тренд, для стоимости LCU |
| `ClientTLSNegotiationErrorCount` | всплески после смены security policy |

**Подводный камень:** `HealthyHostCount` нужно алертить со статистикой **`Minimum`** и
**включённым измерением AvailabilityZone**, иначе вы усредняете по AZ и не заметите, что в одной
AZ число здоровых целей упало до нуля, пока две другие несут нагрузку. Симптом — повышенная
задержка и неравномерное использование ресурсов без срабатывания алерта — классический сбой
агрегированного мониторинга «в среднем всё нормально».
