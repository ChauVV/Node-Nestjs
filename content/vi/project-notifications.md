## Mục tiêu

Ta xây phần thông báo cho một cửa hàng online: khi khách đặt hàng, hệ thống gửi email xác nhận và tạo một thông báo trong ứng dụng (in-app). Bài toán nghe đơn giản, nhưng phải đảm bảo được ba điều: **không mất** thông báo khi Redis hay SMTP gặp sự cố, **không gửi trùng** khi job bị retry, và **không vượt quota** của nhà cung cấp email.

Tính năng:

- `POST /orders` ghi đơn hàng **và** một dòng outbox `order.placed` trong **cùng một transaction**.
- Outbox relay quét bảng outbox và đẩy sự kiện sang BullMQ. Nhiều relay chạy song song được nhờ `FOR UPDATE SKIP LOCKED`.
- Dispatcher đọc tuỳ chọn của người dùng, tạo một bản ghi `delivery` cho mỗi kênh rồi đẩy vào queue của kênh đó.
- Hai channel worker: email (nodemailer, dev dùng Mailpit) và in-app (ghi vào bảng `notifications`).
- Template theo loại sự kiện và ngôn ngữ (vi/en), có escape HTML.
- Retry với exponential backoff và jitter, phân loại lỗi tạm thời và lỗi vĩnh viễn, dead-letter khi hết lượt thử, rate limit theo provider.

Bạn sẽ luyện: transaction (bài Database trong NestJS: Prisma, TypeORM và transaction), BullMQ trong Nest (bài Queue, cron job và event nội bộ), at-least-once và idempotency (bài Background job với BullMQ), và cách khoá dòng trong PostgreSQL (bài Index, transaction và vấn đề N+1).

## Kiến trúc

```text
POST /orders ──► API ──BEGIN──► INSERT orders + INSERT outbox_events ──COMMIT
                                              │ (API không cần Redis để nhận đơn)
                    Worker process            ▼
                    ┌─ OutboxRelay: SELECT ... FOR UPDATE SKIP LOCKED → queue "events" (jobId evt-<id>)
                    │                         ▼                         → UPDATE publishedAt
                    ├─ Dispatcher: preferences → INSERT deliveries ON CONFLICT DO NOTHING
                    │        ├──► queue "email" (jobId dlv-<id>, limiter 10/s) ──► EmailProcessor ──► SMTP (Mailpit)
                    │        └──► queue "inapp" (jobId dlv-<id>) ─────────────► InAppProcessor ──► bảng notifications
                    └─ Hết lượt retry / lỗi vĩnh viễn → delivery.status = DEAD + log cảnh báo
```

| Bảng | Vai trò |
|---|---|
| `orders` | Dữ liệu nghiệp vụ |
| `outbox_events` | `id bigserial, type, payload jsonb, createdAt, publishedAt`; partial index cho dòng chưa publish |
| `notification_preferences` | `(userId, type, channel) → enabled`; không có dòng nghĩa là bật |
| `deliveries` | Một dòng cho mỗi sự kiện × user × kênh, `UNIQUE(eventId, userId, channel)`, trạng thái `PENDING`, `SENT` hoặc `DEAD` |
| `notifications` | Hộp thư in-app, `UNIQUE(eventId, userId)` |

| Endpoint | Mô tả |
|---|---|
| `POST /orders` | Tạo đơn hàng (ghi outbox trong cùng transaction) |
| `GET /notifications` | 50 thông báo in-app mới nhất |
| `PATCH /notifications/:id/read` | Đánh dấu đã đọc |
| `PUT /preferences` | Bật/tắt một kênh cho một loại sự kiện |

Các quyết định thiết kế:

- **Outbox thay vì "ghi DB rồi `queue.add()`".** Hai hệ thống không thể commit cùng lúc. Gọi `add` sau commit thì process chết giữa chừng là mất sự kiện. Gọi `add` trước commit thì job có thể chạy trước khi dữ liệu tồn tại, hoặc chạy cho một transaction đã rollback. Với outbox, sự kiện là dữ liệu trong cùng database, và relay đảm bảo **at-least-once**.
- **Idempotency ở mọi tầng.** Relay có thể publish lại (crash sau `addBulk` nhưng trước `COMMIT`), nên `jobId = evt-<id>` chặn job trùng. Nhưng job cũ bị xoá theo `removeOnComplete`, vì vậy lớp chặn cuối cùng là `UNIQUE` trong DB và việc kiểm tra `status` trước khi gửi.
- **Email không thể exactly-once.** Nếu SMTP đã nhận thư nhưng worker crash trước khi `UPDATE status = 'SENT'`, lần retry sẽ gửi lại. Ta thu hẹp cửa sổ này hết mức, đặt `Message-ID` cố định để mail client gộp bản trùng, và nếu provider có API nhận idempotency key thì truyền `deliveryId` vào. In-app thì khác: ghi `notifications` và cập nhật `deliveries` trong cùng một transaction, nên hiệu quả là đúng một lần.
- **Mỗi kênh một queue.** Kênh email chậm hoặc bị rate limit không làm in-app chậm theo. Mỗi queue có limiter, concurrency và chính sách retry riêng.
- **Đổi lại:** relay polling có độ trễ khoảng 1 giây, và thứ tự sự kiện không được đảm bảo khi chạy nhiều relay hoặc nhiều worker.

## Triển khai

### Bước 1: Khởi tạo project và hạ tầng

```bash
npx @nestjs/cli@latest new notify   # Nest 12 hỏi module system: chọn CommonJS
cd notify
npm i @nestjs/typeorm typeorm pg @nestjs/bullmq bullmq nodemailer class-validator class-transformer
npm i -D @types/nodemailer
```

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: notify }
    ports: ['5432:5432']
  redis:
    image: redis:7
    command: ['redis-server', '--maxmemory-policy', 'noeviction']
    ports: ['6379:6379']
  mailpit:
    image: axllent/mailpit:v1.34
    environment: { MP_ENABLE_CHAOS: 'true' } # cho phép giả lập lỗi SMTP ở phần Chạy thử
    ports: ['1025:1025', '8025:8025'] # 1025: SMTP, 8025: web UI + API
```

```ts
// src/config.ts
export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/notify',
  redis: { host: process.env.REDIS_HOST ?? 'localhost', port: 6379 },
  smtp: { host: process.env.SMTP_HOST ?? 'localhost', port: Number(process.env.SMTP_PORT ?? 1025) },
  mailFrom: process.env.MAIL_FROM ?? 'Shop <no-reply@shop.local>',
};
```

### Bước 2: Entity

```ts
// src/entities.ts
@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() email: string;
  @Column() name: string;
  @Column({ type: 'varchar', default: 'vi' }) locale: 'vi' | 'en';
}

@Entity('orders')
export class Order {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid') userId: string;
  @Column('int') total: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}

@Entity('outbox_events')
@Index('idx_outbox_unpublished', ['id'], { where: '"publishedAt" IS NULL' }) // index nhỏ, chỉ chứa dòng chưa publish
export class OutboxEvent {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' }) id: string;
  @Column() type: string;
  @Column('jsonb') payload: Record<string, any>;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @Column({ type: 'timestamptz', nullable: true }) publishedAt: Date | null;
}

@Entity('notification_preferences')
export class Preference {
  @PrimaryColumn('uuid') userId: string;
  @PrimaryColumn() type: string;
  @PrimaryColumn() channel: string;
  @Column() enabled: boolean;
}

@Entity('deliveries')
@Unique(['eventId', 'userId', 'channel'])
export class Delivery {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('bigint') eventId: string;
  @Column('uuid') userId: string;
  @Column() channel: string;
  @Column({ type: 'varchar', default: 'PENDING' }) status: 'PENDING' | 'SENT' | 'DEAD';
  @Column({ type: 'int', default: 0 }) attempts: number;
  @Column({ type: 'varchar', nullable: true }) lastError: string | null;
  @Column({ type: 'varchar', nullable: true }) providerMessageId: string | null;
  @Column({ type: 'timestamptz', nullable: true }) sentAt: Date | null;
}

@Entity('notifications')
@Unique(['eventId', 'userId'])
export class Notification {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('bigint') eventId: string;
  @Column('uuid') userId: string;
  @Column() title: string;
  @Column('text') body: string;
  @Column({ type: 'timestamptz', nullable: true }) readAt: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
```

### Bước 3: Ghi sự kiện vào outbox trong cùng transaction

```ts
// src/orders/orders.service.ts
@Injectable()
export class OrdersService {
  constructor(private readonly ds: DataSource) {}

  place(userId: string, total: number) {
    return this.ds.transaction(async (m) => {
      const order = await m.save(Order, { userId, total });
      // Cùng transaction: commit thì có cả hai, rollback thì mất cả hai
      await m.insert(OutboxEvent, {
        type: 'order.placed',
        payload: { orderId: order.id, userId, total },
      });
      return order;
    });
  }
}
```

`OrdersController` chỉ cần `@Post('orders')` gọi `place(userId, dto.total)`. `userId` lấy từ header `x-user-id` cho gọn demo; khi làm thật thì lấy từ JWT (dự án Auth service hoàn chỉnh). `AppModule` của API import `TypeOrmModule.forRoot({ type: 'postgres', url: config.databaseUrl, autoLoadEntities: true, synchronize: true })` (chỉ dev) và **không** cần BullMQ.

### Bước 4: Outbox relay

```ts
// src/outbox/outbox.relay.ts
const BATCH = 100;

@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private running = true;

  constructor(private readonly ds: DataSource, @InjectQueue('events') private readonly events: Queue) {}

  onApplicationBootstrap() {
    void this.loop();
  }

  onApplicationShutdown() {
    this.running = false;
  }

  private async loop() {
    while (this.running) {
      try {
        if ((await this.publishBatch()) === BATCH) continue; // còn tồn đọng: chạy tiếp ngay
      } catch (err) {
        this.logger.error(err); // Redis/DB lỗi: dòng outbox vẫn còn, lần sau thử lại
      }
      await sleep(1000); // import { setTimeout as sleep } from 'node:timers/promises'
    }
  }

  private publishBatch() {
    return this.ds.transaction(async (m) => {
      const rows = await m
        .getRepository(OutboxEvent)
        .createQueryBuilder('e')
        .where('e.publishedAt IS NULL')
        .orderBy('e.id')
        .limit(BATCH)
        .setLock('pessimistic_write') // FOR UPDATE
        .setOnLocked('skip_locked') // relay khác đang giữ dòng nào thì bỏ qua dòng đó
        .getMany();
      if (rows.length === 0) return 0;

      await this.events.addBulk(
        rows.map((e) => ({
          name: e.type,
          data: { eventId: e.id, type: e.type, payload: e.payload },
          opts: { jobId: `evt-${e.id}` }, // crash trước COMMIT → publish lại → job trùng bị bỏ qua
        })),
      );
      await m.update(OutboxEvent, { id: In(rows.map((e) => e.id)) }, { publishedAt: new Date() });
      return rows.length;
    });
  }
}
```

### Bước 5: Dispatcher và template

```ts
// src/notifications/dispatcher.processor.ts
type DomainEvent = { eventId: string; type: string; payload: Record<string, any> };
const CHANNELS = ['email', 'inapp'] as const;

@Processor('events')
export class DispatcherProcessor extends WorkerHost {
  constructor(
    @InjectRepository(Delivery) private readonly deliveries: Repository<Delivery>,
    @InjectRepository(Preference) private readonly prefs: Repository<Preference>,
    @InjectQueue('email') private readonly email: Queue,
    @InjectQueue('inapp') private readonly inapp: Queue,
  ) {
    super();
  }

  async process(job: Job<DomainEvent>) {
    const { eventId, type, payload } = job.data;
    const recipients: string[] = [payload.userId]; // order.placed: chủ đơn hàng
    for (const userId of recipients) {
      const disabled = await this.prefs.findBy({ userId, type, enabled: false });
      for (const channel of CHANNELS) {
        if (disabled.some((p) => p.channel === channel)) continue;
        // Job này chạy lại cũng không tạo delivery thứ hai
        await this.deliveries.createQueryBuilder().insert().values({ eventId, userId, channel }).orIgnore().execute();
        const d = await this.deliveries.findOneByOrFail({ eventId, userId, channel });
        if (d.status !== 'PENDING') continue;
        await (channel === 'email' ? this.email : this.inapp).add('send', { deliveryId: d.id }, { jobId: `dlv-${d.id}` });
      }
    }
  }
}
```

```ts
// src/notifications/templates.ts
type Locale = 'vi' | 'en';
type OrderPlaced = { orderId: string; total: number };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const vnd = (n: number, l: Locale) =>
  new Intl.NumberFormat(l === 'vi' ? 'vi-VN' : 'en-US', { style: 'currency', currency: 'VND' }).format(n);

const templates: Record<string, Record<Locale, (p: any) => { subject: string; text: string }>> = {
  'order.placed': {
    vi: (p: OrderPlaced) => ({
      subject: `Đã nhận đơn hàng #${p.orderId.slice(0, 8)}`,
      text: `Cảm ơn bạn! Đơn hàng trị giá ${vnd(p.total, 'vi')} đang được xử lý.`,
    }),
    en: (p: OrderPlaced) => ({
      subject: `We received order #${p.orderId.slice(0, 8)}`,
      text: `Thank you! Your order of ${vnd(p.total, 'en')} is being processed.`,
    }),
  },
};

export function render(type: string, locale: Locale, payload: unknown) {
  const t = templates[type]?.[locale] ?? templates[type]?.en;
  if (!t) throw new UnrecoverableError(`no template for ${type}`); // retry cũng không tự có template
  const { subject, text } = t(payload);
  // Mọi dữ liệu động phải qua esc() trước khi vào HTML, nếu không là HTML injection trong email
  return { subject, text, html: `<h2>${esc(subject)}</h2><p>${esc(text)}</p>` };
}
```

### Bước 6: Channel worker cho email

```ts
// src/notifications/email.processor.ts
@Processor('email', {
  concurrency: 5,
  limiter: { max: 10, duration: 1000 }, // quota provider: 10 email/giây cho CẢ queue, mọi worker cộng lại
})
export class EmailProcessor extends WorkerHost {
  private readonly logger = new Logger(EmailProcessor.name);

  constructor(
    private readonly ds: DataSource,
    @InjectRepository(Delivery) private readonly deliveries: Repository<Delivery>,
    @Inject(MAILER) private readonly mailer: Transporter,
  ) {
    super();
  }

  async process(job: Job<{ deliveryId: string }>) {
    const d = await this.deliveries.findOneBy({ id: job.data.deliveryId });
    if (!d || d.status !== 'PENDING') return 'skipped'; // đã gửi ở lần chạy trước: KHÔNG gửi lại
    const user = await this.ds.getRepository(User).findOneByOrFail({ id: d.userId });
    const event = await this.ds.getRepository(OutboxEvent).findOneByOrFail({ id: d.eventId });
    const msg = render(event.type, user.locale, event.payload);

    await this.deliveries.increment({ id: d.id }, 'attempts', 1);
    try {
      const info = await this.mailer.sendMail({
        from: config.mailFrom,
        to: user.email,
        ...msg,
        messageId: `<${d.id}@shop.local>`, // Message-ID cố định: bản gửi trùng có cùng ID
      });
      await this.deliveries.update({ id: d.id }, { status: 'SENT', sentAt: new Date(), providerMessageId: info.messageId });
    } catch (err) {
      const code = (err as { responseCode?: number }).responseCode;
      await this.deliveries.update({ id: d.id }, { lastError: String(err) });
      if (code === 421 || code === 451) {
        // Provider báo quá tải: dừng CẢ queue 30 giây; job quay lại hàng đợi, không tính là một lần thất bại
        await this.worker.rateLimit(30_000);
        throw Worker.RateLimitError();
      }
      if (code && code >= 500) throw new UnrecoverableError(`SMTP ${code}`); // 5xx = lỗi vĩnh viễn (địa chỉ sai...)
      throw err; // lỗi mạng, timeout, 4xx khác → retry với backoff
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<{ deliveryId: string }>, err: Error) {
    const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError;
    if (!exhausted) return;
    // Dead letter: bản ghi DEAD là nơi điều tra và re-drive; thực tế gửi thêm alert (Slack, PagerDuty)
    await this.deliveries.update({ id: job.data.deliveryId }, { status: 'DEAD', lastError: err.message });
    this.logger.error(`delivery ${job.data.deliveryId} DEAD after ${job.attemptsMade} attempts: ${err.message}`);
  }
}
```

### Bước 7: Kênh in-app và worker process

```ts
// src/notifications/inapp.processor.ts
@Processor('inapp', { concurrency: 20 })
export class InAppProcessor extends WorkerHost {
  constructor(private readonly ds: DataSource) {
    super();
  }

  async process(job: Job<{ deliveryId: string }>) {
    await this.ds.transaction(async (m) => {
      const d = await m.findOneBy(Delivery, { id: job.data.deliveryId });
      if (!d || d.status !== 'PENDING') return;
      const user = await m.findOneByOrFail(User, { id: d.userId });
      const event = await m.findOneByOrFail(OutboxEvent, { id: d.eventId });
      const msg = render(event.type, user.locale, event.payload);
      await m.createQueryBuilder().insert().into(Notification)
        .values({ eventId: d.eventId, userId: d.userId, title: msg.subject, body: msg.text })
        .orIgnore().execute();
      // Cùng transaction với INSERT ở trên: không bao giờ có thông báo mà delivery vẫn PENDING
      await m.update(Delivery, { id: d.id }, { status: 'SENT', sentAt: new Date(), attempts: d.attempts + 1 });
    });
    // Muốn đẩy realtime: emit tới room user:<id> (dự án Ứng dụng chat realtime) hoặc qua SSE
  }
}
```

```ts
// src/worker.module.ts
@Module({
  imports: [
    TypeOrmModule.forRoot({ type: 'postgres', url: config.databaseUrl, autoLoadEntities: true }),
    TypeOrmModule.forFeature([User, OutboxEvent, Preference, Delivery, Notification]),
    BullModule.forRoot({
      connection: config.redis,
      defaultJobOptions: {
        attempts: 6,
        backoff: { type: 'exponential', delay: 5000, jitter: 0.3 }, // ~5s, 10s, 20s, 40s, 80s
        removeOnComplete: { age: 24 * 3600 },
        removeOnFail: { age: 14 * 24 * 3600 },
      },
    }),
    BullModule.registerQueue({ name: 'events' }, { name: 'email' }, { name: 'inapp' }),
  ],
  providers: [
    OutboxRelay,
    DispatcherProcessor,
    EmailProcessor,
    InAppProcessor,
    {
      provide: MAILER, // export const MAILER = Symbol('MAILER')
      useFactory: () => nodemailer.createTransport({ ...config.smtp, secure: false, pool: true, maxConnections: 5 }),
    },
  ],
})
export class WorkerModule {}
```

```ts
// src/worker.ts — chạy bằng: node dist/worker.js
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks(); // SIGTERM: dừng relay, đóng worker BullMQ sau khi job đang chạy xong
}
bootstrap();
```

Phía API, `NotificationsController` đọc `notifications` theo `userId` (sắp xếp `createdAt DESC`, lấy 50), đánh dấu đã đọc bằng `update({ id, userId, readAt: IsNull() }, { readAt: new Date() })`, và lưu tuỳ chọn bằng `prefs.upsert({ userId, type, channel, enabled }, ['userId', 'type', 'channel'])`.

## Chạy thử

```bash
docker compose up -d
npm run start:dev           # terminal 1: API, tạo bảng
node --watch dist/worker.js # terminal 2: worker (chạy sau khi terminal 1 build xong)

U=8f8a5c1e-0000-4000-8000-000000000001
docker compose exec -T postgres psql -U app -d notify -c \
  "INSERT INTO users (id, email, name, locale) VALUES ('$U', 'an@example.com', 'An', 'vi')"
curl -s -XPOST localhost:3000/orders -H "x-user-id: $U" -H 'content-type: application/json' -d '{"total": 250000}'
curl -s localhost:8025/api/v1/messages | jq -r '.messages[] | "\(.To[0].Address)  \(.Subject)"'
curl -s localhost:3000/notifications -H "x-user-id: $U" | jq '.[0].title'
```

```text
an@example.com  Đã nhận đơn hàng #3c2f9a1b
"Đã nhận đơn hàng #3c2f9a1b"
```

Mở `http://localhost:8025` để xem email trong Mailpit. Sau đó thử các tình huống lỗi:

- **Redis chết:** `docker compose stop redis`, rồi đặt vài đơn. API vẫn trả `201`, còn `SELECT count(*) FROM outbox_events WHERE "publishedAt" IS NULL` tăng dần. Bật lại Redis, relay tự xả hết và email được gửi.
- **SMTP chết:** `docker compose stop mailpit`, đặt một đơn, rồi xem `SELECT status, attempts, "lastError" FROM deliveries` với `attempts` tăng theo khoảng 5s, 10s, 20s. Bật lại trong vòng 2 phút thì email đến **đúng một lần**.
- **Lỗi vĩnh viễn:** bật chaos của Mailpit bằng `curl -XPUT localhost:8025/api/v1/chaos -H 'content-type: application/json' -d '{"Recipient":{"ErrorCode":550,"Probability":100}}'`. Delivery email chuyển sang `DEAD` ngay sau lần thử đầu, còn in-app vẫn `SENT`.
- **Tắt kênh:** `curl -XPUT localhost:3000/preferences -H "x-user-id: $U" -H 'content-type: application/json' -d '{"type":"order.placed","channel":"email","enabled":false}'`. Đơn tiếp theo chỉ tạo thông báo in-app.
- **Hai worker:** chạy thêm `node dist/worker.js` ở terminal thứ ba rồi đặt 50 đơn liên tục. Mailpit nhận đúng 50 email, không trùng.

## Lỗi thường gặp

- **Dual write:** `await repo.save(order); await queue.add(...)`. Process chết giữa hai dòng là mất thông báo. Đặt `queue.add` vào trong transaction cũng không giải quyết được: job có thể chạy trước khi commit, hoặc chạy cho một đơn đã rollback.
- **Gửi email ngay trong request.** SMTP chậm 3 giây thì API chậm 3 giây, SMTP lỗi thì đặt hàng lỗi theo.
- **Relay không dùng `SKIP LOCKED`.** Chạy hai relay sẽ publish trùng, còn chỉ có `FOR UPDATE` thì relay thứ hai đứng chờ khoá.
- **Chỉ dựa vào `jobId` để chống trùng.** Job đã bị `removeOnComplete` dọn thì `jobId` không còn tác dụng. Lớp chặn cuối cùng phải là constraint trong DB và việc kiểm tra trạng thái.
- **Retry mọi lỗi.** SMTP `550` (hộp thư không tồn tại) có retry 6 lần vẫn lỗi, mà còn làm xấu điểm uy tín người gửi.
- **Rate limit bằng `concurrency`.** `concurrency` là số job song song trên **một** worker. Quota của provider phải đặt bằng `limiter`, vì limiter áp dụng cho toàn queue.
- **Không escape dữ liệu trong template.** Tên sản phẩm hay tên người dùng chứa `<a href=...>` sẽ biến email của bạn thành email phishing.
- **Không xử lý job hết lượt thử.** Job nằm im trong tập `failed` của Redis, không ai biết có khách không nhận được email.
- **Để bảng outbox phình mãi.** Cần job định kỳ xoá các dòng đã publish quá 7 ngày.

## Mở rộng

1. Viết endpoint re-drive cho admin: chuyển delivery `DEAD` về `PENDING` rồi enqueue lại với `jobId` mới (`dlv-<id>-r<n>`).
2. Đẩy thông báo in-app realtime qua SSE, hoặc qua gateway của dự án Ứng dụng chat realtime (room `user:<id>`).
3. Gom thông báo (digest): nhiều sự kiện trong 10 phút thành một email, dùng delayed job và `deduplication`.
4. Giờ yên lặng theo múi giờ người dùng: email tạo lúc 23h được đẩy thành delayed job tới 7h sáng.
5. Thêm kênh SMS hoặc push với queue và limiter riêng, kèm failover sang provider thứ hai.
6. Thay polling bằng `LISTEN/NOTIFY` của PostgreSQL, hoặc CDC (Debezium) để giảm độ trễ.
7. Đo độ trễ outbox (`now() - min(createdAt)` của dòng chưa publish) và số delivery `DEAD` bằng Prometheus, đặt cảnh báo (bài Logging, metrics và tracing).

## Đọc thêm

- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [PostgreSQL: The locking clause (FOR UPDATE SKIP LOCKED)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [BullMQ: Retrying failing jobs](https://docs.bullmq.io/guide/retrying-failing-jobs) và [Rate limiting](https://docs.bullmq.io/guide/rate-limiting)
- [BullMQ: Idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs)
- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
- [Nodemailer: SMTP transport](https://nodemailer.com/smtp/)
- [Mailpit: Documentation](https://mailpit.axllent.org/docs/)
- [RFC 5321: SMTP reply codes](https://www.rfc-editor.org/rfc/rfc5321#section-4.2)
