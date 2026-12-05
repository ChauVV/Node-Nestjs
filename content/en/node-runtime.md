## Goals

- Understand what Node.js is made of: V8, libuv, the C++ bindings, and the standard library.
- Explain where the claim "Node is single-threaded" is right and where it is wrong.
- Know when to choose Node and when not to.

## Concepts

**Node.js is a runtime**, not a language or a framework. It lets you run JavaScript outside the browser. Node consists of the following parts:

| Component | Role |
|---|---|
| **V8** | Google's JavaScript engine. Compiles JS to machine code (JIT) and manages memory (GC). |
| **libuv** | A C library that provides the event loop, asynchronous I/O (network, files, timers), and a thread pool. |
| **C++ bindings** | The bridge between JS and libuv/the OS, for example `fs`, `crypto`, `zlib`. |
| **Standard library** | Modules such as `node:fs`, `node:http`, `node:stream`... written in JS and wrapping the bindings. |

### What does "single-threaded" mean?

**Your JavaScript code** runs on **a single thread** (the main thread). Only one piece of JS executes at any moment, so you don't get race conditions where two threads modify the same variable.

But **Node does not have just one thread**:

- **Network I/O** (sockets, HTTP): libuv uses the OS's asynchronous mechanisms (epoll on Linux, kqueue on macOS). No thread is spent per connection.
- **File I/O, DNS lookups, crypto, zlib**: run on **libuv's thread pool**, which has 4 threads by default (`UV_THREADPOOL_SIZE`).
- **V8** has its own additional threads for GC and compilation.

This model is called **non-blocking I/O**. The main thread hands I/O work to the OS or the thread pool and moves on to other work. When the I/O finishes, the callback is placed in a queue, and the **event loop** picks it up and runs it on the main thread.

```
 Request arrives ──► main thread (JS) ──► hand I/O to OS/libuv ──► keep handling other requests
                           ▲                                   │
                           └──────── event loop ◄── I/O done ──┘
```

### Important consequences

- Node is very strong at **I/O-bound** work: API servers, proxies, realtime, handling many concurrent connections. A single process can hold tens of thousands of connections.
- Node is weak at **CPU-bound** work if written naively. A heavy computation loop that runs for 2 seconds on the main thread will **block every other request** for those 2 seconds. How to handle it (Senior lesson): `worker_threads`, splitting out a service, or using a job queue.

## Examples

Save the following code as `blocking.mjs`, run `node blocking.mjs`, then open two tabs: one at `http://localhost:3000/slow`, and right after that the other at `http://localhost:3000/fast`.

```js
import http from 'node:http';

http
  .createServer((req, res) => {
    if (req.url === '/slow') {
      // Hog the main thread for 5 seconds (CPU-bound, synchronous)
      const end = Date.now() + 5000;
      while (Date.now() < end) {}
      return res.end('slow done\n');
    }
    res.end('fast\n');
  })
  .listen(3000, () => console.log('http://localhost:3000'));
```

You will see that `/fast` has to **wait** for `/slow` to finish. This is the most direct demonstration of "blocking the event loop".

Now change `/slow` to wait asynchronously:

```js
if (req.url === '/slow') {
  return setTimeout(() => res.end('slow done\n'), 5000); // does not block
}
```

This time `/fast` returns immediately. Both cases "take 5 seconds", but only the first one occupies the main thread.

See the thread pool in action:

```js
// pool.mjs — run: node pool.mjs, then UV_THREADPOOL_SIZE=2 node pool.mjs
import crypto from 'node:crypto';

const start = Date.now();
for (let i = 1; i <= 4; i++) {
  crypto.pbkdf2('secret', 'salt', 300_000, 64, 'sha512', () => {
    console.log(`hash ${i} done after ${Date.now() - start}ms`);
  });
}
```

With 4 threads, all 4 hashes finish at roughly the same time. With `UV_THREADPOOL_SIZE=2`, they finish in two batches, and the second batch takes twice as long.

## Common mistakes

- **Saying "Node is single-threaded, so it can't run things in parallel".** Only your JS runs on one thread. I/O still runs in parallel in the OS or the thread pool.
- **Using synchronous APIs in a request handler**, such as `fs.readFileSync` or `crypto.pbkdf2Sync`. Every call blocks the whole server. `*Sync` APIs should only be used at startup.
- **`JSON.parse` on a very large payload** is also CPU-bound work and blocks the event loop. Limit the body size.
- **Thinking `async` makes code run on another thread.** `async/await` is just syntax for working with Promises. A heavy loop inside an `async` function still blocks the main thread.

## Interview questions

**1. Is Node.js single-threaded or multi-threaded?**

> Hint: JS runs on a single main thread with an event loop. Underneath, libuv has a thread pool (4 by default) for file I/O, DNS, crypto, and zlib. Network I/O uses the OS's asynchronous mechanisms. V8 also has threads for GC. To run JS in parallel, use `worker_threads`, `cluster`, or multiple processes.

**2. Why can Node handle many concurrent connections with only one thread?**

> Hint: Non-blocking I/O. The thread doesn't sit waiting for I/O; it registers a callback and moves on to other work. Each connection costs very little memory, and you don't need a dedicated thread per connection as in the thread-per-request model.

**3. When should you not use Node?**

> Hint: When CPU-heavy computation makes up most of the workload (video processing, ML training, large numerical computation) and can't be split out into workers or a separate service. In that case, Go, Rust, or Python with native libraries may be a better fit.

**4. What is `UV_THREADPOOL_SIZE`, and when would you increase it?**

> Hint: The number of threads in libuv's pool, 4 by default, up to 1024. Increase it when the app does a lot of concurrent `fs`, `crypto.pbkdf2`, `dns.lookup`, or `zlib` work and the pool becomes the bottleneck. The variable must be set before the pool is first used, usually through an environment variable.

## Exercises

1. Run `blocking.mjs` and measure with `curl -w '%{time_total}\n' http://localhost:3000/fast` while `/slow` is in progress.
2. Run `pool.mjs` with `UV_THREADPOOL_SIZE` set to 1, 2, 4, and 8 in turn. Record the timings and explain the results.
3. Write a `/hash` endpoint that uses `crypto.pbkdf2Sync`, then rewrite it with `crypto.pbkdf2` (callback). Send 10 concurrent requests (for example `npx autocannon -c 10 -a 10 http://localhost:3000/hash`) and compare.

## Further reading

- [Node.js: The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
- [libuv design overview](https://docs.libuv.org/en/v1.x/design.html)
