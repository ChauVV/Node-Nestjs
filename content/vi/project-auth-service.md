## Mục tiêu

Ta xây một auth service đủ dùng cho production: đăng ký, xác minh email, đăng nhập, làm mới phiên, đăng xuất, quên mật khẩu và phân quyền. Mỗi phần đều có một cái bẫy bảo mật quen thuộc, và bài này đi qua từng cái.

Tính năng:

- Đăng ký bằng email và mật khẩu, hash bằng argon2id.
- Xác minh email bằng token một lần: chỉ lưu hash, hết hạn sau 24 giờ.
- Đăng nhập trả access JWT sống 15 phút trong body, refresh token sống 7 ngày trong cookie `httpOnly`.
- Refresh token rotation: mỗi lần refresh đổi sang token mới. Token cũ bị dùng lại thì thu hồi cả "family" của nó.
- Đăng xuất phiên hiện tại, hoặc đăng xuất mọi thiết bị.
- Quên mật khẩu và đặt lại mật khẩu, không để lộ email nào đã đăng ký.
- Phân quyền `USER`/`ADMIN` bằng `RolesGuard`.
- Chống brute force: throttle theo IP, khoá tạm tài khoản sau 5 lần sai.

Lý thuyết nằm trong các bài **Authentication: hash mật khẩu, session, JWT**, **Bảo mật ứng dụng Node.js**, **Authentication và authorization: Passport, JWT, RBAC**, **Request lifecycle: middleware, guard, interceptor, pipe, filter** và **Caching với Redis**. `PrismaService` lấy từ bài **REST API quản lý công việc: NestJS, Prisma, PostgreSQL**, `RedisModule` lấy từ bài **Dịch vụ rút gọn link với Redis**.

## Kiến trúc

```text
Đăng nhập: POST /auth/login ─► khoá tạm? (Redis) ─► argon2.verify ─► access JWT (body)
                                                     └─► refresh token ngẫu nhiên ─► lưu sha256 vào DB, gửi qua cookie

Gọi API:   Authorization: Bearer <access> ─► AccessTokenGuard (verify JWT) ─► RolesGuard ─► controller

Làm mới:   POST /auth/refresh (cookie) ─► tìm theo hash ─► đã dùng hoặc đã thu hồi? ─có─► thu hồi cả family, 401
                                                                                  └─không─► đánh dấu đã dùng, cấp cặp token mới
```

```text
// prisma/schema.prisma (generator và datasource giống bài Task API)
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
  email           String         @unique // luôn lưu dạng chữ thường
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
  familyId  String    @db.Uuid // mọi token sinh ra từ cùng một lần đăng nhập
  tokenHash String    @unique  // sha256 của token, không bao giờ lưu token gốc
  expiresAt DateTime
  usedAt    DateTime? // đã được đổi lấy token mới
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

| Method | Path | Xác thực | Mô tả |
|---|---|---|---|
| `POST` | `/auth/register` | Không | Tạo tài khoản, gửi email xác minh |
| `POST` | `/auth/verify-email` | Không | `{ token }` → đánh dấu email đã xác minh |
| `POST` | `/auth/login` | Không, throttle | Trả `accessToken`, đặt cookie `refresh_token` |
| `POST` | `/auth/refresh` | Cookie | Rotation: cookie mới và access token mới |
| `POST` | `/auth/logout` | Cookie | Thu hồi family hiện tại, xoá cookie |
| `POST` | `/auth/logout-all` | Bearer | Thu hồi mọi refresh token của user |
| `POST` | `/auth/forgot-password` | Không, throttle | Luôn trả 202 |
| `POST` | `/auth/reset-password` | Không | `{ token, password }` → đổi mật khẩu, thu hồi mọi phiên |
| `GET` | `/users/me` | Bearer | Thông tin user hiện tại |
| `GET` | `/admin/users` | Bearer + `ADMIN` | Danh sách user |

Các quyết định thiết kế:

- **Access token stateless và ngắn hạn, refresh token stateful.** Guard chỉ cần verify chữ ký JWT, không truy vấn DB ở mỗi request. Cái giá là không thu hồi access token ngay được, nên TTL chỉ 15 phút. Refresh token nằm trong DB nên thu hồi được bất cứ lúc nào.
- **Refresh token hash bằng SHA-256, không phải argon2.** Mật khẩu cần hash chậm vì entropy thấp. Token 256 bit ngẫu nhiên thì không brute force được, và hash nhanh cho phép tra cứu thẳng bằng unique index. Lộ DB cũng không lộ token dùng được.
- **Rotation kèm phát hiện dùng lại.** Nếu token bị đánh cắp, kẻ tấn công và nạn nhân cùng giữ một token. Ai dùng nó lần thứ hai sẽ kích hoạt việc thu hồi cả family, cả hai bị đăng xuất, và kẻ tấn công mất quyền truy cập.
- **Cookie `httpOnly`, `SameSite=Strict`, `Path=/auth`.** JavaScript không đọc được nên XSS không lấy trộm được refresh token. Cookie chỉ được gửi tới `/auth/*` và không đi kèm request cross-site. Frontend giữ access token trong bộ nhớ, không giữ trong `localStorage`.
- **Không để lộ email nào tồn tại.** Login trả cùng một thông báo cho "sai email" và "sai mật khẩu", và vẫn chạy `argon2.verify` với một hash giả khi email không có, để thời gian phản hồi không khác nhau. `forgot-password` luôn trả 202. Riêng `register` vẫn trả 409 khi trùng email, đổi lấy trải nghiệm tốt hơn, và được giới hạn bằng throttle.
- **Hai lớp chống brute force.** Throttle theo IP chặn một máy đoán nhiều tài khoản. Khoá theo tài khoản chặn botnet đoán một tài khoản từ nhiều IP. Khoá chỉ kéo dài 15 phút, vì khoá lâu hơn thì kẻ xấu có thể cố tình khoá tài khoản của người khác.

## Triển khai

### Bước 1: Khởi tạo project

```bash
npx @nestjs/cli@latest new auth-service --package-manager npm
cd auth-service
npm i @nestjs/config @nestjs/jwt @nestjs/throttler argon2 cookie-parser ioredis class-validator class-transformer \
  @prisma/client @prisma/adapter-pg pg dotenv
npm i -D prisma tsx @types/cookie-parser
```

`docker-compose.yml` gồm `postgres:17` (database `authdb`) và `redis:7`, giống bài rút gọn link. Copy `prisma.config.ts`, `src/prisma/` và `src/redis/` từ hai bài trước.

```dotenv
# .env
DATABASE_URL="postgresql://app:app@localhost:5432/authdb?schema=public"
REDIS_URL="redis://localhost:6379"
# Sinh bằng: node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
JWT_SECRET="thay-bang-chuoi-ngau-nhien-it-nhat-32-byte"
APP_URL="http://localhost:5173"
```

```bash
docker compose up -d
npx prisma migrate dev --name init
npx prisma generate
```

### Bước 2: TokensService, refresh token và token một lần

```ts
// src/auth/tokens.service.ts
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { TokenType } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type SessionMeta = { ip?: string; userAgent?: string };
const REFRESH_TTL_MS = 7 * 24 * 3600 * 1000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url'); // 256 bit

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
    if (!row || row.expiresAt < new Date()) throw new UnauthorizedException('Refresh token không hợp lệ');

    // Đánh dấu có điều kiện: hai request gửi cùng một token thì chỉ một request thắng
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { id: row.id, usedAt: null, revokedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) {
      await this.revokeFamily(row.familyId); // token đã dùng rồi: nhiều khả năng đã bị đánh cắp
      throw new UnauthorizedException('Phát hiện refresh token bị dùng lại');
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
    // Kiểm tra và đánh dấu đã dùng trong một câu UPDATE: không thể dùng một token hai lần
    const { count } = await this.prisma.oneTimeToken.updateMany({
      where: { tokenHash, type, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (count === 0) throw new BadRequestException('Token không hợp lệ, đã dùng hoặc đã hết hạn');
    const row = await this.prisma.oneTimeToken.findUniqueOrThrow({ where: { tokenHash } });
    return row.userId;
  }
}
```

### Bước 3: Khoá tạm tài khoản bằng Redis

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
      throw new HttpException('Đăng nhập sai quá nhiều lần, hãy thử lại sau 15 phút', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  async recordFailure(email: string) {
    // EXPIRE ... NX (Redis 7): chỉ đặt TTL ở lần sai đầu tiên, cửa sổ không bị kéo dài mãi
    await this.redis.multi().incr(key(email)).expire(key(email), WINDOW_SEC, 'NX').exec();
  }

  async reset(email: string) {
    await this.redis.del(key(email));
  }
}
```

### Bước 4: AuthService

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
    this.dummyHash = await argon2.hash('dummy-password-for-timing'); // dùng khi email không tồn tại
  }

  async register(email: string, password: string) {
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({ data: { email, passwordHash } }).catch((e) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Email đã được đăng ký');
      }
      throw e;
    });
    const token = await this.tokens.issueOneTime(user.id, 'VERIFY_EMAIL', 24 * 3600_000);
    this.sendMail(email, 'Xác minh email', `${this.config.get('APP_URL')}/verify-email?token=${token}`);
    return { message: 'Đã gửi email xác minh' };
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
      throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    }
    if (!user.emailVerifiedAt) throw new ForbiddenException('Email chưa được xác minh');
    await this.lock.reset(email);
    const refreshToken = await this.tokens.issueRefreshToken(user.id, meta);
    return { accessToken: await this.signAccess(user), refreshToken };
  }

  async refresh(token: string, meta: SessionMeta) {
    const { userId, refreshToken } = await this.tokens.rotate(token, meta);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } }); // role mới nhất từ DB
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
    if (!user) return; // không báo cho client biết
    const token = await this.tokens.issueOneTime(user.id, 'RESET_PASSWORD', 30 * 60_000);
    this.sendMail(email, 'Đặt lại mật khẩu', `${this.config.get('APP_URL')}/reset-password?token=${token}`);
  }

  async resetPassword(token: string, password: string) {
    const userId = await this.tokens.consumeOneTime(token, 'RESET_PASSWORD');
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    await this.tokens.revokeAllForUser(userId); // đăng xuất mọi nơi, kể cả kẻ đã chiếm phiên
  }

  private signAccess(user: { id: string; role: Role }) {
    return this.jwt.signAsync({ sub: user.id, role: user.role });
  }

  // Dev: in link ra log. Production: gửi qua SMTP/SES trong một background job
  private sendMail(to: string, subject: string, link: string) {
    this.logger.log(`To: ${to} | ${subject} | ${link}`);
  }
}
```

### Bước 5: DTO, guard và decorator

```ts
// src/auth/auth.dto.ts
import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

const normalizeEmail = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

export class EmailDto {
  @Transform(normalizeEmail) @IsEmail() @MaxLength(254) email: string;
}

// Ưu tiên độ dài hơn độ phức tạp (NIST 800-63B); giới hạn trên để không ai gửi 1 MB bắt server hash
export class RegisterDto extends EmailDto {
  @IsString() @MinLength(10) @MaxLength(128) password: string;
}

// Login không kiểm tra độ dài tối thiểu: đổi chính sách mật khẩu không được khoá user cũ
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
      req.user = await this.jwt.verifyAsync<JwtPayload>(token); // kiểm tra chữ ký, exp, thuật toán
    } catch {
      throw new UnauthorizedException('Access token không hợp lệ hoặc đã hết hạn');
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
    return !!user && roles.includes(user.role); // false → Nest trả 403 Forbidden resource
  }
}
```

### Bước 6: Controller, module và bootstrap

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
  secure: process.env.NODE_ENV === 'production', // dev chạy http://localhost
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
    res.clearCookie(COOKIE, { path: '/auth' }); // path phải khớp thì trình duyệt mới xoá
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
    return { message: 'Nếu email tồn tại, bạn sẽ nhận được hướng dẫn đặt lại mật khẩu' };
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

// Chọn rõ từng field: passwordHash không bao giờ được rời khỏi server
const PUBLIC_FIELDS = { id: true, email: true, role: true, emailVerifiedAt: true, createdAt: true } as const;

@Controller()
@UseGuards(AccessTokenGuard, RolesGuard) // thứ tự quan trọng: xác thực trước, phân quyền sau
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
      global: true, // để AccessTokenGuard dùng được JwtService ở module khác
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
        signOptions: { expiresIn: '15m', algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] }, // chỉ chấp nhận đúng thuật toán đã ký
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, TokensService, LoginLockService],
})
export class AuthModule {}
```

`UsersModule` chỉ khai báo `controllers: [UsersController]`. `AppModule` import `ConfigModule.forRoot({ isGlobal: true })`, `ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }])`, `PrismaModule`, `RedisModule`, `AuthModule` và `UsersModule`.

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
  app.enableCors({ origin: process.env.APP_URL, credentials: true }); // frontend gửi kèm cookie
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
```

## Chạy thử

```bash
npm run start:dev

curl -s -X POST localhost:3000/auth/register -H 'content-type: application/json' \
  -d '{"email":"An@Example.com","password":"correct-horse-battery"}'
# {"message":"Đã gửi email xác minh"}
# Log server: [Mail] To: an@example.com | Xác minh email | http://localhost:5173/verify-email?token=Qm9a...

curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3000/auth/verify-email \
  -H 'content-type: application/json' -d '{"token":"<token trong log>"}'
# 204

curl -s -c jar.txt -X POST localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"email":"an@example.com","password":"correct-horse-battery"}'
# {"accessToken":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."}

ACCESS="<accessToken ở trên>"
curl -s localhost:3000/users/me -H "authorization: Bearer $ACCESS"
# {"id":"0f6c...","email":"an@example.com","role":"USER","emailVerifiedAt":"...","createdAt":"..."}
curl -s localhost:3000/admin/users -H "authorization: Bearer $ACCESS"
# {"message":"Forbidden resource","error":"Forbidden","statusCode":403}
```

Thử rotation và phát hiện dùng lại. `jar.txt` là cookie jar của curl, đóng vai trình duyệt:

```bash
cp jar.txt stolen.txt                                   # giả lập kẻ tấn công đã copy cookie
curl -s -b jar.txt -c jar.txt -X POST localhost:3000/auth/refresh
# {"accessToken":"eyJ..."}                              # jar.txt giờ chứa token mới

curl -s -b stolen.txt -X POST localhost:3000/auth/refresh
# {"message":"Phát hiện refresh token bị dùng lại","error":"Unauthorized","statusCode":401}

curl -s -b jar.txt -X POST localhost:3000/auth/refresh
# 401: cả family đã bị thu hồi, người dùng thật cũng phải đăng nhập lại
```

Khoá tài khoản và cấp quyền admin:

```bash
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3000/auth/login \
    -H 'content-type: application/json' -d '{"email":"an@example.com","password":"wrong-password"}'
done
# 401 401 401 401 401 429

docker compose exec redis redis-cli DEL login:fail:an@example.com
docker compose exec postgres psql -U app -d authdb -c "UPDATE users SET role = 'ADMIN' WHERE email = 'an@example.com'"
# Đăng nhập lại để lấy access token mới mang role ADMIN, rồi gọi /admin/users
```

## Lỗi thường gặp

- **Lưu refresh token dạng plain text.** Một bản backup DB bị lộ là đủ để chiếm mọi phiên đang hoạt động.
- **Access token sống nhiều ngày, hoặc để trong `localStorage`.** Một lỗi XSS là kẻ tấn công lấy được token dùng lâu dài, mà bạn không thu hồi được.
- **JWT secret yếu hoặc hard-code, không cố định thuật toán.** Secret ngắn có thể bị brute force offline từ một token bất kỳ. Luôn đặt `algorithms` khi verify.
- **Link xác minh hay đặt lại mật khẩu gọi thẳng `GET` vào API.** Bộ lọc thư và trình xem trước link sẽ "click" trước người dùng và tiêu mất token một lần. Link nên mở trang frontend, rồi trang đó gọi `POST` kèm token.
- **Quên thu hồi phiên sau khi đặt lại mật khẩu.** Người dùng đổi mật khẩu vì nghi bị hack, nhưng kẻ tấn công vẫn giữ refresh token hợp lệ.
- **Frontend refresh song song.** Hai tab cùng gửi một refresh token thì một tab bị coi là dùng lại và cả phiên bị thu hồi. Frontend phải gom refresh về một promise duy nhất (và đồng bộ giữa các tab), hoặc server cho một khoảng ân hạn vài giây.
- **Tin role trong JWT như dữ liệu tức thời.** Hạ quyền một admin thì access token cũ vẫn mang `ADMIN` tới 15 phút. Thao tác nhạy cảm nên đọc lại role từ DB.

## Mở rộng

1. Đổi sang "secure by default": đăng ký `AccessTokenGuard` làm `APP_GUARD` toàn cục, thêm decorator `@Public()` cho các route không cần đăng nhập.
2. Thêm `GET /auth/sessions` liệt kê các family còn hiệu lực (IP, user agent, thời điểm) và endpoint thu hồi từng phiên.
3. Gửi email thật qua một queue như trong bài **Background job với BullMQ**, để `forgot-password` có thời gian phản hồi như nhau dù email có tồn tại hay không.
4. Thêm thời hạn tuyệt đối cho mỗi family (ví dụ 30 ngày) và một cron job xoá token đã hết hạn.
5. Thêm 2FA bằng TOTP, hoặc đăng nhập bằng Google qua Passport như trong bài **Authentication và authorization: Passport, JWT, RBAC**.

## Đọc thêm

- [OWASP: Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [OWASP: Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)
- [OWASP: Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)
- [RFC 9700: Best Current Practice for OAuth 2.0 Security](https://datatracker.ietf.org/doc/html/rfc9700)
- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [NestJS: Authorization](https://docs.nestjs.com/security/authorization)
- [NestJS: Rate limiting](https://docs.nestjs.com/security/rate-limiting)
- [node-argon2](https://github.com/ranisalt/node-argon2)
- [MDN: Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Set-Cookie)
