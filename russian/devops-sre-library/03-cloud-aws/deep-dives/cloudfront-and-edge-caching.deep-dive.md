# Deep Dive: внутреннее устройство CloudFront и Edge Caching

> **Область охвата:** как CloudFront маршрутизирует, ключует, хранит и ревалидирует объекты;
> подключение к origin и failover; edge compute; контроль доступа; и как отлаживать проблемы
> hit ratio и 5xx. Базовые факты про CloudFront в `../aws.md` (раздел CloudFront). Общая теория
> кеширования в `../../15-architecture-patterns/deep-dives/caching-strategies.deep-dive.md`; anycast
> и глобальное управление трафиком в
> `../../02-networking/deep-dives/anycast-and-global-traffic-management.deep-dive.md`;
> правила WAF в `../../11-security/deep-dives/waf-and-l7-protection.deep-dive.md`; DNS-алиасинг в
> `route53-and-dns-strategies.deep-dive.md`.

---

## Оглавление

- [Путь запроса через edge](#путь-запроса-через-edge)
- [Cache Behaviors как edge-роутер](#cache-behaviors-как-edge-роутер)
- [Нормализация ключа кеша](#нормализация-ключа-кеша)
- [Cache Policy vs Origin Request Policy vs Response Headers Policy](#cache-policy-vs-origin-request-policy-vs-response-headers-policy)
- [Разрешение TTL и Cache-Control](#разрешение-ttl-и-cache-control)
- [Ревалидация, устаревший контент и схлопывание запросов](#ревалидация-устаревший-контент-и-схлопывание-запросов)
- [Origin Shield](#origin-shield)
- [Подключение к origin и таймауты](#подключение-к-origin-и-таймауты)
- [Origin Groups и Failover](#origin-groups-и-failover)
- [S3-origin'ы и Origin Access Control](#s3-originы-и-origin-access-control)
- [Signed URL и Signed Cookies](#signed-url-и-signed-cookies)
- [Edge Compute](#edge-compute)
- [TLS, домены и сертификаты](#tls-домены-и-сертификаты)
- [Инвалидация vs версионированные активы](#инвалидация-vs-версионированные-активы)
- [Разбор примера: диагностика низкого коэффициента попаданий в кеш](#разбор-примера-диагностика-низкого-коэффициента-попаданий-в-кеш)
- [Режимы отказа и отладка](#режимы-отказа-и-отладка)
- [Операционный справочник](#операционный-справочник)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## Путь запроса через edge

```
 Viewer ──DNS (dxxxx.cloudfront.net, anycast-like latency routing)──► nearest POP
                                                                         │
                              ┌──────────────────────────────────────────┤
                              │ viewer-request: CloudFront Function / L@E│
                              │ WAF (if attached), geo restriction        │
                              │ signed URL / cookie validation            │
                              └──────────────────────────────────────────┤
                                                                         ▼
                                                                 POP cache lookup
                                                    hit ◄────────────────┤ miss
                                                                         ▼
                                                    Regional Edge Cache (REC) lookup
                                                    hit ◄────────────────┤ miss
                                                                         ▼
                                                    Origin Shield (optional, one region)
                                                    hit ◄────────────────┤ miss
                                                                         │ origin-request L@E
                                                                         ▼
                                                                      Origin
```

| Уровень | Количество (примерно, меняется со временем) | Роль |
|---|---|---|
| POP / edge-локация | Сотни по всему миру (750+) | Терминация TLS, viewer-функции, первый кеш |
| Regional Edge Cache | ~13 | Больший, дольше живущий кеш, общий для многих POP |
| Origin Shield | Один выбранный регион на origin | Единая воронка к origin, схлопывает промахи |

### Что обходит REC

- **Proxy-методы** — `PUT`, `POST`, `PATCH`, `DELETE` и некешируемый `OPTIONS` идут от POP
  напрямую к origin.
- **Динамические запросы**, определённые как некешируемые в момент запроса (например, cache policy
  `CachingDisabled`), идут POP → origin.
- **Функции Lambda@Edge, обращённые к origin** выполняются на уровне REC, поэтому запускаются
  только на промахах.

> **Ключевая мысль:** CloudFront полезен даже при коэффициенте попаданий 0% — TLS терминируется
> рядом с viewer'ом, а плечо POP-to-origin едет по магистрали AWS по долгоживущим,
> предварительно прогретым соединениям. Динамический API за CloudFront часто получает более
> низкий p99, чем прямое обращение к ALB от удалённых viewer'ов.

**Подводный камень:** `PriceClass_100` / `PriceClass_200` исключают POP в некоторых регионах ради
экономии — viewer'ы там обслуживаются ближайшим включённым POP, что может добавить 100+ мс для
Азиатско-Тихоокеанского региона или Южной Америки. Проверьте, где находятся ваши пользователи,
прежде чем ограничивать price class.

---

## Cache Behaviors как edge-роутер

У дистрибуции есть один behavior по умолчанию (`*`) плюс до 25 упорядоченных поведений по
шаблону пути по умолчанию (квота, повышаема). Оценка — **первое совпадение в порядке списка**.

| Behavior | Шаблон пути | Origin | Cache policy | Viewer protocol |
|---|---|---|---|---|
| 0 | `/api/*` | `api-alb` | `CachingDisabled` | `https-only` |
| 1 | `/static/*` | `assets-s3` | `CachingOptimized` | `redirect-to-https` |
| 2 | `/img/*` | `images-s3` + функция изображений | кастомная, ключ на `w` и `q` | `redirect-to-https` |
| по умолчанию | `*` | `ssr-origin` | кастомная, короткий TTL | `redirect-to-https` |

### Правила шаблонов пути

- **Регистрозависимые** — `/Images/*` не совпадает с `/images/logo.png`.
- **Символы подстановки** — `*` совпадает с любыми символами, включая `/`; `?` совпадает ровно с
  одним символом.
- **Порядок важен** — поставьте `/api/v2/*` перед `/api/*`; и консоль, и API соблюдают порядок
  списка.
- **Нет regex** — маршрутизация по заголовкам или строкам запроса требует CloudFront Function,
  переписывающей URI или выбирающей origin (изменение origin из Functions добавлено в 2024).

**Подводный камень:** широкий шаблон, указанный рано (`/*.js`), захватывает `/api/config.js` до
behavior `/api/*` — ответ API тогда кешируется с TTL для статических активов. Пересматривайте
порядок behaviors при добавлении нового шаблона.

---

## Нормализация ключа кеша

**Ключ кеша** решает, являются ли два запроса одним и тем же объектом. По умолчанию: host (домен
дистрибуции) + нормализованный путь. Cache policy может добавить конкретные строки запроса,
заголовки и cookie.

```json
{
  "CachePolicyConfig": {
    "Name": "api-cache-policy",
    "MinTTL": 1,
    "DefaultTTL": 86400,
    "MaxTTL": 31536000,
    "ParametersInCacheKeyAndForwardedToOrigin": {
      "EnableAcceptEncodingGzip": true,
      "EnableAcceptEncodingBrotli": true,
      "QueryStringsConfig": { "QueryStringBehavior": "whitelist", "QueryStrings": { "Quantity": 2, "Items": ["page", "sort"] } },
      "HeadersConfig": { "HeaderBehavior": "whitelist", "Headers": { "Quantity": 1, "Items": ["Accept-Language"] } },
      "CookiesConfig": { "CookieBehavior": "none" }
    }
  }
}
```

### Кардинальность перемножается

```
cache entries per path = Π (distinct values of each key dimension)

path /products/123 with:
  query page ∈ {1..20}            → 20
  query sort ∈ {price, name, new} → 3
  Accept-Language normalised to 5 values → 5
  Accept-Encoding normalised {br, gzip, identity} → 3
                                            = 900 entries for one logical page
```

| Измерение | Доступные поведения | Распространённая ошибка |
|---|---|---|
| Строки запроса | `none`, `whitelist`, `allExcept`, `all` | `all` с трекинговыми параметрами (`utm_*`, `fbclid`, `gclid`) |
| Заголовки | `none`, `whitelist` | Ключевание на `User-Agent` (тысячи значений) |
| Cookie | `none`, `whitelist`, `allExcept`, `all` | `all` — каждый аналитический cookie фрагментирует кеш |
| Accept-Encoding | Нормализованные флаги в policy | Добавление `Accept-Encoding` как сырого заголовка вместо флагов |

- **Нормализуйте перед ключеванием** — CloudFront Function может свернуть
  `Accept-Language: en-GB,en;q=0.9` в `en`, или убрать параметры `utm_*`, перед поиском в кеше.
- **Предпочитайте производные заголовки `CloudFront-*`** — у `CloudFront-Viewer-Country`,
  `CloudFront-Is-Mobile-Viewer` всего несколько значений каждый; у `User-Agent` — тысячи.

> **Ключевая мысль:** каждое измерение в ключе кеша должно соответствовать чему-то, от чего
> реально зависит **тело ответа** origin. «Origin это читает» — недостаточно — для этого служит
> origin request policy.

**Подводный камень:** порядок строк запроса — часть ключа — `?a=1&b=2` и `?b=2&a=1` — разные
записи. Сортируйте параметры в viewer-request функции, или на клиенте, если вызывающие стороны
не консистентны.

---

## Cache Policy vs Origin Request Policy vs Response Headers Policy

| Policy | Контролирует | Влияет на ключ кеша | Типичная managed policy |
|---|---|---|---|
| **Cache policy** | Ключ кеша + TTL + флаги сжатия | **Да** | `CachingOptimized`, `CachingDisabled` |
| **Origin request policy** | Доп. значения, отправляемые только в origin | **Нет** | `AllViewer`, `AllViewerExceptHostHeader`, `CORS-S3Origin` |
| **Response headers policy** | Заголовки, добавляемые в ответы viewer'у | Нет | `SecurityHeadersPolicy`, `CORS-With-Preflight` |

```
Viewer request headers/cookies/query
            │
            ├── in cache policy ──────────► cache key  AND forwarded to origin
            ├── in origin request policy ─► forwarded to origin only
            └── neither ──────────────────► dropped before origin
```

- **Legacy-настройки** — «Legacy cache settings» (`ForwardedValues`) на behavior объединяют ключ и
  пересылку; всё пересылаемое ключуется. Мигрируйте на policy, чтобы их разделить.
- **Заголовок Host** — пересылка `Host` в origin S3 или API Gateway ломает маршрутизацию на origin
  (он ожидает своё собственное имя хоста). Именно для этого существует
  `AllViewerExceptHostHeader`.
- **Response headers policy** — добавляет HSTS, CSP, CORS, `Server-Timing` без изменений origin;
  `Server-Timing` раскрывает `cdn-cache-hit`, `cdn-pop`, `cdn-upstream-layer` для RUM.

**Подводный камень:** с `CachingDisabled` без origin request policy CloudFront почти ничего не
пересылает — cookie, большинство заголовков и строки запроса отбрасываются. API внезапно теряют
`Authorization` или сессионные cookie. Прикрепите `AllViewerExceptHostHeader` (или конкретную
policy) к некешируемым поведениям API.

---

## Разрешение TTL и Cache-Control

CloudFront вычисляет TTL объекта из заголовков origin, ограничивая его cache policy.

```
origin sends Cache-Control: s-maxage / max-age, or Expires?
   │
   ├── yes → ttl = s-maxage (preferred) else max-age else Expires
   │          ttl = clamp(ttl, MinTTL, MaxTTL)
   │
   └── no  → ttl = DefaultTTL
```

| Заголовок origin | MinTTL = 0 | MinTTL > 0 |
|---|---|---|
| нет | DefaultTTL | DefaultTTL |
| `max-age=60` | 60 (если в пределах Max) | max(60, MinTTL) |
| `s-maxage=300, max-age=60` | 300 в CloudFront; браузер видит max-age 60 | max(300, MinTTL) |
| `no-cache` / `no-store` / `private` | **Не кешируется** | **Кешируется на MinTTL** |
| `max-age=999999999` | MaxTTL | MaxTTL |

### Разбор примера

Cache policy `MinTTL=0, DefaultTTL=3600, MaxTTL=86400`:

| Ответ | Эффективный TTL CloudFront |
|---|---|
| `/index.html` с `Cache-Control: max-age=30` | 30 с |
| `/app.3f9a1c.js` с `Cache-Control: max-age=31536000, immutable` | 86 400 с (обрезано до MaxTTL) |
| `/api/me` с `Cache-Control: private` | не кешируется |
| `/robots.txt` без заголовка | 3600 с |

- **Кеширование ошибок** — ответы 4xx/5xx кешируются на `ErrorCachingMinTTL` (по умолчанию 10 с),
  если не переопределено в кастомных error responses. Короткий сбой origin в 1 секунду может
  отдавать закешированные 503 в течение 10 с.
- **Методы** — по умолчанию кешируются только `GET` и `HEAD`; `OPTIONS` опционально по behavior.
- **`Vary`** — CloudFront не строит варианты кеша из `Vary`; варьируют объект только значения в
  ключе кеша. `Vary: Accept-Encoding` обрабатывается через флаги сжатия.

**Подводный камень:** установка `MinTTL > 0` на behavior, обслуживающий персонализированные
страницы, заставляет CloudFront кешировать ответы `Cache-Control: private` — страница аккаунта
одного пользователя отдаётся следующему. Держите `MinTTL = 0` на любом behavior, который может
нести пользовательский контент.

---

## Ревалидация, устаревший контент и схлопывание запросов

### Условная ревалидация

Когда закешированный объект истекает, но всё ещё хранится, CloudFront отправляет условный запрос:

```
CloudFront ──GET /logo.png, If-None-Match: "abc", If-Modified-Since: ...──► origin
origin     ──304 Not Modified (no body)───────────────────────────────────► CloudFront
                                                    logged as RefreshHit, TTL restarted
```

- **Требует валидаторов** — origin должен присылать `ETag` или `Last-Modified`. S3 присылает оба.
- **Дёшево** — 304 экономят исходящий трафик и CPU origin, но всё равно стоят круговой поездки.

### Директивы устаревания (поддерживаются с 2023)

| Директива | Эффект в CloudFront |
|---|---|
| `stale-while-revalidate=60` | Отдавать устаревшее до 60 с, пока асинхронно получается свежая копия |
| `stale-if-error=300` | Отдавать устаревшее до 300 с, если origin вернул 5xx или недоступен |

```http
Cache-Control: max-age=60, stale-while-revalidate=30, stale-if-error=86400
```

### Схлопывание запросов

- **Механизм** — конкурентные промахи на один и тот же ключ кеша на одном уровне кеша
  объединяются в один запрос к origin; остальные ждут его.
- **Отключено, когда** — ключ кеша включает значения высокой кардинальности, или ответ не
  кешируем (`CachingDisabled`, `no-store` с MinTTL 0). Тогда каждый запрос идёт в origin.
- **Thundering herd** — популярный объект, истекающий сразу на всех POP, схлопывается на уровне
  POP/REC, а не глобально; Origin Shield превращает это в один запрос.

**Подводный камень:** origin, который возвращает `no-store` на ошибках и дефолт на успехе,
заставляет схлопывание работать только на happy path — во время инцидента каждый запрос достигает
origin одновременно. `stale-if-error` — самый эффективный заголовок устойчивости для
закешированного контента.

---

## Origin Shield

```
 Without Origin Shield                         With Origin Shield (region: ap-southeast-1)

 POP-SIN ─► REC-SIN ─┐                          POP-SIN ─► REC-SIN ─┐
 POP-NRT ─► REC-NRT ─┼─► origin (3 fetches)     POP-NRT ─► REC-NRT ─┼─► Shield ─► origin (1 fetch)
 POP-SYD ─► REC-SYD ─┘                          POP-SYD ─► REC-SYD ─┘
```

| Используйте Origin Shield, когда | Пропустите, когда |
|---|---|
| Origin дорог в расчёте на запрос (трансформация изображений, SSR, упаковка медиа) | Трафик уже из одной географии, обслуживаемой одним REC |
| Несколько CDN или несколько дистрибуций делят один origin | Контент в основном некешируем |
| Живое видео со множеством одновременных зрителей | Стоимость доп. платы за запрос превышает экономию на origin |

- **Выбирайте регион ближе к origin**, а не к пользователям.
- **Логи** показывают `OriginShieldHit` в `x-edge-detailed-result-type`.

**Подводный камень:** Origin Shield добавляет плату за каждый запрос, достигающий его (все
промахи REC). Для статического сайта с 95% hit — почти не имеет значения; для API с 20% hit и
большим объёмом трафика это может превысить экономию на origin. Смоделируйте это перед включением
глобально.

---

## Подключение к origin и таймауты

| Настройка | Диапазон | По умолчанию | Примечания |
|---|---|---|---|
| `ConnectionAttempts` | 1–3 | 3 | На origin, до failover/504 |
| `ConnectionTimeout` | 1–10 с | 10 с | TCP+TLS connect на попытку |
| `OriginReadTimeout` (таймаут ответа) | 1–60 с | 30 с | До 180 с через увеличение квоты |
| `OriginKeepaliveTimeout` | 1–60 с | 5 с | Время простоя до того, как CloudFront закроет соединение с origin |
| `OriginProtocolPolicy` | `http-only`, `https-only`, `match-viewer` | — | `match-viewer` удваивает пулы соединений |
| `OriginSSLProtocols` | TLSv1.2, TLSv1.1, TLSv1, SSLv3 | TLSv1.2 | Должно пересекаться с origin |

### Худший случай времени до 504

```
ConnectionAttempts × ConnectionTimeout = 3 × 10 s = 30 s per origin
with an origin group: primary 30 s + secondary 30 s = 60 s before the viewer sees an error
```

- **Снижайте для API** — `ConnectionAttempts: 1`, `ConnectionTimeout: 2` даёт сбой подключения
  за 2 секунды, затем failover.
- **Взаимодействие с keep-alive** — таймаут простоя origin должен быть **больше**
  `OriginKeepaliveTimeout`, иначе origin закроет соединение, которое CloudFront собирается
  переиспользовать → 502. Дефолт ALB 60 с против 5 с CloudFront безопасен; дефолтный
  `keepAliveTimeout` Node.js в 5 с равен этому и гонится с ним (см.
  `elb-alb-nlb-internals.deep-dive.md`).

### VPC origin'ы (добавлены в 2024)

- **Что** — CloudFront достаёт ALB, NLB или EC2 в **приватных подсетях** без публичного endpoint.
- **Зачем** — убирает паттерн «публичный ALB + SG по prefix-list + секретный заголовок».
- **До VPC origins** — ограничьте SG ALB управляемым prefix-list
  `com.amazonaws.global.cloudfront.origin-facing` и добавьте кастомный заголовок origin,
  проверяемый правилом ALB.

**Подводный камень:** у origin-facing prefix list CloudFront много записей; он считается как
десятки правил против квоты правил security group (по умолчанию 60 входящих на SG). Добавление
его к SG, уже близкой к лимиту, завершается неудачей.

---

## Origin Groups и Failover

```json
{
  "OriginGroups": {
    "Quantity": 1,
    "Items": [{
      "Id": "primary-failover",
      "FailoverCriteria": { "StatusCodes": { "Quantity": 4, "Items": [500, 502, 503, 504] } },
      "Members": { "Quantity": 2, "Items": [{ "OriginId": "primary-alb" }, { "OriginId": "secondary-alb" }] }
    }]
  }
}
```

| Свойство | Поведение |
|---|---|
| Триггер | Настроенные коды статуса, **либо** сбой подключения/таймаут к primary |
| Область | **На каждый запрос** — нет липкого переключения, нет состояния здоровья |
| Методы | Только `GET`, `HEAD`, `OPTIONS` — записи никогда не failover'ятся |
| Подходящие коды | 400, 403, 404, 416, 500, 502, 503, 504 |
| Участники | Ровно два |

- **Каждый запрос сначала платит задержку сбоя primary** — с дефолтными таймаутами это до 30 с.
  Ужесточите `ConnectionTimeout` и `ConnectionAttempts` на primary.
- **403/404 как коды failover** — полезно для кросс-региональных пар S3, где отсутствующий объект
  в primary возвращает 403, потому что политика бакета скрывает существование.
- **Записи** — `POST` к упавшему primary вернёт ошибку; multi-region write failover требует
  Route 53 или Global Accelerator (см. `aws-disaster-recovery-patterns.deep-dive.md`).

**Подводный камень:** failover origin group невидим в обычных метриках — CloudFront сообщает
успех, если ответил secondary. Ставьте аларм на собственные метрики ошибок primary origin, или
логируйте `x-edge-detailed-result-type`, иначе вы обнаружите, что primary был недоступен неделю.

---

## S3-origin'ы и Origin Access Control

| | **OAC** (2022, текущий) | **OAI** (legacy) |
|---|---|---|
| Подписание | SigV4 | Legacy identity |
| Объекты SSE-KMS | **Поддерживается** (с key policy) | Не поддерживается |
| Все регионы, вкл. opt-in | Да | Нет (более новые регионы) |
| `PUT`/`POST` в S3 | Да | Ограниченно |
| Principal в политике бакета | `Service: cloudfront.amazonaws.com` + `AWS:SourceArn` | OAI canonical user / ARN |

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowCloudFrontOAC",
    "Effect": "Allow",
    "Principal": { "Service": "cloudfront.amazonaws.com" },
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::assets-prod/*",
    "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E2ABCDEXAMPLE" } }
  }]
}
```

- **KMS** — политика ключа должна разрешать `kms:Decrypt` для principal `cloudfront.amazonaws.com`
  с тем же условием `AWS:SourceArn` (см. `iam-policy-evaluation.deep-dive.md`, раздел KMS).
- **REST endpoint, не website endpoint** — OAC работает только с REST endpoint бакета
  (`bucket.s3.region.amazonaws.com`). Website endpoint S3 — это кастомный HTTP origin и не может
  использовать OAC.
- **Отсутствующий объект = 403** — без `s3:ListBucket` S3 возвращает 403 вместо 404. Сопоставьте
  это кастомным error response, либо выдайте `ListBucket`, чтобы возвращать честные 404.

**Подводный камень:** SPA обычно маппят 403 → `/index.html` с 200 для поддержки client-side
роутинга. Это также превращает настоящие ошибки доступа (неправильная политика бакета после
рефакторинга) в тихий 200 с оболочкой приложения — инцидент выглядит как «пустая страница», а не
«доступ запрещён».

---

## Signed URL и Signed Cookies

| | Signed URL | Signed cookies |
|---|---|---|
| Гранулярность | Один объект на URL | Шаблон пути, много объектов |
| Доставка | Query-параметры `Expires`/`Policy`, `Signature`, `Key-Pair-Id` | Cookie `CloudFront-Expires`/`CloudFront-Policy`, `CloudFront-Signature`, `CloudFront-Key-Pair-Id` |
| Типы политики | Canned (только истечение) или custom (начало, диапазон IP, wildcard-ресурс) | Те же |
| Лучше всего для | Загрузки, единичные файлы, клиенты без cookie jar | Платные зоны, HLS/DASH со множеством сегментов |

### Управление ключами

- **Trusted key groups** (текущее) — публичные ключи загружаются в CloudFront, управляются через
  IAM; без участия root-пользователя; ротация добавлением нового ключа в группу.
- **Trusted signers / пары ключей CloudFront** (legacy) — требуют root-пользователя; избегать.

```bash
aws cloudfront sign \
  --url https://media.example.com/videos/intro.mp4 \
  --key-pair-id K2JCJMDEHXQW5F \
  --private-key file://private_key.pem \
  --date-less-than 2026-12-01T00:00:00Z
```

- **Порядок валидации** — подпись валидируется на POP **до** поиска в кеше; неверная подпись
  никогда не доходит до кеша или origin.
- **Ключ кеша** — параметры подписи не должны быть частью ключа кеша, иначе каждый signed URL —
  уникальный объект. С `QueryStringBehavior: whitelist`, исключающим их, это происходит
  автоматически; с `all` — подтвердите в логах, что попадания происходят между разными подписями.

**Подводный камень:** signed URL с долгим сроком действия — это bearer-токен — у всех, у кого есть
ссылка, есть доступ до истечения. Используйте короткий срок (минуты) с кастомными политиками,
ограничивающими `IpAddress`, где у клиентов стабильные IP, и signed cookies, ограниченные
максимально узким путём.

---

## Edge Compute

| | **CloudFront Functions** | **Lambda@Edge** |
|---|---|---|
| Среда выполнения | JavaScript (cloudfront-js 1.0 / 2.0) | Node.js, Python |
| Триггеры | Viewer request, viewer response | Viewer req/resp, origin req/resp |
| Выполняется на | POP | REC (origin events) / POP-регион (viewer events) |
| Макс. выполнение | Субмиллисекундный бюджет | 5 с viewer, 30 с origin |
| Память | 2 МБ | 128 МБ (viewer) – 10 240 МБ (origin) |
| Доступ к сети / телу | Нет сети, нет тела | Сеть есть, тело (с ограничениями) |
| Размер пакета | 10 КБ | 1 МБ viewer / 50 МБ origin |
| Разворачивается из | Любой регион (глобально) | Только **us-east-1**, реплицируется |
| Хранилище данных | CloudFront KeyValueStore (2023) | Любой сервис AWS через сеть |
| Относительная стоимость | ~1/6 от Lambda@Edge за запрос | Выше; за запрос + длительность |

### Типичное разделение

| Задача | Использовать |
|---|---|
| Редиректы, переписывание URL, нормализация заголовков, очистка ключа кеша | CloudFront Functions |
| Валидация JWT (без сети, ключ в KVS) | CloudFront Functions |
| Выбор origin по заголовку/cookie | CloudFront Functions (изменение origin) или L@E origin-request |
| Ресайз изображений, аутентификация с вызовом IdP, инспекция тела | Lambda@Edge origin-request |

```javascript
// CloudFront Function (cloudfront-js-2.0): strip tracking params, normalise language
function handler(event) {
  var req = event.request;
  var qs = req.querystring;
  for (var k in qs) { if (k.startsWith('utm_') || k === 'fbclid' || k === 'gclid') { delete qs[k]; } }
  var al = req.headers['accept-language'];
  req.headers['accept-language'] = { value: (al && al.value.substring(0, 2) === 'de') ? 'de' : 'en' };
  return req;
}
```

**Подводный камень:** логи Lambda@Edge идут в CloudWatch Logs в **регионе, где функция
выполнялась**, с именем `/aws/lambda/us-east-1.<function-name>`. Отладка означает поиск в регионе
ближе к viewer'у, а не в us-east-1.

---

## TLS, домены и сертификаты

| Пункт | Правило |
|---|---|
| Регион ACM-сертификата | **us-east-1** для CloudFront, независимо от региона origin |
| SNI | По умолчанию, бесплатно; все современные клиенты |
| Dedicated IP (legacy-клиенты без SNI) | Ежемесячная плата за дистрибуцию (исторически 600 USD/мес) |
| Security policy | Рекомендуемый минимум `TLSv1.2_2021` |
| Протоколы viewer | HTTP/1.1, HTTP/2, HTTP/3 (QUIC, opt-in с 2022) |
| Альтернативные доменные имена (CNAME) | Должны покрываться прикреплённым сертификатом |
| DNS | Route 53 alias A/AAAA на дистрибуцию (zone ID `Z2FDTNDATAQYW2`) |
| TLS origin | Сертификат origin должен совпадать с доменным именем origin (или `Host`, если пересылается) и вести к публичному CA |

- **Дублирующийся CNAME** — один и тот же альтернативный домен не может быть на двух
  дистрибуциях; перенос домена между дистрибуциями требует валидации через TXT или трюков с
  wildcard.
- **Staging-дистрибуции** (continuous deployment, 2022) — направляют процент или
  выбранную заголовком долю трафика на staging-копию перед продвижением изменений конфигурации.

**Подводный камень:** CloudFront к origin использует **доменное имя origin** для SNI и валидации
сертификата. Указание origin на DNS-имя ALB, когда сертификат ALB покрывает только
`api.example.com`, даёт 502 `SSL certificate does not match`. Используйте доменное имя origin,
покрываемое сертификатом origin, или кастомный домен, CNAME'нутый на ALB.

---

## Инвалидация vs версионированные активы

| | Инвалидация | Версионированные/хешированные имена файлов |
|---|---|---|
| Механизм | `create-invalidation --paths "/app.js"` | Деплой `app.3f9a1c.js`, ссылка из HTML |
| Бесплатный тариф | Первые 1000 путей/месяц, затем за путь | Бесплатно |
| Wildcard | `/*` считается как один путь | н/д |
| Распространение | Секунды — несколько минут, не атомарно | Мгновенно при обновлении HTML |
| Лимиты конкурентности | ~3000 путей или 15 wildcard-путей в процессе на дистрибуцию | н/д |
| Браузерные кеши | **Не затрагиваются** — только CloudFront | Новый URL обходит браузерный кеш |
| Откат | Повторная инвалидация после редеплоя | Указать HTML назад на старый хеш, старые файлы всё ещё существуют |

```bash
aws cloudfront create-invalidation --distribution-id E2ABCDEXAMPLE --paths "/index.html" "/manifest.json"
aws cloudfront get-invalidation --distribution-id E2ABCDEXAMPLE --id I2J0I21PCUYOIK
```

### Паттерн деплоя

1. Загружайте хешированные активы с `Cache-Control: public, max-age=31536000, immutable`.
2. Загружайте `index.html` с `Cache-Control: no-cache` (или `max-age=60`) — единственный
   изменяемый файл.
3. Инвалидируйте только `/index.html`, если короткий TTL неприемлем.
4. Держите предыдущие хешированные активы минимум один цикл TTL HTML, чтобы страницы в полёте
   не возвращали 404.

**Подводный камень:** инвалидация не затрагивает браузерные кеши или кеши промежуточных прокси.
Деплой, исправленный инвалидацией `/*`, всё ещё отдаёт сломанный `app.js` пользователям, чей
браузер закешировал его с длинным `max-age` — только новое имя файла достигает их.

---

## Разбор примера: диагностика низкого коэффициента попаданий в кеш

**Симптом:** страница листинга товаров за CloudFront показывает коэффициент попаданий в кеш
**12%** (`CacheHitRate`, дополнительные метрики включены), против ожидаемых 85%+ для общего
контента листинга.

**Шаг 1 — осмотреть policy behavior**

```bash
aws cloudfront get-distribution-config --id E123EXAMPLE \
  --query 'DistributionConfig.CacheBehaviors.Items[?PathPattern==`/products/*`].[CachePolicyId,OriginRequestPolicyId]'
aws cloudfront get-cache-policy --id <policy-id> \
  --query 'CachePolicy.CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.CookiesConfig'
```

- Результат: `CookieBehavior: all`, унаследовано из policy, изначально написанной для поведения,
  зависящего от сессии, и с тех пор ни разу не пересмотренной.

**Шаг 2 — количественная оценка фрагментации**

| Cookie | Отличных значений наблюдается |
|---|---|
| ALB-липкость `AWSALB` | ~уникально на посетителя |
| `_ga` | ~уникально на посетителя |
| `_fbp` | ~уникально на посетителя |
| A/B-корзина `ab` | 4 |

- Кардинальность ключа кеша ≈ число посетителей × 4. Кеш фактически персональный.
- Коэффициент 12% — это посетители, перезагружающие собственную страницу, а не разделение кеша.

**Шаг 3 — подтверждение в логах**

```sql
-- Athena over standard logs: misses for the same URI within one minute
SELECT date_trunc('minute', from_iso8601_timestamp(concat(date,'T',time,'Z'))) AS m,
       cs_uri_stem, count(*) AS misses
FROM cloudfront_logs
WHERE x_edge_result_type = 'Miss' AND cs_uri_stem LIKE '/products/%'
GROUP BY 1, 2 ORDER BY misses DESC LIMIT 20;
```

- Много промахов для идентичного URI в минуту от разных клиентов; отличаются только cookie.
- Шаблоны origin проверены: нет рендеринга, зависящего от cookie, на страницах листинга.

**Шаг 4 — исправление**

| Изменение | Почему |
|---|---|
| Cache policy `CookieBehavior: none` | Страница не зависит от cookie |
| Origin request policy, пересылающая только cookie `ab` | Origin по-прежнему логирует A/B-корзину |
| A/B-варианты делаются на клиенте или через CloudFront Function, устанавливающую заголовок с 4 значениями, ключуемый | Удерживает вариативность ограниченной |

**Шаг 5 — ожидаемый результат**

```
hit ratio ≈ 1 − (distinct keys × refreshes per TTL) / requests
          ≈ 1 − (2,000 listing URLs × 4 variants × 24 refreshes/day) / 4,000,000 requests/day
          ≈ 1 − 192,000 / 4,000,000 ≈ 95 %
```

- Наблюдаемое восстановление до 85–90%+ в пределах одного цикла TTL; частота запросов к origin
  падает ~в 8 раз.

---

## Режимы отказа и отладка

### Первый взгляд: заголовки ответа

```bash
curl -sI https://www.example.com/products/123 | egrep -i 'x-cache|x-amz-cf-pop|x-amz-cf-id|age|via|cache-control'
# x-cache: Hit from cloudfront
# x-amz-cf-pop: SIN2-P3
# x-amz-cf-id: 3Xc...==          <- quote this to AWS Support
# age: 412                       <- seconds since cached at this tier
```

| `x-edge-result-type` / `X-Cache` | Значение |
|---|---|
| `Hit` | Отдано из edge-кеша |
| `RefreshHit` | Истёк, ревалидирован 304 |
| `Miss` | Получено из REC/Shield/origin |
| `LimitExceeded` | Превышена квота дистрибуции |
| `CapacityExceeded` | 503 из-за ёмкости POP |
| `Error` | Ошибка origin или CloudFront |
| `Redirect` | Редирект HTTP → HTTPS |

### Таблица симптомов

| Симптом | Вероятная причина | Проверка / исправление |
|---|---|---|
| 502 `SSL certificate does not match` | Несовпадение сертификата origin и доменного имени origin | Выровнять доменное имя origin, SAN сертификата |
| 502 периодически при переиспользовании keep-alive | Таймаут простоя origin ≤ keep-alive CloudFront | Поднять таймаут простоя origin выше 5 с / настроенного значения |
| 504 через ~30 с | Origin медленный; `OriginReadTimeout` 30 с | Профилировать origin; поднимать таймаут только для долгих эндпоинтов |
| 504 через ~30 с при подключении | Origin недоступен (SG, NACL) | Prefix list в SG; VPC origin |
| 403 от origin S3 | Политика бакета, `SourceArn` OAC, политика ключа KMS | CloudTrail на бакете; политика ключа |
| 403 `The request could not be satisfied` | Блок WAF, geo-ограничение, неверная подпись | Логи WAF, `x-edge-detailed-result-type` |
| Пользователи видят чужие данные | Закеширован персонализированный ответ (MinTTL > 0, отсутствующий cookie в ключе) | MinTTL 0, `private`, пересмотр ключа кеша |
| Старый контент после деплоя | Длинный TTL на изменяемом пути; браузерный кеш | Хешированные имена файлов; `no-cache` на HTML |
| Низкий hit ratio | Ключ высокой кардинальности | Разбор примера выше |
| API теряет заголовок аутентификации | `CachingDisabled` без origin request policy | Прикрепить `AllViewerExceptHostHeader` |

### Логи и метрики

| Источник | Задержка | Применение |
|---|---|---|
| Standard logs (S3; v2 в CloudWatch Logs / Firehose с 2024) | Минуты | Анализ Athena, сверка биллинга |
| Real-time logs (Kinesis Data Streams) | Секунды | Живые дашборды hit ratio и ошибок |
| Метрики CloudWatch (`us-east-1`, `Region=Global`) | 1 мин | `Requests`, `4xxErrorRate`, `5xxErrorRate`, `BytesDownloaded` |
| Дополнительные метрики (платные) | 1 мин | `CacheHitRate`, `OriginLatency`, частота ошибок по статусам |

**Подводный камень:** метрики CloudFront живут только в **us-east-1**. Дашборды и алармы,
построенные в регионе origin, ничего не показывают — распространённая путаница «метрики
пропали».

---

## Операционный справочник

### Цифры, которые стоит запомнить

| Пункт | Значение |
|---|---|
| Бесплатные пути инвалидации | 1000/месяц |
| Таймаут чтения origin по умолчанию | 30 с (макс. 60, 180 через квоту) |
| Таймаут подключения × попытки по умолчанию | 10 с × 3 |
| Keep-alive origin по умолчанию | 5 с (макс. 60) |
| Error caching min TTL по умолчанию | 10 с |
| Участники origin group | 2 |
| Cache behaviors на дистрибуцию | 25 квота по умолчанию |
| Диапазон размера сжатия | 1000 Б – 10 000 000 Б |
| Пакет / память CloudFront Functions | 10 КБ / 2 МБ |
| Таймаут Lambda@Edge viewer / origin | 5 с / 30 с |
| Регион ACM-сертификата | us-east-1 |
| ID hosted zone alias Route 53 | `Z2FDTNDATAQYW2` |

### Рецепты Cache-Control

| Контент | Заголовок |
|---|---|
| Хешированные статические активы | `public, max-age=31536000, immutable` |
| HTML-оболочка | `no-cache` или `max-age=60, stale-while-revalidate=30` |
| Публичный эндпоинт листинга API | `public, s-maxage=30, max-age=0, stale-if-error=300` |
| Персонализированный | `private, no-store` с MinTTL 0 |
| Страницы ошибок | Кастомный error response TTL 5–10 с |

---

## Вопросы для собеседования и ревью

1. **Почему CloudFront помогает полностью некешируемому API?** — Терминация TLS рядом с viewer'ом,
   пулы keep-alive соединений по магистрали AWS, WAF/shield на краю.
2. **Cache policy vs origin request policy?** — Cache policy определяет ключ и TTL; origin request
   policy пересылает доп. значения в origin без фрагментации кеша.
3. **Origin присылает `Cache-Control: no-store`, а MinTTL = 60. Что происходит?** — CloudFront
   кеширует на 60 с; MinTTL переопределяет no-store/no-cache/private.
4. **Чем failover origin-group отличается от DNS-failover?** — На каждый запрос, без состояния
   здоровья, только GET/HEAD/OPTIONS; каждый запрос платит задержку сбоя primary.
5. **Что вызывает периодические 502, исчезающие при повторе?** — Гонка keep-alive: origin закрывает
   простаивающие соединения на или до таймаута keep-alive CloudFront.
6. **Почему hit ratio падает после включения A/B-тестирования?** — Новый cookie или заголовок в
   ключе кеша умножает записи; ключуйте на ограниченное нормализованное значение вместо этого.
7. **OAC vs OAI?** — OAC использует SigV4, поддерживает SSE-KMS и все регионы; OAI — legacy.
8. **Где должен жить сертификат CloudFront?** — ACM в us-east-1.
9. **Почему предпочитать хешированные имена файлов инвалидациям?** — Нет гонки распространения, нет
   стоимости, достигает браузерных кешей, мгновенный откат.
10. **CloudFront Functions vs Lambda@Edge для валидации JWT?** — Functions, если валидация локальна
    (ключ в KeyValueStore); Lambda@Edge, если нужно вызывать IdP.
11. **Когда Origin Shield стоит дороже, чем экономит?** — Высокообъёмный трафик с низким hit ratio,
    где плата за запрос shield перевешивает снижение нагрузки на origin.
12. **Где логи Lambda@Edge?** — CloudWatch Logs в регионе, выполнившем функцию, группа логов с
    префиксом `us-east-1.`.
