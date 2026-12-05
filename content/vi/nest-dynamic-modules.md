## Mục tiêu

- Phân biệt static module và dynamic module, nắm quy ước `register`, `forRoot`, `forFeature` và các bản `Async`.
- Dùng `ConfigurableModuleBuilder` để viết module cấu hình được mà không phải tự viết boilerplate.
- Viết custom decorator: param decorator, decorator gộp bằng `applyDecorators`, decorator metadata bằng `SetMetadata` và `Reflector.createDecorator`.
- Dùng `DiscoveryService` để tìm provider và method được đánh dấu bằng metadata, giống cách `@nestjs/schedule` hay `@nestjs/bullmq` hoạt động.
- Nắm thứ tự lifecycle hook và chọn đúng hook cho việc khởi tạo, quét metadata và dọn dẹp.

## Khái niệm

Từ đầu khoá tới giờ bạn đã **dùng** rất nhiều dynamic module: `ConfigModule.forRoot()`, `TypeOrmModule.forFeature()`, `JwtModule.registerAsync()`, `ClsModule.forRoot()`. Bài này nhìn từ phía **người viết** module: làm sao để một module nhận cấu hình từ bên ngoài, đăng ký provider theo cấu hình đó, và tự tìm các handler mà ứng dụng khai báo bằng decorator.

### Static module và dynamic module

Static module có metadata cố định trong `@Module()`. Dynamic module là một **static method trả về object `DynamicModule`**: `{ module, imports, providers, exports, global }`. Nest gộp object đó với metadata trong `@Module()` của class. Nhờ vậy cùng một module có thể được import nhiều lần với cấu hình khác nhau.

| Quy ước | Ý nghĩa | Ví dụ |
|---|---|---|
| `register()` | Cấu hình riêng cho module import nó. Mỗi nơi import có thể truyền config khác. | `HttpModule.register({ baseURL })` |
| `forRoot()` | Cấu hình một lần ở root, dùng chung cho cả app. | `TypeOrmModule.forRoot()`, `ConfigModule.forRoot()` |
| `forFeature()` | Dựa trên cấu hình của `forRoot`, thêm phần riêng cho module hiện tại. | `TypeOrmModule.forFeature([Contract])` |
| `xxxAsync()` | Như trên nhưng options đến từ `useFactory`/`useClass`/`useExisting` kèm `inject`, `imports`. | `JwtModule.registerAsync({ inject: [ConfigService], useFactory })` |

Bản `Async` là bắt buộc khi cấu hình phụ thuộc vào provider khác, ví dụ `ConfigService`. Bên trong, module đăng ký một provider options với `useFactory` và `inject`, nên Nest resolve `ConfigService` trước rồi mới gọi factory.

### `ConfigurableModuleBuilder`

Tự viết `forRoot` + `forRootAsync` + hỗ trợ `useFactory`/`useClass`/`useExisting` khá dài và dễ sai. `ConfigurableModuleBuilder<Options>()` sinh sẵn tất cả:

- `ConfigurableModuleClass`: class để module của bạn `extends`, có sẵn `register`/`registerAsync` (hoặc tên khác qua `setClassMethodName('forRoot')`).
- `MODULE_OPTIONS_TOKEN`: token để inject object options vào provider bên trong module.
- `OPTIONS_TYPE`, `ASYNC_OPTIONS_TYPE`: kiểu của tham số, dùng khi muốn override static method để thêm logic.
- `setExtras({ isGlobal: false }, transform)`: thêm option không thuộc options của module (ví dụ `isGlobal`) và dùng nó để sửa `DynamicModule` sinh ra.

### Global module

Dynamic module trả `global: true` (hoặc class có `@Global()`) thì provider được export của nó dùng được ở mọi module mà không cần import. Quy tắc từ bài NestJS: module, controller, provider, DI vẫn giữ nguyên: chỉ dùng cho hạ tầng dùng khắp nơi. Với thư viện, để người dùng tự chọn bằng option `isGlobal` là cách lịch sự nhất.

### Custom decorator

- **`createParamDecorator((data, ctx) => ...)`**: tạo decorator cho tham số handler, như `@CurrentUser()` hay `@Cookies('rt')`. `data` là đối số truyền vào decorator. Pipe vẫn chạy trên kết quả, nhưng `ValidationPipe` global chỉ validate custom decorator khi bật `validateCustomDecorators: true`.
- **`applyDecorators(...)`**: gộp nhiều decorator thành một, ví dụ `@AdminOnly()` = `@Roles(['admin'])` + `@UseGuards(RolesGuard)` + header. Giảm lặp và giữ quy ước nhất quán.
- **Decorator metadata**: gắn dữ liệu lên class hoặc method để guard, interceptor hay `DiscoveryService` đọc lại.

| | `SetMetadata(key, value)` | `Reflector.createDecorator<T>()` | `DiscoveryService.createDecorator<T>()` |
|---|---|---|---|
| Key | String bạn tự đặt, có thể trùng với thư viện khác | Tự sinh (uid) hoặc truyền `key` | Tự sinh (uid) |
| Kiểu khi đọc | Tự khai báo: `reflector.get<string[]>(KEY, ...)` | Suy ra từ decorator: `reflector.get(Roles, ...)` | Suy ra: `discovery.getMetadataByDecorator(Every, wrapper, method)` |
| Đặc biệt | Đơn giản, quen thuộc | Có option `transform` | Class gắn decorator được lọc nhanh bằng `getProviders({ metadataKey })` |

### `DiscoveryService`: tìm provider theo metadata

`@nestjs/schedule` biết method nào có `@Cron()`, `@nestjs/event-emitter` biết method nào có `@OnEvent()`, vì chúng **quét** container lúc khởi động. Bạn làm được điều tương tự với `DiscoveryModule`:

1. `discovery.getProviders()` trả về danh sách `InstanceWrapper` (provider kèm instance, module chứa nó, scope).
2. `MetadataScanner.getAllMethodNames(prototype)` liệt kê method của từng instance.
3. `discovery.getMetadataByDecorator(decorator, wrapper, methodName)` đọc metadata trên method.

Bỏ qua wrapper chưa có `instance` và provider không phải singleton (`!wrapper.isDependencyTreeStatic()`), vì request-scoped provider không có instance lúc khởi động.

### Lifecycle hook

| Hook | Khi nào được gọi |
|---|---|
| `onModuleInit()` | Khi dependency của module chứa provider đã được resolve. Module sâu hơn (được import) chạy trước. |
| `onApplicationBootstrap()` | Khi **mọi** module đã init xong, trước khi app bắt đầu nhận kết nối. Chỗ an toàn để quét `DiscoveryService`. |
| `onModuleDestroy()` | Khi nhận tín hiệu tắt (cần `app.enableShutdownHooks()`) hoặc khi gọi `app.close()`. |
| `beforeApplicationShutdown(signal)` | Sau khi mọi `onModuleDestroy()` xong, trước khi đóng các kết nối HTTP. |
| `onApplicationShutdown(signal)` | Sau khi kết nối đã đóng. Chỗ để đóng pool DB, flush log. |

Hook có thể `async`, Nest chờ nó xong mới đi tiếp. Request-scoped provider không được gọi lifecycle hook. Test với `Test.createTestingModule(...).compile()` chưa chạy hook nào cho đến khi gọi `app.init()`.

## Ví dụ

Một thư viện nhỏ `JobsModule`: provider của ứng dụng đánh dấu method bằng `@Every({ ms })`, module tự tìm và chạy định kỳ. Đây là phiên bản thu nhỏ của `@nestjs/schedule`.

```ts
// src/jobs/jobs.module-definition.ts
import { ConfigurableModuleBuilder } from '@nestjs/common';

export interface JobsModuleOptions {
  enabled: boolean; // bật trên worker, tắt trên các replica API
  defaultIntervalMs?: number;
}

export const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN: JOBS_OPTIONS } =
  new ConfigurableModuleBuilder<JobsModuleOptions>({ moduleName: 'Jobs' })
    .setClassMethodName('forRoot') // sinh forRoot() và forRootAsync()
    .setExtras({ isGlobal: false }, (definition, extras) => ({ ...definition, global: extras.isGlobal }))
    .build();
```

```ts
// src/jobs/every.decorator.ts
import { DiscoveryService } from '@nestjs/core';

export interface EveryOptions { ms?: number; name?: string }
export const Every = DiscoveryService.createDecorator<EveryOptions>();
```

```ts
// src/jobs/jobs.service.ts
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Every } from './every.decorator.js';
import { JOBS_OPTIONS, type JobsModuleOptions } from './jobs.module-definition.js';

interface Job { name: string; ms: number; run: () => Promise<unknown> }

@Injectable()
export class JobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private readonly jobs = new Map<string, Job>();
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    @Inject(JOBS_OPTIONS) private readonly options: JobsModuleOptions,
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
  ) {}

  onApplicationBootstrap() {
    // Mọi provider đã được tạo xong: giờ mới quét instance
    for (const wrapper of this.discovery.getProviders()) {
      const { instance } = wrapper;
      if (!instance || typeof instance !== 'object' || !wrapper.isDependencyTreeStatic()) continue;
      for (const method of this.scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
        const meta = this.discovery.getMetadataByDecorator(Every, wrapper, method);
        if (!meta) continue;
        const name = meta.name ?? `${instance.constructor.name}.${method}`;
        const ms = meta.ms ?? this.options.defaultIntervalMs ?? 60_000;
        this.jobs.set(name, { name, ms, run: () => instance[method]() });
      }
    }
    if (!this.options.enabled) return this.logger.log(`Tìm thấy ${this.jobs.size} job, đang tắt`);
    for (const job of this.jobs.values()) {
      this.timers.push(setInterval(() => void this.run(job.name), job.ms));
      this.logger.log(`Đăng ký ${job.name} mỗi ${job.ms}ms`);
    }
  }

  list() {
    return [...this.jobs.values()].map(({ name, ms }) => ({ name, ms }));
  }

  async run(name: string) {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`Không có job ${name}`);
    try {
      await job.run();
    } catch (err) {
      this.logger.error(`Job ${name} lỗi`, (err as Error).stack); // một job lỗi không làm chết timer
    }
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval); // không chạy job mới khi app đang tắt
  }
}
```

```ts
// src/jobs/jobs.module.ts
import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ConfigurableModuleClass } from './jobs.module-definition.js';
import { JobsService } from './jobs.service.js';

@Module({ imports: [DiscoveryModule], providers: [JobsService], exports: [JobsService] })
export class JobsModule extends ConfigurableModuleClass {}
```

Phía ứng dụng chỉ cần import một lần và đánh dấu method:

```ts
// src/app.module.ts (trích)
JobsModule.forRootAsync({
  isGlobal: true, // extras: JobsService inject được ở mọi module
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    enabled: config.get('JOBS_ENABLED') === 'true',
    defaultIntervalMs: 5 * 60_000,
  }),
}),

// src/contracts/contracts.maintenance.ts
@Injectable()
export class ContractsMaintenance {
  private readonly logger = new Logger(ContractsMaintenance.name);

  @Every({ ms: 60 * 60_000, name: 'contracts.expire-drafts' })
  async expireDrafts() {
    this.logger.log('Huỷ các bản nháp quá 90 ngày'); // thực tế: một câu UPDATE
  }

  @Every() // dùng defaultIntervalMs, tên tự sinh: ContractsMaintenance.remindSigners
  async remindSigners() {}
}
```

```text
[Nest] LOG [JobsService] Đăng ký contracts.expire-drafts mỗi 3600000ms
[Nest] LOG [JobsService] Đăng ký ContractsMaintenance.remindSigners mỗi 300000ms
[Nest] LOG [NestApplication] Nest application successfully started
```

Thêm vài custom decorator dùng hằng ngày:

```ts
// src/common/decorators.ts
import { applyDecorators, createParamDecorator, ExecutionContext, Header, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { Roles } from '../auth/auth.decorators.js';
import { RolesGuard } from '../auth/guards.js';

// @Cookies() trả mọi cookie, @Cookies('rt') trả một cookie (cần cookie-parser)
export const Cookies = createParamDecorator((name: string | undefined, ctx: ExecutionContext) => {
  const cookies: Record<string, string> = ctx.switchToHttp().getRequest<Request>().cookies ?? {};
  return name ? cookies[name] : cookies;
});

// Một decorator thay cho ba: role, guard (nếu RolesGuard chưa global) và chặn cache
export const AdminOnly = () =>
  applyDecorators(Roles(['admin']), UseGuards(RolesGuard), Header('Cache-Control', 'no-store'));

// Dùng: @AdminOnly() @Post('jobs/:name/run') run(@Param('name') name: string) { return this.jobs.run(name); }
```

## Lỗi thường gặp

- **Quét `DiscoveryService` trong `onModuleInit`.** Lúc đó provider ở các module khác có thể chưa được tạo, `instance` còn `undefined`. Quét ở `onApplicationBootstrap`.
- **Không bỏ qua request-scoped provider khi quét.** Chúng không có instance lúc khởi động, và gọi method trên prototype sẽ thiếu dependency.
- **Dùng `register()` không có bản `Async`** rồi đọc `process.env` trực tiếp trong module, bỏ qua `ConfigModule` và validation.
- **Đặt key `SetMetadata` quá chung** (`'roles'`, `'public'`) trong thư viện dùng chung. Hai thư viện cùng dùng một key sẽ đọc nhầm metadata của nhau. Dùng `Reflector.createDecorator` hoặc key có namespace.
- **Đánh dấu global mọi dynamic module "cho tiện"**, che mất quan hệ phụ thuộc.
- **Quên `app.enableShutdownHooks()`** rồi thắc mắc vì sao `onModuleDestroy`/`onApplicationShutdown` không chạy khi pod bị dừng.
- **Đặt logic nặng hoặc gọi mạng không có timeout trong `onModuleInit`.** App treo lúc khởi động, health check fail, orchestrator restart liên tục.

## Câu hỏi phỏng vấn

**1. Dynamic module là gì? `register`, `forRoot`, `forFeature` khác nhau thế nào?**

> Gợi ý: Static method trả về `DynamicModule` (`module`, `providers`, `exports`, `imports`, `global`) để module nhận cấu hình từ bên ngoài. `register` cấu hình riêng cho nơi import, `forRoot` cấu hình một lần dùng chung, `forFeature` thêm phần riêng (entity, queue) dựa trên cấu hình root. Bản `Async` nhận `useFactory`/`useClass`/`useExisting` kèm `inject` để lấy config từ provider khác như `ConfigService`.

**2. `ConfigurableModuleBuilder` giải quyết vấn đề gì?**

> Gợi ý: Sinh sẵn class có `register`/`registerAsync` (đổi tên được), token options (`MODULE_OPTIONS_TOKEN`), hỗ trợ đủ `useFactory`/`useClass`/`useExisting`, và kiểu `OPTIONS_TYPE`/`ASYNC_OPTIONS_TYPE`. `setExtras` thêm option như `isGlobal` để biến đổi `DynamicModule`. Muốn thêm logic thì override static method, gọi `super.forRoot(options)` rồi bổ sung provider.

**3. `@nestjs/schedule` tìm ra method có `@Cron()` bằng cách nào? Tự làm thì ra sao?**

> Gợi ý: Decorator chỉ gắn metadata lên method. Lúc bootstrap, một explorer dùng `DiscoveryService` lấy mọi provider, `MetadataScanner` duyệt method trên prototype, đọc metadata, rồi đăng ký handler với instance thật. Làm ở `onApplicationBootstrap` để mọi instance đã sẵn sàng, bỏ qua request-scoped provider, và dọn timer/subscription ở shutdown hook.

**4. `SetMetadata` khác `Reflector.createDecorator` thế nào?**

> Gợi ý: `SetMetadata` dùng key string tự đặt, đọc bằng `reflector.get<T>(KEY, target)` và phải tự khai báo kiểu, dễ trùng key. `Reflector.createDecorator<T>()` sinh key duy nhất, kiểu được suy ra khi đọc bằng `reflector.get(Decorator, target)`, có thêm `transform`. Cả hai đều đọc được bằng `getAllAndOverride`/`getAllAndMerge` trên handler và class.

**5. Kể thứ tự lifecycle hook trong Nest. Đóng connection DB ở hook nào?**

> Gợi ý: `onModuleInit` (từng module, module được import chạy trước) → `onApplicationBootstrap` → app nhận request. Khi tắt: `onModuleDestroy` → `beforeApplicationShutdown` → đóng kết nối HTTP → `onApplicationShutdown`. Đóng pool DB ở `onModuleDestroy` hoặc `onApplicationShutdown` (sau khi request đang chạy đã xong, xem bài Vòng đời process, graceful shutdown, health check). Hook tắt chỉ chạy khi có `enableShutdownHooks()` hoặc `app.close()`.

## Bài tập

1. Viết `JobsModule` như ví dụ. Thêm `JobsAdminController` (`GET /admin/jobs`, `POST /admin/jobs/:name/run`) dùng `@AdminOnly()`.
2. Thêm option `concurrency: 'skip' | 'queue'` cho `@Every()`: nếu lần chạy trước chưa xong thì bỏ qua lần này. Viết unit test bằng fake timer.
3. Override `forRoot` để khi `enabled: false` module không đăng ký timer nào và log cảnh báo nếu có job trùng tên.
4. Viết decorator `@Audit('contract.signed')` bằng `Reflector.createDecorator` và một interceptor global ghi audit log sau khi handler thành công.

## Đọc thêm

- [NestJS: Dynamic modules](https://docs.nestjs.com/fundamentals/dynamic-modules)
- [NestJS: Custom decorators](https://docs.nestjs.com/custom-decorators)
- [NestJS: Execution context, reflection and metadata](https://docs.nestjs.com/fundamentals/execution-context#reflection-and-metadata)
- [NestJS: Discovery service](https://docs.nestjs.com/fundamentals/discovery-service)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
