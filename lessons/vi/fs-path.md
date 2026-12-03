## Mục tiêu

- Dùng thành thạo `node:fs/promises` và `node:path` cho các thao tác file hằng ngày.
- Hiểu đường dẫn tương đối được resolve theo **cwd** chứ không theo file code, và cách dùng `import.meta.dirname`/`import.meta.filename`.
- Chặn được path traversal khi tên file đến từ người dùng.
- Ghi file an toàn bằng temp file + `rename` (atomic write), và theo dõi thay đổi file bằng `fs.watch`.

## Khái niệm

### Ba phiên bản API của fs

| Phiên bản | Ví dụ | Dùng khi |
|---|---|---|
| Promise | `import { readFile } from 'node:fs/promises'` | Mặc định cho mọi code chạy lúc runtime |
| Callback | `fs.readFile(p, cb)` | Code cũ. Cần hiệu năng tối đa ở vài chỗ đặc biệt |
| Đồng bộ | `fs.readFileSync(p)` | **Chỉ** lúc khởi động hoặc trong script CLI. Không bao giờ dùng trong request handler |

File I/O chạy trên **thread pool của libuv** (xem bài Node.js là gì). `readFile` đọc **toàn bộ file vào RAM**. Với file lớn (PDF scan 200MB, file log), hãy dùng stream (xem bài Streams).

### Các thao tác hay dùng

- `readFile`/`writeFile`/`appendFile`: thao tác cả file.
- `mkdir(dir, { recursive: true })`: tạo cả cây thư mục, và không lỗi nếu thư mục đã tồn tại.
- `readdir(dir, { withFileTypes: true, recursive: true })`: liệt kê đệ quy (Node 20.1+). Mỗi `Dirent` có `name`, `parentPath`, `isFile()`.
- `stat`: lấy `size`, `mtime`, `isDirectory()`.
- `rm(p, { recursive: true, force: true })`: tương đương `rm -rf`.
- `rename`, `copyFile`, `cp(src, dest, { recursive: true })`.
- `open(p, flags)` trả về `FileHandle`. Luôn `close()` trong `finally`. Flag `'wx'` tạo file mới và **fail nếu đã tồn tại**, nên tránh được việc ghi đè nhầm.
- `fs.glob` có trong Node 22 nhưng vẫn là **experimental**. Code production nên dùng `readdir` + lọc.

### path và vấn đề cwd

- `path.join(...)` nối các đoạn rồi chuẩn hoá `..` và `.`. Kết quả **không** nhất thiết là đường dẫn tuyệt đối.
- `path.resolve(...)` xử lý từ phải sang trái cho tới khi gặp đường dẫn tuyệt đối. Nếu không gặp, nó ghép với `process.cwd()`. Gặp một đoạn tuyệt đối ở giữa thì mọi đoạn đứng trước bị bỏ qua.
- `basename`, `extname`, `dirname`, `parse`, `relative`, `isAbsolute`, `sep`.

**Bẫy kinh điển**: `readFile('./templates/nda.md')` resolve theo **thư mục bạn đứng khi chạy `node`**, không phải theo thư mục chứa file code. Chạy `node src/app.js` từ root và chạy `cd src && node app.js` sẽ đọc hai file khác nhau. Hãy neo đường dẫn vào file code:

- ESM: `path.join(import.meta.dirname, 'templates', 'nda.md')` (Node 20.11+), hoặc `fileURLToPath(new URL('./templates/nda.md', import.meta.url))`.
- CJS: `path.join(__dirname, 'templates', 'nda.md')`.

### Path traversal

Khi tên file đến từ client (`GET /files?name=../../etc/passwd`), chỉ `path.join(UPLOAD_DIR, name)` là **không đủ an toàn**. Cách làm đúng: `path.resolve` ra đường dẫn tuyệt đối, rồi kiểm tra nó vẫn nằm **bên trong** thư mục gốc. Tốt nhất là đừng dùng tên file của user làm đường dẫn: lưu file theo ID tự sinh (UUID), còn tên gốc chỉ lưu trong DB.

### Atomic write

`writeFile` ghi đè trực tiếp lên file. Nếu process crash giữa chừng (OOM, deploy, mất điện), bạn còn lại một file JSON cụt và không parse được. Cách chuẩn:

1. Ghi vào file tạm **trong cùng thư mục**. Cùng filesystem thì `rename` mới atomic; khác filesystem sẽ báo `EXDEV`.
2. `fsync` để đẩy dữ liệu xuống đĩa.
3. `rename(tmp, file)`. Trên POSIX, rename thay thế file đích trong một bước. Người đọc chỉ thấy bản cũ hoặc bản mới hoàn chỉnh.

### Theo dõi file

- `fs.watch` / `fsPromises.watch` dùng cơ chế của OS (inotify, FSEvents, ReadDirectoryChangesW). Nhanh, nhưng **hành vi khác nhau giữa các OS**: sự kiện có thể lặp, `filename` có thể `null`, một lần lưu file có thể sinh nhiều sự kiện. Luôn debounce, và `stat` lại file thay vì tin vào loại sự kiện.
- `fs.watchFile` dùng polling. Chậm nhưng chạy được trên network filesystem (NFS, volume Docker trên macOS).
- Khi dev, dùng `node --watch` (xem bài Debug và công cụ khi phát triển). Cần theo dõi nghiêm túc trong production thì dùng `chokidar`, hoặc tốt hơn là sự kiện từ storage (S3 event → queue).

## Ví dụ

path và các bẫy của `resolve`:

```js
// paths.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';

path.join('/data', 'contracts', '../uploads', 'a.pdf'); // '/data/uploads/a.pdf'
path.resolve('uploads', 'a.pdf');                       // '<cwd>/uploads/a.pdf'
path.resolve('/data', '/etc', 'passwd');                // '/etc/passwd'  (!)
path.join('/data', '/etc', 'passwd');                   // '/data/etc/passwd'

const p = '/data/contracts/HD-001.signed.pdf';
path.basename(p);         // 'HD-001.signed.pdf'
path.basename(p, '.pdf'); // 'HD-001.signed'
path.extname(p);          // '.pdf'
path.relative('/data/contracts', '/data/uploads/a.pdf'); // '../uploads/a.pdf'

// Neo theo file code, không phụ thuộc cwd
console.log(path.join(import.meta.dirname, 'templates', 'nda.md'));
console.log(fileURLToPath(new URL('./templates/nda.md', import.meta.url)));
```

Chặn path traversal, kèm self-check:

```js
// safe-path.mjs — chạy: node safe-path.mjs
import path from 'node:path';
import assert from 'node:assert/strict';

const UPLOAD_DIR = path.resolve(import.meta.dirname, 'uploads');

export function safeResolve(userPath) {
  const full = path.resolve(UPLOAD_DIR, userPath);
  // + path.sep để '/app/uploads-evil' không lọt qua kiểm tra prefix '/app/uploads'
  if (!full.startsWith(UPLOAD_DIR + path.sep)) {
    throw Object.assign(new Error('Invalid path'), { code: 'PATH_TRAVERSAL' });
  }
  return full;
}

assert.equal(safeResolve('2026/HD-002.pdf'), path.join(UPLOAD_DIR, '2026', 'HD-002.pdf'));
assert.throws(() => safeResolve('../../etc/passwd'), { code: 'PATH_TRAVERSAL' });
assert.throws(() => safeResolve('/etc/passwd'), { code: 'PATH_TRAVERSAL' });
assert.throws(() => safeResolve('../uploads-evil/x.pdf'), { code: 'PATH_TRAVERSAL' });
console.log('safeResolve OK');
```

Atomic write:

```js
// atomic.mjs
import { open, rename, rm, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export async function writeFileAtomic(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fh = await open(tmp, 'wx');
  try {
    await fh.writeFile(data);
    await fh.sync(); // fsync: dữ liệu đã nằm trên đĩa
  } catch (err) {
    await fh.close();
    await rm(tmp, { force: true });
    throw err;
  }
  await fh.close();
  await rename(tmp, file); // atomic thay thế bản cũ
}

const dir = path.join(import.meta.dirname, 'data');
await mkdir(dir, { recursive: true });
const indexFile = path.join(dir, 'index.json');
await writeFileAtomic(indexFile, JSON.stringify({ docs: ['HD-001', 'HD-002'] }, null, 2));
console.log(await readFile(indexFile, 'utf8'));
```

Quét đệ quy các file PDF:

```js
// scan.mjs
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.join(import.meta.dirname, 'uploads');
const entries = await readdir(root, { recursive: true, withFileTypes: true });
const pdfs = entries
  .filter((e) => e.isFile() && path.extname(e.name).toLowerCase() === '.pdf')
  .map((e) => path.join(e.parentPath, e.name));

for (const file of pdfs) {
  const { size, mtime } = await stat(file);
  console.log(path.relative(root, file), size, mtime.toISOString());
}
```

Theo dõi thư mục "inbox", dừng bằng `AbortSignal`:

```js
// watch.mjs
import { watch, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const inbox = path.join(import.meta.dirname, 'inbox');
await mkdir(inbox, { recursive: true });

const ac = new AbortController();
setTimeout(() => ac.abort(), 1000); // demo: dừng sau 1 giây
setTimeout(() => writeFile(path.join(inbox, 'HD-003.pdf'), 'new upload'), 200);

try {
  for await (const { eventType, filename } of watch(inbox, { signal: ac.signal })) {
    console.log(eventType, filename); // trên macOS: 'rename' 'HD-003.pdf' (có thể kèm sự kiện thừa)
  }
} catch (err) {
  if (err.name !== 'AbortError') throw err;
}
console.log('stopped watching');
```

## Lỗi thường gặp

- **Đường dẫn tương đối theo cwd.** Code chạy đúng ở local nhưng fail trong Docker hoặc cron vì cwd khác. Luôn neo vào `import.meta.dirname`.
- **`fs.existsSync`/`access` rồi mới `open`** (TOCTOU: time-of-check to time-of-use). Giữa hai lệnh, file có thể bị xoá hoặc tạo ra. Cứ thao tác trực tiếp rồi xử lý `err.code === 'ENOENT'`/`'EEXIST'`.
- **Dùng `*Sync` trong request handler.** Chặn event loop cho mọi request khác.
- **`readFile` file rất lớn.** Tốn RAM bằng kích thước file và có thể vượt giới hạn kích thước Buffer. Dùng stream.
- **Kiểm tra prefix không có `path.sep`**, hoặc quên rằng symlink trong thư mục upload có thể trỏ ra ngoài. Khi thư mục có symlink, so sánh sau khi gọi `realpath`.
- **Ghép đường dẫn bằng string** (`dir + '/' + name`). Sai trên Windows và không chuẩn hoá `..`.
- **Quên `close()` FileHandle.** Rò rỉ file descriptor, đến lúc nào đó gặp `EMFILE: too many open files`.
- **Tin vào `eventType` của `fs.watch`.** Một lần lưu file có thể sinh `rename` + `change` nhiều lần.

## Câu hỏi phỏng vấn

**1. `path.join` và `path.resolve` khác nhau thế nào?**

> Gợi ý: `join` chỉ nối các đoạn rồi normalize, giữ kết quả tương đối nếu đầu vào tương đối. `resolve` luôn trả về đường dẫn tuyệt đối: xử lý từ phải sang trái tới khi gặp đoạn tuyệt đối, nếu không gặp thì ghép với `process.cwd()`. Hệ quả bảo mật: `path.resolve(base, userInput)` với `userInput = '/etc/passwd'` sẽ bỏ qua `base` hoàn toàn. Vì vậy bước kiểm tra "vẫn nằm trong base" là bắt buộc.

**2. Làm sao chống path traversal khi người dùng tải về file hợp đồng theo tên?**

> Gợi ý: Tốt nhất là không dùng tên từ user làm đường dẫn. Lưu file theo ID tự sinh, map ID sang tên gốc và quyền truy cập trong DB, và kiểm tra quyền theo user/tenant. Nếu buộc phải dùng tên: `path.resolve(BASE, name)`, kiểm tra `startsWith(BASE + path.sep)`, chặn byte null, dùng `realpath` nếu có thể có symlink, và whitelist extension. Ngoài ra, chạy process với user ít quyền và filesystem read-only ở những chỗ có thể.

**3. Vì sao cần atomic write? Bạn làm thế nào?**

> Gợi ý: `writeFile` không atomic. Crash giữa chừng để lại file cụt, và process khác có thể đọc trúng file đang ghi dở. Cách làm: ghi vào file tạm cùng thư mục (để cùng filesystem), `fsync`, rồi `rename` đè lên file đích. POSIX bảo đảm `rename` atomic. Muốn chắc chắn qua cả mất điện thì `fsync` thêm thư mục cha sau khi rename. Trên Windows, `rename` có thể lỗi `EPERM` nếu file đích đang mở, nên cần retry. Package `write-file-atomic` đã làm sẵn tất cả.

**4. `fs.watch` có đáng tin trong production không?**

> Gợi ý: Không hoàn toàn. Nó phụ thuộc OS: sự kiện trùng lặp, `filename` có thể null, không chạy trên một số network filesystem, và có giới hạn inotify watcher trên Linux. Phải debounce và `stat` lại file. Với pipeline nhận tài liệu thực tế, nên dùng sự kiện từ storage (S3/GCS notification → queue) hoặc ghi một job vào DB lúc upload, thay vì theo dõi thư mục.

**5. Khi nào dùng `fs.readFileSync` là chấp nhận được?**

> Gợi ý: Lúc khởi động (đọc config, certificate, template), trong script CLI hoặc build tool. Lúc đó chưa có request nào để bị chặn, và code tuần tự đơn giản hơn. Trong request handler hay job worker thì không bao giờ, vì mỗi lần gọi là chặn toàn bộ event loop trong suốt thời gian I/O.

## Bài tập

1. Viết `listContracts(dir)` trả về `[{ id, size, updatedAt }]` cho mọi file `.pdf` trong cây thư mục, sắp xếp theo `updatedAt` giảm dần.
2. Viết `writeJsonAtomic(file, obj)` dựa trên `writeFileAtomic`. Chạy 100 lần ghi song song vào cùng file và kiểm tra file cuối cùng luôn parse được.
3. Viết `safeResolve` phiên bản có `realpath`. Tạo symlink trong `uploads/` trỏ tới `/etc` và chứng minh bản cũ bị lừa, bản mới thì không.
4. Viết watcher cho thư mục `inbox/`. Debounce 300ms theo từng tên file. Khi có file PDF mới (đã `stat` được và kích thước ổn định), in ra "ingest <tên file>".

## Đọc thêm

- [Node.js: File system](https://nodejs.org/api/fs.html)
- [Node.js: Path](https://nodejs.org/api/path.html)
- [Node.js: import.meta.dirname / import.meta.filename](https://nodejs.org/api/esm.html#importmetadirname)
- [Node.js: fs.watch caveats](https://nodejs.org/api/fs.html#caveats)
- [OWASP: Path Traversal](https://owasp.org/www-community/attacks/Path_Traversal)
