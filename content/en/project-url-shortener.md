## Goals

We build a bit.ly-style link shortener: it takes a long URL, returns `http://localhost:3000/aZ3kP9x`, and redirects whoever clicks it to the original URL. The problem looks simple, but it contains almost every decision of a read-heavy, write-light system: generating unique keys, caching, counting at high volume, and fighting abuse.

Features:

- `POST /api/links` creates a short link: a random 7-character base62 code or a custom alias, optionally with an expiry.
- `GET /:code` redirects with `302`. Postgres is the source of truth; Redis is a cache-aside layer on the redirect path.
- Clicks are counted with `HINCRBY` in Redis and flushed to Postgres every 10 seconds.
- Link creation is rate limited per IP: at most 10 links per minute.
- Expired links return `410 Gone`; disabled or unknown links return `404`.
- Incoming URLs are checked so the service doesn't become a phishing tool.

This lesson applies **Caching with Redis**, **PostgreSQL, ORMs and migrations**, **Securing Node.js applications**, **Request lifecycle: middleware, guards, interceptors, pipes, filters** and **Queues, cron jobs and internal events**. Setting up Nest, Prisma and `PrismaService` is identical to **Task manager REST API: NestJS, Prisma, PostgreSQL**, so it's only recapped briefly here.

## Architecture

```text
POST /api/links ─► RateLimitGuard (Redis INCR) ─► LinksService.create ─► INSERT links (unique code)
                                                                          └─► DEL link:{code}

GET /:code ─► Redis GET link:{code} ──hit──► 302 Location
                 └─miss─► SELECT links ─► SET link:{code} EX ttl ─► 302 Location
            └─► HINCRBY clicks:pending {code} 1   (not awaited)

@Interval(10s) ─► MULTI { HGETALL clicks:pending; DEL clicks:pending } ─► UPDATE links SET clicks = clicks + n
```

There are three common ways to generate short codes:

| Approach | Pros | Cons |
|---|---|---|
| **Random base62** (chosen here) | Unguessable, instances don't need to coordinate | Can collide; needs a unique index and retries |
| **Counter + base62** (Postgres sequence, Redis `INCR`) | Never collides, shortest codes | Guessable: walking `aaa1`, `aaa2`... reveals other people's links and the total link count |
| **Hash of the URL** (truncated SHA-256) | Same URL gives the same code, automatic dedupe | Truncated hashes can still collide; two people shortening the same URL share expiry and stats |

With 7 base62 characters there are 62⁷ ≈ 3.5 × 10¹² codes. With 10 million links already stored, the chance that a new random code collides is about 10⁷ / 3.5 × 10¹² ≈ 3 × 10⁻⁶. Retrying up to 5 times makes failure practically impossible. The key point is to **rely on Postgres's unique index** to detect collisions, not to `SELECT` first and then `INSERT`, because two concurrent requests can both see "not taken".

```text
// prisma/schema.prisma (generator and datasource as in the Task API lesson)
model Link {
  id         Int       @id @default(autoincrement())
  code       String    @unique @db.VarChar(32)
  targetUrl  String    @db.VarChar(2048)
  isCustom   Boolean   @default(false)
  clicks     Int       @default(0)
  expiresAt  DateTime?
  disabledAt DateTime? // block phishing links while keeping the data for investigation
  creatorIp  String?
  createdAt  DateTime  @default(now())

  @@map("links")
}
```

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/links` | Create a link `{ url, alias?, expiresAt? }` → 201 |
| `GET` | `/api/links/:code` | Link info and click count |
| `DELETE` | `/api/links/:code` | Disable a link (admin only) → 204 |
| `GET` | `/:code` | 302 to the original URL, 404 if unknown, 410 if expired |

Design decisions:

- **302 rather than 301.** Browsers cache `301 Moved Permanently` practically forever: the next click goes straight to the target without touching the server, so you can't count clicks or disable a phishing link. `302` (or `307`) makes every click go through us. Only use 301 when the link really is permanent and SEO matters more than stats.
- **Postgres is the source of truth; Redis is only a cache and a temporary counter.** Losing Redis loses at most 10 seconds of unflushed clicks; links keep working (more slowly).
- **1-hour cache TTL, 60-second negative cache.** Unknown codes are cached too, so bots scanning random codes don't hammer the DB. Expiry is checked on the entry itself on every read, so a cache entry outliving `expiresAt` is harmless.
- **Count clicks in Redis, write to the DB in batches.** `UPDATE ... SET clicks = clicks + 1` on every click makes all requests to a viral link fight over the lock on the same row. `HINCRBY` is almost free, and each code gets one write every 10 seconds.
- **`maxmemory-policy volatile-lru`.** When memory is full, Redis only evicts keys with a TTL (cache, rate limit). The `clicks:pending` hash has no TTL, so it's never evicted. With `allkeys-lru`, Redis could delete unflushed click counts.
- **Fail-open on the redirect path.** If Redis errors, read the DB directly. A slightly slower redirect beats a 500.

## Implementation

### Step 1: Create the project and infrastructure

```bash
npx @nestjs/cli@latest new url-shortener --package-manager npm
cd url-shortener
npm i @nestjs/config @nestjs/schedule ioredis class-validator class-transformer @prisma/client @prisma/adapter-pg pg dotenv
npm i -D prisma tsx
```

Copy `prisma.config.ts`, `src/prisma/` and the schema's `generator`/`datasource` blocks from the Task API lesson. If the previous lesson's Postgres container is still running, `docker compose down` in that folder first so port 5432 isn't taken.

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
    # appendonly: unflushed clicks survive a Redis restart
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

### Step 2: RedisModule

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
          maxRetriesPerRequest: 1, // fail fast so we fall back to the DB instead of hanging the request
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

### Step 3: Code generation and URL checks

```ts
// src/links/code.ts
import { randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const CODE_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const RESERVED = new Set(['api', 'admin', 'docs', 'health', 'login']); // avoid clashing with the app's own routes

// randomInt uses a CSPRNG and has no modulo bias; Math.random() is predictable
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
    throw new BadRequestException('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Only http and https are allowed'); // blocks javascript:, data:, file:
  }
  if (url.username || url.password) {
    // https://paypal.com@evil.example looks like paypal but actually goes to evil.example
    throw new BadRequestException('URLs must not contain credentials');
  }
  if (url.hostname === ownHost) {
    throw new BadRequestException('Cannot shorten links to this service'); // avoid redirect loops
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

### Step 4: LinksService, creating links and cache-aside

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

type CacheEntry = { url: string; exp: number | null } | null; // null = known not to exist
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
    if (dto.alias && isReserved(dto.alias)) throw new BadRequestException('This alias is reserved');
    if (dto.expiresAt && dto.expiresAt <= new Date()) throw new BadRequestException('expiresAt must be in the future');

    for (let attempt = 0; attempt < 5; attempt++) {
      const code = dto.alias ?? randomCode();
      try {
        const link = await this.prisma.link.create({
          data: { code, targetUrl, isCustom: !!dto.alias, expiresAt: dto.expiresAt, creatorIp: ip },
        });
        await this.redis.del(cacheKey(code)).catch(() => {}); // clear the negative cache if this code was requested before
        return link;
      } catch (e) {
        const duplicate = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
        if (!duplicate) throw e;
        if (dto.alias) throw new ConflictException('Alias is already taken');
        this.logger.warn(`Code ${code} collided, retrying`);
      }
    }
    throw new ConflictException('Could not generate a code, please retry');
  }

  async resolve(code: string): Promise<string> {
    let entry = await this.readCache(code);
    if (entry === undefined) {
      const link = await this.prisma.link.findUnique({ where: { code } });
      entry = link && !link.disabledAt ? { url: link.targetUrl, exp: link.expiresAt?.getTime() ?? null } : null;
      await this.redis.set(cacheKey(code), JSON.stringify(entry), 'EX', entry ? POSITIVE_TTL : NEGATIVE_TTL).catch(() => {});
    }
    if (!entry) throw new NotFoundException('Link not found');
    if (entry.exp !== null && entry.exp <= Date.now()) throw new GoneException('Link has expired');
    return entry.url;
  }

  // undefined = cache miss (or Redis error), null = negative cache
  private async readCache(code: string): Promise<CacheEntry | undefined> {
    try {
      const raw = await this.redis.get(cacheKey(code));
      return raw === null ? undefined : (JSON.parse(raw) as CacheEntry);
    } catch (err) {
      this.logger.warn(`Redis error, reading the DB directly: ${err}`);
      return undefined; // fail-open
    }
  }

  async stats(code: string) {
    const link = await this.prisma.link.findUnique({
      where: { code },
      select: { code: true, targetUrl: true, clicks: true, expiresAt: true, disabledAt: true, createdAt: true },
    });
    if (!link) throw new NotFoundException('Link not found');
    const pending = Number(await this.redis.hget(PENDING_KEY, code)); // unflushed clicks, null → 0
    return { ...link, clicks: link.clicks + pending };
  }

  async disable(code: string) {
    await this.prisma.link.update({ where: { code }, data: { disabledAt: new Date() } });
    await this.redis.del(cacheKey(code)); // without this, a phishing link stays alive for up to 1 more hour
  }
}
```

### Step 5: Counting clicks and flushing periodically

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

  // Called on the redirect path: not awaited, and a Redis error must not break the redirect
  record(code: string) {
    this.redis.hincrby(PENDING_KEY, code, 1).catch((err) => this.logger.warn(`Lost 1 click: ${err}`));
  }

  @Interval(10_000)
  async flush() {
    // MULTI: read and delete in one atomic step; later clicks land in a fresh hash.
    // Several instances flushing at once still never double count.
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
      // DB error: put the counts back into Redis so the next flush picks them up
      const pipe = this.redis.pipeline();
      for (const [code, n] of entries) pipe.hincrby(PENDING_KEY, code, Number(n));
      await pipe.exec();
      this.logger.error(`Flush failed, returned ${entries.length} codes: ${err}`);
    }
  }

  async beforeApplicationShutdown() {
    await this.flush(); // runs before onApplicationShutdown, while Prisma and Redis are still open
  }
}
```

### Step 6: Rate limiting link creation per IP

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
      return true; // Redis error: let it through; briefly losing the rate limit beats blocking everyone
    }
    res.setHeader('RateLimit-Remaining', Math.max(0, LIMIT - count));
    if (count > LIMIT) {
      res.setHeader('Retry-After', WINDOW_SEC - (nowSec % WINDOW_SEC));
      throw new HttpException('Too many links created, please try again later', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
```

### Step 7: Controllers, module and bootstrap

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
    return this.links.disable(code); // in practice this needs an admin guard, see the Auth service lesson
  }
}

@Controller()
export class RedirectController {
  constructor(private readonly links: LinksService, private readonly clicks: ClicksService) {}

  @Get(':code')
  @Redirect()
  async redirect(@Param('code') code: string) {
    if (!CODE_PATTERN.test(code)) throw new NotFoundException(); // favicon.ico, random scans: don't touch Redis/DB
    const url = await this.links.resolve(code);
    this.clicks.record(code);
    return { url, statusCode: 302 };
  }
}
```

`LinksModule` declares `controllers: [LinksController, RedirectController]` and `providers: [LinksService, ClicksService, CreateRateLimitGuard]`. `AppModule` imports `ConfigModule.forRoot({ isGlobal: true })`, `ScheduleModule.forRoot()`, `PrismaModule`, `RedisModule` and `LinksModule`.

```ts
// src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Only enable when actually behind a reverse proxy; the value is the number of proxies in front of the app
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks(); // SIGTERM → one last click flush
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

## Try it out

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

Aliases, expiry and the error cases:

```bash
curl -s -X POST localhost:3000/api/links -H 'content-type: application/json' \
  -d '{"url":"https://example.com/sale","alias":"sale-2026","expiresAt":"2026-12-31T23:59:59Z"}'
# {"code":"sale-2026","shortUrl":"http://localhost:3000/sale-2026",...}

# Send the same alias again
# {"message":"Alias is already taken","error":"Conflict","statusCode":409}

curl -s -X POST localhost:3000/api/links -H 'content-type: application/json' -d '{"url":"javascript:alert(1)"}'
# {"message":"Only http and https are allowed","error":"Bad Request","statusCode":400}

curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/does-not-exist
# 404

for i in $(seq 1 12); do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3000/api/links \
    -H 'content-type: application/json' -d '{"url":"https://example.com"}'
done
# 201 201 ... 429 429   (the 11th request in the same one-minute window is blocked; the POSTs above, failed ones included, count too)
```

Try stopping Redis (`docker compose stop redis`): redirects keep working thanks to fail-open, just more slowly, and clicks during that time are lost.

## Common mistakes

- **Using 301 from day one.** Once a browser has cached a 301, you can't change the target, disable the link or count clicks anymore, and there's no way to "recall" that cache.
- **Generating codes with `Math.random()`.** It isn't a CSPRNG, so codes are guessable. And if you use `randomBytes`, don't take `byte % 62`: 256 isn't divisible by 62, so some characters show up more often. Use `crypto.randomInt`.
- **`SELECT` to check for duplicates, then `INSERT`.** Two concurrent requests both see "not taken" and one of them fails or overwrites. Let the unique index decide, catch `P2002` and retry.
- **Forgetting to clear the negative cache on create.** If someone tried `/sale-2026` just before the alias was created, the new link returns 404 for 60 seconds.
- **`allkeys-lru` on a Redis that holds counters.** When memory fills up, Redis evicts `clicks:pending` too, and the clicks vanish without a single log line.
- **Misconfiguring `trust proxy`.** If it's off behind a proxy, every user shares the proxy's IP and one shared quota. If it's on without a proxy, clients set `X-Forwarded-For` themselves to dodge the rate limit.
- **The server fetching the target URL** to grab a title or preview image without blocking internal IPs. That's an SSRF hole: an attacker shortens `http://169.254.169.254/` to read cloud metadata.

## Extensions

1. Protect `DELETE /api/links/:code` with a JWT and the `ADMIN` role from **A complete auth service: sign-up, refresh tokens, roles**, and add an endpoint for reporting abusive links.
2. Check URLs against Google Safe Browsing in a background job, and set `disabledAt` automatically if a URL is flagged.
3. Stats by day, country and referrer: write each click to a Redis Stream and have a worker batch-insert them into a `click_events` table.
4. Replace the fixed window with a sliding window (Lua + Sorted Set) as in **Caching with Redis**, or use `@nestjs/throttler` with Redis storage.
5. Add a preview page `/{code}+` that shows the target URL before redirecting, helping users avoid phishing links.

## Further reading

- [Redis: HINCRBY](https://redis.io/docs/latest/commands/hincrby/)
- [Redis: MULTI](https://redis.io/docs/latest/commands/multi/)
- [Redis: Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [MDN: Redirections in HTTP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Redirections)
- [Node.js: crypto.randomInt](https://nodejs.org/api/crypto.html#cryptorandomintmin-max-callback)
- [NestJS: Task scheduling](https://docs.nestjs.com/techniques/task-scheduling)
- [NestJS: Lifecycle events](https://docs.nestjs.com/fundamentals/lifecycle-events)
- [Express: Behind proxies](https://expressjs.com/en/guide/behind-proxies.html)
- [OWASP: Unvalidated Redirects and Forwards Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html)
