## Goals

We build a group chat app that runs on **multiple instances** behind a load balancer: a NestJS gateway with Socket.IO, messages stored in PostgreSQL, and Redis handling fan-out between instances and online status.

Features:

- JWT authentication **right at the handshake**: with a bad token, no connection is ever created.
- Chat rooms: create a room, join a room, and only members can send and receive messages.
- Sending messages with an **ack**: the server only reports "received" after the message has been saved to the DB. The client resends when an ack is missing, and the server deduplicates using `clientMsgId`.
- Message history over REST with **cursor pagination** (`before` to scroll up, `after` to catch up on missed messages after a reconnect).
- A typing indicator (not stored in the DB) and presence (online/offline) using Redis keys with a TTL.
- Horizontal scaling with `@socket.io/redis-adapter`, plus a minimal browser client.

You will practice: gateways, rooms and acks in Socket.IO (the WebSocket gateways and Socket.IO lesson), JWT (the Authentication and authorization: Passport, JWT, RBAC lesson), efficient index-backed pagination (the Indexes, transactions and the N+1 problem lesson), and scaling realtime connections (the Realtime: WebSocket and Server-Sent Events lesson).

## Architecture

```text
Browser A ──ws──► Instance 1 (:3000) ──┐                    ┌── PostgreSQL: rooms, room_members, messages
Browser B ──ws──► Instance 2 (:3001) ──┼── Redis ───────────┤
Browser C ──ws──► Instance 2 (:3001) ──┘   • redis-adapter pub/sub: emit to rooms on other instances
                                            • presence:<userId> (TTL 60s)
```

Each socket joins the `user:<id>` room (so we know whether the user has other tabs/devices) and the `room:<roomId>` room of every room the user is a member of. `server.to('room:x').emit()` on instance 1 gets published by the redis-adapter, and then every instance sends it to its own local sockets.

Data: `rooms(id, name)`, `room_members(roomId, userId)` and `messages(id bigserial, roomId, senderId, senderName, clientMsgId, body, createdAt)` with `UNIQUE(senderId, clientMsgId)` and an index on `(roomId, id)`.

| Event / endpoint | Direction | Payload | Response |
|---|---|---|---|
| `POST /auth/dev-login` | HTTP | `{ name }` | `{ token }` |
| `POST /rooms`, `GET /rooms` | HTTP | `{ name }` | new room / room list |
| `GET /rooms/:id/messages` | HTTP | `?before=&after=&limit=` | `{ items, nextCursor }` |
| `room:join` | C → S | `{ roomId }` | ack `{ ok, online: userId[] }` |
| `message:send` | C → S | `{ roomId, clientMsgId, body }` | ack `{ ok, id, createdAt }` |
| `message:new` | S → C | `Message` | |
| `typing` | C → S → C | `{ roomId, isTyping }` | |
| `presence` | S → C | `{ userId, online }` | |

Design decisions:

- **Save first, broadcast second.** A message is only broadcast and acked after the `INSERT` succeeds. The ack means "the server now holds this message", so the client can show a ✓.
- **Deduplicate with `clientMsgId`.** The client generates a UUID once per message and reuses it on resend. `INSERT ... ON CONFLICT DO NOTHING` on `UNIQUE(senderId, clientMsgId)` makes resending idempotent.
- **A cursor on the bigserial `id`**, not `OFFSET`. The query `WHERE roomId = $1 AND id < $cursor ORDER BY id DESC LIMIT 50` runs straight off the index, is equally fast on page 1 and page 1000, and doesn't shift when new messages arrive.
- **Redis pub/sub is at-most-once.** An instance that loses its Redis connection for a few seconds loses realtime messages. So the client always **resyncs** via `GET /messages?after=<last id>` whenever it (re)connects. The source of truth is PostgreSQL, not the socket.
- **Presence with a TTL** instead of an `INCR`/`DECR` counter. When an instance crashes there are no disconnect events, so a counter would drift forever. A key with a TTL expires on its own.
- **WebSocket transport only.** Dropping long polling means no sticky sessions are needed at the load balancer. In exchange, clients behind proxies that block WebSocket can't connect.

## Implementation

### Step 1: Create the project

```bash
npx @nestjs/cli@latest new chat-app   # Nest 12 asks for the module system: choose CommonJS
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

### Step 2: Entities and ChatService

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
@Unique(['senderId', 'clientMsgId']) // the client resends the same clientMsgId → no second row
@Index(['roomId', 'id']) // backs cursor pagination
export class Message {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' }) id: string; // pg returns bigint as a string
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
    // Demo: open rooms, anyone can join. In practice: check invitations or permissions here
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
    return { message, created: res.raw.length > 0 }; // created = false: this is a resend
  }

  async history(roomId: string, q: HistoryQueryDto) {
    const qb = this.messages.createQueryBuilder('m').where('m.roomId = :roomId', { roomId });
    if (q.after) {
      qb.andWhere('m.id > :after', { after: q.after }).orderBy('m.id', 'ASC'); // catch up on missed messages
    } else {
      if (q.before) qb.andWhere('m.id < :before', { before: q.before });
      qb.orderBy('m.id', 'DESC'); // newest page first; pass before when scrolling up
    }
    const rows = await qb.limit(q.limit + 1).getMany(); // fetch one extra to know whether there is a next page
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

### Step 3: Dev login and a JWT guard for REST

Issuing real tokens belongs to the A complete auth service project. Here we only need a dev endpoint that signs a JWT containing `sub` and `name`.

```ts
// src/auth/auth.ts
@Controller('auth')
export class AuthController {
  constructor(private readonly jwt: JwtService) {}

  @Post('dev-login') // dev ONLY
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

### Step 4: Presence with Redis keys that have a TTL

```ts
// src/chat/presence.service.ts
const TTL = 60; // seconds; the gateway renews every 20s, so 3 missed beats in a row mean offline

@Injectable()
export class PresenceService implements OnModuleDestroy {
  private readonly redis = new Redis(config.redisUrl);
  private readonly key = (userId: string) => `presence:${userId}`;

  /** true if the user just went from offline to online */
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

### Step 5: The gateway

Nest guards only run for message handlers, not at connection time. So we authenticate with **Socket.IO middleware** in `afterInit`: middleware runs before the connection is accepted, and the client gets a `connect_error` if the token is bad.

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
    // Presence heartbeat: renew the TTL for every user connected to THIS instance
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
    // Still has another tab/device on ANY instance → still online (fetchSockets asks through Redis)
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
    // The returned value is sent back to the client as the ack
    return { ok: true, online: await this.presence.whoIsOnline(await this.chat.memberIds(dto.roomId)) };
  }

  @SubscribeMessage('message:send')
  async send(@ConnectedSocket() client: Socket, @MessageBody() dto: SendMessageDto) {
    // A socket only joins a room after membership was checked, so this check needs no DB query
    if (!client.rooms.has(`room:${dto.roomId}`)) throw new WsException('not a member');
    const { message, created } = await this.chat.saveMessage(client.data.user, dto);
    if (created) this.server.to(`room:${dto.roomId}`).emit('message:new', message); // includes the sender's own tabs
    return { ok: true, id: message.id, createdAt: message.createdAt };
  }

  @SubscribeMessage('typing')
  typing(@ConnectedSocket() client: Socket, @MessageBody() dto: TypingDto) {
    if (!client.rooms.has(`room:${dto.roomId}`)) return { ok: false };
    const user = client.data.user as ChatUser;
    // client.to(): everyone in the room EXCEPT this socket; nothing stored in the DB
    client.to(`room:${dto.roomId}`).emit('typing', { roomId: dto.roomId, userId: user.id, name: user.name, isTyping: dto.isTyping });
    return { ok: true };
  }
}
```

### Step 6: The Redis adapter and main.ts

```ts
// src/redis-io.adapter.ts
export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter>;

  async connectToRedis(url: string) {
    const pub = new Redis(url);
    const sub = pub.duplicate(); // a connection in SUBSCRIBE mode can't run other commands
    await Promise.all([pub.ping(), sub.ping()]); // fail fast if Redis isn't running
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
  app.useStaticAssets(join(__dirname, '..', 'public')); // demo client
  const adapter = new RedisIoAdapter(app);
  await adapter.connectToRedis(config.redisUrl);
  app.useWebSocketAdapter(adapter);
  app.enableShutdownHooks();
  await app.listen(config.port);
}
bootstrap();
```

`AppModule` imports `TypeOrmModule.forRoot({ type: 'postgres', url: config.databaseUrl, autoLoadEntities: true, synchronize: true })` (dev only), `TypeOrmModule.forFeature([Room, RoomMember, Message])` and `JwtModule.register({ global: true, secret: config.jwtSecret, signOptions: { expiresIn: '1h' } })`, then declares `AuthController`, `RoomsController`, `ChatService`, `PresenceService` and `ChatGateway`.

### Step 7: A minimal client

```text
<!-- public/index.html -->
<input id="name" placeholder="Name"> <button onclick="login()">Log in</button>
<input id="room" placeholder="Room ID"> <button onclick="joinRoom()">Join room</button>
<pre id="log"></pre><div id="typing"></div>
<input id="text" oninput="onInput()" onkeydown="event.key === 'Enter' && send()">
<script src="https://cdn.socket.io/4.8.1/socket.io.min.js"></script>
<script src="chat.js"></script>
```

```js
// public/chat.js
const $ = (id) => document.getElementById(id);
const log = (line) => ($('log').textContent += line + '\n');
let socket, token, roomId, lastId; // lastId: id of the newest message displayed
const seen = new Set();

async function login() {
  const res = await fetch('/auth/dev-login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: $('name').value }),
  });
  ({ token } = await res.json());
  socket = io('/chat', {
    auth: { token },
    transports: ['websocket'], // no long polling → no sticky sessions needed
    ackTimeout: 5000,
    retries: 3, // resend automatically when there's no ack → the server must deduplicate
  });
  socket.on('connect', () => roomId && resync()); // (re)connect → catch up on missed messages
  socket.on('connect_error', (err) => log(`! ${err.message}`));
  socket.on('message:new', render);
  socket.on('typing', ({ name, isTyping }) => ($('typing').textContent = isTyping ? `${name} is typing...` : ''));
  socket.on('presence', ({ userId, online }) => log(`• ${userId} ${online ? 'online' : 'offline'}`));
  socket.on('exception', (e) => log(`! ${JSON.stringify(e)}`));
}

async function joinRoom() {
  roomId = $('room').value;
  const ack = await socket.emitWithAck('room:join', { roomId });
  log(`joined room, online now: ${ack.online.join(', ')}`);
  await resync();
}

async function resync() {
  const q = lastId ? `after=${lastId}&limit=100` : 'limit=50';
  const res = await fetch(`/rooms/${roomId}/messages?${q}`, { headers: { authorization: `Bearer ${token}` } });
  const { items } = await res.json();
  (lastId ? items : items.reverse()).forEach(render); // the first page comes back DESC, reverse it into order
}

function render(m) {
  if (m.roomId !== roomId || seen.has(m.id)) return; // a message can arrive via both the socket and resync
  seen.add(m.id);
  if (!lastId || BigInt(m.id) > BigInt(lastId)) lastId = m.id;
  log(`${m.senderName}: ${m.body}`);
}

async function send() {
  const body = $('text').value;
  $('text').value = '';
  const clientMsgId = crypto.randomUUID(); // created ONCE; every resend shares this id
  try {
    const ack = await socket.emitWithAck('message:send', { roomId, clientMsgId, body });
    log(`✓ saved #${ack.id}`);
  } catch {
    log('✗ send failed after 3 attempts');
  }
}

let typingTimer, lastTypingAt = 0;
function onInput() {
  // Throttle: at most 1 event every 2s; volatile = may be dropped, never enters the retry queue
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

## Try it out

```bash
docker compose up -d
npm run build
PORT=3000 node dist/main.js   # terminal 1
PORT=3001 node dist/main.js   # terminal 2: a second instance sharing Postgres and Redis

TOKEN=$(curl -s -XPOST localhost:3000/auth/dev-login -H 'content-type: application/json' -d '{"name":"An"}' | jq -r .token)
curl -s -XPOST localhost:3000/rooms -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"general"}'
```

Open `http://localhost:3000` in one tab and log in as "An", then open `http://localhost:3001` in another tab and log in as "Bình". Both paste the Room ID you just created and join the room. Expected result:

```text
# An's tab (instance :3000)
joined room, online now: an
Bình: hi An, I'm on instance 3001
An: hi Bình
✓ saved #2

# Bình's tab (instance :3001)
joined room, online now: an, bình
Bình: hi An, I'm on instance 3001
✓ saved #1
An: hi Bình
```

A few experiments worth doing:

- Type in An's tab: Bình's tab shows "An is typing..." and it clears on its own 3 seconds after typing stops.
- Stop instance 3001 (Ctrl+C). Bình's tab fails to reconnect; once you start it again, the tab resyncs on its own and shows the messages An sent while it was disconnected.
- In An's tab DevTools, run `socket.disconnect()`, send a message (it sits in the retry queue), then run `socket.connect()` within a few seconds. The message appears **only once** in the DB: `SELECT count(*) FROM messages`.
- Call `GET /rooms/<id>/messages?limit=2`, then use `nextCursor` for `?before=`: the pages follow on from each other with no duplicates and no gaps.
- `redis-cli TTL presence:an` returns the remaining seconds. Kill an instance outright with `kill -9`: within 60 seconds at most the key disappears.

## Common mistakes

- **Authenticating in `handleConnection` and only then calling `disconnect()`.** The socket is already connected and may have received a few events. Authenticate with middleware (`server.use`) to reject right at the handshake.
- **Only checking permissions at connection time.** Someone removed from a room is still in the Socket.IO room. When revoking access, call `server.in('user:<id>').socketsLeave('room:<roomId>')`.
- **Acking before saving to the DB.** The client shows ✓, but if the server crashes right afterwards the message is lost. The ack must come after the `INSERT`.
- **Resending without a `clientMsgId`.** With `retries`, every lost ack becomes a duplicate row.
- **Enabling `retries` on the client while a handler returns nothing.** Nest only calls the ack when the handler returns a value other than `undefined`. A packet without an ack gets resent and blocks the queue (packets are sent one at a time). Return `{ ok: true }`, or use `volatile` for events that can be dropped.
- **Paginating with `OFFSET`.** It gets slower with depth, and new messages arriving make the next page repeat old ones.
- **Not resyncing after a reconnect.** The Redis adapter doesn't store messages. A socket disconnected for 5 seconds misses those 5 seconds of messages.
- **Enabling long polling behind a load balancer without sticky sessions.** Polling requests land on a different instance, and the handshake fails with `400 Session ID unknown`.
- **The token expires but the socket lives on.** A connection can last for days. Disconnect the socket when `exp` is reached, and use `auth: (cb) => cb({ token: latestToken })` so the client picks up a new token when it reconnects.

## Extensions

1. Read receipts: add `lastReadMessageId` to `room_members`, a `message:read` event, and show the unread count.
2. Switch to `@socket.io/redis-streams-adapter`: this adapter survives temporary Redis disconnections and supports Socket.IO's Connection State Recovery.
3. Emit an `offline` event for users of a crashed instance: enable keyspace notifications (`notify-keyspace-events Ex`) and listen for `presence:*` keys expiring.
4. Rate limit messages per user (for example 10 messages per 5 seconds) with `INCR` + `EXPIRE` in Redis (the Caching with Redis lesson).
5. Put nginx in front of the 2 instances as a load balancer, configuring `proxy_set_header Upgrade` and `proxy_read_timeout`.
6. Send push notifications to offline users by connecting to the Notifications and email project.

## Further reading

- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways) and [Adapters](https://docs.nestjs.com/websockets/adapter)
- [Socket.IO: Rooms](https://socket.io/docs/v4/rooms/)
- [Socket.IO: Delivery guarantees](https://socket.io/docs/v4/delivery-guarantees)
- [Socket.IO: Client options (`ackTimeout`, `retries`)](https://socket.io/docs/v4/client-options/)
- [Socket.IO: Redis adapter](https://socket.io/docs/v4/redis-adapter/)
- [Socket.IO: Using multiple nodes (sticky session)](https://socket.io/docs/v4/using-multiple-nodes/)
- [Redis: SET (EX, NX)](https://redis.io/docs/latest/commands/set/)
