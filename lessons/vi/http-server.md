## Mục tiêu

- Hiểu `http.createServer`, hai object `req` (`IncomingMessage`) và `res` (`ServerResponse`), và vòng đời của một request/response.
- Tự viết routing, parse URL và query string bằng `URL`, đọc body JSON có giới hạn kích thước.
- Trả status code và header đúng (404, 405, 413, 415...), xử lý lỗi tập trung để một request lỗi không kéo sập cả server.
- Biết các timeout và keep-alive của server, và hiểu framework như Express/NestJS đang làm thay bạn những gì.

## Khái niệm

### Server, request và response

`http.createServer(handler)` tạo một `http.Server`. Đây là một `net.Server` (TCP) có thêm bộ parse HTTP, đồng thời là một EventEmitter: `handler` chính là listener của sự kiện `'request'`. Với mỗi request, Node gọi `handler(req, res)`:

| Object | Class | Bản chất | Hay dùng |
|---|---|---|---|
| `req` | `http.IncomingMessage` | **Readable stream** chứa body | `req.method`, `req.url`, `req.headers`, `for await (const chunk of req)` |
| `res` | `http.ServerResponse` | **Writable stream** | `res.statusCode`, `res.setHeader()`, `res.writeHead()`, `res.write()`, `res.end()`, `res.headersSent` |

Một vài điều cần nhớ:

- `req.url` chỉ có **path + query** (`/contracts?status=signed`), không có scheme và host.
- Key trong `req.headers` luôn **viết thường** (`content-type`, không phải `Content-Type`). Riêng `set-cookie` luôn là mảng.
- `server.listen(port)` không truyền host thì nghe trên mọi network interface. Truyền `'127.0.0.1'` để chỉ nhận kết nối từ máy local. `listen(0)` để OS tự chọn port trống, rất tiện khi viết test.

### Vòng đời của response

- Status và header bị **chốt** khi gọi `writeHead()`, hoặc ngầm định ở lần `write()`/`end()` đầu tiên. Sau đó (`res.headersSent === true`), gọi `setHeader`/`writeHead` sẽ ném `ERR_HTTP_HEADERS_SENT`.
- Mỗi response phải `end()` **đúng một lần**. Quên `end()` thì client treo tới khi timeout. Gọi `write()` sau `end()` thì gặp `ERR_STREAM_WRITE_AFTER_END`.
- `res.end(body)` khi header chưa chốt: Node tự tính `Content-Length`. Gọi `res.write()` nhiều lần mà không đặt `Content-Length` thì HTTP/1.1 dùng `Transfer-Encoding: chunked`, phù hợp để stream dữ liệu dài (xem bài Streams).
- `Content-Length` là số **byte**, không phải số ký tự: `'Hợp đồng'.length` là 8, nhưng `Buffer.byteLength('Hợp đồng')` là 13.

### URL, query string và routing

`req.url` là chuỗi tương đối, nên parse bằng WHATWG `URL` với một base giả: `new URL(req.url, 'http://localhost')`. Sau đó dùng `url.pathname` và `url.searchParams.get('status')`. Đừng dùng `url.parse()` cũ (deprecated) hay tự `split('?')`. Base chỉ để parse: đừng lấy host từ header `Host` để dựng link hay kiểm tra bảo mật, vì client muốn gửi gì cũng được.

Routing chỉ là so khớp **method + pathname** rồi gọi hàm tương ứng. Hai trường hợp hay bị trả sai:

- Path không tồn tại: **404**.
- Path tồn tại nhưng method không hỗ trợ (ví dụ `DELETE /contracts`): **405**, kèm header `Allow: GET, POST`.

### Đọc body

`req` là stream: body đến thành nhiều chunk `Buffer`, và **không có** sẵn `req.body` như trong Express. Bạn phải tự đọc:

1. Kiểm tra `content-type`. Không phải `application/json` thì trả **415**.
2. Đọc từng chunk bằng `for await`, cộng dồn kích thước. Vượt giới hạn thì dừng ngay và trả **413**. Không giới hạn thì một request 2GB là đủ làm process hết RAM.
3. `Buffer.concat(chunks)` rồi `JSON.parse` trong `try/catch`. JSON sai thì trả **400**.

`node:stream/consumers` có sẵn `json(req)`, `text(req)`, nhưng **không giới hạn kích thước**. Với file upload lớn, đừng gom vào RAM mà stream thẳng xuống đĩa hoặc S3 (xem bài Streams).

### Lỗi trong handler

Handler ném lỗi đồng bộ thì thành `uncaughtException`. Handler `async` bị reject thì thành `unhandledRejection`. Cả hai đều **làm crash process**, kéo theo mọi request khác đang xử lý (xem bài Xử lý lỗi trong code bất đồng bộ). Vì vậy:

- Bọc toàn bộ việc xử lý request trong **một** `try/catch` ngoài cùng. Lỗi đã biết (`HttpError`) thì trả đúng status. Lỗi lạ là bug: log đầy đủ, trả 500 chung chung, không lộ stack.
- Nếu header đã gửi mà vẫn lỗi (đang stream dở), không thể đổi sang 500 nữa. Chỉ còn cách `res.destroy(err)` để client biết response bị cắt.

### Keep-alive và timeout

HTTP/1.1 mặc định dùng **keep-alive**: sau một response, TCP connection được giữ lại để client gửi request tiếp, đỡ tốn chi phí bắt tay TCP/TLS. Server có các timeout sau (mặc định trên Node 22):

| Thuộc tính | Mặc định | Ý nghĩa |
|---|---|---|
| `server.headersTimeout` | 60s | Thời gian tối đa để nhận đủ header. Hết giờ thì trả 408 và đóng kết nối |
| `server.requestTimeout` | 300s | Thời gian tối đa để nhận xong **cả request** (header + body). Hết giờ thì trả 408 |
| `server.keepAliveTimeout` | 5s | Connection keep-alive rảnh bao lâu thì server đóng |
| `server.timeout` | 0 (tắt) | Socket không hoạt động bao lâu thì bị coi là timeout |

Bẫy kinh điển khi chạy sau load balancer: nếu `keepAliveTimeout` của Node **ngắn hơn** idle timeout của load balancer (AWS ALB mặc định 60s), Node có thể đóng connection đúng lúc LB đang gửi request mới vào đó. Client nhận **502** lẻ tẻ, không có quy luật. Hãy đặt `keepAliveTimeout` của Node lớn hơn của LB.

### Framework làm gì thay bạn?

Express, Fastify và NestJS (mặc định chạy trên Express) đều dựng trên chính `http.createServer`. Những gì bạn tự viết trong bài này là thứ framework cho sẵn: router có tham số (`/contracts/:id`), body parser có giới hạn (`express.json({ limit: '1mb' })`), middleware, error handler tập trung. Hiểu tầng `node:http` giúp bạn debug những lỗi framework không che được: `ERR_HTTP_HEADERS_SENT`, request treo, 502 sau load balancer.

## Ví dụ

Server tối giản, tự gọi chính nó bằng `fetch` (có sẵn từ Node 18) nên không cần curl:

```js
// hello.mjs — chạy: node hello.mjs
import http from 'node:http';
import { once } from 'node:events';

const server = http.createServer((req, res) => {
  // req: IncomingMessage (Readable stream), res: ServerResponse (Writable stream)
  res.setHeader('content-type', 'application/json; charset=utf-8');
  // req.url chỉ có path + query; key của req.headers luôn viết thường
  res.end(JSON.stringify({ method: req.method, url: req.url, ua: req.headers['user-agent'] }));
});

server.listen(0); // port 0: OS tự chọn port trống, tiện khi test
await once(server, 'listening');
const res = await fetch(`http://127.0.0.1:${server.address().port}/contracts?page=2`);
console.log(res.status, await res.json()); // 200 { method: 'GET', url: '/contracts?page=2', ua: 'node' }
server.close();
```

REST API nhỏ cho hợp đồng: routing, đọc body JSON có giới hạn, xử lý lỗi tập trung:

```js
// contracts-api.mjs — chạy: node contracts-api.mjs
// thử: curl -i "http://localhost:3000/contracts?status=signed"
//      curl -i -X POST http://localhost:3000/contracts -H 'content-type: application/json' -d '{"title":"NDA với Acme"}'
//      curl -i -X DELETE http://localhost:3000/contracts   (405, kèm header allow: GET, POST)
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const MAX_BODY = 1024 * 1024; // 1MB
const contracts = new Map([
  ['HD-001', { id: 'HD-001', title: 'Hợp đồng thuê văn phòng', status: 'signed' }],
]);

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    Object.assign(this, { status, code, headers });
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  const length = Buffer.byteLength(body); // số byte, không phải số ký tự
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': length, ...headers });
  res.end(body);
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Chỉ nhận application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Body quá lớn', { connection: 'close' });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Body không phải JSON hợp lệ');
  }
}

function listContracts(req, res, { url }) {
  const status = url.searchParams.get('status'); // ?status=signed
  const items = [...contracts.values()].filter((c) => !status || c.status === status);
  sendJson(res, 200, { items });
}

function getContract(req, res, { params }) {
  const contract = contracts.get(params.id);
  if (!contract) throw new HttpError(404, 'NOT_FOUND', `Contract ${params.id} not found`);
  sendJson(res, 200, contract);
}

async function createContract(req, res) {
  const body = await readJson(req);
  if (typeof body?.title !== 'string' || body.title.trim() === '') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'title là bắt buộc');
  }
  const contract = { id: `HD-${randomUUID().slice(0, 8)}`, title: body.title.trim(), status: 'draft' };
  contracts.set(contract.id, contract);
  sendJson(res, 201, contract, { location: `/contracts/${contract.id}` });
}

// Bảng route: method + regex có named group cho tham số
const routes = [
  { method: 'GET', path: /^\/contracts$/, handler: listContracts },
  { method: 'POST', path: /^\/contracts$/, handler: createContract },
  { method: 'GET', path: /^\/contracts\/(?<id>[\w-]+)$/, handler: getContract },
];

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost'); // base chỉ để parse, đừng dùng Host header
  const matched = routes.filter((r) => r.path.test(url.pathname));
  if (matched.length === 0) throw new HttpError(404, 'NOT_FOUND', 'Route không tồn tại');
  const route = matched.find((r) => r.method === req.method);
  if (!route) {
    const allow = matched.map((r) => r.method).join(', ');
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Chỉ hỗ trợ ${allow}`, { allow });
  }
  const params = url.pathname.match(route.path).groups ?? {};
  await route.handler(req, res, { url, params });
}

const server = http.createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (err) {
    if (res.headersSent) return res.destroy(err); // đã gửi header thì không đổi status được nữa
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { code: err.code, message: err.message }, err.headers);
    }
    console.error(err); // bug: log đầy đủ, nhưng client chỉ nhận 500 chung chung
    sendJson(res, 500, { code: 'INTERNAL', message: 'Internal Server Error' });
  }
});

server.listen(3000, () => console.log('http://localhost:3000'));
```

Log từng request, phát hiện client ngắt kết nối giữa chừng, và cấu hình timeout:

```js
// server-options.mjs — chạy: node server-options.mjs
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const server = http.createServer(async (req, res) => {
  const start = performance.now();
  const ac = new AbortController();
  // 'close' chạy khi response xong, HOẶC khi client ngắt kết nối giữa chừng
  res.on('close', () => {
    if (!res.writableFinished) ac.abort(); // client bỏ đi trước khi nhận xong: dừng việc đang làm
    const result = res.writableFinished ? res.statusCode : 'aborted';
    console.log(`${req.method} ${req.url} ${result} ${(performance.now() - start).toFixed(1)}ms`);
  });

  if (req.url === '/report') {
    // giả lập tạo báo cáo chậm; client bỏ đi thì sleep bị abort và ta dừng luôn
    const done = await sleep(3000, true, { signal: ac.signal }).catch(() => false);
    if (!done) return;
  }
  res.end('ok\n');
});

server.requestTimeout = 30_000;   // tối đa 30s để nhận xong cả request
server.keepAliveTimeout = 65_000; // lớn hơn idle timeout của load balancer (AWS ALB: 60s)
server.listen(3000, '127.0.0.1', () => console.log('http://127.0.0.1:3000'));
```

Chạy `curl -m 1 http://127.0.0.1:3000/report`: curl bỏ cuộc sau 1 giây, server in `GET /report aborted 1004.2ms` và dừng luôn việc tạo báo cáo, thay vì làm tiếp cho một client không còn chờ. Cách tắt server cho đúng (`server.close()`, chờ request đang chạy xong) xem bài Vòng đời process, graceful shutdown.

## Lỗi thường gặp

- **Quên `res.end()` ở một nhánh `if`.** Client treo cho tới khi timeout. Ngược lại, gửi response hai lần (thiếu `return` sau `res.end()`) thì gặp `ERR_HTTP_HEADERS_SENT`.
- **Handler `async` không có `try/catch` bọc ngoài.** Một request gửi JSON sai là đủ làm crash cả server, cùng mọi request khác đang chạy.
- **Đọc body không giới hạn kích thước**, hoặc dùng `json(req)` của `stream/consumers` cho endpoint public. Đây là lỗ hổng DoS rất dễ khai thác.
- **Đặt `Content-Length` bằng `string.length`.** Với tiếng Việt, số byte lớn hơn số ký tự, và client nhận body bị cắt.
- **Trả 404 cho method sai, hoặc trả 200 kèm `{ error: ... }` trong body.** Client, cache và hệ thống monitoring đều dựa vào status code.
- **`keepAliveTimeout` ngắn hơn idle timeout của load balancer**, dẫn tới 502 ngẫu nhiên.
- **Làm việc nặng CPU ngay trong handler.** Mọi request khác phải chờ (xem bài Node.js là gì).

## Câu hỏi phỏng vấn

**1. `req` và `res` trong `node:http` là gì? Vì sao không có sẵn `req.body` như trong Express?**

> Gợi ý: `req` là `IncomingMessage`, một Readable stream; `res` là `ServerResponse`, một Writable stream. Khi handler được gọi, Node mới parse xong **header**, còn body có thể vẫn đang trên đường tới. Node không tự gom body vì không biết bạn muốn gì: parse JSON, stream file 1GB xuống đĩa, hay từ chối ngay vì quá lớn. `express.json()` chỉ là middleware đọc stream, kiểm tra `content-type` và giới hạn kích thước, rồi gán `req.body`.

**2. Handler ném lỗi thì chuyện gì xảy ra? Làm sao để một request lỗi không kéo sập cả server?**

> Gợi ý: Lỗi đồng bộ thành `uncaughtException`, Promise bị reject thành `unhandledRejection`. Cả hai đều làm process thoát (với `unhandledRejection` là mặc định từ Node 15), và mọi request đang chạy bị cắt. Cách xử lý: một `try/catch` bao toàn bộ pipeline xử lý request, map lỗi đã biết sang status phù hợp, lỗi lạ thì log rồi trả 500. Nếu `res.headersSent` đã là true thì chỉ còn cách `res.destroy()`. Framework làm việc này qua error middleware (Express) hoặc exception filter (NestJS). Vẫn cần nhiều instance và process manager, vì bug thật sự thì process vẫn nên crash.

**3. Lỗi `ERR_HTTP_HEADERS_SENT` nghĩa là gì và thường do đâu?**

> Gợi ý: Status và header đã được chốt hoặc gửi đi, nhưng code vẫn cố đặt header hoặc trả response lần nữa. Nguyên nhân hay gặp: thiếu `return` sau `res.end()`/`res.json()`; middleware Express gọi `next()` rồi vẫn tự trả response; callback hoặc Promise chạy cả hai nhánh; error handler cố trả 500 sau khi đã stream một phần body. Cách sửa: luôn `return` khi trả response, và kiểm tra `res.headersSent` trong error handler.

**4. Keep-alive là gì? Vì sao app Node đứng sau AWS ALB thỉnh thoảng trả 502?**

> Gợi ý: Keep-alive giữ TCP connection để dùng lại cho nhiều request, tránh bắt tay TCP/TLS lại mỗi lần. Node đóng connection rảnh sau `keepAliveTimeout` (mặc định 5s), còn ALB giữ connection rảnh tới 60s. Nếu Node đóng đúng lúc ALB gửi request mới vào connection đó, ALB nhận lỗi reset và trả 502. Sửa: đặt `server.keepAliveTimeout` lớn hơn idle timeout của LB, ví dụ 65s. Đồng thời giữ `requestTimeout`/`headersTimeout` hợp lý để chống client cố tình gửi chậm (Slowloris), nhất là khi không có reverse proxy phía trước.

**5. Khi nào bạn dùng thẳng `node:http` thay vì Express/NestJS?**

> Gợi ý: Khi cần một service rất nhỏ, ít phụ thuộc (health check, webhook receiver, proxy SSE, sidecar xuất metrics), khi cần kiểm soát hoàn toàn việc stream hoặc hiệu năng, hoặc khi viết thư viện/framework. Với API nghiệp vụ có nhiều route, validation, auth, DI thì framework tiết kiệm công sức và giảm lỗi. Dù vậy, hiểu `node:http` giúp debug những thứ framework không che được: header đã gửi, request treo, timeout, backpressure.

## Bài tập

1. Thêm `PATCH /contracts/:id` (chỉ cho sửa `title` và `status`, với `status` thuộc `draft`, `signed`, `cancelled`) và `DELETE /contracts/:id` trả 204 không có body.
2. Hỗ trợ `?limit=` và `?offset=` cho `GET /contracts`. Giá trị không phải số nguyên không âm thì trả 400 kèm thông báo rõ ràng.
3. Mỗi request có một `x-request-id`: lấy từ header nếu client gửi, nếu không thì sinh bằng `randomUUID()`. Trả lại nó trong response header, và log `method url status durationMs requestId` khi response xong.
4. Viết test bằng `node:test` + `fetch`: khởi động server ở port 0 trong `before`, đóng trong `after`, kiểm tra các trường hợp 201, 400, 404, 405, 413, 415.
5. Tạo server với `http.createServer({ headersTimeout: 5000, connectionsCheckingInterval: 1000 }, handler)`. Dùng `nc localhost 3000`, gõ `GET / HTTP/1.1` rồi không gửi thêm gì. Quan sát server trả 408 sau khoảng 5 giây. Thử lại với `connectionsCheckingInterval` mặc định (30s) và giải thích khác biệt.

## Đọc thêm

- [Node.js: HTTP](https://nodejs.org/api/http.html)
- [Node.js Learn: Anatomy of an HTTP Transaction](https://nodejs.org/en/learn/http/anatomy-of-an-http-transaction)
- [Node.js: server.keepAliveTimeout](https://nodejs.org/api/http.html#serverkeepalivetimeout)
- [Node.js: URL](https://nodejs.org/api/url.html)
- [MDN: HTTP response status codes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status)
