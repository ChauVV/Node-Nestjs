## Goals

- Store passwords correctly with argon2id or bcrypt, and be able to explain why not SHA-256.
- Compare sessions and JWT, and know which to choose in each situation.
- Design access tokens + refresh tokens with rotation and detection of reused tokens.
- Know where to store tokens in the browser and on mobile, and understand the XSS versus CSRF trade-off.
- Write an authentication Guard in NestJS.

## Concepts

**Authentication** answers the question "who are you". **Authorization** answers "what are you allowed to do". This lesson focuses on authentication. Authorization is only covered at the level of Guards and per-firm permission checks (multi-tenant).

### Password hashing: why not SHA-256

SHA-256 is designed to be **fast**. A GPU can compute billions of SHA-256 hashes per second. When the DB leaks, an attacker can try an entire dictionary of common passwords in minutes. Without a salt it's even worse: two users with the same password have the same hash, which can be looked up in a prebuilt rainbow table. Adding a salt only stops rainbow tables; it doesn't solve the speed problem.

Passwords need a function that is **deliberately slow, has a tunable cost, and uses a unique salt per user**:

| Algorithm | Characteristics |
|---|---|
| **argon2id** | Winner of the 2015 Password Hashing Competition; uses both CPU and RAM (memory-hard), so GPUs/ASICs struggle to speed it up. OWASP's first choice. |
| **bcrypt** | Long-established, available everywhere, tuned with `cost`. Only uses the first 72 bytes of the password, and isn't memory-hard. |
| **scrypt** | Memory-hard, built into `node:crypto` if you don't want to add a dependency. |

The salt is stored inside the resulting string (`$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>`), so no separate column is needed. As you raise the parameters over time, rehash when the user logs in successfully (`argon2.needsRehash`). The `argon2` and `bcrypt` packages are native addons, and hashing runs on the libuv thread pool so it doesn't block the event loop. Even so, the login endpoint is still a DoS target, so it needs rate limiting (see the Securing Node.js applications lesson).

By contrast, **refresh tokens and API keys are 256-bit random strings**, not passwords chosen by people. They can't be brute-forced, so SHA-256 is enough to store them, and they can be looked up via an index.

### Session or JWT

| | Session (stateful) | JWT (stateless) |
|---|---|---|
| Client holds | A random ID in a cookie | A signed token containing claims |
| Server holds | Session data in Redis/DB | Nothing (only the secret/key) |
| Per request | One Redis lookup | Verify the signature, no I/O |
| Revocation | Delete the session and you're done | Can't be revoked before `exp`, unless you have a denylist (which makes it stateful again) |
| Multiple services | Need a shared store | Any service with the public key can verify it itself |

For a web app with a single backend, a **session cookie** is simpler and easier to revoke. With multiple services, a mobile app, or third-party clients, use **a short-lived JWT access token + a stateful refresh token**.

Things to remember about JWT: the payload is just base64url, **not encrypted**, and anyone can read it. Don't put sensitive data in it. HS256 uses one shared secret to both sign and verify. RS256/ES256 sign with a private key and verify with a public key (published via JWKS), which suits multiple services. When verifying, always specify `algorithms`, and check `exp`, `iss`, `aud` to avoid `alg: none` or algorithm confusion attacks.

### Access tokens, refresh tokens, and rotation

- **Access token**: a JWT that lives 5–15 minutes, sent in the `Authorization: Bearer ...` header. If it leaks, the damage is time-limited.
- **Refresh token**: a random (opaque) string that lives 7–30 days. The server stores its **hash** in the DB. It's only used to call `/auth/refresh`.
- **Rotation**: on every refresh, the old token is marked as used, and the server issues a new token in the same "family" (the chain of tokens originating from one login).
- **Reuse detection**: if an **already used** token is presented again, two parties are holding it, meaning the token has been stolen. The server revokes the whole family, and both the thief and the real user have to log in again.
- Logout revokes the family. Changing the password revokes all of the user's families.
- Trap: two tabs refreshing at the same time get mistaken for reuse. The client must collapse them into a single refresh (single-flight), or the server allows a grace period of a few seconds.

### Where to store tokens in the browser

- **localStorage**: any JS can read it. A single XSS bug (or a malicious npm package) is all it takes for the token to be sent to the attacker's machine and used from there.
- **`HttpOnly` cookie**: JS can't read it, but the browser sends the cookie with requests automatically, so it's vulnerable to **CSRF**. Defend with `SameSite=Lax` or `Strict`, CSRF tokens for state-changing requests, and checking the `Origin` header.
- **The common approach for SPAs**: keep the access token in memory (a JS variable), and the refresh token in an `HttpOnly; Secure; SameSite=Strict; Path=/auth/refresh` cookie. When the page reloads, call `/auth/refresh` to get a new access token.
- **React Native**: store the refresh token in the Keychain/Keystore (`expo-secure-store`, `react-native-keychain`), not in AsyncStorage (which isn't encrypted).

`HttpOnly` doesn't protect against XSS. The attacker can still call the API right inside the victim's browser; they just can't take the token elsewhere. XSS must be stopped at the source with output escaping and CSP.

## Examples

Password hashing (`npm i argon2`):

```js
import argon2 from 'argon2';

// Library defaults: argon2id, memoryCost 64 MiB, timeCost 3, parallelism 4
const hash = await argon2.hash('correct horse battery staple');
console.log(hash); // $argon2id$v=19$m=65536,t=3,p=4$...$...

await argon2.verify(hash, 'correct horse battery staple'); // true
await argon2.verify(hash, 'wrong');                        // false
argon2.needsRehash(hash, { memoryCost: 2 ** 17 });          // true => rehash on login
```

A login that doesn't reveal which emails are registered (same error message, same response time):

```js
const DUMMY_HASH = await argon2.hash('dummy-password-for-timing');

export async function verifyLogin(email, password) {
  const { rows: [user] } = await pool.query(
    'SELECT id, firm_id, role, password_hash FROM users WHERE email = $1', [email.toLowerCase()]);
  // Run verify even when there's no user, so an attacker can't probe emails by measuring timing
  const ok = await argon2.verify(user?.password_hash ?? DUMMY_HASH, password);
  return ok && user ? user : null; // the controller returns 401 "Invalid email or password"
}
```

Refresh tokens with rotation and reuse detection (using `pool` and `withTransaction` from the Indexes, transactions and the N+1 problem lesson):

```sql
CREATE TABLE refresh_tokens (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  family_id   uuid NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz
);
```

```js
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export async function issueRefreshToken(db, userId, familyId = randomUUID()) {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '30 days')`,
    [userId, familyId, sha256(token)]);
  return token; // only the raw token goes to the client, the DB only has the hash
}

export async function rotateRefreshToken(presented) {
  const result = await withTransaction(async (db) => {
    const { rows: [t] } = await db.query(
      `SELECT id, user_id, family_id, expires_at, used_at, revoked_at
         FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`, [sha256(presented)]);
    if (!t || t.revoked_at || t.expires_at <= new Date()) return { error: 'invalid' };
    if (t.used_at) {
      // A used token was presented again => it was stolen. Revoke the whole family.
      await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1', [t.family_id]);
      return { error: 'reuse' }; // return, don't throw: throwing would ROLLBACK the revocation too
    }
    await db.query('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [t.id]);
    return { userId: t.user_id, refreshToken: await issueRefreshToken(db, t.user_id, t.family_id) };
  });
  if (result.error) throw new Error(`refresh_${result.error}`); // the controller maps this to 401
  return result; // the controller signs a new access token for result.userId
}
```

Sending the refresh token as a cookie in the controller (Express):

```ts
res.cookie('rt', refreshToken, {
  httpOnly: true,         // JS can't read it
  secure: true,           // only sent over HTTPS
  sameSite: 'strict',     // not sent with requests from other sites => blocks CSRF
  path: '/auth/refresh',  // not sent with every other request
  maxAge: 30 * 24 * 60 * 60 * 1000,
});
```

A Guard in NestJS (`npm i @nestjs/jwt`). Register it globally, and mark public routes with `@Public()`:

```ts
// auth.guard.ts
import { CanActivate, ExecutionContext, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);

// sub is a string per the JWT spec (and `pg` also returns bigint as a string)
export interface AuthUser { sub: string; firmId: string; role: 'lawyer' | 'admin' }

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const [type, token] = req.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) throw new UnauthorizedException();
    try {
      req.user = await this.jwt.verifyAsync<AuthUser>(token, {
        algorithms: ['HS256'], issuer: 'legal-api', audience: 'legal-web',
      });
    } catch {
      throw new UnauthorizedException(); // expired, bad signature, wrong issuer... are all 401
    }
    return true;
  }
}

// auth.module.ts
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { AuthGuard } from './auth.guard.js';

@Module({
  imports: [JwtModule.register({
    secret: process.env.JWT_SECRET,
    signOptions: { expiresIn: '15m', issuer: 'legal-api', audience: 'legal-web' },
  })],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }], // every route requires a token
})
export class AuthModule {}
```

Signing a token: `await this.jwt.signAsync({ sub: String(user.id), firmId: String(user.firm_id), role: user.role })`. In the service, every query must filter by `req.user.firmId`, because having a valid token doesn't mean you're allowed to see another firm's contracts.

## Common mistakes

- **Hashing passwords with `sha256`/`md5`**, or a home-made "sha256 + salt iterated 1000 times".
- **Different error messages** for "email doesn't exist" and "wrong password", or responding faster when the email doesn't exist. Both let attackers enumerate the user list.
- **Putting sensitive data in the JWT payload**, or trusting claims without verifying them (`jwt.decode` instead of `verify`).
- **Access tokens that live for days** with no way to revoke them. One leak means losing control for days.
- **Storing refresh tokens verbatim in the DB.** If the DB leaks, every login session is hijacked. Store the hash.
- **Cookies without `Secure`/`SameSite`**, or using cookies without any CSRF protection.
- **Confusing authentication with authorization**: the Guard only confirms the token is valid; access to each resource still has to be checked (IDOR).

## Interview questions

**1. Why not use SHA-256 to hash passwords? argon2 or bcrypt?**

> Hint: SHA-256 is fast, so GPU brute force is very cheap. Without a salt, it's also open to rainbow tables. You need a deliberately slow function with a salt and a tunable cost: argon2id (memory-hard, recommended by OWASP) or bcrypt (72-byte limit, not memory-hard). Tune the parameters so one hash takes a few tens to a few hundred ms on real servers, and rehash when you raise the parameters. SHA-256 is still fine for storing high-entropy random tokens such as refresh tokens or API keys.

**2. Session or JWT? When do you choose which?**

> Hint: Sessions keep state on the server, revoke instantly, and use a small cookie, but need a shared store (Redis) when you scale. JWTs contain their own claims and verify without I/O, suiting multiple services and mobile, but can't be revoked before they expire and the claims can go stale (a role has changed). In practice, a hybrid is common: a short-lived access JWT plus a stateful refresh token. For a web app with one backend, a session cookie is usually the simpler and safer choice.

**3. How do you "log out" or revoke a JWT?**

> Hint: Fundamentally, you can't. Mitigations: short-lived access tokens (5–15 minutes) and revoking the refresh token. When you need immediate revocation (account lockout, leaked token), use a denylist keyed by `jti` in Redis with a TTL equal to the token's remaining lifetime, or store a `tokenVersion` on the user and compare it with a claim. Both approaches add back a state lookup.

**4. How do refresh token rotation and reuse detection work?**

> Hint: On each refresh, the old token is marked as used and a new token in the same family is issued. If a used token shows up again, two parties are holding it, so revoke the whole family and force a new login. Store token hashes, and use `FOR UPDATE` so that two parallel refresh requests can't both succeed. Handle the multi-tab case with single-flight on the client or a short grace period.

**5. Store tokens in localStorage or a cookie? How do you handle CSRF?**

> Hint: localStorage is easy to use, but XSS means losing the token. An `HttpOnly; Secure` cookie can't be read by JS but is sent automatically, so you must defend against CSRF: `SameSite=Lax/Strict`, CSRF tokens (synchronizer or double-submit) for state-changing requests, checking `Origin`. A balanced approach: the access token in memory, the refresh token in an httpOnly cookie restricted to `Path=/auth/refresh`. On mobile, use the Keychain/Keystore.

**6. A system shared by many law firms. How do you make sure a lawyer at firm A can't read firm B's contracts?**

> Hint: Put `firmId` in the token, and have every query filter by the `firm_id` taken from the token (not from client parameters). Centralize this in a repository layer or use ORM scopes so nobody forgets. Defend in depth with PostgreSQL Row Level Security: at the start of each transaction call `SELECT set_config('app.firm_id', $1, true)`, and have a policy compare `firm_id` with `current_setting('app.firm_id')`. Write e2e tests asserting that cross-firm access returns 404 (not 403, so as not to reveal that the resource exists).

## Exercises

1. Compare: time 1,000 calls to `createHash('sha256')` and 10 calls to `argon2.hash` with default parameters. Work out how long it would take to try 10 million passwords with each approach.
2. Build a Nest app with `/auth/login`, `/auth/refresh`, `/auth/logout`, and a protected `GET /contracts` route. Put the refresh token in a cookie as in the example.
3. Write an e2e test: using an old refresh token after it has been rotated returns 401, **and** the newest token is invalidated too.
4. Add a `RolesGuard` that reads `@Roles('admin')` metadata so that only the firm's admins can delete contracts.

## Further reading

- [OWASP: Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [OWASP: CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [RFC 8725: JSON Web Token Best Current Practices](https://www.rfc-editor.org/rfc/rfc8725)
- [MDN: Using HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)
