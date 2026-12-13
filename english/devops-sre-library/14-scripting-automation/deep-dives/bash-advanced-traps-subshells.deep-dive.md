# Deep Dive: Bash Advanced — Traps, Subshells & Process Substitution

## Subshells: What Actually Forks

A subshell is a child process running its own copy of the shell's environment — created implicitly by several common constructs, each with distinct, frequently-misunderstood variable-scoping implications:

```bash
# Explicit subshell via parentheses — creates a genuine fork
(cd /tmp && touch testfile)
pwd   # still the ORIGINAL directory — the cd happened only in the subshell, which has now exited

# Pipeline — EACH stage runs in its own subshell (in bash; this is a bash-specific historical behavior)
count=0
printf 'a\nb\nc\n' | while read -r word; do
    count=$((count + 1))
done
echo "$count"   # prints 0, NOT 3 — the while loop ran in a subshell (because it's the right side
                 # of a pipe), and any variable modifications inside that subshell are invisible
                 # to the parent shell once the subshell exits
```

**Why the pipeline-subshell gotcha is one of the most common real Bash production bugs:**

- **Pattern** — a `while read` loop processing piped input is extremely common.
- **Wrong intuition** — variables modified inside the loop persisting after it is intuitive but wrong in standard Bash.
- **`zsh`** — this specific behavior differs there.
- **Bash 4.2+ `shopt -s lastpipe`** — runs the *last* command in a pipeline in the current shell rather than a subshell; fixes the last-stage-only case, doesn't apply to earlier pipeline stages.

```bash
# Fix 1: avoid the pipe entirely, use process substitution instead (see below)
count=0
while read -r word; do
    count=$((count + 1))
done < <(printf 'a\nb\nc\n')
echo "$count"   # correctly prints 3 — no pipeline subshell involved

# Fix 2: shopt -s lastpipe (bash 4.2+, only takes effect when job control is off, as in scripts,
# and only affects the LAST command in the pipeline)
shopt -s lastpipe
count=0
printf 'a\nb\nc\n' | while read -r word; do count=$((count + 1)); done
echo "$count"   # 3, because lastpipe makes the while loop (last pipeline stage) run in the current shell
```

---

## Process Substitution: `<(...)` and `>(...)`

Process substitution lets a command's input/output be treated as a file, backed by a named pipe (FIFO) or `/dev/fd/N` file descriptor under the hood — enabling patterns that would otherwise require temporary files:

```bash
diff <(ssh host1 'cat /etc/config') <(ssh host2 'cat /etc/config')
# Compares two remote files' content directly, without ever writing a temp file to disk
```

```bash
# Feeding a command's output as if it were a file, into a command expecting file arguments
comm -23 <(sort file1.txt) <(sort file2.txt)
```

**Mechanically:**

1. `<(command)` runs `command` asynchronously.
2. Its stdout is connected to a FIFO (or `/dev/fd/N` on systems supporting it).
3. The FIFO's path is substituted into the command line.
4. The consuming command (e.g. `diff`) sees what looks like an ordinary file path and reads from it — unaware it's reading a live, concurrently-running process's output stream rather than a static file.

> **Key insight:** this is why process substitution avoids the pipeline-subshell scoping problem above — the `while read` loop is NOT part of a pipeline (no `|`); it's a normal command with input redirected from a process-substitution file descriptor, so it runs in the current shell, not a forked subshell.

---

## Trap Nuances: Signal Numbers, EXIT, and Trap Inheritance

```bash
trap 'echo "Caught SIGTERM"; exit 143' TERM
trap 'echo "Caught SIGINT"; exit 130' INT
trap 'echo "Script exiting with code $?"' EXIT
```

The `EXIT` pseudo-signal (not a real Unix signal, a Bash-specific trap target) fires on **any** script termination — normal completion, an explicit `exit` call, or termination via an actual caught signal that itself calls `exit` — making it the single mechanism that reliably captures "the script is ending, for any reason" in one place, rather than needing separate cleanup logic duplicated across every possible exit path.

**Trap inheritance across subshells:**

| Context | Inherits parent's traps? |
|---|---|
| Subshell via `(...)` | **No** — not automatically |
| Functions | **Yes** (an `ERR` trap only with `set -E`) |
| Main script body continuing after the trap is set | **Yes** |
| Background job via `&` | **No** — does NOT inherit the parent's `EXIT` trap |

- **Critical consequence** — a trap-based cleanup function won't fire for a background subprocess's own termination, only for the main script's.

```bash
cleanup_tempfiles() {
    rm -f "${TEMP_FILES[@]}"
}
trap cleanup_tempfiles EXIT

TEMP_FILES=()
make_tempfile() {
    local f
    f=$(mktemp)
    TEMP_FILES+=("$f")
    printf -v "$1" '%s' "$f"   # return through the variable named by $1
}
make_tempfile report   # call directly: in $(make_tempfile) the array append happens in a subshell and is lost
```

This pattern (accumulating temp files in an array, cleaning them all up via a single `EXIT` trap) is the standard robust approach to guaranteed temp-file cleanup regardless of how/where the script exits — far more reliable than scattering individual `rm` calls throughout the script's logic, since any of those individual cleanup points could be skipped by an early `exit` or an uncaught error under `set -e`.

---

## `$?` Timing Traps

`$?` holds the exit status of the **most recently executed command** — a value that's extremely easy to accidentally clobber before it's actually checked:

```bash
# WRONG: $? here is the exit status of the echo command, not the original command!
some_command
echo "Checking status..."
if [ $? -ne 0 ]; then
    echo "Failed"
fi

# CORRECT: check $? immediately, before any other command runs
some_command
status=$?
echo "Checking status..."
if [ $status -ne 0 ]; then
    echo "Failed"
fi
```

This is an extremely common bug precisely because it's invisible in simple test cases (if the "checking status" line happens not to change `$?`'s underlying truthiness in a way the author notices) but manifests unpredictably once any additional command (even something as innocuous as a debug `echo`) is inserted between the command being checked and the `$?` reference.

---

## Arithmetic Context Pitfalls: `(( ))` and Exit Status

```bash
set -e
count=0
(( count++ ))   # DANGER under set -e: this can trigger an unexpected script exit!
```

A genuinely surprising, frequently-encountered trap:

1. `(( count++ ))` evaluates to the **pre-increment value** of `count` — `0` here.
2. `(( expr ))` treats a numeric result of `0` as a **false/failure exit status** (C-like truthiness, 0 is false).
3. Under `set -e` the script exits immediately, with no error message, simply because `count` happened to be `0` when first incremented.

```bash
# Safe alternatives that don't trigger this under set -e:
count=0
count=$((count + 1))      # arithmetic SUBSTITUTION, not an arithmetic COMMAND — always "succeeds" as a command
(( ++count )) || true     # pre-increment avoids the zero-result issue for this specific case, but || true is the robust general fix
(( count += 1 )) || true
```

| Syntax | Kind | Exit status |
|---|---|---|
| `$((...))` | Arithmetic *expansion/substitution*, used as a value | Always "succeeds" as part of a command |
| `((...))` | Arithmetic *command*, a standalone statement | Reflects the expression's truthiness |

**Gotcha:** the `set -e` + `((count++))`-evaluates-to-zero case is a well-known instance of this frequently-confused distinction. It has caused real production failures that are notoriously hard to diagnose — the script exits silently, with no error, at a point that looks completely innocuous.

---

## Here-Documents and Here-Strings: Quoting Behavior

```bash
# Unquoted heredoc delimiter — variable expansion and command substitution DO occur inside
cat <<EOF
Current user: $USER
Current date: $(date)
EOF

# Quoted heredoc delimiter — NO expansion occurs, content is treated completely literally
cat <<'EOF'
This $VARIABLE will NOT be expanded.
Neither will $(this command substitution).
EOF
```

**Why this matters for generating scripts/configs containing literal shell syntax:**

- **Case** — a heredoc writing out a *template* script or config file that itself contains `$VARIABLE`-looking syntax, meant to be interpreted later by a different process, not expanded now by the current shell.
- **Rule** — use the quoted delimiter (`<<'EOF'`).
- **Bug if forgotten** — the current shell prematurely expands what was meant to be literal placeholder syntax for a downstream consumer; common when scripts generate other scripts or configuration templates.

---

## `local` Scoping and the Return-Value Pattern

Bash functions don't have a native "return a value" mechanism beyond a numeric exit status (0-255) — returning actual data requires either `echo`ing the result (captured via command substitution by the caller) or setting a global/caller-visible variable, each with distinct trade-offs:

```bash
# Pattern 1: echo + command substitution (clean; `v=$(f)` keeps f's exit status, `local v=$(f)` masks it)
get_config_value() {
    local key="$1"
    grep "^${key}=" config.ini | cut -d= -f2
}
value=$(get_config_value "timeout")

# Pattern 2: set a variable by reference (bash 4.3+, using nameref)
get_config_value() {
    local -n result_ref=$1   # nameref — result_ref becomes an alias for whatever variable name is passed
    local key="$2"
    result_ref=$(grep "^${key}=" config.ini | cut -d= -f2)
}
get_config_value my_value "timeout"
echo "$my_value"
```

**Gotcha:** forgetting `local` inside a function leaks variable assignments into the global scope (or whatever scope called the function).

- **Symptom** — in a complex script with many functions, one function's internal variable unexpectedly clobbers another function's identically-named variable, simply because neither declared it `local` — subtle, hard-to-trace bugs.
- **Why it's easy to get wrong** — Bash's default (global unless declared otherwise) is the opposite of most other languages' default, so the habit doesn't carry over from other scripting backgrounds.
