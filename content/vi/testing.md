## Mục tiêu

- Hiểu test pyramid và chọn đúng loại test cho từng phần của một API: unit, integration, e2e.
- Viết test bằng `node:test` có sẵn trong Node, và bằng Vitest cho project TypeScript.
- Test service NestJS bằng `Test.createTestingModule`, thay provider thật bằng mock hoặc fake.
- Viết e2e test qua HTTP bằng supertest, và chạy integration test với PostgreSQL thật bằng Testcontainers.
- Giữ test nhanh, độc lập, ổn định (không flaky), và biết đánh giá coverage cho đúng.

## Khái niệm

Test không chứng minh code đúng. Test cho bạn **dám sửa code**: refactor, nâng version thư viện, đổi ORM mà biết ngay nếu có gì vỡ. Test tốt là test hỏng khi hành vi hỏng, và không hỏng khi bạn chỉ đổi cách cài đặt.

### Test pyramid

| Loại | Kiểm tra gì | Tốc độ | Ví dụ |
|---|---|---|---|
| **Unit** | Một hàm hoặc class, dependency được mock | Vài ms | Tính phí phạt trễ hạn, `ContractsService.sign` với repository giả |
| **Integration** | Vài thành phần thật ghép lại, thường có DB thật | Trăm ms đến vài giây | Repository chạy SQL trên Postgres, unique constraint, transaction |
| **E2E (API)** | Cả app qua HTTP: route, guard, pipe, filter, service | Vài giây | `POST /contracts` sai dữ liệu trả 400 đúng format |

Pyramid nói: nhiều unit test ở đáy, ít e2e ở đỉnh, vì test càng lên cao càng chậm và càng khó tìm nguyên nhân khi fail. Với backend Node, nhiều bug thật nằm ở SQL, transaction, constraint, cấu hình pipe và guard, là những thứ mock không bắt được. Vì vậy nhiều team đầu tư mạnh vào integration test (mô hình "testing trophy"). Quy tắc thực dụng: unit test cho logic thuần có nhiều nhánh, integration test cho mọi query, e2e cho các luồng chính và những thứ cắt ngang (auth, validation, format lỗi).

### Chọn test runner

| | `node:test` | Vitest | Jest |
|---|---|---|---|
| Cài đặt | Có sẵn trong Node (stable từ Node 20) | `npm i -D vitest` | `npm i -D jest` + transform cho TS |
| TypeScript | Node 22.18+ chạy `.ts` bằng type stripping, nhưng không hỗ trợ decorator, enum, parameter property | Có sẵn. Vitest 4 (Vite 8, transform bằng Oxc) sinh được decorator metadata cho NestJS. Bản cũ dùng esbuild thì cần plugin `unplugin-swc` | Cần `ts-jest` hoặc `@swc/jest` |
| ESM | Native | Native | Vẫn là experimental |
| Mock | `mock.fn()`, `mock.method()`, `mock.timers` | `vi.fn()`, `vi.spyOn()`, `vi.mock()`, fake timer | `jest.fn()`, `jest.mock()` |

### Một test tốt trông thế nào

- **Arrange, Act, Assert**: chuẩn bị dữ liệu, gọi đúng một hành động, rồi kiểm tra kết quả. Mỗi test kiểm tra một hành vi.
- **Kiểm tra hành vi, không kiểm tra cài đặt**: assert trên output, dữ liệu trong DB, response HTTP. Hạn chế assert "hàm private A gọi hàm B".
- **Độc lập**: không phụ thuộc thứ tự chạy, mỗi test tự tạo dữ liệu của mình. Vitest và `node --test` chạy các file song song.
- **Tất định (deterministic)**: kiểm soát thời gian (fake timer, `vi.setSystemTime`), số ngẫu nhiên, mạng. Không `sleep` thật trong test.
- **Tên test là một câu mô tả hành vi**: "hợp đồng đã ký thì không ký lại được", không phải "test sign 2".

### Mock, stub, spy và fake

**Stub** trả về giá trị cố định (`findById` luôn trả một hợp đồng nháp). **Mock** ghi lại lời gọi để assert (`toHaveBeenCalledOnce()`). **Spy** bọc hàm thật, vẫn chạy code thật nhưng ghi lại lời gọi (`vi.spyOn`). **Fake** là một cài đặt đơn giản nhưng chạy được thật, ví dụ repository lưu trong `Map`. Trong Vitest, `vi.fn()` đóng được cả vai stub lẫn mock. DI của Nest làm việc thay thế rất dễ: provider nào cũng thay được bằng `useValue`. Nguyên tắc: mock ở **ranh giới bạn sở hữu** (repository, client gọi API ngoài, mailer), đừng mock sâu vào thư viện (driver `pg`, internals của ORM). Phần đó test bằng DB thật.

### DB thật với Testcontainers

Testcontainers khởi động một container Docker (Postgres, Redis...) ngay trong test, ở port ngẫu nhiên, và xoá nó khi test xong. SQLite in-memory thì nhanh nhưng khác dialect, khác kiểu dữ liệu (`jsonb`, `timestamptz`), khác hành vi constraint: test xanh mà production vẫn lỗi. DB dev dùng chung thì dữ liệu bẩn, hai người chạy test cùng lúc sẽ giẫm lên nhau. Testcontainers cho đúng phiên bản Postgres như production và sạch mỗi lần chạy. Cái giá: cần Docker, khởi động mất vài giây. Vì vậy khởi động **một lần cho mỗi file test** (`beforeAll`), rồi cô lập từng test bằng `TRUNCATE` hoặc bằng transaction rollback.

## Ví dụ

### `node:test`: không cần cài gì

```js
// late-fee.test.mjs — chạy: node --test (tự tìm các file *.test.mjs)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Thực tế hàm này nằm ở file riêng và được import vào
function lateFee(amountVnd, daysLate) {
  if (!Number.isInteger(daysLate) || daysLate < 0) throw new RangeError(`daysLate không hợp lệ: ${daysLate}`);
  const fee = Math.round(amountVnd * 0.0005 * daysLate); // 0,05% mỗi ngày trễ
  return Math.min(fee, Math.round(amountVnd * 0.08)); // trần 8% giá trị hợp đồng
}

describe('lateFee', () => {
  it('0,05% mỗi ngày trễ', () => assert.equal(lateFee(100_000_000, 10), 500_000));
  it('không vượt quá trần 8%', () => assert.equal(lateFee(100_000_000, 365), 8_000_000));
  it('số ngày âm là lỗi của người gọi', () => assert.throws(() => lateFee(100_000_000, -1), RangeError));
});
```

### Unit test service NestJS với Vitest

Service cần một repository và một mailer. Cả hai là abstract class, vừa đóng vai interface vừa làm token DI (xem bài NestJS cơ bản trong khoá NestJS):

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
    if (!contract) throw new NotFoundException(`Không tìm thấy hợp đồng ${id}`);
    if (contract.status === 'signed') throw new ConflictException('Hợp đồng đã được ký');
    const signed = await this.repo.update(id, { status: 'signed', signedAt: new Date(), signedBy: signerId });
    await this.mailer.contractSigned(signed);
    return signed;
  }
}
```

```ts
// src/contracts/contracts.service.spec.ts — chạy: npx vitest run contracts.service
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

  beforeEach(() => vi.resetAllMocks()); // xoá lời gọi và giá trị trả về của test trước
  afterEach(() => vi.useRealTimers());

  it('ký hợp đồng nháp: lưu người ký, thời điểm ký và gửi mail', async () => {
    vi.setSystemTime(new Date('2026-03-01T09:00:00Z')); // Arrange: cố định "bây giờ"
    repo.findById.mockResolvedValue(draft);
    repo.update.mockImplementation(async (_id, patch) => ({ ...draft, ...patch }));

    const result = await service.sign('c1', 'u42'); // Act

    expect(result.status).toBe('signed'); // Assert
    expect(repo.update).toHaveBeenCalledWith('c1', {
      status: 'signed', signedAt: new Date('2026-03-01T09:00:00Z'), signedBy: 'u42',
    });
    expect(mailer.contractSigned).toHaveBeenCalledOnce();
  });

  it('hợp đồng đã ký: ném 409, không ghi DB, không gửi mail', async () => {
    repo.findById.mockResolvedValue({ ...draft, status: 'signed' });

    await expect(service.sign('c1', 'u42')).rejects.toThrow(ConflictException); // nhớ await
    expect(repo.update).not.toHaveBeenCalled();
    expect(mailer.contractSigned).not.toHaveBeenCalled();
  });
});
```

### E2E test với supertest

`AppModule` có `ContractsController` với `POST /contracts` (body là `CreateContractDto`, gọi `service.create`) và `POST /contracts/:id/sign` (gọi `service.sign`), cùng `ValidationPipe` và `ProblemDetailsFilter` đăng ký bằng `APP_PIPE`/`APP_FILTER` như bài Validation của khoá NestJS. Test thay repository bằng fake in-memory và thay mailer bằng mock:

```ts
// test/contracts.e2e-spec.ts — chạy: npx vitest run test/contracts.e2e-spec.ts
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { ContractsRepository, Mailer, type Contract } from '../src/contracts/contracts.service.js';

class InMemoryContracts implements ContractsRepository { // fake: chạy thật, chỉ không có DB
  private readonly rows = new Map<string, Contract>();
  async findById(id: string) { return this.rows.get(id) ?? null; }
  async create(title: string) { return this.save({ id: String(this.rows.size + 1), title, status: 'draft', signedAt: null, signedBy: null }); }
  async update(id: string, patch: Partial<Contract>) { return this.save({ ...this.rows.get(id)!, ...patch }); }
  private save(c: Contract) { this.rows.set(c.id, c); return c; }
}

const parties = [{ name: 'Công ty A', email: 'legal@a.vn' }, { name: 'Công ty B', email: 'ceo@b.vn' }];
const validContract = { title: 'NDA với Công ty A', type: 'nda', parties };

describe('Contracts API (e2e)', () => {
  let app: INestApplication;
  const mailer = { contractSigned: vi.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ContractsRepository).useValue(new InMemoryContracts())
      .overrideProvider(Mailer).useValue(mailer) // không gửi mail thật khi test
      .compile();
    app = moduleRef.createNestApplication();
    await app.init(); // không cần listen: supertest tự mở server ở port ngẫu nhiên
  });

  afterAll(() => app.close()); // đóng connection, timer... nếu không Vitest có thể treo

  it('POST /contracts sai dữ liệu → 400 problem+json', async () => {
    const res = await request(app.getHttpServer()).post('/contracts').send({ ...validContract, type: 'loan', isAdmin: true });

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toContainEqual({ field: 'isAdmin', message: 'property isAdmin should not exist' });
  });

  it('tạo rồi ký hợp đồng; ký lần hai → 409', async () => {
    const server = app.getHttpServer();
    const { body: created } = await request(server).post('/contracts').send(validContract).expect(201);

    await request(server).post(`/contracts/${created.id}/sign`).expect(200);
    const res = await request(server).post(`/contracts/${created.id}/sign`).expect(409);
    expect(res.body).toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(mailer.contractSigned).toHaveBeenCalledTimes(1);
  });
});
```

### Integration test với Postgres thật

Cần Docker đang chạy và `npm i -D @testcontainers/postgresql pg`. Repository viết bằng `pg` như bài PostgreSQL:

```ts
// src/contracts/pg-contracts.repository.int-spec.ts — chạy: npx vitest run int-spec
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

class PgContracts {
  constructor(private readonly pool: Pool) {}
  async create(code: string, title: string) {
    return (await this.pool.query('INSERT INTO contracts (code, title) VALUES ($1, $2) RETURNING *', [code, title])).rows[0];
  }
}

describe('PgContracts (Postgres thật)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: PgContracts;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine').start(); // lần đầu phải pull image
    pool = new Pool({ connectionString: container.getConnectionUri() });
    // Thực tế: chạy chính các migration của project để schema giống production
    await pool.query(`CREATE TABLE contracts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      code text NOT NULL UNIQUE, title text NOT NULL, status text NOT NULL DEFAULT 'draft')`);
    repo = new PgContracts(pool);
  }, 120_000); // hook mặc định chỉ có 10 giây

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE contracts RESTART IDENTITY'); // mỗi test bắt đầu từ bảng rỗng
  });

  it('tạo hợp đồng với status mặc định là draft', async () => {
    expect(await repo.create('HD-2026-0001', 'NDA')).toMatchObject({ id: '1', status: 'draft' }); // bigint → string
  });

  it('trùng mã hợp đồng → lỗi unique của Postgres (23505)', async () => {
    await repo.create('HD-2026-0001', 'NDA');
    await expect(repo.create('HD-2026-0001', 'Bản sao')).rejects.toMatchObject({ code: '23505' });
  });
});
```

## Lỗi thường gặp

- **Test phụ thuộc nhau**: dùng chung một mock không reset, hoặc DB không được dọn. Chạy riêng một test thì xanh, chạy cả bộ thì đỏ (hoặc ngược lại).
- **Mock quá tay**: test chỉ kiểm tra "A gọi B với tham số X". Refactor là vỡ, trong khi bug thật (SQL sai, thiếu index unique) thì không bắt được.
- **Quên `await`**: `expect(promise).rejects...` không có `await` thì test kết thúc trước khi assertion chạy, và luôn xanh.
- **Cấu hình global pipe, filter, prefix trong `main.ts`**: e2e dựng app bằng `Test.createTestingModule` không chạy `main.ts`, nên hành vi khác production. Dùng `APP_PIPE`/`APP_FILTER`, hoặc tách hàm `configureApp(app)` dùng chung cho `main.ts` và test.
- **Không đóng tài nguyên**: thiếu `app.close()`, `pool.end()`, `container.stop()` làm test runner treo hoặc rò container.
- **Lấy coverage 100% làm mục tiêu**: dễ sinh test chạy qua mọi dòng mà không assert gì. Coverage cho biết chỗ **chưa** được test, không cho biết test có tốt hay không.

## Câu hỏi phỏng vấn

**1. Unit, integration và e2e test khác nhau thế nào? Với một REST API Node, bạn ưu tiên loại nào?**

> Gợi ý: Unit kiểm tra một đơn vị với dependency được mock, rất nhanh, chỉ ra chính xác chỗ lỗi. Integration ghép thành phần thật, thường là code + DB thật. E2E đi qua HTTP như client thật. Với API, nhiều bug nằm ở ranh giới (SQL, constraint, transaction, cấu hình pipe/guard), nên ưu tiên integration test cho tầng dữ liệu, unit test cho logic nghiệp vụ nhiều nhánh, và một số ít e2e cho luồng chính. Đây là tinh thần của testing trophy.

**2. Làm sao test một service NestJS phụ thuộc DB và API ngoài?**

> Gợi ý: Nhờ DI, service nhận dependency qua constructor với token là abstract class. Unit test: `Test.createTestingModule` với `{ provide: Repo, useValue: mock }` hoặc `overrideProvider().useValue()`, hay đơn giản là `new Service(mockRepo)`. Mock ở ranh giới mình sở hữu (repository, client LLM, mailer), không mock driver. Repository thì test riêng bằng integration test với DB thật.

**3. Mock DB hay dùng DB thật? Cô lập dữ liệu giữa các test thế nào?**

> Gợi ý: Query phải test trên DB thật cùng phiên bản (Testcontainers), vì mock và SQLite không phản ánh constraint, kiểu dữ liệu, isolation level. Cô lập: `TRUNCATE` trước mỗi test; hoặc mở transaction ở đầu test rồi rollback (nhanh, nhưng không dùng được khi code tự quản lý transaction); hoặc mỗi worker một database/schema riêng để chạy song song. Container khởi động một lần cho mỗi file hoặc dùng `globalSetup`.

**4. Viết e2e cho route có `AuthGuard` global thì làm sao?**

> Gợi ý: Hai cách. (1) Dùng token thật: ký JWT bằng secret của môi trường test, gửi header `Authorization`. Cách này test được cả guard. (2) `overrideGuard(AuthGuard).useValue({ canActivate: () => true })` khi guard được gắn bằng `@UseGuards`. Với guard global, tài liệu Nest khuyên đăng ký `{ provide: APP_GUARD, useExisting: AuthGuard }` cùng với provider `AuthGuard`, để test gọi được `overrideProvider(AuthGuard)`. Nên có ít nhất một test cho trường hợp không có token để chắc guard vẫn được bật.

## Bài tập

1. Tách `lateFee` ra file riêng, thêm test cho trường hợp không trễ, `daysLate` là `1.5` và `NaN`. Chạy `node --test --experimental-test-coverage` và xem nhánh nào chưa được test.
2. Thêm test unit cho trường hợp hợp đồng không tồn tại (404) và trường hợp mailer ném lỗi. Quyết định: khi gửi mail lỗi thì hợp đồng có nên vẫn ở trạng thái đã ký không?
3. Viết e2e cho `POST /contracts/:id/sign` với id không tồn tại, kiểm tra body là problem details với `code: 'NOT_FOUND'`.
4. Viết integration test cho `findById` và `update` của repository Postgres. Thử cô lập bằng transaction rollback thay cho `TRUNCATE` và so sánh thời gian.

## Đọc thêm

- [Node.js: Test runner](https://nodejs.org/api/test.html)
- [Vitest: Mocking](https://vitest.dev/guide/mocking)
- [NestJS: Testing](https://docs.nestjs.com/fundamentals/testing)
- [supertest](https://github.com/forwardemail/supertest)
- [Testcontainers for Node.js: PostgreSQL module](https://node.testcontainers.org/modules/postgresql/)
- [Martin Fowler: The Practical Test Pyramid](https://martinfowler.com/articles/practical-test-pyramid.html)
