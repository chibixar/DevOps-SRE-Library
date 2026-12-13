# Deep Dive: Secure Secret Handling in Automation Tooling

Tier 1 (`scripting-automation.md`) flags "don't hardcode secrets in scripts" as a common production failure pattern and points to `11-security` for the broader treatment. This deep-dive goes into the specific mechanics of how secrets leak out of automation tooling even when nobody hardcoded anything — environment variables, process arguments, and logging are each a distinct leak vector with its own specific exposure window and mitigation.

---

## Environment Variables: Convenient, But More Visible Than They Feel

Passing a secret via an environment variable (`export DB_PASSWORD=...`) feels private because it's not on the process's command line (though an `export` typed interactively does land in shell history) — and an environment variable is readable by anything with sufficient privilege to inspect the process, for the entire lifetime of that process:

```bash
# Any process with appropriate permissions (root, or the same user) can read this:
cat /proc/12345/environ | tr '\0' '\n'
# DB_PASSWORD=hunter2
# PATH=/usr/bin:/bin
# ...
```

Two exposure paths:

- **`/proc/<pid>/environ`** — on a shared host (a bastion, a CI runner shared across jobs/teams, a multi-tenant VM), any other process running as the same user, or root, can read it for the entire duration the process is alive — not just at launch.
- **Crash/error handlers** — commonly sweep up the full environment for debugging (`os.environ` printed in a Python traceback handler, `env` output attached to an error report). A well-intentioned debugging aid becomes an accidental secret-exfiltration path the moment it's wired into a log aggregator or an error-tracking service.
  - The Sentry Python SDK 2.x, for instance, captures stack-frame local variables by default (`include_local_variables`), so a secret held in a variable can end up in stored event data; its scrubber works from a denylist of key names.

**Gotcha:** "it's just an environment variable, not hardcoded in the script" is a frequently-overstated sense of security.

| Property | Guaranteed by an env var? |
|---|---|
| Absent from the script's *source code* — won't end up committed to version control (this does matter) | Yes |
| Not exposed — yet it's fully present, in plaintext, in process memory and `/proc` for as long as the process runs, and in any tooling (logging, error reporting, process dumps) capturing environment state | No |

> **Key insight:** "not hardcoded" and "not exposed" are different properties — only the first is guaranteed by using an env var.

---

## Ansible Vault vs Runtime Secrets Manager Injection

**Ansible Vault** encrypts secret *values* at rest, directly inside the repository — a vaulted variable file is safe to commit to version control, decrypted only transiently at playbook-run time using a vault password/key the operator supplies:

```bash
ansible-vault encrypt group_vars/production/vault.yml
ansible-playbook site.yml --ask-vault-pass
```

```yaml
# group_vars/production/vars.yml: inline value from `ansible-vault encrypt_string` (`encrypt` above encrypts the whole file)
vault_db_password: !vault |
  $ANSIBLE_VAULT;1.1;AES256
  66386439653...
```

This model keeps secrets safely stored *in the repository itself*, encrypted — useful for GitOps-style workflows where the repo is the single source of truth. Two real limits:

- **Rotation** — requires a repo commit (re-encrypting and committing the new value).
- **Secret zero** — the vault password/key itself becomes its own secret-zero problem (see `11-security/deep-dives/secrets-management-envelope-encryption.deep-dive.md`'s "Secret Zero" section for the general shape of this bootstrapping problem).

**Runtime secrets manager injection** (Vault, AWS Secrets Manager, GCP Secret Manager) instead stores no secret value in the repository at all — the automation tool fetches the live secret value at execution time, over an authenticated API call, immediately before it's needed:

```yaml
- name: fetch db password from Vault at runtime
  set_fact:
    db_password: "{{ lookup('community.hashi_vault.hashi_vault', 'secret=database/creds/app') }}"
  no_log: true
```

**Why this matters as a trade-off, not a strict "runtime always wins":**

| | Ansible Vault (encrypt-at-rest-in-repo) | Runtime secrets manager injection |
|---|---|---|
| Network at run time | None to a secrets manager — useful for air-gapped or network-constrained execution environments | Requires reliable, authenticated network access to the secrets manager at the moment the automation runs |
| Versioning | Tied directly to repo history — a secret rotation is a reviewable git diff | No long-lived secret value stored in the repo at all |
| Freshness | Only as fresh as its last commit; no automatic expiry/revocation | Genuinely short-lived, auto-rotating credentials (directly composable with the dynamic-secrets model in the envelope-encryption deep-dive) |
| Protection / dependency | Only as well-protected as the vault password's own distribution | The secrets manager's availability becomes a new runtime dependency the playbook didn't previously have |

---

## The CLI-Argument Leak: `ps aux` Visibility

A frequently-missed leak vector, distinct from both of the above: a script that fetches a secret and then passes it **as a command-line argument** to a subprocess it invokes is exposing that secret to every other user on the same host, for the entire lifetime of that subprocess — not via a sophisticated attack, but via the single, universally-available `ps aux` command.

```python
# LEAKY — the password is visible in the process table for as long as psql runs
import subprocess
subprocess.run(["psql", f"postgresql://app:{db_password}@db.internal/app"])
```

```bash
# Any other user on the same host, at any point while psql is running:
ps aux | grep psql
# app   18422  0.0  0.1  12345  6789 ?  R  10:03  0:00 psql postgresql://app:hunter2@db.internal/app
```

| Vector | Who can read it (most default Linux configurations) |
|---|---|
| Environment variable | Requires `/proc/<pid>/environ` access — typically restricted to the same user or root |
| Command-line argument | **Every** user on the system — the full command line of every running process, arguments included, via standard, unprivileged `ps aux`/`ps -ef` |

- **Consequence** — CLI-argument secret passing is strictly worse than an environment variable on a genuinely multi-user shared host — precisely the kind of host (a shared bastion) where automation scripts are routinely run by multiple engineers.

**Gotcha:** the leak window isn't instantaneous — it persists for the subprocess's **entire runtime**, not just the moment it's launched.

- **Long-running subprocesses** — a database migration taking several minutes, a backup job taking an hour — keep the secret visible in the process table for that entire duration.
- **Capture** — any other logged-in user can simply run `ps aux` (or a tight polling loop capturing process tables repeatedly), with no special privilege required at all.

---

## The Correct Pattern: stdin or a Short-Lived, Restrictively-Permissioned File

The fix is to never let the secret value appear as a CLI argument or a persistent environment variable — pass it via **stdin** (invisible to `ps aux`, since stdin content isn't part of the process's argument list) or via a short-lived file created with restrictive permissions and deleted immediately after use:

```python
# BETTER — the secret never appears in the process argument list
import os
import subprocess
subprocess.run(
    ["psql", "-h", "db.internal", "-U", "app", "-c", "SELECT 1"],
    env={**os.environ, "PGPASSWORD": db_password},  # still an env var — see caveat below
    check=True,
)
```

```bash
# Fix via a short-lived, tightly-permissioned file, for tools that read an option or password file
umask 177                              # ensure the file is created as 0600, readable only by its owner
CRED_FILE=$(mktemp)
trap 'rm -f "$CRED_FILE"' EXIT          # guaranteed cleanup regardless of exit path (see bash-advanced-traps deep-dive)
printf '[client]\npassword="%s"\n' "$DB_PASSWORD" > "$CRED_FILE"
mysql --defaults-extra-file="$CRED_FILE" -h db.internal -u app   # must be the first option
```

**Gotcha, the env-var caveat worth being explicit about:** a process-specific environment variable set only for one subprocess invocation (the Python example above, via the `env=` parameter rather than the parent shell's own exported environment):

- **Safer than a CLI argument** — not visible in `ps aux`.
- **Not equivalent to stdin/file** — still readable via `/proc/<pid>/environ` for that subprocess's lifetime.

| Preference | Method | When |
|---|---|---|
| 1 | stdin or a short-lived restrictively-permissioned file | Wherever the target tool supports it |
| 2 | Per-subprocess env var | Tools that only accept credentials that way — a common real-world constraint, since not every CLI tool supports a `--password-file`-style flag or a stdin-based auth prompt |

---

## Worked Example: A Credential Leaking via `ps aux` on a Shared Bastion

**Scenario:** An SRE team's deployment script, run from a shared bastion host that multiple engineers log into with their own accounts, includes this line to apply a database migration during deploys:

```bash
mysql -h prod-db.internal -u migrator --password="$MIGRATION_DB_PASSWORD" < migration.sql
```

**What actually happens on the bastion during a deploy:**
1. The deploy script runs, invoking `mysql` with `--password=...` as a literal command-line argument.
2. MySQL clients overwrite the password argument shortly after starting, but there is still a brief window (and on some systems the overwrite does not work) where the plaintext password is exposed via `/proc/<pid>/cmdline` and `ps`; most other tools never mask it.
3. A second engineer's `ps aux | grep mysql`, or a process-monitoring agent polling `ps`, happens to land in that window.
   - Not targeting this secret deliberately — `ps aux` is a routine diagnostic command.
   - The full invocation, password included, scrolls past in their terminal output.
4. That engineer's terminal session now has the plaintext database password in its scrollback history/shell history (if they'd been capturing output, or simply if the password is now visible to them at all, whether or not they intended to look for it).
   - The exposure required no exploit, no elevated privilege, and no deliberate malicious intent on anyone's part — purely a consequence of how the secret was passed to the subprocess.
5. Remediation requires rotating the leaked database credential (treating it as compromised the moment it was observed by an unintended party, per standard incident response practice) and fixing the script to stop passing the password as a CLI argument.

**The corrected invocation**, using MySQL's own `--defaults-extra-file` mechanism to read credentials from a file instead of the command line:

```bash
umask 177
CRED_FILE=$(mktemp)
trap 'rm -f "$CRED_FILE"' EXIT
printf '[client]\npassword="%s"\n' "$MIGRATION_DB_PASSWORD" > "$CRED_FILE"
mysql --defaults-extra-file="$CRED_FILE" -h prod-db.internal -u migrator < migration.sql
```

With this version, `ps aux` shows only `mysql --defaults-extra-file=/tmp/tmp.xK3jP9 -h prod-db.internal -u migrator`:

- **Visible** — the file path; **not visible** — the secret value.
- **Permissions** — the file is created `0600` (readable only by the script's own user, via `umask 177`).
- **Cleanup** — removed immediately on exit via the `EXIT` trap (see `bash-advanced-traps-subshells.deep-dive.md` for why `trap ... EXIT` is the reliable mechanism for guaranteed cleanup regardless of how the script terminates).
- **Result** — closes both the `ps aux` visibility window and the risk of the credential file being left behind after the script ends.

**Why this matters:** the canonical worked example for why "avoid hardcoding secrets" alone is an incomplete rule.

- **Nothing was hardcoded** — the password came from an environment variable, itself sourced from a proper secrets manager.
- **Where it leaked** — entirely at the point of handing that already-properly-sourced secret to a subprocess in the wrong way.

> **Key insight:** secure secret handling requires the *entire chain* right — sourcing, holding in memory, and passing to any subprocess — not just the initial retrieval step.
