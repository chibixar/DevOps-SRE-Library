# Глубокое погружение: Admission Control и Webhook

> **Область охвата:** стадия admission конвейера обработки API-запроса — встроенные admission-плагины,
> mutating/validating webhook'и, in-process CEL-политики (ValidatingAdmissionPolicy,
> MutatingAdmissionPolicy), движки политик (Gatekeeper, Kyverno) и то, как всё это ломается.
> Контекст Tier 1: [`../kubernetes.md`](../kubernetes.md#архитектура-control-plane). Полный
> жизненный цикл запроса и API Priority & Fairness — в
> [`kubernetes-api-machinery-and-client-go.deep-dive.md`](kubernetes-api-machinery-and-client-go.deep-dive.md);
> про Pod Security Admission — в [`pod-security-standards.deep-dive.md`](pod-security-standards.deep-dive.md);
> про hardening admission на уровне CIS — в
> [`kubernetes-security-hardening-cis.deep-dive.md`](kubernetes-security-hardening-cis.deep-dive.md).

## Оглавление

- [Полный конвейер обработки запроса](#полный-конвейер-обработки-запроса)
- [Встроенные admission-плагины](#встроенные-admission-плагины)
- [Механика webhook'а на проводе](#механика-webhookа-на-проводе)
- [Справочник по полям WebhookConfiguration](#справочник-по-полям-webhookconfiguration)
- [Порядок, параллелизм и повторный вызов](#порядок-параллелизм-и-повторный-вызов)
- [failurePolicy и самонанесённый инцидент](#failurepolicy-и-самонанесённый-инцидент)
- [Безопасное ограничение области webhook'ов](#безопасное-ограничение-области-webhookов)
- [TLS, сертификаты и сетевая достижимость](#tls-сертификаты-и-сетевая-достижимость)
- [Задержка и её накопительный эффект](#задержка-и-её-накопительный-эффект)
- [ValidatingAdmissionPolicy и CEL](#validatingadmissionpolicy-и-cel)
- [MutatingAdmissionPolicy](#mutatingadmissionpolicy)
- [OPA Gatekeeper и Kyverno](#opa-gatekeeper-и-kyverno)
- [Как правильно написать сервер webhook'а](#как-правильно-написать-сервер-webhookа)
- [Режимы сбоев и отладка](#режимы-сбоев-и-отладка)
- [Крайние случаи](#крайние-случаи)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## Полный конвейер обработки запроса

Каждый API-запрос, создающий/изменяющий/удаляющий объект, проходит через строго упорядоченный
конвейер, прежде чем быть сохранённым в etcd.

```
client ──HTTPS──► kube-apiserver
   │
   ├─ 1. Authentication        кто?            сбой → 401
   ├─ 2. API Priority&Fairness  очередь/сброс   сбой → 429
   ├─ 3. Authorization (RBAC)   может ли он?    сбой → 403
   ├─ 4. Mutating admission     встроенные плагины ──► MutatingAdmissionPolicy (CEL)
   │                            ──► MutatingAdmissionWebhook (последовательно, по порядку)
   ├─ 5. Schema validation      OpenAPI / strategy.Validate   сбой → 422
   ├─ 6. Validating admission   встроенные плагины (PodSecurity, ResourceQuota, ...)
   │                            ──► ValidatingAdmissionPolicy (CEL, in-process)
   │                            ──► ValidatingAdmissionWebhook (параллельно)
   └─ 7. Persist to etcd        оптимистичная конкурентность   сбой → 409
```

- **Authentication** — устанавливает, *кто* делает запрос (клиентский сертификат, bearer-токен,
  OIDC-токен и т.д.); производит имя пользователя, UID и группы, ничего больше.
- **Authorization (RBAC или другой authorizer)** — определяет, *может ли* эта идентичность
  выполнить этот глагол к этому ресурсу; бинарное allow/deny от Role/ClusterRoleBinding (или
  авторизаторов Node, webhook, ABAC).
- **Mutating admission** — встроенные mutating-плагины и webhook'и могут **изменить** объект до
  его сохранения: внедрить sidecar'ы, установить дефолты, добавить метки.
- **Schema validation** — (возможно изменённый) объект валидируется против OpenAPI-схемы ресурса
  и стратегии валидации типа: структура, обязательные поля, типы.
- **Validating admission** — плагины и webhook'и, которые могут только **принять или отклонить**;
  дальнейшее изменение не допускается, по дизайну.
- **Persist** — только после прохождения каждой предыдущей стадии объект записывается в etcd.

```bash
kubectl get validatingwebhookconfigurations
kubectl get mutatingwebhookconfigurations
kubectl get validatingwebhookconfigurations <name> -o yaml    # failurePolicy, rules, timeoutSeconds
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings
```

> **Ключевая мысль:** изменение выполняется строго до валидации, чтобы валидация проверяла ровно
> то, что будет сохранено. Если бы валидация шла первой, более позднее изменение могло бы
> превратить принятый объект в тот, который провалил бы валидацию в своей финальной форме.

- **Authorization предшествует admission** — webhook никогда не может *предоставить* доступ; он
  может только дополнительно ограничить или изменить уже авторизованный запрос.
- **Admission применяется только к записям** — `CREATE`, `UPDATE`, `DELETE`, `CONNECT`
  (`pods/exec`, `pods/attach`, `pods/portforward`). `GET`/`LIST`/`WATCH` никогда не проходят
  через admission.
- **Квота оценивается после изменения** — requests внедрённого sidecar'а учитываются против
  `ResourceQuota`.

**Подводный камень:** `kubectl auth can-i` отвечает только за стадию 3. Запрос может быть
авторизован и всё равно отклонён admission'ом — «RBAC говорит да, но это проваливается» почти
всегда означает admission-контроллер.

---

## Встроенные admission-плагины

Скомпилированные в бинарник плагины, включаемые через `--enable-admission-plugins` и
`--disable-admission-plugins` на kube-apiserver. Дефолтный набор включён, даже если вы ничего не
передаёте.

| Плагин | Фаза | Что делает | По умолчанию включён |
|---|---|---|---|
| `NamespaceLifecycle` | Validating | Отклоняет создание в завершающихся/несуществующих namespace'ах; защищает `default`, `kube-system`, `kube-public` | Да |
| `LimitRanger` | Обе | Применяет дефолты `LimitRange`; отклоняет выходящие за рамки requests/limits | Да |
| `ServiceAccount` | Mutating | Устанавливает `serviceAccountName: default`, монтирует проецируемый токен | Да |
| `DefaultStorageClass` | Mutating | Заполняет `storageClassName` на PVC без него | Да |
| `DefaultTolerationSeconds` | Mutating | Добавляет toleration'ы `not-ready`/`unreachable` NoExecute, 300с | Да |
| `Priority` | Mutating | Резолвит `priorityClassName` в `spec.priority` | Да |
| `RuntimeClass` | Mutating | Добавляет `spec.overhead` из RuntimeClass | Да |
| `PodSecurity` | Validating | Обеспечивает Pod Security Standards согласно метке namespace (GA 1.25) | Да |
| `ResourceQuota` | Validating | Обеспечивает квоту namespace — должен быть последним в цепочке | Да |
| `NodeRestriction` | Validating | Kubelet может изменять только свой собственный Node и привязанные к нему поды | Не по умолчанию; kubeadm и управляемые провайдеры включают его |
| `StorageObjectInUseProtection` | Mutating | Добавляет финализаторы `kubernetes.io/pvc-protection` / `pv-protection` | Да |
| `TaintNodesByCondition` | Mutating | Taint'ует новые Node'ы `not-ready`, пока kubelet не сообщит готовность | Да |
| `MutatingAdmissionWebhook` | Mutating | Вызывает mutating webhook'и | Да |
| `ValidatingAdmissionWebhook` | Validating | Вызывает validating webhook'и | Да |
| `ValidatingAdmissionPolicy` | Validating | Оценивает CEL-политики in-process | Да (GA 1.30) |
| `AlwaysPullImages` | Mutating | Принудительно `imagePullPolicy: Always` (защита от кражи образов в multi-tenant) | Нет |
| `EventRateLimit` | Validating | Ограничивает темп записи Event'ов (alpha, нужен файл конфигурации) | Нет |

```bash
# статический под kubeadm — посмотреть, что реально включено
grep -- '--enable-admission-plugins' /etc/kubernetes/manifests/kube-apiserver.yaml
kube-apiserver -h | grep -A3 'enable-admission-plugins'   # печатает список включённых по умолчанию для этой версии
```

- **Управляемые control plane (EKS, GKE, AKS)** — вы не можете изменить список встроенных
  плагинов; под вашим контролем только webhook'и и CEL-политики.
- **Порядок встроенных плагинов фиксирован** в коде с версии 1.10; порядок значения флага не
  имеет значения.

**Подводный камень:** `NodeRestriction` — то, что останавливает скомпрометированный учётные
данные kubelet'а узла от переразметки *других* узлов или чтения произвольных секретов через
привязку подов — проверьте, что он включён для самоуправляемых кластеров.

---

## Механика webhook'а на проводе

Для каждого совпадающего webhook'а API server отправляет `AdmissionReview` через HTTPS POST,
содержащий объект, операцию, идентичность запрашивающего и, для `UPDATE`/`DELETE`, старый объект.

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "request": {
    "uid": "705ab4f5-6393-11e8-b7cc-42010a800002",
    "kind":     { "group": "", "version": "v1", "kind": "Pod" },
    "resource": { "group": "", "version": "v1", "resource": "pods" },
    "subResource": "",
    "requestKind":     { "group": "", "version": "v1", "kind": "Pod" },
    "requestResource": { "group": "", "version": "v1", "resource": "pods" },
    "name": "web-7d4b9",
    "namespace": "shop",
    "operation": "CREATE",
    "userInfo": { "username": "system:serviceaccount:kube-system:replicaset-controller",
                  "groups": ["system:serviceaccounts", "system:authenticated"] },
    "object":    { "...": "the full Pod being created (after earlier mutations)" },
    "oldObject": null,
    "dryRun": false,
    "options": { "kind": "CreateOptions", "apiVersion": "meta.k8s.io/v1" }
  }
}
```

Webhook отвечает с тем же `uid` и либо разрешает (опционально с патчем), либо отклоняет.

```json
{
  "apiVersion": "admission.k8s.io/v1",
  "kind": "AdmissionReview",
  "response": {
    "uid": "705ab4f5-6393-11e8-b7cc-42010a800002",
    "allowed": true,
    "patchType": "JSONPatch",
    "patch": "W3sib3AiOiAiYWRkIiwgInBhdGgiOiAiL3NwZWMvY29udGFpbmVycy8tIiwgInZhbHVlIjogey4uLn19XQ==",
    "warnings": ["image tag :latest is discouraged"],
    "auditAnnotations": { "policy-version": "2026-11-01" }
  }
}
```

Отказ несёт статус в стиле HTTP, который клиент видит дословно:

```json
{ "response": { "uid": "...", "allowed": false,
  "status": { "code": 403, "message": "container web has no memory limit" } } }
```

| Поле ответа | Назначение | Примечания |
|---|---|---|
| `uid` | Коррелирует с запросом | Должен повторить uid запроса, иначе вызов считается ошибкой |
| `allowed` | Принять/отклонить | Обязательно |
| `patch` + `patchType` | Изменение | Base64 JSON Patch (RFC 6902); `JSONPatch` — единственный поддерживаемый тип |
| `status.code` / `.message` | Детали отклонения | Показывается как `admission webhook "x" denied the request: <message>` |
| `warnings` | Неблокирующие сообщения | С версии 1.19; показывается kubectl как `Warning:`; рекомендуется максимум 120 символов каждое |
| `auditAnnotations` | Ключи, добавляемые к audit-событию | С префиксом имени webhook'а |

- **`requestKind` vs `kind`** — с `matchPolicy: Equivalent` запрос к `apps/v1beta1` может быть
  сконвертирован и отправлен как `apps/v1`; `requestKind` показывает, что реально отправил клиент.
- **Внедрение sidecar'а** — это просто патч — `istio-sidecar-injector` Istio и proxy injector
  Linkerd перехватывают Pod `CREATE` и возвращают операцию `add` на `/spec/containers/-`;
  исходный манифест никогда не упоминает sidecar.
- **Объект — это то, что создал контроллер, а не то, что вы применили** — webhook на подах видит
  поды, созданные контроллером ReplicaSet (`userInfo` = SA контроллера), а не ваш Deployment.

```json
[
  { "op": "add", "path": "/metadata/labels/team", "value": "payments" },
  { "op": "add", "path": "/spec/containers/-", "value": { "name": "proxy", "image": "envoy:v1.31" } }
]
```

**Подводный камень:** JSON Patch `add` на `/metadata/labels/team` проваливается, если
`/metadata/labels` не существует. Webhook'и должны выдавать
`{"op":"add","path":"/metadata/labels","value":{...}}`, когда карта отсутствует — классический
баг, проявляющийся только на объектах, созданных вообще без меток.

---

## Справочник по полям WebhookConfiguration

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: pod-policy.example.com
  annotations:
    cert-manager.io/inject-ca-from: policy-system/policy-webhook-cert   # CA injector заполняет caBundle
webhooks:
  - name: pods.policy.example.com              # должно быть полностью квалифицированным, уникальным в конфигурации
    admissionReviewVersions: ["v1"]            # обязательно в v1
    sideEffects: None                          # None | NoneOnDryRun
    failurePolicy: Fail                        # Fail (дефолт v1) | Ignore
    matchPolicy: Equivalent                    # Equivalent (дефолт v1) | Exact
    timeoutSeconds: 5                          # 1-30, дефолт v1 10
    clientConfig:
      service: { namespace: policy-system, name: policy-webhook, path: /validate, port: 443 }
      caBundle: <base64 PEM>
    rules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        resources: ["pods", "pods/ephemeralcontainers"]
        operations: ["CREATE", "UPDATE"]
        scope: Namespaced                      # Cluster | Namespaced | "*"
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: [kube-system, policy-system] }
    objectSelector:
      matchExpressions:
        - { key: policy.example.com/skip, operator: DoesNotExist }
    matchConditions:                           # CEL пред-фильтр; beta 1.28, GA 1.30
      - name: not-node-users
        expression: "!request.userInfo.username.startsWith('system:node:')"
```

| Поле | Значения / дефолт (admissionregistration v1) | Почему это важно |
|---|---|---|
| `failurePolicy` | `Fail` дефолт (был `Ignore` в v1beta1) | Определяет доступность vs обеспечение при ошибке webhook'а |
| `timeoutSeconds` | 1–30, дефолт 10 (было 30 в v1beta1) | Засчитывается в таймаут запроса клиента |
| `sideEffects` | `None`, `NoneOnDryRun` | Остальные (`Some`, `Unknown`) запрещены в v1; webhook'и с побочными эффектами ломают `--dry-run=server` |
| `matchPolicy` | `Equivalent` дефолт | Перехватывает запросы через другие версии API того же ресурса |
| `reinvocationPolicy` | `Never` дефолт, `IfNeeded` (только mutating) | Повторно вызывает webhook, если более поздние изменения поменяли объект |
| `rules[].scope` | `*` дефолт | `Cluster` совпадает только с объектами кластерного уровня |
| `namespaceSelector` | Селектор меток на **Namespace** | Для самого объекта `Namespace` сопоставляется с его собственными метками |
| `objectSelector` | Селектор меток на объекте (старом и новом) | Метки контролируются пользователем — не граница безопасности |
| `matchConditions` | До 64 CEL-выражений, объединённых через AND | Фильтрует без сетевого вызова; ошибки следуют `failurePolicy` |

- **`clientConfig.url`** — альтернатива `service` для webhook'ов вне кластера; должен быть
  `https`, без логина/пароля, без фрагментов или query.
- **`kubernetes.io/metadata.name`** — неизменяемая метка, автоматически устанавливаемая на каждый
  Namespace с версии 1.21 (GA 1.22); безопасный способ исключать namespace'ы по имени.

**Подводный камень:** `resources: ["pods"]` **не** совпадает с subresource'ами. Чтобы
контролировать `kubectl exec`, нужен `pods/exec` с операцией `CONNECT`; чтобы покрыть эфемерные
debug-контейнеры, нужен `pods/ephemeralcontainers`. И наоборот, `resources: ["*/*"]` совпадает со
всем, включая `leases` и `events` — при дефолтном таймауте 10с и `Fail` это может положить control
plane.

---

## Порядок, параллелизм и повторный вызов

```
                 MUTATING (последовательно)                VALIDATING (параллельно)
obj ─► built-in ─► MAP ─► wh-A ─► wh-B ─► wh-C ─┐         ┌─► VAP (in-process)
                                                ├─schema─►├─► wh-X ─┐
           IfNeeded: если wh-B/wh-C изменили obj,│         ├─► wh-Y ─┼─► все allow? ─► etcd
           wh-A (IfNeeded) вызывается ещё раз ───┘         └─► wh-Z ─┘   любой deny → отклонение
```

- **Mutating webhook'и последовательны** — каждый видит результат предыдущего. API server
  упорядочивает их по конфигурации, затем по порядку в списке внутри конфигурации; документация
  явно говорит не полагаться на какой-либо порядок.
- **Validating webhook'и параллельны** — общая задержка ≈ самый медленный, а не сумма. Они
  должны быть свободны от побочных эффектов, потому что соседний webhook может всё равно
  отклонить запрос.
- **Повторный вызов (`reinvocationPolicy: IfNeeded`)** — если какой-либо более поздний плагин
  изменяет объект, webhook'и с `IfNeeded` вызываются **максимум ещё один раз**. Встроенные
  mutating-плагины тоже перезапускаются.
- **Идемпотентность обязательна** — повторно вызванный инжектор sidecar'ов должен обнаружить свой
  собственный sidecar и не добавить второй.

| Свойство | Mutating webhook | Validating webhook | ValidatingAdmissionPolicy |
|---|---|---|---|
| Может изменять | Да (JSON Patch) | Нет | Нет |
| Выполнение | Последовательное | Параллельное | In-process, до webhook'ов |
| Сетевой переход | Да | Да | Нет |
| Повторный вызов | Опционально, один раз | н/п | н/п |
| Видит финальный объект | Нет (более поздние mutator'ы могут его изменить) | Да | Да |

**Подводный камень:** никогда не *валидируйте* внутри mutating webhook'а. Более поздний mutator
может изменить объект после вашей проверки — поместите проверку в validating webhook или VAP,
чтобы он видел финальную форму.

---

## failurePolicy и самонанесённый инцидент

`failurePolicy: Fail` означает, что если webhook недостижим, таймаутится, возвращает не-2xx или
возвращает неразбираемое тело, сам API-запрос **отклоняется**.

| | `Fail` | `Ignore` |
|---|---|---|
| Webhook упал → | Совпадающие запросы отклонены | Совпадающие запросы приняты без проверки |
| Правильно для | Политика безопасности, обязательные инварианты | Дефолтирование, маркировка, best-effort изменение |
| Сбой | Громкий (инцидент) | Тихий (пробел в политике) |
| Наблюдаемость | Ошибки отклонения у клиентов | `apiserver_admission_webhook_fail_open_total` (1.38+; раньше `_count`) |

- **`Fail`** — более безопасный выбор для обеспечения безопасности (упавший политический webhook
  никогда тихо не пропускает всё), но упавший или перегруженный webhook может **заблокировать
  все совпадающие операции по всему кластеру**, включая те, что нужны для его починки.
- **`Ignore`** — сохраняет доступность кластера, но обеспечение тихо прекращается ровно тогда,
  когда инфраструктура нездорова, а это как раз момент, когда вы хотите максимальной строгости.

**Классический тупик:**

```
Deployment webhook'а (ns: policy-system) ── все реплики умирают (плохой rollout / потеря узла)
          │
Контроллер ReplicaSet: CREATE Pod policy-webhook-xyz
          │
apiserver ─► вызывает webhook (совпадает с подами во всех namespace'ах) ─► нет endpoint'ов ─► Fail
          │
          └─► CREATE пода отклонён ─► webhook никогда не возвращается ─► цикл
```

Этот паттерн вызывал реальные, публично задокументированные production-инциденты. Смягчения, по
порядку эффективности:

1. **Исключить собственный namespace webhook'а и `kube-system`** через `namespaceSelector`.
2. **`failurePolicy: Ignore`** для не связанных с безопасностью mutator'ов (инжекторы меток,
   дефолтеры).
3. **≥ 2 реплики, PDB, anti-affinity, `priorityClassName: system-cluster-critical`** для сервера
   webhook'а.
4. **Короткий `timeoutSeconds` (2–5с)**, чтобы *зависший* webhook не держал запросы по 10с каждый.
5. **Break-glass runbook** — удаление конфигурации всегда работает (см. ниже).

```bash
# Break-glass: webhook'и никогда не вызываются для самих объектов admissionregistration
kubectl delete validatingwebhookconfiguration pod-policy.example.com
# или смягчить вместо удаления
kubectl patch validatingwebhookconfiguration pod-policy.example.com --type=json \
  -p='[{"op":"replace","path":"/webhooks/0/failurePolicy","value":"Ignore"}]'
```

> **Ключевая мысль:** admission webhook'и не вызываются для объектов
> `ValidatingWebhookConfiguration`, `MutatingWebhookConfiguration`, `ValidatingAdmissionPolicy`
> или `ValidatingAdmissionPolicyBinding` — именно это гарантирует, что администратор всегда
> может удалить сломанный webhook. GitOps-инструменты (self-heal Argo CD) вернут его обратно,
> так что сначала приостановите синхронизацию.

**Подводный камень:** `Fail` + правило на `leases` или `nodes` останавливает heartbeat узлов;
узлы переходят в `NotReady` после `node-monitor-grace-period` (40с дефолт; 50с с версии 1.32), и
NoExecute-выселения следуют через 300с. Инцидент с webhook'ом становится инцидентом с нагрузкой.

---

## Безопасное ограничение области webhook'ов

```yaml
webhooks:
  - name: my-policy.example.com
    namespaceSelector:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "kube-node-lease", "webhook-system"]
    objectSelector:
      matchLabels: { app.kubernetes.io/managed-by: helm }
    matchConditions:
      - name: exclude-leases-and-events
        expression: "!(request.resource.resource in ['leases','events'])"
```

| Инструмент ограничения | Оценивается против | Стоимость | Граница безопасности? |
|---|---|---|---|
| `rules` | GVR + операция + scope | Бесплатно | Да |
| `namespaceSelector` | Метки Namespace | Бесплатно (informer) | Только если арендаторы не могут помечать namespace'ы |
| `objectSelector` | Метки объекта (старые + новые) | Бесплатно | Нет — автор объекта контролирует метки |
| `matchConditions` | CEL над request, object, oldObject, authorizer | µs, in-process | Да, если выражение корректно |

- **Исключить системные namespace'ы** — `kube-system`, `kube-node-lease` и собственный namespace
  webhook'а.
- **Предпочитать opt-in для арендаторов** — `namespaceSelector: {matchLabels: {policy: enforced}}`
  позволяет rollout проходить namespace за namespace; opt-out безопаснее для критичных для
  безопасности политик, как только они стабильны.
- **`matchConditions` может вызвать authorizer** — например,
  `authorizer.group('').resource('pods').namespace(request.namespace).check('admin').allowed()`,
  чтобы освободить привилегированных пользователей без лишнего круговорота.

**Подводный камень:** если у арендаторов есть `patch` на их собственных объектах Namespace,
метка opt-out на namespace — это обход. Либо запретите редактирование меток namespace (VAP),
либо переключитесь на метку opt-in, которую устанавливают только администраторы кластера.

---

## TLS, сертификаты и сетевая достижимость

API server — это **клиент**; webhook — TLS **сервер**. Каждый переход ниже должен работать.

```
kube-apiserver (сеть control plane)
   │  1. резолвинг service → endpoints (apiserver использует собственный поиск endpoint'ов, не CoreDNS)
   │  2. TCP к pod IP:targetPort    ← firewall / SG / NetworkPolicy / достижимость overlay
   │  3. TLS: проверка сертификата против caBundle, SAN = <svc>.<ns>.svc
   │  4. POST /validate?timeout=5s
   ▼
под webhook'а
```

| Симптом (текст ошибки клиента) | Слой | Типичная причина |
|---|---|---|
| `x509: certificate signed by unknown authority` | TLS | `caBundle` устарел после ротации сертификата; CA injector не работает |
| `x509: certificate is valid for X, not policy-webhook.policy-system.svc` | TLS | В SAN отсутствует имя `<svc>.<ns>.svc` |
| `no endpoints available for service "policy-webhook"` | Endpoints | Все поды не готовы/упали, несовпадение селектора |
| `context deadline exceeded` / `Client.Timeout exceeded` | Сеть или медленный сервер | Заблокированный порт, перегруженный webhook |
| `connection refused` | Сеть | Неправильный `targetPort`, сервер не слушает |
| `EOF` / `tls: handshake failure` | TLS | Сервер говорит на HTTP, или несовпадение версии/шифра TLS |

- **Управляемые control plane достигают узлов через firewall** — приватные кластеры GKE по
  умолчанию разрешают только 443/10250 из диапазона master. Webhook'у на 8443/9443 нужно
  дополнительное правило firewall. На EKS security group кластера должна разрешать порт webhook'а
  к SG узла/пода.
- **Overlay CNI на EKS** — если поды используют не-VPC overlay (например, overlay Calico/Cilium,
  заменяющий VPC CNI), управляемый control plane не может маршрутизировать к IP подов; подам
  webhook'а нужен `hostNetwork: true` или задокументированный обходной путь CNI.
- **NetworkPolicy** — политика deny-all ingress по умолчанию в namespace webhook'а должна
  разрешать исходный диапазон control plane на порту webhook'а.
- **Требование SAN** — TLS-стек Go игнорирует CN с версии Go 1.15; сертификаты без SAN
  проваливаются.

```bash
kubectl get validatingwebhookconfiguration pod-policy.example.com \
  -o jsonpath='{.webhooks[0].clientConfig.caBundle}' | base64 -d | openssl x509 -noout -subject -enddate
kubectl -n policy-system get secret policy-webhook-cert -o jsonpath='{.data.tls\.crt}' \
  | base64 -d | openssl x509 -noout -text | grep -A1 'Subject Alternative Name'
kubectl -n policy-system get endpointslices -l kubernetes.io/service-name=policy-webhook
```

**Подводный камень:** cert-manager ротирует серверный сертификат (дефолт 90д, обновление на
2/3 срока жизни), а CA injector обновляет `caBundle`. Если ротируется сам CA, а injector не
работает, все вызовы webhook'а проваливаются одновременно — алертите на истечение `caBundle`,
а не только листового сертификата.

---

## Задержка и её накопительный эффект

Каждый совпадающий webhook добавляет сетевой круговой пробег к операции. Pod `CREATE` — самый
горячий путь admission в большинстве кластеров.

**Разобранный пример — бюджет admission для Pod CREATE:**

| Стадия | Задержка p99 | Последовательно/параллельно |
|---|---|---|
| Mutating: инжектор mesh | 45 мс | Последовательно |
| Mutating: mutate Kyverno | 60 мс | Последовательно |
| Mutating: резолвер digest образа (вызывает registry) | 180 мс | Последовательно |
| Повторный вызов инжектора (IfNeeded) | 45 мс | Последовательно |
| Validating: validate Kyverno | 70 мс | Параллельно |
| Validating: Gatekeeper | 90 мс | Параллельно |
| VAP (CEL) | < 1 мс | In-process |
| **Итого admission p99** | **45+60+180+45 + max(70,90) = 420 мс** | |

- **Fan-out Job'а** — Job с `parallelism: 500` создаёт поды с темпом client QPS
  controller-manager'а; при ~0.4с admission на под и ограниченной конкурентности контроллеров
  ReplicaSet/Job создание подов становится ограниченным admission задолго до того, как станет
  ограниченным планировщиком.
- **Scale-out HPA** — 50 → 200 реплик во время всплеска ждёт admission до того, как любой под
  вообще станет `Pending`.
- **Таймауты складываются** — таймаут запроса клиента (дефолт kubectl — отсутствует, у
  контроллеров часто 30с–60с) должен превышать *сумму* таймаутов mutating.

```bash
kubectl get --raw /metrics | grep -E 'apiserver_admission_webhook_admission_duration_seconds_(bucket|count)' \
  | grep 'name="pods.policy.example.com"'
```

| Метрика | Метки | Использование |
|---|---|---|
| `apiserver_admission_webhook_admission_duration_seconds` | `name`, `type`, `operation`, `rejected` | Гистограмма задержки по webhook'у |
| `apiserver_admission_webhook_rejection_total` (1.38+; раньше `_count`) | `name`, `error_type` (`calling_webhook_error`, `apiserver_internal_error`, `no_error`), `rejection_code` | Различает отказы политики от сбоев webhook'а |
| `apiserver_admission_webhook_request_total` | `name`, `code`, `rejected` | Темп запросов и HTTP-коды |
| `apiserver_admission_webhook_fail_open_total` (1.38+; раньше `_count`) | `name` | Webhook'и `Ignore`, провалившиеся открыто |
| `apiserver_admission_step_admission_duration_seconds` | `type`, `operation` | Общее время mutating vs validating |

**Подводный камень:** паттерн digest образа (webhook вызывает registry) помещает внешнюю
зависимость в путь создания Pod'а. Замедление registry становится замедлением scale-up по всему
кластеру — агрессивно кешируйте и держите такие webhook'и `Ignore`.

---

## ValidatingAdmissionPolicy и CEL

In-process валидация с использованием CEL — без сервера webhook'а, без TLS, без сети. Alpha
1.26, beta 1.28, **GA 1.30** (`admissionregistration.k8s.io/v1`).

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-limits }
spec:
  failurePolicy: Fail
  paramKind: { apiVersion: v1, kind: ConfigMap }
  matchConstraints:
    resourceRules:
      - apiGroups: ["apps"]
        apiVersions: ["v1"]
        resources: ["deployments"]
        operations: ["CREATE", "UPDATE"]
  variables:
    - name: containers
      expression: "object.spec.template.spec.containers"
  validations:
    - expression: "variables.containers.all(c, has(c.resources.limits) && 'memory' in c.resources.limits)"
      messageExpression: "'deployment ' + object.metadata.name + ' has a container without a memory limit'"
      reason: Invalid
    - expression: "object.spec.replicas <= int(params.data.maxReplicas)"
      message: "replicas above namespace maximum"
  auditAnnotations:
    - key: replicas
      valueExpression: "string(object.spec.replicas)"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: require-limits-prod }
spec:
  policyName: require-limits
  validationActions: [Deny, Audit]          # Deny | Warn | Audit (Deny и Warn взаимоисключающи)
  paramRef:
    name: limits-config
    namespace: policy-system
    parameterNotFoundAction: Deny
  matchResources:
    namespaceSelector:
      matchLabels: { env: prod }
```

| Аспект | Webhook | ValidatingAdmissionPolicy |
|---|---|---|
| Среда выполнения | Отдельный под, HTTPS | Внутри kube-apiserver |
| Режимы сбоев | Сеть, TLS, падение, таймаут | Ошибка выражения, лимит стоимости |
| Задержка | мс–сотни мс | µs |
| Выразительность | Что угодно (внешние поисковые запросы) | CEL над request/object/params; нет внешних вызовов |
| Изменение | Да (mutating webhook) | Нет (см. MutatingAdmissionPolicy) |
| Выкатка | Развернуть сервер + конфигурацию | Применить два объекта; сначала `Warn`/`Audit` |
| Проверка типов | Нет до времени выполнения | Выражения проверяются по схеме; предупреждения в `status.typeChecking` |

- **Переменные CEL** — `object`, `oldObject`, `request`, `params`, `namespaceObject`,
  `authorizer`, `variables`.
- **Бюджет стоимости** — у каждого выражения есть оценочный и runtime-лимит стоимости;
  неограниченные циклы по большим спискам отклоняются на момент создания.
- **`validationActions`** — `Warn` возвращает HTTP-предупреждения, `Audit` добавляет в audit-лог;
  используйте оба перед `Deny`.

**Подводный камень:** на `DELETE` `object` равен `null`, а `oldObject` задан. Выражения,
разыменовывающие `object` без защиты, завершаются с ошибкой, и с `failurePolicy: Fail` блокируют
удаления — ограничьте `operations` или защититесь через
`request.operation != 'DELETE'`.

---

## MutatingAdmissionPolicy

**Изменение** на основе CEL in-process: alpha 1.32, beta 1.34, **GA 1.36**
(`admissionregistration.k8s.io/v1`, включено по умолчанию).
Без binding политика ничего не делает.

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata: { name: add-team-label }
spec:
  matchConstraints:
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], resources: ["pods"], operations: ["CREATE"] }
  reinvocationPolicy: IfNeeded
  mutations:
    - patchType: ApplyConfiguration
      applyConfiguration:
        expression: >
          Object{ metadata: Object.metadata{ labels: {"team": namespaceObject.metadata.labels["team"]} } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata: { name: add-team-label }
spec:
  policyName: add-team-label
```

- **Типы патча** — `ApplyConfiguration` (семантика слияния server-side-apply) и `JSONPatch`.
- **Выполняется до mutating webhook'ов** в фазе mutating.
- **Применение** — заменяет простые webhook'и маркировки/дефолтирования; инжекторы sidecar'ов со
  сложным шаблонированием пока остаются webhook'ами.

**Подводный камень:** на control plane старше 1.36 управляемые провайдеры могут не
предоставлять его; не проектируйте платформу вокруг него без проверки списка включённых API
провайдера.

---

## OPA Gatekeeper и Kyverno

Оба — реализации admission webhook'а с декларативной политикой; оба также запускают фоновый
контроллер **audit**, сканирующий существующие объекты.

```yaml
# Kyverno ValidatingPolicy (CEL; legacy ClusterPolicy no longer executes since Kyverno 1.20)
apiVersion: policies.kyverno.io/v1
kind: ValidatingPolicy
metadata:
  name: require-resource-limits
spec:
  validationActions: [Deny]           # Deny | Audit | Warn
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    - message: "CPU and memory limits are required"
      expression: >-
        object.spec.containers.all(c,
          c.?resources.?limits.?cpu.hasValue() &&
          c.?resources.?limits.?memory.hasValue())
```

```yaml
# OPA Gatekeeper ConstraintTemplate (Rego) + Constraint
apiVersion: templates.gatekeeper.sh/v1
kind: ConstraintTemplate
metadata:
  name: k8srequiredlabels
spec:
  crd:
    spec:
      names: { kind: K8sRequiredLabels }
      validation:
        openAPIV3Schema:
          type: object
          properties:
            labels: { type: array, items: { type: string } }
  targets:
    - target: admission.k8s.gatekeeper.sh
      rego: |
        package k8srequiredlabels
        violation[{"msg": msg}] {
          required := input.parameters.labels
          provided := input.review.object.metadata.labels
          missing := required[_]
          not provided[missing]
          msg := sprintf("missing required label: %v", [missing])
        }
---
apiVersion: constraints.gatekeeper.sh/v1beta1
kind: K8sRequiredLabels
metadata: { name: ns-must-have-owner }
spec:
  enforcementAction: dryrun          # deny | dryrun | warn
  match:
    kinds: [{ apiGroups: [""], kinds: ["Namespace"] }]
  parameters: { labels: ["owner"] }
```

| | OPA Gatekeeper | Kyverno |
|---|---|---|
| Язык политик | Rego (также CEL через движок K8sNativeValidation в новых релизах) | CEL в YAML (типы `policies.kyverno.io`); прежние паттерны/JMESPath убраны в 1.20 |
| Изменение | Да (`Assign`, `AssignMetadata`, `ModifySet`) — вторично | Полноценно (`MutatingPolicy`) |
| Генерация ресурсов | Нет | Да (`GeneratingPolicy`, например дефолтная NetworkPolicy на namespace) |
| Верификация образов | Через внешних провайдеров данных | Встроенный `ImageValidatingPolicy` (cosign, notary) |
| Audit | Периодический, результаты в `status.violations` | Фоновое сканирование → CR `PolicyReport` |
| Переносимость | Rego переиспользуется вне K8s | Только K8s |
| Кривая обучения | Круче | Ниже для команд K8s |

**Развёртывание сначала в режиме audit** — `Audit`/`dryrun` → наблюдение → `Enforce`/`deny`:

1. Развернуть в режиме audit; нарушения отчитываются, ничего не блокируется.
2. Просмотреть `kubectl get policyreports -A` (Kyverno) или
   `kubectl get k8srequiredlabels ns-must-have-owner -o jsonpath='{.status.totalViolations}'`
   (Gatekeeper) за репрезентативный период (включая релизный цикл и batch job'ы).
3. Исправить или освободить легитимных нарушителей.
4. Переключиться на enforce; держать собственный namespace webhook'а исключённым.

**Подводный камень:** обеспечение политики на уровне Pod'а ломает *контроллеры*, а не
пользователей. Deployment принимается, создания Pod'ов контроллером ReplicaSet отклоняются, и
единственный сигнал — события `FailedCreate` на ReplicaSet. Механизм auto-gen Kyverno
(`spec.autogen.podControllers`) существует именно для того, чтобы также
валидировать на уровне Deployment, чтобы пользователи видели ошибку в момент apply.

---

## Как правильно написать сервер webhook'а

| Требование | Почему | Как |
|---|---|---|
| Идемпотентное изменение | Повторный вызов, повторы | Проверять перед добавлением (`если sidecar существует → no-op`) |
| Быстро, без блокирующего I/O на горячем пути | Таймаут = отклонение под `Fail` | Кеши informer'а, не живые GET к API |
| Обработка `dryRun: true` | `kubectl --dry-run=server` | Никаких внешних побочных эффектов; объявить `sideEffects: None` |
| Обработка всех зарегистрированных операций | У `DELETE` нет `object` | Ветвиться по `request.operation` |
| Повторить `uid` | Корреляция | Скопировать `request.uid` в `response.uid` |
| HA | Избежание тупика | ≥ 2 реплики, PDB, spread, priority class |
| Корректное завершение | Rolling update обрывает вызовы в полёте | `preStop` sleep ≥ распространение endpoint'ов, readiness gate |
| Расхождение версий | API server отправляет `v1` только если он в списке | `admissionReviewVersions: ["v1"]` |

```go
// controller-runtime webhook skeleton (sigs.k8s.io/controller-runtime/pkg/webhook/admission)
func (h *PodValidator) Handle(ctx context.Context, req admission.Request) admission.Response {
    if req.Operation == admissionv1.Delete {
        return admission.Allowed("delete not checked")
    }
    pod := &corev1.Pod{}
    if err := h.decoder.Decode(req, pod); err != nil {
        return admission.Errored(http.StatusBadRequest, err)
    }
    for _, c := range pod.Spec.Containers {
        if _, ok := c.Resources.Limits[corev1.ResourceMemory]; !ok {
            return admission.Denied(fmt.Sprintf("container %s has no memory limit", c.Name))
        }
    }
    return admission.Allowed("")
}
```

**Подводный камень:** webhook, делающий живой `GET` к API server на каждый вызов admission,
создаёт петлю обратной связи — под нагрузкой замедление API server замедляет webhook, что
замедляет API server. Читайте из кеша informer'а.

---

## Режимы сбоев и отладка

| Симптом | Вероятная причина | Первая команда |
|---|---|---|
| `Internal error occurred: failed calling webhook "x": ... context deadline exceeded` | Webhook медленный/недостижим | `kubectl -n <ns> get pods,endpointslices` для сервиса webhook'а |
| `admission webhook "x" denied the request: ...` | Отказ политики (работает как задумано) | Прочитать сообщение; проверить политику в режиме audit |
| Deployment применён, поды не появляются | Политика уровня Pod отклоняет контроллер ReplicaSet | `kubectl describe rs <rs>` → `FailedCreate` |
| Любая запись в кластере медленная | Слишком широкое правило (`*/*`) + медленный webhook | `apiserver_admission_webhook_admission_duration_seconds` по `name` |
| Узлы мечутся в NotReady | Webhook совпадает с `leases`/`nodes` | Проверить `rules`, исключить `kube-node-lease` |
| Дублирующиеся sidecar'ы | Неидемпотентный инжектор + повторный вызов | Изучить спецификацию пода, логи инжектора |
| `kubectl apply --dry-run=server` падает только так | `sideEffects` не None/NoneOnDryRun | `kubectl get mutatingwebhookconfiguration -o yaml` |
| Политика «не работает» | Правило пропускает subresource / версию API | Проверить `rules`, `matchPolicy`, `operations` |
| Namespace застрял в удалении | Webhook отклоняет `DELETE` объектов, держащих финализатор | Логи webhook'а; исключить `DELETE` |

**Какой webhook изменил мой объект?** Audit-логи записывают это (1.20+) на уровне `Metadata` и
выше:

```json
"annotations": {
  "mutation.webhook.admission.k8s.io/round_0_index_2":
    "{\"configuration\":\"istio-sidecar-injector\",\"webhook\":\"sidecar-injector.istio.io\",\"mutated\":true}",
  "patch.webhook.admission.k8s.io/round_0_index_2":
    "{\"configuration\":\"istio-sidecar-injector\",\"webhook\":\"sidecar-injector.istio.io\",\"patch\":[...],\"patchType\":\"JSONPatch\"}"
}
```

**Последовательность триажа:**

1. **Воспроизвести с server dry-run** — `kubectl apply --dry-run=server -f obj.yaml` прогоняет
   всю цепочку admission без сохранения.
2. **Определить webhook** — ошибка называет его; иначе перечислите конфигурации, чьи `rules`
   совпадают с GVR.
3. **Проверить endpoint'ы и здоровье подов** его сервиса.
4. **Проверить TLS** — декодировать `caBundle`, сравнить с издателем и SAN серверного
   сертификата.
5. **Проверить достижимость от control plane** — firewall/SG/NetworkPolicy на целевом порту
   (см. [`kubernetes-networking-cni-kubeproxy.deep-dive.md`](kubernetes-networking-cni-kubeproxy.deep-dive.md)).
6. **Проверить метрики задержки** по имени webhook'а.
7. **Break glass** только если кластер деградирован: patch `failurePolicy: Ignore` или удалить
   конфигурацию, с приостановленной синхронизацией GitOps.

**Подводный камень:** на управляемых control plane вы не можете читать логи API server'а
вживую; включите логирование control plane (EKS типы логов `api` + `audit` в CloudWatch, GKE
Cloud Logging) **до** инцидента.

---

## Крайние случаи

- **Webhook'и и `CONNECT`** — admission `pods/exec` видит объект `PodExecOptions`, а не Pod;
  декодируйте соответственно.
- **Удаление namespace** — контроллер namespace выдаёт `DELETE` для каждого объекта; webhook,
  отклоняющий удаления, держит namespace в `Terminating` бесконечно.
- **Static/mirror-поды** — kubelet создаёт mirror-поды для static-подов; admission может их
  отклонить (`NodeRestriction`, PSA), оставляя static-под работающим, но невидимым в API.
- **Server-side apply** — webhook видит слитый результат, а не применённый патч;
  `managedFields` тоже меняются.
- **Subresource status** — записи в `/status` — это `UPDATE` над subresource `status`; правило
  на `pods` без `pods/status` не увидит обновления статуса от kubelet (хорошо — пусть так и
  остаётся).
- **Порядок с PSA** — инжектор sidecar'ов, добавляющий привилегированный init-контейнер
  (например, `istio-init` Istio с `NET_ADMIN`), проверяется `PodSecurity` *после* внедрения;
  namespace'ы `restricted` отклоняют его, если только mesh не использует режим плагина CNI.
- **Сгенерированные имена** — при `CREATE` с `generateName` `request.name` пусто; логика на
  основе имени должна использовать `object.metadata.generateName`.
- **Большие объекты** — AdmissionReview несёт объект дважды при `UPDATE`; очень большие CR
  (~1 МиБ) могут превышать лимиты тела сервера webhook'а.
- **Число API server'ов** — каждая реплика API server вызывает webhook независимо; ёмкость
  webhook'а должна покрывать общий темп записи кластера, а не темп на реплику.

---

## Вопросы для собеседования и ревью

1. Почему mutating admission выполняется до validating admission, и почему validating webhook'ам
   разрешено выполняться параллельно, а mutating — нет?
2. Deployment успешно применяется, но поды не создаются. Пройдите по тому, как бы вы доказали,
   что причина — validating webhook.
3. Объясните самонанесённый тупик webhook'а. Назовите четыре смягчения и ранжируйте их.
4. Каковы дефолты v1 для `failurePolicy`, `timeoutSeconds` и `matchPolicy`, и чем они отличались
   в `v1beta1`?
5. Почему `objectSelector` не является границей безопасности, и когда `namespaceSelector` тоже
   ею не является?
6. Как вы гарантируете, что webhook также управляет `kubectl exec` и эфемерными
   debug-контейнерами?
7. Три mutating webhook'а на 50/80/200 мс p99 и два validating на 60/90 мс — какой p99 admission
   для создания Pod'а, и что меняется, если у одного mutator'а есть
   `reinvocationPolicy: IfNeeded`?
8. Когда бы вы выбрали ValidatingAdmissionPolicy вместо webhook'а, и чего она не может сделать?
9. Как вы находите, какой webhook добавил контейнер к работающему Pod'у?
10. Почему администратор всегда может удалить сломанную `ValidatingWebhookConfiguration`, и что
    обычно возвращает её обратно?
11. Ваш webhook работает на самоуправляемом кластере, но таймаутится на GKE private / EKS с
    overlay CNI. В чём разница?
12. Как вы выкатываете новую политику Kyverno или Gatekeeper на кластер из 300 namespace'ов без
    инцидента?
