# Глубокое погружение: Ingress и Gateway API

> **Область охвата:** north-south L7-трафик, входящий в кластер, почему Ingress структурно провалился,
> и как ролевая модель Gateway API заменяет его. Для east-west mesh-трафика и конвергенции GAMMA
> см. `19-service-mesh`. Для механики dataplane kube-proxy/Service см.
> `kubernetes-networking-cni-kubeproxy.deep-dive.md`.

---

## Что Ingress реально собой представляет

`networking.k8s.io/v1 Ingress` — **намеренно минимальный** API: имена хостов, пути, backend-
Service'ы, TLS-секреты. Это вся выразительная поверхность.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
spec:
  ingressClassName: nginx
  tls:
    - hosts: [shop.example.com]
      secretName: shop-tls
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix          # Exact | Prefix | ImplementationSpecific
            backend:
              service:
                name: api
                port: { number: 8080 }
```

| `pathType` | Семантика |
|---|---|
| `Exact` | Регистрозависимое точное совпадение полного пути |
| `Prefix` | Совпадение по `/`-разделённым **элементам пути**: `/api` совпадает с `/api/v1`, но **не** с `/apifoo` |
| `ImplementationSpecific` | Что бы ни решил контроллер — regex в nginx, что-то другое в другом месте |

> **Ключевая мысль:** У Ingress **нет поля** для: совпадения по заголовкам, совпадения по
> query-параметрам, совпадения по методу, взвешенного разделения трафика, манипуляции заголовками
> запроса/ответа, редиректов, перезаписи (rewrite), таймаутов, повторов (retries), зеркалирования,
> или межнеймспейсных backend'ов. Всё, что нужно реальному production edge, отсутствует в спецификации.

---

## Взрыв аннотаций

Поскольку спецификация покрывает ~5% реальных требований, каждый контроллер изобрёл собственный
словарь аннотаций. Результат — API, который *синтаксически* переносим, а *семантически* нет.

```yaml
metadata:
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
    nginx.ingress.kubernetes.io/auth-url: "http://authn.security.svc.cluster.local/validate"
    nginx.ingress.kubernetes.io/auth-signin: "https://sso.example.com/start?rd=$escaped_request_uri"
    nginx.ingress.kubernetes.io/auth-response-headers: "X-Auth-User,X-Auth-Groups"
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      more_set_headers "X-Frame-Options: DENY";
```

Одни и те же четыре возможности в четырёх контроллерах:

| Возможность | nginx-ingress | Traefik | HAProxy Ingress | AWS ALB Controller |
|---|---|---|---|---|
| Перезапись пути | `nginx.ingress.kubernetes.io/rewrite-target` | `traefik.ingress.kubernetes.io/router.middlewares` → CR `Middleware` | `haproxy.org/path-rewrite` | JSON-блоб `alb.ingress.kubernetes.io/actions.<name>` |
| Canary / веса | `canary` + `canary-weight` | взвешенный CR `TraefikService` | `haproxy.org/backend-config-snippet` | `actions.<name>` с `forward.targetGroups[].weight` |
| Таймаут | `proxy-read-timeout` | `router.middlewares` | `haproxy.org/timeout-server` | `target-group-attributes` |
| Внешняя аутентификация | `auth-url` | CR `ForwardAuth` Middleware | `haproxy.org/auth-url` | `auth-type: oidc` + поля Cognito/OIDC |

**Четыре структурных провала:**

1. **Переносимость — театр.** Production Ingress на 20% состоит из спецификации и на 80% из
   вендорских аннотаций. Миграция контроллеров означает переписывание этих 80%.
2. **Нет схемы, нет валидации.** Аннотации — это `map[string]string`. Опечатка
   (`canary-weigth: "10"`) молча принимается API server'ом и молча игнорируется контроллером. Нет
   `kubectl explain`, нет отклонения при dry-run, нет автодополнения в IDE.
3. **Snippet-аннотации — нарушение границы привилегий, граничащее с RCE.**
   `configuration-snippet` внедряет сырой конфиг nginx в процесс, обслуживающий *каждого* тенанта.
   CVE-2021-25742 и CVE-2023-5044 — это ровно это; `--enable-annotation-validation` и
   `allow-snippet-annotations: false` существуют потому, что сама модель была сломана.
4. **Один объект, две персоны.** TLS-сертификаты, порты листенера, конфигурация балансировщика
   нагрузки (инфраструктурные заботы) живут в том же объекте, что и пути и backend'ы (прикладные
   заботы). Нет способа дать команде разработки редактировать маршруты, не давая им также
   редактировать TLS и настройки LB.

**Подводный камень:** Ingress **заморожен** с момента `networking.k8s.io/v1` в версии 1.19. Он не
устарел и не будет удалён, но никогда больше не получит нового поля. Каждая будущая L7-возможность
попадёт только в Gateway API. Планирование greenfield-edge вокруг Ingress в 2026 году — это
сознательный выбор тупиковой ветки API.

---

## Gateway API: ролевая модель

Gateway API (`gateway.networking.k8s.io`) расщепляет единый объект Ingress вдоль **линий
организационной ответственности**, а не вдоль технических линий.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ПОСТАВЩИК ИНФРАСТРУКТУРЫ   (облачный вендор / вендор платформы)           │
│                                                                          │
│   GatewayClass  "eg-internal"   controllerName: gateway.envoyproxy.io/…  │
│     ▲ область — кластер. "это вид балансировщика, который можно запросить" │
└─────┼────────────────────────────────────────────────────────────────────┘
      │ gatewayClassName
┌─────┼────────────────────────────────────────────────────────────────────┐
│ ОПЕРАТОР КЛАСТЕРА   (платформа / команда SRE)                             │
│                                                                          │
│   Gateway  "shared-edge"  ns: infra                                      │
│     listeners:  :443 HTTPS  *.example.com  certificateRefs: wildcard-tls │
│     allowedRoutes: namespaces: selector: {shared-gateway: "true"}        │
│     ▲ владеет: портами, TLS, адресом LB, ТЕМ какие namespace могут подключаться │
└─────┼────────────────────────────────────────────────────────────────────┘
      │ parentRefs
┌─────┼────────────────────────────────────────────────────────────────────┐
│ РАЗРАБОТЧИК ПРИЛОЖЕНИЯ   (продуктовая команда, в своём namespace)        │
│                                                                          │
│   HTTPRoute "shop"  ns: shop   hostnames: [shop.example.com]             │
│     rules: matches / filters / backendRefs + weights                     │
│     ▲ владеет: путями, заголовками, весами canary, перезаписью, таймаутами │
│     ▲ НЕ МОЖЕТ трогать: TLS, порты, сам LB, другие namespace             │
└──────────────────────────────────────────────────────────────────────────┘
```

| Ресурс | Область | Владелец | Аналогия |
|---|---|---|---|
| `GatewayClass` | Кластер | Поставщик инфраструктуры / вендор | `StorageClass` |
| `Gateway` | Namespaced | Оператор кластера | Балансировщик нагрузки + его листенеры |
| `HTTPRoute` / `GRPCRoute` / `TLSRoute` / `TCPRoute` / `UDPRoute` | Namespaced | Разработчик приложения | Правила маршрутизации |
| `ReferenceGrant` | Namespaced | Владелец *целевого* namespace | Явное межнеймспейсное согласие |
| `BackendTLSPolicy` | Namespaced | Любой | Gateway→backend TLS (upstream) |

### Статус версии и соответствия (на момент релизов v1.7)

| API | Канал | Версия |
|---|---|---|
| `GatewayClass`, `Gateway`, `HTTPRoute` | **Standard** | `v1` (GA с Gateway API v1.0, окт. 2023) |
| `GRPCRoute` | **Standard** | `v1` (GA в v1.1) |
| `ReferenceGrant` | Standard | `v1` (с v1.5) |
| `TLSRoute` (v1.5), `TCPRoute` / `UDPRoute` (v1.6) | **Standard** | `v1` |
| `BackendTLSPolicy` | **Standard** (с v1.4) | `v1` |

> **Ключевая мысль:** Gateway API поставляется как **CRD, устанавливаемые отдельно**, а не как
> часть Kubernetes. Различие канала "Standard" vs "Experimental" — это выбор канала релиза,
> который вы делаете при установке — установка экспериментального канала в production-кластер
> приносит альфа-CRD'ы, чьи схемы могут несовместимо меняться.

```bash
kubectl apply --server-side -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.1/standard-install.yaml
kubectl get crd | grep gateway.networking
```

---

## Ingress vs Gateway API

| Измерение | Ingress | Gateway API |
|---|---|---|
| Персоны | Один объект, одна персона | Три ресурса, три персоны |
| Совпадение по заголовку/методу/query | Только аннотация | **Полноценное** поле `matches` |
| Разделение трафика по весу | Только аннотация | **Полноценное** `backendRefs[].weight` |
| Мутация заголовков запроса/ответа | Аннотация / snippet | **Полноценные** `filters` |
| Редирект / перезапись | Аннотация | **Полноценные** фильтры `RequestRedirect` / `URLRewrite` |
| Зеркалирование запросов | Редко доступно | **Полноценный** фильтр `RequestMirror` |
| Таймауты | Аннотация | **Полноценное** `rules[].timeouts` (v1.0+) |
| Повторы | Аннотация | `rules[].retry` (Standard с v1.7) |
| Межнеймспейсный backend | Невозможно | `backendRefs` + `ReferenceGrant` |
| Несколько протоколов | Только HTTP(S) | HTTP, HTTPS, gRPC, TLS passthrough, TCP, UDP |
| Подключение многих объектов route к одному LB | Каждый Ingress может породить свой LB | **Много HTTPRoute → один Gateway**, по дизайну |
| Статус / наблюдаемость | Тонкий `status.loadBalancer` | Богатые, на листенер, на parentRef `conditions` |
| Расширяемость | Свободнотекстовые аннотации | Типизированная `policy attachment` + фильтры `ExtensionRef` |
| Переносимость | Номинальная | Обеспечена **набором conformance-тестов** с публикуемыми отчётами |

**Подводный камень:** Gateway API — *не* суперсет каждой аннотации nginx. Rate limiting, правила
WAF, проверка mTLS-клиентского сертификата и auth **не входят** в Standard-канал и всё ещё требуют
специфичных для реализации policy-CRD. Выигрыш в том, что теперь это *типизированные CRD со
схемами*, а не свободнотекстовые строки.

---

## Сопоставление и приоритет маршрутов

Правило `HTTPRoute` совпадает, когда удовлетворены **все** условия в одной записи `matches[]`;
несколько записей `matches[]` объединяются через **ИЛИ**.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: shop
  namespace: shop
spec:
  parentRefs:
    - name: shared-edge
      namespace: infra
      sectionName: https          # подключиться к КОНКРЕТНОМУ листенеру на Gateway
  hostnames: ["shop.example.com"]
  rules:
    - matches:
        - path: { type: PathPrefix, value: /api/v2 }
          method: POST
          headers:
            - { name: X-Canary, value: "true" }        # Exact по умолчанию
          queryParams:
            - { name: debug, value: "1" }
      backendRefs:
        - { name: api-v2, port: 8080 }
```

### Приоритет — порядок, установленный спецификацией

Реализации должны производить оценку в этом точном порядке. **Первый** критерий, различающий два
правила, побеждает.

1. **Специфичность имени хоста** — точное (`shop.example.com`) бьёт wildcard (`*.example.com`).
2. **`Exact`-путь** бьёт `PathPrefix`.
3. **Самое длинное значение `PathPrefix`.**
4. **Наличие совпадения по методу** бьёт отсутствие.
5. **Наибольшее число совпадений заголовков.**
6. **Наибольшее число совпадений query-параметров.**
7. **Разрешение ничьей между объектами:** самый старый `metadata.creationTimestamp`, затем
   лексикографический порядок `namespace/name`.

| Правило A | Правило B | Победитель | Почему |
|---|---|---|---|
| prefix `/api` | prefix `/api/v2` | **B** | Более длинный путь |
| prefix `/api/v2`, 0 заголовков | prefix `/api`, 2 заголовка | **A** | Длина пути оценивается раньше числа заголовков |
| `/api` + заголовок `X-A` | `/api` + заголовки `X-A`,`X-B` | **B** | Больше совпадений заголовков |
| `*.example.com` + `/api/v2/orders` | `shop.example.com` + `/` | **B** | Специфичность имени хоста превосходит длину пути |

> **Ключевая мысль:** Приоритет **детерминирован и специфицирован** — это и есть реальное
> улучшение по сравнению с Ingress. nginx-ingress разрешал пересекающиеся правила Ingress
> конкатенацией server-блоков в порядке, зависящем от времени создания объекта и поведения
> слияния — порождая классический инцидент "добавление не связанного Ingress сломало маршрутизацию
> для другой команды". Gateway API делает конфликты разрешимыми на бумаге.

**Подводный камень:** Правило 7 (побеждает самый старый объект) означает, что **удалённый и
воссозданный** HTTPRoute проигрывает конфликт, который раньше выигрывал. Две команды с реально
пересекающимися hostname+path должны быть перехвачены на этапе admission, а не разрешены
по timestamp — в `HTTPRoute.status.parents[].conditions` нет стандартной причины для
конфликта маршрутов, поэтому не рассчитывайте, что status покажет пересечение.

---

## Разделение трафика нативно

```yaml
  rules:
    - matches:
        - path: { type: PathPrefix, value: / }
      backendRefs:
        - name: shop-stable
          port: 8080
          weight: 90
        - name: shop-canary
          port: 8080
          weight: 10
```

**Семантика:**

- Веса **относительные, не проценты**. `90/10` и `9/1` идентичны. `3/1/1` означает 60/20/20.
- Дефолтный `weight` равен `1`, если опущен.
- `weight: 0` означает «никогда не маршрутизировать сюда» — но backend остаётся referenced, а
  значит сохраняет свой статус разрешения. Полезно для предварительно прогретого canary с нулевым
  трафиком.
- Если **все** веса равны 0, трафик никуда не переадресуется; статус ошибки зависит от реализации.
- Разделение происходит **на уровне запроса**, не sticky. Session affinity требует спецификации
  `SessionPersistence` (экспериментально) или политики реализации.

**Canary на основе заголовков** — паттерн, который аннотации делали болезненным:

```yaml
  rules:
    # Правило 1: явный opt-in бьёт взвешенный дефолт (больше совпадений заголовков побеждает)
    - matches:
        - path: { type: PathPrefix, value: / }
          headers:
            - { name: X-Canary, value: "always" }
      backendRefs:
        - { name: shop-canary, port: 8080 }
    # Правило 2: все остальные, 95/5
    - matches:
        - path: { type: PathPrefix, value: / }
      backendRefs:
        - { name: shop-stable, port: 8080, weight: 95 }
        - { name: shop-canary, port: 8080, weight: 5 }
```

**Подводный камень:** Аннотация `canary` в nginx-ingress работала, создавая **второй объект
Ingress**, затмевающий первый. Gateway API выражает это в **одном** объекте с двумя правилами.
Команды, мигрирующие по привычке, часто создают два HTTPRoute и затем натыкаются на разрешение
ничьей по правилу 7 вместо задуманного приоритета — поместите оба правила в один route.

---

## Фильтры

Фильтры — типизированные, упорядоченные преобразования, применяемые до того, как запрос достигнет
`backendRefs`.

| `type` | Делает | Канал |
|---|---|---|
| `RequestHeaderModifier` | установить / добавить / удалить заголовки запроса | Standard |
| `ResponseHeaderModifier` | установить / добавить / удалить заголовки ответа | Standard |
| `RequestRedirect` | 301/302/307/308 с переопределением scheme/host/port/path | Standard |
| `URLRewrite` | переписать имя хоста и/или путь до переадресации | Standard |
| `RequestMirror` | дублировать запрос на второй backend, ответы отбрасываются | Standard |
| `ExtensionRef` | ссылка на специфичный для реализации CRD (auth, rate limit, WAF) | Standard (лазейка) |

```yaml
      filters:
        - type: URLRewrite
          urlRewrite:
            path:
              type: ReplacePrefixMatch     # или ReplaceFullPath
              replacePrefixMatch: /        # /api/v2/orders → /orders
        - type: RequestHeaderModifier
          requestHeaderModifier:
            set:
              - { name: X-Forwarded-Proto, value: https }
            add:
              - { name: X-Route-Version, value: v2 }
            remove: ["X-Internal-Debug"]
        - type: RequestMirror
          requestMirror:
            backendRef: { name: shop-shadow, port: 8080 }
```

> **Ключевая мысль:** `ReplacePrefixMatch` заменяет **ровно тот префикс, с которым совпало
> правило**. При `path: {type: PathPrefix, value: /api/v2}` и `replacePrefixMatch: /` запрос
> `/api/v2/orders/7` переадресуется как `/orders/7`. Это типизированная замена танца nginx
> `rewrite-target: /$2` + `use-regex: true` + группа захвата — без regex, без `$2`, без сюрпризов
> с порядком.

**Подводный камень:** `RequestMirror` отбрасывает зеркалированный ответ **и не ждёт его**, но *всё
же* потребляет ёмкость пула соединений к зеркальному backend'у. Теневой backend, переставший
отвечать, может исчерпать upstream-соединения gateway и деградировать реальный путь. Зеркальные
цели нуждаются в том же планировании ёмкости и circuit breaking'е, что и production-backend'ы.

---

## Межнеймспейсная маршрутизация и `ReferenceGrant`

Существуют два различных межнеймспейсных направления, и оба требуют явного согласия **со стороны
того, на кого ссылаются**:

```
 (1) Route → Gateway       HTTPRoute в `shop` подключается к Gateway в `infra`
       согласие даётся через:   Gateway.spec.listeners[].allowedRoutes

 (2) Route → Backend       HTTPRoute в `shop` отправляет трафик на Service в `payments`
       согласие даётся через:   ReferenceGrant в namespace `payments`
```

```yaml
# (1) Владелец Gateway решает, какие namespace могут подключать route'ы
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
      allowedRoutes:
        namespaces:
          from: Selector            # All | Same | Selector
          selector:
            matchLabels: { shared-gateway-access: "true" }
        kinds:
          - { group: gateway.networking.k8s.io, kind: HTTPRoute }
```

```yaml
# (2) Владелец namespace BACKEND'а даёт разрешение быть целью
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-shop-routes
  namespace: payments            # живёт в ЦЕЛЕВОМ namespace — в этом весь смысл
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: shop            # кто может ссылаться
  to:
    - group: ""
      kind: Service
      name: payments-api         # опустите `name`, чтобы разрешить все Service в этом namespace
```

### Почему существует эта модель разрешений

Без неё **любой namespace мог бы маршрутизировать трафик на любой Service в любом другом
namespace**, просто назвав его. Это эскалация через confused deputy:

- Атакующий с доступом на запись к одному low-trust namespace создаёт HTTPRoute, указывающий на
  `payments/payments-api`, подключает его к публичному Gateway и выставляет внутренний-only
  сервис в интернет — никогда не трогая namespace `payments`.
- NetworkPolicy не помогает: собственные поды gateway обычно могут достучаться до всего.

`ReferenceGrant` инвертирует направление доверия: **ресурс, на который ссылаются, должен дать
opt-in**. Тот же тип объекта ограничивает `certificateRefs` на Secret'ы в других namespace, по
совершенно той же причине (иначе любой namespace мог бы примонтировать любой приватный ключ TLS в
листенер gateway).

**Подводный камень:** Отсутствующий `ReferenceGrant` **не** даёт ошибку на `kubectl apply`.
HTTPRoute принимается; отказ появляется только в статусе:

```bash
$ kubectl get httproute shop -n shop -o jsonpath='{.status.parents[0].conditions}' | jq -r '.[] | "\(.type)=\(.status) \(.reason): \(.message)"'
Accepted=True Accepted: Route is accepted
ResolvedRefs=False RefNotPermitted: Backend ref to Service payments/payments-api not permitted by any ReferenceGrant
```

Трафик к этому правилу возвращает **500**. Всегда проверяйте `ResolvedRefs`, а не только `Accepted`.

---

## Чтение статуса — диагностическая поверхность, которой у Ingress никогда не было

```bash
$ kubectl get gateway shared-edge -n infra -o jsonpath='{.status}' | jq
{
  "addresses": [{ "type": "IPAddress", "value": "34.90.12.7" }],
  "conditions": [
    { "type": "Accepted",    "status": "True", "reason": "Accepted" },
    { "type": "Programmed",  "status": "True", "reason": "Programmed" }
  ],
  "listeners": [
    { "name": "https",
      "attachedRoutes": 14,
      "supportedKinds": [{ "group": "gateway.networking.k8s.io", "kind": "HTTPRoute" }],
      "conditions": [
        { "type": "Accepted",     "status": "True" },
        { "type": "Programmed",   "status": "True" },
        { "type": "ResolvedRefs", "status": "True" } ] }
  ]
}
```

| Условие | На | `True` означает |
|---|---|---|
| `Accepted` | Gateway, Listener, Route | Конфигурация синтаксически корректна, и этот контроллер её принимает |
| `Programmed` | Gateway, Listener | **Dataplane реально сконфигурирован** и обслуживает |
| `ResolvedRefs` | Listener, Route | Все referenced Secret'ы/Service'ы/Grant'ы разрешены |
| `Conflicted` | Listener | Другой листенер претендует на пересекающийся hostname/порт |

**`attachedRoutes: 14`** — самое полезное единственное число: если ваш новый route не появился
там, значит селектор `allowedRoutes` или `parentRefs` неверен, и никакое количество curl'ов вам
этого не скажет.

**Подводный камень:** `Accepted=True, Programmed=False` — это состояние во время провижининга LB,
а также перманентное состояние, когда облачный LB не может быть создан (исчерпана квота, нет
свободных IP в подсети, плохие аннотации на Gateway). Команды видят `Accepted=True` и предполагают
успех. Только `Programmed` означает, что трафик пойдёт.

---

## Сравнение реализаций

| Реализация | Dataplane | Ingress | Gateway API | Отличительное свойство |
|---|---|---|---|---|
| **ingress-nginx** | nginx + Lua | **Закрыт** в марте 2026, исправлений больше нет; большая установленная база | **Нет** — так и не реализован; планировавшийся преемник InGate тоже закрыт | Перезагрузка конфига при изменении; риск `configuration-snippet`; огромная поверхность аннотаций |
| **Envoy Gateway** | Envoy | Нет | **Да**, эталонное соответствие | Создан сообществом Envoy; xDS-based горячая конфигурация, без перезагрузки |
| **Istio ingress gateway** | Envoy | Да | **Да**, полностью | Та же control plane, что у mesh; GAMMA для east-west (`19-service-mesh`) |
| **Cilium Gateway** | eBPF + Envoy | Да | **Да** | Интегрируется с NetworkPolicy/identity Cilium; нет дополнительного хопа через прокси для L3/4 |
| **Traefik** | Traefik | Да | **Да** | CRD-first дизайн, предшествующий Gateway API (`IngressRoute`, `Middleware`) |
| **HAProxy Ingress / Kubernetes Ingress Controller** | HAProxy | Да | Частично | Лучшая сырая пропускная способность L4/L7 на ядро; плавные перезагрузки |
| **AWS Load Balancer Controller** | ALB/NLB (вне кластера) | Да | **Да**, нативно (L4 с v2.13, `HTTPRoute`/`GRPCRoute` с v2.14); для VPC Lattice — отдельный **AWS Gateway API Controller** | Трафик никогда не входит в размещённый в кластере прокси; стоимость LB за каждый Ingress, если не используется `group.name` |
| **GKE Gateway controller** | Google Cloud LB | Да | **Да**, включая мультикластерный `Gateway` | Глобальный anycast LB; классы `gke-l7-global-external-managed` |
| **Contour** | Envoy | Да | Да | Предшественник CRD `HTTPProxy`; сильная модель делегирования |

**Разделение hosted vs in-cluster — первое решение:**

| | In-cluster прокси (nginx, Envoy Gateway, Traefik) | Контроллер облачного LB (ALB, GCLB) |
|---|---|---|
| Дополнительный хоп | Да — LB → под прокси → под backend'а | Нет — LB → под backend'а (режим IP-target) |
| Задержка изменения конфига | Секунды (перезагрузка или xDS) | От десятков секунд до минут (облачный API) |
| Модель стоимости | Один облачный LB (часто NLB) + вычисления пода прокси | За каждый LB + за LCU, масштабируется с числом правил |
| Богатые L7-возможности | Полные (всё, что поддерживает прокси) | Ограничены тем, что реализует облачный LB |
| Домен отказа | Ваши поды — вы владеете ёмкостью и OOM'ами | Управляется облаком |
| WAF / DDoS | Приносите своё | Нативно (AWS WAF, Cloud Armor) |

**Подводный камень:** Каждый AWS `Ingress` создаёт **собственный ALB**, если они не разделяют
`alb.ingress.kubernetes.io/group.name`. Кластер на 60 команд с одним Ingress у каждой молча
провижинит 60 ALB по ~$16/месяц базово плюс LCU — ещё до какого-либо трафика. Gateway API
структурно это исправляет: много HTTPRoute подключаются к **одному** Gateway. См.
`kubernetes-cost-and-capacity-optimization.deep-dive.md` про обнаружение осиротевших LB.

---

## TLS и cert-manager

```yaml
# Листенер Gateway, ссылающийся на Secret, который заполняет cert-manager
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod   # cert-manager наблюдает за Gateway
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate                 # Terminate | Passthrough
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
```

| `tls.mode` | Поведение | Используемые виды Route |
|---|---|---|
| `Terminate` | Gateway расшифровывает; видит HTTP | `HTTPRoute`, `GRPCRoute` |
| `Passthrough` | Gateway маршрутизирует только по SNI, никогда не расшифровывает | Только `TLSRoute` |

- **cert-manager** поддерживает Gateway API через флаг `--enable-gateway-api`; он наблюдает за
  листенерами `Gateway` и записывает Secret с именем из `certificateRefs`.
- **Backend- (upstream) TLS** — отдельная забота: `BackendTLSPolicy` подключается к Service и
  говорит gateway перешифровать трафик к поду с указанным CA и SNI.
- Wildcard-листенер (`*.example.com`) плюс HTTPRoute'ы для каждой команды со своими конкретными
  именами хостов — стандартная форма: один сертификат, много команд, ни одна команда не трогает
  приватный ключ.

**Подводный камень:** `certificateRefs`, указывающий на Secret в *другом* namespace, нежели
Gateway, требует `ReferenceGrant` в namespace Secret'а. Без него листенер показывает
`ResolvedRefs=False, Reason=RefNotPermitted` и не может отдавать нужный
сертификат — клиенты видят сбой TLS, а не очевидную ошибку конфигурации.

---

## Связь со Service Mesh и GAMMA

- **Gateway API** изначально адресовал только **north-south** (входящий) трафик.
- **GAMMA** (Gateway API for Mesh Management and Administration) расширяет *тот же самый* объект
  HTTPRoute на **east-west** трафик между сервисами.
- Механизм: вместо того чтобы `parentRefs` указывал на `Gateway`, он указывает на **Service**.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: payments-canary
  namespace: payments
spec:
  parentRefs:
    - group: ""
      kind: Service          # ← GAMMA: родитель — Service, не Gateway
      name: payments-api
      port: 8080
  rules:
    - backendRefs:
        - { name: payments-api-v1, port: 8080, weight: 95 }
        - { name: payments-api-v2, port: 8080, weight: 5 }
```

> **Ключевая мысль:** GAMMA означает один API для обоих направлений. Конфигурация canary команды
> записывается идентично независимо от того, является ли вызывающий интернетом (через Gateway)
> или другим in-cluster сервисом (через mesh) — что ровно то, что `VirtualService` Istio и
> `ServiceProfile` Linkerd решали каждый по-своему, несовместимо. См. `19-service-mesh` про
> dataplane mesh.

**Подводный камень:** GAMMA требует mesh (Istio ambient/sidecar, Linkerd) — простой ingress-
контроллер не реализует Service-parented route'ы. Применение GAMMA route к кластеру без mesh даёт
route вообще без `status`: ни один контроллер не берёт parent типа Service, и он молча ничего не делает.

---

## Разобранный пример: миграция реального nginx Ingress на Gateway API

**Отправная точка.** Production Ingress команды `shop` — перезапись, canary, внешняя
аутентификация, лимит размера тела, snippet security-заголовков.

### До

```yaml
# ------- Ingress 1: основной трафик, rewrite + auth + лимиты -------
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  namespace: shop
  annotations:
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/proxy-body-size: 25m
    nginx.ingress.kubernetes.io/proxy-read-timeout: "90"
    nginx.ingress.kubernetes.io/auth-url: "http://authn.security.svc.cluster.local:4180/oauth2/auth"
    nginx.ingress.kubernetes.io/auth-signin: "https://sso.example.com/oauth2/start?rd=$escaped_request_uri"
    nginx.ingress.kubernetes.io/auth-response-headers: "X-Auth-Request-User,X-Auth-Request-Email"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      more_set_headers "X-Frame-Options: DENY";
      more_set_headers "X-Content-Type-Options: nosniff";
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  ingressClassName: nginx
  tls:
    - hosts: [shop.example.com]
      secretName: shop-tls
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service: { name: shop-api, port: { number: 8080 } }
---
# ------- Ingress 2: теневой объект canary -------
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop-canary
  namespace: shop
  annotations:
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
    nginx.ingress.kubernetes.io/canary-by-header: "X-Canary"
    nginx.ingress.kubernetes.io/canary-by-header-value: "always"
spec:
  ingressClassName: nginx
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service: { name: shop-api-canary, port: { number: 8080 } }
```

**Проблемы "до", сказанные прямо:**

- 13 аннотаций, ноль валидации схемы, два объекта для одного логического маршрута.
- `configuration-snippet` внедряет сырой конфиг nginx — привилегия, которую платформенная команда
  не может безопасно делегировать.
- TLS-секрет, issuer cert-manager'а и вся маршрутизация в одном объекте, которым владеет команда
  приложения.
- Regex `/api(/|$)(.*)` + захват `$2` — единственный способ выразить «обрезать `/api`».

### Таблица сопоставления — что во что превращается

| До (аннотация / поле) | После | Вид сопоставления |
|---|---|---|
| `spec.rules[].host` | `HTTPRoute.spec.hostnames` | 1:1 |
| `path: /api(/\|$)(.*)` + `use-regex` | `matches[].path: {type: PathPrefix, value: /api}` | **Упрощено** — regex не нужен |
| `rewrite-target: /$2` | `filters[].URLRewrite.path.replacePrefixMatch: /` | **Полноценное поле** |
| `canary: true` + `canary-weight: 10` | `backendRefs[].weight: 90 / 10` | **Полноценное поле** |
| `canary-by-header` + `-value` | Правило с более высоким приоритетом с `matches[].headers` | **Полноценное поле** |
| `configuration-snippet` (security-заголовки) | `filters[].ResponseHeaderModifier.set` | **Полноценное поле**, snippet устранён |
| `proxy-read-timeout: 90` | `rules[].timeouts.backendRequest: 90s` | **Полноценное поле** (Gateway API v1.0+) |
| `spec.tls` + `cert-manager.io/cluster-issuer` | Переходит на **Gateway**, владеет платформа | **Смена границы персоны** |
| `proxy-body-size: 25m` | **Нет Standard-поля** | Специфично для реализации (`BackendTrafficPolicy` `requestBuffer` Envoy Gateway) |
| `auth-url` / `auth-signin` / `auth-response-headers` | **Нет Standard-поля** | Специфично для реализации (`SecurityPolicy` с OIDC, или `ExtensionRef`) |

### После — Gateway, которым владеет платформа (namespace `infra`)

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: shared-edge
  namespace: infra
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  gatewayClassName: eg-external
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: "*.example.com"
      tls:
        mode: Terminate
        certificateRefs:
          - { kind: Secret, name: wildcard-example-tls }
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels: { shared-gateway-access: "true" }
    - name: http-redirect
      protocol: HTTP
      port: 80
      hostname: "*.example.com"
      allowedRoutes:
        namespaces: { from: Same }
```

```yaml
# Владеет платформа, в `infra`: один route, перенаправляющий весь :80 на :443
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: https-redirect, namespace: infra }
spec:
  parentRefs: [{ name: shared-edge, sectionName: http-redirect }]
  rules:
    - filters:
        - type: RequestRedirect
          requestRedirect: { scheme: https, statusCode: 301 }
```

### После — HTTPRoute, которым владеет приложение (namespace `shop`)

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: shop-api
  namespace: shop
spec:
  parentRefs:
    - name: shared-edge
      namespace: infra
      sectionName: https
  hostnames: ["shop.example.com"]
  rules:
    # ПРАВИЛО 1 — явный opt-in canary. Побеждает за счёт большего числа совпадений заголовков.
    - matches:
        - path: { type: PathPrefix, value: /api }
          headers:
            - { name: X-Canary, value: "always" }
      filters: &shopFilters
        - type: URLRewrite
          urlRewrite:
            path: { type: ReplacePrefixMatch, replacePrefixMatch: / }
        - type: ResponseHeaderModifier
          responseHeaderModifier:
            set:
              - { name: X-Frame-Options,        value: DENY }
              - { name: X-Content-Type-Options, value: nosniff }
      timeouts: { backendRequest: 90s, request: 95s }
      backendRefs:
        - { name: shop-api-canary, port: 8080 }

    # ПРАВИЛО 2 — взвешенное деление по умолчанию, 90/10
    - matches:
        - path: { type: PathPrefix, value: /api }
      filters: *shopFilters
      timeouts: { backendRequest: 90s, request: 95s }
      backendRefs:
        - { name: shop-api,        port: 8080, weight: 90 }
        - { name: shop-api-canary, port: 8080, weight: 10 }
```

```yaml
# Метка namespace, удовлетворяющая селектору allowedRoutes у Gateway
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    shared-gateway-access: "true"
```

### Что всё ещё нуждается в специфичном для реализации ресурсе

```yaml
# Envoy Gateway: OIDC-auth + лимит размера тела. У них НЕТ эквивалента в Standard-канале.
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata: { name: shop-oidc, namespace: shop }
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: shop-api
  oidc:
    provider:
      issuer: "https://sso.example.com"
    clientID: "shop-api"
    clientSecret: { name: shop-oidc-secret }
    redirectURL: "https://shop.example.com/oauth2/callback"
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata: { name: shop-body-limit, namespace: shop }
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: shop-api
  requestBuffer:
    limit: 25Mi                  # замена proxy-body-size; тело больше лимита получает 413
```

### Переключение и верификация

```bash
# 1. Установить CRD + контроллер, создать Gateway, убедиться, что он PROGRAMMED до маршрутизации чего-либо
kubectl apply -f gateway.yaml
kubectl wait --for=condition=Programmed gateway/shared-edge -n infra --timeout=5m
GWIP=$(kubectl get gateway shared-edge -n infra -o jsonpath='{.status.addresses[0].value}')

# 2. Применить route и подтвердить, что он реально подключился
kubectl apply -f httproute.yaml
kubectl get httproute shop-api -n shop \
  -o jsonpath='{range .status.parents[*]}{.controllerName}{" Accepted="}{.conditions[?(@.type=="Accepted")].status}{" ResolvedRefs="}{.conditions[?(@.type=="ResolvedRefs")].status}{"\n"}{end}'
# gateway.envoyproxy.io/gatewayclass-controller Accepted=True ResolvedRefs=True

kubectl get gateway shared-edge -n infra -o jsonpath='{.status.listeners[?(@.name=="https")].attachedRoutes}'
# 1        ← route shop (route редиректа подключён только к http-redirect)

# 3. Проверить поведение против IP Gateway ДО того, как трогать DNS (переопределение заголовка Host)
curl -sS --resolve shop.example.com:443:$GWIP https://shop.example.com/api/orders/7 -D- -o/dev/null
# HTTP/2 200
# x-frame-options: DENY              ← ResponseHeaderModifier работает
# x-content-type-options: nosniff

# Backend получает переписанный путь:
kubectl logs -n shop deploy/shop-api --tail=1
# 10.4.3.19 - "GET /orders/7 HTTP/1.1" 200     ← /api обрезан через URLRewrite

# 4. Opt-in canary по заголовку попадает в canary 100% времени
for i in $(seq 5); do
  curl -sS --resolve shop.example.com:443:$GWIP -H 'X-Canary: always' \
    https://shop.example.com/api/version
done
# v2 v2 v2 v2 v2

# 5. Трафик по умолчанию соблюдает вес 90/10
for i in $(seq 200); do
  curl -sS --resolve shop.example.com:443:$GWIP https://shop.example.com/api/version
done | sort | uniq -c
#  181 v1
#   19 v2        ← ~10%, в пределах биномиального шума для n=200

# 6. Только теперь переключите DNS. Оставьте старый Ingress на месте для отката на один цикл TTL.
```

### Итог

| | До | После |
|---|---|---|
| Объекты, которыми владеет команда приложения | 2 Ingress, включая TLS + issuer сертификата | 1 HTTPRoute, без TLS-материала |
| Вендорские аннотации | 13 | 0 на route; 2 типизированных CRD для auth + размера тела |
| Внедрение сырого конфига | `configuration-snippet` (конфиг nginx, любой тенант) | нет |
| Приоритет маршрутизации | Неявный, порядок слияния nginx | Специфицирован, детерминирован |
| Балансировщики нагрузки | 1 на установку ingress-nginx (общий) | 1 Gateway, общий для всех команд |
| Переносимость | Только nginx | Любая conformant-реализация |

> **Ключевая мысль:** Реальная ценность миграции — не YAML, а то, что **конфигурация TLS и
> листенера покинула объект команды приложения**. Команда приложения больше не может случайно
> изменить сертификат, открыть порт или внедрить конфиг nginx, а платформенная команда больше не
> может быть узким местом для изменения пути. Это результат в области *прав доступа*,
> достигнутый через *форму API* — для этого и существует ролевой дизайн.

**Подводный камень:** Запускайте Ingress и Gateway бок о бок во время переключения, нацеленные на
те же backend'ы, и переключайтесь через DNS — не удаляя Ingress. Контроллеры Gateway API и
ingress-nginx — отдельные dataplane'ы с отдельными IP, так что откат — это изменение DNS
(секунды), а не повторное применение (минуты плюс повторный провижининг LB). Держите старый
Ingress как минимум один полный DNS TTL плюс самый долгий известный вам клиентский кеш.
