## Mục tiêu

- Dùng `node --inspect`, `--inspect-brk`, `--inspect-wait` với Chrome DevTools và VS Code: breakpoint, step, watch, call stack, conditional breakpoint, logpoint.
- Tận dụng `console` và `util` để debug nhanh: `console.dir`, `console.table`, `console.time`, `util.inspect`, `util.debuglog` với `NODE_DEBUG`.
- Đọc stack trace, hiểu async stack trace, và bật source map cho TypeScript bằng `--enable-source-maps`.
- Làm việc hằng ngày với `node --watch`, và biết các flag chẩn đoán nhanh có sẵn trong Node.

## Khái niệm

### Vòng lặp dev với node --watch

`node --watch app.mjs` (stable từ Node 22) restart process mỗi khi entry file hoặc bất kỳ module nào nó import thay đổi. `--watch-path=./src` chỉ định thư mục cần theo dõi (khi đó Node không theo dõi theo import nữa). `--watch-preserve-output` giữ lại output cũ thay vì xoá màn hình. Kết hợp với `--env-file` (xem bài Biến môi trường và cấu hình), phần lớn project không còn cần `nodemon`.

Với TypeScript: từ Node 22.18 và 23.6, Node chạy được file `.ts` trực tiếp nhờ **type stripping**. Node chỉ xoá phần type, không kiểm tra type, và không hỗ trợ cú pháp cần sinh code như `enum` hay `namespace`. Type được thay bằng khoảng trắng nên số dòng và cột giữ nguyên, stack trace đúng mà không cần source map. Project NestJS thì dùng `nest start --watch`, biên dịch bằng `tsc` hoặc `swc`.

### console và util để debug nhanh

- `console.log` in object qua `util.inspect`, và object lồng quá 2 cấp sẽ hiện thành `[Object]`. Dùng `console.dir(obj, { depth: null })` hoặc `util.inspect(obj, { depth: null })` để xem hết.
- `console.table` cho mảng object, `console.time`/`timeEnd` đo thời gian, `console.count` đếm số lần chạy qua, `console.trace` in stack trace hiện tại.
- `console.error`/`warn` ghi ra stderr, `console.log`/`info` ghi ra stdout. Khi chạy trong Docker hay K8s, hai luồng này có thể được thu riêng.
- `util.debuglog('contracts')` tạo hàm log chỉ in khi biến `NODE_DEBUG` có `contracts`. Node core cũng dùng cơ chế này: `NODE_DEBUG=http,net node app.mjs` in log nội bộ của module `http` và `net`. Package `debug` (bật bằng `DEBUG=express:*`) theo cùng ý tưởng.

`console.log` chỉ dành cho lúc dev. Production cần logger có cấu trúc như `pino` (xem bài Logging, metrics và tracing).

### Inspector: --inspect, --inspect-brk, --inspect-wait

Node có sẵn inspector nói chuyện bằng Chrome DevTools Protocol. Chrome DevTools, VS Code và WebStorm đều kết nối qua đó.

| Flag | Hành vi | Dùng khi |
|---|---|---|
| `--inspect` | Mở inspector ở `127.0.0.1:9229`, app chạy ngay | Server chạy lâu, attach lúc nào cũng được |
| `--inspect-brk` | Dừng ở dòng đầu tiên của code, chờ debugger | Script chạy rất nhanh, bug xảy ra lúc khởi động |
| `--inspect-wait` | Chờ debugger attach rồi mới chạy, không dừng ở dòng đầu | Muốn các breakpoint đã đặt sẵn có hiệu lực từ đầu |

Khi chạy, Node in `Debugger listening on ws://127.0.0.1:9229/<uuid>`. Mở `chrome://inspect` trong Chrome, bấm "Open dedicated DevTools for Node". Tab Sources cho phép đặt breakpoint, step over/into/out, xem Scope, Watch, Call Stack, và Console chạy ngay trong context đang dừng. Tab Memory và Performance dùng để profiling (xem bài Profiling, memory leak và tối ưu hiệu năng).

- Câu lệnh `debugger;` dừng tại chỗ khi có debugger đang attach. Không có debugger thì nó bị bỏ qua.
- **Conditional breakpoint** chỉ dừng khi biểu thức đúng (ví dụ `contract.id === 'HD-042'`). **Logpoint** in giá trị ra console mà không cần sửa code. **Pause on exceptions** dừng ngay chỗ lỗi được ném, kể cả lỗi sau đó bị `catch`.
- Process đang chạy mà quên bật `--inspect`: trên Linux/macOS, gửi `kill -USR1 <pid>` để bật inspector.
- `node inspect app.mjs` là debugger dòng lệnh có sẵn, hữu ích khi SSH vào server không có giao diện.

### Inspector và production

Ai kết nối được tới cổng inspector là **chạy được code tuỳ ý** trong process. Mặc định inspector chỉ bind `127.0.0.1`. Đừng bao giờ dùng `--inspect=0.0.0.0` trên server hay container lộ ra ngoài (xem bài Bảo mật ứng dụng Node.js). Muốn debug máy remote, dùng SSH tunnel: `ssh -L 9229:127.0.0.1:9229 user@server`.

Breakpoint dừng **toàn bộ event loop**. Mọi request khác của process đó treo theo, health check fail, và orchestrator có thể kill container. Trên production, ưu tiên log, metrics và tracing. Nếu buộc phải attach, làm trên một instance đã rút khỏi load balancer.

### VS Code

- **JavaScript Debug Terminal**: mọi lệnh `node` hay `npm run` gõ trong terminal này đều tự attach debugger, không cần cấu hình gì.
- `launch.json` với `"request": "launch"` để chạy app dưới debugger, hoặc `"request": "attach"` để gắn vào process đã chạy với `--inspect`. `skipFiles` giúp bỏ qua code nội bộ của Node khi step.
- NestJS: chạy `npm run start:debug` (tức `nest start --debug --watch`), rồi attach vào cổng 9229.

### Stack trace và source map

- Đọc stack trace từ trên xuống: dòng đầu là message, frame đầu tiên là nơi `Error` được tạo. Tìm frame đầu tiên thuộc code của bạn, bỏ qua `node:internal` và `node_modules`.
- V8 mặc định chỉ giữ 10 frame. Tăng bằng `Error.stackTraceLimit = 50` hoặc `node --stack-trace-limit=50`.
- **Async stack trace**: qua các `await`, V8 nối lại chuỗi gọi (`at async renderPdf ...`). Với callback hay `setTimeout` thì không: stack chỉ bắt đầu từ timer. Đây thêm một lý do để dùng async/await (xem bài Callback → Promise → async/await).
- Code TypeScript biên dịch ra `dist/*.js` nên stack trỏ vào file JS. Bật `"sourceMap": true` trong `tsconfig.json` rồi chạy `node --enable-source-maps dist/main.js` để stack trỏ về file `.ts`. Có thể bật qua biến môi trường: `NODE_OPTIONS=--enable-source-maps`.

### Các flag chẩn đoán nhanh

| Flag | Tác dụng |
|---|---|
| `--trace-warnings` | In stack trace cho warning (`MaxListenersExceededWarning`, `DeprecationWarning`...) để biết dòng nào gây ra |
| `--trace-uncaught` | In thêm stack của chỗ `throw`, hữu ích khi code ném giá trị không phải `Error` |
| `--trace-sync-io` | Cảnh báo kèm stack mỗi khi dùng API đồng bộ (`readFileSync`, `pbkdf2Sync`...) sau tick đầu tiên của event loop |
| `--cpu-prof`, `--heap-prof` | Ghi profile CPU/heap ra file, mở bằng DevTools (xem bài Profiling) |
| `--report-on-fatalerror` | Ghi diagnostic report dạng JSON (stack, heap, handle, biến môi trường) khi process crash |

## Ví dụ

Một bug kinh điển khi dữ liệu đến từ CSV hoặc form. Chạy với `--inspect-brk`, mở `chrome://inspect`, rồi step qua vòng lặp:

```js
// inspect-me.mjs — chạy: node --inspect-brk inspect-me.mjs
const invoices = [
  { contractId: 'HD-001', amount: 1_500_000 },
  { contractId: 'HD-002', amount: '2500000' }, // dữ liệu từ CSV: là string!
  { contractId: 'HD-003', amount: 3_000_000 },
];

function total(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.amount; // đặt breakpoint ở đây, theo dõi `sum` trong Scope/Watch
  }
  return sum;
}

debugger; // có debugger thì dừng ở đây, không có thì bỏ qua
console.log('Tổng:', total(invoices)); // mong đợi 7000000, thực tế: 150000025000003000000
```

Thử đặt conditional breakpoint `typeof item.amount !== 'number'` trên dòng `sum += item.amount`: debugger chỉ dừng đúng ở hoá đơn có dữ liệu sai, dù mảng có 10.000 phần tử.

`console` và `util` khi cần xem nhanh:

```js
// console-tools.mjs — chạy: NODE_DEBUG=contracts node console-tools.mjs
import util from 'node:util';

const contract = { id: 'HD-001', parties: [{ name: 'Acme', signer: { name: 'An', role: { title: 'CEO' } } }] };

console.log(contract); // { id: 'HD-001', parties: [ { name: 'Acme', signer: [Object] } ] }
console.dir(contract, { depth: null }); // in đủ mọi cấp
console.table([
  { id: 'HD-001', status: 'signed', pages: 12 },
  { id: 'HD-002', status: 'draft', pages: 3 },
]);

console.time('ocr');
for (let i = 0; i < 1e6; i++); // giả lập việc tốn thời gian
console.timeEnd('ocr'); // ocr: 2.43ms

for (const id of ['HD-001', 'HD-002', 'HD-001']) console.count(id); // HD-001: 1, HD-002: 1, HD-001: 2

const debug = util.debuglog('contracts'); // chỉ in khi NODE_DEBUG có 'contracts'
debug('loaded %d contracts', 2); // CONTRACTS 9780: loaded 2 contracts

console.trace('ai gọi tới đây?'); // in stack trace hiện tại ra stderr
```

Async stack trace qua `await`:

```js
// async-stack.mjs — chạy: node async-stack.mjs
import { setTimeout as sleep } from 'node:timers/promises';

async function loadContract(id) {
  await sleep(10); // giả lập truy vấn DB
  throw new Error(`Contract ${id} not found`);
}

async function renderPdf(id) {
  const contract = await loadContract(id);
  return contract;
}

async function handleRequest() {
  return await renderPdf('HD-404');
}

handleRequest().catch((err) => console.log(err.stack));
// Error: Contract HD-404 not found
//     at loadContract (file:///.../async-stack.mjs:6:9)
//     at async renderPdf (file:///.../async-stack.mjs:10:20)
//     at async handleRequest (file:///.../async-stack.mjs:15:10)
```

Viết lại bằng callback và `setTimeout`, stack chỉ còn `at Timeout._onTimeout` cùng vài frame của `node:internal/timers`, và bạn mất dấu ai đã gọi.

Source map cho TypeScript đã biên dịch:

```ts
// src/main.ts
interface Invoice {
  contractId: string;
  amount: number;
}

function parseAmount(raw: string): number {
  const amount = Number(raw);
  if (!Number.isFinite(amount)) {
    throw new Error(`Số tiền không hợp lệ: ${raw}`);
  }
  return amount;
}

const invoice: Invoice = { contractId: 'HD-001', amount: parseAmount('1,500,000') };
console.log(invoice);
```

```bash
npx tsc --sourceMap --target es2022 --outDir dist src/main.ts
node dist/main.js                        # at parseAmount (.../dist/main.js:5:15)
node --enable-source-maps dist/main.js   # at parseAmount (.../src/main.ts:10:11)
```

Cấu hình VS Code (`.vscode/launch.json`): một cấu hình chạy app, một cấu hình attach vào process đang chạy với `--inspect`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run server",
      "type": "node",
      "request": "launch",
      "program": "${workspaceFolder}/src/server.mjs",
      "runtimeArgs": ["--env-file=.env"],
      "skipFiles": ["<node_internals>/**"]
    },
    {
      "name": "Attach :9229",
      "type": "node",
      "request": "attach",
      "port": 9229,
      "restart": true,
      "skipFiles": ["<node_internals>/**"]
    }
  ]
}
```

`"restart": true` giúp VS Code tự attach lại sau mỗi lần process restart, rất hợp khi chạy `node --watch --inspect src/server.mjs`.

Script đã chạy xong nhưng process không chịu thoát:

```js
// hang.mjs — chạy: node hang.mjs
import http from 'node:http';

const server = http.createServer().listen(0); // quên server.close()
const poller = setInterval(() => {}, 60_000); // quên clearInterval()

console.log('script xong, nhưng process không thoát');
setImmediate(() => console.log(process.getActiveResourcesInfo())); // [ 'TCPServerWrap', 'Timeout' ]
```

## Lỗi thường gặp

- **Rải `console.log` khắp nơi rồi quên xoá và commit lên.** Dùng breakpoint, logpoint, hoặc `util.debuglog` có thể bật tắt bằng biến môi trường.
- **Thấy `[Object]` trong log và tưởng dữ liệu bị thiếu.** Đó chỉ là giới hạn độ sâu mặc định của `util.inspect`.
- **Mở `--inspect=0.0.0.0` trên server hay container public.** Ai vào được cổng 9229 là chạy được code tuỳ ý.
- **Breakpoint không bao giờ dừng.** Thường do đặt trong file `.ts` nhưng process đang chạy bản build cũ, hoặc build không có source map.
- **Để quên `--inspect-brk` trong npm script.** App "treo" lúc khởi động, vì nó đang chờ debugger attach.
- **Đặt breakpoint trên production.** Cả process đứng hình, mọi request khác treo theo.
- **Bỏ qua warning** như `MaxListenersExceededWarning`. Đây thường là dấu hiệu leak. Chạy với `--trace-warnings` để tìm dòng gây ra.
- **Gọi `process.exit()` để "sửa" process không thoát.** Hãy đóng server, DB pool, interval cho đúng, nếu không lúc graceful shutdown bạn sẽ cắt ngang request đang chạy.

## Câu hỏi phỏng vấn

**1. Bạn debug một ứng dụng Node như thế nào? `--inspect` khác `--inspect-brk` ra sao?**

> Gợi ý: Chạy với `--inspect` để mở inspector (mặc định `127.0.0.1:9229`), rồi attach bằng Chrome DevTools (`chrome://inspect`) hoặc VS Code để đặt breakpoint, step, xem scope và call stack. `--inspect` cho app chạy ngay, hợp với server chạy lâu. `--inspect-brk` dừng ở dòng đầu, hợp với script ngắn hoặc bug lúc khởi động, khi code chạy xong trước khi kịp attach. `--inspect-wait` chờ attach rồi mới chạy mà không dừng ở dòng đầu. Ngoài ra còn conditional breakpoint, logpoint, pause on exceptions, và `kill -USR1 <pid>` để bật inspector cho process đang chạy.

**2. Vì sao không nên attach debugger hay mở cổng inspector trên production? Bạn dùng gì thay thế?**

> Gợi ý: Inspector cho phép chạy code tuỳ ý, nên mở ra ngoài là lỗ hổng RCE. Breakpoint dừng cả event loop, mọi request khác treo, health check fail, container bị kill. Thay thế: log có cấu trúc kèm request ID, metrics, distributed tracing, error tracking (Sentry), diagnostic report, heap snapshot hoặc CPU profile lấy trên một instance đã rút khỏi load balancer. Nếu buộc phải debug trực tiếp, chỉ bind localhost và đi qua SSH tunnel.

**3. Stack trace của app TypeScript trỏ vào file `.js` trong `dist`. Bạn sửa thế nào?**

> Gợi ý: Bật `sourceMap` trong `tsconfig.json` và chạy `node --enable-source-maps` (hoặc `NODE_OPTIONS=--enable-source-maps`). Node đọc file `.map` và đổi vị trí trong stack về file `.ts`. Chi phí nằm ở lúc tạo stack trace (`err.stack`), nên app ném rất nhiều lỗi sẽ chậm hơn một chút. Nếu tự ghi đè `Error.prepareStackTrace`, phải gọi lại bản gốc thì source map mới còn tác dụng. Khi chạy `.ts` trực tiếp bằng type stripping thì không cần source map, vì vị trí dòng và cột được giữ nguyên.

**4. Script đã chạy xong nhưng process không thoát. Bạn điều tra thế nào?**

> Gợi ý: Process Node chỉ thoát khi event loop không còn resource nào đang "ref": server đang listen, socket mở, DB/Redis pool, `setInterval`, file watcher. Dùng `process.getActiveResourcesInfo()` để xem loại resource đang giữ event loop, hoặc package `why-is-node-running` để biết chỗ tạo ra chúng. Cách sửa đúng là đóng resource (`server.close()`, `pool.end()`, `clearInterval`), hoặc `unref()` timer chạy nền. `process.exit()` chỉ là che triệu chứng.

**5. Dùng `console.log` làm logging ở production có vấn đề gì?**

> Gợi ý: Không có level, không có cấu trúc (JSON) nên khó tìm kiếm và đặt cảnh báo, không gắn được request ID. Tuỳ OS và loại output (file, terminal, pipe), việc ghi stdout có thể là đồng bộ, nên log nhiều sẽ chặn event loop. Dễ vô tình in cả object chứa dữ liệu nhạy cảm. Production nên dùng logger có cấu trúc như `pino`, có level, redact field nhạy cảm, và đẩy log qua stdout để hạ tầng thu thập.

## Bài tập

1. Chạy `inspect-me.mjs` với `--inspect-brk`. Dùng Watch và conditional breakpoint để tìm hoá đơn sai, rồi sửa `total` sao cho nó validate và ép kiểu `amount`.
2. Tạo `launch.json` cho server ở bài Tự viết HTTP server với node:http. Đặt logpoint in `req.method` và `req.url` mà không sửa dòng code nào.
3. Thêm `crypto.pbkdf2Sync` vào một handler của server đó, chạy với `--trace-sync-io` và quan sát cảnh báo. Sửa lại bằng bản async `crypto.pbkdf2`.
4. Viết một file TypeScript ném lỗi, biên dịch có và không có `sourceMap`, so sánh stack trace khi chạy có và không có `--enable-source-maps`.
5. Thêm `util.debuglog('contracts')` vào API hợp đồng. Bật log bằng `NODE_DEBUG=contracts` và kiểm tra rằng khi tắt thì không có dòng nào được in.
6. Viết script mở một HTTP server và một `setInterval` rồi "quên" đóng. Dùng `process.getActiveResourcesInfo()` để tìm nguyên nhân, sau đó sửa để process tự thoát.

## Đọc thêm

- [Node.js Learn: Debugging Node.js](https://nodejs.org/en/learn/getting-started/debugging)
- [Node.js CLI: --inspect](https://nodejs.org/api/cli.html#--inspecthostport)
- [Node.js CLI: --watch](https://nodejs.org/api/cli.html#--watch)
- [Node.js CLI: --enable-source-maps](https://nodejs.org/api/cli.html#--enable-source-maps)
- [Node.js: util.debuglog](https://nodejs.org/api/util.html#utildebuglogsection-callback)
- [VS Code: Node.js debugging](https://code.visualstudio.com/docs/nodejs/nodejs-debugging)
