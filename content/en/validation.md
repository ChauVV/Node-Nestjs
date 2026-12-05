## Goals

- Understand why TypeScript types protect nothing at runtime, and why you must validate at the boundary.
- Write DTOs with class-validator and class-transformer: nested fields, arrays, query strings, DTOs for PATCH.
- Configure `ValidationPipe` correctly: `whitelist`, `forbidNonWhitelisted`, `transform`, and know the trap behind each option.
- Use Zod (through the Standard Schema spec) as an alternative, and know when to pick which.
- Write a global exception filter that returns **every** error in one single format: RFC 9457 Problem Details.

## Concepts

The NestJS basics lesson left behind a comment `// body isn't validated yet`. The Request lifecycle lesson showed that pipes are where you validate and filters are where you shape errors. This lesson fills in both gaps.

### TypeScript types don't exist at runtime

`@Body() dto: CreateContractDto` is only a promise made to the compiler. After compilation, whatever the client sends is what `dto` receives: `{ "title": 123, "status": "signed", "firmId": 999 }`. All data that crosses the system's **boundary** must be treated as `unknown`: body, query, headers, queue messages, webhooks, file uploads, even responses from external APIs or LLM output.

The "parse, don't validate" principle: at the boundary, turn `unknown` into a value that is **verified and correctly typed**, exactly once. The code further in (services, repositories) is then allowed to trust the types without checking again.

### What ValidationPipe does

1. Reads the parameter's metatype (from the `design:paramtypes` metadata). If there is none, or it's a built-in type (`String`, `Number`, `Boolean`, `Array`, `Object`...), the pipe skips it. That's why a DTO must be a **class**: an `interface` or `type` becomes `Object` at runtime and nothing gets validated.
2. Calls class-transformer's `plainToInstance(Dto, body)`: turns the plain object into an instance, applying `@Type()` and `@Transform()`.
3. Calls class-validator's `validate(instance)`: runs the `@IsString()`, `@Length()`, `@IsEmail()`... decorators.
4. On errors, calls `exceptionFactory(errors)`. The default is a `BadRequestException` with `message: string[]`. Without errors, returns the instance (if `transform` is on) or the original value.

### The important options

| Option | Effect | Recommendation |
|---|---|---|
| `whitelist: true` | Strips every field that has no validation decorator | Always on, to block mass assignment |
| `forbidNonWhitelisted: true` | Instead of silently stripping, returns 400 when unknown fields appear | On, so the client learns right away that it sent a wrong field name |
| `transform: true` | Returns a DTO instance (with default values), converts `@Param`/`@Query` to `number` based on the declared type | On |
| `transformOptions.enableImplicitConversion` | Converts types from the TS type without needing `@Type()` | Careful: `'false'` becomes `true` |
| `exceptionFactory` | Decides which exception gets thrown | Use it to standardize the error format |

Why `whitelist` matters: services very often write `Object.assign(contract, dto)` or `repo.save({ ...dto, firmId })`. Without a whitelist, the client only has to add `"status": "signed"` or `"ownerId": 1` and that data goes straight into the DB. This is the **mass assignment** vulnerability, part of OWASP's API3:2023 Broken Object Property Level Authorization.

### Query strings and params: everything is a string

`?page=2&signed=false` arrives at the server as `{ page: '2', signed: 'false' }`. With `@Param('id') id: number` and `transform: true`, Nest converts primitive types for you. In a query DTO, numbers need `@Type(() => Number)`, for example `@IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;`. Booleans need a hand-written `@Transform(({ value }) => value === 'true' ? true : value === 'false' ? false : value)`, because `Boolean('false') === true`. Always put a `@Max()` on `limit`, otherwise `?limit=1000000` pulls back the whole table.

### Zod and Standard Schema

class-validator puts rules on a class: the DTO is both the type and the rules. Zod goes the other way: you write a **schema**, and the type is inferred with `z.infer`. Zod, Valibot and ArkType all implement one shared spec called **Standard Schema**. NestJS 12 ships `StandardSchemaValidationPipe` and lets you pass a schema straight into the decorator: `@Body({ schema })`.

| | class-validator | Zod |
|---|---|---|
| Source of truth | Class + decorators | Schema, type inferred from the schema |
| Unknown fields | `whitelist` / `forbidNonWhitelisted` | `z.object` strips them, `z.strictObject` reports an error |
| Type conversion | `@Type()`, `@Transform()` | `z.coerce.number()`, `.transform()` |
| Sharing with the frontend | Hard (needs decorators, reflect-metadata) | Easy: one schema for both the form and the API |
| OpenAPI | `@nestjs/swagger` reads DTOs | Needs extra tooling, for example `z.toJSONSchema()` |

### One error format for the whole API: RFC 9457

By default Nest returns `{ statusCode, message, error }`, where `message` is sometimes a string, sometimes an array. Errors from pipes, guards, services and the DB each come in their own shape, and the frontend has to write an `if` for every case. The right approach: one global exception filter (`@Catch()` with no arguments, registered via `APP_FILTER`) that converts **every** error into one format. RFC 9457 "Problem Details for HTTP APIs" (which replaces RFC 7807) is a ready-made standard, with content-type `application/problem+json`:

| Field | Meaning |
|---|---|
| `type` | A URI identifying the kind of error. Use `about:blank` if the error means nothing beyond its HTTP status |
| `title` | A short summary, the same for every occurrence of the same kind of error |
| `status` | The HTTP status, repeated in the body for convenient logging and debugging |
| `detail` | An explanation specific to this occurrence |
| `instance` | A URI for this occurrence, usually the request path |
| Extension fields | Your own additions: `code` for machines, `errors` for per-field errors, `requestId` for finding the logs |

## Examples

Setup: `npm i class-validator class-transformer @nestjs/mapped-types`. DTOs for creating and updating a contract:

```ts
// src/contracts/dto/create-contract.dto.ts
import { PartialType } from '@nestjs/mapped-types';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEmail, IsIn } from 'class-validator';
import { IsOptional, IsString, Length, ValidateNested } from 'class-validator';

export class PartyDto {
  @IsString() @Length(2, 200)
  name: string;

  @IsEmail()
  email: string;
}

export class CreateContractDto {
  @IsString() @Length(3, 200)
  title: string;

  @IsIn(['nda', 'service', 'employment'])
  type: 'nda' | 'service' | 'employment';

  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PartyDto) // turns each element into a PartyDto; without this line the inner rules don't run
  parties: PartyDto[];

  @IsOptional() @IsDateString({ strict: true }) // '2026-12-31'
  expiresAt?: string;
}

// PATCH: every field becomes optional but keeps its rules
export class UpdateContractDto extends PartialType(CreateContractDto) {}
```

A global pipe with its own `exceptionFactory`. class-validator's nested error tree is flattened into paths like `parties.1.email`:

```ts
// src/common/validation.ts
import { BadRequestException, ValidationPipe, type ValidationError } from '@nestjs/common';

export interface FieldError { field: string; message: string }

export class ValidationFailedException extends BadRequestException {
  constructor(readonly errors: FieldError[]) {
    super('Validation failed');
  }
}

function flatten(errors: ValidationError[], parent = ''): FieldError[] {
  return errors.flatMap((e) => {
    const field = parent ? `${parent}.${e.property}` : e.property;
    const own = Object.values(e.constraints ?? {}).map((message) => ({ field, message }));
    return [...own, ...flatten(e.children ?? [], field)];
  });
}

export const validationPipe = new ValidationPipe({
  whitelist: true, forbidNonWhitelisted: true, transform: true,
  exceptionFactory: (errors) => new ValidationFailedException(flatten(errors)),
});
```

A filter that turns every error into problem details. The `x-request-id` header is put on the response by the `RequestIdMiddleware` from the Request lifecycle lesson:

```ts
// src/common/problem-details.filter.ts
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppError } from './app-error.js'; // domain error with code, status (Error handling lesson)
import { ValidationFailedException, type FieldError } from './validation.js';

interface Problem { type: string; title: string; status: number; detail?: string; code: string; errors?: FieldError[] }
const PROBLEMS = 'https://api.example.com/problems/';

function toProblem(err: unknown): Problem {
  if (err instanceof ValidationFailedException) {
    return {
      type: `${PROBLEMS}validation-failed`, title: 'Invalid request data', status: 400,
      detail: `${err.errors.length} error(s) in the submitted data`, code: 'VALIDATION_FAILED', errors: err.errors,
    };
  }
  if (err instanceof AppError) {
    return { type: `${PROBLEMS}${err.code.toLowerCase()}`, title: err.message, status: err.status, code: err.code };
  }
  if (err instanceof HttpException) {
    const status = err.getStatus();
    return { type: 'about:blank', title: err.message, status, code: HttpStatus[status] ?? 'HTTP_ERROR' }; // 404 → NOT_FOUND
  }
  // An unknown error is a bug or an infrastructure failure: never leak the message, stack or SQL to the client
  return { type: 'about:blank', title: 'Internal Server Error', status: 500, code: 'INTERNAL_ERROR' };
}

@Catch() // no class given: catches everything, including TypeError or DB errors
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    const problem = toProblem(exception);
    if (problem.status >= 500) this.logger.error(exception); // stack and cause live only in the logs

    res.status(problem.status).type('application/problem+json')
      .json({ ...problem, instance: req.originalUrl, requestId: res.getHeader('x-request-id') });
  }
}
```

Register both in `AppModule`'s `providers`: `{ provide: APP_PIPE, useValue: validationPipe }` and `{ provide: APP_FILTER, useClass: ProblemDetailsFilter }`. Don't use `app.useGlobalX()` in `main.ts`, so that e2e tests (Testing lesson) also get the pipe and the filter.

Send a request that is wrong in several places, with an extra unknown field `isAdmin`:

```bash
curl -i localhost:3000/contracts -H 'content-type: application/json' \
  -d '{"title":"NDA","type":"loan","isAdmin":true,"parties":[{"name":"Company A","email":"legal@a.vn"},{"name":"B","email":"not-an-email"}]}'
# HTTP/1.1 400 Bad Request
# Content-Type: application/problem+json; charset=utf-8
```

```json
{
  "type": "https://api.example.com/problems/validation-failed",
  "title": "Invalid request data",
  "status": 400,
  "detail": "4 error(s) in the submitted data",
  "code": "VALIDATION_FAILED",
  "errors": [
    { "field": "isAdmin", "message": "property isAdmin should not exist" },
    { "field": "type", "message": "type must be one of the following values: nda, service, employment" },
    { "field": "parties.1.name", "message": "name must be longer than or equal to 2 characters" },
    { "field": "parties.1.email", "message": "email must be an email" }
  ],
  "instance": "/contracts",
  "requestId": "9b2f0c4e-7d1a-4c3b-8e55-2a6f1d0b7c11"
}
```

`GET /contracts/abc` with `ParseIntPipe` returns `{ "type": "about:blank", "status": 400, "code": "BAD_REQUEST", ... }`, and a route that throws a `TypeError` returns 500 `INTERNAL_ERROR` without leaking the message. Every error has the same shape.

The same request written with Zod (`npm i zod`). Errors are converted into the same `ValidationFailedException`, so the client sees no difference:

```ts
// src/contracts/contracts.schemas.ts
import { z } from 'zod';

export const createContractSchema = z.strictObject({ // unknown field → error, like forbidNonWhitelisted
  title: z.string().trim().min(3).max(200),
  type: z.enum(['nda', 'service', 'employment']),
  parties: z.array(z.strictObject({ name: z.string().min(2), email: z.email() })).min(2).max(10),
  expiresAt: z.iso.date().optional(),
});
export type CreateContractInput = z.infer<typeof createContractSchema>; // type inferred from the schema

// src/app.module.ts (excerpt): add one more APP_PIPE for parameters that carry a `schema`
{
  provide: APP_PIPE,
  useValue: new StandardSchemaValidationPipe({
    exceptionFactory: (issues) => new ValidationFailedException(issues.map((i) => ({
      field: (i.path ?? []).map((s) => String(typeof s === 'object' ? s.key : s)).join('.'),
      message: i.message,
    }))),
  }),
},
```

In the controller: `create(@Body({ schema: createContractSchema }) body: CreateContractInput)`. The two pipes can live side by side: `ValidationPipe` skips parameters whose metatype is `Object` (Zod's type is a type alias, which is just `Object` at runtime), and `StandardSchemaValidationPipe` only runs when the parameter has a `schema`.

## Common mistakes

- **A DTO that is an `interface` or a `type`.** The runtime metatype is `Object`, `ValidationPipe` skips it, and everything the client sends gets through.
- **Forgetting `@Type(() => PartyDto)` on nested fields.** The elements stay plain objects. Depending on the `forbidUnknownValues` option, they either slip through unvalidated or produce a confusing `unknownValue` error ("an unknown value was passed to the validate function").
- **Turning on `enableImplicitConversion` and then reading booleans from the query.** `Boolean('false')` is `true`, so `?signed=false` becomes `signed: true` and still passes `@IsBoolean()`.
- **Thinking `@IsOptional()` only allows "not sent".** It lets `null` through as well. `{ "expiresAt": null }` is valid and can overwrite existing data with NULL on PATCH. To forbid `null`, use `@ValidateIf((_, v) => v !== undefined)` instead of `@IsOptional()`.
- **No size limits.** A 100,000-element array, a 10MB string, `?limit=1000000`. Set `@ArrayMaxSize`, `@MaxLength`, `@Max`, and keep the body parser's body limit (100kb by default in Express).
- **Registering pipes/filters with `app.useGlobalPipes()` in `main.ts`.** An e2e test that builds the app with `Test.createTestingModule` won't have them, and its results differ from production.
- **A `@Catch()` filter that returns `exception.message` for every error**, leaking SQL statements, file paths, table names. Or calling `exception.getStatus()` without checking `instanceof HttpException`, which makes the filter itself crash.

## Interview questions

**1. We already use TypeScript, so why validate at runtime? How does `ValidationPipe` work?**

> Hint: Types are erased at compile time, so `@Body() dto: CreateContractDto` is only an annotation for the compiler. Data from outside (HTTP, queues, webhooks, external APIs, LLMs) is really `unknown`. `ValidationPipe` reads the metatype through `design:paramtypes` (which is why DTOs must be classes), calls `plainToInstance` and then `validate`, and on errors calls `exceptionFactory` (400 by default). Validate once at the boundary so that the code further in can trust the types: "parse, don't validate".

**2. What do `whitelist`, `forbidNonWhitelisted` and `transform` do? What is mass assignment?**

> Hint: `whitelist` strips fields without decorators. `forbidNonWhitelisted` turns that into a 400 error. `transform` returns a DTO instance and converts types for params/queries. Mass assignment: the client sends extra sensitive fields (`role`, `status`, `firmId`) and the service copies the whole object into an entity with a spread or `Object.assign`. Prevent it with a whitelist, a separate DTO per use case (never use the entity as a DTO), and explicit field assignment in the service.

**3. Should validation errors return 400 or 422? How do you design a common error format?**

> Hint: Both are common. 400 is Nest's default. 422 Unprocessable Content (RFC 9110) means the body is syntactically correct but semantically wrong, and is used by the GitHub API, Rails and Laravel. Being consistent and documented matters more. Format: RFC 9457 problem details with `type`, `title`, `status`, `detail`, `instance`, plus a stable `code` for machines, a per-field `errors[]` so the frontend can show errors next to inputs, and a `requestId` for finding the logs. The content-type is `application/problem+json`.

**4. Which rules belong in the DTO, and which in the service?**

> Hint: The DTO checks the shape and static constraints of a single request: types, lengths, formats, enums, relations between fields in the same request (expiry date after signing date, with a custom validator). The service checks rules that need state or the DB: a signed contract can't be edited (409), contract codes must be unique (unique constraint → 409), the user has rights on that firm (403/404). Don't query the DB inside a DTO validator: it's hard to test, hides I/O inside a pipe, and still races between the check and the write. Constraints in the DB are always the last line of defense.

**5. What does your global exception filter handle? How do you avoid leaking internal information?**

> Hint: `@Catch()` catches everything, registered via `APP_FILTER` so it has DI and also applies in e2e tests. It maps validation errors to 400 with `errors`, `AppError` by its own `status`/`code`, `HttpException` by its status, and everything else to a generic 500. It logs 5xx errors with stack, `cause` and requestId. The client only receives a `code` and a safe message. If the app also has WebSockets or microservices, check `host.getType()` before calling `switchToHttp()`.

## Exercises

1. Add a `PATCH /contracts/:id` route that uses `UpdateContractDto`. Send `{}`, `{ "parties": [] }` and `{ "expiresAt": null }`. Explain the result of each request.
2. Write a custom `@IsAfter('signedAt')` decorator with `registerDecorator` that requires `expiresAt` to be after `signedAt`.
3. Extend the filter: a Postgres error with `code === '23505'` (unique_violation) returns 409 with `code: 'DUPLICATE'`. Take the constraint name from `err.constraint`, but never return the SQL statement to the client.
4. Rewrite `CreateContractDto` with Zod and `@Body({ schema })`. Compare the error messages and the number of lines. Try exporting a JSON Schema with `z.toJSONSchema()`.

## Further reading

- [NestJS: Validation](https://docs.nestjs.com/techniques/validation)
- [NestJS: Pipes](https://docs.nestjs.com/pipes)
- [NestJS: Exception filters](https://docs.nestjs.com/exception-filters)
- [class-validator](https://github.com/typestack/class-validator)
- [Zod](https://zod.dev/)
- [Standard Schema](https://standardschema.dev/)
- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
- [OWASP API3:2023 Broken Object Property Level Authorization](https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/)
