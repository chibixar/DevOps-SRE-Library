# Глубокое погружение: API Gateway и паттерн Backend-For-Frontend (BFF)

## API Gateway: единая входная точка для сквозных задач

API Gateway располагается перед набором backend-сервисов и централизует задачи, которые иначе пришлось бы дублировать внутри каждого отдельного сервиса: аутентификацию/авторизацию, rate limiting, терминацию TLS, маршрутизацию запросов к нужному backend'у, а иногда — агрегацию запроса/ответа (объединение вызовов к нескольким backend-сервисам в один ответ, обращённый к клиенту).

```
Without a gateway:
  Mobile client -> Orders Service    (each service independently handles auth, rate limiting)
  Mobile client -> Inventory Service
  Mobile client -> Pricing Service

With a gateway:
  Mobile client -> [API Gateway: auth, rate limit, route] -> Orders Service
                                                           -> Inventory Service
                                                           -> Pricing Service
```

**Почему это важно:** без gateway каждый backend-сервис заново реализует ту же логику валидации auth-токена, rate limiting и обработки TLS.

- **Дублирование усилий** — одна и та же логика написана и поддерживается N раз.
- **Дублирование *риска*** — исправление безопасности (баг валидации JWT, ротация истёкшего сертификата) должно быть корректно применено N раз в N сервисах вместо одного раза в единой точке сужения.

> **Ключевая мысль:** централизация этих задач — основная ценность gateway, прямая аналогия тому, почему reverse proxy/балансировщик нагрузки централизует терминацию TLS, а не каждый backend-экземпляр терминирует свой собственный TLS.

**Подводный камень — gateway становится общей точкой связанности для не связанных клиентов**: один gateway обслуживает каждый тип клиента (web, mobile, сторонние потребители partner API).

- **Радиус поражения изменения** — изменение, нужное одному типу клиента (новая форма ответа, новый уровень rate limit), рискует повлиять, или как минимум требует тщательного ревью относительно, каждого *другого* типа клиента, разделяющего ту же конфигурацию gateway.
- **Компромисс** — простота gateway (одна вещь для эксплуатации, одно место для поиска) покупается ценой связывания эволюции иначе не связанных клиентов друг с другом по циклу релизов и толерантности к риску.

---

## Паттерн Backend-For-Frontend (BFF): отдельный gateway на тип клиента

BFF — это gateway (или тонкий слой сервиса), построенный и принадлежащий специально нуждам одного типа клиента — отдельный BFF для мобильного приложения, отдельный для web-фронтенда, каждый сформирован точно под собственные данные и паттерны взаимодействия этого клиента, а не один общий gateway, пытающийся обслужить всех клиентов одинаково.

```
Mobile BFF  -> aggregates/shapes responses specifically for the mobile app's screens
               (smaller payloads, fewer round trips, mobile-specific auth flow)

Web BFF     -> aggregates/shapes responses specifically for the web frontend's needs
               (can afford larger payloads, different pagination/caching assumptions)

Both BFFs call the SAME underlying backend services (Orders, Inventory, Pricing) --
the backend services themselves are unaware of which BFF is calling them.
```

| | Единый общий gateway | BFF на клиента |
|---|---|---|
| Операционные накладные расходы | Одна вещь для деплоя/мониторинга/масштабирования | N вещей для деплоя/мониторинга/масштабирования (одна на тип клиента) |
| Связанность между не связанными типами клиентов | Высокая — web-специфичная потребность может вынудить изменения, ревьюируемые также и относительно mobile | Низкая — каждый BFF эволюционирует независимо, по собственному циклу релизов |
| Оптимизация формы ответа | Общая — должна удовлетворять надмножеству потребностей всех клиентов, либо вынуждать клиентов over/under-fetch'ить | Точная — каждый BFF возвращает именно то, что нужно его единственному типу клиента, не больше |
| Ясность владения командой | Неоднозначная (кто владеет gateway, когда каждая фронтенд-команда имеет в нём долю) | Чёткая (мобильная команда владеет Mobile BFF, web-команда владеет Web BFF) |

**Подводный камень:** BFF не заменяет сквозные задачи gateway (auth, rate limiting, TLS) — большинство реальных архитектур накладывают оба слоя:

```
Client -> [Shared edge gateway: TLS termination, coarse-grained rate limiting, DDoS protection]
            -> Mobile BFF / Web BFF (client-specific aggregation/shaping)
                 -> Backend services
```

> **Ключевая мысль:** рассматривать «BFF» и «API Gateway» как взаимоисключающие альтернативы, а не как дополняющие друг друга слои, которые обычно сосуществуют — распространённая концептуальная путаница.

---

## Разобранный пример: over-fetching на мобильном через общий gateway

Экрану списка товаров в мобильном приложении для каждого товара нужно отобразить: имя, URL миниатюры и текущую цену. Единый общий API Gateway компании выставляет один общий endpoint `GET /products/{id}`, изначально спроектированный для обслуживания полной web-страницы деталей товара, которой нужно гораздо больше:

```json
// Actual response from the generic gateway endpoint, used identically
// by both the web product-detail page AND the mobile listing screen:
{
  "id": "9981",
  "name": "Wireless Mouse",
  "thumbnail_url": "https://cdn.example.com/9981-thumb.jpg",
  "full_description": "A 2400-page-equivalent marketing description...",
  "price": 24.99,
  "currency": "USD",
  "related_products": [ /* 12 full nested product objects */ ],
  "reviews_summary": { "average": 4.3, "count": 812, "top_reviews": [ /* 5 full review objects */ ] },
  "warehouse_stock_by_region": { /* 40 regional stock entries, irrelevant to the listing screen */ },
  "seller_metadata": { /* internal fields the mobile app never displays */ }
}
```

```
Measured impact on the mobile listing screen (which renders 20 products per page):
- Actual payload needed per product: ~150 bytes (name, thumbnail_url, price)
- Actual payload RECEIVED per product: ~14 KB (full nested response above)
- Total over-the-wire payload for a 20-product listing page: ~280 KB,
  of which roughly 99% is data the listing screen never renders at all.
- On a mobile network with meaningfully higher latency and lower, often
  metered bandwidth than the office/web environment the gateway was
  originally tuned for, this translated to a measured 1.8s additional
  load time for the listing screen specifically on cellular connections,
  versus ~0.3s for the equivalent data actually needed.
```

**Почему это важно:** общий endpoint gateway не является неправильным для web-страницы деталей товара (которой действительно нужна большая часть этого payload'а) — проблема over-fetching'а — это именно несоответствие между одной общей формой ответа и гораздо более узкими нуждами второго типа клиента, учебный симптом, для решения которого существует паттерн BFF.

**Решение — введение Mobile BFF, без изменения базовых backend-сервисов:**

```
New Mobile BFF endpoint: GET /mobile/products/listing?ids=9981,...

Mobile BFF implementation:
  1. Calls the EXISTING Products Service's internal API (same backend, no changes)
  2. Discards everything except name, thumbnail_url, price
  3. Returns a minimal, mobile-shaped array response:
     [{"id": "9981", "name": "Wireless Mouse", "thumb": "...", "price": 24.99}, ...]

Result: ~150 bytes/product instead of ~14 KB/product, listing screen load time
on cellular drops from 1.8s to approximately 0.3s -- matching the web page's
performance despite mobile's worse network conditions, because the payload
is now sized to actually match what's rendered.
```

Базовый `Products Service` никогда не изменялся — BFF является тонким, специфичным для клиента слоем формирования, сидящим между общим gateway/backend-сервисами и этим одним типом клиента, именно в той архитектурной точке вставки, под которую спроектирован паттерн. Web-страница деталей товара продолжает использовать исходный общий endpoint без изменений, поскольку ей действительно нужен этот более полный payload.

---

## Выбор между ними: практическое руководство по принятию решения

```
Use a single shared gateway when:
  - Client types have genuinely similar data/shape needs (e.g. two web apps
    for different internal teams, both consuming similarly-shaped data)
  - Team size/operational maturity can't yet support operating N separate
    gateway deployments
  - The cross-cutting concerns (auth, rate limiting) are the dominant need,
    and response-shape divergence between clients is minor or nonexistent

Introduce per-client BFFs when:
  - Client types have measurably different data/latency/payload-size needs
    (the mobile-vs-web over-fetching symptom above is the textbook trigger)
  - Each client's frontend team wants independent release cadence without
    cross-team gateway-config review as a bottleneck
  - The aggregation logic needed per client type is complex enough that
    embedding it generically in a shared gateway would make that gateway's
    own codebase an unmanageable, multi-team-owned tangle
```

**Подводный камень:** команды иногда вводят BFF преждевременно, до того как проблема реального несоответствия форм была измерена.

- **Реальная, немедленная стоимость** — больше сервисов для деплоя, мониторинга и обеспечения безопасности.
- **Теоретическая выгода** — будущая гибкость, которая может никогда не материализоваться, если потребности клиентов на самом деле не разойдутся.
- **Правильное обоснование** — конкретные, измеренные свидетельства, как в разобранном примере over-fetching'а выше (размер payload, дельта времени загрузки), а не абстрактный аргумент «это best practice» сам по себе.
