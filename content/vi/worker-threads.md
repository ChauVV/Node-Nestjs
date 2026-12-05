## Mục tiêu

- Nhận ra khi nào event loop bị chặn bởi việc CPU-bound, và vì sao chia nhỏ việc hay tăng thread pool không giải quyết được.
- Dùng `Worker`, `workerData`, `parentPort` và `MessageChannel` để chạy JavaScript song song.
- Hiểu chi phí truyền dữ liệu giữa các thread: structured clone, `transferList`, `SharedArrayBuffer` và `Atomics`.
- Dùng worker pool (Piscina) trong NestJS đúng cách: kích thước pool, giới hạn hàng đợi, timeout và huỷ task.
- Biết khi nào **không** nên dùng worker.

## Khái niệm

Bài Event loop chi tiết đã chia nhỏ việc nặng bằng `setImmediate` để loop không bị treo, nhưng tổng thời gian vẫn chiếm trọn một core. Bài Node internals cho thấy thread pool của libuv chỉ chạy code C++ (`fs`, `crypto`, `zlib`), không chạy JS của bạn. Muốn chạy **JavaScript** trên nhiều core trong cùng một process, bạn cần `worker_threads`.

### Worker là gì

Mỗi worker là một **V8 isolate riêng** với heap, global, module cache và event loop riêng, chạy trên một OS thread riêng nhưng nằm trong cùng process. Main thread và worker **không dùng chung object JS**. Chúng giao tiếp bằng message, hoặc qua vùng nhớ chia sẻ (`SharedArrayBuffer`).

- `workerData` được copy một lần lúc tạo worker. Sau đó hai bên nói chuyện qua `parentPort.postMessage()` và sự kiện `'message'`. `MessageChannel` tạo thêm một cặp `MessagePort` để hai worker nói chuyện trực tiếp với nhau.
- Exception không bắt trong worker làm worker dừng và phát sự kiện `'error'` ở main thread. Process vẫn sống, nhưng nếu không ai nghe `'error'` thì main thread sẽ crash.
- Bên trong worker, `process.exit()` chỉ dừng thread đó, `process.env` là bản copy, và signal không được gửi tới.
- `resourceLimits: { maxOldGenerationSizeMb }` giới hạn heap của worker. Vượt giới hạn thì chỉ worker bị dừng, không phải cả process.
- Thread pool của libuv là **của cả process**. Mọi worker dùng chung 4 thread mặc định cho `fs`, `dns.lookup`, `crypto` bất đồng bộ.

### worker_threads, child_process hay cluster

| | `worker_threads` | `child_process` / `cluster` |
|---|---|---|
| Đơn vị | Thread trong cùng process | Process riêng |
| Bộ nhớ | Heap riêng, chia sẻ được qua `SharedArrayBuffer` | Tách biệt hoàn toàn |
| Chi phí khởi động | Vài chục ms trở lên, vài MB RAM mỗi worker | Lớn hơn: cả một runtime Node mới |
| Giao tiếp | `postMessage`, transfer, shared memory | IPC (serialize), socket, stdin/stdout |
| Dùng cho | Tính toán CPU bên trong một service | Chạy chương trình khác, scale HTTP lên nhiều core (bài child_process và cluster) |

### Truyền dữ liệu giữa các thread

| Cách | Chi phí | Lưu ý |
|---|---|---|
| **Structured clone** (mặc định) | Copy toàn bộ, tỉ lệ với kích thước. Chặn bên gửi lúc serialize, bên nhận lúc deserialize | Không gửi được function. Class instance mất prototype, thành object thường |
| **Transfer** (`postMessage(v, [buf])`) | Gần như bằng 0: chuyển quyền sở hữu `ArrayBuffer`, không copy | Bên gửi mất dữ liệu: `byteLength` thành 0 |
| **`SharedArrayBuffer`** | Không copy, cả hai bên cùng thấy một vùng nhớ | Có race condition. Phải dùng `Atomics` để đọc, ghi, chờ (`Atomics.wait`/`notify`) |

Bẫy với `Buffer`: `Buffer.from()` và `Buffer.allocUnsafe()` cỡ nhỏ lấy bộ nhớ từ một **pool 8KB dùng chung**. Clone một Buffer như vậy sẽ gửi đi cả pool, có thể chứa dữ liệu khác. Đưa nó vào `transferList` thì từ Node 21 bị ném lỗi. Muốn transfer, hãy cấp phát riêng bằng `Buffer.alloc()` hoặc `new Uint8Array()`.

### Worker pool

Tạo worker tốn thời gian và RAM, nên không tạo mới cho mỗi request. Một **pool** giữ sẵn N worker và một hàng đợi task. Pool dùng được trong production phải có:

- **Kích thước** khoảng số core trừ một (`os.availableParallelism() - 1`) để main thread còn chỗ chạy. Trong container, hãy cấu hình theo CPU limit thay vì tin vào số core của máy host.
- **Giới hạn hàng đợi**: hàng đợi đầy thì từ chối ngay (503) thay vì để latency và RAM tăng vô hạn. Piscina mặc định `maxQueue` là `Infinity`, nên phải tự đặt.
- **Timeout và huỷ**: JS đang chạy không tự dừng được. Huỷ task đang chạy nghĩa là terminate worker đó, rồi tạo worker mới. Piscina làm việc này khi `AbortSignal` bị kích hoạt.
- **Đóng pool** khi app tắt (`pool.destroy()`).

### Khi nào không nên dùng worker

- **Việc I/O-bound** (query DB, gọi HTTP, đọc file): đã bất đồng bộ sẵn, worker chỉ thêm chi phí.
- **Việc nhỏ** (dưới vài ms): chi phí gửi message và clone lớn hơn phần lợi.
- **Thư viện native đã có bản async**: `crypto.pbkdf2`, `zlib` async, `argon2`, `sharp` đã chạy ngoài main thread.
- **Job dài, cần retry và không được mất**: đưa vào queue (bài BullMQ). Worker trong process sẽ chết theo process khi deploy.
- **Kết quả trả về lớn**: parse JSON 100MB trong worker rồi gửi object về main thì phần clone tốn gần bằng chính `JSON.parse`. Worker chỉ có lợi khi kết quả gửi về nhỏ.

## Ví dụ

Tính khoảng cách Levenshtein giữa hai phiên bản hợp đồng. Thuật toán O(n·m) thuần CPU, không có gì để `await`. Cùng một file vừa là main vừa là worker:

```js
// diff-worker.mjs — chạy: node diff-worker.mjs main, rồi: node diff-worker.mjs worker
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';

export function editDistance(a, b) {
  let prev = new Uint32Array(b.length + 1).map((_, j) => j);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

if (!isMainThread) {
  // Phần này chạy trong worker: V8 isolate riêng, event loop riêng
  parentPort.postMessage(editDistance(workerData.a, workerData.b));
} else {
  const runInWorker = (a, b) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { a, b } });
      worker.once('message', resolve);
      worker.once('error', reject); // exception trong worker → sự kiện 'error' ở main thread
      worker.once('exit', (code) => code !== 0 && reject(new Error(`worker exit ${code}`)));
    });

  const v1 = 'Bên A cam kết bồi thường toàn bộ thiệt hại phát sinh. '.repeat(250);
  const v2 = v1.replaceAll('bồi thường', 'bồi hoàn');

  // Giả lập "request khác" cần được phục vụ mỗi 10ms, ghi lại lần phải chờ lâu nhất
  let ticks = 0, maxGap = 0, last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
  }, 10);

  const t0 = performance.now();
  const mode = process.argv[2] ?? 'main';
  const distance = mode === 'worker' ? await runInWorker(v1, v2) : editDistance(v1, v2);
  const ms = performance.now() - t0;
  await sleep(20); // cho timer kịp chạy nếu loop vừa bị chặn
  clearInterval(timer);

  console.log(`${mode}: distance=${distance}, ${ms.toFixed(0)}ms, setInterval chạy ${ticks} lần, ` +
    `lần chờ lâu nhất ${maxGap.toFixed(0)}ms`);
}
```

Kết quả tham khảo: bản `main` mất khoảng 1–2 giây tuỳ máy, `setInterval` chỉ chạy 2 lần và có lần phải chờ suốt chừng ấy thời gian. Bản `worker` tổng thời gian tương đương, nhưng `setInterval` chạy vài chục lần và lần chờ lâu nhất chỉ vài chục ms, phần lớn là chi phí đồng bộ của `new Worker()`. Việc không nhanh hơn, nhưng **main thread vẫn phục vụ được request khác**.

Clone và transfer. Worker viết inline với `eval: true` (code inline chạy kiểu CommonJS):

```js
// transfer.mjs — chạy: node transfer.mjs
import { Worker } from 'node:worker_threads';

const worker = new Worker(
  `const { parentPort } = require('node:worker_threads');
   parentPort.on('message', (m) => parentPort.postMessage(m.byteLength));`,
  { eval: true },
);

function send(data, transferList) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    worker.once('message', (bytes) =>
      resolve(`${bytes / 2 ** 20}MB trong ${(performance.now() - t0).toFixed(1)}ms`));
    worker.postMessage(data, transferList);
  });
}

const scan = new Uint8Array(256 * 2 ** 20); // ví dụ: 256MB ảnh scan hợp đồng
console.log('clone   :', await send(scan));
console.log('transfer:', await send(scan, [scan.buffer]));
console.log('sau transfer, scan.byteLength =', scan.byteLength); // 0: main thread mất quyền dùng

const small = Buffer.from('HD-2026-0042'); // nằm trong pool 8KB dùng chung
try {
  worker.postMessage(small, [small.buffer]);
} catch (err) {
  console.log('Không transfer được buffer từ pool:', err.message); // Node 21+ ném lỗi
}
await worker.terminate();
```

Kết quả tham khảo: clone 256MB mất từ vài trăm ms đến khoảng 1 giây tuỳ máy, transfer chỉ dưới vài ms.

`SharedArrayBuffer`: 4 worker cùng tăng một bộ đếm 5 triệu lần mỗi worker:

```js
// atomics.mjs — chạy: node atomics.mjs
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const THREADS = 4;
const N = 5_000_000;

if (!isMainThread) {
  const { shared, atomic } = workerData;
  const counter = new Int32Array(shared); // cùng một vùng nhớ với main thread, không copy
  for (let i = 0; i < N; i++) {
    if (atomic) Atomics.add(counter, 0, 1);
    else counter[0]++; // đọc → cộng → ghi: ba bước, thread khác có thể chen vào giữa
  }
} else {
  for (const atomic of [false, true]) {
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    await Promise.all(
      Array.from({ length: THREADS }, () =>
        new Promise((resolve, reject) =>
          new Worker(new URL(import.meta.url), { workerData: { shared, atomic } })
            .once('exit', resolve)
            .once('error', reject))),
    );
    const total = new Int32Array(shared)[0];
    console.log(`${atomic ? 'Atomics.add ' : 'counter[0]++'}: ${total} / ${THREADS * N}`);
  }
}
```

Kết quả: `counter[0]++` mỗi lần chạy ra một số khác nhau, thường thiếu hàng triệu (ví dụ `15405490 / 20000000`). `Atomics.add` luôn đúng `20000000`.

Trong NestJS, dùng pool có sẵn thay vì tự viết (`npm i piscina`). File worker chỉ import hàm thuần (`editDistance` ở trên, đặt trong `edit-distance.ts` và thêm kiểu cho tham số):

```ts
// src/diff/diff.worker.ts — mỗi thread trong pool chạy default export này
import { editDistance } from './edit-distance.js'; // KHÔNG import Nest module, DB hay config ở đây

export default function ({ a, b }: { a: string; b: string }): number {
  return editDistance(a, b);
}
```

```ts
// src/diff/diff.service.ts
import { Injectable, OnModuleDestroy, RequestTimeoutException, ServiceUnavailableException } from '@nestjs/common';
import { availableParallelism } from 'node:os';
import { Piscina } from 'piscina';

const MAX_QUEUE = 100;

@Injectable()
export class DiffService implements OnModuleDestroy {
  private readonly pool = new Piscina({
    filename: new URL('./diff.worker.js', import.meta.url).href, // file .js đã build, nằm cạnh service
    maxThreads: Number(process.env.DIFF_THREADS) || Math.max(1, availableParallelism() - 1),
    maxQueue: MAX_QUEUE, // mặc định là Infinity
    idleTimeout: 30_000, // thread rảnh 30 giây thì đóng bớt
  });

  async distance(a: string, b: string): Promise<number> {
    if (this.pool.queueSize >= MAX_QUEUE) {
      throw new ServiceUnavailableException('Hệ thống đang bận, thử lại sau'); // backpressure: từ chối sớm
    }
    try {
      return await this.pool.run({ a, b }, { signal: AbortSignal.timeout(5_000) });
    } catch (err) {
      // Huỷ task đang chạy: Piscina terminate thread đó rồi tạo thread mới
      if (err instanceof Error && err.name === 'AbortError') throw new RequestTimeoutException();
      throw err;
    }
  }

  onModuleDestroy() {
    return this.pool.destroy();
  }
}
```

Controller chỉ cần `await this.diff.distance(v1.text, v2.text)`. Trong lúc tính, event loop của API vẫn rảnh cho các request khác.

## Lỗi thường gặp

- **Tạo `new Worker()` cho mỗi request.** Tốn hàng chục ms và vài MB mỗi lần, số thread tăng không kiểm soát khi tải cao. Dùng pool.
- **Không nghe `'error'` và `'exit'`.** Worker crash thì promise chờ `'message'` treo mãi, hoặc main thread crash vì sự kiện `'error'` không có listener.
- **Hàng đợi không giới hạn.** Khi tải vượt khả năng, task xếp hàng vô hạn: RAM tăng, latency tăng đến mức client đã timeout từ lâu mà server vẫn còn tính.
- **Gửi dữ liệu lớn qua lại nhiều lần**, tưởng là chia sẻ nhưng thực chất mỗi lần đều copy. Gửi một lần, hoặc transfer, hoặc để worker tự đọc dữ liệu từ nguồn (file, DB).
- **Gửi function hoặc class instance.** Function gây `DataCloneError`. Instance đến nơi chỉ còn là object thường, mất method.
- **File worker import cả app**: Nest module, DB pool, config. Mỗi thread mở thêm connection và khởi động chậm. Module có code chạy ngay khi import (ví dụ nhánh `if (!isMainThread)` như `diff-worker.mjs`) cũng sẽ chạy trong mọi worker của pool.
- **Pool lớn hơn số core**, hoặc tính theo số core của host trong container bị giới hạn CPU. Các thread tranh nhau CPU, tổng thông lượng không tăng mà latency tăng.

## Câu hỏi phỏng vấn

**1. Node chạy JS trên một thread. Vì sao việc CPU-bound nguy hiểm, và có những cách xử lý nào?**

> Gợi ý: Trong lúc một hàm đồng bộ chạy, event loop không làm gì khác: mọi request, timer, health check đều chờ. Các cách: chia nhỏ bằng `setImmediate` (vẫn một core, chỉ nhường lượt), `worker_threads` cho tính toán ngắn cần kết quả ngay, job queue (BullMQ) cho việc dài cần retry, tách service riêng (Go, Rust) hoặc dùng native addon/WASM. Đo bằng `monitorEventLoopDelay` và `eventLoopUtilization` trước khi chọn.

**2. So sánh `worker_threads`, `child_process` và `cluster`.**

> Gợi ý: Worker là thread trong cùng process: khởi động nhanh hơn, ít RAM hơn, chia sẻ được bộ nhớ qua `SharedArrayBuffer`, giao tiếp bằng `postMessage`. Dùng cho tính toán CPU bên trong service. `child_process` chạy một chương trình khác (ffmpeg, LibreOffice, script Python), cô lập hoàn toàn. `cluster` fork nhiều process Node cùng nghe một port để tận dụng nhiều core cho HTTP. Trong Kubernetes thường chạy nhiều replica thay cho cluster.

**3. Dữ liệu đi giữa các thread như thế nào? Chi phí của từng cách?**

> Gợi ý: Mặc định là structured clone: copy toàn bộ, chi phí tỉ lệ với kích thước, chặn cả hai bên lúc serialize/deserialize, không gửi được function, mất prototype. Transfer chuyển quyền sở hữu `ArrayBuffer` gần như miễn phí, bên gửi mất dữ liệu. `SharedArrayBuffer` cho hai bên cùng truy cập một vùng nhớ, cần `Atomics` để tránh race. Chú ý Buffer nhỏ lấy từ pool dùng chung: clone thì gửi cả pool, transfer thì bị lỗi.

**4. Thiết kế endpoint so sánh hai phiên bản hợp đồng, mỗi lần tốn khoảng 2 giây CPU.**

> Gợi ý: Nếu client cần kết quả ngay: worker pool cỡ số core trừ một, hàng đợi có giới hạn, đầy thì trả 503 kèm `Retry-After`, timeout bằng `AbortSignal` để terminate worker chạy quá lâu, đóng pool khi shutdown. Theo dõi kích thước hàng đợi và thời gian chờ. Nếu có thể trả kết quả sau: đưa job vào BullMQ, trả 202 kèm job id, worker process riêng xử lý và scale độc lập với API. Cache kết quả theo hash của hai văn bản.

**5. Tăng `UV_THREADPOOL_SIZE` có thay thế được worker threads không?**

> Gợi ý: Không. Thread pool của libuv chỉ chạy các tác vụ C++ của Node (`fs`, `dns.lookup`, `crypto`, `zlib`), không chạy JS. Vòng lặp JS nặng vẫn chặn event loop dù pool lớn đến đâu. Ngược lại, worker threads chạy JS nhưng vẫn dùng chung thread pool của cả process, nên worker gọi nhiều `fs` hay `crypto` vẫn có thể làm pool cạn.

## Bài tập

1. Chạy `diff-worker.mjs` ở hai chế độ, rồi đổi `repeat(250)` thành `repeat(10)`. Với input nhỏ, dùng worker còn có lợi không? Giải thích bằng chi phí khởi động worker.
2. Tự viết một worker pool đơn giản không dùng thư viện: N worker cố định, hàng đợi có giới hạn, mỗi task có id để ghép kết quả với promise, worker chết thì tạo lại.
3. Đo clone và transfer với các kích thước 1KB, 1MB, 100MB. Vẽ bảng và tìm ngưỡng mà việc gửi dữ liệu sang worker bắt đầu đáng kể.
4. Thêm endpoint `/health` vào app NestJS có `DiffService`. Bắn tải vào endpoint diff bằng `npx autocannon -c 20 -d 10`, đo p99 của `/health` khi dùng pool và khi gọi `editDistance` trực tiếp trên main thread.

## Đọc thêm

- [Node.js: Worker threads](https://nodejs.org/api/worker_threads.html)
- [Node.js: Don't block the event loop (or the worker pool)](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
- [MDN: SharedArrayBuffer](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer)
- [MDN: Atomics](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics)
- [Piscina](https://github.com/piscinajs/piscina)
- [libuv: Thread pool work scheduling](https://docs.libuv.org/en/v1.x/threadpool.html)
