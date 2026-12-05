## Goals

- Build a GraphQL server with `@nestjs/graphql` and the Apollo driver, code-first.
- Write `@ObjectType`, `@Field`, `@InputType`, `@Resolver`, `@Query`, `@Mutation`, `@ResolveField`, and validate input with class-validator.
- Spot the N+1 problem in resolvers and solve it with a DataLoader created per request.
- Apply guards and get the current user from the GraphQL context, and get an overview of subscriptions.
- Protect the server with depth and complexity limits, and compare REST with GraphQL.

## Concepts

GraphQL has **one endpoint** (`POST /graphql`). The client sends a query describing exactly the fields it needs, and the server returns JSON of the same shape. The server consists of a **schema** (strict types) and **resolvers**: each field can have its own resolve function, and the executor walks the query tree, calling each field's resolver. In NestJS, resolvers are providers, so they use DI, guards, interceptors and pipes just like controllers.

### Code-first and schema-first

| | Code-first | Schema-first |
|---|---|---|
| Source of truth | TypeScript classes + decorators, Nest generates the SDL (`autoSchemaFile`) | `.graphql` files, Nest generates TypeScript types (`definitions`) |
| Fits | All-TypeScript teams, refactoring in the IDE, no duplicated declarations | Designing the API first, several teams or languages reading the schema |

This lesson uses code-first. Setup: `npm i @nestjs/graphql @nestjs/apollo @apollo/server @as-integrations/express5 graphql`.

### The main decorators

| Decorator | Role |
|---|---|
| `@ObjectType()` + `@Field(() => Type, opts)` | Output type. Fields are **non-null** by default; use `nullable: true` if they may be missing. |
| `@InputType()` / `@ArgsType()` | Input type of a mutation, or several arguments grouped into one class. Can carry class-validator decorators. |
| `@Resolver(() => Contract)` | A class holding the resolvers for one type. |
| `@Query()` / `@Mutation()` | Root fields of `Query` (reads) and `Mutation` (writes). |
| `@ResolveField()` + `@Parent()` | Resolver for one field of a type: relations, computed fields. |
| `@Args('id', { type: () => ID })` | Reads an argument. |
| `@Context()` | Reads the request context: `req`, loaders, user. |

In some cases the TypeScript type isn't enough to infer the GraphQL type, and you must spell it out with `() => Type`: `number` (defaults to `Float`; if you need `Int`, write `() => Int`), keys (`() => ID`), arrays (`() => [Contract]`), and unions such as `string | null` (the metadata is just `Object`). TypeScript enums must be registered with `registerEnumType`.

### The N+1 problem and DataLoader

The query `contracts(first: 50) { title client { name } }` runs 1 query to fetch 50 contracts, then the `client` resolver runs **separately for each contract**: 50 more queries. This is N+1 (see the Indexes, transactions and the N+1 problem lesson). With REST you fix it with a JOIN, because you know in advance what the response needs. With GraphQL the client picks the fields, so the server doesn't know in advance whether `client` is needed.

**DataLoader** collects every `load(id)` call made within the same tick into **one** call to `batchFn(ids)`, that is one `WHERE id = ANY($1)` query. The rules:

- `batchFn` must return an array of **the same length and the same order** as `keys`. For a key that isn't found, return `null` (or an `Error`); never skip it.
- **One instance per request.** DataLoader caches by key. Shared across the whole app, data goes stale forever, memory grows forever, and user A may see data that was loaded with user B's permissions.
- Create loaders in the `context` function of `GraphQLModule`. That function runs for every request, so no `Scope.REQUEST` provider is needed (scope bubbles up and slows down the whole provider tree, see the NestJS: modules, controllers, providers, DI lesson).

### Guards and context

Guards, interceptors, pipes and filters all apply to resolvers, but the `ExecutionContext` has type `graphql`: `context.switchToHttp()` doesn't work. Use `GqlExecutionContext.create(context)`, then `getContext().req`, `getArgs()`, `getInfo()`. Passport's `AuthGuard('jwt')` needs `getRequest()` overridden to return the `req` from the GraphQL context. By default enhancers do **not** run for `@ResolveField`. To enable them set `fieldResolverEnhancers: ['guards']`, but remember that the guard then runs for every field of every item.

Errors in GraphQL don't use status codes: the response is usually still `200`, with an `errors` array (`HttpException`s are turned into an `extensions.code` such as `FORBIDDEN` or `BAD_REQUEST`). A failing field only becomes `null`, the rest is still returned, so clients must always check `errors`.

### Subscriptions (overview)

Subscriptions are the third root field: the client keeps a WebSocket connection open (the `graphql-ws` protocol) and receives data whenever an event happens. Enable them with `subscriptions: { 'graphql-ws': true }`, declare `@Subscription(() => Contract)` returning `pubSub.asyncIterableIterator('contractUpdated')`, and have mutations call `pubSub.publish(...)`. The `PubSub` from `graphql-subscriptions` only works within one process; with several instances use a Redis-backed one (`graphql-redis-subscriptions`). Authenticate in `graphql-ws`'s `onConnect` using `connectionParams`. For simple realtime needs, a Socket.IO gateway or SSE (the WebSocket gateways and Socket.IO lesson) is often easier to operate.

### Protecting the server: depth and complexity

Clients write their own queries, so a deeply nested query (`contracts { client { contracts { client { ... } } } }`), or a query using aliases to call an expensive field 500 times, can bring the database down. The layers of defense:

- **Depth limit**: `validationRules: [depthLimit(6)]` (the `graphql-depth-limit` library).
- **Complexity limit**: `graphql-query-complexity` in an Apollo plugin (`@Plugin()` from `@nestjs/apollo`, with a ready-made sample in the Nest docs). Each field has a `complexity` (`@Field({ complexity: 5 })`), and list fields multiply by `first`. Note: in `@nestjs/apollo` 14, operations over `graphql-ws` don't run Apollo plugins, only `validationRules`.
- **Mandatory pagination** with an upper bound on `first`, per-client rate limiting, and for your own clients, persisted queries (only accept queries registered in advance).

### REST or GraphQL

| | REST | GraphQL |
|---|---|---|
| Fetching data | Many endpoints, easy to over- or under-fetch | One query gets exactly the needed fields, several resources at once |
| HTTP cache, CDN | Natural (GET + URL) | Hard (POST), needs persisted queries or client-side caching |
| Errors | Status codes | `200` + an `errors` array, possibly with partial data |
| Server performance | Predictable per endpoint | Depends on the client's query: needs DataLoader, complexity limits |
| Types and docs | OpenAPI (optional) | Mandatory schema, introspection, codegen for clients |
| Fits | Public APIs, file uploads, webhooks, heavy caching | Many clients (web, mobile) needing different data, nested UIs |

## Examples

Add `npm i dataloader graphql-depth-limit class-validator class-transformer` and `app.useGlobalPipes(new ValidationPipe({ transform: true }))` in `main.ts`. `ClientsService.findByIds(ids)` runs one `WHERE id = ANY($1)` query and logs each call. `ContractsService` has `list`, `findOne` and `create` as in the Databases in NestJS: Prisma, TypeORM and transactions lesson.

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

@ObjectType({ description: 'A contract' })
export class Contract {
  @Field(() => ID) id: string;
  @Field() title: string;
  @Field(() => ContractStatus) status: ContractStatus;
  @Field(() => Int) pages: number; // without Int it becomes Float
  @Field(() => Date, { nullable: true }) signedAt: Date | null; // union → the type must be spelled out
  clientId: string; // no @Field → not exposed in the schema; the `client` field comes from @ResolveField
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
  @Field(() => Int, { defaultValue: 20 }) @IsInt() @Min(1) @Max(100) first = 20; // blocks oversized pages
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
      const rows = await clients.findByIds([...ids]); // ONE query for the whole batch
      const byId = new Map(rows.map((c) => [c.id, c]));
      return ids.map((id) => byId.get(id) ?? null); // same length, same order as ids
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
    const { req } = GqlExecutionContext.create(context).getContext<GqlContext>(); // not switchToHttp()
    // Demo: in reality verify a JWT (see the Authentication and authorization: Passport, JWT, RBAC lesson)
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
    return this.contracts.create(input, user.id); // input has been through ValidationPipe
  }

  // Runs ONCE PER contract in the result → must go through the DataLoader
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
      imports: [ClientsModule], // ClientsModule exports ClientsService
      inject: [ClientsService],
      useFactory: (clients: ClientsService) => ({
        autoSchemaFile: join(process.cwd(), 'src/schema.gql'), // code-first: Nest generates the SDL from classes
        sortSchema: true,
        // Runs for EVERY request: new loaders, new cache, no data mixed between users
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

Open `http://localhost:3000/graphql` in a browser to get an IDE (GraphiQL or Apollo Sandbox, depending on the version), then run:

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

With the DataLoader, the `ClientsService` log shows only **one** line for 50 contracts. Remove the loader and call `clients.findByIds([contract.clientId])` directly in `client()`, and you'll see 50 lines. The mutation without the `Authorization: Bearer dev-token` header returns `errors[0].extensions.code = "UNAUTHENTICATED"`, while `title: "A"` returns `BAD_REQUEST` with class-validator's message.

## Common mistakes

- **Querying the DB directly in a `@ResolveField`.** Hidden N+1: fast in development with 5 records, slow in production with pages of 100.
- **A DataLoader that is an app-wide singleton.** The cache never expires, memory grows forever, and data gets mixed between users.
- **A `batchFn` returning an array in the wrong order or with missing items**, because the DB doesn't return rows in `ids` order. Contract A gets contract B's client. Always map back by `ids`.
- **Using `context.switchToHttp().getRequest()` in a GraphQL guard**, or using `AuthGuard('jwt')` without overriding `getRequest()`. The request is `undefined`, and the guard fails in confusing ways.
- **A `number` field without `Int`**, or `string | null` without an explicit type. The schema ends up with `Float`, or Nest fails at startup because it can't infer the type.
- **No limits on depth, complexity and page size.** A few lines of query can pull millions of records.
- **Clients that only look at the HTTP status.** A `200` response can still contain `errors` and partial data.

## Interview questions

**1. What is the N+1 problem in GraphQL? How does DataLoader solve it?**

> Hint: Every field has its own resolver, so a relation field (`client` of each `contract`) runs one query per item: 1 list query + N relation queries. DataLoader collects the `load(key)` calls made in the same tick into one `batchFn(keys)` call, that is one `IN`/`ANY` query, and caches by key within the request. `batchFn` must return an array in the same order and of the same length as `keys`. Loaders are created fresh for each request (in `context`) so that data and permissions don't leak between users.

**2. How do code-first and schema-first differ? Which do you choose?**

> Hint: Code-first: TypeScript classes and decorators are the source of truth, Nest generates the SDL, refactoring works in the IDE, no duplicated declarations. Schema-first: `.graphql` files are the source of truth, Nest generates TypeScript types; it fits when designing the API first or when several teams and languages share the schema. All-TypeScript teams usually pick code-first. Either way, commit the generated schema file and review its changes in PRs to catch breaking changes.

**3. How do you apply authentication and authorization to GraphQL in NestJS?**

> Hint: HTTP middleware still runs (GraphQL travels over an HTTP request). Put `req` into the `context`, and guards use `GqlExecutionContext.create(ctx).getContext().req`. With Passport, override `getRequest()`. `@CurrentUser()` is a param decorator reading from the GraphQL context. Field-level authorization uses guards on `@ResolveField` (requires `fieldResolverEnhancers`) or checks in the service. Subscriptions authenticate in `graphql-ws`'s `onConnect`. Remember to filter data by permission at the query level, because clients can select any field in the schema.

**4. How do you protect a GraphQL API from malicious or overly heavy queries?**

> Hint: Limit depth with a validation rule, limit complexity (each field has a weight, list fields multiply by `first`), require pagination with a maximum `first`, and count aliases and batches of several operations too. Rate limit by complexity instead of by request count. Use persisted queries for your own clients, and disable introspection in production if the API isn't public. Add timeouts to DB queries. Check that these limits also apply to operations over WebSocket.

**5. When would you choose GraphQL over REST?**

> Hint: GraphQL fits when many clients (web, mobile, partners) need different data shapes, UIs are deeply nested, you want fewer round trips and a strict schema for codegen. REST fits public APIs that need HTTP caching and CDNs, file uploads, webhooks, simple operations and predictable performance. GraphQL also demands DataLoaders, complexity limits, a different error model, and monitoring per operation rather than per URL. Many systems use both.

## Exercises

1. Add a `Clause` type and a `Contract.clauses(first: Int)` field with a DataLoader keyed by `contractId`. Write a query fetching 20 contracts with their first 5 clauses, and count the SQL queries.
2. Add a `@ResolveField() isExpiringSoon: boolean` computed from `signedAt`. Enable `fieldResolverEnhancers: ['guards']`, attach a guard that lets only the `lawyer` role see this field, and check the response when the permission is missing.
3. Install the `ComplexityPlugin` from the Nest docs with a limit of 200. Set a `complexity` on `client` and `clauses`, then find a query that exceeds the limit.
4. Add a `contractUpdated(id: ID!)` subscription using `PubSub`, published from a `signContract` mutation. Try it with two GraphiQL tabs.

## Further reading

- [NestJS: GraphQL quick start](https://docs.nestjs.com/graphql/quick-start)
- [NestJS: Resolvers](https://docs.nestjs.com/graphql/resolvers)
- [NestJS: GraphQL guards and interceptors](https://docs.nestjs.com/graphql/other-features)
- [NestJS: Subscriptions](https://docs.nestjs.com/graphql/subscriptions)
- [NestJS: Complexity](https://docs.nestjs.com/graphql/complexity)
- [DataLoader](https://github.com/graphql/dataloader)
- [GraphQL: Best practices](https://graphql.org/learn/best-practices/)
