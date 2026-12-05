## Mục tiêu

Ta xây một dịch vụ rút gọn link kiểu bit.ly: nhận một URL dài, trả về `http://localhost:3000/aZ3kP9x`, và chuyển hướng người click về URL gốc. Bài toán nhìn đơn giản, nhưng chứa gần đủ các quyết định của một hệ thống đọc nhiều ghi ít: sinh khoá duy nhất, cache, đếm số lượng lớn, chống lạm dụng.

Tính năng:

- `POST /api/links` tạo link ngắn: mã ngẫu nhiên 7 ký tự base62, hoặc alias tự chọn, có thể kèm thời hạn.
- `GET /:code` chuyển hướng `302`. Postgres là source of truth, Redis làm cache-aside cho đường redirect.
- Đếm click bằng `HINCRBY` trong Redis, cứ 10 giây flush xuống Postgres một lần.
- Rate limit việc tạo link theo IP: tối đa 10 link mỗi phút.
- Link hết hạn trả `410 Gone`, link bị khoá hoặc không tồn tại trả `404`.
- Kiểm tra URL đầu vào để dịch vụ không trở thành công cụ phishing.

Bài này áp dụng **Caching với Redis**, **PostgreSQL, ORM và migration**, **Bảo mật ứng dụng Node.js**, **Request lifecycle: middleware, guard, interceptor, pipe, filter** và **Queue, cron job và event nội bộ**. Phần khởi tạo Nest, Prisma và `PrismaService` giống hệt bài **REST API quản lý công việc: NestJS, Prisma, PostgreSQL**, nên ở đây chỉ nhắc lại ngắn.

## Kiến trúc

```text
POST /api/links ─► RateLimitGuard (Redis INCR) ─► LinksService.create ─► INSERT links (unique code)
                                                                          └─► DEL link:{code}

GET /:code ─► Redis GET link:{code} ──hit──► 302 Location
                 └─miss─► SELECT links ─► SET link:{code} EX ttl ─► 302 Location
            └─► HINCRBY clicks:pending {code} 1   (không chờ kết quả)

@Interval(10s) ─► MULTI { HGETALL clicks:pending; DEL clicks:pending } ─► UPDATE links SET clicks = clicks + n
```

Có ba cách sinh mã ngắn phổ biến:

| Cách | Ưu điểm | Nhược điểm |
|---|---|---|
| **Random base62** (bài này chọn) | Không đoán được, các instance không cần phối hợp | Có thể trùng, cần unique index và retry |
| **Counter + base62** (sequence Postgres, Redis `INCR`) | Không bao giờ trùng, mã ngắn nhất | Đoán được: duyệt `aaa1`, `aaa2`... là xem được link của người khác, lộ tổng số link |
| **Hash URL** (SHA-256 rồi cắt ngắn) | Cùng URL ra cùng mã, tự khử trùng lặp | Cắt ngắn rồi vẫn có thể trùng; hai người rút gọn cùng URL bị gộp chung thời hạn và thống kê |

Với 7 ký tự base62 có 62⁷ ≈ 3,5 × 10¹² mã. Khi đã có 10 triệu link, xác suất một mã ngẫu nhiên mới bị trùng là khoảng 10⁷ / 3,5 × 10¹² ≈ 3 × 10⁻⁶. Thử lại tối đa 5 lần thì xác suất thất bại gần như bằng 0. Quan trọng là **dựa vào unique index của Postgres** để phát hiện trùng, không `SELECT` kiểm tra trước rồi mới `INSERT`, vì hai request song song có thể cùng thấy "chưa có".

```text
// prisma/schema.prisma (generator và datasource giống bài Task API)
model Link {
  id         Int       @id @default(autoincrement())
  code       String    @unique @db.VarChar(32)
  targetUrl  String    @db.VarChar(2048)
  isCustom   Boolean   @default(false)
  clicks     Int       @default(0)
  expiresAt  DateTime?
  disabledAt DateTime? // khoá link lừa đảo mà vẫn giữ dữ liệu để điều tra
  creatorIp  String?
  createdAt  DateTime  @default(now())

  @@map("links")
}
```

| Method | Path | Mô tả |
|---|---|---|
| `POST` | `/api/links` | Tạo link `{ url, alias?, expiresAt? }` → 201 |
| `GET` | `/api/links/:code` | Thông tin link và số click |
| `DELETE` | `/api/links/:code` | Khoá link (dành cho admin) → 204 |
| `GET` | `/:code` | 302 tới URL gốc, 404 nếu không có, 410 nếu hết hạn |

Các quyết định thiết kế:

- **302 thay vì 301.** `301 Moved Permanently` được trình duyệt cache gần như vĩnh viễn: lần click sau đi thẳng tới đích, không qua server, nên không đếm được click và không khoá được link lừa đảo. `302` (hoặc `307`) bắt mọi click đi qua ta. Chỉ dùng 301 khi link thật sự vĩnh viễn và SEO quan trọng hơn thống kê.
- **Postgres là nguồn sự thật, Redis chỉ là cache và bộ đếm tạm.** Mất Redis thì chỉ mất tối đa 10 giây click chưa flush, link vẫn chạy (chậm hơn).
- **TTL cache 1 giờ, negative cache 60 giây.** Mã không tồn tại cũng được cache, để bot quét mã ngẫu nhiên không đập thẳng vào DB. Hạn dùng được kiểm tra trên chính entry mỗi lần đọc, nên cache sống lâu hơn `expiresAt` cũng không sao.
- **Đếm click trong Redis, ghi DB theo lô.** `UPDATE ... SET clicks = clicks + 1` cho mỗi click khiến mọi request vào một link viral tranh nhau khoá cùng một dòng. `HINCRBY` gần như miễn phí, và 10 giây ghi một lần cho mỗi mã.
- **`maxmemory-policy volatile-lru`.** Khi đầy RAM, Redis chỉ evict key có TTL (cache, rate limit). Hash `clicks:pending` không có TTL nên không bị evict. Với `allkeys-lru`, Redis có thể xoá mất số click chưa flush.
- **Fail-open trên đường redirect.** Redis lỗi thì đọc thẳng DB. Redirect chậm đi một chút vẫn tốt hơn trả lỗi 500.

## Triển khai

### Bước 1: Khởi tạo project và hạ tầng

```bash
npx @nestjs/cli@latest new url-shortener --package-manager npm
cd url-shortener
npm i @nestjs/config @nestjs/schedule ioredis class-validator class-transformer @prisma/client @prisma/adapter-pg pg dotenv
npm i -D prisma tsx
```

Copy `prisma.config.ts`, `src/prisma/` và phần `generator`/`datasource` của schema từ bài Task API. Nếu container Postgres của bài trước vẫn chạy, `docker compose down` ở thư mục đó trước để không trùng cổng 5432.

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: shortener
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
  redis:
    image: redis:7
    # appendonly: số click chưa flush không mất khi Redis restart
    command: redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy volatile-lru
    ports:
      - "6379:6379"
    volumes:
      - redisdata:/data

volumes:
  pgdata:
  redisdata:
```

```dotenv
# .env
DATABASE_URL="postgresql://app:app@localhost:5432/shortener?schema=public"
REDIS_URL="redis://localhost:6379"
BASE_URL="http://localhost:3000"
```

```bash
docker compose up -d
npx prisma migrate dev --name init
npx prisma generate
```

### Bước 2: RedisModule

```ts
// src/redis/redis.module.ts
import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const REDIS = Symbol('REDIS');

@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new Redis(config.getOrThrow<string>('REDIS_URL'), {
          maxRetriesPerRequest: 1, // lỗi nhanh để fallback về DB, không treo request
          commandTimeout: 500,
        }),
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown() {
    await this.redis.quit();
  }
}
```

### Bước 3: Sinh mã và kiểm tra URL

```ts
// src/links/code.ts
import { randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const CODE_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const RESERVED = new Set(['api', 'admin', 'docs', 'health', 'login']); // tránh đụng route của chính app

// randomInt dùng CSPRNG và không bị modulo bias; Math.random() thì đoán được
export function randomCode(length = 7): string {
  let code = '';
  for (let i = 0; i < length; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export const isReserved = (alias: string) => RESERVED.has(alias.toLowerCase());
```

```ts
// src/links/url-safety.ts
import { BadRequestException } from '@nestjs/common';

export function normalizeTargetUrl(raw: string, ownHost: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('URL không hợp lệ');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Chỉ chấp nhận http và https'); // chặn javascript:, data:, file:
  }
  if (url.username || url.password) {
    // https://paypal.com@evil.example trông như paypal nhưng thực ra tới evil.example
    throw new BadRequestException('URL không được chứa thông tin đăng nhập');
  }
  if (url.hostname === ownHost) {
    throw new BadRequestException('Không rút gọn link của chính dịch vụ'); // tránh vòng lặp redirect
  }
  return url.toString();
}
```

```ts
// src/links/create-link.dto.ts
import { Type } from 'class-transformer';
import { IsDate, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CODE_PATTERN } from './code';

export class CreateLinkDto {
  @IsString() @MaxLength(2048) url: string;
  @IsOptional() @Matches(CODE_PATTERN) alias?: string;
  @IsOptional() @Type(() => Date) @IsDate() expiresAt?: Date;
}
```

### Bước 4: LinksService, tạo link và cache-aside

```ts
// src/links/links.service.ts
import { BadRequestException, ConflictException, GoneException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { PENDING_KEY } from './clicks.service';
import { isReserved, randomCode } from './code';
import { CreateLinkDto } from './create-link.dto';
import { normalizeTargetUrl } from './url-safety';

type CacheEntry = { url: string; exp: number | null } | null; // null = biết chắc là không có
const POSITIVE_TTL = 3600;
const NEGATIVE_TTL = 60;
const cacheKey = (code: string) => `link:${code}`;

@Injectable()
export class LinksService {
  private readonly logger = new Logger(LinksService.name);
  private readonly ownHost: string;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    config: ConfigService,
  ) {
    this.ownHost = new URL(config.getOrThrow<string>('BASE_URL')).hostname;
  }

  async create(dto: CreateLinkDto, ip: string) {
    const targetUrl = normalizeTargetUrl(dto.url, this.ownHost);
    if (dto.alias && isReserved(dto.alias)) throw new BadRequestException('Alias này đã được dành riêng');
    if (dto.expiresAt && dto.expiresAt <= new Date()) throw new BadRequestException('expiresAt phải ở tương lai');

    for (let attempt = 0; attempt < 5; attempt++) {
      const code = dto.alias ?? randomCode();
      try {
        const link = await this.prisma.link.create({
          data: { code, targetUrl, isCustom: !!dto.alias, expiresAt: dto.expiresAt, creatorIp: ip },
        });
        await this.redis.del(cacheKey(code)).catch(() => {}); // xoá negative cache nếu mã từng bị hỏi trước đó
        return link;
      } catch (e) {
        const duplicate = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
        if (!duplicate) throw e;
        if (dto.alias) throw new ConflictException('Alias đã có người dùng');
        this.logger.warn(`Trùng mã ${code}, thử lại`);
      }
    }
    throw new ConflictException('Không sinh được mã, hãy thử lại');
  }

  async resolve(code: string): Promise<string> {
    let entry = await this.readCache(code);
    if (entry === undefined) {
      const link = await this.prisma.link.findUnique({ where: { code } });
      entry = link && !link.disabledAt ? { url: link.targetUrl, exp: link.expiresAt?.getTime() ?? null } : null;
      await this.redis.set(cacheKey(code), JSON.stringify(entry), 'EX', entry ? POSITIVE_TTL : NEGATIVE_TTL).catch(() => {});
    }
    if (!entry) throw new NotFoundException('Link không tồn tại');
    if (entry.exp !== null && entry.exp <= Date.now()) throw new GoneException('Link đã hết hạn');
    return entry.url;
  }

  // undefined = cache miss (hoặc Redis lỗi), null = negative cache
  private async readCache(code: string): Promise<CacheEntry | undefined> {
    try {
      const raw = await this.redis.get(cacheKey(code));
      return raw === null ? undefined : (JSON.parse(raw) as CacheEntry);
    } catch (err) {
      this.logger.warn(`Redis lỗi, đọc thẳng DB: ${err}`);
      return undefined; // fail-open
    }
  }

  async stats(code: string) {
    const link = await this.prisma.link.findUnique({
      where: { code },
      select: { code: true, targetUrl: true, clicks: true, expiresAt: true, disabledAt: true, createdAt: true },
    });
    if (!link) throw new NotFoundException('Link không tồn tại');
    const pending = Number(await this.redis.hget(PENDING_KEY, code)); // click chưa flush, null → 0
    return { ...link, clicks: link.clicks + pending };
  }

  async disable(code: string) {
    await this.prisma.link.update({ where: { code }, data: { disabledAt: new Date() } });
    await this.redis.del(cacheKey(code)); // không xoá cache thì link lừa đảo còn sống thêm tới 1 giờ
  }
}
```

### Bước 5: Đếm click và flush định kỳ

```ts
// src/links/clicks.service.ts
import { BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';

export const PENDING_KEY = 'clicks:pending';

@Injectable()
export class ClicksService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(ClicksService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  // Gọi trên đường redirect: không await, lỗi Redis không được làm hỏng redirect
  record(code: string) {
    this.redis.hincrby(PENDING_KEY, code, 1).catch((err) => this.logger.warn(`Mất 1 click: ${err}`));
  }

  @Interval(10_000)
  async flush() {
    // MULTI: lấy và xoá trong một bước atomic, click đến sau rơi vào hash mới.
    // Nhiều instance cùng flush cũng không đếm trùng.
    const result = await this.redis.multi().hgetall(PENDING_KEY).del(PENDING_KEY).exec();
    const entries = Object.entries((result?.[0]?.[1] ?? {}) as Record<string, string>);
    if (entries.length === 0) return;
    try {
      await this.prisma.$transaction(
        entries.map(([code, n]) =>
          this.prisma.link.updateMany({ where: { code }, data: { clicks: { increment: Number(n) } } }),
        ),
      );
    } catch (err) {
      // DB lỗi: trả số đếm về Redis để lần sau flush tiếp
      const pipe = this.redis.pipeline();
      for (const [code, n] of entries) pipe.hincrby(PENDING_KEY, code, Number(n));
      await pipe.exec();
      this.logger.error(`Flush thất bại, đã hoàn lại ${entries.length} mã: ${err}`);
    }
  }

  async beforeApplicationShutdown() {
    await this.flush(); // chạy trước onApplicationShutdown, lúc Prisma và Redis vẫn còn mở
  }
}
```

### Bước 6: Rate limit tạo link theo IP

```ts
// src/links/create-rate-limit.guard.ts
import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';

const LIMIT = 10;
const WINDOW_SEC = 60;

@Injectable()
export class CreateRateLimitGuard implements CanActivate {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const nowSec = Math.floor(Date.now() / 1000);
    const key = `rl:create:${req.ip}:${Math.floor(nowSec / WINDOW_SEC)}`; // fixed window

    let count: number;
    try {
      const result = await this.redis.multi().incr(key).expire(key, WINDOW_SEC).exec();
      count = Number(result?.[0]?.[1]);
    } catch {
      return true; // Redis lỗi thì cho qua: chấp nhận tạm mất rate limit còn hơn chặn mọi người
    }
    res.setHeader('RateLimit-Remaining', Math.max(0, LIMIT - count));
    if (count > LIMIT) {
      res.setHeader('Retry-After', WINDOW_SEC - (nowSec % WINDOW_SEC));
      throw new HttpException('Tạo quá nhiều link, hãy thử lại sau', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
```

### Bước 7: Controller, module và bootstrap

```ts
// src/links/links.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Ip, NotFoundException, Param, Post, Redirect, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClicksService } from './clicks.service';
import { CODE_PATTERN } from './code';
import { CreateLinkDto } from './create-link.dto';
import { CreateRateLimitGuard } from './create-rate-limit.guard';
import { LinksService } from './links.service';

@Controller('api/links')
export class LinksController {
  constructor(private readonly links: LinksService, private readonly config: ConfigService) {}

  @Post()
  @UseGuards(CreateRateLimitGuard)
  async create(@Body() dto: CreateLinkDto, @Ip() ip: string) {
    const link = await this.links.create(dto, ip);
    const shortUrl = `${this.config.get('BASE_URL')}/${link.code}`;
    return { code: link.code, shortUrl, targetUrl: link.targetUrl, expiresAt: link.expiresAt };
  }

  @Get(':code')
  stats(@Param('code') code: string) {
    return this.links.stats(code);
  }

  @Delete(':code')
  @HttpCode(204)
  disable(@Param('code') code: string) {
    return this.links.disable(code); // thực tế phải có guard admin, xem bài Auth service
  }
}

@Controller()
export class RedirectController {
  constructor(private readonly links: LinksService, private readonly clicks: ClicksService) {}

  @Get(':code')
  @Redirect()
  async redirect(@Param('code') code: string) {
    if (!CODE_PATTERN.test(code)) throw new NotFoundException(); // favicon.ico, quét bừa: không chạm Redis/DB
    const url = await this.links.resolve(code);
    this.clicks.record(code);
    return { url, statusCode: 302 };
  }
}
```

`LinksModule` khai báo `controllers: [LinksController, RedirectController]` và `providers: [LinksService, ClicksService, CreateRateLimitGuard]`. `AppModule` import `ConfigModule.forRoot({ isGlobal: true })`, `ScheduleModule.forRoot()`, `PrismaModule`, `RedisModule` và `LinksModule`.

```ts
// src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Chỉ bật khi thật sự đứng sau reverse proxy, giá trị là số proxy phía trước app
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks(); // SIGTERM → flush click lần cuối
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

## Chạy thử

```bash
npm run start:dev

curl -s -X POST localhost:3000/api/links -H 'content-type: application/json' \
  -d '{"url":"https://docs.nestjs.com/techniques/caching"}'
# {"code":"aZ3kP9x","shortUrl":"http://localhost:3000/aZ3kP9x","targetUrl":"https://docs.nestjs.com/techniques/caching","expiresAt":null}

curl -i localhost:3000/aZ3kP9x
# HTTP/1.1 302 Found
# Location: https://docs.nestjs.com/techniques/caching

docker compose exec redis redis-cli GET link:aZ3kP9x
# "{\"url\":\"https://docs.nestjs.com/techniques/caching\",\"exp\":null}"
docker compose exec redis redis-cli HGETALL clicks:pending
# 1) "aZ3kP9x"
# 2) "1"

sleep 10; curl -s localhost:3000/api/links/aZ3kP9x
# {"code":"aZ3kP9x","targetUrl":"https://docs.nestjs.com/techniques/caching","clicks":1,...}
```

Alias, thời hạn và các trường hợp lỗi:

```bash
curl -s -X POST localhost:3000/api/links -H 'content-type: application/json' \
  -d '{"url":"https://example.com/sale","alias":"sale-2026","expiresAt":"2026-12-31T23:59:59Z"}'
# {"code":"sale-2026","shortUrl":"http://localhost:3000/sale-2026",...}

# Gửi lại cùng alias
# {"message":"Alias đã có người dùng","error":"Conflict","statusCode":409}

curl -s -X POST localhost:3000/api/links -H 'content-type: application/json' -d '{"url":"javascript:alert(1)"}'
# {"message":"Chỉ chấp nhận http và https","error":"Bad Request","statusCode":400}

curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/khong-ton-tai
# 404

for i in $(seq 1 12); do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3000/api/links \
    -H 'content-type: application/json' -d '{"url":"https://example.com"}'
done
# 201 201 ... 429 429   (request thứ 11 trong cùng cửa sổ một phút bị chặn; các POST ở trên, kể cả POST lỗi, cũng được tính)
```

Thử tắt Redis (`docker compose stop redis`): redirect vẫn chạy nhờ fail-open, chỉ chậm hơn và click lúc đó bị mất.

## Lỗi thường gặp

- **Dùng 301 ngay từ đầu.** Trình duyệt đã cache 301 thì bạn không đổi đích, không khoá link, cũng không đếm click được nữa, và không có cách nào "gọi lại" cache đó.
- **Sinh mã bằng `Math.random()`.** Không phải CSPRNG nên mã đoán được. Còn nếu dùng `randomBytes` thì đừng lấy `byte % 62`: 256 không chia hết cho 62 nên vài ký tự xuất hiện nhiều hơn. Dùng `crypto.randomInt`.
- **`SELECT` kiểm tra trùng rồi mới `INSERT`.** Hai request song song cùng thấy "chưa có" và một trong hai sẽ lỗi hoặc ghi đè. Để unique index quyết định, bắt `P2002` rồi thử lại.
- **Quên xoá negative cache khi tạo link.** Ai đó vừa thử `/sale-2026` trước khi alias được tạo thì link mới trả 404 suốt 60 giây.
- **`allkeys-lru` trên Redis chứa bộ đếm.** Khi đầy RAM, Redis evict luôn `clicks:pending` và số click biến mất không một dòng log.
- **Cấu hình sai `trust proxy`.** Không bật khi có proxy thì mọi người dùng chung IP của proxy và chung một hạn mức. Bật khi không có proxy thì client tự đặt `X-Forwarded-For` để né rate limit.
- **Server tự fetch URL đích** để lấy tiêu đề hay ảnh preview mà không chặn IP nội bộ. Đó là lỗ hổng SSRF: kẻ tấn công rút gọn `http://169.254.169.254/` để đọc metadata của cloud.

## Mở rộng

1. Bảo vệ `DELETE /api/links/:code` bằng JWT và role `ADMIN` từ bài **Auth service hoàn chỉnh: đăng ký, refresh token, phân quyền**, thêm endpoint báo cáo link lạm dụng.
2. Kiểm tra URL với Google Safe Browsing trong một background job, tự đặt `disabledAt` nếu bị đánh dấu.
3. Thống kê theo ngày, quốc gia, referrer: ghi mỗi click vào Redis Stream rồi worker insert theo lô vào bảng `click_events`.
4. Thay fixed window bằng sliding window (Lua + Sorted Set) như trong bài **Caching với Redis**, hoặc dùng `@nestjs/throttler` với Redis storage.
5. Thêm trang xem trước `/{code}+` hiển thị URL đích trước khi chuyển hướng, giúp người dùng tránh link lừa đảo.

## Đọc thêm

- [Redis: HINCRBY](https://redis.io/docs/latest/commands/hincrby/)
- [Redis: MULTI](https://redis.io/docs/latest/commands/multi/)
- [Redis: Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [MDN: Redirections in HTTP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Redirections)
- [Node.js: crypto.randomInt](https://nodejs.org/api/crypto.html#cryptorandomintmin-max-callback)
- [NestJS: Task scheduling](https://docs.nestjs.com/techniques/task-scheduling)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [Express: Behind proxies](https://expressjs.com/en/guide/behind-proxies.html)
- [OWASP: Unvalidated Redirects and Forwards Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html)
