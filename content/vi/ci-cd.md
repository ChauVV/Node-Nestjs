## Mục tiêu

- Phân biệt CI, Continuous Delivery và Continuous Deployment.
- Viết workflow GitHub Actions cho repo NestJS: lint, typecheck, test với Postgres thật, build, chạy trên nhiều version Node.
- Build và push Docker image lên registry khi merge vào `main`.
- Bảo vệ pipeline: branch protection, secrets, quyền tối thiểu, OIDC.

## Khái niệm

### CI và CD

- **CI (Continuous Integration)**: mỗi push hoặc PR đều được build và test tự động. Mục tiêu là `main` luôn ở trạng thái xanh.
- **Continuous Delivery**: mỗi commit trên `main` tạo ra một artifact (Docker image) **sẵn sàng** deploy. Bước đưa lên production vẫn cần một người bấm nút.
- **Continuous Deployment**: bỏ luôn nút bấm. Qua hết check là tự lên production. Cách này cần test tốt, feature flag và rollback nhanh.

### Cấu trúc GitHub Actions

| Khái niệm | Ý nghĩa |
|---|---|
| **Workflow** | File YAML trong `.github/workflows/`, kích hoạt bởi `on:` (push, pull_request, schedule, workflow_dispatch) |
| **Job** | Chạy trên một runner riêng (máy ảo sạch). Các job mặc định chạy song song; dùng `needs:` để nối thứ tự |
| **Step** | Hoặc `uses:` một action, hoặc `run:` một lệnh shell. Các step trong cùng job dùng chung filesystem |
| **Matrix** | Nhân một job thành nhiều bản theo biến, ví dụ nhiều version Node |
| **Service container** | Container chạy kèm job (Postgres, Redis) để chạy integration test |

### Những điểm senior cần nắm

- **Cache**: `actions/setup-node` với `cache: npm` cache thư mục `~/.npm`, key theo hash của `package-lock.json`. **Không cache `node_modules`**, vì `npm ci` luôn xoá nó và cài lại từ cache, nhanh và tái lập được.
- **Service container**: job chạy thẳng trên runner thì truy cập service qua `localhost` và port đã map. Nếu job chạy trong `container:` thì truy cập bằng tên service.
- **Matrix**: với library thì test mọi version Node bạn hỗ trợ. Với app thì thường chỉ cần version production, cộng thêm version LTS kế tiếp để chuẩn bị nâng cấp.
- **Secrets**: `${{ secrets.X }}` được mask trong log. Secret **không được truyền** cho workflow chạy từ PR của fork. **Environment** (ví dụ `production`) cho phép gắn secret riêng và bắt buộc có người duyệt trước khi job chạy.
- **`GITHUB_TOKEN`** được cấp tự động cho mỗi run. Khai báo `permissions:` tối thiểu, chỉ mở `packages: write` cho job push image.
- **OIDC**: deploy lên AWS/GCP/Azure bằng `permissions: id-token: write` và trust policy phía cloud. Không cần lưu access key dài hạn trong secrets.
- **Branch protection / rulesets**: bắt buộc qua PR, bắt buộc pass các status check (theo tên job), cấm force-push lên `main`.

## Ví dụ

`.github/workflows/ci.yml`:

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]

# Push mới lên cùng branch → huỷ run cũ, tiết kiệm phút chạy
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24] # version production + LTS kế tiếp
    services:
      postgres:
        image: pgvector/pgvector:pg16
        env:
          POSTGRES_USER: test
          POSTGRES_PASSWORD: test
          POSTGRES_DB: legal_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U test"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 10
    env:
      DATABASE_URL: postgres://test:test@localhost:5432/legal_test
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npx tsc --noEmit
      - run: npm test
      - run: npm run test:e2e
      - run: npm run build

  docker:
    needs: test
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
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
      - id: meta
        uses: docker/metadata-action@v5
        with:
          images: ghcr.io/${{ github.repository }}
          tags: |
            type=sha
            type=raw,value=latest
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          tags: ${{ steps.meta.outputs.tags }}
          labels: ${{ steps.meta.outputs.labels }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

Giải thích các quyết định:

- `fail-fast: false`: Node 24 fail thì vẫn xem được kết quả của Node 22, biết lỗi do version hay do code.
- Lint và typecheck chạy trước test vì rẻ hơn, nên fail sớm hơn. Repo lớn có thể tách thành job riêng để chạy song song.
- `docker/metadata-action` tạo tag `sha-<commit ngắn>` (bất biến, dùng để deploy và rollback) cùng tag `latest`. Nó cũng tự chuyển tên repo sang chữ thường, vì GHCR không chấp nhận chữ hoa.
- `cache-from/to: type=gha` lưu layer Docker vào cache của GitHub Actions, nên build lần sau chỉ chạy lại layer bị đổi.

Bước deploy phụ thuộc platform (Kubernetes, ECS, Cloud Run, Fly...). Khung chung là một job `needs: docker` gắn với `environment: production` để có duyệt tay và secret riêng. Job này deploy đúng tag `sha-...` vừa build, chạy migration **tương thích ngược** trước, rồi rolling update.

```yaml
  deploy:
    needs: docker
    runs-on: ubuntu-latest
    environment: production # cấu hình required reviewers trong Settings → Environments
    permissions:
      id-token: write # OIDC tới cloud, không dùng access key dài hạn
      contents: read
    steps:
      - run: echo "Deploy ghcr.io/${{ github.repository }}:sha-${GITHUB_SHA::7}" # thay bằng lệnh deploy thật
```

Cuối cùng, vào **Settings → Rules → Rulesets** (hoặc Branch protection) cho `main`: bắt buộc PR, bắt buộc pass check `test (22)` và `test (24)`, bắt buộc branch phải cập nhật với `main`, chặn force-push.

## Lỗi thường gặp

- **`npm install` trong CI.** Lockfile có thể bị cập nhật, build không tái lập được. Luôn dùng `npm ci`.
- **Cache `node_modules` bằng `actions/cache`** dùng chung giữa các OS và version Node. Binary native sai, gây lỗi khó hiểu.
- **Test DB không chờ healthcheck**, nên test flaky "connection refused" ở lần chạy đầu.
- **`pull_request_target` kèm checkout code của PR.** Code của người lạ chạy với secret và token có quyền ghi (lỗ hổng "pwn request").
- **Pin action bên thứ ba theo branch (`@main`).** Ai chiếm được repo đó sẽ chạy code trong pipeline của bạn. Hãy pin theo major (`@v4`) cho action chính thức và theo commit SHA cho action ít tin cậy. Bật Dependabot cho ecosystem `github-actions` để cập nhật.
- **Chỉ tag `latest`.** Không biết production đang chạy commit nào và không rollback được.
- **Đổi tên job hoặc matrix mà quên cập nhật required check.** Branch protection chờ mãi check `test (20)` không bao giờ chạy, PR bị treo.
- **In secret ra log đã qua biến đổi** (base64, cắt chuỗi). GitHub chỉ mask đúng giá trị gốc.

## Câu hỏi phỏng vấn

**1. Mô tả pipeline CI/CD bạn sẽ dựng cho một Node API.**

> Gợi ý: PR chạy lint, typecheck, unit test, integration test với Postgres thật (service container), build. Required check chặn merge. Merge vào `main` thì build Docker image một lần, tag theo commit SHA, push registry, scan CVE. Deploy staging tự động, chạy smoke test. Production có duyệt tay (environment), migration tương thích ngược, rolling hoặc canary, theo dõi error rate, rollback bằng cách deploy lại SHA cũ. Cùng một image đi qua mọi môi trường, chỉ đổi config.

**2. Làm sao giữ CI nhanh khi repo lớn dần?**

> Gợi ý: Cache npm và Docker layer. Tách job song song (lint, typecheck, test). Chia nhỏ test (`vitest run --shard=1/4` kèm matrix). `concurrency` huỷ run cũ. Path filter, monorepo thì chỉ chạy phần bị ảnh hưởng (Nx/Turborepo). Đẩy e2e nặng sang chạy sau merge hoặc theo lịch. Đo thời gian từng step trước khi tối ưu.

**3. Bạn bảo mật pipeline thế nào?**

> Gợi ý: `permissions` tối thiểu. OIDC thay cho key dài hạn. Environment có reviewer cho production. Không dùng `pull_request_target` với code chưa tin cậy. Pin action và để Dependabot cập nhật. Secret chỉ ở job cần. Scan dependency và image. Branch protection và CODEOWNERS. Artifact ký số hoặc có provenance nếu yêu cầu compliance (legal tech thường có).

**4. Deploy có migration DB thế nào để không downtime và vẫn rollback được?**

> Gợi ý: Expand/contract. Bước 1 thêm cột hoặc bảng mới (nullable), code mới ghi cả hai chỗ. Bước 2 backfill. Bước 3 code chỉ đọc chỗ mới. Bước 4 mới xoá chỗ cũ, ở một release sau. Migration chạy trước khi rollout và phải tương thích với cả version code cũ, vì trong lúc rolling cả hai version cùng chạy. Rollback code thì không cần rollback schema.

**5. Continuous Delivery khác Continuous Deployment thế nào? Khi nào chọn cái nào?**

> Gợi ý: Delivery thì artifact luôn sẵn sàng nhưng có người bấm deploy. Deployment thì tự động hoàn toàn. Deployment cần test coverage tốt, observability, feature flag, rollback tự động. Với legal tech (dữ liệu nhạy cảm, khách hàng doanh nghiệp, có thể có yêu cầu audit) thường chọn Delivery cho production và Deployment cho staging.

## Bài tập

1. Thêm `ci.yml` vào repo, mở một PR và xem các job chạy. Cố ý làm một test fail để thấy PR bị chặn.
2. Bật ruleset cho `main` với required check. Đổi matrix và quan sát tên check thay đổi.
3. Viết một test e2e thật sự ghi vào Postgres trong service container (chạy migration trước khi test).
4. Merge vào `main`, kiểm tra image trên GHCR, rồi `docker pull` tag `sha-...` về chạy local.
5. Thêm Dependabot (`.github/dependabot.yml`) cho cả `npm` và `github-actions`.

## Đọc thêm

- [GitHub Docs: Workflow syntax for GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
- [GitHub Docs: Building and testing Node.js](https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs)
- [GitHub Docs: Creating PostgreSQL service containers](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)
- [GitHub Docs: Secure use reference (security hardening)](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHub Docs: About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
- [Docker Docs: GitHub Actions](https://docs.docker.com/build/ci/github-actions/)
