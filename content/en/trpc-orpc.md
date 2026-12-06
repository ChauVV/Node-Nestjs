## Goals

- Understand what "type-safe RPC" means in the TypeScript ecosystem, and how it differs from REST + OpenAPI.
- Write routers, procedures, context and middleware with tRPC 11 and use them through TanStack Query.
- Use oRPC 1.x contract-first, generate OpenAPI from the contract, and implement the contract directly in a NestJS controller.
- Put auth and tenant context into RPC middleware, and handle typed errors without leaking internals.
- Know when RPC is a bad fit, and choose between tRPC, oRPC and REST + OpenAPI.

## Concepts

The End-to-end type-safe APIs: Zod, OpenAPI and contracts lesson used an OpenAPI spec as the bridge, which requires a codegen step. Type-safe RPC drops that step: the frontend `import type`s the server router's type directly, and TypeScript infers everything. For a frontend developer it feels like calling a fully typed async function, and the TanStack Query integration needs almost no extra code.

### What RPC means here

RPC here isn't gRPC or JSON-RPC in the protocol sense. It's the idea of "calling server functions like local functions": `client.contracts.byId({ id })`. Underneath it's still HTTP: tRPC sends queries as `GET /trpc/contracts.byId?input=...` and mutations as `POST`, and can merge several calls into one request (batching). The difference from REST:

- REST models **resources** (`/contracts/:id`) with methods, status codes and HTTP caching; anyone can call it, from any language.
- RPC models **operations** (`contracts.sign`), types flow straight from server to client, but the client pretty much has to be TypeScript and live in the same repo (or receive the types as a package).

The key point: the frontend only imports a **type** (`import type { AppRouter }`). Not a single line of server code enters the bundle, but if you accidentally use a regular import, it can.

### tRPC 11: routers, procedures, context, middleware

- `initTRPC.context<Context>().create()` initializes once and returns the builder `t`.
- **Context** is created per request by `createContext({ req, res })`: read headers and tokens, attach services.
- A **procedure** is one endpoint: `.input(schema)` validates (Zod or any Standard Schema library), `.output(schema)` is optional, then `.query()` (read), `.mutation()` (write) or `.subscription()` (streamed over SSE).
- **Middleware** `.use(async ({ ctx, next }) => next({ ctx: { user } }))` runs before the handler, can block, or **narrow the type** of the context: after an auth middleware, `ctx.user` is no longer `User | null`. From that you build reusable `protectedProcedure` and `tenantProcedure`.
- A **router** groups nested procedures; `export type AppRouter = typeof appRouter` is the only thing the frontend needs.

### tRPC and TanStack Query

tRPC 11's `@trpc/tanstack-react-query` package doesn't wrap its own hooks; it generates **options** for TanStack Query: `useQuery(trpc.contracts.byId.queryOptions({ id }))`, `useMutation(trpc.contracts.create.mutationOptions())`. Query keys are generated from the path and input; `trpc.contracts.pathFilter()` invalidates a whole branch. Because they are plain options, you can use everything TanStack Query offers: `prefetchQuery` in a Server Component, `useSuspenseQuery`, `select`. The older `@trpc/react-query` package (the `trpc.x.useQuery()` style) still works, but new code should use this one.

### oRPC: contract-first and OpenAPI

oRPC shares the idea but has three big differences:

1. **Contract-first**: `@orpc/contract` lets you define a contract (`oc.input(...).output(...)`) in a lib with no server code, then `implement(contract)` on the server. The frontend imports the contract, not the router.
2. **OpenAPI is first-class**: `.route({ method: 'GET', path: '/contracts/{id}' })` turns a procedure into a REST endpoint, `OpenAPIHandler` serves it, and `OpenAPIGenerator` produces a 3.1 spec. One codebase serves both the TypeScript frontend (RPC) and other clients (REST + spec).
3. **Typed errors**: `.errors({ NOT_FOUND: { data: schema } })` so the client knows exactly which errors can happen and what shape their `data` has.

TanStack Query goes through `@orpc/tanstack-query`: `orpc.contracts.byId.queryOptions({ input: { id } })`. A note on versions: this lesson uses oRPC 1.x (the stable release). Version 2.0 is in beta and changes some APIs (for example how routes are declared), so pin versions and read the docs for the right release.

### Mounting in NestJS

| Approach | How | Nest guards, pipes, filters | DI |
|---|---|---|---|
| tRPC as Express middleware | `app.use('/trpc', createExpressMiddleware(...))` in `main.ts` | Do **not** run; auth must live in tRPC middleware | Get services with `app.get()` and put them in the context |
| oRPC via `@orpc/nest` | `@Implement(contract.x)` on a controller method | Run as usual | Constructor injection like any controller |
| Separate | RPC runs in a Next.js route handler, calling shared domain libs | Not involved | Wire it yourself |

The community library `nestjs-trpc` offers decorators for tRPC, but check how well it's maintained before using it. `@orpc/nest` requires ESM (Nest 12 supports it out of the box, Nest 11 needs extra configuration), and the docs recommend disabling Nest's body parser (`bodyParser: false`) so oRPC parses bodies itself.

### Auth and tenant context in middleware

With tRPC, `createContext` only reads raw data (headers, tokens), while middleware does the authentication and type narrowing. Tenants follow the same rules as the Multi-tenant SaaS architecture lesson: the header is just the client's choice, the middleware checks membership before setting the verified `tenantId`, and calls `next()` inside `cls.run()` so repositories using `TenantDb` keep working. Watch out for batching: several procedures in one HTTP request share one context, so don't write per-procedure data into the shared context.

### Error handling

- tRPC: throw `new TRPCError({ code: 'NOT_FOUND', message })`. Codes map to HTTP statuses (`UNAUTHORIZED` 401, `FORBIDDEN` 403, `BAD_REQUEST` 400, `CONFLICT` 409, `TOO_MANY_REQUESTS` 429). Unknown errors become `INTERNAL_SERVER_ERROR`. `errorFormatter` lets you add `zodError: z.flattenError(cause)` so forms can show per-field errors. Stack traces should only be returned in dev.
- oRPC: `new ORPCError('NOT_FOUND')`, or `errors.NOT_FOUND()` once `.errors()` is declared. On the client, `isDefinedError(error)` narrows to the declared error union. An error's `data` is sent to the client, so never put sensitive information in it.
- Both: don't let DB error messages or SQL leak out; log 5xx errors with the request id.

### When RPC is a bad fit

- **Public or partner APIs**: they need documentation, long-term stability, and to call from their own language.
- **Non-TypeScript clients**: native iOS/Android apps, Go or Python services. oRPC copes better thanks to OpenAPI; tRPC doesn't.
- **Heavy reliance on HTTP/CDN caching**: RPC URLs are usually cache-unfriendly, and mutations are always POST.
- **Long-term versioning**: RPC encourages deploying FE and BE together. Old mobile app versions living for months break when you rename a procedure.
- **Separate repos**: without a monorepo you have to publish the types as a package, losing most of the convenience.

### Comparison

| | tRPC | oRPC | REST + OpenAPI |
|---|---|---|---|
| Source of truth | The server's router | A contract or router | The spec, or code that generates it |
| Codegen | No | No (TS), plus a spec for other clients | Yes (`openapi-typescript`, Orval) |
| OpenAPI | Not built in, needs community libraries | Built in, OpenAPI 3.1 | Yes |
| Non-TS clients | Hard | Yes, via REST + spec | Yes |
| Typed errors | Shared codes, `data` via `errorFormatter` | Declared per procedure | By status code in the spec |
| TanStack Query | Generated `queryOptions` | Generated `queryOptions` | `openapi-react-query`, Orval |
| NestJS integration | Middleware, bypasses guards/pipes | `@orpc/nest`, guards and DI work | Native |
| HTTP caching | Limited | Good with REST routes | Good |
| Ecosystem | Largest, mature | Newer, growing fast | Industry standard |

## Examples

The tRPC router lives in a lib (`libs/api-rpc`) and depends on service **interfaces**, not on Nest. The frontend only imports types from here:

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
  return next({ ctx: { user } }); // from here on ctx.user is User, no longer null
});

export const tenantProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  const m = ctx.requestedTenantId && (await ctx.services.members.find(ctx.user.id, ctx.requestedTenantId));
  if (!m) throw new TRPCError({ code: 'NOT_FOUND' }); // don't reveal that the tenant exists
  const { cls } = ctx.services;
  return cls.run(() => {
    cls.set('tenantId', m.tenantId); // TenantDb from the multi-tenant lesson reads this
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
      .output(Contract) // parse the output: extra fields are stripped
      .query(async ({ ctx, input }) => {
        const c = await ctx.services.contracts.findById(input.id);
        if (!c) throw new TRPCError({ code: 'NOT_FOUND', message: 'Contract not found' });
        return c;
      }),
    create: tenantProcedure
      .input(CreateContractInput)
      .mutation(({ ctx, input }) => ctx.services.contracts.create(input)),
  }),
});

export type AppRouter = typeof appRouter; // the only thing the frontend imports
```

Mounting into the NestJS app. Nest guards, pipes and filters do **not** run on `/trpc`:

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

The Next.js frontend:

```ts
// apps/web/src/lib/trpc.ts
import { createTRPCClient, httpBatchLink, routerType } from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { AppRouter } from '@acme/api-rpc'; // import type: no server code in the bundle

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

The same functionality with oRPC, contract-first. The contract lives in a shared lib, with REST routes and typed errors:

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
    .errors({ NOT_FOUND: { message: 'Contract not found' } }),
  create: oc
    .route({ method: 'POST', path: '/contracts', successStatus: 201 })
    .input(CreateContractInput)
    .output(Contract),
};
export const apiContract = { contracts: contractsContract };
```

Implementing it in a NestJS controller: guards and DI work like in any controller. Register `ORPCModule.forRoot({})` in `AppModule`:

```ts
// apps/api/src/contracts/contracts.rpc.controller.ts
import { Controller, UseGuards } from '@nestjs/common';
import { Implement, implement } from '@orpc/nest';
import { apiContract } from '@acme/contracts';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { ContractsService } from './contracts.service.js';

@Controller()
@UseGuards(TenantGuard) // tenant context is ready when the handler runs
export class ContractsRpcController {
  constructor(private readonly contracts: ContractsService) {}

  @Implement(apiContract.contracts)
  contractsRouter() {
    return {
      byId: implement(apiContract.contracts.byId).handler(async ({ input, errors }) => {
        const c = await this.contracts.findById(input.id);
        if (!c) throw errors.NOT_FOUND(); // an error declared in the contract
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
await writeFile('apps/api/openapi.json', JSON.stringify(spec, null, 2)); // for non-TS clients and oasdiff
```

The frontend calls through `OpenAPILink` (the endpoints are real REST) and uses TanStack Query:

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

## Common mistakes

- **`import { AppRouter }` instead of `import type`** on the frontend, or a router lib that imports Drizzle, `pg` or environment variables directly. Server code and secrets risk ending up in the browser bundle.
- **Assuming Nest guards protect `/trpc`.** tRPC mounted with `app.use` bypasses guards, pipes, interceptors and exception filters. Auth must live in tRPC middleware, and there should be a test calling procedures without a token.
- **Putting permission checks in `createContext`** and forgetting that public procedures go through it too, or the reverse, using `publicProcedure` for a procedure that should be a `tenantProcedure`. Reviews should look at the base procedure first.
- **No `.output()`** and returning DB rows directly. Frontend types are inferred from the return type, so `passwordHash` shows up right in autocomplete and in the response.
- **Putting DB errors into a `TRPCError`'s `message`** or an `ORPCError`'s `data`. Both are sent to the client.
- **Renaming procedures like renaming functions.** The IDE refactor is easy, but mobile apps and open browser tabs still call the old name. A procedure is a public API too and needs deprecation like REST.
- **Using oRPC 2.0 beta docs with 1.x code** (or vice versa). Route declaration APIs differ between the two; pin every `@orpc/*` package to the same version.

## Interview questions

**1. How does tRPC differ from REST + OpenAPI? When would you choose tRPC?**

> Hint: tRPC shares types via `typeof appRouter`, with no spec and no codegen, calls look like functions, and TanStack Query integration is built in. REST models resources, has HTTP semantics, caching, and a spec for any language. Choose tRPC when one team owns both FE and BE in a TypeScript monorepo, all clients are TS, and deploys happen in step. Don't choose it for public APIs, native clients, or long-term versioning needs.

**2. How do context and middleware work in tRPC? How do you build a `protectedProcedure`?**

> Hint: `createContext` runs per request and reads raw data from it. Middleware `.use()` runs before the handler, can throw or call `next({ ctx })` to extend the context, and TypeScript updates the context type after the middleware. `protectedProcedure = t.procedure.use(auth)` makes `ctx.user` non-null. Stack a `tenantProcedure` on top to check membership and build the tenant context.

**3. What does oRPC offer that tRPC doesn't?**

> Hint: Contract-first via `@orpc/contract` (the frontend imports the contract, not the router), OpenAPI 3.1 built in from the same definitions (`.route()`, `OpenAPIHandler`, `OpenAPIGenerator`), per-procedure typed errors (`.errors()`, `isDefinedError`), and NestJS integration via `@Implement` so guards and DI work. Trade-offs: a smaller ecosystem, and version 2.0 is in beta with API changes.

**4. How do you mount tRPC into an existing NestJS app? What are the risks?**

> Hint: Use the Express adapter `createExpressMiddleware` in `main.ts`, get the initialized services with `app.get()` and put them in the context. Risks: requests bypass Nest guards, pipes, interceptors and filters, so auth, rate limiting, logging and error formatting must be redone in tRPC; Nest's CLS context may be missing, so call `cls.run()` in middleware. If you want RPC to use Nest's infrastructure, oRPC with `@orpc/nest` fits better.

## Exercises

1. Add a cursor-paginated `contracts.list` procedure to the tRPC router, and use `useInfiniteQuery(trpc.contracts.list.infiniteQueryOptions(...))` on the frontend.
2. Write tests calling `appRouter.createCaller(ctx)` (no HTTP) to verify: no token gives `UNAUTHORIZED`, a valid token with the wrong tenant gives `NOT_FOUND`.
3. Move `contracts.create` to oRPC, add a typed `QUOTA_EXCEEDED` error with `data: { limit }`, and show a dedicated message for it on the frontend using `isDefinedError`.
4. Generate `openapi.json` from the oRPC contract, run `oasdiff breaking` against the previous version, then call a REST endpoint with `curl`.

## Further reading

- [tRPC: Concepts](https://trpc.io/docs/concepts)
- [tRPC: Middlewares](https://trpc.io/docs/server/middlewares)
- [tRPC: TanStack React Query](https://trpc.io/docs/client/tanstack-react-query/setup)
- [tRPC: Express adapter](https://trpc.io/docs/server/adapters/express)
- [oRPC: Contract-first](https://orpc.dev/docs/contract-first/define-contract)
- [oRPC: Implement contract in NestJS](https://orpc.dev/docs/openapi/integrations/implement-contract-in-nest)
- [oRPC: OpenAPI specification](https://orpc.dev/docs/openapi/openapi-specification)
- [oRPC: TanStack Query](https://orpc.dev/docs/integrations/tanstack-query)
