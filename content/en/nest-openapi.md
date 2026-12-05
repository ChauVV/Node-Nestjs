## Goals

- Understand what OpenAPI is and why a machine-readable spec is worth more than hand-written docs.
- Generate documentation from code with `@nestjs/swagger`: `DocumentBuilder`, `SwaggerModule.setup`, the `@Api*` decorators.
- Enable the CLI plugin to cut down on repetitive decorators, and use the mapped types from `@nestjs/swagger`.
- Describe generic responses (pagination), bearer-token auth and file uploads.
- Generate typed clients from the spec, and keep the docs **accurate** with respect to the code.

## Concepts

### OpenAPI and Swagger

**OpenAPI** is a specification (JSON or YAML) describing an HTTP API: paths, parameters, bodies, responses, data schemas, authentication mechanisms. **Swagger** is the old name of the specification and the name of the tooling around it (Swagger UI, Swagger Editor). A machine-readable spec gives you more than a documentation page:

| Use the spec for | Examples |
|---|---|
| Interactive docs | Swagger UI, Scalar, Redoc: read and try out the API right in the browser |
| Typed client generation | `openapi-typescript`, Orval, `@hey-api/openapi-ts`, OpenAPI Generator |
| Breaking change detection | Compare the spec between two commits with `oasdiff` in CI |
| Mocks and contract tests | Prism spins up a mock server; check that real responses match the schema |
| Integrations | Import into Postman, API gateways, AI agent tooling |

`@nestjs/swagger` generates the spec **from the code itself**: it reads the controllers' route metadata (the What is NestJS: the CLI, project structure and decorators lesson explained the mechanism), plus metadata from the `@Api*` decorators and DTOs. The generated spec follows OpenAPI 3.0.

### Setting up the docs

`DocumentBuilder` describes the general information (name, version, servers, auth mechanisms). `SwaggerModule.setup('docs', app, factory)` serves the UI at `/docs`, the JSON spec at `/docs-json` and the YAML at `/docs-yaml`. Pass a **factory** instead of a document so the spec is only generated when someone first opens it. Two things to remember:

- Call `setup()` **after** `setGlobalPrefix()` and `enableVersioning()`, so the paths in the spec include `/api/v1`. The `/docs` page itself doesn't get the global prefix unless you enable `useGlobalPrefix: true`.
- Swagger's routes are attached directly to the HTTP adapter and do **not** go through Nest guards. Only enable them outside production, or protect them yourself with middleware (basic auth, internal IPs).

### Commonly used decorators

| Decorator | Applied to | Effect |
|---|---|---|
| `@ApiTags('contracts')` | Controller | Groups endpoints in the UI |
| `@ApiOperation({ summary })` | Method | Short description of the endpoint |
| `@ApiProperty()` / `@ApiPropertyOptional()` | DTO property | Type, example, constraints, enum, required or not |
| `@ApiOkResponse({ type })`, `@ApiCreatedResponse()`, `@ApiNotFoundResponse()`... | Method | Responses per status code (shorthands for `@ApiResponse({ status })`) |
| `@ApiBearerAuth()` | Controller or method | Marks that a token is required; the name must match `addBearerAuth()` |
| `@ApiQuery()`, `@ApiParam()` | Method | Describes parameters when they can't be inferred |
| `@ApiConsumes('multipart/form-data')` + `@ApiBody()` | Method | File uploads |
| `@ApiExtraModels()` + `getSchemaPath()` | Method or class | References schemas in generic responses |
| `@ApiHideProperty()`, `@ApiExcludeEndpoint()` | Property, method | Hides from the docs |

TypeScript keeps no metadata for generics, unions or interfaces. So arrays must be declared as `type: [String]`, enums should have an `enumName` so they become reusable schemas (generated clients get their own enum type), circular relations use `type: () => PartyDto`, and responses like `Paginated<T>` must be assembled with `getSchemaPath`.

### The CLI plugin

Writing `@ApiProperty()` for every field is tedious and easy to forget. Add the plugin to `nest-cli.json`, and during `nest build`/`nest start` it reads the TypeScript AST and adds the metadata automatically:

- Every property in `*.dto.ts` and `*.entity.ts` files gets `@ApiProperty()`; a `?` becomes `required: false`; initializers become `default`.
- Array and enum types are inferred.
- With `classValidatorShim`, class-validator constraints (`@MaxLength`, `@Min`...) are carried into the schema.
- With `introspectComments`, JSDoc comments become `description` and `example`.
- Each endpoint's response is inferred from the method's return type in `*.controller.ts`.

The plugin is a **compiler transformer**, so it only runs when building through the Nest CLI. Tests run by Vitest/Jest, or the SWC builder, need extra configuration (SWC: `nest start -b swc --type-check`). DTO files with the wrong suffix aren't processed.

### Mapped types from @nestjs/swagger

`PartialType`, `PickType`, `OmitType` and `IntersectionType` create new DTOs from existing ones. The Validation, DTOs and consistent API errors lesson imports them from `@nestjs/mapped-types`, which only copies class-validator metadata. When you use Swagger, import them from **`@nestjs/swagger`**: the functions with the same names there copy both the validation metadata and the Swagger metadata. Import the wrong one and `UpdateContractDto` shows up in the docs as an empty object.

### Keeping the docs honest

Wrong documentation is worse than no documentation. A few principles:

1. Generate the spec from code, don't hand-write it and let the two drift apart.
2. Every exception a handler can throw (404, 409, 422) must have a matching response decorator.
3. Generate a client from the spec and use it in the frontend or e2e tests: when the spec is wrong, the code doesn't compile.
4. Export `openapi.json` in CI and compare it with the main branch using `oasdiff breaking` to block accidental breaking changes.
5. Optionally, check real responses against the schema in e2e tests (for example with Ajv and the exported spec).

## Examples

Install: `npm i @nestjs/swagger`. Enable the plugin in `nest-cli.json`:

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
    .setDescription('Legal contract management')
    .setVersion('1.0')
    .addBearerAuth() // a security scheme named "bearer"
    .build();
  SwaggerModule.setup('docs', app, () =>
    SwaggerModule.createDocument(app, config, {
      // short operationIds: generated clients get Contracts_findOne instead of ContractsController_findOne_v1
      operationIdFactory: (controllerKey: string, methodKey: string) =>
        `${controllerKey.replace(/Controller$/, '')}_${methodKey}`,
    }),
  );
}
await app.listen(process.env.PORT ?? 3000); // UI: /docs, spec: /docs-json
```

DTOs. Thanks to the plugin, simple fields need no decorator; only add `@ApiProperty` when you need information the TypeScript type can't express:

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

  /** Title shown to the client @example "Legal services agreement" */
  title: string;

  @ApiProperty({ enum: ContractStatus, enumName: 'ContractStatus' }) // a reusable enum schema
  status: ContractStatus;

  @ApiProperty({ type: String, format: 'date', nullable: true }) // a union with null: the plugin can't guess
  expiresAt: string | null;

  tags?: string[]; // plugin: an array of strings, required: false
}

// Import from @nestjs/swagger so the Swagger metadata is copied too
export class CreateContractDto extends OmitType(ContractDto, ['id', 'status'] as const) {}
export class UpdateContractDto extends PartialType(CreateContractDto) {}
```

A generic paginated response, packaged as a reusable decorator (the `applyDecorators` technique is covered in depth in the Dynamic modules, custom decorators and metadata lesson):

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
    ApiExtraModels(PageMetaDto, model), // registers the schemas so $ref can point to them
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
@ApiBearerAuth() // matches addBearerAuth(): the UI shows an Authorize button and sends the Authorization header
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
  @ApiNotFoundResponse({ description: 'Contract not found' }) // matches the NotFoundException in the service
  findOne(@Param('id', ParseUUIDPipe) id: string): ContractDto {
    return this.contracts.findOne(id);
  }

  @Post()
  @ApiOperation({ summary: 'Create a draft contract' })
  @ApiCreatedResponse({ type: ContractDto })
  @ApiConflictResponse({ description: 'Duplicate title for the same client' })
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

Export the spec to a file so CI can check it and the frontend can generate a client:

```ts
// src/scripts/export-openapi.ts (run after building: node dist/scripts/export-openapi.js)
import { writeFile } from 'node:fs/promises';
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from '../app.module.js';

const app = await NestFactory.create(AppModule, { logger: false });
app.setGlobalPrefix('api'); // must match main.ts, otherwise the paths in the spec are wrong
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
const config = new DocumentBuilder().setTitle('Contracts API').setVersion('1.0').addBearerAuth().build();
const document = SwaggerModule.createDocument(app, config);
await writeFile('openapi.json', JSON.stringify(document, null, 2));
await app.close();
```

```bash
# Backend (CI): export the spec and block breaking changes against the main branch
node dist/scripts/export-openapi.js
oasdiff breaking openapi.main.json openapi.json --fail-on ERR

# Frontend: generate types from the spec, call the API through a typed client
npx openapi-typescript openapi.json -o src/api/schema.d.ts
npm i openapi-fetch
```

```ts
// web/src/api/client.ts (frontend side)
import createClient from 'openapi-fetch';
import type { paths } from './schema.js';

const api = createClient<paths>({ baseUrl: 'http://localhost:3000' });

const { data, error } = await api.GET('/api/v1/contracts/{id}', {
  params: { path: { id: '0195f3a0-5c2e-7d3a-9b1e-2f4c6a8b9d01' } },
});
if (error) throw new Error('Could not load the contract');
console.log(data.title, data.status); // status is typed as "draft" | "signed"
```

## Common mistakes

- **Importing `PartialType` from `@nestjs/mapped-types`** in a project that uses Swagger. The generated DTO loses its Swagger metadata and shows up as an empty object in the docs.
- **No CLI plugin and no `@ApiQuery`/`@ApiProperty` either.** For example, `@Query('page') page?: string` is still documented as `required: true`, because the `?` doesn't exist at runtime.
- **Exposing Swagger UI in production and assuming guards protect it.** Swagger's routes don't go through guards. Hide them, or protect them with dedicated middleware.
- **`addBearerAuth(options, 'access-token')` while `@ApiBearerAuth()` passes no name.** The decorator points to a `bearer` scheme that doesn't exist, and the Authorize button doesn't send the token.
- **Putting DTOs in `contract.ts` or `types.ts`.** The plugin only processes files whose suffix is in `dtoFileNameSuffix` (by default `.dto.ts`, `.entity.ts`).
- **Calling `createDocument()` before `setGlobalPrefix()`/`enableVersioning()`.** The paths in the spec lack `/api/v1`, and generated clients call the wrong URLs.
- **The docs say one thing, the code does another**: a handler throws `ConflictException` but has no `@ApiConflictResponse`, or a field is renamed and nobody notices because the frontend uses `any`. Generate a typed client and run `oasdiff` in CI.
- **Returning ORM entities directly as responses.** Internal fields (`passwordHash`, `deletedAt`) leak into both the docs and the API. Use dedicated response DTOs.

## Interview questions

**1. What's the difference between code-first and spec-first (design-first)? Which one is Nest?**

> Hint: Spec-first: write the OpenAPI file first, review it like a contract, then generate server stubs and clients; it suits public APIs or several teams working in parallel. Code-first: write the code and generate the spec from metadata; less duplication and the spec always follows the code, but implementation details leak out more easily and it takes discipline to keep the spec precise. `@nestjs/swagger` is code-first. You can combine them: design with a spec, implement in Nest, then use `oasdiff` to compare the generated spec with the approved one.

**2. What does the `@nestjs/swagger` CLI plugin do? What are its limitations?**

> Hint: It's a TypeScript transformer that runs during `nest build`: it reads the AST of `.dto.ts`/`.entity.ts` files to add `@ApiProperty` (type, `required` from the `?`, defaults, enums, arrays), reads class-validator constraints, JSDoc comments, and handlers' return types to generate responses. Limitations: it only runs when building through the Nest CLI (Vitest/Jest/SWC need extra configuration), it depends on file suffixes, and it can't infer complex unions, generics, or responses with several status codes.

**3. Why use `PartialType` from `@nestjs/swagger` instead of the one from `@nestjs/mapped-types`?**

> Hint: Mapped types create a new class and copy metadata from the original. The `@nestjs/mapped-types` version only copies validation and transformation metadata. The `@nestjs/swagger` version also copies the `@ApiProperty` metadata (and marks every field as optional for `PartialType`). With the wrong one, validation still works correctly but the docs are wrong, and that bug is very hard to spot by eye.

**4. How do you describe a generic response like `Paginated<ContractDto>` in OpenAPI?**

> Hint: TypeScript keeps no metadata for generics, so `@ApiOkResponse({ type: Paginated<ContractDto> })` doesn't work. Register the models with `@ApiExtraModels(PageMetaDto, ContractDto)`, then declare the schema with `$ref: getSchemaPath(ContractDto)` for `items`. Wrap it in an `ApiPaginatedResponse(model)` decorator with `applyDecorators` to reuse it on every endpoint. The alternative is to create a concrete subclass for each model.

**5. How do you keep API docs in line with the real behavior?**

> Hint: Generate the spec from code; give every exception a matching response decorator; review changes to `openapi.json` in pull requests; run `oasdiff breaking` in CI; generate a typed client and use it in the frontend and e2e tests so errors show up at compile time; optionally validate real responses against the schema in tests. Most important is having a single source of truth, not parallel hand-written docs.

**6. Do you enable Swagger UI in production?**

> Hint: It depends on the kind of API. Public APIs usually publish their docs, but preferably as a static page built from the spec, separate from the service. Internal APIs shouldn't be exposed to the internet, since the UI lists every endpoint and schema, which is handy for attackers. Remember that Swagger's routes don't go through Nest guards: if you enable it, protect it with middleware (basic auth, an internal network), or only enable it outside production and export the spec in CI.

## Exercises

1. Add the attachment upload endpoint (from the Controllers in depth: routing, parameters, responses, file uploads lesson) to the docs using `@ApiConsumes('multipart/form-data')` and `@ApiBody` with a `format: 'binary'` field. Try uploading straight from Swagger UI.
2. Enable the plugin with `introspectComments`, remove the `@ApiProperty` decorators that are no longer needed, then compare `openapi.json` before and after to make sure nothing was lost.
3. Write a CI script: build, export `openapi.json`, run `oasdiff breaking` against the main branch's spec. Deliberately rename a field and watch CI fail.
4. Generate a client with `openapi-typescript` + `openapi-fetch` and use it in an e2e test instead of supertest. Change the type of a field in a DTO and observe the compile error.
5. With a recent `@nestjs/swagger`, try passing a zod schema via `@Body({ schema })` and check whether that schema appears in the docs. Compare it with using a DTO class.

## Further reading

- [NestJS: OpenAPI introduction](https://docs.nestjs.com/openapi/introduction)
- [NestJS: Types and parameters](https://docs.nestjs.com/openapi/types-and-parameters)
- [NestJS: Operations](https://docs.nestjs.com/openapi/operations)
- [NestJS: CLI plugin](https://docs.nestjs.com/openapi/cli-plugin)
- [NestJS: Mapped types](https://docs.nestjs.com/openapi/mapped-types)
- [OpenAPI Specification](https://spec.openapis.org/oas/latest.html)
- [openapi-typescript and openapi-fetch](https://openapi-ts.dev/)
- [oasdiff](https://github.com/oasdiff/oasdiff)
