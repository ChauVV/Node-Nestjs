# Node.js Mastery

Web app học backend với **4 khóa học** (71 bài), song ngữ **Tiếng Việt / English**:

1. **Node.js** (31 bài): Junior → Middle → Senior → Master.
2. **NestJS** (15 bài): Cơ bản → Trung cấp → Nâng cao.
3. **Chuyên sâu: SaaS, sự kiện và AI** (12 bài): PostgreSQL nâng cao, Drizzle và RLS, multi-tenancy, API type-safe (Zod, OpenAPI, tRPC/oRPC), Nx monorepo, Kafka, kiến trúc hướng sự kiện, AI agent, AI trong quy trình team.
4. **Dự án thực tế** (13 bài): xây từng hệ thống hoàn chỉnh, từ REST API, nhiều môi trường và phiên bản API, scale ngang đến production, kết thúc bằng dự án tổng hợp SaaS kho/POS nhiều tenant.

Bài lý thuyết có: mục tiêu, khái niệm, ví dụ chạy được, lỗi thường gặp, câu hỏi phỏng vấn kèm gợi ý, bài tập. Bài dự án có: mục tiêu, kiến trúc, các bước triển khai, chạy thử, lỗi thường gặp, hướng mở rộng.

Web app Next.js 16 (App Router), không có backend: nội dung trong `content/` được bundle lúc build (`import.meta.glob`) và mọi trang được prerender. Route theo locale `/vi/...`, `/en/...`; menu các khóa học luôn hiện ở cột trái (drawer trên mobile); syntax highlight bằng rehype-highlight.

## Chạy

Yêu cầu: Node.js ≥ 20.9, npm 11.

```bash
npm install
npm run dev        # -> http://localhost:3000
```

> npm 10.9 bị lỗi `Cannot read properties of null (reading 'edgesOut')` khi cài: dùng `npx npm@11 install` hoặc `npm i -g npm@11`.

## Deploy (Vercel)

Import repo trên vercel.com rồi deploy, giữ cấu hình mặc định (framework Next.js, Root Directory là thư mục gốc). Không cần biến môi trường.

GitHub Pages không dùng được: app cần `proxy.ts` (redirect `/` → `/vi`) và Partial Prerender, không export tĩnh được.

## Cấu trúc

```
.
├── content/                        # Nội dung học (markdown)
│   ├── courses.json                # Khóa học → cấp độ → bài, tiêu đề vi/en
│   ├── vi/<id>.md
│   └── en/<id>.md
├── src/
│   ├── app/                        # Chỉ chứa route
│   │   ├── globals.css
│   │   └── [lang]/
│   │       ├── layout.tsx          # Root layout: header + sidebar + main
│   │       ├── page.tsx            # Trang chủ: danh sách khóa học
│   │       ├── courses/[course]/page.tsx
│   │       ├── lessons/[id]/page.tsx
│   │       └── loading.tsx, error.tsx, not-found.tsx
│   ├── components/
│   │   ├── site-header.tsx
│   │   ├── sidebar.tsx             # Menu các khóa học (client)
│   │   ├── language-switcher.tsx   # Đổi vi/en, giữ vị trí đọc (client)
│   │   └── markdown.tsx            # react-markdown + rehype-highlight
│   ├── i18n/
│   │   ├── config.ts               # locales, hasLocale (dùng được ở server, client, proxy)
│   │   ├── dictionaries.ts         # getDictionary (server)
│   │   └── dictionaries/{vi,en}.json
│   ├── lib/
│   │   └── courses.ts              # Đọc content/ lúc build: getCourses, getLesson
│   └── proxy.ts                    # "/" -> "/vi"
├── next.config.ts
├── eslint.config.mjs
└── tsconfig.json                   # alias @/* -> src/*
```

## Thêm bài học

1. Thêm `{ "id": "...", "title": { "vi": "...", "en": "..." } }` vào cấp độ phù hợp trong `content/courses.json` (id phải là duy nhất trên mọi khóa).
2. Tạo `content/vi/<id>.md` và `content/en/<id>.md`.
   - Bài lý thuyết: `## Mục tiêu`, `## Khái niệm`, `## Ví dụ`, `## Lỗi thường gặp`, `## Câu hỏi phỏng vấn`, `## Bài tập`, `## Đọc thêm` (en: `## Goals`, `## Concepts`, `## Examples`, `## Common mistakes`, `## Interview questions`, `## Exercises`, `## Further reading`).
   - Bài dự án: `## Mục tiêu`, `## Kiến trúc`, `## Triển khai`, `## Chạy thử`, `## Lỗi thường gặp`, `## Mở rộng`, `## Đọc thêm` (en: `## Goals`, `## Architecture`, `## Implementation`, `## Try it out`, `## Common mistakes`, `## Extensions`, `## Further reading`).
3. Bản `en` phải giữ đúng cấu trúc block của bản `vi` (cùng heading, đoạn, list, code block): nút đổi ngôn ngữ dựa vào thứ tự block để giữ vị trí đọc.
4. Dev server tự nạp lại; production cần build lại.

## Kiểm tra

```bash
npm run lint
npm run build
```
