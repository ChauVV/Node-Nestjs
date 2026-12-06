## Goals

This is the final capstone of the Real-world projects course: we apply nearly all of the **Advanced: SaaS, events and AI** course to a real product, an inventory and point-of-sale (POS) SaaS for many shops. Each shop is a **tenant** with its own products, warehouses, stock and sales orders. Two tenants share one database but must never see each other's data.

Part 1 lays the foundation:

- An Nx monorepo with `apps/api` (NestJS), `apps/web` (Next.js, only the API-calling part), `libs/contracts` (Zod schemas + an oRPC contract shared by FE and BE) and `libs/db` (Drizzle schema + migrations).
- The data model: tenants, members with roles, products, warehouses, stock levels, orders, and a `stock_movements` ledger.
- PostgreSQL Row-Level Security per tenant: the app runs as a role that doesn't own the tables, and the tenant comes from the JWT and is set with `set_config` inside each request's transaction.
- oRPC procedures for products and placing orders. Placing an order decrements stock safely while several counters sell at once, with an idempotency key.
- Vitest + Testcontainers on a real Postgres, including a cross-tenant leak test and a concurrent oversell test.

Part 2 (**Inventory/POS SaaS (part 2): Kafka, background jobs, an AI agent, deployment**) adds the outbox, Kafka, background jobs, an AI agent and a production deployment.

The theory lives in **PostgreSQL schema design: normalization, constraints, JSONB**, **Advanced PostgreSQL: query plans, index design, locking**, **Drizzle ORM: TypeScript schemas, queries and migrations**, **Row-Level Security in PostgreSQL**, **Multi-tenant SaaS architecture**, **Type-safe RPC with tRPC and oRPC** and **Nx monorepos: sharing code between Next.js and NestJS**. This lesson doesn't re-teach it; it focuses on where the pieces fit together and on the spots a reviewer must check carefully when the code was written by AI.

## Architecture

```text
apps/web (Next.js) ──oRPC client (OpenAPILink)──┐
curl / other apps ─────── REST + OpenAPI ────────┤
                                                 ▼
apps/api (NestJS 12)
  TenantAuthGuard: verify JWT → req.tenant = { tenantId, userId, role }
  @Implement(contract.*) → handler → withTenant(ctx, tx => ...)
                                        │ BEGIN
                                        │ set_config('app.tenant_id', ..., true)
                                        │ query (RLS filters by tenant)
                                        │ COMMIT
                                        ▼
PostgreSQL 17: role app_user (NOBYPASSRLS, owns no tables)
               role app_owner (owns the tables, runs migrations)

libs/contracts ── imported by both api and web: Zod schemas + oRPC contract
libs/db ───────── Drizzle schema, RLS policies, migrations, withTenant()
```

The main folder structure:

```text
pos/
  docker-compose.yml, drizzle.config.ts
  apps/api/src/      main.ts, app.module.ts, orpc.ts, auth/, db/, products/, orders/, test/
  apps/web/src/lib/  api.ts
  libs/contracts/    src/index.ts: Zod schemas + oRPC contract
  libs/db/           src/schema.ts, src/client.ts, sql/roles.sql, migrations/ (committed to git)
```

Data model:

| Table | Key columns | Notes |
|---|---|---|
| `tenants` | `id`, `name` | Policy: only the current tenant is visible |
| `memberships` | `tenant_id`, `user_id`, `role` | `owner`, `manager`, `cashier`; a user is a global identity managed by the auth service |
| `products` | `id`, `tenant_id`, `sku`, `name`, `price`, `reorder_point` | `UNIQUE (tenant_id, sku)`; money is an integer in the smallest currency unit (VND: đồng) |
| `warehouses` | `id`, `tenant_id`, `name` | A shop can have several warehouses/counters |
| `stock_levels` | `(warehouse_id, product_id)`, `tenant_id`, `quantity`, `version` | `CHECK (quantity >= 0)`; `version` increments on every change, used in part 2 |
| `orders` | `id`, `tenant_id`, `warehouse_id`, `status`, `total`, `idempotency_key` | `UNIQUE (tenant_id, idempotency_key)` |
| `order_items` | `(order_id, product_id)`, `quantity`, `unit_price` | Price locked in at the time of sale |
| `stock_movements` | `id`, `tenant_id`, `product_id`, `delta`, `reason`, `ref_id` | Append-only ledger; the app has no `UPDATE`/`DELETE` permission |

API (oRPC procedures, which are also REST routes thanks to `oc.route`):

| Procedure | HTTP | Permission | Description |
|---|---|---|---|
| `products.list` | `GET /products?q=&limit=` | Any member | Search products by name |
| `products.create` | `POST /products` | `owner`, `manager` | Create a product; duplicate SKU → `409 SKU_TAKEN` |
| `orders.place` | `POST /orders` | Any member | Place an order, decrement stock; not enough stock → `409 OUT_OF_STOCK` |

Design decisions and trade-offs:

- **Shared schema + a `tenant_id` column + RLS.** Cheapest and easiest to run when you have thousands of small shops. The catch is that one query missing a condition leaks data, so RLS acts as a second layer of protection inside the database itself. Schema-per-tenant and database-per-tenant are compared in **Multi-tenant SaaS architecture**.
- **The app never connects as the owner.** Table owners (and superusers) bypass RLS. The app uses `app_user`: it owns no tables, is `NOBYPASSRLS`, and is granted only what it needs.
- **`set_config(..., true)` inside each request's transaction.** The value disappears when the transaction ends, so a connection always goes back to the pool clean. This also works behind PgBouncer in transaction pooling mode, while a session-level `SET` doesn't.
- **The tenant comes from a verified JWT**, never from a header, body or subdomain sent by the client. The subdomain is only used to pick a tenant at login, and the auth service checks membership before issuing a token.
- **Contract-first oRPC.** The contract lives in `libs/contracts`, the API implements it, the web app calls it, and TypeScript flags both sides when the contract changes. Because every procedure has a `method` and a `path`, the API is still proper OpenAPI REST for non-TypeScript clients, which tRPC doesn't give you.
- **Decrement stock with `UPDATE ... WHERE quantity >= n`.** One statement, atomic, no read beforehand. `SELECT ... FOR UPDATE` is for cases where the logic between reading and writing is more involved, such as splitting one order across several warehouses.
- **Current stock + a ledger.** `stock_levels` answers "how many are left" quickly, `stock_movements` provides history and reconciliation. Both are written in the same transaction.

What is **simplified**: the auth service that issues JWTs is out of scope (HS256 with a dev secret), a single currency, no taxes or promotions yet, no cursor pagination yet, and the web app only has the client part.

## Implementation

### Step 1: The Nx monorepo and Postgres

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

Versions at the time of writing: Nx 24, NestJS 12, Drizzle ORM 0.45 (the 1.0 line is in RC), Zod 4, oRPC 1.x, Vitest 5. A new Nx workspace uses npm workspaces, so `libs/contracts` and `libs/db` are imported by package name as `@pos/contracts` and `@pos/db`. Run `npx nx graph` to see `api` and `web` both depending on `contracts`.

```sql
-- libs/db/sql/roles.sql
-- Run ONCE by an admin or infrastructure tooling, not part of the migrations.
-- Production: the password comes from a secret manager and is never committed.
CREATE ROLE app_user LOGIN PASSWORD 'app_user_dev' NOSUPERUSER NOBYPASSRLS;
```

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app_owner        # owns the tables, used only for migrations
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

### Step 2: The Drizzle schema with RLS policies

```ts
// libs/db/src/schema.ts
import { sql } from 'drizzle-orm';
import {
  bigserial, check, foreignKey, index, integer, pgEnum, pgPolicy, pgRole, pgTable,
  primaryKey, text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';

// Role created by roles.sql: .existing() so drizzle-kit doesn't CREATE/DROP it
export const appUser = pgRole('app_user').existing();

// nullif: after the first transaction, the GUC on that connection becomes '' rather than NULL
export const currentTenant = sql`nullif(current_setting('app.tenant_id', true), '')::uuid`;

// tenant_id defaults to the GUC: code doesn't need to (and shouldn't) pass tenantId itself
const tenantId = () => uuid().notNull().default(currentTenant).references(() => tenants.id);

const tenantPolicy = (table: string) =>
  pgPolicy(`${table}_tenant_isolation`, {
    for: 'all',
    to: appUser,
    using: sql`tenant_id = ${currentTenant}`,     // which rows can be read, updated, deleted
    withCheck: sql`tenant_id = ${currentTenant}`, // which rows can be written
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
  reorderPoint: integer().notNull().default(0), // stock below this triggers an alert (part 2)
}, (t) => [
  unique().on(t.tenantId, t.sku),
  unique('products_tenant_id_id_key').on(t.tenantId, t.id), // target for the composite FKs below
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
  // Composite FK: tenant A's stock can never point at tenant B's product
  foreignKey({ columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }),
  foreignKey({ columns: [t.tenantId, t.warehouseId], foreignColumns: [warehouses.tenantId, warehouses.id] }),
  check('stock_levels_quantity_check', sql`${t.quantity} >= 0`), // last line of defense against negative stock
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
  index().on(t.tenantId, t.createdAt), // sales reports over time (part 2)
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

Every index and unique constraint starts with `tenant_id`. An RLS policy is effectively a `WHERE tenant_id = ...` condition Postgres attaches to every query, so an index that doesn't start with `tenant_id` makes each request scan every tenant's data before filtering.

### Step 3: Migrations, grants and FORCE RLS

```ts
// drizzle.config.ts
import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './libs/db/src/schema.ts',
  out: './libs/db/migrations',
  casing: 'snake_case', // tenantId → tenant_id, must match the casing given to drizzle() at runtime
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL! },
});
```

```bash
npx drizzle-kit generate --name init                # CREATE TABLE, ENABLE RLS, CREATE POLICY
npx drizzle-kit generate --custom --name grants     # an empty SQL file for hand-written grants
```

```sql
-- libs/db/migrations/0001_grants.sql
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT ON tenants TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON memberships, products, warehouses, stock_levels, orders, order_items TO app_user;
GRANT SELECT, INSERT ON stock_movements TO app_user;   -- ledger: insert only, no update, no delete
GRANT USAGE ON SEQUENCE stock_movements_id_seq TO app_user;

-- Owners bypass RLS by default. FORCE applies policies to the owner too (not to superusers),
-- so even if the app accidentally runs as the owner it still can't see other tenants.
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
ALTER TABLE warehouses FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_levels FORCE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
```

```bash
npx drizzle-kit migrate   # runs with MIGRATION_DATABASE_URL (app_owner)
```

Open `0000_init.sql` and read it before committing. This is the first thing a reviewer must check: every business table has `ENABLE ROW LEVEL SECURITY` and a policy. In Docker, `app_owner` is a superuser, so `FORCE` doesn't apply to it; in production the owner should be a regular role so that `FORCE` takes effect. The flip side is that data migrations run as the owner get filtered by tenant too.

### Step 4: The shared contract in `libs/contracts`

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
  idempotencyKey: z.uuid(), // generated once per "Checkout" click by the client, resent unchanged on retry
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
        limit: z.coerce.number().int().min(1).max(100).default(50), // query strings are always strings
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

No input in the contract has a `tenantId`. Outputs are validated with Zod, and a Zod object strips unknown keys by default, so the `tenant_id` column never leaks into a response.

### Step 5: `withTenant` and resolving the tenant from the JWT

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

// The only door to tenant data. Code review: any query outside this function is suspicious.
export function withTenant<T>(db: Db, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    // is_local = true: lives only in this transaction, never leaks to the next request reusing the connection
    await tx.execute(sql`select set_config('app.tenant_id', ${ctx.tenantId}, true),
                                set_config('app.user_id', ${ctx.userId}, true)`);
    return fn(tx);
  });
}
```

`libs/db/src/index.ts` re-exports `schema.ts` and `client.ts`. On the Nest side, `DbModule` is a `@Global()` module that provides `createDb(process.env.DATABASE_URL!).db` under the `DB` token and calls `pool.end()` on shutdown.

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
        algorithms: ['HS256'], issuer: 'pos-auth', audience: 'pos-api', // pin the algorithm, check iss/aud
      });
      const c = Claims.parse(payload);
      req.tenant = { tenantId: c.tid, userId: c.sub, role: c.role }; // the tenant comes ONLY from a verified token
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
```

The token carries the `tid` of the tenant the user picked at login, and has a short TTL (say 15 minutes). Switching tenants means getting a new token; the auth service checks `memberships` before issuing it. In production, use asymmetric keys (EdDSA, RS256) and JWKS as in **A complete auth service: sign-up, refresh tokens, roles**.

### Step 6: Wiring oRPC into NestJS

```ts
// apps/api/src/orpc.ts
import { implement, ORPCError } from '@orpc/nest';
import { contract } from '@pos/contracts';
import type { Request } from 'express';

declare module '@orpc/nest' {
  interface ORPCGlobalContext { request: Request }
}

// Shared implementer: every procedure goes through this middleware and gets a typed context.tenant
export const os = implement(contract).use(({ context, next }) => {
  const tenant = context.request.tenant;
  if (!tenant) throw new ORPCError('UNAUTHORIZED');
  return next({ context: { tenant } });
});
```

```ts
// apps/api/src/app.module.ts (imports omitted)
@Module({
  imports: [
    DbModule,
    ORPCModule.forRootAsync({
      useFactory: (request: Request) => ({ context: { request } }), // the request has passed the guard
      inject: [REQUEST], // from @nestjs/core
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

const pgCode = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code; // Drizzle wraps the pg error in .cause

@Controller()
export class ProductsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Implement(contract.products)
  products() {
    return {
      // No WHERE tenant_id: RLS filters. Adding it is fine, but don't count it as a layer of protection.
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
            tx.insert(products).values(input).returning(), // tenant_id comes from the DEFAULT, WITH CHECK confirms it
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

oRPC is published as ESM only. NestJS 12 supports ESM; if the app is built as CommonJS you need Node 22.12+ (Node 24 LTS is better) to `require()` an ESM package.

### Step 7: Placing an order: idempotency and safe stock decrements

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
      // 1. Idempotency: if an order with the same key is running concurrently, this INSERT waits for its commit, then DOES NOTHING
      const [order] = await tx.insert(orders)
        .values({ warehouseId: input.warehouseId, idempotencyKey: input.idempotencyKey, createdBy: ctx.userId, total: 0 })
        .onConflictDoNothing({ target: [orders.tenantId, orders.idempotencyKey] })
        .returning();
      if (!order) {
        const [existing] = await tx.select().from(orders).where(eq(orders.idempotencyKey, input.idempotencyKey));
        return existing; // a client retry: return the same order, don't decrement stock twice
      }

      // 2. Merge duplicate lines, sort by productId: every transaction locks rows in the same order → no deadlocks
      const qty = new Map<string, number>();
      for (const i of input.items) qty.set(i.productId, (qty.get(i.productId) ?? 0) + i.quantity);
      const ids = [...qty.keys()].sort();

      // 3. Prices come from the DB, never from the client. Another tenant's product: RLS makes it "not exist"
      const rows = await tx.select({ id: products.id, price: products.price }).from(products).where(inArray(products.id, ids));
      const price = new Map(rows.map((r) => [r.id, r.price]));
      const missing = ids.filter((id) => !price.has(id));
      if (missing.length) throw new UnknownProductError(missing);

      let total = 0;
      for (const productId of ids) {
        const n = qty.get(productId)!;
        // 4. Conditional decrement in ONE statement. If another transaction holds this row, this one waits,
        //    then Postgres re-checks quantity >= n against the latest value (READ COMMITTED)
        const [level] = await tx.update(stockLevels)
          .set({ quantity: sql`${stockLevels.quantity} - ${n}`, version: sql`${stockLevels.version} + 1` })
          .where(and(
            eq(stockLevels.warehouseId, input.warehouseId),
            eq(stockLevels.productId, productId),
            gte(stockLevels.quantity, n),
          ))
          .returning({ quantity: stockLevels.quantity });
        if (!level) throw new OutOfStockError(productId); // throw → ROLLBACK of the whole order, including earlier decrements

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
        // The service knows nothing about oRPC; the controller maps domain errors to the errors declared in the contract
        if (e instanceof OutOfStockError) throw errors.OUT_OF_STOCK({ data: { productId: e.productId } });
        if (e instanceof UnknownProductError) throw errors.UNKNOWN_PRODUCT({ data: { productIds: e.productIds } });
        throw e;
      }
    });
  }
}
```

Why not "read the stock, check it in JS, then write"? Two requests both read `quantity = 1`, both see enough stock, both write `0`, and you've sold two items when only one existed. This is the code AI writes most often, because it looks perfectly reasonable. If you really must read first (say, to pick the nearest warehouse with stock), use `tx.select().from(stockLevels).where(...).for('update')` to lock the row before deciding, and still keep a fixed lock order.

### Step 8: A Next.js client on the same contract

```ts
// apps/web/src/lib/api.ts
import { createORPCClient } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { contract } from '@pos/contracts';

// JsonifiedClient: a Date in the output becomes a string, matching what actually travels as JSON
export type ApiClient = JsonifiedClient<ContractRouterClient<typeof contract>>;

export function apiClient(token: string): ApiClient {
  const link = new OpenAPILink(contract, {
    url: process.env.API_URL!,
    headers: () => ({ authorization: `Bearer ${token}` }),
  });
  return createORPCClient(link);
}
```

In a server component or server action, `await apiClient(token).products.list({ q: 'coffee' })` returns a typed array of products. Errors declared in the contract are caught with types using `safe()` and `isDefinedError()` from `@orpc/client`, for example to show "Out of stock" when `error.code === 'OUT_OF_STOCK'`. Rename a field in `libs/contracts` and `nx affected -t typecheck` flags both `api` and `web` in the same PR.

### Step 9: Tests on a real Postgres with Testcontainers

A mocked database can't catch RLS mistakes or race conditions, so every test here runs on a real Postgres in a container.

```ts
// apps/api/src/test/pg.ts
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb } from '@pos/db';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../../../', import.meta.url); // monorepo root

export async function startDb() {
  const container = await new PostgreSqlContainer('postgres:17').start();
  // The container's superuser connection: ONLY for creating roles, migrating and seeding
  const owner = createDb(container.getConnectionUri());
  await owner.pool.query(readFileSync(new URL('libs/db/sql/roles.sql', root), 'utf8'));
  await migrate(owner.db, { migrationsFolder: fileURLToPath(new URL('libs/db/migrations', root)) });

  // Code under test runs as app_user, like production. Using the superuser here = RLS never gets tested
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

describe('multi-tenant + stock', () => {
  let env: Awaited<ReturnType<typeof startDb>>;
  let service: OrdersService;
  let whA: string, coffeeA: string, teaB: string;

  beforeAll(async () => {
    env = await startDb();
    const db = env.owner.db; // seed as the owner, passing tenantId explicitly
    await db.insert(tenants).values([{ id: A.tenantId, name: 'Shop A' }, { id: B.tenantId, name: 'Shop B' }]);
    [{ id: whA }] = await db.insert(warehouses).values({ tenantId: A.tenantId, name: 'Counter 1' }).returning();
    [{ id: coffeeA }] = await db.insert(products).values({ tenantId: A.tenantId, sku: 'CF', name: 'Coffee', price: 30000 }).returning();
    [{ id: teaB }] = await db.insert(products).values({ tenantId: B.tenantId, sku: 'TEA', name: 'Tea', price: 20000 }).returning();
    await db.insert(stockLevels).values({ tenantId: A.tenantId, warehouseId: whA, productId: coffeeA, quantity: 6 });
    service = new OrdersService(env.app.db);
  }, 120_000);

  afterAll(async () => {
    await env.app.pool.end();
    await env.owner.pool.end();
    await env.container.stop();
  });

  it('tenant A cannot read, update or write tenant B data', async () => {
    const db = env.app.db;
    const visible = await withTenant(db, A, (tx) => tx.select().from(products));
    expect(visible.map((p) => p.id)).toEqual([coffeeA]);

    const updated = await withTenant(db, A, (tx) =>
      tx.update(products).set({ price: 0 }).where(eq(products.id, teaB)).returning());
    expect(updated).toHaveLength(0); // no error, the row is simply "not visible"

    await expect(withTenant(db, A, (tx) =>
      tx.insert(products).values({ tenantId: B.tenantId, sku: 'X', name: 'planted', price: 1 }),
    )).rejects.toThrow(); // WITH CHECK blocks writes into another tenant
  });

  it('sees nothing when no tenant is set (fail closed)', async () => {
    expect(await env.app.db.select().from(products)).toHaveLength(0);
  });

  it("cannot order another tenant's product", async () => {
    await expect(service.place(A, {
      idempotencyKey: randomUUID(), warehouseId: whA, items: [{ productId: teaB, quantity: 1 }],
    })).rejects.toBeInstanceOf(UnknownProductError);
  });

  it('resending the same idempotencyKey returns the same order and decrements stock once', async () => {
    const input = { idempotencyKey: randomUUID(), warehouseId: whA, items: [{ productId: coffeeA, quantity: 1 }] };
    const [first, second] = await Promise.all([service.place(A, input), service.place(A, input)]);
    expect(second.id).toBe(first.id);
    const [level] = await env.owner.db.select().from(stockLevels).where(eq(stockLevels.productId, coffeeA));
    expect(level.quantity).toBe(5);
  });

  it('20 concurrent orders for the last 5 items: exactly 5 succeed, stock ends at 0', async () => {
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
    expect(sold).toBe(6); // the ledger matches stock: 1 order in the previous test + 5 here
  });
});
```

`apps/api/vitest.config.ts` only needs `include: ['src/**/*.spec.ts']` and `hookTimeout: 120_000`, since pulling the image and starting the container takes a few seconds. The tests construct `OrdersService` directly, without Nest's DI. If you want `Test.createTestingModule`, add the SWC plugin (`unplugin-swc`), because Vitest doesn't emit decorator metadata. Try this once: replace the conditional `UPDATE` with "SELECT, check in JS, then UPDATE", rerun, and watch the oversell test go red.

## Try it out

```bash
docker compose up -d
npx drizzle-kit migrate
npx tsx scripts/dev-seed.ts     # creates 2 tenants, a warehouse, products; prints TOKEN_A, TOKEN_B, WH_A, CF_A
npx nx serve api
npx nx test api                 # Testcontainers needs Docker
```

`scripts/dev-seed.ts` seeds with `MIGRATION_DATABASE_URL` as the tests do, then signs tokens with `jose`'s `new SignJWT({ tid, role }).setSubject(userId).setIssuer('pos-auth').setAudience('pos-api').setProtectedHeader({ alg: 'HS256' }).setExpirationTime('15m').sign(key)`.

```bash
curl -s localhost:3000/products -H "authorization: Bearer $TOKEN_A"
# [{"id":"…","sku":"CF","name":"Coffee","price":30000,"reorderPoint":5}]

curl -s localhost:3000/products -H "authorization: Bearer $TOKEN_B"
# [{"id":"…","sku":"TEA","name":"Tea","price":20000,"reorderPoint":0}]   ← A's products are invisible

KEY=$(uuidgen)
curl -s -X POST localhost:3000/orders -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d "{\"idempotencyKey\":\"$KEY\",\"warehouseId\":\"$WH_A\",\"items\":[{\"productId\":\"$CF_A\",\"quantity\":2}]}"
# {"id":"8c1…","warehouseId":"…","status":"placed","total":60000,"createdAt":"2026-12-06T…"}
# Run the exact same command again: same "id", stock doesn't drop further

curl -s -X POST localhost:3000/orders -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d "{\"idempotencyKey\":\"$(uuidgen)\",\"warehouseId\":\"$WH_A\",\"items\":[{\"productId\":\"$CF_A\",\"quantity\":999}]}"
# {"defined":true,"code":"OUT_OF_STOCK","status":409,"message":"OUT_OF_STOCK","data":{"productId":"…"}}

curl -s -X POST localhost:3000/products -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"sku":"BM","name":"Banh mi","price":25000,"reorderPoint":10}'
# Token A has the cashier role → {"defined":false,"code":"FORBIDDEN","status":403,…}
```

Finally, open `psql` as `app_user` and run `SELECT count(*) FROM products;` without setting a tenant: the result is `0`. Run `BEGIN; SELECT set_config('app.tenant_id', '<tenant A id>', true); SELECT count(*) FROM products; COMMIT;` and you only see A's products.

## Common mistakes

- **The app connects as the owner or a superuser.** RLS is bypassed entirely, and tests stay green if they use a superuser too. Check `SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user` at startup and fail on the wrong role.
- **A session-level `SET app.tenant_id` or `set_config(..., false)`.** The connection goes back to the pool still carrying the old tenant, and the next request from another tenant reads the wrong data. Always use `is_local = true` inside a transaction.
- **`current_setting('app.tenant_id')::uuid` without `nullif`.** After the first transaction, the value on that connection is an empty string, and `''::uuid` makes every query fail in confusing ways.
- **Queries outside `withTenant`.** As `app_user` they return nothing (safe, but a confusing bug). In a worker running as a `BYPASSRLS` role, that's a data leak. Code review has to ask: "which tenant does this query run as?".
- **Views and `SECURITY DEFINER` functions bypass RLS.** A view runs with its owner's rights unless it's created `WITH (security_invoker = true)` (Postgres 15+).
- **Decrementing stock with a read-then-write in JS**, or locking rows in no fixed order. The results are overselling and deadlocks (`40P01`) under load, respectively.
- **Trusting `price`, `tenantId` or `role` sent by the client.** Prices come from the DB; tenant and role come from the verified token.
- **Idempotency via "SELECT to see if it exists, then INSERT".** Two duplicate requests both see "not there yet". Let a `UNIQUE` constraint decide. The key's unique constraint must include `tenant_id` too.
- **Indexes that don't start with `tenant_id`.** Every request scans every tenant's data. Use `EXPLAIN ANALYZE` as in **Advanced PostgreSQL: query plans, index design, locking**.
- **Forgetting that oRPC is ESM only.** A Nest app built as CommonJS on an older Node fails with `ERR_REQUIRE_ESM`.

## Extensions

1. Store a hash of the request alongside the idempotency key; the same key with a different payload returns `422` instead of the old order.
2. Add `orders.cancel`: return stock with a positive-`delta` `stock_movements` row, never editing old rows.
3. Write a reconciliation job: `sum(delta)` per product must equal `stock_levels.quantity`; alert on a mismatch.
4. Split one order across several warehouses with `SELECT ... FOR UPDATE` in `warehouse_id, product_id` order.
5. Add a `stock.restock` procedure for `manager`, and test that `cashier` gets `403`.
6. Write a test that scans `pg_tables` and fails if any table in `public` with a `tenant_id` column doesn't have RLS enabled.

## Further reading

- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)
- [PostgreSQL: set_config and current_setting](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADMIN-SET)
- [Drizzle ORM: Row-Level Security](https://orm.drizzle.team/docs/rls)
- [Drizzle ORM: Transactions](https://orm.drizzle.team/docs/transactions)
- [oRPC: Contract-first](https://orpc.dev/docs/contract-first/define-contract)
- [oRPC: Implement contract in NestJS](https://orpc.dev/docs/openapi/integrations/implement-contract-in-nest)
- [Nx: TypeScript monorepo](https://nx.dev/docs/getting-started/tutorials/typescript-packages-tutorial)
- [Testcontainers for Node.js: PostgreSQL module](https://node.testcontainers.org/modules/postgresql/)
- [Zod 4](https://zod.dev/)
