# Deep Dive: Network Namespaces and Virtual Networking

## The Primitives Underneath Every Container Network

Every container networking model — Docker's default bridge network, Kubernetes pod networking via a CNI plugin, even most service mesh sidecar traffic interception — is ultimately built from three plain Linux kernel primitives:

| Primitive | Role |
|---|---|
| **Network namespaces** | Isolated network stacks |
| **veth pairs** | Virtual point-to-point cables |
| **Linux bridges** | Virtual switches |

```text
 [ns1: veth1 10.10.0.2]      [ns2: veth2 10.10.0.3]
          |                           |
       veth1-br                    veth2-br
          \__________ br0 ___________/      host namespace
                  10.10.0.1  --(ip_forward + MASQUERADE)--> eth0 --> outside
```

> **Key insight:** understanding these directly demystifies what a CNI plugin is actually doing when it runs — otherwise it looks like opaque magic happening between "pod scheduled" and "pod has an IP."

---

## Network Namespaces

A network namespace is a complete, isolated copy of the kernel's networking stack — its own loopback interface, its own routing table, its own iptables/nftables rules, its own set of network interfaces. A process inside a network namespace sees only what's been explicitly placed into that namespace; by default, a new network namespace starts with nothing but a `lo` interface that isn't even up yet.

```bash
ip netns add ns1                       # create a new, empty network namespace
ip netns list                          # list namespaces
ip netns exec ns1 ip addr show         # run a command inside the namespace — shows only 'lo', DOWN
ip netns exec ns1 ip link set lo up    # bring up loopback inside the namespace
```

**Gotcha:** namespace lifetime differs by who created it.

| Created by | Visibility | Lifetime |
|---|---|---|
| `ip netns add` / `ip netns exec` | System-wide under `/var/run/netns/` | Persists independent of any process |
| Container runtime | Tied to the container's init process | Disappears once that process exits — unless something else still holds a reference to it, e.g. a bind-mounted namespace file |

- **Kubernetes** — this is exactly how it keeps a pod's network namespace alive across container restarts within the same pod: the "pause" container's sole job is to hold that namespace open.

---

## veth Pairs: Virtual Ethernet Cables

A veth pair is two virtual network interfaces created together, permanently linked — anything sent into one end emerges from the other end, as if connected by a physical Ethernet cable. The standard pattern is placing one end inside a namespace (acting as that namespace's "network card") and leaving the other end in the host's default namespace (or attaching it to a bridge there) to connect the isolated namespace to the wider network.

```bash
ip link add veth-host type veth peer name veth-ns1    # create the pair: veth-host <-> veth-ns1
ip link set veth-ns1 netns ns1                          # move one end into the namespace
```

**Gotcha:** once an interface is moved into a namespace with `ip link set <iface> netns <ns>`, it disappears entirely from `ip link show` in the original namespace — a common point of confusion when first working with this manually is "where did my interface go," when it has simply moved into the target namespace's isolated view and must be inspected via `ip netns exec <ns> ip link show` instead.

---

## Linux Bridges: The Virtual Switch

A Linux bridge is a virtual Layer 2 switch — interfaces attached to it (veth ends, physical NICs, tap devices) can communicate with each other via standard Ethernet/MAC-address forwarding, exactly as if plugged into a physical switch. This is the mechanism that lets multiple containers on the same host, each with its own namespace and veth pair, reach each other: all of their host-side veth ends attach to the same bridge.

```bash
ip link add br0 type bridge
ip link set br0 up
ip link set veth-host master br0        # attach the host-side veth end to the bridge
```

---

## Worked Example: Manually Building a Two-Namespace Veth-Plus-Bridge Setup

This reproduces, by hand, exactly what a container runtime's default bridge network does automatically — useful specifically because walking through it manually makes visible every step a CNI plugin otherwise hides.

```bash
# 1. Create two isolated namespaces, standing in for two containers
ip netns add ns1
ip netns add ns2

# 2. Create a bridge in the host (default) namespace, acting as the virtual switch
ip link add br0 type bridge
ip link set br0 up
ip addr add 10.10.0.1/24 dev br0       # the bridge itself gets an IP, acting as the "gateway" for this virtual network

# 3. Create a veth pair for ns1, move one end in
ip link add veth1 type veth peer name veth1-br
ip link set veth1 netns ns1
ip link set veth1-br master br0
ip link set veth1-br up

# 4. Configure the namespace-side interface
ip netns exec ns1 ip link set lo up
ip netns exec ns1 ip link set veth1 up
ip netns exec ns1 ip addr add 10.10.0.2/24 dev veth1
ip netns exec ns1 ip route add default via 10.10.0.1

# 5. Repeat for ns2
ip link add veth2 type veth peer name veth2-br
ip link set veth2 netns ns2
ip link set veth2-br master br0
ip link set veth2-br up
ip netns exec ns2 ip link set lo up
ip netns exec ns2 ip link set veth2 up
ip netns exec ns2 ip addr add 10.10.0.3/24 dev veth2
ip netns exec ns2 ip route add default via 10.10.0.1

# 6. Verify: ns1 and ns2 can now reach each other via the bridge, just like two containers on the same Docker bridge network
ip netns exec ns1 ping -c 2 10.10.0.3
```

At this point, `ns1` and `ns2` can communicate with each other exactly as two containers on the same Docker bridge network would, because this **is** mechanically what Docker's default bridge network setup does:
- **`docker0`** — is a Linux bridge.
- **Each container** — gets a network namespace and a veth pair with one end attached to `docker0`.
- **On top of this foundation** — `iptables` MASQUERADE rules handle external connectivity (egress NAT). Docker's embedded DNS (`127.0.0.11`) serves only user-defined networks; containers on the default bridge get a copy of the host's `resolv.conf`.

For **external connectivity** (reaching the internet from `ns1`/`ns2`, analogous to a container's default egress path), the missing piece is SNAT/MASQUERADE on the host's egress interface — the same netfilter mechanism covered in `01-linux-systems/deep-dives/linux-networking-netfilter.deep-dive.md`:

```bash
sysctl -w net.ipv4.ip_forward=1                                  # host must forward between interfaces
iptables -t nat -A POSTROUTING -s 10.10.0.0/24 -o eth0 -j MASQUERADE   # rewrite source IP for egress traffic
```

**Gotcha:** forgetting `net.ipv4.ip_forward=1` is the single most common reason a manually-built setup like this (or a misconfigured container host) can reach the bridge/gateway IP but not anything beyond it — without IP forwarding enabled, the host kernel will not route packets between the bridge network and the external interface at all, regardless of how correct the NAT rules are, since forwarding and NAT are separate, both-required steps.

---

## How This Maps to Kubernetes Pod Networking (CNI)

A CNI plugin, invoked by the kubelet when a pod is scheduled, performs conceptually the same sequence of steps as the manual example above, with implementation details varying by plugin:

1. Create (or reuse, via the pause container) a network namespace for the pod.
2. Create a veth pair, move one end into the pod's namespace, assign it the pod's IP (allocated from the cluster's configured pod CIDR, tracked by the CNI's IPAM — IP Address Management — component).
3. Attach the host-side veth end to a bridge (simpler CNI plugins like the basic `bridge` plugin) **or** program routes/overlay encapsulation rules directly without a bridge (more sophisticated plugins like Calico in non-overlay/BGP mode, or Cilium using eBPF instead of a traditional bridge+iptables data plane entirely).
4. Configure routing so traffic between pods — potentially across different nodes — reaches the correct destination, either via an overlay network (VXLAN/IPIP encapsulation, adding its own per-packet overhead) or via direct routing (BGP-advertised pod CIDRs per node, avoiding encapsulation overhead but requiring the underlying network to support routing those pod CIDRs).

**Why this matters**: when a pod networking issue arises in Kubernetes ("pod can't reach another pod," "pod can't reach the internet," "pod got no IP at all"), the actual underlying fault almost always lives in one of these exact same primitives:
- A missing or misconfigured route.
- A veth end that never got attached correctly.
- `ip_forward` disabled on a node.
- (Very commonly) a CNI IPAM exhausting its allocatable IP range for a node's assigned pod CIDR.

**Diagnosing from first principles** — check the same things this manual walkthrough builds:
1. Does the pod's namespace have a veth with the expected IP? (`kubectl exec` into a debug pod sharing the node, or `nsenter` into the pod's namespace from the node directly.)
2. Is the host-side end attached to whatever the CNI's data plane expects?
3. Is forwarding/NAT configured correctly on the node?

**Related reading** — `06-kubernetes` for the higher-level Service/kube-proxy abstraction built on top of this pod-networking foundation; `01-linux-systems/deep-dives/linux-networking-netfilter.deep-dive.md` for the netfilter/NAT mechanics referenced above in full depth.
