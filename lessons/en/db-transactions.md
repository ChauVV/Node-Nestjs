## Goals

- Understand B-tree indexes, know when an index is used, and how to choose the column order for a composite index.
- Read `EXPLAIN ANALYZE` to find the cause of a slow query.
- Write transactions correctly with `pg`, know PostgreSQL's isolation levels, and handle lost updates and deadlocks.
- Recognize and fix N+1 queries.

## Concepts

### B-tree indexes

PostgreSQL's default index is a **B-tree**: a sorted tree where finding a value takes O(log n) instead of scanning the whole table. A B-tree can serve `=`, `<`, `>`, `BETWEEN`, `IN`, `ORDER BY`, and `LIKE 'abc%'` (only for prefix matches; with a collation other than `C` you need `text_pattern_ops`).

- `PRIMARY KEY` and `UNIQUE` create an index automatically. **Foreign keys don't.** The `contracts.firm_id` column needs an index created by hand, otherwise JOINs are slow and `DELETE`-ing a firm scans the whole `contracts` table.
- Indexes aren't free. Every `INSERT`/`UPDATE` has to update every index on the table, and indexes take up space. Indexes nobody uses (`pg_stat_user_indexes.idx_scan = 0`) should be dropped.
- Other kinds worth knowing by name: **GIN** for `jsonb`, arrays, full-text; **partial indexes** (`WHERE status <> 'signed'`); **expression indexes** (`lower(email)`); **covering indexes** (`INCLUDE (title)`) to get an Index Only Scan.

### Composite indexes: column order is everything

The index `(firm_id, status, created_at DESC)` is sorted by `firm_id`, then by `status` within the same `firm_id`, then by `created_at`, like a phone book sorted by last name and then first name. This gives the **leftmost prefix** rule:

| Query | Uses the index? |
|---|---|
| `WHERE firm_id = $1` | Yes |
| `WHERE firm_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 20` | Yes, and no sort needed |
| `WHERE status = $2` | Usually not (the leading column is missing) |
| `WHERE firm_id = $1 ORDER BY created_at` | Can filter by `firm_id` but still has to sort |

The rule for choosing the order: **equality (`=`) columns first, range or sort columns after.** A range column in the middle "cuts" the index: with `(firm_id, created_at, status)` and a `created_at > ...` condition, the `status` column can only be used for filtering, not for seeking. PostgreSQL 18 has *skip scan*, which can sometimes use an index even without the leading column (when the leading column has few distinct values), but don't design around it.

### Reading EXPLAIN ANALYZE

`EXPLAIN` shows the plan with **estimated** figures. `EXPLAIN ANALYZE` **actually runs** the query and also prints `actual time`, `rows`, `loops`. Add `BUFFERS` to see the number of pages read. Things to look for:

- A **Seq Scan** on a large table with a very large `Rows Removed by Filter`: a suitable index is missing.
- **Estimates far from reality** (`rows=10` but actual `rows=50000`): stale statistics, run `ANALYZE`. Most bad plan choices by the planner come from this.
- A **Sort** node right below `LIMIT`: the index can't serve the `ORDER BY` yet.
- A **Nested Loop** with a very large `loops`: the real cost is `time × loops`.

A Seq Scan isn't always bad. For a small table, or a query that fetches most of the rows, a sequential scan is cheaper than jumping through an index. Careful: `EXPLAIN ANALYZE` on an `UPDATE`/`DELETE` **really writes**, so wrap it in `BEGIN; ... ROLLBACK;`.

### Transactions and isolation levels

A transaction groups several statements into one unit: either they all commit, or none of them takes effect. With `pg`, every statement in a transaction must run on **the same client** obtained from `pool.connect()`.

| Level (PostgreSQL) | Snapshot | Can still happen | Use when |
|---|---|---|---|
| **Read Committed** (default) | One snapshot per statement | Non-repeatable reads, phantoms, lost updates if you read-modify-write in the app | Most cases |
| **Repeatable Read** | One snapshot for the whole transaction | Write skew. Writing over a row another transaction has modified fails with `40001` | Reports that need consistency, read-then-write logic |
| **Serializable** | Like RR, plus SSI to detect all conflicts | No anomalies, at the cost of frequent `40001` errors | Complex business rules, low contention |

PostgreSQL treats Read Uncommitted as Read Committed (there are no dirty reads). At RR and Serializable, **the app must retry** on `40001`.

A **lost update** is the most common bug. Two requests both read `remaining = 5`, both compute 4, both write 4. Two uses, but only one deducted. There are 4 ways to fix it:

1. **A conditional atomic UPDATE**: `SET remaining = remaining - 1 WHERE remaining > 0`. The simplest and fastest.
2. **`SELECT ... FOR UPDATE`** (pessimistic locking): locks the row, and any other transaction that wants to lock it must wait until COMMIT. Variants: `NOWAIT` (fail immediately), `SKIP LOCKED` (skip rows that are locked, used to build a job queue on Postgres).
3. **Optimistic locking**: a `version` column, `UPDATE ... SET version = version + 1 WHERE id = $1 AND version = $2`. If `rowCount = 0`, someone else modified it first, so return 409 or retry. Suits a UI where contracts are edited for a long time.
4. **Serializable with retries.**

### Deadlocks

T1 locks row A and then waits for B, T2 locks B and then waits for A. PostgreSQL detects this after `deadlock_timeout` (1s by default) and aborts one transaction with code `40P01`. Prevention: **always lock in the same order** (for example `ORDER BY id FOR UPDATE`), keep transactions short, and retry on `40P01`.

Golden rule: **never call HTTP, an LLM, or send email inside a transaction.** Locks and the connection are held for the whole time spent waiting on the network. If you need a side effect after commit, use the outbox pattern: write an `outbox` row in the same transaction, and a worker reads it and sends it (see the Background jobs with BullMQ lesson).

### N+1 queries

Fetch 20 contracts (1 query), then for **each** contract query its list of clauses (20 queries): 21 round trips in total. In dev there are only 20 rows so you don't notice; in production with 500 rows it's slow. The usual culprits are ORM lazy loading, `for ... await` loops, or GraphQL resolvers. How to fix it:

- **JOIN**, possibly aggregated with `json_agg`: 1 query.
- **Batch with `= ANY($1)`**: 2 queries for any list size.
- **DataLoader**: groups `load(id)` calls made within the same tick into one batch. Suits GraphQL, where each resolver doesn't know about the others. You must create the loader **per request** so the cache doesn't leak data between users.
- ORMs: Prisma `include`, TypeORM `relations` / `leftJoinAndSelect`. Avoid lazy relations.

Detection: count queries per request in the logs, `pg_stat_statements`, or APM traces (see the Logging, metrics and tracing lesson).

## Examples

Reuse the Docker Postgres, `db.mjs`, and tables from the PostgreSQL, ORMs and migrations lesson. Generate 500 thousand contracts:

```sql
INSERT INTO firms (name) SELECT 'Firm ' || i FROM generate_series(1, 100) AS i;
INSERT INTO contracts (firm_id, title, status, created_at)
SELECT 1 + i % 100, 'Contract #' || i,
       (ARRAY['draft', 'review', 'signed'])[1 + i % 3],
       now() - i * interval '1 minute'
FROM generate_series(1, 500000) AS i;
ANALYZE contracts;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at FROM contracts
WHERE firm_id = 42 AND status = 'signed'
ORDER BY created_at DESC LIMIT 20;
```

Results (trimmed) before and after `CREATE INDEX ON contracts (firm_id, status, created_at DESC)`:

```text
# Before: scans the whole table, filters out ~500k rows, then sorts
Limit (actual time=8.478..9.378 rows=20 loops=1)
  -> Gather Merge -> Sort (Sort Key: created_at DESC)
     -> Parallel Seq Scan on contracts (rows=556 loops=3)
          Rows Removed by Filter: 166111
Execution Time: 9.393 ms

# After: goes straight into the index, data is already in order, no more Sort
Limit (actual time=0.015..0.025 rows=20 loops=1)
  -> Index Scan using contracts_firm_status_created_idx on contracts
       Index Cond: ((firm_id = 42) AND (status = 'signed'::text))
Execution Time: 0.031 ms
```

A transaction helper `tx.mjs`, used across the app:

```js
import { setTimeout as sleep } from 'node:timers/promises';
import { pool } from './db.mjs';

const LEVELS = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

export async function withTransaction(fn, isolation = 'READ COMMITTED') {
  if (!LEVELS.has(isolation)) throw new Error(`invalid isolation: ${isolation}`);
  const client = await pool.connect(); // a transaction must run on ONE connection
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // don't let a ROLLBACK error mask the original error
    throw err;
  } finally {
    client.release(); // always return the connection, even on error
  }
}

// 40001 serialization_failure, 40P01 deadlock_detected: rerunning the WHOLE transaction is safe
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

A lost update on a firm's AI analysis quota (quota = 5, firing 10 concurrent requests):

```js
// quota.mjs — run: node quota.mjs naive | lock | atomic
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
    await sleep(20); // other logic in the app
    await c.query('UPDATE ai_quota SET remaining = $1 WHERE firm_id = 1', [q.remaining - 1]);
    return true;
  }),
  lock: () => withTransaction(async (c) => {
    const { rows: [q] } = await c.query(
      'SELECT remaining FROM ai_quota WHERE firm_id = 1 FOR UPDATE'); // later requests wait here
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

Results: `naive` gives `ok: 10` even though the quota is only 5, and `remaining` is still greater than 0. `lock` and `atomic` both give `ok: 5, remaining: 0`. If you run the `naive` version with `'REPEATABLE READ'`, most requests will throw `40001`, so you have to wrap it in `withRetry`.

Deadlock: two money transfers between two accounts, in opposite directions:

```js
const transfer = (from, to) => withTransaction(async (c) => {
  await c.query('UPDATE accounts SET balance = balance - 10 WHERE id = $1', [from]);
  await sleep(100); // give the other transaction time to lock the remaining row
  await c.query('UPDATE accounts SET balance = balance + 10 WHERE id = $1', [to]);
});
await Promise.allSettled([transfer(1, 2), transfer(2, 1)]);
// After ~1 second: one side succeeds, the other fails with 40P01 "deadlock detected"
// Fix: always update the smaller id first, for example iterate over [from, to].sort((a, b) => a - b)
```

N+1 and two ways to fix it (table `clauses(contract_id, position, body)` with an index on `contract_id`):

```js
// N+1: 21 queries
const { rows: contracts } = await pool.query(
  'SELECT id, title FROM contracts WHERE firm_id = $1 ORDER BY id LIMIT 20', [42]);
for (const c of contracts) {
  c.clauses = (await pool.query(
    'SELECT position, body FROM clauses WHERE contract_id = $1 ORDER BY position', [c.id])).rows;
}

// Batch: 2 queries, no matter how many contracts
const { rows: clauses } = await pool.query(
  'SELECT contract_id, position, body FROM clauses WHERE contract_id = ANY($1) ORDER BY position',
  [contracts.map((c) => c.id)]); // JS array -> Postgres array
const byContract = Map.groupBy(clauses, (cl) => cl.contract_id);
for (const c of contracts) c.clauses = byContract.get(c.id) ?? [];

// JOIN: 1 query, Postgres aggregates into JSON itself
const { rows } = await pool.query(`
  SELECT c.id, c.title,
         coalesce(json_agg(json_build_object('position', cl.position, 'body', cl.body)
                  ORDER BY cl.position) FILTER (WHERE cl.id IS NOT NULL), '[]') AS clauses
    FROM (SELECT id, title FROM contracts WHERE firm_id = $1 ORDER BY id LIMIT 20) c
    LEFT JOIN clauses cl ON cl.contract_id = c.id
   GROUP BY c.id, c.title
   ORDER BY c.id`, [42]);
```

With DataLoader (`npm i dataloader`), the batch function is exactly the `ANY($1)` query above; you just need to return results **in the same order and length** as the key array: `return ids.map((id) => byContract.get(id) ?? [])`.

## Common mistakes

- **Running `BEGIN` with `pool.query()`.** Each `pool.query` call may use a different connection, so `BEGIN`, `UPDATE`, `COMMIT` land on three different connections. There's no transaction at all, and one connection is returned to the pool in an "open transaction" state.
- **Forgetting `release()`** in the error path. After a few dozen errors, the pool is drained and the whole app hangs. Always `release()` in `finally`.
- **`throw`ing inside a transaction when you want to keep part of the changes**, for example writing an audit log and then reporting an error. The `throw` will ROLLBACK that record too. Return a result, commit, and only then throw outside.
- **Indexing every column** "just to be safe". Writes get slower, and the planner still can't use them if the column order doesn't match the query.
- **Forgetting an index on foreign key columns.**
- **Using Serializable without retries.** A `40001` error is normal behavior at this level, not a bug.
- **Long transactions**: calling an LLM, uploading a file to S3, or waiting on the user while holding locks.

## Interview questions

**1. There's an index on `(firm_id, status, created_at)`. Can the query `WHERE status = 'signed'` use it? How do you design a composite index?**

> Hint: Usually not, because the B-tree is sorted by the leading column, `firm_id` (leftmost prefix). PG 18 has skip scan, but it's only effective when the leading column has few distinct values. The rule: `=` columns first, range/`ORDER BY` columns after. Design from the actual queries, not from the schema. Verify with `EXPLAIN ANALYZE`, keep count of the indexes on write-heavy tables, and consider partial/covering indexes.

**2. How do PostgreSQL's isolation levels differ? What's the default?**

> Hint: The default is Read Committed: each statement sees data committed as of the moment the statement starts. Repeatable Read uses one snapshot for the whole transaction (snapshot isolation); writing to a row another transaction has modified fails with 40001, but write skew is still possible. Serializable uses SSI to guarantee a result equivalent to serial execution, at the cost of possibly throwing 40001 at any time, so the app must retry the whole transaction. PG has no dirty reads at any level.

**3. Two requests deduct from the same quota/balance at once. How do you avoid a lost update?**

> Hint: Prefer a single conditional atomic UPDATE (`SET x = x - 1 WHERE x > 0`) and then check `rowCount`. If the logic between the read and the write is complex, use `SELECT ... FOR UPDATE`. For long edits (the user has a form open), use optimistic locking with a `version` column. Or Serializable with retries. Add `CHECK (remaining >= 0)` as a final safety net.

**4. What is a deadlock, how does Postgres handle it, and how do you prevent it?**

> Hint: Two transactions waiting on each other's locks in a cycle. Postgres detects it after `deadlock_timeout` and aborts one side with 40P01. Prevention: lock resources in a fixed order (sort the ids), keep transactions short, make no external I/O calls inside a transaction, and lock early with `FOR UPDATE` instead of upgrading a lock halfway through. The app should retry on 40P01.

**5. What is N+1? How do you fix it in REST and in GraphQL?**

> Hint: 1 query to fetch a list plus N queries to fetch related data, meaning N round trips. REST: a JOIN, or a batch `WHERE id = ANY($1)` and then stitching in memory, or the ORM's `include` / `relations`. GraphQL: a per-request DataLoader that groups `load()` calls within the same tick. Detect it with per-request query count logs, `pg_stat_statements`, and tracing. Write a test asserting that the query count doesn't grow with N.

## Exercises

1. Generate the data as in the example and run `EXPLAIN (ANALYZE, BUFFERS)` for 3 queries: filter by `firm_id`, by `status`, and by `firm_id` + `ORDER BY created_at`. Try three different index column orders and record the plans.
2. Run `quota.mjs` in all three modes. Add an `optimistic` mode that uses a `version` column and `withRetry`.
3. Fix the deadlock example so a deadlock can never happen again, then run 100 random transfers between 5 accounts to verify the total balance doesn't change.
4. Write a wrapper that counts queries per request (wrapping `pool.query`), give it an endpoint with N+1, then fix it and write a test asserting the query count doesn't exceed 2.

## Further reading

- [PostgreSQL: Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)
- [PostgreSQL: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- [PostgreSQL: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [node-postgres: Transactions](https://node-postgres.com/features/transactions)
- [DataLoader](https://github.com/graphql/dataloader)
