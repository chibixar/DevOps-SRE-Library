# Deep Dive: systemd Unit Dependency Ordering

## Ordering vs Dependency: Two Separate Axes

The single most-missed conceptual point about systemd units: **ordering** (`Before=`/`After=`) and **dependency** (`Wants=`/`Requires=`/`Requisite=`/`BindsTo=`) are orthogonal properties. A unit file can declare that it must start *after* another unit without ever requiring that unit to be present or to succeed, and it can declare a hard dependency on a unit without saying anything about the order in which the two start.

```ini
[Unit]
After=postgresql.service
Wants=postgresql.service
```

This is the idiomatic combination:
- **`Wants=`** — "try to start postgresql.service when this unit starts, but don't fail me if it doesn't start."
- **`After=`** — "if postgresql.service is going to start as part of this transaction, start it first."
- **Without `After=`** — systemd's parallel startup model is free to start both units **simultaneously**, since `Wants=` alone imposes no ordering.
- **The race** — a unit that assumes a dependency was pulled in and already running, based solely on a `Wants=` line, can race against it and connect before the dependency is listening.

**Gotcha:** `Requires=` without `After=` is a classic trap — `Requires=` pulls the other unit in and propagates an explicit stop or restart of it, but does not order the two: without `After=` both start in parallel, and this unit can start even though the required one then fails. Engineers frequently assume `Requires=` implies "starts first," then are confused when a service fails intermittently at boot because of a race, not a missing dependency.

---

## The Dependency Directives in Full

| Directive | Semantics |
|---|---|
| `Wants=` | Soft dependency — pull in the target unit, but proceed even if it fails |
| `Requires=` | Hard dependency — pulls the target in; explicit stop or restart propagates; with `After=`, this unit is not started if the target fails to start. A crash or exit of the target does not by itself stop this unit |
| `Requisite=` | Like `Requires=`, but fails immediately at start time if the target isn't already active, rather than trying to start it |
| `BindsTo=` | Stronger than `Requires=` — this unit is stopped not just when the target fails, but whenever the target unit stops or is unloaded for *any* reason (commonly paired with device/mount units that can disappear without an explicit stop) |
| `Before=` / `After=` | Pure ordering, no dependency implication at all |
| `Conflicts=` | Mutual exclusion — starting this unit stops the listed unit, and vice versa |
| `PartOf=` | Propagates stop/restart (not start) from the listed unit to this one — used for grouping units that should restart together when a parent restarts |

**Why this matters in production**:
- **Trigger** — a service with `BindsTo=network.target` bound too aggressively to a transient network namespace re-creation event (common in some container/VPN setups) can find itself stopped every time the network stack flaps, even briefly.
- **Symptom** — "my service keeps restarting for no reason," which doesn't show up as a crash in the service's own logs.
- **Where to look** — `journalctl -u <unit>` showing a `Stopped` triggered by the bound unit.

> **Gotcha:** `BindsTo=` follows the target's lifecycle for *any* stop reason — reserve it for device/mount units that can vanish, not for flapping targets.

---

## Target Units and the Boot Graph

Targets (`multi-user.target`, `graphical.target`, `network-online.target`) are synchronization points with no executable of their own — they exist purely to group and order other units. The boot graph is a directed graph where targets act as checkpoints: `multi-user.target` only becomes "reached" once everything it (transitively) `Wants=`/`Requires=` and orders `Before=` it has itself started.

```bash
systemctl list-dependencies multi-user.target          # tree view of what's pulled in to reach this target
systemctl list-dependencies --reverse network.target   # what depends ON this target
systemctl get-default                                   # the default boot target
```

**Gotcha:** `network.target` being "reached" does **not** mean the network is actually configured and usable.
- **What it means** — only that network-related units have been *ordered* against it; historically a source of services starting before DHCP/interface configuration completed.
- **The fix** — `network-online.target` exists specifically to solve this, but only works if the service declares **both** `After=network-online.target` **and** `Wants=network-online.target`.
- **The trap** — including just one of the two is a frequent misconfiguration that silently reintroduces the race on certain boot paths (e.g. a cloud-init-managed interface that comes up slightly later than usual).

---

## Socket Activation and On-Demand Starting

A `.socket` unit lets systemd listen on a port/path *before* the corresponding service exists as a running process. The first connection attempt triggers systemd to:
1. Start the paired `.service` unit.
2. Hand it the already-open listening socket via file descriptor passing.
3. Let the newly started service immediately begin accepting from a backlog that was already being queued.

```ini
# myapp.socket
[Socket]
ListenStream=8080

[Install]
WantedBy=sockets.target
```

```ini
# myapp.service (no [Install] section needed — activated by the socket, not enabled directly)
[Service]
ExecStart=/usr/local/bin/myapp
```

This decouples "port is listening" from "application has finished initializing," with two concrete effects:

| Effect | What happens |
|---|---|
| No refused connections during startup | A client connecting during the gap between socket-open and service-fully-started simply waits in the kernel's connection backlog rather than getting `ECONNREFUSED` — eliminating the brief "service restarted, connections refused for half a second" window common with services that bind their own socket in application code |
| Parallel startup of interdependent services | systemd can start several interdependent socket-activated services in parallel, since none of them need to wait for another's socket to be *open* (sockets for all of them can be pre-created immediately at boot) — only the first real connection pays the startup latency cost, and only for that one service |

> **Gotcha:** the socket being open says nothing about the application being ready — clients may sit in the backlog for the full service startup time on first connect.

---

## systemd-analyze: Measuring the Boot

```bash
systemd-analyze                      # total boot time breakdown: firmware, loader, kernel, userspace
systemd-analyze blame                # units sorted by how long each took to start, independently
systemd-analyze critical-chain        # the actual dependency chain that determined total boot time
systemd-analyze plot > boot.svg       # visual Gantt-style chart of the full boot
```

| Command | What it actually shows | Common misread |
|---|---|---|
| `blame` | Each unit's **own** startup duration | Treated as contribution to total boot time — a unit that took 8 seconds but ran entirely in parallel with other slow units contributes far less to the critical path than its ranking suggests |
| `critical-chain` | Walks the dependency graph and shows only the units on the longest `After=`-ordered path | None — this is the tool that answers "what determined how long boot took"; anything off that path, however slow, didn't delay boot completion |

> **Gotcha:** optimize from `critical-chain`, not `blame`.

---

## Worked Example: Diagnosing a Slow Boot

Scenario: a server's boot time regressed from roughly 12 seconds to over 45 seconds after a routine package update, and the regression needs attributing to a specific unit, not just "something is slow."

```bash
$ systemd-analyze
Startup finished in 3.891s (kernel) + 1.204s (initrd) + 41.662s (userspace) = 46.757s
```

Userspace is clearly where the regression lives — kernel and initrd durations are unchanged from the baseline. Next:

```bash
$ systemd-analyze blame
     31.021s cloud-init.service
      4.882s NetworkManager-wait-online.service
      1.930s systemd-udev-settle.service
      0.812s snapd.service
      ...
```

`cloud-init.service` dominates `blame`, but that alone doesn't prove it's on the critical path — it could, in principle, be running concurrently with other long units. Confirming with `critical-chain`:

```bash
$ systemd-analyze critical-chain
graphical.target @41.660s
└─multi-user.target @41.655s
  └─cloud-init.service @10.630s +31.021s
    └─network-online.target @10.625s
      └─NetworkManager-wait-online.service @5.743s +4.882s
        └─NetworkManager.service @5.700s
          └─dbus.service @5.690s
```

**Reading the chain**:
- **On the critical path** — `@10.630s +31.021s` means `cloud-init.service` started 10.6s into userspace (`@` times here exclude kernel and initrd) and ran for 31s, finishing right as the whole chain completes.
- **Not just slow in isolation** — it is the single longest contiguous segment actually blocking `multi-user.target`.

**Root cause** (from `journalctl -u cloud-init`):
- A newly added cloud-init datasource probe now retries a metadata-service HTTP call three times with a 10-second timeout each.
- Why — the updated image changed the detected datasource priority order, and the first two candidates it tries no longer respond on this platform.

**Fix** — pin the datasource list explicitly (`datasource_list: [Ec2]` or the equivalent for the actual platform) in cloud-init's configuration, rather than letting it probe every known datasource type in sequence on every boot.

**Why this matters**: `blame` alone would have correctly pointed at `cloud-init.service` in this specific case, but that's a coincidence of there being one dominant slow unit — in a boot with several moderately slow units running in parallel, `blame`'s ranking can be actively misleading about which one to optimize first, and `critical-chain` is the only output that reflects the actual dependency-graph critical path.

---

## Failure Propagation

When a `Requires=`'d unit that is also ordered with `After=` fails to start, the units requiring it are not started; an explicit stop or restart propagates to them too. A unit that crashes or exits on its own does not necessarily stop its dependents — use `BindsTo=` with `After=` for that. `OnFailure=` lets a unit trigger an arbitrary other unit (commonly an alerting/notification unit) specifically when it fails, independent of the Requires/Wants graph.

```ini
[Unit]
OnFailure=alert-oncall@%n.service
```

**Gotcha:** `Restart=on-failure` on the failing unit and `OnFailure=` on units that depend on it can interact in a way that's easy to misdesign.
- **The gap** — if the failing unit successfully restarts within its own `RestartSec=`, dependents that already tore down due to the initial failure propagation do not automatically restart themselves unless they also have their own `Restart=` policy.
- **Why** — the dependency graph reflects stop/start propagation at the moment of failure, not continuous reconciliation back to a healthy state the way a Kubernetes controller would behave.
- **Contrast** — see `06-kubernetes` for the continuous-reconciliation model controllers use instead of one-shot dependency propagation.
