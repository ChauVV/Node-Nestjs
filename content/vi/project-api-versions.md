## Mục tiêu

Ta xây một Catalog API nhỏ (danh sách sản phẩm) rồi vận hành nó theo cách một team thật làm: cùng một Docker image chạy ở mọi môi trường, hai phiên bản API sống song song, mỗi phiên bản có tài liệu riêng, và v1 được khai tử có kế hoạch thay vì "tắt rồi chờ ai kêu".

Tính năng:

- Bốn môi trường `development`, `test`, `staging`, `production` với một image duy nhất. `NODE_ENV=production` cho mọi môi trường đã deploy, `APP_ENV` để phân biệt staging với production.
- `ConfigModule` validate bằng zod 4 và fail fast. Secret ở staging/production đi qua Docker secret, không nằm trong file nào của repo.
- Khác biệt theo môi trường nằm trong biến cấu hình: log level, CORS, Swagger bật/tắt, feature flag.
- URI versioning: `/api/v1/products` (phân trang offset) và `/api/v2/products` (phân trang cursor, đổi tên field) dùng chung một service.
- v1 trả header `Deprecation` (RFC 9745), `Sunset` (RFC 8594) và `Link`, đếm client nào còn gọi v1 bằng metric, rồi gỡ hẳn v1.
- Swagger riêng cho từng version tại `/docs/v1` và `/docs/v2`: tắt ở production, có basic auth ở staging.
- CI chạy `check-env`, xuất `openapi-v1.json`/`openapi-v2.json`, chạy `oasdiff breaking` so với `main` và sinh client có kiểu.
- E2e test cho cả hai version và cho header deprecation.

Lý thuyết nằm trong các bài **Biến môi trường và cấu hình**, **Cấu hình với ConfigModule và validate biến môi trường**, **Controller chuyên sâu: routing, tham số, response, upload file** (phần versioning), **Tài liệu API với OpenAPI (Swagger)**, **Docker hoá ứng dụng Node.js** và **CI/CD với GitHub Actions**. Bài này không giảng lại, chỉ ghép chúng thành một quy trình.

## Kiến trúc

```text
catalog-api/
  Dockerfile
  compose.yaml, compose.override.yaml, compose.staging.yaml, compose.prod.yaml
  .env.example, .env.test         # commit: chỉ chứa giá trị giả
  .env, .env.local                # KHÔNG commit
  openapi/openapi-v1.json, openapi/openapi-v2.json   # commit: CI so với main
  src/
    main.ts, app.module.ts
    app.setup.ts                  # logger, prefix, versioning, CORS, pipe: dùng chung cho main và e2e
    swagger.ts                    # dựng document theo từng version
    config/env.schema.ts, config/validate-env.ts
    common/api-key.guard.ts
    health/                       # VERSION_NEUTRAL: /api/health
    products/core/                # ProductsService: không biết gì về version
    products/v1/                  # module, controller, DTO, interceptor deprecation
    products/v2/                  # module, controller, DTO
    scripts/check-env.ts, scripts/export-openapi.ts
  test/products.e2e-spec.ts
```

Ma trận môi trường:

| | development | test | staging | production |
|---|---|---|---|---|
| Chạy bằng | `npm run start:dev` | Jest (`npm run test:e2e`) | image + `compose.staging.yaml` | image + `compose.prod.yaml` |
| `NODE_ENV` / `APP_ENV` | `development` / `development` | `test` / `test` | `production` / `staging` | `production` / `production` |
| Nguồn cấu hình | `.env.local` rồi `.env` | `.env.test` | biến của compose + Docker secret | như staging |
| `LOG_LEVEL` | `debug` | `warn` | `log` | `log` |
| CORS | `http://localhost:5173` | không có | `https://staging.shop.example.com` | `https://shop.example.com` |
| Swagger | bật, không mật khẩu | tắt | bật, basic auth | tắt |
| `FEATURE_V2_SEARCH` | bật | bật | bật | tắt |

Hai phiên bản API:

| | v1 | v2 |
|---|---|---|
| Phân trang | `?page=&pageSize=` → `{ data, page, pageSize, total }` | `?cursor=&limit=` → `{ items, nextCursor }` |
| Giá, tồn kho | `price: 199000`, `qty` | `price: { amount: 199000, currency: "VND" }`, `stockQuantity` |
| Trạng thái | deprecated từ 01/12/2026, sunset 30/06/2027 | hiện hành |
| Tài liệu | `/docs/v1`, mọi operation đánh dấu `deprecated` | `/docs/v2` |

Các quyết định thiết kế:

- **`NODE_ENV=production` cho cả staging.** Thư viện và công cụ (Express, `npm ci`, nhiều SDK) đọc `NODE_ENV` để chọn hành vi; staging chạy khác production thì không còn là bản diễn tập đáng tin. `APP_ENV` chỉ dùng trong schema và làm nhãn cho log; code không rải `if (APP_ENV === 'staging')` mà đọc các biến cụ thể như `SWAGGER_ENABLED`.
- **URI versioning**, vì version hiện rõ trong log, cache key, curl và Swagger. Header versioning cho URL gọn hơn nhưng khó debug hơn, và cache phải `Vary` đúng header.
- **Version thuộc về hợp đồng HTTP, không thuộc về domain.** Mỗi version có module, controller và DTO riêng, cùng gọi `ProductsService`. Mapper `toProductV1`/`toProductV2` chuyển entity sang hình dạng của từng version; service không bao giờ nhận tham số `version`.
- **`defaultVersion: '2'`**: controller không ghi version thuộc về phiên bản hiện hành, còn v1 đã đóng băng nên phải ghi rõ. Với URI versioning, `defaultVersion` chỉ gán version cho route, **không** làm `/api/products` (thiếu version) chạy được.
- **Ngày deprecation và sunset nằm trong code**, vì đó là cam kết với client, giống nhau ở mọi môi trường.
- **Đơn giản hoá:** dữ liệu in-memory (thay bằng Prisma như bài **REST API quản lý công việc: NestJS, Prisma, PostgreSQL** mà controller không đổi), API key nằm trong biến môi trường thay vì bảng lưu hash, endpoint `/metrics` không trình bày lại (xem bài **Logging, metrics và tracing**).

## Triển khai

### Bước 1: Khởi tạo và các file env

```bash
npx @nestjs/cli@latest new catalog-api --package-manager npm
cd catalog-api
npm i @nestjs/config @nestjs/swagger class-validator class-transformer zod prom-client express-basic-auth
```

Bật Swagger CLI plugin với `introspectComments` trong `nest-cli.json` như bài **Tài liệu API với OpenAPI (Swagger)**. File `.env.example` được commit:

```dotenv
# .env.example — NODE_ENV, APP_ENV, APP_VERSION do môi trường chạy đặt, không ghi ở đây
PORT=3000
LOG_LEVEL=debug
CORS_ORIGINS=http://localhost:5173
SWAGGER_ENABLED=true
SWAGGER_USER=
SWAGGER_PASSWORD=
FEATURE_V2_SEARCH=true
# Giá trị giả cho dev. Staging/prod dùng API_KEYS_FILE trỏ tới Docker secret
API_KEYS=web:dev-key-web-0000000000,mobile:dev-key-mobile-000000000
```

`.env.test` cũng được commit vì chỉ chứa giá trị giả: `LOG_LEVEL=warn`, `SWAGGER_ENABLED=false`, `FEATURE_V2_SEARCH=true`, `API_KEYS=test:test-key-000000000000000000`. Chạy `cp .env.example .env` để bắt đầu; `.env.local` chứa giá trị riêng của từng người. Hai file này nằm trong `.gitignore`, và `.env*` nằm trong `.dockerignore` để không lọt vào image.

### Bước 2: Schema cấu hình và fail fast

```ts
// src/config/env.schema.ts
import { z } from 'zod';

const API_KEYS_FORMAT = /^[\w-]+:[\w-]{20,}(,[\w-]+:[\w-]{20,})*$/;

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    APP_VERSION: z.string().default('dev'), // git SHA, gắn lúc build image
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['verbose', 'debug', 'log', 'warn', 'error']).default('log'),
    CORS_ORIGINS: z.string().default('').transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
    SWAGGER_ENABLED: z.stringbool().default(false),
    SWAGGER_USER: z.string().optional(),
    SWAGGER_PASSWORD: z.string().optional(),
    FEATURE_V2_SEARCH: z.stringbool().default(false),
    // "web:key1,mobile:key2" → Map<key, tên client>. Secret nên không có default
    API_KEYS: z
      .string()
      .regex(API_KEYS_FORMAT, 'API_KEYS có dạng client:key,client:key (key ≥ 20 ký tự)')
      .transform((s) => new Map(s.split(',').map((pair) => pair.split(':').reverse() as [string, string]))),
  })
  .superRefine((env, ctx) => {
    const deployed = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    if (deployed && env.NODE_ENV !== 'production') {
      ctx.addIssue({ code: 'custom', path: ['NODE_ENV'], message: `APP_ENV=${env.APP_ENV} phải chạy với NODE_ENV=production` });
    }
    if (deployed && env.SWAGGER_ENABLED && (!env.SWAGGER_USER || (env.SWAGGER_PASSWORD ?? '').length < 16)) {
      ctx.addIssue({ code: 'custom', path: ['SWAGGER_PASSWORD'], message: 'Bật Swagger ngoài dev cần SWAGGER_USER và SWAGGER_PASSWORD ≥ 16 ký tự' });
    }
  });

export type Env = z.output<typeof envSchema>;
```

Bài **Cấu hình với ConfigModule và validate biến môi trường** truyền schema qua `validationSchema`. Ở đây dùng option `validate`, vì cần một bước tiền xử lý: Docker mount secret thành file, app nhận `API_KEYS_FILE=/run/secrets/api_keys` và tự đọc nội dung.

```ts
// src/config/validate-env.ts
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { envSchema, type Env } from './env.schema';

const FILE_SECRETS = ['API_KEYS', 'SWAGGER_PASSWORD'] as const;

export function validateEnv(raw: Record<string, unknown>): Env {
  const env = { ...raw };
  for (const key of FILE_SECRETS) {
    const file = raw[`${key}_FILE`];
    if (typeof file === 'string') env[key] = readFileSync(file, 'utf8').trim(); // Docker/Kubernetes secret
  }
  const result = envSchema.safeParse(env);
  if (!result.success) throw new Error(`Cấu hình không hợp lệ:\n${z.prettifyError(result.error)}`); // tên biến và lỗi, không in giá trị
  return result.data;
}
```

```ts
// src/app.module.ts (bỏ qua các dòng import)
// NODE_ENV do process đặt (Jest tự đặt "test", Dockerfile đặt "production"), không đọc từ .env
const nodeEnv = process.env.NODE_ENV ?? 'development';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: nodeEnv === 'test' ? ['.env.test'] : ['.env.local', '.env'], // file đứng trước thắng
      ignoreEnvFile: nodeEnv === 'production', // staging và prod chỉ dùng biến do platform truyền vào
      validate: validateEnv,
    }),
    HealthModule, ProductsV1Module, ProductsV2Module,
  ],
})
export class AppModule {}
```

### Bước 3: Bootstrap theo cấu hình

Mọi thứ phụ thuộc cấu hình nằm trong `configureApp`, để e2e test và script xuất OpenAPI dựng app giống hệt `main.ts`.

```ts
// src/app.setup.ts
import { ConsoleLogger, INestApplication, LogLevel, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from './config/env.schema';

const LEVELS: LogLevel[] = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'];

export function configureApp(app: INestApplication) {
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  const logLevels = LEVELS.slice(LEVELS.indexOf(config.get('LOG_LEVEL', { infer: true }))); // "warn" → warn, error, fatal
  app.useLogger(new ConsoleLogger({ logLevels, json: config.get('NODE_ENV', { infer: true }) === 'production' }));
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '2' });
  app.enableCors({
    origin: config.get('CORS_ORIGINS', { infer: true }),
    exposedHeaders: ['Deprecation', 'Sunset', 'Link'], // thiếu dòng này, JS trên trình duyệt không đọc được các header đó
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  return config;
}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { setupSwagger } from './swagger';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true }); // giữ log tới khi logger thật sẵn sàng
  const config = configureApp(app);
  if (config.get('SWAGGER_ENABLED', { infer: true })) setupSwagger(app, config);
  app.enableShutdownHooks();
  await app.listen(config.get('PORT', { infer: true }));
}
void bootstrap();
```

`HealthController` khai báo `@Controller({ path: 'health', version: VERSION_NEUTRAL })` cùng `@ApiExcludeController()`, và trả `{ status, env: APP_ENV, version: APP_VERSION }`. Nhờ `VERSION_NEUTRAL`, đường dẫn là `/api/health`, nên probe của orchestrator không phải đổi khi gỡ v1.

### Bước 4: Service dùng chung

```ts
// src/products/core/products.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';

export interface Product { id: number; name: string; priceAmount: number; currency: 'VND'; stockQuantity: number; createdAt: Date }

@Injectable()
export class ProductsService {
  // In-memory cho gọn. Đổi sang Prisma thì controller của cả hai version không phải sửa
  private readonly products: Product[] = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1, name: `Sản phẩm ${i + 1}`, priceAmount: (i + 1) * 10_000, currency: 'VND',
    stockQuantity: (i * 7) % 30, createdAt: new Date(Date.UTC(2026, 0, i + 1)),
  }));

  listByOffset(page: number, pageSize: number) { // v1: cần tổng số dòng
    const start = (page - 1) * pageSize;
    return { rows: this.products.slice(start, start + pageSize), total: this.products.length };
  }

  listByCursor(limit: number, cursor?: number, q?: string) { // v2: keyset theo id giảm dần
    const rows = this.products
      .filter((p) => (!cursor || p.id < cursor) && (!q || p.name.toLowerCase().includes(q.toLowerCase())))
      .sort((a, b) => b.id - a.id)
      .slice(0, limit + 1); // lấy dư một dòng để biết còn trang sau
    const items = rows.slice(0, limit);
    return { rows: items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
  }

  findOne(id: number) {
    const product = this.products.find((p) => p.id === id);
    if (!product) throw new NotFoundException(`Product ${id} không tồn tại`);
    return product;
  }
}
```

`ProductsCoreModule` khai báo và export `ProductsService`. `ApiKeyGuard` đọc header `X-API-Key`, tra trong Map `API_KEYS` qua `ConfigService`, ném `UnauthorizedException` nếu không thấy, và gắn tên client vào `req.clientName` (kiểu `ClientRequest = Request & { clientName?: string }`) để biết ai đang gọi.

### Bước 5: v2, phiên bản hiện hành

Tên class DTO có hậu tố version để schema trong OpenAPI không trùng nhau giữa hai version.

```ts
// src/products/v2/dto/product-v2.dto.ts
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Product } from '../../core/products.service';

export class MoneyDto {
  /** Số nguyên, theo đơn vị nhỏ nhất của tiền tệ @example 199000 */
  amount: number;
  currency: string;
}

export class ProductV2Dto { id: number; name: string; price: MoneyDto; stockQuantity: number; createdAt: string }

export class ProductPageV2Dto {
  items: ProductV2Dto[];
  @ApiProperty({ type: Number, nullable: true }) nextCursor: number | null; // plugin không suy ra union với null
}

export class ListProductsV2Query {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) cursor?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 20;
  /** Tìm theo tên. Bị bỏ qua khi FEATURE_V2_SEARCH tắt */
  @IsOptional() @IsString() @MaxLength(100) q?: string;
}

export const toProductV2 = (p: Product): ProductV2Dto => ({
  id: p.id, name: p.name, price: { amount: p.priceAmount, currency: p.currency },
  stockQuantity: p.stockQuantity, createdAt: p.createdAt.toISOString(),
});
```

```ts
// src/products/v2/products-v2.controller.ts
import { Controller, Get, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../../common/api-key.guard';
import type { Env } from '../../config/env.schema';
import { ProductsService } from '../core/products.service';
import { ListProductsV2Query, ProductPageV2Dto, ProductV2Dto, toProductV2 } from './dto/product-v2.dto';

@ApiTags('products')
@ApiSecurity('api-key')
@UseGuards(ApiKeyGuard)
@Controller({ path: 'products', version: '2' })
export class ProductsV2Controller {
  constructor(private readonly products: ProductsService, private readonly config: ConfigService<Env, true>) {}

  @Get()
  list(@Query() q: ListProductsV2Query): ProductPageV2Dto {
    const search = this.config.get('FEATURE_V2_SEARCH', { infer: true }) ? q.q : undefined; // feature flag
    const { rows, nextCursor } = this.products.listByCursor(q.limit, q.cursor, search);
    return { items: rows.map(toProductV2), nextCursor };
  }

  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number): ProductV2Dto {
    return toProductV2(this.products.findOne(id));
  }
}
```

`ProductsV2Module` là `@Module({ imports: [ProductsCoreModule], controllers: [ProductsV2Controller] })`. Mỗi version một module, vì Swagger lọc document theo module, và gỡ v1 chỉ còn là xoá một thư mục.

### Bước 6: v1 với header deprecation

DTO của v1 theo đúng khuôn trên: `ProductV1Dto { id, name, price, qty, createdAt }`, `ProductPageV1Dto { data, page, pageSize, total }`, `ListProductsV1Query { page = 1, pageSize = 20 }` và mapper `toProductV1` (`price: p.priceAmount`, `qty: p.stockQuantity`). Phần mới là interceptor gắn header và đếm lượt gọi:

```ts
// src/products/v1/v1-deprecation.interceptor.ts
import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { Counter } from 'prom-client';
import type { ClientRequest } from '../../common/api-key.guard';

export const V1_DEPRECATION = {
  deprecatedAt: new Date('2026-12-01T00:00:00Z'),
  sunset: new Date('2027-06-30T00:00:00Z'),
  docs: 'https://docs.example.com/api/migrate-v1-to-v2',
};

const deprecatedCalls = new Counter({ name: 'api_deprecated_requests_total', help: 'Request vào API đã deprecated', labelNames: ['version', 'client', 'route'] });

@Injectable()
export class V1DeprecationInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Deprecation');
  private readonly seen = new Set<string>();

  intercept(ctx: ExecutionContext, next: CallHandler) {
    const req = ctx.switchToHttp().getRequest<ClientRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    // Đặt header trước khi handler chạy, nên response lỗi (400, 404) cũng mang header
    res.setHeader('Deprecation', `@${Math.floor(V1_DEPRECATION.deprecatedAt.getTime() / 1000)}`); // RFC 9745
    res.setHeader('Sunset', V1_DEPRECATION.sunset.toUTCString()); // RFC 8594: HTTP-date
    res.setHeader('Link', `<${V1_DEPRECATION.docs}>; rel="deprecation"; type="text/html", </api/v2/products>; rel="successor-version"`);

    const client = req.clientName ?? 'anonymous';
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unknown'; // pattern, không phải URL thật
    deprecatedCalls.inc({ version: '1', client, route });
    if (!this.seen.has(client)) {
      this.seen.add(client); // log một lần mỗi client trong process; con số chính xác nằm ở metric
      this.logger.warn({ msg: 'client vẫn gọi API v1', client, route, userAgent: req.header('user-agent') });
    }
    return next.handle();
  }
}
```

```ts
// src/products/v1/products-v1.controller.ts (phần khác với v2; findOne trả toProductV1)
@UseInterceptors(V1DeprecationInterceptor)
@Controller({ path: 'products', version: '1' })
export class ProductsV1Controller {
  @Get()
  list(@Query() q: ListProductsV1Query): ProductPageV1Dto {
    const { rows, total } = this.products.listByOffset(q.page, q.pageSize);
    return { data: rows.map(toProductV1), page: q.page, pageSize: q.pageSize, total };
  }
}
```

`ProductsV1Controller` giữ nguyên `@ApiTags`, `@ApiSecurity`, `@UseGuards(ApiKeyGuard)` và constructor như v2 (không cần `ConfigService`), còn `ProductsV1Module` giống module của v2.

### Bước 7: Swagger theo từng version

`@nestjs/swagger` không có option lọc theo version. Cách tài liệu chính thức hỗ trợ là **nhiều document theo module**: `createDocument(app, config, { include: [ProductsV1Module] })` chỉ quét controller của module đó, nên schema của v2 không lọt vào document v1. Nếu một controller trộn method của nhiều version (`@Version()` trên method), `include` không tách được; khi đó lọc `doc.paths` theo tiền tố `/api/v1/` sau khi tạo document.

```ts
// src/swagger.ts
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import basicAuth from 'express-basic-auth';
import type { Env } from './config/env.schema';
import { ProductsV1Module } from './products/v1/products-v1.module';
import { V1_DEPRECATION } from './products/v1/v1-deprecation.interceptor';
import { ProductsV2Module } from './products/v2/products-v2.module';

const VERSIONS = [
  { name: 'v1', module: ProductsV1Module, deprecated: true },
  { name: 'v2', module: ProductsV2Module, deprecated: false },
];

export function buildDocuments(app: INestApplication): Record<string, OpenAPIObject> {
  const docs: Record<string, OpenAPIObject> = {};
  for (const v of VERSIONS) {
    const config = new DocumentBuilder()
      .setTitle(`Catalog API ${v.name}`)
      .setVersion(v.name)
      .setDescription(v.deprecated ? `**Deprecated**, ngừng hoạt động lúc ${V1_DEPRECATION.sunset.toUTCString()}. Dùng v2.` : 'Phiên bản hiện hành.')
      .addApiKey({ type: 'apiKey', in: 'header', name: 'X-API-Key' }, 'api-key')
      .build();
    const doc = SwaggerModule.createDocument(app, config, { include: [v.module] });
    if (v.deprecated) {
      // OpenAPI không có cờ deprecated cho cả document, nên đánh dấu từng operation
      for (const item of Object.values(doc.paths)) {
        for (const op of [item.get, item.post, item.put, item.patch, item.delete]) if (op) op.deprecated = true;
      }
    }
    docs[v.name] = doc;
  }
  return docs;
}

export function setupSwagger(app: INestApplication, config: ConfigService<Env, true>) {
  const user = config.get('SWAGGER_USER', { infer: true });
  const password = config.get('SWAGGER_PASSWORD', { infer: true });
  // Route của Swagger gắn thẳng vào Express, không đi qua guard: chặn bằng middleware, đăng ký TRƯỚC setup()
  if (user && password) app.use('/docs', basicAuth({ users: { [user]: password }, challenge: true }));
  for (const [name, doc] of Object.entries(buildDocuments(app))) {
    SwaggerModule.setup(`docs/${name}`, app, doc, { customSiteTitle: `Catalog API ${name}` }); // UI /docs/v1, JSON /docs/v1-json
  }
}
```

`app.use('/docs', ...)` khớp cả `/docs/v1`, `/docs/v1-json` và file tĩnh của Swagger UI, vì Express so khớp theo tiền tố.

### Bước 8: Một image, nhiều file compose

```dockerfile
# Dockerfile
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci                      # chưa đặt NODE_ENV=production, nên vẫn cài devDependencies để build
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ARG APP_VERSION=dev
ENV NODE_ENV=production APP_VERSION=$APP_VERSION
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/main.js"]
```

```yaml
# compose.yaml — phần chung; dev thêm compose.override.yaml (build: ., env_file: .env, NODE_ENV/APP_ENV=development)
services:
  api:
    image: ghcr.io/acme/catalog-api:${IMAGE_TAG:-local}
    ports:
      - "3000:3000"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 10s
```

```yaml
# compose.staging.yaml — chạy: docker compose -f compose.yaml -f compose.staging.yaml up -d
services:
  api:
    environment:
      APP_ENV: staging
      LOG_LEVEL: log
      CORS_ORIGINS: https://staging.shop.example.com
      SWAGGER_ENABLED: "true"
      SWAGGER_USER: team
      SWAGGER_PASSWORD_FILE: /run/secrets/swagger_password
      FEATURE_V2_SEARCH: "true"
      API_KEYS_FILE: /run/secrets/api_keys
    secrets: [api_keys, swagger_password]

secrets:
  api_keys:
    environment: API_KEYS          # lấy từ biến của máy deploy (CI hoặc secret manager đặt), không nằm trong repo
  swagger_password:
    environment: SWAGGER_PASSWORD
```

`compose.prod.yaml` giống staging, chỉ khác `APP_ENV: production`, CORS của production, `SWAGGER_ENABLED: "false"`, `FEATURE_V2_SEARCH: "false"` và không có secret `swagger_password`. Khi đã truyền `-f`, Compose không tự gộp `compose.override.yaml` nữa, nên cấu hình dev không lọt sang staging.

### Bước 9: CI: check-env, OpenAPI, oasdiff

Script `check-env` bắt hai loại lỗi trước khi deploy: `.env.example` lệch khỏi schema (thêm biến mà quên ghi lại cho người khác), và cấu hình của môi trường đích không hợp lệ.

```ts
// src/scripts/check-env.ts
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { envSchema } from '../config/env.schema';
import { validateEnv } from '../config/validate-env';

const PROCESS_ONLY = ['NODE_ENV', 'APP_ENV', 'APP_VERSION']; // do runtime đặt, không có trong .env.example
const readEnvFile = (path: string) => parseEnv(readFileSync(path, 'utf8')) as Record<string, string>;

const exampleKeys = Object.keys(readEnvFile('.env.example')).sort().join();
const schemaKeys = Object.keys(envSchema.shape).filter((k) => !PROCESS_ONLY.includes(k)).sort().join();
if (exampleKeys !== schemaKeys) {
  console.error(`.env.example lệch khỏi schema:\n  example: ${exampleKeys}\n  schema:  ${schemaKeys}`);
  process.exit(1);
}
// --runtime: validate biến của môi trường đích (trong job deploy); mặc định: validate .env.test
const target = process.argv.includes('--runtime') ? process.env : { ...readEnvFile('.env.test'), NODE_ENV: 'test', APP_ENV: 'test' };
validateEnv(target); // ném lỗi → process thoát với mã khác 0
```

```ts
// src/scripts/export-openapi.ts
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { buildDocuments } from '../swagger';

void NestFactory.create(AppModule, { logger: false }).then(async (app) => {
  configureApp(app); // cùng prefix và versioning với main.ts, nếu không path trong spec sẽ sai
  for (const [name, doc] of Object.entries(buildDocuments(app))) {
    writeFileSync(`openapi/openapi-${name}.json`, JSON.stringify(doc, null, 2) + '\n');
  }
  await app.close();
});
```

```yaml
# .github/workflows/ci.yml
name: ci
on: [pull_request]
jobs:
  api:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }               # cần origin/main để so spec
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci && npm run build
      - run: node dist/scripts/check-env.js
      - run: npm run test:e2e
      - run: NODE_ENV=test node dist/scripts/export-openapi.js
      - run: git diff --exit-code openapi/     # đổi API mà quên commit spec mới → fail
      - name: oasdiff breaking
        run: |
          for v in v1 v2; do
            git show origin/main:openapi/openapi-$v.json > base-$v.json || continue   # version mới, main chưa có
            docker run --rm -v "$PWD:/w" tufin/oasdiff breaking /w/base-$v.json /w/openapi/openapi-$v.json --fail-on ERR
          done
      - run: npx openapi-typescript openapi/openapi-v2.json -o sdk/catalog-v2.d.ts   # client có kiểu cho frontend
```

Spec được commit, nên reviewer thấy thay đổi hợp đồng ngay trong diff của pull request. v1 đã đóng băng, nên mọi cảnh báo của `oasdiff` trên v1 đều đáng nghi. Job deploy chạy thêm `node dist/scripts/check-env.js --runtime` với biến của môi trường đích trước khi `docker compose up`. Cách dùng file type sinh ra với `openapi-fetch` đã có trong bài **Tài liệu API với OpenAPI (Swagger)**.

### Bước 10: E2e test cho hai version

```ts
// test/products.e2e-spec.ts
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

const KEY = 'test-key-000000000000000000'; // khớp .env.test (Jest tự đặt NODE_ENV=test)

describe('Products v1/v2 (e2e)', () => {
  let app: INestApplication;
  const get = (url: string) => request(app.getHttpServer()).get(url).set('X-API-Key', KEY);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });
  afterAll(() => app.close());

  it('v1: offset, field cũ, header deprecation, kể cả khi lỗi', async () => {
    const res = await get('/api/v1/products?page=2&pageSize=10').expect(200);
    expect(res.body).toMatchObject({ page: 2, pageSize: 10, total: 25 });
    expect(res.body.data[0]).toEqual(expect.objectContaining({ id: 11, price: 110000, qty: expect.any(Number) }));
    expect(res.headers.deprecation).toBe('@1796083200');
    expect(res.headers.sunset).toBe('Wed, 30 Jun 2027 00:00:00 GMT');
    expect(res.headers.link).toContain('rel="successor-version"');
    const notFound = await get('/api/v1/products/999').expect(404);
    expect(notFound.headers.deprecation).toBeDefined();
  });

  it('v2: cursor, field mới, không có header deprecation', async () => {
    const first = await get('/api/v2/products?limit=10').expect(200);
    expect(first.body.items[0]).toEqual(expect.objectContaining({ id: 25, price: { amount: 250000, currency: 'VND' }, stockQuantity: 18 }));
    expect(first.body.items[0]).not.toHaveProperty('qty');
    expect(first.headers.deprecation).toBeUndefined();
    const second = await get(`/api/v2/products?limit=10&cursor=${first.body.nextCursor}`).expect(200);
    expect(second.body.items[0].id).toBe(15);
  });

  it('health không có version, version lạ trả 404, thiếu key trả 401', async () => {
    await request(app.getHttpServer()).get('/api/health').expect(200);
    await get('/api/v3/products').expect(404);
    await request(app.getHttpServer()).get('/api/v2/products').expect(401);
  });
});
```

### Bước 11: Gỡ v1

Đến ngày sunset, v1 không biến mất trong một commit vội:

1. Từ ngày deprecation: header trên mọi response, changelog, email cho chủ các API key, banner trong tài liệu v1.
2. Theo dõi `sum by (client) (increase(api_deprecated_requests_total[7d]))`. Metric có tên client, nên liên hệ thẳng client nào còn gọi.
3. Vài tuần trước sunset có thể làm "brownout": trả `410` cho v1 trong vài khung giờ ngắn đã báo trước, để lộ ra client bị bỏ sót.
4. Khi metric về 0 (hoặc tới sunset): xoá `src/products/v1/`, bỏ `ProductsV1Module` khỏi `AppModule` và `VERSIONS`, xoá `openapi/openapi-v1.json`. Service và v2 không đổi một dòng.
5. Thay `404` mơ hồ bằng `410 Gone` có hướng dẫn, đặt trong `main.ts` trước `configureApp`:

```ts
// src/main.ts (sau khi gỡ v1; thêm import type { Response } from 'express')
app.use('/api/v1', (_req: unknown, res: Response) =>
  res.status(410).json({ statusCode: 410, message: 'API v1 đã ngừng từ 30/06/2027, hãy dùng /api/v2', docs: 'https://docs.example.com/api/migrate-v1-to-v2' }),
);
```

## Chạy thử

```bash
npm run start:dev

curl -si 'localhost:3000/api/v1/products?page=1&pageSize=2' -H 'X-API-Key: dev-key-web-0000000000'
# HTTP/1.1 200 OK
# Deprecation: @1796083200
# Sunset: Wed, 30 Jun 2027 00:00:00 GMT
# Link: <https://docs.example.com/api/migrate-v1-to-v2>; rel="deprecation"; type="text/html", </api/v2/products>; rel="successor-version"
# ...
# {"data":[{"id":1,"name":"Sản phẩm 1","price":10000,"qty":0,"createdAt":"2026-01-01T00:00:00.000Z"},{"id":2,...}],"page":1,"pageSize":2,"total":25}

curl -si 'localhost:3000/api/v2/products?limit=2' -H 'X-API-Key: dev-key-web-0000000000'
# HTTP/1.1 200 OK          (không có Deprecation, Sunset)
# {"items":[{"id":25,"name":"Sản phẩm 25","price":{"amount":250000,"currency":"VND"},"stockQuantity":18,"createdAt":"2026-01-25T00:00:00.000Z"},{"id":24,...}],"nextCursor":24}

curl -s 'localhost:3000/api/v2/products?limit=2&cursor=24' -H 'X-API-Key: dev-key-web-0000000000'
# {"items":[{"id":23,...},{"id":22,...}],"nextCursor":22}
```

Mở `http://localhost:3000/docs/v1` và `http://localhost:3000/docs/v2`. Ở `/docs/v1`, mọi endpoint bị gạch ngang (cách Swagger UI hiển thị operation `deprecated`) và phần mô tả ghi ngày sunset. Schema `ProductV1Dto` chỉ có ở v1; `ProductV2Dto` và `MoneyDto` chỉ có ở v2.

Chạy image thật với cấu hình staging:

```bash
docker build -t ghcr.io/acme/catalog-api:local --build-arg APP_VERSION=$(git rev-parse --short HEAD) .
export API_KEYS='web:stg-key-web-0000000000' SWAGGER_PASSWORD='a-long-staging-password'
docker compose -f compose.yaml -f compose.staging.yaml up -d

curl -s localhost:3000/api/health
# {"status":"ok","env":"staging","version":"3f2a9c1"}
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/docs/v2
# 401
curl -s -u team:a-long-staging-password localhost:3000/docs/v2-json | jq -r .info.title
# Catalog API v2

# Cấu hình sai: app dừng trước khi mở cổng
docker run --rm -e NODE_ENV=development -e APP_ENV=staging -e API_KEYS='web:stg-key-web-0000000000' ghcr.io/acme/catalog-api:local
# Error: Cấu hình không hợp lệ:
# ✖ APP_ENV=staging phải chạy với NODE_ENV=production
#   → at NODE_ENV
```

Với `compose.prod.yaml`, `/docs/v2` trả `404` vì Swagger không được dựng.

## Lỗi thường gặp

- **Đặt `NODE_ENV=staging`.** Thư viện chỉ nhận ra `production`, nên staging chạy ở chế độ khác bản thật. Giữ `NODE_ENV=production` và dùng `APP_ENV`.
- **Rải `if (APP_ENV === 'production')` khắp code.** Muốn biết staging khác production ở đâu thì phải đọc cả codebase. Mỗi khác biệt nên là một biến cấu hình có tên rõ ràng và được validate.
- **Đặt `NODE_ENV=production` trước `npm ci` trong stage build.** devDependencies (TypeScript, Nest CLI) không được cài và build hỏng.
- **Để service biết về version** (`list(query, version)`). Logic của hai hợp đồng trộn vào nhau, và gỡ v1 trở thành phẫu thuật thay vì xoá một thư mục.
- **Sửa service làm output của v1 đổi mà không ai biết.** v1 là hợp đồng đã đóng băng: e2e test của v1 và `oasdiff` trên `openapi-v1.json` phải tiếp tục xanh.
- **Hai DTO cùng tên `ProductDto` ở hai thư mục.** Schema trong OpenAPI đặt theo tên class nên chúng đè lên nhau, và client sinh ra có kiểu sai.
- **Quên `exposedHeaders` trong CORS.** Header `Deprecation` vẫn được gửi, nhưng code JS trên trình duyệt đọc ra `null`.
- **Nghĩ rằng guard chạy sau interceptor.** Guard chạy trước, nên response `401` của v1 không có header deprecation. Muốn có cả ở đó thì đặt header trong middleware.
- **Dùng URL thật hoặc API key làm nhãn metric.** Số chuỗi thời gian bùng nổ, và secret lọt vào hệ thống monitoring. Dùng route pattern và tên client.
- **Mong `defaultVersion` làm `/api/products` chạy.** Với URI versioning, request không có version trả `404`.
- **Bật Swagger ở production và nghĩ guard sẽ bảo vệ nó.** Route của Swagger không đi qua guard; tắt hẳn, hoặc chặn bằng middleware.
- **Gỡ v1 đúng ngày sunset mà không nhìn metric.** Client lớn nhất của bạn có thể vẫn đang gọi v1.

## Mở rộng

1. Gộp hai document vào một Swagger UI có menu chọn version, bằng `explorer: true` và `swaggerOptions.urls` trỏ tới `/docs/v1-json`, `/docs/v2-json`.
2. Brownout tự động: biến `V1_BROWNOUT_WINDOWS` liệt kê các khung giờ, interceptor trả `410` trong các khung đó.
3. Dựng thử bản header versioning (`X-API-Version`) của cùng API và so sánh với URI versioning: log, cache key của CDN, Swagger và cách client gọi thay đổi thế nào.
4. Publish package `@acme/catalog-sdk` từ `openapi-v2.json` trong CI, đánh version theo semver, changelog sinh bằng `oasdiff changelog`.
5. Kiểm tra response thật trong e2e test theo `openapi-v2.json` bằng Ajv, để spec và hành vi không thể lệch nhau.
6. Đọc secret từ AWS Secrets Manager hoặc Vault lúc khởi động bằng factory async trong `load`, thay cho Docker secret.

## Đọc thêm

- [NestJS: Versioning](https://docs.nestjs.com/techniques/versioning)
- [NestJS: Configuration](https://docs.nestjs.com/techniques/configuration)
- [NestJS: OpenAPI, multiple specifications](https://docs.nestjs.com/openapi/other-features)
- [RFC 9745: The Deprecation HTTP Response Header Field](https://www.rfc-editor.org/rfc/rfc9745)
- [RFC 8594: The Sunset HTTP Header Field](https://www.rfc-editor.org/rfc/rfc8594)
- [Docker Compose: merge nhiều file compose](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/)
- [Docker Compose: secrets](https://docs.docker.com/compose/how-tos/use-secrets/)
- [Zod: định dạng lỗi](https://zod.dev/error-formatting)
- [oasdiff](https://github.com/oasdiff/oasdiff)
- [openapi-typescript](https://openapi-ts.dev/)
