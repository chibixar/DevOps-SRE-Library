# Глубокое погружение: Custom Resource Definitions и операторы

> **Область охвата:** дизайн схемы CRD (структурные схемы, CEL-валидация, subresource'ы,
> версионирование), рантайм контроллера/оператора (informer'ы, workqueue, семантика reconcile,
> финализаторы, owner-ссылки, выбор лидера), и то, как операторы ломаются в production.
> Контекст Tier 1: [`../kubernetes.md`](../kubernetes.md#custom-resource-и-операторы). Про
> примитивы client-go под этим (informer'ы, watch bookmark'и, семантика resourceVersion) см.
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md);
> про conversion и validating webhook'и как компоненты admission см.
> [`admission-control-webhooks.deep-dive.md`](admission-control-webhooks.deep-dive.md); про
> лимиты размера объекта и хранилища etcd см.
> [`etcd-control-plane-internals.deep-dive.md`](etcd-control-plane-internals.deep-dive.md).

## Оглавление

- [CRD — это схема, а не поведение](#crd--это-схема-а-не-поведение)
- [Структурные схемы, pruning и дефолтирование](#структурные-схемы-pruning-и-дефолтирование)
- [Правила CEL-валидации](#правила-cel-валидации)
- [Subresource'ы, printer-колонки и generation](#subresourceы-printer-колонки-и-generation)
- [Архитектура рантайма контроллера](#архитектура-рантайма-контроллера)
- [Цикл Reconcile конкретно](#цикл-reconcile-конкретно)
- [Workqueue, requeue и backoff](#workqueue-requeue-и-backoff)
- [Конфликтующие конкурентные reconcile'ы](#конфликтующие-конкурентные-reconcileы)
- [Конвенции status и condition'ов](#конвенции-status-и-conditionов)
- [Финализаторы и удаление](#финализаторы-и-удаление)
- [Owner-ссылки и сборка мусора](#owner-ссылки-и-сборка-мусора)
- [Выбор лидера и HA](#выбор-лидера-и-ha)
- [Версионирование CRD и conversion-webhook'и](#версионирование-crd-и-conversion-webhookи)
- [Лимиты масштаба и производительности](#лимиты-масштаба-и-производительности)
- [Наблюдаемость операторов](#наблюдаемость-операторов)
- [Режимы сбоев и отладка](#режимы-сбоев-и-отладка)
- [Когда писать оператор, а когда обычный контроллер](#когда-писать-оператор-а-когда-обычный-контроллер)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## CRD — это схема, а не поведение

CustomResourceDefinition регистрирует новый тип API на API server'е — схема, валидация,
поверхность RBAC и хранилище etcd точно как у встроенного типа — но **сам по себе ничего не
делает**. Именно контроллер/оператор, согласовывающий его, делает его полезным.

```
              ┌────────────────── kube-apiserver ───────────────────┐
 kubectl ───► │ /apis/db.example.com/v1/namespaces/x/postgresusers  │ ──► etcd
              │  (apiextensions-apiserver: schema, prune, default,   │   /registry/db.example.com/
              │   CEL validate, convert)                             │     postgresusers/x/alice
              └──────────────────────────┬──────────────────────────┘
                                         │ watch
                                 ┌───────▼────────┐        императивные вызовы
                                 │   оператор     │ ─────────────────────────► PostgreSQL
                                 │ (reconciler)   │ ◄── наблюдение реального состояния ── (pg_roles)
                                 └───────┬────────┘
                                         │ PATCH /status
                                         ▼
```

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: postgresusers.db.example.com        # должно быть <plural>.<group>
spec:
  group: db.example.com
  names:
    kind: PostgresUser
    listKind: PostgresUserList
    plural: postgresusers
    singular: postgresuser
    shortNames: [pgu]
    categories: [db]                         # `kubectl get db` перечисляет все типы в категории
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
      additionalPrinterColumns:
        - { name: Ready, type: string, jsonPath: '.status.conditions[?(@.type=="Ready")].status' }
        - { name: Age,   type: date,   jsonPath: .metadata.creationTimestamp }
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              required: [username, database]
              properties:
                username: { type: string, pattern: '^[a-z_][a-z0-9_]{0,62}$' }
                database: { type: string }
                privileges:
                  type: array
                  items: { type: string, enum: [SELECT, INSERT, UPDATE, DELETE] }
                  x-kubernetes-list-type: set
            status:
              type: object
              properties:
                observedGeneration: { type: integer, format: int64 }
                conditions:
                  type: array
                  x-kubernetes-list-type: map
                  x-kubernetes-list-map-keys: [type]
                  items:
                    type: object
                    required: [type, status]
                    properties:
                      type: { type: string }
                      status: { type: string, enum: ["True", "False", "Unknown"] }
                      reason: { type: string }
                      message: { type: string }
                      lastTransitionTime: { type: string, format: date-time }
                      observedGeneration: { type: integer, format: int64 }
```

```bash
kubectl get crd postgresusers.db.example.com -o jsonpath='{.status.conditions}' | jq
kubectl explain postgresuser.spec --recursive          # отдаётся из опубликованной OpenAPI CRD
kubectl api-resources --api-group=db.example.com
```

**Подводный камень:** `Established=True` и `NamesAccepted=True` в статусе CRD означают только,
что API существует. Если контроллер не запущен, CR принимаются вечно с пустым статусом —
отслеживайте CR, у которых `status.observedGeneration` отстаёт от `metadata.generation`.

---

## Структурные схемы, pruning и дефолтирование

`apiextensions.k8s.io/v1` (GA 1.16) требует **структурную схему**: у каждого поля есть `type`,
нет `type`, спрятанного под `anyOf`/`oneOf`, metadata ограничены `name`/`generateName`.

| Расширение | Эффект | Использование |
|---|---|---|
| (дефолт) pruning | Неизвестные поля тихо **отбрасываются** при записи | Предотвращает мусор в etcd |
| `x-kubernetes-preserve-unknown-fields: true` | Сохранить неизвестные поля под этим узлом | Свободные конфигурационные блобы |
| `x-kubernetes-embedded-resource: true` | Узел — полный объект (apiVersion/kind/metadata валидируются) | Шаблоны (например, `spec.template`) |
| `x-kubernetes-int-or-string: true` | Принимает `80` или `"http"` | Порты, проценты |
| `x-kubernetes-list-type: atomic\|set\|map` | Семантика слияния для SSA / strategic merge | Списки, редактируемые несколькими менеджерами |
| `x-kubernetes-list-map-keys` | Ключевые поля для списков `map` | Condition'ы, ключом для которых является `type` |
| `x-kubernetes-map-type: atomic\|granular` | Семантика слияния карт | Селекторы (atomic) |
| `default:` | Применяется при чтении из etcd, при create/update | Дефолтирование без webhook'а (GA 1.17) |
| `nullable: true` | `null` разрешён вместо отбрасывания | Опциональные поля-указатели |

- **Дефолтирование происходит в трёх местах** — при запросах, при чтении из etcd (так что
  старые объекты получают новые дефолты), и после mutating admission. Дефолты не сохраняются,
  пока не произойдёт следующая запись.
- **Pruning тихий** — `kubectl apply` с опечаткой в поле проходит успешно, и поле исчезает.
  С версии 1.27 (GA) `kubectl` использует серверную валидацию полей (`--validate=strict`
  дефолт), которая вместо этого возвращает ошибку/предупреждение для неизвестных полей.

```bash
kubectl apply -f cr.yaml --validate=strict     # ошибка для неизвестных/дублирующихся полей (дефолт с 1.27)
kubectl apply -f cr.yaml --validate=warn
```

**Подводный камень:** `x-kubernetes-preserve-unknown-fields` в корне `spec` отключает pruning
*и* большую часть валидации для всего, что ниже — распространено в сгенерированных Helm'ом
CRD, и именно поэтому опечатки в таких CR никогда не отлавливаются.

---

## Правила CEL-валидации

`x-kubernetes-validations` — CEL-выражения, оцениваемые на API server'е. Beta 1.25 (включено по
умолчанию), **GA 1.29**. Заменяет большинство validating webhook'ов для CRD.

```yaml
spec:
  type: object
  x-kubernetes-validations:
    - rule: "self.minReplicas <= self.maxReplicas"
      message: "minReplicas must not exceed maxReplicas"
    - rule: "!has(oldSelf.database) || self.database == oldSelf.database"   # правило перехода
      message: "database is immutable"
      reason: FieldValueForbidden            # 1.28+: reason + fieldPath
      fieldPath: ".database"
  properties:
    minReplicas: { type: integer }
    maxReplicas: { type: integer, maximum: 100 }
    database:
      type: string
      x-kubernetes-validations:
        - rule: "self == oldSelf"
          message: "immutable"
```

| Функция | С версии | Примечания |
|---|---|---|
| `self`, `oldSelf` | 1.25 beta | `oldSelf` делает это правилом перехода — оценивается только на UPDATE |
| `messageExpression` | 1.27 | Динамический текст ошибки |
| `reason`, `fieldPath` | 1.28 | Машиночитаемая причина, точный путь ошибки |
| `optionalOldSelf` | 1.29 alpha → 1.30 beta → 1.33 GA | Оценивать правило перехода также при создании |
| Оценка стоимости | всегда | Неограниченным спискам нужен `maxItems` / строкам `maxLength`, иначе CRD отклоняется |

**Подводный камень:** создание CRD проваливается с `estimated rule cost exceeds budget`, когда
правило итерирует список без `maxItems`. Ограничивайте каждый список и строку, которых касаются
правила — это также защита от DoS.

---

## Subresource'ы, printer-колонки и generation

| Subresource | Путь | Поведение |
|---|---|---|
| `status` | `/status` | Основной endpoint игнорирует `.status`; `/status` игнорирует всё, кроме `.status`; отдельный RBAC (`postgresusers/status`) |
| `scale` | `/scale` | `specReplicasPath`, `statusReplicasPath`, `labelSelectorPath` → HPA и `kubectl scale` работают с CR |

- **`metadata.generation`** — увеличивается при каждом изменении чего угодно, кроме `.metadata`
  и `.status` *когда subresource status включён*. Без него записи статуса тоже поднимают
  generation, и `observedGeneration` теряет смысл.
- **`observedGeneration`** — контроллер записывает generation, над которой он последний раз
  действовал; `generation != status.observedGeneration` означает «ещё не согласовано».
- **Разделение писателей** — пользователь владеет `spec`, контроллер владеет `status`; с
  subresource'ом `kubectl apply` пользователя не может затереть status, а PUT статуса
  контроллером не может затереть spec.

```yaml
subresources:
  status: {}
  scale:
    specReplicasPath: .spec.replicas
    statusReplicasPath: .status.replicas
    labelSelectorPath: .status.selector
```

**Подводный камень:** без subresource статуса правки `spec` пользователем и обновления
`status` контроллером разделяют один `resourceVersion`, так что каждая правка пользователя
делает следующую запись статуса контроллером `409 Conflict` — а небрежный контроллер,
делающий полный PUT, может откатить spec пользователя.

---

## Архитектура рантайма контроллера

controller-runtime (используется Kubebuilder и Operator SDK) оборачивает client-go в Manager.

```
                 ┌──────────────────────── Manager (один процесс) ───────────────────────┐
 API server      │                                                                       │
  watch ───────► │  Кеш Shared Informer (на GVK: Reflector → DeltaFIFO → Indexer)        │
                 │        │ обработчики событий (Add/Update/Delete)                      │
                 │        ▼                                                              │
                 │  Предикаты (напр. GenerationChanged) ──► EventHandler (в ключ)        │
                 │        ▼                                                              │
                 │  Workqueue с ограничением темпа ── dedup по namespace/name ──┐        │
                 │        ▼                                              │               │
                 │  N воркеров (MaxConcurrentReconciles) ─► Reconcile(req)│               │
                 │        │  чтения: client.Get → кеш                    │ requeue       │
                 │        │  записи: client.Update/Patch → API server ───┘               │
                 │  Выбор лидера (Lease) · метрики :8080 · health :8081 · webhook'и      │
                 └───────────────────────────────────────────────────────────────────────┘
```

| Компонент | Роль | Ключевой дефолт |
|---|---|---|
| Кеш informer'а | Локальная, в конечном счёте консистентная копия наблюдаемых объектов | `SyncPeriod` 10ч (resync переставляет в очередь каждый объект) |
| Чтения клиента | Отдаются из кеша | Устаревшие на величину задержки watch |
| Записи клиента | Напрямую к API server | QPS/burst клиента исторически 20/30, если не задано |
| Workqueue | Дедуплицирует ключи, ограничивает темп повторов | Экспоненциально на элемент 5мс→1000с + общий bucket 10 qps/100 burst |
| Воркеры | Параллельные reconcile'ы между ключами | `MaxConcurrentReconciles: 1` |
| Выбор лидера | Одна активная реплика | Lease 15с / обновление 10с / повтор 2с |

```go
func (r *PostgresUserReconciler) SetupWithManager(mgr ctrl.Manager) error {
    return ctrl.NewControllerManagedBy(mgr).
        For(&dbv1.PostgresUser{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
        Owns(&corev1.Secret{}).                                    // watch Secrets we own
        Watches(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(r.mapConfigToUsers)).
        WithOptions(controller.Options{MaxConcurrentReconciles: 4}).
        Complete(r)
}
```

> **Ключевая мысль:** контроллеры **level-triggered**. Событие говорит лишь «что-то про ключ X
> изменилось»; Reconcile должен прочитать текущее состояние и сойтись к желаемому, никогда не
> действуя на основе содержимого события. Поэтому пропущенные или слитые события безвредны.

**Подводный камень:** `GenerationChangedPredicate` отфильтровывает обновления только статуса и
только метаданных — включая изменения меток и аннотаций. Оператор, реагирующий на аннотацию
(например, `force-sync`), никогда её не увидит; комбинируйте с `AnnotationChangedPredicate`
через `predicate.Or`.

---

## Цикл Reconcile конкретно

Оператор, наблюдающий за объектами `PostgresUser`, реализует тот же цикл
`watch → compare → reconcile`, что Tier 1 описывает для встроенных контроллеров:

```
функция Reconcile(request):
    pu = получить PostgresUser(request.namespace, request.name)       # из кеша
    если pu == null:
        return                                                   # удалён; финализатор уже сработал
    если pu.deletionTimestamp != null:
        return handleDeletion(pu)                                # см. Финализаторы

    ensureFinalizer(pu)

    actualUser = queryPostgres("SELECT rolname FROM pg_roles WHERE rolname = $1", pu.spec.username)

    если actualUser == null:
        createPostgresUser(pu.spec.username, pu.spec.database, pu.spec.privileges)
        setCondition(pu, Ready=True, reason="UserCreated")
    elif actualUser.privileges != pu.spec.privileges:
        alterPostgresUserPrivileges(pu.spec.username, pu.spec.privileges)
        setCondition(pu, Ready=True, reason="PrivilegesUpdated")
    else:
        setCondition(pu, Ready=True, reason="InSync")

    pu.status.observedGeneration = pu.metadata.generation
    patchStatus(pu)                                              # PATCH /status, не PUT
    return RequeueAfter(10m)                                     # перепроверить внешний дрейф
```

- **Оператор — это переводчик** — Kubernetes понятия не имеет, что такое «пользователь базы
  данных»; reconciler отображает декларативное намерение на императивный внешний API.
- **Внешний дрейф нуждается в `RequeueAfter`** — в Kubernetes ничего не меняется, когда DBA
  вручную удаляет роль; это заметит только таймированный requeue (или 10-часовой resync).
- **Писать статус патчем** — merge-patch или SSA на `/status` избегает конфликтов с правками
  spec.

| Возврат Reconcile | Эффект |
|---|---|
| `Result{}, nil` | Готово; `Forget` ключ (сброс backoff) |
| `Result{RequeueAfter: d}, nil` | Переставить в очередь после `d`, без роста backoff |
| `Result{Requeue: true}, nil` | Переставить в очередь с rate limiter'ом (backoff) — устарело в более новом controller-runtime в пользу `RequeueAfter` |
| `Result{}, err` | Переставить в очередь с rate limiter'ом; ошибка логируется и считается |
| `Result{}, reconcile.TerminalError(err)` | Логируется, **не** повторяется (controller-runtime 0.15+) |

**Подводный камень:** reconcile должен быть **идемпотентным**. Он вызывается на каждое
релевантное событие, на каждый resync, после каждого перезапуска и после каждой смены лидера.
Реализация, безусловно делающая `CREATE USER`, провалится с «role already exists» на следующем
проходе.

---

## Workqueue, requeue и backoff

Дефолтный rate limiter контроллера — `max(perItemExponential, overallTokenBucket)`.

**Разобранный пример — backoff на элемент с базой 5 мс, потолком 1000 с:**

| Сбой # | Задержка `5мс × 2^(n-1)` |
|---|---|
| 1 | 5 мс |
| 5 | 80 мс |
| 10 | 2.56 с |
| 15 | 81.9 с |
| 18 | 655 с |
| 19+ | ограничено 1000 с (~16.7 мин) |

- **Общий bucket** — 10 qps, burst 100 по всем ключам, так что массовый сбой 5000 объектов
  переставляет в очередь максимум ~10/с после первых 100.
- **Dedup** — ключ, уже находящийся в очереди, не добавляется дважды; ключ, обрабатываемый и
  повторно добавленный, помечается dirty и обрабатывается ещё раз после завершения текущего
  прогона.
- **Один ключ, один воркер** — один и тот же ключ никогда не согласовывается двумя горутинами
  в одном процессе.

**Разобранный пример — подбор размера `MaxConcurrentReconciles`:**

- 2000 CR, каждый reconcile занимает 200 мс (внешний вызов API).
- Старт / failover лидера: начальный список переставляет в очередь все 2000 ключей.
- 1 воркер: 2000 × 0.2 с = **400 с** до согласования последнего объекта.
- 8 воркеров: **50 с**, но 40 запросов/с к внешнему API — проверьте его rate limit.
- Устойчивое состояние: с `RequeueAfter: 10m`, 2000 / 600 с ≈ 3.3 reconcile/с ≈ 0.7 занятого воркера.

```bash
# метрики controller-runtime (дефолт :8080/metrics)
workqueue_depth{name="postgresuser"}
workqueue_queue_duration_seconds_bucket{name="postgresuser"}   # время ожидания в очереди
workqueue_work_duration_seconds_bucket{name="postgresuser"}    # время в Reconcile
workqueue_retries_total{name="postgresuser"}
controller_runtime_reconcile_total{controller="postgresuser",result="error|requeue|requeue_after|success"}
```

**Подводный камень:** возврат ошибки для *постоянного* условия (невалидный spec) держит ключ в
backoff вечно и раздувает метрики ошибок. Установите condition `Ready=False,
reason=InvalidSpec` и верните `nil` (или `TerminalError`); следующее изменение spec всё равно
вызовет новый reconcile.

---

## Конфликтующие конкурентные reconcile'ы

**Разобранный пример — два писателя гонятся за одним объектом:**

1. Пользователь обновляет `spec.privileges` `PostgresUser/alice` с `["SELECT"]` на
   `["SELECT","INSERT"]`, пока оператор согласовывает тот же объект из кешированной копии.
2. Обе копии имеют `metadata.resourceVersion: "1042"`.
3. Workqueue дедуплицирует по ключу (namespace/name), не по resourceVersion — watch-событие
   для правки пользователя помечает ключ dirty; он **не** согласовывается параллельно.
   `MaxConcurrentReconciles` контролирует только параллелизм между объектами.
4. Реальная гонка — между записью оператора и записью пользователя, попадающими в etcd.
   Правка пользователя поднимает `resourceVersion` до `1043`; `Update` оператора с `1042`
   отклоняется оптимистичной конкурентностью:
   ```
   Operation cannot be fulfilled on postgresusers.db.example.com "alice":
   the object has been modified; please apply your changes to the latest version and try again
   ```
5. **Правильная обработка** — трактуйте `409 Conflict` как повторяемую: верните ошибку
   (фреймворк переставит в очередь), или используйте `retry.RetryOnConflict`, чтобы заново
   получить и переприменить. Пометка dirty из шага 3 гарантирует ещё один reconcile против
   свежего объекта.

| Метод записи | Поведение при конфликте | Использование для |
|---|---|---|
| `Update` (PUT с RV) | 409, если RV устарел | Редко; замена всего объекта |
| `Patch` merge/JSON без RV | Без конфликта; последний писатель побеждает по полю | Status, отдельные поля |
| `Patch` с `MergeFromWithOptimisticLock` | 409, если устарел | Безопасное чтение-изменение-запись |
| Server-side apply (`client.Apply`, владелец поля) | Конфликт только на полях, которыми владеет другой менеджер | Контроллеры, управляющие подмножеством полей |

> **Ключевая мысль:** опасный баг — не сам 409, а его **проглатывание** — reconcile
> «успешен» против устаревших данных, статус всё ещё показывает `Ready=True` с прошлого раза, и
> правка пользователя не получает никакого действия, пока её не вызовет посторонний триггер.
> Это не падает и не логируется громко; это просто не сходится.

**Подводный камень:** чтение собственной записи из кеша сразу после `Update` возвращает
*старый* объект (задержка кеша). Никогда не ветвитесь по только что записанному значению из
кешированного клиента; используйте объект, возвращённый записью, или некешированный
`APIReader`.

---

## Конвенции status и condition'ов

Используйте `metav1.Condition` (`k8s.io/apimachinery/pkg/apis/meta/v1`) и хелпер
`meta.SetStatusCondition`.

| Поле | Значение |
|---|---|
| `type` | CamelCase, например `Ready`, `Progressing`, `Degraded` |
| `status` | `True` / `False` / `Unknown` |
| `observedGeneration` | Generation, для которой вычислен этот condition |
| `lastTransitionTime` | Меняется только когда меняется `status` |
| `reason` | Машинный токен в CamelCase: `UserCreated`, `ConnectionFailed` |
| `message` | Человеческая деталь |

- **Положительная полярность для сводных condition'ов** — `Ready=True` хорошо; инструментарий
  (`kubectl wait`, health Argo CD, kstatus) этого ожидает.
- **Не меняйте без надобности** — перезапись `lastTransitionTime` или временной метки в
  `message` на каждом reconcile создаёт запись на каждый reconcile и затопляет наблюдателей.

```bash
kubectl wait postgresuser/alice --for=condition=Ready --timeout=120s
kubectl get pgu -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,GEN:.metadata.generation,OBS:.status.observedGeneration'
```

**Подводный камень:** Argo CD и Flux вычисляют здоровье для CR только если существует health
check (встроенный Lua или конвенции `kstatus`). CR без условных condition'ов показывает
`Healthy` вне зависимости — см. `08-gitops-delivery`.

---

## Финализаторы и удаление

```
kubectl delete pgu alice
   │
   ▼
API server: finalizers не пусты → установить metadata.deletionTimestamp (+ deletionGracePeriodSeconds)
   │          объект остаётся читаемым; spec фактически замораживается для новых финализаторов
   ▼
оператор видит обновление → DeletionTimestamp != nil
   │   DROP ROLE alice в PostgreSQL (идемпотентно: IF EXISTS)
   │   удалить "db.example.com/finalizer" из metadata.finalizers  (PATCH)
   ▼
finalizers пусты → API server удаляет из etcd → watch-событие DELETE
```

```go
const fin = "db.example.com/finalizer"
if pu.DeletionTimestamp.IsZero() {
    if controllerutil.AddFinalizer(pu, fin) { return ctrl.Result{}, r.Update(ctx, pu) }
} else {
    if controllerutil.ContainsFinalizer(pu, fin) {
        if err := r.dropRole(ctx, pu.Spec.Username); err != nil { return ctrl.Result{}, err }
        controllerutil.RemoveFinalizer(pu, fin)
        return ctrl.Result{}, r.Update(ctx, pu)
    }
}
```

| Сценарий застрявшего удаления | Причина | Решение |
|---|---|---|
| CR вечно `Terminating` | Оператор не работает / crash-loop | Восстановить оператор; он завершит очистку |
| CR `Terminating`, оператор работает | Очистка постоянно ошибается (внешняя система недоступна) | Исправить внешний доступ, или удалить финализатор после ручной очистки |
| Namespace `Terminating` | CR внутри держат финализаторы | `kubectl get ns x -o jsonpath='{.status.conditions}'` называет блокирующие ресурсы |
| CRD `Terminating` | Инстансы всё ещё существуют (`InstanceDeletionInProgress`) | Сначала нужно удалить CR, для чего нужен оператор |
| Оператор удалён раньше его CR | Helm/OLM убрал контроллер | Переустановить, удалить CR, затем удалить оператор |

```bash
kubectl get pgu alice -o jsonpath='{.metadata.deletionTimestamp}{"  "}{.metadata.finalizers}'
kubectl get namespace shop -o jsonpath='{range .status.conditions[*]}{.type}={.status}: {.message}{"\n"}{end}'
# Последнее средство, ТОЛЬКО после подтверждения ручной очистки внешнего ресурса:
kubectl patch pgu alice --type=merge -p '{"metadata":{"finalizers":null}}'
```

> **Ключевая мысль:** удаление финализатора вручную не запускает очистку — оно её
> *пропускает*. Внешняя роль базы данных остаётся навсегда. Трактуйте удаление финализатора
> как «я выполнил очистку вручную».

**Подводный камень:** удаление CRD удаляет **каждый CR этого типа в каждом namespace**. Helm
chart, шаблонизирующий CRD под `templates/` (не `crds/`), удаляет все инстансы при `helm
uninstall`; Helm намеренно никогда не удаляет и не обновляет CRD, размещённые в `crds/`.

---

## Owner-ссылки и сборка мусора

```yaml
metadata:
  ownerReferences:
    - apiVersion: db.example.com/v1
      kind: PostgresUser
      name: alice
      uid: 3f1c...           # GC сопоставляет по uid, не по имени
      controller: true       # максимум один owner-контроллер
      blockOwnerDeletion: true
```

| Политика распространения | Поведение | Задаётся |
|---|---|---|
| `Background` (дефолт для большинства клиентов) | Owner удаляется сейчас; GC удаляет зависимые позже | Дефолт `kubectl delete` |
| `Foreground` | Owner получает финализатор `foregroundDeletion`; удаляется после зависимых с `blockOwnerDeletion` | `--cascade=foreground` |
| `Orphan` | Зависимые сохраняются, ownerRef'ы удаляются | `--cascade=orphan` |

- **Правила scope** — зависимый на уровне namespace может иметь owner'а кластерного уровня;
  зависимый кластерного уровня не может иметь owner'а на уровне namespace; cross-namespace
  owner-ссылки невалидны (GC трактует owner'а как отсутствующего и может **удалить**
  зависимый; события `OwnerRefInvalidNamespace` с версии 1.20).
- **`controllerutil.SetControllerReference`** — устанавливает ownerRef с `controller: true` и
  отказывается, если другой контроллер уже владеет объектом.
- **`Owns()`** в builder'е — наблюдает за принадлежащими объектами и переставляет owner'а в
  очередь; удалённый Secret вызывает reconcile, который его пересоздаёт.

**Подводный камень:** оператор, устанавливающий owner-ссылку с неправильным UID (например,
после пересоздания owner'а с тем же именем), заставляет GC трактовать зависимый как
осиротевший и удалить его — баг «данные исчезли после восстановления», распространённый при
backup/restore CR. См.
[`kubernetes-backup-and-dr-velero.deep-dive.md`](kubernetes-backup-and-dr-velero.deep-dive.md).

---

## Выбор лидера и HA

Операторы обычно работают с 2+ репликами, ровно с одним активным reconciler'ом,
координируемым через Lease `coordination.k8s.io/v1`.

```
реплика A (лидер) ── обновляет Lease каждые RetryPeriod(2с) ──► Lease.spec.renewTime
реплика B (standby) ─ опрос каждые 2с; получить, если renewTime + LeaseDuration(15с) < сейчас
A теряет доступ к API ─► не может обновить в пределах RenewDeadline(10с) ─► A завершается (прекращает reconcile)
B получает лидерство после ≤ 15с + 2с ─► запускает informer'ы ─► полный список ─► ставит в очередь каждый объект
```

| Параметр | Дефолт controller-runtime | Компромисс |
|---|---|---|
| `LeaseDuration` | 15с | Больше = медленнее failover, безопаснее при кратких сбоях API |
| `RenewDeadline` | 10с | Должен быть < LeaseDuration |
| `RetryPeriod` | 2с | Темп записи Lease |
| `LeaderElectionReleaseOnCancel` | false | true = быстрая передача лидерства при корректном завершении (только если процесс сразу завершается) |

**Разобранный пример — стоимость failover:** 50 000 CR; новый лидер перечисляет их (один
LIST, с пагинацией, кеш watch), затем ставит в очередь 50 000 ключей. Поскольку bucket 10
qps/100 burst применяется только к *повторам*, начальные добавления не ограничиваются темпом,
так что очередь резко растёт до 50 000; при 4 воркерах × 50 мс на no-op reconcile ≈
80 reconcile/с → **~10 мин** догонки, в течение которых новые изменения ждут в очереди.

**Подводный камень:** выбор лидера защищает от двух *здоровых* реплик, но не от
приостановленного процесса (пауза GC, замороженная VM), который возобновляется, думая, что всё
ещё лидер. Делайте внешние побочные эффекты идемпотентными и, где это важно, ограждайте их
(например, проверяйте держателя Lease перед разрушительными операциями).

---

## Версионирование CRD и conversion-webhook'и

CRD может обслуживать несколько версий (`v1alpha1`, `v1beta1`, `v1`); ровно одна —
`storage: true`. Объекты сохраняются в версии хранения *на момент их записи*; другие
обслуживаемые версии конвертируются при чтении и записи.

```yaml
versions:
  - name: v1beta1
    served: true
    storage: false
    deprecated: true
    deprecationWarning: "db.example.com/v1beta1 PostgresUser is deprecated; use v1"
  - name: v1
    served: true
    storage: true
conversion:
  strategy: Webhook                     # None = только переписывается apiVersion
  webhook:
    conversionReviewVersions: ["v1"]
    clientConfig:
      service:
        name: postgresuser-conversion-webhook
        namespace: operator-system
        path: /convert
      caBundle: <base64 PEM>
```

| Стратегия | Когда | Стоимость |
|---|---|---|
| `None` | Схемы идентичны, кроме строки версии | Бесплатно |
| `Webhook` | Переименованные/реструктурированные поля | Webhook вызывается на **каждое** cross-version чтение, запись и watch-событие |

**Безопасное удаление старой версии:**

1. Переключить `storage: true` на новую версию (новые записи используют её).
2. **Мигрировать сохранённые объекты** — переписать каждый объект (no-op обновление,
   например `kubectl get pgu -A -o json | kubectl replace -f -`, или
   kube-storage-version-migrator / встроенный API `StorageVersionMigration`, GA 1.37).
3. Проверить `kubectl get crd postgresusers.db.example.com -o jsonpath='{.status.storedVersions}'`.
4. Пропатчить `status.storedVersions`, убрав старую версию (только после шага 2).
5. Установить `served: false` для старой версии; убрать её из CRD в более позднем релизе.

**Подводный камень:** простой conversion-webhook'а ломает и **чтения** — API server должен его
вызвать, чтобы отдать `v1beta1`-чтение объекта, сохранённого как `v1`, и чтобы отдать
watch-события клиентам, наблюдающим за другой версией. Широко используемый CRD может стать
нечитаемым (и у его контроллеров informer'ы не синхронизируются), в то время как данные etcd
целы. Conversion-webhook'и — жёсткая runtime-зависимость, пока обслуживается более одной версии.

---

## Лимиты масштаба и производительности

| Лимит | Значение | Последствие |
|---|---|---|
| Макс. размер объекта | ~1.5 МиБ (дефолт etcd `--max-request-bytes`) | `etcdserver: request is too large`; не кладите блобы в CR |
| CRD на кластер | Жёсткого потолка нет; стоимость discovery/OpenAPI растёт | Сотни CRD (например, провайдеры Crossplane) замедляют discovery `kubectl` и память API server |
| Объекты на CRD | Десятки тысяч нормально; 100к+ требует внимания | Стоимость LIST, память informer'а в каждом наблюдающем контроллере |
| Наблюдатели | Каждый контроллер, наблюдающий за CRD, кеширует всё это | Память = объекты × размер × контроллеры |
| Темп записи status | Каждая запись = запись в etcd + веер watch | Status-метки времени в стиле heartbeat — антипаттерн |

- **Агрегированный discovery** (beta 1.27, GA 1.30) — один запрос возвращает все группы, срезая
  веер discovery на CRD, который замедлял `kubectl` при множестве CRD.
- **Scoping кеша** — `cache.Options{DefaultNamespaces: ...}` или селекторы меток/полей на тип
  объекта ограничивают память оператора; кеширование всех Secret'ов по всему кластеру —
  обычная причина OOM.
- **`selectableFields`** (alpha 1.30, beta 1.31, GA 1.32) — позволяет CRD объявлять поля,
  пригодные для `--field-selector`, включая серверную фильтрацию вместо клиентской.

**Подводный камень:** оператор, делающий `Owns(&corev1.Secret{})`, по умолчанию кеширует
**каждый Secret в кластере**. На большом кластере это гигабайты RAM и широкий грант RBAC —
ограничьте область кеша.

---

## Наблюдаемость операторов

| Сигнал | Метрика / источник | Алертить на |
|---|---|---|
| Темп ошибок | `controller_runtime_reconcile_errors_total` | Устойчивый темп > 0 |
| Задержка | `controller_runtime_reconcile_time_seconds` | Растущий p99 |
| Бэклог | `workqueue_depth`, `workqueue_queue_duration_seconds` | Глубина не уменьшается |
| Повторы | `workqueue_retries_total` | Одни и те же ключи повторяются |
| Лидерство | `leader_election_master_status` | Нет реплики = 1 |
| Схождение | `generation` vs `status.observedGeneration` | Отставание > N минут |
| Здоровье | `/healthz`, `/readyz` на `:8081` | Сбои проб |

**Подводный камень:** standby-реплики отчитываются `workqueue_depth=0` и без ошибок —
дашборды, усредняющие по репликам, скрывают сломанного лидера. Фильтруйте по лидеру или
суммируйте.

---

## Режимы сбоев и отладка

| Симптом | Вероятная причина | Первая проверка |
|---|---|---|
| CR создан, статус пуст | Оператор не работает, не хватает RBAC для CR, неправильный watch-namespace | Логи оператора; `kubectl auth can-i list pgu --as=system:serviceaccount:op:op` |
| `observedGeneration` отстаёт | Reconcile ошибается или бэклог очереди | `workqueue_depth`, логи, отфильтрованные по имени объекта |
| Оператор OOMKilled при старте | Кеширует слишком много (все Secret'ы/ConfigMap'ы) | Профиль heap; ограничить кеш |
| Статус постоянно скачет | Два контроллера пишут одно и то же поле; недетерминированный статус | `managedFields` на объекте |
| `failed to list *v1.X: ... the server could not find the requested resource` | CRD не установлен или версия не обслуживается | `kubectl get crd`, флаги `served` |
| `conversion webhook for db.example.com/v1beta1 ... failed` | Conversion-webhook упал / TLS | Поды webhook'а, `caBundle` |
| Обновления тихо теряются | 409 проглочен; статус записан через PUT | Ревью кода путей записи |
| Громоподобный reconcile каждые 10ч | Resync всех объектов `SyncPeriod` | Ожидаемо; убедитесь, что no-op reconcile дёшевы |
| `kubectl apply` большого CRD падает с `metadata.annotations: Too long` | Client-side apply хранит весь CRD в `last-applied` (лимит 256 КиБ) | `kubectl apply --server-side` |

```bash
kubectl get pgu alice -o yaml --show-managed-fields | yq '.metadata.managedFields[] | [.manager, .operation, .subresource]'
kubectl -n operator-system logs deploy/pg-operator | grep '"name":"alice"'
kubectl get lease -n operator-system
kubectl get --raw /apis/db.example.com/v1 | jq '.resources[].name'
```

**Подводный камень:** сбой аннотации `last-applied-configuration` на крупном CRD чрезвычайно
распространён с большими операторами (Prometheus Operator, Crossplane). Устанавливайте CRD с
`--server-side`.

---

## Когда писать оператор, а когда обычный контроллер

Kubebuilder и Operator SDK генерируют один и тот же manager/reconciler controller-runtime —
«оператор» — название этого паттерна, применённого к (часто внешней, stateful) логике
предметной области.

| Потребность | Инструмент |
|---|---|
| Одноразовый провижининг, без коррекции дрейфа | Job, Helm hook, Terraform, запускаемый из CI |
| Шаблонизация многих объектов K8s из одной спецификации | Helm/Kustomize, или инструмент композиции (composition'ы Crossplane, KRO) |
| Только политика/валидация | CEL в CRD, VAP, Kyverno |
| Непрерывная коррекция дрейфа внешнего состояния | Оператор |
| Stateful жизненный цикл (failover, бэкап, оркестрация обновлений) | Оператор (уровни возможностей 3–5) |

- **Уровни возможностей Operator Framework** — 1 Базовая установка, 2 Бесшовные обновления, 3
  Полный жизненный цикл (бэкап, восстановление после сбоя), 4 Глубокая аналитика (метрики,
  алерты), 5 Автопилот (автомасштабирование, тюнинг).
- **Стоимость работы** — каждый оператор — это долгоживущий, привилегированный процесс на
  кластер со своим собственным обновлением, RBAC, памятью кеша и поверхностью дежурства.

GitOps-reconciler'ы (Argo CD, Flux) — тот же цикл на уровне деплоймента — см.
`08-gitops-delivery`.

**Подводный камень:** операторы, создающие облачные ресурсы (базы данных, бакеты), превращают
`kubectl delete` в действие, уничтожающее данные. По умолчанию используйте поле
`deletionPolicy: Retain` и делайте разрушительную очистку явной.

---

## Вопросы для собеседования и ревью

1. CRD существует, и CR принимаются, но ничего не происходит. О чём это говорит, и что вы
   проверяете?
2. Почему включение subresource статуса меняет поведение `metadata.generation`, и почему это
   важно для `observedGeneration`?
3. Объясните level-triggered vs edge-triggered согласование и почему controller-runtime
   спроектирован вокруг первого.
4. Может ли один и тот же объект согласовываться конкурентно двумя воркерами в одном
   контроллере? Двумя репликами? Что предотвращает каждое из этих?
5. Ваш reconcile возвращает ошибку на каждый вызов для одного объекта. Опишите таймлайн
   повторов с дефолтными rate limiter'ами.
6. Namespace застрял в `Terminating`. Пройдите по поиску причины и безопасному решению.
7. Что происходит с существующими CR, когда вы удаляете CRD? Как Helm трактует CRD в `crds/`?
8. Как вы безопасно убираете устаревшую обслуживаемую версию из CRD, который был в production
   два года?
9. Почему простой conversion-webhook'а ломает чтения, а не только записи?
10. Ваш оператор OOM'ится на кластере из 3000 узлов, но не в staging. Какова наиболее
    вероятная причина?
11. Когда вы бы вернули `RequeueAfter` вместо ошибки, а когда `TerminalError`?
12. CEL-валидация vs validating webhook для CRD — компромиссы и ловушка бюджета стоимости.
