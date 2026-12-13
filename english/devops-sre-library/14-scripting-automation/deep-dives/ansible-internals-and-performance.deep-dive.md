# Deep Dive: Ansible Internals & Performance

## How a Task Actually Executes: No Persistent Agent

Ansible's core execution model, per task, per host:

- **Render** — the control node bundles the task's Python module code plus the task's arguments into a single self-contained Python file.
- **Copy** — over SSH to the target host, typically to a temp directory under the connecting user's home or `/tmp`.
- **Execute** — remotely via the host's Python interpreter; its JSON-formatted stdout is captured as the result.
- **Clean up** — the temp file is removed.
- **Repetition** — the entire cycle repeats **for every single task, against every single host, every single run**. No persistent agent process on the target host retains any state between tasks or between runs.

```
For each task in the play, for each target host:
  1. SSH connection established (or reused, if ControlPersist is configured — see below)
  2. Ansible assembles the module + its arguments into one Python file
  3. SFTP/SCP the assembled file to the target host's temp directory
  4. SSH exec: run the Python interpreter against that file
  5. Module executes, prints JSON result to stdout
  6. Control node parses the JSON, records success/failure/changed status
  7. SSH exec: rm the temp file
```

**Gotcha — why this is inherently slower per-task than agent-based tools at scale:**

| | Puppet/Chef agent | Ansible |
|---|---|---|
| Process on host | Long-running, runtime already loaded and warmed | None between tasks |
| Per run | Entire catalog executed in one local process invocation — no reconnect or code re-transfer per resource | Full SSH-connect + file-transfer + remote-Python-startup cost **per task** |
| Overhead scaling | Low constant | Higher constant × (number of tasks) × (number of hosts) |

- **Small-to-medium fleets** — this overhead is invisible in practice.
- **Large host counts with many tasks per playbook** — it becomes the dominant cost; precisely the scenario the next sections address.

---

## `forks`: The Parallelism Dial

`forks` controls how many target hosts Ansible processes **in parallel** for a given task — it is not a thread/process count for tasks within a single host, but the number of hosts being driven concurrently by the control node's forked worker processes:

```ini
# ansible.cfg
[defaults]
forks = 50
```

```bash
ansible-playbook site.yml --forks 50
```

The default `forks` value in most Ansible installations is a conservative **5**.

- **Effect** — absent explicit tuning, a playbook against a 500-host inventory processes only 5 hosts at a time per task, serializing the remaining 495 hosts' work into sequential batches of 5.
- **Why it's overlooked** — a direct, substantial multiplier on total run time, but it's a default, not something anyone explicitly configured.

**Gotcha:** raising `forks` isn't free — each forked worker consumes control-node CPU/memory and opens its own SSH connection to its target host.

- **Control-node bottleneck** — a very large `forks` on a resource-limited control node (a small CI runner, for instance) becomes the bottleneck itself.
- **Target-side limits** — can overwhelm connection-rate limits: an SSH `MaxStartups` limit on target hosts, or a bastion/jump host's own connection ceiling.
- **Tuning rule** — tune against both the control node's capacity and the target environment's tolerance for concurrent inbound SSH connections; don't simply maximize.

---

## `strategy`: Linear vs Free

```yaml
- hosts: webservers
  strategy: linear   # default
  tasks:
    - name: update package cache
      ...
    - name: restart service
      ...
```

**`linear` (the default):** every host in the batch must finish the current task before **any** host in the batch proceeds to the next task — the batch moves through the playbook in lockstep.

- **Upside** — ordered, cross-host-dependent operations are predictable; a rolling restart needing "all hosts finish draining before any host restarts" relies on this lockstep.
- **Downside** — one slow host in a batch of 50 holds up the other 49 from the next task, even if they finished the current one instantly.

**`free`:** each host proceeds through the playbook's tasks independently, as fast as it individually completes each task, with no cross-host synchronization barrier between tasks — a fast host can be several tasks ahead of a slow host at any given moment.

```yaml
- hosts: webservers
  strategy: free
  tasks:
    - name: update package cache
      ...
```

**Gotcha:** `free` is a real throughput win when tasks are independent per host (no task depends on another host having reached a certain point) — but it breaks playbook logic that implicitly assumes lockstep ordering across hosts.

- **Unsafe with `free`** — `run_once` tasks (not supported: the task runs for every host), or any task that waits on a shared external resource expecting other hosts to be at a known stage; hosts can be arbitrarily out of sync.
- **Rule** — `free` trades cross-host ordering guarantees for raw throughput; choose it only where that trade is acceptable for the specific playbook's logic.

---

## ControlPersist / SSH Multiplexing and Mitogen

Establishing a fresh SSH TCP/crypto handshake for every single task is itself a meaningful fixed cost (round trips, key exchange) — **ControlPersist** (a standard OpenSSH feature, not Ansible-specific) keeps the underlying SSH connection to a given host open and reused across multiple task invocations instead of tearing it down and reconnecting each time:

```ini
# ansible.cfg
[ssh_connection]
pipelining = True
control_path = /tmp/ansible-ssh-%%h-%%p-%%r
[defaults]
# ssh_args typically includes: -o ControlMaster=auto -o ControlPersist=60s
```

| Optimization | What it removes |
|---|---|
| ControlPersist | Repeated SSH TCP/crypto handshake per task — the connection is reused |
| `pipelining = True` (separate, complementary) | The **extra** SSH operations Ansible performs by default to create a remote temp directory, transfer the module file and set permissions — the module is piped directly to the remote Python interpreter's stdin over the established connection, with no temp file at all for most modules |
| **Mitogen** (third-party strategy plugin) | The per-task "assemble a module, transfer it, start a fresh Python interpreter, execute, tear down" cycle |

**How Mitogen goes further:**

- **One persistent Python interpreter per target host** for the entire playbook run.
- **Deltas only** — subsequent tasks send just the small delta of code/data needed, instead of re-transferring and re-bootstrapping a full module file and interpreter startup each time.
- **Commonly cited speedup** — 1.25x-7x, depending on task count and module mix, because it eliminates the per-task process-startup and file-transfer overhead described at the top of this document.

**Gotcha:** ControlPersist, pipelining and Mitogen address **per-task connection/transfer overhead** — a different bottleneck from `forks` (**cross-host parallelism**). A playbook can be fully optimized on one dimension and still slow because of the other.

| Symptom | Bottleneck | Look at |
|---|---|---|
| Each individual task is slow to execute against any single host | Connection/transfer overhead | ControlPersist / pipelining / Mitogen |
| Tasks execute reasonably fast per-host, but only a handful of hosts are touched at a time | Parallelism ceiling | `forks` |

---

## Worked Example: Diagnosing a Slow 500-Host Playbook Run

**Scenario:** A playbook with 40 tasks, run against a 500-host inventory, takes 52 minutes to complete — far longer than the team's rough mental estimate (each task completes against a single host in about 0.8 seconds on average, so 40 tasks "should" feel like well under a minute of actual work per host).

**Diagnostic walkthrough:**
1. Check the configured `forks` value: `ansible-config dump | grep -i forks` — reveals `DEFAULT_FORKS(default) = 5`, the out-of-the-box default, never overridden in this project's `ansible.cfg`.
2. Compute the expected serialization effect:
   - 500 hosts ÷ 5 forks = 100 sequential batches per task; with 40 tasks, 4,000 sequential batch-task executions total.
   - Each batch-task takes about 0.8 seconds on average (dominated by per-task SSH+module overhead, not actual work) — 4,000 × 0.8 seconds = 3,200 seconds ≈ 53 minutes of serialized time.
   - That matches the observed 52 minutes, so batching alone explains the run time.
3. Confirm by re-running a narrow slice (`--limit` to 100 hosts, same 40 tasks) with `forks` left at 5 vs explicitly raised to `--forks 50`:
   - The 100-host run drops from roughly 11 minutes to roughly 1 minute with `forks=50` — `forks` confirmed as the dominant bottleneck, not per-task connection overhead.
   - If ControlPersist/pipelining were the primary bottleneck, raising `forks` alone wouldn't produce this large an improvement.
4. Apply the fix at the project level:
   - Set `forks = 50` (or higher, validated against the control node's actual CPU/memory headroom and the target environment's SSH connection-rate tolerance) in `ansible.cfg`.
   - Separately confirm `pipelining = True` is also enabled — a complementary, independent win, not a substitute for raising `forks`.

**Why this matters:** the standard template for "why is this playbook slow".

1. Check `forks` first for large inventories — the most common silent bottleneck, because its default is conservative and rarely revisited.
2. Then connection-level optimizations (ControlPersist, pipelining, Mitogen) — the next lever once parallelism is no longer the limiting factor.
