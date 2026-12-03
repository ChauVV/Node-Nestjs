## Mục tiêu

- Hiểu vì sao stream giúp xử lý file lớn với bộ nhớ gần như cố định.
- Phân biệt 4 loại stream: Readable, Writable, Duplex, Transform.
- Hiểu **backpressure**: `highWaterMark`, `write()` trả về `false`, sự kiện `'drain'`.
- Dùng `pipeline` từ `node:stream/promises` thay cho `.pipe()` để lỗi và cleanup được xử lý đúng.
- Viết được endpoint upload: stream thẳng xuống đĩa, đồng thời tính hash, kiểm tra loại file và giới hạn kích thước.

## Khái niệm

**Stream** xử lý dữ liệu theo từng mảnh (chunk) thay vì nạp toàn bộ vào RAM. Upload một bản scan hợp đồng 500MB bằng `readFile` cần 500MB RAM cho mỗi request. Với stream, mỗi request chỉ cần vài chục KB, và có thể bắt đầu xử lý trước khi nhận hết dữ liệu.

| Loại | Vai trò | Ví dụ |
|---|---|---|
| **Readable** | Nguồn dữ liệu | `fs.createReadStream`, `req` của HTTP server, `process.stdin` |
| **Writable** | Đích đến | `fs.createWriteStream`, `res` của HTTP server, `process.stdout` |
| **Duplex** | Vừa đọc vừa ghi, hai chiều độc lập | `net.Socket`, WebSocket |
| **Transform** | Duplex mà output được tính từ input | `zlib.createGzip()`, `crypto.createCipheriv()` |

Stream mặc định làm việc với **Buffer** (xem bài Buffer). Bật `objectMode: true` để truyền object JS bất kỳ, ví dụ từng bản ghi hợp đồng.

### highWaterMark và backpressure

Mỗi stream có một buffer nội bộ. `highWaterMark` là **ngưỡng** của buffer đó: từ Node 22, mặc định là 64KB cho stream byte (trước đây là 16KB), và 16 object cho `objectMode`. `fs.createReadStream` vẫn dùng 64KB như trước. Đây là ngưỡng để báo hiệu, không phải giới hạn cứng.

**Backpressure** là cơ chế báo cho nguồn biết đích đang bị nghẽn:

- Phía ghi: `writable.write(chunk)` trả về `false` khi buffer đã vượt `highWaterMark`. Đó là tín hiệu "dừng lại". Khi buffer rút xuống, stream emit `'drain'`, lúc đó mới ghi tiếp. `write()` trả `false` **không** có nghĩa dữ liệu bị bỏ. Chunk vẫn được nhận, nhưng nếu bạn bỏ qua tín hiệu và ghi tiếp, buffer sẽ phình ra không giới hạn.
- Phía đọc: trong Readable tự viết, `this.push(chunk)` trả về `false` nghĩa là nên ngừng đẩy cho đến khi `_read()` được gọi lại.

Khi nối các stream bằng `pipeline`, `.pipe()` hoặc `for await`, backpressure được xử lý **tự động**. Bạn chỉ phải tự lo khi gọi `write()` bằng tay.

### pipeline thay vì pipe

`a.pipe(b)` có xử lý backpressure, nhưng **không** truyền lỗi: nếu `a` lỗi, `b` không bị đóng, file descriptor hoặc socket bị rò rỉ, và lỗi trên mỗi stream phải tự gắn listener. `pipeline(a, b, c)` của `node:stream/promises`:

- Nối các stream và xử lý backpressure.
- Khi **bất kỳ** stream nào lỗi, `destroy()` tất cả stream còn lại.
- Trả về Promise, nên dùng được `await` và `try/catch`.
- Nhận cả **async generator function** làm Transform và **async function** làm đích cuối, rất gọn cho logic tùy chỉnh.
- Nhận `{ signal }` để huỷ cả pipeline bằng `AbortSignal`.

### Async iteration và Readable.from

- Mọi Readable đều là async iterable: `for await (const chunk of readable)`. Vòng lặp chỉ lấy chunk tiếp theo khi thân vòng lặp xong, nên backpressure có sẵn. `break` hoặc throw trong vòng lặp sẽ `destroy()` stream.
- `Readable.from(iterable)` biến array, generator hoặc async generator thành Readable (mặc định `objectMode`). Cách nhanh nhất để biến "đọc DB theo trang" thành stream.

## Ví dụ

### Thấy backpressure tận mắt

```js
// backpressure.mjs — chạy: node backpressure.mjs
import { Writable } from 'node:stream';
import { once } from 'node:events';

// Giả lập DB chậm: mỗi bản ghi mất 10ms, buffer tối đa 3 object
const slowDb = new Writable({
  objectMode: true,
  highWaterMark: 3,
  write(record, _enc, callback) {
    setTimeout(callback, 10); // gọi callback = "ghi xong, đưa chunk tiếp theo"
  },
});

for (let i = 1; i <= 8; i++) {
  const ok = slowDb.write({ id: i });
  console.log(`write #${i} → ${ok}, đang buffer ${slowDb.writableLength}`);
  if (!ok) {
    await once(slowDb, 'drain'); // dừng đến khi buffer rút hết
    console.log('  drain');
  }
}
slowDb.end();
await once(slowDb, 'finish');
console.log('xong');
```

Output cho thấy cứ đến write thứ 3 thì nhận `false`, chờ `drain`, rồi tiếp tục. Bỏ đoạn `if (!ok)` đi, cả 8 bản ghi được dồn vào buffer ngay lập tức. Với 8 triệu bản ghi, đó là cách làm sập process vì hết RAM.

### Xuất 100.000 hợp đồng ra file nén

```js
// export.mjs — chạy: node export.mjs
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { createReadStream, createWriteStream } from 'node:fs';

// Giả lập đọc DB theo trang: mỗi lúc chỉ giữ 1 trang trong RAM
async function* fetchContracts() {
  for (let page = 0; page < 1000; page++) {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `HD-${page * 100 + i}`, status: 'signed' }));
    yield* rows;
  }
}

// Transform: object vào, chuỗi NDJSON ra
const toNdjson = new Transform({
  writableObjectMode: true,
  transform(contract, _enc, callback) {
    callback(null, JSON.stringify(contract) + '\n');
  },
});

await pipeline(
  Readable.from(fetchContracts()),
  toNdjson,
  createGzip(),
  createWriteStream('contracts.ndjson.gz'),
);

// Đọc lại: async function ở cuối pipeline đóng vai trò Writable
let lines = 0;
await pipeline(createReadStream('contracts.ndjson.gz'), createGunzip(), async function (source) {
  for await (const chunk of source) for (const byte of chunk) if (byte === 10) lines++;
});
console.log(`đã xuất ${lines} hợp đồng`); // đã xuất 100000 hợp đồng
```

Vì có backpressure, generator `fetchContracts` chỉ chạy tiếp khi gzip và đĩa theo kịp. Bộ nhớ gần như không đổi dù xuất 100 nghìn hay 100 triệu dòng.

### Upload PDF: stream xuống đĩa và tính SHA-256 cùng lúc

Hash SHA-256 dùng làm tên file giúp chống trùng (cùng nội dung thì cùng tên) và làm bằng chứng toàn vẹn tài liệu, rất phổ biến trong legal tech.

```js
// upload-server.mjs — chạy: node upload-server.mjs
// thử: curl -T hop-dong.pdf http://localhost:3000/upload
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

const UPLOAD_DIR = join(import.meta.dirname, 'uploads');
const MAX_BYTES = 20 * 1024 * 1024; // 20MB
const PDF_MAGIC = Buffer.from('%PDF-');
await mkdir(UPLOAD_DIR, { recursive: true });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Transform dạng async generator: kiểm tra, đếm byte, hash, rồi chuyển chunk đi tiếp
function inspect(hash) {
  return async function* (source) {
    let size = 0;
    for await (const chunk of source) {
      // giả định chunk đầu có ít nhất 5 byte, gần như luôn đúng với HTTP body
      if (size === 0 && !chunk.subarray(0, 5).equals(PDF_MAGIC)) {
        throw new HttpError(415, 'Chỉ nhận file PDF');
      }
      size += chunk.length;
      if (size > MAX_BYTES) throw new HttpError(413, 'File quá lớn');
      hash.update(chunk);
      yield chunk;
    }
  };
}

async function handleUpload(req, res) {
  const tmpPath = join(UPLOAD_DIR, `${randomUUID()}.part`);
  const hash = createHash('sha256');
  try {
    await pipeline(req, inspect(hash), createWriteStream(tmpPath));
    const digest = hash.digest('hex');
    await rename(tmpPath, join(UPLOAD_DIR, `${digest}.pdf`)); // cùng nội dung → cùng tên
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sha256: digest }));
  } catch (err) {
    await rm(tmpPath, { force: true }); // dọn file dở dang
    res.writeHead(err.status ?? 500, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: err.status ? err.message : 'Upload thất bại' }));
  }
}

http
  .createServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/upload') return handleUpload(req, res);
    res.writeHead(404).end();
  })
  .listen(3000, () => console.log('http://localhost:3000'));
```

Kiểm tra: hash trả về phải trùng với `shasum -a 256 hop-dong.pdf`. Upload một file không phải PDF sẽ nhận `415`. Upload file lớn hơn 20MB sẽ nhận `413`, và không còn file `.part` nào trong `uploads/`.

Những điểm đáng chú ý:

- Ghi vào file tạm rồi mới `rename`. `rename` trong cùng ổ đĩa là atomic, nên không ai đọc được file ghi dở.
- Khi `inspect` throw, `pipeline` sẽ destroy cả `req` lẫn write stream. Ta chỉ cần xoá file tạm.
- Trong thực tế, upload từ trình duyệt thường là `multipart/form-data`. Khi đó dùng thư viện parse dạng stream như `busboy` (`npm i busboy`), rồi áp dụng đúng pipeline trên cho stream của từng file.

## Lỗi thường gặp

- **`readFile` hoặc gom toàn bộ body vào RAM** cho file lớn. Một vài request đồng thời là đủ làm process hết bộ nhớ.
- **Dùng `.pipe()` mà không xử lý lỗi.** Stream nguồn lỗi thì stream đích không được đóng, rò rỉ file descriptor. Dùng `pipeline`.
- **Bỏ qua giá trị trả về của `write()`** trong vòng lặp. Buffer phình ra không giới hạn, backpressure mất tác dụng.
- **Dùng `on('data')` với handler `async`.** Sự kiện `'data'` không chờ Promise, nên chunk tiếp theo vẫn đến trong khi chunk trước chưa xử lý xong. Dùng `for await` hoặc một Writable/Transform.
- **Quên gắn `'error'` cho stream** khi không dùng `pipeline`. Lỗi không có listener làm crash process (xem bài EventEmitter).
- **Gọi callback hai lần hoặc quên gọi callback** trong `transform`/`write` tự viết. Quên gọi thì stream treo mãi, gọi hai lần thì throw `ERR_MULTIPLE_CALLBACK`.
- **Tin `Content-Length` của client** để giới hạn kích thước. Phải đếm byte thực tế khi stream chạy qua, như hàm `inspect` ở trên.

## Câu hỏi phỏng vấn

**1. Backpressure là gì và Node xử lý nó như thế nào?**

> Gợi ý: Là tình trạng nguồn sinh dữ liệu nhanh hơn đích tiêu thụ, cùng với cơ chế báo nguồn chậm lại. Writable có buffer với ngưỡng `highWaterMark`. `write()` trả về `false` khi vượt ngưỡng, và stream emit `'drain'` khi đã rút bớt. `pipe`, `pipeline` và `for await` tự động pause nguồn khi nhận `false` và resume khi `drain`. Nếu bỏ qua tín hiệu này, dữ liệu dồn trong RAM và có thể gây OOM. Ví dụ: proxy file từ S3 về client mạng chậm.

**2. Vì sao nên dùng `pipeline` thay vì `.pipe()`?**

> Gợi ý: `.pipe()` không truyền lỗi và không cleanup. Stream nguồn lỗi thì đích vẫn mở, và ngược lại. `pipeline` destroy toàn bộ chuỗi khi có lỗi, gọi callback hoặc reject Promise đúng một lần, hỗ trợ `AbortSignal`, và nhận async generator làm transform. Trong code mới, gần như không có lý do để dùng `.pipe()` trực tiếp.

**3. Thiết kế endpoint upload file 1GB cho hệ thống quản lý hợp đồng.**

> Gợi ý: Không buffer vào RAM. Stream body (multipart thì parse bằng `busboy`) qua một transform kiểm tra magic bytes trên chunk đầu, đếm byte để giới hạn kích thước, tính SHA-256 khi dữ liệu chạy qua, rồi ghi vào file tạm hoặc stream thẳng lên object storage (S3 multipart upload). Thành công thì rename hoặc commit metadata vào DB, lỗi thì xoá phần dở dang. Xử lý nặng như OCR hay trích xuất text thì đẩy vào job queue thay vì làm trong request. Với file rất lớn, cân nhắc presigned URL để client upload thẳng lên S3 và server không phải đứng giữa.

**4. `highWaterMark` là gì? Có phải giới hạn cứng không?**

> Gợi ý: Là ngưỡng buffer nội bộ, tính theo byte (mặc định 64KB từ Node 22) hoặc theo số object khi dùng `objectMode` (16). Không phải giới hạn cứng: `write()` vẫn nhận dữ liệu khi đã vượt ngưỡng, nó chỉ trả `false` để báo. Tăng giá trị này giúp giảm số lần gọi hệ thống cho throughput cao, nhưng tốn RAM hơn cho mỗi stream. Với hàng nghìn kết nối đồng thời, giá trị này nhân lên rất nhanh.

**5. Sự khác nhau giữa Duplex và Transform?**

> Gợi ý: Cả hai đều vừa đọc vừa ghi. Duplex có hai phía độc lập: dữ liệu ghi vào không liên quan dữ liệu đọc ra, ví dụ TCP socket gửi và nhận. Transform là Duplex đặc biệt, output được tính từ input, ví dụ gzip, mã hoá, parse CSV. Tự viết Transform chỉ cần cài `transform(chunk, enc, cb)` và tuỳ chọn `flush(cb)` để đẩy dữ liệu còn lại khi kết thúc.

**6. Khi nào dùng `for await` trên stream, khi nào viết Transform?**

> Gợi ý: `for await` đơn giản, dễ đọc, hợp với việc tiêu thụ cuối chuỗi (ghi DB theo lô, đếm, parse). Nó tự xử lý backpressure và destroy stream khi `break` hoặc throw. Transform hoặc async generator trong `pipeline` hợp khi bước xử lý nằm giữa chuỗi và cần tái sử dụng. Async generator trong `pipeline` là cách hiện đại kết hợp ưu điểm của cả hai.

## Bài tập

1. Viết lại vòng lặp trong `backpressure.mjs` nhưng **bỏ** kiểm tra `ok`, ghi 1 triệu bản ghi và in `process.memoryUsage().heapUsed` trước và sau. So sánh với bản có xử lý backpressure.
2. Viết Transform `lineSplitter` nhận Buffer, xuất từng dòng (string) ở `objectMode`. Chú ý dòng bị cắt giữa hai chunk và ký tự UTF-8 bị cắt (dùng `StringDecoder`, xem bài Buffer). So sánh với `readline.createInterface`.
3. Thêm vào `upload-server.mjs`: huỷ upload sau 30 giây bằng `pipeline(..., { signal: AbortSignal.timeout(30_000) })` và trả `408`.
4. Viết endpoint `GET /files/:sha256` stream file PDF về client, có header `content-length` và `content-type`. Thử ngắt kết nối giữa chừng và kiểm tra file descriptor đã được đóng (`lsof -p <pid>`).

## Đọc thêm

- [Node.js API: Stream](https://nodejs.org/api/stream.html)
- [Node.js API: stream.pipeline](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-options)
- [Node.js: Backpressuring in Streams](https://nodejs.org/en/learn/modules/backpressuring-in-streams)
- [Node.js: How to use streams](https://nodejs.org/en/learn/modules/how-to-use-streams)
- [Node.js API: Readable.from](https://nodejs.org/api/stream.html#streamreadablefromiterable-options)
