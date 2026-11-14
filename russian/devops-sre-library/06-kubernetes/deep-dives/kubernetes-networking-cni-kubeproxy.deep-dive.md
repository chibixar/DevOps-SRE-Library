# Глубокое погружение: сеть Kubernetes — CNI и kube-proxy

> **Область охвата:** модель сети подов, контракт CNI и что делает плагин при создании пода,
> IPAM, overlay vs нативная маршрутизация, специфика AWS VPC CNI, реализация Service (iptables,
> IPVS, nftables, eBPF), conntrack, DNS, обеспечение NetworkPolicy и пошаговый метод диагностики
> по слоям. Контекст Tier 1: [`../kubernetes.md`](../kubernetes.md#service-и-dns) и
> [`../kubernetes.md`](../kubernetes.md#network-policy). Маршрутизация L7 север-юг:
> [`ingress-gateway-api.deep-dive.md`](ingress-gateway-api.deep-dive.md). Сетевая изоляция в
> multi-tenant кластерах: [`multi-tenancy-isolation-models.deep-dive.md`](multi-tenancy-isolation-models.deep-dive.md).
> Общие TCP/IP, MTU/PMTUD и netfilter: `02-networking` и `01-linux-systems`. Дата-плейны service
> mesh: `19-service-mesh`.

## Оглавление

- [Модель сети Kubernetes](#модель-сети-kubernetes)
- [Контракт CNI](#контракт-cni)
- [Что происходит при создании пода](#что-происходит-при-создании-пода)
- [IPAM и планирование адресов](#ipam-и-планирование-адресов)
- [Overlay vs нативная маршрутизация](#overlay-vs-нативная-маршрутизация)
- [MTU и накладные расходы инкапсуляции](#mtu-и-накладные-расходы-инкапсуляции)
- [AWS VPC CNI](#aws-vpc-cni)
- [Service и EndpointSlice](#service-и-endpointslice)
- [Режим iptables у kube-proxy](#режим-iptables-у-kube-proxy)
- [Режим IPVS у kube-proxy](#режим-ipvs-у-kube-proxy)
- [Режим nftables у kube-proxy](#режим-nftables-у-kube-proxy)
- [eBPF-дата-плейны](#ebpf-дата-плейны)
- [Политики трафика и топология](#политики-трафика-и-топология)
- [Conntrack](#conntrack)
- [DNS кластера](#dns-кластера)
- [Обеспечение NetworkPolicy](#обеспечение-networkpolicy)
- [Диагностика по слоям](#диагностика-по-слоям)
- [Режимы сбоев](#режимы-сбоев)
- [Вопросы для собеседования / повторения](#вопросы-для-собеседования--повторения)

---

## Модель сети Kubernetes

Kubernetes определяет жёсткие требования и оставляет *как именно* их реализовать на усмотрение CNI-плагина:

1. **Каждый под получает свой уникальный IP** — нет NAT между подами на одном узле или разных узлах.
2. **Поды достигают всех других подов на любом узле без NAT.**
3. **Агенты узла (kubelet) достигают всех подов на этом узле.**
4. **Поды в network namespace хоста достигают всех подов на всех узлах без NAT.**

```
              ┌────────────────────── кластер ──────────────────────┐
 узел A       │  под 10.244.1.5 ──┐                                 │   узел B
 eth0 10.0.1.10                   ├── маршрутизация узла / overlay ─►│ под 10.244.2.9
              │  под 10.244.1.6 ──┘   (без NAT: исходный IP сохраняется) │   eth0 10.0.2.20
              └──────────────────────────────────────────────────────┘
 VIP Service 10.96.0.10 ── виртуальный, существует только как правила kube-proxy/eBPF на каждом узле
```

| Сеть | Владелец | Типичный диапазон | Маршрутизируема вне кластера? |
|---|---|---|---|
| Сеть узлов | Инфраструктура (VPC/LAN) | `10.0.0.0/16` | Да |
| Сеть подов | CNI | `10.244.0.0/16` (overlay) или подсети VPC (VPC CNI) | Overlay: нет; VPC CNI: да |
| Сеть Service | `--service-cluster-ip-range` kube-apiserver | `10.96.0.0/12` | Нет — виртуальная |

- **Плоская сеть подов без NAT** — в отличие от дефолтного bridge Docker с per-host NAT; задача CNI — сделать это реальностью поверх фактической топологии.
- **Egress наружу** — трафик от подов в интернет обычно проходит через SNAT к IP узла (masquerade) со стороны CNI или kube-proxy; это вне гарантии «без NAT» модели.

**Подводный камень:** Service CIDR — не реальная сеть. Никто не отвечает на ARP для него, его нет ни в одной таблице маршрутизации, и `traceroute` к ClusterIP не показывает ничего полезного — он существует только как правила, вычисляемые на отправляющем узле.

---

## Контракт CNI

CNI (Container Network Interface) — это спецификация плюс исполняемые плагины. **Container-рантайм** (containerd, CRI-O) вызывает плагины — kubelet просит рантайм через CRI `RunPodSandbox`; после удаления dockershim (1.24) kubelet больше не вызывает CNI напрямую.

| Глагол | Когда | Версия спецификации |
|---|---|---|
| `ADD` | Sandbox создан | Все |
| `DEL` | Sandbox удалён (должен быть идемпотентным, терпеть отсутствующее состояние) | Все |
| `CHECK` | Рантайм проверяет, что конфигурация всё ещё применена | 0.4.0+ |
| `VERSION` | Проверка возможностей | Все |
| `STATUS` | Готов ли плагин принимать ADD | 1.1.0 |
| `GC` | Очистка устаревших подключений | 1.1.0 |

```bash
# Контракт вызова: переменные окружения + JSON-конфигурация на stdin, JSON-результат на stdout
CNI_COMMAND=ADD CNI_CONTAINERID=abc123 CNI_NETNS=/var/run/netns/cni-1234 \
CNI_IFNAME=eth0 CNI_PATH=/opt/cni/bin  /opt/cni/bin/bridge < /etc/cni/net.d/10-bridge.conf

ls /etc/cni/net.d/        # первый файл в лексическом порядке побеждает (например, 05-cilium.conflist)
ls /opt/cni/bin/          # бинарники плагинов: bridge, host-local, loopback, portmap, calico, cilium-cni...
```

```json
{
  "cniVersion": "1.0.0",
  "name": "k8s-pod-network",
  "plugins": [
    { "type": "calico", "ipam": { "type": "calico-ipam" }, "mtu": 1450 },
    { "type": "portmap", "capabilities": { "portMappings": true }, "snat": true },
    { "type": "bandwidth", "capabilities": { "bandwidth": true } }
  ]
}
```

- **Цепочка (chaining)** — `.conflist` запускает плагины по порядку на ADD (в обратном порядке на DEL); `portmap` реализует `hostPort`, `bandwidth` реализует аннотацию `kubernetes.io/ingress-bandwidth`.
- **Демон + бинарник** — большинство production-CNI поставляют тонкий бинарник, говорящий с агентом узла (calico-node, cilium-agent, aws-node), который выполняет IPAM, маршрутизацию и политики.

**Подводный камень:** оставшийся конфигурационный файл в `/etc/cni/net.d/` от предыдущего CNI сортируется первым и побеждает. После миграции CNI новые поды получают старую сеть — проверяйте директорию, а не только DaemonSet.

---

## Что происходит при создании пода

```
планировщик привязывает под → kubelet: SyncPod
  → CRI RunPodSandbox (containerd)
      1. создать network namespace /var/run/netns/cni-xxxx, запустить pause-контейнер
      2. CNI ADD:
         a. создать пару veth: eth0 в netns пода  ↔  cali1a2b3c / lxc12ab / vethXXXX на хосте
         b. IPAM: выделить IP пода из блока/пула узла
         c. со стороны пода: ip addr, маршрут по умолчанию (например, через 169.254.1.1 для Calico)
         d. со стороны хоста: маршрут /32 к IP пода через veth хоста, или присоединение к мосту cni0
         e. overlay: убедиться в наличии устройства VXLAN/Geneve/IPIP и записей FDB/соседей для пиров
         f. политика: запрограммировать iptables/eBPF для этого эндпоинта (на стороне агента, асинхронно)
      3. вернуть IP → kubelet → status.podIP
  → скачать образы, запустить контейнеры в netns sandbox'а
```

```bash
crictl pods --name web-7d4b9 -q | xargs crictl inspectp | jq '.info.runtimeSpec.linux.namespaces'
ip netns list                                   # созданные CNI namespace (зависит от рантайма)
pid=$(crictl inspect $(crictl ps --name web -q) | jq '.info.pid')
nsenter -t "$pid" -n ip addr                    # вид пода на свои интерфейсы
nsenter -t "$pid" -n ip route
ip route | grep 10.244.1.5                      # маршрут хоста к поду
```

| Модель на одном узле | Механизм | Примеры |
|---|---|---|
| Linux bridge | Концы veth хоста присоединены к `cni0`, поды на одном L2-сегменте | bridge-плагин, Flannel |
| Чистый L3 | маршруты `/32` на каждый veth, proxy-ARP или link-local шлюз | Calico |
| eBPF | veth + tc/eBPF-программы, перенаправляющие между эндпоинтами | Cilium |

**Подводный камень:** `FailedCreatePodSandBox ... failed to set up sandbox container network: plugin
type="calico" failed (add): ...` означает, что CNI ADD упал — под застревает в `ContainerCreating`
без логов приложения. Смотрите логи CNI-агента на *этом узле*, а не на под.

---

## IPAM и планирование адресов

| Модель IPAM | Выделение | Примеры |
|---|---|---|
| Per-node podCIDR | kube-controller-manager `--allocate-node-cidrs --cluster-cidr=10.244.0.0/16 --node-cidr-mask-size=24`; `host-local` раздаёт из `node.spec.podCIDR` | Flannel, стиль kubenet, Cilium в режиме `kubernetes` |
| Динамические блоки | Агент запрашивает блоки (у Calico дефолт `/26` = 64 IP) по мере надобности, занимает в долг при нехватке | Calico IPAM |
| Пул кластера | Оператор назначает CIDR на каждый узел из пулов | Cilium `cluster-pool` |
| Облачно-нативная | IP из подсетей VPC через ENI/вторичные диапазоны | AWS VPC CNI, GKE VPC-native (alias IP), Azure CNI |

**Разобранный пример — /24 на узел:**

- `--cluster-cidr=10.244.0.0/16`, `--node-cidr-mask-size=24` → 2^(24−16) = **256 узлов максимум**.
- Каждый узел: 256 адресов, ~254 используемых — комфортно выше дефолтного kubelet `maxPods` **110**.
- Нужна 1000 узлов? Используйте кластерный CIDR `/14` или `/25` на узел (126 используемых, всё ещё > 110).

| Диапазон | Не должен пересекаться с |
|---|---|
| Pod CIDR | VPC/LAN, пиринговые VPC, on-prem через VPN/TGW, Service CIDR |
| Service CIDR | Pod CIDR, всё, что должны достигать поды |

**Подводный камень:** пересечение pod CIDR с корпоративной или пиринговой сетью заставляет трафик к этой
сети маршрутизироваться в маршруты подов кластера. Это работает в dev и ломается на первой же
подключённой через VPN зависимости.

---

## Overlay vs нативная маршрутизация

| | Overlay (VXLAN / Geneve / IPIP) | Нативная / BGP-маршрутизация |
|---|---|---|
| Механизм | Инкапсулирует пакет пода в пакет узел-узел | Анонсирует маршруты CIDR подов (BGP) или программирует таблицы маршрутизации облака |
| Требование к underlay | Только L3-достижимость узел-узел | Фабрика с поддержкой BGP, интеграция с облачной маршрутизацией, или L2-смежность |
| Накладные расходы | CPU на энкап/декап, ниже эффективный MTU | Нет; полный MTU |
| Отлаживаемость | `tcpdump` на `eth0` показывает внешние заголовки | IP подов видны на проводе |
| Видимость для underlay | Фаерволы/flow logs видят только IP узлов | Видят реальные IP подов |
| Примеры | Flannel VXLAN, Calico VXLAN/IPIP, туннель Cilium (VXLAN/Geneve) | Calico BGP, нативная маршрутизация Cilium, AWS VPC CNI, GKE VPC-native |

| Инкапсуляция | Транспорт | Порт/протокол по умолчанию | Должен быть разрешён между узлами |
|---|---|---|---|
| VXLAN (Flannel, Cilium) | UDP | 8472 (дефолт ядра Linux) | UDP 8472 |
| VXLAN (Calico) | UDP | 4789 (IANA) | UDP 4789 |
| Geneve (опция Cilium, OVN) | UDP | 6081 | UDP 6081 |
| IPIP (Calico) | IP-протокол 4 | н/д | IP-протокол 4 (группам безопасности нужен «весь трафик» или протокол 4) |
| BGP-пиринг (Calico) | TCP | 179 | TCP 179 |
| WireGuard (шифрование Calico/Cilium) | UDP | 51820 (Calico), 51871 (Cilium) | этот UDP-порт |

- **Режим Calico `CrossSubnet`** — инкапсулировать только между узлами в разных подсетях, маршрутизировать нативно внутри подсети: стоимость overlay только там, где нужна.
- **Нативная облачная маршрутизация** — таблицы маршрутизации VPC имеют лимит маршрутов на таблицу (дефолт AWS 50, настраивается), что ограничивает дизайны «один маршрут на узел».

**Подводный камень:** группа безопасности AWS, разрешающая «весь TCP и UDP» между узлами, всё равно
сбрасывает Calico IPIP — протокол 4 не является ни тем, ни другим. Симптом: трафик подов на одном узле
работает, межузловой — нет.

---

## MTU и накладные расходы инкапсуляции

| Инкапсуляция | Накладные расходы (underlay IPv4) | MTU пода при underlay 1500 | MTU пода при 9001 (AWS jumbo) |
|---|---|---|---|
| Нет (нативная) | 0 | 1500 | 9001 |
| IPIP | 20 | 1480 | 8981 |
| VXLAN | 50 | 1450 | 8951 |
| Geneve | 50 + опции | ≤ 1450 | ≤ 8951 |
| WireGuard | 60 (IPv4) / 80 (IPv6) | 1440 | 8941 |
| VXLAN + WireGuard | 110 | 1390 | 8891 |

- **Почему это ломается** — если MTU пода игнорирует накладные расходы, полноразмерные пакеты превышают MTU underlay после инкапсуляции и фрагментируются или отбрасываются. Если ICMP «fragmentation needed» фильтруется, PMTUD падает и соединения зависают (см. `02-networking`).
- **AWS** — jumbo-кадры (9001) работают внутри VPC; трафик, выходящий через IGW, VPN или межрегиональный пиринг, ограничен 1500, Transit Gateway — 8500. MTU пода 8951, говорящий через VPN, нуждается в работающем PMTUD или MSS clamping.

**Классический симптом — «маленькие запросы работают, большие зависают»:** TLS-рукопожатия завершаются, `curl` к маленькому эндпоинту работает, загрузки файлов или большие ответы зависают.

```bash
nsenter -t "$pid" -n ip link show eth0 | grep -o 'mtu [0-9]*'
ping -M do -s 1422 10.244.2.9     # 1422 + 28 = 1450: должно пройти на VXLAN/1500
ping -M do -s 1472 10.244.2.9     # 1472 + 28 = 1500: должно упасть с "message too long" или отброситься
tcpdump -ni eth0 'icmp[icmptype] == 3 and icmp[icmpcode] == 4'   # сообщения frag-needed
```

**Подводный камень:** изменение конфигурации MTU CNI затрагивает только **новые** поды (veth создаётся на ADD). После изменения MTU старые и новые поды расходятся, пока не будет пересоздан каждый под.

---

## AWS VPC CNI

Дефолтный CNI в EKS назначает подам **реальные VPC IP** от ENI, прикреплённых к узлу — без overlay;
группы безопасности, flow logs и маршрутизация VPC видят IP подов напрямую.

```
EC2-узел (m5.large: 3 ENI × 10 IPv4 каждый)
 ├── eth0 (первичный ENI)   первичный IP = IP узла, 9 вторичных IP → поды
 ├── eth1 (вторичный ENI) 1 первичный (не используется подами) + 9 вторичных → поды
 └── eth2 (вторичный ENI) 1 первичный + 9 вторичных → поды
 aws-node (ipamd) держит тёплый пул ENI/IP; поды получают IP из пула на CNI ADD
```

**Формула максимального числа подов (режим вторичных IP):** `ENI × (IPv4 на ENI − 1) + 2`

| Инстанс | ENI | IPv4/ENI | Макс подов (вторичные IP) | Prefix delegation (/28 = 16 IP на слот) |
|---|---|---|---|---|
| t3.medium | 3 | 6 | 3×5+2 = **17** | 3×(5×16)+2 = 242 → ограничено 110 |
| m5.large | 3 | 10 | 3×9+2 = **29** | 3×(9×16)+2 = 434 → ограничено 110 |
| m5.4xlarge | 8 | 30 | 8×29+2 = **234** | ограничено 110 (< 30 vCPU) |

- **Prefix delegation** (`ENABLE_PREFIX_DELEGATION=true`, VPC CNI 1.9+, инстансы Nitro) — назначает префиксы `/28` на слот ENI; EKS рекомендует максимум 110 подов для < 30 vCPU и 250 выше. Требует непрерывных свободных блоков `/28` в подсети — фрагментированные подсети не могут выделить их.
- **Настройка тёплого пула** — `WARM_ENI_TARGET` (дефолт 1), `WARM_IP_TARGET`, `MINIMUM_IP_TARGET`, `WARM_PREFIX_TARGET`. Дефолты удерживают IP целого запасного ENI на узел — большое число узлов сжигает пространство подсети.
- **Кастомная сеть** — `AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true` + `ENIConfig` на каждую AZ помещает ENI подов в отдельные подсети (например, вторичный CIDR `100.64.0.0/10`); первичный ENI тогда не используется для подов, снижая максимум подов.
- **Группы безопасности для подов** — `ENABLE_POD_ENI=true` + `SecurityGroupPolicy`; поды получают branch ENI на trunk ENI, ограничено типом инстанса.
- **SNAT** — трафик подов, выходящий из VPC, проходит SNAT к первичному IP узла, если не `AWS_VPC_K8S_CNI_EXTERNALSNAT=true` (использовать вместе с NAT gateway).

```bash
kubectl describe node <node> | grep -A6 'Allocatable:'          # pods: 29
aws ec2 describe-instance-types --instance-types m5.large \
  --query 'InstanceTypes[].NetworkInfo.{ENIs:MaximumNetworkInterfaces,IPv4PerENI:Ipv4AddressesPerInterface}'
kubectl -n kube-system get ds aws-node -o jsonpath='{.spec.template.spec.containers[0].env}' | jq
kubectl -n kube-system logs ds/aws-node -c aws-node | grep -iE 'insufficient|failed to assign'
```

**Подводный камень:** «у узла полно CPU/памяти, поды застряли в `ContainerCreating` с `failed to
assign an IP address to container`» — у узла или **подсети** кончились IP. Проверьте
`AvailableIpAddressCount` на подсетях, а не только лимит ENI узла.

---

## Service и EndpointSlice

```
Service (spec.selector app=web, port 80 → targetPort 8080)
   │ контроллер EndpointSlice (kube-controller-manager)
   ▼
EndpointSlice web-abc12 (≤ 100 эндпоинтов на слайс по умолчанию)
   endpoints: [{addresses:[10.244.1.5], conditions:{ready:true,serving:true,terminating:false}, zone: a}, ...]
   │ наблюдается kube-proxy / Cilium на каждом узле
   ▼
правила node-local дата-плейна: VIP:80 → {10.244.1.5:8080, 10.244.2.9:8080, ...}
```

| Тип Service | Что программируется |
|---|---|
| `ClusterIP` | VIP:порт → эндпоинты, на каждом узле |
| `NodePort` | ClusterIP + IP каждого узла:nodePort (30000–32767) → эндпоинты |
| `LoadBalancer` | NodePort + облачный LB, указывающий на узлы (или напрямую на IP подов в режимах IP-target, например, AWS LB Controller `target-type: ip`) |
| `ExternalName` | Только DNS CNAME; без проксирования |
| Headless (`clusterIP: None`) | DNS A-записи на каждый готовый под; без VIP |

- **Условия EndpointSlice** — `ready` (serving и не terminating), `serving` (readiness проходит), `terminating`. Terminating-но-serving эндпоинты используются как fallback, когда готовых эндпоинтов нет (ProxyTerminatingEndpoints, GA 1.28).
- **`--max-endpoints-per-slice`** дефолт 100 — Service с 1000 подов имеет ~10 слайсов; обновление одного пода переписывает один слайс вместо объекта Endpoints из 1000 записей.
- **Устаревший `Endpoints`** — всё ещё зеркалируется, deprecated с 1.33; усечён на 1000 эндпоинтах.

**Подводный камень:** Service с селектором, не совпадающим ни с чем, не имеет эндпоинтов; kube-proxy
программирует REJECT, так что клиенты получают `connection refused` немедленно — не таймаут. Таймауты
указывают на сетевую/policy-проблему; отказы указывают на эндпоинты или приложение.

---

## Режим iptables у kube-proxy

Дефолт на Linux. kube-proxy наблюдает за Service и EndpointSlice и программирует правила NAT.

```
PREROUTING / OUTPUT (nat)
  └─► KUBE-SERVICES
        ├─ -d 10.96.45.10/32 -p tcp --dport 80 → KUBE-SVC-ABCD   (совпадение ClusterIP)
        └─ (последнее) --dst-type LOCAL → KUBE-NODEPORTS
KUBE-SVC-ABCD   (одно правило на эндпоинт, вероятностное)
  ├─ -m statistic --mode random --probability 0.33333 → KUBE-SEP-1
  ├─ -m statistic --mode random --probability 0.50000 → KUBE-SEP-2
  └─                                                  → KUBE-SEP-3
KUBE-SEP-1: -s 10.244.1.5 → KUBE-MARK-MASQ (hairpin);  DNAT --to 10.244.1.5:8080
POSTROUTING → KUBE-POSTROUTING: MASQUERADE пакетов, помеченных 0x4000
```

```bash
iptables-save -t nat | grep -c KUBE-SEP                  # приблизительное число эндпоинтов
iptables -t nat -L KUBE-SERVICES -n | grep 10.96.45.10
iptables -t nat -L KUBE-SVC-ABCD -n                      # вероятностные правила DNAT
```

**Почему вероятности 1/3, 1/2, 1:** правило *k* из *n* срабатывает с вероятностью
`1/(n−k+1)` при условии, что более ранние правила не совпали, так что каждый эндпоинт получает 1/n в целом.

- **На соединение, не на пакет** — случайный выбор происходит на первом пакете; conntrack закрепляет остаток соединения за тем же backend'ом.
- **Без осведомлённости о нагрузке** — медленный backend получает ту же долю; долгоживущие соединения (gRPC, HTTP/2) прилипают к тому поду, в который попали первым.
- **Поведение синхронизации** — `iptables.syncPeriod` (полный ресинк 30с), `iptables.minSyncPeriod` (дефолт 1с с 1.28: батчирует изменения). С 1.28 kube-proxy пишет только изменённые цепочки (`MinimizeIPTablesRestore`, GA 1.28) вместо полной таблицы.
- **Масштабирование** — совпадение Service в `KUBE-SERVICES` — линейное сканирование; при десятках тысяч правил задержка первого пакета и время `iptables-restore` заметно растут.

**Подводный камень:** `ping <ClusterIP>` падает в режиме iptables — правила существуют только для TCP/UDP/SCTP-портов Service. Неудачный ping ничего не доказывает; тестируйте фактическим портом.

---

## Режим IPVS у kube-proxy

IPVS — L4-балансировщик нагрузки ядра: хеш-таблицы (поиск O(1)) и реальные алгоритмы планирования.

```bash
ipvsadm -Ln                              # виртуальные серверы (VIP:порт) → реальные серверы (под:порт)
ipvsadm -Ln --stats                      # счётчики соединений/пакетов на backend
ip addr show kube-ipvs0                  # каждый ClusterIP привязан к этому dummy-интерфейсу
```

| Планировщик (`ipvs.scheduler`) | Поведение |
|---|---|
| `rr` (дефолт) | Round robin |
| `lc` | Least connections |
| `dh` / `sh` | Хеширование по назначению / источнику (sticky) |
| `sed`, `nq` | Shortest expected delay, never queue |

- **Всё ещё использует iptables** — masquerade, крайние случаи NodePort и фильтрация пакетов используют iptables с ipset наряду с IPVS; это гибрид.
- **ClusterIP отвечают на ping** — потому что привязаны к `kube-ipvs0`.
- **Статус** — апстрим-разработка переместилась к nftables; режим IPVS **deprecated с 1.35** (планируется удаление) и имеет известные пробелы с более новыми функциями Service. Не выбирайте его для новых кластеров.

**Подводный камень:** повторное использование соединений IPVS — клиент, переиспользующий исходный порт после удаления backend-пода, может попасть в устаревшую запись соединения IPVS и уйти в чёрную дыру (компромиссы `net.ipv4.vs.conn_reuse_mode`). Это был давний источник прерывистых таймаутов во время rollout'ов.

---

## Режим nftables у kube-proxy

`mode: nftables` — альфа 1.29, бета 1.31, **GA 1.33**. Требует ядро 5.13+ и userspace `nft`.

| | iptables | IPVS | nftables |
|---|---|---|---|
| Поиск Service | Линейное сканирование цепочки | Хеш-таблица | Verdict-карты (хеш) |
| Обновление | Перезапись цепочек через `iptables-restore` | Netlink на каждый VS | Атомарные инкрементальные транзакции |
| Балансировка нагрузки | Вероятность random | rr/lc/sh/... | Random через `numgen` |
| Ping ClusterIP | Нет | Да | Нет |
| Статус (1.33+) | Дефолт | Deprecated (1.35) | GA, рекомендуемый путь вперёд |

```bash
nft list table ip kube-proxy | head -50
nft list map ip kube-proxy service-ips
```

**Подводный камень:** инструменты и runbook'и, которые grep'ают `iptables-save` на `KUBE-SVC`,
ничего не находят в режиме nftables. Также другое ПО, вставляющее сырые правила iptables (некоторые
CNI, хостовые фаерволы), взаимодействует иначе с kube-proxy на nftables — тестируйте перед переключением.

---

## eBPF-дата-плейны

Cilium (самый заметный; также режим eBPF у Calico) может полностью заменить kube-proxy eBPF-программами
на уровне сокетов, tc ingress/egress и XDP.

```
под connect(10.96.45.10:80)
   │ eBPF-хук cgroup/connect4 (socket-LB)
   │   поиск в LB-карте: VIP:80 → выбрать backend 10.244.2.9:8080
   │   переписать назначение сокета ОДИН РАЗ, до того как возникнет хоть один пакет
   ▼
пакеты уходят уже адресованные на 10.244.2.9 → нет DNAT на пакет, нет записи NAT в conntrack
```

| Хук | Используется для |
|---|---|
| сокетные хуки cgroup (`connect`, `sendmsg`, `recvmsg`) | LB Service на уровне сокета для клиентов внутри кластера |
| tc (`cls_bpf`) на veth/хостовых устройствах | Политика, NAT для NodePort/внешнего трафика, маршрутизация |
| XDP на NIC | Самое раннее отбрасывание / ускорение NodePort (нужна поддержка драйвера) |

```bash
cilium status --verbose | grep -i -E 'KubeProxyReplacement|Routing|Masquerading'
kubectl -n kube-system exec ds/cilium -- cilium-dbg service list     # `cilium` в-подовый CLI переименован в cilium-dbg в 1.15
kubectl -n kube-system exec ds/cilium -- cilium-dbg bpf lb list
kubectl -n kube-system exec ds/cilium -- cilium-dbg monitor --type drop
hubble observe --namespace shop --verdict DROPPED --last 50          # flow-логи с причинами drop
```

- **`kubeProxyReplacement: true`** (значение Helm; более старые значения `strict`/`partial` удалены в Cilium 1.14+ — проверьте вашу версию).
- **Observability** — причины drop (`Policy denied`, `CT: Map insertion failed`, `Stale or unroutable IP`) являются полноценными; DROP в iptables молчаливы без дополнительных правил LOG.
- **Компромиссы** — требования к версии ядра, другой набор инструментов для диагностики и быстрее меняющаяся кодовая база, чем у netfilter.

**Подводный камень:** при LB на уровне сокета `tcpdump` внутри пода никогда не показывает ClusterIP — пакеты идут прямо на IP backend'а. Диагностика «какой VIP использовало это соединение» требует Hubble, а не tcpdump.

---

## Политики трафика и топология

| Поле | Значение | Эффект | Компромисс |
|---|---|---|---|
| `externalTrafficPolicy` | `Cluster` (дефолт) | Любой узел перенаправляет на любой эндпоинт; SNAT к IP узла | Равномерное распределение; клиентский IP теряется; дополнительный хоп |
| | `Local` | Только узлы с локальным эндпоинтом принимают; без SNAT | Клиентский IP сохраняется; LB должен health-check'ать `healthCheckNodePort`; неравномерное распределение |
| `internalTrafficPolicy` | `Local` (GA 1.26) | Клиенты внутри кластера достигают только эндпоинтов на том же узле | Нет эндпоинта на узле → трафик отбрасывается |
| `trafficDistribution` | `PreferClose` (GA 1.33) | Предпочитать эндпоинты в той же зоне | Дисбаланс зон при перекошенных клиентах |
| аннотация `service.kubernetes.io/topology-mode: Auto` | 1.27+ (ранее `topology-aware-hints`) | Подсказки EndpointSlice на зону, пропорционально CPU | Отключается при слишком малом числе эндпоинтов на зону |
| `sessionAffinity: ClientIP` | таймаут дефолт 10800с | Прилипание по IP клиента | Ломается при SNAT'нутых клиентах |

**Разобранный пример — межзональная стоимость:** 3 AZ, клиентские поды равномерно распределены,
маршрутизация `Cluster` → ~2/3 трафика Service пересекает AZ. При 50 ТБ/месяц east-west-трафика
Service и стоимости межзонального трафика AWS USD 0.01/ГБ в каждом направлении, это ~33 ТБ × USD 0.02 ≈
**USD 670/месяц**; `PreferClose` срезает большую часть этого. См. [`kubernetes-cost-and-capacity-optimization.deep-dive.md`](kubernetes-cost-and-capacity-optimization.deep-dive.md).

**Подводный камень:** `externalTrafficPolicy: Local` с Deployment из 2 реплик на кластере из 20 узлов
означает, что 18 узлов проваливают health check LB — ожидаемо, но алертинг на «unhealthy LB targets»
будет срабатывать постоянно, если не нацеливаться на поды напрямую (режим IP).

---

## Conntrack

Каждое NAT'нутое соединение Service создаёт запись conntrack.

```bash
conntrack -S                                   # статистика на CPU: insert_failed, drop, early_drop
conntrack -L -d 10.96.45.10 | head             # записи для ClusterIP
sysctl net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_count
dmesg | grep 'nf_conntrack: table full, dropping packet'
```

| Настройка | Дефолт (kube-proxy) | Примечание |
|---|---|---|
| `conntrack.maxPerCore` | 32768 | `nf_conntrack_max = maxPerCore × ядра` (мин 131072) |
| `conntrack.tcpEstablishedTimeout` | 24ч | Долгоживущие простаивающие записи |
| `conntrack.tcpCloseWaitTimeout` | 1ч | |
| UDP | kube-proxy удаляет устаревшие записи UDP при исчезновении эндпоинта | Иначе клиенты UDP продолжат бить по мёртвому IP пода |

**Разобранный пример:** узел с 16 ядрами → `nf_conntrack_max` = 524,288. Узел, запускающий ingress-прокси,
обрабатывающий 20к новых соединений/с с записями `TIME_WAIT` длительностью 120с ≈ 2.4 млн записей →
таблица заполнена, случайные потери пакетов для **каждого** пода на этом узле.

- **5-секундная задержка DNS** — гонка в вставке conntrack для параллельных UDP-запросов A/AAAA от одного сокета (счётчик `insert_failed` растёт) уронила один ответ; glibc повторил попытку после 5с таймаута. Исправления в ядре появились около 5.0; смягчение: NodeLocal DNSCache, `options single-request-reopen` (glibc), TCP для DNS.

**Подводный камень:** исчерпание conntrack выглядит как случайная, специфичная для узла потеря
пакетов, затрагивающая несвязанные поды. Всегда проверяйте `conntrack -S` `drop`/`insert_failed` на узле, прежде чем винить приложение.

---

## DNS кластера

```
pod /etc/resolv.conf
  nameserver 10.96.0.10                         # Service kube-dns → поды CoreDNS
  search shop.svc.cluster.local svc.cluster.local cluster.local ec2.internal
  options ndots:5
```

**Разобранный пример — усиление `ndots:5`:** под резолвит `api.stripe.com` (2 точки < 5),
так что резолвер сначала пробует search-домены:

| # | Запрос | Результат |
|---|---|---|
| 1–2 | `api.stripe.com.shop.svc.cluster.local` A + AAAA | NXDOMAIN |
| 3–4 | `api.stripe.com.svc.cluster.local` A + AAAA | NXDOMAIN |
| 5–6 | `api.stripe.com.cluster.local` A + AAAA | NXDOMAIN |
| 7–8 | `api.stripe.com.ec2.internal` A + AAAA | NXDOMAIN (переслано вверх) |
| 9–10 | `api.stripe.com` A + AAAA | ответ |

**10 запросов вместо 2.** Решения: использовать завершающую точку (`api.stripe.com.`), задать
`dnsConfig.options: [{name: ndots, value: "2"}]`, NodeLocal DNSCache.

| Запись | Имя |
|---|---|
| Service ClusterIP | `web.shop.svc.cluster.local` → VIP |
| Headless Service | то же имя → IP каждого готового пода |
| Под StatefulSet | `web-0.web.shop.svc.cluster.local` |
| SRV | `_http._tcp.web.shop.svc.cluster.local` |

**Подводный камень:** на AWS у VPC-резолвера есть лимит на ENI (1024 пакета/с); поды CoreDNS,
пересылающие все внешние запросы с нескольких узлов, могут упереться в него и увидеть
троттлинг, таймауты поиска. NodeLocal DNSCache с кешированием распределяет и снижает нагрузку.

---

## Обеспечение NetworkPolicy

Объекты NetworkPolicy только декларативны — обеспечение полностью задача CNI, и
**плагины без поддержки политик молча принимают и игнорируют их**. Нет ошибки, нет предупреждения;
трафик течёт так, будто политики не существует (некоторые дефолтные установки Flannel исторически
не имели обеспечения).

| Правило семантики | Значение |
|---|---|
| Дефолт allow | Под, не выбранный ни одной политикой, не изолирован |
| Изоляция по направлению | Выбран политикой с `Ingress` в `policyTypes` → ingress дефолт-deny кроме того, что разрешено (так же для Egress) |
| Аддитивность | Несколько политик — объединение allow; в базовом NetworkPolicy нет deny-правил |
| Селекторы в одном элементе = AND | `- namespaceSelector: ... podSelector: ...` (тот же элемент списка) |
| Отдельные элементы = OR | `- namespaceSelector: ...` и `- podSelector: ...` (два элемента) |
| Обратный трафик | Неявно разрешён (с учётом состояния) |
| `ipBlock` | Для внешних для кластера CIDR; IP подов за SNAT непредсказуемы |
| `endPort` | Диапазоны портов, GA 1.25 |

```yaml
# Default-deny egress плюс DNS — забыть правило DNS ломает каждый поиск имени
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny-egress, namespace: shop }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }     # AND: тот же элемент
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
```

| Обеспечивающий компонент | Механизм | Расширенные CRD политик |
|---|---|---|
| Calico | iptables или eBPF на эндпоинт нагрузки | `NetworkPolicy`/`GlobalNetworkPolicy` с deny, порядком, FQDN (enterprise) |
| Cilium | eBPF на основе идентичности (метки → числовая идентичность) | `CiliumNetworkPolicy` с L7 (HTTP/DNS) и `toFQDNs` |
| AWS VPC CNI | Агент сетевой политики eBPF (VPC CNI 1.14+, opt-in) | Только базовый NetworkPolicy |
| Уровень кластерного администратора | `AdminNetworkPolicy` / `BaselineAdminNetworkPolicy` (CRD sig-network policy-api, v1alpha1) | Приоритеты deny/pass выше namespace-политик, зависит от реализации |

- **Непрерывная переоценка** — под, получающий или теряющий метку, немедленно меняет свою эффективную политику без изменения объекта NetworkPolicy.
- **Политика на порту, не на Service** — правила совпадают с портом **пода** (`targetPort`), после DNAT, никогда с портом Service.

```bash
# Проверить обеспечение — не доверяйте тому, что объект существует
kubectl -n shop run np-test --rm -it --image=nicolaka/netshoot --restart=Never -- \
  curl -m 2 -sS http://payments.payments.svc.cluster.local:8080/health
```

**Подводный камень:** политика, разрешающая `port: 80`, когда Service маппит `80 → 8080`, блокирует всё —
политика видит 8080. Пишите политики против портов контейнера.

---

## Диагностика по слоям

Под A не может достичь Service B: пройдите путь по порядку и отметьте каждый слой доказательством.

```
контейнер A → netns A (resolv.conf, маршруты, MTU) → [egress NetworkPolicy на A]
  → дата-плейн узла A (Service DNAT: iptables/IPVS/nft/eBPF; conntrack)
  → узел A → узел B (overlay/маршрутизация; SG/NACL/фаервол; MTU)
  → [ingress NetworkPolicy на B] → netns B → контейнер B, слушающий на targetPort
```

| # | Слой | Вопрос | Команда |
|---|---|---|---|
| 1 | DNS | Резолвится ли имя в VIP? | `nslookup web.shop.svc.cluster.local` с пода A |
| 2 | Эндпоинты | Есть ли у Service готовые эндпоинты? | `kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o wide` |
| 3 | Backend | Отвечает ли под напрямую по IP? | `curl -m2 <podIP>:<targetPort>` с пода A |
| 4 | Правило Service | Запрограммирован ли VIP на узле A? | `iptables-save -t nat \| grep <VIP>` / `nft list ruleset` / `cilium-dbg service list` |
| 5 | Политика | Выбирает ли какая-то политика A (egress) или B (ingress)? | `kubectl get netpol -A`, Hubble drops, CRD политик Calico/Cilium — сравнить с известно-рабочим пиром |
| 6 | Узел-узлу | Может ли узел A достичь узла B на порту encap / CIDR подов? | `tcpdump -ni eth0 udp port 8472` на обоих узлах |
| 7 | Облачная сеть | SG / NACL (оба направления, эфемерные порты) / таблицы маршрутизации / TGW | Консоль облака или CLI; VPC flow logs |
| 8 | MTU | Проходят ли большие пакеты? | `ping -M do -s <размер>` |
| 9 | Conntrack | Drop/insert failures на любом узле? | `conntrack -S` |

```bash
kubectl debug -it pod/web-7d4b9 --image=nicolaka/netshoot --target=web     # эфемерный контейнер в netns пода
kubectl debug node/ip-10-0-1-23 -it --image=nicolaka/netshoot               # netns хоста в /host
tcpdump -ni any host 10.244.2.9 and port 8080
```

> **Ключевая мысль:** шаг 3 делит проблему пополам. IP пода работает, но VIP — нет →
> слой Service/kube-proxy/eBPF. IP пода тоже не работает → маршрутизация, политика, облачная сеть или приложение.

**Подводный камень:** образы distroless-приложений не имеют shell или curl — используйте `kubectl debug`
с эфемерным контейнером (`--target` разделяет process namespace), а не `exec`.

---

## Режимы сбоев

| Симптом | Вероятная причина | Проверка |
|---|---|---|
| Поды застряли в `ContainerCreating`, `FailedCreatePodSandBox` | Сбой CNI ADD, исчерпание IP, CNI-агент не готов | Логи CNI-агента на узле; свободные IP подсети |
| Новый узел `NotReady`: `network plugin not ready: cni config uninitialized` | DaemonSet CNI не запущен / нет конфигурации в `/etc/cni/net.d` | Под CNI на этом узле |
| Межузловой трафик падает, внутри узла работает | Порт/протокол encap заблокирован, маршруты отсутствуют | Правила SG для UDP 8472/4789 или протокол 4; `ip route` |
| Большие передачи зависают | Несовпадение MTU | `ping -M do`, MTU пода vs underlay |
| `connection refused` к Service | Нет готовых эндпоинтов | EndpointSlice |
| Прерывистые таймауты на одном узле | Таблица conntrack заполнена | `conntrack -S`, `dmesg` |
| DNS-поиски медленные/5с | Усиление ndots, гонка conntrack, троттлинг CoreDNS | `kubectl -n kube-system top pods -l k8s-app=kube-dns`; логи запросов |
| Трафик всё ещё течёт после NetworkPolicy | CNI не обеспечивает, неправильный селектор, неправильный порт | Тест; проверить поддержку CNI |
| Всё заблокировано после NetworkPolicy | Забыт egress DNS / допущения об обратном пути | Flow-логи Hubble/Calico |
| IP клиента = IP узла в логах приложения | SNAT `externalTrafficPolicy: Cluster` | Переключить на `Local` или proxy protocol |
| Изменения Service применяются секундами | Задержка синхронизации kube-proxy на масштабе | `kubeproxy_sync_proxy_rules_duration_seconds` |
| Поды не могут достичь VIP API server | Политика блокирует 443 к эндпоинтам `kubernetes` (IP узлов/control plane) | Разрешить egress к IP API server через `ipBlock` |

```bash
# на узле (метрики kube-proxy привязаны к 127.0.0.1:10249 по умолчанию)
curl -s http://127.0.0.1:10249/metrics | grep -E 'kubeproxy_sync_proxy_rules_(duration_seconds_sum|last_timestamp_seconds)'
curl -s http://127.0.0.1:10256/healthz          # здоровье узла kube-proxy (eTP=Local использует per-Service healthCheckNodePort вместо этого)
```

**Подводный камень:** NetworkPolicy к API server совпадает по `ipBlock`, не по селекторам —
эндпоинты Service `kubernetes` — это IP control plane вне сети подов. На управляемых
кластерах эти IP могут меняться.

---

## Вопросы для собеседования / повторения

1. Сформулируйте четыре сетевых требования Kubernetes. Какой компонент делает их реальностью, и
   какая часть трафика подов обычно *всё же* проходит через NAT?
2. Кто вызывает CNI-плагин сегодня — kubelet или рантайм? Какие глаголы CNI, и что реально делает ADD?
3. Overlay vs нативная маршрутизация: накладные расходы, MTU, отлаживаемость, и что должно быть
   открыто в группе безопасности для VXLAN vs IPIP.
4. Вычислите максимум подов для m5.large с VPC CNI, с prefix delegation и без. Почему
   EKS ограничивает это на 110?
5. Объясните вероятностную цепочку iptables для Service с 4 эндпоинтами. Почему балансировка
   нагрузки на соединение, и что это делает с gRPC?
6. iptables vs IPVS vs nftables vs замена kube-proxy на eBPF — когда вы бы выбрали каждый в
   2026?
7. Почему `ping` к ClusterIP падает в режиме iptables, но работает в режиме IPVS?
8. Логи приложения пода показывают IP узла вместо IP клиента. Почему, и какие есть варианты?
9. Пройдите через `ndots:5` для `api.example.com`. Сколько запросов, и три способа это исправить?
10. NetworkPolicy разрешает port 80, но трафик к Service на 80 блокирован. Почему?
11. Под A не может достичь Service B. Приведите ваш пошаговый метод и команду на каждом слое.
12. Случайная потеря пакетов на одном узле, затрагивающая несвязанные поды — что вы проверяете первым?
