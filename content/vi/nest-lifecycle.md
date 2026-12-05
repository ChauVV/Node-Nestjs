## Mục tiêu

- Thuộc **chính xác** thứ tự một request đi qua middleware, guard, interceptor, pipe, controller, filter.
- Biết gắn từng thành phần ở các cấp: global, controller, route (và tham số, với pipe).
- Chọn đúng công cụ cho từng việc: xác thực, phân quyền, logging, chuyển đổi dữ liệu, xử lý lỗi.
- Phân biệt `app.useGlobalX()` với provider `APP_X`, và hiểu filter được chọn như thế nào khi có lỗi.

## Khái niệm

| Thành phần | Interface | Câu hỏi nó trả lời | Dùng cho |
|---|---|---|---|
| **Middleware** | `NestMiddleware` | "Làm gì với request thô?" | request id, CORS, helmet, cookie parser. Không biết handler nào sẽ chạy. |
| **Guard** | `CanActivate` | "Request này **có được phép** chạy không?" | Xác thực, phân quyền theo role, feature flag. Trả `false` thì Nest ném `ForbiddenException`. |
| **Interceptor** | `NestInterceptor` | "Bọc **trước và sau** handler thế nào?" | Logging, đo thời gian, timeout, cache, biến đổi response, chuyển đổi lỗi. |
| **Pipe** | `PipeTransform` | "Tham số đầu vào có **hợp lệ** không, cần chuyển đổi gì?" | Validation DTO, `ParseIntPipe`, chuẩn hoá mã hợp đồng. |
| **Exception filter** | `ExceptionFilter` | "Lỗi này trả về client **dưới dạng gì**?" | Chuẩn hoá format lỗi, log lỗi 5xx. |

Guard, interceptor và filter nhận `ExecutionContext` (filter nhận `ArgumentsHost`), nên biết **handler và class nào** đang xử lý request, và đọc được metadata do decorator gắn vào. Middleware thì không. Đây là lý do phân quyền nên đặt ở guard chứ không phải middleware.

### Thứ tự thực thi

```text
Request
 1. Middleware     global (app.use) → module (consumer.apply().forRoutes())
 2. Guard          global → controller → route
 3. Interceptor    global → controller → route          (phần "trước" handler)
 4. Pipe           global → controller → route → tham số
 5. Controller handler → service
 6. Interceptor    route → controller → global          (phần "sau", qua RxJS)
 7. Exception filter (chỉ khi có lỗi)   route → controller → global
Response
```

Những chi tiết interviewer hay hỏi:

- **Interceptor chạy trước pipe.** Pipe nằm **bên trong** `next.handle()` của interceptor. Vì thế lỗi validation ở pipe vẫn đi qua interceptor (thấy được bằng `catchError`), nhưng lỗi ở guard thì không, vì interceptor chưa chạy.
- **Interceptor như củ hành.** Interceptor global bọc ngoài cùng: chạy "trước" đầu tiên và chạy "sau" cuối cùng.
- **Pipe áp dụng cho từng tham số.** Mỗi tham số đi qua chuỗi pipe global → controller → route → pipe gắn trên chính tham số đó. Theo tài liệu Nest, khi handler có nhiều tham số, chúng được xử lý từ tham số cuối lên tham số đầu.
- **Filter là ngoại lệ duy nhất không đi từ global trước.** Nest tìm filter ở cấp thấp nhất (route) trước. Filter đầu tiên có `@Catch()` khớp với lỗi sẽ xử lý, và lỗi **không** được chuyển tiếp sang filter khác. Muốn tái sử dụng logic thì cho filter kế thừa nhau.
- Lỗi ném ra ở guard, interceptor, pipe, handler hay service đều tới exception filter. Nếu không có filter nào khớp, filter mặc định của Nest trả nội dung `getResponse()` của `HttpException` (ví dụ `{ message, error, statusCode }`), và `500 Internal server error` cho mọi lỗi khác.

### Gắn ở cấp nào

| Cấp | Guard | Interceptor | Pipe | Filter |
|---|---|---|---|---|
| Global | `app.useGlobalGuards()` hoặc provider `APP_GUARD` | `useGlobalInterceptors` / `APP_INTERCEPTOR` | `useGlobalPipes` / `APP_PIPE` | `useGlobalFilters` / `APP_FILTER` |
| Controller | `@UseGuards()` trên class | `@UseInterceptors()` trên class | `@UsePipes()` trên class | `@UseFilters()` trên class |
| Route | `@UseGuards()` trên method | `@UseInterceptors()` trên method | `@UsePipes()` trên method | `@UseFilters()` trên method |
| Tham số | | | `@Param('id', ParseIntPipe)` | |

`app.useGlobalGuards(new AuthGuard())` tạo instance **bên ngoài** DI container, nên guard không inject được service nào. Đăng ký bằng `{ provide: APP_GUARD, useClass: AuthGuard }` trong một module thì guard vẫn là global mà vẫn có DI. Truyền **class** thay vì instance (`@UseGuards(RolesGuard)`) cũng để Nest tự tạo instance và inject dependency.

## Ví dụ

Mỗi thành phần in ra một dòng log để thấy thứ tự. Trong ví dụ: middleware gắn ở cấp module, guard ở cấp controller (role ghi đè ở cấp route), interceptor và filter ở cấp global, pipe ở cấp tham số.

```ts
// src/common/request-id.middleware.ts
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const id = req.header('x-request-id') ?? randomUUID();
    res.setHeader('x-request-id', id);
    console.log(`[1. middleware] ${req.method} ${req.originalUrl}`);
    next();
  }
}
```

```ts
// src/common/roles.guard.ts
import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

export const ROLES_KEY = 'roles';
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    // metadata trên method ghi đè metadata trên class
    const required = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    console.log(`[2. guard] cần role: ${required ?? '(không)'}`);
    if (!required) return true;
    // Demo: đọc role từ header. Thực tế lấy từ user đã xác thực (JWT), xem bài Authentication.
    const role = ctx.switchToHttp().getRequest<Request>().header('x-role');
    return role !== undefined && required.includes(role);
  }
}
```

```ts
// src/common/timing.interceptor.ts
import { CallHandler, ExecutionContext, Injectable, NestInterceptor, RequestTimeoutException } from '@nestjs/common';
import { Observable, TimeoutError, catchError, tap, throwError, timeout } from 'rxjs';

@Injectable()
export class TimingInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const label = `${ctx.getClass().name}.${ctx.getHandler().name}`;
    const start = performance.now();
    console.log(`[3. interceptor] trước ${label}`);

    return next.handle().pipe(
      timeout(5_000), // handler quá 5 giây thì huỷ
      catchError((err) =>
        throwError(() => (err instanceof TimeoutError ? new RequestTimeoutException() : err)),
      ),
      tap(() => console.log(`[6. interceptor] sau ${label}: ${(performance.now() - start).toFixed(1)}ms`)),
    );
  }
}
```

```ts
// src/common/parse-contract-code.pipe.ts
import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

// " hd-2026-0042 " → "HD-2026-0042"
@Injectable()
export class ParseContractCodePipe implements PipeTransform<string, string> {
  transform(value: string): string {
    console.log(`[4. pipe] ParseContractCodePipe("${value}")`);
    const code = value.trim().toUpperCase();
    if (!/^HD-\d{4}-\d{4}$/.test(code)) {
      throw new BadRequestException(`Mã hợp đồng không hợp lệ: ${value}`);
    }
    return code;
  }
}
```

```ts
// src/common/http-exception.filter.ts
import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';

@Catch(HttpException) // chỉ bắt HttpException; lỗi khác rơi về filter mặc định (500)
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const status = exception.getStatus();
    console.log(`[filter] ${status} ${exception.message}`);
    ctx.getResponse<Response>().status(status).json({
      statusCode: status,
      message: exception.message,
      path: ctx.getRequest<Request>().url,
    });
  }
}
```

```ts
// src/contracts/contracts.controller.ts
import { Controller, Get, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { ParseContractCodePipe } from '../common/parse-contract-code.pipe.js';
import { Roles, RolesGuard } from '../common/roles.guard.js';

@Controller('contracts')
@UseGuards(RolesGuard) // cấp controller
@Roles('lawyer') // mặc định chỉ luật sư
export class ContractsController {
  @Get(':code')
  @Roles('lawyer', 'paralegal') // cấp route: ghi đè, cho phép cả trợ lý luật sư
  findOne(@Param('code', ParseContractCodePipe) code: string) {
    console.log(`[5. handler] findOne(${code})`);
    if (code === 'HD-2026-9999') throw new NotFoundException(`Không tìm thấy ${code}`);
    return { code, title: 'Hợp đồng dịch vụ pháp lý' };
  }
}
```

```ts
// src/app.module.ts
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { HttpExceptionFilter } from './common/http-exception.filter.js';
import { RequestIdMiddleware } from './common/request-id.middleware.js';
import { TimingInterceptor } from './common/timing.interceptor.js';
import { ContractsController } from './contracts/contracts.controller.js';

@Module({
  controllers: [ContractsController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: TimingInterceptor }, // global, có DI
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes(ContractsController); // middleware cấp module
  }
}
```

Chạy với `main.ts` như bài trước, rồi thử từng trường hợp:

```bash
# 1) Thành công
curl -H 'x-role: paralegal' localhost:3000/contracts/hd-2026-0042
# [1. middleware] GET /contracts/hd-2026-0042
# [2. guard] cần role: lawyer,paralegal
# [3. interceptor] trước ContractsController.findOne
# [4. pipe] ParseContractCodePipe("hd-2026-0042")
# [5. handler] findOne(HD-2026-0042)
# [6. interceptor] sau ContractsController.findOne: 0.6ms

# 2) Guard từ chối: interceptor, pipe, handler đều không chạy
curl localhost:3000/contracts/hd-2026-0042
# [1. middleware] ... → [2. guard] ... → [filter] 403 Forbidden resource

# 3) Pipe từ chối: interceptor đã chạy phần "trước", handler không chạy
curl -H 'x-role: lawyer' localhost:3000/contracts/abc
# [1] → [2] → [3] → [4. pipe] ParseContractCodePipe("abc") → [filter] 400 Mã hợp đồng không hợp lệ: abc

# 4) Handler ném lỗi: không có dòng [6] vì tap() chỉ chạy khi thành công
curl -H 'x-role: lawyer' localhost:3000/contracts/HD-2026-9999
# [1] → [2] → [3] → [4] → [5] → [filter] 404 Không tìm thấy HD-2026-9999
```

## Lỗi thường gặp

- **Làm phân quyền trong middleware.** Middleware không biết handler nào sẽ chạy, nên không đọc được `@Roles()`. Dùng guard.
- **`app.useGlobalGuards(new AuthGuard(...))` rồi thắc mắc vì sao không inject được `JwtService`.** Instance tạo bằng `new` nằm ngoài DI. Dùng `APP_GUARD`.
- **Nghĩ rằng filter global sẽ "chạy thêm" sau filter route.** Chỉ một filter xử lý mỗi lỗi, và filter ở cấp thấp nhất được ưu tiên.
- **`@Catch()` rỗng mà không xử lý lỗi không phải `HttpException`.** Lỗi DB hay `TypeError` không có `getStatus()`. Gọi `exception.getStatus()` mà không kiểm tra `instanceof` sẽ làm chính filter bị lỗi.
- **Interceptor `map()` response nhưng handler dùng `@Res()`.** Khi tự gửi response, giá trị trả về bị bỏ qua và interceptor không biến đổi được gì.
- **Quên rằng guard và interceptor global cũng áp dụng cho route health check**, endpoint public, webhook... Thêm decorator `@Public()` (bằng `SetMetadata`) và cho guard bỏ qua khi thấy metadata này.
- **Đọc metadata bằng `reflector.get(KEY, ctx.getHandler())`** rồi quên metadata đặt trên class. Dùng `getAllAndOverride` (method ghi đè class) hoặc `getAllAndMerge` (gộp cả hai).

## Câu hỏi phỏng vấn

**1. Mô tả thứ tự request lifecycle trong NestJS.**

> Gợi ý: Middleware (global rồi module) → guard (global → controller → route) → interceptor phần trước (global → controller → route) → pipe (global → controller → route → tham số) → handler → service → interceptor phần sau (route → controller → global) → response. Có lỗi thì đi tới exception filter, tìm từ route → controller → global, filter khớp đầu tiên xử lý. Điểm hay bị hỏi: interceptor chạy trước pipe, và guard chạy trước interceptor.

**2. Middleware, guard và interceptor đều chạy trước handler. Khi nào dùng cái nào?**

> Gợi ý: Middleware cho việc không phụ thuộc handler, làm với req/res thô (request id, CORS, body parser, rate limit đơn giản). Guard cho quyết định cho phép hay không, vì có `ExecutionContext` để đọc metadata như `@Roles()` hay `@Public()`. Interceptor khi cần bọc cả trước lẫn sau handler: đo thời gian, log, timeout, cache, biến đổi response hoặc lỗi. Interceptor dùng RxJS nên thao tác được với luồng kết quả, kể cả handler trả về stream.

**3. `app.useGlobalGuards()` khác gì `{ provide: APP_GUARD, useClass: ... }`?**

> Gợi ý: Cả hai đều áp dụng global. `useGlobalGuards` nhận instance tạo bên ngoài DI, nên guard không inject được dependency (config, JwtService, Reflector phải truyền tay). `APP_GUARD` đăng ký guard như một provider trong module, Nest tạo và inject dependency. `APP_GUARD` cũng được áp dụng cho test e2e dựng bằng `Test.createTestingModule` mà không cần lặp lại code trong `main.ts`. Tương tự cho `APP_PIPE`, `APP_INTERCEPTOR`, `APP_FILTER`.

**4. Một route có filter riêng, controller có filter, app có filter global. Lỗi ném ra ở service thì filter nào xử lý?**

> Gợi ý: Filter cấp route được xét trước, rồi controller, rồi global. Filter đầu tiên có `@Catch()` khớp với loại lỗi sẽ xử lý, và chỉ một filter xử lý. Ví dụ filter route chỉ `@Catch(NotFoundException)` mà lỗi là `ConflictException`, thì Nest xét tiếp filter controller rồi global. Không có cơ chế chuyển tiếp giữa các filter. Muốn dùng chung logic thì kế thừa `BaseExceptionFilter` hoặc kế thừa filter khác.

**5. Viết interceptor timeout cho mọi request. Lỗi validation ở pipe có đi qua interceptor không?**

> Gợi ý: `next.handle().pipe(timeout(5000), catchError(err => throwError(() => err instanceof TimeoutError ? new RequestTimeoutException() : err)))`. Có: pipe chạy bên trong `next.handle()`, nên lỗi của pipe xuất hiện trong observable mà interceptor nhận, và `catchError` thấy được nó. Lỗi ở guard thì không, vì guard chạy trước khi interceptor được gọi. Lưu ý `timeout` chỉ ngừng chờ kết quả, không tự huỷ việc đang chạy (query DB vẫn tiếp tục). Muốn huỷ thật thì cần truyền `AbortSignal` xuống tầng dưới.

**6. Guard trả về `false` thì client nhận gì? Muốn trả 401 thay vì 403 thì làm sao?**

> Gợi ý: Nest ném `ForbiddenException` (403, "Forbidden resource"). Muốn phân biệt "chưa đăng nhập" (401) với "không đủ quyền" (403), guard tự ném `UnauthorizedException` khi thiếu hoặc sai token, và chỉ trả `false` (hoặc ném `ForbiddenException`) khi đã xác thực mà thiếu quyền.

## Bài tập

1. Thêm interceptor và guard ở **cả ba** cấp (global, controller, route), mỗi cái log tên mình. Dự đoán thứ tự log trước khi gửi request, rồi kiểm chứng.
2. Viết decorator `@Public()` và một `AuthGuard` global (qua `APP_GUARD`) bỏ qua route có `@Public()`. Áp dụng cho `GET /health`.
3. Viết interceptor bọc mọi response thành `{ data, meta: { requestId, durationMs } }`. Nghĩ xem nên xử lý thế nào với route trả về file stream (`StreamableFile`).
4. Cho filter route chỉ bắt `NotFoundException`, filter global bắt mọi thứ. Ném lần lượt `NotFoundException`, `ConflictException` và `new Error('db down')`, rồi ghi lại filter nào xử lý từng lỗi.

## Đọc thêm

- [NestJS: Request lifecycle](https://docs.nestjs.com/faq/request-lifecycle)
- [NestJS: Middleware](https://docs.nestjs.com/middleware)
- [NestJS: Guards](https://docs.nestjs.com/guards)
- [NestJS: Interceptors](https://docs.nestjs.com/interceptors)
- [NestJS: Pipes](https://docs.nestjs.com/pipes)
- [NestJS: Exception filters](https://docs.nestjs.com/exception-filters)
- [NestJS: Execution context](https://docs.nestjs.com/fundamentals/execution-context)
