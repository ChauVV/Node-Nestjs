## Mục tiêu

- Đi từ yêu cầu nghiệp vụ đến schema: xác định entity, quan hệ, và **luật bất biến** (invariant) cần database bảo vệ.
- Hiểu chuẩn hoá (1NF, 2NF, 3NF) đủ để nhận ra schema sai, và biết khi nào phá chuẩn là có chủ đích.
- Chọn khoá chính (`bigint` identity hay UUIDv7), kiểu tiền, kiểu thời gian, enum hay lookup table, và lúc nào dùng `jsonb`.
- Viết constraint như luật nghiệp vụ: `NOT NULL`, `CHECK`, `UNIQUE`, foreign key gồm cả `tenant_id`, `EXCLUDE`.
- Đổi schema trên bảng lớn đang có traffic mà không khoá bảng và không downtime.

## Khái niệm

Bài PostgreSQL, ORM và migration đã giới thiệu kiểu dữ liệu, constraint cơ bản và ý tưởng expand/contract. Bài này đi sâu hơn: cách **ra quyết định** thiết kế, và những lỗi tinh vi mà code do AI sinh ra hay mắc. Ví dụ xuyên suốt là một SaaS quản lý kho/POS nhiều tenant, giống dự án tổng hợp cuối khoá.

### Từ yêu cầu đến bảng

Yêu cầu: "Mỗi cửa hàng (tenant) có sản phẩm với SKU riêng. Đơn hàng thuộc về một khách của **cùng** cửa hàng. Giá sản phẩm thay đổi theo thời gian, đơn hàng phải giữ giá lúc bán." Quy trình:

1. **Danh từ thành entity**: tenant, product, customer, order, order item, price.
2. **Quan hệ và cardinality**: một order có nhiều item (1-n), product và order là n-n qua `order_items`.
3. **Câu "phải/không được" thành constraint**: "SKU không trùng trong một cửa hàng" là `UNIQUE (tenant_id, sku)`. "Khách của cùng cửa hàng" là foreign key gồm cả `tenant_id`. "Hai khoảng giá không chồng lên nhau" là `EXCLUDE`.
4. **Liệt kê query chính** (màn hình danh sách đơn, báo cáo doanh thu) để thiết kế index, xem bài PostgreSQL nâng cao: query plan, thiết kế index, lock.

### Chuẩn hoá và khi nào phá chuẩn

| Dạng chuẩn | Ý nghĩa ngắn gọn | Dấu hiệu vi phạm |
|---|---|---|
| 1NF | Mỗi ô một giá trị nguyên tử | Cột `tags = 'a,b,c'`, cột `phone1`, `phone2`, `phone3` |
| 2NF | Cột phụ thuộc vào **toàn bộ** khoá, không chỉ một phần | `order_items (order_id, product_id, product_name)` |
| 3NF | Không phụ thuộc bắc cầu qua cột không phải khoá | `orders.customer_city` (phụ thuộc vào customer, không phải order) |

Chuẩn hoá loại bỏ **update anomaly**: sửa tên sản phẩm ở một chỗ mà chỗ khác vẫn giữ tên cũ. Phá chuẩn (denormalize) chỉ khi có lý do đo được: một đường đọc nóng cần tránh JOIN, hoặc một tổng (`orders.total_minor`) được tính lại liên tục. Khi phá chuẩn, phải ghi rõ **ai giữ cho dữ liệu đồng bộ** (trigger, cùng transaction, hay job nền) và chấp nhận rủi ro lệch.

Cẩn thận phân biệt: `order_items.unit_price_minor` **không** phải phá chuẩn. Đó là một sự thật lịch sử: giá tại thời điểm bán. Nếu JOIN sang giá hiện tại của sản phẩm thì hoá đơn cũ sẽ đổi số tiền mỗi khi giá đổi. Đây là bug kinh điển trong code AI sinh ra.

### Khoá chính: bigint identity hay UUIDv7

| Tiêu chí | `bigint GENERATED ALWAYS AS IDENTITY` | `uuid` mặc định `uuidv7()` (PG 18) |
|---|---|---|
| Kích thước | 8 byte | 16 byte, index lớn hơn |
| Locality B-tree | Tăng dần, insert vào cuối index | Sắp theo thời gian, gần như tăng dần |
| Đoán được ID | Có (`/orders/1001` → thử `1002`) | Khó đoán, nhưng **không thay thế** kiểm tra quyền |
| Sinh ở client | Không, phải chờ DB | Có, tiện cho idempotency, offline, outbox |
| Gộp dữ liệu nhiều DB | Dễ xung đột | Không xung đột |
| Lộ thông tin | Lộ số lượng bản ghi | Lộ thời điểm tạo (48 bit timestamp) |

UUID v4 (`gen_random_uuid()`) hoàn toàn ngẫu nhiên, nên insert rải khắp index, làm phân mảnh và tốn cache. Trước PG 18, sinh UUIDv7 ở app (gói `uuid` có `v7()`). Lựa chọn phổ biến cho SaaS: UUIDv7 cho entity lộ ra API, `bigint` cho bảng nội bộ rất lớn (log, movement). `GENERATED ALWAYS` từ chối giá trị do app tự truyền vào, an toàn hơn `BY DEFAULT`. Dù chọn gì, đừng dùng `int` 4 byte: đổi `int` sang `bigint` sau này là rewrite cả bảng.

### Constraint là luật nghiệp vụ

| Luật | Constraint |
|---|---|
| Số lượng phải dương | `CHECK (quantity > 0)` |
| Ngày kết thúc sau ngày bắt đầu | `CHECK (ends_at > starts_at)` |
| SKU duy nhất trong cửa hàng, kể cả khi `NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, sku)` (PG 15+) |
| Email duy nhất trong các khách **chưa xoá** | Partial unique index `... WHERE deleted_at IS NULL` |
| Đơn hàng trỏ tới khách cùng tenant | `FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)` |
| Khoảng giá không chồng nhau | `EXCLUDE USING gist (product_id WITH =, valid_during WITH &&)` |

Foreign key gồm cả `tenant_id` là chi tiết quan trọng nhất cho multi-tenant. FK chỉ có `customer_id` cho phép đơn hàng của tenant A trỏ sang khách của tenant B nếu app có bug. Row-Level Security **không** chặn được việc này vì kiểm tra FK bỏ qua RLS (xem bài Row-Level Security trong PostgreSQL). Bảng cha cần thêm `UNIQUE (tenant_id, id)` để làm đích cho FK kép.

Một số chi tiết khác:

- **Đặt tên constraint** (`orders_customer_fk`, `products_sku_uq`). Lỗi trả về có `err.constraint`, app map sang thông báo dễ hiểu thay vì parse message.
- **`ON DELETE`** là quyết định nghiệp vụ: `RESTRICT` cho dữ liệu tài chính (không xoá khách đã có đơn), `CASCADE` cho dữ liệu "con" thuần tuý (item của đơn), `SET NULL` khi quan hệ là tuỳ chọn.
- **`DEFERRABLE INITIALLY DEFERRED`** dời việc kiểm tra đến lúc `COMMIT`, cần khi hai bảng trỏ vòng vào nhau hoặc khi hoán đổi vị trí hai dòng có `UNIQUE (list_id, position)`.

### Tiền và thời gian

- **Tiền**: `bigint` theo đơn vị nhỏ nhất (`price_minor`, ví dụ đồng hoặc cent) kèm cột `currency char(3)`, hoặc `numeric(19, 4)` khi cần phần lẻ (thuế, tỷ giá). Không bao giờ dùng `float` hay kiểu `money` (phụ thuộc `lc_monetary` của server).
- **Thời điểm** (sự kiện đã xảy ra): `timestamptz`. **Ngày nghiệp vụ** (hạn thanh toán, ngày sinh): `date`, vì "ngày 5/12" không phải là một thời điểm. **Khoảng**: `tstzrange` hoặc `daterange`, đi cùng `EXCLUDE`.
- Lưu múi giờ IANA của tenant (`'Asia/Ho_Chi_Minh'`) dạng `text`. Báo cáo "doanh thu theo ngày" phải cắt ngày theo múi giờ của cửa hàng: `date_trunc('day', created_at AT TIME ZONE t.timezone)`.

### Enum, lookup table hay text + CHECK

| Cách | Ưu | Nhược | Dùng khi |
|---|---|---|---|
| `CREATE TYPE ... AS ENUM` | 4 byte, type-safe, sắp theo thứ tự khai báo | Thêm giá trị dễ, **xoá giá trị thì không**, migration phức tạp | Tập giá trị gần như cố định |
| `text` + `CHECK (status IN (...))` | Đổi bằng cách thay constraint | Không có thuộc tính đi kèm | Trạng thái của state machine, thay đổi thỉnh thoảng |
| Lookup table + FK | Có thêm cột (nhãn, thứ tự, màu), tenant tự cấu hình được | Thêm JOIN | Danh mục do người dùng quản lý |

### JSONB: khi nào nên, khi nào không

Nên dùng `jsonb` cho: payload từ bên ngoài (webhook, response của API thanh toán), thuộc tính thưa và khác nhau theo loại sản phẩm, custom field mỗi tenant tự định nghĩa, cấu hình.

Không nên dùng cho: thứ cần FK, cần `UNIQUE`, cần lọc hay JOIN thường xuyên, hoặc phần dữ liệu cập nhật liên tục. Cập nhật một key trong `jsonb` vẫn ghi lại **cả giá trị** (và cả dòng), nên document lớn bị sửa liên tục rất tốn. Khi một key trong JSON bắt đầu được lọc nhiều, hãy "thăng cấp" nó thành cột thật, hoặc thêm generated column `GENERATED ALWAYS AS (attrs->>'brand') STORED` rồi index cột đó. Vẫn có thể thêm luật cho JSON bằng `CHECK (jsonb_typeof(attrs) = 'object')`.

### Soft delete và audit

`deleted_at timestamptz` nghe đơn giản nhưng có giá:

- **Mọi** query phải nhớ `WHERE deleted_at IS NULL`. AI sinh query mới rất hay quên điều kiện này.
- `UNIQUE` thường sẽ chặn tạo lại SKU đã xoá. Phải dùng partial unique index.
- FK vẫn trỏ được vào dòng "đã xoá". `ON DELETE CASCADE` không còn chạy.
- Yêu cầu xoá dữ liệu cá nhân (GDPR, Nghị định 13) vẫn đòi hard delete hoặc ẩn danh hoá.

Phương án thay thế: hard delete kèm bảng audit/history được ghi bằng trigger, hoặc chuyển dòng sang bảng `*_archive`. Cột audit tối thiểu: `created_at`, `updated_at` (cập nhật bằng **trigger**, không chỉ bằng ORM, vì script SQL tay sẽ bỏ qua ORM), và `created_by` nếu cần truy vết.

### Migration expand/contract không downtime

Nguy hiểm lớn nhất của migration không phải thời gian chạy, mà là **lock**. Phần lớn `ALTER TABLE` cần lock `ACCESS EXCLUSIVE`. Nếu nó phải chờ một transaction dài, mọi query sau đó xếp hàng sau nó, và app "đứng hình" (chi tiết ở bài PostgreSQL nâng cao: query plan, thiết kế index, lock).

| Thao tác | An toàn trên bảng lớn? |
|---|---|
| `ADD COLUMN` nullable, hoặc có default không volatile (PG 11+) | Có, chỉ sửa catalog |
| `ADD COLUMN ... DEFAULT gen_random_uuid()` (volatile) | Không, rewrite cả bảng |
| `SET NOT NULL` trực tiếp | Không, quét cả bảng trong lúc giữ lock. Dùng `CHECK ... NOT VALID` rồi `VALIDATE` |
| `ADD FOREIGN KEY` | Dùng `NOT VALID` rồi `VALIDATE CONSTRAINT` (lock nhẹ hơn) |
| `CREATE INDEX` | Dùng `CONCURRENTLY`, không chạy được trong transaction |
| `ALTER COLUMN TYPE int → bigint` | Không, rewrite. Làm expand/contract với cột mới |

Luôn đặt `SET lock_timeout = '3s'` ở đầu migration: thà migration fail rồi chạy lại còn hơn làm treo production.

## Ví dụ

Schema cốt lõi cho SaaS kho/POS:

```sql
-- db/schema.sql
CREATE EXTENSION IF NOT EXISTS btree_gist; -- cho EXCLUDE kết hợp = và &&

CREATE TABLE tenants (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  timezone   text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id         uuid NOT NULL DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  email      text,
  name       text NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_pk PRIMARY KEY (id),
  CONSTRAINT customers_tenant_id_uq UNIQUE (tenant_id, id) -- đích cho FK kép
);
-- Email duy nhất trong cửa hàng, chỉ tính khách chưa xoá
CREATE UNIQUE INDEX customers_email_uq ON customers (tenant_id, lower(email))
  WHERE deleted_at IS NULL AND email IS NOT NULL;

CREATE TABLE products (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  sku         text NOT NULL,
  name        text NOT NULL,
  attrs       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attrs) = 'object'),
  CONSTRAINT products_sku_uq UNIQUE (tenant_id, sku),
  CONSTRAINT products_tenant_id_uq UNIQUE (tenant_id, id)
);

CREATE TABLE orders (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL,
  customer_id  uuid,
  status       text NOT NULL DEFAULT 'open'
               CONSTRAINT orders_status_ck CHECK (status IN ('open', 'paid', 'void')),
  currency     char(3) NOT NULL DEFAULT 'VND',
  total_minor  bigint NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  paid_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT orders_customer_fk FOREIGN KEY (tenant_id, customer_id)
    REFERENCES customers (tenant_id, id) ON DELETE RESTRICT,
  -- luật liên cột: đã thanh toán thì phải có paid_at
  CONSTRAINT orders_paid_ck CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);

CREATE TABLE order_items (
  tenant_id        uuid NOT NULL,
  order_id         uuid NOT NULL,
  product_id       uuid NOT NULL,
  quantity         int NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0), -- giá lúc bán
  PRIMARY KEY (order_id, product_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);
```

Một chi tiết dễ sót: FK kép `(tenant_id, customer_id)` mặc định là `MATCH SIMPLE`, nên khi `customer_id` là `NULL` thì FK không được kiểm tra. Ở đây đó đúng là điều ta muốn (đơn của khách vãng lai).

Lịch sử giá không chồng lấn, và trigger `updated_at`:

```sql
-- db/prices-and-triggers.sql
CREATE TABLE product_prices (
  tenant_id    uuid NOT NULL,
  product_id   uuid NOT NULL,
  price_minor  bigint NOT NULL CHECK (price_minor >= 0),
  valid_during tstzrange NOT NULL CHECK (NOT isempty(valid_during)),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  CONSTRAINT product_prices_no_overlap
    EXCLUDE USING gist (product_id WITH =, valid_during WITH &&)
);
-- PG 18 có cú pháp tương đương: PRIMARY KEY (product_id, valid_during WITHOUT OVERLAPS)

-- Giá đang áp dụng
SELECT price_minor FROM product_prices
 WHERE product_id = $1 AND valid_during @> now();

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER customers_updated_at BEFORE UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
```

Expand/contract: thêm cột `orders.channel` bắt buộc vào bảng 50 triệu dòng, qua nhiều lần deploy:

```sql
-- migrations/0042_orders_channel_expand.sql (deploy 1)
SET lock_timeout = '3s';
ALTER TABLE orders ADD COLUMN channel text;           -- chỉ sửa catalog, tức thì
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn
  CHECK (channel IS NOT NULL) NOT VALID;              -- chỉ áp cho dòng mới/sửa
-- Code mới (deploy 1) luôn ghi channel. Sau đó chạy backfill theo batch từ job:
--   UPDATE orders SET channel = 'pos'
--    WHERE id IN (SELECT id FROM orders WHERE channel IS NULL LIMIT 5000);
--   lặp đến khi rowCount = 0, nghỉ giữa các batch để replica và VACUUM theo kịp

-- migrations/0043_orders_channel_contract.sql (deploy 2, sau khi backfill xong)
SET lock_timeout = '3s';
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn; -- quét bảng, không chặn ghi
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;     -- dùng CHECK đã validate, bỏ qua quét
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

Map lỗi constraint sang lỗi nghiệp vụ dựa vào tên constraint:

```ts
// src/db/pg-errors.ts
import { DatabaseError } from 'pg';

const BY_CONSTRAINT: Record<string, { status: number; code: string }> = {
  products_sku_uq: { status: 409, code: 'SKU_TAKEN' },
  customers_email_uq: { status: 409, code: 'EMAIL_TAKEN' },
  orders_customer_fk: { status: 422, code: 'CUSTOMER_NOT_FOUND' },
  product_prices_no_overlap: { status: 409, code: 'PRICE_PERIOD_OVERLAP' },
};

export function mapPgError(err: unknown) {
  if (!(err instanceof DatabaseError)) return null;
  // 23505 unique, 23503 foreign key, 23514 check, 23P01 exclusion
  const known = err.constraint ? BY_CONSTRAINT[err.constraint] : undefined;
  if (known) return known;
  if (err.code?.startsWith('23')) return { status: 422, code: 'CONSTRAINT_VIOLATION' };
  return null; // lỗi khác: để exception filter trả 500
}
```

## Lỗi thường gặp

- **FK chỉ có `customer_id` trong bảng multi-tenant.** Một bug ở app là đủ để đơn của tenant A trỏ sang khách của tenant B. Dùng FK kép có `tenant_id`.
- **Hoá đơn JOIN sang giá hiện tại** thay vì lưu giá lúc bán vào `order_items`. Số tiền của đơn cũ thay đổi theo giá mới.
- **Kiểm tra trùng ở app** (`findFirst` rồi `insert`) thay vì `UNIQUE`. Có race condition, và AI rất hay sinh ra kiểu code này.
- **Soft delete với `UNIQUE` thường**: không tạo lại được SKU đã xoá. Hoặc query mới quên `deleted_at IS NULL`, làm dữ liệu đã xoá hiện lại.
- **`float` hoặc `number` của JS cho tiền**, `timestamp` không có time zone, ngày nghiệp vụ lưu bằng `timestamptz` lúc nửa đêm giờ địa phương (đọc ở UTC thành ngày hôm trước).
- **Nhét mọi thứ vào `jsonb`** "cho linh hoạt", rồi lọc bằng `attrs->>'status'` trên mọi query, không có constraint nào bảo vệ.
- **Migration do tool sinh ra** có `SET NOT NULL`, `CREATE INDEX` không `CONCURRENTLY`, hoặc `ALTER COLUMN TYPE` trên bảng lớn, và không có `lock_timeout`. Luôn đọc file SQL trước khi merge.
- **`updated_at` chỉ được cập nhật bởi ORM** (`$onUpdate`, `@UpdateDateColumn`). Script SQL và job khác bỏ qua nó. Dùng trigger.

## Câu hỏi phỏng vấn

**1. Bạn chọn khoá chính `bigint` identity hay UUID cho một SaaS? Vì sao?**

> Gợi ý: Trình bày trade-off: `bigint` nhỏ (8 byte), insert tuần tự, nhưng đoán được, lộ số lượng, phải chờ DB sinh ra, khó gộp dữ liệu. UUID v4 ngẫu nhiên làm phân mảnh B-tree. UUIDv7 sắp theo thời gian nên giữ được locality, sinh được ở client (idempotency, outbox), không xung đột khi gộp, đổi lại 16 byte và lộ thời điểm tạo. Thường chọn UUIDv7 cho ID lộ ra API. Nhấn mạnh: ID khó đoán không thay thế kiểm tra quyền (IDOR).

**2. Khi nào bạn phá chuẩn (denormalize)? Cho ví dụ, và cách giữ dữ liệu nhất quán.**

> Gợi ý: Chỉ khi có số đo: đường đọc nóng, tổng/đếm tính lại liên tục, dữ liệu cho search. Ví dụ `orders.total_minor` cập nhật cùng transaction với `order_items`, hoặc bằng trigger. Phân biệt với snapshot lịch sử (giá lúc bán), vốn là dữ liệu đúng chứ không phải bản sao. Nêu cách phát hiện lệch: job đối soát định kỳ so sánh tổng với `sum()` thật.

**3. Làm sao đảm bảo đơn hàng của tenant A không thể trỏ tới khách của tenant B, kể cả khi app có bug?**

> Gợi ý: FK kép `(tenant_id, customer_id) REFERENCES customers (tenant_id, id)`, bảng cha có `UNIQUE (tenant_id, id)`. Giải thích vì sao RLS không đủ: kiểm tra FK chạy bỏ qua RLS. Nhắc `MATCH SIMPLE` với cột nullable.

**4. Enum của PostgreSQL, `text` + `CHECK`, hay lookup table?**

> Gợi ý: Enum gọn và type-safe nhưng không xoá được giá trị, và đổi thứ tự hay xoá đòi tạo type mới rồi chuyển cột. `CHECK` đổi dễ bằng cách drop/add constraint (`NOT VALID` rồi `VALIDATE`). Lookup table khi giá trị có thuộc tính hoặc do tenant cấu hình. Lưu ý phía TypeScript: Drizzle `text('status', { enum: [...] })` chỉ tạo type, không tạo `CHECK` trong DB; muốn có luật thật thì thêm `check()` hoặc dùng `pgEnum`.

**5. Thêm cột `NOT NULL` vào bảng 100 triệu dòng đang chạy production thế nào?**

> Gợi ý: Expand/contract. Thêm cột nullable (tức thì). Thêm `CHECK (col IS NOT NULL) NOT VALID`. Deploy code ghi cột. Backfill theo batch nhỏ. `VALIDATE CONSTRAINT` (lock `SHARE UPDATE EXCLUSIVE`, không chặn ghi). `SET NOT NULL` sẽ tận dụng CHECK đã validate nên không quét lại. Mọi bước đặt `lock_timeout`. PG 18 còn cho thêm constraint `NOT NULL ... NOT VALID` trực tiếp.

**6. Soft delete có vấn đề gì? Khi nào dùng, khi nào không?**

> Gợi ý: Mọi query phải lọc, unique cần partial index, FK và cascade mất ý nghĩa, bảng phình to, xung đột với yêu cầu xoá dữ liệu cá nhân. Dùng khi nghiệp vụ cần "thùng rác" khôi phục được. Thay thế: hard delete kèm bảng history ghi bằng trigger, hoặc bảng archive. Nếu dùng, có thể ẩn dòng đã xoá bằng view hoặc policy RLS để giảm rủi ro quên điều kiện.

## Bài tập

1. Từ yêu cầu "nhân viên được phân ca, một nhân viên không có hai ca chồng giờ, ca thuộc một chi nhánh của cùng tenant", thiết kế bảng `shifts` với FK kép và `EXCLUDE`. Viết insert vi phạm để thấy lỗi `23P01`.
2. Thêm soft delete cho `products`. Sửa unique của SKU để tạo lại được SKU đã xoá. Viết một view `active_products` và giải thích ưu nhược so với lọc trong từng query.
3. Viết migration đổi `orders.total_minor` từ `int` sang `bigint` theo kiểu expand/contract (cột mới, trigger đồng bộ, backfill, đổi tên trong một transaction ngắn). Chạy thử trên bảng 5 triệu dòng, có một session khác liên tục insert.
4. Lấy một schema do AI sinh cho bạn (Prisma, Drizzle hoặc SQL). Liệt kê mọi luật nghiệp vụ đang chỉ nằm trong code app và chuyển ít nhất ba luật thành constraint.

## Đọc thêm

- [PostgreSQL: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [PostgreSQL: ALTER TABLE (ghi chú về lock và rewrite)](https://www.postgresql.org/docs/current/sql-altertable.html)
- [PostgreSQL: UUID functions (`uuidv7`)](https://www.postgresql.org/docs/current/functions-uuid.html)
- [PostgreSQL: Range types và exclusion constraint](https://www.postgresql.org/docs/current/rangetypes.html)
- [PostgreSQL: JSON types](https://www.postgresql.org/docs/current/datatype-json.html)
- [PostgreSQL Wiki: Don't Do This](https://wiki.postgresql.org/wiki/Don%27t_Do_This)
