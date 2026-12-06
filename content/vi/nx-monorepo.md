## Mục tiêu

- Hiểu monorepo cho frontend + backend mang lại gì và tốn gì.
- Tổ chức workspace Nx với `apps/` và `libs/`, đọc project graph, hiểu inferred task và plugin.
- Dùng cache và `nx affected` để CI chỉ chạy phần bị ảnh hưởng, và biết những lỗi cấu hình làm cache trả kết quả sai.
- Chia sẻ contract, type, util giữa Next.js và NestJS, ép ranh giới module bằng tag.
- Hiểu TS project references so với path alias, build Docker image riêng cho từng app, và so sánh Nx, Turborepo, pnpm workspaces.

## Khái niệm

Bài Kiến trúc ứng dụng NestJS lớn đã nhắc tới monorepo ở mức Nest CLI. Bài này đi sâu vào Nx với một workspace gồm Next.js (web), NestJS (api, worker) và các lib dùng chung, đúng kiểu dự án mà hai bài API type-safe end-to-end và RPC type-safe với tRPC và oRPC cần: schema Zod hay contract nằm ở **một** chỗ, cả hai phía cùng import.

### Vì sao monorepo cho FE + BE

- **Thay đổi nguyên tử**: đổi schema, sửa API và cập nhật frontend trong một PR. CI type-check cả hai phía cùng lúc, nên breaking change lộ ra trước khi merge.
- **Chia sẻ không cần publish**: lib `@acme/contracts` được dùng ngay, không phải tăng version rồi `npm publish`.
- **Một bộ công cụ**: lint, format, test, CI giống nhau cho mọi project.

Cái giá: CI chậm nếu không có cache và affected; quyền truy cập khó tách theo team; dễ sinh ra phụ thuộc chằng chịt nếu không có luật ranh giới. Nx giải quyết hai vấn đề đầu bằng **project graph**, vấn đề sau bằng **module boundary**.

### Bố cục workspace

- `apps/`: thứ được deploy (web, api, worker). App mỏng, chủ yếu ghép các lib lại.
- `libs/`: code dùng chung, chia theo **scope** (web, api, shared) và **type**: `feature` (use case, màn hình), `data-access` (gọi DB hoặc API), `ui` (component), `util` (hàm thuần), `contracts` (schema, type).
- Workspace Nx mới (từ Nx 20) dùng "TS solution setup": mỗi project là một package của pnpm/npm workspaces, có `package.json` riêng, tên kiểu `@acme/contracts`. Thư mục `apps/`, `libs/` hay `packages/` chỉ là quy ước khai báo trong `pnpm-workspace.yaml`.

### Project graph

Nx phân tích `import` trong source và dependency trong `package.json` để dựng đồ thị: `web` phụ thuộc `contracts`, `api` phụ thuộc `contracts` và `api-data-access`... `nx graph` mở đồ thị trên trình duyệt. Mọi thứ khác dựa trên đồ thị này: thứ tự chạy task (build lib trước app), tập project bị ảnh hưởng, và kiểm tra ranh giới.

### Inferred task và plugin

Nx không bắt bạn khai báo target bằng tay. Plugin trong `nx.json` đọc file cấu hình có sẵn và tự sinh task: thấy `next.config.ts` thì có `build`, `dev`; thấy `webpack.config.js` của app Nest thì có `build`, `serve`; thấy `eslint.config.mjs` thì có `lint`; thấy `vitest.config.ts` thì có `test`; thấy `tsconfig.lib.json` thì có `typecheck`. `targetDefaults` đặt mặc định chung (cache, `dependsOn`), còn `package.json` (khoá `nx`) hoặc `project.json` của từng project ghi đè khi cần. Muốn biết task thật sự chạy lệnh gì: `nx show project api`.

### Cache và nx affected

Trước khi chạy một task, Nx tính **hash** từ các input: file source của project (theo `namedInputs`), output của project phụ thuộc, biến môi trường khai báo, phiên bản runtime. Hash đã có trong cache (local hoặc remote) thì Nx phát lại log và khôi phục output thay vì chạy. Remote cache (Nx Cloud hoặc tự host) giúp CI và máy dev dùng chung kết quả.

Cache chỉ đúng khi input khai báo đúng. Các lỗi kinh điển:

- **Biến môi trường không nằm trong input.** `NEXT_PUBLIC_API_URL` được nhúng vào bundle lúc build. Không khai báo `{ "env": "NEXT_PUBLIC_API_URL" }` thì build cho staging lấy lại bản cache của production.
- **`outputs` sai**: cache "hit" nhưng không khôi phục thư mục build, bước Docker sau đó copy thư mục rỗng.
- **Task không hermetic**: test gọi DB hay mạng thật được cache là "pass" dù môi trường đã đổi.

`nx affected -t lint test build` so sánh `base..head` (thường là commit xanh gần nhất trên main, lấy bằng action `nrwl/nx-set-shas`), tìm project có file thay đổi, rồi lan theo đồ thị tới mọi project phụ thuộc chúng. Sửa `libs/contracts` làm `web`, `api`, `worker` cùng bị affected, đúng như mong muốn. CI cần `fetch-depth: 0` để có lịch sử git.

### Thư viện dùng chung

| Lib | Chứa | Không được chứa |
|---|---|---|
| `contracts` | Schema Zod, contract oRPC/ts-rest, type suy ra | `@nestjs/*`, React, Drizzle, `process.env` |
| `shared/util` | Hàm thuần: format tiền, ngày, slug | I/O, framework |
| `api/data-access` | Repository, schema Drizzle | Bất cứ thứ gì frontend import |
| `web/ui` | Component React | Code server |

Lib dùng chung phải **isomorphic**: chạy được cả trong trình duyệt lẫn Node. Lỗi hay gặp nhất là lib `contracts` import một file tiện ích có `process.env.DATABASE_URL`, và giá trị đó (hoặc cả driver `pg`) bị kéo vào bundle của Next.js. Với code chỉ dành cho server ở phía Next.js, thêm `import 'server-only'` để build báo lỗi nếu Client Component import nhầm.

### Ranh giới module bằng tag

Mỗi project có tag, ví dụ `scope:web`, `scope:api`, `scope:shared`, `type:feature`, `type:util`. Rule ESLint `@nx/enforce-module-boundaries` kiểm tra mọi import theo `depConstraints`: project `scope:web` chỉ được import lib `scope:web` hoặc `scope:shared`; `type:util` chỉ được import `type:util`; `bannedExternalImports` cấm lib shared import `@nestjs/*` hay `drizzle-orm`. Rule cũng chặn import vòng và import bằng đường dẫn tương đối xuyên project. Khi AI sinh code, rule này là lưới an toàn rẻ nhất: import sai ranh giới bị chặn ngay ở lint, không cần reviewer phải nhớ kiến trúc.

### TS project references và path alias

- **Path alias** (cách cũ, workspace "integrated"): `tsconfig.base.json` có `paths: { "@acme/contracts": ["libs/contracts/src/index.ts"] }`. Đơn giản, nhưng TypeScript coi cả repo là một chương trình lớn (chậm khi repo lớn), và mọi công cụ khác (Vitest, Jest, webpack) phải cấu hình alias giống hệt.
- **Workspaces + project references** (mặc định từ Nx 20): app khai báo `"@acme/contracts": "workspace:*"` trong `package.json`, package manager tạo symlink, mỗi `tsconfig.json` có `references` tới project nó phụ thuộc, và `tsc -b` build tăng dần. `nx sync` tự cập nhật `references` theo project graph; CI chạy `nx sync:check` để bắt chỗ lệch. Trường `exports` của lib dùng một custom condition (ví dụ `@acme/source`) trỏ tới `src/index.ts`, để IDE và test đọc thẳng source mà không cần build lib trước.

### Build và Docker cho từng app

Mỗi app có image riêng, chỉ chứa thứ nó cần:

- **Next.js**: `output: 'standalone'` tạo thư mục `.next/standalone` có `server.js` và đúng các `node_modules` đã dùng. Trong monorepo, đặt `outputFileTracingRoot` là gốc workspace để Next tìm được lib.
- **NestJS**: webpack (plugin `@nx/webpack`) gom code của app và lib workspace vào `main.js`. Target `prune` (gồm `prune-lockfile` và `copy-workspace-modules` của `@nx/js`) tạo `package.json` và lockfile chỉ chứa dependency production của app, kèm `workspace_modules/` cho lib chưa được bundle.
- Trong CI, chỉ build image cho app bị affected, gắn tag bằng commit SHA.

### Nx, Turborepo hay pnpm workspaces

| | pnpm workspaces | Turborepo | Nx |
|---|---|---|---|
| Liên kết package | Có | Dựa vào workspaces | Dựa vào workspaces (hoặc path alias) |
| Chạy task theo đồ thị | `pnpm -r --filter` | Có, khai báo trong `turbo.json` | Có, phần lớn suy ra từ plugin |
| Cache local/remote | Không | Có | Có |
| Affected | `--filter "...[origin/main]"` | `--affected` | `nx affected`, hiểu cả import trong source |
| Ranh giới module | Không | Không có sẵn | Tag + ESLint rule |
| Generator, plugin framework | Không | Ít | Nhiều (Next, Nest, React, Vite...) |
| Độ phức tạp | Thấp nhất | Thấp | Cao hơn, nhiều khái niệm |

Vài package và một team: pnpm workspaces là đủ. Muốn cache và chạy task nhanh mà ít khái niệm: Turborepo. Nhiều app, nhiều team, cần luật kiến trúc và generator: Nx.

## Ví dụ

Tạo workspace và các project:

```bash
# Tạo workspace TS solution setup với pnpm
npx create-nx-workspace@latest acme --preset=ts --pm=pnpm
cd acme
npx nx add @nx/next && npx nx add @nx/nest
npx nx g @nx/next:app apps/web
npx nx g @nx/nest:app apps/api
npx nx g @nx/js:lib libs/contracts --bundler=tsc --unitTestRunner=vitest
npx nx graph                    # xem đồ thị phụ thuộc
npx nx show project api         # xem các target đã được suy ra
```

```text
acme/
  apps/
    web/          Next.js         tags: scope:web, type:app
    api/          NestJS          tags: scope:api, type:app
    worker/       NestJS (queue)  tags: scope:api, type:app
  libs/
    contracts/    schema Zod      tags: scope:shared, type:contracts
    shared/util/  hàm thuần       tags: scope:shared, type:util
    api/data-access/ Drizzle      tags: scope:api, type:data-access
    web/ui/       component React tags: scope:web, type:ui
  nx.json  pnpm-workspace.yaml  tsconfig.base.json  eslint.config.mjs
```

`nx.json`: plugin sinh task, input dùng chung, và mặc định cho `build`:

```json
{
  "$schema": "./node_modules/nx/schemas/nx-schema.json",
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "production": ["default", "!{projectRoot}/**/*.spec.ts", "!{projectRoot}/vitest.config.*"],
    "sharedGlobals": ["{workspaceRoot}/.github/workflows/ci.yml"]
  },
  "plugins": [
    { "plugin": "@nx/js/typescript", "options": { "typecheck": { "targetName": "typecheck" }, "build": { "targetName": "build" } } },
    { "plugin": "@nx/next/plugin", "options": { "buildTargetName": "build", "devTargetName": "dev" } },
    { "plugin": "@nx/webpack/plugin", "options": { "buildTargetName": "build", "serveTargetName": "serve" } },
    { "plugin": "@nx/eslint/plugin", "options": { "targetName": "lint" } },
    { "plugin": "@nx/vitest", "options": { "testTargetName": "test" } }
  ],
  "targetDefaults": {
    "build": {
      "dependsOn": ["^build"],
      "inputs": ["production", "^production", { "env": "NEXT_PUBLIC_API_URL" }],
      "cache": true
    }
  }
}
```

`package.json` của lib `contracts`: tag cho Nx, và `exports` có custom condition để đọc source khi dev. App dùng nó bằng `"@acme/contracts": "workspace:*"`:

```json
{
  "name": "@acme/contracts",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": {
    ".": {
      "@acme/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js",
      "default": "./dist/index.js"
    }
  },
  "dependencies": { "zod": "^4.6.0" },
  "nx": { "tags": ["scope:shared", "type:contracts"] }
}
```

Luật ranh giới:

```js
// eslint.config.mjs
import nx from '@nx/eslint-plugin';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@nx/enforce-module-boundaries': ['error', {
        enforceBuildableLibDependency: true,
        depConstraints: [
          { sourceTag: 'scope:shared', onlyDependOnLibsWithTags: ['scope:shared'],
            bannedExternalImports: ['@nestjs/*', 'drizzle-orm*', 'pg', 'react', 'next*'] },
          { sourceTag: 'scope:web', onlyDependOnLibsWithTags: ['scope:web', 'scope:shared'],
            bannedExternalImports: ['@nestjs/*', 'drizzle-orm*', 'pg'] },
          { sourceTag: 'scope:api', onlyDependOnLibsWithTags: ['scope:api', 'scope:shared'] },
          { sourceTag: 'type:util', onlyDependOnLibsWithTags: ['type:util'] },
          { sourceTag: 'type:contracts', onlyDependOnLibsWithTags: ['type:contracts', 'type:util'] },
        ],
      }],
    },
  },
];
```

CI chỉ chạy phần bị ảnh hưởng:

```yaml
# .github/workflows/ci.yml
name: CI
on: [pull_request]
jobs:
  main:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }         # affected cần lịch sử git
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - uses: nrwl/nx-set-shas@v4        # NX_BASE = commit xanh gần nhất trên main
      - run: pnpm nx sync:check          # project references khớp project graph
      - run: pnpm nx affected -t lint typecheck test build
```

Image cho API, build sau khi chạy `nx run api:prune` (build context là `apps/api`):

```dockerfile
# apps/api/Dockerfile
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY dist .
RUN corepack enable && pnpm install --prod --frozen-lockfile
USER node
CMD ["node", "main.js"]
```

Image cho web dùng `output: 'standalone'`, build context là gốc workspace:

```dockerfile
# apps/web/Dockerfile
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY apps/web/.next/standalone ./
COPY apps/web/.next/static ./apps/web/.next/static
COPY apps/web/public ./apps/web/public
USER node
CMD ["node", "apps/web/server.js"]
```

## Lỗi thường gặp

- **Lib `contracts` import code server** (Drizzle, `@nestjs/common`, `process.env`). Bundle của Next.js phình to, lộ biến môi trường, hoặc build hỏng. Đặt `bannedExternalImports` cho tag `scope:shared`.
- **Biến môi trường ảnh hưởng build nhưng không có trong `inputs`.** Cache trả về bản build với URL API của môi trường khác. Khai báo `{ "env": "..." }` cho mọi biến được nhúng lúc build.
- **CI checkout nông** (`fetch-depth: 1`) hoặc không có `nx-set-shas`. `nx affected` không tìm được base, hoặc so với commit sai và bỏ sót project.
- **Import bằng đường dẫn tương đối xuyên project** (`../../../libs/contracts/src/x`). Bỏ qua `exports` của lib, phá ranh giới, và đồ thị có thể không thấy phụ thuộc. Luôn import bằng tên package.
- **Tắt rule module boundary bằng `eslint-disable`** khi AI sinh code vi phạm. Sửa kiến trúc (chuyển code sang lib đúng scope) chứ không tắt rule.
- **Một Dockerfile build cả repo** rồi copy toàn bộ `node_modules`. Image vài GB, chứa cả devDependency và code của app khác. Dùng `prune` cho Nest và `standalone` cho Next.
- **Quên chạy `nx sync`** sau khi thêm dependency giữa hai project. `tsc -b` báo lỗi khó hiểu ở CI vì `references` thiếu project mới.
- **Cập nhật Nx bằng tay, lệch version giữa các gói `@nx/*`.** Dùng `nx migrate latest` rồi `nx migrate --run-migrations`. Ghim version và dùng lockfile: các gói build tool từng bị tấn công chuỗi cung ứng, với bản độc hại chạy script lúc cài để đánh cắp secret.

## Câu hỏi phỏng vấn

**1. Vì sao đặt Next.js và NestJS trong cùng một monorepo? Cái giá là gì?**

> Gợi ý: Thay đổi nguyên tử (schema, API, UI trong một PR, CI type-check cả hai phía), chia sẻ contract và util không cần publish, một bộ công cụ. Cái giá: CI chậm nếu thiếu cache/affected, phụ thuộc chằng chịt nếu thiếu luật ranh giới, khó tách quyền theo team, deploy cùng nhịp dễ khiến quên version skew. Nx giảm chi phí bằng project graph, cache, affected và module boundary.

**2. `nx affected` và cache hoạt động thế nào? Điều gì làm cache sai?**

> Gợi ý: Affected so `base..head`, tìm project có file thay đổi rồi lan theo đồ thị tới project phụ thuộc. Cache tính hash từ input (file theo `namedInputs`, output của dependency, env khai báo, runtime), hit thì phát lại log và khôi phục output. Sai khi: env ảnh hưởng build không có trong input, `outputs` khai báo thiếu, task không hermetic (gọi DB, mạng, thời gian). Remote cache cần token chỉ đọc cho PR không tin cậy.

**3. Bạn ép ranh giới giữa frontend, backend và lib dùng chung thế nào?**

> Gợi ý: Gắn tag theo scope và type, cấu hình `@nx/enforce-module-boundaries` với `depConstraints` (`onlyDependOnLibsWithTags`) và `bannedExternalImports` (lib shared không được import `@nestjs/*`, Drizzle, React). Rule chạy trong lint ở CI. Thêm `server-only` cho code chỉ chạy server ở Next.js. Lib shared phải isomorphic và không đọc `process.env`.

**4. Path alias trong `tsconfig.base.json` và TS project references khác nhau thế nào?**

> Gợi ý: Path alias: một chương trình TS lớn, đơn giản, nhưng chậm khi repo lớn và mọi công cụ phải cấu hình alias. Project references + workspaces: mỗi project là một package có `tsconfig` riêng với `references`, `tsc -b` build tăng dần, package manager tạo symlink, công cụ khác hiểu theo chuẩn Node. Nx giữ `references` đồng bộ với đồ thị bằng `nx sync`, và custom condition trong `exports` cho phép đọc source khi dev.

**5. Nx, Turborepo hay pnpm workspaces: bạn chọn thế nào?**

> Gợi ý: pnpm workspaces chỉ liên kết package và chạy lệnh theo filter, đủ cho repo nhỏ. Turborepo thêm task graph, cache local/remote, ít khái niệm. Nx thêm inferred task từ plugin, affected dựa trên import thật, luật ranh giới bằng tag, generator cho Next/Nest, đáng giá khi nhiều app và nhiều team. Có thể bắt đầu với pnpm workspaces và thêm Nx sau, vì Nx làm việc trên workspaces sẵn có.

## Bài tập

1. Tạo workspace như ví dụ, chuyển schema của bài API type-safe end-to-end vào `libs/contracts`, dùng nó trong `apps/api` và `apps/web`. Chạy `nx graph` và chụp đồ thị.
2. Thêm luật ranh giới, rồi cố tình import `drizzle-orm` trong `libs/contracts` và import `apps/api` từ `apps/web`. Ghi lại thông báo lỗi.
3. Bật cache, chạy `nx build web` hai lần với `NEXT_PUBLIC_API_URL` khác nhau, khi chưa và khi đã khai báo env trong `inputs`. Giải thích kết quả.
4. Dựng CI như ví dụ, mở PR chỉ sửa `libs/web/ui` và kiểm tra `api` không bị build. Sau đó sửa `libs/contracts` và xem danh sách project bị affected.
5. Build hai image Docker, so sánh kích thước khi dùng `prune`/`standalone` với khi copy cả repo.

## Đọc thêm

- [Nx: Mental model](https://nx.dev/docs/concepts/mental-model)
- [Nx: Inferred tasks](https://nx.dev/docs/concepts/inferred-tasks)
- [Nx: How caching works](https://nx.dev/docs/concepts/how-caching-works)
- [Nx: Affected](https://nx.dev/docs/features/ci-features/affected)
- [Nx: Enforce module boundaries](https://nx.dev/docs/features/enforce-module-boundaries)
- [Nx: TypeScript project linking](https://nx.dev/docs/concepts/typescript-project-linking)
- [Nx: Deploying Node projects](https://nx.dev/docs/kb/deploying-node-projects)
- [Next.js: output standalone](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
- [Turborepo](https://turborepo.com/docs)
- [pnpm workspaces](https://pnpm.io/workspaces)
