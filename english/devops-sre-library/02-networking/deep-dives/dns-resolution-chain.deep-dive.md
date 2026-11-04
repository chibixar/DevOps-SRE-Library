# Deep Dive: DNS Resolution Chain

## Full Resolution Walkthrough

Resolving `www.example.com` from a cold cache, step by step:

1. **Stub resolver** (the OS-level resolver library on the client machine, e.g. glibc's resolver) checks its own tiny cache (often none/minimal) and forwards the query to a configured recursive resolver (from `/etc/resolv.conf`, DHCP-provided, or a public resolver like 8.8.8.8/1.1.1.1).
2. **Recursive resolver** checks its cache. On a miss, it must walk the hierarchy itself on the client's behalf:
   a. Query a **root server** (13 logical root server addresses, anycast to about 2,000 physical instances worldwide) — the root server doesn't know the answer but returns a referral: "ask the `.com` TLD servers, here are their addresses."
   b. Query a **TLD server** for `.com` — again a referral: "ask `example.com`'s authoritative nameservers, here are their addresses" (these NS records and glue A/AAAA records come from the domain's registration).
   c. Query the **authoritative nameserver** for `example.com` — this server actually holds the zone data and returns the final answer: the A record for `www.example.com`.
3. The recursive resolver caches the answer (and every intermediate referral — NS records for `.com` and for `example.com` are cached too, so future lookups skip steps a/b for other `.com` or `example.com` queries) for the duration of each record's TTL, then returns the final answer to the stub resolver.
4. The stub resolver returns the IP to the application, often also caching briefly at the OS level (`nscd`, `systemd-resolved`) or application level.

```bash
dig +trace www.example.com     # replicates this walk explicitly, hop by hop
dig www.example.com @8.8.8.8   # query a specific recursive resolver directly, bypassing local config
dig www.example.com +norecurse @a.gtld-servers.net   # query a TLD server directly, non-recursively, to see the referral
```

Example `+trace` output structure (abbreviated):
```
;; global options: +cmd
.                       518400  IN  NS  a.root-servers.net.
...
com.                    172800  IN  NS  a.gtld-servers.net.
...
example.com.            86400   IN  NS  ns1.example-dns.com.
...
www.example.com.        300     IN  A   93.184.216.34
```

---

## Caching Layers and Why TTL Alone Doesn't Control Propagation

A single DNS lookup from a browser can pass through up to five or six independent caches, each with its own (sometimes TTL-ignoring) behavior:

1. **Browser DNS cache** — often caches for a fixed duration regardless of TTL (historically 60s in some Chrome versions via `chrome://net-internals`, configurable but opaque to the DNS administrator).
2. **OS-level resolver cache** (`systemd-resolved`, `nscd`, Windows DNS Client service) — generally respects TTL but adds its own layer of indirection and occasionally its own minimum/maximum cache bounds.
3. **Local recursive resolver** (ISP, corporate, or self-hosted) — respects TTL per RFC, but some ISP resolvers have been known to override low TTLs with a higher minimum to reduce their own query load.
4. **Public DNS resolvers** (8.8.8.8, 1.1.1.1) — generally RFC-compliant TTL respect, but at the operator's discretion for aggressive negative caching or minimum TTL floors.
5. **Downstream application caches** — connection pools that resolve once and keep connections open for extended periods effectively freeze the DNS answer in place regardless of TTL until the connection is recycled.

**Why this matters for failover design**: lowering a record's TTL from, say, 3600s to 60s before a planned migration does not guarantee clients will pick up the new value within 60 seconds of the change.
- **TTL-ignoring caches** — some fraction of clients are behind caches that ignore or override the TTL.
- **Connection reuse** — an application holding an already-open connection to the old IP won't re-resolve DNS at all until that connection closes.

> **Key insight:** DNS-based failover is a "best effort, eventually consistent" mechanism — systems requiring fast, deterministic failover (seconds, not minutes-to-hours) use health-check-driven routing within a load balancer/anycast layer instead of relying on DNS TTL expiry alone.

---

## Negative Caching

DNS also caches the *absence* of a record (NXDOMAIN) or absence of a specific type.
- **Governing TTL** — the lower of the SOA record's own TTL and its "minimum" field, which RFC 2308 repurposed for negative caching, since the original SOA "minimum" meaning was deprecated.

**Gotcha:** a long negative-cache TTL bites when you query for a record *before* it's created (e.g. racing a deployment that creates a new DNS record).
- Resolvers may cache the NXDOMAIN response and keep returning "doesn't exist" for the configured negative TTL even after the record is actually created.
- A subtle, often-missed source of "I just created the record, why is it still not resolving" confusion.

```bash
dig example.com SOA +short    # check the negative-caching TTL (last field)
```

---

## Anycast and Root Server Operation

The 13 root server "letters" (a.root-servers.net through m.root-servers.net) are not 13 physical machines.
- **Anycast per letter** — each letter is announced via BGP anycast from multiple locations (from a handful to hundreds, depending on the letter), and routers direct queries to the topologically nearest instance.
- **Low latency worldwide** — despite the small logical number of root identities.
- **Resilience** — a DDoS against "a root server" is actually distributed against dozens-to-hundreds of independently-routed instances.

> **Key insight:** anycast, not raw server count, provides both the scalability and the resilience of the root.

This same anycast technique is used by public recursive resolvers (8.8.8.8, 1.1.1.1) and is the mechanism behind many CDN and DDoS-resilient service architectures generally, not just DNS specifically.

---

## DNSSEC

DNSSEC adds cryptographic signatures to DNS records, allowing a resolver to verify a response hasn't been tampered with (protecting against cache poisoning and off-path spoofing attacks) by chaining trust from a root zone trust anchor down through each delegation (root signs the TLD's key, TLD signs the domain's key, domain signs its own records).

```bash
dig example.com +dnssec              # request DNSSEC records (RRSIG) alongside the answer
delv example.com +vtrace             # validate locally and trace the chain of trust (`dig +sigchase` was removed)
```

**Gotcha**: DNSSEC validation failures (expired signatures, misconfigured key rollover) cause total resolution failure for validating resolvers, not a silent fallback to unsigned behavior.
- **Split symptom** — a zone's DNSSEC misconfiguration (common after a key rollover gone wrong) can make the domain unreachable specifically for users behind validating resolvers, while it appears to work fine for users behind non-validating ones.
- **Triage impact** — confusing, inconsistent reports during incident triage.

---

## Split-Horizon / Split-View DNS

Many organizations run split-horizon DNS: the same domain name resolves differently depending on whether the query originates from inside or outside the corporate/VPC network.

| Query origin | Example answer for an internal service name |
|---|---|
| Inside the corporate/VPC network | Private IP |
| Outside | Public-facing load balancer, or NXDOMAIN |

This is implemented via separate authoritative zones served conditionally based on the querying resolver's source, not a DNS protocol feature per se.

**Gotcha**: split-horizon setups are a common source of "works on my machine" / "works from the office but not from home" discrepancies, and a frequent trap during incident response when engineers debug from a location with a different view than the affected users.

---

## Practical Debugging Recipe

```bash
dig +trace <domain>                           # does resolution work at all, hop by hop?
dig <domain> @<specific-resolver>             # compare answers from different resolvers
dig <domain> +norecurse @<authoritative-ns>   # confirm the authoritative answer directly, bypassing all caching
dig <domain> SOA +short                       # check negative-cache TTL if debugging "record not found yet"
host -v <domain>                               # verbose alternative to dig
```

When a record seems "wrong" or "stale," the diagnostic question is always: wrong/stale *according to which resolver in the chain*? Querying the authoritative nameserver directly with `+norecurse` bypasses every cache and tells you the ground truth the zone is currently serving — if that's correct but clients still see the old value, the problem is caching/propagation delay somewhere downstream, not a zone misconfiguration.
