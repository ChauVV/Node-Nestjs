## Goals

- Understand what "end-to-end type safety" actually protects, and where it stops.
- Use **one** Zod schema as the source of truth for backend validation, OpenAPI docs, frontend types and the client.
- Know the Zod 4 features that matter for APIs: input/output types, `coerce`, `stringbool`, discriminated unions, `.meta()`, error formatting.
- Use Zod in NestJS (the built-in pipe or `nestjs-zod`), generate OpenAPI, then generate a typed client and TanStack Query hooks.
- Choose between contract-first and code-first, block breaking changes in CI, and know how ts-rest approaches the problem.

## Concepts

As a frontend developer you know this scene: the backend changes `status` from `"signed"` to `"SIGNED"`, the frontend still builds green because its types were hand-written, and the bug only shows up in production. The Validation, DTOs and consistent API errors lesson introduced Zod as a way to validate, and the API documentation with OpenAPI (Swagger) lesson generated a client from the spec. This lesson connects them into one pipeline, so a change in one place propagates everywhere and **errors appear at compile time**.

### A single source of truth

```text
libs/contracts (Zod schemas)
  ├─ z.infer           → shared types for services and components
  ├─ NestJS pipe        → validates requests at runtime
  ├─ serializer         → parses responses, strips extra fields
  └─ OpenAPI (JSON)     → openapi-typescript → typed client → TanStack Query hooks
```

| Approach | Source of truth | Frontend gets types from | Good for |
|---|---|---|---|
| DTO classes + `@nestjs/swagger` | Classes and decorators | Spec → codegen | Teams already used to class-validator |
| Zod schemas + `nestjs-zod` | Zod schemas in a shared lib | Spec → codegen, or importing the schema directly | FE/BE monorepos that want to reuse schemas for forms |
| Contract library (ts-rest, oRPC) | A TypeScript contract object | Importing the contract, no codegen | All-TypeScript monorepos |
| Pure RPC (tRPC) | The server's router | `typeof appRouter` | One app, one team (the Type-safe RPC with tRPC and oRPC lesson) |

End-to-end type safety has limits. Types are only true if **the server really validates** (types don't exist at runtime). The client trusts responses without parsing them again. And during a deploy, the old frontend keeps running against the new backend for a few minutes, while old mobile app versions run for months. Types matching in one commit doesn't mean the running versions match.

### Zod 4 for APIs: what you need to know

- **Input differs from output.** `.default()`, `.transform()` and `z.coerce` make the input type differ from the parsed type. `z.input<typeof S>` is what the client sends (fields with defaults are optional), `z.output<typeof S>` (same as `z.infer`) is what the server gets. Frontend forms use the input, services use the output, and OpenAPI must also separate requests (input) from responses (output).
- **Query strings are all strings.** `z.coerce.number()` turns `'2'` into `2`. But `z.coerce.boolean()` uses `Boolean(v)`, so `'false'` becomes `true`. Use `z.stringbool()`: it accepts `'true'/'false'/'1'/'0'/'yes'/'no'/'on'/'off'`.
- **Discriminated unions** `z.discriminatedUnion('kind', [...])`: TypeScript narrows on `kind`, OpenAPI gets a `oneOf` with a discriminator, and validation errors only report the matching branch instead of listing every branch's errors.
- **Unknown fields**: `z.object` silently strips them, `z.strictObject` errors, `z.looseObject` keeps them. Requests should be strict; responses should use `z.object` so the serializer strips extra fields.
- **Dates**: JSON has no `Date`. On the wire use `z.iso.datetime()` (a string). To convert string ↔ `Date` both ways automatically, Zod 4.1 has `z.codec()`.
- **Metadata**: `.meta({ id: 'Contract', description })` names a schema. `z.toJSONSchema()` and the OpenAPI tools use the `id` to create reusable components, so the generated client gets a `Contract` type instead of an anonymous object repeated everywhere.
- **Error formatting**: `error.issues` (each issue has `path`, `code`, `message`), `z.flattenError()` for flat forms (`fieldErrors`), `z.treeifyError()` for nested data, `z.prettifyError()` for logs. In an API, map `issues` to RFC 9457 like in the Validation lesson.

### Zod in NestJS

| | `StandardSchemaValidationPipe` (built into Nest) | `nestjs-zod` |
|---|---|---|
| Declaration | `@Body({ schema })`, the type is `z.infer` | `class Dto extends createZodDto(schema)`, used as `@Body() dto: Dto` |
| Schema library | Any Standard Schema library | Zod |
| OpenAPI | `@nestjs/swagger` doesn't read this `schema`; you add `@ApiBody({ schema: z.toJSONSchema(...) })` yourself | Yes: the DTO is a class so Swagger can read it, plus `cleanupOpenApiDoc()` |
| Response validation | No | `ZodSerializerInterceptor` + `@ZodResponse()` |

If you need OpenAPI (almost always, once the frontend generates a client), `nestjs-zod` saves work. `@ZodResponse({ type: ContractDto })` puts three things in one place: the response is parsed at runtime (fields like `passwordHash` get stripped), the method's return type is checked at compile time, and the docs show the right response.

### Generating OpenAPI from Zod

There are three routes. Inside Nest: `nestjs-zod` + `@nestjs/swagger`, with the spec generated from controllers (code-first). Outside Nest, or when you want to write the document by hand in TypeScript: `@asteasolutions/zod-to-openapi` or `zod-openapi`. At the lowest level: `z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' })`. Watch `io`: a schema with `.transform()` can only be represented on the input side, and a schema with `.default()` has two different shapes. Any tool that mixes the two sides produces wrong docs, for example marking `page` as required in the request.

### Typed clients and TanStack Query

`openapi-typescript` turns the spec into a `paths` type. `openapi-fetch` is a few-KB client using that type: paths, parameters, bodies and responses are all checked. `openapi-react-query` adds TanStack Query on top: `$api.useQuery('get', '/contracts/{id}', { params })`, `$api.useMutation('post', '/contracts')`, `$api.queryOptions(...)` for prefetching in a Server Component or loader. Query keys look like `[method, path, init]`, so invalidating by the prefix `['get', '/contracts']` clears every list page. Alternatives like Orval or `@hey-api/openapi-ts` generate the hooks and even Zod schemas for the client.

Generated types validate nothing at runtime: the client trusts the server. For critical data (payments, permissions), you can parse the response with the same shared Zod schema. Forms reuse the request schema through react-hook-form's `zodResolver(CreateContractInput)`, so form errors and API errors follow one set of rules.

### Contract-first and code-first

| | Code-first | Contract-first |
|---|---|---|
| Source of truth | Server code, spec generated | An OpenAPI file or TypeScript contract written first |
| Initial speed | Fast | Slower, needs upfront design |
| API review | Review the diff of the generated `openapi.json` | Review the contract before writing code |
| FE/BE in parallel | Frontend waits for the backend endpoint | Frontend uses the contract and mocks right away |
| Risk | Implementation details leak into the API | Spec and code drift apart without checks |

With a shared schema lib in a monorepo the line blurs: you write the schema first (the contract), and backend and frontend both import it. That's almost contract-first without writing YAML.

### Versioning and breaking changes in CI

Breaking for clients: removing or renaming a response field, changing a type, making a request field required, narrowing a request enum, changing a path or status code. Few people notice this one: **adding an enum value to a response** also breaks clients with an exhaustive `switch` or old mobile app versions. The CI process:

1. Export `openapi.json` and commit it. CI regenerates it and fails if it differs from the committed one (someone forgot to update it).
2. `oasdiff breaking` against the spec on main.
3. Regenerate the client and type-check the frontend **in the same PR**. This is the biggest advantage of a monorepo.
4. For a real breaking change use expand/contract: add the new field, mark the old one `deprecated`, wait for clients to move, then remove it. Only use `/v2` when there's no other way.

### ts-rest

ts-rest is a contract library: you describe each route as a TypeScript object (method, path, body/query schemas, responses by status code), and both server and client import the same object. Responses are typed by status: `{ status: 200, body: Contract } | { status: 404, body: { message } }`, so the frontend is forced to handle 404. It has adapters for Nest (`@ts-rest/nest`), a fetch client, TanStack Query, and OpenAPI generation. ts-rest releases more slowly than the other libraries; check that the version you install supports Zod 4. oRPC (next lesson) takes the same contract-first direction and is developing faster.

## Examples

The shared schemas live in the `@acme/contracts` lib (the Nx monorepos: sharing code between Next.js and NestJS lesson). This lib only depends on `zod`:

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

export const Contract = z.object({ // z.object: extra fields (passwordHash...) are stripped on serialization
  id: z.uuid(),
  title: z.string(),
  status: ContractStatus,
  pricing: Pricing,
  createdAt: z.iso.datetime(), // an ISO string on the wire
}).meta({ id: 'Contract' });

export const ListContractsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: ContractStatus.optional(),
  archived: z.stringbool().default(false), // do NOT use z.coerce.boolean(): 'false' → true
});

export type CreateContractInput = z.infer<typeof CreateContractInput>;
export type Contract = z.infer<typeof Contract>;
export type ListContractsParams = z.input<typeof ListContractsQuery>; // what the client sends: page, limit optional
```

The backend uses `nestjs-zod`. Register `{ provide: APP_PIPE, useClass: ZodValidationPipe }` and `{ provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor }` in `AppModule`, and let the filter from the Validation lesson handle `ZodValidationException` so errors still follow RFC 9457:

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
  list(@Query() query: ListContractsQueryDto) { // query.limit is a number, default applied
    return this.contracts.list(query);
  }

  @Post()
  @ZodResponse({ status: 201, type: ContractDto }) // wrong return type → compile error
  create(@Body() body: CreateContractDto) {
    return this.contracts.create(body); // body.pricing narrows on `kind`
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
const document = cleanupOpenApiDoc(SwaggerModule.createDocument(app, config)); // required with nestjs-zod
await writeFile('apps/api/openapi.json', JSON.stringify(document, null, 2));
await app.close();
```

CI: the spec must match the code, contain no breaking changes, and the frontend must compile against the new types:

```bash
# .github/workflows/ci.yml (excerpt of the run steps)
node dist/apps/api/scripts/export-openapi.js
git diff --exit-code apps/api/openapi.json        # forgot to commit the spec → fail
git show origin/main:apps/api/openapi.json > /tmp/openapi.main.json
oasdiff breaking /tmp/openapi.main.json apps/api/openapi.json --fail-on ERR
npx openapi-typescript apps/api/openapi.json -o libs/api-client/src/schema.d.ts
npx tsc --noEmit -p apps/web                      # the frontend breaks right in this PR
```

Frontend: a typed client and TanStack Query hooks:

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
    onSuccess: () => qc.invalidateQueries({ queryKey: ['get', '/contracts'] }), // every list page
  });
}

// In a component:
// create.mutate({ body: { title: 'NDA', parties, pricing: { kind: 'fixed', amount: 5000 } } })
// pricing: { kind: 'fixed', rate: 10 } → compile error, the 'fixed' branch has no rate
```

The same endpoints written as a ts-rest contract, for comparison:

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

## Common mistakes

- **`z.coerce.boolean()` for query strings.** `Boolean('false')` is `true`, so `?archived=false` returns archived contracts. Use `z.stringbool()`.
- **Using one type for both input and output** of a schema with `.default()` or `.transform()`. The frontend form forces users to fill in defaulted fields, or OpenAPI marks `page` as required.
- **Responses that skip the serializer.** The service returns a DB row directly and `passwordHash` or `internalNote` goes out even though the type says it doesn't exist. Use `@ZodResponse` or map explicitly to a DTO.
- **Using `z.strictObject` for responses.** The DB gains a column and the serializer throws 500 in production. Strict for requests, `z.object` for responses.
- **Forgetting `cleanupOpenApiDoc()`** with `nestjs-zod`, so the spec has wrong schemas and the generated client drifts.
- **The contracts lib importing server code** (Drizzle, `@nestjs/common`, environment variables). The frontend pulls server code into its bundle, or the build breaks. A schema lib may only depend on `zod`.
- **Committing the generated client without checking it in CI.** The spec changes, the client isn't regenerated, and frontend types stay old: you feel safe without being safe.
- **`z.uuid()` in Zod 4 checks RFC 9562 strictly.** Fake test ids like `00000000-0000-0000-0000-000000000001` are rejected. Use real UUIDs in fixtures, or `z.guid()` if you truly need something looser.
- **Believing matching types means a safe deploy.** Removing a field that the still-running old frontend uses breaks it. Breaking changes must follow expand/contract.

## Interview questions

**1. What does "end-to-end type safety" mean? What doesn't it protect against?**

> Hint: One schema is the source of truth, from which server validation, types on both sides, docs and the client are derived, so a server change makes the frontend fail at compile time. It doesn't protect against: data not validated at runtime (types are erased), clients trusting responses without parsing, version skew between running versions (old frontends, old mobile apps), and non-TypeScript clients. So you still need server validation, a response serializer, and a process that blocks breaking changes.

**2. Distinguish `z.input` and `z.output`. Why does it matter for APIs?**

> Hint: `.default()`, `.transform()`, `coerce` and codecs make the type before and after parsing differ. The client sends the input (defaulted fields are optional, query values are strings), the server receives the output (defaults applied, types converted). Forms use the input, services use the output, OpenAPI separates request schemas (input) from response schemas (output). Mixing them produces wrong docs and clients.

**3. Contract-first or code-first? How do you choose?**

> Hint: Code-first is fast and the spec always follows the code, but implementation details leak easily and the frontend has to wait. Contract-first lets you review the API first and lets FE/BE work in parallel with mocks; it suits public APIs and multiple teams, but needs checks so the code doesn't drift from the spec. In a TypeScript monorepo, a shared Zod schema lib (or a ts-rest/oRPC contract) gives most of contract-first's benefits without writing YAML. Either way, `openapi.json` is committed and checked in CI.

**4. How do you detect breaking changes before merging? What counts as breaking?**

> Hint: Commit the spec, have CI regenerate and compare it (`git diff --exit-code`), run `oasdiff breaking` against main, regenerate the client and type-check the frontend in the same PR. Breaking: removing or renaming fields, changing types, making request fields required, narrowing request enums, changing paths or statuses. Adding a response enum value is a "soft" break for exhaustive clients. Fix with expand/contract and `deprecated`; `/v2` is the last resort.

**5. How do you use Zod in NestJS? Compare it with class-validator.**

> Hint: Nest has `StandardSchemaValidationPipe` with `@Body({ schema })`, but Swagger doesn't read that schema. `nestjs-zod` creates DTO classes from schemas (`createZodDto`), so you get both validation and OpenAPI, plus `ZodSerializerInterceptor`/`@ZodResponse` to parse responses. Compared with class-validator: schemas can be reused on the frontend (forms, client), types are inferred from the schema instead of written in parallel, and discriminated unions feel natural. class-validator still fits teams that already know it and don't share schemas with the frontend.

## Exercises

1. Create a `contracts` lib with the schemas above, use it in a Nest controller via `nestjs-zod` and in a React form via `zodResolver`. Change `title.min(3)` to `min(5)` and watch both sides.
2. Write a filter that turns `ZodValidationException` into RFC 9457 with `errors[].field` taken from `issue.path`. Check what path an error inside `pricing` (a discriminated union) returns.
3. Set up the CI from the example. One at a time: rename a response field, add a required request field, add a value to `ContractStatus`. Record which ones `oasdiff` blocks, which ones it only warns about, and which ones the frontend type-check catches.
4. Use `$api.queryOptions` to prefetch the contract list in a Next.js Server Component, then hydrate it on the client. Check that the query keys on both sides match.
5. Rewrite two endpoints with ts-rest (`@ts-rest/nest`). Compare lines of code, how 404 is handled, and the quality of the generated OpenAPI.

## Further reading

- [Zod 4](https://zod.dev/)
- [Zod: JSON Schema](https://zod.dev/json-schema)
- [nestjs-zod](https://github.com/BenLorantfy/nestjs-zod)
- [NestJS: Validation (Standard Schema)](https://docs.nestjs.com/techniques/validation)
- [openapi-typescript, openapi-fetch, openapi-react-query](https://openapi-ts.dev/)
- [oasdiff](https://github.com/oasdiff/oasdiff)
- [ts-rest](https://ts-rest.com/)
- [Standard Schema](https://standardschema.dev/)
