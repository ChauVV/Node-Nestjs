## Mục tiêu

- Dùng `EventEmitter` đúng cách: `on`, `once`, `off`, `emit`, và hiểu rằng `emit` là **đồng bộ**.
- Biết vì sao sự kiện `'error'` đặc biệt và có thể làm sập process.
- Đọc hiểu cảnh báo `MaxListenersExceededWarning` và sửa đúng gốc rễ thay vì tắt cảnh báo.
- Kết hợp EventEmitter với `async/await`: `events.once`, `events.on`, `AbortSignal`, `captureRejections`.
- Biết giới hạn của EventEmitter và khi nào cần message broker.

## Khái niệm

**EventEmitter** là lớp trong `node:events` cài đặt mô hình publish/subscribe **trong cùng một process**. Rất nhiều API lõi kế thừa nó: `http.Server`, `net.Socket`, mọi stream, `process`.

| Phương thức | Ý nghĩa |
|---|---|
| `on(event, fn)` / `addListener` | Đăng ký listener, chạy mỗi lần event được emit. |
| `once(event, fn)` | Listener chỉ chạy một lần rồi tự gỡ. |
| `off(event, fn)` / `removeListener` | Gỡ listener. Phải truyền **đúng tham chiếu** hàm đã đăng ký. |
| `emit(event, ...args)` | Gọi lần lượt các listener. Trả về `true` nếu có listener. |
| `prependListener(event, fn)` | Đăng ký listener chạy trước các listener khác. |
| `listenerCount(event)` | Đếm số listener, hữu ích khi debug rò rỉ. |

### emit là đồng bộ

`emit` gọi từng listener **ngay lập tức, theo thứ tự đăng ký**, trên cùng call stack. Không có hàng đợi, không có event loop tham gia. Nếu một listener chạy nặng, `emit` và code gọi nó bị chặn. Nếu một listener throw, lỗi bay ngược lên chỗ gọi `emit`, và các listener phía sau **không được chạy**.

### Sự kiện 'error'

`'error'` là tên sự kiện đặc biệt. Nếu emit `'error'` mà **không có listener nào**, EventEmitter sẽ **throw** lỗi đó. Với stream hoặc socket, lỗi này thường xảy ra trong callback bất đồng bộ, nên không `try/catch` nào bắt được và process bị crash. Quy tắc: mọi emitter có thể lỗi (stream, socket, client của thư viện) đều phải có listener `'error'`.

`events.errorMonitor` cho phép quan sát lỗi (ví dụ để log hoặc gửi metrics) mà **không** tính là đã xử lý lỗi.

### Cảnh báo rò rỉ listener

Mặc định, khi một event có **hơn 10 listener**, Node in `MaxListenersExceededWarning`. Đây là heuristic: trong đa số app, hơn 10 listener cho cùng một event trên cùng một object thường là do code **thêm listener trong vòng lặp hoặc mỗi request mà không gỡ**. Mỗi listener giữ closure, closure giữ request, response, buffer... nên bộ nhớ tăng mãi.

- `emitter.setMaxListeners(n)`: đổi giới hạn cho một emitter. `0` hoặc `Infinity` nghĩa là không giới hạn.
- `EventEmitter.defaultMaxListeners`: đổi giới hạn mặc định cho mọi emitter. Rất ít khi nên dùng.

Chỉ tăng giới hạn khi bạn **chắc chắn** số listener là hữu hạn và có chủ đích.

### EventEmitter và async/await

- `events.once(emitter, name, { signal })` trả về Promise, resolve với **mảng tham số** của lần emit đầu tiên. Promise reject nếu emitter emit `'error'` trước, hoặc khi `signal` bị abort.
- `events.on(emitter, name, { signal })` trả về async iterator để dùng `for await`. Vòng lặp kết thúc khi `signal` bị abort (ném `AbortError`) hoặc khi gặp `'error'`.
- Listener là hàm `async` mà throw thì sinh ra **unhandled rejection**, vì `emit` không chờ Promise. Bật `captureRejections: true` để Node chuyển rejection đó thành sự kiện `'error'`.

## Ví dụ

### Một emitter cho pipeline xử lý hợp đồng

```js
// ingest.mjs — chạy: node ingest.mjs
import { EventEmitter } from 'node:events';

class ContractIngestor extends EventEmitter {
  async ingest(doc) {
    this.emit('start', doc.id);
    for (const [i, page] of doc.pages.entries()) {
      if (!page.trim()) {
        this.emit('error', new Error(`Trang ${i + 1} của ${doc.id} rỗng`));
        return;
      }
      this.emit('page', { docId: doc.id, index: i, length: page.length });
    }
    this.emit('done', doc.id);
  }
}

const ingestor = new ContractIngestor();
ingestor.on('start', (id) => console.log(`bắt đầu ${id}`));
ingestor.on('page', (p) => console.log(`  trang ${p.index + 1}: ${p.length} ký tự`));
ingestor.once('done', (id) => console.log(`xong ${id}`));
ingestor.on('error', (err) => console.error(`lỗi: ${err.message}`));

await ingestor.ingest({ id: 'HD-001', pages: ['Điều 1...', 'Điều 2...'] });
await ingestor.ingest({ id: 'HD-002', pages: ['Điều 1...', '  '] });
console.log('listener done còn lại:', ingestor.listenerCount('done')); // 0, vì once
```

Thử xoá dòng `ingestor.on('error', ...)`. Lần ingest thứ hai sẽ throw lỗi `Trang 2 của HD-002 rỗng` ra ngoài và làm dừng script.

### Rò rỉ listener và cách sửa

```js
// leak.mjs — chạy: node leak.mjs
import { EventEmitter } from 'node:events';

const configBus = new EventEmitter(); // sống suốt vòng đời app

function handleRequest(reqId) {
  // SAI: mỗi request thêm một listener vào emitter dùng chung và không bao giờ gỡ
  configBus.on('reload', () => console.log(`request ${reqId} thấy config mới`));
}

for (let i = 0; i < 11; i++) handleRequest(i);
// (node:...) MaxListenersExceededWarning: Possible EventEmitter memory leak detected.
// 11 reload listeners added to [EventEmitter]. MaxListeners is 10. ...
```

Sửa đúng gốc rễ: gỡ listener khi request kết thúc, thay vì gọi `setMaxListeners(0)`.

```js
// server.mjs — configBus giống ở trên
import http from 'node:http';
import { EventEmitter } from 'node:events';

const configBus = new EventEmitter();

http.createServer((req, res) => {
  const onReload = () => console.log('config mới');
  configBus.on('reload', onReload);
  res.on('close', () => configBus.off('reload', onReload)); // luôn chạy, kể cả khi client ngắt
  res.end('ok');
}).listen(3000);
```

Dùng `node --trace-warnings app.mjs` để in stack trace chỉ ra **dòng code** đã thêm listener thứ 11.

### await một sự kiện, có timeout và huỷ

```js
// signing.mjs — chạy: node signing.mjs
import { EventEmitter, once, on } from 'node:events';

const signing = new EventEmitter();

// 1) Chờ một sự kiện bằng await, có timeout
async function waitForSignature(contractId, ms) {
  const [signer] = await once(signing, `signed:${contractId}`, {
    signal: AbortSignal.timeout(ms),
  });
  return signer;
}

setTimeout(() => signing.emit('signed:HD-001', 'Nguyễn Văn A'), 50);
console.log('ký bởi:', await waitForSignature('HD-001', 1000));

setTimeout(() => signing.emit('signed:HD-002', 'Trần Thị B'), 500); // ký quá muộn
try {
  await waitForSignature('HD-002', 100);
} catch (err) {
  console.log('hết giờ:', err.name, err.cause?.name); // AbortError TimeoutError
}
console.log('listener còn lại:', signing.listenerCount('signed:HD-002')); // 0, tự dọn

// 2) Tiêu thụ một chuỗi sự kiện bằng for await
const ac = new AbortController();
setTimeout(() => {
  signing.emit('audit', { action: 'view', user: 'a' });
  signing.emit('audit', { action: 'sign', user: 'b' });
  signing.emit('audit', { action: 'stop', user: 'c' });
}, 10);

try {
  for await (const [entry] of on(signing, 'audit', { signal: ac.signal })) {
    console.log('audit:', entry.action, entry.user);
    if (entry.action === 'stop') ac.abort();
  }
} catch (err) {
  if (err.name !== 'AbortError') throw err;
}
```

`events.on` tự gom các sự kiện emit dồn dập vào buffer nội bộ, nên không mất sự kiện khi vòng `for await` đang bận. Đổi lại, buffer này **không giới hạn**. Nếu producer nhanh hơn consumer rất nhiều thì nên dùng stream có backpressure (xem bài Streams).

### Listener async và captureRejections

```js
// capture.mjs — chạy: node capture.mjs
import { EventEmitter } from 'node:events';

const bus = new EventEmitter({ captureRejections: true });

bus.on('uploaded', async (docId) => {
  throw new Error(`OCR thất bại cho ${docId}`);
});
bus.on('error', (err) => console.log('bắt được qua error:', err.message));

bus.emit('uploaded', 'HD-001');
```

Bỏ `{ captureRejections: true }` đi, process sẽ crash vì unhandled rejection, dù đã có listener `'error'`.

## Lỗi thường gặp

- **Không gắn listener `'error'`** cho stream, socket hoặc client thư viện. Một lỗi mạng thoáng qua có thể làm sập cả server.
- **Tắt cảnh báo bằng `setMaxListeners(0)`** thay vì tìm chỗ quên gỡ listener. Rò rỉ vẫn còn, chỉ là không ai biết nữa.
- **`off` với một hàm mới.** `emitter.off('x', () => ...)` không gỡ được gì, vì đó là tham chiếu khác. Phải lưu hàm vào biến.
- **Nghĩ `emit` là bất đồng bộ** và đặt việc nặng trong listener. Code gọi `emit` sẽ chờ tất cả listener chạy xong.
- **Emit trong constructor.** Lúc constructor chạy, chưa ai kịp gắn listener nên sự kiện bị mất. Dùng `process.nextTick(() => this.emit(...))` (xem bài Event loop).
- **Quên rằng timer của `AbortSignal.timeout()` không giữ process sống** (unref). Trong một script đứng một mình, nếu không còn gì khác chạy, process thoát trước khi timeout kịp bắn. Trong server thì không sao.
- **Dùng EventEmitter làm "message bus" giữa các service hoặc nhiều instance.** Nó chỉ sống trong một process. Chạy 3 pod thì sự kiện ở pod 1 không tới pod 2. Cần Redis pub/sub hoặc queue (xem bài BullMQ).

## Câu hỏi phỏng vấn

**1. `emitter.emit()` là đồng bộ hay bất đồng bộ? Hệ quả là gì?**

> Gợi ý: Đồng bộ. Các listener chạy ngay, theo thứ tự đăng ký, trên cùng call stack với `emit`. Hệ quả: listener nặng sẽ chặn caller và event loop; listener throw thì lỗi lan về caller và các listener sau bị bỏ qua; muốn tách ra thì listener tự `setImmediate` hoặc đẩy vào queue. Listener `async` thì `emit` không chờ Promise, nên lỗi của nó thành unhandled rejection nếu không bật `captureRejections`.

**2. Điều gì xảy ra khi emit `'error'` mà không có listener?**

> Gợi ý: EventEmitter throw chính lỗi đó (nếu tham số không phải `Error`, nó bọc thành lỗi `ERR_UNHANDLED_ERROR`). Vì stream/socket thường emit lỗi trong callback I/O nên không có `try/catch` nào bao quanh, dẫn tới `uncaughtException` và process chết. Luôn gắn `'error'` listener. Dùng `events.errorMonitor` nếu chỉ muốn quan sát mà không thay đổi hành vi.

**3. Bạn thấy `MaxListenersExceededWarning` trên production. Xử lý thế nào?**

> Gợi ý: Coi đây là dấu hiệu rò rỉ bộ nhớ. Chạy với `--trace-warnings` để lấy stack trace chỗ thêm listener. Thường gặp: gắn listener lên một emitter sống lâu (singleton, socket dùng chung, `process`) trong mỗi request hoặc mỗi vòng retry mà không gỡ. Sửa bằng cách gỡ listener khi xong việc (`off` trong `finally` hoặc khi `res` close), dùng `once`, hoặc dùng `events.once` với `AbortSignal`. Chỉ `setMaxListeners` khi số listener lớn là có chủ đích và có giới hạn.

**4. Làm sao await một sự kiện với timeout mà không rò rỉ listener?**

> Gợi ý: `await events.once(emitter, 'evt', { signal: AbortSignal.timeout(ms) })`. Khi timeout, Promise reject với `AbortError` (có `cause` là `TimeoutError`) và listener được gỡ tự động. Tự viết bằng `new Promise` + `setTimeout` thì phải nhớ gỡ cả listener sự kiện lẫn listener `'error'`, và `clearTimeout` khi thành công. Đây là chỗ hay rò rỉ.

**5. Khi nào không nên dùng EventEmitter?**

> Gợi ý: Khi sự kiện cần vượt ra ngoài một process (nhiều instance, nhiều service), cần bền vững (không mất khi crash), cần retry, hoặc producer nhanh hơn consumer. Lúc đó dùng message broker hoặc job queue (Redis pub/sub, BullMQ, Kafka) hoặc stream có backpressure. Trong một app NestJS, EventEmitter (hoặc `@nestjs/event-emitter`) phù hợp để tách module trong cùng process, ví dụ "hợp đồng đã ký" → gửi email, ghi audit log.

## Bài tập

1. Viết hàm `waitForEvent(emitter, name, ms)` **không** dùng `events.once`, chỉ dùng `new Promise`, `setTimeout`, `on`/`off`. Đảm bảo không còn listener nào sau khi resolve, reject hoặc timeout. Kiểm tra bằng `listenerCount`.
2. Viết server HTTP có một `configBus` dùng chung. Dùng `autocannon` gửi 1000 request với phiên bản có lỗi rò rỉ, quan sát cảnh báo và `process.memoryUsage().heapUsed`. Sửa lỗi rồi đo lại.
3. Mở rộng `ContractIngestor`: emit `'progress'` với phần trăm, và cho `ingest` nhận `AbortSignal` để huỷ giữa chừng.
4. Dùng `events.on` để đọc sự kiện `'audit'`, gom thành lô 100 bản ghi rồi "ghi DB" (giả lập bằng `setTimeout`). Nghĩ xem chuyện gì xảy ra nếu sự kiện đến nhanh hơn tốc độ ghi.

## Đọc thêm

- [Node.js API: Events](https://nodejs.org/api/events.html)
- [Node.js API: events.once(emitter, name, options)](https://nodejs.org/api/events.html#eventsonceemitter-name-options)
- [Node.js API: events.on(emitter, eventName, options)](https://nodejs.org/api/events.html#eventsonemitter-eventname-options)
- [Node.js API: Capture rejections of promises](https://nodejs.org/api/events.html#capture-rejections-of-promises)
- [Node.js: The Node.js Event emitter](https://nodejs.org/en/learn/asynchronous-work/the-nodejs-event-emitter)
