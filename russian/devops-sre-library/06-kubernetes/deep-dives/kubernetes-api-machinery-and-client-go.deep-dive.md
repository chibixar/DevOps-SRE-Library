# Глубокое погружение: API Machinery и client-go

> **Область охвата:** как API server обрабатывает запрос, как watch'и работают «на проводе», и
> примитивы client-go, из которых построен каждый контроллер. Про сам **паттерн оператора**
> (дизайн CRD, семантика reconcile, controller-runtime, Kubebuilder) см.
> `custom-resource-definitions-and-operators.deep-dive.md`. Про **admission webhook'и** как
> компонент см. `admission-control-webhooks.deep-dive.md`. Про **etcd** под всем этим см.
> `etcd-control-plane-internals.deep-dive.md`.

---

## Жизненный цикл API-запроса

Каждый единичный изменяющий запрос — `kubectl apply`, `Update` контроллера, патч статуса kubelet'а
— проходит через один и тот же упорядоченный конвейер внутри `kube-apiserver`.

```
HTTP-запрос
    │
 ┌──▼──────────────────────────────────────────────────────────────────────┐
 │ 1. AUTHENTICATION   x509-клиентский сертификат | bearer-токен (SA JWT) | │
 │                     OIDC | webhook | bootstrap-токен → (username, uid,  │
 │                     groups). FAIL → 401 Unauthorized                     │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 2. API PRIORITY & FAIRNESS   классификация в FlowSchema → PriorityLevel  │
 │                     очередь или отказ.  FAIL → 429 Too Many Requests     │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 3. AUTHORIZATION    RBAC → Node → ABAC → Webhook (упорядоченная цепочка) │
 │                     verb+group+resource+namespace+name                   │
 │                     FAIL → 403 Forbidden                                 │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 4. MUTATING ADMISSION   встроенные плагины, затем                        │
 │                     MutatingAdmissionWebhooks (в порядке имени webhook'а, │
 │                     повторный вызов при необходимости)                   │
 │                     → объект может быть ИЗМЕНЁН (sidecar'ы, дефолты,     │
 │                     метки)                                               │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 5. SCHEMA VALIDATION / DEFAULTING   декодирование во внутреннюю версию,  │
 │                     применение дефолтов реестра, запуск strategy.Validate()│
 │                     FAIL → 422 Invalid                                   │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 6. VALIDATING ADMISSION   ValidatingAdmissionWebhooks (ПАРАЛЛЕЛЬНО) +    │
 │                     ValidatingAdmissionPolicy (CEL, in-process, 1.30 GA) │
 │                     может ОТКЛОНИТЬ, НЕ может изменять                   │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 7. QUOTA   повторная проверка admission ResourceQuota (после мутаций)    │
 ├─────────────────────────────────────────────────────────────────────────┤
 │ 8. PERSIST   кодирование в storage-версию → шифрование (если            │
 │              EncryptionConfig) → etcd Txn с precondition по              │
 │              resourceVersion. FAIL → 409 Conflict                        │
 └─────────────────────────────────────────────────────────────────────────┘
    │
    ├──► ответ 200/201 вызывающему (закодирован в запрошенной вызывающим версии)
    └──► etcd watch-событие ──► кеш watch'а apiserver'а ──► все наблюдающие клиенты
```

**Факты про порядок, которые важны:**

- **Авторизация происходит до admission.** Webhook никогда не может предоставить доступ; он может
  только дополнительно ограничить или изменить уже авторизованный запрос.
- **Mutating выполняется до validating, намеренно.** Инжектор sidecar'а добавляет контейнер;
  валидатор PSA затем проверяет *финальный* объект, включая инжектированный контейнер.
- **Validating webhook'и выполняются параллельно** и должны быть без побочных эффектов;
  mutating webhook'и выполняются **последовательно**, потому что каждый видит вывод предыдущего.
- **Quota оценивается после мутации** — requests инжектированного sidecar'а учитываются в квоту.

**Подводный камень:** `MutatingWebhookConfiguration` с `failurePolicy: Fail` и без
`namespaceSelector`, исключающего `kube-system`, закирпичит кластер, если собственные поды
webhook'а упадут — webhook не сможет стартовать, потому что для старта требуется вызов самого
себя. Всегда исключайте namespace, в котором запущен webhook, и устанавливайте `timeoutSeconds`
низким (дефолт 10с, максимум 30с).

---

## Группы, версии, ресурсы и hub-версия

Ресурс Kubernetes адресуется через **GVR** (group/version/resource) и типизируется через **GVK**
(group/version/kind).

| Концепция | Пример | Примечания |
|---|---|---|
| Group | `apps`, `batch`, `""` (core) | У core-группы пустое имя: `/api/v1/...` против `/apis/apps/v1/...` |
| Version | `v1`, `v1beta1`, `v2` | На группу, версионируется независимо |
| Kind | `Deployment` | Имя Go-типа, CamelCase, единственное число |
| Resource | `deployments` | Сегмент URL-пути, строчными буквами, множественное число |
| Subresource | `deployments/scale`, `pods/exec`, `pods/log` | **Авторизуется через RBAC отдельно** |

```bash
$ kubectl api-resources --api-group=apps
NAME                  SHORTNAMES   APIVERSION   NAMESPACED   KIND
controllerrevisions                apps/v1      true         ControllerRevision
daemonsets            ds           apps/v1      true         DaemonSet
deployments           deploy       apps/v1      true         Deployment
replicasets           rs           apps/v1      true         ReplicaSet
statefulsets          sts          apps/v1      true         StatefulSet

$ kubectl get --raw /apis/apps/v1 | jq -r '.resources[] | .name'
controllerrevisions
daemonsets
daemonsets/status
deployments
deployments/scale
deployments/status
...
```

### Конвертация версий через внутренний hub

Несколько внешних версий одного и того же kind'а могут существовать одновременно. Конвертация
между каждой парой была бы O(n²). Kubernetes избегает этого моделью **hub-and-spoke**.

```
        v1beta1 ──┐                           ┌──► v1beta1
                  │                           │
        v1beta2 ──┼──► __internal ◄──► etcd ──┼──► v1beta2
                  │    (хаб)                  │
             v1 ──┘                           └──► v1
                  n конвертеров, не n²
```

- У каждой внешней версии есть `ConvertTo(internal)` и `ConvertFrom(internal)`.
- **Внутренняя версия** (`__internal`) — это Go-only тип, никогда не обслуживается через HTTP,
  никогда не сохраняется. Это суперсет, о котором рассуждает API machinery.
- Ровно одна внешняя версия на группу является **storage-версией** — тем, что реально оказывается
  в etcd. `kubectl get --raw /apis/<group>/<version>` и флаг `storage: true` у
  `APIService`/CRD определяют её.

Для **CRD** конвертация — это либо `None` (стратегический no-op, переписываются только строки
версий), либо **conversion webhook**:

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
spec:
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service: { namespace: system, name: conv-webhook, path: /convert }
  versions:
    - name: v1alpha1
      served: true
      storage: false          # всё ещё обслуживается ради совместимости
      deprecated: true
      deprecationWarning: "example.io/v1alpha1 is deprecated; use v1"
    - name: v1
      served: true
      storage: true           # ровно одна версия может быть storage:true
```

> **Ключевая мысль:** Переключение `storage: true` на новую версию **не** переписывает
> существующие объекты в etcd. Они остаются закодированы в старой версии, пока что-то их не
> запишет. Чтобы завершить миграцию, нужно коснуться каждого объекта (`kubectl get <crd> -A -o yaml
> | kubectl replace -f -` или `storage-version-migrator`), **затем** удалить старую версию из
> `spec.versions`. Удаление её первой делает сохранённые объекты недекодируемыми, а ресурс —
> нечитаемым.

**Подводный камень:** `status.storedVersions` на CRD — авторитетный список версий, реально
присутствующих в etcd. API server отказывается убирать версию, всё ещё перечисленную там.
Проверка этого — первый шаг любого удаления версии CRD.

---

## Механизм Watch

Watch — это **долгоживущий HTTP-ответ с chunked transfer encoding**, стримящий разделённые
переводом строки JSON- (или protobuf-) события.

```bash
$ kubectl get --raw '/api/v1/namespaces/default/pods?watch=1&resourceVersion=48213776' &
{"type":"ADDED",   "object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213801",...}}}
{"type":"MODIFIED","object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213809",...}}}
{"type":"DELETED", "object":{"kind":"Pod","metadata":{"name":"web-1","resourceVersion":"48213844",...}}}
{"type":"BOOKMARK","object":{"kind":"Pod","metadata":{"resourceVersion":"48213902"}}}
```

| Тип события | Значение |
|---|---|
| `ADDED` | Объект создан, **или** появился в наблюдаемом наборе (метка изменилась и стала совпадать с селектором) |
| `MODIFIED` | Объект обновлён и всё ещё совпадает |
| `DELETED` | Объект удалён, **или** больше не совпадает с селектором |
| `BOOKMARK` | Нет изменения объекта — «стрим актуален по состоянию на эту resourceVersion» |
| `ERROR` | Терминальное; далее следует объект `Status`, обычно `410 Gone` |

### Семантика `resourceVersion`

`resourceVersion` — это **непрозрачная строка, которая так получилось, что является etcd-
ревизией**. Никогда не парсите её, никогда не сравнивайте арифметически значения двух объектов
разных типов ресурсов. Но её *per-watch*-семантика хорошо определена:

| Параметр `resourceVersion` на LIST/WATCH | Поведение |
|---|---|
| не установлен / `""` | **Самое свежее** — обслуживается из etcd с кворумным чтением. Дорого. |
| `"0"` | «Любая версия, насколько удобно свежая» — обслуживается из **кеша watch apiserver'а**. Дёшево, возможно слегка устарело. Дефолт для начального LIST у informer'ов. |
| конкретное значение `"48213776"` | Должно быть минимум настолько свежим; watch возобновляется *после* этой ревизии |
| любое + `resourceVersionMatch=NotOlderThan` | Явное, предпочитаемое написание вышеуказанного (1.19+) |
| любое + `resourceVersionMatch=Exact` | Ровно эта ревизия; падает с `410`, если сжато |

### Ошибка `410 Gone` / «too old resource version»

```
E1129 11:04:22 reflector.go:150] k8s.io/client-go/informers/factory.go:150:
  Failed to watch *v1.Pod: failed to list *v1.Pod:
  The provided continue parameter is too old to display a consistent list result.
  (watch of *v1.Pod ended with: too old resource version: 48213776 (48918302))
```

**Цепочка причин:**

1. etcd **сжимает (compacts)** старые ревизии (по умолчанию каждые 5 минут,
   `--etcd-compaction-interval`).
2. **Кеш watch** apiserver'а держит ограниченный кольцевой буфер недавних событий (размер на
   ресурс, ~100–1000 событий).
3. Клиент отсоединился (сетевой сбой, перезапуск apiserver'а, рестарт пода) и пытается
   возобновиться с `resourceVersion`, более старой, чем оба вышеуказанных.
4. apiserver больше не может произвести промежуточные события → `410 Gone`.

**Восстановление клиента — полный relist**, а не возобновление:

```
watch падает с 410
   ↓
Reflector отбрасывает свою resourceVersion
   ↓
LIST (rv="0", с пагинацией через ?limit=500&continue=...)  ← может быть дорого
   ↓
Store.Replace(allObjects, newResourceVersion)          ← полное пересоздание кеша
   ↓
DeltaFIFO выпускает дельты Sync/Replaced для всего
   ↓
каждый объект снова проходит через UpdateFunc контроллера
   ↓
WATCH возобновляется с newResourceVersion
```

> **Ключевая мысль:** Relist — причина, почему **контроллеры должны быть идемпотентны**. После
> 410 ваш reconciler вызывается для *каждого* объекта, который он наблюдает, без указания, что
> ничего не изменилось. Reconciler, выполняющий неидемпотентный побочный эффект (опубликовать
> сообщение в Slack, списать деньги с карты, инкрементировать счётчик) при каждом `UpdateFunc`,
> выстрелит весь накопившийся объём разом.

### Watch-закладки (bookmarks)

Без закладок контроллер, наблюдающий за тихим ресурсом (скажем, `StorageClass` — меняется раз в
год), держит `resourceVersion`, которая устаревает до сжатия, гарантируя `410` при следующем
переподключении. События `BOOKMARK` (`allowWatchBookmarks=true`, включено по умолчанию для
informer'ов с 1.17) периодически проталкивают no-op событие, несущее свежую `resourceVersion`,
поддерживая возможность возобновления для бездействующих наблюдателей.

**Подводный камень:** Кеш watch — **на экземпляр apiserver'а**. За балансировщиком нагрузки с 3
apiserver'ами переподключающийся клиент может попасть на инстанс, чей кеш находится на слегка
*более ранней* ревизии, чем та, с которой он отсоединился. С `resourceVersion="0"` это может
вернуть *устаревший* список — класс бага «я только что это создал, а следующий GET говорит, что
этого не существует». Используйте `resourceVersionMatch=NotOlderThan` с известной RV, или
консистентное чтение (`rv` не установлен), когда важно read-after-write.

---

## Архитектура client-go

Всё, что выше сырого REST-клиента, существует, чтобы эффективно ответить на один вопрос:
*«каково текущее состояние всех объектов типа X, не забивая API server'а до смерти?»*

```
                      kube-apiserver
                            │  LIST + WATCH (одно соединение на тип ресурса)
                            ▼
   ┌─────────────────────────────────────────────────────────────┐
   │ REFLECTOR                                                   │
   │  цикл ListAndWatch; на 410 → relist; отслеживает lastSyncRV │
   └───────────────────────────┬─────────────────────────────────┘
                               │ Add / Update / Delete / Replace / Sync
                               ▼
   ┌─────────────────────────────────────────────────────────────┐
   │ DeltaFIFO                                                   │
   │  map[key] → []Delta  (упорядоченные дельты на ключ объекта) │
   │  FIFO по КЛЮЧАМ, накапливающий дельты на ключ                │
   └───────────────────────────┬─────────────────────────────────┘
                               │ Pop() в единственной горутине processLoop информера
                               ▼
   ┌──────────────────┬────────────────────────────────────────────┐
   │ INDEXER / STORE  │ sharedProcessor → слушатели                │
   │ потокобезопасный │   ├── слушатель A: OnAdd/OnUpdate/OnDelete │
   │ map + индексы     │   ├── слушатель B: …                       │
   │ (по namespace,   │   └── у каждого свой кольцевой буфер, так  │
   │  кастомные индексы)│      что медленный обработчик не блокирует другие │
   └────────▲─────────┴──────────────────┬─────────────────────────┘
            │ чтения                     │ обработчики ставят в очередь КЛЮЧИ (ns/name), не объекты
   ┌────────┴─────────┐                  ▼
   │ LISTER           │        ┌────────────────────────────┐
   │ Get / List из    │        │ WORKQUEUE (с rate limit)   │
   │ локального кеша  │        │  дедупликация + задержка + backoff │
   └──────────────────┘        └──────────┬─────────────────┘
            ▲                              │ Get()
            └──────────────────────────────┤
                              ┌────────────▼────────────┐
                              │ WORKERS × N             │
                              │  reconcile(key):        │
                              │   obj = lister.Get(key) │
                              │   …выполнить работу…    │
                              │   Forget / AddRateLimited│
                              └─────────────────────────┘
```

### Ответственность компонентов

| Компонент | Ответственность | Ключевое свойство |
|---|---|---|
| **Reflector** | LIST+WATCH одного GVR, питание DeltaFIFO | Владеет восстановлением через relist-on-410 |
| **DeltaFIFO** | Очередь *дельт, ключуемых по ключу объекта* | Коалесцирует: 10 обновлений одного пода до Pop → одна запись с 10 дельтами |
| **Indexer / Store** | Потокобезопасный локальный кеш + вторичные индексы | `ByIndex("byOwner", uid)` избегает O(n)-сканирований |
| **Lister** | Типизированный read-only аксессор поверх Indexer'а | **Никогда не обращается к API server'у** |
| **SharedIndexInformer** | Reflector + DeltaFIFO + Indexer + распределение событий | *Shared* = один watch обслуживает много обработчиков |
| **SharedInformerFactory** | Дедуплицирует информеров по GVR между контроллерами | Запуск 5 контроллеров на Pod'ах ⇒ **1** watch подов |
| **Workqueue** | Дедупликация по ключу, rate limit, повтор с backoff'ом | Развязывает скорость событий от скорости reconcile |

### Почему workqueue хранит ключи, а не объекты

- **Дедупликация.** 50 быстрых обновлений `default/web-1` схлопываются в одну запись очереди, если
  worker ещё её не забрал. Согласование один раз против финального состояния дешевле и *более
  корректно*, чем согласование 50 промежуточных состояний.
- **Свежесть.** Worker вызывает `lister.Get(key)` в момент reconcile, получая самый новый
  кешированный объект, а не устаревший снимок, захваченный в момент события.
- **Обработка удаления.** Ключ, чей объект отсутствует в Lister'е, означает «удалён» —
  reconciler обрабатывает создание, обновление и удаление через один путь кода.

### Rate limiter

`workqueue.DefaultControllerRateLimiter()` — это **максимум** из двух лимитеров:

| Лимитер | Поведение |
|---|---|
| `ItemExponentialFailureRateLimiter` | На элемент: 5мс, 10мс, 20мс, … удвоение, ограничено 1000с |
| `BucketRateLimiter` (token bucket) | Общий: 10 qps, burst 100 — по *всем* элементам |

```go
// Forget() сбрасывает счётчик отказов для элемента. Забывать при успехе обязательно —
// пропустите это, и единственный более ранний отказ навсегда штрафует будущую задержку этого ключа.
if err := c.reconcile(key); err != nil {
    c.queue.AddRateLimited(key)   // backoff
    return true
}
c.queue.Forget(key)               // сбросить backoff
```

**Подводный камень:** `queue.Done(key)` должен вызываться в `defer` для каждого `Get()`. Именно
это позволяет тому же ключу быть повторно поставленным в очередь и забранным снова. Забыв об этом,
получаем ключ, обрабатываемый ровно один раз за время жизни процесса, а затем молча никогда
больше — печально известный трудноуловимый баг «мой контроллер перестал реагировать на один
конкретный объект».

---

## Оптимистичная конкурентность и паттерн retry-at-conflict

У Kubernetes **нет блокировок**. Каждый `Update` несёт `metadata.resourceVersion` объекта,
который apiserver использует как precondition транзакции etcd.

```
Клиент A: GET под (rv=1000) ──┐
Клиент B: GET под (rv=1000) ──┤
Клиент A: PUT под (rv=1000) ──┴──► etcd Txn: if(mod_rev==1000) put ⇒ OK, теперь rv=1001
Клиент B: PUT под (rv=1000) ─────► etcd Txn: if(mod_rev==1000) ⇒ ОТКАЗ
                                   ◄── 409 Conflict
                                   "the object has been modified;
                                    please apply your changes to the latest version"
```

```go
import "k8s.io/client-go/util/retry"

err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
    // НУЖНО повторно сделать GET внутри замыкания — повтор с тем же устаревшим
    // объектом будет конфликтовать вечно.
    cur, err := client.AppsV1().Deployments(ns).Get(ctx, name, metav1.GetOptions{})
    if err != nil {
        return err
    }
    cur.Spec.Replicas = ptr.To[int32](5)
    _, err = client.AppsV1().Deployments(ns).Update(ctx, cur, metav1.UpdateOptions{})
    return err
})
```

| Подход | Безопасен от конфликтов? | Затирает конкурентные изменения? | Примечания |
|---|---|---|---|
| `Update` с rv, без retry | Падает при конфликте | Нет | Корректно, но хрупко |
| `Update` с `RetryOnConflict` | Да | Нет | **Стандартный паттерн** |
| `Update` с `resourceVersion: ""` | Никогда не конфликтует | **Да, молча** | Опасно; last-write-wins |
| `Patch` (strategic/merge/JSON) | Нет конфликта по умолчанию | Частично | Field-scoped; хорош для статуса |
| Server-Side Apply | Конфликтует только по **оспариваемым полям** | Нет | Лучшее для декларативных контроллеров |

**Подводный камень:** `retry.RetryOnConflict` с **тем же объектом**, переиспользуемым между
попытками, — гарантированный бесконечный цикл конфликтов. Повторный `Get` внутри замыкания —
не опционален. Ревьюеры должны рассматривать замыкание `RetryOnConflict` без `Get` как дефект
по факту обнаружения.

---

## Server-Side Apply и владение полями

SSA (GA в 1.22) переносит логику слияния из клиента в apiserver и записывает **кто владеет каким
полем** в `metadata.managedFields`.

```bash
$ kubectl apply --server-side --field-manager=platform-team -f deploy.yaml
$ kubectl get deploy web -o yaml --show-managed-fields | yq '.metadata.managedFields'
- manager: platform-team
  operation: Apply
  apiVersion: apps/v1
  time: "2026-11-29T08:14:02Z"
  fieldsType: FieldsV1
  fieldsV1:
    f:spec:
      f:replicas: {}
      f:template:
        f:spec:
          f:containers:
            k:{"name":"app"}:        # ← ассоциативный список, ключ по name, не по индексу
              f:image: {}
              f:resources: {}
- manager: kube-controller-manager
  operation: Update
  subresource: status
  fieldsV1:
    f:status: { ... }
```

**Правила:**

- Apply, который *перестаёт* перечислять поле, которым раньше владел ⇒ поле **удаляется** (или
  возвращается к дефолту). Именно так SSA делает prune без клиентской аннотации
  last-applied.
- Apply, который устанавливает поле, которым владеет *другой* менеджер, с другим значением ⇒
  **409 Conflict**, перечисляющий конфликтующие поля и владельцев.
- `--force-conflicts` забирает владение. Используйте это осознанно, а не рефлекторно.

```
error: Apply failed with 1 conflict: conflict with "hpa-controller" using apps/v1:
  .spec.replicas
Please review the fields above--they currently have other managers. Use --force-conflicts
to overwrite them.
```

> **Ключевая мысль:** Эта точная ошибка — **корректное, желаемое** поведение, когда HPA владеет
> `spec.replicas`, а GitOps-инструмент пытается применить жёстко закодированное значение. Фикс —
> убрать `replicas` из применяемого манифеста (так что HPA остаётся единственным владельцем), **не**
> добавлять `--force-conflicts` — это заставляет GitOps и HPA бороться при каждой синхронизации.
> `ignoreDifferences` у ArgoCD на `/spec/replicas` — та же идея, выраженная декларативно (см.
> `08-gitops-delivery/deep-dives/argocd-sync-reconciliation.deep-dive.md`).

**Подводный камень:** SSA относится к спискам как к **ассоциативным** только если Go-тип несёт
маркер `+listType=map` / `patchMergeKey`. Авторы CRD, опустившие `x-kubernetes-list-type: map`,
получают `atomic`-списки, где любой apply, касающийся одного элемента, забирает владение **всем
списком** — тогда два контроллера, добавляющие к одному списку, навсегда затирают друг друга.

---

## Финализаторы и поток удаления

`DELETE` объекта с непустым `metadata.finalizers` **не** удаляет его.

```
DELETE /api/v1/namespaces/x/persistentvolumeclaims/data
   │
   ├── finalizers == []  →  немедленно удаляется из etcd
   │
   └── finalizers != []  →  установить metadata.deletionTimestamp = сейчас
                            установить metadata.deletionGracePeriodSeconds
                            объект ОСТАЁТСЯ читаемым, теперь "terminating"
                              │
                              │  каждый контроллер, наблюдающий за ним:
                              │    видит deletionTimestamp != nil
                              │    выполняет свою внешнюю очистку
                              │    УДАЛЯЕТ СВОЮ СОБСТВЕННУЮ строку финализатора
                              ▼
                            finalizers == []  →  apiserver собирает мусор (garbage-collects) объект
```

```go
const myFinalizer = "storage.example.io/cleanup-bucket"

if obj.DeletionTimestamp.IsZero() {
    if !controllerutil.ContainsFinalizer(obj, myFinalizer) {
        controllerutil.AddFinalizer(obj, myFinalizer)
        return r.Update(ctx, obj)
    }
} else {
    if controllerutil.ContainsFinalizer(obj, myFinalizer) {
        if err := r.deleteExternalBucket(ctx, obj); err != nil {
            return ctrl.Result{}, err          // повтор; финализатор остаётся, объект остаётся
        }
        controllerutil.RemoveFinalizer(obj, myFinalizer)
        return ctrl.Result{}, r.Update(ctx, obj)
    }
}
```

**Распространённые встроенные финализаторы:**

| Финализатор | На | Удаляется когда |
|---|---|---|
| `kubernetes.io/pvc-protection` | PVC | Ни один под его не использует |
| `kubernetes.io/pv-protection` | PV | Не привязан к PVC |
| `foregroundDeletion` | Любой владелец | Все зависимые удалены первыми |
| `kubernetes` | Namespace | Все namespaced-объекты в нём исчезли |

**Namespace застрял в `Terminating` — канонический инцидент:**

```bash
$ kubectl get ns legacy -o jsonpath='{.status.conditions}' | jq -r '.[].message'
Discovery failed for some groups, 1 failing: unable to retrieve the complete list of server APIs:
metrics.example.io/v1beta1: the server is currently unable to handle the request
```

Контроллер namespace должен перечислить **каждый** ресурс API, чтобы удалить его содержимое.
Мёртвый `APIService` (агрегированный API, чьи поддерживающие поды исчезли) ломает discovery, и
namespace виснет навсегда. Фикс — удалить сломанный `APIService`, **не** принудительно убирать
финализатор namespace — это навсегда осиротит каждый объект внутри него в etcd.

```bash
# Правильный фикс
kubectl get apiservice | grep False
kubectl delete apiservice v1beta1.metrics.example.io
```

**Подводный камень:** `kubectl delete --force --grace-period=0` **не** обходит финализаторы. Это
лишь сокращает окно корректного завершения для подов. Единственный способ обойти финализатор —
удалить его из `metadata.finalizers`, что следует рассматривать как граничащее с потерей данных.

---

## API Priority and Fairness

APF (GA 1.29) заменил грубые счётчики `--max-requests-inflight`. Он предотвращает ситуацию, когда
один неправильно ведущий себя клиент морит голодом control plane.

```
запрос ──► совпасть с ПЕРВЫМ FlowSchema по matchingPrecedence (меньше = раньше)
                 │ subject: пользователь / группа / serviceaccount
                 │ rule:    глаголы × apiGroups × resources × namespaces
                 ▼
         PriorityLevelConfiguration
                 │ nominalConcurrencyShares  (доля от общей конкурентности)
                 │ type: Limited | Exempt
                 ▼
         набор очередей: queues × handSize × queueLengthLimit
                 │ shuffle sharding по flowDistinguisher (обычно username/namespace)
                 ▼
         выполнен  |  в очереди  |  отклонён 429 (Retry-After)
```

| Встроенный уровень приоритета | Назначение |
|---|---|
| `system` | Трафик kubelet'а / узла |
| `leader-election` | Обновления lease — никогда не должны голодать |
| `node-high` | Обновления статуса узла |
| `workload-high` | Основные контроллеры (kube-controller-manager, scheduler) |
| `workload-low` | Всё остальное, включая большинство операторов |
| `global-default` | Несовпавшие запросы |
| `catch-all` | Последняя инстанция, крошечная конкурентность |
| `exempt` | `system:masters` — **никогда не ставится в очередь, никогда не троттлится** |

```bash
# Кто троттлится, и каким уровнем приоритета?
$ kubectl get --raw /metrics | grep -E 'apiserver_flowcontrol_(rejected|current_inflight)' | head
apiserver_flowcontrol_rejected_requests_total{flow_schema="service-accounts",priority_level="workload-low",reason="queue-full"} 18422
apiserver_flowcontrol_current_inflight_requests{priority_level="workload-low",request_kind="regular"} 31

# Какой flow в рамках этого уровня его забивает?
$ kubectl get --raw /debug/api_priority_and_fairness/dump_priority_levels
```

**Shuffle sharding** — ключевая защита: каждый flow (различаемый по пользователю или namespace)
хешируется в `handSize` очередей из `queues`. Два тяжёлых flow'а крайне маловероятно столкнутся
на *всех* своих очередях, так что неконтролируемый оператор деградирует сам себя, а не всех
остальных.

> **Ключевая мысль:** `system:masters` привязан к уровню приоритета `exempt`. Отладочный скрипт,
> запущенный с учётными данными cluster-admin в плотном цикле, **не может быть троттлирован
> APF** и с радостью расплавит apiserver. Работайте со scoped service account, а не с admin-
> kubeconfig.

**Подводный камень:** Контроллер, получающий 429, должен уважать заголовок `Retry-After`.
Дефолтный rate limiter client-go **не** читает его — клиентский троттлинг `rest.Config.RateLimiter`
(дефолт `QPS: 5, Burst: 10`) и серверный APF независимы, и именно клиентский порождает спам в логах
`Waited for 1.9s due to client-side throttling`. Поднятие client QPS без проверки запаса по APF
просто перемещает очередь с клиента на сервер.

---

## Разобранный пример: `kubectl apply` от начала до конца, затем реакция контроллера

### Часть A — серверный конвейер

```bash
$ kubectl apply -f web.yaml -v=8 2>&1 | grep -E 'Request Body|^I.*(GET|PATCH|POST) http|Response Status'
I1129 09:41:02  GET https://api.cluster:443/openapi/v3/apis/apps/v1 200 OK in 12 ms
I1129 09:41:02  GET https://api.cluster:443/apis/apps/v1/namespaces/shop/deployments/web 200 OK in 8 ms
I1129 09:41:02  Request Body: {"spec":{"template":{"spec":{"containers":[{"name":"app","image":"shop/web:2.7.1"}]}}}}
I1129 09:41:02  PATCH https://api.cluster:443/apis/apps/v1/namespaces/shop/deployments/web?fieldManager=kubectl-client-side-apply 200 OK in 61 ms
deployment.apps/web configured
```

Что содержат эти 61 миллисекунда:

| Этап | Что здесь произошло | Время |
|---|---|---|
| TLS + **authn** | Клиентский сертификат `CN=alice, O=platform` → пользователь `alice`, группа `platform` | 1 мс |
| **APF** | FlowSchema `global-default` → `workload-low`; конкурентность доступна, не в очереди | <1 мс |
| **authz** (RBAC) | `alice` → RoleBinding `platform-editors` → `patch deployments` в `shop` ⇒ allow | 2 мс |
| **mutating admission** | `DefaultStorageClass`, плагин `ServiceAccount`, затем webhook `istio-sidecar-injector` инжектирует контейнеры `istio-proxy` + `istio-init` (+100m CPU, +128Mi) | **38 мс** ← доминирует обратный проход webhook'а |
| **defaulting + validation** | Декодирование `apps/v1` → internal; дефолт `strategy.rollingUpdate.maxSurge=25%`, `terminationGracePeriodSeconds=30`, `dnsPolicy=ClusterFirst`; `strategy.Validate()` | 3 мс |
| **validating admission** | PSA (`enforce: baseline`) проверяет шаблон пода *после инжекции*; правило CEL `ValidatingAdmissionPolicy` "image must come from registry.corp" выполняется in-process | 6 мс |
| **quota** | `ResourceQuota shop-quota`: инжектированный sidecar учтён — `requests.cpu` 11.4 → 11.7 из 20 ⇒ allow | 2 мс |
| **persist** | Кодирование в storage-версию `apps/v1`, конвертный шифр AES-GCM (только Secret'ы; не этот объект), etcd `Txn{if mod_rev==48213776}` | 8 мс |
| **response + watch fanout** | 200 OK; etcd watch-событие → кеш watch apiserver'а → ~40 подключённых наблюдателей | 1 мс |

**Подводный камень:** 62% задержки запроса составил один mutating webhook.
`apiserver_admission_webhook_admission_duration_seconds` — эта метрика; webhook с p99 > 100 мс
превращает каждое создание пода в кластере в медленную операцию, а `timeoutSeconds: 30` с
`failurePolicy: Fail` превращает отказ webhook'а в отказ записи для всего кластера.

### Часть B — реакция контроллера

```
etcd rev 48213777
   │
   ▼  кеш watch apiserver'а
   │
   ▼  {"type":"MODIFIED","object":{Deployment web, rv:48213777}}
   │
 Reflector (информер deployment) → DeltaFIFO["shop/web"] = [{Updated, obj}]
   │
   ▼  Pop() informer processLoop
   │
 Indexer.Update(obj)                       ← локальный кеш теперь актуален
   │
   ▼  sharedProcessor → кольцевой буфер каждого слушателя
   │
 OnUpdate(old, new) в обработчике событий контроллера:
     if old.ResourceVersion == new.ResourceVersion { return }   // пропустить resync'и
     key, _ := cache.MetaNamespaceKeyFunc(new)                  // "shop/web"
     queue.Add(key)
   │
   ▼  workqueue дедуплицирует; горутина worker Get() → "shop/web"
   │
 reconcile("shop/web"):
     dep, err := lister.Deployments("shop").Get("web")   ← чтение из ЛОКАЛЬНОГО кеша, 0 API-вызовов
     if apierrors.IsNotFound(err) { /* удалён */ }
     …сравнить желаемое с наблюдаемым, подействовать…
   │
   ▼  queue.Forget(key); queue.Done(key)
```

```go
package main

import (
	"context"
	"fmt"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	appslisters "k8s.io/client-go/listers/apps/v1"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/util/workqueue"
	"k8s.io/klog/v2"
)

type Controller struct {
	lister appslisters.DeploymentLister
	synced cache.InformerSynced
	queue  workqueue.TypedRateLimitingInterface[string]
}

func main() {
	cfg, err := clientcmd.BuildConfigFromFlags("", clientcmd.RecommendedHomeFile)
	if err != nil {
		klog.Fatal(err)
	}
	// Дефолты клиентского троттлинга — 5 QPS / 10 burst — слишком низко для
	// контроллера, выполняющего массовые записи. Поднимите осознанно и проверьте запас по APF.
	cfg.QPS, cfg.Burst = 50, 100

	client := kubernetes.NewForConfigOrDie(cfg)

	// resyncPeriod: периодически повторно выпускать события Update для каждого кешированного объекта.
	// 0 отключает это. Ненулевое значение — страховочная сетка против пропущенных событий —
	// это НЕ замена корректной обработке watch'а, и это стоит полного прохода reconcile
	// каждый интервал.
	factory := informers.NewSharedInformerFactory(client, 10*time.Minute)
	depInformer := factory.Apps().V1().Deployments()

	c := &Controller{
		lister: depInformer.Lister(),
		synced: depInformer.Informer().HasSynced,
		queue: workqueue.NewTypedRateLimitingQueue(
			workqueue.DefaultTypedControllerRateLimiter[string]()),
	}

	depInformer.Informer().AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc: func(obj any) { c.enqueue(obj) },
		UpdateFunc: func(old, new any) {
			oldD, newD := old.(*appsv1.Deployment), new.(*appsv1.Deployment)
			// Resync повторно доставляет неизменённые объекты с идентичной resourceVersion.
			// Пропуск их избегает шторма полного reconcile каждый resyncPeriod.
			if oldD.ResourceVersion == newD.ResourceVersion {
				return
			}
			c.enqueue(new)
		},
		DeleteFunc: func(obj any) {
			// При пропущенном удалении информер доставляет tombstone, а не объект.
			if tomb, ok := obj.(cache.DeletedFinalStateUnknown); ok {
				obj = tomb.Obj
			}
			c.enqueue(obj)
		},
	})

	ctx := context.Background()
	factory.Start(ctx.Done())
	if !cache.WaitForCacheSync(ctx.Done(), c.synced) {
		klog.Fatal("cache sync failed")
	}
	// Никогда не согласовывать до синхронизации кешей: lister.Get вернул бы NotFound
	// для существующих объектов, и наивный контроллер "подчистил бы" их.

	for i := 0; i < 4; i++ {
		go c.runWorker(ctx)
	}
	<-ctx.Done()
}

func (c *Controller) enqueue(obj any) {
	key, err := cache.MetaNamespaceKeyFunc(obj) // "namespace/name"
	if err != nil {
		klog.Errorf("key func: %v", err)
		return
	}
	c.queue.Add(key)
}

func (c *Controller) runWorker(ctx context.Context) {
	for {
		key, shutdown := c.queue.Get()
		if shutdown {
			return
		}
		func() {
			defer c.queue.Done(key) // ОБЯЗАТЕЛЬНО — без этого ключ никогда больше не обрабатывается
			if err := c.reconcile(ctx, key); err != nil {
				klog.Errorf("reconcile %s: %v", key, err)
				c.queue.AddRateLimited(key) // 5мс → 10мс → 20мс … ограничено 1000с
				return
			}
			c.queue.Forget(key) // сбросить счётчик backoff этого ключа
		}()
	}
}

func (c *Controller) reconcile(ctx context.Context, key string) error {
	ns, name, err := cache.SplitMetaNamespaceKey(key)
	if err != nil {
		return err
	}
	dep, err := c.lister.Deployments(ns).Get(name) // локальный кеш — без API-вызова
	if apierrors.IsNotFound(err) {
		klog.Infof("deployment %s deleted; cleaning up", key)
		return nil // идемпотентный путь удаления
	}
	if err != nil {
		return err
	}
	fmt.Printf("reconciling %s image=%s ready=%d/%d\n",
		key, dep.Spec.Template.Spec.Containers[0].Image,
		dep.Status.ReadyReplicas, *dep.Spec.Replicas)
	return nil
}
```

**Четыре дефекта, которых этот набросок написан избегать** — все реальные, все распространённые:

| # | Дефект | Последствие |
|---|---|---|
| 1 | Reconcile до `WaitForCacheSync` | Lister возвращает `NotFound` для существующих объектов; GC-подобный контроллер удаляет реальные ресурсы |
| 2 | Отсутствующий `defer queue.Done(key)` | Этот ключ согласуется один раз в жизни, затем молча игнорируется навсегда |
| 3 | Нет проверки равенства `ResourceVersion` в `UpdateFunc` | Каждый `resyncPeriod` триггерит полный reconcile каждого объекта — выглядит как thundering herd с периодом 10 минут |
| 4 | Необработка `cache.DeletedFinalStateUnknown` | Паника утверждения типа при удалении, наблюдаемом только через relist |

> **Ключевая мысль:** Разделение informer/workqueue существует для того, чтобы **скорость событий
> и скорость reconcile были развязаны**. Тысяча быстрых изменений одного объекта порождают один
> reconcile против финального состояния. Контроллер, написанный напрямую против `Watch()` без
> этой машинерии, вместо этого выполнит тысячу reconcile'ов против тысячи промежуточных
> состояний — медленнее, и неправильно.

**Подводный камень:** `SharedInformerFactory` дедуплицирует информеров, только **созданных через
тот же инстанс фабрики**. Кодовая база, конструирующая вторую фабрику (распространено, когда
библиотека создаёт свою собственную), открывает *второй* watch на тот же ресурс. На кластере с
80 000 подов случайный дублирующий информер подов стоит дополнительных ~400 МБ RSS контроллера и
удваивает работу сериализации apiserver'а для этого watch'а.
