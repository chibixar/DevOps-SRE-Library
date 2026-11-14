# Deep Dive: Kubernetes Networking — CNI & kube-proxy

> **Scope:** the pod network model, the CNI contract and what a plugin does on pod creation,
> IPAM, overlay vs native routing, AWS VPC CNI specifics, Service implementation (iptables,
> IPVS, nftables, eBPF), conntrack, DNS, NetworkPolicy enforcement, and a layer-by-layer
> debugging method. Tier 1 context: [`../kubernetes.md`](../kubernetes.md#services) and
> [`../kubernetes.md`](../kubernetes.md#network-policies). North-south L7 routing:
> [`ingress-gateway-api.deep-dive.md`](ingress-gateway-api.deep-dive.md). Network isolation in
> multi-tenant clusters: [`multi-tenancy-isolation-models.deep-dive.md`](multi-tenancy-isolation-models.deep-dive.md).
> General TCP/IP, MTU/PMTUD and netfilter: `02-networking` and `01-linux-systems`. Service
> mesh data planes: `19-service-mesh`.

## Table of Contents

- [The Kubernetes Network Model](#the-kubernetes-network-model)
- [The CNI Contract](#the-cni-contract)
- [What Happens on Pod Creation](#what-happens-on-pod-creation)
- [IPAM and Address Planning](#ipam-and-address-planning)
- [Overlay vs Native Routing](#overlay-vs-native-routing)
- [MTU and Encapsulation Overhead](#mtu-and-encapsulation-overhead)
- [AWS VPC CNI](#aws-vpc-cni)
- [Services and EndpointSlices](#services-and-endpointslices)
- [kube-proxy iptables Mode](#kube-proxy-iptables-mode)
- [kube-proxy IPVS Mode](#kube-proxy-ipvs-mode)
- [kube-proxy nftables Mode](#kube-proxy-nftables-mode)
- [eBPF Dataplanes](#ebpf-dataplanes)
- [Traffic Policies and Topology](#traffic-policies-and-topology)
- [Conntrack](#conntrack)
- [Cluster DNS](#cluster-dns)
- [NetworkPolicy Enforcement](#networkpolicy-enforcement)
- [Layer-by-Layer Debugging](#layer-by-layer-debugging)
- [Failure Modes](#failure-modes)
- [Interview / Review Questions](#interview--review-questions)

---

## The Kubernetes Network Model

Kubernetes defines hard requirements and leaves the *how* to the CNI plugin:

1. **Every pod gets its own unique IP** — no NAT between pods on the same or different nodes.
2. **Pods reach all other pods on any node without NAT.**
3. **Node agents (kubelet) reach all pods on that node.**
4. **Pods in the host network namespace reach all pods on all nodes without NAT.**

```
              ┌────────────────────── cluster ──────────────────────┐
 node A       │  pod 10.244.1.5 ──┐                                  │   node B
 eth0 10.0.1.10                   ├── node routing / overlay ───────►│ pod 10.244.2.9
              │  pod 10.244.1.6 ──┘   (no NAT: src IP preserved)     │   eth0 10.0.2.20
              └──────────────────────────────────────────────────────┘
 Service VIP 10.96.0.10 ── virtual, exists only as kube-proxy/eBPF rules on every node
```

| Network | Owned by | Typical range | Routable outside cluster? |
|---|---|---|---|
| Node network | Infra (VPC/LAN) | `10.0.0.0/16` | Yes |
| Pod network | CNI | `10.244.0.0/16` (overlay) or VPC subnets (VPC CNI) | Overlay: no; VPC CNI: yes |
| Service network | kube-apiserver `--service-cluster-ip-range` | `10.96.0.0/12` | No — virtual |

- **Flat, NAT-less pod network** — unlike Docker's default bridge with per-host NAT; the CNI's
  job is making this real over the actual topology.
- **Egress to outside** — pod-to-internet traffic is usually SNATed to the node IP
  (masquerade) by the CNI or kube-proxy; that is outside the model's "no NAT" guarantee.

**Gotcha:** the Service CIDR is not a real network. Nothing answers ARP for it, it is not in
any route table, and `traceroute` to a ClusterIP shows nothing useful — it exists only as
rules evaluated on the sending node.

---

## The CNI Contract

CNI (Container Network Interface) is a spec plus executable plugins. The **container runtime**
(containerd, CRI-O) calls the plugins — kubelet asks the runtime via CRI `RunPodSandbox`; since
dockershim removal (1.24) kubelet no longer calls CNI itself.

| Verb | When | Spec version |
|---|---|---|
| `ADD` | Sandbox created | All |
| `DEL` | Sandbox removed (must be idempotent, tolerate missing state) | All |
| `CHECK` | Runtime verifies config still applied | 0.4.0+ |
| `VERSION` | Capability probe | All |
| `STATUS` | Is the plugin ready to accept ADDs | 1.1.0 |
| `GC` | Clean up stale attachments | 1.1.0 |

```bash
# Invocation contract: env vars + JSON config on stdin, JSON result on stdout
CNI_COMMAND=ADD CNI_CONTAINERID=abc123 CNI_NETNS=/var/run/netns/cni-1234 \
CNI_IFNAME=eth0 CNI_PATH=/opt/cni/bin  /opt/cni/bin/bridge < /etc/cni/net.d/10-bridge.conf

ls /etc/cni/net.d/        # first file in lexical order wins (e.g. 05-cilium.conflist)
ls /opt/cni/bin/          # plugin binaries: bridge, host-local, loopback, portmap, calico, cilium-cni...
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

- **Chaining** — a `.conflist` runs plugins in order on ADD (reverse on DEL); `portmap`
  implements `hostPort`, `bandwidth` implements the `kubernetes.io/ingress-bandwidth`
  annotation.
- **Daemon + binary** — most production CNIs ship a thin binary that talks to a node agent
  (calico-node, cilium-agent, aws-node) that does IPAM, routing and policy.

**Gotcha:** a leftover config file in `/etc/cni/net.d/` from a previous CNI sorts first and
wins. After a CNI migration, new pods get the old network — check the directory, not just the
DaemonSet.

---

## What Happens on Pod Creation

```
scheduler binds pod → kubelet: SyncPod
  → CRI RunPodSandbox (containerd)
      1. create network namespace /var/run/netns/cni-xxxx, start pause container
      2. CNI ADD:
         a. create veth pair: eth0 in pod netns  ↔  cali1a2b3c / lxc12ab / vethXXXX on host
         b. IPAM: allocate pod IP from node's block/pool
         c. pod side: ip addr, default route (e.g. via 169.254.1.1 for Calico)
         d. host side: /32 route to pod IP via host veth, or attach to bridge cni0
         e. overlay: ensure VXLAN/Geneve/IPIP device and FDB/neighbour entries for peers
         f. policy: program iptables/eBPF for this endpoint (agent-side, async)
      3. return IP → kubelet → status.podIP
  → pull images, start containers in the sandbox's netns
```

```bash
crictl pods --name web-7d4b9 -q | xargs crictl inspectp | jq '.info.runtimeSpec.linux.namespaces'
ip netns list                                   # CNI-created namespaces (runtime-dependent)
pid=$(crictl inspect $(crictl ps --name web -q) | jq '.info.pid')
nsenter -t "$pid" -n ip addr                    # pod's view of its interfaces
nsenter -t "$pid" -n ip route
ip route | grep 10.244.1.5                      # host route to the pod
```

| Same-node model | Mechanism | Examples |
|---|---|---|
| Linux bridge | veth host ends attached to `cni0`, pods on one L2 segment | bridge plugin, Flannel |
| Pure L3 | `/32` routes per veth, proxy-ARP or link-local gateway | Calico |
| eBPF | veth + tc/eBPF programs redirecting between endpoints | Cilium |

**Gotcha:** `FailedCreatePodSandBox ... failed to set up sandbox container network: plugin
type="calico" failed (add): ...` means CNI ADD failed — the pod is stuck `ContainerCreating`
with no app logs. Look at the CNI agent's logs on *that node*, not the pod.

---

## IPAM and Address Planning

| IPAM model | Allocation | Examples |
|---|---|---|
| Per-node podCIDR | kube-controller-manager `--allocate-node-cidrs --cluster-cidr=10.244.0.0/16 --node-cidr-mask-size=24`; `host-local` hands out from `node.spec.podCIDR` | Flannel, kubenet-style, Cilium `kubernetes` mode |
| Dynamic blocks | Agent claims blocks (Calico default `/26` = 64 IPs) as needed, borrows when full | Calico IPAM |
| Cluster pool | Operator assigns per-node CIDRs from pools | Cilium `cluster-pool` |
| Cloud-native | IPs from VPC subnets via ENIs/secondary ranges | AWS VPC CNI, GKE VPC-native (alias IPs), Azure CNI |

**Worked example — per-node /24:**

- `--cluster-cidr=10.244.0.0/16`, `--node-cidr-mask-size=24` → 2^(24−16) = **256 nodes max**.
- Each node: 256 addresses, ~254 usable — comfortably above kubelet `maxPods` default **110**.
- Need 1,000 nodes? Use a `/14` cluster CIDR or `/25` per node (126 usable, still > 110).

| Range | Must not overlap with |
|---|---|
| Pod CIDR | VPC/LAN, peered VPCs, on-prem via VPN/TGW, Service CIDR |
| Service CIDR | Pod CIDR, anything pods must reach |

**Gotcha:** overlapping the pod CIDR with a corporate or peered network makes traffic to that
network route into the cluster's pod routes instead. It works in dev and breaks on the first
VPN-connected dependency.

---

## Overlay vs Native Routing

| | Overlay (VXLAN / Geneve / IPIP) | Native / BGP routing |
|---|---|---|
| Mechanism | Encapsulate pod packet in a node-to-node packet | Advertise pod CIDR routes (BGP) or program cloud route tables |
| Underlay requirement | Only node-to-node L3 reachability | BGP-capable fabric, cloud route integration, or L2 adjacency |
| Overhead | Encap/decap CPU, lower effective MTU | None; full MTU |
| Debuggability | `tcpdump` on `eth0` shows outer headers | Pod IPs visible on the wire |
| Underlay visibility | Firewalls/flow logs see node IPs only | See real pod IPs |
| Examples | Flannel VXLAN, Calico VXLAN/IPIP, Cilium tunnel (VXLAN/Geneve) | Calico BGP, Cilium native routing, AWS VPC CNI, GKE VPC-native |

| Encapsulation | Transport | Default port / protocol | Must be allowed between nodes |
|---|---|---|---|
| VXLAN (Flannel, Cilium) | UDP | 8472 (Linux kernel default) | UDP 8472 |
| VXLAN (Calico) | UDP | 4789 (IANA) | UDP 4789 |
| Geneve (Cilium option, OVN) | UDP | 6081 | UDP 6081 |
| IPIP (Calico) | IP protocol 4 | n/a | IP protocol 4 (security groups need "all traffic" or protocol 4) |
| BGP peering (Calico) | TCP | 179 | TCP 179 |
| WireGuard (Calico/Cilium encryption) | UDP | 51820 (Calico), 51871 (Cilium) | that UDP port |

- **Calico `CrossSubnet` mode** — encapsulate only between nodes in different subnets, route
  natively within a subnet: overlay cost only where needed.
- **Cloud native routing** — VPC route tables have per-table route limits (AWS default 50,
  adjustable), which caps "one route per node" designs.

**Gotcha:** an AWS security group that allows "all TCP and UDP" between nodes still drops
Calico IPIP — protocol 4 is neither. Symptom: same-node pod traffic works, cross-node doesn't.

---

## MTU and Encapsulation Overhead

| Encapsulation | Overhead (IPv4 underlay) | Pod MTU on 1500 underlay | Pod MTU on 9001 (AWS jumbo) |
|---|---|---|---|
| None (native) | 0 | 1500 | 9001 |
| IPIP | 20 | 1480 | 8981 |
| VXLAN | 50 | 1450 | 8951 |
| Geneve | 50 + options | ≤ 1450 | ≤ 8951 |
| WireGuard | 60 (IPv4) / 80 (IPv6) | 1440 | 8941 |
| VXLAN + WireGuard | 110 | 1390 | 8891 |

- **Why it breaks** — if the pod MTU ignores overhead, full-size packets exceed the underlay
  MTU after encapsulation and are fragmented or dropped. If ICMP "fragmentation needed" is
  filtered, PMTUD fails and connections hang (see `02-networking`).
- **AWS** — jumbo frames (9001) work inside a VPC; traffic leaving via IGW, VPN, or
  inter-region peering is limited to 1500, Transit Gateway to 8500. A pod MTU of 8951 talking
  over a VPN needs working PMTUD or MSS clamping.

**Classic symptom — "small requests work, large hang":** TLS handshakes complete, `curl` of a
small endpoint works, file uploads or large responses stall.

```bash
nsenter -t "$pid" -n ip link show eth0 | grep -o 'mtu [0-9]*'
ping -M do -s 1422 10.244.2.9     # 1422 + 28 = 1450: should pass on VXLAN/1500
ping -M do -s 1472 10.244.2.9     # 1472 + 28 = 1500: should fail with "message too long" or be dropped
tcpdump -ni eth0 'icmp[icmptype] == 3 and icmp[icmpcode] == 4'   # frag-needed messages
```

**Gotcha:** changing CNI MTU config affects only **new** pods (the veth is created at ADD).
After an MTU change, old and new pods disagree until every pod is recreated.

---

## AWS VPC CNI

The EKS default CNI assigns pods **real VPC IPs** from ENIs attached to the node — no overlay;
security groups, flow logs and VPC routing see pod IPs directly.

```
EC2 node (m5.large: 3 ENIs × 10 IPv4 each)
 ├── eth0 (primary ENI)   primary IP = node IP, 9 secondary IPs → pods
 ├── eth1 (secondary ENI) 1 primary (unused by pods) + 9 secondary → pods
 └── eth2 (secondary ENI) 1 primary + 9 secondary → pods
 aws-node (ipamd) keeps a warm pool of ENIs/IPs; pods get IPs from the pool on CNI ADD
```

**Max pods formula (secondary IP mode):** `ENIs × (IPv4 per ENI − 1) + 2`

| Instance | ENIs | IPv4/ENI | Max pods (secondary IPs) | Prefix delegation (/28 = 16 IPs per slot) |
|---|---|---|---|---|
| t3.medium | 3 | 6 | 3×5+2 = **17** | 3×(5×16)+2 = 242 → capped at 110 |
| m5.large | 3 | 10 | 3×9+2 = **29** | 3×(9×16)+2 = 434 → capped at 110 |
| m5.4xlarge | 8 | 30 | 8×29+2 = **234** | capped at 110 (< 30 vCPU) |

- **Prefix delegation** (`ENABLE_PREFIX_DELEGATION=true`, VPC CNI 1.9+, Nitro instances) —
  assigns `/28` prefixes per ENI slot; EKS recommends max pods 110 for < 30 vCPU and 250
  above. Needs contiguous `/28` blocks free in the subnet — fragmented subnets fail allocation.
- **Warm pool tuning** — `WARM_ENI_TARGET` (default 1), `WARM_IP_TARGET`,
  `MINIMUM_IP_TARGET`, `WARM_PREFIX_TARGET`. Defaults hold a whole spare ENI's IPs per node —
  large node counts burn subnet space.
- **Custom networking** — `AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true` + `ENIConfig` per AZ puts
  pod ENIs in separate (e.g. `100.64.0.0/10` secondary CIDR) subnets; the primary ENI is then
  not used for pods, lowering max pods.
- **Security groups for pods** — `ENABLE_POD_ENI=true` + `SecurityGroupPolicy`; pods get a
  branch ENI on a trunk ENI, limited per instance type.
- **SNAT** — pod traffic leaving the VPC is SNATed to the node's primary IP unless
  `AWS_VPC_K8S_CNI_EXTERNALSNAT=true` (use with NAT gateway).

```bash
kubectl describe node <node> | grep -A6 'Allocatable:'          # pods: 29
aws ec2 describe-instance-types --instance-types m5.large \
  --query 'InstanceTypes[].NetworkInfo.{ENIs:MaximumNetworkInterfaces,IPv4PerENI:Ipv4AddressesPerInterface}'
kubectl -n kube-system get ds aws-node -o jsonpath='{.spec.template.spec.containers[0].env}' | jq
kubectl -n kube-system logs ds/aws-node -c aws-node | grep -iE 'insufficient|failed to assign'
```

**Gotcha:** "node has plenty of CPU/memory, pods stuck `ContainerCreating` with `failed to
assign an IP address to container`" — the node or the **subnet** is out of IPs. Check
`AvailableIpAddressCount` on the subnets, not just the node's ENI limit.

---

## Services and EndpointSlices

```
Service (spec.selector app=web, port 80 → targetPort 8080)
   │ EndpointSlice controller (kube-controller-manager)
   ▼
EndpointSlice web-abc12 (≤ 100 endpoints per slice by default)
   endpoints: [{addresses:[10.244.1.5], conditions:{ready:true,serving:true,terminating:false}, zone: a}, ...]
   │ watched by kube-proxy / Cilium on every node
   ▼
node-local dataplane rules: VIP:80 → {10.244.1.5:8080, 10.244.2.9:8080, ...}
```

| Service type | What gets programmed |
|---|---|
| `ClusterIP` | VIP:port → endpoints, on every node |
| `NodePort` | ClusterIP + every node's IP:nodePort (30000–32767) → endpoints |
| `LoadBalancer` | NodePort + cloud LB pointing at nodes (or directly at pod IPs with IP-target modes, e.g. AWS LB Controller `target-type: ip`) |
| `ExternalName` | DNS CNAME only; no proxying |
| Headless (`clusterIP: None`) | DNS A records per ready pod; no VIP |

- **EndpointSlice conditions** — `ready` (serving and not terminating), `serving`
  (readiness passes), `terminating`. Terminating-but-serving endpoints are used as a fallback
  when no ready endpoints exist (ProxyTerminatingEndpoints, GA 1.28).
- **`--max-endpoints-per-slice`** default 100 — a 1,000-pod Service has ~10 slices; an update
  to one pod rewrites one slice instead of a 1,000-entry Endpoints object.
- **Legacy `Endpoints`** — still mirrored, deprecated since 1.33; truncated at 1,000
  endpoints.

**Gotcha:** a Service with a selector that matches nothing has no endpoints; kube-proxy
programs a REJECT, so clients get `connection refused` immediately — not a timeout. Timeouts
point to a network/policy problem; refusals point to endpoints or the app.

---

## kube-proxy iptables Mode

Default on Linux. kube-proxy watches Services and EndpointSlices and programs NAT rules.

```
PREROUTING / OUTPUT (nat)
  └─► KUBE-SERVICES
        ├─ -d 10.96.45.10/32 -p tcp --dport 80 → KUBE-SVC-ABCD   (ClusterIP match)
        └─ (last) --dst-type LOCAL → KUBE-NODEPORTS
KUBE-SVC-ABCD   (one rule per endpoint, probabilistic)
  ├─ -m statistic --mode random --probability 0.33333 → KUBE-SEP-1
  ├─ -m statistic --mode random --probability 0.50000 → KUBE-SEP-2
  └─                                                  → KUBE-SEP-3
KUBE-SEP-1: -s 10.244.1.5 → KUBE-MARK-MASQ (hairpin);  DNAT --to 10.244.1.5:8080
POSTROUTING → KUBE-POSTROUTING: MASQUERADE packets marked 0x4000
```

```bash
iptables-save -t nat | grep -c KUBE-SEP                  # rough endpoint count
iptables -t nat -L KUBE-SERVICES -n | grep 10.96.45.10
iptables -t nat -L KUBE-SVC-ABCD -n                      # probabilistic DNAT rules
```

**Why the probabilities are 1/3, 1/2, 1:** rule *k* of *n* fires with probability
`1/(n−k+1)` given that earlier rules didn't match, so each endpoint gets 1/n overall.

- **Per-connection, not per-packet** — the random choice happens on the first packet; conntrack
  pins the rest of the connection to the same backend.
- **No load awareness** — a slow backend gets the same share; long-lived connections (gRPC,
  HTTP/2) stick to whichever pod they hit first.
- **Sync behaviour** — `iptables.syncPeriod` (30s full resync), `iptables.minSyncPeriod`
  (1s default since 1.28: batches changes). Since 1.28 kube-proxy writes only changed chains
  (`MinimizeIPTablesRestore`, GA 1.28) instead of the full table.
- **Scaling** — Service matching in `KUBE-SERVICES` is a linear scan; at tens of thousands of
  rules, first-packet latency and `iptables-restore` time grow measurably.

**Gotcha:** `ping <ClusterIP>` fails in iptables mode — rules exist only for the Service's
TCP/UDP/SCTP ports. A failed ping proves nothing; test with the actual port.

---

## kube-proxy IPVS Mode

IPVS is the kernel's L4 load balancer: hash tables (O(1) lookup) and real scheduling
algorithms.

```bash
ipvsadm -Ln                              # virtual servers (VIP:port) → real servers (pod:port)
ipvsadm -Ln --stats                      # per-backend connection/packet counters
ip addr show kube-ipvs0                  # every ClusterIP is bound to this dummy interface
```

| Scheduler (`ipvs.scheduler`) | Behaviour |
|---|---|
| `rr` (default) | Round robin |
| `lc` | Least connections |
| `dh` / `sh` | Destination / source hashing (sticky) |
| `sed`, `nq` | Shortest expected delay, never queue |

- **Still uses iptables** — masquerade, NodePort edge cases and packet filtering use iptables
  with ipsets alongside IPVS; it's a hybrid.
- **ClusterIPs answer ping** — because they are bound to `kube-ipvs0`.
- **Status** — upstream development has moved to nftables; IPVS mode is **deprecated since 1.35**
  (removal planned) and has known gaps with newer Service features. Do not choose it for new
  clusters.

**Gotcha:** IPVS connection reuse — a client reusing a source port after a backend pod was
deleted can hit a stale IPVS connection entry and blackhole (`net.ipv4.vs.conn_reuse_mode`
trade-offs). It was a long-standing source of intermittent timeouts during rollouts.

---

## kube-proxy nftables Mode

`mode: nftables` — alpha 1.29, beta 1.31, **GA 1.33**. Requires kernel 5.13+ and the `nft`
userspace.

| | iptables | IPVS | nftables |
|---|---|---|---|
| Service lookup | Linear chain scan | Hash table | Verdict maps (hash) |
| Update | Chain rewrites via `iptables-restore` | Netlink per VS | Atomic incremental transactions |
| Load balancing | Random probability | rr/lc/sh/... | Random via `numgen` |
| Ping ClusterIP | No | Yes | No |
| Status (1.33+) | Default | Deprecated (1.35) | GA, recommended path forward |

```bash
nft list table ip kube-proxy | head -50
nft list map ip kube-proxy service-ips
```

**Gotcha:** tools and runbooks that grep `iptables-save` for `KUBE-SVC` find nothing in
nftables mode. Also, other software inserting raw iptables rules (some CNIs, host firewalls)
interacts differently with nftables-based kube-proxy — test before switching.

---

## eBPF Dataplanes

Cilium (most prominent; also Calico eBPF mode) can replace kube-proxy entirely with eBPF
programs at the socket layer, tc ingress/egress and XDP.

```
pod connect(10.96.45.10:80)
   │ cgroup/connect4 eBPF hook (socket-LB)
   │   lookup LB map: VIP:80 → pick backend 10.244.2.9:8080
   │   rewrite the socket's destination ONCE, before any packet exists
   ▼
packets leave already addressed to 10.244.2.9 → no per-packet DNAT, no conntrack NAT entry
```

| Hook | Used for |
|---|---|
| cgroup socket hooks (`connect`, `sendmsg`, `recvmsg`) | Socket-level Service LB for in-cluster clients |
| tc (`cls_bpf`) on veth/host devices | Policy, NAT for NodePort/external traffic, routing |
| XDP on NIC | Earliest-drop / NodePort acceleration (driver support needed) |

```bash
cilium status --verbose | grep -i -E 'KubeProxyReplacement|Routing|Masquerading'
kubectl -n kube-system exec ds/cilium -- cilium-dbg service list     # `cilium` in-pod CLI renamed cilium-dbg in 1.15
kubectl -n kube-system exec ds/cilium -- cilium-dbg bpf lb list
kubectl -n kube-system exec ds/cilium -- cilium-dbg monitor --type drop
hubble observe --namespace shop --verdict DROPPED --last 50          # flow logs with drop reasons
```

- **`kubeProxyReplacement: true`** (Helm value; the older `strict`/`partial` values were
  removed in Cilium 1.14+ — check your version).
- **Observability** — drop reasons (`Policy denied`, `CT: Map insertion failed`, `Stale or
  unroutable IP`) are first-class; iptables DROPs are silent without extra LOG rules.
- **Trade-offs** — kernel version requirements, a different debugging toolset, and a
  faster-moving codebase than netfilter.

**Gotcha:** with socket-level LB, `tcpdump` inside the pod never shows the ClusterIP — packets
go straight to the backend IP. Debugging "which VIP did this connection use" needs Hubble, not
tcpdump.

---

## Traffic Policies and Topology

| Field | Value | Effect | Trade-off |
|---|---|---|---|
| `externalTrafficPolicy` | `Cluster` (default) | Any node forwards to any endpoint; SNAT to node IP | Even spread; client IP lost; extra hop |
| | `Local` | Only nodes with a local endpoint accept; no SNAT | Client IP preserved; LB must health-check `healthCheckNodePort`; uneven spread |
| `internalTrafficPolicy` | `Local` (GA 1.26) | In-cluster clients reach only same-node endpoints | No endpoint on node → traffic dropped |
| `trafficDistribution` | `PreferClose` (GA 1.33) | Prefer same-zone endpoints | Zone imbalance if clients skewed |
| annotation `service.kubernetes.io/topology-mode: Auto` | 1.27+ (earlier `topology-aware-hints`) | EndpointSlice hints per zone, proportional to CPU | Disabled when endpoints too few per zone |
| `sessionAffinity: ClientIP` | timeout default 10800s | Stick by client IP | Breaks with SNAT'd clients |

**Worked example — cross-AZ cost:** 3 AZs, client pods evenly spread, `Cluster` routing →
~2/3 of Service traffic crosses AZs. At 50 TB/month of east-west Service traffic and AWS
inter-AZ transfer at USD 0.01/GB each direction, that is ~33 TB × USD 0.02 ≈ **USD 670/month**;
`PreferClose` cuts most of it. See [`kubernetes-cost-and-capacity-optimization.deep-dive.md`](kubernetes-cost-and-capacity-optimization.deep-dive.md).

**Gotcha:** `externalTrafficPolicy: Local` with a Deployment of 2 replicas on a 20-node
cluster means 18 nodes fail the LB health check — expected, but alerting on "unhealthy LB
targets" will fire constantly unless you target pods directly (IP mode).

---

## Conntrack

Every NATed Service connection creates a conntrack entry.

```bash
conntrack -S                                   # per-CPU stats: insert_failed, drop, early_drop
conntrack -L -d 10.96.45.10 | head             # entries for a ClusterIP
sysctl net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_count
dmesg | grep 'nf_conntrack: table full, dropping packet'
```

| Setting | Default (kube-proxy) | Note |
|---|---|---|
| `conntrack.maxPerCore` | 32768 | `nf_conntrack_max = maxPerCore × cores` (min 131072) |
| `conntrack.tcpEstablishedTimeout` | 24h | Long-lived idle entries |
| `conntrack.tcpCloseWaitTimeout` | 1h | |
| UDP | kube-proxy deletes stale UDP entries when an endpoint goes away | Otherwise UDP clients keep hitting a dead pod IP |

**Worked example:** 16-core node → `nf_conntrack_max` = 524,288. A node running an ingress
proxy handling 20k new connections/s with 120s `TIME_WAIT`-related entries ≈ 2.4 M entries →
table full, random packet drops for **every** pod on that node.

- **The DNS 5-second delay** — a race in conntrack insertion for parallel UDP A/AAAA queries
  from the same socket (`insert_failed` counter rises) dropped one reply; glibc retried after
  the 5s timeout. Kernel fixes landed around 5.0; mitigations: NodeLocal DNSCache, `options
  single-request-reopen` (glibc), TCP for DNS.

**Gotcha:** conntrack exhaustion looks like random, node-specific packet loss affecting
unrelated pods. Always check `conntrack -S` `drop`/`insert_failed` on the node before blaming
the app.

---

## Cluster DNS

```
pod /etc/resolv.conf
  nameserver 10.96.0.10                         # kube-dns Service → CoreDNS pods
  search shop.svc.cluster.local svc.cluster.local cluster.local ec2.internal
  options ndots:5
```

**Worked example — `ndots:5` amplification:** a pod resolves `api.stripe.com` (2 dots < 5),
so the resolver tries search domains first:

| # | Query | Result |
|---|---|---|
| 1–2 | `api.stripe.com.shop.svc.cluster.local` A + AAAA | NXDOMAIN |
| 3–4 | `api.stripe.com.svc.cluster.local` A + AAAA | NXDOMAIN |
| 5–6 | `api.stripe.com.cluster.local` A + AAAA | NXDOMAIN |
| 7–8 | `api.stripe.com.ec2.internal` A + AAAA | NXDOMAIN (forwarded upstream) |
| 9–10 | `api.stripe.com` A + AAAA | answer |

**10 queries instead of 2.** Fixes: use a trailing dot (`api.stripe.com.`), set
`dnsConfig.options: [{name: ndots, value: "2"}]`, NodeLocal DNSCache.

| Record | Name |
|---|---|
| ClusterIP Service | `web.shop.svc.cluster.local` → VIP |
| Headless Service | same name → each ready pod IP |
| StatefulSet pod | `web-0.web.shop.svc.cluster.local` |
| SRV | `_http._tcp.web.shop.svc.cluster.local` |

**Gotcha:** on AWS, the VPC resolver has a per-ENI limit (1024 packets/s); CoreDNS pods
forwarding all external queries from a few nodes can hit it and see throttled, timed-out
lookups. NodeLocal DNSCache with caching spreads and reduces the load.

---

## NetworkPolicy Enforcement

NetworkPolicy objects are declarative only — enforcement is entirely the CNI's job, and
**plugins without policy support silently accept and ignore them**. No error, no warning;
traffic flows as if the policy didn't exist (some default Flannel installs historically
had no enforcement).

| Semantics rule | Meaning |
|---|---|
| Default allow | A pod selected by no policy is non-isolated |
| Isolation per direction | Selected by a policy with `Ingress` in `policyTypes` → ingress default-deny except what's allowed (same for Egress) |
| Additive | Multiple policies are a union of allows; there are no deny rules in core NetworkPolicy |
| Selectors in one element = AND | `- namespaceSelector: ... podSelector: ...` (same list item) |
| Separate elements = OR | `- namespaceSelector: ...` and `- podSelector: ...` (two items) |
| Return traffic | Implicitly allowed (stateful) |
| `ipBlock` | For cluster-external CIDRs; pod IPs behind SNAT are unpredictable |
| `endPort` | Port ranges, GA 1.25 |

```yaml
# Default-deny egress plus DNS — forgetting the DNS rule breaks every name lookup
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny-egress, namespace: shop }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }     # AND: same element
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
```

| Enforcer | Mechanism | Extended policy CRDs |
|---|---|---|
| Calico | iptables or eBPF per workload endpoint | `NetworkPolicy`/`GlobalNetworkPolicy` with deny, order, FQDN (enterprise) |
| Cilium | eBPF identity-based (labels → numeric identity) | `CiliumNetworkPolicy` with L7 (HTTP/DNS) and `toFQDNs` |
| AWS VPC CNI | eBPF network policy agent (VPC CNI 1.14+, opt-in) | Core NetworkPolicy only |
| Cluster-admin tier | `AdminNetworkPolicy` / `BaselineAdminNetworkPolicy` (sig-network policy-api CRDs, v1alpha1) | Deny/pass priorities above namespace policies, implementation-dependent |

- **Continuous re-evaluation** — a pod gaining or losing a label changes its effective policy
  immediately without touching the NetworkPolicy object.
- **Policy at port, not Service** — rules match the **pod** port (`targetPort`), after DNAT,
  never the Service port.

```bash
# Verify enforcement — don't trust that the object exists
kubectl -n shop run np-test --rm -it --image=nicolaka/netshoot --restart=Never -- \
  curl -m 2 -sS http://payments.payments.svc.cluster.local:8080/health
```

**Gotcha:** a policy allowing `port: 80` when the Service maps `80 → 8080` blocks everything —
the policy sees 8080. Write policies against container ports.

---

## Layer-by-Layer Debugging

Pod A cannot reach Service B: walk the path in order and mark each layer with evidence.

```
A container → A netns (resolv.conf, routes, MTU) → [egress NetworkPolicy on A]
  → node A dataplane (Service DNAT: iptables/IPVS/nft/eBPF; conntrack)
  → node A → node B (overlay/routing; SG/NACL/firewall; MTU)
  → [ingress NetworkPolicy on B] → B netns → B container listening on targetPort
```

| # | Layer | Question | Command |
|---|---|---|---|
| 1 | DNS | Does the name resolve to the VIP? | `nslookup web.shop.svc.cluster.local` from pod A |
| 2 | Endpoints | Does the Service have ready endpoints? | `kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o wide` |
| 3 | Backend | Does the pod answer directly by IP? | `curl -m2 <podIP>:<targetPort>` from pod A |
| 4 | Service rule | Is the VIP programmed on node A? | `iptables-save -t nat \| grep <VIP>` / `nft list ruleset` / `cilium-dbg service list` |
| 5 | Policy | Does any policy select A (egress) or B (ingress)? | `kubectl get netpol -A`, Hubble drops, Calico/Cilium policy CRDs — compare with a known-good peer |
| 6 | Node-to-node | Can node A reach node B on the encap port / pod CIDR? | `tcpdump -ni eth0 udp port 8472` on both nodes |
| 7 | Cloud network | SG / NACL (both directions, ephemeral ports) / route tables / TGW | Cloud console or CLI; VPC flow logs |
| 8 | MTU | Do large packets pass? | `ping -M do -s <size>` |
| 9 | Conntrack | Drops/insert failures on either node? | `conntrack -S` |

```bash
kubectl debug -it pod/web-7d4b9 --image=nicolaka/netshoot --target=web     # ephemeral container in the pod's netns
kubectl debug node/ip-10-0-1-23 -it --image=nicolaka/netshoot               # host netns at /host
tcpdump -ni any host 10.244.2.9 and port 8080
```

> **Key insight:** step 3 splits the problem in half. Pod IP works but VIP doesn't →
> Service/kube-proxy/eBPF layer. Pod IP fails too → routing, policy, cloud network or the app.

**Gotcha:** distroless application images have no shell or curl — use `kubectl debug` with an
ephemeral container (`--target` shares the process namespace) rather than `exec`.

---

## Failure Modes

| Symptom | Likely cause | Check |
|---|---|---|
| Pods stuck `ContainerCreating`, `FailedCreatePodSandBox` | CNI ADD failure, IP exhaustion, CNI agent not ready | CNI agent logs on the node; subnet free IPs |
| New node `NotReady`: `network plugin not ready: cni config uninitialized` | CNI DaemonSet not running / no config in `/etc/cni/net.d` | CNI pod on that node |
| Cross-node fails, same-node works | Encap port/protocol blocked, routes missing | SG rules for UDP 8472/4789 or protocol 4; `ip route` |
| Large transfers hang | MTU mismatch | `ping -M do`, pod vs underlay MTU |
| `connection refused` to Service | No ready endpoints | EndpointSlices |
| Intermittent timeouts on one node | Conntrack table full | `conntrack -S`, `dmesg` |
| DNS lookups slow/5s | ndots amplification, conntrack race, CoreDNS throttled | `kubectl -n kube-system top pods -l k8s-app=kube-dns`; query logs |
| Traffic still flows after NetworkPolicy | CNI doesn't enforce, wrong selector, wrong port | Test; check CNI support |
| Everything blocked after NetworkPolicy | Forgot DNS egress / return path assumptions | Hubble/Calico flow logs |
| Client IP is node IP in app logs | `externalTrafficPolicy: Cluster` SNAT | Switch to `Local` or proxy protocol |
| Service changes take seconds to apply | kube-proxy sync latency at scale | `kubeproxy_sync_proxy_rules_duration_seconds` |
| Pods can't reach the API server VIP | Policy blocks 443 to `kubernetes` endpoints (node/control plane IPs) | Allow egress to API server IPs via `ipBlock` |

```bash
# on the node (kube-proxy metrics bind 127.0.0.1:10249 by default)
curl -s http://127.0.0.1:10249/metrics | grep -E 'kubeproxy_sync_proxy_rules_(duration_seconds_sum|last_timestamp_seconds)'
curl -s http://127.0.0.1:10256/healthz          # kube-proxy node health (eTP=Local uses the per-Service healthCheckNodePort instead)
```

**Gotcha:** NetworkPolicy to the API server is matched by `ipBlock`, not by selectors — the
`kubernetes` Service's endpoints are control plane IPs outside the pod network. On managed
clusters those IPs can change.

---

## Interview / Review Questions

1. State the four Kubernetes networking requirements. Which component makes them true, and
   which part of pod traffic usually *is* NATed anyway?
2. Who calls the CNI plugin today — kubelet or the runtime? What are the CNI verbs, and what
   does ADD actually do?
3. Overlay vs native routing: overhead, MTU, debuggability, and what must be open in the
   security group for VXLAN vs IPIP.
4. Compute the max pods for an m5.large with VPC CNI, with and without prefix delegation. Why
   does EKS cap it at 110?
5. Explain the iptables probability chain for a 4-endpoint Service. Why is load balancing
   per-connection and what does that do to gRPC?
6. iptables vs IPVS vs nftables vs eBPF kube-proxy replacement — when would you choose each in
   2026?
7. Why does `ping` to a ClusterIP fail in iptables mode but succeed in IPVS mode?
8. A pod's app logs show the node IP instead of the client IP. Why, and what are the options?
9. Walk through `ndots:5` for `api.example.com`. How many queries, and three ways to fix it?
10. A NetworkPolicy allows port 80 but traffic to the Service on 80 is blocked. Why?
11. Pod A can't reach Service B. Give your layer-by-layer method and the command at each layer.
12. Random packet loss on one node affecting unrelated pods — what do you check first?
