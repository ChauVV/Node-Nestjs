## Mục tiêu

- Chia ứng dụng Nest lớn thành feature module có ranh giới rõ ràng, theo kiểu modular monolith.
- So sánh layered architecture với hexagonal/clean architecture, và hiện thực "port" bằng injection token.
- Dùng `@nestjs/cqrs` (command, query, event, saga), và biết khi nào CQRS là thừa.
- Phát domain event đúng thời điểm, phân biệt event trong process với integration event.
- Tổ chức monorepo bằng Nest CLI hoặc Nx, và biết khi nào chuyển sang Fastify adapter.

## Khái niệm

Bài Scale và kiến trúc hệ thống đã bàn kiến trúc ở mức hệ thống: scale ngang, modular monolith hay microservices, outbox, CQRS ở mức dữ liệu. Bài này đi vào **bên trong một codebase Nest**: chia module, chia tầng, hướng phụ thuộc, và cách để code còn sửa được khi team lên 20 người và có 50 module.

### Feature module và ranh giới

- **Chia theo tính năng, không chia theo loại file.** `contracts/`, `billing/`, `notifications/`, mỗi thư mục có đủ controller, service, repository của nó. Thư mục `controllers/`, `services/` ở gốc làm một thay đổi nhỏ chạm vào khắp nơi.
- **Public API của module là `exports`** (và một file `index.ts` re-export những gì module khác được dùng). Module khác không import file nội bộ, không inject repository của module này.
- **Mỗi module sở hữu bảng của nó.** Không JOIN hay ghi vào bảng của module khác. Cần dữ liệu thì gọi service được export, hoặc giữ bản sao đọc được cập nhật qua event.
- **Giao tiếp giữa module**: gọi đồng bộ qua service được export (một "facade" nhỏ) khi cần kết quả ngay, phát event khi module kia chỉ cần phản ứng.
- **Ép ranh giới bằng công cụ**, không bằng lời nhắc trong code review: `dependency-cruiser`, `eslint-plugin-boundaries`, hoặc rule `enforce-module-boundaries` của Nx.

Một codebase làm đúng những điều trên là **modular monolith**: deploy một lần, chạy một process, nhưng đường cắt giữa các module đã có sẵn. Khi thật sự cần tách một module thành service riêng (bài Microservices: transport, message pattern, hybrid app), phần lớn công việc chỉ là thay lời gọi trong process bằng lời gọi qua mạng.

### Layered, hexagonal và clean architecture

Kiến trúc mặc định của Nest là **layered**: controller → service → repository/ORM. Đơn giản và đủ cho phần lớn module CRUD. Vấn đề xuất hiện khi business logic phức tạp: service phụ thuộc trực tiếp vào Prisma, SDK thanh toán, S3, nên khó test và khó thay hạ tầng.

**Hexagonal (ports and adapters)** và **clean architecture** đảo hướng phụ thuộc: domain ở trung tâm, không import gì từ framework hay ORM. Domain khai báo **port** (interface nó cần, ví dụ `ContractsRepository`, `SignatureProvider`), hạ tầng cung cấp **adapter** hiện thực port đó.

| Tầng | Chứa gì | Được phụ thuộc vào |
|---|---|---|
| Domain | Entity, value object, domain event, port (abstract class) | Không gì cả (TypeScript thuần) |
| Application | Use case: command/query handler, application service | Domain |
| Infrastructure | Adapter: repository Prisma/TypeORM, client HTTP, S3, queue | Domain, application, thư viện ngoài |
| Interface | Controller, DTO, resolver GraphQL, message handler | Application |

Trong Nest, **port chính là injection token**. Dùng abstract class làm token (như bài NestJS: module, controller, provider, DI) để vừa có kiểu vừa tồn tại lúc runtime, rồi nối adapter trong module: `{ provide: ContractsRepository, useClass: PrismaContractsRepository }`. Module là nơi duy nhất biết implementation nào được dùng.

Cái giá: nhiều file hơn, phải map giữa model ORM và entity domain, nhiều lớp gián tiếp. Đáng làm cho module có luật nghiệp vụ phức tạp (trạng thái hợp đồng, thanh toán). Với module CRUD đơn giản (danh mục, cài đặt), layered là đủ. Không bắt buộc cả app theo một kiểu.

### CQRS với `@nestjs/cqrs`

| Khái niệm | Vai trò | API |
|---|---|---|
| Command | Ý định thay đổi trạng thái, đúng một handler | `class SignContract extends Command<void>`, `@CommandHandler`, `commandBus.execute()` |
| Query | Đọc dữ liệu, không có side effect, đúng một handler | `class GetContract extends Query<ContractView>`, `@QueryHandler`, `queryBus.execute()` |
| Event | Việc đã xảy ra, không hoặc nhiều handler | `@EventsHandler`, `eventBus.publish()`, `AggregateRoot.apply()` + `commit()` |
| Saga | Nghe event, sinh command tiếp theo (luồng nhiều bước) | `@Saga()` trả `Observable` dùng `ofType()` |

`Command<T>`/`Query<T>` giúp `execute()` trả về đúng kiểu. Aggregate kế thừa `AggregateRoot`, gọi `apply(event)` để xếp hàng event, và event chỉ được phát khi gọi `commit()`. `EventPublisher.mergeObjectContext()` nối aggregate với `EventBus`.

CQRS trong Nest **không bắt buộc** hai database hay event sourcing. Lợi ích chính là tách đường ghi (qua domain, có kiểm tra luật) khỏi đường đọc (query thẳng, tối ưu cho màn hình). Khi nào là thừa: module CRUD mà mỗi command chỉ là một câu `UPDATE`. Lúc đó bus chỉ thêm một lớp gián tiếp, khó lần theo code (Ctrl+Click vào `execute()` không đưa bạn tới handler).

### Domain event

- **Event trong process** (`EventBus` của CQRS hoặc `@nestjs/event-emitter`): rẻ, chỉ sống trong bộ nhớ của một process, mất nếu process chết. Hợp để tách module trong monolith.
- **Integration event**: gửi ra ngoài (Kafka, RabbitMQ, queue) cho service khác. Phải đi qua **outbox** để không mất event khi crash (bài Scale và kiến trúc hệ thống).
- **Chỉ phát sau khi commit.** Phát event rồi transaction rollback thì handler đã gửi email cho một hợp đồng "chưa ký". Gọi `aggregate.commit()` sau khi lưu thành công.
- Handler của `EventBus` chạy bất đồng bộ, lỗi trong handler **không** quay về người gọi command, mà được log và đẩy vào `UnhandledExceptionBus`. Handler phải tự xử lý lỗi, và nên idempotent.

### Monorepo

- **Nest CLI monorepo mode**: `nest generate app worker` chuyển project sang cấu trúc `apps/` + `libs/`, `nest generate library` tạo thư viện dùng chung với alias như `@app/contracts`. Đơn giản, ít công cụ, hợp với vài app.
- **Nx**: đồ thị phụ thuộc, chỉ build/test phần bị ảnh hưởng (`nx affected`), cache, và rule ranh giới theo tag. Đáng dùng khi có nhiều app (API, worker, admin, frontend) và nhiều team.
- Kiểu phổ biến: một codebase với hai entrypoint, `api` nhận HTTP và `worker` xử lý queue/cron, dùng chung `libs/` domain và hạ tầng.

### Fastify adapter

Nest mặc định chạy trên Express. `@nestjs/platform-fastify` thay HTTP layer bằng Fastify, giảm overhead mỗi request đáng kể trong benchmark. Thực tế, nếu mỗi request tốn 30ms ở DB thì vài chục micro giây của framework không đáng kể. Chuyển khi profiling cho thấy framework là nút thắt. Cái giá: middleware Express (`helmet`, `multer`, `cookie-parser`) phải đổi sang plugin `@fastify/*`, code dùng `@Req()`/`@Res()` kiểu Express phải sửa, và Fastify mặc định chỉ nghe `127.0.0.1`, cần `'0.0.0.0'` khi chạy trong container.

## Ví dụ

Cấu trúc thư mục gợi ý cho một module có nghiệp vụ phức tạp, trong monorepo có hai app:

```text
apps/
  api/src/main.ts, app.module.ts        # HTTP, Fastify
  worker/src/main.ts, worker.module.ts  # queue consumer, cron
libs/
  contracts/src/
    index.ts                            # public API của module
    contracts.module.ts
    domain/          contract.ts, contract-signed.event.ts, contracts.repository.ts (port)
    application/     sign-contract.command.ts, get-contract.query.ts
    infrastructure/  prisma-contracts.repository.ts (adapter)
    interface/       contracts.controller.ts, dto/
  notifications/src/ ...                # chỉ nghe ContractSignedEvent, không import nội bộ contracts
  shared/src/        prisma/, config/, observability/
```

```ts
// libs/contracts/src/domain/contract.ts — không import Prisma, không import Nest ngoài AggregateRoot
import { AggregateRoot } from '@nestjs/cqrs';
import { DomainError } from '@app/shared'; // lỗi domain thuần, exception filter map sang 409

export class ContractSignedEvent {
  constructor(public readonly contractId: string, public readonly firmId: string, public readonly signedBy: string) {}
}

export class Contract extends AggregateRoot {
  constructor(
    public readonly id: string,
    public readonly firmId: string,
    private status: 'draft' | 'review' | 'signed',
    private signedAt: Date | null = null,
  ) {
    super();
  }

  sign(userId: string, now = new Date()) {
    if (this.status !== 'review') throw new DomainError('CONTRACT_NOT_SIGNABLE'); // luật nằm trong domain
    this.status = 'signed';
    this.signedAt = now;
    this.apply(new ContractSignedEvent(this.id, this.firmId, userId)); // xếp hàng, chưa phát
  }

  snapshot() {
    return { id: this.id, firmId: this.firmId, status: this.status, signedAt: this.signedAt };
  }
}

// libs/contracts/src/domain/contracts.repository.ts — port
export abstract class ContractsRepository {
  abstract findById(id: string, firmId: string): Promise<Contract | null>;
  abstract save(contract: Contract): Promise<void>;
}
```

```ts
// libs/contracts/src/infrastructure/prisma-contracts.repository.ts — adapter
@Injectable()
export class PrismaContractsRepository extends ContractsRepository {
  constructor(private readonly prisma: PrismaService) { super(); }

  async findById(id: string, firmId: string) {
    const row = await this.prisma.contract.findFirst({ where: { id, firmId } });
    return row && new Contract(row.id, row.firmId, row.status as 'draft' | 'review' | 'signed', row.signedAt);
  }

  async save(contract: Contract) {
    const { id, ...data } = contract.snapshot();
    await this.prisma.contract.update({ where: { id }, data });
  }
}
```

```ts
// libs/contracts/src/application/sign-contract.command.ts
import { NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, EventPublisher, type ICommandHandler } from '@nestjs/cqrs';
import { ContractsRepository } from '../domain/contracts.repository.js';

export class SignContractCommand extends Command<void> {
  constructor(public readonly contractId: string, public readonly firmId: string, public readonly userId: string) {
    super();
  }
}

@CommandHandler(SignContractCommand)
export class SignContractHandler implements ICommandHandler<SignContractCommand> {
  constructor(private readonly repo: ContractsRepository, private readonly publisher: EventPublisher) {}

  async execute({ contractId, firmId, userId }: SignContractCommand) {
    const found = await this.repo.findById(contractId, firmId);
    if (!found) throw new NotFoundException();
    const contract = this.publisher.mergeObjectContext(found); // nối aggregate với EventBus
    contract.sign(userId);
    await this.repo.save(contract);
    contract.commit(); // chỉ phát event SAU khi đã lưu thành công
  }
}

// libs/contracts/src/application/get-contract.query.ts — đường đọc: query thẳng, không qua domain
export class GetContractQuery extends Query<ContractView | null> {
  constructor(public readonly id: string, public readonly firmId: string) { super(); }
}

@QueryHandler(GetContractQuery)
export class GetContractHandler implements IQueryHandler<GetContractQuery> {
  constructor(private readonly prisma: PrismaService) {}
  execute({ id, firmId }: GetContractQuery) {
    return this.prisma.contract.findFirst({ where: { id, firmId }, select: { id: true, title: true, status: true } });
  }
}
```

```ts
// libs/notifications/src/contract-signed.handler.ts — module khác chỉ biết event
@EventsHandler(ContractSignedEvent)
export class NotifyOnContractSigned implements IEventHandler<ContractSignedEvent> {
  constructor(private readonly queue: NotificationsQueue) {}

  async handle(event: ContractSignedEvent) {
    try {
      await this.queue.enqueue('contract-signed-email', event, { jobId: `signed:${event.contractId}` }); // idempotent
    } catch (err) {
      Logger.error(`Không xếp được email cho ${event.contractId}`, (err as Error).stack); // lỗi không về tới command
    }
  }
}

// libs/contracts/src/application/contracts.saga.ts — luồng nhiều bước
@Injectable()
export class ContractsSaga {
  @Saga()
  signed = (events$: Observable<IEvent>): Observable<ICommand> =>
    events$.pipe(ofType(ContractSignedEvent), map((e) => new GenerateCertificateCommand(e.contractId)));
}
```

```ts
// libs/contracts/src/contracts.module.ts — nơi duy nhất biết adapter nào được dùng
@Module({ // CqrsModule.forRoot() chỉ cần import một lần ở AppModule
  controllers: [ContractsController],
  providers: [
    SignContractHandler, GetContractHandler, ContractsSaga,
    { provide: ContractsRepository, useClass: PrismaContractsRepository }, // port -> adapter
  ],
})
export class ContractsModule {}

// libs/contracts/src/interface/contracts.controller.ts
@Controller('contracts')
export class ContractsController {
  constructor(private readonly commands: CommandBus, private readonly queries: QueryBus) {}

  @Post(':id/sign')
  @HttpCode(204)
  sign(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.commands.execute(new SignContractCommand(id, user.firmId, user.id)); // kiểu trả về: Promise<void>
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.queries.execute(new GetContractQuery(id, user.firmId));
  }
}
```

`main.ts` của app API chạy trên Fastify, và các lệnh monorepo:

```ts
// apps/api/src/main.ts
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ trustProxy: true }));
app.enableShutdownHooks();
await app.listen(process.env.PORT ?? 3000, '0.0.0.0'); // Fastify mặc định chỉ nghe 127.0.0.1
```

```bash
nest generate app worker          # chuyển sang monorepo mode: apps/<tên-cũ>, apps/worker
nest generate library contracts   # libs/contracts, import qua alias @app/contracts
nest build worker                 # build riêng từng app
nest start api --watch
npx nx affected -t test           # (Nx) chỉ test những project bị ảnh hưởng bởi thay đổi
```

## Lỗi thường gặp

- **Chia thư mục theo loại file** (`controllers/`, `services/`, `entities/`), khiến mỗi tính năng nằm rải rác khắp project.
- **Module A inject repository hoặc JOIN bảng của module B.** Ranh giới chỉ còn trên giấy, và tách module sau này là viết lại.
- **Áp clean architecture + CQRS cho mọi module**, kể cả CRUD danh mục. Bốn file và hai lớp map cho một câu `UPDATE`.
- **Domain import Prisma, `@nestjs/common`, DTO.** Không test được domain mà không dựng Nest, và đổi ORM là sửa domain. (`AggregateRoot` của `@nestjs/cqrs` là một ngoại lệ có chủ đích, chấp nhận được nếu team thống nhất.)
- **Phát event trước khi commit**, hoặc gửi integration event thẳng lên broker không qua outbox.
- **Trông chờ lỗi trong event handler quay về controller.** Handler chạy bất đồng bộ, lỗi đi vào `UnhandledExceptionBus`.
- **Dùng `forwardRef` để vá vòng phụ thuộc giữa hai feature module.** Đó là dấu hiệu ranh giới sai: tách phần chung ra, hoặc đổi một chiều thành event.

## Câu hỏi phỏng vấn

**1. Bạn tổ chức một ứng dụng NestJS lớn thế nào?**

> Gợi ý: Modular monolith: feature module theo nghiệp vụ, mỗi module sở hữu dữ liệu, public API qua `exports`/`index.ts`, giao tiếp qua service export hoặc event, ranh giới được ép bằng lint (Nx tags, dependency-cruiser). Module có luật phức tạp thì dùng hexagonal (domain thuần, port là abstract class, adapter nối trong module). Module CRUD giữ layered. Hạ tầng dùng chung (Prisma, config, logger) ở `shared`. Nhiều entrypoint (api, worker) trong monorepo.

**2. Hexagonal architecture trong Nest hiện thực thế nào? Lợi ích và cái giá?**

> Gợi ý: Domain khai báo port bằng abstract class (vừa là kiểu vừa là token), infrastructure có adapter kế thừa port, module nối `{ provide: Port, useClass: Adapter }`. Lợi ích: domain test được không cần DB hay Nest, đổi hạ tầng (Prisma sang TypeORM, S3 sang GCS) không chạm domain, luật nghiệp vụ tập trung một chỗ. Cái giá: nhiều file, phải map model, khó với người mới, thừa cho CRUD.

**3. CQRS trong `@nestjs/cqrs` gồm những gì? Khi nào không nên dùng?**

> Gợi ý: Command (một handler, thay đổi state), Query (một handler, chỉ đọc), Event (nhiều handler), Saga (event sinh command). `Command<T>`/`Query<T>` cho kiểu trả về. `AggregateRoot.apply()` xếp event, `commit()` mới phát, `EventPublisher.mergeObjectContext()` nối aggregate với bus. Không cần cho CRUD đơn giản: bus thêm gián tiếp, khó lần code, event handler bất đồng bộ làm luồng lỗi phức tạp. CQRS không đồng nghĩa với event sourcing hay hai database.

**4. Domain event nên được phát lúc nào? Event trong process khác integration event ra sao?**

> Gợi ý: Sau khi transaction commit, để handler không phản ứng với thay đổi đã bị rollback. Event trong process (`EventBus`, `EventEmitter2`) rẻ nhưng mất khi process chết, hợp để tách module trong monolith. Integration event đi ra broker cho service khác, phải ghi vào outbox trong cùng transaction rồi relay gửi đi (at-least-once), consumer phải idempotent.

**5. Nest CLI monorepo hay Nx? Khi nào chuyển sang Fastify?**

> Gợi ý: Nest CLI monorepo đủ cho vài app Nest chia sẻ `libs/`, ít công cụ. Nx khi có nhiều app và ngôn ngữ (backend + frontend), cần `affected`, cache build, rule ranh giới theo tag. Fastify khi profiling cho thấy overhead framework đáng kể (endpoint rất nhẹ, throughput cao). Cái giá: đổi middleware sang plugin `@fastify/*`, sửa code dùng đối tượng Express, nghe `0.0.0.0` trong container.

## Bài tập

1. Vẽ (bằng `dependency-cruiser --output-type dot`) đồ thị phụ thuộc giữa các module trong project của bạn. Tìm một chỗ module này dùng file nội bộ của module khác và sửa bằng export hoặc event.
2. Viết lại `sign` của bài Database trong NestJS: Prisma, TypeORM và transaction theo hexagonal + CQRS như ví dụ. Viết unit test cho `Contract.sign()` và `SignContractHandler` với repository in-memory, không cần DB hay `Test.createTestingModule`.
3. Thêm `GenerateCertificateCommand` cho saga. Cho handler email ném lỗi và quan sát lỗi xuất hiện ở đâu. Subscribe `UnhandledExceptionBus` để log có cấu trúc.
4. Chuyển một app sang Fastify. Đo bằng `autocannon` trên endpoint `GET /health` và một endpoint có query DB, rồi so sánh mức chênh lệch.

## Đọc thêm

- [NestJS: CQRS](https://docs.nestjs.com/recipes/cqrs)
- [NestJS: Monorepo mode](https://docs.nestjs.com/cli/monorepo)
- [NestJS: Performance (Fastify)](https://docs.nestjs.com/techniques/performance)
- [Alistair Cockburn: Hexagonal architecture](https://alistair.cockburn.us/hexagonal-architecture/)
- [Martin Fowler: CQRS](https://martinfowler.com/bliki/CQRS.html)
- [Nx](https://nx.dev/)
