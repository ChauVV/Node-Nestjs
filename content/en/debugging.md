## Goals

- Use `node --inspect`, `--inspect-brk` and `--inspect-wait` with Chrome DevTools and VS Code: breakpoints, stepping, watches, the call stack, conditional breakpoints, logpoints.
- Make the most of `console` and `util` for quick debugging: `console.dir`, `console.table`, `console.time`, `util.inspect`, `util.debuglog` with `NODE_DEBUG`.
- Read stack traces, understand async stack traces, and enable source maps for TypeScript with `--enable-source-maps`.
- Work day to day with `node --watch`, and know the quick diagnostic flags built into Node.

## Concepts

### The dev loop with node --watch

`node --watch app.mjs` (stable since Node 22) restarts the process whenever the entry file or any module it imports changes. `--watch-path=./src` specifies which directories to watch (Node then stops watching by imports). `--watch-preserve-output` keeps previous output instead of clearing the screen. Combined with `--env-file` (see the Environment variables and configuration lesson), most projects no longer need `nodemon`.

With TypeScript: since Node 22.18 and 23.6, Node can run `.ts` files directly thanks to **type stripping**. Node only erases the types, doesn't type-check, and doesn't support syntax that needs code generation such as `enum` or `namespace`. Types are replaced with whitespace, so line and column numbers are preserved and stack traces are correct without source maps. NestJS projects use `nest start --watch`, compiling with `tsc` or `swc`.

### console and util for quick debugging

- `console.log` prints objects through `util.inspect`, and objects nested more than 2 levels deep show up as `[Object]`. Use `console.dir(obj, { depth: null })` or `util.inspect(obj, { depth: null })` to see everything.
- `console.table` for arrays of objects, `console.time`/`timeEnd` to measure time, `console.count` to count passes, `console.trace` to print the current stack trace.
- `console.error`/`warn` write to stderr, `console.log`/`info` write to stdout. In Docker or K8s, the two streams can be collected separately.
- `util.debuglog('contracts')` creates a log function that only prints when the `NODE_DEBUG` variable includes `contracts`. Node core uses the same mechanism: `NODE_DEBUG=http,net node app.mjs` prints the internal logs of the `http` and `net` modules. The `debug` package (enabled with `DEBUG=express:*`) follows the same idea.

`console.log` is for development only. Production needs a structured logger such as `pino` (see the Logging, metrics and tracing lesson).

### The inspector: --inspect, --inspect-brk, --inspect-wait

Node has a built-in inspector that speaks the Chrome DevTools Protocol. Chrome DevTools, VS Code and WebStorm all connect through it.

| Flag | Behavior | Use when |
|---|---|---|
| `--inspect` | Opens the inspector on `127.0.0.1:9229`, the app runs immediately | Long-running servers, attach whenever you like |
| `--inspect-brk` | Pauses on the first line of code and waits for a debugger | Scripts that finish very fast, bugs that happen at startup |
| `--inspect-wait` | Waits for a debugger to attach before running, without pausing on the first line | You want pre-set breakpoints to take effect from the very start |

When it starts, Node prints `Debugger listening on ws://127.0.0.1:9229/<uuid>`. Open `chrome://inspect` in Chrome and click "Open dedicated DevTools for Node". The Sources tab lets you set breakpoints, step over/into/out, inspect Scope, Watch and the Call Stack, and use a Console that runs in the paused context. The Memory and Performance tabs are for profiling (see the Profiling, memory leaks and performance tuning lesson).

- A `debugger;` statement pauses right there when a debugger is attached. Without a debugger, it is ignored.
- A **conditional breakpoint** only pauses when an expression is true (for example `contract.id === 'HD-042'`). A **logpoint** prints values to the console without editing code. **Pause on exceptions** stops right where an error is thrown, even if it is later caught.
- A running process that you forgot to start with `--inspect`: on Linux/macOS, send `kill -USR1 <pid>` to turn the inspector on.
- `node inspect app.mjs` is the built-in command-line debugger, handy when you SSH into a server without a GUI.

### The inspector and production

Anyone who can connect to the inspector port can **run arbitrary code** in the process. By default the inspector binds only to `127.0.0.1`. Never use `--inspect=0.0.0.0` on an exposed server or container (see the Securing Node.js applications lesson). To debug a remote machine, use an SSH tunnel: `ssh -L 9229:127.0.0.1:9229 user@server`.

A breakpoint pauses **the entire event loop**. Every other request in that process hangs too, health checks fail, and the orchestrator may kill the container. In production, prefer logs, metrics and tracing. If you really must attach, do it on an instance that has been removed from the load balancer.

### VS Code

- **JavaScript Debug Terminal**: any `node` or `npm run` command typed in this terminal attaches the debugger automatically, with no configuration at all.
- `launch.json` with `"request": "launch"` to run the app under the debugger, or `"request": "attach"` to attach to a process already running with `--inspect`. `skipFiles` lets you skip Node's internal code while stepping.
- NestJS: run `npm run start:debug` (i.e. `nest start --debug --watch`), then attach to port 9229.

### Stack traces and source maps

- Read a stack trace top-down: the first line is the message, the first frame is where the `Error` was created. Find the first frame that belongs to your code, skipping `node:internal` and `node_modules`.
- V8 keeps only 10 frames by default. Raise it with `Error.stackTraceLimit = 50` or `node --stack-trace-limit=50`.
- **Async stack traces**: across `await`s, V8 stitches the call chain back together (`at async renderPdf ...`). Callbacks and `setTimeout` don't get this: the stack starts at the timer. One more reason to use async/await (see the Callback → Promise → async/await lesson).
- TypeScript compiles to `dist/*.js`, so stacks point to JS files. Enable `"sourceMap": true` in `tsconfig.json` and run `node --enable-source-maps dist/main.js` so stacks point back to the `.ts` files. You can turn it on through an environment variable: `NODE_OPTIONS=--enable-source-maps`.

### Quick diagnostic flags

| Flag | Effect |
|---|---|
| `--trace-warnings` | Prints a stack trace for warnings (`MaxListenersExceededWarning`, `DeprecationWarning`...) so you know which line caused them |
| `--trace-uncaught` | Also prints the stack of the `throw` site, useful when code throws something that isn't an `Error` |
| `--trace-sync-io` | Warns with a stack every time a synchronous API (`readFileSync`, `pbkdf2Sync`...) is used after the first tick of the event loop |
| `--cpu-prof`, `--heap-prof` | Writes a CPU/heap profile to a file, opened with DevTools (see the Profiling lesson) |
| `--report-on-fatalerror` | Writes a JSON diagnostic report (stack, heap, handles, environment variables) when the process crashes |

## Examples

A classic bug when data comes from a CSV or a form. Run it with `--inspect-brk`, open `chrome://inspect`, then step through the loop:

```js
// inspect-me.mjs — run: node --inspect-brk inspect-me.mjs
const invoices = [
  { contractId: 'HD-001', amount: 1_500_000 },
  { contractId: 'HD-002', amount: '2500000' }, // data from a CSV: it's a string!
  { contractId: 'HD-003', amount: 3_000_000 },
];

function total(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.amount; // set a breakpoint here, watch `sum` in Scope/Watch
  }
  return sum;
}

debugger; // pauses here if a debugger is attached, ignored otherwise
console.log('Total:', total(invoices)); // expected 7000000, actually: 150000025000003000000
```

Try a conditional breakpoint `typeof item.amount !== 'number'` on the `sum += item.amount` line: the debugger only pauses on the invoice with bad data, even if the array has 10,000 elements.

`console` and `util` when you need a quick look:

```js
// console-tools.mjs — run: NODE_DEBUG=contracts node console-tools.mjs
import util from 'node:util';

const contract = { id: 'HD-001', parties: [{ name: 'Acme', signer: { name: 'An', role: { title: 'CEO' } } }] };

console.log(contract); // { id: 'HD-001', parties: [ { name: 'Acme', signer: [Object] } ] }
console.dir(contract, { depth: null }); // prints every level
console.table([
  { id: 'HD-001', status: 'signed', pages: 12 },
  { id: 'HD-002', status: 'draft', pages: 3 },
]);

console.time('ocr');
for (let i = 0; i < 1e6; i++); // simulate some slow work
console.timeEnd('ocr'); // ocr: 2.43ms

for (const id of ['HD-001', 'HD-002', 'HD-001']) console.count(id); // HD-001: 1, HD-002: 1, HD-001: 2

const debug = util.debuglog('contracts'); // only prints when NODE_DEBUG includes 'contracts'
debug('loaded %d contracts', 2); // CONTRACTS 9780: loaded 2 contracts

console.trace('who called this?'); // prints the current stack trace to stderr
```

An async stack trace across `await`:

```js
// async-stack.mjs — run: node async-stack.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function loadContract(id) {
  await sleep(10); // simulate a DB query
  throw new Error(`Contract ${id} not found`);
}

async function renderPdf(id) {
  const contract = await loadContract(id);
  return contract;
}

async function handleRequest() {
  return await renderPdf('HD-404');
}

handleRequest().catch((err) => console.log(err.stack));
// Error: Contract HD-404 not found
//     at loadContract (file:///.../async-stack.mjs:6:9)
//     at async renderPdf (file:///.../async-stack.mjs:10:20)
//     at async handleRequest (file:///.../async-stack.mjs:15:10)
```

Rewrite it with callbacks and `setTimeout`, and the stack is reduced to `at Timeout._onTimeout` plus a few `node:internal/timers` frames, and you lose track of who made the call.

Source maps for compiled TypeScript:

```ts
// src/main.ts
interface Invoice {
  contractId: string;
  amount: number;
}

function parseAmount(raw: string): number {
  const amount = Number(raw);
  if (!Number.isFinite(amount)) {
    throw new Error(`Invalid amount: ${raw}`);
  }
  return amount;
}

const invoice: Invoice = { contractId: 'HD-001', amount: parseAmount('1,500,000') };
console.log(invoice);
```

```bash
npx tsc --sourceMap --target es2022 --outDir dist src/main.ts
node dist/main.js                        # at parseAmount (.../dist/main.js:5:15)
node --enable-source-maps dist/main.js   # at parseAmount (.../src/main.ts:10:11)
```

VS Code configuration (`.vscode/launch.json`): one configuration to run the app, one to attach to a process already running with `--inspect`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run server",
      "type": "node",
      "request": "launch",
      "program": "${workspaceFolder}/src/server.mjs",
      "runtimeArgs": ["--env-file=.env"],
      "skipFiles": ["<node_internals>/**"]
    },
    {
      "name": "Attach :9229",
      "type": "node",
      "request": "attach",
      "port": 9229,
      "restart": true,
      "skipFiles": ["<node_internals>/**"]
    }
  ]
}
```

`"restart": true` makes VS Code re-attach automatically after every process restart, which is a great fit with `node --watch --inspect src/server.mjs`.

A script that has finished but the process won't exit:

```js
// hang.mjs — run: node hang.mjs
import http from 'node:http';

const server = http.createServer().listen(0); // forgot server.close()
const poller = setInterval(() => {}, 60_000); // forgot clearInterval()

console.log('script done, but the process does not exit');
setImmediate(() => console.log(process.getActiveResourcesInfo())); // [ 'TCPServerWrap', 'Timeout' ]
```

## Common mistakes

- **Sprinkling `console.log` everywhere, then forgetting to remove it and committing it.** Use breakpoints, logpoints, or `util.debuglog`, which you can toggle with an environment variable.
- **Seeing `[Object]` in the log and assuming data is missing.** It's just the default depth limit of `util.inspect`.
- **Opening `--inspect=0.0.0.0` on a public server or container.** Anyone who reaches port 9229 can run arbitrary code.
- **A breakpoint that never pauses.** Usually it was set in a `.ts` file while the process runs an old build, or the build has no source maps.
- **Leaving `--inspect-brk` in an npm script.** The app "hangs" at startup, because it is waiting for a debugger to attach.
- **Setting breakpoints in production.** The whole process freezes, and every other request hangs with it.
- **Ignoring warnings** such as `MaxListenersExceededWarning`. They are often a sign of a leak. Run with `--trace-warnings` to find the line that causes them.
- **Calling `process.exit()` to "fix" a process that won't exit.** Close the server, DB pool and intervals properly, otherwise graceful shutdown will cut off in-flight requests.

## Interview questions

**1. How do you debug a Node application? How does `--inspect` differ from `--inspect-brk`?**

> Hint: Run with `--inspect` to open the inspector (`127.0.0.1:9229` by default), then attach with Chrome DevTools (`chrome://inspect`) or VS Code to set breakpoints, step, and inspect scope and the call stack. `--inspect` lets the app run immediately, which suits long-running servers. `--inspect-brk` pauses on the first line, which suits short scripts or startup bugs, where the code would finish before you could attach. `--inspect-wait` waits for a debugger before running, without pausing on the first line. There are also conditional breakpoints, logpoints, pause on exceptions, and `kill -USR1 <pid>` to enable the inspector on a running process.

**2. Why shouldn't you attach a debugger or open the inspector port in production? What do you use instead?**

> Hint: The inspector allows running arbitrary code, so exposing it is an RCE hole. A breakpoint pauses the entire event loop: every other request hangs, health checks fail, the container gets killed. Alternatives: structured logs with request IDs, metrics, distributed tracing, error tracking (Sentry), diagnostic reports, heap snapshots or CPU profiles taken on an instance removed from the load balancer. If you must debug live, bind only to localhost and go through an SSH tunnel.

**3. The stack traces of a TypeScript app point to `.js` files in `dist`. How do you fix that?**

> Hint: Enable `sourceMap` in `tsconfig.json` and run `node --enable-source-maps` (or `NODE_OPTIONS=--enable-source-maps`). Node reads the `.map` files and maps stack positions back to the `.ts` files. The cost is paid when stack traces are generated (`err.stack`), so an app that throws a lot of errors gets slightly slower. If you override `Error.prepareStackTrace` yourself, you must call the original for source maps to keep working. When running `.ts` directly with type stripping you don't need source maps, because line and column positions are preserved.

**4. A script has finished but the process doesn't exit. How do you investigate?**

> Hint: A Node process only exits when the event loop has no more "ref'd" resources: a listening server, open sockets, a DB/Redis pool, a `setInterval`, a file watcher. Use `process.getActiveResourcesInfo()` to see which kinds of resources are keeping the event loop alive, or the `why-is-node-running` package to find where they were created. The right fix is to close the resources (`server.close()`, `pool.end()`, `clearInterval`) or `unref()` background timers. `process.exit()` just hides the symptom.

**5. What's wrong with using `console.log` for logging in production?**

> Hint: No levels and no structure (JSON), so it's hard to search and alert on, and you can't attach a request ID. Depending on the OS and the output type (file, terminal, pipe), writing to stdout can be synchronous, so heavy logging blocks the event loop. It's easy to accidentally print a whole object containing sensitive data. Production should use a structured logger such as `pino`, with levels and redaction of sensitive fields, writing to stdout for the infrastructure to collect.

## Exercises

1. Run `inspect-me.mjs` with `--inspect-brk`. Use Watch and a conditional breakpoint to find the bad invoice, then fix `total` so that it validates and converts `amount`.
2. Create a `launch.json` for the server from the Building an HTTP server with node:http lesson. Set a logpoint that prints `req.method` and `req.url` without changing a single line of code.
3. Add `crypto.pbkdf2Sync` to one of that server's handlers, run it with `--trace-sync-io` and observe the warning. Fix it with the async `crypto.pbkdf2`.
4. Write a TypeScript file that throws, compile it with and without `sourceMap`, and compare the stack traces when running with and without `--enable-source-maps`.
5. Add `util.debuglog('contracts')` to the contracts API. Turn the logs on with `NODE_DEBUG=contracts` and check that nothing is printed when it is off.
6. Write a script that opens an HTTP server and a `setInterval` and "forgets" to close them. Use `process.getActiveResourcesInfo()` to find the cause, then fix it so the process exits on its own.

## Further reading

- [Node.js Learn: Debugging Node.js](https://nodejs.org/en/learn/getting-started/debugging)
- [Node.js CLI: --inspect](https://nodejs.org/api/cli.html#--inspecthostport)
- [Node.js CLI: --watch](https://nodejs.org/api/cli.html#--watch)
- [Node.js CLI: --enable-source-maps](https://nodejs.org/api/cli.html#--enable-source-maps)
- [Node.js: util.debuglog](https://nodejs.org/api/util.html#utildebuglogsection-callback)
- [VS Code: Node.js debugging](https://code.visualstudio.com/docs/nodejs/nodejs-debugging)
