## Goals

- Tell **events** from **commands**, design an event envelope and have a versioning strategy.
- Understand the **dual-write problem** and solve it with a **transactional outbox**, choosing between a polling relay and CDC (Debezium).
- Write an **idempotent consumer** with a processed-messages table, handling duplicate and out-of-order events.
- Design **sagas** (choreography or orchestration) with compensations instead of distributed transactions.
- Present eventual consistency sensibly in the UI and follow one business flow across services with correlation ids and tracing.

## Concepts

### Events vs commands

| | Command | Event |
|---|---|---|
| Meaning | A request to do something: `ReserveStock` | A fact that happened: `StockReserved` |
| Tense | Imperative | Past |
| Receivers | Exactly one handler, known to the sender | 0..N subscribers, unknown to the producer |
| Can it be rejected? | Yes (out of stock, not authorized) | No, it already happened |
| Coupling | The sender depends on the receiver | The receiver depends on the publisher |

Mixing the two up is the root of many tangled designs. An event named `SendWelcomeEmail` is really a command dressed up as an event: the producer is giving orders to a specific consumer. Name it `UserRegistered` and let the email service decide how to react.

### Event design and versioning

Every event should have a consistent **envelope**, whatever the payload:

- `eventId` (UUID): the key consumers use for deduplication.
- `type` and `schemaVersion`: `order.placed`, version 1.
- `aggregateId` and `aggregateVersion`: which entity, and which version of it. Used as the Kafka key and to handle out-of-order delivery.
- `occurredAt`, `tenantId`, `correlationId`, `causationId`.

A **thin event** (`{ orderId }`, the consumer calls an API for details) keeps payloads small but creates runtime coupling and load on the source service. A **fat event** (event-carried state transfer, carrying everything consumers need) lets consumers be autonomous but makes the payload a bigger contract. Choose deliberately; don't let every event do its own thing.

Version by the rules from the Kafka for Node.js: topics, partitions, consumer groups lesson: only add optional fields. For a breaking change, publish a new event (`order.placed` v2) alongside the old one until every consumer has moved, or write an **upcaster** in the consumer that converts v1 to v2 before processing.

### The dual-write problem

A handler has to do two things: write to the DB **and** publish an event to Kafka (or a queue). The two systems can't commit together:

```text
1) COMMIT DB  →  ✗ crash  →  publish never runs       ⇒ the order exists but nobody knows (lost event)
2) publish    →  COMMIT DB ✗ constraint error         ⇒ an event about an order that doesn't exist (phantom event)
3) BEGIN → publish → COMMIT                           ⇒ the consumer reads the DB before commit and sees nothing
```

Retries or `try/catch` don't fix this, because the process can die exactly between the two steps. 2PC (XA) between Postgres and Kafka is something almost nobody uses in practice.

### Transactional outbox

Write the event into an `outbox` table **in the same transaction** as the business data. Either both commit or neither does. A **relay** process reads the outbox, publishes, and then marks rows as sent. The relay can die between "sent" and "marked", so an event may be sent again, i.e. at-least-once. Consumers **must** be idempotent.

| | Polling relay | CDC (Debezium) |
|---|---|---|
| How | Periodic `SELECT ... WHERE published_at IS NULL FOR UPDATE SKIP LOCKED` | Reads Postgres's WAL (logical replication) and pushes straight to Kafka |
| Latency | The poll interval (100ms to a few seconds) | Low, near real time |
| Infrastructure | Just your code | Kafka Connect, Debezium, a replication slot |
| DB load | Periodic queries, the table needs cleanup | Reads the log, barely affects queries |
| Risk | Several relays in parallel can reorder events | A forgotten replication slot makes the WAL grow and can fill the disk |

The Notifications and email: BullMQ, retries, the outbox pattern lesson implemented a polling outbox that pushes to BullMQ. Here the target is Kafka, but there are two ordering details to know:

- **Several relays running with `SKIP LOCKED`** take different batches and send them in parallel. Two events for the same order can reach Kafka in the wrong order. To keep per-aggregate ordering, run **one active relay** (advisory lock or leader election), or split relays by `hash(aggregate_id)`.
- **Don't use a `WHERE id > lastId` cursor.** A `bigserial` is assigned at INSERT time, not at COMMIT time. The transaction that got id 101 can commit after the one that got id 102, and a cursor already past 101 skips it forever. Marking `published_at` per row doesn't have this bug.

### Idempotent consumers

At-least-once is the default at every layer: the outbox relay, the Kafka consumer, BullMQ. A consumer must produce the same result whether it receives an event once or three times.

- A `processed_messages(consumer, event_id)` table with a primary key. `INSERT ... ON CONFLICT DO NOTHING` **in the same transaction** as the business change. `rowCount = 0` means it was already processed, so skip.
- Marking "processed" in a separate transaction **before** the main work: a crash in between loses the work. Marking it **after** in a separate transaction: a crash in between does the work twice. Only the same transaction is correct.
- "SELECT to see if it exists, then INSERT" (check-then-act) races when two consumers receive the duplicate at once (e.g. during a rebalance). Let the unique constraint decide.
- Side effects outside the DB (sending email, calling a payment gateway) can't join the transaction. Pass an **idempotency key** (`eventId`) to the provider, or split it into a stateful step (`PENDING → SENT`) as in the Payments and webhooks: idempotency, signatures, state machines lesson.
- A natural business key can replace `eventId`: `UNIQUE (order_id)` on the invoices table means each order gets one invoice however many times the event arrives.

### Ordering and out-of-order events

Kafka keeps per-partition order, but ordering can still break: retry topics, DLQ re-drives, multiple relays, or a consumer processing in parallel within a partition. Don't assume order. **Detect** it with `aggregateVersion`:

- **State-carrying events** (`order.status-changed` with the full status): apply only when `version > current version`. A stale event arriving late is ignored (last-writer-wins by version, not by arrival time).
- **Delta events** (`stock.decreased by 3`): require an exact sequence, `version = current + 1`. On a gap, retry later (the missing event will arrive) or re-read state from the source.
- Best of all, design handlers to be **commutative** where you can, e.g. a set of IDs instead of a counter.

### Sagas: choreography vs orchestration

Placing an order needs three services: Inventory reserves stock, Payment charges, Order confirms. There is no ACID transaction across services. A **saga** is a sequence of local transactions where each step has a **compensation**, a business-level undo (refund, release stock). It's not a rollback: other parties may already have seen the intermediate state.

- **Choreography**: each service listens to the others' events and reacts. `OrderPlaced → Inventory: StockReserved → Payment: PaymentFailed → Inventory: StockReleased`. No central coordinator and low coupling. Downsides: the flow is scattered across codebases, it's hard to answer "where is this order stuck", and event dependency cycles creep in.
- **Orchestration**: an **orchestrator** (a state machine persisted in the DB) sends commands `ReserveStock`, `ChargePayment` and receives replies. The flow is explicit in one place, easy to add timeouts to and to observe. Downside: the orchestrator knows about every service and risks becoming a "god service". Workflow engines like Temporal provide state persistence, retries and timers for you.
- General rules: compensations must be **idempotent and retryable** (they're not allowed to "fail permanently"). Put the hard-to-undo steps (charging real money, shipping) as late as possible. Every waiting step needs a **timeout**, because a reply may never come.
- Usually, 2 to 3 simple steps use choreography. Multi-step flows with branches and timeouts use orchestration.

### Eventual consistency in the UI

As a frontend developer you're used to stale caches in React Query. Here the lag comes from the backend:

- The API returns `202 Accepted` with `{ orderId, status: 'PENDING' }`. The UI shows a real "processing" state; don't show "success" before the saga finishes.
- **Read-your-own-writes**: return the created resource from the write side, or read from the primary DB instead of a read model that hasn't caught up.
- Push status changes over SSE or WebSocket (the Realtime: WebSocket and Server-Sent Events lesson), or poll with backoff. The client compares `version` so it never overwrites newer data with older data.
- Design UX for late failures: "Payment failed, the order was cancelled" appearing after 30 seconds is normal in an event-driven system.

### Observability: correlation ids and tracing across messages

- **`correlationId`**: the same for every event and command in one business flow (from the first HTTP request). **`causationId`**: the `eventId` of the message that directly caused this one. Together they let you rebuild the causal tree.
- Put the W3C `traceparent` in Kafka headers or job data. The producer injects, the consumer extracts and creates a child span, so the trace connects the API, the relay and the consumer. OpenTelemetry has instrumentation for kafkajs. For other clients, inject and extract with the `propagation` API.
- Keep `correlationId` in `AsyncLocalStorage` so every log line in the handler carries it automatically (the Logging, metrics and tracing lesson).
- Must-have metrics: **outbox lag** (`now() - min(created_at)` over unpublished rows), **consumer lag** per group, DLQ message count, the number of sagas stuck in one state for more than X minutes.

## Examples

**1. Schema** for the outbox, deduplication and a read model:

```sql
-- migrations/010_event_driven.sql
CREATE TABLE outbox (
  id             bigserial PRIMARY KEY,
  aggregate_type text NOT NULL,              -- 'order' → topic 'orders'
  aggregate_id   text NOT NULL,              -- Kafka key
  payload        jsonb NOT NULL,             -- the full envelope
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE processed_messages (
  consumer     text NOT NULL,
  event_id     uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- a read model in another service, updated by version
CREATE TABLE order_view (order_id text PRIMARY KEY, status text NOT NULL, version int NOT NULL);
```

**2. Writing business data and the outbox in one transaction** (with `pg`; Drizzle or Prisma look much the same):

```ts
// src/orders/place-order.ts
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export async function placeOrder(pool: Pool, tenantId: string, items: { sku: string; qty: number }[], correlationId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderId = randomUUID();
    await client.query(`INSERT INTO orders (id, tenant_id, status, version) VALUES ($1, $2, 'PENDING', 1)`, [orderId, tenantId]);
    const event = {
      eventId: randomUUID(), type: 'order.placed', schemaVersion: 1,
      aggregateId: orderId, aggregateVersion: 1, tenantId,
      occurredAt: new Date().toISOString(), correlationId, causationId: null,
      payload: { items },
    };
    await client.query(`INSERT INTO outbox (aggregate_type, aggregate_id, payload) VALUES ('order', $1, $2)`, [orderId, event]);
    await client.query('COMMIT'); // the order and the event exist together, or not at all
    return { orderId, status: 'PENDING' as const }; // the controller returns 202
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
```

**3. A polling relay to Kafka.** Run only one active instance (hold `pg_try_advisory_lock` at startup) to preserve ordering:

```ts
// src/outbox/relay.ts
import type { Pool } from 'pg';
import type { KafkaJS } from '@confluentinc/kafka-javascript';

export async function relayBatch(pool: Pool, producer: KafkaJS.Producer): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, aggregate_type, aggregate_id, payload FROM outbox
       WHERE published_at IS NULL ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED`,
    );
    const byTopic = new Map<string, KafkaJS.Message[]>();
    for (const r of rows) {
      const topic = `${r.aggregate_type}s`;
      const messages = byTopic.get(topic) ?? byTopic.set(topic, []).get(topic)!;
      messages.push({
        key: r.aggregate_id,
        value: JSON.stringify(r.payload),
        headers: { 'correlation-id': r.payload.correlationId, 'event-type': r.payload.type },
      });
    }
    for (const [topic, messages] of byTopic) await producer.send({ topic, messages }); // preserves order within a topic
    // A crash here → the batch is sent again next time → consumers must be idempotent
    if (rows.length) await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK'); // Kafka failed: rows stay unpublished, retried next time
    throw err;
  } finally {
    client.release();
  }
}
```

The outer loop calls `relayBatch` repeatedly while rows remain and sleeps 200ms when empty. Add a job that deletes rows published more than 7 days ago.

**4. An idempotent consumer that handles out-of-order delivery by version:**

```ts
// src/order-view/on-order-event.ts
import type { Pool } from 'pg';

type OrderEnvelope = { eventId: string; type: string; aggregateId: string; aggregateVersion: number; payload: { status?: string } };

export async function onOrderEvent(pool: Pool, e: OrderEnvelope) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fresh = await client.query(
      `INSERT INTO processed_messages (consumer, event_id) VALUES ('order-view', $1) ON CONFLICT DO NOTHING`,
      [e.eventId],
    );
    if (fresh.rowCount === 0) return void (await client.query('ROLLBACK')); // duplicate: skip

    const status = e.type === 'order.placed' ? 'PENDING' : (e.payload.status ?? 'UNKNOWN');
    const applied = await client.query(
      `INSERT INTO order_view (order_id, status, version) VALUES ($1, $2, $3)
       ON CONFLICT (order_id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version
       WHERE order_view.version < EXCLUDED.version`, // a stale event arriving late doesn't overwrite newer state
      [e.aggregateId, status, e.aggregateVersion],
    );
    if (applied.rowCount === 0) console.warn('stale event', e.eventId, e.aggregateVersion);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
```

**5. An orchestrator for the checkout saga.** State lives in a `sagas` table. The state transition and writing the command to the outbox happen in the **same transaction**, so we don't reintroduce the dual write:

```ts
// src/checkout/checkout-saga.ts
type State = 'STARTED' | 'STOCK_RESERVED' | 'COMPLETED' | 'COMPENSATING' | 'FAILED';
type Reply = { type: string; sagaId: string; eventId: string };
type Saga = { id: string; orderId: string; state: State };
type Tx = { transition(to: State): Promise<void>; sendCommand(type: string, data: object): Promise<void> }; // writes to the outbox

export async function onReply(saga: Saga, reply: Reply, tx: Tx) {
  const key = (step: string) => `${step}-${saga.id}`; // a stable idempotency key per step
  switch (`${saga.state}:${reply.type}`) {
    case 'STARTED:stock.reserved':
      await tx.transition('STOCK_RESERVED');
      return tx.sendCommand('payment.charge', { orderId: saga.orderId, idempotencyKey: key('charge') });
    case 'STARTED:stock.rejected':
      return tx.transition('FAILED');
    case 'STOCK_RESERVED:payment.charged':
      await tx.transition('COMPLETED');
      return tx.sendCommand('order.confirm', { orderId: saga.orderId });
    case 'STOCK_RESERVED:payment.failed':
      await tx.transition('COMPENSATING');
      return tx.sendCommand('stock.release', { orderId: saga.orderId, idempotencyKey: key('release') });
    case 'COMPENSATING:stock.released':
      return tx.transition('FAILED');
    default:
      // A duplicate reply, or one that's late for the current state: log and ignore, do NOT throw
      console.info('ignored reply', saga.state, reply.type, reply.eventId);
  }
}
// Periodic job: a saga in STOCK_RESERVED for more than 15 minutes → move to COMPENSATING and send stock.release
```

## Common mistakes

- **Writing to the DB and then `await producer.send()`** right in the request handler. Fine in a demo, loses events on deploys and crashes. Use an outbox.
- **Publishing the event inside the transaction before COMMIT.** The consumer receives the event, reads the DB and finds nothing, or receives an event about a transaction that rolled back.
- **Marking `processed_messages` outside the business transaction**, or using SELECT then INSERT instead of a unique constraint.
- **A relay that reads with an `id > lastId` cursor**, or several relays in parallel while still expecting per-aggregate ordering.
- **Applying events by arrival time** instead of by `aggregateVersion`. A late `PENDING` event overwrites `PAID`.
- **Compensations that can fail permanently**, or that aren't idempotent. The saga is stuck halfway, money taken but stock not reserved.
- **Sagas without timeouts.** The payment service dies and the order sits in `PENDING` forever.
- **Events named like commands** (`SendInvoiceEmail`), making the producer depend on the consumer.
- **Not propagating `correlationId` and `traceparent` through messages.** When an incident happens, nobody can trace where an order went.

## Interview questions

**1. What is the dual-write problem? How does the transactional outbox solve it?**

> Hint: Writing to the DB and publishing to a broker are two systems that can't commit atomically. A crash between the steps loses events or creates phantom events. The outbox writes the event into a table in the same transaction as the business data, and a relay (polling or CDC) publishes it later. The result is at-least-once, so consumers must be idempotent. Also mention preserving order (one active relay or splitting by aggregate) and cleaning up the outbox table.

**2. Compare a polling relay with CDC via Debezium.**

> Hint: Polling is simple and needs no extra infrastructure, but latency equals the poll interval, it adds query load, and ordering needs care with multiple relays. CDC reads the WAL, has low latency, costs no queries, and ships an outbox event router. In exchange you operate Kafka Connect and replication slots (a forgotten slot makes the WAL grow), and schema changes need coordination. Small team, moderate throughput: polling. Already running Kafka Connect or need low latency: CDC.

**3. How do you make a consumer idempotent? Why not just rely on the broker's exactly-once?**

> Hint: Broker exactly-once doesn't cover external side effects (DB, email, payments). Use a processed-messages table with primary key `(consumer, event_id)`, inserted in the same transaction as the business change with `ON CONFLICT DO NOTHING`. Or use a unique constraint on a business key and upserts. For external APIs, pass an idempotency key. Avoid check-then-act because it races.

**4. How do choreography and orchestration differ? When do you pick each?**

> Hint: Choreography: services react to each other's events, low coupling, but the flow is implicit and hard to observe, and dependency cycles creep in. Orchestration: a durable state machine sends commands and receives replies, the flow is explicit, timeouts, retries and observability are easy, but logic is centralized. Short, stable flows: choreography. Multi-step flows with branches that need timeouts and status reporting: orchestration (possibly with Temporal). In both, compensations must be idempotent.

**5. Events arrive out of order or duplicated. How do you design the consumer?**

> Hint: Deduplicate by `eventId`. Attach `aggregateVersion` to events. For state-carrying events, apply only when the version is greater than the stored one. For delta events, require exactly `version + 1`, and on a gap retry later or re-read from the source. Key by aggregate so Kafka keeps per-partition order, but don't treat that as an absolute guarantee (retry topics, re-drives). Prefer commutative handlers.

**6. A user clicks "Place order" in an eventually consistent system. How should the UI behave?**

> Hint: The API returns 202 with an `orderId` and status `PENDING`. The UI shows a real intermediate state and receives updates over SSE, WebSocket or polling. Read-your-own-writes for the creator. Compare versions so stale data never shows. Have a screen for late failures (payment declined after 30 seconds). Don't show "success" until the saga completes.

## Exercises

1. Implement `placeOrder` and `relayBatch` with Postgres and the Kafka setup from the previous lesson. Stop Kafka, place 10 orders, and confirm the API still returns 202 while outbox lag grows. Start Kafka again and watch the relay drain.
2. Add `process.exit(1)` between `producer.send` and `UPDATE outbox`. Run again and show that the consumer receives duplicate events but `order_view` is still correct.
3. Run two relays without the advisory lock and generate 1000 events for 10 interleaved orders. Count how often `aggregateVersion` goes backwards at the consumer. Add the advisory lock and measure again.
4. Implement the checkout saga with choreography (no orchestrator), then with an orchestrator as in example 5. Compare: to answer "which step is order X at", what does each approach require?
5. Propagate `traceparent` through Kafka headers with OpenTelemetry and view one trace going from `POST /orders` through the relay to the consumer in Jaeger.

## Further reading

- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [microservices.io: Idempotent consumer](https://microservices.io/patterns/communication-style/idempotent-consumer.html)
- [microservices.io: Saga](https://microservices.io/patterns/data/saga.html)
- [Debezium: Outbox event router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
- [Martin Fowler: What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html)
- [Temporal: Saga pattern](https://temporal.io/blog/saga-pattern-made-easy)
- [OpenTelemetry: Messaging semantic conventions](https://opentelemetry.io/docs/specs/semconv/messaging/)
