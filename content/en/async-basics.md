## Goals

- Understand the three generations of asynchronous code in Node: callbacks, Promises, async/await. Know how to convert between them.
- Choose the right one of `Promise.all`, `allSettled`, `race`, `any` for each situation.
- Distinguish sequential from parallel execution, and know how to limit the number of concurrent tasks.
- Cancel tasks and set timeouts using `AbortController`/`AbortSignal`.

## Concepts

### Callbacks

Node's original APIs use the **error-first callback** convention: the first parameter is the error (`null` on success), and the following parameters are the result. Callbacks have three problems:

- **Callback hell**: every step that depends on the previous one adds another level of nesting.
- **Inversion of control**: you hand your function over to other code. That code might call it twice, or never.
- Errors must be checked manually at every level. An outer `try/catch` can't catch an error thrown inside a callback.

### Promises

A Promise is an object that represents **a value that will be available in the future**. It has three states: `pending`, `fulfilled`, `rejected`. Once settled (fulfilled or rejected), it never changes again, so the "called twice" problem is gone. `.then()` always returns a new Promise, which is what makes chaining possible. `.then` callbacks run in the **microtask queue**; see the Event loop lesson for details.

Most core modules already have Promise versions: `node:fs/promises`, `node:timers/promises`, `node:stream/promises`, `node:dns/promises`. For the remaining callback APIs, use `util.promisify`. For event-style APIs (waiting for a single occurrence), use `events.once(emitter, 'event')`.

### async/await

`async/await` is syntax for writing Promises as sequential code:

- An `async` function **always returns a Promise**. `return x` is equivalent to resolve(x), and `throw e` is equivalent to reject(e).
- `await` **suspends the current function**, not the thread. The event loop keeps handling other requests in the meantime.
- Top-level `await` is available in ESM.

### Sequential versus parallel

```js
// Sequential: total time = a + b. Only use when b needs the result of a.
const a = await ocr(doc);
const b = await classify(doc);

// Parallel: total time = max(a, b)
const [a2, b2] = await Promise.all([ocr(doc), classify(doc)]);
```

A Promise starts running **as soon as it is created**, not when it is `await`ed. `Promise.all` doesn't "start" anything, it just waits.

### The four combinators

| Function | Resolves when | Rejects when | Use for |
|---|---|---|---|
| `Promise.all` | All fulfilled (array of results, in order) | **Any one** rejects (fail-fast) | Steps that are all required |
| `Promise.allSettled` | All have settled, never rejects | Never | Batches where you need to report on each item |
| `Promise.race` | The **first to settle** is fulfilled | The first to settle is rejected | Old-style timeouts, taking the fastest response |
| `Promise.any` | The **first to fulfill** | All reject (`AggregateError`) | Calling several mirrors/providers and taking the first success |

An important note: when `Promise.all` rejects or `race` produces a result, **the remaining Promises keep running**. Promises have no cancellation mechanism. To really stop them you need an `AbortSignal`.

### AbortController and AbortSignal

This is the standard cancellation mechanism, shared between browsers and Node. `fetch`, `timers/promises`, `fs.readFile`, `stream.pipeline`, `events.once`, and many SDKs (OpenAI, Anthropic, AWS) accept a `signal`.

- `new AbortController()` creates a `controller`/`controller.signal` pair. Call `controller.abort(reason)` to cancel.
- `AbortSignal.timeout(ms)` creates a signal that aborts itself after `ms`, with a `TimeoutError` as the reason.
- `AbortSignal.any([s1, s2])` aborts when any of the signals aborts. For example: the user clicks cancel **or** the time limit is exceeded.
- Inside your own function: call `signal.throwIfAborted()` between steps, and pass `signal` down to every sub-API.

## Examples

Three styles of reading the same file:

```js
// styles.mjs — run: node styles.mjs
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const file = import.meta.filename; // read this very file

// 1. Error-first callback
fs.readFile(file, 'utf8', (err, text) => {
  if (err) return console.error('error:', err.message);
  console.log('callback:', text.length);
});

// 2. promisify a callback API
const readFileP = promisify(fs.readFile);
readFileP(file, 'utf8').then((text) => console.log('promisify:', text.length));

// 3. async/await with a built-in promise API
const text = await readFile(file, 'utf8');
console.log('await:', text.length);
```

Comparing the combinators, simulating a contract processing pipeline:

```js
// combinators.mjs
import { setTimeout as sleep } from 'node:timers/promises';

const ocr = () => sleep(300, 'ocr ok');
const classify = () => sleep(200, 'classify ok');
const failing = async () => {
  await sleep(100);
  throw new Error('virus scan failed');
};

console.time('sequential');
await ocr();
await classify();
console.timeEnd('sequential'); // ~500ms

console.time('parallel');
await Promise.all([ocr(), classify()]);
console.timeEnd('parallel'); // ~300ms

try {
  await Promise.all([ocr(), failing()]);
} catch (err) {
  console.log('all:', err.message); // rejects after ~100ms, ocr() keeps running
}

const results = await Promise.allSettled([ocr(), failing()]);
console.log(results.map((r) => r.status)); // [ 'fulfilled', 'rejected' ]

console.log(await Promise.race([ocr(), classify()])); // 'classify ok'

try {
  await Promise.any([failing(), failing()]);
} catch (err) {
  console.log(err.constructor.name, err.errors.length); // AggregateError 2
}
```

Timeouts and cancellation with `AbortSignal`:

```js
// abort.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function summarize(docId, { signal } = {}) {
  for (let page = 1; page <= 10; page++) {
    signal?.throwIfAborted(); // stop between steps if already aborted
    await sleep(50, undefined, { signal }); // simulate an LLM call for each page
  }
  return `summary of ${docId}`;
}

try {
  await summarize('HD-001', { signal: AbortSignal.timeout(120) });
} catch (err) {
  console.log(err.name, err.cause?.name); // AbortError TimeoutError
}

// Abort when the user cancels OR after 2 seconds
const userAc = new AbortController();
const signal = AbortSignal.any([userAc.signal, AbortSignal.timeout(2000)]);
console.log(await summarize('HD-002', { signal })); // summary of HD-002
```

Limiting the number of concurrent tasks, for example when calling a rate-limited OCR API. This is a worker pool pattern that needs no library:

```js
// limit.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++; // safe because JS runs on a single thread
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const docs = Array.from({ length: 10 }, (_, i) => `HD-${i + 1}`);
console.time('10 docs, limit 3');
await mapLimit(docs, 3, async (id) => {
  await sleep(100); // simulate an API call
  return id.toLowerCase();
});
console.timeEnd('10 docs, limit 3'); // ~400ms: 4 rounds × 100ms
```

In production, the `p-limit` library (`npm i p-limit`) does exactly this. When you need retries, persisted state, and execution across multiple processes, move to a job queue (see the Background jobs with BullMQ lesson).

## Common mistakes

- **`array.forEach(async (x) => { await ... })`.** `forEach` ignores the returned Promise, so the code after it runs before the work is done and errors become unhandled rejections. Use `for...of` if you need sequential, or `Promise.all(array.map(...))` if you need parallel.
- **`await` in a loop for independent tasks.** 100 files × 50ms = 5 seconds, whereas bounded parallelism takes only a few hundred ms.
- **Unbounded `Promise.all` over 10,000 items.** You'll open 10,000 DB/HTTP connections at once, exhausting the connection pool or hitting a rate limit. Use `mapLimit`/`p-limit`.
- **Assuming a `Promise.race` timeout cancels the task.** The task keeps running and still costs you LLM money. You have to pass a `signal`.
- **Forgetting `await`/`return`.** The function returns before the work is done, and errors escape the `try/catch`. Enable the `@typescript-eslint/no-floating-promises` rule.
- **Wrapping code that is already a Promise in `new Promise`** (the "explicit construction" anti-pattern). Only use `new Promise` to wrap callback/event APIs that don't have a Promise version yet.

## Interview questions

**1. Compare `Promise.all`, `allSettled`, `race`, and `any`. When `Promise.all` rejects, what happens to the other Promises?**

> Hint: `all` is fail-fast and rejects immediately with the first error. `allSettled` always resolves with an array of `{status, value|reason}`. `race` takes the first to settle, including a rejection. `any` takes the first fulfilled, and only rejects with `AggregateError` when all of them fail. When `all` rejects, the remaining Promises **keep running**: Promises can't be cancelled, their results are just discarded. Their later errors don't cause unhandled rejections because `all` has already attached handlers. To really stop them, pass a shared `AbortSignal` and abort in the `catch`.

**2. You need to process 5,000 PDF files through an OCR API limited to 10 concurrent requests. How do you design it?**

> Hint: Don't `Promise.all` all 5,000. Use a worker pool or `p-limit` with concurrency 10. Give each item a timeout (`AbortSignal.timeout`) and retry with exponential backoff for transient errors (429, 5xx). Use `allSettled` or collect errors per item so that one bad file doesn't fail the whole batch. If the job is long-running or has to survive restarts, put it in a queue (BullMQ) with persisted state, idempotency keys, and a dead-letter queue for items that fail repeatedly.

**3. How do you set a timeout on an async task and actually cancel it?**

> Hint: The old way is `Promise.race([task, sleep(ms).then(() => { throw ... })])`, but it only stops *waiting*; the task keeps running. The right way is to pass `AbortSignal.timeout(ms)` into the task. The task must pass the signal down to `fetch`/the SDK/the DB driver and call `throwIfAborted()` between steps. Combine it with user cancellation, or with `req` closing the connection, using `AbortSignal.any`. Tell the errors apart by `err.name`: `TimeoutError` or `AbortError`.

**4. How does `async/await` differ from Promises? What does an async function return when it `throw`s?**

> Hint: async/await is just syntax over Promises and doesn't create new threads. An async function always returns a Promise. A `throw` inside it becomes a rejection of that Promise. `await` on a non-Promise value still yields to the microtask queue. Advantages: you can use `try/catch`, loops, and async stack traces (V8 has zero-cost async stack traces). Disadvantage: it's easy to accidentally write sequentially what should run in parallel.

**5. When can't you use Promises and have to use callbacks or an EventEmitter instead?**

> Hint: A Promise settles only **once**. Sources that emit many values over time (WebSocket connections, data streams, file watchers, job progress) suit an EventEmitter or an async iterator (`for await...of`). For example: `events.on(emitter, 'data')`, or streams as async iterables. When you only need to wait for the first event, use `events.once`.

## Exercises

1. Rewrite a three-level nested callback snippet (read a config file, read a contract file, write a result file) using async/await with `node:fs/promises`.
2. Write a `withTimeout(fn, ms)` function that takes `fn(signal)`. It must truly cancel on timeout and distinguish a timeout error from an error thrown by `fn`.
3. Write `retry(fn, { retries, baseMs, signal })` with exponential backoff and jitter. Stop immediately when `signal` is aborted.
4. Add a `running` counter to `mapLimit` and use `assert` to verify it never exceeds `limit`.
5. Use `Promise.any` to call three simulated "mirrors" with random latency. When the first result arrives, abort the other two.

## Further reading

- [Node.js Learn: Discover Promises in Node.js](https://nodejs.org/en/learn/asynchronous-work/discover-promises-in-nodejs)
- [Node.js: util.promisify](https://nodejs.org/api/util.html#utilpromisifyoriginal)
- [Node.js: Timers Promises API](https://nodejs.org/api/timers.html#timers-promises-api)
- [Node.js: Class AbortController / AbortSignal](https://nodejs.org/api/globals.html#class-abortcontroller)
- [MDN: Promise](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)
