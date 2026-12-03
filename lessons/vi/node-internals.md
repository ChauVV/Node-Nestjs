## Mục tiêu

- Biết chính xác API nào đi qua thread pool của libuv, API nào không, và hiện tượng **thread pool starvation**.
- Phân biệt `dns.lookup` và `dns.resolve`, giải thích vì sao DNS chậm có thể làm `fs` chậm theo.
- Hiểu cấu trúc heap của V8 (new space, old space), Scavenge và Mark-Sweep-Compact, đọc được output `--trace-gc`.
- Cấu hình bộ nhớ đúng trong container: `--max-old-space-size`, RSS khác heap thế nào.
- Nắm hidden class, inline cache và deopt ở mức khái niệm, đủ để viết code "thân thiện với V8" và trả lời phỏng vấn.

## Khái niệm

Bài "Node.js là gì" đã giới thiệu V8, libuv và thread pool 4 thread. Bài này đi sâu vào cách chúng hoạt động khi chạy production.

### libuv thread pool: ai dùng, ai không

| Đi qua thread pool | Không đi qua thread pool |
|---|---|
| Mọi API `fs` bất đồng bộ (trừ `fs.watch`, dùng inotify/FSEvents) | Socket TCP/UDP, HTTP, WebSocket (epoll/kqueue/IOCP của OS) |
| `dns.lookup()` (gọi `getaddrinfo` của OS) | `dns.resolve*()`, `dns.Resolver` (dùng thư viện c-ares) |
| `crypto.pbkdf2`, `scrypt`, `randomBytes`/`randomFill` (bản async), `generateKeyPair` | Timer, `setImmediate`, `process.nextTick` |
| `zlib` bản async (gzip, deflate, brotli) | Pipe, stdio của child process, signal |

Ba điều quan trọng hơn cái bảng:

1. **Pool là một hàng đợi FIFO dùng chung, không có ưu tiên.** Bốn task chậm chiếm cả 4 thread thì một `fs.readFile` chỉ tốn 1ms cũng phải xếp hàng sau chúng. Hiện tượng này gọi là starvation.
2. **Một lời gọi có thể vào pool nhiều lần.** `fs.readFile` gồm `open`, `fstat`, nhiều lần `read` theo từng chunk rồi `close`. Mỗi bước là một lượt xếp hàng.
3. **Pool chạy code C/C++, không chạy JS của bạn.** Tăng `UV_THREADPOOL_SIZE` không giúp gì cho vòng lặp JS nặng. Việc đó phải chuyển sang `worker_threads` (xem bài worker_threads).

Tăng pool có ích khi task **chờ I/O** (disk mạng, DNS chậm). Với task **ăn CPU** như `pbkdf2`, pool lớn hơn số core chỉ làm các task chia nhau CPU, tổng thời gian không giảm.

### dns.lookup và dns.resolve

- `dns.lookup` gọi `getaddrinfo` của OS, giống cách `ping` phân giải tên: đọc `/etc/hosts`, theo cấu hình nsswitch. Hàm C này **đồng bộ**, nên libuv phải chạy nó trên thread pool. `http.request`, `net.connect`, `fetch` và hầu hết driver (pg, ioredis) đều mặc định dùng `dns.lookup`.
- `dns.resolve4/resolve6/resolveMx...` gửi truy vấn DNS qua mạng bằng c-ares. Đây là I/O bất đồng bộ thật, **không tốn thread nào**, nhưng **không đọc `/etc/hosts`**.

Hệ quả: DNS server chậm hoặc timeout làm mỗi `dns.lookup` giữ một thread trong vài giây. Chỉ cần 4 lookup bị treo là `fs`, `crypto` và `zlib` của cả app đứng theo. Node **không cache DNS**. Cách xử lý: dùng keep-alive hoặc connection pool để ít phải lookup, cache DNS (truyền option `lookup` tuỳ biến, hoặc dùng thư viện như `cacheable-lookup`), và tăng `UV_THREADPOOL_SIZE`.

### Heap của V8 và garbage collector

V8 dựa trên **giả thuyết thế hệ** (generational hypothesis): đa số object chết rất sớm. Vì vậy heap được chia ra:

| Vùng | Chứa gì | GC |
|---|---|---|
| **New space** (young generation) | Object mới tạo. Chia làm 2 semi-space, mỗi cái vài MB đến vài chục MB | **Scavenge** (minor GC) |
| **Old space** | Object đã sống qua 2 lần Scavenge | **Mark-Sweep-Compact** (major GC) |
| **Large object space** | Object lớn hơn ngưỡng, không bao giờ bị di chuyển | Đi cùng major GC |
| **Code space** | Mã máy do JIT sinh ra | Đi cùng major GC |

- **Scavenge**: copy các object **còn sống** từ semi-space này sang semi-space kia, phần còn lại coi như rác. Chi phí tỷ lệ với số object sống chứ không phải số rác, nên rác ngắn hạn gần như miễn phí. Scavenge chạy song song trên nhiều thread nhưng vẫn dừng main thread, thường dưới 1–2ms.
- **Mark-Sweep-Compact**: đánh dấu mọi object đi tới được từ root, quét bỏ phần còn lại, rồi nén để giảm phân mảnh. Bộ GC Orinoco của V8 làm phần lớn việc này theo kiểu incremental và concurrent, nhưng bước hoàn tất vẫn dừng main thread. **Heap càng lớn thì pause càng dài**.
- **Bộ nhớ ngoài heap**: dữ liệu của `Buffer`/`ArrayBuffer` nằm ngoài V8 heap (`external`, `arrayBuffers` trong `process.memoryUsage()`). `--max-old-space-size` **không giới hạn** vùng này.

### Giới hạn heap trong container

- `--max-old-space-size=<MiB>` giới hạn old space. Vượt giới hạn, process crash với `FATAL ERROR: ... JavaScript heap out of memory`.
- Giá trị mặc định do V8 tự tính theo bộ nhớ hệ thống. Kết quả thay đổi theo version Node, cgroup v1/v2 và máy. Đừng đoán: in `v8.getHeapStatistics().heap_size_limit` **bên trong container**.
- Kịch bản kinh điển: container giới hạn 1GB nhưng heap được phép 2GB. V8 thấy heap "chưa đầy" nên GC lười, RSS vượt 1GB, kernel OOM-kill process với **exit code 137** và không để lại stack trace nào.
- Quy tắc: đặt khoảng **75% memory limit** (tài liệu Node gợi ý máy 2GiB đặt 1536) để chừa chỗ cho Buffer, code, stack và thư viện native. Ví dụ: `NODE_OPTIONS=--max-old-space-size=768` cho container 1GB.

### Hidden class, inline cache và deopt

- V8 không lưu mỗi object như một hash map. Nó gán cho object một **hidden class** (trong V8 gọi là *Map*, hay "shape"): mô tả có những property nào, nằm ở offset nào. Object tạo cùng property **theo cùng thứ tự** sẽ dùng chung shape.
- **Inline cache (IC)**: ở mỗi chỗ truy cập `obj.x`, V8 ghi nhớ "shape S thì `x` ở offset 3". Nếu chỗ đó chỉ gặp 1 shape (*monomorphic*) thì rất nhanh. Gặp 2–4 shape (*polymorphic*) thì chậm hơn. Trên 4 shape (*megamorphic*) thì V8 bỏ cache và tra cứu kiểu tổng quát.
- **Pipeline JIT**: Ignition (interpreter, bytecode) → Sparkplug (baseline) → Maglev (tối ưu tầm trung) → TurboFan (tối ưu mạnh). TurboFan sinh mã máy dựa trên **giả định** rút ra từ type feedback. Khi giả định sai (shape mới, kiểu mới), V8 **deopt**: bỏ mã máy, quay về bytecode. Một hàm bị deopt lặp đi lặp lại sẽ chậm mãi.
- Code thân thiện với V8: khởi tạo đủ field trong constructor theo một thứ tự cố định. Tránh `delete obj.x` (object chuyển sang *dictionary mode*). Không trộn kiểu trong cùng một field hay mảng. Nhưng **profile trước rồi mới tối ưu** (xem bài Profiling).

`node --v8-options` liệt kê mọi flag V8 của bản Node bạn đang chạy. Các flag hay dùng: `--trace-gc`, `--trace-opt`, `--trace-deopt`, `--max-semi-space-size`, `--expose-gc`. Còn `--allow-natives-syntax` chỉ dùng để học, không dùng ở production.

## Ví dụ

**1. Thread pool starvation.** Lưu thành `starve.mjs` và chạy `node starve.mjs`:

```js
import crypto from 'node:crypto';
import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';

const t0 = performance.now();
const log = (label) => console.log(`${label.padEnd(24)} ${Math.round(performance.now() - t0)}ms`);

const server = http.createServer((req, res) => res.end('ok')).listen(0, () => {
  // Chiếm cả 4 thread của pool
  for (let i = 1; i <= 4; i++) {
    crypto.pbkdf2('pw', 'salt', 1_000_000, 64, 'sha512', () => log(`pbkdf2 #${i}`));
  }
  // Việc nhẹ nhưng cần pool → phải xếp hàng
  fs.readFile(import.meta.filename, () => log('fs.readFile'));
  dns.lookup('localhost', () => log('dns.lookup'));
  // Không cần pool → chạy ngay
  setTimeout(() => log('setTimeout 10ms'), 10);
  http.get(`http://127.0.0.1:${server.address().port}`, (res) => {
    res.resume().on('end', () => { log('http.get (socket)'); server.close(); });
  });
});
```

Kết quả trên một máy (Node 22): `http.get` xong sau ~14ms và `setTimeout` sau ~15ms. Còn `fs.readFile` và `dns.lookup` phải chờ tới ~300ms, tức là chờ một `pbkdf2` nhả thread. Đây chính là cảnh "API đọc file chậm bất thường" khi server đang hash mật khẩu hàng loạt.

**2. Quan sát GC.** Lưu thành `gc.mjs` và chạy `node --trace-gc gc.mjs`:

```js
import v8 from 'node:v8';

for (let i = 0; i < 2_000_000; i++) {
  const tmp = { clause: i, text: 'điều khoản ' + i }; // rác ngắn hạn → chết trong new space
}
const index = []; // sống lâu → bị promote lên old space
for (let i = 0; i < 300_000; i++) index.push({ docId: i, tokens: ['hợp', 'đồng', String(i)] });

console.log('heap limit MB:', v8.getHeapStatistics().heap_size_limit / 2 ** 20);
for (const s of v8.getHeapSpaceStatistics()) {
  console.log(s.space_name.padEnd(24), (s.space_used_size / 2 ** 20).toFixed(1), 'MB');
}
```

Mỗi dòng log có dạng `Scavenge 8.1 (12.9) -> 4.5 (12.9) MB, 0.21 / 0.00 ms ... allocation failure`. Nghĩa là heap dùng 8.1MB (đã cấp 12.9MB), sau GC còn 4.5MB, dừng 0.21ms. "allocation failure" **không phải lỗi**: nó chỉ báo new space đã đầy. Khi vòng lặp thứ hai giữ lại nhiều object, bạn sẽ thấy một dòng `Mark-Compact` với thời gian dừng dài hơn hẳn. Chạy lại với `--max-semi-space-size=64` thì số lần Scavenge giảm rõ, đổi lại tốn thêm RAM.

**3. Hidden class và deopt.** Chạy `node --allow-natives-syntax shapes.mjs`:

```js
function makeA() { const o = {}; o.id = 1; o.title = 'HĐ'; return o; }
function makeB() { const o = {}; o.title = 'HĐ'; o.id = 1; return o; }

console.log(%HaveSameMap(makeA(), makeA())); // true
console.log(%HaveSameMap(makeA(), makeB())); // false: thứ tự thêm property khác nhau
const c = makeA();
delete c.title;
console.log(%HasFastProperties(c));          // false: đã rơi vào dictionary mode
```

Xem deopt thật bằng `node --trace-opt --trace-deopt deopt.mjs`:

```js
function score(clause) { return clause.weight * 2; }
for (let i = 0; i < 200_000; i++) score({ weight: i }); // monomorphic → TurboFan tối ưu
score({ weight: '3', extra: true });                    // shape mới → deopt
```

Output sẽ có dòng `marking ... score ... for optimization to TURBOFAN`, tiếp theo là `bailout (kind: deopt-eager, reason: wrong map)`.

## Lỗi thường gặp

- **Tăng `UV_THREADPOOL_SIZE` để chữa event loop bị block.** Event loop bị block là do JS của bạn, pool không liên quan.
- **Đặt `process.env.UV_THREADPOOL_SIZE` ở giữa code.** Pool được tạo ở lần dùng đầu tiên, sau đó đổi biến này không còn tác dụng. Hãy đặt bằng biến môi trường khi khởi động process.
- **Không đặt `--max-old-space-size` trong container**, hoặc đặt bằng đúng memory limit. Kết quả là OOMKilled (137) thay vì lỗi heap có log, vì RSS gồm cả heap lẫn phần ngoài heap.
- **Cache dữ liệu lớn trong process** (vài GB). Major GC phải duyệt cả heap nên pause tăng lên hàng trăm ms và p99 latency tăng vọt. Dữ liệu cỡ đó nên để ở Redis (xem bài Caching với Redis).
- **Gọi `global.gc()` thủ công ở production**, hoặc bật `--expose-gc` để "dọn RAM". Làm vậy chỉ thêm pause, không chữa được leak.
- **Dùng `delete` và tạo object nhiều shape ở hot path** (ví dụ parser tạo object với field tuỳ điều kiện). Nên khởi tạo đủ field, giá trị chưa có thì để `null`.

## Câu hỏi phỏng vấn

**1. API nào của Node dùng libuv thread pool? Network I/O có dùng không?**

> Gợi ý: `fs` async, `dns.lookup`, crypto nặng (`pbkdf2`, `scrypt`, `randomBytes` async, `generateKeyPair`), `zlib` async. Network socket **không** dùng: libuv đăng ký fd với epoll/kqueue/IOCP và nhận thông báo khi sẵn sàng. Pool là FIFO dùng chung, 4 thread mặc định, nên một loại task chậm có thể làm đói các task khác. Tăng `UV_THREADPOOL_SIZE` giúp cho task chờ I/O, còn task CPU-bound thì bị giới hạn bởi số core.

**2. `dns.lookup` và `dns.resolve` khác nhau thế nào? Vì sao DNS chậm làm đọc file chậm?**

> Gợi ý: `lookup` dùng `getaddrinfo` (đồng bộ, chạy trên thread pool, đọc `/etc/hosts`). `resolve` dùng c-ares (truy vấn mạng bất đồng bộ, không tốn thread, bỏ qua `/etc/hosts`). HTTP client và driver DB mặc định dùng `lookup`. DNS timeout làm thread bị giữ nhiều giây, pool cạn, `fs` phải xếp hàng. Cách xử lý: keep-alive và connection pooling, cache DNS, tăng pool size, theo dõi latency của DNS.

**3. Mô tả GC của V8. Vì sao tạo nhiều object ngắn hạn không đáng sợ bằng giữ nhiều object sống lâu?**

> Gợi ý: GC theo thế hệ. New space dùng Scavenge kiểu copy, chi phí tỷ lệ với số object còn sống, nên rác ngắn hạn rất rẻ. Object sống qua 2 lần Scavenge bị promote lên old space, nơi Mark-Sweep-Compact duyệt toàn bộ object sống. V8 làm marking concurrent và incremental nhưng vẫn có pause, và pause tăng theo kích thước heap. Cache lớn hoặc leak khiến major GC chạy thường xuyên hơn và lâu hơn.

**4. App Node trong container 512MB thỉnh thoảng bị restart, exit code 137, không có log lỗi. Bạn điều tra thế nào?**

> Gợi ý: 137 = 128 + 9 (SIGKILL), thường là cgroup OOM killer chứ không phải lỗi JS. Kiểm tra `heap_size_limit` trong container và `process.memoryUsage()` (rss so với heapUsed, external) qua metrics. Nếu heap limit lớn hơn container, đặt `--max-old-space-size` khoảng 75% limit để V8 GC sớm hơn và nếu có leak thì crash có log. Nếu `external`/`arrayBuffers` lớn, nghi Buffer: upload đọc cả file vào RAM, cần chuyển sang stream. Dùng `--heapsnapshot-near-heap-limit` hoặc heap snapshot để tìm leak.

**5. Hidden class và inline cache là gì? Deopt là gì và làm sao phát hiện?**

> Gợi ý: Hidden class (Map) mô tả layout của object. Object cùng thứ tự property dùng chung Map. IC cache offset theo Map tại mỗi chỗ truy cập: mono, poly hay megamorphic. TurboFan tối ưu dựa trên feedback. Khi giả định bị phá (Map lạ, kiểu lạ), V8 deopt về bytecode. Phát hiện bằng `--trace-deopt` hoặc CPU profile. Cách tránh: shape ổn định, không `delete`, không trộn kiểu. Nhưng chỉ tối ưu hot path sau khi đã đo.

## Bài tập

1. Chạy `starve.mjs` với `UV_THREADPOOL_SIZE=1`, `4` và `8`. Giải thích thứ tự và thời gian in ra.
2. Thay `dns.lookup('localhost', ...)` bằng `dns.resolve4('example.com', ...)` (cần mạng). Callback có còn phải chờ `pbkdf2` không? Vì sao?
3. Chạy `gc.mjs` với `--max-semi-space-size=1` và `--max-semi-space-size=64`. Đếm số dòng `Scavenge`, ghi lại tổng thời gian pause.
4. Viết script push object vào một mảng toàn cục cho tới khi crash, chạy với `--max-old-space-size=64 --heapsnapshot-near-heap-limit=1`. Mở file `.heapsnapshot` trong Chrome DevTools và tìm "thủ phạm".
5. Nếu có Docker: so sánh `heap_size_limit` khi chạy `node -e` trong `node:22-slim` có và không có `-m 256m`. Kết luận: có nên tin giá trị mặc định không?

## Đọc thêm

- [libuv: Thread pool work scheduling](https://docs.libuv.org/en/v1.x/threadpool.html)
- [Node.js: dns — Implementation considerations](https://nodejs.org/api/dns.html#implementation-considerations)
- [Node.js: Command-line options (`--max-old-space-size`, `--max-semi-space-size`)](https://nodejs.org/api/cli.html)
- [Node.js: v8 module (`getHeapStatistics`, heap snapshot)](https://nodejs.org/api/v8.html)
- [V8 blog: Trash talk — the Orinoco garbage collector](https://v8.dev/blog/trash-talk)
- [V8 blog: Fast properties in V8](https://v8.dev/blog/fast-properties)
- [V8 blog: Maglev — V8's fastest optimizing JIT](https://v8.dev/blog/maglev)
