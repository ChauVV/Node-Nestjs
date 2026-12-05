## Goals

- Use `EventEmitter` correctly: `on`, `once`, `off`, `emit`, and understand that `emit` is **synchronous**.
- Know why the `'error'` event is special and can bring down the process.
- Read and understand the `MaxListenersExceededWarning` and fix the root cause instead of silencing the warning.
- Combine EventEmitter with `async/await`: `events.once`, `events.on`, `AbortSignal`, `captureRejections`.
- Know the limits of EventEmitter and when you need a message broker.

## Concepts

**EventEmitter** is a class in `node:events` that implements the publish/subscribe pattern **within a single process**. Many core APIs inherit from it: `http.Server`, `net.Socket`, every stream, `process`.

| Method | Meaning |
|---|---|
| `on(event, fn)` / `addListener` | Registers a listener that runs every time the event is emitted. |
| `once(event, fn)` | A listener that runs only once and then removes itself. |
| `off(event, fn)` / `removeListener` | Removes a listener. You must pass **the exact reference** of the function that was registered. |
| `emit(event, ...args)` | Calls the listeners one after another. Returns `true` if there were listeners. |
| `prependListener(event, fn)` | Registers a listener that runs before the other listeners. |
| `listenerCount(event)` | Counts the listeners, useful when debugging leaks. |

### emit is synchronous

`emit` calls each listener **immediately, in registration order**, on the same call stack. There is no queue, and the event loop is not involved. If a listener does heavy work, `emit` and the code that called it are blocked. If a listener throws, the error propagates back up to the `emit` call site, and the listeners after it **don't run**.

### The 'error' event

`'error'` is a special event name. If `'error'` is emitted and **there are no listeners**, the EventEmitter **throws** that error. With streams or sockets, this usually happens in an asynchronous callback, so no `try/catch` can catch it and the process crashes. The rule: every emitter that can fail (streams, sockets, library clients) must have an `'error'` listener.

`events.errorMonitor` lets you observe errors (for example to log them or send metrics) **without** counting as handling the error.

### The listener leak warning

By default, when an event has **more than 10 listeners**, Node prints a `MaxListenersExceededWarning`. This is a heuristic: in most apps, more than 10 listeners for the same event on the same object usually means the code **adds listeners in a loop or on every request without removing them**. Each listener holds a closure, and the closure holds the request, the response, buffers... so memory keeps growing.

- `emitter.setMaxListeners(n)`: changes the limit for one emitter. `0` or `Infinity` means unlimited.
- `EventEmitter.defaultMaxListeners`: changes the default limit for every emitter. You should very rarely use it.

Only raise the limit when you are **certain** the number of listeners is bounded and intentional.

### EventEmitter and async/await

- `events.once(emitter, name, { signal })` returns a Promise that resolves with the **array of arguments** of the first emit. The Promise rejects if the emitter emits `'error'` first, or when `signal` is aborted.
- `events.on(emitter, name, { signal })` returns an async iterator to use with `for await`. The loop ends when `signal` is aborted (throwing an `AbortError`) or when an `'error'` occurs.
- A listener that is an `async` function and throws produces an **unhandled rejection**, because `emit` doesn't wait for Promises. Enable `captureRejections: true` to have Node turn that rejection into an `'error'` event.

## Examples

### An emitter for a contract processing pipeline

```js
// ingest.mjs — run: node ingest.mjs
import { EventEmitter } from 'node:events';

class ContractIngestor extends EventEmitter {
  async ingest(doc) {
    this.emit('start', doc.id);
    for (const [i, page] of doc.pages.entries()) {
      if (!page.trim()) {
        this.emit('error', new Error(`Page ${i + 1} of ${doc.id} is empty`));
        return;
      }
      this.emit('page', { docId: doc.id, index: i, length: page.length });
    }
    this.emit('done', doc.id);
  }
}

const ingestor = new ContractIngestor();
ingestor.on('start', (id) => console.log(`starting ${id}`));
ingestor.on('page', (p) => console.log(`  page ${p.index + 1}: ${p.length} characters`));
ingestor.once('done', (id) => console.log(`done ${id}`));
ingestor.on('error', (err) => console.error(`error: ${err.message}`));

await ingestor.ingest({ id: 'HD-001', pages: ['Clause 1...', 'Clause 2...'] });
await ingestor.ingest({ id: 'HD-002', pages: ['Clause 1...', '  '] });
console.log('remaining done listeners:', ingestor.listenerCount('done')); // 0, because of once
```

Try deleting the `ingestor.on('error', ...)` line. The second ingest will throw the error `Page 2 of HD-002 is empty` out and stop the script.

### Listener leaks and how to fix them

```js
// leak.mjs — run: node leak.mjs
import { EventEmitter } from 'node:events';

const configBus = new EventEmitter(); // lives for the whole lifetime of the app

function handleRequest(reqId) {
  // WRONG: every request adds a listener to the shared emitter and never removes it
  configBus.on('reload', () => console.log(`request ${reqId} sees the new config`));
}

for (let i = 0; i < 11; i++) handleRequest(i);
// (node:...) MaxListenersExceededWarning: Possible EventEmitter memory leak detected.
// 11 reload listeners added to [EventEmitter]. MaxListeners is 10. ...
```

Fix the root cause: remove the listener when the request ends, instead of calling `setMaxListeners(0)`.

```js
// server.mjs — configBus same as above
import http from 'node:http';
import { EventEmitter } from 'node:events';

const configBus = new EventEmitter();

http.createServer((req, res) => {
  const onReload = () => console.log('new config');
  configBus.on('reload', onReload);
  res.on('close', () => configBus.off('reload', onReload)); // always runs, even if the client disconnects
  res.end('ok');
}).listen(3000);
```

Use `node --trace-warnings app.mjs` to print a stack trace pointing to the **line of code** that added the 11th listener.

### Awaiting an event, with a timeout and cancellation

```js
// signing.mjs — run: node signing.mjs
import { EventEmitter, once, on } from 'node:events';

const signing = new EventEmitter();

// 1) Wait for an event with await, with a timeout
async function waitForSignature(contractId, ms) {
  const [signer] = await once(signing, `signed:${contractId}`, {
    signal: AbortSignal.timeout(ms),
  });
  return signer;
}

setTimeout(() => signing.emit('signed:HD-001', 'Alice'), 50);
console.log('signed by:', await waitForSignature('HD-001', 1000));

setTimeout(() => signing.emit('signed:HD-002', 'Bob'), 500); // signed too late
try {
  await waitForSignature('HD-002', 100);
} catch (err) {
  console.log('timed out:', err.name, err.cause?.name); // AbortError TimeoutError
}
console.log('remaining listeners:', signing.listenerCount('signed:HD-002')); // 0, cleaned up automatically

// 2) Consume a sequence of events with for await
const ac = new AbortController();
setTimeout(() => {
  signing.emit('audit', { action: 'view', user: 'a' });
  signing.emit('audit', { action: 'sign', user: 'b' });
  signing.emit('audit', { action: 'stop', user: 'c' });
}, 10);

try {
  for await (const [entry] of on(signing, 'audit', { signal: ac.signal })) {
    console.log('audit:', entry.action, entry.user);
    if (entry.action === 'stop') ac.abort();
  }
} catch (err) {
  if (err.name !== 'AbortError') throw err;
}
```

`events.on` collects events emitted in quick succession into an internal buffer, so no events are lost while the `for await` loop is busy. The trade-off is that this buffer is **unbounded**. If the producer is much faster than the consumer, you should use a stream with backpressure instead (see the Streams lesson).

### Async listeners and captureRejections

```js
// capture.mjs — run: node capture.mjs
import { EventEmitter } from 'node:events';

const bus = new EventEmitter({ captureRejections: true });

bus.on('uploaded', async (docId) => {
  throw new Error(`OCR failed for ${docId}`);
});
bus.on('error', (err) => console.log('caught via error:', err.message));

bus.emit('uploaded', 'HD-001');
```

Remove `{ captureRejections: true }` and the process will crash with an unhandled rejection, even though there is an `'error'` listener.

## Common mistakes

- **Not attaching an `'error'` listener** to a stream, socket, or library client. A transient network error can bring down the whole server.
- **Silencing the warning with `setMaxListeners(0)`** instead of finding where you forgot to remove a listener. The leak is still there, it's just that nobody knows about it anymore.
- **`off` with a new function.** `emitter.off('x', () => ...)` removes nothing, because it's a different reference. You have to store the function in a variable.
- **Thinking `emit` is asynchronous** and putting heavy work in a listener. The code that calls `emit` will wait for every listener to finish.
- **Emitting in the constructor.** While the constructor is running, nobody has had a chance to attach a listener yet, so the event is lost. Use `process.nextTick(() => this.emit(...))` (see the Event loop lesson).
- **Forgetting that the timer of `AbortSignal.timeout()` doesn't keep the process alive** (it's unref'd). In a standalone script, if nothing else is running, the process exits before the timeout gets a chance to fire. In a server it doesn't matter.
- **Using EventEmitter as a "message bus" between services or across multiple instances.** It only lives within one process. Run 3 pods and an event in pod 1 never reaches pod 2. You need Redis pub/sub or a queue (see the BullMQ lesson).

## Interview questions

**1. Is `emitter.emit()` synchronous or asynchronous? What are the consequences?**

> Hint: Synchronous. Listeners run immediately, in registration order, on the same call stack as `emit`. Consequences: a heavy listener blocks the caller and the event loop; a listener that throws propagates the error to the caller and the remaining listeners are skipped; to decouple, the listener itself has to `setImmediate` or push to a queue. For an `async` listener, `emit` doesn't wait for the Promise, so its errors become unhandled rejections unless `captureRejections` is enabled.

**2. What happens when `'error'` is emitted with no listener?**

> Hint: The EventEmitter throws that very error (if the argument isn't an `Error`, it's wrapped in an `ERR_UNHANDLED_ERROR` error). Because streams/sockets usually emit errors inside I/O callbacks, there's no surrounding `try/catch`, which leads to an `uncaughtException` and the process dies. Always attach an `'error'` listener. Use `events.errorMonitor` if you only want to observe without changing the behavior.

**3. You see `MaxListenersExceededWarning` in production. How do you handle it?**

> Hint: Treat it as a sign of a memory leak. Run with `--trace-warnings` to get a stack trace of where the listener is added. Typical cause: attaching a listener to a long-lived emitter (a singleton, a shared socket, `process`) on every request or every retry iteration without removing it. Fix it by removing the listener when done (`off` in `finally` or when `res` closes), using `once`, or using `events.once` with an `AbortSignal`. Only use `setMaxListeners` when a large number of listeners is intentional and bounded.

**4. How do you await an event with a timeout without leaking listeners?**

> Hint: `await events.once(emitter, 'evt', { signal: AbortSignal.timeout(ms) })`. On timeout, the Promise rejects with an `AbortError` (whose `cause` is a `TimeoutError`) and the listener is removed automatically. If you write it yourself with `new Promise` + `setTimeout`, you have to remember to remove both the event listener and the `'error'` listener, and to `clearTimeout` on success. This is a common place for leaks.

**5. When should you not use EventEmitter?**

> Hint: When events need to cross process boundaries (multiple instances, multiple services), need durability (not lost on a crash), need retries, or when the producer is faster than the consumer. In those cases use a message broker or job queue (Redis pub/sub, BullMQ, Kafka) or a stream with backpressure. In a NestJS app, EventEmitter (or `@nestjs/event-emitter`) is a good fit for decoupling modules within the same process, for example "contract signed" → send an email, write an audit log.

## Exercises

1. Write a `waitForEvent(emitter, name, ms)` function **without** using `events.once`, using only `new Promise`, `setTimeout`, and `on`/`off`. Make sure no listeners remain after it resolves, rejects, or times out. Verify with `listenerCount`.
2. Write an HTTP server with a shared `configBus`. Use `autocannon` to send 1000 requests to the leaky version, and observe the warning and `process.memoryUsage().heapUsed`. Fix the bug and measure again.
3. Extend `ContractIngestor`: emit `'progress'` with a percentage, and let `ingest` accept an `AbortSignal` to cancel partway through.
4. Use `events.on` to read `'audit'` events, group them into batches of 100 records, then "write to the DB" (simulated with `setTimeout`). Think about what happens if events arrive faster than they can be written.

## Further reading

- [Node.js API: Events](https://nodejs.org/api/events.html)
- [Node.js API: events.once(emitter, name, options)](https://nodejs.org/api/events.html#eventsonceemitter-name-options)
- [Node.js API: events.on(emitter, eventName, options)](https://nodejs.org/api/events.html#eventsonemitter-eventname-options)
- [Node.js API: Capture rejections of promises](https://nodejs.org/api/events.html#capture-rejections-of-promises)
- [Node.js: The Node.js Event emitter](https://nodejs.org/en/learn/asynchronous-work/the-nodejs-event-emitter)
