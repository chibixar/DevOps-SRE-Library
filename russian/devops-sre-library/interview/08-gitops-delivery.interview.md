# Собеседование: GitOps и Delivery

Нажмите на вопрос, чтобы увидеть ответ. Сначала ответьте вслух.

Источник: [`gitops-delivery.md`](../08-gitops-delivery/gitops-delivery.md)

---

## Разминка

> [!question]- 1. Что такое GitOps?
> GitOps — это операционная модель, в которой Git хранит декларативное desired state системы, а автоматический агент непрерывно приводит live-состояние к нему.
>
> Это больше, чем «YAML в Git». Важны четыре свойства:
>
> - **Declarative:** репозиторий описывает конечное состояние, а не шаги к нему.
> - **Versioned and immutable:** каждое изменение — это commit, поэтому есть история, diff и rollback через revert.
> - **Pulled:** агент сам забирает и применяет изменения; CI ничего не пушит в кластер.
> - **Continuously reconciled:** drift обнаруживается и при желании исправляется постоянно, а не только во время deploy.
>
> Это паттерн Kubernetes-контроллера, применённый ко всему набору ресурсов приложения. Если CI запускает `kubectl apply` из Git-репозитория, у вас infrastructure as code с контролем версий, но не GitOps: ручное изменение никто не заметит до следующего запуска pipeline.
>
> **Уточняющий вопрос:** *Нужен ли для GitOps Kubernetes?* — Нет. Там он наиболее зрелый, потому что API декларативный и построен вокруг reconciliation, но модель применима к любой системе, где есть агент, способный довести её до нужного состояния.

> [!question]- 2. В чём разница между push и pull deployment?
> В push CI pipeline подключается к кластеру и запускает `kubectl apply` или `helm upgrade`. В pull агент следит за Git и применяет изменение сам.
>
> | | Push | Pull |
> |---|---|---|
> | Credentials кластера | У CI, вне кластера | У агента |
> | Drift detection | По умолчанию нет | Непрерывный |
> | Компрометация CI | Прямой доступ к кластеру | Ограничена тем, что CI может записать в Git и registry |
> | Новый кластер | Добавить credentials и jobs в CI | Установить или зарегистрировать агента |
>
> В pull-схеме CI только собирает артефакты и предлагает изменение в Git, например новый image tag.
>
> Компромисс: push даёт немедленную синхронную обратную связь в pipeline («deploy упал, job красная»). В pull pipeline заканчивается раньше, чем происходит rollout, поэтому нужны уведомления или шаг, ожидающий статус агента.
>
> **Уточняющий вопрос:** *Pull автоматически безопасен?* — Нет. Если CI может пушить прямо в deployment branch или перезаписать mutable tag, на который уже есть ссылка, скомпрометированный CI всё равно дотянется до production.

> [!question]- 3. Что такое Argo CD Application?
> Это основной custom resource: он связывает **source** (repo, revision, path или Helm chart) с **destination** (кластер и namespace) плюс sync policy.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: Application
> metadata:
>   name: web-app
>   namespace: argocd
> spec:
>   project: default
>   source:
>     repoURL: https://github.com/myorg/k8s-manifests.git
>     targetRevision: main
>     path: apps/web
>   destination:
>     server: https://kubernetes.default.svc
>     namespace: web
>   syncPolicy:
>     automated:
>       prune: true
>       selfHeal: true
> ```
>
> Application controller рендерит source, сравнивает с live-состоянием и сообщает результат. Если задан `automated`, он ещё и применяет разницу. Без него кто-то запускает `argocd app sync`.
>
> `prune` и `selfHeal` по умолчанию выключены, даже когда automated sync включён. Это удивляет тех, кто удалил файл из Git и видит, что ресурс остался в кластере.

> [!question]- 4. Чем sync status отличается от health status?
> Sync status отвечает на вопрос «совпадает ли live-состояние с Git?». Health status — «действительно ли работает то, что запущено?».
>
> - **Sync:** `Synced`, `OutOfSync`, `Unknown`.
> - **Health:** `Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`, `Unknown`.
>
> Они независимы. `Synced` плюс `Degraded` значит, что манифесты применены ровно как написаны, а результат сломан: плохой image, отсутствующий ключ конфигурации, pods в crash loop. `OutOfSync` плюс `Healthy` значит, что приложение работает, но отличается от Git, например после ручного hotfix или нового ещё не применённого commit.
>
> Health вычисляется для каждого типа ресурса. Deployment считается healthy, когда rollout завершён и реплики доступны; он становится `Degraded`, когда превышает `progressDeadlineSeconds`. Для CRD нужен встроенный или собственный Lua health check, иначе они не дают осмысленного health.
>
> **Уточняющий вопрос:** *Должен ли pipeline считать `Synced` успешным deploy?* — Нет. Ждать надо оба статуса, например `argocd app wait web-app --sync --health`.

> [!question]- 5. Что делает `selfHeal: true`?
> Заставляет Argo CD откатывать live-изменения, расходящиеся с Git, а не только сообщать о них.
>
> Без него ручной `kubectl edit` виден как `OutOfSync` и остаётся, пока кто-то не сделает sync или новый commit не запустит automated sync. С ним controller, который watch-ит управляемые ресурсы, запускает sync в течение секунд.
>
> Именно это делает Git постоянно актуальным source of truth, а не исторической записью.
>
> Gotchas:
>
> - Он борется со всем, что легитимно пишет в то же поле: HPA, operator, mutating webhook.
> - Он откатит и ваш аварийный hotfix во время инцидента. В runbook должно быть написано, как поставить на паузу: выключить automated sync на этом Application, починить, закоммитить фикс, включить обратно.
> - Если самим Application управляет parent app или ApplicationSet, родитель может снова включить auto-sync. Меняйте это в Git или останавливайте на нужном уровне.
>
> **Уточняющий вопрос:** *Нужен ли для selfHeal automated sync?* — Да, это настройка внутри `syncPolicy.automated`.

> [!question]- 6. В чём разница между Helm и Kustomize?
> Helm **шаблонизирует**: переменные, условия и циклы порождают YAML. Kustomize **патчит**: вы накладываете структурные изменения поверх обычного валидного YAML.
>
> | | Helm | Kustomize |
> |---|---|---|
> | Базовые файлы | Шаблоны, сами по себе не валидный YAML | Валидный YAML |
> | Packaging | Версионированные charts, repositories, OCI | Нет настоящей модели распространения |
> | Логика | Условия, циклы, функции | Patches, generators, transformers |
> | Встроен в kubectl | Нет | `kubectl apply -k` |
> | Учёт releases | Есть, с rollback | Нет |
>
> Helm — когда распространяете то, что настраивают другие, особенно сторонний софт. Kustomize — для своих сервисов, где окружения отличаются несколькими полями и нужны читаемые diff.
>
> Helm становится нечитаемым, когда chart пытается вынести каждое поле в values. Kustomize становится сложным, когда слоёв patches много и без сборки непонятно, каким будет итоговый объект.
>
> ```bash
> helm template web ./mychart -f values-prod.yaml
> kustomize build overlays/prod/
> ```

> [!question]- 7. Почему нельзя коммитить обычные Kubernetes Secrets в Git и какие есть варианты?
> Base64 — это кодирование, а не шифрование, а Git хранит историю: удалённый позже секрет всё равно можно восстановить. Утёкший секрет нужно ротировать, а не просто удалить.
>
> Три распространённых подхода:
>
> | Подход | Что лежит в Git | Кто расшифровывает или получает |
> |---|---|---|
> | Sealed Secrets | Шифротекст под public key конкретного кластера | Controller в кластере |
> | SOPS | Зашифрованные значения, ключи из KMS, age или PGP | Flux нативно, Argo CD через plugin |
> | External Secrets Operator | Ссылка на путь в secret manager | Operator создаёт Secret |
>
> External Secrets обычно лучший выбор, если secret manager уже есть: ротация в одном месте, и в Git нет ничего чувствительного. SOPS и Sealed Secrets держат всё в Git, что помогает в изолированных средах, но ротация становится commit-ом, а управление ключами — вашей задачей.
>
> Во всех трёх случаях в кластере в итоге появляется обычный Kubernetes Secret, так что RBAC и encryption at rest для etcd всё равно нужны.
>
> **Уточняющий вопрос:** *Секрет закоммитили по ошибке. Что сначала?* — Ротировать. Переписывание истории — вторым.

> [!question]- 8. Как делать rollback в GitOps?
> Предпочтительный способ — `git revert` плохого commit и дать агенту выполнить reconcile. Git остаётся source of truth, а rollback проходит review и виден в аудите.
>
> В Argo CD есть также:
>
> ```bash
> argocd app history web-app
> argocd app rollback web-app <history-id>
> ```
>
> Две оговорки. Rollback **отклоняется, пока включён automated sync**, так что сначала его надо выключить. И он меняет только кластер: в Git остаётся плохая версия, поэтому app показывает `OutOfSync`, а повторное включение auto-sync снова задеплоит проблему.
>
> Во Flux делают revert в Git или временно `flux suspend` для Kustomization, вмешиваются, затем resume.
>
> Ни один способ не отменяет побочные эффекты: миграции базы, уже опубликованные сообщения, уже записанные данные. Для них нужны forward fix или отдельное исправление. Поэтому изменения схемы должны быть обратно совместимы с предыдущей версией приложения.
>
> **Уточняющий вопрос:** *Когда оправдан rollback через UI/CLI?* — Когда Git недоступен или revert заблокирован, а сервис нужно восстановить сейчас, с немедленным последующим исправлением в Git.

## Основы

> [!question]- 9. Почему pull-модель считается более безопасной? Где этот аргумент заканчивается?
> Потому что ни одной внешней системе не нужны постоянные мощные credentials к кластеру. CI-системы запускают сторонние actions и plugins, имеют широкий сетевой доступ и являются частой целью supply-chain атак. В push компрометация CI часто означает компрометацию всех кластеров, куда он деплоит.
>
> В pull CI может изменить только то, куда может писать: Git и registry. При branch protection и обязательном review вредоносное изменение всё ещё должно пройти человека.
>
> Где аргумент заканчивается:
>
> - Bot с прямой записью в deployment branch обходит review.
> - Скомпрометированный CI может опубликовать вредоносный image; если его подхватит image automation или mutable tag, он уедет в прод. Используйте digests, подписи и проверку на admission.
> - Сам агент высокопривилегирован. Argo CD в default-установке может почти всё в кластере, поэтому целью становятся его UI, API, repo credentials и RBAC.
> - Центральный Argo CD хранит credentials всех кластеров, что воссоздаёт концентрацию, которую вы убрали из CI.
> - Кто может смержить в GitOps repo, фактически имеет права на deploy. Права в Git — это права в кластере.
>
> **Уточняющий вопрос:** *Как ограничить агента?* — AppProjects или impersonation service account во Flux, ограниченный RBAC, SSO и никакого default `admin` в ежедневной работе.

> [!question]- 10. Опишите архитектуру Flux.
> Flux v2 — это набор небольших контроллеров, GitOps Toolkit, каждый со своими CRD:
>
> - **source-controller:** `GitRepository`, `OCIRepository`, `HelmRepository`, `Bucket`; забирает источники и формирует артефакты.
> - **kustomize-controller:** `Kustomization`; собирает и применяет.
> - **helm-controller:** `HelmRelease`; выполняет настоящие Helm install и upgrade.
> - **notification-controller:** алерты и входящие webhooks (`Receiver`).
> - **image controllers:** опциональные, сканируют registries и коммитят обновления tag.
>
> ```yaml
> apiVersion: source.toolkit.fluxcd.io/v1
> kind: GitRepository
> metadata:
>   name: web-app-source
> spec:
>   interval: 1m
>   url: https://github.com/myorg/k8s-manifests.git
>   ref:
>     branch: main
> ---
> apiVersion: kustomize.toolkit.fluxcd.io/v1
> kind: Kustomization
> metadata:
>   name: web-app
> spec:
>   interval: 5m
>   sourceRef:
>     kind: GitRepository
>     name: web-app-source
>   path: ./apps/web
>   prune: true
> ```
>
> «Откуда брать» отделено от «что с этим делать», поэтому много Kustomization могут делить один source. `Kustomization` во Flux — не то же самое, что файл `kustomization.yaml`.

> [!question]- 11. Argo CD или Flux: как выбирать?
> Оба хорошо решают одну задачу. Разница архитектурная.
>
> | | Argo CD | Flux |
> |---|---|---|
> | Модель | `Application` объединяет source, destination и policy | Компонуемые CRD для source и apply |
> | UI | Богатый встроенный UI | В первую очередь CLI и CRD; UI — дополнения |
> | Multi-cluster | Обычно центральный инстанс | Обычно агент в каждом кластере |
> | Tenancy | `AppProject` плюс Argo RBAC | Kubernetes RBAC и impersonation service account |
> | Helm | Рендерит через `helm template` | Настоящие Helm releases |
> | Progressive delivery | Argo Rollouts | Flagger |
>
> Argo CD я выберу, когда командам приложений нужна self-service видимость: деревья ресурсов, diff, кнопки sync. Flux — когда platform-команде нужны мелкие строительные блоки, автономность каждого кластера и нативные права Kubernetes.
>
> Разница в Helm практическая: с Argo CD `helm list` ничего не покажет для задеплоенных им приложений, и `helm rollback` недоступен. С HelmRelease во Flux история releases есть.
>
> **Уточняющий вопрос:** *Можно ли использовать оба?* — Да, например Flux для cluster add-ons, а Argo CD для приложений, но они никогда не должны владеть одними и теми же объектами.

> [!question]- 12. Как быстро изменение в Git доходит до кластера?
> Зависит от способа обнаружения: polling interval или webhook.
>
> Argo CD по умолчанию опрашивает Git примерно раз в три минуты (в текущих версиях 120 s плюс jitter; значение — `timeout.reconciliation` в `argocd-cm`). Flux использует `spec.interval` на каждом source и Kustomization.
>
> Для быстрой обратной связи настраивают webhooks: Git-сервер при push вызывает `/api/webhook` у Argo CD или `Receiver` у Flux. Polling оставляют как fallback, потому что webhooks теряются.
>
> Форсировать вручную:
>
> ```bash
> argocd app get web-app --refresh
> flux reconcile kustomization web-app --with-source
> ```
>
> Сокращать interval на сотнях apps — неправильное решение: это нагружает Git-сервер, repo-server и API server и может упереться в rate limits.
>
> **Уточняющий вопрос:** *Изменение смержено, а через десять минут всё ещё не задеплоено?* — Проверить, какую revision инструмент забрал последней. Если старую — проблема в получении: credentials, rate limit, webhook. Если новую — проблема в рендеринге или sync: смотрим conditions и events.

> [!question]- 13. Что такое pruning и чем он опасен?
> Pruning удаляет live-ресурсы, которых больше нет в desired state. `prune: true` в automated policy Argo CD или в Kustomization Flux.
>
> Без pruning удалённые манифесты оставляют orphans, которые продолжают работать, стоят денег и могут всё ещё получать трафик. С pruning ошибка в Git становится реальным удалением: удалённый файл, неверный `path`, сломанный список `resources:`, generator, вернувший меньше ожидаемого. Агент делает ровно то, что ему сказали.
>
> Защита:
>
> - Обязательный review и rendered diff в каждом PR.
> - Защитить критичные объекты: `argocd.argoproj.io/sync-options: Prune=false` или `Delete=false`; во Flux — annotation `kustomize.toolkit.fluxcd.io/prune: disabled`.
> - Argo CD по умолчанию отказывается делать auto-sync приложения в ноль ресурсов (`allowEmpty: false`): это ловит худший случай, но не частичное удаление.
> - `PrunePropagationPolicy` и `PruneLast=true` для управления порядком.
> - Stateful-вещи (PVC, базы, namespaces, CRD) держать в отдельных apps с выключенным pruning.
>
> Удаление CRD удаляет все его custom resources; удаление Namespace удаляет всё, что внутри.

> [!question]- 14. Что такое паттерн app-of-apps?
> Корневой `Application`, в source-директории которого лежат другие манифесты `Application`. Sync корня создаёт дочерние, а каждый дочерний синхронизирует свой workload.
>
> ```text
> gitops-repo/
> ├── root-app.yaml
> ├── apps/                 # дочерние манифесты Application
> │   ├── web.yaml
> │   └── payments.yaml
> └── manifests/            # то, что деплоят дочерние
>     ├── web/{base,overlays}
>     └── payments/{base,overlays}
> ```
>
> Onboarding приложения — это один новый файл в `apps/`. Так же bootstrap-ится новый кластер: применяете root app, и всё остальное следует за ним. Flux делает то же через Kustomization, применяющую другие Kustomization.
>
> Осторожно:
>
> - Кто может писать в `apps/`, может создавать Applications, в том числе в project `default` с любым destination. Ограничьте эту директорию.
> - При `prune` на корне и каскадном finalizer на дочерних удаление дочернего файла удаляет и его workloads.
> - Паттерн статичен: на каждое приложение и кластер нужен свой файл. В масштабе fleet используйте ApplicationSet.
>
> **Уточняющий вопрос:** *Как упорядочить дочерние?* — Sync waves на дочерних Applications; для этого нужно настроить health check для Application, потому что встроенный из Argo CD убрали.

> [!question]- 15. Как изолировать tenants в общей GitOps-инсталляции?
> В Argo CD — через `AppProject`. Он ограничивает, какие source repos, какие destination-кластеры и namespaces и какие виды ресурсов могут использовать Applications этого project.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: AppProject
> metadata:
>   name: team-payments
>   namespace: argocd
> spec:
>   sourceRepos:
>     - https://github.com/myorg/payments-deploy.git
>   destinations:
>     - server: https://kubernetes.default.svc
>       namespace: payments-*
>   clusterResourceWhitelist: []
> ```
>
> Дополните это Argo CD RBAC, привязанным к SSO-группам. Project `default` разрешает всё, поэтому его надо закрыть. Никогда не давайте tenants создавать Applications в namespace `argocd` с project на их выбор.
>
> Во Flux используют Kubernetes RBAC: в Kustomization или HelmRelease каждого tenant задаётся `serviceAccountName`, и controller его impersonate-ит. Также отключают cross-namespace ссылки на sources и задают default service account; иначе контроллеры применяют всё со своими правами cluster-admin.
>
> **Уточняющий вопрос:** *Зачем блокировать cluster-scoped ресурсы?* — ClusterRoleBinding или webhook от одного tenant повышает привилегии над всеми.

> [!question]- 16. Monorepo, репозиторий на приложение или на окружение?
> Это определяет blast radius, контроль доступа и то, как работает promotion, поэтому выбираю по модели ownership.
>
> | | Monorepo | Per app | Per environment |
> |---|---|---|---|
> | Blast radius | Общая base может сломать всё | Одно приложение, все окружения | Все приложения, одно окружение |
> | Консистентность | Легко | Сложно | Легко внутри окружения |
> | Контроль доступа | Правила по путям, CODEOWNERS | Права на repo по командам | Права на repo по окружениям |
> | Promotion | PR между директориями | PR в repo приложения | PR между repos |
>
> Monorepo подходит центральной platform-команде. Repo на приложение — командам, владеющим своей deploy-конфигурацией. Отдельный production repo полезен, когда доступ к prod-манифестам нужно ограничить.
>
> Два правила для всех вариантов. Держите deploy-конфиг отдельно от исходников приложения, чтобы bump tag не перезапускал сборку и права могли различаться. И используйте для окружений директории, а не долгоживущие ветки: env-ветки расходятся, а merge между ними тянет несвязанные изменения.
>
> **Уточняющий вопрос:** *Проблема масштабирования monorepo?* — Repo-server перерендеривает много apps на каждый commit; используйте annotation `manifest-generate-paths`.

> [!question]- 17. Как продвигать release из staging в production в GitOps?
> Собрать один раз, затем переносить **ссылку** на тот же артефакт между окружениями изменениями в Git.
>
> ```yaml
> # overlays/staging/kustomization.yaml
> images:
>   - name: payments-service
>     newTag: v2.4.1
> # overlays/prod/kustomization.yaml
> images:
>   - name: payments-service
>     newTag: v2.3.9   # promotion PR меняет это на v2.4.1
> ```
>
> Ничего не пересобирается. PR — это запись об изменении: что переехало, куда, кто одобрил. Агент деплоит после merge.
>
> Promotion должен быть с gate, а не механическим. Bot, открывающий или мержащий PR, должен сначала проверить, что на staging работает именно эта версия и она healthy: тесты прошли, error rate и latency в норме. Иначе версию, провалившуюся на staging, всё равно можно продвинуть.
>
> Предпочитайте digests (`digest: sha256:...`) вместо tags, чтобы артефакт не мог подмениться.
>
> Следите и за promotion конфигурации: это не только image tag. Новая env var или изменение resources должны ехать вместе с версией, поэтому общие изменения в base вносите осторожно: изменение base бьёт по всем окружениям сразу.

> [!question]- 18. Что внутри Helm chart и как разрешаются values?
> Chart — это `Chart.yaml` (name, version, dependencies), `values.yaml` (значения по умолчанию), `templates/`, опционально `charts/` для зависимостей, `crds/` и `values.schema.json`.
>
> Приоритет values, от низшего к высшему:
>
> 1. `values.yaml` самого chart.
> 2. Values родительского chart, переопределяющие subchart.
> 3. Файлы `-f` по порядку; последний выигрывает.
> 4. `--set`, `--set-string`, `--set-file`.
>
> Maps мержатся вглубь; **списки заменяются целиком**. На этом попадаются те, кто переопределяет один элемент списка `env` и теряет остальные.
>
> ```bash
> helm template web ./mychart -f values-prod.yaml --set image.tag=v2.0.0 --debug
> helm get values web --all      # вычисленные values живого release
> helm diff upgrade web ./mychart -f values-prod.yaml   # plugin
> ```
>
> `--set` удобен, но не оставляет следа в Git, поэтому в GitOps values кладут в файлы.
>
> **Уточняющий вопрос:** *Chart version против appVersion?* — `version` — версия самого chart-пакета; `appVersion` — информационное поле, версия поставляемого приложения.

> [!question]- 19. Как Helm отслеживает releases и что ломается, если это состояние потеряно?
> Каждая revision хранится как Secret в namespace release (`sh.helm.release.v1.<name>.v<N>`) с chart, values и отрендеренным манифестом. Из них читают `helm history` и `helm rollback`.
>
> ```bash
> helm history web -n web
> helm rollback web 3 -n web
> kubectl get secrets -n web -l owner=helm
> ```
>
> Если restore вернул workloads, но не эти Secrets, Helm считает, что release нет. `helm upgrade` падает с "has no deployed releases", а `helm install` — потому что объекты уже существуют.
>
> Варианты исправления: восстановить release Secrets из backup или дать Helm усыновить объекты. Для этого нужны label `app.kubernetes.io/managed-by=Helm` и annotations `meta.helm.sh/release-name` и `meta.helm.sh/release-namespace`; в новых версиях Helm есть ещё `--take-ownership`.
>
> Другая частая проблема состояния — release, застрявший в `pending-upgrade` после убитой CI job. Откатитесь на последнюю deployed revision.
>
> **Уточняющий вопрос:** *Актуально ли это под Argo CD?* — Нет. Argo CD только рендерит charts, release Secrets не создаются.

> [!question]- 20. Как работает Kustomize с bases и overlays?
> Base содержит полные валидные манифесты. Каждый overlay ссылается на base и объявляет только отличия.
>
> ```yaml
> # overlays/prod/kustomization.yaml
> resources:
>   - ../../base
> patches:
>   - path: patch-replicas.yaml
>     target:
>       kind: Deployment
>       name: web
> images:
>   - name: myapp
>     newTag: v2.0.0
> configMapGenerator:
>   - name: web-config
>     literals:
>       - LOG_LEVEL=warn
> ```
>
> Patches бывают strategic merge или JSON 6902. Встроенные transformers задают namespace, labels, images и replicas.
>
> Самая полезная для GitOps функция — `configMapGenerator`: он добавляет к имени хеш содержимого и переписывает ссылки, поэтому изменение конфига автоматически перекатывает Deployment. Без этого pods держат старый конфиг до перезапуска.
>
> Gotcha: `commonLabels` меняет и selectors, а они immutable у Deployments, поэтому добавление к существующему приложению падает. Используйте `labels` с `includeSelectors: false`.
>
> **Уточняющий вопрос:** *Что со старыми ConfigMaps с хешами?* — Их удаляет pruning.

> [!question]- 21. Можно ли сочетать Helm и Kustomize?
> Да. Обычный паттерн — Helm для upstream или платформенного chart, а Kustomize — чтобы пропатчить то, что chart не выносит в values.
>
> Способы:
>
> - `helm template ... > base.yaml` в Git и overlays поверх. Отрендеренный результат можно ревьюить, но при upgrade надо перерендеривать.
> - Поле `helmCharts` в Kustomize, требует `--enable-helm` (в Argo CD — `kustomize.buildOptions`).
> - Flux `HelmRelease` с `postRenderers`: патчит во время настоящей Helm-операции.
>
> Это решает проблему стороннего chart без нужной настройки, без его fork.
>
> Цена — два слоя, о которых надо думать, и patches, которые молча перестают матчиться или ломаются после того, как upgrade chart переименовал объекты. Рендерите в CI и сравнивайте итоговый результат, а не только values.
>
> По умолчанию я бы так не делал: если chart мой, я добавлю value. Родственный вариант в GitOps — паттерн "rendered manifests": CI всё рендерит и коммитит обычный YAML, так что PR показывает ровно то, что будет применено.

> [!question]- 22. Сравните Sealed Secrets, SOPS и External Secrets Operator.
> **Sealed Secrets:** `kubeseal` шифрует public key контроллера кластера. Расшифровать может только этот контроллер. По умолчанию шифротекст привязан ещё и к name и namespace. Просто, но на каждый кластер отдельно, и private keys нужно бэкапить.
>
> **SOPS:** шифрует значения внутри YAML, оставляя ключи читаемыми, поэтому diff остаются осмысленными. Ключи из cloud KMS, age или PGP, у одного файла может быть несколько получателей. Flux расшифровывает нативно; Argo CD нужен plugin, и отрендеренные секреты тогда проходят через его cache.
>
> **External Secrets Operator:** в Git только указатель.
>
> ```yaml
> apiVersion: external-secrets.io/v1
> kind: ExternalSecret
> metadata:
>   name: db-credentials
> spec:
>   refreshInterval: 1h
>   secretStoreRef:
>     name: aws-secrets-manager
>     kind: ClusterSecretStore
>   target:
>     name: db-credentials
>   data:
>     - secretKey: password
>       remoteRef:
>         key: prod/db/password
> ```
>
> Даёт центральную ротацию и аудит, но добавляет runtime-зависимость от secret store. Ограничивайте cloud identity оператора: `ClusterSecretStore`, доступный из любого namespace, позволяет одной команде читать секреты другой.
>
> **Уточняющий вопрос:** *Перезапускает ли ротация pods?* — Нет. Для env vars нужен restart; смонтированные файлы обновляются со временем.

> [!question]- 23. Как progressive delivery вписывается в GitOps?
> Стратегия canary объявляется в Git, а исполняет её controller в кластере. Argo Rollouts заменяет Deployment на `Rollout`; Flagger оборачивает существующий Deployment ресурсом `Canary`.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: Rollout
> metadata:
>   name: web
> spec:
>   strategy:
>     canary:
>       steps:
>         - setWeight: 20
>         - pause: {}          # ждёт ручного promote
> ```
>
> (Selector и pod template опущены.)
>
> Git говорит, *каким должен быть процесс*; controller решает по живым метрикам, *идёт ли он нормально*. CI не нужно сидеть и опрашивать.
>
> Что надо знать:
>
> - Без traffic router веса аппроксимируются соотношением реплик. Для точных процентов нужен mesh или поддерживаемый ingress.
> - Прерванный rollout не меняет Git. В Git всё ещё объявлена плохая версия, её надо revert-нуть.
> - Controller вроде Flagger меняет объекты маршрутизации в runtime; убедитесь, что GitOps-агент не откатывает эти изменения.
>
> ```bash
> kubectl argo rollouts get rollout web
> kubectl argo rollouts promote web
> ```

> [!question]- 24. Что такое three-way diff в Argo CD и что такое server-side diff?
> Простое двустороннее сравнение помечало бы каждое поле, добавленное кластером: status, defaults, инжектированные значения. Поэтому default diff использует три входа: desired state из Git, live state и last-applied конфигурацию из annotation `kubectl.kubernetes.io/last-applied-configuration`.
>
> - Поле, объявленное в Git или ранее применённое и теперь отличающееся, — это drift.
> - Поле, никогда не объявлявшееся, не трогается.
> - Поле, удалённое из Git, но всё ещё живое, обнаруживается, потому что его помнит last-applied.
>
> **Server-side diff** (opt-in, `argocd.argoproj.io/compare-options: ServerSideDiff=true`) делает server-side apply dry run, так что API server сначала применяет defaulting и admission-логику. Это убирает много ложных diff, особенно с CRD и mutating webhooks. Хорошо сочетается с `ServerSideApply=true`, который заодно решает "annotation too long" на больших CRD.
>
> Важное следствие: three-way diff **не** решает конфликт с HPA, если в Git объявлено `replicas`, потому что тогда это поле принадлежит Git. Самое чистое решение — не указывать его в манифесте.

> [!question]- 25. Что такое Crossplane и чем он отличается от Terraform?
> Crossplane представляет облачные ресурсы как Kubernetes custom resources, а контроллеры providers непрерывно сверяют их с cloud API.
>
> ```yaml
> apiVersion: rds.aws.upbound.io/v1beta1
> kind: Instance
> metadata:
>   name: payments-db
> spec:
>   forProvider:
>     region: us-east-1
>     engine: postgres
>     instanceClass: db.r6g.large
>     allocatedStorage: 100
> ```
>
> (Сокращено: credentials и другие обязательные настройки опущены.)
>
> | | Terraform | Crossplane |
> |---|---|---|
> | Выполнение | Эпизодические `plan`/`apply` | Постоянно работающий control loop |
> | State | State file | Объекты в etcd, связанные с внешними ресурсами |
> | Drift | Обнаруживается на следующем plan | Исправляется на следующем reconcile |
> | Preview | Сильный `plan` | Слабый; Git diff не показывает эффект в облаке |
>
> Поскольку это обычные объекты, Argo CD и Flux управляют ими без специальной интеграции.
>
> Компромиссы: у вас появляется критичный control plane, потеря etcd имеет значение, покрытие и поведение providers различаются, а исправление не мгновенно: poll interval часто измеряется минутами. Принуждаются только те поля, которыми вы управляете.

## Глубже

> [!question]- 26. Как Argo CD упорядочивает ресурсы внутри sync?
> По **phase**, затем **sync wave**, затем **kind**, затем name.
>
> Phases: `PreSync`, `Sync`, `PostSync` плюс `SyncFail`. Внутри phase waves идут по возрастанию (по умолчанию 0, отрицательные первыми). Внутри wave действует встроенный порядок kinds, так что namespaces и подобные предпосылки идут первыми.
>
> ```yaml
> metadata:
>   annotations:
>     argocd.argoproj.io/sync-wave: "-1"
> ```
>
> Argo CD применяет wave и ждёт, пока её ресурсы станут healthy, прежде чем начать следующую. Поэтому один объект, который никогда не станет healthy, блокирует всё после него.
>
> Типичное применение: CRD раньше custom resources, operator раньше своих инстансов, конфиг раньше потребителей.
>
> Gotchas:
>
> - Waves упорядочивают только sync одного Application. Между несвязанными Applications они ничего не координируют.
> - Custom resource, чей CRD в том же app, может не пройти dry run; помогает `SkipDryRunOnMissingResource=true`.
> - CRD без health check считается готовым сразу после apply, так что «дождаться» не всегда значит «готово».
>
> Во Flux порядок задаётся через `dependsOn` между Kustomizations или HelmReleases плюс `wait` или `healthChecks`.

> [!question]- 27. Как работают resource hooks? Как запустить миграцию базы?
> Hooks — это манифесты с annotation, запускающиеся на определённой фазе sync. Миграция — это `PreSync` Job:
>
> ```yaml
> apiVersion: batch/v1
> kind: Job
> metadata:
>   name: db-migrate
>   annotations:
>     argocd.argoproj.io/hook: PreSync
>     argocd.argoproj.io/hook-delete-policy: BeforeHookCreation
> spec:
>   backoffLimit: 0
>   template:
>     spec:
>       restartPolicy: Never
>       containers:
>         - name: migrate
>           image: myapp:v2.4.1
> ```
>
> Если она падает, sync падает и новый Deployment не применяется.
>
> Delete policies: `BeforeHookCreation` (по умолчанию) удаляет предыдущий перед созданием следующего и сохраняет логи последнего запуска; `HookSucceeded` чистит после успеха; `HookFailed` — после ошибки.
>
> Моменты дизайна:
>
> - Hooks запускаются при каждом sync, включая self-heal, поэтому миграции должны быть идемпотентными.
> - PreSync выполняется раньше ресурсов фазы Sync, так что нужный Job ConfigMap или Secret может ещё не существовать при первой установке.
> - Миграции должны быть обратно совместимы (expand, затем contract), потому что старые pods работают с новой схемой, а rollback её не откатывает.
> - Selective sync не запускает hooks.
>
> **Уточняющий вопрос:** *Delete hooks?* — `PostDelete`, а в свежих версиях и `PreDelete`, выполняются при удалении Application, а не при prune отдельного ресурса.

> [!question]- 28. Argo CD и HPA постоянно дерутся за replicas. Как решить?
> В Git объявлено `replicas: 3`, HPA масштабирует до 7, Argo CD видит drift и с self-heal возвращает 3, и так по кругу.
>
> **Лучшее решение:** убрать `spec.replicas` из манифеста, чтобы у Argo CD не было мнения. Убирая его из существующего приложения, будьте осторожны: client-side apply, удаляющий ранее применённое поле, может один раз сбросить replicas в default 1. Сначала уберите поле из last-applied annotation или аккуратно используйте server-side apply.
>
> **Альтернатива:** сказать Argo CD игнорировать его.
>
> ```yaml
> spec:
>   ignoreDifferences:
>     - group: apps
>       kind: Deployment
>       jsonPointers:
>         - /spec/replicas
>   syncPolicy:
>     syncOptions:
>       - RespectIgnoreDifferences=true
> ```
>
> Sync option важна. Один `ignoreDifferences` влияет только на diff: sync, вызванный другим изменением, всё равно применит `replicas: 3`. `RespectIgnoreDifferences` сохраняет live-значение во время sync для уже существующих ресурсов.
>
> Для полей, которые пишут контроллеры, есть `managedFieldsManagers`: можно игнорировать всё, чем владеет названный field manager.
>
> **Уточняющий вопрос:** *Та же проблема во Flux?* — Не указывайте поле; server-side apply тогда оставит его HPA.

> [!question]- 29. Что вызывает вечный OutOfSync или sync loop?
> Что-то снова делает desired и live разными сразу после каждого apply.
>
> Частые причины:
>
> - **Недетерминированный рендеринг:** `randAlphaNum`, `now` или chart, генерирующий пароль или сертификат при каждом рендере. `lookup` под `helm template` возвращает пустоту, поэтому логика «сгенерировать, только если нет» генерирует каждый раз.
> - **Mutating webhooks или operators**, инжектирующие sidecars, defaults или labels.
> - **Нормализация API:** `cpu: 1000m` хранится как `1`, пустые списки отбрасываются, неизвестные поля вырезаются по схеме CRD.
> - **Два владельца:** два Applications объявляют один объект.
> - **HPA или другой controller** пишет в объявленное поле.
>
> Диагностика:
>
> ```bash
> argocd app diff web-app
> argocd app manifests web-app > a.yaml       # отрендерить дважды с hard refresh и сравнить
> kubectl get deploy web -o yaml --show-managed-fields
> ```
>
> `managedFields` показывает, кто последним писал каждое поле.
>
> Чините в источнике: сделайте рендеринг детерминированным, пишите значения в канонической форме, попробуйте server-side diff и только потом `ignoreDifferences`, максимально узко. Широкие ignore прячут настоящий drift.

> [!question]- 30. Что делает repo-server и почему его результат может отличаться от локального рендера?
> Repo-server клонирует source и рендерит его: plain YAML, `helm template`, `kustomize build` или plugin. Затем application controller делает diff результата. Отрендеренные манифесты кешируются, ключ в основном по revision и параметрам.
>
> Отличия от вашего ноутбука:
>
> - Другая версия Helm или Kustomize.
> - Другие `Capabilities`: версия Kubernetes и API versions, переданные в рендер.
> - Values-файлы, параметры или release name, заданные в Application.
> - Отсутствующие plugins или переменные окружения.
> - `lookup` в режиме template не имеет доступа к кластеру.
>
> ```bash
> argocd app manifests web-app            # что Argo CD реально отрендерил
> argocd app get web-app --hard-refresh   # обойти manifest cache
> ```
>
> Новый commit обычно получает новый cache key. Устаревание возникает, когда вход меняется, а Git SHA нет: chart, переопубликованный под той же версией, remote Kustomize base на движущейся ветке. Пиньте зависимости.
>
> **Уточняющий вопрос:** *Repo-server тормозит на большом monorepo?* — Добавить replicas, использовать `manifest-generate-paths`, следить за памятью и таймаутами рендера.

> [!question]- 31. Почему в Helm-шаблоне `.Release.Name` не работает внутри `range`?
> Потому что `range` и `with` переназначают точку на текущий элемент. Тогда `.Release` ищет поле в этом элементе. Используйте `$`, который всегда указывает на корневой context.
>
> ```yaml
> {{- range .Values.items }}
> - name: {{ .name }}-{{ $.Release.Name }}
> {{- end }}
> ```
>
> Типичная ошибка — `nil pointer evaluating interface {}.Name` или "can't evaluate field Release in type ...".
>
> Тот же scoping касается named templates: `include "x" .` передаёт текущий scope, поэтому внутри цикла передают `$` или собирают dict:
>
> ```yaml
> {{- include "mychart.item" (dict "root" $ "item" .) | nindent 2 }}
> ```
>
> Pipelines читаются слева направо, каждый результат становится последним аргументом следующей функции:
>
> ```yaml
> name: {{ .Values.name | lower | quote }}
> ```
>
> Связанные gotchas: `default` считает `false` и `0` пустыми, поэтому `.Values.enabled | default true` никогда не будет false. И берите в кавычки значения вроде `"true"` или `"0123"`, иначе YAML изменит их тип.

> [!question]- 32. Объясните whitespace control, `include` против `template` и `nindent`.
> Теги шаблона оставляют окружающие пробелы в выводе, а YAML чувствителен к отступам. `{{-` обрезает пробелы перед тегом, включая перевод строки; `-}}` — после него. Если обрезать лишнее, строки склеятся.
>
> Named templates живут в `_helpers.tpl`:
>
> ```yaml
> {{- define "mychart.labels" -}}
> app.kubernetes.io/name: {{ .Chart.Name }}
> app.kubernetes.io/instance: {{ .Release.Name }}
> {{- end -}}
> ```
>
> ```yaml
> metadata:
>   labels:
>     {{- include "mychart.labels" . | nindent 4 }}
> ```
>
> `template` — это action Go: его вывод нельзя передать в pipe. `include` — функция Helm, возвращающая строку, поэтому её можно отступить или преобразовать. Поэтому предпочитают `include`.
>
> `indent N` добавляет отступ каждой строке; `nindent N` сначала добавляет перевод строки, затем отступ. Под ключом вроде `labels:` нужен `nindent` в сочетании с `{{-`.
>
> Имена шаблонов глобальны для chart и его subcharts, поэтому добавляйте префикс с именем chart, чтобы избежать молчаливых переопределений.
>
> **Уточняющий вопрос:** *Как отладить невалидный YAML?* — `helm template --debug` выводит сломанный результат с номерами строк.

> [!question]- 33. Как работают subcharts и global values?
> Зависимости объявляются в `Chart.yaml`, скачиваются `helm dependency update` и фиксируются в `Chart.lock`.
>
> ```yaml
> # Chart.yaml
> dependencies:
>   - name: postgresql
>     version: "12.x.x"
>     repository: https://charts.bitnami.com/bitnami
>     condition: postgresql.enabled
> ```
>
> ```yaml
> # values.yaml родителя
> global:
>   imageRegistry: myregistry.example.com
> postgresql:
>   enabled: true
>   auth:
>     database: myapp
> ```
>
> Ключи под `postgresql:` становятся корневыми `.Values` subchart, то есть он видит `.Values.auth.database`. Subchart не может читать values родителя. Исключение — `global:`: все charts в дереве видят `.Values.global.*`, но только если их шаблоны это действительно используют.
>
> Gotchas:
>
> - Опечатка в ключе subchart молча игнорируется. Помогает `values.schema.json`.
> - Диапазон версий вроде `12.x.x` без закоммиченного lock даёт невоспроизводимые сборки.
> - Alias меняет ключ, который нужно использовать.
> - База как subchart привязывает её lifecycle к release приложения, в production это обычно нежелательно.

> [!question]- 34. Как ведут себя Helm hooks и CRD?
> Hooks — ресурсы с annotation, запускающиеся в точках lifecycle: `pre-install`, `post-install`, `pre-upgrade`, `post-upgrade`, `pre-rollback`, `post-rollback`, `pre-delete`, `post-delete`, `test`.
>
> ```yaml
> annotations:
>   "helm.sh/hook": pre-upgrade
>   "helm.sh/hook-weight": "-5"
>   "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
> ```
>
> Меньший weight выполняется первым. Helm ждёт завершения hook Jobs. Hook-ресурсы не управляются как часть release, поэтому `helm uninstall` не обязательно их удалит. Default delete policy — `before-hook-creation`: одноимённый hook заменяется при следующем запуске, но последний остаётся, если не добавить `hook-succeeded`.
>
> CRD из директории `crds/` ставятся при первой установке и **никогда не обновляются и не удаляются** Helm. Поэтому upgrade chart оператора может оставить старые CRD. Применяйте CRD отдельно или ведите их как отдельный GitOps app.
>
> Argo CD отображает многие Helm hooks на свои: `pre-install` и `pre-upgrade` становятся `PreSync`. Он не отличает install от upgrade, а rollback hooks не поддерживаются.

> [!question]- 35. Как валидировать изменения Helm и Kustomize в CI?
> Рендерить с настоящими values каждого окружения, затем валидировать и сравнивать результат.
>
> ```bash
> helm lint ./mychart -f values-prod.yaml
> helm template web ./mychart -f values-prod.yaml | kubeconform -strict -summary
> kustomize build overlays/prod | kubeconform -strict -summary
> ```
>
> Каждый слой ловит своё:
>
> - `helm lint`: структура chart и очевидные ошибки шаблонов, только для переданных values.
> - Рендер по окружениям: условия, ломающиеся при одной конкретной комбинации.
> - Валидация по схеме: неверные или неизвестные поля. Для CRD нужны их схемы, иначе они пропускаются или падают.
> - Server-side dry run или `helm template --dry-run=server`: admission и живые API versions; нужен доступ к кластеру.
> - Policy checks (Conftest, Kyverno CLI): правила организации.
> - Rendered diff в комментарии к PR: то, что реально нужно ревьюерам.
>
> Также проверяйте deprecated APIs перед upgrade кластера и покрывайте сложные charts unit-тестами (plugin `helm unittest`).
>
> Успешный lint не доказывает, что production отрендерится правильно. Держите версии инструментов в CI согласованными с теми, что использует GitOps-агент.

> [!question]- 36. Что такое ApplicationSet?
> Controller, генерирующий много Applications из одного template плюс **generator**: list, clusters, Git directories или files, pull requests, SCM provider и комбинаторы вроде matrix и merge.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: ApplicationSet
> metadata:
>   name: web-app-fleet
> spec:
>   goTemplate: true
>   generators:
>     - clusters:
>         selector:
>           matchLabels:
>             env: production
>   template:
>     metadata:
>       name: 'web-app-{{.name}}'
>     spec:
>       project: default
>       source:
>         repoURL: https://github.com/myorg/k8s-manifests.git
>         targetRevision: main
>         path: apps/web
>       destination:
>         server: '{{.server}}'
>         namespace: web
> ```
>
> Новый зарегистрированный кластер с этим label получает приложение автоматически.
>
> Риск — зеркальный: если кластер перестаёт матчиться или generator возвращает меньше элементов, Applications удаляются вместе с их ресурсами. Защита — `preserveResourcesOnDeletion` и политика `applicationsSync`.
>
> **Уточняющий вопрос:** *Почему опасно шаблонизировать `project` из входных данных Git?* — Тот, кто редактирует эти данные, может выбрать более привилегированный project.

> [!question]- 37. Hub-and-spoke или агент в каждом кластере?
> | | Hub-and-spoke | Per cluster |
> |---|---|---|
> | Control planes | Один | N |
> | Видимость | Одно окно | Нужна агрегация |
> | Blast radius сбоя | Reconciliation всего fleet | Один кластер |
> | Credentials | Hub хранит доступ ко всем кластерам | Каждый агент — только свои |
> | Сеть | Hub должен достучаться до каждого API server | Только outbound к Git и registry |
> | Upgrades | Один | N, с version skew |
>
> Отказ hub не останавливает workloads; он останавливает reconciliation и deployments. Больший риск — безопасность и неудачные upgrades: один скомпрометированный hub — это весь fleet.
>
> Агенты на кластер подходят для air-gapped площадок, edge и строгих compliance-границ. Hub — для умеренного числа кластеров в одном trust domain и команд, которым нужен один UI.
>
> Промежуточные варианты: несколько региональных или env-hubs, sharding application controller для большого hub или agent-архитектуры, где spoke сам подключается наружу. Во Flux hub может управлять удалёнными кластерами через `spec.kubeConfig`, хотя обычный стиль — агент на кластер.
>
> Как минимум держите production и non-production в разных control planes.

> [!question]- 38. Что делает Flux image automation и как связаны его ресурсы?
> Он сканирует registry, выбирает tag по policy и **коммитит** изменение в Git.
>
> ```text
> ImageRepository (скан tags) -> ImagePolicy (выбор) -> ImageUpdateAutomation (commit) -> Kustomization (deploy)
> ```
>
> ```yaml
> apiVersion: image.toolkit.fluxcd.io/v1
> kind: ImagePolicy
> metadata:
>   name: payments-service
>   namespace: flux-system
> spec:
>   imageRepositoryRef:
>     name: payments-service
>   policy:
>     semver:
>       range: '>=2.3.0 <2.4.0'
> ```
>
> В манифесте стоит маркер, какое поле переписывать:
>
> ```yaml
> image: registry.example.com/payments-service:2.3.1 # {"$imagepolicy": "flux-system:payments-service"}
> ```
>
> (Старые релизы используют API `v1beta1`/`v1beta2`; текущие отдают `v1`.)
>
> Эти контроллеры опциональны. Отличие от остального GitOps в том, что появляется автономный писатель в Git. Если он пушит в deployed branch, то публикация image — это и есть deploy, без review.
>
> **Уточняющий вопрос:** *Аналог в Argo CD?* — Argo CD Image Updater, отдельный проект.

> [!question]- 39. Как сделать image automation безопасной?
> Ограничить, что может быть выбрано, и добавить точку review перед deployed branch.
>
> 1. **Сузить policy.** `>=2.3.0 <2.4.0` разрешает только patch releases. Никогда не используйте для production «последний по имени».
> 2. **Пушить в side branch** и открывать PR:
>
> ```yaml
> git:
>   checkout:
>     ref:
>       branch: main
>   push:
>     branch: flux-image-updates
> ```
>
> Flux сам PR не создаёт; это делает небольшая CI job. Merge может быть автоматическим только после прохождения проверок.
>
> 3. **Защитить `main`**, чтобы bot не мог пушить напрямую, и ограничить его права на запись.
> 4. **Защитить registry:** immutable tags, ограниченные права на push, проверка подписей на admission.
> 5. **Уровни окружений:** auto-commit в staging; production — через promotion PR.
>
> Ловушка закреплённого диапазона — устаревание. Когда вы перешли на 2.4 и забыли расширить range, исправления из 2.4.x, включая security fixes, молча игнорируются. Относитесь к range как к pin зависимости с владельцем и алертите, когда вне него есть более новые tags.
>
> Учтите также, что semver pre-release или криво отформатированный tag могут молча пропускаться; проверяйте выбранный tag в status policy.

> [!question]- 40. Как canary analysis решает, pass или fail?
> Controller запускает запросы метрик с интервалом и проверяет условия. Если неудачных измерений больше допустимого, анализ провален и rollout прерывается.
>
> ```yaml
> apiVersion: argoproj.io/v1alpha1
> kind: AnalysisTemplate
> metadata:
>   name: error-rate-check
> spec:
>   args:
>     - name: service-name
>   metrics:
>     - name: error-rate
>       interval: 1m
>       count: 5
>       failureLimit: 1
>       successCondition: len(result) > 0 && result[0] <= 0.02
>       provider:
>         prometheus:
>           address: http://prometheus.monitoring:9090
>           query: |
>             sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary",status=~"5.."}[2m]))
>             /
>             sum(rate(http_requests_total{service="{{args.service-name}}",revision="canary"}[2m]))
> ```
>
> `failureLimit` — это число **допустимых** неудач: при 1 прерывает второе неудачное измерение. По умолчанию 0.
>
> Также: label canary должен реально существовать в метриках; пустые результаты и `NaN` (нулевой трафик) надо обрабатывать осознанно; `inconclusiveLimit` относится к неоднозначным результатам. Проверяйте ещё latency и бизнес-сигналы и сравнивайте со stable-версией, а не только с фиксированным порогом.

> [!question]- 41. Почему canary analysis ненадёжен на сервисах с малым трафиком и что делать?
> Потому что надёжность зависит от **числа запросов в выборке**, а не от процента трафика.
>
> Возьмём 200 запросов в минуту и 5% canary: 10 в минуту, около 20 за двухминутное окно. При истинном error rate 1% и пороге 2% одна ошибка даёт 5% и проваливает проверку. Вероятность хотя бы одной ошибки — около 18% на измерение. Бывает и обратное: сломанная версия может случайно выглядеть чистой.
>
> Варианты:
>
> - Более длинные окна запроса: больше выборка, медленнее обнаружение.
> - Больший вес canary: больше выборка, больше затронутых пользователей.
> - Требовать минимальное число запросов перед вердиктом, заложив это в query или условие; иначе возвращать inconclusive.
> - Допускать несколько неудачных измерений (`failureLimit`; `consecutiveErrorLimit` — для ошибок provider, а не плохих результатов).
> - Добавить synthetic-трафик или smoke-тесты.
> - Если трафика слишком мало, не притворяться: blue-green с тестами и ручным promotion.
>
> Время обнаружения — это примерно число нужных измерений, умноженное на interval, плюс задержка метрик. Копировать один AnalysisTemplate между сервисами с очень разным трафиком — классическая ошибка.
>
> **Уточняющий вопрос:** *Зачем сравнивать с baseline?* — Это вычитает фоновый шум, влияющий на обе версии.

> [!question]- 42. Что такое Crossplane compositions и что меняется при pruning инфраструктуры?
> Platform-команда определяет собственный API через `CompositeResourceDefinition`, а `Composition` разворачивает каждый инстанс в реальные ресурсы: база, security group, шифрование, backups, tags. Команды приложений пишут несколько строк:
>
> ```yaml
> apiVersion: platform.example.com/v1alpha1
> kind: Database
> metadata:
>   name: payments-db
>   namespace: payments
> spec:
>   parameters:
>     storageGB: 100
>     tier: large
> ```
>
> Это похоже на Terraform module, но это живой API с RBAC и discovery.
>
> Версия важна: в Crossplane v1 такой объект — *claim*; v2 делает composite resources namespaced и убирает для них claims. Compositions теперь используют pipeline из functions; старый встроенный режим patch-and-transform в v2 удалён.
>
> Ставки у pruning выше: удаление этого файла может удалить настоящую базу. Защита:
>
> - На managed resources `deletionPolicy: Orphan` (v1) или `managementPolicies` без `Delete`.
> - `Prune=false` на объекте в Argo CD.
> - Deletion protection на стороне облака и проверенные backups.
>
> **Уточняющий вопрос:** *Достаточно ли backup retention в claim?* — Нет. Важны deletion protection и независимые snapshots.

## Сценарии

> [!question]- 43. После release приложение Synced, но Degraded. Что делаете?
> Synced значит, что Git применён корректно, поэтому отлаживаю workload, а не GitOps sync.
>
> 1. Найти падающий ресурс:
>
> ```bash
> argocd app get web-app
> ```
>
> 2. Изучить его:
>
> ```bash
> kubectl -n web rollout status deploy/web
> kubectl -n web get pods
> kubectl -n web describe pod <pod>
> kubectl -n web logs <pod> --previous
> ```
>
> 3. Прочитать сигнал:
>    - `ImagePullBackOff`: неверный tag, авторизация в registry.
>    - `CrashLoopBackOff`: ошибка приложения, отсутствует ключ конфига или секрета.
>    - `CreateContainerConfigError`: нет указанного ConfigMap или Secret.
>    - `Pending`: ресурсы, affinity, PVC.
>    - Running, но не ready: readiness probe или зависимость.
>
> 4. Смягчить: проверить, обслуживают ли старые pods трафик (rolling update обычно это гарантирует). Затем `git revert` release-коммита.
> 5. Предотвратить: rendered diff в PR, проверка конфига при старте, progressive rollout с анализом, алерты на Degraded.
>
> Не чинить через `kubectl edit`: self-heal откатит это, или в Git останется неправильное состояние.

> [!question]- 44. Sync уже 30 минут висит в Progressing. Как диагностировать?
> Агрегированный статус не говорит, какой объект блокирует, поэтому смотрю по каждому ресурсу.
>
> ```bash
> argocd app get web-app                 # сообщение операции, sync и health по ресурсам, hooks
> argocd app resources web-app           # список ресурсов
> kubectl get events -n web --sort-by=.lastTimestamp
> ```
>
> Сообщение операции часто называет, чего она ждёт.
>
> Обычные причины:
>
> - **Unhealthy ресурс:** Deployment в crash loop, pod в `Pending`, несвязанный PVC, Ingress или LoadBalancer, так и не получивший адрес.
> - **Заблокированная wave:** ранняя wave не становится healthy, и поздние объекты не создаются. Подвох — циклическая зависимость: wave 0 нужно что-то из wave 1.
> - **Hook:** висящая PreSync Job или hook, застрявший на finalizer.
> - **Custom health check**, никогда не возвращающий healthy.
> - **Admission webhook** недоступен.
>
> Затем `argocd app terminate-op web-app`, исправить причину в Git и сделать sync снова. Без terminate текущая операция продолжит использовать старую revision.
>
> Профилактика: `activeDeadlineSeconds` на hook Jobs, разумные progress deadlines и алерты на долгие sync-операции.

> [!question]- 45. Кто-то удалил директорию из Git, и production-ресурсы удалились. Что дальше?
> Сначала остановить дальнейший ущерб, потом восстановить, потом понять, почему это было возможно.
>
> 1. **Заморозить:** выключить automated sync или `flux suspend` для затронутых объектов, включая родителей, которые включат его обратно.
> 2. **Масштаб:** что удалено? Смотрю смерженный diff, events и логи контроллера. Разделяю stateless и stateful.
> 3. **Восстановить stateless:** `git revert`, затем sync. Для namespaces и CRD важен порядок.
> 4. **Восстановить данные:** PVC, базы и custom resources, удалённые вместе с CRD, из Git не вернутся. Проверяю reclaim policy томов, snapshots, Velero и backups баз. Секреты, сгенерированные в кластере, возможно, придётся создать заново.
> 5. **Застрявшие объекты:** finalizers могут оставить что-то в `Terminating`.
>
> Профилактика:
>
> - `Prune=false` / `Delete=false` на namespaces, CRD, PVC; stateful-ресурсы в отдельных apps.
> - `preserveResourcesOnDeletion` на ApplicationSets.
> - CODEOWNERS и обязательный review для этих путей.
> - CI, который рендерит до и после и падает или помечает удалённые объекты.
> - Reclaim policy Retain и проверенные восстановления.
>
> Агент вёл себя правильно. Пробел в том, что разрушительный diff смог смержиться, и никто не увидел, что он разрушительный.

> [!question]- 46. Staging внезапно запустил production image и конфиг, хотя staging никто не менял. Как выяснить почему?
> Что-то ещё пишет в staging namespace.
>
> 1. Спросить у объекта, кто им владеет:
>
> ```bash
> kubectl -n payments get deploy payments -o yaml --show-managed-fields
> ```
>
> Tracking annotation или instance label Argo CD называет Application.
>
> 2. Искать пересечения:
>
> ```bash
> argocd app list
> argocd app get payments-legacy     # path, destination, ресурсы
> ```
>
> Argo CD выдаёт `SharedResourceWarning`, когда два apps претендуют на один объект.
>
> 3. Сопоставить: `git log -- manifests/payments/` с историей обоих apps. Production promotion commit, совпадающий по времени с изменением в staging, — это доказательство.
>
> Типичная причина — забытый Application, чей `path` указывает на родительскую директорию с `recurse: true`, или скопированный destination или ссылка на overlay.
>
> 4. Исправление: выключить его auto-sync, затем удалить **без cascade** (`argocd app delete payments-legacy --cascade=false`), чтобы он не удалил объекты, принадлежащие правильному app. Повторно синхронизировать правильный app.
> 5. Профилактика: указывать на leaf overlays, ограничить destinations через AppProject, разные кластеры или namespaces для окружений, `FailOnSharedResource=true` и CI, отклоняющий пересекающееся владение.

> [!question]- 47. Canary сначала проходил, а потом автоматически откатился. Product спрашивает: «Теперь всё в порядке?» Что отвечаете?
> «Новый трафик снова идёт на старую версию. Это ещё не значит, что последствия устранены».
>
> 1. Подтвердить состояние:
>
> ```bash
> kubectl argo rollouts get rollout checkout
> kubectl get analysisrun -n checkout
> ```
>
> Rollout показывает `Degraded`, обслуживает stable. Проверить, что router действительно шлёт в canary ноль и error rate восстановился.
>
> 2. Прочитать причину провала: какая метрика, какие измерения. Баг, проявляющийся под накопленной нагрузкой, например исчерпание connection pool, может пройти ранние измерения и упасть позже.
> 3. Оценить impact: запросы, попавшие в canary за окно, ошибки, затронутые пользователи.
> 4. Проверить побочные эффекты: частичные записи, дублированные или потерянные сообщения, платежи в промежуточных состояниях, изменения схемы или cache в новом формате. Rollback откатывает только маршрутизацию.
> 5. Исправить Git: revert версии, иначе desired state всё ещё говорит «задеплой плохую».
> 6. Дальше: исправление данных или reconciliation job, тест на баг и тюнинг анализа, если обнаружение было медленным.
>
> И прежде чем винить код, убедиться, что rollback не был false positive.

> [!question]- 48. Один commit сломал приложение сразу во всех 40 production-кластерах. Что случилось и как это предотвратить?
> Один ApplicationSet или общая base развернули один commit на все кластеры, с automated sync и без gate.
>
> **Сейчас:** revert commit, убедиться, что кластеры его подхватили (webhook или refresh), проверить отставших. Если crash loop вызван ключом конфига, rolling update мог сохранить старые pods; проверьте, прежде чем считать это полным outage.
>
> **Профилактика, слоями:**
>
> - **Волны кластеров:** canary, затем небольшая группа, затем остальные.
>
> ```yaml
> strategy:
>   type: RollingSync
>   rollingSync:
>     steps:
>       - matchExpressions:
>           - {key: wave, operator: In, values: [canary]}
>       - matchExpressions:
>           - {key: wave, operator: In, values: [production]}
>         maxUpdate: 25%
> ```
>
> RollingSync (progressive syncs, во многих версиях их надо явно включить) матчит labels сгенерированных Applications и ждёт, пока каждый шаг станет Healthy, прежде чем продолжить. Sync он запускает сам вместо auto-sync отдельных apps.
>
> - Argo health грубый: добавьте Rollouts с анализом метрик внутри каждого кластера или внешний promotion gate с временем выдержки.
> - Альтернатива: пинить `targetRevision` на каждую волну и продвигать через PR.
> - Проверять конфиг при старте в CI.

> [!question]- 49. Staging-кластер сразу после создания получил все production workloads. Почему?
> Его зарегистрировали с label, который выбирает cluster generator, например `env: production`. ApplicationSet полностью доверяет inventory, поэтому регистрация **и есть** решение о deploy. Обычная причина — скопированный bootstrap-скрипт или шаблон с production по умолчанию.
>
> Шаги:
>
> 1. Сначала оценить вред: workloads работают с production-конфигом. Читают ли они production-очереди, запускают cron jobs, вызывают платёжных провайдеров, пишут в production-базы?
> 2. Остановить в источнике: масштабировать вниз или заблокировать опасных потребителей, затем исправить label кластера.
> 3. Помнить, что снятие label заставит ApplicationSet удалить эти Applications и по умолчанию их ресурсы. Здесь это, вероятно, нужно, но решайте осознанно.
> 4. Ротировать production-секреты, оказавшиеся в non-production кластере.
>
> Профилактика:
>
> - Никакого окружения по умолчанию; регистрация падает без явного значения.
> - Регистрация кластеров объявлена в Git и проходит review.
> - AppProjects, ограничивающие prod apps известными prod destinations.
> - Отдельные control planes и доступ к secret store для production, чтобы неверно помеченный кластер не мог читать prod-секреты.

> [!question]- 50. Во время инцидента нужно срочно что-то изменить в production, а self-heal откатывает. Что делать?
> Сначала спросить, может ли Git быть достаточно быстрым. Срочный PR с одним approver — обычно пара минут, и всё остаётся согласованным. Это мой вариант по умолчанию.
>
> Если не может, осознанно поставить reconciliation на паузу:
>
> ```bash
> argocd app set web-app --sync-policy none
> flux suspend kustomization web-app
> ```
>
> Затем:
>
> 1. Объявить об этом в канале инцидента.
> 2. Внести изменение и проверить.
> 3. Сразу внести то же изменение в Git.
> 4. Включить обратно и убедиться, что diff пустой.
>
> ```bash
> argocd app diff web-app
> argocd app set web-app --sync-policy automated --self-heal --auto-prune
> flux resume kustomization web-app
> ```
>
> Подводные камни: parent app или ApplicationSet может вернуть sync policy; во Flux родительская Kustomization может снять suspend с дочерней. Забытая пауза означает, что следующие merge молча не деплоятся, поэтому алертите на suspended или manual-sync production apps.
>
> Профилактика — письменная break-glass процедура с правами и ограничением по времени, а не импровизация в 3 часа ночи.

> [!question]- 51. Кластер пересобрали из Git, но секреты не расшифровываются. Что случилось?
> В случае Sealed Secrets новый controller сгенерировал новую пару ключей. Всё в Git зашифровано под старый public key и не расшифровывается.
>
> Проверка:
>
> ```bash
> kubectl get sealedsecrets -A
> kubectl logs -n kube-system deploy/sealed-secrets-controller
> ```
>
> В логах "no key could decrypt secret".
>
> Восстановление:
>
> - Если старые ключи забэкаплены, восстановить **все** key Secrets (controller периодически создаёт новые и хранит старые) и перезапустить controller.
> - Если нет, шифротекст бесполезен. Пересобрать из настоящих источников или ротировать credentials, затем запечатать заново.
>
> ```bash
> kubectl get secret -n kube-system -l sealedsecrets.bitnami.com/sealed-secrets-key -o yaml > keys.yaml
> ```
>
> Этот файл крайне чувствителен: зашифрованное offline-хранилище, никогда не Git.
>
> Урок: «всё в Git» — это не DR-план. Перечислите, что живёт вне Git: ключи расшифровки, repo credentials, состояние Helm releases, данные, регистрации кластеров. Репетируйте пересборку. То же относится к потерянному SOPS age key; ключи в KMS снижают этот риск, если сохранились сам ключ и его grants.

> [!question]- 52. Спроектируйте GitOps delivery для 20 сервисов, трёх окружений и нескольких кластеров.
> Я бы начал с самой простой структуры, в которой production отделён и удобен для review.
>
> - **Репозитории:** код приложений в repos сервисов; один deployment repo с `apps/<service>/base` и `overlays/{dev,staging,prod}`; platform add-ons в другом.
> - **CI:** собрать один раз, просканировать, подписать, запушить; затем открыть PR с новым digest. Никаких credentials кластера.
> - **CD:** Argo CD или Flux; отдельный control plane для production. Applications генерируются из директорий и inventory кластеров.
> - **Promotion:** dev мержится автоматически; staging — после тестов; production требует approval плюс доказательство, что staging healthy.
> - **Rollout:** canary с анализом для критичных сервисов, rolling update для остальных; кластеры волнами.
> - **Secrets:** External Secrets с отдельными identities на окружение.
> - **Guardrails:** branch protection, CODEOWNERS, AppProjects, rendered diff, проверки схем и policy, защита от pruning для stateful-объектов.
> - **Эксплуатация:** webhooks с polling как fallback, уведомления, алерты на OutOfSync, Degraded и suspended apps, задокументированный break-glass.
> - **DR:** bootstrap из Git, ключи и регистрации забэкаплены.
>
> Сначала я спросил бы про ownership команд, compliance-разделение и частоту релизов, потому что они меняют выбор репозиториев и топологии.
