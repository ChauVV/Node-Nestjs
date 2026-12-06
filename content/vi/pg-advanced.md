## Mục tiêu

- Đọc `EXPLAIN (ANALYZE, BUFFERS)` đủ sâu để chỉ ra **vì sao** một query chậm, không chỉ "thiếu index".
- Thiết kế index cho SaaS multi-tenant: thứ tự cột, partial, covering, expression, GIN cho `jsonb` và tìm kiếm chuỗi.
- Dùng `pg_stat_statements` để tìm query đáng tối ưu nhất.
- Nắm các anomaly theo isolation level, các mức row lock, `SKIP LOCKED`, `NOWAIT`, advisory lock và hàng đợi lock khi migration.
- Hiểu MVCC, VACUUM, bloat, và những gì thay đổi khi đặt PgBouncer ở chế độ transaction pooling.

## Khái niệm

Bài Index, transaction và vấn đề N+1 đã giới thiệu B-tree, quy tắc leftmost prefix, đọc `EXPLAIN ANALYZE` cơ bản, lost update và deadlock. Bài này là phần "vận hành": những gì bạn cần khi review một PR có query mới, hoặc khi production chậm lúc 2 giờ sáng.

### Đọc EXPLAIN (ANALYZE, BUFFERS)

Mỗi node trong plan có hai nhóm số: ước tính `(cost=0.42..8.44 rows=20 width=48)` và thực tế `(actual time=0.020..0.041 rows=20 loops=1)`.

- **`cost`** là đơn vị tương đối của planner (đọc tuần tự một page = 1), dạng `startup..total`. Không phải mili giây.
- **`rows` ước tính so với `actual rows`**: lệch 10 lần trở lên là dấu hiệu thống kê sai. Planner chọn plan dựa trên ước tính, nên ước tính sai thì plan sai. Chạy `ANALYZE`, tăng `default_statistics_target` cho cột lệch, hoặc tạo `CREATE STATISTICS` cho các cột tương quan (ví dụ `city` và `district`).
- **`loops`**: thời gian và số dòng in ra là **trung bình mỗi loop**. Chi phí thật là `actual time × loops`.
- **`Buffers: shared hit=120 read=4500`**: `hit` là page có sẵn trong `shared_buffers`, `read` là page phải lấy từ OS/đĩa. Query chậm vì I/O sẽ có `read` lớn. Từ PG 18, `EXPLAIN ANALYZE` tự in `BUFFERS`.
- **`Rows Removed by Filter`** lớn: index không lọc được điều kiện đó. **`Heap Fetches`** lớn trong Index Only Scan: visibility map chưa được VACUUM cập nhật.

### Các kiểu scan

| Node | Cách hoạt động | Khi planner chọn |
|---|---|---|
| Seq Scan | Đọc mọi page của bảng | Bảng nhỏ, hoặc lấy phần lớn số dòng |
| Index Scan | Đi theo index, mỗi dòng nhảy sang heap lấy dữ liệu | Ít dòng, hoặc cần đúng thứ tự của index cho `ORDER BY ... LIMIT` |
| Index Only Scan | Lấy dữ liệu ngay trong index, không đụng heap | Mọi cột cần dùng đều nằm trong index, và page đã "all-visible" |
| Bitmap Index + Bitmap Heap Scan | Gom vị trí dòng từ một hay nhiều index thành bitmap, rồi đọc heap theo thứ tự vật lý | Số dòng trung bình, hoặc kết hợp nhiều index (`BitmapAnd`/`BitmapOr`) |

Bitmap Heap Scan có `Recheck Cond`, và nếu `work_mem` không đủ thì bitmap thành "lossy" (`Heap Blocks: lossy=...`), phải kiểm tra lại mọi dòng trong page.

### Thiết kế index từ query

- **Multi-tenant: `tenant_id` gần như luôn là cột đầu tiên.** Mọi query đều lọc theo tenant (nhất là khi có RLS), và index `(tenant_id, status, created_at DESC)` vừa lọc vừa sort.
- **Cột so sánh bằng trước, cột range/sort sau.** Câu "cột chọn lọc nhất đặt đầu" là lời khuyên sai nếu cột đó là range.
- **Partial index** cho tập con được hỏi nhiều: `ON jobs (run_at) WHERE status = 'queued'`. Index nhỏ, và chỉ được dùng khi điều kiện của query **suy ra được** predicate của index. Với prepared statement chạy generic plan, `WHERE status = $1` không dùng được partial index vì planner không biết `$1` là gì. Điều kiện cố định thì viết literal.
- **Covering index** `INCLUDE (total_minor)` cho phép Index Only Scan mà không làm cột đó thành một phần của khoá sort.
- **Expression index** `ON customers (tenant_id, lower(email))`: query phải viết **đúng** biểu thức `lower(email)`, viết `email ILIKE $1` sẽ không dùng được.
- **Mỗi index làm chậm ghi.** Ngoài ra, update một cột có index sẽ mất **HOT update** (heap-only tuple, update không phải sửa index), làm bảng ghi nhiều phình nhanh hơn.

### GIN cho JSONB và tìm kiếm chuỗi

| Cần gì | Index | Operator dùng được |
|---|---|---|
| Lọc theo nội dung `jsonb` | `USING gin (attrs jsonb_path_ops)` | `@>`, `@?`, `@@` (nhỏ và nhanh hơn opclass mặc định) |
| Kiểm tra key tồn tại | `USING gin (attrs)` (`jsonb_ops` mặc định) | Thêm `?`, `?|`, `?&` |
| Một key cụ thể, so sánh bằng hoặc range | B-tree `((attrs->>'brand'))` | `=`, `<`, `>`, `ORDER BY` |
| `ILIKE '%abc%'`, tìm gần đúng | `USING gin (name gin_trgm_ops)` (extension `pg_trgm`) | `LIKE`, `ILIKE`, `%`, `similarity()` |

Bẫy rất hay gặp: tạo GIN trên `attrs`, rồi query `WHERE attrs->>'brand' = 'Acme'`. GIN **không** phục vụ `->>`. Viết `attrs @> '{"brand": "Acme"}'`, hoặc tạo B-tree trên biểu thức. GIN cũng tốn khi ghi (có pending list `fastupdate`), nên không đặt lên bảng ghi rất nhiều nếu không thật cần.

### pg_stat_statements

Extension này gom thống kê theo **dạng chuẩn hoá** của query (hằng số thay bằng `$1`): số lần gọi, tổng và trung bình thời gian, số dòng, buffer. Bật bằng `shared_preload_libraries = 'pg_stat_statements'` rồi `CREATE EXTENSION pg_stat_statements`. Sắp theo `total_exec_time`, không phải `mean_exec_time`: một query 2 ms chạy 5 triệu lần một ngày đáng tối ưu hơn một báo cáo 3 giây chạy 10 lần. Đó cũng là cách phát hiện N+1 trên production: một query đơn giản với `calls` khổng lồ.

### Isolation level và anomaly

| Anomaly | Read Committed | Repeatable Read | Serializable |
|---|---|---|---|
| Dirty read | Không | Không | Không |
| Non-repeatable read, phantom | Có | Không (PG dùng một snapshot) | Không |
| Lost update (đọc ở app rồi ghi đè) | Có | Báo lỗi `40001` | Báo lỗi `40001` |
| Write skew | Có | Có | Báo lỗi `40001` |

**Write skew**: hai transaction đọc cùng một tập dữ liệu, mỗi bên ghi vào một dòng **khác nhau**, nên không có xung đột ghi nào, nhưng tổng thể vi phạm luật. Ví dụ luật "mỗi cửa hàng phải còn ít nhất một admin": hai admin cùng lúc tự hạ quyền của mình, mỗi bên kiểm tra thấy "vẫn còn người kia", kết quả là không còn admin nào. Cách sửa: Serializable kèm retry, hoặc `SELECT ... FOR UPDATE` trên **dòng cha** (tenant) để tuần tự hoá, hoặc biến luật thành constraint.

### Row lock: bốn mức, NOWAIT và SKIP LOCKED

| Lock | Ai lấy | Chặn |
|---|---|---|
| `FOR UPDATE` | `DELETE`, update cột khoá, `SELECT ... FOR UPDATE` | Mọi lock dòng khác |
| `FOR NO KEY UPDATE` | `UPDATE` thường (không đổi cột khoá) | Mọi lock trừ `FOR KEY SHARE` |
| `FOR SHARE` | `SELECT ... FOR SHARE` | Hai loại update |
| `FOR KEY SHARE` | Kiểm tra foreign key khi insert dòng con | Chỉ `FOR UPDATE` |

Hệ quả thực tế: `SELECT ... FROM orders WHERE id = $1 FOR UPDATE` sẽ chặn mọi insert vào `order_items` trỏ tới đơn đó, vì kiểm tra FK cần `FOR KEY SHARE`. Nếu bạn chỉ định update cột thường, dùng `FOR NO KEY UPDATE` để giảm tranh chấp.

- **`NOWAIT`**: lock không lấy được thì lỗi `55P03` ngay. Hợp với UI "đơn này đang được người khác sửa".
- **`SKIP LOCKED`**: bỏ qua dòng đang bị khoá. Dùng làm job queue ngay trên Postgres, nhiều worker lấy job mà không giẫm chân nhau. Kết quả không nhất quán, nên đừng dùng cho query nghiệp vụ thông thường.

### Lock bảng và hàng đợi lock

Lock xếp hàng theo thứ tự. Một transaction quên commit đang giữ `ACCESS SHARE` trên `orders` (chỉ vì đã `SELECT`). Migration `ALTER TABLE orders ...` cần `ACCESS EXCLUSIVE` nên phải chờ. Mọi `SELECT` đến sau lại xếp hàng **sau migration**. Kết quả: một câu `ALTER` "tức thì" làm cả app đứng. Phòng tránh bằng ba timeout:

- `lock_timeout` trong migration (vài giây), để migration tự bỏ cuộc và retry.
- `statement_timeout` cho role của app (ví dụ 15s), để không có query chạy vô hạn.
- `idle_in_transaction_session_timeout` (ví dụ 60s), giết session mở transaction rồi bỏ đó.

### Advisory lock

Lock theo một số `bigint` do app tự đặt ý nghĩa, không gắn với dòng nào. Dùng khi cần tuần tự hoá một việc mà không có dòng để khoá: sinh số hoá đơn liên tục theo tenant, đảm bảo chỉ một replica chạy một cron job. `pg_advisory_xact_lock(key)` tự nhả khi transaction kết thúc, là lựa chọn an toàn nhất. `pg_advisory_lock(key)` giữ theo **session**, phải tự `unlock`, và hỏng hoàn toàn khi đi qua PgBouncer transaction mode (lock nằm trên một server connection mà lần sau bạn không chắc lấy lại được). Key dạng chuỗi thì băm bằng `hashtextextended('invoice:' || tenant_id, 0)`.

### Deadlock trong thực tế

Ngoài trường hợp hai transaction khoá ngược thứ tự, deadlock hay đến từ: `UPDATE ... WHERE id = ANY($1)` (thứ tự khoá dòng không được đảm bảo), FK kết hợp với `FOR UPDATE` trên dòng cha, và batch upsert không sắp xếp. Cách sửa chung: `SELECT id ... ORDER BY id FOR UPDATE` trước khi update hàng loạt, sắp xếp dữ liệu trước khi upsert. Bật `log_lock_waits = on` để log những lần chờ lock lâu hơn `deadlock_timeout`.

### MVCC, VACUUM và bloat

`UPDATE` trong PostgreSQL không ghi đè: nó tạo **phiên bản dòng mới** và đánh dấu bản cũ hết hạn (`xmax`). `DELETE` cũng chỉ đánh dấu. Các bản cũ ("dead tuple") chỉ được dọn khi VACUUM chạy, và chỉ khi **không transaction nào còn có thể nhìn thấy** chúng.

- **Transaction dài là kẻ thù của VACUUM.** Một session `idle in transaction` 3 giờ giữ "xmin horizon" lại, dead tuple của cả database không được dọn, bảng và index phình to (bloat), query chậm dần. Replication slot bị bỏ quên cũng gây hệ quả tương tự.
- Autovacuum chạy khi số dead tuple vượt `threshold + scale_factor × số dòng` (mặc định 20%). Bảng lớn ghi nhiều nên giảm `autovacuum_vacuum_scale_factor` riêng cho bảng đó.
- VACUUM thường không trả dung lượng cho OS, chỉ để tái sử dụng. `VACUUM FULL` trả lại nhưng khoá `ACCESS EXCLUSIVE` cả bảng. Trên production dùng `pg_repack` hoặc `REINDEX CONCURRENTLY` cho index.
- Theo dõi `n_dead_tup`, `last_autovacuum` trong `pg_stat_user_tables`.

### Connection pooling với PgBouncer

| Mode | Server connection gắn với client trong | Ghi chú |
|---|---|---|
| `session` | Cả session | An toàn nhất, nhưng tiết kiệm ít connection |
| `transaction` | Một transaction | Phổ biến nhất, hàng nghìn client dùng chung vài chục connection |
| `statement` | Một câu lệnh | Không cho transaction nhiều câu, hiếm dùng |

Ở transaction mode, mọi **trạng thái session** đều không đáng tin: `SET` không có `LOCAL`, advisory lock theo session, `LISTEN/NOTIFY`, temp table, cursor `WITH HOLD`. Client sau có thể nhận server connection còn mang `SET app.tenant_id` của client trước, một lỗ hổng rò dữ liệu giữa tenant (xem bài Row-Level Security trong PostgreSQL). Prepared statement ở mức protocol được hỗ trợ từ PgBouncer 1.21 qua `max_prepared_statements`. Migration và job cần session (advisory lock của migrator) nên kết nối thẳng vào Postgres, không qua PgBouncer.

## Ví dụ

Đọc một plan chậm (rút gọn):

```text
# EXPLAIN (ANALYZE, BUFFERS) — danh sách đơn đã thanh toán của một tenant
Limit (actual time=412.3..412.4 rows=20 loops=1)
  Buffers: shared hit=1204 read=38110
  -> Sort (actual time=412.3..412.3 rows=20 loops=1)
       Sort Key: created_at DESC
       Sort Method: top-N heapsort  Memory: 30kB
       -> Bitmap Heap Scan on orders (actual time=9.1..401.7 rows=61234 loops=1)
            Recheck Cond: (tenant_id = '0193...'::uuid)
            Filter: (status = 'paid'::text)
            Rows Removed by Filter: 140876
            -> Bitmap Index Scan on orders_tenant_id_idx (rows=202110 loops=1)
# Đọc: lấy 200k dòng của tenant, lọc bỏ 140k, sort để lấy 20. read=38110 page từ đĩa.
# Sửa: index (tenant_id, status, created_at DESC) → Index Scan, không Sort, vài chục buffer.
```

Index cho các query chính của SaaS POS:

```sql
-- db/indexes.sql
-- Danh sách đơn theo trạng thái, mới nhất trước; INCLUDE để Index Only Scan
CREATE INDEX CONCURRENTLY orders_tenant_status_created_idx
  ON orders (tenant_id, status, created_at DESC) INCLUDE (total_minor);

-- Chỉ đơn đang mở (tập nhỏ, hỏi liên tục ở màn hình quầy)
CREATE INDEX CONCURRENTLY orders_open_idx
  ON orders (tenant_id, created_at) WHERE status = 'open';

-- Lọc sản phẩm theo thuộc tính JSONB: WHERE attrs @> '{"brand": "Acme"}'
CREATE INDEX CONCURRENTLY products_attrs_gin ON products USING gin (attrs jsonb_path_ops);

-- Ô tìm kiếm: WHERE name ILIKE '%sữa tươi%'
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY products_name_trgm ON products USING gin (name gin_trgm_ops);

-- FK không tự có index: cần cho JOIN và cho DELETE/UPDATE ở bảng cha
CREATE INDEX CONCURRENTLY order_items_product_idx ON order_items (tenant_id, product_id);
```

Top query theo tổng thời gian:

```sql
-- db/top-queries.sql
SELECT calls,
       round(total_exec_time::numeric / 1000, 1) AS total_s,
       round(mean_exec_time::numeric, 2)         AS mean_ms,
       rows / nullif(calls, 0)                   AS rows_per_call,
       round(100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
       left(query, 100)                          AS query
  FROM pg_stat_statements
 ORDER BY total_exec_time DESC
 LIMIT 15;
```

Job queue trên Postgres với `SKIP LOCKED`. Một câu lệnh duy nhất, lock chỉ giữ trong câu lệnh đó, cột `locked_at` đóng vai trò lease:

```ts
// src/jobs/claim-jobs.ts
import type { Pool } from 'pg';

export async function claimJobs(pool: Pool, workerId: string, limit = 10) {
  const { rows } = await pool.query(
    `UPDATE jobs
        SET status = 'running', locked_by = $1, locked_at = now(), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM jobs
         WHERE status = 'queued' AND run_at <= now()
         ORDER BY run_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED) -- worker khác bỏ qua các dòng này thay vì chờ
      RETURNING id, kind, payload`,
    [workerId, limit],
  );
  return rows;
}
// Cần thêm: một "reaper" trả job về 'queued' khi locked_at quá 5 phút (worker chết giữa chừng)
// và partial index: CREATE INDEX ON jobs (run_at) WHERE status = 'queued';
```

Số hoá đơn liên tục theo tenant bằng advisory lock theo transaction (dùng `withTransaction` từ bài Index, transaction và vấn đề N+1):

```ts
// src/invoices/next-number.ts
import type { PoolClient } from 'pg';

export async function insertInvoice(c: PoolClient, tenantId: string, orderId: string) {
  // Tuần tự hoá theo tenant; tự nhả khi COMMIT/ROLLBACK, an toàn với PgBouncer transaction mode
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`invoice:${tenantId}`]);
  const { rows: [inv] } = await c.query(
    `INSERT INTO invoices (tenant_id, order_id, number)
     SELECT $1, $2, coalesce(max(number), 0) + 1 FROM invoices WHERE tenant_id = $1
     RETURNING number`,
    [tenantId, orderId],
  );
  return inv.number as number;
}
// Thay thế không cần advisory lock: bảng counter một dòng/tenant,
// UPDATE invoice_counters SET last = last + 1 WHERE tenant_id = $1 RETURNING last
```

Tìm ai đang chặn ai khi production "đứng":

```sql
-- db/who-blocks.sql
SELECT pid,
       pg_blocking_pids(pid)        AS blocked_by,
       state,
       wait_event_type || ':' || wait_event AS waiting_on,
       now() - xact_start           AS xact_age,
       left(query, 80)              AS query
  FROM pg_stat_activity
 WHERE datname = current_database() AND (state <> 'idle' OR xact_start IS NOT NULL)
 ORDER BY xact_start;
-- Kẻ chặn thường là một dòng 'idle in transaction' có xact_age rất lớn.
-- Huỷ query: SELECT pg_cancel_backend(pid); đóng hẳn session: SELECT pg_terminate_backend(pid);
```

Cấu hình PgBouncer tối thiểu:

```ini
; pgbouncer.ini
[databases]
app = host=postgres port=5432 dbname=app

[pgbouncer]
listen_port = 6432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
; số server connection tới Postgres cho mỗi cặp user/database
default_pool_size = 20
; số client (connection từ pool của các instance Node) được phép kết nối
max_client_conn = 2000
; hỗ trợ prepared statement ở transaction mode (PgBouncer 1.21+)
max_prepared_statements = 200
```

## Lỗi thường gặp

- **Kết luận từ `EXPLAIN` không có `ANALYZE`**, hoặc chạy trên DB dev 100 dòng. Planner chọn plan khác hẳn khi dữ liệu và thống kê khác.
- **GIN trên `jsonb` nhưng query dùng `->>`**, hoặc expression index `lower(email)` nhưng query viết `email ILIKE`. Index tồn tại mà không bao giờ được dùng.
- **Index không có `tenant_id` ở đầu** trong app multi-tenant, hoặc `UNIQUE (sku)` thay vì `UNIQUE (tenant_id, sku)`.
- **`SELECT ... FOR UPDATE` qua `pool.query()` hoặc ngoài transaction.** Lock được nhả ngay khi câu lệnh xong, không bảo vệ gì cả. AI hay sinh ra kiểu code này.
- **Giữ transaction trong lúc gọi API ngoài** hoặc xử lý job dài. Vừa giữ lock, vừa chặn VACUUM.
- **Dùng session-level `SET`, `pg_advisory_lock` hoặc `LISTEN` qua PgBouncer transaction mode.**
- **Chạy migration không có `lock_timeout`**, hoặc `VACUUM FULL`/`CLUSTER` trên bảng production đang chạy.
- **Isolation Repeatable Read/Serializable mà không retry `40001`**, hoặc retry chỉ câu lệnh lỗi thay vì cả transaction.

## Câu hỏi phỏng vấn

**1. Một query chậm trên production. Bạn điều tra thế nào?**

> Gợi ý: Xác định query từ `pg_stat_statements` (theo `total_exec_time`) hoặc APM. Chạy `EXPLAIN (ANALYZE, BUFFERS)` với tham số thật trên bản sao dữ liệu thật. Tìm: ước tính lệch thực tế (stale stats, cột tương quan), Seq Scan với `Rows Removed by Filter` lớn, Sort trước `LIMIT`, Nested Loop có `loops` lớn, `read` buffers lớn. Kiểm tra cả lock (`pg_stat_activity`, `pg_blocking_pids`) vì query "chậm" có khi chỉ đang chờ lock. Sửa, rồi đo lại.

**2. Bitmap Heap Scan khác Index Scan thế nào? Khi nào planner chọn Seq Scan dù có index?**

> Gợi ý: Index Scan đi từng dòng theo thứ tự index, nhảy sang heap ngẫu nhiên, hợp với ít dòng hoặc cần thứ tự. Bitmap gom vị trí dòng rồi đọc heap theo thứ tự vật lý, hợp với số dòng trung bình và kết hợp được nhiều index. Seq Scan thắng khi lấy tỷ lệ lớn của bảng hoặc bảng nhỏ, vì đọc tuần tự rẻ hơn đọc ngẫu nhiên. Nêu `random_page_cost` (mặc định 4, nên giảm trên SSD).

**3. Write skew là gì? Level nào chặn được?**

> Gợi ý: Hai transaction đọc chung một điều kiện, ghi vào các dòng khác nhau, tổng thể vi phạm luật (ví dụ không còn admin nào). Read Committed và Repeatable Read không chặn được vì không có xung đột ghi. Serializable (SSI) phát hiện và ném `40001`. Cách khác: khoá dòng cha bằng `FOR UPDATE` để tuần tự hoá, hoặc đưa luật vào constraint/trigger.

**4. Bạn làm job queue trên PostgreSQL thế nào? Khi nào nên chuyển sang Kafka/BullMQ?**

> Gợi ý: Bảng `jobs`, claim bằng `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`, lease bằng `locked_at` và reaper, retry với `attempts`, partial index cho `status = 'queued'`. Ưu điểm: enqueue trong cùng transaction với dữ liệu nghiệp vụ (không cần outbox), không thêm hạ tầng. Nhược: tạo nhiều dead tuple, cần VACUUM tốt, throughput giới hạn. Chuyển sang BullMQ/Kafka khi cần throughput rất cao, fan-out nhiều consumer, hoặc replay sự kiện (xem bài Kafka cho Node.js: topic, partition, consumer group).

**5. Vì sao một `ALTER TABLE ADD COLUMN` "tức thì" lại làm sập app? Phòng tránh thế nào?**

> Gợi ý: Nó cần `ACCESS EXCLUSIVE`, phải chờ transaction đang giữ lock (kể cả chỉ `SELECT`, nhất là session `idle in transaction`). Trong lúc chờ, mọi query mới xếp hàng sau nó. Phòng tránh: `lock_timeout` ngắn kèm retry, `idle_in_transaction_session_timeout`, kiểm tra `pg_stat_activity` trước khi migrate, chạy migration lúc ít traffic.

**6. PgBouncer transaction mode ảnh hưởng gì đến code của bạn?**

> Gợi ý: Không dùng được trạng thái session: `SET` thường, advisory lock theo session, `LISTEN/NOTIFY`, temp table, cursor `WITH HOLD`. Dùng `SET LOCAL`/`set_config(..., true)` bên trong transaction. Prepared statement cần PgBouncer 1.21+ với `max_prepared_statements`. Migration kết nối thẳng DB. Tính kích thước: tổng pool của các instance ≤ `max_client_conn`, còn `default_pool_size` quyết định số connection thật tới Postgres.

## Bài tập

1. Sinh 2 triệu đơn hàng cho 200 tenant, phân phối lệch (một tenant chiếm 30%). So sánh plan của cùng một query cho tenant lớn và tenant nhỏ, giải thích vì sao planner chọn khác nhau.
2. Tạo GIN `jsonb_path_ops` trên `products.attrs`. Viết ba query lọc theo `brand` (dùng `@>`, `->>`, `@?` với jsonpath) và ghi lại query nào dùng được index.
3. Tái hiện write skew với luật "ít nhất một admin" ở Repeatable Read, rồi sửa bằng Serializable kèm `withRetry` và bằng `FOR UPDATE` trên dòng tenant.
4. Chạy PgBouncer ở transaction mode bằng Docker. Viết script chứng minh `SET app.tenant_id` (không `LOCAL`) từ client thứ nhất "rò" sang client thứ hai, rồi sửa bằng `set_config(..., true)` trong transaction.

## Đọc thêm

- [PostgreSQL: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL: Index types](https://www.postgresql.org/docs/current/indexes-types.html) và [GIN operator classes](https://www.postgresql.org/docs/current/gin.html)
- [PostgreSQL: pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html)
- [PostgreSQL: Explicit Locking (row-level và advisory lock)](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL: Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html)
- [PgBouncer: Features và giới hạn của từng pool mode](https://www.pgbouncer.org/features.html)
