## Mục tiêu

- Hiểu vòng đời của một process Node trong production: khởi động, sẵn sàng, phục vụ, nhận signal, drain, thoát.
- Viết graceful shutdown đúng: ngừng nhận traffic, xử lý kết nối keep-alive, chờ request đang chạy, đóng DB và queue theo thứ tự, có timeout cứng.
- Đọc được exit code (0, 1, 137, 143) và biết khi nào nên gọi `process.exit()`.
- Dùng `enableShutdownHooks` và lifecycle hook của NestJS theo đúng thứ tự.
- Phân biệt startup, liveness và readiness probe, cài bằng `@nestjs/terminus`, và cấu hình `terminationGracePeriodSeconds`, `preStop` trên Kubernetes.

## Khái niệm

Mỗi lần deploy, scale xuống hay node bị drain, process của bạn bị tắt. Tắt "thô" thì request đang chạy bị cắt, job bị bỏ dở, người dùng thấy 502. Graceful shutdown biến việc tắt thành một quy trình có thứ tự, để bạn deploy giữa giờ làm việc mà không ai nhận ra.

### Vòng đời và signal

Một process production đi qua các bước: khởi động (đọc config, kết nối DB, warm-up) → listen → sẵn sàng → phục vụ → nhận signal → drain → đóng tài nguyên → thoát. Signal là cách OS và orchestrator báo cho process biết đã đến lúc dừng:

| Signal | Ai gửi | Mặc định của Node | Nên làm |
|---|---|---|---|
| `SIGTERM` | Kubernetes, `docker stop`, systemd, PM2 | Thoát ngay | Graceful shutdown |
| `SIGINT` | Ctrl+C | Thoát ngay | Graceful shutdown (khi dev) |
| `SIGKILL` | K8s khi hết grace period, OOM killer | Không bắt được | Không làm gì được, chỉ có thể tránh để nó xảy ra |
| `SIGHUP` | Terminal bị đóng | Thoát | Tuỳ app, ví dụ reload config |

- Gắn listener cho `SIGTERM`/`SIGINT` nghĩa là bạn **tắt hành vi thoát mặc định**. Handler phải tự đưa process tới chỗ kết thúc, nếu không process sẽ chạy mãi.
- Nhớ vấn đề PID 1 trong container: không có handler thì SIGTERM bị bỏ qua, và `npm start` không chuyển tiếp signal (bài Docker).
- `process.on('exit')` chỉ chạy được code **đồng bộ**. `beforeExit` không được phát khi gọi `process.exit()` hoặc khi bị signal kết thúc. Đừng đặt việc dọn dẹp bất đồng bộ ở đây.
- Trên Windows, SIGTERM gửi từ bên ngoài sẽ kill process ngay. Khi thử trên máy Windows, hãy dùng Ctrl+C (SIGINT).

### Exit code

| Exit code | Nghĩa | Thường gặp khi |
|---|---|---|
| `0` | Thoát bình thường | Shutdown xong, event loop không còn việc |
| `1` | Lỗi chung | Uncaught exception, unhandled rejection, `process.exit(1)` |
| `130` | 128 + 2 (SIGINT) | Ctrl+C khi không có handler |
| `137` | 128 + 9 (SIGKILL) | OOMKilled, hoặc hết grace period mà chưa thoát |
| `143` | 128 + 15 (SIGTERM) | Nhận SIGTERM mà không có handler, hoặc Nest phát lại SIGTERM sau khi chạy xong hook |

- `process.exit(code)` thoát **ngay lập tức**: I/O bất đồng bộ đang chờ bị bỏ, kể cả log và trace còn nằm trong buffer (logger ghi bất đồng bộ, OTel exporter). Chỉ dùng làm đường thoát cưỡng bức khi quá hạn.
- `process.exitCode = 1` chỉ đặt mã thoát. Process thoát khi event loop rỗng, nên log kịp flush. Đây là cách kết thúc bình thường của graceful shutdown.
- Thấy 137 đều đặn mỗi lần deploy: app không xử lý SIGTERM, hoặc drain lâu hơn grace period. Thấy 137 lúc tải cao: nghi OOM (bài Node internals).

### Trình tự graceful shutdown

1. **Nhận SIGTERM**, đặt cờ `shuttingDown`. Nhận signal lần hai thì thoát ngay.
2. **Ngừng nhận traffic mới**: readiness trả 503, chờ vài giây để LB cập nhật (xem phần Kubernetes bên dưới).
3. **`server.close()`**: ngừng nhận kết nối mới; callback chạy khi mọi kết nối đã đóng. Từ Node 19, `close()` đóng luôn các kết nối keep-alive **đang rảnh**.
4. **Xử lý kết nối keep-alive đang bận**: response xong thì kết nối đó lại rảnh và chỉ đóng sau `keepAliveTimeout`, trong lúc đó client vẫn gửi request mới lên nó được. Đặt header `Connection: close` cho response trong lúc tắt để kết nối đóng ngay sau response.
5. **Chờ việc dang dở**: request đang chạy, job BullMQ (`worker.close()` chờ job đang chạy xong), message đang xử lý. Dừng scheduler và các `setInterval`.
6. **Đóng tài nguyên theo thứ tự ngược với lúc mở**: HTTP server → worker của queue → DB pool (`pool.end()`), Redis (`quit()`) → flush logger và tracer (`sdk.shutdown()`).
7. **Thoát** bằng `process.exitCode`. Song song với cả quy trình là một **timeout cứng**: quá hạn thì `server.closeAllConnections()` rồi `process.exit(1)`.

Kết nối dài như WebSocket/SSE không bao giờ tự xong. Phải chủ động đóng (WebSocket close code `1001` "going away") và để client reconnect có jitter sang instance khác (bài Realtime). Job dài hơn grace period sẽ bị dừng giữa chừng rồi chạy lại ở worker khác, nên processor phải idempotent (bài BullMQ).

### Health check: startup, liveness, readiness

| Probe | Câu hỏi | Fail thì | Nên kiểm tra |
|---|---|---|---|
| **startup** | Đã khởi động xong chưa? | Hết `failureThreshold` thì restart. Trong lúc chờ, liveness và readiness chưa chạy | Server đã listen, warm-up xong |
| **liveness** | Process còn hoạt động hay đã treo? | **Restart container** | Chỉ trạng thái nội bộ: trả lời được là đủ. **Không** kiểm tra DB |
| **readiness** | Lúc này có nên nhận traffic không? | Bị gỡ khỏi danh sách endpoint, **không** restart | Đang shutdown không, đang warm-up không, dependency thiết yếu có dùng được không |

- **Không đưa DB vào liveness.** DB chậm một phút là mọi pod cùng fail liveness và bị restart hàng loạt. Restart không chữa được DB, còn dồn thêm kết nối mới vào nó (cascading failure).
- Readiness kiểm tra dependency dùng chung cũng phải cân nhắc: DB chết thì **mọi** pod cùng unready, và client nhận lỗi từ LB thay vì một 503 có nghĩa từ app. Nhiều team chỉ kiểm tra dependency ở readiness khi instance thật sự không làm được gì nếu thiếu nó.
- Health endpoint phải **rẻ và nhanh**: không cần auth, có timeout ngắn cho từng check, không ghi log mỗi lần probe gọi.
- Event loop bị chặn lâu thì probe timeout và liveness fail. Đó là đúng ý đồ: process treo thì nên được restart. Kubernetes không dùng `HEALTHCHECK` của Docker (bài Docker) mà dùng probe khai báo trong manifest.

### Kubernetes: các mốc thời gian phải khớp nhau

Khi pod bị xoá, hai việc xảy ra **song song**: kubelet chạy `preStop` rồi gửi SIGTERM, còn control plane gỡ pod khỏi Endpoints. Pod đang Terminating bị gỡ ngay mà không cần chờ readiness fail, nhưng thay đổi đó phải lan tới kube-proxy, Ingress, LB của cloud, mất vài giây. Trong vài giây ấy traffic mới vẫn có thể tới pod.

```text
t=0s    Pod Terminating ── gỡ khỏi Endpoints (lan dần tới kube-proxy, Ingress...)
        preStop: sleep 5 ── app vẫn phục vụ bình thường
t=5s    SIGTERM ─► app: readiness 503, server.close(), chờ request, đóng DB
t≤30s   app tự thoát (timeout cứng của app: 25s)
t=45s   hết terminationGracePeriodSeconds ─► SIGKILL (exit 137)
```

- `terminationGracePeriodSeconds` (mặc định 30) **tính cả thời gian `preStop`**. Đặt lớn hơn preStop + timeout của app + một khoảng dư.
- Timeout cứng của app phải lớn hơn request bình thường dài nhất, và nhỏ hơn phần grace period còn lại.
- Delay chờ LB có thể đặt ở `preStop` hoặc trong app sau khi nhận SIGTERM. Chọn **một** chỗ, đừng cộng dồn. `preStop` kiểu `exec: sleep` cần image có lệnh `sleep` (distroless không có). Kubernetes từ 1.30 có sẵn action `sleep`, không cần binary.
- `keepAliveTimeout` của Node phải lớn hơn idle timeout của LB (bài Scale và kiến trúc), nếu không vẫn có 502 lẻ tẻ.

### NestJS: enableShutdownHooks và thứ tự hook

Mặc định Nest **không** nghe signal. Phải gọi `app.enableShutdownHooks()` trong `main.ts` thì SIGTERM mới kích hoạt quy trình đóng app. Khi đã bật, Nest chạy theo thứ tự:

1. `onModuleDestroy()`: HTTP server **vẫn đang nhận request**.
2. `beforeApplicationShutdown(signal)`: vẫn đang nhận request. Đây là chỗ đặt delay chờ LB (Terminus làm sẵn việc này với `gracefulShutdownTimeoutMs`).
3. Nest đóng HTTP server (`server.close()`, chờ kết nối đóng), cùng microservice và WebSocket gateway.
4. `onApplicationShutdown(signal)`: không còn request nào. **Đóng DB pool và Redis ở đây.**
5. Nest phát lại chính signal đó cho process (`process.kill(process.pid, signal)`), nên với SIGTERM exit code là 143.

Đóng DB trong `onModuleDestroy` là lỗi hay gặp: request đang chạy hoặc tới trong lúc delay sẽ lỗi vì pool đã đóng. Nest không tự đặt timeout cứng cho cả quy trình, bạn phải tự thêm. Option `forceCloseConnections` của `NestFactory.create` huỷ mọi socket còn mở khi đóng, kể cả socket đang có request, nên chỉ dùng khi chấp nhận được điều đó. Các bản Nest gần đây có thêm `return503OnClosing`: request mới tới trong lúc tắt nhận 503 kèm `Connection: close`.

## Ví dụ

HTTP server thuần với health check và graceful shutdown đầy đủ:

```js
// server.mjs — chạy: node server.mjs
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.env.PORT ?? 3000);
const DRAIN_DELAY_MS = Number(process.env.DRAIN_DELAY_MS ?? 5_000); // chờ LB gỡ instance khỏi danh sách
const SHUTDOWN_TIMEOUT_MS = 25_000; // phải nhỏ hơn terminationGracePeriodSeconds

const db = { // giả lập pg Pool
  query: async () => (await sleep(3_000), { rows: [{ id: 42, title: 'NDA' }] }),
  end: async () => console.log('db pool closed'),
};

let shuttingDown = false;

const server = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.end('ok'); // chỉ cần event loop còn phản hồi
  if (req.url === '/health/ready') {
    res.statusCode = shuttingDown ? 503 : 200;
    return res.end(shuttingDown ? 'shutting down' : 'ready');
  }
  try {
    const { rows } = await db.query('SELECT ...');
    if (shuttingDown) res.setHeader('Connection', 'close'); // bảo client đừng gửi tiếp trên kết nối này
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(rows));
  } catch {
    res.statusCode = 500;
    res.end();
  }
});
server.keepAliveTimeout = 65_000; // lớn hơn idle timeout của LB (bài Scale và kiến trúc)
server.listen(PORT, () => console.log(`pid ${process.pid} listening on :${PORT}`));

async function shutdown(signal) {
  if (shuttingDown) {
    console.error(`${signal} lần 2, thoát ngay`);
    process.exit(1);
  }
  shuttingDown = true; // từ giờ /health/ready trả 503
  console.log(`${signal}: bắt đầu graceful shutdown`);

  setTimeout(() => {
    console.error('shutdown quá hạn, đóng cứng mọi kết nối');
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref(); // unref: timer này không giữ process sống

  await sleep(DRAIN_DELAY_MS); // vẫn phục vụ request tới trễ trong lúc LB cập nhật
  await new Promise((resolve) => server.close(resolve)); // ngừng nhận kết nối, chờ kết nối hiện có đóng
  console.log('http server closed');

  await db.end(); // chỉ đóng DB khi không còn request nào dùng nó
  // await worker.close(); await redis.quit(); await otelSdk.shutdown();
  console.log('shutdown xong');
  process.exitCode = 0; // không gọi process.exit(): để log kịp flush, loop rỗng thì tự thoát
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

Thử: chạy `node server.mjs`, gọi `curl -i localhost:3000/contracts/42` (mất 3 giây) rồi ngay lập tức `kill -TERM <pid>` ở terminal khác (trên Windows thì nhấn Ctrl+C ở cửa sổ server). Request vẫn nhận 200 kèm `Connection: close`, `/health/ready` trả 503 trong lúc drain, rồi log lần lượt in `http server closed`, `db pool closed`, `shutdown xong`, và process thoát với code 0. Nếu bỏ dòng `Connection: close`, `server.close()` phải chờ thêm đúng `keepAliveTimeout` vì curl hoặc LB vẫn giữ kết nối.

NestJS: bật shutdown hook, thêm timeout cứng, đóng pool đúng chỗ. Chuẩn bị: `npm i @nestjs/terminus pg`.

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks(); // thiếu dòng này thì SIGTERM không kích hoạt hook nào
  app.getHttpServer().keepAliveTimeout = 65_000; // lớn hơn idle timeout của LB
  for (const signal of ['SIGTERM', 'SIGINT']) {
    // Nest không có timeout cứng: quá 25s thì thoát cưỡng bức
    process.once(signal, () => setTimeout(() => process.exit(1), 25_000).unref());
  }
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
```

```ts
// src/database/database.module.ts
import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  // timeout để query (kể cả health check) không treo vô hạn
  providers: [{ provide: PG_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL, query_timeout: 10_000 }) }],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown() {
    await this.pool.end(); // chạy SAU khi HTTP server đã đóng: không request nào còn dùng pool
  }
}
```

Health check bằng Terminus, liveness và readiness tách riêng:

```ts
// src/health/health.module.ts — chạy chung app NestJS, đăng ký HealthModule trong AppModule
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { HealthCheck, HealthCheckService, HealthIndicatorService, TerminusModule } from '@nestjs/terminus';
import { Pool } from 'pg';
import { PG_POOL } from '../database/database.module';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  @Get('live')
  @HealthCheck()
  live() {
    return this.health.check([]); // trả lời được là còn sống; không kiểm tra DB
  }

  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      async () => {
        const db = this.indicators.check('database');
        try {
          await this.pool.query('SELECT 1');
          return db.up();
        } catch (err) {
          return db.down({ message: (err as Error).message }); // có check down → 503
        }
      },
    ]);
  }
}

@Module({
  // Hoãn 5s trong beforeApplicationShutdown cho LB kịp gỡ pod. Đã dùng preStop sleep thì bỏ option này.
  imports: [TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 5_000 })],
  controllers: [HealthController],
})
export class HealthModule {}
```

Trên Kubernetes, pod Terminating đã bị gỡ khỏi Endpoints nên readiness không cần tự fail. Nếu LB của bạn tự health check (ALB target group, upstream check của Nginx), thêm một provider giữ cờ `isShuttingDown`, bật cờ trong `beforeApplicationShutdown`, và cho `/health/ready` trả 503 khi cờ bật.

Deployment Kubernetes với probe và các mốc thời gian khớp nhau:

```yaml
# deployment.yaml (trích phần liên quan)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: contract-api
spec:
  replicas: 3
  strategy:
    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } # pod mới ready rồi mới tắt pod cũ
  template:
    spec:
      terminationGracePeriodSeconds: 45 # > preStop (5) + timeout cứng của app (25) + dư
      containers:
        - name: api
          image: registry.example.com/contract-api:1.4.0
          ports: [{ containerPort: 3000 }]
          env:
            - { name: DRAIN_DELAY_MS, value: "0" } # đã có preStop sleep, app không delay thêm
          lifecycle:
            preStop:
              sleep: { seconds: 5 } # K8s 1.30+; bản cũ: exec: { command: ["sleep", "5"] }
          startupProbe: # cho phép tối đa 30 × 2s = 60s để khởi động
            { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 2, failureThreshold: 30 }
          livenessProbe:
            { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 }
          readinessProbe:
            { httpGet: { path: /health/ready, port: 3000 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 }
```

## Lỗi thường gặp

- **`process.exit(0)` ngay trong handler SIGTERM.** Request đang chạy bị cắt, mấy dòng log cuối bị mất. Có handler mà như không.
- **Không có timeout cứng.** Một kết nối keep-alive, một `setInterval` quên clear hay một pool chưa đóng làm process treo tới khi bị SIGKILL, và mỗi lần deploy chậm thêm 30 giây.
- **Đóng DB trước khi HTTP server drain xong**, hoặc đóng trong `onModuleDestroy` của Nest. Những request cuối cùng nhận lỗi 500.
- **Liveness kiểm tra DB, Redis hay API ngoài.** Dependency chập chờn là cả fleet bị restart dây chuyền.
- **Quên `app.enableShutdownHooks()`.** Mọi `onApplicationShutdown` bạn viết không bao giờ chạy khi nhận signal.
- **Không có delay trước khi đóng server.** Mỗi lần rolling deploy có vài chục lỗi 502 hoặc connection refused, vì Ingress vẫn gửi tới pod đã ngừng nhận kết nối.
- **Nhiều thư viện cùng đăng ký handler SIGTERM và cái nào cũng tự gọi `process.exit()`.** Handler chạy trước cắt ngang các handler sau. Gom về một chỗ điều phối shutdown duy nhất.

## Câu hỏi phỏng vấn

**1. Mô tả graceful shutdown của một API Node chạy trên Kubernetes.**

> Gợi ý: K8s gỡ pod khỏi Endpoints và (sau `preStop`) gửi SIGTERM, hai việc song song. App: đặt cờ shutting down, readiness trả 503, chờ vài giây để Ingress/kube-proxy cập nhật (hoặc dùng preStop sleep), `server.close()` để ngừng nhận kết nối, đặt `Connection: close` cho response để kết nối keep-alive đóng, chờ request và job đang chạy, đóng worker của queue, DB pool, Redis, flush log và trace, rồi thoát bằng `exitCode = 0`. Có timeout cứng nhỏ hơn `terminationGracePeriodSeconds`, quá hạn thì `closeAllConnections()` và `exit(1)`.

**2. Liveness, readiness và startup probe khác nhau thế nào? Có nên kiểm tra DB trong liveness không?**

> Gợi ý: Liveness fail thì restart container, dùng để phát hiện process treo. Readiness fail thì chỉ ngừng nhận traffic, dùng khi đang warm-up, đang tắt hoặc tạm thời không phục vụ được. Startup probe hoãn liveness/readiness cho app khởi động chậm. Không kiểm tra DB trong liveness: DB lỗi thì restart pod không giúp gì, còn gây restart dây chuyền và dồn kết nối vào DB. Nếu cần kiểm tra dependency thì đặt ở readiness, và cân nhắc chuyện mọi pod cùng unready một lúc.

**3. Đã có graceful shutdown mà mỗi lần deploy vẫn có vài lỗi 502. Vì sao?**

> Gợi ý: (1) Việc gỡ endpoint lan tới Ingress/LB chậm hơn SIGTERM, app đóng server quá sớm: thêm preStop sleep hoặc delay. (2) Kết nối keep-alive: LB gửi request vào kết nối app vừa đóng; cần `keepAliveTimeout` lớn hơn idle timeout của LB và `Connection: close` khi tắt. (3) App không nhận được SIGTERM (npm start, shell form, PID 1). (4) Grace period ngắn hơn request dài nhất. (5) `maxUnavailable` cho phép tắt pod cũ trước khi pod mới ready.

**4. Exit code 137 và 143 nghĩa là gì? Khi nào dùng `process.exit()`, khi nào dùng `process.exitCode`?**

> Gợi ý: 128 + số hiệu signal: 137 là SIGKILL (OOMKilled hoặc hết grace period), 143 là SIGTERM không được xử lý (hoặc Nest phát lại signal sau khi chạy hook). `process.exit()` thoát ngay, bỏ I/O đang chờ, chỉ dùng cho đường thoát cưỡng bức. `process.exitCode` để process tự thoát khi loop rỗng, log và trace kịp flush.

**5. Trong NestJS, bạn đóng connection pool ở hook nào? Vì sao?**

> Gợi ý: Bật `app.enableShutdownHooks()`. Thứ tự: `onModuleDestroy` → `beforeApplicationShutdown` → đóng HTTP server → `onApplicationShutdown`. Đóng pool trong `onApplicationShutdown` vì lúc đó không còn request nào. Delay chờ LB đặt ở `beforeApplicationShutdown` (hoặc `gracefulShutdownTimeoutMs` của Terminus). Tự thêm timeout cứng vì Nest không có sẵn.

## Bài tập

1. Chạy `server.mjs`, bắn tải bằng `npx autocannon -c 20 -d 20 http://localhost:3000/contracts/42` rồi gửi SIGTERM giữa chừng. Đếm số lỗi. Bỏ dòng `Connection: close` và đặt `DRAIN_DELAY_MS=0`, chạy lại và so sánh.
2. Thêm Redis (`ioredis`) và một BullMQ worker vào `server.mjs`, đóng chúng đúng thứ tự. Viết test bằng `node:test`: spawn server (bài child_process và cluster), gửi request chậm, gửi SIGTERM, kiểm tra request vẫn thành công và exit code là 0.
3. Trong project NestJS của bạn: bật `enableShutdownHooks`, cài Terminus với `/health/live` và `/health/ready`, đóng pool ở `onApplicationShutdown`, và thêm timeout cứng 25 giây.
4. Nếu có kind hoặc minikube: deploy 3 replica, chạy tải liên tục rồi `kubectl rollout restart deployment/contract-api`. So sánh số lỗi khi có và không có `preStop`.

## Đọc thêm

- [Node.js: Signal events](https://nodejs.org/api/process.html#signal-events)
- [Node.js: Exit codes](https://nodejs.org/api/process.html#exit-codes)
- [Node.js: server.close(), closeIdleConnections(), closeAllConnections()](https://nodejs.org/api/http.html#serverclosecallback)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [NestJS: Health checks (Terminus)](https://docs.nestjs.com/recipes/terminus)
- [Kubernetes: Configure liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes: Pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination)
- [Kubernetes: Container lifecycle hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)
