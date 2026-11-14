# Глубокое погружение: hardening безопасности и CIS Benchmark

> **Область охвата:** программа hardening, организованная по **поверхности атаки**, а не как
> плоский чек-лист. Pod Security Standards / профили PSA охвачены в
> `pod-security-standards.deep-dive.md` — этот файл рассматривает PSA как один контроль среди
> многих и не повторяет профили. Механика RBAC — в
> `11-security/deep-dives/kubernetes-rbac-deep-mechanics.deep-dive.md`; здесь мы охватываем
> *опасные разрешения* и пути их эскалации. См. также
> `admission-control-webhooks.deep-dive.md`, `kubernetes-networking-cni-kubeproxy.deep-dive.md`,
> `11-security/deep-dives/supply-chain-security-sbom-signing.deep-dive.md`.

---

## Поверхности атаки

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  1. CONTROL PLANE      флаги apiserver, шифрование etcd + TLS, API kubelet   │
│     компрометация ⇒ ВЕСЬ КЛАСТЕР                                             │
├──────────────────────────────────────────────────────────────────────────────┤
│  2. AUTHORIZATION      глаголы RBAC, токены service account, impersonation   │
│     компрометация ⇒ латеральное перемещение, затем поверхность 1             │
├──────────────────────────────────────────────────────────────────────────────┤
│  3. WORKLOAD           securityContext, побег из контейнера, host namespaces │
│     компрометация ⇒ узел, затем поверхность 2 через учётные данные узла      │
├──────────────────────────────────────────────────────────────────────────────┤
│  4. NETWORK            NetworkPolicy, mTLS, egress                           │
│     компрометация ⇒ достижимость всего (дефолт — ПЛОСКИЙ и ОТКРЫТЫЙ)         │
├──────────────────────────────────────────────────────────────────────────────┤
│  5. SUPPLY CHAIN       происхождение образа, подписи, проверка admission     │
│     компрометация ⇒ вы сами разворачиваете код атакующего                   │
├──────────────────────────────────────────────────────────────────────────────┤
│  6. RUNTIME            детекция syscall/поведения, анализ audit-логов       │
│     именно здесь вы УЗНАЁТЕ, что 1–5 провалились                            │
└──────────────────────────────────────────────────────────────────────────────┘
```

> **Ключевая мысль:** Они складываются в **цепь**, и почти каждый реальный взлом Kubernetes
> проходит её в одном и том же направлении: workload → узел → service account → control plane.
> Ценность hardening'а в разрыве цепи в **нескольких** точках, потому что любой отдельный контроль
> рано или поздно будет неправильно настроен в одном namespace одной командой в один вторник.

---

## 1. Control Plane

### Флаги API server, которые реально важны

| Флаг | Небезопасное значение | Требуемое значение | Почему |
|---|---|---|---|
| `--anonymous-auth` | `true` | **`false`** | `true` маппит неаутентифицированные запросы в `system:anonymous`/`system:unauthenticated`. В сочетании с любым биндингом к этой группе — неаутентифицированный доступ к кластеру |
| `--authorization-mode` | `AlwaysAllow` | **`Node,RBAC`** | `AlwaysAllow` полностью отключает авторизацию. `Node` ограничивает kubelet'ы объектами их собственного узла |
| `--insecure-port` | любое | **удалён в 1.20** | Исторический незашифрованный порт 8080 без authn/authz |
| `--profiling` | `true` | **`false`** | `/debug/pprof` раскрывает содержимое памяти, включая секреты в полёте |
| `--audit-log-path` | не задан | **задан** | Нет audit-лога = нет криминалистики, нет детекции |
| `--audit-policy-file` | не задан | **задан** | Без политики ничего не логируется |
| `--encryption-provider-config` | не задан | **задан** | Иначе секреты хранятся в etcd **в base64-открытом виде** |
| `--service-account-lookup` | `false` | **`true`** | Проверяет, что SA токена всё ещё существует; иначе токены удалённых SA остаются валидными до истечения |
| `--tls-cipher-suites` | дефолт | явный сильный список | Убирает наборы CBC/3DES |
| `--request-timeout` | `60s` | `60s` или ниже | Устойчивость к Slowloris |
| `--kubelet-certificate-authority` | не задан | **задан** | Без него apiserver не проверяет сертификаты kubelet — MITM на apiserver↔kubelet |
| `--enable-admission-plugins` | — | включить `NodeRestriction`, `PodSecurity`, `AlwaysPullImages` | `NodeRestriction` — то, что останавливает скомпрометированный kubelet от редактирования других узлов |

```bash
# Проверка на kubeadm/самоуправляемом кластере
$ grep -E '^\s+- --(anonymous-auth|authorization-mode|profiling|audit-log-path|encryption-provider-config|enable-admission-plugins)' \
    /etc/kubernetes/manifests/kube-apiserver.yaml
    - --anonymous-auth=false
    - --authorization-mode=Node,RBAC
    - --profiling=false
    - --audit-log-path=/var/log/kubernetes/audit.log
    - --encryption-provider-config=/etc/kubernetes/enc/enc.yaml
    - --enable-admission-plugins=NodeRestriction,PodSecurity,AlwaysPullImages,ResourceQuota
```

**`AlwaysPullImages` заслуживает отдельного замечания:** без него любой под на узле может
сослаться на образ, уже закешированный там, **обходя собственную авторизацию реестра**.
Арендатор, знающий имя приватного образа другого арендатора, может его запустить. Цена —
дополнительный обход реестра на каждый старт пода.

**Подводный камень:** На управляемых control plane (EKS/GKE/AKS) вы **не можете задать
большинство этих флагов**, и соответствующие разделы CIS Benchmark — «Not Applicable» — именно
поэтому kube-bench поставляет отдельные профили `eks-1.x` / `gke-1.x`. Запуск общего профиля
против EKS производит десятки FAIL для файлов, которых не существует, топя реальные находки.

### Шифрование на покое

Дефолтный Kubernetes хранит Secret'ы в etcd **в кодировке base64, не зашифрованными**. У любого,
кто имеет доступ к директории данных etcd, файлу снапшота или образу диска, есть каждый Secret.

```bash
# Доказать это на незашифрованном кластере
$ ETCDCTL_API=3 etcdctl get /registry/secrets/default/db-password --print-value-only | hexdump -C | head -3
00000000  6b 38 73 00 0a 0c 0a 02  76 31 12 06 53 65 63 72  |k8s.....v1..Secr|
00000010  65 74 12 ... 70 61 73 73  77 6f 72 64 ... 73 33 63 |et.. password..s3c|
#                       ^^^^^^^^^^^^^^^^^^^^^^^ открытый текст
```

```yaml
# /etc/kubernetes/enc/enc.yaml  — EncryptionConfiguration
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
      - configmaps                       # часто упускается; часто содержит учётные данные
      - "*.example.io"                   # CRD, содержащие чувствительные данные
    providers:
      # ПОРЯДОК ВАЖЕН. ПЕРВЫЙ провайдер шифрует ЗАПИСИ.
      # ВСЕ перечисленные провайдеры пробуются по порядку для ДЕШИФРОВАНИЯ.
      - kms:
          apiVersion: v2                 # v2 — GA в 1.29; v1 устарел
          name: aws-kms
          endpoint: unix:///var/run/kmsplugin/socket.sock
          timeout: 3s
      - aescbc:
          keys:
            - name: key-2026-q4
              secret: <base64 32-байтный ключ>
      - identity: {}                     # НЕТ ШИФРОВАНИЯ — должен быть ПОСЛЕДНИМ, иначе ничего не шифруется
```

| Провайдер | Стойкость | Расположение ключа | Примечания |
|---|---|---|---|
| `identity` | **Нет** | — | Дефолт. Открытый текст |
| `secretbox` | XSalsa20-Poly1305 | **В конфигурационном файле на диске** | Быстро; ключ лежит рядом с данными |
| `aescbc` | AES-256-CBC + PKCS#7 | В конфигурационном файле | **Не аутентифицировано** — риски padding-oracle |
| `aesgcm` | AES-256-GCM | В конфигурационном файле | Аутентифицировано, но **требует дисциплины ротации ключа** (риск повторного использования nonce) |
| `kms` **v2** | Envelope: DEK на ресурс, KEK в KMS | **Внешний KMS/HSM** | **Правильный выбор.** v2 добавляет кеширование DEK, отслеживание key-ID, отсутствие KMS-вызова на каждую запись |

> **Ключевая мысль:** Провайдеры с локальным ключом (`aescbc`, `secretbox`, `aesgcm`) хранят ключ
> шифрования **в файле на узле control plane, читаемом root'ом, в том же бэкапе, что и снапшот
> etcd**. Они защищают от украденных дисков и утёкших снапшотов; они **не** защищают от
> компрометации узла control plane. Только `kms` с внешним провайдером отделяет ключ от данных.
> См. `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`.

**Включение шифрования не шифрует существующие Secret'ы.** Они остаются открытыми, пока не
перезаписаны:

```bash
kubectl get secrets -A -o json | kubectl replace -f -
# или, поддерживаемый инструмент:
kubectl get secrets -A -o json | jq '.items[].metadata.managedFields=null' | kubectl replace -f -
```

### etcd

| Контроль | Флаг | Почему |
|---|---|---|
| Требуется клиентский TLS | `--client-cert-auth=true`, `--trusted-ca-file` | Неаутентифицированный etcd на 2379 = cluster-admin, тривиально |
| Требуется peer TLS | `--peer-client-cert-auth=true`, `--peer-trusted-ca-file` | Мошеннический «член» может присоединиться и читать всё |
| Без auto-TLS | `--auto-tls=false`, `--peer-auto-tls=false` | Самоподписанные авто-сертификаты не проверяются против никакого CA |
| Адрес прослушивания | `--listen-client-urls=https://127.0.0.1:2379,https://<node-ip>:2379` | Никогда `0.0.0.0` на маршрутизируемом интерфейсе |
| Права на директорию данных | `700`, владелец `etcd` | CIS 1.1.11 |
| **Выделенный CA** | отдельный от CA Kubernetes | Иначе любой валидный клиентский сертификат кластера также валиден для etcd |

```bash
# Проверка одной командой, которая важнее всего
$ curl -sk https://10.20.1.11:2379/version
curl: (56) OpenSSL SSL_read: error:…:sslv3 alert bad certificate   # ← ХОРОШО: требуется клиентский сертификат

# Если это возвращает JSON, etcd не аутентифицирован, и кластер уже полностью скомпрометирован:
# {"etcdserver":"3.5.16","etcdcluster":"3.5.0"}
```

**Подводный камень:** Шифрование на покое защищает **хранилище** etcd. Оно ничего не даёт против
атакующего, который может достичь **apiserver** с токеном, умеющим `get secrets` — apiserver
расшифровывает прозрачно. Шифрование на покое — контроль для украденных дисков и утёкших
бэкапов, не для сбоев авторизации. Нужны оба; они решают разные проблемы.

### API kubelet

Каждый узел запускает HTTPS API на **10250**, способный выполнить exec в любой контейнер на этом
узле.

| Настройка | Небезопасно | Требуется |
|---|---|---|
| `authentication.anonymous.enabled` | `true` | **`false`** |
| `authorization.mode` | `AlwaysAllow` | **`Webhook`** (делегирует RBAC apiserver'а) |
| `authentication.webhook.enabled` | `false` | **`true`** |
| `authentication.x509.clientCAFile` | не задан | **задан** CA кластера |
| `readOnlyPort` | `10255` | **`0`** (отключён) |
| `--make-iptables-util-chains` | `false` | `true` |
| `protectKernelDefaults` | `false` | `true` |
| `streamingConnectionIdleTimeout` | `0` (никогда) | `5m` |
| `rotateCertificates` / `serverTLSBootstrap` | `false` | `true` |

```yaml
# /var/lib/kubelet/config.yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous: { enabled: false }
  webhook:   { enabled: true, cacheTTL: 2m }
  x509:      { clientCAFile: /etc/kubernetes/pki/ca.crt }
authorization:
  mode: Webhook
  webhook: { cacheAuthorizedTTL: 5m, cacheUnauthorizedTTL: 30s }
readOnlyPort: 0
protectKernelDefaults: true
streamingConnectionIdleTimeout: 5m
rotateCertificates: true
serverTLSBootstrap: true
eventRecordQPS: 0        # неограниченная запись событий помогает детекции
```

**Что раскрывает открытый kubelet — конкретно:**

```bash
# anonymous-auth=true + authorization-mode=AlwaysAllow на 10250:
$ curl -sk https://10.20.33.7:10250/pods | jq -r '.items[].metadata.name' | head
#   полный под-спек каждого пода на узле — ВКЛЮЧАЯ переменные окружения и имена томов секретов

$ curl -sk https://10.20.33.7:10250/runningpods/ | jq .     # живая инвентаризация

# И та, что заканчивает ангажемент:
$ curl -sk -X POST "https://10.20.33.7:10250/run/payments/postgres-0/postgres" \
       -d "cmd=cat /var/run/secrets/kubernetes.io/serviceaccount/token"
eyJhbGciOiJSUzI1NiIsImtpZCI6…        # ← произвольный exec в любой контейнер на узле
```

**Read-only порт (10255)** не имеет аутентификации **по дизайну** — он никогда не предназначался
быть достижимым. Он обслуживает `/pods`, `/spec`, `/metrics` и `/metrics/cadvisor`, которые вместе
раскрывают полную инвентаризацию нагрузок, образов и конфигурацию узла кластера. Он отключён по
умолчанию в современных дистрибутивах; всё равно проверьте.

**Подводный камень:** Задание `authorization.mode: Webhook` необходимо, но недостаточно —
*идентичности*, достигающей kubelet, всё ещё нужен RBAC, который её отклоняет. ServiceAccount,
привязанный к `system:kubelet-api-admin` (или любой роли с `nodes/proxy`), проходит авторизацию
webhook и получает ту же самую возможность произвольного exec. `nodes/proxy` — разрешение,
эквивалентное cluster-admin; аудируйте его явно.

---

## 2. RBAC: опасные разрешения

Большинство обзоров RBAC фокусируются на `cluster-admin`. Реальный риск — набор невинно
выглядящих разрешений, **эквивалентных** ему.

| Разрешение | Почему оно эквивалентно cluster-admin |
|---|---|
| **`create pods`** (любой namespace) | Смонтировать файловую систему хоста, смонтировать host-path `/var/lib/kubelet`, или запустить `hostPID` + `nsenter`. Также: работать от имени **любого ServiceAccount в этом namespace** |
| **`create pods/exec`, `pods/attach`, `pods/portforward`** | Выполнить внутри существующего контейнера, унаследовав его SA-токен и сетевую позицию |
| **`get/list secrets`** (на весь namespace) | Прочитать каждый SA-токен в namespace → действовать от имени любого из них |
| **`escalate` на roles/clusterroles** | Явно обходит проверку предотвращения эскалации привилегий. Предоставить себе что угодно |
| **`bind` на roles/clusterroles** | Создать binding к роли, которой у вас нет — тот же результат, другой глагол |
| **`impersonate`** на users/groups/serviceaccounts | Действовать от имени `system:masters` напрямую |
| **`create` на `serviceaccounts/token`** | Выпустить токен для любого SA в namespace |
| **`update/patch` на nodes** | Убрать taints, изменить метки, чтобы привлечь нагрузки на контролируемый вами узел |
| **`get` на `nodes/proxy`** | Прямой доступ к API kubelet = exec куда угодно |
| **`create/update` на `mutatingwebhookconfigurations`** | Перехватить и переписать каждый объект в кластере |
| **`create/update` на `validatingadmissionpolicies`** / `-bindings` | Отключить обеспечение политик |
| **`update` на `*/finalizers`** | Манипуляция ownership-ссылками → контроль над объектами между namespace |
| **`create` на `certificatesigningrequests/approval`** | Выпустить себе клиентский сертификат для любого пользователя/группы, включая `system:masters` |
| **`create` на `daemonsets`/`statefulsets`/`cronjobs`** | Косвенное создание подов — то же, что `create pods`, часто упускается ревьюерами |

> **Ключевая мысль:** `create pods` **в одном namespace** — самое частое и самое
> недооцениваемое из этого. Ревьюеры видят «ограничено одним namespace» и одобряют. Путь эскалации
> (полностью разобранный в конце этого файла) идёт namespace → узел → каждый под на этом узле →
> собственные учётные данные узла → часто cluster-admin. **Ограничение namespace не сдерживает
> создание подов, потому что поды работают на общих узлах.**

### Их поиск

```bash
# Всё, привязанное к cluster-admin
kubectl get clusterrolebindings -o json | jq -r '
  .items[] | select(.roleRef.name=="cluster-admin")
  | "\(.metadata.name): \(.subjects//[] | map(.kind+"/"+((.namespace//"")+"/"+.name)) | join(", "))"'

# Любая роль, предоставляющая wildcard-глаголы или wildcard-ресурсы
kubectl get clusterroles,roles -A -o json | jq -r '
  .items[] | . as $r | .rules[]?
  | select((.verbs[]?=="*") or (.resources[]?=="*"))
  | "\($r.kind) \($r.metadata.namespace // "-")/\($r.metadata.name): verbs=\(.verbs) res=\(.resources)"' \
  | grep -v '^ClusterRole -/cluster-admin'

# Конкретно глаголы эскалации
kubectl get clusterroles,roles -A -o json | jq -r '
  .items[] | . as $r | .rules[]?
  | select(.verbs[]? | IN("escalate","bind","impersonate"))
  | "\($r.kind) \($r.metadata.namespace // "-")/\($r.metadata.name): \(.verbs) on \(.resources)"'

# Кто может создавать поды, по всему кластеру (нужен `kubectl who-can` из krew)
kubectl who-can create pods --all-namespaces
kubectl who-can get secrets --all-namespaces
kubectl who-can '*' '*'
```

```bash
# Проверить эффективные разрешения конкретной идентичности — авторитетный ответ
kubectl auth can-i --list \
  --as=system:serviceaccount:ci:deployer --namespace=payments

kubectl auth can-i create pods \
  --as=system:serviceaccount:ci:deployer --namespace=kube-system
# no
```

### Токены service account

| Эпоха | Механизм | Свойства |
|---|---|---|
| До 1.21 | Токен SA на основе Secret | **Никогда не истекает**, хранится в Secret, читаем любым, у кого есть `get secrets`, валиден вечно после удаления SA |
| 1.21–1.23 | `BoundServiceAccountTokenVolume` становится дефолтом | Проецируемый токен: **ограничен по времени**, **ограничен аудиторией**, **привязан к объекту** (поду) |
| **1.24+** | **Secret не создаётся автоматически** для ServiceAccount | Legacy-токены должны запрашиваться явно |
| 1.26+ | Отслеживание токенов: метка `kubernetes.io/legacy-token-last-used`, метрика `serviceaccount_legacy_tokens_total` | Обнаружение оставшихся legacy-токенов; с 1.30 неиспользуемые автосгенерированные через год помечаются недействительными, позже удаляются |

```yaml
# Проецируемый токен — что реально получает современный под
volumes:
  - name: kube-api-access
    projected:
      sources:
        - serviceAccountToken:
            path: token
            expirationSeconds: 3607        # kubelet ротирует на ~80% срока жизни
            audience: https://kubernetes.default.svc
        - configMap: { name: kube-root-ca.crt, items: [{key: ca.crt, path: ca.crt}] }
        - downwardAPI:
            items: [{path: namespace, fieldRef: {fieldPath: metadata.namespace}}]
```

```yaml
# Отключить automount там, где он не нужен — большинство нагрузок никогда не вызывают API
apiVersion: v1
kind: ServiceAccount
metadata: { name: web, namespace: shop }
automountServiceAccountToken: false
---
apiVersion: v1
kind: Pod
spec:
  serviceAccountName: web
  automountServiceAccountToken: false     # уровень пода переопределяет уровень SA
```

> **Ключевая мысль:** ServiceAccount `default` в каждом namespace **не имеет разрешений**, что и
> заставляет команды считать его automount безвредным. Это не так: токен — это **валидные
> учётные данные кластера**, идентифицирующие реальный принципал, он достигает apiserver, и он
> перечисляет `/api` и `/version`. Что важнее, любой будущий RoleBinding, предоставляющий `default`
> SA что-либо (очень распространённый shortcut), мгновенно применяется к **каждому поду в
> namespace**, который не отказался явно. Задайте `automountServiceAccountToken: false` на
> `default` SA в каждом namespace как базовую линию.

**Подводный камень:** `automountServiceAccountToken: false` ломает всё, что говорит с API —
service mesh'и, использующие идентичность SPIFFE, бутстрапящуюся из SA-токена, издатель
`ServiceAccount` у cert-manager, операторы, и in-cluster-скрейп Prometheus эндпоинта `/metrics`,
требующего TLS client auth. Раскатывайте это по namespace с владельцами нагрузок, а не по всему
кластеру указом.

---

## 3. Hardening workload'ов

### Поля securityContext, которые имеют значение

```yaml
apiVersion: v1
kind: Pod
spec:
  automountServiceAccountToken: false
  hostNetwork: false
  hostPID: false
  hostIPC: false
  securityContext:                       # уровень ПОДА
    runAsNonRoot: true
    runAsUser: 10001
    runAsGroup: 10001
    fsGroup: 10001
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile:
      type: RuntimeDefault               # блокирует ~44 опасных syscall
    supplementalGroups: []
  containers:
    - name: app
      image: registry.corp/app@sha256:9f2a…   # DIGEST, не тег
      imagePullPolicy: Always
      securityContext:                   # уровень КОНТЕЙНЕРА — переопределяет уровень пода
        allowPrivilegeEscalation: false  # устанавливает no_new_privs; блокирует setuid-бинарники
        privileged: false
        readOnlyRootFilesystem: true
        runAsNonRoot: true
        capabilities:
          drop: ["ALL"]
          add: []                        # не добавлять НИЧЕГО обратно, пока не доказана необходимость
      volumeMounts:
        - { name: tmp,   mountPath: /tmp }
        - { name: cache, mountPath: /var/cache/app }
  volumes:
    - name: tmp
      emptyDir: { medium: Memory, sizeLimit: 64Mi }
    - name: cache
      emptyDir: { sizeLimit: 512Mi }
```

| Поле | Дефолт | Что блокирует |
|---|---|---|
| `privileged: false` | `false` | `privileged: true` предоставляет **все capabilities, все устройства, и отключает seccomp/AppArmor** — это root-шелл на узле, в одном `nsenter` |
| `allowPrivilegeEscalation: false` | `true` (!) | Устанавливает бит ядра `no_new_privs`. Без него setuid-бинарник внутри контейнера (`/bin/ping`, `sudo`) вновь получает привилегии, которые сбросил контейнер |
| `capabilities.drop: ["ALL"]` | 14 дефолтных capabilities Docker | `SYS_ADMIN` (монтирование, namespaces), `SYS_PTRACE` (чтение памяти других процессов), `NET_RAW` (ARP-спуфинг, raw-пакеты), `DAC_OVERRIDE` (обход прав файлов) |
| `readOnlyRootFilesystem: true` | `false` | Запись веб-шелла, подброс бинарника, изменение `/etc/passwd`, персистентность |
| `runAsNonRoot: true` | `false` | UID 0 контейнера — это **host UID 0** без user namespaces. Побег из ядра приземляется как root |
| `seccompProfile: RuntimeDefault` | **`Unconfined`, если не задан** | ~44 syscall, включая `keyctl`, `ptrace`, `mount`, `bpf`, `userfaultfd`, `unshare` |
| `hostPID/hostIPC/hostNetwork: false` | `false` | `hostPID` + `SYS_PTRACE` = чтение памяти любого процесса на узле, включая kubelet |
| Тома `hostPath` | разрешены | `/` → вся файловая система узла. `/var/run/docker.sock` → контроль над container-рантаймом. `/var/lib/kubelet` → секреты каждого пода |

> **Ключевая мысль:** `allowPrivilegeEscalation` по умолчанию **`true`**, а `seccompProfile`
> по умолчанию **не задан** (= `Unconfined` на уровне container-рантайма, хотя containerd
> применяет свой собственный дефолт для некоторых путей). Эти два дефолта означают, что в остальном
> «нормальный» под поставляется без фильтра syscall и со способностью вернуть сброшенные привилегии
> через setuid. Это два самых ценных однострочных добавления к любому под-спеку.

### User namespaces — структурное исправление

`hostUsers: false` (альфа 1.25, **GA 1.36**, `UserNamespacesSupport`) маппит UID 0 контейнера на
непривилегированный host UID. Процесс root внутри контейнера — это никто на узле.

```yaml
spec:
  hostUsers: false     # требует рантайм с поддержкой idmap mount (runc 1.2+, crun)
```

Это единственный контроль, делающий `runAsUser: 0` по-настоящему безопасным, и он нейтрализует
большой класс CVE, зависящих от получения host-root после побега.

### Обеспечение

| Механизм | Охват | Компромисс |
|---|---|---|
| **Pod Security Admission** (встроенный) | Три профиля PSS, маркированные на namespace | Фиксированные профили; никаких кастомных правил; никакой мутации. См. `pod-security-standards.deep-dive.md` |
| **ValidatingAdmissionPolicy** (CEL, GA 1.30) | Произвольная валидация, **в процессе** | Никакой мутации; никаких внешних запросов данных; только CEL |
| **Kyverno** | Валидация + **мутация** + генерация + проверка образов | Ещё один деплоймент для запуска и поддержания доступности |
| **OPA/Gatekeeper** | Валидация + мутация, Rego | Кривая обучения Rego; косвенность constraint-template |

```yaml
# ValidatingAdmissionPolicy — без вебхука, без лишних подов, без риска доступности
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-hardened-containers }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE","UPDATE"]
        resources: ["pods"]
  validations:
    - expression: >-
        object.spec.containers.all(c,
          has(c.securityContext) &&
          c.securityContext.?allowPrivilegeEscalation.orValue(true) == false &&
          c.securityContext.?readOnlyRootFilesystem.orValue(false) == true &&
          has(c.securityContext.capabilities) &&
          c.securityContext.capabilities.?drop.orValue([]).exists(d, d == 'ALL'))
      message: "every container must set allowPrivilegeEscalation=false, readOnlyRootFilesystem=true, capabilities.drop=[ALL]"
      reason: Forbidden
    - expression: >-
        object.spec.containers.all(c, c.image.contains('@sha256:'))
      message: "images must be referenced by digest, not tag"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: require-hardened-containers-binding }
spec:
  policyName: require-hardened-containers
  validationActions: [Deny, Audit]
  matchResources:
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: NotIn, values: [kube-system, kube-node-lease] }
```

**Подводный камень:** PSA оценивает **Под**, не Deployment. Deployment, нарушающий
`restricted`, **принимается** API server'ом; контроллер ReplicaSet затем не может создать поды, и
ошибка появляется в событиях ReplicaSet — не в выводе `kubectl apply`, и не в статусе синхронизации
ArgoCD. Deployment сидит на `0/3` с причиной, на которую никто не смотрит. Всегда задавайте `warn`
наряду с `enforce`, чтобы `kubectl apply` немедленно показывал нарушение.

---

## 4. Network

> **Ключевая мысль:** Без NetworkPolicy **каждый под может достичь каждого другого пода, в
> каждом namespace, на каждом порту.** Это не неправильная конфигурация — это заданное дефолтное
> поведение сетевой модели Kubernetes. Кластер с нулём NetworkPolicy имеет нулевую сетевую
> сегментацию, независимо от того, сколько у него namespace.

```yaml
# Базовая линия. По одной на namespace, ничего другое не работает без неё.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny-all, namespace: payments }
spec:
  podSelector: {}                 # ВСЕ поды в этом namespace
  policyTypes: [Ingress, Egress]  # оба направления; пропуск Egress оставляет egress широко открытым
---
# DNS должен быть явно разрешён заново, иначе всё ломается запутывающим образом
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns-egress, namespace: payments }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: kube-system }
          podSelector:
            matchLabels: { k8s-app: kube-dns }
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
---
# Затем разрешить ровно то, что нужно, явно
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: api-from-gateway, namespace: payments }
spec:
  podSelector: { matchLabels: { app: payments-api } }
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: infra } }
          podSelector:       { matchLabels: { app: envoy-gateway } }
      ports: [{ protocol: TCP, port: 8080 }]
```

### Egress — контроль, который ловит эксфильтрацию

| Цель | Политика |
|---|---|
| Сервис облачных метаданных `169.254.169.254` | **Блокировать для всех нагрузок** — он выдаёт IAM-роль узла. IMDSv2 с hop-limit 1 — дополнительный контроль |
| Интернет | Allowlist по CIDR, либо через egress-шлюз с allowlist доменов |
| Другие namespace | Default deny; разрешать явным `namespaceSelector` |
| `kube-apiserver` | Только поды, которым это реально нужно |

```yaml
# КРИТИЧНО: блокировать IMDS. Без этого любой под читает IAM-учётные данные узла.
  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 169.254.169.254/32      # IMDS
              - 169.254.170.2/32        # метаданные задачи ECS
              - 10.0.0.0/8              # держать внутренний трафик под контролем политики
```

```bash
# Тест, доказывающий это. Запустите из непривилегированного debug-пода в namespace.
$ kubectl run t --rm -it --image=curlimages/curl -n payments --restart=Never -- \
    curl -s --max-time 3 http://169.254.169.254/latest/meta-data/iam/security-credentials/
command terminated with exit code 28     # ← ХОРОШО: истёк таймаут, политика действует

# Если это возвращает имя роли, каждый под в кластере может принять IAM-роль узла.
```

| Слой | Механизм | Охват |
|---|---|---|
| L3/L4 внутри кластера | NetworkPolicy (обеспечивается CNI) | IP/порт под-к-поду. См. `kubernetes-networking-cni-kubeproxy.deep-dive.md` |
| L7 внутри кластера | CiliumNetworkPolicy, Istio AuthorizationPolicy | HTTP-метод/путь, gRPC-сервис, топик Kafka |
| mTLS на основе идентичности | Service mesh (`19-service-mesh`), SPIFFE | Криптографическая идентичность нагрузки, не на основе IP |
| Узел/VPC | Группы безопасности, NACL | Узел-узлу, egress в интернет |

**Подводный камень:** NetworkPolicy обеспечивается **CNI-плагином**, и не каждый CNI реализует
это. У Flannel вообще нет поддержки NetworkPolicy — объекты принимаются API server'ом и **молча
ничего не делают**. Проверяйте эмпирически тестом связности, никогда чтением
`kubectl get netpol`. То же применимо к правилам `Egress` на некоторых старых версиях CNI.

---

## 5. Supply Chain

```
   сборка ──► подпись ──► push ──► ПРОВЕРКА ПРИ ADMISSION ──► запуск
                                      ▲
                     единственная точка обеспечения, которую нельзя обойти
```

| Контроль | Механизм | Точка обеспечения |
|---|---|---|
| **Без изменяемых тегов** | Ссылка по digest `@sha256:…` | Политика admission (правило CEL выше) |
| **Allowlist реестра** | Только `registry.corp/*` | Политика admission |
| **Проверка подписи** | Cosign / Sigstore keyless с Fulcio + Rekor | Admission (Kyverno `ImageValidatingPolicy`, Connaisseur, Ratify) |
| **Attestation происхождения** | SLSA provenance, in-toto | Admission, проверяющий идентичность сборщика |
| **Шлюз уязвимостей** | Trivy/Grype в CI + admission по attestation скана | В основном CI; admission для дрейфа |
| **SBOM** | Syft/CycloneDX, прикреплённый как attestation | Аудит/реагирование, не предотвращение |

```yaml
# Kyverno: проверить keyless-подпись Cosign И идентичность сборщика
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata: { name: verify-image-signatures }
spec:
  validationActions: [Deny]
  webhookConfiguration: { timeoutSeconds: 15 }
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - { key: kubernetes.io/metadata.name, operator: In, values: [payments, shop, data] }
    resourceRules:
      - { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] }
  matchImageReferences:
    - glob: "registry.corp/*"
  validationConfigurations:
    mutateDigest: true                # закрепить тег на digest при admission
    required: true
  attestors:
    - name: cosign
      cosign:
        keyless:
          identities:
            - subjectRegExp: '^https://gitlab\.corp/.*/\.gitlab-ci\.yml@refs/heads/main$'
              issuer: "https://gitlab.corp"
        ctlog: { url: "https://rekor.sigstore.dev" }
  validations:
    - message: "image must be signed by corp CI from main"
      expression: >-
        (images.containers + images.initContainers).map(image,
          verifyImageSignatures(image, [attestors.cosign])).all(e, e > 0)
```

> **Ключевая мысль:** Сканирование в CI — это шлюз *качества*, не контроль *безопасности* — его
> может обойти любой, кто может запушить образ или отредактировать pipeline. **Проверка во время
> admission — единственная точка, которую атакующий не может обойти**, потому что она обеспечивается
> API server'ом на каждом создании пода, независимо от того, как под туда попал. См.
> `11-security/deep-dives/supply-chain-security-sbom-signing.deep-dive.md` и
> `11-security/deep-dives/container-image-scanning-internals.deep-dive.md`.

**Подводный камень:** `mutateDigest: true` резолвит теги в digest при admission — что означает,
что под, рестартующий через шесть месяцев, запускает **тот же** образ, не то, на что указывает
`:latest` сейчас. Это желаемое свойство безопасности и частый операционный сюрприз, когда кто-то
ожидает, что рестарт подхватит новую сборку.

---

## 6. Детекция в рантайме

Предотвращение проваливается. Детекция — это то, как вы об этом узнаёте.

### Политика audit — что реально логировать

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
rules:
  # 1. НИКОГДА не логировать это — чистый шум, который похоронит всё остальное
  - level: None
    users: ["system:kube-proxy", "system:apiserver"]
    verbs: ["watch","list","get"]
    resources: [{group: "", resources: ["endpoints","services","configmaps","events"]}]
  - level: None
    userGroups: ["system:nodes"]
    verbs: ["get"]

  # 2. Секреты: ТОЛЬКО метаданные — RequestResponse записал бы значения секретов в audit-лог
  - level: Metadata
    resources:
      - { group: "",            resources: ["secrets"] }
      - { group: "",            resources: ["configmaps"] }
      - { group: "authentication.k8s.io", resources: ["tokenreviews"] }

  # 3. Полное тело для всего, связанного с привилегиями
  - level: RequestResponse
    resources:
      - { group: "rbac.authorization.k8s.io", resources: ["*"] }
      - { group: "admissionregistration.k8s.io", resources: ["*"] }
      - { group: "certificates.k8s.io", resources: ["certificatesigningrequests"] }
      - { group: "policy", resources: ["*"] }

  # 4. Exec/attach/portforward — ВСЕГДА, это человеческие руки на production
  - level: RequestResponse
    resources:
      - { group: "", resources: ["pods/exec","pods/attach","pods/portforward","pods/proxy"] }
      - { group: "", resources: ["nodes/proxy"] }

  # 5. Всё остальное, что мутирует
  - level: Request
    verbs: ["create","update","patch","delete","deletecollection"]

  - level: Metadata
```

### На что алертить

| Сигнал | Вид запроса | Почему |
|---|---|---|
| `pods/exec` в production | `objectRef.subresource=="exec"` и namespace в наборе prod | Человеческий (или атакующий) шелл в production |
| Под создан с `privileged: true` | тело audit или отказ admission | Классический примитив побега |
| Под с `hostPath: /` или `/var/run/docker.sock` | тело audit | Захват файловой системы узла / рантайма |
| Любая запись RBAC | `objectRef.apiGroup=="rbac.authorization.k8s.io"` и глагол != get/list/watch | Персистентность и эскалация |
| Аутентифицирован `system:anonymous` | `user.username=="system:anonymous"` с не-403 | Анонимный доступ что-то достигает |
| Всплеск 403 от одного SA | `annotations["authorization.k8s.io/decision"]=="forbid"`, сгруппировано по пользователю | Перечисление разрешений |
| Новый ClusterRoleBinding к `cluster-admin` | — | Почти никогда не легитимно вне bootstrap'а |
| Создание `serviceaccounts/token` | — | Выпуск токена |
| CSR одобрен с `system:masters` в subject | — | Бэкдор на основе сертификата |

```bash
# Кто exec'ал в production за последний день?
jq -r 'select(.objectRef.subresource=="exec" and (.objectRef.namespace|IN("payments","shop")))
       | [.requestReceivedTimestamp, .user.username, .objectRef.namespace, .objectRef.name,
          (.requestURI|split("?")[1])] | @tsv' \
  /var/log/kubernetes/audit.log | tail -20
```

### Детекция в рантайме в стиле Falco

Audit-логи охватывают **control plane**. Они ничего не говорят о том, что делает процесс
*внутри* контейнера. eBPF-based сенсоры рантайма (Falco, Tetragon, Tracee) закрывают этот пробел.

```yaml
# Правило Falco: шелл, запущенный внутри контейнера, у которого его никогда не должно быть
- rule: Terminal shell in container
  desc: A shell was spawned by a non-shell parent inside a container
  condition: >
    spawned_process and container
    and shell_procs
    and proc.tty != 0
    and container_entrypoint
    and not user_expected_terminal_shell_in_container_conditions
  output: >
    Shell spawned in container (user=%user.name container=%container.name
    image=%container.image.repository proc=%proc.cmdline parent=%proc.pname
    ns=%k8s.ns.name pod=%k8s.pod.name)
  priority: NOTICE
  tags: [container, shell, mitre_execution]

- rule: Read sensitive file untrusted
  desc: An attempt to read /etc/shadow, SSH keys, or SA tokens by an unexpected process
  condition: >
    open_read and sensitive_files and not proc.name in (known_readers)
  priority: WARNING

- rule: Contact K8s API Server From Container
  desc: Unexpected in-container process talking to the apiserver
  condition: >
    evt.type=connect and evt.dir=< and (fd.typechar=4 or fd.typechar=6)
    and container and k8s_api_server and not k8s_containers
  priority: NOTICE
```

| Инструмент | Механизм | Сильная сторона |
|---|---|---|
| **Falco** | eBPF или модуль ядра, правила syscall | Зрелый набор правил, graduated в CNCF, хорошее обогащение метаданными K8s |
| **Tetragon** (Cilium) | eBPF, с **обеспечением в ядре** | Может **убить** процесс, не только алертить; меньше накладных расходов |
| **Tracee** (Aqua) | eBPF | Сильная сигнатурная детекция, поведенческий анализ |
| **Облачно-нативные** (GuardDuty EKS Runtime Monitoring, GKE Threat Detection) | Управляемый агент | Ноль обслуживания правил; непрозрачные детекции; стоимость на узел |

**Самый ценный небольшой набор правил** (сопротивляйтесь желанию включить 400 правил в первый
день):

1. Шелл, запущенный в контейнере (исключая известные debug-namespace).
2. Запись в директорию под `/etc`, `/bin`, `/usr/bin` в работающем контейнере.
3. Чтение `/var/run/secrets/kubernetes.io/serviceaccount/token` процессом, не являющимся
   приложением.
4. Исходящее соединение к IMDS (`169.254.169.254`).
5. Syscall `nsenter`, `unshare`, `setns` или `mount` внутри контейнера.
6. Новый процесс, чей бинарник был создан после старта контейнера.

**Подводный камень:** Детекция в рантайме без runbook'а реагирования — центр затрат. Falco в
кластере с 60 микросервисами производит тысячи событий NOTICE в день; без настройки и владения
сигнал теряется за неделю, и команда перестаёт смотреть. Начните с шести правил выше, направляйте
их в канал с именованным владельцем, и добавляйте правила только после того, как каждое
существующее либо настроено до нуля ложных срабатываний, либо удалено. См.
`10-incident-management`.

---

## Бенчмарки и инструментарий

### kube-bench

```bash
# Выберите ПРАВИЛЬНЫЙ профиль — общие профили производят мусор на управляемых кластерах
kubectl run kube-bench --rm -it --restart=Never \
  --image=docker.io/aquasec/kube-bench:latest \
  --overrides='{"spec":{"hostPID":true,"nodeName":"ip-10-20-33-7"}}' \
  -- --benchmark eks-1.5.0 --targets node,policies
```

```
[INFO] 3 Worker Node Security Configuration
[INFO] 3.1 Worker Node Configuration Files
[PASS] 3.1.1 Ensure that the kubeconfig file permissions are set to 644 or more restrictive
[FAIL] 3.1.4 Ensure that the kubelet configuration file ownership is set to root:root

[INFO] 3.2 Kubelet
[PASS] 3.2.1 Ensure that the --anonymous-auth argument is set to false
[FAIL] 3.2.4 Ensure that the --read-only-port argument is set to 0
[WARN] 3.2.9 Ensure that the --event-qps argument is set to 0 or a level which ensures
             appropriate event capture (Manual)

[INFO] 4 Policies
[WARN] 4.2.1 Minimize the admission of privileged containers (Manual)
[WARN] 4.3.2 Ensure that all Namespaces have Network Policies defined (Manual)

== Summary ==
42 checks PASS
7  checks FAIL
23 checks WARN
0  checks INFO
```

| Инструмент | Проверки | Лучше всего для |
|---|---|---|
| **kube-bench** | CIS Benchmark, конфигурация узла/control plane | Соответствие конфигурации инфраструктуры |
| **kubescape** | Рекомендации NSA/CISA по hardening, маппинг MITRE ATT&CK, CIS | Оценка позиции **плюс** фрейминг путей атаки |
| **Polaris** | Лучшие практики нагрузок (пробы, лимиты, securityContext) | Гигиена нагрузок, шлюз CI, режим admission |
| **kubeaudit** | Аудит securityContext нагрузок | Быстро, скриптуемо, на каждый манифест |
| **Trivy k8s** | Неправильная конфигурация + уязвимости + секреты за один проход | Единый инструмент для образа и кластера |
| **rbac-tool / kubectl-who-can** | Граф RBAC и обратный поиск | Ответ на «кто может делать X» |
| **kubectl-np-viewer / netassert** | Визуализация/проверка NetworkPolicy | **Доказательство**, что политики реально блокируют трафик |

### Бенчмарк vs реальная безопасность — честная заметка

> **Ключевая мысль:** Кластер может набрать 100% по CIS и быть тривиально скомпрометирован.
> Бенчмарк проверяет **права файлов и флаги процессов**. Он не проверяет, кто держит
> `cluster-admin`, существуют ли NetworkPolicy и обеспечиваются ли вашим CNI, подписаны ли образы,
> или привязан ли `default` ServiceAccount к чему-то опасному. Именно это взламывает кластеры.

| CIS хорошо охватывает | CIS плохо охватывает или вообще не охватывает |
|---|---|
| Флаги API server / kubelet / etcd | **Кто какими разрешениями RBAC обладает** |
| Владение и права файлов на control plane | **Обеспечиваются ли NetworkPolicy реально** (проверяет существование, вручную) |
| TLS-конфигурация компонентов | **Происхождение образа и проверка admission** |
| Audit-логирование *включено* | **Читает ли кто-нибудь audit-лог** |
| Провайдер шифрования *настроен* | **Адекватно ли защищён ключ** |
| — | **Секреты в ConfigMap, переменных окружения или Git** |
| — | **Чрезмерно привилегированные service account CI/CD** — статистически самая частая реальная точка входа |

Это отражает более широкое различие compliance-vs-security в `11-security`: бенчмарк
доказывает, что вы правильно настроили известные параметры; он ничего не доказывает о том, может
ли атакующий достичь своей цели. **Запускайте kube-bench ежеквартально как регрессионную
проверку, и проводите RBAC-аудит плюс обзор путей атаки как реальную работу по безопасности.**

**Подводный камень:** У CIS есть проверки `Manual` / `WARN` именно для контролей наивысшей
ценности — «Minimize the admission of privileged containers», «Ensure all Namespaces have
Network Policies» — потому что их нельзя механически проверить. Команды рапортуют «остались
только WARN» как успех. WARN *и есть* программа безопасности; PASS были лёгкой частью.

---

## Разобранный пример: `create pods` в одном namespace → Cluster Admin

**Постановка.** CI service account, `ci:deployer`, нужно разворачивать в namespace `shop`.
Платформенная команда предоставляет то, что выглядит как плотно ограниченная, разумная Role.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: deployer, namespace: shop }
rules:
  - apiGroups: ["apps", ""]
    resources: ["deployments","replicasets","pods","services","configmaps"]
    verbs: ["get","list","watch","create","update","patch","delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: deployer, namespace: shop }
subjects:
  - { kind: ServiceAccount, name: deployer, namespace: ci }
roleRef: { kind: Role, name: deployer, apiGroup: rbac.authorization.k8s.io }
```

**Рассуждение ревьюера:** «Ограничено namespace. Нет секретов. Нет глаголов RBAC. Нет
ресурсов на уровне кластера. Одобрено».

**Угроза:** токен CI утекает — публичный лог pipeline, скомпрометированный раннер, вредоносный MR
в `.gitlab-ci
