import type { Locale } from "./i18n";

// Kiểu dữ liệu khớp với src/lessons/interfaces/lesson.interface.ts của API.
export interface LessonMeta {
  id: string;
  title: string;
}

export interface LessonSummary extends LessonMeta {
  done: boolean;
}

export interface Level {
  level: string;
  description: string;
  lessons: LessonSummary[];
}

export interface LessonDetail extends LessonSummary {
  level: string;
  content: string;
  prev: LessonMeta | null;
  next: LessonMeta | null;
}

export const API_URL = process.env.API_URL ?? "http://localhost:3001";

export async function getRoadmap(lang: Locale): Promise<Level[]> {
  const res = await fetch(`${API_URL}/lessons?lang=${lang}`);
  if (!res.ok) throw new Error(`GET /lessons failed: ${res.status}`);
  return res.json();
}

export async function getLesson(id: string, lang: Locale): Promise<LessonDetail | null> {
  const res = await fetch(`${API_URL}/lessons/${encodeURIComponent(id)}?lang=${lang}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /lessons/${id} failed: ${res.status}`);
  return res.json();
}
