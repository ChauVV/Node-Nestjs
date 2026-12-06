## Mục tiêu

Ta lấy một API bán hàng viết bằng NestJS, PostgreSQL và Redis, chạy toàn bộ trong `docker compose`, rồi scale nó theo đúng quy trình **đo → tìm điểm nghẽn → sửa một chỗ → đo lại**. Cuối bài, API chạy 3 instance sau nginx, có PgBouncer, và bạn giải thích được vì sao throughput không tăng gấp 3.

Những gì ta làm:

- Đặt SLO cụ thể: **p95 < 200 ms, lỗi < 1% ở 300 req/s**, với tải trộn gồm đọc nhiều, ghi đơn hàng và một endpoint nặng CPU.
- Viết load test bằng k6 theo open model, ghi lại throughput, p50/p95/p99, tỷ lệ lỗi. Song song đó theo dõi event loop, pool DB, CPU của container và Postgres.
- Sửa lần lượt năm điểm nghẽn, mỗi lần kèm một bảng kết quả: thiếu index, N+1, hot read cần cache, pool size, và endpoint chặn event loop.
- Làm app stateless: cache và rate limit ở Redis, graceful shutdown, readiness, keep-alive khớp với load balancer.
- Scale ra 3 instance sau nginx, tính bài toán connection, thêm PgBouncer, rồi đo lại để so sánh.

Lý thuyết đã có ở các bài **Scale và kiến trúc hệ thống**, **Profiling, memory leak và tối ưu hiệu năng**, **PostgreSQL nâng cao: query plan, thiết kế index, lock**, **Caching với Redis**, **worker_threads cho tác vụ nặng CPU**, **child_process và cluster**, **Vòng đời process, graceful shutdown, health check** và **Background job với BullMQ**. Bài này không giảng lại, mà cho bạn thấy các kiến thức đó hiện ra thế nào trên số đo thật.

> Mọi con số trong bài là **minh hoạ**, lấy từ một lần chạy trên laptop 8 core/16 thread. Máy của bạn sẽ cho số khác, có khi khác nhiều. Thứ cần học là cách đọc số và xu hướng giữa các bước, không phải giá trị tuyệt đối.

## Kiến trúc

```text
Trước (Bước 1–8): một instance
  k6 ──► api ×1 (NestJS, 2 CPU, pg pool) ──► postgres:17 (2 CPU, max_connections=100)
                                       └───► redis:8

Sau (Bước 9–11): scale ngang
  k6 ──► nginx :8080 ──┬─► api #1 (pool 20) ─┐
                       ├─► api #2 (pool 20) ─┼─► pgbouncer (transaction, 20 server conn) ──► postgres:17
                       └─► api #3 (pool 20) ─┘
                                └──────────────► redis:8 (cache, rate limit)
```

| Method | Path | Tỷ lệ trong tải | Đặc điểm |
|---|---|---|---|
| `GET` | `/customers/:id/orders?limit=20` | 60% | Đọc nhiều, mỗi đơn kèm danh sách item |
| `GET` | `/products/popular` | 20% | Aggregate 7 ngày gần nhất, giống nhau với mọi người |
| `POST` | `/orders` | 15% | Transaction trừ tồn kho, 80% đơn rơi vào 20 sản phẩm bán chạy |
| `GET` | `/orders/:id/receipt` | 5% | Nặng CPU (ký và render hoá đơn) |

Những gì ta đo, và lấy từ đâu:

| Lớp | Chỉ số | Nguồn |
|---|---|---|
| Client | req/s đạt được, p50/p95/p99, tỷ lệ lỗi, `dropped_iterations` | Bảng tổng kết của k6 |
| Node | ELU, event loop delay p99, pool `total`/`idle`/`waiting` | Log `stats` mỗi 5 giây |
| Container | CPU %, RAM | `docker stats` |
| Postgres | Connection theo state, `wait_event`, top query | `pg_stat_activity`, `pg_stat_statements` |

Các quyết định thiết kế:

- **Dùng `pg` (node-postgres) trực tiếp** thay vì ORM để SQL và pool hiện ra rõ ràng. Với Prisma 7, `PrismaPg` nhận cùng các option của pool (`max`, `connectionTimeoutMillis`), nên mọi kết luận về pool vẫn đúng.
- **Open model** (`constant-arrival-rate`): k6 gửi đúng N request mỗi giây dù server nhanh hay chậm, tránh coordinated omission đã nói trong bài Profiling.
- **Giới hạn CPU cho từng container** (`cpus`) để kết quả lặp lại được và phép so sánh 1 với 3 instance công bằng hơn. Đây là giả lập đơn giản hoá, không phải một cụm máy thật.
- **Sửa từng điểm nghẽn một, đo lại sau mỗi thay đổi.** Điểm nghẽn tiếp theo được chọn theo số đo (top query, pool `waiting`, event loop delay), không theo một danh sách có sẵn.

## Triển khai

### Bước 1: Hạ tầng, schema và dữ liệu mẫu

```bash
npx @nestjs/cli@latest new shop-api --package-manager npm
cd shop-api
npm i @nestjs/config pg ioredis piscina @nestjs/throttler @nest-lab/throttler-storage-redis
npm i -D @types/pg
```

```yaml
# docker-compose.yml
name: shop
services:
  postgres:
    image: postgres:17
    command: ["postgres", "-c", "max_connections=100", "-c", "shared_preload_libraries=pg_stat_statements"]
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: shop }
    volumes: ["./db:/docker-entrypoint-initdb.d:ro", "pgdata:/var/lib/postgresql/data"]
    cpus: "2"
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U app -d shop"], interval: 5s, retries: 30 }
  redis: { image: "redis:8", cpus: "1" }
  api:
    build: . # Dockerfile tối giản: node:24-slim, npm ci, npm run build, CMD node dist/main.js
    environment: { DATABASE_URL: "postgres://app:app@postgres:5432/shop", REDIS_URL: "redis://redis:6379", PG_POOL_MAX: "10" }
    ports: ["3000:3000"]
    cpus: "2"
    depends_on: { postgres: { condition: service_healthy }, redis: { condition: service_started } }
volumes: { pgdata: {} }
```

```sql
-- db/01-schema.sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE TABLE customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text UNIQUE NOT NULL);
CREATE TABLE products (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL,
                       price_cents int NOT NULL, stock int NOT NULL);
CREATE TABLE orders (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                     customer_id bigint NOT NULL REFERENCES customers, -- FK không tự tạo index
                     total_cents int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE order_items (order_id bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
                          product_id bigint NOT NULL REFERENCES products, qty int NOT NULL,
                          price_cents int NOT NULL, PRIMARY KEY (order_id, product_id));
```

```sql
-- db/02-seed.sql — 50k khách, 5k sản phẩm, 1M đơn, 3M item (lần đầu chạy mất khoảng một phút)
INSERT INTO customers (email) SELECT 'user' || g || '@example.com' FROM generate_series(1, 50000) g;
INSERT INTO products (name, price_cents, stock)
  SELECT 'Sản phẩm ' || g, 1000 + (random() * 90000)::int, 100000000 FROM generate_series(1, 5000) g;
INSERT INTO orders (customer_id, total_cents, created_at)
  SELECT 1 + (random() * 49999)::int, (random() * 500000)::int, now() - random() * interval '365 days'
  FROM generate_series(1, 1000000);
-- 3 sản phẩm khác nhau cho mỗi đơn, tính từ id nên không trùng khoá chính
INSERT INTO order_items (order_id, product_id, qty, price_cents)
  SELECT o.id, 1 + (o.id * 7 + k * 1013) % 5000, 1 + k % 3, 1000 FROM orders o, generate_series(1, 3) k;
ANALYZE;
```

Tồn kho được đặt rất lớn để load test không làm hết hàng. Dữ liệu cỡ này đủ để các query viết sai lộ ra, nhưng vẫn nhỏ hơn production thật nhiều.

### Bước 2: Phiên bản đầu tiên của API

`DbModule` tạo một `pg.Pool` dùng chung. `RedisModule` giống hệt bài **Dịch vụ rút gọn link với Redis** (token `REDIS`, một client `ioredis`).

```ts
// src/db/db.module.ts
export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [{
    provide: PG_POOL,
    inject: [ConfigService],
    useFactory: (c: ConfigService) => new Pool({
      connectionString: c.getOrThrow<string>('DATABASE_URL'),
      max: Number(c.get('PG_POOL_MAX') ?? 10),
      connectionTimeoutMillis: 2_000, // chờ connection quá 2s thì báo lỗi, không treo vô hạn
    }),
  }],
  exports: [PG_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  onApplicationShutdown() { return this.pool.end(); } // chạy sau khi HTTP server đã đóng
}
```

Bản đầu tiên được viết "cho chạy được" và còn vài vấn đề cố ý để lại:

```ts
// src/orders/orders.service.ts (bản đầu)
async listForCustomer(customerId: number, limit = 20) {
  const { rows: orders } = await this.pool.query(
    `SELECT id, total_cents, created_at FROM orders
      WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2`, [customerId, limit]);
  for (const o of orders) { // N+1: thêm một query cho mỗi đơn
    const { rows } = await this.pool.query(
      'SELECT product_id, qty, price_cents FROM order_items WHERE order_id = $1', [o.id]);
    o.items = rows;
  }
  return orders;
}

async receipt(id: number) {
  const order = await this.findWithItems(id);
  // Giả lập việc nặng CPU (render PDF, ký số...): khoảng 30–40 ms CPU, chạy ngay trên event loop
  const signature = pbkdf2Sync(JSON.stringify(order), 'receipt', 100_000, 32, 'sha256').toString('hex');
  return { ...order, signature };
}
```

```sql
-- src/products/popular.sql — ProductsService chạy câu này ở mỗi request GET /products/popular
SELECT p.id, p.name, p.price_cents, sum(oi.qty) AS sold
  FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
 WHERE o.created_at > now() - interval '7 days'
 GROUP BY p.id ORDER BY sold DESC LIMIT 20;
```

`POST /orders` chạy trong một transaction. Với mỗi item, sắp theo `productId` để mọi transaction khoá dòng theo cùng thứ tự và tránh deadlock, nó chạy `UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING price_cents`, rồi insert `orders` và `order_items` (bằng `unnest`). Code giống phần transaction trong bài **Index, transaction và vấn đề N+1** nên không lặp lại ở đây.

### Bước 3: SLO, kịch bản k6 và baseline

```js
// load/shop.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://api:3000';
const RATE = Number(__ENV.RATE || 300); // tổng req/s
const scenario = (exec, share) => ({
  executor: 'constant-arrival-rate', exec, // open model: gửi đúng tốc độ này dù server chậm
  rate: Math.max(1, Math.round(RATE * share)), timeUnit: '1s',
  duration: __ENV.DURATION || '2m', preAllocatedVUs: 50, maxVUs: 500,
});

export const options = {
  scenarios: {
    browse: scenario('browse', 0.6), popular: scenario('popular', 0.2),
    checkout: scenario('checkout', 0.15), receipt: scenario('receipt', 0.05),
  },
  thresholds: { http_req_duration: ['p(95)<200'], http_req_failed: ['rate<0.01'] }, // trượt → exit code 99
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
};

const pick = (n) => 1 + Math.floor(Math.random() * n);
const params = (name) => ({
  headers: { 'content-type': 'application/json', 'x-api-key': `key-${pick(1000)}` },
  tags: { name }, // gộp các URL có id thành một nhóm
});
const ok = (res, status) => check(res, { [`status ${status}`]: (r) => r.status === status });

export function browse() { ok(http.get(`${BASE}/customers/${pick(50000)}/orders?limit=20`, params('orders.list')), 200); }
export function popular() { ok(http.get(`${BASE}/products/popular`, params('products.popular')), 200); }
export function receipt() { ok(http.get(`${BASE}/orders/${pick(1000000)}/receipt`, params('orders.receipt')), 200); }
export function checkout() {
  const a = Math.random() < 0.8 ? pick(20) : pick(5000); // dữ liệu thật hiếm khi phân bố đều
  const items = [{ productId: a, qty: 1 }, { productId: (a % 5000) + 1, qty: 2 }]; // hai sản phẩm khác nhau
  ok(http.post(`${BASE}/orders`, JSON.stringify({ customerId: pick(50000), items }), params('orders.create')), 201);
}
```

Để biết vì sao chậm, ta cần nhìn vào bên trong process trong lúc chạy tải. Một service nhỏ ghi log mỗi 5 giây, dùng đúng các API của bài Profiling:

```ts
// src/metrics/runtime-stats.service.ts
@Injectable()
export class RuntimeStats implements OnModuleInit {
  private readonly eld = monitorEventLoopDelay({ resolution: 10 });
  private lastElu = performance.eventLoopUtilization();
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onModuleInit() {
    this.eld.enable();
    setInterval(() => {
      const elu = performance.eventLoopUtilization(this.lastElu).utilization; // delta của 5s vừa qua
      this.lastElu = performance.eventLoopUtilization();
      const ms = (ns: number) => Math.round(ns / 1e6);
      new Logger('stats').log(JSON.stringify({
        elu: +elu.toFixed(2), eldP99: ms(this.eld.percentile(99)), eldMax: ms(this.eld.max),
        pool: { total: this.pool.totalCount, idle: this.pool.idleCount, waiting: this.pool.waitingCount },
      }));
      this.eld.reset();
    }, 5_000).unref();
  }
}
```

Chạy k6 bằng Docker trong cùng network với compose. Chạy một lượt 30 giây để warm-up (JIT, cache của Postgres) rồi mới đo:

```bash
docker compose up -d --build
K6="docker run --rm --network shop_default -v $PWD/load:/load grafana/k6 run"
$K6 -e DURATION=30s /load/shop.js > /dev/null   # warm-up
$K6 -e RATE=300 /load/shop.js
# terminal khác, trong lúc chạy tải:
docker compose logs -f api | grep stats
docker stats --no-stream
docker compose exec postgres psql -U app -d shop -c \
  "SELECT state, wait_event_type, count(*) FROM pg_stat_activity WHERE datname = 'shop' GROUP BY 1, 2"
```

```text
# Kết quả baseline (rút gọn)
  ✗ http_req_duration 'p(95)<200'  p(95)=3.91s
  ✗ http_req_failed   'rate<0.01'  rate=7.40%
  http_req_duration..: p(50)=640ms p(95)=3.91s p(99)=6.2s max=10.4s
  http_req_failed....: 7.40%  1518 out of 20520
  http_reqs..........: 20520  171/s
  dropped_iterations.: 15480  129/s
# log stats: {"elu":0.55,"eldP99":112,"eldMax":190,"pool":{"total":10,"idle":0,"waiting":97}}
# docker stats: postgres 199% CPU (chạm giới hạn 2 CPU), api 75%
```

Cách đọc: k6 được yêu cầu 300 req/s nhưng chỉ đạt **171 req/s**, và `dropped_iterations` lớn cho biết k6 hết VU vì request nào cũng treo lâu, tức là server đã bão hoà trước mức 300. Lỗi 7,4% phần lớn là `timeout exceeded when trying to connect` từ pool, vì 97 request đang xếp hàng chờ 10 connection. ELU chỉ 0,55 nên Node chưa phải nút thắt chính, còn Postgres đã dùng hết 2 CPU: **database là điểm nghẽn đầu tiên**. Riêng `eldMax` 190 ms là một tín hiệu khác, ta để dành cho Bước 8.

| Cấu hình @ 300 req/s | Đạt được | p50 | p95 | p99 | Lỗi |
|---|---|---|---|---|---|
| Baseline | 171 req/s | 640 ms | 3,9 s | 6,2 s | 7,4% |

### Bước 4: Index còn thiếu

Hỏi Postgres xem thời gian đi đâu, sắp theo `total_exec_time` như bài PostgreSQL nâng cao:

```sql
-- db/top-queries.sql
SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms, left(query, 60) AS query
  FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 5;
-- Đứng đầu: SELECT id, total_cents, created_at FROM orders WHERE customer_id = $1 ...  mean 91 ms
```

```text
# EXPLAIN (ANALYZE, BUFFERS) SELECT ... WHERE customer_id = 4242 ORDER BY created_at DESC LIMIT 20
Limit (actual time=88.1..91.4 rows=20 loops=1)
  -> Gather Merge (actual time=88.1..91.4 rows=20 loops=1)
       Workers Launched: 2
       -> Sort (actual time=84.2..84.2 rows=7 loops=3)
            Sort Key: created_at DESC
            Sort Method: top-N heapsort  Memory: 26kB
            -> Parallel Seq Scan on orders (actual time=0.9..84.0 rows=7 loops=3)
                 Filter: (customer_id = 4242)
                 Rows Removed by Filter: 333327
Buffers: shared hit=7353
Execution Time: 91.5 ms
# Đọc: quét cả 1M dòng (3 tiến trình × 333k) để lấy 20 dòng rồi sort. Mỗi request tốn ~90 ms CPU của Postgres.
```

Index theo đúng hình dạng query: cột so sánh bằng trước, cột sort sau.

```sql
-- db/migrations/001-orders-customer-idx.sql
CREATE INDEX CONCURRENTLY orders_customer_created_idx ON orders (customer_id, created_at DESC);
-- EXPLAIN sau đó: Index Scan using orders_customer_created_idx, Buffers: shared hit=23, Execution Time: 0.07 ms
```

| Cấu hình @ 300 req/s | Đạt được | p50 | p95 | p99 | Lỗi |
|---|---|---|---|---|---|
| Baseline | 171 req/s | 640 ms | 3,9 s | 6,2 s | 7,4% |
| + index | 252 req/s | 34 ms | 1,4 s | 2,8 s | 1,9% |

p50 giảm gần 20 lần nhưng p95 vẫn trượt SLO xa, Postgres vẫn ở 190% CPU. Đọc lại top query: giờ đứng đầu là câu `popular` (mean 85 ms), tiếp theo là `SELECT ... FROM order_items WHERE order_id = $1` với `calls` lớn gấp 20 lần mọi query khác.

### Bước 5: N+1

`calls` gấp 20 lần chính là dấu hiệu N+1 mà bài PostgreSQL nâng cao đã nhắc: mỗi request danh sách tạo 1 + 20 query. Từng query rất nhanh, nhưng 21 round trip vẫn chiếm connection và CPU của cả Node lẫn Postgres. Sửa bằng một query lấy toàn bộ item:

```ts
// src/orders/orders.service.ts
async listForCustomer(customerId: number, limit = 20) {
  const { rows: orders } = await this.pool.query(
    `SELECT id, total_cents, created_at FROM orders
      WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2`, [customerId, limit]);
  if (orders.length === 0) return [];
  const { rows: items } = await this.pool.query(
    'SELECT order_id, product_id, qty, price_cents FROM order_items WHERE order_id = ANY($1::bigint[])',
    [orders.map((o) => o.id)]);
  const byOrder = new Map<string, typeof items>(); // pg trả bigint dạng string, hai bên cùng là string
  for (const it of items) byOrder.set(it.order_id, [...(byOrder.get(it.order_id) ?? []), it]); // ~3 item/đơn
  return orders.map((o) => ({ ...o, items: byOrder.get(o.id) ?? [] }));
}
```

| Cấu hình @ 300 req/s | Đạt được | p50 | p95 | p99 | Lỗi |
|---|---|---|---|---|---|
| + index | 252 req/s | 34 ms | 1,4 s | 2,8 s | 1,9% |
| + hết N+1 | 268 req/s | 14 ms | 1,1 s | 2,3 s | 1,2% |

p50 tốt hơn rõ, nhưng p95 gần như không đổi: nút thắt còn lại nằm ở chỗ khác. Top query chỉ thẳng vào `popular`: 60 req/s × 85 ms ≈ 5 giây CPU mỗi giây, trong khi Postgres chỉ có 2 CPU.

### Bước 6: Cache hot read bằng Redis

`/products/popular` giống nhau với mọi người và cũ 30 giây cũng không sao, đúng là ứng viên cho cache-aside. Ta thêm TTL jitter và gộp các lần cache miss đồng thời (single-flight), để khi key hết hạn thì 60 request mỗi giây không cùng lao vào Postgres:

```ts
// src/products/products.service.ts
private readonly inflight = new Map<string, Promise<unknown>>(); // chỉ giữ promise đang chạy, không phải state

popular() {
  return this.cached('products:popular:v1', 30, () => this.queryPopular());
}

private async cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await this.redis.get(key).catch(() => null); // Redis lỗi thì coi như miss, không làm sập API
  if (hit) return JSON.parse(hit) as T;
  let p = this.inflight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = (async () => {
      const value = await load();
      const ttl = ttlSec + Math.floor(Math.random() * ttlSec * 0.1); // jitter 0–10%
      await this.redis.set(key, JSON.stringify(value), 'EX', ttl).catch(() => undefined);
      return value;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
  }
  return p;
}
```

Single-flight chỉ gộp request **trong một instance**. Với 3 instance thì khi key hết hạn có tối đa 3 query chạy cùng lúc, chấp nhận được. Nếu query rất đắt hoặc có hàng chục instance, dùng thêm lock `SET ... NX PX` như bài **Caching với Redis**.

| Cấu hình @ 300 req/s | Đạt được | p50 | p95 | p99 | Lỗi |
|---|---|---|---|---|---|
| + hết N+1 | 268 req/s | 14 ms | 1,1 s | 2,3 s | 1,2% |
| + cache popular | 300 req/s | 9 ms | 85 ms | 240 ms | 0% |

Lần đầu tiên đạt SLO. Postgres xuống 35% CPU, pool `waiting` về 0. Nhưng p99 vẫn gần gấp 3 lần p95, và log vẫn in `eldP99` khoảng 60–80 ms. Còn hai việc: kiểm tra pool, và tìm thứ đang chặn event loop.

### Bước 7: Pool size và max_connections

Phản xạ hay gặp là "tăng pool lên 50 cho nhanh". Thay vì đoán, hãy thử: chạy ở 600 req/s (gấp đôi SLO để thấy khác biệt) với các giá trị `PG_POOL_MAX` khác nhau.

| `PG_POOL_MAX` | p95 | p99 | `waiting` cao nhất | Connection `active` trên Postgres |
|---|---|---|---|---|
| 5 | 96 ms | 310 ms | 38 | 5 |
| 10 | 41 ms | 120 ms | 4 | 7 |
| 20 | 40 ms | 115 ms | 0 | 8 |
| 50 | 44 ms | 140 ms | 0 | 11 |

Định luật Little giải thích vì sao số connection cần dùng ít hơn bạn nghĩ: số connection bận trung bình = tốc độ request × thời gian giữ connection. Sau khi sửa query, 600 req/s × khoảng 1,5 query × khoảng 1 ms ≈ 1 connection bận trung bình, cộng thêm các transaction checkout giữ connection lâu hơn. Pool 10–20 là đủ để hấp thụ burst. Pool 50 không nhanh hơn: khi DB chậm lại, nhiều connection hơn chỉ có nghĩa là nhiều query tranh CPU và lock hơn cùng lúc.

Con số này còn bị chặn từ phía trên: tổng connection của **mọi** instance phải nằm dưới `max_connections`. Ta tính lại ở Bước 10, khi có 3 instance.

### Bước 8: Endpoint nặng CPU chặn event loop

`eldP99` 60–80 ms nghĩa là có request phải chờ chừng ấy chỉ để event loop quay lại với nó, dù ELU chưa tới 0,5. Thủ phạm là `pbkdf2Sync` trong receipt: 15 req/s × khoảng 35 ms là hơn nửa giây CPU đồng bộ mỗi giây, và mỗi lần nó chạy, mọi request khác (kể cả health check) đều phải đứng chờ. Ta chuyển phần đó sang worker thread bằng Piscina, như bài **worker_threads cho tác vụ nặng CPU**:

```ts
// src/receipts/receipt.worker.ts
import { pbkdf2Sync } from 'node:crypto';

export default function render(order: { id: string; items: unknown[] }) {
  return { ...order, signature: pbkdf2Sync(JSON.stringify(order), 'receipt', 100_000, 32, 'sha256').toString('hex') };
}
```

```ts
// src/receipts/receipts.service.ts
@Injectable()
export class ReceiptsService implements OnModuleDestroy {
  private readonly pool = new Piscina({
    filename: join(__dirname, 'receipt.worker.js'),
    maxThreads: Number(process.env.RECEIPT_THREADS ?? 1), // container có 2 CPU: 1 cho event loop, 1 cho worker
    maxQueue: 100,
  });

  render(order: { id: string; items: unknown[] }) {
    if (this.pool.queueSize >= 100) throw new ServiceUnavailableException('Đang quá tải, thử lại sau');
    return this.pool.run(order);
  }

  onModuleDestroy() { return this.pool.destroy(); }
}
```

| Cấu hình @ 300 req/s | Đạt được | p50 | p95 | p99 | Lỗi | `eldP99` |
|---|---|---|---|---|---|---|
| + cache popular | 300 req/s | 9 ms | 85 ms | 240 ms | 0% | 70 ms |
| + receipt sang worker thread | 300 req/s | 8 ms | 31 ms | 72 ms | 0% | 13 ms |

Hai điều cần nói rõ. Thứ nhất, worker thread **không làm tổng CPU nhỏ đi**, nó chỉ đưa việc nặng ra khỏi event loop. Vì vậy container cần thêm CPU cho worker (ở đây là `cpus: "2"`), và `maxThreads` nên đặt theo số CPU cấp cho container chứ không theo số core của máy host. Thứ hai, vì ta giả lập bằng pbkdf2 nên bản async `crypto.pbkdf2` (chạy trên libuv thread pool) cũng sửa được. Việc nặng thật như render PDF hay xử lý ảnh bằng JS thuần thì không có bản async nên cần worker thread. Nếu client không cần kết quả ngay (gửi hoá đơn qua email), hãy đưa việc đó vào queue như bài **Background job với BullMQ** và trả `202`.

Capacity của một instance: chạy với `RATE` tăng dần (script ở phần Chạy thử) thì SLO giữ được tới khoảng **900 req/s**. Ở 1200 req/s, ELU lên 0,97 trong khi Postgres chỉ dùng 45% CPU. Lúc này **chính Node là điểm nghẽn**, và đó mới là lúc thêm instance có ý nghĩa.

### Bước 9: Stateless, rate limit và graceful shutdown

Trước khi chạy nhiều bản, liệt kê mọi state đang nằm trong process:

| State | Một instance | Nhiều instance |
|---|---|---|
| Cache `popular` | Redis (Bước 6) | Giữ nguyên, các instance dùng chung |
| Rate limit | Đếm trong RAM là đủ | Redis, nếu không mỗi instance đếm riêng và giới hạn thật thành gấp 3 |
| Session (nếu có) | `express-session` MemoryStore | Store trên Redis, hoặc JWT |
| File upload | Disk local | Object storage + presigned URL (bài Upload và xử lý ảnh) |
| Cron, job định kỳ | `setInterval` | Repeatable job của BullMQ hoặc lock, không thì chạy N lần |
| `inflight` của single-flight | Tối ưu cục bộ | Giữ nguyên, mất đi cũng không làm sai dữ liệu |

Rate limit dùng `@nestjs/throttler` với storage trên Redis, key theo API key thay vì IP:

```ts
// src/app.module.ts (trích)
ThrottlerModule.forRootAsync({
  inject: [REDIS],
  useFactory: (redis: Redis) => ({
    throttlers: [{ ttl: seconds(60), limit: 600 }], // 600 request/phút cho mỗi API key, tính trên mọi instance
    storage: new ThrottlerStorageRedisService(redis),
  }),
}),
// providers: [{ provide: APP_GUARD, useClass: ApiKeyThrottlerGuard }]
```

```ts
// src/common/api-key-throttler.guard.ts
@Injectable()
export class ApiKeyThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    // Sau nginx, req.ip chỉ là IP thật của client khi đã bật 'trust proxy'
    return req.headers['x-api-key'] ? `key:${req.headers['x-api-key']}` : `ip:${req.ip}`;
  }
}
```

Graceful shutdown và readiness theo bài **Vòng đời process, graceful shutdown, health check**: khi nhận SIGTERM, readiness trả 503, response gắn `Connection: close`, app chờ vài giây cho load balancer ngừng gửi request, rồi Nest mới đóng HTTP server và cuối cùng là pool DB.

```ts
// src/health/lifecycle.service.ts
@Injectable()
export class Lifecycle implements BeforeApplicationShutdown {
  draining = false;
  async beforeApplicationShutdown() {
    this.draining = true;                               // /health/ready → 503
    await sleep(Number(process.env.DRAIN_MS ?? 5_000)); // vẫn phục vụ request trong lúc LB cập nhật
  }
}
// HealthController (gắn @SkipThrottle()): /health/live luôn 200; /health/ready ném
// ServiceUnavailableException khi draining. Không kiểm tra DB ở đây (xem bài graceful shutdown).
```

```ts
// src/main.ts
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 1); // tin đúng 1 hop (nginx); 'true' cho phép client tự giả X-Forwarded-For
  app.enableShutdownHooks();
  const lifecycle = app.get(Lifecycle);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    if (lifecycle.draining) res.setHeader('Connection', 'close'); // đóng keep-alive sau response này
    next();
  });
  const server = await app.listen(3000);
  server.keepAliveTimeout = 65_000; // > keepalive_timeout 60s của nginx, tránh 502 lẻ tẻ
  server.headersTimeout = 66_000;   // > keepAliveTimeout
}
void bootstrap();
```

| Restart lần lượt từng replica giữa lúc chạy 300 req/s | Lỗi |
|---|---|
| Không drain, không `Connection: close` | 0,8% (502 và connection reset) |
| Drain 5 giây và `Connection: close` | 0% |

Thí nghiệm này chạy sau Bước 10, khi đã có 3 instance. Với một instance, restart lúc nào cũng có lỗi, vì không còn ai nhận request trong lúc nó khởi động lại.

### Bước 10: Ba instance sau nginx, và PgBouncer

Bài toán connection cần tính **trước khi** tăng replica:

| Cấu hình | Connection từ app | Connection thật tới Postgres | Kết quả |
|---|---|---|---|
| 1 × pool 10, nối thẳng | 10 | 10 | Ổn |
| 3 × pool 20, nối thẳng | 60 | 60 | Ổn, nhưng đã dùng 60% |
| 3 × pool 50, nối thẳng | 150 | > 100 | `53300 sorry, too many clients already` |
| 6 × pool 20 (autoscale, hoặc rolling deploy thêm pod) | 120 | > 100 | Lỗi đúng lúc tải cao nhất |
| 3 × pool 20 qua PgBouncer | 60 tới PgBouncer | ≤ 20 | Ổn, scale tiếp chỉ tốn client connection |

Công thức khi nối thẳng: `số instance tối đa × pool max + connection khác (migration, admin, monitoring) ≤ max_connections − superuser_reserved_connections`. "Số instance tối đa" phải tính cả lúc autoscale lên trần và lúc rolling update tạo pod mới trước khi tắt pod cũ. PgBouncer ở chế độ transaction tách hai con số này ra: app giữ bao nhiêu client connection cũng được (tới `max_client_conn`), còn Postgres chỉ thấy `default_pool_size`.

```yaml
# docker-compose.yml (thay đổi so với Bước 1)
services:
  pgbouncer:
    image: edoburu/pgbouncer:latest # ghim tag phiên bản cụ thể khi dùng thật
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/shop
      AUTH_TYPE: scram-sha-256 # Postgres 14+ mặc định lưu mật khẩu dạng SCRAM
      POOL_MODE: transaction
      MAX_CLIENT_CONN: "500"
      DEFAULT_POOL_SIZE: "20"
    depends_on: { postgres: { condition: service_healthy } }
  api:
    build: .
    environment: # migration vẫn nối thẳng postgres:5432, không qua PgBouncer
      { DATABASE_URL: "postgres://app:app@pgbouncer:5432/shop", REDIS_URL: "redis://redis:6379", PG_POOL_MAX: "20" }
    cpus: "2"
    deploy: { replicas: 3 } # bỏ `ports`: 3 bản không thể cùng giữ một port của host
    stop_grace_period: 30s  # > DRAIN_MS + request dài nhất
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:3000/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 5s
    depends_on: { pgbouncer: { condition: service_started }, redis: { condition: service_started } }
  nginx:
    image: nginx:1.28
    volumes: ["./nginx/nginx.conf:/etc/nginx/nginx.conf:ro"]
    ports: ["8080:80"]
    cpus: "1"
    depends_on: { api: { condition: service_healthy } }
```

```text
# nginx/nginx.conf
events { worker_connections 4096; }
http {
  upstream api {
    zone api 64k;                      # bắt buộc khi dùng 'resolve'
    resolver 127.0.0.11 valid=5s;      # DNS nội bộ của Docker; 'resolve' có trong nginx mã nguồn mở từ 1.27.3
    server api:3000 resolve max_fails=3 fail_timeout=10s; # tên service trả về IP của cả 3 replica
    keepalive 64;                      # giữ kết nối tới upstream, không mở TCP mới cho mỗi request
    keepalive_timeout 60s;             # phải nhỏ hơn keepAliveTimeout của Node (65s)
  }
  server {
    listen 80;
    access_log off;                    # tắt khi load test; production thì bật
    location / {
      proxy_pass http://api;
      proxy_http_version 1.1;
      proxy_set_header Connection "";  # cần cho keep-alive tới upstream
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_connect_timeout 2s;        # mặc định 'proxy_next_upstream error timeout': lỗi kết nối thì thử replica khác
    }
  }
}
```

nginx mã nguồn mở chỉ có **passive health check** (`max_fails`): nó ngừng gửi tới một replica sau khi đã gặp lỗi, chứ không gọi `/health/ready`. Request `POST` chỉ được thử lại ở replica khác khi chưa được gửi tới upstream, nên không sinh đơn trùng. Kết hợp với drain ở Bước 9, như vậy là đủ cho thí nghiệm này. Nếu muốn load balancer chủ động gọi readiness, dùng Traefik (label `loadbalancer.healthcheck.path`) hoặc readiness probe của Kubernetes.

Ở transaction mode, nhớ các giới hạn đã nêu trong bài PostgreSQL nâng cao: không `SET` cấp session, không advisory lock theo session, không `LISTEN`. node-postgres chỉ dùng prepared statement có tên khi bạn truyền `name`, nên query có tham số thông thường chạy ổn qua PgBouncer.

Nếu API có WebSocket, cần thêm hai thứ mà bài **Ứng dụng chat realtime: Socket.IO, Redis adapter** đã làm: sticky session ở nginx (`hash $remote_addr consistent;` hoặc theo cookie) cho transport polling của Socket.IO, và Redis adapter để phát sự kiện tới client đang nối với instance khác.

### Bước 11: Đo lại và vì sao không gấp 3

| Cấu hình | Capacity giữ SLO | p95 @ 600 req/s | Postgres CPU @ capacity | ELU mỗi instance @ capacity |
|---|---|---|---|---|
| 1 instance, nối thẳng | ~900 req/s | 41 ms | 45% | 0,95 |
| 3 instance + nginx + PgBouncer | ~2000 req/s | 19 ms | 95% | 0,70 |

Gấp khoảng 2,2 lần, không phải 3. Ở 2400 req/s, Node vẫn còn dư (ELU 0,7) nhưng Postgres đã chạm 2 CPU: **điểm nghẽn đã chuyển từ Node sang database**. Các lý do cụ thể:

- **Phần dùng chung không scale.** Mọi instance cùng ghi vào một Postgres và cùng đọc một Redis. Thêm API chỉ đẩy nhiều việc hơn vào chúng.
- **Hot row.** 80% đơn hàng trừ tồn kho của 20 sản phẩm. Các `UPDATE` trên cùng một dòng phải xếp hàng chờ lock, và `pg_stat_activity` cho thấy nhiều session có `wait_event_type = Lock` (`transactionid`). Phần này tuần tự bất kể có bao nhiêu instance.
- **Cùng một máy.** k6 (khoảng 1,5 core), nginx, 3 instance API và Postgres tranh nhau 16 thread của laptop. Cụm thật với máy riêng sẽ cho kết quả khác.
- **Thêm hop.** nginx và PgBouncer, mỗi lớp thêm một chút latency và CPU.

Định luật Amdahl cho một cách nhìn thô: speedup = 1 / ((1 − p) + p/N). Với N = 3 và speedup đo được 2,2, giải ra p ≈ 0,82, tức khoảng 18% công việc thuộc phần "không song song được". Amdahl là mô hình đơn giản hoá cho một khối lượng việc cố định. Với throughput, Universal Scalability Law còn tính thêm chi phí phối hợp (lock, chia sẻ dữ liệu), nên mỗi instance thêm vào mang lại ít hơn instance trước, thậm chí có thể làm tổng throughput giảm. Kết luận thực tế: muốn đi tiếp, phải giảm tải cho database chứ không phải thêm API.

## Chạy thử

```bash
# load/find-capacity.sh — tăng RATE cho tới khi trượt SLO (k6 thoát với code 99)
for rate in 300 600 900 1200 1600 2000 2400; do
  if docker run --rm --network shop_default -v "$PWD/load:/load" -e BASE_URL="${BASE_URL:-http://api:3000}" \
       -e RATE=$rate -e DURATION=1m grafana/k6 run --quiet /load/shop.js > /dev/null 2>&1; then
    echo "$rate req/s: đạt"
  else
    echo "$rate req/s: trượt"; break
  fi
done
```

```bash
docker compose up -d --build && docker compose ps api   # 3 replica, trạng thái healthy
curl -s localhost:8080/products/popular | head -c 80
# [{"id":"3","name":"Sản phẩm 3","price_cents":45120,"sold":"612"},...
BASE_URL=http://nginx ./load/find-capacity.sh
# 300 req/s: đạt ... 2000 req/s: đạt
# 2400 req/s: trượt

# Restart lần lượt từng replica trong lúc có tải: tỷ lệ lỗi phải giữ 0%
docker run --rm --network shop_default -v "$PWD/load:/load" -e BASE_URL=http://nginx -e RATE=300 grafana/k6 run /load/shop.js &
sleep 30 && docker restart -t 30 shop-api-1 && docker restart -t 30 shop-api-2

# PgBouncer giữ số connection tới Postgres ở mức thấp (20 của PgBouncer + 1 của psql)
docker compose exec postgres psql -U app -d shop -tc "SELECT count(*) FROM pg_stat_activity WHERE datname = 'shop'"
# 21
```

Đọc kết quả theo đúng thứ tự như các bước trước: req/s **đạt được** so với `RATE` yêu cầu, p95/p99 so với SLO, tỷ lệ lỗi, rồi mới tới log `stats`, `docker stats` và `pg_stat_activity` để biết lớp nào đang bão hoà. Chạy mỗi cấu hình ít nhất hai lần. Nếu hai lần lệch nhau hơn 10–15% thì chưa nên rút ra kết luận.

## Lỗi thường gặp

- **Scale ra trước khi sửa query.** Ba instance cùng chạy N+1 và Seq Scan chỉ làm database chết nhanh gấp ba. Luôn tìm điểm nghẽn trên một instance trước.
- **Load test theo closed model rồi báo latency.** Server chậm thì tool cũng gửi chậm lại, p99 trông đẹp hơn thực tế. Dùng `constant-arrival-rate` và luôn nhìn `dropped_iterations`.
- **Chỉ nhìn throughput, quên tỷ lệ lỗi.** Một API trả 500 trong 2 ms trông "nhanh" vô cùng. Threshold của k6 phải có cả `http_req_failed`.
- **Đổi nhiều thứ cùng lúc giữa hai lần đo**, không warm-up, hoặc so hai lần chạy với dữ liệu khác nhau. Khi đó không biết thay đổi nào có tác dụng.
- **Tăng pool để "sửa" chậm.** Tổng connection vượt `max_connections` đúng lúc autoscale hoặc rolling deploy, kèm lỗi `53300`. Hãy tính bằng định luật Little và công thức ở Bước 10.
- **Quên `trust proxy` sau nginx.** Mọi request mang IP của nginx, rate limit theo IP chặn tất cả người dùng cùng lúc. Ngược lại, `trust proxy = true` cho phép client tự giả `X-Forwarded-For` để né giới hạn.
- **`keepAliveTimeout` của Node nhỏ hơn `keepalive_timeout` của nginx.** nginx gửi request vào kết nối mà Node vừa đóng, trả về 502 lẻ tẻ rất khó tái hiện.
- **Migration hoặc code dùng state cấp session đi qua PgBouncer transaction mode.** Advisory lock của migrator mất tác dụng, `SET` rò sang client khác.
- **Giữ state trong RAM**: `Map` làm cache, rate limit đếm cục bộ, `setInterval` làm cron. Mọi thứ đúng với một instance và sai âm thầm khi có ba.

## Mở rộng

1. Chuyển `GET /customers/:id/orders` sang read replica, xử lý read-your-writes bằng cách đọc từ primary trong vài giây sau khi khách vừa đặt đơn (bài **Scale và kiến trúc hệ thống**).
2. Giảm tranh chấp hot row: chia tồn kho của sản phẩm bán chạy thành nhiều "bucket", hoặc giữ chỗ tồn kho trong Redis rồi ghi xuống DB qua queue.
3. Đưa receipt sang BullMQ: `POST /orders/:id/receipt` trả `202`, một worker riêng scale theo độ dài queue.
4. Thêm metric Prometheus cho ELU, event loop delay và pool `waiting`, rồi cấu hình Kubernetes HPA theo CPU hoặc RPS cho API, dựa trên manifest của bài **Đưa hệ thống lên production: Docker, CI/CD, giám sát**. Nhớ tính lại công thức connection với `maxReplicas`.
5. Thay nginx bằng Traefik với active health check trên `/health/ready`, rồi so sánh tỷ lệ lỗi khi restart replica.
6. Chạy k6 trên một máy riêng và so sánh capacity với khi chạy cùng máy, để thấy tool tạo tải đã "ăn" bao nhiêu tài nguyên.

## Đọc thêm

- [k6: Open and closed models](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/)
- [k6: Constant arrival rate](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)
- [k6: Thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
- [node-postgres: Pooling](https://node-postgres.com/apis/pool)
- [PgBouncer: Configuration](https://www.pgbouncer.org/config.html)
- [nginx: ngx_http_upstream_module](https://nginx.org/en/docs/http/ngx_http_upstream_module.html)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [Piscina](https://github.com/piscinajs/piscina)
- [Wikipedia: Amdahl's law](https://en.wikipedia.org/wiki/Amdahl%27s_law)
