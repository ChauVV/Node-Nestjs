## Mục tiêu

- Hiểu "RPC type-safe" trong hệ sinh thái TypeScript nghĩa là gì, khác REST + OpenAPI ở đâu.
- Viết router, procedure, context, middleware với tRPC 11 và dùng chúng qua TanStack Query.
- Dùng oRPC 1.x theo kiểu contract-first, sinh OpenAPI từ contract, và implement contract ngay trong controller NestJS.
- Đặt auth và tenant context vào middleware của RPC, xử lý lỗi có kiểu mà không lộ thông tin nội bộ.
- Biết khi nào RPC là lựa chọn tồi, và chọn được giữa tRPC, oRPC và REST + OpenAPI.

## Khái niệm

Bài API type-safe end-to-end: Zod, OpenAPI và contract dùng spec OpenAPI làm cầu nối, nên cần một bước codegen. RPC type-safe bỏ bước đó: frontend `import type` trực tiếp type của router server, và TypeScript suy ra mọi thứ. Với dev frontend, cảm giác giống gọi một hàm async có kiểu đầy đủ, và tích hợp TanStack Query gần như không cần viết thêm gì.

### RPC ở đây nghĩa là gì

RPC ở đây không phải gRPC hay JSON-RPC theo nghĩa giao thức. Đây là ý tưởng "gọi hàm của server như hàm local": `client.contracts.byId({ id })`. Bên dưới vẫn là HTTP: tRPC gửi query bằng `GET /trpc/contracts.byId?input=...` và mutation bằng `POST`, có thể gộp nhiều lời gọi vào một request (batching). Khác biệt với REST:

- REST mô hình hoá **tài nguyên** (`/contracts/:id`) với method, status code, cache HTTP; ai cũng gọi được, từ bất kỳ ngôn ngữ nào.
- RPC mô hình hoá **thao tác** (`contracts.sign`), type đi thẳng từ server sang client, nhưng client gần như phải là TypeScript và nằm cùng repo (hoặc nhận type qua package).

Điểm cốt lõi: frontend chỉ import **type** (`import type { AppRouter }`). Không một dòng code server nào vào bundle, nhưng nếu import nhầm thành import thường thì có.

### tRPC 11: router, procedure, context, middleware

- `initTRPC.context<Context>().create()` khởi tạo một lần, trả về builder `t`.
- **Context** được tạo cho mỗi request bởi `createContext({ req, res })`: đọc header, token, gắn service.
- **Procedure** là một endpoint: `.input(schema)` validate (Zod hoặc bất kỳ thư viện Standard Schema nào), `.output(schema)` tuỳ chọn, rồi `.query()` (đọc), `.mutation()` (ghi) hoặc `.subscription()` (stream qua SSE).
- **Middleware** `.use(async ({ ctx, next }) => next({ ctx: { user } }))` chạy trước handler, có thể chặn hoặc **thu hẹp kiểu** của context: sau middleware auth, `ctx.user` không còn là `User | null`. Từ đó tạo `protectedProcedure`, `tenantProcedure` để dùng lại.
- **Router** gom procedure lồng nhau; `export type AppRouter = typeof appRouter` là thứ duy nhất frontend cần.

### tRPC và TanStack Query

Gói `@trpc/tanstack-react-query` của tRPC 11 không bọc hook riêng mà sinh **options** cho TanStack Query: `useQuery(trpc.contracts.byId.queryOptions({ id }))`, `useMutation(trpc.contracts.create.mutationOptions())`. Query key được sinh tự động từ path và input; `trpc.contracts.pathFilter()` dùng để invalidate cả nhánh. Vì là options thuần, bạn dùng được mọi thứ của TanStack Query: `prefetchQuery` trong Server Component, `useSuspenseQuery`, `select`. Gói cũ `@trpc/react-query` (kiểu `trpc.x.useQuery()`) vẫn chạy, nhưng code mới nên dùng gói này.

### oRPC: contract-first và OpenAPI

oRPC cùng ý tưởng nhưng có ba khác biệt lớn:

1. **Contract-first**: `@orpc/contract` cho phép định nghĩa contract (`oc.input(...).output(...)`) trong một lib không chứa code server, rồi `implement(contract)` ở server. Frontend import contract chứ không import router.
2. **OpenAPI là công dân hạng nhất**: `.route({ method: 'GET', path: '/contracts/{id}' })` biến procedure thành endpoint REST, `OpenAPIHandler` phục vụ nó, `OpenAPIGenerator` sinh spec 3.1. Một codebase phục vụ cả frontend TypeScript (RPC) lẫn client khác (REST + spec).
3. **Lỗi có kiểu**: `.errors({ NOT_FOUND: { data: schema } })` để client biết chính xác những lỗi nào có thể xảy ra và `data` của chúng có hình dạng gì.

TanStack Query đi qua `@orpc/tanstack-query`: `orpc.contracts.byId.queryOptions({ input: { id } })`. Lưu ý phiên bản: bài này dùng oRPC 1.x (bản ổn định). Bản 2.0 đang beta và đổi một số API (ví dụ cách khai báo route), nên hãy ghim version và đọc tài liệu đúng bản.

### Gắn vào NestJS

| Cách | Cách làm | Guard, pipe, filter của Nest | DI |
|---|---|---|---|
| tRPC như Express middleware | `app.use('/trpc', createExpressMiddleware(...))` trong `main.ts` | **Không** chạy; auth phải nằm trong middleware của tRPC | Lấy service bằng `app.get()` rồi đưa vào context |
| oRPC qua `@orpc/nest` | `@Implement(contract.x)` trên method của controller | Chạy bình thường | Inject qua constructor như mọi controller |
| Tách riêng | RPC chạy trong route handler của Next.js, gọi vào lib domain dùng chung | Không liên quan | Tự dựng |

Thư viện cộng đồng `nestjs-trpc` có decorator cho tRPC, nhưng hãy kiểm tra mức độ bảo trì trước khi dùng. `@orpc/nest` yêu cầu ESM (Nest 12 hỗ trợ sẵn, Nest 11 cần cấu hình thêm), và tài liệu khuyên tắt body parser của Nest (`bodyParser: false`) để oRPC tự parse.

### Auth và tenant context trong middleware

Với tRPC, `createContext` chỉ đọc dữ liệu thô (header, token), còn middleware mới xác thực và thu hẹp kiểu. Tenant làm theo đúng quy tắc của bài Kiến trúc SaaS multi-tenant: header chỉ là lựa chọn của client, middleware kiểm tra membership rồi mới đặt `tenantId` đã kiểm chứng, và gọi `next()` bên trong `cls.run()` để repository dùng `TenantDb` vẫn hoạt động. Chú ý batching: nhiều procedure trong một HTTP request dùng chung một context, nên đừng ghi dữ liệu riêng của từng procedure vào context dùng chung.

### Xử lý lỗi

- tRPC: ném `new TRPCError({ code: 'NOT_FOUND', message })`. Code được map sang HTTP status (`UNAUTHORIZED` 401, `FORBIDDEN` 403, `BAD_REQUEST` 400, `CONFLICT` 409, `TOO_MANY_REQUESTS` 429). Lỗi lạ thành `INTERNAL_SERVER_ERROR`. `errorFormatter` cho phép thêm `zodError: z.flattenError(cause)` để form hiện lỗi theo field. Stack trace chỉ nên trả về khi chạy dev.
- oRPC: `new ORPCError('NOT_FOUND')` hoặc `errors.NOT_FOUND()` khi đã khai báo `.errors()`. Phía client, `isDefinedError(error)` narrow về đúng union lỗi đã khai báo. `data` của lỗi được gửi cho client, nên không đặt thông tin nhạy cảm vào đó.
- Cả hai: đừng để message của lỗi DB hay câu SQL lọt ra ngoài; log lỗi 5xx kèm request id.

### Khi nào RPC là lựa chọn tồi

- **API public hoặc cho đối tác**: họ cần tài liệu, ổn định lâu dài, và gọi bằng ngôn ngữ của họ.
- **Client không phải TypeScript**: app iOS/Android native, service Go hay Python. oRPC đỡ hơn nhờ OpenAPI, tRPC thì không.
- **Phụ thuộc mạnh vào cache HTTP/CDN**: URL của RPC thường không thân thiện với cache, mutation luôn là POST.
- **Versioning dài hạn**: RPC khuyến khích deploy FE và BE cùng lúc. App mobile bản cũ sống nhiều tháng sẽ vỡ khi bạn đổi tên một procedure.
- **Repo tách rời**: không có monorepo thì phải publish type thành package, mất phần lớn sự tiện lợi.

### So sánh

| | tRPC | oRPC | REST + OpenAPI |
|---|---|---|---|
| Nguồn sự thật | Router của server | Contract hoặc router | Spec, hoặc code sinh spec |
| Codegen | Không | Không (TS), có spec cho client khác | Có (`openapi-typescript`, Orval) |
| OpenAPI | Không có sẵn, cần thư viện cộng đồng | Có sẵn, OpenAPI 3.1 | Có |
| Client không phải TS | Khó | Được, qua REST + spec | Được |
| Lỗi có kiểu | Code chung, `data` qua `errorFormatter` | Khai báo từng procedure | Theo status code trong spec |
| TanStack Query | `queryOptions` sinh sẵn | `queryOptions` sinh sẵn | `openapi-react-query`, Orval |
| Tích hợp NestJS | Middleware, không qua guard/pipe | `@orpc/nest`, dùng được guard và DI | Native |
| Cache HTTP | Hạn chế | Tốt khi dùng route REST | Tốt |
| Hệ sinh thái | Lớn nhất, lâu đời | Mới hơn, phát triển nhanh | Chuẩn công nghiệp |

## Ví dụ

Router tRPC đặt trong một lib (`libs/api-rpc`), phụ thuộc vào **interface** của service chứ không phụ thuộc Nest. Frontend chỉ import type từ đây:

```ts
// libs/api-rpc/src/trpc.ts
import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { Services } from './services.js'; // interface: contracts, members, auth, cls

export interface Context {
  services: Services;
  token?: string;
  requestedTenantId?: string;
}

const t = initTRPC.context<Context>().create({
  errorFormatter: ({ shape, error }) => ({
    ...shape,
    data: { ...shape.data, zodError: error.cause instanceof z.ZodError ? z.flattenError(error.cause) : null },
  }),
});

export const router = t.router;
export const publicProcedure = t.procedure;

export const protectedProcedure = t.procedure.use(async ({ ctx, next }) => {
  const user = ctx.token ? await ctx.services.auth.verify(ctx.token) : null;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { user } }); // từ đây ctx.user có kiểu User, không còn null
});

export const tenantProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  const m = ctx.requestedTenantId && (await ctx.services.members.find(ctx.user.id, ctx.requestedTenantId));
  if (!m) throw new TRPCError({ code: 'NOT_FOUND' }); // không tiết lộ tenant tồn tại
  const { cls } = ctx.services;
  return cls.run(() => {
    cls.set('tenantId', m.tenantId); // TenantDb ở bài multi-tenant đọc từ đây
    return next({ ctx: { tenantId: m.tenantId, role: m.role } });
  });
});
```

```ts
// libs/api-rpc/src/router.ts
import { Contract, CreateContractInput } from '@acme/contracts';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, tenantProcedure } from './trpc.js';

export const appRouter = router({
  contracts: router({
    byId: tenantProcedure
      .input(z.object({ id: z.uuid() }))
      .output(Contract) // parse output: field thừa bị cắt
      .query(async ({ ctx, input }) => {
        const c = await ctx.services.contracts.findById(input.id);
        if (!c) throw new TRPCError({ code: 'NOT_FOUND', message: 'Không tìm thấy hợp đồng' });
        return c;
      }),
    create: tenantProcedure
      .input(CreateContractInput)
      .mutation(({ ctx, input }) => ctx.services.contracts.create(input)),
  }),
});

export type AppRouter = typeof appRouter; // thứ duy nhất frontend import
```

Gắn vào app NestJS. Guard, pipe, filter của Nest **không** chạy trên `/trpc`:

```ts
// apps/api/src/main.ts
import { NestFactory } from '@nestjs/core';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { appRouter } from '@acme/api-rpc';
import { AppModule } from './app.module.js';
import { buildServices } from './rpc/services.js'; // app.get(ContractsService), app.get(ClsService)...

const app = await NestFactory.create(AppModule);
const services = buildServices(app);

app.use('/trpc', createExpressMiddleware({
  router: appRouter,
  createContext: ({ req }) => ({
    services,
    token: req.headers.authorization?.replace(/^Bearer /, ''),
    requestedTenantId: req.header('x-tenant-id'),
  }),
}));
await app.listen(process.env.PORT ?? 3000);
```

Frontend Next.js:

```ts
// apps/web/src/lib/trpc.ts
import { createTRPCClient, httpBatchLink, routerType } from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { AppRouter } from '@acme/api-rpc'; // import type: không kéo code server vào bundle

export const { TRPCProvider, useTRPC } = createTRPCContext({ router: routerType<AppRouter>() });

export function makeTrpcClient(getTenantId: () => string) {
  return createTRPCClient({
    router: routerType<AppRouter>(),
    links: [httpBatchLink({
      url: `${process.env.NEXT_PUBLIC_API_URL}/trpc`,
      headers: () => ({ 'x-tenant-id': getTenantId() }),
    })],
  });
}
```

```ts
// apps/web/src/features/contracts/use-contract.ts
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';

export function useContract(id: string) {
  const trpc = useTRPC();
  return useQuery(trpc.contracts.byId.queryOptions({ id })); // data: Contract
}

export function useCreateContract() {
  const trpc = useTRPC();
  const qc = useQueryClient();
  return useMutation(trpc.contracts.create.mutationOptions({
    onSuccess: () => qc.invalidateQueries(trpc.contracts.pathFilter()),
  }));
}
```

Cùng chức năng với oRPC theo kiểu contract-first. Contract nằm trong lib dùng chung, có route REST và lỗi có kiểu:

```ts
// libs/contracts/src/contracts.contract.ts
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { Contract, CreateContractInput } from './contracts.schema.js';

export const contractsContract = {
  byId: oc
    .route({ method: 'GET', path: '/contracts/{id}' })
    .input(z.object({ id: z.uuid() }))
    .output(Contract)
    .errors({ NOT_FOUND: { message: 'Không tìm thấy hợp đồng' } }),
  create: oc
    .route({ method: 'POST', path: '/contracts', successStatus: 201 })
    .input(CreateContractInput)
    .output(Contract),
};
export const apiContract = { contracts: contractsContract };
```

Implement trong controller NestJS: guard và DI hoạt động như controller thường. Đăng ký `ORPCModule.forRoot({})` trong `AppModule`:

```ts
// apps/api/src/contracts/contracts.rpc.controller.ts
import { Controller, UseGuards } from '@nestjs/common';
import { Implement, implement } from '@orpc/nest';
import { apiContract } from '@acme/contracts';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { ContractsService } from './contracts.service.js';

@Controller()
@UseGuards(TenantGuard) // tenant context đã có khi handler chạy
export class ContractsRpcController {
  constructor(private readonly contracts: ContractsService) {}

  @Implement(apiContract.contracts)
  contractsRouter() {
    return {
      byId: implement(apiContract.contracts.byId).handler(async ({ input, errors }) => {
        const c = await this.contracts.findById(input.id);
        if (!c) throw errors.NOT_FOUND(); // lỗi đã khai báo trong contract
        return c;
      }),
      create: implement(apiContract.contracts.create).handler(({ input }) => this.contracts.create(input)),
    };
  }
}
```

```ts
// apps/api/src/scripts/export-orpc-openapi.ts
import { writeFile } from 'node:fs/promises';
import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import { apiContract } from '@acme/contracts';

const generator = new OpenAPIGenerator({ schemaConverters: [new ZodToJsonSchemaConverter()] });
const spec = await generator.generate(apiContract, { info: { title: 'Contracts API', version: '1.0.0' } });
await writeFile('apps/api/openapi.json', JSON.stringify(spec, null, 2)); // cho client không phải TS và oasdiff
```

Frontend gọi qua `OpenAPILink` (endpoint là REST thật) và dùng TanStack Query:

```ts
// apps/web/src/lib/orpc.ts
import { createORPCClient } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import type { JsonifiedClient } from '@orpc/openapi-client';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { apiContract } from '@acme/contracts';

const link = new OpenAPILink(apiContract, { url: process.env.NEXT_PUBLIC_API_URL! });
const client: JsonifiedClient<ContractRouterClient<typeof apiContract>> = createORPCClient(link);
export const orpc = createTanstackQueryUtils(client);

// useQuery(orpc.contracts.byId.queryOptions({ input: { id } }))
// onError: (e) => { if (isDefinedError(e) && e.code === 'NOT_FOUND') ... }
```

## Lỗi thường gặp

- **`import { AppRouter }` thay vì `import type`** ở frontend, hoặc lib router import thẳng Drizzle, `pg`, biến môi trường. Code server và secret có nguy cơ vào bundle của trình duyệt.
- **Tưởng guard của Nest bảo vệ `/trpc`.** tRPC gắn bằng `app.use` đi vòng qua guard, pipe, interceptor và exception filter. Auth phải nằm trong middleware của tRPC, và nên có test gọi procedure khi không có token.
- **Đặt kiểm tra quyền ở `createContext`** rồi quên rằng procedure public cũng chạy qua đó, hoặc ngược lại, dùng `publicProcedure` cho procedure lẽ ra phải là `tenantProcedure`. Review nên nhìn procedure base trước tiên.
- **Không có `.output()`** và trả thẳng row từ DB. Type ở frontend suy ra từ kiểu trả về, nên `passwordHash` hiện ngay trong autocomplete và trong response.
- **Đưa lỗi DB vào `message` của `TRPCError`** hay vào `data` của `ORPCError`. Cả hai đều gửi sang client.
- **Đổi tên procedure như đổi tên hàm.** Refactor trong IDE rất dễ, nhưng app mobile hay tab trình duyệt đang mở vẫn gọi tên cũ. Procedure cũng là API công khai, cần deprecate như REST.
- **Dùng oRPC 2.0 beta theo tài liệu mới với code 1.x** (hoặc ngược lại). API khai báo route khác nhau giữa hai bản; ghim version cho mọi gói `@orpc/*` cùng một bản.

## Câu hỏi phỏng vấn

**1. tRPC khác REST + OpenAPI thế nào? Khi nào chọn tRPC?**

> Gợi ý: tRPC chia sẻ type qua `typeof appRouter`, không spec, không codegen, gọi như hàm, tích hợp TanStack Query sẵn. REST mô hình hoá tài nguyên, có HTTP semantics, cache, spec cho mọi ngôn ngữ. Chọn tRPC khi một team sở hữu cả FE và BE trong monorepo TypeScript, client đều là TS, deploy cùng nhịp. Không chọn khi có API public, client native, hay cần versioning dài hạn.

**2. Context và middleware trong tRPC hoạt động thế nào? Làm sao tạo `protectedProcedure`?**

> Gợi ý: `createContext` chạy mỗi request, đọc dữ liệu thô từ request. Middleware `.use()` chạy trước handler, có thể ném lỗi hoặc gọi `next({ ctx })` để mở rộng context, và TypeScript cập nhật kiểu context sau middleware. `protectedProcedure = t.procedure.use(auth)` làm `ctx.user` thành non-null. Xếp chồng tiếp `tenantProcedure` để kiểm tra membership và dựng tenant context.

**3. oRPC có gì mà tRPC không có?**

> Gợi ý: Contract-first qua `@orpc/contract` (frontend import contract, không import router), OpenAPI 3.1 có sẵn từ cùng định nghĩa (`.route()`, `OpenAPIHandler`, `OpenAPIGenerator`), lỗi có kiểu theo từng procedure (`.errors()`, `isDefinedError`), tích hợp NestJS qua `@Implement` để dùng guard và DI. Đánh đổi: hệ sinh thái nhỏ hơn và bản 2.0 đang beta với thay đổi API.

**4. Bạn gắn tRPC vào một app NestJS có sẵn thế nào? Có rủi ro gì?**

> Gợi ý: Dùng adapter Express `createExpressMiddleware` trong `main.ts`, lấy service đã khởi tạo bằng `app.get()` rồi đưa vào context. Rủi ro: request đi vòng qua guard, pipe, interceptor, filter của Nest, nên auth, rate limit, logging, format lỗi phải làm lại trong tRPC; CLS context của Nest có thể không có, cần `cls.run()` trong middleware. Nếu muốn RPC dùng được hạ tầng của Nest, oRPC với `@orpc/nest` hợp hơn.

## Bài tập

1. Thêm procedure `contracts.list` có phân trang bằng cursor vào router tRPC, dùng `useInfiniteQuery(trpc.contracts.list.infiniteQueryOptions(...))` ở frontend.
2. Viết test gọi `appRouter.createCaller(ctx)` (không qua HTTP) để kiểm tra: không token thì `UNAUTHORIZED`, token đúng nhưng tenant sai thì `NOT_FOUND`.
3. Chuyển `contracts.create` sang oRPC, thêm lỗi có kiểu `QUOTA_EXCEEDED` với `data: { limit }`, và hiện thông báo riêng cho lỗi đó ở frontend bằng `isDefinedError`.
4. Sinh `openapi.json` từ contract oRPC, chạy `oasdiff breaking` so với bản trước, rồi gọi thử endpoint REST bằng `curl`.

## Đọc thêm

- [tRPC: Concepts](https://trpc.io/docs/concepts)
- [tRPC: Middlewares](https://trpc.io/docs/server/middlewares)
- [tRPC: TanStack React Query](https://trpc.io/docs/client/tanstack-react-query/setup)
- [tRPC: Express adapter](https://trpc.io/docs/server/adapters/express)
- [oRPC: Contract-first](https://orpc.dev/docs/contract-first/define-contract)
- [oRPC: Implement contract in NestJS](https://orpc.dev/docs/openapi/integrations/implement-contract-in-nest)
- [oRPC: OpenAPI specification](https://orpc.dev/docs/openapi/openapi-specification)
- [oRPC: TanStack Query](https://orpc.dev/docs/integrations/tanstack-query)
