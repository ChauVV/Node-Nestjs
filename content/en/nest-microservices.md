## Goals

- Understand `@nestjs/microservices`: the transporter as an abstraction, `NestFactory.createMicroservice`, and the traits of the TCP, Redis, NATS, RabbitMQ, Kafka and gRPC transports.
- Distinguish `@MessagePattern` (request-response) from `@EventPattern` (events), and `ClientProxy`'s `send()` from `emit()`.
- Call other services safely: timeouts, selective retries, turning an `RpcException` into a meaningful HTTP error.
- Run a hybrid app (HTTP and a microservice listener in the same process) with `connectMicroservice`.
- Keep message contracts stable (serialization, versioning), and know when **not** to split into microservices.

## Concepts

The Scaling and system architecture lesson discussed modular monoliths and microservices at the architecture level. This lesson is about Nest's mechanics: `@nestjs/microservices` lets you write handlers by **pattern** (a string or an object) instead of by HTTP route, while the delivery layer (the **transport**) is just configuration. A controller is still a controller: DI, guards, interceptors, pipes and filters still work, except that errors use `RpcException` instead of `HttpException`, and the context type is `rpc` (`ctx.switchToRpc().getData()`).

### Two kinds of messages

| | `@MessagePattern` | `@EventPattern` |
|---|---|---|
| Communication style | Request-response | Event, no reply awaited |
| Caller side | `client.send(pattern, data)` → an Observable holding the result | `client.emit(pattern, data)` → an Observable that completes once sent |
| Receiver side | One handler processes it and returns a result | Several services may listen (depending on the transport) |
| Receiver errors | Returned to the caller through the Observable | The caller never knows |
| Use when | You need an answer now: "what state is contract 42 in?" | Announcing something that happened: `contract.signed` |

A detail interviewers like: `send()` is a **cold** Observable; until something subscribes (with `firstValueFrom`, or by returning it from a handler so Nest subscribes) **nothing is sent**. `emit()` is **hot**: the message goes out as soon as you call it, even if nobody subscribes. Even so, you should `await firstValueFrom(client.emit(...))` to find out if the broker is down.

### Transports

| Transport | Model | Notes |
|---|---|---|
| TCP | The client connects directly to the server | No broker needed. Not durable, can't broadcast events to several services. Long-lived connections let an L4 load balancer pile load onto one pod |
| Redis | Pub/sub | Events reach every subscriber. A service that is down loses messages |
| NATS | Pub/sub and request-reply, with queue groups | Fast, the `queue` option shares load between replicas. Nest's built-in transport uses core NATS, without JetStream durability |
| RabbitMQ (`RMQ`) | Durable queues with acks | `noAck: false` and manual acks for at-least-once, `prefetchCount` to limit in-flight work |
| Kafka | Partitioned log, consumer groups | High throughput, history can be replayed. Request-response over Kafka is complex and slow |
| gRPC | HTTP/2 + Protobuf | Strict contracts in `.proto` files, streaming, multi-language. No `emit` |

Every transport (except TCP) needs its client installed: `@nats-io/transport-node` for NATS in Nest 12 (Nest 11 uses the `nats` package), `ioredis`, `amqplib` + `amqp-connection-manager`, `kafkajs`, `@grpc/grpc-js` + `@grpc/proto-loader`.

### Timeouts, retries and errors

- `send()` has **no default timeout**. If the other service is dead or nobody listens to that pattern, the Observable waits forever, and the HTTP request hangs with it. Always add RxJS's `timeout()`.
- Retry with `retry({ count, delay })` **only for idempotent operations** and transient errors. A request that timed out may still be processing on the other side, so retrying a "sign contract" command can sign twice unless there is an idempotency key.
- When a handler throws `RpcException({ code, message })`, the caller receives **that exact object** as the error (not an `Error` instance). Any other error, including `HttpException`, becomes `{ status: 'error', message: 'Internal server error' }`. In the API gateway, map RPC errors to the appropriate `HttpException`.
- `ClientProxy` connects lazily on the first call. Call `await client.connect()` in `onApplicationBootstrap` if you want to fail right at startup.

### Hybrid apps

An HTTP app can listen to messages at the same time: `app.connectMicroservice(options, { inheritAppConfig: true })`, then `await app.startAllMicroservices()` before `app.listen()`. By default, pipes, guards, interceptors and filters registered with `useGlobal*()` do **not** apply to the microservice part. `inheritAppConfig: true` makes them apply to both. Hybrid apps fit when the API needs to receive events from other services, for example to push them to clients over WebSocket.

### Serialization and contracts

- Messages are JSON by default: a `Date` becomes a string, and `Map`, `BigInt` and class instances are lost or throw. The receiver always gets a plain object, so use `ValidationPipe` with `transform: true` (and an `exceptionFactory` that returns an `RpcException`).
- Keep patterns and payload types in **one shared package** (for example `libs/contracts` in a monorepo), instead of scattering strings everywhere. Namespaced string patterns (`contracts.get`) are easier to read, log and route on a broker than objects.
- Producers and consumers deploy independently, so contracts must be **backward compatible**: only add optional fields, and never rename or remove fields without a deprecation period. For breaking changes, create a new pattern (`contracts.get.v2`) and run both for a while.
- Nest wraps payloads in its own packet (`{ pattern, data, id }`). Producers that aren't Nest (a Go service, Kafka Connect) sending plain JSON need a custom `deserializer`.

### When NOT to split into microservices

Every network call adds new failure modes (timeouts, lost connections, double replies), and needs distributed tracing, contract versioning and coordinated deploys. Don't split when the team is small, domain boundaries are unclear, the parts share one database, you need transactions across them, or just "to be modern". Start with a modular monolith: Nest modules with clear boundaries, internal events, and separate workers through a queue (see the Queues, cron jobs and internal events lesson). Split when there is a measurable reason: very different resources (GPU, heavy CPU), the need to isolate failures or for security, or a team that needs its own deploy cadence. Nest's advantage is that a `@MessagePattern` handler can move to another process with almost no code changes.

## Examples

Two apps in a Nest monorepo: `contracts-service` (only listens to messages) and `api` (HTTP, and also listens to events). The transport is NATS because it has both request-reply and pub/sub. Setup: `docker run -d -p 4222:4222 nats` and `npm i @nestjs/microservices @nats-io/transport-node`.

```ts
// libs/contracts/src/index.ts — the shared contract, imported as '@app/contracts'
export const CONTRACTS_GET = 'contracts.get';
export const CONTRACTS_SIGN = 'contracts.sign';
export const CONTRACT_SIGNED = 'contract.signed'; // event
export const NATS_CLIENT = Symbol('NATS_CLIENT');

export interface ContractDto { id: number; title: string; status: 'DRAFT' | 'SIGNED' }
export interface ContractSignedEvent { contractId: number; signedAt: string } // Date → string over JSON
export interface RpcError { code: 'NOT_FOUND' | 'CONFLICT' | 'INVALID'; message: string }
```

```ts
// apps/contracts-service/src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, RpcException, Transport } from '@nestjs/microservices';
import { ContractsServiceModule } from './contracts-service.module.js';

const app = await NestFactory.createMicroservice<MicroserviceOptions>(ContractsServiceModule, {
  transport: Transport.NATS,
  options: { servers: [process.env.NATS_URL ?? 'nats://localhost:4222'], queue: 'contracts-service' },
});
app.useGlobalPipes(
  new ValidationPipe({ transform: true, exceptionFactory: () => new RpcException({ code: 'INVALID', message: 'Invalid payload' }) }),
);
app.enableShutdownHooks();
await app.listen(); // no HTTP port; the 'contracts-service' queue group shares load between replicas
```

```ts
// apps/contracts-service/src/contracts.controller.ts
import { CONTRACT_SIGNED, CONTRACTS_GET, CONTRACTS_SIGN, type ContractDto, NATS_CLIENT, type RpcError } from '@app/contracts';
import { Controller, Inject } from '@nestjs/common';
import { ClientProxy, MessagePattern, Payload, RpcException } from '@nestjs/microservices';
import { firstValueFrom } from 'rxjs';

@Controller()
export class ContractsController {
  private readonly contracts = new Map<number, ContractDto>([[42, { id: 42, title: 'NDA', status: 'DRAFT' }]]);

  constructor(@Inject(NATS_CLIENT) private readonly bus: ClientProxy) {} // ClientsModule.register as in the API

  @MessagePattern(CONTRACTS_GET)
  get(@Payload('id') id: number): ContractDto {
    const contract = this.contracts.get(id);
    if (!contract) throw new RpcException({ code: 'NOT_FOUND', message: `Contract ${id} not found` } satisfies RpcError);
    return contract; // the return value → the result of the caller's send()
  }

  @MessagePattern(CONTRACTS_SIGN)
  async sign(@Payload('id') id: number): Promise<ContractDto> {
    const contract = this.get(id);
    if (contract.status === 'SIGNED') return contract; // idempotent: calling again doesn't sign twice
    contract.status = 'SIGNED'; // in reality: UPDATE in a transaction, event written to an outbox
    await firstValueFrom(this.bus.emit(CONTRACT_SIGNED, { contractId: id, signedAt: new Date().toISOString() }));
    return contract;
  }
}
```

```ts
// apps/api/src/contracts.module.ts
import { NATS_CLIENT } from '@app/contracts';
import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { ContractEventsController } from './contract-events.controller.js';
import { ContractsController } from './contracts.controller.js';

@Module({
  imports: [
    ClientsModule.register([
      { name: NATS_CLIENT, transport: Transport.NATS, options: { servers: [process.env.NATS_URL ?? 'nats://localhost:4222'] } },
    ]),
  ],
  controllers: [ContractsController, ContractEventsController],
})
export class ContractsModule {}
```

```ts
// apps/api/src/contracts.controller.ts
import { CONTRACTS_GET, CONTRACTS_SIGN, type ContractDto, NATS_CLIENT, type RpcError } from '@app/contracts';
import {
  BadGatewayException, BadRequestException, ConflictException, Controller, GatewayTimeoutException,
  Get, HttpException, Inject, NotFoundException, Param, ParseIntPipe, Post,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { TimeoutError, catchError, firstValueFrom, retry, throwError, timeout, timer } from 'rxjs';

@Controller('contracts')
export class ContractsController {
  constructor(@Inject(NATS_CLIENT) private readonly client: ClientProxy) {}

  @Get(':id') // reads are idempotent → retrying on timeout is allowed
  get(@Param('id', ParseIntPipe) id: number) {
    return this.call<ContractDto>(CONTRACTS_GET, { id }, 2);
  }

  @Post(':id/sign') // no blind retries; the service is already idempotent by state
  sign(@Param('id', ParseIntPipe) id: number) {
    return this.call<ContractDto>(CONTRACTS_SIGN, { id }, 0);
  }

  private call<T>(pattern: string, data: object, retries: number): Promise<T> {
    return firstValueFrom(
      this.client.send<T>(pattern, data).pipe( // cold: only sent when firstValueFrom subscribes
        timeout(3000),
        retry({ count: retries, delay: (err, n) => (err instanceof TimeoutError ? timer(200 * 2 ** n) : throwError(() => err)) }),
        catchError((err) => throwError(() => toHttpError(err))),
      ),
    );
  }
}

function toHttpError(err: unknown): HttpException {
  if (err instanceof TimeoutError) return new GatewayTimeoutException('contracts-service did not respond');
  const rpc = err as Partial<RpcError>; // an RpcException arrives as a plain object
  if (rpc.code === 'NOT_FOUND') return new NotFoundException(rpc.message);
  if (rpc.code === 'CONFLICT') return new ConflictException(rpc.message);
  if (rpc.code === 'INVALID') return new BadRequestException(rpc.message);
  return new BadGatewayException(); // don't leak another service's internal errors
}
```

The API is a hybrid app: it serves HTTP and also listens to the `contract.signed` event:

```ts
// apps/api/src/main.ts
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
app.connectMicroservice<MicroserviceOptions>(
  // No queue: EVERY API replica receives the event (to push it to its own WebSocket clients).
  // An email service sets queue: 'notifications' so each event is handled by one replica only.
  { transport: Transport.NATS, options: { servers: [process.env.NATS_URL ?? 'nats://localhost:4222'] } },
  { inheritAppConfig: true }, // global pipes/guards/filters also apply to the microservice part
);
await app.startAllMicroservices();
await app.listen(process.env.PORT ?? 3000);
```

```ts
// apps/api/src/contract-events.controller.ts
import { CONTRACT_SIGNED, type ContractSignedEvent } from '@app/contracts';
import { Controller, Logger } from '@nestjs/common';
import { Ctx, EventPattern, NatsContext, Payload } from '@nestjs/microservices';

@Controller()
export class ContractEventsController {
  private readonly logger = new Logger(ContractEventsController.name);

  @EventPattern(CONTRACT_SIGNED) // event: no reply; the emitter never learns about errors here
  onSigned(@Payload() event: ContractSignedEvent, @Ctx() ctx: NatsContext) {
    this.logger.log(`${ctx.getSubject()}: contract ${event.contractId} signed at ${event.signedAt}`);
    // for example: gateway.server.to(`contract:${event.contractId}`).emit('contract.updated', event)
  }
}
```

Try it: `curl localhost:3000/contracts/42`, `curl -X POST localhost:3000/contracts/42/sign` (the API log prints the `contract.signed` event), `curl localhost:3000/contracts/7` (404). Stop `contracts-service` and call again: after about 3 seconds (plus retries) the API returns 504 instead of hanging.

## Common mistakes

- **Calling `client.send()` without subscribing.** The Observable is cold, so nothing is sent. Use `firstValueFrom` or return the Observable from the handler.
- **No `timeout()`.** If the other service dies, the HTTP request hangs until the client or the load balancer cuts it.
- **Retrying every call.** A write that timed out may have completed on the other side, and the retry does it twice. Only retry idempotent operations or ones with an idempotency key.
- **Throwing `NotFoundException` in a microservice handler.** The caller gets `Internal server error`. Use `RpcException` with a clear `code`.
- **Forgetting `inheritAppConfig` in a hybrid app**, then wondering why the global `ValidationPipe` doesn't run for `@MessagePattern`.
- **Setting a queue group for an event every replica must receive**, or not setting one for an event that must be handled only once. One side loses events, the other sends duplicate emails.
- **Sending a `Date`, a `Map` or a class instance in a message** and then using it as the original object. Over JSON they have become strings or vanished.
- **Microservices sharing a database.** All the costs of a distributed system with none of the independence.

## Interview questions

**1. How does `@MessagePattern` differ from `@EventPattern`? And `send()` from `emit()`?**

> Hint: `@MessagePattern` is request-response: one handler returns a result, and errors go back to the caller. `@EventPattern` is an event: no reply, several services may listen, and the caller doesn't learn about errors. `send()` returns a cold Observable, sends only on subscribe, and yields the result or the error. `emit()` is hot, sends immediately, and its Observable completes once the message has been handed to the transport. Use request-response when you need an answer now, and events to announce something that happened, to reduce coupling.

**2. Which transport would you choose for your system? Why?**

> Hint: TCP for experiments or small systems, no broker needed. NATS when you need both request-reply and pub/sub with low latency, with queue groups to share load. RabbitMQ when you need durable queues, acks, dead letters and flexible routing. Kafka for high throughput, replaying history, many consumer groups, mostly for events. gRPC for request-response across languages with strict `.proto` contracts and streaming. Criteria: do you need durability and replay, request-response or events, and what the ops team knows.

**3. Calling another service from the API: how do you handle timeouts, retries and errors?**

> Hint: Always `timeout()`, because `send()` has no default timeout. Retry with exponential backoff only for idempotent operations and transient errors (timeouts, lost connections), never for business errors. Writes use an idempotency key so retries are safe. The service throws `RpcException` with a `code`; the API maps the `code` to an `HttpException` (404, 409, 400), timeouts to 504, and everything else to 502 without leaking details. Add a circuit breaker if the service fails often, and carry a trace id in the message metadata.

**4. What is a hybrid app? What is `inheritAppConfig` for?**

> Hint: A Nest app that serves HTTP and also listens to messages from one or more transports, using `connectMicroservice` and `startAllMicroservices`. Use it when the API needs to receive events (for example to push them over WebSocket) or when gradually moving from a monolith to messaging. By default, global enhancers registered with `useGlobal*()` only apply to HTTP. `inheritAppConfig: true` lets the microservice part share the global pipes, guards, interceptors and filters.

**5. When would you advise NOT splitting into microservices?**

> Hint: A small team, an unstable domain, parts that share a database or need common transactions, strict latency requirements, no good observability and CI/CD yet. The costs: network failures, data consistency (sagas, outbox), contract versioning, tracing, operations. A better choice: a modular monolith with clear module boundaries, internal events, and separate workers through a queue. Split when there is a measurable reason such as different resource needs, failure isolation, or a team that must deploy independently.

## Exercises

1. Run the example, then run 2 replicas of `contracts-service`. Log `process.pid` in the handler and confirm that the queue group spreads requests across the two replicas.
2. Write a `notifications-service` that listens to `contract.signed` with `queue: 'notifications'`. Run 2 replicas and check that each event is handled only once, while every API replica still receives it.
3. Switch the transport to TCP (`Transport.TCP`, `port: 4000`) without changing any handler. Write down what stops working (events for several services, queue groups).
4. Add a `version` field to `ContractDto` in a backward-compatible way. Then design `contracts.get.v2` returning a new structure, and have the API use both versions side by side.

## Further reading

- [NestJS: Microservices overview](https://docs.nestjs.com/microservices/basics)
- [NestJS: NATS](https://docs.nestjs.com/microservices/nats)
- [NestJS: RabbitMQ](https://docs.nestjs.com/microservices/rabbitmq)
- [NestJS: Kafka](https://docs.nestjs.com/microservices/kafka)
- [NestJS: gRPC](https://docs.nestjs.com/microservices/grpc)
- [NestJS: Hybrid application](https://docs.nestjs.com/faq/hybrid-application)
- [NestJS: Microservice exception filters](https://docs.nestjs.com/microservices/exception-filters)
- [RxJS: retry](https://rxjs.dev/api/operators/retry)
