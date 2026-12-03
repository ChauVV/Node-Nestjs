import "server-only";
import roadmap from "../../lessons/roadmap.json";
import type { Locale } from "./i18n";

// Bundle mọi file .md lúc build (Turbopack import.meta.glob, rule "?raw" trong next.config.ts):
// runtime không đọc file -> chạy được trên serverless (Vercel), không cần API.
const files = import.meta.glob<string>("*/*.md", {
  base: "../../lessons",
  query: "?raw",
  import: "default",
  eager: true,
});

const PLACEHOLDER: Record<Locale, string> = {
  vi: "_Bài này đang được viết._",
  en: "_This lesson is being written._",
};

export interface LessonMeta {
  id: string;
  title: string;
}

export interface Level {
  level: string;
  description: string;
  lessons: LessonMeta[];
}

export interface LessonDetail extends LessonMeta {
  level: string;
  content: string;
  prev: LessonMeta | null;
  next: LessonMeta | null;
}

export const lessonIds = roadmap.flatMap((l) => l.lessons.map((lesson) => lesson.id));

export function getRoadmap(lang: Locale): Level[] {
  return roadmap.map((l) => ({
    level: l.level,
    description: l.description[lang],
    lessons: l.lessons.map((lesson) => ({ id: lesson.id, title: lesson.title[lang] })),
  }));
}

export function getLesson(id: string, lang: Locale): LessonDetail | null {
  const flat = getRoadmap(lang).flatMap((l) => l.lessons.map((lesson) => ({ ...lesson, level: l.level })));
  const i = flat.findIndex((lesson) => lesson.id === id);
  if (i === -1) return null;

  const meta = (l?: LessonMeta) => (l ? { id: l.id, title: l.title } : null);
  return {
    ...flat[i],
    content: files[`./${lang}/${id}.md`] ?? PLACEHOLDER[lang],
    prev: meta(flat[i - 1]),
    next: meta(flat[i + 1]),
  };
}
