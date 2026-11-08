
# Deep Dive: Дизайн Multi-Account Landing Zone

> **Область охвата:** как AWS Organization структурируется, управляется и выдаётся (vended) в масштабе —
> дизайн OU, вычисление SCP/RCP, кросс-аккаунтное доверие, централизованная идентификация и логирование,
> планирование IP и pipeline выдачи аккаунтов. Вычисление политик внутри одного аккаунта (identity vs
> resource policy, permissions boundaries, session policies) — в
> [iam-policy-evaluation.deep-dive.md](iam-policy-evaluation.deep-dive.md). Дизайн сетевого хаба — в
> [aws-networking-advanced-tgw-privatelink.deep-dive.md](aws-networking-advanced-tgw-privatelink.deep-dive.md)
> и [vpc-routing-peering.deep-dive.md](vpc-routing-peering.deep-dive.md). Обзор Tier 1:
> [../aws.md](../aws.md) (Account & Organization Structure).

---

## Оглавление

- [Зачем несколько аккаунтов](#зачем-несколько-аккаунтов)
- [Механика Organizations](#механика-organizations)
- [Control Tower, Account Factory и выдача аккаунтов](#control-tower-account-factory-и-выдача-аккаунтов)
- [Каноническая структура аккаунтов](#каноническая-структура-аккаунтов)
- [Паттерны дизайна OU](#паттерны-дизайна-ou)
- [Механика вычисления SCP](#механика-вычисления-scp)
- [Resource Control Policies и периметр данных](#resource-control-policies-и-периметр-данных)
- [Разобранный пример: SCP блокирует легитимное действие](#разобранный-пример-scp-блокирует-легитимное-действие)
- [Механика кросс-аккаунтного assume role](#механика-кросс-аккаунтного-assume-role)
- [Человеческая идентификация: IAM Identity Center и доступ root](#человеческая-идентификация-iam-identity-center-и-доступ-root)
- [Централизованное логирование и сервисы безопасности](#централизованное-логирование-и-сервисы-безопасности)
- [Сетевой аккаунт и планирование IP-адресов](#сетевой-аккаунт-и-планирование-ip-адресов)
- [Pipeline выдачи аккаунтов](#pipeline-выдачи-аккаунтов)
- [Режимы сбоев и отладка](#режимы-сбоев-и-отладка)
- [Крайние случаи](#крайние-случаи)
- [Вопросы для собеседования / повторения](#вопросы-для-собеседования--повторения)

---

## Зачем несколько аккаунтов

Аккаунт AWS — единственная **жёсткая** граница изоляции, которую предлагает AWS. Всё внутри одного
аккаунта разделяет пространство имён IAM, квоты сервисов и один счёт.

| Граница | Внутри одного аккаунта | Между аккаунтами |
|---|---|---|
| **IAM** | Одна ошибка в политике (`"Resource": "*"`) достаёт любой ресурс | Доступ требует явного доверия с обеих сторон |
| **Квоты сервисов** | Неуправляемая dev-задача исчерпывает квоту concurrency Lambda / EIP / vCPU в prod | Квоты — на аккаунт на регион |
| **Радиус поражения** | Скомпрометированные учётные данные видят всё | Компрометация ограничена ресурсами одного аккаунта |
| **Биллинг** | Нужно идеальное тегирование, чтобы разделить затраты | ID аккаунта — бесплатное измерение затрат, которое нельзя случайно не затегировать |
| **Область соответствия (compliance)** | PCI/регулируемая область покрывает весь аккаунт | Регулируемые нагрузки изолированы в собственных аккаунтах |

- **Аккаунт на нагрузку на окружение** — гранулярность по умолчанию (`payments-prod`, `payments-dev`).
- **Аккаунт на команду** — только когда команды владеют единственной нагрузкой; иначе границы окружений размываются.
- **Аккаунт на тенанта** — для жёсткой multi-tenancy (регулируемые клиенты), ценой размера флота.

> **Ключевая мысль:** аккаунты дёшевы (нет платы за них) — цена — это **операционная базовая линия**,
> которую каждый должен нести (логирование, guardrails, идентификация, сеть). Landing zone существует,
> чтобы сделать эту базовую линию автоматической, так что количество аккаунтов перестаёт быть драйвером затрат.

**Подводный камень:** квоты — на аккаунт, так что разделение на аккаунты *умножает* запас — но
org-уровневые квоты (аккаунтов в организации, по умолчанию 10 для новой org, повышается через запрос
квоты) и мягкие лимиты на аккаунт для новых аккаунтов (низкие начальные квоты EC2 vCPU) кусаются во
время выдачи.

---

## Механика Organizations

```text
Organization (o-abc123)
└── Root (r-ab12)                       <- политики, прикреплённые здесь, применяются ко всем member-аккаунтам
    ├── OU: Security (ou-ab12-11111111)
    │   └── Account 111111111111
    └── OU: Workloads
        └── OU: Production              <- до 5 уровней OU под корнем
            └── Account 333333333333
Management account: владеет org, платит по счёту, НЕ управляется SCP/RCP
```

| Концепция | Что это | Примечания |
|---|---|---|
| **Management account** | Создаёт org, консолидированный биллинг, авторизует политики | Освобождён от SCP и RCP — держите его пустым от нагрузок |
| **Member account** | Любой другой аккаунт | Присоединяется через `create-account` или по приглашению |
| **OU** | Контейнер для аккаунтов и OU | Макс. глубина: 5 уровней под корнем |
| **Delegated administrator** | Member account, которому разрешено запускать org-wide сервис | GuardDuty, Security Hub, Config, IPAM, Firewall Manager, IAM Identity Center, CloudFormation StackSets |
| **Trusted access** | Позволяет сервису действовать по всей org | `aws organizations enable-aws-service-access` |

### Типы политик

| Тип политики | Применяется к | Эффект |
|---|---|---|
| **SCP** (service control policy) | IAM-принципалы в member-аккаунтах | Потолок того, что принципалы могут делать |
| **RCP** (resource control policy, с 2024-11) | Ресурсы в member-аккаунтах | Потолок того, что может быть сделано *с* ресурсами, кто бы ни был вызывающим |
| **Declarative policy** (с 2024-12) | Конфигурация сервиса (сначала EC2: IMDSv2 по умолчанию, блокировка публичного шеринга AMI/snapshot, VPC Block Public Access) | Обеспечивается control plane сервиса, переживает новые API |
| **Tag policy** | Ключи/значения тегов | Стандартизирует теги; обеспечение только для перечисленных типов ресурсов |
| **Backup policy** | Планы AWS Backup | Org-wide планы бэкапа, проталкиваемые в аккаунты |
| **AI services opt-out policy** | Использование данных сервисами ИИ | Отказ от использования контента для улучшения сервиса |

```bash
aws organizations list-roots
aws organizations list-organizational-units-for-parent --parent-id r-ab12
aws organizations list-accounts-for-parent --parent-id ou-ab12-11111111
aws organizations list-delegated-administrators
aws organizations enable-policy-type --root-id r-ab12 --policy-type RESOURCE_CONTROL_POLICY
```

**Подводный камень:** management account находится вне каждого SCP и RCP. Всё, что там работает — CI
runner, аналитическая задача, забытый IAM-пользователь — работает без guardrails. Относитесь к нему
как к root CA.

---

## Control Tower, Account Factory и выдача аккаунтов

AWS Control Tower сидит поверх AWS Organizations и предоставляет **landing zone**: авторскую базовую
линию аккаунтов, OU, guardrails и централизованного логирования, которую иначе пришлось бы строить вручную.

- **Account Factory** — путь создания аккаунта: продукт Service Catalog в консоли, или
  **AFT** (Account Factory for Terraform), когда сам запрос должен быть Terraform-кодом в Git.
- **Что делает выдача (vending) при каждом запросе** — создаёт аккаунт, записывает его в целевой OU,
  прикрепляет унаследованные guardrails, подключает CloudTrail/Config к log-archive аккаунту, провижинит
  `AWSControlTowerExecution` и доступ Identity Center.
- **Account vending** как термин означает этот автоматизированный, self-service путь — в противовес
  созданию аккаунтов вручную, что производит непоследовательные базовые линии (один аккаунт пропускает
  интеграцию CloudTrail, потому что создан до базовой линии). Эта непоследовательность — повторяющаяся
  находка аудита в организациях, переросших ручное создание.

### Типы контролей

| Поведение контроля | Реализуется через | Что ловит |
|---|---|---|
| **Preventive (предупреждающий)** | SCP; RCP и декларативные политики в новых версиях landing zone | Вызов API до того, как он произойдёт |
| **Detective (детективный)** | Правила AWS Config | Несоответствующее состояние постфактум |
| **Proactive (проактивный)** | CloudFormation Hooks | Несоответствующие ресурсы в деплое CloudFormation, до создания |

### Варианты сборки

| Вариант | Сильная сторона | Слабая сторона |
|---|---|---|
| **Control Tower + консольная Account Factory** | Быстрый старт, управляемая AWS базовая линия | ClickOps-запросы, ограниченная кастомизация |
| **Control Tower + AFT** | Запросы аккаунтов в Git, кастомизации Terraform на аккаунт | AFT сам по себе — значительный pipeline (CodePipeline, Step Functions, DynamoDB) для эксплуатации |
| **Control Tower + CfCT** (Customizations for Control Tower) | CloudFormation StackSets + SCP из манифеста | Только CloudFormation |
| **Landing Zone Accelerator (LZA)** | Тяжёлые базовые линии соответствия (регулируемые сектора) как конфиг-файлы | Большое решение на основе CDK, медленнее итерация |
| **Чистый Organizations + свой Terraform** | Полный контроль | Вы сами владеете обнаружением drift, записью и каждым пробелом базовой линии |

- **Версия landing zone** — Control Tower версионирует свою landing zone (линия 3.x на момент написания).
  Версия 3.0 перешла на **org-level CloudTrail trail**. Обновления — явные действия.
- **Drift** — перемещение записанного аккаунта между OU вне Control Tower, или редактирование SCP,
  управляемого CT, переводит landing zone в состояние *drift*, которое нужно исправить
  (`Re-register OU` / сброс landing zone).

**Подводный камень:** никогда не редактируйте SCP, управляемые Control Tower (`aws-guardrails-*`),
напрямую. Прикрепляйте свои SCP рядом с ними; CT перезаписывает свои при следующем обновлении и
помечает drift.

---

## Каноническая структура аккаунтов

```text
Management account (корень Organization; биллинг, Organizations API, авторство политик — НЕ аккаунт для нагрузок)
├── Security OU
│   ├── Log Archive account       (неизменяемое хранилище CloudTrail/Config/VPC Flow Log — преимущественно запись)
│   └── Audit/Security account    (кросс-аккаунтное чтение для инструментов безопасности, GuardDuty/Security Hub delegated admin)
├── Infrastructure OU
│   ├── Network account           (хаб Transit Gateway, VPC для egress/инспекции, IPAM, правила Route 53 Resolver)
│   └── Shared Services account   (CI/CD runner'ы, реестры артефактов, общие DNS-зоны)
├── Workloads OU
│   ├── Production OU
│   │   ├── prod-app-a
│   │   └── prod-app-b
│   └── NonProduction OU
│       ├── dev
│       └── staging
├── Sandbox OU                    (индивидуальные/экспериментальные аккаунты, агрессивные SCP, лимит бюджета, часто авто-истекают)
├── Policy Staging OU             (тестировать новые SCP/RCP на canary-аккаунтах перед продвижением в Workloads)
└── Suspended OU                  (deny-all SCP; аккаунты, припаркованные перед закрытием)
```

| Аккаунт | Кто пишет | Кто читает | Ключевые контроли |
|---|---|---|---|
| **Management** | Платформенные админы (только break-glass) | Billing / FinOps | Нет нагрузок, MFA root, авторство SCP |
| **Log Archive** | Только сервисы доставки логов | Security (чтение), аудиторы | S3 Object Lock, bucket policy запрещает удаление, минимальный человеческий доступ |
| **Audit / Security** | Инструменты безопасности | Команда безопасности ежедневно | Delegated admin для GuardDuty, Security Hub, Inspector, Macie |
| **Network** | Сетевая команда через IaC | Аккаунты нагрузок через RAM-шары | TGW, общие подсети, пулы IPAM |
| **Shared Services** | Платформенная команда | Pipeline'ы нагрузок | CI runner'ы принимают роли деплоя в аккаунты нагрузок |

### Почему log archive и audit — отдельные аккаунты

- **Цель log archive** — неизменяемость. Источники могут писать; никто, включая администраторов
  нагрузок и в идеале администраторов audit, не может удалить или перезаписать (Object Lock + bucket
  policy + SCP).
- **Цель audit** — широкое чтение/запрос по аккаунтам, поэтому нужен частый ежедневный человеческий
  доступ и большая поверхность атаки.
- **Совмещение их** означает, что компрометация загруженных инструментов audit напрямую угрожает
  доказательствам, которые как раз должны пережить именно эту компрометацию.
- **Разделение их** сохраняет форензическую запись нетронутой, пока расследуется сам аккаунт audit.

**Подводный камень:** "Shared Services" стремится стать ящиком для мусора. Всё с правом записи в
prod-аккаунты (CI runner'ы) — по сути prod — дайте ему guardrails уровня prod или разделите по окружениям.

---

## Паттерны дизайна OU

> **Ключевая мысль:** проектируйте OU вокруг **политики**, не вокруг оргструктуры. OU существует,
> потому что набору аккаунтов нужен один и тот же набор SCP/RCP. Реорганизации тогда никогда не
> вынуждают перемещать аккаунты.

| Паттерн | Пример OU | Хорош для | Ломается, когда |
|---|---|---|---|
| **По окружению** | Prod / NonProd / Sandbox | Guardrails, специфичные для окружения (prod: никакого `ec2:*` вне одобренных регионов, никаких IAM-пользователей) | Бизнес-юнитам нужны разные режимы соответствия |
| **По бизнес-юниту** | Payments / Lending / Marketing | Отчётность chargeback | Guardrails тогда дублируются на каждую пару BU × env |
| **Гибрид (окружение под нагрузкой)** | Workloads/Prod, Workloads/NonProd | Большинство организаций | Вложенность глубже 3 уровней трудна для понимания |
| **По режиму соответствия** | Workloads/PCI, Workloads/Standard | Изоляция регулируемой области | — |

- **Policy Staging OU** — прикрепите новый SCP здесь сначала, переместите один canary-аккаунт,
  понаблюдайте за CloudTrail на `AccessDenied` неделю, затем прикрепите к реальному OU.
- **Exceptions OU** — избегайте. Исключения должны быть условиями (`aws:PrincipalArn`, теги) внутри
  политики, иначе OU исключений накапливает несвязанные аккаунты и теряет все guardrails.
- **Suspended OU** — deny-all SCP (кроме роли break-glass) для аккаунтов, ожидающих закрытия.

**Подводный камень:** перемещение аккаунта между OU меняет его эффективный набор SCP **немедленно**.
Перемещение из NonProd в Prod может мгновенно сломать работающую автоматизацию, которую позволял
NonProd (типы инстансов, регионы). Относитесь к перемещениям OU как к управляемым изменениям деплою.

---

## Механика вычисления SCP

SCP никогда не предоставляют разрешения — они ограничивают максимум, который может иметь любой
принципал в аккаунте, **включая root-пользователя аккаунта**. Действие разрешено только если:

```text
identity/resource policy разрешает
  И каждый уровень SCP от Root -> OU -> ... -> account разрешает это
  И ни один SCP ни на каком уровне явно не запрещает это
  И (то же для RCP на стороне ресурса, permissions boundaries, session policies)
```

- **Явный Deny где угодно побеждает** — Deny в корневом OU нельзя отменить ниже.
- **Allow должен существовать на каждом уровне** — Allow в SCP *пересекаются*, не объединяются. Если
  родительский OU аккаунта разрешает только `s3:*` и `ec2:*`, прикрепление `FullAWSAccess` к аккаунту
  ничего не меняет.
- **Наследование Deny** — операторы Deny наследуются каждым дочерним OU и аккаунтом.

### Стратегия deny-list vs allow-list

```text
Deny-list (обычная):                      Allow-list (строгая):
Root:   FullAWSAccess                     Root:   FullAWSAccess
OU:     FullAWSAccess + Deny X, Y         OU:     Allow s3:*, ec2:*, rds:*   (нет FullAWSAccess)
Acct:   FullAWSAccess                     Acct:   FullAWSAccess
Эффективно: всё кроме X, Y                Эффективно: только s3, ec2, rds
```

| | Deny-list | Allow-list |
|---|---|---|
| По умолчанию | `FullAWSAccess` остаётся прикреплён на каждом уровне | `FullAWSAccess` убран, явные Allow сервисов |
| Запуск нового сервиса AWS | Доступен немедленно | Заблокирован до добавления |
| Обслуживание | Низкое | Высокое — каждый новый сервис требует изменения политики |
| Подходит для | Большинства организаций | Сильно регулируемых, с малой поверхностью сервисов |

### Кого SCP не затрагивают

| Не затрагивается | Почему это важно |
|---|---|
| Принципалы management account | Guardrails не защищают самый мощный аккаунт |
| **Service-linked роли** | SCP не может остановить, например, SLR AWS Config от выполнения своей работы |
| Доступ по resource-based policy принципалов **вне** org | Это покрывают RCP |
| Сервисные принципалы AWS, действующие от вашего имени | Так же |

### Лимиты и язык

| Лимит | Значение |
|---|---|
| Макс. размер документа SCP | **10 240 символов** (пробелы считаются — минифицируйте) |
| SCP, прикреплённых на root/OU/account | **10** |
| Глубина вложенности OU | 5 уровней под корнем |
| Язык | С **2025-09** SCP поддерживают полный язык политик IAM (условия на Allow, `NotResource` и т.д.); до этого операторы Allow не могли нести условия |

### Паттерн ограничения региона

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyLeavingOrganization",
      "Effect": "Deny",
      "Action": ["organizations:LeaveOrganization"],
      "Resource": "*"
    },
    {
      "Sid": "DenyRegionsOutsideApproved",
      "Effect": "Deny",
      "NotAction": [
        "iam:*", "organizations:*", "sts:*", "support:*", "account:*",
        "cloudfront:*", "route53:*", "route53domains:*", "waf:*", "wafv2:*", "shield:*",
        "globalaccelerator:*", "budgets:*", "ce:*", "cur:*", "health:*", "trustedadvisor:*",
        "s3:ListAllMyBuckets", "s3:GetAccountPublicAccessBlock", "ec2:DescribeRegions"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:RequestedRegion": ["eu-west-1", "eu-central-1"] },
        "ArnNotLike": { "aws:PrincipalArn": ["arn:aws:iam::*:role/BreakGlassAdmin"] }
      }
    }
  ]
}
```

- **`NotAction` + Deny** — запрещает всё *кроме* глобальных сервисов, когда запрос нацелен на
  неодобренный регион. Список исключений должен покрывать глобальные сервисы, чей control plane
  живёт в `us-east-1` (IAM, CloudFront, Route 53, WAF для CloudFront, Organizations).
- **Исключение `aws:PrincipalArn`** — сохраняет работоспособность роли break-glass; избегайте
  исключения целых аккаунтов.
- **Альтернатива Control Tower** — настройка landing zone "Region deny" реализует ту же идею.

**Подводный камень:** недостаточно специфичный список `NotAction` ломает вещи тихо — например,
сертификаты ACM для CloudFront должны быть в `us-east-1`; запретите там `acm:*`, и каждый деплой
CloudFront упадёт с общим `AccessDenied`. Всегда делайте canary региональных SCP в Policy Staging OU.

---

## Resource Control Policies и периметр данных

SCP ограничивают **ваших принципалов**. Они не могут остановить **внешнего** принципала от
использования слишком разрешительной bucket policy в вашем аккаунте. RCP (с 2024-11) закрывают этот
пробел со стороны ресурса.

| Периметр | Вопрос | Контроль | Ключевое условие |
|---|---|---|---|
| **Identity** | Только мои принципалы могут получить доступ к моим ресурсам | RCP | `aws:PrincipalOrgID` |
| **Resource** | Мои принципалы могут получить доступ только к моим ресурсам | SCP | `aws:ResourceOrgID` |
| **Network** | Доступ только из ожидаемых сетей | RCP / SCP / endpoint policy | `aws:SourceVpce`, `aws:SourceVpc`, `aws:SourceIp` |

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "EnforceOrgIdentities",
    "Effect": "Deny",
    "Principal": "*",
    "Action": ["s3:*", "sqs:*", "kms:*", "secretsmanager:*", "sts:AssumeRole"],
    "Resource": "*",
    "Condition": {
      "StringNotEqualsIfExists": { "aws:PrincipalOrgID": "o-abc123" },
      "BoolIfExists": { "aws:PrincipalIsAWSService": "false" }
    }
  }]
}
```

- **Форма RCP** — `Effect` должен быть `Deny`, `Principal` должен быть `"*"`.
- **Поддерживаемые сервисы** — запущено с S3, STS, KMS, SQS и Secrets Manager; AWS добавляет сервисы,
  проверяйте актуальный список перед тем, как полагаться на покрытие.
- **`PrincipalIsAWSService`** — освобождает сервисные принципалы (CloudTrail, пишущий в S3, и т.д.),
  не являющиеся членами вашей org.
- **Сторонние интеграции** — вендорам, читающим ваши бакеты, нужно явное исключение (список
  `aws:PrincipalAccount`), иначе RCP ломает их в первый же день.

**Подводный камень:** RCP, как и SCP, не применяются к ресурсам management account. Бакет там —
вне периметра — ещё одна причина держать его пустым.

---

## Разобранный пример: SCP блокирует легитимное действие

**Сценарий:** инженер платформы в `prod-app-a` запускает `ec2:RunInstances` с `iam:PassRole` и
получает `AccessDenied`. Роль инженера имеет identity-политику, разрешающую оба действия, без условий.

1. **Не начинайте с identity-политики** — она уже подтверждена как разрешающая. Идите к первоисточнику:
   `errorCode`/`errorMessage` CloudTrail для запрещённого вызова.

   ```bash
   aws cloudtrail lookup-events \
     --lookup-attributes AttributeKey=EventName,AttributeValue=RunInstances \
     --max-results 5 \
     --query 'Events[].CloudTrailEvent' --output text | jq '{errorCode, errorMessage}'
   ```

2. **Читайте формулировку сообщения** — она различает уровень:

   | Фрагмент сообщения | Запрещающий уровень |
   |---|---|
   | `with an explicit deny in a service control policy` | Явный Deny в SCP |
   | `because no service control policy allows` | Неявный deny SCP (пробел в allow-list) |
   | `with an explicit deny in a resource control policy` | RCP |
   | `with an explicit deny in an identity-based policy` | Identity-политика |
   | `because no identity-based policy allows` | Отсутствует Allow в identity |
   | `with an explicit deny in a permissions boundary` | Boundary |

   Формат зависит от сервиса; большинство сервисов включают тип политики, а некоторые теперь включают
   ARN политики. EC2 часто возвращает закодированное сообщение — декодируйте его:

   ```bash
   aws sts decode-authorization-message --encoded-message "$MSG" --query DecodedMessage --output text | jq .
   ```

3. **Перечислите применимые SCP** вверх по иерархии (account → Production OU → Workloads OU → root):

   ```bash
   aws organizations list-parents --child-id 333333333333
   aws organizations list-policies-for-target --target-id 333333333333 --filter SERVICE_CONTROL_POLICY
   aws organizations list-policies-for-target --target-id ou-ab12-prod0001 --filter SERVICE_CONTROL_POLICY
   aws organizations describe-policy --policy-id p-abcd1234 --query Policy.Content --output text | jq .
   ```

4. **Найдите виновника** — SCP Production OU ограничивает типы инстансов после прошлого инцидента со
   случайно запущенным GPU-инстансом. Вызов запросил более новый тип (`m7i.xlarge`), ещё не
   находящийся в списке:

   ```json
   {
     "Effect": "Deny",
     "Action": "ec2:RunInstances",
     "Resource": "arn:aws:ec2:*:*:instance/*",
     "Condition": {
       "StringNotEquals": { "ec2:InstanceType": ["t3.micro", "t3.small", "m6i.large", "m6i.xlarge"] }
     }
   }
   ```

5. **Устраните проблему на правильном уровне** — никакое изменение внутри аккаунта (роль, boundary,
   политика) не может исправить потолок SCP. Либо команда платформы/безопасности добавляет тип в SCP
   OU (изменение management-аккаунта, canary через Policy Staging OU), либо нагрузка использует
   одобренный тип. Совпадение по шаблону (`StringNotLike` с `m6i.*`, `m7i.*`) стареет лучше, чем
   точные имена.

> **Ключевая мысль:** всё расследование сворачивается до одного поиска CloudTrail, если ответчик
> сначала читает формулировку ошибки. IAM policy simulator покрывает SCP только частично (нет RCP,
> ограниченный контекст запроса), поэтому это неправильный первый инструмент для данного класса отказа.

**Подводный камень:** CloudTrail `lookup-events` покрывает management-события за 90 дней только в
**вызывающем аккаунте и регионе**. Для org-wide поиска запрашивайте org trail в аккаунте log-archive
(Athena или CloudTrail Lake, если он уже используется — с 31.05.2026 закрыт для новых клиентов).

---

## Механика кросс-аккаунтного assume role

Каждый кросс-аккаунтный путь (audit читает нагрузки, CI деплоит в prod) использует одно и то же
двустороннее рукопожатие:

```text
Вызывающий аккаунт 222222222222                  Целевой аккаунт 333333333333
+-------------------------------+               +--------------------------------------+
| role/SecurityAuditRole        |  sts:Assume   | role/AuditReadOnly                   |
| identity policy:              |  Role ------> | trust policy: Principal = caller ARN |
|   Allow sts:AssumeRole on     |               | permissions policy: ReadOnlyAccess   |
|   arn:...:333...:role/Audit*  |               +--------------------------------------+
+-------------------------------+
Обе стороны должны разрешать. Плюс: SCP вызывающего должны разрешать sts:AssumeRole; RCP целевого (sts) должны разрешать.
```

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::222222222222:role/SecurityAuditRole" },
    "Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
    "Condition": {
      "StringEquals": { "aws:PrincipalOrgID": "o-abc123" }
    }
  }]
}
```

| Форма trust-принципала | Кто может сделать assume | Использование |
|---|---|---|
| Конкретный ARN роли | Только эта роль | По умолчанию для внутреннего кросс-аккаунтного |
| `arn:aws:iam::222222222222:root` | **Любой** принципал в 222…, чья identity-политика разрешает `sts:AssumeRole` на эту роль | Делегирование решения админам вызывающего аккаунта |
| `"AWS": "*"` + условие `aws:PrincipalOrgID` | Любой принципал в org | Org-wide роли чтения; сочетать с паттерном `aws:PrincipalArn` |
| Сервисный принципал (`ec2.amazonaws.com`) | Этот сервис | Instance profiles, роли выполнения Lambda |

- **`sts:ExternalId`** — защита от confused deputy для **сторонних** SaaS, делающих assume в ваш
  аккаунт. Внутренние org-роли ничего от этого не получают; используйте `aws:PrincipalOrgID`/`aws:PrincipalArn`.
- **Цепочка ролей** — assume роли из сессии уже assumed-роли ограничивает новую сессию до **1 часа**,
  что бы ни говорил `MaxSessionDuration`. CI-задачи, которые цепляют и работают дольше, падают
  посреди деплоя.
- **Session tags / source identity** — пропагируют, кем был человек (`sts:SetSourceIdentity`), так
  что CloudTrail в целевом аккаунте показывает исходную идентичность, а не только роль.
- **Trust-политики, ссылающиеся на удалённую роль** — ARN заменяется уникальным ID роли (`AROA...`);
  пересоздание роли с тем же именем **не** восстанавливает доверие.

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::333333333333:role/AuditReadOnly \
  --role-session-name audit-$(whoami) \
  --source-identity "$(whoami)" \
  --duration-seconds 3600
```

**Подводный камень:** trust-политика, называющая корень аккаунта (`arn:aws:iam::222222222222:root`),
тихо предоставляет возможность assume любой достаточно привилегированной идентичности в этом
аккаунте — включая добавленные позже для несвязанных целей. Это "работает" в тестировании, потому что
предполагаемая роль может сделать assume, что маскирует избыточное предоставление доступа. Это одна
из самых частых находок кросс-аккаунтного аудита.

---

## Человеческая идентификация: IAM Identity Center и доступ root

| Механизм | Что делает | Примечания |
|---|---|---|
| **IAM Identity Center** | Федерирует IdP (Entra ID, Okta) через SAML + SCIM | Org-инстанс живёт в management или delegated admin аккаунте |
| **Permission set** | Шаблон политик | Материализуется как роль `AWSReservedSSO_<Name>_<hash>` в каждом назначенном аккаунте |
| **Assignment** | Группа × permission set × аккаунт | Делайте назначения по группе, никогда по пользователю |
| **ABAC** | Атрибуты IdP становятся session tags (`aws:PrincipalTag/team`) | Позволяет одному permission set покрывать много команд |
| **Централизованный root-доступ** (с 2024-11) | Убрать root-учётные данные member-аккаунта; выполнять привилегированные root-задачи через `sts:AssumeRoot` из management/delegated аккаунта | Убирает необходимость хранить root-пароли + MFA на каждый аккаунт |

```bash
aws iam enable-organizations-root-credentials-management
aws iam enable-organizations-root-sessions
aws iam list-organizations-features
```

- **Break-glass** — как минимум два IAM-пользователя или роли в management account (или выделенном
  аккаунте) с аппаратным MFA, оповещением на каждое использование, независимо от IdP. Если Entra ID /
  Okta упали, Identity Center упал для людей. См.
  [identity-provider-outage-blast-radius.deep-dive.md](../../18-identity-access/deep-dives/identity-provider-outage-blast-radius.deep-dive.md).
- **Никаких IAM-пользователей в аккаунтах нагрузок** — обеспечьте через SCP, запрещающий
  `iam:CreateUser` и `iam:CreateAccessKey`, кроме исключённой автоматизационной роли.

**Подводный камень:** роли `AWSReservedSSO_*` пересоздаются с **новым случайным суффиксом**, если
permission set удалён и провижинен заново. Resource-политики и политики ключей KMS, зафиксировавшие
точный ARN роли, ломаются; ссылайтесь на них через `aws:PrincipalArn` + `ArnLike` на
`arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_Admin_*`.

---

## Централизованное логирование и сервисы безопасности

```text
Member-аккаунты (все регионы)
   | CloudTrail (org trail)      AWS Config (recorder)      VPC Flow Logs     находки GuardDuty
   v                              v                          v                 v
Log Archive account                                                       Audit account
  s3://org-cloudtrail-<id>  (Object Lock, политика deny-delete, KMS)         GuardDuty / Security Hub
  s3://org-config-<id>                                                       delegated admin,
  s3://org-flowlogs-<id>                                                     Config aggregator,
                                                                             Athena над бакетами логов (только чтение)
```

| Сервис | Org-механизм | Расположение администрирования |
|---|---|---|
| CloudTrail | Org trail из management (или delegated admin) | Доставка в log archive |
| AWS Config | Recorder в каждом аккаунте/регионе; aggregator | Audit account |
| GuardDuty | Delegated admin + авто-включение для новых аккаунтов | Audit account |
| Security Hub | Delegated admin + центральная конфигурация | Audit account |
| IAM Access Analyzer | Organization-zone analyzer | Audit account |
| Firewall Manager | Delegated admin | Network или security account |

### Усиление bucket'а логов

```json
{
  "Sid": "DenyDeleteAndPolicyChange",
  "Effect": "Deny",
  "Principal": "*",
  "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:PutBucketPolicy",
             "s3:PutLifecycleConfiguration", "s3:PutBucketObjectLockConfiguration"],
  "Resource": ["arn:aws:s3:::org-cloudtrail-111111111111", "arn:aws:s3:::org-cloudtrail-111111111111/*"],
  "Condition": { "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::111111111111:role/LogArchiveBreakGlass" } }
}
```

- **Object Lock в compliance-режиме** — никто, включая root, не может удалить до окончания retention.
  Выбирайте retention тщательно: его нельзя сократить. Длина retention — решение по соответствию —
  подтвердите с Legal/Compliance.
- **KMS-ключ для логов** — политика ключа в log archive; аккаунты нагрузок не должны иметь возможности
  отключить его.

### Разобранные цифры: data events CloudTrail

| Пункт | Значение |
|---|---|
| Management-события, первая копия на аккаунт/регион | Бесплатно |
| Data events (S3 object-level, Lambda invoke) | ~USD 0.10 за 100 000 событий (прайс-лист, проверьте регион) |
| Загруженное озеро данных: 2 000 000 000 S3 GET/PUT в месяц | 2 000 000 000 / 100 000 × 0.10 = **USD 2 000 / месяц** |
| То же с продвинутыми event selectors, ограниченными `PutObject`/`DeleteObject` на 3 чувствительных бакетах (~5% объёма) | **~USD 100 / месяц** |

**Подводный камень:** второй org trail или trail на аккаунт дублируют management-события, и только
первая копия бесплатна. Несколько trail'ов, созданных разными командами, — классическая тихая строка
затрат.

---

## Сетевой аккаунт и планирование IP-адресов

- **VPC IPAM** — центральные пулы, delegated admin в сетевом аккаунте, выделяет неперекрывающиеся
  CIDR аккаунтам по запросу; перекрытия — единственная сетевая ошибка, вокруг которой TGW и peering
  не могут маршрутизировать.
- **RAM-шаринг** — сетевой аккаунт расшаривает TGW, правила Resolver, списки префиксов и (VPC
  sharing) **подсети** в аккаунты нагрузок. Участники запускают ресурсы в подсети, которой не владеют.
- **Выберите одну модель на OU** — VPC-на-аккаунт (с TGW attachment) или общие VPC (подсети,
  расшаренные на много аккаунтов). Смешивание обеих удваивает ментальную модель маршрутизации.

### Разобранный пример: разрезание 10.0.0.0/8

```text
10.0.0.0/8      супернет организации (16 777 216 адресов)
├── 10.0.0.0/12   регион eu-west-1   (1 048 576)
│   ├── 10.0.0.0/14   prod             (262 144)  -> 64 VPC по /20
│   ├── 10.4.0.0/14   nonprod          (262 144)
│   ├── 10.8.0.0/14   shared/network
│   └── 10.12.0.0/14  резерв
├── 10.16.0.0/12  регион eu-central-1
└── ...           всего 16 блоков региона по /12

Один VPC /20 (4 096 адресов), 3 AZ:
  private  3 × /22  = 3 072   (нагрузки, 1 019 используемых каждая после 5 зарезервированных)
  public   3 × /24  =   768   (только ALB/NAT)
  tgw      3 × /28  =    48   (ENI подключения TGW)
  запас             =   208
```

| Решение | Рекомендация |
|---|---|
| Размер VPC | `/20`–`/19` для типичных нагрузок; EKS с VPC CNI потребляет один IP на под |
| Поды EKS | Вторичный CIDR из `100.64.0.0/10` для подов (не маршрутизируется вне VPC) |
| Блоки регионов | Агрегируйте на регион, чтобы маршруты peering TGW были по одному summary каждый |
| Резерв | Держите ≥ 25% нераспределённым на регион для приобретений и новых окружений |

```bash
aws ec2 describe-ipam-pools --query 'IpamPools[].{id:IpamPoolId,cidr:Locale,desc:Description}'
aws ec2 get-ipam-pool-allocations --ipam-pool-id ipam-pool-0abc
aws ram get-resource-shares --resource-owner SELF
```

**Подводный камень:** VPC по умолчанию в каждом регионе каждого выданного аккаунта использует
`172.31.0.0/16` — один и тот же диапазон везде. Удаляйте их в базовой линии выдачи, иначе кто-нибудь
однажды состыкует (peer) два из них и обнаружит перекрытие.

---

## Pipeline выдачи аккаунтов

```text
 Git MR (запрос аккаунта)
         |
         v
 [1] Валидация: имя/email уникальны, OU существует, присутствует тег cost center
         |
         v
 [2] Создание аккаунта  -> organizations:CreateAccount (асинхронно, возвращает ID запроса car-...)
         |
         v
 [3] Запись: перемещение в OU, запись в Control Tower, унаследованные SCP/RCP
         |
         v
 [4] Глобальная базовая линия: удаление VPC по умолчанию, политика паролей IAM, S3 account BPA,
     шифрование по умолчанию EBS, IMDSv2 по умолчанию, Access Analyzer, бюджеты + алерты
         |
         v
 [5] Базовая линия безопасности: GuardDuty/Security Hub/Config авто-включены через delegated admin
         |
         v
 [6] Сеть: выделение IPAM, VPC или расшаривание подсети RAM, подключение TGW + ассоциация route table
         |
         v
 [7] Доступ: назначения групп Identity Center, роль CI-деплоя, доверяющая Shared Services
         |
         v
 [8] Передача: ID аккаунта + ARN ролей опубликованы в реестр / parameter store
```

### Запрос аккаунта AFT

```hcl
module "prod_app_c" {
  source = "./modules/aft-account-request"

  control_tower_parameters = {
    AccountEmail              = "aws+prod-app-c@example.com"
    AccountName               = "prod-app-c"
    ManagedOrganizationalUnit = "Production (ou-ab12-prod0001)"
    SSOUserEmail              = "platform-admins@example.com"
    SSOUserFirstName          = "Platform"
    SSOUserLastName           = "Admins"
  }

  account_tags = {
    "cost-center" = "1234"
    "environment" = "prod"
  }

  change_management_parameters = {
    change_requested_by = "platform-team"
    change_reason       = "new payments workload"
  }

  custom_fields = {
    vpc_size = "20"
  }

  account_customizations_name = "prod-baseline"
}
```

### Прямой путь через Organizations

```bash
aws organizations create-account \
  --email aws+prod-app-c@example.com \
  --account-name prod-app-c \
  --role-name OrganizationAccountAccessRole \
  --iam-user-access-to-billing DENY

aws organizations describe-create-account-status --create-account-request-id car-0123456789abcdef
aws organizations move-account --account-id 444444444444 \
  --source-parent-id r-ab12 --destination-parent-id ou-ab12-prod0001
```

| Факт жизненного цикла | Значение / поведение |
|---|---|
| Email аккаунта | Должен быть глобально уникален по всему AWS; plus-адресация работает, если почтовая система её поддерживает |
| `OrganizationAccountAccessRole` | `AdministratorAccess`, доверяет корню management account — ограничьте или замените после базовой линии |
| Закрытие аккаунта | Входит в **90-дневный период после закрытия** (можно переоткрыть через Support), затем навсегда |
| Скорость закрытия | Ограничена на скользящие 30 дней (процент member-аккаунтов) — массовая очистка sandbox должна быть размерена по темпу |
| Удаление аккаунта из org | Требует, чтобы у аккаунта был собственный способ оплаты и автономная информация о регистрации |

**Подводный камень:** `create-account` — асинхронен и может упасть спустя минуты (email занят,
квота). Pipeline, который не опрашивает `describe-create-account-status` до `SUCCEEDED`, попытается
накладывать базовую линию на ID аккаунта, которого ещё не существует.

---

## Режимы сбоев и отладка

| Симптом | Вероятная причина | Проверка |
|---|---|---|
| `AccessDenied ... explicit deny in a service control policy` | SCP на каком-то уровне иерархии | `list-parents` + `list-policies-for-target` на каждом уровне |
| `AccessDenied ... no service control policy allows` | В стратегии allow-list отсутствует сервис | Поиск OU без `FullAWSAccess` |
| Вызовы CloudFront/ACM/IAM падают после региональной SCP | Глобальный сервис отсутствует в `NotAction` | CloudTrail `awsRegion` = `us-east-1` на упавшем вызове |
| Внешний вендор внезапно не может читать бакет | Новая RCP, обеспечивающая `aws:PrincipalOrgID` | CloudTrail `errorMessage` называет resource control policy |
| Control Tower показывает drift landing zone | Аккаунт перемещён вне CT, SCP CT отредактирован, OU удалён | Баннер drift в консоли Control Tower; re-register OU |
| У нового аккаунта отсутствует GuardDuty | Авто-включение не включено, или аккаунт присоединился по приглашению до настройки | `aws guardduty list-members` в delegated admin |
| CI-деплой падает спустя ~60 мин | Потолок 1 час у цепочки ролей | Цепочка событий `AssumeRole` в CloudTrail; используйте прямую роль с более долгим `MaxSessionDuration` |
| Кросс-аккаунтный доступ сломан после пересоздания роли | Trust-политика хранит старый уникальный ID `AROA...` | `aws iam get-role --query Role.AssumeRolePolicyDocument` в целевом |
| В org trail пробелы для одного аккаунта | Аккаунт приостановлен / покинул org / регион trail исключён | `aws cloudtrail get-trail-status`; S3-префикс `AWSLogs/o-abc123/<acct>/` |
| Дублирующиеся начисления CloudTrail | Trail'ы на аккаунт наряду с org trail | `aws cloudtrail describe-trails --include-shadow-trails` на аккаунт |

```bash
# Эффективный набор SCP для одного аккаунта, проход по иерархии вверх до корня
target=333333333333
while :; do
  echo "== $target"
  aws organizations list-policies-for-target --target-id "$target" \
    --filter SERVICE_CONTROL_POLICY --query 'Policies[].Name' --output text
  case "$target" in r-*) break;; esac
  target=$(aws organizations list-parents --child-id "$target" --query 'Parents[0].Id' --output text)
done
```

**Подводный камень:** изменения SCP и RCP в конечном счёте консистентны — дайте короткую задержку
распространения, прежде чем заключить, что изменение политики "не сработало". Немедленный повтор
попытки и затем повторное редактирование — именно так накапливаются конфликтующие полуизменения.

---

## Крайние случаи

- **Приглашённые аккаунты** — аккаунты, присоединившиеся по приглашению, не имеют
  `OrganizationAccountAccessRole`; создайте его вручную, прежде чем автоматизация сможет до них достать.
- **Service-linked роли** — невосприимчивы к SCP; SCP "deny all Config changes" не останавливает SLR
  Config. Защищайте конфигурацию через SCP на API *человека/CI* вместо этого.
- **`aws:RequestedRegion` для глобальных сервисов** — глобальный эндпоинт IAM, Organizations, STS
  сообщает `us-east-1`; региональные эндпоинты STS сообщают свой собственный регион.
- **Приостановленные аккаунты** — закрытие аккаунта не удаляет ресурсы немедленно; биллинг
  останавливается, но данные остаются в течение периода после закрытия.
- **Перемещение аккаунтов между org** — покинуть старую org, принять приглашение в новую; SCP,
  RAM-шары, delegated admin и назначения Identity Center все отваливаются, и расшаренные через RAM
  подсети исчезают из-под работающих инстансов.
- **Удаление delegated admin** — дерегистрация delegated admin для GuardDuty или Security Hub
  отсоединяет member-аккаунты; история находок в старом админе не мигрируется.
- **Обеспечение tag policy** — обеспечивается только для перечисленных типов ресурсов; "соответствующий"
  отчёт не означает, что нетегированных ресурсов не существует.

**Подводный камень:** аккаунт, покидающий org, теряет каждый SCP мгновенно —
`organizations:LeaveOrganization` должен быть запрещён на корне, иначе скомпрометированный админ
аккаунта может убрать свои собственные guardrails.

---

## Вопросы для собеседования / повторения

1. Почему аккаунт AWS, а не VPC или IAM, — первичная граница изоляции? Назовите три вещи, которые
   разделяются внутри аккаунта и разделены между аккаунтами.
2. У OU есть SCP, разрешающий только `s3:*` и `ec2:*`. У аккаунта под ним есть `FullAWSAccess`.
   Может ли принципал в аккаунте вызвать `rds:CreateDBInstance`? Почему?
3. Какие принципалы и роли никогда не затрагиваются SCP, и какой риск создаёт каждый?
4. Сравните SCP и RCP. Какая из них останавливает внешний аккаунт от чтения бакета, чья политика
   разрешает `"Principal": "*"`?
5. Напишите условие, которое заставляет trust-политику принимать любую роль в вашей org, но ничего
   снаружи. Когда `sts:ExternalId` — правильный инструмент вместо этого?
6. CI-pipeline делает assume `DeployRole` в Shared Services, затем цепляется в `prod` и падает
   ровно через час. Объясните и исправьте.
7. Почему разделять Log Archive и Audit? Какие контроли делают бакет логов неизменяемым доказательством
   против администратора?
8. Пройдите через отладку `AccessDenied` на `RunInstances`, когда identity-политика — `*:*`. Какая
   у вас первая команда, и какую формулировку вы ищете?
9. Что ломается, если вы деплоите региональную ограничивающую SCP, исключив только `iam:*` и `sts:*`?
10. Спроектируйте IP-план для 4 регионов × 3 окружения с EKS. Откуда берутся IP подов?
11. Что делает выдача аккаунта такого, чего не делает `create-account` сам по себе? Перечислите шаги
    базовой линии.
12. Что происходит с guardrails аккаунта, расшаренными через RAM подсетями и доступом Identity Center,
    когда он перемещается в другую организацию?
13. Когда бы вы выбрали стратегию allow-list SCP вместо deny-list, и какова операционная цена?
14. Что меняет централизованное управление root-доступом по сравнению с хранением root-учётных
    данных на каждый аккаунт?
