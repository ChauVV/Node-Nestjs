## Mục tiêu

- Tích hợp Prisma vào Nest bằng `PrismaService`, quản lý kết nối bằng lifecycle hook và graceful shutdown.
- Cấu hình TypeORM bằng `TypeOrmModule.forRootAsync`, đăng ký entity bằng `forFeature` và inject repository.
- Viết transaction trải qua nhiều service: `$transaction` của Prisma, `DataSource.transaction` và `QueryRunner` của TypeORM.
- Truyền transaction ngầm qua `AsyncLocalStorage` với `nestjs-cls` và plugin `@nestjs-cls/transactional`.
- Tổ chức migration trong project Nest và viết integration test với PostgreSQL thật.

## Khái niệm

Bài PostgreSQL, ORM và migration đã so sánh raw SQL, query builder và ORM. Bài Index, transaction và vấn đề N+1 đã giải thích isolation level, lock và retry. Bài này không nhắc lại những phần đó, mà trả lời câu hỏi: **đưa database vào DI container của Nest thế nào** để kết nối được quản lý đúng vòng đời, transaction không bị "rò" ra ngoài, và code vẫn test được.

### Prisma: một `PrismaService` cho cả app

Cách chuẩn là cho `PrismaService` **kế thừa `PrismaClient`** và đăng ký nó như một provider singleton. Mỗi `PrismaClient` giữ một connection pool riêng, nên cả app chỉ nên có **một instance**. Nếu mỗi service tự `new PrismaClient()`, số connection sẽ nhân lên theo số service.

- `onModuleInit()` gọi `$connect()` để app **fail fast** khi DB không kết nối được, thay vì lỗi ở request đầu tiên.
- `onModuleDestroy()` gọi `$disconnect()`. Khi nhận SIGTERM, hook này chỉ chạy nếu `main.ts` có `app.enableShutdownHooks()`.
- Recipe cũ có method `enableShutdownHooks(app)` dùng `this.$on('beforeExit')`. Từ Prisma 5, engine không còn phát sự kiện `beforeExit`, nên bỏ cách đó và dùng shutdown hook của Nest.
- Từ Prisma 7, generator `prisma-client` sinh code vào thư mục bạn chọn (ví dụ `src/generated/prisma`), URL kết nối nằm trong `prisma.config.ts`, và client cần một **driver adapter** (`@prisma/adapter-pg`). Với Prisma 6 trở về trước, `url` nằm trong `schema.prisma` và `new PrismaClient()` không cần adapter.

Đặt `PrismaService` trong một `PrismaModule` có `@Global()`. Đây đúng là loại hạ tầng dùng khắp nơi mà bài NestJS: module, controller, provider, DI cho phép đánh dấu global.

### TypeORM: `forRootAsync`, `forFeature`, repository

| API | Vai trò |
|---|---|
| `TypeOrmModule.forRootAsync({ inject, useFactory })` | Tạo `DataSource` một lần cho cả app, đọc cấu hình từ `ConfigService`. |
| `TypeOrmModule.forFeature([Contract])` | Đăng ký entity cho module hiện tại, tạo provider `Repository<Contract>`. |
| `@InjectRepository(Contract)` | Inject repository (token sinh bởi `getRepositoryToken(Contract)`). |
| `DataSource` | Inject trực tiếp theo class để mở transaction hoặc tạo `QueryRunner`. |

Hai option quan trọng: `autoLoadEntities: true` để entity đăng ký qua `forFeature` tự được thêm vào `DataSource`, và `synchronize: false`. `synchronize: true` cho TypeORM tự sửa schema theo entity mỗi lần khởi động, kể cả drop cột. Chỉ dùng khi thử nghiệm, không bao giờ dùng với DB có dữ liệu thật.

### Repository pattern trong Nest

`Repository<Contract>` của TypeORM và `PrismaService` đã là một lớp truy cập dữ liệu. Với app CRUD, inject thẳng chúng vào service là đủ. Tự viết repository riêng (`ContractsRepository` với `findForFirm`, `markSigned`...) có lợi khi query phức tạp được dùng lại ở nhiều nơi, khi muốn **luôn** lọc theo `firmId` để không ai quên (multi-tenant), hoặc khi muốn tách domain khỏi ORM. Khi đó repository là một provider bình thường, có thể dùng abstract class làm token để đổi implementation (xem bài Kiến trúc ứng dụng NestJS lớn: clean architecture, CQRS, monorepo).

### Transaction trải qua nhiều service

Bài toán thật trong Nest: `ContractsService.sign()` cập nhật hợp đồng, rồi gọi `AuditService.log()` ghi audit log. Hai thao tác phải cùng commit hoặc cùng rollback, nhưng nằm ở hai provider khác nhau. Transaction chỉ tồn tại trên **một connection**, nên mọi câu lệnh phải đi qua đúng object đại diện cho transaction đó.

| Cách | Prisma | TypeORM | Đánh đổi |
|---|---|---|---|
| Callback transaction | `prisma.$transaction(async (tx) => ...)` | `dataSource.transaction(async (manager) => ...)` | Gọn, tự commit/rollback. Phải truyền `tx`/`manager` xuống từng hàm. |
| Điều khiển thủ công | Không có | `QueryRunner`: `startTransaction`, `commitTransaction`, `release` | Toàn quyền (savepoint, lock), nhưng dễ quên `release()`. |
| Tham số tường minh | `log(entry, db = this.prisma)` | `log(entry, manager = this.dataSource.manager)` | Rõ ràng, nhưng hàm nào cũng phải nhận thêm tham số DB. |
| Ngữ cảnh ngầm (CLS) | `TransactionHost` + `@Transactional()` | Như Prisma, dùng adapter TypeORM | Service sạch, nhưng "ma thuật" hơn và phụ thuộc `AsyncLocalStorage`. |

Prisma còn có dạng batch `$transaction([q1, q2])` cho các câu lệnh độc lập nhau. Interactive transaction có `timeout` mặc định 5 giây và `maxWait` 2 giây. Quá hạn thì Prisma huỷ transaction, nên đừng gọi API bên ngoài trong callback.

### Truyền transaction bằng `nestjs-cls`

`nestjs-cls` bọc `AsyncLocalStorage`: mỗi request (hoặc mỗi lần `cls.run()`) có một "kho" riêng đi theo suốt chuỗi `await`. Plugin `@nestjs-cls/transactional` dùng kho đó để giữ transaction hiện tại:

1. Method có `@Transactional()` mở transaction và lưu client của transaction vào CLS (tự tạo ngữ cảnh CLS nếu chưa có).
2. Mọi provider đọc `txHost.tx` sẽ nhận client đó nếu đang ở trong transaction, hoặc client thường nếu không.
3. Method kết thúc bình thường thì commit, ném lỗi thì rollback. Với mặc định `Propagation.Required`, `@Transactional()` lồng nhau dùng lại transaction bên ngoài.

Nhờ vậy `AuditService` không cần biết nó có đang chạy trong transaction hay không, và vẫn là singleton. Đây cũng là lý do không dùng request-scoped provider để giữ transaction.

### Migration và test

- **Prisma**: `prisma migrate dev` khi dev, `prisma migrate deploy` ở một bước riêng của pipeline, tách khỏi lúc Nest khởi động.
- **TypeORM**: CLI không chạy app Nest, nên không đọc được cấu hình trong `forRootAsync`. Cần một file `data-source.ts` riêng cho CLI. Tránh `migrationsRun: true` trên production vì nhiều replica sẽ cùng chạy migration (xem bài PostgreSQL, ORM và migration).
- **Test**: mock `PrismaService` hay `Repository` chỉ kiểm tra được bạn đã gọi hàm nào, không cho biết query có đúng, constraint có chặn dữ liệu sai, transaction có rollback thật không. Với tầng dữ liệu, dùng **Testcontainers** để chạy PostgreSQL thật trong Docker, áp migration thật, rồi dựng app bằng `Test.createTestingModule`. Dọn dữ liệu giữa các test bằng `TRUNCATE ... RESTART IDENTITY CASCADE`.

## Ví dụ

Cài đặt (Prisma 7, ESM như project này):

```bash
npm i @prisma/client @prisma/adapter-pg pg @nestjs/config
npm i nestjs-cls @nestjs-cls/transactional @nestjs-cls/transactional-adapter-prisma
npm i -D prisma @testcontainers/postgresql
npx prisma migrate dev --name init   # sinh file SQL migration và áp vào DB dev
npx prisma generate                  # Prisma 7 không tự generate sau migrate nữa
```

`prisma/schema.prisma` dùng `generator client { provider = "prisma-client", output = "../src/generated/prisma" }` và hai model: `Contract` (`id`, `firmId`, `title`, `status`, `signedAt`) map sang bảng `contracts`, `AuditLog` (`contractId`, `actorId`, `action`, `createdAt`) map sang bảng `audit_logs`.

```ts
// src/prisma/prisma.service.ts
import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(config: ConfigService) {
    super({ adapter: new PrismaPg({ connectionString: config.getOrThrow<string>('DATABASE_URL'), max: 10 }) });
  }

  async onModuleInit() {
    await this.$connect(); // DB sai cấu hình thì app không khởi động: fail fast
  }

  async onModuleDestroy() {
    await this.$disconnect(); // cần app.enableShutdownHooks() trong main.ts
  }
}

@Global() // thường tách ra src/prisma/prisma.module.ts
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
```

Đăng ký plugin transactional một lần ở `AppModule`:

```ts
// src/app.module.ts
import { ClsPluginTransactional } from '@nestjs-cls/transactional';
import { TransactionalAdapterPrisma } from '@nestjs-cls/transactional-adapter-prisma';
import { ClsModule } from 'nestjs-cls';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    ClsModule.forRoot({
      global: true,
      middleware: { mount: true }, // mỗi HTTP request có một ngữ cảnh CLS riêng
      plugins: [
        new ClsPluginTransactional({
          imports: [PrismaModule],
          adapter: new TransactionalAdapterPrisma({ prismaInjectionToken: PrismaService }),
        }),
      ],
    }),
    AuditModule, ContractsModule,
  ],
})
export class AppModule {}
```

Hai service dùng chung transaction mà không truyền tham số nào:

```ts
// src/contracts/contracts.service.ts
import { ConflictException, Injectable } from '@nestjs/common';
import { Transactional, TransactionHost } from '@nestjs-cls/transactional';
import type { TransactionalAdapterPrisma } from '@nestjs-cls/transactional-adapter-prisma';
import { AuditService } from '../audit/audit.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class ContractsService {
  constructor(
    private readonly txHost: TransactionHost<TransactionalAdapterPrisma<PrismaService>>,
    private readonly audit: AuditService,
  ) {}

  @Transactional()
  async sign(id: string, actorId: string) {
    const { count } = await this.txHost.tx.contract.updateMany({
      where: { id, status: 'review' }, // chỉ ký được hợp đồng đang chờ ký
      data: { status: 'signed', signedAt: new Date() },
    });
    if (count !== 1) throw new ConflictException('Hợp đồng không ở trạng thái chờ ký'); // throw => rollback
    await this.audit.log({ contractId: id, actorId, action: 'contract.signed' }); // tự vào cùng transaction
  }
}

// src/audit/audit.service.ts (cùng kiểu inject TransactionHost)
log(entry: AuditEntry) {
  // Trong @Transactional(): tx là client của transaction. Ngoài: chính là PrismaService.
  return this.txHost.tx.auditLog.create({ data: entry });
}
```

Cùng bài toán với TypeORM, truyền `manager` tường minh và dùng `QueryRunner` khi cần tự điều khiển:

```ts
// src/contracts/contracts.service.ts (phiên bản TypeORM)
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

// AppModule: TypeOrmModule.forRootAsync({ inject: [ConfigService], useFactory: (c: ConfigService) => ({
//   type: 'postgres', url: c.getOrThrow('DATABASE_URL'), autoLoadEntities: true, synchronize: false }) })
// ContractsModule: imports: [TypeOrmModule.forFeature([Contract]), AuditModule]
@Injectable()
export class ContractsService {
  constructor(
    @InjectRepository(Contract) private readonly contracts: Repository<Contract>, // dùng ngoài transaction
    private readonly dataSource: DataSource,
    private readonly audit: AuditService, // log(entry, manager = this.dataSource.manager)
  ) {}

  sign(id: string, actorId: string) {
    return this.dataSource.transaction(async (manager) => {
      // Bên trong CHỈ dùng manager. this.contracts chạy trên connection khác, nằm ngoài transaction.
      const res = await manager.update(Contract, { id, status: 'review' }, { status: 'signed', signedAt: new Date() });
      if (res.affected !== 1) throw new ConflictException('Hợp đồng không ở trạng thái chờ ký');
      await this.audit.log({ contractId: id, actorId, action: 'contract.signed' }, manager);
    });
  }

  async reassign(id: string, lawyerId: string) {
    const qr = this.dataSource.createQueryRunner(); // tự điều khiển: isolation, lock, savepoint
    await qr.connect();
    await qr.startTransaction('REPEATABLE READ');
    try {
      const c = await qr.manager.findOne(Contract, { where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!c || c.status === 'signed') throw new ConflictException('Không đổi người phụ trách được');
      await qr.manager.update(Contract, { id }, { assigneeId: lawyerId });
      await qr.commitTransaction();
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release(); // luôn trả connection về pool
    }
  }
}
```

TypeORM CLI cần `DataSource` riêng vì nó không khởi động app Nest:

```ts
// src/data-source.ts — chỉ dùng cho CLI, app Nest không import file này
import { DataSource } from 'typeorm';

export default new DataSource({
  type: 'postgres', url: process.env.DATABASE_URL,
  entities: ['dist/**/*.entity.js'], migrations: ['dist/migrations/*.js'],
});
// npm run build && npx typeorm migration:generate -d dist/data-source.js src/migrations/AddAssignee
// npm run build && npx typeorm migration:run -d dist/data-source.js
```

Integration test với Postgres thật, chứng minh transaction trải qua hai service thật sự rollback:

```ts
// test/contracts.e2e-spec.ts
import { Test, type TestingModule } from '@nestjs/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { execSync } from 'node:child_process';
// ... import AppModule, AuditService, ContractsService, PrismaService từ ../src

let pg: StartedPostgreSqlContainer;
let app: TestingModule;

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17').start();
  process.env.DATABASE_URL = pg.getConnectionUri();
  execSync('npx prisma migrate deploy', { env: process.env, stdio: 'inherit' }); // migration thật
  app = await (await Test.createTestingModule({ imports: [AppModule] }).compile()).init();
}, 120_000);
afterEach(() => app.get(PrismaService).$executeRaw`TRUNCATE contracts, audit_logs RESTART IDENTITY CASCADE`);
afterAll(async () => (await app?.close(), await pg?.stop())); // đóng app trước, rồi mới dừng DB

it('audit lỗi thì hợp đồng không được ký', async () => {
  const prisma = app.get(PrismaService);
  const c = await prisma.contract.create({ data: { title: 'NDA', firmId: crypto.randomUUID(), status: 'review' } });
  vi.spyOn(app.get(AuditService), 'log').mockRejectedValueOnce(new Error('audit down'));

  await expect(app.get(ContractsService).sign(c.id, crypto.randomUUID())).rejects.toThrow('audit down');
  expect((await prisma.contract.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('review');
});
```

## Lỗi thường gặp

- **Mỗi service tự `new PrismaClient()`.** Mỗi instance một pool, số connection nhân lên đến khi Postgres báo `too many clients`. Chỉ có một `PrismaService`.
- **Dùng `this.prisma` hoặc repository đã inject bên trong callback transaction.** Câu lệnh đó chạy trên connection khác, nằm ngoài transaction, và không bị rollback. Bên trong chỉ dùng `tx`/`manager`, hoặc `txHost.tx` với CLS.
- **Quên `app.enableShutdownHooks()`.** `onModuleDestroy` không chạy khi pod bị dừng, connection bị cắt ngang thay vì đóng gọn.
- **`synchronize: true` trên DB thật**, hoặc `migrationsRun: true` với nhiều replica.
- **Gọi API ngoài, gửi email trong transaction.** Lock bị giữ lâu, và interactive transaction của Prisma quá 5 giây sẽ báo lỗi "Transaction already closed". Gửi sau khi commit, hoặc dùng outbox.
- **Fire-and-forget trong `@Transactional()`**: gọi `this.audit.log()` mà không `await`. Method có thể commit trước khi câu lệnh chạy xong, và câu lệnh đó lỗi vì transaction đã đóng.
- **Để lỗi Prisma lọt ra thành 500.** Map mã lỗi trong một exception filter: `P2002` (unique) thành 409, `P2025` (không tìm thấy bản ghi) thành 404, `P2034` (write conflict/deadlock) thì retry cả transaction.

## Câu hỏi phỏng vấn

**1. Bạn tích hợp Prisma vào NestJS thế nào? Vì sao chỉ nên có một instance?**

> Gợi ý: `PrismaService extends PrismaClient`, đăng ký trong `PrismaModule` global, `$connect()` ở `onModuleInit` để fail fast, `$disconnect()` ở `onModuleDestroy` kèm `app.enableShutdownHooks()`. Mỗi `PrismaClient` có một connection pool, nhiều instance thì tổng connection vượt `max_connections`. Prisma 7 cần driver adapter và cấu hình URL ở `prisma.config.ts`. Cách `$on('beforeExit')` cũ đã lỗi thời từ Prisma 5.

**2. Một use case cần ghi qua hai service trong cùng transaction. Có những cách nào?**

> Gợi ý: (1) Mở `$transaction`/`dataSource.transaction` ở service điều phối rồi truyền `tx`/`manager` xuống: rõ ràng nhưng chữ ký hàm bị "nhiễm" tham số DB. (2) `QueryRunner` khi cần tự điều khiển commit, savepoint, lock. (3) Giữ transaction trong `AsyncLocalStorage` bằng `nestjs-cls` + `@Transactional()`, service đọc `txHost.tx`. Tránh request-scoped provider vì scope lan ra cả cây. Cách nào cũng phải giữ transaction ngắn và không gọi I/O bên ngoài trong đó.

**3. `@Transactional()` của `nestjs-cls` hoạt động thế nào? Có rủi ro gì?**

> Gợi ý: Decorator bọc method, chạy nó trong `cls.run()`, mở transaction và lưu client của transaction vào store của `AsyncLocalStorage`. Mọi lời gọi `txHost.tx` trong cùng chuỗi async nhận client đó. Kết thúc bình thường thì commit, throw thì rollback. Propagation mặc định `Required` dùng lại transaction bên ngoài. Rủi ro: quên `await` (commit trước khi query xong), tính "ngầm" làm người đọc không thấy transaction bắt đầu ở đâu, và code chạy ngoài HTTP request (cron, queue consumer) không có sẵn các giá trị CLS khác như user hiện tại.

**4. Trong TypeORM, vì sao repository đã inject không nằm trong transaction?**

> Gợi ý: Repository inject qua `@InjectRepository` gắn với `DataSource`, mỗi lời gọi lấy một connection bất kỳ từ pool. Transaction chỉ tồn tại trên connection mà `dataSource.transaction` hoặc `QueryRunner` đang giữ. Bên trong phải dùng `manager` (hoặc `manager.getRepository(Contract)`, `manager.withRepository(customRepo)`). Đây là bug khó thấy vì code vẫn chạy, chỉ là không rollback.

**5. Bạn test tầng dữ liệu trong Nest thế nào?**

> Gợi ý: Logic nghiệp vụ thuần thì unit test với repository giả. Query, constraint, transaction thì cần integration test trên Postgres thật: Testcontainers (hoặc service Postgres trong CI), chạy migration thật bằng `migrate deploy`, dựng app bằng `Test.createTestingModule`. Cô lập dữ liệu bằng `TRUNCATE` giữa các test, hoặc mỗi worker test một database riêng để chạy song song. Không dùng SQLite thay Postgres vì hành vi khác nhau.

## Bài tập

1. Dựng `PrismaModule` như ví dụ. Tắt Postgres rồi chạy app để thấy fail fast. Bật lại, gửi SIGTERM và kiểm tra `onModuleDestroy` có được gọi không, khi có và khi không có `enableShutdownHooks()`.
2. Viết lại `ContractsService.sign()` theo cách truyền `tx` của `prisma.$transaction` (không dùng CLS). So sánh chữ ký hàm của `AuditService` ở hai cách.
3. Viết `PrismaExceptionFilter` map `P2002` thành 409 và `P2025` thành 404. Thêm helper retry cho `P2034` và thử bằng hai request song song ở mức `Serializable`.
4. Với TypeORM, cố tình dùng `this.contracts.save()` bên trong `dataSource.transaction()`, ném lỗi ở cuối callback, rồi quan sát dữ liệu nào bị rollback và dữ liệu nào không.

## Đọc thêm

- [NestJS: Prisma recipe](https://docs.nestjs.com/recipes/prisma)
- [NestJS: Database (TypeORM)](https://docs.nestjs.com/techniques/database)
- [Prisma: Transactions and batch queries](https://www.prisma.io/docs/orm/prisma-client/queries/transactions)
- [Prisma: Upgrade to Prisma ORM 7](https://www.prisma.io/docs/orm/more/upgrade-guides/upgrading-versions/upgrading-to-prisma-7)
- [nestjs-cls: Transactional plugin](https://papooch.github.io/nestjs-cls/plugins/available-plugins/transactional)
- [Testcontainers for Node.js: PostgreSQL](https://node.testcontainers.org/modules/postgresql/)
