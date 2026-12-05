## Goals

- Write `local` and `jwt` strategies with `@nestjs/passport`, and understand how `validate()` attaches the user to the request.
- Enable authentication on every route with a global guard, and carve out exceptions with a `@Public()` decorator read via `Reflector`.
- Write a `@CurrentUser()` param decorator so controllers receive the authenticated user.
- Authorize by role with `@Roles()` + `RolesGuard`, and by policy/attributes with CASL.
- Build login, refresh and logout endpoints the Nest way: cookies, `@Res({ passthrough: true })`, guards.

## Concepts

The Authentication: password hashing, sessions, JWT lesson already explained password hashing, sessions vs JWT, refresh token rotation and where to store tokens, along with a hand-written `AuthGuard` using `JwtService`. This lesson doesn't repeat that theory; it organizes authentication and authorization **the Nest way**: strategies, guards, decorators, metadata. Remember the order from the Request lifecycle lesson: guards run after middleware and **before** interceptors, pipes and the handler.

### Passport in Nest

Passport is a library with hundreds of ready-made "strategies" (local, JWT, Google, SAML...). `@nestjs/passport` wraps it into two familiar Nest pieces:

| Piece | Role |
|---|---|
| `class X extends PassportStrategy(Strategy, 'name')` | A provider. The constructor configures the strategy, `validate()` returns the user or throws. |
| `AuthGuard('name')` | A guard that runs the matching strategy. On success, the value returned by `validate()` is assigned to `req.user`. |

| Strategy | Reads credentials from | `validate()` receives | Used on |
|---|---|---|---|
| `local` (`passport-local`) | `body.username`/`body.password` (field names are configurable) | `(email, password)` | Only the `POST /auth/login` route |
| `jwt` (`passport-jwt`) | The `Authorization: Bearer ...` header | The payload, after the signature, `exp`, `iss`, `aud` are verified | Every other route (global guard) |

Do you have to use Passport? No. If you only have JWT, a hand-written guard like the one in the Authentication lesson is enough and less "magic". Passport is worth it when there are several ways to sign in (password, Google, enterprise SSO), because each one is just a new strategy while the guards and decorators stay the same.

### A global guard and `@Public()`

Register `JwtAuthGuard` with `APP_GUARD` so that **every route requires a token by default**. Forgetting to protect a new route is a security bug, while forgetting to open one is just an obvious 401. Public routes (login, refresh, health check, webhooks) get `@Public()`. The guard reads the metadata with `reflector.getAllAndOverride()` on the handler and the class, and skips authentication when it sees `true`.

When there are several global guards, they run in registration order. Put `JwtAuthGuard` before `RolesGuard` in the same `providers` array, because `RolesGuard` needs `req.user` to already be set.

### Getting the current user: a param decorator

Reading `req.user` via `@Req()` in every handler is both repetitive and ties controllers to Express. `createParamDecorator()` creates `@CurrentUser()` (or `@CurrentUser('firmId')` to get a single field). To give `req.user` the right type, extend the `Express.User` interface via declaration merging instead of casting everywhere.

### RBAC: `@Roles()` + `RolesGuard`

Role-based access control: each user has a role, and each route declares which roles are allowed. `Reflector.createDecorator<Role[]>()` creates a decorator that is already typed, with no hand-picked string key as with `SetMetadata` (details in the Dynamic modules, custom decorators and metadata lesson). `RolesGuard` reads the metadata; routes without `@Roles()` pass, others are compared against `req.user.role`. When the guard returns `false`, Nest throws a 403.

### Policy-based authorization with CASL

RBAC answers "can a lawyer edit contracts". But real rules usually depend on **attributes of the resource**: a lawyer may only edit contracts that belong to their own firm, that they are assigned to, and that aren't signed yet. Roles can't express that. CASL describes permissions as `can(action, subject, conditions)`:

- An `AbilityFactory` (a provider) builds the `ability` from the user: `can('update', 'Contract', { firmId: user.firmId, assigneeId: user.id })`.
- **Type-level checks** (may this user read contracts at all) can be done in a guard.
- **Record-level checks** must be done **after loading** the record, usually in the service: `ability.can('sign', subject('Contract', contract))`. Guards run before the handler, so there's no record to check yet.
- For lists, don't load everything and filter in memory. Turn the conditions into a `WHERE` (the `@casl/prisma` package has `accessibleBy()`), or at the very least always filter by `firmId`.

### The refresh token endpoint

- `POST /auth/refresh` must be `@Public()`, because by the time it's called the access token has usually **already expired**. It authenticates with the refresh token in an `HttpOnly` cookie, not with a JWT.
- Reading cookies requires `cookie-parser` (`app.use(cookieParser())`). Set cookies with `@Res({ passthrough: true })` so you can still return JSON normally and interceptors still run.
- The rotation and reuse-detection logic lives in a service (as in the Authentication lesson); the controller only reads the cookie, calls the service and sets the new cookie.

## Examples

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
    interface User { id: string; firmId: string; role: Role } // req.user has this type everywhere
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
    const user = await this.auth.verifyLogin(email, password); // argon2.verify, resistant to email probing
    if (!user) throw new UnauthorizedException('Incorrect email or password');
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
      algorithms: ['HS256'], issuer: 'legal-api', audience: 'legal-web', // always be explicit
    });
  }

  validate(payload: JwtPayload): AuthUser {
    // Signature and exp are already checked. For instant revocation, check tokenVersion/denylist here.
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
    return isPublic ? true : super.canActivate(ctx); // missing/invalid token => 401
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride(Roles, [ctx.getHandler(), ctx.getClass()]);
    if (!required?.length) return true; // the route declares no roles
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
    { provide: APP_GUARD, useClass: JwtAuthGuard }, // 1. authentication
    { provide: APP_GUARD, useClass: RolesGuard }, // 2. authorization, needs req.user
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

  @Public() // skip the global JwtAuthGuard...
  @UseGuards(AuthGuard('local')) // ...but run LocalStrategy
  @Post('login')
  @HttpCode(200)
  async login(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    const { accessToken, refreshToken } = await this.auth.issueTokens(user);
    res.cookie('rt', refreshToken, RT_COOKIE);
    return { accessToken };
  }

  @Public() // the access token has usually expired by now
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const presented: string | undefined = req.cookies?.rt;
    if (!presented) throw new UnauthorizedException();
    const { accessToken, refreshToken } = await this.auth.rotate(presented); // reuse => revoke the whole family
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

`AuthService.issueTokens()` signs the access token with `this.jwt.signAsync({ sub: user.id, firmId: user.firmId, role: user.role })` and creates a refresh token. `rotate()` and `revokeAll()` are the `refresh_tokens` logic from the Authentication lesson, moved into a service. Policy-based authorization with CASL:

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
      can('manage', 'Contract', { firmId: user.firmId }); // every action, but only within their own firm
    } else {
      can('read', 'Contract', { firmId: user.firmId });
      if (user.role === 'lawyer') can(['update', 'sign'], 'Contract', { firmId: user.firmId, assigneeId: user.id });
    }
    cannot(['update', 'delete'], 'Contract', { status: 'signed' }); // signed contracts are locked
    return build();
  }
}

// src/contracts/contracts.service.ts (excerpt): check AFTER loading the record
async sign(id: string, user: AuthUser) {
  const contract = await this.repo.findByIdInFirm(id, user.firmId); // filter by firm right in the WHERE
  if (!contract) throw new NotFoundException(); // 404, don't reveal other firms' contracts
  if (this.abilities.createFor(user).cannot('sign', subject('Contract', contract))) throw new ForbiddenException();
  return this.repo.markSigned(contract.id);
}
```

## Common mistakes

- **Protecting each route with `@UseGuards(AuthGuard('jwt'))`** instead of a global guard. Sooner or later some route will be missed.
- **Registering `RolesGuard` before `JwtAuthGuard`**, or making `RolesGuard` global while `JwtAuthGuard` sits at controller level. `RolesGuard` runs before `req.user` exists and rejects every request (or worse, lets them through if the condition is written wrong).
- **Assuming `ValidationPipe` protects the body of `/auth/login`.** `AuthGuard('local')` is a guard, which runs **before** pipes. The strategy receives an unvalidated body, so you must check input types and lengths yourself (or validate inside the strategy).
- **Checking only the role and not resource ownership** (IDOR): a lawyer in firm A can read firm B's `/contracts/:id` because they "have the lawyer role".
- **Using `@Res()` without `passthrough`** in login/refresh. Nest no longer sends the response, and the request hangs.
- **Putting `/auth/refresh` behind the JWT guard** (forgetting `@Public()`): users can never refresh once the access token has expired.

## Interview questions

**1. How does a Passport strategy work in Nest? What does `validate()` return?**

> Hint: A strategy is a provider extending `PassportStrategy(Strategy, name)`, with the constructor holding its configuration (where to get the token, secret, algorithm). `AuthGuard(name)` calls `passport.authenticate(name)`. The strategy extracts and checks the credentials itself (for JWT: verifying the signature and `exp`), then calls `validate()`. The returned value is assigned to `req.user`. Throwing or returning `null` makes the guard respond with 401. `validate()` is the place to enrich the user or check revocation (tokenVersion, denylist).

**2. How do you require login on every route except a few public ones?**

> Hint: Register the authentication guard with `APP_GUARD` (it has DI and also applies in e2e tests). Create `@Public()` with `SetMetadata` or `Reflector.createDecorator`. In the guard, read `reflector.getAllAndOverride(IS_PUBLIC, [handler, class])`; if set, return `true`, otherwise call `super.canActivate()`. Secure by default (deny by default) beats remembering to attach a guard to each route.

**3. How does RBAC differ from policy/ABAC? When do you need CASL?**

> Hint: RBAC decides based on the user's role; it's simple and can be declared with a decorator on the route. ABAC/policies decide based on attributes of the user, the resource and the context: same firm, assigned person, contract not yet signed. When rules depend on a record's data, you need policies. CASL keeps rules in one place (`AbilityFactory`), works on both backend and frontend (hiding buttons), and can be turned into query conditions. Record-level checks have to happen after loading, which a guard running before the handler can't do.

**4. What is the order between the authentication guard, the authorization guard and pipes? What are the consequences?**

> Hint: Global guards run in registration order, then controller and route guards, and only then interceptors and pipes. So the authentication guard must be registered before the role guard. Guards don't see data that has gone through pipes (validated and transformed DTOs), so guards should only rely on the token, metadata and raw parameters. With `AuthGuard('local')`, the login body hasn't been validated yet when the strategy runs.

**5. How do you design a refresh token endpoint in Nest?**

> Hint: A `@Public()` route that reads the refresh token from an `HttpOnly; Secure; SameSite=Strict` cookie with a restricted `path`, calls the rotate service (hash the token, `FOR UPDATE`, mark it used, revoke the whole family on reuse), returns the new access token in the body and sets the new cookie via `@Res({ passthrough: true })`. Logout revokes the family and clears the cookie. You could write a separate `jwt-refresh` strategy if the refresh token is a JWT, but an opaque token stored as a hash in the DB is easier to revoke.

## Exercises

1. Build the `AuthModule` from the example with users stored in Postgres. Write e2e tests: no token gives 401, a `paralegal` token calling a `@Roles(['admin'])` route gives 403.
2. Add a `google` strategy (`passport-google-oauth20`) next to `local`. After the callback, issue access/refresh tokens just like a normal login. `JwtAuthGuard`, `RolesGuard` and the existing routes must not change.
3. Write a `PoliciesGuard` that reads a `@CheckPolicies((ability) => ability.can('read', 'Contract'))` decorator for type-level checks, and keep record-level checks in the service.
4. Add a `token_version` column to users. Embed it in the JWT, check it in `JwtStrategy.validate()`, and increment it when a user changes their password. Measure the extra cost per request and consider caching it in Redis.

## Further reading

- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [NestJS: Passport (recipe)](https://docs.nestjs.com/recipes/passport)
- [NestJS: Authorization](https://docs.nestjs.com/security/authorization)
- [NestJS: Custom decorators](https://docs.nestjs.com/custom-decorators)
- [CASL: Introduction](https://casl.js.org/v6/en/guide/intro)
- [passport-jwt](https://www.passportjs.org/packages/passport-jwt/)
