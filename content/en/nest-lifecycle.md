## Goals

- Know the **exact** order in which a request passes through middleware, guards, interceptors, pipes, the controller, and filters.
- Know how to attach each component at each level: global, controller, route (and parameter, for pipes).
- Pick the right tool for each job: authentication, authorization, logging, data transformation, error handling.
- Distinguish `app.useGlobalX()` from the `APP_X` provider, and understand how a filter is chosen when an error occurs.

## Concepts

| Component | Interface | The question it answers | Used for |
|---|---|---|---|
| **Middleware** | `NestMiddleware` | "What to do with the raw request?" | Request id, CORS, helmet, cookie parser. It doesn't know which handler will run. |
| **Guard** | `CanActivate` | "Is this request **allowed** to run?" | Authentication, role-based authorization, feature flags. Return `false` and Nest throws a `ForbiddenException`. |
| **Interceptor** | `NestInterceptor` | "How to wrap **before and after** the handler?" | Logging, timing, timeouts, caching, transforming responses, mapping errors. |
| **Pipe** | `PipeTransform` | "Are the input parameters **valid**, and what needs converting?" | DTO validation, `ParseIntPipe`, normalizing contract codes. |
| **Exception filter** | `ExceptionFilter` | "**In what form** is this error returned to the client?" | Standardizing the error format, logging 5xx errors. |

Guards, interceptors, and filters receive an `ExecutionContext` (filters receive an `ArgumentsHost`), so they know **which handler and class** are handling the request, and can read metadata attached by decorators. Middleware can't. This is why authorization belongs in a guard, not in middleware.

### Execution order

```text
Request
 1. Middleware     global (app.use) → module (consumer.apply().forRoutes())
 2. Guard          global → controller → route
 3. Interceptor    global → controller → route          (the "before" part of the handler)
 4. Pipe           global → controller → route → parameter
 5. Controller handler → service
 6. Interceptor    route → controller → global          (the "after" part, via RxJS)
 7. Exception filter (only on error)    route → controller → global
Response
```

Details interviewers like to ask about:

- **Interceptors run before pipes.** Pipes sit **inside** the interceptor's `next.handle()`. So a validation error in a pipe still passes through the interceptor (visible via `catchError`), but an error in a guard doesn't, because the interceptor hasn't run yet.
- **Interceptors are like an onion.** The global interceptor is the outermost layer: its "before" runs first and its "after" runs last.
- **Pipes apply per parameter.** Each parameter goes through the chain of global → controller → route pipes → the pipes attached to that parameter itself. According to the Nest docs, when a handler has several parameters, they are processed from the last parameter to the first.
- **Filters are the one exception that doesn't start from global.** Nest looks for a filter at the lowest level (route) first. The first filter whose `@Catch()` matches the error handles it, and the error is **not** passed on to any other filter. To reuse logic, have filters inherit from each other.
- Errors thrown in a guard, interceptor, pipe, handler, or service all reach the exception filters. If no filter matches, Nest's default filter returns the `getResponse()` content of an `HttpException` (for example `{ message, error, statusCode }`), and `500 Internal server error` for any other error.

### Which level to attach at

| Level | Guard | Interceptor | Pipe | Filter |
|---|---|---|---|---|
| Global | `app.useGlobalGuards()` or the `APP_GUARD` provider | `useGlobalInterceptors` / `APP_INTERCEPTOR` | `useGlobalPipes` / `APP_PIPE` | `useGlobalFilters` / `APP_FILTER` |
| Controller | `@UseGuards()` on the class | `@UseInterceptors()` on the class | `@UsePipes()` on the class | `@UseFilters()` on the class |
| Route | `@UseGuards()` on the method | `@UseInterceptors()` on the method | `@UsePipes()` on the method | `@UseFilters()` on the method |
| Parameter | | | `@Param('id', ParseIntPipe)` | |

`app.useGlobalGuards(new AuthGuard())` creates the instance **outside** the DI container, so the guard can't inject any services. Registering it with `{ provide: APP_GUARD, useClass: AuthGuard }` in a module keeps the guard global while still giving it DI. Passing the **class** instead of an instance (`@UseGuards(RolesGuard)`) likewise lets Nest create the instance and inject its dependencies.

## Examples

Each component prints a log line so you can see the order. In this example: the middleware is attached at module level, the guard at controller level (with roles overridden at route level), the interceptor and filter globally, and the pipe at parameter level.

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
    // metadata on the method overrides metadata on the class
    const required = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    console.log(`[2. guard] required role: ${required ?? '(none)'}`);
    if (!required) return true;
    // Demo: read the role from a header. In practice, take it from the authenticated user (JWT); see the Authentication lesson.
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
    console.log(`[3. interceptor] before ${label}`);

    return next.handle().pipe(
      timeout(5_000), // cancel if the handler takes longer than 5 seconds
      catchError((err) =>
        throwError(() => (err instanceof TimeoutError ? new RequestTimeoutException() : err)),
      ),
      tap(() => console.log(`[6. interceptor] after ${label}: ${(performance.now() - start).toFixed(1)}ms`)),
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
      throw new BadRequestException(`Invalid contract code: ${value}`);
    }
    return code;
  }
}
```

```ts
// src/common/http-exception.filter.ts
import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';

@Catch(HttpException) // only catches HttpException; other errors fall through to the default filter (500)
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
@UseGuards(RolesGuard) // controller level
@Roles('lawyer') // lawyers only by default
export class ContractsController {
  @Get(':code')
  @Roles('lawyer', 'paralegal') // route level: overrides, also allowing paralegals
  findOne(@Param('code', ParseContractCodePipe) code: string) {
    console.log(`[5. handler] findOne(${code})`);
    if (code === 'HD-2026-9999') throw new NotFoundException(`${code} not found`);
    return { code, title: 'Legal services contract' };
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
    { provide: APP_INTERCEPTOR, useClass: TimingInterceptor }, // global, with DI
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes(ContractsController); // module-level middleware
  }
}
```

Run it with the `main.ts` from the previous lesson, then try each case:

```bash
# 1) Success
curl -H 'x-role: paralegal' localhost:3000/contracts/hd-2026-0042
# [1. middleware] GET /contracts/hd-2026-0042
# [2. guard] required role: lawyer,paralegal
# [3. interceptor] before ContractsController.findOne
# [4. pipe] ParseContractCodePipe("hd-2026-0042")
# [5. handler] findOne(HD-2026-0042)
# [6. interceptor] after ContractsController.findOne: 0.6ms

# 2) Guard rejects: the interceptor, pipe, and handler don't run at all
curl localhost:3000/contracts/hd-2026-0042
# [1. middleware] ... → [2. guard] ... → [filter] 403 Forbidden resource

# 3) Pipe rejects: the interceptor has run its "before" part, the handler doesn't run
curl -H 'x-role: lawyer' localhost:3000/contracts/abc
# [1] → [2] → [3] → [4. pipe] ParseContractCodePipe("abc") → [filter] 400 Invalid contract code: abc

# 4) Handler throws: no [6] line, because tap() only runs on success
curl -H 'x-role: lawyer' localhost:3000/contracts/HD-2026-9999
# [1] → [2] → [3] → [4] → [5] → [filter] 404 HD-2026-9999 not found
```

## Common mistakes

- **Doing authorization in middleware.** Middleware doesn't know which handler will run, so it can't read `@Roles()`. Use a guard.
- **`app.useGlobalGuards(new AuthGuard(...))` and then wondering why `JwtService` can't be injected.** An instance created with `new` lives outside DI. Use `APP_GUARD`.
- **Thinking the global filter will "also run" after the route filter.** Only one filter handles each error, and the filter at the lowest level takes priority.
- **An empty `@Catch()` that doesn't handle errors other than `HttpException`.** A DB error or a `TypeError` has no `getStatus()`. Calling `exception.getStatus()` without an `instanceof` check makes the filter itself throw.
- **An interceptor that `map()`s the response while the handler uses `@Res()`.** When you send the response yourself, the return value is ignored and the interceptor can't transform anything.
- **Forgetting that global guards and interceptors also apply to the health check route**, public endpoints, webhooks... Add a `@Public()` decorator (using `SetMetadata`) and have the guard skip when it sees this metadata.
- **Reading metadata with `reflector.get(KEY, ctx.getHandler())`** and forgetting metadata set on the class. Use `getAllAndOverride` (method overrides class) or `getAllAndMerge` (combines both).

## Interview questions

**1. Describe the order of the request lifecycle in NestJS.**

> Hint: Middleware (global, then module) → guards (global → controller → route) → the "before" part of interceptors (global → controller → route) → pipes (global → controller → route → parameter) → handler → service → the "after" part of interceptors (route → controller → global) → response. On error, it goes to the exception filters, searched from route → controller → global, and the first matching filter handles it. The points that often get asked: interceptors run before pipes, and guards run before interceptors.

**2. Middleware, guards, and interceptors all run before the handler. When do you use which?**

> Hint: Middleware for work that doesn't depend on the handler and operates on the raw req/res (request id, CORS, body parser, simple rate limiting). Guards for allow-or-deny decisions, because they have an `ExecutionContext` to read metadata such as `@Roles()` or `@Public()`. Interceptors when you need to wrap both before and after the handler: timing, logging, timeouts, caching, transforming the response or errors. Interceptors use RxJS, so they can operate on the result stream, even when the handler returns a stream.

**3. How does `app.useGlobalGuards()` differ from `{ provide: APP_GUARD, useClass: ... }`?**

> Hint: Both apply globally. `useGlobalGuards` takes an instance created outside DI, so the guard can't inject dependencies (config, JwtService, Reflector have to be passed by hand). `APP_GUARD` registers the guard as a provider in a module, and Nest creates it and injects its dependencies. `APP_GUARD` also applies to e2e tests built with `Test.createTestingModule` without repeating code from `main.ts`. The same goes for `APP_PIPE`, `APP_INTERCEPTOR`, `APP_FILTER`.

**4. A route has its own filter, the controller has a filter, and the app has a global filter. Which filter handles an error thrown in a service?**

> Hint: The route-level filter is considered first, then the controller's, then the global one. The first filter whose `@Catch()` matches the error type handles it, and only one filter handles it. For example, if the route filter only has `@Catch(NotFoundException)` and the error is a `ConflictException`, Nest moves on to the controller filter and then the global one. There is no mechanism for passing errors between filters. To share logic, extend `BaseExceptionFilter` or another filter.

**5. Write a timeout interceptor for every request. Does a validation error in a pipe pass through the interceptor?**

> Hint: `next.handle().pipe(timeout(5000), catchError(err => throwError(() => err instanceof TimeoutError ? new RequestTimeoutException() : err)))`. Yes: pipes run inside `next.handle()`, so a pipe's error shows up in the observable the interceptor receives, and `catchError` can see it. A guard error doesn't, because guards run before the interceptor is called. Note that `timeout` only stops waiting for the result; it doesn't cancel the work in progress (the DB query keeps going). To really cancel, you need to pass an `AbortSignal` down to the lower layers.

**6. What does the client get when a guard returns `false`? How do you return 401 instead of 403?**

> Hint: Nest throws a `ForbiddenException` (403, "Forbidden resource"). To distinguish "not logged in" (401) from "insufficient permissions" (403), the guard itself throws an `UnauthorizedException` when the token is missing or invalid, and only returns `false` (or throws a `ForbiddenException`) when the user is authenticated but lacks permission.

## Exercises

1. Add an interceptor and a guard at **all three** levels (global, controller, route), each logging its own name. Predict the log order before sending a request, then verify.
2. Write a `@Public()` decorator and a global `AuthGuard` (via `APP_GUARD`) that skips routes marked `@Public()`. Apply it to `GET /health`.
3. Write an interceptor that wraps every response as `{ data, meta: { requestId, durationMs } }`. Think about how to handle routes that return a file stream (`StreamableFile`).
4. Give a route a filter that only catches `NotFoundException`, and a global filter that catches everything. Throw `NotFoundException`, `ConflictException`, and `new Error('db down')` in turn, and record which filter handles each error.

## Further reading

- [NestJS: Request lifecycle](https://docs.nestjs.com/faq/request-lifecycle)
- [NestJS: Middleware](https://docs.nestjs.com/middleware)
- [NestJS: Guards](https://docs.nestjs.com/guards)
- [NestJS: Interceptors](https://docs.nestjs.com/interceptors)
- [NestJS: Pipes](https://docs.nestjs.com/pipes)
- [NestJS: Exception filters](https://docs.nestjs.com/exception-filters)
- [NestJS: Execution context](https://docs.nestjs.com/fundamentals/execution-context)
