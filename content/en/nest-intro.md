## Goals

- Understand what problems NestJS solves compared to plain Express or Fastify, and when you **don't** need it.
- Use the Nest CLI to create a project, generate code (`nest g`), run and build.
- Read the structure of a new project and understand what happens in `main.ts` when the app starts.
- Understand TypeScript decorators, `reflect-metadata`, and how Nest reads metadata to build routes and DI.
- Choose between the Express and Fastify adapters, and get the map of this course.

## Concepts

### Why NestJS

Express only gives you a router and middleware. Everything else is up to you: how to split folders, how to wire services together, where to validate, where to handle errors. For a small app that's freedom. For a team of 10 people and 50 modules, every module ends up different, and newcomers spend a long time reading code before they know "how things are done here". NestJS is an **opinionated** framework, inspired by Angular: modules, a DI container, decorators, and a request lifecycle with a clear order. Underneath, HTTP is still handled by Express (by default) or Fastify.

| Criterion | Plain Express / Fastify | NestJS |
|---|---|---|
| Structure | Up to you, every project differs | Uniform modules, controllers, providers |
| Wiring dependencies | Direct `import`, or a hand-written container | DI container, swap implementations without touching callers |
| Auth, validation, logging | Assemble middleware yourself | Guards, pipes, interceptors, filters in a fixed order |
| Testing | Mock modules (`vi.mock`) | Replace providers in a testing module |
| Beyond HTTP | A different library for each | The same model for WebSocket, microservices, GraphQL, cron |
| Cost | Few concepts, lightweight | Many concepts, more boilerplate, slightly slower startup |

Don't use Nest for everything. A Lambda of a few dozen lines, a script, a three-endpoint proxy: Express, Fastify or `node:http` is enough. Nest pays off when the codebase grows, many people edit it, and you need a "common way of doing things" enforced by the framework.

### The Nest CLI

```bash
npm i -g @nestjs/cli               # or use: npx @nestjs/cli <command>
nest new contracts-api             # asks for the package manager and module system
nest new contracts-api --type cjs --package-manager pnpm --skip-git
nest g resource contracts          # module + controller + service + DTOs + entity + spec
nest g module billing              # short form: nest g mo billing
nest g service billing --no-spec   # don't generate a test file
nest g guard auth/roles --dry-run  # only print the files it would create, write nothing
nest start --watch                 # = npm run start:dev
nest build                         # compile to dist/ (tsc, or --builder swc)
nest info                          # Nest, Node and OS versions: paste this into bug reports
```

Since Nest 12, `nest new` creates an **ESM** project tested with **Vitest** by default; `--type cjs` creates a CommonJS project tested with Jest (like Nest 11 and earlier). With ESM, relative imports must include the `.js` extension (see the CommonJS and ES Modules lesson). `nest g` also adds the new class to the `controllers`/`providers`/`imports` of the nearest module, unless you pass `--skip-import`.

### Project structure

```text
contracts-api/
  nest-cli.json         CLI config: sourceRoot, builder, plugins (e.g. Swagger)
  tsconfig.json         experimentalDecorators + emitDecoratorMetadata
  tsconfig.build.json   excludes test files from the build
  vitest.config.ts      (CJS projects: the Jest config lives in package.json)
  src/
    main.ts             entry point: create the app, global config, listen
    app.module.ts       root module
    app.controller.ts
    app.service.ts
    app.controller.spec.ts
  test/
    app.e2e-spec.ts     e2e test with supertest
```

The community convention: one folder per feature (`src/contracts/`) containing the module, controller, service and `dto/`. File names are kebab-case with the suffixes `.module.ts`, `.controller.ts`, `.service.ts`, `.dto.ts`. The suffixes aren't just cosmetic: the Swagger plugin relies on them to find DTOs (see the API documentation with OpenAPI (Swagger) lesson).

### main.ts and the bootstrap process

1. `NestFactory.create(AppModule)` scans from the root module: it reads the `@Module()` metadata and builds the graph of modules and providers.
2. Still inside `create()`, Nest creates an instance of every provider in dependency order, and `await`s async factories (for example a DB connection).
3. `app.listen()` calls `app.init()`: it applies middleware, reads controller metadata to register routes on Express/Fastify, then calls the `onModuleInit` and `onApplicationBootstrap` hooks.
4. Only then is the port opened. An error in any of the steps above stops the app **before** it accepts its first request, in the spirit of "fail fast".

### Decorators and reflect-metadata

A decorator is a function that is called **once, when the class is defined** (when the module file is loaded), not on every request. Nest uses TypeScript's legacy decorators (`experimentalDecorators`), not the TC39 standard decorators available since TypeScript 5.0, because the new standard has no parameter decorators (`@Body()`, `@Inject()`) and doesn't emit type metadata.

| Kind | Example | What the decorator function receives |
|---|---|---|
| Class | `@Controller('contracts')`, `@Module({...})`, `@Injectable()` | The class constructor |
| Method | `@Get(':id')`, `@HttpCode(204)` | The prototype, the method name, the property descriptor |
| Parameter | `@Param('id')`, `@Body()`, `@Inject(TOKEN)` | The prototype (or constructor), the method name, the parameter index |
| Property | Swagger's `@ApiProperty()`, class-validator's `@IsString()` | The prototype, the property name |

The `reflect-metadata` library adds `Reflect.defineMetadata` / `Reflect.getMetadata`: a hidden key-value store attached to objects. Nest's decorators **only write metadata** and do nothing else. `@Controller('contracts')` writes `path = 'contracts'` onto the class; `@Get(':id')` writes `path = ':id'` and `method = GET` onto the method's function. At bootstrap, Nest's scanner and router explorer **read that metadata back** to build routes and the DI graph.

With `emitDecoratorMetadata` enabled, TypeScript additionally writes `design:paramtypes` (the constructor or method parameter types), `design:type` and `design:returntype`. But TypeScript only writes them for declarations that have **at least one decorator**. That's why a service with dependencies needs `@Injectable()`: without any decorator there's no `design:paramtypes`, and Nest doesn't know what to inject. `@nestjs/core` already does `import 'reflect-metadata'` itself, so `main.ts` doesn't need to import it again.

### Express or Fastify

| | Express (`@nestjs/platform-express`) | Fastify (`@nestjs/platform-fastify`) |
|---|---|---|
| Default | Included by `nest new` | Install separately |
| Performance | Enough for most apps | Higher throughput, lower per-request overhead |
| Ecosystem | Huge set of Express middleware | `@fastify/*` plugins, Express middleware doesn't run directly |
| File upload | `FileInterceptor` (multer) built in | Needs `@fastify/multipart` |
| `@Req()` / `@Res()` | Express objects | Fastify objects, with a completely different API |

Code that only uses Nest abstractions (decorators, return values, exceptions) runs on both. Using `@Req()`/`@Res()` or Express-specific middleware ties you to one platform. In practice the bottleneck is usually the database, not the HTTP framework, so don't switch to Fastify just because of a benchmark.

### Course map

| Level | Content |
|---|---|
| Fundamentals | CLI and decorators (this lesson), modules and DI, controllers in depth, the request lifecycle, validation, configuration |
| Intermediate | Databases (Prisma, TypeORM, transactions), authentication and authorization, dynamic modules and custom decorators, OpenAPI docs |
| Advanced | WebSocket, queues and cron, microservices, GraphQL, architecting large apps |

This course assumes you know the Junior part of the Node.js course (modules, async, a plain HTTP server), because Nest is built on exactly those things. The Real-world projects course will put everything together into complete systems.

## Examples

Create a project and generate a resource:

```bash
nest new contracts-api --package-manager npm
cd contracts-api
nest g resource contracts --no-spec
# ? What transport layer do you use? REST API
# ? Would you like to generate CRUD entry points? Yes
# CREATE src/contracts/contracts.controller.ts
# CREATE src/contracts/contracts.module.ts
# CREATE src/contracts/contracts.service.ts
# CREATE src/contracts/dto/create-contract.dto.ts
# CREATE src/contracts/dto/update-contract.dto.ts
# CREATE src/contracts/entities/contract.entity.ts
# UPDATE src/app.module.ts
npm run start:dev
curl localhost:3000/contracts   # "This action returns all contracts"
```

A more realistic `main.ts` than the default one:

```ts
// src/main.ts
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, { cors: { origin: ['http://localhost:5173'] } });
app.enableShutdownHooks(); // SIGTERM → onModuleDestroy, close connections cleanly
app.setGlobalPrefix('api'); // every route becomes /api/... (see the Controllers in depth lesson)
await app.listen(process.env.PORT ?? 3000);
new Logger('Bootstrap').log(`Running at ${await app.getUrl()}`);
```

The same app running on Fastify. Modules, controllers and services don't change by a single line:

```ts
// src/main.ts (Fastify version, after npm i @nestjs/platform-fastify)
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
// Fastify listens only on 127.0.0.1 by default: inside Docker you must specify 0.0.0.0
await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
```

To see that decorators "only write metadata", write a tiny framework the same way Nest does:

```ts
// src/playground/mini-nest.ts (run: npx tsx src/playground/mini-nest.ts)
import 'reflect-metadata';
import { createServer } from 'node:http';

const ROUTES = Symbol('routes');
type RouteDef = { path: string; handler: string | symbol };

// Decorator factory: only WRITES metadata onto the class, registers no routes at all
function Get(path: string): MethodDecorator {
  return (target, handler) => {
    const routes: RouteDef[] = Reflect.getMetadata(ROUTES, target.constructor) ?? [];
    Reflect.defineMetadata(ROUTES, [...routes, { path, handler }], target.constructor);
    console.log(`[decorator] @Get('${path}') on ${String(handler)}`);
  };
}

class HealthController {
  @Get('/health')
  check() {
    return { status: 'ok', uptime: process.uptime() };
  }
}

// "Framework": only at startup does it READ the metadata to build the route table
function bootstrap(controllers: (new () => object)[]) {
  const table = new Map<string, () => unknown>();
  for (const Ctrl of controllers) {
    const instance = new Ctrl() as Record<string | symbol, () => unknown>;
    const routes: RouteDef[] = Reflect.getMetadata(ROUTES, Ctrl) ?? [];
    for (const { path, handler } of routes) table.set(path, () => instance[handler]());
  }
  console.log('[bootstrap] routes:', [...table.keys()]);
  createServer((req, res) => {
    const handle = table.get(req.url ?? '');
    res.writeHead(handle ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(handle ? handle() : { message: 'Not Found' }));
  }).listen(3000);
}

console.log('[main] starting bootstrap');
bootstrap([HealthController]);
// [decorator] @Get('/health') on check   ← printed FIRST, when the class is defined
// [main] starting bootstrap
// [bootstrap] routes: [ '/health' ]
```

Nest does exactly the same, just with more kinds of metadata. The following test reads directly the metadata that `@Controller`, `@Get` and TypeScript wrote onto the controller generated above:

```ts
// src/contracts/contracts.metadata.spec.ts
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ContractsController } from './contracts.controller.js';
import { ContractsService } from './contracts.service.js';

it('decorators only write metadata, Nest reads it back at bootstrap', () => {
  expect(Reflect.getMetadata(PATH_METADATA, ContractsController)).toBe('contracts');

  const findOne = ContractsController.prototype.findOne; // route metadata lives on the function
  expect(Reflect.getMetadata(PATH_METADATA, findOne)).toBe(':id');
  expect(Reflect.getMetadata(METHOD_METADATA, findOne)).toBe(RequestMethod.GET);

  // emitDecoratorMetadata: TypeScript records the constructor parameter types, DI relies on this
  expect(Reflect.getMetadata('design:paramtypes', ContractsController)).toEqual([ContractsService]);
});
```

## Common mistakes

- **Turning off `emitDecoratorMetadata` or `experimentalDecorators`** in `tsconfig.json`. The app still compiles, but DI has no type information and every dependency is `undefined`.
- **Running a Nest app with `tsx` or a bundler based on esbuild.** esbuild doesn't emit `design:paramtypes`, so injected services become `undefined`. The `mini-nest.ts` example above runs under `tsx` only because it doesn't need type metadata. Run real apps through `nest start` (tsc or SWC).
- **Forgetting `@Injectable()` on a class with dependencies.** Without any decorator, TypeScript doesn't write `design:paramtypes`, and the error only shows up at runtime.
- **Missing the `.js` extension in relative imports** in an ESM project, causing `ERR_MODULE_NOT_FOUND` after the build, even though the editor reports no error.
- **Fastify in a container listening only on `127.0.0.1`**, so it can't be reached from outside the container. Pass `'0.0.0.0'` to `listen()`.
- **Putting logic in a decorator and expecting it to run on every request.** A decorator runs exactly once, when the class is defined. Per-request logic belongs in guards, interceptors or pipes (see the Request lifecycle: middleware, guards, interceptors, pipes, filters lesson).
- **Using Express's `@Req()`/`@Res()` everywhere**, then discovering you can't switch to Fastify, and that tests are harder to write too.

## Interview questions

**1. How is NestJS different from Express? When do you choose Nest, and when not?**

> Hint: Express is a minimal HTTP library (router + middleware) that doesn't impose an architecture. Nest is a framework that runs on Express or Fastify and adds modules, a DI container, decorators, a request lifecycle (guards, pipes, interceptors, filters), and the same model for HTTP, WebSocket, microservices and GraphQL. Choose Nest for large, long-lived codebases with many contributors that need easy testing and swappable implementations. Don't choose it for very small services, serverless functions that need minimal cold starts, or teams that don't want classes and decorators.

**2. When do TypeScript decorators run? How does Nest use them?**

> Hint: A decorator is a function called once when the class is defined, when the module is loaded. Order: parameter decorators, then method/property decorators (multiple decorators on the same target are applied bottom-up), and finally class decorators. Nest's decorators only write metadata via `Reflect.defineMetadata`. At bootstrap, Nest scans the modules and reads that metadata to build the DI graph and register routes. Per-request logic doesn't live in decorators.

**3. What are `reflect-metadata` and `emitDecoratorMetadata` for? Why might a class without `@Injectable()` not get its dependencies injected?**

> Hint: `reflect-metadata` provides a metadata store attached to objects. `emitDecoratorMetadata` makes TypeScript write `design:paramtypes` (the constructor parameter types), `design:type` and `design:returntype` for decorated declarations. Nest reads `design:paramtypes` to know which tokens a constructor needs. Without any decorator on the class, TypeScript doesn't write that metadata, so Nest doesn't know what to inject. Types that only exist at compile time (interfaces, `import type`) also become `Object` in the metadata.

**4. Why does Nest still use `experimentalDecorators` instead of TC39 standard decorators?**

> Hint: Standard decorators (TypeScript 5.0+) don't support parameter decorators, which Nest needs for `@Body()`, `@Param()`, `@Inject()`. The new standard also has no equivalent of `emitDecoratorMetadata`, so type-based DI wouldn't work. That's why a Nest project's `tsconfig` always enables `experimentalDecorators` and `emitDecoratorMetadata`.

**5. Describe what happens from `NestFactory.create()` until the app accepts its first request.**

> Hint: `create()` scans modules from the root (reading `imports`, `providers`, `controllers`, `exports`), checks encapsulation, creates provider instances in topological order and waits for async factories. `listen()` calls `init()`: it registers the body parser and middleware, reads controller metadata to register routes on the adapter, calls `onModuleInit`, then `onApplicationBootstrap`, and finally opens the port. A DI error or an error in a factory stops the app before it accepts requests.

**6. Should you switch to Fastify for performance?**

> Hint: Fastify has lower per-request overhead, but for most APIs the time is spent in the DB and external services. Switching adapters has a cost: Express middleware can't be used directly, file uploads need `@fastify/multipart`, and code that uses `@Req()`/`@Res()` has to change. Measure first (profiling, load tests). If the code only uses Nest abstractions, switching is fairly cheap, so keep code platform-independent from the start.

## Exercises

1. Create a project with `nest new`, then run `nest g resource contracts`. Read every generated file and explain why `app.module.ts` was modified.
2. Add a `@Post(path)` decorator to `mini-nest.ts` (the route key includes the method and the path), and read the JSON body with `node:stream/consumers`.
3. Write a decorator that logs the order in which it's applied: put it on a class, twice on a method, and once on a parameter. Predict the printed order before running it.
4. Turn off `emitDecoratorMetadata`, rerun the app where `ContractsController` injects `ContractsService`, and call a route. Write down the error and explain the cause.
5. Move the app to Fastify. List the places that had to change, if any.

## Further reading

- [NestJS: First steps](https://docs.nestjs.com/first-steps)
- [NestJS: CLI overview](https://docs.nestjs.com/cli/overview)
- [NestJS: CLI usages](https://docs.nestjs.com/cli/usages)
- [NestJS: Performance (Fastify)](https://docs.nestjs.com/techniques/performance)
- [TypeScript: Decorators](https://www.typescriptlang.org/docs/handbook/decorators.html)
- [reflect-metadata](https://github.com/rbuckton/reflect-metadata)
