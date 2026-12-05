## Mục tiêu

- Biết lỗi được truyền đi thế nào trong từng kiểu code: đồng bộ, callback, Promise/async, EventEmitter.
- Phân biệt **operational error** và **programmer error**, và cách xử lý đúng cho từng loại.
- Thiết kế được hệ thống class lỗi riêng có `code`, `status`, `cause`.
- Hiểu `unhandledRejection`/`uncaughtException` và lý do không được "nuốt" lỗi để chạy tiếp.

## Khái niệm

### Lỗi đi đường nào?

| Kiểu code | Cách lỗi được báo | Cách bắt |
|---|---|---|
| Đồng bộ | `throw` | `try/catch` |
| Callback | Tham số `err` đầu tiên | `if (err) ...` ở **từng** callback |
| Promise / async | Rejection | `await` trong `try/catch`, hoặc `.catch()` |
| EventEmitter / stream | Sự kiện `'error'` | `emitter.on('error', ...)`, `stream.pipeline` |

Một số quy tắc:

- `try/catch` chỉ bắt được lỗi **xảy ra trong lúc nó đang chạy**. Lỗi ném trong callback chạy sau (ví dụ callback của `fs.readFile`) đã thoát khỏi `try` từ lâu, và trở thành `uncaughtException`.
- EventEmitter phát `'error'` mà không có listener thì Node **ném lỗi đó ra**, thường làm crash process (xem bài EventEmitter).
- Chỉ `throw` object `Error`, không ném string. Chỉ `Error` mới có `stack`, `cause`, và được logger/APM hiểu đúng.

### Lỗi hệ thống và `err.code`

Lỗi từ OS/libuv có `code` (`ENOENT`, `EACCES`, `ECONNREFUSED`, `ETIMEDOUT`, `EADDRINUSE`), `syscall`, `path`. Lỗi từ Node có `code` dạng `ERR_*`. **Kiểm tra bằng `err.code`, không so `err.message`**, vì message có thể đổi giữa các phiên bản.

### Operational và programmer error

Đây là cách phân loại kinh điển từ Joyent, và là câu hỏi phỏng vấn rất hay gặp:

| | Operational error | Programmer error |
|---|---|---|
| Bản chất | Sự cố **dự đoán được** khi chạy | **Bug** trong code |
| Ví dụ | File không tồn tại, input sai, API LLM trả 503, DB timeout, user không có quyền | `undefined is not a function`, sai kiểu tham số, quên `await`, vi phạm invariant |
| Xử lý | Retry, trả 4xx/5xx có nghĩa, fallback, log mức warn | Không cố "chữa". Log mức fatal, **crash và để process manager restart**, rồi sửa code |

Lý do phải crash với programmer error: sau một lỗi không lường trước, state trong memory (connection, transaction dở dang, cache) **không còn đáng tin**. Chạy tiếp có thể làm hỏng dữ liệu, ví dụ ghi nhầm hợp đồng của khách A cho khách B. Đó là thứ tệ hơn nhiều so với vài giây downtime.

### Class lỗi riêng và `cause`

Tạo một lớp gốc `AppError` cho mọi operational error, mang theo `code` (cho máy đọc) và `status` (cho tầng HTTP). Tầng domain ném lỗi domain. Chỉ **tầng biên** (Express error middleware, NestJS exception filter) mới chuyển lỗi thành HTTP response.

`cause` (ES2022): `new Error(msg, { cause: err })` bọc lỗi cấp thấp mà vẫn giữ nguyên lỗi gốc. Log có đủ chuỗi nguyên nhân, còn message trả cho client thì vẫn sạch.

### Lưới an toàn ở cấp process

- **`unhandledRejection`**: Promise bị reject mà không ai bắt. Từ Node 15, mặc định (`--unhandled-rejections=throw`) Node ném nó thành uncaught exception và **process thoát với code 1**.
- **`uncaughtException`**: lỗi đồng bộ không ai bắt. Gắn listener cho sự kiện này nghĩa là bạn **tắt hành vi crash mặc định**. Bạn phải tự `process.exit(1)` sau khi log.
- **`uncaughtExceptionMonitor`**: chỉ quan sát (ví dụ gửi lên Sentry), không đổi hành vi crash. Đây là chỗ an toàn để gắn telemetry.

## Ví dụ

Class lỗi riêng có `cause`:

```js
// custom.mjs — chạy: node custom.mjs
import { readFile } from 'node:fs/promises';

class AppError extends Error {
  constructor(message, { code, status = 500, cause, details } = {}) {
    super(message, { cause });
    this.name = new.target.name; // tên của class con thực sự
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

class DocumentNotFoundError extends AppError {
  constructor(docId, options) {
    super(`Document ${docId} not found`, { code: 'DOC_NOT_FOUND', status: 404, ...options });
  }
}

async function loadContract(docId) {
  try {
    return await readFile(`./contracts/${docId}.json`, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new DocumentNotFoundError(docId, { cause: err });
    throw new AppError('Cannot load contract', { code: 'DOC_LOAD_FAILED', cause: err });
  }
}

try {
  await loadContract('HD-404');
} catch (err) {
  console.log(err instanceof AppError, err.name, err.code, err.status);
  // true DocumentNotFoundError DOC_NOT_FOUND 404
  console.log(err.cause.code, err.cause.syscall); // ENOENT open
  console.log(err); // util.inspect in cả chuỗi [cause]
}
```

`return` và `return await` bên trong `try`:

```js
// return-await.mjs
const fail = async () => {
  throw new Error('db down');
};

async function withoutAwait() {
  try {
    return fail(); // Promise bị trả thẳng ra ngoài, catch không thấy lỗi
  } catch {
    return 'fallback';
  }
}

async function withAwait() {
  try {
    return await fail(); // lỗi được ném ra ngay trong try
  } catch {
    return 'fallback';
  }
}

console.log(await withAwait()); // fallback
console.log(await withoutAwait().catch((e) => `leaked: ${e.message}`)); // leaked: db down
```

Unhandled rejection làm crash process:

```js
// crash.mjs — chạy: node crash.mjs; echo "exit code: $?"
async function indexDocument() {
  throw new Error('embedding API 503');
}

indexDocument(); // quên await/catch
setTimeout(() => console.log('dòng này không bao giờ chạy'), 100);
// In stack trace, rồi: exit code: 1
```

Lưới an toàn cuối cùng ở entrypoint. Nhiệm vụ của nó là log rồi thoát, không phải cứu process:

```js
// handlers.mjs
process.on('unhandledRejection', (reason) => {
  throw reason; // đưa về chung một đường xử lý với uncaughtException
});

process.on('uncaughtException', (err, origin) => {
  console.error(`[fatal] ${origin}:`, err);
  // flush logger, đóng server nếu kịp (xem bài Vòng đời process, graceful shutdown)
  process.exit(1);
});

Promise.reject(new Error('quên catch'));
// [fatal] uncaughtException: Error: quên catch ...   (exit code 1)
```

## Lỗi thường gặp

- **`catch (e) {}` rỗng, hoặc chỉ `console.log(e)` rồi chạy tiếp như chưa có gì.** Lỗi bị nuốt, và bạn chỉ phát hiện khi dữ liệu đã sai.
- **Listener `unhandledRejection` chỉ log mà không thoát.** Process sống tiếp với state hỏng, đúng thứ mà mặc định của Node đang cố tránh.
- **Bọc lỗi mà mất lỗi gốc**: `throw new Error('Upload failed')` không có `cause`. Lúc debug lúc 3 giờ sáng bạn không biết vì sao nó fail.
- **Trả thẳng `err.message` hoặc stack cho client.** Lộ đường dẫn, câu SQL, tên bảng. Client chỉ nhận `code` + message an toàn. Chi tiết chỉ ghi vào log.
- **Retry cả programmer error.** Retry một `TypeError` 5 lần vẫn ra `TypeError`. Chỉ retry lỗi tạm thời: timeout, 429, 503, `ECONNRESET`.
- **`instanceof` qua ranh giới package**: hai bản của cùng thư viện cho hai class khác nhau (xem dual package hazard trong bài CommonJS và ES Modules). Kiểm tra `err.code` hoặc `err.name` an toàn hơn.
- **Ném lỗi trong callback hoặc `setTimeout`, rồi mong `try/catch` bên ngoài bắt được.**

## Câu hỏi phỏng vấn

**1. Operational error khác programmer error thế nào? Bạn xử lý mỗi loại ra sao?**

> Gợi ý: Operational error là sự cố dự đoán được của môi trường hoặc input: network, file thiếu, input sai, dịch vụ ngoài lỗi. Xử lý tại chỗ bằng retry/backoff, fallback, trả mã lỗi phù hợp (400/404/409/503), log mức warn. Programmer error là bug. Không thể "xử lý" ở runtime, vì state đã không còn đáng tin. Cách đúng là log fatal, thoát process, để orchestrator (Kubernetes, PM2, systemd) restart, chạy nhiều instance để không downtime, rồi sửa code. Phân biệt bằng hệ thống class: mọi thứ không phải `AppError` thì coi là bug và trả 500 chung chung.

**2. Chuyện gì xảy ra khi có unhandled rejection trong Node 22? Có nên dùng `process.on('uncaughtException')` để giữ server sống?**

> Gợi ý: Từ Node 15, mặc định là `throw`: rejection không ai bắt sẽ thành uncaught exception, process in stack rồi thoát với code 1. Không nên giữ process sống. `uncaughtException` chỉ dùng để log/flush đồng bộ rồi `process.exit(1)`. Với telemetry, `uncaughtExceptionMonitor` tốt hơn vì không đổi hành vi crash. Tính sẵn sàng (availability) phải đến từ nhiều replica và restart nhanh, không đến từ việc nuốt lỗi.

**3. `return promise` và `return await promise` trong `try/catch` khác nhau thế nào?**

> Gợi ý: Không có `await`, Promise được trả ra ngoài trước khi settle. Nếu nó reject thì `catch` và `finally` của hàm hiện tại không thấy lỗi, và `finally` có thể chạy trước khi tác vụ thật sự xong (ví dụ release connection quá sớm). Có `await` thì lỗi ném ra ngay trong `try`. Ngoài `try` thì hai cách gần như tương đương, nhưng `return await` cho stack trace async đầy đủ hơn. Vì vậy nhiều team quy định luôn viết `return await`.

**4. Bạn thiết kế việc xử lý lỗi cho một REST API thế nào?**

> Gợi ý: (1) Có hệ class: `AppError` gốc với `code`, `status`, `details`, và các lớp con domain (`DocumentNotFoundError`, `ContractLockedError`). (2) Service ném lỗi domain, không biết gì về HTTP. (3) Một chỗ duy nhất ở biên (NestJS exception filter / Express error middleware) chuyển lỗi thành response chuẩn, ví dụ RFC 9457 Problem Details: `{ type, title, status, detail, code, requestId }`. (4) Lỗi không phải `AppError` thì trả 500 chung chung, log đầy đủ kèm `cause` và request ID. (5) Không lộ stack hay message nội bộ. (6) Gắn `cause` khi bọc lỗi để giữ chuỗi nguyên nhân.

**5. Lỗi trong callback, EventEmitter và stream được truyền đi thế nào?**

> Gợi ý: Callback: qua tham số `err`, phải kiểm tra ở từng callback; `throw` bên trong sẽ thành uncaught exception. EventEmitter: qua sự kiện `'error'`; không có listener thì Node ném lỗi đó. Stream: mỗi stream phát `'error'` riêng, `.pipe()` **không** chuyển lỗi giữa các stream và không dọn dẹp. Vì vậy dùng `stream.pipeline` (hoặc `node:stream/promises`) để có một điểm bắt lỗi duy nhất và tự `destroy` mọi stream khi một stream fail.

## Bài tập

1. Viết `AppError` và ba lớp con: `ValidationError` (400, có `details` là danh sách field lỗi), `DocumentNotFoundError` (404), `UpstreamError` (502, bọc lỗi gọi API ngoài qua `cause`). Viết hàm `toHttpResponse(err)` trả `{ status, body }`, với lỗi lạ thì trả 500 và không lộ message.
2. Chạy `crash.mjs` với `--unhandled-rejections=warn` và `--unhandled-rejections=strict`. Ghi lại khác biệt về output và exit code.
3. Tìm trong project NestJS của bạn mọi `catch` không ném lại lỗi và cũng không trả về giá trị có nghĩa. Sửa ít nhất một chỗ.
4. Viết hàm `retry(fn)` chỉ retry khi `err.code` thuộc `['ECONNRESET', 'ETIMEDOUT']` hoặc `err.status` là 429/503, còn lại ném ngay. Viết test bằng `node:test`.

## Đọc thêm

- [Node.js: Errors](https://nodejs.org/api/errors.html)
- [Node.js: process event 'unhandledRejection'](https://nodejs.org/api/process.html#event-unhandledrejection)
- [Node.js: Warning: using 'uncaughtException' correctly](https://nodejs.org/api/process.html#warning-using-uncaughtexception-correctly)
- [Node.js CLI: --unhandled-rejections](https://nodejs.org/api/cli.html#--unhandled-rejectionsmode)
- [MDN: Error cause](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause)
