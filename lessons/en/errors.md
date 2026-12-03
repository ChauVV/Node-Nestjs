## Goals

- Know how errors propagate in each style of code: synchronous, callback, Promise/async, EventEmitter.
- Distinguish **operational errors** from **programmer errors**, and how to handle each correctly.
- Design your own error class hierarchy with `code`, `status`, and `cause`.
- Understand `unhandledRejection`/`uncaughtException` and why you must not "swallow" errors and carry on.

## Concepts

### How do errors travel?

| Code style | How the error is reported | How to catch it |
|---|---|---|
| Synchronous | `throw` | `try/catch` |
| Callback | The first `err` parameter | `if (err) ...` in **every** callback |
| Promise / async | Rejection | `await` inside `try/catch`, or `.catch()` |
| EventEmitter / stream | The `'error'` event | `emitter.on('error', ...)`, `stream.pipeline` |

A few rules:

- `try/catch` only catches errors that **happen while it is running**. An error thrown in a callback that runs later (for example the callback of `fs.readFile`) has long since left the `try`, and becomes an `uncaughtException`.
- If an EventEmitter emits `'error'` with no listener, Node **throws that error**, which usually crashes the process (see the EventEmitter lesson).
- Only `throw` `Error` objects, never strings. Only an `Error` has `stack` and `cause`, and is understood properly by loggers/APM tools.

### System errors and `err.code`

Errors from the OS/libuv carry a `code` (`ENOENT`, `EACCES`, `ECONNREFUSED`, `ETIMEDOUT`, `EADDRINUSE`), plus `syscall` and `path`. Errors from Node itself have a `code` of the form `ERR_*`. **Check `err.code`, never compare `err.message`**, because messages can change between versions.

### Operational versus programmer errors

This is the classic classification from Joyent, and a very common interview question:

| | Operational error | Programmer error |
|---|---|---|
| Nature | A **predictable** problem at runtime | A **bug** in the code |
| Examples | File doesn't exist, bad input, LLM API returns 503, DB timeout, user lacks permission | `undefined is not a function`, wrong argument type, forgotten `await`, violated invariant |
| Handling | Retry, return a meaningful 4xx/5xx, fall back, log at warn level | Don't try to "heal" it. Log at fatal level, **crash and let the process manager restart**, then fix the code |

The reason to crash on a programmer error: after an unexpected error, the in-memory state (connections, half-finished transactions, caches) is **no longer trustworthy**. Continuing can corrupt data, for example writing customer A's contract to customer B. That is far worse than a few seconds of downtime.

### Custom error classes and `cause`

Create a base `AppError` class for every operational error, carrying a `code` (for machines) and a `status` (for the HTTP layer). The domain layer throws domain errors. Only the **boundary layer** (Express error middleware, NestJS exception filter) converts errors into HTTP responses.

`cause` (ES2022): `new Error(msg, { cause: err })` wraps a low-level error while preserving the original. Logs get the full causal chain, while the message returned to the client stays clean.

### Process-level safety net

- **`unhandledRejection`**: a Promise was rejected and nobody caught it. Since Node 15, the default (`--unhandled-rejections=throw`) is for Node to throw it as an uncaught exception and the **process exits with code 1**.
- **`uncaughtException`**: a synchronous error nobody caught. Attaching a listener for this event means you **turn off the default crash behavior**. You must call `process.exit(1)` yourself after logging.
- **`uncaughtExceptionMonitor`**: observe only (for example to send to Sentry), without changing the crash behavior. This is the safe place to attach telemetry.

## Examples

A custom error class with `cause`:

```js
// custom.mjs — run: node custom.mjs
import { readFile } from 'node:fs/promises';

class AppError extends Error {
  constructor(message, { code, status = 500, cause, details } = {}) {
    super(message, { cause });
    this.name = new.target.name; // the name of the actual subclass
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

class DocumentNotFoundError extends AppError {
  constructor(docId, options) {
    super(`Document ${docId} not found`, { code: 'DOC_NOT_FOUND', status: 404, ...options });
  }
}

async function loadContract(docId) {
  try {
    return await readFile(`./contracts/${docId}.json`, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new DocumentNotFoundError(docId, { cause: err });
    throw new AppError('Cannot load contract', { code: 'DOC_LOAD_FAILED', cause: err });
  }
}

try {
  await loadContract('HD-404');
} catch (err) {
  console.log(err instanceof AppError, err.name, err.code, err.status);
  // true DocumentNotFoundError DOC_NOT_FOUND 404
  console.log(err.cause.code, err.cause.syscall); // ENOENT open
  console.log(err); // util.inspect prints the whole [cause] chain
}
```

`return` versus `return await` inside `try`:

```js
// return-await.mjs
const fail = async () => {
  throw new Error('db down');
};

async function withoutAwait() {
  try {
    return fail(); // the Promise is returned straight out, catch never sees the error
  } catch {
    return 'fallback';
  }
}

async function withAwait() {
  try {
    return await fail(); // the error is thrown right here inside try
  } catch {
    return 'fallback';
  }
}

console.log(await withAwait()); // fallback
console.log(await withoutAwait().catch((e) => `leaked: ${e.message}`)); // leaked: db down
```

An unhandled rejection crashes the process:

```js
// crash.mjs — run: node crash.mjs; echo "exit code: $?"
async function indexDocument() {
  throw new Error('embedding API 503');
}

indexDocument(); // forgot await/catch
setTimeout(() => console.log('this line never runs'), 100);
// Prints a stack trace, then: exit code: 1
```

The last-resort safety net at the entrypoint. Its job is to log and exit, not to rescue the process:

```js
// handlers.mjs
process.on('unhandledRejection', (reason) => {
  throw reason; // route it into the same handling path as uncaughtException
});

process.on('uncaughtException', (err, origin) => {
  console.error(`[fatal] ${origin}:`, err);
  // flush the logger, close the server if there's time (see the Process lifecycle lesson, graceful shutdown)
  process.exit(1);
});

Promise.reject(new Error('forgot to catch'));
// [fatal] uncaughtException: Error: forgot to catch ...   (exit code 1)
```

## Common mistakes

- **An empty `catch (e) {}`, or just `console.log(e)` and carrying on as if nothing happened.** The error is swallowed, and you only find out once the data is already wrong.
- **An `unhandledRejection` listener that only logs and doesn't exit.** The process lives on with corrupted state, which is exactly what Node's default is trying to prevent.
- **Wrapping an error and losing the original**: `throw new Error('Upload failed')` without `cause`. When you're debugging at 3 a.m., you can't tell why it failed.
- **Returning `err.message` or the stack directly to the client.** It leaks paths, SQL statements, table names. The client only gets a `code` plus a safe message. Details go only in the logs.
- **Retrying programmer errors.** Retrying a `TypeError` 5 times still gives a `TypeError`. Only retry transient errors: timeouts, 429, 503, `ECONNRESET`.
- **`instanceof` across package boundaries**: two copies of the same library give two different classes (see the dual package hazard in the CommonJS and ES Modules lesson). Checking `err.code` or `err.name` is safer.
- **Throwing inside a callback or `setTimeout` and expecting an outer `try/catch` to catch it.**

## Interview questions

**1. How does an operational error differ from a programmer error? How do you handle each?**

> Hint: An operational error is a predictable problem from the environment or the input: network, a missing file, bad input, an external service failing. Handle it in place with retry/backoff, a fallback, or an appropriate error code (400/404/409/503), and log at warn level. A programmer error is a bug. It can't be "handled" at runtime, because the state is no longer trustworthy. The right approach is to log fatal, exit the process, let the orchestrator (Kubernetes, PM2, systemd) restart it, run multiple instances to avoid downtime, and fix the code. Tell them apart with a class hierarchy: anything that isn't an `AppError` is treated as a bug and returns a generic 500.

**2. What happens on an unhandled rejection in Node 22? Should you use `process.on('uncaughtException')` to keep the server alive?**

> Hint: Since Node 15 the default is `throw`: an uncaught rejection becomes an uncaught exception, and the process prints the stack and exits with code 1. You should not keep the process alive. `uncaughtException` should only be used to log/flush synchronously and then `process.exit(1)`. For telemetry, `uncaughtExceptionMonitor` is better because it doesn't change the crash behavior. Availability must come from multiple replicas and fast restarts, not from swallowing errors.

**3. How do `return promise` and `return await promise` differ inside `try/catch`?**

> Hint: Without `await`, the Promise is returned before it settles. If it rejects, the current function's `catch` and `finally` don't see the error, and `finally` may run before the operation has actually finished (for example releasing a connection too early). With `await`, the error is thrown right inside the `try`. Outside a `try`, the two are nearly equivalent, but `return await` gives a fuller async stack trace. That's why many teams mandate always writing `return await`.

**4. How would you design error handling for a REST API?**

> Hint: (1) Have a class hierarchy: a base `AppError` with `code`, `status`, `details`, and domain subclasses (`DocumentNotFoundError`, `ContractLockedError`). (2) Services throw domain errors and know nothing about HTTP. (3) A single place at the boundary (NestJS exception filter / Express error middleware) converts errors into a standard response, for example RFC 9457 Problem Details: `{ type, title, status, detail, code, requestId }`. (4) Errors that aren't `AppError` return a generic 500, with full logging including `cause` and the request ID. (5) Never expose stacks or internal messages. (6) Attach `cause` when wrapping errors to preserve the causal chain.

**5. How do errors propagate in callbacks, EventEmitters, and streams?**

> Hint: Callbacks: through the `err` parameter, which must be checked in every callback; a `throw` inside becomes an uncaught exception. EventEmitter: through the `'error'` event; with no listener, Node throws the error. Streams: each stream emits its own `'error'`, and `.pipe()` does **not** forward errors between streams and does no cleanup. That's why you use `stream.pipeline` (or `node:stream/promises`) to get a single point to catch errors and to automatically `destroy` all streams when one fails.

## Exercises

1. Write `AppError` and three subclasses: `ValidationError` (400, with `details` listing the invalid fields), `DocumentNotFoundError` (404), `UpstreamError` (502, wrapping an external API call failure via `cause`). Write a `toHttpResponse(err)` function that returns `{ status, body }`, and for unknown errors returns 500 without leaking the message.
2. Run `crash.mjs` with `--unhandled-rejections=warn` and `--unhandled-rejections=strict`. Record the differences in output and exit code.
3. In your NestJS project, find every `catch` that neither rethrows the error nor returns a meaningful value. Fix at least one.
4. Write a `retry(fn)` function that only retries when `err.code` is in `['ECONNRESET', 'ETIMEDOUT']` or `err.status` is 429/503, and throws immediately otherwise. Write a test with `node:test`.

## Further reading

- [Node.js: Errors](https://nodejs.org/api/errors.html)
- [Node.js: process event 'unhandledRejection'](https://nodejs.org/api/process.html#event-unhandledrejection)
- [Node.js: Warning: using 'uncaughtException' correctly](https://nodejs.org/api/process.html#warning-using-uncaughtexception-correctly)
- [Node.js CLI: --unhandled-rejections](https://nodejs.org/api/cli.html#--unhandled-rejectionsmode)
- [MDN: Error cause](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause)
