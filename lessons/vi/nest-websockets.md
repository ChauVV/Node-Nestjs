## Mục tiêu

- Viết gateway bằng `@WebSocketGateway`, `@SubscribeMessage`, `@MessageBody`, `@ConnectedSocket`, và biết ba cách trả lời client: ack, `WsResponse`, emit.
- Dùng room và namespace của Socket.IO để gửi đúng người, cùng các lifecycle hook `OnGatewayInit`, `OnGatewayConnection`, `OnGatewayDisconnect`.
- Xác thực handshake đúng chỗ, phân quyền từng message bằng guard, validate bằng pipe và trả lỗi bằng `WsException`.
- Chọn giữa adapter Socket.IO và `ws`, scale nhiều instance bằng Redis IO adapter.
- Dùng `@Sse()` của Nest cho luồng dữ liệu một chiều.

## Khái niệm

Bài Realtime: WebSocket và Server-Sent Events đã nói về giao thức, heartbeat và fan-out bằng Redis pub/sub ở mức Node thuần. Trong Nest bạn không tự xử lý `upgrade`, không duyệt `wss.clients`, không tự parse JSON nữa. **Gateway** là một provider có decorator. Nest gắn các handler của nó vào socket server thông qua một **adapter**: mặc định là `IoAdapter` (`@nestjs/platform-socket.io`), hoặc `WsAdapter` (`@nestjs/platform-ws`). Gateway dùng DI như service bình thường, và guard, interceptor, pipe, filter đều áp dụng được cho từng message.

| Decorator / interface | Vai trò |
|---|---|
| `@WebSocketGateway(port?, options?)` | Đánh dấu class là gateway. Không truyền port thì dùng chung HTTP server của app. Option hay dùng: `namespace`, `cors`, `transports`, `path`. |
| `@WebSocketServer()` | Inject `Server` của Socket.IO, hoặc `Namespace` nếu gateway khai báo `namespace`. |
| `@SubscribeMessage('event')` | Handler cho một event client gửi lên. |
| `@MessageBody(key?, ...pipes)` | Lấy payload (hoặc một field của nó), có thể gắn pipe. |
| `@ConnectedSocket()` | Lấy `Socket` của client đang gửi message. |
| `@Ack()` | Lấy callback ack để tự gọi, thay vì để Nest gửi giá trị return. |
| `OnGatewayInit` / `OnGatewayConnection` / `OnGatewayDisconnect` | Các hook `afterInit(server)`, `handleConnection(client)`, `handleDisconnect(client)`. |

Gateway khai báo trong `providers` của module, không phải `controllers`. Nest middleware (`consumer.apply()`) **không** chạy cho WebSocket.

### Trả lời client

- **Return một giá trị**: với Socket.IO, giá trị đó được gửi qua **ack**, tức callback client truyền khi `emit` (hoặc kết quả của `emitWithAck`). Ack chỉ gửi được một lần, và WebSocket thuần không có ack.
- **Return `{ event, data }`** (kiểu `WsResponse`): Nest `emit` event đó về **chính client** vừa gửi. Return một `Observable` thì mỗi giá trị là một response.
- **Gửi cho người khác**: `this.server.to(room).emit()` (cả room), `client.to(room).emit()` (cả room trừ người gửi), `this.server.emit()` (tất cả, hiếm khi đúng).

### Room và namespace

| | Namespace | Room |
|---|---|---|
| Ai quyết định | Client chọn khi kết nối: `io('/contracts')` | Server: `socket.join()`, `socket.leave()` |
| Dùng cho | Tách khu vực tính năng, mỗi namespace có middleware và handler riêng | Nhóm động: một hợp đồng, một cuộc chat, một user |
| Số lượng | Ít, cố định trong code | Nhiều, tạo và huỷ liên tục mà gần như không tốn gì |

Mỗi socket tự động nằm trong room trùng `socket.id`, và rời mọi room khi ngắt kết nối. Pattern hay dùng: lúc kết nối, cho socket join `user:<id>`. Muốn thông báo cho một user trên mọi tab và thiết bị, chỉ cần `server.to('user:7').emit(...)`. Room do server quản lý nên **phải kiểm tra quyền khi join**: client xin vào `contract:42` thì phải có quyền xem hợp đồng 42.

### Xác thực handshake

`handleConnection()` **không chặn** message của client: nếu hook này là async (verify token, query DB), các message đến trong lúc chờ vẫn được xử lý. Xác thực ở đó rồi `client.disconnect()` để lại một khe hở. Chỗ đúng là middleware ở tầng kết nối:

- Socket.IO: `server.use((socket, next) => ...)` trong `afterInit()`. Middleware chạy **trước** khi kết nối được chấp nhận. Gọi `next(new Error('unauthorized'))` thì client nhận sự kiện `connect_error`.
- `WsAdapter`: dùng option `verifyClient` trong `@WebSocketGateway()`.

Client gửi token qua `io(url, { auth: { token } })`, server đọc ở `socket.handshake.auth.token`. Token nằm trong gói CONNECT chứ không nằm trong URL, nên không bị ghi vào access log của proxy. Thông tin user lưu ở `socket.data.user`. Nhớ rằng kết nối sống lâu hơn token: hãy ngắt kết nối khi token hết hạn hoặc khi quyền bị thu hồi.

### Guard, pipe, filter và `WsException`

- **Guard** chỉ chạy cho handler `@SubscribeMessage`, không chạy lúc kết nối. Trong guard dùng `ctx.switchToWs().getClient()` và `getData()`. Guard trả `false` thì Nest ném `WsException('Forbidden resource')`. Guard chạy trước pipe, nên dữ liệu nó thấy **chưa được validate**.
- **Exception filter** mặc định (`BaseWsExceptionFilter`) gửi lỗi về client qua event `'exception'`: `{ status: 'error', message, cause: { pattern, data } }`. Chỉ `WsException` mới giữ được message của nó. Mọi lỗi khác, **kể cả `HttpException`** như `BadRequestException` của `ValidationPipe` hay `NotFoundException` từ service, đều thành `Internal server error`.
- Vì vậy với WS, cấu hình `ValidationPipe` có `exceptionFactory` trả `WsException`, hoặc viết filter riêng chuyển `HttpException` sang payload lỗi của bạn.
- Khi handler ném lỗi, ack **không được gọi**. Client dùng ack phải đặt timeout, và nghe event `'exception'`.

### Socket.IO hay ws

| | Socket.IO (`IoAdapter`) | ws (`WsAdapter`) |
|---|---|---|
| Giao thức | Riêng (Engine.IO trên WebSocket hoặc long polling). Client bắt buộc dùng `socket.io-client` | WebSocket chuẩn: trình duyệt, mobile, `WebSocket` global của Node 22 đều nối được |
| Room, namespace, ack, tự reconnect | Có sẵn | Không có. Thay namespace bằng `path` |
| Format message | Tên event + payload, hỗ trợ binary | Mặc định JSON `{ "event": "...", "data": ... }`, đổi được bằng `messageParser` |
| Nhiều instance | `@socket.io/redis-adapter` | Tự làm pub/sub như bài Realtime |

Chọn ws khi client không phải trình duyệt của bạn (thiết bị IoT, đối tác) hoặc cần overhead tối thiểu. Chọn Socket.IO khi cần room, ack, reconnect có sẵn. Hai thứ **không tương thích**: client `WebSocket` thuần không nối được server Socket.IO.

### Scale với Redis IO adapter

`server.to(room).emit()` ở instance 1 chỉ tới được socket đang nối vào instance 1. Redis adapter publish mỗi lệnh broadcast lên Redis, mọi instance nhận rồi gửi cho socket local của mình. Nhờ đó `fetchSockets()`, `socketsJoin()`, `disconnectSockets()` cũng chạy trên toàn cluster. Nếu cho phép long polling (mặc định của Socket.IO), các request HTTP của một client phải về **cùng instance**, nên cần sticky session ở load balancer. Cách đơn giản hơn là chỉ dùng `transports: ['websocket']`. Process không có gateway (ví dụ queue worker) muốn đẩy sự kiện thì dùng `@socket.io/redis-emitter`.

### SSE trong Nest: `@Sse()`

Handler đánh dấu `@Sse()` trả về `Observable<MessageEvent>` (`{ data, type, id, retry }`). Nest đặt header `text/event-stream`, `X-Accel-Buffering: no`, serialize từng event, tự sinh `id` nếu bạn không đặt, và unsubscribe khi client ngắt. Đây là route HTTP bình thường nên guard, interceptor, cookie auth đều dùng được. Nest **không** tự gửi heartbeat, bạn tự `merge` một `interval`. Nest 12 có thêm trường `comment` (dòng `: ...` trong stream), `@SseSignal()` để lấy `AbortSignal` dọn tài nguyên, và option `maxPendingDataLength` để ngắt client đọc quá chậm.

## Ví dụ

Cài đặt: `npm i @nestjs/websockets @nestjs/platform-socket.io @socket.io/redis-adapter ioredis class-validator class-transformer`. Ví dụ là màn hình bình luận hợp đồng: client join room theo hợp đồng, gửi bình luận, và nhận sự kiện cập nhật trạng thái.

```ts
// src/contracts/contracts.service.ts
import { Injectable } from '@nestjs/common';

export interface WsUser {
  id: number;
  name: string;
}

@Injectable()
export class ContractsService {
  // Demo: thực tế verify JWT và query DB (xem bài Authentication và authorization: Passport, JWT, RBAC)
  private readonly tokens = new Map<string, WsUser>([['dev-token', { id: 1, name: 'Lan' }]]);
  private readonly members = new Map<number, Set<number>>([[42, new Set([1])]]);

  async verifyToken(token: unknown): Promise<WsUser | null> {
    return typeof token === 'string' ? (this.tokens.get(token) ?? null) : null;
  }

  async canAccess(userId: number, contractId: number): Promise<boolean> {
    return this.members.get(contractId)?.has(userId) ?? false;
  }
}
```

```ts
// src/contracts/contract-events.service.ts
import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';

export interface ContractUpdate {
  contractId: number;
  status: string;
}

@Injectable()
export class ContractEventsService {
  private readonly subject = new Subject<ContractUpdate>();
  readonly updates$ = this.subject.asObservable(); // chỉ trong process này

  publish(update: ContractUpdate) {
    this.subject.next(update);
  }
}
```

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
    // Guard chạy trước pipe: dữ liệu chưa được validate
    if (typeof contractId !== 'number') throw new WsException('contractId không hợp lệ');
    return this.contracts.canAccess(client.data.user.id, contractId); // false → 'Forbidden resource'
  }
}
```

```ts
// src/contracts/contracts.gateway.ts
import { Logger, UseGuards, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit,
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

// HttpException (BadRequestException) sẽ thành "Internal server error" trên WS → đổi sang WsException
const wsValidation = new ValidationPipe({
  exceptionFactory: (errors) =>
    new WsException({ status: 'error', message: 'Dữ liệu không hợp lệ', fields: errors.map((e) => e.property) }),
});

@WebSocketGateway({
  namespace: '/contracts',
  cors: { origin: ['http://localhost:5173'], credentials: true },
  transports: ['websocket'], // bỏ long polling: scale không cần sticky session
})
@UseGuards(ContractAccessGuard) // áp dụng cho mọi @SubscribeMessage, KHÔNG áp dụng lúc kết nối
export class ContractsGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ContractsGateway.name);
  @WebSocketServer() private readonly server: Namespace;

  constructor(
    private readonly contracts: ContractsService,
    private readonly events: ContractEventsService,
  ) {}

  afterInit(server: Namespace) {
    // Middleware của Socket.IO: chạy TRƯỚC khi kết nối được chấp nhận
    server.use(async (socket, next) => {
      const user = await this.contracts.verifyToken(socket.handshake.auth.token);
      if (!user) return next(new Error('unauthorized')); // client nhận 'connect_error'
      socket.data.user = user;
      next();
    });
    // Sự kiện phía server (đổi trạng thái, job xong) → đẩy vào room của hợp đồng
    this.events.updates$.subscribe((u) => this.server.to(`contract:${u.contractId}`).emit('contract.updated', u));
  }

  async handleConnection(client: Socket) {
    await client.join(`user:${client.data.user.id}`); // để gửi tới mọi tab, mọi thiết bị của user
    this.logger.log(`${client.data.user.name} connected (${client.id})`);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`${client.id} disconnected`); // room được dọn tự động
  }

  @SubscribeMessage('join')
  async join(@ConnectedSocket() client: Socket, @MessageBody('contractId') contractId: number) {
    await client.join(`contract:${contractId}`); // guard đã kiểm tra quyền
    return { ok: true }; // giá trị return → ack của client
  }

  @SubscribeMessage('comment')
  comment(@ConnectedSocket() client: Socket, @MessageBody(wsValidation) dto: CommentDto) {
    const room = `contract:${dto.contractId}`;
    if (!client.rooms.has(room)) throw new WsException('Hãy join trước khi bình luận');
    const comment = { ...dto, author: client.data.user.name, at: new Date().toISOString() };
    client.to(room).emit('comment', comment); // cả room trừ người gửi
    return { ok: true, at: comment.at };
  }
}
```

SSE cho màn hình chỉ cần xem trạng thái, cùng nguồn sự kiện với gateway:

```ts
// src/contracts/contract-events.controller.ts
import { Body, Controller, type MessageEvent, Param, ParseIntPipe, Post, Sse } from '@nestjs/common';
import { Observable, filter, interval, map, merge } from 'rxjs';
import { ContractEventsService } from './contract-events.service.js';

@Controller('contracts')
export class ContractEventsController {
  constructor(private readonly events: ContractEventsService) {}

  @Sse(':id/events') // GET /contracts/42/events: route HTTP thường, guard và cookie auth dùng được
  stream(@Param('id', ParseIntPipe) id: number): Observable<MessageEvent> {
    const updates = this.events.updates$.pipe(
      filter((u) => u.contractId === id),
      map((u): MessageEvent => ({ type: 'contract.updated', data: u })),
    );
    const heartbeat = interval(15_000).pipe(map((): MessageEvent => ({ comment: 'ping' }))); // Nest 12
    return merge(updates, heartbeat); // client ngắt → Nest unsubscribe, interval tự dừng
  }

  @Post(':id/status') // demo: giả lập một sự kiện phía server
  setStatus(@Param('id', ParseIntPipe) id: number, @Body() body: { status: string }) {
    this.events.publish({ contractId: id, status: body.status });
    return { ok: true };
  }
}
```

Redis adapter để broadcast qua nhiều instance, rồi đăng ký trong `main.ts`:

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
    const subClient = pubClient.duplicate(); // connection đang SUBSCRIBE không chạy được lệnh khác
    await Promise.all([pubClient.ping(), subClient.ping()]); // Redis không lên thì fail ngay lúc khởi động
    this.adapterConstructor = createAdapter(pubClient, subClient);
  }

  createIOServer(port: number, options?: ServerOptions): Server {
    const server: Server = super.createIOServer(port, options);
    server.adapter(this.adapterConstructor); // mọi namespace đều broadcast qua Redis
    return server;
  }
}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { RedisIoAdapter } from './common/redis-io.adapter.js';

const app = await NestFactory.create(AppModule); // AppModule import ContractsModule
const adapter = new RedisIoAdapter(app);
await adapter.connectToRedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
app.useWebSocketAdapter(adapter);
await app.listen(process.env.PORT ?? 3000);
```

`ContractsModule` khai báo `controllers: [ContractEventsController]` và `providers: [ContractsGateway, ContractsService, ContractEventsService]`. Client thử nghiệm:

```js
// client.mjs — npm i socket.io-client
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000/contracts', {
  auth: { token: 'dev-token' }, // nằm trong gói CONNECT, không nằm trong URL
  transports: ['websocket'],
});
socket.on('connect_error', (err) => console.error('bị từ chối:', err.message)); // "unauthorized"
socket.on('exception', (err) => console.error('lỗi:', err)); // WsException, guard từ chối...
socket.on('contract.updated', (u) => console.log('cập nhật:', u));

socket.on('connect', async () => {
  // Handler lỗi thì không có ack: luôn đặt timeout, đừng chờ mãi
  console.log(await socket.timeout(5000).emitWithAck('join', { contractId: 42 }));
  console.log(await socket.timeout(5000).emitWithAck('comment', { contractId: 42, text: 'Điều 5.2 cần sửa' }));
});
```

```bash
curl -N localhost:3000/contracts/42/events   # terminal 1: theo dõi SSE
# terminal 2: cả SSE lẫn client Socket.IO trong room contract:42 đều nhận được
curl -X POST -H 'content-type: application/json' -d '{"status":"SIGNED"}' localhost:3000/contracts/42/status
```

## Lỗi thường gặp

- **Xác thực trong `handleConnection()` rồi `disconnect()`.** Hook không chặn message, nên client có thể gửi message trong lúc token đang được kiểm tra. Dùng `server.use()` trong `afterInit()` hoặc `verifyClient` với `WsAdapter`.
- **Nghĩ rằng `@UseGuards()` trên gateway bảo vệ cả kết nối.** Guard chỉ chạy cho handler `@SubscribeMessage`.
- **Ném `NotFoundException` hay để `ValidationPipe` mặc định trong gateway.** Client chỉ nhận `Internal server error`. Dùng `WsException`, `exceptionFactory`, hoặc filter riêng.
- **`this.server.emit()` khi ý định là gửi cho một nhóm.** Dữ liệu hợp đồng lọt sang mọi user đang kết nối. Luôn gửi theo room, và kiểm tra quyền khi join.
- **Scale nhiều instance mà không có Redis adapter**, hoặc bật long polling mà không có sticky session. Triệu chứng: chỉ client cùng instance nhận được sự kiện, hoặc lỗi `Session ID unknown`.
- **Inject provider `Scope.REQUEST` vào gateway.** Gateway giữ một socket server thật nên phải là singleton. Ngữ cảnh của từng client để ở `socket.data`.
- **Client dùng `WebSocket` thuần để nối server Socket.IO**, hoặc ngược lại. Hai giao thức không tương thích.
- **Client `emitWithAck` không có timeout.** Handler ném lỗi thì ack không bao giờ đến, và promise treo mãi.

## Câu hỏi phỏng vấn

**1. Gateway trong NestJS là gì, khác controller thế nào?**

> Gợi ý: Gateway là provider đánh dấu `@WebSocketGateway`, các method `@SubscribeMessage` được adapter (Socket.IO hoặc ws) gắn vào socket server. Nó dùng DI như service, và guard, interceptor, pipe, filter đều áp dụng cho từng message (context type `ws`, đọc bằng `switchToWs()`). Khác controller: khai báo trong `providers`, không có route hay status code, lỗi phải là `WsException`, middleware của Nest không chạy, và gateway luôn là singleton (không dùng request scope).

**2. Bạn xác thực kết nối Socket.IO trong Nest ở đâu? Vì sao không làm trong `handleConnection`?**

> Gợi ý: Dùng middleware `server.use()` đăng ký trong `afterInit()`. Middleware chạy trước khi kết nối được chấp nhận, `next(new Error(...))` thì client nhận `connect_error`. `handleConnection` không chặn message, nên trong lúc hook async đang verify token, client vẫn gửi được message. Token gửi qua `auth` của handshake, lưu user vào `socket.data`. Ngoài ra phân quyền theo từng room khi join bằng guard, và ngắt kết nối khi token hết hạn hoặc bị thu hồi.

**3. Room và namespace khác nhau thế nào? Gửi thông báo tới mọi thiết bị của một user ra sao?**

> Gợi ý: Namespace là kênh logic do client chọn khi kết nối, có middleware và handler riêng, dùng để tách khu vực tính năng. Room là nhóm do server quản lý, tạo động và rẻ. Lúc kết nối cho socket join `user:<id>`, rồi `server.to('user:<id>').emit()` sẽ tới mọi tab và thiết bị. Với nhiều instance thì cần Redis adapter để lệnh này tới được socket ở instance khác.

**4. Làm sao scale gateway lên nhiều instance? Khi nào cần sticky session?**

> Gợi ý: Dùng `@socket.io/redis-adapter` qua một `IoAdapter` tuỳ biến: mỗi broadcast được publish lên Redis, mọi instance nhận và gửi cho socket local. Sticky session cần khi bật long polling, vì các request HTTP của một phiên phải về cùng instance. Chỉ dùng transport `websocket` thì không cần. Lưu ý thêm: pub/sub có thể mất message nên client phải resync khi reconnect, cần reconnect có jitter khi deploy, và giới hạn file descriptor trên mỗi instance.

**5. Handler WebSocket ném lỗi thì client nhận gì? Trả lỗi validation có ý nghĩa thế nào?**

> Gợi ý: `BaseWsExceptionFilter` emit event `'exception'` với `{ status: 'error', message, cause }`. Chỉ `WsException` giữ được message, các lỗi khác (kể cả `HttpException`) thành `Internal server error` và được log. Ack không được gọi, nên client cần timeout. Với validation, đặt `exceptionFactory` của `ValidationPipe` trả `WsException` chứa danh sách field lỗi, hoặc viết `@Catch()` filter riêng gọi `client.emit` theo format chung của team.

**6. Khi nào bạn dùng `@Sse()` thay vì gateway?**

> Gợi ý: Khi dữ liệu chỉ đi từ server xuống: tiến độ job, thông báo, stream token LLM. SSE là HTTP thường nên dùng lại guard, cookie auth, interceptor, log, chạy tốt qua HTTP/2, trình duyệt tự reconnect bằng `Last-Event-ID`. Trong Nest chỉ cần trả `Observable<MessageEvent>`, client ngắt thì Nest tự unsubscribe. Gateway đáng dùng khi client gửi lên liên tục (chat, cùng soạn thảo, presence) hoặc cần room, ack.

## Bài tập

1. Thêm event `leave` và `typing` (client đang gõ). `typing` chỉ gửi cho người khác trong room và không cần ack. Thử dùng `@Ack()` để tự gọi ack trong `join`.
2. Viết `WsExceptionFilter` riêng bằng `@Catch()`: `HttpException` giữ nguyên status và message, lỗi lạ thì trả `INTERNAL` và log kèm `client.data.user.id`.
3. Chạy hai instance trên cổng 3000 và 3001 có `RedisIoAdapter`. Client ở 3000 phải nhận bình luận do client ở 3001 gửi. Tắt adapter và quan sát điều gì xảy ra.
4. Thêm hạn dùng cho token demo. Khi token hết hạn, server tự ngắt socket bằng `client.disconnect(true)`, và client lấy token mới rồi kết nối lại.

## Đọc thêm

- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways)
- [NestJS: WebSocket exception filters](https://docs.nestjs.com/websockets/exception-filters)
- [NestJS: WebSocket guards](https://docs.nestjs.com/websockets/guards)
- [NestJS: WebSocket adapters](https://docs.nestjs.com/websockets/adapter)
- [NestJS: Server-Sent Events](https://docs.nestjs.com/techniques/server-sent-events)
- [Socket.IO: Rooms](https://socket.io/docs/v4/rooms/)
- [Socket.IO: Middlewares](https://socket.io/docs/v4/middlewares/)
- [Socket.IO: Redis adapter](https://socket.io/docs/v4/redis-adapter/)
