## Goals

- Understand why streams let you process large files with nearly constant memory.
- Distinguish the 4 kinds of streams: Readable, Writable, Duplex, Transform.
- Understand **backpressure**: `highWaterMark`, `write()` returning `false`, the `'drain'` event.
- Use `pipeline` from `node:stream/promises` instead of `.pipe()` so that errors and cleanup are handled correctly.
- Build an upload endpoint: stream straight to disk while computing a hash, checking the file type and enforcing a size limit.

## Concepts

A **stream** processes data piece by piece (in chunks) instead of loading it all into RAM. Uploading a 500MB scanned contract with `readFile` needs 500MB of RAM per request. With streams, each request needs only a few tens of KB, and processing can start before all the data has arrived.

| Kind | Role | Examples |
|---|---|---|
| **Readable** | Data source | `fs.createReadStream`, the HTTP server's `req`, `process.stdin` |
| **Writable** | Destination | `fs.createWriteStream`, the HTTP server's `res`, `process.stdout` |
| **Duplex** | Both readable and writable, two independent directions | `net.Socket`, WebSocket |
| **Transform** | A Duplex whose output is computed from its input | `zlib.createGzip()`, `crypto.createCipheriv()` |

Streams work with **Buffers** by default (see the Buffer lesson). Enable `objectMode: true` to pass arbitrary JS objects, for example one contract record at a time.

### highWaterMark and backpressure

Every stream has an internal buffer. `highWaterMark` is that buffer's **threshold**: since Node 22, the default is 64KB for byte streams (previously 16KB), and 16 objects in `objectMode`. `fs.createReadStream` still uses 64KB as before. It's a threshold for signaling, not a hard limit.

**Backpressure** is the mechanism that tells the source the destination is congested:

- Write side: `writable.write(chunk)` returns `false` once the buffer has exceeded `highWaterMark`. That's the "stop" signal. When the buffer drains, the stream emits `'drain'`, and only then should you write more. `write()` returning `false` does **not** mean the data was dropped. The chunk is still accepted, but if you ignore the signal and keep writing, the buffer will grow without bound.
- Read side: in a custom Readable, `this.push(chunk)` returning `false` means you should stop pushing until `_read()` is called again.

When you connect streams with `pipeline`, `.pipe()` or `for await`, backpressure is handled **automatically**. You only have to deal with it yourself when you call `write()` by hand.

### pipeline instead of pipe

`a.pipe(b)` handles backpressure, but does **not** propagate errors: if `a` fails, `b` isn't closed, file descriptors or sockets leak, and you have to attach error listeners to every stream yourself. `pipeline(a, b, c)` from `node:stream/promises`:

- Connects the streams and handles backpressure.
- When **any** stream fails, it `destroy()`s all the remaining streams.
- Returns a Promise, so you can use `await` and `try/catch`.
- Accepts an **async generator function** as a Transform and an **async function** as the final destination, which is very concise for custom logic.
- Accepts `{ signal }` to cancel the whole pipeline with an `AbortSignal`.

### Async iteration and Readable.from

- Every Readable is an async iterable: `for await (const chunk of readable)`. The loop only takes the next chunk once the loop body has finished, so backpressure comes built in. A `break` or a throw inside the loop will `destroy()` the stream.
- `Readable.from(iterable)` turns an array, a generator or an async generator into a Readable (`objectMode` by default). It's the fastest way to turn "paginated DB reads" into a stream.

## Examples

### Seeing backpressure with your own eyes

```js
// backpressure.mjs — run: node backpressure.mjs
import { Writable } from 'node:stream';
import { once } from 'node:events';

// Simulate a slow DB: each record takes 10ms, buffer holds at most 3 objects
const slowDb = new Writable({
  objectMode: true,
  highWaterMark: 3,
  write(record, _enc, callback) {
    setTimeout(callback, 10); // calling callback = "done writing, give me the next chunk"
  },
});

for (let i = 1; i <= 8; i++) {
  const ok = slowDb.write({ id: i });
  console.log(`write #${i} → ${ok}, buffered ${slowDb.writableLength}`);
  if (!ok) {
    await once(slowDb, 'drain'); // pause until the buffer has drained
    console.log('  drain');
  }
}
slowDb.end();
await once(slowDb, 'finish');
console.log('done');
```

The output shows that every 3rd write gets `false`, waits for `drain`, then continues. Remove the `if (!ok)` block and all 8 records are piled into the buffer immediately. With 8 million records, that's how you crash a process by running out of RAM.

### Exporting 100,000 contracts to a compressed file

```js
// export.mjs — run: node export.mjs
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { createReadStream, createWriteStream } from 'node:fs';

// Simulate paginated DB reads: only 1 page is held in RAM at a time
async function* fetchContracts() {
  for (let page = 0; page < 1000; page++) {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `HD-${page * 100 + i}`, status: 'signed' }));
    yield* rows;
  }
}

// Transform: objects in, NDJSON strings out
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

// Read it back: an async function at the end of the pipeline acts as the Writable
let lines = 0;
await pipeline(createReadStream('contracts.ndjson.gz'), createGunzip(), async function (source) {
  for await (const chunk of source) for (const byte of chunk) if (byte === 10) lines++;
});
console.log(`exported ${lines} contracts`); // exported 100000 contracts
```

Thanks to backpressure, the `fetchContracts` generator only continues when gzip and the disk can keep up. Memory stays nearly constant whether you export 100 thousand or 100 million lines.

### PDF upload: streaming to disk and computing SHA-256 at the same time

Using the SHA-256 hash as the file name prevents duplicates (same content, same name) and serves as proof of document integrity, which is very common in legal tech.

```js
// upload-server.mjs — run: node upload-server.mjs
// try: curl -T contract.pdf http://localhost:3000/upload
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

// An async generator Transform: check, count bytes, hash, then pass the chunk along
function inspect(hash) {
  return async function* (source) {
    let size = 0;
    for await (const chunk of source) {
      // assumes the first chunk has at least 5 bytes, which is almost always true for an HTTP body
      if (size === 0 && !chunk.subarray(0, 5).equals(PDF_MAGIC)) {
        throw new HttpError(415, 'Only PDF files are accepted');
      }
      size += chunk.length;
      if (size > MAX_BYTES) throw new HttpError(413, 'File too large');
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
    await rename(tmpPath, join(UPLOAD_DIR, `${digest}.pdf`)); // same content → same name
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sha256: digest }));
  } catch (err) {
    await rm(tmpPath, { force: true }); // clean up the partial file
    res.writeHead(err.status ?? 500, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: err.status ? err.message : 'Upload failed' }));
  }
}

http
  .createServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/upload') return handleUpload(req, res);
    res.writeHead(404).end();
  })
  .listen(3000, () => console.log('http://localhost:3000'));
```

To verify: the returned hash must match `shasum -a 256 contract.pdf`. Uploading a file that isn't a PDF gets a `415`. Uploading a file larger than 20MB gets a `413`, and no `.part` file is left behind in `uploads/`.

Points worth noting:

- Write to a temporary file and only then `rename`. A `rename` on the same disk is atomic, so nobody can read a half-written file.
- When `inspect` throws, `pipeline` destroys both `req` and the write stream. All we have to do is delete the temporary file.
- In practice, uploads from browsers are usually `multipart/form-data`. In that case, use a streaming parser library such as `busboy` (`npm i busboy`), then apply exactly the pipeline above to each file's stream.

## Common mistakes

- **`readFile` or collecting the whole body into RAM** for large files. A few concurrent requests are enough to run the process out of memory.
- **Using `.pipe()` without handling errors.** If the source stream fails, the destination stream isn't closed, leaking file descriptors. Use `pipeline`.
- **Ignoring the return value of `write()`** in a loop. The buffer grows without bound and backpressure stops working.
- **Using `on('data')` with an `async` handler.** The `'data'` event doesn't wait for Promises, so the next chunk arrives while the previous one is still being processed. Use `for await` or a Writable/Transform.
- **Forgetting to attach `'error'` to a stream** when not using `pipeline`. An error with no listener crashes the process (see the EventEmitter lesson).
- **Calling the callback twice or forgetting to call it** in a custom `transform`/`write`. Forget it and the stream hangs forever; call it twice and it throws `ERR_MULTIPLE_CALLBACK`.
- **Trusting the client's `Content-Length`** to enforce a size limit. You must count the actual bytes as the stream flows through, like the `inspect` function above.

## Interview questions

**1. What is backpressure and how does Node handle it?**

> Hint: It's the situation where the source produces data faster than the destination consumes it, together with the mechanism that tells the source to slow down. A Writable has a buffer with a `highWaterMark` threshold. `write()` returns `false` when the threshold is exceeded, and the stream emits `'drain'` once it has drained. `pipe`, `pipeline` and `for await` automatically pause the source on `false` and resume it on `drain`. If you ignore this signal, data piles up in RAM and can cause an OOM. Example: proxying a file from S3 to a client on a slow network.

**2. Why should you use `pipeline` instead of `.pipe()`?**

> Hint: `.pipe()` doesn't propagate errors and doesn't clean up. If the source stream fails, the destination stays open, and vice versa. `pipeline` destroys the whole chain on error, calls the callback or rejects the Promise exactly once, supports `AbortSignal`, and accepts async generators as transforms. In new code, there's almost no reason to use `.pipe()` directly.

**3. Design a 1GB file upload endpoint for a contract management system.**

> Hint: Don't buffer into RAM. Stream the body (parse multipart with `busboy`) through a transform that checks the magic bytes on the first chunk, counts bytes to enforce a size limit, and computes SHA-256 as the data flows through, then write to a temporary file or stream straight to object storage (S3 multipart upload). On success, rename or commit the metadata to the DB; on error, delete the partial data. Push heavy processing such as OCR or text extraction to a job queue instead of doing it within the request. For very large files, consider presigned URLs so that the client uploads directly to S3 and the server doesn't have to sit in the middle.

**4. What is `highWaterMark`? Is it a hard limit?**

> Hint: It's the threshold of the internal buffer, measured in bytes (64KB by default since Node 22) or in number of objects when using `objectMode` (16). It's not a hard limit: `write()` still accepts data once the threshold is exceeded, it just returns `false` as a signal. Raising it reduces the number of system calls for high throughput, but uses more RAM per stream. With thousands of concurrent connections, this value multiplies very quickly.

**5. What's the difference between a Duplex and a Transform?**

> Hint: Both are readable and writable. A Duplex has two independent sides: data written in is unrelated to data read out, for example a TCP socket sending and receiving. A Transform is a special Duplex whose output is computed from its input, for example gzip, encryption, CSV parsing. Writing your own Transform only requires implementing `transform(chunk, enc, cb)` and optionally `flush(cb)` to push out any remaining data at the end.

**6. When do you use `for await` on a stream, and when do you write a Transform?**

> Hint: `for await` is simple and readable, and suits consumption at the end of the chain (batched DB writes, counting, parsing). It handles backpressure automatically and destroys the stream on `break` or a throw. A Transform or an async generator in a `pipeline` fits when the processing step sits in the middle of the chain and needs to be reusable. An async generator in a `pipeline` is the modern approach that combines the advantages of both.

## Exercises

1. Rewrite the loop in `backpressure.mjs` but **remove** the `ok` check, write 1 million records and print `process.memoryUsage().heapUsed` before and after. Compare with the version that handles backpressure.
2. Write a `lineSplitter` Transform that takes Buffers and outputs one line (string) at a time in `objectMode`. Watch out for lines split across two chunks and for split UTF-8 characters (use `StringDecoder`, see the Buffer lesson). Compare with `readline.createInterface`.
3. Add to `upload-server.mjs`: cancel the upload after 30 seconds with `pipeline(..., { signal: AbortSignal.timeout(30_000) })` and return `408`.
4. Write a `GET /files/:sha256` endpoint that streams the PDF file back to the client, with `content-length` and `content-type` headers. Try disconnecting partway through and check that the file descriptor has been closed (`lsof -p <pid>`).

## Further reading

- [Node.js API: Stream](https://nodejs.org/api/stream.html)
- [Node.js API: stream.pipeline](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-options)
- [Node.js: Backpressuring in Streams](https://nodejs.org/en/learn/modules/backpressuring-in-streams)
- [Node.js: How to use streams](https://nodejs.org/en/learn/modules/how-to-use-streams)
- [Node.js API: Readable.from](https://nodejs.org/api/stream.html#streamreadablefromiterable-options)
