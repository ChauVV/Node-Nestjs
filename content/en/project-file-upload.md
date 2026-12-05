## Goals

We build an image service in the style of "upload an avatar / product photo": the browser uploads **directly to S3** (MinIO in dev), the API only grants permission and confirms, and thumbnail generation runs in a background worker. The API never has to receive a single byte of image data.

Features:

- `POST /uploads` checks the filename, `contentType` and size, then returns a **presigned POST** valid for 5 minutes. S3 itself rejects files larger than 10 MB or with the wrong `Content-Type`.
- `POST /images/:id/complete` confirms the file is in storage, reads its **magic bytes** to learn the real file type, then pushes a job into BullMQ.
- A separate worker process runs the processor in a **worker thread** (sandboxed processor): it uses sharp to create 3 WebP versions (200, 800, 1600 px), strips EXIF, and computes a blurhash.
- `GET /images/:id/events` (SSE) reports progress. `GET /images/:id` returns the status plus a **presigned GET URL** for each version.
- A scheduled job cleans up "orphaned" uploads (a URL was requested but never confirmed).

You will practice: presigned URLs with AWS SDK v3, not trusting client data (the Securing Node.js applications lesson), BullMQ with retries, `jobId` and job schedulers (the Background jobs with BullMQ lesson), moving CPU-heavy work off the main thread (the worker_threads for CPU-heavy work lesson), and SSE (the Realtime: WebSocket and Server-Sent Events lesson).

## Architecture

```text
Browser ─1. POST /uploads {filename, contentType, size}──► API (NestJS) ── INSERT images (PENDING)
   │     ◄──────── {imageId, url, fields} (presigned POST) ──┘
   ├─2. multipart POST directly to ───────────► MinIO/S3: incoming/<id>
   ├─3. POST /images/:id/complete ──► API: HeadObject + read the first 12 bytes (magic bytes)
   │                                  UPDATE → PROCESSING, queue.add(jobId = img-<id>)
   │                                                     ▼
   │                                          Redis (queue "images")
   │                                                     ▼
   │                    Worker process ──► worker thread: sharp → images/<id>/{thumb,medium,large}.webp
   │                                                      UPDATE → READY, delete incoming/<id>
   ├─4. GET /images/:id/events (SSE) ◄── API ◄── QueueEvents (progress / completed / failed)
   └─5. GET /images/:id ──► presigned GET URL for each version (or a CDN URL)
```

The `images` table holds the status `PENDING → PROCESSING → READY | FAILED`, along with `width`, `height`, `blurhash` and `variants` (a JSON map from version name → storage key).

| Method | Path | Description |
|---|---|---|
| POST | `/uploads` | Validate, create a `PENDING` record, return a presigned POST |
| POST | `/images/:id/complete` | Check the real file in storage, move to `PROCESSING`, enqueue (safe to call many times) |
| GET | `/images/:id` | Status, dimensions, blurhash, signed URLs for the versions |
| GET | `/images/:id/events` | SSE: `progress`, `ready`, `failed` |

Design decisions:

- **Upload directly to S3.** The API carries no bandwidth or RAM load and isn't limited by body size or the load balancer's timeout. The price is an extra confirmation step and a cleanup mechanism.
- **Presigned POST instead of PUT.** PUT is simpler (raw body), but can only sign one fixed `Content-Length`. A POST policy has a `content-length-range` condition, so S3 blocks oversized files itself. Whichever you use, you still have to check again after the upload.
- **Don't trust the client.** `contentType` and the file extension are just claims. We check three layers: the S3 policy, the magic bytes at the confirmation step, and a real sharp decode in the worker.
- **Don't serve the original file.** The file the client sent lives in the `incoming/` "quarantine" area. What gets served is a version re-encoded to WebP, with no EXIF (GPS location) or odd payloads tucked inside.
- **Separate worker process, processor in a worker thread.** sharp (libvips) already processes images off the event loop, but blurhash is pure JS that runs synchronously. A sandboxed processor keeps the worker's main thread free to renew job locks, and caps the number of images processed in parallel by CPU count.
- **Private bucket.** Clients read images through time-limited presigned GETs, or through a CDN in front of the bucket.

## Implementation

### Step 1: Create the project and infrastructure

```bash
npx @nestjs/cli@latest new image-service   # Nest 12 asks for the module system: choose CommonJS
cd image-service
npm i @nestjs/typeorm typeorm pg @nestjs/bullmq bullmq class-validator class-transformer \
  @aws-sdk/client-s3 @aws-sdk/s3-presigned-post @aws-sdk/s3-request-presigner sharp blurhash
```

The official `minio/minio` image is no longer published on Docker Hub, so we use a community fork that keeps the same S3 API. The code only talks through the S3 API, so switching to RustFS, SeaweedFS or real S3 requires no changes.

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: images }
    ports: ['5432:5432']
  redis:
    image: redis:7
    command: ['redis-server', '--maxmemory-policy', 'noeviction'] # BullMQ needs noeviction
    ports: ['6379:6379']
  minio:
    image: pgsty/minio:RELEASE.2026-08-04T00-00-00Z # MinIO fork, keeps the MINIO_* variables
    command: ['server', '/data', '--console-address', ':9001']
    environment: { MINIO_ROOT_USER: minio, MINIO_ROOT_PASSWORD: minio-secret }
    ports: ['9000:9000', '9001:9001'] # 9000: S3 API, 9001: console
    volumes: ['minio-data:/data']
volumes:
  minio-data:
```

```dotenv
# .env
DATABASE_URL=postgres://app:app@localhost:5432/images
REDIS_HOST=localhost
S3_ENDPOINT=http://localhost:9000
S3_PUBLIC_ENDPOINT=http://localhost:9000
S3_BUCKET=images
S3_ACCESS_KEY=minio
S3_SECRET_KEY=minio-secret
```

### Step 2: Configuration and the S3 client

The API, the worker and every worker thread import this config file. `process.loadEnvFile()` is built into Node 22, so there's no need for `dotenv`.

```ts
// src/config.ts
try {
  process.loadEnvFile(); // read .env; in production the orchestrator provides env
} catch {}

export const config = {
  databaseUrl: process.env.DATABASE_URL!,
  redis: { host: process.env.REDIS_HOST ?? 'localhost', port: Number(process.env.REDIS_PORT ?? 6379) },
  bucket: process.env.S3_BUCKET ?? 'images',
  maxBytes: 10 * 1024 * 1024,
};
```

```ts
// src/storage/s3.ts
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from '../config';

const base = {
  region: 'us-east-1',
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY!, secretAccessKey: process.env.S3_SECRET_KEY! },
  forcePathStyle: true, // MinIO: http://host:9000/<bucket>/<key>
  // Recent SDK v3 versions add a CRC32 checksum by default, which breaks presigned URLs used from browsers
  requestChecksumCalculation: 'WHEN_REQUIRED' as const,
  responseChecksumValidation: 'WHEN_REQUIRED' as const,
};

// Internal client: the API and worker call storage
export const s3 = new S3Client({ ...base, endpoint: process.env.S3_ENDPOINT });
// Client used only to SIGN URLs: the host must be an address the browser can reach
export const s3Public = new S3Client({ ...base, endpoint: process.env.S3_PUBLIC_ENDPOINT });

export async function ensureBucket() {
  await s3.send(new HeadBucketCommand({ Bucket: config.bucket })).catch(() =>
    s3.send(new CreateBucketCommand({ Bucket: config.bucket })),
  );
}
```

### Step 3: Entity and module

```ts
// src/images/image.entity.ts
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type ImageStatus = 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';

@Entity('images')
@Index(['status', 'createdAt']) // the cleanup job looks for old PENDING rows
export class Image {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column() ownerId: string;
  @Column() filename: string;
  @Column() contentType: string;
  @Column({ type: 'int' }) size: number;
  @Column({ type: 'varchar', default: 'PENDING' }) status: ImageStatus;
  @Column({ type: 'int', nullable: true }) width: number | null;
  @Column({ type: 'int', nullable: true }) height: number | null;
  @Column({ type: 'varchar', nullable: true }) blurhash: string | null;
  @Column({ type: 'jsonb', nullable: true }) variants: Record<string, string> | null;
  @Column({ type: 'varchar', nullable: true }) error: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}
```

```ts
// src/app.module.ts
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: config.databaseUrl,
      autoLoadEntities: true,
      synchronize: true, // dev ONLY; production uses migrations (the Databases in NestJS lesson)
    }),
    TypeOrmModule.forFeature([Image]),
    BullModule.forRoot({ connection: config.redis }),
    BullModule.registerQueue({
      name: 'images',
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { age: 24 * 3600 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    }),
  ],
  controllers: [ImagesController],
  providers: [ImagesService, ImageEvents],
})
export class AppModule {}
```

In `src/main.ts`, call `await ensureBucket()` before `NestFactory.create`, then enable `app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }))` and `app.enableShutdownHooks()`.

### Step 4: Issue a presigned POST

```ts
// src/images/create-upload.dto.ts
export class CreateUploadDto {
  @IsString() @Length(1, 200) filename: string;
  @IsIn(['image/jpeg', 'image/png', 'image/webp']) contentType: string;
  @IsInt() @Min(1) @Max(config.maxBytes) size: number;
}
```

```ts
// src/images/images.service.ts (part 1)
@Injectable()
export class ImagesService {
  constructor(
    @InjectRepository(Image) private readonly repo: Repository<Image>,
    @InjectQueue('images') private readonly queue: Queue,
  ) {}

  async createUpload(ownerId: string, dto: CreateUploadDto) {
    const image = await this.repo.save(
      this.repo.create({ ownerId, filename: dto.filename, contentType: dto.contentType, size: dto.size }),
    );
    const { url, fields } = await createPresignedPost(s3Public, {
      Bucket: config.bucket,
      Key: `incoming/${image.id}`, // the server picks the key, never the client's filename
      Conditions: [
        ['content-length-range', 1, config.maxBytes], // S3 rejects files > 10 MB
        ['eq', '$Content-Type', dto.contentType],
      ],
      Fields: { 'Content-Type': dto.contentType },
      Expires: 300, // seconds
    });
    return { imageId: image.id, url, fields };
  }
```

### Step 5: Confirm the upload and check magic bytes

Anyone can fake a `.jpg` extension or a `Content-Type` header. Only the first few bytes of the file (magic bytes, see the Buffer, binary data and encodings lesson) reveal the real format.

```ts
// src/images/magic-bytes.ts
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function detectImageType(h: Buffer): string | null {
  if (h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (h.subarray(0, 8).equals(PNG)) return 'image/png';
  if (h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
```

```ts
// src/images/images.service.ts (part 2)
  async complete(ownerId: string, id: string) {
    const image = await this.repo.findOneBy({ id, ownerId });
    if (!image) throw new NotFoundException();
    if (image.status === 'READY' || image.status === 'FAILED') return { id, status: image.status };
    if (image.status === 'PENDING') await this.verifyAndMark(image);
    // Already PROCESSING (even if a previous call crashed after the UPDATE): add again, BullMQ ignores a duplicate jobId
    await this.queue.add('thumbnail', { imageId: id }, { jobId: `img-${id}` });
    return { id, status: 'PROCESSING' };
  }

  private async verifyAndMark(image: Image) {
    const Key = `incoming/${image.id}`;
    const head = await s3.send(new HeadObjectCommand({ Bucket: config.bucket, Key })).catch(() => null);
    if (!head) throw new BadRequestException('File has not been uploaded');

    // Read only the first 12 bytes with Range, instead of downloading the whole file to the API
    const part = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key, Range: 'bytes=0-11' }));
    const type = detectImageType(Buffer.from(await part.Body!.transformToByteArray()));
    if (!type) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key }));
      await this.repo.update({ id: image.id }, { status: 'FAILED', error: 'not an image' });
      throw new UnprocessableEntityException('File is not a JPEG/PNG/WebP');
    }
    // Conditional UPDATE: with two concurrent complete requests, only one can change the status
    await this.repo.update(
      { id: image.id, status: 'PENDING' },
      { status: 'PROCESSING', contentType: type, size: head.ContentLength ?? image.size },
    );
  }
```

### Step 6: The worker and the sandboxed processor

Pass a **file path** instead of a function to `Worker`, together with `useWorkerThreads: true`. BullMQ then runs the processor in a pool of worker threads, with each running job occupying one thread.

```ts
// src/worker/main.ts — run with: node dist/worker/main.js
import 'sharp'; // glibc Linux: the main thread must load sharp before creating worker threads
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { Queue, Worker } from 'bullmq';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { LessThan } from 'typeorm';
import { config } from '../config';
import { s3 } from '../storage/s3';
import { getDataSource } from '../db';
import { Image } from '../images/image.entity';

const connection = config.redis;

const images = new Worker('images', join(__dirname, 'thumbnail.processor.js'), {
  connection,
  useWorkerThreads: true,
  concurrency: Math.max(1, availableParallelism() - 1), // at most N threads at once
});

// Out of retries or a permanent error → mark FAILED so the client stops waiting
images.on('failed', async (job, err) => {
  if (!job) return;
  const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err.name === 'UnrecoverableError';
  if (!exhausted) return;
  const repo = (await getDataSource()).getRepository(Image);
  await repo.update({ id: job.data.imageId }, { status: 'FAILED', error: err.message });
});

// Clean up orphaned uploads: PENDING for more than 24 hours
const maintenance = new Queue('maintenance', { connection });
void maintenance.upsertJobScheduler('cleanup-orphans', { every: 3600_000 }, { name: 'cleanup-orphans' });
const cleaner = new Worker(
  'maintenance',
  async () => {
    const repo = (await getDataSource()).getRepository(Image);
    const stale = await repo.find({
      where: { status: 'PENDING', createdAt: LessThan(new Date(Date.now() - 24 * 3600_000)) },
      take: 500,
    });
    for (const img of stale) {
      // DeleteObject doesn't fail if the key doesn't exist (the client never uploaded)
      await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: `incoming/${img.id}` }));
      await repo.delete({ id: img.id, status: 'PENDING' });
    }
    return { removed: stale.length };
  },
  { connection },
);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await Promise.all([images.close(), cleaner.close(), maintenance.close()]); // wait for running jobs to finish
    process.exit(0);
  });
}
```

`src/db.ts` creates a lazy DataSource for code that runs without Nest. Each worker thread has its own module instances and therefore its own pool, so keep the pool small:

```ts
// src/db.ts
import { DataSource } from 'typeorm';
import { config } from './config';
import { Image } from './images/image.entity';

let ready: Promise<DataSource> | undefined;
export const getDataSource = () =>
  (ready ??= new DataSource({ type: 'postgres', url: config.databaseUrl, entities: [Image], extra: { max: 2 } }).initialize());
```

```ts
// src/worker/thumbnail.processor.ts — runs in a worker thread, not the main thread
import { SandboxedJob, UnrecoverableError } from 'bullmq';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { encode } from 'blurhash';
import { config } from '../config';
import { s3 } from '../storage/s3';
import { getDataSource } from '../db';
import { Image } from '../images/image.entity';

const VARIANTS = [
  { name: 'thumb', width: 200 },
  { name: 'medium', width: 800 },
  { name: 'large', width: 1600 },
];
const MAX_PIXELS = 40_000_000; // blocks "decompression bombs": a 50 KB file that decodes to several GB

export default async function (job: SandboxedJob<{ imageId: string }>) {
  const { imageId } = job.data;
  const repo = (await getDataSource()).getRepository(Image);
  const image = await repo.findOneBy({ id: imageId });
  if (!image || image.status === 'READY') return { skipped: true }; // job ran again: idempotent

  const incomingKey = `incoming/${imageId}`;
  const obj = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key: incomingKey }));
  const input = Buffer.from(await obj.Body!.transformToByteArray()); // at most 10 MB, so buffering is fine

  const base = sharp(input, { limitInputPixels: MAX_PIXELS }).rotate(); // rotate according to EXIF Orientation
  const meta = await base.metadata().catch(() => null);
  if (!meta?.width || !meta.height || !['jpeg', 'png', 'webp'].includes(meta.format ?? '')) {
    throw new UnrecoverableError('not a decodable image'); // retrying won't help
  }
  if (meta.width * meta.height > MAX_PIXELS) throw new UnrecoverableError('image too large');
  await job.updateProgress(10);

  const variants: Record<string, string> = {};
  for (const [i, v] of VARIANTS.entries()) {
    // By default sharp strips all metadata (EXIF, GPS) from the output image
    const body = await base.clone().resize({ width: v.width, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    const Key = `images/${imageId}/${v.name}.webp`;
    await s3.send(new PutObjectCommand({
      Bucket: config.bucket, Key, Body: body, ContentType: 'image/webp',
      CacheControl: 'public, max-age=31536000, immutable', // the key is never overwritten with different content
    }));
    variants[v.name] = Key;
    await job.updateProgress(10 + Math.round(((i + 1) / VARIANTS.length) * 80));
  }

  // encode() is pure, synchronous, CPU-hungry JS: the main reason to run in a worker thread
  const { data, info } = await base.clone().raw().ensureAlpha().resize(32, 32, { fit: 'inside' })
    .toBuffer({ resolveWithObject: true });
  const blurhash = encode(new Uint8ClampedArray(data), info.width, info.height, 4, 3);

  const rotated = (meta.orientation ?? 1) >= 5; // EXIF 5–8 rotate 90°: swap width and height
  await repo.update({ id: imageId }, {
    status: 'READY', blurhash, variants, error: null,
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
  });
  await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: incomingKey })); // drop the unprocessed original
  return { variants };
}
```

### Step 7: Progress over SSE and image read URLs

Each API process has only **one** `QueueEvents`, and fans out to SSE clients in memory (see the Realtime lesson).

```ts
// src/images/image-events.service.ts
@Injectable()
export class ImageEvents implements OnModuleDestroy {
  private readonly qe = new QueueEvents('images', { connection: config.redis });
  constructor(@InjectRepository(Image) private readonly repo: Repository<Image>) {}

  stream(id: string): Observable<MessageEvent> {
    const jobId = `img-${id}`;
    return new Observable<MessageEvent>((sub) => {
      const onProgress = (e: { jobId: string; data: unknown }) =>
        e.jobId === jobId && sub.next({ type: 'progress', data: { progress: e.data } });
      const onDone = (type: 'ready' | 'failed') => (e: { jobId: string }) => {
        if (e.jobId !== jobId) return;
        sub.next({ type, data: { id } });
        sub.complete();
      };
      const onCompleted = onDone('ready');
      const onFailed = onDone('failed'); // QueueEvents only emits 'failed' when the job fails for good, not on every retry
      this.qe.on('progress', onProgress);
      this.qe.on('completed', onCompleted);
      this.qe.on('failed', onFailed);
      // The job may have finished BEFORE the client opened the SSE: check the DB once
      void this.repo.findOneBy({ id }).then((img) => {
        if (img?.status === 'READY') onCompleted({ jobId });
        if (img?.status === 'FAILED') onFailed({ jobId });
      });
      return () => {
        this.qe.off('progress', onProgress);
        this.qe.off('completed', onCompleted);
        this.qe.off('failed', onFailed);
      };
    });
  }

  onModuleDestroy() {
    return this.qe.close();
  }
}
```

```ts
// src/images/images.controller.ts
@Controller()
export class ImagesController {
  constructor(private readonly images: ImagesService, private readonly events: ImageEvents) {}

  @Post('uploads')
  create(@UserId() userId: string, @Body() dto: CreateUploadDto) {
    return this.images.createUpload(userId, dto);
  }

  @Post('images/:id/complete')
  complete(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.images.complete(userId, id);
  }

  @Get('images/:id')
  get(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.images.getWithUrls(userId, id); // signs a GetObject per variant with getSignedUrl(s3Public, ..., { expiresIn: 3600 })
  }

  @Sse('images/:id/events')
  stream(@Param('id', ParseUUIDPipe) id: string): Observable<MessageEvent> {
    return this.events.stream(id);
  }
}
```

`@UserId()` here is a decorator that reads the `x-user-id` header to keep the demo short. For real use, replace it with the JWT guard from the A complete auth service project. Note that `EventSource` can't send arbitrary headers, so for SSE from the browser authenticate with a cookie.

## Try it out

```bash
docker compose up -d
npm run start:dev                 # terminal 1: API, creates the tables and the bucket
node --watch dist/worker/main.js  # terminal 2: worker (start after terminal 1 has finished building)
node scripts/upload.mjs ./cat.jpg # terminal 3
```

The script below does exactly what the browser would. `fs.openAsBlob` exists since Node 19.8, while `fetch` and `FormData` are globals.

```js
// scripts/upload.mjs
import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';

const API = 'http://localhost:3000';
const headers = { 'content-type': 'application/json', 'x-user-id': 'user-1' };
const path = process.argv[2];
const blob = await openAsBlob(path, { type: 'image/jpeg' });

const { imageId, url, fields } = await (await fetch(`${API}/uploads`, {
  method: 'POST', headers,
  body: JSON.stringify({ filename: basename(path), contentType: blob.type, size: blob.size }),
})).json();

const form = new FormData();
for (const [k, v] of Object.entries(fields)) form.append(k, v); // the policy fields first
form.append('file', blob, basename(path)); // the file MUST be the last field
console.log('upload →', (await fetch(url, { method: 'POST', body: form })).status);

console.log(await (await fetch(`${API}/images/${imageId}/complete`, { method: 'POST', headers })).json());
for (let i = 0; i < 20; i++) {
  const img = await (await fetch(`${API}/images/${imageId}`, { headers })).json();
  console.log(img.status, img.urls ?? img.error ?? '');
  if (img.status === 'READY' || img.status === 'FAILED') break;
  await new Promise((r) => setTimeout(r, 500));
}
```

```text
upload → 204
{ id: '3f1c…', status: 'PROCESSING' }
PROCESSING
READY {
  thumb: 'http://localhost:9000/images/images/3f1c…/thumb.webp?X-Amz-Algorithm=AWS4-HMAC-SHA256&…',
  medium: 'http://localhost:9000/images/images/3f1c…/medium.webp?X-Amz-Algorithm=…',
  large: 'http://localhost:9000/images/images/3f1c…/large.webp?X-Amz-Algorithm=…'
}
```

Try the failure cases too:

- Rename a `.txt` file to `.jpg` and upload it: the complete step returns `422`, and the record becomes `FAILED`.
- Upload a 15 MB file while declaring a `size` of 1 MB: MinIO returns `400 EntityTooLarge` because of the `content-length-range` policy.
- Open the SSE stream before calling complete: `curl -N -H 'x-user-id: user-1' localhost:3000/images/<id>/events` prints the `progress` events one by one, then `ready`.
- Open the MinIO console at `http://localhost:9001` to watch `incoming/` empty out and `images/<id>/` get 3 WebP files.

## Common mistakes

- **Uploading every file through the API with Multer.** The API spends RAM and bandwidth and easily hits the load balancer's timeout. This approach only suits small, infrequent files.
- **Trusting the client's `Content-Type` or file extension.** An attacker uploads HTML or an SVG containing script under a `.jpg` name. You must check magic bytes, actually decode the file, and only serve re-encoded versions.
- **Signing URLs with the internal endpoint** (`http://minio:9000` inside Docker). The browser can't resolve that name, and changing the host in the URL breaks the signature. Use a separate client with the public endpoint for signing.
- **Forgetting CORS when moving to real S3.** MinIO allows every origin by default, while an S3 bucket needs a CORS rule for `POST`/`PUT` from the frontend domain.
- **Recent AWS SDK v3 versions automatically add checksums** to presigned PUT/GET URLs, making browser uploads fail with `SignatureDoesNotMatch`. Set `requestChecksumCalculation` and `responseChecksumValidation` to `WHEN_REQUIRED`.
- **Putting image contents in `job.data`.** Redis bloats and slows down. A job should carry only an ID, while the file stays in storage.
- **Not limiting the pixel count.** A 50 KB PNG can decode to 30000×30000 pixels and OOM the worker.
- **Processing images inside the API process.** Even though sharp runs in a thread pool, 20 large images at once still eat all of the API's CPU and RAM, and latency on every endpoint shoots up.
- **Not cleaning up.** Every time a user abandons an upload, an object and a `PENDING` record are left behind forever.

## Extensions

1. Files larger than 100 MB: use multipart upload (`CreateMultipartUpload`, presign each `UploadPart`, then `CompleteMultipartUpload`).
2. Drop the complete endpoint: configure bucket notifications (S3 Event Notifications, or MinIO notify to a webhook/Redis) to enqueue automatically when an object is created.
3. Stream instead of buffering: pipe `Body` into `sharp()` and push the result with `Upload` from `@aws-sdk/lib-storage` (the Streams, pipeline and backpressure lesson).
4. Add a 1-day expiry lifecycle rule on the `incoming/` prefix as a second safety net, and a job that finds images stuck in `PROCESSING` for too long.
5. Put a CDN (CloudFront with Origin Access Control) in front of the bucket, and use stable URLs for variants so they can be cached forever.
6. Add a virus scanning step (ClamAV) before processing, and an AVIF version alongside WebP.
7. Hook up Bull Board to monitor the `images` queue, then try `kill -9` on the worker mid-job and watch the job get stalled and run again.

## Further reading

- [AWS S3: Uploading objects with presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)
- [AWS S3: Browser-based uploads using POST (policy)](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)
- [AWS SDK for JavaScript v3: S3 presigned POST](https://github.com/aws/aws-sdk-js-v3/tree/main/packages/s3-presigned-post)
- [BullMQ: Sandboxed processors](https://docs.bullmq.io/guide/workers/sandboxed-processors)
- [sharp: Installation (worker threads)](https://sharp.pixelplumbing.com/install) and [Output options](https://sharp.pixelplumbing.com/api-output)
- [NestJS: Server-Sent Events](https://docs.nestjs.com/techniques/server-sent-events)
- [OWASP: File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [Silo (the MinIO fork used in this lesson)](https://silo.pgsty.com/)
