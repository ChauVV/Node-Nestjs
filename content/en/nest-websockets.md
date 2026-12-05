## Goals

- Write a gateway with `@WebSocketGateway`, `@SubscribeMessage`, `@MessageBody`, `@ConnectedSocket`, and know the three ways to answer a client: ack, `WsResponse`, emit.
- Use Socket.IO rooms and namespaces to reach the right people, together with the lifecycle hooks `OnGatewayInit`, `OnGatewayConnection`, `OnGatewayDisconnect`.
- Authenticate the handshake in the right place, authorize each message with a guard, validate with pipes and report errors with `WsException`.
- Choose between the Socket.IO and `ws` adapters, and scale to several instances with the Redis IO adapter.
- Use Nest's `@Sse()` for one-way data streams.

## Concepts

The Realtime: WebSocket and Server-Sent Events lesson covered the protocols, heartbeats and fan-out over Redis pub/sub in plain Node. In Nest you no longer handle `upgrade` yourself, loop over `wss.clients` or parse JSON by hand. A **gateway** is a provider with decorators. Nest binds its handlers to the socket server through an **adapter**: `IoAdapter` (`@nestjs/platform-socket.io`) by default, or `WsAdapter` (`@nestjs/platform-ws`). A gateway uses DI like any service, and guards, interceptors, pipes and filters all apply to each message.

| Decorator / interface | Role |
|---|---|
| `@WebSocketGateway(port?, options?)` | Marks the class as a gateway. Without a port it shares the app's HTTP server. Common options: `namespace`, `cors`, `transports`, `path`. |
| `@WebSocketServer()` | Injects the Socket.IO `Server`, or the `Namespace` if the gateway declares a `namespace`. |
| `@SubscribeMessage('event')` | Handler for one event the client sends. |
| `@MessageBody(key?, ...pipes)` | Gets the payload (or one of its fields), and can take pipes. |
| `@ConnectedSocket()` | Gets the `Socket` of the client sending the message. |
| `@Ack()` | Gets the ack callback so you call it yourself, instead of letting Nest send the return value. |
| `OnGatewayInit` / `OnGatewayConnection` / `OnGatewayDisconnect` | The hooks `afterInit(server)`, `handleConnection(client)`, `handleDisconnect(client)`. |

A gateway is declared in the module's `providers`, not in `controllers`. Nest middleware (`consumer.apply()`) does **not** run for WebSockets.

### Answering the client

- **Return a value**: with Socket.IO, the value is sent through the **ack**, that is the callback the client passed to `emit` (or the result of `emitWithAck`). An ack can only be sent once, and plain WebSocket has no acks.
- **Return `{ event, data }`** (the `WsResponse` type): Nest `emit`s that event back to **the very client** that sent the message. Return an `Observable` and every value becomes a response.
- **Sending to others**: `this.server.to(room).emit()` (the whole room), `client.to(room).emit()` (the room except the sender), `this.server.emit()` (everyone, rarely what you want).

### Rooms and namespaces

| | Namespace | Room |
|---|---|---|
| Who decides | The client picks it when connecting: `io('/contracts')` | The server: `socket.join()`, `socket.leave()` |
| Used for | Separating feature areas, each namespace has its own middleware and handlers | Dynamic groups: one contract, one chat, one user |
| How many | Few, fixed in code | Many, created and destroyed constantly at almost no cost |

Every socket is automatically in a room named after its `socket.id`, and leaves all rooms when it disconnects. A common pattern: on connection, have the socket join `user:<id>`. To notify a user on every tab and device, just `server.to('user:7').emit(...)`. Rooms are managed by the server, so you **must check permissions on join**: a client asking to enter `contract:42` must be allowed to view contract 42.

### Authenticating the handshake

`handleConnection()` **does not hold back** the client's messages: if the hook is async (verifying a token, querying the DB), messages that arrive while it waits are still handled. Authenticating there and then calling `client.disconnect()` leaves a gap. The right place is connection-level middleware:

- Socket.IO: `server.use((socket, next) => ...)` in `afterInit()`. The middleware runs **before** the connection is accepted. Call `next(new Error('unauthorized'))` and the client gets a `connect_error` event.
- `WsAdapter`: use the `verifyClient` option of `@WebSocketGateway()`.

The client sends the token with `io(url, { auth: { token } })`, and the server reads it from `socket.handshake.auth.token`. The token travels in the CONNECT packet rather than in the URL, so it doesn't end up in the proxy's access log. Keep the user in `socket.data.user`. Remember that the connection outlives the token: disconnect when the token expires or when access is revoked.

### Guards, pipes, filters and `WsException`

- **Guards** only run for `@SubscribeMessage` handlers, not on connection. Inside a guard use `ctx.switchToWs().getClient()` and `getData()`. When a guard returns `false`, Nest throws `WsException('Forbidden resource')`. Guards run before pipes, so the data they see is **not validated yet**.
- The default **exception filter** (`BaseWsExceptionFilter`) sends errors to the client on the `'exception'` event: `{ status: 'error', message, cause: { pattern, data } }`. Only a `WsException` keeps its message. Every other error, **including `HttpException`s** such as `ValidationPipe`'s `BadRequestException` or a `NotFoundException` from a service, becomes `Internal server error`.
- So for WS, configure `ValidationPipe` with an `exceptionFactory` that returns a `WsException`, or write your own filter that turns an `HttpException` into your error payload.
- When a handler throws, the ack is **never called**. A client that uses acks must set a timeout, and listen to the `'exception'` event.

### Socket.IO or ws

| | Socket.IO (`IoAdapter`) | ws (`WsAdapter`) |
|---|---|---|
| Protocol | Its own (Engine.IO over WebSocket or long polling). The client must use `socket.io-client` | Standard WebSocket: browsers, mobile, Node 22's global `WebSocket` can all connect |
| Rooms, namespaces, acks, auto reconnect | Built in | None. Use `path` instead of namespaces |
| Message format | Event name + payload, binary supported | JSON `{ "event": "...", "data": ... }` by default, changeable with `messageParser` |
| Several instances | `@socket.io/redis-adapter` | Build pub/sub yourself as in the Realtime lesson |

Choose ws when the clients aren't your own browser app (IoT devices, partners) or you need minimal overhead. Choose Socket.IO when you want rooms, acks and reconnection out of the box. The two are **not compatible**: a plain `WebSocket` client cannot connect to a Socket.IO server.

### Scaling with the Redis IO adapter

`server.to(room).emit()` on instance 1 only reaches sockets connected to instance 1. The Redis adapter publishes every broadcast to Redis, and each instance receives it and sends it to its local sockets. Thanks to that, `fetchSockets()`, `socketsJoin()` and `disconnectSockets()` also work across the cluster. If long polling is allowed (Socket.IO's default), all HTTP requests of a client must reach **the same instance**, so you need sticky sessions at the load balancer. The simpler way is to use only `transports: ['websocket']`. A process without a gateway (a queue worker, for example) that wants to push events uses `@socket.io/redis-emitter`.

### SSE in Nest: `@Sse()`

A handler marked `@Sse()` returns an `Observable<MessageEvent>` (`{ data, type, id, retry }`). Nest sets the `text/event-stream` and `X-Accel-Buffering: no` headers, serializes each event, generates an `id` if you don't set one, and unsubscribes when the client disconnects. It is a regular HTTP route, so guards, interceptors and cookie auth all work. Nest does **not** send heartbeats for you; `merge` in an `interval` yourself. Nest 12 adds a `comment` field (a `: ...` line in the stream), `@SseSignal()` to get an `AbortSignal` for releasing resources, and the `maxPendingDataLength` option to drop clients that read too slowly.

## Examples

Setup: `npm i @nestjs/websockets @nestjs/platform-socket.io @socket.io/redis-adapter ioredis class-validator class-transformer`. The example is a contract comments screen: the client joins a room per contract, posts comments, and receives status update events. `ContractsService` here is a demo with two methods: `verifyToken(token)` returns a user `{ id, name }` or `null`, and `canAccess(userId, contractId)` (in reality, verify a JWT and query the DB, see the Authentication and authorization: Passport, JWT, RBAC lesson). `ContractEventsService` wraps an RxJS `Subject<{ contractId, status }>`: `publish()` calls `next()`, and `updates$` is `asObservable()`. It only lives in one process; with several instances, replace it with Redis pub/sub.

```ts
// src/contracts/contract-access.guard.ts
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { ContractsService } from './contracts.service.js';

@Injectable()
export class ContractAccessGuard implements CanActivate {
  constructor(private readonly contracts: ContractsService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const client = ctx.switchToWs().getClient<Socket>();
    const { contractId } = ctx.switchToWs().getData<{ contractId?: unknown }>() ?? {};
    // Guards run before pipes: the data isn't validated yet
    if (typeof contractId !== 'number') throw new WsException('Invalid contractId');
    return this.contracts.canAccess(client.data.user.id, contractId); // false → 'Forbidden resource'
  }
}
```

```ts
// src/contracts/contracts.gateway.ts
import { Logger, UseGuards, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayInit,
  SubscribeMessage, WebSocketGateway, WebSocketServer, WsException,
} from '@nestjs/websockets';
import { IsInt, IsString, Length, Min } from 'class-validator';
import type { Namespace, Socket } from 'socket.io';
import { ContractAccessGuard } from './contract-access.guard.js';
import { ContractEventsService } from './contract-events.service.js';
import { ContractsService } from './contracts.service.js';

class CommentDto {
  @IsInt() @Min(1) contractId: number;
  @IsString() @Length(1, 2000) text: string;
}

// An HttpException (BadRequestException) becomes "Internal server error" over WS → use WsException
const wsValidation = new ValidationPipe({
  exceptionFactory: (errors) =>
    new WsException({ status: 'error', message: 'Invalid payload', fields: errors.map((e) => e.property) }),
});

@WebSocketGateway({
  namespace: '/contracts',
  cors: { origin: ['http://localhost:5173'], credentials: true },
  transports: ['websocket'], // no long polling: scaling needs no sticky sessions
})
@UseGuards(ContractAccessGuard) // applies to every @SubscribeMessage, NOT to the connection
export class ContractsGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(ContractsGateway.name);
  @WebSocketServer() private readonly server: Namespace;

  constructor(
    private readonly contracts: ContractsService,
    private readonly events: ContractEventsService,
  ) {}

  afterInit(server: Namespace) {
    // Socket.IO middleware: runs BEFORE the connection is accepted
    server.use(async (socket, next) => {
      const user = await this.contracts.verifyToken(socket.handshake.auth.token);
      if (!user) return next(new Error('unauthorized')); // the client gets 'connect_error'
      socket.data.user = user;
      next();
    });
    // Server-side events (status changes, finished jobs) → push into the contract's room
    this.events.updates$.subscribe((u) => this.server.to(`contract:${u.contractId}`).emit('contract.updated', u));
  }

  async handleConnection(client: Socket) {
    await client.join(`user:${client.data.user.id}`); // to reach every tab and device of the user
    this.logger.log(`${client.data.user.name} connected (${client.id})`);
  }

  @SubscribeMessage('join')
  async join(@ConnectedSocket() client: Socket, @MessageBody('contractId') contractId: number) {
    await client.join(`contract:${contractId}`); // the guard has already checked access
    return { ok: true }; // the return value → the client's ack
  }

  @SubscribeMessage('comment')
  comment(@ConnectedSocket() client: Socket, @MessageBody(wsValidation) dto: CommentDto) {
    const room = `contract:${dto.contractId}`;
    if (!client.rooms.has(room)) throw new WsException('Join before commenting');
    const comment = { ...dto, author: client.data.user.name, at: new Date().toISOString() };
    client.to(room).emit('comment', comment); // the whole room except the sender
    return { ok: true, at: comment.at };
  }
}
```

SSE for a screen that only needs to watch the status, fed by the same event source as the gateway:

```ts
// src/contracts/contract-events.controller.ts
import { Body, Controller, type MessageEvent, Param, ParseIntPipe, Post, Sse } from '@nestjs/common';
import { Observable, filter, interval, map, merge } from 'rxjs';
import { ContractEventsService } from './contract-events.service.js';

@Controller('contracts')
export class ContractEventsController {
  constructor(private readonly events: ContractEventsService) {}

  @Sse(':id/events') // GET /contracts/42/events: a regular HTTP route, guards and cookie auth work
  stream(@Param('id', ParseIntPipe) id: number): Observable<MessageEvent> {
    const updates = this.events.updates$.pipe(
      filter((u) => u.contractId === id),
      map((u): MessageEvent => ({ type: 'contract.updated', data: u })),
    );
    const heartbeat = interval(15_000).pipe(map((): MessageEvent => ({ comment: 'ping' }))); // Nest 12
    return merge(updates, heartbeat); // client disconnects → Nest unsubscribes, the interval stops
  }

  @Post(':id/status') // demo: simulate a server-side event
  setStatus(@Param('id', ParseIntPipe) id: number, @Body() body: { status: string }) {
    this.events.publish({ contractId: id, status: body.status });
    return { ok: true };
  }
}
```

The Redis adapter to broadcast across instances:

```ts
// src/common/redis-io.adapter.ts
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter>;

  async connectToRedis(url: string) {
    const pubClient = new Redis(url);
    const subClient = pubClient.duplicate(); // a connection in SUBSCRIBE mode can't run other commands
    await Promise.all([pubClient.ping(), subClient.ping()]); // fail right at startup if Redis is down
    this.adapterConstructor = createAdapter(pubClient, subClient);
  }

  createIOServer(port: number, options?: ServerOptions): Server {
    const server: Server = super.createIOServer(port, options);
    server.adapter(this.adapterConstructor); // every namespace broadcasts through Redis
    return server;
  }
}
```

In `main.ts`, before `app.listen()`: `const adapter = new RedisIoAdapter(app); await adapter.connectToRedis(process.env.REDIS_URL); app.useWebSocketAdapter(adapter);`. `ContractsModule` declares `controllers: [ContractEventsController]` and `providers: [ContractsGateway, ContractsService, ContractEventsService]`. A test client:

```js
// client.mjs — npm i socket.io-client
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000/contracts', {
  auth: { token: 'dev-token' }, // travels in the CONNECT packet, not in the URL
  transports: ['websocket'],
});
socket.on('connect_error', (err) => console.error('rejected:', err.message)); // "unauthorized"
socket.on('exception', (err) => console.error('error:', err)); // WsException, guard refusal...
socket.on('contract.updated', (u) => console.log('update:', u));

socket.on('connect', async () => {
  // A failing handler sends no ack: always set a timeout, never wait forever
  console.log(await socket.timeout(5000).emitWithAck('join', { contractId: 42 }));
  console.log(await socket.timeout(5000).emitWithAck('comment', { contractId: 42, text: 'Clause 5.2 needs changes' }));
});
```

Open `curl -N localhost:3000/contracts/42/events` in one terminal, then send `curl -X POST -H 'content-type: application/json' -d '{"status":"SIGNED"}' localhost:3000/contracts/42/status`. Both the SSE stream and the Socket.IO clients in room `contract:42` receive the event.

## Common mistakes

- **Authenticating in `handleConnection()` and then calling `disconnect()`.** The hook doesn't hold back messages, so the client can send messages while its token is still being checked. Use `server.use()` in `afterInit()`, or `verifyClient` with `WsAdapter`.
- **Believing that `@UseGuards()` on a gateway also protects the connection.** Guards only run for `@SubscribeMessage` handlers.
- **Throwing `NotFoundException` or using the default `ValidationPipe` in a gateway.** The client only gets `Internal server error`. Use `WsException`, an `exceptionFactory`, or your own filter.
- **`this.server.emit()` when you meant to send to a group.** Contract data leaks to every connected user. Always send to rooms, and check permissions on join.
- **Scaling to several instances without the Redis adapter**, or enabling long polling without sticky sessions. Symptoms: only clients on the same instance get the event, or `Session ID unknown` errors.
- **Injecting a `Scope.REQUEST` provider into a gateway.** A gateway holds a real socket server, so it must be a singleton. Keep per-client context in `socket.data`.
- **A client calling `emitWithAck` without a timeout.** When the handler throws, the ack never arrives and the promise hangs forever.

## Interview questions

**1. What is a gateway in NestJS, and how does it differ from a controller?**

> Hint: A gateway is a provider marked with `@WebSocketGateway`, whose `@SubscribeMessage` methods are bound to the socket server by the adapter (Socket.IO or ws). It uses DI like a service, and guards, interceptors, pipes and filters apply to each message (context type `ws`, read with `switchToWs()`). Differences from a controller: it is declared in `providers`, has no routes or status codes, errors must be `WsException`s, Nest middleware doesn't run, and a gateway is always a singleton (no request scope).

**2. Where do you authenticate a Socket.IO connection in Nest? Why not in `handleConnection`?**

> Hint: With a `server.use()` middleware registered in `afterInit()`. The middleware runs before the connection is accepted, and `next(new Error(...))` makes the client receive `connect_error`. `handleConnection` doesn't hold back messages, so while an async hook is verifying the token, the client can already send messages. The token is sent in the handshake's `auth`, and the user is stored in `socket.data`. On top of that, authorize each room on join with a guard, and disconnect when the token expires or is revoked.

**3. How do you scale a gateway to several instances? When do you need sticky sessions?**

> Hint: Use `@socket.io/redis-adapter` through a custom `IoAdapter`: each broadcast is published to Redis, and every instance receives it and sends it to its local sockets. To reach all devices of a user, join a `user:<id>` room on connection and let the adapter handle the other instances. Sticky sessions are needed when long polling is enabled, because the HTTP requests of one session must reach the same instance. With the `websocket` transport only, they aren't needed. Also note: pub/sub can lose messages, so clients must resync on reconnect, and reconnects need jitter during deploys.

**4. What does the client get when a WebSocket handler throws? How do you return meaningful validation errors?**

> Hint: `BaseWsExceptionFilter` emits an `'exception'` event with `{ status: 'error', message, cause }`. Only a `WsException` keeps its message; other errors (including `HttpException`s) become `Internal server error` and are logged. The ack is not called, so the client needs a timeout. For validation, set `ValidationPipe`'s `exceptionFactory` to return a `WsException` listing the invalid fields, or write your own `@Catch()` filter that calls `client.emit` with your team's error format.

**5. When do you use `@Sse()` instead of a gateway?**

> Hint: When data only flows from the server down: job progress, notifications, streaming LLM tokens. SSE is plain HTTP, so it reuses guards, cookie auth, interceptors and logging, works well over HTTP/2, and the browser reconnects automatically with `Last-Event-ID`. In Nest you just return an `Observable<MessageEvent>`, and Nest unsubscribes when the client disconnects. A gateway is worth it when the client sends constantly (chat, co-editing, presence) or you need rooms and acks.

## Exercises

1. Add `leave` and `typing` (the client is typing) events. `typing` only goes to the others in the room and needs no ack. Try using `@Ack()` to call the ack yourself in `join`.
2. Write your own `WsExceptionFilter` with `@Catch()`: an `HttpException` keeps its status and message, unknown errors return `INTERNAL` and are logged together with `client.data.user.id`.
3. Run two instances on ports 3000 and 3001 with `RedisIoAdapter`. A client on 3000 must receive comments sent by a client on 3001. Turn the adapter off and observe what happens.
4. Add an expiry to the demo token. When the token expires, the server disconnects the socket with `client.disconnect(true)`, and the client gets a new token and reconnects.

## Further reading

- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways)
- [NestJS: WebSocket exception filters](https://docs.nestjs.com/websockets/exception-filters)
- [NestJS: WebSocket guards](https://docs.nestjs.com/websockets/guards)
- [NestJS: WebSocket adapters](https://docs.nestjs.com/websockets/adapter)
- [NestJS: Server-Sent Events](https://docs.nestjs.com/techniques/server-sent-events)
- [Socket.IO: Rooms](https://socket.io/docs/v4/rooms/)
- [Socket.IO: Middlewares](https://socket.io/docs/v4/middlewares/)
- [Socket.IO: Redis adapter](https://socket.io/docs/v4/redis-adapter/)
