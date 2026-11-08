# Deep Dive: Логика оценки IAM-политик

> **Область охвата:** как AWS принимает решение Allow или Deny для одного API-запроса — каждый
> тип политики, порядок и правила комбинирования, same-account vs cross-account, специфика KMS и
> role trust, условия, ABAC, и как отлаживать отказ. Базовые факты про IAM — в `../aws.md` (раздел
> IAM). Структура организации и стратегия SCP — в
> `multi-account-landing-zone-design.deep-dive.md`. Федерация рабочих нагрузок (OIDC → STS) — в
> `../../18-identity-access/deep-dives/workload-identity-federation-cloud.deep-dive.md`;
> общий дизайн policy-engine — в
> `../../18-identity-access/deep-dives/authorization-policy-engines-opa-cedar.deep-dive.md`;
> envelope-шифрование KMS — в
> `../../11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`.

---

## Оглавление

- [Контекст запроса](#контекст-запроса)
- [Типы политик](#типы-политик)
- [Алгоритм оценки](#алгоритм-оценки)
- [Same-account vs cross-account](#same-account-vs-cross-account)
- [Trust-политики ролей и принятие роли](#trust-политики-ролей-и-принятие-роли)
- [Политики ключей KMS и двойной замок](#политики-ключей-kms-и-двойной-замок)
- [SCP и RCP](#scp-и-rcp)
- [Permissions Boundaries](#permissions-boundaries)
- [Политики сессии](#политики-сессии)
- [Ловушки грамматики политик](#ловушки-грамматики-политик)
- [Ключи условий и операторы](#ключи-условий-и-операторы)
- [ABAC с тегами](#abac-с-тегами)
- [Confused deputy и сервисные принципалы](#confused-deputy-и-сервисные-принципалы)
- [Разобранный пример: кросс-аккаунтное шифрованное чтение S3](#разобранный-пример-кросс-аккаунтное-шифрованное-чтение-s3)
- [Отладка отказов](#отладка-отказов)
- [Справочник по эксплуатации](#справочник-по-эксплуатации)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Контекст запроса

Каждый подписанный API-вызов становится **контекстом запроса**, с которым сопоставляются политики.

| Элемент контекста | Пример | Сопоставляется с |
|---|---|---|
| Principal | `arn:aws:sts::111111111111:assumed-role/app/i-0abc` | `Principal`, `aws:PrincipalArn`, `aws:PrincipalTag/*` |
| Action | `s3:GetObject` | `Action` / `NotAction` |
| Resource | `arn:aws:s3:::data-bucket/reports/q3.csv` | `Resource` / `NotResource` |
| Окружение | source IP, VPC endpoint, время, TLS, регион | `aws:SourceIp`, `aws:SourceVpce`, `aws:CurrentTime`, `aws:SecureTransport`, `aws:RequestedRegion` |
| Данные ресурса | теги на целевом объекте | `aws:ResourceTag/*`, ключи сервиса (`s3:prefix`) |
| Данные запроса | устанавливаемые теги/значения | `aws:RequestTag/*`, `aws:TagKeys`, `iam:PermissionsBoundary` |

> **Ключевая мысль:** политики никогда не видят «пользователя». Они видят контекст из пар
> ключ-значение. Любой вопрос «почему это запрещено» — это вопрос «какой оператор политики
> совпал или не совпал с каким ключом контекста» — отладка означает реконструкцию контекста.

**Подводный камень:** один клик в консоли или один SDK-вызов может породить несколько API-действий
(например, листинг бакета в консоли вызывает `s3:ListAllMyBuckets`, `s3:GetBucketLocation`,
`s3:ListBucket`). Политика, разрешающая действие, о котором вы подумали, всё равно может
провалиться на сопутствующем действии — проверяйте CloudTrail на реальный `eventName`.

---

## Типы политик

| Тип | Прикрепляется к | Разрешает? | Ограничивает? | Область |
|---|---|---|---|---|
| **Identity-based** (managed, inline) | Пользователь, группа, роль | **Да** | — | Principal |
| **Resource-based** | Бакет, ключ, очередь, топик, роль (trust), Lambda, Secrets Manager, ECR | **Да** | — | Ресурс, может называть другие аккаунты |
| **Permissions boundary** | Пользователь или роль | Нет | **Да** — ограничивает identity-политики | Один principal |
| **SCP** (Organizations) | Root, OU, аккаунт | Нет | **Да** — ограничивает principal'ов в member-аккаунтах | Весь org, principal'ы |
| **RCP** (Organizations, ноябрь 2024) | Root, OU, аккаунт | Нет | **Да** — ограничивает доступ к ресурсам в member-аккаунтах | Весь org, ресурсы |
| **Session policy** | Передаётся в `AssumeRole*` / `GetFederationToken` | Нет | **Да** — ограничивает эту сессию | Одна сессия |
| **ACL** (S3, legacy) | Бакет/объект | Да | — | Кросс-аккаунтные гранты без JSON |
| **VPC endpoint policy** | Interface/gateway endpoint | Нет | **Да** — ограничивает трафик через этот endpoint | Сетевой путь |

> **Ключевая мысль:** разрешают только **identity-based** и **resource-based** политики (и
> legacy ACL). Всё остальное — фильтр. Пустой SCP или boundary не даёт доступ — он его убирает.

**Подводный камень:** политики VPC endpoint — забытый слой. Запрос, отклонённый с сообщением
«no VPC endpoint policy allows», успешен с ноутбука и проваливается из приватной подсети —
identity- и resource-политики в порядке, а политика endpoint'а — та самая ограничительная,
которая заменила дефолт.

---

## Алгоритм оценки

Задокументированный AWS поток для запроса (упрощённо; следуйте порядку сверху вниз):

```
                    ┌──────────────────────────────┐
контекст запроса ──►│ 1. Есть явный Deny в ЛЮБОЙ   │── да ──► DENY (финал)
                    │    применимой политике?      │
                    └──────────────┬───────────────┘
                                   │ нет
                    ┌──────────────▼───────────────┐
                    │ 2. Применяются RCP (ресурс   │── нет Allow ──► DENY (неявный)
                    │    в member-аккаунте)?       │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 3. Применяются SCP (principal│── нет Allow ──► DENY (неявный)
                    │    в member-аккаунте)?       │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 4. Resource-based политика   │── Allow (same account, см. заметки) ──► ALLOW
                    │    разрешает этот principal? │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 5. Identity-based политика   │── нет Allow ──► DENY (неявный)
                    │    разрешает?                │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 6. Permissions boundary      │── нет Allow ──► DENY (неявный)
                    │    (если задана) разрешает?  │
                    └──────────────┬───────────────┘
                    ┌──────────────▼───────────────┐
                    │ 7. Session policy (если есть)│── нет Allow ──► DENY (неявный)
                    │    разрешает?                │
                    └──────────────┬───────────────┘
                                   ▼
                                 ALLOW
```

### В виде формулы

```
В пределах одного аккаунта:
  ALLOW если и только если нет явного Deny
        И (RCP разрешает, если RCP применимы) И (SCP разрешает, если SCP применимы)
        И ( resource-политика разрешает principal
            ИЛИ (identity разрешает И boundary разрешает И session policy разрешает) )

Между аккаунтами:
  ALLOW если и только если нет явного Deny ни в одном из аккаунтов
        И SCP аккаунта-вызывающего разрешают И RCP аккаунта-ресурса разрешают
        И identity-политика (+ boundary + session policy) в аккаунте вызывающего разрешает
        И resource-политика в аккаунте-ресурсе разрешает вызывающего
```

### Нюанс resource-политики в пределах одного аккаунта

| Resource-политика называет | Ограничивают ли её implicit deny boundary/session policy? |
|---|---|
| ARN IAM-пользователя | Нет |
| ARN **сессии** роли (`assumed-role/...`) | Нет |
| ARN роли (`role/app`) | **Да** — boundary и session policy всё равно применяются |
| Аккаунт (`:root`) | Делегирует identity-политике — identity должна разрешать |

Это следует задокументированной логике оценки AWS; подтверждайте граничные случаи через policy
simulator, прежде чем полагаться на них.

**Подводный камень:** «явный Deny побеждает» применяется ко **всем** типам политик, включая SCP,
RCP, boundaries, session- и endpoint-политики. Deny с `Condition`, случайно совпадающим (например,
`aws:SourceIp` на запросах, прибывающих через сервис или VPC endpoint, где ключ отсутствует или
отличается), блокирует всё.

---

## Same-account vs cross-account

| Сценарий | Нужна identity-политика | Нужна resource-политика |
|---|---|---|
| Один аккаунт, S3/SQS/SNS/Lambda | Достаточно любой из двух | Достаточно любой из двух |
| Один аккаунт, **ключ KMS** | Только если key policy делегирует IAM | **Да** (key policy — авторитетна) |
| Один аккаунт, **role trust** | Только если trust называет `:root` | **Да** (trust policy) |
| Между аккаунтами, любой ресурс | **Да**, в аккаунте вызывающего | **Да**, в аккаунте ресурса |
| Между аккаунтами, ресурс без resource-политик (например, EC2, RDS) | — | Невозможно — принимайте роль в целевом аккаунте |

```json
// Политика бакета в аккаунте B (222222222222), разрешающая роль в аккаунте A
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowAccountAReader",
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/MyRoleInAccountA" },
    "Action": ["s3:GetObject"],
    "Resource": "arn:aws:s3:::account-b-bucket/*"
  }, {
    "Sid": "AllowList",
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/MyRoleInAccountA" },
    "Action": "s3:ListBucket",
    "Resource": "arn:aws:s3:::account-b-bucket"
  }]
}
```

- **ARN бакета vs объекта** — `s3:ListBucket` применяется к ARN бакета; `s3:GetObject` — к
  `bucket/*`. Перепутать их — самый распространённый баг S3-политик.
- **ARN роли в Principal разрешается в уникальный ID** — удаление и пересоздание роли приводит к
  тому, что политика показывает `AROA...` и больше не совпадает с новой ролью. Пересохраните
  политику после пересоздания ролей.
- **Object Ownership** — новые бакеты по умолчанию имеют `BucketOwnerEnforced` (с апреля 2023),
  отключая ACL; объекты, записанные между аккаунтами, принадлежат владельцу бакета.

**Подводный камень:** «у моей роли есть `s3:*` на `*`, почему кросс-аккаунтный доступ запрещён?» —
identity-политика лишь позволяет роли *попытаться* сделать вызов. Без политики бакета (и политики
ключа KMS, если SSE-KMS) в целевом аккаунте, называющей её, ответ всегда Deny.

---

## Trust-политики ролей и принятие роли

У роли два лица политик: **trust policy** (resource-based — кто может принять роль) и
**permission policies** (identity-based — что может делать сессия).

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::111111111111:role/ci-runner" },
    "Action": ["sts:AssumeRole", "sts:TagSession"],
    "Condition": {
      "StringEquals": { "sts:ExternalId": "b7f1c0de-vendor-42" },
      "StringLike": { "aws:PrincipalArn": "arn:aws:iam::111111111111:role/ci-*" }
    }
  }]
}
```

| Вызов принятия | Кто вызывает | Trust principal |
|---|---|---|
| `AssumeRole` | IAM principal | `"AWS": "<arn или account>"` |
| `AssumeRoleWithWebIdentity` | Держатель OIDC-токена (EKS IRSA, GitHub Actions, GitLab CI) | `"Federated": "arn:aws:iam::<acct>:oidc-provider/<issuer>"` + условия `sub`/`aud` |
| `AssumeRoleWithSAML` | Держатель SAML-утверждения | `"Federated": "arn:aws:iam::<acct>:saml-provider/<name>"` |
| Сервис | EC2, Lambda, задачи ECS | `"Service": "ec2.amazonaws.com"` и т.п. |

### Свойства сессии

| Свойство | Значение |
|---|---|
| `MaxSessionDuration` | 1–12 ч на роль (по умолчанию 1 ч) |
| Role chaining (роль → роль) | Сессия ограничена **1 часом** независимо от `MaxSessionDuration` |
| `sts:ExternalId` | Защита от confused-deputy для сторонних сервисов |
| `sts:SourceIdentity` | Сохраняемая идентичность через цепочку сессий, видна в CloudTrail |
| Теги сессии | Передаются через `sts:TagSession`, используемы как `aws:PrincipalTag/*` |

**Подводный камень:** OIDC trust-политика без условия `sub` доверяет **каждой** рабочей нагрузке
этого issuer'а — для GitHub Actions это каждый репозиторий на GitHub. Всегда прикрепляйте
`token.actions.githubusercontent.com:sub` (или эквивалент для GitLab/EKS) через `StringEquals` или
узкий `StringLike`.

---

## Политики ключей KMS и двойной замок

**Key policy** — основной авторитет для ключа KMS. IAM-политики учитываются только если key policy
делегирует аккаунту.

```json
{
  "Sid": "Enable IAM User Permissions",
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::222222222222:root" },
  "Action": "kms:*",
  "Resource": "*"
}
```

| Key policy содержит | IAM-политика сама по себе даёт `kms:Decrypt`? |
|---|---|
| Указанный выше оператор делегации root | **Да**, для principal'ов в этом аккаунте |
| Только именованных principal'ов | **Нет** — principal должен быть назван в key policy |
| Ни то, ни другое (заблокированный ключ) | Никто — восстановление требует обращения в AWS Support |

### Специфика механики KMS

- **Grants** — временные программные разрешения (`kms:CreateGrant`), используемые EBS, RDS и
  другими для использования ключа от вашего имени; список через `aws kms list-grants`.
- **`kms:ViaService`** — ограничить использование вызовами через сервис:
  `"kms:ViaService": "s3.ap-southeast-1.amazonaws.com"`.
- **`kms:EncryptionContext:*`** — привязать расшифровку к контексту (например, S3 передаёт
  `aws:s3:arn`).
- **Между аккаунтами** — key policy в аккаунте ключа называет внешний principal **и** identity-
  политика внешнего principal'а разрешает `kms:Decrypt` на ARN ключа.

```bash
aws kms get-key-policy --key-id <key-id> --policy-name default --output text
aws kms list-grants --key-id <key-id>
```

**Подводный камень:** ключи, созданные IaC с рукописной key policy, часто пропускают оператор
делегации root. Тогда ни одна IAM-политика в аккаунте не оказывает влияния на этот ключ, и ошибка
выглядит идентично отсутствующему IAM-разрешению.

---

## SCP и RCP

| | **SCP** | **RCP** (ноябрь 2024) |
|---|---|---|
| Ограничивает | Principal'ов в member-аккаунтах | Ресурсы в member-аккаунтах |
| Влияет на внешних principal'ов | Нет | **Да** — ограничивает доступ от кого угодно, включая другие org'и |
| Management-аккаунт | Не затрагивается | Не затрагивается |
| Service-linked роли | Не затрагиваются | — |
| Поддерживаемые сервисы | Все | Изначально S3, STS, KMS, SQS, Secrets Manager; список расширяется |
| Политика по умолчанию | Прикреплена `FullAWSAccess` | Прикреплена `RCPFullAWSAccess` |
| Макс. на цель | 10 | 5 |
| Размер | 10 240 символов | 5 120 символов |

### Наследование

```
Root          [FullAWSAccess]
 └─ OU prod   [FullAWSAccess, DenyRegionsOutsideApSoutheast]
     └─ Acct  [FullAWSAccess]

Эффективно = пересечение вдоль пути: действие должно быть разрешено на КАЖДОМ уровне
             и не запрещено ни на ОДНОМ уровне.
```

### SCP с deny-списком (распространённый паттерн)

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "DenyOutsideAllowedRegions",
    "Effect": "Deny",
    "NotAction": ["iam:*", "organizations:*", "sts:*", "support:*", "cloudfront:*", "route53:*", "budgets:*"],
    "Resource": "*",
    "Condition": {
      "StringNotEquals": { "aws:RequestedRegion": ["ap-southeast-1", "ap-southeast-5"] },
      "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/OrgBreakGlass" }
    }
  }]
}
```

### Паттерн data-perimeter через RCP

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
      "StringNotEqualsIfExists": { "aws:PrincipalOrgID": "o-exampleorgid" },
      "BoolIfExists": { "aws:PrincipalIsAWSService": "false" }
    }
  }]
}
```

- **Язык** — исторически операторы `Allow` в SCP не могли использовать `Condition` или конкретный
  `Resource`; AWS расширила поддержку языка SCP в 2025. Проверяйте текущую документацию, прежде
  чем полагаться на условные Allow.
- **Глобальные сервисы** — endpoint'ы `iam`, `organizations`, `route53`, `cloudfront`, `sts`
  разрешаются в `us-east-1`; SCP с региональным запретом должны исключать их через `NotAction`.

**Подводный камень:** SCP не применяются к management-аккаунту. Рабочие нагрузки в
management-аккаунте находятся вне любого guardrail'а — держите его пустым от рабочих нагрузок.

---

## Permissions Boundaries

Boundary ограничивает то, что identity-политики конкретного пользователя или роли могут
предоставить.

```
Эффективно = identity-политика ∩ boundary   (и нюанс resource-политики выше)

identity: s3:*, dynamodb:*, iam:*
boundary: s3:*, dynamodb:*, logs:*
результат: s3:*, dynamodb:*            (iam:* отброшено, logs:* никогда не предоставлялось)
```

### Паттерн self-service создания ролей

1. Платформа определяет `TeamBoundary` (запрет `iam:*` кроме собственного пути, запрет
   org/billing, разрешение ресурсов, помеченных тегом команды).
2. Команды получают `iam:CreateRole`/`iam:PutRolePolicy`/`iam:AttachRolePolicy` **только** с
   условием boundary.
3. Команды не могут убрать или изменить boundary.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "CreateRolesOnlyWithBoundary",
    "Effect": "Allow",
    "Action": ["iam:CreateRole", "iam:PutRolePermissionsBoundary"],
    "Resource": "arn:aws:iam::123456789012:role/team-a/*",
    "Condition": { "StringEquals": { "iam:PermissionsBoundary": "arn:aws:iam::123456789012:policy/TeamBoundary" } }
  }, {
    "Sid": "ManagePoliciesOnBoundedRoles",
    "Effect": "Allow",
    "Action": ["iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRolePolicy"],
    "Resource": "arn:aws:iam::123456789012:role/team-a/*",
    "Condition": { "StringEquals": { "iam:PermissionsBoundary": "arn:aws:iam::123456789012:policy/TeamBoundary" } }
  }, {
    "Sid": "NoBoundaryEscape",
    "Effect": "Deny",
    "Action": ["iam:DeleteRolePermissionsBoundary", "iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion"],
    "Resource": ["arn:aws:iam::123456789012:policy/TeamBoundary", "arn:aws:iam::123456789012:role/*"]
  }, {
    "Sid": "PassOnlyTeamRoles",
    "Effect": "Allow",
    "Action": "iam:PassRole",
    "Resource": "arn:aws:iam::123456789012:role/team-a/*"
  }]
}
```

**Подводный камень:** забыть запретить `iam:CreatePolicyVersion` на самой политике boundary даёт
команде возможность отредактировать boundary до `*`. Также ограничивайте `iam:PassRole` — без
этого команда может передать Lambda, которую контролирует, админ-роль и повысить привилегии.

---

## Политики сессии

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::222222222222:role/data-reader \
  --role-session-name ticket-review \
  --duration-seconds 3600 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::reports/2026/11/*"}]}'
```

| Свойство | Деталь |
|---|---|
| Inline `--policy` | До 2 048 символов (применяется лимит packed size) |
| Managed `--policy-arns` | До 10 |
| Эффект | Сессия = разрешения роли ∩ session policy |
| Применение | Least privilege на запрос, брокерские сервисы, multi-tenant SaaS |

**Подводный камень:** session policies не могут добавлять разрешения. Брокер, который «выдаёт»
арендатору дополнительный доступ через session policy, всё равно провалится, если самой роли его
не хватает — а роль, достаточно широкая для всех арендаторов, делает session policy единственной
изоляцией, так что тестируйте её как границу безопасности.

---

## Ловушки грамматики политик

| Элемент | Ловушка | Безопасное использование |
|---|---|---|
| `NotAction` + `Allow` | Разрешает **все остальные действия**, включая будущие сервисы | Только в Deny-операторах или с узким Resource |
| `NotPrincipal` + `Deny` | Должен перечислять ARN роли **и** ARN сессии, иначе запрещает principal, которого вы хотели исключить | Используйте `Principal: "*"` + `ArnNotLike aws:PrincipalArn` |
| `NotResource` + `Allow` | Разрешает всё, кроме нескольких ресурсов | Избегать |
| Wildcard в Principal | `"AWS": "*"` = кто угодно, включая анонимов для S3 | Сочетайте с условием `aws:PrincipalOrgID` |
| `"Version": "2008-10-17"` | Переменные политики (`${aws:username}`) не поддерживаются | Всегда `2012-10-17` |
| Регистр Action | Actions нечувствительны к регистру; ARN чувствительны к регистру | Копируйте ARN точно |
| Resource для list-операций | `s3:ListBucket` на `bucket/*` никогда не совпадает | ARN бакета для действий на уровне бакета |

### Множественные значения и ключи

| Структура | Логика |
|---|---|
| Несколько условий-**операторов** в одном операторе | AND |
| Несколько **ключей** под одним оператором | AND |
| Несколько **значений** для одного ключа | OR |
| Несколько **операторов** | Оцениваются независимо; любой Allow разрешает, любой Deny запрещает |

```json
"Condition": {
  "StringEquals": { "aws:RequestedRegion": ["ap-southeast-1", "ap-southeast-5"] },
  "Bool": { "aws:SecureTransport": "true" }
}
```

→ (регион — `ap-southeast-1` **ИЛИ** `ap-southeast-5`) **И** TLS.

**Подводный камень:** лимиты размера политики кусают раньше, чем логика — managed-политика
6 144 символа, inline-политики роли 10 240 символов совокупно, 20 managed-политик на роль по
умолчанию. Разбиение крупных политик по нескольким attachment'ам работает; сжатие через wildcard'ы
часто over-grant'ит.

---

## Ключи условий и операторы

### Операторы

| Семейство операторов | Примеры | Заметка |
|---|---|---|
| Строковые | `StringEquals`, `StringLike`, `StringNotEquals` | `Like` поддерживает `*` и `?` |
| ARN | `ArnLike`, `ArnEquals` | Предпочтительнее String для ARN |
| Числовые / дата | `NumericLessThan`, `DateGreaterThan` | — |
| Bool | `Bool` | `"true"` / `"false"` как строки |
| IP | `IpAddress`, `NotIpAddress` | CIDR |
| Null | `Null` | `"true"` = ключ отсутствует |
| `...IfExists` | `StringEqualsIfExists` | Совпадение, если ключ отсутствует |
| Операторы множеств | `ForAllValues:`, `ForAnyValue:` | Многозначные ключи (`aws:TagKeys`) |

### Высокоценные глобальные ключи

| Ключ | Применение | Ловушка |
|---|---|---|
| `aws:PrincipalOrgID` | Разрешить кому угодно в org'е | Отсутствует для сервисных principal'ов |
| `aws:SourceVpce` / `aws:SourceVpc` | Бакет только через endpoint | Присутствует только для запросов через endpoint |
| `aws:SourceIp` | Ограничение по офисному IP | **Отсутствует/бессмысленен через VPC endpoint'ы и сервисы AWS** |
| `aws:ViaAWSService` | Разрешить, когда сервис вызывает от вашего имени | Комбинировать с запретами по IP |
| `aws:CalledVia` | Какие сервисы были в цепочке (например, CloudFormation) | Многозначный |
| `aws:MultiFactorAuthPresent` / `aws:MultiFactorAuthAge` | Требовать недавнюю MFA | Отсутствует для долгосрочных ключей доступа → используйте `BoolIfExists` осторожно |
| `aws:SecureTransport` | Запретить HTTP | — |
| `aws:RequestedRegion` | Региональные guardrail'ы | Глобальные сервисы отображают us-east-1 |
| `aws:SourceArn` / `aws:SourceAccount` | Защита от confused-deputy для сервисных principal'ов | — |
| `aws:PrincipalIsAWSService` | Исключить сервисные principal'ы из perimeter-запретов | — |

```json
{
  "Sid": "DenyNonOfficeUnlessViaService",
  "Effect": "Deny",
  "Action": "*",
  "Resource": "*",
  "Condition": {
    "NotIpAddress": { "aws:SourceIp": ["203.0.113.0/24"] },
    "Bool": { "aws:ViaAWSService": "false" }
  }
}
```

**Подводный камень:** `"Bool": {"aws:MultiFactorAuthPresent": "false"}` в Deny **не** ловит
долгосрочные ключи доступа — ключ отсутствует, а не ложный. Используйте
`"BoolIfExists": {"aws:MultiFactorAuthPresent": "false"}`, чтобы запретить оба случая.

---

## ABAC с тегами

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "SameTeamOnly",
    "Effect": "Allow",
    "Action": ["ec2:StartInstances", "ec2:StopInstances", "ec2:RebootInstances"],
    "Resource": "arn:aws:ec2:*:*:instance/*",
    "Condition": { "StringEquals": { "aws:ResourceTag/team": "${aws:PrincipalTag/team}" } }
  }, {
    "Sid": "TagOnCreateWithOwnTeam",
    "Effect": "Allow",
    "Action": ["ec2:RunInstances", "ec2:CreateTags"],
    "Resource": ["arn:aws:ec2:*:*:instance/*", "arn:aws:ec2:*:*:volume/*"],
    "Condition": {
      "StringEquals": { "aws:RequestTag/team": "${aws:PrincipalTag/team}" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["team", "env", "service"] }
    }
  }, {
    "Sid": "RunInstancesSupportingResources",
    "Effect": "Allow",
    "Action": "ec2:RunInstances",
    "Resource": ["arn:aws:ec2:*:*:subnet/*", "arn:aws:ec2:*:*:security-group/*",
                 "arn:aws:ec2:*:*:network-interface/*", "arn:aws:ec2:*::image/*", "arn:aws:ec2:*:*:key-pair/*"]
  }, {
    "Sid": "NoRetagging",
    "Effect": "Deny",
    "Action": ["ec2:CreateTags", "ec2:DeleteTags"],
    "Resource": "*",
    "Condition": { "Null": { "aws:ResourceTag/team": "false" }, "StringNotEquals": { "aws:ResourceTag/team": "${aws:PrincipalTag/team}" } }
  }]
}
```

| | RBAC (списки ARN) | ABAC (теги) |
|---|---|---|
| Новый ресурс | Обновление политики | Тег при создании |
| Новая команда | Новая роль + политика | Та же политика, новое значение тега |
| Аудит | Прочитать политику | Прочитать политику **и** каждый тег |
| Режим сбоя | Разрастание политик | Дрейф тегов = дрейф привилегий |
| Поддержка | Все сервисы | Зависит от сервиса и действия — проверяйте service authorization reference |

> **Ключевая мысль:** в ABAC граница безопасности смещается от документов политик к **тому, кто
> может писать теги**. Заблокируйте `CreateTags`/`TagResource` для ключей тегов авторизации и
> берите теги principal'а из IdP (сессионные теги SAML/OIDC), чтобы пользователи не могли сами
> назначить себе команду.

**Подводный камень:** многие действия не поддерживают `aws:ResourceTag` (например, некоторые
`List*`/`Describe*`). Чистая ABAC-политика молча запрещает их; добавляйте явные операторы без
тегов для read-only действий обнаружения.

---

## Confused deputy и сервисные принципалы

```
 Аккаунт атакующего ──"пожалуйста, обработай бакет X"──► Сервис (deputy) ──использует свой принципал──► Ваш бакет X
                                                                           (ваша политика доверяет сервису)
```

- **Проблема** — resource-политика, доверяющая `Service: sns.amazonaws.com`, позволяет топикам SNS
  в **любом** аккаунте публиковать в вашу очередь.
- **Исправление** — всегда сочетайте сервисные principal'ы с `aws:SourceArn` и/или
  `aws:SourceAccount`.

```json
{
  "Effect": "Allow",
  "Principal": { "Service": "sns.amazonaws.com" },
  "Action": "sqs:SendMessage",
  "Resource": "arn:aws:sqs:ap-southeast-1:111122223333:orders",
  "Condition": { "ArnEquals": { "aws:SourceArn": "arn:aws:sns:ap-southeast-1:111122223333:order-events" } }
}
```

| Сторонний участник между аккаунтами | Контроль |
|---|---|
| SaaS-вендор принимает вашу роль | Уникальный `sts:ExternalId` на клиента |
| Сервис AWS пишет в ваш бакет (логи, CloudTrail) | `aws:SourceArn` + `aws:SourceAccount` |
| Внутри org | `aws:PrincipalOrgID` / `aws:ResourceOrgID` |

**Подводный камень:** `aws:SourceArn` заполняется только когда сервис действует от имени ресурса.
Для прямых вызовов principal'а он отсутствует — Deny, завязанный на нём через `StringNotEquals`
(без `IfExists`), блокирует обычных вызывающих.

---

## Разобранный пример: кросс-аккаунтное шифрованное чтение S3

**Постановка:** роль `etl` в аккаунте A (111111111111) читает `s3://reports-b/2026/` в аккаунте B
(222222222222). Объекты используют SSE-KMS с CMK `k-b` в аккаунте B. Оба аккаунта в одной org;
prod OU SCP ограничивает регионы `ap-southeast-1`.

### Необходимые операторы

| № | Где | Тип политики | Оператор |
|---|---|---|---|
| 1 | A | Identity (роль `etl`) | Allow `s3:GetObject` на `arn:aws:s3:::reports-b/*`, `s3:ListBucket` на бакет |
| 2 | A | Identity (роль `etl`) | Allow `kms:Decrypt` на `arn:aws:kms:ap-southeast-1:222222222222:key/k-b` |
| 3 | B | Bucket policy | Allow principal `arn:aws:iam::111111111111:role/etl` те же действия S3 |
| 4 | B | KMS key policy | Allow principal `role/etl` `kms:Decrypt` (опционально `kms:ViaService` s3) |
| 5 | Org | SCP (A) | Регион разрешён, нет запрета на s3/kms |
| 6 | Org | RCP (B), если есть | Principal в org → разрешено |
| 7 | A (если используется) | VPC endpoint policy | Разрешает бакет `reports-b` |

### Трассировка оценки для `GetObject reports-b/2026/q3.csv`

| Шаг | Проверка | Результат |
|---|---|---|
| Явный deny | Нет ни в identity A, ни в SCP, ни в bucket B, ни в RCP, ни в endpoint | проходит |
| SCP (A) | `FullAWSAccess` + запрет по региону не сработал (`ap-southeast-1`) | проходит |
| RCP (B) | `aws:PrincipalOrgID` совпадает | проходит |
| Identity (A) | Оператор 1 | Allow |
| Resource (B) | Оператор 3 | Allow |
| S3 → KMS `Decrypt` (через S3, от имени `etl`) | Операторы 2 + 4 | Allow |
| **Итог** | | **200 OK** |

### Варианты сбоя

| Отсутствует | Наблюдаемая ошибка |
|---|---|
| Оператор 3 | `AccessDenied` от S3, вызов KMS не сделан |
| Оператор 4 | `AccessDenied` от S3 — сообщение упоминает KMS / `kms:Decrypt` в недавних SDK; CloudTrail в B показывает отклонённый `Decrypt` |
| Оператор 2 | То же самое, CloudTrail в A/B показывает implicit deny identity-политики |
| `ListBucket` на ARN бакета | `GetObject` отсутствующего ключа возвращает 403, а не 404 |
| Endpoint policy | `AccessDenied ... no VPC endpoint policy allows` |

**Подводный камень:** отказ KMS проявляется как S3 `AccessDenied`, отправляя людей чинить политику
бакета на часы. Проверяйте CloudTrail в аккаунте **ключа** на события `Decrypt` с `errorCode`.

---

## Отладка отказов

### Порядок расследования

1. **Прочитайте сообщение об ошибке** — многие сервисы теперь указывают тип политики:
   `with an explicit deny in a service control policy`,
   `because no identity-based policy allows the s3:GetObject action`,
   `because no resource-based policy allows`, `no VPC endpoint policy allows`,
   `no permissions boundary allows`.
2. **Декодируйте закодированные сообщения** (EC2 и некоторые другие):
   `aws sts decode-authorization-message --encoded-message <msg>` (требует
   `sts:DecodeAuthorizationMessage`).
3. **Подтвердите, кто вы** — `aws sts get-caller-identity`; переходы на IRSA/instance-role —
   распространённое явление.
4. **CloudTrail** — найдите событие, прочитайте `errorCode`, `errorMessage`,
   `userIdentity.arn`, `sessionContext`, `vpcEndpointId`, `sourceIPAddress`.
5. **Симулируйте** — проверьте identity + resource + boundary через simulator.
6. **Пройдите по слоям** — явный deny → SCP/RCP → resource → identity → boundary → session →
   endpoint.

```bash
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111111111111:role/etl \
  --action-names s3:GetObject kms:Decrypt \
  --resource-arns arn:aws:s3:::reports-b/2026/q3.csv \
  --query 'EvaluationResults[].[EvalActionName,EvalDecision,MatchedStatements[].SourcePolicyId]'

aws iam simulate-custom-policy \
  --policy-input-list file://identity.json \
  --permissions-boundary-policy-input-list file://boundary.json \
  --resource-policy file://bucket.json \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::reports-b/2026/q3.csv

aws cloudtrail lookup-events \
  --lookup-attributes AttributeKey=EventName,AttributeValue=GetObject \
  --start-time 2026-11-30T01:00:00Z --max-results 20
```

### Покрытие инструментами

| Инструмент | Identity | Resource | Boundary | SCP | RCP | Endpoint | Заметка |
|---|---|---|---|---|---|---|---|
| Сообщение об ошибке | — | — | — | — | — | — | Самый быстрый указатель; покрытие зависит от сервиса |
| Policy simulator | Да | Если предоставлена | Да | Частично, зависит от контекста | Проверьте документацию | Нет | Уже, чем production-оценка |
| CloudTrail | Истина в последней инстанции | | | | | | Data-события (объекты S3) должны быть включены |
| Access Analyzer validation | Линт | Линт | | | | | `validate-policy` находит проблемы грамматики/безопасности |
| Access Analyzer custom checks | `check-no-new-access`, `check-access-not-granted` | | | | | | CI-gate для изменений политик |
| Access Analyzer unused access (2023) | Неиспользуемые роли, ключи, разрешения | | | | | | Урезание до least-privilege |

```bash
aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://identity.json
aws accessanalyzer check-no-new-access --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY
```

**Подводный камень:** IAM eventually consistent. Роль, созданная и использованная в пределах
секунд (CI создаёт роль, затем сразу же принимает её), периодически проваливается с `AccessDenied`
или `InvalidClientTokenId`. Добавьте короткий retry с backoff, а не считайте первый сбой багом
политики.

---

## Справочник по эксплуатации

### Лимиты

| Параметр | По умолчанию |
|---|---|
| Размер managed-политики | 6 144 символа |
| Inline-политики на роль (совокупно) | 10 240 символов |
| Inline-политики на пользователя / группу (совокупно) | 2 048 / 5 120 символов |
| Managed-политик на роль / пользователя | 20 (можно повысить до 25) / 10 (можно повысить до 20) |
| Размер trust policy | 2 048 символов (можно повысить до 8 192) |
| Версий managed-политики | 5 |
| Размер SCP / RCP | 10 240 / 5 120 символов |
| SCP / RCP на цель | 10 / 5 |
| Длительность сессии роли | 1–12 ч; 1 ч при цепочке |
| Inline session policy | 2 048 символов |

### Шпаргалка решений

| Вопрос | Ответ |
|---|---|
| SCP разрешает? | Нет — только фильтрует |
| Boundary разрешает? | Нет — только фильтрует |
| Один аккаунт, bucket policy разрешает ARN роли, identity молчит | Разрешено (с учётом boundary/session для ARN роли) |
| Между аккаунтами, identity разрешает, bucket молчит | Запрещено |
| KMS, key policy никого не называет, IAM разрешает | Запрещено, если нет делегации root |
| Явный Deny в SCP, явный Allow везде ещё | Запрещено |
| SCP на management-аккаунте | Не применяется |

---

## Вопросы для собеседования и повторения

1. **Пройдитесь по порядку оценки IAM.** — Явный deny где угодно → RCP → SCP → resource policy →
   identity → boundary → session; implicit deny по умолчанию.
2. **Может ли SCP предоставлять разрешения?** — Нет. SCP и boundaries только фильтруют; identity-
   и resource-политики предоставляют.
3. **Кросс-аккаунтное чтение S3 запрещено, хотя у роли есть `s3:*`. Почему?** — Bucket policy в
   целевом аккаунте тоже должна разрешать; добавьте KMS key policy, если SSE-KMS.
4. **Почему IAM-политика с `kms:Decrypt` не даёт эффекта?** — В key policy отсутствует оператор
   делегации root; key policy авторитетна.
5. **SCP vs RCP?** — SCP ограничивает principal'ов в ваших аккаунтах; RCP ограничивает доступ к
   ресурсам в ваших аккаунтах, включая от внешних principal'ов.
6. **Как позволить командам безопасно создавать роли?** — Обязательный permissions boundary через
   условие `iam:PermissionsBoundary`, запрет редактирования boundary, ограничение `iam:PassRole`.
7. **Что не так с `NotAction` в Allow?** — Предоставляет все остальные действия, включая будущие.
8. **Почему `aws:SourceIp` ломает запросы через VPC endpoint?** — Запросы через endpoint'ы несут
   приватные IP (или вообще никакие для сервисных вызовов); используйте `aws:SourceVpce` /
   `aws:ViaAWSService`.
9. **Как обеспечить MFA также и для ключей доступа?** — `BoolIfExists` на
   `aws:MultiFactorAuthPresent` false в Deny.
10. **В чём риск confused-deputy с сервисными principal'ами?** — Ресурс любого аккаунта может
    использовать сервис против вас; добавьте `aws:SourceArn`/`aws:SourceAccount`.
11. **Почему OIDC trust-политики должны закреплять `sub`?** — Иначе любая рабочая нагрузка от
    этого issuer'а может принять роль.
12. **Самый быстрый источник истины для отказа?** — Фраза типа политики в сообщении об ошибке,
    затем `errorMessage` в CloudTrail нужного аккаунта.
