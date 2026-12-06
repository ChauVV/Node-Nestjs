## Goals

- Go from business requirements to a schema: identify entities, relationships, and the **invariants** the database must protect.
- Understand normalization (1NF, 2NF, 3NF) well enough to spot a wrong schema, and know when denormalizing is a deliberate choice.
- Choose primary keys (`bigint` identity or UUIDv7), money types, time types, enum or lookup table, and when to use `jsonb`.
- Write constraints as business rules: `NOT NULL`, `CHECK`, `UNIQUE`, foreign keys that include `tenant_id`, `EXCLUDE`.
- Change the schema of a large, busy table without locking it and without downtime.

## Concepts

The lesson PostgreSQL, ORMs and migrations introduced data types, basic constraints and the expand/contract idea. This lesson goes deeper: how to **make** design decisions, and the subtle mistakes AI-generated code tends to make. The running example is a multi-tenant inventory/POS SaaS, like the capstone project at the end of the course.

### From requirements to tables

Requirement: "Each store (tenant) has products with their own SKUs. An order belongs to a customer of the **same** store. Product prices change over time, and an order must keep the price at the time of sale." The process:

1. **Nouns become entities**: tenant, product, customer, order, order item, price.
2. **Relationships and cardinality**: an order has many items (1-n), product and order are n-n through `order_items`.
3. **"Must/must not" sentences become constraints**: "SKUs are unique within a store" is `UNIQUE (tenant_id, sku)`. "A customer of the same store" is a foreign key that includes `tenant_id`. "Two price periods never overlap" is `EXCLUDE`.
4. **List the main queries** (the order list screen, the revenue report) to design indexes, see the lesson Advanced PostgreSQL: query plans, index design, locking.

### Normalization and when to denormalize

| Normal form | In short | Sign of a violation |
|---|---|---|
| 1NF | One atomic value per cell | A `tags = 'a,b,c'` column, columns `phone1`, `phone2`, `phone3` |
| 2NF | Columns depend on the **whole** key, not just part of it | `order_items (order_id, product_id, product_name)` |
| 3NF | No transitive dependency through a non-key column | `orders.customer_city` (depends on the customer, not the order) |

Normalization removes **update anomalies**: you rename a product in one place while another place keeps the old name. Denormalize only for a measurable reason: a hot read path that must avoid a JOIN, or a total (`orders.total_minor`) that is recomputed constantly. When you denormalize, state clearly **who keeps the data in sync** (a trigger, the same transaction, or a background job) and accept the risk of drift.

Be careful to tell these apart: `order_items.unit_price_minor` is **not** denormalization. It is a historical fact: the price at the time of sale. If you JOIN to the product's current price, old invoices change their amount every time the price changes. This is a classic bug in AI-generated code.

### Primary keys: bigint identity or UUIDv7

| Criterion | `bigint GENERATED ALWAYS AS IDENTITY` | `uuid` defaulting to `uuidv7()` (PG 18) |
|---|---|---|
| Size | 8 bytes | 16 bytes, larger indexes |
| B-tree locality | Increasing, inserts go to the end of the index | Time-ordered, almost increasing |
| Guessable IDs | Yes (`/orders/1001` → try `1002`) | Hard to guess, but **no substitute** for authorization checks |
| Generated on the client | No, must wait for the DB | Yes, handy for idempotency, offline, outbox |
| Merging data from several DBs | Collisions likely | No collisions |
| Information leak | Leaks the row count | Leaks the creation time (48-bit timestamp) |

UUID v4 (`gen_random_uuid()`) is fully random, so inserts land all over the index, fragmenting it and wasting cache. Before PG 18, generate UUIDv7 in the app (the `uuid` package has `v7()`). A common choice for SaaS: UUIDv7 for entities exposed through the API, `bigint` for very large internal tables (logs, movements). `GENERATED ALWAYS` rejects values the app passes in itself, which is safer than `BY DEFAULT`. Whatever you pick, don't use 4-byte `int`: changing `int` to `bigint` later rewrites the whole table.

### Constraints are business rules

| Rule | Constraint |
|---|---|
| Quantity must be positive | `CHECK (quantity > 0)` |
| End date after start date | `CHECK (ends_at > starts_at)` |
| SKU unique within the store, even when `NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, sku)` (PG 15+) |
| Email unique among **non-deleted** customers | Partial unique index `... WHERE deleted_at IS NULL` |
| An order points to a customer of the same tenant | `FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)` |
| Price periods do not overlap | `EXCLUDE USING gist (product_id WITH =, valid_during WITH &&)` |

A foreign key that includes `tenant_id` is the single most important detail for multi-tenancy. An FK on `customer_id` alone lets an order of tenant A point to a customer of tenant B if the app has a bug. Row-Level Security does **not** stop this, because FK checks bypass RLS (see the lesson Row-Level Security in PostgreSQL). The parent table needs an extra `UNIQUE (tenant_id, id)` to be the target of the composite FK.

A few more details:

- **Name your constraints** (`orders_customer_fk`, `products_sku_uq`). The error you get back has `err.constraint`, so the app can map it to a friendly message instead of parsing the message text.
- **`ON DELETE`** is a business decision: `RESTRICT` for financial data (you can't delete a customer who has orders), `CASCADE` for purely "child" data (an order's items), `SET NULL` when the relationship is optional.
- **`DEFERRABLE INITIALLY DEFERRED`** postpones the check until `COMMIT`, needed when two tables reference each other or when swapping two rows that have `UNIQUE (list_id, position)`.

### Money and time

- **Money**: `bigint` in the smallest unit (`price_minor`, e.g. dong or cents) plus a `currency char(3)` column, or `numeric(19, 4)` when you need fractions (tax, exchange rates). Never use `float` or the `money` type (it depends on the server's `lc_monetary`).
- **Points in time** (events that happened): `timestamptz`. **Business dates** (due dates, birthdays): `date`, because "December 5" is not a point in time. **Ranges**: `tstzrange` or `daterange`, together with `EXCLUDE`.
- Store the tenant's IANA time zone (`'Asia/Ho_Chi_Minh'`) as `text`. A "revenue per day" report must cut days in the store's time zone: `date_trunc('day', created_at AT TIME ZONE t.timezone)`.

### Enum, lookup table or text + CHECK

| Approach | Pros | Cons | Use when |
|---|---|---|---|
| `CREATE TYPE ... AS ENUM` | 4 bytes, type-safe, sorts by declaration order | Adding values is easy, **removing values is not**, migrations get complicated | The set of values is almost fixed |
| `text` + `CHECK (status IN (...))` | Change it by replacing the constraint | No attributes attached | State machine states that change occasionally |
| Lookup table + FK | Extra columns (label, order, color), tenants can configure it | An extra JOIN | Categories managed by users |

### JSONB: when to use it, when not to

Use `jsonb` for: payloads from outside (webhooks, payment API responses), sparse attributes that differ by product type, custom fields each tenant defines, configuration.

Don't use it for: things that need an FK, need `UNIQUE`, are filtered or joined on often, or data that is updated constantly. Updating a single key in a `jsonb` value still writes **the whole value** (and the whole row), so a large document that is edited constantly is expensive. When a key inside the JSON starts being filtered on a lot, "promote" it to a real column, or add a generated column `GENERATED ALWAYS AS (attrs->>'brand') STORED` and index that. You can still put rules on JSON with `CHECK (jsonb_typeof(attrs) = 'object')`.

### Soft delete and audit

`deleted_at timestamptz` sounds simple but has a cost:

- **Every** query must remember `WHERE deleted_at IS NULL`. AI-generated new queries forget this condition very often.
- A plain `UNIQUE` will block re-creating a deleted SKU. You need a partial unique index.
- FKs can still point at "deleted" rows. `ON DELETE CASCADE` no longer runs.
- Requests to erase personal data (GDPR, Vietnam's Decree 13) still require a hard delete or anonymization.

Alternatives: hard delete plus an audit/history table written by a trigger, or moving rows to an `*_archive` table. Minimum audit columns: `created_at`, `updated_at` (updated by a **trigger**, not only by the ORM, because a hand-written SQL script bypasses the ORM), and `created_by` if you need traceability.

### Expand/contract migrations without downtime

The biggest danger of a migration is not how long it runs, but **locks**. Most `ALTER TABLE` forms need an `ACCESS EXCLUSIVE` lock. If it has to wait for a long transaction, every query after it queues behind it, and the app "freezes" (details in the lesson Advanced PostgreSQL: query plans, index design, locking).

| Operation | Safe on a large table? |
|---|---|
| `ADD COLUMN` nullable, or with a non-volatile default (PG 11+) | Yes, catalog-only change |
| `ADD COLUMN ... DEFAULT gen_random_uuid()` (volatile) | No, rewrites the whole table |
| `SET NOT NULL` directly | No, scans the whole table while holding the lock. Use `CHECK ... NOT VALID` then `VALIDATE` |
| `ADD FOREIGN KEY` | Use `NOT VALID` then `VALIDATE CONSTRAINT` (lighter lock) |
| `CREATE INDEX` | Use `CONCURRENTLY`, which can't run inside a transaction |
| `ALTER COLUMN TYPE int → bigint` | No, rewrites. Do expand/contract with a new column |

Always put `SET lock_timeout = '3s'` at the top of a migration: better for the migration to fail and be rerun than to hang production.

## Examples

The core schema for the inventory/POS SaaS:

```sql
-- db/schema.sql
CREATE EXTENSION IF NOT EXISTS btree_gist; -- for EXCLUDE combining = and &&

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
  CONSTRAINT customers_tenant_id_uq UNIQUE (tenant_id, id) -- target for composite FKs
);
-- Email unique within the store, counting only non-deleted customers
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
  -- cross-column rule: a paid order must have paid_at
  CONSTRAINT orders_paid_ck CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);

CREATE TABLE order_items (
  tenant_id        uuid NOT NULL,
  order_id         uuid NOT NULL,
  product_id       uuid NOT NULL,
  quantity         int NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0), -- price at time of sale
  PRIMARY KEY (order_id, product_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);
```

An easy detail to miss: the composite FK `(tenant_id, customer_id)` is `MATCH SIMPLE` by default, so when `customer_id` is `NULL` the FK is not checked. Here that is exactly what we want (orders from walk-in customers).

Non-overlapping price history, and the `updated_at` trigger:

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
-- PG 18 has an equivalent syntax: PRIMARY KEY (product_id, valid_during WITHOUT OVERLAPS)

-- The price currently in effect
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

Expand/contract: adding a required `orders.channel` column to a 50-million-row table, across several deploys:

```sql
-- migrations/0042_orders_channel_expand.sql (deploy 1)
SET lock_timeout = '3s';
ALTER TABLE orders ADD COLUMN channel text;           -- catalog-only, instant
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn
  CHECK (channel IS NOT NULL) NOT VALID;              -- applies to new/updated rows only
-- New code (deploy 1) always writes channel. Then run a batched backfill from a job:
--   UPDATE orders SET channel = 'pos'
--    WHERE id IN (SELECT id FROM orders WHERE channel IS NULL LIMIT 5000);
--   repeat until rowCount = 0, pausing between batches so replicas and VACUUM keep up

-- migrations/0043_orders_channel_contract.sql (deploy 2, after the backfill is done)
SET lock_timeout = '3s';
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn; -- scans the table, doesn't block writes
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;     -- uses the validated CHECK, skips the scan
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

Mapping constraint errors to business errors by constraint name:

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
  return null; // other errors: let the exception filter return 500
}
```

## Common mistakes

- **An FK on `customer_id` alone in a multi-tenant table.** One app bug is enough for an order of tenant A to point to a customer of tenant B. Use a composite FK that includes `tenant_id`.
- **Invoices JOINing to the current price** instead of storing the sale price in `order_items`. The amount of old orders changes with the new price.
- **Checking for duplicates in the app** (`findFirst` then `insert`) instead of `UNIQUE`. There is a race condition, and AI generates this kind of code very often.
- **Soft delete with a plain `UNIQUE`**: you can't re-create a deleted SKU. Or a new query forgets `deleted_at IS NULL`, and deleted data reappears.
- **`float` or a JS `number` for money**, `timestamp` without time zone, business dates stored as `timestamptz` at local midnight (read in UTC, they become the previous day).
- **Stuffing everything into `jsonb`** "for flexibility", then filtering by `attrs->>'status'` in every query, with no constraint protecting it.
- **Tool-generated migrations** with `SET NOT NULL`, `CREATE INDEX` without `CONCURRENTLY`, or `ALTER COLUMN TYPE` on a large table, and no `lock_timeout`. Always read the SQL file before merging.
- **`updated_at` maintained only by the ORM** (`$onUpdate`, `@UpdateDateColumn`). SQL scripts and other jobs bypass it. Use a trigger.

## Interview questions

**1. Would you choose a `bigint` identity or a UUID primary key for a SaaS? Why?**

> Hint: Lay out the trade-off: `bigint` is small (8 bytes) with sequential inserts, but guessable, leaks counts, must wait for the DB to generate it, and is hard to merge. Random UUID v4 fragments the B-tree. UUIDv7 is time-ordered so it keeps locality, can be generated on the client (idempotency, outbox), and doesn't collide when merging, at the cost of 16 bytes and leaking the creation time. Typically UUIDv7 for IDs exposed through the API. Stress that hard-to-guess IDs are no substitute for authorization checks (IDOR).

**2. When do you denormalize? Give an example, and how you keep the data consistent.**

> Hint: Only with measurements: a hot read path, totals/counts recomputed constantly, data for search. Example: `orders.total_minor` updated in the same transaction as `order_items`, or by a trigger. Distinguish it from a historical snapshot (the sale price), which is correct data, not a copy. Mention how to detect drift: a periodic reconciliation job comparing the total with the real `sum()`.

**3. How do you guarantee that an order of tenant A can never point to a customer of tenant B, even if the app has a bug?**

> Hint: A composite FK `(tenant_id, customer_id) REFERENCES customers (tenant_id, id)`, with `UNIQUE (tenant_id, id)` on the parent table. Explain why RLS isn't enough: FK checks run bypassing RLS. Mention `MATCH SIMPLE` with nullable columns.

**4. A PostgreSQL enum, `text` + `CHECK`, or a lookup table?**

> Hint: An enum is compact and type-safe, but you can't remove a value, and reordering or removing means creating a new type and migrating the column. A `CHECK` is easy to change by dropping/adding the constraint (`NOT VALID` then `VALIDATE`). A lookup table when values have attributes or are configured by tenants. A note on the TypeScript side: Drizzle `text('status', { enum: [...] })` only creates a type, not a `CHECK` in the DB; for a real rule add `check()` or use `pgEnum`.

**5. How do you add a `NOT NULL` column to a 100-million-row table running in production?**

> Hint: Expand/contract. Add the column as nullable (instant). Add `CHECK (col IS NOT NULL) NOT VALID`. Deploy code that writes the column. Backfill in small batches. `VALIDATE CONSTRAINT` (`SHARE UPDATE EXCLUSIVE` lock, doesn't block writes). `SET NOT NULL` then uses the validated CHECK and skips rescanning. Set `lock_timeout` for every step. PG 18 also lets you add a `NOT NULL ... NOT VALID` constraint directly.

**6. What's wrong with soft delete? When would you use it, and when not?**

> Hint: Every query must filter, uniques need partial indexes, FKs and cascades lose their meaning, tables grow, and it conflicts with personal-data erasure requests. Use it when the business needs a recoverable "trash". Alternatives: hard delete plus a history table written by a trigger, or an archive table. If you use it, you can hide deleted rows with a view or an RLS policy to reduce the risk of a forgotten condition.

## Exercises

1. From the requirement "employees are assigned shifts, an employee never has two overlapping shifts, a shift belongs to a branch of the same tenant", design a `shifts` table with composite FKs and `EXCLUDE`. Write an insert that violates it to see error `23P01`.
2. Add soft delete to `products`. Change the SKU uniqueness so a deleted SKU can be re-created. Write an `active_products` view and explain its pros and cons versus filtering in every query.
3. Write a migration that changes `orders.total_minor` from `int` to `bigint` using expand/contract (new column, sync trigger, backfill, rename in one short transaction). Try it on a 5-million-row table while another session keeps inserting.
4. Take a schema AI generated for you (Prisma, Drizzle or SQL). List every business rule that lives only in app code and move at least three of them into constraints.

## Further reading

- [PostgreSQL: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [PostgreSQL: ALTER TABLE (notes on locks and rewrites)](https://www.postgresql.org/docs/current/sql-altertable.html)
- [PostgreSQL: UUID functions (`uuidv7`)](https://www.postgresql.org/docs/current/functions-uuid.html)
- [PostgreSQL: Range types and exclusion constraints](https://www.postgresql.org/docs/current/rangetypes.html)
- [PostgreSQL: JSON types](https://www.postgresql.org/docs/current/datatype-json.html)
- [PostgreSQL Wiki: Don't Do This](https://wiki.postgresql.org/wiki/Don%27t_Do_This)
