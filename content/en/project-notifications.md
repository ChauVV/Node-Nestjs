## Goals

We build the notification part of an online shop: when a customer places an order, the system sends a confirmation email and creates an in-app notification. The problem sounds simple, but three things must hold: notifications are **never lost** when Redis or SMTP has trouble, they are **never sent twice** when a job is retried, and we **never exceed** the email provider's quota.

Features:

- `POST /orders` writes the order **and** an `order.placed` outbox row in the **same transaction**.
- An outbox relay scans the outbox table and pushes events to BullMQ. Several relays can run in parallel thanks to `FOR UPDATE SKIP LOCKED`.
- A dispatcher reads the user's preferences, creates a `delivery` record for each channel, and pushes it into that channel's queue.
- Two channel workers: email (nodemailer, with Mailpit in dev) and in-app (written to the `notifications` table).
- Templates per event type and language (vi/en), with HTML escaping.
- Retries with exponential backoff and jitter, classifying transient versus permanent errors, dead-lettering when attempts run out, and rate limiting per provider.

You will practice: transactions (the Databases in NestJS: Prisma, TypeORM and transactions lesson), BullMQ in Nest (the Queues, cron jobs and internal events lesson), at-least-once delivery and idempotency (the Background jobs with BullMQ lesson), and row locking in PostgreSQL (the Indexes, transactions and the N+1 problem lesson).

## Architecture

```text
POST /orders ──► API ──BEGIN──► INSERT orders + INSERT outbox_events ──COMMIT
                                              │ (the API doesn't need Redis to accept orders)
                    Worker process            ▼
                    ┌─ OutboxRelay: SELECT ... FOR UPDATE SKIP LOCKED → queue "events" (jobId evt-<id>)
                    │                         ▼                         → UPDATE publishedAt
                    ├─ Dispatcher: preferences → INSERT deliveries ON CONFLICT DO NOTHING
                    │        ├──► queue "email" (jobId dlv-<id>, limiter 10/s) ──► EmailProcessor ──► SMTP (Mailpit)
                    │        └──► queue "inapp" (jobId dlv-<id>) ─────────────► InAppProcessor ──► notifications table
                    └─ Out of retries / permanent error → delivery.status = DEAD + alert log
```

| Table | Role |
|---|---|
| `orders` | Business data |
| `outbox_events` | `id bigserial, type, payload jsonb, createdAt, publishedAt`; partial index for unpublished rows |
| `notification_preferences` | `(userId, type, channel) → enabled`; no row means enabled |
| `deliveries` | One row per event × user × channel, `UNIQUE(eventId, userId, channel)`, status `PENDING`, `SENT` or `DEAD` |
| `notifications` | The in-app inbox, `UNIQUE(eventId, userId)` |

| Endpoint | Description |
|---|---|
| `POST /orders` | Create an order (writes the outbox in the same transaction) |
| `GET /notifications` | The 50 newest in-app notifications |
| `PATCH /notifications/:id/read` | Mark as read |
| `PUT /preferences` | Turn a channel on/off for an event type |

Design decisions:

- **An outbox instead of "write to the DB, then `queue.add()`".** Two systems can't commit at the same moment. Calling `add` after the commit loses the event if the process dies in between. Calling `add` before the commit lets the job run before the data exists, or run for a transaction that was rolled back. With an outbox, the event is data in the same database, and the relay guarantees **at-least-once** delivery.
- **Idempotency at every layer.** The relay can publish again (a crash after `addBulk` but before `COMMIT`), so `jobId = evt-<id>` blocks duplicate jobs. But old jobs get deleted by `removeOnComplete`, so the last line of defense is a `UNIQUE` constraint in the DB plus checking `status` before sending.
- **Email can't be exactly-once.** If SMTP accepted the message but the worker crashed before `UPDATE status = 'SENT'`, the retry sends it again. We shrink that window as much as possible, set a fixed `Message-ID` so mail clients collapse duplicates, and if the provider's API accepts an idempotency key, we pass the `deliveryId` as that key. In-app is different: writing `notifications` and updating `deliveries` happen in the same transaction, so it is effectively exactly once.
- **One queue per channel.** A slow or rate-limited email channel doesn't slow in-app down. Each queue has its own limiter, concurrency and retry policy.
- **The trade-off:** the polling relay adds about 1 second of latency, and event order isn't guaranteed when running several relays or workers.

## Implementation

### Step 1: Create the project and infrastructure

```bash
npx @nestjs/cli@latest new notify   # Nest 12 asks for the module system: choose CommonJS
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
    environment: { MP_ENABLE_CHAOS: 'true' } # lets us simulate SMTP errors in Try it out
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

### Step 2: Entities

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
@Index('idx_outbox_unpublished', ['id'], { where: '"publishedAt" IS NULL' }) // a small index holding only unpublished rows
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

### Step 3: Write the event to the outbox in the same transaction

```ts
// src/orders/orders.service.ts
@Injectable()
export class OrdersService {
  constructor(private readonly ds: DataSource) {}

  place(userId: string, total: number) {
    return this.ds.transaction(async (m) => {
      const order = await m.save(Order, { userId, total });
      // Same transaction: a commit keeps both, a rollback loses both
      await m.insert(OutboxEvent, {
        type: 'order.placed',
        payload: { orderId: order.id, userId, total },
      });
      return order;
    });
  }
}
```

`OrdersController` only needs a `@Post('orders')` that calls `place(userId, dto.total)`. `userId` comes from the `x-user-id` header to keep the demo short; for real use, take it from the JWT (the A complete auth service project). The API's `AppModule` imports `TypeOrmModule.forRoot({ type: 'postgres', url: config.databaseUrl, autoLoadEntities: true, synchronize: true })` (dev only) and does **not** need BullMQ.

### Step 4: The outbox relay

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
        if ((await this.publishBatch()) === BATCH) continue; // backlog remaining: go again right away
      } catch (err) {
        this.logger.error(err); // Redis/DB error: the outbox rows are still there, try again next time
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
        .setOnLocked('skip_locked') // skip any row another relay is holding
        .getMany();
      if (rows.length === 0) return 0;

      await this.events.addBulk(
        rows.map((e) => ({
          name: e.type,
          data: { eventId: e.id, type: e.type, payload: e.payload },
          opts: { jobId: `evt-${e.id}` }, // crash before COMMIT → publish again → the duplicate job is ignored
        })),
      );
      await m.update(OutboxEvent, { id: In(rows.map((e) => e.id)) }, { publishedAt: new Date() });
      return rows.length;
    });
  }
}
```

### Step 5: The dispatcher and templates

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
    const recipients: string[] = [payload.userId]; // order.placed: the order's owner
    for (const userId of recipients) {
      const disabled = await this.prefs.findBy({ userId, type, enabled: false });
      for (const channel of CHANNELS) {
        if (disabled.some((p) => p.channel === channel)) continue;
        // Even if this job runs again, no second delivery is created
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
  if (!t) throw new UnrecoverableError(`no template for ${type}`); // retrying won't make a template appear
  const { subject, text } = t(payload);
  // All dynamic data must go through esc() before entering HTML, otherwise it's HTML injection in email
  return { subject, text, html: `<h2>${esc(subject)}</h2><p>${esc(text)}</p>` };
}
```

### Step 6: The email channel worker

```ts
// src/notifications/email.processor.ts
@Processor('email', {
  concurrency: 5,
  limiter: { max: 10, duration: 1000 }, // provider quota: 10 emails/second for the WHOLE queue, all workers combined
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
    if (!d || d.status !== 'PENDING') return 'skipped'; // already sent on a previous run: do NOT send again
    const user = await this.ds.getRepository(User).findOneByOrFail({ id: d.userId });
    const event = await this.ds.getRepository(OutboxEvent).findOneByOrFail({ id: d.eventId });
    const msg = render(event.type, user.locale, event.payload);

    await this.deliveries.increment({ id: d.id }, 'attempts', 1);
    try {
      const info = await this.mailer.sendMail({
        from: config.mailFrom,
        to: user.email,
        ...msg,
        messageId: `<${d.id}@shop.local>`, // fixed Message-ID: a duplicate send carries the same ID
      });
      await this.deliveries.update({ id: d.id }, { status: 'SENT', sentAt: new Date(), providerMessageId: info.messageId });
    } catch (err) {
      const code = (err as { responseCode?: number }).responseCode;
      await this.deliveries.update({ id: d.id }, { lastError: String(err) });
      if (code === 421 || code === 451) {
        // The provider says it's overloaded: pause the WHOLE queue for 30 seconds; the job goes back to waiting and doesn't count as a failure
        await this.worker.rateLimit(30_000);
        throw Worker.RateLimitError();
      }
      if (code && code >= 500) throw new UnrecoverableError(`SMTP ${code}`); // 5xx = permanent error (bad address...)
      throw err; // network error, timeout, other 4xx → retry with backoff
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<{ deliveryId: string }>, err: Error) {
    const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError;
    if (!exhausted) return;
    // Dead letter: the DEAD record is where you investigate and re-drive; in practice also send an alert (Slack, PagerDuty)
    await this.deliveries.update({ id: job.data.deliveryId }, { status: 'DEAD', lastError: err.message });
    this.logger.error(`delivery ${job.data.deliveryId} DEAD after ${job.attemptsMade} attempts: ${err.message}`);
  }
}
```

### Step 7: The in-app channel and the worker process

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
      // Same transaction as the INSERT above: there is never a notification while the delivery is still PENDING
      await m.update(Delivery, { id: d.id }, { status: 'SENT', sentAt: new Date(), attempts: d.attempts + 1 });
    });
    // To push in realtime: emit to the user:<id> room (the Realtime chat app project) or over SSE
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
// src/worker.ts — run with: node dist/worker.js
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks(); // SIGTERM: stop the relay, close BullMQ workers after running jobs finish
}
bootstrap();
```

On the API side, `NotificationsController` reads `notifications` by `userId` (ordered by `createdAt DESC`, 50 at a time), marks items as read with `update({ id, userId, readAt: IsNull() }, { readAt: new Date() })`, and saves preferences with `prefs.upsert({ userId, type, channel, enabled }, ['userId', 'type', 'channel'])`.

## Try it out

```bash
docker compose up -d
npm run start:dev           # terminal 1: API, creates the tables
node --watch dist/worker.js # terminal 2: worker (start after terminal 1 has finished building)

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

Open `http://localhost:8025` to see the email in Mailpit. Then try the failure scenarios:

- **Redis is down:** `docker compose stop redis`, then place a few orders. The API still returns `201`, while `SELECT count(*) FROM outbox_events WHERE "publishedAt" IS NULL` keeps growing. Start Redis again and the relay drains everything and the emails go out.
- **SMTP is down:** `docker compose stop mailpit`, place an order, then watch `SELECT status, attempts, "lastError" FROM deliveries` with `attempts` rising at intervals of roughly 5s, 10s, 20s. Start it again within 2 minutes and the email arrives **exactly once**.
- **A permanent error:** turn on Mailpit's chaos mode with `curl -XPUT localhost:8025/api/v1/chaos -H 'content-type: application/json' -d '{"Recipient":{"ErrorCode":550,"Probability":100}}'`. The email delivery moves to `DEAD` right after the first attempt, while in-app is still `SENT`.
- **Turning a channel off:** `curl -XPUT localhost:3000/preferences -H "x-user-id: $U" -H 'content-type: application/json' -d '{"type":"order.placed","channel":"email","enabled":false}'`. The next order only creates an in-app notification.
- **Two workers:** run another `node dist/worker.js` in a third terminal and place 50 orders in a row. Mailpit receives exactly 50 emails, with no duplicates.

## Common mistakes

- **Dual writes:** `await repo.save(order); await queue.add(...)`. If the process dies between the two lines, the notification is lost. Moving `queue.add` inside the transaction doesn't fix it either: the job can run before the commit, or run for an order that was rolled back.
- **Sending email inside the request.** If SMTP is 3 seconds slow, the API is 3 seconds slow, and if SMTP fails, placing the order fails with it.
- **A relay without `SKIP LOCKED`.** Two relays will publish duplicates, and with only `FOR UPDATE` the second relay just waits on the lock.
- **Relying only on `jobId` for deduplication.** Once a job has been cleaned up by `removeOnComplete`, its `jobId` no longer protects anything. The last line of defense must be a DB constraint plus a status check.
- **Retrying every error.** SMTP `550` (mailbox doesn't exist) still fails after 6 retries, and it also hurts your sender reputation.
- **Rate limiting with `concurrency`.** `concurrency` is the number of parallel jobs on **one** worker. A provider quota must be set with `limiter`, because the limiter applies to the whole queue.
- **Not escaping data in templates.** A product name or user name containing `<a href=...>` turns your email into a phishing email.
- **Not handling jobs that run out of attempts.** The job sits quietly in Redis's `failed` set, and nobody knows a customer never got their email.
- **Letting the outbox table grow forever.** You need a scheduled job that deletes rows published more than 7 days ago.

## Extensions

1. Write an admin re-drive endpoint: move a `DEAD` delivery back to `PENDING` and enqueue it again with a new `jobId` (`dlv-<id>-r<n>`).
2. Push in-app notifications in realtime over SSE, or through the gateway from the Realtime chat app project (the `user:<id>` room).
3. Digest notifications: combine several events within 10 minutes into one email, using delayed jobs and `deduplication`.
4. Quiet hours in the user's timezone: an email created at 11 pm becomes a delayed job until 7 am.
5. Add an SMS or push channel with its own queue and limiter, plus failover to a second provider.
6. Replace polling with PostgreSQL's `LISTEN/NOTIFY`, or CDC (Debezium), to reduce latency.
7. Measure outbox lag (`now() - min(createdAt)` over unpublished rows) and the number of `DEAD` deliveries with Prometheus, and set up alerts (the Logging, metrics and tracing lesson).

## Further reading

- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [PostgreSQL: The locking clause (FOR UPDATE SKIP LOCKED)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [BullMQ: Retrying failing jobs](https://docs.bullmq.io/guide/retrying-failing-jobs) and [Rate limiting](https://docs.bullmq.io/guide/rate-limiting)
- [BullMQ: Idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs)
- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
- [Nodemailer: SMTP transport](https://nodemailer.com/smtp/)
- [Mailpit: Documentation](https://mailpit.axllent.org/docs/)
- [RFC 5321: SMTP reply codes](https://www.rfc-editor.org/rfc/rfc5321#section-4.2)
