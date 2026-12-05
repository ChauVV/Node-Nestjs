## Goals

- Recognize when the event loop is blocked by CPU-bound work, and why chunking the work or enlarging the thread pool doesn't solve it.
- Use `Worker`, `workerData`, `parentPort` and `MessageChannel` to run JavaScript in parallel.
- Understand the cost of moving data between threads: structured clone, `transferList`, `SharedArrayBuffer` and `Atomics`.
- Use a worker pool (Piscina) in NestJS correctly: pool size, queue limits, timeouts and task cancellation.
- Know when **not** to use workers.

## Concepts

The event loop in depth lesson chunked heavy work with `setImmediate` so the loop wouldn't freeze, but the total time still occupied a whole core. The Node internals lesson showed that libuv's thread pool only runs C++ code (`fs`, `crypto`, `zlib`), not your JS. To run **JavaScript** on multiple cores inside one process, you need `worker_threads`.

### What a worker is

Each worker is a **separate V8 isolate** with its own heap, globals, module cache and event loop, running on its own OS thread but inside the same process. The main thread and workers **don't share JS objects**. They communicate with messages, or through shared memory (`SharedArrayBuffer`).

- `workerData` is copied once when the worker is created. After that the two sides talk through `parentPort.postMessage()` and the `'message'` event. `MessageChannel` creates an extra pair of `MessagePort`s so two workers can talk to each other directly.
- An uncaught exception in a worker stops that worker and emits an `'error'` event on the main thread. The process stays alive, but if nobody listens for `'error'`, the main thread crashes.
- Inside a worker, `process.exit()` only stops that thread, `process.env` is a copy, and signals are not delivered.
- `resourceLimits: { maxOldGenerationSizeMb }` caps the worker's heap. Exceeding it stops only the worker, not the whole process.
- libuv's thread pool belongs to **the whole process**. All workers share the default 4 threads for asynchronous `fs`, `dns.lookup` and `crypto`.

### worker_threads, child_process or cluster

| | `worker_threads` | `child_process` / `cluster` |
|---|---|---|
| Unit | A thread in the same process | A separate process |
| Memory | Own heap, can share via `SharedArrayBuffer` | Fully isolated |
| Startup cost | Tens of ms or more, a few MB of RAM per worker | Higher: a whole new Node runtime |
| Communication | `postMessage`, transfer, shared memory | IPC (serialization), sockets, stdin/stdout |
| Used for | CPU work inside one service | Running other programs, scaling HTTP across cores (child_process and cluster lesson) |

### Moving data between threads

| Method | Cost | Notes |
|---|---|---|
| **Structured clone** (default) | Copies everything, proportional to size. Blocks the sender while serializing and the receiver while deserializing | Can't send functions. Class instances lose their prototype and become plain objects |
| **Transfer** (`postMessage(v, [buf])`) | Nearly zero: hands over ownership of the `ArrayBuffer`, no copy | The sender loses the data: `byteLength` becomes 0 |
| **`SharedArrayBuffer`** | No copy, both sides see the same memory | Race conditions. You must use `Atomics` to read, write and wait (`Atomics.wait`/`notify`) |

A `Buffer` trap: small `Buffer.from()` and `Buffer.allocUnsafe()` buffers take their memory from a **shared 8KB pool**. Cloning such a Buffer sends the whole pool, which may contain other data. Putting it in a `transferList` throws since Node 21. To transfer, allocate separately with `Buffer.alloc()` or `new Uint8Array()`.

### Worker pools

Creating a worker costs time and RAM, so don't create one per request. A **pool** keeps N workers ready plus a task queue. A production-ready pool must have:

- **A size** of about the number of cores minus one (`os.availableParallelism() - 1`) so the main thread still has room to run. In a container, configure it from the CPU limit rather than trusting the host machine's core count.
- **A queue limit**: when the queue is full, reject immediately (503) instead of letting latency and RAM grow without bound. Piscina's default `maxQueue` is `Infinity`, so set it yourself.
- **Timeouts and cancellation**: running JS can't stop itself. Cancelling a running task means terminating that worker and creating a new one. Piscina does this when an `AbortSignal` fires.
- **Closing the pool** when the app shuts down (`pool.destroy()`).

### When not to use workers

- **I/O-bound work** (DB queries, HTTP calls, reading files): it's already asynchronous, a worker only adds overhead.
- **Small tasks** (under a few ms): the cost of messaging and cloning outweighs the gain.
- **Native libraries that already have async versions**: `crypto.pbkdf2`, async `zlib`, `argon2`, `sharp` already run off the main thread.
- **Long jobs that need retries and must not be lost**: put them in a queue (BullMQ lesson). In-process workers die with the process on deploy.
- **Large results**: parsing 100MB of JSON in a worker and sending the object back makes the clone cost almost as much as `JSON.parse` itself. Workers only pay off when the result sent back is small.

## Examples

Compute the Levenshtein distance between two versions of a contract. The algorithm is O(n·m), pure CPU, with nothing to `await`. The same file acts as both main and worker:

```js
// diff-worker.mjs — run: node diff-worker.mjs main, then: node diff-worker.mjs worker
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';

export function editDistance(a, b) {
  let prev = new Uint32Array(b.length + 1).map((_, j) => j);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

if (!isMainThread) {
  // This part runs inside the worker: its own V8 isolate, its own event loop
  parentPort.postMessage(editDistance(workerData.a, workerData.b));
} else {
  const runInWorker = (a, b) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { a, b } });
      worker.once('message', resolve);
      worker.once('error', reject); // exception in the worker → 'error' event on the main thread
      worker.once('exit', (code) => code !== 0 && reject(new Error(`worker exit ${code}`)));
    });

  const v1 = 'Party A shall compensate for all damages incurred. '.repeat(250);
  const v2 = v1.replaceAll('compensate', 'indemnify');

  // Simulate "other requests" that need serving every 10ms, record the longest wait
  let ticks = 0, maxGap = 0, last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
  }, 10);

  const t0 = performance.now();
  const mode = process.argv[2] ?? 'main';
  const distance = mode === 'worker' ? await runInWorker(v1, v2) : editDistance(v1, v2);
  const ms = performance.now() - t0;
  await sleep(20); // give the timer a chance to run if the loop was just blocked
  clearInterval(timer);

  console.log(`${mode}: distance=${distance}, ${ms.toFixed(0)}ms, setInterval ran ${ticks} times, ` +
    `longest wait ${maxGap.toFixed(0)}ms`);
}
```

Sample results: the `main` version takes about 1–2 seconds depending on the machine, `setInterval` runs only twice and one wait lasts that entire time. The `worker` version takes about the same total time, but `setInterval` runs dozens of times and the longest wait is only tens of ms, mostly the synchronous cost of `new Worker()`. The work isn't faster, but **the main thread can still serve other requests**.

Clone versus transfer. The worker is written inline with `eval: true` (inline code runs as CommonJS):

```js
// transfer.mjs — run: node transfer.mjs
import { Worker } from 'node:worker_threads';

const worker = new Worker(
  `const { parentPort } = require('node:worker_threads');
   parentPort.on('message', (m) => parentPort.postMessage(m.byteLength));`,
  { eval: true },
);

function send(data, transferList) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    worker.once('message', (bytes) =>
      resolve(`${bytes / 2 ** 20}MB in ${(performance.now() - t0).toFixed(1)}ms`));
    worker.postMessage(data, transferList);
  });
}

const scan = new Uint8Array(256 * 2 ** 20); // e.g. 256MB of scanned contract images
console.log('clone   :', await send(scan));
console.log('transfer:', await send(scan, [scan.buffer]));
console.log('after transfer, scan.byteLength =', scan.byteLength); // 0: the main thread lost access

const small = Buffer.from('HD-2026-0042'); // lives in the shared 8KB pool
try {
  worker.postMessage(small, [small.buffer]);
} catch (err) {
  console.log('Cannot transfer a pooled buffer:', err.message); // Node 21+ throws
}
await worker.terminate();
```

Sample results: cloning 256MB takes from a few hundred ms to about 1 second depending on the machine, transferring takes under a few ms.

`SharedArrayBuffer`: 4 workers each increment one counter 5 million times:

```js
// atomics.mjs — run: node atomics.mjs
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const THREADS = 4;
const N = 5_000_000;

if (!isMainThread) {
  const { shared, atomic } = workerData;
  const counter = new Int32Array(shared); // the same memory as the main thread, no copy
  for (let i = 0; i < N; i++) {
    if (atomic) Atomics.add(counter, 0, 1);
    else counter[0]++; // read → add → write: three steps, another thread can slip in between
  }
} else {
  for (const atomic of [false, true]) {
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    await Promise.all(
      Array.from({ length: THREADS }, () =>
        new Promise((resolve, reject) =>
          new Worker(new URL(import.meta.url), { workerData: { shared, atomic } })
            .once('exit', resolve)
            .once('error', reject))),
    );
    const total = new Int32Array(shared)[0];
    console.log(`${atomic ? 'Atomics.add ' : 'counter[0]++'}: ${total} / ${THREADS * N}`);
  }
}
```

Result: `counter[0]++` gives a different number on every run, usually millions short (for example `15405490 / 20000000`). `Atomics.add` is always exactly `20000000`.

In NestJS, use an existing pool instead of writing your own (`npm i piscina`). The worker file only imports a pure function (`editDistance` from above, placed in `edit-distance.ts` with parameter types added):

```ts
// src/diff/diff.worker.ts — every thread in the pool runs this default export
import { editDistance } from './edit-distance.js'; // do NOT import Nest modules, the DB or config here

export default function ({ a, b }: { a: string; b: string }): number {
  return editDistance(a, b);
}
```

```ts
// src/diff/diff.service.ts
import { Injectable, OnModuleDestroy, RequestTimeoutException, ServiceUnavailableException } from '@nestjs/common';
import { availableParallelism } from 'node:os';
import { Piscina } from 'piscina';

const MAX_QUEUE = 100;

@Injectable()
export class DiffService implements OnModuleDestroy {
  private readonly pool = new Piscina({
    filename: new URL('./diff.worker.js', import.meta.url).href, // the built .js file, next to the service
    maxThreads: Number(process.env.DIFF_THREADS) || Math.max(1, availableParallelism() - 1),
    maxQueue: MAX_QUEUE, // the default is Infinity
    idleTimeout: 30_000, // close threads that have been idle for 30 seconds
  });

  async distance(a: string, b: string): Promise<number> {
    if (this.pool.queueSize >= MAX_QUEUE) {
      throw new ServiceUnavailableException('Server is busy, try again later'); // backpressure: reject early
    }
    try {
      return await this.pool.run({ a, b }, { signal: AbortSignal.timeout(5_000) });
    } catch (err) {
      // Cancelling a running task: Piscina terminates that thread and creates a new one
      if (err instanceof Error && err.name === 'AbortError') throw new RequestTimeoutException();
      throw err;
    }
  }

  onModuleDestroy() {
    return this.pool.destroy();
  }
}
```

The controller just does `await this.diff.distance(v1.text, v2.text)`. While the computation runs, the API's event loop stays free for other requests.

## Common mistakes

- **Creating a `new Worker()` per request.** Each one costs tens of ms and a few MB, and the thread count grows uncontrolled under load. Use a pool.
- **Not listening for `'error'` and `'exit'`.** When the worker crashes, the promise waiting for `'message'` hangs forever, or the main thread crashes because the `'error'` event has no listener.
- **An unbounded queue.** When load exceeds capacity, tasks queue forever: RAM grows, and latency grows until the client has long since timed out while the server is still computing.
- **Sending large data back and forth repeatedly**, thinking it's shared when every send is actually a copy. Send once, or transfer, or let the worker read the data from the source itself (file, DB).
- **Sending functions or class instances.** Functions cause a `DataCloneError`. Instances arrive as plain objects, without their methods.
- **A worker file that imports the whole app**: Nest modules, the DB pool, config. Every thread opens extra connections and starts slowly. A module with code that runs on import (for example the `if (!isMainThread)` branch in `diff-worker.mjs`) will also run in every worker of the pool.
- **A pool larger than the core count**, or sized from the host's core count inside a CPU-limited container. Threads fight over the CPU, total throughput doesn't rise, and latency does.

## Interview questions

**1. Node runs JS on one thread. Why is CPU-bound work dangerous, and what are the ways to handle it?**

> Hint: While a synchronous function runs, the event loop does nothing else: every request, timer and health check waits. Options: chunk the work with `setImmediate` (still one core, it only takes turns), `worker_threads` for short computations whose result is needed right away, a job queue (BullMQ) for long work that needs retries, a separate service (Go, Rust), or a native addon/WASM. Measure with `monitorEventLoopDelay` and `eventLoopUtilization` before choosing.

**2. Compare `worker_threads`, `child_process` and `cluster`.**

> Hint: A worker is a thread in the same process: faster to start, less RAM, can share memory through `SharedArrayBuffer`, communicates via `postMessage`. Use it for CPU work inside a service. `child_process` runs another program (ffmpeg, LibreOffice, a Python script), fully isolated. `cluster` forks several Node processes listening on one port to use multiple cores for HTTP. In Kubernetes you usually run more replicas instead of cluster.

**3. How does data travel between threads? What does each method cost?**

> Hint: The default is structured clone: copies everything, cost proportional to size, blocks both sides while serializing/deserializing, can't send functions, loses prototypes. Transfer hands over ownership of an `ArrayBuffer` almost for free, and the sender loses the data. `SharedArrayBuffer` lets both sides access the same memory, and needs `Atomics` to avoid races. Watch out for small Buffers taken from the shared pool: cloning sends the whole pool, transferring throws.

**4. Design an endpoint that compares two versions of a contract, where each comparison costs about 2 seconds of CPU.**

> Hint: If the client needs the result right away: a worker pool sized at cores minus one, a bounded queue that returns 503 with `Retry-After` when full, a timeout via `AbortSignal` to terminate workers that run too long, and closing the pool on shutdown. Monitor queue size and wait time. If the result can come later: put a job in BullMQ, return 202 with a job id, and let a separate worker process handle it and scale independently of the API. Cache results by the hash of the two texts.

**5. Can raising `UV_THREADPOOL_SIZE` replace worker threads?**

> Hint: No. libuv's thread pool only runs Node's C++ tasks (`fs`, `dns.lookup`, `crypto`, `zlib`), not JS. A heavy JS loop still blocks the event loop no matter how big the pool is. Conversely, worker threads run JS but still share the process-wide thread pool, so workers making lots of `fs` or `crypto` calls can still exhaust it.

## Exercises

1. Run `diff-worker.mjs` in both modes, then change `repeat(250)` to `repeat(10)`. With small input, does a worker still pay off? Explain using the worker startup cost.
2. Write a simple worker pool yourself without a library: N fixed workers, a bounded queue, a task id on each task to match results to promises, and recreating workers that die.
3. Measure clone and transfer at 1KB, 1MB and 100MB. Make a table and find the threshold where sending data to a worker starts to matter.
4. Add a `/health` endpoint to the NestJS app that has `DiffService`. Load the diff endpoint with `npx autocannon -c 20 -d 10` and measure the p99 of `/health` with the pool and with `editDistance` called directly on the main thread.

## Further reading

- [Node.js: Worker threads](https://nodejs.org/api/worker_threads.html)
- [Node.js: Don't block the event loop (or the worker pool)](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
- [MDN: SharedArrayBuffer](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer)
- [MDN: Atomics](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics)
- [Piscina](https://github.com/piscinajs/piscina)
- [libuv: Thread pool work scheduling](https://docs.libuv.org/en/v1.x/threadpool.html)
