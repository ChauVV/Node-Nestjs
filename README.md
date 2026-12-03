# Node.js Mastery

Web app học Node.js theo lộ trình **Junior → Middle → Senior → Master** (34 bài), song ngữ **Tiếng Việt / English**. Mỗi bài có: mục tiêu, khái niệm, ví dụ chạy được, lỗi thường gặp, câu hỏi phỏng vấn kèm gợi ý, bài tập.

- **API**: NestJS 12 (thư mục gốc), đọc bài học từ `lessons/<lang>/` và lưu tiến độ vào `data/progress.json`.
- **Web**: Next.js 16 App Router (`web/`), route theo locale `/vi/...`, `/en/...`, render markdown có syntax highlight (rehype-highlight, chạy trên server), đánh dấu bài đã học qua Server Action.

## Chạy

Yêu cầu: Node.js ≥ 22.22 (Nest CLI 12 yêu cầu), npm 11.

```bash
npm install                 # API
npm --prefix web install    # Web

npm run start:dev           # API  -> http://localhost:3001
npm run web:dev             # Web  -> http://localhost:3000 (terminal khác)
```

> npm 10.9 bị lỗi `Cannot read properties of null (reading 'edgesOut')` khi cài: dùng `npx npm@11 install` hoặc `npm i -g npm@11`.

## API

| Method | Path | Mô tả |
|---|---|---|
| GET | `/lessons?lang=vi\|en` | Roadmap theo cấp độ, kèm `done` cho từng bài |
| GET | `/lessons/:id?lang=vi\|en` | Nội dung markdown, `prev` / `next` |
| PUT | `/lessons/:id/done` | Đánh dấu đã học (204) |
| DELETE | `/lessons/:id/done` | Bỏ đánh dấu (204) |

Biến môi trường (tuỳ chọn): `PORT` (3001), `LESSONS_DIR`, `PROGRESS_FILE`. Web đọc `API_URL` (mặc định `http://localhost:3001`).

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
    │   └── done-button.tsx
    └── lib/
        ├── api.ts               # Gọi API + kiểu dữ liệu
        ├── actions.ts           # Server Actions
        └── i18n.ts              # locales, hasLocale
```

## Thêm bài học

1. Thêm `{ "id": "...", "title": { "vi": "...", "en": "..." } }` vào `lessons/roadmap.json`.
2. Tạo `lessons/vi/<id>.md` (mục `## Mục tiêu`, `## Khái niệm`, `## Ví dụ`, `## Lỗi thường gặp`, `## Câu hỏi phỏng vấn`, `## Bài tập`, `## Đọc thêm`) và `lessons/en/<id>.md` (`## Goals`, `## Concepts`, `## Examples`, `## Common mistakes`, `## Interview questions`, `## Exercises`, `## Further reading`).
3. Khởi động lại API (roadmap được nạp lúc start; nội dung `.md` đọc mỗi request).

## Kiểm tra

```bash
npm test            # unit
npm run test:e2e    # e2e (supertest)
npm run lint
npm --prefix web run lint
npm --prefix web run build
```
