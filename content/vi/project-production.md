## Mục tiêu

Bài cuối cùng: đưa một hệ thống NestJS từ máy dev lên production và vận hành được nó. Ta lấy hình dạng của project Hệ thống thông báo và email: một codebase có hai entrypoint, `src/main.ts` (HTTP API) và `src/worker.ts` (BullMQ worker), dùng Prisma + PostgreSQL và Redis. Các project khác (thanh toán, chatbot) đi theo đúng quy trình này.

Những gì ta dựng:

- Config được validate lúc khởi động, secret không bao giờ nằm trong image hay repo.
- Health check `live`/`ready` bằng `@nestjs/terminus` và graceful shutdown không rơi request.
- Log JSON có cấu trúc với pino, tracing với OpenTelemetry, metrics Prometheus và alert.
- Dockerfile multi-stage cho ra một image dùng cho `api`, `worker` và `migrate`; `docker compose` chạy cả hệ thống trên máy.
- Pipeline GitHub Actions: lint, test với service container, build, push image, chạy migration rồi deploy.
- Checklist sẵn sàng production.

Lý thuyết đã có ở các bài Docker hoá ứng dụng Node.js, CI/CD với GitHub Actions, Logging, metrics và tracing, Vòng đời process, graceful shutdown, health check. Bài này tập trung lắp chúng lại với nhau và chỉ ra chỗ hay sai khi ghép.

## Kiến trúc

```text
GitHub ──PR/push──► Actions: lint → test (Postgres + Redis) → build image → push GHCR (tag = commit SHA)
                                                              └─► deploy (environment: production, cần duyệt)
                                                                    1. Job migrate (prisma migrate deploy)
                                                                    2. Rolling update api + worker

Production (Kubernetes):
  Load balancer ──► api × N  ──► PostgreSQL, Redis
                     /health/live  /health/ready  /metrics
                    worker × M ──► Redis (BullMQ), PostgreSQL
  stdout (JSON) ──► Loki / CloudWatch       OTLP ──► OTel Collector ──► Tempo / Jaeger
  Prometheus ◄── /metrics ──► Alertmanager ──► Slack / PagerDuty
```

| Process | Lệnh | Scale | Probe |
|---|---|---|---|
| `api` | `node --require ./dist/instrumentation.js dist/main.js` | Theo CPU/RPS | startup, liveness, readiness (HTTP) |
| `worker` | `node --require ./dist/instrumentation.js dist/worker.js` | Theo độ sâu queue | Không có HTTP; theo dõi bằng metric queue |
| `migrate` | `npx prisma migrate deploy` | Chạy một lần mỗi lần deploy | Job thành công hoặc fail |

Quyết định thiết kế và trade-off:

- **Một image, nhiều process type.** Build một lần, cùng image đi qua staging và production; chỉ config khác nhau. Image `migrate` là một target riêng vì cần Prisma CLI (devDependency) mà runtime không cần.
- **Migration là một bước riêng trước rollout**, không chạy trong `main.ts` lúc khởi động: 10 replica cùng start sẽ tranh nhau migrate, và một migration lỗi làm crash-loop cả cụm. Migration phải tương thích ngược (expand/contract, bài CI/CD với GitHub Actions).
- **Liveness không kiểm tra DB.** DB chập chờn mà liveness fail thì Kubernetes restart mọi pod, sự cố nhỏ thành sập toàn bộ. DB thuộc về readiness: pod tạm rút khỏi load balancer, không bị restart.
- **Log ra stdout, không ghi file.** Nền tảng thu gom; app không quản lý rotate.
- **Deploy kiểu Continuous Delivery**: tự động tới bước cần người duyệt, rollback bằng cách deploy lại SHA cũ.

## Triển khai

### Bước 1: Config và secret

```ts
// src/config/env.ts
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});
export type Env = z.infer<typeof EnvSchema>;

// Thiếu hoặc sai biến → app chết NGAY lúc khởi động (pod không bao giờ ready), không phải lúc chạm tới code dùng nó
export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid env: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}
```

Đăng ký bằng `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })` (bài Cấu hình với ConfigModule và validate biến môi trường). File `.env` chỉ dùng khi dev. Ở production, secret nằm trong secret manager (AWS Secrets Manager, Vault...), được đồng bộ thành Kubernetes Secret và inject vào container dưới dạng biến môi trường.

### Bước 2: Health check và graceful shutdown

```ts
// src/health/health.controller.ts
import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService, PrismaHealthIndicator } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';
import { RedisHealthIndicator } from './redis.health';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prismaHealth: PrismaHealthIndicator,
    private readonly redisHealth: RedisHealthIndicator,
    private readonly prisma: PrismaService,
  ) {}

  // Liveness: process còn phản hồi không. KHÔNG kiểm tra phụ thuộc bên ngoài.
  @Get('live')
  @HealthCheck()
  live() {
    return this.health.check([]);
  }

  // Readiness: có nên nhận traffic không. Phụ thuộc chết → rút khỏi load balancer, không restart.
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.prismaHealth.pingCheck('database', this.prisma),
      () => this.redisHealth.isHealthy('redis'),
    ]);
  }
}
```

```ts
// src/health/redis.health.ts
import { Inject, Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import type Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';

@Injectable()
export class RedisHealthIndicator {
  constructor(private readonly indicators: HealthIndicatorService, @Inject(REDIS) private readonly redis: Redis) {}

  async isHealthy(key: string) {
    const indicator = this.indicators.check(key);
    try {
      await this.redis.ping();
      return indicator.up();
    } catch (err) {
      return indicator.down({ message: (err as Error).message });
    }
  }
}
```

```ts
// src/health/health.module.ts
import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health.controller';
import { RedisHealthIndicator } from './redis.health';

@Module({
  // Nhận SIGTERM → health check trả 503 "shutting_down" trong 10s, LB kịp rút pod, rồi Nest mới đóng server
  imports: [TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 10_000 })],
  controllers: [HealthController],
  providers: [RedisHealthIndicator],
})
export class HealthModule {}
```

Thứ tự Nest chạy khi `app.close()` (kích hoạt bởi SIGTERM nhờ `enableShutdownHooks()`): `onModuleDestroy` → `beforeApplicationShutdown` (Terminus chờ ở đây) → đóng HTTP server, chờ request đang chạy → `onApplicationShutdown`. Vì vậy **đóng kết nối DB trong `onApplicationShutdown`**, không phải `onModuleDestroy`, nếu không request còn đang chạy sẽ mất DB trước khi xong:

```ts
// src/prisma/prisma.service.ts
import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  async onModuleInit() {
    await this.$connect(); // DB sai cấu hình → fail lúc khởi động, không phải ở request đầu tiên
  }

  async onApplicationShutdown() {
    await this.$disconnect(); // chạy SAU khi HTTP server đã đóng và request cuối đã xong
  }
}
```

Worker chạy bằng `NestFactory.createApplicationContext(WorkerModule)` + `enableShutdownHooks()`. Khi nhận SIGTERM, `worker.close()` của BullMQ ngừng lấy job mới và chờ job đang chạy xong, nên grace period của worker phải dài hơn job dài nhất (bài Queue, cron job và event nội bộ).

### Bước 3: Logging có cấu trúc

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true }); // giữ log khởi động tới khi pino sẵn sàng
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks(); // SIGTERM/SIGINT → lifecycle hooks ở bước 2
  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000; // > idle timeout của load balancer (ALB mặc định 60s), tránh 502 lẻ tẻ
  server.headersTimeout = 66_000;
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}
bootstrap();
```

```ts
// src/app.module.ts (trích phần logging)
LoggerModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    pinoHttp: {
      level: config.get('LOG_LEVEL'),
      genReqId: (req, res) => {
        const id = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      redact: ['req.headers.authorization', 'req.headers.cookie', '*.password'],
      autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false }, // probe mỗi 5s = rác log
    },
  }),
}),
```

Khi dev, xem log dễ đọc bằng `npm run start:dev | npx pino-pretty`. Instrumentation pino của OpenTelemetry (bước 4) tự thêm `trace_id` và `span_id` vào mỗi dòng log, nhờ vậy từ một trace có thể tìm ra đúng log của request đó.

### Bước 4: Tracing và metrics

```ts
// src/instrumentation.ts — nạp TRƯỚC mọi module khác bằng `node --require`
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

// Tên service và endpoint đọc từ env: OTEL_SERVICE_NAME, OTEL_EXPORTER_OTLP_ENDPOINT.
// Test đặt OTEL_SDK_DISABLED=true để tắt hẳn.
export const otelSdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
});
otelSdk.start();
```

Nest build ra CommonJS nên dùng `--require`; app ESM thì dùng `--import` kèm hook như bài Logging, metrics và tracing. Để không mất các span cuối khi tắt, gọi `await otelSdk.shutdown()` trong `onApplicationShutdown` của `AppModule`: `import { otelSdk } from './instrumentation'` trả về đúng instance đã được `--require`, vì Node cache module theo đường dẫn.

```ts
// src/observability/metrics.ts
import { collectDefaultMetrics, Histogram, register } from '@prometheus-io/client';
import type { NextFunction, Request, Response } from 'express';

collectDefaultMetrics(); // CPU, heap, GC, nodejs_eventloop_lag_p99_seconds...

const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});

// Đăng ký bằng app.use(metricsMiddleware). route = pattern '/orders/:id', không phải URL thật (cardinality)
export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  const end = httpDuration.startTimer();
  res.on('finish', () => end({ method: req.method, route: req.route?.path ?? 'unmatched', status: res.statusCode }));
  next();
}

export const metricsText = () => register.metrics(); // trả ở GET /metrics, chặn route này ở ingress public
```

Worker không có HTTP server nên metric quan trọng nhất của nó, `queue_oldest_waiting_seconds` (tuổi job cũ nhất đang chờ), được API expose qua một Gauge có `collect()` async đọc từ BullMQ.

### Bước 5: Dockerfile

Giải thích từng kỹ thuật (layer cache, non-root, tini, PID 1) có ở bài Docker hoá ứng dụng Node.js. Điểm mới ở đây là các target cho từng process type:

```dockerfile
# Dockerfile: một codebase → target runtime (api + worker) và target migrate
FROM node:22-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends tini openssl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS build
COPY . .
RUN npx prisma generate && npm run build

# Migration chạy như một job riêng; cần Prisma CLI (devDependency) và thư mục prisma/
FROM build AS migrate
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

FROM build AS prod-deps
RUN npm prune --omit=dev

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./
USER node
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--require", "./dist/instrumentation.js", "dist/main.js"]
```

### Bước 6: Chạy cả hệ thống bằng Docker Compose

```yaml
# docker-compose.yml: giống production nhất có thể trên một máy
x-app-env: &app-env
  NODE_ENV: production
  DATABASE_URL: postgres://app:app@postgres:5432/app
  REDIS_URL: redis://redis:6379
  OTEL_EXPORTER_OTLP_ENDPOINT: http://jaeger:4318

services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: app }
    healthcheck: { test: ['CMD-SHELL', 'pg_isready -U app'], interval: 5s, retries: 10 }
  redis:
    image: redis:7-alpine
    healthcheck: { test: ['CMD', 'redis-cli', 'ping'], interval: 5s, retries: 10 }
  jaeger:
    image: jaegertracing/jaeger:latest # UI ở :16686, nhận OTLP ở :4318
    ports: ['16686:16686']
  migrate:
    build: { context: ., target: migrate }
    environment: *app-env
    depends_on: { postgres: { condition: service_healthy } }
  api:
    build: { context: ., target: runtime }
    environment: { <<: *app-env, OTEL_SERVICE_NAME: api }
    ports: ['3000:3000']
    stop_grace_period: 30s # > gracefulShutdownTimeoutMs + request dài nhất
    depends_on:
      migrate: { condition: service_completed_successfully }
      redis: { condition: service_healthy }
  worker:
    build: { context: ., target: runtime }
    command: ['node', '--require', './dist/instrumentation.js', 'dist/worker.js']
    environment: { <<: *app-env, OTEL_SERVICE_NAME: worker }
    stop_grace_period: 120s
    depends_on:
      migrate: { condition: service_completed_successfully }
      redis: { condition: service_healthy }
```

### Bước 7: Pipeline GitHub Actions

Cấu trúc workflow, cache, quyền và OIDC đã giải thích ở bài CI/CD với GitHub Actions. Đây là pipeline đầy đủ từ PR tới production:

```yaml
# .github/workflows/pipeline.yml
name: pipeline
on:
  pull_request:
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }} # không huỷ một lần deploy đang chạy

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:17
        env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test, POSTGRES_DB: app_test }
        ports: ['5432:5432']
        options: --health-cmd "pg_isready -U test" --health-interval 5s --health-retries 10
      redis:
        image: redis:7-alpine
        ports: ['6379:6379']
        options: --health-cmd "redis-cli ping" --health-interval 5s --health-retries 10
    env:
      DATABASE_URL: postgres://test:test@localhost:5432/app_test
      REDIS_URL: redis://localhost:6379
      OTEL_SDK_DISABLED: 'true'
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run lint && npx tsc --noEmit
      - run: npx prisma migrate deploy # migration cũng được kiểm tra trên DB thật
      - run: npm test
      - run: npm run test:e2e

  image:
    needs: test
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_ENV" # GHCR bắt buộc chữ thường
      - uses: docker/build-push-action@v6
        with:
          target: runtime
          push: true
          tags: ${{ env.IMAGE }}:${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
      - uses: docker/build-push-action@v6
        with:
          target: migrate
          push: true
          tags: ${{ env.IMAGE }}-migrate:${{ github.sha }}
          cache-from: type=gha

  deploy:
    needs: image
    runs-on: ubuntu-latest
    environment: production # Settings → Environments: bắt buộc người duyệt, secret riêng
    permissions:
      contents: read
      id-token: write # OIDC tới cloud, không lưu access key dài hạn
    steps:
      - uses: actions/checkout@v4
      # Đăng nhập cloud bằng OIDC (aws-actions/configure-aws-credentials, google-github-actions/auth...) để có kubeconfig
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_ENV"
      - name: Migrate
        run: |
          export TAG=${{ github.sha }}
          envsubst < deploy/k8s/migrate-job.yaml | kubectl apply -f -
          kubectl wait --for=condition=complete job/migrate-$TAG --timeout=300s
      - name: Rollout
        run: |
          kubectl set image deployment/api api=$IMAGE:${{ github.sha }}
          kubectl set image deployment/worker worker=$IMAGE:${{ github.sha }}
          kubectl rollout status deployment/api --timeout=300s || (kubectl rollout undo deployment/api && exit 1)
          kubectl rollout status deployment/worker --timeout=600s
```

### Bước 8: Manifest Kubernetes: migration job và probe

```yaml
# deploy/k8s/migrate-job.yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: migrate-${TAG}
spec:
  backoffLimit: 0 # migration lỗi thì dừng pipeline, không tự chạy lại
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ${IMAGE}-migrate:${TAG}
          envFrom: [{ secretRef: { name: app-secrets } }]
```

```yaml
# deploy/k8s/api.yaml (trích phần quan trọng của Deployment)
spec:
  replicas: 3
  strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
  template:
    spec:
      terminationGracePeriodSeconds: 40 # > gracefulShutdownTimeoutMs (10s) + request dài nhất
      containers:
        - name: api
          image: ghcr.io/acme/app:<sha>
          ports: [{ containerPort: 3000 }]
          envFrom: [{ secretRef: { name: app-secrets } }]
          env:
            - { name: OTEL_SERVICE_NAME, value: api }
            - { name: NODE_OPTIONS, value: '--max-old-space-size=384' } # ~75% memory limit
          resources:
            requests: { cpu: 250m, memory: 512Mi }
            limits: { memory: 512Mi }
          startupProbe: { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 2, failureThreshold: 30 }
          livenessProbe: { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 10, failureThreshold: 3 }
          readinessProbe: { httpGet: { path: /health/ready, port: 3000 }, periodSeconds: 5, failureThreshold: 2 }
```

`maxUnavailable: 0` cộng readiness probe nghĩa là pod mới phải `ready` thì pod cũ mới bị tắt; image lỗi chỉ làm rollout dừng lại, không làm giảm capacity.

### Bước 9: Alert

```yaml
# deploy/prometheus/alerts.yml
groups:
  - name: app
    rules:
      - alert: HighErrorRate
        expr: |
          sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m]))
            / sum(rate(http_request_duration_seconds_count[5m])) > 0.02
        for: 10m
        labels: { severity: page }
        annotations: { summary: 'Hơn 2% request lỗi 5xx', runbook_url: 'https://wiki.example.com/runbooks/5xx' }
      - alert: HighLatencyP99
        expr: histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le)) > 1
        for: 10m
        labels: { severity: page }
      - alert: QueueBacklog
        expr: max(queue_oldest_waiting_seconds) > 300
        for: 5m
        labels: { severity: page }
      - alert: EventLoopLag
        expr: max(nodejs_eventloop_lag_p99_seconds) > 0.2
        for: 10m
        labels: { severity: ticket }
```

Alert theo triệu chứng người dùng cảm nhận (lỗi, chậm, job chờ lâu), mỗi alert có runbook. Alert `page` đánh thức người trực; `ticket` để xử lý trong giờ làm việc.

### Bước 10: Checklist sẵn sàng production

- Config được validate lúc khởi động; không có secret trong image, repo hay log.
- Image chạy non-root, có tini, tag theo commit SHA, được scan CVE (Trivy, `docker scout`) trong CI.
- `/health/live` không phụ thuộc bên ngoài; `/health/ready` kiểm tra DB và Redis; có startup probe cho lúc khởi động chậm.
- SIGTERM được xử lý: readiness fail, request đang chạy xong, worker chờ job, rồi mới đóng DB/Redis và flush trace.
- Migration tương thích ngược, chạy trước rollout, đã test trên DB thật trong CI.
- Log JSON có `requestId` và `trace_id`, redact token và PII; health check không làm rác log.
- Metric RED cho API, metric queue cho worker, alert có runbook, dashboard cho mỗi service.
- Resource request/limit, `--max-old-space-size` khớp limit, autoscaling có giới hạn trên.
- Backup DB tự động và **đã thử restore**; biết RPO/RTO của mình.
- Rate limit, CORS, security header, `/metrics` không public (bài Bảo mật ứng dụng Node.js).
- Rollback được thử ít nhất một lần: deploy lại SHA cũ trong vài phút.

## Chạy thử

```bash
docker compose up -d --build
docker compose ps -a                    # migrate: exited (0); api, worker: running

curl -s localhost:3000/health/ready
# {"status":"ok","info":{"database":{"status":"up"},"redis":{"status":"up"}},"error":{},"details":{...}}

docker compose stop redis
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/health/ready   # 503
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/health/live    # 200: không restart vì Redis chết
docker compose start redis

curl -s localhost:3000/metrics | grep http_request_duration_seconds_count
docker compose logs api --tail 3        # log JSON, có trace_id
docker compose stop api                 # xem log shutdown: chờ ~10s, đóng server, ngắt DB
```

Mở Jaeger ở `http://localhost:16686`, chọn service `api` để xem trace của một request gồm span HTTP, span Prisma/`pg` và span Redis. Khi `docker compose stop api`, thứ tự shutdown sẽ như sau (gọi `/health/ready` trong lúc đó để thấy 503):

```text
t=0s     SIGTERM → /health/live và /health/ready trả 503 "shutting_down", request đang chạy vẫn được phục vụ
t=10s    hết gracefulShutdownTimeoutMs → đóng HTTP server, chờ request cuối cùng
t≈10.5s  onApplicationShutdown: prisma.$disconnect(), redis.quit(), otelSdk.shutdown()
t≈11s    container api exited (0), không cần SIGKILL
```

Mở một PR để xem job `test` chạy; merge vào `main` để thấy `image` push lên GHCR và `deploy` chờ người duyệt.

## Lỗi thường gặp

- **Chạy migration trong `main.ts` lúc khởi động.** Nhiều replica tranh nhau, migration chậm làm startup probe fail, migration lỗi làm crash-loop toàn bộ.
- **Liveness kiểm tra DB.** DB chậm vài giây là Kubernetes restart mọi pod cùng lúc.
- **Đóng Prisma/Redis trong `onModuleDestroy`.** Hook này chạy trước khi HTTP server đóng, request đang xử lý mất kết nối, user thấy 500 ở mỗi lần deploy.
- **`terminationGracePeriodSeconds` ngắn hơn thời gian drain** (delay của Terminus + request hoặc job dài nhất). Process bị SIGKILL giữa chừng.
- **Nạp OpenTelemetry sau khi đã import `http`/`pg`**, hoặc quên `--require`. Trace rỗng mà không có lỗi nào.
- **Chỉ tag `latest`.** Không biết production đang chạy commit nào, rollback phải build lại.
- **Secret trong `ARG`/`ENV` của Dockerfile hoặc in ra log CI.**
- **Build image riêng cho từng môi trường.** Thứ được test ở staging không phải thứ chạy ở production.
- **Alert trên mọi thứ** (CPU 80%, từng dòng log lỗi). Alert fatigue làm alert thật bị bỏ qua.

## Mở rộng

- Thêm môi trường staging: deploy tự động sau khi merge, chạy smoke test, rồi production mới cần duyệt.
- Canary hoặc blue/green (Argo Rollouts) với tự động rollback khi error rate tăng.
- Autoscale worker theo độ sâu queue bằng KEDA thay vì CPU.
- Định nghĩa SLO (99.9% request thành công, p99 < 500ms) và alert theo burn rate thay cho ngưỡng cố định.
- Tạo SBOM và ký image (cosign, provenance của `docker/build-push-action`), chỉ cho cluster chạy image đã ký.
- Tập dượt sự cố: tắt Redis, làm đầy disk Postgres, deploy một image lỗi, và kiểm tra alert, runbook, rollback có hoạt động thật không.

## Đọc thêm

- [NestJS: Health checks (Terminus)](https://docs.nestjs.com/recipes/terminus)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [nestjs-pino](https://github.com/iamolegga/nestjs-pino)
- [OpenTelemetry: Node.js getting started](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/)
- [Prisma: Deploying database changes with Prisma Migrate](https://www.prisma.io/docs/orm/prisma-client/deployment/deploy-database-changes-with-prisma-migrate)
- [Kubernetes: Configure liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [GitHub Docs: Deploying with GitHub Actions](https://docs.github.com/en/actions/concepts/use-cases/deploying-with-github-actions)
- [Google SRE Workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
