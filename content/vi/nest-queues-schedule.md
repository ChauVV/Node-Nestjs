## Mục tiêu

- Tích hợp BullMQ vào Nest bằng `@nestjs/bullmq`: `BullModule.forRoot`/`registerQueue`, `@InjectQueue`, `@Processor` + `WorkerHost`, event của worker.
- Cấu hình retry/backoff theo queue, dùng flow (job cha và job con) cho pipeline nhiều bước, tách worker thành process riêng.
- Dùng `@nestjs/schedule` (`@Cron`, `@Interval`, `@Timeout`, `SchedulerRegistry`) và xử lý bài toán cron chạy trên nhiều instance.
- Dùng `@nestjs/event-emitter` để tách module bằng event nội bộ, và biết khi nào event trong process là đủ, khi nào cần queue.

## Khái niệm

Bài Background job với BullMQ đã giải thích queue, at-least-once, idempotency, stalled job và job scheduler. Bài này là cách Nest gói ba công cụ chạy "ngoài request": queue, lịch chạy và event nội bộ. Ba thứ này có độ bền rất khác nhau:

| | `@nestjs/event-emitter` | `@nestjs/bullmq` | `@nestjs/schedule` |
|---|---|---|---|
| Bản chất | EventEmitter2 trong process | Queue bền trong Redis | Hẹn giờ trong process (thư viện `cron`) |
| Process restart | Event đang xử lý bị mất | Job vẫn còn, worker khác làm tiếp | Lượt đang chạy dở bị mất |
| Retry | Không | Có: `attempts`, `backoff` | Không |
| Nhiều instance | Mỗi instance chỉ thấy event của chính nó | Mỗi job chỉ một worker lấy | **Mọi instance đều chạy** |
| Dùng cho | Tách module, side effect nhẹ | Việc nặng, gọi API ngoài, việc phải làm cho bằng được | Kích hoạt định kỳ, thường chỉ để enqueue job |

### BullMQ trong Nest

- `BullModule.forRoot({ connection, defaultJobOptions })` khai báo một lần ở `AppModule` (hoặc `forRootAsync` để đọc `ConfigService`).
- `BullModule.registerQueue({ name: 'analysis', defaultJobOptions })` ở module dùng queue. Producer inject bằng `@InjectQueue('analysis') queue: Queue`.
- Worker là class `@Processor('analysis', { concurrency })` kế thừa `WorkerHost` và implement `process(job)`. Processor có DI đầy đủ. Một queue nhiều loại job thì `switch (job.name)`.
- `@OnWorkerEvent('failed')` nghe event của worker trong process này. Muốn nghe event của **mọi** worker (qua Redis Stream) thì dùng class `@QueueEventsListener('analysis')` kế thừa `QueueEventsHost`, với method `@OnQueueEvent('completed')`.
- Processor **không** đi qua request lifecycle: guard, interceptor, exception filter không áp dụng. Lỗi ném ra từ `process()` đi thẳng vào BullMQ để retry hoặc chuyển sang `failed`. `UnrecoverableError` vẫn dùng như bài BullMQ.

Mặc định processor chạy **cùng process** với API, nên job nặng làm chậm request. Cách phổ biến là cùng codebase, hai entrypoint: `main.ts` (HTTP) và `worker.ts` dùng `NestFactory.createApplicationContext(WorkerModule)` (không mở cổng). Processor chỉ được khai báo trong `WorkerModule`, còn API chỉ `registerQueue` để enqueue. Hai loại process scale độc lập.

### Flow: pipeline nhiều bước

`FlowProducer` thêm một cây job: job cha chỉ chạy khi **mọi job con** đã xong. Ví dụ: OCR từng trang hợp đồng song song (job con), rồi tóm tắt cả hợp đồng (job cha). Job cha đọc kết quả của con bằng `job.getChildrenValues()`. Mỗi job con retry độc lập, nên trang 7 lỗi thì chỉ chạy lại trang 7. Nếu job con hết lượt thử, job cha mặc định nằm ở trạng thái `waiting-children` mãi. Đặt `failParentOnFailure: true` ở job con để job cha fail theo, hoặc `ignoreDependencyOnFailure` nếu cho phép thiếu. Trong Nest: `BullModule.registerFlowProducer({ name })` và `@InjectFlowProducer(name)`.

### `@nestjs/schedule`

| Decorator | Hành vi |
|---|---|
| `@Cron('0 2 * * *', { name, timeZone, waitForCompletion })` | Chạy theo biểu thức cron. `CronExpression` có sẵn hằng số như `EVERY_DAY_AT_2AM`. |
| `@Interval(name?, ms)` | Chạy mỗi `ms` mili giây, như `setInterval`. |
| `@Timeout(name?, ms)` | Chạy một lần sau `ms` mili giây kể từ khi app khởi động. |

- `ScheduleModule.forRoot()` khai báo một lần. Lịch bắt đầu chạy khi app bootstrap xong.
- **Múi giờ**: không đặt `timeZone` thì dùng giờ của server, mà container thường là UTC. `0 2 * * *` khi đó là 9 giờ sáng ở Việt Nam.
- **Chồng lượt**: lượt trước chưa xong mà đến giờ chạy lượt sau thì hai lượt chạy song song. `waitForCompletion: true` bỏ qua lượt mới cho đến khi lượt cũ xong (chỉ trong một instance).
- `SchedulerRegistry` cho phép quản lý lúc runtime: `getCronJob(name).stop()`/`start()`, `addCronJob(name, new CronJob(...))`, `deleteCronJob(name)`, và tương tự cho interval, timeout.

### Cron trên nhiều instance

API chạy 4 replica thì mỗi `@Cron` chạy 4 lần. Gửi 4 email nhắc hạn cho cùng một hợp đồng là lỗi thật. Các cách xử lý, từ tốt đến tạm được:

1. **Không đặt việc thật trong cron của app.** Dùng `upsertJobScheduler` của BullMQ (bài Background job với BullMQ): lịch nằm trong Redis, mỗi lần đến giờ chỉ sinh một job. Hoặc dùng Kubernetes CronJob.
2. **Cron chỉ enqueue, với `jobId` xác định theo lượt chạy**, ví dụ `expiring-2026-12-05`. Bốn instance cùng `add` thì BullMQ chỉ giữ một job. Đơn giản và chắc chắn.
3. **Distributed lock**: `SET lock:<name> <token> NX PX <ttl>` trong Redis, hoặc `pg_try_advisory_lock` trong Postgres. Instance nào lấy được lock thì chạy. Cẩn thận: lock hết hạn khi việc chưa xong thì instance khác chạy chồng, và nhả lock phải so token (Lua script) để không xoá nhầm lock của người khác.
4. **Chỉ bật cron ở một deployment** (biến môi trường `CRON_ENABLED`, option `disabled`). Dễ, nhưng instance đó chết thì không có cron.

Cách nào thì bản thân việc cũng phải **idempotent**, vì lock và retry đều có thể khiến nó chạy lại.

### Event nội bộ với `@nestjs/event-emitter`

`EventEmitterModule.forRoot({ wildcard: true })` khai báo một lần. Service inject `EventEmitter2` rồi `emit('contract.signed', payload)`. Module khác nghe bằng `@OnEvent('contract.signed')` trên method của một provider bất kỳ. Module phát event **không cần biết** ai nghe, nên phụ thuộc vòng giữa module được tháo ra (xem bài NestJS: module, controller, provider, DI).

- `emit()` gọi các listener **đồng bộ** theo thứ tự (xem bài EventEmitter và lập trình hướng sự kiện). Nest bọc mỗi listener trong một hàm async có try/catch, nên lỗi của listener **bị log rồi nuốt** (`suppressErrors` mặc định là `true`). Bên phát không biết listener đã fail.
- `@OnEvent(name, { async: true })` cho listener chạy ở tick sau, không làm chậm request. `emitAsync()` trả về Promise chờ mọi listener xong, dùng khi bên phát cần kết quả hoặc cần biết lỗi (kèm `suppressErrors: false`).
- Listener được đăng ký ở `onApplicationBootstrap`. Event phát trong `onModuleInit` sẽ không ai nghe. Nếu cần, chờ `EventEmitterReadinessWatcher.waitUntilReady()`.
- Phát event **sau khi transaction commit**, không phát bên trong transaction. Nếu không, listener có thể xử lý dữ liệu mà sau đó bị rollback.

Khi nào đủ, khi nào cần queue: event nội bộ đủ khi mất một event cũng chấp nhận được (xoá cache, log audit phụ, cập nhật thống kê) hoặc listener chỉ làm một việc rất nhanh. Việc nặng, gọi dịch vụ ngoài, hoặc **bắt buộc phải xảy ra** (gửi email hợp đồng đã ký, tính phí) thì đưa vào queue. Kết hợp hay gặp: listener nhận event rồi enqueue job. Vẫn còn một khe hở: process chết giữa lúc commit và lúc enqueue thì mất việc. Muốn kín hoàn toàn thì dùng outbox (xem bài Scale và kiến trúc hệ thống).

## Ví dụ

Cài đặt: `npm i @nestjs/bullmq bullmq @nestjs/schedule @nestjs/event-emitter`, và chạy Redis như bài BullMQ.

```ts
// src/app.module.ts
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ContractsModule } from './contracts/contracts.module.js';

@Module({
  imports: [
    BullModule.forRoot({
      connection: { host: process.env.REDIS_HOST ?? 'localhost', port: 6379 },
      defaultJobOptions: { removeOnComplete: { age: 24 * 3600 }, removeOnFail: { age: 7 * 24 * 3600 } },
    }),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot({ wildcard: true }), // cho phép nghe 'contract.*'
    ContractsModule,
  ],
})
export class AppModule {}
```

```ts
// src/contracts/contracts.module.ts
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AnalysisProcessor } from './analysis.processor.js';
import { ContractSignedListener } from './contract-signed.listener.js';
import { ContractsService } from './contracts.service.js';
import { ExpiringContractsCron } from './expiring-contracts.cron.js';

@Module({
  imports: [
    BullModule.registerQueue(
      { name: 'analysis', defaultJobOptions: { attempts: 4, backoff: { type: 'exponential', delay: 2000 } } },
      { name: 'notifications', defaultJobOptions: { attempts: 6, backoff: { type: 'exponential', delay: 5000 } } },
    ),
    BullModule.registerFlowProducer({ name: 'contract-flow' }),
  ],
  // Thực tế AnalysisProcessor nằm trong WorkerModule, chạy ở process riêng
  providers: [ContractsService, ContractSignedListener, AnalysisProcessor, ExpiringContractsCron],
  exports: [ContractsService],
})
export class ContractsModule {}
```

```ts
// src/contracts/contracts.service.ts
import { InjectFlowProducer } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FlowProducer } from 'bullmq';

export class ContractSignedEvent {
  constructor(readonly contractId: number, readonly signerEmail: string) {}
}

@Injectable()
export class ContractsService {
  constructor(
    private readonly events: EventEmitter2,
    @InjectFlowProducer('contract-flow') private readonly flow: FlowProducer,
  ) {}

  async sign(contractId: number, signerEmail: string) {
    // await this.db.$transaction(...) — cập nhật status = SIGNED
    this.events.emit('contract.signed', new ContractSignedEvent(contractId, signerEmail)); // SAU commit
  }

  async analyze(contractId: number, pages: number) {
    // Job cha 'summarize' chỉ chạy khi mọi job con 'ocr-page' đã xong
    const { job } = await this.flow.add({
      name: 'summarize',
      queueName: 'analysis',
      data: { contractId },
      opts: { jobId: `summarize-${contractId}` },
      children: Array.from({ length: pages }, (_, i) => ({
        name: 'ocr-page',
        queueName: 'analysis',
        data: { contractId, page: i + 1 },
        opts: { jobId: `ocr-${contractId}-${i + 1}`, failParentOnFailure: true },
      })),
    });
    return { jobId: job.id }; // controller trả 202 kèm jobId
  }
}
```

```ts
// src/contracts/contract-signed.listener.ts
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Queue } from 'bullmq';
import { ContractSignedEvent } from './contracts.service.js';

@Injectable()
export class ContractSignedListener {
  constructor(@InjectQueue('notifications') private readonly notifications: Queue) {}

  // async: true → chạy ở tick sau, không làm chậm request đã gọi sign()
  @OnEvent('contract.signed', { async: true })
  async onSigned(event: ContractSignedEvent) {
    // Gửi email là việc "phải xảy ra" → queue, có retry. jobId chống enqueue trùng.
    await this.notifications.add('signed-email', event, { jobId: `signed-email-${event.contractId}` });
  }
}
```

```ts
// src/contracts/analysis.processor.ts
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';

@Processor('analysis', { concurrency: 5 }) // I/O-bound (gọi API OCR, LLM) nên concurrency > 1
export class AnalysisProcessor extends WorkerHost {
  private readonly logger = new Logger(AnalysisProcessor.name);

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case 'ocr-page': {
        if (job.data.page > 500) throw new UnrecoverableError('Hợp đồng quá dài, không retry');
        await job.updateProgress(50);
        return { page: job.data.page, text: `nội dung trang ${job.data.page}` }; // giả lập OCR
      }
      case 'summarize': {
        const pages = Object.values(await job.getChildrenValues<{ page: number; text: string }>());
        pages.sort((a, b) => a.page - b.page);
        return { contractId: job.data.contractId, pages: pages.length }; // thực tế: gọi LLM tóm tắt
      }
      default:
        throw new UnrecoverableError(`Không biết job ${job.name}`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    this.logger.warn(`${job.name} ${job.id} lần ${job.attemptsMade}: ${err.message}`);
  }
}
```

Cron chỉ enqueue job với `jobId` theo ngày, nên 4 instance cùng chạy vẫn chỉ có một job:

```ts
// src/contracts/expiring-contracts.cron.ts
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Queue } from 'bullmq';

const TZ = 'Asia/Ho_Chi_Minh';

@Injectable()
export class ExpiringContractsCron {
  constructor(@InjectQueue('notifications') private readonly notifications: Queue) {}

  // name: để SchedulerRegistry.getCronJob('expiring-contracts').stop() từ endpoint admin
  @Cron('0 2 * * *', { name: 'expiring-contracts', timeZone: TZ, waitForCompletion: true })
  async enqueueScan() {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // 2026-12-05
    await this.notifications.add('scan-expiring', { day }, { jobId: `expiring-${day}` });
  }
}
```

Process worker riêng, không mở cổng HTTP:

```ts
// src/worker.ts — chạy: node dist/src/worker.js
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module.js'; // import BullModule.forRoot + các Processor

const app = await NestFactory.createApplicationContext(WorkerModule);
app.enableShutdownHooks(); // SIGTERM → đóng worker, chờ job đang chạy xong
```

## Lỗi thường gặp

- **Processor nằm chung process với API mà job nặng CPU.** Event loop bị chặn: request chậm, lock của job không gia hạn được, job bị stalled rồi chạy lại. Tách `worker.ts`, và đưa việc CPU-bound sang sandboxed processor.
- **Mong exception filter hay interceptor bắt lỗi của processor.** Chúng chỉ chạy trong request lifecycle. Log và xử lý lỗi job bằng `@OnWorkerEvent('failed')` hoặc `QueueEventsHost`.
- **`@Cron` gửi email trực tiếp trong khi app chạy nhiều replica.** Mỗi replica gửi một lần. Cron chỉ nên enqueue với `jobId` xác định, hoặc dùng job scheduler của BullMQ.
- **Quên `timeZone`.** Container chạy UTC nên cron "2 giờ sáng" chạy lúc 9 giờ sáng giờ Việt Nam.
- **Dùng event nội bộ cho việc bắt buộc phải xảy ra.** Process restart là mất event, listener lỗi thì bị nuốt, không ai retry.
- **Phát event bên trong transaction.** Listener gửi email "đã ký" cho một thay đổi mà sau đó bị rollback.
- **Job con trong flow fail hết lượt mà không đặt `failParentOnFailure`.** Job cha nằm ở `waiting-children` mãi, không ai biết pipeline đã chết.

## Câu hỏi phỏng vấn

**1. Bạn tổ chức BullMQ trong một app NestJS thế nào khi job nặng?**

> Gợi ý: `BullModule.forRoot` cho connection và option mặc định, `registerQueue` ở module nghiệp vụ, producer dùng `@InjectQueue`. Processor là class `@Processor` + `WorkerHost`, có DI. Tách thành process riêng: cùng codebase, entrypoint `worker.ts` dùng `createApplicationContext` với `WorkerModule` chỉ chứa processor, API chỉ enqueue. Scale API theo RPS, scale worker theo độ dài queue. Graceful shutdown bằng `enableShutdownHooks` để worker chờ job đang chạy. Processor không đi qua guard, interceptor, filter, nên log lỗi qua worker event.

**2. Cron `@Cron` chạy trên 5 replica. Làm sao để việc chỉ chạy một lần?**

> Gợi ý: Tốt nhất là không làm việc thật trong cron của app: dùng `upsertJobScheduler` của BullMQ hoặc Kubernetes CronJob. Nếu giữ `@Cron`, chỉ enqueue với `jobId` xác định theo lượt (`expiring-2026-12-05`), BullMQ chống trùng. Cách khác là distributed lock (`SET NX PX` trong Redis, advisory lock trong Postgres), lưu ý TTL và nhả lock bằng so sánh token. Dù cách nào, việc phải idempotent.

**3. `EventEmitter2` của Nest khác queue thế nào? Khi nào dùng cái nào?**

> Gợi ý: Event nội bộ chạy trong process, không bền, không retry, không đi qua instance khác. Lỗi của listener mặc định bị log rồi nuốt. Dùng để tách module và cho side effect nhẹ, chấp nhận mất. Queue bền trong Redis, có retry/backoff, chạy ở worker khác, dùng cho việc nặng hoặc bắt buộc. Thường kết hợp: listener nhận event rồi enqueue job. Muốn không mất việc giữa commit và enqueue thì dùng outbox.

**4. `emit`, `emitAsync` và `@OnEvent({ async: true })` khác nhau ra sao?**

> Gợi ý: `emit` gọi listener đồng bộ theo thứ tự và trả về ngay; listener async thì phần sau `await` chạy sau, và lỗi bị nuốt (mặc định `suppressErrors: true`). `{ async: true }` đẩy cả listener sang tick sau, nên phần đồng bộ của listener cũng không chặn request. `emitAsync` trả Promise chờ mọi listener, dùng khi cần kết quả hoặc muốn lỗi lan về bên phát (kèm `suppressErrors: false`).

**5. Pipeline OCR từng trang rồi tóm tắt bằng LLM: bạn thiết kế job thế nào?**

> Gợi ý: Dùng flow: mỗi trang là một job con (song song, retry độc lập, `jobId` theo hợp đồng và trang), job cha tóm tắt đọc `getChildrenValues()`. Đặt `failParentOnFailure` để pipeline fail rõ ràng thay vì treo ở `waiting-children`. Concurrency theo quota API, `UnrecoverableError` cho lỗi vĩnh viễn (PDF hỏng). Tiến độ đẩy về client qua `QueueEvents` và SSE. Mọi bước idempotent vì job có thể chạy lại.

## Bài tập

1. Viết `NotificationsProcessor` cho queue `notifications` xử lý `signed-email` và `scan-expiring`. Ném lỗi ngẫu nhiên 50% để thấy retry với backoff.
2. Tách `worker.ts` và `WorkerModule`. Chạy API và hai worker, enqueue 20 hợp đồng, quan sát job được chia cho hai worker.
3. Chạy 3 bản API cùng lúc với cron mỗi phút (`CronExpression.EVERY_MINUTE`). Xác nhận chỉ một job được tạo mỗi phút nhờ `jobId`. Sau đó viết lại bằng Redis lock `SET NX PX` và so sánh.
4. Thêm listener thứ hai cho `contract.signed` ném lỗi. Kiểm tra listener thứ nhất vẫn chạy và request vẫn thành công. Rồi chuyển sang `emitAsync` với `suppressErrors: false` và quan sát khác biệt.

## Đọc thêm

- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
- [NestJS: Task scheduling](https://docs.nestjs.com/techniques/task-scheduling)
- [NestJS: Events](https://docs.nestjs.com/techniques/events)
- [BullMQ: Flows](https://docs.bullmq.io/guide/flows)
- [BullMQ: NestJS](https://docs.bullmq.io/guide/nestjs)
- [Redis: Distributed locks](https://redis.io/docs/latest/develop/use/patterns/distributed-locks/)
- [EventEmitter2](https://github.com/EventEmitter2/EventEmitter2)
