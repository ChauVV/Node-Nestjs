## Mục tiêu

- Hiểu Kafka là một **log phân tán**, không phải một job queue: topic, partition, offset, retention và replay.
- Chọn **key** đúng để giữ thứ tự theo thực thể, và hiểu vì sao thứ tự chỉ được đảm bảo **trong một partition**.
- Cấu hình độ bền: replication factor, `min.insync.replicas`, `acks=all`, idempotent producer.
- Viết consumer **at-least-once** đúng: commit sau khi xử lý, retry có giới hạn, đẩy message hỏng sang DLQ, không làm kẹt partition.
- Biết chọn client Node (KafkaJS so với `@confluentinc/kafka-javascript`) và chọn giữa Kafka, BullMQ, Redis Streams.

## Khái niệm

### Kafka là một log, không phải một queue

Trong BullMQ (bài Background job với BullMQ), job bị **lấy ra** khỏi hàng đợi, xử lý xong thì biến mất khỏi luồng. Kafka khác hẳn: mỗi topic là một **log chỉ ghi thêm (append-only)**. Message được ghi vào cuối log và **ở lại** đó đến khi hết thời gian retention (ví dụ 7 ngày) hoặc vượt dung lượng, bất kể đã có ai đọc hay chưa.

Consumer không "xoá" message. Mỗi consumer group chỉ ghi nhớ **vị trí đã đọc tới** (offset). Hệ quả:

- Nhiều hệ thống độc lập (billing, search index, analytics) cùng đọc một luồng sự kiện mà không ảnh hưởng nhau.
- **Replay**: tua offset về quá khứ để xử lý lại sau khi sửa bug, hoặc dựng service mới từ dữ liệu cũ.
- Broker không theo dõi trạng thái từng message, nên throughput rất cao. Đổi lại, không có retry, delay hay priority theo từng message như BullMQ.

```text
topic "orders", partition 0:  [0][1][2][3][4][5][6] ← producer ghi thêm vào cuối
                                        ▲        ▲
                       group "billing" ─┘        └─ group "search-indexer"
              (đã commit offset 3, tiếp theo đọc 3)   (đọc tới 6, đọc nhanh hơn)
```

### Topic, partition, offset

- **Topic** là một luồng sự kiện có tên (`orders`, `payments`). Mỗi topic chia thành N **partition**. Mỗi partition là một log riêng, nằm trên một broker leader.
- **Offset** là số thứ tự của message **trong một partition**. Offset ở partition 0 và partition 1 không liên quan gì nhau. Không có "thứ tự toàn topic".
- Partition là **đơn vị song song**: một consumer group chỉ xử lý song song được tối đa bằng số partition.
- Số partition **chỉ tăng được, không giảm được**. Tăng partition làm thay đổi ánh xạ key → partition (xem phần dưới), nên hãy chọn dư ngay từ đầu (ví dụ 12 hoặc 24 cho topic quan trọng) thay vì tăng dần.

### Key và thứ tự

Producer gửi message kèm **key** (thường là ID thực thể: `orderId`, `tenantId`). Partitioner mặc định băm key (murmur2) rồi lấy modulo số partition. Cùng key thì luôn vào cùng partition, nên các sự kiện của **cùng một đơn hàng** được đọc đúng thứ tự `placed → paid → shipped`.

- **Không có key**: message được rải đều các partition. Throughput tốt nhưng không có thứ tự giữa các message liên quan.
- **Key quá thô** (ví dụ `tenantId` khi một tenant chiếm 80% traffic) tạo **hot partition**: một consumer quá tải, các consumer khác ngồi chơi.
- **Thứ tự chỉ đúng khi producer gửi đúng thứ tự.** Nếu hai instance API cùng gửi sự kiện cho một đơn hàng, Kafka chỉ giữ thứ tự **đến broker**, không phải thứ tự nghiệp vụ. Muốn chắc chắn thì đưa `version` vào payload (bài Kiến trúc hướng sự kiện: outbox, idempotent consumer, saga).

### Replication, ISR và acks

Mỗi partition có `replication.factor` bản sao (production thường là 3) trên các broker khác nhau: một leader nhận ghi, các follower sao chép. Các bản sao bắt kịp leader gọi là **ISR** (in-sync replicas).

| `acks` | Producer chờ | Rủi ro |
|---|---|---|
| `0` | Không chờ gì | Mất message mà không hề biết |
| `1` | Leader ghi xong | Leader chết trước khi follower kịp sao chép thì mất message |
| `all` (`-1`) | Tất cả ISR ghi xong | An toàn nhất, latency cao hơn một chút |

`acks=all` chỉ có ý nghĩa khi đi kèm `min.insync.replicas=2` (cấu hình ở topic hoặc broker). Nếu ISR co lại còn 1, broker **từ chối ghi** thay vì âm thầm chấp nhận rủi ro. Thêm **idempotent producer** (`idempotent: true`): broker loại bỏ bản ghi trùng khi producer retry sau timeout mạng, nên retry không tạo message đôi.

### Consumer group và rebalancing

- Trong một **consumer group**, mỗi partition được giao cho **đúng một** consumer. 6 partition, 3 consumer thì mỗi consumer giữ 2 partition. 8 consumer thì 2 consumer ngồi không.
- **Các group khác nhau đọc độc lập**: mỗi group nhận đủ mọi message. Đây là cách Kafka làm pub/sub.
- **Rebalance** xảy ra khi consumer vào hoặc ra khỏi group, khi deploy, hoặc khi một consumer bị coi là chết. Với giao thức cũ (eager), cả group dừng lại trong lúc chia lại partition. Assignor `cooperativeSticky` chỉ chuyển những partition cần chuyển. Kafka 4.0 có giao thức consumer group mới (KIP-848) do broker điều phối, giảm đáng kể thời gian dừng, nhưng client phải hỗ trợ.
- Consumer bị coi là chết khi không gửi heartbeat trong `session.timeout.ms`, hoặc **xử lý quá lâu** giữa hai lần poll (vượt `max.poll.interval.ms`). Partition bị giao cho consumer khác, consumer kia đọc lại từ offset đã commit, nên message bị xử lý **hai lần**. Đừng gọi LLM 3 phút trong handler Kafka. Hãy chuyển việc dài sang queue.

### Commit offset và at-least-once

Commit offset là nói với Kafka "group này đã xử lý xong tới đây". Offset được commit là **offset của message tiếp theo cần đọc**, tức `message.offset + 1`.

- **Commit sau khi xử lý**: crash giữa chừng thì message được đọc lại. Đây là **at-least-once**, lựa chọn mặc định đúng.
- **Commit trước khi xử lý**: crash thì message bị bỏ qua. Đây là **at-most-once**, chỉ chấp nhận được cho metric hay log.
- **Exactly-once** của Kafka (transactions + `isolation.level=read_committed`) chỉ áp dụng cho luồng đọc Kafka, ghi Kafka. Khi handler ghi vào Postgres hay gọi API ngoài, bạn quay về at-least-once và phải làm consumer **idempotent** (bảng processed messages, upsert theo khoá nghiệp vụ).
- Auto-commit commit định kỳ những message handler đã chạy xong. Nó vẫn là at-least-once, nhưng khi rebalance thì phần chưa kịp commit sẽ bị xử lý lại. Muốn kiểm soát rõ ràng thì tắt auto-commit và commit thủ công.

### Retry, retry topic và DLQ

Kafka **không có** ack hay retry cho từng message. Nếu handler ném lỗi, client sẽ seek về offset đó và đọc lại, lặp mãi. Một message hỏng (poison pill) **chặn cả partition** phía sau nó, và lag tăng không ngừng.

Pattern thường dùng:

1. Phân loại lỗi. Lỗi tạm thời (DB timeout, 503) thì retry vài lần ngay trong handler với backoff ngắn.
2. Hết lượt, hoặc lỗi vĩnh viễn (payload sai schema): publish message sang `orders.dlq` kèm header `x-original-topic`, `x-original-partition`, `x-original-offset`, `x-error`, rồi **commit** để partition chạy tiếp.
3. Cần retry chậm (vài phút) thì dùng retry topic (`orders.retry.5m`) với consumer riêng chờ đến hạn. Đánh đổi: message đi vòng sang topic khác thì **mất thứ tự** so với các message cùng key phía sau.
4. Có công cụ re-drive từ DLQ về topic gốc, cùng alert khi DLQ có message mới.

### Schema evolution

Kafka chỉ thấy bytes. Payload là **hợp đồng** giữa các team, và producer, consumer được deploy vào những thời điểm khác nhau.

- **Schema Registry** (Confluent, Apicurio) lưu schema dạng Avro, Protobuf hoặc JSON Schema. Message mang theo schema ID. Registry kiểm tra **compatibility** khi đăng ký phiên bản mới: `BACKWARD` (consumer mới đọc được dữ liệu cũ, nên nâng cấp consumer trước), `FORWARD`, `FULL`.
- Quy tắc an toàn: thêm field **optional** hoặc có giá trị mặc định. Không đổi tên, không đổi kiểu, không xoá field bắt buộc. Thay đổi phá vỡ thì tạo event mới (`order.placed.v2`) hoặc topic mới, rồi chạy song song một thời gian.
- Không dùng registry thì ít nhất định nghĩa schema bằng Zod trong package dùng chung (bài API type-safe end-to-end: Zod, OpenAPI và contract), validate ở consumer, và có field `schemaVersion`.

### Client Node: KafkaJS hay `@confluentinc/kafka-javascript`

- **KafkaJS**: thuần JavaScript, API dễ chịu, rất phổ biến và là thư viện NestJS dùng bên dưới. Nhưng dự án gần như **không còn được bảo trì** (rất ít commit và release từ khoảng 2023, đang tìm maintainer). Code cũ dùng KafkaJS vẫn chạy, nhưng đừng chọn nó cho dự án mới mà không cân nhắc.
- **`@confluentinc/kafka-javascript`**: client chính thức của Confluent, xây trên librdkafka (C), được hỗ trợ và cập nhật tính năng Kafka mới. Nó có API **tương thích KafkaJS** (`KafkaJS.Kafka`, cấu hình bọc trong khối `kafkaJS: {...}`), nên migrate khá nhẹ. Đánh đổi: native addon, nên cần kiểm tra image Docker (Alpine/musl) và nền tảng build.
- Khi review code AI sinh ra, để ý chỗ trộn hai API: một số option nằm ở chỗ khác (`fromBeginning` và `autoCommit` nằm ở constructor consumer, `acks` nằm ở constructor producer).

### Kafka, BullMQ hay Redis Streams

| Tiêu chí | Kafka | BullMQ | Redis Streams |
|---|---|---|---|
| Mô hình | Log bền, nhiều group đọc độc lập | Task queue: job được lấy ra và xử lý | Log trong Redis, có consumer group |
| Replay | Có, theo retention | Không | Có, giới hạn bởi RAM (`MAXLEN`) |
| Retry, delay, priority từng job | Tự xây (retry topic, DLQ) | Có sẵn | Tự xây (`XPENDING`, `XCLAIM`) |
| Thứ tự | Theo partition (key) | Không đảm bảo khi có concurrency | Theo stream |
| Vận hành | Nặng hơn (hoặc dùng managed: Confluent Cloud, MSK) | Chỉ cần Redis | Chỉ cần Redis |
| Dùng khi | Event streaming giữa nhiều service, audit log, CDC, throughput lớn | Việc nền trong một hệ Node: email, OCR, LLM | Luồng sự kiện nhẹ khi đã có Redis |

Hai cái thường **đi cùng nhau**: sự kiện nghiệp vụ đi qua Kafka, còn consumer nào có việc dài (gửi email, gọi LLM) thì đẩy tiếp sang BullMQ.

## Ví dụ

**1. Kafka local bằng Docker Compose (KRaft, không cần ZooKeeper).** Kafka 4.x đã bỏ hẳn ZooKeeper. Một node vừa làm broker vừa làm controller:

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
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://localhost:9092 # địa chỉ client dùng để kết nối lại
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1 # chỉ 1 broker; production là 3
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false' # tạo topic có chủ đích, không để typo tạo topic mới
```

```bash
# tạo topic với 6 partition, và topic DLQ
docker compose up -d
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic orders --partitions 6 --replication-factor 1
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic orders.dlq --partitions 1 --replication-factor 1
# xem lag của group sau khi chạy consumer
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group billing
```

**2. Producer** (`npm i @confluentinc/kafka-javascript zod`):

```ts
// src/kafka/producer.ts
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'node:crypto';

const kafka = new KafkaJS.Kafka({ kafkaJS: { clientId: 'orders-api', brokers: ['localhost:9092'] } });

// acks=all + idempotent: retry khi lỗi mạng không tạo message trùng
export const producer = kafka.producer({ kafkaJS: { acks: -1, idempotent: true } });

export type OrderEvent =
  | { type: 'order.placed'; orderId: string; tenantId: string; total: number; version: number }
  | { type: 'order.cancelled'; orderId: string; tenantId: string; version: number };

export async function publishOrderEvent(event: OrderEvent, correlationId: string) {
  await producer.send({
    topic: 'orders',
    messages: [
      {
        key: event.orderId, // cùng đơn hàng → cùng partition → giữ thứ tự
        value: JSON.stringify({ ...event, eventId: randomUUID(), occurredAt: new Date().toISOString() }),
        headers: { 'correlation-id': correlationId, 'schema-version': '1' },
      },
    ],
  });
}

// await producer.connect() một lần khi khởi động; await producer.disconnect() khi shutdown
```

**3. Consumer at-least-once, commit thủ công, retry và DLQ:**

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
  kafkaJS: { groupId: 'billing', fromBeginning: true, autoCommit: false }, // commit thủ công
});
const dlqProducer = kafka.producer({ kafkaJS: { acks: -1 } });

async function handle(event: OrderEvent) {
  // Idempotent: INSERT ... ON CONFLICT (event_id) DO NOTHING trong cùng transaction với ghi nghiệp vụ
  console.log('billing', event.type, event.orderId);
}

async function processWithRetry(raw: string) {
  const parsed = OrderEvent.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new PermanentError(`schema: ${parsed.error.message}`); // retry vô ích
  for (let attempt = 1; ; attempt++) {
    try {
      return await handle(parsed.data);
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(200 * 2 ** attempt); // backoff ngắn; đừng chờ lâu kẻo vượt max.poll.interval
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
      // Hết lượt hoặc lỗi vĩnh viễn: đẩy sang DLQ thay vì chặn partition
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
    // Commit offset TIẾP THEO, chỉ sau khi đã xử lý xong hoặc đã ghi DLQ thành công
    await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
  },
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await consumer.disconnect(); // rời group gọn gàng → rebalance nhanh
    await dlqProducer.disconnect();
    process.exit(0);
  });
}
```

Chạy hai bản consumer cùng lúc và quan sát log: mỗi bản nhận một nhóm partition riêng. Tắt một bản thì bản còn lại nhận hết sau rebalance. Gửi một message có JSON sai schema thì nó vào `orders.dlq` và các message phía sau vẫn chạy tiếp.

**4. NestJS Kafka transport** (`@nestjs/microservices`, bên dưới dùng `kafkajs`):

```ts
// src/main.ts (hybrid app: HTTP + Kafka consumer)
const app = await NestFactory.create(AppModule);
app.connectMicroservice<MicroserviceOptions>({
  transport: Transport.KAFKA,
  options: {
    client: { clientId: 'billing', brokers: ['localhost:9092'] },
    consumer: { groupId: 'billing' }, // Nest tự thêm hậu tố, groupId thực tế là "billing-server"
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
    // Ném lỗi ở đây → message được đọc lại; vẫn cần idempotency và DLQ như ví dụ 3
  }
}
```

Transport của Nest tiện cho request/event đơn giản giữa các service Nest (bài Microservices: transport, message pattern, hybrid app). Khi cần kiểm soát commit, DLQ hay client khác thì viết consumer riêng như ví dụ 3 và bọc trong một provider có `onModuleInit`/`onModuleDestroy`.

## Lỗi thường gặp

- **Nghĩ Kafka là queue có retry.** Handler ném lỗi thì client đọc lại đúng message đó mãi, partition kẹt, lag tăng. Cần retry có giới hạn và DLQ.
- **Commit trước khi xử lý**, hoặc commit `message.offset` thay vì `offset + 1`. Cách đầu mất message khi crash, cách sau làm message cuối bị xử lý lại sau mỗi lần restart.
- **Không có key** cho sự kiện cần thứ tự. `order.cancelled` có thể được xử lý trước `order.placed`.
- **Xử lý lâu trong `eachMessage`** (gọi LLM, gửi 1000 email). Vượt `max.poll.interval.ms` thì bị rebalance, rồi xử lý trùng. Việc dài phải đưa sang BullMQ.
- **Nhiều consumer hơn partition** với hy vọng scale. Consumer thừa chỉ ngồi chơi. Muốn song song hơn thì phải có nhiều partition hơn.
- **`acks=1` hoặc replication factor 1 trên production.** Một broker chết là mất dữ liệu.
- **Đổi schema phá vỡ** (đổi tên field, đổi kiểu) rồi deploy producer trước. Consumer cũ crash hoặc âm thầm đọc `undefined`.
- **Tăng số partition của topic đang dùng key.** Key được ánh xạ sang partition khác, thứ tự giữa sự kiện cũ và mới của cùng thực thể bị phá vỡ trong giai đoạn chuyển tiếp.
- **Tin rằng exactly-once của Kafka bao cả ghi DB.** Nó không bao. Consumer vẫn phải idempotent.

## Câu hỏi phỏng vấn

**1. Kafka khác một message queue như RabbitMQ hay BullMQ thế nào?**

> Gợi ý: Kafka là log bền, append-only. Message ở lại theo retention, consumer group tự giữ offset, nhiều group đọc độc lập và có thể replay. Queue thì lấy message ra, ack từng message, có retry, delay, priority, routing. Kafka mạnh ở throughput, fan-out cho nhiều hệ thống, lưu lịch sử. Đổi lại, retry và DLQ phải tự xây, và thứ tự chỉ có trong một partition.

**2. Làm sao đảm bảo các sự kiện của cùng một đơn hàng được xử lý đúng thứ tự?**

> Gợi ý: Dùng `orderId` làm key để mọi sự kiện vào cùng partition. Mỗi partition chỉ có một consumer trong group, và xử lý tuần tự trong partition đó. Producer phải gửi đúng thứ tự (một nguồn, ví dụ outbox relay đọc theo thứ tự). Đưa `version` vào payload để consumer bỏ qua sự kiện cũ. Lưu ý retry topic phá thứ tự, và tăng partition làm đổi ánh xạ key.

**3. At-least-once, at-most-once, exactly-once trong Kafka nghĩa là gì? Bạn chọn gì?**

> Gợi ý: Đó là thứ tự giữa commit offset và xử lý. Commit sau là at-least-once, commit trước là at-most-once. Exactly-once dùng idempotent producer cộng transactions cho luồng đọc Kafka, ghi Kafka. Có side effect ra ngoài (DB, email, payment) thì chọn at-least-once và làm consumer idempotent bằng `eventId` cùng unique constraint hoặc bảng processed messages.

**4. Rebalance là gì, khi nào xảy ra, gây ra vấn đề gì?**

> Gợi ý: Rebalance là chia lại partition giữa các consumer trong group khi có consumer vào, ra, crash, hoặc xử lý quá `max.poll.interval.ms`. Giao thức eager dừng cả group. Message chưa commit sẽ được consumer mới xử lý lại. Giảm thiểu bằng assignor cooperative-sticky hoặc giao thức mới KIP-848, handler ngắn, commit thường xuyên, graceful shutdown (`disconnect` để rời group chủ động), static membership khi deploy.

**5. Một message làm consumer crash liên tục. Bạn xử lý thế nào?**

> Gợi ý: Đây là poison pill. Phân loại lỗi: lỗi validation hay schema là vĩnh viễn, đưa ngay sang DLQ kèm metadata (topic, partition, offset, lỗi) rồi commit. Lỗi tạm thời thì retry có giới hạn với backoff, sau đó mới đưa DLQ. Đặt alert theo consumer lag và số message vào DLQ. Có công cụ re-drive sau khi sửa. Nếu cần giữ thứ tự tuyệt đối theo key thì có thể dừng partition và báo động thay vì bỏ qua.

**6. Khi nào bạn chọn Kafka thay vì BullMQ, và ngược lại?**

> Gợi ý: Kafka cho sự kiện nghiệp vụ dùng chung giữa nhiều service hoặc team, cần replay, audit, CDC, throughput lớn, nhiều consumer độc lập. BullMQ cho task nền trong hệ Node: cần retry, delay, priority, rate limit, theo dõi tiến độ từng job. Thường kết hợp: consumer Kafka nhận sự kiện rồi enqueue job BullMQ cho phần việc dài. Cân nhắc cả chi phí vận hành Kafka (hoặc dùng dịch vụ managed).

## Bài tập

1. Dựng Kafka bằng compose ở trên, tạo topic `orders` 6 partition. Gửi 20 sự kiện với 4 `orderId` khác nhau, in `partition` và `offset` ở consumer để thấy cùng key luôn vào cùng partition.
2. Chạy 3 bản consumer trong group `billing`, rồi tắt một bản. Dùng `kafka-consumer-groups.sh --describe` để xem phân chia partition và lag trước, sau rebalance.
3. Thêm `await sleep(5000)` trước khi commit, rồi `kill -9` consumer giữa chừng. Khởi động lại và chứng minh message được xử lý lại. Sau đó làm handler idempotent bằng bảng `processed_events(event_id PRIMARY KEY)`.
4. Gửi một message JSON hỏng, xác nhận nó vào `orders.dlq` với đủ header. Viết script re-drive đọc DLQ và gửi lại vào `orders`.
5. Viết lại ví dụ 3 bằng KafkaJS thuần, và ghi lại những chỗ cấu hình khác nhau giữa hai client.

## Đọc thêm

- [Apache Kafka: Introduction](https://kafka.apache.org/documentation/#introduction)
- [Apache Kafka: Docker image (KRaft)](https://hub.docker.com/r/apache/kafka)
- [Confluent: JavaScript client (`@confluentinc/kafka-javascript`)](https://github.com/confluentinc/confluent-kafka-javascript)
- [Confluent: Migrating from KafkaJS](https://github.com/confluentinc/confluent-kafka-javascript/blob/master/MIGRATION.md)
- [KafkaJS](https://github.com/tulios/kafkajs)
- [Confluent: Schema evolution and compatibility](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html)
- [KIP-848: The next generation of the consumer rebalance protocol](https://cwiki.apache.org/confluence/display/KAFKA/KIP-848%3A+The+Next+Generation+of+the+Consumer+Rebalance+Protocol)
- [NestJS: Kafka](https://docs.nestjs.com/microservices/kafka)
