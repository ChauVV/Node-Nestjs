import type { Lang } from '../enums/lang.enum.js';

type Localized = Record<Lang, string>;

/** Dạng dữ liệu trong lessons/courses.json */
export interface CourseData {
  id: string;
  title: Localized;
  description: Localized;
  levels: {
    title: Localized;
    description: Localized;
    lessons: { id: string; title: Localized }[];
  }[];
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
  title: string;
  description: string;
  lessons: LessonSummary[];
}

export interface Course {
  id: string;
  title: string;
  description: string;
  levels: Level[];
}

export interface LessonDetail extends LessonSummary {
  course: LessonMeta;
  level: string;
  content: string;
  prev: LessonMeta | null;
  next: LessonMeta | null;
}
