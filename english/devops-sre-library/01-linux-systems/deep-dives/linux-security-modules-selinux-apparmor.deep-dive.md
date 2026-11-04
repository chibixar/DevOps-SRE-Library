# Deep Dive: Linux Security Modules — SELinux vs AppArmor

## The LSM Framework

**LSM is a kernel hook framework** that lets a mandatory access control (MAC) system intercept security-relevant operations — file open, socket bind, process exec, ptrace — *in addition to* standard Unix DAC (discretionary access control: owner/group/other permissions).

> **Key insight:** a process can pass the normal Unix permission check on a file and still be denied by the LSM layer. This is the most confusing class of "permission denied" bug in production — the Unix permission bits say yes, the LSM policy says no, and only one of the two produces an obvious error message.

**Only one major LSM can be active at a time:**

- **Mutually exclusive** — SELinux and AppArmor cannot both be the main policy module.
- **Stackable alongside either** — several smaller LSMs such as Yama and Lockdown.
- **It's a distro decision, not a per-workload one** — Red Hat/Fedora/CentOS and SUSE 16 (SLES, openSUSE Leap) ship SELinux by default; Ubuntu/Debian and SUSE 15 ship AppArmor.

---

## Comparison Table

| | SELinux | AppArmor |
|---|---|---|
| Access control model | Type Enforcement (labels on every subject and object) | Path-based (rules reference filesystem paths directly) |
| Policy granularity | Extremely fine-grained, but steep learning curve | Coarser, much easier to read and author |
| Labeling | Every file/process/socket carries a security context (`user:role:type:level`) | No persistent labels — enforcement is purely path-based at access time |
| Default distro | RHEL/Fedora/CentOS, SLES 16, openSUSE; Amazon Linux 2023 (permissive by default) | Ubuntu/Debian, SUSE 15 |
| Modes | `Enforcing`, `Permissive` (log only), `Disabled` | `Enforce`, `Complain` (log only), unconfined (no profile loaded) |
| Policy authoring workflow | `audit2allow` generates policy from denial logs | `aa-genprof`/`aa-logprof` generate profiles from complain-mode logs, conceptually similar |
| Container runtime default interaction | Containers get `container_t` only if the runtime is configured for SELinux (Docker `--selinux-enabled`, containerd CRI `enable_selinux = true`) | Docker applies `docker-default` automatically if AppArmor is enabled; containerd CRI applies `cri-containerd.apparmor.d` for `RuntimeDefault` |

**Gotcha:** the two models trade different weaknesses.

- **AppArmor's path-based weakness** — a bind-mount or symlink can let a process reach the *same underlying file* through a path the profile didn't anticipate, bypassing the intended restriction.
- **SELinux avoids that specific weakness** — the label travels with the inode regardless of which path is used to reach it.
- **SELinux's price for that robustness** — a vastly larger operational surface area: every object needs a correct label, and mislabeling after manual file operations is itself a common source of denials.

---

## Why Containers Fail Mysteriously Under SELinux

**The setup:**

1. A container runtime on an SELinux-enforcing host runs containers under a confined type like `container_t`.
2. Any bind-mounted host directory keeps its **existing** SELinux context from the host filesystem unless explicitly relabeled.
3. If that host directory has a context like `admin_home_t` (under `/root`) or `user_home_t` (under `/home`) — a path never intended as container storage — `container_t` has no policy rule permitting access to those objects.

**What you observe:** the mount succeeds, the directory is visible inside the container, Unix permissions on the files are wide open (`777` even), and every read/write still returns `EACCES` with no mention of SELinux anywhere in the application's own error output.

```bash
podman run -v /opt/myapp/data:/data myimage   # mount succeeds
# inside container: cat /data/config.yml
# cat: /data/config.yml: Permission denied   <- SELinux denial, not a Unix permission problem
```

This is the single most common "works on my machine, fails in the container" SELinux trap: the Unix permission bits were copied/tested correctly, nobody thought to check the SELinux label, and the error message gives zero indication that a MAC layer is even involved.

**Gotcha:** the fix most engineers reach for first — `chmod 777` or `chown`-ing the directory — does nothing, because SELinux denials are independent of Unix ownership/mode entirely.

The actual fix is relabeling the directory with a context the container's type is permitted to access:

| Approach | What it does |
|---|---|
| `:z` bind-mount suffix (Podman/Docker) | Applies a **shared** SELinux label usable by multiple containers |
| `:Z` bind-mount suffix (Podman/Docker) | Applies a **private** label exclusive to one container |
| `semanage fcontext` + `restorecon` relabel (bare `chcon` is not persistent) | Persistent correctness across reboots and relabel events |

---

## SELinux Modes and Context Anatomy

```bash
getenforce                              # Enforcing / Permissive / Disabled
setenforce 0                            # switch to Permissive at runtime (not persistent across reboot)
sestatus                                # current mode + policy details
ls -lZ /var/www/html                    # show SELinux context alongside normal ls output
ps -eZ | grep nginx                     # show the context a running process is operating under
```

A full context is `user:role:type:level` (e.g. `system_u:object_r:httpd_sys_content_t:s0`) — for the overwhelming majority of day-to-day troubleshooting, only the **type** field (`httpd_sys_content_t`) matters, since Type Enforcement policy rules are written almost entirely in terms of allowed (source type, target type, permission) triples.

```bash
chcon -t httpd_sys_content_t /var/www/html/index.html    # change context temporarily (lost on relabel/restorecon)
semanage fcontext -a -t httpd_sys_content_t '/srv/web(/.*)?'   # persist the rule for future relabels
restorecon -Rv /srv/web                                   # apply the persisted rule to existing files
```

**Gotcha:** `chcon` changes are not persistent across a full filesystem relabel — `restorecon -R /`, or a forced relabel on next boot via `touch /.autorelabel`.

- **Only `semanage fcontext` rules survive a relabel** — because `restorecon` works from the `fcontext` policy database, not from whatever contexts currently happen to be set on disk.
- **The delayed-failure trap** — a context set by hand with `chcon` and never also registered via `semanage fcontext` silently reverts the next time something triggers a relabel, reintroducing a "fixed" denial weeks later with no obvious cause.

---

## The audit2allow Workflow

```bash
ausearch -m avc -ts recent                 # raw AVC (Access Vector Cache) denial records from the audit log
# or, if auditd isn't running:
grep "avc:  denied" /var/log/messages

cat /var/log/audit/audit.log | audit2allow -m mypolicy      # generate a human-readable policy module from denials
cat /var/log/audit/audit.log | audit2allow -M mypolicy      # generate AND compile a loadable .pp module
semodule -i mypolicy.pp                     # load the compiled policy module
```

**Why blindly trusting `audit2allow` is a known anti-pattern:**

- **It only sees denials that have *already occurred*** in the audit log, and generates exactly the rules needed to silence those specific denials.
- **It exercises no judgment** about whether the access being requested is actually appropriate from a security standpoint.
- **The over-grant risk** — a single observed denial for one file can produce a generated rule broader than necessary, if the underlying type covers many files. Running `audit2allow -M` and loading the result unread is a common way to accidentally grant a service broad, unintended access.
- **Correct practice** — read the generated policy and prune it to the minimum needed rule rather than loading it as a black box, especially on security-sensitive hosts.

---

## Worked Example: Diagnosing an SELinux-Denied Container Volume Mount

Scenario: a container fails to read a bind-mounted config directory with a generic "permission denied," despite `ls -la` on the host showing `rwxrwxrwx` on every file involved, and the container process running as the same UID that owns the files.

1. **Confirm SELinux is even in play**: `getenforce` returns `Enforcing`. This alone is enough reason to suspect SELinux before chasing Unix permission theories further, given the symptom (permissions look fine, access still denied).
2. **Search for the denial**:
   ```bash
   ausearch -m avc -ts recent | grep container
   ```
   ```
   type=AVC msg=audit(1732870421.552:981): avc:  denied  { read } for  pid=28441 comm="myapp"
   name="config.yml" dev="sda1" ino=2621543
   scontext=system_u:system_r:container_t:s0:c171,c860
   tcontext=unconfined_u:object_r:admin_home_t:s0
   tclass=file permissive=0
   ```
3. **Read the AVC line precisely**: `scontext` (source context) is the container's confined type, `tcontext` (target context) is the file's actual context — `admin_home_t`, a type with no policy rule allowing `container_t` to read it. `permissive=0` confirms this was an actual enforced denial, not merely logged in permissive mode.
4. **Generate and review the candidate policy** (for understanding scope, not necessarily to load verbatim):
   ```bash
   ausearch -m avc -ts recent | audit2allow
   #============= container_t ==============
   allow container_t admin_home_t:file { read open getattr };
   ```
5. **Decide the correct fix**: loading a custom policy granting `container_t` access to `admin_home_t` broadly is poor practice, since `admin_home_t` is a generic, widely-used type across the host. The targeted fix is relabeling the specific config directory to a type intended for container consumption:
   ```bash
   semanage fcontext -a -t container_file_t '/root/myapp/config(/.*)?'
   restorecon -Rv /root/myapp/config
   ```
   or, more simply at the mount layer, mounting with Podman/Docker's bind-mount relabel suffix so the runtime handles the labeling automatically:
   ```bash
   podman run -v /root/myapp/config:/config:Z myimage
   ```
6. **Verify**: `ausearch -m avc -ts recent` shows no new denials for subsequent container starts, and `ls -lZ /root/myapp/config` now shows `container_file_t` instead of `admin_home_t`.

**Why this matters**:
- **Frequency** — this exact failure mode (bind-mounted host directory, correct Unix permissions, SELinux-enforcing host, generic unlabeled denial) accounts for a large share of "container can't read its config/data volume" incidents on RHEL-family hosts.
- **Misdiagnosis** — the fix is routinely misdiagnosed as a Unix permissions or ownership issue, because that's the first and most familiar place engineers look.

> **Key insight:** check `getenforce` and `ausearch` immediately when Unix permissions look correct but access still fails — not as a last resort.
