## Mục tiêu

- Dựng GraphQL server bằng `@nestjs/graphql` với Apollo driver, theo hướng code-first.
- Viết `@ObjectType`, `@Field`, `@InputType`, `@Resolver`, `@Query`, `@Mutation`, `@ResolveField`, và validate input bằng class-validator.
- Nhận diện vấn đề N+1 trong resolver và giải quyết bằng DataLoader tạo theo từng request.
- Áp dụng guard và lấy user hiện tại trong context GraphQL, nắm tổng quan về subscription.
- Bảo vệ server bằng giới hạn depth và complexity, và so sánh được REST với GraphQL.

## Khái niệm

GraphQL có **một endpoint** (`POST /graphql`). Client gửi một query mô tả đúng các trường nó cần, server trả về JSON cùng hình dạng. Server gồm **schema** (kiểu dữ liệu chặt chẽ) và **resolver**: mỗi field có thể có một hàm resolve riêng, và executor đi dọc cây query, gọi resolver của từng field. Với NestJS, resolver là provider, nên dùng DI, guard, interceptor, pipe như controller.

### Code-first và schema-first

| | Code-first | Schema-first |
|---|---|---|
| Nguồn sự thật | Class TypeScript + decorator, Nest sinh SDL (`autoSchemaFile`) | File `.graphql`, Nest sinh type TypeScript (`definitions`) |
| Hợp với | Team toàn TypeScript, refactor bằng IDE, không lặp khai báo | Thiết kế API trước, nhiều team hoặc nhiều ngôn ngữ cùng đọc schema |

Bài này dùng code-first. Cài đặt: `npm i @nestjs/graphql @nestjs/apollo @apollo/server @as-integrations/express5 graphql`.

### Các decorator chính

| Decorator | Vai trò |
|---|---|
| `@ObjectType()` + `@Field(() => Type, opts)` | Kiểu output. Mặc định field là **non-null**, cần `nullable: true` nếu có thể vắng. |
| `@InputType()` / `@ArgsType()` | Kiểu input của mutation, hoặc gom nhiều argument thành một class. Gắn được class-validator. |
| `@Resolver(() => Contract)` | Class chứa resolver cho một type. |
| `@Query()` / `@Mutation()` | Field gốc của `Query` (đọc) và `Mutation` (ghi). |
| `@ResolveField()` + `@Parent()` | Resolver cho một field của type: quan hệ, field tính toán. |
| `@Args('id', { type: () => ID })` | Đọc argument. |
| `@Context()` | Đọc context của request: `req`, loader, user. |

Kiểu TypeScript không đủ để suy ra kiểu GraphQL trong vài trường hợp, khi đó phải ghi rõ bằng `() => Type`: `number` (mặc định thành `Float`, cần `Int` thì ghi `() => Int`), khoá (`() => ID`), mảng (`() => [Contract]`), và union như `string | null` (metadata chỉ còn `Object`). Enum TypeScript phải đăng ký bằng `registerEnumType`.

### Vấn đề N+1 và DataLoader

Query `contracts(first: 50) { title client { name } }` sinh 1 query lấy 50 hợp đồng, rồi resolver `client` chạy **riêng cho từng hợp đồng**: thêm 50 query. Đây là N+1 (xem bài Index, transaction và vấn đề N+1). Với REST bạn sửa bằng JOIN, vì biết trước response cần gì. Với GraphQL, client chọn field, nên server không biết trước có cần `client` hay không.

**DataLoader** gom mọi lời gọi `load(id)` xảy ra trong cùng một tick thành **một** lần gọi `batchFn(ids)`, tức là một query `WHERE id = ANY($1)`. Quy tắc:

- `batchFn` phải trả về mảng **cùng độ dài và cùng thứ tự** với `keys`. Key không tìm thấy thì trả `null` (hoặc một `Error`), không được bỏ qua.
- **Mỗi request một instance.** DataLoader cache theo key. Dùng chung toàn app thì dữ liệu cũ mãi, bộ nhớ tăng mãi, và user A có thể thấy dữ liệu đã được tải với quyền của user B.
- Tạo loader trong hàm `context` của `GraphQLModule`. Hàm này chạy cho mỗi request, nên không cần provider `Scope.REQUEST` (scope lan ngược làm chậm cả cây provider, xem bài NestJS: module, controller, provider, DI).

### Guard và context

Guard, interceptor, pipe, filter đều áp dụng cho resolver, nhưng `ExecutionContext` có type `graphql`: `context.switchToHttp()` không dùng được. Dùng `GqlExecutionContext.create(context)` rồi `getContext().req`, `getArgs()`, `getInfo()`. `AuthGuard('jwt')` của Passport cần override `getRequest()` để trả về `req` từ context GraphQL. Mặc định enhancer **không** chạy cho `@ResolveField`. Muốn bật thì đặt `fieldResolverEnhancers: ['guards']`, nhưng nhớ rằng khi đó guard chạy cho từng field của từng phần tử.

Lỗi trong GraphQL không dùng status code: response thường vẫn là `200`, kèm mảng `errors` (`HttpException` được chuyển thành `extensions.code` như `FORBIDDEN`, `BAD_REQUEST`). Một field lỗi chỉ làm field đó thành `null`, phần còn lại vẫn trả về, nên client phải luôn kiểm tra `errors`.

### Subscription (tổng quan)

Subscription là field gốc thứ ba: client giữ một kết nối WebSocket (giao thức `graphql-ws`) và nhận dữ liệu mỗi khi có sự kiện. Bật bằng `subscriptions: { 'graphql-ws': true }`, khai báo `@Subscription(() => Contract)` trả về `pubSub.asyncIterableIterator('contractUpdated')`, còn mutation gọi `pubSub.publish(...)`. `PubSub` của `graphql-subscriptions` chỉ chạy trong một process, nhiều instance thì dùng bản Redis (`graphql-redis-subscriptions`). Xác thực ở `onConnect` của `graphql-ws` bằng `connectionParams`. Với realtime đơn giản, gateway Socket.IO hoặc SSE (bài WebSocket gateway và Socket.IO) thường dễ vận hành hơn.

### Bảo vệ server: depth và complexity

Client tự viết query, nên một query lồng sâu (`contracts { client { contracts { client { ... } } } }`), hay một query dùng alias để gọi một field đắt 500 lần, có thể làm sập database. Các lớp phòng thủ:

- **Giới hạn depth**: `validationRules: [depthLimit(6)]` (thư viện `graphql-depth-limit`).
- **Giới hạn complexity**: `graphql-query-complexity` trong một Apollo plugin (`@Plugin()` của `@nestjs/apollo`, có sẵn mẫu trong tài liệu Nest). Mỗi field có `complexity` (`@Field({ complexity: 5 })`), field danh sách nhân theo `first`. Lưu ý: ở `@nestjs/apollo` 14, operation đi qua `graphql-ws` không chạy Apollo plugin, chỉ chạy `validationRules`.
- **Phân trang bắt buộc** với giới hạn trên của `first`, rate limit theo client, và với client của chính bạn thì dùng persisted query (chỉ chấp nhận các query đã đăng ký trước).

### REST hay GraphQL

| | REST | GraphQL |
|---|---|---|
| Lấy dữ liệu | Nhiều endpoint, dễ thừa hoặc thiếu dữ liệu | Một query lấy đúng field cần, nhiều tài nguyên một lần |
| HTTP cache, CDN | Tự nhiên (GET + URL) | Khó (POST), cần persisted query hoặc cache ở client |
| Lỗi | Status code | `200` + mảng `errors`, có thể trả dữ liệu một phần |
| Hiệu năng server | Dự đoán được theo endpoint | Phụ thuộc query của client: cần DataLoader, giới hạn complexity |
| Kiểu và tài liệu | OpenAPI (tuỳ chọn) | Schema bắt buộc, introspection, codegen cho client |
| Hợp với | API public, upload file, webhook, cần cache mạnh | Nhiều client (web, mobile) cần dữ liệu khác nhau, giao diện lồng nhau |

## Ví dụ

Thêm `npm i dataloader graphql-depth-limit class-validator class-transformer` và `app.useGlobalPipes(new ValidationPipe({ transform: true }))` trong `main.ts`. `ClientsService.findByIds(ids)` chạy một query `WHERE id = ANY($1)` và log mỗi lần được gọi. `ContractsService` có `list`, `findOne`, `create` như bài Database trong NestJS: Prisma, TypeORM và transaction.

```ts
// src/contracts/models/contract.model.ts
import { Field, ID, Int, ObjectType, registerEnumType } from '@nestjs/graphql';

export enum ContractStatus { DRAFT = 'DRAFT', SIGNED = 'SIGNED', EXPIRED = 'EXPIRED' }
registerEnumType(ContractStatus, { name: 'ContractStatus' });

@ObjectType()
export class Client {
  @Field(() => ID) id: string;
  @Field() name: string;
}

@ObjectType({ description: 'Hợp đồng' })
export class Contract {
  @Field(() => ID) id: string;
  @Field() title: string;
  @Field(() => ContractStatus) status: ContractStatus;
  @Field(() => Int) pages: number; // không ghi Int thì thành Float
  @Field(() => Date, { nullable: true }) signedAt: Date | null; // union → bắt buộc ghi kiểu
  clientId: string; // không có @Field → không lộ ra schema; field `client` do @ResolveField cung cấp
}
```

```ts
// src/contracts/dto/contract.inputs.ts
import { ArgsType, Field, ID, InputType, Int } from '@nestjs/graphql';
import { IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';

@InputType()
export class CreateContractInput {
  @Field() @IsString() @Length(3, 200) title: string;
  @Field(() => ID) @IsString() clientId: string;
  @Field(() => Int) @IsInt() @Min(1) @Max(2000) pages: number;
}

@ArgsType()
export class ListContractsArgs {
  @Field(() => Int, { defaultValue: 20 }) @IsInt() @Min(1) @Max(100) first = 20; // chặn trang quá lớn
  @Field(() => ID, { nullable: true }) @IsOptional() @IsString() after?: string;
}
```

```ts
// src/graphql/loaders.ts
import DataLoader from 'dataloader';
import type { Request } from 'express';
import type { ClientsService } from '../clients/clients.service.js';
import type { Client } from '../contracts/models/contract.model.js';

export function createLoaders(clients: ClientsService) {
  return {
    client: new DataLoader<string, Client | null>(async (ids) => {
      const rows = await clients.findByIds([...ids]); // MỘT query cho cả batch
      const byId = new Map(rows.map((c) => [c.id, c]));
      return ids.map((id) => byId.get(id) ?? null); // cùng độ dài, cùng thứ tự với ids
    }),
  };
}

export interface GqlContext {
  req: Request & { user?: { id: number; roles: string[] } };
  loaders: ReturnType<typeof createLoaders>;
}
```

```ts
// src/common/gql-auth.guard.ts
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import type { GqlContext } from '../graphql/loaders.js';

@Injectable()
export class GqlAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { req } = GqlExecutionContext.create(context).getContext<GqlContext>(); // không phải switchToHttp()
    // Demo: thực tế verify JWT (xem bài Authentication và authorization: Passport, JWT, RBAC)
    if (req.headers.authorization !== 'Bearer dev-token') throw new UnauthorizedException();
    req.user = { id: 1, roles: ['lawyer'] };
    return true;
  }
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => GqlExecutionContext.create(context).getContext<GqlContext>().req.user,
);
```

```ts
// src/contracts/contracts.resolver.ts
import { UseGuards } from '@nestjs/common';
import { Args, Context, ID, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { CurrentUser, GqlAuthGuard } from '../common/gql-auth.guard.js';
import type { GqlContext } from '../graphql/loaders.js';
import { ContractsService } from './contracts.service.js';
import { CreateContractInput, ListContractsArgs } from './dto/contract.inputs.js';
import { Client, Contract } from './models/contract.model.js';

@Resolver(() => Contract)
export class ContractsResolver {
  constructor(private readonly contracts: ContractsService) {}

  @Query(() => [Contract])
  contracts(@Args() args: ListContractsArgs) {
    return this.contracts.list(args.first, args.after);
  }

  @Query(() => Contract, { nullable: true })
  contract(@Args('id', { type: () => ID }) id: string) {
    return this.contracts.findOne(id);
  }

  @Mutation(() => Contract)
  @UseGuards(GqlAuthGuard)
  createContract(@Args('input') input: CreateContractInput, @CurrentUser() user: { id: number }) {
    return this.contracts.create(input, user.id); // input đã qua ValidationPipe
  }

  // Chạy MỘT LẦN CHO MỖI hợp đồng trong kết quả → phải đi qua DataLoader
  @ResolveField(() => Client)
  client(@Parent() contract: Contract, @Context() ctx: GqlContext) {
    return ctx.loaders.client.load(contract.clientId);
  }
}
```

```ts
// src/app.module.ts
import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import type { Request } from 'express';
import depthLimit from 'graphql-depth-limit';
import { join } from 'node:path';
import { ClientsModule } from './clients/clients.module.js';
import { ClientsService } from './clients/clients.service.js';
import { ContractsModule } from './contracts/contracts.module.js';
import { createLoaders } from './graphql/loaders.js';

@Module({
  imports: [
    GraphQLModule.forRootAsync<ApolloDriverConfig>({
      driver: ApolloDriver,
      imports: [ClientsModule], // ClientsModule export ClientsService
      inject: [ClientsService],
      useFactory: (clients: ClientsService) => ({
        autoSchemaFile: join(process.cwd(), 'src/schema.gql'), // code-first: Nest sinh SDL từ class
        sortSchema: true,
        // Chạy cho MỖI request: loader mới, cache mới, không lẫn dữ liệu giữa các user
        context: ({ req }: { req: Request }) => ({ req, loaders: createLoaders(clients) }),
        validationRules: [depthLimit(6)],
        introspection: process.env.NODE_ENV !== 'production',
      }),
    }),
    ContractsModule, // providers: [ContractsResolver, ContractsService]
  ],
})
export class AppModule {}
```

Mở `http://localhost:3000/graphql` trên trình duyệt để có IDE (GraphiQL hoặc Apollo Sandbox, tuỳ phiên bản), rồi chạy:

```text
query {
  contracts(first: 50) {
    id
    title
    status
    client { name }
  }
}

mutation {
  createContract(input: { title: "NDA", clientId: "c1", pages: 3 }) { id status }
}
```

Với DataLoader, log của `ClientsService` chỉ có **một** dòng cho 50 hợp đồng. Bỏ loader, gọi thẳng `clients.findByIds([contract.clientId])` trong `client()`, sẽ thấy 50 dòng. Mutation không có header `Authorization: Bearer dev-token` trả `errors[0].extensions.code = "UNAUTHENTICATED"`, còn `title: "A"` trả `BAD_REQUEST` với thông báo của class-validator.

## Lỗi thường gặp

- **Gọi DB trực tiếp trong `@ResolveField`.** N+1 ẩn: dev với 5 bản ghi thấy nhanh, production với trang 100 bản ghi thì chậm.
- **DataLoader là singleton toàn app.** Cache không bao giờ hết hạn, bộ nhớ tăng mãi, dữ liệu lẫn giữa các user.
- **`batchFn` trả mảng sai thứ tự hoặc thiếu phần tử**, vì DB không trả theo thứ tự `ids`. Hợp đồng A nhận nhầm khách hàng của hợp đồng B. Luôn map lại theo `ids`.
- **Dùng `context.switchToHttp().getRequest()` trong guard GraphQL** hoặc dùng `AuthGuard('jwt')` mà không override `getRequest()`. Request là `undefined`, và guard fail khó hiểu.
- **Field kiểu `number` không ghi `Int`**, hoặc `string | null` không ghi kiểu. Schema ra `Float`, hoặc Nest báo lỗi không suy ra được kiểu lúc khởi động.
- **Không giới hạn depth, complexity và kích thước trang.** Một query vài dòng có thể kéo hàng triệu bản ghi.
- **Client chỉ nhìn status HTTP.** Response `200` vẫn có thể chứa `errors` và dữ liệu một phần.

## Câu hỏi phỏng vấn

**1. Vấn đề N+1 trong GraphQL là gì? DataLoader giải quyết ra sao?**

> Gợi ý: Mỗi field có resolver riêng, nên field quan hệ (`client` của từng `contract`) chạy một query cho mỗi phần tử: 1 query danh sách + N query quan hệ. DataLoader gom các `load(key)` trong cùng một tick thành một lần `batchFn(keys)`, tức một query `IN`/`ANY`, và cache theo key trong phạm vi request. `batchFn` phải trả mảng cùng thứ tự và độ dài với `keys`. Loader tạo mới cho mỗi request (trong `context`) để không lẫn dữ liệu và quyền giữa các user.

**2. Code-first và schema-first khác nhau thế nào? Bạn chọn cái nào?**

> Gợi ý: Code-first: class TypeScript và decorator là nguồn sự thật, Nest sinh SDL, refactor bằng IDE, không lặp khai báo. Schema-first: file `.graphql` là nguồn sự thật, Nest sinh type TypeScript, hợp khi thiết kế API trước hoặc nhiều team và ngôn ngữ cùng dùng schema. Team toàn TypeScript thường chọn code-first. Dù cách nào cũng nên commit file schema sinh ra và review thay đổi của nó trong PR để phát hiện breaking change.

**3. Làm sao áp dụng authentication và authorization cho GraphQL trong NestJS?**

> Gợi ý: Middleware HTTP vẫn chạy (GraphQL đi qua một request HTTP). Đưa `req` vào `context`, guard dùng `GqlExecutionContext.create(ctx).getContext().req`. Với Passport thì override `getRequest()`. `@CurrentUser()` là param decorator đọc từ context GraphQL. Phân quyền theo field bằng guard trên `@ResolveField` (cần `fieldResolverEnhancers`) hoặc kiểm tra trong service. Subscription xác thực ở `onConnect` của `graphql-ws`. Nhớ lọc dữ liệu theo quyền ở tầng truy vấn, vì client chọn được mọi field có trong schema.

**4. Bạn bảo vệ GraphQL API trước query độc hại hoặc quá nặng thế nào?**

> Gợi ý: Giới hạn depth bằng validation rule, giới hạn complexity (mỗi field có trọng số, field danh sách nhân theo `first`), bắt buộc phân trang với `first` tối đa, đếm cả alias và batch nhiều operation. Rate limit theo complexity thay vì theo số request. Persisted query cho client của mình, tắt introspection ở production nếu API không public. Thêm timeout cho truy vấn DB. Kiểm tra rằng các giới hạn này cũng áp dụng cho operation qua WebSocket.

**5. Khi nào chọn GraphQL thay vì REST?**

> Gợi ý: GraphQL hợp khi nhiều client (web, mobile, đối tác) cần các hình dạng dữ liệu khác nhau, giao diện lồng nhiều cấp, muốn giảm số round trip và có schema chặt để codegen. REST hợp với API public cần HTTP cache và CDN, upload file, webhook, thao tác đơn giản, và hiệu năng dễ dự đoán. GraphQL đòi hỏi thêm DataLoader, giới hạn complexity, cách xử lý lỗi khác, và quan sát theo operation thay vì theo URL. Nhiều hệ thống dùng cả hai.

## Bài tập

1. Thêm type `Clause` (điều khoản) và field `Contract.clauses(first: Int)` có DataLoader theo `contractId`. Viết query lấy 20 hợp đồng kèm 5 điều khoản đầu, và đếm số query SQL.
2. Thêm `@ResolveField() isExpiringSoon: boolean` tính từ `signedAt`. Bật `fieldResolverEnhancers: ['guards']`, gắn guard chỉ cho role `lawyer` xem field này, và kiểm tra response khi thiếu quyền.
3. Cài `ComplexityPlugin` theo tài liệu Nest với giới hạn 200. Đặt `complexity` cho `client` và `clauses`, rồi tìm một query vượt giới hạn.
4. Thêm subscription `contractUpdated(id: ID!)` dùng `PubSub`, phát từ mutation `signContract`. Thử với hai tab GraphiQL.

## Đọc thêm

- [NestJS: GraphQL quick start](https://docs.nestjs.com/graphql/quick-start)
- [NestJS: Resolvers](https://docs.nestjs.com/graphql/resolvers)
- [NestJS: GraphQL guards and interceptors](https://docs.nestjs.com/graphql/other-features)
- [NestJS: Subscriptions](https://docs.nestjs.com/graphql/subscriptions)
- [NestJS: Complexity](https://docs.nestjs.com/graphql/complexity)
- [DataLoader](https://github.com/graphql/dataloader)
- [GraphQL: Best practices](https://graphql.org/learn/best-practices/)
