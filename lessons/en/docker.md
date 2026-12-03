## Goals

- Write a production multi-stage Dockerfile for a NestJS app: small, fast to build thanks to caching, running as non-root.
- Understand layer caching, `.dockerignore` and how to choose a base image (`slim`, `alpine`, distroless).
- Grasp the PID 1 and signal problem, so graceful shutdown actually runs during deploys.
- Set up a dev environment with `docker compose`, using Postgres (pgvector) and Redis.

## Concepts

### Images, layers and cache

Each instruction (`FROM`, `COPY`, `RUN`...) creates a **layer**. When you rebuild, Docker reuses the old layers up to the **first instruction whose inputs changed**. From that point on, every layer after it has to be rebuilt.

That is why instruction order matters so much. Copy `package.json` and `package-lock.json`, run `npm ci`, **and only then** `COPY . .`. When you edit code, only the build layer reruns. `node_modules` is reinstalled only when dependencies change.

### Multi-stage builds

- **Build stage**: needs devDependencies (TypeScript, `@nestjs/cli`) to compile into `dist/`.
- **Runtime stage**: needs only `dist/`, the production dependencies and Node.

The final image contains only what is brought in with `COPY --from=build`. No TS source, no compiler, no npm cache. The image is many times smaller, has fewer vulnerabilities and pulls faster when autoscaling.

### Choosing a base image

| Image | Pros | Cons |
|---|---|---|
| `node:22` | Has all the build tools (python, g++) | Very heavy, many CVEs; use only as a build stage if you need to compile native modules |
| `node:22-slim` | Debian/glibc, small, good native module compatibility | Missing `curl`, `ps`... |
| `node:22-alpine` | Smallest | Uses musl instead of glibc. Native modules (`bcrypt`, `sharp`, Prisma's engine) need separate musl binaries or must be rebuilt. Occasional differences in DNS behavior and performance |
| Distroless (`gcr.io/distroless/nodejs22-debian12`) | No shell, minimal attack surface | Hard to debug, can't `exec` into it |

A sensible default: **`node:22-slim`**. In production, pin more precisely (for example `node:22.18-slim` or pin by digest) so builds are reproducible.

### NODE_ENV=production

- When `NODE_ENV=production`, `npm ci` **automatically skips devDependencies**. So set this variable only in the runtime stage. Set it in the build stage and `tsc` won't be there to build.
- Many libraries (Express, loggers) change behavior based on this variable: view caching, hiding stack traces in error responses.

### PID 1 and signals

On deploy, `docker stop` or Kubernetes sends **SIGTERM** to PID 1 in the container, waits for a grace period (10s by default with Docker, 30s with K8s), then sends **SIGKILL**.

- **The kernel treats PID 1 specially**: any signal for which PID 1 has not registered a handler is **ignored** instead of getting the default behavior (exit). Node does not register a SIGTERM handler on its own. So `node dist/main.js` running as PID 1 without `process.on('SIGTERM')` (or Nest's `app.enableShutdownHooks()`) ignores SIGTERM, waits out the timeout, and then gets SIGKILLed mid-flight.
- **Shell form** `CMD node dist/main.js` actually runs `/bin/sh -c "node dist/main.js"`. Then PID 1 is `sh`, and `sh` does not forward signals to its child. Always use **exec form**: `CMD ["node", "dist/main.js"]`.
- **`CMD ["npm", "start"]`** adds the layers `npm → sh → node`. SIGTERM has to pass through each layer, and whether it is forwarded depends on the npm version and the shell, so it is unreliable. npm also costs extra RAM and prints spurious error logs when killed. Call `node` directly.
- **Init process**: `docker run --init` or install `tini` as the ENTRYPOINT. Tini runs as PID 1, forwards signals to Node and reaps zombie processes (important if the app spawns child processes). Kubernetes has no `--init`, so install tini into the image.

Closing the server, closing DB connections and finishing in-flight requests are covered in the Process lifecycle and graceful shutdown lesson.

### HEALTHCHECK

`HEALTHCHECK` tells Docker and Compose whether the container is healthy. The example below assumes the app has a `/health` endpoint (see the graceful shutdown lesson). The `slim` image has no `curl`, so use the `fetch` built into Node 22. Note that **Kubernetes ignores `HEALTHCHECK`** and uses its own liveness/readiness probes.

## Examples

`.dockerignore` (placed next to the Dockerfile). Without this file, a `node_modules` built on macOS and your `.env` file get copied into the image:

```text
node_modules
dist
coverage
.git
.github
*.log
.env*
!.env.example
Dockerfile
docker-compose*.yml
```

`Dockerfile` for a NestJS app (builds to `dist/main.js`):

```dockerfile
# syntax=docker/dockerfile:1

# ---------- Stage 1: build ----------
FROM node:22-slim AS build
WORKDIR /app

# Copy only the manifests first → the npm ci layer stays cached until the lockfile changes
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

COPY . .
RUN npm run build \
 && npm prune --omit=dev

# ---------- Stage 2: runtime ----------
FROM node:22-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV NODE_OPTIONS=--max-old-space-size=384
WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

# The official node image ships with a "node" user (uid 1000)
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
```

Build and run (512MB memory limit, 384MB heap following the ~75% rule from the Node internals lesson):

```bash
docker build -t legal-api .
docker run --rm -p 3000:3000 -m 512m --env-file .env legal-api
docker image ls legal-api   # compare the size with a single-stage build
```

For even better caching, split out an additional `prod-deps` stage that runs `npm ci --omit=dev` from the lockfile alone. Then editing code does not trigger the prune step again.

`docker-compose.yml` for dev. Usually only Postgres and Redis run in Docker, while the API runs on your machine (`npm run start:dev`) for fast hot reload:

```yaml
services:
  postgres:
    image: pgvector/pgvector:pg16
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: legal
    ports: ['5432:5432']
    volumes: ['pgdata:/var/lib/postgresql/data']
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U app -d legal']
      interval: 5s
      timeout: 3s
      retries: 10

  redis:
    image: redis:7-alpine
    ports: ['6379:6379']
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      retries: 10

  api:
    build: .
    profiles: ['full'] # only runs with: docker compose --profile full up
    ports: ['3000:3000']
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/legal # the service name, not localhost
      REDIS_URL: redis://redis:6379
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }

volumes:
  pgdata:
```

```bash
docker compose up -d                 # postgres + redis only
docker compose --profile full up -d  # including the api in a container
docker compose down -v               # also deletes the data volume
```

## Common mistakes

- **`COPY . .` before `npm ci`.** Every one-line code edit reinstalls all dependencies, adding minutes to CI.
- **No `.dockerignore`.** The macOS `node_modules` (native binaries for the wrong architecture) overwrites the Linux one, and `.env` with its secrets leaks into the image.
- **`CMD npm start` or shell form.** `docker stop` takes exactly 10 seconds and then SIGKILLs, in-flight requests are cut off, and users see a 502 on every deploy.
- **Setting `NODE_ENV=production` in the build stage**, so `npm ci` drops TypeScript and `nest build` fails.
- **Passing secrets through `ARG`/`ENV` in the Dockerfile.** The value stays in the image metadata forever (`docker history`). For build-time secrets use `RUN --mount=type=secret`; for runtime secrets pass them via env or a secret manager.
- **Running as root.** If there is an RCE vulnerability, the attacker has root inside the container and finds it easier to escape to the host.
- **Building on an Apple Silicon Mac (arm64) and deploying to an amd64 server.** The image won't run. Use `docker buildx build --platform linux/amd64` or build in CI.
- **Using `localhost` inside a container to reach the DB.** `localhost` points back at that very container. In Compose, use the service name.

## Interview questions

**1. Why use a multi-stage build? How do you optimize size and build time?**

> Hint: It separates the build environment (devDeps, compiler) from the runtime. The final image contains only `dist` and the production dependencies, so it is smaller, has fewer CVEs and pulls faster when scaling. Build time: order the layers from least to most frequently changed (manifest → `npm ci` → source), use `.dockerignore`, a cache mount for `~/.npm`, and layer caching in CI (`cache-from: type=gha`). Size: a `slim`/distroless base, `npm prune --omit=dev`, and not copying unnecessary files.

**2. Why is `CMD ["npm", "start"]` an anti-pattern? What is special about PID 1?**

> Hint: PID 1 has no default behavior for signals: without a registered handler, SIGTERM is ignored. npm and sh add intermediate layers, and signal forwarding through them is unreliable, so the app never receives SIGTERM, gets SIGKILLed after the grace period and loses in-flight requests. The right way: exec form `CMD ["node", "dist/main.js"]`, tini (or `--init`) as PID 1, and the app handling SIGTERM itself: stop accepting requests, wait for in-flight ones, close the DB, then exit.

**3. Alpine or slim for Node?**

> Hint: Alpine is smaller but uses musl. Native modules need separate builds, some have bugs or different performance, and the DNS resolver differs from glibc. Debian slim is a bit larger but more compatible. Default to slim. Choose Alpine only when there are no native modules and you have tested thoroughly. For maximum security use distroless, accepting that it is harder to debug.

**4. How do you avoid leaking secrets into an image?**

> Hint: `.dockerignore` excludes `.env`. Don't use `ARG`/`ENV` for secrets because they end up in layers and history. When a build needs a token (a private npm registry), use `RUN --mount=type=secret`. At runtime, inject through the orchestrator's env or a secret manager (AWS Secrets Manager, Vault). Scan images (`docker scout cves`, Trivy) in CI.

**5. Every rolling deploy, a few requests return 502. What do you suspect?**

> Hint: (1) The app does not receive or handle SIGTERM (npm start, shell form), so it gets SIGKILLed. (2) The load balancer keeps sending traffic to a pod that is shutting down: the readiness probe must fail immediately on SIGTERM, plus a few seconds of waiting (preStop) before closing the server. (3) Node's `keepAliveTimeout` is lower than the LB's idle timeout. (4) The grace period is shorter than the longest request. Check the shutdown logs and how long `docker stop` takes.

## Exercises

1. Write a single-stage Dockerfile (`FROM node:22`, `COPY . .`, `npm install`, `npm run build`) alongside the multi-stage one above. Compare `docker image ls` and the rebuild time after editing a file in `src/`.
2. Build with `docker build --progress=plain .` and point out which layers are `CACHED` after editing code and after adding a dependency.
3. Add a `process.on('SIGTERM', ...)` that logs. Compare `time docker stop <id>` between `CMD ["npm", "start"]`, shell form, and exec form + tini.
4. Run `docker compose up -d`, point the app on your machine at the Postgres and Redis in Compose, then run the whole API with `--profile full`.
5. Deliberately add `ARG API_KEY` and `ENV API_KEY=$API_KEY` to the Dockerfile, build, then recover the secret with `docker history --no-trunc`.

## Further reading

- [Docker: Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)
- [Docker: Build cache](https://docs.docker.com/build/cache/)
- [Docker: Dockerfile reference](https://docs.docker.com/reference/dockerfile/)
- [Docker: Build secrets](https://docs.docker.com/build/building/secrets/)
- [Docker Compose: Control startup order](https://docs.docker.com/compose/how-tos/startup-order/)
- [Node.js Docker image: Best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)
