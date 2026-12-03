## Goals

- Use `node:fs/promises` and `node:path` fluently for everyday file operations.
- Understand that relative paths are resolved against the **cwd**, not against the code file, and how to use `import.meta.dirname`/`import.meta.filename`.
- Prevent path traversal when file names come from users.
- Write files safely with a temp file + `rename` (atomic write), and watch for file changes with `fs.watch`.

## Concepts

### The three versions of the fs API

| Version | Example | Use when |
|---|---|---|
| Promise | `import { readFile } from 'node:fs/promises'` | The default for all code that runs at runtime |
| Callback | `fs.readFile(p, cb)` | Legacy code. When you need maximum performance in a few special spots |
| Synchronous | `fs.readFileSync(p)` | **Only** at startup or in CLI scripts. Never in a request handler |

File I/O runs on **libuv's thread pool** (see the What is Node.js lesson). `readFile` reads the **entire file into RAM**. For large files (a 200MB scanned PDF, log files), use streams (see the Streams lesson).

### Commonly used operations

- `readFile`/`writeFile`/`appendFile`: operate on whole files.
- `mkdir(dir, { recursive: true })`: creates the whole directory tree, and doesn't fail if the directory already exists.
- `readdir(dir, { withFileTypes: true, recursive: true })`: recursive listing (Node 20.1+). Each `Dirent` has `name`, `parentPath`, `isFile()`.
- `stat`: gets `size`, `mtime`, `isDirectory()`.
- `rm(p, { recursive: true, force: true })`: the equivalent of `rm -rf`.
- `rename`, `copyFile`, `cp(src, dest, { recursive: true })`.
- `open(p, flags)` returns a `FileHandle`. Always `close()` in a `finally`. The `'wx'` flag creates a new file and **fails if it already exists**, which avoids accidental overwrites.
- `fs.glob` is available in Node 22 but is still **experimental**. Production code should use `readdir` + filtering.

### path and the cwd problem

- `path.join(...)` concatenates segments and then normalizes `..` and `.`. The result is **not** necessarily an absolute path.
- `path.resolve(...)` processes segments from right to left until it hits an absolute path. If it never does, it prepends `process.cwd()`. If an absolute segment appears in the middle, every segment before it is ignored.
- `basename`, `extname`, `dirname`, `parse`, `relative`, `isAbsolute`, `sep`.

**The classic trap**: `readFile('./templates/nda.md')` is resolved against **the directory you were in when you ran `node`**, not the directory containing the code file. Running `node src/app.js` from the root and running `cd src && node app.js` will read two different files. Anchor paths to the code file:

- ESM: `path.join(import.meta.dirname, 'templates', 'nda.md')` (Node 20.11+), or `fileURLToPath(new URL('./templates/nda.md', import.meta.url))`.
- CJS: `path.join(__dirname, 'templates', 'nda.md')`.

### Path traversal

When the file name comes from the client (`GET /files?name=../../etc/passwd`), `path.join(UPLOAD_DIR, name)` alone is **not safe enough**. The right approach: `path.resolve` to an absolute path, then check that it is still **inside** the root directory. Best of all, don't use the user's file name as a path at all: store files under a generated ID (UUID), and keep the original name only in the DB.

### Atomic write

`writeFile` overwrites the file in place. If the process crashes midway (OOM, a deploy, a power loss), you're left with a truncated JSON file that can't be parsed. The standard approach:

1. Write to a temp file **in the same directory**. `rename` is only atomic within the same filesystem; across filesystems it fails with `EXDEV`.
2. `fsync` to push the data to disk.
3. `rename(tmp, file)`. On POSIX, rename replaces the target file in a single step. Readers see either the complete old version or the complete new one.

### Watching files

- `fs.watch` / `fsPromises.watch` use OS mechanisms (inotify, FSEvents, ReadDirectoryChangesW). They're fast, but **behave differently across OSes**: events can repeat, `filename` can be `null`, and a single file save can produce multiple events. Always debounce, and `stat` the file again instead of trusting the event type.
- `fs.watchFile` uses polling. It's slow but works on network filesystems (NFS, Docker volumes on macOS).
- During development, use `node --watch` (see the Debugging and dev tooling lesson). If you need serious watching in production, use `chokidar`, or better, events from storage (S3 event → queue).

## Examples

path and the pitfalls of `resolve`:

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

// Anchor to the code file, independent of cwd
console.log(path.join(import.meta.dirname, 'templates', 'nda.md'));
console.log(fileURLToPath(new URL('./templates/nda.md', import.meta.url)));
```

Preventing path traversal, with a self-check:

```js
// safe-path.mjs — run: node safe-path.mjs
import path from 'node:path';
import assert from 'node:assert/strict';

const UPLOAD_DIR = path.resolve(import.meta.dirname, 'uploads');

export function safeResolve(userPath) {
  const full = path.resolve(UPLOAD_DIR, userPath);
  // + path.sep so '/app/uploads-evil' doesn't slip past the '/app/uploads' prefix check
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
    await fh.sync(); // fsync: the data is now on disk
  } catch (err) {
    await fh.close();
    await rm(tmp, { force: true });
    throw err;
  }
  await fh.close();
  await rename(tmp, file); // atomically replaces the old version
}

const dir = path.join(import.meta.dirname, 'data');
await mkdir(dir, { recursive: true });
const indexFile = path.join(dir, 'index.json');
await writeFileAtomic(indexFile, JSON.stringify({ docs: ['HD-001', 'HD-002'] }, null, 2));
console.log(await readFile(indexFile, 'utf8'));
```

Recursively scanning for PDF files:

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

Watching an "inbox" directory, stopping with an `AbortSignal`:

```js
// watch.mjs
import { watch, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const inbox = path.join(import.meta.dirname, 'inbox');
await mkdir(inbox, { recursive: true });

const ac = new AbortController();
setTimeout(() => ac.abort(), 1000); // demo: stop after 1 second
setTimeout(() => writeFile(path.join(inbox, 'HD-003.pdf'), 'new upload'), 200);

try {
  for await (const { eventType, filename } of watch(inbox, { signal: ac.signal })) {
    console.log(eventType, filename); // on macOS: 'rename' 'HD-003.pdf' (possibly with extra events)
  }
} catch (err) {
  if (err.name !== 'AbortError') throw err;
}
console.log('stopped watching');
```

## Common mistakes

- **Relative paths resolved against the cwd.** The code works locally but fails in Docker or cron because the cwd is different. Always anchor to `import.meta.dirname`.
- **`fs.existsSync`/`access` followed by `open`** (TOCTOU: time-of-check to time-of-use). Between the two calls, the file can be deleted or created. Just operate directly and handle `err.code === 'ENOENT'`/`'EEXIST'`.
- **Using `*Sync` in a request handler.** It blocks the event loop for every other request.
- **`readFile` on a very large file.** It uses RAM equal to the file size and may exceed the Buffer size limit. Use streams.
- **A prefix check without `path.sep`**, or forgetting that a symlink inside the upload directory can point outside it. When the directory may contain symlinks, compare after calling `realpath`.
- **Building paths with string concatenation** (`dir + '/' + name`). Wrong on Windows and doesn't normalize `..`.
- **Forgetting to `close()` a FileHandle.** Leaks file descriptors, and eventually you hit `EMFILE: too many open files`.
- **Trusting the `eventType` of `fs.watch`.** A single file save can produce multiple `rename` + `change` events.

## Interview questions

**1. How do `path.join` and `path.resolve` differ?**

> Hint: `join` just concatenates the segments and normalizes, keeping the result relative if the inputs are relative. `resolve` always returns an absolute path: it processes from right to left until it hits an absolute segment, and if it never does, it prepends `process.cwd()`. The security implication: `path.resolve(base, userInput)` with `userInput = '/etc/passwd'` ignores `base` entirely. That's why the "still inside base" check is mandatory.

**2. How do you prevent path traversal when users download contract files by name?**

> Hint: Best of all, don't use the user's name as a path. Store files under a generated ID, map the ID to the original name and access permissions in the DB, and check permissions per user/tenant. If you must use names: `path.resolve(BASE, name)`, check `startsWith(BASE + path.sep)`, reject null bytes, use `realpath` if symlinks are possible, and whitelist extensions. Additionally, run the process as a low-privilege user and use a read-only filesystem wherever possible.

**3. Why do you need atomic writes? How do you do them?**

> Hint: `writeFile` is not atomic. A crash midway leaves a truncated file, and another process can read a half-written file. The approach: write to a temp file in the same directory (so it's on the same filesystem), `fsync`, then `rename` over the target file. POSIX guarantees `rename` is atomic. To be safe even across a power loss, also `fsync` the parent directory after the rename. On Windows, `rename` can fail with `EPERM` if the target file is open, so you need to retry. The `write-file-atomic` package already does all of this.

**4. Is `fs.watch` reliable in production?**

> Hint: Not entirely. It depends on the OS: duplicate events, `filename` can be null, it doesn't work on some network filesystems, and Linux has an inotify watcher limit. You have to debounce and `stat` the file again. For a real document-ingestion pipeline, prefer storage events (S3/GCS notification → queue) or write a job to the DB at upload time, instead of watching a directory.

**5. When is `fs.readFileSync` acceptable?**

> Hint: At startup (reading config, certificates, templates), in CLI scripts, or in build tools. At that point there are no requests to block, and sequential code is simpler. Never in a request handler or job worker, because every call blocks the whole event loop for the duration of the I/O.

## Exercises

1. Write `listContracts(dir)` that returns `[{ id, size, updatedAt }]` for every `.pdf` file in the directory tree, sorted by `updatedAt` descending.
2. Write `writeJsonAtomic(file, obj)` on top of `writeFileAtomic`. Run 100 parallel writes to the same file and verify that the final file always parses.
3. Write a version of `safeResolve` that uses `realpath`. Create a symlink in `uploads/` pointing to `/etc` and demonstrate that the old version is fooled while the new one is not.
4. Write a watcher for the `inbox/` directory. Debounce 300ms per file name. When a new PDF file appears (it can be `stat`ed and its size is stable), print "ingest <file name>".

## Further reading

- [Node.js: File system](https://nodejs.org/api/fs.html)
- [Node.js: Path](https://nodejs.org/api/path.html)
- [Node.js: import.meta.dirname / import.meta.filename](https://nodejs.org/api/esm.html#importmetadirname)
- [Node.js: fs.watch caveats](https://nodejs.org/api/fs.html#caveats)
- [OWASP: Path Traversal](https://owasp.org/www-community/attacks/Path_Traversal)
