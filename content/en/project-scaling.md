## Goals

We take a shop API built with NestJS, PostgreSQL and Redis, run all of it in `docker compose`, and scale it with a strict loop: **measure → find the bottleneck → fix one thing → measure again**. By the end, the API runs as 3 instances behind nginx with PgBouncer, and you can explain why throughput does not triple.

What we do:

- Set a concrete SLO: **p95 < 200 ms, errors < 1% at 300 req/s**, under a mixed load of heavy reads, order writes and one CPU-heavy endpoint.
- Write an open-model k6 load test and record throughput, p50/p95/p99 and error rate. At the same time, watch the event loop, the DB pool, container CPU and Postgres.
- Fix five bottlenecks one by one, each with a results table: a missing index, N+1, a hot read that needs caching, pool size, and an endpoint that blocks the event loop.
- Make the app stateless: cache and rate limiting in Redis, graceful shutdown, readiness, keep-alive that matches the load balancer.
- Scale out to 3 instances behind nginx, do the connection math, add PgBouncer, then measure again and compare.

The theory lives in **Scaling and system architecture**, **Profiling, memory leaks and performance tuning**, **Advanced PostgreSQL: query plans, index design, locking**, **Caching with Redis**, **worker_threads for CPU-heavy work**, **child_process and cluster**, **Process lifecycle, graceful shutdown, health checks** and **Background jobs with BullMQ**. This lesson doesn't re-teach it; it shows how that knowledge shows up in real measurements.

> Every number in this lesson is **illustrative**, taken from one run on an 8-core/16-thread laptop. Your machine will give different numbers, sometimes very different. What matters is how to read the numbers and the trend between steps, not the absolute values.

## Architecture

```text
Before (Steps 1–8): one instance
  k6 ──► api ×1 (NestJS, 2 CPUs, pg pool) ──► postgres:17 (2 CPUs, max_connections=100)
                                        └───► redis:8

After (Steps 9–11): scaled out
  k6 ──► nginx :8080 ──┬─► api #1 (pool 20) ─┐
                       ├─► api #2 (pool 20) ─┼─► pgbouncer (transaction, 20 server conns) ──► postgres:17
                       └─► api #3 (pool 20) ─┘
                                └──────────────► redis:8 (cache, rate limit)
```

| Method | Path | Share of load | Characteristics |
|---|---|---|---|
| `GET` | `/customers/:id/orders?limit=20` | 60% | Read-heavy, each order with its items |
| `GET` | `/products/popular` | 20% | Aggregate over the last 7 days, the same for everyone |
| `POST` | `/orders` | 15% | Transaction that decrements stock; 80% of orders hit 20 best sellers |
| `GET` | `/orders/:id/receipt` | 5% | CPU-heavy (signing and rendering the receipt) |

What we measure, and where it comes from:

| Layer | Metrics | Source |
|---|---|---|
| Client | Achieved req/s, p50/p95/p99, error rate, `dropped_iterations` | k6 end-of-test summary |
| Node | ELU, event loop delay p99, pool `total`/`idle`/`waiting` | `stats` log every 5 seconds |
| Container | CPU %, RAM | `docker stats` |
| Postgres | Connections by state, `wait_event`, top queries | `pg_stat_activity`, `pg_stat_statements` |

Design decisions:

- **Use `pg` (node-postgres) directly** instead of an ORM so the SQL and the pool stay visible. With Prisma 7, `PrismaPg` accepts the same pool options (`max`, `connectionTimeoutMillis`), so every conclusion about the pool still holds.
- **Open model** (`constant-arrival-rate`): k6 sends exactly N requests per second whether the server is fast or slow, avoiding the coordinated omission discussed in the Profiling lesson.
- **Limit CPU per container** (`cpus`) so results are repeatable and the 1-versus-3-instance comparison is fairer. This is a simplified simulation, not a real cluster.
- **Fix one bottleneck at a time and measure after every change.** The next bottleneck is chosen from the measurements (top queries, pool `waiting`, event loop delay), not from a predefined list.

## Implementation

### Step 1: Infrastructure, schema and sample data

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
    build: . # minimal Dockerfile: node:24-slim, npm ci, npm run build, CMD node dist/main.js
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
                     customer_id bigint NOT NULL REFERENCES customers, -- an FK does not create an index
                     total_cents int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE order_items (order_id bigint NOT NULL REFERENCES orders ON DELETE CASCADE,
                          product_id bigint NOT NULL REFERENCES products, qty int NOT NULL,
                          price_cents int NOT NULL, PRIMARY KEY (order_id, product_id));
```

```sql
-- db/02-seed.sql — 50k customers, 5k products, 1M orders, 3M items (about a minute on first start)
INSERT INTO customers (email) SELECT 'user' || g || '@example.com' FROM generate_series(1, 50000) g;
INSERT INTO products (name, price_cents, stock)
  SELECT 'Product ' || g, 1000 + (random() * 90000)::int, 100000000 FROM generate_series(1, 5000) g;
INSERT INTO orders (customer_id, total_cents, created_at)
  SELECT 1 + (random() * 49999)::int, (random() * 500000)::int, now() - random() * interval '365 days'
  FROM generate_series(1, 1000000);
-- 3 distinct products per order, derived from the id so the primary key never collides
INSERT INTO order_items (order_id, product_id, qty, price_cents)
  SELECT o.id, 1 + (o.id * 7 + k * 1013) % 5000, 1 + k % 3, 1000 FROM orders o, generate_series(1, 3) k;
ANALYZE;
```

Stock is set very high so the load test never sells out. Data of this size is enough to expose badly written queries, yet still far smaller than real production.

### Step 2: The first version of the API

`DbModule` creates one shared `pg.Pool`. `RedisModule` is exactly the one from **URL shortener with Redis** (a `REDIS` token, one `ioredis` client).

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
      connectionTimeoutMillis: 2_000, // fail after waiting 2s for a connection instead of hanging forever
    }),
  }],
  exports: [PG_POOL],
})
export class DbModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  onApplicationShutdown() { return this.pool.end(); } // runs after the HTTP server has closed
}
```

The first version is written "to make it work" and has a few deliberate problems left in:

```ts
// src/orders/orders.service.ts (first version)
async listForCustomer(customerId: number, limit = 20) {
  const { rows: orders } = await this.pool.query(
    `SELECT id, total_cents, created_at FROM orders
      WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2`, [customerId, limit]);
  for (const o of orders) { // N+1: one extra query per order
    const { rows } = await this.pool.query(
      'SELECT product_id, qty, price_cents FROM order_items WHERE order_id = $1', [o.id]);
    o.items = rows;
  }
  return orders;
}

async receipt(id: number) {
  const order = await this.findWithItems(id);
  // Simulates CPU-heavy work (PDF rendering, signing...): about 30–40 ms of CPU, right on the event loop
  const signature = pbkdf2Sync(JSON.stringify(order), 'receipt', 100_000, 32, 'sha256').toString('hex');
  return { ...order, signature };
}
```

```sql
-- src/products/popular.sql — ProductsService runs this on every GET /products/popular request
SELECT p.id, p.name, p.price_cents, sum(oi.qty) AS sold
  FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
 WHERE o.created_at > now() - interval '7 days'
 GROUP BY p.id ORDER BY sold DESC LIMIT 20;
```

`POST /orders` runs in a transaction. For each item, sorted by `productId` so every transaction locks rows in the same order and avoids deadlocks, it runs `UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING price_cents`, then inserts `orders` and `order_items` (with `unnest`). The code matches the transaction part of **Indexes, transactions and the N+1 problem**, so it isn't repeated here.

### Step 3: SLO, k6 scenarios and the baseline

```js
// load/shop.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://api:3000';
const RATE = Number(__ENV.RATE || 300); // total req/s
const scenario = (exec, share) => ({
  executor: 'constant-arrival-rate', exec, // open model: send at this rate even if the server is slow
  rate: Math.max(1, Math.round(RATE * share)), timeUnit: '1s',
  duration: __ENV.DURATION || '2m', preAllocatedVUs: 50, maxVUs: 500,
});

export const options = {
  scenarios: {
    browse: scenario('browse', 0.6), popular: scenario('popular', 0.2),
    checkout: scenario('checkout', 0.15), receipt: scenario('receipt', 0.05),
  },
  thresholds: { http_req_duration: ['p(95)<200'], http_req_failed: ['rate<0.01'] }, // failing → exit code 99
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
};

const pick = (n) => 1 + Math.floor(Math.random() * n);
const params = (name) => ({
  headers: { 'content-type': 'application/json', 'x-api-key': `key-${pick(1000)}` },
  tags: { name }, // group URLs that contain ids into one series
});
const ok = (res, status) => check(res, { [`status ${status}`]: (r) => r.status === status });

export function browse() { ok(http.get(`${BASE}/customers/${pick(50000)}/orders?limit=20`, params('orders.list')), 200); }
export function popular() { ok(http.get(`${BASE}/products/popular`, params('products.popular')), 200); }
export function receipt() { ok(http.get(`${BASE}/orders/${pick(1000000)}/receipt`, params('orders.receipt')), 200); }
export function checkout() {
  const a = Math.random() < 0.8 ? pick(20) : pick(5000); // real data is rarely uniform
  const items = [{ productId: a, qty: 1 }, { productId: (a % 5000) + 1, qty: 2 }]; // two different products
  ok(http.post(`${BASE}/orders`, JSON.stringify({ customerId: pick(50000), items }), params('orders.create')), 201);
}
```

To know why things are slow, we need to look inside the process while the load runs. A small service logs every 5 seconds, using exactly the APIs from the Profiling lesson:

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
      const elu = performance.eventLoopUtilization(this.lastElu).utilization; // delta over the last 5s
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

Run k6 with Docker on the compose network. Do a 30-second warm-up run first (JIT, Postgres cache), then measure:

```bash
docker compose up -d --build
K6="docker run --rm --network shop_default -v $PWD/load:/load grafana/k6 run"
$K6 -e DURATION=30s /load/shop.js > /dev/null   # warm-up
$K6 -e RATE=300 /load/shop.js
# another terminal, while the load runs:
docker compose logs -f api | grep stats
docker stats --no-stream
docker compose exec postgres psql -U app -d shop -c \
  "SELECT state, wait_event_type, count(*) FROM pg_stat_activity WHERE datname = 'shop' GROUP BY 1, 2"
```

```text
# Baseline result (trimmed)
  ✗ http_req_duration 'p(95)<200'  p(95)=3.91s
  ✗ http_req_failed   'rate<0.01'  rate=7.40%
  http_req_duration..: p(50)=640ms p(95)=3.91s p(99)=6.2s max=10.4s
  http_req_failed....: 7.40%  1518 out of 20520
  http_reqs..........: 20520  171/s
  dropped_iterations.: 15480  129/s
# stats log: {"elu":0.55,"eldP99":112,"eldMax":190,"pool":{"total":10,"idle":0,"waiting":97}}
# docker stats: postgres 199% CPU (at its 2-CPU limit), api 75%
```

How to read it: k6 was asked for 300 req/s but only achieved **171 req/s**, and the large `dropped_iterations` says k6 ran out of VUs because every request was hanging, so the server saturated before 300. Most of the 7.4% errors are `timeout exceeded when trying to connect` from the pool, because 97 requests are queued for 10 connections. ELU is only 0.55, so Node isn't the main constraint, while Postgres has used both of its CPUs: **the database is the first bottleneck**. The `eldMax` of 190 ms is a separate signal that we save for Step 8.

| Configuration @ 300 req/s | Achieved | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| Baseline | 171 req/s | 640 ms | 3.9 s | 6.2 s | 7.4% |

### Step 4: The missing index

Ask Postgres where the time goes, sorted by `total_exec_time` as in the Advanced PostgreSQL lesson:

```sql
-- db/top-queries.sql
SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms, left(query, 60) AS query
  FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 5;
-- Top: SELECT id, total_cents, created_at FROM orders WHERE customer_id = $1 ...  mean 91 ms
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
# Reading: scans all 1M rows (3 processes × 333k) to get 20 rows, then sorts. ~90 ms of Postgres CPU per request.
```

Index the shape of the query: equality column first, sort column after.

```sql
-- db/migrations/001-orders-customer-idx.sql
CREATE INDEX CONCURRENTLY orders_customer_created_idx ON orders (customer_id, created_at DESC);
-- EXPLAIN afterwards: Index Scan using orders_customer_created_idx, Buffers: shared hit=23, Execution Time: 0.07 ms
```

| Configuration @ 300 req/s | Achieved | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| Baseline | 171 req/s | 640 ms | 3.9 s | 6.2 s | 7.4% |
| + index | 252 req/s | 34 ms | 1.4 s | 2.8 s | 1.9% |

p50 dropped almost 20×, but p95 still misses the SLO by far and Postgres is still at 190% CPU. Read the top queries again: the `popular` query is now first (mean 85 ms), followed by `SELECT ... FROM order_items WHERE order_id = $1` with 20× more `calls` than any other query.

### Step 5: N+1

`calls` being 20× higher is exactly the N+1 signature the Advanced PostgreSQL lesson mentioned: each list request makes 1 + 20 queries. Each query is very fast, but 21 round trips still hold a connection and burn CPU on both Node and Postgres. Fix it with one query for all items:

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
  const byOrder = new Map<string, typeof items>(); // pg returns bigint as a string, so both sides are strings
  for (const it of items) byOrder.set(it.order_id, [...(byOrder.get(it.order_id) ?? []), it]); // ~3 items/order
  return orders.map((o) => ({ ...o, items: byOrder.get(o.id) ?? [] }));
}
```

| Configuration @ 300 req/s | Achieved | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| + index | 252 req/s | 34 ms | 1.4 s | 2.8 s | 1.9% |
| + no N+1 | 268 req/s | 14 ms | 1.1 s | 2.3 s | 1.2% |

p50 is clearly better, but p95 barely moves: the remaining constraint is somewhere else. The top queries point straight at `popular`: 60 req/s × 85 ms ≈ 5 seconds of CPU per second, while Postgres only has 2 CPUs.

### Step 6: Caching the hot read in Redis

`/products/popular` is the same for everyone and being 30 seconds stale is fine, which makes it a textbook cache-aside candidate. We add TTL jitter and coalesce concurrent cache misses (single-flight), so when the key expires, 60 requests per second don't all hit Postgres at once:

```ts
// src/products/products.service.ts
private readonly inflight = new Map<string, Promise<unknown>>(); // only in-flight promises, not state

popular() {
  return this.cached('products:popular:v1', 30, () => this.queryPopular());
}

private async cached<T>(key: string, ttlSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await this.redis.get(key).catch(() => null); // Redis down counts as a miss, the API stays up
  if (hit) return JSON.parse(hit) as T;
  let p = this.inflight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = (async () => {
      const value = await load();
      const ttl = ttlSec + Math.floor(Math.random() * ttlSec * 0.1); // 0–10% jitter
      await this.redis.set(key, JSON.stringify(value), 'EX', ttl).catch(() => undefined);
      return value;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
  }
  return p;
}
```

Single-flight only coalesces requests **within one instance**. With 3 instances, at most 3 queries run at once when the key expires, which is acceptable. If the query is very expensive or you run dozens of instances, add a `SET ... NX PX` lock as in **Caching with Redis**.

| Configuration @ 300 req/s | Achieved | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| + no N+1 | 268 req/s | 14 ms | 1.1 s | 2.3 s | 1.2% |
| + cached popular | 300 req/s | 9 ms | 85 ms | 240 ms | 0% |

The SLO is met for the first time. Postgres drops to 35% CPU and pool `waiting` goes to 0. But p99 is still almost 3× p95, and the log still shows `eldP99` around 60–80 ms. Two things are left: check the pool, and find what is blocking the event loop.

### Step 7: Pool size and max_connections

The usual reflex is "bump the pool to 50 to make it faster". Instead of guessing, try it: run at 600 req/s (twice the SLO, to make differences visible) with different `PG_POOL_MAX` values.

| `PG_POOL_MAX` | p95 | p99 | Peak `waiting` | `active` connections in Postgres |
|---|---|---|---|---|
| 5 | 96 ms | 310 ms | 38 | 5 |
| 10 | 41 ms | 120 ms | 4 | 7 |
| 20 | 40 ms | 115 ms | 0 | 8 |
| 50 | 44 ms | 140 ms | 0 | 11 |

Little's law explains why you need fewer connections than you think: average busy connections = request rate × time a connection is held. After the query fixes, 600 req/s × about 1.5 queries × about 1 ms ≈ 1 busy connection on average, plus the checkout transactions that hold a connection longer. A pool of 10–20 is enough to absorb bursts. A pool of 50 is no faster: when the DB slows down, more connections only means more queries fighting for CPU and locks at the same time.

This number is also capped from above: the total connections of **all** instances must stay under `max_connections`. We redo the math in Step 10, once there are 3 instances.

### Step 8: A CPU-heavy endpoint blocking the event loop

An `eldP99` of 60–80 ms means some requests wait that long just for the event loop to get back to them, even though ELU is below 0.5. The culprit is `pbkdf2Sync` in the receipt: 15 req/s × about 35 ms is over half a second of synchronous CPU per second, and every time it runs, every other request (health checks included) has to wait. We move that work to a worker thread with Piscina, as in **worker_threads for CPU-heavy work**:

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
    maxThreads: Number(process.env.RECEIPT_THREADS ?? 1), // the container has 2 CPUs: 1 for the event loop, 1 for the worker
    maxQueue: 100,
  });

  render(order: { id: string; items: unknown[] }) {
    if (this.pool.queueSize >= 100) throw new ServiceUnavailableException('Overloaded, try again later');
    return this.pool.run(order);
  }

  onModuleDestroy() { return this.pool.destroy(); }
}
```

| Configuration @ 300 req/s | Achieved | p50 | p95 | p99 | Errors | `eldP99` |
|---|---|---|---|---|---|---|
| + cached popular | 300 req/s | 9 ms | 85 ms | 240 ms | 0% | 70 ms |
| + receipt on a worker thread | 300 req/s | 8 ms | 31 ms | 72 ms | 0% | 13 ms |

Two things to be clear about. First, a worker thread **doesn't reduce total CPU**; it only moves the heavy work off the event loop. So the container needs extra CPU for the worker (here `cpus: "2"`), and `maxThreads` should follow the CPUs given to the container, not the host's core count. Second, because we simulate with pbkdf2, the async `crypto.pbkdf2` (which runs on the libuv thread pool) would also fix it. Real heavy work such as PDF rendering or image processing in pure JS has no async version, so it needs a worker thread. If the client doesn't need the result right away (emailing the receipt), put the work on a queue as in **Background jobs with BullMQ** and return `202`.

Capacity of one instance: running with an increasing `RATE` (the script is in Try it out), the SLO holds up to about **900 req/s**. At 1200 req/s, ELU reaches 0.97 while Postgres uses only 45% CPU. Now **Node itself is the bottleneck**, and that is the point where adding instances makes sense.

### Step 9: Stateless, rate limiting and graceful shutdown

Before running several copies, list every piece of state living in the process:

| State | One instance | Many instances |
|---|---|---|
| `popular` cache | Redis (Step 6) | Unchanged, shared by all instances |
| Rate limit | Counting in RAM is fine | Redis, otherwise each instance counts separately and the real limit triples |
| Session (if any) | `express-session` MemoryStore | A Redis-backed store, or JWT |
| File uploads | Local disk | Object storage + presigned URLs (the image upload lesson) |
| Cron, periodic jobs | `setInterval` | BullMQ repeatable jobs or a lock, otherwise they run N times |
| Single-flight `inflight` | A local optimization | Unchanged; losing it never corrupts data |

Rate limiting uses `@nestjs/throttler` with Redis storage, keyed by API key instead of IP:

```ts
// src/app.module.ts (excerpt)
ThrottlerModule.forRootAsync({
  inject: [REDIS],
  useFactory: (redis: Redis) => ({
    throttlers: [{ ttl: seconds(60), limit: 600 }], // 600 requests/minute per API key, across all instances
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
    // Behind nginx, req.ip is the real client IP only when 'trust proxy' is enabled
    return req.headers['x-api-key'] ? `key:${req.headers['x-api-key']}` : `ip:${req.ip}`;
  }
}
```

Graceful shutdown and readiness follow **Process lifecycle, graceful shutdown, health checks**: on SIGTERM, readiness returns 503, responses carry `Connection: close`, the app waits a few seconds for the load balancer to stop sending requests, and only then does Nest close the HTTP server and finally the DB pool.

```ts
// src/health/lifecycle.service.ts
@Injectable()
export class Lifecycle implements BeforeApplicationShutdown {
  draining = false;
  async beforeApplicationShutdown() {
    this.draining = true;                               // /health/ready → 503
    await sleep(Number(process.env.DRAIN_MS ?? 5_000)); // keep serving while the LB catches up
  }
}
// HealthController (with @SkipThrottle()): /health/live is always 200; /health/ready throws
// ServiceUnavailableException while draining. No DB check here (see the graceful shutdown lesson).
```

```ts
// src/main.ts
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 1); // trust exactly 1 hop (nginx); 'true' lets clients forge X-Forwarded-For
  app.enableShutdownHooks();
  const lifecycle = app.get(Lifecycle);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    if (lifecycle.draining) res.setHeader('Connection', 'close'); // close keep-alive after this response
    next();
  });
  const server = await app.listen(3000);
  server.keepAliveTimeout = 65_000; // > nginx's 60s keepalive_timeout, avoids sporadic 502s
  server.headersTimeout = 66_000;   // > keepAliveTimeout
}
void bootstrap();
```

| Restarting replicas one by one under 300 req/s | Errors |
|---|---|
| No drain, no `Connection: close` | 0.8% (502s and connection resets) |
| 5-second drain and `Connection: close` | 0% |

This experiment runs after Step 10, once there are 3 instances. With a single instance, a restart always causes errors, because nobody is left to take requests while it comes back.

### Step 10: Three instances behind nginx, and PgBouncer

Do the connection math **before** adding replicas:

| Setup | Connections from the app | Real connections to Postgres | Result |
|---|---|---|---|
| 1 × pool 10, direct | 10 | 10 | Fine |
| 3 × pool 20, direct | 60 | 60 | Fine, but 60% already used |
| 3 × pool 50, direct | 150 | > 100 | `53300 sorry, too many clients already` |
| 6 × pool 20 (autoscaling, or a rolling deploy adding pods) | 120 | > 100 | Fails exactly at peak load |
| 3 × pool 20 through PgBouncer | 60 to PgBouncer | ≤ 20 | Fine; scaling further only costs client connections |

The formula for direct connections: `max instances × pool max + other connections (migrations, admin, monitoring) ≤ max_connections − superuser_reserved_connections`. "Max instances" must include autoscaling up to its ceiling and rolling updates that start new pods before stopping old ones. PgBouncer in transaction mode separates the two numbers: the app may hold as many client connections as it likes (up to `max_client_conn`), while Postgres only sees `default_pool_size`.

```yaml
# docker-compose.yml (changes from Step 1)
services:
  pgbouncer:
    image: edoburu/pgbouncer:latest # pin a specific version tag for real use
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/shop
      AUTH_TYPE: scram-sha-256 # Postgres 14+ stores passwords as SCRAM by default
      POOL_MODE: transaction
      MAX_CLIENT_CONN: "500"
      DEFAULT_POOL_SIZE: "20"
    depends_on: { postgres: { condition: service_healthy } }
  api:
    build: .
    environment: # migrations still connect straight to postgres:5432, not through PgBouncer
      { DATABASE_URL: "postgres://app:app@pgbouncer:5432/shop", REDIS_URL: "redis://redis:6379", PG_POOL_MAX: "20" }
    cpus: "2"
    deploy: { replicas: 3 } # drop `ports`: 3 copies can't all bind the same host port
    stop_grace_period: 30s  # > DRAIN_MS + the longest request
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
    zone api 64k;                      # required for 'resolve'
    resolver 127.0.0.11 valid=5s;      # Docker's internal DNS; 'resolve' is in open-source nginx since 1.27.3
    server api:3000 resolve max_fails=3 fail_timeout=10s; # the service name returns the IPs of all 3 replicas
    keepalive 64;                      # keep upstream connections open instead of a new TCP connection per request
    keepalive_timeout 60s;             # must be lower than Node's keepAliveTimeout (65s)
  }
  server {
    listen 80;
    access_log off;                    # off for load tests; turn it on in production
    location / {
      proxy_pass http://api;
      proxy_http_version 1.1;
      proxy_set_header Connection "";  # required for upstream keep-alive
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_connect_timeout 2s;        # default 'proxy_next_upstream error timeout': on connect errors try another replica
    }
  }
}
```

Open-source nginx only has **passive health checks** (`max_fails`): it stops sending to a replica after seeing errors, but it never calls `/health/ready`. A `POST` is only retried on another replica if it hasn't been sent upstream yet, so it never creates duplicate orders. Combined with the drain from Step 9, that is enough for this experiment. If you want the load balancer to actively poll readiness, use Traefik (the `loadbalancer.healthcheck.path` label) or a Kubernetes readiness probe.

In transaction mode, remember the limits from the Advanced PostgreSQL lesson: no session-level `SET`, no session-level advisory locks, no `LISTEN`. node-postgres only uses named prepared statements when you pass a `name`, so ordinary parameterized queries work fine through PgBouncer.

If the API had WebSockets, it would need the two things **Realtime chat app: Socket.IO and the Redis adapter** set up: sticky sessions in nginx (`hash $remote_addr consistent;` or cookie-based) for Socket.IO's polling transport, and the Redis adapter to deliver events to clients connected to another instance.

### Step 11: Measure again, and why it isn't 3×

| Setup | Capacity within SLO | p95 @ 600 req/s | Postgres CPU @ capacity | ELU per instance @ capacity |
|---|---|---|---|---|
| 1 instance, direct | ~900 req/s | 41 ms | 45% | 0.95 |
| 3 instances + nginx + PgBouncer | ~2000 req/s | 19 ms | 95% | 0.70 |

About 2.2×, not 3×. At 2400 req/s, Node still has headroom (ELU 0.7) but Postgres has hit its 2 CPUs: **the bottleneck has moved from Node to the database**. The concrete reasons:

- **Shared parts don't scale.** Every instance writes to the same Postgres and reads the same Redis. More API instances just push more work into them.
- **Hot rows.** 80% of orders decrement stock on 20 products. `UPDATE`s on the same row queue up for its lock, and `pg_stat_activity` shows many sessions with `wait_event_type = Lock` (`transactionid`). That part is serial no matter how many instances you run.
- **One machine.** k6 (about 1.5 cores), nginx, 3 API instances and Postgres compete for the laptop's 16 threads. A real cluster with separate machines will behave differently.
- **Extra hops.** nginx and PgBouncer each add a little latency and CPU.

Amdahl's law gives a rough view: speedup = 1 / ((1 − p) + p/N). With N = 3 and a measured speedup of 2.2, solving gives p ≈ 0.82, so about 18% of the work is in the "can't be parallelized" part. Amdahl is a simplified model for a fixed amount of work. For throughput, the Universal Scalability Law also accounts for coordination cost (locks, shared data), so each added instance brings less than the previous one and can even reduce total throughput. The practical conclusion: to go further, take load off the database rather than adding more API instances.

## Try it out

```bash
# load/find-capacity.sh — raise RATE until the SLO fails (k6 exits with code 99)
for rate in 300 600 900 1200 1600 2000 2400; do
  if docker run --rm --network shop_default -v "$PWD/load:/load" -e BASE_URL="${BASE_URL:-http://api:3000}" \
       -e RATE=$rate -e DURATION=1m grafana/k6 run --quiet /load/shop.js > /dev/null 2>&1; then
    echo "$rate req/s: pass"
  else
    echo "$rate req/s: fail"; break
  fi
done
```

```bash
docker compose up -d --build && docker compose ps api   # 3 replicas, all healthy
curl -s localhost:8080/products/popular | head -c 80
# [{"id":"3","name":"Product 3","price_cents":45120,"sold":"612"},...
BASE_URL=http://nginx ./load/find-capacity.sh
# 300 req/s: pass ... 2000 req/s: pass
# 2400 req/s: fail

# Restart replicas one by one under load: the error rate must stay at 0%
docker run --rm --network shop_default -v "$PWD/load:/load" -e BASE_URL=http://nginx -e RATE=300 grafana/k6 run /load/shop.js &
sleep 30 && docker restart -t 30 shop-api-1 && docker restart -t 30 shop-api-2

# PgBouncer keeps connections to Postgres low (20 from PgBouncer + 1 from psql)
docker compose exec postgres psql -U app -d shop -tc "SELECT count(*) FROM pg_stat_activity WHERE datname = 'shop'"
# 21
```

Read the results in the same order as in every step: **achieved** req/s versus the requested `RATE`, p95/p99 versus the SLO, the error rate, and only then the `stats` log, `docker stats` and `pg_stat_activity` to see which layer is saturated. Run each configuration at least twice. If two runs differ by more than 10–15%, don't draw conclusions yet.

## Common mistakes

- **Scaling out before fixing queries.** Three instances all running N+1 and Seq Scans just kill the database three times faster. Always find the bottleneck on a single instance first.
- **Load testing with a closed model and reporting latency.** When the server slows down the tool slows down too, and p99 looks better than reality. Use `constant-arrival-rate` and always check `dropped_iterations`.
- **Looking at throughput and ignoring the error rate.** An API that returns 500 in 2 ms looks incredibly "fast". k6 thresholds must include `http_req_failed`.
- **Changing several things between two runs**, skipping the warm-up, or comparing runs with different data. Then you can't tell which change helped.
- **Growing the pool to "fix" slowness.** Total connections exceed `max_connections` exactly during autoscaling or a rolling deploy, with error `53300`. Use Little's law and the formula from Step 10.
- **Forgetting `trust proxy` behind nginx.** Every request carries nginx's IP, and an IP-based rate limit blocks all users at once. Conversely, `trust proxy = true` lets clients forge `X-Forwarded-For` to dodge the limit.
- **Node's `keepAliveTimeout` lower than nginx's `keepalive_timeout`.** nginx sends a request on a connection Node just closed and returns sporadic 502s that are very hard to reproduce.
- **Migrations or code that rely on session state going through PgBouncer transaction mode.** The migrator's advisory lock stops working and `SET` leaks to other clients.
- **Keeping state in RAM**: a `Map` as a cache, a local rate-limit counter, `setInterval` as cron. Everything is right with one instance and silently wrong with three.

## Extensions

1. Move `GET /customers/:id/orders` to a read replica, handling read-your-writes by reading from the primary for a few seconds after a customer places an order (**Scaling and system architecture**).
2. Reduce hot-row contention: split the stock of best sellers into several "buckets", or reserve stock in Redis and write it to the DB through a queue.
3. Move receipts to BullMQ: `POST /orders/:id/receipt` returns `202`, and a separate worker scales with queue length.
4. Add Prometheus metrics for ELU, event loop delay and pool `waiting`, then configure a Kubernetes HPA on CPU or RPS for the API, based on the manifests from **Taking it to production: Docker, CI/CD, monitoring**. Redo the connection formula with `maxReplicas`.
5. Replace nginx with Traefik using an active health check on `/health/ready`, and compare the error rate when restarting replicas.
6. Run k6 on a separate machine and compare capacity with running it on the same machine, to see how many resources the load generator was eating.

## Further reading

- [k6: Open and closed models](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/)
- [k6: Constant arrival rate](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)
- [k6: Thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
- [node-postgres: Pooling](https://node-postgres.com/apis/pool)
- [PgBouncer: Configuration](https://www.pgbouncer.org/config.html)
- [nginx: ngx_http_upstream_module](https://nginx.org/en/docs/http/ngx_http_upstream_module.html)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [Piscina](https://github.com/piscinajs/piscina)
- [Wikipedia: Amdahl's law](https://en.wikipedia.org/wiki/Amdahl%27s_law)
