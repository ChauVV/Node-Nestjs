## Mục tiêu

- Dùng `@nestjs/config` để nạp `.env`, đọc cấu hình qua `ConfigService` thay vì rải `process.env` khắp code.
- Validate biến môi trường lúc khởi động bằng zod (hoặc Joi) để app **fail fast** khi thiếu hay sai cấu hình.
- Chia cấu hình theo namespace với `registerAs`, inject có kiểu với `ConfigType`.
- Có `ConfigService` có kiểu đầy đủ (`ConfigService<Env, true>` và `{ infer: true }`).
- Tổ chức cấu hình theo môi trường và quản lý secret đúng cách.

## Khái niệm

Bài Biến môi trường và cấu hình của khoá Node.js đã nói về `process.env`, `--env-file`, 12-factor và một module config duy nhất. Bài này là phiên bản "kiểu Nest" của cùng ý tưởng: cấu hình trở thành **provider**, được validate một lần lúc bootstrap, rồi inject vào nơi cần như mọi dependency khác.

### ConfigModule.forRoot

`ConfigModule.forRoot()` đọc file `.env` (dùng dotenv), gộp với `process.env`, validate, rồi đăng ký `ConfigService`. Các option hay dùng:

| Option | Ý nghĩa |
|---|---|
| `isGlobal: true` | Không cần import `ConfigModule` ở từng feature module. Cấu hình là một trong ít trường hợp `@Global` hợp lý |
| `envFilePath` | Một hoặc nhiều file. Biến có ở nhiều file thì **file đứng trước thắng** |
| `ignoreEnvFile: true` | Không đọc file, chỉ dùng `process.env` (thường dùng ở production) |
| `validationSchema` | Schema theo chuẩn Standard Schema (zod, Valibot, ArkType) hoặc Joi 18+ |
| `validate` | Hàm tự viết: nhận object env, trả object đã validate, ném lỗi để chặn khởi động |
| `load` | Mảng factory cấu hình (thường tạo bằng `registerAs`) |
| `cache: true` | Cache giá trị đọc từ `process.env`, vì truy cập `process.env` khá chậm |
| `expandVariables: true` | Cho phép `${VAR}` trong `.env` |

Thứ tự ưu tiên: biến **đã có sẵn** trong môi trường (do shell, Docker, Kubernetes đặt) thắng giá trị trong file `.env`. Nhờ vậy cùng một image chạy ở mọi môi trường, chỉ khác biến được truyền vào. Option `override: true` đảo ngược quy tắc này, nhưng hiếm khi bạn cần.

### Validate lúc khởi động

Khi có `validationSchema` hoặc `validate`, lỗi cấu hình làm app dừng ngay trong `NestFactory.create()`, trước khi mở cổng, và liệt kê **mọi** biến sai cùng lúc. Đó chính là fail fast: bản deploy hỏng không bao giờ nhận traffic, readiness probe không qua, bản cũ vẫn phục vụ. Schema còn làm thêm hai việc: điền giá trị mặc định và **ép kiểu**. `ConfigService.get('PORT')` trả về số đã qua schema, trong khi `process.env.PORT` luôn là string.

Với zod, cẩn thận với boolean: `z.coerce.boolean()` dùng `Boolean(value)`, nên chuỗi `"false"` thành `true`. Dùng `z.stringbool()` (zod 4), nó hiểu `"true"/"false"/"1"/"0"/"yes"/"no"`.

### Namespace với registerAs

Một file `.env` phẳng với 40 biến khó đọc. `registerAs('database', () => ({...}))` gom các biến liên quan thành một object có tên. Có hai cách đọc:

1. Inject cả namespace: `@Inject(databaseConfig.KEY) db: ConfigType<typeof databaseConfig>`. Kiểu được suy ra từ factory, không phải khai báo lại.
2. Đọc qua `ConfigService` bằng đường dẫn có dấu chấm: `config.get('database.url')`.

Factory của `registerAs` chạy **sau** bước validate, nên `process.env` lúc đó đã có giá trị mặc định (dạng string). `databaseConfig.asProvider()` trả về sẵn `{ imports, useFactory, inject }` để truyền thẳng vào `forRootAsync()` của module khác.

### ConfigService có kiểu

`ConfigService` mặc định trả về `any` hoặc `T | undefined`. Truyền generic để TypeScript kiểm tra key và suy ra kiểu:

- `ConfigService<Env>`: chỉ chấp nhận key có trong `Env`.
- `get('PORT', { infer: true })`: suy ra kiểu từ `Env` (cả đường dẫn lồng như `'database.url'`).
- Generic thứ hai `true` (`ConfigService<Env, true>`): khẳng định đã validate, nên bỏ `undefined` khỏi kiểu trả về.
- `getOrThrow('KEY')`: ném lỗi nếu giá trị là `undefined`. Hữu ích khi không dùng schema.

### Dùng cấu hình trong module khác

Module như database, JWT, Redis cần cấu hình lúc **khởi tạo**. Đừng viết `JwtModule.register({ secret: process.env.JWT_SECRET })`: biểu thức đó chạy lúc file được nạp, có thể trước khi `.env` được đọc, và bỏ qua validation. Dùng biến thể async: `JwtModule.registerAsync({ inject: [ConfigService], useFactory: (config) => ({...}) })`. Nest chỉ gọi factory khi `ConfigService` đã sẵn sàng. Trong `main.ts`, lấy service bằng `app.get(ConfigService)`.

### Cấu hình theo môi trường và secret

- Dev: `envFilePath: ['.env.local', '.env']`; `.env.local` chứa giá trị riêng của từng người và nằm trong `.gitignore`.
- Test: `.env.test`, hoặc truyền thẳng biến trong lệnh chạy test; e2e test có thể dùng `ignoreEnvFile: true` để không bị máy dev ảnh hưởng.
- Production: `ignoreEnvFile: true`. Biến đến từ orchestrator (Kubernetes Secret, ECS task definition, biến của nền tảng deploy).
- Không commit `.env`. Commit `.env.example` liệt kê đủ biến với giá trị giả, để người mới biết cần đặt gì.
- Secret nằm trong secret manager (AWS Secrets Manager, GCP Secret Manager, Vault, Doppler). Nếu cần đọc lúc khởi động, `load` chấp nhận factory async.
- Không log cả object cấu hình, và không bao giờ đặt giá trị mặc định cho secret.

## Ví dụ

Cài đặt: `npm i @nestjs/config zod`. File `.env` khi dev:

```dotenv
# .env — chỉ dùng khi dev, KHÔNG commit
NODE_ENV=development
PORT=3000
DATABASE_URL=postgres://app:secret@localhost:5432/contracts
JWT_SECRET=dev-only-secret-dev-only-secret-123
CORS_ORIGINS=http://localhost:5173, https://admin.example.com
FEATURE_E_SIGN=false
```

Schema là nguồn sự thật duy nhất cho mọi biến môi trường:

```ts
// src/config/env.schema.ts
import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET phải dài ít nhất 32 ký tự'), // secret: không có default
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)), // → string[]
  FEATURE_E_SIGN: z.stringbool().default(false), // KHÔNG dùng z.coerce.boolean()
});

export type Env = z.infer<typeof envSchema>;
```

```ts
// src/config/database.config.ts
import { registerAs } from '@nestjs/config';

// Chạy sau khi envSchema đã validate, nên các biến dưới đây chắc chắn có
export const databaseConfig = registerAs('database', () => ({
  url: process.env.DATABASE_URL!,
  poolMax: Number(process.env.DB_POOL_MAX),
  ssl: process.env.NODE_ENV === 'production',
}));
```

```ts
// src/app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { databaseConfig } from './config/database.config.js';
import { envSchema, type Env } from './config/env.schema.js';
import { ContractsModule } from './contracts/contracts.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env.local', '.env'], // file đứng trước thắng
      ignoreEnvFile: process.env.NODE_ENV === 'production',
      validationSchema: envSchema,
      load: [databaseConfig],
    }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        secret: config.get('JWT_SECRET', { infer: true }),
        signOptions: { expiresIn: '15m' },
      }),
    }),
    ContractsModule,
  ],
})
export class AppModule {}
```

Đọc cấu hình trong service, theo cả hai cách:

```ts
// src/contracts/contracts.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService, type ConfigType } from '@nestjs/config';
import { databaseConfig } from '../config/database.config.js';
import type { Env } from '../config/env.schema.js';

@Injectable()
export class ContractsService {
  private readonly logger = new Logger(ContractsService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(databaseConfig.KEY) private readonly db: ConfigType<typeof databaseConfig>,
  ) {}

  canSignOnline(): boolean {
    return this.config.get('FEATURE_E_SIGN', { infer: true }); // boolean, không phải "false"
  }

  describePool() {
    this.logger.log(`pool tối đa ${this.db.poolMax} kết nối, ssl=${this.db.ssl}`); // đừng log db.url
  }
}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.schema.js';

const app = await NestFactory.create(AppModule);
const config = app.get<ConfigService<Env, true>>(ConfigService);
app.enableCors({ origin: config.get('CORS_ORIGINS', { infer: true }) }); // string[] đã qua transform
await app.listen(config.get('PORT', { infer: true })); // number
```

Khi cấu hình sai, app dừng ngay và liệt kê đủ lỗi:

```bash
JWT_SECRET=short DATABASE_URL=mysql://localhost/db node dist/main.js
# Error: Config validation error: DATABASE_URL: Invalid URL
# JWT_SECRET: JWT_SECRET phải dài ít nhất 32 ký tự
echo $?   # 1: process thoát trước khi listen

PORT=5000 node dist/main.js   # biến có sẵn trong môi trường thắng PORT trong .env
```

Schema là code thuần, nên test được mà không cần dựng app:

```ts
// src/config/env.schema.spec.ts
import { envSchema } from './env.schema.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', JWT_SECRET: 'x'.repeat(32) };

it('ép kiểu và điền mặc định', () => {
  const env = envSchema.parse({ ...base, FEATURE_E_SIGN: 'false', CORS_ORIGINS: 'a.com, b.com' });
  expect(env.PORT).toBe(3000);
  expect(env.FEATURE_E_SIGN).toBe(false);
  expect(env.CORS_ORIGINS).toEqual(['a.com', 'b.com']);
});

it('từ chối secret quá ngắn', () => {
  expect(envSchema.safeParse({ ...base, JWT_SECRET: 'short' }).success).toBe(false);
});
```

## Lỗi thường gặp

- **Đọc `process.env.X` ở top-level của file** hoặc trong `Module.register({...})` đồng bộ. Biểu thức chạy lúc import, có thể trước khi `.env` được nạp, và không qua validation. Dùng `forRootAsync`/`registerAsync` với `inject: [ConfigService]`.
- **`z.coerce.boolean()` cho cờ tính năng.** `"false"` thành `true`, và tính năng bật trên production. Dùng `z.stringbool()`.
- **So sánh `process.env.PORT === 3000`.** `process.env` chỉ chứa string. Đọc giá trị đã ép kiểu qua `ConfigService`.
- **Đặt giá trị mặc định cho secret** (`JWT_SECRET ?? 'secret'`). Thiếu biến ở production thì app vẫn chạy với secret ai cũng biết. Secret phải bắt buộc.
- **Commit `.env`**, hoặc copy `.env` vào Docker image. Secret nằm vĩnh viễn trong lịch sử git và trong từng layer của image.
- **Nghĩ rằng `envFilePath` sau ghi đè file trước.** Ngược lại: file đầu tiên trong mảng thắng, và biến có sẵn trong môi trường thắng mọi file.
- **`ConfigService` không có generic**, rồi gõ sai key (`'JWT_SECRT'`) và nhận `undefined` lúc runtime. Dùng `ConfigService<Env, true>` với `{ infer: true }`.
- **Log toàn bộ object cấu hình** lúc khởi động "cho dễ debug", làm lộ connection string và secret vào hệ thống log.

## Câu hỏi phỏng vấn

**1. Vì sao phải validate biến môi trường lúc khởi động, thay vì kiểm tra khi dùng?**

> Gợi ý: Fail fast. Lỗi cấu hình lộ ra ngay khi deploy, trước khi app nhận traffic: process thoát với code khác 0, readiness probe không qua, rolling update dừng, bản cũ tiếp tục phục vụ. Kiểm tra khi dùng thì lỗi chỉ xuất hiện khi có request chạm vào nhánh đó, có thể vài ngày sau. Schema còn liệt kê đủ lỗi một lần, ép kiểu, điền mặc định, và là tài liệu sống về những biến app cần.

**2. `ConfigService.get('PORT')` và `process.env.PORT` khác nhau thế nào?**

> Gợi ý: `process.env` luôn là string (hoặc `undefined`) và không đi qua schema. `ConfigService` trả giá trị đã qua `validationSchema`/`validate`, nên đã ép kiểu (number, boolean, mảng) và có mặc định. Nó còn đọc được cấu hình từ `load` (namespace), có cache, và thay được bằng mock trong test. Với `ConfigService<Env, true>` và `{ infer: true }`, TypeScript biết chính xác kiểu của từng key.

**3. Khi nào dùng `registerAs`? Inject namespace config thế nào?**

> Gợi ý: Khi muốn gom biến liên quan (database, redis, mail) thành object có cấu trúc, tách theo feature, hoặc tính toán giá trị dẫn xuất (`ssl` theo `NODE_ENV`). Đăng ký qua `load` hoặc `ConfigModule.forFeature()`. Inject bằng `@Inject(databaseConfig.KEY) db: ConfigType<typeof databaseConfig>`, kiểu được suy ra từ factory. `databaseConfig.asProvider()` truyền thẳng được vào `forRootAsync()` của module khác.

**4. Một module bên thứ ba cần secret lúc khởi tạo. Bạn truyền cấu hình vào thế nào?**

> Gợi ý: Dùng biến thể async (`forRootAsync`, `registerAsync`) với `inject: [ConfigService]` và `useFactory`. Nest chỉ gọi factory khi `ConfigService` đã sẵn sàng (env đã nạp và validate). Không dùng `register({ secret: process.env.X })`, vì biểu thức đó chạy lúc import file, có thể trước khi `.env` được đọc, và bỏ qua validation.

**5. Bạn quản lý cấu hình và secret cho dev, staging, production thế nào?**

> Gợi ý: Một image cho mọi môi trường, cấu hình đến từ biến môi trường (12-factor). Dev dùng `.env`/`.env.local` (gitignore), commit `.env.example`. Staging và production dùng `ignoreEnvFile: true`, biến do orchestrator inject, secret lấy từ secret manager (Kubernetes Secret, AWS Secrets Manager, Vault), có phân quyền và rotation. Schema validate giống nhau ở mọi nơi. Không log secret, không đặt mặc định cho secret, không nhúng secret vào image hay bundle frontend.

## Bài tập

1. Thêm `REDIS_URL` (bắt buộc ở production, tuỳ chọn khi dev) bằng `superRefine` của zod dựa trên `NODE_ENV`. Kiểm tra cả hai trường hợp.
2. Viết lại `databaseConfig` để chỉ đọc biến đã validate (gợi ý: parse một schema con trong factory), rồi dùng `databaseConfig.asProvider()` cho `TypeOrmModule.forRootAsync()` hoặc một module tự viết.
3. Viết e2e test dựng app với `ConfigModule.forRoot({ ignoreEnvFile: true, ... })` và biến môi trường giả (`vi.stubEnv`). Chứng minh app không khởi động khi thiếu `JWT_SECRET`.
4. Chuyển schema sang Joi (`validationSchema: Joi.object({...})`). So sánh thông báo lỗi và độ an toàn kiểu với bản zod.
5. Tìm mọi chỗ đọc `process.env` trong project của bạn. Chuyển hết sang `ConfigService` hoặc namespace config, trừ file schema.

## Đọc thêm

- [NestJS: Configuration](https://docs.nestjs.com/techniques/configuration)
- [Zod: Coercion và stringbool](https://zod.dev/api#coercion)
- [Standard Schema](https://standardschema.dev/)
- [The Twelve-Factor App: Config](https://12factor.net/config)
- [OWASP: Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
