## Goals

- Integrate BullMQ into Nest with `@nestjs/bullmq`: `BullModule.forRoot`/`registerQueue`, `@InjectQueue`, `@Processor` + `WorkerHost`, worker events.
- Configure retries/backoff per queue, use flows (parent and child jobs) for multi-step pipelines, and split workers into their own process.
- Use `@nestjs/schedule` (`@Cron`, `@Interval`, `@Timeout`, `SchedulerRegistry`) and handle the problem of cron jobs running on several instances.
- Use `@nestjs/event-emitter` to decouple modules with internal events, and know when in-process events are enough and when you need a queue.

## Concepts

The Background jobs with BullMQ lesson explained queues, at-least-once delivery, idempotency, stalled jobs and job schedulers. This lesson is about how Nest packages three tools that run "outside the request": queues, schedules and internal events. The three have very different durability:

| | `@nestjs/event-emitter` | `@nestjs/bullmq` | `@nestjs/schedule` |
|---|---|---|---|
| What it is | EventEmitter2 inside the process | A durable queue in Redis | In-process timers (the `cron` library) |
| Process restart | Events being handled are lost | Jobs survive, another worker carries on | The run in progress is lost |
| Retries | No | Yes: `attempts`, `backoff` | No |
| Several instances | Each instance only sees its own events | Each job is taken by one worker only | **Every instance runs it** |
| Used for | Decoupling modules, light side effects | Heavy work, calling external APIs, work that must get done | Periodic triggers, usually just to enqueue a job |

### BullMQ in Nest

- `BullModule.forRoot({ connection, defaultJobOptions })` is declared once in `AppModule` (or `forRootAsync` to read from `ConfigService`).
- `BullModule.registerQueue({ name: 'analysis', defaultJobOptions })` goes in the module that uses the queue. Producers inject it with `@InjectQueue('analysis') queue: Queue`.
- A worker is a class `@Processor('analysis', { concurrency })` that extends `WorkerHost` and implements `process(job)`. Processors get full DI. For several job types on one queue, `switch (job.name)`.
- `@OnWorkerEvent('failed')` listens to worker events in this process. To listen to events from **all** workers (through a Redis Stream), use a class `@QueueEventsListener('analysis')` extending `QueueEventsHost`, with `@OnQueueEvent('completed')` methods.
- Processors do **not** go through the request lifecycle: guards, interceptors and exception filters don't apply. Errors thrown from `process()` go straight to BullMQ to be retried or moved to `failed`. `UnrecoverableError` works as in the BullMQ lesson.

By default processors run **in the same process** as the API, so heavy jobs slow down requests. The common approach is one codebase with two entrypoints: `main.ts` (HTTP) and `worker.ts`, which uses `NestFactory.createApplicationContext(WorkerModule)` (no port opened). Processors are only declared in `WorkerModule`, while the API only calls `registerQueue` to enqueue. The two kinds of process scale independently.

### Flows: multi-step pipelines

`FlowProducer` adds a tree of jobs: the parent job only runs once **all of its children** are done. Example: OCR each page of a contract in parallel (child jobs), then summarize the whole contract (parent job). The parent reads the children's results with `job.getChildrenValues()`. Each child retries independently, so if page 7 fails, only page 7 runs again. If a child runs out of attempts, by default the parent stays in the `waiting-children` state forever. Set `failParentOnFailure: true` on the child to make the parent fail too, or `ignoreDependencyOnFailure` if missing pieces are acceptable. In Nest: `BullModule.registerFlowProducer({ name })` and `@InjectFlowProducer(name)`.

### `@nestjs/schedule`

| Decorator | Behavior |
|---|---|
| `@Cron('0 2 * * *', { name, timeZone, waitForCompletion })` | Runs on a cron expression. `CronExpression` provides constants such as `EVERY_DAY_AT_2AM`. |
| `@Interval(name?, ms)` | Runs every `ms` milliseconds, like `setInterval`. |
| `@Timeout(name?, ms)` | Runs once, `ms` milliseconds after the app starts. |

- `ScheduleModule.forRoot()` is declared once. Schedules start once the app has finished bootstrapping.
- **Time zones**: without `timeZone` the server's time is used, and containers usually run in UTC. `0 2 * * *` then means 9 AM in Vietnam.
- **Overlapping runs**: if the previous run hasn't finished when the next one is due, the two run concurrently. `waitForCompletion: true` skips new runs until the old one finishes (within one instance only).
- `SchedulerRegistry` lets you manage jobs at runtime: `getCronJob(name).stop()`/`start()`, `addCronJob(name, new CronJob(...))`, `deleteCronJob(name)`, and the same for intervals and timeouts.

### Cron on several instances

With the API running 4 replicas, each `@Cron` runs 4 times. Sending 4 expiry reminder emails for the same contract is a real bug. The options, from best to acceptable:

1. **Don't do the real work in the app's cron.** Use BullMQ's `upsertJobScheduler` (the Background jobs with BullMQ lesson): the schedule lives in Redis and each tick produces exactly one job. Or use a Kubernetes CronJob.
2. **The cron only enqueues, with a `jobId` that is deterministic per run**, for example `expiring-2026-12-05`. When four instances all call `add`, BullMQ keeps a single job. Simple and reliable.
3. **A distributed lock**: `SET lock:<name> <token> NX PX <ttl>` in Redis, or `pg_try_advisory_lock` in Postgres. Whichever instance gets the lock runs. Careful: if the lock expires before the work is done, another instance runs concurrently, and releasing the lock must compare the token (a Lua script) so you don't delete someone else's lock.
4. **Only enable cron in one deployment** (a `CRON_ENABLED` environment variable, the `disabled` option). Easy, but if that instance dies there is no cron.

Whichever you choose, the work itself must be **idempotent**, because both locks and retries can make it run again.

### Internal events with `@nestjs/event-emitter`

`EventEmitterModule.forRoot({ wildcard: true })` is declared once. A service injects `EventEmitter2` and calls `emit('contract.signed', payload)`. Other modules listen with `@OnEvent('contract.signed')` on a method of any provider. The emitting module **doesn't need to know** who listens, which untangles circular dependencies between modules (see the NestJS: modules, controllers, providers, DI lesson).

- `emit()` calls the listeners **synchronously**, in order (see the EventEmitter and event-driven programming lesson). Nest wraps each listener in an async function with a try/catch, so listener errors are **logged and swallowed** (`suppressErrors` defaults to `true`). The emitter never learns that a listener failed.
- `@OnEvent(name, { async: true })` runs the listener on a later tick, so it doesn't slow the request down. `emitAsync()` returns a Promise that waits for all listeners, for when the emitter needs their results or needs to know about errors (together with `suppressErrors: false`).
- Listeners are registered in `onApplicationBootstrap`. Events emitted in `onModuleInit` reach nobody. If you need that, wait for `EventEmitterReadinessWatcher.waitUntilReady()`.
- Emit events **after the transaction commits**, never inside it. Otherwise a listener can act on data that is later rolled back.

When is it enough, and when do you need a queue: internal events are enough when losing an event is acceptable (invalidating a cache, a secondary audit log, updating statistics) or the listener only does something very quick. Heavy work, calls to external services, or work that **must happen** (emailing a signed contract, billing) goes into a queue. A common combination: the listener receives the event and enqueues a job. There is still a gap: if the process dies between the commit and the enqueue, the work is lost. To close it completely, use an outbox (see the Scaling and system architecture lesson).

## Examples

Setup: `npm i @nestjs/bullmq bullmq @nestjs/schedule @nestjs/event-emitter`, and run Redis as in the BullMQ lesson.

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
    EventEmitterModule.forRoot({ wildcard: true }), // allows listening to 'contract.*'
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
  // In practice AnalysisProcessor lives in WorkerModule and runs in its own process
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
    // await this.db.$transaction(...) — update status = SIGNED
    this.events.emit('contract.signed', new ContractSignedEvent(contractId, signerEmail)); // AFTER commit
  }

  async analyze(contractId: number, pages: number) {
    // The parent job 'summarize' only runs once every child 'ocr-page' job is done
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
    return { jobId: job.id }; // the controller returns 202 with the jobId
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

  // async: true → runs on a later tick, doesn't slow down the request that called sign()
  @OnEvent('contract.signed', { async: true })
  async onSigned(event: ContractSignedEvent) {
    // Sending the email "must happen" → queue, with retries. The jobId prevents duplicate enqueues.
    await this.notifications.add('signed-email', event, { jobId: `signed-email-${event.contractId}` });
  }
}
```

```ts
// src/contracts/analysis.processor.ts
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';

@Processor('analysis', { concurrency: 5 }) // I/O-bound (calling OCR and LLM APIs), so concurrency > 1
export class AnalysisProcessor extends WorkerHost {
  private readonly logger = new Logger(AnalysisProcessor.name);

  async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case 'ocr-page': {
        if (job.data.page > 500) throw new UnrecoverableError('Contract too long, no retry');
        await job.updateProgress(50);
        return { page: job.data.page, text: `content of page ${job.data.page}` }; // simulated OCR
      }
      case 'summarize': {
        const pages = Object.values(await job.getChildrenValues<{ page: number; text: string }>());
        pages.sort((a, b) => a.page - b.page);
        return { contractId: job.data.contractId, pages: pages.length }; // in reality: ask an LLM to summarize
      }
      default:
        throw new UnrecoverableError(`Unknown job ${job.name}`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    this.logger.warn(`${job.name} ${job.id} attempt ${job.attemptsMade}: ${err.message}`);
  }
}
```

The cron only enqueues a job with a per-day `jobId`, so even with 4 instances running it there is only one job:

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

  // name: so an admin endpoint can call SchedulerRegistry.getCronJob('expiring-contracts').stop()
  @Cron('0 2 * * *', { name: 'expiring-contracts', timeZone: TZ, waitForCompletion: true })
  async enqueueScan() {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // 2026-12-05
    await this.notifications.add('scan-expiring', { day }, { jobId: `expiring-${day}` });
  }
}
```

A separate worker process that opens no HTTP port:

```ts
// src/worker.ts — run: node dist/src/worker.js
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module.js'; // imports BullModule.forRoot + the Processors

const app = await NestFactory.createApplicationContext(WorkerModule);
app.enableShutdownHooks(); // SIGTERM → close the worker, wait for running jobs to finish
```

## Common mistakes

- **Processors sharing the API process while jobs are CPU-heavy.** The event loop gets blocked: requests slow down, job locks can't be renewed, jobs get stalled and run again. Split out `worker.ts`, and move CPU-bound work to a sandboxed processor.
- **Expecting exception filters or interceptors to catch processor errors.** They only run in the request lifecycle. Log and handle job errors with `@OnWorkerEvent('failed')` or a `QueueEventsHost`.
- **A `@Cron` that sends emails directly while the app runs several replicas.** Each replica sends once. Cron should only enqueue with a deterministic `jobId`, or use BullMQ's job scheduler.
- **Forgetting `timeZone`.** Containers run in UTC, so the "2 AM" cron runs at 9 AM Vietnam time.
- **Using internal events for work that must happen.** A process restart loses the event, a failing listener is swallowed, and nobody retries.
- **Emitting events inside a transaction.** A listener sends a "signed" email for a change that is then rolled back.
- **A child job in a flow exhausting its attempts without `failParentOnFailure`.** The parent stays in `waiting-children` forever, and nobody notices the pipeline has died.

## Interview questions

**1. How do you organize BullMQ in a NestJS app when jobs are heavy?**

> Hint: `BullModule.forRoot` for the connection and default options, `registerQueue` in the business modules, producers use `@InjectQueue`. Processors are `@Processor` + `WorkerHost` classes with DI. Run them in their own process: same codebase, a `worker.ts` entrypoint using `createApplicationContext` with a `WorkerModule` that only contains processors, while the API only enqueues. Scale the API by RPS and workers by queue length. Graceful shutdown with `enableShutdownHooks` so workers wait for running jobs. Processors don't go through guards, interceptors or filters, so log errors via worker events.

**2. A `@Cron` runs on 5 replicas. How do you make the work run only once?**

> Hint: Ideally, don't do the real work in the app's cron: use BullMQ's `upsertJobScheduler` or a Kubernetes CronJob. If you keep `@Cron`, only enqueue with a `jobId` that is deterministic per run (`expiring-2026-12-05`), and BullMQ dedupes. Another option is a distributed lock (`SET NX PX` in Redis, an advisory lock in Postgres), minding the TTL and releasing the lock by comparing the token. Whatever you choose, the work must be idempotent.

**3. How does Nest's `EventEmitter2` differ from a queue? When do you use which?**

> Hint: Internal events run in-process, aren't durable, aren't retried and don't cross instances. Listener errors are logged and swallowed by default. Use them to decouple modules and for light side effects where loss is acceptable. A queue is durable in Redis, has retries/backoff, runs on other workers, and is for heavy or mandatory work. They are often combined: a listener receives the event and enqueues a job. To avoid losing work between the commit and the enqueue, use an outbox.

**4. How do `emit`, `emitAsync` and `@OnEvent({ async: true })` differ?**

> Hint: `emit` calls listeners synchronously in order and returns immediately; with an async listener, the part after `await` runs later, and errors are swallowed (`suppressErrors: true` by default). `{ async: true }` pushes the whole listener to a later tick, so even its synchronous part doesn't block the request. `emitAsync` returns a Promise that waits for all listeners, for when you need their results or want errors to propagate back to the emitter (together with `suppressErrors: false`).

**5. A pipeline that OCRs each page and then summarizes with an LLM: how do you design the jobs?**

> Hint: Use a flow: each page is a child job (parallel, retried independently, `jobId` by contract and page), and the parent summary job reads `getChildrenValues()`. Set `failParentOnFailure` so the pipeline fails visibly instead of hanging in `waiting-children`. Concurrency follows the API quota, `UnrecoverableError` for permanent errors (corrupt PDF). Progress goes back to the client via `QueueEvents` and SSE. Every step is idempotent, because jobs can run again.

## Exercises

1. Write a `NotificationsProcessor` for the `notifications` queue that handles `signed-email` and `scan-expiring`. Throw a random error 50% of the time to watch retries with backoff.
2. Split out `worker.ts` and `WorkerModule`. Run the API and two workers, enqueue 20 contracts, and watch the jobs being shared between the two workers.
3. Run 3 copies of the API at once with a cron firing every minute (`CronExpression.EVERY_MINUTE`). Confirm that only one job is created per minute thanks to the `jobId`. Then rewrite it with a Redis `SET NX PX` lock and compare.
4. Add a second listener for `contract.signed` that throws. Check that the first listener still runs and the request still succeeds. Then switch to `emitAsync` with `suppressErrors: false` and observe the difference.

## Further reading

- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
- [NestJS: Task scheduling](https://docs.nestjs.com/techniques/task-scheduling)
- [NestJS: Events](https://docs.nestjs.com/techniques/events)
- [BullMQ: Flows](https://docs.bullmq.io/guide/flows)
- [BullMQ: NestJS](https://docs.bullmq.io/guide/nestjs)
- [Redis: Distributed locks](https://redis.io/docs/latest/develop/use/patterns/distributed-locks/)
- [EventEmitter2](https://github.com/EventEmitter2/EventEmitter2)
