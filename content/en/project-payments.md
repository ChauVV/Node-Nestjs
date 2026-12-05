## Goals

We build the payment backend for a small shop: customers create an order, pay by card through Stripe, and the order only moves to "paid" **when Stripe confirms it via a webhook**. In this area a small bug means losing real money, so every step must survive retries, duplicate requests and events arriving out of order.

Features:

- Create orders: the client only sends product codes and quantities, and **the server computes the amount** from its price list.
- Create a payment with a Stripe PaymentIntent, with a mandatory `Idempotency-Key` header. Calling again with the same key returns exactly the previous response.
- Webhook `POST /webhooks/stripe`: verify the signature on the raw body, dedup by event id, and update state inside a transaction with a row lock.
- An explicit state machine for payments that automatically ignores stale events arriving late.
- A periodic reconciliation job that asks Stripe again about "stuck" payments.

You will practice: storing money as integers, idempotency on both sides, handling webhooks safely, transactions and `SELECT ... FOR UPDATE`, and designing so that every operation can run many times and still produce the same result.

## Architecture

```text
Browser (Stripe.js)                     NestJS API                              Stripe
  │ POST /orders {sku, qty}   ───────►  compute amount, save order
  │ POST /orders/:id/payments ───────►  Idempotency-Key ──► paymentIntents.create ──►
  │ ◄──────────── clientSecret ───────
  │ confirmPayment(clientSecret) ────────────────────────────────────────────────►
  │                                     POST /webhooks/stripe ◄──── event (HMAC-signed)
  │                                       verify → dedup → lock → state machine → order paid
  │                                     reconciliation cron ────► paymentIntents.retrieve
  │ GET /orders/:id ─────────────────►  { status: "paid" }
```

Data model (PostgreSQL):

| Table | Main columns | Notes |
|---|---|---|
| `orders` | `id`, `user_id`, `status`, `amount`, `currency`, `items` (jsonb) | `items` stores the price at order time |
| `payments` | `id`, `order_id`, `status`, `amount`, `currency`, `provider_payment_id` (unique) | An order can have several attempts |
| `webhook_events` | `id` (PK = Stripe's event id), `type`, `received_at` | Dedup |
| `idempotency_keys` | PK (`user_id`, `key`), `request_hash`, `status_code`, `response_body` | Response replay |

API:

| Method | Path | Description |
|---|---|---|
| `POST` | `/orders` | Create an order from `{ items: [{ sku, qty }] }` |
| `GET` | `/orders/:id` | Get the order status |
| `POST` | `/orders/:id/payments` | Create or fetch the PaymentIntent, requires `Idempotency-Key`, returns `clientSecret` |
| `POST` | `/webhooks/stripe` | Receive events from Stripe |

Design decisions and trade-offs:

- **The webhook is the source of truth**, not the "payment successful" page on the frontend. The customer may close the tab before the redirect, and anyone can call the redirect URL.
- **Money is an integer in minor units**: cents for USD; VND is zero-decimal, so one unit is one dong. Never use floats, because `0.1 + 0.2 !== 0.3`.
- **Two layers of idempotency**: our API accepts an `Idempotency-Key` from the client, then passes an `idempotencyKey` on to Stripe so that server-side retries don't create a second PaymentIntent either.
- **Don't call Stripe while holding a row lock.** A short transaction makes the decision, the network call happens outside. In exchange, you must handle the "payment exists but has no PaymentIntent yet" state when a previous call failed midway.
- **Dedup and the state update share one transaction.** If processing fails, the dedup record is rolled back too, and Stripe's retry gets processed again.
- **Out-of-order events** are blocked by the state machine rather than by comparing timestamps. The alternative is to call the API for the latest state on every event: more accurate, but costs an extra request.

## Implementation

### Step 1: Set up the project and infrastructure

```bash
npm i -g @nestjs/cli
nest new shop-payments --package-manager npm --strict
cd shop-payments
npm i @nestjs/typeorm typeorm pg typeorm-naming-strategies @nestjs/config @nestjs/schedule \
  stripe class-validator class-transformer
```

Folder structure (a single module to keep it compact; a larger project would split `orders`, `payments`, `webhooks`):

```text
src/
  main.ts                    # rawBody: true
  app.module.ts
  common/money.ts            # transformer for bigint columns
  orders/                    # order.entity.ts, create-order.dto.ts, orders.service.ts, orders.controller.ts
  payments/                  # payment.entity.ts, payment-state.ts, payments.service.ts, reconciliation.job.ts
  idempotency/               # idempotency-key.entity.ts, idempotency.interceptor.ts
  webhooks/                  # webhook-event.entity.ts, stripe-webhook.controller.ts
```

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: shop
    ports: ['5432:5432']
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U app -d shop']
      interval: 5s
      retries: 10
```

```dotenv
# .env
DATABASE_URL=postgres://app:app@localhost:5432/shop
STRIPE_SECRET_KEY=sk_test_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx   # printed by the `stripe listen` command
```

```ts
// src/app.module.ts (imports omitted)
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        url: config.getOrThrow('DATABASE_URL'),
        autoLoadEntities: true,
        namingStrategy: new SnakeNamingStrategy(), // providerPaymentId → provider_payment_id
        synchronize: true, // dev ONLY. Production uses migrations
      }),
    }),
    TypeOrmModule.forFeature([Order, Payment, WebhookEvent, IdempotencyKey]),
  ],
  controllers: [OrdersController, StripeWebhookController],
  providers: [
    OrdersService, PaymentsService, ReconciliationJob, IdempotencyInterceptor,
    // The Stripe class itself is the DI token → inject with `private readonly stripe: Stripe`
    { provide: Stripe, inject: [ConfigService], useFactory: (c: ConfigService) => new Stripe(c.getOrThrow('STRIPE_SECRET_KEY')) },
  ],
})
export class AppModule {}
```

### Step 2: Money and entities

```ts
// src/common/money.ts
import type { ValueTransformer } from 'typeorm';

// pg returns bigint columns as strings (they can exceed Number.MAX_SAFE_INTEGER).
// Our minor-unit amounts are always below 2^53, so convert to number, with a check.
export const bigintMoney: ValueTransformer = {
  to: (v?: number) => v,
  from: (v: string | null) => {
    if (v === null) return null;
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`Unsafe money value ${v}`);
    return n;
  },
};
```

```ts
// src/orders/order.entity.ts
import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { bigintMoney } from '../common/money';

export type OrderStatus = 'pending_payment' | 'paid' | 'canceled';

@Entity('orders')
export class Order {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('text') userId!: string;
  @Column({ type: 'text', default: 'pending_payment' }) status!: OrderStatus;
  @Column({ type: 'bigint', transformer: bigintMoney }) amount!: number; // minor unit
  @Column({ type: 'char', length: 3 }) currency!: string;                  // 'usd'
  @Column('jsonb') items!: { sku: string; qty: number; unitAmount: number }[]; // price snapshot
  @CreateDateColumn() createdAt!: Date;
}
```

```ts
// src/payments/payment.entity.ts
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { bigintMoney } from '../common/money';
import type { PaymentStatus } from './payment-state';

@Entity('payments')
export class Payment {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Index() @Column('uuid') orderId!: string;
  @Column({ type: 'text', default: 'requires_payment' }) status!: PaymentStatus;
  @Column({ type: 'bigint', transformer: bigintMoney }) amount!: number;
  @Column({ type: 'char', length: 3 }) currency!: string;
  @Index({ unique: true }) @Column({ type: 'text', nullable: true }) providerPaymentId!: string | null;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}
```

The other two entities are very simple. `WebhookEvent` has `@PrimaryColumn('text') id` (Stripe's event id), `type` and `receivedAt`. `IdempotencyKey` has a composite primary key `userId` + `key`, plus `requestHash`, `statusCode` (nullable), `responseBody` (jsonb, nullable) and `createdAt`.

### Step 3: The state machine

```ts
// src/payments/payment-state.ts
import type Stripe from 'stripe';

export type PaymentStatus = 'requires_payment' | 'processing' | 'succeeded' | 'failed' | 'canceled' | 'refunded';

// Table of valid transitions. Not in the table = not allowed.
const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  requires_payment: ['processing', 'succeeded', 'failed', 'canceled'],
  processing: ['succeeded', 'failed'],
  failed: ['processing', 'succeeded', 'canceled'], // customer tries another card on the same PaymentIntent
  succeeded: ['refunded'],
  canceled: [],
  refunded: [],
};

export const canTransition = (from: PaymentStatus, to: PaymentStatus) => TRANSITIONS[from].includes(to);

// Stripe has more states than we need: collapse them into the small set the business cares about
export function fromStripe(pi: Stripe.PaymentIntent): PaymentStatus {
  switch (pi.status) {
    case 'succeeded': return 'succeeded';
    case 'processing': return 'processing';
    case 'canceled': return 'canceled';
    case 'requires_payment_method': return pi.last_payment_error ? 'failed' : 'requires_payment';
    default: return 'requires_payment'; // requires_action, requires_confirmation, requires_capture
  }
}
```

Stripe does not guarantee the order in which events are delivered. Thanks to the table above, a `payment_intent.processing` arriving **after** `payment_intent.succeeded` is ignored because `succeeded → processing` is invalid. Orders have their own, simpler state machine: `pending_payment → paid | canceled`.

### Step 4: Create orders without trusting the client's amount

```ts
// src/orders/create-order.dto.ts
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsInt, IsString, Max, Min, ValidateNested } from 'class-validator';

class OrderItemDto {
  @IsString() sku!: string;
  @IsInt() @Min(1) @Max(100) qty!: number;
}

export class CreateOrderDto {
  @ValidateNested({ each: true }) @Type(() => OrderItemDto) @ArrayMinSize(1) @ArrayMaxSize(50)
  items!: OrderItemDto[];
}
```

```ts
// src/orders/orders.service.ts
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateOrderDto } from './create-order.dto';
import { Order } from './order.entity';

// Prices are decided by the server (in practice read from a products table). Unit: cents.
const PRICES: Record<string, number> = { 'TSHIRT-01': 1999, 'MUG-01': 850 };

@Injectable()
export class OrdersService {
  constructor(@InjectRepository(Order) private readonly orders: Repository<Order>) {}

  create(userId: string, dto: CreateOrderDto) {
    const items = dto.items.map(({ sku, qty }) => {
      const unitAmount = PRICES[sku];
      if (unitAmount === undefined) throw new BadRequestException(`Unknown sku ${sku}`);
      return { sku, qty, unitAmount };
    });
    const amount = items.reduce((sum, i) => sum + i.unitAmount * i.qty, 0); // integer addition: no rounding errors
    return this.orders.save(this.orders.create({ userId, items, amount, currency: 'usd' }));
  }

  async findOne(id: string, userId: string) {
    const order = await this.orders.findOneBy({ id, userId });
    if (!order) throw new NotFoundException();
    return order;
  }
}
```

```ts
// src/orders/orders.controller.ts (imports omitted)
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService, private readonly payments: PaymentsService) {}

  // x-user-id is only for trying it out. In practice use req.user.id from JwtAuthGuard (the complete auth service project).
  @Post()
  create(@Headers('x-user-id') userId: string, @Body() dto: CreateOrderDto) {
    return this.orders.create(userId, dto);
  }

  @Get(':id')
  get(@Headers('x-user-id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.findOne(id, userId);
  }

  @Post(':id/payments')
  @UseInterceptors(IdempotencyInterceptor)
  pay(@Headers('x-user-id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.createIntent(id, userId);
  }
}
```

The global `ValidationPipe` runs with `whitelist` and `forbidNonWhitelisted` (step 7), so a client that tries to add `"amount": 1` gets a `400`. DTO details are in the Validation, DTOs and consistent API errors lesson.

### Step 5: Idempotency-Key

The client generates a UUID per payment **intent** and sends that same key again when it retries (network loss, timeout, double click). The interceptor wraps the handler; how interceptors work is covered in the Request lifecycle: middleware, guards, interceptors, pipes, filters lesson.

```ts
// src/idempotency/idempotency.interceptor.ts
import {
  BadRequestException, CallHandler, ConflictException, ExecutionContext, Injectable,
  NestInterceptor, UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { Observable, catchError, concatMap, of } from 'rxjs';
import { DataSource } from 'typeorm';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(private readonly ds: DataSource) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (!key || key.length > 255) throw new BadRequestException('Idempotency-Key header is required');
    const userId = req.header('x-user-id') ?? 'anonymous'; // in practice: req.user.id
    // Hash the method, path and body: the same key with a different request is a client error
    const hash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl} ${JSON.stringify(req.body ?? {})}`)
      .digest('hex');

    // INSERT first: whoever manages to insert does the work. With two concurrent requests only one wins.
    const inserted = await this.ds.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING key`,
      [userId, key, hash],
    );
    if (inserted.length === 0) {
      const [row] = await this.ds.query(
        `SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE user_id = $1 AND key = $2`,
        [userId, key],
      );
      if (row.request_hash !== hash) throw new UnprocessableEntityException('Idempotency-Key reused for a different request');
      if (row.status_code === null) throw new ConflictException('A request with this Idempotency-Key is in progress');
      res.setHeader('Idempotent-Replayed', 'true');
      return of(row.response_body); // replay the old body, do NOT run the handler again
    }

    return next.handle().pipe(
      // Save the response first, then return it to the client
      concatMap(async (body) => {
        await this.ds.query(
          `UPDATE idempotency_keys SET status_code = $3, response_body = $4 WHERE user_id = $1 AND key = $2`,
          [userId, key, res.statusCode, JSON.stringify(body)],
        );
        return body;
      }),
      // If the handler fails, delete the key so the client can retry with that same key
      catchError(async (err) => {
        await this.ds.query(`DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2`, [userId, key]);
        throw err;
      }),
    );
  }
}
```

Keys should expire (Stripe keeps them for 24 hours): a job cleans up old keys, and also keys with `status_code IS NULL` older than a few minutes, since those are requests abandoned when the process died midway.

### Step 6: Create the PaymentIntent

```ts
// src/payments/payments.service.ts
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import Stripe from 'stripe';
import { DataSource, EntityManager, In } from 'typeorm';
import { Order } from '../orders/order.entity';
import { Payment } from './payment.entity';
import { canTransition, fromStripe } from './payment-state';

@Injectable()
export class PaymentsService {
  private readonly log = new Logger(PaymentsService.name);
  constructor(private readonly ds: DataSource, private readonly stripe: Stripe) {}

  async createIntent(orderId: string, userId: string) {
    // 1) SHORT transaction: lock the order, fetch the open payment or create one. No network calls here.
    const payment = await this.ds.transaction(async (m) => {
      const order = await m.findOne(Order, { where: { id: orderId, userId }, lock: { mode: 'pessimistic_write' } });
      if (!order) throw new NotFoundException();
      if (order.status !== 'pending_payment') throw new ConflictException(`Order is ${order.status}`);
      const open = await m.findOneBy(Payment, { orderId, status: In(['requires_payment', 'failed']) });
      return open ?? m.save(m.create(Payment, { orderId, amount: order.amount, currency: order.currency }));
    });

    // 2) Call Stripe outside the transaction. The idempotencyKey is tied to payment.id:
    //    if the previous attempt failed midway, Stripe now returns EXACTLY the PaymentIntent it created.
    const pi = payment.providerPaymentId
      ? await this.stripe.paymentIntents.retrieve(payment.providerPaymentId)
      : await this.stripe.paymentIntents.create(
          {
            amount: payment.amount, // from the DB, never from the request
            currency: payment.currency,
            automatic_payment_methods: { enabled: true },
            metadata: { orderId, paymentId: payment.id },
          },
          { idempotencyKey: `payment-${payment.id}` },
        );
    if (!payment.providerPaymentId) {
      await this.ds.getRepository(Payment).update(payment.id, { providerPaymentId: pi.id });
    }
    return { paymentId: payment.id, clientSecret: pi.client_secret };
  }
```

The frontend uses `clientSecret` with Stripe.js (`stripe.confirmPayment(...)`). Card numbers go straight from the browser to Stripe without passing through our server, which shrinks the PCI DSS scope a lot. Two concurrent payment-creation requests for the same order queue up at `FOR UPDATE`; the second one sees the open payment and reuses it.

### Step 7: Webhook: raw body and signature

```ts
// src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  // rawBody: true → Nest additionally keeps the original Buffer in req.rawBody; the JSON body is still parsed as usual
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
  app.enableShutdownHooks();
  await app.listen(3000);
}
bootstrap();
```

```ts
// src/webhooks/stripe-webhook.controller.ts
import { BadRequestException, Controller, Headers, HttpCode, Post, Req, type RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import Stripe from 'stripe';
import { PaymentsService } from '../payments/payments.service';

@Controller('webhooks/stripe')
export class StripeWebhookController {
  constructor(
    private readonly stripe: Stripe,
    private readonly payments: PaymentsService,
    private readonly config: ConfigService,
  ) {}

  @Post()
  @HttpCode(200)
  async handle(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature?: string) {
    let event: Stripe.Event;
    try {
      // The signature is an HMAC over the EXACT bytes Stripe sent. JSON.stringify(req.body) yields a different string → bad signature.
      // constructEvent also checks the timestamp (5 minutes of skew by default) to prevent replays.
      event = this.stripe.webhooks.constructEvent(
        req.rawBody!, signature ?? '', this.config.getOrThrow('STRIPE_WEBHOOK_SECRET'),
      );
    } catch {
      throw new BadRequestException('Invalid signature');
    }
    await this.payments.handleEvent(event);
    return { received: true }; // 2xx = Stripe stops retrying. On 5xx Stripe retries for several days
  }
}
```

This route must not sit behind an auth guard (Stripe doesn't have your JWT) or CSRF middleware. The signature is its authentication mechanism.

### Step 8: Process events: dedup, row locks, ordering

```ts
// src/payments/payments.service.ts (continued, inside the PaymentsService class)
  async handleEvent(event: Stripe.Event) {
    if (!event.type.startsWith('payment_intent.')) return; // an event we don't care about: still return 200
    const pi = event.data.object as Stripe.PaymentIntent;

    await this.ds.transaction(async (m) => {
      // Dedup: the event id is the PK. Stripe delivers at-least-once, so it may resend.
      const inserted = await m.query(
        `INSERT INTO webhook_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [event.id, event.type],
      );
      if (inserted.length === 0) return this.log.log(`duplicate ${event.id}, skip`);
      await this.applyStatus(m, pi, event.type);
    }); // applyStatus throws → the dedup record is rolled back too → Stripe's retry gets processed again
  }

  // Shared by the webhook and the reconciliation job
  async applyStatus(m: EntityManager, pi: Stripe.PaymentIntent, source: string) {
    // FOR UPDATE: two events for the same payment (or webhook + cron) queue up instead of overwriting each other
    const payment = await m.findOne(Payment, {
      where: { providerPaymentId: pi.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payment) return this.log.warn(`unknown PaymentIntent ${pi.id} (${source})`);
    if (pi.amount !== payment.amount || pi.currency !== payment.currency) {
      // Never mark as paid when the amount differs. Fire an alert so a human checks it.
      return this.log.error(`amount mismatch on ${pi.id}: ${pi.amount} ${pi.currency}`);
    }
    const next = fromStripe(pi);
    if (next === payment.status) return;
    if (!canTransition(payment.status, next)) {
      return this.log.warn(`ignore ${payment.status} -> ${next} (${source})`); // a stale event arriving late
    }
    await m.update(Payment, payment.id, { status: next });
    if (next === 'succeeded') {
      const res = await m.update(Order, { id: payment.orderId, status: 'pending_payment' }, { status: 'paid' });
      if (res.affected === 0) this.log.error(`order ${payment.orderId} is not pending but was paid: refund?`);
    }
    this.log.log(`payment ${payment.id}: ${payment.status} -> ${next} (${source})`);
  }
}
```

The webhook must respond quickly. Slow work such as sending a confirmation email or notifying the warehouse goes into an outbox within the same transaction, for a worker to handle (the Notifications and email project). The theory of locks and isolation levels is in the Indexes, transactions and the N+1 problem lesson.

### Step 9: Reconciliation

```ts
// src/payments/reconciliation.job.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import Stripe from 'stripe';
import { DataSource, In, IsNull, LessThan, Not } from 'typeorm';
import { Payment } from './payment.entity';
import { PaymentsService } from './payments.service';

@Injectable()
export class ReconciliationJob {
  private readonly log = new Logger(ReconciliationJob.name);
  constructor(private readonly ds: DataSource, private readonly stripe: Stripe, private readonly payments: PaymentsService) {}

  // Webhooks can get lost (endpoint down too long, wrong secret...). The cron asks Stripe again about "stuck" payments.
  @Cron(CronExpression.EVERY_10_MINUTES)
  async run() {
    const runner = this.ds.createQueryRunner();
    await runner.connect(); // an advisory lock belongs to a connection → hold a dedicated connection
    try {
      // Many replicas run the cron: only the instance that gets the lock does the work
      const [{ locked }] = await runner.query(`SELECT pg_try_advisory_lock(4242) AS locked`);
      if (!locked) return;
      try {
        const stuck = await this.ds.getRepository(Payment).find({
          where: {
            status: In(['requires_payment', 'processing']),
            providerPaymentId: Not(IsNull()),
            updatedAt: LessThan(new Date(Date.now() - 15 * 60_000)),
          },
          take: 100,
        });
        for (const p of stuck) {
          const pi = await this.stripe.paymentIntents.retrieve(p.providerPaymentId!);
          await this.ds.transaction((m) => this.payments.applyStatus(m, pi, 'reconciliation'));
        }
        this.log.log(`checked ${stuck.length} payments`);
      } finally {
        await runner.query(`SELECT pg_advisory_unlock(4242)`);
      }
    } finally {
      await runner.release();
    }
  }
}
```

This is state reconciliation. Financial reconciliation runs daily: compare the total of `succeeded` payments in the DB with Stripe's balance transactions and payout reports; even a one-cent difference needs a human to look at it. Replacing the cron with a BullMQ repeatable job works too (the Queues, cron jobs and internal events lesson).

## Try it out

```bash
docker compose up -d
stripe login
stripe listen --forward-to localhost:3000/webhooks/stripe   # prints whsec_... → paste it into .env
npm run start:dev
```

```bash
# 1) Create an order. Try adding "amount": 1 to the body → 400
curl -s localhost:3000/orders -H 'content-type: application/json' -H 'x-user-id: u1' \
  -d '{"items":[{"sku":"TSHIRT-01","qty":2}]}'
# {"id":"0b6f...","userId":"u1","amount":3998,"currency":"usd","status":"pending_payment",...}

# 2) Create a payment. Run it twice: same paymentId, same clientSecret, the 2nd has the Idempotent-Replayed header
curl -si -X POST localhost:3000/orders/0b6f.../payments -H 'x-user-id: u1' -H 'Idempotency-Key: 4f1c2a'
# {"paymentId":"9d2e...","clientSecret":"pi_3Qx..._secret_..."}

# 3) Same key but a different order → 422
curl -s -X POST localhost:3000/orders/<OTHER_ORDER>/payments -H 'x-user-id: u1' -H 'Idempotency-Key: 4f1c2a'

# 4) Simulate the customer paying with a test card (instead of Stripe.js on the frontend)
stripe payment_intents confirm pi_3Qx... -d payment_method=pm_card_visa -d return_url=https://example.com

# 5) Resend the exact succeeded event (take the evt_... from the stripe listen window)
stripe events resend evt_1Qy...

# 6) A fake webhook without a signature → 400
curl -s -X POST localhost:3000/webhooks/stripe -H 'content-type: application/json' -d '{"id":"evt_fake"}'
```

Expected result (the `stripe listen` window and the API log):

```text
--> payment_intent.succeeded [evt_1Qy...]
<-- [200] POST http://localhost:3000/webhooks/stripe [evt_1Qy...]
[PaymentsService] payment 9d2e...: requires_payment -> succeeded (payment_intent.succeeded)
[PaymentsService] duplicate evt_1Qy..., skip
```

After that, `GET /orders/0b6f...` returns `"status":"paid"`. Try a new order as well, confirming with `pm_card_chargeDeclined` first and then `pm_card_visa`: the log shows `requires_payment -> failed` and then `failed -> succeeded`.

## Common mistakes

- **Verifying the signature on the parsed body** (`JSON.stringify(req.body)`). The signature always fails, and then someone "fixes" it by turning verification off. Use `rawBody: true` and `req.rawBody`; if another middleware reads the body first, `rawBody` will be empty.
- **Trusting the amount from the client** or from `metadata`. Prices must come from the DB, and the webhook must compare `amount`/`currency` with the payment before marking it paid.
- **Marking the order paid on the "success" redirect page** instead of waiting for the webhook.
- **Using floats for money**, or forgetting zero-decimal currencies: `amount: 150000` is 150,000 dong in VND but 1,500 dollars in USD.
- **Not deduplicating webhooks.** Delivery is at-least-once, so the customer gets two emails and twice the reward points.
- **Doing heavy work in the webhook** (sending email, calling other APIs). The response is slow, Stripe times out and retries, producing even more duplicates.
- **Returning an error for events you don't care about or when the payment isn't found.** Stripe retries for days and sends failing-endpoint warnings. Log it and return `200`.
- **Calling Stripe inside a transaction that holds `FOR UPDATE`.** If Stripe takes 10 seconds, every request for the same order waits and the pool runs out of connections.
- **An idempotency key without a request hash.** The client reuses the key for a different request and wrongly gets the old response.
- **Running the reconciliation cron on every replica**, calling Stripe N times over and easily hitting rate limits.

## Extensions

- Refunds: `POST /payments/:id/refunds` (also requiring `Idempotency-Key`), handle the `charge.refunded` event, and move `succeeded → refunded`.
- Order expiry: a job that cancels `pending_payment` orders older than 30 minutes and calls `paymentIntents.cancel`. Handle the case where the customer pays right as the order is canceled (automatic refund).
- Outbox: when an order becomes `paid`, write an outbox record in the same transaction so a worker sends the confirmation email.
- Add local payment gateways (VNPay, MoMo): their IPNs are HMAC-signed too. Abstract a `PaymentProvider` so each gateway's webhook maps onto the same state machine.
- Clean up `idempotency_keys` after 24 hours and `webhook_events` after 30 days with a periodic job.
- Write e2e tests: send the same event twice in parallel, send `processing` after `succeeded`, and sign fake payloads with `stripe.webhooks.generateTestHeaderString`.

## Further reading

- [Stripe Docs: Webhooks](https://docs.stripe.com/webhooks)
- [Stripe Docs: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Stripe Docs: How PaymentIntents work](https://docs.stripe.com/payments/paymentintents/lifecycle)
- [Stripe Docs: Zero-decimal currencies](https://docs.stripe.com/currencies#zero-decimal)
- [Stripe CLI](https://docs.stripe.com/stripe-cli)
- [NestJS: Raw body](https://docs.nestjs.com/faq/raw-body)
- [IETF draft: The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
- [PostgreSQL: Explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html)
