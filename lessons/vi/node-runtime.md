## Mục tiêu

- Hiểu Node.js gồm những thành phần nào: V8, libuv, các binding C++ và thư viện chuẩn.
- Giải thích được câu "Node là single-thread" đúng ở đâu, sai ở đâu.
- Biết khi nào nên chọn Node và khi nào không.

## Khái niệm

**Node.js là một runtime**, không phải ngôn ngữ hay framework. Nó cho phép chạy JavaScript bên ngoài trình duyệt. Node gồm các phần sau:

| Thành phần | Vai trò |
|---|---|
| **V8** | Engine JavaScript của Google. Biên dịch JS ra mã máy (JIT) và quản lý bộ nhớ (GC). |
| **libuv** | Thư viện C cung cấp event loop, I/O bất đồng bộ (network, file, timer) và một thread pool. |
| **Bindings C++** | Cầu nối giữa JS và libuv/OS, ví dụ `fs`, `crypto`, `zlib`. |
| **Thư viện chuẩn** | Các module `node:fs`, `node:http`, `node:stream`... viết bằng JS bọc quanh bindings. |

### "Single-thread" nghĩa là gì?

**Code JavaScript của bạn** chạy trên **một thread duy nhất** (main thread). Tại một thời điểm chỉ một đoạn JS được thực thi, nên không có race condition kiểu hai thread cùng sửa một biến.

Nhưng **Node không chỉ có một thread**:

- **Network I/O** (socket, HTTP): libuv dùng cơ chế bất đồng bộ của OS (epoll trên Linux, kqueue trên macOS). Không tốn thread nào cho mỗi kết nối.
- **File I/O, DNS lookup, crypto, zlib**: chạy trên **thread pool của libuv**, mặc định có 4 thread (`UV_THREADPOOL_SIZE`).
- **V8** có thêm các thread riêng cho GC và biên dịch.

Mô hình này gọi là **non-blocking I/O**. Main thread giao việc I/O cho OS hoặc thread pool rồi làm việc khác. Khi I/O xong, callback được đưa vào hàng đợi, và **event loop** lấy ra chạy trên main thread.

```
 Request đến ──► main thread (JS) ──► gửi việc I/O cho OS/libuv ──► tiếp tục xử lý request khác
                       ▲                                   │
                       └──────── event loop ◄── I/O xong ──┘
```

### Hệ quả quan trọng

- Node rất mạnh với **I/O-bound**: API server, proxy, realtime, xử lý nhiều kết nối đồng thời. Một process có thể giữ hàng chục nghìn kết nối.
- Node yếu với **CPU-bound** nếu viết ngây thơ. Một vòng lặp tính toán nặng 2 giây trên main thread sẽ **chặn mọi request khác** trong 2 giây đó. Cách xử lý (bài Senior): `worker_threads`, tách service, hoặc dùng job queue.

## Ví dụ

Lưu đoạn code sau thành `blocking.mjs`, chạy `node blocking.mjs`, rồi mở hai tab: một tab vào `http://localhost:3000/slow`, ngay sau đó tab kia vào `http://localhost:3000/fast`.

```js
import http from 'node:http';

http
  .createServer((req, res) => {
    if (req.url === '/slow') {
      // Chiếm main thread 5 giây (CPU-bound, đồng bộ)
      const end = Date.now() + 5000;
      while (Date.now() < end) {}
      return res.end('slow done\n');
    }
    res.end('fast\n');
  })
  .listen(3000, () => console.log('http://localhost:3000'));
```

Bạn sẽ thấy `/fast` phải **chờ** `/slow` chạy xong. Đây là minh hoạ trực quan nhất cho việc "chặn event loop".

Giờ đổi `/slow` sang chờ bất đồng bộ:

```js
if (req.url === '/slow') {
  return setTimeout(() => res.end('slow done\n'), 5000); // không chặn
}
```

Lần này `/fast` trả về ngay. Cả hai trường hợp đều "mất 5 giây", nhưng chỉ trường hợp đầu chiếm main thread.

Xem thread pool hoạt động:

```js
// pool.mjs — chạy: node pool.mjs, rồi UV_THREADPOOL_SIZE=2 node pool.mjs
import crypto from 'node:crypto';

const start = Date.now();
for (let i = 1; i <= 4; i++) {
  crypto.pbkdf2('secret', 'salt', 300_000, 64, 'sha512', () => {
    console.log(`hash ${i} xong sau ${Date.now() - start}ms`);
  });
}
```

Với 4 thread, 4 hash xong gần như cùng lúc. Với `UV_THREADPOOL_SIZE=2`, chúng xong theo hai đợt, đợt sau chậm gấp đôi.

## Lỗi thường gặp

- **Nói "Node là single-thread nên không chạy song song được".** Chỉ JS của bạn chạy trên một thread. I/O vẫn chạy song song trong OS hoặc thread pool.
- **Dùng API đồng bộ trong request handler**, ví dụ `fs.readFileSync` hay `crypto.pbkdf2Sync`. Mỗi lần gọi là một lần chặn toàn bộ server. API `*Sync` chỉ nên dùng lúc khởi động.
- **`JSON.parse` một payload rất lớn** cũng là việc CPU-bound và chặn event loop. Cần giới hạn kích thước body.
- **Nghĩ rằng `async` làm code chạy trên thread khác.** `async/await` chỉ là cú pháp xử lý Promise. Vòng lặp nặng bên trong hàm `async` vẫn chặn main thread.

## Câu hỏi phỏng vấn

**1. Node.js là single-thread hay multi-thread?**

> Gợi ý: JS chạy trên một main thread, có event loop. Bên dưới, libuv có thread pool (mặc định 4) cho file I/O, DNS, crypto, zlib. Network I/O dùng cơ chế bất đồng bộ của OS. V8 còn có thread cho GC. Muốn chạy JS song song thì dùng `worker_threads`, `cluster` hoặc nhiều process.

**2. Vì sao Node xử lý được nhiều kết nối đồng thời dù chỉ có một thread?**

> Gợi ý: Non-blocking I/O. Thread không đứng chờ I/O mà đăng ký callback rồi xử lý việc khác. Mỗi kết nối tốn rất ít bộ nhớ, không cần một thread riêng như mô hình thread-per-request.

**3. Khi nào không nên dùng Node?**

> Gợi ý: Khi việc tính toán nặng CPU chiếm phần lớn workload (xử lý video, ML training, tính toán số lớn) và không tách được ra worker hay service riêng. Trong trường hợp đó, Go, Rust hoặc Python với thư viện native có thể phù hợp hơn.

**4. `UV_THREADPOOL_SIZE` là gì, khi nào cần tăng?**

> Gợi ý: Số thread trong pool của libuv, mặc định 4, tối đa 1024. Nên tăng khi app làm nhiều `fs`, `crypto.pbkdf2`, `dns.lookup` hoặc `zlib` đồng thời và bị nghẽn ở pool. Phải đặt biến này trước khi pool được dùng lần đầu, thường là qua biến môi trường.

## Bài tập

1. Chạy `blocking.mjs` và đo bằng `curl -w '%{time_total}\n' http://localhost:3000/fast` trong lúc `/slow` đang chạy.
2. Chạy `pool.mjs` với `UV_THREADPOOL_SIZE` lần lượt là 1, 2, 4, 8. Ghi lại thời gian và giải thích kết quả.
3. Viết một endpoint `/hash` dùng `crypto.pbkdf2Sync`, rồi viết lại bằng `crypto.pbkdf2` (callback). Gửi 10 request đồng thời (ví dụ `npx autocannon -c 10 -a 10 http://localhost:3000/hash`) và so sánh.

## Đọc thêm

- [Node.js: The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
- [libuv design overview](https://docs.libuv.org/en/v1.x/design.html)
