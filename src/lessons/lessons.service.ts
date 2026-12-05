import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Lang } from './enums/lang.enum.js';
import type { Course, CourseData, LessonDetail } from './interfaces/lesson.interface.js';
import { ProgressService } from './progress.service.js';

const PLACEHOLDER: Record<Lang, string> = {
  [Lang.Vi]: '_Bài này đang được viết._',
  [Lang.En]: '_This lesson is being written._',
};

@Injectable()
export class LessonsService implements OnModuleInit {
  private readonly dir = process.env.LESSONS_DIR ?? join(process.cwd(), 'lessons');
  private courses: CourseData[] = [];

  constructor(private readonly progress: ProgressService) {}

  async onModuleInit() {
    this.courses = JSON.parse(await readFile(join(this.dir, 'courses.json'), 'utf8')) as CourseData[];
  }

  findAll(lang: Lang): Course[] {
    return this.courses.map((c) => ({
      id: c.id,
      title: c.title[lang],
      description: c.description[lang],
      levels: c.levels.map((l) => ({
        title: l.title[lang],
        description: l.description[lang],
        lessons: l.lessons.map((lesson) => ({
          id: lesson.id,
          title: lesson.title[lang],
          done: this.progress.isDone(lesson.id),
        })),
      })),
    }));
  }

  async findOne(id: string, lang: Lang): Promise<LessonDetail> {
    for (const c of this.courses) {
      // prev/next chỉ đi trong cùng một khóa học.
      const flat = c.levels.flatMap((l) =>
        l.lessons.map((lesson) => ({ id: lesson.id, title: lesson.title[lang], level: l.title[lang] })),
      );
      const i = flat.findIndex((lesson) => lesson.id === id);
      if (i === -1) continue;

      // Chỉ id có trong courses.json mới được đọc file -> chặn path traversal (vd. id = "../package").
      const content = await readFile(join(this.dir, lang, `${id}.md`), 'utf8').catch(() => PLACEHOLDER[lang]);
      const meta = (l?: { id: string; title: string }) => (l ? { id: l.id, title: l.title } : null);
      return {
        ...flat[i],
        course: { id: c.id, title: c.title[lang] },
        done: this.progress.isDone(id),
        content,
        prev: meta(flat[i - 1]),
        next: meta(flat[i + 1]),
      };
    }
    throw new NotFoundException(`Lesson "${id}" not found`);
  }

  async setDone(id: string, done: boolean) {
    if (!this.courses.some((c) => c.levels.some((l) => l.lessons.some((lesson) => lesson.id === id)))) {
      throw new NotFoundException(`Lesson "${id}" not found`);
    }
    await this.progress.set(id, done);
  }
}
