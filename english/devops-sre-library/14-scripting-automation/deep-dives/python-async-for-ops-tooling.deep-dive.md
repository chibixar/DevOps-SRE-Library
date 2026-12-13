# Deep Dive: Python `asyncio` for Ops Tooling

## The Event Loop Model, Minimally

`asyncio` runs a single-threaded **event loop** that multiplexes many logical tasks (coroutines) by switching between them at explicit **await points**:

1. A coroutine runs until it hits an `await` on something that would block (network I/O, a sleep, a lock).
2. It voluntarily yields control back to the loop.
3. The loop runs some other ready coroutine in the meantime.
4. The original coroutine resumes once its awaited operation completes.

> **Key insight:** no preemption and no real parallelism within a single event loop — concurrency means "many things in flight, time-sliced cooperatively", not "many things executing simultaneously on different CPU cores".

```python
import asyncio

async def check_host(host: str) -> tuple[str, bool]:
    proc = await asyncio.create_subprocess_exec(
        "ping", "-c", "1", "-W", "1", host,
        stdout=asyncio.subprocess.DEVNULL,
    )
    returncode = await proc.wait()
    return host, returncode == 0

async def main():
    hosts = [f"host{i}.internal" for i in range(500)]
    results = await asyncio.gather(*(check_host(h) for h in hosts))
    for host, ok in results:
        print(host, "UP" if ok else "DOWN")

asyncio.run(main())
```

**Why this matters for ops tooling specifically:** a script checking 500 hosts' health is almost entirely waiting — for TCP connections, for a remote process to respond, for a DNS lookup.

| | Synchronous script | `asyncio` |
|---|---|---|
| During the wait | Wastes wall-clock time doing literally nothing — one host at a time, each fully blocking on the network round trip before starting the next | All 500 checks "in flight" concurrently |
| Total wall-clock time | The **sum** of all 500 checks' durations | Bounded by the slowest individual check plus scheduling overhead |

---

## Where Async Helps, and Where It's Actively Harmful

| Workload shape | Async helps? | Why |
|---|---|---|
| I/O-bound, many concurrent waits (health checks, API polling, SSH fan-out) | Yes, substantially | The bottleneck is wall-clock waiting on external systems, not CPU — async lets the single thread do useful work for other tasks during every other task's wait time |
| CPU-bound (parsing large log files, heavy data transformation, compression) | No — actively counterproductive | A CPU-bound coroutine never hits an `await`, so it runs to completion on the single event-loop thread without yielding, blocking every other coroutine for its entire duration — async adds complexity and bugs here with zero concurrency benefit; `multiprocessing` or a process pool is the correct tool for genuinely CPU-bound parallelism |

**Gotcha:** this table is the actual interview-level answer to "when would you use asyncio".

- **Weak answer** — "for performance", without the I/O-bound vs CPU-bound qualifier.
- **CPU-bound task in `async def` with no actual `await`** — gains nothing; it still runs fully synchronously, inside an event loop that now adds needless scheduling overhead.

> **Key insight:** wrapping something in `async` is not what creates concurrency — yielding control at genuine I/O wait points is.

---

## The Silent-Serialization Trap: Blocking Calls Inside Async Functions

The single most common and most dangerous asyncio bug in ops tooling:

- **Looks correct** — uses `async def`, uses `await`, calls `asyncio.gather`.
- **Actually** — runs fully serialized, with no error and no exception.
- **Symptom** — mysteriously poor performance, easy to misattribute to network conditions rather than the actual bug.

```python
import asyncio
import requests  # SYNCHRONOUS library — this is the bug

async def check_host_health(host: str) -> bool:
    # Looks async (it's inside an async def, called via await elsewhere) but
    # requests.get() is a BLOCKING synchronous call — it does NOT yield control
    # back to the event loop while waiting for the response. The entire event
    # loop thread is frozen for the full duration of this one HTTP request.
    response = requests.get(f"http://{host}:8080/healthz", timeout=2)
    return response.status_code == 200

async def main():
    hosts = [f"host{i}.internal" for i in range(500)]
    # This LOOKS concurrent — asyncio.gather is the right call — but because
    # check_host_health never actually awaits anything yieldable, each of the
    # 500 calls runs to completion, one at a time, before the next one starts.
    # Total time ends up being approximately 500 * (single request latency),
    # IDENTICAL to a naive synchronous for-loop, despite the async-looking code.
    results = await asyncio.gather(*(check_host_health(h) for h in hosts))

asyncio.run(main())
```

**Why this is so easy to miss in practice:**

- **No signal** — the script doesn't crash, doesn't warn, doesn't raise any exception about misuse; `requests.get()` works perfectly fine called from inside an `async def`.
- **No detection by default** — only asyncio debug mode (`asyncio.run(main(), debug=True)` or `PYTHONASYNCIODEBUG=1`) logs steps that block the loop longer than 100 ms.
- **Correct output** — results are entirely correct, just roughly as slow as if `asyncio` had never been used.
- **Plausible benchmark** — "500 hosts took 125 seconds, about what I'd expect for sequential 250ms-average requests" hides the bug unless compared against the theoretical concurrent-case lower bound.

**The fix:** replace the blocking library call with its async-native equivalent — `aiohttp` or `httpx`'s async client for HTTP, `asyncssh` for SSH, `asyncpg` for Postgres — anything that genuinely `await`s on an underlying non-blocking socket operation rather than blocking the calling thread:

```python
import asyncio
import aiohttp

async def check_host_health(session: aiohttp.ClientSession, host: str) -> bool:
    timeout = aiohttp.ClientTimeout(total=2)
    async with session.get(f"http://{host}:8080/healthz", timeout=timeout) as response:
        return response.status == 200

async def main():
    hosts = [f"host{i}.internal" for i in range(500)]
    async with aiohttp.ClientSession() as session:
        results = await asyncio.gather(*(check_host_health(session, h) for h in hosts))
```

With the fix, requests are genuinely in flight concurrently, up to the connector's limit (100 connections by default), so 500 hosts take about five request latencies instead of the sum of all 500.

**Gotcha, the escape hatch for when a truly blocking call is unavoidable:** sometimes the only library for a protocol is synchronous, with no async alternative.

- **`asyncio.to_thread(blocking_fn, *args)`** (Python 3.9+) — runs the blocking call in a separate thread pool; the event loop keeps servicing other coroutines while that one thread blocks.
- **Rule** — the correct way to wrap an unavoidable blocking call, rather than calling it directly inside a coroutine.

---

## Bounded Concurrency: `asyncio.gather` + a Semaphore

`asyncio.gather` with no limit launches every coroutine essentially at once.

- **Fine** — 500 lightweight health checks.
- **Actively harmful** — tasks opening a real resource each (an SSH connection, a database connection) against thousands of hosts: unbounded concurrency can exhaust local file descriptors or overwhelm target systems, exactly like the unbounded `&` + `wait` pattern Tier 1 warns against for Bash (`scripting-automation.md`'s Parallel Execution gotcha).
- **Need** — `asyncio`'s own equivalent of `xargs -P N`:

```python
import asyncio

async def check_host_bounded(semaphore: asyncio.Semaphore, host: str) -> tuple[str, bool]:
    async with semaphore:  # only N coroutines can be inside this block at once
        proc = await asyncio.create_subprocess_exec(
            "ssh", host, "systemctl", "is-active", "myapp",
            stdout=asyncio.subprocess.DEVNULL,
        )
        await proc.wait()
        return host, proc.returncode == 0

async def main():
    hosts = [f"host{i}.internal" for i in range(2000)]
    semaphore = asyncio.Semaphore(50)  # the asyncio equivalent of xargs -P 50
    results = await asyncio.gather(*(check_host_bounded(semaphore, h) for h in hosts))
```

**Why this matters:** without the semaphore, `asyncio.gather` against 2000 hosts attempts 2000 concurrent SSH subprocess invocations essentially simultaneously.

- **What runs out first** — on a typical workstation/CI runner, available file descriptors or local ephemeral ports, long before anything on the remote side.
- **Misleading symptom** — a wave of spurious connection failures that look like target-host problems but are a local resource-exhaustion artifact of unbounded concurrency.
- **Fix** — `asyncio.Semaphore(N)` caps in-flight work to a sane number, exactly the way `xargs -P N` does for shelled-out parallelism.

---

## Worked Example: Diagnosing a "Concurrent" Script That's Actually Serialized

**Scenario:** An SRE writes a fleet health-check tool against 300 hosts, structured correctly with `async def`/`asyncio.gather`, and benchmarks it at 74 seconds — almost identical to a synchronous baseline measured at 81 seconds, despite expecting something closer to 1.5 seconds (300 checks of ~250ms, 50 at a time) if concurrency were actually working.

**Diagnostic walkthrough:**
1. Confirm the expectation: with 300 hosts, average check latency ~250ms, and genuinely concurrent execution bounded by a semaphore of say 50, expected wall-clock time is roughly `(300/50) * 250ms` ≈ 1.5 seconds plus overhead — nowhere near 74 seconds.
2. 74 seconds ÷ 300 hosts ≈ 247ms per host — almost exactly the single-check latency, strongly suggesting each check is running to completion before the next starts, i.e., fully serialized despite the `async`/`await` syntax being present.
3. Inspect the coroutine body: the health check function calls `requests.get()` (imported at the top of the file, used because it was the library the engineer already knew) instead of an async HTTP client — this is the blocking-call-inside-async-function bug described above.
4. Fix: swap to `aiohttp`, wrap the session in `async with`, re-benchmark.
5. Post-fix measurement: ~2.1 seconds total for all 300 hosts — matching the theoretical expectation, confirming the diagnosis.

**Why this matters:** the diagnostic signature — total time ≈ (number of items) × (single-item latency) — is the fastest practical test for "is this actually concurrent".

- **When to check** — first, whenever an async script's performance looks suspiciously close to its synchronous equivalent.
- **Anti-pattern** — reaching straight for network/infrastructure explanations before checking for this extremely common bug wastes investigation time on the wrong layer.
