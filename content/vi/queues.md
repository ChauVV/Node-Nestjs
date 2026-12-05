## Mục tiêu

- Giải thích vì sao cần job queue: tách khỏi request, retry, làm phẳng tải đột biến.
- Dùng được `Queue`, `Worker`, `QueueEvents` của BullMQ, và hiểu vòng đời của một job.
- Thiết kế job **idempotent** cho mô hình **at-least-once**: `jobId`, retry với exponential backoff, xử lý job hỏng (dead-letter).
- Biết dùng concurrency, rate limit, delayed job và job lặp lại (job scheduler) đúng chỗ.

## Khái niệm

### Vì sao cần queue

Một luồng điển hình trong legal tech: người dùng upload hợp đồng PDF, hệ thống chạy OCR, tách điều khoản, tạo embedding rồi nhờ LLM tóm tắt. Toàn bộ mất từ 30 giây đến vài phút. Nếu làm hết trong HTTP request thì sẽ gặp các vấn đề sau:

- Request bị timeout ở load balancer (thường là 60s), và người dùng phải ngồi chờ.
- Deploy hoặc crash giữa chừng thì mất việc, không ai làm lại.
- 500 file upload cùng lúc thì 500 lời gọi LLM chạy song song, dính rate limit và tốn tiền.

Với queue, API chỉ **ghi job vào Redis rồi trả `202 Accepted` kèm `jobId`**. Worker lấy job ra xử lý theo tốc độ của mình. Lợi ích:

- **Decoupling**: API và worker deploy và scale độc lập. Worker có thể chạy trên máy nhiều CPU/GPU.
- **Retry**: lỗi tạm thời (timeout, 503, 429) được thử lại tự động.
- **Làm phẳng tải đột biến**: tải dồn vào hàng đợi, còn worker xử lý đều đặn.
- **Bền vững**: job nằm trong Redis, process chết thì job vẫn còn.

```text
API (producer) ──add()──► Redis: wait ─► active ─► completed | failed
                                  ▲         │            (delayed khi chờ retry/delay)
                                  │         ▼
                              Worker(s) xử lý, gọi job.updateProgress()
QueueEvents (Redis Stream) ──► API ──► SSE/WebSocket báo tiến độ cho client
```

### At-least-once và idempotency

BullMQ đảm bảo **at-least-once**: một job **có thể chạy nhiều hơn một lần**. Ví dụ: worker crash sau khi đã ghi DB nhưng trước khi báo hoàn thành, job bị retry sau khi đã gửi email, hoặc job bị "stalled". Không có exactly-once end-to-end, nên bạn phải làm processor **idempotent**:

- Kiểm tra trạng thái trước khi làm: `if (doc.status === 'OCR_DONE') return`.
- Ghi bằng upsert hoặc unique constraint theo khoá nghiệp vụ (`documentId`), không `INSERT` mù.
- Gọi API bên ngoài (e-signature, payment) kèm **idempotency key**.

**`jobId` tuỳ chỉnh** chống tạo job trùng. Nếu job `ocr-<documentId>` đang tồn tại (kể cả ở trạng thái completed mà chưa bị xoá), lệnh `add` lần hai sẽ bị bỏ qua. Lưu ý: custom ID không được là số nguyên và không được chứa `:`. Nếu cần "debounce" theo thời gian, dùng option `deduplication: { id, ttl }`.

### Retry, backoff và job "chết"

- `attempts: 5` cùng `backoff: { type: 'exponential', delay: 2000 }` cho thời gian chờ `delay × 2^(lần thử − 1)`, tức là 2s, 4s, 8s, 16s. Thêm `jitter: 0.5` để nhiều job lỗi cùng lúc không retry cùng lúc.
- **Lỗi vĩnh viễn** (PDF có mật khẩu, file hỏng, dữ liệu không hợp lệ) thì ném `UnrecoverableError` để chuyển thẳng sang `failed`, không retry vô ích.
- BullMQ **không có DLQ riêng**. Job hết lượt thử nằm trong tập `failed`. Pattern thường dùng: bắt sự kiện `failed`, nếu đã hết lượt thì đẩy sang queue `*-dead` hoặc đánh dấu `status = FAILED` trong DB, rồi gửi alert. Có thể chạy lại bằng `job.retry()` hoặc `queue.retryJobs({ state: 'failed' })`.

### Concurrency, stalled job, lịch chạy

- **`concurrency: N`**: một worker xử lý tối đa N job song song trong cùng event loop. Cách này hiệu quả với job I/O-bound (gọi OCR API, LLM). Với job CPU-bound, tăng concurrency **không giúp gì**. Hãy dùng sandboxed processor (truyền đường dẫn file cho `Worker`, kèm `useWorkerThreads: true`) hoặc chạy thêm process (xem bài worker_threads).
- **`limiter: { max, duration }`**: giới hạn tốc độ cho **toàn queue**, áp dụng trên mọi worker. Dùng cho quota LLM API.
- **Stalled job**: worker giữ lock (`lockDuration` mặc định 30s, tự gia hạn). Nếu worker chết hoặc **event loop bị chặn** lâu hơn thời gian lock, job bị coi là stalled và chuyển về `wait` để worker khác chạy lại. Đây là lý do thứ hai khiến job chạy hai lần.
- **Delayed job**: `{ delay: 3 * 24 * 3600 * 1000 }` để nhắc ký hợp đồng sau 3 ngày.
- **Job lặp lại**: `queue.upsertJobScheduler(id, { pattern: '0 2 * * *', tz }, template)`. Lệnh này là upsert nên gọi lại khi khởi động không tạo bản trùng. Còn `setInterval` hay `node-cron` trong app thì chạy N lần nếu có N instance.

## Ví dụ

Chuẩn bị: `docker run -d -p 6379:6379 redis:7` và `npm i bullmq`. File dưới đây gồm cả producer, worker và QueueEvents để dễ chạy thử. Thực tế bạn sẽ tách thành các process khác nhau.

```js
// ocr-queue.mjs
import { Queue, Worker, QueueEvents, UnrecoverableError } from 'bullmq';

const connection = { host: process.env.REDIS_HOST ?? 'localhost', port: 6379 };

// ---- Producer (chạy trong API)
const ocrQueue = new Queue('ocr', {
  connection,
  defaultJobOptions: {
    attempts: 4,
    backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
    removeOnComplete: { age: 24 * 3600, count: 1000 }, // đừng để Redis phình mãi
    removeOnFail: { age: 7 * 24 * 3600 }, // giữ job lỗi 7 ngày để điều tra
  },
});
const deadLetter = new Queue('ocr-dead', { connection });

// ---- Giả lập DB và dịch vụ OCR hay lỗi tạm thời
const documents = new Map([
  ['doc-1', { status: 'UPLOADED', encrypted: false }],
  ['doc-2', { status: 'UPLOADED', encrypted: true }],
]);
const flakyOcr = async () => {
  if (Math.random() < 0.5) throw new Error('OCR service 503');
  return { pages: 12 };
};

// ---- Worker (thường là một process/deployment riêng)
const worker = new Worker(
  'ocr',
  async (job) => {
    const doc = documents.get(job.data.documentId);
    if (doc.status === 'OCR_DONE') return { skipped: true }; // idempotent
    if (doc.encrypted) throw new UnrecoverableError('PDF có mật khẩu, không retry');

    await job.updateProgress(10);
    const result = await flakyOcr();
    await job.updateProgress(90);
    doc.status = 'OCR_DONE'; // thực tế: UPDATE ... WHERE id = $1 (upsert)
    return result;
  },
  { connection, concurrency: 5 },
);

worker.on('failed', async (job, err) => {
  if (!job) return;
  const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError;
  console.log(`✗ ${job.id} lần ${job.attemptsMade}: ${err.message}${exhausted ? ' → dead letter' : ''}`);
  if (exhausted) {
    // jobId = job.id để handler có chạy lại cũng không tạo bản trùng
    await deadLetter.add('ocr-failed', { ...job.data, reason: err.message }, { jobId: job.id });
  }
});

// ---- QueueEvents: nghe sự kiện từ MỌI worker (qua Redis Stream), dùng để đẩy SSE
const events = new QueueEvents('ocr', { connection });
events.on('progress', ({ jobId, data }) => console.log(`… ${jobId}: ${data}%`));
events.on('completed', ({ jobId, returnvalue }) => console.log(`✓ ${jobId}`, returnvalue));

// ---- Enqueue: add hai lần cùng jobId → chỉ có MỘT job
for (const documentId of ['doc-1', 'doc-1', 'doc-2']) {
  const job = await ocrQueue.add('extract', { documentId }, { jobId: `ocr-${documentId}` });
  console.log('enqueued', job.id);
}

// Job định kỳ (queue riêng, có worker riêng): quét hợp đồng sắp hết hạn lúc 2h sáng giờ VN
const maintenance = new Queue('maintenance', { connection });
await maintenance.upsertJobScheduler(
  'expiring-contracts',
  { pattern: '0 2 * * *', tz: 'Asia/Ho_Chi_Minh' },
  { name: 'scan-expiring', data: {} },
);

setTimeout(async () => {
  await worker.close(); // chờ job đang chạy xong (xem bài Graceful shutdown)
  await Promise.all([events.close(), ocrQueue.close(), deadLetter.close(), maintenance.close()]);
}, 15_000);
```

Chạy `node ocr-queue.mjs` vài lần. Bạn sẽ thấy `doc-1` retry với khoảng chờ tăng dần (1s, 2s, 4s có jitter) và thường thành công trước lần thứ 4. `doc-2` vào dead letter ngay ở lần đầu. Chạy lại lần nữa thì cả hai không được xử lý lại, vì `jobId` đã tồn tại ở trạng thái completed/failed.

Trong NestJS (`@nestjs/bullmq`), worker là một class:

```ts
// Đăng ký: BullModule.forRoot({ connection }) + BullModule.registerQueue({ name: 'ocr' })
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

## Lỗi thường gặp

- **Fire-and-forget bằng promise** (`processLater(doc)` mà không `await`, và không có queue). Process restart là mất việc, không có retry, cũng không quan sát được.
- **Processor không idempotent.** Job chạy lại thì gửi email hai lần, tạo hai bản ghi, hoặc trừ quota hai lần.
- **Retry mọi lỗi.** Lỗi validation hay file hỏng thì có retry 10 lần vẫn hỏng, chỉ tốn tài nguyên. Hãy phân loại lỗi và dùng `UnrecoverableError`.
- **Bỏ job nặng CPU vào worker thường.** Event loop bị chặn nên lock không gia hạn được, job bị stalled rồi chạy lại ở worker khác, tức là việc nặng bị làm gấp đôi.
- **Không đặt `removeOnComplete`/`removeOnFail`.** Hàng trăm nghìn job cũ nằm mãi trong Redis.
- **Truyền cả file PDF trong `job.data`.** Chỉ truyền ID hoặc storage key, còn file để trên S3 hoặc ổ đĩa. Data lớn làm Redis chậm và tốn RAM.
- **Redis dùng cho BullMQ có `maxmemory-policy` khác `noeviction`.** Job có thể bị evict một cách âm thầm.

## Câu hỏi phỏng vấn

**1. Vì sao không xử lý OCR/LLM ngay trong request, hoặc chạy ở background bằng một promise không await?**

> Gợi ý: Request dài sẽ timeout ở LB và giữ kết nối lâu. Promise chạy nền thì mất khi process restart, không retry, không giới hạn được concurrency, không theo dõi được. Queue cho độ bền (lưu trong Redis), retry/backoff, rate limit với API bên ngoài, scale worker độc lập với API, và làm phẳng tải đột biến. API trả `202` kèm `jobId`, client theo dõi tiến độ qua SSE hoặc polling.

**2. "At-least-once" nghĩa là gì? Làm sao để chạy hai lần mà không sai?**

> Gợi ý: Job có thể chạy lặp lại do retry sau khi đã có side effect một phần, worker crash trước khi ack, hoặc stalled khi event loop bị chặn. Exactly-once end-to-end gần như không đạt được, nên mục tiêu là "effectively once" nhờ idempotency: kiểm tra trạng thái trước, upsert hoặc unique constraint theo khoá nghiệp vụ, idempotency key khi gọi API ngoài, và dùng `jobId` để chống enqueue trùng. Với nhiều bước, chia thành các job nhỏ (flow), mỗi job idempotent riêng.

**3. Bạn thiết kế chiến lược retry thế nào?**

> Gợi ý: Chỉ retry lỗi tạm thời (timeout, 429, 5xx). Lỗi vĩnh viễn thì fail ngay bằng `UnrecoverableError`. Dùng exponential backoff có jitter để tránh retry storm. Với 429, tôn trọng `Retry-After` (custom backoff strategy hoặc `moveToDelayed`). Giới hạn số lần thử. Job hết lượt thì đưa vào dead letter, cập nhật trạng thái nghiệp vụ, gửi alert và có công cụ re-drive. Theo dõi metric số job failed và tuổi của job cũ nhất trong `wait`.

**4. Job "stalled" là gì và vì sao nó xảy ra?**

> Gợi ý: Worker giữ lock trên job và gia hạn định kỳ. Nếu worker chết (OOM, SIGKILL) hoặc event loop bị chặn lâu hơn `lockDuration`, lock hết hạn. Stalled checker chuyển job về `wait`, hoặc sang `failed` nếu vượt `maxStalledCount`. Cách xử lý: không chặn event loop (đưa CPU-bound sang sandboxed processor hoặc worker thread), graceful shutdown bằng `worker.close()`, và processor idempotent.

**5. Làm cron job "mỗi đêm quét hợp đồng sắp hết hạn" khi API chạy 6 instance thế nào?**

> Gợi ý: `node-cron` trong mỗi instance sẽ chạy 6 lần. Dùng `upsertJobScheduler` của BullMQ: lịch nằm trong Redis, mỗi lần đến giờ chỉ tạo một job, và chỉ một worker lấy được job đó. Các cách khác là Kubernetes CronJob, hoặc leader election/advisory lock trong Postgres. Bản thân job vẫn phải idempotent, phòng khi bị chạy lại.

**6. Khi nào BullMQ không đủ, cần Kafka, RabbitMQ hay SQS?**

> Gợi ý: BullMQ phù hợp cho task queue trong hệ Node: retry, delay, priority, flow, UI (Bull Board). Kafka dùng cho event streaming throughput lớn, replay lịch sử, nhiều consumer group đọc cùng một log. RabbitMQ dùng khi cần routing phức tạp và đa ngôn ngữ. SQS phù hợp khi muốn managed hoàn toàn trên AWS. Tiêu chí chọn: cần độ bền ra sao (Redis persistence so với log được replicate), có cần replay không, đội vận hành có kinh nghiệm gì.

## Bài tập

1. Chạy `ocr-queue.mjs`, sau đó đổi `concurrency` thành 1 và thêm 20 tài liệu. So sánh tổng thời gian.
2. Trong lúc job đang chạy (thêm `await sleep(20_000)` vào processor), dùng `kill -9` giết process. Khởi động lại rồi quan sát job bị stalled và chạy lại.
3. Thêm `limiter: { max: 2, duration: 1000 }` để giả lập quota LLM. Dùng `queue.getJobCounts()` đo số job tồn đọng.
4. Viết script re-drive: đọc job trong `ocr-dead`, sửa dữ liệu nếu cần, rồi enqueue lại vào `ocr` với `jobId` mới.

## Đọc thêm

- [BullMQ: Retrying failing jobs](https://docs.bullmq.io/guide/retrying-failing-jobs)
- [BullMQ: Job IDs](https://docs.bullmq.io/guide/jobs/job-ids) và [Idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs)
- [BullMQ: Stalled jobs](https://docs.bullmq.io/guide/workers/stalled-jobs)
- [BullMQ: Job Schedulers](https://docs.bullmq.io/guide/job-schedulers)
- [BullMQ: Going to production](https://docs.bullmq.io/guide/going-to-production)
- [NestJS: Queues](https://docs.nestjs.com/techniques/queues)
