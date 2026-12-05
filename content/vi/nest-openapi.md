## Mục tiêu

- Hiểu OpenAPI là gì và vì sao một spec máy đọc được có giá trị hơn tài liệu viết tay.
- Sinh tài liệu từ code bằng `@nestjs/swagger`: `DocumentBuilder`, `SwaggerModule.setup`, các decorator `@Api*`.
- Bật CLI plugin để bớt decorator lặp lại, và dùng mapped type của `@nestjs/swagger`.
- Mô tả được response dạng generic (phân trang), auth bằng bearer token, upload file.
- Sinh client có kiểu từ spec, và giữ cho tài liệu luôn **đúng** với code.

## Khái niệm

### OpenAPI và Swagger

**OpenAPI** là đặc tả (JSON hoặc YAML) mô tả một HTTP API: các path, tham số, body, response, schema dữ liệu, cơ chế xác thực. **Swagger** là tên cũ của đặc tả và là tên bộ công cụ quanh nó (Swagger UI, Swagger Editor). Một spec máy đọc được mang lại nhiều thứ hơn một trang tài liệu:

| Dùng spec để | Ví dụ |
|---|---|
| Tài liệu tương tác | Swagger UI, Scalar, Redoc: đọc và gọi thử API ngay trên trình duyệt |
| Sinh client có kiểu | `openapi-typescript`, Orval, `@hey-api/openapi-ts`, OpenAPI Generator |
| Phát hiện breaking change | So sánh spec giữa hai commit bằng `oasdiff` trong CI |
| Mock và contract test | Prism dựng mock server; kiểm tra response thật có khớp schema |
| Tích hợp | Import vào Postman, API gateway, công cụ AI agent |

`@nestjs/swagger` sinh spec **từ chính code**: đọc metadata route của controller (bài NestJS là gì: CLI, cấu trúc project và decorator đã giải thích cơ chế), cộng thêm metadata từ các decorator `@Api*` và DTO. Spec sinh ra theo OpenAPI 3.0.

### Dựng tài liệu

`DocumentBuilder` mô tả thông tin chung (tên, version, server, cơ chế auth). `SwaggerModule.setup('docs', app, factory)` phục vụ UI tại `/docs`, spec JSON tại `/docs-json` và YAML tại `/docs-yaml`. Truyền một **factory** thay vì document để spec chỉ được sinh khi có người mở lần đầu. Hai điểm cần nhớ:

- Gọi `setup()` **sau** `setGlobalPrefix()` và `enableVersioning()`, để path trong spec có `/api/v1`. Bản thân trang `/docs` không nhận global prefix, trừ khi bật `useGlobalPrefix: true`.
- Route của Swagger được gắn thẳng vào HTTP adapter, **không** đi qua guard của Nest. Chỉ bật ngoài production, hoặc tự bảo vệ bằng middleware (basic auth, IP nội bộ).

### Các decorator hay dùng

| Decorator | Gắn lên | Tác dụng |
|---|---|---|
| `@ApiTags('contracts')` | Controller | Nhóm endpoint trên UI |
| `@ApiOperation({ summary })` | Method | Mô tả ngắn của endpoint |
| `@ApiProperty()` / `@ApiPropertyOptional()` | Property của DTO | Kiểu, ví dụ, ràng buộc, enum, bắt buộc hay không |
| `@ApiOkResponse({ type })`, `@ApiCreatedResponse()`, `@ApiNotFoundResponse()`... | Method | Response theo từng status code (cách viết gọn của `@ApiResponse({ status })`) |
| `@ApiBearerAuth()` | Controller hoặc method | Đánh dấu cần token; tên phải khớp với `addBearerAuth()` |
| `@ApiQuery()`, `@ApiParam()` | Method | Mô tả tham số khi không suy ra được |
| `@ApiConsumes('multipart/form-data')` + `@ApiBody()` | Method | Upload file |
| `@ApiExtraModels()` + `getSchemaPath()` | Method hoặc class | Tham chiếu schema trong response generic |
| `@ApiHideProperty()`, `@ApiExcludeEndpoint()` | Property, method | Ẩn khỏi tài liệu |

TypeScript không giữ metadata cho generic, union hay interface. Vì vậy mảng phải khai báo `type: [String]`, enum nên có `enumName` để thành schema dùng lại được (client sinh ra có kiểu enum riêng), quan hệ vòng dùng `type: () => PartyDto`, còn response kiểu `Paginated<T>` phải ghép bằng `getSchemaPath`.

### CLI plugin

Viết `@ApiProperty()` cho từng field thì nhàm chán và dễ quên. Thêm plugin vào `nest-cli.json`, và lúc `nest build`/`nest start`, plugin đọc AST của TypeScript để tự thêm metadata:

- Mọi property trong file `*.dto.ts`, `*.entity.ts` được thêm `@ApiProperty()`; dấu `?` thành `required: false`; giá trị khởi tạo thành `default`.
- Kiểu mảng và enum được suy ra.
- Với `classValidatorShim`, ràng buộc của class-validator (`@MaxLength`, `@Min`...) được đưa vào schema.
- Với `introspectComments`, comment JSDoc thành `description` và `example`.
- Response của mỗi endpoint được suy ra từ kiểu trả về của method trong `*.controller.ts`.

Plugin là một **transformer của trình biên dịch**, nên chỉ chạy khi build qua Nest CLI. Test chạy bằng Vitest/Jest, hay builder SWC, cần cấu hình thêm (SWC: `nest start -b swc --type-check`). File DTO đặt tên sai hậu tố sẽ không được xử lý.

### Mapped type từ @nestjs/swagger

`PartialType`, `PickType`, `OmitType`, `IntersectionType` tạo DTO mới từ DTO có sẵn. Bài Validation, DTO và chuẩn hoá lỗi API import chúng từ `@nestjs/mapped-types`, bản đó chỉ chép metadata của class-validator. Khi dùng Swagger, hãy import từ **`@nestjs/swagger`**: các hàm cùng tên ở đây chép cả metadata validation lẫn metadata của Swagger. Import nhầm thì `UpdateContractDto` hiện ra trong tài liệu như một object rỗng.

### Giữ tài liệu trung thực

Tài liệu sai còn tệ hơn không có tài liệu. Vài nguyên tắc:

1. Sinh spec từ code, không viết tay rồi để hai bên trôi khỏi nhau.
2. Mỗi exception mà handler có thể ném (404, 409, 422) phải có decorator response tương ứng.
3. Sinh client từ spec và dùng nó trong frontend hoặc e2e test: khi spec sai, code biên dịch không qua.
4. Xuất `openapi.json` trong CI và so với nhánh chính bằng `oasdiff breaking` để chặn breaking change vô tình.
5. Có thể kiểm tra response thật trong e2e test theo schema (ví dụ dùng Ajv với spec đã xuất).

## Ví dụ

Cài đặt: `npm i @nestjs/swagger`. Bật plugin trong `nest-cli.json`:

```json
{
  "$schema": "https://json.schemastore.org/nest-cli",
  "collection": "@nestjs/schematics",
  "sourceRoot": "src",
  "compilerOptions": {
    "deleteOutDir": true,
    "plugins": [{ "name": "@nestjs/swagger", "options": { "introspectComments": true } }]
  }
}
```

```ts
// src/main.ts
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
app.setGlobalPrefix('api');
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

if (process.env.NODE_ENV !== 'production') {
  const config = new DocumentBuilder()
    .setTitle('Contracts API')
    .setDescription('Quản lý hợp đồng pháp lý')
    .setVersion('1.0')
    .addBearerAuth() // security scheme tên "bearer"
    .build();
  SwaggerModule.setup('docs', app, () =>
    SwaggerModule.createDocument(app, config, {
      // operationId gọn: client sinh ra có hàm Contracts_findOne thay vì ContractsController_findOne_v1
      operationIdFactory: (controllerKey: string, methodKey: string) =>
        `${controllerKey.replace(/Controller$/, '')}_${methodKey}`,
    }),
  );
}
await app.listen(process.env.PORT ?? 3000); // UI: /docs, spec: /docs-json
```

DTO. Nhờ plugin, field đơn giản không cần decorator; chỉ thêm `@ApiProperty` khi cần thông tin mà kiểu TypeScript không thể hiện:

```ts
// src/contracts/dto/contract.dto.ts
import { ApiProperty, OmitType, PartialType } from '@nestjs/swagger';

export enum ContractStatus {
  Draft = 'draft',
  Signed = 'signed',
}

export class ContractDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  /** Tiêu đề hiển thị cho khách hàng @example "Hợp đồng dịch vụ pháp lý" */
  title: string;

  @ApiProperty({ enum: ContractStatus, enumName: 'ContractStatus' }) // schema enum dùng lại được
  status: ContractStatus;

  @ApiProperty({ type: String, format: 'date', nullable: true }) // union với null: plugin không đoán được
  expiresAt: string | null;

  tags?: string[]; // plugin: kiểu mảng string, required: false
}

// Import từ @nestjs/swagger để chép cả metadata Swagger
export class CreateContractDto extends OmitType(ContractDto, ['id', 'status'] as const) {}
export class UpdateContractDto extends PartialType(CreateContractDto) {}
```

Response phân trang dạng generic, đóng gói thành decorator dùng lại được (kỹ thuật `applyDecorators` sẽ đi sâu trong bài Dynamic module, custom decorator và metadata):

```ts
// src/common/api-paginated-response.decorator.ts
import { applyDecorators, type Type } from '@nestjs/common';
import { ApiExtraModels, ApiOkResponse, ApiProperty, getSchemaPath } from '@nestjs/swagger';

export class PageMetaDto {
  @ApiProperty({ example: 1 }) page: number;
  @ApiProperty({ example: 42 }) total: number;
}

export const ApiPaginatedResponse = <T extends Type<unknown>>(model: T) =>
  applyDecorators(
    ApiExtraModels(PageMetaDto, model), // đăng ký schema để $ref trỏ tới được
    ApiOkResponse({
      schema: {
        properties: {
          items: { type: 'array', items: { $ref: getSchemaPath(model) } },
          meta: { $ref: getSchemaPath(PageMetaDto) },
        },
        required: ['items', 'meta'],
      },
    }),
  );
```

```ts
// src/contracts/contracts.controller.ts
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import {
  ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiNotFoundResponse,
  ApiOkResponse, ApiOperation, ApiQuery, ApiTags,
} from '@nestjs/swagger';
import { ApiPaginatedResponse } from '../common/api-paginated-response.decorator.js';
import { ContractDto, CreateContractDto, UpdateContractDto } from './dto/contract.dto.js';
import { ContractsService } from './contracts.service.js';

@ApiTags('contracts')
@ApiBearerAuth() // khớp với addBearerAuth(): UI hiện nút Authorize và gửi header Authorization
@Controller('contracts')
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiPaginatedResponse(ContractDto)
  findAll(@Query('page') page = '1') {
    return this.contracts.findAll(Number(page));
  }

  @Get(':id')
  @ApiOkResponse({ type: ContractDto })
  @ApiNotFoundResponse({ description: 'Không tìm thấy hợp đồng' }) // khớp với NotFoundException trong service
  findOne(@Param('id', ParseUUIDPipe) id: string): ContractDto {
    return this.contracts.findOne(id);
  }

  @Post()
  @ApiOperation({ summary: 'Tạo hợp đồng nháp' })
  @ApiCreatedResponse({ type: ContractDto })
  @ApiConflictResponse({ description: 'Trùng tiêu đề trong cùng khách hàng' })
  create(@Body() dto: CreateContractDto): ContractDto {
    return this.contracts.create(dto);
  }

  @Patch(':id')
  @ApiOkResponse({ type: ContractDto })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateContractDto): ContractDto {
    return this.contracts.update(id, dto);
  }
}
```

Xuất spec ra file để CI kiểm tra và frontend sinh client:

```ts
// src/scripts/export-openapi.ts (chạy sau khi build: node dist/scripts/export-openapi.js)
import { writeFile } from 'node:fs/promises';
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from '../app.module.js';

const app = await NestFactory.create(AppModule, { logger: false });
app.setGlobalPrefix('api'); // phải giống main.ts, nếu không path trong spec sẽ sai
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
const config = new DocumentBuilder().setTitle('Contracts API').setVersion('1.0').addBearerAuth().build();
const document = SwaggerModule.createDocument(app, config);
await writeFile('openapi.json', JSON.stringify(document, null, 2));
await app.close();
```

```bash
# Backend (CI): xuất spec và chặn breaking change so với nhánh main
node dist/scripts/export-openapi.js
oasdiff breaking openapi.main.json openapi.json --fail-on ERR

# Frontend: sinh type từ spec, gọi API qua client có kiểu
npx openapi-typescript openapi.json -o src/api/schema.d.ts
npm i openapi-fetch
```

```ts
// web/src/api/client.ts (phía frontend)
import createClient from 'openapi-fetch';
import type { paths } from './schema.js';

const api = createClient<paths>({ baseUrl: 'http://localhost:3000' });

const { data, error } = await api.GET('/api/v1/contracts/{id}', {
  params: { path: { id: '0195f3a0-5c2e-7d3a-9b1e-2f4c6a8b9d01' } },
});
if (error) throw new Error('Không tải được hợp đồng');
console.log(data.title, data.status); // status có kiểu "draft" | "signed"
```

## Lỗi thường gặp

- **Import `PartialType` từ `@nestjs/mapped-types`** trong project có Swagger. DTO sinh ra mất metadata Swagger và hiện thành object rỗng trong tài liệu.
- **Không có CLI plugin và cũng không viết `@ApiQuery`/`@ApiProperty`.** Ví dụ `@Query('page') page?: string` vẫn được ghi là `required: true`, vì dấu `?` không tồn tại lúc runtime.
- **Mở Swagger UI trên production mà nghĩ guard sẽ bảo vệ nó.** Route của Swagger không đi qua guard. Ẩn đi, hoặc bảo vệ bằng middleware riêng.
- **`addBearerAuth(options, 'access-token')` nhưng `@ApiBearerAuth()` không truyền tên.** Decorator trỏ tới scheme `bearer` không tồn tại, và nút Authorize không gửi token.
- **Đặt DTO trong file `contract.ts` hoặc `types.ts`.** Plugin chỉ xử lý file có hậu tố trong `dtoFileNameSuffix` (mặc định `.dto.ts`, `.entity.ts`).
- **Gọi `createDocument()` trước `setGlobalPrefix()`/`enableVersioning()`.** Path trong spec thiếu `/api/v1`, và client sinh ra gọi sai URL.
- **Tài liệu nói một đằng, code làm một nẻo**: handler ném `ConflictException` nhưng không có `@ApiConflictResponse`, hoặc đổi tên field mà không ai phát hiện vì frontend dùng `any`. Sinh client có kiểu và chạy `oasdiff` trong CI.
- **Để entity của ORM làm response trực tiếp.** Field nội bộ (`passwordHash`, `deletedAt`) lộ cả ra tài liệu lẫn ra API. Dùng DTO response riêng.

## Câu hỏi phỏng vấn

**1. Code-first và spec-first (design-first) khác nhau thế nào? Nest thuộc loại nào?**

> Gợi ý: Spec-first: viết file OpenAPI trước, review như một hợp đồng, rồi sinh stub server và client; hợp với API public hoặc nhiều team cùng làm song song. Code-first: viết code, sinh spec từ metadata; ít trùng lặp, spec luôn theo code, nhưng dễ "rò" chi tiết implementation ra ngoài và cần kỷ luật để spec chính xác. `@nestjs/swagger` là code-first. Có thể kết hợp: thiết kế bằng spec, triển khai bằng Nest, rồi dùng `oasdiff` so spec sinh ra với spec đã duyệt.

**2. CLI plugin của `@nestjs/swagger` làm gì? Hạn chế của nó?**

> Gợi ý: Là transformer của TypeScript chạy lúc `nest build`: đọc AST của file `.dto.ts`/`.entity.ts` để thêm `@ApiProperty` (kiểu, `required` theo dấu `?`, default, enum, mảng), đọc ràng buộc class-validator, comment JSDoc, và kiểu trả về của handler để sinh response. Hạn chế: chỉ chạy khi build qua Nest CLI (Vitest/Jest/SWC cần cấu hình thêm), phụ thuộc hậu tố file, không đoán được union phức tạp, generic, và response có nhiều status code.

**3. Vì sao phải dùng `PartialType` của `@nestjs/swagger` thay vì của `@nestjs/mapped-types`?**

> Gợi ý: Mapped type tạo class mới và chép metadata từ class gốc. Bản trong `@nestjs/mapped-types` chỉ chép metadata validation và transform. Bản trong `@nestjs/swagger` chép thêm metadata `@ApiProperty` (và đánh dấu mọi field là không bắt buộc với `PartialType`). Dùng nhầm thì validation vẫn chạy đúng, nhưng tài liệu sai, và lỗi này rất khó phát hiện bằng mắt.

**4. Làm sao mô tả response generic như `Paginated<ContractDto>` trong OpenAPI?**

> Gợi ý: TypeScript không giữ metadata của generic, nên `@ApiOkResponse({ type: Paginated<ContractDto> })` không hoạt động. Đăng ký model bằng `@ApiExtraModels(PageMetaDto, ContractDto)`, rồi khai báo schema bằng `$ref: getSchemaPath(ContractDto)` cho `items`. Gói lại thành decorator `ApiPaginatedResponse(model)` bằng `applyDecorators` để dùng ở mọi endpoint. Cách khác là tạo class con cụ thể cho từng model.

**5. Làm sao giữ cho tài liệu API luôn đúng với hành vi thật?**

> Gợi ý: Sinh spec từ code; mỗi exception có response decorator tương ứng; review thay đổi của `openapi.json` trong pull request; chạy `oasdiff breaking` trong CI; sinh client có kiểu và dùng trong frontend cùng e2e test để lỗi lộ ra lúc biên dịch; tuỳ chọn validate response thật theo schema trong test. Quan trọng nhất là có một nguồn sự thật duy nhất, không viết tay song song.

**6. Bạn có bật Swagger UI trên production không?**

> Gợi ý: Tuỳ loại API. API public thường công bố tài liệu, nhưng nên là một trang tĩnh build từ spec, tách khỏi service. API nội bộ thì không nên phơi ra internet, vì nó liệt kê mọi endpoint và schema, tiện cho kẻ tấn công. Lưu ý route Swagger không đi qua guard của Nest: nếu bật, bảo vệ bằng middleware (basic auth, mạng nội bộ), hoặc chỉ bật ngoài production và xuất spec trong CI.

## Bài tập

1. Thêm endpoint upload phụ lục (từ bài Controller chuyên sâu: routing, tham số, response, upload file) vào tài liệu bằng `@ApiConsumes('multipart/form-data')` và `@ApiBody` với field `format: 'binary'`. Thử upload ngay trên Swagger UI.
2. Bật plugin với `introspectComments`, xoá các `@ApiProperty` không còn cần, rồi so sánh `openapi.json` trước và sau để chắc chắn không mất thông tin.
3. Viết script CI: build, xuất `openapi.json`, chạy `oasdiff breaking` với spec của nhánh main. Cố tình đổi tên một field và xem CI báo lỗi.
4. Sinh client bằng `openapi-typescript` + `openapi-fetch` và dùng nó trong một e2e test thay cho supertest. Đổi kiểu một field trong DTO và quan sát lỗi biên dịch.
5. Ở bản mới của `@nestjs/swagger`, thử truyền schema zod qua `@Body({ schema })` và kiểm tra schema đó có hiện trong tài liệu không. So sánh với cách dùng DTO class.

## Đọc thêm

- [NestJS: OpenAPI introduction](https://docs.nestjs.com/openapi/introduction)
- [NestJS: Types and parameters](https://docs.nestjs.com/openapi/types-and-parameters)
- [NestJS: Operations](https://docs.nestjs.com/openapi/operations)
- [NestJS: CLI plugin](https://docs.nestjs.com/openapi/cli-plugin)
- [NestJS: Mapped types](https://docs.nestjs.com/openapi/mapped-types)
- [OpenAPI Specification](https://spec.openapis.org/oas/latest.html)
- [openapi-typescript và openapi-fetch](https://openapi-ts.dev/)
- [oasdiff](https://github.com/oasdiff/oasdiff)
