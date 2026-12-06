## Mục tiêu

- Hiểu "type-safe end-to-end" thật sự bảo vệ được gì, và nó dừng ở đâu.
- Dùng **một** schema Zod làm nguồn sự thật cho validation ở backend, tài liệu OpenAPI, type và client ở frontend.
- Nắm các điểm của Zod 4 quan trọng với API: input/output type, `coerce`, `stringbool`, discriminated union, `.meta()`, định dạng lỗi.
- Dùng Zod trong NestJS (pipe có sẵn hoặc `nestjs-zod`), sinh OpenAPI, rồi sinh client có kiểu và hook TanStack Query.
- Chọn giữa contract-first và code-first, chặn breaking change trong CI, và biết ts-rest giải bài toán theo cách nào.

## Khái niệm

Ở frontend bạn đã quen cảnh này: backend đổi `status` từ `"signed"` thành `"SIGNED"`, frontend vẫn build xanh vì type viết tay, và lỗi chỉ lộ ra trên production. Bài Validation, DTO và chuẩn hoá lỗi API đã giới thiệu Zod như một cách validate, bài Tài liệu API với OpenAPI (Swagger) đã sinh client từ spec. Bài này nối hai thứ đó thành một dây chuyền, để thay đổi ở một chỗ lan ra mọi nơi và **lỗi xuất hiện lúc biên dịch**.

### Một nguồn sự thật

```text
libs/contracts (schema Zod)
  ├─ z.infer           → type dùng chung cho service và component
  ├─ NestJS pipe        → validate request lúc runtime
  ├─ serializer         → parse response, bỏ field thừa
  └─ OpenAPI (JSON)     → openapi-typescript → client có kiểu → hook TanStack Query
```

| Cách tiếp cận | Nguồn sự thật | Frontend lấy type từ | Hợp với |
|---|---|---|---|
| DTO class + `@nestjs/swagger` | Class và decorator | Spec → codegen | Team đã quen class-validator |
| Schema Zod + `nestjs-zod` | Schema Zod trong lib chung | Spec → codegen, hoặc import thẳng schema | Monorepo FE/BE, muốn dùng lại schema cho form |
| Thư viện contract (ts-rest, oRPC) | Object contract bằng TypeScript | Import contract, không cần codegen | Monorepo toàn TypeScript |
| RPC thuần (tRPC) | Router của server | `typeof appRouter` | Một app, một team (bài RPC type-safe với tRPC và oRPC) |

Type-safe end-to-end có giới hạn. Type chỉ đúng khi **server validate thật** (type không tồn tại lúc runtime). Client tin vào response mà không parse lại. Và khi deploy, frontend bản cũ vẫn chạy với backend bản mới trong vài phút, còn app mobile bản cũ thì vài tháng. Type khớp trong một commit không có nghĩa là các bản đang chạy khớp nhau.

### Zod 4 cho API: những điểm cần biết

- **Input khác output.** `.default()`, `.transform()`, `z.coerce` làm type đầu vào khác type sau khi parse. `z.input<typeof S>` là thứ client gửi (field có default là optional), `z.output<typeof S>` (bằng `z.infer`) là thứ server nhận. Form ở frontend dùng input, service dùng output, và OpenAPI cũng phải tách request (input) với response (output).
- **Query string toàn là string.** `z.coerce.number()` chuyển `'2'` thành `2`. Nhưng `z.coerce.boolean()` dùng `Boolean(v)`, nên `'false'` thành `true`. Dùng `z.stringbool()`: nhận `'true'/'false'/'1'/'0'/'yes'/'no'/'on'/'off'`.
- **Discriminated union** `z.discriminatedUnion('kind', [...])`: TypeScript narrow được theo `kind`, OpenAPI ra `oneOf` có discriminator, và lỗi validation chỉ báo nhánh đúng thay vì liệt kê lỗi của mọi nhánh.
- **Field lạ**: `z.object` lặng lẽ bỏ, `z.strictObject` báo lỗi, `z.looseObject` giữ lại. Request nên strict, response nên dùng `z.object` để serializer tự cắt field thừa.
- **Ngày tháng**: JSON không có `Date`. Trên dây dùng `z.iso.datetime()` (string). Muốn tự chuyển string ↔ `Date` hai chiều, Zod 4.1 có `z.codec()`.
- **Metadata**: `.meta({ id: 'Contract', description })` đặt tên cho schema. `z.toJSONSchema()` và các công cụ OpenAPI dùng `id` để tạo component dùng lại được, nhờ vậy client sinh ra có type `Contract` thay vì một object vô danh lặp lại.
- **Định dạng lỗi**: `error.issues` (mỗi issue có `path`, `code`, `message`), `z.flattenError()` cho form phẳng (`fieldErrors`), `z.treeifyError()` cho dữ liệu lồng nhau, `z.prettifyError()` cho log. Ở API, map `issues` về RFC 9457 như bài Validation.

### Zod trong NestJS

| | `StandardSchemaValidationPipe` (có sẵn trong Nest) | `nestjs-zod` |
|---|---|---|
| Khai báo | `@Body({ schema })`, type là `z.infer` | `class Dto extends createZodDto(schema)`, dùng `@Body() dto: Dto` |
| Thư viện schema | Mọi thư viện theo Standard Schema | Zod |
| OpenAPI | `@nestjs/swagger` không đọc `schema` này, phải tự thêm `@ApiBody({ schema: z.toJSONSchema(...) })` | Có: DTO là class nên Swagger đọc được, kèm `cleanupOpenApiDoc()` |
| Validate response | Không | `ZodSerializerInterceptor` + `@ZodResponse()` |

Nếu cần OpenAPI (hầu như luôn cần khi frontend sinh client), `nestjs-zod` đỡ việc hơn. `@ZodResponse({ type: ContractDto })` gom ba thứ vào một chỗ: response được parse lúc runtime (field như `passwordHash` bị cắt), kiểu trả về của method được kiểm tra lúc biên dịch, và tài liệu có response đúng.

### Sinh OpenAPI từ Zod

Có ba hướng. Trong Nest: `nestjs-zod` + `@nestjs/swagger`, spec sinh từ controller (code-first). Ngoài Nest hoặc khi muốn viết document bằng tay trong TypeScript: `@asteasolutions/zod-to-openapi` hoặc `zod-openapi`. Mức thấp nhất: `z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })`. Chú ý `io`: schema có `.transform()` chỉ biểu diễn được ở phía input, và một schema có `.default()` có hai hình dạng khác nhau. Công cụ nào trộn lẫn hai phía sẽ sinh tài liệu sai, ví dụ đánh dấu `page` là bắt buộc trong request.

### Client có kiểu và TanStack Query

`openapi-typescript` biến spec thành type `paths`. `openapi-fetch` là client vài KB dùng type đó: path, tham số, body và response đều được kiểm tra. `openapi-react-query` bọc thêm TanStack Query: `$api.useQuery('get', '/contracts/{id}', { params })`, `$api.useMutation('post', '/contracts')`, `$api.queryOptions(...)` để prefetch trong Server Component hay loader. Query key có dạng `[method, path, init]`, nên invalidate theo tiền tố `['get', '/contracts']` là xoá được mọi trang danh sách. Các lựa chọn khác như Orval hay `@hey-api/openapi-ts` sinh sẵn hook và cả schema Zod cho client.

Type sinh ra không validate gì lúc runtime: client tin server. Với dữ liệu quan trọng (thanh toán, phân quyền), có thể parse response bằng chính schema Zod dùng chung. Form dùng lại schema request qua `zodResolver(CreateContractInput)` của react-hook-form, nên lỗi ở form và lỗi từ API là một bộ luật.

### Contract-first và code-first

| | Code-first | Contract-first |
|---|---|---|
| Nguồn sự thật | Code của server, spec sinh ra | File OpenAPI hoặc contract TypeScript viết trước |
| Tốc độ ban đầu | Nhanh | Chậm hơn, phải thiết kế trước |
| Review API | Review diff của `openapi.json` sinh ra | Review contract trước khi viết code |
| Làm song song FE/BE | Frontend chờ backend có endpoint | Frontend dùng contract và mock ngay |
| Rủi ro | Chi tiết implementation rò ra API | Spec và code trôi khỏi nhau nếu không có kiểm tra |

Với lib schema dùng chung trong monorepo, ranh giới mờ đi: bạn viết schema trước (contract), backend và frontend cùng import. Đó gần như là contract-first mà không cần viết YAML.

### Versioning và breaking change trong CI

Breaking với client: xoá hoặc đổi tên field trong response, đổi kiểu, field request từ optional thành bắt buộc, thu hẹp enum trong request, đổi path hay status code. Ít người để ý: **thêm giá trị enum vào response** cũng làm vỡ client có `switch` exhaustive hoặc app mobile bản cũ. Quy trình trong CI:

1. Xuất `openapi.json` và commit nó. CI sinh lại, nếu khác bản đã commit thì fail (ai đó quên cập nhật).
2. `oasdiff breaking` so với spec của nhánh main.
3. Sinh lại client và type-check frontend **trong cùng PR**. Đây là lợi thế lớn nhất của monorepo.
4. Breaking thật sự thì làm theo expand/contract: thêm field mới, đánh dấu `deprecated`, chờ client chuyển, rồi mới xoá. Chỉ dùng `/v2` khi không còn cách nào khác.

### ts-rest

ts-rest là thư viện contract: bạn mô tả từng route bằng object TypeScript (method, path, schema của body/query, response theo status code), cả server lẫn client import cùng object đó. Response có kiểu theo status: `{ status: 200, body: Contract } | { status: 404, body: { message } }`, nên frontend buộc phải xử lý 404. Có adapter cho Nest (`@ts-rest/nest`), client fetch, TanStack Query, và sinh OpenAPI. Nhịp phát hành của ts-rest chậm hơn các thư viện khác; hãy kiểm tra bản bạn cài đã hỗ trợ Zod 4 chưa. oRPC (bài sau) đi cùng hướng contract-first và đang phát triển mạnh hơn.

## Ví dụ

Schema dùng chung, nằm trong lib `@acme/contracts` (bài Monorepo với Nx: chia sẻ code giữa Next.js và NestJS). Lib này chỉ phụ thuộc `zod`:

```ts
// libs/contracts/src/contracts.schema.ts
import { z } from 'zod';

export const ContractStatus = z.enum(['draft', 'sent', 'signed']).meta({ id: 'ContractStatus' });

export const Pricing = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fixed'), amount: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('hourly'), rate: z.number().int().positive(), capHours: z.number().int().optional() }),
]).meta({ id: 'Pricing' });

export const CreateContractInput = z.strictObject({
  title: z.string().trim().min(3).max(200),
  parties: z.array(z.strictObject({ name: z.string().min(2), email: z.email() })).min(2).max(10),
  pricing: Pricing,
  expiresAt: z.iso.date().optional(),
}).meta({ id: 'CreateContractInput' });

export const Contract = z.object({ // z.object: field thừa (passwordHash...) bị cắt khi serialize
  id: z.uuid(),
  title: z.string(),
  status: ContractStatus,
  pricing: Pricing,
  createdAt: z.iso.datetime(), // trên dây là string ISO
}).meta({ id: 'Contract' });

export const ListContractsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: ContractStatus.optional(),
  archived: z.stringbool().default(false), // KHÔNG dùng z.coerce.boolean(): 'false' → true
});

export type CreateContractInput = z.infer<typeof CreateContractInput>;
export type Contract = z.infer<typeof Contract>;
export type ListContractsParams = z.input<typeof ListContractsQuery>; // client gửi: page, limit optional
```

Backend dùng `nestjs-zod`. Đăng ký `{ provide: APP_PIPE, useClass: ZodValidationPipe }` và `{ provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor }` trong `AppModule`, và cho filter của bài Validation xử lý `ZodValidationException` để lỗi vẫn theo RFC 9457:

```ts
// apps/api/src/contracts/contracts.controller.ts
import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { Contract, CreateContractInput, ListContractsQuery } from '@acme/contracts';
import { ContractsService } from './contracts.service.js';

class CreateContractDto extends createZodDto(CreateContractInput) {}
class ListContractsQueryDto extends createZodDto(ListContractsQuery) {}
class ContractDto extends createZodDto(Contract) {}

@ApiTags('contracts')
@Controller('contracts')
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Get()
  @ZodResponse({ type: [ContractDto] })
  list(@Query() query: ListContractsQueryDto) { // query.limit là number, đã có default
    return this.contracts.list(query);
  }

  @Post()
  @ZodResponse({ status: 201, type: ContractDto }) // sai kiểu trả về → lỗi biên dịch
  create(@Body() body: CreateContractDto) {
    return this.contracts.create(body); // body.pricing narrow được theo `kind`
  }
}
```

```ts
// apps/api/src/scripts/export-openapi.ts
import { writeFile } from 'node:fs/promises';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { AppModule } from '../app.module.js';

const app = await NestFactory.create(AppModule, { logger: false });
const config = new DocumentBuilder().setTitle('Contracts API').setVersion('1.0').build();
const document = cleanupOpenApiDoc(SwaggerModule.createDocument(app, config)); // bắt buộc với nestjs-zod
await writeFile('apps/api/openapi.json', JSON.stringify(document, null, 2));
await app.close();
```

CI: spec phải khớp code, không có breaking change, và frontend biên dịch được với type mới:

```bash
# .github/workflows/ci.yml (trích bước chạy)
node dist/apps/api/scripts/export-openapi.js
git diff --exit-code apps/api/openapi.json        # quên commit spec → fail
git show origin/main:apps/api/openapi.json > /tmp/openapi.main.json
oasdiff breaking /tmp/openapi.main.json apps/api/openapi.json --fail-on ERR
npx openapi-typescript apps/api/openapi.json -o libs/api-client/src/schema.d.ts
npx tsc --noEmit -p apps/web                      # frontend vỡ ngay trong PR này
```

Frontend: client có kiểu và hook TanStack Query:

```ts
// apps/web/src/lib/api.ts
import createFetchClient from 'openapi-fetch';
import createClient from 'openapi-react-query';
import type { paths } from '@acme/api-client';

export const fetchClient = createFetchClient<paths>({ baseUrl: process.env.NEXT_PUBLIC_API_URL });
export const $api = createClient(fetchClient);
```

```ts
// apps/web/src/features/contracts/hooks.ts
import { useQueryClient } from '@tanstack/react-query';
import { $api } from '@/lib/api';

export function useContracts(page: number) {
  return $api.useQuery('get', '/contracts', { params: { query: { page } } }); // data: Contract[]
}

export function useCreateContract() {
  const qc = useQueryClient();
  return $api.useMutation('post', '/contracts', {
    onSuccess: () => qc.invalidateQueries({ queryKey: ['get', '/contracts'] }), // mọi trang danh sách
  });
}

// Trong component:
// create.mutate({ body: { title: 'NDA', parties, pricing: { kind: 'fixed', amount: 5000 } } })
// pricing: { kind: 'fixed', rate: 10 } → lỗi biên dịch, nhánh 'fixed' không có rate
```

Cùng endpoint viết theo kiểu contract với ts-rest, để so sánh:

```ts
// libs/contracts/src/contracts.router.ts
import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { Contract, CreateContractInput } from './contracts.schema.js';

const c = initContract();

export const contractsApi = c.router({
  get: {
    method: 'GET',
    path: '/contracts/:id',
    pathParams: z.object({ id: z.uuid() }),
    responses: { 200: Contract, 404: c.type<{ message: string }>() },
  },
  create: { method: 'POST', path: '/contracts', body: CreateContractInput, responses: { 201: Contract } },
});
// Nest: @TsRestHandler(contractsApi.get) + tsRestHandler(contractsApi.get, async ({ params }) => ({ status: 200, body }))
```

## Lỗi thường gặp

- **`z.coerce.boolean()` cho query string.** `Boolean('false')` là `true`, nên `?archived=false` lọc ra hợp đồng đã lưu trữ. Dùng `z.stringbool()`.
- **Dùng một type cho cả input lẫn output** của schema có `.default()` hay `.transform()`. Form ở frontend bắt nhập field có default, hoặc OpenAPI ghi `page` là bắt buộc.
- **Response không đi qua serializer.** Service trả thẳng row từ DB, `passwordHash` hay `internalNote` ra ngoài dù type nói không có. Dùng `@ZodResponse` hoặc map tường minh sang DTO.
- **Dùng `z.strictObject` cho response.** DB thêm cột là serializer ném lỗi 500 trên production. Strict cho request, `z.object` cho response.
- **Quên `cleanupOpenApiDoc()`** khi dùng `nestjs-zod`, spec có schema sai và client sinh ra lệch.
- **Lib contracts import code server** (Drizzle, `@nestjs/common`, biến môi trường). Frontend kéo theo cả code server vào bundle, hoặc build hỏng. Lib schema chỉ được phụ thuộc `zod`.
- **Commit client sinh ra nhưng không kiểm tra trong CI.** Spec đổi, client không sinh lại, type ở frontend vẫn là bản cũ: bạn có cảm giác an toàn nhưng không có an toàn.
- **`z.uuid()` trong Zod 4 kiểm tra đúng RFC 9562.** Id giả trong test như `00000000-0000-0000-0000-000000000001` bị từ chối. Dùng UUID thật trong fixture, hoặc `z.guid()` nếu thật sự cần lỏng hơn.
- **Tin rằng type khớp nghĩa là deploy an toàn.** Bỏ field mà frontend đang chạy bản cũ vẫn dùng là vỡ. Breaking change phải theo expand/contract.

## Câu hỏi phỏng vấn

**1. "Type-safe end-to-end" nghĩa là gì? Nó không bảo vệ được những gì?**

> Gợi ý: Một schema là nguồn sự thật, từ đó suy ra validation ở server, type ở hai phía, tài liệu và client, nên thay đổi ở server làm frontend lỗi lúc biên dịch. Không bảo vệ: dữ liệu không được validate lúc runtime (type bị xoá), client tin response mà không parse, version skew giữa các bản đang chạy (frontend cũ, app mobile cũ), và client không phải TypeScript. Vì vậy vẫn cần validate ở server, serializer ở response, và quy trình chặn breaking change.

**2. Phân biệt `z.input` và `z.output`. Vì sao quan trọng với API?**

> Gợi ý: `.default()`, `.transform()`, `coerce`, codec làm type trước và sau khi parse khác nhau. Client gửi input (field có default là optional, query là string), server nhận output (đã có default, đã chuyển kiểu). Form dùng input, service dùng output, OpenAPI tách request schema (input) và response schema (output). Trộn lẫn sẽ sinh tài liệu và client sai.

**3. Contract-first hay code-first? Bạn chọn thế nào?**

> Gợi ý: Code-first nhanh, spec luôn theo code, nhưng dễ rò chi tiết implementation và frontend phải chờ. Contract-first cho review API trước, làm song song FE/BE với mock, hợp API public và nhiều team, nhưng cần kiểm tra để code không trôi khỏi spec. Trong monorepo TypeScript, lib schema Zod dùng chung (hoặc contract của ts-rest/oRPC) cho phần lớn lợi ích của contract-first mà không cần viết YAML. Dù chọn gì, `openapi.json` vẫn được commit và kiểm tra trong CI.

**4. Làm sao phát hiện breaking change trước khi merge? Thế nào là breaking?**

> Gợi ý: Commit spec, CI sinh lại và so (`git diff --exit-code`), `oasdiff breaking` với main, sinh lại client và type-check frontend trong cùng PR. Breaking: xoá hoặc đổi tên field, đổi kiểu, request field thành bắt buộc, thu hẹp enum request, đổi path hay status. Thêm enum value ở response là breaking "mềm" với client exhaustive. Sửa bằng expand/contract và `deprecated`, `/v2` là phương án cuối.

**5. Dùng Zod trong NestJS bằng cách nào? So sánh với class-validator.**

> Gợi ý: Nest có `StandardSchemaValidationPipe` với `@Body({ schema })`, nhưng Swagger không đọc schema đó. `nestjs-zod` tạo DTO class từ schema (`createZodDto`), nên vừa validate được vừa có OpenAPI, thêm `ZodSerializerInterceptor`/`@ZodResponse` để parse response. So với class-validator: schema dùng lại được ở frontend (form, client), type suy ra từ schema thay vì viết song song, discriminated union tự nhiên hơn. class-validator vẫn hợp khi team đã quen và không chia sẻ schema với frontend.

## Bài tập

1. Tạo lib `contracts` với schema ở trên, dùng nó trong controller Nest qua `nestjs-zod` và trong form React qua `zodResolver`. Đổi `title.min(3)` thành `min(5)` và quan sát cả hai phía.
2. Viết filter chuyển `ZodValidationException` thành RFC 9457 với `errors[].field` lấy từ `issue.path`. Kiểm tra lỗi trong `pricing` (discriminated union) trả về path như thế nào.
3. Dựng CI ở ví dụ. Lần lượt: đổi tên một field response, thêm field bắt buộc vào request, thêm một giá trị vào `ContractStatus`. Ghi lại cái nào `oasdiff` chặn, cái nào chỉ cảnh báo, cái nào type-check frontend bắt được.
4. Dùng `$api.queryOptions` để prefetch danh sách hợp đồng trong một Server Component của Next.js, rồi hydrate xuống client. Kiểm tra query key ở hai phía khớp nhau.
5. Viết lại hai endpoint bằng ts-rest (`@ts-rest/nest`). So sánh số dòng code, cách xử lý 404, và chất lượng OpenAPI sinh ra.

## Đọc thêm

- [Zod 4](https://zod.dev/)
- [Zod: JSON Schema](https://zod.dev/json-schema)
- [nestjs-zod](https://github.com/BenLorantfy/nestjs-zod)
- [NestJS: Validation (Standard Schema)](https://docs.nestjs.com/techniques/validation)
- [openapi-typescript, openapi-fetch, openapi-react-query](https://openapi-ts.dev/)
- [oasdiff](https://github.com/oasdiff/oasdiff)
- [ts-rest](https://ts-rest.com/)
- [Standard Schema](https://standardschema.dev/)
