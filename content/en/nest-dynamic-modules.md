## Goals

- Distinguish static and dynamic modules, and know the `register`, `forRoot`, `forFeature` conventions and their `Async` variants.
- Use `ConfigurableModuleBuilder` to write configurable modules without hand-written boilerplate.
- Write custom decorators: param decorators, composed decorators with `applyDecorators`, metadata decorators with `SetMetadata` and `Reflector.createDecorator`.
- Use `DiscoveryService` to find providers and methods marked with metadata, the way `@nestjs/schedule` or `@nestjs/bullmq` work.
- Know the order of lifecycle hooks and pick the right hook for initialization, metadata scanning and cleanup.

## Concepts

Since the start of the course you've **used** plenty of dynamic modules: `ConfigModule.forRoot()`, `TypeOrmModule.forFeature()`, `JwtModule.registerAsync()`, `ClsModule.forRoot()`. This lesson looks at it from the **module author's** side: how a module accepts configuration from outside, registers providers based on that configuration, and finds the handlers the application declares with decorators.

### Static and dynamic modules

A static module has fixed metadata in `@Module()`. A dynamic module is a **static method that returns a `DynamicModule` object**: `{ module, imports, providers, exports, global }`. Nest merges that object with the metadata in the class's `@Module()`. That way the same module can be imported several times with different configurations.

| Convention | Meaning | Example |
|---|---|---|
| `register()` | Configuration specific to the importing module. Each importer can pass a different config. | `HttpModule.register({ baseURL })` |
| `forRoot()` | Configured once at the root, shared by the whole app. | `TypeOrmModule.forRoot()`, `ConfigModule.forRoot()` |
| `forFeature()` | Builds on the `forRoot` configuration, adding the part specific to the current module. | `TypeOrmModule.forFeature([Contract])` |
| `xxxAsync()` | Same as above, but options come from `useFactory`/`useClass`/`useExisting` with `inject`, `imports`. | `JwtModule.registerAsync({ inject: [ConfigService], useFactory })` |

The `Async` variant is required when the configuration depends on another provider, for example `ConfigService`. Internally the module registers an options provider with `useFactory` and `inject`, so Nest resolves `ConfigService` first and only then calls the factory.

### `ConfigurableModuleBuilder`

Writing `forRoot` + `forRootAsync` + support for `useFactory`/`useClass`/`useExisting` by hand is long and error-prone. `ConfigurableModuleBuilder<Options>()` generates all of it:

- `ConfigurableModuleClass`: a class for your module to `extend`, with ready-made `register`/`registerAsync` (or other names via `setClassMethodName('forRoot')`).
- `MODULE_OPTIONS_TOKEN`: the token for injecting the options object into providers inside the module.
- `OPTIONS_TYPE`, `ASYNC_OPTIONS_TYPE`: the parameter types, useful when you override a static method to add logic.
- `setExtras({ isGlobal: false }, transform)`: adds options that aren't part of the module's own options (for example `isGlobal`) and uses them to modify the generated `DynamicModule`.

### Global modules

When a dynamic module returns `global: true` (or the class has `@Global()`), its exported providers are usable in every module without importing it. The rule from the NestJS: modules, controllers, providers, DI lesson still holds: only use it for infrastructure used everywhere. For a library, letting users choose via an `isGlobal` option is the most polite approach.

### Custom decorators

- **`createParamDecorator((data, ctx) => ...)`**: creates a decorator for handler parameters, like `@CurrentUser()` or `@Cookies('rt')`. `data` is the argument passed to the decorator. Pipes still run on the result, but a global `ValidationPipe` only validates custom decorators when `validateCustomDecorators: true` is set.
- **`applyDecorators(...)`**: composes several decorators into one, for example `@AdminOnly()` = `@Roles(['admin'])` + `@UseGuards(RolesGuard)` + a header. Less repetition and consistent conventions.
- **Metadata decorators**: attach data to a class or method for guards, interceptors or `DiscoveryService` to read back.

| | `SetMetadata(key, value)` | `Reflector.createDecorator<T>()` | `DiscoveryService.createDecorator<T>()` |
|---|---|---|---|
| Key | A string you choose, may collide with other libraries | Generated (uid) or pass `key` | Generated (uid) |
| Type when reading | Declared by hand: `reflector.get<string[]>(KEY, ...)` | Inferred from the decorator: `reflector.get(Roles, ...)` | Inferred: `discovery.getMetadataByDecorator(Every, wrapper, method)` |
| Special | Simple, familiar | Has a `transform` option | Decorated classes can be filtered quickly with `getProviders({ metadataKey })` |

### `DiscoveryService`: finding providers by metadata

`@nestjs/schedule` knows which methods have `@Cron()`, and `@nestjs/event-emitter` knows which have `@OnEvent()`, because they **scan** the container at startup. You can do the same with `DiscoveryModule`:

1. `discovery.getProviders()` returns a list of `InstanceWrapper`s (the provider with its instance, its host module, its scope).
2. `MetadataScanner.getAllMethodNames(prototype)` lists the methods of each instance.
3. `discovery.getMetadataByDecorator(decorator, wrapper, methodName)` reads the metadata on a method.

Skip wrappers without an `instance` and providers that aren't singletons (`!wrapper.isDependencyTreeStatic()`), because request-scoped providers have no instance at startup.

### Lifecycle hooks

| Hook | When it's called |
|---|---|
| `onModuleInit()` | Once the dependencies of the provider's host module have been resolved. Deeper (imported) modules run first. |
| `onApplicationBootstrap()` | Once **all** modules have been initialized, before the app starts accepting connections. The safe place to scan with `DiscoveryService`. |
| `onModuleDestroy()` | When a shutdown signal is received (requires `app.enableShutdownHooks()`) or when `app.close()` is called. |
| `beforeApplicationShutdown(signal)` | After every `onModuleDestroy()` has finished, before HTTP connections are closed. |
| `onApplicationShutdown(signal)` | After connections have been closed. The place to close DB pools and flush logs. |

Hooks can be `async`; Nest waits for them before moving on. Request-scoped providers don't get lifecycle hooks. In tests, `Test.createTestingModule(...).compile()` runs no hooks until you call `app.init()`.

## Examples

A small `JobsModule` library: application providers mark methods with `@Every({ ms })`, and the module finds them and runs them periodically. It's a scaled-down version of `@nestjs/schedule`.

```ts
// src/jobs/jobs.module-definition.ts
import { ConfigurableModuleBuilder } from '@nestjs/common';

export interface JobsModuleOptions {
  enabled: boolean; // on for the worker, off for API replicas
  defaultIntervalMs?: number;
}

export const { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN: JOBS_OPTIONS } =
  new ConfigurableModuleBuilder<JobsModuleOptions>({ moduleName: 'Jobs' })
    .setClassMethodName('forRoot') // generates forRoot() and forRootAsync()
    .setExtras({ isGlobal: false }, (definition, extras) => ({ ...definition, global: extras.isGlobal }))
    .build();
```

```ts
// src/jobs/every.decorator.ts
import { DiscoveryService } from '@nestjs/core';

export interface EveryOptions { ms?: number; name?: string }
export const Every = DiscoveryService.createDecorator<EveryOptions>();
```

```ts
// src/jobs/jobs.service.ts
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Every } from './every.decorator.js';
import { JOBS_OPTIONS, type JobsModuleOptions } from './jobs.module-definition.js';

interface Job { name: string; ms: number; run: () => Promise<unknown> }

@Injectable()
export class JobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private readonly jobs = new Map<string, Job>();
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    @Inject(JOBS_OPTIONS) private readonly options: JobsModuleOptions,
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
  ) {}

  onApplicationBootstrap() {
    // Every provider has been created by now: only now do we scan instances
    for (const wrapper of this.discovery.getProviders()) {
      const { instance } = wrapper;
      if (!instance || typeof instance !== 'object' || !wrapper.isDependencyTreeStatic()) continue;
      for (const method of this.scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
        const meta = this.discovery.getMetadataByDecorator(Every, wrapper, method);
        if (!meta) continue;
        const name = meta.name ?? `${instance.constructor.name}.${method}`;
        const ms = meta.ms ?? this.options.defaultIntervalMs ?? 60_000;
        this.jobs.set(name, { name, ms, run: () => instance[method]() });
      }
    }
    if (!this.options.enabled) return this.logger.log(`Found ${this.jobs.size} jobs, disabled`);
    for (const job of this.jobs.values()) {
      this.timers.push(setInterval(() => void this.run(job.name), job.ms));
      this.logger.log(`Registered ${job.name} every ${job.ms}ms`);
    }
  }

  list() {
    return [...this.jobs.values()].map(({ name, ms }) => ({ name, ms }));
  }

  async run(name: string) {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`No job named ${name}`);
    try {
      await job.run();
    } catch (err) {
      this.logger.error(`Job ${name} failed`, (err as Error).stack); // one failing job doesn't kill the timer
    }
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval); // don't start new jobs while the app is shutting down
  }
}
```

```ts
// src/jobs/jobs.module.ts
import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ConfigurableModuleClass } from './jobs.module-definition.js';
import { JobsService } from './jobs.service.js';

@Module({ imports: [DiscoveryModule], providers: [JobsService], exports: [JobsService] })
export class JobsModule extends ConfigurableModuleClass {}
```

The application side only needs to import it once and mark methods:

```ts
// src/app.module.ts (excerpt)
JobsModule.forRootAsync({
  isGlobal: true, // extras: JobsService can be injected in every module
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    enabled: config.get('JOBS_ENABLED') === 'true',
    defaultIntervalMs: 5 * 60_000,
  }),
}),

// src/contracts/contracts.maintenance.ts
@Injectable()
export class ContractsMaintenance {
  private readonly logger = new Logger(ContractsMaintenance.name);

  @Every({ ms: 60 * 60_000, name: 'contracts.expire-drafts' })
  async expireDrafts() {
    this.logger.log('Expiring drafts older than 90 days'); // in reality: a single UPDATE
  }

  @Every() // uses defaultIntervalMs, generated name: ContractsMaintenance.remindSigners
  async remindSigners() {}
}
```

```text
[Nest] LOG [JobsService] Registered contracts.expire-drafts every 3600000ms
[Nest] LOG [JobsService] Registered ContractsMaintenance.remindSigners every 300000ms
[Nest] LOG [NestApplication] Nest application successfully started
```

A few custom decorators for everyday use:

```ts
// src/common/decorators.ts
import { applyDecorators, createParamDecorator, ExecutionContext, Header, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { Roles } from '../auth/auth.decorators.js';
import { RolesGuard } from '../auth/guards.js';

// @Cookies() returns all cookies, @Cookies('rt') returns one cookie (requires cookie-parser)
export const Cookies = createParamDecorator((name: string | undefined, ctx: ExecutionContext) => {
  const cookies: Record<string, string> = ctx.switchToHttp().getRequest<Request>().cookies ?? {};
  return name ? cookies[name] : cookies;
});

// One decorator instead of three: role, guard (if RolesGuard isn't global yet) and no caching
export const AdminOnly = () =>
  applyDecorators(Roles(['admin']), UseGuards(RolesGuard), Header('Cache-Control', 'no-store'));

// Usage: @AdminOnly() @Post('jobs/:name/run') run(@Param('name') name: string) { return this.jobs.run(name); }
```

## Common mistakes

- **Scanning with `DiscoveryService` in `onModuleInit`.** At that point providers in other modules may not have been created yet, and `instance` is still `undefined`. Scan in `onApplicationBootstrap`.
- **Not skipping request-scoped providers when scanning.** They have no instance at startup, and calling a method on the prototype leaves out its dependencies.
- **Offering `register()` without an `Async` variant** and reading `process.env` directly inside the module, bypassing `ConfigModule` and validation.
- **Using overly generic `SetMetadata` keys** (`'roles'`, `'public'`) in a shared library. Two libraries using the same key will read each other's metadata. Use `Reflector.createDecorator` or namespaced keys.
- **Making every dynamic module global "for convenience"**, hiding the dependency relationships.
- **Forgetting `app.enableShutdownHooks()`** and then wondering why `onModuleDestroy`/`onApplicationShutdown` don't run when the pod is stopped.
- **Putting heavy logic or network calls without timeouts in `onModuleInit`.** The app hangs at startup, health checks fail, and the orchestrator keeps restarting it.

## Interview questions

**1. What is a dynamic module? How do `register`, `forRoot` and `forFeature` differ?**

> Hint: A static method returning a `DynamicModule` (`module`, `providers`, `exports`, `imports`, `global`) so the module can accept configuration from outside. `register` configures it for the importing site only, `forRoot` configures it once and shares it, `forFeature` adds a specific part (entities, queues) on top of the root configuration. The `Async` variants accept `useFactory`/`useClass`/`useExisting` with `inject` to get config from other providers such as `ConfigService`.

**2. What problem does `ConfigurableModuleBuilder` solve?**

> Hint: It generates a class with `register`/`registerAsync` (renamable), an options token (`MODULE_OPTIONS_TOKEN`), full support for `useFactory`/`useClass`/`useExisting`, and the `OPTIONS_TYPE`/`ASYNC_OPTIONS_TYPE` types. `setExtras` adds options like `isGlobal` that transform the `DynamicModule`. To add logic, override the static method, call `super.forRoot(options)` and then add providers.

**3. How does `@nestjs/schedule` find methods with `@Cron()`? How would you do it yourself?**

> Hint: The decorator only attaches metadata to the method. At bootstrap, an explorer uses `DiscoveryService` to get every provider, `MetadataScanner` to walk the methods on the prototype, reads the metadata, and registers the handler with the real instance. Do it in `onApplicationBootstrap` so every instance is ready, skip request-scoped providers, and clean up timers/subscriptions in a shutdown hook.

**4. How does `SetMetadata` differ from `Reflector.createDecorator`?**

> Hint: `SetMetadata` uses a hand-picked string key, is read with `reflector.get<T>(KEY, target)` with the type declared by hand, and keys can collide. `Reflector.createDecorator<T>()` generates a unique key, infers the type when read with `reflector.get(Decorator, target)`, and adds `transform`. Both can be read with `getAllAndOverride`/`getAllAndMerge` across handler and class.

**5. List the order of Nest's lifecycle hooks. Which hook closes the DB connection?**

> Hint: `onModuleInit` (per module, imported modules first) → `onApplicationBootstrap` → the app accepts requests. On shutdown: `onModuleDestroy` → `beforeApplicationShutdown` → HTTP connections closed → `onApplicationShutdown`. Close the DB pool in `onModuleDestroy` or `onApplicationShutdown` (after in-flight requests have finished, see the Process lifecycle, graceful shutdown, health checks lesson). Shutdown hooks only run with `enableShutdownHooks()` or `app.close()`.

## Exercises

1. Write the `JobsModule` from the example. Add a `JobsAdminController` (`GET /admin/jobs`, `POST /admin/jobs/:name/run`) that uses `@AdminOnly()`.
2. Add a `concurrency: 'skip' | 'queue'` option to `@Every()`: if the previous run hasn't finished, skip this one. Write a unit test with fake timers.
3. Override `forRoot` so that with `enabled: false` the module registers no timers, and logs a warning if two jobs share a name.
4. Write an `@Audit('contract.signed')` decorator with `Reflector.createDecorator` and a global interceptor that writes an audit log after the handler succeeds.

## Further reading

- [NestJS: Dynamic modules](https://docs.nestjs.com/fundamentals/dynamic-modules)
- [NestJS: Custom decorators](https://docs.nestjs.com/custom-decorators)
- [NestJS: Execution context, reflection and metadata](https://docs.nestjs.com/fundamentals/execution-context#reflection-and-metadata)
- [NestJS: Discovery service](https://docs.nestjs.com/fundamentals/discovery-service)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
