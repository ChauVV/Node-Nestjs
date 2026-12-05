import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';

describe('Lessons API (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    process.env.PROGRESS_FILE = join(await mkdtemp(join(tmpdir(), 'progress-')), 'progress.json');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it('GET /lessons returns the courses with progress', async () => {
    const res = await request(app.getHttpServer()).get('/lessons').expect(200);
    expect(res.body.map((c: { id: string }) => c.id)).toEqual(['nodejs', 'nestjs', 'projects']);
    expect(res.body[0].levels[0].title).toBe('Junior');
    expect(res.body[0].levels[0].lessons[0]).toMatchObject({ id: 'node-runtime', done: false });
  });

  it('GET /lessons/:id returns content and neighbours', async () => {
    const res = await request(app.getHttpServer()).get('/lessons/node-runtime').expect(200);
    expect(res.body.content).toContain('## Mục tiêu');
    expect(res.body.course).toEqual({ id: 'nodejs', title: 'Node.js' });
    expect(res.body.prev).toBeNull();
    expect(res.body.next.id).toBe('modules');
  });

  it('prev/next stay inside a course', async () => {
    const res = await request(app.getHttpServer()).get('/lessons/nest-intro').expect(200);
    expect(res.body.course.id).toBe('nestjs');
    expect(res.body.prev).toBeNull();
  });

  it('?lang=en localizes titles; unknown lang is rejected', async () => {
    const res = await request(app.getHttpServer()).get('/lessons?lang=en').expect(200);
    expect(res.body[0].levels[0].lessons[1].title).toBe('CommonJS and ES Modules');
    await request(app.getHttpServer()).get('/lessons?lang=fr').expect(400);
  });

  it('rejects ids outside courses.json (path traversal)', async () => {
    await request(app.getHttpServer()).get('/lessons/..%2Fpackage').expect(404);
    await request(app.getHttpServer()).put('/lessons/nope/done').expect(404);
  });

  it('PUT/DELETE /lessons/:id/done toggles progress', async () => {
    const server = app.getHttpServer();
    await request(server).put('/lessons/node-runtime/done').expect(204);
    expect((await request(server).get('/lessons/node-runtime')).body.done).toBe(true);
    await request(server).delete('/lessons/node-runtime/done').expect(204);
    expect((await request(server).get('/lessons/node-runtime')).body.done).toBe(false);
  });
});
