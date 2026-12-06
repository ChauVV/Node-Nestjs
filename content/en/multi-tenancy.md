## Goals

- Compare the three data models of a multi-tenant SaaS (pool, schema-per-tenant, database-per-tenant) and the hybrid model, and pick one based on isolation, cost and operational needs.
- Identify the tenant of a request (subdomain, header, JWT claim) and **verify** that the user actually belongs to that tenant.
- Propagate tenant context with `AsyncLocalStorage`/`nestjs-cls`, including into queues and background jobs.
- Isolate in depth: guards, repositories, DB constraints, RLS, cache keys, queues, storage.
- Handle the operational problems: noisy neighbours, quotas, per-tenant configuration, migrations, data export/deletion, and testing for cross-tenant leaks.

## Concepts

A **tenant** is one customer of a SaaS, usually a company or organization with many users inside it. One deployment serves hundreds or thousands of tenants. The number one risk isn't performance but **data leaking between tenants**: a single query missing its `tenant_id` condition and customer A sees customer B's orders. That's a security incident, a contract breach, and often something you have to report. If you've ever seen a UI show the previous user's data because a TanStack Query key was missing `userId`, this is the same class of bug, but at the database layer and with much bigger consequences.

### Three data models

| | Pool (shared schema, `tenant_id` column) | Schema-per-tenant | Database-per-tenant (silo) |
|---|---|---|---|
| Isolation | Logical: relies on code and RLS | Separate namespace, shared server | Strongest, can even split servers and regions |
| Cost per tenant | Close to zero | Low, but the Postgres catalog bloats with thousands of schemas | High: connections, backups, monitoring for each DB |
| Migrations | Once for everyone | Loop over N schemas | Loop over N databases |
| Connection pool | One shared pool | Shared pool, switch `search_path` (leaks easily if not reset) | One pool per DB, hard to scale with many tenants |
| Noisy neighbours | Most visible | Still shares CPU and IO | Isolated |
| Deleting a tenant | `DELETE` across every table | `DROP SCHEMA` | `DROP DATABASE` |
| Good for | Most B2B SaaS, many small tenants | A moderate number of tenants that need logical separation | Enterprise customers, legal requirements, data residency |

In practice the common model is a **hybrid**: pool by default for every tenant, while enterprise customers paying for a "dedicated" plan get moved to their own DB. For that, the application needs a **tenant catalog** (control plane): a `tenants` table storing `id`, `slug`, `plan`, `status`, `region` and where the data lives (which pool, which DB). Business code doesn't know where a tenant lives; it just asks a routing layer for "a connection for the current tenant".

### Identifying the tenant of a request

| Method | Example | Pros | Caveats |
|---|---|---|---|
| Subdomain | `acme.app.com` | Clear URLs, cookies separated per tenant | Needs wildcard DNS and TLS; custom domains need a mapping table |
| Header | `X-Tenant-Id: 0195...` | Simple for SPAs and mobile, switching tenants without logging in again | The client can send any value it likes |
| JWT claim | `{ "sub": "u1", "tid": "t1" }` | Already signed, no DB lookup | Switching tenants needs a new token; old tokens keep the old tenant until they expire |
| Path | `/t/acme/products` | Easy to debug, easy to share links | Every route needs the prefix |

The most important rule: **a tenant value from the subdomain, header or path is only the client's choice, not proof**. After authenticating the user, you must check that the user has a membership in that tenant. Only a JWT claim signed by your own server is proof, and even then you should check that the membership is still valid (the user may have just been removed from the tenant). Keep two concepts apart: `requestedTenantId` (what the client asks for) and `tenantId` (verified). Business code may only read the second.

### Propagating tenant context

Passing `tenantId` through the parameters of every function is verbose and easy to forget in one place. Using `Scope.REQUEST` providers costs performance (the NestJS: modules, controllers, providers, DI lesson explained why scope bubbles up). The usual approach is `AsyncLocalStorage`: a "store" bound to the async chain of a request that survives every `await`. The `nestjs-cls` library wraps it: it mounts a middleware that creates a context per request, and `ClsService` reads and writes it from any singleton.

The context only lives within the async chain that started from the request. It does **not** automatically follow into: BullMQ jobs, Kafka messages, cron, outgoing webhooks, or callbacks a library registered at startup. In those places `tenantId` must be in the payload, and the worker must rebuild the context before calling services. **Fail closed**: no tenant means throw, never default to "all tenants" or "the first tenant".

### Isolation in depth

No single layer is enough. AI writes code fast, and a new repository missing `where tenant_id = ...` slips through review easily. Stack several layers:

1. **At the edge**: a guard authenticates the user, checks membership, and only then puts `tenantId` into the context.
2. **Application layer**: repositories always filter by the tenant from the context, never by a tenant parameter passed in by the controller.
3. **DB constraints**: unique on `(tenant_id, sku)` instead of `sku`; composite foreign keys `(tenant_id, customer_id)` so an order can never point to another tenant's customer.
4. **RLS**: policies on `current_setting('app.tenant_id')`, so a query that forgets the condition still returns 0 rows. Details are in the Row-Level Security in PostgreSQL lesson. The value must be set with `set_config(..., true)` **inside a transaction**, otherwise it sticks to the connection and the next request uses the wrong one.
5. **Every other data store**: cache keys, queue names or job payloads, S3 prefixes, search indexes, and even logs (logs must carry `tenantId` but must never contain another tenant's data).

### Noisy neighbours, rate limits and quotas

In the pool model, one tenant importing 2 million rows or hammering the API slows everyone down. The tools:

- **Per-tenant rate limits** (and per user within a tenant), with limits by plan. The rate limiter's storage must be shared (Redis) when running multiple instances.
- **Quotas**: seats, storage, API calls per month. Check the quota and write the data in the same transaction, otherwise two concurrent requests will both go over.
- **Queue fairness**: one tenant pushes 100,000 jobs and every other tenant waits. Limit running jobs per tenant, split queues by plan, or use BullMQ Pro groups.
- **DB limits**: `statement_timeout`, mandatory pagination with a maximum `limit`, indexes that start with `tenant_id`.
- **Per-tenant observability**: put `tenantId` on logs and traces. With metrics, watch cardinality: thousands of tenants blow up Prometheus labels.

### Per-tenant configuration and feature flags

Separate two things: **entitlements** by plan (the Pro plan has advanced reports, up to 20 seats) and **feature flags** (turn on a beta feature for a few tenants). Store them in a `tenant_settings` table as JSONB, validate with a Zod schema on read, cache briefly and invalidate on change. A sign you need to refactor: code containing `if (tenant.slug === 'acme')`.

### Migrations with many tenants

With pool, a migration runs once but on very large tables, so it must follow expand/contract (add a nullable column, backfill in batches, then add the constraint). With separate schemas or DBs, a migration is a loop over N tenants: store each tenant's version, run in parallel with a limit, tolerate failures midway (tenant 731 fails while the 730 before it are done), and be re-runnable. During rollout, new code and the old schema (or vice versa) coexist, so every change must be backwards compatible.

### Per-tenant cache, queues and storage

Every key includes the tenant: `t:{tenantId}:product:{id}`. Same on the frontend: TanStack Query keys should start with `['tenant', tenantId, ...]`, and when the user switches tenants call `queryClient.clear()`, otherwise the screen flashes the previous tenant's data. Files on S3 live under `tenants/{tenantId}/`, and presigned URLs are only signed after a permission check.

### Exporting and deleting tenant data

When a customer leaves or makes a GDPR request, you must export or delete **all** their data: every table, file, cache entry, search index, and data sent to third parties. With pool, that is only feasible if every business table has `tenant_id` (child tables included, so you don't need joins to find rows). A common process: move the tenant to `status = 'deleting'`, block logins, run a batched deletion job, write an audit record, and state clearly in the policy that backups expire after N days.

### Testing for cross-tenant leaks

Normal unit tests only create data for one tenant, so they never see a leak. You need dedicated tests: seed two tenants A and B, log in as a user of A, then call **every** endpoint with B's ids. Expect 404, not 403, so you don't confirm the record exists. Add DB-level tests too: reading a table without a tenant set must return 0 rows, and a query checks that every table has `tenant_id` and RLS enabled.

## Examples

The multi-tenant part of a NestJS API using Drizzle (the Drizzle ORM: TypeScript schemas, queries and migrations lesson). First, the CLS store and how to read the tenant the client asks for:

```ts
// apps/api/src/tenancy/tenancy.module.ts
import { Global, Module } from '@nestjs/common';
import { ClsModule, type ClsStore } from 'nestjs-cls';
import type { Request } from 'express';

export interface AppClsStore extends ClsStore {
  requestedTenantId?: string; // what the client asks for, NOT verified
  tenantId?: string;          // verified, business code only reads this one
  role?: 'owner' | 'admin' | 'member';
}

function requestedTenant(req: Request): string | undefined {
  const header = req.header('x-tenant-id');
  if (header) return header;
  const sub = req.hostname.split('.')[0]; // acme.app.com → acme (needs a slug → id lookup)
  return sub && sub !== 'app' ? `slug:${sub}` : undefined;
}

@Global()
@Module({
  imports: [
    ClsModule.forRoot({
      global: true,
      middleware: {
        mount: true, // create a context for every request
        setup: (cls, req: Request) => cls.set('requestedTenantId', requestedTenant(req)),
      },
    }),
  ],
})
export class TenancyModule {}
```

The guard runs after the JWT auth guard (register the auth `APP_GUARD` first, this one after it):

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

    // DB lookup (with a short cache): is the user still a member of this tenant?
    const membership = await this.members.find(user.sub, requested); // requested is an id or 'slug:acme'
    if (!membership) throw new NotFoundException(); // don't reveal whether the tenant exists

    this.cls.set('tenantId', membership.tenantId);
    this.cls.set('role', membership.role);
    return true;
  }
}
```

All DB access goes through a helper that sets `app.tenant_id` inside a transaction, so RLS takes effect:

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
    if (!id) throw new Error('No tenant context'); // a job or cron forgot to build the context
    return id;
  }

  run<T>(fn: (tx: Tx, tenantId: string) => Promise<T>): Promise<T> {
    const tenantId = this.tenantId();
    return this.db.transaction(async (tx) => {
      // third argument = true: only applies to this transaction, doesn't leak into the next request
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
        .where(and(eq(products.tenantId, tenantId), eq(products.id, id))); // explicit filter, RLS is the second layer
      return row ?? null;
    });
  }
}
```

DB constraints catch even the mistakes the code misses:

```sql
-- migrations/0007_tenant_constraints.sql
ALTER TABLE products ADD CONSTRAINT products_tenant_sku_key UNIQUE (tenant_id, sku); -- not UNIQUE (sku)
ALTER TABLE customers ADD CONSTRAINT customers_tenant_id_key UNIQUE (tenant_id, id);
ALTER TABLE orders ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id); -- can't point to another tenant

-- CI check: which business tables are missing tenant_id or don't have RLS enabled?
SELECT c.relname
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND c.relname NOT IN ('tenants', '__drizzle_migrations')
  AND (NOT c.relrowsecurity OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns col
    WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id'));
```

Background jobs carry `tenantId` in the payload and rebuild the context:

```ts
// apps/api/src/reports/reports.processor.ts
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { ClsService } from 'nestjs-cls';
import type { AppClsStore } from '../tenancy/tenancy.module.js';
import { ReportsService } from './reports.service.js';

// Producer side: queue.add('monthly', { tenantId, month }, { jobId: `report-${tenantId}-${month}` })
@Processor('reports', { concurrency: 4 })
export class ReportsProcessor extends WorkerHost {
  constructor(private readonly cls: ClsService<AppClsStore>, private readonly reports: ReportsService) {
    super();
  }

  process(job: Job<{ tenantId: string; month: string }>) {
    return this.cls.run(async () => {
      this.cls.set('tenantId', job.data.tenantId); // without this line, TenantDb throws (fail closed)
      return this.reports.buildMonthly(job.data.month);
    });
  }
}
```

Rate limit per tenant instead of per IP (a whole company may egress through one IP): extend `ThrottlerGuard` from `@nestjs/throttler` and override `getTracker()` to return `tenant:${tenantId}`, read via `ClsServiceManager.getClsService()`.

A leak test, run for every resource:

```ts
// apps/api/test/tenant-isolation.e2e-spec.ts
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrapTestApp, seedTenant, type TestTenant } from './helpers.js';

describe('tenant isolation', () => {
  let http: ReturnType<typeof request>;
  let a: TestTenant;
  let b: TestTenant;

  beforeAll(async () => {
    const app = await bootstrapTestApp();
    http = request(app.getHttpServer());
    [a, b] = await Promise.all([seedTenant('a'), seedTenant('b')]); // each tenant has a user, product, order
  });

  it.each(['products', 'orders', 'customers'])("A's user cannot read B's %s", async (resource) => {
    const res = await http.get(`/${resource}/${b.ids[resource]}`)
      .set('authorization', `Bearer ${a.token}`).set('x-tenant-id', a.id);
    expect(res.status).toBe(404);
  });

  it("A's user sending tenant B's header is rejected", async () => {
    const res = await http.get('/products').set('authorization', `Bearer ${a.token}`).set('x-tenant-id', b.id);
    expect(res.status).toBe(404); // the guard finds no membership
  });
});
```

## Common mistakes

- **Trusting `X-Tenant-Id` without checking membership.** A user legitimately logged into tenant A just changes the header to read tenant B.
- **`SET app.tenant_id = ...` or `set_config(..., false)` on a pooled connection.** The value sticks to the connection; the next request from another tenant borrows it and reads the wrong data. Use `set_config(..., true)` inside a transaction.
- **Global unique constraints** like `UNIQUE (sku)` or `UNIQUE (email)`. Tenant B can't create a SKU tenant A already uses, and the "SKU already exists" error even leaks A's data.
- **Cache keys without the tenant**: `product:123`, `settings`, `dashboard:summary`. Tenant B gets A's cached result.
- **Jobs, cron, Kafka consumers without tenant context**, and then someone "fixes" it by removing the tenant condition so the job runs. Carry `tenantId` in the payload and rebuild the context.
- **Repositories taking `tenantId` as a parameter from the controller**, where the value may come from the body or query. Take the tenant from the verified context, in one single place.
- **Admin or internal reporting endpoints** reading across tenants with a `BYPASSRLS` role but sharing the code path with the normal API. Separate them completely and audit them.
- **Returning 403 for another tenant's record.** The attacker learns the id exists. Return 404.
- **Switching tenants on the frontend without clearing** the TanStack Query cache, or query keys that don't include `tenantId`.

## Interview questions

**1. Compare pool, schema-per-tenant and database-per-tenant. Which would you pick for a new B2B SaaS?**

> Hint: Pool is cheapest, migrates once, makes adding tenants easy, but isolation relies only on code and RLS, and noisy neighbours are most visible. Schema-per-tenant separates namespaces but migrations loop N times, the catalog bloats, and `search_path` leaks easily. DB-per-tenant isolates strongly, deletes easily, satisfies data residency, but costs connections and heavy operations. A new SaaS usually picks pool + RLS + a tenant catalog, with a routing layer designed in so enterprise customers can later move to their own DB (the hybrid model).

**2. How is the tenant determined for a request? How do you stop a user from spoofing a tenant?**

> Hint: From the subdomain, header, path, or a JWT claim. A client-sent value is only a choice: after authentication, check membership (with a short cache), then put the verified `tenantId` into the context. A JWT claim is proof but needs a strategy for switching tenants (issue a new token) and for revoked memberships. Return 404 so existence isn't leaked.

**3. How do you pass tenant context down to repositories in NestJS? Why not use request scope?**

> Hint: `AsyncLocalStorage` via `nestjs-cls`: a middleware creates the context, a guard writes the verified tenant, singleton repositories read it through `ClsService`. Request scope bubbles up through the whole provider tree and recreates objects per request, costing CPU and GC. Note that context doesn't flow into queues, cron or Kafka on its own: the payload must carry `tenantId` and the worker calls `cls.run()` to rebuild it. Missing context means throw.

**4. What layers make up "defense in depth" for tenant isolation?**

> Hint: A guard checking membership; repositories always filtering by tenant; composite `(tenant_id, ...)` constraints for unique and foreign keys; RLS with `set_config` in a transaction, the app running as a role without `BYPASSRLS`, and `FORCE ROW LEVEL SECURITY` on tables if that role is the owner; cache keys, queues and S3 prefixes carrying the tenant; automated tests calling across tenants; a CI query checking that every table has `tenant_id` and RLS.

**5. One large tenant slows down the whole system. How do you handle it?**

> Hint: Measure first: logs and traces with `tenantId` show who causes the load. Short term: per-tenant rate limits, `statement_timeout`, per-tenant job concurrency limits, mandatory pagination. Long term: separate queues per plan, a read replica for reports, moving that tenant to its own DB (needs the tenant catalog and routing layer), and putting limits into the contract (quotas by plan).

**6. How do you delete all of a tenant's data for a GDPR request?**

> Hint: List every place data lives: tables (all with `tenant_id`), S3 files by prefix, cache, search indexes, logs, third-party services. Mark the tenant `deleting`, block access, run a re-runnable batched deletion job, write an audit record. Backups can't be edited, so they need a clear retention period. With DB-per-tenant it's just `DROP DATABASE`, which is one reason enterprise customers pick that model.

## Exercises

1. Add `customers` and `orders` tables to the schema, with `tenant_id`, composite unique keys and composite foreign keys. Write a test proving you can't create an order pointing to another tenant's customer, even with raw SQL.
2. Write a `TenantCache` wrapping Redis: every method adds the `t:{tenantId}:` prefix from CLS and throws when the tenant is missing. Replace every direct use of Redis.
3. Write a migration script for the schema-per-tenant model: read the tenant list from the catalog, run at most 5 schemas in parallel, record each schema's version, and re-run safely after a failure in the middle.
4. Extend the leak test: automatically collect the GET routes with an `:id` parameter from the Nest router, then call all of them with tenant B's ids.
5. Implement rate limits by plan: Free 60 requests/minute, Pro 600. Use Redis storage for the throttler and verify with two API instances running side by side.

## Further reading

- [AWS: SaaS Tenant Isolation Strategies](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/saas-tenant-isolation-strategies.html)
- [Azure: Multitenant SaaS database tenancy patterns](https://learn.microsoft.com/en-us/azure/azure-sql/database/saas-tenancy-app-design-patterns)
- [Node.js: AsyncLocalStorage](https://nodejs.org/api/async_context.html)
- [nestjs-cls](https://papooch.github.io/nestjs-cls/)
- [NestJS: Durable providers](https://docs.nestjs.com/fundamentals/injection-scopes#durable-providers)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
