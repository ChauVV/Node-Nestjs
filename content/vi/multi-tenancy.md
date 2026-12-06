## Mục tiêu

- So sánh ba mô hình lưu dữ liệu của SaaS multi-tenant (pool, schema-per-tenant, database-per-tenant) và mô hình lai, chọn được mô hình theo yêu cầu cô lập, chi phí và vận hành.
- Xác định tenant của một request (subdomain, header, JWT claim) và **kiểm chứng** user thật sự thuộc tenant đó.
- Lan truyền tenant context qua `AsyncLocalStorage`/`nestjs-cls`, kể cả sang queue và job nền.
- Cô lập theo chiều sâu: guard, repository, constraint trong DB, RLS, cache key, queue, storage.
- Xử lý các vấn đề vận hành: noisy neighbour, quota, cấu hình theo tenant, migration, xuất/xoá dữ liệu, và test rò rỉ giữa tenant.

## Khái niệm

**Tenant** là một khách hàng của SaaS, thường là một công ty hay tổ chức, với nhiều user bên trong. Một bản deploy phục vụ hàng trăm, hàng nghìn tenant. Rủi ro số một không phải hiệu năng mà là **rò rỉ dữ liệu giữa tenant**: chỉ một query quên điều kiện `tenant_id` là khách hàng A thấy đơn hàng của khách hàng B. Đó là sự cố bảo mật, vi phạm hợp đồng, và thường phải báo cáo. Nếu bạn từng thấy UI hiện dữ liệu của user trước vì query key của TanStack Query thiếu `userId`, thì đây là cùng loại lỗi, nhưng ở tầng database và với hậu quả lớn hơn nhiều.

### Ba mô hình lưu dữ liệu

| | Pool (shared schema, cột `tenant_id`) | Schema-per-tenant | Database-per-tenant (silo) |
|---|---|---|---|
| Cô lập | Logic: dựa vào code và RLS | Namespace riêng, chung server | Mạnh nhất, có thể tách cả server và region |
| Chi phí mỗi tenant | Gần như bằng 0 | Thấp, nhưng catalog Postgres phình khi có hàng nghìn schema | Cao: connection, backup, monitoring cho từng DB |
| Migration | Một lần cho tất cả | Lặp qua N schema | Lặp qua N database |
| Connection pool | Một pool chung | Chung pool, đổi `search_path` (dễ rò nếu quên đặt lại) | Một pool cho mỗi DB, khó scale khi nhiều tenant |
| Noisy neighbour | Rõ nhất | Vẫn chung CPU, IO | Cô lập được |
| Xoá tenant | `DELETE` trên mọi bảng | `DROP SCHEMA` | `DROP DATABASE` |
| Hợp với | Phần lớn SaaS B2B, nhiều tenant nhỏ | Số tenant vừa phải, cần tách logic | Khách enterprise, yêu cầu pháp lý, data residency |

Trong thực tế, mô hình phổ biến là **lai**: mặc định dùng pool cho mọi tenant, còn khách enterprise trả tiền cho gói "dedicated" thì được tách ra DB riêng. Muốn vậy, ứng dụng cần một **tenant catalog** (control plane): bảng `tenants` lưu `id`, `slug`, `plan`, `status`, `region` và nơi chứa dữ liệu (pool nào, DB nào). Code nghiệp vụ không biết tenant đang ở đâu, nó chỉ xin "connection cho tenant hiện tại" từ một lớp routing.

### Xác định tenant của request

| Cách | Ví dụ | Ưu điểm | Lưu ý |
|---|---|---|---|
| Subdomain | `acme.app.com` | URL rõ ràng, cookie tách theo tenant | Cần wildcard DNS và TLS; custom domain phải tra bảng mapping |
| Header | `X-Tenant-Id: 0195...` | Đơn giản cho SPA và mobile, đổi tenant không cần login lại | Client tự gửi được bất cứ giá trị nào |
| JWT claim | `{ "sub": "u1", "tid": "t1" }` | Đã được ký, không cần tra DB | Đổi tenant phải cấp token mới; token cũ vẫn chứa tenant cũ đến khi hết hạn |
| Path | `/t/acme/products` | Dễ debug, dễ chia sẻ link | Mọi route phải có prefix |

Nguyên tắc quan trọng nhất: **giá trị tenant từ subdomain, header hay path chỉ là lựa chọn của client, không phải bằng chứng**. Sau khi xác thực user, phải kiểm tra user có membership trong tenant đó. Chỉ JWT claim do chính server ký mới là bằng chứng, và kể cả khi đó vẫn nên kiểm tra membership còn hiệu lực (user có thể vừa bị xoá khỏi tenant). Nên tách hai khái niệm: `requestedTenantId` (client xin) và `tenantId` (đã kiểm chứng). Code nghiệp vụ chỉ được đọc cái thứ hai.

### Lan truyền tenant context

Truyền `tenantId` qua tham số của mọi hàm thì dài dòng và dễ quên ở một chỗ. Dùng provider `Scope.REQUEST` thì tốn hiệu năng (bài NestJS: module, controller, provider, DI đã giải thích vì sao scope lan ngược lên). Cách thông dụng là `AsyncLocalStorage`: một "kho" gắn với chuỗi async của request, tồn tại qua mọi `await`. Thư viện `nestjs-cls` bọc sẵn: mount middleware tạo context cho mỗi request, `ClsService` đọc và ghi từ bất kỳ singleton nào.

Context chỉ sống trong chuỗi async bắt đầu từ request. Nó **không** tự đi theo sang: job trong BullMQ, message Kafka, cron, webhook gửi đi, hay callback do thư viện đăng ký từ lúc khởi động. Ở những chỗ đó, `tenantId` phải nằm trong payload, và worker phải dựng lại context trước khi gọi service. Quy tắc **fail closed**: không có tenant thì ném lỗi, không bao giờ mặc định "tất cả tenant" hay "tenant đầu tiên".

### Cô lập theo chiều sâu

Không có lớp nào đủ một mình. AI viết code nhanh, và một repository mới thiếu `where tenant_id = ...` rất dễ lọt qua review. Hãy xếp nhiều lớp:

1. **Biên vào**: guard xác thực user, kiểm tra membership, rồi mới đặt `tenantId` vào context.
2. **Tầng ứng dụng**: repository luôn lọc theo tenant lấy từ context, không nhận tenant từ tham số do controller truyền vào.
3. **Constraint trong DB**: unique theo `(tenant_id, sku)` thay vì `sku`; foreign key ghép `(tenant_id, customer_id)` để một đơn hàng không thể trỏ tới khách hàng của tenant khác.
4. **RLS**: policy theo `current_setting('app.tenant_id')`, để query quên điều kiện vẫn trả 0 dòng. Chi tiết ở bài Row-Level Security trong PostgreSQL. Giá trị phải đặt bằng `set_config(..., true)` **trong transaction**, nếu không nó dính lại trên connection và request sau dùng nhầm.
5. **Mọi kho dữ liệu khác**: cache key, tên queue hay payload job, prefix trên S3, index của search, và cả log (log phải có `tenantId` nhưng không được chứa dữ liệu của tenant khác).

### Noisy neighbour, rate limit và quota

Trong mô hình pool, một tenant import 2 triệu dòng hoặc gọi API liên tục sẽ làm chậm tất cả. Các công cụ:

- **Rate limit theo tenant** (và theo user trong tenant), với giới hạn theo gói. Storage của rate limiter phải chung (Redis) khi chạy nhiều instance.
- **Quota**: số seat, dung lượng, số API call mỗi tháng. Kiểm tra quota và ghi dữ liệu trong cùng transaction, nếu không hai request đồng thời sẽ cùng vượt.
- **Công bằng trong queue**: một tenant đẩy 100.000 job thì tenant khác phải chờ. Giới hạn số job đang chạy theo tenant, chia queue theo gói, hoặc dùng group của BullMQ Pro.
- **Giới hạn ở DB**: `statement_timeout`, bắt buộc phân trang có `limit` tối đa, index bắt đầu bằng `tenant_id`.
- **Quan sát theo tenant**: gắn `tenantId` vào log và trace. Với metrics, cẩn thận cardinality: hàng nghìn tenant làm label của Prometheus bùng nổ.

### Cấu hình và feature flag theo tenant

Tách hai thứ: **entitlement** theo gói (gói Pro có báo cáo nâng cao, tối đa 20 seat) và **feature flag** (bật tính năng beta cho vài tenant). Lưu trong bảng `tenant_settings` dạng JSONB, validate bằng schema Zod khi đọc, cache ngắn hạn và xoá cache khi đổi. Dấu hiệu cần refactor: code có `if (tenant.slug === 'acme')`.

### Migration khi có nhiều tenant

Với pool, migration chạy một lần nhưng trên bảng rất lớn, nên phải theo kiểu expand/contract (thêm cột nullable, backfill theo lô, rồi mới thêm ràng buộc). Với schema hoặc DB riêng, migration là một vòng lặp qua N tenant: lưu version của từng tenant, chạy song song có giới hạn, chịu được lỗi giữa chừng (tenant 731 lỗi thì 730 cái trước đã xong), chạy lại được. Trong lúc rollout, code mới và schema cũ (hoặc ngược lại) cùng tồn tại, nên mọi thay đổi phải tương thích ngược.

### Cache, queue và storage theo tenant

Mọi key đều có tenant: `t:{tenantId}:product:{id}`. Phía frontend cũng vậy: query key của TanStack Query nên bắt đầu bằng `['tenant', tenantId, ...]`, và khi user đổi tenant thì `queryClient.clear()`, nếu không màn hình sẽ hiện dữ liệu cũ của tenant trước trong tích tắc. File trên S3 đặt dưới `tenants/{tenantId}/`, và presigned URL chỉ được ký sau khi kiểm tra quyền.

### Xuất và xoá dữ liệu tenant

Khi khách rời đi hoặc yêu cầu theo GDPR, bạn phải xuất hoặc xoá **toàn bộ** dữ liệu của họ: mọi bảng, file, cache, index search, dữ liệu đã gửi sang dịch vụ thứ ba. Với pool, điều đó chỉ khả thi nếu mọi bảng nghiệp vụ đều có `tenant_id` (kể cả bảng con, để không phải join mới tìm ra). Quy trình hay gặp: chuyển tenant sang `status = 'deleting'`, chặn đăng nhập, chạy job xoá theo lô, ghi audit, và ghi rõ trong chính sách rằng backup tự hết hạn sau N ngày.

### Test rò rỉ giữa tenant

Unit test bình thường chỉ tạo dữ liệu cho một tenant nên không bao giờ thấy lỗi rò. Cần test riêng: seed hai tenant A và B, đăng nhập bằng user của A, rồi gọi **mọi** endpoint với id của B. Kỳ vọng 404, không phải 403, để không xác nhận rằng bản ghi tồn tại. Thêm test ở tầng DB: đọc bảng khi chưa đặt tenant phải ra 0 dòng, và một query kiểm tra rằng mọi bảng đều có `tenant_id` và đã bật RLS.

## Ví dụ

Phần multi-tenant của một API NestJS dùng Drizzle (bài Drizzle ORM: schema bằng TypeScript, query và migration). Đầu tiên là CLS store và cách đọc tenant client xin:

```ts
// apps/api/src/tenancy/tenancy.module.ts
import { Global, Module } from '@nestjs/common';
import { ClsModule, type ClsStore } from 'nestjs-cls';
import type { Request } from 'express';

export interface AppClsStore extends ClsStore {
  requestedTenantId?: string; // client xin, CHƯA kiểm chứng
  tenantId?: string;          // đã kiểm chứng, code nghiệp vụ chỉ đọc cái này
  role?: 'owner' | 'admin' | 'member';
}

function requestedTenant(req: Request): string | undefined {
  const header = req.header('x-tenant-id');
  if (header) return header;
  const sub = req.hostname.split('.')[0]; // acme.app.com → acme (cần tra slug → id)
  return sub && sub !== 'app' ? `slug:${sub}` : undefined;
}

@Global()
@Module({
  imports: [
    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: true, // tạo context cho mọi request
        setup: (cls, req: Request) => cls.set('requestedTenantId', requestedTenant(req)),
      },
    }),
  ],
})
export class TenancyModule {}
```

Guard chạy sau guard xác thực JWT (đăng ký `APP_GUARD` của auth trước, guard này sau):

```ts
// apps/api/src/tenancy/tenant.guard.ts
import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { MembershipService } from './membership.service.js';
import type { AppClsStore } from './tenancy.module.js';

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly cls: ClsService<AppClsStore>,
    private readonly members: MembershipService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const user = ctx.switchToHttp().getRequest().user as { sub: string } | undefined;
    const requested = this.cls.get('requestedTenantId');
    if (!user || !requested) throw new NotFoundException(); // fail closed

    // Tra DB (có cache ngắn hạn): user còn là thành viên tenant này không?
    const membership = await this.members.find(user.sub, requested); // requested là id hoặc 'slug:acme'
    if (!membership) throw new NotFoundException(); // không tiết lộ tenant có tồn tại hay không

    this.cls.set('tenantId', membership.tenantId);
    this.cls.set('role', membership.role);
    return true;
  }
}
```

Mọi truy cập DB đi qua một helper đặt `app.tenant_id` trong transaction, để RLS có hiệu lực:

```ts
// apps/api/src/tenancy/tenant-db.ts
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { ClsService } from 'nestjs-cls';
import { DB } from '../db/db.module.js';
import type { AppClsStore } from './tenancy.module.js';

type Tx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

@Injectable()
export class TenantDb {
  constructor(@Inject(DB) private readonly db: NodePgDatabase, private readonly cls: ClsService<AppClsStore>) {}

  tenantId(): string {
    const id = this.cls.get('tenantId');
    if (!id) throw new Error('Không có tenant context'); // job hay cron quên dựng context
    return id;
  }

  run<T>(fn: (tx: Tx, tenantId: string) => Promise<T>): Promise<T> {
    const tenantId = this.tenantId();
    return this.db.transaction(async (tx) => {
      // tham số thứ ba = true: chỉ có hiệu lực trong transaction này, không dính sang request sau
      await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
      return fn(tx, tenantId);
    });
  }
}
```

```ts
// apps/api/src/products/products.repository.ts
import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { products } from '../db/schema.js';
import { TenantDb } from '../tenancy/tenant-db.js';

@Injectable()
export class ProductsRepository {
  constructor(private readonly tdb: TenantDb) {}

  findById(id: string) {
    return this.tdb.run(async (tx, tenantId) => {
      const [row] = await tx.select().from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.id, id))); // lọc tường minh, RLS là lớp thứ hai
      return row ?? null;
    });
  }
}
```

Constraint trong DB chặn cả những lỗi mà code bỏ sót:

```sql
-- migrations/0007_tenant_constraints.sql
ALTER TABLE products ADD CONSTRAINT products_tenant_sku_key UNIQUE (tenant_id, sku); -- không phải UNIQUE (sku)
ALTER TABLE customers ADD CONSTRAINT customers_tenant_id_key UNIQUE (tenant_id, id);
ALTER TABLE orders ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id); -- không thể trỏ sang tenant khác

-- Kiểm tra trong CI: bảng nghiệp vụ nào thiếu tenant_id hoặc chưa bật RLS?
SELECT c.relname
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND c.relname NOT IN ('tenants', '__drizzle_migrations')
  AND (NOT c.relrowsecurity OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns col
    WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id'));
```

Job nền mang `tenantId` trong payload và dựng lại context:

```ts
// apps/api/src/reports/reports.processor.ts
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { ClsService } from 'nestjs-cls';
import type { AppClsStore } from '../tenancy/tenancy.module.js';
import { ReportsService } from './reports.service.js';

// Phía producer: queue.add('monthly', { tenantId, month }, { jobId: `report-${tenantId}-${month}` })
@Processor('reports', { concurrency: 4 })
export class ReportsProcessor extends WorkerHost {
  constructor(private readonly cls: ClsService<AppClsStore>, private readonly reports: ReportsService) {
    super();
  }

  process(job: Job<{ tenantId: string; month: string }>) {
    return this.cls.run(async () => {
      this.cls.set('tenantId', job.data.tenantId); // không có dòng này, TenantDb ném lỗi (fail closed)
      return this.reports.buildMonthly(job.data.month);
    });
  }
}
```

Rate limit theo tenant thay vì theo IP (cả công ty có thể đi ra cùng một IP): kế thừa `ThrottlerGuard` của `@nestjs/throttler` và override `getTracker()` để trả `tenant:${tenantId}`, lấy từ `ClsServiceManager.getClsService()`.

Test rò rỉ, chạy cho từng resource:

```ts
// apps/api/test/tenant-isolation.e2e-spec.ts
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapTestApp, seedTenant, type TestTenant } from './helpers.js';

describe('cô lập tenant', () => {
  let http: ReturnType<typeof request>;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    const app = await bootstrapTestApp();
    http = request(app.getHttpServer());
    [a, b] = await Promise.all([seedTenant('a'), seedTenant('b')]); // mỗi tenant có user, product, order
  });

  it.each(['products', 'orders', 'customers'])('user của A không đọc được %s của B', async (resource) => {
    const res = await http.get(`/${resource}/${b.ids[resource]}`)
      .set('authorization', `Bearer ${a.token}`).set('x-tenant-id', a.id);
    expect(res.status).toBe(404);
  });

  it('user của A gửi header tenant B thì bị từ chối', async () => {
    const res = await http.get('/products').set('authorization', `Bearer ${a.token}`).set('x-tenant-id', b.id);
    expect(res.status).toBe(404); // guard không tìm thấy membership
  });
});
```

## Lỗi thường gặp

- **Tin `X-Tenant-Id` mà không kiểm tra membership.** User đăng nhập hợp lệ ở tenant A chỉ cần đổi header là đọc được tenant B.
- **`SET app.tenant_id = ...` hoặc `set_config(..., false)` trên connection lấy từ pool.** Giá trị dính trên connection, request tiếp theo của tenant khác mượn lại connection đó và đọc nhầm dữ liệu. Dùng `set_config(..., true)` trong transaction.
- **Unique constraint toàn cục** như `UNIQUE (sku)` hay `UNIQUE (email)`. Tenant B không tạo được SKU mà tenant A đã dùng, và thông báo lỗi "SKU đã tồn tại" còn tiết lộ dữ liệu của A.
- **Cache key thiếu tenant**: `product:123`, `settings`, `dashboard:summary`. Tenant B nhận kết quả đã cache của A.
- **Job, cron, consumer Kafka không có tenant context**, rồi ai đó "sửa" bằng cách bỏ điều kiện tenant cho job chạy được. Truyền `tenantId` trong payload và dựng lại context.
- **Repository nhận `tenantId` qua tham số từ controller**, nơi giá trị có thể lấy từ body hay query. Lấy tenant từ context đã kiểm chứng, ở một chỗ duy nhất.
- **Endpoint admin hay báo cáo nội bộ** đọc xuyên tenant bằng role có `BYPASSRLS`, nhưng lại chạy chung code path với API thường. Tách hẳn và ghi audit.
- **Trả 403 cho bản ghi của tenant khác.** Kẻ tấn công biết id đó tồn tại. Trả 404.
- **Đổi tenant trên frontend mà không xoá cache** của TanStack Query, hoặc query key không chứa `tenantId`.

## Câu hỏi phỏng vấn

**1. So sánh pool, schema-per-tenant và database-per-tenant. Bạn chọn mô hình nào cho một SaaS B2B mới?**

> Gợi ý: Pool rẻ nhất, migration một lần, dễ thêm tenant, nhưng cô lập chỉ dựa vào code và RLS, noisy neighbour rõ nhất. Schema-per-tenant tách namespace nhưng migration lặp N lần, catalog phình, `search_path` dễ rò. DB-per-tenant cô lập mạnh, xoá dễ, đáp ứng data residency, nhưng tốn connection, vận hành nặng. SaaS mới thường chọn pool + RLS + tenant catalog, thiết kế sẵn lớp routing để sau này tách khách enterprise ra DB riêng (mô hình lai).

**2. Tenant được xác định thế nào trong request? Làm sao chống user giả mạo tenant?**

> Gợi ý: Từ subdomain, header, path, hoặc claim trong JWT. Giá trị do client gửi chỉ là lựa chọn: sau khi xác thực phải kiểm tra membership (có cache ngắn hạn), rồi mới đặt `tenantId` đã kiểm chứng vào context. JWT claim là bằng chứng nhưng cần chiến lược khi đổi tenant (cấp token mới) và khi membership bị thu hồi. Trả 404 để không lộ sự tồn tại.

**3. Bạn truyền tenant context xuống repository thế nào trong NestJS? Vì sao không dùng request scope?**

> Gợi ý: `AsyncLocalStorage` qua `nestjs-cls`: middleware tạo context, guard ghi tenant đã kiểm chứng, repository singleton đọc qua `ClsService`. Request scope lan ngược lên cả cây provider, mỗi request tạo lại object, tốn CPU và GC. Lưu ý context không tự sang queue, cron, Kafka: payload phải mang `tenantId`, worker gọi `cls.run()` để dựng lại. Thiếu context thì ném lỗi.

**4. "Defense in depth" cho cô lập tenant gồm những lớp nào?**

> Gợi ý: Guard kiểm tra membership; repository luôn lọc theo tenant; constraint ghép `(tenant_id, ...)` cho unique và foreign key; RLS với `set_config` trong transaction, app chạy bằng role không có `BYPASSRLS` và bảng có `FORCE ROW LEVEL SECURITY` nếu role đó là owner; cache key, queue, S3 prefix có tenant; test tự động gọi chéo tenant; query CI kiểm tra mọi bảng có `tenant_id` và RLS.

**5. Một tenant lớn làm chậm cả hệ thống. Bạn xử lý thế nào?**

> Gợi ý: Đo trước: log và trace có `tenantId` để biết ai gây tải. Ngắn hạn: rate limit theo tenant, `statement_timeout`, giới hạn concurrency của job theo tenant, phân trang bắt buộc. Dài hạn: queue riêng theo gói, read replica cho báo cáo, chuyển tenant đó sang DB riêng (cần tenant catalog và lớp routing), và đưa giới hạn vào hợp đồng (quota theo gói).

**6. Làm sao xoá toàn bộ dữ liệu của một tenant theo yêu cầu GDPR?**

> Gợi ý: Liệt kê mọi nơi chứa dữ liệu: bảng (đều có `tenant_id`), file S3 theo prefix, cache, index search, log, dịch vụ thứ ba. Đánh dấu tenant `deleting`, chặn truy cập, chạy job xoá theo lô có thể chạy lại, ghi audit. Backup không sửa được nên phải có thời hạn lưu giữ rõ ràng. Với DB-per-tenant chỉ cần `DROP DATABASE`, đó là một lý do khách enterprise chọn mô hình này.

## Bài tập

1. Thêm bảng `customers` và `orders` vào schema, với `tenant_id`, unique ghép và foreign key ghép. Viết test chứng minh không tạo được đơn hàng trỏ tới khách hàng của tenant khác, kể cả khi gọi thẳng SQL.
2. Viết `TenantCache` bọc Redis: mọi method tự thêm prefix `t:{tenantId}:` từ CLS, ném lỗi khi thiếu tenant. Thay mọi chỗ dùng Redis trực tiếp.
3. Viết script migration cho mô hình schema-per-tenant: đọc danh sách tenant từ catalog, chạy song song tối đa 5 schema, lưu version từng schema, và chạy lại an toàn sau khi lỗi ở giữa.
4. Mở rộng test rò rỉ: tự động lấy danh sách route GET có tham số `:id` từ router của Nest, rồi gọi tất cả với id của tenant B.
5. Cài rate limit theo gói: Free 60 request/phút, Pro 600. Dùng Redis storage cho throttler và kiểm tra với hai instance API chạy song song.

## Đọc thêm

- [AWS: SaaS Tenant Isolation Strategies](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/saas-tenant-isolation-strategies.html)
- [Azure: Multitenant SaaS database tenancy patterns](https://learn.microsoft.com/en-us/azure/azure-sql/database/saas-tenancy-app-design-patterns)
- [Node.js: AsyncLocalStorage](https://nodejs.org/api/async_context.html)
- [nestjs-cls](https://papooch.github.io/nestjs-cls/)
- [NestJS: Durable providers](https://docs.nestjs.com/fundamentals/injection-scopes#durable-providers)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
