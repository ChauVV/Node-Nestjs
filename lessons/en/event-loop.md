## Goals

- Name the event loop phases correctly and know which phase each kind of callback runs in.
- Distinguish the `process.nextTick` queue from the Promise microtask queue, and know when each is drained.
- Explain why `setTimeout(0)` and `setImmediate` sometimes swap order and sometimes don't.
- Predict the exact output of the "console.log ordering" puzzles that interviewers love to ask.
- Detect and deal with an event loop that is blocked or "starved".

## Concepts

The **What is Node.js** lesson explained why an event loop is needed. This lesson goes into detail: the **order** in which callbacks run.

### The phases of one loop iteration

The event loop is implemented by libuv. Each iteration (tick) goes through the phases in a fixed order. Each phase has its own callback queue.

| Phase | What runs |
|---|---|
| **timers** | Callbacks of `setTimeout` and `setInterval` that are due. |
| **pending callbacks** | Some I/O callbacks deferred from the previous iteration, for example TCP errors such as `ECONNREFUSED`. |
| **idle, prepare** | Node internals, you don't use them directly. |
| **poll** | Fetches new I/O events and runs I/O callbacks (a file finished reading, a socket has data...). If there's nothing to do, the loop **blocks waiting** for I/O here. |
| **check** | Callbacks of `setImmediate`. |
| **close callbacks** | Close callbacks, for example `socket.on('close')` when a socket is `destroy()`ed. |

```text
   ┌──────────────► timers ─────────────┐
   │                                    ▼
close callbacks                  pending callbacks
   ▲                                    │
   │                                    ▼
 check ◄──────── poll ◄──────── idle, prepare
```

An important detail of **poll**: if the poll queue is empty, the loop waits for I/O, but only until the nearest timer is due. If a `setImmediate` is already pending, the loop **doesn't wait** and goes straight to check.

Timers only guarantee a **minimum delay**, not an exact one. `setTimeout(fn, 0)` is actually `setTimeout(fn, 1)`. If the main thread is busy, the timer will run late.

### Two "queue-jumping" queues: nextTick and microtasks

Besides the phases above, Node has two queues that are **not part of libuv**:

1. **nextTick queue**: callbacks of `process.nextTick`. This is Node's own queue.
2. **microtask queue**: callbacks of `Promise.then/catch/finally`, the code after an `await`, and `queueMicrotask`. This queue is managed by V8.

The rule to remember: **after every callback** (every timer, every immediate, every I/O callback), before running the next callback, Node drains these two queues in this order:

```text
drain the nextTick queue → drain the microtask queue → if the nextTick queue has work again, repeat
```

Both queues are drained **until empty**. If a callback in them adds new work to the queue, the new work runs right away too, without waiting for the next phase. This is the root cause of starvation bugs.

Since Node 11, microtasks are drained **between each** `setTimeout`/`setImmediate` callback, just like in browsers. Before Node 11, they were only drained between phases. Many old blog posts still describe the old behavior.

### Does setTimeout(0) or setImmediate run first?

- **In the main module**: **nondeterministic**. When the loop starts, if 1ms has already passed since `setTimeout` was called, the timer runs first. If not, the loop goes through poll and then on to check, so `setImmediate` runs first. The result depends on the machine's speed and its load at that moment.
- **Inside an I/O callback**: **always `setImmediate` first**. I/O callbacks run in the poll phase. The next phase is check, while timers have to wait for the next iteration.

## Examples

### Output-guessing puzzle

Guess the output before running it. The code is placed inside a `readFile` callback so that the order is fully deterministic.

```js
// puzzle.mjs — run: node puzzle.mjs
import { readFile } from 'node:fs';

readFile(import.meta.filename, () => {
  console.log('A');

  setTimeout(() => console.log('B'), 0);
  setImmediate(() => console.log('C'));

  Promise.resolve().then(() => {
    console.log('D');
    process.nextTick(() => console.log('E'));
  });

  process.nextTick(() => {
    console.log('F');
    Promise.resolve().then(() => console.log('G'));
  });

  (async () => {
    console.log('H');
    await null;
    console.log('I');
  })();

  console.log('J');
});
```

Answer: `A H J F D I G E C B`.

1. Synchronous code runs first: `A`. The body of an `async` function runs synchronously up to the first `await`: `H`. Then `J`.
2. At this point the nextTick queue holds `[F]`, and the microtask queue holds `[D, I]`.
3. Drain nextTick: print `F`, add `G` to the microtask queue, which is now `[D, I, G]`.
4. Drain microtasks: `D` (adds `E` to the nextTick queue), `I`, `G`.
5. The nextTick queue has work again, so it is drained again: `E`.
6. The I/O callback is done, and the loop moves on to the check phase: `C`. Only in the next iteration do we reach timers: `B`.

### setTimeout vs setImmediate in the main module

```js
// race.mjs — run it many times: for i in $(seq 1 20); do node race.mjs | head -1; done
setTimeout(() => console.log('timeout'), 0);
setImmediate(() => console.log('immediate'));
```

On a fast machine you'll mostly see `immediate`, and occasionally `timeout`. Add a 5ms busy loop at the end of the file (`const e = Date.now() + 5; while (Date.now() < e) {}`) and it's `timeout` every time, because the 1ms timer is already due before the loop starts.

### Starvation: recursive nextTick blocks even timers

```js
// starve.mjs
let n = 0;
setTimeout(() => console.log(`timeout ran at n = ${n}`), 0);

function spin() {
  if (++n < 1_000_000) process.nextTick(spin); // try changing this to setImmediate(spin)
}
spin();
```

With `process.nextTick`, the output is `timeout ran at n = 1000000`. The timer has to wait for a million callbacks. Switch to `setImmediate` and the timer runs after a few iterations (for example `n = 5`), because each newly added `setImmediate` runs in the **next** iteration.

### Splitting heavy work so it doesn't block the loop

Count the "indemnification" clauses in 3 million lines of contracts. A timer is set beforehand to measure how long the loop is blocked.

```js
// chunking.mjs — run: node chunking.mjs sync, then node chunking.mjs chunked
import { setImmediate as yieldToLoop } from 'node:timers/promises';

const clauses = Array.from({ length: 3_000_000 }, (_, i) =>
  i % 7 === 0 ? `Clause ${i}: indemnification for damages` : `Clause ${i}: general provisions`,
);

function countSync() {
  let n = 0;
  for (const c of clauses) if (c.includes('indemnification')) n++;
  return n;
}

async function countChunked(size = 100_000) {
  let n = 0;
  for (let i = 0; i < clauses.length; i += size) {
    const end = Math.min(i + size, clauses.length);
    for (let j = i; j < end; j++) if (clauses[j].includes('indemnification')) n++;
    await yieldToLoop(); // yield the event loop to other timers / I/O
  }
  return n;
}

const t0 = performance.now();
setTimeout(() => console.log(`setTimeout(0) had to wait ${(performance.now() - t0).toFixed(0)}ms`), 0);

const n = process.argv[2] === 'chunked' ? await countChunked() : countSync();
console.log(`${n} clauses, done after ${(performance.now() - t0).toFixed(0)}ms`);
```

Reference results: the `sync` version makes the timer wait about 125ms. The `chunked` version only makes the timer wait about 6ms, with nearly the same total time. In a server, those 125ms are 125ms during which every other request hangs.

## Common mistakes

- **Thinking `await` "yields to the event loop".** Awaiting an already-resolved value only adds one microtask. A `for` loop with `await Promise.resolve()` inside still blocks timers and I/O. To really yield, use `setImmediate` (the promise version in `node:timers/promises`).
- **Using `process.nextTick` recursively or inside a large loop.** The nextTick queue is drained until empty, so I/O gets starved. Only use `nextTick` when you need to run something "right after the current code", for example emitting an event after the constructor has returned.
- **Memorizing "nextTick always runs before Promises".** That's only true when both are registered within the same ordinary callback. At the **top level of an ESM file** (`.mjs`), the module code is itself running inside a microtask, so `Promise.then` runs **before** `process.nextTick`. In a CommonJS file (`.cjs`) it's the other way around. That's why the output puzzle above puts the code inside a `readFile` callback.
- **Trusting old pre-Node 11 blog posts** that say microtasks only run between phases. Since Node 11, they run after every callback.
- **Using `setTimeout` for precise measurement or scheduling.** A timer is a minimum threshold. If the loop is busy, the timer is late.

## Interview questions

**1. Name the phases of the Node.js event loop.**

> Hint: timers (setTimeout/setInterval) → pending callbacks (some deferred I/O errors) → idle/prepare (internal) → poll (fetch and run I/O callbacks, may block waiting for I/O) → check (setImmediate) → close callbacks (`'close'` of sockets/handles). On top of that there are the nextTick queue and the microtask queue, which are drained after every callback rather than being a phase. The loop exits when there are no more active handles or requests.

**2. Compare `process.nextTick`, `Promise.then`, `setImmediate` and `setTimeout(fn, 0)`.**

> Hint: nextTick and Promises are not part of libuv; they are drained right after the current callback: nextTick first, then microtasks, repeating until both are empty. `setImmediate` runs in the check phase, and `setTimeout(0)` (actually 1ms) runs in the timers phase of the next iteration. The names are misleading: `nextTick` runs more "immediately" than `setImmediate`. Also mention the top-level ESM case, where Promises run before nextTick.

**3. `setTimeout(fn, 0)` or `setImmediate(fn)`: which runs first?**

> Hint: In the main module it's nondeterministic, because it depends on whether 1ms has passed by the time the loop enters the timers phase. Inside an I/O callback, `setImmediate` always comes first, because the phase right after poll is check. So if you want to "run after the current I/O", use `setImmediate`.

**4. A production API occasionally has p99 latency spikes while average CPU isn't high. How do you investigate?**

> Hint: Suspect the event loop being blocked by a heavy piece of synchronous code, for example `JSON.parse` on a large payload, regex backtracking, `*Sync` functions, or a big loop. Measure with `monitorEventLoopDelay` and `performance.eventLoopUtilization()` from `node:perf_hooks`, and push them to metrics. Find hotspots with `--cpu-prof` or clinic.js. Fixes: split the work with `setImmediate`, limit input size, move CPU-bound work to `worker_threads` or a job queue (see the worker_threads lesson and the BullMQ lesson).

**5. Why is calling `process.nextTick` recursively more dangerous than recursive `setImmediate`?**

> Hint: The nextTick queue is drained until empty before the loop moves on, so recursive nextTick never hands control back to the poll phase. I/O and timers are starved indefinitely. A `setImmediate` registered during the check phase runs in the next iteration, so the loop still passes through timers and poll.

**6. When is it reasonable to use `process.nextTick`?**

> Hint: When an API needs to be consistently asynchronous, to avoid calling the callback synchronously sometimes and asynchronously other times (the "Zalgo" problem). Another example: emitting an error from a constructor after the user has had a chance to attach a listener. In modern application code, `queueMicrotask` or a Promise is usually enough.

## Exercises

1. Rewrite the output puzzle with the code at the top level of a `.mjs` file, then of a `.cjs` file. Record the differences and explain them.
2. Run `race.mjs` 50 times and count how many times `timeout` wins. Then put the code inside an `fs.readFile` callback and run it again.
3. Add to the previous lesson's `blocking.mjs` a `setInterval` every 10ms that records the actual delay compared to the expected one. Call `/slow` and observe. Then replace it with `monitorEventLoopDelay` and print the `p99`.
4. Modify `countChunked` to accept an `AbortSignal` and stop partway through when it is aborted.

## Further reading

- [Node.js: The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Understanding process.nextTick()](https://nodejs.org/en/learn/asynchronous-work/understanding-processnexttick)
- [Node.js: Understanding setImmediate()](https://nodejs.org/en/learn/asynchronous-work/understanding-setimmediate)
- [Node.js API: perf_hooks.monitorEventLoopDelay](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)
- [libuv: Design overview](https://docs.libuv.org/en/v1.x/design.html)
