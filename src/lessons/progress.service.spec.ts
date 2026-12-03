import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProgressService } from './progress.service.js';

describe('ProgressService', () => {
  it('persists concurrent updates without losing any', async () => {
    process.env.PROGRESS_FILE = join(await mkdtemp(join(tmpdir(), 'progress-')), 'progress.json');
    const service = new ProgressService();
    await service.onModuleInit(); // file chưa tồn tại -> không lỗi

    await Promise.all([service.set('a', true), service.set('b', true), service.set('c', true), service.set('a', false)]);

    const saved = JSON.parse(await readFile(process.env.PROGRESS_FILE, 'utf8')) as string[];
    expect(saved.sort()).toEqual(['b', 'c']);

    const reloaded = new ProgressService();
    await reloaded.onModuleInit();
    expect(reloaded.isDone('b')).toBe(true);
    expect(reloaded.isDone('a')).toBe(false);
  });
});
