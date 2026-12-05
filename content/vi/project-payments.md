## Mục tiêu

Ta xây backend thanh toán cho một shop nhỏ: khách tạo đơn, trả tiền bằng thẻ qua Stripe, và đơn chỉ chuyển sang "đã thanh toán" **khi Stripe xác nhận qua webhook**. Ở phần này một bug nhỏ là mất tiền thật, nên mọi bước đều phải chịu được retry, request trùng và event đến sai thứ tự.

Tính năng:

- Tạo đơn hàng: client chỉ gửi mã sản phẩm và số lượng, **server tự tính tiền** từ bảng giá.
- Tạo thanh toán bằng Stripe PaymentIntent, bắt buộc header `Idempotency-Key`. Gọi lại cùng key thì nhận đúng response cũ.
- Webhook `POST /webhooks/stripe`: verify chữ ký trên raw body, dedup theo event id, cập nhật trạng thái trong transaction có row lock.
- State machine tường minh cho payment, tự bỏ qua event cũ đến muộn.
- Job đối soát (reconciliation) định kỳ hỏi lại Stripe về các payment bị "treo".

Bạn sẽ luyện: lưu tiền bằng số nguyên, idempotency ở cả hai phía, xử lý webhook an toàn, transaction và `SELECT ... FOR UPDATE`, và thiết kế để mọi thao tác chạy lại nhiều lần vẫn cho cùng kết quả.

## Kiến trúc

```text
Browser (Stripe.js)                     NestJS API                              Stripe
  │ POST /orders {sku, qty}   ───────►  tính tiền, lưu order
  │ POST /orders/:id/payments ───────►  Idempotency-Key ──► paymentIntents.create ──►
  │ ◄──────────── clientSecret ───────
  │ confirmPayment(clientSecret) ────────────────────────────────────────────────►
  │                                     POST /webhooks/stripe ◄──── event (ký HMAC)
  │                                       verify → dedup → lock → state machine → order paid
  │                                     cron đối soát ──────────► paymentIntents.retrieve
  │ GET /orders/:id ─────────────────►  { status: "paid" }
```

Mô hình dữ liệu (PostgreSQL):

| Bảng | Cột chính | Ghi chú |
|---|---|---|
| `orders` | `id`, `user_id`, `status`, `amount`, `currency`, `items` (jsonb) | `items` lưu giá tại thời điểm đặt |
| `payments` | `id`, `order_id`, `status`, `amount`, `currency`, `provider_payment_id` (unique) | Một order có thể có nhiều lần thử |
| `webhook_events` | `id` (PK = event id của Stripe), `type`, `received_at` | Dedup |
| `idempotency_keys` | PK (`user_id`, `key`), `request_hash`, `status_code`, `response_body` | Replay response |

API:

| Method | Path | Mô tả |
|---|---|---|
| `POST` | `/orders` | Tạo đơn từ `{ items: [{ sku, qty }] }` |
| `GET` | `/orders/:id` | Xem trạng thái đơn |
| `POST` | `/orders/:id/payments` | Tạo hoặc lấy lại PaymentIntent, cần `Idempotency-Key`, trả `clientSecret` |
| `POST` | `/webhooks/stripe` | Nhận event từ Stripe |

Quyết định thiết kế và trade-off:

- **Webhook là nguồn sự thật**, không phải trang "thanh toán thành công" ở frontend. Khách có thể đóng tab trước khi redirect, còn URL redirect thì ai cũng gọi được.
- **Tiền là số nguyên theo minor unit**: cent với USD; VND là zero-decimal nên một đơn vị là một đồng. Không bao giờ dùng float, vì `0.1 + 0.2 !== 0.3`.
- **Idempotency hai tầng**: API của ta nhận `Idempotency-Key` từ client, rồi gửi tiếp `idempotencyKey` cho Stripe để retry phía server cũng không tạo PaymentIntent thứ hai.
- **Không gọi Stripe khi đang giữ row lock.** Transaction ngắn để quyết định, gọi mạng ở ngoài. Đổi lại, phải xử lý trạng thái "đã có payment nhưng chưa có PaymentIntent" khi lần gọi trước lỗi giữa chừng.
- **Dedup và cập nhật trạng thái trong cùng transaction.** Xử lý lỗi thì rollback luôn bản ghi dedup, lần retry của Stripe sẽ được xử lý lại.
- **Event sai thứ tự** được chặn bằng state machine thay vì so timestamp. Cách khác là mỗi event đều gọi API lấy trạng thái mới nhất: chính xác hơn nhưng tốn thêm một request.

## Triển khai

### Bước 1: Khởi tạo project và hạ tầng

```bash
npm i -g @nestjs/cli
nest new shop-payments --package-manager npm --strict
cd shop-payments
npm i @nestjs/typeorm typeorm pg typeorm-naming-strategies @nestjs/config @nestjs/schedule \
  stripe class-validator class-transformer
```

Cấu trúc thư mục (một module cho gọn; dự án lớn thì tách `orders`, `payments`, `webhooks`):

```text
src/
  main.ts                    # rawBody: true
  app.module.ts
  common/money.ts            # transformer cho cột bigint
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
STRIPE_WEBHOOK_SECRET=whsec_xxx   # lệnh `stripe listen` in ra giá trị này
```

```ts
// src/app.module.ts (lược bớt import)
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
        synchronize: true, // CHỈ cho dev. Production dùng migration
      }),
    }),
    TypeOrmModule.forFeature([Order, Payment, WebhookEvent, IdempotencyKey]),
  ],
  controllers: [OrdersController, StripeWebhookController],
  providers: [
    OrdersService, PaymentsService, ReconciliationJob, IdempotencyInterceptor,
    // Dùng chính class Stripe làm token DI → inject bằng `private readonly stripe: Stripe`
    { provide: Stripe, inject: [ConfigService], useFactory: (c: ConfigService) => new Stripe(c.getOrThrow('STRIPE_SECRET_KEY')) },
  ],
})
export class AppModule {}
```

### Bước 2: Tiền và entity

```ts
// src/common/money.ts
import type { ValueTransformer } from 'typeorm';

// pg trả cột bigint dạng string (vì có thể vượt Number.MAX_SAFE_INTEGER).
// Số tiền minor unit của ta luôn nhỏ hơn 2^53 nên đổi về number, kèm kiểm tra.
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
  @Column('jsonb') items!: { sku: string; qty: number; unitAmount: number }[]; // snapshot giá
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

Hai entity còn lại rất đơn giản. `WebhookEvent` có `@PrimaryColumn('text') id` (event id của Stripe), `type` và `receivedAt`. `IdempotencyKey` có khoá chính ghép `userId` + `key`, cùng `requestHash`, `statusCode` (nullable), `responseBody` (jsonb, nullable) và `createdAt`.

### Bước 3: State machine

```ts
// src/payments/payment-state.ts
import type Stripe from 'stripe';

export type PaymentStatus = 'requires_payment' | 'processing' | 'succeeded' | 'failed' | 'canceled' | 'refunded';

// Bảng chuyển trạng thái hợp lệ. Không có trong bảng = không được phép.
const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  requires_payment: ['processing', 'succeeded', 'failed', 'canceled'],
  processing: ['succeeded', 'failed'],
  failed: ['processing', 'succeeded', 'canceled'], // khách thử thẻ khác trên cùng PaymentIntent
  succeeded: ['refunded'],
  canceled: [],
  refunded: [],
};

export const canTransition = (from: PaymentStatus, to: PaymentStatus) => TRANSITIONS[from].includes(to);

// Stripe có nhiều trạng thái hơn ta cần: gom về tập nhỏ mà nghiệp vụ quan tâm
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

Stripe không đảm bảo thứ tự giao event. Nhờ bảng trên, `payment_intent.processing` đến **sau** `payment_intent.succeeded` bị bỏ qua vì `succeeded → processing` không hợp lệ. Order có state machine riêng, đơn giản hơn: `pending_payment → paid | canceled`.

### Bước 4: Tạo đơn, không tin số tiền từ client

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

// Giá do server quyết định (thực tế đọc từ bảng products). Đơn vị: cent.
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
    const amount = items.reduce((sum, i) => sum + i.unitAmount * i.qty, 0); // cộng số nguyên: không sai số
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
// src/orders/orders.controller.ts (lược bớt import)
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService, private readonly payments: PaymentsService) {}

  // x-user-id chỉ để chạy thử. Thực tế lấy req.user.id từ JwtAuthGuard (project Auth service hoàn chỉnh).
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

`ValidationPipe` toàn cục chạy với `whitelist` và `forbidNonWhitelisted` (bước 7), nên client cố gửi thêm `"amount": 1` sẽ nhận `400`. Chi tiết DTO có ở bài Validation, DTO và chuẩn hoá lỗi API.

### Bước 5: Idempotency-Key

Client sinh một UUID cho mỗi **ý định** thanh toán và gửi lại đúng key đó khi retry (mất mạng, timeout, bấm hai lần). Interceptor chạy quanh handler, cơ chế interceptor xem ở bài Request lifecycle: middleware, guard, interceptor, pipe, filter.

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
    const userId = req.header('x-user-id') ?? 'anonymous'; // thực tế: req.user.id
    // Hash cả method, path và body: cùng key mà khác request là lỗi của client
    const hash = createHash('sha256')
      .update(`${req.method} ${req.originalUrl} ${JSON.stringify(req.body ?? {})}`)
      .digest('hex');

    // INSERT trước: ai chèn được thì người đó xử lý. Hai request đồng thời thì chỉ một bên thắng.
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
      return of(row.response_body); // replay body cũ, KHÔNG chạy lại handler
    }

    return next.handle().pipe(
      // Lưu response xong rồi mới trả cho client
      concatMap(async (body) => {
        await this.ds.query(
          `UPDATE idempotency_keys SET status_code = $3, response_body = $4 WHERE user_id = $1 AND key = $2`,
          [userId, key, res.statusCode, JSON.stringify(body)],
        );
        return body;
      }),
      // Handler lỗi thì xoá key, để client retry được với chính key đó
      catchError(async (err) => {
        await this.ds.query(`DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2`, [userId, key]);
        throw err;
      }),
    );
  }
}
```

Key nên có thời hạn (Stripe giữ 24 giờ): một job dọn các key cũ, và dọn cả các key `status_code IS NULL` đã quá vài phút, vì đó là request bị bỏ dở khi process chết giữa chừng.

### Bước 6: Tạo PaymentIntent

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
    // 1) Transaction NGẮN: khoá order, lấy payment đang mở hoặc tạo mới. Không gọi mạng ở đây.
    const payment = await this.ds.transaction(async (m) => {
      const order = await m.findOne(Order, { where: { id: orderId, userId }, lock: { mode: 'pessimistic_write' } });
      if (!order) throw new NotFoundException();
      if (order.status !== 'pending_payment') throw new ConflictException(`Order is ${order.status}`);
      const open = await m.findOneBy(Payment, { orderId, status: In(['requires_payment', 'failed']) });
      return open ?? m.save(m.create(Payment, { orderId, amount: order.amount, currency: order.currency }));
    });

    // 2) Gọi Stripe ngoài transaction. idempotencyKey gắn với payment.id:
    //    nếu lần trước lỗi giữa chừng, lần này Stripe trả lại ĐÚNG PaymentIntent đã tạo.
    const pi = payment.providerPaymentId
      ? await this.stripe.paymentIntents.retrieve(payment.providerPaymentId)
      : await this.stripe.paymentIntents.create(
          {
            amount: payment.amount, // lấy từ DB, không bao giờ từ request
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

Frontend dùng `clientSecret` với Stripe.js (`stripe.confirmPayment(...)`). Số thẻ đi thẳng từ browser tới Stripe, không qua server của ta, nhờ vậy phạm vi PCI DSS nhỏ hơn rất nhiều. Hai request tạo thanh toán đồng thời cho cùng order sẽ xếp hàng ở `FOR UPDATE`, request sau thấy payment đang mở và dùng lại nó.

### Bước 7: Webhook: raw body và chữ ký

```ts
// src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  // rawBody: true → Nest giữ thêm Buffer gốc ở req.rawBody, body JSON vẫn được parse như thường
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
      // Chữ ký là HMAC trên ĐÚNG chuỗi byte Stripe gửi. JSON.stringify(req.body) ra chuỗi khác → sai chữ ký.
      // constructEvent còn kiểm tra timestamp (mặc định lệch tối đa 5 phút) để chống replay.
      event = this.stripe.webhooks.constructEvent(
        req.rawBody!, signature ?? '', this.config.getOrThrow('STRIPE_WEBHOOK_SECRET'),
      );
    } catch {
      throw new BadRequestException('Invalid signature');
    }
    await this.payments.handleEvent(event);
    return { received: true }; // 2xx = Stripe ngừng retry. Lỗi 5xx thì Stripe retry trong nhiều ngày
  }
}
```

Route này không được nằm sau auth guard (Stripe không có JWT của bạn) hay CSRF middleware. Chữ ký chính là cơ chế xác thực của nó.

### Bước 8: Xử lý event: dedup, row lock, thứ tự

```ts
// src/payments/payments.service.ts (tiếp theo, trong class PaymentsService)
  async handleEvent(event: Stripe.Event) {
    if (!event.type.startsWith('payment_intent.')) return; // event không quan tâm: vẫn trả 200
    const pi = event.data.object as Stripe.PaymentIntent;

    await this.ds.transaction(async (m) => {
      // Dedup: event id là PK. Stripe giao event theo kiểu at-least-once nên có thể gửi lại.
      const inserted = await m.query(
        `INSERT INTO webhook_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [event.id, event.type],
      );
      if (inserted.length === 0) return this.log.log(`duplicate ${event.id}, skip`);
      await this.applyStatus(m, pi, event.type);
    }); // applyStatus ném lỗi → rollback cả bản ghi dedup → lần retry của Stripe được xử lý lại
  }

  // Dùng chung cho webhook và job đối soát
  async applyStatus(m: EntityManager, pi: Stripe.PaymentIntent, source: string) {
    // FOR UPDATE: hai event của cùng payment (hoặc webhook + cron) xếp hàng, không ghi đè nhau
    const payment = await m.findOne(Payment, {
      where: { providerPaymentId: pi.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payment) return this.log.warn(`unknown PaymentIntent ${pi.id} (${source})`);
    if (pi.amount !== payment.amount || pi.currency !== payment.currency) {
      // Không bao giờ đánh dấu paid khi số tiền lệch. Bắn alert để người kiểm tra.
      return this.log.error(`amount mismatch on ${pi.id}: ${pi.amount} ${pi.currency}`);
    }
    const next = fromStripe(pi);
    if (next === payment.status) return;
    if (!canTransition(payment.status, next)) {
      return this.log.warn(`ignore ${payment.status} -> ${next} (${source})`); // event cũ đến muộn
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

Webhook phải trả lời nhanh. Việc chậm như gửi email xác nhận hay báo kho thì ghi vào outbox trong cùng transaction rồi để worker xử lý (project Hệ thống thông báo và email). Lý thuyết về lock và isolation level có ở bài Index, transaction và vấn đề N+1.

### Bước 9: Đối soát (reconciliation)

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

  // Webhook có thể mất (endpoint sập quá lâu, sai secret...). Cron hỏi lại Stripe về các payment "treo".
  @Cron(CronExpression.EVERY_10_MINUTES)
  async run() {
    const runner = this.ds.createQueryRunner();
    await runner.connect(); // advisory lock gắn với connection → giữ một connection riêng
    try {
      // Nhiều replica cùng chạy cron: chỉ instance lấy được lock mới làm việc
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

Đây là đối soát trạng thái. Đối soát tài chính thì chạy hằng ngày: so tổng các payment `succeeded` trong DB với balance transactions và payout report của Stripe, lệch một cent cũng phải có người xem. Thay cron bằng BullMQ repeatable job cũng được (bài Queue, cron job và event nội bộ).

## Chạy thử

```bash
docker compose up -d
stripe login
stripe listen --forward-to localhost:3000/webhooks/stripe   # in ra whsec_... → dán vào .env
npm run start:dev
```

```bash
# 1) Tạo đơn. Thử thêm "amount": 1 vào body → 400
curl -s localhost:3000/orders -H 'content-type: application/json' -H 'x-user-id: u1' \
  -d '{"items":[{"sku":"TSHIRT-01","qty":2}]}'
# {"id":"0b6f...","userId":"u1","amount":3998,"currency":"usd","status":"pending_payment",...}

# 2) Tạo thanh toán. Chạy 2 lần: cùng paymentId, cùng clientSecret, lần 2 có header Idempotent-Replayed
curl -si -X POST localhost:3000/orders/0b6f.../payments -H 'x-user-id: u1' -H 'Idempotency-Key: 4f1c2a'
# {"paymentId":"9d2e...","clientSecret":"pi_3Qx..._secret_..."}

# 3) Cùng key nhưng order khác → 422
curl -s -X POST localhost:3000/orders/<ORDER_KHAC>/payments -H 'x-user-id: u1' -H 'Idempotency-Key: 4f1c2a'

# 4) Giả lập khách trả bằng thẻ test (thay cho Stripe.js ở frontend)
stripe payment_intents confirm pi_3Qx... -d payment_method=pm_card_visa -d return_url=https://example.com

# 5) Gửi lại đúng event succeeded (lấy evt_... từ cửa sổ stripe listen)
stripe events resend evt_1Qy...

# 6) Webhook giả không có chữ ký → 400
curl -s -X POST localhost:3000/webhooks/stripe -H 'content-type: application/json' -d '{"id":"evt_fake"}'
```

Kết quả mong đợi (cửa sổ `stripe listen` và log của API):

```text
--> payment_intent.succeeded [evt_1Qy...]
<-- [200] POST http://localhost:3000/webhooks/stripe [evt_1Qy...]
[PaymentsService] payment 9d2e...: requires_payment -> succeeded (payment_intent.succeeded)
[PaymentsService] duplicate evt_1Qy..., skip
```

Sau đó `GET /orders/0b6f...` trả `"status":"paid"`. Thử thêm một đơn mới, confirm bằng `pm_card_chargeDeclined` trước rồi `pm_card_visa`: log sẽ có `requires_payment -> failed` rồi `failed -> succeeded`.

## Lỗi thường gặp

- **Verify chữ ký trên body đã parse** (`JSON.stringify(req.body)`). Chữ ký luôn sai, rồi ai đó "sửa" bằng cách tắt verify. Dùng `rawBody: true` và `req.rawBody`; nếu một middleware khác đọc body trước thì `rawBody` sẽ rỗng.
- **Tin số tiền từ client** hoặc từ `metadata`. Giá phải lấy từ DB, và webhook phải so `amount`/`currency` với payment trước khi đánh dấu paid.
- **Đánh dấu paid ở trang redirect "thành công"** thay vì chờ webhook.
- **Dùng float cho tiền**, hoặc quên currency zero-decimal: `amount: 150000` với VND là 150.000đ, với USD là 1.500 đô.
- **Không dedup webhook.** Giao at-least-once nên khách nhận hai email, được cộng điểm thưởng hai lần.
- **Làm việc nặng trong webhook** (gửi email, gọi API khác). Response chậm, Stripe timeout và retry, càng nhiều trùng lặp.
- **Trả lỗi cho event không quan tâm hoặc không tìm thấy payment.** Stripe retry nhiều ngày và gửi cảnh báo endpoint lỗi. Ghi log rồi trả `200`.
- **Gọi Stripe trong transaction đang giữ `FOR UPDATE`.** Stripe chậm 10 giây là mọi request vào cùng order đứng chờ, pool cạn connection.
- **Idempotency key không kèm hash request.** Client dùng lại key cho request khác và nhận nhầm response cũ.
- **Cron đối soát chạy trên mọi replica**, gọi Stripe gấp N lần và dễ chạm rate limit.

## Mở rộng

- Hoàn tiền: `POST /payments/:id/refunds` (cũng cần `Idempotency-Key`), xử lý event `charge.refunded`, chuyển `succeeded → refunded`.
- Hết hạn đơn: job huỷ order `pending_payment` quá 30 phút và gọi `paymentIntents.cancel`. Xử lý ca khách trả tiền đúng lúc đơn vừa bị huỷ (tự động refund).
- Outbox: khi order sang `paid`, ghi một bản ghi outbox trong cùng transaction để worker gửi email xác nhận.
- Thêm cổng thanh toán nội địa (VNPay, MoMo): IPN của họ cũng ký HMAC. Trừu tượng hoá `PaymentProvider` để webhook của mỗi cổng map về cùng một state machine.
- Dọn bảng `idempotency_keys` sau 24 giờ và `webhook_events` sau 30 ngày bằng job định kỳ.
- Viết test e2e: gửi cùng một event hai lần song song, gửi `processing` sau `succeeded`, ký payload giả bằng `stripe.webhooks.generateTestHeaderString`.

## Đọc thêm

- [Stripe Docs: Webhooks](https://docs.stripe.com/webhooks)
- [Stripe Docs: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Stripe Docs: How PaymentIntents work](https://docs.stripe.com/payments/paymentintents/lifecycle)
- [Stripe Docs: Zero-decimal currencies](https://docs.stripe.com/currencies#zero-decimal)
- [Stripe CLI](https://docs.stripe.com/stripe-cli)
- [NestJS: Raw body](https://docs.nestjs.com/faq/raw-body)
- [IETF draft: The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
- [PostgreSQL: Explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html)
