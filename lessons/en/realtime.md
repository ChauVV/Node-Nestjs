## Goals

- Compare polling, long polling, Server-Sent Events (SSE), and WebSocket, and choose the right one for each problem.
- Write an SSE server with `node:http` and a WebSocket server with the `ws` library, with heartbeats and authentication.
- Scale realtime connections across multiple instances with Redis pub/sub.
- Handle operational issues: proxy buffering, idle timeouts, reconnects, slow clients.

## Concepts

| | Short polling | Long polling | SSE | WebSocket |
|---|---|---|---|---|
| Data direction | Client asks | Client asks, server holds until there is data | Server → client | Bidirectional |
| Protocol | HTTP | HTTP | HTTP (one long-lived response) | HTTP Upgrade → WS frames |
| Automatic reconnect | Not needed | Write it yourself | **Built in** (`EventSource`, `Last-Event-ID`) | Write it yourself |
| Data | Anything | Anything | Text only (UTF-8) | Text and binary |
| Through proxies/LBs | Easy | Easy | Easy (buffering must be turned off) | Needs Upgrade support |

**Long polling**: the client sends a request, the server holds it until there is an event or about 30 seconds pass, and once the client receives the response it asks again right away. This works everywhere, but every message costs a request, and it's easy to miss events that happen between two requests.

**SSE** is an HTTP response with `Content-Type: text/event-stream` that never ends. The server writes chunks like this:

```text
id: 40
event: progress
data: {"jobId":"42","progress":40}

```

Each message ends with a blank line. `retry:` sets the reconnect time, and a line starting with `:` is a comment, commonly used as a heartbeat. When the connection drops, the browser reconnects automatically and sends a `Last-Event-ID` header, so the server knows where to resume from. The OpenAI and Anthropic APIs also stream tokens over SSE (see the AI integration lesson).

**WebSocket** starts with an HTTP request carrying the `Upgrade: websocket` header. The server responds with `101 Switching Protocols`, after which both sides send frames freely (text, binary, and ping/pong control frames). You have to build reconnects, message IDs, and "rooms" yourself (or use Socket.IO or a Nest gateway).

### When to choose what

- **Job progress (OCR 0→100%), notifications, LLM token streaming, dashboards** → **SSE**. It's simple, it's still HTTP so you can reuse middleware, cookie auth, and logging, and reconnect comes built in.
- **Collaborative contract editing, chat, showing who is viewing a document (presence)** → **WebSocket**, because the client sends data upstream continuously.
- **Infrequent updates, limited infrastructure** → polling, the boring but reliable option.

SSE limitations to be aware of:
- `EventSource` **can't set arbitrary headers** such as `Authorization`. Use cookies, or read the stream yourself with `fetch()` + `ReadableStream`.
- Over HTTP/1.1, browsers only open **6 connections per domain**, shared across all tabs. Use HTTP/2 to avoid this limit.

### Heartbeats and "half-open" connections

Load balancers and NATs cut idle connections after a while (AWS ALB defaults to 60s, nginx `proxy_read_timeout` to 60s). Conversely, when a client disappears without sending a FIN (Wi-Fi drops, the phone goes to sleep), the server has no idea and holds the socket forever. Each such socket is a memory leak. The fix is a **heartbeat**: for WebSocket, `ping` every 30s, and `terminate()` if no `pong` comes back. For SSE, write `: ping` every 15–30s.

### Scaling across multiple instances

```text
Client A ──ws──► Instance 1 ──PUBLISH──►┐
                                         Redis pub/sub
Client B ──ws──► Instance 2 ◄─SUBSCRIBE──┘   (each instance receives and sends to ITS OWN clients)
```

Clients A and B are connected to two different instances. An event raised on instance 1 has to reach B. Each instance subscribes to a Redis channel. When an event occurs, whichever instance it's on only does a `PUBLISH`, and then all instances (including itself) receive it and send it to their own clients.

- Pub/sub is **at-most-once**: if an instance loses its Redis connection for a few seconds, it loses messages. Clients must **resync** on reconnect (reload state, or use `Last-Event-ID`). If you need more durability, use Redis Streams.
- For job progress, BullMQ's `QueueEvents` already reads from a Redis Stream, so every instance receives the events.
- **Sticky sessions** aren't needed for plain WebSocket/SSE (there is only one long-lived connection). They are only needed for Socket.IO when it falls back to long polling. Socket.IO and Nest gateways have `@socket.io/redis-adapter`, which does the fan-out for you.

## Examples

SSE reporting OCR progress, using only `node:http`. Run it and then try `curl -N http://localhost:3000/jobs/42/events`:

```js
// sse.mjs
import http from 'node:http';

http
  .createServer((req, res) => {
    const match = req.url.match(/^\/jobs\/([\w-]+)\/events$/);
    if (!match) return res.writeHead(404).end();
    const jobId = match[1];

    // On reconnect, the browser automatically sends the last id it received
    let progress = Number(req.headers['last-event-id'] ?? 0);
    if (progress >= 100) return res.writeHead(204).end(); // 204 = tells EventSource to stop reconnecting

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // turn off buffering when going through nginx
    });
    res.write('retry: 3000\n\n'); // if the connection drops, the client reconnects after 3s

    const send = (event, data) =>
      res.write(`id: ${progress}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    // Simulated OCR job; in practice this comes from BullMQ QueueEvents or Redis pub/sub
    const tick = setInterval(() => {
      progress += 20;
      send('progress', { jobId, progress });
      if (progress >= 100) {
        send('done', { jobId, pages: 12 });
        res.end();
      }
    }, 500);

    // A comment line (starting with ':') keeps the connection alive through proxies/LBs
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);

    // Use res 'close' (not req): fires when the client disconnects OR when we call end()
    res.on('close', () => {
      clearInterval(tick);
      clearInterval(heartbeat);
    });
  })
  .listen(3000, () => console.log('http://localhost:3000/jobs/42/events'));
```

On the browser side (React):

```js
const es = new EventSource(`/jobs/${jobId}/events`, { withCredentials: true });
es.addEventListener('progress', (e) => setProgress(JSON.parse(e.data).progress));
es.addEventListener('done', () => es.close()); // without close, EventSource will reconnect on its own
```

Try `curl -N -H 'Last-Event-ID: 60' ...` to see the server resume from 80. With `Last-Event-ID: 100`, the server returns `204`.

WebSocket with `ws` (`npm i ws`). This example authenticates **before** the upgrade, and has per-contract "rooms", a heartbeat, and a message size limit:

```js
// ws-server.mjs
import http from 'node:http';
import { WebSocketServer } from 'ws';

const server = http.createServer((req, res) => res.end('ok'));
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  // In practice: verify a session cookie or a short-lived ticket, and check req.headers.origin
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  if (token !== 'dev-token') {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', console.error);
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return ws.close(1003, 'invalid json');
    }
    if (msg.type === 'join') ws.room = `contract:${msg.contractId}`; // in practice: check permissions!
    if (msg.type === 'comment') broadcastLocal(ws.room, { type: 'comment', text: msg.text });
  });
});

function broadcastLocal(room, payload) {
  const data = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.room === room && client.readyState === client.OPEN) client.send(data);
  }
}

// Heartbeat: any client that hasn't answered with a pong since the previous round gets terminated
const interval = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
wss.on('close', () => clearInterval(interval));

server.listen(3000, () => console.log('ws://localhost:3000/?token=dev-token'));
```

Node 22 has a built-in global `WebSocket` client, so you can test without installing anything else:

```js
// ws-client.mjs
const ws = new WebSocket('ws://localhost:3000/?token=dev-token');
ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'join', contractId: 7 }));
  ws.send(JSON.stringify({ type: 'comment', text: 'Clause 5.2 needs revising' }));
};
ws.onmessage = (e) => console.log('received:', e.data);
```

Fan-out across multiple instances with Redis pub/sub (`npm i ioredis`). Add this snippet to `ws-server.mjs`, then call `broadcast()` instead of `broadcastLocal()` in the `message` handler:

```js
import Redis from 'ioredis';

const pub = new Redis();
const sub = pub.duplicate(); // a connection in SUBSCRIBE mode can't run other commands

await sub.subscribe('contract-events');
sub.on('message', (_channel, raw) => {
  const { room, payload } = JSON.parse(raw);
  broadcastLocal(room, payload); // each instance only sends to its own clients
});

const broadcast = (room, payload) => pub.publish('contract-events', JSON.stringify({ room, payload }));
```

## Common mistakes

- **Creating a separate `QueueEvents` or Redis subscriber for every SSE connection.** 10k clients become 10k Redis connections. Each process should have **one** subscriber, and fan out in memory via a `Map<jobId, Set<res>>`.
- **Forgetting to clean up when a client disconnects.** Leftover intervals, listeners, and `Map` entries cause memory leaks (see the Performance lesson). Always clean up in `res.on('close')` or `ws.on('close')`.
- **A proxy buffering the SSE response.** The client receives everything at once at the end. With nginx, set `proxy_buffering off` or the `X-Accel-Buffering: no` header. Also turn off compression for `text/event-stream`.
- **Not checking `Origin` when authenticating WebSockets with cookies.** A malicious page can open a WebSocket to your server using the victim's cookies (Cross-Site WebSocket Hijacking).
- **Putting a long-lived JWT in the query string.** The token ends up in the proxy's access logs. Use a short-lived, single-use ticket obtained through an authenticated API.
- **Not handling slow clients.** `ws.send()` keeps accepting data even when the client's network is slow, so `bufferedAmount` keeps growing. Check it and disconnect the client when it exceeds a threshold. With SSE, `res.write()` returning `false` is the equivalent signal (see the Streams lesson).
- **A deploy making tens of thousands of clients reconnect at the same time.** Clients should reconnect with exponential backoff and jitter.

## Interview questions

**1. Would you choose SSE or WebSocket to report contract processing progress? Why?**

> Hint: SSE, because the data only flows one way, from the server. SSE runs over plain HTTP, so you can reuse cookie auth, middleware, logging, and HTTP/2, and it has built-in reconnect along with `Last-Event-ID`. WebSocket is worth it when the client sends data upstream continuously with low latency (collaborative editing, chat, presence) or you need to transfer binary data. You can use both: SSE for notifications, WebSocket for the editing screen.

**2. How do you scale WebSocket to 10 instances behind a load balancer?**

> Hint: Each instance holds its own clients' connections. Events are published through a shared broker (Redis pub/sub, Redis Streams, NATS), and each instance fans out to its local clients. With Socket.IO, use the redis adapter. Things to watch for: pub/sub can lose messages so clients must resync on reconnect; file descriptor limits (`ulimit`); memory per connection; the LB's idle timeout; rolling deploys combined with jittered reconnects. Sticky sessions are only needed when there is a long-polling fallback.

**3. Why do you need a heartbeat when TCP already has keepalive?**

> Hint: The OS default TCP keepalive is usually 2 hours, and it doesn't pass through L7 proxies. LBs and NATs cut idle connections after about 60s. An application-level ping/pong both keeps the connection "active" and detects half-open connections (the client has already gone) so you can `terminate()` them and free memory. Clients also use heartbeats to detect a dead server and reconnect.

**4. How do you authenticate WebSocket and SSE?**

> Hint: Authenticate during the handshake, before `handleUpgrade`, with a session cookie (plus an `Origin` check) or a short-lived, single-use ticket in the query string. Check permissions per room or document on `join`, not just at connect time. Connections outlive tokens, so you must close the connection when the token expires or when permissions are revoked (listen for revoke events). `EventSource` can't send an `Authorization` header, so use cookies, or use `fetch` to read the stream.

**5. How does long polling differ from short polling, and when should you still use it?**

> Hint: Short polling asks periodically, so it costs requests and has latency equal to the polling interval. Long polling holds the request until there is data, so latency is lower and it gets through any proxy or firewall that blocks Upgrade. It's still worth using when an enterprise environment blocks WebSocket or SSE, when updates are infrequent, or as a fallback (which is exactly what Socket.IO does).

## Exercises

1. Open `sse.mjs` with `EventSource` in the browser. Stop the server midway and start it again, and observe in DevTools that the new request carries the `Last-Event-ID` header.
2. Connect SSE to BullMQ: a single `QueueEvents` per process, and a `Map<jobId, Set<res>>` to send `progress` events to the right clients (use `ocr-queue.mjs` from the Background jobs with BullMQ lesson).
3. Run two copies of `ws-server.mjs` on ports 3000 and 3001 with Redis pub/sub. A client connected to 3000 must receive comments sent by a client connected to 3001.
4. Simulate a slow client: send 10 MB messages continuously, monitor `ws.bufferedAmount`, and `terminate()` when it exceeds 1 MB.

## Further reading

- [MDN: Using server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
- [HTML Standard: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [ws: README (heartbeat, noServer, auth)](https://github.com/websockets/ws)
- [Node.js: WebSocket global](https://nodejs.org/api/globals.html#class-websocket)
- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways)
- [Redis: Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)
