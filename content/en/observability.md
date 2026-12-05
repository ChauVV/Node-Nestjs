## Goals

- Distinguish the three kinds of signals: logs, metrics, traces, and know which one answers which question.
- Write structured JSON logs with pino: levels, child loggers, redaction, attaching a request ID via `AsyncLocalStorage`.
- Measure metrics with the RED method using a Prometheus client. Understand histograms and cardinality.
- Understand OpenTelemetry's tracing concepts and enable auto-instrumentation for an ESM app.
- Know what you should and shouldn't alert on.

## Concepts

### The three kinds of signals

| | Logs | Metrics | Traces |
|---|---|---|---|
| What it is | Discrete, detailed events | Aggregated numbers over time | The path of **one** request through services |
| Question it answers | "What went wrong with request `abc`?" | "What was the error rate over the last 5 minutes?" | "Where did the 4 seconds of this request go?" |
| Cost | High (by volume) | Low (by number of time series) | Medium (usually requires sampling) |
| Used for alerting | Limited | **Primarily** | Rarely |

These three must be **linkable to each other**: logs contain `requestId`/`trace_id`, metrics point to the time window with the problem, traces show the slow span, and from that span you find the corresponding logs.

### Structured logging with pino

- **Every log line is a JSON object**: `logger.info({ contractId, ms }, 'contract parsed')`, no string concatenation. That way you can filter on `contractId = 42` in Loki, ELK, CloudWatch, or Datadog.
- **Levels**: `fatal`(60) > `error`(50) > `warn`(40) > `info`(30) > `debug`(20) > `trace`(10). Production usually runs at `info`.
- **Write to stdout**, and let the platform (Docker, K8s, an agent) collect it. The app doesn't manage log files itself.
- pino is fast because it serializes minimally and runs transports in a worker thread. Only use `pino-pretty` during development: `node app.mjs | npx pino-pretty`.
- **Child loggers** carry context with them: `const log = logger.child({ module: 'ocr', jobId })`.
- **Redact** the `authorization` header, passwords, and PII. In legal tech, **never log contract content**, because it is privileged and confidential data.
- **Request ID**: take it from the `x-request-id` sent by the LB, or generate one. Pass it on to other services and into `job.data` when enqueuing. `AsyncLocalStorage` holds this ID across the whole async chain, so you don't have to pass a `logger` through every function. In NestJS, `nestjs-pino` (built on `pino-http`) does this for you.

### Metrics: RED and USE

- **RED** for services: **R**ate (req/s), **E**rrors (error rate), **D**uration (latency distribution). Measure per route.
- **USE** for resources: **U**tilization, **S**aturation, **E**rrors. For Node, the important indicators are: **event loop lag**, heap, GC pauses, the number of clients waiting on the DB pool, **queue depth and the age of the oldest job**.
- Prometheus metric types:
  - **Counter**: only goes up, read with `rate()`.
  - **Gauge**: goes up and down freely.
  - **Histogram**: counts per bucket, **can be aggregated across instances**, compute p95/p99 with `histogram_quantile`.
  - **Summary**: computes quantiles inside the process, so it **can't be aggregated** across instances.
- **Cardinality**: every combination of label values is a separate time series. Never use `userId`, `contractId`, or the actual URL as a label. Use the route pattern `/contracts/:id`.
- The `prom-client` package has moved to `@prometheus-io/client` (the API is unchanged). Old code using `prom-client` still works.

### Tracing with OpenTelemetry

- A **trace** is a tree of **spans**. Each span is an operation with a start time, an end time, attributes, and a status. The parent span of `GET /contracts/42` has child spans: a `pg` query, an `ioredis` command, a `fetch` call to the OCR service.
- **Context propagation**: the W3C `traceparent` header carries the trace ID across services. With queues, you must put the context into the job (BullMQ has a `telemetry` option, using the `bullmq-otel` package).
- **OpenTelemetry** is a vendor-neutral standard: it consists of an API, an SDK, instrumentations, and the OTLP exporter. Data flows through a Collector and on to Jaeger, Tempo, Datadog, Honeycomb...
- **Auto-instrumentation** automatically patches `http`, `fetch`/undici, `pg`, `ioredis`, Express, NestJS, and even pino (automatically adding `trace_id` to logs).
- **Sampling**: head-based (keep about 10% right from the start) is cheaper. Tail-based (decide after the trace has finished, keeping every failed or slow trace) is done in the Collector.

### What to alert on

- **Alert on user-perceived symptoms, tied to SLOs**: the 5xx rate exceeding a threshold for 5–10 minutes, p99 latency exceeding the SLO, error budget burn rate.
- **Saturation indicators that warn of an incident ahead of time**: event loop lag p99 > 100ms sustained, the oldest job in the queue waiting longer than X minutes, a non-empty dead-letter queue, clients constantly waiting on the DB pool, containers restarting or getting `OOMKilled`.
- **Don't alert** on "CPU 80%" by itself, on individual error log lines, or on anything nobody needs to act on. Alert fatigue makes people ignore real alerts. Every alert needs a runbook.
- **Security events** (OWASP A09): mass failed logins, a spike in `403`s, bulk document downloads.

## Examples

Logging with an automatic request ID (`npm i pino`):

```js
// log.mjs
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';

const als = new AsyncLocalStorage();

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'contract-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: ['req.headers.authorization', '*.password'],
  // mixin runs for EVERY log line. Return a NEW object: pino merges fields into this object,
  // so if you return the store directly, fields from the previous log line will "stick" to the next one.
  mixin: () => ({ ...als.getStore() }),
});

async function findContract(id) {
  logger.debug({ id }, 'query contract'); // doesn't need to know the requestId
  await new Promise((r) => setTimeout(r, 10));
  if (id === '0') throw new Error('Contract not found');
  return { id, title: 'NDA' };
}

http
  .createServer((req, res) => {
    const requestId = req.headers['x-request-id'] ?? randomUUID(); // in practice: validate length/characters
    res.setHeader('x-request-id', requestId);

    als.run({ requestId }, async () => {
      const start = performance.now();
      try {
        res.end(JSON.stringify(await findContract(req.url.split('/').pop())));
      } catch (err) {
        logger.error({ err }, 'request failed'); // pino serializes err: type, message, stack
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'Internal error', requestId })); // don't leak details
      } finally {
        const ms = Math.round(performance.now() - start);
        logger.info({ method: req.method, url: req.url, status: res.statusCode, ms }, 'request completed');
      }
    });
  })
  .listen(3000);
```

Call `curl localhost:3000/contracts/0` while running with `LOG_LEVEL=debug`. Every log line of the same request shares the same `requestId`:

```json
{"level":20,"time":"...","service":"contract-api","requestId":"5555241b-...","id":"0","msg":"query contract"}
{"level":50,"time":"...","service":"contract-api","requestId":"5555241b-...","err":{"type":"Error","message":"Contract not found","stack":"..."},"msg":"request failed"}
```

RED metrics (`npm i @prometheus-io/client`):

```js
// metrics.mjs
import http from 'node:http';
import { collectDefaultMetrics, register, Histogram } from '@prometheus-io/client';

collectDefaultMetrics(); // CPU, heap, GC, nodejs_eventloop_lag_p99_seconds...

const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request processing time',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});

http
  .createServer(async (req, res) => {
    if (req.url === '/metrics') {
      res.setHeader('Content-Type', register.contentType);
      return res.end(await register.metrics());
    }
    // route = the pattern, NOT the actual URL, to avoid a cardinality explosion
    const end = httpDuration.startTimer({ method: req.method, route: '/contracts/:id' });
    await new Promise((r) => setTimeout(r, Math.random() * 200));
    res.statusCode = Math.random() < 0.1 ? 500 : 200;
    res.end();
    end({ status: res.statusCode });
  })
  .listen(3000);
```

This single histogram gives you all of R, E, and D. The corresponding PromQL queries:

```text
Rate:     sum(rate(http_request_duration_seconds_count[5m])) by (route)
Errors:   sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m])) / sum(rate(http_request_duration_seconds_count[5m]))
Duration: histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le, route))
```

Tracing without changing your code (`npm i @opentelemetry/api @opentelemetry/auto-instrumentations-node`). With **ESM** you also have to register a loader hook, otherwise `node:http` and `pg` won't be instrumented:

```js
// instrumentation.mjs
import { register } from 'node:module';
register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
await import('@opentelemetry/auto-instrumentations-node/register');
```

```bash
OTEL_SERVICE_NAME=contract-api OTEL_TRACES_EXPORTER=console OTEL_METRICS_EXPORTER=none \
  node --import ./instrumentation.mjs app.mjs
```

A span you create yourself for a business step automatically becomes a child of the currently active HTTP span:

```js
import { trace, SpanStatusCode } from '@opentelemetry/api';
const tracer = trace.getTracer('contract-api');

await tracer.startActiveSpan('ocr.extract', async (span) => {
  span.setAttributes({ 'contract.id': id, 'ocr.pages': 12 }); // don't put contract content in attributes
  try {
    return await runOcr(id);
  } catch (err) {
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    span.end();
  }
});
```

In production, set `OTEL_TRACES_EXPORTER=otlp` and point `OTEL_EXPORTER_OTLP_ENDPOINT` at an OpenTelemetry Collector.

## Common mistakes

- **`console.log` with string concatenation.** No levels, no filtering by field, and it takes a long time to find a specific request at 3 a.m.
- **Returning the ALS store directly from `mixin`.** pino merges fields into that object, so the `err` and `id` from an earlier line show up on later lines. You must return a new object.
- **Logging the entire `req.body` or document content.** It leaks data, breaches confidentiality toward clients, and drives up log storage costs.
- **High-cardinality labels** (`userId`, actual URLs, error messages). Prometheus memory balloons and queries get slow.
- **Looking at average latency.** The average hides the tail: 1% of requests taking 10 seconds can still mean thousands of customers. Look at p95/p99.
- **Not passing the request/trace ID into the job queue.** The trace breaks at the boundary between the API and the worker, so you can't tell which job came from which request.
- **Initializing OTel after `http`/`pg` have already been imported.** Instrumentation must load **before** everything else, which is why you use `--import`.

## Interview questions

**1. How do logs, metrics, and traces differ? In what order do you use them during an incident?**

> Hint: Metrics detect the problem (alerts: error rate rising, p99 rising) and narrow it down (which route, which instance, since when). Traces show which span is slow or failing in a sample request. Logs give the details of that specific request (parameters, stack trace). The three are linked via `trace_id`/`requestId`. Metrics are cheap and used for alerting; logs are expensive, so they need sampling or a lower level; traces need a sampling strategy.

**2. How do you track a contract from upload through the API, into the queue, and on to the OCR worker?**

> Hint: Generate or accept a `requestId` at the edge (LB, API gateway), hold it in `AsyncLocalStorage`, and include it in every log. When enqueuing, attach the `requestId` and the trace context (`traceparent`) to `job.data` or use BullMQ's telemetry. The worker restores that context so the worker's span is a child, or a link, of the API span. Both logs and spans carry the `documentId` for business-level lookups.

**3. How do Histogram and Summary differ? Why not use average latency?**

> Hint: A Histogram counts per bucket on the client, the server can compute quantiles, and it can be aggregated across many instances. In exchange, accuracy depends on how you choose the buckets. A Summary computes quantiles inside the process, so it is accurate per instance but can't be aggregated, which is why histograms are almost always chosen in multi-replica systems. The average hides the tail of the distribution. SLOs should be set on percentiles, for example 99% of requests under 500ms.

**4. For an API + worker document-processing system, which alerts would you set up?**

> Hint: Symptom-based: 5xx rate and p99 latency against the SLO (burn-rate alerts), job failure rate, the age of the oldest job in the queue (users waiting too long), a non-empty DLQ. Saturation-based: event loop lag p99, clients waiting on the DB pool, memory near the limit or `OOMKilled`, Redis memory. Security: spikes in failed logins and `403`s. Every alert must be actionable and have a runbook. Avoid alerting on CPU alone.

**5. What extra considerations apply to logging in a legal application?**

> Hint: Separate the **audit log** (who viewed, downloaded, or edited which document, and when; immutable, retained long-term as required by regulation) from the **application log** (for debugging, short retention). Don't log document content, or LLM prompts and responses containing client data (or redact them). Redact PII and tokens. Control who can access the logging system, because logs are sensitive data too.

## Exercises

1. Run `log.mjs`, send two concurrent requests with two different `x-request-id`s, then check that the IDs in the logs don't get mixed up. Then change `mixin` to `() => als.getStore() ?? {}` and observe the "sticky field" bug.
2. Add a Gauge `queue_oldest_job_age_seconds` to `metrics.mjs`, read from BullMQ (`queue.getWaiting(0, 0)` and then take its `timestamp`).
3. Run an ESM app that uses `pg` or `fetch` with `instrumentation.mjs` and the `console` exporter. Confirm that the client span and the server span share the same `traceId`. Then remove the `register(...)` line and compare.
4. Write 3 Prometheus alert rules (error rate, p99, event loop lag) and explain the thresholds you chose.

## Further reading

- [pino documentation](https://getpino.io/)
- [Node.js: AsyncLocalStorage](https://nodejs.org/api/async_context.html#class-asynclocalstorage)
- [Prometheus: Histograms and summaries](https://prometheus.io/docs/practices/histograms/)
- [Prometheus: Metric and label naming](https://prometheus.io/docs/practices/naming/)
- [OpenTelemetry: Zero-code instrumentation for JavaScript](https://opentelemetry.io/docs/zero-code/js/)
- [OpenTelemetry: Traces](https://opentelemetry.io/docs/concepts/signals/traces/)
- [Google SRE Book: Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/)
