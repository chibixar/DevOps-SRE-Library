# AWS

## Оглавление
- [Структура аккаунтов и Landing Zone](#структура-аккаунтов-и-landing-zone)
- [IAM](#iam)
- [Сетевая инфраструктура VPC](#сетевая-инфраструктура-vpc)
- [Продвинутая сеть: TGW, PrivateLink, гибридные подключения](#продвинутая-сеть-tgw-privatelink-гибридные-подключения)
- [EC2](#ec2)
- [EBS и Instance Storage](#ebs-и-instance-storage)
- [Elastic Load Balancing](#elastic-load-balancing)
- [Auto Scaling](#auto-scaling)
- [S3](#s3)
- [RDS и Aurora](#rds-и-aurora)
- [DynamoDB](#dynamodb)
- [Lambda](#lambda)
- [Контейнеры: ECS, EKS, Fargate](#контейнеры-ecs-eks-fargate)
- [CloudFront](#cloudfront)
- [Route 53](#route-53)
- [Messaging: SQS, SNS, EventBridge, Kinesis](#messaging-sqs-sns-eventbridge-kinesis)
- [Observability: CloudWatch, X-Ray, CloudTrail, Config](#observability-cloudwatch-x-ray-cloudtrail-config)
- [KMS и секреты](#kms-и-секреты)
- [Disaster Recovery](#disaster-recovery)
- [Well-Architected Framework](#well-architected-framework)
- [Рычаги оптимизации затрат](#рычаги-оптимизации-затрат)
- [Квоты и лимиты сервисов](#квоты-и-лимиты-сервисов)
- [Типичные паттерны production-сбоев](#типичные-паттерны-production-сбоев)

---

## Структура аккаунтов и Landing Zone

Полное рассмотрение: `deep-dives/multi-account-landing-zone-design.deep-dive.md`

- **AWS Organizations** — множество аккаунтов под одним плательщиком (management-аккаунт); консолидированный биллинг, наследование политик вниз по дереву OU.
- **Аккаунт = жёсткая граница blast-radius** — IAM, квоты, биллинг и большинство лимитов ресурсов задаются per account; разделяйте по окружению и по workload'у.
- **Landing zone** — готовый baseline, который наследует каждый новый аккаунт: архив логов, инструменты аудита/безопасности, сеть, SSO, guardrails.
- **Control Tower** — управляемая AWS landing zone: настраивает OU, Account Factory (выдачу аккаунтов), превентивные (SCP) и детективные (Config) контроли.

```
Management account (billing, Organizations, nothing else runs here)
├── OU: Security
│   ├── log-archive      (org CloudTrail, Config, VPC Flow Logs — immutable)
│   └── audit            (GuardDuty / Security Hub delegated admin, break-glass read)
├── OU: Infrastructure
│   ├── network          (TGW, egress VPC, Route 53 Resolver, DX)
│   └── shared-services  (CI runners, artifact registry, monitoring account)
├── OU: Workloads
│   ├── OU: Prod         (prod-app-a, prod-app-b)
│   └── OU: NonProd      (dev, staging)
├── OU: Sandbox          (personal accounts, budget-capped, auto-nuked)
└── OU: Suspended        (closed / quarantined accounts, deny-all SCP)
```

### Типы политик организации

| Политика | Применяется к | Эффект |
|---|---|---|
| SCP (Service Control Policy) | IAM-принципалы в аккаунтах-участниках (вкл. account root) | Ограничивает максимальные разрешения — никогда не даёт |
| RCP (Resource Control Policy) | Ресурсы в аккаунтах-участниках (S3, KMS, STS, SQS, Secrets Manager, DynamoDB, ECR и другие поддерживаемые сервисы) | Ограничивает, что любой принципал (в т.ч. внешний) может делать с вашими ресурсами |
| Декларативные политики | Конфигурация сервиса (например, блокировка публичного шаринга AMI, IMDSv2 по умолчанию) | Принудительно задаёт настройку независимо от API-вызовов |
| Политики тегов | Теги ресурсов | Стандартизирует ключи/значения тегов; репортит несоответствия |
| Политики резервного копирования | Планы AWS Backup | Org-wide планы бэкапа, прикреплённые по OU |

### Механика SCP

- **Наследование** — эффективное разрешение = пересечение всех SCP от корня → цепочка OU → аккаунт; один отсутствующий Allow где-либо блокирует действие.
- **Management-аккаунт** — SCP никогда не применяются к нему; держите workload'ы вне него.
- **Service-linked роли** — не ограничиваются SCP.
- **По умолчанию** — `FullAWSAccess` прикреплена везде; стратегия deny-list (добавление Deny-утверждений) — обычный паттерн вместо allow-list.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyOutsideApprovedRegions",
    "Effect": "Deny",
    "NotAction": ["iam:*", "sts:*", "organizations:*", "route53:*", "cloudfront:*", "support:*"],
    "Resource": "*",
    "Condition": { "StringNotEquals": { "aws:RequestedRegion": ["eu-west-1", "ap-southeast-1"] } }
  }]
}
```

### Доступ между аккаунтами

- **Паттерн** — человек логинится через IAM Identity Center (SSO) → permission set → роль в целевом аккаунте; workload'ы используют `sts:AssumeRole` с trust-политикой, называющей точную исходную роль.
- **`ExternalId`** — требуется, когда третья сторона принимает роль в вашем аккаунте (защита от confused deputy).
- **`aws:PrincipalOrgID`** — условный ключ, позволяющий "любому принципалу в моей организации" действовать на resource-политиках без перечисления аккаунтов.

```bash
aws organizations list-policies-for-target --target-id <ou-or-account-id> --filter SERVICE_CONTROL_POLICY
aws organizations list-parents --child-id <account-id>          # walk up to the root
aws sts assume-role --role-arn arn:aws:iam::111122223333:role/Deploy --role-session-name ci --external-id <id>
```

> **Ключевая мысль:** `AccessDenied`, которую не объясняет ни одна identity-политика, обычно вызвана SCP — пройдите цепочку OU через `list-parents` и проверьте каждую прикреплённую политику; сообщение об ошибке часто называет "explicit deny in a service control policy".

**Подводный камень:** SCP ограничивают максимально возможные разрешения даже для account root user; они никогда не дают прав. Region-deny SCP должны делать исключения для глобальных сервисов (IAM, STS, Route 53, CloudFront, Organizations), иначе те ломаются неочевидным образом.

---

## IAM

Полное рассмотрение: `deep-dives/iam-policy-evaluation.deep-dive.md`

- **User** — долгоживущая идентичность с access key'ами; для людей используйте Identity Center вместо этого, для workload'ов — роли.
- **Group** — коллекция пользователей для прикрепления политик; не принципал.
- **Role** — принимаемая (assumable) идентичность, выдающая временные STS-креды; стандарт для workload'ов, межаккаунтного доступа и федерации.
- **Policy** — JSON-документ: `Effect`, `Action`, `Resource`, `Condition`, опционально `Principal` (только resource-политики).

| | IAM User | IAM Role |
|---|---|---|
| Креды | Долгоживущие access key | Временные, авторотируемые через STS (15 мин – 12 ч) |
| Предназначение | Редко — break-glass, legacy-системы | Workload'ы, межаккаунтный доступ, федеративная/SSO-идентичность |
| Принимается кем | Н/П (сама является идентичностью) | Пользователями, сервисами, федеративными идентичностями через `sts:AssumeRole*` |

### Типы политик

| Тип | Прикрепляется к | Даёт права? | Типичное использование |
|---|---|---|---|
| Identity-based (managed / inline) | User, group, role | Да | Обычные разрешения |
| Resource-based | Ресурс (S3-бакет, KMS-ключ, SQS-очередь, trust-политика роли) | Да, может называть внешних принципалов | Межаккаунтный доступ |
| Permissions boundary | User или role | Нет — ограничивает identity-политики | Делегированное самостоятельное создание ролей |
| Session policy | Передаётся при `AssumeRole` | Нет — ограничивает сессию | Сужение общей роли |
| SCP / RCP | Org, OU, account | Нет — ограничивает | Org guardrails |
| ACL (S3, legacy) | Bucket / object | Да | Отключить — использовать Object Ownership = BucketOwnerEnforced |

### Порядок вычисления

```
Request
  │
  ├─ Any explicit Deny in ANY applicable policy? ──────────── yes → DENY
  ├─ SCP / RCP chain allows it?                    ─────────── no  → DENY
  ├─ Resource-based policy allows it?  (same-account: may be enough on its own)
  ├─ Identity-based policy allows it?              ─────────── no (and no RBP allow) → DENY
  ├─ Permissions boundary allows it?               ─────────── no  → DENY
  ├─ Session policy allows it?                     ─────────── no  → DENY
  └─ ALLOW
```

| Сценарий | Что должно разрешать |
|---|---|
| В пределах одного аккаунта | Identity-политика ИЛИ resource-политика (boundaries/session policies всё равно ограничивают) |
| Между аккаунтами | Identity-политика в исходном аккаунте И resource-политика в целевом аккаунте |
| KMS-ключ | Key policy должна разрешать (напрямую или делегируя IAM-политикам аккаунта) — одной identity-политики никогда не достаточно |
| Принятие роли (role assumption) | Identity-политика вызывающего разрешает `sts:AssumeRole` И trust-политика роли называет вызывающего |

### Permissions boundaries

- **Назначение** — дать разработчикам создавать роли для своих собственных сервисов, не давая им возможности эскалировать выше потолка.
- **Паттерн** — давать `iam:CreateRole` только с условием `iam:PermissionsBoundary = arn:...:policy/DevBoundary`; boundary также запрещает удаление самой себя.
- **Эффективные разрешения** — пересечение identity-политики и boundary.

### Идентичность workload'а

| Механизм | Где | Как работает |
|---|---|---|
| EC2 instance profile | EC2 | Креды роли через IMDS по адресу `169.254.169.254` |
| ECS task role | ECS | Endpoint с кредами на задачу (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) |
| IRSA | EKS | Аннотация ServiceAccount → спроецированный OIDC-токен → `sts:AssumeRoleWithWebIdentity`; trust-политика закрепляет `sub = system:serviceaccount:<ns>:<sa>` |
| EKS Pod Identity | EKS | DaemonSet Pod Identity Agent + association API; trust-принципал `pods.eks.amazonaws.com`; без OIDC-провайдера на кластер |
| IAM Roles Anywhere | On-prem / другие облака | X.509-сертификат от доверенного CA обменивается на креды роли |
| OIDC-федерация | CI (GitLab, GitHub) | JWT, выпущенный CI → `AssumeRoleWithWebIdentity`; условие по claim проекта/ветки |

```json
{
  "Effect": "Allow",
  "Principal": { "Federated": "arn:aws:iam::111122223333:oidc-provider/oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": {
    "oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE:sub": "system:serviceaccount:payments:api",
    "oidc.eks.eu-west-1.amazonaws.com/id/EXAMPLE:aud": "sts.amazonaws.com"
  } }
}
```

### Ключи условий, которые стоит знать

| Ключ | Применение |
|---|---|
| `aws:PrincipalOrgID` | Разрешить любому в организации на resource-политике |
| `aws:SourceIp` / `aws:SourceVpce` / `aws:SourceVpc` | Ограничить по сетевому источнику (VPC-ключи работают только через endpoint'ы) |
| `aws:PrincipalTag/*`, `aws:ResourceTag/*` | ABAC — сопоставление тега принципала с тегом ресурса |
| `aws:SecureTransport` | Запретить non-TLS запросы (bucket-политики S3) |
| `aws:MultiFactorAuthPresent` | Требовать MFA для чувствительных действий |
| `aws:SourceArn` / `aws:SourceAccount` | Защита от confused deputy для service-принципалов |

### Отладка

```bash
aws sts get-caller-identity                                   # who am I actually
aws iam simulate-principal-policy --policy-source-arn <role-arn> \
  --action-names s3:GetObject --resource-arns arn:aws:s3:::my-bucket/key
aws accessanalyzer list-findings --analyzer-arn <arn>         # external / unused access
aws iam get-role --role-name MyRole --query 'Role.AssumeRolePolicyDocument'
```

- **Access Analyzer** — находит ресурсы, расшаренные за пределы зоны доверия, неиспользуемые роли/разрешения, и валидирует политики перед деплоем.
- **CloudTrail `errorCode=AccessDenied`** — авторитетная запись о том, какой вызов упал и какой ARN принципала использовался.

**Подводный камень:** `iam:PassRole` — классический вектор эскалации привилегий — любой, кто может передать привилегированную роль ресурсу, который он контролирует (EC2, Lambda, ECS task), может действовать от имени этой роли. Ограничивайте конкретными ARN ролей и добавляйте `iam:PassedToService`.

---

## Сетевая инфраструктура VPC

Полное рассмотрение: `deep-dives/vpc-routing-peering.deep-dive.md`

- **VPC** — региональная изолированная программно-определяемая сеть; первичный CIDR /16–/28 плюс вторичные CIDR.
- **Subnet** — диапазон в рамках AZ; AWS резервирует 5 IP на subnet (сеть, роутер, DNS, будущее, broadcast).
- **Публичная subnet** — таблица маршрутов содержит `0.0.0.0/0 → igw-*`; ничто другое не делает её публичной.

| Компонент | Назначение |
|---|---|
| Subnet | Диапазон IP в рамках AZ внутри VPC |
| Route table | Маршрутизация per-subnet; самое длинное совпадение префикса, маршрут `local` всегда побеждает для CIDR VPC |
| Internet Gateway (IGW) | Двунаправленный интернет для ресурсов с публичными IP; горизонтально масштабируется, без привязки к AZ |
| Egress-only IGW | Только исходящий IPv6 |
| NAT Gateway | Только исходящий IPv4-интернет для приватных subnet; ресурс per-AZ (или региональный в regional-режиме) |
| Security Group | Stateful firewall на уровне ENI |
| Network ACL | Stateless firewall на уровне subnet |
| VPC Peering | Маршрутизация 1:1 между VPC, нетранзитивная |
| Transit Gateway | Региональный hub-роутер, транзитивный |
| VPC Endpoint | Приватный доступ к сервисам AWS/PrivateLink |
| VPC Flow Logs | Метаданные accept/reject по каждому ENI, в CloudWatch Logs / S3 |

| | Публичная subnet | Приватная subnet |
|---|---|---|
| Маршрут к 0.0.0.0/0 | Internet Gateway | NAT Gateway (только исходящий) или отсутствует |
| Входящий доступ из интернета | Возможен (публичный IP + разрешение SG/NACL) | Напрямую невозможен |
| Типичные обитатели | Балансировщики нагрузки, NAT-шлюзы | Серверы приложений, базы данных, узлы EKS |

### Security Group vs NACL

|                | Security Group                                     | Network ACL                                     |
| -------------- | -------------------------------------------------- | ----------------------------------------------- |
| Область        | ENI (instance, под с SG-for-pods, endpoint, LB)    | Subnet                                          |
| Состояние      | Stateful — обратный трафик разрешается автоматически | Stateless — обратному трафику нужно явное правило |
| Правила        | Только Allow                                        | Allow и Deny                                    |
| Вычисление     | Проверяются все правила, любое совпадение разрешает | Пронумерованный порядок, побеждает первое совпадение |
| Ссылки         | CIDR, prefix list, другая SG                        | Только CIDR                                     |
| По умолчанию   | Deny на вход, allow всё на выход                    | NACL по умолчанию разрешает всё; кастомный NACL запрещает всё |
| Обратный трафик | Автоматически                                      | Нужно разрешить ephemeral-порты 1024–65535      |
| Типичное использование | Основной контроль                           | Грубый deny на уровне subnet (блокировка CIDR)  |

### NAT Gateway

- **На AZ** — развёртывайте по одному на AZ и маршрутизируйте приватные subnet каждой AZ на свой собственный NAT. Режим regional availability (с 11.2025) вместо этого сам расширяется по AZ: один NAT gateway, без public subnet, только публичная связность.
- **Масштаб** — базовая линия 5 Гбит/с, авто-масштабируется до 100 Гбит/с; ~55 000 одновременных соединений на уникальный пункт назначения (IP, порт, протокол).
- **Стоимость** — почасовая плюс за обработанный ГБ; трафик S3/DynamoDB через NAT — чистая трата при наличии Gateway endpoint.
- **`ErrorPortAllocation`** — метрика CloudWatch, срабатывающая при исчерпании лимита соединений к одному пункту назначения.

### VPC Endpoints

| | Gateway endpoint | Interface endpoint (PrivateLink) |
|---|---|---|
| Сервисы | Только S3, DynamoDB | Большинство сервисов AWS + партнёрские/собственные сервисы |
| Механизм | Маршрут prefix-list в таблице маршрутов | ENI с приватным IP в вашей subnet |
| Стоимость | Бесплатно | Почасовая за AZ + за ГБ |
| DNS | Публичный DNS сервиса не меняется | Приватный DNS переопределяет hostname сервиса |
| Доступен с on-prem / peered VPC | Нет | Да |
| Политика | Endpoint policy | Endpoint policy + SG на ENI |

```bash
aws ec2 describe-route-tables --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 describe-security-groups --group-ids sg-xxxx
aws ec2 describe-network-acls --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 describe-vpc-endpoints --filters Name=vpc-id,Values=vpc-xxxx
aws ec2 create-network-insights-path --source eni-a --destination eni-b --protocol tcp --destination-port 5432
```

> **Ключевая мысль:** отлаживайте связность по слоям, в обоих направлениях — таблица маршрутов → NACL вход и выход → SG → listener на цели. Reachability Analyzer отвечает на это одним вызовом; Flow Logs с `REJECT` говорят, что firewall отбросил трафик, отсутствие любой записи — что маршрутизация никогда не доставила его.

**Подводные камни:**
- VPC Peering нетранзитивен и не поддерживает перекрывающиеся CIDR или edge-to-edge маршрутизацию (нельзя использовать IGW/NAT/VPN пира).
- Единственный NAT Gateway на все AZ — это SPOF и счёт за межзональную передачу данных.
- Забытые обратные правила NACL для ephemeral-портов создают однонаправленные соединения, выглядящие как таймауты.

---

## Продвинутая сеть: TGW, PrivateLink, гибридные подключения

Полное рассмотрение: `deep-dives/aws-networking-advanced-tgw-privatelink.deep-dive.md`

### Transit Gateway

- **Что это** — региональный управляемый роутер; attachment'ы = VPC, VPN, Direct Connect Gateway, TGW peering, Connect (GRE/BGP для SD-WAN).
- **Association** — каждый attachment ассоциирован ровно с одной таблицей маршрутов TGW (определяет, какую таблицу он просматривает).
- **Propagation** — attachment анонсирует свои CIDR в одну или несколько таблиц маршрутов (определяет, кто может до него достучаться).
- **Сегментация** — отдельные таблицы маршрутов (prod, nonprod, shared) с выборочным propagation = изоляция без отдельных TGW.
- **Peering** — межрегиональный TGW peering требует статических маршрутов с обеих сторон; propagation через peering не работает.

```
             ┌──────────────────── TGW ─────────────────────┐
             │  RT-PROD      RT-NONPROD      RT-SHARED      │
  prod VPCs ─┤  assoc        —               propagates     │
  dev  VPCs ─┤  —            assoc           propagates     │
  shared   ──┤  propagates   propagates      assoc          │
  egress   ──┤  0/0 static   0/0 static      —              ├── IGW
             └──────────────────────────────────────────────┘
```

| | VPC Peering | Transit Gateway | PrivateLink |
|---|---|---|---|
| Топология | 1:1 mesh, нетранзитивный | Hub-and-spoke, транзитивный | Потребитель → один сервис |
| Перекрывающиеся CIDR | Не допускается | Не допускается | Допускается |
| Масштаб | N(N−1)/2 связей; болезненно свыше ~10 VPC | Тысячи attachment'ов | На сервис |
| Стоимость | Только передача данных (бесплатно в рамках одной AZ) | За час attachment'а + за обработанный ГБ | За час endpoint-AZ + за ГБ |
| Открывает | Весь VPC (фильтруется SG/NACL) | Весь VPC (фильтруется RT/SG) | Один сервис за NLB/GWLB |
| Использовать когда | Мало VPC, высокий объём, минимальная задержка | Много VPC, гибрид, центральный egress/инспекция | SaaS / общий сервис между аккаунтами, перекрывающиеся IP |

### Appliance mode

- **Проблема** — TGW выбирает AZ для каждого направления потока; stateful firewall'ы в инспекционном VPC видят только половину потока и отбрасывают его.
- **Решение** — включить `ApplianceModeSupport` на attachment'е инспекционного VPC, чтобы оба направления использовали одну и ту же AZ.

### PrivateLink

- **Провайдер** — внутренний NLB (или GWLB) → endpoint service → allow-list принципалов → опциональное приватное DNS-имя (верифицируется через TXT).
- **Потребитель** — interface endpoint в их VPC; трафик однонаправленный (инициирует потребитель).
- **Client IP** — провайдер видит IP NLB, если на target group NLB не включён Proxy Protocol v2.
- **Централизованные endpoint'ы** — один shared-services VPC размещает interface endpoint'ы; спицы резолвят их через Private Hosted Zones, ассоциированные между аккаунтами.

### Гибридная связность

| | Site-to-Site VPN | Direct Connect |
|---|---|---|
| Транспорт | IPsec через интернет | Выделенный / hosted оптический канал |
| Пропускная способность | 1.25 Гбит/с на стандартный туннель, до 5 Гбит/с у large-bandwidth туннелей (ECMP на TGW для агрегации) | Dedicated 1/10/100/400 Гбит/с; hosted 50 Мбит/с – 25 Гбит/с |
| Задержка | Переменная | Стабильная |
| Время настройки | Минуты | Недели |
| Шифрование | Да (IPsec) | По умолчанию нет — MACsec или VPN через DX |
| Типичная роль | Резервный путь, малые площадки | Основной путь для production-гибрида |

- **Стандартная топология** — два подключения DX в двух локациях DX + резервный VPN; BGP с AS-path prepending / local preference для управления направлением.
- **Лимит анонсируемых префиксов DX** — превышение сбрасывает BGP-сессию; суммируйте.

```bash
aws ec2 search-transit-gateway-routes --transit-gateway-route-table-id tgw-rtb-xxxx \
  --filters Name=type,Values=static,propagated
aws ec2 get-transit-gateway-route-table-associations --transit-gateway-route-table-id tgw-rtb-xxxx
aws ec2 describe-vpc-endpoint-service-configurations
aws directconnect describe-virtual-interfaces
```

**Подводный камень:** `0.0.0.0/0` в таблице маршрутов TGW ведёт к attachment'у, а не в интернет. Если в egress VPC нет обратного маршрута для CIDR спицы назад к TGW, SYN уходит, а SYN/ACK отбрасывается — всегда проверяйте оба направления.

---

## EC2

- **Именование типов инстансов** — `m7g.2xlarge` = семейство `m`, поколение `7`, атрибут `g` (Graviton), размер `2xlarge`.
- **Атрибуты** — `g` Graviton/ARM, `i` Intel, `a` AMD, `d` локальный NVMe, `n` расширенная сеть, `e` дополнительная память/хранилище, `z` высокая частота.

| Префикс семейства | Оптимизирован для |
|---|---|
| `t` (t3, t4g) | Burstable — базовый CPU + кредиты; дёшево для низкой средней нагрузки |
| `m` (m6i, m7g) | Общего назначения, ~4 ГиБ на vCPU |
| `c` (c6i, c7g) | Вычисления, ~2 ГиБ на vCPU |
| `r` (r6i, r7g), `x` | Память, ~8 ГиБ+ на vCPU |
| `i`, `d`, `im`, `is` | Хранилище — высокий IOPS, локальный NVMe |
| `g`, `p`, `inf`, `trn` | GPU / ML-ускорители |
| `hpc` | Плотно связанные HPC, сеть EFA |

### Варианты покупки

| Вариант | Скидка vs On-Demand | Обязательство | Прерываемый | Использовать для |
|---|---|---|---|---|
| On-Demand | 0% | Нет | Нет | Всплесковая, неизвестная, краткоживущая нагрузка |
| Compute Savings Plan | до ~66% | 1 или 3 года, расход в USD/час | Нет | Базовая нагрузка на EC2, Fargate, Lambda, любой регион/семейство |
| EC2 Instance Savings Plan | до ~72% | 1 или 3 года, одно семейство + регион | Нет | Стабильный парк на известном семействе |
| Reserved Instances | до ~72% | 1 или 3 года, атрибуты инстанса | Нет | Legacy; всё ещё используется для RDS, ElastiCache, OpenSearch, Redshift |
| Spot | до ~90% | Нет | Да, уведомление за 2 минуты | Stateless, batch, CI, диверсифицированные ASG |
| On-Demand Capacity Reservation | 0% (комбинировать с SP) | Нет, платите пока зарезервировано | Нет | Гарантия ёмкости в AZ (DR, запуски, дефицитные GPU) |
| Dedicated Host | Разная | Опционально | Нет | Лицензирование по сокетам/ядрам, compliance |

- **Savings Plans vs ёмкость** — SP и региональные RI дают скидку, а не ёмкость; только ODCR (или зональные RI) резервируют ёмкость.

### Nitro

- **Что это** — стек гипервизора AWS: сеть, EBS и управление выгружены на выделенные Nitro-карты; производительность, близкая к bare-metal.
- **Последствия** — EBS выглядит как NVMe-устройства (`/dev/nvme1n1`, а не `/dev/xvdf`); требуется драйвер ENA; доступны инстансы `.metal`.
- **Nitro Enclaves** — изолированная партиция VM без сети/хранилища для обработки секретов.

### Метаданные инстанса (IMDS)

| | IMDSv1 | IMDSv2 |
|---|---|---|
| Доступ | Обычный HTTP GET | PUT за токеном сессии, затем GET с заголовком токена |
| Подверженность SSRF | Кража кредов через любой подделанный запрос | Снижена (PUT + TTL + hop limit) |
| Hop limit | — | По умолчанию 1; установить 2 для контейнеров, которым нужен IMDS |
| Принудительно | — | `--http-tokens required` |

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,MetadataOptions.HttpTokens]' --output table
aws ec2 describe-instance-status --instance-ids i-xxxx       # system vs instance status checks
aws ec2 modify-instance-metadata-options --instance-id i-xxxx --http-tokens required --http-put-response-hop-limit 2
aws ssm start-session --target i-xxxx                         # shell без SSH-ключей или открытого порта 22
```

| Status check | Означает | Исправление |
|---|---|---|
| System status failed | Хост / гипервизор | Stop/start (переезд на новый хост); auto-recovery |
| Instance status failed | Гостевая ОС, ядро, сетевая конфигурация, заполненный диск | Ваша проблема — вывод консоли, скриншот, rescue volume |

**Подводный камень:** инстансы семейства `t` замедляются до базового уровня после исчерпания CPU-кредитов — сервис, привязанный к CPU, который "случайно" замедляется под устойчивой нагрузкой, обычно страдает от исчерпания кредитов (`CPUCreditBalance` → 0), а не от бага приложения.

---

## EBS и Instance Storage

| | EBS | Instance Store |
|---|---|---|
| Персистентность | Переживает stop/termination (если не включён delete-on-termination) | Теряется при stop, termination, сбое хоста |
| Подключение | Сетевое блочное устройство, отсоединяемое | Физически на хосте |
| Производительность | Выделенные IOPS/throughput, ограничена сетью | Очень высокий IOPS, без сетевого хопа |
| Область | Одна AZ | Один хост |
| Кейс использования | Загрузка, базы данных, всё долговечное | Кэш, scratch, реплицируемые данные (Cassandra, Kafka с репликацией) |

### Типы томов

| Тип | Носитель | Базовый / макс. | Заметки |
|---|---|---|---|
| gp3 | SSD | 3 000 IOPS + 125 МиБ/с включено при любом размере; дополнительно можно выделить отдельно | Выбор по умолчанию; обычно дешевле gp2 |
| gp2 | SSD | 3 IOPS/ГиБ, burst до 3 000 на малых томах | Legacy — исчерпание burst-кредитов на малых томах; мигрируйте на gp3 на месте |
| io2 Block Express | SSD | До 256 000 IOPS, задержка sub-ms | Долговечность 99.999%; поддерживается Multi-Attach |
| io1 | SSD | Выделенные IOPS | Legacy, заменён io2 |
| st1 | HDD | Оптимизирован под throughput, до 500 МиБ/с | Большой последовательный доступ — логи, ETL; не грузится |
| sc1 | HDD | Холодный, до 250 МиБ/с | Самый дешёвый; редкий доступ; не грузится |

### Снапшоты

- **Инкрементальные** — хранятся в S3 (управляется AWS), только изменённые блоки; удаление старого снапшота никогда не ломает более новые.
- **Ленивое восстановление** — том из снапшота загружает блоки при первом чтении; задержка первого обращения высокая. Исправляется Fast Snapshot Restore или прогревом чтением каждого блока (`fio`/`dd`).
- **Между AZ / регионами** — единственный способ перенести том; скопировать снапшот, восстановить в целевом месте.
- **Data Lifecycle Manager / AWS Backup** — плановые снапшоты с retention.

```bash
aws ec2 describe-volumes --filters Name=volume-type,Values=gp2 --query 'Volumes[].[VolumeId,Size]'
aws ec2 modify-volume --volume-id vol-xxxx --volume-type gp3 --iops 6000 --throughput 250
aws ec2 describe-volumes-modifications --volume-ids vol-xxxx
aws ec2 create-snapshot --volume-id vol-xxxx --description "pre-upgrade"
```

- **`modify-volume`** — онлайн, без отсоединения; до 4 модификаций тома за скользящие 24 ч (следующая — после завершения предыдущей); расширить файловую систему после (`growpart` + `resize2fs`/`xfs_growfs`).

**Подводный камень:** тома EBS привязаны к AZ. Восстановление после сбоя AZ, предполагающее "переподключить том в другом месте", не сработает — проектируйте под автоматизацию снапшотов или репликацию на уровне приложения между AZ.

---

## Elastic Load Balancing

Полное рассмотрение: `deep-dives/elb-alb-nlb-internals.deep-dive.md`

| | ALB | NLB | GWLB | CLB |
|---|---|---|---|---|
| Уровень | 7 (HTTP/HTTPS, gRPC, WebSocket) | 4 (TCP, UDP, TLS) | 3 (GENEVE 6081) | 4/7 legacy |
| Маршрутизация | Host, path, header, method, query, source IP; взвешенная | Порт → target group | Прозрачна для appliance | Базовая |
| Статический IP | Нет (DNS-имя; использовать Global Accelerator) | Да, один на AZ / EIP | Нет | Нет |
| Source IP | `X-Forwarded-For` | Сохраняется (instance/IP таргеты) или Proxy Protocol v2 | Сохраняется | Заголовок |
| TLS | Терминирует, SNI, mTLS | Терминирует или проходит насквозь | Нет | Терминирует |
| Security groups | Да | Да (опционально, с 2023) | Нет | Да |
| Cross-zone | Вкл, бесплатно | Выкл по умолчанию, платно при включении | Выкл по умолчанию | Настраиваемо |
| Idle timeout | 60 с по умолчанию | 350 с по умолчанию (TCP 60–6000 с) | 350 с | 60 с |
| Использовать для | Микросервисы, WAF, Cognito/OIDC auth | Экстремальная пропускная способность, статический IP, не-HTTP, PrivateLink | Встроенные firewall'ы / IDS | Ничего нового |

### Как масштабируется ELB

- **ALB** — парк узлов за DNS-именем; масштабируется добавлением узлов, DNS возвращает новые IP (TTL 60 с). Клиенты, кэширующие DNS, пропускают новые узлы.
- **NLB** — один узел на включённую AZ, на базе Hyperplane; масштабируется без новых IP.
- **Прогрев** — обычно не нужен; для известного резкого изменения (запуск, распродажа) использовать резервирование LCU или обратиться в support.
- **Биллинг** — LCU = максимум из новых соединений, активных соединений, обработанных байт, вычислений правил в час.

### Health check и drain

| Параметр | По умолчанию (ALB) | Почему это важно |
|---|---|---|
| Interval | 30 с | Время обнаружения = interval × unhealthy threshold |
| Timeout | 5 с | Медленные health-эндпоинты вызывают "флаппинг" |
| Unhealthy threshold | 2 | ~60 с на удаление мёртвого таргета |
| Healthy threshold | 5 | ~150 с до получения трафика новым таргетом |
| Deregistration delay | 300 с | Деплои кажутся медленными; снижайте до наибольшего времени запроса + запас |
| Slow start | Выкл | Холодные JVM захлёстываются при регистрации без этого |

- **Все таргеты unhealthy** — ALB fail open и маршрутизирует на все из них.
- **ASG + ELB** — установите тип health check ASG на `ELB`, иначе ASG держит инстансы, которые LB уже перестал использовать.
- **Порядок graceful shutdown** — деретистрация → drain (задержка) → SIGTERM → приложение перестаёт принимать → выход; таймаут остановки контейнера должен превышать drain.

### Правило 502

- **Механизм** — ALB переиспользует keep-alive соединение; backend закрыл его (idle) чуть раньше → ALB получает RST → 502.
- **Правило** — keep-alive timeout backend'а > idle timeout ALB (например, ALB 60 с, приложение 65–75 с). Node.js по умолчанию 5 с, Gunicorn — 2 с — оба вызывают это.
- **Отпечаток** — `HTTPCode_ELB_502_Count` с `TargetConnectionErrorCount` > 0, низкий и прерывистый, хуже при низком трафике.

| Код ALB | Обычное значение |
|---|---|
| 502 | Target закрыл соединение / некорректный ответ / гонка keep-alive |
| 503 | Нет зарегистрированных или здоровых таргетов в target group |
| 504 | Target не ответил в пределах idle timeout |
| 460 | Клиент закрыл соединение до того, как ALB ответил |
| 561 | Ошибка аутентификации (OIDC/Cognito) |

```bash
aws elbv2 describe-target-health --target-group-arn <tg-arn> \
  --query 'TargetHealthDescriptions[].[Target.Id,TargetHealth.State,TargetHealth.Reason]' --output table
aws elbv2 describe-load-balancer-attributes --load-balancer-arn <lb-arn>
aws elbv2 describe-target-group-attributes --target-group-arn <tg-arn>
aws elbv2 modify-load-balancer-attributes --load-balancer-arn <lb-arn> \
  --attributes Key=access_logs.s3.enabled,Value=true Key=access_logs.s3.bucket,Value=my-lb-logs
```

**Подводные камни:**
- Переход ALB → NLB ломает приложения, парсящие `X-Forwarded-For`; NLB никогда его не устанавливает.
- Алярм `HealthyHostCount` с `Minimum` по AZ — усреднение скрывает одну AZ с нулём.
- Stickiness маскирует неравномерную нагрузку и stateful-приложения; вместо этого исправляйте хранение сессий.

---

## Auto Scaling

Полное рассмотрение: `deep-dives/autoscaling-internals.deep-dive.md`

- **ASG** — держит `desired` между `min` и `max` по AZ, заменяет нездоровые инстансы, ребалансирует AZ.
- **Launch template** — AMI, тип, SG, user data, опции IMDS; версионируется. Launch configurations устарели.
- **Mixed instances policy** — несколько типов и разделение On-Demand/Spot в одной ASG.

| Политика | Поведение | Когда использовать |
|---|---|---|
| Target tracking | Держит метрику на целевом значении (CPU 50%, `ALBRequestCountPerTarget`) | Выбор по умолчанию |
| Step scaling | Добавляет/убирает по величине нарушения алярма | Нужны асимметричные, агрессивные шаги |
| Simple scaling | Одна корректировка, затем cooldown | Legacy |
| Scheduled | Меняет min/max/desired в заданное время | Известные дневные/недельные паттерны |
| Predictive | Прогнозирует из 14 дней истории, масштабирует заранее | Повторяющаяся циклическая нагрузка с медленной загрузкой |

### Параметры тайминга

| Параметр | По умолчанию | Эффект |
|---|---|---|
| Default cooldown | 300 с | Только simple scaling — блокирует дальнейшую активность |
| Instance warmup | Не задано → падает обратно на cooldown | Исключает загружающиеся инстансы из агрегации метрик |
| Health check grace period | 300 с (консоль) | Предотвращает убийство ещё загружающихся инстансов |
| Lifecycle hook heartbeat | 3 600 с | Время на завершение hook до результата по умолчанию |
| Metric period | 60 с (detailed) / 300 с (basic EC2) | Масштабирование реагирует не быстрее этого плюс оценка алярма |

### Жизненный цикл и замена

- **Lifecycle hooks** — `Pending:Wait` (bootstrap, регистрация) и `Terminating:Wait` (drain, flush логов, дерегистрация); завершаются через `complete-lifecycle-action`.
- **Instance refresh** — поэтапная замена на новый launch template; `MinHealthyPercentage`, контрольные точки, авто-откат по алярму.
- **Warm pools** — предварительно инициализированные остановленные/гибернированные инстансы для сокращения времени scale-out у медленно загружающихся приложений.
- **Scale-in protection** — для отдельного инстанса; защищает инстансы, выполняющие долгие задачи.
- **Termination policy** — по умолчанию: ребалансировка AZ, затем самый старый launch template, затем ближайший к часу биллинга.

### Работа со Spot

- **Уведомление о прерывании** — 2 минуты, через IMDS `spot/instance-action` и EventBridge.
- **Рекомендация о ребалансировке** — более раннее сообщение; Capacity Rebalancing запускает замену до прерывания.
- **Стратегия аллокации** — `price-capacity-optimized`; диверсифицируйте по ≥10 типам инстансов и всем AZ.

```bash
aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names my-asg
aws autoscaling describe-scaling-activities --auto-scaling-group-name my-asg --max-items 20
aws autoscaling start-instance-refresh --auto-scaling-group-name my-asg \
  --preferences '{"MinHealthyPercentage":90,"InstanceWarmup":120,"AutoRollback":true}'
aws autoscaling complete-lifecycle-action --auto-scaling-group-name my-asg \
  --lifecycle-hook-name drain --instance-id i-xxxx --lifecycle-action-result CONTINUE
```

> **Ключевая мысль:** задержка масштабирования = период метрики + периоды оценки алярма + запуск + загрузка + прогрев + health check. При загрузке за 4 минуты никакая настройка политики не спасёт от 30-секундного всплеска — используйте warm pools, predictive или scheduled scaling, либо запас мощности.

**Подводный камень:** `describe-scaling-activities` — первая остановка при "ASG не масштабировался" — показывает `InsufficientInstanceCapacity`, превышение квоты vCPU и ошибки некорректного launch template, которые больше нигде не всплывают.

---

## S3

Полное рассмотрение: `deep-dives/s3-consistency-storage-classes.deep-dive.md`

- **Модель** — плоское объектное key-value хранилище; "папки" — это префиксы ключей. Объекты до 50 ТБ (до декабря 2025 года — 5 ТБ).
- **Долговечность** — целевой показатель 11 девяток, данные хранятся в ≥3 AZ (кроме классов One Zone).
- **Консистентность** — строгая read-after-write для PUT, перезаписи, DELETE и LIST с декабря 2020 года. Нет семантики условной блокировки сверх условных записей (`If-None-Match`, `If-Match`).

### Классы хранения

| Класс | AZ | Извлечение | Мин. длительность | Мин. биллируемый размер | Кейс использования |
|---|---|---|---|---|---|
| Standard | ≥3 | мс | Нет | Нет | Горячие данные |
| Intelligent-Tiering | ≥3 | мс (архивные тиры опционально) | Нет | Объекты <128 КБ не тируются | Неизвестный / меняющийся доступ |
| Standard-IA | ≥3 | мс, плата за извлечение за ГБ | 30 дней | 128 КБ | Редкий доступ, нужен мгновенный отклик |
| One Zone-IA | 1 | мс, плата за извлечение | 30 дней | 128 КБ | Пересоздаваемые редко используемые данные |
| Express One Zone | 1 (directory bucket) | единицы мс | Нет | Нет | Обучение ML, высокая частота, низкая задержка |
| Glacier Instant Retrieval | ≥3 | мс, повышенная плата за извлечение | 90 дней | 128 КБ | Архив с доступом ~раз в квартал |
| Glacier Flexible Retrieval | ≥3 | минуты – 12 ч | 90 дней | накладные 40 КБ | Архив, редкое извлечение |
| Glacier Deep Archive | ≥3 | 12 – 48 ч | 180 дней | накладные 40 КБ | Хранение для compliance |

### Lifecycle

- **Переходы (Transitions)** — Standard → IA (с 0-го дня начиная с 07.2026; плата за минимальные 30 дней в IA остаётся) → тиры Glacier; при раннем удалении применяется плата за минимальную длительность.
- **Expiration** — текущие версии, noncurrent-версии (`NoncurrentVersionExpiration`), просроченные delete-маркеры.
- **Всегда добавлять** — `AbortIncompleteMultipartUpload` (например, 7 дней); осиротевшие части биллятся и невидимы в `ls`.
- **Мелкие объекты** — переход миллионов крошечных объектов стоит в плате за переход за запрос больше, чем экономит.

```json
{
  "Rules": [{
    "ID": "tier-and-clean",
    "Status": "Enabled",
    "Filter": { "Prefix": "logs/" },
    "Transitions": [{ "Days": 30, "StorageClass": "STANDARD_IA" }, { "Days": 90, "StorageClass": "GLACIER" }],
    "NoncurrentVersionExpiration": { "NoncurrentDays": 30 },
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
  }]
}
```

### Безопасность

| Контроль | По умолчанию / рекомендация |
|---|---|
| Block Public Access | Включён по умолчанию для новых бакетов (2023); принудительно на уровне аккаунта |
| Object Ownership | `BucketOwnerEnforced` по умолчанию — ACL отключены |
| Шифрование at rest | SSE-S3 по умолчанию для всех новых объектов (2023); SSE-KMS для контроля ключей + аудита; включите S3 Bucket Keys, чтобы снизить количество вызовов KMS |
| TLS | Deny в bucket-политике на `aws:SecureTransport = false` |
| Сеть | Ограничение через `aws:SourceVpce` via Gateway endpoint |
| Versioning + Object Lock | Защита от ransomware / WORM (режим governance или compliance) |
| Access Points | Политики per-application на общих бакетах |
| Access logs / CloudTrail data events | Кто что читал — data events стоят дополнительно |

### Производительность и репликация

- **Частота запросов** — 3 500 записей и 11 000 чтений в секунду на префикс, авто-масштабирование партиций; рандомизация префиксов ключей больше не нужна.
- **Multipart upload** — рекомендован >100 МБ, обязателен >5 ГБ; до 10 000 частей, 5 МиБ – 5 ГиБ каждая.
- **Transfer Acceleration** — загрузка через edge CloudFront для удалённых клиентов.
- **CRR / SRR** — асинхронная репликация только новых объектов; существующие объекты требуют Batch Replication; Replication Time Control даёт SLA 15 минут.

```bash
aws s3 sync ./dist s3://my-bucket/app/ --delete
aws s3api put-bucket-versioning --bucket my-bucket --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket my-bucket --lifecycle-configuration file://lifecycle.json
aws s3api get-public-access-block --bucket my-bucket
aws s3api list-multipart-uploads --bucket my-bucket          # orphaned uploads
```

**Подводные камни:**
- Удаление в версионированном бакете лишь добавляет delete-маркер; все версии продолжают биллиться, пока правило lifecycle для noncurrent-версий их не истечёт.
- IAM Allow не помогает, если bucket-политика, BPA, RCP или SCP запрещают — разрешать должен каждый слой.
- Объектам SSE-KMS нужен `kms:Decrypt` на ключе для читателей, включая межаккаунтных.

---

## RDS и Aurora

Полное рассмотрение: `deep-dives/rds-aurora-internals.deep-dive.md`

- **RDS** — управляемый MySQL, PostgreSQL, MariaDB, SQL Server, Oracle, Db2 на EBS; один инстанс владеет своим хранилищем.
- **Aurora** — MySQL/PostgreSQL-совместимый движок на общем, распределённом слое хранения, отделённом от вычислений.

### Варианты HA для RDS

| | Multi-AZ instance | Multi-AZ DB cluster | Read Replica |
|---|---|---|---|
| Назначение | HA | HA + масштабирование чтения | Масштабирование чтения, DR |
| Standby | 1, нечитаемый | 2, читаемые | До 15 (зависит от движка) |
| Репликация | Синхронная, на уровне блоков | Полусинхронная (лог движка) | Асинхронная |
| Failover | Автоматический, ~60–120 с, DNS flip | Автоматический, обычно <35 с | Ручное повышение (promotion) |
| Между регионами | Нет | Нет | Да |

### Хранилище Aurora

- **Устройство** — объём кластера разбит на группы защиты по 10 ГБ, 6 копий по 3 AZ, авто-рост до 256 ТиБ (128 ТиБ на старых версиях движка).
- **Кворум** — записи требуют 4/6, чтения 3/6; переносит потерю AZ для записи и AZ+1 копии для чтения.
- **Лог — это и есть база данных** — writer отправляет в хранилище только записи redo-лога; страницы материализуются узлами хранения.
- **Реплики** — до 15, читают тот же объём; лаг обычно <100 мс (только инвалидация кэша).
- **Failover** — повышение реплики (приоритетные уровни 0–15), обычно ~30 с, в основном время DNS/подключения.

| | RDS (EBS) | Aurora |
|---|---|---|
| Хранилище | EBS на инстанс, выделенный размер | Общий, авто-масштабируемый объём кластера |
| Копии | 1 (2 с Multi-AZ) | 6 по 3 AZ |
| Лаг реплики | Секунды+ (асинхронное воспроизведение) | Миллисекунды |
| Failover | 60–120 с | ~30 с, быстрее с RDS Proxy / AWS JDBC wrapper |
| Между регионами | Read replicas | Global Database (<1 с лаг, управляемое переключение/failover) |
| Serverless | Нет | Serverless v2 (масштабирование ACU) |
| Модель стоимости | Инстанс + выделенные ГБ | Инстанс + использованные ГБ + I/O (или I/O-Optimized) |

### Эксплуатация

- **Endpoints** — Aurora: cluster (writer), reader (с балансировкой нагрузки), custom, instance. Приложения должны использовать cluster endpoint для записи.
- **Бэкапы** — автоматические, PITR retention 1–35 дней, granularity ~5 минут; восстановление всегда создаёт новый инстанс/кластер.
- **RDS Proxy** — пулинг соединений, более быстрый failover, IAM-аутентификация; необходим для Lambda → RDS.
- **Parameter groups** — статические параметры требуют reboot; статус `pending-reboot` легко пропустить.
- **Blue/green deployments** — поэтапный апгрейд мажорной версии со switchover примерно за минуту.

```bash
aws rds describe-db-instances --db-instance-identifier mydb \
  --query 'DBInstances[].[DBInstanceStatus,MultiAZ,EngineVersion,PendingModifiedValues]'
aws rds describe-db-clusters --db-cluster-identifier mycluster --query 'DBClusters[].DBClusterMembers'
aws rds failover-db-cluster --db-cluster-identifier mycluster       # game-day test
aws rds describe-events --source-type db-cluster --duration 1440
```

**Подводные камни:**
- Приложения без повторных попыток подключения и с кэшированием DNS TTL (по умолчанию JVM может быть бесконечным) превращают 30-секундный failover в долгий простой.
- Read-your-writes не гарантируется на репликах; направляйте такое чтение на writer.
- Авто-апгрейд минорной версии Aurora и окна обслуживания вызывают рестарты — проверяйте `PendingMaintenanceActions`.

---

## DynamoDB

Полное рассмотрение: `deep-dives/dynamodb-design-patterns.deep-dive.md`

- **Модель** — serverless key-value/document хранилище; partition key (хэш) определяет физическую партицию, опциональный sort key упорядочивает items внутри неё.
- **Метод проектирования** — сначала перечислить паттерны доступа, затем проектировать ключи; single-table design размещает связанные сущности под одним partition key.
- **Лимиты** — item 400 КБ; партиция 3 000 RCU / 1 000 WCU / ~10 ГБ.

| Единица | Определение |
|---|---|
| 1 RCU | 1 строго консистентное чтение/с ≤4 КБ, или 2 eventually consistent |
| 1 WCU | 1 запись/с ≤1 КБ |
| Транзакционная | 2× стоимость RCU/WCU |

### Режимы ёмкости

| | On-demand | Provisioned |
|---|---|---|
| Биллинг | За запрос | За RCU/WCU-час |
| Масштабирование | Мгновенно до 2× предыдущего пика; дальше постепенно | Auto Scaling (target tracking), отстаёт от всплесков |
| Лучше для | Всплесковой, неизвестной, низкой утилизации | Стабильной нагрузки, утилизация >~30% |
| Переключение | В provisioned: в любой момент | В on-demand: до 4 раз за 24 ч |

### Индексы

| | LSI | GSI |
|---|---|---|
| Ключ | Тот же partition key, другой sort key | Любой partition/sort key |
| Создание | Только при создании таблицы | В любое время (backfill читает всю таблицу) |
| Консистентность | Строгая или eventual | Только eventual |
| Ёмкость | Разделяет ёмкость таблицы | Своя ёмкость; throttled GSI back-pressure'ит записи в базовую таблицу |
| Лимит | 5; 10 ГБ на item collection | 20 (мягкий) |

### Паттерны

- **Составной sort key** — `ORDER#2026-11-30#123` позволяет `begins_with` и диапазонные запросы по иерархиям/времени.
- **Sparse index** — GSI на атрибуте, который есть только у некоторых item'ов (например, `open_ticket`) = дешёвое отфильтрованное представление.
- **Overloaded GSI** — общие атрибуты `GSI1PK/GSI1SK`, переиспользуемые многими типами сущностей.
- **Write sharding** — добавление суффикса `#0..N` к горячему ключу, scatter-gather при чтении.
- **Streams** — лог изменений за 24 ч → Lambda для проекций, аудита, между регионами; Global Tables используют это внутри.
- **Транзакции** — до 100 items / 4 МБ, ACID, двойная стоимость; токен идемпотентности действителен 10 минут.
- **TTL** — бесплатное истечение items, удаляются обычно в течение дней, генерирует записи stream.

```bash
aws dynamodb query --table-name App --key-condition-expression "PK = :pk AND begins_with(SK, :sk)" \
  --expression-attribute-values '{":pk":{"S":"USER#123"},":sk":{"S":"ORDER#"}}' --return-consumed-capacity TOTAL
aws dynamodb describe-continuous-backups --table-name App
aws dynamodb update-continuous-backups --table-name App --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
```

- **Contributor Insights** — находит горячие ключи по partition key.
- **PITR** — окно 35 дней, восстанавливает в новую таблицу.

**Подводный камень:** горячая партиция throttle'ится независимо от ёмкости на уровне таблицы — adaptive capacity перераспределяет, но не может превысить 3 000 RCU / 1 000 WCU на partition key. Ключи с низкой кардинальностью или "сегодняшней датой" упираются в это первыми.

---

## Lambda

Полное рассмотрение: `deep-dives/lambda-cold-starts-and-concurrency.deep-dive.md`

- **Модель** — функция выполняется в среде выполнения microVM Firecracker; один запрос на среду одновременно.
- **Биллинг** — запросы + ГБ-секунды (гранулярность 1 мс); Arm (Graviton) дешевле за ГБ-с.

| Лимит | Значение |
|---|---|
| Timeout | макс. 30 мин (Managed Instances async / event source: 90 мин) |
| Память | 128 МБ – 10 240 МБ; CPU масштабируется с памятью (~1 vCPU при 1 769 МБ, 6 vCPU на максимуме) |
| Эфемерное хранилище `/tmp` | 512 МБ по умолчанию, до 10 ГБ |
| Sync payload | 6 МБ запрос / ответ |
| Пакет деплоя | 50 МБ зазипованный напрямую, 250 МБ разархивированный; образ контейнера 10 ГБ |
| Concurrency аккаунта по умолчанию | 1 000 на регион (мягкий лимит) |
| Скорость роста масштабирования | 1 000 параллельных выполнений на функцию каждые 10 с |

### Жизненный цикл и cold start

```
INIT (cold)                         INVOKE              (frozen)     SHUTDOWN
download code → start runtime  →  handler runs  →  env reused  →  reaped after idle
→ run init code outside handler     (warm path)        for next request
```

| Рычаг | Эффект |
|---|---|
| Выбор рантайма | Go/Rust/Node/Python — самый быстрый cold-start; JVM/.NET — самый медленный без SnapStart |
| SnapStart | Восстанавливает из снапшота инициализированной среды (Java, Python, .NET) |
| Provisioned Concurrency | Предварительно инициализированные среды, без cold start, биллится, пока простаивает |
| Меньший пакет, ленивые импорты | Более короткий INIT |
| Init-код вне handler'а | SDK-клиенты и соединения переиспользуются между вызовами |

### Concurrency

| Тип | Эффект |
|---|---|
| Unreserved | Общий пул аккаунта |
| Reserved | Гарантирует и ограничивает concurrency функции; 0 = отключить |
| Provisioned | Тёплые среды; может авто-масштабироваться по расписанию или утилизации |

- **Throttle** — синхронные вызывающие получают `429 TooManyRequestsException`; асинхронные и event-source вызовы повторяются.

### Модели вызова

| Модель | Источники | Повторы | Обработка ошибок |
|---|---|---|---|
| Синхронная | API Gateway, ALB, SDK `invoke` | Задача вызывающего | Ошибка возвращается вызывающему |
| Асинхронная | S3, SNS, EventBridge | 2 повтора, возраст события до 6 ч | On-failure destination / DLQ |
| Event source mapping (poll) | SQS, Kinesis, DynamoDB Streams, MSK | До успеха или истечения | SQS: redrive в DLQ; streams: деление батча, макс. повторов, on-failure destination |

```bash
aws lambda get-function-concurrency --function-name my-fn
aws lambda put-provisioned-concurrency-config --function-name my-fn --qualifier live --provisioned-concurrent-executions 20
aws lambda update-function-configuration --function-name my-fn --memory-size 1024 --timeout 30
aws logs tail /aws/lambda/my-fn --follow --filter-pattern "REPORT"     # Init Duration = cold start
```

**Подводные камни:**
- Функциям, подключённым к VPC, нужны NAT или VPC endpoint'ы, чтобы достучаться до API AWS и интернета.
- Lambda + RDS без RDS Proxy исчерпывает соединения с БД при scale-out.
- Visibility timeout SQS должен быть ≥6× timeout функции, иначе сообщения доставляются повторно, пока ещё обрабатываются.

---

## Контейнеры: ECS, EKS, Fargate

Полное рассмотрение: `deep-dives/ecs-vs-eks-vs-fargate.deep-dive.md`. См. `06-kubernetes` про сам Kubernetes.

> **Ключевая мысль:** два ортогональных выбора — оркестратор (ECS или EKS) и ёмкость (EC2, которой управляете вы, или Fargate). "ECS vs Fargate" — это ошибка категории.

| | ECS | EKS |
|---|---|---|
| API | Проприетарный AWS (task definitions, services) | Kubernetes |
| Стоимость control plane | Бесплатно | Почасовая плата за кластер |
| Экосистема | Нативные интеграции AWS | Helm, операторы, инструментарий CNCF, портируемость |
| Бремя апгрейда | Нет для control plane | Минорная версия Kubernetes каждые ~14 месяцев стандартной поддержки; аддоны |
| IAM на workload | Task role | IRSA / Pod Identity |
| Сеть | ENI `awsvpc` на task | VPC CNI: IP подов из subnet VPC |
| Выбирать когда | Только AWS, небольшая платформенная команда | Multi-cloud навыки, богатая экосистема, platform engineering |

### Ёмкость

| | EC2 (managed node groups / ASG / Karpenter) | Fargate |
|---|---|---|
| Управление узлами | Вы патчите AMI, масштабируете узлы | Нет — микро-VM на task/под |
| Биллинг | Инстанс-часы | vCPU + ГБ в секунду на задачу |
| DaemonSets / privileged | Да | Нет DaemonSet (EKS), нет privileged, нет доступа к хосту |
| GPU | Да | Нет |
| Макс. размер | Тип инстанса | ECS 32 vCPU / 244 ГБ (эфемерное до 200 ГиБ); EKS 16 vCPU / 120 ГБ (175 ГиБ) |
| Spot | Spot-инстансы | Fargate Spot (только ECS) |
| Подходит для | Плотная упаковка, GPU, высокая утилизация | Всплесковые, малые, изоляция прежде всего |

### Специфика EKS

- **Control plane** — API server и etcd, управляемые AWS, по 3 AZ.
- **Доступ** — EKS access entries (API) заменяют ConfigMap `aws-auth` для маппинга IAM в Kubernetes RBAC.
- **VPC CNI** — каждый под потребляет IP VPC; максимум подов на узел ограничен ENI × IP. Prefix delegation (/28 на слот) повышает плотность; планируйте большие subnet или вторичный CIDR (100.64.0.0/10).
- **Масштабирование узлов** — Karpenter выделяет узлы правильного размера из требований подов; Cluster Autoscaler масштабирует фиксированные node group.
- **Auto Mode** — AWS управляет узлами, Karpenter, CNI, хранилищем и LB-контроллерами.
- **Балансировщики нагрузки** — AWS Load Balancer Controller: Ingress → ALB, Service `type: LoadBalancer` → NLB, `target-type: ip` для прямого доступа к поду.

### Специфика ECS

- **Task definition** — контейнеры, CPU/память, task role vs execution role (execution role подтягивает образы и секреты).
- **Service** — desired count, circuit breaker деплоя с откатом, интеграция с ALB.
- **Capacity providers** — маппят сервисы на Fargate, Fargate Spot или ASG с управляемым масштабированием.
- **Placement (EC2)** — стратегии `spread` (AZ), `binpack` (память/CPU), `random`; ограничения `distinctInstance`, `memberOf`.

```bash
aws eks update-kubeconfig --name my-cluster --region eu-west-1
aws eks list-access-entries --cluster-name my-cluster
aws eks list-pod-identity-associations --cluster-name my-cluster
aws ecs describe-services --cluster prod --services api --query 'services[].deployments'
aws ecs describe-tasks --cluster prod --tasks <task-arn> --query 'tasks[].[lastStatus,stoppedReason]'
```

**Подводный камень:** исчерпание IP подов в EKS выглядит как поды, застрявшие в `ContainerCreating` с CNI "failed to assign an IP address" — заполнена subnet, а не узел. Размер subnet для подов нужно планировать под пиковое число подов, а не пиковое число узлов.

---

## CloudFront

Полное рассмотрение: `deep-dives/cloudfront-and-edge-caching.deep-dive.md`

- **Что это** — глобальная CDN: 750+ edge-локаций плюс Regional Edge Caches, опциональный Origin Shield как единый средний уровень.
- **Distribution** — origins (S3, ALB, кастомный HTTP, API Gateway, Lambda function URL) + упорядоченные cache behaviors (паттерны путей).
- **Сертификаты** — сертификат ACM должен быть в `us-east-1`.

```
Viewer → Edge POP ──miss──→ Regional Edge Cache ──miss──→ (Origin Shield) ──→ Origin
          ▲ CloudFront Functions (viewer req/resp)
          ▲ Lambda@Edge (viewer or origin req/resp)
```

### Ключ кэша и политики

- **Cache policy** — что входит в ключ кэша (заголовки, cookies, query strings) и TTL (по умолчанию 24 ч).
- **Origin request policy** — что пересылается в origin без попадания в ключ.
- **Правило hit-ratio** — каждый заголовок/cookie/query string в ключе умножает варианты; добавляйте в whitelist только то, что меняет ответ.
- **Origin Access Control (OAC)** — S3-origin читаем только дистрибуцией; заменяет legacy OAI и поддерживает SSE-KMS.

|                       | CloudFront Functions                                    | Lambda@Edge                                          |
| --------------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| Рантайм               | JavaScript (ограниченный)                                | Node.js, Python                                      |
| Триггеры              | Viewer request / response                                | Viewer + origin request / response                   |
| Макс. длительность    | Доли миллисекунды                                        | 30 с (viewer и origin)                               |
| Доступ к сети / телу  | Один вызов к origin дистрибуции, без тела                 | Да                                                    |
| Масштаб / стоимость   | Миллионы запр/с, самое дешёвое                            | Региональная, выше стоимость                          |
| Применение            | Переписывание заголовков, редиректы, нормализация URL, проверка JWT | Auth с lookup'ами, выбор origin, трансформация тела |

### Доступность и контроль доступа

- **Origin groups** — failover primary/secondary по настроенным кодам статуса или таймаутам; применяется только к GET/HEAD/OPTIONS.
- **Signed URL / signed cookies** — приватный контент авторизуется на edge через key groups; cookies для множества файлов.
- **AWS WAF + Shield** — прикрепить web ACL WAF к дистрибуции; Shield Standard включён автоматически.
- **Инвалидация** — первые 1 000 путей/месяц бесплатно; распространение занимает минуты. Предпочитайте версионированные (с хэшем) имена файлов ресурсов.

```bash
aws cloudfront create-invalidation --distribution-id EXXXX --paths "/index.html"
aws cloudfront get-distribution-config --id EXXXX --query 'DistributionConfig.CacheBehaviors'
curl -sI https://cdn.example.com/app.js | grep -iE 'x-cache|age|cache-control'
```

**Подводный камень:** пересылка всех заголовков или cookies в origin ("legacy cache settings: all") превращает CloudFront в сквозной проход с hit ratio ~0%. Проверьте `CacheHitRate` и заголовок `X-Cache`, прежде чем винить origin.

---

## Route 53

Полное рассмотрение: `deep-dives/route53-and-dns-strategies.deep-dive.md`

- **Hosted zones** — публичные (интернет) и приватные (ассоциированы с VPC, резолвятся VPC-резолвером по `.2`/`169.254.169.253`).
- **Split-horizon** — одно и то же имя в публичной и приватной зоне; VPC-клиенты получают приватные ответы.
- **Межаккаунтная PHZ** — создать authorization на association в аккаунте зоны → ассоциировать из аккаунта VPC.

| Политика маршрутизации | Поведение | Типичное использование |
|---|---|---|
| Simple | Один набор записей, без health check | Один endpoint |
| Weighted | Разделение по весу (0–255) | Канарейка, blue/green, миграции |
| Latency | Регион с наименьшей измеренной задержкой | Active-active, несколько регионов |
| Failover | Primary/secondary по health check | Active-passive DR |
| Geolocation | По континенту/стране/штату; нужен default | Compliance, локализация |
| Geoproximity | По расстоянию со смещением | Перераспределение нагрузки между регионами |
| IP-based | По CIDR клиента | Маршрутизация, специфичная для ISP/партнёра |
| Multivalue answer | До 8 здоровых записей | Простое распределение на стороне клиента |

### ALIAS vs CNAME

| | ALIAS | CNAME |
|---|---|---|
| Apex зоны | Разрешён | Не разрешён (RFC) |
| Цели | Ресурсы AWS (ELB, CloudFront, S3 website, API GW, другие записи в зоне) | Любой hostname |
| Стоимость запроса | Бесплатно для целей AWS | Платно |
| TTL | TTL цели | Ваш TTL |
| Здоровье | `EvaluateTargetHealth` | Отдельный health check |

### Health checks

- **Проверяющие** — публичные checkers в 8 регионах AWS; endpoint здоров, если >18% проверяющих сообщают "здоров".
- **Тайминг** — interval 30 с (standard) или 10 с (fast); порог отказа по умолчанию 3 → обнаружение за ~30–90 с.
- **Типы** — endpoint (HTTP/HTTPS/TCP, опциональное совпадение строки), calculated (AND/OR дочерних), на основе CloudWatch alarm; private endpoint checks из source в вашем VPC (с 2026-11).
- **Общее время failover** — обнаружение + TTL записи + кэширование резолвером/клиентом; клиенты, игнорирующие TTL, доминируют.

### Resolver и гибридный DNS

- **Inbound endpoint** — on-prem резолверы форвардят в AWS (для резолва PHZ).
- **Outbound endpoint + правила форвардинга** — запросы VPC к `corp.example.com` форвардятся на on-prem; делитесь правилами через RAM.
- **DNS Firewall** — списки allow/deny доменов для egress DNS VPC.
- **DNSSEC** — KSK подкреплён ключом KMS в `us-east-1`; DS-запись идёт регистратору.
- **Application Recovery Controller** — routing controls дают ручной, независимый от консоли переключатель failover на уровне data-plane.

```bash
aws route53 list-hosted-zones-by-name --dns-name example.com
aws route53 test-dns-answer --hosted-zone-id ZXXXX --record-name api.example.com --record-type A
aws route53 get-health-check-status --health-check-id <id>
dig +short api.example.com @ns-123.awsdns-45.com     # authoritative answer, bypasses caches
```

**Подводный камень:** health check'и решают, какой ответ отдаёт Route 53, а не когда клиенты переключаются. Скорость failover ограничена TTL и неправильно ведущими себя кэшами клиентов — control-plane действия Route 53 (изменения записей) выполняются в `us-east-1`; data-plane failover по health check — устойчивый путь.

---

## Messaging: SQS, SNS, EventBridge, Kinesis

Полное рассмотрение: `deep-dives/eventbridge-sqs-sns-messaging.deep-dive.md`

| | SQS | SNS | EventBridge | Kinesis Data Streams |
|---|---|---|---|---|
| Модель | Очередь (pull) | Тема pub/sub (push) | Шина событий, маршрутизация по содержимому (push) | Упорядоченный лог шардов (pull) |
| Потребители | Одна логическая группа потребителей | Fanout на множество подписчиков | До 5 таргетов на правило, много правил | Много независимых читателей |
| Упорядочивание | FIFO-очереди по group message | FIFO-темы | Нет | На шард (partition key) |
| Хранение | 4 дня по умолчанию, макс. 14 | Нет (доставка или повтор) | Архив опционально, replay | 24 ч по умолчанию, до 365 дней |
| Replay | Нет | Нет | Архив + replay | Да, по sequence / timestamp |
| Фильтрация | Нет (на стороне потребителя) | Политики фильтрации | Богатые паттерны событий | Нет |
| Пропускная способность | Почти неограничена (standard) | Очень высокая | Мягкая квота на регион | 1 МБ/с или 1 000 записей/с на запись в шард |
| Использовать для | Рабочие очереди, буферизация, разделение | Fanout, уведомления | Интеграция, SaaS/события AWS, планирование | Потоковая аналитика, упорядоченные высокообъёмные события |

### Механика SQS

- **Standard** — at-least-once, упорядочивание best-effort; потребители должны быть идемпотентны.
- **FIFO** — exactly-once обработка в пределах 5-минутного окна дедупликации; `MessageGroupId` — единица параллелизма.
- **Visibility timeout** — по умолчанию 30 с, макс. 12 ч; сообщение появляется снова, если не удалено вовремя.
- **Long polling** — `WaitTimeSeconds` до 20 с; сокращает пустые receive'ы и стоимость.
- **DLQ** — `maxReceiveCount` в redrive-политике; нативный redrive обратно к источнику; retention DLQ должен превышать retention источника.

### Паттерны

- **Durable fanout** — SNS → несколько очередей SQS (каждая со своим DLQ) → потребители.
- **Claim check** — SQS ограничивает сообщение 1 МиБ, EventBridge — 1 МБ (оба лимита подняты с 256 КБ), SNS — 256 КиБ по умолчанию (настраивается до 1 МиБ), Kinesis — 10 МиБ на запись; большие payload'ы хранить в S3 и отправлять указатель.
- **Outbox** — записать событие в таблицу БД в той же транзакции, релеить в шину; избегает потери при двойной записи.
- **EventBridge Scheduler** — разовые и cron-расписания (миллионы), заменяет cron-инстансы.
- **Потребители Kinesis** — общая пропускная способность 2 МБ/с на шард, либо enhanced fan-out 2 МБ/с на потребителя на шард; on-demand режим убирает планирование шардов.

```bash
aws sqs get-queue-attributes --queue-url <url> --attribute-names All
aws sqs start-message-move-task --source-arn <dlq-arn>                # redrive DLQ to source
aws sns list-subscriptions-by-topic --topic-arn <arn>
aws events test-event-pattern --event-pattern file://pattern.json --event file://event.json
aws kinesis describe-stream-summary --stream-name clicks
```

| Алярм | Значение |
|---|---|
| `ApproximateAgeOfOldestMessage` (SQS) | Потребители отстают или застряли |
| `ApproximateNumberOfMessagesVisible` в DLQ > 0 | Poison-сообщения |
| `FailedInvocations` (правило EventBridge) | Таргеты отклоняют события |
| `NumberOfNotificationsFailed` (SNS) | Доставка подписчику не удаётся |
| `GetRecords.IteratorAgeMilliseconds` (Kinesis) | Лаг потребителя |

**Подводный камень:** Lambda, подписанная напрямую на SNS без DLQ или on-failure destination, бесшумно теряет события после исчерпания асинхронных повторов — ставьте SQS между ними для всего, что не должно теряться.

---

## Observability: CloudWatch, X-Ray, CloudTrail, Config

Полное рассмотрение: `deep-dives/aws-observability-cloudwatch-xray.deep-dive.md`

| Сервис | Отвечает на вопрос | Данные |
|---|---|---|
| CloudWatch Metrics | Как он работает? | Временные ряды по namespace + измерениям |
| CloudWatch Logs | Что он сказал? | Log groups / streams, запросы Logs Insights |
| CloudWatch Alarms | Нужно ли кому-то действовать? | Metric / metric-math / составные алярмы → SNS, ASG, SSM |
| X-Ray / ADOT | Где в пути запроса задержка или ошибка? | Трейсы, сегменты, карта сервисов |
| CloudTrail | Кто вызвал какой API, когда, откуда? | Management + data события |
| AWS Config | Как выглядел ресурс и соответствует ли он требованиям? | История конфигурации + правила |
| GuardDuty / Security Hub | Есть ли что-то вредоносное или неверно сконфигурированное? | Находки угроз / агрегированная позиция |

### Метрики

- **Разрешение** — standard 60 с; high-resolution до 1 с (кастомные метрики, дополнительная стоимость); базовый мониторинг EC2 — 5 мин.
- **Rollup хранения** — 1 с на 3 ч, 1 мин на 15 дней, 5 мин на 63 дня, 1 ч на 15 месяцев.
- **Кардинальность** — каждая уникальная комбинация измерений — это биллируемая метрика; никогда не кладите request ID или user ID в измерения.
- **EMF** — Embedded Metric Format: структурированные строки логов, из которых CloudWatch извлекает метрики; без throttling `PutMetricData`.
- **Межаккаунтная observability** — связать исходные аккаунты с центральным аккаунтом мониторинга (OAM).

### Алярмы

| Параметр | Заметки |
|---|---|
| Period × evaluation periods | Время обнаружения; "M из N" датапоинтов снижает флаппинг |
| Обработка отсутствующих данных | `missing` / `notBreaching` / `breaching` / `ignore` — для тихих сбоев нужен `breaching` |
| Статистика | Перцентили (p99) для задержки, `Minimum` для подсчёта здоровых, `Sum` для ошибок |
| Composite-алярмы | AND/OR алярмов; подавляют шум, пейджат на коррелированный сбой |
| Anomaly detection | Полоса из 2 недель истории; хорошо для сезонного трафика |

### Логи

- **Retention по умолчанию** — никогда не истекает; задавайте retention на log group, иначе платите вечно.
- **Logs Insights** — пайплайн `fields | filter | stats | sort | limit`; биллится за просканированные ГБ.
- **Metric filters** — паттерн лога → метрика; **subscription filters** — стриминг в Lambda/Firehose/OpenSearch (5 на log group).
- **Класс Essentials** (бывший Infrequent Access) — половина цены приёма; нет metric/subscription filters, Live Tail и EMF.

```sql
fields @timestamp, @message
| filter level = "ERROR"
| stats count(*) as errors by bin(5m), service
| sort errors desc
| limit 20
```

### Трассировка

- **X-Ray** — сегменты (на сервис) и подсегменты (нижестоящие вызовы); заголовок трейса `X-Amzn-Trace-Id`; sampling по умолчанию 1 запрос/с + 5%.
- **ADOT** — AWS Distro for OpenTelemetry; вендор-нейтральные SDK/коллектор, экспортирующие в X-Ray, CloudWatch или любой OTLP-бэкенд. Предпочтителен для нового кода.

### Аудит и конфигурация

- **CloudTrail Event history** — 90 дней management-событий, бесплатно, на регион.
- **Organization trail** — все аккаунты и регионы в бакет log-archive; включите валидацию файлов логов.
- **Data events** — уровень объектов S3 и вызовов Lambda; высокий объём, выборочное включение.
- **CloudTrail Lake** — SQL по событиям с длительным хранением; с 31.05.2026 закрыт для новых клиентов.
- **AWS Config** — recorder + управляемые/кастомные правила + conformance packs; агрегатор в аккаунте аудита.

```bash
aws logs describe-log-groups --query 'logGroups[?!retentionInDays].[logGroupName,storedBytes]' --output table
aws logs put-retention-policy --log-group-name /app/api --retention-in-days 30
aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=DeleteBucket --max-results 20
aws configservice get-resource-config-history --resource-type AWS::EC2::SecurityGroup --resource-id sg-xxxx
aws cloudwatch describe-alarms --state-value ALARM
```

**Подводный камень:** метрики и логи CloudWatch региональны и привязаны к аккаунту — у многоаккаунтного окружения нет единой панели, пока не связана межаккаунтная observability. Алярмы с обработкой отсутствующих данных `notBreaching` остаются зелёными, когда эмиттер умирает.

---

## KMS и секреты

- **KMS** — региональный сервис ключей на базе HSM; ключи никогда не покидают KMS в открытом виде; каждое использование — событие CloudTrail.
- **Envelope encryption** — KMS генерирует data key (`GenerateDataKey`); данные шифруются им локально; зашифрованный data key хранится рядом с данными. Прямой `Encrypt` ограничен 4 КБ.

| Тип ключа | Кто контролирует политику | Ротация | Стоимость | Межаккаунтное использование |
|---|---|---|---|---|
| AWS owned | AWS | AWS | Бесплатно | Нет видимости |
| AWS managed (`aws/s3`, `aws/ebs`) | AWS | Автоматически ежегодно | Бесплатное хранение, оплата за запрос | Нет — нельзя редактировать key policy |
| Customer managed (CMK) | Вы (key policy) | Опционально автоматически, 90–2 560 дней | Ежемесячно за ключ + запросы | Да, через key policy + grants |
| Multi-Region key | Вы | Как у CMK | За реплику | Реплики разделяют материал ключа между регионами |

### Key policy и доступ

- **Key policy обязательна** — политика по умолчанию делегирует account root, позволяя IAM-политикам давать доступ; без неё IAM не может предоставить использование.
- **Grants** — временное, программное делегирование (используется EBS, RDS при подключении зашифрованных томов).
- **Удаление** — плановое, период ожидания 7–30 дней; сначала отключите и следите за использованием через CloudTrail.
- **Квоты** — общий лимит частоты запросов на регион по всем криптографическим операциям; высокообъёмный S3 SSE-KMS throttle'ится без S3 Bucket Keys.

### Хранение секретов

| | Secrets Manager | SSM Parameter Store |
|---|---|---|
| Назначение | Секреты с ротацией | Конфигурация + секреты (`SecureString`) |
| Ротация | Встроенная через Lambda; управляемая для RDS/Aurora/Redshift | Нет встроенной |
| Репликация между регионами | Да | Нет |
| Размер | 64 КБ | 4 КБ standard, 8 КБ advanced |
| Стоимость | За секрет в месяц + вызовы API | Standard-тир бесплатен |
| Resource policy / межаккаунтный доступ | Да | Advanced-тир, шаринг через RAM |
| Использовать для | Креды БД, API-ключи, требующие ротации | Feature flags, endpoint'ы, редко меняющиеся секреты |

```bash
aws kms describe-key --key-id alias/app --query 'KeyMetadata.[KeyState,KeyManager,MultiRegion]'
aws kms get-key-policy --key-id alias/app --policy-name default
aws kms get-key-rotation-status --key-id alias/app
aws secretsmanager describe-secret --secret-id prod/db --query '[RotationEnabled,LastRotatedDate]'
aws secretsmanager get-secret-value --secret-id prod/db --query SecretString --output text
```

**Подводный камень:** KMS — зависимость, которая ломает DR — зашифрованные снапшоты, бэкапы и реплицированные объекты S3 бесполезны в другом регионе или аккаунте без ключа там и key policy, разрешающей это. Multi-Region ключи нужно создавать именно так — однорегиональный ключ нельзя конвертировать.

---

## Disaster Recovery

Полное рассмотрение: `deep-dives/aws-disaster-recovery-patterns.deep-dive.md`

- **RPO** — максимально допустимая потеря данных (время с последней восстановимой точки).
- **RTO** — максимально допустимое время восстановления сервиса.
- **Правило** — выводите оба из business impact (выручка/минута, регуляторика) прежде чем выбирать архитектуру; стоимость резко растёт по мере приближения обоих к нулю.

| Стратегия | Состояние standby-региона | RPO | RTO | Относительная стоимость | Действие при failover |
|---|---|---|---|---|---|
| Backup & Restore | Только бэкапы (копии AWS Backup, снапшоты, IaC) | Часы | Часы – день | Низкая | Развернуть всё из IaC, восстановить данные |
| Pilot Light | Данные реплицируются вживую; вычисления выключены или минимальны | Секунды – минуты | Десятки минут – часы | Средняя | Запустить/масштабировать вычисления, повысить БД, переключить DNS |
| Warm Standby | Полный стек работает на сниженной ёмкости | Секунды | Минуты | Высокая | Масштабировать, повысить БД, переключить трафик |
| Multi-Site Active-Active | Полная ёмкость, обслуживает трафик | Почти ноль | Почти ноль | Самая высокая (~2× prod) | Перестать направлять трафик в отказавший регион |

### Репликация данных по хранилищу

| Хранилище | Механизм между регионами | Типичный лаг / RPO |
|---|---|---|
| Aurora | Global Database (read-only вторичные регионы) | ~100 мс – 1 с; управляемый failover <1 мин |
| RDS | Межрегиональная read replica, межрегиональные автоматические бэкапы | Секунды – минуты |
| DynamoDB | Global Tables (multi-active) | <1 с типично |
| S3 | CRR (+ RTC для SLA 15 мин) | Минуты; без SLA без RTC |
| EBS / EC2 | Копирование снапшота, межрегиональная копия AWS Backup | Интервал снапшотов |
| EFS | Репликация EFS | ~15 мин |
| Secrets / keys | Репликация Secrets Manager, Multi-Region ключи KMS | Почти в реальном времени |

### Строительные блоки

- **AWS Backup** — централизованные планы по сервисам, межаккаунтные/межрегиональные копии, Vault Lock (compliance mode = неизменяемость, контроль от ransomware).
- **IaC** — standby-регион должен быть воспроизводим из кода; сам бэкенд состояния IaC — тоже зависимость DR.
- **Failover трафика** — записи Route 53 failover/latency, ARC routing controls, Global Accelerator (~30 с failover без кэширования DNS).
- **Паритет квот** — DR-региону нужны те же поднятые квоты (vCPU, IP, concurrency Lambda) до наступления события.
- **Тестирование** — tabletop → восстановление компонента → game day по failover региона; измеряйте реальные RPO/RTO; планируйте и тестируйте failback.
- **AWS FIS** — Fault Injection Service для скриптованных экспериментов со сбоями AZ/инстанса/API.

```bash
aws backup list-recovery-points-by-backup-vault --backup-vault-name prod-vault --max-results 10
aws backup describe-backup-vault --backup-vault-name prod-vault --query '[Locked,MinRetentionDays]'
aws rds describe-global-clusters --query 'GlobalClusters[].GlobalClusterMembers'
aws s3api get-bucket-replication --bucket my-bucket
```

> **Ключевая мысль:** бэкап, который никогда не восстанавливали, — это гипотеза. Сильнейший предиктор неудачного DR-инцидента — как давно он тестировался в последний раз — планируйте ежеквартальные game day с измеренными RTO/RPO.

**Подводный камень:** репликация добросовестно копирует и повреждения, и удаления. Репликация на уровне региона покрывает потерю региона; только point-in-time бэкапы с неизменяемым retention покрывают плохие деплои и ransomware — нужно и то, и другое.

---

## Well-Architected Framework

Полное рассмотрение: `deep-dives/aws-well-architected-review.deep-dive.md`

- **Что это** — набор вопросов по столпам и лучших практик для ревью workload'а; результат — список рисков, а не сертификат.
- **WA Tool** — инструмент в консоли, фиксирующий ответы по workload'у, линзы (Serverless, SaaS, Financial Services, Container Build), milestone'ы.
- **Уровни риска** — HRI (high-risk issue) и MRI (medium-risk issue) на вопрос.

| Столп | Ключевой вопрос | Типичная находка высокого риска |
|---|---|---|
| Operational Excellence | Можете ли вы безопасно эксплуатировать, наблюдать и менять это? | Нет runbook'ов; алярмы без владельца; ручные деплои |
| Security | Защищены ли и аудируются ли идентичности, данные и инфраструктура? | Долгоживущие access key; политики `Action: *`; непрочитанные находки GuardDuty |
| Reliability | Восстанавливается ли система после сбоя и справляется ли со спросом? | Single-AZ компоненты; непротестированные восстановления; нет запаса по квотам |
| Performance Efficiency | Правильного ли типа и размера ресурсы под нагрузку? | Типы инстансов, которые никогда не пересматривались; нет нагрузочного тестирования |
| Cost Optimization | Платите ли вы только за реально доставленную ценность? | Нет тегирования/аллокации; простаивающие ресурсы; нет Savings Plans |
| Sustainability | Минимизировано ли использование ресурсов для результата? | Избыточное резервирование; нет Graviton; данные хранятся вечно |

### Проведение ревью

1. Определите рамки одного workload'а, с владеющими инженерами и тем, кто носит пейджер.
2. Соберите свидетельства до сессии (credential report IAM, квоты, задачи бэкапа, покрытие тегами, алярмы).
3. Пройдитесь по столпам, запрашивая доказательства ("покажи мне последнее восстановление"), а не намерения ("у нас есть бэкапы").
4. Классифицируйте находки как HRI/MRI, оцените риск × усилие, превратите в задачи backlog с владельцами.
5. Проводите повторное ревью периодически (milestone) или после крупных архитектурных изменений.

```bash
aws iam generate-credential-report && aws iam get-credential-report --query Content --output text | base64 -d
aws service-quotas list-service-quotas --service-code ec2 --query 'Quotas[?QuotaName==`Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances`]'
aws resourcegroupstaggingapi get-resources --tag-filters Key=cost-center --query 'length(ResourceTagMappingList)'
aws wellarchitected list-workloads
```

**Подводный камень:** ревью, отвеченное по памяти, создаёт театр — каждое "да" должно быть подкреплено выводом команды или датированным артефактом, а HRI без владельцев и дат — это не находки, а трюизмы.

---

## Рычаги оптимизации затрат

См. `20-finops-cost-optimization` про полную дисциплину — аллокацию, тегирование, жизненный цикл Inform/Optimize/Operate.

| Рычаг | Типичная экономия | Механизм | На что обратить внимание |
|---|---|---|---|
| Savings Plans / RI | 30–72% на стабильных вычислениях | Обязательство на 1–3 года | Коммититься на минимум, а не на пик |
| Spot | до 90% | Свободная ёмкость, уведомление за 2 мин | Нужны диверсифицированные, stateless workload'ы |
| Graviton (Arm) | ~20% price-performance | Семейства инстансов `*g`, Lambda Arm | Multi-arch образы |
| Right-sizing | Разная, часто 20–40% | Compute Optimizer, данные утилизации | Метрикам памяти нужен агент CloudWatch |
| Расписания | ~65% для non-prod 9×5 | Останавливать dev/test вне рабочих часов | Stateful зависимости при рестарте |
| gp2 → gp3 | ~20% на EBS | Онлайн `modify-volume` | Перепроверять потребности в IOPS больших томов gp2 |
| S3 lifecycle / Intelligent-Tiering | 40–95% на холодных данных | Тирование старения данных | Плата за минимальную длительность и переходы |
| Gateway endpoints | Вся обработка NAT для S3/DynamoDB | Бесплатные endpoint'ы в таблице маршрутов | Политики endpoint'а могут блокировать доступ |
| Retention логов | Линейно с хранилищем | Retention на log group, класс IA | Требования compliance по хранению |
| Проектирование передачи данных | Часто неожиданная строка в счёте | Трафик в одной AZ, egress через CloudFront, PrivateLink | Межзональный трафик биллится в обе стороны |
| Уборка сирот | Небольшая, но постоянная | Неприсоединённые EBS, старые снапшоты, простаивающие EIP/LB | Снапшоты, лежащие в основе AMI |

### Передача данных

| Путь | Биллится? |
|---|---|
| Входящий из интернета | Бесплатно |
| В рамках одной AZ (приватный IP) | Бесплатно |
| Между AZ в регионе | Да, в каждом направлении |
| Через NAT Gateway | Обработка NAT за ГБ + обычная передача |
| Между регионами | Да, за ГБ |
| Наружу в интернет | Да, по уровням; egress через CloudFront обычно дешевле |
| Публичный адрес IPv4 | Почасовая плата за адрес (с 2024), включая используемые |

```bash
aws ce get-cost-and-usage --time-period Start=2026-11-01,End=2026-11-30 --granularity MONTHLY \
  --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE
aws ce get-savings-plans-coverage --time-period Start=2026-11-01,End=2026-11-30
aws compute-optimizer get-ec2-instance-recommendations --max-results 20
aws ec2 describe-volumes --filters Name=status,Values=available --query 'Volumes[].[VolumeId,Size,CreateTime]'
```

**Подводный камень:** `BlendedCost` усредняет ставки RI/SP по всей организации и скрывает, кому это выгодно — используйте unblended или amortized cost для showback, и CUR (Cost and Usage Report) для всего, что выходит за рамки итогов на уровне сервиса.

---

## Квоты и лимиты сервисов

- **Мягкая квота** — значение по умолчанию, поднимается через консоль/API Service Quotas или кейс в support; некоторые повышения занимают дни.
- **Жёсткий лимит** — фиксирован по дизайну (Lambda 30 мин, item DynamoDB 400 КБ, сообщение SQS 1 МиБ).
- **Область** — почти все квоты заданы на аккаунт на регион; DR и новые регионы стартуют со значениями по умолчанию.
- **Лимиты частоты API** — throttling на уровне аккаунта для control-plane API (`ThrottlingException`, `RequestLimitExceeded`); используйте повторы SDK с backoff и jitter.

| Квота | По умолчанию | Заметки |
|---|---|---|
| VPC на регион | 5 | Мягкая |
| Elastic IP на регион | 5 | Мягкая |
| On-Demand инстансы | По vCPU, на группу семейств | Самая частая причина "ASG не масштабировался" |
| Spot-инстансы | По vCPU | Отдельно от On-Demand |
| Security groups на ENI | 5 | Мягкая, до 16 |
| Правил на security group | 60 вход + 60 выход | Мягкая; произведение с SG на ENI ограничено |
| Маршрутов на таблицу | 500 | Мягкая, до 1 000 |
| IAM-ролей на аккаунт | 1 000 | Мягкая |
| Managed-политик на роль | 20 | Мягкая, до 25 |
| S3-бакетов на аккаунт | 10 000 | Мягкая |
| Параллельных выполнений Lambda | 1 000 на регион | Мягкая |
| EKS-кластеров на регион | 100 | Мягкая |
| `PutMetricData` CloudWatch | 500 TPS по умолчанию | Используйте EMF, чтобы избежать |

```bash
aws service-quotas list-service-quotas --service-code ec2 --query 'Quotas[].[QuotaName,Value]' --output table
aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384
aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-1216C47A --desired-value 512
aws service-quotas list-requested-service-quota-change-history --service-code ec2
```

- **Мониторинг** — многие квоты публикуют метрики `AWS/Usage`; настраивайте алярм через metric math `usage / SERVICE_QUOTA(usage) > 0.8`.

**Подводный камень:** повышения квот не наследуются новыми аккаунтами или регионами — аккаунт, выданный вчера, или DR-регион, задействованный сегодня, работает на значениях по умолчанию, пока кто-то их не поднимет. Используйте шаблоны запросов Service Quotas в Organizations, чтобы применять повышения к новым аккаунтам автоматически.

---

## Типичные паттерны production-сбоев

| Паттерн | Симптом | Первопричина | Профилактика |
|---|---|---|---|
| Кража кредов через SSRF с IMDSv1 | Креды роли используются с неизвестных IP (находка GuardDuty) | Приложение запрашивает `169.254.169.254/.../security-credentials/` от имени атакующего | Принудительный IMDSv2 (`--http-tokens required`), декларативная политика |
| Единственный NAT Gateway | Все AZ теряют egress при сбое одной AZ; высокий счёт за межзональный трафик | Один NAT на все приватные subnet | Один NAT на AZ, таблицы маршрутов на AZ |
| Исчерпание портов NAT | Прерывистые исходящие таймауты к одному API | >55k соединений к одному пункту назначения | Пулинг соединений, больше NAT IP, VPC endpoint'ы |
| 502 из-за keep-alive ALB | Низкие, прерывистые 502, хуже при низком трафике | Backend keep-alive < ALB idle timeout | Backend keep-alive > ALB idle timeout |
| Несоответствие health check ASG и ELB | LB никуда не маршрутизирует, ASG сообщает здоровье | Тип health check ASG `EC2` | Тип health check `ELB` с grace period |
| Немасштабируемый ASG | Desired растёт, инстансы не запускаются | Квота vCPU, `InsufficientInstanceCapacity`, плохой template | Алярмы по квотам, несколько типов/AZ, читать scaling activities |
| Слепота к failover RDS/Aurora | Минуты ошибок после 30–120-секундного failover | Нет повторов, DNS закэширован навсегда, закреплённые соединения | Повторы, короткий TTL DNS, RDS Proxy / умный драйвер |
| Горячая партиция DynamoDB | Throttling при запасе ёмкости таблицы | Partition key с низкой кардинальностью или на основе времени | Редизайн ключа, write sharding, Contributor Insights |
| Back-pressure от GSI | Записи в базовую таблицу throttle'ятся | Недо-резервированный GSI | Ёмкость GSI ≥ скорость записи базовой таблицы, on-demand |
| Дублирующая обработка SQS | Одно сообщение обрабатывается несколько раз | Visibility timeout < времени обработки | Visibility ≥ 6× timeout функции, идемпотентные потребители |
| Шторм соединений Lambda | `too many connections` в БД при всплеске | Каждая среда открывает своё соединение | RDS Proxy, ограничение reserved concurrency |
| Исчерпание IP в EKS | Поды застревают в `ContainerCreating` | Subnet подов заполнена (VPC CNI) | Prefix delegation, вторичный CIDR, более крупные subnet |
| Слишком широкое межаккаунтное доверие | Непреднамеренное принятие роли, найденное при аудите | Trust-политика доверяет `:root` аккаунта | Доверять конкретным ARN ролей, `ExternalId`, `PrincipalOrgID` |
| Region-deny SCP ломает глобальные сервисы | Вызовы IAM/Route 53/CloudFront проваливаются | Deny `aws:RequestedRegion` без исключений | Исключения `NotAction` для глобальных сервисов |
| Восстановление DR заблокировано KMS | Снапшоты/бэкапы бесполезны в DR-регионе | Нет пригодного ключа в DR-регионе, отсутствующая key policy | Ключи в регионе назначения или Multi-Region, протестированная межаккаунтная key policy |
| Логи, которые никогда не истекают | CloudWatch Logs доминирует в счёте | Retention по умолчанию — никогда не истекать | Org-wide политика retention |
| Рост стоимости версионированного бакета | "Пустой" бакет всё ещё стоит денег | Хранятся noncurrent-версии и delete-маркеры | Lifecycle истечения noncurrent-версий |
| Разрастание ссылок SG | Изменение в SG одной команды ломает доступ другой | SG, ссылающиеся на SG между командами/аккаунтами | Теги владения, prefix lists, ревью referenced SG перед изменениями |
| Однонаправленный путь TGW | SYN уходит, SYN/ACK никогда не возвращается | Отсутствующий обратный маршрут в TGW или egress VPC | Reachability Analyzer, ревью симметричности маршрутов |

> **Ключевая мысль:** большинство реальных простоев AWS — это не сбои AWS — это непроверенные значения по умолчанию (retention, тип health check, keep-alive, квоты, единственный NAT). Чеклист этих значений по умолчанию перед production предотвращает больше инцидентов, чем любой multi-region дизайн.

**Подводный камень:** AWS Health Dashboard сообщает о событиях на стороне AWS по аккаунту — проверяйте `aws health describe-events` (поддержка Business/Enterprise), прежде чем тратить час на доказательство, что виновата ваша собственная конфигурация, и наоборот, прежде чем винить AWS.

