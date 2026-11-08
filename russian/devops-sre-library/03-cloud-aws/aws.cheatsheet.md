# AWS — Шпаргалка

## Organizations и IAM

| Пункт | Ключевой факт |
|---|---|
| SCP | Ограничивает принципалов, включая root; никогда не даёт прав; не действует на management-аккаунт |
| RCP | Ограничивает доступ к вашим ресурсам (S3, KMS, STS, SQS, Secrets Manager, DynamoDB, ECR, …) |
| Явный Deny | Всегда побеждает, любой тип политики |
| В пределах одного аккаунта | Достаточно Allow в identity ИЛИ resource-политике |
| Между аккаунтами | Нужен Allow в identity-политике (источник) И в resource-политике (цель) |
| KMS | Key policy должна разрешать — одного IAM никогда не достаточно |
| Boundary / session policy | Пересечение — ограничивает, никогда не даёт |
| Креды роли | STS, 15 мин – 12 ч |
| IRSA | OIDC + `AssumeRoleWithWebIdentity`, `sub = system:serviceaccount:<ns>:<sa>` |
| EKS Pod Identity | Agent + association, принципал `pods.eks.amazonaws.com` |
| `iam:PassRole` | Вектор эскалации — ограничивать ARN ролей + `iam:PassedToService` |
| `ExternalId` / `aws:PrincipalOrgID` | Защита от confused deputy / разрешить всей организации |
| Region-deny SCP | Исключить IAM, STS, Route 53, CloudFront, Organizations |

## Сеть

| Пункт | Ключевой факт |
|---|---|
| Subnet | В рамках AZ, 5 зарезервированных IP |
| Публичная subnet | Маршрут `0/0 → igw` |
| NAT Gateway | На каждую AZ (или regional-режим); 5→100 Гбит/с; ~55k соединений на один адрес назначения |
| Gateway endpoint | S3/DynamoDB, бесплатно |
| Interface endpoint | ENI, почасовая оплата/AZ + за ГБ, доступен с on-prem |
| Peering | Нетранзитивный, без перекрывающихся CIDR |
| TGW association / propagation | Какую таблицу читает attachment / в какие таблицы попадает его CIDR |
| TGW `0/0` | Ведёт к attachment'у, не в интернет |
| Appliance mode | Симметричная AZ для stateful-инспекции |
| PrivateLink | Сервис за NLB, перекрывающиеся CIDR допустимы |
| VPN / DX | 1.25 Гбит/с на туннель (large: 5 Гбит/с) / 50 Мбит/с – 400 Гбит/с, по умолчанию без шифрования |

## Security Group vs NACL

| | SG | NACL |
|---|---|---|
| Область / состояние | ENI, stateful | Subnet, stateless |
| Правила | Только Allow, проверяются все | Allow и Deny, по номерам, первое совпадение |
| Обратный трафик | Автоматически | Нужно правило на ephemeral 1024–65535 |

## EC2 и EBS

| Пункт | Ключевой факт |
|---|---|
| t / m / c / r | Burstable / ~4 / ~2 / ~8 ГиБ на vCPU |
| i, d / g, p | Локальный NVMe / GPU; суффикс `g` = Graviton |
| Compute SP / Instance SP / Spot | ~66% / ~72% / ~90% (уведомление за 2 мин) |
| Гарантия ёмкости | Только ODCR или зональный RI — SP — это просто скидки |
| System / instance check fail | Хост (stop/start) / гостевая ОС (ваша проблема) |
| IMDSv2 | `--http-tokens required`, hop limit 2 для контейнеров |
| gp3 | 3 000 IOPS + 125 МиБ/с при любом размере |
| gp2 | 3 IOPS/ГиБ с burst-кредитами — мигрировать на gp3 |
| io2 Block Express | 256K IOPS, 99.999%, Multi-Attach |
| st1 / sc1 | 500 / 250 МиБ/с HDD, без загрузки ОС |
| Область EBS | Одна AZ; перенос через снапшот |
| `modify-volume` | Онлайн, до 4 раз за скользящие 24 ч |

## ELB

| | ALB | NLB | GWLB |
|---|---|---|---|
| Уровень | 7 | 4 | 3 (GENEVE 6081) |
| Статический IP | Нет | Да, на AZ | Нет |
| Source IP | `X-Forwarded-For` | Сохраняется / PPv2 | Сохраняется |
| Cross-zone | Вкл, бесплатно | Выкл, платно | Выкл |
| Idle timeout | 60 с | 350 с по умолч. (TCP 60–6000) | 350 с |

| Пункт | Значение |
|---|---|
| HC interval / timeout / unhealthy / healthy | 30 с / 5 с / 2 / 5 |
| Deregistration delay | 300 с |
| Все таргеты unhealthy | Fail open |
| 502 / 503 / 504 / 460 | Гонка keep-alive / нет healthy таргетов / таймаут таргета / клиент закрыл соединение |
| Правило keep-alive | Backend > ALB idle timeout |

## Auto Scaling

| Пункт | Ключевой факт |
|---|---|
| Политики | Target tracking (по умолчанию), step, scheduled, predictive |
| Cooldown / grace / hook heartbeat | 300 с / 300 с / 3 600 с |
| За LB | Тип health check `ELB` |
| Instance refresh | Поэтапная замена, MinHealthy %, авто-откат |
| Spot | `price-capacity-optimized`, ≥10 типов, Capacity Rebalancing |
| Первый шаг диагностики | `describe-scaling-activities` |

## S3

| Класс | AZ | Извлечение | Мин. срок |
|---|---|---|---|
| Standard / Intelligent-Tiering | ≥3 | мс | Нет |
| Standard-IA / One Zone-IA | ≥3 / 1 | мс + плата | 30 дн |
| Express One Zone | 1 | единицы мс | Нет |
| Glacier Instant | ≥3 | мс + плата | 90 дн |
| Glacier Flexible | ≥3 | мин – 12 ч | 90 дн |
| Glacier Deep Archive | ≥3 | 12 – 48 ч | 180 дн |

| Пункт | Значение |
|---|---|
| Долговечность / консистентность | 11 девяток / строгая read-after-write |
| Объект / multipart | 50 ТБ / обязателен >5 ГБ, 10 000 частей |
| Частота запросов | 3 500 записей / 11 000 чтений в сек на префикс |
| Настройки нового бакета | BPA вкл, ACL выкл, SSE-S3 вкл |
| Репликация | Только новые объекты; RTC = SLA 15 мин |
| Обязательно в lifecycle | Abort incomplete MPU, истечение noncurrent-версий |

## Базы данных

| | RDS | Aurora |
|---|---|---|
| Хранилище | EBS на инстанс | 6 копий / 3 AZ, до 256 ТиБ |
| Кворум | — | Запись 4/6, чтение 3/6 |
| Реплики / лаг | Асинхронно, секунды | До 15, мс |
| Failover | Multi-AZ ~60–120 с (кластер <35 с) | ~30 с |
| Между регионами | Read replica | Global Database <1 с |
| PITR | 1–35 дн, ~5 мин | 1–35 дн |

| DynamoDB | Значение |
|---|---|
| Item / partition | 400 КБ / 3 000 RCU, 1 000 WCU, ~10 ГБ |
| RCU / WCU | Строгое чтение 4 КБ (2 eventual) / запись 1 КБ в сек |
| Транзакции | 2× стоимость, 100 items / 4 МБ |
| LSI / GSI | 5, только при создании, 10 ГБ item collection / 20 (мягкий лимит), eventual, своя ёмкость |
| Переход в on-demand / Streams / PITR | 4 за 24 ч / 24 ч / 35 дн |

## Lambda и контейнеры

| Пункт | Значение |
|---|---|
| Lambda timeout / память | 30 мин / 128 МБ – 10 240 МБ (макс. 6 vCPU) |
| `/tmp` / sync payload | макс 10 ГБ / 6 МБ |
| Concurrency / скорость роста | 1 000 на регион / 1 000 на функцию за 10 с |
| Async-повторы | 2, возраст события до 6 ч |
| SQS visibility для Lambda | ≥6× timeout функции |
| Фикс cold-start | SnapStart, Provisioned Concurrency, init вне handler'а |
| ECS vs EKS | Бесплатный control plane vs почасовая оплата; task role vs IRSA / Pod Identity |
| Лимиты Fargate | Нет DaemonSet / privileged / GPU; ECS 32 vCPU / 244 ГБ, EKS 16 / 120 |
| Маппинг IAM в EKS | Access entries, не `aws-auth` |
| IP подов в EKS | VPC CNI; prefix delegation, вторичный CIDR |

## Edge и DNS

| Пункт | Ключевой факт |
|---|---|
| Сертификат ACM для CloudFront | `us-east-1` |
| TTL по умолчанию / бесплатные инвалидации | 24 ч / 1 000 путей в месяц |
| Закрытие S3-origin | OAC (заменяет OAI) |
| Failover origin | Только GET/HEAD/OPTIONS |
| Functions vs Lambda@Edge | Viewer, доли мс, один вызов к origin vs 30 с, любая сеть |
| Route 53 health check | 30 с / 10 с fast, порог 3, >18% проверяющих (8 регионов) |
| ALIAS vs CNAME | Apex ок, бесплатно vs нет apex, платно |
| Здоровье приватного endpoint | Private endpoint health check (source в VPC) или проверка на CloudWatch alarm |
| DNSSEC KSK | KMS в `us-east-1` |

| Политика маршрутизации | Применение |
|---|---|
| Simple / Multivalue | Один endpoint / до 8 healthy записей |
| Weighted | Канарейка, миграция |
| Latency | Active-active регионы |
| Failover | Active-passive DR |
| Geolocation / Geoproximity / IP-based | Compliance / смещение по дистанции / client CIDR |

## Messaging

| | SQS | SNS | EventBridge | Kinesis |
|---|---|---|---|---|
| Модель | Pull-очередь | Push fanout | Маршрутизируемая шина | Упорядоченные шарды |
| Упорядочивание | FIFO group | FIFO topic | Нет | На шард |
| Хранение | 4 дн по умолчанию, макс 14 | Нет | Архив | 24 ч – 365 дн |
| Replay | Нет | Нет | Да | Да |
| Макс. сообщение | 1 МиБ | 256 КиБ (до 1 МиБ) | 1 МБ | 10 МиБ |

| Пункт | Значение |
|---|---|
| SQS visibility по умолчанию / макс | 30 с / 12 ч |
| Long poll / FIFO dedup | 20 с / 5 мин |
| Шард Kinesis | 1 МБ/с или 1 000 записей/с на вход, 2 МБ/с на выход |
| Таргетов на правило EventBridge | 5 |

## Observability, KMS, Secrets

| Пункт | Значение |
|---|---|
| Разрешение метрик | 60 с стандарт, 1 с high-res, EC2 basic 5 мин |
| Rollup метрик | 1 с→3 ч, 1 мин→15 дн, 5 мин→63 дн, 1 ч→15 мес |
| Хранение логов по умолчанию | Никогда не истекает |
| Алярм при тихом сбое | Отсутствие данных = `breaching` |
| X-Ray sampling | 1 запрос/с + 5% |
| CloudTrail Event history | 90 дн management-событий |
| Типы ключей KMS | AWS owned / AWS managed (ежегодно) / customer managed (90–2 560 дн) |
| KMS `Encrypt` / удаление | 4 КБ / окно 7–30 дн |
| Multi-Region ключ | Создавать сразу как MRK — не конвертируется |
| Secrets Manager vs Parameter Store | Ротация, репликация, 64 КБ vs нет, 4/8 КБ, бесплатный тир |

## DR

| Стратегия | RPO | RTO | Стоимость |
|---|---|---|---|
| Backup & Restore | Часы | Часы – день | Низкая |
| Pilot Light | Секунды – мин | Десятки мин – часы | Средняя |
| Warm Standby | Секунды | Минуты | Высокая |
| Active-Active | ~0 | ~0 | Самая высокая |

| Хранилище | Механизм / лаг |
|---|---|
| Aurora / DynamoDB | Global Database ~100 мс – 1 с / Global Tables <1 с |
| S3 / EFS | CRR (15 мин с RTC) / ~15 мин |
| Трафик | Route 53 failover, ARC, Global Accelerator ~30 с |
| Неизменяемые бэкапы | Backup Vault Lock |

## Well-Architected и стоимость

| Столп (Pillar) | Типичный HRI |
|---|---|
| Operational Excellence | Нет runbook'ов, бесхозные алярмы |
| Security | Старые access key, `Action: *` |
| Reliability | Single-AZ, непротестированное восстановление, нет запаса квот |
| Performance Efficiency | Типы инстансов, которые никогда не пересматривались |
| Cost Optimization | Нет тегирования, простаивающие ресурсы |
| Sustainability | Избыточное резервирование, данные хранятся вечно |

| Рычаг / путь | Факт |
|---|---|
| SP / Spot / Graviton | 30–72% / до 90% / ~20% |
| Расписания для non-prod / gp3 | ~65% / ~20% |
| Gateway endpoints | Убирают плату NAT за S3/DynamoDB |
| Трафик между AZ | Платится в обе стороны |
| Публичный IPv4 | Почасовая плата за адрес |

## Квоты по умолчанию

| Квота | По умолчанию |
|---|---|
| VPC / EIP на регион | 5 / 5 |
| SG на ENI / правил на SG | 5 / 60 вход + 60 выход |
| Маршрутов на таблицу | 500 (до 1 000) |
| IAM-ролей / S3-бакетов | 1 000 / 10 000 |
| Concurrency Lambda / кластеров EKS | 1 000 / 100 |
| On-Demand / Spot | По vCPU, на группу семейств |

## Паттерны сбоев

| Симптом | Вероятная причина |
|---|---|
| Редкие 502 с низкой частотой | Backend keep-alive < ALB idle timeout |
| ASG healthy, LB никуда не маршрутизирует | Тип health check ASG `EC2` |
| ASG не масштабируется | Квота vCPU / ёмкость / неверный launch template |
| Все AZ теряют egress | Единственный NAT Gateway |
| DynamoDB throttling при запасе ёмкости | Hot partition / back-pressure от GSI |
| Сообщения SQS обрабатываются дважды | Visibility < времени обработки |
| `too many connections` в БД при всплеске | Lambda без RDS Proxy |
| Поды зависли в `ContainerCreating` | Исчерпание IP в subnet EKS |
| DR-восстановление не удаётся | Ключ KMS в одном регионе |
| SYN уходит, нет SYN/ACK | Отсутствует обратный маршрут TGW |
| t3 замедляется при устойчивой нагрузке | Исчерпаны CPU-кредиты |

## Команды

| Команда | Назначение |
|---|---|
| `aws sts get-caller-identity` | Кто я |
| `aws iam simulate-principal-policy` | Проверить разрешение |
| `aws ec2 create-network-insights-path` | Reachability Analyzer |
| `aws elbv2 describe-target-health` | Состояние таргета + причина |
| `aws autoscaling describe-scaling-activities` | Почему ASG (не) масштабировался |
| `aws dynamodb query --return-consumed-capacity TOTAL` | Реальная стоимость запроса |
| `aws sqs start-message-move-task` | Передислокация DLQ |
| `aws cloudtrail lookup-events` | Кто вызвал API |
| `aws service-quotas request-service-quota-increase` | Поднять квоту |
| `aws ce get-cost-and-usage` | Cost Explorer |
