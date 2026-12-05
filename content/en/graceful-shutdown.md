## Goals

- Understand the lifecycle of a Node process in production: startup, ready, serving, receiving a signal, draining, exiting.
- Write a correct graceful shutdown: stop taking traffic, handle keep-alive connections, wait for in-flight requests, close DB and queue connections in order, with a hard timeout.
- Read exit codes (0, 1, 137, 143) and know when to call `process.exit()`.
- Use NestJS `enableShutdownHooks` and lifecycle hooks in the right order.
- Distinguish startup, liveness and readiness probes, implement them with `@nestjs/terminus`, and configure `terminationGracePeriodSeconds` and `preStop` on Kubernetes.

## Concepts

Every deploy, scale-down or node drain shuts your process down. Shut it down "roughly" and in-flight requests are cut off, jobs are abandoned midway, and users see 502s. Graceful shutdown turns stopping into an orderly procedure, so you can deploy in the middle of the working day without anyone noticing.

### Lifecycle and signals

A production process goes through these steps: startup (load config, connect to the DB, warm up) → listen → ready → serve → receive a signal → drain → close resources → exit. Signals are how the OS and the orchestrator tell the process it's time to stop:

| Signal | Sent by | Node's default | What to do |
|---|---|---|---|
| `SIGTERM` | Kubernetes, `docker stop`, systemd, PM2 | Exit immediately | Graceful shutdown |
| `SIGINT` | Ctrl+C | Exit immediately | Graceful shutdown (in development) |
| `SIGKILL` | K8s when the grace period ends, the OOM killer | Cannot be caught | Nothing you can do, only avoid letting it happen |
| `SIGHUP` | The terminal was closed | Exit | Up to the app, e.g. reload config |

- Attaching a listener for `SIGTERM`/`SIGINT` means you **turn off the default exit behavior**. The handler must bring the process to an end itself, or the process will run forever.
- Remember the PID 1 problem in containers: without a handler SIGTERM is ignored, and `npm start` doesn't forward signals (Docker lesson).
- `process.on('exit')` can only run **synchronous** code. `beforeExit` is not emitted when `process.exit()` is called or when a signal ends the process. Don't put asynchronous cleanup there.
- On Windows, a SIGTERM sent from outside kills the process immediately. When testing on a Windows machine, use Ctrl+C (SIGINT).

### Exit codes

| Exit code | Meaning | Typically when |
|---|---|---|
| `0` | Normal exit | Shutdown finished, nothing left on the event loop |
| `1` | General error | Uncaught exception, unhandled rejection, `process.exit(1)` |
| `130` | 128 + 2 (SIGINT) | Ctrl+C with no handler |
| `137` | 128 + 9 (SIGKILL) | OOMKilled, or the grace period ran out before exiting |
| `143` | 128 + 15 (SIGTERM) | SIGTERM received with no handler, or Nest re-raising SIGTERM after running its hooks |

- `process.exit(code)` exits **immediately**: pending asynchronous I/O is dropped, including logs and traces still sitting in buffers (asynchronous loggers, OTel exporters). Use it only as the forced exit path when time runs out.
- `process.exitCode = 1` only sets the exit code. The process exits when the event loop is empty, so logs get flushed. This is the normal way to end a graceful shutdown.
- Seeing 137 on every deploy: the app doesn't handle SIGTERM, or draining takes longer than the grace period. Seeing 137 under high load: suspect OOM (Node internals lesson).

### The graceful shutdown sequence

1. **Receive SIGTERM**, set a `shuttingDown` flag. On a second signal, exit immediately.
2. **Stop taking new traffic**: readiness returns 503, wait a few seconds for the load balancer to update (see the Kubernetes section below).
3. **`server.close()`**: stop accepting new connections; the callback runs once all connections are closed. Since Node 19, `close()` also closes keep-alive connections that are **idle**.
4. **Handle busy keep-alive connections**: once the response is done, that connection becomes idle again and only closes after `keepAliveTimeout`, during which the client can still send new requests on it. Set a `Connection: close` header on responses during shutdown so the connection closes right after the response.
5. **Wait for unfinished work**: in-flight requests, BullMQ jobs (`worker.close()` waits for running jobs to finish), messages being processed. Stop schedulers and `setInterval`s.
6. **Close resources in reverse order of opening**: HTTP server → queue workers → DB pool (`pool.end()`), Redis (`quit()`) → flush the logger and tracer (`sdk.shutdown()`).
7. **Exit** via `process.exitCode`. Running in parallel with the whole procedure is a **hard timeout**: when it fires, `server.closeAllConnections()` and then `process.exit(1)`.

Long-lived connections like WebSocket/SSE never finish on their own. You must close them actively (WebSocket close code `1001` "going away") and let clients reconnect with jitter to another instance (Realtime lesson). Jobs longer than the grace period get stopped midway and rerun on another worker, so processors must be idempotent (BullMQ lesson).

### Health checks: startup, liveness, readiness

| Probe | Question | On failure | What to check |
|---|---|---|---|
| **startup** | Has it finished starting? | Restart after `failureThreshold`. While waiting, liveness and readiness don't run | The server is listening, warm-up is done |
| **liveness** | Is the process working, or hung? | **Restart the container** | Internal state only: being able to answer is enough. **Don't** check the DB |
| **readiness** | Should it take traffic right now? | Removed from the endpoint list, **no** restart | Shutting down? Warming up? Are essential dependencies usable? |

- **Don't put the DB in liveness.** If the DB is slow for a minute, every pod fails liveness and gets restarted at once. Restarting doesn't fix the DB, and it piles fresh connections onto it (cascading failure).
- Checking shared dependencies in readiness also needs thought: if the DB dies, **every** pod goes unready together, and clients get errors from the load balancer instead of a meaningful 503 from the app. Many teams check a dependency in readiness only when the instance truly can't do anything without it.
- Health endpoints must be **cheap and fast**: no auth, a short timeout per check, and no logging on every probe call.
- If the event loop is blocked for long, the probe times out and liveness fails. That's intended: a hung process should be restarted. Kubernetes doesn't use Docker's `HEALTHCHECK` (Docker lesson) but the probes declared in the manifest.

### Kubernetes: the timings must line up

When a pod is deleted, two things happen **in parallel**: the kubelet runs `preStop` and then sends SIGTERM, while the control plane removes the pod from Endpoints. A Terminating pod is removed right away without waiting for readiness to fail, but that change has to propagate to kube-proxy, the Ingress and the cloud load balancer, which takes a few seconds. During those seconds new traffic can still reach the pod.

```text
t=0s    Pod Terminating ── removed from Endpoints (propagates to kube-proxy, Ingress...)
        preStop: sleep 5 ── the app keeps serving normally
t=5s    SIGTERM ─► app: readiness 503, server.close(), wait for requests, close DB
t≤30s   the app exits on its own (app hard timeout: 25s)
t=45s   terminationGracePeriodSeconds runs out ─► SIGKILL (exit 137)
```

- `terminationGracePeriodSeconds` (default 30) **includes the `preStop` time**. Set it larger than preStop + the app's timeout + some margin.
- The app's hard timeout must be longer than the longest normal request, and shorter than the remaining grace period.
- The delay for the load balancer can live in `preStop` or in the app after it receives SIGTERM. Pick **one** place, don't stack them. An `exec: sleep` `preStop` needs a `sleep` command in the image (distroless has none). Kubernetes 1.30+ has a built-in `sleep` action that needs no binary.
- Node's `keepAliveTimeout` must be larger than the load balancer's idle timeout (Scaling and system architecture lesson), or you still get sporadic 502s.

### NestJS: enableShutdownHooks and hook order

By default Nest does **not** listen for signals. You must call `app.enableShutdownHooks()` in `main.ts` for SIGTERM to trigger the app's shutdown procedure. Once enabled, Nest runs in this order:

1. `onModuleDestroy()`: the HTTP server is **still accepting requests**.
2. `beforeApplicationShutdown(signal)`: still accepting requests. This is where the load balancer delay goes (Terminus does this for you with `gracefulShutdownTimeoutMs`).
3. Nest closes the HTTP server (`server.close()`, waiting for connections to close), along with microservices and WebSocket gateways.
4. `onApplicationShutdown(signal)`: no requests remain. **Close the DB pool and Redis here.**
5. Nest re-raises the same signal on the process (`process.kill(process.pid, signal)`), so for SIGTERM the exit code is 143.

Closing the DB in `onModuleDestroy` is a common mistake: requests still running, or arriving during the delay, fail because the pool is closed. Nest doesn't put a hard timeout on the whole procedure, so you have to add one yourself. The `forceCloseConnections` option of `NestFactory.create` destroys every open socket on close, including sockets with a request in progress, so use it only if that's acceptable. Recent Nest versions also have `return503OnClosing`: new requests arriving during shutdown get a 503 with `Connection: close`.

## Examples

A plain HTTP server with health checks and a complete graceful shutdown:

```js
// server.mjs — run: node server.mjs
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.env.PORT ?? 3000);
const DRAIN_DELAY_MS = Number(process.env.DRAIN_DELAY_MS ?? 5_000); // wait for the LB to drop this instance
const SHUTDOWN_TIMEOUT_MS = 25_000; // must be less than terminationGracePeriodSeconds

const db = { // a fake pg Pool
  query: async () => (await sleep(3_000), { rows: [{ id: 42, title: 'NDA' }] }),
  end: async () => console.log('db pool closed'),
};

let shuttingDown = false;

const server = http.createServer(async (req, res) => {
  if (req.url === '/health/live') return res.end('ok'); // only needs the event loop to respond
  if (req.url === '/health/ready') {
    res.statusCode = shuttingDown ? 503 : 200;
    return res.end(shuttingDown ? 'shutting down' : 'ready');
  }
  try {
    const { rows } = await db.query('SELECT ...');
    if (shuttingDown) res.setHeader('Connection', 'close'); // tell the client not to reuse this connection
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(rows));
  } catch {
    res.statusCode = 500;
    res.end();
  }
});
server.keepAliveTimeout = 65_000; // larger than the LB idle timeout (Scaling and system architecture lesson)
server.listen(PORT, () => console.log(`pid ${process.pid} listening on :${PORT}`));

async function shutdown(signal) {
  if (shuttingDown) {
    console.error(`second ${signal}, exiting now`);
    process.exit(1);
  }
  shuttingDown = true; // from now on /health/ready returns 503
  console.log(`${signal}: starting graceful shutdown`);

  setTimeout(() => {
    console.error('shutdown timed out, force-closing all connections');
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref(); // unref: this timer doesn't keep the process alive

  await sleep(DRAIN_DELAY_MS); // keep serving late requests while the LB updates
  await new Promise((resolve) => server.close(resolve)); // stop accepting connections, wait for existing ones to close
  console.log('http server closed');

  await db.end(); // close the DB only when no request is using it
  // await worker.close(); await redis.quit(); await otelSdk.shutdown();
  console.log('shutdown complete');
  process.exitCode = 0; // no process.exit(): let logs flush, the process exits once the loop is empty
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

Try it: run `node server.mjs`, call `curl -i localhost:3000/contracts/42` (takes 3 seconds) and immediately `kill -TERM <pid>` from another terminal (on Windows, press Ctrl+C in the server window). The request still gets a 200 with `Connection: close`, `/health/ready` returns 503 while draining, then the log prints `http server closed`, `db pool closed`, `shutdown complete` in turn, and the process exits with code 0. If you remove the `Connection: close` line, `server.close()` has to wait an extra `keepAliveTimeout`, because curl or the load balancer still holds the connection.

NestJS: enable shutdown hooks, add a hard timeout, close the pool in the right place. Setup: `npm i @nestjs/terminus pg`.

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks(); // without this line SIGTERM triggers no hooks at all
  app.getHttpServer().keepAliveTimeout = 65_000; // larger than the LB idle timeout
  for (const signal of ['SIGTERM', 'SIGINT']) {
    // Nest has no hard timeout: force an exit after 25s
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
  // a timeout so queries (health checks included) can't hang forever
  providers: [{ provide: PG_POOL, useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL, query_timeout: 10_000 }) }],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown() {
    await this.pool.end(); // runs AFTER the HTTP server has closed: no request is using the pool
  }
}
```

Health checks with Terminus, with liveness and readiness kept separate:

```ts
// src/health/health.module.ts — part of the NestJS app, register HealthModule in AppModule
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
    return this.health.check([]); // able to answer means alive; no DB check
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
          return db.down({ message: (err as Error).message }); // any check down → 503
        }
      },
    ]);
  }
}

@Module({
  // Wait 5s in beforeApplicationShutdown so the LB can drop the pod. Remove this if you use a preStop sleep.
  imports: [TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 5_000 })],
  controllers: [HealthController],
})
export class HealthModule {}
```

On Kubernetes, a Terminating pod has already been removed from Endpoints, so readiness doesn't need to fail on its own. If your load balancer runs its own health checks (an ALB target group, Nginx upstream checks), add a provider holding an `isShuttingDown` flag, set the flag in `beforeApplicationShutdown`, and have `/health/ready` return 503 while it's set.

A Kubernetes Deployment with probes and timings that line up:

```yaml
# deployment.yaml (relevant excerpt)
apiVersion: apps/v1
kind: Deployment
metadata:
  name: contract-api
spec:
  replicas: 3
  strategy:
    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } # new pod ready before an old one is stopped
  template:
    spec:
      terminationGracePeriodSeconds: 45 # > preStop (5) + app hard timeout (25) + margin
      containers:
        - name: api
          image: registry.example.com/contract-api:1.4.0
          ports: [{ containerPort: 3000 }]
          env:
            - { name: DRAIN_DELAY_MS, value: "0" } # preStop already sleeps, no extra app delay
          lifecycle:
            preStop:
              sleep: { seconds: 5 } # K8s 1.30+; older versions: exec: { command: ["sleep", "5"] }
          startupProbe: # allows up to 30 × 2s = 60s to start
            { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 2, failureThreshold: 30 }
          livenessProbe:
            { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 }
          readinessProbe:
            { httpGet: { path: /health/ready, port: 3000 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 }
```

## Common mistakes

- **`process.exit(0)` right inside the SIGTERM handler.** In-flight requests are cut off and the last log lines are lost. Having a handler is then as good as none.
- **No hard timeout.** One keep-alive connection, one forgotten `setInterval` or one unclosed pool keeps the process hanging until SIGKILL, and every deploy gets 30 seconds slower.
- **Closing the DB before the HTTP server has drained**, or closing it in Nest's `onModuleDestroy`. The last requests get 500 errors.
- **Liveness checking the DB, Redis or external APIs.** A flaky dependency triggers a chain of restarts across the whole fleet.
- **Forgetting `app.enableShutdownHooks()`.** None of the `onApplicationShutdown` hooks you wrote ever run on a signal.
- **No delay before closing the server.** Every rolling deploy produces dozens of 502s or connection refused errors, because the Ingress is still sending to a pod that has stopped accepting connections.
- **Several libraries each registering a SIGTERM handler that calls `process.exit()`.** Whichever runs first cuts off the others. Route everything through a single shutdown coordinator.

## Interview questions

**1. Describe graceful shutdown for a Node API running on Kubernetes.**

> Hint: K8s removes the pod from Endpoints and (after `preStop`) sends SIGTERM, both in parallel. The app: sets a shutting-down flag, readiness returns 503, waits a few seconds for Ingress/kube-proxy to update (or uses a preStop sleep), calls `server.close()` to stop accepting connections, sets `Connection: close` on responses so keep-alive connections close, waits for in-flight requests and jobs, closes queue workers, the DB pool and Redis, flushes logs and traces, then exits via `exitCode = 0`. A hard timeout shorter than `terminationGracePeriodSeconds` calls `closeAllConnections()` and `exit(1)` when it fires.

**2. How do liveness, readiness and startup probes differ? Should liveness check the DB?**

> Hint: A failing liveness probe restarts the container; it's for detecting a hung process. A failing readiness probe only stops traffic; it's for warming up, shutting down or being temporarily unable to serve. A startup probe holds off liveness/readiness for slow-starting apps. Don't check the DB in liveness: when the DB fails, restarting pods doesn't help, causes cascading restarts and piles connections onto the DB. If you must check dependencies, do it in readiness, and consider that every pod may go unready at the same time.

**3. You have graceful shutdown, yet every deploy still produces a few 502s. Why?**

> Hint: (1) Endpoint removal reaches the Ingress/LB later than SIGTERM, and the app closes the server too early: add a preStop sleep or a delay. (2) Keep-alive connections: the LB sends a request on a connection the app just closed; you need `keepAliveTimeout` larger than the LB idle timeout and `Connection: close` during shutdown. (3) The app never receives SIGTERM (npm start, shell form, PID 1). (4) The grace period is shorter than the longest request. (5) `maxUnavailable` allows old pods to stop before new ones are ready.

**4. What do exit codes 137 and 143 mean? When do you use `process.exit()`, and when `process.exitCode`?**

> Hint: 128 + the signal number: 137 is SIGKILL (OOMKilled or the grace period ran out), 143 is an unhandled SIGTERM (or Nest re-raising the signal after its hooks). `process.exit()` exits immediately and drops pending I/O, so use it only for the forced exit path. `process.exitCode` lets the process exit by itself once the loop is empty, so logs and traces get flushed.

**5. In NestJS, which hook do you close the connection pool in? Why?**

> Hint: Enable `app.enableShutdownHooks()`. The order is `onModuleDestroy` → `beforeApplicationShutdown` → closing the HTTP server → `onApplicationShutdown`. Close the pool in `onApplicationShutdown`, because no requests remain at that point. Put the load balancer delay in `beforeApplicationShutdown` (or Terminus's `gracefulShutdownTimeoutMs`). Add your own hard timeout, since Nest doesn't provide one.

## Exercises

1. Run `server.mjs`, load it with `npx autocannon -c 20 -d 20 http://localhost:3000/contracts/42`, and send SIGTERM midway. Count the errors. Remove the `Connection: close` line and set `DRAIN_DELAY_MS=0`, run again and compare.
2. Add Redis (`ioredis`) and a BullMQ worker to `server.mjs`, and close them in the right order. Write a test with `node:test`: spawn the server (child_process and cluster lesson), send a slow request, send SIGTERM, and check that the request still succeeds and the exit code is 0.
3. In your NestJS project: enable `enableShutdownHooks`, set up Terminus with `/health/live` and `/health/ready`, close the pool in `onApplicationShutdown`, and add a 25-second hard timeout.
4. If you have kind or minikube: deploy 3 replicas, run continuous load, then `kubectl rollout restart deployment/contract-api`. Compare the error counts with and without `preStop`.

## Further reading

- [Node.js: Signal events](https://nodejs.org/api/process.html#signal-events)
- [Node.js: Exit codes](https://nodejs.org/api/process.html#exit-codes)
- [Node.js: server.close(), closeIdleConnections(), closeAllConnections()](https://nodejs.org/api/http.html#serverclosecallback)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [NestJS: Health checks (Terminus)](https://docs.nestjs.com/recipes/terminus)
- [Kubernetes: Configure liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes: Pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination)
- [Kubernetes: Container lifecycle hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)
