# Deep Dive: Crossplane and Infrastructure as Data

## Переосмысление: Infrastructure as Data vs Infrastructure as Code

**Модель Terraform — это «Infrastructure as Code»** (см. `04-terraform-terragrunt` по механике Terraform/Terragrunt в деталях):

- **Описание** — декларативный язык конфигурации (HCL) описывает желаемое состояние.
- **Выполнение** — отдельный, управляемый CLI процесс (`plan`/`apply`) вычисляет diff относительно файла состояния и императивно выполняет изменения против API облачного провайдера, запускаемый по требованию или из CI-пайплайна.
- **Внешность** — и файл состояния, и выполнение внешние по отношению к любой работающей системе; ничто не согласовывается непрерывно.
- **Drift** — если кто-то меняет ресурс внеполосно, Terraform не замечает это, пока кто-то не запустит `plan` в следующий раз.

**Модель Crossplane — это «Infrastructure as Data»** — ресурсы облачной инфраструктуры (инстанс RDS, S3-бакет, VPC) представлены как **кастомные ресурсы Kubernetes**:

- **Хранение** — обычные объекты Kubernetes, хранимые в etcd, как любой Pod или Deployment.
- **Согласование** — непрерывно наблюдается и согласовывается контроллером, работающим внутри кластера, использующим тот же самый паттерн цикла согласования, который управляет каждым нативным контроллером Kubernetes (см. `06-kubernetes`).
- **Нет шага apply, нет внешнего состояния** — нет отдельного шага «запустить apply» и отдельного файла состояния вне собственного etcd кластера; живой объект Kubernetes *и есть* состояние.
- **Drift** — исправляется непрерывно и автоматически, так же как контроллер Deployment непрерывно исправляет drift количества подов.

```yaml
apiVersion: rds.aws.upbound.io/v1beta1
kind: Instance
metadata:
  name: payments-db
spec:
  forProvider:
    region: us-east-1
    engine: postgres
    engineVersion: "17.12"
    instanceClass: db.r6g.large
    allocatedStorage: 100
  writeConnectionSecretToRef:
    name: payments-db-conn
    namespace: payments
```

Применение этого YAML через `kubectl apply` (или, что более типично в GitOps-настройке, через согласование ArgoCD/Flux из Git):

1. Контроллер AWS-провайдера Crossplane вызывает API AWS RDS, чтобы создать фактический инстанс RDS — реальный, тарифицируемый, внешний облачный ресурс.
2. Контроллер непрерывно наблюдает как за spec объекта Kubernetes, так и за живым состоянием фактического инстанса RDS.
3. Drift исправляется — кто-то вручную изменивший размер инстанса через консоль AWS, получает откат при следующем согласовании, так же как `selfHeal` ArgoCD откатывает drift от ручного `kubectl edit`.

**Почему это важно** — это самое важное концептуальное различие, которое стоит уметь точно сформулировать:

| Инструмент | Согласование | Аналогия |
|---|---|---|
| Terraform | *Эпизодическое* — запускается человеком/пайплайном через `apply` | Проверка здоровья на основе cron-job — проверяет периодически |
| Crossplane | *Непрерывное* — цикл контроллера, всегда работающий, всегда сравнивающий желаемое с фактическим | Liveness-проба Kubernetes — постоянная, всегда включённая гарантия |

---

## Composite Resources (XR): построение абстракции платформы

Сырой ресурс `Instance` (выше) всё ещё напрямую раскрывает полную специфичную для провайдера поверхность API (каждый параметр RDS) тому, кто пишет YAML.

- **Нормально для** — платформенной команды.
- **Слишком много для** — команды приложения, которой просто нужна «база данных», без необходимости знать или решать каждый нижележащий параметр RDS.
- **Ответ Crossplane** — механизм **Composite Resource** (XR) позволяет платформенной команде определить более высокоуровневую, кастомную абстракцию, которая *разворачивается* в специфичные для провайдера ресурсы под ней.

> **Версия:** XRD и claim ниже используют `apiextensions.crossplane.io/v1`, который Crossplane v2 всё ещё обслуживает как legacy cluster-scoped XR с claim. Новые XRD `apiextensions.crossplane.io/v2` по умолчанию namespaced и не имеют claim: команда приложения создаёт сам composite resource. Также в v2 удалён встроенный patch-and-transform, поэтому Composition ниже — это пайплайн функций.

```yaml
# CompositeResourceDefinition (XRD): определяет схему абстракции, обращённой к платформе
apiVersion: apiextensions.crossplane.io/v1
kind: CompositeResourceDefinition
metadata:
  name: xdatabases.platform.example.com
spec:
  group: platform.example.com
  names:
    kind: XDatabase
    plural: xdatabases
  claimNames:
    kind: Database
    plural: databases
  versions:
    - name: v1alpha1
      served: true
      referenceable: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                parameters:
                  type: object
                  properties:
                    storageGB:
                      type: integer
                    tier:
                      type: string
                      enum: [small, medium, large]
```

```yaml
# Composition: фактическая логика развёртывания — одна claim XDatabase становится
# инстансом RDS плюс Secret плюс security group, как единое целое
apiVersion: apiextensions.crossplane.io/v1
kind: Composition
metadata:
  name: xdatabases-aws
spec:
  compositeTypeRef:
    apiVersion: platform.example.com/v1alpha1
    kind: XDatabase
  mode: Pipeline
  pipeline:
    - step: patch-and-transform
      functionRef:
        name: function-patch-and-transform
      input:
        apiVersion: pt.fn.crossplane.io/v1beta1
        kind: Resources
        resources:
          - name: rds-instance
            base:
              apiVersion: rds.aws.upbound.io/v1beta1
              kind: Instance
              spec:
                forProvider:
                  region: us-east-1
                  instanceClass: db.r6g.large
                  engine: postgres
                  engineVersion: "17.12"
            patches:
              - type: FromCompositeFieldPath
                fromFieldPath: spec.parameters.storageGB
                toFieldPath: spec.forProvider.allocatedStorage
          - name: security-group
            base:
              apiVersion: ec2.aws.upbound.io/v1beta1
              kind: SecurityGroup
              # ... правила security group, соответствующим образом ограниченные для базы данных
```

```yaml
# Что фактически пишет команда приложения — Claim, скрывающий всё вышеперечисленное
apiVersion: platform.example.com/v1alpha1
kind: Database
metadata:
  name: payments-db
  namespace: payments
spec:
  parameters:
    storageGB: 100
    tier: large
```

```text
Claim Database (команда приложения, несколько строк)
        │
        ▼  Composition (платформенная команда)
  ┌─────────────┬────────────────┬──────────────────────────────────────────┐
  Инстанс RDS   Security group   платформенные значения по умолчанию (шифрование, бэкапы, теги)
```

Команда приложения коммитит короткий claim `Database`; `Composition`, написанный платформенной командой, разворачивает его в инстанс RDS, security group и всё остальное, что платформенная команда решила, что нужно каждой базе данных (настройки шифрования в покое, стандартное окно резервного копирования, обязательные теги для распределения затрат).

Ничего из этого не нужно знать, решать или рисковать неправильно настроить команде приложения, поскольку автор абстракции полностью контролирует эту поверхность.

**Почему это важно** — концептуально то же самое ценностное предложение, что и у хорошо спроектированного модуля Terraform (скрыть сложность провайдера за меньшим, предопределённым интерфейсом — см. паттерны проектирования модулей в `04-terraform-terragrunt`), но реализованное как живой, непрерывно согласуемый тип API Kubernetes, а не как вызов модуля во время генерации кода. Это означает, что сама абстракция:

- **Обнаруживаема** — через `kubectl get databases`.
- **Имеет применимый к ней нативный Kubernetes RBAC** — кто может создать claim `Database` — это стандартное правило Kubernetes RBAC, а не отдельная система разрешений Terraform Cloud/Enterprise.
- **Участвует в GitOps** — то же GitOps-согласование, что и всё остальное в кластере.

---

## Как это пересекается с GitOps: ресурсы Crossplane — это просто объекты Kubernetes

Поскольку каждый ресурс Crossplane — `Instance`, `XDatabase`, claim'ы `Database` — является обычным кастомным ресурсом Kubernetes, ArgoCD и Flux требуют **нулевой специальной интеграции** для управления ими. Claim `Database`, закоммиченный в репозиторий GitOps, согласовывается ArgoCD в точности как Deployment или ConfigMap, подчиняясь:

- **Тому же упорядочиванию sync-wave.**
- **Той же механике health-проверок** — с кастомной Lua health-проверкой, определённой для условий статуса Crossplane, следуя тому же паттерну, рассмотренному в deep-dive по согласованию ArgoCD.
- **Тому же поведению `selfHeal`/исправления drift.**

```yaml
# ArgoCD Application, управляющий claim'ами облачной инфраструктуры в точности как любым другим ресурсом
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payments-infra
spec:
  project: default
  source:
    repoURL: https://github.com/myorg/gitops-repo.git
    path: infra/payments
  destination:
    server: https://kubernetes.default.svc
    namespace: payments
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

**Подводный камень — `prune: true` на claim'ах инфраструктуры имеет существенно более высокую ставку, чем на типичном манифесте нагрузки:**

| Удалённый prune'ом объект (случайно убран из Git) | Последствие |
|---|---|
| Deployment | Пересоздаёт под за секунды, без потери данных |
| Claim `Database` (плохой merge, слишком широкое удаление пути) | Запускает собственное согласование удаления Crossplane, которое — если только у нижележащего `Composition`/ресурса провайдера явно не установлена политика удаления, сохраняющая фактический облачный ресурс — может действительно удалить живой инстанс RDS и его данные |

- **Контекст** — это режим сбоя случайности с pruning в GitOps, описанный в общем виде в разделе «Типичные production-сбои» `gitops-delivery.md`, но со ставками claim'а облачной инфраструктуры, а не манифеста нагрузки.
- **Защита** — `deletionPolicy: Orphan` Crossplane (оставить фактический облачный ресурс нетронутым, удалить только собственный объект отслеживания Crossplane; у namespaced managed resources в v2 вместо этого не включайте `Delete` в `managementPolicies`) — стандартная защита именно для этого сценария, аналогичная ограничению lifecycle `prevent_destroy` в Terraform.

---

## Разобранный пример: предоставление инстанса RDS, Terraform-в-пайплайне vs claim Crossplane

**Путь A — Terraform в CI-пайплайне** (традиционная модель IaC):

```hcl
resource "aws_db_instance" "payments" {
  identifier        = "payments-db"
  engine            = "postgres"
  engine_version    = "17.12"
  instance_class    = "db.r6g.large"
  allocated_storage = 100
}
```

1. Инженер открывает PR, меняющий `allocated_storage` со 100 на 200.
2. CI запускает `terraform plan` (показывая diff, увеличение хранилища на месте), публикует план как комментарий к PR для ревью.
3. Ревьюер одобряет; merge запускает `terraform apply` (через ручной gate пайплайна согласно общей политике этой библиотеки по шагам apply) против файла состояния.
4. Terraform вызывает API RDS `ModifyDBInstance`, файл состояния обновляется, чтобы отразить новое значение. Ничто не наблюдает за drift снова до следующего запуска `plan` (запланированного или при следующем PR).

**Путь B — Claim Composite Resource Crossplane через репозиторий GitOps**:

1. Инженер открывает PR, меняющий `spec.parameters.storageGB` claim'а `Database` со 100 на 200, в том же репозитории GitOps, который уже управляет развёртываниями приложений.
2. CI запускает эквивалент `kubectl diff` или dry-run `app diff` ArgoCD (в зависимости от настройки пайплайна), показывающий то же самое фактическое изменение, для того же шага ревью.
3. Ревьюер одобряет; merge запускает обычную синхронизацию ArgoCD — обновлённый spec claim'а `Database` проходит через `Composition` к нижележащему ресурсу `Instance`, и контроллер AWS-провайдера Crossplane вызывает тот же самый нижележащий API RDS `ModifyDBInstance`.
4. В отличие от Пути A, контроллер Crossplane **продолжает наблюдать** за этим ресурсом бессрочно после этого — если кто-то вручную изменит хранилище инстанса через консоль AWS на следующей неделе, Crossplane обнаружит и откатит drift при следующем согласовании (секунды-минуты спустя, в зависимости от конфигурации контроллера), без необходимости человеку что-либо запускать.

**Фактическое различие, сформулированное точно** — оба пути достигают идентичного конечного состояния через идентичный нижележащий вызов облачного API, и оба проходят через эквивалентный gate с ревью человеком через PR. Различие полностью в том, что происходит *после* применения изменения:

| | Terraform | Crossplane |
|---|---|---|
| Что есть состояние | Запись на момент времени, корректная до следующего цикла plan/apply, замечающего drift | Непрерывно принудительно обеспечиваемое желаемое состояние |
| Исправление drift | Требует отдельного запуска пайплайна, чтобы заново обнаружить | Постоянно включённое свойство |

**Компромисс — операционный:**

- **Дополнительная инфраструктура** — Crossplane требует запуска и обслуживания контроллеров провайдера внутри (или рядом с) кластером, с собственными режимами сбоя.
- **Зрелость провайдеров** — экосистема покрытия/зрелости провайдеров обычно менее полная, чем экосистема провайдеров Terraform для менее распространённых облачных сервисов.
- **Решение** — «какими ресурсами Crossplane может хорошо управлять сегодня» — это само по себе практическое ограничение, которое стоит проверить перед тем, как брать его как полную замену Terraform, в сравнении с выборочным внедрением для ресурсов, которые больше всего выигрывают от непрерывного согласования и тесной интеграции с GitOps.
