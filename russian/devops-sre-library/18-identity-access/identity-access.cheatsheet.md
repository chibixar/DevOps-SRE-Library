# Identity & Access — Шпаргалка

## AuthN vs AuthZ

| | AuthN | AuthZ |
|---|---|---|
| Вопрос | Кто ты? | Что тебе разрешено делать? |
| Механизм | Пароль, сертификат, биометрия, токен | RBAC, ABAC, policy |

---

## Роли OAuth2

| Роль | Описание |
|---|---|
| Resource Owner | Пользователь, которому принадлежат данные |
| Client | Приложение, запрашивающее доступ |
| Authorization Server | Аутентифицирует пользователя, выдаёт токены |
| Resource Server | Хостит защищённый ресурс, валидирует токены |

---

## Типы грантов OAuth2

| Грант | Сценарий | Статус |
|---|---|---|
| Authorization Code + PKCE | Стандартный вход web/mobile | Текущая best practice |
| Client Credentials | Service-to-service (M2M) | Текущий |
| Refresh Token | Новый access token без повторного запроса | Текущий |
| Implicit | Устаревший флоу для SPA | Deprecated (draft OAuth 2.1 убирает) |
| Resource Owner Password Credentials | Клиент напрямую обрабатывает пароль | Deprecated |

---

## OAuth2 vs OIDC

OAuth2 = только авторизация (без идентичности). OIDC = OAuth2 + ID Token (JWT) = аутентификация.

Access Token → для Resource Server. ID Token → для Client (доказывает идентичность).

---

## Чеклист валидации JWT

1. Проверить подпись (явный allowlist алгоритмов — никогда не доверять полю `alg` самого токена)
2. Проверить, что `exp` не прошёл
3. Проверить, что `iss` совпадает с ожидаемым authorization server
4. Проверить, что `aud` совпадает с этим конкретным client/resource server
5. Проверить `nbf`, если присутствует

---

## OAuth2/OIDC vs SAML

| | OAuth2/OIDC | SAML |
|---|---|---|
| Формат | JSON (JWT) | XML |
| Сценарий | Современный web/mobile, API-аутентификация | Enterprise SSO, legacy |
| Mobile-friendly | Хорошо | Плохо |

---

## Типы флоу SSO

| Тип | Начинается на |
|---|---|
| SP-initiated | Service Provider (более чистая модель безопасности) |
| IdP-initiated | Портал Identity Provider (выше риск replay) |

---

## Механизмы MFA по устойчивости к фишингу

| Механизм | Устойчив к фишингу? |
|---|---|
| SMS/voice OTP | Нет — уязвим к SIM-swap |
| TOTP (authenticator app) | Нет — фишингуем через real-time relay |
| Push-уведомление | Нет — атаки MFA fatigue |
| Аппаратный ключ FIDO2/WebAuthn | Да — криптографический challenge, привязанный к origin |

---

## Быстрый справочник команд/конфигов

| Паттерн | Назначение |
|---|---|
| `jwt.decode(token, key, algorithms=["RS256"])` | Безопасно — явный allowlist алгоритмов |
| `AssumeRoleWithWebIdentity` | OIDC-федерация в AWS (workload identity); job в GitHub нужно `permissions: id-token: write` |

---

## Подводные камни (в одну строку)

- «Залогинен» ≠ «авторизован» — отсутствующий контроль доступа на уровне функций — реальная категория OWASP.
- OAuth2 сам по себе НИЧЕГО не доказывает об идентичности пользователя — это конкретно ID Token из OIDC.
- Уязвимость JWT `alg: none` — верификатор должен явно ограничивать принимаемые алгоритмы.
- Атака algorithm confusion: публичный ключ используется как общий секрет HS256, если alg не закреплён.
- SAML XML Signature Wrapping — подписанный элемент присутствует, но обрабатывается другой элемент.
- IAM trust policy без ограничения по `sub`/условию = слишком разрешительная федерация. Репозитории GitHub, созданные после 15.07.2026, используют `repo:OWNER@ID/REPO@ID:...`.
- Отсутствующая валидация `aud` = токен, выпущенный для другого приложения, всё равно принимается.
- Не вся MFA одинаково устойчива к фишингу — указывайте КАКОЙ именно тип для критичных контекстов.
