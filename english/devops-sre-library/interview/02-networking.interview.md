# Interview: Networking

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`networking.md`](../02-networking/networking.md)

---

## Warm-up

> [!question]- 1. Walk me through the OSI model and how it maps to TCP/IP.
> OSI has seven layers and is the teaching reference. TCP/IP has four (sometimes drawn as five) and is what actually runs.
>
> | OSI | TCP/IP | Examples |
> |---|---|---|
> | 7 Application, 6 Presentation, 5 Session | Application | HTTP, DNS, SSH, gRPC |
> | 4 Transport | Transport | TCP, UDP |
> | 3 Network | Internet | IP, ICMP |
> | 2 Data Link, 1 Physical | Link | Ethernet, ARP, cabling |
>
> The mapping is not exact. TLS is the classic example: it sits above TCP and below HTTP, so people place it at layer 5 or 6. ARP is also awkward, usually described as layer 2 but serving layer 3.
>
> In practice I use the model as a troubleshooting ladder: link up, IP routable, port reachable, TLS handshake, application response. Each step rules out a whole class of causes.
>
> **Follow-up:** *Where does a load balancer sit?* — An L4 balancer works on IP and port; an L7 balancer parses the application protocol, such as HTTP paths and headers.

> [!question]- 2. What does ARP do, and how can it cause an outage?
> ARP resolves an IPv4 address to a MAC address inside one broadcast domain. A host broadcasts "who has 192.168.1.1?", the owner replies with its MAC, and the result is cached. For an off-subnet destination the host ARPs for the gateway, not for the final destination.
>
> ARP has no authentication. A host accepts replies from anyone, so a duplicate IP or deliberate ARP spoofing sends frames to the wrong machine. The symptom looks like intermittent packet loss: the connection works, then fails, as caches flip between two MACs.
>
> ```bash
> ip link show                        # MAC addresses and MTU
> ip neigh show                       # neighbor cache and entry state
> arping -c 3 -I eth0 192.168.1.1     # two different MACs replying = duplicate IP
> ```
>
> On failover, VIP tools such as keepalived send a gratuitous ARP so neighbors update their caches quickly. IPv6 replaces ARP with Neighbor Discovery over ICMPv6.
>
> **Follow-up:** *Does ARP cross a router?* — No. Routers do not forward broadcasts, although proxy ARP lets a router answer on behalf of another host.

> [!question]- 3. How do you read CIDR notation, and how many usable addresses does a /24 give you?
> `10.0.0.0/24` means the first 24 bits are the network part and the remaining 8 are host bits, so there are 2^8 = 256 addresses. On a classic LAN 254 are usable, because the network and broadcast addresses are reserved.
>
> In cloud networks it is smaller. AWS reserves five addresses per subnet (the first four and the last), leaving 251. GCP reserves four in a primary subnet range (the first two and the last two), leaving 252. Azure reserves five.
>
> | Prefix | Addresses |
> |---|---|
> | /32 | 1 (a single host) |
> | /24 | 256 |
> | /22 | 1,024 |
> | /16 | 65,536 |
> | /8 | 16,777,216 |
>
> A quick rule: each bit you remove from the prefix doubles the block.
>
> Capacity gotcha: in Kubernetes setups where pods take addresses from the subnet, a /24 runs out very quickly. Also plan ranges so VPCs and on-prem networks never overlap, because overlapping CIDRs cannot be peered or routed cleanly.
>
> **Follow-up:** *What are the private IPv4 ranges?* — `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` (RFC 1918).

> [!question]- 4. What is the difference between TCP and UDP, and when would you choose UDP?
> TCP is a connection-oriented, reliable, ordered byte stream with flow and congestion control. UDP sends independent datagrams with no handshake, no retransmission, no ordering and no congestion control.
>
> | | TCP | UDP |
> |---|---|---|
> | Setup | Three-way handshake | None |
> | Lost data | Retransmitted | Gone unless the app handles it |
> | Message boundaries | None, it is a stream | Preserved per datagram |
> | Typical use | HTTP, databases, SSH | DNS, voice and video, games, StatsD |
>
> I pick UDP when a late packet is worth less than no packet (live media), when a single request and reply would be dominated by handshake cost (DNS), or when I want to build my own reliability on top, as QUIC does.
>
> Gotcha: UDP still needs care. Datagrams larger than the path MTU get fragmented, and losing one fragment loses the whole datagram. Without congestion control a naive sender can flood a link. DNS also uses TCP, for truncated responses and zone transfers, so allow both on port 53.
>
> **Follow-up:** *Can you test a UDP port with `nc -z`?* — Not reliably. Silence can mean open, filtered or dropped; you need an application-level reply.

> [!question]- 5. Describe the TCP three-way handshake and connection teardown.
> Setup is SYN, SYN-ACK, ACK. The client sends SYN with its initial sequence number x. The server replies with its own number y and acknowledges x+1. The client acknowledges y+1. Both directions now have agreed starting sequence numbers, and options such as MSS, window scaling and SACK have been negotiated.
>
> Teardown is FIN, ACK, FIN, ACK, because each direction closes independently. The ACK and the second FIN are often combined. The side that closes first ends in `TIME_WAIT`. An RST instead aborts immediately and discards state.
>
> How failures look:
>
> - SYN with no reply: a firewall is dropping, or the host or route is down. The client sees a timeout.
> - SYN answered by RST: the host is reachable but nothing listens, or a device is actively rejecting. The client sees "connection refused".
> - Many `SYN_RECV` on a server: SYN flood or lost ACKs; SYN cookies help.
>
> ```bash
> tcpdump -ni any 'tcp port 443 and tcp[tcpflags] & (tcp-syn|tcp-rst) != 0'
> ```
>
> **Follow-up:** *Many `CLOSE_WAIT` sockets?* — The peer closed but the local application never called `close()`. That is an application bug, not a kernel setting.

> [!question]- 6. Which DNS record types should you know, and what is the CNAME restriction?
> The common ones:
>
> | Type | Purpose |
> |---|---|
> | A / AAAA | Name to IPv4 / IPv6 |
> | CNAME | Alias to another name |
> | MX | Mail servers with priority |
> | TXT | SPF, DKIM, domain verification |
> | NS | Zone delegation |
> | SOA | Zone metadata, including negative caching TTL |
> | SRV | Host and port for a service |
> | PTR | IP to name |
>
> A CNAME cannot coexist with other data at the same name (DNSSEC records are the exception). The zone apex, such as `example.com`, must have SOA and NS records, so it cannot be a CNAME. To point the apex at a load balancer hostname you use a provider feature, often called ALIAS or ANAME, which resolves the target on the server side and returns A/AAAA records.
>
> ```bash
> dig example.com A +short
> dig example.com MX +short
> dig -x 8.8.8.8 +short
> ```
>
> **Follow-up:** *Can an MX or NS record point to a CNAME?* — It should not; the standards require the target to have address records.

> [!question]- 7. What is the difference between L4 and L7 load balancing?
> An L4 balancer routes by IP and port, per connection, without reading the payload. An L7 balancer parses the application protocol, so it can route per request on host, path, headers or cookies.
>
> | | L4 | L7 |
> |---|---|---|
> | Unit balanced | Connection or flow | Request |
> | Cost | Low, very high throughput | More CPU and latency |
> | Features | Protocol-agnostic, TLS passthrough | Path routing, header rewrite, retries, WAF |
> | Examples | NLB, IPVS, HAProxy TCP mode | ALB, nginx, Envoy, HAProxy HTTP mode |
>
> The practical gotcha is long-lived multiplexed connections such as gRPC over HTTP/2. An L4 balancer picks a backend once per connection, so all requests on it stick to that pod. After a scale-out the new pods stay idle. The fix is L7 balancing, client-side balancing, or periodically recycling connections.
>
> Terminating TLS at L7 also means the balancer sees plaintext, so it becomes part of the trust boundary and you may need to re-encrypt to the backend.
>
> **Follow-up:** *How does the backend learn the client IP?* — At L7 through `X-Forwarded-For`; at L4 through source IP preservation or the PROXY protocol.

> [!question]- 8. What is the difference between a stateful and a stateless firewall?
> A stateful firewall tracks connections, so once a flow is allowed its return traffic is allowed automatically. A stateless filter judges every packet on its own, so you need rules for both directions.
>
> In AWS terms:
>
> | | Security group | Network ACL |
> |---|---|---|
> | State | Stateful | Stateless |
> | Attached to | ENI | Subnet |
> | Rules | Allow only, all evaluated | Allow and deny, lowest number first, first match wins |
>
> The classic mistake: an inbound NACL rule allows 443, but the outbound rules do not allow the client's ephemeral port range, so the reply is dropped. The client sees a timeout. The same applies to a server making outbound calls, where the inbound rules must admit the replies.
>
> Stateful devices have their own limit: the connection tracking table. When it fills, new flows are dropped, and on Linux you see `nf_conntrack: table full` in the kernel log.
>
> **Follow-up:** *Which would you use to block one abusive IP?* — A NACL or a WAF, because security groups have no deny rules.

## Core

> [!question]- 9. How does a host or router choose a route? What happens if several match?
> Longest prefix match wins. If the table has `0.0.0.0/0`, `10.0.0.0/8` and `10.1.2.0/24`, a packet to `10.1.2.5` takes the /24. Only when prefixes are equally specific do other attributes decide: route source preference (administrative distance on routers) and then metric. Equal-cost routes can be load-shared with ECMP, hashed per flow.
>
> ```bash
> ip route show
> ip route get 8.8.8.8     # which route, interface and source IP the kernel would use
> ip rule show             # policy routing: there can be several tables
> ```
>
> `ip route get` is the command I reach for first, because it answers the real question instead of making me evaluate the table by eye.
>
> Static routes are configured by hand and do not react to failures on their own. Dynamic protocols (OSPF inside a network, BGP between networks) propagate reachability and reroute around failures.
>
> Production gotcha: a VPN or peering that introduces a more specific prefix silently steals traffic from an existing path.
>
> **Follow-up:** *Why check the source IP too?* — A multi-homed host may pick a source address that the far side has no return route for.

> [!question]- 10. What is asymmetric routing, and why does it break things?
> Asymmetric routing means the forward and return packets of one flow take different paths. Pure routing does not care, and it is normal on the internet. Stateful devices do care.
>
> A stateful firewall or NAT gateway builds state from the first packet. If the SYN goes through firewall A and the SYN-ACK returns through firewall B, B sees a reply for a connection it never saw and drops it. With NAT it is worse, because only A holds the translation.
>
> Typical causes: two NAT gateways or firewalls with ECMP, a multi-homed host without source-based routing, a VPN plus a direct link advertising the same prefixes, or appliance insertion through a transit hub without flow symmetry.
>
> Diagnosis: capture on both paths. You see the SYN leave on one and the SYN-ACK arrive on the other. On Linux, strict reverse path filtering (`rp_filter=1`) also drops such packets.
>
> Fixes: make routing symmetric, use appliance or flow affinity features, synchronise state between firewalls, or SNAT so the reply is forced back through the same device.
>
> **Follow-up:** *How do you see rp_filter drops?* — Enable `log_martians` and check the kernel log.

> [!question]- 11. What is TIME_WAIT, and when does it become a problem?
> `TIME_WAIT` is the state of the side that closed first. It lasts 2×MSL so that the final ACK can be resent if lost, and so delayed segments from the old connection cannot be accepted by a new one with the same 4-tuple. On Linux it is a fixed 60 seconds. `tcp_fin_timeout` does not change it; that setting controls `FIN_WAIT_2`.
>
> A large count is usually harmless on a server. It hurts on a client or proxy that opens many short connections to the same destination IP and port: the source port is the only free part of the tuple, the ephemeral range (32768–60999 by default, about 28,000 ports) runs out, and `connect()` fails with `EADDRNOTAVAIL`.
>
> ```bash
> ss -tan state time-wait | wc -l
> sysctl net.ipv4.ip_local_port_range net.ipv4.tcp_tw_reuse
> ```
>
> Fixes, in order: connection pooling and keep-alive; more destination IPs or a wider port range; then `tcp_tw_reuse`, which applies only to outgoing connections and relies on TCP timestamps. Do not look for `tcp_tw_recycle`; it broke clients behind NAT and was removed in kernel 4.12.
>
> **Follow-up:** *Why not just shorten TIME_WAIT?* — It is a correctness protection, and it is not tunable in the standard kernel.

> [!question]- 12. What is a half-open connection, and how do you detect one?
> A half-open connection is one that one side believes is established while the other side has lost it: the peer crashed, the network partitioned, or a NAT or firewall silently expired the idle flow. No FIN or RST arrived, so nothing tells the survivor.
>
> TCP only notices when it sends something. A writer retransmits for many minutes before giving up (`tcp_retries2`, roughly 15 minutes by default). A pure reader can wait forever. Kernel keepalive is off unless the application enables it, and the Linux default idle time is 7200 seconds.
>
> Mitigations:
>
> - Application heartbeats, such as HTTP/2 or gRPC pings. They test the application, not just the kernel.
> - Keepalive tuned below the shortest idle timeout on the path.
> - Read and request timeouts on every client.
> - `TCP_USER_TIMEOUT` to bound how long unacknowledged data may wait.
>
> ```bash
> sysctl net.ipv4.tcp_keepalive_time net.ipv4.tcp_keepalive_intvl
> ss -tno        # shows the keepalive timer per socket
> ```
>
> Classic production case: a database connection pool behind a NAT with a 350-second idle timeout hands out dead connections after a quiet period.
>
> **Follow-up:** *How does a pool protect itself?* — Maximum idle time and lifetime shorter than the network timeout, plus validation before use.

> [!question]- 13. What is the difference between flow control and congestion control?
> Flow control protects the receiver. Congestion control protects the network.
>
> With flow control the receiver advertises a window (`rwnd`): how much more data it can buffer. If the application reads slowly, the window shrinks, down to zero, and the sender stops.
>
> With congestion control the sender maintains its own estimate (`cwnd`) of what the path can carry, inferred from loss, delay or a bandwidth model. It is never advertised on the wire.
>
> The amount of unacknowledged data in flight is `min(cwnd, rwnd)`.
>
> This distinction drives diagnosis of slow transfers:
>
> - Zero-window or `rwnd_limited` in `ss -ti`: the receiving application or its buffer is the bottleneck.
> - Small `cwnd` with rising retransmissions: loss on the path.
> - `app_limited`: the sender is not producing data fast enough.
>
> ```bash
> ss -ti dst 203.0.113.9
> ```
>
> Without congestion control, many senders would overflow router queues and retransmit into an overloaded path, so useful throughput would collapse.
>
> **Follow-up:** *Why is window scaling needed?* — The header field is 16 bits, so without the option the window cannot exceed 64 KB.

> [!question]- 14. Walk through a DNS resolution from a cold cache.
> The application asks the stub resolver on the host, which forwards to a recursive resolver. The recursive resolver does the walking.
>
> 1. It asks a root server, which refers it to the `.com` TLD servers.
> 2. It asks a `.com` server, which refers it to the authoritative nameservers for `example.com`. Glue addresses are included when those nameservers sit inside the delegated zone.
> 3. It asks an authoritative server, which returns the record.
> 4. It caches the answer and the referrals by their TTLs and returns the result.
>
> The stub-to-resolver query is recursive; the resolver's queries to the hierarchy are iterative.
>
> ```bash
> dig +trace www.example.com
> dig www.example.com @8.8.8.8
> dig +norecurse www.example.com @<authoritative-ns>
> ```
>
> The third command shows ground truth, with no caches. If it is correct but clients see something else, the problem is downstream caching.
>
> Note that `dig` does not use the same path as applications: it skips `/etc/hosts` and NSS. Use `getent hosts name` to see what the application sees.
>
> **Follow-up:** *UDP or TCP?* — UDP port 53 first, TCP if the response is truncated, and optionally DNS over TLS or HTTPS between client and resolver.

> [!question]- 15. You lowered a DNS TTL to 60 seconds. Why are clients still hitting the old address after a failover?
> Because TTL is advice to caches, and you do not control every cache or connection in the chain.
>
> - The old TTL was still cached. You must lower it at least one old TTL before the change.
> - Browsers, OS resolvers and some ISP resolvers apply their own minimums or fixed durations.
> - Runtimes and libraries may cache independently; some JVM configurations cache for very long or forever.
> - Connection pools resolve once and keep the socket. While the old connection works, DNS is never asked again.
>
> So DNS failover is best-effort and eventually consistent. For fast, deterministic failover I put health-checked load balancing or anycast in front, keeping the address stable and moving traffic behind it.
>
> If DNS must be the mechanism: lower the TTL in advance, set a maximum connection lifetime in clients, keep the old endpoint serving or actively closing connections for a drain period, and watch traffic on the old target instead of assuming.
>
> Very low TTLs have a cost too: more queries, more latency and more dependence on the authoritative service.
>
> **Follow-up:** *How do you force clients off the old server?* — Close their connections from the server side, for example by draining it, so they reconnect and resolve again.

> [!question]- 16. What is negative caching, and how has it bitten people?
> Resolvers cache the fact that something does not exist, both NXDOMAIN (no such name) and NODATA (name exists, no record of that type). Per RFC 2308 the duration is the lower of the SOA record's TTL and the SOA minimum field, which is the last number in the SOA.
>
> ```bash
> dig example.com SOA           # note the record TTL and the last field
> dig new.example.com @8.8.8.8  # NXDOMAIN plus the SOA with a counting-down TTL
> ```
>
> The classic trap: a deploy script or a person queries `new.example.com` before the record is created. The resolver caches NXDOMAIN, and for minutes or hours afterwards it keeps saying the name does not exist, even though the authoritative server already has it. It looks as if record creation failed.
>
> To confirm, query the authoritative server with `+norecurse`. If the answer is there, you are only waiting on the negative cache.
>
> Prevention: create the record before anything looks it up, make automation check the authoritative server rather than a recursive resolver, and keep the SOA minimum modest, for example a few minutes.
>
> **Follow-up:** *Can you flush it?* — Only on caches you control, though some public resolvers offer a purge page.

> [!question]- 17. Compare the TLS 1.2 and TLS 1.3 handshakes.
> A full TLS 1.2 handshake takes two round trips; TLS 1.3 takes one.
>
> In 1.2 the client sends ClientHello, the server answers with ServerHello, Certificate, ServerKeyExchange and ServerHelloDone, then the client sends its key exchange and Finished, and waits for the server's Finished.
>
> In 1.3 the client guesses the key exchange group and sends its key share in the ClientHello. The server replies with its share and, already encrypted, EncryptedExtensions, Certificate, CertificateVerify and Finished. A wrong guess costs an extra round trip (HelloRetryRequest).
>
> | | 1.2 | 1.3 |
> |---|---|---|
> | Full handshake | 2 RTT | 1 RTT |
> | Forward secrecy | Depends on cipher suite | Yes for all certificate handshakes |
> | Ciphers | Many, including CBC | AEAD only |
> | Certificate on wire | Cleartext | Encrypted |
> | Early data | No | 0-RTT on resumption |
>
> Forward secrecy comes from ephemeral (EC)DHE: stealing the server's private key later does not decrypt captured traffic. Static RSA key exchange was removed.
>
> ```bash
> openssl s_client -connect example.com:443 -servername example.com -tls1_3
> ```
>
> **Follow-up:** *Is TCP's handshake included in those numbers?* — No. Add one RTT for TCP.

> [!question]- 18. How does a client validate a certificate chain, and what goes wrong most often?
> The client builds a path from the leaf through intermediates to a root in its trust store, then checks:
>
> - the hostname matches a Subject Alternative Name (the CN is no longer used by modern clients);
> - each signature verifies against the next certificate's public key;
> - every certificate is inside its validity window;
> - CA constraints and key usage allow that role;
> - revocation status, to the extent the client checks it (CRL or OCSP).
>
> The server must send the leaf and the intermediates. The most common mistake is leaving out an intermediate. Browsers often hide it by using a cached copy or fetching it through the AIA extension, while curl, Java or a mobile app fail with "unable to get local issuer certificate".
>
> ```bash
> openssl s_client -connect example.com:443 -servername example.com -showcerts </dev/null
> openssl x509 -in cert.pem -noout -subject -issuer -dates -ext subjectAltName
> openssl verify -CAfile root.pem -untrusted intermediate.pem cert.pem
> ```
>
> Other frequent causes are expiry and clock skew. Automate renewal with ACME or cert-manager, and alert on both renewal failure and the expiry date actually served. Public certificate lifetimes are getting shorter, so manual renewal does not scale.
>
> **Follow-up:** *What is OCSP stapling?* — The server attaches a CA-signed status response, so the client need not contact the CA. Note that some CAs have dropped OCSP in favour of CRLs.

> [!question]- 19. What is SNI, and why does it matter?
> Server Name Indication is a ClientHello extension that carries the hostname the client wants. The server, proxy or load balancer uses it to choose the right certificate, so many HTTPS domains can share one IP.
>
> It is sent in cleartext, even in TLS 1.3, unless Encrypted Client Hello is in use. So an observer can see which host you connect to, and L4 devices can route on it without terminating TLS (SNI passthrough).
>
> Debugging gotcha: a test without SNI may get the default certificate and suggest a problem that real clients do not have. Set it explicitly:
>
> ```bash
> openssl s_client -connect 203.0.113.10:443 -servername api.example.com
> curl -v --resolve api.example.com:443:203.0.113.10 https://api.example.com/
> ```
>
> `--resolve` is very useful: it targets a specific backend or a new load balancer while keeping correct SNI and Host header, before you change DNS.
>
> SNI (TLS layer) and the `Host` header (HTTP layer) are separate. A proxy may route on one and then the other, and a mismatch gives confusing 404 or 421 responses.
>
> **Follow-up:** *What about clients without SNI?* — They receive the default certificate; only very old clients are affected.

> [!question]- 20. Compare HTTP/1.1, HTTP/2 and HTTP/3.
> The main difference is how they handle concurrency and head-of-line blocking.
>
> | | HTTP/1.1 | HTTP/2 | HTTP/3 |
> |---|---|---|---|
> | Transport | TCP | TCP | QUIC over UDP |
> | Concurrency | One request at a time per connection in practice | Many streams per connection | Many independent streams |
> | HOL blocking | Application level | TCP level only | Not across streams |
> | Header compression | None | HPACK | QPACK |
> | New connection | TCP then TLS | TCP then TLS | Combined, 1 RTT |
>
> HTTP/1.1 clients work around blocking with about six parallel connections per host, each paying its own slow start. HTTP/2 multiplexes streams over one connection, but a lost TCP segment still stalls all of them, because TCP delivers bytes strictly in order. HTTP/3 moves streams into the transport, so loss affects only the streams whose data was lost.
>
> Operational notes: gRPC depends on HTTP/2. HTTP/3 needs UDP 443 open and is usually discovered through the `Alt-Svc` header or HTTPS DNS records, with fallback to HTTP/2.
>
> ```bash
> curl -sI --http2 https://example.com -o /dev/null -w '%{http_version}\n'
> ```
>
> **Follow-up:** *Is HTTP/2 always faster?* — No. On lossy links one HTTP/2 connection can do worse than several HTTP/1.1 connections.

> [!question]- 21. Which load balancing algorithm would you choose, and why?
> It depends on how much request cost varies and whether backends are equal.
>
> | Algorithm | Good for | Weakness |
> |---|---|---|
> | Round robin | Equal backends, similar requests | Balances counts, not work |
> | Weighted round robin | Mixed instance sizes | Weights go stale |
> | Least connections / least requests | Variable durations | Needs accurate state |
> | Power of two choices | Large fleets, many balancers | Approximate |
> | Consistent hash | Affinity, cache locality | Hot keys cause imbalance |
>
> My default for HTTP services is per-request least-outstanding or P2C. I use consistent hashing only when I need the same key on the same backend, and I avoid plain IP hash when many users sit behind one NAT.
>
> Two gotchas. First, a fast-failing backend has very few active requests, so least-connections can send it more traffic and create an error sinkhole; outlier detection is needed. Second, a newly added backend gets a burst from least-connections while its cache is cold, so use slow start.
>
> **Follow-up:** *How do you prove imbalance?* — Compare per-backend request rate, active requests and latency percentiles, not just the fleet average.

> [!question]- 22. Active versus passive health checks: how do you design health checking?
> Active checks probe an endpoint on a timer. Passive checks (outlier detection) watch real traffic and eject backends that return errors or time out.
>
> | | Active | Passive |
> |---|---|---|
> | Detects before user traffic | Yes | No |
> | Sees real request path | Only what the endpoint tests | Yes |
> | Extra load | Yes | No |
> | Low traffic | Works | Poor signal |
>
> I use both.
>
> The hard part is endpoint depth. A `/health` that always returns 200 keeps a backend with an exhausted database pool in rotation. But a check that requires every shared dependency is dangerous too: if the database blips, all backends fail at once and you have turned a partial outage into a total one.
>
> So: readiness checks what is specific to this instance (its own pool, warm-up, local disk); shared dependency failures are handled with circuit breakers and degraded responses; liveness stays shallow. Require several consecutive failures before ejecting, and cap the share of the pool that can be ejected. Envoy has a maximum ejection percentage, and some balancers "fail open" when every target is unhealthy.
>
> **Follow-up:** *Why should liveness not check the database?* — Restarting the app will not fix the database and causes a restart storm.

> [!question]- 23. How does NAT work, and what does it break?
> NAT rewrites addresses, and usually ports, so many private hosts share one public address. The device keeps a translation table keyed on the flow and reverses the rewrite for replies. SNAT or masquerade changes the source on the way out; DNAT changes the destination, as in port forwarding.
>
> What it breaks:
>
> - Inbound connections cannot start without a mapping, so peer-to-peer needs STUN, TURN and ICE.
> - Idle mappings expire, leaving half-open connections.
> - Ports are finite. Many clients behind one NAT talking to the same destination can exhaust them.
> - The server sees one source IP, which breaks per-IP rate limiting and allowlist granularity.
> - Protocols that embed addresses in the payload, such as FTP active mode or SIP, need helpers.
>
> ```bash
> iptables -t nat -L -n -v
> conntrack -L | head
> sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
> ```
>
> NAT is not a security control by itself, even though it blocks unsolicited inbound traffic as a side effect.
>
> **Follow-up:** *How do you fix NAT port exhaustion?* — Reuse connections, add NAT IPs, spread across destinations, or bypass NAT with private endpoints.

> [!question]- 24. What options do you have for connecting networks: IPsec, WireGuard, GRE, peering, transit gateway?
> They differ in encryption, encapsulation and scale.
>
> | Option | What it is | Use it for |
> |---|---|---|
> | Site-to-site IPsec | Encrypted tunnel between gateways (IKE plus ESP) | On-prem to cloud over the internet |
> | WireGuard | Small, modern UDP tunnel with fixed crypto | Simple host or site VPNs |
> | GRE | Encapsulation with no encryption | Carrying other protocols or routing over a tunnel |
> | VPC peering | Private routed link between two VPCs | Few VPCs; not transitive |
> | Transit gateway or hub | Central router for many networks | Many VPCs and on-prem |
> | Dedicated link (Direct Connect, Interconnect) | Private circuit | Predictable bandwidth and latency; encryption is not automatic |
>
> Two gotchas come up constantly. Tunnels add headers, so the effective MTU drops (WireGuard typically uses 1420), and you may need MSS clamping. And peering requires non-overlapping CIDRs and does not forward traffic onward to a third network.
>
> For resilience I run two tunnels with BGP so failover is automatic.
>
> **Follow-up:** *Route-based or policy-based IPsec?* — Route-based: a tunnel interface plus routing, which works with BGP and is easier to operate.

> [!question]- 25. Someone says "I can't reach service X". How do you approach it?
> First I pin down the symptom: from where, to what name and port, since when, and what exact error. Then I go up the stack.
>
> ```bash
> dig +short api.example.com                 # 1. name resolves, and to what I expect?
> nc -zv api.example.com 443                 # 2. TCP port reachable?
> mtr -T -P 443 api.example.com              #    where does the path stop?
> openssl s_client -connect api.example.com:443 -servername api.example.com   # 3. TLS
> curl -v https://api.example.com/health     # 4. application response
> ```
>
> The error narrows it down: "could not resolve" is DNS; a timeout usually means a silent drop (firewall, route, NACL); "connection refused" means an RST (nothing listening or an active reject); a certificate error is TLS; a 5xx means the network path works.
>
> Then I compare vantage points. If it works from A and not from B, the difference between them is the lead: resolver answers, routes, security rules, proxy settings.
>
> I do not rely on ping alone, since ICMP is often blocked while TCP works, and the reverse. When it is still unclear I capture on both ends: whether the SYN arrives and whether the SYN-ACK returns tells me which direction is broken.
>
> **Follow-up:** *`curl` shows where time goes?* — Yes, with `-w` and `time_namelookup`, `time_connect`, `time_appconnect`, `time_starttransfer`.

## Deep

> [!question]- 26. Explain slow start, congestion avoidance and reaction to loss.
> A new connection does not know the path capacity, so it starts with a small congestion window (10 segments on modern stacks, RFC 6928) and doubles it every RTT. That is slow start. When `cwnd` reaches `ssthresh`, or loss appears, growth changes: in classic Reno, one segment per RTT. This is AIMD, additive increase and multiplicative decrease.
>
> Reaction depends on the loss signal:
>
> | Signal | Reno behaviour |
> |---|---|
> | Three duplicate ACKs | Fast retransmit and fast recovery: `cwnd` roughly halved |
> | Retransmission timeout | `cwnd` collapses to 1 segment, `ssthresh` to about half the flight size, slow start again |
>
> CUBIC, the Linux default, reduces to about 70% rather than half. Modern Linux also uses SACK and time-based loss detection (RACK), not just duplicate ACK counting.
>
> Why it matters: a short transfer may finish while still in slow start, so throughput is limited by round trips, not bandwidth. That is why connection reuse matters so much. By default Linux also reduces the window after an idle period (`tcp_slow_start_after_idle`).
>
> ```bash
> ss -ti     # cwnd, ssthresh, rtt, retrans
> ```
>
> **Follow-up:** *Why is an RTO so much worse than fast retransmit?* — You wait at least the timeout (200 ms minimum on Linux) and then restart from one segment.

> [!question]- 27. Compare CUBIC and BBR. When would you switch?
> CUBIC is loss-based: it grows until packets drop, then backs off. BBR is model-based: it estimates bottleneck bandwidth and minimum RTT and paces sending to match.
>
> | | CUBIC | BBR |
> |---|---|---|
> | Signal | Packet loss | Delivery rate and RTT |
> | Queues | Fills buffers, adds to bufferbloat | Aims to keep queues short |
> | Random loss (Wi-Fi, long haul) | Backs off needlessly | Tolerates it much better |
> | Fairness | Baseline | BBRv1 can crowd out CUBIC and retransmit heavily |
>
> CUBIC's window growth is a cubic function of time since the last loss, so it recovers quickly on long fat networks and depends much less on RTT than Reno.
>
> I would consider BBR for servers sending over lossy or long-distance paths, such as internet-facing downloads to mobile users. It only affects the sending side. Inside a low-loss data centre the gain is usually small.
>
> ```bash
> sysctl net.ipv4.tcp_available_congestion_control
> sysctl net.ipv4.tcp_congestion_control
> sysctl -w net.ipv4.tcp_congestion_control=bbr   # new connections; test first
> ```
>
> Mainline kernels ship BBRv1; later versions improve fairness and loss response but are not necessarily in your kernel. I measure retransmits and tail latency before and after.
>
> **Follow-up:** *What is pacing?* — Spreading packets over time instead of sending a whole window in a burst.

> [!question]- 28. What is the bandwidth-delay product, and why can a 1 Gbps link deliver only 80 Mbps?
> BDP = bandwidth × RTT. It is how much data must be in flight to keep the pipe full. For 1 Gbps at 100 ms that is 100 Mbit, about 12.5 MB.
>
> A single TCP stream cannot exceed window ÷ RTT. With a 1 MB window and 100 ms RTT that is about 10 MB/s, or 80 Mbps, regardless of link speed.
>
> What limits the window: socket buffer maximums, an application that sets `SO_RCVBUF` itself (which disables autotuning), missing window scaling, or `cwnd` held down by loss.
>
> On Linux, autotuning grows buffers up to the third value of `tcp_rmem` and `tcp_wmem`; `net.core.rmem_max` and `wmem_max` cap what applications can request explicitly. The default maximums differ by kernel and distribution, commonly a few MB.
>
> ```bash
> sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max
> sysctl -w net.ipv4.tcp_rmem="4096 131072 16777216"
> sysctl -w net.ipv4.tcp_wmem="4096 65536 16777216"
> ```
>
> Alternatives are parallel streams or moving data closer. Bigger buffers cost memory per connection, so I do not raise them blindly on a server with many sockets.
>
> **Follow-up:** *Loss is 1% on that path. Do buffers help?* — Hardly. A loss-based algorithm is then limited by loss, so fix the loss or try BBR.

> [!question]- 29. How do you read `ss -ti` output?
> It shows the kernel's per-connection TCP state.
>
> ```text
> cubic wscale:7,7 rto:204 rtt:3.2/1.1 mss:1448 pmtu:1500
> cwnd:38 ssthresh:21 bytes_acked:184032 segs_out:142 segs_in:98
> send 137.4Mbps lastsnd:12 lastrcv:3012 retrans:2/45
> ```
>
> - `rtt:3.2/1.1`: smoothed RTT and variation in ms. RTO is derived roughly as `srtt + 4*rttvar`, with a floor.
> - `rto:204`: current retransmission timeout in ms.
> - `cwnd:38`: in segments; multiply by `mss` for bytes, about 55 KB here.
> - `ssthresh:21`: threshold between slow start and congestion avoidance. `cwnd` above it means congestion avoidance.
> - `retrans:2/45`: 2 retransmitted segments currently outstanding, 45 retransmitted over the life of the connection.
> - `pmtu`, `wscale`: path MTU and window scale factors.
>
> What I look for: retransmits that keep increasing (loss on the path), RTT far above the baseline (queueing), and the `app_limited`, `rwnd_limited` or `sndbuf_limited` markers that say what is holding throughput back.
>
> To compute a rate, compare retransmits with `segs_out`, not with the figure before the slash. Also check `nstat -az TcpRetransSegs` for the host-wide view.
>
> **Follow-up:** *What does a large Send-Q on an established socket mean?* — Data not yet acknowledged: the path or the peer is not keeping up.

> [!question]- 30. What is ECN?
> Explicit Congestion Notification lets a router signal congestion by marking packets instead of dropping them. The sender slows down without having to lose and retransmit data.
>
> Mechanically: the sender marks packets as ECN-capable in two bits of the IP header. A congested router with active queue management changes that to "congestion experienced". The receiver echoes this back with the ECE flag in TCP, the sender reduces its window and confirms with CWR.
>
> It needs both endpoints to negotiate it in the handshake, a bottleneck router that marks, and no middlebox that strips or mishandles the bits. A non-ECN router on the path simply drops as usual.
>
> ```bash
> sysctl net.ipv4.tcp_ecn
> # 0 = disabled
> # 1 = request on outgoing and accept on incoming
> # 2 = accept when the peer asks, do not request (common default)
> ```
>
> With the default of 2, a Linux server will use ECN if a client asks, but outgoing connections will not request it.
>
> It is most useful with queue disciplines such as fq_codel, and in data centre schemes like DCTCP, which reacts to the proportion of marked packets rather than just their presence.
>
> **Follow-up:** *Why was it slow to be adopted?* — Some middleboxes dropped or cleared ECN-marked traffic.

> [!question]- 31. How does HTTP/2 multiplexing work, and what does it not solve?
> HTTP/2 splits each request and response into binary frames tagged with a stream ID, and interleaves frames from many streams on one TCP connection. A large response no longer blocks a small one behind it.
>
> ```text
> [HEADERS s=1][HEADERS s=3][DATA s=1][DATA s=3][DATA s=1][DATA s=3 END]
> ```
>
> It adds HPACK header compression with a shared table, so repeated headers are sent as short references, and per-stream and per-connection flow control.
>
> What it does not solve is transport-level head-of-line blocking. TCP sees one ordered byte stream. If one segment is lost, bytes received after it stay in the kernel buffer until the retransmission arrives, even if they belong to other streams. On a lossy link this can be worse than six HTTP/1.1 connections.
>
> Operational points:
>
> - Servers limit concurrent streams (`SETTINGS_MAX_CONCURRENT_STREAMS`, often around 100), so busy clients queue or need more connections.
> - One long-lived connection defeats L4 balancing.
> - Rapid stream open and reset has been used for DoS (the "Rapid Reset" attack), so keep servers patched.
>
> **Follow-up:** *What happens on shutdown?* — The server sends GOAWAY so clients finish in-flight streams and open a new connection.

> [!question]- 32. What does QUIC do differently, and why is it built on UDP?
> QUIC is a transport with reliability, congestion control, encryption and streams built in. It runs on UDP because NATs and firewalls already pass UDP, whereas a new IP protocol would be dropped. It can also evolve in userspace without kernel upgrades.
>
> Key differences:
>
> - Independent streams: ordering is per stream, so loss stalls only the streams whose data was in the lost packet. A single packet can carry frames from several streams.
> - TLS 1.3 is integrated and mandatory: 1 RTT for a new connection, optional 0-RTT on resumption.
> - Connection IDs instead of the 4-tuple, so a connection survives a change from Wi-Fi to cellular.
> - Most transport metadata is encrypted, which limits middlebox interference and also limits what you can see in a packet capture.
>
> Trade-offs: higher CPU cost than kernel TCP with hardware offload, UDP sometimes blocked or throttled, and load balancers must route on Connection ID to keep migration working.
>
> QPACK replaces HPACK because HPACK assumes in-order delivery; QPACK can still block briefly on a header table update.
>
> ```bash
> curl --http3 -v https://example.com   # needs a curl build with HTTP/3
> ```
>
> **Follow-up:** *Is 0-RTT safe?* — It is replayable, so only idempotent requests.

> [!question]- 33. How do TLS session resumption and 0-RTT work, and what are the risks?
> Resumption reuses secrets from an earlier handshake so the certificate exchange is skipped. TLS 1.2 used server-side session IDs or session tickets; TLS 1.3 unifies this as pre-shared keys delivered in tickets. A ticket holds session state encrypted with a server-side key, so any server with the key can resume without a shared cache.
>
> 0-RTT lets a TLS 1.3 client send application data with the first flight of a resumed connection.
>
> Risks:
>
> - Replay: an attacker can capture the early data and resend it. Only idempotent requests should be accepted, or disable 0-RTT. A server can signal `425 Too Early`.
> - Early data has no forward secrecy.
> - Ticket keys: if they are long-lived and leak, TLS 1.2 ticket-resumed sessions can be decrypted from captures. In TLS 1.3, resumption with a fresh (EC)DHE exchange keeps forward secrecy for 1-RTT data, but early data is exposed. So rotate ticket keys often and distribute them securely.
>
> ```bash
> openssl s_client -connect example.com:443 -sess_out s.pem
> openssl s_client -connect example.com:443 -sess_in s.pem     # look for "Reused"
> ```
>
> With TLS 1.3 the ticket arrives after the handshake, so keep the first connection open long enough to receive it.
>
> **Follow-up:** *Is GET always safe for 0-RTT?* — Only if your GET handlers really have no side effects.

> [!question]- 34. What is mTLS, and how do its failures show up?
> Mutual TLS authenticates both sides. The server sends a CertificateRequest; the client returns its certificate and a CertificateVerify signature proving it holds the private key. It is the usual basis of service-to-service identity, often done by mesh sidecars so applications need no changes.
>
> mTLS gives authentication and encryption, not authorization. You still need a policy saying which identity may call what.
>
> Failures happen before any HTTP request, so there is often no status code: you see "connection reset", a TLS alert such as `bad certificate` or `unknown ca`, or a proxy 503. In TLS 1.3 the client may consider the handshake finished and only then receive the alert, which makes it look like a post-connect reset.
>
> Common causes: expired client certificate, rotated CA with the trust bundle not updated everywhere, wrong SAN or identity, or one side still sending plaintext.
>
> ```bash
> openssl s_client -connect svc:443 -servername svc \
>   -cert client.pem -key client.key -CAfile ca.pem
> ```
>
> Safe CA rotation: distribute a bundle with old and new roots, then issue new leaf certificates, then remove the old root.
>
> **Follow-up:** *What should you monitor?* — Days to expiry of every leaf and CA certificate, and handshake failure counters.

> [!question]- 35. How does BGP work, and how does it differ from OSPF?
> BGP exchanges reachability between autonomous systems. Each advertisement says "I can reach this prefix, through this sequence of ASes". That AS_PATH is why it is called path-vector. A router that sees its own ASN in the path rejects the route, which prevents loops.
>
> OSPF and IS-IS are link-state protocols used inside one network: every router holds a topology map and computes shortest paths. Sharing full topology across independently run networks would neither scale nor be acceptable for policy reasons.
>
> Best path selection is policy first. Roughly: highest local preference, shortest AS_PATH, origin, lowest MED, eBGP over iBGP, lowest IGP cost to the next hop, then tie-breakers. Vendors add their own steps. And before any of this, longest prefix match decides which route forwards a packet.
>
> So BGP knows nothing about latency or bandwidth. A short AS_PATH can cross a congested intercontinental link.
>
> Convergence is slow compared with an IGP, seconds to minutes, because each AS processes and propagates changes in turn and may try stale alternate paths. Flapping routes make it worse; dampening exists but is used cautiously as it can punish recovery.
>
> **Follow-up:** *How do you steer inbound traffic?* — AS_PATH prepending, more specific prefixes, communities the upstream honours, or MED to a single neighbor AS. All are influence, not control.

> [!question]- 36. What is the difference between eBGP and iBGP?
> eBGP runs between different ASes; iBGP runs between routers inside one AS.
>
> | | eBGP | iBGP |
> |---|---|---|
> | Peers | Usually directly connected (TTL 1 by default; `ebgp-multihop` otherwise) | Often several hops apart, over an IGP |
> | AS_PATH | Own ASN prepended | Unchanged |
> | Re-advertising | Learned routes go to other peers per policy | iBGP-learned routes are not passed to other iBGP peers |
>
> The last row exists because AS_PATH does not change inside an AS, so it cannot detect loops there. The consequence is that iBGP needs a full mesh, n(n-1)/2 sessions, unless you use route reflectors or confederations.
>
> The common mistake: eBGP to two upstreams works, but internal routers without a full mesh or reflectors never learn some external routes.
>
> Another one: iBGP does not change the next hop by default, so internal routers may hold a route whose next hop they cannot reach. Use `next-hop-self` or carry the external link subnets in the IGP.
>
> ```text
> show bgp summary
> show ip bgp 203.0.113.0/24
> show bgp neighbor <ip> routes
> ```
>
> **Follow-up:** *Where does a cloud engineer meet BGP?* — Direct Connect or Interconnect, dynamic VPNs, and CNIs that advertise pod CIDRs.

> [!question]- 37. What is a BGP hijack or route leak, and what does RPKI protect against?
> A hijack is an AS originating a prefix it does not control. A route leak is propagating routes beyond their intended scope, for example re-advertising one provider's full table to another. Both work because BGP trusts neighbors by default. Most incidents are misconfiguration, though hijacks are also used to intercept traffic.
>
> Longest prefix match makes it worse: a hijacker announcing a more specific /24 wins over your /22 everywhere it propagates.
>
> RPKI lets an address holder publish a signed ROA: which AS may originate a prefix, and up to what length. Routers doing origin validation mark routes Valid, Invalid or NotFound, and can reject Invalid ones.
>
> Limits: it validates only the origin, not the path. A leak that preserves the correct origin, or a forged path ending in the right AS, still passes. BGPsec would validate the path but is barely deployed; newer approaches such as ASPA target leaks.
>
> So defence is layered: ROAs with a tight max length, origin validation at providers, strict prefix filters (IRR-based), maximum-prefix limits, and external monitoring that alerts on unexpected origins or paths.
>
> **Follow-up:** *Where can you look during an incident?* — Public route collectors and looking glasses such as RIPE RIS and RouteViews.

> [!question]- 38. How does anycast work, and how does it compare with DNS-based geo-routing?
> With anycast, many locations announce the same prefix through BGP, and routing delivers each client to the best one by BGP's view. That is topological, not geographic: peering arrangements can send a user to a distant site.
>
> | | Anycast | DNS geo-routing |
> |---|---|---|
> | Decision | Routing | Authoritative DNS answer |
> | Failover | Route withdrawal, usually seconds to tens of seconds | TTL plus caches |
> | Weighted split | No native percentages | Yes |
> | Location accuracy | Network topology | Resolver location, unless EDNS Client Subnet |
> | Needs | Your own prefix and ASN, or a provider | A geo-aware DNS service |
>
> It is used by root and TLD DNS, public resolvers, CDN edges and DDoS scrubbing, because load and attack traffic spread across sites. They spread only as evenly as BGP spreads clients.
>
> TCP over anycast works because routes are usually stable, but a route change mid-connection lands packets at a site with no state, which resets it.
>
> For canaries I layer: anycast gets users to the nearest point of presence, then an L7 balancer does percentage routing. Traffic engineering such as prepending shifts load only coarsely.
>
> **Follow-up:** *Why are 13 root server letters enough?* — Each letter is anycast from many instances worldwide.

> [!question]- 39. What is consistent hashing, and why are virtual nodes needed?
> With `hash(key) % N`, changing N remaps almost every key, which empties caches or drops sessions exactly during a scale event or failure.
>
> Consistent hashing places both backends and keys on a ring. A key goes to the first backend clockwise from its position. Removing a backend moves only its keys; adding one takes over just part of the ring, about 1/N of keys.
>
> ```text
> B1 ---- B2 ---- B3 ---- B4 ---- (wraps to B1)
> K1 lies between B1 and B2  -> B2
> remove B2                  -> K1 moves to B3, other keys stay
> ```
>
> With only a few points the arcs are very uneven, and a removed backend dumps all its load on one neighbour. Virtual nodes give each backend many positions, often 100 or more, which evens out the load and spreads a failed node's keys across the rest. Weights become a different number of virtual nodes.
>
> Alternatives are Maglev hashing and rendezvous hashing. None of them fixes a single hot key; that needs replication, key splitting or bounded-load hashing, which overflows to the next node when one is too busy.
>
> **Follow-up:** *Better than sticky sessions?* — Better still is keeping state in a shared store, so affinity becomes an optimisation and not a requirement.

> [!question]- 40. Explain power of two choices and Direct Server Return.
> **Power of two choices:** pick two backends at random and send the request to the less loaded one. It gets close to least-connections quality with almost no coordination, and it improves maximum imbalance dramatically over purely random choice. Checking three or more adds little.
>
> It also helps with many independent balancers. If each one sends to "the least loaded" based on stale data, they all pile onto the same backend; randomness breaks that herd. Envoy's least-request policy and Linkerd (with latency weighting) use this idea.
>
> **Direct Server Return:** the balancer handles only inbound packets, and backends reply straight to the client. It is valuable when responses are much larger than requests, such as video.
>
> ```text
> client --> LB (VIP) --> backend (VIP on loopback, ARP suppressed)
> client <------------------- backend
> ```
>
> Each backend must own the VIP without answering ARP for it, or it steals traffic from the balancer and causes random failures. Classic layer 2 DSR needs balancer and backends on one segment; tunnel-based variants remove that. The balancer never sees responses, so no response rewriting, caching or passive health signals from them, and TLS terminates on the backend.
>
> **Follow-up:** *Which Linux settings suppress ARP?* — `arp_ignore=1` and `arp_announce=2`.

## Scenario

> [!question]- 41. Small requests to a service work, but large responses hang. How do you diagnose it?
> That pattern points to an MTU problem, usually broken Path MTU Discovery across a tunnel or overlay.
>
> **Why:** the handshake and small requests fit in small packets. Full-size packets exceed a link's MTU. With the Don't Fragment bit set, the router should return ICMP "fragmentation needed". If a firewall drops that ICMP, the sender keeps retransmitting the same oversized packet.
>
> **Check:**
>
> ```bash
> ping -M do -s 1472 host      # 1472 + 28 = 1500
> ping -M do -s 1372 host      # works here but not above: MTU is in between
> tracepath host               # reports path MTU
> ip link show                 # compare interface MTUs, including tunnel and pod interfaces
> tcpdump -ni eth0 'host <ip>'
> ```
>
> In the capture I expect to see large segments retransmitted with no ACK, while small ones are acknowledged. If ping is blocked, I test with `curl` on responses of growing size.
>
> **Fix:** set the correct MTU on the tunnel or CNI interface; allow ICMP type 3 code 4 (and ICMPv6 Packet Too Big); or clamp MSS on the gateway:
>
> ```bash
> iptables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN \
>   -j TCPMSS --clamp-mss-to-pmtu
> ```
>
> `net.ipv4.tcp_mtu_probing=1` helps as a safety net.
>
> **Prevention:** account for encapsulation overhead in network design and include a large-payload check in synthetic monitoring.
>
> **Follow-up:** *Does MSS clamping help UDP?* — No; UDP applications need a smaller datagram size or their own probing.

> [!question]- 42. A TLS error appears in a Java service and in curl, but the site opens fine in your browser. What is happening?
> Most likely the server is not sending the intermediate certificate. My browser fills the gap from its cache or by AIA fetching; the other clients do not.
>
> **Check what the server actually sends:**
>
> ```bash
> openssl s_client -connect api.example.com:443 -servername api.example.com -showcerts </dev/null
> ```
>
> - Only one certificate and `unable to get local issuer certificate`: missing intermediate.
> - Full chain but still failing: the client's trust store lacks the root (old image, Java `cacerts`, private CA).
> - Expired: check `-dates` and also the client clock with `timedatectl`.
> - Name mismatch: check SANs, and whether the client sends SNI.
> - Different issuer than expected: a TLS-inspecting proxy.
>
> **Check every endpoint.** Behind DNS round robin or several balancer nodes, one may have the old configuration, which gives intermittent failures. Loop over each IP with `curl --resolve`.
>
> **Fix:** configure the server with the full chain (leaf then intermediates, usually the `fullchain` file). For a private CA, add the root to the client trust store. Do not "fix" it with `-k` or by disabling verification.
>
> **Prevention:** validate the chain in CI and monitoring using a clean client with no cached intermediates, and alert on expiry of the served certificate, not only of the file on disk.
>
> **Follow-up:** *Should the server send the root?* — Not needed; the client must already trust it.

> [!question]- 43. You created a DNS record ten minutes ago, but some users still get NXDOMAIN, and others resolve it. How do you investigate?
> I work out which layer in the chain holds the wrong answer.
>
> **1. Ground truth** at every authoritative server:
>
> ```bash
> dig NS example.com +short
> dig new.example.com @ns1.example-dns.com +norecurse
> dig new.example.com @ns2.example-dns.com +norecurse
> ```
>
> If one has it and another does not, zone replication is broken; compare SOA serials.
>
> **2. Public and affected resolvers:**
>
> ```bash
> dig new.example.com @8.8.8.8
> dig new.example.com @1.1.1.1
> ```
>
> NXDOMAIN with an SOA whose TTL counts down means negative caching: someone queried before the record existed. Wait it out, or purge where the resolver allows it.
>
> **3. Other explanations:**
>
> - Split-horizon DNS: internal and external views differ, so users on VPN see something else.
> - DNSSEC failure: validating resolvers return SERVFAIL (not NXDOMAIN). Check `dig +dnssec`, `delv`, and whether `dig +cd` succeeds.
> - Wrong zone edited: the record is in a zone that is not the delegated one. `dig +trace` reveals it.
>
> **Prevention:** have pipelines verify against authoritative servers, do not query names before creating them, keep the negative TTL short, and monitor from more than one vantage point, inside and outside.
>
> **Follow-up:** *Difference between NXDOMAIN and SERVFAIL?* — NXDOMAIN is a definitive "no such name"; SERVFAIL means the resolver could not get or validate an answer.

> [!question]- 44. A service behind NAT starts seeing intermittent outbound connection failures under load. What do you check?
> I suspect port or connection-tracking exhaustion, but confirm which.
>
> **Get the exact error.** `EADDRNOTAVAIL` means the local host has no free source port for that destination. Connect timeouts suggest the NAT or the path is dropping.
>
> **On the host:**
>
> ```bash
> ss -s
> ss -tan state time-wait | awk 'NR>1 {print $4}' | sort | uniq -c | sort -nr
> sysctl net.ipv4.ip_local_port_range
> sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
> dmesg | grep -i conntrack
> ```
>
> Thousands of connections to one destination means churn. A full conntrack table drops new flows.
>
> **On the NAT:** check the gateway's port allocation errors and active connection metrics. The limit is per destination: an AWS NAT gateway, for example, supports about 55,000 simultaneous connections per public IP to one destination. Other NAT products preallocate a small port block per VM, which runs out much earlier.
>
> **Fix:** reuse connections (keep-alive, pooling, one shared HTTP client rather than one per request); add NAT addresses or raise the per-VM port allocation; use private endpoints for cloud services so they bypass NAT; spread across destination IPs.
>
> **Prevention:** alert on NAT port errors and conntrack usage, and load test with production connection behaviour.
>
> **Follow-up:** *Why is it intermittent?* — Ports free up as `TIME_WAIT` expires, so failures track traffic peaks.

> [!question]- 45. An API is healthy in all monitoring, but some mobile users get connection timeouts. It has both A and AAAA records. What now?
> I test the two address families separately, because monitoring may only be using IPv4.
>
> ```bash
> curl -4 -v https://api.example.com/health
> curl -6 -v https://api.example.com/health
> dig api.example.com AAAA +short
> mtr -6 -T -P 443 api.example.com
> ```
>
> If `-4` works and `-6` hangs before TLS, it is IPv6 reachability at L3 or L4, not the application.
>
> Then walk the IPv6 path: does the balancer listen on IPv6; is there a `::/0` rule for 443 in the security group; do NACLs allow IPv6 both ways; is there an IPv6 route from the subnet to the internet gateway; do backends accept it?
>
> The usual finding: IPv4 rules exist, IPv6 rules were never added when the AAAA record appeared. The rule sets are completely separate. An explicit ICMPv6 unreachable points to routing; silence points to a filter.
>
> If small requests work but large ones hang, check that ICMPv6 Packet Too Big is allowed, since IPv6 routers never fragment.
>
> **Fix:** add the matching IPv6 rule, or remove the AAAA record as a temporary mitigation until the path works.
>
> **Prevention:** probe every public endpoint over both families, and manage IPv4 and IPv6 rules together in code.
>
> **Follow-up:** *Why did some users not notice?* — Happy Eyeballs (RFC 8305) races both families and falls back to IPv4 after a short delay; clients without it wait for the full timeout.

> [!question]- 46. Your IPv6-only clients need to reach an IPv4-only service, and one application still fails. Explain the mechanism and the failure.
> The mechanism is DNS64 plus NAT64.
>
> DNS64: when a name has only an A record, the resolver synthesises an AAAA by embedding the IPv4 address in a prefix, by default `64:ff9b::/96`. NAT64: a gateway receives packets for that prefix, translates IPv6 to IPv4 and tracks state for the replies.
>
> ```text
> legacy.example.com A 203.0.113.50
>   -> DNS64 returns 64:ff9b::cb00:7132
>   -> client connects, NAT64 translates to 203.0.113.50
> ```
>
> **Why one application fails:** it uses an IPv4 literal from its configuration, or opens an `AF_INET` socket only. With a literal there is no DNS query, so nothing is synthesised, and an IPv6-only host has no IPv4 route. You see "network unreachable".
>
> **Diagnosis:** `ss` or `strace` on `connect()` shows an IPv4 destination; `dig AAAA` against the DNS64 resolver returns the synthesised address for names, so the infrastructure works.
>
> Also check: the client must use the DNS64 resolver (a hardcoded public resolver bypasses it), and DNSSEC validation on the client can reject synthesised records.
>
> **Fix:** use hostnames, make the software address-family agnostic, or use 464XLAT (a client-side translator) for software you cannot change.
>
> **Follow-up:** *Why not dual-stack everywhere?* — It is the simplest transition, but you run two sets of addressing and rules and still consume IPv4.

> [!question]- 47. Users in Europe suddenly see latency jump from 10 ms to 90 ms on an anycast API, with no errors. What happened?
> Their traffic is probably now landing on a different region, such as US East. 80 ms extra is about a transatlantic round trip.
>
> **Confirm where they land:** check a header or response field naming the serving location, compare request rates per region (Europe's site drops, another rises), and run `mtr` from European vantage points.
>
> **Why the route moved:**
>
> - The European site withdrew the prefix, possibly correctly, because health checks found no healthy upstreams.
> - The site is up but BGP changed: a lost peering session, a provider change or a filter problem.
> - A leak or policy change elsewhere altered the preferred path.
>
> Check local health, the edge routers' advertisement state and BGP sessions, then public route collectors for the prefix.
>
> **Act:** if the site is unhealthy, leave it withdrawn and check the other regions have capacity. If it is healthy, restore the announcement or session. New connections follow routes automatically; established connections to the old site break and clients must reconnect, including long-lived WebSocket and gRPC streams.
>
> **Prevention:** tie advertisements to health with hysteresis so they do not flap, plan N-1 regional capacity, alert on traffic share and latency per site, and remember failback is all at once unless an L7 layer lets you drain gradually.
>
> **Follow-up:** *What if health checks are too aggressive?* — All sites may withdraw at once; keep a fail-open safeguard.

> [!question]- 48. After a scale-out, one backend stays at 90% CPU and new ones are nearly idle. Why?
> Usually the balancer is distributing connections, not requests, and clients keep long-lived connections opened before the scale-out. gRPC or HTTP/2 behind an L4 balancer or a plain Kubernetes Service is the classic case.
>
> **Check:**
>
> - Per-backend request rate and connection count. Few connections carrying most requests confirms it.
> - `ss -tn` on the busy backend: how many peers, how old.
> - Balancer settings: algorithm, stickiness, keep-alive.
>
> **Other causes to rule out:**
>
> - Sticky sessions or IP hash with most users behind one NAT.
> - A hot key with consistent hashing.
> - New instances failing readiness, so not really in the pool.
> - Heterogeneous hardware or a noisy neighbour.
> - Cross-zone balancing turned off with uneven instance counts per zone.
>
> **Fix:** balance at L7 per request (Envoy, mesh, ALB), or use client-side balancing (a headless Service with a gRPC round-robin policy). As a simpler measure, set a maximum connection age on the server, such as gRPC's `MAX_CONNECTION_AGE`, so clients reconnect and redistribute. Switch to least-request if costs vary.
>
> **Prevention:** graph per-backend distribution and include a scale-out in load tests.
>
> **Follow-up:** *Would least-connections alone fix it?* — Only for new connections; it does not move existing ones.

> [!question]- 49. A pod or a hand-built network namespace can ping its gateway but nothing beyond the host. How do you debug it?
> The packet leaves the namespace and dies on the host, so I check forwarding, filtering, NAT and the return route.
>
> Background: the setup is a namespace, a veth pair, a bridge and NAT.
>
> ```bash
> ip netns add ns1
> ip link add br0 type bridge && ip link set br0 up
> ip addr add 10.10.0.1/24 dev br0
> ip link add veth1 type veth peer name veth1-br
> ip link set veth1 netns ns1
> ip link set veth1-br master br0 && ip link set veth1-br up
> ip netns exec ns1 ip addr add 10.10.0.2/24 dev veth1
> ip netns exec ns1 ip link set veth1 up
> ip netns exec ns1 ip route add default via 10.10.0.1
> ```
>
> **Check in order:**
>
> ```bash
> ip netns exec ns1 ip route                 # default route present?
> sysctl net.ipv4.ip_forward                 # must be 1
> iptables -L FORWARD -n -v                  # policy DROP? Docker sets this
> iptables -t nat -L POSTROUTING -n -v       # MASQUERADE rule and its counters
> tcpdump -ni br0 icmp
> tcpdump -ni eth0 icmp                      # leaving with which source IP?
> ```
>
> Seen on `br0` but not `eth0`: forwarding or FORWARD rules. Leaving `eth0` with source `10.10.0.2`: NAT missing. Leaving translated with no reply: upstream filtering or routing.
>
> If IPs work but names do not, check `resolv.conf`: a `127.x` resolver from the host is unreachable inside the namespace.
>
> **Follow-up:** *Where did `veth1` go on the host?* — It moved into the namespace; look with `ip netns exec ns1 ip link`.

> [!question]- 50. What does a CNI plugin actually do, and how would you debug a pod stuck without an IP or unable to reach pods on another node?
> When a pod is created, the container runtime invokes the CNI plugin (the kubelet asks the runtime through CRI). The plugin sets up the pod's network namespace, which the pause container holds: creates a veth pair, assigns an IP through IPAM, adds routes, and connects the host end to a bridge, a routed setup (Calico) or an eBPF datapath (Cilium).
>
> Across nodes it either encapsulates (VXLAN, IPIP) or routes pod CIDRs natively, for example by advertising them with BGP or using cloud-native addresses.
>
> **No IP (pod in ContainerCreating):**
>
> ```bash
> kubectl describe pod <pod>              # CNI errors in events
> kubectl get pods -n kube-system -o wide # CNI agent healthy on that node?
> ```
>
> Frequent cause: IPAM has no free addresses in the node block or subnet, sometimes because of leaked allocations.
>
> **Cross-node failure:** same-node traffic works, cross-node does not. Check routes to the remote pod CIDR, that the underlay allows the encapsulation (VXLAN UDP 4789 or 8472, IPIP protocol 4), cloud source/destination checks for native routing, MTU, and NetworkPolicy. Capture on the pod veth, then the node interface on both ends to find where packets vanish.
>
> ```bash
> ip route; ip -d link show type vxlan
> tcpdump -ni eth0 'udp port 4789 or udp port 8472 or proto 4'
> ```
>
> **Prevention:** monitor IP pool usage and size pod CIDRs for growth.
>
> **Follow-up:** *Overlay or native routing?* — Overlay works on any network but costs MTU and CPU; native routing is leaner but the underlay must know the pod routes.

> [!question]- 51. A load balancer reports all backends healthy, yet users see errors during a sudden traffic spike. How do you narrow it down?
> First I find who generates the error: the balancer or the backend. Access logs and separate metrics for balancer-generated and backend-returned 5xx answer this.
>
> | Signal | Likely cause |
> |---|---|
> | 502 | Backend closed or reset the connection, or bad response |
> | 503 | No capacity or no healthy target, or overflow limits |
> | 504 | Backend too slow for the balancer timeout |
> | Backend 500 while `/health` is 200 | Shallow health check |
> | Connect errors before the balancer | Balancer itself or listen queue |
>
> **Check:** backend saturation (CPU, thread and connection pools, database), listen queue overflows (`ss -lnt`, `nstat -az TcpExtListenDrops`), port exhaustion between proxy and backends, and whether a managed balancer was still scaling up.
>
> A classic intermittent 502: the backend's keep-alive timeout is shorter than the balancer's idle timeout, so the backend closes a connection just as the balancer reuses it. Make the backend timeout longer.
>
> **Mitigate:** add capacity, shed load, apply rate limits, and stop retry storms with backoff, jitter and retry budgets.
>
> **Prevention:** health checks that reflect this instance's ability to serve, autoscaling on a leading signal, pre-provisioned or reserved balancer capacity for planned events, and load tests that include the spike shape.
>
> **Follow-up:** *Why can retries make it worse?* — Each layer multiplies attempts, so an overloaded backend receives even more work.
