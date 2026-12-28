# Собеседование: Kubernetes

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`kubernetes.md`](../06-kubernetes/kubernetes.md)

---

## Разминка

> [!question]- 1. Из каких компонентов состоит control plane и что делает каждый?
> Control plane хранит желаемое состояние и приводит кластер к нему.
>
> - `kube-apiserver`: входная точка. Аутентифицирует, авторизует, прогоняет admission, валидирует и сохраняет объекты, отдаёт watch. Только он общается с etcd.
> - `etcd`: key-value хранилище с репликацией через Raft, где лежит всё состояние кластера.
> - `kube-scheduler`: выбирает узел каждому pod без `spec.nodeName`.
> - `kube-controller-manager`: основные control loops (Deployment, ReplicaSet, Node, Job, EndpointSlice, garbage collection).
> - `cloud-controller-manager`: облачные циклы — load balancers, маршруты, жизненный цикл узлов.
>
> Apiserver stateless и работает active-active за балансировщиком. Scheduler и controller managers работают active/standby через `Lease`.
>
> Полезно добавить: если apiserver упал, запущенные pod продолжают работать, потому что kubelet держит то, что уже получил, но ничего нельзя изменить, перепланировать или восстановить между узлами.
>
> **Уточняющий вопрос:** *Что работает на worker node?* Kubelet, CRI runtime (containerd или CRI-O), CNI-плагин и kube-proxy либо его eBPF-замена.

> [!question]- 2. Что происходит при `kubectl apply` на Deployment?
> Сначала объект сохраняется, потом на него по цепочке реагируют независимые контроллеры.
>
> 1. Apiserver аутентифицирует, авторизует, выполняет mutating admission, проверяет схему, выполняет validating admission и пишет в etcd.
> 2. Deployment controller видит объект через watch и создаёт ReplicaSet.
> 3. ReplicaSet controller создаёт Pod.
> 4. Scheduler назначает каждому pod узел.
> 5. Kubelet на узле подключает тома, просит runtime создать sandbox (тот вызывает CNI), скачивает образы и запускает контейнеры.
> 6. Когда проходит readiness, EndpointSlice controller добавляет pod в Service.
>
> Успешный `apply` означает только то, что Deployment сохранён. Отказ по quota или Pod Security случается позже, при создании pod, и виден в events у ReplicaSet.
>
> **Уточняющий вопрос:** *Контроллеры вызывают друг друга?* Нет. Они только наблюдают и пишут объекты через apiserver.

> [!question]- 3. Что такое Pod и почему не планируют контейнеры напрямую?
> Pod — минимальная единица деплоя: один или несколько контейнеров, которые всегда размещаются на одном узле и разделяют network namespace и тома.
>
> У них один IP, они видят друг друга через `localhost`, могут разделять IPC и файлы. Так моделируются тесно связанные помощники: log shipper, mesh proxy или шаг инициализации, готовящий данные. При этом у каждого контейнера своя файловая система, образ, probes и лимиты.
>
> Pod одноразовы. Новый pod получает новое имя, UID и обычно новый IP, поэтому управляют ими через контроллер (Deployment, StatefulSet, DaemonSet, Job), а обращаются через Service. «Голый» pod не пересоздаётся при гибели узла.
>
> Правило «один pod или два»: объединяйте контейнеры, только если у них общий жизненный цикл и узел. Веб-приложение и его база — разные pod, потому что масштабируются и падают независимо.
>
> **Уточняющий вопрос:** *Какой контейнер удерживает network namespace?* Sandbox, или «pause», контейнер.

> [!question]- 4. Когда использовать Deployment, StatefulSet, DaemonSet и Job?
> | Контроллер | Для чего | Ключевое поведение |
> |---|---|---|
> | Deployment | Stateless-сервисы | Взаимозаменяемые pod, rolling update, rollback |
> | StatefulSet | Базы, брокеры, кворумные системы | Стабильные порядковые имена, DNS и свой PVC у каждого pod, операции по порядку |
> | DaemonSet | Агенты узла (логи, метрики, CNI, CSI) | По одному pod на подходящий узел |
> | Job / CronJob | Batch, миграции, задачи по расписанию | Выполняется до завершения, с retry и параллелизмом |
>
> StatefulSet не делает приложение безопасным для stateful-режима. Он даёт идентичность и хранилище; репликация, failover и бэкапы остаются задачей приложения или оператора.
>
> Production-ловушка DaemonSet: его requests оплачиваются на каждом узле. 200m CPU на 100 узлах — это 20 ядер ещё до любой нагрузки.
>
> **Уточняющий вопрос:** *Может ли Deployment использовать persistent volume?* Да, но все реплики делят один claim. С `ReadWriteOnce` реплики на других узлах не смогут подключить том.

> [!question]- 5. Какие бывают типы Service?
> Service даёт стабильное имя и виртуальный IP перед меняющимся набором IP pod.
>
> | Тип | Поведение |
> |---|---|
> | `ClusterIP` (по умолчанию) | Внутренний виртуальный IP |
> | `NodePort` | Дополнительно открывает порт (по умолчанию 30000-32767) на каждом узле |
> | `LoadBalancer` | Дополнительно создаёт внешний load balancer |
> | `ExternalName` | DNS CNAME, без проксирования |
> | Headless (`clusterIP: None`) | Без VIP; DNS возвращает IP pod |
>
> Selector выбирает pod по label. EndpointSlice controller отслеживает, какие из них ready, а kube-proxy или eBPF dataplane программирует каждый узел.
>
> Классическая ошибка — опечатка в selector или label: DNS резолвится, но endpoints нет и соединения падают. Проверьте `kubectl get endpointslices -l kubernetes.io/service-name=web`, прежде чем винить сеть.
>
> **Уточняющий вопрос:** *Есть ли где-то реальный интерфейс с ClusterIP?* Обычно нет. Он существует как правила dataplane; в режиме IPVS привязан к dummy-интерфейсу.

> [!question]- 6. Чем отличаются liveness, readiness и startup probes?
> | Probe | Вопрос | При провале |
> |---|---|---|
> | Liveness | Процесс завис? | Контейнер перезапускается |
> | Readiness | Может обслуживать трафик сейчас? | Убирается из endpoints, без рестарта |
> | Startup | Запуск завершён? | Остальные probes ждут; после порога — рестарт |
>
> Значения по умолчанию: `periodSeconds: 10`, `timeoutSeconds: 1`, `failureThreshold: 3`. Бюджет на старт — `failureThreshold × periodSeconds`.
>
> ```yaml
> startupProbe:  { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10, failureThreshold: 30 }
> livenessProbe: { httpGet: { path: /healthz, port: 8080 }, periodSeconds: 10 }
> ```
>
> Production-ловушка — liveness, проверяющий зависимость, например базу. Короткий сбой БД перезапускает весь флот и превращает мелкую проблему в аварию. Держите liveness неглубоким и локальным.
>
> **Уточняющий вопрос:** *Должен ли readiness проверять зависимости?* Осторожно. Если все реплики зависят от одного и того же, они разом станут unready и у Service не останется endpoints.

> [!question]- 7. Чем отличаются resource requests и limits?
> Requests используются при планировании; limits применяются во время работы.
>
> - **Request** — то, что scheduler резервирует на узле. Для CPU он также становится весом cgroup — долей при конкуренции.
> - **Limit** — потолок, который обеспечивает ядро. Сверх CPU limit контейнер throttling-уется. Сверх memory limit его убивает OOM (exit 137).
>
> ```yaml
> resources:
>   requests: { cpu: 250m, memory: 256Mi }
>   limits:   { memory: 512Mi }
> ```
>
> Scheduler никогда не смотрит на фактическое потребление. Узел может быть загружен на 10% и всё равно быть «полным», потому что requests заняли весь allocatable.
>
> Многие команды задают CPU request без CPU limit для чувствительных к latency сервисов, чтобы избежать throttling. В multi-tenant и batch-кластерах limits часто всё же нужны.
>
> **Уточняющий вопрос:** *Что если задать только limit?* Request станет равен limit, и это может незаметно зарезервировать гораздо больше, чем вы хотели.

> [!question]- 8. Чем отличаются ConfigMap и Secret? Безопасны ли Secret?
> Оба хранят key-value данные до 1 MiB и подаются как переменные окружения или файлы. Secret предназначены для чувствительных данных, но по умолчанию они только закодированы в base64, а не зашифрованы.
>
> Как защитить:
> - Включить encryption at rest, желательно с KMS v2.
> - Ограничить `get`, `list` и `watch` на secrets через RBAC.
> - Помнить: кто может создавать pod в namespace, тот может их смонтировать.
> - Рассмотреть внешнее хранилище (External Secrets Operator или Secrets Store CSI Driver).
>
> Поведение при обновлении — частый вопрос. Смонтированный ConfigMap или Secret обновляется после синхронизации kubelet, примерно за минуту, но приложение должно перечитать файл. Переменные окружения и `subPath` не обновляются без рестарта pod.
>
> `immutable: true` защищает от случайных правок и снижает watch-нагрузку на apiserver.
>
> **Уточняющий вопрос:** *Может ли pod использовать Secret из другого namespace?* Нет, включая `imagePullSecrets`.

> [!question]- 9. Что такое reconciliation loop?
> Контроллер постоянно сравнивает желаемое состояние (`spec`) с наблюдаемым, устраняет разницу и записывает результат в `status`.
>
> Он **level-triggered**: событие лишь говорит «с этим объектом что-то изменилось». Контроллер читает текущее состояние и решает, что делать, поэтому пропущенное или склеенное событие безвредно. Отсюда требование идемпотентности reconcile.
>
> Следствия:
> - Self-healing: удалите pod, принадлежащий ReplicaSet, — он будет создан заново.
> - Eventual consistency: `apply` возвращается раньше, чем мир совпадёт со spec.
> - Ручные правки подчинённых объектов (ReplicaSet у Deployment) откатываются.
>
> `metadata.generation` растёт при изменении spec, а `status.observedGeneration` показывает, какую версию контроллер обработал. Если они различаются, статус устарел.
>
> **Уточняющий вопрос:** *Edge-triggered против level-triggered?* Edge-triggered реагирует на само изменение, и потерянное событие — потерянная работа. Level-triggered действует по текущему состоянию.

> [!question]- 10. Что дают namespace, ResourceQuota и LimitRange?
> Namespace задаёт область имён и является единицей, к которой привязываются RBAC, квоты и политики. Сам по себе он ничего не изолирует: pod из разных namespace общаются друг с другом и делят узлы и ядро.
>
> | Объект | Область | Эффект |
> |---|---|---|
> | `ResourceQuota` | Сумма по namespace | Отклоняет создание сверх квоты |
> | `LimitRange` | Каждый контейнер, pod или PVC | Подставляет defaults, проверяет min и max |
>
> Оба работают на admission и не управляют конкуренцией во время выполнения.
>
> Ловушка: если квота покрывает `requests.cpu` или memory, pod без этих полей отклоняются. Выкатывайте LimitRange с default requests тем же изменением.
>
> Отказ по квоте для Deployment асинхронный: Deployment принят, а у ReplicaSet появляется событие `FailedCreate`.
>
> **Уточняющий вопрос:** *Что не входит в namespace?* Nodes, PersistentVolumes, StorageClasses, CRD, ClusterRoles и сами namespace.

> [!question]- 11. Как работает RBAC?
> RBAC выдаёт verbs на resources субъектам: пользователям, группам и ServiceAccount. Только разрешения, deny-правил нет.
>
> | Комбинация | Область действия |
> |---|---|
> | Role + RoleBinding | Один namespace |
> | ClusterRole + ClusterRoleBinding | Весь кластер |
> | ClusterRole + RoleBinding | Правила ClusterRole в пределах namespace этого binding |
>
> Третья строка — обычный способ переиспользовать стандартную роль `view` или `edit`.
>
> ```bash
> kubectl auth can-i --list --as=system:serviceaccount:team-a:ci -n team-a
> ```
>
> Ловушки: `roleRef` неизменяем, поэтому перенаправить binding — значит пересоздать его. А `create pods` гораздо мощнее, чем кажется: новый pod может использовать любой ServiceAccount в namespace и монтировать его секреты.
>
> **Уточняющий вопрос:** *Как pod аутентифицируется в API?* Короткоживущим projected ServiceAccount token с привязкой к audience. Отключайте automount там, где pod не ходит в API.

## Основы

> [!question]- 12. Как работает кворум etcd и почему число участников нечётное?
> Запись фиксируется, когда её сохранило большинство — `floor(n/2)+1`.
>
> | Участники | Кворум | Допустимо отказов |
> |---|---|---|
> | 1 | 1 | 0 |
> | 3 | 2 | 1 |
> | 4 | 3 | 1 |
> | 5 | 3 | 2 |
>
> Четвёртый участник не добавляет отказоустойчивости, только лишнюю репликацию и ещё одну точку отказа. Берите три или пять, если нужно пережить два отказа. Больше участников — записи медленнее, а не быстрее.
>
> Важно размещение: три участника в двух зонах означают, что потеря зоны с двумя участниками лишает кворума. Используйте три зоны.
>
> Без кворума кластер не принимает записи. Запущенные нагрузки продолжают работать, но ничего не перепланируется и не обновляется.
>
> **Уточняющий вопрос:** *Два участника из трёх потеряны навсегда. Что делать?* Взять snapshot или data directory с выжившего, восстановить как новый одноузловой кластер и добавлять участников по одному.

> [!question]- 13. Опишите завершение pod. Почему rolling update может терять запросы?
> 1. Pod получает `deletionTimestamp`.
> 2. **Параллельно** он помечается terminating в EndpointSlices, а kubelet выполняет `preStop` и посылает SIGTERM.
> 3. По истечении `terminationGracePeriodSeconds` (по умолчанию 30, включая `preStop`) посылается SIGKILL.
>
> Из-за параллельности на шаге 2 kube-proxy, ingress controllers и облачные балансировщики узнают об удалении каждый в своём темпе. Приложение, выходящее сразу по SIGTERM, ещё может получать новые соединения и обрывать текущие.
>
> ```yaml
> terminationGracePeriodSeconds: 40
> containers:
>   - lifecycle:
>       preStop: { exec: { command: ["sleep", "10"] } }
> ```
>
> Также правильно обрабатывайте SIGTERM: перестать принимать, дослужить текущие запросы, закрыть keepalive, выйти. Убедитесь, что ваш процесс — PID 1 или wrapper пробрасывает сигналы; shell-обёртка часто этого не делает.
>
> **Уточняющий вопрос:** *Что значат exit code 143 и 137?* 143 — выход по SIGTERM; 137 — SIGKILL от OOM killer или по истечении grace period.

> [!question]- 14. Что такое init containers и native sidecars?
> Init containers выполняются по очереди до конца, прежде чем стартуют основные контейнеры. Они для подготовки: дождаться зависимости, сгенерировать конфиг, поправить права.
>
> Native sidecar — это init container с `restartPolicy: Always`. Стартует в порядке init, продолжает работать и останавливается после основных контейнеров. GA с 1.33.
>
> ```yaml
> initContainers:
>   - name: migrate-check
>     image: busybox:1.36
>   - name: log-shipper
>     image: fluent/fluent-bit:3.0
>     restartPolicy: Always
> ```
>
> Native sidecars решают две старые проблемы: proxy, не готовый к моменту старта приложения, и Job, который не завершался из-за работающего sidecar.
>
> Зависший init container оставляет pod в `Init:0/1`, что часто принимают за проблему приложения. Смотрите `kubectl logs <pod> -c <init-name>`.
>
> Учёт ресурсов: обычные init containers считаются по максимуму, sidecars прибавляются к сумме pod.
>
> **Уточняющий вопрос:** *Что такое ephemeral container?* Отладочный контейнер, добавляемый в работающий pod через `kubectl debug`; без портов и probes, не перезапускается.

> [!question]- 15. Как работает rolling update у Deployment и как им управлять?
> Изменение `.spec.template` создаёт новый ReplicaSet. Контроллер увеличивает новый и уменьшает старый в двух границах.
>
> | Поле | По умолчанию | Смысл |
> |---|---|---|
> | `maxSurge` | 25% | Дополнительные pod сверх desired |
> | `maxUnavailable` | 25% | Сколько pod может быть недоступно |
> | `minReadySeconds` | 0 | Сколько быть Ready, чтобы считаться available |
> | `progressDeadlineSeconds` | 600 | Когда объявить rollout неудачным |
> | `revisionHistoryLimit` | 10 | Сколько старых ReplicaSet хранить |
>
> Превышение progress deadline только выставляет condition. Rollback **не происходит**; это задача pipeline или инструмента progressive delivery.
>
> ```bash
> kubectl rollout status deployment/web
> kubectl rollout undo deployment/web --to-revision=2
> ```
>
> `Recreate` сначала убивает все старые pod — для приложений, где две версии не могут работать одновременно, ценой простоя. Selector неизменяем.
>
> **Уточняющий вопрос:** *Почему здесь важен readiness?* Он управляет ходом rollout. Без осмысленного probe сломанные pod считаются доступными, и выкатка продолжается.

> [!question]- 16. Что настраивать у Job и CronJob в production?
> | Поле | Зачем |
> |---|---|
> | `backoffLimit` (по умолчанию 6) | Ограничить retry |
> | `activeDeadlineSeconds` | Лимит по времени; приоритетнее retry |
> | `ttlSecondsAfterFinished` | Удалять завершённые Job и pod |
> | `concurrencyPolicy` | `Allow` (по умолчанию), `Forbid` или `Replace` |
> | `startingDeadlineSeconds` | Насколько поздно запуск ещё допустим |
> | `timeZone` | Явная IANA-зона |
>
> Для бэкапов и миграций ставьте `Forbid`, чтобы медленный запуск не пересекался со следующим. Всё равно делайте задачи идемпотентными: расписание «примерно один раз», запуск иногда дублируется или пропускается.
>
> После долгого простоя контроллера более 100 пропущенных запусков дают warning `TooManyMissedTimes`; нынешние контроллеры всё равно запускают самый последний, а старые версии отказывались. `startingDeadlineSeconds` ограничивает глубину просмотра назад.
>
> Для шардированной работы `completionMode: Indexed` даёт каждому pod `JOB_COMPLETION_INDEX`. `podFailurePolicy` позволяет сразу падать по определённым exit code или игнорировать disruption узла.
>
> **Уточняющий вопрос:** *Какие `restartPolicy` возможны в Job?* `OnFailure` или `Never`; `Never` оставляет упавшие pod для разбора.

> [!question]- 17. Что именно гарантирует StatefulSet?
> - Стабильные имена: `db-0`, `db-1`, `db-2`, сохраняются при перепланировании.
> - Стабильный DNS каждого pod через headless Service.
> - Свой PVC на каждый ordinal, подключаемый к тому же ordinal.
> - По умолчанию упорядоченные операции: создание от 0 вверх с ожиданием Ready предыдущего; scale down и update начиная с наибольшего ordinal.
> - Не более одного pod на идентичность.
>
> Он **не** даёт репликацию, выбор лидера, failover и бэкапы. Ordinal 0 не становится primary автоматически.
>
> PVC по умолчанию сохраняются при scale down и удалении: данные защищены, но продолжают стоить денег, а вернувшийся участник находит старые, возможно устаревшие данные. Это меняет `persistentVolumeClaimRetentionPolicy`.
>
> `podManagementPolicy: Parallel` создаёт и удаляет pod разом, но rolling update остаётся упорядоченным. Не применяйте для кворумных систем.
>
> **Уточняющий вопрос:** *Как увеличить тома?* `volumeClaimTemplates` неизменяемы: пропатчите каждый PVC, затем удалите StatefulSet с `--cascade=orphan` и создайте заново с новым размером.

> [!question]- 18. Что такое headless Service и зачем он stateful-приложениям?
> Это Service с `clusterIP: None`. Нет виртуального IP и балансировки; DNS возвращает IP pod напрямую.
>
> Со StatefulSet каждый pod получает и собственную запись:
>
> ```text
> db-0.db-headless.prod.svc.cluster.local
> ```
>
> Кластерным системам это нужно: реплика подключается именно к primary, а брокеры и участники кворума объявляют свои адреса. VIP отправил бы их к случайному участнику.
>
> Часто нужен `publishNotReadyAddresses: true`. Участникам может требоваться резолвить друг друга ещё до того, как они станут Ready; без этого получается deadlock при bootstrap, замедляемый негативным DNS-кэшем.
>
> StatefulSet ссылается на Service через `serviceName`, но не создаёт его.
>
> **Уточняющий вопрос:** *Как открыть доступ к одному участнику?* Отдельный Service с selector по label `statefulset.kubernetes.io/pod-name: db-0`.

> [!question]- 19. В чём проблема `ndots:5`?
> В `resolv.conf` pod есть search-домены и `options ndots:5`. Имя с менее чем пятью точками сначала пробуется с каждым search-доменом и только потом как есть.
>
> Для `api.example.com` при трёх-четырёх search-доменах получается несколько NXDOMAIN, каждый для A и AAAA. Один внешний запрос превращается в восемь-десять, нагружая CoreDNS и добавляя latency.
>
> Решения:
> - Полное имя с точкой в конце: `api.example.com.`
> - Уменьшить на уровне pod:
>
> ```yaml
> dnsConfig:
>   options: [{ name: ndots, value: "2" }]
> ```
>
> - NodeLocal DNSCache — он также снижает проблемы UDP и conntrack.
> - Масштабировать CoreDNS вместе с кластером.
>
> Внутри кластера именно эта настройка позволяет работать коротким именам `web` или `web.prod`, поэтому не уменьшайте вслепую ниже того, что нужно именам ваших сервисов.
>
> **Уточняющий вопрос:** *Почему в egress-политиках разрешать и TCP 53, и UDP?* Усечённые большие ответы повторяются по TCP.

> [!question]- 20. Как pod получает сеть?
> Kubelet через CRI просит runtime создать pod sandbox. Runtime создаёт network namespace и вызывает CNI-плагин с `ADD`.
>
> Плагин, обычно с помощью агента на узле:
> 1. Создаёт veth-пару, один конец — в pod.
> 2. Выделяет IP через IPAM.
> 3. Настраивает маршруты с обеих сторон и overlay, если он есть.
> 4. Программирует политики для endpoint.
>
> Модель Kubernetes требует, чтобы у каждого pod был свой IP и pod достигали друг друга без NAT. Services — отдельный слой, реализуемый kube-proxy или eBPF, а не самим CNI. Трафик из кластера наружу обычно SNAT-ится в IP узла.
>
> Сбой CNI виден как `FailedCreatePodSandBox`: pod висит в `ContainerCreating` без логов приложения. Смотрите CNI-агент на этом узле и свободные IP.
>
> **Уточняющий вопрос:** *Какой конфиг берёт runtime?* Первый по алфавиту файл в `/etc/cni/net.d/`; остатки старого CNI дают сюрпризы.

> [!question]- 21. Сравните режимы kube-proxy.
> | Режим | Механизм | Примечания |
> |---|---|---|
> | iptables | NAT-цепочки со случайной вероятностью | Давний default; линейный поиск Service |
> | IPVS | L4-балансировщик ядра с hash lookup | Несколько алгоритмов; deprecated в последних релизах |
> | nftables | Maps с инкрементальными атомарными обновлениями | GA в 1.33; преемник |
> | eBPF (Cilium, Calico) | Поиск Service в BPF maps | Полностью заменяет kube-proxy |
>
> Балансировка — по **соединениям**, а не по запросам. Долгоживущие HTTP/2 и gRPC соединения прилипают к одному pod, и масштабирование может не перераспределить нагрузку. Нужна клиентская балансировка или L7 proxy.
>
> В iptables правила endpoints используют вероятности 1/n, 1/(n-1), ... 1, чтобы доли были равны, а `ping` на ClusterIP не работает, потому что правила матчат только порты Service.
>
> При socket-level eBPF `tcpdump` в pod показывает IP backend и никогда VIP.
>
> **Уточняющий вопрос:** *Какова роль conntrack?* Он помнит выбранный backend. Переполненная таблица дропает пакеты всех pod на узле.

> [!question]- 22. Как работают NetworkPolicy?
> По умолчанию разрешён весь трафик. Как только любая политика выбирает pod для направления (ingress или egress), это направление становится default-deny, кроме объединения всех allow-правил. В базовой NetworkPolicy нет deny-правил.
>
> ```yaml
> spec:
>   podSelector: {}
>   policyTypes: ["Ingress", "Egress"]
> ```
>
> YAML-ловушка:
> - `namespaceSelector` и `podSelector` в **одном** элементе списка — это AND.
> - В **двух** элементах — OR.
>
> Другие ловушки:
> - Default-deny egress без разрешения DNS (UDP и TCP 53) ломает всё.
> - Правила матчат порт pod (`targetPort`), а не порт Service.
> - Enforcement — дело CNI. Если он не поддерживает политики, объекты принимаются и молча игнорируются, поэтому проверяйте реальным трафиком.
> - `hostNetwork` pod обычно не покрываются.
>
> Соединение должны разрешить обе стороны: egress у источника и ingress у получателя.
>
> **Уточняющий вопрос:** *Нужны L7 или FQDN-правила?* Расширения CNI вроде `CiliumNetworkPolicy` или service mesh.

> [!question]- 23. Чем Gateway API отличается от Ingress?
> Ingress — маленькая спецификация HTTP-маршрутизации; всё, кроме host, path и TLS, живёт в аннотациях конкретного контроллера. Gateway API разделяет это по ролям и делает частые функции first-class.
>
> | Объект | Владелец |
> |---|---|
> | `GatewayClass` | Поставщик инфраструктуры |
> | `Gateway` (listeners, TLS, кто может прикрепляться) | Платформенная команда |
> | `HTTPRoute`, `GRPCRoute` | Команда приложения |
>
> Даёт weighted splitting, матчинг по header и method, redirects, rewrites, изменение заголовков и подробный status без аннотаций. Доступ между namespace требует явного согласия.
>
> Устанавливается как CRD и требует реализации, как Ingress требует контроллер. Аутентификация или rate limiting часто всё ещё делаются специфичными для реализации policy-ресурсами.
>
> Ingress не удаляют, но он заморожен. Отдельно: community-контроллер `ingress-nginx` выведен из эксплуатации, best-effort поддержка закончилась в марте 2026, поэтому миграция — реальная задача.
>
> **Уточняющий вопрос:** *Как мигрировать безопасно?* Запустить оба параллельно, проверить новый адрес через `curl --resolve`, затем переключить DNS и оставить старый для отката.

> [!question]- 24. Объясните PV, PVC, StorageClass и `volumeBindingMode`.
> - **PV**: cluster-scoped объект, представляющий реальное хранилище.
> - **PVC**: namespaced-запрос на хранилище; связывается с PV один к одному.
> - **StorageClass**: шаблон динамического provisioning через CSI-драйвер.
>
> `volumeBindingMode` решает, когда создаётся том:
> - `Immediate` (по умолчанию): сразу при появлении PVC, когда ещё неизвестно, где будет pod.
> - `WaitForFirstConsumer`: после того как scheduler выбрал узел.
>
> С зональным блочным хранилищем `Immediate` может создать диск в зоне, где pod не запустится, и тот останется Pending с `volume node affinity conflict`. Используйте `WaitForFirstConsumer`.
>
> ```yaml
> volumeBindingMode: WaitForFirstConsumer
> allowVolumeExpansion: true
> reclaimPolicy: Retain
> ```
>
> В этом режиме PVC в Pending до появления использующего его pod — это нормально. Смена класса не переносит существующие тома; нужен snapshot и restore или репликация приложения.
>
> **Уточняющий вопрос:** *Можно ли уменьшить PVC?* Штатно нет; только расширение.

> [!question]- 25. Что такое access modes и reclaim policy?
> | Access mode | Смысл |
> |---|---|
> | `ReadWriteOnce` | Чтение-запись с одного **узла** |
> | `ReadOnlyMany` | Только чтение со многих узлов |
> | `ReadWriteMany` | Чтение-запись со многих узлов (файловое или сетевое хранилище) |
> | `ReadWriteOncePod` | Чтение-запись одним **pod** (GA 1.29) |
>
> Главная тонкость: `ReadWriteOnce` позволяет нескольким pod на одном узле писать одновременно. Если приложение рассчитывает на одного писателя, берите `ReadWriteOncePod`.
>
> Reclaim policy определяет судьбу PV после удаления PVC:
> - `Delete`: default при динамическом provisioning; облачный диск уничтожается.
> - `Retain`: PV становится `Released`, диск остаётся, пока его не уберут.
>
> Для важных данных — `Retain`, и следите отчётами за `Released` томами: они продолжают тарифицироваться. Политику можно пропатчить на существующем PV.
>
> **Уточняющий вопрос:** *Почему Deployment с RWO-томом получает `Multi-Attach error` при обновлении?* Surge pod попадает на другой узел, пока старый держит том. Используйте `Recreate` или StatefulSet.

> [!question]- 26. Как scheduler выбирает узел?
> Он берёт по одному pod из очереди с приоритетами, проходит две основные фазы и делает bind.
>
> 1. **Filter**: отсеять узлы, где pod не может работать: не хватает ресурсов по requests, нет toleration к taint, не совпала affinity, зона тома, spread constraints.
> 2. **Score**: ранжировать оставшиеся — по свободной ёмкости, preferred affinity, spread, наличию образов.
> 3. **Bind**: записать имя узла.
>
> Если фильтрацию не прошёл никто, стадия PostFilter может вытеснить менее приоритетные pod.
>
> Он работает по requests, а не по фактической нагрузке. По умолчанию предпочитает менее занятые узлы (распределяет); scoring `MostAllocated` упаковывает плотнее. В больших кластерах оценивается лишь выборка подходящих узлов.
>
> Задав `spec.nodeName` вручную, вы обходите scheduler.
>
> **Уточняющий вопрос:** *Перемещает ли он работающие pod при изменениях кластера?* Нет. Это задача descheduler или node autoscaler.

> [!question]- 27. Node affinity против taints и tolerations?
> Affinity — pod выбирает узлы. Taint — узел отталкивает pod.
>
> | Эффект taint | Поведение |
> |---|---|
> | `NoSchedule` | Новые pod без toleration отклоняются |
> | `PreferNoSchedule` | Мягкое предпочтение |
> | `NoExecute` | Ещё и выселяет работающие без toleration |
>
> Toleration только **разрешает** pod на tainted-узле, но не притягивает. Для выделенных узлов нужно и то и другое: taint не пускает чужих, node affinity удерживает своих.
>
> `requiredDuringSchedulingIgnoredDuringExecution` проверяется только при планировании. Удаление label позже никого не выселяет.
>
> Для настоящей изоляции нужно принуждение через admission-политику: любой автор pod spec может добавить `tolerations: [{operator: Exists}]` и приземлиться где угодно.
>
> **Уточняющий вопрос:** *Что происходит, когда узел недоступен?* Он получает taint `NoExecute`, pod выселяются после default toleration 300 с.

> [!question]- 28. Как распределять реплики? Topology spread против anti-affinity.
> Anti-affinity говорит «не клади вместе». Topology spread — «держи количество сбалансированным».
>
> ```yaml
> topologySpreadConstraints:
>   - maxSkew: 1
>     topologyKey: topology.kubernetes.io/zone
>     whenUnsatisfiable: DoNotSchedule
>     labelSelector: { matchLabels: { app: web } }
>     matchLabelKeys: ["pod-template-hash"]
> ```
>
> Required anti-affinity по hostname допускает одну реплику на узел. Если реплик больше узлов, лишние висят в Pending, surge pod могут блокировать rollout, и теряется ёмкость. Spread с `maxSkew` обычно лучше.
>
> Стоит знать:
> - `ScheduleAnyway` делает это предпочтением.
> - `matchLabelKeys` балансирует каждую ревизию rollout отдельно.
> - `minDomains` не даёт всем pod скучиться в зонах, где сейчас есть узлы.
> - Действует только при планировании; scale-down может позже нарушить баланс.
>
> **Уточняющий вопрос:** *Почему из-за зонального constraint pod может висеть в Pending?* В нужной зоне нет ёмкости или том держит pod в другой.

> [!question]- 29. Какие есть QoS-классы и почему это важно?
> QoS выводится из requests и limits.
>
> | Класс | Условие | При нехватке памяти |
> |---|---|---|
> | Guaranteed | У каждого контейнера CPU и memory requests равны limits | Защищён лучше всех |
> | Burstable | Что-то задано, но не Guaranteed | Середина |
> | BestEffort | Нет ни requests, ни limits | Уходит первым |
>
> Класс задаёт `oom_score_adj` (около -997, от 3 до 999 и 1000), что влияет на kernel OOM killer.
>
> Kubelet eviction не сортирует по имени класса. Он смотрит, превышает ли usage request, затем priority, затем величину превышения. BestEffort уходит первым естественно: любое потребление больше нуля.
>
> Для критичных сервисов задавайте memory request равным limit, чтобы планирование отражало реальность. Guaranteed с целым числом CPU может получить выделенные ядра при static CPU manager.
>
> **Уточняющий вопрос:** *Два контейнера: один полностью описан, другой пустой — какой класс?* Burstable; класс — свойство всего pod.

> [!question]- 30. Как HPA вычисляет число реплик?
> ```text
> desired = ceil(currentReplicas × currentMetric / targetMetric)
> ```
>
> При 4 репликах, 85% и target 50%: `ceil(6.8) = 7`.
>
> Детали:
> - Синхронизация каждые 15 с, изменения в пределах tolerance 10% игнорируются.
> - CPU utilization — процент от **request**, не от limit и не от узла.
> - При нескольких метриках берётся максимальный результат.
> - У scale-down по умолчанию stabilization window 300 с; у scale-up — нет.
> - `behavior` ограничивает скорость изменений.
>
> Без CPU requests utilization посчитать нельзя. Уменьшение requests без пересмотра target увеличит число реплик.
>
> CPU — запаздывающий сигнал. Для очередей и request-driven сервисов берите custom или external метрики либо KEDA, который умеет масштабировать до нуля.
>
> **Уточняющий вопрос:** *В Git-манифесте задан `replicas`, и есть HPA. Проблема?* GitOps и HPA будут воевать. Уберите `replicas` из манифеста.

> [!question]- 31. Cluster Autoscaler против Karpenter?
> Оба добавляют узлы из-за unschedulable pod, а не из-за высокой загрузки CPU.
>
> | | Cluster Autoscaler | Karpenter |
> |---|---|---|
> | Единица | Заданные вами node groups | Отдельные узлы |
> | Тип инстанса | Фиксирован в группе | Подбирается под пачку pending pod |
> | Scale-down | Убирает недогруженные узлы | Консолидирует, включая замену на более дешёвые типы |
> | Также умеет | | Drift и expiry узлов |
>
> CA удаляет узел, если requests ниже 50% allocatable 10 минут и его pod помещаются в другом месте. Мешают жёсткие PDB, bare pods, local storage и системные pod без PDB.
>
> Karpenter гибче и быстрее, но создаёт больше churn. Управляйте им через disruption budgets, PDB и `karpenter.sh/do-not-disrupt`. Аннотация CA `safe-to-evict` на Karpenter не действует.
>
> Поддержка облаков у него уже, чем у CA.
>
> **Уточняющий вопрос:** *Как получить мгновенный запас?* Низкоприоритетные «pause» pod-заглушки, которые вытесняются настоящими.

> [!question]- 32. От чего защищает PodDisruptionBudget?
> Он ограничивает **добровольные** прерывания через eviction API: drain узлов, апгрейды, scale-down автоскейлера.
>
> Не защищает от падения узла, OOM kill, eviction по давлению на kubelet, прямого `kubectl delete pod` и собственного rolling update Deployment или StatefulSet.
>
> ```yaml
> spec:
>   maxUnavailable: 1
>   unhealthyPodEvictionPolicy: AlwaysAllow
>   selector: { matchLabels: { app: web } }
> ```
>
> Классическая ошибка — budget с нулём разрешённых прерываний: `minAvailable` равен числу реплик или одна реплика с `minAvailable: 1`. Drain висит вечно.
>
> `AlwaysAllow` позволяет drain выселять уже не готовые pod, чтобы одна crashloop-реплика не блокировала обслуживание узла.
>
> Перед апгрейдом проверьте `kubectl get pdb -A` на `ALLOWED DISRUPTIONS 0`.
>
> **Уточняющий вопрос:** *Почему предпочтительнее `maxUnavailable`?* Он остаётся разумным при изменении числа реплик.

> [!question]- 33. Что такое Pod Security Standards и Pod Security Admission?
> PodSecurityPolicy удалён в 1.25. Замена — три фиксированных профиля, применяемых на namespace через labels.
>
> | Профиль | Смысл |
> |---|---|
> | `privileged` | Без ограничений |
> | `baseline` | Запрещает privileged, host namespaces, hostPath, host ports, лишние capabilities |
> | `restricted` | Дополнительно non-root, без privilege escalation, drop `ALL`, seccomp, ограниченные типы томов |
>
> Режимы `enforce`, `warn` и `audit` задаются независимо.
>
> ```bash
> kubectl label ns team-a pod-security.kubernetes.io/enforce=restricted \
>   --dry-run=server --overwrite
> ```
>
> Dry run перечислит существующие pod, нарушающие профиль.
>
> Ловушка: `enforce` отклоняет **pod**, а не Deployment. Deployment принимается, а pod не появляются. Всегда ставьте и `warn`. PSA ничего не мутирует, поэтому поля должны быть в манифестах явно.
>
> **Уточняющий вопрос:** *Нужны свои правила, например разрешённые registry?* ValidatingAdmissionPolicy, Kyverno или Gatekeeper.

> [!question]- 34. Опишите admission control.
> После аутентификации и авторизации, до сохранения, записи проходят admission:
>
> ```text
> mutating admission -> schema validation -> validating admission -> etcd
> ```
>
> - Mutating: встроенные плагины, mutating policies и webhooks могут менять объект (инъекция sidecar, defaults).
> - Validating: встроенные ResourceQuota и PodSecurity, CEL `ValidatingAdmissionPolicy` и validating webhooks только принимают или отклоняют.
>
> Мутация идёт первой, чтобы валидация видела итоговый объект. Mutating webhooks выполняются последовательно, validating — параллельно.
>
> Чтения через admission не проходят.
>
> Для простых правил предпочитайте `ValidatingAdmissionPolicy` (GA 1.30): работает внутри apiserver, без лишних pod, TLS и сетевых вызовов. Webhooks или policy engine нужны для внешних данных, мутации и генерации.
>
> **Уточняющий вопрос:** *Может ли webhook разрешить то, что запретил RBAC?* Нет. Авторизация идёт раньше.

> [!question]- 35. Что такое CRD и что такое operator?
> CustomResourceDefinition добавляет новый тип API со схемой, RBAC и хранением. Сам по себе он ничего не делает: объекты лежат и всё.
>
> Operator — контроллер этих типов, в котором зашиты операционные знания: provisioning, failover, бэкапы, апгрейды. Крутит тот же reconcile loop, что и встроенные контроллеры.
>
> Хороший дизайн CRD:
> - Structural schema (обязательна; неизвестные поля отсекаются).
> - CEL-правила в `x-kubernetes-validations`.
> - Subresource `status` и `conditions`.
> - Printer columns.
>
> Не всему нужен operator. Шаблонизация — Helm или Kustomize; разовый provisioning — Job или IaC. Operator пишут, когда нужна постоянная коррекция drift или Day-2 логика.
>
> Удаление CRD удаляет все его custom resources во всех namespace — обращайтесь с жизненным циклом CRD осторожно.
>
> **Уточняющий вопрос:** *Объекты принимаются, но ничего не происходит?* Контроллер не работает, нет RBAC или он смотрит другой namespace.

> [!question]- 36. Что такое CrashLoopBackOff и чем помогают exit codes?
> CrashLoopBackOff — это пауза kubelet перед перезапуском постоянно завершающегося контейнера. Задержка удваивается с 10 с до 5 минут и сбрасывается после 10 минут успешной работы.
>
> | Exit code | Смысл |
> |---|---|
> | 0 | Чистый выход; процесс не должен завершаться |
> | 1 | Ошибка приложения |
> | 126 / 127 | Не исполняемый / команда не найдена |
> | 137 | SIGKILL: OOM или убит после grace period |
> | 139 | Segfault |
> | 143 | SIGTERM |
>
> ```bash
> kubectl logs <pod> -c <container> --previous
> kubectl describe pod <pod>
> ```
>
> `--previous` обязателен: текущие логи принадлежат новому экземпляру и часто пусты. `lastState.terminated.reason` отличает `OOMKilled` от прочего, а events показывают провалы liveness.
>
> **Уточняющий вопрос:** *Как отлаживать, если он умирает раньше, чем успеваешь сделать exec?* `kubectl debug <pod> --copy-to=dbg --container=app -it -- sh` с другой командой или образом.

## Глубже

> [!question]- 37. Проследите запись через etcd. Как обеспечивается консистентность чтений?
> Apiserver посылает транзакцию: «запиши ключ, только если его mod revision всё ещё X». Лидер добавляет её в write-ahead log и делает fsync, реплицирует followers и фиксирует после сохранения большинством. Затем применяет к базе и отвечает новой revision, которая становится `resourceVersion`.
>
> Главный фактор — задержка синхронизации диска. Здоровые ориентиры: WAL fsync p99 < 10 ms, backend commit p99 < 25 ms. Медленный диск задерживает heartbeats, вызывает перевыборы и замедляет все записи кластера.
>
> Linearizable-чтения не пишут в log: лидер запоминает commit index, подтверждает лидерство раундом heartbeat, ждёт применения этого индекса и отвечает. Serializable-чтения берутся из локального состояния и могут быть устаревшими.
>
> Pre-vote не даёт вернувшемуся после изоляции участнику сбить лидера; CheckQuorum заставляет изолированного лидера уйти.
>
> **Уточняющий вопрос:** *Почему не растягивают etcd между регионами?* Каждый commit платит round trip до кворума.

> [!question]- 38. Чем отличаются compaction и defragmentation в etcd?
> etcd хранит историю ревизий (MVCC). **Compaction** отбрасывает старые ревизии, освобождая страницы внутри файла базы. **Defragmentation** переписывает файл и реально возвращает место на диск.
>
> Apiserver запрашивает compaction по умолчанию каждые 5 минут. Defrag — задача оператора кластера.
>
> Backend quota (2 GiB по умолчанию, рекомендуемый максимум около 8 GiB) проверяется по **физическому** размеру файла. Поэтому фрагментированный файл может вызвать `NOSPACE` даже при малом объёме живых данных.
>
> ```bash
> etcdctl endpoint status --cluster -w table
> etcdctl defrag --endpoints=https://etcd-2:2379
> ```
>
> Defrag блокирует участника: сначала followers по одному, лидер последним. Избегайте `--cluster` — он бьёт по всем сразу.
>
> Типичные пожиратели места: Events, множество старых ReplicaSet, Helm release Secrets и огромные custom resources. Лимит одного объекта около 1.5 MiB.
>
> **Уточняющий вопрос:** *Как защитить основное хранилище от штормов событий?* Вынести Events в отдельный etcd через `--etcd-servers-overrides`.

> [!question]- 39. Как работают watch, `resourceVersion` и `410 Gone`?
> Клиент делает LIST, получает `resourceVersion` и затем WATCH с неё — долгоживущий поток событий `ADDED`, `MODIFIED`, `DELETED` и `BOOKMARK`.
>
> Apiserver держит **watch cache**, питаемый одним etcd watch на тип ресурса, поэтому тысячи клиентов не ходят каждый в etcd.
>
> Если клиент отстал дальше, чем могут воспроизвести cache и скомпактированный etcd, он получает `410 Gone` («too old resource version») и делает relist. Bookmarks освежают версию тихих watchers, чтобы это случалось реже.
>
> Relist-штормы опасны: они возникают, когда система уже под стрессом (например, после рестарта всех apiserver), и добавляют нагрузку. Перезапускайте apiserver по одному.
>
> `resourceVersion` считайте непрозрачной. `resourceVersion=0` — «подойдёт любая из кэша»: дёшево, но может быть устаревшим. Без значения — консистентное чтение, которое новые релизы могут отдавать из кэша после проверки свежести.
>
> **Уточняющий вопрос:** *Что relist означает для контроллеров?* Все объекты могут обработаться заново, поэтому reconcile должен быть идемпотентным.

> [!question]- 40. Объясните устройство informer и workqueue в client-go.
> ```text
> LIST+WATCH -> Reflector -> DeltaFIFO -> Indexer (cache)
>                                     \-> handlers -> workqueue -> workers
> ```
>
> Shared informer держит один watch и один кэш на тип в процессе. Handlers кладут в очередь только ключ `namespace/name`. Workers читают свежий объект из кэша и делают reconcile.
>
> Почему ключи: частые обновления схлопываются в один элемент, worker всегда видит свежее состояние, а create, update и delete идут одним путём. Один ключ никогда не обрабатывают два worker одновременно.
>
> Ошибки возвращаются в очередь с экспоненциальным backoff на элемент плюс общий rate limit. При успехе вызывайте `Forget` и всегда `Done`; без `Done` ключ больше не обработается.
>
> Дождитесь синхронизации кэша перед reconcile, иначе существующие объекты кажутся отсутствующими и cleanup-контроллер может удалить реальные ресурсы.
>
> Кэш eventually consistent: чтение сразу после записи может вернуть старый объект.
>
> **Уточняющий вопрос:** *Почему operator падает по памяти только в production?* Он кэширует все Secret или Pod кластера. Ограничьте кэш namespace или selectors.

> [!question]- 41. Как Kubernetes обрабатывает конкурентные записи? Что добавляет server-side apply?
> Блокировок нет. `Update` несёт `resourceVersion`; если объект изменился, вы получаете `409 Conflict`. Перечитайте и примените заново, обычно через `retry.RetryOnConflict`. Повтор с тем же устаревшим объектом не сработает никогда.
>
> `Patch` без версии не конфликтует, но по каждому полю побеждает последний.
>
> **Server-side apply** записывает в `managedFields`, какой manager владеет каждым полем. Другое значение в чужом поле даёт конфликт. Если перестать указывать своё поле, оно удаляется. `--force-conflicts` забирает владение.
>
> ```bash
> kubectl apply --server-side --field-manager=ci -f app.yaml
> ```
>
> Заодно обходит лимит аннотации 256 KiB, ломающий client-side apply больших CRD.
>
> Типичный случай: SSA конфликтует на `.spec.replicas`, которым владеет HPA. Правильно убрать `replicas` из манифеста, а не форсить.
>
> **Уточняющий вопрос:** *Как мержатся элементы списков?* По ключу для списков, объявленных map; atomic-списки заменяются и принадлежат целиком.

> [!question]- 42. Как работают finalizers и ownerReferences?
> **Finalizer** блокирует удаление. Удаление такого объекта ставит `deletionTimestamp`; он остаётся, пока каждый контроллер не закончит очистку и не уберёт свой finalizer. Очистка должна быть идемпотентной.
>
> **ownerReference** связывает зависимый объект с владельцем по UID, чтобы garbage collector мог его удалить.
>
> | Cascade | Поведение |
> |---|---|
> | `background` (default в kubectl) | Удалить владельца, затем зависимых |
> | `foreground` | Сначала удалить блокирующих зависимых |
> | `orphan` | Оставить зависимых |
>
> Владелец не может быть в другом namespace, а cluster-scoped объект не может иметь namespaced владельца.
>
> Зависший `Terminating` обычно значит, что контроллер пропал или его очистка падает. Ручное удаление finalizer **пропускает** очистку, оставляя облачные ресурсы сиротами. Делайте это только после очистки своими руками.
>
> `--force --grace-period=0` finalizers не обходит.
>
> **Уточняющий вопрос:** *Порядок удаления operator?* Сначала удалить его custom resources, дождаться, потом убрать operator.

> [!question]- 43. Что такое API Priority and Fairness?
> Защита apiserver от шумных клиентов. `FlowSchema` классифицирует запрос по subject, verb и resource в `PriorityLevelConfiguration` со своей долей concurrency и очередями. При переполненных очередях клиент получает `429`.
>
> Shuffle sharding разносит потоки по очередям, так что один тяжёлый клиент вряд ли задушит остальных на том же уровне. У leader election и трафика узлов отдельные уровни.
>
> ```bash
> kubectl get flowschemas,prioritylevelconfigurations
> kubectl get --raw /metrics | grep apiserver_flowcontrol_rejected_requests_total
> ```
>
> Метрика отказов размечена flow schema и выводит на виновника. Обычно это контроллер с повторяющимися LIST без пагинации вместо informers.
>
> Запросы `system:masters` exempt, поэтому отладочный скрипт с admin-кредами может положить сервер без throttling.
>
> **Уточняющий вопрос:** *Это то же, что client-side throttling?* Нет. client-go сам ограничивает себя по `QPS` и `Burst`; строки про «client-side throttling» — оттуда.

> [!question]- 44. Как работает leader election у контроллеров?
> Реплики соревнуются за объект `Lease`. Держатель периодически продлевает его; остальные забирают, если продления не было дольше lease duration. Типичные defaults: lease 15 с, renew deadline 10 с, retry 2 с.
>
> ```bash
> kubectl -n kube-system get lease kube-controller-manager kube-scheduler
> ```
>
> Лидер, не сумевший продлить в срок, выходит и перезапускается. Поэтому рестарты controller-manager или scheduler с `leaderelection lost` обычно говорят о latency apiserver или etcd, а не о баге в них.
>
> Leader election — не строгий fencing. Приостановленный процесс может проснуться и считать себя лидером, поэтому внешние side effects должны быть идемпотентны.
>
> Failover стоит денег: новый лидер синхронизирует кэши и заново обрабатывает все объекты.
>
> Heartbeat узлов тоже идёт через Leases (каждые 10 с в `kube-node-lease`), что гораздо дешевле переписывания объектов Node.
>
> **Уточняющий вопрос:** *Нужен ли apiserver leader election?* Нет. Обслуживают все реплики.

> [!question]- 45. Почему контейнер throttling-уется при средней загрузке CPU намного ниже лимита?
> CPU limit — это квота CFS bandwidth на период, обычно 100 ms. `500m` — это 50 ms CPU-времени в каждом окне 100 ms.
>
> Четыре потока одновременно сжигают эти 50 ms примерно за 12.5 ms и замораживаются до конца окна. Запрос, которому нужно 40 ms CPU, может занять сильно больше 100 ms, а дашборды с усреднением за минуты показывают низкую загрузку.
>
> ```promql
> rate(container_cpu_cfs_throttled_periods_total[5m])
>   / rate(container_cpu_cfs_periods_total[5m])
> ```
>
> Решения:
> - Убрать или поднять CPU limit, сохранив request.
> - Согласовать параллелизм runtime с квотой: `GOMAXPROCS`, JVM `ActiveProcessorCount`, thread pools. Некоторые runtime (включая новые версии Go) читают лимиты cgroup; многие библиотеки всё ещё видят все CPU узла.
> - Guaranteed QoS со static CPU manager для выделенных ядер.
>
> В общих кластерах снятие лимитов не бесплатно: взбесившийся процесс съест весь свободный CPU.
>
> **Уточняющий вопрос:** *С памятью так же?* Нет. CPU сжимаем; переполнение памяти убивает.

> [!question]- 46. Что такое node allocatable и как работает kubelet eviction?
> ```text
> allocatable = capacity - kube-reserved - system-reserved - hard eviction threshold
> ```
>
> Kubelet следит за сигналами и выселяет pod при пересечении порогов. Defaults для Linux: `memory.available<100Mi`, `nodefs.available<10%`, `imagefs.available<15%`, `nodefs.inodesFree<5%`.
>
> Hard-пороги действуют сразу без grace period. Soft-пороги выжидают и дают корректно завершиться.
>
> Ранжирование по памяти: сначала pod выше своего request, затем с меньшим priority, затем с наибольшим превышением.
>
> Важные детали:
> - `memory.available` считает активный page cache занятым и может расходиться с `free`.
> - Резервации только вычитаются, если не принуждать их через cgroups.
> - 100 MiB — очень тонкий запас на большом узле; kernel OOM killer может сработать раньше.
> - Выселенные pod остаются объектами `Failed`, пока их не уберут.
>
> **Уточняющий вопрос:** *OOMKilled против Evicted?* OOMKilled — убийство cgroup или ядром, обычно по лимиту самого контейнера. Evicted — kubelet снимает давление на узле.

> [!question]- 47. Как работают priority и preemption?
> `PriorityClass` даёт pod числовой приоритет. Он задаёт порядок очереди scheduler, влияет на eviction и позволяет preemption.
>
> Когда pod не помещается никуда, scheduler ищет узлы, где удаление менее приоритетных освободит место, выбирает минимальный набор жертв, ставит `status.nominatedNodeName` и удаляет жертв. PodDisruptionBudgets соблюдаются лишь по мере возможности.
>
> Preemption не мгновенна: жертвы получают свой grace period. И она не лечит несовпадение taint или affinity.
>
> `preemptionPolicy: Never` даёт приоритет в очереди без выселения — подходит важной batch-работе.
>
> Встроенные `system-cluster-critical` и `system-node-critical` надо ограничивать; в общих кластерах — квоты со scope, чтобы tenants не брали высокий приоритет.
>
> Осторожно с `globalDefault: true`: существующие pod остаются на 0, а новые оказываются выше.
>
> **Уточняющий вопрос:** *Практическое применение отрицательного приоритета?* Overprovisioning pause pod — мгновенно отдаваемый запас.

> [!question]- 48. Объясните архитектуру CSI и жизненный цикл тома.
> У CSI-драйвера две части:
> - **Controller plugin** (Deployment): общается с API хранилища. Sidecars переводят объекты в вызовы: provisioner, attacher, resizer, snapshotter.
> - **Node plugin** (DaemonSet): форматирует и монтирует на узле; `node-driver-registrar` регистрирует его в kubelet.
>
> ```text
> CreateVolume -> ControllerPublish (attach) -> NodeStage (format, mount once per node)
>   -> NodePublish (bind mount into each pod)
> ```
>
> Разборка идёт в обратном порядке, поэтому зависший unmount блокирует detach и, значит, подключение в другом месте.
>
> Где искать: проблемы provisioning — в events PVC и логах provisioner; attach — в `VolumeAttachment` и логах attacher; mount — в events pod, логах kubelet и node plugin.
>
> Если node plugin лежит, существующие маунты работают, а новые mount и unmount зависают.
>
> Большой том с `fsGroup` может рекурсивно chown-иться при монтировании; помогает `fsGroupChangePolicy: OnRootMismatch`.
>
> **Уточняющий вопрос:** *Всем ли драйверам нужен attach?* Нет. NFS-подобные ставят `attachRequired: false`.

> [!question]- 49. Как работают volume snapshots и расширение тома?
> Snapshots требуют snapshot CRD, snapshot controller и поддержки в драйвере. Объекты повторяют модель хранения: `VolumeSnapshotClass`, `VolumeSnapshot`, `VolumeSnapshotContent`.
>
> Восстановление — PVC с `dataSource`, указывающим на snapshot:
>
> ```yaml
> dataSource:
>   apiGroup: snapshot.storage.k8s.io
>   kind: VolumeSnapshot
>   name: pg-data-snap
> ```
>
> Snapshot в лучшем случае crash-consistent. Для баз используйте их собственные средства бэкапа или корректный quiesce. С `deletionPolicy: Delete` удаление namespace может удалить и реальные снимки.
>
> Расширение: классу нужен `allowVolumeExpansion`; увеличьте request у PVC. Контроллер растит устройство, затем узел растит файловую систему. Если `FileSystemResizePending` не уходит, может понадобиться рестарт pod. Уменьшить том нельзя, а некоторые облака ограничивают частоту изменений — закладывайте запас.
>
> **Уточняющий вопрос:** *Что такое generic ephemeral volume?* PVC, создаваемый и удаляемый вместе с pod, — для scratch-пространства с настоящим provisioning.

> [!question]- 50. Как в Gateway API устроены cross-namespace доступ, precedence и status?
> Согласие даёт та сторона, на которую ссылаются:
> - Route к Gateway: `allowedRoutes` у listener.
> - Route к Service в другом namespace или Gateway к чужому Secret: `ReferenceGrant` в целевом namespace.
>
> Это не даёт выставить наружу внутренний сервис другой команды.
>
> После специфичности hostname порядок HTTPRoute: exact path, самый длинный prefix, совпадение method, больше совпавших headers, больше query; при равенстве — самый старый route, затем порядок имён.
>
> Conditions в status:
> - `Accepted`: контроллер принял объект.
> - `ResolvedRefs`: backends и сертификаты найдены.
> - `Programmed`: dataplane настроен.
>
> ```bash
> kubectl describe httproute api -n team-a
> ```
>
> Отсутствующий `ReferenceGrant` даёт `ResolvedRefs=False` с `RefNotPermitted`, и запросы к этому backend получают 500, хотя `apply` прошёл.
>
> **Уточняющий вопрос:** *Что такое GAMMA?* Routes с Service в качестве `parentRef` для east-west трафика mesh.

> [!question]- 51. Какие RBAC-права равносильны эскалации привилегий?
> | Право | Чем опасно |
> |---|---|
> | `create pods` или workload-контроллеры | Запуск под любым ServiceAccount namespace; доступ к узлу, если admission позволяет |
> | `get`/`list`/`watch` secrets | Чтение токенов и паролей |
> | `pods/exec` | Захват работающей нагрузки |
> | `escalate`, `bind` | Выдача прав, которых у вас нет |
> | `impersonate` | Действия от чужого имени, включая admin-группы |
> | create `serviceaccounts/token` | Выпуск токенов |
> | `nodes/proxy` | Доступ к kubelet API, даже `get` может хватить для exec |
> | Запись webhooks или admission policies | Переписать или отключить admission |
>
> Реалистичная цепочка: утёкший CI-токен с `create pods` в одном namespace, затем pod с `hostPath: /`, затем креды kubelet узла и все секреты на нём. Граница namespace не помогла; помогло бы enforcement Pod Security.
>
> Проверяйте wildcards и ClusterRoleBindings, тестируйте через `kubectl auth can-i --list --as=...`.
>
> **Уточняющий вопрос:** *Зачем отключать automount токена у default ServiceAccount?* Более поздний binding на него молча применится ко всем pod.

> [!question]- 52. Как захарденить control plane и kubelet?
> Apiserver:
> - Без анонимного доступа кроме health endpoints; `--authorization-mode=Node,RBAC`.
> - Admission `NodeRestriction`, audit logging с разумной политикой.
> - Encryption at rest с KMS; private endpoint.
>
> etcd: mTLS для клиентов и peers, свой CA, не выставлен в сеть, snapshots обращаются как с секретами.
>
> Kubelet:
> ```yaml
> authentication: { anonymous: { enabled: false } }
> authorization: { mode: Webhook }
> readOnlyPort: 0
> ```
>
> Тонкости шифрования: **первый** provider в `EncryptionConfiguration` шифрует записи, поэтому `identity` первым — ничего не шифруется. Существующие Secrets остаются открытыми, пока их не перезаписать. Локальные ключи лежат на том же узле; KMS их отделяет. От того, у кого есть `get secrets`, это не защищает.
>
> CIS-инструменты вроде `kube-bench` проверяют конфигурацию, а не то, у кого admin и работают ли NetworkPolicy. На managed-кластерах берите соответствующий профиль.
>
> **Уточняющий вопрос:** *Что вы контролируете в managed-кластере?* RBAC, нагрузки, network policy, admission, экспорт audit; большинство флагов apiserver — нет.

> [!question]- 53. Как защитить supply chain и обнаруживать атаки в runtime?
> Supply chain:
> - Сканирование в CI и SBOM.
> - Подпись образов (cosign/Sigstore) и проверка подписи и личности сборщика **на admission**.
> - Pin по digest и allowlist registry.
>
> Одно сканирование в CI — это quality gate: его обойдёт любой, кто может запушить образ или изменить pipeline. Проверка на admission действует на каждое создание pod.
>
> Базовый уровень нагрузки: non-root, read-only root filesystem, drop всех capabilities, `allowPrivilegeEscalation: false`, seccomp `RuntimeDefault`, без токена ServiceAccount, если он не нужен. Закройте pod доступ к cloud metadata endpoint.
>
> Runtime:
> - Falco или Tetragon: shell в контейнере, неожиданные mount, чтение чувствительных файлов.
> - Audit logs: `pods/exec`, изменения RBAC, новые привязки cluster-admin, всплески 403.
>
> Secrets логируйте только на уровне `Metadata`, иначе в audit log попадут значения. Начните с нескольких алертов с владельцем: ненастроенные правила игнорируют.
>
> **Уточняющий вопрос:** *Что дают user namespaces?* `hostUsers: false` отображает root контейнера в непривилегированного пользователя хоста, снижая ущерб от escape.

> [!question]- 54. Какие есть модели multi-tenancy и как выбирать?
> | Модель | Что изолирует | Слабое место |
> |---|---|---|
> | Namespace + RBAC, quota, NetworkPolicy, PSA | API и политики | Общее ядро и cluster-scoped объекты |
> | Выделенные node pools | Compute | Общий control plane |
> | Sandboxed runtime (gVisor, Kata) | Ядро | Overhead, общий control plane |
> | Virtual cluster | API, CRD | Общие узлы, если не изолированы отдельно |
> | Кластер на tenant | Почти всё | Стоимость и управление флотом |
>
> Выбирайте по уровню доверия. Внутренним командам обычно хватает namespace с сильным baseline. Недоверенный код клиентов требует sandbox и выделенных узлов либо отдельных кластеров.
>
> Часто забывают общие ресурсы: PID, ephemeral disk, conntrack, IP pod, ёмкость API server, DNS-имена, hostnames ingress, cloud identity узла.
>
> Контроли в основном fail open: нет квоты — без ограничений, нет политики — всё разрешено, нет PSA label — privileged. Генерируйте их автоматически для каждого namespace и аудируйте отсутствие.
>
> **Уточняющий вопрос:** *Namespace — граница безопасности?* Административная, но не против container escape.

> [!question]- 55. Как работают версии CRD и storage version?
> CRD может отдавать несколько версий, но storage version ровно одна. Apiserver конвертирует при чтении и записи: стратегия `None` (меняется только `apiVersion`) или conversion webhook для реальных изменений схемы.
>
> Смена storage version не переписывает существующие объекты. `status.storedVersions` перечисляет версии, которые ещё могут лежать в etcd.
>
> Безопасное удаление:
> 1. Добавить новую версию и сделать её storage.
> 2. Перевести клиентов.
> 3. Переписать все объекты (storage version migration или no-op replace).
> 4. Убрать старую из `status.storedVersions`.
> 5. Перестать отдавать, затем удалить версию.
>
> Отказ conversion webhook ломает и чтения, и watch, а не только записи, поэтому informers не синхронизируются. Пока отдаётся больше одной версии, это критичная зависимость.
>
> Для встроенных API удалённые версии не портят сохранённые объекты; ломаются только клиенты со старой версией.
>
> **Уточняющий вопрос:** *Зачем status subresource?* Разделяет писателей spec и status, а записи status не увеличивают `generation`.

> [!question]- 56. Как эксплуатировать admission webhook и не устроить аварию?
> Понимайте `failurePolicy`: `Fail` (default) отклоняет запросы, когда webhook недоступен; `Ignore` пропускает их без проверки.
>
> Классический deadlock: webhook с `Fail` матчит pod в своём namespace, все его pod умирают, а замены не проходят admission.
>
> Защита:
> - Исключить свой namespace и `kube-system` через `namespaceSelector`.
> - Узкие `rules` и `matchConditions`; никогда `*/*`.
> - `timeoutSeconds` 2-5 (default 10, максимум 30).
> - Несколько реплик, PDB, spread, высокий priority.
> - Идемпотентная мутация (возможен повторный вызов).
> - Мониторинг latency, отказов и срока сертификата.
>
> Break-glass работает, потому что webhooks не вызываются на объекты webhook-конфигураций:
>
> ```bash
> kubectl delete validatingwebhookconfiguration my-policy
> ```
>
> Сначала приостановите GitOps self-heal. `objectSelector` — не граница безопасности: labels объекта контролирует пользователь.
>
> **Уточняющий вопрос:** *Где накапливается latency?* Mutating webhooks последовательны, их задержки складываются.

> [!question]- 57. Какова version skew policy и в каком порядке обновлять?
> | Компонент | Допустимо относительно apiserver |
> |---|---|
> | HA apiservers | В пределах 1 minor друг от друга |
> | Controller manager, scheduler | Та же или на 1 старше |
> | Kubelet, kube-proxy | До 3 старше (1.28+), новее никогда |
> | kubectl | ±1 |
>
> Порядок: бэкап, control plane по одной minor, совместимые add-ons (CNI, CSI, CoreDNS, kube-proxy, autoscaler), затем узлы. Add-ons, которые должны уже поддерживать новую версию, особенно admission webhooks, обновляются **до** control plane.
>
> Skew kubelet позволяет сделать несколько шагов control plane и прокатить узлы один раз, хотя маленький skew безопаснее.
>
> Считайте апгрейд control plane необратимым; managed-провайдеры обычно не дают простого downgrade. Узлы и add-ons откатить можно.
>
> Стратегии узлов: surge replacement, blue-green node pools, in-place.
>
> **Уточняющий вопрос:** *Когда blue-green кластеры?* При большом скачке версий или смене архитектуры, когда всё воспроизводимо из кода.

> [!question]- 58. Могут ли HPA и VPA работать вместе? Как VPA применяет изменения?
> Не по одной и той же CPU или memory метрике. VPA меняет request — знаменатель utilization у HPA, и они зацикливаются друг на друге.
>
> Безопасные схемы: HPA по external или custom метрике и VPA по ресурсам; HPA по CPU и VPA только по памяти; VPA `Off` только для рекомендаций.
>
> У VPA есть recommender, updater, выселяющий pod, и admission controller, задающий requests новым. Режимы: `Off`, `Initial`, `Recreate`; `Auto` deprecated в последних релизах VPA, а `InPlaceOrRecreate` использует in-place resize, где возможно; `InPlace` (alpha, VPA 1.7.0) никогда не выселяет.
>
> In-place pod resize идёт через subresource `resize`. Beta в 1.33, GA в 1.35. `resizePolicy` определяет, нужен ли рестарт контейнера; уменьшение памяти требует особой осторожности.
>
> Ловушки: VPA может выселить единственную реплику, а рекомендации без `maxAllowed` могут превысить размер узла и оставить pod в Pending.
>
> **Уточняющий вопрос:** *Что меняет `controlledValues: RequestsOnly`?* Limits остаются, что может изменить QoS-класс.

> [!question]- 59. Overlay или native routing? Какие проблемы с MTU и IP-планом?
> Overlay (VXLAN, Geneve, IPIP) упаковывает пакеты pod в пакеты между узлами: работает поверх любой сети, но даёт overhead и скрывает IP pod от underlay. Native routing (BGP, облачные маршруты, IP из VPC) без инкапсуляции, но сеть должна маршрутизировать адреса pod.
>
> VXLAN стоит около 50 байт, значит при underlay 1500 MTU pod — 1450. Неверный MTU даёт классику: handshake и мелкие запросы проходят, большие передачи висят.
>
> ```bash
> ping -M do -s 1422 <pod-ip>
> ```
>
> Firewall должен пропускать инкапсуляцию: VXLAN — UDP (4789 или 8472), IPIP — IP protocol 4.
>
> IP-план: pod CIDR `/16` с `/24` на узел ограничивает 256 узлами. Диапазоны pod и Service не должны пересекаться с подключёнными сетями. VPC-native CNI могут исчерпать подсети, а лимиты интерфейсов инстанса ограничивают pod на узле; на AWS помогает prefix delegation.
>
> **Уточняющий вопрос:** *Симптом закрытого порта инкапсуляции?* Трафик на одном узле работает, между узлами — нет.

> [!question]- 60. Как рассуждать о стоимости Kubernetes и bin-packing?
> Следите за allocatable, requested и used.
>
> - Allocation efficiency = requests / allocatable (проблема платформы).
> - Request efficiency = usage / requests (проблема команд приложений).
>
> Они перемножаются: 70% × 40% — это лишь 28% реальной эффективности. Счёт идёт за requests, а не за usage.
>
> Рычаги:
> - Rightsizing requests по перцентилям или рекомендациям VPA.
> - Убрать лишние ограничения планирования, особенно required host anti-affinity.
> - Меньше узлов покрупнее — меньше overhead DaemonSet и резерваций, но больше blast radius.
> - Консолидация, scoring `MostAllocated`.
> - Spot с разнообразием типов, PDB и обработкой прерываний; кворумные участники — не на spot.
> - Убирать неиспользуемые PVC, released PV и осиротевшие балансировщики.
>
> Не цельтесь в 100%: rollout и отказы узлов требуют запаса. Повсеместные do-not-evict аннотации молча отключают консолидацию.
>
> **Уточняющий вопрос:** *Почему смотреть requests перед удалением «простаивающих» узлов?* Низкий usage при высоких requests означает, что новые pod повиснут в Pending.

> [!question]- 61. etcd snapshot или Velero? Что должен покрывать DR-план?
> | Способ | Что восстанавливает | Ограничение |
> |---|---|---|
> | etcd snapshot | Всё состояние кластера на момент времени | Только self-managed; без данных томов |
> | Объекты Velero | Выбранные namespace или ресурсы, любой кластер | Сами по себе без данных томов |
> | Velero CSI snapshot | Тома, быстро | Обычно привязан к провайдеру и региону |
> | Velero file backup или data movement | Переносимые данные томов | Медленнее |
> | GitOps | Декларированные манифесты | Без данных и сгенерированных секретов |
>
> При хорошем GitOps пересоздать stateless-сервисы часто быстрее, чем восстанавливать. Чего нет в Git: данные томов, Secrets, созданные операторами, привязки PV.
>
> Вместе с etcd snapshots бэкапьте PKI и конфигурацию ключей шифрования, иначе они бесполезны.
>
> Консистентность приложения требует hooks или, для баз, их собственного бэкапа и point-in-time recovery.
>
> Защитите bucket бэкапов immutability и регулярно проверяйте restore с замером RTO и RPO.
>
> **Уточняющий вопрос:** *Поведение Velero restore по умолчанию для существующих объектов?* Пропускает их.

> [!question]- 62. Как работают стратегии обновления StatefulSet?
> `RollingUpdate` заменяет pod с наибольшего ordinal вниз по одному, дожидаясь Ready и `minReadySeconds`. `OnDelete` обновляет pod, только когда вы его удалите.
>
> ```yaml
> minReadySeconds: 30
> updateStrategy:
>   type: RollingUpdate
>   rollingUpdate: { partition: 2 }
> ```
>
> `partition: 2` обновляет только ordinal 2 и выше — встроенный canary. Удалённый pod ниже partition вернётся со старой ревизией. Уменьшайте значение по шагам, проверяя здоровье приложения.
>
> Известная ловушка: при упорядоченном управлении плохая ревизия застревает, и отката template недостаточно — контроллер ждёт, когда сломанный pod станет Ready. После отката удалите этот pod.
>
> `maxUnavailable` для StatefulSet позволяет параллельные обновления; проверьте статус фичи в вашей версии.
>
> Некоторые операторы баз не используют StatefulSet, чтобы управлять порядком (сначала реплики, primary последним) и удалять произвольных участников.
>
> **Уточняющий вопрос:** *Задаёт ли PDB темп такого rollout?* Нет.

## Сценарии

> [!question]- 63. Pod в Pending с «Insufficient cpu», а узлы загружены по CPU на 20%. Что делать?
> Scheduler считает requests, а не usage, поэтому оба факта совместимы.
>
> 1. Прочитать event: `kubectl describe pod`. Отметить все причины и число узлов.
> 2. Проверить узлы: `kubectl describe node <n>`, «Allocated resources». Requests около allocatable это подтверждают.
> 3. Проверить request самого pod: он может быть больше, чем даст любой узел.
> 4. Проверить autoscaler: логи или events объяснят, почему узел не добавлен (группа на max, limits, нет подходящего типа, квота).
> 5. Помнить про другие ограничения: в сообщении могут быть taints, affinity или зона тома, сужающие выбор.
>
> Решения по приоритету: rightsizing завышенных нагрузок; добавить ёмкость или починить autoscaler; снизить request этого pod, если он раздут; узлы покрупнее, если свободное место фрагментировано.
>
> Профилактика: отслеживать allocation и request efficiency, использовать рекомендации VPA, алертить на Pending дольше нескольких минут.
>
> **Уточняющий вопрос:** *Events нет вообще?* Проверить `schedulerName`, `schedulingGates` и работает ли scheduler.

> [!question]- 64. `kubectl apply` Deployment проходит, а pod не появляются.
> Создание pod — отдельный асинхронный шаг, поэтому смотрите уровнем ниже.
>
> ```bash
> kubectl get deploy,rs -n team-a
> kubectl describe rs -n team-a <rs>
> ```
>
> `DESIRED 3, CURRENT 0` и event `FailedCreate` означают, что apiserver отклоняет pod. Сообщение подскажет причину:
> - `violates PodSecurity`: добавить нужные поля `securityContext`.
> - `exceeded quota` или `must specify requests`: поправить квоту, requests или добавить LimitRange.
> - `admission webhook denied`: прочитать сообщение политики.
> - `failed calling webhook`: webhook лежит или недоступен.
> - ServiceAccount not found: создать его.
>
> Нет ReplicaSet вообще: проверить status Deployment, не на паузе ли он и работает ли controller manager.
>
> Профилактика: режим `warn` у Pod Security, проверки политик на уровне workload, server-side dry run в CI, алерты на unavailable replicas и `FailedCreate`.
>
> **Уточняющий вопрос:** *Почему CD-инструмент показал успех?* Он применил Deployment; ждите health rollout, а не только apply.

> [!question]- 65. Java-сервис после релиза уходит в CrashLoopBackOff без ошибок в логах.
> 1. `kubectl describe pod`: last state, exit code, events.
> 2. Exit 143 или 137 с `Liveness probe failed` — убивает kubelet.
> 3. `OOMKilled` — это уже память: сравните heap плюс off-heap с лимитом.
> 4. Прочитать `kubectl logs --previous`.
>
> Частая история: старт теперь занимает 55 с, а liveness допускает `10 + 10 × 3 = 40 с`. Низкий CPU limit ещё сильнее замедляет прогрев JVM, а `timeoutSeconds: 1` не выдерживает throttling.
>
> Исправление:
> ```yaml
> startupProbe:
>   httpGet: { path: /healthz, port: 8080 }
>   periodSeconds: 10
>   failureThreshold: 30
> ```
>
> Также проверить CPU throttling и поднять или убрать CPU limit.
>
> Профилактика: startup probe для медленно стартующих, liveness только про сам процесс, нагрузочные тесты с production-настройками ресурсов.
>
> **Уточняющий вопрос:** *Exit 0 по кругу?* Команда завершается; образ или command не годятся для долгоживущего сервиса.

> [!question]- 66. Service отдаёт connection refused или таймауты. Как отлаживать?
> Идти по слоям.
>
> ```bash
> kubectl get endpointslices -l kubernetes.io/service-name=api -o wide
> kubectl get pods -l app=api -o wide
> ```
>
> 1. Нет endpoints: несовпадение selector и label или не тот namespace.
> 2. Endpoints not ready: разбирать readiness probe.
> 3. Из debug-контейнера обратиться к **IP pod** и target port. Refused — там никто не слушает: не тот порт или bind на `127.0.0.1`. Timeout — политика или сеть.
> 4. IP pod работает, а ClusterIP нет: проверить `targetPort` и kube-proxy или eBPF на узле клиента.
> 5. ClusterIP работает, а имя нет: DNS.
> 6. Таймауты: NetworkPolicy с обеих сторон, затем тот же узел против разных, облачные firewall, MTU.
>
> На каждом шаге сравнивать со здоровым соседним сервисом.
>
> Профилактика: алерт на ноль ready endpoints, именованные порты, NetworkPolicy в одном review с сервисом.
>
> **Уточняющий вопрос:** *Distroless-образ без shell?* `kubectl debug -it <pod> --image=nicolaka/netshoot --target=app`.

> [!question]- 67. После роста кластера около 1% запросов внезапно занимают на 5 секунд дольше.
> Круглое число вроде 5 с указывает на таймаут; 5 с — default таймаут DNS resolver.
>
> 1. Traces: подтвердить, что время тратится до исходящего соединения, на резолв имени.
> 2. Из debug-контейнера в цикле делать lookup и считать ошибки.
> 3. Проверить CoreDNS: число реплик, CPU, throttling, latency и SERVFAIL. Реплики, рассчитанные на маленький кластер, — частая причина.
> 4. На узле клиента `conntrack -S`: растущий `insert_failed` указывает на UDP race между параллельными A и AAAA.
> 5. Проверить amplification из-за `ndots:5` и лимиты облачного resolver.
>
> Исправления: NodeLocal DNSCache, масштабировать CoreDNS вместе с кластером, убрать его CPU limit, имена с точкой в конце или меньший `ndots`.
>
> Проверка: тот же цикл lookup и p99 latency.
>
> Профилактика: пропорциональное автомасштабирование CoreDNS, алерты на DNS error rate и latency.
>
> **Уточняющий вопрос:** *Поможет ли `single-request-reopen` Alpine-образам?* Нет, musl игнорирует эту glibc-опцию.

> [!question]- 68. Pod выселяются с узла, где requested memory всего 37%.
> Признак — большой разрыв между requests и фактическим потреблением.
>
> 1. `kubectl describe node`: подтвердить `MemoryPressure` и посмотреть requests.
> 2. `kubectl top pods -A --sort-by=memory` по этому узлу.
> 3. Проверить QoS. BestEffort и сильно заниженные requests невидимы для scheduler, и pod продолжают туда садиться.
> 4. Проверить системные демоны: незарезервированная или непринуждаемая память kubelet и runtime съедает запас.
> 5. Если `free` показывает доступную память: kubelet считает **активный** page cache занятым.
>
> Исправления: дать тяжёлым нагрузкам реалистичные requests (и limits), добавить LimitRange, чтобы namespace не мог создавать BestEffort, настроить system и kube reservations, выбрать разумный порог eviction с soft-уровнем.
>
> Schedulable ёмкости станет меньше; катите конфиг узлов постепенно, чтобы не сменить eviction на Pending.
>
> Профилактика: алерт, когда usage сильно превышает requests.
>
> **Уточняющий вопрос:** *Почему добавление узлов не решает?* Новые узлы заполнятся так же неправильно.

> [!question]- 69. Новый stateful pod застрял с volume node affinity conflict или в `ContainerCreating` между зонами.
> Выяснить, в какой зоне том и в каких зонах может работать pod.
>
> ```bash
> kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'
> kubectl get nodes -L topology.kubernetes.io/zone
> kubectl get sc <class> -o jsonpath='{.volumeBindingMode}'
> ```
>
> Привязанный зональный PV — жёсткое ограничение планирования, поэтому pod обычно остаётся Pending, если в зоне нет ёмкости, есть taint или конфликт с affinity или spread. Если pod принудительно посадить на узел, например через `nodeName`, упадёт attach.
>
> Корень часто в `Immediate` binding: зона выбрана до планирования.
>
> Срочно: вернуть ёмкость в зоне тома. Либо, если данных нет, удалить PVC и создать заново с классом `WaitForFirstConsumer`. Если данные есть — snapshot и restore в нужную зону или пересборка реплики средствами приложения.
>
> Профилактика: `WaitForFirstConsumer` по умолчанию и планирование ёмкости по зонам.
>
> **Уточняющий вопрос:** *Исправит ли смена класса существующие тома?* Нет.

> [!question]- 70. Узел умер. Почему StatefulSet pod не заменяется и что делать?
> Kubelet не может подтвердить, что старый pod остановлен. После пометки узла unreachable и toleration 300 с pod показывается как `Terminating`, но StatefulSet не создаст второй pod с той же идентичностью. Это защита от двух писателей в один том.
>
> Deployment замену получает, но с RWO-томом возможен `Multi-Attach error`.
>
> Шаги:
> 1. Выяснить, действительно ли машина выключена (облачная консоль или out-of-band управление).
> 2. Если вернётся — ждать.
> 3. Если точно выключена, поставить out-of-service taint:
>
> ```bash
> kubectl taint node <n> node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
> ```
>
> Это force-удаляет pod и отсоединяет тома. Удаление объекта Node для terminated-инстанса тоже работает. После восстановления узла снять taint.
>
> Никогда не делайте `kubectl delete pod --force`, пока узел может работать: split-brain.
>
> Профилактика: репликация приложения по зонам.
>
> **Уточняющий вопрос:** *Может ли pod переехать в другую зону?* Не с зональным томом.

> [!question]- 71. Нигде не создаются pod; в ошибках «failed calling webhook».
> Webhook с `failurePolicy: Fail` недоступен, а область действия слишком широкая. Возможно, он блокирует собственное восстановление.
>
> 1. Ошибка называет webhook.
> 2. Проверить его Service, EndpointSlices и pod. Если pod не пересоздаются из-за самого webhook — это deadlock.
> 3. Отличить другие причины: просроченный или не тот сертификат (`x509`), закрытый порт со стороны control plane (timeout).
> 4. Break glass: приостановить GitOps sync, затем `failurePolicy: Ignore` или удалить конфигурацию.
>
> ```bash
> kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations
> kubectl delete validatingwebhookconfiguration <name>
> ```
>
> 5. Восстановить webhook, вернуть конфигурацию и проверить, что прошло без контроля.
>
> Профилактика: исключить свой и системные namespace, несколько реплик с PDB и priority, короткий timeout, алерты на сертификат и доступность либо замена на `ValidatingAdmissionPolicy`.
>
> **Уточняющий вопрос:** *Безопасно ли удалять security-политику?* Появляется дыра; зафиксируйте окно и проведите аудит.

> [!question]- 72. API отклоняет записи с «mvcc: database space exceeded».
> etcd достиг backend quota и поднял alarm `NOSPACE`; записи отклоняются.
>
> 1. Подтвердить: `etcdctl alarm list` и `endpoint status -w table`.
> 2. Сначала снять snapshot.
> 3. Найти, что выросло: посчитать ключи по ресурсам. Обычно Events, ReplicaSets, Secrets или взбесившийся custom resource. Остановить писателя.
> 4. Compact до текущей ревизии.
> 5. Defrag по одному участнику, лидер последним.
> 6. `etcdctl alarm disarm`, проверить записи.
>
> ```bash
> etcdctl compact <revision>
> etcdctl defrag --endpoints=https://etcd-2:2379
> etcdctl alarm disarm
> ```
>
> Квоту поднимать только после выяснения причины. Одного compaction мало: квота смотрит на размер файла.
>
> Профилактика: алерт около 80% квоты, следить за числом объектов, ограничить revision history, TTL для завершённых Job.
>
> **Уточняющий вопрос:** *А в managed-кластере?* etcdctl недоступен: остановить писателя, удалить объекты и обратиться к провайдеру.

> [!question]- 73. После ночного batch кластер не уменьшается.
> Сначала спросить у автоскейлера почему, а не гадать.
>
> ```bash
> kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i scale
> kubectl get pdb -A
> ```
>
> Типичные блокеры:
> - PDB с 0 разрешённых прерываний, часто из-за уже нездоровой реплики.
> - Bare pods без контроллера.
> - Pod с local storage, например `emptyDir`.
> - Deployment в `kube-system` без PDB.
> - `safe-to-evict: "false"` или, для Karpenter, `do-not-disrupt`.
> - Requests всё ещё выше порога utilization, даже при низком usage.
> - Affinity, не оставляющая куда переехать; минимальный размер node group.
>
> Исправления: починить нездоровую реплику, оставить запас в PDB, удалить брошенные pod, TTL для Job, пометить pod с восполнимым scratch как safe to evict.
>
> Профилактика: admission-правила против bare pods и PDB с нулём прерываний, алерты на низкую allocation efficiency.
>
> **Уточняющий вопрос:** *Одна реплика с `minAvailable: 1`?* Навсегда пришпиливает узел.

> [!question]- 74. Через несколько недель после успешного апгрейда деплой падает с `no matches for kind`.
> Манифест использует версию API, удалённую апгрейдом. Работающие объекты не пострадали, поэтому никто не замечал до следующего apply.
>
> 1. Прочитать group и version из ошибки и сравнить с `kubectl api-resources`.
> 2. Обновить `apiVersion` и изменившиеся поля. Например, Ingress `networking.k8s.io/v1` требует `pathType` и новую структуру backend.
> 3. Если падает Helm, потому что сохранённый release ссылается на старую версию, исправить плагином `helm-mapkubeapis`.
> 4. Прочесать все репозитории и releases.
>
> ```bash
> pluto detect-files -d ./manifests
> pluto detect-helm -o wide
> kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
> ```
>
> У каждого источника слепые зоны: метрика видит только живые вызовы, скан живых объектов пропускает лежащие файлы.
>
> Профилактика: проверки в CI на одну-две следующие версии и gate перед апгрейдом.
>
> **Уточняющий вопрос:** *Можно просто сделать downgrade?* Для control plane обычно нет; идём вперёд.

> [!question]- 75. Drain узла висит во время maintenance window.
> Найти, что отклоняет или задерживает eviction.
>
> ```bash
> kubectl get pdb -A
> kubectl get pods -A --field-selector spec.nodeName=<node>
> ```
>
> - `Cannot evict pod as it would violate the pod's disruption budget`: разрешённых прерываний ноль.
> - Pod застрял в `Terminating`: долгий grace period, зависший `preStop`, finalizer или проблема unmount.
> - Drain не начинается: DaemonSet pod (`--ignore-daemonsets`), `emptyDir` (`--delete-emptydir-data`), bare pods (`--force`). Поймите потерю данных, прежде чем применять.
>
> При блокировке PDB: починить нездоровые реплики, временно увеличить число реплик, чтобы разрешить одно прерывание, или согласовать изменение budget с владельцем. `--disable-eviction` обходит budgets — крайняя мера, никогда для кворумных систем.
>
> Профилактика: pre-flight проверка PDB с нулём прерываний, budgets через `maxUnavailable`, `unhealthyPodEvictionPolicy: AlwaysAllow`, замещающая ёмкость в нужных зонах.
>
> **Уточняющий вопрос:** *Оценка времени rollout?* Узлы делить на параллелизм, умножить на цикл одного узла.

> [!question]- 76. Namespace застрял в Terminating.
> Namespace controller не может удалить или даже перечислить всё внутри.
>
> ```bash
> kubectl get ns old -o jsonpath='{.status.conditions}'
> kubectl get apiservices | grep False
> ```
>
> Conditions показывают, какой из двух классов:
> 1. **Ошибка discovery**: у aggregated `APIService` нет здорового backend. Восстановить его или удалить APIService, если он действительно заброшен.
> 2. **Оставшиеся объекты с finalizers**: найти их и их контроллер.
>
> ```bash
> kubectl api-resources --verbs=list --namespaced -o name \
>   | xargs -n1 kubectl get -n old --ignore-not-found -o name
> ```
>
> Восстановить контроллер, чтобы он закончил очистку. Если невозможно — вручную очистить внешние ресурсы и затем снять finalizer с этих объектов.
>
> Не force-finalize сам namespace ради скорости: можно оставить сирот в etcd и внешние ресурсы.
>
> Профилактика: удалять custom resources до удаления их operator.
>
> **Уточняющий вопрос:** *Может ли причиной быть webhook?* Да, если он отклоняет или падает на update или delete.

> [!question]- 77. Каждый деплой вызывает короткий всплеск 502.
> 1. Сопоставить ошибки с завершением и стартом pod.
> 2. Ошибки на **старте** — readiness проходит слишком рано. Он должен отражать реальную способность обслуживать.
> 3. Ошибки при **остановке** — гонка удаления endpoints: приложение останавливается раньше, чем балансировщики перестают слать.
> 4. Проверить обработку SIGTERM и получает ли сигнал PID 1.
> 5. Проверить keepalive и idle timeouts между proxy и приложением и deregistration delay внешнего балансировщика.
> 6. Проверить ёмкость: `maxUnavailable` может убирать слишком много сразу.
>
> Исправление:
> ```yaml
> strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
> ```
> плюс `preStop` sleep дольше распространения endpoints, graceful draining и достаточный grace period. Для облачных балансировщиков с IP-таргетами — readiness gates, чтобы новый pod засчитывался, только когда балансировщик видит его healthy.
>
> Профилактика: нагрузочный тест во время rollout в CI или staging с требованием нуля ошибок.
>
> **Уточняющий вопрос:** *Поможет ли PDB?* Нет, он не управляет rollout.

> [!question]- 78. Патч-обновление кворумной БД из 5 участников вызвало аварию, хотя pod обновлялись по одному.
> Контроллер ждёт только Kubernetes readiness. Неглубокий TCP probe объявлял каждого перезапущенного участника Ready до того, как он вернулся и догнал кластер, и следующий останавливался слишком рано. При двух фактически недоступных запаса не осталось, и ещё один сбой лишил кворума.
>
> Немедленно: остановить rollout (поднять `partition` до числа реплик), дать участникам вернуться, проверить состав и здоровье данных. Если застряла плохая ревизия — откатить и удалить зависший pod.
>
> Исправления:
> - Readiness, означающий «догнавший голосующий участник».
> - `minReadySeconds` как выдержка.
> - Rollout по partition с проверками приложения между шагами.
> - PDB `maxUnavailable: 1` для drain (темп rollout он не задаёт).
> - Участники по трём зонам.
> - Рассмотреть зрелый operator, понимающий membership.
>
> Учтите ловушку: если readiness зависит от кворума, для discovery нужен `publishNotReadyAddresses`.
>
> **Уточняющий вопрос:** *Должен ли liveness тоже проверять кворум?* Нет; при сетевом разделении он будет перезапускать здоровых участников.

> [!question]- 79. Спроектируйте DR-тест для stateful namespace.
> Сначала определить RTO и RPO, потом их доказать.
>
> 1. Бэкап: объекты плюс данные томов, скопированные за пределы провайдера хранилища или региона, и консистентный бэкап самой базы.
> 2. Restore в изолированный кластер, location бэкапов — read-only, чтобы он не удалил production-бэкапы.
> 3. Сопоставить StorageClasses, при необходимости использовать отдельный namespace.
> 4. Проверить то, что remapping не переписывает: hostnames в конфигах, аннотации cloud IAM role, hosts в ingress.
> 5. Заблокировать побочные эффекты: восстановленные jobs и consumers не должны ходить в production.
> 6. Проверять на уровне приложения: количество данных, бизнес-инварианты, реальную транзакцию, а не только `Completed`.
> 7. Записать тайминги, закрыть пробелы, повторять по расписанию.
>
> Учесть порядок: CRD и операторы, секреты, хранилище, база, затем приложения.
>
> Ловушки: rate limits перевыпуска сертификатов, container registry в упавшем регионе и hooks, которые на самом деле не делают quiesce. В PostgreSQL `pg_backup_start` и `pg_backup_stop` должны выполняться в одной сессии, поэтому раздельные exec hooks не работают.
>
> **Уточняющий вопрос:** *Restore поверх работающего namespace?* Существующие объекты пропускаются — получается смешанное состояние.

