import "server-only";
import courses from "../../content/courses.json";
import type { Locale } from "@/i18n/config";

// Bundle mọi file .md lúc build (Turbopack import.meta.glob, rule "?raw" trong next.config.ts):
// runtime không đọc file -> chạy được trên serverless (Vercel), không cần API.
const files = import.meta.glob<string>("*/*.md", {
  base: "../../content",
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
  title: string;
  description: string;
  lessons: LessonMeta[];
}

export interface Course {
  id: string;
  title: string;
  description: string;
  levels: Level[];
  lessonCount: number;
}

export interface LessonDetail extends LessonMeta {
  course: { id: string; title: string };
  level: string;
  content: string;
  prev: LessonMeta | null;
  next: LessonMeta | null;
}

export const courseIds = courses.map((c) => c.id);
export const lessonIds = courses.flatMap((c) => c.levels.flatMap((l) => l.lessons.map((lesson) => lesson.id)));

export function getCourses(lang: Locale): Course[] {
  return courses.map((c) => {
    const levels = c.levels.map((l) => ({
      title: l.title[lang],
      description: l.description[lang],
      lessons: l.lessons.map((lesson) => ({ id: lesson.id, title: lesson.title[lang] })),
    }));
    return {
      id: c.id,
      title: c.title[lang],
      description: c.description[lang],
      levels,
      lessonCount: levels.reduce((n, l) => n + l.lessons.length, 0),
    };
  });
}

export function getCourse(id: string, lang: Locale): Course | null {
  return getCourses(lang).find((c) => c.id === id) ?? null;
}

export function getLesson(id: string, lang: Locale): LessonDetail | null {
  for (const course of getCourses(lang)) {
    // prev/next chỉ đi trong cùng một khóa học.
    const flat = course.levels.flatMap((l) => l.lessons.map((lesson) => ({ ...lesson, level: l.title })));
    const i = flat.findIndex((lesson) => lesson.id === id);
    if (i === -1) continue;

    const meta = (l?: LessonMeta) => (l ? { id: l.id, title: l.title } : null);
    return {
      id: flat[i].id,
      title: flat[i].title,
      level: flat[i].level,
      course: { id: course.id, title: course.title },
      content: files[`./${lang}/${id}.md`] ?? PLACEHOLDER[lang],
      prev: meta(flat[i - 1]),
      next: meta(flat[i + 1]),
    };
  }
  return null;
}
