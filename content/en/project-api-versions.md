## Goals

We build a small Catalog API (a product list) and then operate it the way a real team does: one Docker image runs in every environment, two API versions live side by side, each version has its own docs, and v1 is retired on a plan instead of "turn it off and wait for complaints".

Features:

- Four environments, `development`, `test`, `staging` and `production`, with a single image. `NODE_ENV=production` for every deployed environment, `APP_ENV` to tell staging from production.
- `ConfigModule` validates with zod 4 and fails fast. Staging/production secrets go through Docker secrets and live in no file in the repo.
- Per-environment differences live in config variables: log level, CORS, Swagger on/off, feature flags.
- URI versioning: `/api/v1/products` (offset pagination) and `/api/v2/products` (cursor pagination, renamed fields) share one service.
- v1 returns `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and `Link` headers, counts which clients still call v1 with a metric, and is then removed for good.
- Separate Swagger docs per version at `/docs/v1` and `/docs/v2`: off in production, behind basic auth in staging.
- CI runs `check-env`, exports `openapi-v1.json`/`openapi-v2.json`, runs `oasdiff breaking` against `main` and generates a typed client.
- E2e tests for both versions and for the deprecation headers.

The theory lives in **Environment variables and configuration**, **Configuration with ConfigModule and environment validation**, **Controllers in depth: routing, parameters, responses, file uploads** (the versioning part), **API documentation with OpenAPI (Swagger)**, **Dockerizing Node.js applications** and **CI/CD with GitHub Actions**. This lesson doesn't re-teach them; it combines them into one workflow.

## Architecture

```text
catalog-api/
  Dockerfile
  compose.yaml, compose.override.yaml, compose.staging.yaml, compose.prod.yaml
  .env.example, .env.test         # committed: fake values only
  .env, .env.local                # NOT committed
  openapi/openapi-v1.json, openapi/openapi-v2.json   # committed: CI compares against main
  src/
    main.ts, app.module.ts
    app.setup.ts                  # logger, prefix, versioning, CORS, pipes: shared by main and e2e
    swagger.ts                    # builds one document per version
    config/env.schema.ts, config/validate-env.ts
    common/api-key.guard.ts
    health/                       # VERSION_NEUTRAL: /api/health
    products/core/                # ProductsService: knows nothing about versions
    products/v1/                  # module, controller, DTOs, deprecation interceptor
    products/v2/                  # module, controller, DTOs
    scripts/check-env.ts, scripts/export-openapi.ts
  test/products.e2e-spec.ts
```

The environment matrix:

| | development | test | staging | production |
|---|---|---|---|---|
| Runs with | `npm run start:dev` | Jest (`npm run test:e2e`) | image + `compose.staging.yaml` | image + `compose.prod.yaml` |
| `NODE_ENV` / `APP_ENV` | `development` / `development` | `test` / `test` | `production` / `staging` | `production` / `production` |
| Config source | `.env.local` then `.env` | `.env.test` | compose variables + Docker secrets | same as staging |
| `LOG_LEVEL` | `debug` | `warn` | `log` | `log` |
| CORS | `http://localhost:5173` | none | `https://staging.shop.example.com` | `https://shop.example.com` |
| Swagger | on, no password | off | on, basic auth | off |
| `FEATURE_V2_SEARCH` | on | on | on | off |

The two API versions:

| | v1 | v2 |
|---|---|---|
| Pagination | `?page=&pageSize=` → `{ data, page, pageSize, total }` | `?cursor=&limit=` → `{ items, nextCursor }` |
| Price, stock | `price: 199000`, `qty` | `price: { amount: 199000, currency: "VND" }`, `stockQuantity` |
| Status | deprecated since 2026-12-01, sunset 2027-06-30 | current |
| Docs | `/docs/v1`, every operation marked `deprecated` | `/docs/v2` |

Design decisions:

- **`NODE_ENV=production` for staging too.** Libraries and tools (Express, `npm ci`, many SDKs) read `NODE_ENV` to pick their behavior; a staging that behaves differently from production is no longer a trustworthy rehearsal. `APP_ENV` is used only in the schema and as a log label; code doesn't sprinkle `if (APP_ENV === 'staging')` around but reads specific variables such as `SWAGGER_ENABLED`.
- **URI versioning**, because the version is visible in logs, cache keys, curl and Swagger. Header versioning gives cleaner URLs but is harder to debug, and caches must `Vary` on the right header.
- **A version belongs to the HTTP contract, not to the domain.** Each version has its own module, controller and DTOs, all calling `ProductsService`. The mappers `toProductV1`/`toProductV2` turn the entity into each version's shape; the service never takes a `version` parameter.
- **`defaultVersion: '2'`**: a controller without a version belongs to the current version, while the frozen v1 must say so explicitly. With URI versioning, `defaultVersion` only assigns a version to routes; it does **not** make `/api/products` (no version) work.
- **Deprecation and sunset dates live in code**, because they are a commitment to clients and are the same in every environment.
- **Simplifications:** in-memory data (swap in Prisma as in **Task manager REST API: NestJS, Prisma, PostgreSQL** without touching the controllers), API keys in an environment variable instead of a table of hashes, and the `/metrics` endpoint is not shown again (see **Logging, metrics and tracing**).

## Implementation

### Step 1: Setup and env files

```bash
npx @nestjs/cli@latest new catalog-api --package-manager npm
cd catalog-api
npm i @nestjs/config @nestjs/swagger class-validator class-transformer zod prom-client express-basic-auth
```

Enable the Swagger CLI plugin with `introspectComments` in `nest-cli.json` as in **API documentation with OpenAPI (Swagger)**. The `.env.example` file is committed:

```dotenv
# .env.example — NODE_ENV, APP_ENV, APP_VERSION are set by the runtime, not here
PORT=3000
LOG_LEVEL=debug
CORS_ORIGINS=http://localhost:5173
SWAGGER_ENABLED=true
SWAGGER_USER=
SWAGGER_PASSWORD=
FEATURE_V2_SEARCH=true
# Fake values for dev. Staging/prod use API_KEYS_FILE pointing to a Docker secret
API_KEYS=web:dev-key-web-0000000000,mobile:dev-key-mobile-000000000
```

`.env.test` is committed too, since it holds only fake values: `LOG_LEVEL=warn`, `SWAGGER_ENABLED=false`, `FEATURE_V2_SEARCH=true`, `API_KEYS=test:test-key-000000000000000000`. Run `cp .env.example .env` to get started; `.env.local` holds each person's own values. Those two files are in `.gitignore`, and `.env*` is in `.dockerignore` so nothing leaks into the image.

### Step 2: The config schema and failing fast

```ts
// src/config/env.schema.ts
import { z } from 'zod';

const API_KEYS_FORMAT = /^[\w-]+:[\w-]{20,}(,[\w-]+:[\w-]{20,})*$/;

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    APP_VERSION: z.string().default('dev'), // git SHA, set when the image is built
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['verbose', 'debug', 'log', 'warn', 'error']).default('log'),
    CORS_ORIGINS: z.string().default('').transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
    SWAGGER_ENABLED: z.stringbool().default(false),
    SWAGGER_USER: z.string().optional(),
    SWAGGER_PASSWORD: z.string().optional(),
    FEATURE_V2_SEARCH: z.stringbool().default(false),
    // "web:key1,mobile:key2" → Map<key, client name>. A secret, so no default
    API_KEYS: z
      .string()
      .regex(API_KEYS_FORMAT, 'API_KEYS must look like client:key,client:key (keys ≥ 20 chars)')
      .transform((s) => new Map(s.split(',').map((pair) => pair.split(':').reverse() as [string, string]))),
  })
  .superRefine((env, ctx) => {
    const deployed = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    if (deployed && env.NODE_ENV !== 'production') {
      ctx.addIssue({ code: 'custom', path: ['NODE_ENV'], message: `APP_ENV=${env.APP_ENV} must run with NODE_ENV=production` });
    }
    if (deployed && env.SWAGGER_ENABLED && (!env.SWAGGER_USER || (env.SWAGGER_PASSWORD ?? '').length < 16)) {
      ctx.addIssue({ code: 'custom', path: ['SWAGGER_PASSWORD'], message: 'Swagger outside dev needs SWAGGER_USER and a SWAGGER_PASSWORD of ≥ 16 chars' });
    }
  });

export type Env = z.output<typeof envSchema>;
```

**Configuration with ConfigModule and environment validation** passes the schema through `validationSchema`. Here we use the `validate` option instead, because we need a preprocessing step: Docker mounts secrets as files, so the app receives `API_KEYS_FILE=/run/secrets/api_keys` and reads the content itself.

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
  if (!result.success) throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`); // names and errors, never values
  return result.data;
}
```

```ts
// src/app.module.ts (imports omitted)
// NODE_ENV comes from the process (Jest sets "test", the Dockerfile sets "production"), never from .env
const nodeEnv = process.env.NODE_ENV ?? 'development';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: nodeEnv === 'test' ? ['.env.test'] : ['.env.local', '.env'], // the first file wins
      ignoreEnvFile: nodeEnv === 'production', // staging and prod use only variables passed in by the platform
      validate: validateEnv,
    }),
    HealthModule, ProductsV1Module, ProductsV2Module,
  ],
})
export class AppModule {}
```

### Step 3: Bootstrapping from config

Everything that depends on config lives in `configureApp`, so the e2e tests and the OpenAPI export script build the app exactly like `main.ts`.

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
    exposedHeaders: ['Deprecation', 'Sunset', 'Link'], // without this line, browser JS cannot read those headers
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
  const app = await NestFactory.create(AppModule, { bufferLogs: true }); // hold logs until the real logger is ready
  const config = configureApp(app);
  if (config.get('SWAGGER_ENABLED', { infer: true })) setupSwagger(app, config);
  app.enableShutdownHooks();
  await app.listen(config.get('PORT', { infer: true }));
}
void bootstrap();
```

`HealthController` declares `@Controller({ path: 'health', version: VERSION_NEUTRAL })` together with `@ApiExcludeController()`, and returns `{ status, env: APP_ENV, version: APP_VERSION }`. Thanks to `VERSION_NEUTRAL`, the path is `/api/health`, so the orchestrator's probes don't change when v1 is removed.

### Step 4: The shared service

```ts
// src/products/core/products.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';

export interface Product { id: number; name: string; priceAmount: number; currency: 'VND'; stockQuantity: number; createdAt: Date }

@Injectable()
export class ProductsService {
  // In-memory to keep it short. Switching to Prisma changes neither version's controller
  private readonly products: Product[] = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1, name: `Product ${i + 1}`, priceAmount: (i + 1) * 10_000, currency: 'VND',
    stockQuantity: (i * 7) % 30, createdAt: new Date(Date.UTC(2026, 0, i + 1)),
  }));

  listByOffset(page: number, pageSize: number) { // v1: needs the total row count
    const start = (page - 1) * pageSize;
    return { rows: this.products.slice(start, start + pageSize), total: this.products.length };
  }

  listByCursor(limit: number, cursor?: number, q?: string) { // v2: keyset by descending id
    const rows = this.products
      .filter((p) => (!cursor || p.id < cursor) && (!q || p.name.toLowerCase().includes(q.toLowerCase())))
      .sort((a, b) => b.id - a.id)
      .slice(0, limit + 1); // fetch one extra row to know whether there is a next page
    const items = rows.slice(0, limit);
    return { rows: items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
  }

  findOne(id: number) {
    const product = this.products.find((p) => p.id === id);
    if (!product) throw new NotFoundException(`Product ${id} does not exist`);
    return product;
  }
}
```

`ProductsCoreModule` declares and exports `ProductsService`. `ApiKeyGuard` reads the `X-API-Key` header, looks it up in the `API_KEYS` Map through `ConfigService`, throws `UnauthorizedException` when it's not found, and attaches the client name to `req.clientName` (typed as `ClientRequest = Request & { clientName?: string }`) so we know who is calling.

### Step 5: v2, the current version

DTO class names carry a version suffix so their OpenAPI schemas don't collide across versions.

```ts
// src/products/v2/dto/product-v2.dto.ts
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Product } from '../../core/products.service';

export class MoneyDto {
  /** Integer, in the currency's smallest unit @example 199000 */
  amount: number;
  currency: string;
}

export class ProductV2Dto { id: number; name: string; price: MoneyDto; stockQuantity: number; createdAt: string }

export class ProductPageV2Dto {
  items: ProductV2Dto[];
  @ApiProperty({ type: Number, nullable: true }) nextCursor: number | null; // the plugin can't infer a union with null
}

export class ListProductsV2Query {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) cursor?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number = 20;
  /** Search by name. Ignored when FEATURE_V2_SEARCH is off */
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

`ProductsV2Module` is `@Module({ imports: [ProductsCoreModule], controllers: [ProductsV2Controller] })`. One module per version, because Swagger filters documents by module, and removing v1 becomes deleting a single folder.

### Step 6: v1 with deprecation headers

The v1 DTOs follow the same pattern: `ProductV1Dto { id, name, price, qty, createdAt }`, `ProductPageV1Dto { data, page, pageSize, total }`, `ListProductsV1Query { page = 1, pageSize = 20 }` and the mapper `toProductV1` (`price: p.priceAmount`, `qty: p.stockQuantity`). The new part is an interceptor that sets the headers and counts calls:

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

const deprecatedCalls = new Counter({ name: 'api_deprecated_requests_total', help: 'Requests to a deprecated API', labelNames: ['version', 'client', 'route'] });

@Injectable()
export class V1DeprecationInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Deprecation');
  private readonly seen = new Set<string>();

  intercept(ctx: ExecutionContext, next: CallHandler) {
    const req = ctx.switchToHttp().getRequest<ClientRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    // Set the headers before the handler runs, so error responses (400, 404) carry them too
    res.setHeader('Deprecation', `@${Math.floor(V1_DEPRECATION.deprecatedAt.getTime() / 1000)}`); // RFC 9745
    res.setHeader('Sunset', V1_DEPRECATION.sunset.toUTCString()); // RFC 8594: HTTP-date
    res.setHeader('Link', `<${V1_DEPRECATION.docs}>; rel="deprecation"; type="text/html", </api/v2/products>; rel="successor-version"`);

    const client = req.clientName ?? 'anonymous';
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unknown'; // the pattern, not the real URL
    deprecatedCalls.inc({ version: '1', client, route });
    if (!this.seen.has(client)) {
      this.seen.add(client); // log once per client per process; the exact numbers live in the metric
      this.logger.warn({ msg: 'client still calls API v1', client, route, userAgent: req.header('user-agent') });
    }
    return next.handle();
  }
}
```

```ts
// src/products/v1/products-v1.controller.ts (what differs from v2; findOne returns toProductV1)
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

`ProductsV1Controller` keeps the same `@ApiTags`, `@ApiSecurity`, `@UseGuards(ApiKeyGuard)` and constructor as v2 (without `ConfigService`), and `ProductsV1Module` mirrors the v2 module.

### Step 7: Swagger per version

`@nestjs/swagger` has no option to filter by version. The approach the official docs support is **multiple documents by module**: `createDocument(app, config, { include: [ProductsV1Module] })` scans only that module's controllers, so v2 schemas don't leak into the v1 document. If a controller mixes methods of several versions (`@Version()` on methods), `include` can't split them; in that case filter `doc.paths` by the `/api/v1/` prefix after creating the document.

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
      .setDescription(v.deprecated ? `**Deprecated**, shuts down on ${V1_DEPRECATION.sunset.toUTCString()}. Use v2.` : 'The current version.')
      .addApiKey({ type: 'apiKey', in: 'header', name: 'X-API-Key' }, 'api-key')
      .build();
    const doc = SwaggerModule.createDocument(app, config, { include: [v.module] });
    if (v.deprecated) {
      // OpenAPI has no document-wide deprecated flag, so mark every operation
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
  // Swagger routes attach straight to Express and skip guards: block them with middleware, registered BEFORE setup()
  if (user && password) app.use('/docs', basicAuth({ users: { [user]: password }, challenge: true }));
  for (const [name, doc] of Object.entries(buildDocuments(app))) {
    SwaggerModule.setup(`docs/${name}`, app, doc, { customSiteTitle: `Catalog API ${name}` }); // UI /docs/v1, JSON /docs/v1-json
  }
}
```

`app.use('/docs', ...)` matches `/docs/v1`, `/docs/v1-json` and the Swagger UI static files alike, because Express matches by prefix.

### Step 8: One image, several compose files

```dockerfile
# Dockerfile
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci                      # NODE_ENV=production isn't set yet, so devDependencies get installed for the build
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
# compose.yaml — the shared part; dev adds compose.override.yaml (build: ., env_file: .env, NODE_ENV/APP_ENV=development)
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
# compose.staging.yaml — run: docker compose -f compose.yaml -f compose.staging.yaml up -d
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
    environment: API_KEYS          # taken from the deploy host's environment (set by CI or a secret manager), not in the repo
  swagger_password:
    environment: SWAGGER_PASSWORD
```

`compose.prod.yaml` looks like staging, except for `APP_ENV: production`, the production CORS origin, `SWAGGER_ENABLED: "false"`, `FEATURE_V2_SEARCH: "false"` and no `swagger_password` secret. Once you pass `-f`, Compose no longer merges `compose.override.yaml` automatically, so dev settings can't leak into staging.

### Step 9: CI: check-env, OpenAPI, oasdiff

The `check-env` script catches two kinds of mistakes before a deploy: `.env.example` drifting from the schema (a variable added without documenting it for others), and an invalid config for the target environment.

```ts
// src/scripts/check-env.ts
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { envSchema } from '../config/env.schema';
import { validateEnv } from '../config/validate-env';

const PROCESS_ONLY = ['NODE_ENV', 'APP_ENV', 'APP_VERSION']; // set by the runtime, not listed in .env.example
const readEnvFile = (path: string) => parseEnv(readFileSync(path, 'utf8')) as Record<string, string>;

const exampleKeys = Object.keys(readEnvFile('.env.example')).sort().join();
const schemaKeys = Object.keys(envSchema.shape).filter((k) => !PROCESS_ONLY.includes(k)).sort().join();
if (exampleKeys !== schemaKeys) {
  console.error(`.env.example drifted from the schema:\n  example: ${exampleKeys}\n  schema:  ${schemaKeys}`);
  process.exit(1);
}
// --runtime: validate the target environment's variables (in the deploy job); default: validate .env.test
const target = process.argv.includes('--runtime') ? process.env : { ...readEnvFile('.env.test'), NODE_ENV: 'test', APP_ENV: 'test' };
validateEnv(target); // throws → the process exits with a non-zero code
```

```ts
// src/scripts/export-openapi.ts
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { buildDocuments } from '../swagger';

void NestFactory.create(AppModule, { logger: false }).then(async (app) => {
  configureApp(app); // same prefix and versioning as main.ts, otherwise the spec paths are wrong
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
        with: { fetch-depth: 0 }               # origin/main is needed to compare specs
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci && npm run build
      - run: node dist/scripts/check-env.js
      - run: npm run test:e2e
      - run: NODE_ENV=test node dist/scripts/export-openapi.js
      - run: git diff --exit-code openapi/     # API changed but the new spec wasn't committed → fail
      - name: oasdiff breaking
        run: |
          for v in v1 v2; do
            git show origin/main:openapi/openapi-$v.json > base-$v.json || continue   # new version, not on main yet
            docker run --rm -v "$PWD:/w" tufin/oasdiff breaking /w/base-$v.json /w/openapi/openapi-$v.json --fail-on ERR
          done
      - run: npx openapi-typescript openapi/openapi-v2.json -o sdk/catalog-v2.d.ts   # typed client for the frontend
```

The specs are committed, so reviewers see contract changes right in the pull request diff. v1 is frozen, so any `oasdiff` warning on v1 is suspicious. The deploy job also runs `node dist/scripts/check-env.js --runtime` with the target environment's variables before `docker compose up`. Using the generated types with `openapi-fetch` is covered in **API documentation with OpenAPI (Swagger)**.

### Step 10: E2e tests for both versions

```ts
// test/products.e2e-spec.ts
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';

const KEY = 'test-key-000000000000000000'; // matches .env.test (Jest sets NODE_ENV=test)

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

  it('v1: offset, old fields, deprecation headers, even on errors', async () => {
    const res = await get('/api/v1/products?page=2&pageSize=10').expect(200);
    expect(res.body).toMatchObject({ page: 2, pageSize: 10, total: 25 });
    expect(res.body.data[0]).toEqual(expect.objectContaining({ id: 11, price: 110000, qty: expect.any(Number) }));
    expect(res.headers.deprecation).toBe('@1796083200');
    expect(res.headers.sunset).toBe('Wed, 30 Jun 2027 00:00:00 GMT');
    expect(res.headers.link).toContain('rel="successor-version"');
    const notFound = await get('/api/v1/products/999').expect(404);
    expect(notFound.headers.deprecation).toBeDefined();
  });

  it('v2: cursor, new fields, no deprecation headers', async () => {
    const first = await get('/api/v2/products?limit=10').expect(200);
    expect(first.body.items[0]).toEqual(expect.objectContaining({ id: 25, price: { amount: 250000, currency: 'VND' }, stockQuantity: 18 }));
    expect(first.body.items[0]).not.toHaveProperty('qty');
    expect(first.headers.deprecation).toBeUndefined();
    const second = await get(`/api/v2/products?limit=10&cursor=${first.body.nextCursor}`).expect(200);
    expect(second.body.items[0].id).toBe(15);
  });

  it('health has no version, unknown versions return 404, a missing key returns 401', async () => {
    await request(app.getHttpServer()).get('/api/health').expect(200);
    await get('/api/v3/products').expect(404);
    await request(app.getHttpServer()).get('/api/v2/products').expect(401);
  });
});
```

### Step 11: Removing v1

On sunset day, v1 doesn't vanish in one hasty commit:

1. From the deprecation date: headers on every response, a changelog entry, an email to every API key owner, a banner in the v1 docs.
2. Watch `sum by (client) (increase(api_deprecated_requests_total[7d]))`. The metric carries the client name, so contact whoever still calls v1 directly.
3. A few weeks before sunset you can run a "brownout": return `410` for v1 during a few short, announced windows to surface forgotten clients.
4. When the metric hits zero (or sunset arrives): delete `src/products/v1/`, remove `ProductsV1Module` from `AppModule` and `VERSIONS`, delete `openapi/openapi-v1.json`. Not a single line of the service or v2 changes.
5. Replace the vague `404` with a `410 Gone` that explains what to do, placed in `main.ts` before `configureApp`:

```ts
// src/main.ts (after removing v1; add import type { Response } from 'express')
app.use('/api/v1', (_req: unknown, res: Response) =>
  res.status(410).json({ statusCode: 410, message: 'API v1 was shut down on 2027-06-30, use /api/v2', docs: 'https://docs.example.com/api/migrate-v1-to-v2' }),
);
```

## Try it out

```bash
npm run start:dev

curl -si 'localhost:3000/api/v1/products?page=1&pageSize=2' -H 'X-API-Key: dev-key-web-0000000000'
# HTTP/1.1 200 OK
# Deprecation: @1796083200
# Sunset: Wed, 30 Jun 2027 00:00:00 GMT
# Link: <https://docs.example.com/api/migrate-v1-to-v2>; rel="deprecation"; type="text/html", </api/v2/products>; rel="successor-version"
# ...
# {"data":[{"id":1,"name":"Product 1","price":10000,"qty":0,"createdAt":"2026-01-01T00:00:00.000Z"},{"id":2,...}],"page":1,"pageSize":2,"total":25}

curl -si 'localhost:3000/api/v2/products?limit=2' -H 'X-API-Key: dev-key-web-0000000000'
# HTTP/1.1 200 OK          (no Deprecation, no Sunset)
# {"items":[{"id":25,"name":"Product 25","price":{"amount":250000,"currency":"VND"},"stockQuantity":18,"createdAt":"2026-01-25T00:00:00.000Z"},{"id":24,...}],"nextCursor":24}

curl -s 'localhost:3000/api/v2/products?limit=2&cursor=24' -H 'X-API-Key: dev-key-web-0000000000'
# {"items":[{"id":23,...},{"id":22,...}],"nextCursor":22}
```

Open `http://localhost:3000/docs/v1` and `http://localhost:3000/docs/v2`. In `/docs/v1`, every endpoint is struck through (how Swagger UI shows a `deprecated` operation) and the description states the sunset date. The `ProductV1Dto` schema appears only in v1; `ProductV2Dto` and `MoneyDto` only in v2.

Run the real image with the staging config:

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

# Bad config: the app stops before opening the port
docker run --rm -e NODE_ENV=development -e APP_ENV=staging -e API_KEYS='web:stg-key-web-0000000000' ghcr.io/acme/catalog-api:local
# Error: Invalid configuration:
# ✖ APP_ENV=staging must run with NODE_ENV=production
#   → at NODE_ENV
```

With `compose.prod.yaml`, `/docs/v2` returns `404` because Swagger is never set up.

## Common mistakes

- **Setting `NODE_ENV=staging`.** Libraries only recognize `production`, so staging runs in a different mode from the real thing. Keep `NODE_ENV=production` and use `APP_ENV`.
- **Sprinkling `if (APP_ENV === 'production')` across the code.** Finding out how staging differs from production then means reading the whole codebase. Each difference should be a clearly named, validated config variable.
- **Setting `NODE_ENV=production` before `npm ci` in the build stage.** devDependencies (TypeScript, the Nest CLI) aren't installed and the build breaks.
- **Letting the service know about versions** (`list(query, version)`). The logic of two contracts gets tangled, and removing v1 becomes surgery instead of deleting a folder.
- **Changing the service so v1's output changes without anyone noticing.** v1 is a frozen contract: the v1 e2e tests and `oasdiff` on `openapi-v1.json` must stay green.
- **Two DTOs both named `ProductDto` in two folders.** OpenAPI schemas are named after the class, so they overwrite each other and the generated client gets the wrong types.
- **Forgetting `exposedHeaders` in CORS.** The `Deprecation` header is still sent, but browser JS reads `null`.
- **Assuming guards run after interceptors.** Guards run first, so v1's `401` responses have no deprecation headers. If you want them there too, set the headers in a middleware.
- **Using the raw URL or the API key as a metric label.** The number of time series explodes, and secrets leak into the monitoring system. Use the route pattern and the client name.
- **Expecting `defaultVersion` to make `/api/products` work.** With URI versioning, a request without a version returns `404`.
- **Enabling Swagger in production and assuming guards protect it.** Swagger routes skip guards; turn it off entirely, or block it with middleware.
- **Removing v1 on sunset day without looking at the metric.** Your biggest client might still be calling v1.

## Extensions

1. Merge both documents into one Swagger UI with a version picker, using `explorer: true` and `swaggerOptions.urls` pointing to `/docs/v1-json` and `/docs/v2-json`.
2. Automatic brownouts: a `V1_BROWNOUT_WINDOWS` variable lists time windows, and the interceptor returns `410` during them.
3. Build a header-versioned (`X-API-Version`) variant of the same API and compare it with URI versioning: how logs, CDN cache keys, Swagger and client calls change.
4. Publish an `@acme/catalog-sdk` package from `openapi-v2.json` in CI, versioned with semver and with a changelog generated by `oasdiff changelog`.
5. Validate real responses in the e2e tests against `openapi-v2.json` with Ajv, so the spec and the behavior can't drift apart.
6. Read secrets from AWS Secrets Manager or Vault at startup with an async factory in `load`, instead of Docker secrets.

## Further reading

- [NestJS: Versioning](https://docs.nestjs.com/techniques/versioning)
- [NestJS: Configuration](https://docs.nestjs.com/techniques/configuration)
- [NestJS: OpenAPI, multiple specifications](https://docs.nestjs.com/openapi/other-features)
- [RFC 9745: The Deprecation HTTP Response Header Field](https://www.rfc-editor.org/rfc/rfc9745)
- [RFC 8594: The Sunset HTTP Header Field](https://www.rfc-editor.org/rfc/rfc8594)
- [Docker Compose: merging multiple compose files](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/)
- [Docker Compose: secrets](https://docs.docker.com/compose/how-tos/use-secrets/)
- [Zod: formatting errors](https://zod.dev/error-formatting)
- [oasdiff](https://github.com/oasdiff/oasdiff)
- [openapi-typescript](https://openapi-ts.dev/)
