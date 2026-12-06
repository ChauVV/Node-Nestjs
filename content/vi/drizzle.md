## Mục tiêu

- Khai báo schema PostgreSQL bằng TypeScript với `pgTable`: constraint, index, FK kép có `tenant_id`, và suy ra type bằng `$inferSelect`/`$inferInsert`.
- Biết khi nào dùng query builder kiểu SQL, khi nào dùng relational query API, và SQL mà mỗi cách sinh ra.
- Viết transaction đúng, dùng `sql` template an toàn, validate input bằng schema Zod sinh từ bảng.
- Dùng `drizzle-kit generate`/`migrate` trong quy trình review và CI, và hiểu vì sao không `push` lên production.
- Gắn Drizzle vào NestJS như một provider, và so sánh với Prisma, TypeORM.

## Khái niệm

**Drizzle ORM** là một lớp mỏng trên SQL: schema viết bằng TypeScript, query builder gần như ánh xạ 1-1 sang SQL, type được suy ra trực tiếp từ schema mà không cần bước generate. Câu khẩu hiệu "if you know SQL, you know Drizzle" đúng theo cả hai chiều: Drizzle không che SQL cho bạn, nên bạn vẫn phải hiểu những gì ở bài Thiết kế schema PostgreSQL: chuẩn hoá, constraint, JSONB.

Về phiên bản: production hiện phổ biến dòng 0.x, còn Drizzle 1.0 đang ở giai đoạn release candidate với vài thay đổi lớn (bảng ở cuối phần này). Ví dụ trong bài dùng API 0.x.

### Schema là nguồn sự thật

- `pgTable(name, columns, (t) => [...])`: tham số thứ ba trả về **mảng** constraint và index (`unique`, `check`, `foreignKey`, `index`, `uniqueIndex`, và `pgPolicy` cho RLS).
- Tên trong TypeScript (`tenantId`) và tên cột (`'tenant_id'`) tách biệt. Luôn ghi tên cột rõ ràng để migration không phụ thuộc vào cấu hình casing.
- **`relations()` không phải foreign key.** Nó chỉ cho relational query API biết cách JOIN. FK thật phải khai báo bằng `.references()` hoặc `foreignKey()`. AI rất hay khai báo `relations` rồi tưởng DB đã có ràng buộc.
- `.$type<T>()` chỉ ép type ở TypeScript (hay dùng cho `jsonb`), không validate gì lúc runtime.
- `.$defaultFn()` và `.$onUpdate()` chạy **ở app**, không nằm trong DB. Script SQL hay service khác ghi vào bảng sẽ bỏ qua chúng. Default quan trọng nên đặt bằng ``.default(sql`...`)`` hoặc trigger.

### Type inference

`typeof products.$inferSelect` là type của một dòng đọc ra, `typeof products.$inferInsert` là type khi insert (cột có default hoặc nullable thành optional). Một vài chi tiết map kiểu cần nhớ: `numeric` trả về `string`, `bigint` cần chọn `mode: 'number'` (mất chính xác khi vượt 2^53) hoặc `mode: 'bigint'` (`JSON.stringify` không serialize được), `timestamp` cần `withTimezone: true` để thành `timestamptz`.

### Query builder hay relational query API

| | Query builder (`db.select()...`) | Relational queries (`db.query.orders.findMany`) |
|---|---|---|
| Phong cách | Gần SQL: `from`, `join`, `where`, `groupBy` | Giống Prisma: `with`, `columns`, `where` |
| SQL sinh ra | Đúng câu bạn viết | **Một** câu SQL, quan hệ lồng nhau gom bằng JSON (lateral join/subquery) |
| Kết quả JOIN | Dòng phẳng, tự gom nếu cần | Object lồng nhau, sẵn sàng trả về API |
| Hợp với | Báo cáo, aggregate, update/delete, query cần tối ưu | Đọc một entity cùng các quan hệ để trả về API |

Cả hai đều không có N+1. Nhưng relational query lồng sâu có thể thành một câu SQL rất nặng, nên vẫn phải xem `EXPLAIN` (bật `logger: true` để in SQL).

### Transaction

`db.transaction(async (tx) => { ... }, { isolationLevel: 'serializable' })`. Ném lỗi bên trong thì ROLLBACK, `tx.rollback()` cũng là ném lỗi. Gọi `tx.transaction()` lồng nhau tạo `SAVEPOINT`. Ba lỗi kinh điển, cả ba đều hay gặp trong code AI sinh ra:

- Dùng `db` thay vì `tx` bên trong callback: câu lệnh chạy trên **connection khác**, ngoài transaction. Với RLS, nó còn chạy mà không có tenant context.
- Gọi HTTP, LLM, gửi email bên trong transaction (giữ lock và connection).
- Truyền `tx` qua nhiều tầng service thủ công rồi quên ở một chỗ. Dự án lớn dùng `AsyncLocalStorage`, ví dụ `@nestjs-cls/transactional` có adapter cho Drizzle.

### Migration với drizzle-kit

| Lệnh | Làm gì | Dùng ở đâu |
|---|---|---|
| `generate` | So schema với snapshot lần trước, sinh file SQL mới | Dev, rồi commit file SQL để review |
| `generate --custom` | Sinh file SQL rỗng để tự viết (backfill, index `CONCURRENTLY`) | Dev |
| `migrate` | Chạy các file chưa chạy, ghi vào bảng `__drizzle_migrations` | CI/CD, trước khi rollout |
| `push` | Áp schema thẳng vào DB, không sinh file | Chỉ DB local hoặc prototype |
| `pull` | Introspect DB có sẵn thành schema TypeScript | Khi tiếp nhận DB cũ |
| `check` | Kiểm tra xung đột giữa các migration | CI |

Vì sao không `push` lên production: không có file migration để review và lưu vết, không làm được expand/contract hay backfill, có thể chọn drop rồi tạo lại khi bạn đổi tên cột, và mỗi môi trường có thể nhận một chuỗi thay đổi khác nhau. Khi `generate` gặp cột bị đổi tên, nó **hỏi** bạn đó là rename hay tạo cột mới. Trả lời sai là mất dữ liệu, nên luôn đọc file SQL sinh ra. Migrator của Drizzle chạy migration trong transaction, nên `CREATE INDEX CONCURRENTLY` phải tách ra bước riêng.

### `sql` template: khi nào an toàn

- `` sql`lower(${products.name}) = ${q}` ``: cột được chèn thành identifier, **giá trị** thành tham số `$1`. An toàn.
- `sql.raw(str)`: chèn nguyên văn. Với input từ người dùng là SQL injection.
- `sql.identifier(name)`: quote identifier, nhưng vẫn phải whitelist tên được phép.
- ``ilike(products.name, `%${q}%`)`` an toàn với injection, nhưng người dùng gõ `%` hoặc `_` sẽ thành wildcard. Escape nếu cần khớp đúng ký tự.

### Drizzle, Prisma hay TypeORM

| | Drizzle | Prisma | TypeORM |
|---|---|---|---|
| Schema | TypeScript | DSL riêng `schema.prisma` | Class + decorator |
| Type | Suy ra trực tiếp, không generate | Sinh client bằng `prisma generate` | Yếu hơn, nhiều chỗ `any` ngầm |
| Gần SQL | Rất gần, dễ đoán SQL | Trừu tượng cao, có `$queryRaw`/TypedSQL | Trung bình, QueryBuilder riêng |
| Migration | SQL sinh từ diff, sửa được | SQL sinh từ diff, sửa được | Sinh từ entity hoặc tự viết |
| Điểm yếu | API còn thay đổi khi lên 1.0, cộng đồng nhỏ hơn | Ẩn SQL, khó tối ưu query phức tạp | Nhiều bẫy (lazy relation, `save()`), bảo trì chậm |

### Drizzle 1.0 (RC) thay đổi gì

| 0.x | 1.0 |
|---|---|
| `relations(table, ...)` từng bảng, `where: (t, { eq }) => eq(...)` | `defineRelations(schema, (r) => ...)`, `where: { id: 1 }` dạng object |
| `drizzle({ client, schema })` | `drizzle({ client, relations })` |
| Gói `drizzle-zod` | `drizzle-orm/zod` (tương tự cho valibot, typebox, arktype) |
| `.enableRLS()` | `pgTable.withRLS(...)` |
| `drizzle/meta/_journal.json` | Mỗi migration một thư mục, nâng cấp bằng `drizzle-kit up` |

## Ví dụ

Schema cho SaaS kho/POS (rút gọn từ bài Thiết kế schema PostgreSQL):

```ts
// src/db/schema.ts
import { relations, sql } from 'drizzle-orm';
import {
  bigint, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().default(sql`uuidv7()`); // DB sinh, không phải app
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', { id: id(), name: text('name').notNull() });

export const products = pgTable('products', {
  id: id(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
  sku: text('sku').notNull(),
  name: text('name').notNull(),
  priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
  stock: integer('stock').notNull().default(0),
  attrs: jsonb('attrs').$type<{ brand?: string }>().notNull().default({}), // $type chỉ là type, không validate
  createdAt: createdAt(),
}, (t) => [
  unique('products_sku_uq').on(t.tenantId, t.sku),
  unique('products_tenant_id_uq').on(t.tenantId, t.id), // đích cho FK kép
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
  // enum ở trên chỉ tạo type TS; CHECK mới là luật trong DB
  check('orders_status_ck', sql`${t.status} in ('open', 'paid', 'void')`),
  index('orders_tenant_status_created_idx').on(t.tenantId, t.status, t.createdAt.desc()),
]);

export const orderItems = pgTable('order_items', {
  tenantId: uuid('tenant_id').notNull(),
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id').notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(), // giá lúc bán
}, (t) => [
  primaryKey({ columns: [t.orderId, t.productId] }),
  foreignKey({ name: 'order_items_order_fk', columns: [t.tenantId, t.orderId],
    foreignColumns: [orders.tenantId, orders.id] }).onDelete('cascade'),
  foreignKey({ name: 'order_items_product_fk', columns: [t.tenantId, t.productId],
    foreignColumns: [products.tenantId, products.id] }),
  check('order_items_qty_ck', sql`${t.quantity} > 0`),
]);

// Chỉ phục vụ db.query, KHÔNG tạo FK
export const ordersRelations = relations(orders, ({ many }) => ({ items: many(orderItems) }));
export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  product: one(products, { fields: [orderItems.productId], references: [products.id] }),
}));

export type Product = typeof products.$inferSelect;
export type NewProduct = typeof products.$inferInsert;
```

Kết nối, type cho transaction, và cấu hình drizzle-kit (lệnh: `npx drizzle-kit generate --name add_stock`, `npx drizzle-kit migrate`):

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
  // role owner dùng cho migration, kết nối thẳng Postgres (không qua PgBouncer)
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL! },
});
```

Query builder, relational query và các bẫy:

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
    where: (o, { and, eq }) => and(eq(o.id, orderId), eq(o.tenantId, tenantId)), // luôn có tenant
    with: { items: { with: { product: { columns: { sku: true, name: true } } } } },
  });
}

// BẪY: and() bỏ qua undefined. and(q ? ilike(...) : undefined) với q rỗng là KHÔNG còn WHERE.
// BUG hay gặp: thiếu await. Query của Drizzle là "lazy", chỉ chạy khi được await/then.
// db.update(products).set({ stock: 0 }).where(eq(products.id, id));  // không làm gì cả
// BUG nguy hiểm hơn: update/delete không có .where() sẽ áp lên MỌI dòng.
```

Transaction tạo đơn hàng: lấy giá từ DB, trừ kho nguyên tử, và chỉ dùng `tx`:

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
    const price = new Map(rows.map((r) => [r.id, r.priceMinor])); // không tin giá client gửi lên

    // Trừ kho theo thứ tự id cố định để tránh deadlock giữa các đơn đồng thời
    for (const l of [...lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
      const updated = await tx.update(products)
        .set({ stock: sql`${products.stock} - ${l.quantity}` })
        .where(and(eq(products.id, l.productId), eq(products.tenantId, tenantId),
          gte(products.stock, l.quantity)))
        .returning({ id: products.id });
      if (updated.length === 0) throw new Error('OUT_OF_STOCK'); // ném lỗi = ROLLBACK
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

Validate input bằng schema sinh từ bảng. Dùng `pick` (allowlist), đừng dùng `omit`:

```ts
// src/products/product.schemas.ts
import { createInsertSchema } from 'drizzle-zod'; // Drizzle 1.0: 'drizzle-orm/zod'
import { products } from '../db/schema.js';

export const createProductBody = createInsertSchema(products, {
  sku: (s) => s.regex(/^[A-Z0-9-]{3,32}$/),
  name: (s) => s.min(1).max(200),
  priceMinor: (s) => s.int().nonnegative(),
}).pick({ sku: true, name: true, priceMinor: true, attrs: true });
// Nếu dùng createInsertSchema(products) nguyên bản, client gửi được cả tenantId, stock, id:
// lỗi mass assignment. Với omit(), cột thêm sau này sẽ tự động thành "client ghi được".
```

Drizzle trong NestJS là một provider bình thường:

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
// Service dùng: constructor(@Inject(DRIZZLE) private readonly db: Db) {}
```

## Lỗi thường gặp

- **Quên `await`**: query không bao giờ chạy, và không có lỗi nào báo cho bạn.
- **`db.update()`/`db.delete()` thiếu `.where()`**, hoặc `where(and(...))` với mọi điều kiện là `undefined`. Cả hai đều chạm tới toàn bộ bảng. Bật rule ESLint `eslint-plugin-drizzle` (`enforce-update-with-where`, `enforce-delete-with-where`).
- **Dùng `db` thay vì `tx`** trong `db.transaction()`.
- **`createInsertSchema(table)` dùng thẳng cho body request**: client ghi được `tenantId`, `id`, `stock`.
- **Khai báo `relations()` mà không có FK thật**, hoặc text `enum` mà không có `CHECK`, rồi tưởng DB đã được bảo vệ.
- **`drizzle-kit push` lên staging/production**, hoặc sửa file migration đã merge.
- **Chấp nhận câu trả lời "rename" sai của `generate`**, hoặc commit file SQL có `DROP COLUMN` mà không đọc.
- **`sql.raw()` với input người dùng**, ví dụ cho tham số sort.
- **`timestamp()` không có `withTimezone: true`**, hoặc `bigint` mode `number` cho giá trị có thể vượt 2^53.

## Câu hỏi phỏng vấn

**1. Vì sao chọn Drizzle thay vì Prisma? Khi nào bạn chọn Prisma?**

> Gợi ý: Drizzle: schema là TypeScript, không có bước generate, SQL dễ đoán, nhẹ (hợp serverless/edge), làm được hầu hết những gì SQL làm, hỗ trợ khai báo RLS policy. Prisma: DX cao, schema DSL dễ đọc cho người mới, hệ sinh thái lớn, nhưng trừu tượng cao, query phức tạp phải xuống raw SQL. Chọn Prisma khi team ít kinh nghiệm SQL và domain chủ yếu là CRUD. Nhắc rủi ro của Drizzle: API còn thay đổi khi lên 1.0.

**2. Query builder và relational query API khác nhau thế nào? SQL sinh ra ra sao?**

> Gợi ý: Query builder ánh xạ 1-1 sang SQL, trả dòng phẳng, dùng cho join/aggregate/update. Relational query sinh **một** câu SQL, gom quan hệ lồng nhau thành JSON, trả object lồng nhau, không N+1. Nhược: câu SQL có thể rất nặng với quan hệ sâu, và `relations()` chỉ là metadata, không phải FK. Kiểm chứng bằng logger và `EXPLAIN`.

**3. Mô tả quy trình migration với drizzle-kit từ máy dev đến production. Vì sao không dùng `push`?**

> Gợi ý: Sửa schema, `generate`, đọc và chỉnh file SQL (thêm `lock_timeout`, tách `CONCURRENTLY`, expand/contract), commit, review. CI chạy `migrate` trên DB tạm và chạy test. Deploy chạy `migrate` như một bước riêng bằng role owner, kết nối thẳng DB, rồi mới rollout code. `push` không có lịch sử, không review được, không làm được backfill, có thể drop dữ liệu.

**4. Transaction trong Drizzle: những lỗi nào hay gặp, và chia sẻ transaction giữa nhiều service thế nào?**

> Gợi ý: Dùng `db` thay vì `tx`, gọi I/O ngoài trong transaction, không retry `40001`, quên `await` (câu lệnh không bao giờ chạy, transaction vẫn commit như thể thành công). Chia sẻ: truyền `tx` (kiểu `Tx`) làm tham số, hoặc dùng `AsyncLocalStorage` (`@nestjs-cls/transactional`) để repository tự lấy transaction hiện tại. `tx.transaction()` lồng nhau là savepoint.

**5. Bạn dùng `drizzle-zod` thế nào để không gây lỗ hổng?**

> Gợi ý: Sinh schema từ bảng để tránh lặp định nghĩa, refine thêm luật (regex, min/max). Luôn `pick` các field client được ghi, không dùng schema insert nguyên bản và không dùng `omit`, vì cột nhạy cảm (`tenantId`, `role`, `stock`) sẽ thành ghi được. `tenantId` lấy từ context xác thực, không bao giờ lấy từ body.

## Bài tập

1. Viết schema Drizzle cho `customers` có soft delete và partial unique index trên `(tenant_id, lower(email)) WHERE deleted_at IS NULL`. Chạy `generate` và so file SQL với SQL bạn tự viết.
2. Viết `orderDetail` bằng query builder (JOIN + gom trong JS), so sánh SQL và `EXPLAIN` với bản relational query.
3. Đổi tên cột `products.name` thành `title` bằng expand/contract với drizzle-kit: ba migration (`generate` và `generate --custom`), không dùng rename trực tiếp.
4. Bật `eslint-plugin-drizzle`, chạy trên một project có code AI sinh, và sửa mọi vi phạm tìm được.

## Đọc thêm

- [Drizzle: Schema declaration](https://orm.drizzle.team/docs/sql-schema-declaration) và [Indexes & Constraints](https://orm.drizzle.team/docs/indexes-constraints)
- [Drizzle: Select](https://orm.drizzle.team/docs/select) và [Relational queries](https://orm.drizzle.team/docs/rqb)
- [Drizzle: Transactions](https://orm.drizzle.team/docs/transactions)
- [Drizzle: Migrations](https://orm.drizzle.team/docs/migrations) và [drizzle-kit overview](https://orm.drizzle.team/docs/kit-overview)
- [Drizzle: sql operator](https://orm.drizzle.team/docs/sql)
- [Drizzle: v0 → v1 changes](https://orm.drizzle.team/docs/v0-v1-changes)
