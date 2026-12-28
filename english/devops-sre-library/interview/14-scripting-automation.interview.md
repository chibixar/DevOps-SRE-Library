# Interview: Scripting & Automation

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`scripting-automation.md`](../14-scripting-automation/scripting-automation.md)

---

## Warm-up

> [!question]- 1. What does `set -euo pipefail` do?
> It makes a Bash script fail loudly instead of carrying on after something went wrong.
>
> - `-e`: exit when a command returns non-zero (with exceptions, such as `if` conditions).
> - `-u`: expanding an unset variable is an error, not an empty string.
> - `-o pipefail`: a pipeline returns the rightmost non-zero status, so `false | true` fails.
>
> ```bash
> #!/usr/bin/env bash
> set -euo pipefail
> ```
>
> It matters because without it a failed `cd` or download is ignored and the later steps run against the wrong state. It is a safety net, not error handling: you still check the failures you care about. A common side effect is that `grep` with no match returns 1 and kills the script, so write `grep ... || true` only where "no match" is a valid outcome, knowing that this also hides real grep errors (status 2).
>
> **Follow-up:** *What does `-u` do with an optional variable?* — Use a default: `${ENVIRONMENT:-staging}`.

> [!question]- 2. Why should you quote variable expansions?
> An unquoted `$VAR` goes through word splitting and then glob expansion, so one value can turn into several arguments, none at all, or a list of filenames.
>
> ```bash
> file="my report.txt"
> rm $file      # removes "my" and "report.txt"
> rm "$file"    # removes the intended file
> ```
>
> An empty variable is just as dangerous: unquoted, it disappears from the argument list, which changes the meaning of commands such as `[ -n $x ]` (that test is true when `x` is empty).
>
> The default habit is to always write `"$VAR"`, `"$@"` and `"${array[@]}"`. If you really need several arguments, use an array rather than relying on splitting a string:
>
> ```bash
> opts=(-a -v --exclude "tmp dir")
> rsync "${opts[@]}" "$src" "$dest"
> ```
>
> These bugs usually pass testing because test values have no spaces or wildcard characters. Run `shellcheck` in CI to catch them.
>
> **Follow-up:** *Difference between `"$@"` and `"$*"`?* — `"$@"` keeps each argument separate; `"$*"` joins them into one string.

> [!question]- 3. What does it mean for a script to be idempotent?
> Running it once or many times leaves the system in the same end state, including when the system was already in that state.
>
> It matters because automation gets re-run: after a partial failure, by an orchestrator's retry, by an overlapping cron job, or by a person who is not sure it worked.
>
> ```bash
> # not idempotent: appends a duplicate every run
> echo 'export PATH=$PATH:/opt/myapp/bin' >> ~/.bashrc
>
> # idempotent: check, then change
> line='export PATH=$PATH:/opt/myapp/bin'
> grep -qxF "$line" ~/.bashrc || echo "$line" >> ~/.bashrc
> ```
>
> Other typical patterns are `mkdir -p`, `ln -sfn`, `useradd` guarded by `id user`, and declarative APIs such as `kubectl apply`.
>
> The limit of "check then act" is that it is not atomic: two concurrent runs can both pass the check. If that is possible, add a lock such as `flock`.
>
> **Follow-up:** *Is `mkdir -p` enough to make a whole script idempotent?* — No. Every step with a side effect needs the property, including API calls, notifications and migrations.

> [!question]- 4. When would you write Python instead of Bash?
> When the script stops being "run these commands in order" and starts having real logic.
>
> Signs I should switch:
>
> - I need data structures beyond strings and simple arrays.
> - I am parsing JSON or YAML and combining results.
> - I call APIs and need pagination, retries, or different handling per error.
> - I want unit tests.
> - The script is past roughly a hundred lines and hard to follow (a rule of thumb, not a law).
>
> Bash is still a good choice for gluing CLI tools together, container entrypoints, and short bootstrap steps where you cannot assume Python exists.
>
> The trade-off is distribution: Python brings an interpreter version and third-party dependencies that must exist on the target. If the tool must run on many heterogeneous or minimal hosts, a compiled Go binary may be better than either.
>
> **Follow-up:** *What does a minimal well-behaved Python CLI have?* — `argparse`, `logging`, a `main()` returning an exit code, `sys.exit(main())`, and a `--dry-run` flag for destructive actions.

> [!question]- 5. Which tool do you reach for: `grep`, `awk`, `sed`, `jq` or `yq`?
> It depends on the shape of the data.
>
> | Tool | Use it for |
> |---|---|
> | `grep` | selecting lines that match a pattern |
> | `awk` | field-based extraction, sums, grouping |
> | `sed` | stream find/replace and line transformations |
> | `jq` | querying and transforming JSON |
> | `yq` | the same for YAML |
>
> A typical log triage pipeline:
>
> ```bash
> grep -E 'ERROR|FATAL' app.log | awk '{print $5}' | sort | uniq -c | sort -rn
> jq -r '.items[] | select(.status=="failed") | .id' response.json
> ```
>
> The main rule is not to parse structured formats with regex: `sed` on JSON or YAML breaks when formatting, key order or quoting changes. Note also that there are two different tools called `yq` (the Go one by mikefarah and a Python wrapper around `jq`) with different syntax, so pin which one your automation expects.
>
> **Follow-up:** *Why `uniq -c` after `sort`?* — `uniq` only collapses adjacent duplicate lines.

> [!question]- 6. What is the difference between push-based and pull-based configuration management?
> In push mode a control node initiates the change; in pull mode an agent on each host periodically fetches its desired state and applies it.
>
> | Tool | Model | Agent |
> |---|---|---|
> | Ansible | push over SSH | no |
> | Puppet, Chef | pull | yes |
> | SaltStack | push or pull | optional |
>
> Agentless means no daemon to install, patch or monitor, but the control node needs network access to every host at run time, and nothing corrects drift between runs. It is not "nothing on the target": Ansible normally still needs SSH and Python there.
>
> Agent-based tools correct drift continuously and scale well because hosts do the work, but you own the agent lifecycle and its resource use.
>
> This is the same trade-off as GitOps pull reconciliation versus a CI pipeline pushing deployments.
>
> **Follow-up:** *Can Ansible give you drift correction?* — Partly: schedule the playbook, or use `ansible-pull` from a timer on each host.

> [!question]- 7. Why should destructive automation have a `--dry-run` mode?
> It lets the operator see what would happen before anything irreversible happens. Without it, the only way to test an invocation is to run it for real.
>
> ```bash
> run() {
>     if [[ "${DRY_RUN:-false}" == true ]]; then
>         printf 'DRY-RUN: '; printf '%q ' "$@"; printf '\n'
>     else
>         "$@"
>     fi
> }
> run rm -rf -- "$target_dir"
> ```
>
> It mirrors `terraform plan` or `ansible-playbook --check`.
>
> Design points:
>
> - Dry-run must follow the same code path for selecting targets, otherwise it shows something different from what will happen.
> - Every mutation must go through the guard; one forgotten call makes the mode dangerous, because people trust it.
> - For high-risk tools, make dry-run the default and require `--apply`.
>
> A dry run is a prediction, not a guarantee: state can change between the preview and the real run, and redirections or pipes are not covered by a simple wrapper function.
>
> **Follow-up:** *What else limits blast radius?* — Target limits, confirmation prompts, batching and stop-on-failure.

> [!question]- 8. What makes an operational CLI pleasant and safe to use?
> Predictable arguments, clear help, meaningful exit codes, and safe defaults.
>
> ```bash
> while [[ $# -gt 0 ]]; do
>     case "$1" in
>         -e|--environment) ENVIRONMENT="${2:?missing value}"; shift 2 ;;
>         -d|--dry-run) DRY_RUN=true; shift ;;
>         -h|--help) usage; exit 0 ;;
>         *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
>     esac
> done
> ```
>
> Things I look for:
>
> - `--help` with examples.
> - Unknown options are rejected, never silently ignored.
> - Defaults point at the safe environment, never production.
> - Data goes to stdout, diagnostics to stderr, so output can be piped.
> - Exit 0 only on success; 2 is a common convention for usage errors.
> - No interactive prompt without a `--yes` escape for CI.
>
> For anything larger, use `argparse`, `click` or Go's `cobra` rather than hand-parsing. Bash's built-in `getopts` handles short options only.
>
> **Follow-up:** *Why `${2:?missing value}`?* — It gives a clear error when a flag is passed without its value.

## Core

> [!question]- 9. When does `set -e` not stop the script?
> Whenever Bash considers the exit status to be "already being checked".
>
> - Commands in an `if`, `elif`, `while` or `until` condition.
> - Every command in a `&&` or `||` list except the last one.
> - A command negated with `!`.
> - Every command in a pipeline except the last, unless `pipefail` is on.
> - Everything inside a function or subshell that is called in one of those contexts.
>
> The last point is the nastiest:
>
> ```bash
> set -e
> deploy() {
>     false            # does NOT stop the function
>     echo "still running"
> }
> if deploy; then echo ok; fi    # prints both lines
> ```
>
> `-e` is switched off for the whole function body, and calling `set -e` again inside it does not help.
>
> Also, command substitutions do not inherit `-e` by default; Bash 4.4+ has `shopt -s inherit_errexit`.
>
> So for critical steps I handle errors explicitly: `cp a b || { echo "copy failed" >&2; return 1; }`.
>
> **Follow-up:** *Is this a bug?* — No, it is documented behaviour, but it surprises people.

> [!question]- 10. What problem does `pipefail` solve, and what new problem can it cause?
> By default a pipeline returns the status of its last command only, so a failure earlier is invisible:
>
> ```bash
> pg_dump mydb | gzip > backup.sql.gz   # pg_dump fails, gzip succeeds, status 0
> ```
>
> That is how you get months of empty backups that "succeeded". With `set -o pipefail` the pipeline returns the rightmost non-zero status. `${PIPESTATUS[@]}` gives the status of each stage.
>
> The new problem: a consumer that exits early. In `zcat big.gz | head -1`, `head` closes the pipe, the producer gets `SIGPIPE` and exits 141, and with `pipefail` plus `-e` the script aborts. The same can happen with `grep -q`. It is timing and size dependent, so it may only appear on large inputs.
>
> Fixes: let the consumer read everything (`awk 'NR==1'`), or handle status 141 explicitly for that pipeline. Avoid switching `pipefail` off for the whole script.
>
> **Follow-up:** *Does `pipefail` delete the partial backup file?* — No. Write to a temp file and `mv` it into place only on success.

> [!question]- 11. How do you guarantee cleanup in a Bash script?
> Register it with `trap ... EXIT` as soon as the resource exists, ideally set the trap just before or right after creating it.
>
> ```bash
> tmp=""
> cleanup() { [[ -n "$tmp" ]] && rm -rf -- "$tmp"; return 0; }
> trap cleanup EXIT
> tmp=$(mktemp -d)
> ```
>
> `EXIT` fires on normal completion, explicit `exit`, and `set -e` failures, and Bash also runs it when the script is terminated by signals such as `INT` or `TERM`. Cleanup lines at the bottom of the script are skipped on any early exit.
>
> Limits:
>
> - `SIGKILL`, an OOM kill or a power loss run nothing. Design so that leftovers are detected or harmless on the next run.
> - There is one `EXIT` trap per shell; a second `trap ... EXIT` replaces the first. Use one function that cleans everything.
> - Subshells and background jobs do not inherit the parent's `EXIT` trap.
>
> **Follow-up:** *What is the `ERR` trap for?* — Reporting where a failure happened, e.g. `$LINENO`. Add `set -E` so functions and subshells inherit it.

> [!question]- 12. How would you implement retries with backoff?
> Loop on the command, cap the attempts, wait exponentially longer each time, and add jitter.
>
> ```bash
> retry() {
>     local max=5 attempt=1 delay
>     until "$@"; do
>         if (( attempt >= max )); then
>             echo "failed after $max attempts: $1" >&2
>             return 1
>         fi
>         delay=$(( 2 ** attempt + RANDOM % 3 ))
>         echo "attempt $attempt failed, sleeping ${delay}s" >&2
>         sleep "$delay"
>         attempt=$(( attempt + 1 ))
>     done
> }
> retry curl -fsS --max-time 10 https://example.internal/health
> ```
>
> Important points:
>
> - Retry only transient errors. A 401 or a bad argument will never succeed.
> - The operation must be idempotent. A timeout does not mean the server did not apply the change.
> - Give each attempt a timeout, otherwise one hung call blocks forever.
> - Jitter stops a whole fleet from retrying in lockstep and hammering a recovering service.
>
> **Follow-up:** *Why `-f` on curl?* — Without it an HTTP 500 still exits 0, so nothing is retried.

> [!question]- 13. How do you make Ansible tasks that use `shell` or `command` idempotent?
> Prefer a real module. If there is none, add a guard and tell Ansible when something actually changed.
>
> `shell` and `command` run every time and by default always report "changed", because Ansible cannot know what they did.
>
> ```yaml
> - name: Initialize database
>   command: /opt/app/bin/initdb
>   args:
>     creates: /var/lib/app/.initialized
>
> - name: Read current mode
>   command: appctl get mode
>   register: mode
>   changed_when: false
>
> - name: Set mode
>   command: appctl set mode active
>   when: mode.stdout != "active"
> ```
>
> Options are `creates`/`removes`, `when` based on a prior check, and `changed_when`/`failed_when` for honest reporting. `changed_when` only affects reporting and handlers; it does not stop the command from running.
>
> Honest change status matters because handlers fire on "changed": a fake change can restart a service on every run.
>
> A good test is to run the playbook twice; the second run should report `changed=0`.
>
> **Follow-up:** *When `shell` instead of `command`?* — Only when you need pipes, redirects or globbing.

> [!question]- 14. Why is `subprocess.run(..., shell=True)` dangerous?
> With `shell=True` a shell parses the whole string, so any dynamic value in it can become code. It is the same class of bug as SQL injection.
>
> ```python
> # vulnerable: name = "x; rm -rf /tmp/data"
> subprocess.run(f"ls /srv/{name}", shell=True)
>
> # safe from shell parsing
> subprocess.run(["ls", "--", f"/srv/{name}"], check=True, timeout=30)
> ```
>
> With an argument list each element reaches the program as is; spaces, `;` and `$()` have no special meaning.
>
> Remaining risks even without a shell:
>
> - Argument injection: a value starting with `-` can be read as an option. Use `--` and validate input.
> - `ssh host cmd` passes the text to a shell on the remote side, so quote it with `shlex.quote`.
> - Path traversal with `../` is still possible.
>
> If you truly need a pipeline, chain two `Popen` objects or quote every dynamic piece with `shlex.quote`. Also pass `check=True`; otherwise failures are silently ignored.
>
> **Follow-up:** *And `timeout`?* — Without it a hung child blocks your automation indefinitely.

> [!question]- 15. What breaks when a script written on Linux runs on macOS?
> Mostly the userland: macOS ships BSD tools and an old Bash, Linux usually has GNU tools.
>
> The classic case is in-place `sed`:
>
> ```bash
> sed -i 's/a/b/' file        # GNU: fine. BSD: takes the script as the backup suffix
> sed -i '' 's/a/b/' file     # BSD: fine. GNU: treats '' as the script or a filename
> sed -i.bak 's/a/b/' file && rm file.bak   # works on both
> ```
>
> Other differences: `date -d` (GNU) versus `date -v` (BSD), `grep -P` is missing on BSD, `readlink -f` is missing on older macOS, and `/bin/bash` there is 3.2, without associative arrays or namerefs.
>
> The general problem is authoring on one platform and running on another, including full distro versus Alpine with BusyBox, or Bash versus `dash` as `/bin/sh`.
>
> Fix: test in CI using the same image as production, declare the right shebang, check required tool versions at startup, or move the fragile part to Python or Go.
>
> **Follow-up:** *Why `#!/usr/bin/env bash`?* — It picks the Bash found on `PATH`, such as a newer Homebrew one.

> [!question]- 16. How do you run a command on many hosts in parallel with a concurrency limit?
> Use `xargs -P`, GNU `parallel`, or an orchestration tool. Avoid unbounded `&` in a loop.
>
> ```bash
> xargs -P 10 -I {} ssh -o BatchMode=yes -o ConnectTimeout=5 {} \
>     'systemctl is-active myapp' < hosts.txt
>
> parallel -j 10 --tag --joblog run.log \
>     'ssh {} systemctl is-active myapp' :::: hosts.txt
> ```
>
> A bare `for ... & done; wait` over thousands of hosts opens thousands of SSH sessions at once. That exhausts file descriptors or process limits locally, and trips `MaxStartups` or bastion limits remotely.
>
> It also loses failures: `wait` without arguments returns 0 regardless of how the jobs ended. You have to save PIDs and `wait "$pid"` each one.
>
> With `xargs`, output from hosts can interleave, and if a command exits 255 (which is what `ssh` returns on connection failure) `xargs` stops launching further work. Wrap the call so that it returns a different code. `parallel` groups output and its job log records each host's status.
>
> **Follow-up:** *How do you choose the limit?* — Start low and raise it while watching both the client and the targets.

> [!question]- 17. Why use structured logging in a script that runs for a minute and exits?
> Because the analysis is always retrospective and often spans many hosts.
>
> By the time anyone looks, the script has finished. You may not be able to re-run it, since it had side effects or the failure was intermittent. So the first run's logs are your only evidence.
>
> With a fleet run, you get hundreds of independent output streams. JSON lines with consistent fields (`timestamp`, `level`, `run_id`, `host`, `step`, `error_type`) let you ship them to one place and query:
>
> ```text
> run_id="a3f9..." AND level="ERROR" | stats count() by error_type
> ```
>
> Instead of reading 23 logs by hand you see that 19 hosts hit a rate limit and 4 had a full disk.
>
> What you log matters as much as the format: the step, the target, the input, the error and the exit code. Never log secrets.
>
> **Follow-up:** *Where should logs go?* — Diagnostics usually to stderr, with stdout kept for the script's actual result.

> [!question]- 18. What is a run ID and how do you thread it through automation?
> It is a unique identifier generated once per invocation and attached to every log line, so that all output from one run can be grouped.
>
> ```bash
> export RUN_ID="${RUN_ID:-$(uuidgen)}"   # reuse the caller's, else create
> log() {
>     local level=$1; shift
>     jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg level "$level" \
>        --arg run_id "$RUN_ID" --arg host "$(hostname -f)" --arg msg "$*" \
>        '{timestamp:$ts,level:$level,run_id:$run_id,host:$host,message:$msg}' >&2
> }
> ```
>
> Common mistakes:
>
> - Generating a new ID per log call, so nothing correlates.
> - Not passing it to child scripts, so the chain breaks where the risky work happens.
> - A child that always generates its own ID and overwrites the inherited one.
>
> Environment variables do not cross SSH automatically. With Ansible, generate it once on the controller (`-e run_id=...`) and pass it to the script through the task's `environment:`.
>
> **Follow-up:** *Why build JSON with `jq`?* — It escapes quotes and newlines correctly; string concatenation does not.

> [!question]- 19. How can one tool serve both a human at a terminal and a log pipeline?
> Detect the output context: readable text when attached to a terminal, JSON lines when redirected or piped. Allow an explicit override.
>
> ```python
> import json, sys
>
> def log(level, message, fmt="auto", **fields):
>     human = fmt == "text" or (fmt == "auto" and sys.stderr.isatty())
>     if human:
>         extra = " ".join(f"{k}={v}" for k, v in fields.items())
>         print(f"[{level}] {message} {extra}", file=sys.stderr)
>     else:
>         print(json.dumps({"level": level, "message": message, **fields}),
>               file=sys.stderr)
> ```
>
> Check `isatty()` on the same stream you write to. Always JSON is painful to read by eye; always text loses querying and correlation.
>
> The gotcha is that automatic detection can surprise you: piping to `less` or `grep` while debugging switches to JSON, and some CI runners or `ssh -t` allocate a pseudo-terminal and switch to text. That is why a `--log-format` flag is worth adding.
>
> **Follow-up:** *Bash equivalent?* — `[[ -t 2 ]]` tests whether stderr is a terminal.

> [!question]- 20. Is passing a secret in an environment variable safe?
> It is better than hardcoding or a command-line argument, but it is not hidden.
>
> - `/proc/<pid>/environ` is readable by the same user and by root for the life of the process.
> - Child processes inherit exported variables, including ones that have no need for the secret.
> - Error reporters, debug handlers, `env` dumps in CI logs and crash dumps can capture the whole environment and send it elsewhere.
> - Typing `export DB_PASSWORD=...` interactively also puts it in shell history.
>
> So "not in the source code" and "not exposed" are different properties.
>
> Preference order:
>
> 1. No static secret at all: workload identity or short-lived credentials.
> 2. stdin or a mounted or temporary file with mode 0600.
> 3. An environment variable scoped to the single subprocess, when the tool supports nothing else.
>
> ```bash
> PGPASSWORD="$pw" psql -h db -U app -c 'select 1'   # only this command gets it
> ```
>
> **Follow-up:** *How do you keep secrets out of error reports?* — Scrub environment and sensitive keys in the reporter's configuration, and do not dump the environment in handlers.

> [!question]- 21. Why are secrets in command-line arguments worse than in environment variables?
> On a default Linux system every local user can read every process's arguments with `ps aux` or `/proc/<pid>/cmdline`. The environment is restricted to the owner and root.
>
> ```bash
> curl -H "Authorization: Bearer $TOKEN" https://api.internal    # visible in ps
>
> # header read from stdin instead (printf is a Bash builtin, so no ps entry)
> printf 'Authorization: Bearer %s\n' "$TOKEN" | curl -H @- https://api.internal
> ```
>
> The exposure lasts for the whole runtime of the process, which for a migration or backup can be an hour. Arguments also end up in shell history, `set -x` traces, audit logs and process-monitoring agents.
>
> Some programs overwrite their argv after start (the MySQL client masks `-p`), but there is still a window, and you should not rely on it. Mounting `/proc` with `hidepid=2` hides other users' processes, but that is defence in depth, not a licence.
>
> Use `--password-stdin`, a credentials file, or the tool's native mechanism.
>
> **Follow-up:** *If it was exposed?* — Treat it as compromised: rotate it, then fix the script.

> [!question]- 22. Ansible Vault or a runtime secrets manager?
> Vault encrypts values so they can live in the repository; a secrets manager keeps no value in the repository and hands it out at run time.
>
> | | Ansible Vault | Runtime secrets manager |
> |---|---|---|
> | Storage | encrypted in Git | external service |
> | Rotation | a commit | central, can be automatic |
> | Lifetime | static | can be short-lived, dynamic |
> | Dependency | only the vault password | service reachability and auth |
> | Audit | Git history of changes | access logs per read |
>
> Vault is simple and works offline or air-gapped, but everyone with the vault password can decrypt everything, including old values in history, and there is no revocation. Rekeying does not rotate the underlying secrets.
>
> A secrets manager is stronger operationally but adds a runtime dependency. Both have a "secret zero" problem: something must authenticate first. Prefer platform identity (cloud IAM role, OIDC from CI) over another stored token.
>
> Either way, set `no_log: true` on tasks handling secrets.
>
> **Follow-up:** *`encrypt` versus `encrypt_string`?* — `encrypt` encrypts the whole file; `encrypt_string` produces an inline `!vault` value.

> [!question]- 23. How does `asyncio` achieve concurrency?
> A single-threaded event loop switches between coroutines at `await` points. A coroutine runs until it awaits something not ready, yields control, and resumes later.
>
> ```python
> async def check(host):
>     proc = await asyncio.create_subprocess_exec("ping", "-c", "1", "-W", "1", host,
>                                                 stdout=asyncio.subprocess.DEVNULL)
>     return host, await proc.wait() == 0
>
> async def main(hosts):
>     return await asyncio.gather(*(check(h) for h in hosts))
> ```
>
> Scheduling is cooperative: no preemption and no parallel execution of Python code within one loop. It is many things waiting at once. For health checks that are almost all waiting, total time approaches that of the slowest check (given enough concurrency), instead of the sum of all checks.
>
> The corollary: any code that does not await holds up everything else.
>
> **Follow-up:** *Does calling a coroutine function run it?* — No. It creates a coroutine object; it must be awaited or scheduled as a task, otherwise you get a "never awaited" warning.

> [!question]- 24. When does `asyncio` help and when does it hurt?
> It helps I/O-bound work with many concurrent waits; it does nothing for CPU-bound work.
>
> | Workload | Async? | Why |
> |---|---|---|
> | Health checks, API polling, SSH fan-out | yes | time is spent waiting |
> | Parsing huge logs, compression, hashing | no | no await points, blocks the loop |
> | A few sequential calls | not worth it | added complexity |
>
> A CPU-heavy coroutine runs to completion on the loop thread, so timeouts fire late and other tasks starve. Use `ProcessPoolExecutor` for CPU parallelism:
>
> ```python
> loop = asyncio.get_running_loop()
> with ProcessPoolExecutor() as pool:
>     result = await loop.run_in_executor(pool, parse_file, path)
> ```
>
> Threads do not normally help CPU-bound pure Python because of the GIL (free-threaded builds are the exception). A thread pool is often the simplest answer for I/O fan-out if your libraries are synchronous.
>
> **Follow-up:** *Does adding `async def` make code faster?* — No. Concurrency comes from yielding at real I/O waits.

> [!question]- 25. Why choose Go for an operations CLI tool?
> Mainly distribution: one self-contained binary that you copy and run.
>
> ```bash
> CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o healthcheck ./cmd/healthcheck
> ```
>
> No interpreter version to match, no virtualenv, no package installs on targets. With `CGO_ENABLED=0` there is no libc dependency, so it runs in minimal and distroless images. Cross-compiling is built in, and updating means replacing one file.
>
> Other benefits are static typing and straightforward concurrency.
>
> Costs: a compile step, more ceremony for loosely structured data, no REPL, and verbose error handling.
>
> "Static" does not mean "needs nothing": a `scratch` image has no CA certificates for TLS verification and no timezone database unless you add or embed them. You also need one build per OS and architecture.
>
> For a quick one-off script, Python or Bash is still faster to write.
>
> **Follow-up:** *Can Python be shipped as one file?* — `zipapp`, `pex` or PyInstaller can, but they still carry or require a runtime and are platform-sensitive.

> [!question]- 26. How does Ansible execute a task on a remote host?
> There is no persistent agent. For each task and host the control node packages the module with its arguments, gets it to the host, runs it with the remote Python, and reads JSON back.
>
> 1. Connect over SSH, or reuse a multiplexed connection.
> 2. Build a self-contained Python payload.
> 3. Create a temp directory and transfer the file.
> 4. Execute it with the target's interpreter.
> 5. Parse the JSON result: ok, changed, failed.
> 6. Remove the temp files.
>
> Nothing is kept on the host between tasks, so each task pays connection, transfer and interpreter start-up costs. An agent such as Puppet applies a whole catalog in one local run, so its per-resource overhead is much lower.
>
> At small scale you do not notice. With many tasks and hosts it dominates run time, and you look at `forks`, pipelining, connection reuse and looping less (pass a package list to the module instead of one task per package).
>
> **Follow-up:** *What about a host without Python?* — Use the `raw` module to bootstrap it.

## Deep

> [!question]- 27. Why does a variable modified in a `while read` loop after a pipe come out unchanged?
> Each stage of a pipeline runs in a subshell, so the loop changes its own copy of the variable, which disappears when the subshell exits.
>
> ```bash
> count=0
> printf 'a\nb\nc\n' | while read -r line; do count=$((count+1)); done
> echo "$count"    # 0
> ```
>
> Fixes:
>
> ```bash
> # redirect instead of piping
> while IFS= read -r line; do count=$((count+1)); done < <(printf 'a\nb\nc\n')
>
> # or run the last stage in the current shell (Bash 4.2+)
> shopt -s lastpipe
> ```
>
> `lastpipe` only takes effect when job control is off, which is the normal case in scripts, and only for the last stage.
>
> One trade-off of process substitution: the producer's exit status is not part of the command, so `set -e` and `pipefail` will not notice if it fails. If that matters, write to a temp file first, or check `wait $!` on Bash 4.4+.
>
> **Follow-up:** *Why `IFS= read -r`?* — It preserves leading and trailing whitespace and backslashes.

> [!question]- 28. What creates a subshell in Bash, and why does it matter?
> A subshell is a forked copy of the shell. Changes to variables, the working directory, options and traps made inside it do not come back.
>
> Common sources:
>
> - Parentheses `( ... )`.
> - Every stage of a pipeline.
> - Command substitution `$( ... )`.
> - Process substitution `<( ... )` and `>( ... )`.
> - Background jobs `&`.
>
> Braces `{ ...; }` group commands in the current shell, unless the group is part of a pipeline or backgrounded.
>
> It can be useful:
>
> ```bash
> (cd /srv/app && make build)   # caller's directory is unchanged
> ```
>
> It can also bite: `exit 1` inside `$( )` or a pipeline leaves only the subshell; an array appended inside a function called via `$( )` stays empty in the parent; and a lock or trap set there is scoped to it.
>
> **Follow-up:** *Does `$$` change in a subshell?* — No, it stays the parent script's PID; `$BASHPID` gives the real one.

> [!question]- 29. What is process substitution and how does it work?
> `<(cmd)` and `>(cmd)` let a command's output or input be used where a filename is expected.
>
> ```bash
> diff <(ssh host1 cat /etc/app.conf) <(ssh host2 cat /etc/app.conf)
> comm -23 <(sort a.txt) <(sort b.txt)
> ```
>
> Bash starts the inner command asynchronously, connects it to a pipe exposed as `/dev/fd/N` (or a FIFO), and substitutes that path into the command line. The consumer opens what looks like a file but reads a live stream.
>
> Consequences:
>
> - No temp files to manage.
> - The stream is not seekable, so programs that need to seek or read twice fail.
> - The exit status of the inner command is lost: if `ssh host2` fails, `diff` just sees empty input.
> - With `>(cmd)`, the script may continue before the inner command finishes.
> - It is a Bash, Zsh and Ksh feature, not POSIX `sh`.
>
> **Follow-up:** *Why does it solve the `while read` scope problem?* — There is no pipeline, only a redirect, so the loop runs in the current shell.

> [!question]- 30. How are traps inherited by functions, subshells and background jobs?
> Functions run in the current shell, so signal and `EXIT` traps apply. Subshells and background jobs do not run the parent's traps.
>
> - `( ... )`, `$( ... )`, `&`: trapped signals are reset to default, and the parent's `EXIT` trap does not fire when the child ends. Ignored signals (`trap '' INT`) stay ignored.
> - `ERR` is not inherited by functions, command substitutions or subshells unless `set -E` is on.
> - `DEBUG` and `RETURN` need `set -T`.
>
> ```bash
> set -Eeuo pipefail
> trap 'echo "error at line $LINENO: $BASH_COMMAND" >&2' ERR
> ```
>
> Practical consequences: a background worker that creates temp files needs its own trap, and a script that starts background processes should stop them itself:
>
> ```bash
> worker & pid=$!
> trap 'kill "$pid" 2>/dev/null || true' EXIT
> ```
>
> **Follow-up:** *Why might a `TERM` trap run late?* — Bash waits for the current foreground command to finish first. Run it in the background and `wait` for it to react immediately.

> [!question]- 31. A script with `set -e` exits silently at `(( count++ ))`. Why?
> `(( ))` is an arithmetic command whose exit status is 1 when the expression evaluates to 0. Post-increment returns the old value, so when `count` is 0 the command "fails" and `set -e` exits.
>
> ```bash
> set -e
> count=0
> (( count++ ))          # value 0, status 1, script exits
> ```
>
> Safe forms:
>
> ```bash
> count=$((count + 1))   # expansion inside an assignment, status 0
> (( count += 1 )) || true
> ```
>
> The distinction is between `$(( ))`, which expands to a value, and `(( ))`, which is a test. `(( ++count ))` happens to work from 0 but still fails if the result is 0, for example when counting up from -1. `let` behaves like `(( ))`.
>
> It is hard to diagnose because there is no error message and the line looks harmless. An `ERR` trap printing `$LINENO` and `$BASH_COMMAND`, or running with `bash -x`, finds it quickly.
>
> **Follow-up:** *Does it matter if the value is 5?* — No, status is 0 then; the bug only appears at zero.

> [!question]- 32. What are the common traps around `$?` and `local`?
> `$?` is overwritten by every command, and `local` is itself a command.
>
> ```bash
> some_command
> echo "checking"
> if [ $? -ne 0 ]; then ...; fi  # status of echo
>
> status=0
> some_command || status=$?      # correct, also safe under set -e
> ```
>
> The second trap:
>
> ```bash
> f() {
>     local v=$(false)    # status 0: that of `local`
>     local w
>     w=$(false)          # status 1: preserved
> }
> ```
>
> So declare and assign separately. The same applies to `export`, `readonly` and `declare`. A plain assignment does keep the status of the command substitution.
>
> Under `set -e`, the pattern "run command, then `status=$?`" never reaches the second line on failure, which is why the `|| status=$?` form is useful.
>
> Also note that `if ! cmd; then echo $?` prints 0, because `$?` reflects the negated result.
>
> **Follow-up:** *What catches this automatically?* — ShellCheck warns about masked return values (SC2155).

> [!question]- 33. How do you return data from a Bash function?
> `return` only sets an exit status from 0 to 255. Data goes back through stdout or through a variable.
>
> ```bash
> # stdout plus command substitution
> get_value() { grep "^$1=" config.ini | cut -d= -f2-; }
> value=$(get_value timeout)
>
> # nameref, Bash 4.3+
> get_value_ref() {
>     local -n _out=$1
>     _out=$(grep "^$2=" config.ini | cut -d= -f2-)
> }
> get_value_ref value timeout
> ```
>
> The stdout style is clean and composable, but it runs in a subshell, so side effects are lost, and any stray `echo` pollutes the result. Send logs to stderr. The status is still available if you use a plain assignment.
>
> Namerefs avoid the subshell, but if the caller's variable has the same name as the nameref you get a circular reference, hence names like `_out`.
>
> Always declare internal variables `local`: Bash variables are global by default, and one function can silently clobber another's `i` or `result`.
>
> **Follow-up:** *Is `local` lexically scoped?* — No, it is dynamic: functions called from that function see it too.

> [!question]- 34. When do you quote a here-document delimiter?
> Quote it when the content must be written literally.
>
> ```bash
> cat <<EOF                 # expands now
> user=$USER built=$(date -u +%F)
> EOF
>
> cat <<'EOF' > run.sh      # literal
> #!/bin/sh
> echo "PID $$ home $HOME $(hostname)"
> EOF
> ```
>
> With an unquoted delimiter the current shell expands variables, command substitutions and arithmetic before the data is passed on. When generating scripts, templates, systemd units or remote commands, that bakes in the local machine's values or even runs commands locally.
>
> The classic case is SSH:
>
> ```bash
> ssh host bash <<'EOF'
> echo "running on $(hostname)"
> EOF
> ```
>
> Unquoted, `hostname` would run on your machine. If you need a mix, keep the delimiter unquoted and escape the literal parts with `\$`, or pass values as arguments to a quoted heredoc.
>
> **Follow-up:** *What does `<<-` do?* — Strips leading tab characters, not spaces.

> [!question]- 35. What is wrong with calling `requests.get()` inside an `async def`, and how do you fix it?
> It is a blocking call, so it freezes the event loop thread. No other coroutine can run until it returns, and `gather` silently becomes a sequential loop.
>
> The results are correct and nothing crashes, so it is easy to blame the network.
>
> ```python
> async def check(session, host):
>     async with session.get(f"http://{host}:8080/healthz") as r:
>         return r.status == 200
>
> async def main(hosts):
>     timeout = aiohttp.ClientTimeout(total=2)
>     async with aiohttp.ClientSession(timeout=timeout) as s:
>         return await asyncio.gather(*(check(s, h) for h in hosts),
>                                     return_exceptions=True)
> ```
>
> Use async-native libraries (`aiohttp`, `httpx.AsyncClient`, `asyncssh`, `asyncpg`). The same trap applies to `time.sleep`, `subprocess.run` and synchronous cloud SDKs.
>
> Python can help find it: with asyncio debug mode (`PYTHONASYNCIODEBUG=1` or `asyncio.run(main(), debug=True)`) the loop logs callbacks that block longer than 100 ms by default.
>
> **Follow-up:** *Are all 500 requests in flight?* — Not by default: `aiohttp`'s connector limits to 100 connections.

> [!question]- 36. You have no async library for a protocol. What do you do?
> Offload the blocking call to a thread so the loop keeps running.
>
> ```python
> sem = asyncio.Semaphore(20)
>
> async def fetch(host):
>     async with sem:
>         return await asyncio.to_thread(legacy_client_call, host)
> ```
>
> `asyncio.to_thread` (Python 3.9+) runs the function in the loop's default thread pool.
>
> Things to know:
>
> - That pool is small, by default `min(32, CPUs + 4)` workers, so a semaphore of 200 will not give 200 in flight. For more, use your own `ThreadPoolExecutor(max_workers=N)` with `run_in_executor`.
> - A running thread cannot be cancelled. If `wait_for` times out, your coroutine moves on while the thread keeps going, so set a timeout inside the library call as well.
> - The library must be safe to use from threads; do not share a non-thread-safe client.
> - It does not solve CPU-bound work; use processes.
>
> **Follow-up:** *If everything is synchronous anyway?* — A plain `ThreadPoolExecutor` without asyncio is often simpler.

> [!question]- 37. How do you bound concurrency and handle errors with `asyncio`?
> Use a semaphore for the limit, a timeout per task, and decide explicitly what one failure does to the rest.
>
> ```python
> async def check(sem, host):
>     async with sem:
>         proc = await asyncio.create_subprocess_exec(
>             "ssh", "-o", "BatchMode=yes", host, "systemctl", "is-active", "myapp",
>             stdout=asyncio.subprocess.DEVNULL)
>         try:
>             return host, await asyncio.wait_for(proc.wait(), 15) == 0
>         except asyncio.TimeoutError:
>             proc.kill()
>             await proc.wait()
>             return host, False
>
> async def main(hosts):
>     sem = asyncio.Semaphore(50)
>     return await asyncio.gather(*(check(sem, h) for h in hosts))
> ```
>
> Without the limit, 2000 SSH processes exhaust local file descriptors or process limits, and the resulting errors look like remote failures.
>
> On errors, `gather` propagates the first exception but does not cancel the other tasks. `return_exceptions=True` collects all outcomes, which suits fleet checks. `TaskGroup` (3.11+) cancels the siblings on failure, which suits all-or-nothing work.
>
> **Follow-up:** *Does a semaphore limit the number of task objects?* — No, only how many are inside the block. For millions of items use a fixed set of workers reading a queue.

> [!question]- 38. How does concurrency in Go differ from `asyncio`?
> Goroutines are scheduled by the Go runtime over multiple OS threads, so there is no `async`/`await` split and a blocking call does not stall everything else.
>
> ```go
> sem := make(chan struct{}, 50)
> var wg sync.WaitGroup
> for _, h := range hosts {
>     sem <- struct{}{} // acquire before starting
>     wg.Add(1)
>     go func(h string) {
>         defer wg.Done()
>         defer func() { <-sem }()
>         check(h)
>     }(h)
> }
> wg.Wait()
> ```
>
> Network I/O parks the goroutine; a blocking system call causes the runtime to use another thread; CPU work can run in parallel on several cores.
>
> What you pay: less explicit control over when switching happens, and real data races, because goroutines run in parallel. Protect shared maps with a mutex or pass results over channels, and run `go test -race`. Goroutine leaks on channels nobody reads are another hazard, so use `context` for timeouts and cancellation. `errgroup` with `SetLimit` wraps this pattern neatly.
>
> **Follow-up:** *Why still limit concurrency?* — Goroutines are cheap; sockets and the targets are not.

> [!question]- 39. Why do people defend Go's `if err != nil`, despite the boilerplate?
> It makes every failure point visible and forces a decision: handle it, add context and return it, or deliberately ignore it.
>
> ```go
> data, err := os.ReadFile(path)
> if err != nil {
>     return fmt.Errorf("reading config %s: %w", path, err)
> }
> if err := yaml.Unmarshal(data, &cfg); err != nil {
>     return fmt.Errorf("parsing config: %w", err)
> }
> ```
>
> `%w` wraps the original error so callers can still use `errors.Is` and `errors.As`.
>
> In Python the same code is shorter, and an exception propagates up automatically. That is great for exploratory scripts, but you can miss that a step in the middle of a destructive sequence can fail.
>
> For a tool running unattended against production, explicit error paths with context are a reliability benefit. The catch: Go does not force you to check errors. A call whose error is discarded compiles fine, so use a linter such as `errcheck`.
>
> **Follow-up:** *Python's equivalent discipline?* — Catch specific exceptions, chain with `raise ... from e`, and never use a bare `except: pass`.

> [!question]- 40. What do `forks`, `serial` and `strategy` control in Ansible?
> They are three different dials.
>
> - `forks`: how many hosts the control node works on at once. The default is 5.
> - `serial`: splits the play into batches of hosts; the whole play runs for one batch before the next. Used for rolling updates.
> - `strategy`: how hosts advance through tasks.
>
> | Strategy | Behaviour | Risk |
> |---|---|---|
> | `linear` (default) | all hosts finish a task before the next starts | one slow host stalls everyone |
> | `free` | each host proceeds independently | no cross-host ordering |
>
> `free` helps throughput when hosts are independent, but breaks logic that assumes others have reached a given point, such as "drain all before restarting any".
>
> `linear` alone is not a rolling restart: without `serial`, every host restarts in the same task, up to `forks` at a time. For a safe rollout combine `serial` with `max_fail_percentage` and health checks.
>
> Raising `forks` costs control-node CPU and memory and opens more SSH connections, which can hit bastion limits.
>
> **Follow-up:** *Limit one heavy task only?* — Use `throttle` on that task.

> [!question]- 41. How do ControlPersist, pipelining and Mitogen speed up Ansible?
> They all reduce per-task overhead, each at a different layer.
>
> - **ControlPersist**: an OpenSSH feature that keeps one master connection open and multiplexes later sessions over it, avoiding repeated TCP and key-exchange handshakes. Ansible's default SSH arguments already enable it.
> - **Pipelining**: sends the module to the remote interpreter's stdin, avoiding the temp-directory and file-transfer round trips for most modules. It is off by default.
> - **Mitogen**: a third-party strategy plugin that keeps a Python interpreter alive on the host and sends only what is needed. Speedups of roughly 1.25x to 7x are commonly quoted.
>
> ```ini
> [ssh_connection]
> pipelining = True
> ssh_args = -C -o ControlMaster=auto -o ControlPersist=60s
> ```
>
> Gotchas: pipelining with `become` over sudo requires that `requiretty` is not set. Mitogen must be compatible with your ansible-core version, so it can block upgrades.
>
> None of these increase the number of hosts in flight; that is `forks`.
>
> **Follow-up:** *Other cheap wins?* — Disable or cache fact gathering, and pass lists to modules instead of looping.

## Scenario

> [!question]- 42. A nightly backup job has reported success for weeks, but the backup files are empty. What happened and how do you fix it?
> I would suspect a failure hidden by a pipeline or by missing error handling.
>
> 1. Read the script. Something like `pg_dump db | gzip > file.gz` returns gzip's status, so a dump failure is invisible without `pipefail`.
> 2. Run the dump stage alone as the job's user with the job's environment. Cron has a minimal `PATH` and no login environment, so credentials or binaries may be missing.
> 3. Check `${PIPESTATUS[@]}` and stderr, which may have been sent to `/dev/null`.
>
> Fix:
>
> ```bash
> set -euo pipefail
> tmp=$(mktemp "$dir/.backup.XXXXXX")
> trap 'rm -f -- "$tmp"' EXIT
> pg_dump "$db" | gzip > "$tmp"
> gzip -t "$tmp"
> mv -- "$tmp" "$dir/$db-$(date -u +%F).sql.gz"
> ```
>
> The temp file is in the same directory, so the `mv` is atomic and a partial file never gets the final name.
>
> Prevention: alert on the absence of a recent successful backup and on abnormal size, and run restore tests regularly. Exit code 0 is not proof that the data is restorable.
>
> **Follow-up:** *Would `pipefail` have been enough?* — It would surface the failure, but only if someone is alerted on it.

> [!question]- 43. A cleanup script did `rm -rf $BUILD_DIR/*` and wiped far more than intended. Explain and prevent it.
> Most likely `BUILD_DIR` was empty or unset, so the command became `rm -rf /*`. A value with spaces or wildcards could also split into unintended paths.
>
> Diagnosis:
>
> 1. Stop further runs (disable the cron job or pipeline).
> 2. Check how the variable was set: a renamed CI variable, a failed `$(...)`, a missing argument.
> 3. Assess the damage from logs and restore from backup or rebuild the host.
>
> Hardening:
>
> ```bash
> set -euo pipefail
> : "${BUILD_DIR:?BUILD_DIR is required}"
> dir=$(realpath -e -- "$BUILD_DIR")
> [[ "$dir" == /srv/builds/?* ]] || { echo "refusing: $dir" >&2; exit 1; }
> find "$dir" -mindepth 1 -delete
> ```
>
> - `:?` rejects unset and empty; `set -u` alone accepts an empty value.
> - An allow-listed prefix after `realpath` stops `..` and symlink surprises.
> - Run as an unprivileged user, so that the worst case is small.
> - Add `--dry-run` and run ShellCheck in CI.
>
> **Follow-up:** *Does quoting alone fix it?* — No: `"$BUILD_DIR"/*` with an empty value is still `/*`.

> [!question]- 44. A provisioning script failed halfway, someone re-ran it, and now there are duplicate config entries and a second cron job. What do you do?
> The script is not idempotent, so the retry compounded the partial state.
>
> Immediate steps:
>
> 1. Do not run it again.
> 2. Compare the host with the intended state: duplicated lines, extra crontab entries, users, mounts.
> 3. Clean up by hand or with a small reviewed fix script, then verify the service.
>
> Fixing the script, step by step:
>
> | Instead of | Use |
> |---|---|
> | `echo >> file` | a dedicated drop-in file written whole |
> | editing the crontab by appending | a file in `/etc/cron.d/` |
> | `mkdir`, `ln -s` | `mkdir -p`, `ln -sfn` |
> | create a resource | check by name first, or an idempotency key |
>
> Writing a whole managed file atomically is more robust than "grep then append", because it also corrects an old or wrong value.
>
> Also add `set -euo pipefail`, a lock with `flock`, and logging per step so you know where it stopped.
>
> Longer term, move this to Ansible or another declarative tool, and test by running it twice and after a forced mid-way failure.
>
> **Follow-up:** *Steps that cannot be idempotent?* — Record completion with a marker or check the remote state before repeating.

> [!question]- 45. A playbook with 40 tasks takes 52 minutes on 500 hosts. How do you speed it up?
> Measure first, then check parallelism before micro-optimizing.
>
> 1. `ansible-config dump | grep -i forks`. If it is the default 5, each task is processed five hosts at a time, roughly 100 waves per task.
> 2. Profile: enable the `ansible.posix.profile_tasks` callback to find slow tasks.
> 3. Test on a slice: `--limit` 100 hosts with `forks` 5 versus 50. A large improvement means parallelism was the limit.
> 4. Then reduce per-task cost: pipelining, ControlPersist, fewer loops, cached or disabled facts, possibly Mitogen.
> 5. Consider `strategy: free` if hosts are independent, and `async`/`poll` for long-running tasks.
>
> ```ini
> [defaults]
> forks = 50
> callbacks_enabled = ansible.posix.profile_tasks
> [ssh_connection]
> pipelining = True
> ```
>
> Watch control-node CPU and memory and SSH limits on targets and bastions as you raise `forks`.
>
> Do not expect exact arithmetic: skipped tasks are quick and durations vary by host.
>
> **Follow-up:** *What if one task is 80% of the time, e.g. a package download?* — Fix that: local mirror or pre-baked images. `forks` may even make the mirror worse.

> [!question]- 46. An async health checker for 300 hosts takes 74 seconds; the synchronous version took 81. What do you check?
> Do the arithmetic first: 74 s divided by 300 is about 247 ms, which is one check's latency. That signature means the checks run one after another.
>
> With real concurrency of 50 and 250 ms per check I would expect about 6 waves, around 1.5 seconds plus overhead.
>
> 1. Look for blocking calls inside coroutines: `requests`, `time.sleep`, `subprocess.run`, a synchronous SDK.
> 2. Look for `await` inside a `for` loop instead of `gather` or tasks.
> 3. Look for a semaphore of 1 or a shared lock.
> 4. Enable debug mode (`PYTHONASYNCIODEBUG=1`) to log slow loop steps.
> 5. Only then look at the network, for example DNS or timeouts.
>
> Fix: use `aiohttp` or `httpx.AsyncClient`, or wrap unavoidable calls with `asyncio.to_thread` (remembering its small default pool). Then re-measure.
>
> Prevention: add a test against a fake endpoint with a fixed delay and assert total time is far below the sum, and use lint rules for blocking calls in async code.
>
> **Follow-up:** *If it drops to 10 s and not 1.5 s?* — Look for a few hosts hitting the timeout, or a tighter pool limit.

> [!question]- 47. A fleet health script reports hundreds of failures when run against 2000 hosts, but every host is fine when checked by hand. Why?
> Probably the failures are on the client side or caused by the script's own concurrency.
>
> 1. Read the actual error text. `Too many open files` or `Cannot fork` is local. `Cannot assign requested address` means ephemeral ports. `Connection reset` or `kex_exchange_identification` during SSH suggests `MaxStartups` or a bastion limit.
> 2. Check the launch pattern: a loop with `&`, or `gather` without a semaphore.
> 3. Check local limits: `ulimit -n`, `ulimit -u`.
> 4. Re-run a sample of failed hosts with concurrency 10. If they pass, it is load-induced.
> 5. Check timeouts: under heavy load a short timeout fires although the target is healthy.
>
> Fix: bound concurrency (`xargs -P`, `parallel -j`, `asyncio.Semaphore`, a channel in Go), add timeouts and limited retries with jitter, and report "check could not run" separately from "host unhealthy".
>
> Raising `ulimit` alone just moves the failure to the bastion or targets.
>
> **Follow-up:** *Why separate the two states?* — Automation that remediates "unhealthy" hosts could otherwise restart hundreds of healthy ones.

> [!question]- 48. A certificate rotation across 400 hosts finishes with 23 failures, and re-running everywhere is unsafe. How do you proceed?
> Find the causes from the evidence already collected, then act only on the failed hosts.
>
> 1. With JSON logs tagged by run ID:
>
> ```text
> run_id="..." AND level="ERROR" | stats count() by error_type
> run_id="..." AND error_type="ca_rate_limit_exceeded" | table host
> ```
>
> 2. Without structured logs, collect each host's output and error, and group by normalized message.
> 3. Verify the actual state of each failed host: old certificate, new one, or half-written? Is the service serving it, and when does the old one expire?
> 4. Fix by cause: for a CA rate limit wait for the window and run in small batches; for a full disk free space first.
> 5. Re-run only the failures, for Ansible with `--limit @<retry file>` (retry files must be enabled) or an explicit host list.
>
> Prevention: make rotation idempotent by skipping hosts whose certificate is already new, roll out in `serial` batches with a failure threshold so it stops early, throttle CA requests, and emit `error_type` as a structured field.
>
> Alert on certificate expiry independently of the rotation job.
>
> **Follow-up:** *Why check state when the log says failed?* — A step can fail after the change was already applied.

> [!question]- 49. A security review finds `mysql --password="$DB_PASSWORD"` in a deploy script run from a shared bastion. The password comes from a secrets manager. Is there a problem?
> Yes. Sourcing the secret correctly does not help if it is then put on a command line.
>
> Exposure: arguments are visible to other users in `ps`. The MySQL client masks the password shortly after start, but there is a window, and the value can also be captured by `set -x` traces or process auditing.
>
> Response:
>
> 1. Treat it as potentially exposed and rotate it.
> 2. Check who has bastion access, and audit database logins.
> 3. Fix the script:
>
> ```bash
> umask 077
> cred=$(mktemp)
> trap 'rm -f -- "$cred"' EXIT
> printf '[client]\npassword="%s"\n' "$DB_PASSWORD" > "$cred"
> mysql --defaults-extra-file="$cred" -h db.internal -u migrator < migration.sql
> ```
>
> `--defaults-extra-file` must be the first option, otherwise the client rejects it. Special characters in the password may need escaping.
>
> Better still: short-lived database credentials, and run migrations from an isolated CI job rather than a shared shell host.
>
> **Follow-up:** *What remains after the fix?* — Root and the same user can still read the file while it exists, and `SIGKILL` would leave it behind.

> [!question]- 50. Your health-check tool must run on a mix of old and new distros plus distroless hosts. The Python version fails on many of them. What do you propose?
> First confirm why it fails, then pick the distribution model.
>
> 1. Group failures: interpreter too old for the syntax, missing packages such as `httpx`, no interpreter at all.
> 2. Options for Python: install a venv per host, bundle an interpreter and dependencies, or run it as a container or debug sidecar. Each adds provisioning and update work, and a venv is not portable across different interpreters.
> 3. If the tool is long-lived and widely deployed, rewrite it in Go:
>
> ```bash
> CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o healthcheck .
> ```
>
> One static binary runs on all of them, including distroless, and upgrading means shipping one file.
>
> Check before committing: CPU architectures (build per arch), CA certificates if it uses TLS, how you distribute and verify the binary (checksums or signatures), a `--version` flag to find stale copies, and whether the team can maintain Go.
>
> Another option is to not run on the hosts at all: probe their HTTP endpoints remotely.
>
> **Follow-up:** *Is speed the reason to rewrite?* — No, the work is I/O-bound; portability is the reason.

> [!question]- 51. A script tracks temp files in an array and cleans them with an `EXIT` trap, yet `/tmp` keeps filling up. Why?
> Look at how the array is filled. A very common version is:
>
> ```bash
> TEMP_FILES=()
> make_tempfile() {
>     local f; f=$(mktemp)
>     TEMP_FILES+=("$f")
>     echo "$f"
> }
> trap 'rm -f -- "${TEMP_FILES[@]}"' EXIT
> report=$(make_tempfile)     # runs in a subshell
> ```
>
> The command substitution runs the function in a subshell, so the parent's array stays empty and nothing is deleted.
>
> Fix by returning through a variable, or by using one directory:
>
> ```bash
> workdir=$(mktemp -d)
> trap 'rm -rf -- "$workdir"' EXIT
> report=$(mktemp "$workdir/report.XXXXXX")
> ```
>
> The directory approach works from any subshell and needs no bookkeeping.
>
> If files still remain, check for `SIGKILL` or OOM kills, a later `trap ... EXIT` replacing this one, or an `exec` that replaces the shell (the trap never runs).
>
> Prevention: test that the temp directory is empty after a run, including a forced failure.
>
> **Follow-up:** *How would you confirm the diagnosis?* — Print `${#TEMP_FILES[@]}` in the trap, or run with `bash -x`.
