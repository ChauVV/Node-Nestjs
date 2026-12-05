## Mục tiêu

- Khai báo route đúng: method decorator, path param, wildcard, và thứ tự route.
- Đọc dữ liệu request bằng `@Param`, `@Query`, `@Body`, `@Headers`, và chuyển kiểu bằng pipe có sẵn.
- Điều khiển status code, header, redirect mà không phải đụng vào response object.
- Trả file bằng `StreamableFile`, nhận file upload có kiểm tra kích thước và loại file.
- Cấu hình global prefix và versioning cho API.

## Khái niệm

### Route decorator

Đường dẫn của một route là prefix của `@Controller()` ghép với path của method decorator: `@Controller('contracts')` + `@Get(':id')` → `GET /contracts/:id`. Có đủ `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`. Handler có thể trả về giá trị thường, `Promise` hoặc `Observable`. Object và mảng được serialize thành JSON.

Từ Nest 11, adapter Express dùng Express 5 và `path-to-regexp` v8, nên cú pháp path thay đổi: wildcard phải **có tên** (`'files/*path'`, giá trị nhận được là mảng các segment), đoạn tuỳ chọn viết bằng ngoặc nhọn (`'reports{/:year}'`), và các ký tự `?`, `+`, `()` không còn là regex. Route được đăng ký **theo thứ tự khai báo**, và Express chọn route khớp đầu tiên. Vì vậy `@Get(':id')` đứng trước `@Get('expiring')` sẽ "nuốt" luôn `/contracts/expiring`.

### Đọc tham số

| Decorator | Lấy từ | Ghi chú |
|---|---|---|
| `@Param('id')` | `/contracts/:id` | Luôn là string |
| `@Query('page')` | `?page=2` | string, `string[]` khi lặp key (`?tag=a&tag=b`), hoặc `undefined` |
| `@Body()` / `@Body('title')` | body JSON hoặc form | Kiểu TypeScript chỉ là lời hứa, chưa được kiểm tra |
| `@Headers('x-tenant-id')` | header | Không phân biệt hoa thường; decorator này không nhận pipe |
| `@Ip()`, `@HostParam('tenant')` | IP client, subdomain | Sau reverse proxy cần cấu hình `trust proxy` |
| `@Req()`, `@Res()` | Object gốc của platform | Trói code vào Express hoặc Fastify |

Khai báo `id: number` **không** chuyển đổi gì cả, runtime vẫn là string. Muốn chuyển kiểu, dùng pipe gắn vào tham số: `ParseIntPipe`, `ParseUUIDPipe` (có option `version`), `ParseBoolPipe`, `ParseEnumPipe`, `ParseDatePipe`, và `DefaultValuePipe` cho giá trị mặc định. Pipe có sẵn trả 400 khi giá trị sai. Với body hay query nhiều field, dùng DTO và `ValidationPipe` như trong bài Validation, DTO và chuẩn hoá lỗi API.

Express 5 đổi query parser mặc định sang `simple`: `?filter[status]=draft` cho ra key phẳng `"filter[status]"`, không còn object lồng nhau. Nếu cần kiểu cũ, gọi `app.set('query parser', 'extended')` trên `NestExpressApplication`.

### Status code, header, redirect

- Mặc định trả `200`, riêng `POST` trả `201`. Đổi bằng `@HttpCode(HttpStatus.NO_CONTENT)`; với `204`, Nest không gửi body dù handler có trả về giá trị.
- Status phụ thuộc kết quả (404, 409...) thì **ném exception** (`NotFoundException`, `ConflictException`), đừng tự set status.
- Header cố định: `@Header('Cache-Control', 'no-store')`.
- Redirect: `@Redirect(url, 302)`. Handler trả về `{ url, statusCode }` thì giá trị đó ghi đè tham số của decorator.
- Header hoặc cookie động: inject `@Res({ passthrough: true })`, gọi `res.setHeader()`/`res.cookie()`, rồi vẫn `return` dữ liệu như bình thường.

### Vì sao tránh `@Res()` thuần

Inject `@Res()` mà không có `passthrough` nghĩa là bạn nói với Nest: "tôi tự gửi response". Giá trị trả về của handler bị bỏ qua, nên interceptor biến đổi response (bọc `{ data }`, serialize, cache) trở nên vô dụng. Quên `res.send()` ở một nhánh `if` là request treo đến khi client timeout. Code còn bị trói vào API của Express, và unit test phải mock cả response object. Chỉ dùng `@Res()` thuần khi một thư viện thật sự cần object gốc, ví dụ tự stream với logic đặc biệt hoặc proxy.

### Trả file bằng StreamableFile

Trả về `new StreamableFile(stream, { type, disposition, length })` thì Nest tự pipe stream vào response, tự xử lý lỗi stream, và chạy được trên cả Express lẫn Fastify. Interceptor vẫn hoạt động (`ClassSerializerInterceptor` tự bỏ qua `StreamableFile`). Dùng stream để file lớn không phải nạp hết vào RAM (xem bài Streams, pipeline và backpressure). Tên file có dấu tiếng Việt trong `Content-Disposition` phải mã hoá theo RFC 5987: `filename*=UTF-8''<encodeURIComponent(tên)>`, kèm một `filename="..."` ASCII để dự phòng.

### Upload file

Trên Express, Nest dùng multer. `FileInterceptor('file')` parse body `multipart/form-data`, `@UploadedFile()` lấy file. Cài `npm i -D @types/multer` để có kiểu `Express.Multer.File`. Storage mặc định là memory: file nằm trong `file.buffer`.

| Interceptor | Dùng khi | Lấy bằng |
|---|---|---|
| `FileInterceptor('file')` | Một file | `@UploadedFile()` |
| `FilesInterceptor('files', 10)` | Nhiều file cùng một field | `@UploadedFiles()` → mảng |
| `FileFieldsInterceptor([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }])` | Nhiều field khác nhau | `@UploadedFiles()` → object |
| `AnyFilesInterceptor()` | Field bất kỳ | `@UploadedFiles()` |

Kiểm tra file bằng `ParseFilePipe` với `MaxFileSizeValidator` và `FileTypeValidator`. Bản mới của `FileTypeValidator` đọc **magic number** trong nội dung file (qua thư viện `file-type`), không tin `mimetype` do client khai, nên nó cần `file.buffer`. Hai lớp bảo vệ có vai trò khác nhau: `limits.fileSize` của multer dừng đọc ngay khi vượt ngưỡng (trả 413) và bảo vệ RAM; còn `ParseFilePipe` chỉ chạy sau khi đã nhận **trọn** file, để trả lỗi rõ ràng. Luôn đặt cả hai.

### Global prefix và versioning

`app.setGlobalPrefix('api', { exclude: ['health'] })` thêm `/api` trước mọi route, trừ những route bị loại. `app.enableVersioning()` cho phép nhiều phiên bản của cùng một route cùng tồn tại. Gán version bằng `@Controller({ path: 'contracts', version: '2' })` hoặc `@Version('2')` trên method; `VERSION_NEUTRAL` cho route không thuộc version nào.

| Kiểu | Client gửi | Cấu hình |
|---|---|---|
| URI | `GET /api/v2/contracts` | `{ type: VersioningType.URI }` |
| Header | `X-API-Version: 2` | `{ type: VersioningType.HEADER, header: 'X-API-Version' }` |
| Media type | `Accept: application/json;v=2` | `{ type: VersioningType.MEDIA_TYPE, key: 'v=' }` |
| Custom | Tuỳ ý | `{ type: VersioningType.CUSTOM, extractor: (req) => ... }` |

## Ví dụ

API hợp đồng: phân trang, xem chi tiết, tạo, xoá, tải PDF, upload phụ lục, redirect sang dịch vụ ký số, và bản v2. Service lưu dữ liệu như trong bài NestJS: module, controller, provider, DI; ở đây chỉ tập trung vào controller.

```ts
// src/main.ts
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestExpressApplication>(AppModule);
app.setGlobalPrefix('api', { exclude: ['health'] }); // /health nằm ngoài /api
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' }); // /api/v1/...
app.useBodyParser('json', { limit: '1mb' }); // mặc định của Express chỉ 100kb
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

  @Get('expiring') // phải đứng TRƯỚC ':id', nếu không "expiring" bị coi là id
  @Header('Cache-Control', 'max-age=60')
  findExpiring() {
    return this.contracts.findExpiring();
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.contracts.findOne(id); // service ném NotFoundException → 404
  }

  @Post() // 201
  create(
    @Body() body: { title: string }, // chưa validate: xem bài Validation, DTO và chuẩn hoá lỗi API
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const contract = this.contracts.create(tenantId ?? 'default', body.title);
    res.location(`/api/v1/contracts/${contract.id}`); // header động, Nest vẫn gửi giá trị trả về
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
      // tên có dấu: filename* theo RFC 5987, kèm filename ASCII dự phòng
      disposition: `attachment; filename="contract.pdf"; filename*=UTF-8''${encodeURIComponent(`${title}.pdf`)}`,
    });
  }

  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD } })) // vượt → 413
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
    return { url: `https://sign.example.com/envelopes/${id}` }; // ghi đè url của decorator
  }
}
```

Bản v2 đổi phân trang sang cursor, và health check không thuộc version nào:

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

@Controller({ path: 'health', version: VERSION_NEUTRAL }) // không /api (exclude), không /v1
export class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}
```

Thử bằng curl:

```bash
curl -i 'localhost:3000/api/v1/contracts?page=abc'
# 400 {"message":"Validation failed (numeric string is expected)","error":"Bad Request","statusCode":400}
curl -i -X DELETE localhost:3000/api/v1/contracts/not-a-uuid
# 400 {"message":"Validation failed (uuid is expected)",...}
curl -OJ localhost:3000/api/v1/contracts/$ID/file   # -J: lấy tên file từ Content-Disposition
curl -F 'file=@scan.pdf' localhost:3000/api/v1/contracts/$ID/attachments   # 201
curl -F 'file=@setup.exe;type=application/pdf' localhost:3000/api/v1/contracts/$ID/attachments
# 400 Validation failed (current file type is application/x-msdownload, expected type is ...)
curl -i localhost:3000/health   # 200, không có /api, không có /v1
```

## Lỗi thường gặp

- **`@Get(':id')` khai báo trước `@Get('expiring')`.** Request `/contracts/expiring` vào `findOne` với `id = 'expiring'`. Sắp lại thứ tự. Nest 12 còn có option `routeConflictPolicy: { shadow: 'warn' }` của `NestFactory.create()` để cảnh báo route bị che lúc khởi động, và `routeResolutionStrategy: 'specificity'` để đăng ký route tĩnh trước route có tham số.
- **Tin vào kiểu TypeScript**: `@Param('id') id: number` vẫn là string, nên `id === 42` luôn `false`. Dùng `ParseIntPipe`.
- **Dùng `@Res()` thuần rồi vừa `res.json()` vừa `return`**, hoặc quên gửi response ở một nhánh. Dùng `passthrough: true` khi chỉ cần header hay cookie.
- **Wildcard kiểu cũ** `@Get('files/*')` hay `forRoutes('*')` trên Nest 11+. Express 5 bắt buộc đặt tên: `'files/*path'`, `'{*splat}'`.
- **Chỉ dùng `ParseFilePipe` mà không đặt `limits.fileSize` cho multer.** File 2 GB vẫn được đọc hết vào RAM rồi mới bị từ chối. File lớn thì dùng disk storage, hoặc cho client upload thẳng lên S3 (xem bài Upload và xử lý ảnh: S3 presigned URL, queue, worker).
- **Tin `file.mimetype`, đuôi file hoặc `originalname` do client gửi.** Kiểm tra magic number, và không bao giờ dùng `originalname` làm đường dẫn lưu file (path traversal). Tự sinh tên file.
- **Đọc `query.filter.status`** sau khi lên Express 5 và nhận `undefined`, vì query parser mặc định là `simple`.

## Câu hỏi phỏng vấn

**1. Vì sao không nên inject `@Res()` trong controller? Khi nào được dùng?**

> Gợi ý: Khi có `@Res()` không passthrough, Nest không gửi giá trị trả về nữa: interceptor biến đổi response mất tác dụng, dễ quên gửi response làm request treo, code bị trói vào Express hoặc Fastify, test phải mock response. `@Res({ passthrough: true })` cho phép set header hoặc cookie mà vẫn để Nest gửi kết quả. `@Res()` thuần chỉ hợp lý khi thư viện cần object gốc (proxy, stream tuỳ biến). Trả file thì dùng `StreamableFile`.

**2. `@Param('id') id: number`: giá trị lúc runtime có kiểu gì? Làm sao để có number thật?**

> Gợi ý: Vẫn là string, vì annotation của TypeScript bị xoá khi biên dịch và path param luôn là chuỗi. Dùng `@Param('id', ParseIntPipe)`. Pipe kiểm tra và chuyển kiểu, sai thì ném `BadRequestException` (400) trước khi handler chạy. Với DTO, `ValidationPipe` có `transform: true` dùng metadata kiểu để chuyển đổi.

**3. Bạn kiểm tra file upload thế nào cho an toàn?**

> Gợi ý: (1) Giới hạn kích thước ở tầng parse (`limits.fileSize` của multer) để không đọc file khổng lồ vào RAM. (2) Kiểm tra loại file bằng nội dung (magic number), không tin `Content-Type` hay đuôi file. `FileTypeValidator` của Nest bản mới làm việc này. (3) Tự sinh tên file khi lưu, không dùng `originalname`. (4) File lớn: presigned URL cho client upload thẳng lên object storage, xử lý bất đồng bộ bằng queue. (5) Có thể quét virus và giới hạn số file mỗi request.

**4. So sánh các kiểu versioning API. Bạn chọn kiểu nào?**

> Gợi ý: URI (`/v2/...`) dễ thấy, dễ cache, dễ thử bằng trình duyệt, nên phổ biến nhất cho API public. Header (`X-API-Version`) giữ URL sạch nhưng khó debug, và CDN cần `Vary`. Media type (`Accept: application/json;v=2`) đúng tinh thần REST nhất nhưng ít client hỗ trợ tốt. Trong Nest, cả ba bật bằng `enableVersioning()`, kèm `defaultVersion` và `VERSION_NEUTRAL` cho route như health check.

**5. Trả về một file PDF 500 MB từ controller thế nào?**

> Gợi ý: Không `readFile` cả file vào RAM. Tạo `createReadStream` và trả `new StreamableFile(stream, { type, length, disposition })`. Nest pipe stream vào response, có backpressure, và đóng stream khi client ngắt kết nối. Đặt `Content-Length` để client hiện tiến độ, và mã hoá tên file có dấu bằng `filename*`. Nếu file nằm trên S3, tốt hơn là redirect sang presigned URL để server không phải trung chuyển dữ liệu.

**6. Hai route `GET /users/me` và `GET /users/:id` trong cùng controller. Có vấn đề gì?**

> Gợi ý: Express khớp theo thứ tự đăng ký, Nest đăng ký theo thứ tự khai báo method. Nếu `:id` đứng trước thì `/users/me` vào handler `:id` với `id = 'me'`, và có thể nổ 400 từ `ParseUUIDPipe` hoặc query sai. Sửa bằng cách đặt route tĩnh lên trước. Nest 12 có `routeConflictPolicy` để phát hiện route bị che và `routeResolutionStrategy: 'specificity'` để tự sắp xếp.

## Bài tập

1. Thêm `GET /contracts/search?q=&status=` với `status` dùng `ParseEnumPipe` và `q` không bắt buộc. Thử truyền sai `status` và xem lỗi.
2. Viết endpoint upload tối đa 5 ảnh (`FilesInterceptor`), mỗi ảnh tối đa 2 MB, chỉ PNG/JPEG. Viết test e2e bằng supertest với `.attach()` cho trường hợp hợp lệ, file quá lớn và file giả mạo `Content-Type`.
3. Cho `GET /contracts/:id/file` hỗ trợ tên file tiếng Việt. Kiểm tra bằng `curl -OJ` và bằng trình duyệt.
4. Chuyển versioning từ URI sang header `X-API-Version`, giữ nguyên `/health`. Ghi lại những gì client phải thay đổi.
5. Bật `routeConflictPolicy: { shadow: 'error' }`, cố tình đặt `@Get(':id')` trước `@Get('expiring')`, và quan sát app khởi động.

## Đọc thêm

- [NestJS: Controllers](https://docs.nestjs.com/controllers)
- [NestJS: Pipes (built-in pipes)](https://docs.nestjs.com/pipes)
- [NestJS: File upload](https://docs.nestjs.com/techniques/file-upload)
- [NestJS: Streaming files](https://docs.nestjs.com/techniques/streaming-files)
- [NestJS: Versioning](https://docs.nestjs.com/techniques/versioning)
- [NestJS: Migration guide (Express 5 routes)](https://docs.nestjs.com/migration-guide)
- [RFC 6266: Content-Disposition](https://www.rfc-editor.org/rfc/rfc6266)
