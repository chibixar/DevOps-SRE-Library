# Deep Dive: Pod Security Standards

> **Область охвата:** почему PodSecurityPolicy был удалён, три профиля Pod Security Standards и
> их точные контроли, как встроенный контроллер Pod Security Admission (PSA) оценивает
> запросы, режимы, закрепление версии, исключения, раскатку и миграцию, проверки на уровне рантайма,
> которые PSA *не* выполняет, и когда добавлять ValidatingAdmissionPolicy или движок политик. Обзор уровня 1:
> `../kubernetes.md`. См. также: `admission-control-webhooks.deep-dive.md` (цепочка admission),
> `kubernetes-security-hardening-cis.deep-dive.md` (securityContext, user namespaces),
> `multi-tenancy-isolation-models.deep-dive.md` (границы тенантов),
> `../../01-linux-systems/deep-dives/linux-security-modules-selinux-apparmor.deep-dive.md` (LSM),
> `../../05-containers-docker/deep-dives/container-escape-vulnerabilities.deep-dive.md`.

## Оглавление

- [Почему PSP был удалён и его заменил PSS](#почему-psp-был-удалён-и-его-заменил-pss)
- [Как работает Pod Security Admission](#как-работает-pod-security-admission)
- [Три профиля](#три-профиля)
- [Справочник контролей по пунктам](#справочник-контролей-по-пунктам)
- [Режимы Enforce Warn Audit](#режимы-enforce-warn-audit)
- [Закрепление версии](#закрепление-версии)
- [Дефолты кластера и исключения](#дефолты-кластера-и-исключения)
- [Под-спецификация, соответствующая Restricted](#под-спецификация-соответствующая-restricted)
- [Проверки на уровне рантайма, которые PSA не делает](#проверки-на-уровне-рантайма-которые-psa-не-делает)
- [Разобранный пример отклонение нагрузки в Restricted-namespace](#разобранный-пример-отклонение-нагрузки-в-restricted-namespace)
- [Раскатка PSA по всему кластеру](#раскатка-psa-по-всему-кластеру)
- [Разобранный пример цифры раскатки на весь парк](#разобранный-пример-цифры-раскатки-на-весь-парк)
- [Миграция с PodSecurityPolicy](#миграция-с-podsecuritypolicy)
- [За пределами PSA ValidatingAdmissionPolicy и движки политик](#за-пределами-psa-validatingadmissionpolicy-и-движки-политик)
- [Заметки по управляемым платформам](#заметки-по-управляемым-платформам)
- [Режимы сбоя и как их отлаживать](#режимы-сбоя-и-как-их-отлаживать)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Почему PSP был удалён и его заменил PSS

| | PodSecurityPolicy (PSP) | Pod Security Admission (PSA) |
|---|---|---|
| Статус | Устарел в 1.21, **удалён в 1.25** | Beta в 1.23 (включён по умолчанию), **GA в 1.25** |
| Объект политики | Объекты `PodSecurityPolicy` уровня кластера, любое число | Нет — три фиксированных профиля, определённых в коде |
| Выбор | Глагол RBAC `use` на PSP для SA пода **или** запрашивающего пользователя | Метки на **namespace** |
| Какая политика применяется | Первая PSP (по алфавиту, предпочтение не-mutating), допустившая под — трудно предсказать | Ровно профиль из метки namespace |
| Мутация | Да — мог задавать по умолчанию `runAsUser`, capabilities, seccomp | **Нет** — только валидация |
| Гранулярность | Произвольная по полям | Три профиля; кастомные правила нужны в другом инструменте |
| Dry-run / staging | Не встроено | Режимы `warn` и `audit`, `--dry-run=server` на метках |

- **Изъян дизайна** — «какая политика применяется к этому поду» требовало трассировки привязок RBAC
  к множеству объектов PSP как для ServiceAccount пода, так и для *пользователя, создавшего Deployment*
  (который не тот, кто создаёт под) — частый источник случайной привилегии.
- **Замена** — метка namespace выбирает один из трёх профилей; больше ничего привязывать не нужно.

```bash
kubectl label namespace team-a \
  pod-security.kubernetes.io/enforce=restricted \
  pod-security.kubernetes.io/enforce-version=v1.31 \
  pod-security.kubernetes.io/warn=restricted \
  pod-security.kubernetes.io/audit=restricted
```

> **Ключевая мысль:** PSA меняет гибкость на предсказуемость. Политика для пода читается из
> одной метки namespace; всё более гранулярное сознательно выносится в отдельный слой политик.

**Подводный камень:** удаление PSP также убрало его *мутацию*. Поды, проходившие под PSP,
потому что PSP молча внедрял `runAsUser` или сбрасывал capabilities, проваливают PSA, пока эти
поля не будут явно записаны в манифесты.

---

## Как работает Pod Security Admission

```
 API-запрос (CREATE/UPDATE пода, или нагрузка с шаблоном пода)
   -> authn/authz
   -> mutating admission (webhooks, дефолты)      <- PSA видит ФИНАЛЬНУЮ мутированную спецификацию
   -> валидация схемы
   -> validating admission: плагин PodSecurity (встроен в kube-apiserver)
        читает метки namespace (enforce/audit/warn + версии), дефолты кластера, исключения
        оценивает поля спецификации пода относительно profile@version
        нарушение enforce -> 403 Forbidden            (только поды)
        нарушение warn    -> HTTP-заголовок Warning    (поды и шаблоны нагрузок)
        нарушение audit   -> аннотация audit-события   (поды и шаблоны нагрузок)
   -> другие validating webhook'и -> etcd
```

| Запрос | Enforce | Warn | Audit |
|---|---|---|---|
| Pod CREATE | ✓ | ✓ | ✓ |
| Pod UPDATE (изменение spec) | ✓ | ✓ | ✓ |
| Pod UPDATE, трогающий только метаданные, tolerations, `activeDeadlineSeconds` | игнорируется | игнорируется | игнорируется |
| `pods/ephemeralcontainers` (kubectl debug) | ✓ | ✓ | ✓ |
| Deployment / StatefulSet / DaemonSet / Job / CronJob / ReplicaSet / RC / PodTemplate | **✗ — не применяется** | ✓ | ✓ |
| Изменение метки namespace | Оценивает **существующие** поды, возвращает только предупреждения | — | — |

- **Только статическая проверка** — PSA сравнивает декларированные поля; он никогда не проверяет
  образы, процессы или поведение во время выполнения.
- **После мутации** — mutating webhook, добавляющий привилегированный sidecar (некоторым init-контейнерам
  service mesh нужен `NET_ADMIN`), тоже оценивается; профиль namespace должен это допускать.

> **Ключевая мысль:** enforce применяется к **Pod'ам**, не к Deployment'ам. Нарушающий Deployment
> принимается; его ReplicaSet затем не может создать поды. Разработчик видит успех в `kubectl
> apply` и пустой ReplicaSet.

**Подводный камень:** PSA полностью пропускается для исключённых namespace'ов/пользователей/RuntimeClass'ов —
а проверка исключения использует **запрашивающего пользователя пода**, которым для подов, созданных
контроллером, является контроллер ReplicaSet/Job, а не человек, применивший Deployment.

---

## Три профиля

| Профиль | Намерение | Типичные namespace'ы |
|---|---|---|
| **Privileged** | Без ограничений | CNI, node-плагины CSI, агенты мониторинга, нуждающиеся в доступе к хосту, `kube-system` |
| **Baseline** | Блокирует известные эскалации привилегий, принимая большинство немодифицированных образов | Дефолт для обычных нагрузок во время миграции; legacy-приложения |
| **Restricted** | Текущая лучшая практика hardening'а ценой совместимости | Прикладные namespace'ы, мультитенантные кластеры |

```
 Privileged  ⊃  Baseline  ⊃  Restricted     (каждый допускает подмножество предыдущего)
   что угодно    нет host ns,     + non-root, drop ALL,
                 нет privileged,  обязателен seccomp,
                 нет hostPath,    нет эскалации привилегий,
                 дефолтные caps   ограниченные типы томов
```

**Подводный камень:** `Restricted` — не drop-in дефолт для существующих нагрузок — любой образ,
работающий от root, нуждающийся в записываемом `/`, принадлежащем root, или не задающий
`securityContext`, проваливает его. Для этого и существуют `warn` и `audit`.

---

## Справочник контролей по пунктам

### Baseline (а значит, и Restricted)

| Контроль | Поле(я) | Разрешено |
|---|---|---|
| Host-неймспейсы | `spec.hostNetwork`, `hostPID`, `hostIPC` | не задано / `false` |
| Privileged | `securityContext.privileged` (все типы контейнеров) | не задано / `false` |
| Windows HostProcess | `securityContext.windowsOptions.hostProcess` | не задано / `false` |
| Capabilities | `capabilities.add` | Только дефолтный набор: `AUDIT_WRITE`, `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `MKNOD`, `NET_BIND_SERVICE`, `SETFCAP`, `SETGID`, `SETPCAP`, `SETUID`, `SYS_CHROOT` |
| Тома HostPath | `spec.volumes[*].hostPath` | **Запрещено** (любой путь) |
| Host-порты | `ports[*].hostPort` | не задано / `0` |
| AppArmor | `appArmorProfile.type` (поле GA 1.31) или устаревшая аннотация | не задано, `RuntimeDefault`, `Localhost` — не `Unconfined` |
| SELinux | `seLinuxOptions.type` | не задано, `container_t`, `container_init_t`, `container_kvm_t` (более новые версии добавляют `container_engine_t`); `user`/`role` должны быть не заданы |
| Mount `/proc` | `securityContext.procMount` | `Default` |
| Seccomp | `seccompProfile.type` | не задано, `RuntimeDefault`, `Localhost` — **не `Unconfined`** |
| Sysctls | `spec.securityContext.sysctls` | Только безопасный набор (например, `kernel.shm_rmid_forced`, `net.ipv4.ip_local_port_range`, `net.ipv4.tcp_syncookies`, `net.ipv4.ping_group_range`, `net.ipv4.ip_unprivileged_port_start`; набор расширен в более поздних версиях) |

### Restricted (добавляет к Baseline)

| Контроль | Поле(я) | Требуется |
|---|---|---|
| Типы томов | `spec.volumes[*]` | Только `configMap`, `csi`, `downwardAPI`, `emptyDir`, `ephemeral`, `persistentVolumeClaim`, `projected`, `secret` |
| Эскалация привилегий | `allowPrivilegeEscalation` | **явно `false`** на каждом контейнере |
| Запуск не от root | `runAsNonRoot` | **`true`** на уровне пода или на каждом контейнере |
| Non-root UID | `runAsUser` | не `0` (если задано) |
| Seccomp | `seccompProfile.type` | **явно** `RuntimeDefault` или `Localhost` (под или каждый контейнер) |
| Capabilities | `capabilities.drop` / `add` | drop должен включать `ALL`; add только `NET_BIND_SERVICE` |

- **Init- и эфемерные контейнеры** — каждая проверка применяется к `initContainers` и
  `ephemeralContainers`, не только к `containers`.
- **Уровень пода vs контейнера** — `runAsNonRoot` и `seccompProfile` можно задать один раз на
  `spec.securityContext`; `allowPrivilegeEscalation` и `capabilities` существуют только на уровне контейнера.
- **User namespaces** — поды с `hostUsers: false` освобождаются от проверок `runAsNonRoot`/
  `runAsUser` (Baseline также ослабляет `procMount`), поскольку root внутри пода непривилегирован
  на хосте. Прежнего alpha-гейта `UserNamespacesPodSecurityStandards` больше нет (удалён в 1.35).

**Подводный камень:** Baseline запрещает **все** тома `hostPath`, включая read-only mount'ы `/var/log`,
используемые пересыльщиками логов — агенты логов должны жить в `privileged` (или исключённом) namespace,
а не в прикладном namespace с пониженным профилем.

---

## Режимы Enforce Warn Audit

| Режим | Метка | Эффект при нарушении | Видно кому |
|---|---|---|---|
| `enforce` | `pod-security.kubernetes.io/enforce` | Под отклоняется (403) | Вызывающему (для прямых подов), событиям контроллера (для шаблонов) |
| `warn` | `pod-security.kubernetes.io/warn` | Запрос разрешён, возвращается `Warning:` | Тому, кто запускает kubectl/Helm/Argo (если он показывает предупреждения) |
| `audit` | `pod-security.kubernetes.io/audit` | Запрос разрешён, аннотация в audit | Читателям audit-лога |

```text
# warn на Deployment (принят)
Warning: would violate PodSecurity "restricted:latest": allowPrivilegeEscalation != false
(container "app" must set securityContext.allowPrivilegeEscalation=false), ...
deployment.apps/legacy-app created

# аннотации audit в audit-событии
"pod-security.kubernetes.io/audit-violations": "would violate PodSecurity \"restricted:latest\": ..."
"pod-security.kubernetes.io/enforce-policy": "baseline:v1.31"
```

- **Независимость** — три режима могут одновременно нести разные профили и версии,
  например `enforce=baseline`, `warn=restricted`, `audit=restricted`: блокировать опасное, показывать
  разрыв, записывать его централизованно.
- **Отсутствие метки** — откат к дефолтам кластера (дефолт upstream: `privileged` для всех режимов).

**Подводный камень:** режиму `audit` нужна политика аудита, записывающая соответствующие запросы на
уровне `Metadata` или выше — на кластере без логирования аудита (тип audit-лога EKS control plane выключен),
нарушения в режиме audit уходят в никуда.

---

## Закрепление версии

```bash
kubectl label ns team-a pod-security.kubernetes.io/enforce-version=v1.31 --overwrite
```

- **Значение** — оценивать по определению профиля *таким, каким оно было* в этой версии Kubernetes.
- **`latest`** (дефолт) — определение версии работающего API server'а; профили могут
  ужесточаться между релизами (например, `runAsUser != 0` был добавлен в Restricted в 1.23).
- **Закрепление на более новую** — версия новее сервера трактуется как `latest`.

| Закрепление | Плюсы | Минусы |
|---|---|---|
| `latest` для `enforce` | Всегда актуальный hardening | Обновление может начать отклонять ранее валидные поды |
| Закреплено для `enforce`, `latest` для `warn`/`audit` | Стабильное применение; изменения при обновлении видны сначала как предупреждения | Закрепление нужно намеренно поднимать |

**Подводный камень:** обновление, ужесточающее профиль, не влияет на работающие поды — следующий
reschedule (дренаж узла, rollout) — вот когда поды начинают отклоняться. Закрепите `enforce-version`
и позвольте `warn` на `latest` показать разрыв до поднятия версии.

---

## Дефолты кластера и исключения

Настраивается на API server через `--admission-control-config-file` (только самоуправляемые кластеры):

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: PodSecurity
    configuration:
      apiVersion: pod-security.admission.config.k8s.io/v1      # v1 с 1.25
      kind: PodSecurityConfiguration
      defaults:                         # для namespace'ов БЕЗ меток
        enforce: "baseline"
        enforce-version: "latest"
        audit: "restricted"
        audit-version: "latest"
        warn: "restricted"
        warn-version: "latest"
      exemptions:
        usernames: []                   # запрашивающие пользователи полностью исключены
        runtimeClasses: []              # например ["kata"] — песочные поды исключены
        namespaces: ["kube-system"]
```

| Исключение | Совпадает с | Риск |
|---|---|---|
| `namespaces` | Любым подом в namespace | Любой, кто может создавать поды там, получает привилегированность |
| `usernames` | Аутентифицированным запрашивающим | Поды создают контроллеры, так что исключение человека ничего не даёт для Deployment'ов; исключение SA контроллера исключает всё, что он создаёт |
| `runtimeClasses` | `spec.runtimeClassName` | Тенанты могут сами задать RuntimeClass, если это не ограничено политикой |

**Подводный камень:** никогда не исключайте `system:serviceaccount:kube-system:replicaset-controller`
(или похожие идентичности контроллеров), чтобы «починить» одну нагрузку — это исключает каждый под,
созданный из каждого ReplicaSet в кластере.

---

## Под-спецификация, соответствующая Restricted

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, namespace: team-a }
spec:
  replicas: 3
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      automountServiceAccountToken: false
      securityContext:                       # уровень пода: применяется ко всем контейнерам
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: app
          image: registry.example.com/web@sha256:3f1c...        # закреплён по digest
          ports: [{ containerPort: 8080 }]                     # >1024: NET_BIND_SERVICE не нужен
          securityContext:                   # уровень контейнера: только здесь
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true     # не требуется Restricted, рекомендуется
            capabilities: { drop: ["ALL"] }
          volumeMounts: [{ name: tmp, mountPath: /tmp }]
          resources:
            requests: { cpu: 100m, memory: 128Mi }
            limits:   { memory: 256Mi }
      volumes:
        - name: tmp
          emptyDir: { sizeLimit: 64Mi }
```

| Поле | Требуется Restricted | Зачем оно нужно |
|---|---|---|
| `runAsNonRoot: true` | Да | Kubelet отказывается стартовать с UID 0 |
| `runAsUser: 10001` | Нет (но избегает ловушек с image-USER) | Числовой UID делает `runAsNonRoot` проверяемым |
| `seccompProfile: RuntimeDefault` | Да | Блокирует ~40+ опасных системных вызовов (список зависит от рантайма) |
| `allowPrivilegeEscalation: false` | Да | Устанавливает `no_new_privs`; setuid-бинарники не могут получить привилегии |
| `capabilities.drop: [ALL]` | Да | Убирает дефолтный набор capabilities |
| `readOnlyRootFilesystem` | Нет | Останавливает записи в слои образа; нужен записываемый `emptyDir` для `/tmp` |

**Подводный камень:** `readOnlyRootFilesystem: true` ломает приложения, пишущие кеши, PID-файлы или
временные файлы в пути `/` — ошибка выглядит как прикладная `EROFS`/`read-only file system`, часто
только на первом пути кода, который пишет.

---

## Проверки на уровне рантайма, которые PSA не делает

| Проверка | Кто делает | Симптом сбоя |
|---|---|---|
| Образ реально запускается не от root | **Kubelet**, при создании контейнера, когда `runAsNonRoot: true` | `CreateContainerConfigError: container has runAsNonRoot and image will run as root` |
| `USER` образа — имя, а не UID | Kubelet не может разрешить имена | `container has runAsNonRoot and image has non-numeric user (appuser), cannot verify user is non-root` |
| Профиль seccomp Localhost существует на узле | Рантайм | `CreateContainerError` / `failed to load seccomp profile` |
| Профиль AppArmor загружен на узле | Kubelet/рантайм | Под отклонён на admission-уровне kubelet'а (причина `AppArmor`) |
| Поведение системных вызовов, эксплойты | Seccomp/LSM на рантайме, обнаружение рантайма (Falco) | — |
| Происхождение образа | Политика верификации подписи (Kyverno/Connaisseur/Sigstore policy-controller) | — |

```dockerfile
# Исправление для обеих ошибок kubelet: числовой non-root USER в образе
RUN addgroup -g 10001 app && adduser -D -u 10001 -G app app
USER 10001:10001
```

> **Ключевая мысль:** PSA допускает спецификацию; kubelet всё ещё должен сделать её истинной. Под
> может пройти PSA и затем провалиться при создании контейнера, потому что образ противоречит
> заявленному `runAsNonRoot`.

**Подводный камень:** прохождение PSA означает, что *заявленная* конфигурация безопасна — корректно
настроенный под, запускающий уязвимый бинарник, всё равно может быть взломан. PSA — один слой
admission, не рантайм-безопасность.

---

## Разобранный пример отклонение нагрузки в Restricted-namespace

**Сценарий:** `team-a` помечен `enforce=restricted` (без метки `warn`). Разработчик применяет:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: legacy-app, namespace: team-a }
spec:
  replicas: 2
  selector: { matchLabels: { app: legacy-app } }
  template:
    metadata: { labels: { app: legacy-app } }
    spec:
      containers:
        - name: app
          image: legacy-registry/old-app:2.3
          securityContext:
            capabilities:
              add: ["NET_ADMIN"]
```

1. **`kubectl apply` успешен** — `deployment.apps/legacy-app created`. Enforce не оценивает
   шаблоны нагрузок; без метки `warn` ничего не печатается.
2. **Поды не появляются.**
   ```bash
   kubectl get deploy,rs -n team-a -l app=legacy-app
   # deployment.apps/legacy-app   0/2   0   0
   # replicaset.apps/legacy-app-7d9f8c   2   0   0
   kubectl describe rs -n team-a legacy-app-7d9f8c | sed -n '/Events/,$p'
   ```
   ```text
   Warning  FailedCreate  replicaset-controller  Error creating: pods "legacy-app-7d9f8c-x2l4q" is forbidden:
   violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "app" must set
   securityContext.allowPrivilegeEscalation=false), unrestricted capabilities (container "app" must set
   securityContext.capabilities.drop=["ALL"]; container "app" must not include "NET_ADMIN" in
   securityContext.capabilities.add), runAsNonRoot != true (pod or container "app" must set
   securityContext.runAsNonRoot=true), seccompProfile (pod or container "app" must set
   securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
   ```
3. **Через Helm или Argo CD** — релиз/синхронизация показывает *успех* (Deployment был создан);
   сбой проявляется только как статус Progressing/Degraded или таймаут `helm --wait`. Читайте события
   ReplicaSet'а, а не сводку инструмента.
4. **Разбор четырёх нарушений:**

   | Нарушение | Класс | Исправление |
   |---|---|---|
   | `allowPrivilegeEscalation != false` | Отсутствует поле | Добавить `false` |
   | `runAsNonRoot != true` | Отсутствует поле (+ проверка образа) | Добавить `true`; проверить, что USER образа — числовой non-root |
   | `seccompProfile` | Отсутствует поле | `RuntimeDefault` |
   | `NET_ADMIN` в `capabilities.add` | **Функциональная несовместимость** | Не исправляется в YAML |

5. **`NET_ADMIN` не разрешён и Baseline** — он вне дефолтного набора capabilities.
   Перенос этой нагрузки в namespace `baseline` не поможет; допускает только `privileged`.
6. **Реальное решение (архитектурное):**
   - Пересмотреть необходимость — `NET_ADMIN` обычно нужен для iptables/маршрутизации/VPN-инструментов;
     функция CNI, sidecar mesh, внедрённый платформой, или агент уровня узла может убрать необходимость.
   - Если он реально требуется, запустить в выделенном, проверенном `privileged` namespace со
     своим RBAC — никогда не понижать профиль общего прикладного namespace.
7. **Предотвращение** — добавить `warn=restricted` на каждый namespace, чтобы apply печатал
   нарушение, и шаг CI: `kubectl apply --dry-run=server` против кластера с целевыми метками.

**Подводный камень:** сообщение PSA перечисляет каждое нарушенное поле — навык — отделять исправления
«добавить поле» от требований capabilities, которые не допускает ни один профиль, кроме `privileged`.

---

## Раскатка PSA по всему кластеру

```bash
# 1. Какие namespace'ы сломаются сегодня для данного профиля? (изменений не вносится)
kubectl label --dry-run=server --overwrite ns --all pod-security.kubernetes.io/enforce=baseline
# Warning: existing pods in namespace "logging" violate the new PodSecurity enforce level "baseline:latest"
# Warning: fluent-bit-8xk2p: hostPath volumes
# namespace/logging labeled (server dry run)

# 2. Инвентаризация текущих меток
kubectl get ns -L pod-security.kubernetes.io/enforce,pod-security.kubernetes.io/warn,pod-security.kubernetes.io/audit
```

| Фаза | Метки | Критерий выхода |
|---|---|---|
| 0. Инвентаризация | нет | Перечислены предупреждения dry-run по namespace |
| 1. Наблюдение | `warn=restricted`, `audit=restricted` | Один полный цикл деплоя для каждой нагрузки |
| 2. Enforce baseline | `enforce=baseline` + warn/audit restricted | Ноль нарушений baseline в audit |
| 3. Enforce restricted | `enforce=restricted`, закреплённая версия | Ноль нарушений restricted за 2 недели |
| 4. Дефолт для новых namespace'ов | Дефолт кластера или шаблон namespace | Каждый новый namespace помечен при создании |

```promql
# Нарушения по профилю namespace и режиму (метрики API server)
sum by (policy_level, mode, decision) (rate(pod_security_evaluations_total[1h]))
sum(rate(pod_security_exemptions_total[1h]))
```

**Подводный камень:** `warn` хорош ровно настолько, насколько хорош инструмент, показывающий его —
Argo CD и некоторые обёртки CI отбрасывают предупреждения API. Используйте `audit` плюс запрос к
логу как источник истины на этапе наблюдения.

---

## Разобранный пример цифры раскатки на весь парк

**Кластер:** 42 namespace, 310 нагрузок. Цель: `enforce=restricted` для прикладных namespace'ов.

| Шаг | Результат |
|---|---|
| Dry-run `enforce=baseline` на все | 6 namespace'ов с нарушениями: `kube-system`, `logging`, `monitoring`, `istio-system`, `cni`, `team-legacy` |
| Платформенные namespace'ы (5) | Явно помечены `privileged`, RBAC ограничен командой платформы |
| Dry-run `enforce=restricted` на оставшихся 37 | 118 из 284 нагрузок нарушают |
| Разбивка нарушений | 96 — только отсутствует `seccompProfile`/`allowPrivilegeEscalation`/`drop ALL`; 17 — образ работает от root; 3 — `hostPort`; 2 — `NET_ADMIN` |
| Исправления только полей (96) | Дефолтный `securityContext` в библиотечном Helm-чарте → исправлено одним релизом |
| Root-образы (17) | Пересобраны с числовым `USER`; 4 потребовали переноса записываемых путей в `emptyDir` |
| `hostPort` (3) | Заменены на Service/NodePort |
| `NET_ADMIN` (2) | Перенесены в выделенный privileged namespace после пересмотра |

- **Форма усилий** — ~80% нарушений были отсутствующими полями, исправимыми централизованно; длинный хвост
  (root-образы, capabilities) занял большую часть календарного времени.
- **Сроки** — наблюдение 2 недели, enforce baseline неделя 3, enforce restricted неделя 6.

**Подводный камень:** исправление общего библиотечного Helm-чарта исправляет манифесты, не работающие
поды — каждой нагрузке всё ещё нужен редеплой, прежде чем она реально станет соответствующей, а
спящие CronJob'ы доказывают соответствие только при следующем запуске.

---

## Миграция с PodSecurityPolicy

Объекты PSP не имеют эквивалента PSA на уровне схемы; миграция — это концептуальный перевод:

1. **Инвентаризация** PSP и того, кто может `use` каждую (RoleBinding'и/ClusterRoleBinding'и для SA и пользователей).
   ```bash
   kubectl get psp                                  # только на кластерах < 1.25
   kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.annotations.kubernetes\.io/psp}{"\n"}{end}' | sort | uniq -c
   ```
   Аннотация `kubernetes.io/psp` записывает, какая PSP допустила каждый работающий под.
2. **Устранить мутацию** — для каждого поля, которое PSP задавала по умолчанию (`runAsUser`, `fsGroup`,
   дефолтные capabilities, аннотации seccomp), записать его явно в манифесты.
3. **Сопоставить с профилем** на namespace — дефолтные PSP ≈ Baseline; ужесточённые PSP ≈ Restricted.
   Инструменты сообщества (например, `pspmigrator`) могут предложить профиль; проверьте их статус поддержки.
4. **Пометить в `warn` + `audit`**, понаблюдать полный цикл деплоя, затем `enforce`.
5. **Кастомные правила, которые PSA не может выразить** (разрешённые реестры, конкретные allow-листы hostPath,
   диапазоны UID) — перенести в ValidatingAdmissionPolicy, Kyverno или Gatekeeper.
6. **Отключить PSP** (убрать из `--enable-admission-plugins`) перед обновлением до 1.25.

| Поле PSP | Эквивалент PSA |
|---|---|
| `privileged`, `hostNetwork/PID/IPC`, `hostPorts` | Baseline |
| `allowedCapabilities`, `requiredDropCapabilities` | Baseline (дефолтный набор) / Restricted (`drop ALL`) |
| `runAsUser: MustRunAsNonRoot` | Restricted `runAsNonRoot` |
| `runAsUser: MustRunAs` диапазоны | **Нет** — движок политик |
| `allowedHostPaths` (allow-лист путей) | **Нет** — Baseline запрещает весь hostPath |
| allow-лист `volumes` | Фиксированный список Restricted |
| диапазоны `fsGroup`, `supplementalGroups` | **Нет** — движок политик |
| `readOnlyRootFilesystem: true` | **Нет** — движок политик |
| `allowedProfileNames` (аннотации seccomp/AppArmor) | Правила seccomp Baseline/Restricted |
| Задание дефолтов (`defaultAddCapabilities`, дефолты для user) | **Нет** — PSA никогда не мутирует |

**Подводный камень:** кластеры, обновлённые до 1.25 со всё ещё настроенным PSP, не запускают API server
с ошибкой неизвестного admission-плагина — PSP нужно убрать из списка плагинов сначала.

---

## За пределами PSA ValidatingAdmissionPolicy и движки политик

| | PSA | ValidatingAdmissionPolicy (VAP) | Kyverno | OPA Gatekeeper |
|---|---|---|---|---|
| Поставка | Встроено | Встроено (GA 1.30) | Webhook + контроллеры | Webhook + контроллеры |
| Язык | Фиксированные профили | CEL | CEL в YAML | Rego |
| Мутация | Нет | Нет (это делает MutatingAdmissionPolicy, GA 1.36) | Да | Да (Assign/AssignMetadata) |
| Генерация ресурсов | Нет | Нет | Да | Нет |
| Аудит существующих объектов | Через dry-run namespace | Нет (только admission) | Да (фоновые сканы) | Да (audit-контроллер) |
| Риск доступности | Нет | Нет | Webhook на критическом пути | Webhook на критическом пути |
| Лучше всего для | Базовая безопасность подов | Простая кастомная валидация без webhook'ов | Платформенные guardrails + дефолты | Сложная межобъектная политика |

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: no-latest-tag }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  validations:
    - expression: "object.spec.containers.all(c, !c.image.endsWith(':latest') && c.image.contains(':'))"
      message: "containers must use an explicit, non-latest tag or digest"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: no-latest-tag }
spec:
  policyName: no-latest-tag
  validationActions: ["Deny"]           # или ["Warn", "Audit"] для поэтапной раскатки
  matchResources:
    namespaceSelector:
      matchLabels: { pod-security.kubernetes.io/enforce: restricted }
```

- **Слоистость** — PSA для стандартного профиля, VAP для дешёвых кастомных проверок, движок политик
  только там, где нужна мутация, генерация или межобъектная логика.

**Подводный камень:** строковые проверки ссылок на образы легко сделать неправильно — приведённое выше
выражение пропускает `registry:5000/app` (порт даёт `:`), хотя у него нет тега. Тестируйте CEL на
реальных строках образов с `validationActions: ["Warn", "Audit"]` до переключения на `Deny`.

---

## Заметки по управляемым платформам

| Платформа | Поведение PSA |
|---|---|
| Upstream / kubeadm | PSA включён; дефолт `privileged` для немаркированных namespace'ов, если `AdmissionConfiguration` не задаёт дефолты |
| Amazon EKS | PSA включён (1.23+); нет способа передать `AdmissionConfiguration`, поэтому немаркированные namespace'ы фактически `privileged` — маркируйте каждый namespace |
| GKE Standard | PSA включён; маркируйте namespace'ы |
| GKE Autopilot | Дополнительные встроенные ограничения сверх PSA (привилегированные поды и многие host-функции заблокированы) |
| OpenShift | Security Context Constraints (SCC) плюс синхронизация меток PSA |

**Подводный камень:** на управляемых control plane «безопасный дефолт» должен жить в провижининге
namespace (GitOps-модуль namespace, Kyverno generate/mutate на Namespace), потому что дефолт на
уровне кластера изменить нельзя.

---

## Режимы сбоя и как их отлаживать

| Симптом | Причина | Отладка |
|---|---|---|
| Deployment создан, 0 подов | Нарушение enforce при создании пода | `kubectl describe rs` → `FailedCreate` |
| DaemonSet `DESIRED 5 CURRENT 0` | То же, контроллер DaemonSet | события `kubectl describe ds` |
| CronJob ничего не запускает | Контроллер Job не может создать поды | `kubectl describe job` из CronJob |
| `CreateContainerConfigError` после прохождения PSA | Образ работает от root / не-числовой USER | текст события `kubectl describe pod` |
| `kubectl debug` отклонён | Эфемерный контейнер нарушает профиль namespace | `--profile=restricted`, non-root debug-образ |
| Поды, внедрённые mesh, отклонены | Внедрённый init-контейнер нуждается в `NET_ADMIN`/`NET_RAW` | Использовать режим mesh CNI plugin; проверить внедрённую спецификацию |
| Поды отклоняются только после обновления кластера | `enforce-version: latest` подхватил ужесточённый профиль | Сравнить закреплённое и latest через метку warn |
| Предупреждения не показываются в CI | Инструмент отбрасывает заголовки `Warning` | `kubectl apply --dry-run=server` напрямую |
| Нарушения audit отсутствуют | Нет политики аудита / тип лога выключен | Конфигурация audit-логирования провайдера |
| Метка namespace откатилась | GitOps владеет объектом Namespace | Изменить в репозитории namespace |

```bash
# Каждый контроллер, который не смог создать поды, по всему кластеру, с сообщением PSA
kubectl get events -A --field-selector reason=FailedCreate -o custom-columns='NS:.metadata.namespace,OBJ:.involvedObject.name,MSG:.message' | grep -i podsecurity
```

**Подводный камень:** сбои PSA асинхронны для каждой управляемой контроллером нагрузки — настройте
алерты на события `FailedCreate` или на `kube_deployment_status_replicas_unavailable`, иначе отклонённый
rollout выглядит как медленный rollout.

---

## Вопросы для собеседования и повторения

1. Почему PSP был удалён? Что делало ответ на вопрос «какая политика применяется к этому поду» трудным?
2. Назовите три профиля и две контроли, отличающие Restricted от Baseline.
3. Deployment в namespace с `enforce=restricted` нарушает профиль. Отклоняется ли Deployment? Где
   появляется ошибка?
4. Что оценивают режимы `warn` и `audit`, чего не делает `enforce`?
5. Почему важно закреплять `enforce-version` во время обновлений кластера?
6. Под проходит PSA, но проваливается с `container has runAsNonRoot and image will run as root`.
   Объясните обе проверки и кто их выполняет.
7. Какие добавления capabilities разрешает Baseline? Пройдёт ли Baseline `NET_ADMIN`?
8. Почему исключение имени пользователя редко является правильным исправлением для Deployment'а?
9. Как узнать, не меняя ничего, какие namespace'ы сломаются под `baseline`?
10. Какие функции PSP не имеют эквивалента PSA, и что их заменяет?
11. PSA не мутирует. Какую миграционную работу это создаёт?
12. Сравните PSA, ValidatingAdmissionPolicy и Kyverno для правила «никаких тегов `:latest`».
13. Как PSA взаимодействует с внедрением sidecar'ов service mesh?
14. На EKS, как сделать новые namespace'ы безопасными по умолчанию, не имея доступа к конфигурации admission?
15. Как user namespaces (`hostUsers: false`) меняют требования профиля Restricted?
