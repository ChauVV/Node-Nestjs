## Mục tiêu

- Làm việc theo quy trình **đo → tìm nút thắt → sửa → đo lại**, không tối ưu theo cảm giác.
- Chụp và đọc CPU profile, flame graph bằng `--cpu-prof`, Chrome DevTools, clinic.js và 0x.
- Theo dõi event loop ngay trong code bằng `perf_hooks`: `monitorEventLoopDelay`, `eventLoopUtilization`, GC.
- Tìm memory leak bằng heap snapshot, nhận ra bốn nguồn leak kinh điển: cache toàn cục, listener, timer, closure.
- Đo tải bằng autocannon và tránh các sai lầm phổ biến khi benchmark.

## Khái niệm

Bài Node internals đã giải thích heap và GC của V8, bài Event loop đã nói về việc chặn loop và chia nhỏ công việc. Bài này là phần thực hành: dùng công cụ để tìm ra **chính xác** chỗ chậm hoặc chỗ rò bộ nhớ, thay vì đoán.

### Đo trước, đoán sau

Bắt đầu bằng một mục tiêu đo được (ví dụ p99 dưới 300ms ở 500 req/s), rồi dựa vào triệu chứng để chọn công cụ:

| Triệu chứng | Nguyên nhân hay gặp | Công cụ |
|---|---|---|
| CPU 100% một core, latency tăng theo tải | Hot path trong JS: serialize, regex, clone, vòng lặp lớn | `--cpu-prof`, flame graph |
| CPU thấp mà latency cao | Chờ I/O: query chậm, pool DB cạn, thread pool starvation, service ngoài chậm | Tracing (bài Logging, metrics và tracing), metric của pool |
| Event loop delay p99 cao, giật từng đợt | Đoạn code đồng bộ dài, GC pause | `monitorEventLoopDelay`, `--cpu-prof`, `--trace-gc` |
| Heap tăng mãi, không về mức cũ sau GC | Memory leak | Heap snapshot, so sánh nhiều snapshot |
| RSS tăng nhưng `heapUsed` ổn định | Buffer, bộ nhớ native | `process.memoryUsage()` (bài Buffer) |

Với Node, **ELU** (event loop utilization, tỉ lệ thời gian loop bận) phản ánh mức bão hoà tốt hơn CPU%, vì CPU% còn tính cả thread của GC và thread pool. ELU gần 100% nghĩa là process đã hết sức: thêm tải chỉ làm hàng đợi dài ra và latency tăng.

### CPU profile và flame graph

- `node --cpu-prof app.mjs`: V8 lấy mẫu call stack (mặc định mỗi 1000µs, đổi bằng `--cpu-prof-interval`) và ghi file `.cpuprofile` **khi process thoát**. `--cpu-prof-dir` chọn thư mục lưu. Process bị signal giết mà không có handler thì không kịp ghi file.
- Mở `.cpuprofile` bằng Chrome DevTools (tab Performance, kéo thả file vào), VS Code, hoặc speedscope.
- Profile trực tiếp: `node --inspect app.mjs`, mở `chrome://inspect` → "Open dedicated DevTools for Node" → tab Performance hoặc Memory. Trên Linux có thể bật inspector cho process đang chạy bằng `kill -USR1 <pid>`. Inspector cho phép chạy code tuỳ ý, nên chỉ bind vào `127.0.0.1` (mặc định), **không bao giờ** dùng `--inspect=0.0.0.0` trên production.
- **Đọc flame graph**: trục dọc là call stack, khối phía trên được gọi bởi khối phía dưới. **Độ rộng là lượng thời gian CPU**. Tìm các khối **rộng ở trên cùng** (self time lớn): đó là nơi CPU thực sự bị tiêu tốn. Flame graph dạng gộp (0x, chế độ "left heavy" của speedscope) có trục ngang đã được gộp và sắp xếp, không phải thời gian. Flame chart của DevTools thì trục ngang là thời gian.
- Thời gian của code native (C++) thường không hiện thành hàm riêng mà được tính vào self time của hàm JS đã gọi nó. Khối `(garbage collector)` lớn là dấu hiệu cấp phát quá nhiều object.
- **clinic.js**: `clinic doctor` chẩn đoán sơ bộ (CPU, event loop, GC hay I/O), `clinic flame` vẽ flame graph, `clinic bubbleprof` cho độ trễ async, `clinic heapprofiler` cho bộ nhớ. **0x** (`npx 0x app.mjs`) tạo flame graph dạng HTML. Hai công cụ này ít được bảo trì gần đây, hãy kiểm tra xem chúng có chạy với bản Node của bạn không. `--cpu-prof` cộng DevTools thì luôn dùng được.
- Profile trong điều kiện giống production: `NODE_ENV=production`, dữ liệu có kích thước thật, cùng bản build (bật source map để đọc được tên hàm).

### Đo trong code với perf_hooks

- `performance.now()`, `performance.mark()`/`measure()` và `PerformanceObserver` để đo một đoạn code. `performance.timerify(fn)` bọc một hàm để tự ghi thời gian mỗi lần gọi.
- `monitorEventLoopDelay({ resolution: 10 })` trả về histogram với đơn vị **nanosecond**: `percentile(99)`, `max`, `mean`, `reset()`. Histogram ghi khoảng thời gian thực giữa các lần kiểm tra cách nhau `resolution` ms, nên khi loop rảnh giá trị vẫn xấp xỉ `resolution`. Phần vượt lên trên mức đó mới là độ trễ.
- `performance.eventLoopUtilization()` trả về `{ idle, active, utilization }`. Truyền kết quả lần đo trước vào để lấy delta trong khoảng giữa hai lần đo.
- `PerformanceObserver` với `entryTypes: ['gc']` báo từng lần GC: loại (minor, major...) nằm trong `entry.detail.kind`, `entry.duration` là thời gian dừng.
- Các chỉ số này nên được đẩy lên metrics (Prometheus client có sẵn `nodejs_eventloop_lag_p99_seconds`, `nodejs_gc_duration_seconds`) và gắn alert như bài Logging, metrics và tracing.

### Memory leak: dấu hiệu và nguồn gốc

Leak là object **không còn cần** nhưng vẫn **có đường tham chiếu** từ một root (biến toàn cục, module, closure đang sống, timer, socket), nên GC không thu hồi được. Dấu hiệu: mức đáy của heap sau mỗi lần major GC (đồ thị hình răng cưa) nâng dần theo giờ, GC chạy dày và lâu hơn, latency tăng, cuối cùng là `heap out of memory` hoặc OOMKilled (bài Node internals).

Không phải leak: heap tăng rồi đi ngang (cache đã đầy, JIT đã warm), hoặc RSS không trả lại cho OS ngay sau khi tải giảm.

Bốn nguồn leak kinh điển:

1. **Cache toàn cục không giới hạn**: `const cache = new Map()` ở cấp module, key theo user, request hay URL. Cách sửa: LRU có `max` và TTL (`lru-cache`), hoặc đưa lên Redis. Nếu key là object có vòng đời riêng thì dùng `WeakMap`.
2. **Listener không được gỡ**: mỗi request gọi `emitter.on(...)` trên một emitter sống lâu (config bus, socket, `process`), và closure của listener giữ cả request. Cảnh báo `MaxListenersExceededWarning` là manh mối quan trọng, đừng tắt nó (bài EventEmitter).
3. **Timer không được clear**: `setInterval` tạo theo từng request hoặc kết nối mà không `clearInterval` khi xong. Timer đang chạy là một root, giữ closure và mọi thứ closure tham chiếu tới.
4. **Closure giữ nhiều hơn bạn nghĩ**: closure giữ nguyên biến bên ngoài mà nó dùng, ví dụ cả `req` hay một buffer lớn chỉ để đọc một field. V8 còn dùng chung một context cho mọi closure tạo trong cùng một scope, nên chỉ cần một closure dùng biến lớn là các closure kia cũng giữ nó. Hãy lấy đúng giá trị cần ra trước khi tạo closure sống lâu.

Ngoài ra còn có: Promise không bao giờ settle bị gom vào một mảng, hàng đợi trong RAM không giới hạn, dữ liệu lớn đặt trong store của `AsyncLocalStorage`.

### Heap snapshot và cách tìm leak

- Tạo snapshot: tab Memory của DevTools (qua `--inspect`), `v8.writeHeapSnapshot()` trong code, `node --heapsnapshot-signal=SIGUSR2 app.mjs` rồi `kill -USR2 <pid>`, hoặc `--heapsnapshot-near-heap-limit` (bài Node internals).
- Chụp snapshot **dừng process** (vài giây nếu heap lớn) và cần thêm bộ nhớ cỡ bằng heap. Trên production, tách instance ra khỏi LB trước và chừa đủ memory limit, kẻo bị OOMKilled giữa chừng.
- **Shallow size** là kích thước của riêng object. **Retained size** là lượng bộ nhớ được giải phóng nếu object đó bị thu hồi, tức là gồm mọi thứ chỉ nó đang giữ. Leak thường lộ ra ở object có retained size lớn bất thường.
- Kỹ thuật **ba snapshot**: chạy tải một lúc cho warm → snapshot 1 → chạy tải → snapshot 2 → chạy tải → snapshot 3. Ở snapshot 3, chọn bộ lọc "Objects allocated between Snapshot 1 and Snapshot 2": object sinh ra trong khoảng đó mà vẫn sống tới snapshot 3 gần như chắc chắn là leak. Hoặc dùng view **Comparison** và sắp xếp theo `# Delta`/`Size Delta`.
- Chọn một object nghi ngờ rồi đọc khung **Retainers**: chuỗi tham chiếu từ object đó lên tới root cho biết **ai đang giữ nó**.
- `--heap-prof` là sampling heap profiler: ghi file `.heapprofile` khi thoát, cho biết **hàm nào cấp phát nhiều**, hợp với vấn đề GC pressure. Heap snapshot trả lời câu hỏi khác: **ai đang giữ** bộ nhớ.

### Đo tải và benchmark

- **autocannon**: `npx autocannon -c 100 -d 30 http://localhost:3000/contracts` (100 kết nối trong 30 giây). Kết quả có latency theo percentile (2.5%, 50%, 97.5%, 99%), số req/s, và số lỗi hoặc response non-2xx. `-p` bật pipelining, `-R` giới hạn tốc độ gửi.
- autocannon (và đa số tool chạy theo `-c`) là **closed model**: mỗi kết nối chờ response rồi mới gửi request tiếp theo. Server chậm thì tool cũng gửi chậm lại, nên latency đo được đẹp hơn thực tế (**coordinated omission**). Muốn mô phỏng traffic thật, nơi người dùng không chờ nhau, hãy dùng tốc độ cố định: k6 với `constant-arrival-rate`, hoặc wrk2.
- Các sai lầm khi benchmark:
  - Chạy tool tạo tải **trên cùng máy** với server, hai bên tranh nhau CPU.
  - Không **warm-up**: vài giây đầu code còn chạy ở interpreter, chưa được JIT tối ưu.
  - Microbenchmark mà **không dùng kết quả**: V8 có thể loại bỏ cả đoạn code (dead code elimination) và cho ra con số đẹp vô nghĩa.
  - Chỉ nhìn trung bình và chỉ chạy một lần. Hãy nhìn p99 và độ dao động giữa nhiều lần chạy.
  - Dữ liệu không giống thật: payload bé, cache lúc nào cũng hit, DB gần như rỗng.
  - Đo khi đang bật `--inspect`, log dạng pretty, hoặc `NODE_ENV=development`.
  - Laptop tự hạ xung nhịp khi nóng hoặc khi chạy pin.
- Microbenchmark một hàm thì dùng thư viện có warm-up và thống kê như `tinybench` hay `mitata`, thay vì tự viết vòng `for` bọc `Date.now()`.

### Tìm ra rồi thì tối ưu gì

- Bớt việc trước, tối ưu code sau: cache kết quả, tính sẵn lúc khởi động, phân trang, chỉ lấy cột cần thiết.
- JSON ở hot path: serialize theo schema (`fast-json-stringify`, response schema của Fastify) nhanh hơn `JSON.stringify` với object lớn.
- Giảm cấp phát trong vòng lặp nóng: bỏ `structuredClone` hay spread object không cần thiết, không tạo regex mới ở mỗi lần gọi.
- Tái sử dụng kết nối: keep-alive cho HTTP client (`Agent` của undici), connection pool cho DB.
- Việc CPU nặng không thể bớt thì chuyển sang `worker_threads` hoặc job queue (bài worker_threads, bài BullMQ). Chỉ thêm instance khi code đã hợp lý.

## Ví dụ

Một endpoint tìm kiếm chậm, kèm theo dõi ELU và event loop delay:

```js
// slow.mjs — chạy: node --cpu-prof --cpu-prof-dir=./prof slow.mjs
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const contracts = Array.from({ length: 5_000 }, (_, i) => ({
  id: i,
  title: `Hợp đồng số ${i}`,
  clauses: Array.from({ length: 20 }, (_, j) =>
    j === 7 && i % 50 === 0 ? `Điều ${j}: bồi thường thiệt hại` : `Điều ${j}: điều khoản chung`,
  ),
}));

function search(q) {
  const copy = structuredClone(contracts); // "cho an toàn": clone toàn bộ dữ liệu ở mỗi request
  const re = new RegExp(q, 'i'); // regex từ input người dùng: còn là lỗ hổng ReDoS (bài Bảo mật)
  return copy
    .filter((c) => re.test(c.clauses.join(' '))) // ghép 20 chuỗi của mỗi hợp đồng, ở mỗi request
    .slice(0, 20)
    .map(({ id, title }) => ({ id, title }));
}

http
  .createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(search(q)));
  })
  .listen(3000);

const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
let last = performance.eventLoopUtilization();
setInterval(() => {
  const { utilization } = performance.eventLoopUtilization(last); // delta so với lần đo trước
  last = performance.eventLoopUtilization();
  const ms = (ns) => (ns / 1e6).toFixed(0);
  console.log(`ELU ${(utilization * 100).toFixed(0)}% | delay p50 ${ms(eld.percentile(50))}ms p99 ${ms(eld.percentile(99))}ms max ${ms(eld.max)}ms`);
  eld.reset();
}, 2_000).unref();

process.on('SIGINT', () => process.exit(0)); // thoát "bình thường" để --cpu-prof kịp ghi file
```

Ở terminal khác, bắn tải rồi nhấn Ctrl+C ở server:

```bash
npx autocannon -c 20 -d 10 "http://localhost:3000/contracts?q=b%E1%BB%93i%20th%C6%B0%E1%BB%9Dng"
```

Kết quả tham khảo trên một laptop với 20 kết nối: khoảng 18 req/s, p99 khoảng 1.5 giây, log in `ELU 100% | delay p50 1134ms`. Event loop delay vượt 1 giây vì 20 request tới cùng lúc được xử lý nối đuôi nhau trong một lượt poll, mỗi request khoảng 55ms. Mở file trong `./prof` bằng DevTools: gần như toàn bộ thời gian nằm trong `search` (self time lớn, vì phần native của `structuredClone` được tính cho nó) và callback của `filter` (`join` + regex), cộng thêm vài phần trăm `(garbage collector)`. Bản sửa:

```js
// Tính sẵn một lần lúc khởi động: không clone, không join ở mỗi request, không regex động
const index = contracts.map((c) => ({ id: c.id, title: c.title, text: c.clauses.join(' ').toLowerCase() }));

function search(q) {
  const needle = q.toLowerCase();
  const result = [];
  for (const c of index) {
    if (c.text.includes(needle)) result.push({ id: c.id, title: c.title });
    if (result.length === 20) break; // đủ thì dừng, không duyệt hết mảng
  }
  return result;
}
```

Cùng điều kiện đo, bản sửa đạt hơn 600 req/s với p99 khoảng 130ms. Lúc này chính tool tạo tải chạy cùng máy đã thành nút thắt, đúng một sai lầm benchmark đã nêu ở trên. Muốn biết server còn chịu được bao nhiêu, hãy chạy tool tạo tải trên máy khác.

Server bị leak theo cả ba kiểu: Map toàn cục, listener và timer:

```js
// leak.mjs — chạy: node leak.mjs ; bắn tải: npx autocannon -c 20 -d 60 http://localhost:3000/contracts/42
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import v8 from 'node:v8';

const configBus = new EventEmitter();
configBus.setMaxListeners(0); // "tắt cảnh báo cho đỡ phiền" → che luôn dấu hiệu leak
const recentRequests = new Map(); // "giữ lại để debug"

http
  .createServer((req, res) => {
    if (req.url === '/debug/heap-snapshot') {
      // Đồng bộ: dừng process vài giây, cần thêm RAM cỡ bằng heap. Không mở endpoint này ra internet.
      return res.end(`${v8.writeHeapSnapshot()}\n`);
    }
    const ctx = { requestId: randomUUID(), headers: req.headers, startedAt: Date.now(),
      lines: Array.from({ length: 500 }, (_, i) => ({ no: i })) }; // giả lập body đã parse

    // Leak 1: Map toàn cục không giới hạn, key không bao giờ lặp lại
    recentRequests.set(ctx.requestId, ctx);

    // Leak 2: mỗi request thêm một listener vào emitter sống mãi; closure giữ ctx
    configBus.on('reload', () => console.log('reload', ctx.requestId));

    // Leak 3: timer không bao giờ được clear; closure giữ ctx
    setInterval(() => {
      if (Date.now() - ctx.startedAt > 3_600_000) console.log('quá hạn', ctx.requestId);
    }, 60_000);

    res.end('ok');
  })
  .listen(3000);

setInterval(() => {
  const mb = (n) => (n / 2 ** 20).toFixed(0);
  const { heapUsed, rss } = process.memoryUsage();
  console.log(`heapUsed ${mb(heapUsed)}MB rss ${mb(rss)}MB map=${recentRequests.size} listeners=${configBus.listenerCount('reload')}`);
}, 5_000).unref();
```

Chỉ sau khoảng 5000 request, `heapUsed` đã vượt 100MB và không giảm lại, `map` và `listeners` tăng đúng bằng số request. Các bước tìm thủ phạm:

1. Bắn tải 10 giây, gọi `curl localhost:3000/debug/heap-snapshot` để có snapshot 1. Lặp lại thêm hai lần để có snapshot 2 và 3.
2. Mở DevTools bất kỳ → tab Memory → Load cả ba file `.heapsnapshot`.
3. Chọn snapshot 3, bộ lọc "Objects allocated between Snapshot 1 and Snapshot 2", sắp xếp theo Retained Size. Bạn sẽ thấy hàng nghìn `Object` có field `requestId`, `Timeout` và `(closure)`.
4. Bấm vào một `ctx`, đọc khung Retainers: một nhánh đi qua `table` của `Map` tới `recentRequests`, một nhánh đi qua `context` của closure tới `_events.reload` của `configBus`, một nhánh đi qua `Timeout` trong danh sách timer.

Bản sửa: giới hạn cache, và gỡ mọi thứ đăng ký theo request khi request kết thúc:

```js
import { LRUCache } from 'lru-cache'; // npm i lru-cache

const recentRequests = new LRUCache({ max: 1_000, ttl: 60_000 }); // có trần và hết hạn

// trong handler:
const onReload = () => console.log('reload', ctx.requestId);
configBus.on('reload', onReload);
const timer = setInterval(checkExpired, 60_000);
res.on('close', () => {
  configBus.off('reload', onReload); // listener sống đúng bằng vòng đời request
  clearInterval(timer);
});
```

Quan sát GC ngay trong process, hữu ích khi nghi latency giật do GC:

```js
// gc-watch.mjs — chạy: node gc-watch.mjs
import { PerformanceObserver, constants } from 'node:perf_hooks';

const KIND = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (e.duration > 2) console.log(`GC ${KIND[e.detail.kind]} ${e.duration.toFixed(1)}ms`);
  }
}).observe({ entryTypes: ['gc'] });

const index = [];
for (let i = 0; i < 3_000_000; i++) index.push({ docId: i, token: 'điều ' + i }); // giữ lại → lên old space
// GC minor 3.3ms ... GC minor 14.1ms ... GC major 34.8ms
```

## Lỗi thường gặp

- **Tối ưu trước khi đo.** Viết lại một hàm cho "nhanh hơn" trong khi 90% thời gian nằm ở một query thiếu index.
- **Chỉ nhìn CPU% và latency trung bình.** Event loop có thể bị chặn từng đợt 500ms mà CPU trung bình vẫn thấp. Hãy theo dõi ELU, event loop delay p99 và latency p99.
- **Chụp heap snapshot trên production mà không chuẩn bị.** Process dừng vài giây, health check fail, hoặc bị OOMKilled vì snapshot cần thêm RAM.
- **Tắt `MaxListenersExceededWarning` bằng `setMaxListeners(0)`** thay vì tìm chỗ quên gỡ listener.
- **Nhầm heap tăng là leak.** Heap tăng lên rồi đi ngang là bình thường. Leak là khi mức đáy sau GC tăng mãi theo thời gian và tải.
- **Gọi `global.gc()` hay restart định kỳ để "chữa" leak.** Chỉ là trì hoãn, leak vẫn còn và còn làm latency tệ hơn.
- **Bật `--inspect` trên interface public** hoặc để inspector mở trên production. Ai kết nối được là chạy được code tuỳ ý.
- **Benchmark trên laptop với tool tạo tải chạy cùng máy, không warm-up, chạy một lần**, rồi dùng con số đó để so sánh framework.

## Câu hỏi phỏng vấn

**1. API có p99 latency tăng mạnh khi tải cao, CPU một core lên 100%. Bạn điều tra thế nào?**

> Gợi ý: CPU 100% một core nghĩa là main thread bận với JS. Xác nhận bằng ELU và event loop delay. Tái hiện ở staging bằng autocannon với dữ liệu thật, chụp `--cpu-prof` (hoặc `--inspect` + DevTools), tìm khối rộng ở trên cùng của flame graph: serialize JSON lớn, regex, clone, hàm `*Sync`, vòng lặp N². Sửa bằng cách bớt việc (cache, tính sẵn, phân trang), giảm cấp phát, chuyển việc CPU sang worker thread hoặc queue. Đo lại với cùng điều kiện để xác nhận.

**2. Làm sao phân biệt memory leak với heap tăng bình thường? Tìm leak trên production thế nào?**

> Gợi ý: Nhìn mức đáy của heap sau major GC theo thời gian (metric `heapUsed`, `nodejs_heap_size_used_bytes`): đi ngang là bình thường, tăng mãi là leak. Tái hiện ở staging nếu được. Trên production: lấy một instance ra khỏi LB, đủ memory headroom, chụp nhiều snapshot (`--heapsnapshot-signal` hoặc endpoint nội bộ), dùng kỹ thuật ba snapshot hoặc Comparison, đọc Retainers để tìm root đang giữ object. `--heapsnapshot-near-heap-limit` giúp bắt được snapshot ngay trước khi crash.

**3. Kể các nguồn memory leak hay gặp trong Node.**

> Gợi ý: Cache/Map toàn cục không giới hạn; listener thêm theo request mà không gỡ (dấu hiệu `MaxListenersExceededWarning`); `setInterval`/timer không clear; closure giữ object lớn (cả `req`, buffer) và bị lưu ở chỗ sống lâu, kèm việc V8 dùng chung context giữa các closure trong cùng scope; Promise không bao giờ settle; hàng đợi trong RAM không giới hạn; dữ liệu lớn trong `AsyncLocalStorage`. Cách sửa: LRU có trần và TTL, `WeakMap`, gỡ listener/timer trong `close`, đưa state ra Redis.

**4. Bạn đo "sức khoẻ" event loop thế nào? Vì sao ELU tốt hơn CPU%?**

> Gợi ý: `monitorEventLoopDelay` cho histogram độ trễ (nanosecond, lưu ý mức nền xấp xỉ `resolution`), nhìn p99 và max. `performance.eventLoopUtilization()` cho tỉ lệ thời gian loop bận. Đẩy cả hai lên metrics và alert. CPU% của process gồm cả thread GC, thread pool và code native, nên có thể cao khi loop vẫn rảnh hoặc ngược lại. ELU đo trực tiếp main thread, nơi mọi request phải đi qua.

**5. Flame graph đọc thế nào? Bạn tìm gì trên đó?**

> Gợi ý: Trục dọc là stack, khối trên được gọi bởi khối dưới. Độ rộng tỉ lệ với thời gian CPU (số mẫu). Tìm khối rộng ở trên cùng (self time lớn) và các "cao nguyên" rộng. Trong flame graph dạng gộp, trục ngang không phải thời gian; trong flame chart của DevTools thì có. Lưu ý code native bị tính vào hàm JS gọi nó, và `(garbage collector)` lớn nghĩa là cấp phát quá nhiều.

**6. Benchmark hay sai ở đâu? Coordinated omission là gì?**

> Gợi ý: Tool tạo tải chạy cùng máy, không warm-up JIT, dead code elimination trong microbenchmark, chỉ nhìn trung bình, chạy một lần, dữ liệu không thật, bật debug/log pretty, máy hạ xung. Coordinated omission: tool closed-loop chờ response rồi mới gửi tiếp, nên khi server khựng lại thì tool cũng ngừng gửi, các request lẽ ra phải chờ lâu không được ghi nhận, và latency đo được đẹp hơn thực tế. Dùng tool với tốc độ gửi cố định (k6 constant-arrival-rate, wrk2) để đo latency đúng hơn.

## Bài tập

1. Chạy `slow.mjs` với `--cpu-prof`, mở profile trong DevTools và chỉ ra khối chiếm nhiều thời gian nhất. Bỏ riêng `structuredClone` rồi đo lại, sau đó áp dụng bản sửa đầy đủ. Ghi lại req/s, p99 và event loop delay sau mỗi bước.
2. Chạy `leak.mjs`, làm đủ quy trình ba snapshot và viết lại chuỗi Retainers của từng leak. Sửa từng leak một và xác nhận `heapUsed` đi ngang dưới tải.
3. Thêm vào app NestJS của bạn metric ELU và event loop delay p99 (Gauge cập nhật mỗi 5 giây) cùng một alert khi p99 vượt 100ms trong 5 phút.
4. Viết microbenchmark so sánh `JSON.stringify` với `fast-json-stringify` cho một object hợp đồng có 50 điều khoản, dùng `tinybench`. Thử bỏ phần dùng kết quả và quan sát con số thay đổi thế nào.
5. Chạy `npx autocannon` hai lần: một lần với `-c 50`, một lần với `-R 200` (tốc độ cố định) vào `slow.mjs`. So sánh p99 và giải thích bằng coordinated omission.

## Đọc thêm

- [Node.js: Profiling Node.js applications](https://nodejs.org/en/learn/getting-started/profiling)
- [Node.js: Using heap snapshots](https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot)
- [Node.js API: Performance measurement APIs (perf_hooks)](https://nodejs.org/api/perf_hooks.html)
- [Node.js CLI: --cpu-prof, --heap-prof, --heapsnapshot-signal](https://nodejs.org/api/cli.html#--cpu-prof)
- [Chrome DevTools: Record heap snapshots](https://developer.chrome.com/docs/devtools/memory-problems/heap-snapshots)
- [autocannon](https://github.com/mcollina/autocannon)
- [Brendan Gregg: Flame Graphs](https://www.brendangregg.com/flamegraphs.html)
