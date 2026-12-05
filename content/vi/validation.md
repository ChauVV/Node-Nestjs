## Mục tiêu

- Hiểu vì sao type của TypeScript không bảo vệ được gì lúc runtime, và vì sao phải validate ở biên.
- Viết DTO bằng class-validator và class-transformer: field lồng nhau, mảng, query string, DTO cho PATCH.
- Cấu hình `ValidationPipe` đúng: `whitelist`, `forbidNonWhitelisted`, `transform`, và biết bẫy của từng option.
- Dùng Zod (qua chuẩn Standard Schema) như một lựa chọn thay thế, và biết khi nào chọn cái nào.
- Viết một exception filter global trả **mọi** lỗi theo một format duy nhất: RFC 9457 Problem Details.

## Khái niệm

Bài NestJS cơ bản để lại một dòng comment `// body chưa được validate`. Bài Request lifecycle cho biết pipe là chỗ để validate và filter là chỗ để định dạng lỗi. Bài này lấp hai chỗ trống đó.

### Type của TypeScript không tồn tại lúc runtime

`@Body() dto: CreateContractDto` chỉ là lời hứa với compiler. Sau khi biên dịch, client gửi gì thì `dto` nhận nấy: `{ "title": 123, "status": "signed", "firmId": 999 }`. Mọi dữ liệu đi qua **biên** của hệ thống đều phải coi là `unknown`: body, query, header, message từ queue, webhook, file upload, kể cả response của API ngoài hay output của LLM.

Nguyên tắc "parse, don't validate": ở biên, biến `unknown` thành một giá trị **đã được kiểm chứng và đúng kiểu**, một lần duy nhất. Code phía trong (service, repository) được phép tin kiểu dữ liệu mà không phải kiểm tra lại.

### ValidationPipe làm gì

1. Đọc metatype của tham số (từ metadata `design:paramtypes`). Nếu không có, hoặc là kiểu có sẵn (`String`, `Number`, `Boolean`, `Array`, `Object`...), pipe bỏ qua. Vì vậy DTO phải là **class**: `interface` hay `type` biến thành `Object` lúc runtime và không được validate gì cả.
2. Gọi `plainToInstance(Dto, body)` của class-transformer: biến plain object thành instance, áp dụng `@Type()` và `@Transform()`.
3. Gọi `validate(instance)` của class-validator: chạy các decorator `@IsString()`, `@Length()`, `@IsEmail()`...
4. Có lỗi thì gọi `exceptionFactory(errors)`. Mặc định là `BadRequestException` với `message: string[]`. Không có lỗi thì trả về instance (nếu bật `transform`) hoặc giá trị gốc.

### Các option quan trọng

| Option | Tác dụng | Khuyên dùng |
|---|---|---|
| `whitelist: true` | Xoá mọi field không có decorator validate nào | Luôn bật, để chặn mass assignment |
| `forbidNonWhitelisted: true` | Không xoá lặng lẽ mà trả 400 khi có field lạ | Bật, để client biết ngay mình gửi sai tên field |
| `transform: true` | Trả về instance của DTO (có giá trị mặc định), chuyển `@Param`/`@Query` kiểu `number` theo type khai báo | Bật |
| `transformOptions.enableImplicitConversion` | Tự chuyển kiểu theo type TS mà không cần `@Type()` | Cẩn thận: `'false'` thành `true` |
| `exceptionFactory` | Tự quyết định exception được ném ra | Dùng để chuẩn hoá format lỗi |

Vì sao `whitelist` quan trọng: service rất hay viết `Object.assign(contract, dto)` hay `repo.save({ ...dto, firmId })`. Không có whitelist, client chỉ cần gửi thêm `"status": "signed"` hay `"ownerId": 1` là dữ liệu đó đi thẳng vào DB. Đây là lỗ hổng **mass assignment**, thuộc nhóm API3:2023 Broken Object Property Level Authorization của OWASP.

### Query string và param: mọi thứ đều là string

`?page=2&signed=false` tới server là `{ page: '2', signed: 'false' }`. Với `@Param('id') id: number` và `transform: true`, Nest tự chuyển kiểu nguyên thuỷ. Với DTO cho query, số cần `@Type(() => Number)`, ví dụ `@IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;`. Boolean phải tự viết `@Transform(({ value }) => value === 'true' ? true : value === 'false' ? false : value)`, vì `Boolean('false') === true`. Luôn đặt `@Max()` cho `limit`, nếu không thì `?limit=1000000` sẽ kéo cả bảng về.

### Zod và Standard Schema

class-validator đặt rule lên class: DTO vừa là type vừa là rule. Zod đi theo chiều ngược lại: bạn viết **schema**, còn type được suy ra bằng `z.infer`. Zod, Valibot, ArkType đều cài đặt chung một chuẩn là **Standard Schema**. NestJS 12 có sẵn `StandardSchemaValidationPipe` và cho phép truyền schema thẳng vào decorator: `@Body({ schema })`.

| | class-validator | Zod |
|---|---|---|
| Nguồn sự thật | Class + decorator | Schema, type suy ra từ schema |
| Field lạ | `whitelist` / `forbidNonWhitelisted` | `z.object` bỏ field lạ, `z.strictObject` báo lỗi |
| Chuyển kiểu | `@Type()`, `@Transform()` | `z.coerce.number()`, `.transform()` |
| Dùng chung với frontend | Khó (cần decorator, reflect-metadata) | Dễ: một schema cho cả form và API |
| OpenAPI | `@nestjs/swagger` đọc được DTO | Cần thêm công cụ, ví dụ `z.toJSONSchema()` |

### Một format lỗi cho cả API: RFC 9457

Mặc định Nest trả `{ statusCode, message, error }`, trong đó `message` lúc là string, lúc là mảng. Lỗi ở pipe, guard, service, DB mỗi nơi một kiểu, và frontend phải viết `if` cho từng trường hợp. Cách làm đúng: một exception filter global (`@Catch()` không tham số, đăng ký bằng `APP_FILTER`) chuyển **mọi** lỗi về một format. RFC 9457 "Problem Details for HTTP APIs" (thay thế RFC 7807) là chuẩn có sẵn, với content-type `application/problem+json`:

| Field | Ý nghĩa |
|---|---|
| `type` | URI định danh loại lỗi. Dùng `about:blank` nếu lỗi không có ý nghĩa gì thêm ngoài HTTP status |
| `title` | Mô tả ngắn, giống nhau cho mọi lần xảy ra cùng loại lỗi |
| `status` | HTTP status, lặp lại trong body cho tiện log và debug |
| `detail` | Giải thích cho riêng lần xảy ra này |
| `instance` | URI của lần xảy ra, thường là path của request |
| Field mở rộng | Tự thêm: `code` cho máy đọc, `errors` cho lỗi từng field, `requestId` để tra log |

## Ví dụ

Cài đặt: `npm i class-validator class-transformer @nestjs/mapped-types`. DTO cho tạo và sửa hợp đồng:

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
  @Type(() => PartyDto) // biến từng phần tử thành PartyDto, thiếu dòng này thì rule bên trong không chạy
  parties: PartyDto[];

  @IsOptional() @IsDateString({ strict: true }) // '2026-12-31'
  expiresAt?: string;
}

// PATCH: mọi field thành optional nhưng giữ nguyên rule
export class UpdateContractDto extends PartialType(CreateContractDto) {}
```

Pipe global với `exceptionFactory` riêng. Cây lỗi lồng nhau của class-validator được làm phẳng thành `parties.1.email`:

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

Filter chuyển mọi lỗi thành problem details. Header `x-request-id` do `RequestIdMiddleware` của bài Request lifecycle đặt vào response:

```ts
// src/common/problem-details.filter.ts
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppError } from './app-error.js'; // lỗi domain có code, status (bài Xử lý lỗi)
import { ValidationFailedException, type FieldError } from './validation.js';

interface Problem { type: string; title: string; status: number; detail?: string; code: string; errors?: FieldError[] }
const PROBLEMS = 'https://api.example.com/problems/';

function toProblem(err: unknown): Problem {
  if (err instanceof ValidationFailedException) {
    return {
      type: `${PROBLEMS}validation-failed`, title: 'Dữ liệu không hợp lệ', status: 400,
      detail: `${err.errors.length} lỗi ở dữ liệu gửi lên`, code: 'VALIDATION_FAILED', errors: err.errors,
    };
  }
  if (err instanceof AppError) {
    return { type: `${PROBLEMS}${err.code.toLowerCase()}`, title: err.message, status: err.status, code: err.code };
  }
  if (err instanceof HttpException) {
    const status = err.getStatus();
    return { type: 'about:blank', title: err.message, status, code: HttpStatus[status] ?? 'HTTP_ERROR' }; // 404 → NOT_FOUND
  }
  // Lỗi lạ là bug hoặc sự cố hạ tầng: không lộ message, stack, câu SQL cho client
  return { type: 'about:blank', title: 'Internal Server Error', status: 500, code: 'INTERNAL_ERROR' };
}

@Catch() // không truyền class: bắt mọi thứ, kể cả TypeError hay lỗi DB
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    const problem = toProblem(exception);
    if (problem.status >= 500) this.logger.error(exception); // stack và cause chỉ nằm trong log

    res.status(problem.status).type('application/problem+json')
      .json({ ...problem, instance: req.originalUrl, requestId: res.getHeader('x-request-id') });
  }
}
```

Đăng ký cả hai trong `providers` của `AppModule`: `{ provide: APP_PIPE, useValue: validationPipe }` và `{ provide: APP_FILTER, useClass: ProblemDetailsFilter }`. Không dùng `app.useGlobalX()` trong `main.ts`, để test e2e (bài Testing) cũng có đủ pipe và filter.

Gửi một request sai ở nhiều chỗ, có thêm field lạ `isAdmin`:

```bash
curl -i localhost:3000/contracts -H 'content-type: application/json' \
  -d '{"title":"NDA","type":"loan","isAdmin":true,"parties":[{"name":"Công ty A","email":"legal@a.vn"},{"name":"B","email":"not-an-email"}]}'
# HTTP/1.1 400 Bad Request
# Content-Type: application/problem+json; charset=utf-8
```

```json
{
  "type": "https://api.example.com/problems/validation-failed",
  "title": "Dữ liệu không hợp lệ",
  "status": 400,
  "detail": "4 lỗi ở dữ liệu gửi lên",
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

`GET /contracts/abc` với `ParseIntPipe` trả `{ "type": "about:blank", "status": 400, "code": "BAD_REQUEST", ... }`, còn route ném `TypeError` trả 500 `INTERNAL_ERROR` mà không lộ message. Mọi lỗi đều có chung một hình dạng.

Cùng request đó viết bằng Zod (`npm i zod`). Lỗi được chuyển về cùng `ValidationFailedException`, nên client không thấy khác biệt:

```ts
// src/contracts/contracts.schemas.ts
import { z } from 'zod';

export const createContractSchema = z.strictObject({ // field lạ → lỗi, giống forbidNonWhitelisted
  title: z.string().trim().min(3).max(200),
  type: z.enum(['nda', 'service', 'employment']),
  parties: z.array(z.strictObject({ name: z.string().min(2), email: z.email() })).min(2).max(10),
  expiresAt: z.iso.date().optional(),
});
export type CreateContractInput = z.infer<typeof createContractSchema>; // type suy ra từ schema

// src/app.module.ts (trích): thêm một APP_PIPE cho các tham số có `schema`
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

Trong controller: `create(@Body({ schema: createContractSchema }) body: CreateContractInput)`. Hai pipe sống chung được: `ValidationPipe` bỏ qua tham số có metatype `Object` (type của Zod là type alias, lúc runtime chỉ còn `Object`), còn `StandardSchemaValidationPipe` chỉ chạy khi tham số có `schema`.

## Lỗi thường gặp

- **DTO là `interface` hoặc `type`.** Metatype lúc runtime là `Object`, `ValidationPipe` bỏ qua, và mọi thứ client gửi đều lọt vào.
- **Quên `@Type(() => PartyDto)` cho field lồng nhau.** Phần tử vẫn là plain object. Tuỳ option `forbidUnknownValues`, nó hoặc lọt qua mà không được validate, hoặc sinh lỗi khó hiểu `unknownValue` ("an unknown value was passed to the validate function").
- **Bật `enableImplicitConversion` rồi nhận boolean từ query.** `Boolean('false')` là `true`, nên `?signed=false` thành `signed: true` và vẫn qua `@IsBoolean()`.
- **Tưởng `@IsOptional()` chỉ cho phép "không gửi".** Nó cho qua cả `null`. `{ "expiresAt": null }` hợp lệ và có thể ghi NULL đè lên dữ liệu cũ khi PATCH. Muốn cấm `null` thì dùng `@ValidateIf((_, v) => v !== undefined)` thay cho `@IsOptional()`.
- **Không giới hạn kích thước.** Mảng 100.000 phần tử, string 10MB, `?limit=1000000`. Đặt `@ArrayMaxSize`, `@MaxLength`, `@Max`, và giữ giới hạn body của body parser (Express mặc định 100kb).
- **Đăng ký pipe/filter bằng `app.useGlobalPipes()` trong `main.ts`.** Test e2e dựng app bằng `Test.createTestingModule` sẽ thiếu chúng và kết quả khác production.
- **Filter `@Catch()` trả `exception.message` cho mọi lỗi**, làm lộ câu SQL, đường dẫn file, tên bảng. Hoặc gọi `exception.getStatus()` mà không kiểm tra `instanceof HttpException`, khiến chính filter bị lỗi.

## Câu hỏi phỏng vấn

**1. Đã dùng TypeScript, vì sao vẫn phải validate lúc runtime? `ValidationPipe` hoạt động thế nào?**

> Gợi ý: Type bị xoá khi biên dịch, `@Body() dto: CreateContractDto` chỉ là chú thích cho compiler. Dữ liệu từ ngoài (HTTP, queue, webhook, API ngoài, LLM) thực chất là `unknown`. `ValidationPipe` đọc metatype qua `design:paramtypes` (nên DTO phải là class), gọi `plainToInstance` rồi `validate`, có lỗi thì gọi `exceptionFactory` (mặc định 400). Validate một lần ở biên để code phía trong tin được kiểu dữ liệu: "parse, don't validate".

**2. `whitelist`, `forbidNonWhitelisted` và `transform` làm gì? Mass assignment là gì?**

> Gợi ý: `whitelist` xoá field không có decorator. `forbidNonWhitelisted` biến việc đó thành lỗi 400. `transform` trả về instance DTO và chuyển kiểu cho param/query. Mass assignment: client gửi thêm field nhạy cảm (`role`, `status`, `firmId`) và service copy nguyên object vào entity bằng spread hay `Object.assign`. Phòng bằng whitelist, DTO riêng cho từng use case (không dùng entity làm DTO), và gán field tường minh ở service.

**3. Lỗi validation nên trả 400 hay 422? Bạn thiết kế format lỗi chung thế nào?**

> Gợi ý: Cả hai đều phổ biến. 400 là mặc định của Nest. 422 Unprocessable Content (RFC 9110) nghĩa là body đúng cú pháp nhưng sai về ngữ nghĩa, được GitHub API, Rails, Laravel dùng. Quan trọng hơn là nhất quán và có tài liệu. Format: RFC 9457 problem details với `type`, `title`, `status`, `detail`, `instance`, cộng thêm `code` ổn định cho máy đọc, `errors[]` theo field để frontend hiện lỗi cạnh ô nhập, `requestId` để tra log. Content-type là `application/problem+json`.

**4. Rule nào đặt ở DTO, rule nào đặt ở service?**

> Gợi ý: DTO kiểm tra hình dạng và ràng buộc tĩnh của một request: kiểu, độ dài, định dạng, enum, quan hệ giữa các field trong cùng request (ngày hết hạn sau ngày ký, dùng custom validator). Service kiểm tra luật cần trạng thái hoặc DB: hợp đồng đã ký thì không được sửa (409), mã hợp đồng không được trùng (unique constraint → 409), user có quyền trên firm đó (403/404). Đừng query DB trong validator của DTO: khó test, giấu I/O trong pipe, và vẫn có race giữa lúc kiểm tra và lúc ghi. Constraint trong DB luôn là tuyến phòng thủ cuối.

**5. Exception filter global của bạn xử lý những gì? Làm sao để không lộ thông tin nội bộ?**

> Gợi ý: `@Catch()` bắt mọi thứ, đăng ký bằng `APP_FILTER` để có DI và có hiệu lực cả trong test e2e. Map lỗi validation thành 400 kèm `errors`, `AppError` theo `status`/`code` của nó, `HttpException` theo status, còn lại thành 500 chung chung. Log lỗi 5xx kèm stack, `cause`, requestId. Client chỉ nhận `code` và message an toàn. Nếu app có cả WebSocket hay microservice, kiểm tra `host.getType()` trước khi gọi `switchToHttp()`.

## Bài tập

1. Thêm route `PATCH /contracts/:id` dùng `UpdateContractDto`. Gửi `{}`, `{ "parties": [] }` và `{ "expiresAt": null }`. Giải thích kết quả của từng request.
2. Viết custom decorator `@IsAfter('signedAt')` bằng `registerDecorator` để bắt buộc `expiresAt` phải sau `signedAt`.
3. Mở rộng filter: lỗi Postgres có `code === '23505'` (unique_violation) trả 409 với `code: 'DUPLICATE'`. Lấy tên constraint từ `err.constraint` nhưng không trả câu SQL cho client.
4. Viết lại `CreateContractDto` bằng Zod và `@Body({ schema })`. So sánh message lỗi và số dòng code. Thử xuất JSON Schema bằng `z.toJSONSchema()`.

## Đọc thêm

- [NestJS: Validation](https://docs.nestjs.com/techniques/validation)
- [NestJS: Pipes](https://docs.nestjs.com/pipes)
- [NestJS: Exception filters](https://docs.nestjs.com/exception-filters)
- [class-validator](https://github.com/typestack/class-validator)
- [Zod](https://zod.dev/)
- [Standard Schema](https://standardschema.dev/)
- [RFC 9457: Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
- [OWASP API3:2023 Broken Object Property Level Authorization](https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/)
