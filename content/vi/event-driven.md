## Mục tiêu

- Phân biệt **event** và **command**, thiết kế envelope cho event và có chiến lược versioning.
- Hiểu **dual-write problem** và giải bằng **transactional outbox**, biết chọn giữa relay polling và CDC (Debezium).
- Viết **idempotent consumer** với bảng processed messages, xử lý sự kiện trùng và đến sai thứ tự.
- Thiết kế **saga** (choreography hoặc orchestration) với compensation, thay cho transaction phân tán.
- Hiển thị eventual consistency hợp lý trên UI và lần theo một luồng nghiệp vụ qua nhiều service bằng correlation id và tracing.

## Khái niệm

### Event và command

| | Command | Event |
|---|---|---|
| Ý nghĩa | Yêu cầu làm gì đó: `ReserveStock` | Sự thật đã xảy ra: `StockReserved` |
| Thì | Mệnh lệnh | Quá khứ |
| Người nhận | Đúng một handler, biết rõ là ai | 0..N subscriber, producer không biết là ai |
| Có bị từ chối không | Có (hết hàng, không đủ quyền) | Không, chuyện đã xảy ra rồi |
| Coupling | Bên gửi phụ thuộc bên nhận | Bên nhận phụ thuộc bên phát |

Nhầm hai loại này là nguồn gốc của nhiều thiết kế rối. Event tên `SendWelcomeEmail` thực chất là command đội lốt event: producer đang ra lệnh cho một consumer cụ thể. Nên đặt là `UserRegistered` rồi để service email tự quyết định phản ứng.

### Thiết kế event và versioning

Mỗi event nên có một **envelope** thống nhất, bất kể payload là gì:

- `eventId` (UUID): khoá để consumer chống trùng.
- `type` và `schemaVersion`: `order.placed`, phiên bản 1.
- `aggregateId` và `aggregateVersion`: thực thể nào, phiên bản thứ mấy của nó. Dùng làm key Kafka và để xử lý sai thứ tự.
- `occurredAt`, `tenantId`, `correlationId`, `causationId`.

**Thin event** (`{ orderId }`, consumer tự gọi API lấy chi tiết) giữ payload nhỏ nhưng tạo coupling lúc chạy và tải lên service nguồn. **Fat event** (event-carried state transfer, mang đủ dữ liệu consumer cần) cho phép consumer tự chủ nhưng payload thành hợp đồng lớn hơn. Hãy chọn có chủ đích, đừng để mỗi event một kiểu.

Versioning theo quy tắc ở bài Kafka cho Node.js: topic, partition, consumer group: chỉ thêm field optional. Thay đổi phá vỡ thì phát event mới (`order.placed` v2) song song với bản cũ cho đến khi mọi consumer đã chuyển, hoặc viết **upcaster** ở consumer để chuyển v1 sang v2 trước khi xử lý.

### Dual-write problem

Handler phải làm hai việc: ghi DB **và** phát event lên Kafka (hoặc queue). Hai hệ thống không thể commit cùng lúc:

```text
1) COMMIT DB  →  ✗ crash  →  publish chưa chạy        ⇒ đơn đã tạo nhưng không ai biết (mất event)
2) publish    →  COMMIT DB ✗ lỗi constraint           ⇒ event về một đơn không tồn tại (event ma)
3) BEGIN → publish → COMMIT                           ⇒ consumer đọc DB trước khi commit, không thấy dữ liệu
```

Retry hay `try/catch` không chữa được, vì process có thể chết đúng giữa hai bước. 2PC (XA) giữa Postgres và Kafka thì gần như không ai dùng trong thực tế.

### Transactional outbox

Ghi event vào bảng `outbox` **trong cùng transaction** với dữ liệu nghiệp vụ. Hoặc cả hai cùng commit, hoặc không gì cả. Một tiến trình **relay** đọc outbox và publish, sau đó đánh dấu đã gửi. Relay có thể chết giữa "gửi xong" và "đánh dấu", nên event có thể bị gửi lại, tức là at-least-once. Consumer **phải** idempotent.

| | Relay polling | CDC (Debezium) |
|---|---|---|
| Cách làm | `SELECT ... WHERE published_at IS NULL FOR UPDATE SKIP LOCKED` định kỳ | Đọc WAL của Postgres (logical replication), đẩy thẳng sang Kafka |
| Độ trễ | Bằng chu kỳ poll (100ms đến vài giây) | Thấp, gần realtime |
| Hạ tầng | Chỉ cần code của bạn | Kafka Connect, Debezium, replication slot |
| Tải DB | Query định kỳ, phải dọn bảng | Đọc log, gần như không ảnh hưởng query |
| Rủi ro | Nhiều relay song song có thể đảo thứ tự | Replication slot bị bỏ quên làm WAL phình, có thể đầy ổ đĩa |

Bài Hệ thống thông báo và email: BullMQ, retry, outbox đã cài outbox polling đẩy sang BullMQ. Ở đây đích là Kafka, nhưng có hai chi tiết thứ tự cần biết:

- **Nhiều relay cùng chạy với `SKIP LOCKED`** sẽ lấy các batch khác nhau và gửi song song. Hai event của cùng một đơn có thể lên Kafka sai thứ tự. Muốn giữ thứ tự theo aggregate thì chạy **một relay active** (advisory lock hoặc leader election), hoặc chia relay theo `hash(aggregate_id)`.
- **Đừng dùng con trỏ `WHERE id > lastId`.** `bigserial` được cấp lúc INSERT, không phải lúc COMMIT. Transaction lấy id 101 có thể commit sau transaction lấy id 102, và con trỏ đã vượt qua 101 sẽ bỏ sót nó mãi mãi. Đánh dấu `published_at` theo từng dòng thì không bị lỗi này.

### Idempotent consumer

At-least-once là mặc định ở mọi tầng: outbox relay, Kafka consumer, BullMQ. Consumer phải cho ra cùng kết quả dù nhận một event một hay ba lần.

- Bảng `processed_messages(consumer, event_id)` có primary key. `INSERT ... ON CONFLICT DO NOTHING` **trong cùng transaction** với thay đổi nghiệp vụ. `rowCount = 0` nghĩa là đã xử lý rồi, bỏ qua.
- Ghi dấu "đã xử lý" trong một transaction riêng **trước** khi làm việc chính: crash ở giữa thì việc bị mất. Ghi **sau** trong transaction riêng: crash ở giữa thì việc bị làm hai lần. Chỉ cùng một transaction mới đúng.
- Kiểu "SELECT xem có chưa, rồi INSERT" (check-then-act) có race condition khi hai consumer cùng nhận bản trùng (ví dụ lúc rebalance). Hãy để unique constraint quyết định.
- Side effect ra ngoài DB (gửi email, gọi cổng thanh toán) không nằm trong transaction được. Truyền **idempotency key** (`eventId`) cho nhà cung cấp, hoặc tách thành bước có trạng thái (`PENDING → SENT`) như bài Thanh toán và webhook: idempotency, chữ ký, state machine.
- Có thể dùng khoá nghiệp vụ tự nhiên thay `eventId`: `UNIQUE (order_id)` trên bảng invoices nghĩa là mỗi đơn chỉ có một hoá đơn, dù event đến bao nhiêu lần.

### Thứ tự và sự kiện đến sai thứ tự

Kafka giữ thứ tự theo partition, nhưng thứ tự vẫn có thể vỡ: retry topic, DLQ re-drive, nhiều relay, hoặc consumer xử lý song song trong một partition. Đừng giả định thứ tự. Hãy **phát hiện** nó bằng `aggregateVersion`:

- **Event mang trạng thái** (`order.status-changed` kèm trạng thái đầy đủ): chỉ áp dụng khi `version > version hiện tại`. Event cũ đến muộn bị bỏ qua (last-writer-wins theo version, không theo thời gian nhận).
- **Event mang delta** (`stock.decreased by 3`): bắt buộc phải đúng chuỗi `version = hiện tại + 1`. Thấy khoảng trống thì retry sau (event còn thiếu sẽ đến) hoặc đọc lại trạng thái từ nguồn.
- Tốt nhất là thiết kế handler **giao hoán** khi có thể, ví dụ tập hợp các ID thay vì bộ đếm.

### Saga: choreography và orchestration

Đặt hàng cần ba service: Inventory giữ hàng, Payment trừ tiền, Order xác nhận. Không có transaction ACID xuyên service. **Saga** là chuỗi transaction cục bộ, mỗi bước có **compensation**, tức hành động hoàn tác về mặt nghiệp vụ (hoàn tiền, nhả hàng). Đây không phải rollback: các bên khác có thể đã thấy trạng thái trung gian.

- **Choreography**: mỗi service nghe event của service khác rồi tự phản ứng. `OrderPlaced → Inventory: StockReserved → Payment: PaymentFailed → Inventory: StockReleased`. Không có điểm điều phối trung tâm và coupling thấp. Nhược điểm: luồng nằm rải rác trong nhiều codebase, khó trả lời "đơn này đang kẹt ở đâu", dễ sinh vòng phụ thuộc giữa các event.
- **Orchestration**: một **orchestrator** (state machine được lưu bền trong DB) gửi command `ReserveStock`, `ChargePayment` và nhận reply. Luồng tường minh ở một chỗ, dễ thêm timeout và quan sát. Nhược điểm: orchestrator biết về mọi service, có nguy cơ thành "god service". Workflow engine như Temporal cung cấp sẵn phần lưu trạng thái, retry và timer.
- Quy tắc chung: compensation phải **idempotent và retry được** (không được phép "thất bại vĩnh viễn"). Đặt bước khó hoàn tác (trừ tiền thật, gửi hàng) càng về sau càng tốt. Mọi bước chờ đều cần **timeout**, vì reply có thể không bao giờ đến.
- Thường thì 2 đến 3 bước đơn giản dùng choreography. Luồng nhiều bước, có nhánh và timeout thì dùng orchestration.

### Eventual consistency trên UI

Là dev frontend, bạn đã quen với cache bị cũ trong React Query. Ở đây độ trễ đến từ backend:

- API trả `202 Accepted` với `{ orderId, status: 'PENDING' }`. UI hiện trạng thái "đang xử lý" thật, đừng hiện "thành công" trước khi saga xong.
- **Read-your-own-writes**: trả luôn tài nguyên vừa tạo từ phía ghi, hoặc đọc từ DB chính thay vì read model chưa kịp cập nhật.
- Đẩy thay đổi trạng thái qua SSE hoặc WebSocket (bài Realtime: WebSocket và Server-Sent Events), hoặc polling có backoff. Client so `version` để không ghi đè dữ liệu mới bằng dữ liệu cũ.
- Thiết kế UX cho trạng thái thất bại muộn: "Thanh toán không thành công, đơn đã huỷ" xuất hiện sau 30 giây là bình thường trong hệ hướng sự kiện.

### Observability: correlation id và tracing qua message

- **`correlationId`**: giống nhau cho mọi event và command trong cùng một luồng nghiệp vụ (từ request HTTP đầu tiên). **`causationId`**: `eventId` của message trực tiếp gây ra message này. Hai trường này giúp dựng lại cây nhân quả.
- Đặt W3C `traceparent` vào header Kafka hoặc dữ liệu job. Producer inject, consumer extract và tạo span con, nhờ đó trace nối từ API qua relay tới consumer. OpenTelemetry có instrumentation cho kafkajs. Với client khác, inject và extract bằng `propagation` API.
- Lưu `correlationId` vào `AsyncLocalStorage` để mọi dòng log trong handler tự có nó (bài Logging, metrics và tracing).
- Metric bắt buộc: **outbox lag** (`now() - min(created_at)` của dòng chưa publish), **consumer lag** theo group, số message trong DLQ, số saga kẹt ở một trạng thái quá X phút.

## Ví dụ

**1. Schema** cho outbox, chống trùng và read model:

```sql
-- migrations/010_event_driven.sql
CREATE TABLE outbox (
  id             bigserial PRIMARY KEY,
  aggregate_type text NOT NULL,              -- 'order' → topic 'orders'
  aggregate_id   text NOT NULL,              -- key Kafka
  payload        jsonb NOT NULL,             -- envelope đầy đủ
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

-- read model ở service khác, cập nhật theo version
CREATE TABLE order_view (order_id text PRIMARY KEY, status text NOT NULL, version int NOT NULL);
```

**2. Ghi nghiệp vụ và outbox trong một transaction** (dùng `pg`, Drizzle hay Prisma cũng tương tự):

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
    await client.query('COMMIT'); // đơn hàng và event cùng tồn tại, hoặc cùng không
    return { orderId, status: 'PENDING' as const }; // controller trả 202
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
```

**3. Relay polling sang Kafka.** Chỉ chạy một instance active (giữ `pg_try_advisory_lock` khi khởi động) để giữ thứ tự:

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
    for (const [topic, messages] of byTopic) await producer.send({ topic, messages }); // giữ thứ tự trong topic
    // Crash ở đây → batch được gửi lại lần sau → consumer phải idempotent
    if (rows.length) await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK'); // Kafka lỗi: các dòng vẫn chưa publish, lần sau thử lại
    throw err;
  } finally {
    client.release();
  }
}
```

Vòng ngoài gọi `relayBatch` liên tục khi còn dòng, nghỉ 200ms khi trống. Thêm job dọn các dòng đã publish quá 7 ngày.

**4. Consumer idempotent, xử lý sai thứ tự theo version:**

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
    if (fresh.rowCount === 0) return void (await client.query('ROLLBACK')); // bản trùng: bỏ qua

    const status = e.type === 'order.placed' ? 'PENDING' : (e.payload.status ?? 'UNKNOWN');
    const applied = await client.query(
      `INSERT INTO order_view (order_id, status, version) VALUES ($1, $2, $3)
       ON CONFLICT (order_id) DO UPDATE SET status = EXCLUDED.status, version = EXCLUDED.version
       WHERE order_view.version < EXCLUDED.version`, // event cũ đến muộn không ghi đè trạng thái mới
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

**5. Orchestrator cho saga checkout.** Trạng thái lưu trong bảng `sagas`. Chuyển trạng thái và ghi command vào outbox nằm trong **cùng transaction**, nên không lặp lại dual-write:

```ts
// src/checkout/checkout-saga.ts
type State = 'STARTED' | 'STOCK_RESERVED' | 'COMPLETED' | 'COMPENSATING' | 'FAILED';
type Reply = { type: string; sagaId: string; eventId: string };
type Saga = { id: string; orderId: string; state: State };
type Tx = { transition(to: State): Promise<void>; sendCommand(type: string, data: object): Promise<void> }; // ghi outbox

export async function onReply(saga: Saga, reply: Reply, tx: Tx) {
  const key = (step: string) => `${step}-${saga.id}`; // idempotency key ổn định cho từng bước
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
      // Reply trùng hoặc đến muộn so với trạng thái hiện tại: ghi log rồi bỏ qua, KHÔNG ném lỗi
      console.info('ignored reply', saga.state, reply.type, reply.eventId);
  }
}
// Job định kỳ: saga ở STOCK_RESERVED quá 15 phút → chuyển COMPENSATING và gửi stock.release
```

## Lỗi thường gặp

- **Ghi DB rồi `await producer.send()`** ngay trong request handler. Ổn trong demo, mất event khi deploy hay crash. Hãy dùng outbox.
- **Publish event trong transaction trước COMMIT.** Consumer nhận event, đọc DB và không thấy gì, hoặc nhận event về một transaction đã rollback.
- **Ghi dấu `processed_messages` ngoài transaction nghiệp vụ**, hoặc dùng SELECT rồi INSERT thay vì unique constraint.
- **Relay đọc bằng con trỏ `id > lastId`**, hoặc chạy nhiều relay song song mà vẫn trông chờ thứ tự theo aggregate.
- **Áp dụng event theo thời điểm nhận** thay vì theo `aggregateVersion`. Event `PENDING` đến muộn ghi đè `PAID`.
- **Compensation có thể thất bại vĩnh viễn**, hoặc không idempotent. Saga kẹt nửa chừng, tiền đã trừ mà hàng chưa giữ.
- **Saga không có timeout.** Payment service chết, đơn nằm `PENDING` mãi mãi.
- **Event đặt tên như command** (`SendInvoiceEmail`), khiến producer phụ thuộc vào consumer.
- **Không truyền `correlationId` và `traceparent` qua message.** Sự cố xảy ra thì không ai lần ra được một đơn hàng đã đi qua những đâu.

## Câu hỏi phỏng vấn

**1. Dual-write problem là gì? Transactional outbox giải quyết nó thế nào?**

> Gợi ý: Ghi DB và publish lên broker là hai hệ thống, không commit nguyên tử được. Crash giữa hai bước gây mất event hoặc sinh event ma. Outbox ghi event vào bảng trong cùng transaction với dữ liệu nghiệp vụ, relay (polling hoặc CDC) publish sau. Kết quả là at-least-once, nên consumer phải idempotent. Nêu thêm cách giữ thứ tự (một relay active hoặc chia theo aggregate) và việc dọn bảng outbox.

**2. So sánh relay polling và CDC với Debezium.**

> Gợi ý: Polling đơn giản, không cần hạ tầng thêm, nhưng độ trễ bằng chu kỳ poll, gây tải query, phải lo thứ tự khi chạy nhiều relay. CDC đọc WAL, độ trễ thấp, không tốn query, có outbox event router sẵn. Đổi lại phải vận hành Kafka Connect, replication slot (slot bị bỏ quên làm WAL phình), và thay đổi schema phải phối hợp. Team nhỏ, throughput vừa thì polling. Đã có Kafka Connect hoặc cần độ trễ thấp thì CDC.

**3. Làm consumer idempotent thế nào? Vì sao không chỉ dựa vào exactly-once của broker?**

> Gợi ý: Exactly-once của broker không bao side effect ra ngoài (DB, email, payment). Dùng bảng processed messages có primary key `(consumer, event_id)`, insert trong cùng transaction với thay đổi nghiệp vụ, `ON CONFLICT DO NOTHING`. Hoặc dùng unique constraint theo khoá nghiệp vụ, upsert. Với API ngoài thì truyền idempotency key. Tránh check-then-act vì có race.

**4. Choreography và orchestration khác nhau thế nào? Khi nào chọn cái nào?**

> Gợi ý: Choreography: các service phản ứng với event của nhau, coupling thấp, nhưng luồng ẩn và khó quan sát, dễ sinh vòng phụ thuộc. Orchestration: một state machine bền gửi command và nhận reply, luồng tường minh, dễ thêm timeout, retry, quan sát, nhưng tập trung logic. Luồng ngắn và ổn định thì choreography. Luồng nhiều bước, nhiều nhánh, cần timeout và báo cáo trạng thái thì orchestration (có thể dùng Temporal). Trong cả hai, compensation phải idempotent.

**5. Event đến sai thứ tự hoặc bị trùng. Bạn thiết kế consumer ra sao?**

> Gợi ý: Chống trùng bằng `eventId`. Gắn `aggregateVersion` vào event. Với event mang trạng thái, chỉ áp dụng khi version lớn hơn bản đang có. Với event mang delta, đòi đúng `version + 1`, thấy khoảng trống thì retry sau hoặc đọc lại từ nguồn. Dùng key theo aggregate để Kafka giữ thứ tự trong partition, nhưng không coi đó là bảo đảm tuyệt đối (retry topic, re-drive). Ưu tiên handler giao hoán.

**6. Người dùng bấm "Đặt hàng" trong hệ thống eventually consistent. UI nên xử lý thế nào?**

> Gợi ý: API trả 202 kèm `orderId` và trạng thái `PENDING`. UI hiện trạng thái trung gian thật, nhận cập nhật qua SSE, WebSocket hoặc polling. Read-your-own-writes cho chính người tạo. So version để không hiện dữ liệu cũ. Có màn hình cho thất bại muộn (thanh toán bị từ chối sau 30 giây). Không hiện "thành công" cho đến khi saga hoàn tất.

## Bài tập

1. Cài `placeOrder` và `relayBatch` với Postgres và Kafka từ bài trước. Dừng Kafka, đặt 10 đơn, xác nhận API vẫn trả 202 và outbox lag tăng. Bật Kafka lại và xem relay xả hết.
2. Thêm `process.exit(1)` giữa `producer.send` và `UPDATE outbox`. Chạy lại và chứng minh consumer nhận event trùng nhưng `order_view` vẫn đúng.
3. Chạy hai relay không có advisory lock, sinh 1000 event cho 10 đơn hàng xen kẽ. Đếm số lần `aggregateVersion` đến consumer bị lùi. Thêm advisory lock rồi đo lại.
4. Cài saga checkout theo kiểu choreography (không orchestrator), rồi bằng orchestrator như ví dụ 5. So sánh: muốn biết "đơn X đang ở bước nào" thì mỗi cách phải làm gì?
5. Truyền `traceparent` qua header Kafka bằng OpenTelemetry và xem một trace đi từ `POST /orders` qua relay tới consumer trong Jaeger.

## Đọc thêm

- [microservices.io: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [microservices.io: Idempotent consumer](https://microservices.io/patterns/communication-style/idempotent-consumer.html)
- [microservices.io: Saga](https://microservices.io/patterns/data/saga.html)
- [Debezium: Outbox event router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
- [Martin Fowler: What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html)
- [Temporal: Saga pattern](https://temporal.io/blog/saga-pattern-made-easy)
- [OpenTelemetry: Messaging semantic conventions](https://opentelemetry.io/docs/specs/semconv/messaging/)
