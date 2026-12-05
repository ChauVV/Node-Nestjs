## Goals

- Declare routes correctly: method decorators, path params, wildcards, and route order.
- Read request data with `@Param`, `@Query`, `@Body`, `@Headers`, and convert types with the built-in pipes.
- Control status codes, headers and redirects without touching the response object.
- Return files with `StreamableFile`, and accept file uploads with size and type checks.
- Configure a global prefix and versioning for the API.

## Concepts

### Route decorators

A route's path is the `@Controller()` prefix joined with the path of the method decorator: `@Controller('contracts')` + `@Get(':id')` → `GET /contracts/:id`. The full set is `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`. A handler can return a plain value, a `Promise` or an `Observable`. Objects and arrays are serialized to JSON.

Since Nest 11, the Express adapter uses Express 5 and `path-to-regexp` v8, so the path syntax has changed: wildcards must be **named** (`'files/*path'`, and the value you receive is an array of segments), optional parts use braces (`'reports{/:year}'`), and the characters `?`, `+`, `()` are no longer regex. Routes are registered **in declaration order**, and Express picks the first route that matches. So `@Get(':id')` declared before `@Get('expiring')` will "swallow" `/contracts/expiring` too.

### Reading parameters

| Decorator | Taken from | Notes |
|---|---|---|
| `@Param('id')` | `/contracts/:id` | Always a string |
| `@Query('page')` | `?page=2` | A string, `string[]` when the key repeats (`?tag=a&tag=b`), or `undefined` |
| `@Body()` / `@Body('title')` | JSON or form body | The TypeScript type is only a promise, nothing is checked yet |
| `@Headers('x-tenant-id')` | A header | Case-insensitive; this decorator doesn't accept pipes |
| `@Ip()`, `@HostParam('tenant')` | Client IP, subdomain | Behind a reverse proxy you need to configure `trust proxy` |
| `@Req()`, `@Res()` | The platform's raw objects | Ties the code to Express or Fastify |

Declaring `id: number` does **not** convert anything; at runtime it's still a string. To convert types, attach pipes to the parameter: `ParseIntPipe`, `ParseUUIDPipe` (with a `version` option), `ParseBoolPipe`, `ParseEnumPipe`, `ParseDatePipe`, and `DefaultValuePipe` for default values. The built-in pipes return 400 when the value is wrong. For bodies or queries with many fields, use DTOs and `ValidationPipe` as in the Validation, DTOs and consistent API errors lesson.

Express 5 changed the default query parser to `simple`: `?filter[status]=draft` yields a flat key `"filter[status]"`, not a nested object anymore. If you need the old behavior, call `app.set('query parser', 'extended')` on a `NestExpressApplication`.

### Status codes, headers, redirects

- The default is `200`, except `POST`, which returns `201`. Change it with `@HttpCode(HttpStatus.NO_CONTENT)`; with `204`, Nest sends no body even if the handler returns a value.
- When the status depends on the outcome (404, 409...), **throw an exception** (`NotFoundException`, `ConflictException`) instead of setting the status yourself.
- A fixed header: `@Header('Cache-Control', 'no-store')`.
- Redirects: `@Redirect(url, 302)`. If the handler returns `{ url, statusCode }`, those values override the decorator's arguments.
- Dynamic headers or cookies: inject `@Res({ passthrough: true })`, call `res.setHeader()`/`res.cookie()`, and still `return` the data as usual.

### Why to avoid raw `@Res()`

Injecting `@Res()` without `passthrough` tells Nest: "I'll send the response myself". The handler's return value is ignored, so interceptors that transform the response (wrapping in `{ data }`, serialization, caching) become useless. Forget `res.send()` in one `if` branch and the request hangs until the client times out. The code is also tied to Express's API, and unit tests have to mock the whole response object. Only use raw `@Res()` when a library really needs the raw object, for example custom streaming logic or a proxy.

### Returning files with StreamableFile

Return `new StreamableFile(stream, { type, disposition, length })` and Nest pipes the stream into the response, handles stream errors, and works on both Express and Fastify. Interceptors keep working (`ClassSerializerInterceptor` skips `StreamableFile` automatically). Use a stream so large files don't have to be loaded into RAM (see the Streams, pipeline and backpressure lesson). File names with non-ASCII characters (such as Vietnamese) in `Content-Disposition` must be encoded per RFC 5987: `filename*=UTF-8''<encodeURIComponent(name)>`, plus an ASCII `filename="..."` as a fallback.

### File uploads

On Express, Nest uses multer. `FileInterceptor('file')` parses the `multipart/form-data` body, and `@UploadedFile()` gets the file. Install `npm i -D @types/multer` to get the `Express.Multer.File` type. The default storage is in memory: the file is in `file.buffer`.

| Interceptor | Use when | Read with |
|---|---|---|
| `FileInterceptor('file')` | A single file | `@UploadedFile()` |
| `FilesInterceptor('files', 10)` | Several files in the same field | `@UploadedFiles()` → array |
| `FileFieldsInterceptor([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }])` | Several different fields | `@UploadedFiles()` → object |
| `AnyFilesInterceptor()` | Any field | `@UploadedFiles()` |

Validate files with `ParseFilePipe` plus `MaxFileSizeValidator` and `FileTypeValidator`. Recent versions of `FileTypeValidator` read the **magic number** in the file content (via the `file-type` library) instead of trusting the `mimetype` declared by the client, so it needs `file.buffer`. The two layers of protection play different roles: multer's `limits.fileSize` stops reading as soon as the threshold is exceeded (returning 413) and protects RAM; `ParseFilePipe` only runs after the **whole** file has been received, to return a clear error. Always set both.

### Global prefix and versioning

`app.setGlobalPrefix('api', { exclude: ['health'] })` adds `/api` in front of every route except the excluded ones. `app.enableVersioning()` lets several versions of the same route coexist. Assign a version with `@Controller({ path: 'contracts', version: '2' })` or `@Version('2')` on a method; `VERSION_NEUTRAL` is for routes that don't belong to any version.

| Type | The client sends | Config |
|---|---|---|
| URI | `GET /api/v2/contracts` | `{ type: VersioningType.URI }` |
| Header | `X-API-Version: 2` | `{ type: VersioningType.HEADER, header: 'X-API-Version' }` |
| Media type | `Accept: application/json;v=2` | `{ type: VersioningType.MEDIA_TYPE, key: 'v=' }` |
| Custom | Anything | `{ type: VersioningType.CUSTOM, extractor: (req) => ... }` |

## Examples

A contracts API: pagination, details, create, delete, PDF download, attachment upload, a redirect to an e-signature service, and a v2. The service stores data as in the NestJS: modules, controllers, providers, DI lesson; here we focus only on the controller.

```ts
// src/main.ts
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestExpressApplication>(AppModule);
app.setGlobalPrefix('api', { exclude: ['health'] }); // /health stays outside /api
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' }); // /api/v1/...
app.useBodyParser('json', { limit: '1mb' }); // Express's default is only 100kb
await app.listen(process.env.PORT ?? 3000);
```

```ts
// src/contracts/contracts.controller.ts
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  Body, Controller, DefaultValuePipe, Delete, FileTypeValidator, Get, Header, Headers, HttpCode,
  HttpStatus, MaxFileSizeValidator, Param, ParseFilePipe, ParseIntPipe, ParseUUIDPipe, Post,
  Query, Redirect, Res, StreamableFile, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ContractsService } from './contracts.service.js';

const MAX_UPLOAD = 5 * 1024 * 1024; // 5 MB

@Controller('contracts')
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Get() // GET /api/v1/contracts?page=2&limit=20
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.contracts.findAll(page, Math.min(limit, 100));
  }

  @Get('expiring') // must come BEFORE ':id', otherwise "expiring" is treated as an id
  @Header('Cache-Control', 'max-age=60')
  findExpiring() {
    return this.contracts.findExpiring();
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.contracts.findOne(id); // the service throws NotFoundException → 404
  }

  @Post() // 201
  create(
    @Body() body: { title: string }, // not validated: see the Validation, DTOs and consistent API errors lesson
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const contract = this.contracts.create(tenantId ?? 'default', body.title);
    res.location(`/api/v1/contracts/${contract.id}`); // dynamic header, Nest still sends the return value
    return contract;
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    this.contracts.remove(id);
  }

  @Get(':id/file')
  async download(@Param('id', ParseUUIDPipe) id: string) {
    const { filePath, title } = this.contracts.findOne(id);
    const { size } = await stat(filePath);
    return new StreamableFile(createReadStream(filePath), {
      type: 'application/pdf',
      length: size,
      // non-ASCII name: filename* per RFC 5987, plus an ASCII filename as a fallback
      disposition: `attachment; filename="contract.pdf"; filename*=UTF-8''${encodeURIComponent(`${title}.pdf`)}`,
    });
  }

  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD } })) // exceeded → 413
  attach(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_UPLOAD }),
          new FileTypeValidator({ fileType: /^(application\/pdf|image\/(png|jpeg))$/ }), // magic number
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    return this.contracts.attach(id, file.originalname, file.buffer);
  }

  @Get(':id/sign')
  @Redirect('https://sign.example.com', HttpStatus.FOUND)
  sign(@Param('id', ParseUUIDPipe) id: string) {
    return { url: `https://sign.example.com/envelopes/${id}` }; // overrides the decorator's url
  }
}
```

Version 2 switches pagination to cursors, and the health check belongs to no version:

```ts
// src/contracts/contracts-v2.controller.ts
import { Controller, Get, Query } from '@nestjs/common';
import { ContractsService } from './contracts.service.js';

@Controller({ path: 'contracts', version: '2' })
export class ContractsV2Controller {
  constructor(private readonly contracts: ContractsService) {}

  @Get() // GET /api/v2/contracts?cursor=...
  findAll(@Query('cursor') cursor?: string) {
    return this.contracts.findAllByCursor(cursor);
  }
}
```

```ts
// src/health.controller.ts
import { Controller, Get, VERSION_NEUTRAL } from '@nestjs/common';

@Controller({ path: 'health', version: VERSION_NEUTRAL }) // no /api (excluded), no /v1
export class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}
```

Try it with curl:

```bash
curl -i 'localhost:3000/api/v1/contracts?page=abc'
# 400 {"message":"Validation failed (numeric string is expected)","error":"Bad Request","statusCode":400}
curl -i -X DELETE localhost:3000/api/v1/contracts/not-a-uuid
# 400 {"message":"Validation failed (uuid is expected)",...}
curl -OJ localhost:3000/api/v1/contracts/$ID/file   # -J: take the file name from Content-Disposition
curl -F 'file=@scan.pdf' localhost:3000/api/v1/contracts/$ID/attachments   # 201
curl -F 'file=@setup.exe;type=application/pdf' localhost:3000/api/v1/contracts/$ID/attachments
# 400 Validation failed (current file type is application/x-msdownload, expected type is ...)
curl -i localhost:3000/health   # 200, no /api, no /v1
```

## Common mistakes

- **Declaring `@Get(':id')` before `@Get('expiring')`.** A request to `/contracts/expiring` goes to `findOne` with `id = 'expiring'`. Reorder them. Nest 12 also has a `routeConflictPolicy: { shadow: 'warn' }` option for `NestFactory.create()` that warns about shadowed routes at startup, and `routeResolutionStrategy: 'specificity'` to register static routes before parameterized ones.
- **Trusting the TypeScript type**: `@Param('id') id: number` is still a string, so `id === 42` is always `false`. Use `ParseIntPipe`.
- **Using raw `@Res()` and then both calling `res.json()` and `return`ing**, or forgetting to send the response in one branch. Use `passthrough: true` when you only need headers or cookies.
- **Old-style wildcards** such as `@Get('files/*')` or `forRoutes('*')` on Nest 11+. Express 5 requires a name: `'files/*path'`, `'{*splat}'`.
- **Using only `ParseFilePipe` without setting multer's `limits.fileSize`.** A 2 GB file is still read entirely into RAM before being rejected. For large files, use disk storage, or let the client upload straight to S3 (see the Image upload and processing: S3 presigned URLs, queues, workers lesson).
- **Trusting the client-supplied `file.mimetype`, extension or `originalname`.** Check the magic number, and never use `originalname` as the storage path (path traversal). Generate your own file names.
- **Reading `query.filter.status`** after moving to Express 5 and getting `undefined`, because the default query parser is `simple`.

## Interview questions

**1. Why shouldn't you inject `@Res()` in a controller? When is it acceptable?**

> Hint: With a non-passthrough `@Res()`, Nest no longer sends the return value: interceptors that transform the response stop working, it's easy to forget to send the response and leave the request hanging, the code is tied to Express or Fastify, and tests must mock the response. `@Res({ passthrough: true })` lets you set headers or cookies while still letting Nest send the result. Raw `@Res()` only makes sense when a library needs the raw object (a proxy, custom streaming). For files, use `StreamableFile`.

**2. `@Param('id') id: number`: what's the runtime type of the value? How do you get a real number?**

> Hint: It's still a string, because TypeScript annotations are erased at compile time and path params are always strings. Use `@Param('id', ParseIntPipe)`. The pipe checks and converts, throwing `BadRequestException` (400) before the handler runs if the value is invalid. With DTOs, `ValidationPipe` with `transform: true` uses the type metadata to convert.

**3. How do you validate file uploads safely?**

> Hint: (1) Limit the size at the parsing layer (multer's `limits.fileSize`) so huge files aren't read into RAM. (2) Check the file type by its content (magic number), don't trust `Content-Type` or the extension. Recent versions of Nest's `FileTypeValidator` do this. (3) Generate your own file name when storing it, don't use `originalname`. (4) For large files: presigned URLs so the client uploads straight to object storage, with asynchronous processing via a queue. (5) Optionally scan for viruses and limit the number of files per request.

**4. Compare the API versioning styles. Which do you choose?**

> Hint: URI (`/v2/...`) is visible, cache-friendly and easy to try in a browser, so it's the most common for public APIs. Header (`X-API-Version`) keeps URLs clean but is harder to debug, and CDNs need `Vary`. Media type (`Accept: application/json;v=2`) is the most RESTful but few clients support it well. In Nest, all three are enabled with `enableVersioning()`, along with `defaultVersion` and `VERSION_NEUTRAL` for routes like health checks.

**5. How do you return a 500 MB PDF file from a controller?**

> Hint: Don't `readFile` the whole file into RAM. Create a `createReadStream` and return `new StreamableFile(stream, { type, length, disposition })`. Nest pipes the stream into the response with backpressure, and closes the stream when the client disconnects. Set `Content-Length` so the client can show progress, and encode non-ASCII file names with `filename*`. If the file lives on S3, it's better to redirect to a presigned URL so the server doesn't have to relay the data.

**6. Two routes `GET /users/me` and `GET /users/:id` in the same controller. What's the problem?**

> Hint: Express matches in registration order, and Nest registers in method declaration order. If `:id` comes first, `/users/me` goes to the `:id` handler with `id = 'me'`, and may blow up with a 400 from `ParseUUIDPipe` or a bad query. Fix it by putting the static route first. Nest 12 has `routeConflictPolicy` to detect shadowed routes and `routeResolutionStrategy: 'specificity'` to order them automatically.

## Exercises

1. Add `GET /contracts/search?q=&status=` with `status` using `ParseEnumPipe` and `q` optional. Try passing an invalid `status` and look at the error.
2. Write an endpoint that uploads up to 5 images (`FilesInterceptor`), each at most 2 MB, PNG/JPEG only. Write an e2e test with supertest's `.attach()` for the valid case, a file that's too large, and a file with a spoofed `Content-Type`.
3. Make `GET /contracts/:id/file` support Vietnamese file names. Check it with `curl -OJ` and in a browser.
4. Switch versioning from URI to the `X-API-Version` header, keeping `/health` unchanged. Write down what clients have to change.
5. Enable `routeConflictPolicy: { shadow: 'error' }`, deliberately put `@Get(':id')` before `@Get('expiring')`, and watch the app start.

## Further reading

- [NestJS: Controllers](https://docs.nestjs.com/controllers)
- [NestJS: Pipes (built-in pipes)](https://docs.nestjs.com/pipes)
- [NestJS: File upload](https://docs.nestjs.com/techniques/file-upload)
- [NestJS: Streaming files](https://docs.nestjs.com/techniques/streaming-files)
- [NestJS: Versioning](https://docs.nestjs.com/techniques/versioning)
- [NestJS: Migration guide (Express 5 routes)](https://docs.nestjs.com/migration-guide)
- [RFC 6266: Content-Disposition](https://www.rfc-editor.org/rfc/rfc6266)
