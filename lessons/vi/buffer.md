## Mục tiêu

- Hiểu `Buffer` là gì, quan hệ với `Uint8Array` và `ArrayBuffer`.
- Chuyển đổi đúng giữa string và byte với `utf8`, `base64`, `base64url`, `hex`, `latin1`.
- Biết khác biệt `Buffer.alloc` và `Buffer.allocUnsafe`, và rủi ro bảo mật của cái sau.
- Nắm bẫy "slice dùng chung bộ nhớ" và bẫy ký tự UTF-8 bị cắt đôi giữa hai chunk.
- Kiểm tra loại file bằng magic bytes, ví dụ nhận diện PDF qua `%PDF-`.

## Khái niệm

**Buffer** là một mảng byte có độ dài cố định, dùng cho dữ liệu nhị phân: file, gói tin mạng, ảnh, PDF, kết quả hash. Mọi dữ liệu đi qua `fs`, `net`, `crypto`, `zlib` mặc định đều là Buffer.

- `Buffer` là **lớp con của `Uint8Array`**. Mọi API nhận `Uint8Array` đều nhận được Buffer. Buffer chỉ thêm các tiện ích như `toString(encoding)`, `equals`, `readUInt32BE`...
- Bộ nhớ của Buffer nằm **ngoài V8 heap** (trong một `ArrayBuffer`). `process.memoryUsage().arrayBuffers` cho biết bao nhiêu. Vì vậy heap snapshot có thể nhỏ mà RSS vẫn rất lớn.
- `Buffer` có sẵn ở global, nhưng nên `import { Buffer } from 'node:buffer'` cho rõ ràng.

### String và byte là hai thứ khác nhau

String trong JS là chuỗi UTF-16 code unit. Buffer là byte. Chuyển giữa hai thứ cần **encoding**:

| Encoding | Dùng khi |
|---|---|
| `utf8` (mặc định) | Văn bản. Tiếng Việt có dấu chiếm 2–3 byte mỗi ký tự. |
| `base64` | Nhúng nhị phân vào JSON, email, data URL. Tăng kích thước khoảng 33%. |
| `base64url` | Giống base64 nhưng an toàn cho URL (`-`, `_`, không có `=`). Dùng trong JWT. |
| `hex` | Hiển thị hash, debug. Mỗi byte thành 2 ký tự. |
| `latin1` / `ascii` | Giao thức cũ, header nhị phân. Không dùng cho tiếng Việt. |

`str.length` đếm UTF-16 code unit, **không phải byte**. Dùng `Buffer.byteLength(str)` khi cần số byte, ví dụ để đặt `Content-Length` hoặc kiểm tra giới hạn kích thước.

Văn bản tiếng Việt còn có bẫy **Unicode normalization**: chữ `ợ` có thể là một code point (NFC) hoặc `o` + hai dấu kết hợp (NFD). Text trích từ PDF hoặc tên file trên macOS thường là NFD, khiến `includes('hợp đồng')` trả về `false` dù nhìn giống hệt. Gọi `.normalize('NFC')` trước khi lưu hoặc tìm kiếm.

### alloc và allocUnsafe

| API | Hành vi |
|---|---|
| `Buffer.alloc(n)` | Cấp n byte và **ghi 0** toàn bộ. An toàn. |
| `Buffer.allocUnsafe(n)` | Cấp n byte **không xoá**. Nhanh hơn, nhưng có thể chứa dữ liệu cũ của process (token, mật khẩu, nội dung hợp đồng của người khác). |
| `Buffer.from(x)` | Tạo từ string, mảng, `ArrayBuffer` hoặc Buffer khác. Với Buffer/mảng thì **copy**. |

Buffer nhỏ hơn khoảng 4KB tạo bằng `allocUnsafe` hoặc `Buffer.from(string)` được cắt từ một **pool chung** 8KB (`Buffer.poolSize`). Hệ quả: `buf.buffer` là cả `ArrayBuffer` của pool, không phải chỉ phần của bạn. Khi chuyển sang API nhận `ArrayBuffer`, phải dùng kèm `buf.byteOffset` và `buf.byteLength`.

### subarray dùng chung bộ nhớ

`buf.subarray(start, end)` tạo một **view** trên cùng vùng nhớ, không copy. Sửa view là sửa luôn bản gốc. `buf.slice()` của Buffer cũng **không copy** (và đã bị deprecated, nên dùng `subarray`), trong khi `Uint8Array.prototype.slice` thì **có copy**. Cùng tên, khác hành vi.

## Ví dụ

### Encoding cơ bản

```js
// basics.mjs — chạy: node basics.mjs
import { Buffer } from 'node:buffer';

const s = 'Hợp đồng';
const buf = Buffer.from(s, 'utf8');

console.log(s.length, buf.length);    // 8 13  → 8 ký tự nhưng 13 byte
console.log(buf);                     // <Buffer 48 e1 bb a3 70 20 c4 91 e1 bb 93 6e 67>
console.log(buf.toString('hex'));     // 48e1bba37020c491e1bb936e67
console.log(buf.toString('base64'));  // SOG7o3AgxJHhu5NuZw==
console.log(buf.toString('base64url')); // SOG7o3AgxJHhu5NuZw
console.log(Buffer.from('SOG7o3AgxJHhu5NuZw==', 'base64').toString()); // Hợp đồng

console.log(buf.subarray(0, 3).toString()); // 'H�' → cắt giữa chữ 'ợ' (3 byte)
console.log(buf.toString('latin1'));        // 'Há»£p ...' → mojibake
```

### subarray và slice: chia sẻ bộ nhớ

```js
// share.mjs — chạy: node share.mjs
import { Buffer } from 'node:buffer';

const doc = Buffer.from('CONFIDENTIAL: lương 50 triệu');
const header = doc.subarray(0, 12); // view, không copy
header.fill('*');
console.log(doc.toString()); // ************: lương 50 triệu  ← bản gốc bị sửa

const copy = Buffer.from(doc.subarray(0, 12)); // copy thật
copy.fill('#');
console.log(doc.toString()); // không đổi

const u = new Uint8Array([1, 2, 3]);
u.slice(0, 1)[0] = 9;
console.log(u[0]); // 1 → Uint8Array.slice copy

const b = Buffer.from([1, 2, 3]);
b.slice(0, 1)[0] = 9;
console.log(b[0]); // 9 → Buffer.slice KHÔNG copy
```

Hệ quả thực tế: giữ một `subarray` nhỏ của một Buffer 50MB sẽ giữ **cả 50MB** trong bộ nhớ. Nếu chỉ cần lưu lâu một đoạn nhỏ, hãy copy nó ra.

### Ký tự UTF-8 bị cắt giữa hai chunk

Dữ liệu từ stream hoặc socket đến theo từng chunk, và ranh giới chunk có thể rơi vào giữa một ký tự nhiều byte.

```js
// split.mjs — chạy: node split.mjs
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

const bytes = Buffer.from('Điều khoản');
const chunks = [bytes.subarray(0, 1), bytes.subarray(1)]; // cắt giữa chữ "Đ" (2 byte)

let wrong = '';
for (const c of chunks) wrong += c.toString('utf8');
console.log(wrong); // ��iều khoản

const decoder = new StringDecoder('utf8'); // giữ lại byte dở dang chờ chunk sau
let right = '';
for (const c of chunks) right += decoder.write(c);
right += decoder.end();
console.log(right); // Điều khoản
```

Cách khác: `new TextDecoder().decode(chunk, { stream: true })`, hoặc `readable.setEncoding('utf8')` (bên trong dùng `StringDecoder`). Cách đơn giản nhất khi dữ liệu nhỏ: gom Buffer bằng `Buffer.concat(chunks)` rồi mới `toString()` một lần.

### Nhận diện PDF bằng magic bytes

Khi người dùng upload "hop-dong.pdf", **không được tin** đuôi file hay header `Content-Type` do client gửi. Hãy đọc vài byte đầu: mọi file PDF bắt đầu bằng `%PDF-` (`25 50 44 46 2D`).

```js
// detect-pdf.mjs — chạy: node detect-pdf.mjs hop-dong.pdf
import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1'); // 25 50 44 46 2d

export async function isPdf(path) {
  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(PDF_MAGIC.length);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.equals(PDF_MAGIC);
  } finally {
    await fh.close();
  }
}

const file = process.argv[2];
console.log(file, (await isPdf(file)) ? 'là PDF' : 'KHÔNG phải PDF');
```

Chỉ đọc 5 byte, không nạp cả file vào RAM. Với upload dạng stream, kiểm tra chunk đầu tiên theo cùng cách (xem bài Streams). Magic bytes chỉ là lớp lọc đầu tiên: file vẫn có thể hỏng hoặc độc hại, nên vẫn cần giới hạn kích thước và xử lý PDF trong môi trường cô lập. Một số trình đọc PDF chấp nhận `%PDF-` nằm trong 1024 byte đầu, nhưng với dữ liệu upload thì kiểm tra nghiêm ở offset 0 là lựa chọn an toàn.

## Lỗi thường gặp

- **Dùng `str.length` làm số byte** để kiểm tra giới hạn upload hoặc đặt `Content-Length`. Với tiếng Việt, sai lệch có thể gấp 3 lần.
- **`data += chunk`** khi đọc stream. Phép cộng gọi `chunk.toString()` ngầm, làm hỏng ký tự nhiều byte ở ranh giới chunk. Gom vào mảng rồi `Buffer.concat`.
- **Dùng `allocUnsafe` rồi trả về cho client mà không ghi đè hết.** Có thể làm lộ dữ liệu của request khác.
- **Giữ `subarray` nhỏ của Buffer lớn** trong cache. Cả Buffer lớn không được giải phóng.
- **So sánh token hoặc chữ ký bằng `===` hay `buf.equals`.** Dùng `crypto.timingSafeEqual(a, b)` để tránh timing attack (hai Buffer phải cùng độ dài).
- **Truyền `buf.buffer` sang API khác** mà quên `byteOffset`/`byteLength`. Với Buffer lấy từ pool, bạn sẽ gửi đi cả 8KB dữ liệu không liên quan.
- **Base64 file lớn vào JSON.** Tăng 33% kích thước và phải giữ toàn bộ trong RAM. Với file, hãy dùng `multipart/form-data` hoặc stream thẳng.

## Câu hỏi phỏng vấn

**1. Buffer khác gì Uint8Array? Vì sao Node vẫn cần Buffer?**

> Gợi ý: Buffer là lớp con của Uint8Array, nên dùng được mọi nơi nhận Uint8Array. Buffer có từ trước khi JS có TypedArray, và giữ lại vì API tiện: encode/decode nhiều encoding (`toString('base64')`), `equals`, `compare`, `concat`, đọc/ghi số nguyên theo endian (`readUInt32BE`), và pool cho buffer nhỏ. Khác biệt cần nhớ: `Buffer#slice` không copy còn `Uint8Array#slice` có copy. Code viết cho cả trình duyệt và Node nên dùng `Uint8Array` với `TextEncoder`/`TextDecoder`.

**2. `Buffer.alloc` và `Buffer.allocUnsafe` khác nhau thế nào? Khi nào dùng `allocUnsafe`?**

> Gợi ý: `alloc` ghi 0 toàn bộ vùng nhớ. `allocUnsafe` không xoá nên nhanh hơn, nhưng có thể chứa dữ liệu nhạy cảm cũ, và buffer nhỏ được lấy từ pool chung. Chỉ dùng `allocUnsafe` trong đoạn code nóng (hot path) khi chắc chắn sẽ ghi đè **toàn bộ** buffer ngay sau đó, ví dụ ngay trước `fs.read` đầy buffer. Trước Node 8, `new Buffer(n)` hoạt động như `allocUnsafe` và từng gây lỗi lộ bộ nhớ, vì vậy constructor đó đã bị deprecated.

**3. Làm sao kiểm tra file upload có đúng là PDF không?**

> Gợi ý: Không tin đuôi file hay `Content-Type` từ client. Đọc vài byte đầu và so với magic bytes `%PDF-`. Với stream thì kiểm tra trên chunk đầu tiên rồi huỷ stream nếu sai, để không phải ghi hết file mới biết. Kết hợp giới hạn kích thước, quét virus nếu cần, và parse PDF trong worker hoặc sandbox vì parser PDF là bề mặt tấn công lớn. Có thể dùng thư viện như `file-type` để nhận diện nhiều định dạng.

**4. Vì sao `data += chunk` khi đọc stream là bug?**

> Gợi ý: Ký tự UTF-8 dài 1–4 byte. Ranh giới chunk có thể rơi giữa một ký tự. `chunk.toString()` trên từng mảnh sẽ sinh ra ký tự thay thế `�`. Với tiếng Việt, lỗi này xảy ra rất thường xuyên. Sửa bằng cách gom Buffer rồi `Buffer.concat`, hoặc dùng `StringDecoder`, `TextDecoder` với `{ stream: true }`, hay `setEncoding('utf8')`, vì các cách này giữ lại byte dở dang.

**5. Một service xử lý PDF có heap chỉ 200MB nhưng RSS 2GB. Nguyên nhân có thể là gì?**

> Gợi ý: Bộ nhớ của Buffer/ArrayBuffer nằm ngoài V8 heap, thể hiện ở `process.memoryUsage().arrayBuffers` và `external`. Có thể đang giữ nhiều Buffer lớn: nạp cả file bằng `readFile` thay vì stream, cache `subarray` nhỏ của buffer lớn, hoặc concurrency quá cao khiến nhiều file nằm trong RAM cùng lúc. Cách xử lý: stream thay vì buffer toàn bộ, copy đoạn nhỏ cần giữ, giới hạn concurrency (xem bài Profiling, memory leak).

## Bài tập

1. Viết hàm `truncateUtf8(str, maxBytes)` cắt chuỗi sao cho không vượt quá `maxBytes` byte và **không** cắt đôi ký tự. Kiểm tra với tiếng Việt và emoji.
2. Mở rộng `isPdf` thành `detectType(path)` nhận diện PDF, PNG (`89 50 4E 47`), ZIP/DOCX (`50 4B 03 04`) và JPEG (`FF D8 FF`).
3. Viết hàm đọc width và height của file PNG bằng `readUInt32BE` (chunk IHDR bắt đầu ở byte 16) mà không dùng thư viện.
4. Tạo một Buffer 50MB, giữ lại `subarray(0, 10)` của nó trong một mảng toàn cục, gán biến gốc bằng `null`, gọi GC (`node --expose-gc`, `global.gc()`) và đo `process.memoryUsage().arrayBuffers`. Lặp lại với `Buffer.from(sub)`.

## Đọc thêm

- [Node.js API: Buffer](https://nodejs.org/api/buffer.html)
- [Node.js API: String decoder](https://nodejs.org/api/string_decoder.html)
- [Node.js API: Buffer.allocUnsafe(size)](https://nodejs.org/api/buffer.html#static-method-bufferallocunsafesize)
- [Node.js API: crypto.timingSafeEqual](https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b)
- [MDN: TypedArray](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/TypedArray)
