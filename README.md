# Node.js Mastery

Web app học Node.js theo lộ trình **Junior → Middle → Senior → Master** (34 bài), song ngữ **Tiếng Việt / English**. Mỗi bài có: mục tiêu, khái niệm, ví dụ chạy được, lỗi thường gặp, câu hỏi phỏng vấn kèm gợi ý, bài tập.

- **Web**: Next.js 16 App Router (`web/`), chạy độc lập: bundle `lessons/` lúc build (`import.meta.glob`), prerender mọi bài, route theo locale `/vi/...`, `/en/...`, syntax highlight bằng rehype-highlight. Tiến độ học lưu trong `localStorage` của trình duyệt.
- **API** (tuỳ chọn, để học NestJS): NestJS 12 (thư mục gốc), đọc bài học từ `lessons/<lang>/` và lưu tiến độ vào `data/progress.json`. Web không gọi API.

## Chạy

Yêu cầu: Node.js ≥ 22.22 (Nest CLI 12 yêu cầu), npm 11.

```bash
npm --prefix web install    # Web
npm run web:dev             # Web  -> http://localhost:3000

npm install                 # API (tuỳ chọn)
npm run start:dev           # API  -> http://localhost:3001
```

## Deploy (Vercel)

1. Import repo trên vercel.com → **Root Directory**: `web`. Giữ bật "Include files outside the root directory" (web cần đọc `../lessons`).
2. Deploy. Không cần biến môi trường.

GitHub Pages không dùng được: app cần `proxy.ts` (redirect `/` → `/vi`) và Partial Prerender, không export tĩnh được.

> npm 10.9 bị lỗi `Cannot read properties of null (reading 'edgesOut')` khi cài: dùng `npx npm@11 install` hoặc `npm i -g npm@11`.

## API

| Method | Path | Mô tả |
|---|---|---|
| GET | `/lessons?lang=vi\|en` | Roadmap theo cấp độ, kèm `done` cho từng bài |
| GET | `/lessons/:id?lang=vi\|en` | Nội dung markdown, `prev` / `next` |
| PUT | `/lessons/:id/done` | Đánh dấu đã học (204) |
| DELETE | `/lessons/:id/done` | Bỏ đánh dấu (204) |

Biến môi trường (tuỳ chọn): `PORT` (3001), `LESSONS_DIR`, `PROGRESS_FILE`.

## Cấu trúc

```
.
├── lessons/                     # Nội dung học
│   ├── roadmap.json             # Thứ tự bài, tiêu đề vi/en
│   ├── vi/<id>.md
│   └── en/<id>.md
├── src/                         # NestJS API
│   ├── main.ts
│   ├── app.module.ts
│   └── lessons/
│       ├── enums/lang.enum.ts
│       ├── interfaces/lesson.interface.ts
│       ├── lessons.module.ts
│       ├── lessons.controller.ts
│       ├── lessons.service.ts
│       ├── progress.service.ts
│       └── progress.service.spec.ts
├── test/
│   └── lessons.e2e-spec.ts
└── web/                         # Next.js
    ├── proxy.ts                 # "/" -> "/vi"
    ├── app/
    │   ├── globals.css
    │   └── [lang]/
    │       ├── layout.tsx       # Root layout, header sticky + nút đổi ngôn ngữ
    │       ├── page.tsx         # Trang lộ trình
    │       ├── loading.tsx
    │       ├── error.tsx
    │       ├── not-found.tsx
    │       ├── dictionaries.ts
    │       ├── dictionaries/{vi,en}.json
    │       └── lessons/[id]/page.tsx
    ├── components/
    │   ├── markdown.tsx         # react-markdown + rehype-highlight
    │   ├── language-switcher.tsx
    │   ├── roadmap.tsx          # Danh sách bài + tiến độ (client)
    │   └── done-button.tsx
    └── lib/
        ├── lessons.ts           # Roadmap + nội dung .md (bundle lúc build)
        ├── progress.ts          # Tiến độ trong localStorage
        └── i18n.ts              # locales, hasLocale
```

## Thêm bài học

1. Thêm `{ "id": "...", "title": { "vi": "...", "en": "..." } }` vào `lessons/roadmap.json`.
2. Tạo `lessons/vi/<id>.md` (mục `## Mục tiêu`, `## Khái niệm`, `## Ví dụ`, `## Lỗi thường gặp`, `## Câu hỏi phỏng vấn`, `## Bài tập`, `## Đọc thêm`) và `lessons/en/<id>.md` (`## Goals`, `## Concepts`, `## Examples`, `## Common mistakes`, `## Interview questions`, `## Exercises`, `## Further reading`).
3. Web: build lại (dev server tự nạp). API: khởi động lại (roadmap được nạp lúc start).

## Kiểm tra

```bash
npm test            # unit
npm run test:e2e    # e2e (supertest)
npm run lint
npm --prefix web run lint
npm --prefix web run build
```
