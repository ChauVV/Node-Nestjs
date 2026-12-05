## Goals

The final lesson: take a NestJS system from the dev machine to production and be able to operate it. We use the shape of the Notifications and email project: one codebase with two entrypoints, `src/main.ts` (HTTP API) and `src/worker.ts` (BullMQ worker), using Prisma + PostgreSQL and Redis. The other projects (payments, chatbot) follow exactly the same process.

What we build:

- Config validated at startup, with secrets never living in the image or the repo.
- `live`/`ready` health checks with `@nestjs/terminus` and graceful shutdown that drops no requests.
- Structured JSON logs with pino, tracing with OpenTelemetry, Prometheus metrics and alerts.
- A multi-stage Dockerfile producing one image used for `api`, `worker` and `migrate`; `docker compose` runs the whole system locally.
- A GitHub Actions pipeline: lint, test with service containers, build, push the image, run migrations, then deploy.
- A production readiness checklist.

The theory is already in the Dockerizing Node.js applications, CI/CD with GitHub Actions, Logging, metrics and tracing, and Process lifecycle, graceful shutdown, health checks lessons. This lesson focuses on assembling them and pointing out where things usually go wrong when combined.

## Architecture

```text
GitHub ──PR/push──► Actions: lint → test (Postgres + Redis) → build image → push GHCR (tag = commit SHA)
                                                              └─► deploy (environment: production, needs approval)
                                                                    1. migrate job (prisma migrate deploy)
                                                                    2. rolling update api + worker

Production (Kubernetes):
  Load balancer ──► api × N  ──► PostgreSQL, Redis
                     /health/live  /health/ready  /metrics
                    worker × M ──► Redis (BullMQ), PostgreSQL
  stdout (JSON) ──► Loki / CloudWatch       OTLP ──► OTel Collector ──► Tempo / Jaeger
  Prometheus ◄── /metrics ──► Alertmanager ──► Slack / PagerDuty
```

| Process | Command | Scaling | Probes |
|---|---|---|---|
| `api` | `node --require ./dist/instrumentation.js dist/main.js` | By CPU/RPS | startup, liveness, readiness (HTTP) |
| `worker` | `node --require ./dist/instrumentation.js dist/worker.js` | By queue depth | No HTTP; monitored through queue metrics |
| `migrate` | `npx prisma migrate deploy` | Runs once per deploy | Job succeeds or fails |

Design decisions and trade-offs:

- **One image, many process types.** Build once; the same image goes through staging and production, only the config differs. The `migrate` image is a separate target because it needs the Prisma CLI (a devDependency), which the runtime doesn't.
- **Migrations are a separate step before the rollout**, not run in `main.ts` at startup: 10 replicas starting together would race to migrate, and one failing migration crash-loops the whole cluster. Migrations must be backward compatible (expand/contract, the CI/CD with GitHub Actions lesson).
- **Liveness does not check the DB.** If the DB flickers and liveness fails, Kubernetes restarts every pod and a small incident becomes a full outage. The DB belongs in readiness: the pod is temporarily pulled from the load balancer, not restarted.
- **Logs go to stdout, not files.** The platform collects them; the app doesn't manage rotation.
- **Continuous Delivery-style deploys**: automated up to the step that needs a human approval, with rollback by redeploying an older SHA.

## Implementation

### Step 1: Config and secrets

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

// Missing or invalid variable → the app dies IMMEDIATELY at startup (the pod never becomes ready), not when the code using it is reached
export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid env: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}
```

Register it with `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })` (the Configuration with ConfigModule and environment validation lesson). The `.env` file is only for dev. In production, secrets live in a secret manager (AWS Secrets Manager, Vault...), get synced into a Kubernetes Secret and are injected into the container as environment variables.

### Step 2: Health checks and graceful shutdown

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

  // Liveness: is the process still responding? Do NOT check external dependencies.
  @Get('live')
  @HealthCheck()
  live() {
    return this.health.check([]);
  }

  // Readiness: should it receive traffic? A dead dependency → pulled from the load balancer, not restarted.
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
  // On SIGTERM → health checks return 503 "shutting_down" for 10s so the LB can pull the pod, only then does Nest close the server
  imports: [TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 10_000 })],
  controllers: [HealthController],
  providers: [RedisHealthIndicator],
})
export class HealthModule {}
```

The order Nest runs on `app.close()` (triggered by SIGTERM thanks to `enableShutdownHooks()`): `onModuleDestroy` → `beforeApplicationShutdown` (Terminus waits here) → close the HTTP server and wait for in-flight requests → `onApplicationShutdown`. So **close the DB connection in `onApplicationShutdown`**, not `onModuleDestroy`, otherwise in-flight requests lose the DB before they finish:

```ts
// src/prisma/prisma.service.ts
import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  async onModuleInit() {
    await this.$connect(); // a misconfigured DB fails at startup, not on the first request
  }

  async onApplicationShutdown() {
    await this.$disconnect(); // runs AFTER the HTTP server has closed and the last request has finished
  }
}
```

The worker runs with `NestFactory.createApplicationContext(WorkerModule)` + `enableShutdownHooks()`. On SIGTERM, BullMQ's `worker.close()` stops taking new jobs and waits for the running ones to finish, so the worker's grace period must be longer than the longest job (the Queues, cron jobs and internal events lesson).

### Step 3: Structured logging

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true }); // hold startup logs until pino is ready
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks(); // SIGTERM/SIGINT → the lifecycle hooks from step 2
  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000; // > the load balancer's idle timeout (ALB defaults to 60s), avoids sporadic 502s
  server.headersTimeout = 66_000;
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}
bootstrap();
```

```ts
// src/app.module.ts (logging excerpt)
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
      autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false }, // a probe every 5s = log noise
    },
  }),
}),
```

In dev, read the logs comfortably with `npm run start:dev | npx pino-pretty`. OpenTelemetry's pino instrumentation (step 4) automatically adds `trace_id` and `span_id` to every log line, so from a trace you can find exactly that request's logs.

### Step 4: Tracing and metrics

```ts
// src/instrumentation.ts — loaded BEFORE every other module via `node --require`
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

// Service name and endpoint come from env: OTEL_SERVICE_NAME, OTEL_EXPORTER_OTLP_ENDPOINT.
// Tests set OTEL_SDK_DISABLED=true to turn it off completely.
export const otelSdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
});
otelSdk.start();
```

Nest builds to CommonJS, so use `--require`; an ESM app uses `--import` plus the hook, as in the Logging, metrics and tracing lesson. To avoid losing the last spans on shutdown, call `await otelSdk.shutdown()` in `AppModule`'s `onApplicationShutdown`: `import { otelSdk } from './instrumentation'` returns the very instance that was `--require`d, because Node caches modules by path.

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

// Register with app.use(metricsMiddleware). route = the pattern '/orders/:id', not the real URL (cardinality)
export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  const end = httpDuration.startTimer();
  res.on('finish', () => end({ method: req.method, route: req.route?.path ?? 'unmatched', status: res.statusCode }));
  next();
}

export const metricsText = () => register.metrics(); // served at GET /metrics; block this route at the public ingress
```

The worker has no HTTP server, so its most important metric, `queue_oldest_waiting_seconds` (the age of the oldest waiting job), is exposed by the API through a Gauge with an async `collect()` that reads from BullMQ.

### Step 5: The Dockerfile

Each technique (layer caching, non-root, tini, PID 1) is explained in the Dockerizing Node.js applications lesson. What's new here is the targets for each process type:

```dockerfile
# Dockerfile: one codebase → a runtime target (api + worker) and a migrate target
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

# Migrations run as a separate job; they need the Prisma CLI (devDependency) and the prisma/ folder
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

### Step 6: Run the whole system with Docker Compose

```yaml
# docker-compose.yml: as close to production as possible on one machine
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
    image: jaegertracing/jaeger:latest # UI on :16686, receives OTLP on :4318
    ports: ['16686:16686']
  migrate:
    build: { context: ., target: migrate }
    environment: *app-env
    depends_on: { postgres: { condition: service_healthy } }
  api:
    build: { context: ., target: runtime }
    environment: { <<: *app-env, OTEL_SERVICE_NAME: api }
    ports: ['3000:3000']
    stop_grace_period: 30s # > gracefulShutdownTimeoutMs + the longest request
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

### Step 7: The GitHub Actions pipeline

Workflow structure, caching, permissions and OIDC were explained in the CI/CD with GitHub Actions lesson. Here is the full pipeline from PR to production:

```yaml
# .github/workflows/pipeline.yml
name: pipeline
on:
  pull_request:
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }} # never cancel a deploy in progress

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
      - run: npx prisma migrate deploy # migrations are also checked against a real DB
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
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_ENV" # GHCR requires lowercase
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
    environment: production # Settings → Environments: required reviewers, separate secrets
    permissions:
      contents: read
      id-token: write # OIDC to the cloud, no long-lived access keys stored
    steps:
      - uses: actions/checkout@v4
      # Log in to the cloud with OIDC (aws-actions/configure-aws-credentials, google-github-actions/auth...) to get a kubeconfig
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

### Step 8: Kubernetes manifests: the migration job and probes

```yaml
# deploy/k8s/migrate-job.yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: migrate-${TAG}
spec:
  backoffLimit: 0 # a failing migration stops the pipeline instead of rerunning itself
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
# deploy/k8s/api.yaml (the important part of the Deployment)
spec:
  replicas: 3
  strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
  template:
    spec:
      terminationGracePeriodSeconds: 40 # > gracefulShutdownTimeoutMs (10s) + the longest request
      containers:
        - name: api
          image: ghcr.io/acme/app:<sha>
          ports: [{ containerPort: 3000 }]
          envFrom: [{ secretRef: { name: app-secrets } }]
          env:
            - { name: OTEL_SERVICE_NAME, value: api }
            - { name: NODE_OPTIONS, value: '--max-old-space-size=384' } # ~75% of the memory limit
          resources:
            requests: { cpu: 250m, memory: 512Mi }
            limits: { memory: 512Mi }
          startupProbe: { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 2, failureThreshold: 30 }
          livenessProbe: { httpGet: { path: /health/live, port: 3000 }, periodSeconds: 10, failureThreshold: 3 }
          readinessProbe: { httpGet: { path: /health/ready, port: 3000 }, periodSeconds: 5, failureThreshold: 2 }
```

`maxUnavailable: 0` plus a readiness probe means a new pod must be `ready` before an old one is shut down; a broken image only stalls the rollout, it doesn't reduce capacity.

### Step 9: Alerts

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
        annotations: { summary: 'More than 2% of requests fail with 5xx', runbook_url: 'https://wiki.example.com/runbooks/5xx' }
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

Alert on symptoms users feel (errors, slowness, jobs waiting too long), and give every alert a runbook. `page` alerts wake the on-call person; `ticket` alerts are handled during working hours.

### Step 10: Production readiness checklist

- Config is validated at startup; no secrets in the image, the repo or the logs.
- The image runs as non-root, has tini, is tagged with the commit SHA and is scanned for CVEs (Trivy, `docker scout`) in CI.
- `/health/live` has no external dependencies; `/health/ready` checks the DB and Redis; there's a startup probe for slow starts.
- SIGTERM is handled: readiness fails, in-flight requests finish, the worker waits for its jobs, and only then are DB/Redis closed and traces flushed.
- Migrations are backward compatible, run before the rollout, and have been tested against a real DB in CI.
- JSON logs carry `requestId` and `trace_id`, tokens and PII are redacted, and health checks don't pollute the logs.
- RED metrics for the API, queue metrics for the worker, alerts with runbooks, a dashboard per service.
- Resource requests/limits, `--max-old-space-size` matched to the limit, autoscaling with an upper bound.
- Automated DB backups that have **actually been restored in a test**; you know your RPO/RTO.
- Rate limiting, CORS, security headers, and a non-public `/metrics` (the Securing Node.js applications lesson).
- Rollback has been exercised at least once: redeploying an older SHA within minutes.

## Try it out

```bash
docker compose up -d --build
docker compose ps -a                    # migrate: exited (0); api, worker: running

curl -s localhost:3000/health/ready
# {"status":"ok","info":{"database":{"status":"up"},"redis":{"status":"up"}},"error":{},"details":{...}}

docker compose stop redis
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/health/ready   # 503
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/health/live    # 200: no restart just because Redis died
docker compose start redis

curl -s localhost:3000/metrics | grep http_request_duration_seconds_count
docker compose logs api --tail 3        # JSON logs with trace_id
docker compose stop api                 # watch the shutdown: wait ~10s, close the server, disconnect the DB
```

Open Jaeger at `http://localhost:16686` and pick the `api` service to see a request's trace with the HTTP span, the Prisma/`pg` spans and the Redis spans. On `docker compose stop api`, the shutdown sequence looks like this (call `/health/ready` meanwhile to see the 503):

```text
t=0s     SIGTERM → /health/live and /health/ready return 503 "shutting_down", in-flight requests are still served
t=10s    gracefulShutdownTimeoutMs elapses → close the HTTP server, wait for the last request
t≈10.5s  onApplicationShutdown: prisma.$disconnect(), redis.quit(), otelSdk.shutdown()
t≈11s    container api exited (0), no SIGKILL needed
```

Open a PR to watch the `test` job run; merge into `main` to see `image` pushed to GHCR and `deploy` waiting for approval.

## Common mistakes

- **Running migrations in `main.ts` at startup.** Replicas race each other, a slow migration fails the startup probe, and a failing migration crash-loops everything.
- **Liveness checking the DB.** A few seconds of DB slowness and Kubernetes restarts every pod at once.
- **Closing Prisma/Redis in `onModuleDestroy`.** That hook runs before the HTTP server closes, so in-flight requests lose their connections and users see 500s on every deploy.
- **`terminationGracePeriodSeconds` shorter than the drain time** (the Terminus delay + the longest request or job). The process gets SIGKILLed midway.
- **Loading OpenTelemetry after `http`/`pg` have been imported**, or forgetting `--require`. Traces come out empty with no error at all.
- **Tagging only `latest`.** You don't know which commit production runs, and rolling back means rebuilding.
- **Secrets in the Dockerfile's `ARG`/`ENV`, or printed to the CI log.**
- **Building a separate image per environment.** What was tested in staging isn't what runs in production.
- **Alerting on everything** (CPU at 80%, every error log line). Alert fatigue makes real alerts get ignored.

## Extensions

- Add a staging environment: deploy automatically after merge, run smoke tests, and only then require approval for production.
- Canary or blue/green deploys (Argo Rollouts) with automatic rollback when the error rate rises.
- Autoscale the worker by queue depth with KEDA instead of CPU.
- Define SLOs (99.9% of requests succeed, p99 < 500ms) and alert on burn rate instead of fixed thresholds.
- Generate an SBOM and sign images (cosign, `docker/build-push-action` provenance), and only let the cluster run signed images.
- Run incident drills: stop Redis, fill Postgres's disk, deploy a broken image, and check that alerts, runbooks and rollback actually work.

## Further reading

- [NestJS: Health checks (Terminus)](https://docs.nestjs.com/recipes/terminus)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [nestjs-pino](https://github.com/iamolegga/nestjs-pino)
- [OpenTelemetry: Node.js getting started](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/)
- [Prisma: Deploying database changes with Prisma Migrate](https://www.prisma.io/docs/orm/prisma-client/deployment/deploy-database-changes-with-prisma-migrate)
- [Kubernetes: Configure liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [GitHub Docs: Deploying with GitHub Actions](https://docs.github.com/en/actions/concepts/use-cases/deploying-with-github-actions)
- [Google SRE Workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
