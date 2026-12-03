## Mục tiêu

- Phân biệt scale dọc và scale ngang, biết điều kiện để một service Node scale ngang được (stateless).
- Có quan điểm rõ ràng: bắt đầu bằng **modular monolith**, chỉ tách microservice khi có lý do cụ thể.
- Chọn giữa giao tiếp sync (HTTP/gRPC) và async (queue, Kafka). Đảm bảo đúng đắn bằng idempotency key và outbox.
- Biết dùng caching, read replica, backpressure ở mức hệ thống. Giải thích CAP ngắn gọn.
- Trả lời được câu hỏi system design kiểu "thiết kế hệ thống phân tích hợp đồng".

## Khái niệm

### Scale dọc và scale ngang

| | Scale dọc (vertical) | Scale ngang (horizontal) |
|---|---|---|
| Cách làm | Máy to hơn: thêm CPU, RAM | Thêm instance sau load balancer |
| Ưu | Đơn giản, không đổi code | Gần như không giới hạn, chịu lỗi tốt (một instance chết thì vẫn còn các instance khác) |
| Nhược | Có trần, đắt dần, một điểm chết | App phải stateless, phải tính tới tính nhất quán dữ liệu |

Với Node: một process chỉ dùng **một core** cho JS. Máy 8 core mà chỉ chạy một process là lãng phí. Có thể dùng `cluster` (xem bài child_process và cluster), nhưng trên Kubernetes cách phổ biến hơn là **một process mỗi container** và tăng số replica.

### Stateless: điều kiện để scale ngang

Instance nào cũng phải xử lý được request nào. Mọi state phải nằm **ngoài process**:

- **Session**: lưu ở Redis, hoặc dùng JWT. Không giữ trong memory.
- **File upload**: lưu ở object storage (S3, GCS). Client upload thẳng lên bằng presigned URL, API chỉ nhận metadata. Không lưu vào disk local.
- **Cache**: Redis dùng chung. Cache trong memory chỉ chấp nhận được khi có TTL ngắn và dữ liệu cũ một chút cũng không sao.
- **Cron/scheduled job**: N replica sẽ chạy N lần. Dùng repeatable job của BullMQ hoặc lock (xem bài Background job với BullMQ).
- **WebSocket/SSE**: client gắn với một instance cụ thể. Phát sự kiện qua Redis pub/sub để instance nào cũng gửi được cho client của nó (xem bài Realtime).

### Load balancer

- **L4** (TCP) nhanh, không hiểu HTTP. **L7** (HTTP) route được theo path/header, terminate TLS, retry.
- Thuật toán: round-robin, least-connections (tốt hơn khi request dài ngắn chênh lệch, ví dụ có request gọi LLM 30 giây).
- LB dựa vào **readiness check** để ngừng gửi traffic tới instance đang khởi động hoặc đang tắt.
- Bẫy kinh điển với Node: `server.keepAliveTimeout` mặc định 5s, nhỏ hơn idle timeout của LB (AWS ALB mặc định 60s). Node đóng kết nối trước, LB gửi request vào kết nối đã đóng và trả **502 lẻ tẻ**. Sửa bằng cách đặt `keepAliveTimeout` lớn hơn idle timeout của LB, và `headersTimeout` lớn hơn `keepAliveTimeout`.

### Modular monolith hay microservices

Quan điểm: **bắt đầu bằng modular monolith**. Một codebase, một lần deploy, nhưng chia module NestJS với ranh giới rõ ràng: mỗi module sở hữu bảng của mình, module khác chỉ gọi qua service public hoặc qua event trong process, không JOIN chéo bảng của nhau.

| | Modular monolith | Microservices |
|---|---|---|
| Gọi giữa module | Function call: nhanh, có transaction | Network: chậm, có thể lỗi, cần retry/timeout |
| Nhất quán dữ liệu | Transaction DB | Saga, outbox, eventual consistency |
| Deploy | Một artifact | N pipeline, versioning API |
| Observability | Stack trace là đủ | Bắt buộc distributed tracing |
| Phù hợp | Team dưới ~20–30 người, domain còn đang thay đổi | Nhiều team độc lập, profile scale khác hẳn nhau |

Tách một service ra khi có **lý do cụ thể**: tài nguyên khác hẳn (worker OCR/embedding cần CPU/GPU), cần cô lập lỗi hoặc bảo mật (xử lý file PDF không tin cậy), hoặc team và nhịp deploy khác nhau. Một bước trung gian rất hiệu quả là **monolith + worker**: cùng codebase nhưng hai entrypoint. API nhận request, worker xử lý job từ queue. Cách này cho 80% lợi ích với 20% chi phí. Anti-pattern cần tránh là **distributed monolith**: nhiều service nhưng dùng chung DB và phải deploy cùng lúc.

### Giao tiếp sync và async

- **Sync (HTTP, gRPC)**: đơn giản, có kết quả ngay. Nhưng gây **coupling về thời gian**: B chết thì A lỗi theo, latency cộng dồn theo chuỗi gọi. Bắt buộc có timeout, retry với exponential backoff + jitter, circuit breaker. gRPC (HTTP/2, protobuf) hợp cho giao tiếp nội bộ cần schema chặt và latency thấp.
- **Async qua queue** (BullMQ, RabbitMQ, SQS): phân phối việc, mỗi message chỉ một consumer xử lý. Hấp thụ được traffic tăng đột biến, có retry và dead-letter queue.
- **Async qua log** (Kafka): event được lưu lại theo thời gian retention, nhiều consumer group đọc độc lập, **replay** được, thứ tự đảm bảo trong từng partition. Hợp cho event sourcing, analytics, đồng bộ nhiều hệ thống.
- Hầu hết hệ thống giao message **at-least-once**, nên consumer **phải idempotent**.

### Idempotency key

Client sinh một key (UUID) cho mỗi thao tác và gửi kèm header `Idempotency-Key`. Server lưu `(key, hash của request, response)` với unique constraint. Request lặp lại (do retry, double-click, mạng chập chờn) sẽ nhận lại response cũ thay vì tạo bản ghi mới. Consumer của queue cũng làm tương tự với message id.

### Outbox pattern

Vấn đề **dual write**: `UPDATE contracts` trong DB rồi `publish` lên Kafka. Nếu crash giữa hai bước thì DB đã đổi nhưng event bị mất, hoặc ngược lại. Không có transaction nào bao được cả DB lẫn broker.

Giải pháp: ghi event vào bảng `outbox` **trong cùng transaction** với thay đổi nghiệp vụ. Một relay riêng đọc outbox, publish rồi đánh dấu đã gửi (hoặc dùng CDC như Debezium đọc WAL). Kết quả là at-least-once, nên consumer vẫn phải idempotent.

### CQRS (ngắn gọn)

Tách **model ghi** (chuẩn hoá, có ràng buộc, transaction) và **model đọc** (phi chuẩn hoá, tối ưu cho truy vấn: materialized view, search index). Model đọc được cập nhật qua event nên nhất quán sau (eventual). Chỉ dùng khi hình dạng dữ liệu đọc và ghi khác nhau nhiều, ví dụ ghi hợp đồng dạng quan hệ nhưng tìm kiếm điều khoản qua full-text và vector. Đừng mặc định áp dụng.

### Caching, read replica, backpressure

- **Các lớp cache**: CDN (static, response public) → reverse proxy → cache trong process (LRU nhỏ) → Redis → buffer cache của DB. Mỗi lớp cần chiến lược invalidation và TTL. Chi tiết cache-aside và cache stampede có ở bài Caching với Redis.
- **Read replica**: replication bất đồng bộ nên có **độ trễ (lag)**. Ngay sau khi ghi mà đọc từ replica thì có thể không thấy dữ liệu vừa ghi (lỗi read-your-writes). Cách xử lý: đọc từ primary trong vài giây sau khi user ghi, hoặc với các luồng quan trọng.
- **Connection**: 20 pod × pool 10 = 200 kết nối, dễ vượt `max_connections` của Postgres. Dùng PgBouncer và tính toán pool size.
- **Backpressure ở mức hệ thống**: queue có giới hạn. Rate limit ở edge (trả `429` kèm `Retry-After`). **Load shedding**: từ chối sớm khi event loop lag hoặc queue quá dài, thay vì nhận rồi timeout. Giới hạn concurrency khi gọi downstream (ví dụ giới hạn của LLM API). Autoscale worker theo độ dài queue chứ không theo CPU.

### CAP trong một đoạn

Khi xảy ra **network partition** (các node không liên lạc được với nhau), một hệ phân tán phải chọn: hoặc **Consistency** (từ chối một số request để không trả dữ liệu sai), hoặc **Availability** (vẫn trả lời, chấp nhận dữ liệu có thể cũ). Partition là điều không tránh được, nên P không phải là lựa chọn. Thực tế, lựa chọn được đưa ra cho **từng loại dữ liệu**. Số dư, trạng thái ký hợp đồng thì cần nhất quán (ghi vào primary Postgres). Lượt xem, gợi ý, kết quả search thì chấp nhận dữ liệu cũ (cache, replica). Mở rộng PACELC thêm vế: ngay cả khi không có partition, vẫn phải đánh đổi giữa latency và consistency.

## Ví dụ

Kiến trúc tham khảo cho hệ thống phân tích hợp đồng:

```text
Browser ──► CDN / LB (L7) ──► API NestJS ×N (stateless) ──► Postgres primary ──► read replica
              │                     │   ▲                        ▲
              │ presigned upload    │   │ SSE tiến độ            │ outbox relay
              ▼                     ▼   │                        │
             S3 (PDF gốc)      Redis (BullMQ, cache, pub/sub) ──► Worker ×M (OCR, chunk, embed, gọi LLM)
```

Idempotency key với Postgres (giả định đã có `pool` là `pg.Pool` và hàm `createAnalysisJob`):

```sql
CREATE TABLE idempotency_keys (
  key          text PRIMARY KEY,
  request_hash text NOT NULL,
  status_code  int,            -- NULL = đang xử lý
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
```

```ts
import { createHash } from 'node:crypto';

export async function createAnalysis(key: string, body: unknown) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const claimed = await pool.query(
    `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING`,
    [key, hash],
  );
  if (claimed.rowCount === 0) {
    const { rows: [row] } = await pool.query('SELECT * FROM idempotency_keys WHERE key = $1', [key]);
    if (row.request_hash !== hash) return { status: 422, body: { error: 'Key đã dùng cho request khác' } };
    if (row.status_code === null) return { status: 409, body: { error: 'Request đang được xử lý' } };
    return { status: row.status_code, body: row.response }; // trả lại kết quả cũ
  }
  const job = await createAnalysisJob(body);
  await pool.query('UPDATE idempotency_keys SET status_code = 201, response = $2 WHERE key = $1', [key, job]);
  return { status: 201, body: job };
}
```

`INSERT ... ON CONFLICT DO NOTHING` là atomic. Hai request đồng thời với cùng key thì chỉ một request "giành" được key. Production cần thêm: xoá key cũ theo TTL, và xử lý key bị kẹt ở trạng thái "đang xử lý" khi process crash.

Outbox: ghi nghiệp vụ và event trong một transaction, relay lấy event bằng `SKIP LOCKED` để nhiều relay chạy song song không lấy trùng:

```sql
-- Trong use case
BEGIN;
UPDATE contracts SET status = 'analyzed' WHERE id = $1;
INSERT INTO outbox (aggregate_id, type, payload) VALUES ($1, 'ContractAnalyzed', $2);
COMMIT;

-- Relay (chạy định kỳ, trong một transaction)
SELECT id, type, payload FROM outbox
WHERE published_at IS NULL
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
-- publish từng event lên broker, rồi:
UPDATE outbox SET published_at = now() WHERE id = ANY($1);
```

Sửa lỗi 502 sau load balancer trong NestJS (`main.ts`):

```ts
const server = app.getHttpServer();
server.keepAliveTimeout = 65_000; // > idle timeout 60s của ALB
server.headersTimeout = 66_000;   // > keepAliveTimeout
```

## Lỗi thường gặp

- **Microservices từ ngày đầu** với team 5 người, lại dùng chung một DB. Kết quả là mọi chi phí của hệ phân tán nhưng chẳng có lợi ích nào.
- **Lưu upload ở disk local hoặc session trong memory.** Chạy 1 replica thì ổn, lên 2 replica thì user bị logout ngẫu nhiên và file "biến mất".
- **Chuỗi gọi sync dài A → B → C → D không có timeout.** Một service chậm làm treo cả chuỗi, rồi retry ở mọi tầng nhân traffic lên (retry storm).
- **Retry thao tác không idempotent**, ví dụ tạo job phân tích, gửi email, trừ credit. Kết quả là trùng lặp.
- **Publish event sau khi commit mà không có outbox.** Process crash giữa hai bước là mất event, hệ thống lệch dữ liệu âm thầm.
- **Đọc từ replica ngay sau khi ghi.** User vừa upload xong nhưng danh sách không thấy file.
- **Autoscale worker theo CPU** trong khi worker chủ yếu chờ LLM API (I/O-bound). CPU thấp nên không scale, queue cứ dài ra.

## Câu hỏi phỏng vấn

**1. Thiết kế hệ thống cho phép luật sư upload hợp đồng PDF (tới 300 trang) và nhận bản phân tích rủi ro.**

> Gợi ý: Client xin presigned URL rồi upload thẳng lên S3. API tạo bản ghi `analysis` kèm idempotency key, enqueue job, trả `202` cùng id. Worker: OCR/extract, chunk theo Điều/Khoản, embed, gọi LLM theo từng phần rồi tổng hợp, lưu kết quả. Tiến độ trả về qua SSE hoặc polling. Phải tính tới: giới hạn concurrency theo rate limit của LLM, retry với backoff, DLQ, outbox để phát event "đã phân tích xong", phân quyền theo tenant ở mọi truy vấn, mã hoá at-rest, audit log. Scale API theo RPS, scale worker theo độ dài queue.

**2. Monolith hay microservices? Khi nào bạn tách service?**

> Gợi ý: Mặc định modular monolith: ranh giới module rõ ràng, mỗi module sở hữu dữ liệu của mình, nên khi cần tách thì đường cắt đã có sẵn. Tách khi có lý do đo được: profile tài nguyên khác (GPU/CPU nặng), cô lập lỗi hoặc bảo mật, team độc lập cần nhịp deploy riêng. Chi phí của microservices: lỗi mạng, nhất quán dữ liệu, tracing, vận hành. Bước đệm là monolith + worker qua queue.

**3. Queue giao message at-least-once. Làm sao không xử lý trùng?**

> Gợi ý: Consumer idempotent. Lưu message id đã xử lý vào bảng có unique constraint, **trong cùng transaction** với thay đổi nghiệp vụ. Hoặc thiết kế thao tác vốn idempotent (upsert, `SET status = 'done'` thay vì `count = count + 1`). "Exactly-once" end-to-end thực chất là at-least-once cộng với idempotency.

**4. Outbox pattern giải quyết vấn đề gì? Có nhược điểm gì?**

> Gợi ý: Giải quyết dual write giữa DB và broker. Event được ghi cùng transaction nên không bao giờ "commit mà mất event". Nhược điểm: event đến trễ một chút (độ trễ của polling), có thể publish trùng (relay crash sau khi publish nhưng trước khi đánh dấu), bảng outbox cần dọn dẹp, và thứ tự chỉ đảm bảo nếu relay xử lý tuần tự theo aggregate. Thay polling bằng CDC (Debezium) thì giảm được độ trễ.

**5. LLM provider đột nhiên chậm gấp 5 lần. Hệ thống của bạn phản ứng thế nào?**

> Gợi ý: Vì job LLM chạy qua queue nên API vẫn khoẻ, chỉ queue dài ra. Worker có concurrency limit nên không bắn thêm request và không bị 429 hàng loạt. Timeout và circuit breaker để fail nhanh, có thể chuyển sang model dự phòng. Báo cho user bằng tiến độ hoặc ETA. Alert theo độ dài queue và độ trễ của job. Rate limit theo tenant để một khách hàng lớn không chiếm hết capacity. Đây là backpressure: giới hạn ở mọi tầng thay vì để hàng đợi vô hạn.

**6. Giải thích CAP và cho ví dụ trong hệ thống của bạn.**

> Gợi ý: Khi có partition thì phải chọn C hoặc A. Trạng thái hợp đồng hoặc chữ ký thì chọn C (primary DB, từ chối nếu không ghi được). Kết quả search hoặc thống kê dashboard thì chọn A (cache, replica, chấp nhận trễ vài giây). Nhắc thêm PACELC: lúc bình thường vẫn đánh đổi giữa latency và consistency, ví dụ đọc replica cho nhanh.

## Bài tập

1. Vẽ kiến trúc hiện tại của project bạn. Liệt kê mọi state đang nằm trong process (memory, disk) và đề xuất chỗ chuyển ra ngoài.
2. Viết một Interceptor NestJS dùng bảng `idempotency_keys`. Bắn 10 request đồng thời cùng key (`Promise.all` với 10 lần `fetch`) và kiểm tra chỉ có một job được tạo.
3. Implement outbox + relay với `FOR UPDATE SKIP LOCKED`. Chạy 2 relay song song, kill một relay giữa chừng, rồi kiểm tra consumer xử lý idempotent.
4. Chạy app sau một reverse proxy (nginx với keepalive tới upstream), tạo tải nhẹ trong 2 phút và so sánh tỷ lệ 502 trước và sau khi chỉnh `keepAliveTimeout`.

## Đọc thêm

- [NestJS: Modules](https://docs.nestjs.com/modules)
- [Node.js: `server.keepAliveTimeout`](https://nodejs.org/api/http.html#serverkeepalivetimeout)
- [PostgreSQL: The Locking Clause (`FOR UPDATE SKIP LOCKED`)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [PostgreSQL: Hot Standby (read replica)](https://www.postgresql.org/docs/current/hot-standby.html)
- [AWS Builders' Library: Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
- [Stripe API: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
