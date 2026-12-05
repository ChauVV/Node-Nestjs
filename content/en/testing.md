## Goals

- Understand the test pyramid and pick the right kind of test for each part of an API: unit, integration, e2e.
- Write tests with the built-in `node:test`, and with Vitest for TypeScript projects.
- Test NestJS services with `Test.createTestingModule`, replacing real providers with mocks or fakes.
- Write e2e tests over HTTP with supertest, and run integration tests against a real PostgreSQL with Testcontainers.
- Keep tests fast, independent and stable (not flaky), and know how to judge coverage properly.

## Concepts

Tests don't prove code is correct. Tests let you **dare to change code**: refactor, upgrade a library, swap the ORM, and know immediately if something broke. A good test breaks when behavior breaks, and doesn't break when you only change the implementation.

### The test pyramid

| Kind | What it checks | Speed | Example |
|---|---|---|---|
| **Unit** | One function or class, dependencies mocked | A few ms | Computing a late-payment fee, `ContractsService.sign` with a fake repository |
| **Integration** | Several real components wired together, usually with a real DB | Hundreds of ms to a few seconds | A repository running SQL on Postgres, unique constraints, transactions |
| **E2E (API)** | The whole app over HTTP: routes, guards, pipes, filters, services | A few seconds | `POST /contracts` with bad data returns 400 in the right format |

The pyramid says: many unit tests at the bottom, few e2e tests at the top, because the higher a test sits, the slower it is and the harder it is to find the cause when it fails. In a Node backend, many real bugs live in SQL, transactions, constraints, pipe and guard configuration, which mocks can't catch. That's why many teams invest heavily in integration tests (the "testing trophy" model). A pragmatic rule: unit tests for pure logic with many branches, integration tests for every query, e2e for the main flows and cross-cutting concerns (auth, validation, error format).

### Choosing a test runner

| | `node:test` | Vitest | Jest |
|---|---|---|---|
| Setup | Built into Node (stable since Node 20) | `npm i -D vitest` | `npm i -D jest` + a TS transform |
| TypeScript | Node 22.18+ runs `.ts` via type stripping, but without decorators, enums or parameter properties | Built in. Vitest 4 (Vite 8, transforming with Oxc) emits decorator metadata for NestJS. Older versions using esbuild need the `unplugin-swc` plugin | Needs `ts-jest` or `@swc/jest` |
| ESM | Native | Native | Still experimental |
| Mocks | `mock.fn()`, `mock.method()`, `mock.timers` | `vi.fn()`, `vi.spyOn()`, `vi.mock()`, fake timers | `jest.fn()`, `jest.mock()` |

### What a good test looks like

- **Arrange, Act, Assert**: prepare the data, perform exactly one action, then check the result. Each test checks one behavior.
- **Test behavior, not implementation**: assert on output, data in the DB, the HTTP response. Avoid asserting "private function A calls function B".
- **Independent**: no reliance on execution order, each test creates its own data. Vitest and `node --test` run files in parallel.
- **Deterministic**: control time (fake timers, `vi.setSystemTime`), randomness, the network. No real `sleep` in tests.
- **A test name is a sentence describing behavior**: "a signed contract can't be signed again", not "test sign 2".

### Mocks, stubs, spies and fakes

A **stub** returns a fixed value (`findById` always returns a draft contract). A **mock** records calls so you can assert on them (`toHaveBeenCalledOnce()`). A **spy** wraps a real function, still running the real code but recording calls (`vi.spyOn`). A **fake** is a simple but genuinely working implementation, for example a repository stored in a `Map`. In Vitest, `vi.fn()` plays both the stub and the mock role. Nest's DI makes substitution very easy: any provider can be replaced with `useValue`. The principle: mock at **boundaries you own** (repositories, clients for external APIs, mailers), don't mock deep into libraries (the `pg` driver, ORM internals). Those you test against a real DB.

### A real DB with Testcontainers

Testcontainers starts a Docker container (Postgres, Redis...) right inside the test, on a random port, and removes it when the test is done. In-memory SQLite is fast but has a different dialect, different data types (`jsonb`, `timestamptz`), different constraint behavior: tests pass while production still fails. A shared dev DB has dirty data, and two people running tests at the same time step on each other. Testcontainers gives you the same Postgres version as production, clean on every run. The cost: you need Docker, and startup takes a few seconds. So start it **once per test file** (`beforeAll`), then isolate each test with `TRUNCATE` or a transaction rollback.

## Examples

### `node:test`: nothing to install

```js
// late-fee.test.mjs — run: node --test (finds *.test.mjs files automatically)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// In real code this function lives in its own file and is imported
function lateFee(amountVnd, daysLate) {
  if (!Number.isInteger(daysLate) || daysLate < 0) throw new RangeError(`invalid daysLate: ${daysLate}`);
  const fee = Math.round(amountVnd * 0.0005 * daysLate); // 0.05% per day late
  return Math.min(fee, Math.round(amountVnd * 0.08)); // capped at 8% of the contract value
}

describe('lateFee', () => {
  it('0.05% per day late', () => assert.equal(lateFee(100_000_000, 10), 500_000));
  it('never exceeds the 8% cap', () => assert.equal(lateFee(100_000_000, 365), 8_000_000));
  it('negative days are a caller error', () => assert.throws(() => lateFee(100_000_000, -1), RangeError));
});
```

### Unit testing a NestJS service with Vitest

The service needs a repository and a mailer. Both are abstract classes, acting as the interface and as the DI token at the same time (see the NestJS basics lesson in the NestJS course):

```ts
// src/contracts/contracts.service.ts
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';

export interface Contract {
  id: string; title: string; status: 'draft' | 'signed'; signedAt: Date | null; signedBy: string | null;
}

export abstract class ContractsRepository {
  abstract create(title: string): Promise<Contract>;
  abstract findById(id: string): Promise<Contract | null>;
  abstract update(id: string, patch: Partial<Contract>): Promise<Contract>;
}

export abstract class Mailer {
  abstract contractSigned(contract: Contract): Promise<void>;
}

@Injectable()
export class ContractsService {
  constructor(private readonly repo: ContractsRepository, private readonly mailer: Mailer) {}

  create(title: string) { return this.repo.create(title); }

  async sign(id: string, signerId: string): Promise<Contract> {
    const contract = await this.repo.findById(id);
    if (!contract) throw new NotFoundException(`Contract ${id} not found`);
    if (contract.status === 'signed') throw new ConflictException('Contract is already signed');
    const signed = await this.repo.update(id, { status: 'signed', signedAt: new Date(), signedBy: signerId });
    await this.mailer.contractSigned(signed);
    return signed;
  }
}
```

```ts
// src/contracts/contracts.service.spec.ts — run: npx vitest run contracts.service
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContractsRepository, ContractsService, Mailer, type Contract } from './contracts.service.js';

const draft: Contract = { id: 'c1', title: 'NDA', status: 'draft', signedAt: null, signedBy: null };

describe('ContractsService.sign', () => {
  const repo = { findById: vi.fn<ContractsRepository['findById']>(), update: vi.fn<ContractsRepository['update']>() };
  const mailer = { contractSigned: vi.fn<Mailer['contractSigned']>() };
  let service: ContractsService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, { provide: ContractsRepository, useValue: repo }, { provide: Mailer, useValue: mailer }],
    }).compile();
    service = moduleRef.get(ContractsService);
  });

  beforeEach(() => vi.resetAllMocks()); // clear the previous test's calls and return values
  afterEach(() => vi.useRealTimers());

  it('signing a draft: stores the signer and signing time, and sends mail', async () => {
    vi.setSystemTime(new Date('2026-03-01T09:00:00Z')); // Arrange: pin "now"
    repo.findById.mockResolvedValue(draft);
    repo.update.mockImplementation(async (_id, patch) => ({ ...draft, ...patch }));

    const result = await service.sign('c1', 'u42'); // Act

    expect(result.status).toBe('signed'); // Assert
    expect(repo.update).toHaveBeenCalledWith('c1', {
      status: 'signed', signedAt: new Date('2026-03-01T09:00:00Z'), signedBy: 'u42',
    });
    expect(mailer.contractSigned).toHaveBeenCalledOnce();
  });

  it('already signed: throws 409, no DB write, no mail', async () => {
    repo.findById.mockResolvedValue({ ...draft, status: 'signed' });

    await expect(service.sign('c1', 'u42')).rejects.toThrow(ConflictException); // remember the await
    expect(repo.update).not.toHaveBeenCalled();
    expect(mailer.contractSigned).not.toHaveBeenCalled();
  });
});
```

### E2E tests with supertest

`AppModule` has a `ContractsController` with `POST /contracts` (body is a `CreateContractDto`, calls `service.create`) and `POST /contracts/:id/sign` (calls `service.sign`), plus a `ValidationPipe` and `ProblemDetailsFilter` registered via `APP_PIPE`/`APP_FILTER` as in the Validation lesson of the NestJS course. The test replaces the repository with an in-memory fake and the mailer with a mock:

```ts
// test/contracts.e2e-spec.ts — run: npx vitest run test/contracts.e2e-spec.ts
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { ContractsRepository, Mailer, type Contract } from '../src/contracts/contracts.service.js';

class InMemoryContracts implements ContractsRepository { // fake: really works, just without a DB
  private readonly rows = new Map<string, Contract>();
  async findById(id: string) { return this.rows.get(id) ?? null; }
  async create(title: string) { return this.save({ id: String(this.rows.size + 1), title, status: 'draft', signedAt: null, signedBy: null }); }
  async update(id: string, patch: Partial<Contract>) { return this.save({ ...this.rows.get(id)!, ...patch }); }
  private save(c: Contract) { this.rows.set(c.id, c); return c; }
}

const parties = [{ name: 'Company A', email: 'legal@a.vn' }, { name: 'Company B', email: 'ceo@b.vn' }];
const validContract = { title: 'NDA with Company A', type: 'nda', parties };

describe('Contracts API (e2e)', () => {
  let app: INestApplication;
  const mailer = { contractSigned: vi.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ContractsRepository).useValue(new InMemoryContracts())
      .overrideProvider(Mailer).useValue(mailer) // no real mail during tests
      .compile();
    app = moduleRef.createNestApplication();
    await app.init(); // no listen needed: supertest opens a server on a random port
  });

  afterAll(() => app.close()); // closes connections, timers... otherwise Vitest may hang

  it('POST /contracts with bad data → 400 problem+json', async () => {
    const res = await request(app.getHttpServer()).post('/contracts').send({ ...validContract, type: 'loan', isAdmin: true });

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toContainEqual({ field: 'isAdmin', message: 'property isAdmin should not exist' });
  });

  it('create then sign a contract; signing twice → 409', async () => {
    const server = app.getHttpServer();
    const { body: created } = await request(server).post('/contracts').send(validContract).expect(201);

    await request(server).post(`/contracts/${created.id}/sign`).expect(200);
    const res = await request(server).post(`/contracts/${created.id}/sign`).expect(409);
    expect(res.body).toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(mailer.contractSigned).toHaveBeenCalledTimes(1);
  });
});
```

### Integration tests against a real Postgres

You need Docker running and `npm i -D @testcontainers/postgresql pg`. The repository is written with `pg` as in the PostgreSQL lesson:

```ts
// src/contracts/pg-contracts.repository.int-spec.ts — run: npx vitest run int-spec
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

class PgContracts {
  constructor(private readonly pool: Pool) {}
  async create(code: string, title: string) {
    return (await this.pool.query('INSERT INTO contracts (code, title) VALUES ($1, $2) RETURNING *', [code, title])).rows[0];
  }
}

describe('PgContracts (real Postgres)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: PgContracts;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine').start(); // the first run has to pull the image
    pool = new Pool({ connectionString: container.getConnectionUri() });
    // In practice: run the project's own migrations so the schema matches production
    await pool.query(`CREATE TABLE contracts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      code text NOT NULL UNIQUE, title text NOT NULL, status text NOT NULL DEFAULT 'draft')`);
    repo = new PgContracts(pool);
  }, 120_000); // hooks only get 10 seconds by default

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE contracts RESTART IDENTITY'); // every test starts from an empty table
  });

  it('creates a contract with status defaulting to draft', async () => {
    expect(await repo.create('HD-2026-0001', 'NDA')).toMatchObject({ id: '1', status: 'draft' }); // bigint → string
  });

  it('duplicate contract code → Postgres unique error (23505)', async () => {
    await repo.create('HD-2026-0001', 'NDA');
    await expect(repo.create('HD-2026-0001', 'Copy')).rejects.toMatchObject({ code: '23505' });
  });
});
```

## Common mistakes

- **Tests that depend on each other**: a shared mock that is never reset, or a DB that is never cleaned. One test alone passes, the whole suite fails (or the other way round).
- **Over-mocking**: the test only checks "A calls B with argument X". Any refactor breaks it, while real bugs (wrong SQL, a missing unique index) go uncaught.
- **Forgetting `await`**: `expect(promise).rejects...` without `await` lets the test finish before the assertion runs, so it always passes.
- **Configuring global pipes, filters, prefixes in `main.ts`**: an e2e app built with `Test.createTestingModule` never runs `main.ts`, so it behaves differently from production. Use `APP_PIPE`/`APP_FILTER`, or extract a `configureApp(app)` function shared by `main.ts` and the tests.
- **Not closing resources**: a missing `app.close()`, `pool.end()`, `container.stop()` makes the test runner hang or leaks containers.
- **Treating 100% coverage as the goal**: it easily produces tests that run every line without asserting anything. Coverage tells you what is **not** tested, not whether the tests are any good.

## Interview questions

**1. How do unit, integration and e2e tests differ? For a Node REST API, which do you prioritize?**

> Hint: Unit tests check one unit with mocked dependencies, are very fast, and pinpoint the failure. Integration tests wire real components together, usually code plus a real DB. E2E goes over HTTP like a real client. In an API many bugs sit at the boundaries (SQL, constraints, transactions, pipe/guard configuration), so prioritize integration tests for the data layer, unit tests for business logic with many branches, and a handful of e2e tests for the main flows. That's the spirit of the testing trophy.

**2. How do you test a NestJS service that depends on a DB and an external API?**

> Hint: Thanks to DI, the service receives its dependencies through the constructor, with abstract classes as tokens. Unit tests: `Test.createTestingModule` with `{ provide: Repo, useValue: mock }` or `overrideProvider().useValue()`, or simply `new Service(mockRepo)`. Mock at the boundaries you own (repository, LLM client, mailer), not the driver. The repository itself gets its own integration tests against a real DB.

**3. Mock the DB or use a real one? How do you isolate data between tests?**

> Hint: Queries must be tested on a real DB of the same version (Testcontainers), because mocks and SQLite don't reflect constraints, data types or isolation levels. Isolation: `TRUNCATE` before each test; or open a transaction at the start of the test and roll it back (fast, but unusable when the code manages its own transactions); or one database/schema per worker to run in parallel. Start the container once per file, or use `globalSetup`.

**4. How do you write e2e tests for routes behind a global `AuthGuard`?**

> Hint: Two ways. (1) Use a real token: sign a JWT with the test environment's secret and send the `Authorization` header. This also tests the guard. (2) `overrideGuard(AuthGuard).useValue({ canActivate: () => true })` when the guard is attached with `@UseGuards`. For a global guard, the Nest docs recommend registering `{ provide: APP_GUARD, useExisting: AuthGuard }` together with an `AuthGuard` provider, so tests can call `overrideProvider(AuthGuard)`. Keep at least one test for the no-token case to be sure the guard is still on.

## Exercises

1. Move `lateFee` into its own file, and add tests for no delay, and for `daysLate` being `1.5` and `NaN`. Run `node --test --experimental-test-coverage` and see which branches aren't tested.
2. Add unit tests for a contract that doesn't exist (404) and for a mailer that throws. Decide: if sending mail fails, should the contract stay signed?
3. Write an e2e test for `POST /contracts/:id/sign` with a non-existent id, checking that the body is problem details with `code: 'NOT_FOUND'`.
4. Write integration tests for the Postgres repository's `findById` and `update`. Try isolating with a transaction rollback instead of `TRUNCATE` and compare the timings.

## Further reading

- [Node.js: Test runner](https://nodejs.org/api/test.html)
- [Vitest: Mocking](https://vitest.dev/guide/mocking)
- [NestJS: Testing](https://docs.nestjs.com/fundamentals/testing)
- [supertest](https://github.com/forwardemail/supertest)
- [Testcontainers for Node.js: PostgreSQL module](https://node.testcontainers.org/modules/postgresql/)
- [Martin Fowler: The Practical Test Pyramid](https://martinfowler.com/articles/practical-test-pyramid.html)
