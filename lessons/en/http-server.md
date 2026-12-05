## Goals

- Understand `http.createServer`, the two objects `req` (`IncomingMessage`) and `res` (`ServerResponse`), and the lifecycle of a request/response.
- Write your own routing, parse URLs and query strings with `URL`, and read a JSON body with a size limit.
- Return the right status codes and headers (404, 405, 413, 415...), and handle errors in one place so a single bad request can't take down the whole server.
- Know the server's timeouts and keep-alive behavior, and understand what frameworks like Express/NestJS are doing for you.

## Concepts

### Server, request and response

`http.createServer(handler)` creates an `http.Server`. It is a `net.Server` (TCP) with an HTTP parser on top, and also an EventEmitter: `handler` is simply the listener for the `'request'` event. For each request, Node calls `handler(req, res)`:

| Object | Class | What it is | Common usage |
|---|---|---|---|
| `req` | `http.IncomingMessage` | A **Readable stream** carrying the body | `req.method`, `req.url`, `req.headers`, `for await (const chunk of req)` |
| `res` | `http.ServerResponse` | A **Writable stream** | `res.statusCode`, `res.setHeader()`, `res.writeHead()`, `res.write()`, `res.end()`, `res.headersSent` |

A few things to remember:

- `req.url` only contains the **path + query** (`/contracts?status=signed`), with no scheme or host.
- Keys in `req.headers` are always **lowercase** (`content-type`, not `Content-Type`). `set-cookie` is always an array.
- `server.listen(port)` with no host listens on every network interface. Pass `'127.0.0.1'` to accept connections from the local machine only. `listen(0)` lets the OS pick a free port, which is very handy in tests.

### The response lifecycle

- The status and headers are **locked in** when you call `writeHead()`, or implicitly on the first `write()`/`end()`. After that (`res.headersSent === true`), calling `setHeader`/`writeHead` throws `ERR_HTTP_HEADERS_SENT`.
- Every response must be `end()`ed **exactly once**. Forget `end()` and the client hangs until it times out. Calling `write()` after `end()` gives `ERR_STREAM_WRITE_AFTER_END`.
- `res.end(body)` before the headers are locked: Node computes `Content-Length` for you. Calling `res.write()` several times without setting `Content-Length` makes HTTP/1.1 use `Transfer-Encoding: chunked`, which suits streaming long data (see the Streams lesson).
- `Content-Length` is a number of **bytes**, not characters: `'Hợp đồng'.length` is 8, but `Buffer.byteLength('Hợp đồng')` is 13.

### URLs, query strings and routing

`req.url` is a relative string, so parse it with the WHATWG `URL` and a dummy base: `new URL(req.url, 'http://localhost')`. Then use `url.pathname` and `url.searchParams.get('status')`. Don't use the old `url.parse()` (deprecated) or hand-rolled `split('?')`. The base is only there for parsing: don't take the host from the `Host` header to build links or make security decisions, because the client can send whatever it likes.

Routing is just matching **method + pathname** and calling the corresponding function. Two cases are often answered wrongly:

- The path doesn't exist: **404**.
- The path exists but the method isn't supported (for example `DELETE /contracts`): **405**, with an `Allow: GET, POST` header.

### Reading the body

`req` is a stream: the body arrives as several `Buffer` chunks, and there is **no** ready-made `req.body` like in Express. You have to read it yourself:

1. Check `content-type`. If it isn't `application/json`, return **415**.
2. Read chunk by chunk with `for await`, adding up the size. If it exceeds the limit, stop immediately and return **413**. Without a limit, a single 2GB request is enough to run the process out of RAM.
3. `Buffer.concat(chunks)`, then `JSON.parse` inside `try/catch`. Invalid JSON returns **400**.

`node:stream/consumers` provides `json(req)` and `text(req)`, but they have **no size limit**. For large file uploads, don't collect them in RAM; stream them straight to disk or S3 (see the Streams lesson).

### Errors in the handler

A handler that throws synchronously produces an `uncaughtException`. An `async` handler that rejects produces an `unhandledRejection`. Both **crash the process**, taking every other in-flight request down with it (see the Error handling in asynchronous code lesson). So:

- Wrap all request handling in **one** outermost `try/catch`. Known errors (`HttpError`) get the right status. Unknown errors are bugs: log them in full, return a generic 500, and never leak the stack.
- If the headers were already sent when the error happens (mid-stream), you can no longer switch to a 500. All you can do is `res.destroy(err)` so the client knows the response was cut off.

### Keep-alive and timeouts

HTTP/1.1 uses **keep-alive** by default: after a response, the TCP connection is kept open so the client can send another request, saving the cost of a TCP/TLS handshake. The server has the following timeouts (defaults on Node 22):

| Property | Default | Meaning |
|---|---|---|
| `server.headersTimeout` | 60s | Maximum time to receive all the headers. On expiry, respond 408 and close the connection |
| `server.requestTimeout` | 300s | Maximum time to receive the **entire request** (headers + body). On expiry, respond 408 |
| `server.keepAliveTimeout` | 5s | How long an idle keep-alive connection stays open before the server closes it |
| `server.timeout` | 0 (off) | How long a socket can be inactive before it is considered timed out |

The classic trap behind a load balancer: if Node's `keepAliveTimeout` is **shorter** than the load balancer's idle timeout (AWS ALB defaults to 60s), Node may close a connection at the exact moment the LB is sending a new request on it. Clients get sporadic **502s** with no obvious pattern. Set Node's `keepAliveTimeout` higher than the LB's.

### What does a framework do for you?

Express, Fastify and NestJS (which runs on Express by default) are all built on `http.createServer` itself. What you write by hand in this lesson is what frameworks give you out of the box: a router with parameters (`/contracts/:id`), a body parser with limits (`express.json({ limit: '1mb' })`), middleware, and a centralized error handler. Understanding the `node:http` layer helps you debug the problems frameworks can't hide: `ERR_HTTP_HEADERS_SENT`, hanging requests, 502s behind a load balancer.

## Examples

A minimal server that calls itself with `fetch` (built in since Node 18), so no curl is needed:

```js
// hello.mjs — run: node hello.mjs
import http from 'node:http';
import { once } from 'node:events';

const server = http.createServer((req, res) => {
  // req: IncomingMessage (Readable stream), res: ServerResponse (Writable stream)
  res.setHeader('content-type', 'application/json; charset=utf-8');
  // req.url only has path + query; req.headers keys are always lowercase
  res.end(JSON.stringify({ method: req.method, url: req.url, ua: req.headers['user-agent'] }));
});

server.listen(0); // port 0: the OS picks a free port, handy in tests
await once(server, 'listening');
const res = await fetch(`http://127.0.0.1:${server.address().port}/contracts?page=2`);
console.log(res.status, await res.json()); // 200 { method: 'GET', url: '/contracts?page=2', ua: 'node' }
server.close();
```

A small REST API for contracts: routing, reading a JSON body with a limit, centralized error handling:

```js
// contracts-api.mjs — run: node contracts-api.mjs
// try: curl -i "http://localhost:3000/contracts?status=signed"
//      curl -i -X POST http://localhost:3000/contracts -H 'content-type: application/json' -d '{"title":"NDA with Acme"}'
//      curl -i -X DELETE http://localhost:3000/contracts   (405, with header allow: GET, POST)
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const MAX_BODY = 1024 * 1024; // 1MB
const contracts = new Map([
  ['HD-001', { id: 'HD-001', title: 'Office lease agreement', status: 'signed' }],
]);

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    Object.assign(this, { status, code, headers });
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  const length = Buffer.byteLength(body); // bytes, not characters
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': length, ...headers });
  res.end(body);
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Only application/json is accepted');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Body too large', { connection: 'close' });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Body is not valid JSON');
  }
}

function listContracts(req, res, { url }) {
  const status = url.searchParams.get('status'); // ?status=signed
  const items = [...contracts.values()].filter((c) => !status || c.status === status);
  sendJson(res, 200, { items });
}

function getContract(req, res, { params }) {
  const contract = contracts.get(params.id);
  if (!contract) throw new HttpError(404, 'NOT_FOUND', `Contract ${params.id} not found`);
  sendJson(res, 200, contract);
}

async function createContract(req, res) {
  const body = await readJson(req);
  if (typeof body?.title !== 'string' || body.title.trim() === '') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'title is required');
  }
  const contract = { id: `HD-${randomUUID().slice(0, 8)}`, title: body.title.trim(), status: 'draft' };
  contracts.set(contract.id, contract);
  sendJson(res, 201, contract, { location: `/contracts/${contract.id}` });
}

// Route table: method + a regex with named groups for parameters
const routes = [
  { method: 'GET', path: /^\/contracts$/, handler: listContracts },
  { method: 'POST', path: /^\/contracts$/, handler: createContract },
  { method: 'GET', path: /^\/contracts\/(?<id>[\w-]+)$/, handler: getContract },
];

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost'); // the base is only for parsing, don't use the Host header
  const matched = routes.filter((r) => r.path.test(url.pathname));
  if (matched.length === 0) throw new HttpError(404, 'NOT_FOUND', 'Route does not exist');
  const route = matched.find((r) => r.method === req.method);
  if (!route) {
    const allow = matched.map((r) => r.method).join(', ');
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Only ${allow} supported`, { allow });
  }
  const params = url.pathname.match(route.path).groups ?? {};
  await route.handler(req, res, { url, params });
}

const server = http.createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy(err); // headers already sent, the status can't change anymore
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { code: err.code, message: err.message }, err.headers);
    }
    console.error(err); // a bug: log everything, but the client only gets a generic 500
    sendJson(res, 500, { code: 'INTERNAL', message: 'Internal Server Error' });
  }
});

server.listen(3000, () => console.log('http://localhost:3000'));
```

Logging each request, detecting a client that disconnects midway, and configuring timeouts:

```js
// server-options.mjs — run: node server-options.mjs
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const server = http.createServer(async (req, res) => {
  const start = performance.now();
  const ac = new AbortController();
  // 'close' fires when the response is done, OR when the client disconnects midway
  res.on('close', () => {
    if (!res.writableFinished) ac.abort(); // client left before receiving everything: stop the work
    const result = res.writableFinished ? res.statusCode : 'aborted';
    console.log(`${req.method} ${req.url} ${result} ${(performance.now() - start).toFixed(1)}ms`);
  });

  if (req.url === '/report') {
    // simulate slow report generation; if the client leaves, sleep is aborted and we stop
    const done = await sleep(3000, true, { signal: ac.signal }).catch(() => false);
    if (!done) return;
  }
  res.end('ok\n');
});

server.requestTimeout = 30_000;   // at most 30s to receive the whole request
server.keepAliveTimeout = 65_000; // higher than the load balancer's idle timeout (AWS ALB: 60s)
server.listen(3000, '127.0.0.1', () => console.log('http://127.0.0.1:3000'));
```

Run `curl -m 1 http://127.0.0.1:3000/report`: curl gives up after 1 second, the server prints `GET /report aborted 1004.2ms` and stops generating the report instead of finishing it for a client that is no longer waiting. For shutting a server down properly (`server.close()`, waiting for in-flight requests), see the Process lifecycle, graceful shutdown lesson.

## Common mistakes

- **Forgetting `res.end()` in one `if` branch.** The client hangs until it times out. Conversely, sending the response twice (a missing `return` after `res.end()`) gives `ERR_HTTP_HEADERS_SENT`.
- **An `async` handler with no outer `try/catch`.** One request with bad JSON is enough to crash the whole server, along with every other request in flight.
- **Reading the body with no size limit**, or using `json(req)` from `stream/consumers` on a public endpoint. This is a very easy DoS hole to exploit.
- **Setting `Content-Length` to `string.length`.** With Vietnamese (or any non-ASCII text), the byte count is larger than the character count, and the client receives a truncated body.
- **Returning 404 for a wrong method, or 200 with `{ error: ... }` in the body.** Clients, caches and monitoring systems all rely on the status code.
- **A `keepAliveTimeout` shorter than the load balancer's idle timeout**, leading to random 502s.
- **Doing CPU-heavy work directly in the handler.** Every other request has to wait (see the What is Node.js lesson).

## Interview questions

**1. What are `req` and `res` in `node:http`? Why is there no ready-made `req.body` like in Express?**

> Hint: `req` is an `IncomingMessage`, a Readable stream; `res` is a `ServerResponse`, a Writable stream. When the handler is called, Node has only finished parsing the **headers**; the body may still be on its way. Node doesn't collect the body for you because it can't know what you want: parse JSON, stream a 1GB file to disk, or reject it right away for being too large. `express.json()` is just middleware that reads the stream, checks `content-type` and the size limit, then assigns `req.body`.

**2. What happens when a handler throws? How do you keep one failing request from taking down the whole server?**

> Hint: A synchronous error becomes an `uncaughtException`, a rejected Promise becomes an `unhandledRejection`. Both make the process exit (for `unhandledRejection` this is the default since Node 15), and every in-flight request is cut off. The fix: one `try/catch` around the entire request-handling pipeline, mapping known errors to the right status, and logging unknown ones before returning 500. If `res.headersSent` is already true, `res.destroy()` is the only option left. Frameworks do this via error middleware (Express) or exception filters (NestJS). You still need multiple instances and a process manager, because on a genuine bug the process should still crash.

**3. What does `ERR_HTTP_HEADERS_SENT` mean, and what usually causes it?**

> Hint: The status and headers have already been locked in or sent, but the code still tries to set a header or send a response again. Common causes: a missing `return` after `res.end()`/`res.json()`; Express middleware that calls `next()` and then also sends a response itself; a callback or Promise running both branches; an error handler trying to send a 500 after part of the body was already streamed. The fix: always `return` when sending a response, and check `res.headersSent` in the error handler.

**4. What is keep-alive? Why does a Node app behind an AWS ALB occasionally return 502?**

> Hint: Keep-alive keeps the TCP connection open for reuse across requests, avoiding a new TCP/TLS handshake each time. Node closes idle connections after `keepAliveTimeout` (5s by default), while the ALB keeps idle connections for up to 60s. If Node closes one at the exact moment the ALB sends a new request on it, the ALB gets a reset and returns 502. The fix: set `server.keepAliveTimeout` higher than the LB's idle timeout, for example 65s. Also keep `requestTimeout`/`headersTimeout` reasonable to defend against clients that deliberately send slowly (Slowloris), especially when there is no reverse proxy in front.

**5. When would you use `node:http` directly instead of Express/NestJS?**

> Hint: When you need a very small service with few dependencies (health check, webhook receiver, SSE proxy, a sidecar exposing metrics), when you need full control over streaming or performance, or when writing a library/framework. For business APIs with many routes, validation, auth and DI, a framework saves effort and reduces bugs. Even so, understanding `node:http` helps you debug what frameworks can't hide: headers already sent, hanging requests, timeouts, backpressure.

## Exercises

1. Add `PATCH /contracts/:id` (only `title` and `status` may change, with `status` one of `draft`, `signed`, `cancelled`) and `DELETE /contracts/:id` returning 204 with no body.
2. Support `?limit=` and `?offset=` on `GET /contracts`. Values that aren't non-negative integers return 400 with a clear message.
3. Give every request an `x-request-id`: take it from the header if the client sent one, otherwise generate it with `randomUUID()`. Return it in a response header, and log `method url status durationMs requestId` when the response finishes.
4. Write tests with `node:test` + `fetch`: start the server on port 0 in `before`, close it in `after`, and check the 201, 400, 404, 405, 413 and 415 cases.
5. Create the server with `http.createServer({ headersTimeout: 5000, connectionsCheckingInterval: 1000 }, handler)`. Use `nc localhost 3000`, type `GET / HTTP/1.1` and then send nothing else. Observe the server respond 408 after about 5 seconds. Try again with the default `connectionsCheckingInterval` (30s) and explain the difference.

## Further reading

- [Node.js: HTTP](https://nodejs.org/api/http.html)
- [Node.js Learn: Anatomy of an HTTP Transaction](https://nodejs.org/en/learn/http/anatomy-of-an-http-transaction)
- [Node.js: server.keepAliveTimeout](https://nodejs.org/api/http.html#serverkeepalivetimeout)
- [Node.js: URL](https://nodejs.org/api/url.html)
- [MDN: HTTP response status codes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status)
