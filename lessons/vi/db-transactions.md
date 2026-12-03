## Mục tiêu

- Hiểu B-tree index, biết khi nào index được dùng và cách chọn thứ tự cột cho composite index.
- Đọc được `EXPLAIN ANALYZE` để tìm nguyên nhân query chậm.
- Viết transaction đúng với `pg`, nắm các isolation level của PostgreSQL, xử lý lost update và deadlock.
- Nhận diện và sửa lỗi N+1 query.

## Khái niệm

### B-tree index

Index mặc định của PostgreSQL là **B-tree**: một cây đã sắp xếp, tìm một giá trị mất O(log n) thay vì quét cả bảng. B-tree phục vụ được `=`, `<`, `>`, `BETWEEN`, `IN`, `ORDER BY` và `LIKE 'abc%'` (chỉ khi khớp tiền tố; collation khác `C` thì cần `text_pattern_ops`).

- `PRIMARY KEY` và `UNIQUE` tự tạo index. **Foreign key thì không.** Cột `contracts.firm_id` cần tự tạo index, nếu không thì JOIN chậm và `DELETE` một firm sẽ quét cả bảng `contracts`.
- Index không miễn phí. Mỗi `INSERT`/`UPDATE` phải cập nhật mọi index của bảng, và index tốn dung lượng. Index không ai dùng (`pg_stat_user_indexes.idx_scan = 0`) nên xoá.
- Các loại khác nên biết tên: **GIN** cho `jsonb`, mảng, full-text; **partial index** (`WHERE status <> 'signed'`); **expression index** (`lower(email)`); **covering index** (`INCLUDE (title)`) để có Index Only Scan.

### Composite index: thứ tự cột quyết định tất cả

Index `(firm_id, status, created_at DESC)` được sắp theo `firm_id`, trong cùng `firm_id` thì theo `status`, rồi đến `created_at`, giống danh bạ xếp theo họ rồi đến tên. Từ đó có quy tắc **leftmost prefix**:

| Query | Dùng index? |
|---|---|
| `WHERE firm_id = $1` | Có |
| `WHERE firm_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 20` | Có, và không cần sort |
| `WHERE status = $2` | Thường là không (thiếu cột đầu) |
| `WHERE firm_id = $1 ORDER BY created_at` | Lọc được theo `firm_id` nhưng vẫn phải sort |

Quy tắc chọn thứ tự: **cột so sánh bằng (`=`) trước, cột range hoặc sort sau.** Cột range đặt ở giữa sẽ "cắt" index: với `(firm_id, created_at, status)` và điều kiện `created_at > ...`, cột `status` chỉ còn dùng để lọc chứ không dùng để seek. PostgreSQL 18 có *skip scan*, đôi khi dùng được index dù thiếu cột đầu (khi cột đầu có ít giá trị khác nhau), nhưng đừng thiết kế dựa vào nó.

### Đọc EXPLAIN ANALYZE

`EXPLAIN` cho xem kế hoạch với số liệu **ước tính**. `EXPLAIN ANALYZE` **chạy thật** query và in thêm `actual time`, `rows`, `loops`. Thêm `BUFFERS` để thấy số page đọc. Những điều cần tìm:

- **Seq Scan** trên bảng lớn kèm `Rows Removed by Filter` rất lớn: thiếu index phù hợp.
- **Ước tính lệch xa thực tế** (`rows=10` nhưng actual `rows=50000`): thống kê cũ, chạy `ANALYZE`. Planner chọn sai plan phần lớn vì lý do này.
- Node **Sort** ngay trên `LIMIT`: index chưa phục vụ được `ORDER BY`.
- **Nested Loop** với `loops` rất lớn: chi phí thật là `time × loops`.

Seq Scan không phải lúc nào cũng xấu. Bảng nhỏ, hoặc query lấy phần lớn số dòng, thì quét tuần tự rẻ hơn nhảy qua index. Cẩn thận: `EXPLAIN ANALYZE` một câu `UPDATE`/`DELETE` là **ghi thật**, hãy bọc trong `BEGIN; ... ROLLBACK;`.

### Transaction và isolation level

Transaction gom nhiều câu lệnh thành một đơn vị: hoặc tất cả cùng commit, hoặc không câu nào có hiệu lực. Với `pg`, mọi câu trong transaction phải chạy trên **cùng một client** lấy từ `pool.connect()`.

| Level (PostgreSQL) | Snapshot | Vẫn có thể xảy ra | Dùng khi |
|---|---|---|---|
| **Read Committed** (mặc định) | Mỗi câu lệnh một snapshot | Non-repeatable read, phantom, lost update nếu read-modify-write ở app | Hầu hết trường hợp |
| **Repeatable Read** | Một snapshot cho cả transaction | Write skew. Ghi đè dòng đã bị transaction khác sửa thì lỗi `40001` | Báo cáo cần nhất quán, logic đọc rồi ghi |
| **Serializable** | Như RR, thêm SSI phát hiện mọi xung đột | Không bất thường nào, đổi lại hay gặp lỗi `40001` | Luật nghiệp vụ phức tạp, ít tranh chấp |

PostgreSQL coi Read Uncommitted như Read Committed (không có dirty read). Ở RR và Serializable, **app bắt buộc phải retry** khi gặp `40001`.

**Lost update** là lỗi hay gặp nhất. Hai request cùng đọc `remaining = 5`, cùng tính ra 4, cùng ghi 4. Hai lần dùng nhưng chỉ trừ một. Có 4 cách sửa:

1. **UPDATE nguyên tử có điều kiện**: `SET remaining = remaining - 1 WHERE remaining > 0`. Đơn giản và nhanh nhất.
2. **`SELECT ... FOR UPDATE`** (pessimistic lock): khoá dòng, transaction khác muốn khoá dòng đó phải chờ đến khi COMMIT. Biến thể: `NOWAIT` (báo lỗi ngay), `SKIP LOCKED` (bỏ qua dòng đang bị khoá, dùng để làm job queue trên Postgres).
3. **Optimistic locking**: cột `version`, `UPDATE ... SET version = version + 1 WHERE id = $1 AND version = $2`. Nếu `rowCount = 0` thì có người sửa trước, trả 409 hoặc retry. Hợp với UI chỉnh sửa hợp đồng lâu.
4. **Serializable kèm retry.**

### Deadlock

T1 khoá dòng A rồi chờ B, T2 khoá B rồi chờ A. PostgreSQL phát hiện sau `deadlock_timeout` (mặc định 1s) và huỷ một transaction với mã `40P01`. Cách phòng: **luôn khoá theo cùng một thứ tự** (ví dụ `ORDER BY id FOR UPDATE`), giữ transaction ngắn, và retry khi gặp `40P01`.

Quy tắc vàng: **không gọi HTTP, LLM hay gửi email bên trong transaction.** Lock và connection bị giữ suốt thời gian chờ mạng. Nếu cần side effect sau khi commit, dùng outbox pattern: ghi một dòng `outbox` trong cùng transaction, worker đọc ra rồi gửi (xem bài Background job với BullMQ).

### N+1 query

Lấy 20 hợp đồng (1 query), rồi với **mỗi** hợp đồng lại query danh sách điều khoản (20 query): tổng 21 round-trip. Dev chỉ có 20 dòng nên không thấy, production có 500 dòng là chậm. Thủ phạm thường là lazy loading của ORM, vòng lặp `for ... await`, hoặc resolver GraphQL. Cách sửa:

- **JOIN**, có thể gom bằng `json_agg`: 1 query.
- **Batch bằng `= ANY($1)`**: 2 query cho mọi kích thước danh sách.
- **DataLoader**: gom các lời gọi `load(id)` trong cùng một tick thành một batch. Hợp với GraphQL, nơi mỗi resolver không biết resolver khác. Phải tạo loader **mỗi request** để cache không rò dữ liệu giữa các user.
- ORM: Prisma `include`, TypeORM `relations` / `leftJoinAndSelect`. Tránh lazy relation.

Phát hiện: đếm số query mỗi request trong log, `pg_stat_statements`, hoặc trace APM (xem bài Logging, metrics và tracing).

## Ví dụ

Dùng lại Docker Postgres, `db.mjs` và bảng ở bài PostgreSQL, ORM và migration. Sinh 500 nghìn hợp đồng:

```sql
INSERT INTO firms (name) SELECT 'Firm ' || i FROM generate_series(1, 100) AS i;
INSERT INTO contracts (firm_id, title, status, created_at)
SELECT 1 + i % 100, 'Hợp đồng #' || i,
       (ARRAY['draft', 'review', 'signed'])[1 + i % 3],
       now() - i * interval '1 minute'
FROM generate_series(1, 500000) AS i;
ANALYZE contracts;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at FROM contracts
WHERE firm_id = 42 AND status = 'signed'
ORDER BY created_at DESC LIMIT 20;
```

Kết quả (rút gọn) trước và sau `CREATE INDEX ON contracts (firm_id, status, created_at DESC)`:

```text
# Trước: quét cả bảng, lọc bỏ ~500k dòng, rồi sort
Limit (actual time=8.478..9.378 rows=20 loops=1)
  -> Gather Merge -> Sort (Sort Key: created_at DESC)
     -> Parallel Seq Scan on contracts (rows=556 loops=3)
          Rows Removed by Filter: 166111
Execution Time: 9.393 ms

# Sau: đi thẳng vào index, dữ liệu đã đúng thứ tự, không còn Sort
Limit (actual time=0.015..0.025 rows=20 loops=1)
  -> Index Scan using contracts_firm_status_created_idx on contracts
       Index Cond: ((firm_id = 42) AND (status = 'signed'::text))
Execution Time: 0.031 ms
```

Helper transaction `tx.mjs`, dùng cho cả app:

```js
import { setTimeout as sleep } from 'node:timers/promises';
import { pool } from './db.mjs';

const LEVELS = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

export async function withTransaction(fn, isolation = 'READ COMMITTED') {
  if (!LEVELS.has(isolation)) throw new Error(`isolation không hợp lệ: ${isolation}`);
  const client = await pool.connect(); // transaction phải chạy trên MỘT connection
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // không để lỗi ROLLBACK che lỗi gốc
    throw err;
  } finally {
    client.release(); // luôn trả connection, kể cả khi lỗi
  }
}

// 40001 serialization_failure, 40P01 deadlock_detected: chạy lại CẢ transaction là an toàn
const RETRYABLE = new Set(['40001', '40P01']);

export async function withRetry(fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!RETRYABLE.has(err.code) || i >= attempts) throw err;
      await sleep(2 ** i * 10 + Math.random() * 10); // backoff + jitter
    }
  }
}
```

Lost update với quota phân tích AI của một firm (quota = 5, bắn 10 request đồng thời):

```js
// quota.mjs — chạy: node quota.mjs naive | lock | atomic
import { setTimeout as sleep } from 'node:timers/promises';
import { pool } from './db.mjs';
import { withTransaction } from './tx.mjs';

await pool.query(`
  CREATE TABLE IF NOT EXISTS ai_quota (firm_id bigint PRIMARY KEY, remaining int NOT NULL);
  INSERT INTO ai_quota VALUES (1, 5) ON CONFLICT (firm_id) DO UPDATE SET remaining = 5`);

const strategies = {
  naive: () => withTransaction(async (c) => {
    const { rows: [q] } = await c.query('SELECT remaining FROM ai_quota WHERE firm_id = 1');
    if (q.remaining <= 0) return false;
    await sleep(20); // logic khác ở app
    await c.query('UPDATE ai_quota SET remaining = $1 WHERE firm_id = 1', [q.remaining - 1]);
    return true;
  }),
  lock: () => withTransaction(async (c) => {
    const { rows: [q] } = await c.query(
      'SELECT remaining FROM ai_quota WHERE firm_id = 1 FOR UPDATE'); // request sau chờ ở đây
    if (q.remaining <= 0) return false;
    await sleep(20);
    await c.query('UPDATE ai_quota SET remaining = remaining - 1 WHERE firm_id = 1');
    return true;
  }),
  atomic: async () => {
    const { rowCount } = await pool.query(
      'UPDATE ai_quota SET remaining = remaining - 1 WHERE firm_id = 1 AND remaining > 0');
    return rowCount === 1;
  },
};

const mode = process.argv[2] ?? 'naive';
const results = await Promise.allSettled(Array.from({ length: 10 }, strategies[mode]));
const { rows: [q] } = await pool.query('SELECT remaining FROM ai_quota WHERE firm_id = 1');
console.log({ mode, ok: results.filter((r) => r.value === true).length, remaining: q.remaining });
await pool.end();
```

Kết quả: `naive` cho `ok: 10` dù quota chỉ có 5, và `remaining` còn lớn hơn 0. `lock` và `atomic` đều cho `ok: 5, remaining: 0`. Nếu chạy bản `naive` với `'REPEATABLE READ'`, phần lớn request sẽ ném lỗi `40001`, nên phải bọc trong `withRetry`.

Deadlock: hai lệnh chuyển tiền giữa hai tài khoản, ngược chiều nhau:

```js
const transfer = (from, to) => withTransaction(async (c) => {
  await c.query('UPDATE accounts SET balance = balance - 10 WHERE id = $1', [from]);
  await sleep(100); // để transaction kia kịp khoá dòng còn lại
  await c.query('UPDATE accounts SET balance = balance + 10 WHERE id = $1', [to]);
});
await Promise.allSettled([transfer(1, 2), transfer(2, 1)]);
// Sau ~1 giây: một bên OK, bên kia lỗi 40P01 "deadlock detected"
// Sửa: luôn update id nhỏ trước, ví dụ duyệt [from, to].sort((a, b) => a - b)
```

N+1 và hai cách sửa (bảng `clauses(contract_id, position, body)` có index trên `contract_id`):

```js
// N+1: 21 query
const { rows: contracts } = await pool.query(
  'SELECT id, title FROM contracts WHERE firm_id = $1 ORDER BY id LIMIT 20', [42]);
for (const c of contracts) {
  c.clauses = (await pool.query(
    'SELECT position, body FROM clauses WHERE contract_id = $1 ORDER BY position', [c.id])).rows;
}

// Batch: 2 query, bất kể bao nhiêu hợp đồng
const { rows: clauses } = await pool.query(
  'SELECT contract_id, position, body FROM clauses WHERE contract_id = ANY($1) ORDER BY position',
  [contracts.map((c) => c.id)]); // mảng JS -> mảng Postgres
const byContract = Map.groupBy(clauses, (cl) => cl.contract_id);
for (const c of contracts) c.clauses = byContract.get(c.id) ?? [];

// JOIN: 1 query, Postgres tự gom thành JSON
const { rows } = await pool.query(`
  SELECT c.id, c.title,
         coalesce(json_agg(json_build_object('position', cl.position, 'body', cl.body)
                  ORDER BY cl.position) FILTER (WHERE cl.id IS NOT NULL), '[]') AS clauses
    FROM (SELECT id, title FROM contracts WHERE firm_id = $1 ORDER BY id LIMIT 20) c
    LEFT JOIN clauses cl ON cl.contract_id = c.id
   GROUP BY c.id, c.title
   ORDER BY c.id`, [42]);
```

Với DataLoader (`npm i dataloader`), hàm batch chính là query `ANY($1)` ở trên, chỉ cần trả kết quả **đúng thứ tự và độ dài** của mảng key: `return ids.map((id) => byContract.get(id) ?? [])`.

## Lỗi thường gặp

- **Chạy `BEGIN` bằng `pool.query()`.** Mỗi lần `pool.query` có thể dùng một connection khác, nên `BEGIN`, `UPDATE`, `COMMIT` rơi vào ba connection khác nhau. Không có transaction nào cả, và một connection bị trả về pool ở trạng thái "đang mở transaction".
- **Quên `release()`** trong nhánh lỗi. Sau vài chục lỗi, pool cạn và cả app treo. Luôn `release()` trong `finally`.
- **`throw` bên trong transaction khi muốn giữ lại một phần thay đổi**, ví dụ ghi audit log rồi báo lỗi. `throw` sẽ ROLLBACK luôn bản ghi đó. Hãy return kết quả, commit, rồi mới throw ở ngoài.
- **Tạo index cho mọi cột** "cho chắc". Ghi chậm đi, và planner vẫn không dùng được nếu thứ tự cột không khớp query.
- **Quên index trên cột foreign key.**
- **Dùng Serializable mà không có retry.** Lỗi `40001` là hành vi bình thường ở level này, không phải bug.
- **Transaction dài**: gọi LLM, upload file S3 hay chờ user trong lúc giữ lock.

## Câu hỏi phỏng vấn

**1. Có index `(firm_id, status, created_at)`. Query `WHERE status = 'signed'` có dùng được không? Thiết kế composite index thế nào?**

> Gợi ý: Thường là không, vì B-tree sắp theo cột đầu là `firm_id` (leftmost prefix). PG 18 có skip scan nhưng chỉ hiệu quả khi cột đầu có ít giá trị khác nhau. Quy tắc: cột `=` trước, cột range/`ORDER BY` sau. Thiết kế từ các query thực tế, không từ schema. Kiểm chứng bằng `EXPLAIN ANALYZE`, đếm số index trên bảng hay ghi, và cân nhắc partial/covering index.

**2. Các isolation level trong PostgreSQL khác nhau thế nào? Mặc định là gì?**

> Gợi ý: Mặc định là Read Committed: mỗi câu lệnh thấy dữ liệu đã commit tại thời điểm câu lệnh bắt đầu. Repeatable Read dùng một snapshot cho cả transaction (snapshot isolation), nếu ghi vào dòng mà transaction khác đã sửa thì lỗi 40001, nhưng vẫn có write skew. Serializable dùng SSI, đảm bảo kết quả tương đương chạy tuần tự, đổi lại có thể ném 40001 bất cứ lúc nào nên app phải retry cả transaction. PG không có dirty read ở bất kỳ level nào.

**3. Hai request cùng trừ quota/số dư. Làm sao tránh lost update?**

> Gợi ý: Ưu tiên một câu UPDATE nguyên tử có điều kiện (`SET x = x - 1 WHERE x > 0`) rồi kiểm tra `rowCount`. Nếu logic giữa đọc và ghi phức tạp thì dùng `SELECT ... FOR UPDATE`. Với chỉnh sửa lâu (user mở form) thì dùng optimistic locking bằng cột `version`. Hoặc Serializable kèm retry. Thêm `CHECK (remaining >= 0)` làm lưới an toàn cuối cùng.

**4. Deadlock là gì, Postgres xử lý ra sao, phòng tránh thế nào?**

> Gợi ý: Hai transaction chờ lock của nhau theo vòng. Postgres phát hiện sau `deadlock_timeout` và huỷ một bên với 40P01. Phòng tránh: khoá tài nguyên theo thứ tự cố định (sort id), giữ transaction ngắn, không gọi I/O ngoài trong transaction, lock sớm bằng `FOR UPDATE` thay vì nâng cấp lock giữa chừng. App nên retry khi gặp 40P01.

**5. N+1 là gì? Sửa thế nào trong REST và trong GraphQL?**

> Gợi ý: 1 query lấy danh sách cộng N query lấy dữ liệu liên quan, tức N round-trip. REST: JOIN, hoặc batch `WHERE id = ANY($1)` rồi ghép trong bộ nhớ, hoặc `include` / `relations` của ORM. GraphQL: DataLoader tạo theo request, gom các `load()` trong cùng một tick. Phát hiện bằng log số query mỗi request, `pg_stat_statements` và tracing. Viết test khẳng định số query không tăng theo N.

## Bài tập

1. Tạo dữ liệu như ví dụ, chạy `EXPLAIN (ANALYZE, BUFFERS)` cho 3 query: lọc theo `firm_id`, theo `status`, theo `firm_id` + `ORDER BY created_at`. Thử ba thứ tự cột index khác nhau và ghi lại plan.
2. Chạy `quota.mjs` ở cả ba chế độ. Thêm chế độ `optimistic` dùng cột `version` và `withRetry`.
3. Sửa ví dụ deadlock để không bao giờ xảy ra deadlock nữa, rồi chạy 100 lần chuyển tiền ngẫu nhiên giữa 5 tài khoản để kiểm chứng tổng số dư không đổi.
4. Viết một wrapper đếm số query theo request (bọc `pool.query`), cho một endpoint bị N+1, rồi sửa nó và viết test khẳng định số query không vượt quá 2.

## Đọc thêm

- [PostgreSQL: Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)
- [PostgreSQL: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [PostgreSQL: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [node-postgres: Transactions](https://node-postgres.com/features/transactions)
- [DataLoader](https://github.com/graphql/dataloader)
