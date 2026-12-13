# Deep Dive: Structured Logging in Operational Scripts

`09-observability` covers structured logging as a general principle for long-running services (JSON-formatted log lines, consistent field names, log aggregation pipelines). This deep-dive applies the same principle to short-lived operational scripts and CLI automation.

- **Less obvious benefit at first glance** — the script runs for seconds to minutes and exits; there's no "service" to monitor continuously.
- **Matters just as much, for a different reason** — correlating and debugging a single specific run after the fact, often across many hosts at once.

---

## Why This Matters Even for Scripts That Run Once and Exit

| | Long-running service | Operational script |
|---|---|---|
| Log availability | Continuously available for live querying — if something looks wrong right now, you query the current log stream | Fundamentally retrospective — by the time anyone looks, the script has already finished (or failed) and exited |
| Where it runs | Known, watched service | Often a remote host you're not watching in real time |
| Invocation shape | One long-lived process | Often one of many parallel invocations across a fleet (via Ansible, `parallel-ssh`, a CI job matrix) |

The two specific problems structured logging solves in this context:

1. **Correlating one script invocation's output across many hosts.**
   - A fleet-wide script run via `ansible -f 50` or `parallel-ssh` against 300 hosts produces an independent stdout/stderr stream per host.
   - Without a shared identifier tying one specific *run's* output together, aggregating "what happened across the fleet during this one invocation" from unstructured text means painstakingly reconstructing which log lines, on which hosts, belong to which run.
   - Worse when the same script is invoked repeatedly over time (a cron job, a recurring remediation script).
2. **Debugging a failed automated run after the fact, without re-running it.**
   - Many operational scripts have side effects and can't simply be re-run to reproduce a problem — the state they acted on may have already changed, or re-running might not reproduce an intermittent failure.
   - The only evidence is whatever was logged the first time, so it must carry enough structured context (which host, which step, what input, what error) to diagnose the failure without a second live run to lean on.

---

## Practical Patterns: A Run ID Threaded Through Every Line

The core pattern is simple: generate a unique **run ID** once, at script start, and include it as a field on every single log line the script emits for the rest of its execution — turning what would otherwise be disconnected individual log lines into a queryable, groupable unit.

```python
import json
import logging
import os
import sys
import uuid
from datetime import datetime, timezone

RUN_ID = os.environ.get("RUN_ID") or str(uuid.uuid4())  # reuse the caller's

class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "run_id": RUN_ID,
            "host": record.__dict__.get("host", "unknown"),
            "message": record.getMessage(),
        }
        if "error_type" in record.__dict__:  # set via extra={"error_type": ...}
            payload["error_type"] = record.__dict__["error_type"]
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload)

logger = logging.getLogger("fleet-remediation")
handler = logging.StreamHandler(sys.stdout)
handler.setFormatter(JsonFormatter())
logger.addHandler(handler)
logger.setLevel(logging.INFO)

logger.info("starting remediation", extra={"host": "web-07.internal"})
```

```bash
# Equivalent pattern in Bash — a run ID generated once, threaded through jq-built JSON lines
export RUN_ID="${RUN_ID:-$(uuidgen)}"   # reuse the caller's; children inherit it
log() {
    local level="$1"; shift
    jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
           --arg level "$level" \
           --arg run_id "$RUN_ID" \
           --arg host "$(hostname -f)" \
           --arg msg "$*" \
           '{timestamp:$ts, level:$level, run_id:$run_id, host:$host, message:$msg}'
}
log INFO "starting remediation step: disk cleanup"
```

**Gotcha:** the run ID must be generated exactly **once**, before any work begins, and explicitly passed down into any subprocess/child invocation the script spawns (as an environment variable, e.g. `export RUN_ID`).

| Common mistake | Effect |
|---|---|
| Generating a fresh ID per log call | Defeats the entire point — nothing ties related lines together |
| Forgetting to propagate it into a subprocess that also logs | Silently breaks the correlation chain exactly where it's often most needed — a script shelling out to a second script to do the actual risky work |

---

## The Readability Trade-off, Applied to Interactive CLI Tools Specifically

`09-observability` already notes the generic trade-off between structured (JSON) logs and human-readable text. For an operational CLI tool specifically, this trade-off has an extra wrinkle: the same tool is often run **both** interactively by a human watching the terminal in real time **and** non-interactively as part of fleet automation whose output is aggregated later — and these two contexts want different output shapes.

```python
import json
import sys

def log(level: str, message: str, **fields):
    if sys.stdout.isatty():
        # Interactive terminal — human-readable line, no JSON noise
        print(f"[{level}] {message}" + (f" ({fields})" if fields else ""))
    else:
        # Piped/redirected (fleet automation, log aggregation) — structured JSON
        print(json.dumps({"level": level, "message": message, **fields}))
```

**Gotcha:** `sys.stdout.isatty()` is the standard, reliable way to detect "is a human watching this right now in a real terminal, or is output being captured/piped/redirected" — a frequently-missed detail.

| Hardcoded choice | Failure |
|---|---|
| Always emit JSON | Painful for a human at the terminal — scrolling raw JSON lines by eye is far worse UX than plain text |
| Always emit human-readable text | Loses all the fleet-correlation benefits above the moment it runs non-interactively |

> **Key insight:** detect the actual output context and adapt the format — both benefits, no single global choice.

---

## Worked Example: Finding Exactly Which Hosts Failed and Why

**Scenario:** a fleet-wide remediation script (rotating a TLS certificate on every host running a specific internal service) is run via `ansible -f 50` against 400 hosts.

- **Outcome** — the run completes; Ansible reports 23 hosts failed.
- **Evidence available** — only each host's own script output, captured as unstructured text scattered across 400 separate SSH session logs.
- **Why not re-run** — re-running against all 400 hosts would also re-attempt rotation on the 377 that already succeeded; the script is not fully idempotent against repeating twice in quick succession, due to a certificate-authority rate limit.

**With unstructured per-host text output:**

1. Open each of the 23 failed hosts' logs individually.
2. Scroll through plain text intermixing informational lines, the actual error, and unrelated shell noise.
3. Manually note the apparent cause per host.
4. Only then tell whether the 23 failures share a common root cause (e.g. all 23 hit the same CA rate limit) or are 23 unrelated failures (a mix of disk-full, network-timeout, and permission errors).

- **Cost** — scales linearly with the number of failed hosts and is highly error-prone when done by eye.

**With structured, run-ID-tagged JSON-lines output:**

- Every host's script emits log lines in the same JSON shape shown above, tagged with the same `RUN_ID` for this invocation — passed to each host via an Ansible extra-var, e.g. `ansible-playbook rotate-cert.yml -e run_id=$(uuidgen)`, and handed to the script with `environment: {RUN_ID: "{{ run_id }}"}` on the task.
- Each host's output is shipped to a shared log aggregation destination keyed by that run ID.
- The operator runs a single query:

```
run_id = "a3f91c2e-..." AND level = "ERROR"
| stats count() by error_type
```

| `error_type` | Hosts |
|---|---|
| `ca_rate_limit_exceeded` | 19 of the 23 |
| `disk_full_temp_dir` | Remaining 4 |

- **Result** — a 23-host, one-at-a-time manual investigation becomes a single aggregate query revealing only two distinct root causes.
- **Per-bucket host list** — a second query, `run_id = "..." AND error_type = "ca_rate_limit_exceeded" | table host`, lists them directly.

**Why this matters:** the structured-logging investment pays for itself at the moment of a partial, multi-host failure during automation.

| | Unstructured per-host text | Structured, run-ID-correlated logs |
|---|---|---|
| At a partial multi-host failure | At its worst — failures scattered across many separate log sources, no shared key to group by | At its best — a single aggregate query replaces dozens of individual manual log reads |
