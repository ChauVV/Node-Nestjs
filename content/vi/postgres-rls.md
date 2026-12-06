## Mục tiêu

- Hiểu Row-Level Security (RLS) làm gì, và vì sao nó là lớp phòng thủ thứ hai cho SaaS multi-tenant chứ không thay thế điều kiện `tenant_id` trong code.
- Viết policy đúng: `ENABLE`/`FORCE`, `USING` và `WITH CHECK`, policy theo từng lệnh, permissive và restrictive.
- Nắm các trường hợp RLS **bị bỏ qua**: superuser, `BYPASSRLS`, chủ bảng, view, hàm `SECURITY DEFINER`, kiểm tra FK.
- Truyền tenant vào database an toàn với `set_config(..., true)` trong transaction, và hiểu vì sao `SET` ở mức session làm rò dữ liệu qua connection pool.
- Tích hợp với Drizzle và NestJS, giữ hiệu năng, và viết test chứng minh tenant A không đọc được dữ liệu tenant B.

## Khái niệm

Trong mô hình shared schema (mọi tenant chung bảng, phân biệt bằng `tenant_id`, xem bài Kiến trúc SaaS multi-tenant), chỉ cần **một** query quên `WHERE tenant_id = $1` là khách hàng này thấy dữ liệu của khách hàng khác. Với code do AI sinh, nhiều endpoint, nhiều người review, sớm muộn sẽ có một query như vậy. RLS đưa luật cách ly vào chính PostgreSQL: mọi câu lệnh trên bảng đều bị thêm điều kiện của policy, bất kể app viết gì.

### RLS hoạt động thế nào

- `ALTER TABLE t ENABLE ROW LEVEL SECURITY`: từ giờ, với role chịu RLS, chỉ những dòng thoả policy mới thấy được hoặc sửa được. **Bật RLS mà chưa có policy nào thì mặc định từ chối tất cả.**
- Nhiều policy **permissive** (mặc định) được nối bằng `OR`. Policy **restrictive** được nối bằng `AND` với kết quả đó, dùng để thêm luật bắt buộc (ví dụ "chỉ dòng chưa xoá").
- `ALTER TABLE t FORCE ROW LEVEL SECURITY`: áp RLS cả cho **chủ bảng**. Không có `FORCE`, chủ bảng bỏ qua RLS.
- Superuser và role có thuộc tính `BYPASSRLS` **luôn** bỏ qua RLS, kể cả khi có `FORCE`.

### USING và WITH CHECK

| Lệnh | `USING` (dòng hiện có) | `WITH CHECK` (dòng mới) |
|---|---|---|
| `SELECT` | Lọc dòng được thấy | - |
| `INSERT` | - | Dòng chèn vào phải thoả, nếu không thì lỗi `42501` |
| `UPDATE` | Lọc dòng được phép sửa | Dòng sau khi sửa phải thoả (chặn "chuyển" dòng sang tenant khác) |
| `DELETE` | Lọc dòng được phép xoá | - |

Hai hệ quả quan trọng khi review code:

- `UPDATE`/`DELETE` vào dòng của tenant khác **không báo lỗi**, chỉ ảnh hưởng 0 dòng. App phải kiểm tra số dòng bị ảnh hưởng và trả 404, nếu không sẽ trả "thành công" cho một thao tác không xảy ra.
- Policy `FOR ALL` chỉ có `USING` thì `USING` được dùng luôn làm `WITH CHECK`. Policy riêng cho `UPDATE` mà quên `WITH CHECK` cũng vậy. Viết rõ cả hai để người đọc không phải nhớ luật ngầm.

`INSERT ... RETURNING` và `UPDATE ... RETURNING` còn cần policy `SELECT` cho phép thấy dòng kết quả. Nếu policy `SELECT` hẹp hơn policy ghi, câu lệnh sẽ lỗi dù dòng hợp lệ.

### Ai bị RLS áp dụng

| Role | RLS có tác dụng? | Dùng cho |
|---|---|---|
| `postgres` (superuser) | Không | Quản trị. Không bao giờ dùng cho app |
| `app_owner` (chủ bảng, chạy migration) | Không, trừ khi `FORCE` | drizzle-kit migrate, kết nối thẳng DB |
| `app_user` (`NOBYPASSRLS`, chỉ có `GRANT` DML) | Có | Mọi request của API |
| `app_admin` (`BYPASSRLS`) | Không | Job xuyên tenant có kiểm soát (báo cáo hệ thống, billing) |

Bẫy phổ biến nhất: app và test đều kết nối bằng user `postgres` mặc định của Docker. Policy viết sai hay đúng thì test vẫn xanh, vì superuser không bị RLS. Những đường khác cũng **bỏ qua** RLS:

- **View** chạy với quyền của **chủ view**. View do `app_owner` tạo sẽ trả mọi tenant, trừ khi tạo với `WITH (security_invoker = true)` (PG 15+).
- **Hàm `SECURITY DEFINER`** chạy với quyền của người tạo hàm.
- **Kiểm tra FK và unique** không đi qua RLS. `UNIQUE (sku)` toàn cục cho phép tenant A dò ra SKU của tenant B qua lỗi trùng. Dùng `UNIQUE (tenant_id, sku)` và FK kép (xem bài Thiết kế schema PostgreSQL: chuẩn hoá, constraint, JSONB).

### Truyền tenant vào policy

Policy cần biết "tenant hiện tại". Cách phổ biến là một biến cấu hình tự đặt tên, đặt bằng `set_config('app.tenant_id', $1, true)`. Tham số thứ ba `true` nghĩa là **chỉ có hiệu lực trong transaction hiện tại**, tự mất khi `COMMIT`/`ROLLBACK`.

Vì sao không dùng `SET app.tenant_id = '...'` ở mức session: connection được **tái sử dụng**. Với `pg.Pool`, connection trả về pool vẫn mang giá trị cũ. Request tiếp theo quên đặt tenant (hoặc lỗi trước khi kịp đặt) sẽ chạy với tenant của request trước. Với PgBouncer transaction mode còn tệ hơn: client khác hoàn toàn nhận server connection đó. Đây là lỗ hổng rò dữ liệu giữa tenant, rất khó tái hiện vì chỉ xảy ra khi có tải.

Thêm vài chi tiết:

- `SET LOCAL` không nhận tham số bind (`$1`), nên phải ghép chuỗi. Dùng `set_config()` để giữ query tham số hoá.
- `set_config(..., true)` **ngoài transaction** chỉ sống trong câu lệnh đó. Gọi nó qua `db.execute()` rồi query tiếp bằng `db` (connection khác, không transaction) là vô tác dụng. Code AI sinh hay mắc đúng lỗi này.
- Đọc bằng `current_setting('app.tenant_id', true)`: tham số `true` (missing_ok) trả `NULL` khi chưa đặt thay vì lỗi. Sau khi đã từng đặt trong session, giá trị "trống" có thể là chuỗi rỗng, nên bọc `nullif(..., '')`. Kết quả `NULL` làm điều kiện `tenant_id = NULL` sai với mọi dòng: **fail closed**, không thấy gì, thay vì thấy tất cả.
- RLS chặn được lỗi "quên WHERE", nhưng **không** chặn được SQL injection: kẻ tấn công chạy được SQL tuỳ ý thì cũng gọi được `set_config` với tenant khác. Vẫn phải tham số hoá mọi query.

### Hiệu năng của policy

- Policy là một điều kiện được thêm vào mọi query. Index bắt đầu bằng `tenant_id` (bài PostgreSQL nâng cao: query plan, thiết kế index, lock) là bắt buộc, nếu không mỗi query thành Seq Scan có Filter.
- Bọc hàm trong subquery: `tenant_id = (SELECT app_current_tenant())`. Planner tính nó một lần (InitPlan) thay vì có thể gọi lại cho từng dòng.
- Tránh policy chạy subquery theo từng dòng, ví dụ `EXISTS (SELECT 1 FROM memberships WHERE user_id = ... AND tenant_id = t.tenant_id)` trên bảng lớn. Nếu bắt buộc phải kiểm tra membership, làm việc đó **một lần** ở tầng xác thực rồi đặt `app.tenant_id`.
- Hàm và operator trong `WHERE` của bạn không được đánh dấu `LEAKPROOF` thì planner phải áp policy trước chúng. Thường không sao nếu index có `tenant_id` đứng đầu, nhưng giải thích được một số plan "lạ".
- `EXPLAIN` phải chạy **bằng `app_user`** sau khi đặt tenant. Chạy bằng superuser, bạn sẽ thấy một plan không có policy.

### RLS với Drizzle và NestJS

Mỗi request cần: một transaction, `set_config` ở câu đầu tiên, mọi query dùng `tx` của transaction đó. Trong NestJS, tenant lấy từ JWT đã xác thực (không bao giờ từ header hay body do client gửi), lưu vào context của request bằng `AsyncLocalStorage` (thư viện `nestjs-cls`), và một service `TenantDb.run(fn)` bọc phần còn lại. Cái giá: connection bị giữ suốt thời gian handler chạy trong transaction, nên handler phải ngắn và không gọi API ngoài bên trong `run`.

Drizzle khai báo được policy ngay trong schema (`pgPolicy`, `pgRole`), drizzle-kit sinh `CREATE POLICY` và tự `ENABLE` RLS cho bảng có policy (bảng chưa có policy thì dùng `.enableRLS()` ở 0.x, `pgTable.withRLS()` ở 1.0). Những thứ như `FORCE ROW LEVEL SECURITY`, `GRANT`, hàm `app_current_tenant()` thì viết trong một migration `--custom` để chắc chắn có trong DB.

## Ví dụ

Role và quyền. Chạy một lần bằng superuser, sau đó migration chạy bằng `app_owner`:

```sql
-- db/roles.sql
CREATE ROLE app_owner LOGIN PASSWORD 'change-me';            -- chủ bảng, chạy migration
CREATE ROLE app_user  LOGIN PASSWORD 'change-me' NOBYPASSRLS; -- API kết nối bằng role này
GRANT CREATE ON SCHEMA public TO app_owner;                  -- PG 15+ không còn cấp mặc định
GRANT USAGE ON SCHEMA public TO app_user;

-- Mọi bảng app_owner tạo sau này tự cấp quyền DML cho app_user
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
-- app_user KHÔNG có quyền ALTER/DROP/TRUNCATE và không sở hữu bảng nào
```

Hàm lấy tenant hiện tại và policy:

```sql
-- drizzle/0007_rls.sql (migration --custom)
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;  -- áp cả cho app_owner
CREATE POLICY products_tenant_isolation ON products
  AS PERMISSIVE FOR ALL TO app_user
  USING      (tenant_id = (SELECT app_current_tenant()))
  WITH CHECK (tenant_id = (SELECT app_current_tenant()));

-- Policy theo từng lệnh: chỉ xoá được đơn còn 'open'
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY orders_select ON orders FOR SELECT TO app_user
  USING (tenant_id = (SELECT app_current_tenant()));
CREATE POLICY orders_insert ON orders FOR INSERT TO app_user
  WITH CHECK (tenant_id = (SELECT app_current_tenant()));
CREATE POLICY orders_update ON orders FOR UPDATE TO app_user
  USING      (tenant_id = (SELECT app_current_tenant()))
  WITH CHECK (tenant_id = (SELECT app_current_tenant()));
CREATE POLICY orders_delete ON orders FOR DELETE TO app_user
  USING (tenant_id = (SELECT app_current_tenant()) AND status = 'open');

-- Tuỳ chọn: insert không cần truyền tenant_id
ALTER TABLE orders ALTER COLUMN tenant_id SET DEFAULT app_current_tenant();
```

Cùng policy đó khai báo trong schema Drizzle (0.x):

```ts
// src/db/schema.ts (trích)
import { sql } from 'drizzle-orm';
import { pgPolicy, pgRole, pgTable, text, uuid } from 'drizzle-orm/pg-core';

export const appUser = pgRole('app_user').existing(); // role đã có, drizzle-kit không quản lý
const currentTenant = sql`(select app_current_tenant())`;

export const products = pgTable('products', {
  id: uuid('id').primaryKey().default(sql`uuidv7()`),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
}, (t) => [
  pgPolicy('products_tenant_isolation', {
    as: 'permissive', for: 'all', to: appUser,
    using: sql`${t.tenantId} = ${currentTenant}`,
    withCheck: sql`${t.tenantId} = ${currentTenant}`,
  }),
]); // drizzle-kit tự ENABLE RLS vì bảng có policy; FORCE viết trong migration --custom
```

Wrapper transaction theo tenant, và cách dùng trong NestJS:

```ts
// src/tenancy/tenant-db.ts
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ClsService } from 'nestjs-cls';
import type { Db, Tx } from '../db/client.js';
import { DRIZZLE } from '../db/drizzle.module.js';

export function withTenant<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    // true = chỉ trong transaction này; tham số hoá, không ghép chuỗi
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

@Injectable()
export class TenantDb {
  constructor(@Inject(DRIZZLE) private readonly db: Db, private readonly cls: ClsService) {}

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    // tenantId được AuthGuard đặt vào CLS sau khi xác thực JWT: cls.set('tenantId', payload.tid)
    const tenantId = this.cls.get<string | undefined>('tenantId');
    if (!tenantId) throw new ForbiddenException('Missing tenant context');
    return withTenant(this.db, tenantId, fn);
  }
}
```

```ts
// src/products/products.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { products } from '../db/schema.js';
import { TenantDb } from '../tenancy/tenant-db.js';

@Injectable()
export class ProductsService {
  constructor(private readonly tenantDb: TenantDb) {}

  list() {
    return this.tenantDb.run((tx) => tx.select().from(products).limit(50)); // RLS tự lọc tenant
  }

  async rename(id: string, name: string) {
    const rows = await this.tenantDb.run((tx) =>
      tx.update(products).set({ name }).where(eq(products.id, id)).returning({ id: products.id }));
    // Dòng của tenant khác: RLS lọc mất, 0 dòng, KHÔNG có lỗi. Phải tự trả 404.
    if (rows.length === 0) throw new NotFoundException();
  }
}
```

Test cách ly tenant trên Postgres thật, kết nối bằng `app_user` (seed bằng `app_owner`):

```ts
// test/rls.int-spec.ts
import { Pool } from 'pg';
import { createDb } from '../src/db/client.js';
import { products } from '../src/db/schema.js';
import { withTenant } from '../src/tenancy/tenant-db.js';

const db = createDb(new Pool({ connectionString: process.env.APP_USER_DATABASE_URL }));
const A = '01930000-0000-7000-8000-00000000000a'; // đã seed: mỗi tenant có vài sản phẩm
const B = '01930000-0000-7000-8000-00000000000b';
const pgCode = (e: any) => e?.cause?.code ?? e?.code; // Drizzle bọc lỗi pg trong cause

it('A chỉ thấy sản phẩm của A', async () => {
  const rows = await withTenant(db, A, (tx) => tx.select().from(products));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => r.tenantId === A)).toBe(true);
});

it('A không insert được dòng mang tenant_id của B', async () => {
  const err = await withTenant(db, A, (tx) =>
    tx.insert(products).values({ tenantId: B, name: 'x' })).catch((e) => e);
  expect(pgCode(err)).toBe('42501'); // new row violates row-level security policy
});

it('không có tenant context thì không thấy gì (fail closed)', async () => {
  expect(await db.select().from(products)).toHaveLength(0);
});
```

Kiểm tra trong CI rằng không bảng nào có `tenant_id` mà quên bật RLS:

```sql
-- db/checks/rls-coverage.sql (CI fail nếu trả về dòng nào)
SELECT c.relname
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r'
   AND EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
   AND NOT (c.relrowsecurity AND c.relforcerowsecurity);
```

## Lỗi thường gặp

- **App hoặc test kết nối bằng superuser hoặc chủ bảng.** RLS không có tác dụng, test vẫn xanh.
- **`SET app.tenant_id` ở mức session**, hoặc `set_config(..., false)`. Tenant rò sang request sau trên cùng connection.
- **`set_config(..., true)` ngoài transaction**, hoặc query bằng `db` thay vì `tx` sau khi đặt tenant.
- **Lấy tenant từ header `X-Tenant-Id` do client gửi** mà không kiểm tra user có thuộc tenant đó.
- **Policy `current_setting('app.tenant_id')::uuid` không có `missing_ok` và `nullif`**: lỗi khó hiểu khi chưa đặt tenant, hoặc lỗi cast chuỗi rỗng.
- **Quên `FORCE`** rồi chạy job bằng role chủ bảng, hoặc tạo **view** không có `security_invoker`.
- **Tin vào RLS cho `UPDATE`/`DELETE`** mà không kiểm tra số dòng bị ảnh hưởng.
- **Thêm bảng mới có `tenant_id` mà quên bật RLS.** Cần kiểm tra tự động trong CI như ví dụ trên.
- **Policy có subquery theo từng dòng** hoặc thiếu index `tenant_id`, làm mọi query chậm đi sau khi bật RLS.

## Câu hỏi phỏng vấn

**1. App đã lọc theo `tenant_id` trong mọi query. Vì sao vẫn cần RLS?**

> Gợi ý: Phòng thủ nhiều lớp. Chỉ cần một query quên điều kiện (code mới, code AI sinh, script báo cáo, endpoint export) là rò dữ liệu giữa khách hàng, loại sự cố nghiêm trọng nhất của SaaS. RLS đưa luật vào DB, áp cho mọi câu lệnh của role app. Vẫn giữ điều kiện trong code (rõ ràng, giúp planner, đúng khi chạy bằng role admin). Nêu giới hạn: không chặn SQL injection, không áp cho superuser/`BYPASSRLS`/chủ bảng, FK và unique bỏ qua RLS.

**2. Vì sao app không được kết nối bằng role chủ bảng? `FORCE ROW LEVEL SECURITY` để làm gì?**

> Gợi ý: Chủ bảng mặc định bỏ qua RLS, superuser và `BYPASSRLS` luôn bỏ qua. Tách role: `app_owner` chạy migration, `app_user` chỉ có DML cho API, `app_admin` có `BYPASSRLS` cho job xuyên tenant có audit. `FORCE` làm chủ bảng cũng chịu RLS, phòng trường hợp ai đó chạy job bằng role owner.

**3. Truyền tenant ID vào policy thế nào? Có vấn đề gì với connection pool và PgBouncer?**

> Gợi ý: Mỗi request một transaction, câu đầu tiên `SELECT set_config('app.tenant_id', $1, true)`, policy đọc `nullif(current_setting('app.tenant_id', true), '')::uuid`. `is_local = true` làm giá trị mất khi transaction kết thúc. `SET` ở mức session tồn tại trên connection, connection được tái sử dụng bởi request khác (pg Pool) hoặc client khác (PgBouncer transaction mode), nên tenant bị rò. `SET LOCAL` không nhận bind param.

**4. `USING` khác `WITH CHECK` thế nào? Chuyện gì xảy ra khi tenant A update dòng của tenant B?**

> Gợi ý: `USING` lọc dòng hiện có được thấy/sửa/xoá, `WITH CHECK` kiểm tra dòng mới khi insert/update. Update dòng của B: dòng bị lọc bởi `USING`, ảnh hưởng 0 dòng, không có lỗi. Update dòng của A sang `tenant_id = B`: bị `WITH CHECK` chặn với lỗi `42501`. App phải kiểm tra số dòng và trả 404.

**5. Bật RLS làm query chậm đi. Bạn kiểm tra và tối ưu thế nào?**

> Gợi ý: `EXPLAIN (ANALYZE, BUFFERS)` bằng `app_user` sau khi đặt tenant. Index có `tenant_id` đứng đầu. Bọc hàm trong `(SELECT ...)` để thành InitPlan. Tránh subquery theo từng dòng trong policy, đưa kiểm tra membership lên tầng xác thực. Hàm helper khai báo `STABLE`. Để ý điều kiện dùng hàm không `LEAKPROOF`.

**6. Làm sao chứng minh tenant A không đọc được dữ liệu tenant B, và giữ điều đó đúng khi codebase lớn lên?**

> Gợi ý: Integration test trên Postgres thật, kết nối bằng `app_user`: đọc, insert với `tenant_id` khác, update/delete dòng khác tenant, không có tenant context. Thêm kiểm tra CI từ `pg_class` (`relrowsecurity`, `relforcerowsecurity`) cho mọi bảng có `tenant_id`. Kiểm tra view có `security_invoker`, hàm `SECURITY DEFINER`. Có thể thêm test property-based sinh request ngẫu nhiên giữa hai tenant.

## Bài tập

1. Dựng Postgres bằng Docker với ba role `app_owner`, `app_user`, `app_admin`. Bật RLS cho `products`, `orders`, `order_items`. Chứng minh bằng `psql` rằng mỗi role thấy số dòng khác nhau.
2. Viết script dùng `pg.Pool` với `max: 1`: request 1 chạy `SET app.tenant_id` (session), request 2 không đặt tenant. Cho thấy request 2 đọc được dữ liệu tenant của request 1, rồi sửa bằng `withTenant`.
3. Tạo view `order_summaries` bằng `app_owner`, cho thấy nó trả dữ liệu mọi tenant khi `app_user` đọc, rồi sửa bằng `security_invoker`.
4. Viết bộ test RLS cho mọi bảng có `tenant_id` trong project NestJS của bạn, và thêm query kiểm tra `rls-coverage.sql` vào pipeline CI.

## Đọc thêm

- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL: CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)
- [PostgreSQL: Configuration settings functions (`set_config`, `current_setting`)](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADMIN-SET)
- [Drizzle: Row-Level Security](https://orm.drizzle.team/docs/rls)
- [nestjs-cls](https://papooch.github.io/nestjs-cls/)
- [AWS: Multi-tenant data isolation with PostgreSQL Row Level Security](https://aws.amazon.com/blogs/database/multi-tenant-data-isolation-with-postgresql-row-level-security/)
