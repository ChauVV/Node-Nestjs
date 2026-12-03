## Mục tiêu

- Viết Dockerfile multi-stage production cho app NestJS: nhỏ, build nhanh nhờ cache, chạy non-root.
- Hiểu layer caching, `.dockerignore` và cách chọn base image (`slim`, `alpine`, distroless).
- Nắm vấn đề PID 1 và signal, để graceful shutdown thật sự chạy khi deploy.
- Dựng môi trường dev bằng `docker compose` với Postgres (pgvector) và Redis.

## Khái niệm

### Image, layer và cache

Mỗi instruction (`FROM`, `COPY`, `RUN`...) tạo ra một **layer**. Khi build lại, Docker dùng lại layer cũ cho tới instruction **đầu tiên có input thay đổi**. Từ đó trở đi, mọi layer phía sau đều phải build lại.

Vì vậy thứ tự instruction rất quan trọng. Copy `package.json` và `package-lock.json`, chạy `npm ci`, **rồi mới** `COPY . .`. Sửa code thì chỉ layer build chạy lại. Chỉ khi đổi dependency thì mới phải cài lại `node_modules`.

### Multi-stage build

- **Stage build**: cần devDependencies (TypeScript, `@nestjs/cli`) để compile ra `dist/`.
- **Stage runtime**: chỉ cần `dist/`, dependency production và Node.

Image cuối chỉ chứa những gì được `COPY --from=build`. Không có source TS, không có compiler, không có cache npm. Image nhỏ hơn nhiều lần, ít lỗ hổng hơn và pull nhanh hơn khi autoscale.

### Chọn base image

| Image | Ưu | Nhược |
|---|---|---|
| `node:22` | Đủ công cụ build (python, g++) | Rất nặng, nhiều CVE, chỉ nên dùng làm stage build nếu cần compile native |
| `node:22-slim` | Debian/glibc, nhỏ, tương thích tốt với native module | Thiếu `curl`, `ps`... |
| `node:22-alpine` | Nhỏ nhất | Dùng musl thay vì glibc. Native module (`bcrypt`, `sharp`, engine của Prisma) cần binary riêng cho musl hoặc phải build lại. Thỉnh thoảng có khác biệt về DNS và hiệu năng |
| Distroless (`gcr.io/distroless/nodejs22-debian12`) | Không shell, attack surface tối thiểu | Debug khó, không `exec` vào được |

Lựa chọn mặc định hợp lý: **`node:22-slim`**. Ở production nên pin cụ thể hơn (ví dụ `node:22.18-slim` hoặc pin theo digest) để build có thể tái lập.

### NODE_ENV=production

- Khi `NODE_ENV=production`, `npm ci` **tự bỏ devDependencies**. Vì vậy chỉ đặt biến này ở stage runtime. Đặt ở stage build thì không có `tsc` để build.
- Nhiều thư viện (Express, các logger) đổi hành vi theo biến này: cache view, ẩn stack trace trong response lỗi.

### PID 1 và signal

Khi deploy, `docker stop` hoặc Kubernetes gửi **SIGTERM** tới PID 1 trong container, chờ một khoảng (mặc định 10s với Docker, 30s với K8s) rồi gửi **SIGKILL**.

- **Kernel đối xử đặc biệt với PID 1**: signal nào PID 1 không tự đăng ký handler thì bị **bỏ qua** thay vì dùng hành vi mặc định (thoát). Node không tự đăng ký handler cho SIGTERM. Vì vậy `node dist/main.js` chạy làm PID 1 mà không có `process.on('SIGTERM')` (hoặc `app.enableShutdownHooks()` của Nest) sẽ phớt lờ SIGTERM, đợi hết thời gian rồi bị SIGKILL giữa chừng.
- **Shell form** `CMD node dist/main.js` thực chất chạy `/bin/sh -c "node dist/main.js"`. Lúc đó PID 1 là `sh`, và `sh` không chuyển tiếp signal cho con. Luôn dùng **exec form**: `CMD ["node", "dist/main.js"]`.
- **`CMD ["npm", "start"]`** thêm các tầng `npm → sh → node`. SIGTERM phải đi qua từng tầng, và việc chuyển tiếp phụ thuộc version npm và shell nên không đáng tin. npm còn tốn thêm RAM và in log lỗi thừa khi bị kill. Hãy gọi thẳng `node`.
- **Init process**: `docker run --init` hoặc cài `tini` làm ENTRYPOINT. Tini làm PID 1, chuyển tiếp signal cho Node và dọn zombie process (quan trọng nếu app spawn child process). Kubernetes không có `--init`, nên hãy cài tini sẵn trong image.

Phần đóng server, đóng kết nối DB và xử lý nốt request đang chạy được trình bày trong bài Vòng đời process, graceful shutdown.

### HEALTHCHECK

`HEALTHCHECK` cho Docker và Compose biết container còn khoẻ không. Ví dụ dưới giả định app có endpoint `/health` (xem bài graceful shutdown). Image `slim` không có `curl`, nên dùng `fetch` có sẵn trong Node 22. Lưu ý **Kubernetes bỏ qua `HEALTHCHECK`** và dùng liveness/readiness probe riêng.

## Ví dụ

`.dockerignore` (đặt cạnh Dockerfile). Thiếu file này, `node_modules` build trên macOS và file `.env` sẽ bị copy vào image:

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

`Dockerfile` cho app NestJS (build ra `dist/main.js`):

```dockerfile
# syntax=docker/dockerfile:1

# ---------- Stage 1: build ----------
FROM node:22-slim AS build
WORKDIR /app

# Chỉ copy manifest trước → layer npm ci được cache tới khi lockfile đổi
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

# Image node chính thức có sẵn user "node" (uid 1000)
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
```

Build và chạy (memory limit 512MB, heap 384MB theo quy tắc ~75% ở bài Node internals):

```bash
docker build -t legal-api .
docker run --rm -p 3000:3000 -m 512m --env-file .env legal-api
docker image ls legal-api   # so sánh kích thước với bản single-stage
```

Muốn cache tốt hơn nữa, tách thêm một stage `prod-deps` chạy `npm ci --omit=dev` chỉ từ lockfile. Khi đó sửa code không làm bước prune chạy lại.

`docker-compose.yml` cho dev. Thường chỉ chạy Postgres và Redis trong Docker, còn API chạy trên máy (`npm run start:dev`) để hot reload nhanh:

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
    profiles: ['full'] # chỉ chạy khi: docker compose --profile full up
    ports: ['3000:3000']
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/legal # tên service, không phải localhost
      REDIS_URL: redis://redis:6379
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }

volumes:
  pgdata:
```

```bash
docker compose up -d                 # chỉ postgres + redis
docker compose --profile full up -d  # cả api trong container
docker compose down -v               # xoá luôn volume dữ liệu
```

## Lỗi thường gặp

- **`COPY . .` trước `npm ci`.** Mỗi lần sửa một dòng code là cài lại toàn bộ dependency, CI chậm thêm vài phút.
- **Không có `.dockerignore`.** `node_modules` của macOS (binary native sai kiến trúc) đè lên bản Linux, `.env` chứa secret lọt vào image.
- **`CMD npm start` hoặc shell form.** `docker stop` mất đúng 10 giây rồi SIGKILL, request đang chạy bị cắt ngang, user thấy 502 ở mỗi lần deploy.
- **Đặt `NODE_ENV=production` ở stage build**, nên `npm ci` bỏ TypeScript và `nest build` fail.
- **Truyền secret qua `ARG`/`ENV` trong Dockerfile.** Giá trị nằm vĩnh viễn trong metadata của image (`docker history`). Secret lúc build thì dùng `RUN --mount=type=secret`, secret lúc chạy thì truyền qua env hoặc secret manager.
- **Chạy bằng root.** Nếu có lỗ hổng RCE, kẻ tấn công có quyền root trong container, và dễ thoát ra host hơn.
- **Build trên Mac Apple Silicon (arm64) rồi deploy lên server amd64.** Image không chạy được. Dùng `docker buildx build --platform linux/amd64` hoặc build trong CI.
- **Dùng `localhost` trong container để gọi DB.** `localhost` trỏ về chính container đó. Trong Compose, hãy dùng tên service.

## Câu hỏi phỏng vấn

**1. Vì sao dùng multi-stage build? Bạn tối ưu kích thước và thời gian build thế nào?**

> Gợi ý: Tách môi trường build (devDeps, compiler) khỏi runtime. Image cuối chỉ có `dist` và dependency production, nên nhỏ hơn, ít CVE hơn, pull nhanh hơn khi scale. Thời gian build: sắp lớp từ ít thay đổi tới hay thay đổi (manifest → `npm ci` → source), dùng `.dockerignore`, cache mount cho `~/.npm`, cache layer trong CI (`cache-from: type=gha`). Kích thước: base `slim`/distroless, `npm prune --omit=dev`, không copy file thừa.

**2. Vì sao `CMD ["npm", "start"]` là anti-pattern? PID 1 có gì đặc biệt?**

> Gợi ý: PID 1 không có hành vi mặc định cho signal: không đăng ký handler thì SIGTERM bị bỏ qua. npm và sh thêm tầng trung gian, việc chuyển tiếp signal không đáng tin, nên app không nhận được SIGTERM, bị SIGKILL sau grace period và mất request đang xử lý. Cách đúng: exec form `CMD ["node", "dist/main.js"]`, tini (hoặc `--init`) làm PID 1, và app tự xử lý SIGTERM: ngừng nhận request, chờ request đang chạy, đóng DB, rồi exit.

**3. Alpine hay slim cho Node?**

> Gợi ý: Alpine nhỏ hơn nhưng dùng musl. Native module cần build riêng, một số có bug hoặc hiệu năng khác, DNS resolver cũng khác glibc. Debian slim lớn hơn một chút nhưng tương thích tốt hơn. Mặc định chọn slim. Alpine chỉ chọn khi không có native module và đã test kỹ. Cần bảo mật tối đa thì distroless, chấp nhận khó debug.

**4. Làm sao để không lộ secret trong image?**

> Gợi ý: `.dockerignore` loại `.env`. Không dùng `ARG`/`ENV` cho secret vì nằm trong layer và history. Build cần token (npm private registry) thì dùng `RUN --mount=type=secret`. Runtime thì inject qua env của orchestrator hoặc secret manager (AWS Secrets Manager, Vault). Scan image (`docker scout cves`, Trivy) trong CI.

**5. Mỗi lần rolling deploy, vài request trả 502. Bạn nghi điều gì?**

> Gợi ý: (1) App không nhận hoặc không xử lý SIGTERM (npm start, shell form) nên bị SIGKILL. (2) Load balancer vẫn gửi traffic tới pod đang tắt: cần readiness probe fail ngay khi nhận SIGTERM, cộng thêm vài giây chờ (preStop) trước khi đóng server. (3) `keepAliveTimeout` của Node nhỏ hơn idle timeout của LB. (4) Grace period ngắn hơn request dài nhất. Kiểm tra log shutdown và thời gian `docker stop`.

## Bài tập

1. Viết Dockerfile single-stage (`FROM node:22`, `COPY . .`, `npm install`, `npm run build`) và bản multi-stage ở trên. So sánh `docker image ls` và thời gian build lại sau khi sửa một file trong `src/`.
2. Build với `docker build --progress=plain .` và chỉ ra layer nào `CACHED` sau khi sửa code và sau khi thêm một dependency.
3. Thêm `process.on('SIGTERM', ...)` in log. So sánh `time docker stop <id>` giữa `CMD ["npm", "start"]`, shell form và exec form + tini.
4. Chạy `docker compose up -d`, trỏ app trên máy vào Postgres và Redis trong Compose, rồi chạy cả API bằng `--profile full`.
5. Cố ý thêm `ARG API_KEY` và `ENV API_KEY=$API_KEY` vào Dockerfile, build, rồi tìm lại secret bằng `docker history --no-trunc`.

## Đọc thêm

- [Docker: Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)
- [Docker: Build cache](https://docs.docker.com/build/cache/)
- [Docker: Dockerfile reference](https://docs.docker.com/reference/dockerfile/)
- [Docker: Build secrets](https://docs.docker.com/build/building/secrets/)
- [Docker Compose: Control startup order](https://docs.docker.com/compose/how-tos/startup-order/)
- [Node.js Docker image: Best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)
