## Mục tiêu

- Phân biệt ba loại tín hiệu: logs, metrics, traces, và biết dùng loại nào để trả lời câu hỏi nào.
- Viết log JSON có cấu trúc bằng pino: level, child logger, redact, gắn request ID qua `AsyncLocalStorage`.
- Đo metric theo phương pháp RED bằng Prometheus client. Hiểu histogram và cardinality.
- Hiểu khái niệm tracing của OpenTelemetry và bật được auto-instrumentation cho app ESM.
- Biết nên alert trên cái gì và không nên alert trên cái gì.

## Khái niệm

### Ba loại tín hiệu

| | Logs | Metrics | Traces |
|---|---|---|---|
| Là gì | Sự kiện rời rạc, nhiều chi tiết | Con số tổng hợp theo thời gian | Đường đi của **một** request qua các service |
| Trả lời câu hỏi | "Request `abc` lỗi gì?" | "Tỉ lệ lỗi 5 phút qua là bao nhiêu?" | "4 giây của request này nằm ở đâu?" |
| Chi phí | Cao (theo dung lượng) | Thấp (theo số time series) | Trung bình (thường phải sampling) |
| Dùng để alert | Hạn chế | **Chính** | Hiếm |

Ba loại này phải **liên kết được với nhau**: log chứa `requestId`/`trace_id`, metric chỉ ra khung giờ có vấn đề, trace cho thấy span chậm, và từ span đó tìm ra log tương ứng.

### Structured logging với pino

- **Mỗi dòng log là một JSON**: `logger.info({ contractId, ms }, 'contract parsed')`, không nối chuỗi. Nhờ vậy có thể lọc `contractId = 42` trong Loki, ELK, CloudWatch hay Datadog.
- **Level**: `fatal`(60) > `error`(50) > `warn`(40) > `info`(30) > `debug`(20) > `trace`(10). Production thường để `info`.
- **Ghi ra stdout**, để nền tảng (Docker, K8s, agent) thu gom. App không tự quản lý file log.
- pino nhanh vì serialize tối thiểu và chạy transport trong worker thread. `pino-pretty` chỉ dùng khi dev: `node app.mjs | npx pino-pretty`.
- **Child logger** gắn sẵn ngữ cảnh: `const log = logger.child({ module: 'ocr', jobId })`.
- **Redact** header `authorization`, mật khẩu, PII. Trong legal tech, **không bao giờ log nội dung hợp đồng**, vì đó là dữ liệu đặc quyền và bảo mật.
- **Request ID**: lấy từ `x-request-id` do LB gửi, hoặc tự sinh. Truyền tiếp sang service khác và vào `job.data` khi enqueue. `AsyncLocalStorage` giữ ID này suốt chuỗi async, nên không phải truyền `logger` qua mọi hàm. Với NestJS, `nestjs-pino` (dựa trên `pino-http`) làm sẵn việc này.

### Metrics: RED và USE

- **RED** cho service: **R**ate (req/s), **E**rrors (tỉ lệ lỗi), **D**uration (phân phối latency). Đo theo từng route.
- **USE** cho tài nguyên: **U**tilization, **S**aturation, **E**rrors. Với Node, các chỉ số quan trọng: **event loop lag**, heap, GC pause, số client đang chờ DB pool, **độ sâu queue và tuổi job cũ nhất**.
- Các loại metric của Prometheus:
  - **Counter**: chỉ tăng, đọc bằng `rate()`.
  - **Gauge**: tăng giảm tự do.
  - **Histogram**: đếm theo bucket, **cộng gộp được giữa các instance**, tính p95/p99 bằng `histogram_quantile`.
  - **Summary**: tính quantile ngay trong process, nên **không cộng gộp được** giữa các instance.
- **Cardinality**: mỗi tổ hợp giá trị label là một time series riêng. Đừng bao giờ dùng `userId`, `contractId` hay URL thật làm label. Hãy dùng route pattern `/contracts/:id`.
- Package `prom-client` đã được chuyển thành `@prometheus-io/client` (API giữ nguyên). Code cũ dùng `prom-client` vẫn chạy được.

### Tracing với OpenTelemetry

- **Trace** là cây các **span**. Mỗi span là một thao tác có thời điểm bắt đầu, kết thúc, attribute và status. Span cha của `GET /contracts/42` có các span con: query `pg`, lệnh `ioredis`, lời gọi `fetch` tới dịch vụ OCR.
- **Context propagation**: header W3C `traceparent` mang trace ID qua các service. Với queue, phải đưa context vào job (BullMQ có option `telemetry`, dùng package `bullmq-otel`).
- **OpenTelemetry** là chuẩn trung lập: gồm API, SDK, instrumentation và exporter OTLP. Dữ liệu đi qua Collector rồi tới Jaeger, Tempo, Datadog, Honeycomb...
- **Auto-instrumentation** tự patch `http`, `fetch`/undici, `pg`, `ioredis`, Express, NestJS, và cả pino (tự thêm `trace_id` vào log).
- **Sampling**: head-based (giữ khoảng 10% ngay từ đầu) rẻ hơn. Tail-based (quyết định sau khi trace kết thúc, giữ mọi trace lỗi hoặc chậm) làm ở Collector.

### Nên alert trên cái gì

- **Alert theo triệu chứng người dùng cảm nhận, gắn với SLO**: tỉ lệ 5xx vượt ngưỡng trong 5–10 phút, p99 latency vượt SLO, error budget burn rate.
- **Chỉ số bão hoà báo trước sự cố**: event loop lag p99 > 100ms kéo dài, job cũ nhất trong queue chờ quá X phút, dead-letter queue không rỗng, DB pool có client chờ liên tục, container bị restart hoặc `OOMKilled`.
- **Không alert** trên "CPU 80%" đơn lẻ, trên từng dòng log lỗi, hay trên bất cứ thứ gì không ai cần hành động. Alert fatigue khiến alert thật bị bỏ qua. Mỗi alert cần có runbook.
- **Sự kiện bảo mật** (OWASP A09): đăng nhập sai hàng loạt, `403` tăng đột biến, tải hàng loạt tài liệu.

## Ví dụ

Logging có request ID tự động (`npm i pino`):

```js
// log.mjs
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';

const als = new AsyncLocalStorage();

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'contract-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: ['req.headers.authorization', '*.password'],
  // mixin chạy cho MỌI dòng log. Trả về object MỚI: pino merge field vào object này,
  // nếu trả thẳng store thì field của dòng log trước sẽ "dính" sang dòng sau.
  mixin: () => ({ ...als.getStore() }),
});

async function findContract(id) {
  logger.debug({ id }, 'query contract'); // không cần biết requestId
  await new Promise((r) => setTimeout(r, 10));
  if (id === '0') throw new Error('Contract not found');
  return { id, title: 'NDA' };
}

http
  .createServer((req, res) => {
    const requestId = req.headers['x-request-id'] ?? randomUUID(); // thực tế: validate độ dài/ký tự
    res.setHeader('x-request-id', requestId);

    als.run({ requestId }, async () => {
      const start = performance.now();
      try {
        res.end(JSON.stringify(await findContract(req.url.split('/').pop())));
      } catch (err) {
        logger.error({ err }, 'request failed'); // pino serialize err: type, message, stack
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'Internal error', requestId })); // không lộ chi tiết
      } finally {
        const ms = Math.round(performance.now() - start);
        logger.info({ method: req.method, url: req.url, status: res.statusCode, ms }, 'request completed');
      }
    });
  })
  .listen(3000);
```

Gọi `curl localhost:3000/contracts/0` rồi chạy với `LOG_LEVEL=debug`. Mọi dòng log của cùng request đều có chung `requestId`:

```json
{"level":20,"time":"...","service":"contract-api","requestId":"5555241b-...","id":"0","msg":"query contract"}
{"level":50,"time":"...","service":"contract-api","requestId":"5555241b-...","err":{"type":"Error","message":"Contract not found","stack":"..."},"msg":"request failed"}
```

Metrics theo RED (`npm i @prometheus-io/client`):

```js
// metrics.mjs
import http from 'node:http';
import { collectDefaultMetrics, register, Histogram } from '@prometheus-io/client';

collectDefaultMetrics(); // CPU, heap, GC, nodejs_eventloop_lag_p99_seconds...

const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'Thời gian xử lý HTTP request',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});

http
  .createServer(async (req, res) => {
    if (req.url === '/metrics') {
      res.setHeader('Content-Type', register.contentType);
      return res.end(await register.metrics());
    }
    // route = pattern, KHÔNG phải URL thật, để tránh bùng nổ cardinality
    const end = httpDuration.startTimer({ method: req.method, route: '/contracts/:id' });
    await new Promise((r) => setTimeout(r, Math.random() * 200));
    res.statusCode = Math.random() < 0.1 ? 500 : 200;
    res.end();
    end({ status: res.statusCode });
  })
  .listen(3000);
```

Một histogram này cho đủ cả R, E, D. Truy vấn PromQL tương ứng:

```text
Rate:     sum(rate(http_request_duration_seconds_count[5m])) by (route)
Errors:   sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m])) / sum(rate(http_request_duration_seconds_count[5m]))
Duration: histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le, route))
```

Tracing không cần sửa code (`npm i @opentelemetry/api @opentelemetry/auto-instrumentations-node`). Với **ESM** phải đăng ký thêm loader hook, nếu không thì `node:http` và `pg` sẽ không được instrument:

```js
// instrumentation.mjs
import { register } from 'node:module';
register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
await import('@opentelemetry/auto-instrumentations-node/register');
```

```bash
OTEL_SERVICE_NAME=contract-api OTEL_TRACES_EXPORTER=console OTEL_METRICS_EXPORTER=none \
  node --import ./instrumentation.mjs app.mjs
```

Span tự đặt cho bước nghiệp vụ sẽ tự trở thành con của span HTTP đang chạy:

```js
import { trace, SpanStatusCode } from '@opentelemetry/api';
const tracer = trace.getTracer('contract-api');

await tracer.startActiveSpan('ocr.extract', async (span) => {
  span.setAttributes({ 'contract.id': id, 'ocr.pages': 12 }); // không đưa nội dung hợp đồng vào attribute
  try {
    return await runOcr(id);
  } catch (err) {
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    span.end();
  }
});
```

Khi production, đặt `OTEL_TRACES_EXPORTER=otlp` và `OTEL_EXPORTER_OTLP_ENDPOINT` trỏ tới OpenTelemetry Collector.

## Lỗi thường gặp

- **`console.log` nối chuỗi.** Không có level, không lọc được theo field, và mất nhiều thời gian khi cần tìm một request cụ thể lúc 3 giờ sáng.
- **Trả thẳng store của ALS trong `mixin`.** pino merge field vào object đó, nên `err` và `id` của dòng trước sẽ xuất hiện ở các dòng sau. Phải trả về object mới.
- **Log toàn bộ `req.body` hoặc nội dung tài liệu.** Lộ dữ liệu, vi phạm bảo mật với khách hàng, và tốn chi phí lưu trữ log.
- **Label có cardinality cao** (`userId`, URL thật, message lỗi). Prometheus phình bộ nhớ và truy vấn chậm.
- **Nhìn latency trung bình.** Trung bình che mất tail: 1% request chậm 10 giây vẫn có thể là hàng nghìn khách hàng. Hãy nhìn p95/p99.
- **Không truyền request/trace ID vào job queue.** Trace bị đứt ở biên giới API và worker, nên không biết job nào xuất phát từ request nào.
- **Khởi tạo OTel sau khi đã import `http`/`pg`.** Instrumentation phải nạp **trước** mọi thứ, vì vậy mới dùng `--import`.

## Câu hỏi phỏng vấn

**1. Logs, metrics, traces khác nhau thế nào? Khi có sự cố bạn dùng chúng theo thứ tự nào?**

> Gợi ý: Metric phát hiện vấn đề (alert: tỉ lệ lỗi tăng, p99 tăng) và khoanh vùng (route nào, instance nào, từ lúc nào). Trace chỉ ra span nào chậm hoặc lỗi trong một request mẫu. Log cho chi tiết của chính request đó (tham số, stack trace). Ba loại liên kết với nhau qua `trace_id`/`requestId`. Metric rẻ và dùng để alert; log đắt nên cần sampling hoặc giảm level; trace cần chiến lược sampling.

**2. Làm sao theo dõi một hợp đồng từ lúc upload qua API, vào queue, tới worker OCR?**

> Gợi ý: Sinh hoặc nhận `requestId` ở biên (LB, API gateway), giữ trong `AsyncLocalStorage`, đưa vào mọi log. Khi enqueue, gắn `requestId` và trace context (`traceparent`) vào `job.data` hoặc dùng telemetry của BullMQ. Worker khôi phục context đó nên span của worker là con, hoặc là link, của span API. Log và span đều mang `documentId` để tra cứu theo nghiệp vụ.

**3. Histogram và Summary khác gì? Vì sao không dùng latency trung bình?**

> Gợi ý: Histogram đếm theo bucket ở client, server tính quantile được, và cộng gộp được qua nhiều instance. Đổi lại, độ chính xác phụ thuộc cách chọn bucket. Summary tính quantile trong process nên chính xác cho từng instance nhưng không cộng gộp được, nên trong hệ thống nhiều replica gần như luôn chọn histogram. Trung bình che mất phân phối đuôi. SLO nên đặt theo percentile, ví dụ 99% request dưới 500ms.

**4. Hệ thống API + worker xử lý tài liệu: bạn đặt những alert nào?**

> Gợi ý: Theo triệu chứng: tỉ lệ 5xx và p99 latency theo SLO (alert theo burn rate), tỉ lệ job thất bại, tuổi của job cũ nhất trong queue (người dùng chờ quá lâu), DLQ không rỗng. Theo bão hoà: event loop lag p99, DB pool có client chờ, bộ nhớ gần giới hạn hoặc bị `OOMKilled`, Redis memory. Bảo mật: đăng nhập sai và `403` tăng vọt. Mọi alert phải hành động được và có runbook. Tránh alert trên CPU đơn lẻ.

**5. Logging trong ứng dụng pháp lý cần lưu ý gì thêm?**

> Gợi ý: Tách **audit log** (ai xem, tải, sửa tài liệu nào, lúc nào; bất biến, lưu lâu theo quy định) khỏi **application log** (để debug, retention ngắn). Không log nội dung tài liệu, prompt hay response của LLM có dữ liệu khách hàng (hoặc phải redact). Redact PII và token. Kiểm soát ai được truy cập hệ thống log, vì log cũng là dữ liệu nhạy cảm.

## Bài tập

1. Chạy `log.mjs`, gửi hai request song song với hai `x-request-id` khác nhau, rồi kiểm tra log không bị lẫn ID. Sau đó đổi `mixin` thành `() => als.getStore() ?? {}` và quan sát lỗi "field dính".
2. Thêm vào `metrics.mjs` một Gauge `queue_oldest_job_age_seconds`, đọc từ BullMQ (`queue.getWaiting(0, 0)` rồi lấy `timestamp`).
3. Chạy app ESM có `pg` hoặc `fetch` với `instrumentation.mjs` và exporter `console`. Xác nhận span client và span server có cùng `traceId`. Sau đó bỏ dòng `register(...)` và so sánh.
4. Viết 3 alert rule Prometheus (tỉ lệ lỗi, p99, event loop lag) và giải thích ngưỡng bạn chọn.

## Đọc thêm

- [pino documentation](https://getpino.io/)
- [Node.js: AsyncLocalStorage](https://nodejs.org/api/async_context.html#class-asynclocalstorage)
- [Prometheus: Histograms and summaries](https://prometheus.io/docs/practices/histograms/)
- [Prometheus: Metric and label naming](https://prometheus.io/docs/practices/naming/)
- [OpenTelemetry: Zero-code instrumentation for JavaScript](https://opentelemetry.io/docs/zero-code/js/)
- [OpenTelemetry: Traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [Google SRE Book: Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
