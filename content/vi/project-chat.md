## Mục tiêu

Ta xây một ứng dụng chat nhóm chạy được trên **nhiều instance** sau load balancer: NestJS gateway với Socket.IO, tin nhắn lưu trong PostgreSQL, Redis lo phần fan-out giữa các instance và trạng thái online.

Tính năng:

- Xác thực bằng JWT **ngay lúc handshake**: token sai thì không có kết nối nào được tạo.
- Phòng chat (room): tạo phòng, tham gia phòng, chỉ thành viên mới gửi và nhận được tin.
- Gửi tin kèm **ack**: server chỉ báo "đã nhận" sau khi tin đã được lưu vào DB. Client gửi lại khi mất ack, và server chống trùng bằng `clientMsgId`.
- Lịch sử tin nhắn qua REST với **cursor pagination** (`before` để cuộn lên, `after` để bù tin bị lỡ khi reconnect).
- Typing indicator (không lưu DB) và presence (online/offline) bằng key Redis có TTL.
- Scale ngang bằng `@socket.io/redis-adapter`, kèm một client tối giản chạy trên trình duyệt.

Bạn sẽ luyện: gateway, room và ack trong Socket.IO (bài WebSocket gateway và Socket.IO), JWT (bài Authentication và authorization: Passport, JWT, RBAC), phân trang hiệu quả bằng index (bài Index, transaction và vấn đề N+1), và scale kết nối realtime (bài Realtime: WebSocket và Server-Sent Events).

## Kiến trúc

```text
Browser A ──ws──► Instance 1 (:3000) ──┐                    ┌── PostgreSQL: rooms, room_members, messages
Browser B ──ws──► Instance 2 (:3001) ──┼── Redis ───────────┤
Browser C ──ws──► Instance 2 (:3001) ──┘   • pub/sub của redis-adapter: emit tới room ở instance khác
                                            • presence:<userId> (TTL 60s)
```

Mỗi socket tự vào room `user:<id>` (để biết user còn tab/thiết bị nào khác) và room `room:<roomId>` của mọi phòng mà user là thành viên. `server.to('room:x').emit()` ở instance 1 được redis-adapter publish, rồi mọi instance gửi cho các socket local của mình.

Dữ liệu: `rooms(id, name)`, `room_members(roomId, userId)` và `messages(id bigserial, roomId, senderId, senderName, clientMsgId, body, createdAt)` có `UNIQUE(senderId, clientMsgId)` và index `(roomId, id)`.

| Sự kiện / endpoint | Chiều | Payload | Phản hồi |
|---|---|---|---|
| `POST /auth/dev-login` | HTTP | `{ name }` | `{ token }` |
| `POST /rooms`, `GET /rooms` | HTTP | `{ name }` | phòng mới / danh sách phòng |
| `GET /rooms/:id/messages` | HTTP | `?before=&after=&limit=` | `{ items, nextCursor }` |
| `room:join` | C → S | `{ roomId }` | ack `{ ok, online: userId[] }` |
| `message:send` | C → S | `{ roomId, clientMsgId, body }` | ack `{ ok, id, createdAt }` |
| `message:new` | S → C | `Message` | |
| `typing` | C → S → C | `{ roomId, isTyping }` | |
| `presence` | S → C | `{ userId, online }` | |

Các quyết định thiết kế:

- **Lưu trước, phát sau.** Tin chỉ được broadcast và ack sau khi `INSERT` thành công. Ack nghĩa là "server đã giữ tin này", nên client có thể hiện dấu ✓.
- **Chống trùng bằng `clientMsgId`.** Client tạo UUID một lần cho mỗi tin và dùng lại khi gửi lại. `INSERT ... ON CONFLICT DO NOTHING` trên `UNIQUE(senderId, clientMsgId)` biến việc gửi lại thành idempotent.
- **Cursor bằng `id` bigserial**, không dùng `OFFSET`. Truy vấn `WHERE roomId = $1 AND id < $cursor ORDER BY id DESC LIMIT 50` chạy thẳng trên index, nhanh như nhau dù ở trang 1 hay trang 1000, và không bị lệch khi có tin mới chen vào.
- **Redis pub/sub là at-most-once.** Instance mất kết nối Redis vài giây là mất tin realtime. Vì vậy client luôn **resync** qua `GET /messages?after=<id cuối>` mỗi khi (re)connect. Nguồn sự thật là PostgreSQL, không phải socket.
- **Presence bằng TTL** thay vì bộ đếm `INCR`/`DECR`. Instance crash thì không có sự kiện disconnect nào, bộ đếm sẽ lệch mãi mãi. Key có TTL thì tự hết hạn.
- **Chỉ dùng transport WebSocket.** Bỏ long polling thì không cần sticky session ở load balancer. Đổi lại, client sau proxy chặn WebSocket sẽ không kết nối được.

## Triển khai

### Bước 1: Khởi tạo project

```bash
npx @nestjs/cli@latest new chat-app   # Nest 12 hỏi module system: chọn CommonJS
cd chat-app
npm i @nestjs/websockets @nestjs/platform-socket.io socket.io @socket.io/redis-adapter ioredis \
  @nestjs/jwt @nestjs/typeorm typeorm pg class-validator class-transformer
```

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: chat }
    ports: ['5432:5432']
  redis:
    image: redis:7
    ports: ['6379:6379']
```

```ts
// src/config.ts
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/chat',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-change-me',
};
```

### Bước 2: Entity và ChatService

```ts
// src/chat/entities.ts
@Entity('rooms')
export class Room {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() name: string;
}

@Entity('room_members')
export class RoomMember {
  @PrimaryColumn('uuid') roomId: string;
  @PrimaryColumn() userId: string;
}

@Entity('messages')
@Unique(['senderId', 'clientMsgId']) // client gửi lại cùng clientMsgId → không tạo bản ghi thứ hai
@Index(['roomId', 'id']) // phục vụ cursor pagination
export class Message {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' }) id: string; // pg trả bigint dạng string
  @Column('uuid') roomId: string;
  @Column() senderId: string;
  @Column() senderName: string;
  @Column('uuid') clientMsgId: string;
  @Column('text') body: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
```

```ts
// src/chat/chat.service.ts
export type ChatUser = { id: string; name: string };

@Injectable()
export class ChatService {
  constructor(
    @InjectRepository(Room) private readonly rooms: Repository<Room>,
    @InjectRepository(RoomMember) private readonly members: Repository<RoomMember>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
  ) {}

  async createRoom(name: string, userId: string) {
    const room = await this.rooms.save({ name });
    await this.members.insert({ roomId: room.id, userId });
    return room;
  }

  listRooms() {
    return this.rooms.find({ order: { name: 'ASC' } });
  }

  async join(roomId: string, userId: string) {
    if (!(await this.rooms.existsBy({ id: roomId }))) throw new WsException('room not found');
    // Demo: phòng mở, ai cũng vào được. Thực tế: kiểm tra lời mời hoặc quyền ở đây
    await this.members.createQueryBuilder().insert().values({ roomId, userId }).orIgnore().execute();
  }

  isMember(roomId: string, userId: string) {
    return this.members.existsBy({ roomId, userId });
  }

  async roomIdsOf(userId: string) {
    return (await this.members.findBy({ userId })).map((m) => m.roomId);
  }

  async memberIds(roomId: string) {
    return (await this.members.findBy({ roomId })).map((m) => m.userId);
  }

  async saveMessage(user: ChatUser, dto: SendMessageDto) {
    const res = await this.messages
      .createQueryBuilder()
      .insert()
      .values({ roomId: dto.roomId, senderId: user.id, senderName: user.name, clientMsgId: dto.clientMsgId, body: dto.body })
      .orIgnore() // ON CONFLICT DO NOTHING
      .returning(['id'])
      .execute();
    const message = await this.messages.findOneByOrFail({ senderId: user.id, clientMsgId: dto.clientMsgId });
    return { message, created: res.raw.length > 0 }; // created = false: đây là lần gửi lại
  }

  async history(roomId: string, q: HistoryQueryDto) {
    const qb = this.messages.createQueryBuilder('m').where('m.roomId = :roomId', { roomId });
    if (q.after) {
      qb.andWhere('m.id > :after', { after: q.after }).orderBy('m.id', 'ASC'); // bù tin bị lỡ
    } else {
      if (q.before) qb.andWhere('m.id < :before', { before: q.before });
      qb.orderBy('m.id', 'DESC'); // trang mới nhất trước, cuộn lên thì truyền before
    }
    const rows = await qb.limit(q.limit + 1).getMany(); // lấy dư 1 để biết còn trang sau không
    const items = rows.slice(0, q.limit);
    return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
  }
}
```

```ts
// src/chat/dto.ts
export class RoomDto {
  @IsUUID() roomId: string;
}
export class SendMessageDto extends RoomDto {
  @IsUUID() clientMsgId: string;
  @IsString() @Length(1, 4000) body: string;
}
export class TypingDto extends RoomDto {
  @IsBoolean() isTyping: boolean;
}
export class HistoryQueryDto {
  @IsOptional() @IsNumberString() before?: string;
  @IsOptional() @IsNumberString() after?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 50;
}
```

### Bước 3: Đăng nhập dev và JWT guard cho REST

Phần cấp token thật thuộc về dự án Auth service hoàn chỉnh. Ở đây ta chỉ cần một endpoint dev ký JWT chứa `sub` và `name`.

```ts
// src/auth/auth.ts
@Controller('auth')
export class AuthController {
  constructor(private readonly jwt: JwtService) {}

  @Post('dev-login') // CHỈ cho dev
  async login(@Body('name') name: string) {
    if (!name?.trim()) throw new BadRequestException('name is required');
    return { token: await this.jwt.signAsync({ sub: name.trim().toLowerCase(), name: name.trim() }) };
  }
}

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    try {
      const p = await this.jwt.verifyAsync(token);
      req.user = { id: p.sub, name: p.name };
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
```

```ts
// src/chat/rooms.controller.ts
@Controller('rooms')
@UseGuards(JwtGuard)
export class RoomsController {
  constructor(private readonly chat: ChatService) {}

  @Post()
  create(@Req() req: { user: ChatUser }, @Body('name') name: string) {
    return this.chat.createRoom(name, req.user.id);
  }

  @Get()
  list() {
    return this.chat.listRooms();
  }

  @Get(':id/messages')
  async history(@Req() req: { user: ChatUser }, @Param('id', ParseUUIDPipe) id: string, @Query() q: HistoryQueryDto) {
    if (!(await this.chat.isMember(id, req.user.id))) throw new ForbiddenException();
    return this.chat.history(id, q);
  }
}
```

### Bước 4: Presence bằng key Redis có TTL

```ts
// src/chat/presence.service.ts
const TTL = 60; // giây; gateway gia hạn mỗi 20s, mất 3 nhịp liên tiếp mới thành offline

@Injectable()
export class PresenceService implements OnModuleDestroy {
  private readonly redis = new Redis(config.redisUrl);
  private readonly key = (userId: string) => `presence:${userId}`;

  /** true nếu user vừa chuyển từ offline sang online */
  async online(userId: string) {
    const created = await this.redis.set(this.key(userId), '1', 'EX', TTL, 'NX');
    if (!created) await this.redis.expire(this.key(userId), TTL);
    return created === 'OK';
  }

  async offline(userId: string) {
    await this.redis.del(this.key(userId));
  }

  async refresh(userIds: string[]) {
    const pipeline = this.redis.pipeline();
    for (const id of new Set(userIds)) pipeline.set(this.key(id), '1', 'EX', TTL);
    await pipeline.exec();
  }

  async whoIsOnline(userIds: string[]) {
    if (userIds.length === 0) return [];
    const values = await this.redis.mget(userIds.map(this.key));
    return userIds.filter((_, i) => values[i] !== null);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }
}
```

### Bước 5: Gateway

Guard của Nest chỉ chạy cho message handler, không chạy lúc kết nối. Vì vậy ta xác thực bằng **middleware của Socket.IO** trong `afterInit`: middleware chạy trước khi kết nối được chấp nhận, và client nhận `connect_error` nếu token sai.

```ts
// src/chat/chat.gateway.ts
@WebSocketGateway({ namespace: '/chat', cors: { origin: ['http://localhost:3000', 'http://localhost:3001'] } })
@UsePipes(new ValidationPipe({ whitelist: true, exceptionFactory: (errors) => new WsException(errors) }))
export class ChatGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server: Namespace;

  constructor(
    private readonly jwt: JwtService,
    private readonly chat: ChatService,
    private readonly presence: PresenceService,
  ) {}

  afterInit(server: Namespace) {
    server.use(async (socket, next) => {
      try {
        const p = await this.jwt.verifyAsync(socket.handshake.auth?.token);
        socket.data.user = { id: p.sub, name: p.name } satisfies ChatUser;
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    });
    // Heartbeat presence: gia hạn TTL cho mọi user đang nối vào CHÍNH instance này
    setInterval(() => {
      const ids = [...server.sockets.values()].map((s) => (s.data.user as ChatUser).id);
      if (ids.length) void this.presence.refresh(ids);
    }, 20_000).unref();
  }

  async handleConnection(client: Socket) {
    const user = client.data.user as ChatUser;
    const rooms = (await this.chat.roomIdsOf(user.id)).map((id) => `room:${id}`);
    await client.join([`user:${user.id}`, ...rooms]);
    if ((await this.presence.online(user.id)) && rooms.length) {
      this.server.to(rooms).emit('presence', { userId: user.id, online: true });
    }
  }

  async handleDisconnect(client: Socket) {
    const user = client.data.user as ChatUser | undefined;
    if (!user) return;
    // Còn tab/thiết bị khác ở BẤT KỲ instance nào thì vẫn online (fetchSockets hỏi qua Redis)
    if ((await this.server.in(`user:${user.id}`).fetchSockets()).length > 0) return;
    await this.presence.offline(user.id);
    const rooms = (await this.chat.roomIdsOf(user.id)).map((id) => `room:${id}`);
    if (rooms.length) this.server.to(rooms).emit('presence', { userId: user.id, online: false });
  }

  @SubscribeMessage('room:join')
  async join(@ConnectedSocket() client: Socket, @MessageBody() dto: RoomDto) {
    const user = client.data.user as ChatUser;
    await this.chat.join(dto.roomId, user.id);
    await client.join(`room:${dto.roomId}`);
    // Giá trị return được gửi về làm ack cho client
    return { ok: true, online: await this.presence.whoIsOnline(await this.chat.memberIds(dto.roomId)) };
  }

  @SubscribeMessage('message:send')
  async send(@ConnectedSocket() client: Socket, @MessageBody() dto: SendMessageDto) {
    // Socket chỉ vào room sau khi đã kiểm tra thành viên, nên check này không cần query DB
    if (!client.rooms.has(`room:${dto.roomId}`)) throw new WsException('not a member');
    const { message, created } = await this.chat.saveMessage(client.data.user, dto);
    if (created) this.server.to(`room:${dto.roomId}`).emit('message:new', message); // gồm cả các tab của người gửi
    return { ok: true, id: message.id, createdAt: message.createdAt };
  }

  @SubscribeMessage('typing')
  typing(@ConnectedSocket() client: Socket, @MessageBody() dto: TypingDto) {
    if (!client.rooms.has(`room:${dto.roomId}`)) return { ok: false };
    const user = client.data.user as ChatUser;
    // client.to(): mọi người trong room TRỪ chính socket này; không lưu DB
    client.to(`room:${dto.roomId}`).emit('typing', { roomId: dto.roomId, userId: user.id, name: user.name, isTyping: dto.isTyping });
    return { ok: true };
  }
}
```

### Bước 6: Redis adapter và main.ts

```ts
// src/redis-io.adapter.ts
export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter>;

  async connectToRedis(url: string) {
    const pub = new Redis(url);
    const sub = pub.duplicate(); // connection ở chế độ SUBSCRIBE không chạy được lệnh khác
    await Promise.all([pub.ping(), sub.ping()]); // fail sớm nếu Redis không chạy
    this.adapterConstructor = createAdapter(pub, sub);
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    server.adapter(this.adapterConstructor);
    return server;
  }
}
```

```ts
// src/main.ts
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useStaticAssets(join(__dirname, '..', 'public')); // client demo
  const adapter = new RedisIoAdapter(app);
  await adapter.connectToRedis(config.redisUrl);
  app.useWebSocketAdapter(adapter);
  app.enableShutdownHooks();
  await app.listen(config.port);
}
bootstrap();
```

`AppModule` import `TypeOrmModule.forRoot({ type: 'postgres', url: config.databaseUrl, autoLoadEntities: true, synchronize: true })` (chỉ dev), `TypeOrmModule.forFeature([Room, RoomMember, Message])` và `JwtModule.register({ global: true, secret: config.jwtSecret, signOptions: { expiresIn: '1h' } })`, rồi khai báo `AuthController`, `RoomsController`, `ChatService`, `PresenceService`, `ChatGateway`.

### Bước 7: Client tối giản

```text
<!-- public/index.html -->
<input id="name" placeholder="Tên"> <button onclick="login()">Đăng nhập</button>
<input id="room" placeholder="Room ID"> <button onclick="joinRoom()">Vào phòng</button>
<pre id="log"></pre><div id="typing"></div>
<input id="text" oninput="onInput()" onkeydown="event.key === 'Enter' && send()">
<script src="https://cdn.socket.io/4.8.1/socket.io.min.js"></script>
<script src="chat.js"></script>
```

```js
// public/chat.js
const $ = (id) => document.getElementById(id);
const log = (line) => ($('log').textContent += line + '\n');
let socket, token, roomId, lastId; // lastId: id tin mới nhất đã hiển thị
const seen = new Set();

async function login() {
  const res = await fetch('/auth/dev-login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: $('name').value }),
  });
  ({ token } = await res.json());
  socket = io('/chat', {
    auth: { token },
    transports: ['websocket'], // không long polling → không cần sticky session
    ackTimeout: 5000,
    retries: 3, // không có ack thì tự gửi lại → server phải chống trùng
  });
  socket.on('connect', () => roomId && resync()); // (re)connect → bù tin bị lỡ
  socket.on('connect_error', (err) => log(`! ${err.message}`));
  socket.on('message:new', render);
  socket.on('typing', ({ name, isTyping }) => ($('typing').textContent = isTyping ? `${name} đang gõ...` : ''));
  socket.on('presence', ({ userId, online }) => log(`• ${userId} ${online ? 'online' : 'offline'}`));
  socket.on('exception', (e) => log(`! ${JSON.stringify(e)}`));
}

async function joinRoom() {
  roomId = $('room').value;
  const ack = await socket.emitWithAck('room:join', { roomId });
  log(`đã vào phòng, đang online: ${ack.online.join(', ')}`);
  await resync();
}

async function resync() {
  const q = lastId ? `after=${lastId}&limit=100` : 'limit=50';
  const res = await fetch(`/rooms/${roomId}/messages?${q}`, { headers: { authorization: `Bearer ${token}` } });
  const { items } = await res.json();
  (lastId ? items : items.reverse()).forEach(render); // trang đầu trả DESC, đảo lại cho đúng thứ tự
}

function render(m) {
  if (m.roomId !== roomId || seen.has(m.id)) return; // tin có thể đến từ cả socket lẫn resync
  seen.add(m.id);
  if (!lastId || BigInt(m.id) > BigInt(lastId)) lastId = m.id;
  log(`${m.senderName}: ${m.body}`);
}

async function send() {
  const body = $('text').value;
  $('text').value = '';
  const clientMsgId = crypto.randomUUID(); // tạo MỘT lần; mọi lần gửi lại dùng chung id này
  try {
    const ack = await socket.emitWithAck('message:send', { roomId, clientMsgId, body });
    log(`✓ đã lưu #${ack.id}`);
  } catch {
    log('✗ gửi thất bại sau 3 lần thử');
  }
}

let typingTimer, lastTypingAt = 0;
function onInput() {
  // Throttle: tối đa 1 sự kiện mỗi 2s; volatile = có thể bỏ, không vào hàng đợi retry
  if (Date.now() - lastTypingAt > 2000) {
    socket.volatile.emit('typing', { roomId, isTyping: true });
    lastTypingAt = Date.now();
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    socket.volatile.emit('typing', { roomId, isTyping: false });
    lastTypingAt = 0;
  }, 3000);
}
```

## Chạy thử

```bash
docker compose up -d
npm run build
PORT=3000 node dist/main.js   # terminal 1
PORT=3001 node dist/main.js   # terminal 2: instance thứ hai, dùng chung Postgres và Redis

TOKEN=$(curl -s -XPOST localhost:3000/auth/dev-login -H 'content-type: application/json' -d '{"name":"An"}' | jq -r .token)
curl -s -XPOST localhost:3000/rooms -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"general"}'
```

Mở `http://localhost:3000` ở một tab và đăng nhập tên "An", mở `http://localhost:3001` ở tab khác và đăng nhập "Bình". Cả hai dán Room ID vừa tạo rồi vào phòng. Kết quả mong đợi:

```text
# Tab An (instance :3000)
đã vào phòng, đang online: an
Bình: chào An, mình ở instance 3001
An: chào Bình
✓ đã lưu #2

# Tab Bình (instance :3001)
đã vào phòng, đang online: an, bình
Bình: chào An, mình ở instance 3001
✓ đã lưu #1
An: chào Bình
```

Một vài thử nghiệm nên làm:

- Gõ ở tab An: tab Bình hiện "An đang gõ..." rồi tự tắt sau 3 giây ngừng gõ.
- Dừng instance 3001 (Ctrl+C). Tab Bình reconnect thất bại; sau khi bật lại, tab tự resync và hiện các tin An gửi trong lúc mất kết nối.
- Trong DevTools của tab An, chạy `socket.disconnect()`, gửi một tin (nó nằm trong hàng đợi retry), rồi chạy `socket.connect()` trong vòng vài giây. Tin chỉ xuất hiện **một lần** trong DB: `SELECT count(*) FROM messages`.
- Gọi `GET /rooms/<id>/messages?limit=2`, sau đó dùng `nextCursor` cho `?before=`: các trang nối tiếp nhau, không trùng, không sót.
- `redis-cli TTL presence:an` trả số giây còn lại. Tắt hẳn instance bằng `kill -9`: sau tối đa 60 giây key biến mất.

## Lỗi thường gặp

- **Xác thực trong `handleConnection` rồi mới `disconnect()`.** Socket đã kết nối và có thể đã nhận vài sự kiện. Hãy xác thực bằng middleware (`server.use`) để từ chối ngay ở handshake.
- **Chỉ kiểm tra quyền lúc kết nối.** Người bị xoá khỏi phòng vẫn nằm trong room của Socket.IO. Khi thu hồi quyền, gọi `server.in('user:<id>').socketsLeave('room:<roomId>')`.
- **Ack trước khi lưu DB.** Client hiện ✓ nhưng server crash ngay sau đó thì tin mất. Ack phải đi sau `INSERT`.
- **Gửi lại mà không có `clientMsgId`.** Với `retries`, mỗi lần mất ack là một bản ghi trùng.
- **Bật `retries` ở client mà handler không trả về gì.** Nest chỉ gọi ack khi handler return giá trị khác `undefined`. Packet không có ack bị gửi lại và chặn hàng đợi (các packet được gửi lần lượt). Hãy trả `{ ok: true }`, hoặc dùng `volatile` cho sự kiện có thể bỏ.
- **Phân trang bằng `OFFSET`.** Chậm dần theo độ sâu, và tin mới chen vào làm trang sau lặp lại tin cũ.
- **Không resync sau reconnect.** Redis adapter không lưu tin. Socket mất kết nối 5 giây là mất tin của 5 giây đó.
- **Bật long polling sau load balancer mà không có sticky session.** Các request polling rơi vào instance khác, handshake lỗi `400 Session ID unknown`.
- **Token hết hạn nhưng socket vẫn sống.** Kết nối có thể kéo dài hàng ngày. Hãy ngắt socket khi `exp` tới, và dùng `auth: (cb) => cb({ token: latestToken })` để client lấy token mới khi reconnect.

## Mở rộng

1. Read receipt: thêm `lastReadMessageId` vào `room_members`, sự kiện `message:read`, và hiển thị số tin chưa đọc.
2. Đổi sang `@socket.io/redis-streams-adapter`: adapter này chịu được Redis mất kết nối tạm thời và hỗ trợ Connection State Recovery của Socket.IO.
3. Phát sự kiện `offline` cho user thuộc instance đã crash: bật keyspace notification (`notify-keyspace-events Ex`) và lắng nghe key `presence:*` hết hạn.
4. Rate limit tin nhắn mỗi user (ví dụ 10 tin/5 giây) bằng `INCR` + `EXPIRE` trong Redis (bài Caching với Redis).
5. Đặt nginx làm load balancer trước 2 instance, cấu hình `proxy_set_header Upgrade` và `proxy_read_timeout`.
6. Gửi thông báo đẩy cho user offline bằng cách nối với dự án Hệ thống thông báo và email.

## Đọc thêm

- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways) và [Adapters](https://docs.nestjs.com/websockets/adapter)
- [Socket.IO: Rooms](https://socket.io/docs/v4/rooms/)
- [Socket.IO: Delivery guarantees](https://socket.io/docs/v4/delivery-guarantees)
- [Socket.IO: Client options (`ackTimeout`, `retries`)](https://socket.io/docs/v4/client-options/)
- [Socket.IO: Redis adapter](https://socket.io/docs/v4/redis-adapter/)
- [Socket.IO: Using multiple nodes (sticky session)](https://socket.io/docs/v4/using-multiple-nodes/)
- [Redis: SET (EX, NX)](https://redis.io/docs/latest/commands/set/)
