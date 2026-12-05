## Mục tiêu

- Hiểu `@nestjs/microservices`: transporter là lớp trừu tượng, `NestFactory.createMicroservice`, và đặc điểm của các transport TCP, Redis, NATS, RabbitMQ, Kafka, gRPC.
- Phân biệt `@MessagePattern` (request-response) với `@EventPattern` (event), `send()` với `emit()` của `ClientProxy`.
- Gọi service khác an toàn: timeout, retry có chọn lọc, chuyển `RpcException` thành lỗi HTTP có nghĩa.
- Chạy hybrid app (HTTP và listener microservice trong cùng một process) bằng `connectMicroservice`.
- Giữ hợp đồng message ổn định (serialization, versioning), và biết khi nào **không** nên tách microservice.

## Khái niệm

Bài Scale và kiến trúc hệ thống đã bàn modular monolith và microservices ở mức kiến trúc. Bài này là cơ chế của Nest: `@nestjs/microservices` cho phép viết handler theo **pattern** (một chuỗi hoặc object) thay vì theo route HTTP, còn tầng vận chuyển (**transport**) chỉ là cấu hình. Controller vẫn là controller: DI, guard, interceptor, pipe, filter vẫn dùng được, chỉ khác là lỗi dùng `RpcException` thay cho `HttpException`, và context type là `rpc` (`ctx.switchToRpc().getData()`).

### Hai kiểu message

| | `@MessagePattern` | `@EventPattern` |
|---|---|---|
| Kiểu giao tiếp | Request-response | Event, không chờ trả lời |
| Phía gọi | `client.send(pattern, data)` → Observable chứa kết quả | `client.emit(pattern, data)` → Observable hoàn tất khi đã gửi đi |
| Phía nhận | Một handler xử lý và trả kết quả | Có thể nhiều service cùng nghe (tuỳ transport) |
| Lỗi phía nhận | Trả về cho caller qua Observable | Caller không biết |
| Dùng khi | Cần câu trả lời ngay: "hợp đồng 42 đang ở trạng thái nào?" | Thông báo việc đã xảy ra: `contract.signed` |

Một chi tiết hay bị hỏi: `send()` là Observable **cold**, chưa subscribe (bằng `firstValueFrom`, hoặc return từ handler để Nest subscribe) thì **không có gì được gửi đi**. `emit()` thì **hot**: message được gửi ngay khi gọi, kể cả khi không ai subscribe. Dù vậy vẫn nên `await firstValueFrom(client.emit(...))` để biết nếu broker đang chết.

### Transport

| Transport | Mô hình | Ghi chú |
|---|---|---|
| TCP | Client nối thẳng tới server | Không cần broker. Không bền, không phát event cho nhiều service. Kết nối dài nên load balancer L4 dễ dồn tải vào một pod |
| Redis | Pub/sub | Event tới mọi subscriber. Service đang tắt thì mất message |
| NATS | Pub/sub và request-reply, có queue group | Nhanh, option `queue` để chia tải giữa các replica. Transport có sẵn của Nest dùng NATS core, không có độ bền của JetStream |
| RabbitMQ (`RMQ`) | Queue bền có ack | `noAck: false` và ack thủ công cho at-least-once, `prefetchCount` để giới hạn việc đang xử lý |
| Kafka | Log chia partition, consumer group | Throughput lớn, đọc lại được lịch sử. Request-response qua Kafka phức tạp và chậm |
| gRPC | HTTP/2 + Protobuf | Hợp đồng chặt bằng file `.proto`, có streaming, đa ngôn ngữ. Không có `emit` |

Mỗi transport (trừ TCP) cần cài thêm client của nó: `@nats-io/transport-node` cho NATS ở Nest 12 (Nest 11 dùng gói `nats`), `ioredis`, `amqplib` + `amqp-connection-manager`, `kafkajs`, `@grpc/grpc-js` + `@grpc/proto-loader`.

### Timeout, retry và lỗi

- `send()` **không có timeout mặc định**. Service bên kia chết hoặc không ai nghe pattern đó thì Observable chờ mãi, và request HTTP treo theo. Luôn thêm `timeout()` của RxJS.
- Retry bằng `retry({ count, delay })` **chỉ cho thao tác idempotent** và lỗi tạm thời. Request bị timeout có thể vẫn đang được xử lý ở bên kia, nên retry một lệnh "ký hợp đồng" có thể ký hai lần nếu không có idempotency key.
- Handler ném `RpcException({ code, message })` thì caller nhận **đúng object đó** làm lỗi (không phải instance của `Error`). Lỗi khác, kể cả `HttpException`, thành `{ status: 'error', message: 'Internal server error' }`. Ở API gateway, chuyển lỗi RPC sang `HttpException` phù hợp.
- `ClientProxy` kết nối lười ở lần gọi đầu. Gọi `await client.connect()` trong `onApplicationBootstrap` nếu muốn fail ngay lúc khởi động.

### Hybrid app

Một app HTTP có thể đồng thời nghe message: `app.connectMicroservice(options, { inheritAppConfig: true })` rồi `await app.startAllMicroservices()` trước `app.listen()`. Mặc định pipe, guard, interceptor, filter đăng ký bằng `useGlobal*()` **không** áp dụng cho phần microservice. `inheritAppConfig: true` làm chúng áp dụng cho cả hai. Hybrid app hợp khi API cần nhận event từ service khác, ví dụ để đẩy xuống client qua WebSocket.

### Serialization và hợp đồng

- Mặc định message là JSON: `Date` thành chuỗi, `Map`, `BigInt`, instance của class bị mất hoặc lỗi. Phía nhận luôn nhận plain object, vì vậy dùng `ValidationPipe` với `transform: true` (và `exceptionFactory` trả `RpcException`).
- Đặt pattern và kiểu payload ở **một package dùng chung** (ví dụ `libs/contracts` trong monorepo), không rải chuỗi khắp nơi. Pattern dạng chuỗi có namespace (`contracts.get`) dễ đọc, dễ log, dễ route trên broker hơn object.
- Producer và consumer deploy độc lập, nên hợp đồng phải **tương thích ngược**: chỉ thêm field optional, không đổi tên hay xoá field khi chưa có giai đoạn deprecate. Thay đổi phá vỡ thì tạo pattern mới (`contracts.get.v2`) và chạy song song một thời gian.
- Nest bọc payload trong gói riêng (`{ pattern, data, id }`). Producer không phải Nest (service Go, Kafka Connect) gửi JSON thuần thì cần `deserializer` tuỳ biến.

### Khi nào KHÔNG tách microservice

Mỗi lời gọi qua mạng thêm một kiểu lỗi mới (timeout, mất kết nối, trả lời hai lần), cần tracing phân tán, versioning hợp đồng, và phối hợp deploy. Đừng tách khi team nhỏ, ranh giới domain chưa rõ, các phần dùng chung một database, cần transaction xuyên suốt, hoặc chỉ vì "cho hiện đại". Bắt đầu bằng modular monolith với module Nest có ranh giới rõ, event nội bộ, và worker riêng qua queue (xem bài Queue, cron job và event nội bộ). Tách khi có lý do đo được: tài nguyên khác hẳn (GPU, CPU nặng), cần cô lập lỗi hoặc bảo mật, team cần nhịp deploy riêng. Ưu điểm của Nest là handler `@MessagePattern` có thể chuyển sang process khác mà gần như không sửa code.

## Ví dụ

Hai app trong một monorepo Nest: `contracts-service` (chỉ nghe message) và `api` (HTTP, đồng thời nghe event). Transport là NATS vì có cả request-reply lẫn pub/sub. Chuẩn bị: `docker run -d -p 4222:4222 nats` và `npm i @nestjs/microservices @nats-io/transport-node`.

```ts
// libs/contracts/src/index.ts — hợp đồng dùng chung, import bằng '@app/contracts'
export const CONTRACTS_GET = 'contracts.get';
export const CONTRACTS_SIGN = 'contracts.sign';
export const CONTRACT_SIGNED = 'contract.signed'; // event
export const NATS_CLIENT = Symbol('NATS_CLIENT');

export interface ContractDto { id: number; title: string; status: 'DRAFT' | 'SIGNED' }
export interface ContractSignedEvent { contractId: number; signedAt: string } // Date → string khi qua JSON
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
  new ValidationPipe({ transform: true, exceptionFactory: () => new RpcException({ code: 'INVALID', message: 'Payload không hợp lệ' }) }),
);
app.enableShutdownHooks();
await app.listen(); // không mở cổng HTTP; queue group 'contracts-service' chia tải giữa các replica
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

  constructor(@Inject(NATS_CLIENT) private readonly bus: ClientProxy) {} // ClientsModule.register như bên API

  @MessagePattern(CONTRACTS_GET)
  get(@Payload('id') id: number): ContractDto {
    const contract = this.contracts.get(id);
    if (!contract) throw new RpcException({ code: 'NOT_FOUND', message: `Không tìm thấy hợp đồng ${id}` } satisfies RpcError);
    return contract; // giá trị return → kết quả của send() bên gọi
  }

  @MessagePattern(CONTRACTS_SIGN)
  async sign(@Payload('id') id: number): Promise<ContractDto> {
    const contract = this.get(id);
    if (contract.status === 'SIGNED') return contract; // idempotent: gọi lại không ký hai lần
    contract.status = 'SIGNED'; // thực tế: UPDATE trong transaction, event ghi vào outbox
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

  @Get(':id') // đọc là idempotent → được phép retry khi timeout
  get(@Param('id', ParseIntPipe) id: number) {
    return this.call<ContractDto>(CONTRACTS_GET, { id }, 2);
  }

  @Post(':id/sign') // không retry mù; phía service đã idempotent theo trạng thái
  sign(@Param('id', ParseIntPipe) id: number) {
    return this.call<ContractDto>(CONTRACTS_SIGN, { id }, 0);
  }

  private call<T>(pattern: string, data: object, retries: number): Promise<T> {
    return firstValueFrom(
      this.client.send<T>(pattern, data).pipe( // cold: chỉ gửi khi firstValueFrom subscribe
        timeout(3000),
        retry({ count: retries, delay: (err, n) => (err instanceof TimeoutError ? timer(200 * 2 ** n) : throwError(() => err)) }),
        catchError((err) => throwError(() => toHttpError(err))),
      ),
    );
  }
}

function toHttpError(err: unknown): HttpException {
  if (err instanceof TimeoutError) return new GatewayTimeoutException('contracts-service không phản hồi');
  const rpc = err as Partial<RpcError>; // RpcException đến dưới dạng plain object
  if (rpc.code === 'NOT_FOUND') return new NotFoundException(rpc.message);
  if (rpc.code === 'CONFLICT') return new ConflictException(rpc.message);
  if (rpc.code === 'INVALID') return new BadRequestException(rpc.message);
  return new BadGatewayException(); // không lộ lỗi nội bộ của service khác
}
```

API là hybrid app: vừa phục vụ HTTP, vừa nghe event `contract.signed`:

```ts
// apps/api/src/main.ts
import { NestFactory } from '@nestjs/core';
import { type MicroserviceOptions, Transport } from '@nestjs/microservices';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
app.connectMicroservice<MicroserviceOptions>(
  // Không đặt queue: MỌI replica của API đều nhận event (để đẩy xuống client WebSocket của nó).
  // Service gửi email thì đặt queue: 'notifications' để mỗi event chỉ một replica xử lý.
  { transport: Transport.NATS, options: { servers: [process.env.NATS_URL ?? 'nats://localhost:4222'] } },
  { inheritAppConfig: true }, // global pipe/guard/filter áp dụng cả cho phần microservice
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

  @EventPattern(CONTRACT_SIGNED) // event: không trả lời; lỗi ở đây bên phát không biết
  onSigned(@Payload() event: ContractSignedEvent, @Ctx() ctx: NatsContext) {
    this.logger.log(`${ctx.getSubject()}: hợp đồng ${event.contractId} ký lúc ${event.signedAt}`);
    // ví dụ: gateway.server.to(`contract:${event.contractId}`).emit('contract.updated', event)
  }
}
```

Thử: `curl localhost:3000/contracts/42`, `curl -X POST localhost:3000/contracts/42/sign` (log của API in event `contract.signed`), `curl localhost:3000/contracts/7` (404). Tắt `contracts-service` rồi gọi lại: sau khoảng 3 giây (cộng retry) API trả 504 thay vì treo.

## Lỗi thường gặp

- **Gọi `client.send()` mà không subscribe.** Observable cold nên không có gì được gửi. Dùng `firstValueFrom` hoặc return Observable từ handler.
- **Không có `timeout()`.** Service bên kia chết là request HTTP treo đến khi client hoặc load balancer cắt.
- **Retry mọi lời gọi.** Lệnh ghi bị timeout có thể đã chạy xong ở bên kia, retry thành làm hai lần. Chỉ retry thao tác idempotent hoặc có idempotency key.
- **Ném `NotFoundException` trong handler microservice.** Caller nhận `Internal server error`. Dùng `RpcException` với `code` rõ ràng.
- **Quên `inheritAppConfig` trong hybrid app**, rồi thắc mắc vì sao `ValidationPipe` global không chạy cho `@MessagePattern`.
- **Đặt queue group cho event mà mọi replica cần nhận**, hoặc không đặt cho event chỉ được xử lý một lần. Một bên mất event, bên kia gửi email trùng.
- **Gửi `Date`, `Map`, class instance qua message** rồi dùng như object gốc. Qua JSON chúng đã thành chuỗi hoặc mất.
- **Microservice dùng chung database.** Mọi chi phí của hệ phân tán mà không có tính độc lập nào.

## Câu hỏi phỏng vấn

**1. `@MessagePattern` khác `@EventPattern` thế nào? `send()` khác `emit()` ra sao?**

> Gợi ý: `@MessagePattern` là request-response: một handler trả kết quả, lỗi quay về caller. `@EventPattern` là event: không trả lời, có thể nhiều service cùng nghe, caller không biết lỗi. `send()` trả Observable cold, chỉ gửi khi subscribe, và nhận kết quả hoặc lỗi. `emit()` hot, gửi ngay, Observable hoàn tất khi message đã được giao cho transport. Dùng request-response khi cần câu trả lời ngay, event khi thông báo việc đã xảy ra để giảm coupling.

**2. Bạn chọn transport nào cho hệ thống của mình? Vì sao?**

> Gợi ý: TCP cho thử nghiệm hoặc hệ nhỏ, không cần broker. NATS khi cần cả request-reply và pub/sub với độ trễ thấp, queue group để chia tải. RabbitMQ khi cần queue bền, ack, dead letter, routing linh hoạt. Kafka khi cần throughput lớn, đọc lại lịch sử, nhiều consumer group, chủ yếu cho event. gRPC cho request-response giữa nhiều ngôn ngữ với hợp đồng `.proto` chặt và streaming. Tiêu chí: có cần độ bền và replay không, request-response hay event, đội vận hành quen gì.

**3. Gọi một service khác từ API: bạn xử lý timeout, retry và lỗi thế nào?**

> Gợi ý: Luôn `timeout()` vì `send()` không có timeout mặc định. Retry với exponential backoff chỉ cho thao tác idempotent và lỗi tạm thời (timeout, mất kết nối), không retry lỗi nghiệp vụ. Lệnh ghi dùng idempotency key để retry an toàn. Phía service ném `RpcException` với `code`; phía API map `code` sang `HttpException` (404, 409, 400), timeout thành 504, còn lại 502 mà không lộ chi tiết. Thêm circuit breaker nếu service hay chết, và trace id đi theo metadata của message.

**4. Hybrid app là gì? `inheritAppConfig` để làm gì?**

> Gợi ý: Một app Nest vừa phục vụ HTTP vừa nghe message từ một hoặc nhiều transport, bằng `connectMicroservice` và `startAllMicroservices`. Dùng khi API cần nhận event (ví dụ để đẩy qua WebSocket) hoặc khi chuyển dần từ monolith sang message. Mặc định enhancer global đăng ký bằng `useGlobal*()` chỉ áp dụng cho HTTP. `inheritAppConfig: true` cho phần microservice dùng chung pipe, guard, interceptor, filter global.

**5. Khi nào bạn khuyên KHÔNG tách microservice?**

> Gợi ý: Team nhỏ, domain chưa ổn định, các phần dùng chung database hoặc cần transaction chung, yêu cầu latency chặt, chưa có hạ tầng observability và CI/CD tốt. Chi phí: lỗi mạng, nhất quán dữ liệu (saga, outbox), versioning hợp đồng, tracing, vận hành. Lựa chọn tốt hơn: modular monolith với ranh giới module rõ ràng, event nội bộ, worker riêng qua queue. Tách khi có lý do đo được như tài nguyên khác biệt, cô lập lỗi, hoặc team cần deploy độc lập.

## Bài tập

1. Chạy ví dụ, rồi chạy 2 replica `contracts-service`. Thêm log `process.pid` trong handler và xác nhận queue group chia request giữa hai replica.
2. Viết `notifications-service` nghe `contract.signed` với `queue: 'notifications'`. Chạy 2 replica và kiểm tra mỗi event chỉ được xử lý một lần, trong khi mọi replica API đều nhận.
3. Đổi transport sang TCP (`Transport.TCP`, `port: 4000`) mà không sửa handler nào. Ghi lại những gì không còn chạy được (event cho nhiều service, queue group).
4. Thêm field `version` vào `ContractDto` theo cách tương thích ngược. Sau đó thiết kế `contracts.get.v2` trả cấu trúc mới, và cho API dùng song song hai phiên bản.

## Đọc thêm

- [NestJS: Microservices overview](https://docs.nestjs.com/microservices/basics)
- [NestJS: NATS](https://docs.nestjs.com/microservices/nats)
- [NestJS: RabbitMQ](https://docs.nestjs.com/microservices/rabbitmq)
- [NestJS: Kafka](https://docs.nestjs.com/microservices/kafka)
- [NestJS: gRPC](https://docs.nestjs.com/microservices/grpc)
- [NestJS: Hybrid application](https://docs.nestjs.com/faq/hybrid-application)
- [NestJS: Microservice exception filters](https://docs.nestjs.com/microservices/exception-filters)
- [RxJS: retry](https://rxjs.dev/api/operators/retry)
