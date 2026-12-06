## Goals

- Read `EXPLAIN (ANALYZE, BUFFERS)` deeply enough to show **why** a query is slow, not just "missing index".
- Design indexes for a multi-tenant SaaS: column order, partial, covering, expression, GIN for `jsonb` and text search.
- Use `pg_stat_statements` to find the queries most worth optimizing.
- Know the anomalies per isolation level, the row lock levels, `SKIP LOCKED`, `NOWAIT`, advisory locks and the lock queue during migrations.
- Understand MVCC, VACUUM, bloat, and what changes when you put PgBouncer in transaction pooling mode.

## Concepts

The lesson Indexes, transactions and the N+1 problem introduced B-trees, the leftmost prefix rule, basic `EXPLAIN ANALYZE` reading, lost updates and deadlocks. This lesson is the "operations" part: what you need when reviewing a PR with a new query, or when production is slow at 2 a.m.

### Reading EXPLAIN (ANALYZE, BUFFERS)

Each node in the plan has two groups of numbers: estimates `(cost=0.42..8.44 rows=20 width=48)` and actuals `(actual time=0.020..0.041 rows=20 loops=1)`.

- **`cost`** is the planner's relative unit (reading one page sequentially = 1), in the form `startup..total`. It is not milliseconds.
- **Estimated `rows` versus `actual rows`**: a 10x or larger gap signals bad statistics. The planner picks a plan from the estimates, so wrong estimates mean a wrong plan. Run `ANALYZE`, raise `default_statistics_target` for the skewed column, or create `CREATE STATISTICS` for correlated columns (e.g. `city` and `district`).
- **`loops`**: the time and row count printed are **averages per loop**. The real cost is `actual time × loops`.
- **`Buffers: shared hit=120 read=4500`**: `hit` are pages already in `shared_buffers`, `read` are pages fetched from the OS/disk. An I/O-bound query has a large `read`. Since PG 18, `EXPLAIN ANALYZE` prints `BUFFERS` automatically.
- A large **`Rows Removed by Filter`**: the index can't filter on that condition. A large **`Heap Fetches`** in an Index Only Scan: the visibility map hasn't been updated by VACUUM.

### Scan types

| Node | How it works | When the planner picks it |
|---|---|---|
| Seq Scan | Reads every page of the table | Small tables, or fetching most of the rows |
| Index Scan | Walks the index, jumping to the heap for each row | Few rows, or when the index order is needed for `ORDER BY ... LIMIT` |
| Index Only Scan | Takes the data straight from the index, without touching the heap | Every column needed is in the index, and the pages are "all-visible" |
| Bitmap Index + Bitmap Heap Scan | Collects row locations from one or more indexes into a bitmap, then reads the heap in physical order | A medium number of rows, or combining several indexes (`BitmapAnd`/`BitmapOr`) |

A Bitmap Heap Scan has a `Recheck Cond`, and if `work_mem` is too small the bitmap becomes "lossy" (`Heap Blocks: lossy=...`), and every row in those pages must be rechecked.

### Designing indexes from queries

- **Multi-tenant: `tenant_id` is almost always the first column.** Every query filters by tenant (especially with RLS), and an index `(tenant_id, status, created_at DESC)` both filters and sorts.
- **Equality columns first, range/sort columns after.** "Put the most selective column first" is wrong advice if that column is a range.
- **Partial indexes** for subsets that are queried a lot: `ON jobs (run_at) WHERE status = 'queued'`. The index is small, and it is used only when the query's condition **implies** the index predicate. With a prepared statement running a generic plan, `WHERE status = $1` can't use the partial index because the planner doesn't know what `$1` is. When the condition is fixed, write it as a literal.
- **Covering indexes** with `INCLUDE (total_minor)` allow an Index Only Scan without making that column part of the sort key.
- **Expression indexes** `ON customers (tenant_id, lower(email))`: the query must use **exactly** the expression `lower(email)`; writing `email ILIKE $1` won't use it.
- **Every index slows down writes.** Also, updating an indexed column loses the **HOT update** (heap-only tuple, an update that doesn't touch indexes), so write-heavy tables bloat faster.

### GIN for JSONB and text search

| What you need | Index | Operators it supports |
|---|---|---|
| Filtering by `jsonb` content | `USING gin (attrs jsonb_path_ops)` | `@>`, `@?`, `@@` (smaller and faster than the default opclass) |
| Checking key existence | `USING gin (attrs)` (default `jsonb_ops`) | Adds `?`, `?|`, `?&` |
| One specific key, equality or range | B-tree `((attrs->>'brand'))` | `=`, `<`, `>`, `ORDER BY` |
| `ILIKE '%abc%'`, fuzzy search | `USING gin (name gin_trgm_ops)` (the `pg_trgm` extension) | `LIKE`, `ILIKE`, `%`, `similarity()` |

A very common trap: create a GIN index on `attrs`, then query `WHERE attrs->>'brand' = 'Acme'`. GIN does **not** serve `->>`. Write `attrs @> '{"brand": "Acme"}'`, or create a B-tree on the expression. GIN is also expensive to write (it has a `fastupdate` pending list), so don't put it on very write-heavy tables unless you really need it.

### pg_stat_statements

This extension aggregates statistics by the **normalized form** of each query (constants replaced by `$1`): number of calls, total and mean time, rows, buffers. Enable it with `shared_preload_libraries = 'pg_stat_statements'` and then `CREATE EXTENSION pg_stat_statements`. Sort by `total_exec_time`, not `mean_exec_time`: a 2 ms query running 5 million times a day is more worth optimizing than a 3-second report running 10 times. It is also how you detect N+1 in production: a simple query with a huge `calls`.

### Isolation levels and anomalies

| Anomaly | Read Committed | Repeatable Read | Serializable |
|---|---|---|---|
| Dirty read | No | No | No |
| Non-repeatable read, phantom | Yes | No (PG uses one snapshot) | No |
| Lost update (read in the app, then overwrite) | Yes | Fails with `40001` | Fails with `40001` |
| Write skew | Yes | Yes | Fails with `40001` |

**Write skew**: two transactions read the same set of data, and each writes to a **different** row, so there is no write conflict, yet together they break a rule. Example rule "every store must keep at least one admin": two admins demote themselves at the same time, each checks and sees "the other one is still there", and the result is no admin at all. Fixes: Serializable with retries, or `SELECT ... FOR UPDATE` on the **parent row** (the tenant) to serialize, or turn the rule into a constraint.

### Row locks: four levels, NOWAIT and SKIP LOCKED

| Lock | Taken by | Blocks |
|---|---|---|
| `FOR UPDATE` | `DELETE`, updating key columns, `SELECT ... FOR UPDATE` | Every other row lock |
| `FOR NO KEY UPDATE` | A normal `UPDATE` (not changing key columns) | Every lock except `FOR KEY SHARE` |
| `FOR SHARE` | `SELECT ... FOR SHARE` | Both kinds of update |
| `FOR KEY SHARE` | Foreign key checks when inserting a child row | Only `FOR UPDATE` |

The practical consequence: `SELECT ... FROM orders WHERE id = $1 FOR UPDATE` blocks every insert into `order_items` that points to that order, because the FK check needs `FOR KEY SHARE`. If you only intend to update ordinary columns, use `FOR NO KEY UPDATE` to reduce contention.

- **`NOWAIT`**: if the lock can't be taken, fail immediately with `55P03`. Good for a UI saying "someone else is editing this order".
- **`SKIP LOCKED`**: skip rows that are locked. Use it for a job queue right on Postgres, where many workers claim jobs without stepping on each other. The result is not consistent, so don't use it for ordinary business queries.

### Table locks and the lock queue

Locks queue in order. A transaction someone forgot to commit holds `ACCESS SHARE` on `orders` (just because it ran a `SELECT`). The migration `ALTER TABLE orders ...` needs `ACCESS EXCLUSIVE`, so it has to wait. Every `SELECT` that arrives afterwards queues **behind the migration**. The result: an "instant" `ALTER` freezes the whole app. Prevent it with three timeouts:

- `lock_timeout` in migrations (a few seconds), so the migration gives up and retries.
- `statement_timeout` for the app's role (e.g. 15s), so no query runs forever.
- `idle_in_transaction_session_timeout` (e.g. 60s), which kills sessions that open a transaction and abandon it.

### Advisory locks

A lock on a `bigint` whose meaning the app defines, not tied to any row. Use it when you need to serialize something that has no row to lock: generating consecutive invoice numbers per tenant, ensuring only one replica runs a cron job. `pg_advisory_xact_lock(key)` is released automatically when the transaction ends, which makes it the safest choice. `pg_advisory_lock(key)` is held per **session**, must be unlocked manually, and breaks completely behind PgBouncer transaction mode (the lock lives on a server connection you're not guaranteed to get back). For string keys, hash them with `hashtextextended('invoice:' || tenant_id, 0)`.

### Deadlocks in practice

Besides two transactions locking in opposite orders, deadlocks often come from: `UPDATE ... WHERE id = ANY($1)` (the row locking order isn't guaranteed), FKs combined with `FOR UPDATE` on the parent row, and unsorted batch upserts. The general fix: `SELECT id ... ORDER BY id FOR UPDATE` before bulk updates, and sort data before upserting. Turn on `log_lock_waits = on` to log lock waits longer than `deadlock_timeout`.

### MVCC, VACUUM and bloat

An `UPDATE` in PostgreSQL doesn't overwrite: it creates a **new row version** and marks the old one as expired (`xmax`). A `DELETE` also only marks. The old versions ("dead tuples") are cleaned up only when VACUUM runs, and only when **no transaction can still see** them.

- **Long transactions are VACUUM's enemy.** A session that is `idle in transaction` for 3 hours holds back the "xmin horizon", dead tuples across the whole database can't be cleaned, tables and indexes bloat, and queries slow down gradually. A forgotten replication slot has a similar effect.
- Autovacuum runs when dead tuples exceed `threshold + scale_factor × row count` (20% by default). For large, write-heavy tables, lower `autovacuum_vacuum_scale_factor` for that table specifically.
- A regular VACUUM doesn't return space to the OS, it only makes it reusable. `VACUUM FULL` returns it but takes an `ACCESS EXCLUSIVE` lock on the whole table. In production use `pg_repack`, or `REINDEX CONCURRENTLY` for indexes.
- Watch `n_dead_tup` and `last_autovacuum` in `pg_stat_user_tables`.

### Connection pooling with PgBouncer

| Mode | A server connection is tied to a client for | Notes |
|---|---|---|
| `session` | The whole session | Safest, but saves few connections |
| `transaction` | One transaction | Most common, thousands of clients share a few dozen connections |
| `statement` | One statement | No multi-statement transactions, rarely used |

In transaction mode, no **session state** can be trusted: `SET` without `LOCAL`, session advisory locks, `LISTEN/NOTIFY`, temp tables, `WITH HOLD` cursors. The next client can get a server connection still carrying the previous client's `SET app.tenant_id`, a cross-tenant data leak (see the lesson Row-Level Security in PostgreSQL). Protocol-level prepared statements are supported since PgBouncer 1.21 via `max_prepared_statements`. Migrations and jobs that need a session (the migrator's advisory lock) should connect directly to Postgres, not through PgBouncer.

## Examples

Reading a slow plan (abridged):

```text
# EXPLAIN (ANALYZE, BUFFERS) — list of paid orders for one tenant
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
# Reading: fetch 200k rows of the tenant, filter out 140k, sort to get 20. read=38110 pages from disk.
# Fix: index (tenant_id, status, created_at DESC) → Index Scan, no Sort, a few dozen buffers.
```

Indexes for the main queries of the POS SaaS:

```sql
-- db/indexes.sql
-- Order list by status, newest first; INCLUDE for an Index Only Scan
CREATE INDEX CONCURRENTLY orders_tenant_status_created_idx
  ON orders (tenant_id, status, created_at DESC) INCLUDE (total_minor);

-- Open orders only (a small set, queried constantly on the checkout screen)
CREATE INDEX CONCURRENTLY orders_open_idx
  ON orders (tenant_id, created_at) WHERE status = 'open';

-- Filtering products by JSONB attributes: WHERE attrs @> '{"brand": "Acme"}'
CREATE INDEX CONCURRENTLY products_attrs_gin ON products USING gin (attrs jsonb_path_ops);

-- The search box: WHERE name ILIKE '%fresh milk%'
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY products_name_trgm ON products USING gin (name gin_trgm_ops);

-- FKs don't get an index automatically: needed for JOINs and for DELETE/UPDATE on the parent
CREATE INDEX CONCURRENTLY order_items_product_idx ON order_items (tenant_id, product_id);
```

Top queries by total time:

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

A job queue on Postgres with `SKIP LOCKED`. A single statement, the lock is held only during that statement, and the `locked_at` column acts as a lease:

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
         FOR UPDATE SKIP LOCKED) -- other workers skip these rows instead of waiting
      RETURNING id, kind, payload`,
    [workerId, limit],
  );
  return rows;
}
// Also needed: a "reaper" that puts jobs back to 'queued' when locked_at is older than 5 minutes (worker died midway)
// and a partial index: CREATE INDEX ON jobs (run_at) WHERE status = 'queued';
```

Consecutive invoice numbers per tenant with a transaction-level advisory lock (using `withTransaction` from the lesson Indexes, transactions and the N+1 problem):

```ts
// src/invoices/next-number.ts
import type { PoolClient } from 'pg';

export async function insertInvoice(c: PoolClient, tenantId: string, orderId: string) {
  // Serialize per tenant; released on COMMIT/ROLLBACK, safe with PgBouncer transaction mode
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`invoice:${tenantId}`]);
  const { rows: [inv] } = await c.query(
    `INSERT INTO invoices (tenant_id, order_id, number)
     SELECT $1, $2, coalesce(max(number), 0) + 1 FROM invoices WHERE tenant_id = $1
     RETURNING number`,
    [tenantId, orderId],
  );
  return inv.number as number;
}
// An alternative without an advisory lock: a counter table with one row per tenant,
// UPDATE invoice_counters SET last = last + 1 WHERE tenant_id = $1 RETURNING last
```

Finding who blocks whom when production "freezes":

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
-- The blocker is usually an 'idle in transaction' row with a very large xact_age.
-- Cancel the query: SELECT pg_cancel_backend(pid); close the session: SELECT pg_terminate_backend(pid);
```

A minimal PgBouncer configuration:

```ini
; pgbouncer.ini
[databases]
app = host=postgres port=5432 dbname=app

[pgbouncer]
listen_port = 6432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
; number of server connections to Postgres per user/database pair
default_pool_size = 20
; number of clients (connections from the pools of the Node instances) allowed to connect
max_client_conn = 2000
; prepared statement support in transaction mode (PgBouncer 1.21+)
max_prepared_statements = 200
```

## Common mistakes

- **Drawing conclusions from `EXPLAIN` without `ANALYZE`**, or running it on a dev DB with 100 rows. The planner picks a completely different plan when the data and statistics differ.
- **GIN on `jsonb` but the query uses `->>`**, or an expression index on `lower(email)` but the query says `email ILIKE`. The index exists and is never used.
- **Indexes without `tenant_id` first** in a multi-tenant app, or `UNIQUE (sku)` instead of `UNIQUE (tenant_id, sku)`.
- **`SELECT ... FOR UPDATE` via `pool.query()` or outside a transaction.** The lock is released as soon as the statement finishes and protects nothing. AI often generates code like this.
- **Holding a transaction open while calling an external API** or processing a long job. It holds locks and blocks VACUUM at the same time.
- **Using session-level `SET`, `pg_advisory_lock` or `LISTEN` through PgBouncer transaction mode.**
- **Running migrations without `lock_timeout`**, or `VACUUM FULL`/`CLUSTER` on a live production table.
- **Repeatable Read/Serializable isolation without retrying `40001`**, or retrying only the failed statement instead of the whole transaction.

## Interview questions

**1. A query is slow in production. How do you investigate?**

> Hint: Identify the query from `pg_stat_statements` (by `total_exec_time`) or APM. Run `EXPLAIN (ANALYZE, BUFFERS)` with real parameters on a copy of real data. Look for: estimates far from actuals (stale stats, correlated columns), a Seq Scan with a large `Rows Removed by Filter`, a Sort before `LIMIT`, a Nested Loop with large `loops`, large `read` buffers. Also check locks (`pg_stat_activity`, `pg_blocking_pids`), because a "slow" query is sometimes just waiting for a lock. Fix, then measure again.

**2. How does a Bitmap Heap Scan differ from an Index Scan? When does the planner pick a Seq Scan even though there is an index?**

> Hint: An Index Scan goes row by row in index order, jumping randomly into the heap, good for few rows or when order matters. A bitmap collects row locations and then reads the heap in physical order, good for a medium number of rows and able to combine several indexes. A Seq Scan wins when fetching a large fraction of the table or when the table is small, because sequential reads are cheaper than random reads. Mention `random_page_cost` (default 4, worth lowering on SSDs).

**3. What is write skew? Which level prevents it?**

> Hint: Two transactions read a shared condition, write to different rows, and together break a rule (e.g. no admin left). Read Committed and Repeatable Read don't prevent it because there is no write conflict. Serializable (SSI) detects it and throws `40001`. Alternatives: lock the parent row with `FOR UPDATE` to serialize, or move the rule into a constraint/trigger.

**4. How would you build a job queue on PostgreSQL? When should you move to Kafka/BullMQ?**

> Hint: A `jobs` table, claimed with `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`, a lease via `locked_at` plus a reaper, retries with `attempts`, a partial index on `status = 'queued'`. Pros: enqueue in the same transaction as the business data (no outbox needed), no extra infrastructure. Cons: lots of dead tuples, needs good VACUUM, limited throughput. Move to BullMQ/Kafka when you need very high throughput, fan-out to many consumers, or event replay (see the lesson Kafka for Node.js: topics, partitions, consumer groups).

**5. Why can an "instant" `ALTER TABLE ADD COLUMN` take down the app? How do you prevent it?**

> Hint: It needs `ACCESS EXCLUSIVE`, so it must wait for transactions holding locks (even just a `SELECT`, especially `idle in transaction` sessions). While it waits, every new query queues behind it. Prevention: a short `lock_timeout` with retries, `idle_in_transaction_session_timeout`, checking `pg_stat_activity` before migrating, running migrations during low traffic.

**6. How does PgBouncer transaction mode affect your code?**

> Hint: Session state can't be used: plain `SET`, session advisory locks, `LISTEN/NOTIFY`, temp tables, `WITH HOLD` cursors. Use `SET LOCAL`/`set_config(..., true)` inside a transaction. Prepared statements need PgBouncer 1.21+ with `max_prepared_statements`. Migrations connect directly to the DB. Sizing: the total pool size of all instances ≤ `max_client_conn`, while `default_pool_size` decides the number of real connections to Postgres.

## Exercises

1. Generate 2 million orders for 200 tenants with a skewed distribution (one tenant has 30%). Compare the plan of the same query for the large tenant and a small tenant, and explain why the planner chooses differently.
2. Create a `jsonb_path_ops` GIN index on `products.attrs`. Write three queries filtering by `brand` (using `@>`, `->>`, and `@?` with jsonpath) and record which ones can use the index.
3. Reproduce write skew with the "at least one admin" rule at Repeatable Read, then fix it with Serializable plus `withRetry`, and with `FOR UPDATE` on the tenant row.
4. Run PgBouncer in transaction mode with Docker. Write a script proving that `SET app.tenant_id` (without `LOCAL`) from the first client "leaks" to a second client, then fix it with `set_config(..., true)` inside a transaction.

## Further reading

- [PostgreSQL: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL: Index types](https://www.postgresql.org/docs/current/indexes-types.html) and [GIN operator classes](https://www.postgresql.org/docs/current/gin.html)
- [PostgreSQL: pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html)
- [PostgreSQL: Explicit Locking (row-level and advisory locks)](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL: Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html)
- [PgBouncer: Features and the limits of each pool mode](https://www.pgbouncer.org/features.html)
