# Full-stack TypeScript · Realtime · Local-first — Stack & cách làm

> Tổng hợp 11/2026, rút ra từ một app cộng tác (issue tracker + helpdesk + AI agent) chạy production.
> Dùng làm khung cho project mới.

---

## 1. Khi nào dùng stack này

| Hợp | Không hợp |
|---|---|
| App nội bộ / SaaS sau login, không cần SEO | Site public cần SEO → dùng Next.js / Astro |
| Cộng tác realtime, nhiều người sửa cùng dữ liệu | CRUD đơn giản, ít người dùng đồng thời |
| Dữ liệu mỗi workspace vừa phải (≤ vài chục nghìn record) | Dữ liệu lớn / phân quyền theo từng record rất chặt (tài chính, y tế) |
| Muốn UI "tức thì" (không spinner) | Team nhỏ, không có người hiểu sâu sync |

Nếu **không** cần local-first: giữ nguyên stack, bỏ phần sync, thay bằng REST + TanStack Query (optimistic update + prefetch).

---

## 2. Stack & đánh giá

✅ dùng lại · ⚠️ cân nhắc theo nhu cầu

| Lớp | Công nghệ (bản đã dùng) | Đánh giá | Ghi chú / thay thế |
|---|---|---|---|
| Ngôn ngữ | TypeScript 5.9 strict, ESM | ✅ | Một ngôn ngữ từ DB → UI |
| Runtime | Node 22+ (khuyên 24) | ✅ | |
| Monorepo | pnpm 11 workspaces | ✅ | Đủ dùng, chưa cần Turborepo/Nx |
| API | NestJS 11 + Express 5 | ✅ | Giống Spring → dễ cho dev Java. Dự án nhỏ: Hono/Fastify gọn hơn |
| ORM | Prisma 6 | ✅ | Schema to dễ thành 1 file khổng lồ → dùng multi-file schema. Thay thế: Drizzle (gần SQL hơn) |
| DB | Postgres 17+ | ✅ | |
| Pub/sub | Redis (ioredis) | ⚠️ | Chỉ cần khi chạy >1 instance API |
| Auth | Better Auth 1.7 (org, magic link, SSO, OAuth provider) | ✅ | Tự host, có sẵn org/workspace, SSO Entra, OAuth cho MCP |
| Validation | zod 4 | ✅ | Dùng chung model FE/BE |
| Web build | Vite 8 + React 19 SPA | ✅ | Không SSR → build/deploy đơn giản |
| State | MobX 7 + mobx-react-lite | ✅ nếu local-first | Không local-first → TanStack Query (+ Zustand nếu cần) |
| Router | TanStack Router 1 | ✅ | Type-safe route & search params |
| Style | Tailwind 4 + design tokens CSS | ✅ | Token màu ở 1 file, utility `bg-bg-*`, `text-fg-*` |
| Primitive UI | Radix (dialog, dropdown, popover) | ✅ | Muốn nhanh hơn: shadcn/ui (Radix + Tailwind có sẵn) |
| Tiện ích UI | cmdk (⌘K), dnd-kit, lucide-react, font Inter + Geist Mono | ✅ | |
| Rich text | Tiptap 3 | ✅ | |
| Co-editing | Yjs + Hocuspocus 4 | ⚠️ | Chỉ khi cần nhiều người sửa cùng văn bản |
| Sync engine | **Tự viết** (WS delta + IndexedDB) | ⚠️ | Tốn công nhất. Xem engine có sẵn trước (vd. Zero, ElectricSQL, PowerSync) |
| Email | nodemailer (SMTP) / SES / Resend | ✅ | |
| AI | Anthropic SDK + MCP server (`@modelcontextprotocol/server`) | ✅ | Nếu app có tính năng AI / cho agent điều khiển |
| Monitoring | Sentry | ✅ | |
| Test | Vitest 4 | ✅ | Thêm Playwright cho E2E (xem §9) |
| Desktop | Electron | ⚠️ | Chỉ khi thật cần; Tauri nhẹ hơn |
| Deploy | 1 Docker image + Postgres, Caddy (HTTPS tự động), Railway IaC | ✅ | API phục vụ luôn SPA tĩnh |

---

## 3. Cấu trúc monorepo

```
apps/
  api/            NestJS: sync, auth, collab, integrations, jobs, mcp
  web/            React SPA
packages/
  models/         Model đồng bộ (zod + metadata sync) — NGUỒN SỰ THẬT DUY NHẤT
  sync-protocol/  Kiểu dữ liệu wire (request/response/WS message)
  sync-client/    Object pool (MobX), IndexedDB store, transaction queue
  db/             Prisma schema + migrations
  editor/         Schema Tiptap dùng chung web + server, chuyển Markdown
  shared/         ID, fractional index, tính giờ làm việc...
deploy/           docker-compose, Caddyfile
design/           tokens.css, icon, logo
docs/             Thiết kế, deploy, access...
AGENTS.md         Quy tắc code cho người + AI agent (CLAUDE.md chỉ link tới đây)
```

Mẹo monorepo:
- Package nội bộ export `development` condition trỏ vào `src/` → dev/test chạy thẳng TS, không cần build package:
  ```json
  "exports": { ".": { "development": "./src/index.ts", "types": "./dist/index.d.ts", "default": "./dist/index.js" } }
  ```
  chạy với `tsx --conditions=development`.
- ESM: import nội bộ phải có đuôi `.js`.
- Tên field Prisma = tên field trong `packages/models`.

---

## 4. Kiến trúc local-first sync

### Luồng

```
Bootstrap  GET  /sync/bootstrap  → toàn bộ row user được xem + lastSyncId + schemaHash
Realtime   WS   /sync/ws         → DeltaPacket { syncId, actions[] }
Bù gap     GET  /sync/deltas?after=N   (khi packet.syncId !== lastSyncId + 1)
Ghi        POST /sync/mutate     → batch Transaction[] (≤ 500), kết quả từng cái
```

### Protocol cốt lõi

```ts
type Transaction = {
  id: string;            // uuid do client sinh → server dedupe khi retry
  model: ModelName; modelId: string;
  action: 'create' | 'update' | 'delete' | 'archive' | 'unarchive';
  data?: Record<string, unknown>;   // update: chỉ field đổi
};
type SyncAction = { model; modelId; action: 'I'|'U'|'D'|'A'|'V'|'R'; data?: Row }; // R = quyền user đổi
type DeltaPacket = { syncId: number; actions: SyncAction[] };
```

### Server — 1 đường ghi duy nhất
- **Mọi** ghi vào model đồng bộ (web, API, webhook, import, cron, AI agent) đi qua `MutationService`. Ghi thẳng bằng Prisma = client không bao giờ thấy.
- Mỗi transaction commit nhận `syncId` **liên tục, không gap, theo workspace** → client phát hiện thiếu packet dễ dàng.
- Business rule / invariant ở 1 file `handlers` (vd. đổi epic → ép project theo). Cascade phải emit tường minh, không dựa vào `ON DELETE` của DB.
- History, notification, subscription ghi **trong cùng transaction** với thay đổi.
- Mỗi thay đổi mang `actor source` (`web`, `api`, `import`, `webhook`, `agent`...) → chống vòng lặp echo khi sync 2 chiều, và biết ai/cái gì đã sửa.
- Nhiều instance: broadcast delta qua Redis pub/sub.

### Client — object pool
Mỗi object có 2 lớp:
- `confirmed`: trạng thái server mới nhất (cũng là thứ lưu IndexedDB)
- `pending`: transaction local chưa được xác nhận

**UI luôn thấy = confirmed + replay pending theo thứ tự.** Một quy tắc này cho:
- optimistic update (thêm pending → tính lại)
- rollback (server từ chối → bỏ pending → tính lại)
- rebase (delta mới đổi confirmed → replay pending lên trên)

View object là MobX observable có identity ổn định → component chỉ re-render khi field nó đọc thay đổi. Index theo field (`where(model, field, value)`) để query nhanh.

### Phân quyền trong sync
- Mỗi row thuộc các **sync group** (`ws:`, `team:`, `user:`, `admins:`...). Client chỉ nhận row thuộc group của mình; packet được lọc theo người nhận.
- Đổi quyền → gửi action `R`; nếu mất/được row mà delta không diễn tả được → client re-bootstrap.
- Row con lấy team từ cha → giữ cột server-only `accessTeamIds`, do write path tự duy trì.
- Model private (`ownerField`) chỉ sync tới chủ. Model lớn đánh dấu `lazy` → không bootstrap, client tải khi cần.
- Đọc ngoài sync (REST, MCP) đi qua **scoped Prisma client** áp cùng rule.

### Schema version
- `schemaHash` tính từ `packages/models`. Đổi field → hash đổi → client tự xoá cache và bootstrap lại.
- Delta có retention; client quá cũ nhận `resync_required` → bootstrap lại.

### Rich text cộng tác
- Yjs là nguồn sự thật cho text, persist ở bảng riêng.
- Mirror sang cột Markdown trên row để list, search, API, AI đọc được.
- Server ghi text (import, AI) → mirror ngược vào Yjs doc đang mở. Chỉ mirror khi khác; seed Yjs deterministic để không nhân đôi nội dung.

---

## 5. Pattern backend đáng copy

| Pattern | Cách làm |
|---|---|
| Validate env khi khởi động | 1 file `config/env.ts` (zod), thiếu biến → crash ngay |
| NestJS chạy bằng tsx/esbuild | esbuild không emit decorator metadata → `@Inject(Token)` tường minh cho mọi constructor param |
| Webhook | Mount route raw-body **trước** JSON parser; verify chữ ký; URL có thêm secret |
| Integration idempotent | Bảng `ExternalRef` (hệ ngoài ↔ id nội bộ) → chạy lại import không nhân đôi |
| Sync 2 chiều (Jira...) | Một đường `reconcile` cho cả 2 chiều, giữ "shadow" 2 phía `{ remote, local }` để không ping-pong |
| Secret của integration | Mã hoá at-rest |
| Job định kỳ | Chạy in-process, có lease (nhiều instance không chạy trùng), có `runOnce(now)` cho test |
| Thời gian | Inject clock (`mutations.clock = () => date`) → test SLA/giờ làm việc ổn định |
| Promise fire-and-forget | Luôn `.catch` — unhandled rejection giết process |
| Outbox email | Trạng thái `queued → sent/failed`, claim bằng cột timestamp, retry có backoff |
| MCP server | Tool mỏng: đọc qua scoped query, ghi qua write path chung; đánh dấu READ/DESTRUCTIVE; contract test kiểm tra |
| AI | Model mặc định ở 1 chỗ, cho override theo board; xử lý lỗi model cũ / key sai thành cảnh báo hiển thị |

---

## 6. Pattern frontend đáng copy

- Đọc dữ liệu chỉ qua `useSync()` trong component `observer`; ghi qua `sync.create/update/delete`. Không gọi REST cho dữ liệu đã sync.
- Design tokens 1 file CSS → Tailwind utility theo token. Trộn màu bằng `color-mix(in oklab, …)` (oklch làm lệch hue).
- Ngày kế hoạch lưu chuỗi `YYYY-MM-DD`, không dùng `Date` object.
- Socket/client tạo trong `useEffect`, không trong `useState` (StrictMode sẽ để lại instance đã destroy).
- Một component timeline/list dùng chung cho mọi màn, khác nhau ở row builder.
- Changelog: mỗi entry 1 file Markdown có front matter (`YYYY-MM-DD-n-slug.md`), có script để AI draft từ commit rồi người sửa.

---

## 7. Testing

| Loại | Cách làm |
|---|---|
| Integration API | Vitest chạy với **Postgres thật** (`TEST_DATABASE_URL`), có test harness dựng app |
| Sync | Fuzz test hội tụ: nhiều client ghi ngẫu nhiên → cuối cùng phải giống nhau |
| Integration ngoài | Fake có trạng thái cho Jira/GitHub/SES/SNS/Graph/Claude qua `fetchImpl` / factory injectable |
| Phân quyền | Test bootstrap từng role khớp rule; test bắt buộc model mới phải khai báo rule access |
| Tick/debounce | Biến env `*_TICK_MS=0`, `*_DEBOUNCE_MS=0` trong test |
| Load | Script bootstrap 50k record + benchmark client |
| Seed | `seed` (user dev), `seed:demo` (dữ liệu mẫu) |

---

## 8. Deploy & vận hành

- 1 Dockerfile: build web → API serve `dist` tĩnh. Chỉ cần Postgres; Redis, S3 tuỳ chọn (fallback disk local).
- Self-host: `docker-compose` (Postgres + Redis + app + Caddy HTTPS tự động).
- Cloud: Railway với IaC (file TS mô tả cả environment), secret giữ nguyên khi apply.
- Migration non-interactive: `prisma migrate diff --script` → folder timestamp → `migrate deploy`.

### Checklist bảo mật
- [ ] CSP chặt cho SPA (chỉ script của mình), HSTS, `nosniff`, chặn frame
- [ ] Attachment: chỉ inline với file type an toàn, còn lại force download
- [ ] Rate limit: login, sync write, MCP, form public, webhook, admin
- [ ] Verify chữ ký mọi webhook (+ allow-list host cert cho SNS)
- [ ] Secret integration mã hoá at-rest
- [ ] Quản lý integration/domain chỉ admin
- [ ] Test phân quyền tự động cho mọi model mới

---

## 9. Bài học — đừng lặp lại

| Vấn đề gặp | Làm khác đi |
|---|---|
| File 60–160 KB (service, page, model, schema) | Giới hạn `max-lines` (~800) bằng lint; Prisma multi-file schema; tách model theo domain |
| Invariant chỉ giữ bằng quy ước trong AGENTS.md ("đừng ghi Prisma trực tiếp"...) | Biến thành lint rule / test: vd. `no-restricted-imports` cấm Prisma client ngoài write path |
| Web gần như không có test component/E2E | Playwright cho 5–10 luồng chính ngay từ đầu |
| Phạm vi phình (tracker + helpdesk + chat + báo giá + chấm giờ + desktop + 5 integration) | Chốt scope MVP; mỗi module lớn phải có lý do kinh doanh rõ |
| 1 người + agent viết phần lớn → bus factor 1 | Code review bắt buộc; doc kiến trúc ngắn cho sync; ít nhất 2 người hiểu sync engine |
| Toàn bộ dữ liệu workspace nằm trong IndexedDB (kể cả PII) | Model nhạy cảm để `lazy` / không cache; xoá IndexedDB khi logout; cân nhắc mã hoá |
| `syncId` liên tục theo workspace → mọi ghi trong 1 workspace tuần tự | Ổn cho team vừa; nếu ghi nhiều (integration bulk) thì batch, hoặc thiết kế partition sớm |
| Tự viết sync engine, Bot Framework, sync 2 chiều | Đánh giá thư viện/dịch vụ có sẵn trước; chỉ tự viết khi thật sự khác biệt |
| Gửi dữ liệu khách cho AI | Xác định rõ dữ liệu nào được gửi, opt-in theo board, ghi vào policy |

---

## 10. Thứ tự build cho project mới

1. Monorepo + `packages/models` + Prisma schema + env validation
2. Auth (Better Auth: workspace = organization, magic link)
3. Write path (`MutationService` + handlers) + bootstrap/delta/WS — **hoặc** REST + TanStack Query nếu không local-first
4. Web shell: router, tokens, layout, ⌘K
5. Phân quyền (sync group) + test access
6. Tính năng nghiệp vụ chính
7. Playwright E2E cho luồng chính
8. Dockerfile + deploy
9. Mới đến: co-editing (Yjs), integration, AI/MCP, desktop
