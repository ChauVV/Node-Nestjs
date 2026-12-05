## Mục tiêu

- Thiết kế bảng PostgreSQL với kiểu dữ liệu và constraint đúng, để chính database bảo vệ dữ liệu.
- Dùng driver `pg`: `Pool`, parameterised query, và các bẫy về kiểu dữ liệu khi đọc kết quả.
- Biết chọn giữa raw SQL, query builder và ORM (Prisma, TypeORM).
- Hiểu migration: vì sao cần, up/down, và cách đổi schema trên production mà không downtime.

## Khái niệm

### Vì sao PostgreSQL

PostgreSQL là lựa chọn mặc định cho backend Node hiện nay. Nó có ACID đầy đủ, constraint mạnh, `jsonb` cho dữ liệu bán cấu trúc, full-text search và nhiều extension (ví dụ `pgvector` cho RAG, xem bài Tích hợp AI). Trong legal tech, dữ liệu hợp đồng phải chính xác và kiểm toán được, nên tính đúng đắn quan trọng hơn tốc độ ghi thô.

### Kiểu dữ liệu nên dùng

| Nhu cầu | Nên dùng | Tránh |
|---|---|---|
| Khoá chính | `bigint GENERATED ALWAYS AS IDENTITY` hoặc `uuid` | `serial` (cú pháp cũ), `int` (dễ tràn) |
| Chuỗi | `text`, thêm `CHECK` nếu cần giới hạn độ dài | `varchar(255)` theo thói quen |
| Thời điểm | `timestamptz` | `timestamp` (không biết là giờ ở đâu) |
| Tiền | `numeric(18, 2)` hoặc số nguyên theo đơn vị nhỏ nhất | `real`, `double precision` (sai số làm tròn) |
| Dữ liệu linh hoạt | `jsonb` | `json` (lưu nguyên văn, không có GIN index) |

`timestamptz` không lưu múi giờ. Nó lưu một thời điểm tuyệt đối (UTC) và chuyển sang múi giờ của session khi đọc. Với `uuid`, `gen_random_uuid()` (v4) có sẵn nhưng ngẫu nhiên hoàn toàn, nên insert nhiều sẽ làm B-tree index phân mảnh. PostgreSQL 18 có `uuidv7()`, sắp xếp theo thời gian, khắc phục được việc này.

### Constraint: để database giữ luật

App có bug, có nhiều service cùng ghi, có người chạy script tay. Luật nào quan trọng thì đặt trong DB: `NOT NULL`, `UNIQUE`, `FOREIGN KEY`, `CHECK`. Khi vi phạm, Postgres trả về mã SQLSTATE trong `err.code`: `23505` (unique), `23503` (foreign key), `23514` (check). App map các mã này sang HTTP 409/422.

Kiểu "kiểm tra email đã tồn tại chưa rồi mới insert" ở tầng app luôn có race condition. Hai request cùng kiểm tra, cùng thấy chưa có, cùng insert. Cách đúng là đặt `UNIQUE` rồi bắt lỗi `23505`, hoặc dùng `INSERT ... ON CONFLICT`.

### Driver `pg`: Client và Pool

- Mỗi connection PostgreSQL là **một process** bên server, tốn vài MB RAM. Mở connection mất thời gian cho TCP, TLS và xác thực. Không thể mỗi request mở một connection.
- `Pool` giữ sẵn tối đa `max` connection để cho mượn. `pool.query()` tự mượn rồi tự trả. Khi cần nhiều câu lệnh trên **cùng một** connection (transaction), dùng `pool.connect()` và `client.release()` (xem bài Index, transaction và N+1).
- Tổng `max` của mọi instance phải nhỏ hơn `max_connections` của server (mặc định 100), còn chừa chỗ cho migration và admin. 10 pod × `max: 20` = 200 sẽ gây lỗi `sorry, too many clients already`. Khi có nhiều instance, đặt PgBouncer phía trước.
- Pool lớn hơn không có nghĩa là nhanh hơn. DB chỉ có vài core, quá nhiều query đồng thời chỉ làm chúng tranh nhau. Mỗi instance thường chỉ cần 10–20 connection.

### Parameterised query

`pool.query('... WHERE id = $1', [id])` gửi câu SQL và giá trị **tách riêng** (extended protocol). Giá trị không bao giờ được parse như SQL, nên không thể bị SQL injection. Giới hạn: chỉ tham số hoá được **giá trị**. Tên bảng, tên cột, chiều `ORDER BY` không dùng được `$1`, phải kiểm tra bằng whitelist.

### Raw SQL, query builder hay ORM

| Cách | Ví dụ | Ưu | Nhược |
|---|---|---|---|
| Raw SQL | `pg` | Toàn quyền, thấy rõ câu SQL | Không type-safe, tự map kết quả |
| Query builder | Kysely, Drizzle, Knex | Gần SQL, Kysely/Drizzle có type-safe | Vẫn phải hiểu SQL |
| ORM | Prisma, TypeORM | Model, quan hệ, migration, DX tốt | Ẩn SQL, dễ sinh N+1 và query chậm |

- **Prisma**: schema riêng (`schema.prisma`), client sinh code type-safe, migration là file SQL sinh từ schema. Transaction: `prisma.$transaction([q1, q2])` hoặc dạng interactive `prisma.$transaction(async (tx) => { ... }, { isolationLevel })`.
- **TypeORM**: entity là class có decorator, phổ biến trong project Nest (`@nestjs/typeorm`). Transaction: `dataSource.transaction(async (manager) => { ... })`. Bên trong phải dùng `manager`. Nếu dùng repository đã inject sẵn thì câu lệnh chạy trên connection khác, **nằm ngoài** transaction.

Câu trả lời phỏng vấn tốt: dùng ORM cho CRUD thông thường, nhưng bật log SQL khi dev và sẵn sàng viết raw SQL cho báo cáo, query phức tạp hay bulk insert.

### Migration

Migration là các file thay đổi schema có **phiên bản**, chạy theo thứ tự. Mỗi file đã chạy được ghi vào một bảng (`_prisma_migrations`, `migrations` của TypeORM) để biết DB đang ở phiên bản nào. Nhờ vậy dev, CI, staging và prod có cùng schema, và mọi thay đổi schema đều qua code review.

- **up** áp dụng thay đổi, **down** đảo ngược. Prisma không sinh down. Muốn rollback thì viết một migration mới ("roll forward").
- **Không bao giờ sửa migration đã chạy** ở môi trường dùng chung. Những DB đã chạy bản cũ sẽ không chạy lại, nên schema bị lệch (drift). Prisma còn kiểm tra checksum và báo lỗi. Có sai thì viết migration mới.
- Chạy migration như **một bước riêng** trong pipeline deploy, trước khi rollout code mới (xem bài CI/CD). Đừng để mỗi replica tự chạy migration lúc khởi động, vì nhiều replica có thể chạy cùng lúc.
- **Expand/contract** để không downtime. Trong lúc rolling deploy, code cũ và code mới chạy song song, nên mỗi migration phải tương thích với cả hai. Ví dụ đổi tên cột: thêm cột mới, ghi cả hai cột, backfill, chuyển code sang đọc cột mới, rồi mới xoá cột cũ ở một lần deploy sau.

## Ví dụ

Chuẩn bị (Docker và Node 22):

```bash
docker run --name pg -d -p 5432:5432 -e POSTGRES_PASSWORD=pw postgres:17
npm i pg
```

`schema.sql`, áp dụng bằng `docker exec -i pg psql -U postgres < schema.sql`:

```sql
CREATE TABLE firms (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contracts (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  firm_id    bigint NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  title      text NOT NULL,
  status     text NOT NULL DEFAULT 'draft'
             CHECK (status IN ('draft', 'review', 'signed')),
  value_vnd  numeric(18, 0) CHECK (value_vnd >= 0),
  metadata   jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
```

`db.mjs`, một Pool dùng chung cho cả app:

```js
import { Pool } from 'pg';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:pw@localhost:5432/postgres',
  max: 10,                        // tối đa 10 connection cho process này
  idleTimeoutMillis: 30_000,      // đóng connection rảnh sau 30s
  connectionTimeoutMillis: 2_000, // chờ mượn connection quá 2s thì báo lỗi, không treo mãi
});

// Connection đang rảnh bị lỗi (DB restart, mạng rớt). Không bắt thì process crash.
pool.on('error', (err) => console.error('pg pool error', err));
```

`contracts.mjs`, chạy `node contracts.mjs`:

```js
import { pool } from './db.mjs';

// Upsert và lấy id ngay bằng RETURNING, không cần query thêm
const { rows: [firm] } = await pool.query(
  `INSERT INTO firms (name) VALUES ($1)
   ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
   RETURNING id`,
  ['Công ty Luật Minh An'],
);

await pool.query(
  'INSERT INTO contracts (firm_id, title, value_vnd, metadata) VALUES ($1, $2, $3, $4)',
  [firm.id, 'Hợp đồng thuê văn phòng', 1_200_000_000, { jurisdiction: 'VN' }], // object -> jsonb
);

const { rows } = await pool.query(
  `SELECT id, title, value_vnd, metadata, created_at, count(*) OVER () AS total
     FROM contracts
    WHERE firm_id = $1 AND status = $2
    ORDER BY created_at DESC
    LIMIT 20`,
  [firm.id, 'draft'],
);
console.log(rows[0]);
// { id: '1', title: '...', value_vnd: '1200000000', metadata: { jurisdiction: 'VN' },
//   created_at: 2026-11-25T03:11:02.567Z, total: '1' }
await pool.end();
```

Để ý `id`, `value_vnd` và `total` là **string**. `pg` trả `bigint` và `numeric` dưới dạng chuỗi vì JS `number` không biểu diễn chính xác được số nguyên lớn hơn 2^53. `timestamptz` được chuyển thành `Date`, `jsonb` thành object.

Chỗ không tham số hoá được (cột sắp xếp) thì dùng whitelist:

```js
// SAI: `...ORDER BY ${req.query.sort}` => SQL injection
const SORTABLE = new Map([['created', 'created_at'], ['title', 'title']]);
const column = SORTABLE.get(req.query.sort) ?? 'created_at';
const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
await pool.query(`SELECT id, title FROM contracts ORDER BY ${column} ${dir} LIMIT $1`, [20]);
```

Trong NestJS, Pool là một provider singleton và phải được đóng khi app tắt:

```ts
import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [{ provide: PG_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL }) }],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  onApplicationShutdown() {
    return this.pool.end(); // cần app.enableShutdownHooks() trong main.ts
  }
}
```

Một migration TypeORM có up/down:

```ts
import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSignedAtToContracts1764045000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query('ALTER TABLE contracts ADD COLUMN signed_at timestamptz');
  }
  async down(q: QueryRunner) {
    await q.query('ALTER TABLE contracts DROP COLUMN signed_at');
  }
}
```

Với Prisma: `npx prisma migrate dev --name add_signed_at` khi dev (sinh và chạy migration), `npx prisma migrate deploy` trên CI/prod (chỉ chạy migration còn thiếu, không bao giờ reset DB).

## Lỗi thường gặp

- **Ghép chuỗi vào SQL** bằng template string. Luôn dùng `$1, $2`, kể cả với dữ liệu "nội bộ".
- **Tạo `new Client()` mỗi request** hoặc `pool.connect()` mà quên `release()`. Pool cạn dần, rồi mọi request treo đến khi `connectionTimeoutMillis` hết hạn.
- **Quên rằng `bigint`/`numeric` là string.** `total + 1` thành `'11'`. Cast trong SQL (`count(*)::int`) hoặc đăng ký parser (`types.setTypeParser(20, BigInt)`). Nhưng nhớ `JSON.stringify` không serialize được `BigInt`.
- **Dùng `timestamp` thay `timestamptz`.** Server và DB khác múi giờ là dữ liệu lệch 7 tiếng.
- **Sửa file migration đã merge**, hoặc chạy migration tự động khi app khởi động với nhiều replica.
- **Migration khoá bảng lớn**: `CREATE INDEX` thường chặn ghi suốt thời gian build. Trên production dùng `CREATE INDEX CONCURRENTLY` (không chạy được trong transaction). Thêm cột `NOT NULL` vào bảng lớn thì làm theo kiểu expand/contract.

## Câu hỏi phỏng vấn

**1. Vì sao cần connection pool, và chọn kích thước pool thế nào?**

> Gợi ý: Mỗi connection Postgres là một process, mở mới tốn TCP + TLS + auth. Pool tái sử dụng connection. Kích thước được giới hạn bởi `max_connections` chia cho số instance, trừ phần dự phòng. Pool lớn quá không làm nhanh hơn vì DB bị giới hạn bởi CPU/IO. Nhiều instance hoặc serverless thì dùng PgBouncer ở chế độ transaction pooling. Theo dõi `pool.waitingCount`: nếu luôn lớn hơn 0 thì là query chậm hoặc bị leak connection, chưa chắc pool đã nhỏ.

**2. Parameterised query chống SQL injection thế nào? Giới hạn là gì?**

> Gợi ý: SQL và giá trị được gửi riêng qua extended protocol, server không bao giờ parse giá trị như SQL. Không tham số hoá được identifier (bảng, cột) hay từ khoá (`ASC`/`DESC`), nên phải whitelist. Escape thủ công hay "sanitize" chuỗi không thay thế được.

**3. ORM hay raw SQL? Prisma hay TypeORM?**

> Gợi ý: ORM giúp CRUD nhanh, type-safe, quản lý migration. Đổi lại nó ẩn SQL, dễ gây N+1 và query khó tối ưu. Prisma có DX tốt, type-safe mạnh, schema là nguồn sự thật duy nhất. TypeORM theo kiểu Active Record/Data Mapper, hợp với phong cách decorator của Nest nhưng type-safety yếu hơn và nhiều bẫy (lazy relation, quên dùng `manager` trong transaction). Dù chọn gì cũng phải đọc được SQL nó sinh ra và có lối thoát sang raw SQL.

**4. Migration lỗi trên production thì rollback thế nào? Vì sao không sửa migration đã chạy?**

> Gợi ý: Ưu tiên roll forward bằng migration mới. Down migration thường không an toàn với dữ liệu (drop cột là mất dữ liệu). Migration nên nhỏ, tương thích ngược (expand/contract) để có thể rollback code mà không cần rollback schema. Sửa migration đã chạy gây drift giữa các môi trường, vì môi trường đã chạy bản cũ sẽ không chạy lại.

**5. Đổi tên cột `title` thành `name` trên bảng đang có traffic, không downtime?**

> Gợi ý: Expand/contract qua nhiều lần deploy. (1) Thêm cột `name` nullable. (2) Deploy code ghi cả hai cột. (3) Backfill theo batch. (4) Deploy code đọc `name`. (5) Thêm `NOT NULL` (an toàn với bảng lớn: thêm `CHECK ... NOT VALID`, `VALIDATE` sau). (6) Deploy code thôi ghi `title`, rồi drop `title`. Không bao giờ dùng `RENAME COLUMN` trực tiếp khi code cũ còn chạy.

## Bài tập

1. Chạy ví dụ trên. Thử insert một contract với `status = 'done'` và `firm_id` không tồn tại. In ra `err.code` và `err.constraint` của từng lỗi.
2. Viết hàm `createFirm(name)` trả về HTTP 409 khi tên trùng, bằng cách bắt mã `23505` chứ không query kiểm tra trước. Gọi 20 lần song song cùng một tên để chứng minh không có race.
3. Đặt `max: 2` cho pool, bắn 50 query `SELECT pg_sleep(0.2)` cùng lúc. Theo dõi `pool.totalCount`, `pool.idleCount`, `pool.waitingCount`, rồi giải thích tổng thời gian.
4. Viết hai migration (TypeORM hoặc Prisma) để thêm cột `signed_at` và backfill từ `metadata->>'signedAt'`, theo đúng kiểu expand/contract.

## Đọc thêm

- [PostgreSQL: Data Types](https://www.postgresql.org/docs/current/datatype.html)
- [PostgreSQL: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [node-postgres: Pooling](https://node-postgres.com/features/pooling) và [Data types](https://node-postgres.com/features/types)
- [NestJS: Database](https://docs.nestjs.com/techniques/database) và [Prisma recipe](https://docs.nestjs.com/recipes/prisma)
- [Prisma: How migrations work](https://www.prisma.io/docs/orm/migrations/how-migrations-work)
- [TypeORM: Migrations](https://typeorm.io/docs/advanced-topics/migrations/)
