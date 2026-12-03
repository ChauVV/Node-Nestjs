## Goals

- Distinguish vertical from horizontal scaling, and know the condition for a Node service to scale horizontally (stateless).
- Hold a clear position: start with a **modular monolith**, and split into microservices only for specific reasons.
- Choose between sync (HTTP/gRPC) and async (queue, Kafka) communication. Ensure correctness with idempotency keys and the outbox.
- Use caching, read replicas and backpressure at the system level. Explain CAP briefly.
- Answer system design questions such as "design a contract analysis system".

## Concepts

### Vertical and horizontal scaling

| | Vertical scaling | Horizontal scaling |
|---|---|---|
| How | A bigger machine: more CPU, RAM | Add instances behind a load balancer |
| Pros | Simple, no code changes | Nearly unlimited, fault tolerant (if one instance dies the others remain) |
| Cons | Has a ceiling, gets increasingly expensive, single point of failure | The app must be stateless, and you must deal with data consistency |

With Node: one process uses only **one core** for JS. Running a single process on an 8-core machine is wasteful. You can use `cluster` (see the child_process and cluster lesson), but on Kubernetes the more common approach is **one process per container** and raising the replica count.

### Stateless: the condition for horizontal scaling

Any instance must be able to handle any request. All state must live **outside the process**:

- **Sessions**: store them in Redis, or use JWT. Don't keep them in memory.
- **File uploads**: store them in object storage (S3, GCS). The client uploads directly with a presigned URL, and the API only receives metadata. Don't write to local disk.
- **Cache**: a shared Redis. In-memory caching is only acceptable with a short TTL and data where being slightly stale doesn't matter.
- **Cron/scheduled jobs**: N replicas will run them N times. Use BullMQ repeatable jobs or a lock (see the Background jobs with BullMQ lesson).
- **WebSocket/SSE**: a client is tied to one specific instance. Broadcast events through Redis pub/sub so any instance can send to its own clients (see the Realtime lesson).

### Load balancers

- **L4** (TCP) is fast and doesn't understand HTTP. **L7** (HTTP) can route by path/header, terminate TLS and retry.
- Algorithms: round-robin, least-connections (better when request durations vary widely, for example a request calling an LLM for 30 seconds).
- The LB relies on **readiness checks** to stop sending traffic to instances that are starting up or shutting down.
- The classic Node trap: `server.keepAliveTimeout` defaults to 5s, lower than the LB's idle timeout (AWS ALB defaults to 60s). Node closes the connection first, the LB sends a request into the closed connection and returns **sporadic 502s**. Fix it by setting `keepAliveTimeout` higher than the LB's idle timeout, and `headersTimeout` higher than `keepAliveTimeout`.

### Modular monolith or microservices

Position: **start with a modular monolith**. One codebase, one deployment, but split into NestJS modules with clear boundaries: each module owns its tables, and other modules call it only through its public service or through in-process events, never JOINing across each other's tables.

| | Modular monolith | Microservices |
|---|---|---|
| Calls between modules | Function calls: fast, transactional | Network: slower, can fail, needs retries/timeouts |
| Data consistency | DB transactions | Sagas, outbox, eventual consistency |
| Deployment | One artifact | N pipelines, API versioning |
| Observability | Stack traces are enough | Distributed tracing is mandatory |
| Fits | Teams under ~20-30 people, a domain that is still changing | Multiple independent teams, very different scaling profiles |

Split out a service when there is a **specific reason**: very different resource needs (OCR/embedding workers needing CPU/GPU), a need for fault or security isolation (processing untrusted PDF files), or different teams and deploy cadences. A very effective intermediate step is **monolith + worker**: the same codebase but two entrypoints. The API receives requests, and the worker processes jobs from the queue. This gets you 80% of the benefit for 20% of the cost. The anti-pattern to avoid is the **distributed monolith**: many services that share one DB and must be deployed together.

### Sync and async communication

- **Sync (HTTP, gRPC)**: simple, with an immediate result. But it causes **temporal coupling**: if B is down, A fails too, and latency accumulates along the call chain. Timeouts, retries with exponential backoff + jitter, and circuit breakers are mandatory. gRPC (HTTP/2, protobuf) suits internal communication that needs a strict schema and low latency.
- **Async via a queue** (BullMQ, RabbitMQ, SQS): distributes work, and each message is processed by only one consumer. It absorbs traffic spikes and gives you retries and dead-letter queues.
- **Async via a log** (Kafka): events are retained for the retention period, multiple consumer groups read independently, you can **replay**, and ordering is guaranteed within each partition. Good for event sourcing, analytics, and syncing multiple systems.
- Most systems deliver messages **at-least-once**, so consumers **must be idempotent**.

### Idempotency keys

The client generates a key (a UUID) for each operation and sends it in an `Idempotency-Key` header. The server stores `(key, request hash, response)` with a unique constraint. A repeated request (from a retry, a double-click, a flaky network) gets the old response back instead of creating a new record. Queue consumers do the same with the message id.

### The outbox pattern

The **dual write** problem: `UPDATE contracts` in the DB, then `publish` to Kafka. If the process crashes between the two steps, the DB has changed but the event is lost, or vice versa. No transaction can span both the DB and the broker.

The solution: write the event to an `outbox` table **in the same transaction** as the business change. A separate relay reads the outbox, publishes, and marks the rows as sent (or use CDC such as Debezium reading the WAL). The result is at-least-once, so consumers still have to be idempotent.

### CQRS (briefly)

Separate the **write model** (normalized, with constraints, transactional) from the **read model** (denormalized, optimized for queries: materialized views, search indexes). The read model is updated via events and is therefore eventually consistent. Use it only when the shapes of read and write data differ a lot, for example writing contracts relationally but searching clauses via full-text and vector search. Don't apply it by default.

### Caching, read replicas, backpressure

- **Cache layers**: CDN (static, public responses) → reverse proxy → in-process cache (a small LRU) → Redis → the DB buffer cache. Each layer needs an invalidation strategy and a TTL. Cache-aside and cache stampede are covered in the Caching with Redis lesson.
- **Read replicas**: replication is asynchronous, so there is **lag**. Reading from a replica right after a write may not show the data just written (a read-your-writes violation). Handle it by reading from the primary for a few seconds after the user writes, or for critical flows.
- **Connections**: 20 pods × a pool of 10 = 200 connections, which easily exceeds Postgres's `max_connections`. Use PgBouncer and work out the pool size.
- **System-level backpressure**: bounded queues. Rate limit at the edge (return `429` with `Retry-After`). **Load shedding**: reject early when event loop lag or queue length is too high, instead of accepting and then timing out. Limit concurrency when calling downstream services (for example the LLM API's limits). Autoscale workers by queue length rather than CPU.

### CAP in a paragraph

When a **network partition** happens (nodes can't communicate with each other), a distributed system must choose: either **Consistency** (reject some requests so as not to return wrong data) or **Availability** (keep responding, accepting that data may be stale). Partitions are unavoidable, so P is not a choice. In practice, the choice is made **per kind of data**. Balances and contract signing status need consistency (write to the Postgres primary). View counts, recommendations and search results can tolerate stale data (cache, replicas). PACELC extends this: even when there is no partition, there is still a tradeoff between latency and consistency.

## Examples

A reference architecture for a contract analysis system:

```text
Browser ──► CDN / LB (L7) ──► API NestJS ×N (stateless) ──► Postgres primary ──► read replica
              │                     │   ▲                        ▲
              │ presigned upload    │   │ SSE progress           │ outbox relay
              ▼                     ▼   │                        │
             S3 (original PDF)     Redis (BullMQ, cache, pub/sub) ──► Worker ×M (OCR, chunk, embed, call LLM)
```

Idempotency key with Postgres (assuming a `pool` that is a `pg.Pool` and a `createAnalysisJob` function already exist):

```sql
CREATE TABLE idempotency_keys (
  key          text PRIMARY KEY,
  request_hash text NOT NULL,
  status_code  int,            -- NULL = in progress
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
    if (row.request_hash !== hash) return { status: 422, body: { error: 'Key already used for a different request' } };
    if (row.status_code === null) return { status: 409, body: { error: 'Request is already being processed' } };
    return { status: row.status_code, body: row.response }; // return the earlier result
  }
  const job = await createAnalysisJob(body);
  await pool.query('UPDATE idempotency_keys SET status_code = 201, response = $2 WHERE key = $1', [key, job]);
  return { status: 201, body: job };
}
```

`INSERT ... ON CONFLICT DO NOTHING` is atomic. With two concurrent requests using the same key, only one request "wins" the key. Production also needs: deleting old keys by TTL, and handling keys stuck in the "in progress" state when a process crashes.

Outbox: write the business change and the event in one transaction, and the relay picks up events with `SKIP LOCKED` so that multiple relays can run in parallel without taking the same rows:

```sql
-- In the use case
BEGIN;
UPDATE contracts SET status = 'analyzed' WHERE id = $1;
INSERT INTO outbox (aggregate_id, type, payload) VALUES ($1, 'ContractAnalyzed', $2);
COMMIT;

-- Relay (runs periodically, in a single transaction)
SELECT id, type, payload FROM outbox
WHERE published_at IS NULL
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
-- publish each event to the broker, then:
UPDATE outbox SET published_at = now() WHERE id = ANY($1);
```

Fixing the 502s behind a load balancer in NestJS (`main.ts`):

```ts
const server = app.getHttpServer();
server.keepAliveTimeout = 65_000; // > the ALB's 60s idle timeout
server.headersTimeout = 66_000;   // > keepAliveTimeout
```

## Common mistakes

- **Microservices from day one** with a team of 5, sharing a single DB. You get all the costs of a distributed system and none of the benefits.
- **Storing uploads on local disk or sessions in memory.** Fine with 1 replica, but with 2 replicas users get logged out randomly and files "disappear".
- **Long sync call chains A → B → C → D with no timeouts.** One slow service hangs the whole chain, and then retries at every layer multiply the traffic (a retry storm).
- **Retrying non-idempotent operations**, such as creating an analysis job, sending an email, or deducting credits. The result is duplicates.
- **Publishing an event after commit without an outbox.** If the process crashes between the two steps, the event is lost and the system silently drifts out of sync.
- **Reading from a replica right after a write.** The user has just finished an upload but the list doesn't show the file.
- **Autoscaling workers on CPU** when the workers mostly wait on the LLM API (I/O-bound). CPU stays low so nothing scales, and the queue just keeps growing.

## Interview questions

**1. Design a system that lets lawyers upload contract PDFs (up to 300 pages) and receive a risk analysis.**

> Hint: The client requests a presigned URL and uploads directly to S3. The API creates an `analysis` record with an idempotency key, enqueues a job, and returns `202` with an id. The worker: OCR/extract, chunk by Article/Clause, embed, call the LLM section by section and then synthesize, store the result. Progress is returned via SSE or polling. Things to account for: concurrency limits matching the LLM's rate limit, retries with backoff, a DLQ, an outbox to emit the "analysis complete" event, per-tenant authorization in every query, encryption at rest, audit logging. Scale the API by RPS and the workers by queue length.

**2. Monolith or microservices? When do you split out a service?**

> Hint: Default to a modular monolith: clear module boundaries, each module owning its data, so when a split is needed the seam is already there. Split for measurable reasons: a different resource profile (heavy GPU/CPU), fault or security isolation, independent teams needing their own deploy cadence. The costs of microservices: network failures, data consistency, tracing, operations. The stepping stone is monolith + worker via a queue.

**3. Queues deliver messages at-least-once. How do you avoid processing duplicates?**

> Hint: Idempotent consumers. Store the processed message id in a table with a unique constraint, **in the same transaction** as the business change. Or design operations that are inherently idempotent (upsert, `SET status = 'done'` rather than `count = count + 1`). End-to-end "exactly-once" is really at-least-once plus idempotency.

**4. What problem does the outbox pattern solve? What are its drawbacks?**

> Hint: It solves the dual write between the DB and the broker. The event is written in the same transaction, so you never get "committed but lost the event". Drawbacks: events arrive a little late (polling delay), they may be published twice (the relay crashes after publishing but before marking), the outbox table needs cleanup, and ordering is only guaranteed if the relay processes sequentially per aggregate. Replacing polling with CDC (Debezium) reduces the delay.

**5. The LLM provider suddenly becomes 5x slower. How does your system react?**

> Hint: Since LLM jobs run through a queue, the API stays healthy and only the queue grows. Workers have a concurrency limit, so they don't fire extra requests or trigger mass 429s. Timeouts and a circuit breaker to fail fast, possibly switching to a fallback model. Tell users via progress or an ETA. Alert on queue length and job latency. Rate limit per tenant so one large customer doesn't consume all capacity. This is backpressure: limits at every layer rather than an unbounded queue.

**6. Explain CAP and give an example from your system.**

> Hint: During a partition you must choose C or A. Contract status or signatures choose C (primary DB, reject if the write can't be made). Search results or dashboard statistics choose A (cache, replicas, accepting a few seconds of staleness). Also mention PACELC: even in normal operation there is a latency versus consistency tradeoff, for example reading from a replica for speed.

## Exercises

1. Draw the current architecture of your project. List all state that lives inside the process (memory, disk) and propose where to move it.
2. Write a NestJS Interceptor that uses the `idempotency_keys` table. Fire 10 concurrent requests with the same key (`Promise.all` with 10 `fetch` calls) and verify that only one job is created.
3. Implement the outbox + relay with `FOR UPDATE SKIP LOCKED`. Run 2 relays in parallel, kill one midway, then verify that the consumer processes idempotently.
4. Run the app behind a reverse proxy (nginx with keepalive to the upstream), generate light load for 2 minutes, and compare the 502 rate before and after adjusting `keepAliveTimeout`.

## Further reading

- [NestJS: Modules](https://docs.nestjs.com/modules)
- [Node.js: `server.keepAliveTimeout`](https://nodejs.org/api/http.html#serverkeepalivetimeout)
- [PostgreSQL: The Locking Clause (`FOR UPDATE SKIP LOCKED`)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [PostgreSQL: Hot Standby (read replica)](https://www.postgresql.org/docs/current/hot-standby.html)
- [AWS Builders' Library: Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)
- [Stripe API: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
