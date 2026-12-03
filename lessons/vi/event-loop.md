## Mục tiêu

- Kể đúng các phase của event loop và biết mỗi loại callback chạy ở phase nào.
- Phân biệt hàng đợi `process.nextTick` với hàng đợi microtask của Promise, và biết khi nào chúng được xả.
- Giải thích được vì sao `setTimeout(0)` và `setImmediate` có lúc đổi thứ tự, có lúc không.
- Đoán chính xác output của các bài "console.log thứ tự" mà interviewer rất thích hỏi.
- Phát hiện và xử lý tình trạng event loop bị chặn hoặc bị "bỏ đói" (starvation).

## Khái niệm

Bài **Node.js là gì** đã giải thích vì sao cần event loop. Bài này đi vào chi tiết: **thứ tự** các callback được chạy.

### Các phase của một vòng lặp

Event loop do libuv cài đặt. Mỗi vòng (tick) đi qua các phase theo thứ tự cố định. Mỗi phase có một hàng đợi callback riêng.

| Phase | Chạy gì |
|---|---|
| **timers** | Callback của `setTimeout`, `setInterval` đã đến hạn. |
| **pending callbacks** | Một số callback I/O bị hoãn từ vòng trước, ví dụ lỗi TCP như `ECONNREFUSED`. |
| **idle, prepare** | Nội bộ của Node, bạn không dùng trực tiếp. |
| **poll** | Lấy sự kiện I/O mới và chạy callback I/O (đọc file xong, socket có dữ liệu...). Nếu không có việc gì, loop **đứng chờ** I/O ở đây. |
| **check** | Callback của `setImmediate`. |
| **close callbacks** | Callback đóng, ví dụ `socket.on('close')` khi socket bị `destroy()`. |

```text
   ┌──────────────► timers ─────────────┐
   │                                    ▼
close callbacks                  pending callbacks
   ▲                                    │
   │                                    ▼
 check ◄──────── poll ◄──────── idle, prepare
```

Chi tiết quan trọng của **poll**: nếu hàng đợi poll rỗng, loop sẽ chờ I/O, nhưng chỉ chờ đến khi timer gần nhất tới hạn. Nếu đã có `setImmediate` đang chờ, loop **không chờ** mà đi thẳng sang check.

Timer chỉ đảm bảo **thời gian tối thiểu**, không đảm bảo chính xác. `setTimeout(fn, 0)` thực chất là `setTimeout(fn, 1)`. Nếu main thread đang bận, timer sẽ chạy trễ.

### Hai hàng đợi "chen ngang": nextTick và microtask

Ngoài các phase trên, Node có hai hàng đợi **không thuộc libuv**:

1. **nextTick queue**: callback của `process.nextTick`. Đây là hàng đợi riêng của Node.
2. **microtask queue**: callback của `Promise.then/catch/finally`, phần code sau `await`, và `queueMicrotask`. Hàng đợi này do V8 quản lý.

Quy tắc cần nhớ: **sau mỗi callback** (mỗi timer, mỗi immediate, mỗi callback I/O), trước khi chạy callback tiếp theo, Node xả hai hàng đợi này theo thứ tự:

```text
chạy hết nextTick queue → chạy hết microtask queue → nếu nextTick queue lại có việc, lặp lại
```

Hai hàng đợi được xả **đến khi rỗng**. Nếu callback trong đó lại thêm việc mới vào hàng đợi, việc mới cũng được chạy luôn, không chờ sang phase sau. Đây là nguồn gốc của lỗi starvation.

Từ Node 11, microtask được xả **giữa từng callback** `setTimeout`/`setImmediate`, giống trình duyệt. Trước Node 11, chúng chỉ được xả giữa các phase. Nhiều bài blog cũ vẫn mô tả cách cũ.

### setTimeout(0) hay setImmediate chạy trước?

- **Trong main module**: **không xác định**. Khi loop bắt đầu, nếu đã qua 1ms kể từ lúc gọi `setTimeout`, timer chạy trước. Nếu chưa, loop đi qua poll rồi tới check, nên `setImmediate` chạy trước. Kết quả phụ thuộc vào tốc độ máy và tải lúc đó.
- **Trong một callback I/O**: **luôn là `setImmediate` trước**. Callback I/O chạy ở phase poll. Phase kế tiếp là check, còn timers phải đợi vòng sau.

## Ví dụ

### Bài đoán output

Đoán output trước khi chạy. Đoạn code đặt trong callback `readFile` để thứ tự hoàn toàn xác định.

```js
// puzzle.mjs — chạy: node puzzle.mjs
import { readFile } from 'node:fs';

readFile(import.meta.filename, () => {
  console.log('A');

  setTimeout(() => console.log('B'), 0);
  setImmediate(() => console.log('C'));

  Promise.resolve().then(() => {
    console.log('D');
    process.nextTick(() => console.log('E'));
  });

  process.nextTick(() => {
    console.log('F');
    Promise.resolve().then(() => console.log('G'));
  });

  (async () => {
    console.log('H');
    await null;
    console.log('I');
  })();

  console.log('J');
});
```

Đáp án: `A H J F D I G E C B`.

1. Code đồng bộ chạy trước: `A`. Thân hàm `async` chạy đồng bộ đến `await` đầu tiên: `H`. Rồi `J`.
2. Lúc này nextTick queue có `[F]`, microtask queue có `[D, I]`.
3. Xả nextTick: in `F`, thêm `G` vào microtask queue, giờ là `[D, I, G]`.
4. Xả microtask: `D` (thêm `E` vào nextTick queue), `I`, `G`.
5. nextTick queue lại có việc nên xả tiếp: `E`.
6. Callback I/O xong, loop sang phase check: `C`. Vòng sau mới tới timers: `B`.

### setTimeout vs setImmediate trong main module

```js
// race.mjs — chạy nhiều lần: for i in $(seq 1 20); do node race.mjs | head -1; done
setTimeout(() => console.log('timeout'), 0);
setImmediate(() => console.log('immediate'));
```

Trên máy nhanh, bạn sẽ thấy phần lớn là `immediate`, thỉnh thoảng là `timeout`. Thêm một vòng lặp bận 5ms ở cuối file (`const e = Date.now() + 5; while (Date.now() < e) {}`), lần nào cũng là `timeout`, vì timer 1ms đã tới hạn trước khi loop bắt đầu.

### Starvation: nextTick đệ quy chặn cả timer

```js
// starve.mjs
let n = 0;
setTimeout(() => console.log(`timeout chạy khi n = ${n}`), 0);

function spin() {
  if (++n < 1_000_000) process.nextTick(spin); // thử đổi thành setImmediate(spin)
}
spin();
```

Với `process.nextTick`, output là `timeout chạy khi n = 1000000`. Timer phải đợi cả triệu callback. Đổi sang `setImmediate`, timer chạy sau vài vòng (ví dụ `n = 5`), vì mỗi `setImmediate` mới được thêm vào sẽ chạy ở vòng **sau**.

### Chia nhỏ việc nặng để không chặn loop

Đếm điều khoản "bồi thường" trong 3 triệu dòng hợp đồng. Một timer được đặt trước để đo xem loop bị chặn bao lâu.

```js
// chunking.mjs — chạy: node chunking.mjs sync, rồi node chunking.mjs chunked
import { setImmediate as yieldToLoop } from 'node:timers/promises';

const clauses = Array.from({ length: 3_000_000 }, (_, i) =>
  i % 7 === 0 ? `Điều ${i}: bồi thường thiệt hại` : `Điều ${i}: điều khoản chung`,
);

function countSync() {
  let n = 0;
  for (const c of clauses) if (c.includes('bồi thường')) n++;
  return n;
}

async function countChunked(size = 100_000) {
  let n = 0;
  for (let i = 0; i < clauses.length; i += size) {
    const end = Math.min(i + size, clauses.length);
    for (let j = i; j < end; j++) if (clauses[j].includes('bồi thường')) n++;
    await yieldToLoop(); // nhường event loop cho timer / I/O khác
  }
  return n;
}

const t0 = performance.now();
setTimeout(() => console.log(`setTimeout(0) phải chờ ${(performance.now() - t0).toFixed(0)}ms`), 0);

const n = process.argv[2] === 'chunked' ? await countChunked() : countSync();
console.log(`${n} điều khoản, xong sau ${(performance.now() - t0).toFixed(0)}ms`);
```

Kết quả tham khảo: bản `sync` làm timer chờ khoảng 125ms. Bản `chunked` chỉ làm timer chờ khoảng 6ms, tổng thời gian gần như không đổi. Trong một server, 125ms đó là 125ms mọi request khác bị treo.

## Lỗi thường gặp

- **Nghĩ `await` là "nhường event loop".** `await` một giá trị đã resolve chỉ thêm một microtask. Một vòng `for` với `await Promise.resolve()` bên trong vẫn chặn timer và I/O. Muốn nhường thật thì dùng `setImmediate` (bản promise trong `node:timers/promises`).
- **Dùng `process.nextTick` đệ quy hoặc trong vòng lặp lớn.** Hàng đợi nextTick được xả đến khi rỗng, nên I/O bị bỏ đói. Chỉ dùng `nextTick` khi cần chạy "ngay sau code hiện tại", ví dụ emit sự kiện sau khi constructor trả về.
- **Học thuộc "nextTick luôn chạy trước Promise".** Điều này chỉ đúng khi cả hai được đăng ký trong cùng một callback thông thường. Ở **top-level của file ESM** (`.mjs`), code module đang chạy bên trong một microtask, nên `Promise.then` chạy **trước** `process.nextTick`. File CommonJS (`.cjs`) thì ngược lại. Đây là lý do bài đoán output ở trên đặt code trong callback `readFile`.
- **Tin vào bài blog cũ trước Node 11** nói rằng microtask chỉ chạy giữa các phase. Từ Node 11, chúng chạy sau từng callback.
- **Dùng `setTimeout` để đo hoặc hẹn giờ chính xác.** Timer là ngưỡng tối thiểu. Loop bận thì timer trễ.

## Câu hỏi phỏng vấn

**1. Kể tên các phase của event loop trong Node.js.**

> Gợi ý: timers (setTimeout/setInterval) → pending callbacks (một số lỗi I/O bị hoãn) → idle/prepare (nội bộ) → poll (lấy và chạy callback I/O, có thể đứng chờ I/O) → check (setImmediate) → close callbacks (`'close'` của socket/handle). Ngoài ra có nextTick queue và microtask queue, được xả sau mỗi callback chứ không phải là một phase. Loop thoát khi không còn handle hay request nào đang hoạt động.

**2. So sánh `process.nextTick`, `Promise.then`, `setImmediate` và `setTimeout(fn, 0)`.**

> Gợi ý: nextTick và Promise không thuộc libuv mà được xả ngay sau callback hiện tại: nextTick trước, rồi microtask, lặp đến khi cả hai rỗng. `setImmediate` chạy ở phase check, `setTimeout(0)` (thực chất 1ms) chạy ở phase timers của vòng sau. Tên gọi dễ gây nhầm: `nextTick` chạy "ngay lập tức" hơn `setImmediate`. Lưu ý thêm trường hợp top-level ESM, nơi Promise chạy trước nextTick.

**3. `setTimeout(fn, 0)` và `setImmediate(fn)`, cái nào chạy trước?**

> Gợi ý: Ở main module thì không xác định, vì phụ thuộc việc đã qua 1ms hay chưa khi loop vào phase timers. Trong callback I/O thì `setImmediate` luôn trước, vì phase ngay sau poll là check. Vì vậy, muốn "chạy sau I/O hiện tại" thì dùng `setImmediate`.

**4. Production API thỉnh thoảng có p99 latency tăng vọt mà CPU trung bình không cao. Bạn điều tra thế nào?**

> Gợi ý: Nghi event loop bị chặn bởi một đoạn code đồng bộ nặng, ví dụ `JSON.parse` payload lớn, regex backtracking, hàm `*Sync`, hoặc vòng lặp lớn. Đo bằng `monitorEventLoopDelay` và `performance.eventLoopUtilization()` trong `node:perf_hooks`, đẩy lên metrics. Tìm hotspot bằng `--cpu-prof` hoặc clinic.js. Cách xử lý: chia nhỏ việc bằng `setImmediate`, giới hạn kích thước input, chuyển việc CPU-bound sang `worker_threads` hoặc job queue (xem bài worker_threads và bài BullMQ).

**5. Vì sao gọi `process.nextTick` đệ quy nguy hiểm hơn `setImmediate` đệ quy?**

> Gợi ý: nextTick queue được xả đến khi rỗng trước khi loop đi tiếp, nên đệ quy nextTick không bao giờ trả quyền cho phase poll. I/O và timer bị bỏ đói vô thời hạn. `setImmediate` đăng ký thêm trong phase check sẽ chạy ở vòng sau, nên loop vẫn đi qua timers và poll.

**6. Khi nào nên dùng `process.nextTick` một cách hợp lý?**

> Gợi ý: Khi API cần luôn bất đồng bộ cho nhất quán, tránh trường hợp lúc thì gọi callback đồng bộ, lúc thì bất đồng bộ (vấn đề "Zalgo"). Ví dụ khác: emit lỗi từ constructor sau khi người dùng đã kịp gắn listener. Trong code ứng dụng hiện đại, `queueMicrotask` hoặc Promise thường đủ dùng.

## Bài tập

1. Viết lại bài đoán output nhưng đặt code ở top-level file `.mjs`, rồi ở file `.cjs`. Ghi lại khác biệt và giải thích.
2. Chạy `race.mjs` 50 lần, đếm số lần `timeout` thắng. Sau đó đặt code trong callback `fs.readFile` và chạy lại.
3. Thêm vào `blocking.mjs` của bài trước một `setInterval` mỗi 10ms ghi lại độ trễ thực tế so với dự kiến. Gọi `/slow` và quan sát. Sau đó thay bằng `monitorEventLoopDelay` và in `p99`.
4. Sửa `countChunked` để nhận một `AbortSignal` và dừng giữa chừng khi bị huỷ.

## Đọc thêm

- [Node.js: The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Understanding process.nextTick()](https://nodejs.org/en/learn/asynchronous-work/understanding-processnexttick)
- [Node.js: Understanding setImmediate()](https://nodejs.org/en/learn/asynchronous-work/understanding-setimmediate)
- [Node.js API: perf_hooks.monitorEventLoopDelay](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)
- [libuv: Design overview](https://docs.libuv.org/en/v1.x/design.html)
