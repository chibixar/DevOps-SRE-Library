# Deep Dive: ECS vs EKS vs Fargate

> **Область охвата:** выбор контейнерной платформы AWS — control plane, уровень компьюта, сеть,
> идентичность, механика деплоя, арифметика стоимости и режимы отказа. Базовые факты про EKS в
> `../aws.md` (раздел EKS). Внутреннее устройство Kubernetes — в `../../06-kubernetes/kubernetes.md`
> и его deep-dives (scheduler, CNI, автомасштабирование). Внутреннее устройство container runtime —
> в `../../05-containers-docker/deep-dives/container-runtime-architecture-runc-containerd.deep-dive.md`.
> Механика групп EC2 — в `autoscaling-internals.deep-dive.md`.

---

## Оглавление

- [Две ортогональные оси](#две-ортогональные-оси)
- [Матрица решений](#матрица-решений)
- [Архитектура ECS](#архитектура-ecs)
- [ECS Capacity Providers](#ecs-capacity-providers)
- [Деплои ECS](#деплои-ecs)
- [Архитектура EKS](#архитектура-eks)
- [Варианты data plane EKS](#варианты-data-plane-eks)
- [Внутреннее устройство Fargate и жёсткие лимиты](#внутреннее-устройство-fargate-и-жёсткие-лимиты)
- [Сравнение сети](#сравнение-сети)
- [Сравнение идентичности](#сравнение-идентичности)
- [Observability и логирование](#observability-и-логирование)
- [Размещение и планирование](#размещение-и-планирование)
- [Арифметика стоимости](#арифметика-стоимости)
- [Разбор примера: выбор компьюта для двух профилей нагрузки](#разбор-примера-выбор-компьюта-для-двух-профилей-нагрузки)
- [Режимы отказа и отладка](#режимы-отказа-и-отладка)
- [Операционный справочник](#операционный-справочник)
- [Вопросы для собеседования и ревью](#вопросы-для-собеседования-и-ревью)

---

## Две ортогональные оси

«ECS vs EKS vs Fargate» смешивает два независимых решения:

1. **Оркестратор / control plane** — кто хранит желаемое состояние и согласует его: ECS или
   Kubernetes (EKS).
2. **Уровень компьюта** — где запускаются контейнеры: инстансы EC2, которыми владеете вы, или
   microVM Fargate, которыми владеет AWS.

```
                     Compute layer
                 EC2 (you)          Fargate (AWS)
              ┌───────────────────┬───────────────────┐
  Orchestrator│                   │                   │
   ECS        │ ECS on EC2        │ ECS on Fargate    │  ← AWS-native API, no K8s surface
              │ (ASG cap provider)│ (FARGATE / SPOT)  │
              ├───────────────────┼───────────────────┤
   EKS        │ EKS + node groups │ EKS + Fargate     │  ← Kubernetes API, ecosystem
              │ / Karpenter       │ profiles          │
              └───────────────────┴───────────────────┘
```

> **Ключевая мысль:** «мы выбрали Fargate вместо EKS» почти всегда означает «мы выбрали
> ECS+Fargate вместо EKS+EC2». Называние обеих осей показывает, что вы понимаете архитектуру:
> Fargate — это опция компьюта *под* любым оркестратором, а не конкурент им.

**Подводный камень:** смешивание разрешено и распространено — один кластер ECS может
обслуживать часть сервисов на Fargate, а другие на EC2; один кластер EKS может запускать
системные поды на managed-узлах, а выбранные namespace'ы — на Fargate. Решайте на уровне
нагрузки, а не компании.

---

## Матрица решений

| Фактор | ECS + Fargate | ECS + EC2 | EKS + EC2 | EKS + Fargate |
|---|---|---|---|---|
| Плата за control plane | Нет | Нет | USD 0,10/ч за кластер (standard support) | То же |
| Патчинг узлов | Нет | Вы (AMI) | Вы / managed node groups / Auto Mode | Нет |
| DaemonSet'ы / агенты на хост | н/д (sidecar'ы) | ECS daemon-сервисы | **Да** | **Нет** |
| GPU | Нет | Да | Да | Нет |
| Привилегированный / host networking | Нет | Да | Да | Нет |
| Spot | `FARGATE_SPOT` | EC2 Spot | EC2 Spot | **Нет** |
| Экосистема (Helm, операторы, CRD) | Нет | Нет | **Да** | Частично (нет DaemonSet'ов) |
| Время старта на задачу/под | ~30–90 с (pull образа, без кеша) | Секунды, если образ закеширован | Секунды, если закеширован | ~60–120 с (узел на под) |
| Эффективность bin-packing | На задачу (платите за запрошенный размер) | Высокая, управляете сами | Высокая, управляете сами | На под, округление вверх |
| Портируемость | Только AWS | Только AWS | Kubernetes где угодно | Kubernetes, с ограничениями Fargate |
| Нужный навык команды | Низкий | Средний | Высокий | Средне-высокий |

### Дерево решений

```
Need Kubernetes API (Helm charts, operators, CRDs, multi-team platform, portability)?
  NO  → ECS
         Steady high utilisation, GPUs, or per-host agents needed?
           YES → ECS on EC2 (capacity provider + ASG)
           NO  → ECS on Fargate (+ FARGATE_SPOT for tolerant work)
  YES → EKS
         Need DaemonSets, GPUs, privileged, EBS PVs, Spot?
           YES → EC2 data plane (managed node groups, Karpenter, or Auto Mode)
           NO  → Fargate profiles for isolated namespaces, EC2 for the rest
```

**Подводный камень:** «Kubernetes ради портируемости» реален только если нагрузки избегают
специфичных для AWS контроллеров (аннотации ALB Ingress, IRSA/Pod Identity, EBS CSI). Большинство
парков EKS портируемы в теории и привязаны к AWS на практике — оцените заявление в деньгах, не
предполагайте его.

---

## Архитектура ECS

```
            ECS control plane (regional, AWS-managed, free)
     ┌───────────────────────────────────────────────────────┐
     │ cluster ─ services (desired count, deployment config) │
     │         ─ task definitions (versioned, immutable)     │
     │         ─ service scheduler + placement engine        │
     └───────────────▲───────────────────────────▲───────────┘
                     │ ACS/TCS long-poll          │ Fargate API (internal)
        ┌────────────┴─────────────┐   ┌──────────┴────────────────┐
        │ EC2 container instance   │   │ Fargate microVM per task  │
        │  ecs-agent + containerd  │   │  (Firecracker), task ENI  │
        │  tasks share the kernel  │   │  one task = one kernel    │
        └──────────────────────────┘   └───────────────────────────┘
```

| Объект | Что это | Ключевые поля |
|---|---|---|
| **Task definition** | Версионированный JSON-чертёж (`family:revision`) | `containerDefinitions`, `cpu`, `memory`, `networkMode`, `taskRoleArn`, `executionRoleArn` |
| **Task** | Работающий инстанс task definition | `lastStatus`, `stoppedReason`, `stopCode` |
| **Service** | Держит N задач запущенными, интегрируется с ELB | `desiredCount`, `deploymentConfiguration`, `loadBalancers` |
| **Container instance** | Хост EC2, зарегистрированный `ecs-agent` | `remainingResources`, `agentConnected` |
| **Capacity provider** | Где запускаются задачи: ASG, `FARGATE`, `FARGATE_SPOT` | `base`, `weight`, managed scaling |

```json
{
  "family": "api",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "1024",
  "memory": "2048",
  "runtimePlatform": { "cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX" },
  "executionRoleArn": "arn:aws:iam::111122223333:role/ecsTaskExecutionRole",
  "taskRoleArn": "arn:aws:iam::111122223333:role/api-task",
  "ephemeralStorage": { "sizeInGiB": 30 },
  "containerDefinitions": [{
    "name": "api",
    "image": "111122223333.dkr.ecr.ap-southeast-1.amazonaws.com/api:1.42.0",
    "essential": true,
    "portMappings": [{ "containerPort": 8080, "protocol": "tcp" }],
    "stopTimeout": 60,
    "healthCheck": { "command": ["CMD-SHELL", "wget -qO- http://localhost:8080/health || exit 1"],
                     "interval": 15, "timeout": 5, "retries": 3, "startPeriod": 30 },
    "secrets": [{ "name": "DB_PASSWORD", "valueFrom": "arn:aws:secretsmanager:ap-southeast-1:111122223333:secret:api/db-AbCdEf" }],
    "logConfiguration": { "logDriver": "awslogs",
      "options": { "awslogs-group": "/ecs/api", "awslogs-region": "ap-southeast-1", "awslogs-stream-prefix": "api" } }
  }]
}
```

### Сетевые режимы

| `networkMode` | Поведение | Fargate | Применение |
|---|---|---|---|
| `awsvpc` | У задачи свой ENI, IP, security group | **Обязательно** | По умолчанию для новой работы |
| `bridge` | Docker bridge, динамические порты хоста | Нет | Legacy-плотность на EC2 |
| `host` | Делит сетевой namespace хоста | Нет | Очень высокая пропускная способность, одна задача на порт |
| `none` | Нет внешней сети | Нет | Batch без сети |

**Подводный камень:** `awsvpc` на EC2 потребляет один ENI на задачу; у `m5.large` 3 ENI (один
первичный), так что помещается только 2 задачи. Включите **ENI trunking**
(`aws ecs put-account-setting --name awsvpcTrunking --value enabled`) на поддерживаемых типах
Nitro, чтобы поднять лимит (например, ~10 задач на `m5.large`).

---

## ECS Capacity Providers

```bash
aws ecs put-cluster-capacity-providers --cluster prod \
  --capacity-providers FARGATE FARGATE_SPOT \
  --default-capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 \
    capacityProvider=FARGATE_SPOT,weight=3
```

### Арифметика разделения (`base=2` на FARGATE, веса 1:3)

| Желаемых задач | FARGATE | FARGATE_SPOT |
|---|---|---|
| 2 | 2 | 0 |
| 6 | 2 + 1 = 3 | 3 |
| 22 | 2 + 5 = 7 | 15 |

### Capacity provider ASG и managed scaling

```
CapacityProviderReservation = M / N × 100
  M = instances needed to run all tasks (running + provisioning)
  N = instances currently running in the ASG

targetCapacity = 100  → scale until no spare instance (tight packing)
targetCapacity = 80   → keep ~20 % headroom for fast task starts
```

- **Managed scaling** — ECS создаёт target-tracking policy на ASG, используя метрику
  `CapacityProviderReservation`.
- **Managed termination protection** — ECS устанавливает защиту от scale-in на инстансах, на
  которых всё ещё работают задачи; требует `NewInstancesProtectedFromScaleIn` у ASG.
- **Managed draining** (2023) — инстансы, которые завершаются, сначала дренируются от задач.
- **ECS Managed Instances** (2025) — управляемая AWS ёмкость EC2 для ECS с патчингом силами AWS;
  проверьте текущую функциональность и детали ценообразования перед принятием.

**Подводный камень:** при `targetCapacity=100` и пустом кластере первый запуск задачи ждёт
загрузки инстанса (минуты). Задачи сидят в `PROVISIONING`; таймауты деплоя в CI срабатывают.
Держите `minimumScalingStepSize` и target ниже 100 для чувствительных к задержке сервисов.

---

## Деплои ECS

| Контроллер | Стратегия | Откат |
|---|---|---|
| `ECS` (rolling) | `minimumHealthyPercent` / `maximumPercent` | Circuit breaker деплоя (`rollback: true`) |
| Встроенный blue/green ECS (2025) | Полный зелёный флот, сдвиг трафика, время выдержки | Автоматически по алерту / сбою lifecycle hook |
| `CODE_DEPLOY` | Blue/green с canary или линейным сдвигом через CodeDeploy | Откат CodeDeploy |
| `EXTERNAL` | Сторонний контроллер управляет task sets | Ваш |

```bash
aws ecs update-service --cluster prod --service api \
  --task-definition api:43 \
  --deployment-configuration '{
    "minimumHealthyPercent": 100,
    "maximumPercent": 200,
    "deploymentCircuitBreaker": { "enable": true, "rollback": true },
    "alarms": { "alarmNames": ["api-5xx-high"], "enable": true, "rollback": true }
  }'
```

### Арифметика rolling

| desiredCount | min% | max% | Поведение |
|---|---|---|---|
| 6 | 100 | 200 | Запустить 6 новых, затем остановить 6 старых — нулевой провал, кратковременно удвоенная ёмкость |
| 6 | 50 | 100 | Остановить 3, запустить 3, повторить — без доп. ёмкости, провал 50% |
| 1 | 0 | 100 | Остановить, затем запустить — простой |
| 1 | 100 | 200 | Запустить новую, затем остановить старую — без простоя |

- **Порог circuit breaker** — срабатывает после числа сбоев запуска задач, пропорционального
  желаемому числу, с задокументированными нижней и верхней границами (границы менялись со
  временем — проверьте текущую документацию); затем откатывается к последнему завершённому
  деплою.
- **Grace-период health** — `healthCheckGracePeriodSeconds` на сервисе игнорирует health ELB во
  время старта.

**Подводный камень:** circuit breaker считает задачи, которые **не достигли RUNNING или
провалили health-проверки** — новая версия, работающая здоровой, но возвращающая неверные данные,
деплоится нормально. Подключите `alarms` к бизнес- или 5xx-метрикам для семантического отката.

---

## Архитектура EKS

```
          AWS-owned VPC (per cluster, multi-AZ)          Your VPC
   ┌─────────────────────────────────────────┐   ┌──────────────────────────────────────┐
   │ kube-apiserver ×≥2  etcd ×3 (managed)   │   │  cross-account ENIs in your subnets  │
   │ scheduler, controller-manager           │◄──┤  (API → kubelet, webhooks, logs)     │
   │ EKS add-ons mgmt, OIDC issuer           │   │                                      │
   └───────────────▲─────────────────────────┘   │  nodes / Fargate pods (VPC CNI IPs)  │
                   │ public and/or private        └──────────────────────────────────────┘
                   │ API endpoint
              kubectl / CI
```

| Пункт | Детали |
|---|---|
| Control plane | Управляется AWS, multi-AZ, автомасштабируется; не виден как EC2 |
| Цена | USD 0,10/ч за кластер standard support; **USD 0,60/ч** в extended support (с 2024) |
| Жизненный цикл версий | ~14 месяцев standard support + 12 месяцев extended на минорную версию |
| API endpoint | Публичный, приватный или оба; доступен allow-list публичного CIDR |
| Контроль доступа | Access entries (2023, `API` / `API_AND_CONFIG_MAP`), заменяющие ConfigMap `aws-auth` |
| Add-on'ы | `vpc-cni`, `coredns`, `kube-proxy`, `aws-ebs-csi-driver`, `eks-pod-identity-agent`, другие |

```bash
aws eks describe-cluster --name prod \
  --query 'cluster.{v:version,ep:resourcesVpcConfig.endpointPublicAccess,priv:resourcesVpcConfig.endpointPrivateAccess,auth:accessConfig.authenticationMode}'

aws eks create-access-entry --cluster-name prod \
  --principal-arn arn:aws:iam::111122223333:role/platform-admins
aws eks associate-access-policy --cluster-name prod \
  --principal-arn arn:aws:iam::111122223333:role/platform-admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster
```

**Подводный камень:** незапланированное отставание по минорной версии тихо переводит кластер в
extended support по цене control plane в 6 раз выше. Отслеживайте `cluster.version` против
календаря релизов EKS; обновления разобраны в
`../../06-kubernetes/deep-dives/kubernetes-upgrade-strategies.deep-dive.md`.

---

## Варианты data plane EKS

| Вариант | Кто владеет AMI/патчингом | Масштабирование | Сильные стороны | Ограничения |
|---|---|---|---|---|
| **Self-managed узлы** | Вы | ASG + Cluster Autoscaler | Полный контроль, кастомные AMI | Весь жизненный цикл на вас |
| **Managed node groups** | AMI AWS, вы триггерите обновления | ASG + Cluster Autoscaler | Скоординированный дренаж при обновлении | Один ASG на группу; наборы типов инстансов фиксированы на группу |
| **Karpenter** | Вы выбираете семейство AMI (`EC2NodeClass`) | Karpenter провиженирует EC2 напрямую | Быстрый, разнообразный выбор инстансов, консолидация | Вы эксплуатируете Karpenter |
| **EKS Auto Mode** (дек. 2024) | AWS (на базе Karpenter, управляемый) | AWS-managed | Узлы, core add-on'ы, LB/EBS-контроллеры управляются | Плата за инстанс; меньше кастомизации |
| **Fargate profiles** | AWS | На под | Нет узлов | См. лимиты Fargate |

```bash
eksctl create nodegroup --cluster prod --name general-arm \
  --node-type m7g.large --nodes 3 --nodes-min 3 --nodes-max 12 --managed

eksctl create fargateprofile --cluster prod --name batch \
  --namespace batch --labels compute=fargate
```

- **Karpenter vs Cluster Autoscaler** — CA масштабирует существующие ASG; Karpenter выбирает
  типы инстансов под ожидающий набор подов и запускает через EC2 Fleet. Подробности в
  `../../06-kubernetes/deep-dives/autoscaling-hpa-vpa-karpenter.deep-dive.md`.
- **Выбор Fargate profile** — до 5 селекторов (namespace + опциональные метки); под, совпавший с
  профилем, мутируется в `schedulerName: fargate-scheduler`.

**Подводный камень:** под, совпавший с Fargate profile, созданным **после** того, как под был
запланирован, остаётся на EC2 — профили применяются во время допуска (admission). И наоборот,
добавление широкого профиля (namespace `default`) перемещает туда каждый новый под на Fargate,
включая те, что нуждаются в логировании, предоставляемом DaemonSet'ом.

---

## Внутреннее устройство Fargate и жёсткие лимиты

```
   One task / pod  ──►  one Firecracker microVM  ──►  one kernel, one ENI, one IP
                         ├─ Fargate agent (AWS)
                         ├─ containerd
                         └─ your containers (+ sidecars)
```

### Допустимые комбинации CPU/памяти (Linux, platform 1.4.0)

| vCPU | Диапазон памяти | Шаг |
|---|---|---|
| 0,25 | 0,5, 1, 2 ГБ | — |
| 0,5 | 1–4 ГБ | 1 ГБ |
| 1 | 2–8 ГБ | 1 ГБ |
| 2 | 4–16 ГБ | 1 ГБ |
| 4 | 8–30 ГБ | 1 ГБ |
| 8 | 16–60 ГБ | 4 ГБ |
| 16 | 32–120 ГБ | 8 ГБ |
| 32 (только ECS) | 60, 120, 244 ГБ | — |

- **8 и 16 vCPU** — добавлены в 2022, platform version 1.4.0, Linux. **32 vCPU** — добавлены в 2026 для ECS; максимум EKS Fargate — 16 vCPU / 120 ГБ.
- **Эфемерное хранилище** — 20 ГиБ по умолчанию; в ECS настраивается до 200 ГиБ через
  `ephemeralStorage`.
- **Размер EKS Fargate** — размер пода = max(сумма requests контейнеров, самый большой init-контейнер)
  + 256 МБ для компонентов Kubernetes, округлено **вверх** до следующей допустимой комбинации.
  Выбранный размер — в аннотации пода `CapacityProvisioned`.

```bash
kubectl get pod etl-7d9f -n batch -o jsonpath='{.metadata.annotations.CapacityProvisioned}'
# 0.5vCPU 2GB     <- requested 0.5 vCPU / 1.5 GiB; +256 MB pushed it to 2 GB
```

### Чего Fargate не может

| Возможность | ECS Fargate | EKS Fargate |
|---|---|---|
| DaemonSet'ы | н/д | **Нет** |
| Привилегированные контейнеры, `hostNetwork`, `hostPort` | Нет | Нет |
| GPU | Нет | Нет |
| Тома EBS | Да (ECS, 2024) | Нет |
| EFS | Да | Да (статическое провижининг) |
| Spot | `FARGATE_SPOT` | **Нет** |
| Кеширование образов между задачами | Нет — каждая задача качает заново | Нет |
| Ленивая загрузка образов | Поддерживается индекс SOCI | Нет |
| Публичный IP | Опционально (`assignPublicIp`) | Нет — только приватные подсети |
| Тип цели load balancer'а | `ip` | `ip` (AWS Load Balancer Controller) |
| `stopTimeout` / grace | Макс. 120 с | `terminationGracePeriodSeconds` |
| Контейнеры Windows | Да (ECS) | Нет |

> **Ключевая мысль:** единица всего во Fargate — ядро, ENI, IP, биллинг, pull образа — это
> задача/под. Это источник её изоляции (нет шумных соседей на общем ядре) и её стоимости (нет
> кеша образов, один IP на каждый, округление на под).

**Подводный камень:** Fargate не кеширует образы. Образ в 2 ГБ стоит полной загрузки на каждый
старт задачи — scale-out на 100 задач — это 200 ГБ через NAT, оплачиваемые за ГБ, и медленно.
Держите образы маленькими, используйте ECR в регионе с VPC endpoint, и используйте индексы SOCI
для ленивой загрузки на ECS.

---

## Сравнение сети

| | ECS `awsvpc` (EC2/Fargate) | EKS VPC CNI на EC2 | EKS Fargate |
|---|---|---|---|
| IP задачи/пода | ENI на задачу (trunked на EC2) | Вторичные IP на ENI узла | ENI на под |
| Security group | На задачу | На узел (или на под с SG-for-pods) | На под (профиль/дефолт) |
| Потребление IP | 1 на задачу | 1 на под + тёплый пул | 1 на под |
| Лимит плотности | ENI на инстанс (trunking поднимает) | `maxPods` из лимитов ENI × IP | н/д |

### VPC CNI, макс. подов

```
maxPods = ENIs × (IPv4 per ENI − 1) + 2

m5.large:   3 ENIs × (10 − 1) + 2 = 29
m5.xlarge:  4 ENIs × (15 − 1) + 2 = 58
c6i.large:  3 ENIs × (10 − 1) + 2 = 29

With prefix delegation (ENABLE_PREFIX_DELEGATION=true): each slot is a /28 (16 IPs);
AWS recommends capping at 110 pods for ≤ 30 vCPU instances.
```

| Переменная окружения VPC CNI | Эффект |
|---|---|
| `WARM_ENI_TARGET` (по умолчанию 1) | Держать IP одного запасного ENI присоединёнными — тратит IP на маленьких подсетях |
| `WARM_IP_TARGET` | Держать N запасных IP вместо этого |
| `MINIMUM_IP_TARGET` | Минимум IP, выделяемых на узел |
| `ENABLE_PREFIX_DELEGATION` | Префиксы /28 на слот, выше плотность |
| `AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG` | Поды в разных подсетях (вторичный CIDR) |

### Пример размера подсети

| Нагрузка | Нужно IP | /24 (251 доступно) | /20 (4091 доступно) |
|---|---|---|---|
| 30 узлов EC2 × 29 подов (дефолтный тёплый пул) | ~30 × 39 ≈ 1170 вкл. тёплые ENI | Исчерпано | Помещается |
| 2000 задач Fargate | 2000 | Исчерпано | Помещается |
| 2000 подов с prefix delegation, 20 узлов | ~2000 + фрагментация /28 | Исчерпано | Помещается при наличии смежных /28 |

**Подводный камень:** prefix delegation нужны **смежные свободные блоки /28**. Фрагментированная
подсеть с большим числом свободных IP всё равно может провалиться с `InsufficientCidrBlocks`.
Используйте выделенные подсети для подов или резервирования CIDR подсети. Глубже механика CNI:
`../../06-kubernetes/deep-dives/kubernetes-networking-cni-kubeproxy.deep-dive.md`.

---

## Сравнение идентичности

| | ECS | EKS IRSA (2019) | EKS Pod Identity (2023) |
|---|---|---|---|
| Привязка | `taskRoleArn` в task definition | Аннотация ServiceAccount `eks.amazonaws.com/role-arn` | `create-pod-identity-association` |
| Политика доверия | `ecs-tasks.amazonaws.com` | OIDC-провайдер кластера + условие `sub` на SA | `pods.eks.amazonaws.com`, одинаковое доверие для всех кластеров |
| Доставка учётных данных | Эндпоинт учётных данных контейнера (`169.254.170.2`) | Спроецированный токен + `AssumeRoleWithWebIdentity` | DaemonSet Pod Identity Agent (`169.254.170.23`) |
| Поддержка Fargate | Да | Да | **Нет** на EKS Fargate (только узлы EC2) |
| Session tags | Нет | Нет | Да (кластер, namespace, SA) → ABAC |

### ECS: две роли, часто путаемые

| Роль | Используется | Нужны |
|---|---|---|
| **Task execution role** | ECS-агент / Fargate | `ecr:GetAuthorizationToken`, `ecr:BatchGetImage`, `logs:CreateLogStream`, `logs:PutLogEvents`, `secretsmanager:GetSecretValue` для `secrets` |
| **Task role** | Код вашего приложения | Всё, что вызывает приложение (S3, SQS, DynamoDB) |

```bash
aws eks create-pod-identity-association --cluster-name prod \
  --namespace payments --service-account ledger \
  --role-arn arn:aws:iam::111122223333:role/ledger-pod
```

**Подводный камень:** блокируйте кражу учётных данных node-role. На узлах EKS EC2 установите
лимит прыжков IMDSv2 в 1 (`HttpPutResponseHopLimit=1`), чтобы поды не могли достать IMDS и
откатиться на роль узла, когда IRSA или Pod Identity настроены неправильно. Детали оценки
политик: `iam-policy-evaluation.deep-dive.md`.

---

## Observability и логирование

| Нужно | ECS (EC2 или Fargate) | EKS на EC2 | EKS Fargate |
|---|---|---|---|
| Логи контейнеров | Драйвер `awslogs`, или FireLens (sidecar Fluent Bit) | DaemonSet Fluent Bit | Встроенный роутер Fluent Bit через ConfigMap `aws-logging` в namespace `aws-observability` |
| Метрики | Container Insights (enhanced, 2024) | Container Insights / DaemonSet Prometheus | Container Insights через коллектор ADOT |
| Shell в контейнер | ECS Exec (`enableExecuteCommand`, SSM) | `kubectl exec`, эфемерные контейнеры | `kubectl exec` |
| События | События сервиса ECS, изменение состояния задачи в EventBridge | `kubectl get events` | То же |

```yaml
# EKS Fargate log routing
apiVersion: v1
kind: Namespace
metadata:
  name: aws-observability
  labels:
    aws-observability: enabled
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: aws-logging
  namespace: aws-observability
data:
  output.conf: |
    [OUTPUT]
        Name cloudwatch_logs
        Match *
        region ap-southeast-1
        log_group_name /eks/prod/fargate
        log_stream_prefix pod-
        auto_create_group true
```

```bash
aws ecs execute-command --cluster prod --task 0f9c... --container api --interactive --command "/bin/sh"
```

**Подводный камень:** ECS Exec нужна **task role** (не execution role), чтобы разрешить действия
канала `ssmmessages:*`, и маршрут к эндпоинтам SSM. У distroless-образов нет shell'а — Exec
подключается и падает; используйте debug-sidecar.

---

## Размещение и планирование

| ECS (launch type EC2) | Эффект | Эквивалент Kubernetes |
|---|---|---|
| `spread` на `attribute:ecs.availability-zone` | Балансировка задач по AZ | `topologySpreadConstraints` на `topology.kubernetes.io/zone` |
| `binpack` на `memory` | Минимум инстансов | Оценка scheduler'а `MostAllocated` / консолидация Karpenter |
| `random` | Нет предпочтения | Оценка по умолчанию |
| Ограничение `distinctInstance` | Одна задача на хост | Pod anti-affinity на `kubernetes.io/hostname` |
| Выражение `memberOf` (`attribute:ecs.instance-type =~ g5.*`) | Ограничить хосты | `nodeSelector` / node affinity |
| Daemon scheduling strategy | Один на инстанс | DaemonSet |

```bash
aws ecs create-service --cluster prod --service-name worker --task-definition worker:9 \
  --desired-count 12 --launch-type EC2 \
  --placement-strategy type=spread,field=attribute:ecs.availability-zone type=binpack,field=memory
```

- **Fargate** — ECS автоматически распределяет задачи Fargate по подсетям сервиса (AZ); нет
  стратегий размещения.
- **Kubernetes** — состоит из нескольких примитивов; см.
  `../../06-kubernetes/deep-dives/kubernetes-scheduler-internals.deep-dive.md`.

**Подводный камень:** `binpack` сам по себе концентрирует задачи в одной AZ, когда у инстансов
там есть место — потеря AZ тогда убирает большую часть сервиса. Всегда ставьте `spread` по AZ
**перед** `binpack` в списке стратегии.

---

## Арифметика стоимости

Цены ниже — публичные on-demand цены us-east-1 Linux по данным 2024; проверьте текущие страницы
цен перед принятием решения — они меняются и отличаются по регионам.

| Пункт | Цена |
|---|---|
| Fargate x86 vCPU-час | USD 0,04048 |
| Fargate x86 GB-час | USD 0,004445 |
| Fargate ARM vCPU-час | USD 0,03238 |
| Fargate ARM GB-час | USD 0,00356 |
| Fargate Spot | До ~70% дешевле on-demand Fargate |
| EKS control plane | USD 0,10/ч (~USD 73/месяц) |
| `m6i.large` (2 vCPU, 8 ГиБ) | USD 0,096/ч |
| `m7g.large` (2 vCPU, 8 ГиБ) | ~USD 0,0816/ч |

### Пример: 20 всегда работающих сервисов, каждый 1 vCPU / 2 ГБ

| Вариант | Расчёт | В месяц (730 ч) |
|---|---|---|
| ECS Fargate x86 | 20 × (0,04048 + 2 × 0,004445) = 20 × 0,04937 = 0,987/ч | ~USD 721 |
| ECS Fargate ARM | 20 × (0,03238 + 2 × 0,00356) = 20 × 0,0395 = 0,790/ч | ~USD 577 |
| ECS на EC2 `m6i.large` при упаковке 70% | 20 vCPU / (2 × 0,7) ≈ 15 инстансов × 0,096 = 1,44/ч | ~USD 1051 |
| ECS на EC2 `m6i.large` при упаковке 90% (упирается в CPU: 20 / 1,8 ≈ 12; памяти нужно только 6) | 12 × 0,096 = 1,15/ч | ~USD 841 |
| EKS на EC2 (те же 12 узлов) + control plane | 841 + 73 | ~USD 914 |

- **Читайте таблицу внимательно** — 1 vCPU : 2 ГБ — это CPU-тяжёлое соотношение; `m6i` (1:4)
  тратит здесь память впустую, и Fargate выигрывает. `c6i.large` (2 vCPU, 4 ГиБ, ~USD 0,085/ч)
  сократил бы разрыв.
- **Fargate проигрывает** при высокой, стабильной утилизации с хорошей упаковкой, с Savings Plans
  на EC2, и когда задачи запрашивают гораздо больше, чем используют (вы платите за запрос).
- **Savings Plans** — Compute Savings Plans применяются и к Fargate, и к EC2 одинаково.

> **Ключевая мысль:** вопрос стоимости — «насколько хорошо мы можем упаковать и держать узлы
> занятыми?», а не «что дешевле за vCPU». Ниже ~60–70% устойчивой утилизации узлов Fargate
> обычно выигрывает, если учесть время на патчинг и дежурство. Выше этого, с правильным
> размером узлов, выигрывает EC2.

**Подводный камень:** обработка данных NAT Gateway (за ГБ) для загрузок образов и вызовов API
AWS часто больше, чем дельта по компьюту. Добавьте VPC endpoints (`ecr.api`, `ecr.dkr`,
`s3` gateway, `logs`, `secretsmanager`, `sts`) перед сравнением стоимости платформ.

---

## Разбор примера: выбор компьюта для двух профилей нагрузки

### Профиль A — всплесковый ночной ETL

- 0–200 коротких задач между 01:00 и 03:00 Asia/Manila (17:00–19:00 UTC предыдущего дня,
  остальное время простой.
- Нет постоянного состояния, нет опыта с Kubernetes в команде, высокая чувствительность к
  стоимости.

| Критерий | ECS Fargate (+Spot) | ECS EC2 | EKS |
|---|---|---|---|
| Стоимость простоя 22 ч/день | Ноль | ASG до 0 возможен, но задержка scale-up | USD 73/месяц control plane + узлы |
| 0 → 200 параллельных | Нет пред-провижининга | Гонка загрузки ASG с окном | Karpenter мог бы, больше движущихся частей |
| Операционная поверхность | Только task definition | AMI, ASG | Кластер, add-on'ы, обновления |
| Толерантность к прерываниям | `FARGATE_SPOT` вес 4:1 | EC2 Spot | EC2 Spot |

- **Решение:** ECS на Fargate с `FARGATE` base 0, `FARGATE_SPOT` вес 4, `FARGATE` вес 1.
- **Проверка стоимости:** 200 задач × 2 ч × (0,5 vCPU × 0,04048 + 1 ГБ × 0,004445) ≈ 200 × 2 × 0,0247 ≈
  USD 9,9/ночь on-demand, ~USD 3–4/ночь с большинством на Spot.

### Профиль B — многокомандная платформа

- Service mesh, GitOps-канарейки, DaemonSet'ы для логирования/метрик на каждый узел,
  stateful-компоненты на EBS, multi-team RBAC, заявленное требование multi-cloud.

| Требование | Исключает |
|---|---|
| DaemonSet'ы | Только EKS Fargate |
| Mesh, Argo Rollouts, Helm, операторы | ECS |
| EBS PV для StatefulSet'ов | EKS Fargate |
| Multi-team RBAC, admission-политики | ECS (модель только-IAM) |

- **Решение:** EKS с Karpenter (или managed node groups), базовый On-Demand + Spot NodePool для
  толерантных сервисов; Fargate только для namespace арендатора с высокой изоляцией при
  необходимости.

> **Ключевая мысль:** решающими факторами были требования по возможностям (DaemonSet'ы,
> экосистема) и способности команды — не цена за vCPU-час. Цена — лишь критерий при равенстве
> после фильтра требований.

---

## Режимы отказа и отладка

### Причины остановки ECS

```bash
aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[].{stop:stopCode,reason:stoppedReason,containers:containers[].{n:name,exit:exitCode,r:reason}}'
aws ecs describe-services --cluster prod --services api --query 'services[].events[:10].[createdAt,message]'
```

| `stoppedReason` / событие | Причина | Исправление |
|---|---|---|
| `CannotPullContainerError: ... i/o timeout` | Нет маршрута до ECR (нет NAT, нет endpoint'ов, нет публичного IP) | VPC endpoints `ecr.api`, `ecr.dkr`, `s3`; или NAT |
| `ResourceInitializationError: unable to pull secrets or registry auth` | У роли выполнения нет прав, или нет маршрута к Secrets Manager/SSM | Политика роли выполнения; endpoint `secretsmanager` |
| `ResourceInitializationError: failed to validate logger args` | Отсутствует группа логов, нет маршрута `logs` | Создать группу или `awslogs-create-group: true` + право |
| `Essential container in task exited` | Приложение упало | `exitCode` контейнера, логи |
| `OutOfMemoryError: Container killed due to memory usage` | Превышен жёсткий лимит `memory` | Поднять память, исправить утечку |
| `Task failed ELB health checks` | Путь health, SG от ALB, старт медленнее grace-периода | `healthCheckGracePeriodSeconds`, правило SG ALB → порт задачи |
| `service api was unable to place a task ... no container instance met all of its requirements` | Кластеру EC2 не хватает CPU/памяти/ENI | Масштабирование capacity provider, trunking |
| `SpotInterruption` (`stopCode: SpotInterruption`) | `FARGATE_SPOT` отозван | Ожидаемо; обеспечьте обработку SIGTERM в пределах 120 с |

### Симптомы EKS

| Симптом | Причина | Проверка |
|---|---|---|
| Под `Pending`, событие `0/N nodes available: Too many pods` | Достигнут `maxPods` (лимит ENI/IP) | `kubectl describe node`, prefix delegation |
| Под `ContainerCreating`, `failed to assign an IP address` | IP подсети исчерпаны, тёплый пул | `aws ec2 describe-subnets --query 'Subnets[].AvailableIpAddressCount'` |
| Под Fargate навсегда `Pending` | Не совпал ни один профиль, или подсети профиля публичные | `kubectl get pod -o jsonpath='{.spec.schedulerName}'` |
| Поды используют права роли узла | IRSA/Pod Identity неверно настроены, IMDS доступен | `aws sts get-caller-identity` из пода; лимит прыжков |
| `Unauthorized` от `kubectl` | Отсутствует access entry / маппинг `aws-auth` | `aws eks list-access-entries` |
| Таймауты webhook при создании | Control plane не может достать под webhook (SG на узле) | Правила Cluster SG → порт узла |

**Подводный камень:** у distroless-контейнеров нет shell'а — `kubectl exec` и ECS Exec падают.
Используйте эфемерные debug-контейнеры (`kubectl debug -it pod/x --image=busybox --target=app`)
на EKS EC2, или debug-sidecar на ECS/Fargate. Триаж на уровне кластера:
`../../06-kubernetes/deep-dives/kubernetes-troubleshooting.deep-dive.md`.

---

## Операционный справочник

### Лимиты и дефолты

| Пункт | Значение |
|---|---|
| Стоимость control plane ECS | Бесплатно |
| EKS control plane | USD 0,10/ч standard, USD 0,60/ч extended support |
| Макс. размер Fargate | ECS 32 vCPU / 244 ГБ; EKS 16 vCPU / 120 ГБ (Linux) |
| Эфемерное хранилище Fargate | 20 ГиБ по умолчанию, до 200 ГиБ (ECS) |
| Макс. `stopTimeout` Fargate | 120 с |
| `stopTimeout` ECS по умолчанию | 30 с |
| Предупреждение Spot / Fargate Spot | 2 минуты (SIGTERM на Fargate Spot) |
| Overhead EKS Fargate | +256 МБ на под, округление вверх |
| Селекторы Fargate profile | 5 |
| Дефолты rolling ECS | мин 100%, макс 200% |
| Макс. подов VPC CNI (без prefix) | ENI × (IP − 1) + 2 |
| Рекомендуемый потолок prefix delegation | 110 подов (≤ 30 vCPU) |

### Нужные VPC endpoints для приватного Fargate/ECS

| Endpoint | Тип | Для |
|---|---|---|
| `com.amazonaws.<region>.ecr.api` | Interface | Авторизация реестра |
| `com.amazonaws.<region>.ecr.dkr` | Interface | Манифесты образов |
| `com.amazonaws.<region>.s3` | Gateway | Слои образов (ECR хранит слои в S3) |
| `com.amazonaws.<region>.logs` | Interface | `awslogs` |
| `com.amazonaws.<region>.secretsmanager` / `ssm` | Interface | `secrets` в task definitions |
| `com.amazonaws.<region>.ssmmessages` | Interface | ECS Exec |
| `com.amazonaws.<region>.sts` | Interface | IRSA / принятие роли |

---

## Вопросы для собеседования и ревью

1. **«Мы перешли с EKS на Fargate.» Что не так с этим предложением?** — Fargate — это уровень
   компьюта; назовите оркестратор (ECS+Fargate против EKS+EC2).
2. **Task role vs task execution role?** — Execution role нужна ECS/Fargate для pull образов,
   записи логов, получения секретов; task role — для приложения.
3. **Почему нельзя запустить DaemonSet на EKS Fargate, и что заменяет доставку логов?** — Нет
   общего узла; встроенный роутер Fluent Bit, настраиваемый через
   `aws-observability/aws-logging`.
4. **Сколько подов помещается на `m5.large` с VPC CNI?** — 29 (3 × 9 + 2), больше с prefix
   delegation.
5. **Почему миграция на Fargate исчерпала подсеть?** — Один IP на задачу вместо одного на узел;
   выделяйте подсети подов /20 или крупнее.
6. **Задача ECS падает с `ResourceInitializationError: unable to pull secrets`. Путь?** — Права
   execution role, затем сетевой маршрут к Secrets Manager/SSM/ECR (endpoint'ы или NAT).
7. **Когда EC2 дешевле Fargate?** — При высокой устойчивой утилизации с хорошим bin-packing и
   обязательствами; Fargate выигрывает для нагрузок с большим простоем, всплесковых или команд
   небольшого размера.
8. **Что делает `minimumHealthyPercent: 100, maximumPercent: 200`?** — Rolling-деплой
   launch-before-stop без провала ёмкости.
9. **Почему circuit breaker не откатил плохой релиз?** — Он считает только провалившиеся
   запуски/health-проверки; добавьте алармы CloudWatch в конфигурацию деплоя.
10. **IRSA vs Pod Identity?** — Pod Identity использует одну политику доверия для всех кластеров,
    DaemonSet-агент и session tags; IRSA использует доверие OIDC на кластер и работает на
    Fargate.
11. **Сколько стоит extended support EKS и почему это важно?** — USD 0,60/ч против USD 0,10/ч за
    кластер; незапланированное отставание версии умножает стоимость control plane в 6 раз.
12. **Почему spread перед binpack в размещении ECS?** — Один binpack может сконцентрировать
    сервис в одной AZ.
