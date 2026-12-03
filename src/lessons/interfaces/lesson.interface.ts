import type { Lang } from '../enums/lang.enum.js';

type Localized = Record<Lang, string>;

/** Dạng dữ liệu trong lessons/roadmap.json */
export interface RoadmapLevel {
  level: string;
  description: Localized;
  lessons: { id: string; title: Localized }[];
}

// Dạng trả về cho client: chuỗi đã chọn theo ngôn ngữ.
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
