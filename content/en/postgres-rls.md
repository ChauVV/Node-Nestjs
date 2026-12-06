## Goals

- Understand what Row-Level Security (RLS) does, and why it is a second line of defense for a multi-tenant SaaS rather than a replacement for the `tenant_id` conditions in your code.
- Write correct policies: `ENABLE`/`FORCE`, `USING` and `WITH CHECK`, per-command policies, permissive and restrictive.
- Know the cases where RLS is **bypassed**: superusers, `BYPASSRLS`, table owners, views, `SECURITY DEFINER` functions, FK checks.
- Pass the tenant into the database safely with `set_config(..., true)` inside a transaction, and understand why a session-level `SET` leaks data through the connection pool.
- Integrate with Drizzle and NestJS, keep performance in check, and write tests proving tenant A cannot read tenant B's data.

## Concepts

In the shared schema model (all tenants share tables, distinguished by `tenant_id`, see the lesson Multi-tenant SaaS architecture), a **single** query that forgets `WHERE tenant_id = $1` lets one customer see another customer's data. With AI-generated code, many endpoints and many reviewers, sooner or later such a query will appear. RLS moves the isolation rule into PostgreSQL itself: every statement on the table gets the policy's condition added, no matter what the app writes.

### How RLS works

- `ALTER TABLE t ENABLE ROW LEVEL SECURITY`: from now on, for roles subject to RLS, only rows that satisfy a policy can be seen or modified. **With RLS enabled and no policy yet, everything is denied by default.**
- Multiple **permissive** policies (the default) are combined with `OR`. **Restrictive** policies are combined with `AND` on top of that, used to add mandatory rules (e.g. "only non-deleted rows").
- `ALTER TABLE t FORCE ROW LEVEL SECURITY`: applies RLS to the **table owner** too. Without `FORCE`, the table owner bypasses RLS.
- Superusers and roles with the `BYPASSRLS` attribute **always** bypass RLS, even with `FORCE`.

### USING and WITH CHECK

| Command | `USING` (existing rows) | `WITH CHECK` (new rows) |
|---|---|---|
| `SELECT` | Filters the visible rows | - |
| `INSERT` | - | The inserted row must pass, otherwise error `42501` |
| `UPDATE` | Filters the rows that may be updated | The row after the update must pass (blocks "moving" a row to another tenant) |
| `DELETE` | Filters the rows that may be deleted | - |

Two important consequences when reviewing code:

- An `UPDATE`/`DELETE` on another tenant's row **raises no error**, it just affects 0 rows. The app must check the affected row count and return 404, otherwise it reports "success" for an operation that never happened.
- A `FOR ALL` policy with only `USING` uses `USING` as the `WITH CHECK` too. The same goes for an `UPDATE` policy that forgets `WITH CHECK`. Write both explicitly so readers don't have to remember the implicit rule.

`INSERT ... RETURNING` and `UPDATE ... RETURNING` also need a `SELECT` policy that allows seeing the resulting row. If the `SELECT` policy is narrower than the write policy, the statement fails even though the row is valid.

### Who RLS applies to

| Role | Does RLS apply? | Used for |
|---|---|---|
| `postgres` (superuser) | No | Administration. Never use it for the app |
| `app_owner` (table owner, runs migrations) | No, unless `FORCE` | drizzle-kit migrate, connecting directly to the DB |
| `app_user` (`NOBYPASSRLS`, only DML `GRANT`s) | Yes | Every API request |
| `app_admin` (`BYPASSRLS`) | No | Controlled cross-tenant jobs (system reports, billing) |

The most common trap: the app and the tests both connect as Docker's default `postgres` user. Whether the policies are right or wrong, the tests stay green, because a superuser isn't subject to RLS. Other paths also **bypass** RLS:

- **Views** run with the privileges of the **view owner**. A view created by `app_owner` returns all tenants, unless it is created `WITH (security_invoker = true)` (PG 15+).
- **`SECURITY DEFINER` functions** run with the privileges of the function's creator.
- **FK and unique checks** don't go through RLS. A global `UNIQUE (sku)` lets tenant A probe tenant B's SKUs through duplicate errors. Use `UNIQUE (tenant_id, sku)` and composite FKs (see the lesson PostgreSQL schema design: normalization, constraints, JSONB).

### Passing the tenant to the policy

A policy needs to know the "current tenant". The common approach is a custom configuration variable, set with `set_config('app.tenant_id', $1, true)`. The third argument `true` means **effective only for the current transaction**, gone automatically on `COMMIT`/`ROLLBACK`.

Why not use a session-level `SET app.tenant_id = '...'`: connections are **reused**. With `pg.Pool`, a connection returned to the pool still carries the old value. The next request that forgets to set the tenant (or fails before setting it) runs with the previous request's tenant. With PgBouncer transaction mode it's even worse: a completely different client gets that server connection. This is a cross-tenant data leak, very hard to reproduce because it only happens under load.

A few more details:

- `SET LOCAL` doesn't accept bind parameters (`$1`), so you would have to concatenate strings. Use `set_config()` to keep the query parameterized.
- `set_config(..., true)` **outside a transaction** lives only for that one statement. Calling it via `db.execute()` and then querying with `db` (a different connection, no transaction) does nothing. AI-generated code makes exactly this mistake often.
- Read it with `current_setting('app.tenant_id', true)`: the `true` argument (missing_ok) returns `NULL` instead of an error when it isn't set. After it has been set once in a session, the "empty" value may be an empty string, so wrap it in `nullif(..., '')`. A `NULL` result makes `tenant_id = NULL` false for every row: it **fails closed**, showing nothing instead of everything.
- RLS stops "forgot the WHERE" bugs, but it does **not** stop SQL injection: an attacker who can run arbitrary SQL can also call `set_config` with another tenant. You still have to parameterize every query.

### Policy performance

- A policy is a condition added to every query. An index starting with `tenant_id` (lesson Advanced PostgreSQL: query plans, index design, locking) is mandatory, otherwise every query becomes a Seq Scan with a Filter.
- Wrap functions in a subquery: `tenant_id = (SELECT app_current_tenant())`. The planner evaluates it once (an InitPlan) instead of potentially calling it per row.
- Avoid policies that run a per-row subquery, e.g. `EXISTS (SELECT 1 FROM memberships WHERE user_id = ... AND tenant_id = t.tenant_id)` on a large table. If you must check membership, do it **once** in the authentication layer and then set `app.tenant_id`.
- Functions and operators in your `WHERE` that aren't marked `LEAKPROOF` force the planner to apply the policy before them. Usually harmless if the index has `tenant_id` first, but it explains some "strange" plans.
- `EXPLAIN` must be run **as `app_user`** after setting the tenant. Run it as a superuser and you'll see a plan without the policy.

### RLS with Drizzle and NestJS

Each request needs: one transaction, `set_config` as its first statement, and every query using that transaction's `tx`. In NestJS, the tenant comes from the verified JWT (never from a header or body sent by the client), is stored in the request context with `AsyncLocalStorage` (the `nestjs-cls` library), and a `TenantDb.run(fn)` service wraps the rest. The cost: a connection is held for as long as the handler runs inside the transaction, so handlers must be short and must not call external APIs inside `run`.

Drizzle can declare policies right in the schema (`pgPolicy`, `pgRole`), drizzle-kit generates `CREATE POLICY` and automatically `ENABLE`s RLS on tables that have policies (for tables without policies use `.enableRLS()` in 0.x, `pgTable.withRLS()` in 1.0). Things like `FORCE ROW LEVEL SECURITY`, `GRANT`s and the `app_current_tenant()` function go in a `--custom` migration to make sure they exist in the DB.

## Examples

Roles and privileges. Run once as a superuser; migrations then run as `app_owner`:

```sql
-- db/roles.sql
CREATE ROLE app_owner LOGIN PASSWORD 'change-me';            -- table owner, runs migrations
CREATE ROLE app_user  LOGIN PASSWORD 'change-me' NOBYPASSRLS; -- the API connects with this role
GRANT CREATE ON SCHEMA public TO app_owner;                  -- PG 15+ no longer grants it by default
GRANT USAGE ON SCHEMA public TO app_user;

-- Every table app_owner creates from now on automatically grants DML to app_user
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_user;
-- app_user has NO ALTER/DROP/TRUNCATE rights and owns no tables
```

The current-tenant function and the policies:

```sql
-- drizzle/0007_rls.sql (a --custom migration)
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;  -- applies to app_owner too
CREATE POLICY products_tenant_isolation ON products
  AS PERMISSIVE FOR ALL TO app_user
  USING      (tenant_id = (SELECT app_current_tenant()))
  WITH CHECK (tenant_id = (SELECT app_current_tenant()));

-- Per-command policies: only 'open' orders can be deleted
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

-- Optional: inserts don't need to pass tenant_id
ALTER TABLE orders ALTER COLUMN tenant_id SET DEFAULT app_current_tenant();
```

The same policy declared in a Drizzle schema (0.x):

```ts
// src/db/schema.ts (excerpt)
import { sql } from 'drizzle-orm';
import { pgPolicy, pgRole, pgTable, text, uuid } from 'drizzle-orm/pg-core';

export const appUser = pgRole('app_user').existing(); // an existing role, not managed by drizzle-kit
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
]); // drizzle-kit ENABLEs RLS automatically because the table has a policy; FORCE goes in a --custom migration
```

A per-tenant transaction wrapper, and how to use it in NestJS:

```ts
// src/tenancy/tenant-db.ts
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ClsService } from 'nestjs-cls';
import type { Db, Tx } from '../db/client.js';
import { DRIZZLE } from '../db/drizzle.module.js';

export function withTenant<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    // true = this transaction only; parameterized, no string concatenation
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

@Injectable()
export class TenantDb {
  constructor(@Inject(DRIZZLE) private readonly db: Db, private readonly cls: ClsService) {}

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    // tenantId is put into CLS by the AuthGuard after verifying the JWT: cls.set('tenantId', payload.tid)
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
    return this.tenantDb.run((tx) => tx.select().from(products).limit(50)); // RLS filters the tenant
  }

  async rename(id: string, name: string) {
    const rows = await this.tenantDb.run((tx) =>
      tx.update(products).set({ name }).where(eq(products.id, id)).returning({ id: products.id }));
    // Another tenant's row: filtered out by RLS, 0 rows, NO error. You must return 404 yourself.
    if (rows.length === 0) throw new NotFoundException();
  }
}
```

Testing tenant isolation on a real Postgres, connecting as `app_user` (seeded as `app_owner`):

```ts
// test/rls.int-spec.ts
import { Pool } from 'pg';
import { createDb } from '../src/db/client.js';
import { products } from '../src/db/schema.js';
import { withTenant } from '../src/tenancy/tenant-db.js';

const db = createDb(new Pool({ connectionString: process.env.APP_USER_DATABASE_URL }));
const A = '01930000-0000-7000-8000-00000000000a'; // seeded: each tenant has a few products
const B = '01930000-0000-7000-8000-00000000000b';
const pgCode = (e: any) => e?.cause?.code ?? e?.code; // Drizzle wraps the pg error in cause

it('A only sees A products', async () => {
  const rows = await withTenant(db, A, (tx) => tx.select().from(products));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => r.tenantId === A)).toBe(true);
});

it('A cannot insert a row carrying B tenant_id', async () => {
  const err = await withTenant(db, A, (tx) =>
    tx.insert(products).values({ tenantId: B, name: 'x' })).catch((e) => e);
  expect(pgCode(err)).toBe('42501'); // new row violates row-level security policy
});

it('without a tenant context nothing is visible (fail closed)', async () => {
  expect(await db.select().from(products)).toHaveLength(0);
});
```

A CI check that no table with `tenant_id` forgot to enable RLS:

```sql
-- db/checks/rls-coverage.sql (CI fails if it returns any row)
SELECT c.relname
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r'
   AND EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
   AND NOT (c.relrowsecurity AND c.relforcerowsecurity);
```

## Common mistakes

- **The app or the tests connect as a superuser or the table owner.** RLS has no effect, and the tests stay green.
- **A session-level `SET app.tenant_id`**, or `set_config(..., false)`. The tenant leaks into the next request on the same connection.
- **`set_config(..., true)` outside a transaction**, or querying with `db` instead of `tx` after setting the tenant.
- **Taking the tenant from an `X-Tenant-Id` header sent by the client** without checking that the user belongs to that tenant.
- **A policy using `current_setting('app.tenant_id')::uuid` without `missing_ok` and `nullif`**: confusing errors when the tenant isn't set, or a cast error on an empty string.
- **Forgetting `FORCE`** and then running jobs as the table owner role, or creating a **view** without `security_invoker`.
- **Trusting RLS for `UPDATE`/`DELETE`** without checking the affected row count.
- **Adding a new table with `tenant_id` and forgetting to enable RLS.** You need an automated CI check like the example above.
- **Policies with per-row subqueries** or a missing `tenant_id` index, making every query slower after RLS is turned on.

## Interview questions

**1. The app already filters by `tenant_id` in every query. Why do you still need RLS?**

> Hint: Defense in depth. A single query that forgets the condition (new code, AI-generated code, a reporting script, an export endpoint) leaks data between customers, the most serious kind of incident for a SaaS. RLS puts the rule in the DB and applies it to every statement of the app role. Keep the conditions in code anyway (explicit, helps the planner, correct when running as an admin role). Mention the limits: it doesn't stop SQL injection, it doesn't apply to superusers/`BYPASSRLS`/table owners, and FK and unique checks bypass RLS.

**2. Why must the app not connect as the table owner role? What is `FORCE ROW LEVEL SECURITY` for?**

> Hint: The table owner bypasses RLS by default, and superusers and `BYPASSRLS` always bypass it. Separate roles: `app_owner` runs migrations, `app_user` only has DML for the API, `app_admin` has `BYPASSRLS` for audited cross-tenant jobs. `FORCE` makes the owner subject to RLS too, in case someone runs a job as the owner role.

**3. How do you pass the tenant ID to the policy? What problems arise with connection pools and PgBouncer?**

> Hint: One transaction per request, with `SELECT set_config('app.tenant_id', $1, true)` as the first statement, and the policy reads `nullif(current_setting('app.tenant_id', true), '')::uuid`. `is_local = true` makes the value disappear when the transaction ends. A session-level `SET` lives on the connection, and the connection is reused by another request (pg Pool) or another client (PgBouncer transaction mode), so the tenant leaks. `SET LOCAL` doesn't accept bind parameters.

**4. How does `USING` differ from `WITH CHECK`? What happens when tenant A updates a row of tenant B?**

> Hint: `USING` filters the existing rows that can be seen/updated/deleted, `WITH CHECK` validates the new row on insert/update. Updating B's row: the row is filtered out by `USING`, 0 rows affected, no error. Updating A's row to `tenant_id = B`: blocked by `WITH CHECK` with error `42501`. The app must check the row count and return 404.

**5. Enabling RLS made queries slower. How do you investigate and optimize?**

> Hint: `EXPLAIN (ANALYZE, BUFFERS)` as `app_user` after setting the tenant. Indexes with `tenant_id` first. Wrap functions in `(SELECT ...)` so they become an InitPlan. Avoid per-row subqueries in policies, move membership checks to the authentication layer. Declare helper functions `STABLE`. Watch out for conditions using non-`LEAKPROOF` functions.

**6. How do you prove tenant A can't read tenant B's data, and keep it true as the codebase grows?**

> Hint: Integration tests on a real Postgres, connecting as `app_user`: reads, inserts with another `tenant_id`, updates/deletes of another tenant's rows, no tenant context. Add a CI check on `pg_class` (`relrowsecurity`, `relforcerowsecurity`) for every table with `tenant_id`. Check views for `security_invoker`, and `SECURITY DEFINER` functions. You can add property-based tests that generate random requests across two tenants.

## Exercises

1. Set up Postgres with Docker and three roles `app_owner`, `app_user`, `app_admin`. Enable RLS on `products`, `orders`, `order_items`. Prove with `psql` that each role sees a different number of rows.
2. Write a script using `pg.Pool` with `max: 1`: request 1 runs `SET app.tenant_id` (session), request 2 doesn't set a tenant. Show that request 2 reads request 1's tenant data, then fix it with `withTenant`.
3. Create an `order_summaries` view as `app_owner`, show that it returns every tenant's data when `app_user` reads it, then fix it with `security_invoker`.
4. Write an RLS test suite for every table with `tenant_id` in your NestJS project, and add the `rls-coverage.sql` check to your CI pipeline.

## Further reading

- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL: CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)
- [PostgreSQL: Configuration settings functions (`set_config`, `current_setting`)](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADMIN-SET)
- [Drizzle: Row-Level Security](https://orm.drizzle.team/docs/rls)
- [nestjs-cls](https://papooch.github.io/nestjs-cls/)
- [AWS: Multi-tenant data isolation with PostgreSQL Row Level Security](https://aws.amazon.com/blogs/database/multi-tenant-data-isolation-with-postgresql-row-level-security/)
