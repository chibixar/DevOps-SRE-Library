# Deep Dive: io_uring and Modern Async I/O

## Why epoll and Classic AIO Weren't Enough

**`epoll` is a readiness-notification API, not an I/O API.** It tells a process which file descriptors are ready for a non-blocking `read()`/`write()` call, but every actual data transfer still requires a separate syscall per operation.

- At high I/O rates (hundreds of thousands of operations per second, typical for a busy proxy or database), the fixed per-syscall overhead — context switch into kernel mode, argument validation, return — becomes a dominant cost in its own right, independent of the actual I/O work being done.
- This is especially visible after the mitigations for Spectre/Meltdown made syscall and context-switch overhead measurably more expensive across the industry.

**Linux's older native AIO** (`io_submit`/`io_getevents`, sometimes called libaio) was positioned as the async alternative but had a narrower scope than its name implied:

| Target | Old AIO behavior |
|---|---|
| Direct I/O (`O_DIRECT`, bypassing page cache) against regular files and block devices | Genuinely asynchronous — the only reliably async case |
| Buffered I/O, many filesystems, network sockets, pipes | Silently falls back to blocking inside the kernel — a thread calling `io_submit` can still block synchronously for the duration of the operation |

> **Key insight:** this inconsistency — AIO that sometimes isn't actually async, depending on the exact file type and I/O mode — is precisely the design problem io_uring was built to eliminate.

---

## The Submission/Completion Ring Design

io_uring (introduced in Linux 5.1) is built around two lock-free ring buffers shared between userspace and the kernel via `mmap`:

- **SQ (Submission Queue)**: userspace writes submission queue entries (SQEs) describing an operation (read, write, accept, connect, fsync, and dozens more op codes added over subsequent kernel releases) directly into this shared memory ring.
- **CQ (Completion Queue)**: the kernel writes completion queue entries (CQEs) back into a separate shared ring once each operation finishes, with a result code and a user-supplied tag correlating it back to the original request.

```
Userspace                         Kernel
    |-- write SQE into SQ ring -->|
    |-- write SQE into SQ ring -->|   (batch N operations with zero syscalls so far)
    |-- io_uring_enter() -------->|   (ONE syscall submits the whole batch and/or waits for completions)
    |<----- CQE appears in CQ ----|
    |<----- CQE appears in CQ ----|
    |-- read CQEs from CQ ring ---|   (no syscall needed to read completions that are already present)
```

**The critical structural change versus epoll+read/write:**

- **Syscall count decouples from operation count** — a single `io_uring_enter()` call can submit an arbitrary batch of queued operations and/or reap an arbitrary batch of completions. The number of syscalls scales with how often the application chooses to batch-submit, which can be far less frequent than one submission per operation.
- **`SQPOLL` mode goes further** — the kernel runs a dedicated polling thread that consumes SQEs without the application calling `io_uring_enter()` at all for submission, reducing steady-state submission syscall count to effectively zero. The cost is a kernel thread continuously spinning: a deliberate throughput-vs-CPU trade-off, not free.

**Gotcha:** `io_uring_enter()` isn't free, and the ring design doesn't eliminate syscalls entirely.

- It eliminates the *per-operation* syscall, replacing it with a *per-batch* syscall.
- An application that still submits and immediately waits on one operation at a time gets essentially none of io_uring's throughput benefit and pays additional complexity for no real gain.
- The performance win only materializes when the application is structured to genuinely batch multiple in-flight operations.

---

## Zero-Copy and Fixed Buffers

Two io_uring features specifically target the remaining copy overhead that batching alone doesn't address:

- **Fixed buffers** (`IORING_REGISTER_BUFFERS`): userspace pre-registers a set of buffers with the kernel once, up front — subsequent operations reference these buffers by index instead of passing a fresh pointer each time, letting the kernel skip repeated page-pinning/validation work it would otherwise redo per-operation for ordinary user-supplied buffers.
- **Registered file descriptors** (`IORING_REGISTER_FILES`): similarly avoids repeated file-descriptor-table lookups per operation by pre-registering the FD set once.
- **`IORING_OP_SEND_ZC`/splice-based paths**: allow send operations to avoid an intermediate copy from a page-cache or application buffer into socket buffers, in cases where zero-copy semantics are supported by the underlying transport.

**Why this matters:**

- **The target workload** — many small, repetitive I/O operations against a stable, bounded set of files/sockets: a reverse proxy holding thousands of long-lived connections, a database's checkpoint/WAL writer operating against a fixed set of files.
- **The combined effect** — batched submission plus fixed buffers plus registered FDs removes essentially every per-operation kernel bookkeeping cost that classic blocking or epoll-based I/O pays repeatedly.

> **Key insight:** with all three applied, the remaining cost converges toward the actual hardware I/O time itself.

---

## Adoption in Infrastructure Software

**Where it has landed** — io_uring has been adopted directly or as an optional backend by infrastructure software where syscall overhead at scale is a known bottleneck:

- **Database storage engines** — modern versions of some relational and NoSQL engines offer an io_uring-backed I/O path as an alternative to their traditional synchronous or libaio-based engine.
- **Proxies and load balancers** — some high-performance implementations support io_uring as an alternative network I/O backend to epoll for extreme-connection-count deployments.

**Why adoption has been gradual and usually opt-in rather than default** — two concrete reasons:

1. **Security surface** — io_uring has had several CVEs significant enough that some distros/kernels disable it by default or restrict it via `sysctl kernel.io_uring_disabled` in hardened configurations.
2. **Version instability** — io_uring's behavior and available op codes have changed meaningfully across kernel versions, making "io_uring support" version-dependent rather than a stable baseline the way epoll has been for two decades.

**Gotcha:** `kernel.io_uring_disabled` values and what they mean for a fleet:

| Value | Effect |
|---|---|
| `0` | All processes can create io_uring instances (kernel default) |
| `1` | Unprivileged processes cannot create instances unless they are in `kernel.io_uring_group` (`CAP_SYS_ADMIN` still can) |
| `2` | Creation disabled for all processes |

Some hardened/cloud-provider kernel configurations ship `1` or `2` following the CVE history. Software that opportunistically tries io_uring and silently falls back to epoll on failure can mask this configuration difference — which then explains an otherwise puzzling performance gap between two hosts running what looks like identical application code.

---

## Worked Example: Syscall Count Comparison

Scenario: a proxy terminating 50,000 concurrent persistent connections, each exchanging small messages at roughly 20 messages/sec per connection (1,000,000 message-events/sec aggregate), compared across an epoll-based implementation and an io_uring-based implementation with batched submission of 256 operations per `io_uring_enter()` call.

**epoll-based path**, per message event:
1. `epoll_wait()` returns readiness for some subset of ready FDs (shared across many events, so this one doesn't scale 1:1 with message count, but every other step does).
2. `read()` to pull the message into a buffer — one syscall per message.
3. Application processes the message, decides on a response.
4. `write()` to send the response — one syscall per message.

At 1,000,000 message-events/sec, this is roughly 2,000,000 `read()`/`write()` syscalls/sec minimum, plus whatever rate `epoll_wait()` itself is called at (commonly once per event-loop iteration, often in the same order of magnitude as the message rate under high load since the loop keeps re-entering to drain newly-ready FDs).

**io_uring-based path**, same workload, batching 256 operations per `io_uring_enter()` call:
- Reads: 1,000,000 reads/sec ÷ 256 per batch ≈ 3,906 `io_uring_enter()` calls/sec for submission (fewer still if `SQPOLL` mode is used, approaching zero application-side submission syscalls).
- Writes: same batching logic, another ≈ 3,906 calls/sec (or combined into the same submission batches if reads and writes are interleaved in the same ring, which is the common real-world pattern).
- Completions can be reaped from the CQ ring without any syscall at all when checking for already-available entries (`io_uring_peek_cqe()`-style non-blocking reap), so the completion side contributes close to zero additional syscalls under sustained load.

**Totals at the same message rate:**

| Path | Syscalls/sec |
|---|---|
| epoll | ~2,000,000+ |
| io_uring (batch 256) | ~4,000-8,000 |

That is a reduction on the order of 250-500x in raw syscall count for this specific batching factor, which directly translates to lower CPU time spent in context-switch/syscall-entry overhead and frees that CPU budget for actual message processing.

**The multiplier scales directly with the chosen batch size.** A smaller batch (say 16 operations per `io_uring_enter()` call) reduces the syscall-count win proportionally — which is why implementations tune batch size against observed latency requirements:

- **Larger batches** — improve throughput and reduce CPU overhead.
- **Cost of larger batches** — increase the worst-case latency for any single operation waiting for its batch to fill or for a timeout-driven flush.

**Why this matters operationally:**

- **Not a microbenchmark artifact** — at sustained high connection/message counts, syscall overhead reduction of this magnitude is frequently the difference between a proxy saturating available CPU on syscall/context-switch overhead well below its theoretical network-bandwidth ceiling, versus a proxy that can actually drive the underlying NIC or storage device closer to its physical limit.
- **The trade-off** — implementation complexity (callback/completion-based program structure instead of straightforward blocking or readiness-loop code), plus the version and security caveats above.
- **Consequence** — adoption has tracked specific high-throughput infrastructure components rather than becoming a wholesale replacement for epoll-based code across the ecosystem.
