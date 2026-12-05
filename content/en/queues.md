## Goals

- Explain why you need a job queue: decoupling from the request, retries, smoothing out load spikes.
- Use BullMQ's `Queue`, `Worker`, and `QueueEvents`, and understand the lifecycle of a job.
- Design **idempotent** jobs for the **at-least-once** model: `jobId`, retries with exponential backoff, handling dead jobs (dead-letter).
- Know where to use concurrency, rate limiting, delayed jobs, and repeatable jobs (job schedulers).

## Concepts

### Why you need a queue

A typical flow in legal tech: a user uploads a PDF contract, and the system runs OCR, extracts the clauses, creates embeddings, and then asks an LLM to summarize it. The whole thing takes anywhere from 30 seconds to a few minutes. If you do all of it inside the HTTP request, you run into these problems:

- The request times out at the load balancer (usually 60s), and the user has to sit and wait.
- A deploy or crash midway loses the work, and nobody redoes it.
- 500 files uploaded at once means 500 LLM calls running in parallel, hitting rate limits and costing money.

With a queue, the API only **writes the job to Redis and returns `202 Accepted` with a `jobId`**. Workers pull jobs off and process them at their own pace. The benefits:

- **Decoupling**: the API and workers are deployed and scaled independently. Workers can run on machines with more CPU/GPU.
- **Retry**: transient errors (timeout, 503, 429) are retried automatically.
- **Smoothing out load spikes**: the load piles up in the queue, while workers process it at a steady rate.
- **Durability**: jobs live in Redis, so if a process dies the jobs are still there.

```text
API (producer) ──add()──► Redis: wait ─► active ─► completed | failed
                                  ▲         │            (delayed while waiting for retry/delay)
                                  │         ▼
                              Worker(s) process, call job.updateProgress()
QueueEvents (Redis Stream) ──► API ──► SSE/WebSocket reports progress to the client
```

### At-least-once and idempotency

BullMQ guarantees **at-least-once**: a job **may run more than once**. Examples: a worker crashes after writing to the DB but before reporting completion, a job is retried after it has already sent an email, or a job becomes "stalled". There is no end-to-end exactly-once, so you must make the processor **idempotent**:

- Check the state before doing the work: `if (doc.status === 'OCR_DONE') return`.
- Write with an upsert or a unique constraint on the business key (`documentId`), not a blind `INSERT`.
- Call external APIs (e-signature, payment) with an **idempotency key**.

**A custom `jobId`** prevents duplicate jobs. If the job `ocr-<documentId>` already exists (even in the completed state, as long as it hasn't been removed), a second `add` call is ignored. Note: a custom ID must not be an integer and must not contain `:`. If you need time-based "debouncing", use the `deduplication: { id, ttl }` option.

### Retries, backoff, and "dead" jobs

- `attempts: 5` together with `backoff: { type: 'exponential', delay: 2000 }` gives a wait time of `delay × 2^(attempt − 1)`, i.e. 2s, 4s, 8s, 16s. Add `jitter: 0.5` so that many jobs failing at the same time don't retry at the same time.
- For **permanent errors** (a password-protected PDF, a corrupt file, invalid data), throw `UnrecoverableError` to move the job straight to `failed` without pointless retries.
- BullMQ **has no dedicated DLQ**. A job that has used up its attempts sits in the `failed` set. The common pattern: listen for the `failed` event, and if the attempts are exhausted, push the job to a `*-dead` queue or mark `status = FAILED` in the DB, then send an alert. You can re-run jobs with `job.retry()` or `queue.retryJobs({ state: 'failed' })`.

### Concurrency, stalled jobs, scheduling

- **`concurrency: N`**: a single worker processes up to N jobs in parallel within the same event loop. This is effective for I/O-bound jobs (calling an OCR API, an LLM). For CPU-bound jobs, increasing concurrency **doesn't help at all**. Use a sandboxed processor (pass a file path to `Worker`, with `useWorkerThreads: true`) or run more processes (see the worker_threads lesson).
- **`limiter: { max, duration }`**: rate limiting for the **whole queue**, applied across all workers. Use it for LLM API quotas.
- **Stalled jobs**: a worker holds a lock (`lockDuration` defaults to 30s, renewed automatically). If the worker dies or its **event loop is blocked** for longer than the lock duration, the job is considered stalled and moved back to `wait` so another worker can run it again. This is the second reason a job runs twice.
- **Delayed jobs**: `{ delay: 3 * 24 * 3600 * 1000 }` to send a contract-signing reminder after 3 days.
- **Repeatable jobs**: `queue.upsertJobScheduler(id, { pattern: '0 2 * * *', tz }, template)`. This call is an upsert, so calling it again on startup doesn't create duplicates. By contrast, `setInterval` or `node-cron` inside the app runs N times if you have N instances.

## Examples

Setup: `docker run -d -p 6379:6379 redis:7` and `npm i bullmq`. The file below contains the producer, the worker, and QueueEvents together so it's easy to try out. In practice you would split them into separate processes.

```js
// ocr-queue.mjs
import { Queue, Worker, QueueEvents, UnrecoverableError } from 'bullmq';

const connection = { host: process.env.REDIS_HOST ?? 'localhost', port: 6379 };

// ---- Producer (runs in the API)
const ocrQueue = new Queue('ocr', {
  connection,
  defaultJobOptions: {
    attempts: 4,
    backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
    removeOnComplete: { age: 24 * 3600, count: 1000 }, // don't let Redis grow forever
    removeOnFail: { age: 7 * 24 * 3600 }, // keep failed jobs for 7 days for investigation
  },
});
const deadLetter = new Queue('ocr-dead', { connection });

// ---- Simulated DB and an OCR service that often fails transiently
const documents = new Map([
  ['doc-1', { status: 'UPLOADED', encrypted: false }],
  ['doc-2', { status: 'UPLOADED', encrypted: true }],
]);
const flakyOcr = async () => {
  if (Math.random() < 0.5) throw new Error('OCR service 503');
  return { pages: 12 };
};

// ---- Worker (usually a separate process/deployment)
const worker = new Worker(
  'ocr',
  async (job) => {
    const doc = documents.get(job.data.documentId);
    if (doc.status === 'OCR_DONE') return { skipped: true }; // idempotent
    if (doc.encrypted) throw new UnrecoverableError('Password-protected PDF, no retry');

    await job.updateProgress(10);
    const result = await flakyOcr();
    await job.updateProgress(90);
    doc.status = 'OCR_DONE'; // in practice: UPDATE ... WHERE id = $1 (upsert)
    return result;
  },
  { connection, concurrency: 5 },
);

worker.on('failed', async (job, err) => {
  if (!job) return;
  const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError;
  console.log(`✗ ${job.id} attempt ${job.attemptsMade}: ${err.message}${exhausted ? ' → dead letter' : ''}`);
  if (exhausted) {
    // jobId = job.id so that even if the handler runs again it won't create a duplicate
    await deadLetter.add('ocr-failed', { ...job.data, reason: err.message }, { jobId: job.id });
  }
});

// ---- QueueEvents: listens to events from ALL workers (via a Redis Stream), used to push SSE
const events = new QueueEvents('ocr', { connection });
events.on('progress', ({ jobId, data }) => console.log(`… ${jobId}: ${data}%`));
events.on('completed', ({ jobId, returnvalue }) => console.log(`✓ ${jobId}`, returnvalue));

// ---- Enqueue: adding twice with the same jobId → only ONE job
for (const documentId of ['doc-1', 'doc-1', 'doc-2']) {
  const job = await ocrQueue.add('extract', { documentId }, { jobId: `ocr-${documentId}` });
  console.log('enqueued', job.id);
}

// Periodic job (separate queue, with its own worker): scan for expiring contracts at 2 a.m. Vietnam time
const maintenance = new Queue('maintenance', { connection });
await maintenance.upsertJobScheduler(
  'expiring-contracts',
  { pattern: '0 2 * * *', tz: 'Asia/Ho_Chi_Minh' },
  { name: 'scan-expiring', data: {} },
);

setTimeout(async () => {
  await worker.close(); // wait for running jobs to finish (see the Graceful shutdown lesson)
  await Promise.all([events.close(), ocrQueue.close(), deadLetter.close(), maintenance.close()]);
}, 15_000);
```

Run `node ocr-queue.mjs` a few times. You'll see `doc-1` retry with increasing waits (1s, 2s, 4s with jitter) and usually succeed before the 4th attempt. `doc-2` goes to the dead letter on the very first attempt. Run it once more and neither is processed again, because the `jobId` already exists in the completed/failed state.

In NestJS (`@nestjs/bullmq`), a worker is a class:

```ts
// Registration: BullModule.forRoot({ connection }) + BullModule.registerQueue({ name: 'ocr' })
// Producer: constructor(@InjectQueue('ocr') private queue: Queue) {}
@Processor('ocr', { concurrency: 5 })
export class OcrProcessor extends WorkerHost {
  private readonly logger = new Logger(OcrProcessor.name);
  constructor(private readonly ocrService: OcrService) {
    super();
  }

  async process(job: Job<{ documentId: string }>) {
    return this.ocrService.run(job.data.documentId);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    this.logger.error(`OCR job ${job.id} failed: ${err.message}`);
  }
}
```

## Common mistakes

- **Fire-and-forget with a promise** (`processLater(doc)` without `await`, and no queue). A process restart loses the work, there are no retries, and nothing is observable.
- **A non-idempotent processor.** When the job runs again, it sends the email twice, creates two records, or deducts quota twice.
- **Retrying every error.** A validation error or a corrupt file stays broken even after 10 retries, which only wastes resources. Classify your errors and use `UnrecoverableError`.
- **Putting CPU-heavy jobs in a regular worker.** The event loop is blocked so the lock can't be renewed, the job becomes stalled and runs again on another worker, which means the heavy work gets done twice.
- **Not setting `removeOnComplete`/`removeOnFail`.** Hundreds of thousands of old jobs sit in Redis forever.
- **Passing the whole PDF file in `job.data`.** Only pass an ID or a storage key, and keep the file on S3 or disk. Large data makes Redis slow and eats RAM.
- **Redis used for BullMQ having a `maxmemory-policy` other than `noeviction`.** Jobs can be silently evicted.

## Interview questions

**1. Why not run OCR/LLM processing right in the request, or in the background with a promise you don't await?**

> Hint: A long request times out at the LB and holds the connection for a long time. A background promise is lost when the process restarts, has no retries, can't have its concurrency limited, and can't be monitored. A queue gives you durability (stored in Redis), retry/backoff, rate limiting against external APIs, scaling workers independently from the API, and smoothing out load spikes. The API returns `202` with a `jobId`, and the client tracks progress via SSE or polling.

**2. What does "at-least-once" mean? How do you make running twice harmless?**

> Hint: A job can run repeatedly because of a retry after a partial side effect, a worker crashing before acking, or being stalled when the event loop is blocked. End-to-end exactly-once is practically unattainable, so the goal is "effectively once" through idempotency: check the state first, use an upsert or a unique constraint on the business key, use an idempotency key when calling external APIs, and use `jobId` to prevent duplicate enqueues. For multiple steps, split the work into small jobs (a flow), each idempotent on its own.

**3. How do you design a retry strategy?**

> Hint: Only retry transient errors (timeout, 429, 5xx). Fail permanent errors immediately with `UnrecoverableError`. Use exponential backoff with jitter to avoid retry storms. For 429, respect `Retry-After` (a custom backoff strategy or `moveToDelayed`). Limit the number of attempts. Jobs that run out of attempts go to a dead letter, update the business state, send an alert, and have a re-drive tool. Monitor metrics for the number of failed jobs and the age of the oldest job in `wait`.

**4. What is a "stalled" job and why does it happen?**

> Hint: A worker holds a lock on the job and renews it periodically. If the worker dies (OOM, SIGKILL) or the event loop is blocked for longer than `lockDuration`, the lock expires. The stalled checker moves the job back to `wait`, or to `failed` if it exceeds `maxStalledCount`. How to handle it: don't block the event loop (move CPU-bound work to a sandboxed processor or a worker thread), shut down gracefully with `worker.close()`, and keep the processor idempotent.

**5. How do you build a "scan for expiring contracts every night" cron job when the API runs 6 instances?**

> Hint: `node-cron` in each instance will run 6 times. Use BullMQ's `upsertJobScheduler`: the schedule lives in Redis, each time it fires only one job is created, and only one worker can pick that job up. Other options are a Kubernetes CronJob, or leader election/an advisory lock in Postgres. The job itself must still be idempotent, in case it gets run again.

**6. When is BullMQ not enough, so you need Kafka, RabbitMQ, or SQS?**

> Hint: BullMQ is a good fit for task queues in a Node system: retries, delays, priorities, flows, a UI (Bull Board). Kafka is for high-throughput event streaming, replaying history, and multiple consumer groups reading the same log. RabbitMQ is for when you need complex routing and multiple languages. SQS fits when you want something fully managed on AWS. Selection criteria: how much durability you need (Redis persistence versus a replicated log), whether you need replay, and what experience the operations team has.

## Exercises

1. Run `ocr-queue.mjs`, then change `concurrency` to 1 and add 20 documents. Compare the total time.
2. While a job is running (add `await sleep(20_000)` to the processor), kill the process with `kill -9`. Restart it and observe the job become stalled and run again.
3. Add `limiter: { max: 2, duration: 1000 }` to simulate an LLM quota. Use `queue.getJobCounts()` to measure the backlog.
4. Write a re-drive script: read the jobs in `ocr-dead`, fix the data if needed, then re-enqueue them into `ocr` with a new `jobId`.

## Further reading

- [BullMQ: Retrying failing jobs](https://docs.bullmq.io/guide/retrying-failing-jobs)
- [BullMQ: Job IDs](https://docs.bullmq.io/guide/jobs/job-ids) and [Idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs)
- [BullMQ: Stalled jobs](https://docs.bullmq.io/guide/workers/stalled-jobs)
- [BullMQ: Job Schedulers](https://docs.bullmq.io/guide/job-schedulers)
- [BullMQ: Going to production](https://docs.bullmq.io/guide/going-to-production)
- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
