# Scripting & Automation — Cheatsheet

## Bash Safety Flags

| Flag | Effect |
|---|---|
| `-e` | Exit on non-zero (NOT in if/while conditions or non-last `&&`/`\|\|` members) |
| `-u` | Error on unset variables |
| `-o pipefail` | Pipeline exit = rightmost non-zero code |

Standard header: `set -euo pipefail`

---

## Trap Patterns

| Trap | Use |
|---|---|
| `trap 'cleanup' EXIT` | Guaranteed cleanup regardless of exit path |
| `trap '...' ERR` | Error-specific handling |

---

## Idempotency Checklist

| Non-idempotent | Idempotent |
|---|---|
| `echo >> file` (unconditional append) | `grep -qxF ... \|\| echo >> file` |
| `mkdir dir` | `mkdir -p dir` |
| Ansible `shell:`/`command:` unguarded | `creates:`, `when:`, or proper module |

---

## Python subprocess Safety

| Pattern | Risk |
|---|---|
| `subprocess.run(cmd, shell=True)` with dynamic input | Shell injection (like SQL injection) |
| `subprocess.run([...], shell=False)` | Safe — no shell interpretation |

---

## Text Processing Tools

| Tool | Use case |
|---|---|
| `grep` | Pattern filter |
| `awk` | Field extraction/transform |
| `sed` | Stream find/replace |
| `jq` | JSON query/transform |
| `yq` | YAML query/transform |

---

## Parallel Execution

| Method | Concurrency limit? |
|---|---|
| `& ... wait` | None — unbounded, dangerous at scale |
| `xargs -P N` | Yes |
| `parallel -j N` | Yes |

---

## Config Management: Push vs Pull

| | Ansible | Puppet/Chef |
|---|---|---|
| Model | Push, SSH | Pull, agent check-in |
| Agent | No | Yes |
| Continuous drift correction | No | Yes |

---

## Gotchas (one-liners)

- `set -e` does NOT trigger inside `if`/`while` conditions or non-last `&&`/`||` members.
- Always quote `"$VAR"` — unquoted triggers word-splitting + glob expansion bugs.
- `sed -i` requires an argument on BSD/macOS, optional on GNU/Linux — cross-platform trap.
- No `--dry-run` mode on destructive scripts = every invocation is live/irreversible.
- Unbounded `&`+`wait` parallelism can exhaust FDs or overwhelm target systems/SSH limits.
- Hardcoded secrets in scripts are a common, easily-avoided version-control leak.
- Declarative-flavored tools (Ansible) still need explicit idempotency guards on shell/command tasks.
