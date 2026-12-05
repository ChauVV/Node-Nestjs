## Mục tiêu

- Viết strategy `local` và `jwt` bằng `@nestjs/passport`, hiểu `validate()` gắn user vào request thế nào.
- Bật xác thực cho mọi route bằng guard global, mở ngoại lệ bằng decorator `@Public()` đọc qua `Reflector`.
- Viết param decorator `@CurrentUser()` để controller nhận user đã xác thực.
- Phân quyền theo role với `@Roles()` + `RolesGuard`, và theo policy/thuộc tính với CASL.
- Làm endpoint login, refresh, logout đúng cách Nest: cookie, `@Res({ passthrough: true })`, guard.

## Khái niệm

Bài Authentication: hash mật khẩu, session, JWT đã giải thích hash mật khẩu, session và JWT, rotation refresh token và nơi lưu token, kèm một `AuthGuard` tự viết bằng `JwtService`. Bài này không nhắc lại lý thuyết đó, mà tổ chức phần xác thực và phân quyền **theo cách của Nest**: strategy, guard, decorator, metadata. Nhớ thứ tự từ bài Request lifecycle: guard chạy sau middleware và **trước** interceptor, pipe, handler.

### Passport trong Nest

Passport là thư viện có sẵn hàng trăm "strategy" (local, JWT, Google, SAML...). `@nestjs/passport` bọc nó thành hai thứ quen thuộc của Nest:

| Thành phần | Vai trò |
|---|---|
| `class X extends PassportStrategy(Strategy, 'name')` | Một provider. Constructor cấu hình strategy, `validate()` trả về user hoặc ném lỗi. |
| `AuthGuard('name')` | Guard chạy strategy tương ứng. Thành công thì giá trị `validate()` trả về được gán vào `req.user`. |

| Strategy | Đọc credential từ | `validate()` nhận | Dùng ở |
|---|---|---|---|
| `local` (`passport-local`) | `body.username`/`body.password` (đổi được tên field) | `(email, password)` | Chỉ route `POST /auth/login` |
| `jwt` (`passport-jwt`) | Header `Authorization: Bearer ...` | Payload đã verify chữ ký, `exp`, `iss`, `aud` | Mọi route còn lại (guard global) |

Có bắt buộc dùng Passport không? Không. Chỉ có JWT thì guard tự viết như bài Authentication là đủ và ít "ma thuật" hơn. Passport đáng dùng khi có nhiều cách đăng nhập (mật khẩu, Google, SSO doanh nghiệp), vì mỗi cách chỉ là một strategy mới, còn guard và decorator giữ nguyên.

### Guard global và `@Public()`

Đăng ký `JwtAuthGuard` bằng `APP_GUARD` để **mặc định mọi route đều cần token**. Quên bảo vệ một route mới là lỗi bảo mật, còn quên mở một route chỉ là lỗi 401 dễ thấy. Route công khai (login, refresh, health check, webhook) gắn `@Public()`. Guard đọc metadata bằng `reflector.getAllAndOverride()` trên handler và class, thấy `true` thì bỏ qua xác thực.

Khi có nhiều guard global, chúng chạy theo thứ tự đăng ký. Đặt `JwtAuthGuard` trước `RolesGuard` trong cùng mảng `providers`, vì `RolesGuard` cần `req.user` đã có.

### Lấy user hiện tại: param decorator

Đọc `req.user` trong mọi handler bằng `@Req()` vừa lặp lại vừa gắn controller với Express. `createParamDecorator()` tạo `@CurrentUser()` (hoặc `@CurrentUser('firmId')` để lấy một field). Để `req.user` có kiểu đúng, mở rộng interface `Express.User` bằng declaration merging thay vì ép kiểu ở khắp nơi.

### RBAC: `@Roles()` + `RolesGuard`

Role-based access control: mỗi user có role, mỗi route khai báo role được phép. `Reflector.createDecorator<Role[]>()` tạo decorator có kiểu sẵn, không cần tự đặt key string như `SetMetadata` (chi tiết ở bài Dynamic module, custom decorator và metadata). `RolesGuard` đọc metadata, route không có `@Roles()` thì cho qua, có thì so với `req.user.role`. Guard trả `false` thì Nest ném 403.

### Policy-based authorization với CASL

RBAC trả lời "luật sư có được sửa hợp đồng không". Nhưng luật thật thường phụ thuộc **thuộc tính của tài nguyên**: luật sư chỉ sửa được hợp đồng của firm mình, do mình phụ trách, và chưa ký. Role không diễn đạt được điều đó. CASL mô tả quyền dưới dạng `can(action, subject, conditions)`:

- Một `AbilityFactory` (provider) dựng `ability` từ user: `can('update', 'Contract', { firmId: user.firmId, assigneeId: user.id })`.
- **Kiểm tra theo loại** (có quyền đọc hợp đồng nói chung không) có thể làm trong guard.
- **Kiểm tra theo bản ghi** phải làm **sau khi load** bản ghi, thường trong service: `ability.can('sign', subject('Contract', contract))`. Guard chạy trước handler nên chưa có bản ghi để kiểm tra.
- Với danh sách, đừng load hết rồi lọc trong bộ nhớ. Chuyển điều kiện thành `WHERE` (gói `@casl/prisma` có `accessibleBy()`), hoặc ít nhất luôn lọc theo `firmId`.

### Endpoint refresh token

- `POST /auth/refresh` phải là `@Public()`, vì lúc gọi nó access token thường **đã hết hạn**. Nó xác thực bằng refresh token trong cookie `HttpOnly`, không bằng JWT.
- Đọc cookie cần `cookie-parser` (`app.use(cookieParser())`). Ghi cookie bằng `@Res({ passthrough: true })` để vẫn trả JSON bình thường và interceptor vẫn chạy.
- Logic rotation và reuse detection nằm trong service (như bài Authentication), controller chỉ đọc cookie, gọi service, đặt cookie mới.

## Ví dụ

```bash
npm i @nestjs/passport passport passport-local passport-jwt @nestjs/jwt @nestjs/config argon2 cookie-parser @casl/ability
npm i -D @types/passport-local @types/passport-jwt @types/cookie-parser
```

```ts
// src/auth/auth.decorators.ts
import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

export type Role = 'admin' | 'lawyer' | 'paralegal';
declare global {
  namespace Express {
    interface User { id: string; firmId: string; role: Role } // req.user có kiểu này ở mọi nơi
  }
}
export type AuthUser = Express.User;

export const IS_PUBLIC = 'auth:isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const Roles = Reflector.createDecorator<Role[]>();

export const CurrentUser = createParamDecorator((key: keyof AuthUser | undefined, ctx: ExecutionContext) => {
  const user = ctx.switchToHttp().getRequest<Request>().user;
  return key ? user?.[key] : user;
});
```

```ts
// src/auth/strategies.ts
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy as JwtStrategyBase } from 'passport-jwt';
import { Strategy as LocalStrategyBase } from 'passport-local';
import type { AuthUser, Role } from './auth.decorators.js';
import { AuthService } from './auth.service.js';

@Injectable()
export class LocalStrategy extends PassportStrategy(LocalStrategyBase, 'local') {
  constructor(private readonly auth: AuthService) {
    super({ usernameField: 'email' }); // body: { email, password }
  }

  async validate(email: string, password: string): Promise<AuthUser> {
    const user = await this.auth.verifyLogin(email, password); // argon2.verify, chống dò email
    if (!user) throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    return user; // => req.user
  }
}

interface JwtPayload { sub: string; firmId: string; role: Role }

@Injectable()
export class JwtStrategy extends PassportStrategy(JwtStrategyBase, 'jwt') {
  constructor(config: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
      algorithms: ['HS256'], issuer: 'legal-api', audience: 'legal-web', // luôn chỉ định rõ
    });
  }

  validate(payload: JwtPayload): AuthUser {
    // Chữ ký và exp đã được kiểm tra. Cần thu hồi tức thì thì tra tokenVersion/denylist ở đây.
    return { id: payload.sub, firmId: payload.firmId, role: payload.role };
  }
}
```

```ts
// src/auth/guards.ts
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import { IS_PUBLIC, Roles } from './auth.decorators.js';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) { super(); }

  canActivate(ctx: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    return isPublic ? true : super.canActivate(ctx); // thiếu/sai token => 401
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride(Roles, [ctx.getHandler(), ctx.getClass()]);
    if (!required?.length) return true; // route không khai báo role
    const { user } = ctx.switchToHttp().getRequest<Request>();
    return !!user && required.includes(user.role); // false => 403
  }
}
```

```ts
// src/auth/auth.module.ts
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
// ... import AuthController, AuthService, LocalStrategy, JwtStrategy, JwtAuthGuard, RolesGuard

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
        signOptions: { algorithm: 'HS256', expiresIn: '15m', issuer: 'legal-api', audience: 'legal-web' },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService, LocalStrategy, JwtStrategy,
    { provide: APP_GUARD, useClass: JwtAuthGuard }, // 1. xác thực
    { provide: APP_GUARD, useClass: RolesGuard }, // 2. phân quyền, cần req.user
  ],
})
export class AuthModule {}
```

```ts
// src/auth/auth.controller.ts
import { Controller, HttpCode, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { CookieOptions, Request, Response } from 'express';
import { CurrentUser, Public, type AuthUser } from './auth.decorators.js';
import { AuthService } from './auth.service.js';

const RT_COOKIE: CookieOptions = {
  httpOnly: true, secure: true, sameSite: 'strict', path: '/auth', maxAge: 30 * 24 * 3600 * 1000,
};

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() // bỏ qua JwtAuthGuard global...
  @UseGuards(AuthGuard('local')) // ...nhưng chạy LocalStrategy
  @Post('login')
  @HttpCode(200)
  async login(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    const { accessToken, refreshToken } = await this.auth.issueTokens(user);
    res.cookie('rt', refreshToken, RT_COOKIE);
    return { accessToken };
  }

  @Public() // access token lúc này thường đã hết hạn
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const presented: string | undefined = req.cookies?.rt;
    if (!presented) throw new UnauthorizedException();
    const { accessToken, refreshToken } = await this.auth.rotate(presented); // reuse => thu hồi cả family
    res.cookie('rt', refreshToken, RT_COOKIE);
    return { accessToken };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser('id') userId: string, @Res({ passthrough: true }) res: Response) {
    await this.auth.revokeAll(userId);
    res.clearCookie('rt', { path: '/auth' });
  }
}
```

`AuthService.issueTokens()` ký access token bằng `this.jwt.signAsync({ sub: user.id, firmId: user.firmId, role: user.role })` và tạo refresh token. `rotate()` và `revokeAll()` là logic `refresh_tokens` của bài Authentication, chuyển vào một service. Phân quyền theo policy với CASL:

```ts
// src/auth/ability.factory.ts
import { AbilityBuilder, createMongoAbility, type ForcedSubject, type MongoAbility } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import type { AuthUser } from './auth.decorators.js';

type Action = 'manage' | 'read' | 'update' | 'sign' | 'delete';
export type AppAbility = MongoAbility<[Action, 'Contract' | ForcedSubject<'Contract'> | 'all']>;

@Injectable()
export class AbilityFactory {
  createFor(user: AuthUser): AppAbility {
    const { can, cannot, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    if (user.role === 'admin') {
      can('manage', 'Contract', { firmId: user.firmId }); // mọi thao tác, nhưng chỉ trong firm của mình
    } else {
      can('read', 'Contract', { firmId: user.firmId });
      if (user.role === 'lawyer') can(['update', 'sign'], 'Contract', { firmId: user.firmId, assigneeId: user.id });
    }
    cannot(['update', 'delete'], 'Contract', { status: 'signed' }); // hợp đồng đã ký thì khoá
    return build();
  }
}

// src/contracts/contracts.service.ts (trích): kiểm tra SAU khi load bản ghi
async sign(id: string, user: AuthUser) {
  const contract = await this.repo.findByIdInFirm(id, user.firmId); // lọc firm ngay trong WHERE
  if (!contract) throw new NotFoundException(); // 404, không lộ hợp đồng của firm khác
  if (this.abilities.createFor(user).cannot('sign', subject('Contract', contract))) throw new ForbiddenException();
  return this.repo.markSigned(contract.id);
}
```

## Lỗi thường gặp

- **Bảo vệ từng route bằng `@UseGuards(AuthGuard('jwt'))`** thay vì guard global. Sớm muộn sẽ có route quên gắn.
- **Đăng ký `RolesGuard` trước `JwtAuthGuard`**, hoặc `RolesGuard` global còn `JwtAuthGuard` ở cấp controller. `RolesGuard` chạy khi `req.user` chưa có và từ chối mọi request (hoặc tệ hơn, cho qua nếu viết sai điều kiện).
- **Nghĩ rằng `ValidationPipe` bảo vệ body của `/auth/login`.** `AuthGuard('local')` là guard, chạy **trước** pipe. Strategy nhận body chưa validate, nên phải tự kiểm tra kiểu và độ dài đầu vào (hoặc validate trong strategy).
- **Chỉ kiểm tra role mà không kiểm tra quyền sở hữu tài nguyên** (IDOR): luật sư firm A đọc được `/contracts/:id` của firm B vì "có role lawyer".
- **Dùng `@Res()` không có `passthrough`** ở login/refresh. Nest không gửi response nữa, request treo.
- **Đặt `/auth/refresh` sau guard JWT** (quên `@Public()`): user không bao giờ refresh được khi access token hết hạn.

## Câu hỏi phỏng vấn

**1. Passport strategy trong Nest hoạt động thế nào? `validate()` trả về gì?**

> Gợi ý: Strategy là provider kế thừa `PassportStrategy(Strategy, name)`, constructor cấu hình (lấy token từ đâu, secret, thuật toán). `AuthGuard(name)` gọi `passport.authenticate(name)`. Strategy tự trích và kiểm tra credential (với JWT là verify chữ ký và `exp`), rồi gọi `validate()`. Giá trị trả về được gán vào `req.user`. Ném exception hoặc trả `null` thì guard trả 401. `validate()` là chỗ để làm giàu user hoặc kiểm tra thu hồi (tokenVersion, denylist).

**2. Làm sao bắt mọi route phải đăng nhập, trừ vài route công khai?**

> Gợi ý: Đăng ký guard xác thực bằng `APP_GUARD` (có DI, áp dụng cả trong e2e test). Tạo `@Public()` bằng `SetMetadata` hoặc `Reflector.createDecorator`. Trong guard đọc `reflector.getAllAndOverride(IS_PUBLIC, [handler, class])`, có thì return `true`, không thì gọi `super.canActivate()`. Mặc định an toàn (deny by default) tốt hơn nhớ gắn guard từng route.

**3. RBAC khác policy/ABAC thế nào? Khi nào cần CASL?**

> Gợi ý: RBAC quyết định dựa trên role của user, đơn giản, khai báo được bằng decorator trên route. ABAC/policy dựa trên thuộc tính của user, tài nguyên và ngữ cảnh: cùng firm, là người phụ trách, hợp đồng chưa ký. Khi luật phụ thuộc vào dữ liệu của bản ghi thì cần policy. CASL gom luật vào một chỗ (`AbilityFactory`), dùng được ở backend lẫn frontend (ẩn nút), và chuyển được thành điều kiện query. Kiểm tra theo bản ghi phải làm sau khi load, không làm được trong guard trước handler.

**4. Thứ tự giữa guard xác thực, guard phân quyền và pipe? Hệ quả là gì?**

> Gợi ý: Guard global chạy theo thứ tự đăng ký, rồi đến guard controller và route, sau đó mới tới interceptor và pipe. Vì vậy guard xác thực phải đăng ký trước guard role. Guard không thấy dữ liệu đã qua pipe (DTO đã validate và transform), nên guard chỉ nên dựa vào token, metadata và tham số thô. Với `AuthGuard('local')`, body login chưa được validate khi strategy chạy.

**5. Thiết kế endpoint refresh token trong Nest thế nào?**

> Gợi ý: Route `@Public()`, đọc refresh token từ cookie `HttpOnly; Secure; SameSite=Strict` có `path` giới hạn, gọi service rotate (hash token, `FOR UPDATE`, đánh dấu đã dùng, phát hiện reuse thì thu hồi cả family), trả access token mới trong body và đặt cookie mới bằng `@Res({ passthrough: true })`. Logout thu hồi family và xoá cookie. Có thể viết thành strategy `jwt-refresh` riêng nếu refresh token là JWT, nhưng token opaque lưu hash trong DB dễ thu hồi hơn.

## Bài tập

1. Dựng `AuthModule` như ví dụ với user lưu trong Postgres. Viết e2e test: không token thì 401, token của `paralegal` gọi route `@Roles(['admin'])` thì 403.
2. Thêm strategy `google` (`passport-google-oauth20`) bên cạnh `local`. Sau callback, phát hành access/refresh token giống login thường. `JwtAuthGuard`, `RolesGuard` và các route cũ không phải sửa.
3. Viết `PoliciesGuard` đọc decorator `@CheckPolicies((ability) => ability.can('read', 'Contract'))` cho kiểm tra theo loại, và giữ kiểm tra theo bản ghi ở service.
4. Thêm cột `token_version` cho user. Nhúng vào JWT, kiểm tra trong `JwtStrategy.validate()`, và tăng nó khi user đổi mật khẩu. Đo xem mỗi request tốn thêm bao nhiêu và cân nhắc cache bằng Redis.

## Đọc thêm

- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [NestJS: Passport (recipe)](https://docs.nestjs.com/recipes/passport)
- [NestJS: Authorization](https://docs.nestjs.com/security/authorization)
- [NestJS: Custom decorators](https://docs.nestjs.com/custom-decorators)
- [CASL: Introduction](https://casl.js.org/v6/en/guide/intro)
- [passport-jwt](https://www.passportjs.org/packages/passport-jwt/)
