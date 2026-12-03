import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Lang } from './enums/lang.enum.js';
import type { LessonDetail, Level, RoadmapLevel } from './interfaces/lesson.interface.js';
import { ProgressService } from './progress.service.js';

const PLACEHOLDER: Record<Lang, string> = {
  [Lang.Vi]: '_Bài này đang được viết._',
  [Lang.En]: '_This lesson is being written._',
};

@Injectable()
export class LessonsService implements OnModuleInit {
  private readonly dir = process.env.LESSONS_DIR ?? join(process.cwd(), 'lessons');
  private roadmap: RoadmapLevel[] = [];

  constructor(private readonly progress: ProgressService) {}

  async onModuleInit() {
    this.roadmap = JSON.parse(await readFile(join(this.dir, 'roadmap.json'), 'utf8')) as RoadmapLevel[];
  }

  findAll(lang: Lang): Level[] {
    return this.roadmap.map((l) => ({
      level: l.level,
      description: l.description[lang],
      lessons: l.lessons.map((lesson) => ({
        id: lesson.id,
        title: lesson.title[lang],
        done: this.progress.isDone(lesson.id),
      })),
    }));
  }

  async findOne(id: string, lang: Lang): Promise<LessonDetail> {
    const flat = this.roadmap.flatMap((l) =>
      l.lessons.map((lesson) => ({ id: lesson.id, title: lesson.title[lang], level: l.level })),
    );
    const i = flat.findIndex((lesson) => lesson.id === id);
    // Chỉ id có trong roadmap mới được đọc file -> chặn path traversal (vd. id = "../package").
    if (i === -1) throw new NotFoundException(`Lesson "${id}" not found`);

    const content = await readFile(join(this.dir, lang, `${id}.md`), 'utf8').catch(() => PLACEHOLDER[lang]);
    const meta = (l?: { id: string; title: string }) => (l ? { id: l.id, title: l.title } : null);
    return {
      ...flat[i],
      done: this.progress.isDone(id),
      content,
      prev: meta(flat[i - 1]),
      next: meta(flat[i + 1]),
    };
  }

  async setDone(id: string, done: boolean) {
    if (!this.roadmap.some((l) => l.lessons.some((lesson) => lesson.id === id))) {
      throw new NotFoundException(`Lesson "${id}" not found`);
    }
    await this.progress.set(id, done);
  }
}
