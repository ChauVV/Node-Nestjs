## Mục tiêu

Ta xây một dịch vụ ảnh kiểu "upload avatar / ảnh sản phẩm": trình duyệt upload **thẳng lên S3** (dev dùng MinIO), API chỉ cấp quyền và xác nhận, còn việc tạo thumbnail chạy ở worker nền. API không bao giờ phải nhận một byte ảnh nào.

Tính năng:

- `POST /uploads` kiểm tra tên file, `contentType` và dung lượng, rồi trả về **presigned POST** có hạn 5 phút. Chính S3 sẽ từ chối file lớn hơn 10 MB hoặc sai `Content-Type`.
- `POST /images/:id/complete` xác nhận file đã lên storage, đọc **magic bytes** để biết loại file thật, rồi đẩy job vào BullMQ.
- Worker tách process, chạy processor trong **worker thread** (sandboxed processor): dùng sharp tạo 3 bản WebP (200, 800, 1600 px), bỏ EXIF, tính blurhash.
- `GET /images/:id/events` (SSE) báo tiến độ. `GET /images/:id` trả trạng thái kèm **presigned GET URL** cho từng bản.
- Job định kỳ dọn các upload "mồ côi" (xin URL nhưng không bao giờ xác nhận).

Bạn sẽ luyện: presigned URL của AWS SDK v3, không tin dữ liệu từ client (bài Bảo mật ứng dụng Node.js), BullMQ với retry, `jobId` và job scheduler (bài Background job với BullMQ), đưa việc nặng CPU ra khỏi main thread (bài worker_threads cho tác vụ nặng CPU), và SSE (bài Realtime: WebSocket và Server-Sent Events).

## Kiến trúc

```text
Browser ─1. POST /uploads {filename, contentType, size}──► API (NestJS) ── INSERT images (PENDING)
   │     ◄──────── {imageId, url, fields} (presigned POST) ──┘
   ├─2. POST multipart thẳng lên ─────────────► MinIO/S3: incoming/<id>
   ├─3. POST /images/:id/complete ──► API: HeadObject + đọc 12 byte đầu (magic bytes)
   │                                  UPDATE → PROCESSING, queue.add(jobId = img-<id>)
   │                                                     ▼
   │                                          Redis (queue "images")
   │                                                     ▼
   │                    Worker process ──► worker thread: sharp → images/<id>/{thumb,medium,large}.webp
   │                                                      UPDATE → READY, xoá incoming/<id>
   ├─4. GET /images/:id/events (SSE) ◄── API ◄── QueueEvents (progress / completed / failed)
   └─5. GET /images/:id ──► presigned GET URL cho từng bản (hoặc URL CDN)
```

Bảng `images` giữ trạng thái `PENDING → PROCESSING → READY | FAILED`, cùng `width`, `height`, `blurhash` và `variants` (JSON map tên bản → storage key).

| Method | Path | Mô tả |
|---|---|---|
| POST | `/uploads` | Validate, tạo bản ghi `PENDING`, trả presigned POST |
| POST | `/images/:id/complete` | Kiểm tra file thật trên storage, chuyển `PROCESSING`, enqueue (gọi lại nhiều lần vẫn an toàn) |
| GET | `/images/:id` | Trạng thái, kích thước, blurhash, URL đã ký của các bản |
| GET | `/images/:id/events` | SSE: `progress`, `ready`, `failed` |

Các quyết định thiết kế:

- **Upload thẳng lên S3.** API không gánh băng thông và RAM, không bị giới hạn body size hay timeout của load balancer. Cái giá phải trả là cần thêm bước xác nhận và cơ chế dọn rác.
- **Presigned POST thay vì PUT.** PUT đơn giản hơn (gửi raw body), nhưng chỉ ký được một `Content-Length` cố định. POST policy có điều kiện `content-length-range`, nên S3 tự chặn file quá lớn. Dù dùng cách nào, vẫn phải kiểm tra lại sau khi upload.
- **Không tin client.** `contentType` và đuôi file chỉ là lời khai. Ta kiểm tra ba lớp: policy của S3, magic bytes ở bước xác nhận, và sharp decode thật trong worker.
- **Không phục vụ file gốc.** File client gửi nằm trong vùng "cách ly" `incoming/`. Thứ được phục vụ là bản đã re-encode sang WebP, không còn EXIF (vị trí GPS) hay payload lạ nhét kèm.
- **Worker tách process, processor chạy trong worker thread.** sharp (libvips) vốn đã xử lý ảnh ngoài event loop, nhưng blurhash là JS thuần chạy đồng bộ. Sandboxed processor giữ main thread của worker luôn rảnh để gia hạn lock của job, và giới hạn số ảnh xử lý song song theo số CPU.
- **Bucket private.** Client đọc ảnh qua presigned GET có hạn, hoặc qua CDN đứng trước bucket.

## Triển khai

### Bước 1: Khởi tạo project và hạ tầng

```bash
npx @nestjs/cli@latest new image-service   # Nest 12 hỏi module system: chọn CommonJS
cd image-service
npm i @nestjs/typeorm typeorm pg @nestjs/bullmq bullmq class-validator class-transformer \
  @aws-sdk/client-s3 @aws-sdk/s3-presigned-post @aws-sdk/s3-request-presigner sharp blurhash
```

Image `minio/minio` chính thức đã ngừng phát hành trên Docker Hub, nên ta dùng một fork cộng đồng giữ nguyên S3 API. Code chỉ nói chuyện qua S3 API, vì vậy đổi sang RustFS, SeaweedFS hay S3 thật không phải sửa gì.

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: images }
    ports: ['5432:5432']
  redis:
    image: redis:7
    command: ['redis-server', '--maxmemory-policy', 'noeviction'] # BullMQ cần noeviction
    ports: ['6379:6379']
  minio:
    image: pgsty/minio:RELEASE.2026-08-04T00-00-00Z # fork MinIO, giữ biến MINIO_*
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

### Bước 2: Cấu hình và S3 client

API, worker và từng worker thread đều import file cấu hình này. `process.loadEnvFile()` có sẵn trong Node 22, không cần thêm `dotenv`.

```ts
// src/config.ts
try {
  process.loadEnvFile(); // đọc .env; production thì env do orchestrator cấp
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
  // SDK v3 mới mặc định thêm checksum CRC32, làm hỏng URL presigned dùng từ trình duyệt
  requestChecksumCalculation: 'WHEN_REQUIRED' as const,
  responseChecksumValidation: 'WHEN_REQUIRED' as const,
};

// Client nội bộ: API và worker gọi storage
export const s3 = new S3Client({ ...base, endpoint: process.env.S3_ENDPOINT });
// Client chỉ dùng để KÝ URL: host phải là địa chỉ mà trình duyệt truy cập được
export const s3Public = new S3Client({ ...base, endpoint: process.env.S3_PUBLIC_ENDPOINT });

export async function ensureBucket() {
  await s3.send(new HeadBucketCommand({ Bucket: config.bucket })).catch(() =>
    s3.send(new CreateBucketCommand({ Bucket: config.bucket })),
  );
}
```

### Bước 3: Entity và module

```ts
// src/images/image.entity.ts
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type ImageStatus = 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';

@Entity('images')
@Index(['status', 'createdAt']) // job dọn rác tìm PENDING cũ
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
      synchronize: true, // CHỈ cho dev; production dùng migration (bài Database trong NestJS)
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

Trong `src/main.ts`, gọi `await ensureBucket()` trước `NestFactory.create`, rồi bật `app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }))` và `app.enableShutdownHooks()`.

### Bước 4: Cấp presigned POST

```ts
// src/images/create-upload.dto.ts
export class CreateUploadDto {
  @IsString() @Length(1, 200) filename: string;
  @IsIn(['image/jpeg', 'image/png', 'image/webp']) contentType: string;
  @IsInt() @Min(1) @Max(config.maxBytes) size: number;
}
```

```ts
// src/images/images.service.ts (phần 1)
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
      Key: `incoming/${image.id}`, // key do server đặt, không dùng tên file của client
      Conditions: [
        ['content-length-range', 1, config.maxBytes], // S3 từ chối file > 10 MB
        ['eq', '$Content-Type', dto.contentType],
      ],
      Fields: { 'Content-Type': dto.contentType },
      Expires: 300, // giây
    });
    return { imageId: image.id, url, fields };
  }
```

### Bước 5: Xác nhận upload và kiểm tra magic bytes

Đuôi `.jpg` hay header `Content-Type` ai cũng giả được. Vài byte đầu của file (magic bytes, xem bài Buffer, dữ liệu nhị phân và encoding) mới cho biết định dạng thật.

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
// src/images/images.service.ts (phần 2)
  async complete(ownerId: string, id: string) {
    const image = await this.repo.findOneBy({ id, ownerId });
    if (!image) throw new NotFoundException();
    if (image.status === 'READY' || image.status === 'FAILED') return { id, status: image.status };
    if (image.status === 'PENDING') await this.verifyAndMark(image);
    // Đã PROCESSING (kể cả lần gọi trước crash sau UPDATE): add lại, jobId trùng thì BullMQ bỏ qua
    await this.queue.add('thumbnail', { imageId: id }, { jobId: `img-${id}` });
    return { id, status: 'PROCESSING' };
  }

  private async verifyAndMark(image: Image) {
    const Key = `incoming/${image.id}`;
    const head = await s3.send(new HeadObjectCommand({ Bucket: config.bucket, Key })).catch(() => null);
    if (!head) throw new BadRequestException('File chưa được upload');

    // Chỉ đọc 12 byte đầu bằng Range, không tải cả file về API
    const part = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key, Range: 'bytes=0-11' }));
    const type = detectImageType(Buffer.from(await part.Body!.transformToByteArray()));
    if (!type) {
      await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key }));
      await this.repo.update({ id: image.id }, { status: 'FAILED', error: 'not an image' });
      throw new UnprocessableEntityException('File không phải JPEG/PNG/WebP');
    }
    // UPDATE có điều kiện: hai request complete song song thì chỉ một cái đổi được trạng thái
    await this.repo.update(
      { id: image.id, status: 'PENDING' },
      { status: 'PROCESSING', contentType: type, size: head.ContentLength ?? image.size },
    );
  }
```

### Bước 6: Worker và sandboxed processor

Truyền **đường dẫn file** thay vì một function cho `Worker`, kèm `useWorkerThreads: true`. BullMQ sẽ chạy processor trong một pool worker thread, mỗi job đang chạy chiếm một thread.

```ts
// src/worker/main.ts — chạy bằng: node dist/worker/main.js
import 'sharp'; // glibc Linux: main thread phải nạp sharp trước khi tạo worker thread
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
  concurrency: Math.max(1, availableParallelism() - 1), // tối đa N thread cùng lúc
});

// Hết lượt retry hoặc lỗi vĩnh viễn → đánh dấu FAILED để client thôi chờ
images.on('failed', async (job, err) => {
  if (!job) return;
  const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || err.name === 'UnrecoverableError';
  if (!exhausted) return;
  const repo = (await getDataSource()).getRepository(Image);
  await repo.update({ id: job.data.imageId }, { status: 'FAILED', error: err.message });
});

// Dọn upload mồ côi: PENDING quá 24 giờ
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
      // DeleteObject không báo lỗi nếu key không tồn tại (client chưa từng upload)
      await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: `incoming/${img.id}` }));
      await repo.delete({ id: img.id, status: 'PENDING' });
    }
    return { removed: stale.length };
  },
  { connection },
);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    await Promise.all([images.close(), cleaner.close(), maintenance.close()]); // chờ job đang chạy xong
    process.exit(0);
  });
}
```

`src/db.ts` tạo DataSource lười cho môi trường không có Nest. Mỗi worker thread có module riêng nên cũng có pool riêng, vì vậy giữ pool nhỏ:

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
// src/worker/thumbnail.processor.ts — chạy trong worker thread, không phải main thread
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
const MAX_PIXELS = 40_000_000; // chặn "decompression bomb": file 50 KB nhưng giải nén ra vài GB

export default async function (job: SandboxedJob<{ imageId: string }>) {
  const { imageId } = job.data;
  const repo = (await getDataSource()).getRepository(Image);
  const image = await repo.findOneBy({ id: imageId });
  if (!image || image.status === 'READY') return { skipped: true }; // job chạy lại: idempotent

  const incomingKey = `incoming/${imageId}`;
  const obj = await s3.send(new GetObjectCommand({ Bucket: config.bucket, Key: incomingKey }));
  const input = Buffer.from(await obj.Body!.transformToByteArray()); // tối đa 10 MB nên buffer được

  const base = sharp(input, { limitInputPixels: MAX_PIXELS }).rotate(); // xoay theo EXIF Orientation
  const meta = await base.metadata().catch(() => null);
  if (!meta?.width || !meta.height || !['jpeg', 'png', 'webp'].includes(meta.format ?? '')) {
    throw new UnrecoverableError('not a decodable image'); // retry cũng vô ích
  }
  if (meta.width * meta.height > MAX_PIXELS) throw new UnrecoverableError('image too large');
  await job.updateProgress(10);

  const variants: Record<string, string> = {};
  for (const [i, v] of VARIANTS.entries()) {
    // sharp mặc định bỏ toàn bộ metadata (EXIF, GPS) ở ảnh đầu ra
    const body = await base.clone().resize({ width: v.width, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    const Key = `images/${imageId}/${v.name}.webp`;
    await s3.send(new PutObjectCommand({
      Bucket: config.bucket, Key, Body: body, ContentType: 'image/webp',
      CacheControl: 'public, max-age=31536000, immutable', // key không bao giờ bị ghi đè bằng nội dung khác
    }));
    variants[v.name] = Key;
    await job.updateProgress(10 + Math.round(((i + 1) / VARIANTS.length) * 80));
  }

  // encode() là JS thuần, đồng bộ, ăn CPU: lý do chính để chạy trong worker thread
  const { data, info } = await base.clone().raw().ensureAlpha().resize(32, 32, { fit: 'inside' })
    .toBuffer({ resolveWithObject: true });
  const blurhash = encode(new Uint8ClampedArray(data), info.width, info.height, 4, 3);

  const rotated = (meta.orientation ?? 1) >= 5; // EXIF 5–8 xoay 90°: đổi chiều rộng và cao
  await repo.update({ id: imageId }, {
    status: 'READY', blurhash, variants, error: null,
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
  });
  await s3.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: incomingKey })); // bỏ file gốc chưa qua xử lý
  return { variants };
}
```

### Bước 7: SSE tiến độ và URL đọc ảnh

Mỗi process API chỉ có **một** `QueueEvents`, rồi fan-out cho các client SSE trong RAM (xem bài Realtime).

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
      const onFailed = onDone('failed'); // QueueEvents chỉ phát 'failed' khi job hỏng hẳn, không phải mỗi lần retry
      this.qe.on('progress', onProgress);
      this.qe.on('completed', onCompleted);
      this.qe.on('failed', onFailed);
      // Job có thể đã xong TRƯỚC khi client kịp mở SSE: kiểm tra DB một lần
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
    return this.images.getWithUrls(userId, id); // ký GetObject cho từng variant bằng getSignedUrl(s3Public, ..., { expiresIn: 3600 })
  }

  @Sse('images/:id/events')
  stream(@Param('id', ParseUUIDPipe) id: string): Observable<MessageEvent> {
    return this.events.stream(id);
  }
}
```

`@UserId()` ở đây là decorator đọc header `x-user-id` cho gọn demo. Khi làm thật, thay bằng JWT guard của dự án Auth service hoàn chỉnh. Lưu ý `EventSource` không gửi được header tuỳ ý, nên với SSE từ trình duyệt hãy xác thực bằng cookie.

## Chạy thử

```bash
docker compose up -d
npm run start:dev                 # terminal 1: API, tạo bảng và bucket
node --watch dist/worker/main.js  # terminal 2: worker (chạy sau khi terminal 1 build xong)
node scripts/upload.mjs ./cat.jpg # terminal 3
```

Script dưới đây làm đúng việc của trình duyệt. `fs.openAsBlob` có từ Node 19.8, còn `fetch` và `FormData` là global.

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
for (const [k, v] of Object.entries(fields)) form.append(k, v); // các field của policy trước
form.append('file', blob, basename(path)); // file PHẢI là field cuối cùng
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

Thử thêm các trường hợp lỗi:

- Đổi tên một file `.txt` thành `.jpg` rồi upload: bước complete trả `422`, bản ghi thành `FAILED`.
- Upload file 15 MB nhưng khai `size` là 1 MB: MinIO trả `400 EntityTooLarge` vì policy `content-length-range`.
- Mở SSE trước khi gọi complete: `curl -N -H 'x-user-id: user-1' localhost:3000/images/<id>/events` sẽ in lần lượt các sự kiện `progress` rồi `ready`.
- Mở console MinIO ở `http://localhost:9001` để xem `incoming/` trống dần và `images/<id>/` có 3 file WebP.

## Lỗi thường gặp

- **Upload qua API bằng Multer cho mọi file.** API tốn RAM và băng thông, dễ dính timeout của load balancer. Cách này chỉ hợp với file nhỏ và ít.
- **Tin `Content-Type` hay đuôi file của client.** Kẻ tấn công upload HTML hoặc SVG chứa script dưới tên `.jpg`. Phải kiểm tra magic bytes, decode thật, và chỉ phục vụ bản đã re-encode.
- **Ký URL bằng endpoint nội bộ** (`http://minio:9000` trong Docker). Trình duyệt không resolve được tên này, còn sửa host trong URL thì làm hỏng chữ ký. Hãy dùng một client riêng với endpoint public để ký.
- **Quên CORS khi chuyển sang S3 thật.** MinIO mặc định cho mọi origin, còn bucket S3 cần rule CORS cho `POST`/`PUT` từ domain frontend.
- **AWS SDK v3 bản mới tự thêm checksum** vào URL presigned PUT/GET, khiến upload từ trình duyệt lỗi `SignatureDoesNotMatch`. Đặt `requestChecksumCalculation` và `responseChecksumValidation` thành `WHEN_REQUIRED`.
- **Đưa nội dung ảnh vào `job.data`.** Redis phình to và chậm. Job chỉ nên mang ID, còn file nằm trên storage.
- **Không giới hạn số pixel.** Một PNG 50 KB có thể giải nén ra 30000×30000 pixel và làm worker OOM.
- **Xử lý ảnh ngay trong process API.** Dù sharp chạy trong thread pool, 20 ảnh lớn cùng lúc vẫn ăn hết CPU và RAM của API, khiến latency mọi endpoint tăng vọt.
- **Không dọn rác.** Mỗi lần người dùng huỷ upload để lại một object và một bản ghi `PENDING` mãi mãi.

## Mở rộng

1. File lớn hơn 100 MB: dùng multipart upload (`CreateMultipartUpload`, presign từng `UploadPart`, rồi `CompleteMultipartUpload`).
2. Bỏ endpoint complete: cấu hình bucket notification (S3 Event Notifications, hoặc MinIO notify tới webhook/Redis) để tự enqueue khi object được tạo.
3. Stream thay vì buffer: pipe `Body` vào `sharp()` rồi đẩy lên bằng `Upload` của `@aws-sdk/lib-storage` (bài Streams, pipeline và backpressure).
4. Thêm lifecycle rule hết hạn 1 ngày cho prefix `incoming/` làm lưới an toàn thứ hai, và một job tìm ảnh kẹt ở `PROCESSING` quá lâu.
5. Đặt CDN (CloudFront với Origin Access Control) trước bucket, dùng URL không đổi cho variant để cache vĩnh viễn.
6. Thêm bước quét virus (ClamAV) trước khi xử lý, và bản AVIF bên cạnh WebP.
7. Gắn Bull Board để theo dõi queue `images`, sau đó thử `kill -9` worker giữa chừng và quan sát job bị stalled rồi chạy lại.

## Đọc thêm

- [AWS S3: Uploading objects with presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)
- [AWS S3: Browser-based uploads using POST (policy)](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)
- [AWS SDK for JavaScript v3: S3 presigned POST](https://github.com/aws/aws-sdk-js-v3/tree/main/packages/s3-presigned-post)
- [BullMQ: Sandboxed processors](https://docs.bullmq.io/guide/workers/sandboxed-processors)
- [sharp: Installation (worker threads)](https://sharp.pixelplumbing.com/install) và [Output options](https://sharp.pixelplumbing.com/api-output)
- [NestJS: Server-Sent Events](https://docs.nestjs.com/techniques/server-sent-events)
- [OWASP: File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [Silo (fork MinIO dùng trong bài)](https://silo.pgsty.com/)
