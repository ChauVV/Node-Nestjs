## Goals

- Split a large Nest application into feature modules with clear boundaries, in the modular monolith style.
- Compare layered architecture with hexagonal/clean architecture, and implement "ports" as injection tokens.
- Use `@nestjs/cqrs` (commands, queries, events, sagas), and know when CQRS is overkill.
- Publish domain events at the right moment, and distinguish in-process events from integration events.
- Organize a monorepo with the Nest CLI or Nx, and know when to switch to the Fastify adapter.

## Concepts

The Scaling and system architecture lesson covered architecture at the system level: horizontal scaling, modular monolith vs microservices, the outbox, CQRS at the data level. This lesson goes **inside a single Nest codebase**: splitting modules, splitting layers, the direction of dependencies, and how to keep the code changeable when the team grows to 20 people and 50 modules.

### Feature modules and boundaries

- **Split by feature, not by file type.** `contracts/`, `billing/`, `notifications/`, each folder with its own controllers, services and repositories. Root-level `controllers/`, `services/` folders make every small change touch everything.
- **A module's public API is its `exports`** (plus an `index.ts` that re-exports what other modules may use). Other modules don't import internal files and don't inject this module's repositories.
- **Each module owns its tables.** No JOINs into or writes to another module's tables. If you need the data, call an exported service, or keep a read copy updated via events.
- **Communication between modules**: a synchronous call through an exported service (a small "facade") when you need the result right away, an event when the other module only needs to react.
- **Enforce boundaries with tooling**, not with code review reminders: `dependency-cruiser`, `eslint-plugin-boundaries`, or Nx's `enforce-module-boundaries` rule.

A codebase that gets these right is a **modular monolith**: deployed once, running as one process, but with the cut lines between modules already in place. When you really need to split a module into its own service (the Microservices: transports, message patterns, hybrid apps lesson), most of the work is just replacing in-process calls with network calls.

### Layered, hexagonal and clean architecture

Nest's default architecture is **layered**: controller → service → repository/ORM. Simple and sufficient for most CRUD modules. Problems appear when the business logic is complex: services depend directly on Prisma, a payment SDK, S3, so they're hard to test and the infrastructure is hard to replace.

**Hexagonal (ports and adapters)** and **clean architecture** invert the dependencies: the domain sits at the center and imports nothing from the framework or the ORM. The domain declares **ports** (the interfaces it needs, for example `ContractsRepository`, `SignatureProvider`), and the infrastructure provides **adapters** that implement them.

| Layer | Contains | May depend on |
|---|---|---|
| Domain | Entities, value objects, domain events, ports (abstract classes) | Nothing (plain TypeScript) |
| Application | Use cases: command/query handlers, application services | Domain |
| Infrastructure | Adapters: Prisma/TypeORM repositories, HTTP clients, S3, queues | Domain, application, external libraries |
| Interface | Controllers, DTOs, GraphQL resolvers, message handlers | Application |

In Nest, **a port is simply an injection token**. Use an abstract class as the token (as in the NestJS: modules, controllers, providers, DI lesson) so it's both a type and a runtime value, then wire the adapter in the module: `{ provide: ContractsRepository, useClass: PrismaContractsRepository }`. The module is the only place that knows which implementation is used.

The cost: more files, mapping between ORM models and domain entities, more indirection. It's worth it for modules with complex business rules (contract states, payments). For simple CRUD modules (catalogs, settings), layered is enough. The whole app doesn't have to follow a single style.

### CQRS with `@nestjs/cqrs`

| Concept | Role | API |
|---|---|---|
| Command | An intent to change state, exactly one handler | `class SignContract extends Command<void>`, `@CommandHandler`, `commandBus.execute()` |
| Query | Reads data, no side effects, exactly one handler | `class GetContract extends Query<ContractView>`, `@QueryHandler`, `queryBus.execute()` |
| Event | Something that happened, zero or more handlers | `@EventsHandler`, `eventBus.publish()`, `AggregateRoot.apply()` + `commit()` |
| Saga | Listens to events, produces the next command (multi-step flows) | `@Saga()` returning an `Observable` built with `ofType()` |

`Command<T>`/`Query<T>` make `execute()` return the right type. An aggregate extends `AggregateRoot` and calls `apply(event)` to queue events, which are only published when `commit()` is called. `EventPublisher.mergeObjectContext()` connects the aggregate to the `EventBus`.

CQRS in Nest **does not require** two databases or event sourcing. Its main benefit is separating the write path (through the domain, with rule checks) from the read path (direct queries, optimized for the screen). When it's overkill: a CRUD module where every command is a single `UPDATE`. There the bus only adds a layer of indirection and makes the code harder to follow (Ctrl+Click on `execute()` doesn't take you to the handler).

### Domain events

- **In-process events** (CQRS's `EventBus` or `@nestjs/event-emitter`): cheap, living only in one process's memory, lost if the process dies. Good for decoupling modules in a monolith.
- **Integration events**: sent outside (Kafka, RabbitMQ, a queue) to other services. They must go through an **outbox** so events aren't lost on a crash (the Scaling and system architecture lesson).
- **Publish only after commit.** Publish an event and then have the transaction roll back, and a handler has already emailed about a contract that was "never signed". Call `aggregate.commit()` after saving succeeds.
- `EventBus` handlers run asynchronously; an error in a handler does **not** propagate back to the command caller but is logged and pushed to the `UnhandledExceptionBus`. Handlers must handle their own errors and should be idempotent.

### Monorepos

- **Nest CLI monorepo mode**: `nest generate app worker` converts the project to an `apps/` + `libs/` structure, and `nest generate library` creates shared libraries with aliases like `@app/contracts`. Simple, little tooling, fine for a few apps.
- **Nx**: a dependency graph, building/testing only what's affected (`nx affected`), caching, and tag-based boundary rules. Worth it when there are many apps (API, worker, admin, frontend) and many teams.
- A common shape: one codebase with two entrypoints, `api` serving HTTP and `worker` handling queues/cron, sharing domain and infrastructure `libs/`.

### The Fastify adapter

Nest runs on Express by default. `@nestjs/platform-fastify` replaces the HTTP layer with Fastify, cutting per-request overhead noticeably in benchmarks. In practice, if each request spends 30ms in the DB, a few dozen microseconds of framework time don't matter. Switch when profiling shows the framework is the bottleneck. The cost: Express middleware (`helmet`, `multer`, `cookie-parser`) has to be swapped for `@fastify/*` plugins, code using Express-style `@Req()`/`@Res()` must change, and Fastify listens only on `127.0.0.1` by default, so you need `'0.0.0.0'` inside a container.

## Examples

A suggested folder structure for a module with complex business logic, in a monorepo with two apps:

```text
apps/
  api/src/main.ts, app.module.ts        # HTTP, Fastify
  worker/src/main.ts, worker.module.ts  # queue consumers, cron
libs/
  contracts/src/
    index.ts                            # the module's public API
    contracts.module.ts
    domain/          contract.ts, contract-signed.event.ts, contracts.repository.ts (port)
    application/     sign-contract.command.ts, get-contract.query.ts
    infrastructure/  prisma-contracts.repository.ts (adapter)
    interface/       contracts.controller.ts, dto/
  notifications/src/ ...                # only listens to ContractSignedEvent, never imports contracts internals
  shared/src/        prisma/, config/, observability/
```

```ts
// libs/contracts/src/domain/contract.ts — no Prisma imports, no Nest imports except AggregateRoot
import { AggregateRoot } from '@nestjs/cqrs';
import { DomainError } from '@app/shared'; // a plain domain error, mapped to 409 by an exception filter

export class ContractSignedEvent {
  constructor(public readonly contractId: string, public readonly firmId: string, public readonly signedBy: string) {}
}

export class Contract extends AggregateRoot {
  constructor(
    public readonly id: string,
    public readonly firmId: string,
    private status: 'draft' | 'review' | 'signed',
    private signedAt: Date | null = null,
  ) {
    super();
  }

  sign(userId: string, now = new Date()) {
    if (this.status !== 'review') throw new DomainError('CONTRACT_NOT_SIGNABLE'); // the rule lives in the domain
    this.status = 'signed';
    this.signedAt = now;
    this.apply(new ContractSignedEvent(this.id, this.firmId, userId)); // queued, not published yet
  }

  snapshot() {
    return { id: this.id, firmId: this.firmId, status: this.status, signedAt: this.signedAt };
  }
}

// libs/contracts/src/domain/contracts.repository.ts — port
export abstract class ContractsRepository {
  abstract findById(id: string, firmId: string): Promise<Contract | null>;
  abstract save(contract: Contract): Promise<void>;
}
```

```ts
// libs/contracts/src/infrastructure/prisma-contracts.repository.ts — adapter
@Injectable()
export class PrismaContractsRepository extends ContractsRepository {
  constructor(private readonly prisma: PrismaService) { super(); }

  async findById(id: string, firmId: string) {
    const row = await this.prisma.contract.findFirst({ where: { id, firmId } });
    return row && new Contract(row.id, row.firmId, row.status as 'draft' | 'review' | 'signed', row.signedAt);
  }

  async save(contract: Contract) {
    const { id, ...data } = contract.snapshot();
    await this.prisma.contract.update({ where: { id }, data });
  }
}
```

```ts
// libs/contracts/src/application/sign-contract.command.ts
import { NotFoundException } from '@nestjs/common';
import { Command, CommandHandler, EventPublisher, type ICommandHandler } from '@nestjs/cqrs';
import { ContractsRepository } from '../domain/contracts.repository.js';

export class SignContractCommand extends Command<void> {
  constructor(public readonly contractId: string, public readonly firmId: string, public readonly userId: string) {
    super();
  }
}

@CommandHandler(SignContractCommand)
export class SignContractHandler implements ICommandHandler<SignContractCommand> {
  constructor(private readonly repo: ContractsRepository, private readonly publisher: EventPublisher) {}

  async execute({ contractId, firmId, userId }: SignContractCommand) {
    const found = await this.repo.findById(contractId, firmId);
    if (!found) throw new NotFoundException();
    const contract = this.publisher.mergeObjectContext(found); // connect the aggregate to the EventBus
    contract.sign(userId);
    await this.repo.save(contract);
    contract.commit(); // publish events only AFTER saving succeeded
  }
}

// libs/contracts/src/application/get-contract.query.ts — the read path: query directly, bypass the domain
export class GetContractQuery extends Query<ContractView | null> {
  constructor(public readonly id: string, public readonly firmId: string) { super(); }
}

@QueryHandler(GetContractQuery)
export class GetContractHandler implements IQueryHandler<GetContractQuery> {
  constructor(private readonly prisma: PrismaService) {}
  execute({ id, firmId }: GetContractQuery) {
    return this.prisma.contract.findFirst({ where: { id, firmId }, select: { id: true, title: true, status: true } });
  }
}
```

```ts
// libs/notifications/src/contract-signed.handler.ts — another module only knows the event
@EventsHandler(ContractSignedEvent)
export class NotifyOnContractSigned implements IEventHandler<ContractSignedEvent> {
  constructor(private readonly queue: NotificationsQueue) {}

  async handle(event: ContractSignedEvent) {
    try {
      await this.queue.enqueue('contract-signed-email', event, { jobId: `signed:${event.contractId}` }); // idempotent
    } catch (err) {
      Logger.error(`Could not queue email for ${event.contractId}`, (err as Error).stack); // errors never reach the command
    }
  }
}

// libs/contracts/src/application/contracts.saga.ts — a multi-step flow
@Injectable()
export class ContractsSaga {
  @Saga()
  signed = (events$: Observable<IEvent>): Observable<ICommand> =>
    events$.pipe(ofType(ContractSignedEvent), map((e) => new GenerateCertificateCommand(e.contractId)));
}
```

```ts
// libs/contracts/src/contracts.module.ts — the only place that knows which adapter is used
@Module({ // CqrsModule.forRoot() only needs to be imported once, in AppModule
  controllers: [ContractsController],
  providers: [
    SignContractHandler, GetContractHandler, ContractsSaga,
    { provide: ContractsRepository, useClass: PrismaContractsRepository }, // port -> adapter
  ],
})
export class ContractsModule {}

// libs/contracts/src/interface/contracts.controller.ts
@Controller('contracts')
export class ContractsController {
  constructor(private readonly commands: CommandBus, private readonly queries: QueryBus) {}

  @Post(':id/sign')
  @HttpCode(204)
  sign(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.commands.execute(new SignContractCommand(id, user.firmId, user.id)); // return type: Promise<void>
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.queries.execute(new GetContractQuery(id, user.firmId));
  }
}
```

The API app's `main.ts` running on Fastify, and the monorepo commands:

```ts
// apps/api/src/main.ts
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ trustProxy: true }));
app.enableShutdownHooks();
await app.listen(process.env.PORT ?? 3000, '0.0.0.0'); // Fastify listens only on 127.0.0.1 by default
```

```bash
nest generate app worker          # switches to monorepo mode: apps/<old-name>, apps/worker
nest generate library contracts   # libs/contracts, imported via the @app/contracts alias
nest build worker                 # build each app separately
nest start api --watch
npx nx affected -t test           # (Nx) test only the projects affected by the change
```

## Common mistakes

- **Organizing folders by file type** (`controllers/`, `services/`, `entities/`), so each feature is scattered across the whole project.
- **Module A injecting module B's repository or JOINing its tables.** The boundary exists only on paper, and splitting the module later means rewriting it.
- **Applying clean architecture + CQRS to every module**, including catalog CRUD. Four files and two mapping layers for a single `UPDATE`.
- **The domain importing Prisma, `@nestjs/common`, DTOs.** You can't test the domain without booting Nest, and changing the ORM means changing the domain. (`AggregateRoot` from `@nestjs/cqrs` is a deliberate exception, acceptable if the team agrees on it.)
- **Publishing events before commit**, or sending integration events straight to the broker without an outbox.
- **Expecting errors in event handlers to propagate back to the controller.** Handlers run asynchronously, and errors go to the `UnhandledExceptionBus`.
- **Using `forwardRef` to patch a circular dependency between two feature modules.** It's a sign the boundary is wrong: extract the shared part, or turn one direction into an event.

## Interview questions

**1. How do you organize a large NestJS application?**

> Hint: A modular monolith: feature modules by business domain, each module owning its data, a public API via `exports`/`index.ts`, communication through exported services or events, boundaries enforced by lint (Nx tags, dependency-cruiser). Modules with complex rules use hexagonal architecture (a pure domain, ports as abstract classes, adapters wired in the module). CRUD modules stay layered. Shared infrastructure (Prisma, config, logger) lives in `shared`. Multiple entrypoints (api, worker) in a monorepo.

**2. How do you implement hexagonal architecture in Nest? What are the benefits and costs?**

> Hint: The domain declares ports as abstract classes (both a type and a token), infrastructure has adapters extending the ports, and the module wires `{ provide: Port, useClass: Adapter }`. Benefits: the domain is testable without a DB or Nest, swapping infrastructure (Prisma to TypeORM, S3 to GCS) doesn't touch the domain, business rules are centralized. Costs: more files, model mapping, harder for newcomers, overkill for CRUD.

**3. What does CQRS in `@nestjs/cqrs` consist of? When shouldn't you use it?**

> Hint: Commands (one handler, change state), queries (one handler, read only), events (many handlers), sagas (events producing commands). `Command<T>`/`Query<T>` give typed results. `AggregateRoot.apply()` queues events, `commit()` publishes them, `EventPublisher.mergeObjectContext()` connects the aggregate to the bus. Not needed for simple CRUD: the bus adds indirection, makes code harder to trace, and asynchronous event handlers complicate error flows. CQRS is not the same as event sourcing or two databases.

**4. When should domain events be published? How do in-process events differ from integration events?**

> Hint: After the transaction commits, so handlers don't react to changes that were rolled back. In-process events (`EventBus`, `EventEmitter2`) are cheap but lost when the process dies, good for decoupling modules in a monolith. Integration events go out to a broker for other services; they must be written to an outbox in the same transaction and then relayed (at-least-once), and consumers must be idempotent.

**5. Nest CLI monorepo or Nx? When do you switch to Fastify?**

> Hint: The Nest CLI monorepo is enough for a few Nest apps sharing `libs/`, with little tooling. Nx when there are many apps and languages (backend + frontend) and you need `affected`, build caching, tag-based boundary rules. Fastify when profiling shows framework overhead matters (very light endpoints, high throughput). The cost: swapping middleware for `@fastify/*` plugins, fixing code that uses Express objects, listening on `0.0.0.0` in containers.

## Exercises

1. Draw (with `dependency-cruiser --output-type dot`) the dependency graph between the modules in your project. Find a place where one module uses another module's internal files and fix it with an export or an event.
2. Rewrite `sign` from the Databases in NestJS: Prisma, TypeORM and transactions lesson using hexagonal + CQRS as in the example. Write unit tests for `Contract.sign()` and `SignContractHandler` with an in-memory repository, without a DB or `Test.createTestingModule`.
3. Add `GenerateCertificateCommand` for the saga. Make the email handler throw and observe where the error shows up. Subscribe to the `UnhandledExceptionBus` for structured logging.
4. Move one app to Fastify. Measure with `autocannon` on a `GET /health` endpoint and on an endpoint that queries the DB, then compare the difference.

## Further reading

- [NestJS: CQRS](https://docs.nestjs.com/recipes/cqrs)
- [NestJS: Monorepo mode](https://docs.nestjs.com/cli/monorepo)
- [NestJS: Performance (Fastify)](https://docs.nestjs.com/techniques/performance)
- [Alistair Cockburn: Hexagonal architecture](https://alistair.cockburn.us/hexagonal-architecture/)
- [Martin Fowler: CQRS](https://martinfowler.com/bliki/CQRS.html)
- [Nx](https://nx.dev/)
