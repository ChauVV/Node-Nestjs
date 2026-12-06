## Mục tiêu

Đây là dự án tổng hợp cuối cùng của khóa Dự án thực tế: ta áp dụng gần như toàn bộ khóa **Chuyên sâu: SaaS, sự kiện và AI** vào một sản phẩm thật, một SaaS quản lý kho và bán hàng (POS) cho nhiều cửa hàng. Mỗi cửa hàng là một **tenant**, có sản phẩm, kho, tồn kho và đơn bán riêng. Hai tenant dùng chung một database nhưng không bao giờ được thấy dữ liệu của nhau.

Phần 1 dựng nền móng:

- Monorepo Nx gồm `apps/api` (NestJS), `apps/web` (Next.js, chỉ phần gọi API), `libs/contracts` (Zod schema + oRPC contract dùng chung FE/BE) và `libs/db` (schema Drizzle + migration).
- Data model: tenant, thành viên có vai trò, sản phẩm, kho, tồn kho, đơn hàng, và sổ cái biến động kho `stock_movements`.
- PostgreSQL Row-Level Security theo tenant: app chạy bằng role không phải owner, tenant lấy từ JWT và được đặt bằng `set_config` trong transaction của từng request.
- oRPC procedure cho sản phẩm và đặt hàng. Đặt hàng trừ kho an toàn khi nhiều quầy bán cùng lúc, có idempotency key.
- Vitest + Testcontainers chạy trên Postgres thật, gồm test rò rỉ dữ liệu giữa tenant và test bán vượt tồn kho khi chạy đồng thời.

Phần 2 (bài **SaaS kho/POS (phần 2): Kafka, job nền, AI agent, deploy**) thêm outbox, Kafka, job nền, AI agent và triển khai lên production.

Lý thuyết nằm ở các bài **Thiết kế schema PostgreSQL: chuẩn hoá, constraint, JSONB**, **PostgreSQL nâng cao: query plan, thiết kế index, lock**, **Drizzle ORM: schema bằng TypeScript, query và migration**, **Row-Level Security trong PostgreSQL**, **Kiến trúc SaaS multi-tenant**, **RPC type-safe với tRPC và oRPC** và **Monorepo với Nx: chia sẻ code giữa Next.js và NestJS**. Bài này không giảng lại, mà tập trung vào chỗ các mảnh ghép khớp với nhau và những chỗ người review phải soi kỹ khi code do AI viết.

## Kiến trúc

```text
apps/web (Next.js) ──oRPC client (OpenAPILink)──┐
curl / app khác ──────── REST + OpenAPI ─────────┤
                                                 ▼
apps/api (NestJS 12)
  TenantAuthGuard: verify JWT → req.tenant = { tenantId, userId, role }
  @Implement(contract.*) → handler → withTenant(ctx, tx => ...)
                                        │ BEGIN
                                        │ set_config('app.tenant_id', ..., true)
                                        │ query (RLS tự lọc theo tenant)
                                        │ COMMIT
                                        ▼
PostgreSQL 17: role app_user (NOBYPASSRLS, không sở hữu bảng)
               role app_owner (sở hữu bảng, chạy migration)

libs/contracts ── import bởi cả api lẫn web: Zod schema + oRPC contract
libs/db ───────── Drizzle schema, policy RLS, migration, withTenant()
```

Cấu trúc thư mục chính:

```text
pos/
  docker-compose.yml, drizzle.config.ts
  apps/api/src/      main.ts, app.module.ts, orpc.ts, auth/, db/, products/, orders/, test/
  apps/web/src/lib/  api.ts
  libs/contracts/    src/index.ts: Zod schema + oRPC contract
  libs/db/           src/schema.ts, src/client.ts, sql/roles.sql, migrations/ (commit vào git)
```

Data model:

| Bảng | Cột chính | Ghi chú |
|---|---|---|
| `tenants` | `id`, `name` | Policy: chỉ thấy tenant hiện tại |
| `memberships` | `tenant_id`, `user_id`, `role` | `owner`, `manager`, `cashier`; user là danh tính toàn cục do auth service quản lý |
| `products` | `id`, `tenant_id`, `sku`, `name`, `price`, `reorder_point` | `UNIQUE (tenant_id, sku)`; tiền là số nguyên theo đơn vị nhỏ nhất (VND: đồng) |
| `warehouses` | `id`, `tenant_id`, `name` | Một cửa hàng có thể có nhiều kho/quầy |
| `stock_levels` | `(warehouse_id, product_id)`, `tenant_id`, `quantity`, `version` | `CHECK (quantity >= 0)`; `version` tăng mỗi lần đổi, phần 2 dùng tới |
| `orders` | `id`, `tenant_id`, `warehouse_id`, `status`, `total`, `idempotency_key` | `UNIQUE (tenant_id, idempotency_key)` |
| `order_items` | `(order_id, product_id)`, `quantity`, `unit_price` | Giá chốt tại thời điểm bán |
| `stock_movements` | `id`, `tenant_id`, `product_id`, `delta`, `reason`, `ref_id` | Sổ cái chỉ thêm (append-only), app không có quyền `UPDATE`/`DELETE` |

API (oRPC procedure, đồng thời là route REST nhờ `oc.route`):

| Procedure | HTTP | Quyền | Mô tả |
|---|---|---|---|
| `products.list` | `GET /products?q=&limit=` | Mọi thành viên | Tìm sản phẩm theo tên |
| `products.create` | `POST /products` | `owner`, `manager` | Tạo sản phẩm; trùng SKU → `409 SKU_TAKEN` |
| `orders.place` | `POST /orders` | Mọi thành viên | Đặt hàng, trừ kho; thiếu hàng → `409 OUT_OF_STOCK` |

Quyết định thiết kế và trade-off:

- **Shared schema + cột `tenant_id` + RLS.** Rẻ và dễ vận hành nhất khi có hàng nghìn cửa hàng nhỏ. Đổi lại, một câu query thiếu điều kiện là rò rỉ dữ liệu, nên ta dùng RLS làm lớp bảo vệ thứ hai ngay trong database. Các mô hình schema-per-tenant và database-per-tenant được so sánh trong bài **Kiến trúc SaaS multi-tenant**.
- **App không bao giờ kết nối bằng owner.** Owner của bảng (và superuser) bỏ qua RLS. App dùng `app_user`: không sở hữu bảng, `NOBYPASSRLS`, chỉ được cấp đúng quyền cần dùng.
- **`set_config(..., true)` trong transaction của từng request.** Giá trị tự mất khi transaction kết thúc, nên connection trả về pool luôn sạch. Cách này chạy được cả sau PgBouncer ở transaction pooling mode, còn `SET` cấp session thì không.
- **Tenant lấy từ JWT đã verify**, không lấy từ header, body hay subdomain do client gửi. Subdomain chỉ dùng để chọn tenant lúc đăng nhập, và auth service kiểm tra membership trước khi cấp token.
- **oRPC contract-first.** Contract nằm trong `libs/contracts`, API implement nó, web gọi nó, và TypeScript báo lỗi ở cả hai phía khi contract đổi. Vì mỗi procedure có `method` và `path`, API vẫn là REST đúng chuẩn OpenAPI cho client không dùng TypeScript, điều mà tRPC không cho.
- **Trừ kho bằng `UPDATE ... WHERE quantity >= n`.** Một câu lệnh, atomic, không cần đọc trước. `SELECT ... FOR UPDATE` dành cho trường hợp logic giữa đọc và ghi phức tạp hơn, ví dụ phân bổ một đơn qua nhiều kho.
- **Tồn kho hiện tại + sổ cái.** `stock_levels` cho câu trả lời nhanh "còn bao nhiêu", `stock_movements` cho lịch sử và đối soát. Cả hai được ghi trong cùng transaction.

Những phần được **đơn giản hoá**: auth service cấp JWT nằm ngoài bài (dùng HS256 với secret dev), một loại tiền tệ, chưa có thuế và khuyến mãi, chưa có phân trang cursor, app web chỉ có phần client.

## Triển khai

### Bước 1: Monorepo Nx và Postgres

```bash
npx create-nx-workspace@latest pos --preset=apps --pm=npm
cd pos
npx nx add @nx/nest
npx nx add @nx/next
npx nx g @nx/nest:app apps/api --unitTestRunner=none
npx nx g @nx/next:app apps/web --unitTestRunner=none
npx nx g @nx/js:lib libs/contracts --bundler=none --unitTestRunner=none
npx nx g @nx/js:lib libs/db --bundler=none --unitTestRunner=none
npm i drizzle-orm pg zod jose @orpc/contract @orpc/server @orpc/nest @orpc/client @orpc/openapi-client
npm i -D drizzle-kit dotenv @types/pg tsx vitest @testcontainers/postgresql
```

Phiên bản tại thời điểm viết: Nx 24, NestJS 12, Drizzle ORM 0.45 (nhánh 1.0 đang ở RC), Zod 4, oRPC 1.x, Vitest 5. Workspace Nx mới dùng npm workspaces, nên `libs/contracts` và `libs/db` được import bằng tên package `@pos/contracts` và `@pos/db`. Chạy `npx nx graph` để thấy `api` và `web` cùng phụ thuộc vào `contracts`.

```sql
-- libs/db/sql/roles.sql
-- Chạy MỘT lần bởi admin hoặc công cụ hạ tầng, không nằm trong migration.
-- Production: mật khẩu lấy từ secret manager, không commit.
CREATE ROLE app_user LOGIN PASSWORD 'app_user_dev' NOSUPERUSER NOBYPASSRLS;
```

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app_owner        # owner của bảng, chỉ dùng để migrate
      POSTGRES_PASSWORD: app_owner_dev
      POSTGRES_DB: pos
    ports: ['5432:5432']
    volumes:
      - ./libs/db/sql/roles.sql:/docker-entrypoint-initdb.d/001-roles.sql:ro
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U app_owner -d pos']
      interval: 5s
      retries: 10
volumes:
  pgdata:
```

```dotenv
# .env
MIGRATION_DATABASE_URL=postgres://app_owner:app_owner_dev@localhost:5432/pos
DATABASE_URL=postgres://app_user:app_user_dev@localhost:5432/pos
JWT_SECRET=dev-only-secret-at-least-32-bytes-long
API_URL=http://localhost:3000
```

### Bước 2: Schema Drizzle kèm policy RLS

```ts
// libs/db/src/schema.ts
import { sql } from 'drizzle-orm';
import {
  bigserial, check, foreignKey, index, integer, pgEnum, pgPolicy, pgRole, pgTable,
  primaryKey, text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';

// Role đã tạo bằng roles.sql: .existing() để drizzle-kit không CREATE/DROP nó
export const appUser = pgRole('app_user').existing();

// nullif: sau transaction đầu tiên, GUC trên connection đó thành '' chứ không phải NULL
export const currentTenant = sql`nullif(current_setting('app.tenant_id', true), '')::uuid`;

// Cột tenant_id mặc định lấy từ GUC: code không cần (và không nên) tự truyền tenantId
const tenantId = () => uuid().notNull().default(currentTenant).references(() => tenants.id);

const tenantPolicy = (table: string) =>
  pgPolicy(`${table}_tenant_isolation`, {
    for: 'all',
    to: appUser,
    using: sql`tenant_id = ${currentTenant}`,     // dòng nào được đọc, sửa, xoá
    withCheck: sql`tenant_id = ${currentTenant}`, // dòng nào được ghi vào
  });

export const memberRole = pgEnum('member_role', ['owner', 'manager', 'cashier']);
export const orderStatus = pgEnum('order_status', ['placed', 'cancelled']);
export const movementReason = pgEnum('movement_reason', ['sale', 'restock', 'adjustment']);

export const tenants = pgTable('tenants', {
  id: uuid().primaryKey().defaultRandom(), name: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, () => [
  pgPolicy('tenants_self', { for: 'select', to: appUser, using: sql`id = ${currentTenant}` }),
]);

export const memberships = pgTable('memberships', {
  tenantId: tenantId(), userId: uuid().notNull(), role: memberRole().notNull(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.userId] }), tenantPolicy('memberships')]);

export const products = pgTable('products', {
  id: uuid().primaryKey().defaultRandom(),
  tenantId: tenantId(),
  sku: text().notNull(),
  name: text().notNull(),
  price: integer().notNull(),
  reorderPoint: integer().notNull().default(0), // tồn kho dưới mức này thì cảnh báo (phần 2)
}, (t) => [
  unique().on(t.tenantId, t.sku),
  unique('products_tenant_id_id_key').on(t.tenantId, t.id), // đích cho FK kép bên dưới
  check('products_price_check', sql`${t.price} >= 0`),
  tenantPolicy('products'),
]);

export const warehouses = pgTable('warehouses', {
  id: uuid().primaryKey().defaultRandom(), tenantId: tenantId(), name: text().notNull(),
}, (t) => [unique('warehouses_tenant_id_id_key').on(t.tenantId, t.id), tenantPolicy('warehouses')]);

export const stockLevels = pgTable('stock_levels', {
  tenantId: tenantId(), warehouseId: uuid().notNull(), productId: uuid().notNull(),
  quantity: integer().notNull().default(0),
  version: integer().notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.warehouseId, t.productId] }),
  // FK kép: không thể có tồn kho của tenant A trỏ vào sản phẩm của tenant B
  foreignKey({ columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }),
  foreignKey({ columns: [t.tenantId, t.warehouseId], foreignColumns: [warehouses.tenantId, warehouses.id] }),
  check('stock_levels_quantity_check', sql`${t.quantity} >= 0`), // lớp chặn cuối cùng chống bán âm kho
  tenantPolicy('stock_levels'),
]);

export const orders = pgTable('orders', {
  id: uuid().primaryKey().defaultRandom(),
  tenantId: tenantId(),
  warehouseId: uuid().notNull(),
  status: orderStatus().notNull().default('placed'),
  total: integer().notNull(),
  idempotencyKey: uuid().notNull(),
  createdBy: uuid().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('orders_idempotency_key').on(t.tenantId, t.idempotencyKey),
  index().on(t.tenantId, t.createdAt), // báo cáo doanh thu theo thời gian (phần 2)
  tenantPolicy('orders'),
]);

export const orderItems = pgTable('order_items', {
  orderId: uuid().notNull().references(() => orders.id, { onDelete: 'cascade' }),
  tenantId: tenantId(), productId: uuid().notNull(),
  quantity: integer().notNull(), unitPrice: integer().notNull(),
}, (t) => [
  primaryKey({ columns: [t.orderId, t.productId] }),
  foreignKey({ columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }),
  tenantPolicy('order_items'),
]);

export const stockMovements = pgTable('stock_movements', {
  id: bigserial({ mode: 'number' }).primaryKey(),
  tenantId: tenantId(), warehouseId: uuid().notNull(), productId: uuid().notNull(),
  delta: integer().notNull(), reason: movementReason().notNull(), refId: uuid(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [index().on(t.tenantId, t.productId, t.createdAt), tenantPolicy('stock_movements')]);
```

Mọi index và unique đều bắt đầu bằng `tenant_id`. Policy RLS thực chất là một điều kiện `WHERE tenant_id = ...` được Postgres gắn vào mọi câu query, nên index không bắt đầu bằng `tenant_id` sẽ khiến mỗi request quét dữ liệu của mọi tenant rồi mới lọc.

### Bước 3: Migration, quyền và FORCE RLS

```ts
// drizzle.config.ts
import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './libs/db/src/schema.ts',
  out: './libs/db/migrations',
  casing: 'snake_case', // tenantId → tenant_id, phải khớp với casing của drizzle() ở runtime
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL! },
});
```

```bash
npx drizzle-kit generate --name init                # CREATE TABLE, ENABLE RLS, CREATE POLICY
npx drizzle-kit generate --custom --name grants     # file SQL trống để tự viết phần quyền
```

```sql
-- libs/db/migrations/0001_grants.sql
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT ON tenants TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON memberships, products, warehouses, stock_levels, orders, order_items TO app_user;
GRANT SELECT, INSERT ON stock_movements TO app_user;   -- sổ cái: chỉ thêm, không sửa, không xoá
GRANT USAGE ON SEQUENCE stock_movements_id_seq TO app_user;

-- Owner mặc định bỏ qua RLS. FORCE áp policy lên cả owner (trừ superuser),
-- để lỡ chạy app bằng owner thì vẫn không thấy dữ liệu tenant khác.
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE warehouses FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_levels FORCE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
```

```bash
npx drizzle-kit migrate   # chạy bằng MIGRATION_DATABASE_URL (app_owner)
```

Mở file `0000_init.sql` ra đọc trước khi commit. Đây là chỗ đầu tiên reviewer phải kiểm tra: bảng nghiệp vụ nào cũng có `ENABLE ROW LEVEL SECURITY` và một policy. Trong Docker, `app_owner` là superuser nên `FORCE` không áp lên nó; trên production, owner nên là role thường để `FORCE` có tác dụng. Đổi lại, migration dữ liệu chạy bằng owner cũng sẽ bị lọc theo tenant.

### Bước 4: Contract dùng chung trong `libs/contracts`

```ts
// libs/contracts/src/index.ts
import { oc } from '@orpc/contract';
import { z } from 'zod';

export const Product = z.object({
  id: z.uuid(),
  sku: z.string(),
  name: z.string(),
  price: z.int().nonnegative(),
  reorderPoint: z.int().nonnegative(),
});

export const CreateProductInput = Product.omit({ id: true }).extend({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
});

export const PlaceOrderInput = z.object({
  idempotencyKey: z.uuid(), // client sinh một lần cho mỗi lần bấm "Thanh toán", gửi lại y nguyên khi retry
  warehouseId: z.uuid(),
  items: z.array(z.object({ productId: z.uuid(), quantity: z.int().min(1).max(1000) })).min(1).max(100),
});
export type PlaceOrderInput = z.infer<typeof PlaceOrderInput>;

export const Order = z.object({
  id: z.uuid(),
  warehouseId: z.uuid(),
  status: z.enum(['placed', 'cancelled']),
  total: z.int(),
  createdAt: z.date(),
});

export const contract = {
  products: {
    list: oc
      .route({ method: 'GET', path: '/products' })
      .input(z.object({
        q: z.string().max(100).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50), // query string luôn là chuỗi
      }))
      .output(z.array(Product)),
    create: oc
      .route({ method: 'POST', path: '/products', successStatus: 201 })
      .errors({ SKU_TAKEN: { status: 409, message: 'SKU already exists' } })
      .input(CreateProductInput)
      .output(Product),
  },
  orders: {
    place: oc
      .route({ method: 'POST', path: '/orders', successStatus: 201 })
      .errors({
        OUT_OF_STOCK: { status: 409, data: z.object({ productId: z.uuid() }) },
        UNKNOWN_PRODUCT: { status: 422, data: z.object({ productIds: z.array(z.uuid()) }) },
      })
      .input(PlaceOrderInput)
      .output(Order),
  },
};
```

Contract không có `tenantId` ở bất kỳ input nào. Output được validate bằng Zod, và Zod object mặc định bỏ các key lạ, nên cột `tenant_id` không bao giờ lọt ra response.

### Bước 5: `withTenant` và xác thực tenant từ JWT

```ts
// libs/db/src/client.ts
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type TenantContext = { tenantId: string; userId: string; role: 'owner' | 'manager' | 'cashier' };

export function createDb(url: string, max = 10) {
  const pool = new Pool({ connectionString: url, max });
  return { pool, db: drizzle({ client: pool, schema, casing: 'snake_case' }) };
}

// Cửa duy nhất để chạm vào dữ liệu tenant. Code review: query nào nằm ngoài hàm này là đáng ngờ.
export function withTenant<T>(db: Db, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    // is_local = true: chỉ sống trong transaction này, không rò sang request sau dùng lại connection
    await tx.execute(sql`select set_config('app.tenant_id', ${ctx.tenantId}, true),
                                set_config('app.user_id', ${ctx.userId}, true)`);
    return fn(tx);
  });
}
```

`libs/db/src/index.ts` export lại `schema.ts` và `client.ts`. Ở phía Nest, `DbModule` là một `@Global()` module cung cấp `createDb(process.env.DATABASE_URL!).db` qua token `DB` và gọi `pool.end()` khi shutdown.

```ts
// apps/api/src/auth/tenant-auth.guard.ts
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { TenantContext } from '@pos/db';
import type { Request } from 'express';
import { jwtVerify } from 'jose';
import { z } from 'zod';

declare global {
  namespace Express {
    interface Request { tenant?: TenantContext }
  }
}

const Claims = z.object({ sub: z.uuid(), tid: z.uuid(), role: z.enum(['owner', 'manager', 'cashier']) });

@Injectable()
export class TenantAuthGuard implements CanActivate {
  private readonly key = new TextEncoder().encode(process.env.JWT_SECRET);

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<Request>();
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) throw new UnauthorizedException();
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'], issuer: 'pos-auth', audience: 'pos-api', // cố định thuật toán, kiểm tra iss/aud
      });
      const c = Claims.parse(payload);
      req.tenant = { tenantId: c.tid, userId: c.sub, role: c.role }; // tenant CHỈ đến từ token đã verify
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
```

Token chứa `tid` của tenant mà user đã chọn khi đăng nhập, và có TTL ngắn (ví dụ 15 phút). Đổi tenant nghĩa là xin token mới; auth service kiểm tra `memberships` trước khi cấp. Production nên dùng khoá bất đối xứng (EdDSA, RS256) và JWKS như bài **Auth service hoàn chỉnh: đăng ký, refresh token, phân quyền**.

### Bước 6: Gắn oRPC vào NestJS

```ts
// apps/api/src/orpc.ts
import { implement, ORPCError } from '@orpc/nest';
import { contract } from '@pos/contracts';
import type { Request } from 'express';

declare module '@orpc/nest' {
  interface ORPCGlobalContext { request: Request }
}

// Implementer chung: mọi procedure đều đi qua middleware này và nhận context.tenant đã có kiểu
export const os = implement(contract).use(({ context, next }) => {
  const tenant = context.request.tenant;
  if (!tenant) throw new ORPCError('UNAUTHORIZED');
  return next({ context: { tenant } });
});
```

```ts
// apps/api/src/app.module.ts (import lược bớt)
@Module({
  imports: [
    DbModule,
    ORPCModule.forRootAsync({
      useFactory: (request: Request) => ({ context: { request } }), // request đã đi qua guard
      inject: [REQUEST], // từ @nestjs/core
    }),
  ],
  controllers: [ProductsController, OrdersController],
  providers: [OrdersService, { provide: APP_GUARD, useClass: TenantAuthGuard }],
})
export class AppModule {}
```

```ts
// apps/api/src/products/products.controller.ts
import { Controller, Inject } from '@nestjs/common';
import { Implement, ORPCError } from '@orpc/nest';
import { contract } from '@pos/contracts';
import { type Db, products, withTenant } from '@pos/db';
import { ilike } from 'drizzle-orm';
import { DB } from '../db/db.module';
import { os } from '../orpc';

const pgCode = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code; // Drizzle bọc lỗi pg trong .cause

@Controller()
export class ProductsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Implement(contract.products)
  products() {
    return {
      // Không có WHERE tenant_id: RLS lọc. Thêm điều kiện cũng được, nhưng đừng coi đó là lớp bảo vệ.
      list: os.products.list.handler(({ input, context }) =>
        withTenant(this.db, context.tenant, (tx) =>
          tx.select().from(products)
            .where(input.q ? ilike(products.name, `%${input.q}%`) : undefined)
            .orderBy(products.name)
            .limit(input.limit),
        ),
      ),
      create: os.products.create.handler(async ({ input, context, errors }) => {
        if (context.tenant.role === 'cashier') throw new ORPCError('FORBIDDEN');
        try {
          const [row] = await withTenant(this.db, context.tenant, (tx) =>
            tx.insert(products).values(input).returning(), // tenant_id lấy từ DEFAULT, WITH CHECK xác nhận lại
          );
          return row;
        } catch (e) {
          if (pgCode(e) === '23505') throw errors.SKU_TAKEN();
          throw e;
        }
      }),
    };
  }
}
```

oRPC chỉ phát hành dạng ESM. NestJS 12 hỗ trợ ESM, còn nếu app build ra CommonJS thì cần Node 22.12+ (Node 24 LTS càng tốt) để `require()` được package ESM.

### Bước 7: Đặt hàng: idempotency và trừ kho an toàn

```ts
// apps/api/src/orders/orders.service.ts
import { Inject, Injectable } from '@nestjs/common';
import type { PlaceOrderInput } from '@pos/contracts';
import { type Db, orderItems, orders, products, stockLevels, stockMovements, type TenantContext, withTenant } from '@pos/db';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';

export class OutOfStockError extends Error {
  constructor(readonly productId: string) { super('OUT_OF_STOCK'); }
}
export class UnknownProductError extends Error {
  constructor(readonly productIds: string[]) { super('UNKNOWN_PRODUCT'); }
}

@Injectable()
export class OrdersService {
  constructor(@Inject(DB) private readonly db: Db) {}

  place(ctx: TenantContext, input: PlaceOrderInput) {
    return withTenant(this.db, ctx, async (tx) => {
      // 1. Idempotency: đơn cùng key đang chạy song song thì INSERT này chờ nó commit rồi mới DO NOTHING
      const [order] = await tx.insert(orders)
        .values({ warehouseId: input.warehouseId, idempotencyKey: input.idempotencyKey, createdBy: ctx.userId, total: 0 })
        .onConflictDoNothing({ target: [orders.tenantId, orders.idempotencyKey] })
        .returning();
      if (!order) {
        const [existing] = await tx.select().from(orders).where(eq(orders.idempotencyKey, input.idempotencyKey));
        return existing; // retry của client: trả lại đúng đơn cũ, không trừ kho lần hai
      }

      // 2. Gộp dòng trùng, sắp theo productId: mọi transaction khoá dòng theo cùng thứ tự → không deadlock
      const qty = new Map<string, number>();
      for (const i of input.items) qty.set(i.productId, (qty.get(i.productId) ?? 0) + i.quantity);
      const ids = [...qty.keys()].sort();

      // 3. Giá lấy từ DB, không tin client. Sản phẩm của tenant khác: RLS khiến nó "không tồn tại"
      const rows = await tx.select({ id: products.id, price: products.price }).from(products).where(inArray(products.id, ids));
      const price = new Map(rows.map((r) => [r.id, r.price]));
      const missing = ids.filter((id) => !price.has(id));
      if (missing.length) throw new UnknownProductError(missing);

      let total = 0;
      for (const productId of ids) {
        const n = qty.get(productId)!;
        // 4. Trừ có điều kiện trong MỘT câu lệnh. Transaction khác đang giữ dòng này thì câu này chờ,
        //    rồi Postgres kiểm tra lại quantity >= n trên giá trị mới nhất (READ COMMITTED)
        const [level] = await tx.update(stockLevels)
          .set({ quantity: sql`${stockLevels.quantity} - ${n}`, version: sql`${stockLevels.version} + 1` })
          .where(and(
            eq(stockLevels.warehouseId, input.warehouseId),
            eq(stockLevels.productId, productId),
            gte(stockLevels.quantity, n),
          ))
          .returning({ quantity: stockLevels.quantity });
        if (!level) throw new OutOfStockError(productId); // throw → ROLLBACK cả đơn, kể cả dòng đã trừ trước đó

        total += n * price.get(productId)!;
        await tx.insert(orderItems).values({ orderId: order.id, productId, quantity: n, unitPrice: price.get(productId)! });
        await tx.insert(stockMovements).values({
          warehouseId: input.warehouseId, productId, delta: -n, reason: 'sale', refId: order.id,
        });
      }

      const [placed] = await tx.update(orders).set({ total }).where(eq(orders.id, order.id)).returning();
      return placed;
    });
  }
}
```

```ts
// apps/api/src/orders/orders.controller.ts
import { Controller } from '@nestjs/common';
import { Implement } from '@orpc/nest';
import { contract } from '@pos/contracts';
import { os } from '../orpc';
import { OrdersService, OutOfStockError, UnknownProductError } from './orders.service';

@Controller()
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Implement(contract.orders.place)
  place() {
    return os.orders.place.handler(async ({ input, context, errors }) => {
      try {
        return await this.orders.place(context.tenant, input);
      } catch (e) {
        // Service không biết gì về oRPC; controller dịch lỗi nghiệp vụ sang lỗi đã khai báo trong contract
        if (e instanceof OutOfStockError) throw errors.OUT_OF_STOCK({ data: { productId: e.productId } });
        if (e instanceof UnknownProductError) throw errors.UNKNOWN_PRODUCT({ data: { productIds: e.productIds } });
        throw e;
      }
    });
  }
}
```

Vì sao không "đọc tồn kho, kiểm tra trong JS, rồi ghi"? Hai request cùng đọc được `quantity = 1`, cùng thấy đủ hàng, cùng ghi `0`, và bạn đã bán hai món trong khi kho chỉ có một. Đây là kiểu code AI hay viết nhất vì nó trông rất hợp lý. Nếu buộc phải đọc trước (ví dụ chọn kho còn hàng gần nhất), hãy dùng `tx.select().from(stockLevels).where(...).for('update')` để khoá dòng trước khi quyết định, và vẫn giữ thứ tự khoá cố định.

### Bước 8: Client Next.js dùng chung contract

```ts
// apps/web/src/lib/api.ts
import { createORPCClient } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { contract } from '@pos/contracts';

// JsonifiedClient: Date trong output thành string, đúng với những gì đi qua JSON
export type ApiClient = JsonifiedClient<ContractRouterClient<typeof contract>>;

export function apiClient(token: string): ApiClient {
  const link = new OpenAPILink(contract, {
    url: process.env.API_URL!,
    headers: () => ({ authorization: `Bearer ${token}` }),
  });
  return createORPCClient(link);
}
```

Trong một server component hay server action, `await apiClient(token).products.list({ q: 'cà phê' })` trả về mảng sản phẩm đã có kiểu. Lỗi đã khai báo trong contract được bắt có kiểu bằng `safe()` và `isDefinedError()` từ `@orpc/client`, ví dụ để hiện "Hết hàng" khi `error.code === 'OUT_OF_STOCK'`. Đổi tên field trong `libs/contracts` thì `nx affected -t typecheck` báo lỗi ở cả `api` lẫn `web` trong cùng một PR.

### Bước 9: Test với Postgres thật bằng Testcontainers

Mock database không bắt được lỗi RLS hay race condition, nên mọi test ở đây chạy trên Postgres thật trong container.

```ts
// apps/api/src/test/pg.ts
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb } from '@pos/db';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../../../', import.meta.url); // gốc monorepo

export async function startDb() {
  const container = await new PostgreSqlContainer('postgres:17').start();
  // Connection superuser của container: CHỈ để tạo role, migrate và seed
  const owner = createDb(container.getConnectionUri());
  await owner.pool.query(readFileSync(new URL('libs/db/sql/roles.sql', root), 'utf8'));
  await migrate(owner.db, { migrationsFolder: fileURLToPath(new URL('libs/db/migrations', root)) });

  // Code dưới test chạy bằng app_user, giống production. Dùng superuser ở đây = RLS không bao giờ được test
  const url = new URL(container.getConnectionUri());
  url.username = 'app_user';
  url.password = 'app_user_dev';
  return { container, owner, app: createDb(url.toString(), 20) };
}
```

```ts
// apps/api/src/orders/orders.spec.ts
import { products, stockLevels, stockMovements, tenants, warehouses, withTenant } from '@pos/db';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb } from '../test/pg';
import { OrdersService, OutOfStockError, UnknownProductError } from './orders.service';

const A = { tenantId: randomUUID(), userId: randomUUID(), role: 'cashier' as const };
const B = { tenantId: randomUUID(), userId: randomUUID(), role: 'cashier' as const };

describe('multi-tenant + tồn kho', () => {
  let env: Awaited<ReturnType<typeof startDb>>;
  let service: OrdersService;
  let whA: string, coffeeA: string, teaB: string;

  beforeAll(async () => {
    env = await startDb();
    const db = env.owner.db; // seed bằng owner, truyền tenantId tường minh
    await db.insert(tenants).values([{ id: A.tenantId, name: 'Quán A' }, { id: B.tenantId, name: 'Quán B' }]);
    [{ id: whA }] = await db.insert(warehouses).values({ tenantId: A.tenantId, name: 'Quầy 1' }).returning();
    [{ id: coffeeA }] = await db.insert(products).values({ tenantId: A.tenantId, sku: 'CF', name: 'Cà phê', price: 30000 }).returning();
    [{ id: teaB }] = await db.insert(products).values({ tenantId: B.tenantId, sku: 'TEA', name: 'Trà', price: 20000 }).returning();
    await db.insert(stockLevels).values({ tenantId: A.tenantId, warehouseId: whA, productId: coffeeA, quantity: 6 });
    service = new OrdersService(env.app.db);
  }, 120_000);

  afterAll(async () => {
    await env.app.pool.end();
    await env.owner.pool.end();
    await env.container.stop();
  });

  it('tenant A không đọc, không sửa, không ghi được dữ liệu tenant B', async () => {
    const db = env.app.db;
    const visible = await withTenant(db, A, (tx) => tx.select().from(products));
    expect(visible.map((p) => p.id)).toEqual([coffeeA]);

    const updated = await withTenant(db, A, (tx) =>
      tx.update(products).set({ price: 0 }).where(eq(products.id, teaB)).returning());
    expect(updated).toHaveLength(0); // không lỗi, chỉ là "không thấy" dòng đó

    await expect(withTenant(db, A, (tx) =>
      tx.insert(products).values({ tenantId: B.tenantId, sku: 'X', name: 'cài cắm', price: 1 }),
    )).rejects.toThrow(); // WITH CHECK chặn ghi vào tenant khác
  });

  it('không đặt tenant thì không thấy gì (fail closed)', async () => {
    expect(await env.app.db.select().from(products)).toHaveLength(0);
  });

  it('không đặt hàng được bằng sản phẩm của tenant khác', async () => {
    await expect(service.place(A, {
      idempotencyKey: randomUUID(), warehouseId: whA, items: [{ productId: teaB, quantity: 1 }],
    })).rejects.toBeInstanceOf(UnknownProductError);
  });

  it('gửi lại cùng idempotencyKey trả về cùng đơn, chỉ trừ kho một lần', async () => {
    const input = { idempotencyKey: randomUUID(), warehouseId: whA, items: [{ productId: coffeeA, quantity: 1 }] };
    const [first, second] = await Promise.all([service.place(A, input), service.place(A, input)]);
    expect(second.id).toBe(first.id);
    const [level] = await env.owner.db.select().from(stockLevels).where(eq(stockLevels.productId, coffeeA));
    expect(level.quantity).toBe(5);
  });

  it('20 đơn đồng thời tranh 5 món còn lại: đúng 5 đơn thành công, kho về 0', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () =>
      service.place(A, { idempotencyKey: randomUUID(), warehouseId: whA, items: [{ productId: coffeeA, quantity: 1 }] })));

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(failed.every((r) => r.reason instanceof OutOfStockError)).toBe(true);

    const [level] = await env.owner.db.select().from(stockLevels).where(eq(stockLevels.productId, coffeeA));
    expect(level.quantity).toBe(0);
    const [{ sold }] = await env.owner.db
      .select({ sold: sql<number>`-sum(${stockMovements.delta})::int` })
      .from(stockMovements).where(eq(stockMovements.productId, coffeeA));
    expect(sold).toBe(6); // sổ cái khớp với tồn kho: 1 đơn ở test trước + 5 đơn ở đây
  });
});
```

`apps/api/vitest.config.ts` chỉ cần `include: ['src/**/*.spec.ts']` và `hookTimeout: 120_000`, vì kéo image và khởi động container mất vài giây. Test khởi tạo `OrdersService` trực tiếp, không qua DI của Nest. Nếu muốn dùng `Test.createTestingModule`, cần thêm plugin SWC (`unplugin-swc`) vì Vitest không sinh decorator metadata. Hãy thử một lần: thay câu `UPDATE` có điều kiện bằng "SELECT rồi kiểm tra trong JS rồi UPDATE", chạy lại và xem test bán vượt kho đỏ.

## Chạy thử

```bash
docker compose up -d
npx drizzle-kit migrate
npx tsx scripts/dev-seed.ts     # tạo 2 tenant, kho, sản phẩm, in ra TOKEN_A, TOKEN_B, WH_A, CF_A
npx nx serve api
npx nx test api                 # cần Docker cho Testcontainers
```

`scripts/dev-seed.ts` seed bằng `MIGRATION_DATABASE_URL` như trong test, rồi ký token bằng `new SignJWT({ tid, role }).setSubject(userId).setIssuer('pos-auth').setAudience('pos-api').setProtectedHeader({ alg: 'HS256' }).setExpirationTime('15m').sign(key)` của `jose`.

```bash
curl -s localhost:3000/products -H "authorization: Bearer $TOKEN_A"
# [{"id":"…","sku":"CF","name":"Cà phê","price":30000,"reorderPoint":5}]

curl -s localhost:3000/products -H "authorization: Bearer $TOKEN_B"
# [{"id":"…","sku":"TEA","name":"Trà","price":20000,"reorderPoint":0}]   ← không thấy sản phẩm của A

KEY=$(uuidgen)
curl -s -X POST localhost:3000/orders -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d "{\"idempotencyKey\":\"$KEY\",\"warehouseId\":\"$WH_A\",\"items\":[{\"productId\":\"$CF_A\",\"quantity\":2}]}"
# {"id":"8c1…","warehouseId":"…","status":"placed","total":60000,"createdAt":"2026-12-06T…"}
# Chạy lại đúng lệnh trên: cùng "id", tồn kho không giảm thêm

curl -s -X POST localhost:3000/orders -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d "{\"idempotencyKey\":\"$(uuidgen)\",\"warehouseId\":\"$WH_A\",\"items\":[{\"productId\":\"$CF_A\",\"quantity\":999}]}"
# {"defined":true,"code":"OUT_OF_STOCK","status":409,"message":"OUT_OF_STOCK","data":{"productId":"…"}}

curl -s -X POST localhost:3000/products -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"sku":"BM","name":"Bánh mì","price":25000,"reorderPoint":10}'
# Token A có role cashier → {"defined":false,"code":"FORBIDDEN","status":403,…}
```

Cuối cùng, mở `psql` bằng `app_user` và chạy `SELECT count(*) FROM products;` khi chưa đặt tenant: kết quả là `0`. Chạy `BEGIN; SELECT set_config('app.tenant_id', '<id tenant A>', true); SELECT count(*) FROM products; COMMIT;` thì chỉ thấy sản phẩm của A.

## Lỗi thường gặp

- **App kết nối bằng owner hoặc superuser.** RLS bị bỏ qua hoàn toàn, và test vẫn xanh nếu test cũng dùng superuser. Kiểm tra bằng `SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user` khi app khởi động, và fail nếu sai role.
- **`SET app.tenant_id` hoặc `set_config(..., false)` cấp session.** Connection quay về pool vẫn mang tenant cũ, request kế tiếp của tenant khác đọc nhầm dữ liệu. Luôn dùng `is_local = true` bên trong transaction.
- **`current_setting('app.tenant_id')::uuid` không có `nullif`.** Sau transaction đầu tiên, giá trị trên connection là chuỗi rỗng, và `''::uuid` làm mọi query lỗi một cách khó hiểu.
- **Query nằm ngoài `withTenant`.** Với `app_user` nó trả về rỗng (an toàn nhưng gây bug khó hiểu). Với một worker chạy bằng role có `BYPASSRLS` thì đó là rò rỉ dữ liệu. Code review phải hỏi: "query này chạy với tenant nào?".
- **View và function `SECURITY DEFINER` bỏ qua RLS.** View chạy với quyền owner, trừ khi tạo với `WITH (security_invoker = true)` (Postgres 15+).
- **Trừ kho bằng đọc rồi ghi trong JS**, hoặc khoá dòng không theo thứ tự cố định. Kết quả lần lượt là bán vượt tồn kho và deadlock (`40P01`) khi tải cao.
- **Tin `price`, `tenantId` hay `role` do client gửi.** Giá lấy từ DB, tenant và role lấy từ token đã verify.
- **Idempotency bằng "SELECT xem có chưa rồi INSERT".** Hai request trùng cùng thấy "chưa có". Hãy để `UNIQUE` constraint quyết định. Unique của key cũng phải gồm `tenant_id`.
- **Index không bắt đầu bằng `tenant_id`.** Mỗi request quét dữ liệu của mọi tenant. Dùng `EXPLAIN ANALYZE` như bài **PostgreSQL nâng cao: query plan, thiết kế index, lock**.
- **Quên rằng oRPC chỉ có ESM.** App Nest build ra CommonJS chạy trên Node cũ sẽ báo `ERR_REQUIRE_ESM`.

## Mở rộng

1. Lưu hash của request cùng idempotency key; cùng key mà khác nội dung thì trả `422` thay vì trả đơn cũ.
2. Thêm `orders.cancel`: hoàn kho bằng dòng `stock_movements` có `delta` dương, không sửa dòng cũ.
3. Viết job đối soát: `sum(delta)` theo sản phẩm phải bằng `stock_levels.quantity`, lệch thì cảnh báo.
4. Phân bổ một đơn qua nhiều kho bằng `SELECT ... FOR UPDATE` theo thứ tự `warehouse_id, product_id`.
5. Thêm procedure `stock.restock` cho `manager`, và test rằng `cashier` nhận `403`.
6. Viết một test quét `pg_tables` và fail nếu có bảng nào trong `public` có cột `tenant_id` mà chưa bật RLS.

## Đọc thêm

- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)
- [PostgreSQL: set_config và current_setting](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADMIN-SET)
- [Drizzle ORM: Row-Level Security](https://orm.drizzle.team/docs/rls)
- [Drizzle ORM: Transactions](https://orm.drizzle.team/docs/transactions)
- [oRPC: Contract-first](https://orpc.dev/docs/contract-first/define-contract)
- [oRPC: Implement contract trong NestJS](https://orpc.dev/docs/openapi/integrations/implement-contract-in-nest)
- [Nx: TypeScript monorepo](https://nx.dev/docs/getting-started/tutorials/typescript-packages-tutorial)
- [Testcontainers for Node.js: PostgreSQL module](https://node.testcontainers.org/modules/postgresql/)
- [Zod 4](https://zod.dev/)
