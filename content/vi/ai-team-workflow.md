## Mục tiêu

- Thiết lập file chỉ dẫn cho repo (`CLAUDE.md`, `AGENTS.md`, rules theo đường dẫn) chứa đúng thứ AI cần và không gì thừa.
- Đóng gói quy trình lặp lại thành skill hoặc slash command, và dùng **hooks** để tự động format, lint, chặn lệnh nguy hiểm một cách tất định.
- Biết dùng **subagent** và **MCP server** cho team, cùng giới hạn của chúng.
- Review thay đổi do AI tạo ra một cách có hệ thống. Giữ PR nhỏ, coi test là lưới an toàn.
- Viết PR description và ADR tốt cho làm việc bất đồng bộ, giữ an toàn secrets, và đo xem AI có thực sự giúp team không.

## Khái niệm

### AI viết code, team chịu trách nhiệm

Coding agent (Claude Code, Cursor, Copilot agent) viết code rất nhanh nhưng **không có trí nhớ** giữa các phiên, không biết quy ước ngầm của team, và tự tin ngay cả khi sai. Thiết lập tốt là xếp nhiều lớp, mỗi lớp làm một việc:

| Lớp | Công cụ | Bản chất |
|---|---|---|
| Ngữ cảnh | `CLAUDE.md`, `AGENTS.md`, rules | Lời khuyên: model **thường** làm theo |
| Quy trình dùng lại | Skill, slash command | Prompt đóng gói, gọi khi cần |
| Tự động hoá | Hooks | Script **luôn** chạy tại một sự kiện, không phụ thuộc model |
| Giới hạn | Permissions, sandbox | Hàng rào cứng: không được đọc, không được chạy |
| Chia việc | Subagent | Context riêng cho việc song song hoặc chuyên biệt |
| Truy cập công cụ | MCP server | Issue tracker, DB, docs của team |
| Cổng cuối | CI và review của người | Áp dụng cho mọi người, mọi công cụ |

Nguyên tắc: điều gì **bắt buộc** thì đừng chỉ viết trong `CLAUDE.md`. Hãy biến nó thành hook, permission, lint rule hoặc check trong CI.

### File chỉ dẫn cho repo

`CLAUDE.md` (Claude Code), `AGENTS.md` (chuẩn mở mà Codex, Cursor và nhiều công cụ khác đọc), `.cursor/rules/*.mdc` (Cursor, frontmatter `description`, `globs`, `alwaysApply`). Claude Code đọc `AGENTS.md` khi repo không có `CLAUDE.md`. Muốn dùng chung một nguồn thì để `CLAUDE.md` import nó bằng dòng `@AGENTS.md`.

Nên viết:

- Lệnh build, test, lint, và **cách chạy một test đơn lẻ**.
- Bản đồ kiến trúc ngắn: thư mục nào chứa gì, luồng request đi qua đâu.
- Quy ước không tự suy ra được: "`tenantId` luôn lấy từ context, không bao giờ từ body", "migration tạo bằng `drizzle-kit generate`, không sửa SQL đã sinh".
- Định nghĩa "xong": typecheck, test, lint đều qua, có test cho hành vi mới.

Không nên viết: thứ linter đã kiểm (dấu chấm phẩy, thứ tự import), lời khuyên chung chung ("viết code sạch"), secret, hay tài liệu dài (hãy link tới). Giữ mỗi file dưới khoảng 200 dòng. Hướng dẫn chỉ áp dụng cho một phần code thì đưa vào `.claude/rules/*.md` có frontmatter `paths`, chỉ được nạp khi AI làm việc với file khớp. Coi các file này như code: review trong PR, và cập nhật mỗi khi AI lặp lại cùng một lỗi lần thứ hai.

### Prompt dùng lại: skill và slash command

Quy trình làm đi làm lại (tạo endpoint mới theo chuẩn, viết ADR, soạn PR description) nên đóng gói thành **skill**: `.claude/skills/<tên>/SKILL.md` có frontmatter `name`, `description`. Gõ `/tên` để gọi, `$ARGUMENTS` nhận tham số. Claude cũng có thể tự nạp skill khi `description` khớp với việc đang làm. Thêm `disable-model-invocation: true` cho quy trình có side effect (deploy) để chỉ người mới gọi được. File cũ trong `.claude/commands/*.md` vẫn chạy như slash command. Khác với `CLAUDE.md`, nội dung skill chỉ vào context khi được dùng, nên không làm phình mọi phiên.

### Hooks: tự động hoá tất định

Hooks là lệnh shell chạy tại các sự kiện của Claude Code, khai báo trong `.claude/settings.json` (commit để cả team dùng) hoặc `.claude/settings.local.json` (cá nhân). Hook nhận JSON qua stdin (`tool_name`, `tool_input`, `cwd`...), biến `CLAUDE_PROJECT_DIR` trỏ về gốc project.

- **`PreToolUse`**: chạy **trước** khi tool chạy. Exit code 2 thì chặn, stderr được gửi cho Claude làm lý do. Hook chặn có hiệu lực cả khi permission đã cho phép.
- **`PostToolUse`** với matcher `Edit|Write`: format và lint file vừa sửa. Không chặn được (tool đã chạy), nhưng exit 2 sẽ đưa lỗi lint cho Claude tự sửa.
- **`Stop`**: chạy khi Claude định kết thúc. Trả `decision: "block"` hoặc exit 2 để buộc nó làm tiếp (ví dụ typecheck còn lỗi). Kiểm tra `stop_hook_active` để không lặp vô hạn.
- Hook chạy với **quyền của bạn**. Review hook như review code, giữ nó nhanh (timeout mặc định 600 giây), và nhớ rằng danh sách chặn bằng regex chỉ là một lớp phòng thủ, không phải sandbox.

Hook chỉ áp dụng cho người dùng Claude Code. Lớp chung cho mọi người vẫn là git hooks (husky, lint-staged) và CI.

### Permissions

`permissions.allow`, `ask`, `deny` trong settings. Thứ tự đánh giá là deny, rồi ask, rồi allow, và deny ở bất kỳ scope nào cũng thắng. Dùng `deny` cho `Read(./.env)`, `Read(./secrets/**)`. Dùng `ask` cho `Bash(git push *)`, `Bash(npm publish *)`. `allow` những lệnh an toàn hay dùng (`Bash(npm run test *)`) để giảm số lần hỏi, vì người bị hỏi quá nhiều sẽ bấm "đồng ý" theo phản xạ.

### Subagents

Subagent là một phiên AI riêng với system prompt, tool và model riêng, khai báo trong `.claude/agents/<tên>.md` (frontmatter `name`, `description`, `tools`, `model`). Nó có **context window riêng**, và chỉ bản báo cáo cuối quay về phiên chính.

- Hợp với: việc độc lập chạy song song (khảo sát 3 module), vai trò chuyên biệt có quyền hẹp (security reviewer chỉ có `Read, Grep, Glob`), và giữ output ồn ào (log test, kết quả tìm kiếm dài) khỏi context chính.
- Giới hạn: subagent **không thấy** hội thoại của bạn, nên lời giao việc phải đầy đủ. Bản tóm tắt làm rơi chi tiết. Chi phí nhân lên theo số agent. Nhiều agent cùng sửa một file sẽ xung đột (dùng `isolation: worktree`). Kết quả sai cũng được viết với giọng tự tin như kết quả đúng.
- Việc vài lệnh là xong thì tự làm, đừng giao cho subagent.

### MCP server cho công cụ của team

File `.mcp.json` ở gốc repo (commit vào git) khai báo MCP server dùng chung: issue tracker, Sentry, tài liệu nội bộ, DB **read replica** với user chỉ-đọc, hay MCP server tự viết như trong bài AI agent: tool calling, vòng lặp agent, MCP và eval. Secret đưa vào bằng `${VAR}` từ môi trường, không ghi thẳng vào file. Claude Code hỏi xác nhận trước khi dùng server khai báo trong repo. Chỉ dùng server tin cậy: server đọc nội dung bên ngoài (issue, trang web) là cửa ngõ cho prompt injection.

### Review thay đổi do AI tạo ra

Code AI viết thường **trông đúng**: đặt tên tốt, có comment, có test. Lỗi nằm ở những chỗ tinh vi hơn. Checklist khi review:

- **Đúng bài toán chưa?** AI hay giải một bài toán hơi khác, hoặc tự mở rộng phạm vi (refactor không ai yêu cầu).
- **Test có kiểm hành vi thật không?** Mock chính thứ đang test, assert lỏng lẻo, snapshot chụp lại output sai, hay "sửa" test cho xanh thay vì sửa code.
- **Bảo mật**: thiếu kiểm tra quyền, thiếu filter `tenantId`, SQL ghép chuỗi, log lộ dữ liệu nhạy cảm, secret trong code.
- **Lỗi và biên**: null, mảng rỗng, timeout, retry không idempotent, race condition, transaction thiếu.
- **API bịa hoặc lỗi thời**: hàm không tồn tại, option của phiên bản cũ (ví dụ `tool_choice: any` ở bài AI agent, option KafkaJS đặt sai chỗ ở bài Kafka). Package npm không tồn tại hoặc tên na ná package thật (slopsquatting): kiểm tra diff của lockfile.
- **Trùng lặp**: viết helper mới thay vì dùng helper sẵn có.
- **Thao tác không đảo ngược được**: migration xoá cột, script dữ liệu, thay đổi cấu hình hạ tầng.

**PR nhỏ.** AI sinh 2000 dòng trong vài phút, nhưng sức chú ý của người review không tăng theo. Chia PR theo từng mối quan tâm (stacked PR), mỗi PR review được trong khoảng 20 phút. **Test là lưới an toàn**: viết hoặc duyệt test trước rồi mới để AI cài đặt. CI chặn merge khi typecheck, lint, test không qua. Bot review AI là thêm một lượt soát, không thay được người review.

### PR description và ADR

Job yêu cầu giao tiếp bất đồng bộ tốt: reviewer ở múi giờ khác phải hiểu PR mà không cần họp.

- **PR description**: vì sao (link ticket, bối cảnh), thay đổi gì ở mức cao, cách test, rủi ro và cách rollback, ảnh chụp nếu có UI. Ghi rõ phần nào do AI sinh và bạn đã kiểm tra kỹ phần nào. Tự review diff của mình trước khi nhờ người khác.
- **ADR** (Architecture Decision Record): file ngắn trong `docs/adr/`, gồm bối cảnh, quyết định, các phương án đã cân nhắc, hệ quả, trạng thái. Viết cho các quyết định khó đảo ngược: Kafka hay BullMQ, RLS hay lọc tenant ở tầng app, monorepo hay polyrepo. AI soạn nháp từ thread thảo luận rất tốt, nhưng **người ra quyết định là chủ của ADR**.

### Bảo mật và secrets

- Không dán secret, dữ liệu khách hàng hay log production chưa che vào prompt. Chặn AI đọc `.env` bằng permission `deny`, dùng `.env.example` để AI biết tên biến.
- Dùng tài khoản tổ chức với chính sách lưu dữ liệu rõ ràng, không dùng tài khoản cá nhân cho code công ty.
- Agent chạy trong CI (review bot, agent sửa issue) dùng token **quyền tối thiểu**, không có quyền push lên nhánh chính hay đọc secret production.
- Nội dung repo cũng có thể là prompt injection: README của dependency, nội dung issue do người ngoài viết, comment trong file sinh tự động.
- Secret scanning (gitleaks, GitHub push protection) trong pre-commit và CI. Kiểm tra mọi dependency mới mà AI thêm vào.

### Đo xem AI có giúp không

Đo **kết quả**, không đo hoạt động. Số dòng code hay "% code do AI viết" là chỉ số phù phiếm và dễ bị chạy theo.

- Lead time từ commit đến production, thời gian chu kỳ PR, thời gian chờ review (các chỉ số DORA).
- Tỷ lệ thay đổi gây lỗi, số bug lọt ra production, tỷ lệ code bị revert hoặc viết lại trong 2 tuần.
- Khảo sát định kỳ: dev thấy nhanh hơn ở việc gì, chậm hơn ở việc gì, review có thành gánh nặng không.
- So sánh trước và sau theo từng team, cộng cả chi phí token. Nếu PR to hơn và review chậm hơn thì tốc độ viết code tăng chưa chắc đã là tốc độ giao hàng tăng.

## Ví dụ

**1. `CLAUDE.md` gọn cho một monorepo NestJS + Next.js:**

```text
<!-- CLAUDE.md -->
# Inventory SaaS

@AGENTS.md

## Lệnh
- Cài đặt: `pnpm i` · Typecheck: `pnpm nx run-many -t typecheck`
- Test một file: `pnpm nx test api -- src/orders/orders.service.spec.ts`
- DB local: `docker compose up -d` · Migration: `pnpm db:generate` rồi `pnpm db:migrate`

## Kiến trúc
- apps/api (NestJS), apps/web (Next.js), libs/contracts (Zod schema dùng chung FE/BE)
- Sự kiện: ghi outbox trong cùng transaction, KHÔNG gọi producer.send trong request

## Quy ước bắt buộc
- tenantId lấy từ RequestContext, không bao giờ từ body hay query
- Không sửa SQL migration đã sinh; đổi schema trong libs/db rồi generate lại
- Endpoint mới phải có schema trong libs/contracts và integration test

## Xong nghĩa là
- typecheck, lint, test đều qua; có test cho hành vi mới; PR description theo .github/pull_request_template.md
```

**2. Rule chỉ nạp khi làm việc với migration:**

```text
<!-- .claude/rules/migrations.md -->
---
paths:
  - "libs/db/migrations/**"
  - "libs/db/schema/**"
---
- Migration phải tương thích ngược: thêm cột nullable trước, backfill, rồi mới thêm NOT NULL ở migration sau.
- Không DROP COLUMN trong cùng release với thay đổi code ngừng dùng cột đó.
- Index trên bảng lớn: CREATE INDEX CONCURRENTLY, tách thành migration riêng.
```

**3. `.claude/settings.json`** dùng chung cho team: permissions và hooks.

```json
{
  "permissions": {
    "allow": ["Bash(pnpm nx *)", "Bash(pnpm test *)", "Bash(git diff *)", "Bash(git status)"],
    "ask": ["Bash(git push *)", "Bash(pnpm db:migrate *)"],
    "deny": ["Read(./.env)", "Read(./.env.local)", "Read(./.env.production)", "Read(./secrets/**)", "Bash(npm publish *)"]
  },
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/block-dangerous.sh" }] }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/format-and-lint.sh", "timeout": 60 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/typecheck-before-stop.sh", "timeout": 180 }] }
    ]
  }
}
```

**4. Các script hook** (cần `jq`, nhớ `chmod +x`):

```bash
#!/usr/bin/env bash
# .claude/hooks/block-dangerous.sh (PreToolUse, matcher Bash)
cmd=$(jq -r '.tool_input.command // ""')
if grep -Eiq 'rm -rf /|git push .*(-f|--force)|drop (table|database)|db:reset|drizzle-kit push' <<<"$cmd"; then
  echo "Hook đã chặn lệnh nguy hiểm: $cmd. Hãy giải thích và đề xuất để người dùng tự chạy." >&2
  exit 2 # chặn; stderr được gửi cho Claude
fi
exit 0
```

```bash
#!/usr/bin/env bash
# .claude/hooks/format-and-lint.sh (PostToolUse, matcher Edit|Write)
file=$(jq -r '.tool_input.file_path // ""')
case "$file" in *.ts|*.tsx) ;; *) exit 0 ;; esac
cd "$CLAUDE_PROJECT_DIR" || exit 0
pnpm exec prettier --write "$file" >/dev/null 2>&1
if ! out=$(pnpm exec eslint --max-warnings=0 "$file" 2>&1); then
  echo "$out" >&2
  exit 2 # tool đã chạy rồi; exit 2 đưa lỗi lint cho Claude tự sửa
fi
```

```bash
#!/usr/bin/env bash
# .claude/hooks/typecheck-before-stop.sh (Stop)
set -o pipefail # thiếu dòng này thì exit code là của tail, lỗi typecheck bị nuốt
input=$(cat)
[ "$(jq -r '.stop_hook_active' <<<"$input")" = "true" ] && exit 0 # đã bị chặn một lần: cho dừng, tránh lặp vô hạn
cd "$CLAUDE_PROJECT_DIR" || exit 0
if ! out=$(pnpm nx affected -t typecheck 2>&1 | tail -40); then
  echo "Typecheck còn lỗi, hãy sửa trước khi kết thúc:" >&2
  echo "$out" >&2
  exit 2
fi
```

**5. Subagent review bảo mật chỉ có quyền đọc:**

```text
<!-- .claude/agents/security-reviewer.md -->
---
name: security-reviewer
description: Review bảo mật cho diff hiện tại. Dùng sau khi sửa code liên quan auth, tenant, SQL, upload hoặc tích hợp bên ngoài.
tools: Read, Grep, Glob
model: opus
---
Bạn review bảo mật cho một SaaS multi-tenant NestJS. Lời giao việc sẽ kèm danh sách file đã đổi; đọc chúng và các file liên quan.
Kiểm tra: thiếu guard hoặc kiểm tra quyền; tenantId lấy từ input người dùng; SQL ghép chuỗi;
secret hoặc dữ liệu cá nhân trong log; thiếu validate input; SSRF khi gọi URL do người dùng cung cấp.
Chỉ báo vấn đề có bằng chứng: file:dòng, kịch bản khai thác, cách sửa. Không báo vấn đề về style.
```

**6. Skill soạn PR description:**

```text
<!-- .claude/skills/pr-description/SKILL.md -->
---
name: pr-description
description: Soạn PR description cho nhánh hiện tại theo template của team
disable-model-invocation: true
---
Đọc `git log main..HEAD`, `git diff main...HEAD --stat` và ticket $ARGUMENTS nếu có.
Viết theo các mục: ## Vì sao, ## Thay đổi, ## Cách test, ## Rủi ro và rollback, ## Phần do AI sinh.
Mục "Phần do AI sinh" liệt kê file chủ yếu do AI viết và để trống chỗ "Đã kiểm tra:" cho tác giả tự điền.
Không bịa kết quả test. Nếu không thấy test mới trong diff, ghi rõ "Chưa có test mới".
```

**7. `.mcp.json`** chia sẻ MCP server cho team (secret lấy từ biến môi trường của từng người):

```json
{
  "mcpServers": {
    "inventory": {
      "command": "pnpm",
      "args": ["exec", "tsx", "mcp/inventory-server.ts"],
      "env": { "TENANT_ID": "${DEV_TENANT_ID}", "DATABASE_URL": "${READONLY_DATABASE_URL}" }
    },
    "issues": { "type": "http", "url": "https://mcp.example-tracker.com/mcp", "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" } }
  }
}
```

**8. Khung ADR:**

```text
<!-- docs/adr/0007-kafka-cho-su-kien-giua-service.md -->
# ADR 0007: Dùng Kafka cho sự kiện giữa các service
Trạng thái: Đã chấp nhận (2026-11-20) · Người quyết định: nhóm backend leads

## Bối cảnh
Billing, search và analytics cần cùng sự kiện đơn hàng; cần replay khi dựng service mới.

## Quyết định
Sự kiện nghiệp vụ đi qua Kafka (outbox + relay). Việc nền trong từng service vẫn dùng BullMQ.

## Phương án đã cân nhắc
- Chỉ BullMQ: đơn giản nhưng không fan-out và không replay.
- Redis Streams: nhẹ nhưng giới hạn bởi RAM, công cụ vận hành ít hơn.

## Hệ quả
+ Consumer độc lập, replay được. − Thêm chi phí vận hành; mọi consumer phải idempotent.
```

## Lỗi thường gặp

- **Nhồi `CLAUDE.md` 800 dòng** với lời khuyên chung chung. Phần quan trọng bị chìm, model làm theo kém đi, và mọi phiên đều tốn context.
- **Tin rằng viết "KHÔNG BAO GIỜ đọc .env" trong `CLAUDE.md` là đủ.** Đó là lời khuyên. Hãy dùng permission `deny` và hook.
- **Hook chậm hoặc ồn**: chạy cả bộ test sau mỗi lần sửa file, hoặc Stop hook không kiểm `stop_hook_active` nên lặp vô hạn.
- **Copy hook hay MCP server từ internet** mà không đọc. Chúng chạy với quyền của bạn.
- **Giao việc mơ hồ cho subagent** ("xem lỗi này") rồi tin luôn kết quả. Subagent không thấy ngữ cảnh của bạn.
- **PR 3000 dòng do AI sinh** với description "update code". Reviewer chỉ lướt qua, lỗi lọt xuống production.
- **Chấp nhận test AI viết mà không đọc.** Test xanh nhưng không kiểm điều gì có nghĩa.
- **Đo năng suất bằng số dòng code** hoặc số PR, thay vì lead time và tỷ lệ lỗi.

## Câu hỏi phỏng vấn

**1. Bạn đưa gì vào `CLAUDE.md` hay `AGENTS.md` của một repo? Không đưa gì?**

> Gợi ý: Đưa lệnh build, test (kể cả chạy một test), bản đồ kiến trúc ngắn, quy ước không tự suy ra được, định nghĩa "xong". Không đưa thứ linter đã kiểm, lời khuyên chung, secret, tài liệu dài. Giữ ngắn (dưới khoảng 200 dòng), tách rule theo đường dẫn, review như code, cập nhật khi AI lặp lỗi. Điều gì bắt buộc thì biến thành hook, permission hoặc CI vì file chỉ dẫn chỉ là ngữ cảnh.

**2. Hooks khác `CLAUDE.md` thế nào? Cho ví dụ hook bạn sẽ dùng.**

> Gợi ý: `CLAUDE.md` là lời khuyên mà model có thể bỏ qua. Hook là script chạy tất định tại sự kiện. Ví dụ: PostToolUse `Edit|Write` chạy prettier và eslint rồi trả lỗi cho Claude; PreToolUse Bash chặn `git push --force`, `drop table`; Stop hook chạy typecheck và chặn kết thúc nếu lỗi, có kiểm `stop_hook_active`. Lưu ý hook chạy với quyền của người dùng, phải nhanh, và regex chặn không phải sandbox.

**3. Khi nào dùng subagent? Giới hạn của nó là gì?**

> Gợi ý: Dùng cho việc độc lập song song, vai trò chuyên biệt với quyền hẹp (reviewer chỉ đọc), và cách ly output ồn ào khỏi context chính. Giới hạn: không thấy hội thoại nên lời giao việc phải đủ, tóm tắt làm mất chi tiết, chi phí nhân lên, sửa cùng file sẽ xung đột (dùng worktree), kết quả sai vẫn tự tin. Việc nhỏ thì tự làm. Luôn kiểm chứng những kết luận quan trọng.

**4. Bạn review một PR mà phần lớn code do AI sinh thế nào?**

> Gợi ý: Đọc description và yêu cầu trước, kiểm tra PR có giải đúng bài toán và không lan phạm vi. Đọc test trước code: test có kiểm hành vi thật không. Soát bảo mật (quyền, tenant, injection, secret), biên và lỗi (null, retry, transaction, race), API bịa hoặc lỗi thời, dependency mới, thao tác không đảo ngược được. Yêu cầu tách PR nếu quá lớn. Chạy thử nếu cần. Tác giả chịu trách nhiệm như code tự viết.

**5. Một ADR tốt gồm những gì, và khi nào cần viết?**

> Gợi ý: Bối cảnh (vấn đề, ràng buộc), quyết định, các phương án đã cân nhắc và lý do loại, hệ quả (cả tốt và xấu), trạng thái, ngày và người quyết định. Viết cho quyết định khó đảo ngược hoặc ảnh hưởng nhiều team. Ngắn, lưu trong repo, không sửa lại mà tạo ADR mới thay thế. AI có thể soạn nháp, nhưng người quyết định phải đọc và chịu trách nhiệm.

**6. Làm sao biết việc đưa AI vào quy trình có thực sự giúp team?**

> Gợi ý: Đo kết quả trước và sau: lead time, thời gian chu kỳ PR, thời gian chờ review, tỷ lệ thay đổi gây lỗi, bug lọt production, tỷ lệ code bị viết lại. Kết hợp khảo sát dev và chi phí token. Tránh chỉ số phù phiếm như số dòng code hay % code do AI viết. Để ý tác dụng phụ: PR to hơn, review chậm hơn, kiến thức về codebase giảm.

## Bài tập

1. Viết `CLAUDE.md` dưới 60 dòng cho một project của bạn. Chạy `/init` trên cùng repo để so sánh, rồi giữ lại những gì thực sự hữu ích.
2. Cài ba hook ở ví dụ 4. Nhờ Claude Code sửa một file với lỗi lint cố ý, xác nhận hook đưa lỗi về và Claude tự sửa. Thử yêu cầu nó chạy `git push --force`.
3. Tạo subagent `security-reviewer` và chạy nó trên một nhánh có lỗi cố ý (endpoint lấy `tenantId` từ body). Ghi lại nó bắt được gì, bỏ sót gì.
4. Viết skill `/new-endpoint` tạo controller, schema Zod trong `libs/contracts` và integration test theo quy ước của team.
5. Viết ADR cho một quyết định thật mà team bạn từng tranh luận, và PR description cho PR gần nhất của bạn theo mẫu ở trên.

## Đọc thêm

- [Claude Code: Memory (CLAUDE.md, AGENTS.md, rules)](https://code.claude.com/docs/en/memory)
- [Claude Code: Hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code: Subagents](https://code.claude.com/docs/en/sub-agents)
- [Claude Code: Skills](https://code.claude.com/docs/en/skills)
- [Claude Code: Permissions](https://code.claude.com/docs/en/permissions)
- [Claude Code: MCP](https://code.claude.com/docs/en/mcp)
- [AGENTS.md](https://agents.md)
- [Cursor: Rules](https://cursor.com/docs/context/rules)
- [Michael Nygard: Documenting architecture decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions)
- [DORA: Software delivery performance metrics](https://dora.dev/guides/dora-metrics-four-keys/)
