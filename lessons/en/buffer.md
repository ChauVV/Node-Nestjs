## Goals

- Understand what a `Buffer` is, and how it relates to `Uint8Array` and `ArrayBuffer`.
- Convert correctly between strings and bytes with `utf8`, `base64`, `base64url`, `hex`, `latin1`.
- Know the difference between `Buffer.alloc` and `Buffer.allocUnsafe`, and the security risk of the latter.
- Understand the "slice shares memory" trap and the trap of a UTF-8 character split across two chunks.
- Check a file's type with magic bytes, for example recognizing a PDF by `%PDF-`.

## Concepts

A **Buffer** is a fixed-length array of bytes, used for binary data: files, network packets, images, PDFs, hash results. All data that flows through `fs`, `net`, `crypto`, `zlib` is a Buffer by default.

- `Buffer` is a **subclass of `Uint8Array`**. Every API that accepts a `Uint8Array` also accepts a Buffer. Buffer just adds utilities such as `toString(encoding)`, `equals`, `readUInt32BE`...
- A Buffer's memory lives **outside the V8 heap** (in an `ArrayBuffer`). `process.memoryUsage().arrayBuffers` tells you how much. That's why a heap snapshot can be small while RSS is still very large.
- `Buffer` is available as a global, but it's better to `import { Buffer } from 'node:buffer'` to be explicit.

### Strings and bytes are two different things

A JS string is a sequence of UTF-16 code units. A Buffer is bytes. Converting between the two requires an **encoding**:

| Encoding | Use when |
|---|---|
| `utf8` (default) | Text. Vietnamese characters with diacritics take 2–3 bytes each. |
| `base64` | Embedding binary in JSON, email, data URLs. Increases size by about 33%. |
| `base64url` | Like base64 but URL-safe (`-`, `_`, no `=`). Used in JWTs. |
| `hex` | Displaying hashes, debugging. Each byte becomes 2 characters. |
| `latin1` / `ascii` | Legacy protocols, binary headers. Don't use for Vietnamese. |

`str.length` counts UTF-16 code units, **not bytes**. Use `Buffer.byteLength(str)` when you need the byte count, for example to set `Content-Length` or check a size limit.

Vietnamese text also has a **Unicode normalization** trap: the letter `ợ` can be a single code point (NFC) or `o` + two combining marks (NFD). Text extracted from PDFs or file names on macOS is often NFD, which makes `includes('hợp đồng')` return `false` even though it looks identical. Call `.normalize('NFC')` before storing or searching.

### alloc and allocUnsafe

| API | Behavior |
|---|---|
| `Buffer.alloc(n)` | Allocates n bytes and **zero-fills** all of them. Safe. |
| `Buffer.allocUnsafe(n)` | Allocates n bytes **without clearing**. Faster, but may contain old data from the process (tokens, passwords, someone else's contract contents). |
| `Buffer.from(x)` | Creates from a string, an array, an `ArrayBuffer`, or another Buffer. From a Buffer/array it **copies**. |

Buffers smaller than about 4KB created with `allocUnsafe` or `Buffer.from(string)` are sliced from a **shared 8KB pool** (`Buffer.poolSize`). The consequence: `buf.buffer` is the whole `ArrayBuffer` of the pool, not just your part. When passing it to an API that takes an `ArrayBuffer`, you must also use `buf.byteOffset` and `buf.byteLength`.

### subarray shares memory

`buf.subarray(start, end)` creates a **view** over the same memory, without copying. Modifying the view modifies the original too. Buffer's `buf.slice()` also **does not copy** (and is deprecated, so use `subarray`), whereas `Uint8Array.prototype.slice` **does copy**. Same name, different behavior.

## Examples

### Basic encodings

```js
// basics.mjs — run: node basics.mjs
import { Buffer } from 'node:buffer';

const s = 'Hợp đồng';
const buf = Buffer.from(s, 'utf8');

console.log(s.length, buf.length);    // 8 13  → 8 characters but 13 bytes
console.log(buf);                     // <Buffer 48 e1 bb a3 70 20 c4 91 e1 bb 93 6e 67>
console.log(buf.toString('hex'));     // 48e1bba37020c491e1bb936e67
console.log(buf.toString('base64'));  // SOG7o3AgxJHhu5NuZw==
console.log(buf.toString('base64url')); // SOG7o3AgxJHhu5NuZw
console.log(Buffer.from('SOG7o3AgxJHhu5NuZw==', 'base64').toString()); // Hợp đồng

console.log(buf.subarray(0, 3).toString()); // 'H�' → cut in the middle of 'ợ' (3 bytes)
console.log(buf.toString('latin1'));        // 'Há»£p ...' → mojibake
```

### subarray and slice: shared memory

```js
// share.mjs — run: node share.mjs
import { Buffer } from 'node:buffer';

const doc = Buffer.from('CONFIDENTIAL: salary 50 million');
const header = doc.subarray(0, 12); // a view, not a copy
header.fill('*');
console.log(doc.toString()); // ************: salary 50 million  ← the original was modified

const copy = Buffer.from(doc.subarray(0, 12)); // a real copy
copy.fill('#');
console.log(doc.toString()); // unchanged

const u = new Uint8Array([1, 2, 3]);
u.slice(0, 1)[0] = 9;
console.log(u[0]); // 1 → Uint8Array.slice copies

const b = Buffer.from([1, 2, 3]);
b.slice(0, 1)[0] = 9;
console.log(b[0]); // 9 → Buffer.slice does NOT copy
```

The practical consequence: holding on to a small `subarray` of a 50MB Buffer keeps **the whole 50MB** in memory. If you only need to keep a small piece for a long time, copy it out.

### A UTF-8 character split across two chunks

Data from a stream or socket arrives chunk by chunk, and a chunk boundary can fall in the middle of a multi-byte character.

```js
// split.mjs — run: node split.mjs
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

const bytes = Buffer.from('Điều khoản');
const chunks = [bytes.subarray(0, 1), bytes.subarray(1)]; // cut in the middle of "Đ" (2 bytes)

let wrong = '';
for (const c of chunks) wrong += c.toString('utf8');
console.log(wrong); // ��iều khoản

const decoder = new StringDecoder('utf8'); // holds on to incomplete bytes until the next chunk
let right = '';
for (const c of chunks) right += decoder.write(c);
right += decoder.end();
console.log(right); // Điều khoản
```

Alternatives: `new TextDecoder().decode(chunk, { stream: true })`, or `readable.setEncoding('utf8')` (which uses `StringDecoder` internally). The simplest approach when the data is small: collect the Buffers with `Buffer.concat(chunks)` and only then call `toString()` once.

### Recognizing a PDF by its magic bytes

When a user uploads "contract.pdf", you **must not trust** the file extension or the `Content-Type` header sent by the client. Read the first few bytes instead: every PDF file starts with `%PDF-` (`25 50 44 46 2D`).

```js
// detect-pdf.mjs — run: node detect-pdf.mjs contract.pdf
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
console.log(file, (await isPdf(file)) ? 'is a PDF' : 'is NOT a PDF');
```

It reads only 5 bytes and doesn't load the whole file into RAM. For streamed uploads, check the first chunk the same way (see the Streams lesson). Magic bytes are only the first filter: the file can still be corrupt or malicious, so you still need size limits and should process PDFs in an isolated environment. Some PDF readers accept `%PDF-` anywhere in the first 1024 bytes, but for uploaded data a strict check at offset 0 is the safe choice.

## Common mistakes

- **Using `str.length` as the byte count** to check an upload limit or set `Content-Length`. With Vietnamese text, the discrepancy can be up to 3x.
- **`data += chunk`** when reading a stream. The concatenation implicitly calls `chunk.toString()`, which corrupts multi-byte characters at chunk boundaries. Collect into an array and then `Buffer.concat`.
- **Using `allocUnsafe` and returning it to the client without overwriting all of it.** This can leak data from other requests.
- **Keeping a small `subarray` of a large Buffer** in a cache. The whole large Buffer can't be freed.
- **Comparing tokens or signatures with `===` or `buf.equals`.** Use `crypto.timingSafeEqual(a, b)` to avoid timing attacks (both Buffers must have the same length).
- **Passing `buf.buffer` to another API** and forgetting `byteOffset`/`byteLength`. With a Buffer taken from the pool, you'll send out a whole 8KB of unrelated data.
- **Base64-encoding large files into JSON.** It increases the size by 33% and the whole thing has to be held in RAM. For files, use `multipart/form-data` or stream them directly.

## Interview questions

**1. How does Buffer differ from Uint8Array? Why does Node still need Buffer?**

> Hint: Buffer is a subclass of Uint8Array, so it can be used anywhere a Uint8Array is accepted. Buffer predates TypedArrays in JS, and was kept because of its convenient API: encoding/decoding many encodings (`toString('base64')`), `equals`, `compare`, `concat`, reading/writing integers with a given endianness (`readUInt32BE`), and the pool for small buffers. A difference to remember: `Buffer#slice` doesn't copy while `Uint8Array#slice` does. Code written for both browsers and Node should use `Uint8Array` with `TextEncoder`/`TextDecoder`.

**2. How do `Buffer.alloc` and `Buffer.allocUnsafe` differ? When would you use `allocUnsafe`?**

> Hint: `alloc` zero-fills the whole memory region. `allocUnsafe` doesn't clear it, so it's faster, but it may contain old sensitive data, and small buffers are taken from the shared pool. Only use `allocUnsafe` in a hot path when you're sure you'll overwrite the **entire** buffer right afterwards, for example right before an `fs.read` that fills the buffer. Before Node 8, `new Buffer(n)` behaved like `allocUnsafe` and caused memory disclosure bugs, which is why that constructor was deprecated.

**3. How do you check whether an uploaded file is really a PDF?**

> Hint: Don't trust the file extension or the `Content-Type` from the client. Read the first few bytes and compare them with the magic bytes `%PDF-`. With a stream, check the first chunk and destroy the stream if it doesn't match, so you don't have to write the whole file before finding out. Combine this with size limits, virus scanning if needed, and parsing the PDF in a worker or sandbox, since PDF parsers are a large attack surface. You can use a library like `file-type` to recognize many formats.

**4. Why is `data += chunk` a bug when reading a stream?**

> Hint: A UTF-8 character is 1–4 bytes long. A chunk boundary can fall in the middle of a character. Calling `chunk.toString()` on each piece produces the replacement character `�`. With Vietnamese text, this happens very often. Fix it by collecting the Buffers and using `Buffer.concat`, or by using `StringDecoder`, `TextDecoder` with `{ stream: true }`, or `setEncoding('utf8')`, because these keep the incomplete bytes around.

**5. A PDF processing service has a heap of only 200MB but an RSS of 2GB. What could be the cause?**

> Hint: Buffer/ArrayBuffer memory lives outside the V8 heap, and shows up in `process.memoryUsage().arrayBuffers` and `external`. The service may be holding many large Buffers: loading whole files with `readFile` instead of streaming, caching small `subarray`s of large buffers, or concurrency so high that many files sit in RAM at the same time. Fixes: stream instead of buffering everything, copy out the small pieces you need to keep, limit concurrency (see the Profiling and memory leaks lesson).

## Exercises

1. Write a `truncateUtf8(str, maxBytes)` function that truncates a string so it doesn't exceed `maxBytes` bytes and **doesn't** split a character in half. Test it with Vietnamese text and emoji.
2. Extend `isPdf` into `detectType(path)` that recognizes PDF, PNG (`89 50 4E 47`), ZIP/DOCX (`50 4B 03 04`) and JPEG (`FF D8 FF`).
3. Write a function that reads the width and height of a PNG file using `readUInt32BE` (the IHDR chunk starts at byte 16) without using a library.
4. Create a 50MB Buffer, keep its `subarray(0, 10)` in a global array, set the original variable to `null`, trigger GC (`node --expose-gc`, `global.gc()`) and measure `process.memoryUsage().arrayBuffers`. Repeat with `Buffer.from(sub)`.

## Further reading

- [Node.js API: Buffer](https://nodejs.org/api/buffer.html)
- [Node.js API: String decoder](https://nodejs.org/api/string_decoder.html)
- [Node.js API: Buffer.allocUnsafe(size)](https://nodejs.org/api/buffer.html#static-method-bufferallocunsafesize)
- [Node.js API: crypto.timingSafeEqual](https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b)
- [MDN: TypedArray](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/TypedArray)
