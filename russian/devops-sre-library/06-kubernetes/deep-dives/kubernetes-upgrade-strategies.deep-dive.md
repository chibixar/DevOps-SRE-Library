# Глубокое погружение: стратегии обновления Kubernetes

> **Область охвата:** темп релизов и окна поддержки, политика version skew, механика обновления
> control plane и узлов (kubeadm, EKS, GKE, Karpenter), устаревание и удаление API, миграция
> stored version, совместимость аддонов, blue/green кластера, и как обновления падают. Обзор
> Tier 1: `../kubernetes.md`. Связанные материалы: `etcd-control-plane-internals.deep-dive.md`
> (бэкап/восстановление etcd), `kubernetes-api-machinery-and-client-go.deep-dive.md` (версии API,
> конвертация), `custom-resource-definitions-and-operators.deep-dive.md` (webhook'и конвертации
> CRD), `kubernetes-backup-and-dr-velero.deep-dive.md` (бэкапы перед обновлением),
> `autoscaling-hpa-vpa-karpenter.deep-dive.md` (drift Karpenter и бюджеты disruption),
> `../../08-gitops-delivery/deep-dives/multi-cluster-fleet-management.deep-dive.md` (rollout по
> флоту кластеров).

## Оглавление

- [Темп релизов и окна поддержки](#темп-релизов-и-окна-поддержки)
- [Политика Version Skew](#политика-version-skew)
- [Порядок обновления Control Plane](#порядок-обновления-control-plane)
- [Самоуправляемые обновления через kubeadm](#самоуправляемые-обновления-через-kubeadm)
- [Управляемые Control Plane: EKS GKE AKS](#управляемые-control-plane-eks-gke-aks)
- [Стратегии обновления узлов](#стратегии-обновления-узлов)
- [Механика Drain и PodDisruptionBudget](#механика-drain-и-poddisruptionbudget)
- [Устаревшие и удалённые версии API](#устаревшие-и-удалённые-версии-api)
- [Stored Versions и миграция версий CRD](#stored-versions-и-миграция-версий-crd)
- [Совместимость аддонов и экосистемы](#совместимость-аддонов-и-экосистемы)
- [Blue-Green обновления кластера](#blue-green-обновления-кластера)
- [Откат — это в основном продвижение вперёд](#откат--это-в-основном-продвижение-вперёд)
- [Разобранный пример: удалённый API найден три недели спустя](#разобранный-пример-удалённый-api-найден-три-недели-спустя)
- [Разобранный пример: тайминг rollout узлов и застрявший drain](#разобранный-пример-тайминг-rollout-узлов-и-застрявший-drain)
- [Режимы сбоев во время обновлений](#режимы-сбоев-во-время-обновлений)
- [Практический runbook обновления](#практический-runbook-обновления)
- [Вопросы для собеседования и повторения](#вопросы-для-собеседования-и-повторения)

---

## Темп релизов и окна поддержки

- **Темп** — апстрим выпускает **три минорных релиза в год** (примерно каждые 15–17 недель).
- **Поддержка патчей апстримом** — каждая минорная версия получает ~**14 месяцев** патчей
  (12 месяцев + 2-месячное перекрытие на обновление).
- **Следствие** — кластер, не обновляющийся как минимум ~3 раза в год, выпадает из поддержки;
  пропуск невозможен, так что отставание накапливается в многошаговый догоняющий апгрейд.

| Платформа | Стандартная поддержка | Расширенная / LTS | Поведение авто-обновления |
|---|---|---|---|
| Апстрим | ~14 месяцев на минорную версию | — | нет |
| Amazon EKS | 14 месяцев с релиза EKS | +12 месяцев расширенной поддержки, тарифицируется по более высокой ставке за час-кластер (USD 0.60 против USD 0.10 стандартной, проверьте текущие цены) | Кластеры в конце расширенной поддержки обновляются автоматически |
| GKE | Каналы релизов: Rapid, Regular, Stable | Расширенный канал — более долгая поддержка за дополнительную плату (проверьте текущую документацию GKE на длительность) | Авто-обновление по каналу; окна и исключения обслуживания контролируют тайминг |
| AKS | ~12 месяцев на минорную версию (поддерживается N-2) | LTS на тарифе Premium (2 года) | Опциональные каналы авто-обновления |

### Разобранная арифметика — стоимость расширенной поддержки

| Пункт | Значение |
|---|---|
| Кластеры вне стандартной поддержки | 12 |
| Доплата за час-кластер (USD 0.60 − USD 0.10) | USD 0.50 |
| Часов в месяц | 730 |
| Дополнительная стоимость в месяц | 12 × 0.50 × 730 = **USD 4 380** |

> **Ключевая мысль:** темп обновления — это проблема планирования ёмкости, а не проект.
> Закладывайте одно минорное обновление на кластер каждые ~4 месяца, или платите за расширенную
> поддержку.

**Подводный камень:** управляемые провайдеры авто-обновляют control plane по окончании
поддержки — кластер в стиле «сделаем это позже» будет обновлён по расписанию провайдера,
возможно, через удалённый API, который всё ещё используют ваши манифесты.

---

## Политика Version Skew

Все версии относительны к **самому старому** kube-apiserver в HA control plane.

| Компонент | Допустимо относительно kube-apiserver | Примечания |
|---|---|---|
| kube-apiserver (HA-пиры) | В пределах **1 минорной версии** друг от друга | Смешанные версии во время rolling-обновления CP |
| kube-controller-manager, kube-scheduler, cloud-controller-manager | **Не новее**; до **1 минорной версии старше** | Клиенты API server'а |
| kubelet | **Не новее**; до **3 минорных версий старше** (с 1.28; было 2 ранее) | n-3 требует apiserver ≥1.28 |
| kube-proxy | **Не новее**; до **3 минорных версий старше** (1.28+); может отличаться от kubelet на том же узле до 3 минорных версий | Обычно обновляется вместе с узлом или как аддон |
| kubectl | **±1 минорная версия** | Более новый kubectl может отправлять поля, которые старый сервер отбрасывает |

```
 apiserver   1.31 ─────────────────────────────── (upgrade first)
 ctrl-mgr    1.31 / 1.30
 scheduler   1.31 / 1.30
 kubelet     1.31 / 1.30 / 1.29 / 1.28             (n-3 allowed)
 kubelet     1.32  ✗ never newer than apiserver
```

- **Почему apiserver первым** — это единственный компонент, общающийся с etcd и определяющий
  обслуживаемую схему API. Каждый другой компонент — клиент, и никогда не должен предполагать
  API новее, чем у сервера.
- **Почему kubelet может отставать больше всех** — используемая им поверхность API kubelet'а
  (поды, узлы, lease) — GA и стабильна; широкое окно позволяет флотам узлов катиться медленно.
- **Что даёт n-3** — с 1.28+ вы можете обновить control plane через три минорных версии и
  прокатить узлы один раз, вместо трёх rollout'ов узлов. Каждый шаг control plane всё равно
  одна минорная версия.

**Подводный камень:** skew n-3 *разрешён*, но не *тестируется одинаково* — функции, зависящие от
поддержки kubelet'а (новые типы проб, sidecar-контейнеры, изменение размера на лету), тихо ничего
не делают на старых kubelet'ах. Держите skew маленьким в production; используйте n-3 только для
пакетирования rollout'ов узлов.

---

## Порядок обновления Control Plane

```
 1. etcd snapshot (self-managed) / provider backup        ── safety net
 2. kube-apiserver, one instance at a time                ── API served at both versions briefly
 3. kube-controller-manager, kube-scheduler (+ CCM)       ── follow leader election
 4. Cluster add-ons: CoreDNS, kube-proxy, CNI, CSI        ── version matrix per minor
 5. Worker nodes (kubelet, container runtime)             ── surge / in-place / Karpenter drift
 6. Clients: kubectl, CI images, operators, Helm charts   ── within ±1 skew
```

- **Одна минорная версия за шаг** — 1.28 → 1.31 — это три последовательных обновления (1.29,
  1.30, 1.31), каждое валидировано. Пропуск не поддерживается: миграции (хранилище, дефолты
  функций) выполняются на каждый релиз.
- **Между шагами** — дайте контроллерам устояться, прогоните smoke-тесты соответствия и заново
  просканируйте на API, удалённые в *следующей* целевой версии.

**Подводный камень:** многошаговый догоняющий апгрейд сжимает месяцы устаревания в одно окно
изменений — читайте раздел «Urgent Upgrade Notes» changelog'а каждого промежуточного релиза, не
только целевого.

---

## Самоуправляемые обновления через kubeadm

```bash
# 0. Repo per minor (pkgs.k8s.io); the legacy apt.kubernetes.io / yum.kubernetes.io repos are frozen
#    /etc/apt/sources.list.d/kubernetes.list:
#    deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/v1.31/deb/ /

# 1. etcd snapshot (on a control plane node)
ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /var/backups/etcd-pre-1.31.db

# 2. First control plane node
apt-mark unhold kubeadm && apt-get install -y kubeadm=1.31.4-1.1 && apt-mark hold kubeadm
kubeadm upgrade plan                         # shows target versions, component config changes
kubeadm upgrade apply v1.31.4                # static pod manifests, CoreDNS, kube-proxy, certs renewed

# 3. Other control plane nodes
kubeadm upgrade node

# 4. Kubelet on each control plane node (drain first)
kubectl drain cp-2 --ignore-daemonsets
apt-get install -y kubelet=1.31.4-1.1 kubectl=1.31.4-1.1
systemctl daemon-reload && systemctl restart kubelet
kubectl uncordon cp-2

# 5. Each worker
kubeadm upgrade node                         # updates local kubelet config
# then kubelet package + restart, as above
```

| Шаг `kubeadm upgrade` | Что меняет |
|---|---|
| Preflight | Здоровье, skew, доступность etcd |
| Манифесты статических подов | `/etc/kubernetes/manifests/*.yaml` перезаписаны; старые копии в `/etc/kubernetes/tmp/` |
| Сертификаты | Ротируются автоматически (если не `--certificate-renewal=false`) — сбрасывает годичный срок истечения |
| Аддоны | CoreDNS и kube-proxy обновлены до связанных версий |
| Конфигурация | Обновлены ConfigMap `kubeadm-config` и `kubelet-config` |

**Подводный камень:** `kubeadm upgrade apply` заменяет Deployment CoreDNS и может перезаписать
кастомизированную компоновку Corefile — держите Corefile под контролем версий и сравнивайте diff
после обновления.

---

## Управляемые Control Plane: EKS GKE AKS

### EKS

```bash
# Read-only pre-checks
aws eks describe-cluster --name prod --query 'cluster.{v:version,platform:platformVersion}'
aws eks list-insights --cluster-name prod --filter kubernetesVersions=1.31
aws eks describe-insight --cluster-name prod --id <insight-id>      # deprecated API usage, add-on compat
aws eks describe-addon-versions --kubernetes-version 1.31 --addon-name vpc-cni \
  --query 'addons[].addonVersions[?compatibilities[?defaultVersion==`true`]].addonVersion'

# The change itself (one minor at a time, no downgrade)
aws eks update-cluster-version --name prod --kubernetes-version 1.31
aws eks describe-update --name prod --update-id <id>
```

- **Длительность** — обновление control plane обычно занимает десятки минут; API остаётся
  доступным (rolling-замена за эндпоинтом).
- **Без даунгрейда** — попав на 1.31, кластер не может вернуться на 1.30.
- **Upgrade insights** — EKS показывает устаревшие вызовы API, замеченные в audit-логах за
  недавний период; он ловит *живых вызывающих*, не бездействующие манифесты.
- **Предусловие** — EKS требует доступные IP в подсетях кластера (нужно до 5 свободных IP для
  новых ENI control plane).

### GKE и AKS

| | GKE | AKS |
|---|---|---|
| Обновление control plane | Авто по каналу релиза; вручную `gcloud container clusters upgrade --master` | `az aks upgrade --control-plane-only` |
| Обновление узлов | Surge-обновление (`maxSurge`, `maxUnavailable` на пул) или blue-green обновление пула узлов | Surge, на пул узлов `--max-surge` (число или процент) |
| Контроль тайминга | Окна обслуживания, исключения (без обновлений, без минорных обновлений) | Запланированные окна обслуживания |

**Подводный камень:** авто-обновление GKE и авто-обновление EKS по окончании поддержки оба
означают, что control plane может сдвинуться без вашего окна изменений — поддерживайте
сканирование на удаление API непрерывно, а не только во время запланированного обновления.

---

## Стратегии обновления узлов

| Стратегия | Механизм | Скорость | Нужна запасная ёмкость | Drift | Откат |
|---|---|---|---|---|---|
| **На месте (in-place)** | `kubeadm upgrade node` + обновление пакетов на существующем хосте после drain | Медленно (последовательно) | На 1 узел | Накапливает drift хоста | Даунгрейд пакетов (рискованно) |
| **Rolling-замена (surge)** | Новый узел на целевой версии, cordon/drain старого, завершение | Средне | Узлы `maxSurge` | Нет (неизменяемость) | Переключить node group на старый AMI |
| **Blue-green пул узлов** | Новый пул на целевой версии, миграция нагрузок (taint'ы/drain), удаление старого пула | Быстрое переключение, медленная выдержка | 100% пула во время миграции | Нет | Uncordon старого пула |
| **Drift Karpenter** | Изменение AMI в NodePool/EC2NodeClass → узлы помечены `Drifted` → заменены в рамках бюджетов disruption | Контролируется бюджетом | Сначала запускает замены | Нет | Откатить селектор AMI |

### Фазы обновления managed node group EKS

```
 Setup      new launch template version
 Scale up   ASG max/desired += max(2 × number of AZs, maxUnavailable)   new nodes join at target
 Upgrade    for each old node (up to maxUnavailable in parallel):
              cordon -> evict pods (respects PDBs) -> terminate
            PDB-blocked eviction retried up to 15 min -> PodEvictionFailure (unless --force)
 Scale down ASG back to original sizes
```

```bash
aws eks describe-nodegroup --cluster-name prod --nodegroup-name general \
  --query 'nodegroup.{v:version,ami:releaseVersion,cfg:updateConfig}'
aws eks update-nodegroup-version --cluster-name prod --nodegroup-name general   # add --force to ignore PDBs
```

### Karpenter (API v1)

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
spec:
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    budgets:
      - nodes: "10%"                    # at most 10% of nodes disrupted at once (incl. drift)
      - nodes: "0"                      # freeze during business hours
        schedule: "0 1 * * mon-fri"     # cron in UTC: 01:00 UTC = 09:00 Asia/Manila (UTC+8)
        duration: 10h                   # until 11:00 UTC = 19:00 Asia/Manila
        reasons: ["Drifted", "Underutilized"]
```

- **Триггер drift** — изменение алиаса AMI (например, `al2023@v20241115` → новее),
  `amiSelectorTerms`, совпадающий с более новым AMI, или изменение шаблона NodePool.
- **Закрепление версии** — `amiSelectorTerms: [{alias: al2023@latest}]` обновляет узлы при
  каждом выходе нового AMI; закрепите версию (`al2023@v2024...`) в production, чтобы обновления
  узлов были рецензируемым изменением.

**Подводный камень:** обновления узлов на основе surge кратковременно удваивают учёт ёмкости —
если аккаунт близок к квоте EC2 vCPU или подсети близки к исчерпанию IP, surge-узлы не могут
запуститься, и обновление зависает на «Scale up».

---

## Механика Drain и PodDisruptionBudget

```
 kubectl drain node
   1. cordon (spec.unschedulable=true)
   2. list pods on node; refuse if: unmanaged pods (no controller) without --force,
      emptyDir data without --delete-emptydir-data, DaemonSet pods without --ignore-daemonsets
   3. POST pods/<p>/eviction for each pod (Eviction API)
        -> API server checks PDBs: allowed -> pod deleted gracefully
                                   not allowed -> 429 Too Many Requests, drain retries every 5 s
   4. wait for pods to terminate (or --timeout)
```

```bash
kubectl drain ip-10-0-3-17 --ignore-daemonsets --delete-emptydir-data --timeout=15m
kubectl drain ip-10-0-3-17 --ignore-daemonsets --pod-selector='app!=batch'   # partial drain
# --disable-eviction uses DELETE instead of Eviction — bypasses PDBs; last resort only
```

| PDB | Здоровых реплик | `ALLOWED DISRUPTIONS` | Результат drain'а |
|---|---|---|---|
| `minAvailable: 2` | 3 | 1 | По одному поду за раз |
| `minAvailable: 3` | 3 | **0** | **Заблокирован навсегда** |
| `maxUnavailable: 1` | 3 | 1 | По одному за раз |
| `maxUnavailable: 0` | любое | **0** | **Заблокирован навсегда** |
| `minAvailable: 50%` | 1 | **0** (округляется вверх до 1 требуемой) | **Заблокирован** для приложений с одной репликой |
| `maxUnavailable: 1` | 2 из 3 (один CrashLooping) | 0 | Заблокирован нездоровым подом |

- **`unhealthyPodEvictionPolicy: AlwaysAllow`** (beta 1.27, GA 1.31) — позволяет выселению
  удалять поды, не находящиеся в Ready, даже когда бюджет исчерпан, разблокируя drain'ы,
  застрявшие на crashlooping-реплике.

```bash
# Pre-flight: every PDB that will block a drain right now
kubectl get pdb -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,ALLOWED:.status.disruptionsAllowed,HEALTHY:.status.currentHealthy,DESIRED:.status.desiredHealthy' \
  | awk 'NR==1 || $3==0'
```

> **Ключевая мысль:** PDB с нулём разрешённых disruption'ов — это запрос никогда не обновлять
> узлы, на которых находится этот под. Проверяйте PDB перед каждым rollout'ом узлов, а не во
> время застрявшего drain'а.

**Подводный камень:** `terminationGracePeriodSeconds: 3600` на потребителе очереди заставляет
каждое выселение занимать до часа — время drain'а ограничено самым медленным grace period пода,
умноженным на число узлов, которые вы дренируете последовательно.

---

## Устаревшие и удалённые версии API

### Политика устаревания (апстрим)

| Зрелость API | Минимальное время жизни после устаревания |
|---|---|
| GA (`v1`) | Не удаляется в рамках мажорной версии (практически: никогда) |
| Beta | 9 месяцев или 3 релиза, смотря что дольше |
| Alpha | Может быть удалён в любом релизе |

- **С 1.24** — новые beta-API по умолчанию **выключены**, снижая будущие случайные зависимости.

### Удаления, сломавшие реальные кластеры

| Релиз | Удалено (обслуживаемая версия) | Замена |
|---|---|---|
| 1.16 | `extensions/v1beta1`, `apps/v1beta1/v1beta2` Deployment, DaemonSet, ReplicaSet | `apps/v1` |
| 1.22 | `networking.k8s.io/v1beta1` + `extensions/v1beta1` Ingress; `apiextensions.k8s.io/v1beta1` CRD; `admissionregistration.k8s.io/v1beta1` webhook'и; `certificates.k8s.io/v1beta1` CSR | `v1` каждого |
| 1.24 | dockershim (не API — интеграция рантайма Docker Engine) | containerd / CRI-O |
| 1.25 | `policy/v1beta1` PodSecurityPolicy (удалён полностью); `batch/v1beta1` CronJob; `policy/v1beta1` PDB; `discovery.k8s.io/v1beta1` EndpointSlice | PSA; `batch/v1`; `policy/v1`; `discovery.k8s.io/v1` |
| 1.26 | `autoscaling/v2beta2` HPA; `flowcontrol.apiserver.k8s.io/v1beta1` | `autoscaling/v2`; более новый flowcontrol |
| 1.27 | `storage.k8s.io/v1beta1` CSIStorageCapacity | `storage.k8s.io/v1` |
| 1.29 | `flowcontrol.apiserver.k8s.io/v1beta2` | `v1` / `v1beta3` |
| 1.32 | `flowcontrol.apiserver.k8s.io/v1beta3` | `flowcontrol.apiserver.k8s.io/v1` |

### Механика сбоя

- **Существующие объекты не затрагиваются** — объекты хранятся в etcd в версии *storage* и
  обслуживаются через любую текущую обслуживаемую версию. Удаление `v1beta1` не удаляет и не
  ломает работающий Ingress.
- **Падает следующая запись** — `kubectl apply`, обновление Helm или ресинк GitOps манифеста,
  всё ещё указывающего удалённый `apiVersion`, падает с
  `no matches for kind "Ingress" in version "networking.k8s.io/v1beta1"`.
- **Специфика Helm** — Secret релиза хранит старый манифест; `helm upgrade` не может посчитать
  diff против необслуживаемого kind'а. Исправляйте плагином `helm-mapkubeapis` перед
  обновлением.

### Обнаружение — используйте все три

```bash
# 1. Live callers: API server metric (any cluster, any version ≥1.19)
kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
# apiserver_requested_deprecated_apis{group="flowcontrol.apiserver.k8s.io",removed_release="1.29",resource="flowschemas",version="v1beta2"} 1

# 2. Live objects
kubent --target-version 1.31.0

# 3. Dormant manifests in Git, rendered Helm, Kustomize output
pluto detect-files -d ./k8s-manifests/ --target-versions k8s=v1.31.0
helm template ./chart | pluto detect - --target-versions k8s=v1.31.0
pluto detect-helm -A --target-versions k8s=v1.31.0          # Helm release Secrets in cluster
```

| Инструмент | Видит | Пропускает |
|---|---|---|
| `apiserver_requested_deprecated_apis` / аннотация audit `k8s.io/deprecated` | Каждого клиента, *вызвавшего* устаревший API с момента старта API server'а | Вызывающих, не запускавшихся с рестарта (ежемесячные CronJob, CI) |
| `kubent` | Объекты и аннотации last-applied в кластере | Манифесты, которые никогда не применялись |
| `pluto detect-files` | Файлы в Git, отрендеренные шаблоны | Манифесты, генерируемые в рантайме (операторы) |
| EKS upgrade insights | Устаревшие вызовы в audit-логе, совместимость аддонов | Бездействующие файлы |

### Механическая миграция

```bash
kubectl convert -f ingress-old.yaml --output-version networking.k8s.io/v1 > ingress-new.yaml
```

- **`kubectl convert`** — отдельный плагин с 1.20 (не встроен в kubectl).
- **Не замена для review** — изменения схемы, не являющиеся переименованиями, требуют решений
  человека: Ingress `v1` требует `pathType` на каждом пути и переименовывает
  `serviceName/servicePort` в `service.name/service.port.number`; `convert` подставляет дефолтный
  `pathType`, который может не совпадать с задуманной маршрутизацией.

**Подводный камень:** скан против *целевой* версии находит только API, удалённые этой версией —
в многошаговом обновлении сканируйте против каждой промежуточной цели, иначе удаление в
промежуточном релизе — то, что вас укусит.

---

## Stored Versions и миграция версий CRD

```
 client writes v1beta1 ──> apiserver converts ──> etcd stores in STORAGE version (e.g. v1)
 client reads v1       <── apiserver converts <── etcd
```

- **Встроенные типы** — версия storage меняется от релиза к релизу; старые объекты остаются
  закодированы в предыдущей версии storage, пока не будут перезаписаны. Перезапись каждого
  объекта (no-op обновление) мигрирует их.
- **API StorageVersionMigration** (`storagemigration.k8s.io/v1`, GA 1.37; alpha с 1.30)
  автоматизирует это прямо в кластере; на старых версиях перезаписывайте вручную.
- **CRD** — `status.storedVersions` перечисляет каждую версию, которая *может* существовать в
  etcd. Нельзя удалить версию из `spec.versions`, пока она всё ещё указана там.

```bash
kubectl get crd certificates.cert-manager.io -o jsonpath='{.status.storedVersions}'
# ["v1alpha2","v1"]     <- v1alpha2 objects may still be in etcd

# Migration (read, then rewrite every object in the new storage version)
kubectl get certificates.cert-manager.io -A -o json | kubectl replace -f -
# then patch status.storedVersions to ["v1"] (subresource status) before dropping v1alpha2
```

**Подводный камень:** удаление версии CRD, в которой всё ещё хранятся объекты, делает эти
объекты нечитаемыми — такие операторы, как cert-manager, выпускали release notes, требующие
именно этой миграции перед обновлением оператора. См.
`custom-resource-definitions-and-operators.deep-dive.md`.

---

## Совместимость аддонов и экосистемы

| Компонент | Связан с | Проверка |
|---|---|---|
| CoreDNS | Минорная версия k8s (версия, связанная на релиз) | Матрица аддонов kubeadm/EKS |
| kube-proxy | Предпочтительно та же минорная версия, что control plane; правила skew как у kubelet | Версия аддона |
| CNI (VPC CNI, Cilium, Calico) | Поддерживаемый диапазон k8s на релиз CNI | Release notes CNI |
| CSI-драйверы | Диапазон k8s; версии сайдкаров (provisioner/attacher) | Матрица совместимости драйвера |
| Ingress-контроллеры | `networking.k8s.io/v1`, версии CRD Gateway API | Документация контроллера |
| Операторы с webhook'ами | Диапазон k8s, `admissionregistration.k8s.io/v1` | Матрица оператора |
| Движки политик (Kyverno, Gatekeeper) | Диапазон k8s; **webhook'и на критическом пути** | Обновлять перед CP |
| Container-рантайм | containerd 2.x удалил устаревшую конфигурацию/функции; cgroup v1 в режиме maintenance с 1.31 | Заметки образа узла |
| Клиентские библиотеки / образы CI | kubectl ±1, client-go на минорную версию | Закрепляйте по версии кластера |

- **Порядок** — обновляйте аддоны, которые должны поддерживать *новую* версию, **до**
  control plane (движки политик, CNI, если его текущий релиз не поддерживает цель), и аддоны,
  требующие новую версию, **после** неё.
- **cgroup v1** — только maintenance с 1.31; с 1.35 kubelet по умолчанию отказывается от
  cgroup v1 (`failCgroupV1: true`). Образы ОС узлов должны быть на cgroup v2 перед этими обновлениями.

**Подводный камень:** admission-webhook, несовместимый с новой версией API server'а, роняет
*каждое* создание пода, как только control plane обновлён — при `failurePolicy: Fail` это
заморозка деплоев по всему кластеру, так что аддоны с webhook'ами идут первыми.

---

## Blue-Green обновления кластера

```
           DNS / global LB (weighted)
            /                     \
   blue cluster 1.30          green cluster 1.31
   (current prod)             (built from IaC + GitOps)
        |                           |
   shared data stores (RDS, MSK, S3) — outside both clusters
```

| | Обновление кластера на месте | Blue-green кластер |
|---|---|---|
| Скачок версии за изменение | 1 минорная версия | Любой (новый кластер строится на цели) |
| Откат | Только узлы; CP не может даунгрейдиться | Сдвинуть трафик обратно |
| Стоимость во время миграции | Surge-узлы | ~2× кластер на период выдержки |
| Предусловия | — | Всё в IaC/GitOps; stateless-нагрузки или внешнее состояние; секреты, DNS, IAM на кластер (политика доверия IRSA содержит эмитента OIDC кластера) |
| Stateful-нагрузки | Остаются на месте | Миграция данных или внешние хранилища |
| Типичное применение | Рутинные минорные версии | Многошаговый догоняющий апгрейд, смена CNI/архитектуры, недоверенный путь обновления |

- **Сдвиг трафика** — взвешенный Route 53 / global LB, 5% → 25% → 100%, с дашбордами SLO на
  кластер. См. `../../03-cloud-aws/deep-dives/route53-and-dns-strategies.deep-dive.md`.
- **Идентичность** — роли IRSA доверяют конкретному провайдеру OIDC на кластер; green-кластеру
  нужно добавить своего провайдера в политику доверия каждой роли (EKS Pod Identity избегает
  правок доверия на кластер).

**Подводный камень:** blue-green работает, только если кластер действительно воспроизводим из
кода — первая попытка обычно обнаруживает ресурсы, применённые вручную (секреты, CRD, ConfigMap,
отредактированный на месте), существующие только в blue.

---

## Откат — это в основном продвижение вперёд

| Слой | Можно откатить? | Как |
|---|---|---|
| Управляемый control plane | **Нет** | Продвигаться вперёд с исправлениями; или blue-green на кластер старой версии |
| Control plane kubeadm | В целом не поддерживается | Восстановление снапшота etcd + старые статические манифесты — disaster recovery, не откат |
| Узлы | **Да** | Старый AMI / launch template / закрепление AMI NodePool; drain новых узлов |
| Аддоны | Обычно | Предыдущая версия аддона (проверьте изменения CRD) |
| Нагрузки | Да | Откат GitOps |
| Изменения версии API в манифестах | Да | Обе — старая и новая — обслуживаются в окне устаревания |

- **Оговорка восстановления etcd** — восстановление снапшота до обновления откатывает *всё*
  состояние кластера к тому моменту, не только версию; всё созданное с тех пор теряется.

> **Ключевая мысль:** обратимые части обновления — это узлы и аддоны. Проектируйте план так,
> чтобы необратимый шаг (control plane) был маленьким, ранним и предварён каждой проверкой,
> какую вы можете запустить.

**Подводный камень:** обновление узлов первыми — не лазейка для побега — kubelet'ы никогда не
могут быть новее API server'а, так что план «сначала узлы, CP позже» выходит за рамки политики
skew.

---

## Разобранный пример: удалённый API найден три недели спустя

1. Команда платформы обновляет кластер с 1.21 до 1.23, по одной минорной версии за раз.
   Обновление завершается чисто; все нагрузки продолжают работать.
2. Три недели спустя разработчик добавляет аннотацию в Ingress и запускает `kubectl apply -f
   ingress.yaml` — файл, не тронутый больше года.
3. Apply падает: `error: unable to recognize "ingress.yaml": no matches for kind "Ingress" in
   version "networking.k8s.io/v1beta1"`.
4. **Первопричина** — `networking.k8s.io/v1beta1` Ingress был удалён в **1.22**. Шаг 1.21 → 1.22
   сделал манифест неприменимым; *работающий* Ingress остался нетронутым, так что ничего не
   ломалось, пока бездействующий файл не был переприменён. Чеклист перед обновлением проверял
   только живые нагрузки.
5. **Немедленное исправление** — изменить `apiVersion` на `networking.k8s.io/v1`, добавить
   `pathType` в каждый путь, переписать `backend.serviceName/servicePort` в
   `backend.service.name/port.number`, переприменить.
6. **Исправление процесса** — `pluto` как обязательный gate CI на каждом манифесте,
   отрендеренном чарте и оверлее Kustomize, против каждой промежуточной версии; алерт на
   `apiserver_requested_deprecated_apis` для живых вызывающих.

| Проверка, которая выполнялась | Поймала бы это? |
|---|---|
| «Все нагрузки Running после обновления» | Нет — объект был здоров |
| Live-скан `kubent` | Только через аннотацию `last-applied-configuration`, если она есть |
| `pluto detect-files` на репозитории | **Да** |
| Метрика устаревшего API | Нет — файл не применялся с момента старта API server'а |

**Подводный камень:** контроллеры GitOps делают этот сбой *быстрее*, не реже — Argo CD
ресинкает бездействующий манифест сразу после обновления, и Application переходит в
`SyncFailed` в течение минут.

---

## Разобранный пример: тайминг rollout узлов и застрявший drain

**Настройка:** managed node group из 60 узлов в 3 AZ, прокатка на новый AMI. Цикл на узел:
запуск 3 мин, drain 4 мин (самый долгий grace period 120 с + перепланирование), завершение
1 мин.

| `maxUnavailable` | Параллельных узлов | Батчей | Время на батч | Всего |
|---|---|---|---|---|
| 1 (дефолт) | 1 | 60 | ~8 мин | **~8 ч** |
| 6 (10%) | 6 | 10 | ~8 мин | **~80 мин** |
| 15 (25%) | 15 | 4 | ~9 мин | **~36 мин**, нужен запас в 15 узлов |

**Застрявший drain во время прогона:**

1. Статус обновления зависает на узле 23 на 15 минут, затем падает с `PodEvictionFailure`.
2. **Гипотеза: блокирует PDB.**
   ```bash
   kubectl get pdb -A | awk '$5==0'
   # payments  ledger-pdb  3  N/A  0
   ```
   У `ledger` 3 реплики, `minAvailable: 3`. **ПОДТВЕРЖДЕНО.**
3. **Почему это прошло раньше** — предыдущий rollout AMI выполнялся до того, как PDB был
   ужесточён.
4. **Варианты:**
   - Изменить PDB на `maxUnavailable: 1` (требует, чтобы приложение переносило 2/3) —
     правильное исправление.
   - Временно масштабировать `ledger` до 4, чтобы `minAvailable: 3` допускал одно нарушение.
   - `--force` в обновлении node group — обходит все PDB по всему флоту; неприемлемо для
     кворумных нагрузок.
5. **Верификация** — `ALLOWED DISRUPTIONS` = 1; перезапустить обновление; drain продолжается.

> **Ключевая мысль:** общее время rollout'а узлов ≈ (узлы ÷ параллелизм) × цикл на узел, и цикл
> на узел доминируется самым медленным grace period плюс любые ожидания PDB — измеряйте оба,
> прежде чем выбирать окно обслуживания.

**Подводный камень:** привязанные к зоне тома (EBS) означают, что дренированные поды
StatefulSet могут перепланироваться только на новые узлы в *той же AZ* — если surge-ёмкость
попадает в другие зоны, drain завершается, но поды остаются в Pending.

---

## Режимы сбоев во время обновлений

| Сбой | Симптом | Предотвращение / диагностика |
|---|---|---|
| Удалённый API в бездействующем манифесте | Apply / sync падает после обновления | `pluto` против каждого шага |
| Webhook несовместим или недоступен | Все создания подов падают с `failed calling webhook` | Сначала обновить движки политик; `namespaceSelector` исключает системные namespace |
| PDB с 0 разрешённых disruption'ов | Drain зависает, обновление узла падает после 15 мин (EKS) | Аудит PDB перед запуском |
| Surge-узлы не могут запуститься | Обновление застряло на scale-up | Квоты EC2, свободные IP подсети |
| CNI несовместим с новым kubelet | Новые узлы `NotReady`, `cni plugin not initialized` | Обновить аддон CNI перед узлами |
| Дефолт функции переключился (beta → включено) | Поведенческое изменение без изменения манифеста | Читать «Urgent Upgrade Notes»; выдержка на тестовом кластере |
| Сертификаты истекли (kubeadm, не обновлялся >1 года) | `x509: certificate has expired` | Регулярные обновления ротируют сертификаты; `kubeadm certs check-expiration` |
| Stored-version не мигрирован | Обновление оператора падает, удаление версии CRD заблокировано | Проверка `status.storedVersions` |
| Skew клиента (старый kubectl/client-go в CI) | Поля тихо отбрасываются, ошибки unknown-kind | Закреплять клиент по минорной версии кластера |
| ОС узла на cgroup v1 | kubelet отказывается стартовать на более новых версиях | Сначала перейти на образы cgroup v2 |

**Подводный камень:** обновления чаще всего падают в компонентах *вокруг* Kubernetes —
webhook'ах, CNI, CSI, операторах — не в самом Kubernetes. Инвентаризируйте аддоны так же
тщательно, как версии API.

---

## Практический runbook обновления

| № | Шаг | Инструмент / команда | Условие прохода |
|---|---|---|---|
| 1 | Прочитать changelog каждого шага (Urgent Upgrade Notes, устаревания) | CHANGELOG-1.xx.md | Рассмотрено |
| 2 | Просканировать живых вызывающих | `apiserver_requested_deprecated_apis`, EKS insights | Ноль по удалённым API |
| 3 | Просканировать живые объекты | `kubent --target-version <hop>` | Чисто |
| 4 | Просканировать Git / Helm / Kustomize | `pluto detect-files`, `pluto detect-helm` | Чисто |
| 5 | Проверить совместимость аддонов | Матрица аддонов провайдера, документация CNI/CSI/движка политик | Совместимо с целью |
| 6 | Аудит PDB | `kubectl get pdb -A` → `ALLOWED 0` | Ничего не блокирует |
| 7 | Проверить ёмкость для surge | Квоты EC2, свободные IP подсети | Запас ≥ surge |
| 8 | Бэкап | Снапшот etcd (self-managed), Velero (`kubernetes-backup-and-dr-velero.deep-dive.md`) | Восстановимо |
| 9 | Обновить на non-prod кластере той же формы; выдержка | — | SLO стабильны ≥ 24 ч |
| 10 | Обновить control plane | `kubeadm upgrade apply` / CLI провайдера через pipeline | `/readyz` зелёный |
| 11 | Обновить аддоны | Аддоны провайдера / Helm | Поды Ready |
| 12 | Прокатить узлы | Surge / drift Karpenter / blue-green пул | Все узлы на цели |
| 13 | Проверить | `kubectl get nodes -o wide`, smoke-тесты, error budget | Зелёно |
| 14 | Уборка | Удалить старые node group/AMI, мигрировать stored versions | — |

**Подводный камень:** шаг 9 валидирует только то, что содержит non-prod кластер — оператор или
webhook, существующий только в prod и отсутствующий в staging, — это как раз тот компонент,
который ломается в production.

---

## Вопросы для собеседования и повторения

1. Сформулируйте политику version skew для kube-apiserver, controller-manager, kubelet и
   kubectl. Что изменилось в 1.28?
2. Почему API server должен обновляться раньше kubelet'ов? Почему kubelet'ы могут отставать
   больше всех?
3. Кластер на 1.27 и должен достичь 1.31. Сколько обновлений control plane и сколько минимум
   rollout'ов узлов возможно в рамках политики skew?
4. Объясните, почему удалённая версия API не ломает работающие объекты, но ломает следующий
   apply.
5. Сравните `kubent`, `pluto` и метрику `apiserver_requested_deprecated_apis`. Какое слепое
   пятно у каждого?
6. Как `kubectl drain` взаимодействует с PDB? Приведите две формы PDB, навсегда блокирующие
   drain.
7. Что решает `unhealthyPodEvictionPolicy: AlwaysAllow`?
8. Проведите по фазам обновления managed node group EKS. Что происходит после 15 минут
   выселения, заблокированного PDB?
9. Оцените время rollout'а для 90 узлов при `maxUnavailable: 1` против 10% с циклом на узел
   8 минут.
10. Что такое `status.storedVersions` у CRD и почему это блокирует удаление версии?
11. Какие аддоны следует обновлять перед control plane, и почему admission-webhook'и — самый
    высокий риск?
12. Когда blue-green обновление кластера стоит своей цены? Что ломается с IRSA?
13. Можно ли откатить обновление control plane EKS? Что *можно* откатить?
14. Почему пропуск минорных версий не поддерживается, даже когда целевой набор API выглядит
    совместимым?
15. Как Karpenter выполняет обновления узлов, и как бюджеты disruption их ограничивают?
