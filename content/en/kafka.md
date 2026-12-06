## Goals

- Understand Kafka as a **distributed log**, not a job queue: topics, partitions, offsets, retention and replay.
- Choose the right **key** to keep per-entity ordering, and understand why ordering is only guaranteed **within a partition**.
- Configure durability: replication factor, `min.insync.replicas`, `acks=all`, the idempotent producer.
- Write a correct **at-least-once** consumer: commit after processing, bounded retries, push broken messages to a DLQ, never let a partition get stuck.
- Choose a Node client (KafkaJS vs `@confluentinc/kafka-javascript`) and choose between Kafka, BullMQ and Redis Streams.

## Concepts

### Kafka is a log, not a queue

In BullMQ (the Background jobs with BullMQ lesson), a job is **taken off** the queue and leaves the flow once processed. Kafka is fundamentally different: each topic is an **append-only log**. Messages are written to the end of the log and **stay** there until the retention period ends (say 7 days) or a size limit is exceeded, regardless of whether anyone has read them.

Consumers don't "delete" messages. Each consumer group only remembers **how far it has read** (the offset). Consequences:

- Many independent systems (billing, search indexing, analytics) read the same event stream without affecting each other.
- **Replay**: rewind the offset to reprocess after fixing a bug, or to build a new service from historical data.
- The broker doesn't track per-message state, so throughput is very high. The trade-off: no per-message retries, delays or priorities like BullMQ.

```text
topic "orders", partition 0:  [0][1][2][3][4][5][6] ← the producer appends to the end
                                        ▲        ▲
                       group "billing" ─┘        └─ group "search-indexer"
              (committed offset 3, reads 3 next)    (read up to 6, reads faster)
```

### Topics, partitions, offsets

- A **topic** is a named stream of events (`orders`, `payments`). Each topic is split into N **partitions**. Each partition is its own log, living on one leader broker.
- An **offset** is a message's sequence number **within a partition**. Offsets in partition 0 and partition 1 are unrelated. There is no "topic-wide order".
- The partition is the **unit of parallelism**: a consumer group can process at most as many partitions in parallel as there are partitions.
- The partition count **can only grow, never shrink**. Adding partitions changes the key → partition mapping (see below), so pick a generous number up front (e.g. 12 or 24 for an important topic) instead of growing it gradually.

### Keys and ordering

The producer sends messages with a **key** (usually an entity ID: `orderId`, `tenantId`). The default partitioner hashes the key (murmur2) modulo the partition count. The same key always lands in the same partition, so the events of **the same order** are read in the order `placed → paid → shipped`.

- **No key**: messages are spread across partitions. Good throughput, but no ordering between related messages.
- **A key that is too coarse** (e.g. `tenantId` when one tenant produces 80% of the traffic) creates a **hot partition**: one consumer is overloaded while the others sit idle.
- **Ordering is only correct if the producer sends in the correct order.** If two API instances both send events for one order, Kafka only preserves the order **in which they reached the broker**, not the business order. To be sure, put a `version` in the payload (the Event-driven architecture: outbox, idempotent consumers, sagas lesson).

### Replication, ISR and acks

Each partition has `replication.factor` copies (usually 3 in production) on different brokers: one leader accepts writes, followers replicate. The replicas that are caught up with the leader are the **ISR** (in-sync replicas).

| `acks` | The producer waits for | Risk |
|---|---|---|
| `0` | Nothing | Messages are lost without you ever knowing |
| `1` | The leader to write | If the leader dies before followers replicate, the message is lost |
| `all` (`-1`) | All ISR to write | Safest, slightly higher latency |

`acks=all` only means something together with `min.insync.replicas=2` (set on the topic or broker). If the ISR shrinks to 1, the broker **rejects writes** instead of silently accepting the risk. Add the **idempotent producer** (`idempotent: true`): the broker drops duplicates when the producer retries after a network timeout, so retries don't create double messages.

### Consumer groups and rebalancing

- Within a **consumer group**, each partition is assigned to **exactly one** consumer. 6 partitions and 3 consumers means 2 partitions each. With 8 consumers, 2 of them sit idle.
- **Different groups read independently**: each group gets every message. This is how Kafka does pub/sub.
- A **rebalance** happens when a consumer joins or leaves the group, during deploys, or when a consumer is considered dead. With the old (eager) protocol, the whole group stops while partitions are reassigned. The `cooperativeSticky` assignor only moves the partitions that need to move. Kafka 4.0 has a new broker-coordinated consumer group protocol (KIP-848) that greatly reduces pauses, but the client must support it.
- A consumer is considered dead when it sends no heartbeat within `session.timeout.ms`, or when it **takes too long** between two polls (exceeding `max.poll.interval.ms`). Its partitions go to another consumer, which rereads from the committed offset, so the message is processed **twice**. Don't call an LLM for 3 minutes inside a Kafka handler. Move long work to a queue.

### Committing offsets and at-least-once

Committing an offset tells Kafka "this group has finished up to here". The committed offset is **the offset of the next message to read**, i.e. `message.offset + 1`.

- **Commit after processing**: a crash midway means the message is read again. This is **at-least-once**, the correct default.
- **Commit before processing**: a crash means the message is skipped. This is **at-most-once**, acceptable only for metrics or logs.
- Kafka's **exactly-once** (transactions + `isolation.level=read_committed`) only covers read-from-Kafka, write-to-Kafka flows. Once the handler writes to Postgres or calls an external API, you're back to at-least-once and must make the consumer **idempotent** (a processed-messages table, upserts on a business key).
- Auto-commit periodically commits messages whose handler has finished. It's still at-least-once, but on a rebalance whatever wasn't committed yet gets processed again. For explicit control, turn auto-commit off and commit manually.

### Retries, retry topics and DLQs

Kafka has **no** per-message ack or retry. If the handler throws, the client seeks back to that offset and reads it again, forever. One broken message (a poison pill) **blocks the whole partition** behind it, and lag grows without end.

The common pattern:

1. Classify errors. Transient errors (DB timeout, 503) get a few retries inside the handler with short backoff.
2. Once attempts run out, or for permanent errors (a payload with the wrong schema): publish the message to `orders.dlq` with headers `x-original-topic`, `x-original-partition`, `x-original-offset`, `x-error`, then **commit** so the partition moves on.
3. For slow retries (minutes), use a retry topic (`orders.retry.5m`) with its own consumer that waits until the message is due. Trade-off: a message that detours through another topic **loses ordering** relative to later messages with the same key.
4. Have a tool to re-drive from the DLQ back to the original topic, and alert when the DLQ receives new messages.

### Schema evolution

Kafka only sees bytes. The payload is a **contract** between teams, and producers and consumers are deployed at different times.

- A **Schema Registry** (Confluent, Apicurio) stores schemas as Avro, Protobuf or JSON Schema. Messages carry a schema ID. The registry checks **compatibility** when a new version is registered: `BACKWARD` (new consumers can read old data, so upgrade consumers first), `FORWARD`, `FULL`.
- Safe rules: add fields that are **optional** or have defaults. Don't rename, don't change types, don't remove required fields. For a breaking change, create a new event (`order.placed.v2`) or a new topic and run both in parallel for a while.
- Without a registry, at least define schemas with Zod in a shared package (the End-to-end type-safe APIs: Zod, OpenAPI and contracts lesson), validate in the consumer, and include a `schemaVersion` field.

### Node clients: KafkaJS or `@confluentinc/kafka-javascript`

- **KafkaJS**: pure JavaScript, a pleasant API, very popular, and the library NestJS uses underneath. But the project is essentially **no longer maintained** (very few commits or releases since around 2023, and it is looking for maintainers). Existing KafkaJS code keeps working, but don't pick it for a new project without thinking about it.
- **`@confluentinc/kafka-javascript`**: Confluent's official client, built on librdkafka (C), supported and kept up to date with new Kafka features. It offers a **KafkaJS-compatible** API (`KafkaJS.Kafka`, with config wrapped in a `kafkaJS: {...}` block), so migrating is fairly light. Trade-off: it's a native addon, so check your Docker image (Alpine/musl) and build platform.
- When reviewing AI-generated code, watch for a mix of the two APIs: some options live elsewhere (`fromBeginning` and `autoCommit` go on the consumer constructor, `acks` on the producer constructor).

### Kafka, BullMQ or Redis Streams

| Criterion | Kafka | BullMQ | Redis Streams |
|---|---|---|---|
| Model | Durable log, many groups read independently | Task queue: jobs are taken and processed | A log inside Redis, with consumer groups |
| Replay | Yes, within retention | No | Yes, bounded by RAM (`MAXLEN`) |
| Per-job retry, delay, priority | Build it yourself (retry topics, DLQ) | Built in | Build it yourself (`XPENDING`, `XCLAIM`) |
| Ordering | Per partition (key) | Not guaranteed with concurrency | Per stream |
| Operations | Heavier (or use managed: Confluent Cloud, MSK) | Just Redis | Just Redis |
| Use when | Event streaming across services, audit logs, CDC, high throughput | Background work in a Node system: email, OCR, LLM | Lightweight event streams when you already have Redis |

The two often **go together**: business events flow through Kafka, and any consumer with long-running work (sending email, calling an LLM) pushes it on to BullMQ.

## Examples

**1. Local Kafka with Docker Compose (KRaft, no ZooKeeper).** Kafka 4.x removed ZooKeeper entirely. One node acts as both broker and controller:

```yaml
# docker-compose.yml
services:
  kafka:
    image: apache/kafka:4.1.0
    ports:
      - '9092:9092'
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://:9092,CONTROLLER://:9093
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://localhost:9092 # the address clients reconnect to
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1 # a single broker; 3 in production
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false' # create topics deliberately; a typo shouldn't create a topic
```

```bash
# create a topic with 6 partitions, and a DLQ topic
docker compose up -d
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic orders --partitions 6 --replication-factor 1
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic orders.dlq --partitions 1 --replication-factor 1
# inspect the group's lag after running the consumer
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group billing
```

**2. Producer** (`npm i @confluentinc/kafka-javascript zod`):

```ts
// src/kafka/producer.ts
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'node:crypto';

const kafka = new KafkaJS.Kafka({ kafkaJS: { clientId: 'orders-api', brokers: ['localhost:9092'] } });

// acks=all + idempotent: retries after network errors don't create duplicates
export const producer = kafka.producer({ kafkaJS: { acks: -1, idempotent: true } });

export type OrderEvent =
  | { type: 'order.placed'; orderId: string; tenantId: string; total: number; version: number }
  | { type: 'order.cancelled'; orderId: string; tenantId: string; version: number };

export async function publishOrderEvent(event: OrderEvent, correlationId: string) {
  await producer.send({
    topic: 'orders',
    messages: [
      {
        key: event.orderId, // same order → same partition → ordering preserved
        value: JSON.stringify({ ...event, eventId: randomUUID(), occurredAt: new Date().toISOString() }),
        headers: { 'correlation-id': correlationId, 'schema-version': '1' },
      },
    ],
  });
}

// await producer.connect() once at startup; await producer.disconnect() on shutdown
```

**3. An at-least-once consumer with manual commits, retries and a DLQ:**

```ts
// src/kafka/billing-consumer.ts
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { z } from 'zod';

const OrderEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('order.placed'), eventId: z.string(), orderId: z.string(), tenantId: z.string(), total: z.number(), version: z.number() }),
  z.object({ type: z.literal('order.cancelled'), eventId: z.string(), orderId: z.string(), tenantId: z.string(), version: z.number() }),
]);
type OrderEvent = z.infer<typeof OrderEvent>;

class PermanentError extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const kafka = new KafkaJS.Kafka({ kafkaJS: { clientId: 'billing', brokers: ['localhost:9092'] } });
const consumer = kafka.consumer({
  kafkaJS: { groupId: 'billing', fromBeginning: true, autoCommit: false }, // manual commits
});
const dlqProducer = kafka.producer({ kafkaJS: { acks: -1 } });

async function handle(event: OrderEvent) {
  // Idempotent: INSERT ... ON CONFLICT (event_id) DO NOTHING in the same transaction as the business write
  console.log('billing', event.type, event.orderId);
}

async function processWithRetry(raw: string) {
  const parsed = OrderEvent.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new PermanentError(`schema: ${parsed.error.message}`); // retrying is pointless
  for (let attempt = 1; ; attempt++) {
    try {
      return await handle(parsed.data);
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(200 * 2 ** attempt); // short backoff; waiting long risks exceeding max.poll.interval
    }
  }
}

await Promise.all([consumer.connect(), dlqProducer.connect()]);
await consumer.subscribe({ topics: ['orders'] });

await consumer.run({
  eachMessage: async ({ topic, partition, message }) => {
    try {
      await processWithRetry(message.value?.toString() ?? '');
    } catch (err) {
      // Out of attempts or a permanent error: send to the DLQ instead of blocking the partition
      await dlqProducer.send({
        topic: 'orders.dlq',
        messages: [{
          key: message.key,
          value: message.value,
          headers: {
            ...message.headers,
            'x-original-topic': topic,
            'x-original-partition': String(partition),
            'x-original-offset': message.offset,
            'x-error': String(err instanceof Error ? err.message : err).slice(0, 500),
          },
        }],
      });
    }
    // Commit the NEXT offset, only after processing finished or the DLQ write succeeded
    await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
  },
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await consumer.disconnect(); // leave the group cleanly → faster rebalance
    await dlqProducer.disconnect();
    process.exit(0);
  });
}
```

Run two consumer instances at once and watch the logs: each gets its own set of partitions. Stop one and the other takes everything after the rebalance. Send a message with JSON that fails the schema: it goes to `orders.dlq` and the messages behind it keep flowing.

**4. The NestJS Kafka transport** (`@nestjs/microservices`, which uses `kafkajs` underneath):

```ts
// src/main.ts (hybrid app: HTTP + a Kafka consumer)
const app = await NestFactory.create(AppModule);
app.connectMicroservice<MicroserviceOptions>({
  transport: Transport.KAFKA,
  options: {
    client: { clientId: 'billing', brokers: ['localhost:9092'] },
    consumer: { groupId: 'billing' }, // Nest appends a suffix; the real groupId is "billing-server"
  },
});
await app.startAllMicroservices();
await app.listen(3000);

// src/billing/billing.controller.ts
@Controller()
export class BillingController {
  @EventPattern('orders')
  async onOrder(@Payload() event: OrderEvent, @Ctx() ctx: KafkaContext) {
    const { offset } = ctx.getMessage();
    // Throwing here → the message is read again; you still need idempotency and a DLQ as in example 3
  }
}
```

Nest's transport is convenient for simple requests and events between Nest services (the Microservices: transports, message patterns, hybrid apps lesson). When you need control over commits, DLQs or a different client, write your own consumer as in example 3 and wrap it in a provider with `onModuleInit`/`onModuleDestroy`.

## Common mistakes

- **Treating Kafka like a queue with retries.** When the handler throws, the client rereads that exact message forever, the partition is stuck and lag grows. You need bounded retries and a DLQ.
- **Committing before processing**, or committing `message.offset` instead of `offset + 1`. The first loses messages on a crash; the second reprocesses the last message after every restart.
- **No key** on events that need ordering. `order.cancelled` can be processed before `order.placed`.
- **Long work inside `eachMessage`** (calling an LLM, sending 1000 emails). Exceeding `max.poll.interval.ms` triggers a rebalance and duplicate processing. Long work belongs in BullMQ.
- **More consumers than partitions** in the hope of scaling. The extra consumers just sit idle. More parallelism needs more partitions.
- **`acks=1` or replication factor 1 in production.** One dead broker means lost data.
- **A breaking schema change** (renaming a field, changing a type) with the producer deployed first. Old consumers crash or silently read `undefined`.
- **Adding partitions to a keyed topic in use.** Keys map to different partitions, and ordering between old and new events of the same entity breaks during the transition.
- **Believing Kafka's exactly-once covers DB writes.** It doesn't. Consumers still have to be idempotent.

## Interview questions

**1. How does Kafka differ from a message queue like RabbitMQ or BullMQ?**

> Hint: Kafka is a durable, append-only log. Messages stay for the retention period, consumer groups track their own offsets, many groups read independently and can replay. A queue removes messages, acks each one, and has retries, delays, priorities, routing. Kafka shines at throughput, fan-out to many systems, and keeping history. In exchange, you build retries and DLQs yourself, and ordering only exists within a partition.

**2. How do you guarantee that events for the same order are processed in order?**

> Hint: Use `orderId` as the key so every event lands in the same partition. Each partition has only one consumer in the group, and processing within that partition is sequential. The producer must send in order (a single source, e.g. an outbox relay reading in order). Put a `version` in the payload so the consumer can skip stale events. Note that retry topics break ordering, and adding partitions changes the key mapping.

**3. What do at-least-once, at-most-once and exactly-once mean in Kafka? Which do you choose?**

> Hint: It's about the order of committing the offset versus processing. Commit after is at-least-once, commit before is at-most-once. Exactly-once uses the idempotent producer plus transactions for read-from-Kafka, write-to-Kafka flows. With external side effects (DB, email, payment), choose at-least-once and make the consumer idempotent via an `eventId` with a unique constraint or a processed-messages table.

**4. What is a rebalance, when does it happen, and what problems does it cause?**

> Hint: A rebalance reassigns partitions among the group's consumers when a consumer joins, leaves, crashes, or exceeds `max.poll.interval.ms`. The eager protocol stops the whole group. Uncommitted messages get reprocessed by the new owner. Mitigate with the cooperative-sticky assignor or the new KIP-848 protocol, short handlers, frequent commits, graceful shutdown (`disconnect` to leave the group proactively), and static membership during deploys.

**5. One message keeps crashing the consumer. How do you handle it?**

> Hint: It's a poison pill. Classify the error: validation or schema errors are permanent, so send it straight to the DLQ with metadata (topic, partition, offset, error) and commit. For transient errors, retry with bounded backoff, then DLQ. Alert on consumer lag and on DLQ arrivals. Have a re-drive tool for after the fix. If strict per-key ordering matters, you might pause the partition and page someone instead of skipping.

**6. When do you pick Kafka over BullMQ, and vice versa?**

> Hint: Kafka for business events shared across services or teams, when you need replay, audit, CDC, high throughput, many independent consumers. BullMQ for background tasks in a Node system: retries, delays, priorities, rate limits, per-job progress tracking. They're often combined: a Kafka consumer receives the event and enqueues a BullMQ job for the long-running part. Also weigh the cost of operating Kafka (or use a managed service).

## Exercises

1. Start Kafka with the compose file above and create the `orders` topic with 6 partitions. Send 20 events across 4 different `orderId`s and print `partition` and `offset` in the consumer to see that the same key always lands in the same partition.
2. Run 3 consumer instances in the `billing` group, then stop one. Use `kafka-consumer-groups.sh --describe` to see partition assignment and lag before and after the rebalance.
3. Add `await sleep(5000)` before the commit, then `kill -9` the consumer midway. Restart it and show that the message is processed again. Then make the handler idempotent with a `processed_events(event_id PRIMARY KEY)` table.
4. Send a broken JSON message and confirm it lands in `orders.dlq` with all headers. Write a re-drive script that reads the DLQ and sends messages back to `orders`.
5. Rewrite example 3 with plain KafkaJS and note where the configuration differs between the two clients.

## Further reading

- [Apache Kafka: Introduction](https://kafka.apache.org/documentation/#introduction)
- [Apache Kafka: Docker image (KRaft)](https://hub.docker.com/r/apache/kafka)
- [Confluent: JavaScript client (`@confluentinc/kafka-javascript`)](https://github.com/confluentinc/confluent-kafka-javascript)
- [Confluent: Migrating from KafkaJS](https://github.com/confluentinc/confluent-kafka-javascript/blob/master/MIGRATION.md)
- [KafkaJS](https://github.com/tulios/kafkajs)
- [Confluent: Schema evolution and compatibility](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html)
- [KIP-848: The next generation of the consumer rebalance protocol](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol)
- [NestJS: Kafka](https://docs.nestjs.com/microservices/kafka)
