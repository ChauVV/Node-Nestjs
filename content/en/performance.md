## Goals

- Work through the loop **measure → find the bottleneck → fix → measure again**, instead of optimizing by gut feeling.
- Capture and read CPU profiles and flame graphs with `--cpu-prof`, Chrome DevTools, clinic.js and 0x.
- Monitor the event loop from inside your code with `perf_hooks`: `monitorEventLoopDelay`, `eventLoopUtilization`, GC.
- Find memory leaks with heap snapshots, and recognize the four classic leak sources: global caches, listeners, timers, closures.
- Load test with autocannon and avoid the common benchmarking mistakes.

## Concepts

The Node internals lesson explained the V8 heap and GC, and the Event loop lesson covered blocking the loop and splitting up work. This lesson is the hands-on part: using tools to find **exactly** where things are slow or where memory leaks, instead of guessing.

### Measure first, guess later

Start with a measurable goal (for example p99 under 300ms at 500 req/s), then let the symptom pick the tool:

| Symptom | Common cause | Tool |
|---|---|---|
| One core at 100% CPU, latency grows with load | A hot path in JS: serialization, regex, cloning, big loops | `--cpu-prof`, flame graph |
| Low CPU but high latency | Waiting on I/O: slow queries, an exhausted DB pool, thread pool starvation, a slow external service | Tracing (Logging, metrics and tracing lesson), pool metrics |
| High p99 event loop delay, periodic stalls | Long synchronous code, GC pauses | `monitorEventLoopDelay`, `--cpu-prof`, `--trace-gc` |
| Heap keeps growing, never returns to its old level after GC | Memory leak | Heap snapshots, comparing several snapshots |
| RSS grows but `heapUsed` is stable | Buffers, native memory | `process.memoryUsage()` (Buffer lesson) |

For Node, **ELU** (event loop utilization, the fraction of time the loop is busy) reflects saturation better than CPU%, because CPU% also counts GC threads and the thread pool. An ELU near 100% means the process is maxed out: more load only lengthens the queue and raises latency.

### CPU profiles and flame graphs

- `node --cpu-prof app.mjs`: V8 samples the call stack (every 1000µs by default, changed with `--cpu-prof-interval`) and writes a `.cpuprofile` file **when the process exits**. `--cpu-prof-dir` picks the output folder. A process killed by a signal with no handler doesn't get to write the file.
- Open the `.cpuprofile` in Chrome DevTools (Performance tab, drag the file in), VS Code, or speedscope.
- Live profiling: `node --inspect app.mjs`, open `chrome://inspect` → "Open dedicated DevTools for Node" → the Performance or Memory tab. On Linux you can enable the inspector on a running process with `kill -USR1 <pid>`. The inspector allows running arbitrary code, so bind it only to `127.0.0.1` (the default), and **never** use `--inspect=0.0.0.0` in production.
- **Reading a flame graph**: the vertical axis is the call stack, and a block on top is called by the block below it. **Width is the amount of CPU time**. Look for **wide blocks at the top** (large self time): that's where CPU is really being spent. Aggregated flame graphs (0x, speedscope's "left heavy" mode) have a horizontal axis that is merged and sorted, not time. In a DevTools flame chart, the horizontal axis is time.
- Time spent in native (C++) code often doesn't show up as its own function but is counted as self time of the JS function that called it. A large `(garbage collector)` block is a sign of allocating too many objects.
- **clinic.js**: `clinic doctor` gives a first diagnosis (CPU, event loop, GC or I/O), `clinic flame` draws flame graphs, `clinic bubbleprof` covers async latency, `clinic heapprofiler` covers memory. **0x** (`npx 0x app.mjs`) produces an HTML flame graph. Both tools have seen little maintenance recently, so check that they work with your Node version. `--cpu-prof` plus DevTools always works.
- Profile under production-like conditions: `NODE_ENV=production`, realistically sized data, the same build (with source maps enabled so function names are readable).

### Measuring in code with perf_hooks

- `performance.now()`, `performance.mark()`/`measure()` and `PerformanceObserver` to time a section of code. `performance.timerify(fn)` wraps a function to record the duration of every call automatically.
- `monitorEventLoopDelay({ resolution: 10 })` returns a histogram in **nanoseconds**: `percentile(99)`, `max`, `mean`, `reset()`. The histogram records the real interval between checks scheduled `resolution` ms apart, so even an idle loop reports roughly `resolution`. Only the part above that baseline is actual delay.
- `performance.eventLoopUtilization()` returns `{ idle, active, utilization }`. Pass in the previous result to get the delta between two measurements.
- A `PerformanceObserver` with `entryTypes: ['gc']` reports every GC: the kind (minor, major...) is in `entry.detail.kind`, and `entry.duration` is the pause time.
- These numbers should be pushed into metrics (the Prometheus client already provides `nodejs_eventloop_lag_p99_seconds` and `nodejs_gc_duration_seconds`) and alerted on, as in the Logging, metrics and tracing lesson.

### Memory leaks: symptoms and sources

A leak is an object that is **no longer needed** but still **has a reference path** from a root (a global variable, a module, a live closure, a timer, a socket), so GC can't reclaim it. Symptoms: the heap's floor after each major GC (the sawtooth graph) rises hour by hour, GC runs more often and longer, latency goes up, and it all ends in `heap out of memory` or OOMKilled (Node internals lesson).

Not a leak: the heap rising and then flattening out (caches are full, JIT is warm), or RSS not being returned to the OS right after load drops.

The four classic leak sources:

1. **Unbounded global caches**: `const cache = new Map()` at module level, keyed by user, request or URL. Fix: an LRU with `max` and a TTL (`lru-cache`), or move it to Redis. If the key is an object with its own lifetime, use a `WeakMap`.
2. **Listeners that are never removed**: each request calls `emitter.on(...)` on a long-lived emitter (a config bus, a socket, `process`), and the listener's closure holds the whole request. The `MaxListenersExceededWarning` is an important clue, so don't turn it off (EventEmitter lesson).
3. **Timers that are never cleared**: a `setInterval` created per request or connection without a `clearInterval` when done. A running timer is a root, holding its closure and everything the closure references.
4. **Closures holding more than you think**: a closure keeps the outer variables it uses, such as the whole `req` or a large buffer just to read one field. V8 also shares one context among all closures created in the same scope, so if one closure uses a big variable, the others hold it too. Extract the exact value you need before creating a long-lived closure.

Others include: never-settling Promises collected in an array, unbounded in-memory queues, and large data placed in an `AsyncLocalStorage` store.

### Heap snapshots and how to find a leak

- Taking a snapshot: the DevTools Memory tab (via `--inspect`), `v8.writeHeapSnapshot()` in code, `node --heapsnapshot-signal=SIGUSR2 app.mjs` followed by `kill -USR2 <pid>`, or `--heapsnapshot-near-heap-limit` (Node internals lesson).
- Taking a snapshot **pauses the process** (several seconds for a large heap) and needs extra memory about the size of the heap. In production, take the instance out of the load balancer first and leave enough memory headroom, or it will get OOMKilled midway.
- **Shallow size** is the size of the object itself. **Retained size** is how much memory would be freed if the object were collected, i.e. everything that only it holds. Leaks usually show up as objects with an abnormally large retained size.
- The **three-snapshot** technique: run load for a while to warm up → snapshot 1 → run load → snapshot 2 → run load → snapshot 3. On snapshot 3, pick the filter "Objects allocated between Snapshot 1 and Snapshot 2": objects created in that window that are still alive at snapshot 3 are almost certainly leaks. Alternatively use the **Comparison** view and sort by `# Delta`/`Size Delta`.
- Select a suspicious object and read the **Retainers** pane: the reference chain from that object up to a root tells you **who is holding it**.
- `--heap-prof` is a sampling heap profiler: it writes a `.heapprofile` on exit and shows **which functions allocate the most**, which suits GC-pressure problems. A heap snapshot answers a different question: **who is holding** the memory.

### Load testing and benchmarking

- **autocannon**: `npx autocannon -c 100 -d 30 http://localhost:3000/contracts` (100 connections for 30 seconds). The results include latency percentiles (2.5%, 50%, 97.5%, 99%), req/s, and the number of errors or non-2xx responses. `-p` enables pipelining, `-R` caps the request rate.
- autocannon (like most tools driven by `-c`) is a **closed model**: each connection waits for a response before sending the next request. When the server slows down, the tool slows down too, so the measured latency looks better than reality (**coordinated omission**). To simulate real traffic, where users don't wait for each other, use a fixed rate: k6 with `constant-arrival-rate`, or wrk2.
- Benchmarking mistakes:
  - Running the load generator **on the same machine** as the server, so both fight over CPU.
  - No **warm-up**: for the first few seconds code still runs in the interpreter, not yet optimized by the JIT.
  - A microbenchmark that **doesn't use the result**: V8 may eliminate the code entirely (dead code elimination) and give you a pretty but meaningless number.
  - Looking only at the average and running only once. Look at p99 and the variation across several runs.
  - Unrealistic data: tiny payloads, a cache that always hits, an almost empty DB.
  - Measuring with `--inspect` enabled, pretty-printed logs, or `NODE_ENV=development`.
  - A laptop throttling its clock when hot or on battery.
- For microbenchmarking a single function, use a library with warm-up and statistics such as `tinybench` or `mitata`, rather than a hand-written `for` loop wrapped in `Date.now()`.

### What to optimize once you've found it

- Do less work first, optimize code second: cache results, precompute at startup, paginate, select only the columns you need.
- JSON on a hot path: schema-based serialization (`fast-json-stringify`, Fastify response schemas) is faster than `JSON.stringify` for large objects.
- Reduce allocation in hot loops: drop unnecessary `structuredClone` or object spreads, and don't build a new regex on every call.
- Reuse connections: keep-alive for HTTP clients (undici's `Agent`), connection pools for the DB.
- CPU-heavy work that can't be reduced goes to `worker_threads` or a job queue (worker_threads lesson, BullMQ lesson). Add instances only once the code is reasonable.

## Examples

A slow search endpoint, with ELU and event loop delay monitoring:

```js
// slow.mjs — run: node --cpu-prof --cpu-prof-dir=./prof slow.mjs
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const contracts = Array.from({ length: 5_000 }, (_, i) => ({
  id: i,
  title: `Contract no. ${i}`,
  clauses: Array.from({ length: 20 }, (_, j) =>
    j === 7 && i % 50 === 0 ? `Clause ${j}: indemnification for damages` : `Clause ${j}: general terms`,
  ),
}));

function search(q) {
  const copy = structuredClone(contracts); // "to be safe": clone all the data on every request
  const re = new RegExp(q, 'i'); // a regex from user input: also a ReDoS hole (Security lesson)
  return copy
    .filter((c) => re.test(c.clauses.join(' '))) // join 20 strings per contract, on every request
    .slice(0, 20)
    .map(({ id, title }) => ({ id, title }));
}

http
  .createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(search(q)));
  })
  .listen(3000);

const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
let last = performance.eventLoopUtilization();
setInterval(() => {
  const { utilization } = performance.eventLoopUtilization(last); // delta since the previous measurement
  last = performance.eventLoopUtilization();
  const ms = (ns) => (ns / 1e6).toFixed(0);
  console.log(`ELU ${(utilization * 100).toFixed(0)}% | delay p50 ${ms(eld.percentile(50))}ms p99 ${ms(eld.percentile(99))}ms max ${ms(eld.max)}ms`);
  eld.reset();
}, 2_000).unref();

process.on('SIGINT', () => process.exit(0)); // exit "normally" so --cpu-prof gets to write the file
```

In another terminal, generate load, then press Ctrl+C on the server:

```bash
npx autocannon -c 20 -d 10 "http://localhost:3000/contracts?q=indemnification"
```

Reference results on one laptop with 20 connections: about 18 req/s, p99 around 1.5 seconds, and the log shows `ELU 100% | delay p50 1134ms`. Event loop delay exceeds 1 second because 20 requests arriving together are processed back to back in a single poll phase, about 55ms each. Open the file in `./prof` with DevTools: almost all the time is in `search` (large self time, because the native part of `structuredClone` is attributed to it) and in the `filter` callback (`join` + regex), plus a few percent of `(garbage collector)`. The fix:

```js
// Precompute once at startup: no cloning, no join per request, no dynamic regex
const index = contracts.map((c) => ({ id: c.id, title: c.title, text: c.clauses.join(' ').toLowerCase() }));

function search(q) {
  const needle = q.toLowerCase();
  const result = [];
  for (const c of index) {
    if (c.text.includes(needle)) result.push({ id: c.id, title: c.title });
    if (result.length === 20) break; // stop once we have enough, don't scan the whole array
  }
  return result;
}
```

Under the same conditions, the fixed version reaches over 600 req/s with p99 around 130ms. At this point the load generator running on the same machine has itself become the bottleneck, exactly one of the benchmarking mistakes listed above. To find out how much more the server can take, run the load generator on another machine.

A server leaking in all three ways: a global Map, listeners and timers:

```js
// leak.mjs — run: node leak.mjs ; load: npx autocannon -c 20 -d 60 http://localhost:3000/contracts/42
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import v8 from 'node:v8';

const configBus = new EventEmitter();
configBus.setMaxListeners(0); // "silence the annoying warning" → also hides the leak signal
const recentRequests = new Map(); // "keep them around for debugging"

http
  .createServer((req, res) => {
    if (req.url === '/debug/heap-snapshot') {
      // Synchronous: pauses the process for seconds, needs extra RAM about the heap size. Never expose this to the internet.
      return res.end(`${v8.writeHeapSnapshot()}\n`);
    }
    const ctx = { requestId: randomUUID(), headers: req.headers, startedAt: Date.now(),
      lines: Array.from({ length: 500 }, (_, i) => ({ no: i })) }; // simulates a parsed body

    // Leak 1: an unbounded global Map whose keys never repeat
    recentRequests.set(ctx.requestId, ctx);

    // Leak 2: each request adds a listener to an immortal emitter; the closure holds ctx
    configBus.on('reload', () => console.log('reload', ctx.requestId));

    // Leak 3: a timer that is never cleared; the closure holds ctx
    setInterval(() => {
      if (Date.now() - ctx.startedAt > 3_600_000) console.log('expired', ctx.requestId);
    }, 60_000);

    res.end('ok');
  })
  .listen(3000);

setInterval(() => {
  const mb = (n) => (n / 2 ** 20).toFixed(0);
  const { heapUsed, rss } = process.memoryUsage();
  console.log(`heapUsed ${mb(heapUsed)}MB rss ${mb(rss)}MB map=${recentRequests.size} listeners=${configBus.listenerCount('reload')}`);
}, 5_000).unref();
```

After only about 5000 requests, `heapUsed` is past 100MB and never comes back down, while `map` and `listeners` grow exactly with the request count. Steps to find the culprit:

1. Generate load for 10 seconds, then call `curl localhost:3000/debug/heap-snapshot` to get snapshot 1. Repeat twice more to get snapshots 2 and 3.
2. Open any DevTools → Memory tab → Load all three `.heapsnapshot` files.
3. Select snapshot 3, apply the filter "Objects allocated between Snapshot 1 and Snapshot 2", and sort by Retained Size. You'll see thousands of `Object`s with a `requestId` field, plus `Timeout` and `(closure)` entries.
4. Click a `ctx` and read the Retainers pane: one branch goes through the `Map`'s `table` to `recentRequests`, one goes through a closure's `context` to `configBus`'s `_events.reload`, and one goes through a `Timeout` in the timer list.

The fix: bound the cache, and remove everything registered per request when the request ends:

```js
import { LRUCache } from 'lru-cache'; // npm i lru-cache

const recentRequests = new LRUCache({ max: 1_000, ttl: 60_000 }); // capped and expiring

// inside the handler:
const onReload = () => console.log('reload', ctx.requestId);
configBus.on('reload', onReload);
const timer = setInterval(checkExpired, 60_000);
res.on('close', () => {
  configBus.off('reload', onReload); // the listener lives exactly as long as the request
  clearInterval(timer);
});
```

Watching GC from inside the process, useful when you suspect GC behind latency spikes:

```js
// gc-watch.mjs — run: node gc-watch.mjs
import { PerformanceObserver, constants } from 'node:perf_hooks';

const KIND = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (e.duration > 2) console.log(`GC ${KIND[e.detail.kind]} ${e.duration.toFixed(1)}ms`);
  }
}).observe({ entryTypes: ['gc'] });

const index = [];
for (let i = 0; i < 3_000_000; i++) index.push({ docId: i, token: 'clause ' + i }); // retained → promoted to old space
// GC minor 3.3ms ... GC minor 14.1ms ... GC major 34.8ms
```

## Common mistakes

- **Optimizing before measuring.** Rewriting a function to be "faster" while 90% of the time is spent in a query missing an index.
- **Looking only at CPU% and average latency.** The event loop can stall for 500ms at a time while average CPU stays low. Track ELU, p99 event loop delay and p99 latency.
- **Taking a heap snapshot in production without preparation.** The process pauses for seconds, health checks fail, or it gets OOMKilled because the snapshot needs extra RAM.
- **Silencing `MaxListenersExceededWarning` with `setMaxListeners(0)`** instead of finding where a listener isn't removed.
- **Mistaking heap growth for a leak.** A heap that rises and then flattens out is normal. A leak is when the post-GC floor keeps rising with time and load.
- **Calling `global.gc()` or restarting periodically to "cure" a leak.** That only postpones it; the leak is still there and latency gets worse.
- **Enabling `--inspect` on a public interface** or leaving the inspector open in production. Anyone who can connect can run arbitrary code.
- **Benchmarking on a laptop with the load generator on the same machine, no warm-up, a single run**, and then using that number to compare frameworks.

## Interview questions

**1. An API's p99 latency spikes under high load and one CPU core hits 100%. How do you investigate?**

> Hint: One core at 100% means the main thread is busy with JS. Confirm with ELU and event loop delay. Reproduce in staging with autocannon and realistic data, capture `--cpu-prof` (or `--inspect` + DevTools), and look for the wide blocks at the top of the flame graph: serializing big JSON, regex, cloning, `*Sync` functions, N² loops. Fix by doing less work (caching, precomputing, pagination), reducing allocation, and moving CPU work to worker threads or a queue. Measure again under the same conditions to confirm.

**2. How do you tell a memory leak from normal heap growth? How do you find a leak in production?**

> Hint: Look at the heap's post-major-GC floor over time (the `heapUsed` metric, `nodejs_heap_size_used_bytes`): flat is normal, ever-rising is a leak. Reproduce in staging if you can. In production: take one instance out of the load balancer, make sure there is memory headroom, take several snapshots (`--heapsnapshot-signal` or an internal endpoint), use the three-snapshot technique or Comparison, and read Retainers to find the root holding the objects. `--heapsnapshot-near-heap-limit` helps capture a snapshot right before a crash.

**3. List the common sources of memory leaks in Node.**

> Hint: Unbounded global caches/Maps; listeners added per request and never removed (signaled by `MaxListenersExceededWarning`); timers/`setInterval` never cleared; closures holding large objects (a whole `req`, buffers) stored somewhere long-lived, plus V8 sharing one context among closures in the same scope; Promises that never settle; unbounded in-memory queues; large data in `AsyncLocalStorage`. Fixes: an LRU with a cap and TTL, `WeakMap`, removing listeners/timers on `close`, moving state to Redis.

**4. How do you measure the "health" of the event loop? Why is ELU better than CPU%?**

> Hint: `monitorEventLoopDelay` gives a delay histogram (nanoseconds, noting the baseline is about `resolution`); look at p99 and max. `performance.eventLoopUtilization()` gives the fraction of time the loop is busy. Push both into metrics and alert on them. A process's CPU% includes GC threads, the thread pool and native code, so it can be high while the loop is idle or vice versa. ELU measures the main thread directly, which every request has to pass through.

**5. How do you read a flame graph? What do you look for?**

> Hint: The vertical axis is the stack; a block on top is called by the one below. Width is proportional to CPU time (number of samples). Look for wide blocks at the top (large self time) and wide "plateaus". In an aggregated flame graph the horizontal axis is not time; in a DevTools flame chart it is. Remember that native code is attributed to the JS function that called it, and a large `(garbage collector)` means too much allocation.

**6. Where do benchmarks usually go wrong? What is coordinated omission?**

> Hint: The load generator on the same machine, no JIT warm-up, dead code elimination in microbenchmarks, looking only at the average, a single run, unrealistic data, debug/pretty logging enabled, a throttled CPU. Coordinated omission: a closed-loop tool waits for a response before sending again, so when the server stalls the tool stops sending too, the requests that should have waited a long time are never recorded, and the measured latency looks better than reality. Use a tool with a fixed sending rate (k6 constant-arrival-rate, wrk2) to measure latency more accurately.

## Exercises

1. Run `slow.mjs` with `--cpu-prof`, open the profile in DevTools and point out the block taking the most time. Remove only the `structuredClone` and measure again, then apply the full fix. Record req/s, p99 and event loop delay after each step.
2. Run `leak.mjs`, go through the full three-snapshot procedure and write down the Retainers chain for each leak. Fix the leaks one at a time and confirm `heapUsed` stays flat under load.
3. Add ELU and p99 event loop delay metrics (a Gauge updated every 5 seconds) to your NestJS app, plus an alert when p99 exceeds 100ms for 5 minutes.
4. Write a microbenchmark comparing `JSON.stringify` with `fast-json-stringify` for a contract object with 50 clauses, using `tinybench`. Try removing the use of the result and observe how the numbers change.
5. Run `npx autocannon` twice against `slow.mjs`: once with `-c 50`, once with `-R 200` (a fixed rate). Compare p99 and explain the difference using coordinated omission.

## Further reading

- [Node.js: Profiling Node.js applications](https://nodejs.org/en/learn/getting-started/profiling)
- [Node.js: Using heap snapshots](https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot)
- [Node.js API: Performance measurement APIs (perf_hooks)](https://nodejs.org/api/perf_hooks.html)
- [Node.js CLI: --cpu-prof, --heap-prof, --heapsnapshot-signal](https://nodejs.org/api/cli.html#--cpu-prof)
- [Chrome DevTools: Record heap snapshots](https://developer.chrome.com/docs/devtools/memory-problems/heap-snapshots)
- [autocannon](https://github.com/mcollina/autocannon)
- [Brendan Gregg: Flame Graphs](https://www.brendangregg.com/flamegraphs.html)
