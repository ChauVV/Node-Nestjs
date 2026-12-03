import { Injectable, OnModuleInit } from '@nestjs/common';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Lưu danh sách id bài đã học vào một file JSON. */
@Injectable()
export class ProgressService implements OnModuleInit {
  private readonly file = process.env.PROGRESS_FILE ?? join(process.cwd(), 'data', 'progress.json');
  private readonly done = new Set<string>();
  private writes: Promise<void> = Promise.resolve();

  async onModuleInit() {
    try {
      for (const id of JSON.parse(await readFile(this.file, 'utf8')) as string[]) this.done.add(id);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  isDone(id: string) {
    return this.done.has(id);
  }

  set(id: string, done: boolean) {
    if (done) this.done.add(id);
    else this.done.delete(id);
    // Ghi tuần tự: hai request đồng thời không được ghi đè file của nhau.
    const write = this.writes.then(() => this.save());
    this.writes = write.catch(() => {});
    return write;
  }

  // ponytail: file JSON cho 1 người dùng; chuyển sang DB khi có nhiều user.
  private async save() {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify([...this.done], null, 2));
    await rename(tmp, this.file); // rename là atomic: file không bao giờ bị ghi dở
  }
}
