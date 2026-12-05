## Goals

We build an auth service that's good enough for production: sign-up, email verification, login, session refresh, logout, forgotten passwords and roles. Every part has a well-known security trap, and this lesson walks through each of them.

Features:

- Sign-up with email and password, hashed with argon2id.
- Email verification with a one-time token: only the hash is stored, and it expires after 24 hours.
- Login returns a 15-minute access JWT in the body and a 7-day refresh token in an `httpOnly` cookie.
- Refresh token rotation: every refresh swaps in a new token. If an old token is reused, its whole "family" is revoked.
- Log out of the current session, or out of every device.
- Forgot password and reset password, without revealing which emails are registered.
- `USER`/`ADMIN` roles enforced by a `RolesGuard`.
- Brute-force protection: throttling per IP, and a temporary account lock after 5 failed attempts.

The theory lives in **Authentication: password hashing, sessions, JWT**, **Securing Node.js applications**, **Authentication and authorization: Passport, JWT, RBAC**, **Request lifecycle: middleware, guards, interceptors, pipes, filters** and **Caching with Redis**. `PrismaService` comes from **Task manager REST API: NestJS, Prisma, PostgreSQL**, and `RedisModule` comes from **URL shortener with Redis**.

## Architecture

```text
Login:     POST /auth/login ─► locked? (Redis) ─► argon2.verify ─► access JWT (body)
                                                  └─► random refresh token ─► sha256 stored in DB, sent as a cookie

API call:  Authorization: Bearer <access> ─► AccessTokenGuard (verify JWT) ─► RolesGuard ─► controller

Refresh:   POST /auth/refresh (cookie) ─► look up by hash ─► already used or revoked? ─yes─► revoke the whole family, 401
                                                                                 └─no──► mark as used, issue a new token pair
```

```text
// prisma/schema.prisma (generator and datasource as in the Task API lesson)
enum Role {
  USER
  ADMIN
}

enum TokenType {
  VERIFY_EMAIL
  RESET_PASSWORD
}

model User {
  id              String         @id @default(uuid()) @db.Uuid
  email           String         @unique // always stored in lowercase
  passwordHash    String
  role            Role           @default(USER)
  emailVerifiedAt DateTime?
  createdAt       DateTime       @default(now())
  refreshTokens   RefreshToken[]
  oneTimeTokens   OneTimeToken[]

  @@map("users")
}

model RefreshToken {
  id        String    @id @default(uuid()) @db.Uuid
  userId    String    @db.Uuid
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  familyId  String    @db.Uuid // every token descended from the same login
  tokenHash String    @unique  // sha256 of the token, the raw token is never stored
  expiresAt DateTime
  usedAt    DateTime? // already exchanged for a new token
  revokedAt DateTime?
  ip        String?
  userAgent String?
  createdAt DateTime  @default(now())

  @@index([userId])
  @@index([familyId])
  @@map("refresh_tokens")
}

model OneTimeToken {
  id        String    @id @default(uuid()) @db.Uuid
  userId    String    @db.Uuid
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  type      TokenType
  tokenHash String    @unique
  expiresAt DateTime
  usedAt    DateTime?
  createdAt DateTime  @default(now())

  @@map("one_time_tokens")
}
```

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/register` | None | Create an account, send a verification email |
| `POST` | `/auth/verify-email` | None | `{ token }` → mark the email as verified |
| `POST` | `/auth/login` | None, throttled | Returns `accessToken`, sets the `refresh_token` cookie |
| `POST` | `/auth/refresh` | Cookie | Rotation: new cookie and new access token |
| `POST` | `/auth/logout` | Cookie | Revoke the current family, clear the cookie |
| `POST` | `/auth/logout-all` | Bearer | Revoke all of the user's refresh tokens |
| `POST` | `/auth/forgot-password` | None, throttled | Always returns 202 |
| `POST` | `/auth/reset-password` | None | `{ token, password }` → change the password, revoke every session |
| `GET` | `/users/me` | Bearer | The current user's info |
| `GET` | `/admin/users` | Bearer + `ADMIN` | List users |

Design decisions:

- **Stateless, short-lived access tokens; stateful refresh tokens.** The guard only verifies the JWT signature, with no DB query per request. The price is that access tokens can't be revoked instantly, so their TTL is just 15 minutes. Refresh tokens live in the DB, so they can be revoked at any time.
- **Refresh tokens hashed with SHA-256, not argon2.** Passwords need slow hashing because they have low entropy. A random 256-bit token can't be brute-forced, and a fast hash allows a direct lookup through a unique index. A leaked DB doesn't leak usable tokens.
- **Rotation with reuse detection.** If a token is stolen, the attacker and the victim hold the same token. Whoever uses it second triggers revocation of the whole family: both get logged out, and the attacker loses access.
- **`httpOnly`, `SameSite=Strict`, `Path=/auth` cookie.** JavaScript can't read it, so XSS can't steal the refresh token. The cookie is only sent to `/auth/*` and never with cross-site requests. The frontend keeps the access token in memory, not in `localStorage`.
- **Don't reveal which emails exist.** Login returns the same message for "wrong email" and "wrong password", and still runs `argon2.verify` against a dummy hash when the email doesn't exist, so response times don't differ. `forgot-password` always returns 202. `register` still returns 409 for a duplicate email, trading that for better UX, and is limited by throttling.
- **Two layers against brute force.** Per-IP throttling stops one machine from guessing many accounts. Per-account locking stops a botnet from guessing one account from many IPs. The lock only lasts 15 minutes, because a longer lock lets attackers deliberately lock other people out.

## Implementation

### Step 1: Create the project

```bash
npx @nestjs/cli@latest new auth-service --package-manager npm
cd auth-service
npm i @nestjs/config @nestjs/jwt @nestjs/throttler argon2 cookie-parser ioredis class-validator class-transformer \
  @prisma/client @prisma/adapter-pg pg dotenv
npm i -D prisma tsx @types/cookie-parser
```

`docker-compose.yml` contains `postgres:17` (database `authdb`) and `redis:7`, as in the URL shortener lesson. Copy `prisma.config.ts`, `src/prisma/` and `src/redis/` from the two previous lessons.

```dotenv
# .env
DATABASE_URL="postgresql://app:app@localhost:5432/authdb?schema=public"
REDIS_URL="redis://localhost:6379"
# Generate with: node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
JWT_SECRET="replace-with-a-random-string-of-at-least-32-bytes"
APP_URL="http://localhost:5173"
```

```bash
docker compose up -d
npx prisma migrate dev --name init
npx prisma generate
```

### Step 2: TokensService, refresh tokens and one-time tokens

```ts
// src/auth/tokens.service.ts
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { TokenType } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type SessionMeta = { ip?: string; userAgent?: string };
const REFRESH_TTL_MS = 7 * 24 * 3600 * 1000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url'); // 256 bits

@Injectable()
export class TokensService {
  constructor(private readonly prisma: PrismaService) {}

  async issueRefreshToken(userId: string, meta: SessionMeta, familyId: string = randomUUID()) {
    const token = newSecret();
    await this.prisma.refreshToken.create({
      data: { userId, familyId, tokenHash: sha256(token), expiresAt: new Date(Date.now() + REFRESH_TTL_MS), ...meta },
    });
    return token;
  }

  async rotate(token: string, meta: SessionMeta) {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (!row || row.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');

    // Conditional update: if two requests send the same token, only one of them wins
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { id: row.id, usedAt: null, revokedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) {
      await this.revokeFamily(row.familyId); // token was already used: very likely stolen
      throw new UnauthorizedException('Refresh token reuse detected');
    }
    return { userId: row.userId, refreshToken: await this.issueRefreshToken(row.userId, meta, row.familyId) };
  }

  async revokeByToken(token: string) {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (row) await this.revokeFamily(row.familyId);
  }

  revokeFamily(familyId: string) {
    return this.prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  revokeAllForUser(userId: string) {
    return this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  async issueOneTime(userId: string, type: TokenType, ttlMs: number) {
    const token = newSecret();
    await this.prisma.oneTimeToken.create({
      data: { userId, type, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttlMs) },
    });
    return token;
  }

  async consumeOneTime(token: string, type: TokenType): Promise<string> {
    const tokenHash = sha256(token);
    // Check and mark as used in a single UPDATE: a token can never be used twice
    const { count } = await this.prisma.oneTimeToken.updateMany({
      where: { tokenHash, type, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (count === 0) throw new BadRequestException('Token is invalid, already used or expired');
    const row = await this.prisma.oneTimeToken.findUniqueOrThrow({ where: { tokenHash } });
    return row.userId;
  }
}
```

### Step 3: Temporary account lock with Redis

```ts
// src/auth/login-lock.service.ts
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';

const MAX_FAILURES = 5;
const WINDOW_SEC = 15 * 60;
const key = (email: string) => `login:fail:${email}`;

@Injectable()
export class LoginLockService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async assertNotLocked(email: string) {
    if (Number(await this.redis.get(key(email))) >= MAX_FAILURES) {
      throw new HttpException('Too many failed logins, try again in 15 minutes', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  async recordFailure(email: string) {
    // EXPIRE ... NX (Redis 7): only set the TTL on the first failure, so the window isn't extended forever
    await this.redis.multi().incr(key(email)).expire(key(email), WINDOW_SEC, 'NX').exec();
  }

  async reset(email: string) {
    await this.redis.del(key(email));
  }
}
```

### Step 4: AuthService

```ts
// src/auth/auth.service.ts
import { ConflictException, ForbiddenException, Injectable, Logger, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { Prisma, Role } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LoginLockService } from './login-lock.service';
import { SessionMeta, TokensService } from './tokens.service';

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger('Mail');
  private dummyHash = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly tokens: TokensService,
    private readonly lock: LoginLockService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    this.dummyHash = await argon2.hash('dummy-password-for-timing'); // used when the email doesn't exist
  }

  async register(email: string, password: string) {
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({ data: { email, passwordHash } }).catch((e) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Email is already registered');
      }
      throw e;
    });
    const token = await this.tokens.issueOneTime(user.id, 'VERIFY_EMAIL', 24 * 3600_000);
    this.sendMail(email, 'Verify your email', `${this.config.get('APP_URL')}/verify-email?token=${token}`);
    return { message: 'Verification email sent' };
  }

  async verifyEmail(token: string) {
    const userId = await this.tokens.consumeOneTime(token, 'VERIFY_EMAIL');
    await this.prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
  }

  async login(email: string, password: string, meta: SessionMeta) {
    await this.lock.assertNotLocked(email);
    const user = await this.prisma.user.findUnique({ where: { email } });
    const ok = await argon2.verify(user?.passwordHash ?? this.dummyHash, password);
    if (!user || !ok) {
      await this.lock.recordFailure(email);
      throw new UnauthorizedException('Incorrect email or password');
    }
    if (!user.emailVerifiedAt) throw new ForbiddenException('Email is not verified');
    await this.lock.reset(email);
    const refreshToken = await this.tokens.issueRefreshToken(user.id, meta);
    return { accessToken: await this.signAccess(user), refreshToken };
  }

  async refresh(token: string, meta: SessionMeta) {
    const { userId, refreshToken } = await this.tokens.rotate(token, meta);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } }); // latest role from the DB
    return { accessToken: await this.signAccess(user), refreshToken };
  }

  logout(token: string) {
    return this.tokens.revokeByToken(token);
  }

  async logoutAll(userId: string) {
    await this.tokens.revokeAllForUser(userId);
  }

  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return; // don't tell the client
    const token = await this.tokens.issueOneTime(user.id, 'RESET_PASSWORD', 30 * 60_000);
    this.sendMail(email, 'Reset your password', `${this.config.get('APP_URL')}/reset-password?token=${token}`);
  }

  async resetPassword(token: string, password: string) {
    const userId = await this.tokens.consumeOneTime(token, 'RESET_PASSWORD');
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    await this.tokens.revokeAllForUser(userId); // log out everywhere, including whoever hijacked a session
  }

  private signAccess(user: { id: string; role: Role }) {
    return this.jwt.signAsync({ sub: user.id, role: user.role });
  }

  // Dev: print the link to the log. Production: send via SMTP/SES in a background job
  private sendMail(to: string, subject: string, link: string) {
    this.logger.log(`To: ${to} | ${subject} | ${link}`);
  }
}
```

### Step 5: DTOs, guards and decorators

```ts
// src/auth/auth.dto.ts
import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

const normalizeEmail = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

export class EmailDto {
  @Transform(normalizeEmail) @IsEmail() @MaxLength(254) email: string;
}

// Favor length over complexity (NIST 800-63B); an upper bound so nobody makes the server hash 1 MB
export class RegisterDto extends EmailDto {
  @IsString() @MinLength(10) @MaxLength(128) password: string;
}

// Login doesn't check a minimum length: changing the password policy must not lock out old users
export class LoginDto extends EmailDto {
  @IsString() @MaxLength(128) password: string;
}

export class TokenDto {
  @IsString() @MaxLength(100) token: string;
}

export class ResetPasswordDto extends TokenDto {
  @IsString() @MinLength(10) @MaxLength(128) password: string;
}
```

```ts
// src/auth/auth.guards.ts
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { Role } from '../generated/prisma/client';

export type JwtPayload = { sub: string; role: Role };
type AuthedRequest = Request & { user?: JwtPayload };

export const Roles = Reflector.createDecorator<Role[]>();
export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().user,
);

@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const [type, token] = req.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) throw new UnauthorizedException();
    try {
      req.user = await this.jwt.verifyAsync<JwtPayload>(token); // checks signature, exp, algorithm
    } catch {
      throw new UnauthorizedException('Access token is invalid or expired');
    }
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext) {
    const roles = this.reflector.getAllAndOverride(Roles, [ctx.getHandler(), ctx.getClass()]);
    if (!roles?.length) return true;
    const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
    return !!user && roles.includes(user.role); // false → Nest returns 403 Forbidden resource
  }
}
```

### Step 6: Controllers, modules and bootstrap

```ts
// src/auth/auth.controller.ts
import { Body, Controller, HttpCode, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { EmailDto, LoginDto, RegisterDto, ResetPasswordDto, TokenDto } from './auth.dto';
import { AccessTokenGuard, CurrentUser, JwtPayload } from './auth.guards';
import { AuthService } from './auth.service';

const COOKIE = 'refresh_token';
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production', // dev runs on http://localhost
  sameSite: 'strict',
  path: '/auth',
  maxAge: 7 * 24 * 3600 * 1000,
};
const meta = (req: Request) => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.auth.register(dto.email, dto.password);
  }

  @Post('verify-email')
  @HttpCode(204)
  verifyEmail(@Body() dto: TokenDto) {
    return this.auth.verifyEmail(dto.token);
  }

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { accessToken, refreshToken } = await this.auth.login(dto.email, dto.password, meta(req));
    res.cookie(COOKIE, refreshToken, cookieOptions);
    return { accessToken };
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token: string | undefined = req.cookies?.[COOKIE];
    if (!token) throw new UnauthorizedException();
    const { accessToken, refreshToken } = await this.auth.refresh(token, meta(req));
    res.cookie(COOKIE, refreshToken, cookieOptions);
    return { accessToken };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token: string | undefined = req.cookies?.[COOKIE];
    if (token) await this.auth.logout(token);
    res.clearCookie(COOKIE, { path: '/auth' }); // the path must match or the browser won't clear it
  }

  @Post('logout-all')
  @HttpCode(204)
  @UseGuards(AccessTokenGuard)
  async logoutAll(@CurrentUser() user: JwtPayload, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutAll(user.sub);
    res.clearCookie(COOKIE, { path: '/auth' });
  }

  @Post('forgot-password')
  @HttpCode(202)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async forgotPassword(@Body() dto: EmailDto) {
    await this.auth.forgotPassword(dto.email);
    return { message: 'If the email exists, you will receive instructions to reset your password' };
  }

  @Post('reset-password')
  @HttpCode(204)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.auth.resetPassword(dto.token, dto.password);
  }
}
```

```ts
// src/users/users.controller.ts
import { Controller, Get, UseGuards } from '@nestjs/common';
import { AccessTokenGuard, CurrentUser, JwtPayload, Roles, RolesGuard } from '../auth/auth.guards';
import { PrismaService } from '../prisma/prisma.service';

// Select fields explicitly: passwordHash must never leave the server
const PUBLIC_FIELDS = { id: true, email: true, role: true, emailVerifiedAt: true, createdAt: true } as const;

@Controller()
@UseGuards(AccessTokenGuard, RolesGuard) // order matters: authenticate first, then authorize
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('users/me')
  me(@CurrentUser() user: JwtPayload) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: user.sub }, select: PUBLIC_FIELDS });
  }

  @Get('admin/users')
  @Roles(['ADMIN'])
  list() {
    return this.prisma.user.findMany({ select: PUBLIC_FIELDS, orderBy: { createdAt: 'desc' }, take: 100 });
  }
}
```

```ts
// src/auth/auth.module.ts
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoginLockService } from './login-lock.service';
import { TokensService } from './tokens.service';

@Module({
  imports: [
    JwtModule.registerAsync({
      global: true, // so AccessTokenGuard can use JwtService in other modules
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
        signOptions: { expiresIn: '15m', algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] }, // only accept the algorithm we sign with
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, TokensService, LoginLockService],
})
export class AuthModule {}
```

`UsersModule` only declares `controllers: [UsersController]`. `AppModule` imports `ConfigModule.forRoot({ isGlobal: true })`, `ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }])`, `PrismaModule`, `RedisModule`, `AuthModule` and `UsersModule`.

```ts
// src/main.ts
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableCors({ origin: process.env.APP_URL, credentials: true }); // the frontend sends cookies along
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

## Try it out

```bash
npm run start:dev

curl -s -X POST localhost:3000/auth/register -H 'content-type: application/json' \
  -d '{"email":"An@Example.com","password":"correct-horse-battery"}'
# {"message":"Verification email sent"}
# Server log: [Mail] To: an@example.com | Verify your email | http://localhost:5173/verify-email?token=Qm9a...

curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3000/auth/verify-email \
  -H 'content-type: application/json' -d '{"token":"<token from the log>"}'
# 204

curl -s -c jar.txt -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"email":"an@example.com","password":"correct-horse-battery"}'
# {"accessToken":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."}

ACCESS="<accessToken from above>"
curl -s localhost:3000/users/me -H "authorization: Bearer $ACCESS"
# {"id":"0f6c...","email":"an@example.com","role":"USER","emailVerifiedAt":"...","createdAt":"..."}
curl -s localhost:3000/admin/users -H "authorization: Bearer $ACCESS"
# {"message":"Forbidden resource","error":"Forbidden","statusCode":403}
```

Try rotation and reuse detection. `jar.txt` is curl's cookie jar, playing the role of the browser:

```bash
cp jar.txt stolen.txt                                   # simulate an attacker who copied the cookie
curl -s -b jar.txt -c jar.txt -X POST localhost:3000/auth/refresh
# {"accessToken":"eyJ..."}                              # jar.txt now holds the new token

curl -s -b stolen.txt -X POST localhost:3000/auth/refresh
# {"message":"Refresh token reuse detected","error":"Unauthorized","statusCode":401}

curl -s -b jar.txt -X POST localhost:3000/auth/refresh
# 401: the whole family was revoked, the real user has to log in again too
```

Account lockout and granting admin:

```bash
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3000/auth/login \
    -H 'content-type: application/json' -d '{"email":"an@example.com","password":"wrong-password"}'
done
# 401 401 401 401 401 429

docker compose exec redis redis-cli DEL login:fail:an@example.com
docker compose exec postgres psql -U app -d authdb -c "UPDATE users SET role = 'ADMIN' WHERE email = 'an@example.com'"
# Log in again to get a new access token carrying the ADMIN role, then call /admin/users
```

## Common mistakes

- **Storing refresh tokens in plain text.** One leaked DB backup is enough to hijack every active session.
- **Access tokens that live for days, or are kept in `localStorage`.** A single XSS bug gives the attacker a long-lived token that you can't revoke.
- **A weak or hard-coded JWT secret, and no pinned algorithm.** A short secret can be brute-forced offline from any token. Always set `algorithms` when verifying.
- **Verification or reset links that `GET` the API directly.** Mail filters and link previewers "click" before the user does and burn the one-time token. Links should open a frontend page, which then calls `POST` with the token.
- **Forgetting to revoke sessions after a password reset.** The user changes their password because they suspect a hack, but the attacker still holds a valid refresh token.
- **The frontend refreshing in parallel.** If two tabs send the same refresh token, one of them is treated as reuse and the whole session gets revoked. The frontend must funnel refreshes into a single promise (synchronized across tabs), or the server allows a grace period of a few seconds.
- **Trusting the role in the JWT as real-time data.** Demote an admin and their old access token still carries `ADMIN` for up to 15 minutes. Sensitive operations should re-read the role from the DB.

## Extensions

1. Switch to "secure by default": register `AccessTokenGuard` as a global `APP_GUARD`, and add a `@Public()` decorator for routes that don't require login.
2. Add `GET /auth/sessions` listing the active families (IP, user agent, time) and an endpoint to revoke an individual session.
3. Send real emails through a queue as in **Background jobs with BullMQ**, so `forgot-password` has the same response time whether or not the email exists.
4. Add an absolute lifetime to each family (say 30 days) and a cron job that deletes expired tokens.
5. Add TOTP-based 2FA, or Google login via Passport as in **Authentication and authorization: Passport, JWT, RBAC**.

## Further reading

- [OWASP: Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [OWASP: Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)
- [OWASP: Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)
- [RFC 9700: Best Current Practice for OAuth 2.0 Security](https://datatracker.ietf.org/doc/html/rfc9700)
- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [NestJS: Authorization](https://docs.nestjs.com/security/authorization)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [node-argon2](https://github.com/ranisalt/node-argon2)
- [MDN: Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Set-Cookie)
