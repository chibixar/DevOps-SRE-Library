# Scripting & Automation

## Table of Contents
- [Bash Fundamentals for Operations](#bash-fundamentals-for-operations)
- [Error Handling in Bash](#error-handling-in-bash)
- [Idempotency in Automation](#idempotency-in-automation)
- [Python for Ops Tooling](#python-for-ops-tooling)
- [Argument Parsing & CLI Design](#argument-parsing--cli-design)
- [Text Processing Tools](#text-processing-tools)
- [Parallel Execution](#parallel-execution)
- [Configuration Management Tools Overview](#configuration-management-tools-overview)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## Bash Fundamentals for Operations

```bash
#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
```

| `set` flag | Effect |
|---|---|
| `-e` | Exit immediately if any command exits non-zero (with important exceptions — see gotcha) |
| `-u` | Treat unset variables as an error instead of silently expanding to empty string |
| `-o pipefail` | A pipeline's exit status is the rightmost non-zero exit code, not just the last command's (without this, `false \| true` exits 0, hiding the failure) |

**Gotcha — `set -e`'s surprising exceptions:** `set -e` does NOT trigger exit in several common contexts.

| Context where `-e` does not abort | Why |
|---|---|
| Exit status checked in an `if`/`while`/`until` condition | The whole point of a conditional is to check failure, so `-e` deliberately doesn't abort there |
| Command is part of a `&&`/`\|\|` list (except the last) | Only the final command's status propagates |
| Command inside a function called as part of a condition | The function inherits the conditional context |

> **Key insight:** a script author assumes `set -e` protects every single command uniformly, then is surprised when a failing command inside an `if some_command; then` construct doesn't halt the script — that's `set -e`'s documented, deliberate behavior, not a bug.

---

## Error Handling in Bash

```bash
trap 'cleanup' EXIT
trap 'echo "Error on line $LINENO"; exit 1' ERR

cleanup() {
    rm -f "$TEMP_FILE"
    echo "Cleanup complete"
}
```

`trap ... EXIT` ensures cleanup code runs regardless of how the script exits — normal completion, an explicit `exit`, or an uncaught error under `set -e` — making it the correct mechanism for guaranteed resource cleanup (temp files, lock files, background processes) rather than relying on cleanup code at the end of the script's normal path, which is skipped entirely if the script exits early due to an error.

```bash
command_with_retry() {
    local max_attempts=3
    local attempt=1
    until "$@"; do
        if (( attempt >= max_attempts )); then
            echo "Failed after $max_attempts attempts" >&2
            return 1
        fi
        echo "Attempt $attempt failed, retrying..." >&2
        sleep $(( 2 ** attempt ))  # exponential backoff
        (( attempt++ ))
    done
}
```

**Gotcha:** forgetting to quote variable expansions (`$VAR` instead of `"$VAR"`) is the single most common source of Bash bugs.

- **Mechanism** — an unquoted variable undergoes word splitting and glob expansion; a value containing spaces, or one that happens to match filesystem glob patterns, behaves completely differently than intended.
- **Default habit** — `"$VAR"`, always quoted.
- **Exception** — unquoted expansion only in the rare cases where word splitting is actually desired; even then, explicit array usage is usually clearer and safer.

---

## Idempotency in Automation

An idempotent script produces the same end state regardless of how many times it's run, or whether it's run against a system already in the target state — critical for any automation that might be re-run after a partial failure, retried by an orchestration system, or simply run more than once by habit/accident.

```bash
# NOT idempotent — fails or produces duplicate entries on re-run
echo "export PATH=$PATH:/opt/myapp/bin" >> ~/.bashrc

# Idempotent — checks before modifying
grep -qxF 'export PATH=$PATH:/opt/myapp/bin' ~/.bashrc || \
  echo 'export PATH=$PATH:/opt/myapp/bin' >> ~/.bashrc
```

```bash
# NOT idempotent — mkdir without -p fails on the second run because the directory already exists
mkdir /opt/myapp
chown myapp:myapp /opt/myapp

# Idempotent — mkdir -p succeeds whether or not it exists; chown is naturally idempotent (setting the same owner twice is harmless)
mkdir -p /opt/myapp
chown myapp:myapp /opt/myapp
```

**Gotcha:** idempotency is not automatic just because a tool is "declarative-flavored" (Ansible modules, for instance).

- **Raw `shell`/`command` task in Ansible** — executes literally every run regardless of current state.
- **Guards** — `creates:`, `when:` conditions, or a proper idempotent module instead of a shell command.
- **Anti-pattern** — reaching for `shell:`/`command:` by default in a tool whose entire value proposition is idempotent, declarative modules silently reintroduces the imperative idempotency problem the tool was chosen to avoid.

---

## Python for Ops Tooling

Python is generally preferred over Bash once a script's logic exceeds simple command sequencing/orchestration — complex data manipulation, structured error handling, API interactions, and anything needing real data structures (not just strings and arrays) benefit significantly from Python's richer standard library and type system.

```python
#!/usr/bin/env python3
import argparse
import logging
import sys
from pathlib import Path

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger(__name__)

def main() -> int:
    parser = argparse.ArgumentParser(description="Rotate old log files")
    parser.add_argument("--dir", type=Path, required=True)
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if not args.dir.is_dir():
        logger.error("Directory does not exist: %s", args.dir)
        return 1

    # ... actual logic ...
    return 0

if __name__ == "__main__":
    sys.exit(main())
```

**Gotcha:** `subprocess.run(..., shell=True)` with any user-influenced or dynamically-constructed command string is a shell injection vulnerability — identical in nature to SQL injection.

| Form | Behavior | When |
|---|---|---|
| `shell=False` (the default) + explicit argument list, e.g. `subprocess.run(["rsync", "-av", source, dest])` | No shell interpretation of the arguments at all | Default choice |
| `shell=True` | Shell parses the string | Only when genuinely needing shell features (pipes, globbing) — rigorous input sanitization/escaping is then the script author's explicit responsibility |

---

## Argument Parsing & CLI Design

```bash
usage() {
    cat <<EOF
Usage: $0 [OPTIONS] <target>

Options:
  -e, --environment ENV   Target environment (default: staging)
  -d, --dry-run            Show what would be done without executing
  -h, --help                Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -e|--environment) ENVIRONMENT="$2"; shift 2 ;;
        -d|--dry-run) DRY_RUN=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
    esac
done
```

**Gotcha:** a script without a `--dry-run` (or `--check`/`--plan`) mode for any destructive operation forces every invocation to be a live, irreversible action — providing a dry-run mode as a standard convention across operational tooling (mirroring Terraform's `plan`, Ansible's `--check`) lets operators verify intended behavior before committing to an irreversible action, directly reducing the blast radius of automation mistakes.

---

## Text Processing Tools

```bash
grep -E 'ERROR|FATAL' app.log | awk '{print $1, $2}' | sort | uniq -c | sort -rn
jq '.items[] | select(.status == "failed") | .id' response.json
sed -i 's/old_value/new_value/g' config.yaml
```

| Tool | Core use case |
|---|---|
| `grep` | Pattern matching/filtering lines |
| `awk` | Field-based extraction/transformation, simple scripting |
| `sed` | Stream-based find/replace, line-based transformation |
| `jq` | JSON querying/transformation |
| `yq` | YAML querying/transformation (jq-like syntax) |

**Gotcha:** `sed -i` (in-place editing) behaves differently between GNU and BSD sed — a common cross-platform scripting trap.

| Implementation | `-i` argument |
|---|---|
| GNU sed (Linux) | Can take no argument — "edit in place, no backup" |
| BSD sed (macOS default) | *Requires* an argument — even an empty string `''` for no backup |

- **Failure** — a script written and tested on Linux with `sed -i 's/.../.../' file` fails with a confusing error on macOS unless the difference is explicitly handled.

---

## Parallel Execution

```bash
# GNU parallel
cat hosts.txt | parallel -j 10 'ssh {} "systemctl status myapp"'

# xargs with parallelism
cat hosts.txt | xargs -P 10 -I {} ssh {} "systemctl status myapp"

# Bash job control (simpler, less featureful)
for host in $(cat hosts.txt); do
    ssh "$host" "systemctl status myapp" &
done
wait
```

**Gotcha:** the simple `&` + `wait` pattern provides no concurrency *limit* — launching against a hosts file with thousands of entries spawns thousands of simultaneous SSH connections at once, which can exhaust local file descriptors, overwhelm target systems, or hit SSH connection rate limits; `parallel -j N` or `xargs -P N` explicitly bound concurrency, which matters significantly at any non-trivial fleet size.

---

## Configuration Management Tools Overview

| Tool | Model | Agent required |
|---|---|---|
| Ansible | Push-based, SSH, YAML playbooks | No (agentless) |
| Puppet | Pull-based, agents periodically check in | Yes |
| Chef | Pull-based, agents periodically check in | Yes |
| SaltStack | Push or pull (flexible), can use an agent or agentless SSH mode | Optional |

**Gotcha:** agentless (Ansible) vs agent-based (Puppet/Chef) is a meaningful operational trade-off, not just a style preference.

| | Agentless (Ansible) | Agent-based (Puppet/Chef) |
|---|---|---|
| Per-host footprint | Zero ongoing resource footprint | Persistent per-host resource footprint |
| Lifecycle | No agent-upgrade lifecycle to manage | Agent lifecycle management |
| Execution needs | Network reachability (SSH) at execution time | Agent checks in on its own |
| Drift | No continuous enforcement between runs | Continuous, autonomous correction — agent periodically re-applies desired state without external triggering |

> **Key insight:** the same category of trade-off as GitOps pull-based vs traditional CI/CD push-based deployment (see `08-gitops-delivery`), applied to configuration management instead of application deployment.

---

## Common Production Failure Patterns

- **Unquoted variable expansion causing word-splitting bugs**: see Error Handling gotcha above — one of the most common Bash production incidents, often triggered by an unexpected value (a filename with a space, an empty variable) that wasn't present during testing.
- **Non-idempotent automation causing duplicate state on re-run**: see Idempotency gotcha above — a retry (automatic or manual) of a partially-failed, non-idempotent script compounds the original problem rather than safely converging to the correct end state.
- **Missing `set -euo pipefail` allowing silent partial failure**: a script without these safeguards can continue executing subsequent steps after an earlier step has already failed, potentially leaving the system in a worse, partially-modified state than if the script had halted immediately on the first failure.
- **Hardcoded credentials/secrets in scripts committed to version control**: see `11-security` for the broader secrets management treatment — scripting is a particularly common place for this mistake, since embedding a quick credential directly in a script feels locally convenient during initial development and is easy to forget to remove before committing.
- **Unbounded parallelism overwhelming target systems**: see Parallel Execution gotcha above.
- **Platform-specific command behavior assumed universal**: see Text Processing Tools gotcha above (`sed -i` GNU vs BSD) — a broader category of mistake whenever automation is authored/tested on one platform (a developer's macOS laptop) but deployed to run on a different one (Linux production servers), with subtle coreutils/shell behavioral differences surfacing only in the deployment environment.

**Gotcha:** most of these pass every local test — they surface only on an unexpected value, a retry, a large fleet or a different platform, so test scripts against those conditions explicitly.
