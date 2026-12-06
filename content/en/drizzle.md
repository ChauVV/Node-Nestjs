## Goals

- Declare a PostgreSQL schema in TypeScript with `pgTable`: constraints, indexes, composite FKs with `tenant_id`, and infer types with `$inferSelect`/`$inferInsert`.
- Know when to use the SQL-like query builder, when to use the relational query API, and the SQL each one generates.
- Write correct transactions, use the `sql` template safely, and validate input with Zod schemas generated from tables.
- Use `drizzle-kit generate`/`migrate` in a review and CI workflow, and understand why you don't `push` to production.
- Wire Drizzle into NestJS as a provider, and compare it with Prisma and TypeORM.

## Concepts

**Drizzle ORM** is a thin layer over SQL: the schema is written in TypeScript, the query builder maps almost 1-to-1 to SQL, and types are inferred directly from the schema without a generate step. The slogan "if you know SQL, you know Drizzle" cuts both ways: Drizzle doesn't hide SQL from you, so you still need everything from the lesson PostgreSQL schema design: normalization, constraints, JSONB.

About versions: production mostly runs the 0.x line, while Drizzle 1.0 is in the release candidate stage with a few big changes (table at the end of this section). The examples in this lesson use the 0.x API.

### The schema is the source of truth

- `pgTable(name, columns, (t) => [...])`: the third argument returns an **array** of constraints and indexes (`unique`, `check`, `foreignKey`, `index`, `uniqueIndex`, and `pgPolicy` for RLS).
- The TypeScript name (`tenantId`) and the column name (`'tenant_id'`) are separate. Always write column names explicitly so migrations don't depend on a casing setting.
- **`relations()` is not a foreign key.** It only tells the relational query API how to JOIN. A real FK must be declared with `.references()` or `foreignKey()`. AI very often declares `relations` and assumes the DB now has a constraint.
- `.$type<T>()` only narrows the TypeScript type (often used for `jsonb`), it validates nothing at runtime.
- `.$defaultFn()` and `.$onUpdate()` run **in the app**, not in the DB. SQL scripts or other services writing to the table bypass them. Important defaults belong in ``.default(sql`...`)`` or a trigger.

### Type inference

`typeof products.$inferSelect` is the type of a row you read, `typeof products.$inferInsert` is the type for inserts (columns with defaults or nullable columns become optional). A few type-mapping details to remember: `numeric` returns `string`, `bigint` needs either `mode: 'number'` (loses precision beyond 2^53) or `mode: 'bigint'` (`JSON.stringify` can't serialize it), and `timestamp` needs `withTimezone: true` to become `timestamptz`.

### Query builder or relational query API

| | Query builder (`db.select()...`) | Relational queries (`db.query.orders.findMany`) |
|---|---|---|
| Style | Close to SQL: `from`, `join`, `where`, `groupBy` | Prisma-like: `with`, `columns`, `where` |
| Generated SQL | Exactly the statement you wrote | **One** SQL statement, nested relations aggregated as JSON (lateral joins/subqueries) |
| JOIN results | Flat rows, group them yourself if needed | Nested objects, ready to return from the API |
| Good for | Reports, aggregates, update/delete, queries that need tuning | Reading an entity with its relations to return from the API |

Neither has N+1. But a deeply nested relational query can turn into a very heavy SQL statement, so you still need to look at `EXPLAIN` (enable `logger: true` to print the SQL).

### Transactions

`db.transaction(async (tx) => { ... }, { isolationLevel: 'serializable' })`. Throwing inside rolls back, and `tx.rollback()` also works by throwing. Calling `tx.transaction()` nested creates a `SAVEPOINT`. Three classic mistakes, all common in AI-generated code:

- Using `db` instead of `tx` inside the callback: the statement runs on a **different connection**, outside the transaction. With RLS, it also runs without the tenant context.
- Calling HTTP, an LLM, or sending email inside the transaction (holding locks and a connection).
- Passing `tx` manually through several service layers and forgetting it in one place. Larger projects use `AsyncLocalStorage`, e.g. `@nestjs-cls/transactional`, which has a Drizzle adapter.

### Migrations with drizzle-kit

| Command | What it does | Where to use it |
|---|---|---|
| `generate` | Diffs the schema against the previous snapshot, generates a new SQL file | Dev, then commit the SQL file for review |
| `generate --custom` | Generates an empty SQL file to write yourself (backfills, `CONCURRENTLY` indexes) | Dev |
| `migrate` | Runs the files not yet applied, records them in the `__drizzle_migrations` table | CI/CD, before rollout |
| `push` | Applies the schema straight to the DB, no file generated | Local DB or prototypes only |
| `pull` | Introspects an existing DB into a TypeScript schema | When inheriting an old DB |
| `check` | Checks for collisions between migrations | CI |

Why not `push` to production: there is no migration file to review and keep as history, you can't do expand/contract or backfills, it may drop and re-create when you rename a column, and each environment may receive a different sequence of changes. When `generate` sees a renamed column, it **asks** you whether it's a rename or a new column. A wrong answer loses data, so always read the generated SQL file. Drizzle's migrator runs migrations inside a transaction, so `CREATE INDEX CONCURRENTLY` must be split into a separate step.

### The `sql` template: when it's safe

- `` sql`lower(${products.name}) = ${q}` ``: the column is inserted as an identifier, the **value** becomes a `$1` parameter. Safe.
- `sql.raw(str)`: inserted verbatim. With user input, that is SQL injection.
- `sql.identifier(name)`: quotes an identifier, but you still have to whitelist the allowed names.
- ``ilike(products.name, `%${q}%`)`` is safe from injection, but a user typing `%` or `_` gets a wildcard. Escape them if you need to match those characters literally.

### Drizzle, Prisma or TypeORM

| | Drizzle | Prisma | TypeORM |
|---|---|---|---|
| Schema | TypeScript | Its own DSL, `schema.prisma` | Classes + decorators |
| Types | Inferred directly, no generate step | Client generated by `prisma generate` | Weaker, many implicit `any`s |
| Closeness to SQL | Very close, SQL is predictable | Highly abstract, has `$queryRaw`/TypedSQL | Medium, its own QueryBuilder |
| Migrations | SQL generated from a diff, editable | SQL generated from a diff, editable | Generated from entities or hand-written |
| Weak spots | The API still changes on the way to 1.0, smaller community | Hides SQL, complex queries are hard to tune | Many traps (lazy relations, `save()`), slow maintenance |

### What Drizzle 1.0 (RC) changes

| 0.x | 1.0 |
|---|---|
| `relations(table, ...)` per table, `where: (t, { eq }) => eq(...)` | `defineRelations(schema, (r) => ...)`, object-style `where: { id: 1 }` |
| `drizzle({ client, schema })` | `drizzle({ client, relations })` |
| The `drizzle-zod` package | `drizzle-orm/zod` (likewise for valibot, typebox, arktype) |
| `.enableRLS()` | `pgTable.withRLS(...)` |
| `drizzle/meta/_journal.json` | One folder per migration, upgraded with `drizzle-kit up` |

## Examples

The schema for the inventory/POS SaaS (trimmed down from the lesson PostgreSQL schema design):

```ts
// src/db/schema.ts
import { relations, sql } from 'drizzle-orm';
import {
  bigint, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().default(sql`uuidv7()`); // generated by the DB, not the app
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', { id: id(), name: text('name').notNull() });

export const products = pgTable('products', {
  id: id(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  sku: text('sku').notNull(),
  name: text('name').notNull(),
  priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
  stock: integer('stock').notNull().default(0),
  attrs: jsonb('attrs').$type<{ brand?: string }>().notNull().default({}), // $type is only a type, no validation
  createdAt: createdAt(),
}, (t) => [
  unique('products_sku_uq').on(t.tenantId, t.sku),
  unique('products_tenant_id_uq').on(t.tenantId, t.id), // target for composite FKs
  check('products_price_ck', sql`${t.priceMinor} >= 0`),
  check('products_stock_ck', sql`${t.stock} >= 0`),
]);

export const orders = pgTable('orders', {
  id: id(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  status: text('status', { enum: ['open', 'paid', 'void'] }).notNull().default('open'),
  totalMinor: bigint('total_minor', { mode: 'number' }).notNull().default(0),
  createdAt: createdAt(),
}, (t) => [
  unique('orders_tenant_id_uq').on(t.tenantId, t.id),
  // the enum above only creates a TS type; the CHECK is the actual rule in the DB
  check('orders_status_ck', sql`${t.status} in ('open', 'paid', 'void')`),
  index('orders_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
]);

export const orderItems = pgTable('order_items', {
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id').notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(), // price at time of sale
}, (t) => [
  primaryKey({ columns: [t.orderId, t.productId] }),
  foreignKey({ name: 'order_items_order_fk', columns: [t.tenantId, t.orderId],
    foreignColumns: [orders.tenantId, orders.id] }).onDelete('cascade'),
  foreignKey({ name: 'order_items_product_fk', columns: [t.tenantId, t.productId],
    foreignColumns: [products.tenantId, products.id] }),
  check('order_items_qty_ck', sql`${t.quantity} > 0`),
]);

// Only used by db.query, does NOT create FKs
export const ordersRelations = relations(orders, ({ many }) => ({ items: many(orderItems) }));
export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  product: one(products, { fields: [orderItems.productId], references: [products.id] }),
}));

export type Product = typeof products.$inferSelect;
export type NewProduct = typeof products.$inferInsert;
```

The connection, a type for transactions, and the drizzle-kit config (commands: `npx drizzle-kit generate --name add_stock`, `npx drizzle-kit migrate`):

```ts
// src/db/client.ts
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

export const createDb = (pool: Pool) =>
  drizzle({ client: pool, schema, logger: process.env.NODE_ENV !== 'production' });

export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
```

```ts
// drizzle.config.ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  // the owner role used for migrations, connecting directly to Postgres (not through PgBouncer)
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL! },
});
```

The query builder, a relational query, and the traps:

```ts
// src/orders/orders.queries.ts
import { and, count, desc, eq, gte } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { orderItems, orders } from '../db/schema.js';

export async function paidOrdersReport(db: Db, tenantId: string, from: Date) {
  return db
    .select({ id: orders.id, totalMinor: orders.totalMinor, lines: count(orderItems.productId) })
    .from(orders)
    .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(and(eq(orders.tenantId, tenantId), eq(orders.status, 'paid'), gte(orders.createdAt, from)))
    .groupBy(orders.id)
    .orderBy(desc(orders.createdAt))
    .limit(50);
}

export async function orderDetail(db: Db, tenantId: string, orderId: string) {
  return db.query.orders.findFirst({
    where: (o, { and, eq }) => and(eq(o.id, orderId), eq(o.tenantId, tenantId)), // always include the tenant
    with: { items: { with: { product: { columns: { sku: true, name: true } } } } },
  });
}

// TRAP: and() ignores undefined. and(q ? ilike(...) : undefined) with an empty q means NO WHERE at all.
// Common BUG: a missing await. Drizzle queries are "lazy" and only run when awaited/then-ed.
// db.update(products).set({ stock: 0 }).where(eq(products.id, id));  // does nothing
// A more dangerous BUG: update/delete without .where() applies to EVERY row.
```

A transaction that creates an order: prices come from the DB, stock is decremented atomically, and only `tx` is used:

```ts
// src/orders/create-order.ts
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { orderItems, orders, products } from '../db/schema.js';

type Line = { productId: string; quantity: number };

export async function createOrder(db: Db, tenantId: string, lines: Line[]) {
  return db.transaction(async (tx) => {
    const ids = lines.map((l) => l.productId);
    const rows = await tx.select({ id: products.id, priceMinor: products.priceMinor })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), inArray(products.id, ids)));
    if (rows.length !== new Set(ids).size) throw new Error('PRODUCT_NOT_FOUND');
    const price = new Map(rows.map((r) => [r.id, r.priceMinor])); // never trust prices sent by the client

    // Decrement stock in a fixed id order to avoid deadlocks between concurrent orders
    for (const l of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
      const updated = await tx.update(products)
        .set({ stock: sql`${products.stock} - ${l.quantity}` })
        .where(and(eq(products.id, l.productId), eq(products.tenantId, tenantId),
          gte(products.stock, l.quantity)))
        .returning({ id: products.id });
      if (updated.length === 0) throw new Error('OUT_OF_STOCK'); // throwing = ROLLBACK
    }

    const total = lines.reduce((s, l) => s + price.get(l.productId)! * l.quantity, 0);
    const [order] = await tx.insert(orders)
      .values({ tenantId, totalMinor: total })
      .returning({ id: orders.id });
    await tx.insert(orderItems).values(lines.map((l) => ({
      tenantId, orderId: order.id, productId: l.productId,
      quantity: l.quantity, unitPriceMinor: price.get(l.productId)!,
    })));
    return order;
  });
}
```

Validating input with a schema generated from the table. Use `pick` (an allowlist), not `omit`:

```ts
// src/products/product.schemas.ts
import { createInsertSchema } from 'drizzle-zod'; // Drizzle 1.0: 'drizzle-orm/zod'
import { products } from '../db/schema.js';

export const createProductBody = createInsertSchema(products, {
  sku: (s) => s.regex(/^[A-Z0-9-]{3,32}$/),
  name: (s) => s.min(1).max(200),
  priceMinor: (s) => s.int().nonnegative(),
}).pick({ sku: true, name: true, priceMinor: true, attrs: true });
// If you use createInsertSchema(products) as is, the client can send tenantId, stock, id:
// a mass assignment bug. With omit(), columns added later automatically become "client-writable".
```

Drizzle in NestJS is just a regular provider:

```ts
// src/db/drizzle.module.ts
import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { createDb } from './client.js';

export const PG_POOL = Symbol('PG_POOL');
export const DRIZZLE = Symbol('DRIZZLE');

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new Pool({ connectionString: config.getOrThrow('DATABASE_URL'), max: 10 }),
    },
    { provide: DRIZZLE, inject: [PG_POOL], useFactory: (pool: Pool) => createDb(pool) },
  ],
  exports: [DRIZZLE],
})
export class DrizzleModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  onApplicationShutdown() {
    return this.pool.end();
  }
}
// In a service: constructor(@Inject(DRIZZLE) private readonly db: Db) {}
```

## Common mistakes

- **Forgetting `await`**: the query never runs, and nothing tells you.
- **`db.update()`/`db.delete()` without `.where()`**, or `where(and(...))` where every condition is `undefined`. Both touch the entire table. Enable the ESLint rules from `eslint-plugin-drizzle` (`enforce-update-with-where`, `enforce-delete-with-where`).
- **Using `db` instead of `tx`** inside `db.transaction()`.
- **Using `createInsertSchema(table)` directly for the request body**: the client can write `tenantId`, `id`, `stock`.
- **Declaring `relations()` without a real FK**, or a text `enum` without a `CHECK`, and assuming the DB is protected.
- **`drizzle-kit push` to staging/production**, or editing a migration file that has already been merged.
- **Accepting a wrong "rename" answer in `generate`**, or committing a SQL file with `DROP COLUMN` without reading it.
- **`sql.raw()` with user input**, for example for a sort parameter.
- **`timestamp()` without `withTimezone: true`**, or `bigint` in `number` mode for values that can exceed 2^53.

## Interview questions

**1. Why choose Drizzle over Prisma? When would you choose Prisma?**

> Hint: Drizzle: the schema is TypeScript, no generate step, predictable SQL, lightweight (good for serverless/edge), can do almost everything SQL can, supports declaring RLS policies. Prisma: great DX, a DSL schema that's easy for newcomers to read, a large ecosystem, but highly abstract, and complex queries have to drop down to raw SQL. Choose Prisma when the team has little SQL experience and the domain is mostly CRUD. Mention Drizzle's risk: the API still changes on the way to 1.0.

**2. How do the query builder and the relational query API differ? What SQL do they generate?**

> Hint: The query builder maps 1-to-1 to SQL, returns flat rows, and is used for joins/aggregates/updates. A relational query generates **one** SQL statement, aggregates nested relations as JSON, returns nested objects, no N+1. Downsides: the SQL can get very heavy with deep relations, and `relations()` is just metadata, not an FK. Verify with the logger and `EXPLAIN`.

**3. Describe the drizzle-kit migration workflow from a dev machine to production. Why not use `push`?**

> Hint: Change the schema, `generate`, read and adjust the SQL file (add `lock_timeout`, split out `CONCURRENTLY`, expand/contract), commit, review. CI runs `migrate` against a temporary DB and runs the tests. Deployment runs `migrate` as a separate step with the owner role, connecting directly to the DB, and only then rolls out the code. `push` has no history, can't be reviewed, can't do backfills, and can drop data.

**4. Transactions in Drizzle: what are the common mistakes, and how do you share a transaction across several services?**

> Hint: Using `db` instead of `tx`, calling external I/O inside the transaction, not retrying `40001`, forgetting `await` (the statement never runs, and the transaction still commits as if it succeeded). Sharing: pass `tx` (typed as `Tx`) as a parameter, or use `AsyncLocalStorage` (`@nestjs-cls/transactional`) so repositories pick up the current transaction themselves. A nested `tx.transaction()` is a savepoint.

**5. How do you use `drizzle-zod` without creating a vulnerability?**

> Hint: Generate schemas from tables to avoid duplicate definitions, then refine with extra rules (regex, min/max). Always `pick` the fields the client may write; don't use the raw insert schema and don't use `omit`, because sensitive columns (`tenantId`, `role`, `stock`) become writable. `tenantId` comes from the authentication context, never from the body.

## Exercises

1. Write a Drizzle schema for `customers` with soft delete and a partial unique index on `(tenant_id, lower(email)) WHERE deleted_at IS NULL`. Run `generate` and compare the SQL file with SQL you write yourself.
2. Write `orderDetail` with the query builder (JOIN + grouping in JS), and compare its SQL and `EXPLAIN` with the relational query version.
3. Rename the column `products.name` to `title` with expand/contract using drizzle-kit: three migrations (`generate` and `generate --custom`), without a direct rename.
4. Enable `eslint-plugin-drizzle`, run it on a project with AI-generated code, and fix every violation it finds.

## Further reading

- [Drizzle: Schema declaration](https://orm.drizzle.team/docs/sql-schema-declaration) and [Indexes & Constraints](https://orm.drizzle.team/docs/indexes-constraints)
- [Drizzle: Select](https://orm.drizzle.team/docs/select) and [Relational queries](https://orm.drizzle.team/docs/rqb)
- [Drizzle: Transactions](https://orm.drizzle.team/docs/transactions)
- [Drizzle: Migrations](https://orm.drizzle.team/docs/migrations) and [drizzle-kit overview](https://orm.drizzle.team/docs/kit-overview)
- [Drizzle: sql operator](https://orm.drizzle.team/docs/sql)
- [Drizzle: v0 → v1 changes](https://orm.drizzle.team/docs/v0-v1-changes)
