# Kubernetes — Шпаргалка

## Control Plane, узлы и etcd

| Пункт | Факт |
|---|---|
| kube-apiserver | Единственный компонент, трогающий etcd; authn → authz → mutating → schema → validating → etcd |
| scheduler / controller-manager | Leader-elected через `Lease` в `kube-system` |
| cloud-controller-manager | LB'ы, метаданные узлов, маршруты |
| kubelet | Запускает поды, привязанные к его узлу; отсутствие node lease → `NotReady` |
| `Pending`, нет `nodeName` | Сторона планировщика; привязан, но не стартует = сторона kubelet/CNI/CSI |
| Кворум etcd | floor(n/2)+1 — 3 терпит 1, 4 терпит 1, 5 терпит 2 |
| `--quota-backend-bytes` | 2 GiB по умолчанию, ~8 GiB максимум; превышение → `NOSPACE`, read-only |
| Макс. размер запроса | ~1.5 MiB |
| WAL fsync / backend commit p99 | < 10 мс / < 25 мс |
| Compaction vs defrag | apiserver компактит каждые 5 мин (логически); `etcdctl defrag` освобождает диск |

## API Machinery

| Концепция | Ключевой факт |
|---|---|
| Устаревшее обновление | `409 Conflict` → повторный GET, retry |
| Истёкший watch | `410 Gone` → relist |
| Informer | Reflector → DeltaFIFO → Indexer cache → handlers → workqueue |
| Server-side apply | `managedFields`; конфликт, если не `--force-conflicts` |
| Finalizers | Устанавливается `deletionTimestamp`; объект остаётся, пока finalizers не опустеют |
| ownerReferences | GC каскад `background` (дефолт) / `foreground` / `orphan` |
| APF | `FlowSchema` → `PriorityLevelConfiguration`; переполнение → `429` |
| Контроллеры | Level-triggered; `observedGeneration` = spec учтён |

## Рабочие нагрузки

| | Deployment | StatefulSet | DaemonSet | Job/CronJob |
|---|---|---|---|---|
| Идентичность | Взаимозаменяемая | Стабильный ординал | Один на узел | Эфемерная |
| Хранилище | Общее/эфемерное | PVC на ординал, сохраняется | Варьируется | Эфемерное |
| Порядок | Неупорядоченный | Последовательный по умолчанию | Привязан к узлам | `parallelism`/`completions` |
| Обновление | RollingUpdate / Recreate | RollingUpdate (`partition`) / OnDelete | RollingUpdate / OnDelete | Новый Job на каждый запуск |
| Применение | Stateless API | БД, системы кворума | Агенты узла | Batch/по расписанию |

| Дефолт / поведение | Значение |
|---|---|
| Deployment `maxSurge` / `maxUnavailable` | 25% / 25% |
| `progressDeadlineSeconds` | 600 (без авто-отката) |
| `revisionHistoryLimit` | 10 |
| `terminationGracePeriodSeconds` | 30, включая `preStop` |
| Потолок CrashLoopBackOff | 5 мин |
| Native sidecar | Init-контейнер + `restartPolicy: Always` (GA 1.33) |
| Job `backoffLimit` | 6 |
| CronJob `concurrencyPolicy` | `Allow` — используйте `Forbid` для бэкапов |
| CronJob с более чем 100 пропущенными расписаниями | Warning `TooManyMissedTimes`, последний запуск всё равно стартует |
| StatefulSet DNS | `<pod>.<headless-svc>.<ns>.svc.cluster.local` |
| StatefulSet `partition: N` | Обновляются только ординалы ≥ N |
| StatefulSet со сломанной ревизией | Откатить + удалить зависший под |

## Services, DNS и CNI

| Тип / поле | Поведение |
|---|---|
| ClusterIP / NodePort / LoadBalancer | Внутренний VIP / порт 30000–32767 на узлах / облачный LB |
| ExternalName / Headless | CNAME, без прокси / DNS возвращает IP подов |
| `externalTrafficPolicy: Local` | Сохраняет исходный IP; узлы без endpoint'ов проваливают LB-проверки |
| `sessionAffinity: ClientIP` | Липкая сессия, по умолчанию 10800 с |
| `ndots:5` | Внешний FQDN → 4–5 запросов; используйте завершающую точку |
| Пустое совпадение селектора | Пустой EndpointSlice, DNS всё ещё резолвится |
| Overlay (VXLAN/Geneve) | Любой underlay; MTU −50 для VXLAN |
| Native routing / облачные VPC IP | Без инкапсуляции / поды — это VPC IP, лимиты ENI ограничивают макс. число подов |
| kube-proxy iptables / IPVS / nftables | Последовательные цепочки / хеш O(1) / инкрементальный, GA 1.33 |
| eBPF (Cilium) | Заменяет kube-proxy |
| Периодические таймауты | `conntrack -S` `insert_failed`, гонки DNS UDP |

## Network Policy и Gateway API

| Правило | Значение |
|---|---|
| Ни одна политика не выбирает под | Всё разрешено в этом направлении |
| Любая политика выбирает под | Default-deny для этого направления; объединение разрешений |
| `namespaceSelector` + `podSelector` в одном элементе / раздельно | AND / OR |
| Default-deny egress | Должен разрешать UDP/TCP 53 к kube-dns |
| CNI без обеспечения | Политики — no-op'ы |

| | Ingress | Gateway API |
|---|---|---|
| Роли | Один объект | GatewayClass / Gateway / Route |
| Split, совпадение по заголовку | Аннотации | `backendRefs.weight`, `matches`, `filters` |
| Межнамспейсный | Не определено | `allowedRoutes`, `ReferenceGrant` |
| Отладка | Логи контроллера | Статус `Accepted` / `ResolvedRefs` / `Programmed` |

## Config, Secrets и хранилище

| Пункт | Факт |
|---|---|
| Размер ConfigMap/Secret | 1 MiB |
| Хранение Secret | Base64, не зашифровано без `EncryptionConfiguration` (KMS v2) |
| Обновление смонтированного / env-переменные, `subPath` | ~1 мин / никогда без рестарта |
| `imagePullSecrets` | Тот же namespace, что и под |
| Sidecar'ы контроллера CSI | external-provisioner, -attacher, -resizer, -snapshotter |
| Вызовы CSI на узле | NodeStageVolume (форматирование, глобальный mount) → NodePublishVolume (bind mount) |
| `volumeBindingMode` | `Immediate` по умолчанию; `WaitForFirstConsumer` для зональных дисков |
| `reclaimPolicy` | `Delete` по умолчанию для динамического; `Retain` сохраняет диск |
| Расширение | `allowVolumeExpansion: true`; только рост |
| Восстановление снапшота / клон | PVC `dataSource` |
| Медленный mount большого тома | `fsGroupChangePolicy: OnRootMismatch` |
| `Multi-Attach error` | RWO всё ещё прикреплён к мёртвому узлу, ~6 мин |
| RWO / ROX / RWX / RWOP | Один УЗЕЛ rw / много ro / много rw / один ПОД rw (GA 1.29) |

## Планирование и квоты

| Пункт | Факт |
|---|---|
| Фреймворк | PreFilter → Filter → PostFilter (preempt) → Score → Reserve → Permit → Bind |
| Node affinity vs taints | Под притягивается к узлу / узел отталкивает под — выделенным узлам нужно и то, и другое |
| `NoSchedule` / `PreferNoSchedule` / `NoExecute` | Блокирует новые / мягко / также выселяет работающие |
| Толерантность not-ready/unreachable | 300 с по умолчанию |
| `maxSkew` | Макс. разница числа подов между доменами |
| `matchLabelKeys: [pod-template-hash]` | Распределение по ревизии rollout'а |
| `IgnoredDuringExecution` | Не применяется повторно к работающим подам |
| Preemption | Устанавливает `nominatedNodeName`; PDB best-effort |
| ResourceQuota на cpu/memory | Поды без requests отклоняются — добавьте дефолты LimitRange |

## Пробы, ресурсы и QoS

| Пункт | Факт |
|---|---|
| liveness / readiness / startup | Рестарт / убрать из endpoint'ов / придержать остальные |
| Дефолты проб | период 10 с, таймаут 1 с, failureThreshold 3 |
| Бюджет startup | `failureThreshold × periodSeconds` |
| CPU сверх лимита | Throttle каждые 100 мс CFS-периода, никогда не убивается |
| Память сверх лимита | OOM-killed, exit 137 |
| Эфемерное хранилище сверх лимита | Выселяется |
| Allocatable | Capacity − kube-reserved − system-reserved − порог выселения |
| Дефолты жёсткого выселения | `memory.available<100Mi`, `nodefs<10%`, `imagefs<15%`, `inodesFree<5%` |
| In-place resize | GA с 1.35 |

| QoS | Условие | `oom_score_adj` | Выселяется |
|---|---|---|---|
| Guaranteed | requests == limits, CPU + память, все контейнеры | -997 | Последним |
| Burstable | Некоторые requests/limits | 3–999 | В середине |
| BestEffort | Отсутствуют | 1000 | Первым |

## Автомасштабирование, PDB и стоимость

| | HPA | VPA | Cluster Autoscaler | Karpenter |
|---|---|---|---|---|
| Масштабирует | Реплики | Requests | Группы узлов | Узлы, любой тип инстанса |
| Opt-out | — | `updateMode: Off` | `safe-to-evict: "false"` | `karpenter.sh/do-not-disrupt: "true"` |

| Параметр | Значение |
|---|---|
| Формула HPA | `ceil(current × currentMetric / target)`, % от request |
| HPA sync / допуск / окно scale-down | 15 с / 0.1 / 300 с |
| CA scale-down | < 50% запрошенного в течение 10 мин |
| Консолидация Karpenter | `WhenEmptyOrUnderutilized` / `Balanced` (1.14+) / `WhenEmpty`, `consolidateAfter` |
| HPA + VPA на одной метрике | Конфликт — VPA `Off` или HPA на кастомных метриках |
| Область PDB | Только Eviction API; `kubectl delete pod` обходит |
| `ALLOWED DISRUPTIONS = 0` | Дренаж блокируется |
| Эффективность allocation / request | requests ÷ allocatable / usage ÷ requests |
| Счёт идёт по | Requests, не usage |
| Уведомление о Spot (AWS) | 2 мин |

## Безопасность, admission и tenancy

| Пункт | Факт |
|---|---|
| ClusterRole + RoleBinding | Правила ClusterRole, один namespace; `roleRef` неизменяем |
| Права уровня эскалации | `create pods`, `list secrets`, `escalate`, `bind`, `impersonate`, `nodes/proxy` |
| PSS baseline / restricted | Без host-неймспейсов, privileged, hostPath / + runAsNonRoot, drop ALL, seccomp |
| Режимы PSA | `enforce` отклоняет поды (не Deployment'ы), `audit`, `warn`; PSP удалён в 1.25 |
| Порядок admission | Mutating → schema → validating |
| Webhook `failurePolicy` / `timeoutSeconds` | `Fail` / 10 с (макс. 30) |
| ValidatingAdmissionPolicy | CEL, GA 1.30, нужен Binding |
| Дедлок webhook | Webhook `Fail`, совпадающий со своим собственным namespace |
| Hardening kubelet | Anonymous выключен, `authorization.mode: Webhook`, порт 10255 выключен |
| Спектр tenancy | Namespace → RuntimeClass sandbox → vcluster → пулы узлов → кластер на тенанта |

## CRD, бэкап и обновления

| Пункт | Факт |
|---|---|
| Версии CRD | Много served, одна `storage`; conversion `None` / `Webhook` |
| CRD без контроллера / удаление CRD | Хранится, инертен / удаляет все его CR |
| Снапшот etcd | Весь кластер, только для самоуправляемых |
| Объекты Velero / CSI / FS (Kopia) | Любой кластер / быстро у того же провайдера / портативно, медленнее |
| TTL Velero по умолчанию | 720ч |
| Восстановление существующего Velero | Пропускается, если не `--existing-resource-policy=update` |
| App-consistent бэкап | `pre.hook.backup.velero.io/command` |
| Сдвиг версии kubelet | Та же до −3 минор (1.28+), никогда новее |
| Сдвиг controller-manager / kubectl | Та же или −1 / ±1 |
| Удалено в 1.16 / 1.22 / 1.25 | `extensions/v1beta1` / Ingress + CRD `v1beta1` / PSP, CronJob + PDB `v1beta1` |
| Обнаружение устаревшего | `apiserver_requested_deprecated_apis`, pluto, kubent |

## Troubleshooting и kubectl

| Симптом / код | Первая проверка / значение |
|---|---|
| `Pending` | Причины `FailedScheduling`, квота, привязка PVC, логи autoscaler'а |
| `ContainerCreating` | IP от CNI, события attach/mount CSI |
| `CreateContainerConfigError` | Отсутствует ConfigMap/Secret/ключ |
| `CrashLoopBackOff` | `logs --previous`, `lastState`, пробы |
| Застрял `Terminating` | Finalizer без контроллера |
| Exit 126 / 127 / 137 / 143 | Не исполняемый / не найден / SIGKILL (OOM) / SIGTERM |

| Команда | Назначение |
|---|---|
| `kubectl describe pod <pod>` | События, условия — первый шаг |
| `kubectl logs <pod> --previous` | Предыдущий упавший инстанс |
| `kubectl events --for pod/<pod> --watch` | Live-события |
| `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` | Бэкенды Service |
| `kubectl auth can-i --list --as=<sa>` | Проверка RBAC |
| `kubectl debug <pod> -it --image=busybox:1.36 --target=<c>` | Эфемерный контейнер (distroless) |
| `kubectl apply -f x.yaml --dry-run=server` | Полный admission, без сохранения |
| `kubectl rollout undo deployment/x --to-revision=N` | Откат |
| `kubectl get --raw='/readyz?verbose'` | Проверки apiserver + etcd |
