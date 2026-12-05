## Mục tiêu

- Hiểu `process.env`: giá trị đến từ đâu, vì sao luôn là string, và những bẫy đi kèm.
- Nạp file `.env` bằng tính năng có sẵn của Node (`--env-file`, `--env-file-if-exists`, `process.loadEnvFile`, `util.parseEnv`), không cần package `dotenv`.
- Gom config vào một module duy nhất: ép kiểu, validate và **fail fast** lúc khởi động.
- Quản lý secret đúng cách, và đọc tham số dòng lệnh cho script bằng `util.parseArgs`.

## Khái niệm

### process.env

`process.env` là object chứa biến môi trường của process. Process con **kế thừa** bản sao biến môi trường của process cha: shell, `npm run`, Docker, Kubernetes đều truyền config xuống theo cách này. Vài đặc điểm dễ gây bug:

- Giá trị **luôn là string**. Gán `process.env.RETRIES = 3` sẽ lưu `'3'`. Gán `undefined` sẽ lưu chuỗi `'undefined'`. Muốn xoá thì dùng `delete`.
- Biến không tồn tại trả về `undefined`, còn biến đặt rỗng (`FOO=`) trả về `''`. Hai trường hợp này thường cần xử lý khác nhau.
- `'false'` và `'0'` đều là string không rỗng, nên **truthy**. `Boolean(process.env.FEATURE_OCR)` gần như luôn là `true`.
- Trên Windows, tên biến không phân biệt hoa thường. Trên Linux/macOS thì có.

Đặt biến khi chạy: `PORT=4000 node app.mjs` (bash/zsh), `$env:PORT=4000; node app.mjs` (PowerShell), `docker run -e PORT=4000`, hoặc khối `env:` trong manifest Kubernetes.

### NODE_ENV chỉ là quy ước

Node core **không** đọc `NODE_ENV`. Đây là quy ước của hệ sinh thái: Express, các template engine và nhiều thư viện bật chế độ tối ưu (cache template, ẩn stack trace) khi `NODE_ENV=production`, và `npm install` bỏ qua `devDependencies`. Hãy đặt `NODE_ENV=production` cho **mọi** môi trường đã deploy, kể cả staging. Muốn phân biệt staging với production thì dùng biến riêng như `APP_ENV`. Đừng đặt `NODE_ENV=staging`, vì thư viện sẽ coi đó là "không phải production" và chạy chế độ dev.

### Config tách khỏi code (12-factor)

Config là mọi thứ **khác nhau giữa các lần deploy**: URL database, API key, port, feature flag, mức log. Theo nguyên tắc 12-factor, config nằm trong biến môi trường chứ không nằm trong code. Nhờ vậy một build (một Docker image) chạy được ở dev, staging và production, chỉ khác env. Phép thử đơn giản: nếu repo bị public ngay bây giờ, có lộ credential nào không?

Những thứ **không** đổi giữa các môi trường (tên route, hằng số nghiệp vụ, cấu hình DI) thì cứ để trong code. Đừng đẩy mọi thứ ra env.

### File .env và hỗ trợ có sẵn trong Node

Khi dev, gõ cả chục biến trên dòng lệnh rất bất tiện, nên ta để chúng trong file `.env`. Từ Node 20.6 không còn cần package `dotenv`:

| Cách | Thiếu file thì sao | Ghi chú |
|---|---|---|
| `node --env-file=.env app.mjs` | Báo lỗi, process thoát | Lặp được nhiều lần, file sau ghi đè file trước |
| `node --env-file-if-exists=.env.local app.mjs` | Bỏ qua | Hợp với file override tuỳ chọn trên máy từng dev |
| `process.loadEnvFile(path)` | Ném lỗi `ENOENT` | Gọi trong code, mặc định đọc `./.env` theo cwd |
| `util.parseEnv(text)` | Không đọc file | Chỉ parse chuỗi thành object, không đụng `process.env` |

Quy tắc ưu tiên: biến **đã có trong môi trường** (đặt từ shell, Docker, K8s) luôn thắng giá trị trong file. Nhờ vậy vẫn override được khi cần, ví dụ `PORT=5000 node --env-file=.env app.mjs`.

Cú pháp được hỗ trợ: `KEY=value`, comment bằng `#`, giá trị trong dấu nháy, giá trị nhiều dòng trong dấu nháy, và từ khoá `export` ở đầu dòng được bỏ qua. Parser của Node **không** thay biến kiểu `${HOST}`: chuỗi được giữ nguyên.

### Một module config duy nhất

Đọc `process.env` rải rác khắp code dẫn tới ba vấn đề: không ai biết app cần những biến nào, mỗi chỗ ép kiểu một kiểu, và lỗi thiếu biến chỉ lộ ra khi code chạy tới đúng dòng đó (có khi lúc 3 giờ sáng). Cách làm chuẩn:

- **Một** file config duy nhất được đọc `process.env`. Phần còn lại của app import object config đã có kiểu.
- Ép kiểu và validate **một lần** lúc khởi động: số, boolean, enum, URL, danh sách.
- **Fail fast**: thiếu hoặc sai thì dừng ngay, liệt kê mọi lỗi trong một lần, trước khi mở port hay nhận job.
- Biến không nhạy cảm có giá trị mặc định hợp lý. Secret thì **bắt buộc**, không bao giờ có mặc định.

Trong project thật, có thể dùng `zod` hoặc `envalid` để khai báo schema. NestJS có `@nestjs/config` với tuỳ chọn `validate` cho đúng mục đích này (xem bài Cấu hình với ConfigModule và validate biến môi trường).

### Secret

- `.env` nằm trong `.gitignore`. Commit file `.env.example` chỉ có tên biến (và giá trị mẫu không nhạy cảm) để người mới biết cần đặt gì.
- Production: inject secret từ secret manager (Vault, AWS Secrets Manager, K8s Secret, GitHub Actions secrets). Không `COPY .env` vào Docker image, không ghi secret bằng `ENV` trong Dockerfile, vì ai có image là đọc được (xem bài Docker hoá ứng dụng Node.js).
- Không log `process.env` hay nguyên object config. Che (redact) secret trước khi log.
- Biến môi trường được truyền xuống **mọi process con**, và có thể bị công cụ báo lỗi hoặc crash dump thu thập. Với secret rất nhạy cảm, cân nhắc mount thành file và đọc lúc khởi động.
- Biến có tiền tố `VITE_`, `NEXT_PUBLIC_` bị nhúng vào bundle frontend, ai cũng xem được (xem bài Tích hợp AI).

### Tham số dòng lệnh với util.parseArgs

Với script (migrate, reindex, import dữ liệu), một phần config đến từ tham số dòng lệnh. `util.parseArgs` (stable từ Node 20) parse `process.argv` mà không cần `commander` hay `yargs`: hỗ trợ flag dài/ngắn, boolean, giá trị mặc định, positional, và báo lỗi khi gặp flag lạ (`strict` bật sẵn). Thứ tự ưu tiên thường dùng: **flag > biến môi trường > giá trị mặc định**.

## Ví dụ

Những bẫy của `process.env`:

```js
// env-basics.mjs — chạy: PORT=4000 FEATURE_OCR=false node env-basics.mjs
console.log(typeof process.env.PORT); // 'string': luôn là string
console.log(process.env.PORT + 1); // '40001', không phải 4001
console.log(Boolean(process.env.FEATURE_OCR)); // true (!) vì 'false' là string không rỗng
console.log(process.env.FEATURE_OCR === 'true'); // false: phải so sánh string

process.env.RETRIES = 3;
console.log(typeof process.env.RETRIES); // 'string': gán gì cũng bị ép sang string
process.env.TOKEN = undefined;
console.log(process.env.TOKEN === 'undefined'); // true: thành chuỗi 'undefined'
delete process.env.TOKEN; // cách đúng để xoá một biến
console.log('TOKEN' in process.env); // false

console.log(Number(''), Number('3000abc'), parseInt('3000abc', 10)); // 0 NaN 3000
```

File `.env` khi dev, và các cách nạp nó:

```dotenv
# .env — chỉ dùng khi dev. KHÔNG commit: thêm vào .gitignore
PORT=3000
LOG_LEVEL=debug
DATABASE_URL=postgres://app:dev-password@localhost:5432/contracts
JWT_SECRET=dev-only-secret-change-me
FEATURE_OCR=false
CORS_ORIGINS=http://localhost:5173,http://localhost:3001
```

```bash
node --env-file=.env app.mjs                                  # nạp .env
node --env-file=.env --env-file-if-exists=.env.local app.mjs  # .env.local (nếu có) ghi đè .env
PORT=5000 node --env-file=.env app.mjs                        # biến từ shell thắng file: PORT là 5000
node --watch --env-file=.env app.mjs                          # khi dev: tự restart khi sửa code
```

Module config: ép kiểu, validate, fail fast, và che secret khi log:

```js
// config.mjs — nơi DUY NHẤT trong app được đọc process.env
const env = process.env;
const errors = [];

function required(name) {
  const value = env[name]?.trim();
  if (!value) errors.push(`${name} là bắt buộc`);
  return value;
}

function int(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name] ?? String(fallback);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} phải là số nguyên trong [${min}, ${max}], nhận '${raw}'`);
  }
  return n;
}

function bool(name, fallback) {
  const raw = (env[name] ?? String(fallback)).toLowerCase();
  if (!['true', 'false', '1', '0'].includes(raw)) errors.push(`${name} phải là true/false, nhận '${raw}'`);
  return raw === 'true' || raw === '1';
}

function oneOf(name, allowed, fallback) {
  const raw = env[name] ?? fallback;
  if (!allowed.includes(raw)) errors.push(`${name} phải là một trong ${allowed.join(', ')}, nhận '${raw}'`);
  return raw;
}

function url(name) {
  const raw = required(name);
  if (raw && !URL.canParse(raw)) errors.push(`${name} không phải URL hợp lệ`);
  return raw;
}

export const config = Object.freeze({
  port: int('PORT', 3000, { min: 1, max: 65535 }),
  logLevel: oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'], 'info'),
  databaseUrl: url('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'), // secret: bắt buộc, KHÔNG có giá trị mặc định
  ocrEnabled: bool('FEATURE_OCR', false),
  corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});

// Fail fast: dừng ngay lúc khởi động và liệt kê mọi lỗi trong một lần
if (errors.length > 0) throw new Error(`Config không hợp lệ:\n- ${errors.join('\n- ')}`);

// Bản an toàn để log: che secret và mật khẩu trong URL
export function redactedConfig() {
  const db = new URL(config.databaseUrl);
  if (db.password) db.password = '***';
  return { ...config, databaseUrl: db.href, jwtSecret: '***' };
}
```

```js
// app.mjs — chạy: node --env-file=.env app.mjs
import { config, redactedConfig } from './config.mjs';

console.log(redactedConfig()); // databaseUrl: 'postgres://app:***@localhost:5432/contracts', jwtSecret: '***'
console.log(typeof config.port, config.ocrEnabled, config.corsOrigins.length); // number false 2
```

Chạy `PORT=abc FEATURE_OCR=yes node --env-file=.env app.mjs`: app dừng ngay và in đủ cả hai lỗi `PORT phải là số nguyên...` và `FEATURE_OCR phải là true/false...`, thay vì chạy được nửa chừng rồi mới hỏng. Bỏ `--env-file` thì nhận lỗi `DATABASE_URL là bắt buộc`.

Bẫy thứ tự import khi gọi `process.loadEnvFile()` trong ESM. Các module được `import` sẽ **chạy xong trước** thân module hiện tại, nên dòng `loadEnvFile` dưới đây chạy quá muộn:

```js
// main.mjs — SAI: config.mjs đã đọc process.env TRƯỚC khi .env được nạp
import { config } from './config.mjs';
process.loadEnvFile();
```

Cách sửa: dùng `--env-file`, hoặc tách việc nạp ra một module riêng và import nó **đầu tiên**:

```js
// load-env.mjs
try {
  process.loadEnvFile(); // đọc ./.env theo cwd, không ghi đè biến đã có
} catch (err) {
  if (err.code !== 'ENOENT') throw err; // production không có file .env: bỏ qua
}

// main.mjs — các module chạy theo đúng thứ tự import
import './load-env.mjs';
import { config } from './config.mjs';
```

Script có tham số dòng lệnh với `util.parseArgs`:

```js
// reindex.mjs — chạy: node reindex.mjs --tenant acme --dry-run HD-001 HD-002
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: {
    tenant: { type: 'string', short: 't' },
    limit: { type: 'string', default: process.env.REINDEX_LIMIT ?? '500' }, // flag > env > mặc định
    'dry-run': { type: 'boolean', default: false },
  },
  allowPositionals: true, // các đối số không phải flag: danh sách mã hợp đồng
});

if (!values.tenant) {
  console.error('Thiếu --tenant');
  process.exit(2);
}

console.log({ tenant: values.tenant, limit: Number(values.limit), dryRun: values['dry-run'], docIds: positionals });
// { tenant: 'acme', limit: 500, dryRun: true, docIds: [ 'HD-001', 'HD-002' ] }
// node reindex.mjs --tenat acme  → TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]: Unknown option '--tenat'
```

## Lỗi thường gặp

- **`if (process.env.FEATURE_X)` với giá trị `'false'`.** Luôn truthy. Hãy parse qua module config.
- **Đọc `process.env` rải rác khắp code.** Không ai biết app cần biến gì, và thiếu biến chỉ lộ ra lúc runtime.
- **Đặt giá trị mặc định cho secret** (`process.env.JWT_SECRET || 'secret'`). Production quên đặt biến vẫn chạy "bình thường", với một secret ai cũng đoán được.
- **Commit `.env`, hoặc bake secret vào Docker image.** Lịch sử git và layer của image giữ secret mãi mãi, kể cả khi commit sau đã xoá. Lộ rồi thì phải rotate ngay.
- **Log cả `process.env` hoặc nguyên object config** khi debug, rồi log đó được đẩy lên hệ thống log tập trung.
- **`NODE_ENV=staging` hoặc `NODE_ENV=test` trên server.** Thư viện chạy chế độ dev. Dùng biến riêng để phân biệt môi trường.
- **Mong `${VAR}` trong `.env` được thay giá trị.** Parser của Node giữ nguyên chuỗi. Cần ghép thì làm trong module config.
- **Gọi `process.loadEnvFile()` sau các lệnh `import`** trong ESM, khi các module được import đã đọc env xong.

## Câu hỏi phỏng vấn

**1. Vì sao config nên nằm trong biến môi trường? Cách này có nhược điểm gì?**

> Gợi ý: Theo 12-factor: tách config khỏi code, một artifact chạy được ở mọi môi trường, không commit credential, và mọi nền tảng (Docker, K8s, PaaS, CI) đều hỗ trợ. Nhược điểm: mọi thứ là string và không có schema, nên phải tự validate; dễ lộ qua log, crash report, `/proc/<pid>/environ` và process con; không hợp với config lớn có cấu trúc (khi đó dùng file config được mount hoặc config service); đổi giá trị thường phải restart process. Secret nên đến từ secret manager, rồi được inject thành env hoặc file.

**2. `NODE_ENV` là gì? Có nên đặt `NODE_ENV=staging` không?**

> Gợi ý: `NODE_ENV` không phải tính năng của Node core mà là quy ước của hệ sinh thái. Express, template engine và nhiều thư viện đổi hành vi khi `NODE_ENV=production`: cache template, ẩn stack trace, tắt cảnh báo dev. `npm install` cũng bỏ qua `devDependencies`, điều dễ gây bất ngờ ở bước build. Nên đặt `production` cho mọi môi trường đã deploy để staging chạy giống production nhất có thể, và phân biệt môi trường bằng `APP_ENV` hoặc một biến riêng.

**3. Node 22 nạp `.env` thế nào khi không có `dotenv`? Thứ tự ưu tiên ra sao?**

> Gợi ý: `--env-file` (thiếu file là lỗi), `--env-file-if-exists` (thiếu thì bỏ qua), `process.loadEnvFile()` trong code, và `util.parseEnv()` nếu chỉ cần parse. Biến đã có trong môi trường luôn thắng file. Với nhiều `--env-file`, file sau ghi đè file trước. Parser không thay biến `${VAR}` (việc mà `dotenv-expand` làm). `--env-file` áp dụng cả `NODE_OPTIONS` khai báo trong file, còn `loadEnvFile` thì không, vì lúc đó process đã khởi động xong. Với ESM, `loadEnvFile` gọi trong thân module sẽ chạy sau mọi `import`.

**4. Bạn thiết kế module config cho một service production thế nào? Vì sao fail fast tốt hơn dùng giá trị mặc định?**

> Gợi ý: Một module duy nhất đọc env, ép kiểu và validate bằng schema (zod, envalid, `@nestjs/config`), export một object đã freeze và có kiểu. Thiếu hoặc sai thì throw ngay lúc khởi động, liệt kê đủ lỗi. Process crash trước khi nhận traffic, nên quá trình deploy (rolling update, readiness probe) dừng lại và bản cũ vẫn phục vụ. Nếu âm thầm dùng mặc định, service "chạy được" nhưng sai: kết nối nhầm DB, secret yếu, tính năng bị tắt, và lỗi chỉ lộ ra khi đã ảnh hưởng người dùng. Secret không bao giờ có mặc định.

**5. Secret nên được lưu và đưa vào app thế nào? Khi bị lộ thì làm gì?**

> Gợi ý: Lưu trong secret manager (Vault, AWS Secrets Manager, GCP Secret Manager, K8s Secret có mã hoá at-rest), phân quyền theo từng service, có audit log. Inject lúc runtime qua env hoặc file mount; không commit, không bake vào image, không log. Bật secret scanning (gitleaks, GitHub push protection). Khi lộ: **rotate ngay** (tạo secret mới, deploy, thu hồi secret cũ). Chỉ xoá commit là không đủ, vì lịch sử git và các bản clone vẫn còn. Nên thiết kế để rotate được mà không downtime, ví dụ chấp nhận cả key cũ và key mới trong một khoảng thời gian.

## Bài tập

1. Mở rộng `config.mjs`: thêm `REQUEST_TIMEOUT_MS` (số nguyên, mặc định 30000), `OPENAI_API_KEY` (chỉ bắt buộc khi `FEATURE_AI=true`) và `TRUSTED_PROXIES` (danh sách IP). Viết test bằng `node:test` cho từng trường hợp sai.
2. Viết lại `config.mjs` bằng `zod` (`z.coerce.number()`, `z.enum()`, `z.string().url()`). So sánh thông báo lỗi với bản tự viết.
3. Viết `check-env.mjs`: dùng `util.parseEnv` đọc `.env.example`, so với `.env` và `process.env`, in ra biến thiếu và biến thừa, thoát với code 1 nếu thiếu. Chạy nó trong CI.
4. Thêm script `"dev": "node --watch --env-file=.env --env-file-if-exists=.env.local src/server.mjs"` vào `package.json`. Kiểm tra rằng `.env.local` ghi đè được `.env`, còn biến đặt từ shell thắng cả hai.
5. Viết script `import-contracts.mjs --file data.csv --tenant acme [--dry-run] [--batch-size 100]` bằng `util.parseArgs`, có `--help` và báo lỗi rõ ràng khi thiếu tham số bắt buộc.
6. Tìm mọi chỗ đọc `process.env` trong project NestJS của bạn. Chuyển những chỗ nằm ngoài module config sang dùng `ConfigService`.

## Đọc thêm

- [Node.js: process.env](https://nodejs.org/api/process.html#processenv)
- [Node.js CLI: --env-file](https://nodejs.org/api/cli.html#--env-filefile)
- [Node.js: process.loadEnvFile](https://nodejs.org/api/process.html#processloadenvfilepath)
- [Node.js: util.parseEnv](https://nodejs.org/api/util.html#utilparseenvcontent)
- [Node.js: util.parseArgs](https://nodejs.org/api/util.html#utilparseargsconfig)
- [The Twelve-Factor App: Config](https://12factor.net/config)
