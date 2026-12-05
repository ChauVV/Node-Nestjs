## Mục tiêu

- Hiểu NestJS giải quyết vấn đề gì so với Express hay Fastify thuần, và khi nào **không** cần nó.
- Dùng Nest CLI để tạo project, sinh code (`nest g`), chạy và build.
- Đọc hiểu cấu trúc một project mới và những gì xảy ra trong `main.ts` khi app khởi động.
- Hiểu decorator của TypeScript, `reflect-metadata`, và cách Nest đọc metadata để dựng route và DI.
- Chọn được giữa adapter Express và Fastify, và nắm lộ trình của khoá học.

## Khái niệm

### Vì sao cần NestJS

Express chỉ cho bạn router và middleware. Mọi thứ còn lại do bạn tự quyết: chia thư mục thế nào, nối các service với nhau ra sao, validate ở đâu, xử lý lỗi chỗ nào. Với app nhỏ thì đó là tự do. Với team 10 người và 50 module thì mỗi module một kiểu, và người mới phải đọc code rất lâu mới biết "ở đây người ta làm thế nào". NestJS là framework **có chính kiến** (opinionated), lấy cảm hứng từ Angular: module, DI container, decorator, và một request lifecycle có thứ tự rõ ràng. Bên dưới, HTTP vẫn do Express (mặc định) hoặc Fastify xử lý.

| Tiêu chí | Express / Fastify thuần | NestJS |
|---|---|---|
| Cấu trúc | Tự quyết, mỗi project một kiểu | Module, controller, provider thống nhất |
| Nối dependency | `import` trực tiếp, hoặc tự viết container | DI container, thay implementation không sửa code gọi |
| Auth, validation, logging | Tự ghép middleware | Guard, pipe, interceptor, filter với thứ tự cố định |
| Test | Mock module (`vi.mock`) | Thay provider trong testing module |
| Ngoài HTTP | Mỗi thứ một thư viện | Cùng mô hình cho WebSocket, microservice, GraphQL, cron |
| Chi phí | Ít khái niệm, nhẹ | Nhiều khái niệm, nhiều boilerplate, khởi động chậm hơn một chút |

Không nên dùng Nest cho mọi thứ. Một Lambda vài chục dòng, một script, một proxy ba endpoint thì Express, Fastify hoặc `node:http` là đủ. Nest đáng giá khi codebase lớn dần, nhiều người cùng sửa, và bạn cần một "cách làm chung" được framework ép buộc.

### Nest CLI

```bash
npm i -g @nestjs/cli               # hoặc dùng: npx @nestjs/cli <lệnh>
nest new contracts-api             # hỏi package manager và module system
nest new contracts-api --type cjs --package-manager pnpm --skip-git
nest g resource contracts          # module + controller + service + DTO + entity + spec
nest g module billing              # viết tắt: nest g mo billing
nest g service billing --no-spec   # không sinh file test
nest g guard auth/roles --dry-run  # chỉ in ra file sẽ tạo, không ghi gì
nest start --watch                 # = npm run start:dev
nest build                         # biên dịch ra dist/ (tsc, hoặc --builder swc)
nest info                          # phiên bản Nest, Node, OS: dán vào khi báo lỗi
```

Từ Nest 12, `nest new` mặc định tạo project **ESM** test bằng **Vitest**; `--type cjs` tạo project CommonJS test bằng Jest (giống Nest 11 trở về trước). Với ESM, import tương đối phải có đuôi `.js` (xem bài CommonJS và ES Modules). Lệnh `nest g` còn tự thêm class mới vào `controllers`/`providers`/`imports` của module gần nhất, trừ khi bạn truyền `--skip-import`.

### Cấu trúc project

```text
contracts-api/
  nest-cli.json         cấu hình CLI: sourceRoot, builder, plugin (ví dụ Swagger)
  tsconfig.json         experimentalDecorators + emitDecoratorMetadata
  tsconfig.build.json   loại file test khỏi bản build
  vitest.config.ts      (project CJS: cấu hình Jest nằm trong package.json)
  src/
    main.ts             điểm vào: tạo app, cấu hình global, listen
    app.module.ts       root module
    app.controller.ts
    app.service.ts
    app.controller.spec.ts
  test/
    app.e2e-spec.ts     test e2e bằng supertest
```

Quy ước của cộng đồng: mỗi tính năng một thư mục (`src/contracts/`) chứa module, controller, service, `dto/`. Tên file kebab-case kèm hậu tố `.module.ts`, `.controller.ts`, `.service.ts`, `.dto.ts`. Hậu tố không chỉ để đẹp: plugin của Swagger dựa vào nó để tìm DTO (xem bài Tài liệu API với OpenAPI (Swagger)).

### main.ts và quá trình bootstrap

1. `NestFactory.create(AppModule)` quét từ root module: đọc metadata của `@Module()`, dựng đồ thị module và provider.
2. Vẫn trong `create()`, Nest tạo instance cho mọi provider theo thứ tự phụ thuộc, và `await` các factory async (ví dụ kết nối DB).
3. `app.listen()` gọi `app.init()`: gắn middleware, đọc metadata của controller để đăng ký route lên Express/Fastify, rồi gọi hook `onModuleInit` và `onApplicationBootstrap`.
4. Cuối cùng mới mở cổng. Lỗi ở bất kỳ bước nào ở trên làm app dừng **trước khi** nhận request đầu tiên, đúng tinh thần "fail fast".

### Decorator và reflect-metadata

Decorator là một hàm được gọi **một lần, lúc class được định nghĩa** (khi file module được nạp), không phải mỗi request. Nest dùng decorator kiểu cũ của TypeScript (`experimentalDecorators`), không dùng decorator chuẩn TC39 có từ TypeScript 5.0, vì chuẩn mới không có parameter decorator (`@Body()`, `@Inject()`) và không sinh metadata về kiểu.

| Loại | Ví dụ | Hàm decorator nhận gì |
|---|---|---|
| Class | `@Controller('contracts')`, `@Module({...})`, `@Injectable()` | Constructor của class |
| Method | `@Get(':id')`, `@HttpCode(204)` | Prototype, tên method, property descriptor |
| Parameter | `@Param('id')`, `@Body()`, `@Inject(TOKEN)` | Prototype (hoặc constructor), tên method, vị trí tham số |
| Property | `@ApiProperty()` của Swagger, `@IsString()` của class-validator | Prototype, tên property |

Thư viện `reflect-metadata` thêm các hàm `Reflect.defineMetadata` / `Reflect.getMetadata`: một kho key-value ẩn gắn vào object. Decorator của Nest **chỉ ghi metadata**, không làm gì khác. `@Controller('contracts')` ghi `path = 'contracts'` lên class; `@Get(':id')` ghi `path = ':id'` và `method = GET` lên function của method. Lúc bootstrap, scanner và router explorer của Nest **đọc lại** các metadata đó để dựng route và đồ thị DI.

Bật `emitDecoratorMetadata` thì TypeScript tự ghi thêm `design:paramtypes` (kiểu tham số constructor hoặc method), `design:type` và `design:returntype`. Nhưng TypeScript chỉ ghi cho khai báo **có ít nhất một decorator**. Đó là lý do một service có dependency phải có `@Injectable()`: không có decorator thì không có `design:paramtypes`, và Nest không biết phải inject gì. `@nestjs/core` đã tự `import 'reflect-metadata'`, nên `main.ts` không cần import lại.

### Express hay Fastify

| | Express (`@nestjs/platform-express`) | Fastify (`@nestjs/platform-fastify`) |
|---|---|---|
| Mặc định | Có sẵn khi `nest new` | Cài thêm |
| Hiệu năng | Đủ cho đa số app | Throughput cao hơn, overhead mỗi request thấp hơn |
| Hệ sinh thái | Middleware Express rất lớn | Plugin `@fastify/*`, middleware Express không chạy trực tiếp |
| Upload file | `FileInterceptor` (multer) có sẵn | Cần `@fastify/multipart` |
| `@Req()` / `@Res()` | Object của Express | Object của Fastify, API khác hẳn |

Code chỉ dùng abstraction của Nest (decorator, giá trị trả về, exception) chạy được trên cả hai. Dùng `@Req()`/`@Res()` hoặc middleware riêng của Express là tự trói mình vào một platform. Trong thực tế, nút cổ chai thường là database chứ không phải framework HTTP, nên đừng đổi sang Fastify chỉ vì benchmark.

### Lộ trình khoá học

| Cấp | Nội dung |
|---|---|
| Cơ bản | CLI và decorator (bài này), module và DI, controller chuyên sâu, request lifecycle, validation, cấu hình |
| Trung cấp | Database (Prisma, TypeORM, transaction), authentication và phân quyền, dynamic module và custom decorator, tài liệu OpenAPI |
| Nâng cao | WebSocket, queue và cron, microservice, GraphQL, kiến trúc ứng dụng lớn |

Khoá này giả định bạn đã nắm phần Junior của khoá Node.js (module, async, HTTP server thuần), vì Nest được xây trên đúng những thứ đó. Khoá Dự án thực tế sẽ ghép tất cả lại thành hệ thống hoàn chỉnh.

## Ví dụ

Tạo project và sinh một resource:

```bash
nest new contracts-api --package-manager npm
cd contracts-api
nest g resource contracts --no-spec
# ? What transport layer do you use? REST API
# ? Would you like to generate CRUD entry points? Yes
# CREATE src/contracts/contracts.controller.ts
# CREATE src/contracts/contracts.module.ts
# CREATE src/contracts/contracts.service.ts
# CREATE src/contracts/dto/create-contract.dto.ts
# CREATE src/contracts/dto/update-contract.dto.ts
# CREATE src/contracts/entities/contract.entity.ts
# UPDATE src/app.module.ts
npm run start:dev
curl localhost:3000/contracts   # "This action returns all contracts"
```

Một `main.ts` thực tế hơn bản mặc định:

```ts
// src/main.ts
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, { cors: { origin: ['http://localhost:5173'] } });
app.enableShutdownHooks(); // SIGTERM → onModuleDestroy, đóng connection gọn gàng
app.setGlobalPrefix('api'); // mọi route thành /api/... (xem bài Controller chuyên sâu)
await app.listen(process.env.PORT ?? 3000);
new Logger('Bootstrap').log(`Đang chạy tại ${await app.getUrl()}`);
```

Cùng app đó chạy trên Fastify. Module, controller và service không đổi dòng nào:

```ts
// src/main.ts (bản Fastify, sau khi npm i @nestjs/platform-fastify)
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
// Fastify mặc định chỉ nghe 127.0.0.1: trong Docker phải chỉ rõ 0.0.0.0
await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
```

Để thấy decorator "chỉ ghi metadata", hãy tự viết một framework tí hon theo đúng cách Nest làm:

```ts
// src/playground/mini-nest.ts (chạy: npx tsx src/playground/mini-nest.ts)
import 'reflect-metadata';
import { createServer } from 'node:http';

const ROUTES = Symbol('routes');
type RouteDef = { path: string; handler: string | symbol };

// Decorator factory: chỉ GHI metadata lên class, không đăng ký route nào cả
function Get(path: string): MethodDecorator {
  return (target, handler) => {
    const routes: RouteDef[] = Reflect.getMetadata(ROUTES, target.constructor) ?? [];
    Reflect.defineMetadata(ROUTES, [...routes, { path, handler }], target.constructor);
    console.log(`[decorator] @Get('${path}') trên ${String(handler)}`);
  };
}

class HealthController {
  @Get('/health')
  check() {
    return { status: 'ok', uptime: process.uptime() };
  }
}

// "Framework": lúc khởi động mới ĐỌC metadata để dựng bảng route
function bootstrap(controllers: (new () => object)[]) {
  const table = new Map<string, () => unknown>();
  for (const Ctrl of controllers) {
    const instance = new Ctrl() as Record<string | symbol, () => unknown>;
    const routes: RouteDef[] = Reflect.getMetadata(ROUTES, Ctrl) ?? [];
    for (const { path, handler } of routes) table.set(path, () => instance[handler]());
  }
  console.log('[bootstrap] routes:', [...table.keys()]);
  createServer((req, res) => {
    const handle = table.get(req.url ?? '');
    res.writeHead(handle ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(handle ? handle() : { message: 'Not Found' }));
  }).listen(3000);
}

console.log('[main] bắt đầu bootstrap');
bootstrap([HealthController]);
// [decorator] @Get('/health') trên check   ← in ra TRƯỚC, lúc class được định nghĩa
// [main] bắt đầu bootstrap
// [bootstrap] routes: [ '/health' ]
```

Nest làm y hệt, chỉ là với nhiều loại metadata hơn. Test sau đọc trực tiếp metadata mà `@Controller`, `@Get` và TypeScript đã ghi lên controller sinh ra ở trên:

```ts
// src/contracts/contracts.metadata.spec.ts
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ContractsController } from './contracts.controller.js';
import { ContractsService } from './contracts.service.js';

it('decorator chỉ ghi metadata, Nest đọc lại lúc bootstrap', () => {
  expect(Reflect.getMetadata(PATH_METADATA, ContractsController)).toBe('contracts');

  const findOne = ContractsController.prototype.findOne; // metadata của route nằm trên function
  expect(Reflect.getMetadata(PATH_METADATA, findOne)).toBe(':id');
  expect(Reflect.getMetadata(METHOD_METADATA, findOne)).toBe(RequestMethod.GET);

  // emitDecoratorMetadata: TypeScript ghi kiểu tham số constructor, DI dựa vào đây
  expect(Reflect.getMetadata('design:paramtypes', ContractsController)).toEqual([ContractsService]);
});
```

## Lỗi thường gặp

- **Tắt `emitDecoratorMetadata` hoặc `experimentalDecorators`** trong `tsconfig.json`. App vẫn biên dịch, nhưng DI không còn thông tin kiểu và mọi dependency là `undefined`.
- **Chạy app Nest bằng `tsx` hay một bundler dùng esbuild.** esbuild không sinh `design:paramtypes`, nên service được inject thành `undefined`. Ví dụ `mini-nest.ts` ở trên chạy được bằng `tsx` chỉ vì nó không cần metadata kiểu. App thật hãy chạy qua `nest start` (tsc hoặc SWC).
- **Quên `@Injectable()` cho class có dependency.** Không có decorator nào thì TypeScript không ghi `design:paramtypes`, và lỗi chỉ lộ ra lúc runtime.
- **Thiếu đuôi `.js` trong import tương đối** ở project ESM, gây `ERR_MODULE_NOT_FOUND` sau khi build, dù editor không báo lỗi.
- **Fastify trong container chỉ nghe `127.0.0.1`**, nên từ ngoài container gọi không tới. Truyền `'0.0.0.0'` vào `listen()`.
- **Viết logic trong decorator và mong nó chạy mỗi request.** Decorator chạy đúng một lần lúc định nghĩa class. Logic theo request thuộc về guard, interceptor hoặc pipe (xem bài Request lifecycle: middleware, guard, interceptor, pipe, filter).
- **Dùng `@Req()`/`@Res()` của Express khắp nơi** rồi phát hiện không đổi sang Fastify được, và test cũng khó viết hơn.

## Câu hỏi phỏng vấn

**1. NestJS khác Express thế nào? Khi nào bạn chọn Nest, khi nào không?**

> Gợi ý: Express là thư viện HTTP tối giản (router + middleware), không ép kiến trúc. Nest là framework chạy trên Express hoặc Fastify, thêm module, DI container, decorator, request lifecycle (guard, pipe, interceptor, filter), và cùng một mô hình cho HTTP, WebSocket, microservice, GraphQL. Chọn Nest cho codebase lớn, nhiều người, sống lâu, cần test và thay implementation dễ. Không chọn cho service rất nhỏ, function serverless cần cold start thấp, hoặc team không muốn class và decorator.

**2. Decorator trong TypeScript chạy khi nào? Nest dùng chúng ra sao?**

> Gợi ý: Decorator là hàm được gọi một lần lúc class được định nghĩa, khi module được nạp. Thứ tự: parameter decorator, rồi method/property decorator (nhiều decorator trên cùng một chỗ thì áp dụng từ dưới lên), cuối cùng là class decorator. Decorator của Nest chỉ ghi metadata qua `Reflect.defineMetadata`. Lúc bootstrap, Nest quét module, đọc metadata để dựng đồ thị DI và đăng ký route. Logic theo request không nằm trong decorator.

**3. `reflect-metadata` và `emitDecoratorMetadata` để làm gì? Vì sao class thiếu `@Injectable()` có thể không được inject dependency?**

> Gợi ý: `reflect-metadata` cung cấp kho metadata gắn vào object. `emitDecoratorMetadata` khiến TypeScript ghi `design:paramtypes` (kiểu tham số constructor), `design:type`, `design:returntype` cho các khai báo có decorator. Nest đọc `design:paramtypes` để biết constructor cần token nào. Không có decorator nào trên class thì TypeScript không ghi metadata đó, nên Nest không biết cần inject gì. Kiểu chỉ có ở compile time (interface, `import type`) cũng biến thành `Object` trong metadata.

**4. Vì sao Nest vẫn dùng `experimentalDecorators` mà không dùng decorator chuẩn TC39?**

> Gợi ý: Decorator chuẩn (TypeScript 5.0+) không hỗ trợ parameter decorator, mà Nest cần chúng cho `@Body()`, `@Param()`, `@Inject()`. Chuẩn mới cũng không có cơ chế `emitDecoratorMetadata`, nên DI dựa trên kiểu không hoạt động. Vì vậy `tsconfig` của project Nest luôn bật `experimentalDecorators` và `emitDecoratorMetadata`.

**5. Mô tả những gì xảy ra từ `NestFactory.create()` đến khi app nhận request đầu tiên.**

> Gợi ý: `create()` quét module từ root (đọc `imports`, `providers`, `controllers`, `exports`), kiểm tra encapsulation, tạo instance provider theo thứ tự topo và chờ factory async. `listen()` gọi `init()`: đăng ký body parser và middleware, đọc metadata controller để đăng ký route lên adapter, gọi `onModuleInit`, rồi `onApplicationBootstrap`, cuối cùng mở cổng. Lỗi DI hay lỗi trong factory làm app dừng trước khi nhận request.

**6. Có nên chuyển sang Fastify để tăng hiệu năng?**

> Gợi ý: Fastify nhanh hơn ở overhead mỗi request, nhưng với đa số API, thời gian nằm ở DB và dịch vụ ngoài. Đổi adapter có chi phí: middleware Express không dùng trực tiếp được, upload file cần `@fastify/multipart`, code dùng `@Req()`/`@Res()` phải sửa. Hãy đo (profile, load test) trước. Nếu code chỉ dùng abstraction của Nest thì việc đổi khá rẻ, nên giữ code độc lập với platform ngay từ đầu.

## Bài tập

1. Tạo project bằng `nest new`, rồi `nest g resource contracts`. Đọc từng file được sinh ra và giải thích vì sao `app.module.ts` bị sửa.
2. Thêm decorator `@Post(path)` vào `mini-nest.ts` (route key gồm method và path), và đọc body JSON bằng `node:stream/consumers`.
3. Viết một decorator log thứ tự áp dụng: gắn nó lên class, hai lần lên method, một lần lên tham số. Dự đoán thứ tự in ra trước khi chạy.
4. Tắt `emitDecoratorMetadata`, chạy lại app có `ContractsController` inject `ContractsService`, rồi gọi một route. Ghi lại lỗi và giải thích nguyên nhân.
5. Chuyển app sang Fastify. Liệt kê những chỗ phải sửa, nếu có.

## Đọc thêm

- [NestJS: First steps](https://docs.nestjs.com/first-steps)
- [NestJS: CLI overview](https://docs.nestjs.com/cli/overview)
- [NestJS: CLI usages](https://docs.nestjs.com/cli/usages)
- [NestJS: Performance (Fastify)](https://docs.nestjs.com/techniques/performance)
- [TypeScript: Decorators](https://www.typescriptlang.org/docs/handbook/decorators.html)
- [reflect-metadata](https://github.com/rbuckton/reflect-metadata)
