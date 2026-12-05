## Goals

- Understand the three basic building blocks of NestJS: **modules**, **controllers**, **providers**, and the role of each.
- Explain Dependency Injection (DI) in Nest: what a token is, and how Nest finds dependencies.
- Use custom providers: `useClass`, `useValue`, `useFactory`, `useExisting`.
- Understand module encapsulation and provider scopes (singleton, request, transient).
- Take advantage of DI to write tests easily by replacing real providers with fakes.

## Concepts

**NestJS** is a framework that runs on Express (by default) or Fastify. Nest doesn't replace the HTTP layer; it adds an **architecture**: splitting code into modules, using decorators to declare routes, and a **DI container** to wire the pieces together. If you're familiar with React: DI is like `Context` in that child components don't create their dependencies themselves but "receive" them from outside. The difference is that Nest resolves dependencies **by type**, once at startup, and by default each provider has only **one instance**.

| Building block | Decorator | Role |
|---|---|---|
| **Module** | `@Module()` | Groups the controllers and providers of one feature. Declares which modules are imported and which providers are exported. |
| **Controller** | `@Controller()` | Receives the request, reads parameters, calls services, returns the response. Should be **thin**. |
| **Provider** | `@Injectable()` | Anything that can be injected: services, repositories, clients, config, factories... Holds the business logic. |

### How DI works

1. You declare `constructor(private readonly storage: DocumentStorage) {}`.
2. With `emitDecoratorMetadata`, TypeScript records the types of the constructor parameters in metadata (`design:paramtypes`).
3. At bootstrap, Nest reads the metadata, sees that it needs the `DocumentStorage` token, looks for a provider registered under that token **within the scope of the current module**, creates an instance (recursively for its own dependencies), and passes it in.

A **token** is the "key" used to look up a provider. Usually it's the class itself. It can also be a string or a `Symbol`, in which case you must use `@Inject(TOKEN)`. **Interfaces can't be used as tokens**, because interfaces are erased when compiling to JS. To "inject by contract", use an **abstract class** (which still exists at runtime) or a string/symbol token.

### Module encapsulation

Providers are **private** to their module by default. For another module to use one:

1. Module A adds the provider to `exports`.
2. Module B adds module A to `imports`.

`@Global()` makes a module available everywhere without importing it. Only use it for shared infrastructure (config, database, logger), because it hides dependency relationships.

### Custom providers

| Syntax | When to use |
|---|---|
| `{ provide: X, useClass: Y }` | Swap the implementation, for example `DocumentStorage` → `LocalDiskStorage` or `S3Storage` depending on the environment. |
| `{ provide: X, useValue: v }` | Constants, configuration objects, mocks in tests. |
| `{ provide: X, useFactory: (a, b) => ..., inject: [A, B] }` | Creating an instance that needs logic or other dependencies. The factory may be `async`, for example to connect to the DB before the app accepts requests. |
| `{ provide: X, useExisting: Y }` | Alias: token X points to the **same instance** as Y. |

### Provider scopes

| Scope | Behavior |
|---|---|
| `DEFAULT` | A singleton for the whole app. The right choice in most cases. |
| `REQUEST` | A new instance for each request. Can inject `REQUEST` from `@nestjs/core`. |
| `TRANSIENT` | Each consumer that injects it gets its own instance. |

Scope **bubbles up**: a controller that injects a `REQUEST`-scoped provider also becomes request-scoped, dragging along everything that depends on it. For every request, Nest has to recreate the whole chain of objects, which costs performance. To get a "request context" (current user, request id) without request scope, use `AsyncLocalStorage` (the `nestjs-cls` library wraps it for you).

## Examples

Structure of the "contracts" module. This project uses ESM (`"module": "nodenext"`), so relative imports must include the `.js` extension.

```text
src/
  app.module.ts
  main.ts
  config.ts
  storage/document-storage.ts
  contracts/
    contracts.module.ts
    contracts.controller.ts
    contracts.service.ts
```

```ts
// src/config.ts
export const APP_CONFIG = Symbol('APP_CONFIG');
export interface AppConfig {
  uploadDir: string;
}
```

```ts
// src/storage/document-storage.ts
import { Inject, Injectable } from '@nestjs/common';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../config.js';

// Abstract class: both an "interface" for the code and a token at runtime
export abstract class DocumentStorage {
  abstract save(key: string, data: Buffer): Promise<string>;
}

@Injectable()
export class LocalDiskStorage extends DocumentStorage {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  async save(key: string, data: Buffer) {
    await mkdir(this.config.uploadDir, { recursive: true });
    const path = join(this.config.uploadDir, key);
    await writeFile(path, data);
    return path;
  }
}
```

```ts
// src/contracts/contracts.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { DocumentStorage } from '../storage/document-storage.js';

export interface Contract {
  id: number;
  title: string;
  fileUrl: string;
}

@Injectable()
export class ContractsService {
  private readonly contracts = new Map<number, Contract>(); // temporary stand-in for a DB
  private nextId = 1;

  constructor(private readonly storage: DocumentStorage) {} // injected by abstract class

  async create(title: string, content: string): Promise<Contract> {
    const id = this.nextId++;
    const fileUrl = await this.storage.save(`contract-${id}.txt`, Buffer.from(content));
    const contract = { id, title, fileUrl };
    this.contracts.set(id, contract);
    return contract;
  }

  findOne(id: number): Contract {
    const contract = this.contracts.get(id);
    if (!contract) throw new NotFoundException(`Contract ${id} not found`);
    return contract;
  }
}
```

```ts
// src/contracts/contracts.controller.ts
import { Body, Controller, Get, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ContractsService } from './contracts.service.js'; // do NOT use `import type` here

@Controller('contracts')
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Post() // POST /contracts → returns 201 by default
  create(@Body() body: { title: string; content: string }) {
    // the body isn't validated yet, see the Validation lesson for using DTOs
    return this.contracts.create(body.title, body.content);
  }

  @Get(':id') // GET /contracts/42
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.contracts.findOne(id);
  }
}
```

```ts
// src/contracts/contracts.module.ts
import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DocumentStorage, LocalDiskStorage } from '../storage/document-storage.js';
import { ContractsController } from './contracts.controller.js';
import { ContractsService } from './contracts.service.js';

@Module({
  controllers: [ContractsController],
  providers: [
    ContractsService,
    { provide: DocumentStorage, useClass: LocalDiskStorage }, // switch to S3Storage without touching the service
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => ({ uploadDir: process.env.UPLOAD_DIR ?? './uploads' }),
    },
  ],
  exports: [ContractsService], // other modules can only use this service if they import ContractsModule
})
export class ContractsModule {}
```

```ts
// src/app.module.ts
import { Module } from '@nestjs/common';
import { ContractsModule } from './contracts/contracts.module.js';

@Module({ imports: [ContractsModule] })
export class AppModule {}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
await app.listen(process.env.PORT ?? 3000);
```

Try it: `curl -H 'content-type: application/json' -d '{"title":"NDA","content":"..."}' localhost:3000/contracts`, then `curl localhost:3000/contracts/1`.

The benefit of DI shows most clearly in tests: replace the real storage with a fake, without touching the disk.

```ts
// src/contracts/contracts.service.spec.ts
import { Test } from '@nestjs/testing';
import { DocumentStorage } from '../storage/document-storage.js';
import { ContractsModule } from './contracts.module.js';
import { ContractsService } from './contracts.service.js';

it('saves the file and returns the contract', async () => {
  const saved: string[] = [];
  const moduleRef = await Test.createTestingModule({ imports: [ContractsModule] })
    .overrideProvider(DocumentStorage)
    .useValue({ save: async (key: string) => (saved.push(key), `fake://${key}`) })
    .compile();

  const service = moduleRef.get(ContractsService);
  const c = await service.create('NDA', 'content');

  expect(c.fileUrl).toBe('fake://contract-1.txt');
  expect(saved).toEqual(['contract-1.txt']);
});
```

## Common mistakes

- **`Nest can't resolve dependencies of the X (?)`**. Common causes: forgetting to add the provider to `providers`; the provider lives in another module that hasn't `exports`ed it or hasn't been `imports`ed; injecting an interface; or a circular dependency between two files.
- **`import type { ContractsService }`** for a class that is injected. Type-only imports are erased at compile time, the metadata is left with just `Object`, and Nest doesn't know what to inject. A class used for injection must be a regular import.
- **Storing request data in a field of a singleton service**, for example `this.currentUser = user`. Two concurrent requests will overwrite each other. Pass the data through parameters, or use `AsyncLocalStorage`.
- **Using `Scope.REQUEST` everywhere.** Everything that depends on it becomes request-scoped too, and every request has to recreate the whole object tree.
- **Putting business logic in controllers.** A controller should only translate HTTP into service calls. Only logic in services can be reused (from a queue worker, a CLI, a WebSocket gateway) and tested without HTTP.
- **Overusing `@Global()`** for business modules, so that you can no longer see which module depends on which.
- **Using Express's `@Res()`** and then forgetting to send the response. When you inject `@Res()`, Nest hands full control of sending the response over to you, and interceptors can no longer process the return value. If you only need to set a header or a cookie, use `@Res({ passthrough: true })`.

## Interview questions

**1. What is Dependency Injection? How does NestJS resolve dependencies?**

> Hint: DI means a class receives its dependencies from outside instead of `new`ing them itself. Benefits: less coupling, easy to swap implementations, easy to test. In Nest, TypeScript (with `emitDecoratorMetadata`) writes the constructor parameter types into the `design:paramtypes` metadata. At bootstrap, Nest builds the dependency graph, looks up providers by token within the module's scope (the module's own providers and the providers exported from imported modules), and creates instances in topological order, as singletons by default. For tokens that aren't classes, use `@Inject(TOKEN)`.

**2. What do you do if a service in module A needs to be used in module B? When do you use `@Global()`?**

> Hint: A `exports` the service, B `imports` module A. This is deliberate encapsulation that makes the dependency relationships between modules visible. `@Global()` should only be used for infrastructure that is used everywhere (config, DB, logger), and even then it deserves some thought, because it sacrifices explicitness. Shared modules are usually singletons: two modules that both import A share the same service instance.

**3. Distinguish `useClass`, `useValue`, `useFactory`, `useExisting`. Give real-world examples.**

> Hint: `useClass` swaps the implementation, for example local storage in development and S3 in production. `useValue` is for constants, config, or mocks in tests. `useFactory` is for when you need creation logic or async initialization (connecting to the DB, reading secrets from a vault), together with `inject` to receive other providers. `useExisting` creates an alias pointing to the same instance, for example to allow injecting the same logger via two different tokens. Combined with an abstract class as the token, the service depends only on the "contract" and not on the implementation.

**4. List the provider scopes. When do you use request scope, and what's the cost?**

> Hint: DEFAULT (singleton), REQUEST (one instance per request), TRANSIENT (one instance per injection point). Request scope is useful for multi-tenancy (choosing the DB by the tenant in a header) or when you need to read `REQUEST`. The cost: scope bubbles up to everything that depends on it, and every request has to recreate the whole object tree, increasing latency and GC pressure. Common alternatives: `AsyncLocalStorage`/`nestjs-cls` to hold the request context while providers stay singletons, or Nest's durable providers for multi-tenancy.

**5. Why can't you inject an interface? What's the solution?**

> Hint: Interfaces only exist at compile time. After compiling to JS, the parameter's metadata is just `Object`, so Nest has nothing to look up. Solutions: use a string/`Symbol` token with `@Inject(TOKEN)`, or use an abstract class as the token. An abstract class still exists at runtime and still provides type checking, so no `@Inject` is needed.

**6. Two services depend on each other circularly. How do you handle it?**

> Hint: First, treat it as a sign of a design problem: extract the shared part into a third service, or invert the dependency with events (A emits, B listens). If you really have to keep it, use `forwardRef(() => B)` on both sides (`@Inject(forwardRef(() => B))` for providers, `imports: [forwardRef(() => ModuleB)]` for modules). Note that you must not rely on the initialization order between those two services.

## Exercises

1. Write a simulated `S3Storage` (that just logs to the console), then choose the `useClass` based on `process.env.STORAGE`. The service must not change by a single line.
2. Create an `AuditModule` with `AuditService.log(event)`. Have `ContractsService` call it when a contract is created. Try forgetting `exports` or forgetting `imports` to see the error message, then fix it.
3. Create a provider with an **async** `useFactory` that simulates a DB connection (`await setTimeout(500)` from `node:timers/promises`). Verify that the app only starts to `listen` after the factory has finished.
4. Mark a provider as `Scope.REQUEST`, and log in its constructor and in the controller's constructor. Send 3 requests and explain the result.

## Further reading

- [NestJS: Modules](https://docs.nestjs.com/modules)
- [NestJS: Controllers](https://docs.nestjs.com/controllers)
- [NestJS: Providers](https://docs.nestjs.com/providers)
- [NestJS: Custom providers](https://docs.nestjs.com/fundamentals/custom-providers)
- [NestJS: Injection scopes](https://docs.nestjs.com/fundamentals/injection-scopes)
- [NestJS: Circular dependency](https://docs.nestjs.com/fundamentals/circular-dependency)
- [NestJS: Testing](https://docs.nestjs.com/fundamentals/testing)
