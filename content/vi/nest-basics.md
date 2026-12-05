## Mục tiêu

- Hiểu ba khối cơ bản của NestJS: **module**, **controller**, **provider**, và vai trò của từng khối.
- Giải thích được Dependency Injection (DI) trong Nest: token là gì, Nest tìm dependency như thế nào.
- Dùng custom provider: `useClass`, `useValue`, `useFactory`, `useExisting`.
- Hiểu tính đóng gói (encapsulation) của module và các provider scope (singleton, request, transient).
- Tận dụng DI để viết test dễ dàng bằng cách thay provider thật bằng bản giả.

## Khái niệm

**NestJS** là framework chạy trên Express (mặc định) hoặc Fastify. Nest không thay thế HTTP layer, mà thêm một **kiến trúc**: chia code thành module, dùng decorator để khai báo route, và một **DI container** để nối các thành phần lại với nhau. Nếu bạn quen React: DI giống `Context` ở chỗ thành phần con không tự tạo dependency mà "nhận" từ bên ngoài. Khác ở chỗ Nest resolve dependency **theo kiểu (type)**, một lần lúc khởi động, và mặc định mỗi provider chỉ có **một instance**.

| Khối | Decorator | Vai trò |
|---|---|---|
| **Module** | `@Module()` | Gom controller và provider của một tính năng. Khai báo module nào được import, provider nào được export. |
| **Controller** | `@Controller()` | Nhận request, đọc tham số, gọi service, trả response. Nên **mỏng**. |
| **Provider** | `@Injectable()` | Bất kỳ thứ gì được inject: service, repository, client, config, factory... Chứa business logic. |

### DI hoạt động thế nào

1. Bạn khai báo `constructor(private readonly storage: DocumentStorage) {}`.
2. Với `emitDecoratorMetadata`, TypeScript ghi lại kiểu của tham số constructor vào metadata (`design:paramtypes`).
3. Lúc bootstrap, Nest đọc metadata, thấy cần token `DocumentStorage`, tìm provider đã đăng ký với token đó **trong phạm vi module hiện tại**, tạo instance (đệ quy cho dependency của nó), rồi truyền vào.

**Token** là "chìa khoá" để tìm provider. Thường là chính class. Có thể là string hoặc `Symbol`, khi đó phải dùng `@Inject(TOKEN)`. **Interface không dùng làm token được**, vì interface bị xoá khi biên dịch sang JS. Muốn "inject theo hợp đồng", hãy dùng **abstract class** (vẫn tồn tại lúc runtime) hoặc token string/symbol.

### Encapsulation của module

Provider mặc định là **private** trong module của nó. Muốn module khác dùng:

1. Module A thêm provider vào `exports`.
2. Module B thêm module A vào `imports`.

`@Global()` làm module có hiệu lực ở mọi nơi mà không cần import. Chỉ nên dùng cho hạ tầng dùng chung (config, database, logger), vì nó che giấu quan hệ phụ thuộc.

### Custom provider

| Cú pháp | Khi nào dùng |
|---|---|
| `{ provide: X, useClass: Y }` | Thay implementation, ví dụ `DocumentStorage` → `LocalDiskStorage` hay `S3Storage` tuỳ môi trường. |
| `{ provide: X, useValue: v }` | Hằng số, object cấu hình, mock trong test. |
| `{ provide: X, useFactory: (a, b) => ..., inject: [A, B] }` | Tạo instance cần logic hoặc dependency khác. Factory được phép là `async`, ví dụ kết nối DB trước khi app nhận request. |
| `{ provide: X, useExisting: Y }` | Alias: token X trỏ tới **cùng instance** của Y. |

### Provider scope

| Scope | Hành vi |
|---|---|
| `DEFAULT` | Singleton cho cả app. Lựa chọn đúng trong hầu hết trường hợp. |
| `REQUEST` | Một instance mới cho mỗi request. Có thể inject `REQUEST` từ `@nestjs/core`. |
| `TRANSIENT` | Mỗi nơi inject nhận một instance riêng. |

Scope **lan ngược lên trên**: controller inject một provider `REQUEST`-scoped cũng trở thành request-scoped, kéo theo mọi thứ phụ thuộc nó. Với mỗi request, Nest phải tạo lại cả chuỗi object, nên tốn hiệu năng. Muốn có "ngữ cảnh request" (user hiện tại, request id) mà không cần request scope, dùng `AsyncLocalStorage` (thư viện `nestjs-cls` bọc sẵn).

## Ví dụ

Cấu trúc module "hợp đồng". Dự án này dùng ESM (`"module": "nodenext"`), nên import tương đối phải có đuôi `.js`.

```text
src/
  app.module.ts
  main.ts
  config.ts
  storage/document-storage.ts
  contracts/
    contracts.module.ts
    contracts.controller.ts
    contracts.service.ts
```

```ts
// src/config.ts
export const APP_CONFIG = Symbol('APP_CONFIG');
export interface AppConfig {
  uploadDir: string;
}
```

```ts
// src/storage/document-storage.ts
import { Inject, Injectable } from '@nestjs/common';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../config.js';

// Abstract class: vừa là "interface" cho code, vừa là token lúc runtime
export abstract class DocumentStorage {
  abstract save(key: string, data: Buffer): Promise<string>;
}

@Injectable()
export class LocalDiskStorage extends DocumentStorage {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  async save(key: string, data: Buffer) {
    await mkdir(this.config.uploadDir, { recursive: true });
    const path = join(this.config.uploadDir, key);
    await writeFile(path, data);
    return path;
  }
}
```

```ts
// src/contracts/contracts.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { DocumentStorage } from '../storage/document-storage.js';

export interface Contract {
  id: number;
  title: string;
  fileUrl: string;
}

@Injectable()
export class ContractsService {
  private readonly contracts = new Map<number, Contract>(); // tạm thay cho DB
  private nextId = 1;

  constructor(private readonly storage: DocumentStorage) {} // inject theo abstract class

  async create(title: string, content: string): Promise<Contract> {
    const id = this.nextId++;
    const fileUrl = await this.storage.save(`contract-${id}.txt`, Buffer.from(content));
    const contract = { id, title, fileUrl };
    this.contracts.set(id, contract);
    return contract;
  }

  findOne(id: number): Contract {
    const contract = this.contracts.get(id);
    if (!contract) throw new NotFoundException(`Không tìm thấy hợp đồng ${id}`);
    return contract;
  }
}
```

```ts
// src/contracts/contracts.controller.ts
import { Body, Controller, Get, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ContractsService } from './contracts.service.js'; // KHÔNG dùng `import type` ở đây

@Controller('contracts')
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Post() // POST /contracts → mặc định trả 201
  create(@Body() body: { title: string; content: string }) {
    // body chưa được validate, xem bài Validation để dùng DTO
    return this.contracts.create(body.title, body.content);
  }

  @Get(':id') // GET /contracts/42
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.contracts.findOne(id);
  }
}
```

```ts
// src/contracts/contracts.module.ts
import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DocumentStorage, LocalDiskStorage } from '../storage/document-storage.js';
import { ContractsController } from './contracts.controller.js';
import { ContractsService } from './contracts.service.js';

@Module({
  controllers: [ContractsController],
  providers: [
    ContractsService,
    { provide: DocumentStorage, useClass: LocalDiskStorage }, // đổi sang S3Storage mà không sửa service
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => ({ uploadDir: process.env.UPLOAD_DIR ?? './uploads' }),
    },
  ],
  exports: [ContractsService], // module khác import ContractsModule mới dùng được service này
})
export class ContractsModule {}
```

```ts
// src/app.module.ts
import { Module } from '@nestjs/common';
import { ContractsModule } from './contracts/contracts.module.js';

@Module({ imports: [ContractsModule] })
export class AppModule {}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
await app.listen(process.env.PORT ?? 3000);
```

Thử: `curl -H 'content-type: application/json' -d '{"title":"NDA","content":"..."}' localhost:3000/contracts`, rồi `curl localhost:3000/contracts/1`.

Lợi ích của DI thể hiện rõ nhất khi test: thay storage thật bằng bản giả, không cần đụng tới ổ đĩa.

```ts
// src/contracts/contracts.service.spec.ts
import { Test } from '@nestjs/testing';
import { DocumentStorage } from '../storage/document-storage.js';
import { ContractsModule } from './contracts.module.js';
import { ContractsService } from './contracts.service.js';

it('lưu file và trả về hợp đồng', async () => {
  const saved: string[] = [];
  const moduleRef = await Test.createTestingModule({ imports: [ContractsModule] })
    .overrideProvider(DocumentStorage)
    .useValue({ save: async (key: string) => (saved.push(key), `fake://${key}`) })
    .compile();

  const service = moduleRef.get(ContractsService);
  const c = await service.create('NDA', 'nội dung');

  expect(c.fileUrl).toBe('fake://contract-1.txt');
  expect(saved).toEqual(['contract-1.txt']);
});
```

## Lỗi thường gặp

- **`Nest can't resolve dependencies of the X (?)`**. Nguyên nhân thường gặp: quên thêm provider vào `providers`; provider nằm ở module khác mà module đó chưa `exports` hoặc chưa được `imports`; inject interface; hoặc vòng phụ thuộc giữa hai file.
- **`import type { ContractsService }`** cho class được inject. Type-only import bị xoá khi biên dịch, metadata chỉ còn `Object`, và Nest không biết inject gì. Class dùng để inject phải là import thường.
- **Lưu dữ liệu của request vào field của service singleton**, ví dụ `this.currentUser = user`. Hai request đồng thời sẽ ghi đè lên nhau. Truyền dữ liệu qua tham số, hoặc dùng `AsyncLocalStorage`.
- **Dùng `Scope.REQUEST` tràn lan.** Mọi thứ phụ thuộc nó cũng thành request-scoped, mỗi request phải tạo lại cả cây object.
- **Đưa business logic vào controller.** Controller chỉ nên chuyển đổi HTTP sang lời gọi service. Logic trong service mới tái sử dụng được (từ queue worker, CLI, gateway WebSocket) và test được mà không cần HTTP.
- **Lạm dụng `@Global()`** cho module nghiệp vụ, khiến không còn nhìn ra module nào phụ thuộc module nào.
- **Dùng `@Res()` của Express** rồi quên gửi response. Khi inject `@Res()`, Nest giao toàn quyền gửi response cho bạn, và interceptor không xử lý được giá trị trả về nữa. Nếu chỉ cần đặt header hoặc cookie, dùng `@Res({ passthrough: true })`.

## Câu hỏi phỏng vấn

**1. Dependency Injection là gì? NestJS resolve dependency như thế nào?**

> Gợi ý: DI là việc một class nhận dependency từ bên ngoài thay vì tự `new`. Lợi ích: giảm coupling, dễ thay implementation, dễ test. Trong Nest, TypeScript (với `emitDecoratorMetadata`) ghi kiểu tham số constructor vào metadata `design:paramtypes`. Lúc bootstrap, Nest dựng đồ thị phụ thuộc, tìm provider theo token trong phạm vi module (provider của chính module và provider được export từ module đã import), tạo instance theo thứ tự topo, mặc định là singleton. Token không phải class thì dùng `@Inject(TOKEN)`.

**2. Service ở module A muốn dùng ở module B thì làm gì? Khi nào dùng `@Global()`?**

> Gợi ý: A `exports` service, B `imports` module A. Đây là encapsulation có chủ đích, giúp nhìn thấy quan hệ phụ thuộc giữa các module. `@Global()` chỉ nên dùng cho hạ tầng dùng khắp nơi (config, DB, logger), và kể cả khi đó cũng nên cân nhắc, vì nó làm mất tính tường minh. Module chia sẻ thường là singleton: hai module cùng import A sẽ dùng chung một instance service.

**3. Phân biệt `useClass`, `useValue`, `useFactory`, `useExisting`. Cho ví dụ thực tế.**

> Gợi ý: `useClass` thay implementation, ví dụ lưu trữ local khi dev và S3 khi production. `useValue` cho hằng số, config, hoặc mock khi test. `useFactory` khi cần logic tạo hoặc khởi tạo async (kết nối DB, đọc secret từ vault), kèm `inject` để nhận provider khác. `useExisting` để tạo alias trỏ về cùng instance, ví dụ cho phép inject cùng logger qua hai token khác nhau. Kết hợp với abstract class làm token, service chỉ phụ thuộc vào "hợp đồng" chứ không phụ thuộc vào implementation.

**4. Nêu các provider scope. Khi nào dùng request scope, và cái giá phải trả là gì?**

> Gợi ý: DEFAULT (singleton), REQUEST (mỗi request một instance), TRANSIENT (mỗi nơi inject một instance). Request scope hữu ích cho multi-tenant (chọn DB theo tenant trong header) hoặc khi cần đọc `REQUEST`. Cái giá: scope lan ngược lên mọi thứ phụ thuộc, mỗi request phải tạo lại cả cây object, tăng latency và áp lực GC. Thay thế phổ biến: `AsyncLocalStorage`/`nestjs-cls` để giữ ngữ cảnh request trong khi provider vẫn là singleton, hoặc durable provider của Nest cho multi-tenant.

**5. Vì sao không inject được interface? Giải pháp là gì?**

> Gợi ý: Interface chỉ tồn tại lúc biên dịch. Sau khi sang JS, metadata của tham số chỉ còn `Object`, Nest không có gì để tra cứu. Giải pháp: dùng token string/`Symbol` với `@Inject(TOKEN)`, hoặc dùng abstract class làm token. Abstract class vẫn tồn tại lúc runtime và vẫn cho kiểm tra kiểu, nên không cần `@Inject`.

**6. Hai service phụ thuộc vòng vào nhau. Xử lý thế nào?**

> Gợi ý: Trước hết xem đó là dấu hiệu thiết kế chưa tốt: tách phần dùng chung ra service thứ ba, hoặc đảo chiều phụ thuộc bằng sự kiện (A emit, B lắng nghe). Nếu buộc phải giữ, dùng `forwardRef(() => B)` ở cả hai phía (`@Inject(forwardRef(() => B))` cho provider, `imports: [forwardRef(() => ModuleB)]` cho module). Lưu ý không được dựa vào thứ tự khởi tạo giữa hai service đó.

## Bài tập

1. Viết thêm `S3Storage` giả lập (chỉ log ra console), rồi chọn `useClass` theo `process.env.STORAGE`. Service không được sửa dòng nào.
2. Tạo `AuditModule` có `AuditService.log(event)`. Cho `ContractsService` gọi nó khi tạo hợp đồng. Thử quên `exports` hoặc quên `imports` để thấy thông báo lỗi, rồi sửa.
3. Tạo một provider bằng `useFactory` **async** giả lập kết nối DB (`await setTimeout(500)` từ `node:timers/promises`). Kiểm tra rằng app chỉ bắt đầu `listen` sau khi factory xong.
4. Đánh dấu một provider là `Scope.REQUEST`, log trong constructor của nó và của controller. Gửi 3 request và giải thích kết quả.

## Đọc thêm

- [NestJS: Modules](https://docs.nestjs.com/modules)
- [NestJS: Controllers](https://docs.nestjs.com/controllers)
- [NestJS: Providers](https://docs.nestjs.com/providers)
- [NestJS: Custom providers](https://docs.nestjs.com/fundamentals/custom-providers)
- [NestJS: Injection scopes](https://docs.nestjs.com/fundamentals/injection-scopes)
- [NestJS: Circular dependency](https://docs.nestjs.com/fundamentals/circular-dependency)
- [NestJS: Testing](https://docs.nestjs.com/fundamentals/testing)
