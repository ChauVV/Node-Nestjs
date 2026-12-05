## Goals

- Design PostgreSQL tables with the right data types and constraints, so the database itself protects the data.
- Use the `pg` driver: `Pool`, parameterised queries, and the data type traps when reading results.
- Know how to choose between raw SQL, a query builder, and an ORM (Prisma, TypeORM).
- Understand migrations: why you need them, up/down, and how to change the schema in production without downtime.

## Concepts

### Why PostgreSQL

PostgreSQL is the default choice for Node backends today. It has full ACID, strong constraints, `jsonb` for semi-structured data, full-text search, and many extensions (for example `pgvector` for RAG; see the AI integration lesson). In legal tech, contract data must be accurate and auditable, so correctness matters more than raw write speed.

### Data types to use

| Need | Use | Avoid |
|---|---|---|
| Primary key | `bigint GENERATED ALWAYS AS IDENTITY` or `uuid` | `serial` (old syntax), `int` (overflows easily) |
| Strings | `text`, adding a `CHECK` if you need a length limit | `varchar(255)` out of habit |
| Points in time | `timestamptz` | `timestamp` (you can't tell which time zone it is in) |
| Money | `numeric(18, 2)` or an integer in the smallest unit | `real`, `double precision` (rounding errors) |
| Flexible data | `jsonb` | `json` (stored verbatim, no GIN index) |

`timestamptz` doesn't store a time zone. It stores an absolute point in time (UTC) and converts it to the session's time zone when read. For `uuid`, `gen_random_uuid()` (v4) is built in but fully random, so heavy inserts fragment the B-tree index. PostgreSQL 18 has `uuidv7()`, which is time-ordered and fixes this.

### Constraints: let the database enforce the rules

Apps have bugs, several services write to the same data, people run scripts by hand. Any rule that matters belongs in the DB: `NOT NULL`, `UNIQUE`, `FOREIGN KEY`, `CHECK`. On a violation, Postgres returns an SQLSTATE code in `err.code`: `23505` (unique), `23503` (foreign key), `23514` (check). The app maps these codes to HTTP 409/422.

The "check whether the email already exists, then insert" pattern at the app layer always has a race condition. Two requests check at the same time, both see nothing, both insert. The right way is to add a `UNIQUE` constraint and catch the `23505` error, or use `INSERT ... ON CONFLICT`.

### The `pg` driver: Client and Pool

- Each PostgreSQL connection is **a process** on the server, costing a few MB of RAM. Opening a connection takes time for TCP, TLS, and authentication. You can't open a connection per request.
- A `Pool` keeps up to `max` connections ready to lend out. `pool.query()` borrows and returns one automatically. When you need several statements on **the same** connection (a transaction), use `pool.connect()` and `client.release()` (see the Indexes, transactions and the N+1 problem lesson).
- The total `max` across all instances must be less than the server's `max_connections` (100 by default), leaving room for migrations and admin. 10 pods × `max: 20` = 200 will cause `sorry, too many clients already` errors. When you have many instances, put PgBouncer in front.
- A bigger pool doesn't mean faster. The DB only has a few cores, and too many concurrent queries just make them compete. Each instance usually needs only 10–20 connections.

### Parameterised queries

`pool.query('... WHERE id = $1', [id])` sends the SQL and the values **separately** (extended protocol). The values are never parsed as SQL, so SQL injection is impossible. The limitation: only **values** can be parameterised. Table names, column names, and the `ORDER BY` direction can't use `$1` and must be checked against a whitelist.

### Raw SQL, query builder, or ORM

| Approach | Example | Pros | Cons |
|---|---|---|---|
| Raw SQL | `pg` | Full control, the SQL is visible | Not type-safe, you map results yourself |
| Query builder | Kysely, Drizzle, Knex | Close to SQL, Kysely/Drizzle are type-safe | You still have to understand SQL |
| ORM | Prisma, TypeORM | Models, relations, migrations, good DX | Hides SQL, easily produces N+1 and slow queries |

- **Prisma**: a separate schema (`schema.prisma`), a generated type-safe client, migrations are SQL files generated from the schema. Transactions: `prisma.$transaction([q1, q2])` or the interactive form `prisma.$transaction(async (tx) => { ... }, { isolationLevel })`.
- **TypeORM**: entities are classes with decorators, popular in Nest projects (`@nestjs/typeorm`). Transactions: `dataSource.transaction(async (manager) => { ... })`. Inside, you must use `manager`. If you use an already injected repository, the statement runs on a different connection, **outside** the transaction.

A good interview answer: use an ORM for ordinary CRUD, but turn on SQL logging in development and be ready to write raw SQL for reports, complex queries, or bulk inserts.

### Migrations

Migrations are **versioned** schema change files, run in order. Each file that has run is recorded in a table (`_prisma_migrations`, TypeORM's `migrations`) so you know which version the DB is at. This way dev, CI, staging, and prod share the same schema, and every schema change goes through code review.

- **up** applies the change, **down** reverses it. Prisma doesn't generate down migrations. To roll back, you write a new migration ("roll forward").
- **Never edit a migration that has already run** in a shared environment. DBs that ran the old version won't run it again, so the schema drifts. Prisma also checks checksums and reports an error. If something is wrong, write a new migration.
- Run migrations as **a separate step** in the deploy pipeline, before rolling out the new code (see the CI/CD lesson). Don't let every replica run migrations on startup, because several replicas may run them at the same time.
- **Expand/contract** to avoid downtime. During a rolling deploy, old code and new code run side by side, so every migration must be compatible with both. For example, renaming a column: add the new column, write to both columns, backfill, switch the code to read the new column, and only then drop the old column in a later deploy.

## Examples

Setup (Docker and Node 22):

```bash
docker run --name pg -d -p 5432:5432 -e POSTGRES_PASSWORD=pw postgres:17
npm i pg
```

`schema.sql`, applied with `docker exec -i pg psql -U postgres < schema.sql`:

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

`db.mjs`, a single Pool shared by the whole app:

```js
import { Pool } from 'pg';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:pw@localhost:5432/postgres',
  max: 10,                        // at most 10 connections for this process
  idleTimeoutMillis: 30_000,      // close idle connections after 30s
  connectionTimeoutMillis: 2_000, // fail if borrowing a connection takes over 2s, instead of hanging forever
});

// An idle connection errored (DB restart, network drop). If not handled, the process crashes.
pool.on('error', (err) => console.error('pg pool error', err));
```

`contracts.mjs`, run with `node contracts.mjs`:

```js
import { pool } from './db.mjs';

// Upsert and get the id straight away with RETURNING, no extra query needed
const { rows: [firm] } = await pool.query(
  `INSERT INTO firms (name) VALUES ($1)
   ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
   RETURNING id`,
  ['Minh An Law Firm'],
);

await pool.query(
  'INSERT INTO contracts (firm_id, title, value_vnd, metadata) VALUES ($1, $2, $3, $4)',
  [firm.id, 'Office lease agreement', 1_200_000_000, { jurisdiction: 'VN' }], // object -> jsonb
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

Notice that `id`, `value_vnd`, and `total` are **strings**. `pg` returns `bigint` and `numeric` as strings because a JS `number` can't exactly represent integers larger than 2^53. `timestamptz` is converted to a `Date`, and `jsonb` to an object.

Where you can't parameterise (the sort column), use a whitelist:

```js
// WRONG: `...ORDER BY ${req.query.sort}` => SQL injection
const SORTABLE = new Map([['created', 'created_at'], ['title', 'title']]);
const column = SORTABLE.get(req.query.sort) ?? 'created_at';
const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
await pool.query(`SELECT id, title FROM contracts ORDER BY ${column} ${dir} LIMIT $1`, [20]);
```

In NestJS, the Pool is a singleton provider and must be closed when the app shuts down:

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
    return this.pool.end(); // requires app.enableShutdownHooks() in main.ts
  }
}
```

A TypeORM migration with up/down:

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

With Prisma: `npx prisma migrate dev --name add_signed_at` during development (generates and runs the migration), `npx prisma migrate deploy` in CI/prod (only runs pending migrations, never resets the DB).

## Common mistakes

- **Concatenating strings into SQL** with template strings. Always use `$1, $2`, even for "internal" data.
- **Creating a `new Client()` per request**, or calling `pool.connect()` and forgetting `release()`. The pool slowly drains, and then every request hangs until `connectionTimeoutMillis` expires.
- **Forgetting that `bigint`/`numeric` are strings.** `total + 1` becomes `'11'`. Cast in SQL (`count(*)::int`) or register a parser (`types.setTypeParser(20, BigInt)`). But remember that `JSON.stringify` can't serialize a `BigInt`.
- **Using `timestamp` instead of `timestamptz`.** If the server and the DB are in different time zones, the data ends up 7 hours off.
- **Editing a migration file that has already been merged**, or running migrations automatically on app startup with multiple replicas.
- **Migrations that lock large tables**: a plain `CREATE INDEX` blocks writes for the whole build. In production use `CREATE INDEX CONCURRENTLY` (which can't run inside a transaction). Add a `NOT NULL` column to a large table the expand/contract way.

## Interview questions

**1. Why do you need a connection pool, and how do you choose the pool size?**

> Hint: Each Postgres connection is a process, and opening a new one costs TCP + TLS + auth. A pool reuses connections. Its size is bounded by `max_connections` divided by the number of instances, minus a reserve. An oversized pool isn't faster because the DB is limited by CPU/IO. With many instances or serverless, use PgBouncer in transaction pooling mode. Watch `pool.waitingCount`: if it's always greater than 0, the cause is slow queries or leaked connections, not necessarily a pool that's too small.

**2. How do parameterised queries prevent SQL injection? What are their limits?**

> Hint: The SQL and the values are sent separately over the extended protocol, and the server never parses values as SQL. Identifiers (tables, columns) and keywords (`ASC`/`DESC`) can't be parameterised, so they must be whitelisted. Manual escaping or "sanitizing" strings is no substitute.

**3. ORM or raw SQL? Prisma or TypeORM?**

> Hint: An ORM makes CRUD fast and type-safe and manages migrations. In return it hides the SQL, easily causes N+1, and produces queries that are hard to optimize. Prisma has good DX, strong type safety, and the schema is the single source of truth. TypeORM follows the Active Record/Data Mapper style, fits Nest's decorator style, but has weaker type safety and more traps (lazy relations, forgetting to use `manager` in a transaction). Whichever you choose, you must be able to read the SQL it generates and have an escape hatch to raw SQL.

**4. How do you roll back a failed migration in production? Why not edit a migration that has already run?**

> Hint: Prefer rolling forward with a new migration. Down migrations are often unsafe for data (dropping a column loses data). Migrations should be small and backward-compatible (expand/contract) so you can roll back the code without rolling back the schema. Editing a migration that has already run causes drift between environments, because environments that ran the old version won't run it again.

**5. How do you rename the column `title` to `name` on a table with live traffic, without downtime?**

> Hint: Expand/contract over several deploys. (1) Add a nullable `name` column. (2) Deploy code that writes both columns. (3) Backfill in batches. (4) Deploy code that reads `name`. (5) Add `NOT NULL` (safe for large tables: add `CHECK ... NOT VALID`, then `VALIDATE` later). (6) Deploy code that stops writing `title`, then drop `title`. Never use `RENAME COLUMN` directly while old code is still running.

## Exercises

1. Run the example above. Try inserting a contract with `status = 'done'` and a `firm_id` that doesn't exist. Print `err.code` and `err.constraint` for each error.
2. Write a `createFirm(name)` function that returns HTTP 409 when the name is a duplicate, by catching code `23505` rather than querying first. Call it 20 times in parallel with the same name to prove there's no race.
3. Set `max: 2` on the pool and fire 50 `SELECT pg_sleep(0.2)` queries at once. Watch `pool.totalCount`, `pool.idleCount`, `pool.waitingCount`, then explain the total time.
4. Write two migrations (TypeORM or Prisma) to add a `signed_at` column and backfill it from `metadata->>'signedAt'`, following the expand/contract approach.

## Further reading

- [PostgreSQL: Data Types](https://www.postgresql.org/docs/current/datatype.html)
- [PostgreSQL: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [node-postgres: Pooling](https://node-postgres.com/features/pooling) and [Data types](https://node-postgres.com/features/types)
- [NestJS: Database](https://docs.nestjs.com/techniques/database) and [Prisma recipe](https://docs.nestjs.com/recipes/prisma)
- [Prisma: How migrations work](https://www.prisma.io/docs/orm/migrations/how-migrations-work)
- [TypeORM: Migrations](https://typeorm.io/docs/advanced-topics/migrations/)
