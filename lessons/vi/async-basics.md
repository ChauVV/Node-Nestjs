## Mục tiêu

- Hiểu ba thế hệ code bất đồng bộ trong Node: callback, Promise, async/await. Biết chuyển đổi qua lại giữa chúng.
- Chọn đúng `Promise.all`, `allSettled`, `race`, `any` cho từng tình huống.
- Phân biệt chạy tuần tự và chạy song song, và biết giới hạn số việc chạy đồng thời.
- Huỷ và đặt timeout cho tác vụ bằng `AbortController`/`AbortSignal`.

## Khái niệm

### Callback

API gốc của Node dùng quy ước **error-first callback**: tham số đầu là lỗi (`null` nếu thành công), tham số sau là kết quả. Callback có ba vấn đề:

- **Callback hell**: mỗi bước phụ thuộc bước trước lại lồng thêm một cấp.
- **Inversion of control**: bạn giao hàm của mình cho code khác. Code đó có thể gọi hai lần, hoặc không bao giờ gọi.
- Lỗi phải kiểm tra thủ công ở từng cấp. `try/catch` bên ngoài không bắt được lỗi ném trong callback.

### Promise

Promise là object đại diện cho **một giá trị sẽ có trong tương lai**. Nó có ba trạng thái: `pending`, `fulfilled`, `rejected`. Đã settle (fulfilled hoặc rejected) thì không đổi nữa, nên không còn chuyện "gọi hai lần". `.then()` luôn trả về Promise mới, nhờ vậy chain được. Callback của `.then` chạy trong **microtask queue**, chi tiết xem bài Event loop.

Hầu hết module core đã có bản Promise: `node:fs/promises`, `node:timers/promises`, `node:stream/promises`, `node:dns/promises`. Với API callback còn lại, dùng `util.promisify`. Với API kiểu sự kiện (chỉ chờ một lần), dùng `events.once(emitter, 'event')`.

### async/await

`async/await` là cú pháp viết Promise như code tuần tự:

- Hàm `async` **luôn trả về Promise**. `return x` tương đương resolve(x), `throw e` tương đương reject(e).
- `await` **tạm dừng hàm hiện tại**, không chặn thread. Event loop vẫn xử lý request khác trong lúc đó.
- Top-level `await` dùng được trong ESM.

### Tuần tự và song song

```js
// Tuần tự: tổng thời gian = a + b. Chỉ dùng khi b cần kết quả của a.
const a = await ocr(doc);
const b = await classify(doc);

// Song song: tổng thời gian = max(a, b)
const [a2, b2] = await Promise.all([ocr(doc), classify(doc)]);
```

Promise bắt đầu chạy **ngay khi được tạo**, không phải khi bị `await`. `Promise.all` không "khởi động" gì cả, nó chỉ chờ.

### Bốn hàm tổ hợp

| Hàm | Resolve khi | Reject khi | Dùng cho |
|---|---|---|---|
| `Promise.all` | Tất cả fulfilled (mảng kết quả theo thứ tự) | **Một cái bất kỳ** reject (fail-fast) | Các bước đều bắt buộc |
| `Promise.allSettled` | Tất cả settle, không bao giờ reject | Không bao giờ | Batch, cần báo cáo từng item |
| `Promise.race` | Cái **đầu tiên settle** fulfilled | Cái đầu tiên settle bị reject | Timeout kiểu cũ, lấy phản hồi nhanh nhất |
| `Promise.any` | Cái **đầu tiên fulfilled** | Tất cả reject (`AggregateError`) | Gọi nhiều mirror/provider, lấy cái thành công đầu tiên |

Lưu ý quan trọng: khi `Promise.all` reject hoặc `race` có kết quả, **các Promise còn lại vẫn tiếp tục chạy**. Promise không có cơ chế huỷ. Muốn dừng thật thì phải dùng `AbortSignal`.

### AbortController và AbortSignal

Đây là cơ chế huỷ chuẩn, dùng chung giữa trình duyệt và Node. `fetch`, `timers/promises`, `fs.readFile`, `stream.pipeline`, `events.once` và nhiều SDK (OpenAI, Anthropic, AWS) đều nhận `signal`.

- `new AbortController()` tạo cặp `controller`/`controller.signal`. Gọi `controller.abort(reason)` để huỷ.
- `AbortSignal.timeout(ms)` tạo signal tự huỷ sau `ms`, với lý do là `TimeoutError`.
- `AbortSignal.any([s1, s2])` huỷ khi một trong các signal huỷ. Ví dụ: user bấm huỷ **hoặc** quá thời gian.
- Trong hàm của bạn: gọi `signal.throwIfAborted()` giữa các bước, và truyền tiếp `signal` xuống mọi API con.

## Ví dụ

Ba phong cách đọc cùng một file:

```js
// styles.mjs — chạy: node styles.mjs
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const file = import.meta.filename; // đọc chính file này

// 1. Callback error-first
fs.readFile(file, 'utf8', (err, text) => {
  if (err) return console.error('lỗi:', err.message);
  console.log('callback:', text.length);
});

// 2. promisify một API callback
const readFileP = promisify(fs.readFile);
readFileP(file, 'utf8').then((text) => console.log('promisify:', text.length));

// 3. async/await với API promise có sẵn
const text = await readFile(file, 'utf8');
console.log('await:', text.length);
```

So sánh các hàm tổ hợp, giả lập pipeline xử lý hợp đồng:

```js
// combinators.mjs
import { setTimeout as sleep } from 'node:timers/promises';

const ocr = () => sleep(300, 'ocr ok');
const classify = () => sleep(200, 'classify ok');
const failing = async () => {
  await sleep(100);
  throw new Error('virus scan lỗi');
};

console.time('tuần tự');
await ocr();
await classify();
console.timeEnd('tuần tự'); // ~500ms

console.time('song song');
await Promise.all([ocr(), classify()]);
console.timeEnd('song song'); // ~300ms

try {
  await Promise.all([ocr(), failing()]);
} catch (err) {
  console.log('all:', err.message); // reject sau ~100ms, ocr() vẫn chạy tiếp
}

const results = await Promise.allSettled([ocr(), failing()]);
console.log(results.map((r) => r.status)); // [ 'fulfilled', 'rejected' ]

console.log(await Promise.race([ocr(), classify()])); // 'classify ok'

try {
  await Promise.any([failing(), failing()]);
} catch (err) {
  console.log(err.constructor.name, err.errors.length); // AggregateError 2
}
```

Timeout và huỷ bằng `AbortSignal`:

```js
// abort.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function summarize(docId, { signal } = {}) {
  for (let page = 1; page <= 10; page++) {
    signal?.throwIfAborted(); // dừng giữa các bước nếu đã bị huỷ
    await sleep(50, undefined, { signal }); // giả lập gọi LLM cho từng trang
  }
  return `summary of ${docId}`;
}

try {
  await summarize('HD-001', { signal: AbortSignal.timeout(120) });
} catch (err) {
  console.log(err.name, err.cause?.name); // AbortError TimeoutError
}

// Huỷ khi user huỷ HOẶC quá 2 giây
const userAc = new AbortController();
const signal = AbortSignal.any([userAc.signal, AbortSignal.timeout(2000)]);
console.log(await summarize('HD-002', { signal })); // summary of HD-002
```

Giới hạn số việc chạy đồng thời, ví dụ khi gọi API OCR có rate limit. Đây là pattern worker pool không cần thư viện:

```js
// limit.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++; // an toàn vì JS chạy trên một thread
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const docs = Array.from({ length: 10 }, (_, i) => `HD-${i + 1}`);
console.time('10 docs, limit 3');
await mapLimit(docs, 3, async (id) => {
  await sleep(100); // giả lập gọi API
  return id.toLowerCase();
});
console.timeEnd('10 docs, limit 3'); // ~400ms: 4 đợt × 100ms
```

Trong production, thư viện `p-limit` (`npm i p-limit`) làm đúng việc này. Khi cần retry, lưu trạng thái và chạy qua nhiều process, chuyển sang job queue (xem bài Background job với BullMQ).

## Lỗi thường gặp

- **`array.forEach(async (x) => { await ... })`.** `forEach` bỏ qua Promise trả về, nên code phía sau chạy trước khi xong việc và lỗi thành unhandled rejection. Dùng `for...of` nếu cần tuần tự, hoặc `Promise.all(array.map(...))` nếu cần song song.
- **`await` trong vòng lặp cho các việc độc lập.** 100 file × 50ms = 5 giây, trong khi song song có giới hạn chỉ mất vài trăm ms.
- **`Promise.all` trên 10.000 phần tử không giới hạn.** Bạn sẽ mở 10.000 kết nối DB/HTTP cùng lúc, cạn connection pool hoặc bị rate limit. Dùng `mapLimit`/`p-limit`.
- **Tưởng `Promise.race` timeout là đã huỷ được tác vụ.** Tác vụ vẫn chạy và vẫn tốn tiền gọi LLM. Phải truyền `signal`.
- **Quên `await`/`return`.** Hàm trả về trước khi việc xong, và lỗi thoát khỏi `try/catch`. Bật rule `@typescript-eslint/no-floating-promises`.
- **Tự bọc `new Promise` quanh code đã là Promise** (anti-pattern "explicit construction"). Chỉ dùng `new Promise` để bọc API callback/sự kiện chưa có bản Promise.

## Câu hỏi phỏng vấn

**1. So sánh `Promise.all`, `allSettled`, `race`, `any`. Khi `Promise.all` reject, các Promise khác ra sao?**

> Gợi ý: `all` fail-fast, reject ngay với lỗi đầu tiên. `allSettled` luôn resolve với mảng `{status, value|reason}`. `race` lấy cái settle đầu tiên, kể cả reject. `any` lấy cái fulfilled đầu tiên, và chỉ reject với `AggregateError` khi tất cả fail. Khi `all` reject, các Promise còn lại **vẫn chạy**: Promise không huỷ được, kết quả của chúng chỉ bị bỏ đi. Lỗi sau đó của chúng không gây unhandled rejection vì `all` đã gắn handler. Muốn dừng thật thì phải truyền chung một `AbortSignal` và abort trong `catch`.

**2. Bạn cần xử lý 5.000 file PDF qua một API OCR giới hạn 10 request đồng thời. Thiết kế thế nào?**

> Gợi ý: Không `Promise.all` cả 5.000. Dùng worker pool hoặc `p-limit` với concurrency 10. Mỗi item có timeout (`AbortSignal.timeout`) và retry với exponential backoff cho lỗi tạm thời (429, 5xx). Dùng `allSettled` hoặc thu lỗi theo từng item để một file hỏng không làm hỏng cả batch. Nếu job dài hoặc cần sống sót qua restart, đưa vào queue (BullMQ) có lưu trạng thái, idempotency key, và dead-letter cho item fail nhiều lần.

**3. Làm sao đặt timeout cho một tác vụ async và thực sự huỷ được nó?**

> Gợi ý: Cách cũ là `Promise.race([task, sleep(ms).then(() => { throw ... })])`, nhưng nó chỉ ngừng *chờ*, tác vụ vẫn chạy. Cách đúng là truyền `AbortSignal.timeout(ms)` vào tác vụ. Tác vụ phải truyền tiếp signal xuống `fetch`/SDK/DB driver và gọi `throwIfAborted()` giữa các bước. Kết hợp với huỷ từ user, hoặc với `req` đóng kết nối, bằng `AbortSignal.any`. Phân biệt lỗi qua `err.name`: `TimeoutError` hoặc `AbortError`.

**4. `async/await` khác gì Promise? Hàm async trả về gì khi `throw`?**

> Gợi ý: async/await chỉ là cú pháp trên Promise, không tạo thread mới. Hàm async luôn trả về Promise. `throw` bên trong biến thành rejection của Promise đó. `await` một giá trị không phải Promise vẫn nhường lượt qua microtask. Ưu điểm: dùng được `try/catch`, vòng lặp, stack trace async (V8 có zero-cost async stack trace). Nhược điểm: dễ vô tình viết tuần tự những việc lẽ ra chạy song song.

**5. Khi nào không dùng được Promise mà phải dùng callback hoặc EventEmitter?**

> Gợi ý: Promise chỉ settle **một lần**. Những nguồn phát nhiều giá trị theo thời gian (kết nối WebSocket, stream dữ liệu, file watcher, tiến trình job) phù hợp với EventEmitter hoặc async iterator (`for await...of`). Ví dụ: `events.on(emitter, 'data')`, hoặc stream là async iterable. Khi chỉ cần chờ sự kiện đầu tiên thì dùng `events.once`.

## Bài tập

1. Viết lại một đoạn callback lồng ba cấp (đọc file cấu hình, đọc file hợp đồng, ghi file kết quả) bằng async/await với `node:fs/promises`.
2. Viết hàm `withTimeout(fn, ms)` nhận `fn(signal)`. Hàm phải huỷ thật sự khi quá giờ, và phân biệt được lỗi timeout với lỗi của `fn`.
3. Viết `retry(fn, { retries, baseMs, signal })` với exponential backoff và jitter. Dừng ngay khi `signal` bị abort.
4. Thêm đếm `running` vào `mapLimit` và dùng `assert` kiểm tra không lúc nào vượt quá `limit`.
5. Dùng `Promise.any` gọi ba "mirror" giả lập có độ trễ ngẫu nhiên. Khi có kết quả đầu tiên, abort hai cái còn lại.

## Đọc thêm

- [Node.js Learn: Discover Promises in Node.js](https://nodejs.org/en/learn/asynchronous-work/discover-promises-in-nodejs)
- [Node.js: util.promisify](https://nodejs.org/api/util.html#utilpromisifyoriginal)
- [Node.js: Timers Promises API](https://nodejs.org/api/timers.html#timers-promises-api)
- [Node.js: Class AbortController / AbortSignal](https://nodejs.org/api/globals.html#class-abortcontroller)
- [MDN: Promise](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)
